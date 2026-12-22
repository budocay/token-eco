# token-eco

*[Version française](README.fr.md)*

A personal Claude Code plugin that tries to cut token usage (see **Benchmarks** for what it does and does not
achieve). It brings:

- an **MCP server** of token-saving file tools;
- a short **session guidance** (SessionStart hook) so the default agent uses them and batches its calls;
- an opt-in strict agent `eco` (plus `eco-explore`, a cheap read-only explorer on Haiku);
- a **PreToolUse hook** for every agent: compact Bash output, expensive Read/Grep calls redirected;
- a **warning before an expensive resume**: in an interactive session, a message sent more than an hour after the
  last reply on a context above 100K tokens is held back once, with the cost of re-writing the expired prompt cache
  (`/clear` for a new task, or send it again to go on);
- a **local web dashboard**, per project, and a terminal summary of the (**estimated**) savings.

## MCP tools

| Tool | What it does | "Native" reference used for the estimate |
|---|---|---|
| `read` | `name` → that symbol's code (doc, `template <…>`, overloads; definition preferred over prototype); `start`/`end` → range; `pattern` → matching lines of the file with context; nothing → whole file if short, else an outline; `targets` → up to 20 reads in one call (cap: 40K characters, ≈ 16K tokens) | whole file / Read of the same range |
| `search` | regex grouped by file, exact totals; `mode` `lines`/`files`/`count`; `symbols: true` → each hit labelled with its enclosing function/class (`› name L12-30`); `expand: true` → the whole enclosing function/class of each hit (≤ 150 lines each, 24K characters ≈ 10K tokens per search): search + read in one call; `queries` → up to 10 searches in one call; no `pattern` + `glob` = file list | same lines in `grep -rn` format (+ Read of the expanded ranges) |
| `edit` | N exact replacements (`old_string`/`new_string`/`replace_all`) in one call, all or nothing; when a text is not found, the error shows the closest passage (other indentation, matching line, shared words) to copy exactly | snippets returned by N native `Edit` calls |
| `eco_report` | savings summary; `dashboard: true` starts the dashboard | – |

**Why batching**: every tool call is a full turn that re-reads the whole context from the prompt cache (≈ 75K
tokens per turn in a real session), so the number of calls drives the cost more than the size of each result.
All tools accept batches, and the session guidance asks for them.

**Default: strict main agent `eco`** (`settings.json` → `"agent": "token-eco:eco"`). In the real-session runs it
processed 6-10% fewer tokens than plain Claude Code (smaller context, fewer cache reads), while the "tools only" mode
did not (see Benchmarks); the dollar cost was about the same because it wrote more output. To use your usual agent
instead (it still gets the tools, the 5-line session guidance and the hook), remove the `"agent"` line from the
plugin's `settings.json`. The `eco` agent has no built-in Read/Grep/Glob/Edit/NotebookEdit, and
none of the rarely used automation/remote tools (Cron*, DesignSync, worktrees, PushNotification, RemoteTrigger,
ReportFindings, ScheduleWakeup, SendMessage, Workflow, ListAgents; since v0.7.5 also Artifact and SendFeedback, whose
descriptions are several thousand tokens re-read every turn, not re-measured). Measured (before v0.7.5): running as a custom agent costs ~5K extra
prompt tokens per session; with these removals the eco prefix is 39.3K tokens vs 40.0K for plain Claude Code (44.2K
before). It keeps Task, Bash, Write, WebFetch, WebSearch, Monitor, TaskStop, Skill and ToolSearch. To get a removed tool
back, delete it from `disallowedTools` in `agents/eco.md`. `alwaysLoad: true`: tools loaded upfront, no `ToolSearch` turn.

## Hook (every agent, including yours)

- **Compact Bash output**: tests, builds, installs and git commands are transparently rewritten to `server/dist/run.js`
  (exit code kept; errors and failures always kept). Detects tools run through `.venv/bin/`, `node_modules/.bin/`,
  `uv run`/`poetry run`, `python -m`. In lists like `cd x && pytest -q; git status` (`;`, `&&`, `||`), each noisy
  part is rewritten and the others kept verbatim; `| tail -N`, `| head -N` and `2>&1` are handled.
  Permissions are respected: a deny rule on any part → nothing rewritten; every part allowed (or git
  status/log/diff/show, `cd`) → allowed; otherwise Claude Code asks as usual. Anything with `$(…)`, backticks,
  heredocs, `( )`/`{ }`, loops/conditions, background `&` or watch/dev modes is left alone.
- **Read of a big file** (> 300 lines, no offset/limit) → refused once, and the message contains the outline (no wasted
  turn). **Grep in `content` mode** → refused once, pointing to `search`. The same call repeated within 10 minutes goes
  through, so an agent without the token-eco tools is never blocked.
- `/eco-adopt [agent…]`: adds the token-eco tools and a short guidance block to your agents that have a restricted
  `tools:` list (asks for confirmation, keeps `.bak` copies).
- `/eco-models [agent…]`: shows which model each subagent type really ran on (from the logs), how often its launch
  carried an explicit model, and a cheaper model where its role allows (no edit and no Bash → Haiku, the rest →
  Sonnet), with the estimated saving. It asks before changing any `model:`. The suggestion comes from the role only:
  answer quality is not measured. The same table is in the dashboard.

## Install

**Requirements**: Claude Code, and Node ≥ 22.13 on your `PATH` (`node -v`; the dashboard uses `node:sqlite`).
`server/dist/` is committed: nothing to build or `npm install`.

**1. Add the marketplace and install** (inside Claude Code):
```
/plugin marketplace add budocay/token-eco
/plugin install token-eco@token-eco-marketplace
```
or from a terminal:
```
claude plugin marketplace add budocay/token-eco
claude plugin install token-eco@token-eco-marketplace --scope user
```
From a local clone instead: `/plugin marketplace add /path/to/token-eco`.

**The MCP server is installed with the plugin**: there is no `claude mcp add` to run and nothing to put in your own
`.mcp.json`. The plugin ships its `.mcp.json`, and Claude Code starts `server/dist/index.js` from the installed copy
at every session (`alwaysLoad`: the 4 tools are there from the first turn). The hooks, agents and commands come the
same way. Tools are named `mcp__plugin_token-eco_token-eco__read` / `search` / `edit` / `eco_report`.

MCP server only, without the plugin (no hook, no agent, no command; the tools are then named
`mcp__token-eco__*`, which the dashboard's coverage does not count):
```
git clone https://github.com/budocay/token-eco
claude mcp add --scope user token-eco -- node /absolute/path/to/token-eco/server/dist/index.js
```
Do not do both: two copies of the server load the tool descriptions twice on every turn.

**2. Restart Claude Code** (close every running session: a session keeps the plugins it started with, and a
resumed one, `claude -c` / `--resume`, keeps its old main agent). Start a new one with `claude`.

**3. Check** that it is really used:
- `/mcp` → the `token-eco` server is connected (listed under the plugin). "Failed to connect": check `node -v`
  (≥ 22.13) in the shell Claude Code starts from, then restart. A second, failed `token-eco` entry only appears
  when Claude Code is opened inside a clone of this repository (its `.mcp.json` needs the plugin's path): disable it
  there with `"disabledMcpjsonServers": ["token-eco"]` in `.claude/settings.local.json`;
- `/eco-dashboard` → in **Sessions**, the **Agent** column shows `token-eco:eco` for the new sessions, and the
  ⚠ notes under "Real sessions" say what still bypasses the tools;
- `/eco-stats` → the same in the terminal.

**Update**: `claude plugin marketplace update token-eco-marketplace && claude plugin update token-eco@token-eco-marketplace --scope user`,
then restart. **Uninstall**: `/plugin` → token-eco → uninstall (your data stays in `~/.token-eco/`).

### If the tools are barely used

The tools only save tokens when the agents call them. Measured on real sessions, the usual causes are:
- **Another plugin sets the main agent** (`"agent"` in its `settings.json`): only one wins, and the tools then
  become optional. Disable that plugin, or remove the `"agent"` line from token-eco's `settings.json` if you prefer
  the other one (the hook still applies).
- **Your own agents have a `tools:` list** (typical for read-only reviewers: `Read, Grep, Glob`): they cannot call
  token-eco at all. Add `mcp__plugin_token-eco_token-eco__read, mcp__plugin_token-eco_token-eco__search` (read-only),
  or run `/eco-adopt`. If those files are generated, change the generator.
- **Agents read files through Bash** (`cat`, `sed -n`, `grep`): the hook redirects whole-file `cat` of big files,
  and the session guidance forbids the rest, but targeted `sed -n` / `grep` still go through.
- **The main thread only orchestrates**: in projects where it delegates everything, all the reading happens in
  subagents and the main conversation shows no token-eco call. Look at "Most used tools" (`sub:eco:…`) instead.

## Usage

- `/eco-stats [days]`: terminal summary: per-call estimates (today, 7 days, total, per tool, per project) and the **real
  sessions** of the last 30 days (or the given number of days) from the Claude Code logs: tool coverage, where the cost
  goes, cost per turn against the same number of days before, and the levers.
- `/eco-dashboard`: starts the dashboard on `http://127.0.0.1:4777` and opens the browser.
- `/eco-statusline`: savings in the Claude Code status line.
- Outside Claude Code: `node server/dist/cli.js <stats [days]|models [days]|statusline|dashboard|serve|stop>`.

**Dashboard**: project sidebar (all projects, or one, sorted by last activity, one colour each), period 7d/30d/90d/All,
model selector for pricing, KPIs (per-call estimates: dollars, tokens avoided, reduction, calls), a **Real sessions**
card (actual tokens per turn / per session and cost from the Claude Code logs, with vs without token-eco, recent
sessions with their main agent, ⚠ notes on what bypasses the tools), daily chart stacked by project (or by tool inside a
project) with a clickable legend, per-tool and per-project bars, pricing card, hook counters, filterable recent calls.
A project is its main git repository: sub-folders and git worktrees are grouped under it, and the project view has a
**Worktrees & folders** card; benchmark/temp folders (`excludeProjects`) are kept out of the sidebar.
Light/dark/auto theme, **EN/FR** language switch (defaults to the browser language). Listens on 127.0.0.1 only and
rejects foreign `Host` headers.

## Pricing and estimates

- Prices: official Anthropic table in `server/src/pricing.ts` (USD per million tokens, MTok; checked 2026-12-22).
  Fable 5.2 / 5 and Mythos are included; Haiku 5.5 requests above 100K prompt tokens are priced ×5; a model version
  missing from the table is priced like the newest listed model of its family.
- A tool result is written to the prompt cache once (5-minute write), then re-read from the cache on every later turn.
  So one saved token is worth `cacheWrite5m + laterTurns × cacheRead`. Default: Claude Sonnet 5.5, 10 later turns
  → $2.50 + 10 × $0.10 = **$3.50 per MTok saved**.
- Tokens are estimated at 1 token ≈ 2.5 characters (`server/src/tokens.ts`, the single place to change). Measured
  with the tokenizer of the current models (Claude 4.7 and later): 2.2-2.4 characters per token on TypeScript, 2.4 on
  Markdown. Until v0.7.4 the estimate was 4 characters: calls recorded before v0.7.5 count about 40% fewer tokens for
  the same text, and the token figures of the benchmarks below that are not read from the logs use the old estimate.
- Not counted: avoided round trips, nor the prior full read the native `Edit` requires.
- Display: tokens as `950`, `12.3K`, `4.56M` (exact value on hover); dollars as `$1.23`, `<$0.01`.

## Data and configuration

Everything lives in `~/.token-eco/` (override with `TOKEN_ECO_HOME`):
- `eco.db` (SQLite): one row per call (`ts`, `project` = main git repo, `workdir` = exact folder, `tool`,
  `returned_tokens`, `native_tokens_est`, `duration_ms`, `details`) and the hook `redirections`. Older databases are
  migrated in place automatically.
- `projects.json`: cache folder → main git repo.
- `config.json`: `model` (a key of `pricing.ts`, e.g. `claude-opus-5.5`, or `auto`), `laterTurns`, `port`,
  `excludeProjects`, `hook: { mode: "redirect" | "off", lineThreshold: 300 }`, `lang` (`auto` | `en` | `fr`: language
  of `/eco-stats` and the status line; `auto` follows `LANG`). Older keys are migrated automatically.
  `cacheWarning: { mode: "block" | "off", idleMinutes: 60, minTokens: 100000 }`: the warning before a message sent
  on an expired prompt cache (never in `claude -p` or SDK runs, never for slash commands).
  `subagents: { maxExplicitModel: "" | "haiku" | "sonnet" | "opus" }` (default `""` = off): an explicit `model`
  in a subagent launch overrides both the agent's own `model:` and `CLAUDE_CODE_SUBAGENT_MODEL`; with a cap, the
  hook drops any explicit model above it, so those two settings apply again (an agent declared `model: opus` stays
  on Opus). Dropped silently: also when you asked for that model in the chat.

## Benchmarks

Reports are generated locally and not committed.

**What was measured, version by version** (details in the sections below; every figure is reported as measured,
including when the plugin does not help):

| Version | Date | Change | Measure |
|---|---|---|---|
| 0.3 | 2026-10 | first tools + agent | A/B, 5 short tasks × 4, Sonnet: −8% cost |
| 0.4.1 | 2026-10-22 | warmup in the A/B bench | A/B t4-t5 × 4: −10%; real 6-step session: +17%, then −7% |
| 0.5.0-0.5.3 | 2026-10-22 | strict agent back as default | real session: 0% / −5% (strict), +22% / +6%; Opus: −1% / **−13%** |
| 0.6.x | 2026-10-23/26 | real-session dashboard, levers, audit | real usage, 30 days: coverage 4.7% (main), 1.2% (subagents) |
| 0.7.1-0.7.3 | 2026-10-27 | adoption diagnosis, `cat` redirect | adoption bench, 36/36: reviewer coverage 0% → 67%, cost within noise |
| 0.7.4 | 2026-10-28 | redirect only above 6,000 tokens | long task, 8 trials: **−37%**, p = 0.008 |
| 0.7.5 | 2026-11-24 | prices re-checked, token estimate | tokenizer: 2.2-2.4 chars per token (was assumed 4) |
| 0.7.6 | 2026-11-24 | a period only counts its own turns | 30-day bill shown $6,290 → real $2,362 |
| 0.7.7 | 2026-11-24 | calls counted once across overlapping sessions | "avoided" shown $88.50 → $62.10 (2.6% of the bill) |
| 0.7.8 | 2026-11-25 | subagent models, optional cap | 55 of 283 launches forced a model; re-priced saving $354 / 30 days; long task with Sonnet vs Opus subagents: same success, $1.17 vs $3.88 |
| 0.7.9-0.7.13 | 2026-12 | stats period and trend, Opus 5.6 / Sonnet 5.6 prices, image reads out of the coverage, Bash file reads counted | real usage, 30 days, $1,614: coverage 100% (main), 58% (subagents; 35% while screenshots counted as built-in reads); avoided $58.65 = 3.6% (est.); 5,262 Bash calls read or searched files without token-eco (about a third of all Bash output); cost per turn +28% vs the 30 days before (3 project/model pairs, tasks differ) |
| 0.7.13 | 2026-12-22 | A/B bench on the current models | 5 short tasks × 3 trials: cost −8% (Sonnet 5.6), −8% (Opus 5.6), **−13%** (Fable 5.2); tokens −21% / −27% / −28% |
| 0.7.14 | 2026-12-22 | warning before a message on an expired prompt cache | effect not measured yet; what it targets: $129 of cache re-writes in 30 days, 81 of 94 after more than 1 h |

**Offline** (`cd server && npm run bench`, free → `server/bench/RESULTS.md`): tool output compared with the real syntax
tree (TypeScript compiler, Python `ast`) on zod, ajv, the MCP SDK and the Python stdlib (~260 files, 2,600 symbols):

| | TypeScript | JavaScript | Python |
|---|---|---|---|
| outline: declarations found / relevant lines | 96% / 92% | 100% / 98% | 100% / 98% |
| outline: size vs native Read (median) | 10% | 6% | 8% |
| read symbol: exact block / correct start | 92% / 99% | 100% / 100% | 100% / 100% |
| read symbol: size vs native Read | 5% | 9% | 4% |

`search` gives exactly the same results as `grep` (10 patterns out of 10) for about 49% of the `grep -rn` tokens
(re-run on 2026-11-25, v0.7.8: the table above within one point).
Multi-language results (ctags ground truth): `node bench/languages.ts` → `server/bench/LANGUAGES.md`.

**Real A/B** (`npm run bench:ab -- --model sonnet --trials 4 [--tasks t4,t5]`, paid, capped by `--budget`): runs the
same tasks in `claude -p` with and without the plugin and compares real cost, context, turns and success →
`server/bench/AB.md`. Disable the installed plugin first. "native" = token-eco tools disallowed and hook off;
"eco" = plugin + `token-eco:eco` agent + hook. Results (Sonnet): v0.3 (t1-t5 × 4) eco −8% cost (≈ −10% without the
cold-cache bias, now removed by an uncounted warmup; `--no-warmup` to skip it). Latest run, v0.4.1, 4 trials each:

| Task | Native cost | Eco cost | Delta | Turns native / eco | Context (tok.) native / eco | Success |
|---|---|---|---|---|---|---|
| t4 (search + read + edit in zod) | $0.147 | $0.131 | **−11%** | 4.5 / 4.0 | 173K / 158K | 4/4 · 4/4 |
| t5 (feature + tests in `server/`) | $0.174 | $0.158 | **−9%** | 7.5 / 4.5 | 208K / 158K | 4/4 · 4/4 |
| **Total** | $0.321 | $0.288 | **−10%** | | | 16/16 |

The gain comes from fewer turns (one `search` + one `read` + one `edit` instead of Grep, Read, several Edit), not
from smaller results. Floor ≈ −10% on short tasks: ~32K tokens of fixed prompt per run. 4 trials: a gap of a few %
is noise.

**Current models** (2026-12-22, v0.7.13, t1-t5, 3 trials per task and per mode: 90 runs, no error, no contaminated
native run, $37.69 spent with the warmups; `--max-total` stops the bench before a total spend). Cost = sum over the
5 tasks of the mean cost of a run:

| Model | Native cost | Eco cost | Delta | Tokens native / eco | Success t1-t4 |
|---|---|---|---|---|---|
| Sonnet 5.6 | $0.849 | $0.779 | **−8%** | 722K / 569K (−21%) | 12/12 · 12/12 |
| Opus 5.6 | $1.702 | $1.567 | **−8%** | 708K / 517K (−27%) | 12/12 · 12/12 |
| Fable 5.2 | $3.543 | $3.080 | **−13%** | 779K / 561K (−28%) | 12/12 · 12/12 |

Eco is cheaper in each of the 15 task × model cells (−4% to −15%); permutation test stratified by task: p < 0.001
for each model. Limits: 3 trials, short tasks (2 to 10 turns) where the fixed prompt weighs the most, which is why
−21% to −28% of tokens only gives −8% to −13% of cost. The success of t5 was not verified in either mode: the bench
check ran `node --test test/`, which recent Node versions reject (fixed after this run), so t5 counts for its cost
only. These are short scripted tasks, not real sessions: see "Real usage" below for those.

**Real sessions** (`node bench/session-cost.ts <dir> <dir>… [--latest] [--cold]`: real cost from the Claude Code
session logs, subagents included; `--cold` removes the warm-cache bias of the first turn). A 6-step session on
click 8.5.0 (explore, fix a bug, add a type, rename across files, review with a subagent, changelog), Sonnet 5.5,
same prompts, warm cache, 9 hidden acceptance checks. Cost vs plain Claude Code:

| Run | token-eco (tools, default) | token-eco strict agent |
|---|---|---|
| 1 (v0.4, cold-corrected) | +17% | – |
| 2 (v0.4) | −7% | – |
| 3 (v0.5.0) | 0% | −5% |
| 4 (v0.5.1) | +22% | +6% |
| 5 (v0.5.3, **Opus 5.5**) | −1% (tokens −14%) | **−13%** (tokens −32%, 27 turns vs 37) |

Every session passed 9/9. Tokens actually processed (all cache reads/writes + output): the strict agent used
−10% (run 3) and −6% (run 4); the tools-only mode +4% and +29%.

**Honest conclusion: no measurable dollar saving on real sessions with Sonnet 5.5; a modest token saving with the
strict agent (2 runs, to confirm). With Opus 5.5 the strict agent saved 13% of the cost and 32% of the tokens
(1 run, to confirm):** plain Opus reads whole files (18 Read, 17 Edit in that session) where plain Sonnet uses
`grep`/`sed`, so the targeted tools have more to save. Cache reads are cheap ($0.10/MTok) so fewer tokens barely move the bill, but
they matter for subscription limits and context length. Plain Sonnet already reads sparingly (`grep -A`, `sed -n` chained in one Bash call); the cost is driven by the number
of turns, which the plugin does not reduce reliably, and session-to-session variance (±15%) is larger than any
effect. Where it measurably helps: short targeted tasks (−10% in the A/B above), very long test/build outputs
(Bash compaction), full reads of very large files (redirected to an outline), and the usage dashboard.
Lessons turned into fixes: search kept indentation (copied into edits), failed `edit` batches now show the
closest passage so the retry takes one call.

**Real usage** (30 days of the author's own Claude Code logs, several projects, read by the dashboard; 2026-10-27).
Benchmarks say what the tools can save; this says whether they were used:

| | token-eco calls | built-in calls | share |
|---|---|---|---|
| main conversation | 21 | 445 | 4.7% |
| subagents | 112 | 9,685 | 1.2% |

Estimated savings: about $3 on a $4,283 bill (< 0.1%); subagents were 44% of that bill. The logs gave the reasons,
now shown as ⚠ notes in the dashboard: another plugin's main agent won over `token-eco:eco` in the recent
sessions; the read-only project agents (reviewers, security, architecture) only had `Read, Grep, Glob`; and
subagents read files through Bash: over 9,680 Bash calls, `cat` returned 8 MB, `sed -n` 7 MB and `grep` 4.8 MB, all
re-read on every later turn. Fixes: the hook also redirects `cat -n`, multi-file and chained `cat`; the guidance
forbids reading through Bash; the dashboard shows the main agent of each session. Same day, after the other agent
plugin was removed and the reviewers got `read`/`search`: a frontend reviewer used token-eco for **55%** of its file
calls (62 vs 50; 0% before) and the frontend producer for 21% (50 vs 191, mostly native `Edit`). One project, a few
hours: to confirm over the next weeks with the same dashboard.

**Real usage, one month later** (same logs, 30 days up to 2026-11-24, v0.7.7; 19 sessions, 8 projects):

| | 2026-10-27 | 2026-11-24 |
|---|---|---|
| main conversation: token-eco share of file calls | 4.7% | **100%** (2,257 vs 0) |
| subagents: token-eco share of file calls | 1.2% | **20%** (2,131 vs 8,762) |
| Bash calls compacted | – | 15% (4,318 of 28,679) |
| estimated savings / real bill | $3 / $4,283¹ (< 0.1%) | $62 / $2,366 (2.6%) |
| subagents' share of the bill | 44% | 62% |

¹ Computed before the v0.7.6 fix, which counted whole sessions resumed from earlier months: over-stated.

The main conversation is covered; the bill is now mostly subagents, and "estimated savings" stays an estimate (assumed
built-in output, extra turns not counted). What the same logs showed, and what was done about it:

- **Two dashboard figures were wrong** and are fixed: the bill of a period (v0.7.6) and the avoided total, counted
  twice when two sessions of a project overlapped (v0.7.7; the total now matches the database to the token).
- **Project agents with a closed `tools:` list never called token-eco** (9 agents, 0 calls): `/eco-adopt`.
- **Launches forcing a model**: 55 of 283 subagent launches in 10 days passed `model: "opus"`, which overrides both
  the agent's `model:` and `CLAUDE_CODE_SUBAGENT_MODEL` (an agent declared `sonnet` ran 585 turns on Opus in a day).
  Re-pricing the period's subagent tokens with the model each role suggests: $354 of $1,477. v0.7.8: `/eco-models`,
  the guidance line and the optional cap. Checked with two `claude -p` trials: a launch asked on Opus ran on Sonnet.
- **Reads through Bash are already targeted**: of 4,101 `sed` reads, 2,981 chain several ranges in one command and
  only 49 return more than 20K characters (17 of 5,314 for `grep`). Redirecting them would return the same lines
  and cost a turn: not done.
- **Identical re-reads** (same call, nothing edited in between): 13% of the characters read (15.8M of 121.2M), but
  12.9M come from the built-in `Read` of subagents and 1.2M from token-eco. A re-read cache in `read`: not done.
- **1-hour prompt cache**: on the main thread, $358 of writes against an estimated $808 with the 5-minute cache
  (rebuilds after idle gaps): keep it. For subagents, $571 against an estimated $500: no clear gain either way.
- **Removing `Artifact` and `SendFeedback` from the eco agent** (v0.7.5): 33,208 prompt tokens with or without, in
  `claude -p` (4 trials): no gain measured in that mode.

**Adoption benchmark** (`npm run bench:adoption -- [--dry] [--models sonnet,opus] [--trials 3]`, paid except
`--dry`; → `server/bench/ADOPTION.md`). A small multi-agent project like the real ones: an orchestrator `CLAUDE.md`
that delegates, a read-only `reviewer` agent with a `tools:` list, a `producer` agent, two 454-line specs. Tasks:
t6 = find 3 spec/code discrepancies through the reviewer, t7 = implement a spec requirement through the producer
(hidden test). The copy of the plugin installed on the account is disabled in every run (otherwise its `"agent"`
also applies to the native runs). 2026-10-27, v0.7.3, 3 trials per cell, 36/36 successes, $11.40:

| Main model | Task | Cost vs native: eco-before / eco-after | Reviewer coverage: before → after | Producer coverage | Bash file reads native → eco |
|---|---|---|---|---|---|
| Sonnet | t6 review | +22% / +22% | 0% → **67%** | – | 0 → 0 |
| Sonnet | t7 feature | +1% / −1% | – | 100% | 3.3 (16 KB) → ≤ 1 (≤ 1 KB) |
| Opus | t6 review | +4% / −6% | 0% → **39%** | – | 0 → 0 |
| Opus | t7 feature | −1% / −3% | – | 90-100% | 3.0 (15 KB) → ≤ 2 (≤ 2 KB) |

(Subagents ran on Sonnet in both cases, through `CLAUDE_CODE_SUBAGENT_MODEL`, as in real use.) Giving the reviewer
`read`/`search` makes it use them; the producer uses them almost always; Bash file reads nearly disappear. No
measurable saving on these short tasks. The +22% on the Sonnet review was traced in the logs to the hook, not to a
fixed cost: it refused the reviewer's read of a 454-line spec (~3.6K tokens) and pointed it to a tool it did not
have, so the reviewer retried and read more. v0.7.4 only redirects files above 6,000 tokens too; re-run: −11% / +4%
(noise).

**Long task** (t8: review → fix → review again → implement → final review, 5 delegations, same spec and files
needed again and again; v0.7.4, Sonnet, **8 trials per variant**, random variant order, exact permutation test).
`eco-agent` is a control: the eco agent's discipline written for the built-in tools, no token-eco tools, no hook.

| Variant | Mean cost ± sd | vs native | p (exact) | Subagent coverage | Bash file reads |
|---|---|---|---|---|---|
| native | $2.38 ± 0.60 | – | – | 0% | 15.6 |
| eco-agent (agent only) | $1.98 ± 0.61 | −17% | 0.20 | 0% | 16.1 |
| eco-before (plugin, reviewer without the tools) | $2.09 ± 0.62 | −12% | 0.36 | 26% | 8.3 |
| **eco-after (plugin, reviewer with read/search)** | **$1.49 ± 0.51** | **−37%** | **0.008** | 74% | 5.4 |

32/32 successes. With the subagents that read using the tools, the long session costs **37% less**, significant
after Holm correction for the 3 comparisons; the main agent alone (−17%) or the plugin without adoption (−12%) do
not explain it. With an Opus orchestrator (3 trials only): −21% to −31%, not significant. Full report, method and
limits: [`docs/rapport-benchmarks.pdf`](docs/rapport-benchmarks.pdf) (French).

**Subagent model** (same long task t8, plugin on, Sonnet orchestrator, `--sub-model`; v0.7.8, 2026-11-25, 4 trials
per side, $20.18 spent). Does the task need Opus subagents?

| Subagents | Success | Mean cost ± sd | Subagent turns | Subagent coverage |
|---|---|---|---|---|
| Sonnet 5.5 | 4/4 | **$1.17 ± 0.32** | 27.5 | 72% |
| Opus 5.5 | 4/4 | $3.88 ± 0.90 | 51.5 | 95% |

Same success (3 constants fixed, test suite and hidden test passing) for 3.3 times the cost with Opus subagents:
every Opus run cost more than every Sonnet run (exact permutation test, p = 0.029), and they also took more turns.
Limits: one task that every variant has always passed, so it shows that Sonnet is enough here, not that it matches
Opus on harder work (security review, architecture); the check is pass/fail, not a quality grade; the two sides ran
one after the other, not interleaved; 4 trials.

**Lesson**: with a plugin like this one, adoption matters more than tool quality. Check the **Agent** column and the
coverage cards before reading any saving.

## Development

```
cd server && npm install
npm test               # node:test
npm run typecheck
npm run build          # esbuild bundle → dist/index.js (MCP), cli.js, hook.js, run.js
```
Commit `server/dist/` after a build: the plugin runs from it.

## License

Personal project, provided as is. MIT (see `LICENSE`).
