/**
 * PreToolUse hook (every agent, including the user's subagents).
 * - Bash: TRANSPARENT rewrite (updatedInput) of noisy commands (tests,
 *   builds, installs, git) to `run.js`, which compacts the output. Permissions are respected:
 *   deny rule → nothing is touched; allow rule (or read-only, or bypass) → allow;
 *   otherwise rewrite without a decision, Claude Code asks as usual.
 * - Read without offset/limit of a big text file → refused, and the message CONTAINS the outline
 *   (no wasted turn); Grep "content" → refused, pointing to search.
 *   Safety net: the SAME call repeated within 10 minutes goes through.
 * Any internal error lets the call through: the hook never blocks.
 */
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";
import { dataDir, readConfig, type Config } from "./config.ts";
import { record, recordRedirect } from "./db.ts";
import { family } from "./compact.ts";
import { outline } from "./tools/outline.ts";
import { nativeReadChars, splitLines } from "./types.ts";
import { CHARS_PER_TOKEN, estimateTokens } from "./tokens.ts";
import { guidanceOutput } from "./guidance.ts";
import { modelTier, requestPrice } from "./pricing.ts";
import { modelKey } from "./sessions.ts";

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  permission_mode?: string;
  /** UserPromptSubmit only. */
  transcript_path?: string;
  prompt?: string;
}
export type State = Record<string, number>;
export type Decision =
  | { action: "pass" }
  | { action: "fallback"; key: string }
  | { action: "refused"; key: string; message: string; file?: string }
  | { action: "rewrite"; command: string; autoAllow: boolean }
  | { action: "model"; model: string };
export interface Rules { allow: string[]; deny: string[] }

const DELAI_REPLI_MS = 10 * 60_000;
const NON_TEXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".pdf", ".ipynb"]);
/** Files whose outline says nothing (measured on 30 days: 19 of 20 redirected .txt reads were repeated at once). */
const UNSTRUCTURED = /\.txt$|[\\/]tool-results[\\/]/i;
/** Retries of one tool within the retry window after which the hook stops redirecting it for that session:
 *  an agent that repeats its calls does not have the token-eco tools, and each refusal costs it a turn. */
const GIVE_UP_AFTER = 2;

/** Retries are kept in the state as `<session>|fb|<tool>|<ms>` (pruned with the rest after the window). */
function gaveUp(state: State, session: string | undefined, tool: string, now: number): boolean {
  const prefix = `${session ?? "?"}|fb|${tool}|`;
  let n = 0;
  for (const [k, t] of Object.entries(state)) if (k.startsWith(prefix) && now - t < DELAI_REPLI_MS) n++;
  return n >= GIVE_UP_AFTER;
}

const RETRY_HINT = "If these tools are not available to you, or you really need the whole output, repeat the exact same call: it will be allowed.";
const COMPOUND = /&&|\|\||[;|<>`&]|\$\(|\n/;
const WATCH_MODE = /\s(--watch|-w|--watchAll|serve|dev|start)\b/;
const READ_ONLY = /^git\s+(status|log|diff|show)\b/;
const CD_PREFIX = /^cd\s+([\w./~-]+|"[^"$`\\]*"|'[^']*')\s*&&\s*/;
const TAIL_HEAD_SUFFIX = /\s*\|\s*(tail|head)\s+(-n\s*\d+|-\d+|-n\d+)\s*$/;

/**
 * Isolates the core command of the usual forms `cd x && cmd`, `cmd 2>&1 | tail -N`, `cmd | head -N`.
 * `prior`/`trailer` are glued back around the run.js call (which already merges stdout/stderr).
 */
export function decompose(command: string): { prior: string; c: string; trailer: string } {
  let c = command.trim(), prior = "", trailer = "";
  const cd = CD_PREFIX.exec(c);
  if (cd) { prior = `cd ${cd[1]} && `; c = c.slice(cd[0].length); }
  const th = TAIL_HEAD_SUFFIX.exec(c);
  if (th) { trailer = ` | ${th[1]} ${th[2].replace(/\s+/g, " ")}`; c = c.slice(0, th.index); }
  c = c.replace(/\s+2>&1\s*$/, "").trim();
  return { prior, c, trailer };
}

const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "case", "do", "then", "else", "elif", "fi", "done", "esac", "function", "select"]);

/**
 * Splits `a && b; c || d` on its top-level operators (quotes respected). Returns null as soon as the
 * structure is not a plain list of simple commands ($(…), backticks, heredoc, ( ) { }, background &,
 * newline, shell keywords): the command is then left untouched.
 */
export function splitCompound(command: string): { parts: string[]; ops: string[] } | null {
  const parts: string[] = [], ops: string[] = [];
  let cur = "", q: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i], next = command[i + 1];
    if (q) {
      if (ch === "`" || (q === '"' && ch === "$" && next === "(")) return null;
      if (ch === "\\" && q === '"') { cur += ch + (next ?? ""); i++; continue; }
      if (ch === q) q = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\") { cur += ch + (next ?? ""); i++; continue; }
    if (ch === "{" && next === "}") { cur += "{}"; i++; continue; } // find -exec … {} literal
    if ("`(){}\n".includes(ch) || (ch === "$" && next === "(") || (ch === "<" && next === "<")) return null;
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) { parts.push(cur); ops.push(ch + next); cur = ""; i++; continue; }
    if (ch === ";") { parts.push(cur); ops.push(";"); cur = ""; continue; }
    if (ch === "&" && command[i - 1] !== ">" && next !== ">") return null; // background job
    cur += ch;
  }
  if (q) return null;
  parts.push(cur);
  const trimmed = parts.map((p) => p.trim());
  if (trimmed.some((p, i) => !p && i < trimmed.length - 1) || trimmed.some((p) => SHELL_KEYWORDS.has(p.split(/\s+/)[0]))) return null;
  if (!trimmed[trimmed.length - 1]) { trimmed.pop(); ops.pop(); } // trailing `;`
  return { parts: trimmed, ops };
}

/** Worth redirecting: many lines AND many tokens (size unknown, e.g. in tests → lines only). A 450-line Markdown
 *  spec is ~3.6K tokens: its outline saves little and the refusal costs a whole turn. */
function bigEnough(file: string, lines: number, config: Config): boolean {
  if (lines <= config.hook.lineThreshold) return false;
  let size: number | null = null;
  try { size = statSync(file).size; } catch { /* unknown */ }
  return size === null || size > (config.hook.minTokens ?? 0) * CHARS_PER_TOKEN;
}

export function countLines(filePath: string): number {
  const size = statSync(filePath).size;
  if (size > 50_000_000) return Infinity;
  const b = readFileSync(filePath);
  if (b.subarray(0, 8000).includes(0)) return 0; // binary: let Read handle it
  let n = 0;
  for (let i = 0; i < b.length; i++) if (b[i] === 10) n++;
  return b.length && b[b.length - 1] !== 10 ? n + 1 : n;
}

/** Claude Code permission rule `Bash(...)`: `Bash`, `Bash(prefix:*)`, `Bash(pattern with *)`, `Bash(exact)`. */
export function ruleMatches(rule: string, command: string): boolean {
  if (rule === "Bash") return true;
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m) return false;
  const pattern = m[1];
  if (pattern.endsWith(":*")) return command === pattern.slice(0, -2) || command.startsWith(pattern.slice(0, -2) + " ");
  if (pattern.includes("*")) return new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(command);
  return command === pattern;
}

export function readRules(cwd?: string): Rules {
  const r: Rules = { allow: [], deny: [] };
  const files = [join(homedir(), ".claude/settings.json")];
  if (cwd) files.push(join(cwd, ".claude/settings.json"), join(cwd, ".claude/settings.local.json"));
  for (const f of files) {
    try {
      const p = JSON.parse(readFileSync(f, "utf8")).permissions ?? {};
      r.allow.push(...(p.allow ?? []));
      r.deny.push(...(p.deny ?? []));
    } catch { /* missing or invalid */ }
  }
  return r;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function decide(e: HookInput, config: Config, state: State, now = Date.now(),
  linesOf: (filePath: string) => number = countLines, rules: Rules = { allow: [], deny: [] },
  runJs = "run.js"): Decision {
  if (config.hook.mode === "off") return { action: "pass" };
  const ti = e.tool_input ?? {};
  let key: string, message: string, file: string | undefined;

  // Subagent launch with an explicit model above the user's cap: the model is dropped, so the agent's own
  // `model:` or CLAUDE_CODE_SUBAGENT_MODEL applies again (an explicit model overrides both).
  if (e.tool_name === "Agent" || e.tool_name === "Task") {
    const cap = config.subagents?.maxExplicitModel, m = typeof ti.model === "string" ? ti.model : "";
    return cap && m && modelTier(m) > modelTier(cap) ? { action: "model", model: m } : { action: "pass" };
  }

  // `cat big-file` in Bash = a full Read in disguise (subagents do it a lot): same redirect, same retry state.
  // Also `cat -n f`, `cat a b c` and chains like `cd x && cat a && cat b` (measured: most subagent cats).
  const cats = e.tool_name === "Bash" && !ti.run_in_background ? catTargets(String(ti.command ?? ""), e.cwd) : null;
  if (cats) {
    let big = "", n = 0;
    for (const abs of cats) {
      let k = 0;
      try { k = NON_TEXT.has(extname(abs).toLowerCase()) ? 0 : linesOf(abs); } catch { /* missing: let cat fail */ }
      if (k > n) { n = k; big = abs; }
    }
    if (bigEnough(big, n, config)) {
      e = { ...e, tool_input: { file_path: big } };
      return redirectRead(e, big, n, state, now, cats.length > 1 ? `\`cat\` of ${cats.length} files including this one` : `\`cat ${big}\``);
    }
  }

  if (e.tool_name === "Bash") {
    const complete = String(ti.command ?? "").trim();
    const split = ti.run_in_background ? null : splitCompound(complete);
    if (!split) return { action: "pass" };
    if (rules.deny.some((r) => ruleMatches(r, complete))) return { action: "pass" };
    // Each part: noisy simple command → run.js (exit code kept, so && / || still behave); others verbatim.
    // cd / tail / head are harmless: permission is decided on the core command of each part.
    let changed = false, allAllowed = true;
    const out: string[] = [];
    for (const part of split.parts) {
      if (/^cd(\s|$)/.test(part) && !COMPOUND.test(part)) { out.push(part); continue; }
      const { prior, c, trailer } = decompose(part);
      if (rules.deny.some((r) => ruleMatches(r, c) || ruleMatches(r, part))) return { action: "pass" };
      if (!(READ_ONLY.test(c) || rules.allow.some((r) => ruleMatches(r, c) || ruleMatches(r, part)))) allAllowed = false;
      if (!c || COMPOUND.test(c) || WATCH_MODE.test(c) || family(c) === "other") { out.push(part); continue; }
      changed = true;
      out.push(`${prior}node ${quote(runJs)} ${quote(c)}${trailer}`);
    }
    if (!changed) return { action: "pass" };
    const command = out.map((p, i) => (i ? ` ${split.ops[i - 1]} ` : "") + p).join("");
    return { action: "rewrite", command, autoAllow: e.permission_mode === "bypassPermissions" || allAllowed };
  }
  if (e.tool_name === "Read") {
    const f = String(ti.file_path ?? "");
    if (!f || ti.offset != null || ti.limit != null || NON_TEXT.has(extname(f).toLowerCase()) || UNSTRUCTURED.test(f)) return { action: "pass" };
    file = isAbsolute(f) || !e.cwd ? f : join(e.cwd, f);
    let n: number;
    try { n = linesOf(file); } catch { return { action: "pass" }; }
    if (!bigEnough(file, n, config)) return { action: "pass" };
    return redirectRead(e, file, n, state, now, "a full Read");
  } else if (e.tool_name === "Grep") {
    if (ti.output_mode !== "content") return { action: "pass" };
    key = `Grep|${String(ti.pattern)}|${String(ti.path ?? "")}|${String(ti.glob ?? "")}`;
    message = `token-eco: use the token-eco tool search instead (same regex; grouped by file, exact totals, about half the tokens; `
      + `mode files/count also available). ${RETRY_HINT}`;
  } else return { action: "pass" };

  key = `${e.session_id ?? "?"}|${key}`;
  const prior = state[key];
  if (prior && now - prior < DELAI_REPLI_MS) return { action: "fallback", key };
  if (gaveUp(state, e.session_id, "Grep", now)) return { action: "pass" };
  return { action: "refused", key, message, file };
}

/** Files printed whole by a command made only of `cd …` and `cat [-n] file…` parts (joined by && or ;),
 *  as absolute paths; null for anything else (pipes, redirections, globs, variables, heredocs…). */
export function catTargets(command: string, cwd?: string): string[] | null {
  const split = splitCompound(command.trim());
  if (!split || split.ops.some((o) => o !== "&&" && o !== ";")) return null;
  const unq = (s: string) => s.replace(/^(["'])(.*)\1$/, "$2");
  const ARG = /("[^"]+"|'[^']+'|[^\s;&|<>$`*?()]+)/g;
  let dir = cwd;
  const files: string[] = [];
  for (const part of split.parts) {
    const p = part.trim();
    const cd = /^cd\s+("[^"]+"|'[^']+'|[^\s;&|<>$`]+)$/.exec(p);
    if (cd) { const d = unq(cd[1]); dir = isAbsolute(d) || !dir ? d : join(dir, d); continue; }
    const m = /^cat((?:\s+-n)?)\s+(.+)$/.exec(p);
    if (!m) return null;
    const args = m[2].match(ARG) ?? [];
    if (args.join(" ").length !== m[2].replace(/\s+/g, " ").trim().length || args.some((a) => a.startsWith("-"))) return null;
    for (const a of args) { const f = unq(a); files.push(isAbsolute(f) || !dir ? f : join(dir, f)); }
  }
  return files.length ? files : null;
}

/** Refuses once a whole-file read (Read, or `cat` in Bash) of a big file; allowed on the retry. */
function redirectRead(e: HookInput, file: string, n: number, state: State, now: number, what: string): Decision {
  const key = `${e.session_id ?? "?"}|Read|${file}`;
  const prior = state[key];
  if (prior && now - prior < DELAI_REPLI_MS) return { action: "fallback", key };
  if (gaveUp(state, e.session_id, "Read", now)) return { action: "pass" };
  const message = `token-eco: ${file} has ${n === Infinity ? "many" : n} lines; ${what} is expensive. Its outline is below. `
    + `Next, read only what you need with the token-eco tool read (name = symbol, or start/end) or Read with offset/limit. ${RETRY_HINT}`;
  return { action: "refused", key, message, file };
}

/** Savings of a Read redirect: native avoided − message; cancelled if the agent repeats the Read. */
function measureRead(e: HookInput, file: string, returned: number, native: number): void {
  record({ project: e.cwd ?? process.cwd(), tool: "read_redirect", returnedTokens: returned, nativeTokens: native,
    details: { file } });
}

export interface LastReply { at: number; context: number; model: string; oneHour: boolean }

/** Last reply of the main thread, read from the END of the transcript (it can weigh tens of MB: only the tail is
 *  read). null when there is none, or after a compaction: the context then restarts small. */
export function lastReply(transcript: string, tailBytes = 2_000_000): LastReply | null {
  let text = "";
  try {
    const size = statSync(transcript).size, len = Math.min(size, tailBytes), buf = Buffer.alloc(len);
    const fd = openSync(transcript, "r");
    try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
    text = buf.toString("utf8");
  } catch { return null; }
  const lines = text.split("\n");
  let found: LastReply | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let o: any;
    try { o = JSON.parse(lines[i]); } catch { continue; } // first line of the tail: cut in the middle
    if (o.isSidechain) continue;
    if (!found && ((o.type === "system" && o.subtype === "compact_boundary") || o.isCompactSummary)) return null;
    const u = o.type === "assistant" && o.message?.model !== "<synthetic>" ? o.message?.usage : null;
    if (!u || !o.timestamp) continue;
    found ??= { at: Date.parse(o.timestamp), model: String(o.message.model ?? ""), oneHour: false,
      context: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0) };
    // Which cache this session writes to (it sets the price of a re-write): the latest turn that wrote tells.
    if (u.cache_creation?.ephemeral_1h_input_tokens) { found.oneHour = true; break; }
    if (u.cache_creation?.ephemeral_5m_input_tokens) break;
  }
  return found;
}

/** A prompt typed in an interactive session whose prompt cache has expired: the next request re-writes the whole
 *  context at the cache-write price. Held back once with the figures; the user decides (/clear, or send again).
 *  Never in headless / SDK runs (nobody reads the message), nor for slash commands. */
export function coldPrompt(e: HookInput, config: Config, state: State, now = Date.now(),
  entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT, reply: (file: string) => LastReply | null = lastReply): Decision {
  const w = config.cacheWarning;
  if (!w || w.mode === "off" || entrypoint !== "cli" || !e.transcript_path || /^\s*\//.test(e.prompt ?? "")) return { action: "pass" };
  const r = reply(e.transcript_path);
  if (!r || !Number.isFinite(r.at)) return { action: "pass" };
  const idle = now - r.at;
  if (idle < Math.max(w.idleMinutes, 5) * 60_000 || r.context < w.minTokens) return { action: "pass" };
  const key = `${e.session_id ?? "?"}|Prompt|cold-cache`;
  const prior = state[key];
  if (prior && now - prior < DELAI_REPLI_MS) return { action: "fallback", key };
  const p = requestPrice(modelKey(r.model), r.context);
  const cost = p ? ` ≈ $${((r.context * (r.oneHour ? 2 * p.input : p.cacheWrite5m)) / 1e6).toFixed(2)} on ${p.label}` : "";
  const min = Math.round(idle / 60_000);
  const ago = min < 120 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} days`;
  return { action: "refused", key, message: `token-eco: the prompt cache of this session has expired (last reply ${ago} ago). `
    + `Sending now re-writes the whole context: about ${Math.round(r.context / 1000)}K tokens${cost}. `
    + "New task: /clear first, then send it (only the small starting context is written). "
    + "Same task: send your message again to go on (/compact first costs about as much now, but makes the next turns cheaper). "
    + 'To turn this off: "cacheWarning": { "mode": "off" } in ~/.token-eco/config.json.' };
}

function loadState(now: number): { file: string; state: State } {
  const file = join(dataDir(), "hook-state.json");
  let state: State = {};
  try { state = JSON.parse(readFileSync(file, "utf8")); } catch { /* first call */ }
  for (const [k, t] of Object.entries(state)) if (now - t > DELAI_REPLI_MS) delete state[k];
  return { file, state };
}

async function main(): Promise<void> {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const e = JSON.parse(raw) as HookInput;
  const config = readConfig();
  if (e.hook_event_name === "SessionStart" || e.hook_event_name === "SubagentStart") {
    if (config.hook.mode !== "off") process.stdout.write(guidanceOutput(e.hook_event_name));
    return;
  }
  if (e.hook_event_name === "UserPromptSubmit") {
    const t = Date.now(), s = loadState(t), d = coldPrompt(e, config, s.state, t);
    if (d.action !== "refused" && d.action !== "fallback") return;
    if (d.action === "fallback") delete s.state[d.key]; else s.state[d.key] = t;
    writeFileSync(s.file, JSON.stringify(s.state));
    try { recordRedirect(e.session_id ?? "", "Prompt", "cold-cache", d.action); } catch { /* never blocking */ }
    if (d.action === "refused") process.stdout.write(JSON.stringify({ decision: "block", reason: d.message }));
    return;
  }
  const runJs = join(dirname(process.argv[1]), "run.js");
  const stateFile = join(dataDir(), "hook-state.json");
  let state: State = {};
  try { state = JSON.parse(readFileSync(stateFile, "utf8")); } catch { /* first call */ }
  const now = Date.now();
  for (const [k, t] of Object.entries(state)) if (now - t > DELAI_REPLI_MS) delete state[k];

  const rules = e.tool_name === "Bash" ? readRules(e.cwd) : undefined;
  const d = decide(e, config, state, now, countLines, rules, runJs);
  if (d.action === "pass") return;

  if (d.action === "rewrite") {
    const output: Record<string, unknown> = { hookEventName: "PreToolUse", updatedInput: { ...e.tool_input, command: d.command } };
    if (d.autoAllow) Object.assign(output, { permissionDecision: "allow", permissionDecisionReason: "token-eco: compact output" });
    process.stdout.write(JSON.stringify({ hookSpecificOutput: output }));
    return;
  }

  if (d.action === "model") {
    const input = { ...e.tool_input };
    delete input.model;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: input } }));
    return;
  }

  const [, tool, ...rest] = d.key.split("|");
  if (d.action === "fallback") { delete state[d.key]; state[`${e.session_id ?? "?"}|fb|${tool}|${now}`] = now; }
  else state[d.key] = now;
  writeFileSync(stateFile, JSON.stringify(state));
  try { recordRedirect(e.session_id ?? "", tool, rest.join("|"), d.action); } catch { /* jamais bloquant */ }

  if (d.action === "fallback") {
    if (tool === "Read") {
      try { // the native Read finally happens: take back the savings counted at the refusal
        const native = nativeReadChars(splitLines(readFileSync(rest.join("|"), "utf8")));
        measureRead(e, rest.join("|"), estimateTokens(native), 0);
      } catch { /* ignored */ }
    }
    return;
  }

  let message = d.message;
  if (d.file) {
    try {
      const ap = await outline({ file: d.file });
      message += `\n\n${ap.text}`;
      measureRead(e, d.file, estimateTokens(message), estimateTokens(ap.nativeChars));
    } catch { /* message only */ }
  }
  process.stderr.write(message + "\n");
  process.exit(2);
}

if (process.argv[1] && /hook\.(ts|js)$/.test(process.argv[1])) {
  main().catch(() => process.exit(0));
}
