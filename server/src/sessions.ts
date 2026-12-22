/**
 * REAL token usage of Claude Code sessions, read from their logs (~/.claude/projects/<encoded cwd>/<id>.jsonl,
 * subagents in <id>/subagents/*.jsonl). Unlike the per-call estimates, this counts everything the model
 * processed: every turn re-reads the context, so extra turns show up here.
 * An assistant message logged on several lines is counted once (message.id). 1-hour cache writes cost
 * 2 × input, 5-minute writes use cacheWrite5m (Anthropic pricing rules).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { requestPrice, type ModelPrice } from "./pricing.ts";
import { projectRoot } from "./project.ts";

export interface SessionTotals {
  id: string; project: string; workdir?: string; agent?: string; start: string; end: string; model: string;
  turns: number; subagentTurns: number; input: number; write5m: number; write1h: number; cacheRead: number;
  output: number; tokens: number; cost: number; peakContext: number; ecoCalls: number;
  tools: Record<string, number>; unpriced: string[];
  /** Bash calls that print or search files themselves (cat, head, tail, sed -n, grep, rg): what read/search are for. */
  bashFile: { main: number; sub: number };
  /** Cost split: subagents vs main thread, and by token kind (what drives the bill). */
  costSub: number; costKind: { input: number; write: number; read: number; output: number };
  levers: Levers;
  /** Subagent usage by agent type (from each subagent log's .meta.json). */
  agents: Record<string, AgentUse>;
}

/** One subagent type: what it ran on, what it did, and how often its launch carried an explicit `model`. */
export interface AgentUse {
  launches: number; turns: number; cost: number; edits: number; bash: number;
  /** File reads / searches / edits done with the token-eco tools vs the built-in ones. */
  eco: number; native: number;
  byModel: Record<string, RawTokens>; forced: Record<string, number>;
}

const agentUse = (t: SessionTotals, type: string): AgentUse =>
  (t.agents[type] ??= { launches: 0, turns: 0, cost: 0, edits: 0, bash: 0, eco: 0, native: 0, byModel: {}, forced: {} });

function agentType(log: string): string {
  try { return String(JSON.parse(readFileSync(log.replace(/\.jsonl$/, ".meta.json"), "utf8")).agentType ?? "?"); } catch { return "?"; }
}

/** Usage tokens of a set of turns, kept raw so they can be re-priced with another model. */
export interface RawTokens { input: number; write5m: number; write1h: number; read: number; output: number;
  /** Real cost of these turns, priced request by request (long-prompt tiers, family fallback). */
  cost?: number }

/** What the dashboard's "Levers" card needs (see insights.ts). */
export interface Levers {
  /** Main-thread cache-read cost of the context above 200K / 300K tokens (what an earlier compaction saves). */
  over200k: number; over300k: number;
  /** Cache rewrites (>60% of a >50K context) after more than 5 min without a model reply: count, cost. */
  rebuilds: number; rebuildCost: number;
  /** Of which after more than 1 hour: a 1-hour cache does not avoid those. */
  rebuildsLong: number; rebuildLongCost: number;
  /** Subagent usage by model (PRICES key), to price the switch to a cheaper model. */
  subByModel: Record<string, RawTokens>;
  /** Context of the first turn: main thread, and each subagent. */
  startMain: number; startSubs: number[];
}

export const REBUILD_GAP_MS = 5 * 60_000;
export const REBUILD_LONG_GAP_MS = 60 * 60_000;
const ECO_FILE_TOOL = /^mcp__plugin_token-eco_token-eco__(read|search|edit)$/;
const NATIVE_FILE_TOOL = /^(Read|Grep|Glob|Edit|MultiEdit)$/;
/** A Read of an image, a PDF or a notebook has no token-eco equivalent: logged as `Read(media)`, outside the coverage. */
const MEDIA_FILE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|ipynb)$/i;

/** A Bash command that prints or searches files itself: `cat f`, `head`/`tail f`, `sed -n … f`, `grep`/`rg` at the
 *  start of a command (not fed by a pipe). Writes (`cat > f`, heredocs) and filters of another output do not count. */
export function bashReadsFiles(command: string): boolean {
  return command.split("<<")[0].split(/&&|\|\||;|\n/).some((part) => {
    const first = part.split("|")[0].replace(/\s*2>\s*(&1|\/dev\/null)/g, "").trim();
    return /^(cat|head|tail)\s+(-\S+\s+)*[^-<>\s][^<>]*$/.test(first) || /^sed\s+-n\s/.test(first) || /^(grep|egrep|rg)\s/.test(first);
  });
}

export const projectsDir = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
export const encodeProject = (dir: string) => resolve(dir).replace(/[^a-zA-Z0-9]/g, "-");
const ECO_TOOL = /^mcp__plugin_token-eco_token-eco__/;

/** Log model id → PRICES key: claude-opus-5-5 → claude-opus-5.5 (date suffix dropped). */
export const modelKey = (model: string) => model.replace(/-\d{8}$/, "").replace(/-(\d+)-(\d+)$/, "-$1.$2");

export function priceFor(model: string, forced?: string, promptTokens = 0): ModelPrice | undefined {
  return requestPrice(forced ?? modelKey(model), promptTokens);
}

export function emptyTotals(id = "", project = ""): SessionTotals {
  return { id, project, start: "", end: "", model: "", turns: 0, subagentTurns: 0, input: 0, write5m: 0, write1h: 0,
    cacheRead: 0, output: 0, tokens: 0, cost: 0, peakContext: 0, ecoCalls: 0, tools: {}, unpriced: [],
    bashFile: { main: 0, sub: 0 },
    costSub: 0, costKind: { input: 0, write: 0, read: 0, output: 0 },
    levers: { over200k: 0, over300k: 0, rebuilds: 0, rebuildCost: 0, rebuildsLong: 0, rebuildLongCost: 0, subByModel: {}, startMain: 0, startSubs: [] }, agents: {} };
}

/** Adds one log file (main or subagent) to t. cold: the first main turn pays its prefix as a 1h cache write.
 *  since (ms): turns before it are ignored, so a session resumed for months only counts its turns of the period. */
export function addLog(t: SessionTotals, file: string, isSub: boolean, opts: LogOptions = {}): void {
  addLogs([{ t, opts }], file, isSub);
}

export interface LogOptions { cold?: boolean; model?: string; since?: number; agent?: string }

/** One read of the file for several totals: the same log counted over several periods (`since`) at once. */
export function addLogs(targets: { t: SessionTotals; opts?: LogOptions }[], file: string, isSub: boolean): void {
  const readers = targets.map((x) => lineReader(x.t, isSub, x.opts ?? {}));
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    for (const r of readers) r(o);
  }
}

/** The function that adds one parsed log line to t (it keeps what it has seen: message ids, last reply…). */
function lineReader(t: SessionTotals, isSub: boolean, opts: LogOptions): (o: any) => void {
  const seenMsg = new Set<string>(), seenTool = new Set<string>();
  const use = () => agentUse(t, opts.agent ?? "?");
  let prevReply = 0, skipped = false;
  return (o) => {
    if (!isSub && o.cwd && !t.project) t.project = o.cwd;
    // Main-thread agent (settings "agent", set by a plugin or the user); the last one wins (it can change on resume).
    if (!isSub && typeof o.agentSetting === "string") t.agent = o.agentSetting;
    if (opts.since && o.timestamp && Date.parse(o.timestamp) < opts.since) { skipped = true; return; }
    if (o.timestamp) { if (!t.start || o.timestamp < t.start) t.start = o.timestamp; if (o.timestamp > t.end) t.end = o.timestamp; }
    const m = o.message;
    if (o.type !== "assistant" || !m) return;
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type === "tool_use" && !seenTool.has(c.id)) {
        seenTool.add(c.id);
        if (ECO_TOOL.test(c.name)) t.ecoCalls++;
        const name = c.name === "Read" && MEDIA_FILE.test(String(c.input?.file_path ?? "")) ? "Read(media)" : String(c.name);
        const key = (isSub ? "sub:" : "") + name.replace(ECO_TOOL, "eco:");
        t.tools[key] = (t.tools[key] ?? 0) + 1;
        if (c.name === "Bash" && bashReadsFiles(String(c.input?.command ?? ""))) t.bashFile[isSub ? "sub" : "main"]++;
        if ((c.name === "Agent" || c.name === "Task") && typeof c.input?.model === "string") {
          const a = agentUse(t, String(c.input.subagent_type ?? "general-purpose"));
          a.forced[c.input.model] = (a.forced[c.input.model] ?? 0) + 1;
        }
        if (isSub && (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) || /__edit$/.test(c.name))) use().edits++;
        else if (isSub && c.name === "Bash") use().bash++;
        if (isSub && ECO_FILE_TOOL.test(c.name)) use().eco++;
        else if (isSub && NATIVE_FILE_TOOL.test(name)) use().native++;
      }
    }
    const u = m.usage;
    if (!u || !m.id || seenMsg.has(m.id) || m.model === "<synthetic>") return;
    seenMsg.add(m.id);
    let w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : (u.cache_creation_input_tokens ?? 0);
    const inp = u.input_tokens ?? 0, out = u.output_tokens ?? 0;
    let read = u.cache_read_input_tokens ?? 0;
    if (opts.cold && !isSub && seenMsg.size === 1) { w1h += read; read = 0; }
    t.input += inp; t.write5m += w5m; t.write1h += w1h; t.cacheRead += read; t.output += out;
    t.tokens += inp + w5m + w1h + read + out;
    const ctx = inp + w5m + w1h + read, lv = t.levers, ts = o.timestamp ? Date.parse(o.timestamp) : 0;
    if (seenMsg.size === 1 && !skipped) { if (isSub) lv.startSubs.push(ctx); else lv.startMain = ctx; }
    if (isSub && seenMsg.size === 1) use().launches++;
    if (isSub) t.subagentTurns++; else { t.turns++; t.peakContext = Math.max(t.peakContext, ctx); t.model ||= m.model; }
    const gap = prevReply && ts ? ts - prevReply : 0;
    if (ts) prevReply = ts;
    const p = priceFor(m.model, opts.model, ctx);
    if (!p) { if (!t.unpriced.includes(m.model)) t.unpriced.push(m.model); return; }
    if (!isSub) {
      lv.over200k += Math.max(0, Math.min(read, ctx - 200_000)) * p.cacheRead / 1e6;
      lv.over300k += Math.max(0, Math.min(read, ctx - 300_000)) * p.cacheRead / 1e6;
    } else {
      const r = (lv.subByModel[modelKey(m.model)] ??= { input: 0, write5m: 0, write1h: 0, read: 0, output: 0 });
      r.input += inp; r.write5m += w5m; r.write1h += w1h; r.read += read; r.output += out;
    }
    if (gap > REBUILD_GAP_MS && ctx > 50_000 && w5m + w1h > 0.6 * ctx) {
      const cost = (w5m * p.cacheWrite5m + w1h * 2 * p.input) / 1e6;
      lv.rebuilds++;
      lv.rebuildCost += cost;
      if (gap > REBUILD_LONG_GAP_MS) { lv.rebuildsLong++; lv.rebuildLongCost += cost; }
    }
    const k = { input: inp * p.input / 1e6, write: (w5m * p.cacheWrite5m + w1h * 2 * p.input) / 1e6,
      read: read * p.cacheRead / 1e6, output: out * p.output / 1e6 };
    const c = k.input + k.write + k.read + k.output;
    t.cost += c;
    if (isSub) {
      t.costSub += c; const r = lv.subByModel[modelKey(m.model)]; r.cost = (r.cost ?? 0) + c;
      const a = use(), x = (a.byModel[modelKey(m.model)] ??= { input: 0, write5m: 0, write1h: 0, read: 0, output: 0, cost: 0 });
      a.turns++; a.cost += c;
      x.input += inp; x.write5m += w5m; x.write1h += w1h; x.read += read; x.output += out; x.cost = (x.cost ?? 0) + c;
    }
    for (const key of ["input", "write", "read", "output"] as const) t.costKind[key] += k[key];
  };
}

export function subagentLogs(mainLog: string): string[] {
  const d = join(mainLog.replace(/\.jsonl$/, ""), "subagents");
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".jsonl")).map((f) => join(d, f)) : [];
}

/** One session (main log + its subagents). */
export function sessionTotals(mainLog: string, opts: { cold?: boolean; model?: string; since?: number } = {}): SessionTotals {
  return sessionTotalsMulti(mainLog, [opts])[0];
}

/** The same session under several options (periods), each log file read once. */
export function sessionTotalsMulti(mainLog: string, optsList: LogOptions[]): SessionTotals[] {
  const id = mainLog.split(/[\\/]/).pop()!.replace(/\.jsonl$/, "");
  const ts = optsList.map(() => emptyTotals(id));
  addLogs(ts.map((t, i) => ({ t, opts: optsList[i] })), mainLog, false);
  for (const f of subagentLogs(mainLog)) {
    const agent = agentType(f);
    addLogs(ts.map((t, i) => ({ t, opts: { ...optsList[i], agent } })), f, true);
  }
  return ts;
}

// Parsed sessions, by file + mtime + size (the dashboard polls; logs only grow).
const cache = new Map<string, { key: string; t: SessionTotals }>();

/** Sessions with at least one model turn, most recent first. project = full path (as in the calls table). */
export function listSessions(scope: { project?: string; days?: number | null } = {}, root = projectsDir()): SessionTotals[] {
  if (!existsSync(root)) return [];
  const since = scope.days ? Date.now() - scope.days * 86_400_000 : 0;
  // Every folder is scanned even for one project: its worktrees / sub-folders have their own log folders.
  const dirs = readdirSync(root);
  const want = scope.project ? projectRoot(scope.project) : "";
  const out: SessionTotals[] = [];
  for (const d of dirs) {
    const dir = join(root, d);
    let files: string[];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const path = join(dir, f);
      const st = statSync(path);
      if (st.mtimeMs < since) continue;
      const key = `${st.mtimeMs}|${st.size}|${scope.days ?? 0}`;
      let hit = cache.get(path);
      if (!hit || hit.key !== key) {
        const t = sessionTotals(path, { since });
        if (t.project) { t.workdir = t.project; t.project = projectRoot(t.project); }
        hit = { key, t }; cache.set(path, hit);
      }
      if (hit.t.turns && (!want || hit.t.project === want)) out.push(hit.t);
    }
  }
  return out.sort((a, b) => b.end.localeCompare(a.end));
}

const cacheMulti = new Map<string, { key: string; ts: SessionTotals[] }>();

/** listSessions for several periods at once (one list per entry of daysList, same order): each log is read once. */
export function listSessionsMulti(scope: { project?: string }, daysList: number[], root = projectsDir()): SessionTotals[][] {
  const out: SessionTotals[][] = daysList.map(() => []);
  if (!existsSync(root)) return out;
  const now = Date.now(), sinces = daysList.map((d) => now - d * 86_400_000), oldest = Math.min(...sinces);
  const want = scope.project ? projectRoot(scope.project) : "";
  for (const d of readdirSync(root)) {
    const dir = join(root, d);
    let files: string[];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const path = join(dir, f);
      const st = statSync(path);
      if (st.mtimeMs < oldest) continue;
      const key = `${st.mtimeMs}|${st.size}|${daysList.join(",")}`;
      let hit = cacheMulti.get(path);
      if (!hit || hit.key !== key) {
        const ts = sessionTotalsMulti(path, sinces.map((since) => ({ since })));
        for (const t of ts) if (t.project) { t.workdir = t.project; t.project = projectRoot(t.project); }
        hit = { key, ts }; cacheMulti.set(path, hit);
      }
      hit.ts.forEach((t, i) => { if (st.mtimeMs >= sinces[i] && t.turns && (!want || t.project === want)) out[i].push(t); });
    }
  }
  for (const l of out) l.sort((a, b) => b.end.localeCompare(a.end));
  return out;
}

export interface SessionGroup { sessions: number; turns: number; tokens: number; cost: number; tokensPerTurn: number; costPerSession: number }

/** Sessions that used the token-eco tools vs sessions that did not. */
export function compareSessions(list: SessionTotals[]): { withEco: SessionGroup; withoutEco: SessionGroup } {
  const group = (l: SessionTotals[]): SessionGroup => {
    // Tokens include the subagents, so do the turns (otherwise Task-heavy sessions look absurd per turn).
    const turns = l.reduce((s, x) => s + x.turns + x.subagentTurns, 0), tokens = l.reduce((s, x) => s + x.tokens, 0), cost = l.reduce((s, x) => s + x.cost, 0);
    return { sessions: l.length, turns, tokens, cost, tokensPerTurn: turns ? Math.round(tokens / turns) : 0, costPerSession: l.length ? cost / l.length : 0 };
  };
  return { withEco: group(list.filter((s) => s.ecoCalls > 0)), withoutEco: group(list.filter((s) => s.ecoCalls === 0)) };
}
