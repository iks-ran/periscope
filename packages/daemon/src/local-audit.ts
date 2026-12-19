/**
 * Local same-machine audit: `periscope sessions | view | expand`, for a reviewer agent (or a
 * human) working beside the audited agent on the same machine.
 *
 * Reads the daemon's state snapshots (persist.ts, schema version 1) straight from disk: no
 * daemon connection and no ingest token. That works inside harness sandboxes that block
 * loopback, and it gives a reviewer no way to inject events. Strictly read-only: nothing under
 * the state directory is created, changed or deleted. Every text field is redacted again on
 * load. Live state (running calls, compaction) is shown as the daemon last wrote it, with the
 * snapshot's age: no "finished" guesses here either.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "@periscope/shared/redact";
import { parseRunRef } from "./pages.ts";
import { readSnapshot, readSnapshotMeta, readSnapshots, type SessionFile, type SnapshotEntry, snapshotPromptPreview, type SnapshotWant } from "./persist.ts";
import { activityOf, type SessionRecord } from "./session-store.ts";
import { expandRunStep, getRunTuiView, ToolError } from "./tools.ts";

export const LOCAL_COMMANDS = ["sessions", "view", "expand"] as const;
export type LocalCommand = (typeof LOCAL_COMMANDS)[number];

export interface LocalIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: (s: string) => void;
  err: (s: string) => void;
  now?: number;
}

const MAX_CHARS_LIMIT = 64 * 1024;

export const LOCAL_USAGE = `usage:
  periscope sessions [--all] [--json]
      sessions recorded for this directory: the same directory, a subdirectory, a parent
      directory (not your home directory or /), or the same git repository (worktrees too)
  periscope view [<session>] [<run_id>] [--json]
      a run's prompt, timeline with the agent's narration, live state and final response.
      r3 shows run 3's latest 200 steps; r3.1, r3.2, ... its fixed pages of 200 steps
  periscope expand [<session>] <run_id> <step_id> [--max-chars N] [--json]
      one step's full input and output (N up to ${MAX_CHARS_LIMIT}, default 20000)

Run them from the project directory. <session> is a session id or a unique prefix of one (at
least 4 characters). Without it: the most recently active matching session that is not the
caller's own (a session whose id is in the caller's environment, e.g. CLAUDE_CODE_SESSION_ID).
Reads the daemon's snapshots in ~/.periscope/state ($PERISCOPE_HOME/state); never contacts
the daemon and never changes anything.
`;

class UsageError extends Error {}
class LocalError extends Error {}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Opts {
  json: boolean;
  all: boolean;
  maxChars?: number;
  pos: string[];
}

function parseArgs(cmd: LocalCommand, argv: string[]): Opts {
  const o: Opts = { json: false, all: false, pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") o.json = true;
    else if (a === "--all" && cmd === "sessions") o.all = true;
    else if ((a === "--max-chars" || a.startsWith("--max-chars=")) && cmd === "expand") {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0 || n > MAX_CHARS_LIMIT) throw new UsageError(`--max-chars needs a whole number from 1 to ${MAX_CHARS_LIMIT}`);
      o.maxChars = n;
    } else if (a.startsWith("-")) throw new UsageError(`unknown option ${a}`);
    else o.pos.push(a);
  }
  return o;
}

function runArg(a: string): string {
  if (!parseRunRef(a)) throw new UsageError(`not a run id: ${a} (run ids look like r12, pages of long runs like r12.3)`);
  return a;
}

function stepArg(a: string): number {
  const n = Number(a.replace(/^#/, ""));
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`not a step id: ${a} (step ids look like 7 or #7)`);
  return n;
}

// ---------------------------------------------------------------------------
// Which sessions belong to "here"
// ---------------------------------------------------------------------------

export type Relation = "same dir" | "subdir" | "parent dir" | "same repo";

const inside = (child: string, parent: string) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readSmall(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The git directory shared by all worktrees of the repository containing `start`, found from
 * the files alone (no git process): `.git` directory, or a `.git` file's gitdir + commondir.
 */
export function gitCommonDir(start: string): string | undefined {
  for (let d = start; ; d = path.dirname(d)) {
    const g = path.join(d, ".git");
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(g);
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return realOr(g);
    if (st?.isFile()) {
      let gitdir: string;
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(g));
        if (!m) return undefined;
        gitdir = path.resolve(d, m[1]!);
      } catch {
        return undefined;
      }
      try {
        return realOr(path.resolve(gitdir, readSmall(path.join(gitdir, "commondir")).trim()));
      } catch {
        return realOr(gitdir); // a submodule or plain gitdir link: its own repository
      }
    }
    if (path.dirname(d) === d) return undefined;
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

interface Ctx {
  io: LocalIo;
  now: number;
  /** realpath of the caller's working directory */
  here: string;
  home: string;
  hereRepo: string | undefined;
  stateDir: string;
  /** Values of the caller's environment: a harness that exports its session id marks "self". */
  selfIds: Set<string>;
  listing?: { entries: SnapshotEntry[]; skipped: number };
}

function context(io: LocalIo): Ctx {
  const here = realOr(io.cwd);
  const homeDir = io.env.HOME || os.homedir();
  return {
    io,
    now: io.now ?? Date.now(),
    here,
    home: realOr(homeDir),
    hereRepo: gitCommonDir(here),
    stateDir: path.join(io.env.PERISCOPE_HOME || path.join(homeDir, ".periscope"), "state"),
    selfIds: new Set(Object.values(io.env).filter((v): v is string => typeof v === "string" && v.length >= 8)),
  };
}

function relationTo(ctx: Ctx, there: string): Relation | undefined {
  if (there === ctx.here) return "same dir";
  if (inside(there, ctx.here)) return "subdir";
  if (inside(ctx.here, there) && there !== ctx.home && path.dirname(there) !== there) return "parent dir";
  if (ctx.hereRepo && gitCommonDir(there) === ctx.hereRepo) return "same repo";
  return undefined;
}

function listing(ctx: Ctx): { entries: SnapshotEntry[]; skipped: number } {
  if (ctx.listing) return ctx.listing;
  try {
    const r = readSnapshots(ctx.stateDir, ctx.now);
    return (ctx.listing = { entries: r.entries, skipped: r.skipped.length });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      throw new LocalError(
        `no session snapshots at ${ctx.stateDir}: the periscope daemon has not written any yet (it needs a release with session persistence), or this sandbox hides the directory (Antigravity: start agy with --add-dir ${ctx.stateDir})`,
      );
    if (code === "EACCES" || code === "EPERM") throw new LocalError(`cannot read ${ctx.stateDir} (${code}): this sandbox may block it (Antigravity: --add-dir ${ctx.stateDir})`);
    throw new LocalError(`cannot read ${ctx.stateDir}: ${code ?? (e as Error).message}`);
  }
}

interface Found {
  entry: SnapshotEntry;
  /** Metadata and live state only; a command loads the steps it needs with readSnapshot(). */
  rec: SessionRecord;
  relation: Relation | undefined;
  self: boolean;
}

interface Scan {
  found: Found[];
  /** Valid sessions left out because they belong to other directories. */
  others: number;
  /** Sessions whose project directory no longer exists. */
  gone: number;
}

/** Sessions whose snapshot `want` accepts, newest activity first. Reads no run files. */
function scan(ctx: Ctx, want: (doc: SessionFile, relation: Relation | undefined) => boolean): Scan {
  const out: Scan = { found: [], others: 0, gone: 0 };
  for (const entry of listing(ctx).entries) {
    let cwd: string;
    try {
      cwd = fs.realpathSync(entry.doc.cwd);
    } catch {
      out.gone++;
      continue;
    }
    const relation = relationTo(ctx, cwd);
    if (!want(entry.doc, relation)) {
      if (!relation) out.others++;
      continue;
    }
    try {
      out.found.push({ entry, rec: readSnapshotMeta(entry), relation, self: ctx.selfIds.has(entry.doc.session_id) });
    } catch {
      out.gone++; // restoreSession: the cwd vanished in between
    }
  }
  out.found.sort((a, b) => b.rec.last_activity_at - a.rec.last_activity_at);
  return out;
}

/** Shortest prefix (8+ chars) telling this id apart from every other snapshot's id. */
function shortId(ctx: Ctx, id: string): string {
  const ids = listing(ctx).entries.map((e) => e.doc.session_id);
  for (let n = 8; n < id.length; n++) {
    const p = id.slice(0, n);
    if (!ids.some((x) => x !== id && x.startsWith(p)) && !/[-_]$/.test(p)) return p;
  }
  return id;
}

function select(ctx: Ctx, arg: string | undefined): { f: Found; note?: string } {
  if (arg !== undefined) {
    if (arg.length < 4) throw new UsageError("give at least 4 characters of the session id");
    const { found } = scan(ctx, (doc) => doc.session_id.startsWith(arg));
    const exact = found.find((f) => f.rec.session_id === arg);
    if (exact) return { f: exact };
    if (found.length === 1) return { f: found[0]! };
    if (!found.length) throw new LocalError(`no session matches "${arg}" (periscope sessions --all lists every session)`);
    throw new LocalError(`"${arg}" matches ${found.length} sessions (${found.map((f) => shortId(ctx, f.rec.session_id)).join(", ")}): give more of the id`);
  }
  const { found } = scan(ctx, (doc, rel) => rel !== undefined && doc.run_ids.length > 0);
  const cands = found.filter((f) => !f.self);
  // "Own" = its id is in the caller's environment, which a reviewer started by another agent
  // inherits from that agent: say what was skipped, so it can still be named explicitly.
  const own = found.filter((f) => f.self).map((f) => shortId(ctx, f.rec.session_id));
  const ownNote = own.length ? `Skipped as your own (its id is in your environment, possibly inherited from a parent agent): ${own.join(", ")}; name it to view it anyway.` : "";
  if (!cands.length)
    throw new LocalError(found.length ? `no other session with runs recorded for ${ctx.here}. ${ownNote}` : `no session with runs recorded for ${ctx.here} (periscope sessions --all lists every session)`);
  const rest = cands.slice(1);
  const picked = rest.length
    ? `Picked the most recently active of ${cands.length} matching sessions. Others: ${rest
        .slice(0, 5)
        .map((x) => `${shortId(ctx, x.rec.session_id)} (${x.rec.harness}, ${x.rec.status})`)
        .join(", ")}${rest.length > 5 ? ", ..." : ""}.`
    : "";
  return { f: cands[0]!, note: [picked, ownNote].filter(Boolean).join("\n") || undefined };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Agent and tool text can hold terminal escape sequences (colors, but also title or clipboard
 * writes): drop CSI/OSC sequences, show other control characters as U+FFFD, keep \n and \t.
 */
export function plain(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "\uFFFD");
}

/** JSON.stringify leaves C1 controls and line separators raw: escape them too. */
function json(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) + "\n";
}

const p2 = (n: number) => String(n).padStart(2, "0");

function clock(ts: number, now: number): string {
  const d = new Date(ts);
  const t = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return d.toDateString() === new Date(now).toDateString() ? t : `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${t}`;
}

function ago(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

const when = (ctx: Ctx, ts: number) => `${clock(ts, ctx.now)} (${ago(ts, ctx.now)})`;
const indent = (text: string, pad = "  ") => text.split("\n").map((l) => (l ? pad + l : l)).join("\n");
const projectOf = (rec: SessionRecord) => `${redactSecrets(rec.project)}${rec.branch ? ` (${redactSecrets(rec.branch)})` : ""}`;

function activityText(ctx: Ctx, rec: SessionRecord): string | undefined {
  const a = activityOf(rec);
  if (!a) return undefined;
  const what = a.kind === "question" ? `waiting for the human's answer: ${a.label}` : a.label;
  return `${what} · ${a.state} since ${when(ctx, a.since)}`;
}

const runCount = (f: Found) => f.entry.doc.run_count ?? f.entry.doc.run_ids.length;

function summary(ctx: Ctx, f: Found) {
  const r = f.rec;
  const activity = activityOf(r);
  return {
    session_id: r.session_id,
    harness: r.harness,
    project: redactSecrets(r.project),
    branch: redactSecrets(r.branch),
    status: r.status,
    cwd: redactSecrets(r.cwd),
    relation: f.relation ?? null,
    self: f.self,
    run_count: runCount(f),
    last_activity_at: r.last_activity_at,
    saved_at: f.entry.doc.saved_at,
    last_prompt_preview: snapshotPromptPreview(f.entry),
    ...(activity ? { activity } : {}),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function sessions(ctx: Ctx, o: Opts): void {
  if (o.pos.length) throw new UsageError(`unexpected argument ${o.pos[0]}`);
  const s = scan(ctx, (_doc, rel) => o.all || rel !== undefined);
  if (o.json) {
    ctx.io.out(json({ cwd: ctx.here, sessions: s.found.map((f) => summary(ctx, f)), ...(o.all ? {} : { other_sessions: s.others }) }));
    return;
  }
  const L: string[] = [];
  if (!s.found.length) L.push(o.all ? `No sessions recorded in ${ctx.stateDir}.` : `No sessions recorded for ${ctx.here}.`);
  else L.push(o.all ? `All recorded sessions, newest first (you are in ${ctx.here}):` : `Sessions recorded for ${ctx.here}, newest first:`);
  for (const f of s.found) {
    const r = f.rec;
    const sm = summary(ctx, f);
    L.push(
      "",
      `${shortId(ctx, r.session_id)}  ${r.harness}  ${r.status}  ${projectOf(r)}  ${sm.run_count} run${sm.run_count === 1 ? "" : "s"}  last event ${ago(r.last_activity_at, ctx.now)}${f.self ? "  (your own session)" : ""}`,
    );
    if (f.relation !== "same dir") L.push(`  where:    ${redactSecrets(r.cwd)} (${f.relation ?? "other directory"})`);
    if (sm.last_prompt_preview) L.push(`  prompt:   "${sm.last_prompt_preview}"`);
    const act = activityText(ctx, r);
    if (act) L.push(`  activity: ${act}`);
  }
  const notes: string[] = [];
  if (!o.all && s.others) notes.push(`${s.others} more session${s.others === 1 ? "" : "s"} in other directories: periscope sessions --all`);
  if (s.gone) notes.push(`${s.gone} session${s.gone === 1 ? "" : "s"} left out: project directory no longer exists`);
  const bad = listing(ctx).skipped;
  if (bad) notes.push(`${bad} snapshot${bad === 1 ? "" : "s"} skipped: unreadable or of another schema version`);
  if (s.found.length) notes.push("Details: periscope view <session> [<run_id>]");
  if (notes.length) L.push("", ...notes);
  ctx.io.out(plain(L.join("\n")) + "\n");
}

/** Read the run (or the newest one) with only the pages needed: those shown, or the one holding a step. */
function loadRun(f: Found, ref?: string, step_id?: number) {
  const want: SnapshotWant = ref === undefined ? {} : parseRunRef(ref)!;
  const s = readSnapshot(f.entry, { ...want, ...(step_id !== undefined ? { step_id } : {}) });
  const again = s.unreadable.length ? `Not readable right now (being rewritten?): ${s.unreadable.join(" ")}. Try again.` : undefined;
  // Asked for by name (or the page of the step asked for): don't report it as "not found".
  if (again && (step_id !== undefined || s.unreadable.some((id) => id === ref || id === want.run_id))) throw new LocalError(again);
  return { ...s, again };
}

function view(ctx: Ctx, o: Opts): void {
  const pos = o.pos;
  if (pos.length > 2) throw new UsageError(`unexpected argument ${pos[2]}`);
  let sessionArg: string | undefined;
  let run: string | undefined;
  if (pos.length === 2) [sessionArg, run] = [pos[0], runArg(pos[1]!)];
  else if (pos.length === 1) {
    if (parseRunRef(pos[0]!)) run = pos[0];
    else sessionArg = pos[0];
  }
  const { f, note } = select(ctx, sessionArg);
  const { record: r, saved_at, unreadable, again } = loadRun(f, run);
  const v = getRunTuiView(r, run ? { run_id: run } : {});
  const id = shortId(ctx, r.session_id);
  if (o.json) {
    ctx.io.out(json({ session_id: r.session_id, cwd: redactSecrets(r.cwd), relation: f.relation ?? null, self: f.self, saved_at, ...(unreadable.length ? { unreadable_runs: unreadable } : {}), ...v }));
    return;
  }
  const L: string[] = [];
  L.push(`Session ${r.session_id} · ${r.harness} · ${projectOf(r)} · ${r.status}${f.self ? " · your own session" : ""}`);
  L.push(`Directory: ${redactSecrets(r.cwd)}${f.relation && f.relation !== "same dir" ? ` (${f.relation})` : ""}`);
  L.push(`Snapshot written ${when(ctx, saved_at)}; live state below is as of then.`);
  if (note) L.push(note);
  if (again) L.push(again);
  L.push("", `Run ${v.page ?? v.run_id} · started ${when(ctx, v.started_at)} · ${v.ended_at ? `ended ${clock(v.ended_at, ctx.now)}` : "not ended"}`);
  if (v.origin) L.push(`Origin: ${v.origin}`);
  L.push("Prompt:", indent(v.prompt || "(empty: hooks may have been installed mid-session)"));
  L.push("", "Timeline:", ...(v.timeline.length ? v.timeline.map((l) => indent(l)) : ["  (no tool calls)"]));
  const live = v as Record<string, unknown>;
  if (Array.isArray(live.in_flight)) {
    L.push("", "In flight:");
    for (const e of live.in_flight as { call: string; since: number; state: string; narration?: string; narration_truncated?: boolean; question?: unknown; awaiting_reply?: boolean }[]) {
      L.push(`  - ${e.call} · ${e.state} since ${when(ctx, e.since)}${e.awaiting_reply ? " · waiting for the human's reply" : ""}`);
      if (e.narration) L.push(indent(`says: "${e.narration}"${e.narration_truncated ? " (cut at the storage limit)" : ""}`, "    "));
      if (e.question !== undefined) L.push("    question:", indent(JSON.stringify(e.question, null, 2) ?? "", "      "));
    }
  }
  const c = live.compacting as { trigger: string | null; instructions: string | null; since: number; state?: string } | undefined;
  if (c) {
    L.push("", `Compacting [${c.trigger ?? "?"}] · ${c.state ?? "running"} since ${when(ctx, c.since)}`);
    if (c.instructions) L.push(indent(`instructions: ${c.instructions}`));
  }
  if (Array.isArray(live.subagents)) L.push("", "Subagents:", ...(live.subagents as string[]).map((s) => `  - ${s}`));
  if ("run_end" in v) L.push("", `Final response and live state: ${v.run_end}.`);
  else L.push("", "Final response:", indent(v.final_response ?? (v.ended_at ? "(none recorded)" : "(run not finished)")));
  L.push("", `Recent runs: ${v.recent_run_ids.join(" ")}`);
  L.push(`More: periscope view ${id} <run_id> · periscope expand ${id} ${v.run_id} <step_id>`);
  ctx.io.out(plain(L.join("\n")) + "\n");
}

function expand(ctx: Ctx, o: Opts): void {
  const pos = o.pos;
  if (pos.length < 2 || pos.length > 3) throw new UsageError("expand needs [<session>] <run_id> <step_id>");
  const [sessionArg, runS, stepS] = pos.length === 3 ? pos : [undefined, ...pos];
  const run_id = runArg(runS!);
  const step_id = stepArg(stepS!);
  const { f, note } = select(ctx, sessionArg);
  const { record, saved_at } = loadRun(f, run_id, step_id);
  const x = expandRunStep(record, { run_id, step_id, ...(o.maxChars ? { max_chars: o.maxChars } : {}) });
  if (o.json) {
    ctx.io.out(json({ session_id: f.rec.session_id, saved_at, ...x }));
    return;
  }
  const L: string[] = [];
  const exit = x.exit_code !== undefined ? ` · exit ${x.exit_code}` : "";
  L.push(`Session ${shortId(ctx, f.rec.session_id)} · run ${x.run_id} · step #${x.step_id} · ${x.tool}${exit}${x.is_error ? " · failed" : ""}`);
  L.push(x.line);
  if (note) L.push(note);
  if (x.narration) L.push("", `Says${x.narration_truncated ? " (cut at the storage limit)" : ""}:`, indent(x.narration));
  L.push("", "Input:", indent(x.input || "(empty)"));
  L.push("", "Output:", indent(x.output || "(empty)"));
  if (x.truncated) L.push("", `(Truncated: the daemon stores at most 64 KB per field; this view shows ${o.maxChars ?? 20_000} characters, --max-chars up to ${MAX_CHARS_LIMIT}.)`);
  ctx.io.out(plain(L.join("\n")) + "\n");
}

/** Entry point for the CLI. Returns the exit code: 0 ok, 1 not found or unreadable, 2 usage. */
export function runLocalAudit(cmd: LocalCommand, argv: string[], io: LocalIo): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(LOCAL_USAGE);
    return 0;
  }
  try {
    const o = parseArgs(cmd, argv);
    const ctx = context(io);
    if (cmd === "sessions") sessions(ctx, o);
    else if (cmd === "view") view(ctx, o);
    else expand(ctx, o);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`periscope ${cmd}: ${e.message}\n\n${LOCAL_USAGE}`);
      return 2;
    }
    if (e instanceof LocalError || e instanceof ToolError) {
      io.err(`periscope ${cmd}: ${plain(e.message)}\n`);
      return 1;
    }
    throw e;
  }
}
