/**
 * Session snapshots on disk, so a daemon restart (deploy, reboot) keeps recorded runs.
 *
 * Layout, schema version 2, under ~/.periscope/state (dirs 0700, files 0600):
 *
 *   <session dir>/session.json         metadata + live state (small; rewritten on most changes)
 *   <session dir>/run-r3.json          one per run: prompt, final response, step range
 *   <session dir>/run-r3.2.json        one per page of 200 steps (pages.ts); a full page is
 *                                      rewritten only when the storage limits trim it
 *
 * <session dir> is the session id when it is a plain token, else "h." + sha256(id).
 * Each file carries its `version`. Version 1 (a run and its last 200 steps in one run-r3.json)
 * is still read; such a session is rewritten as version 2, run by run, once it changes, so one
 * that never changes stays readable by older releases. Because versions are checked per file, a
 * session caught between the two loads normally. Any other version is skipped and left alone.
 * Pages are written before their run, and runs before session.json: a reader can see newer
 * steps than the run file lists, never a run that lists steps missing on disk.
 * The local audit CLI (local-audit.ts) reads these files directly through readSnapshots(), so
 * change the format only with a new version.
 *
 * Only what the store already holds is written: redacted and bounded before storage. On load
 * every text field is redacted again (patterns may have improved since) and re-capped.
 * Writes: atomic (tmp with O_EXCL|O_NOFOLLOW, then rename), throttled (~1.5 s) except for
 * Stop/SessionEnd and shutdown, which write at once. Restored live state follows the
 * no-guessing rule: running calls become "unknown" (with their original `since`) until the
 * next event or the stale sweep ends them.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Harness, SessionStatus } from "@periscope/shared/protocol";
import { redactAndTruncate, redactSecrets } from "@periscope/shared/redact";
import { pageId, pageOf, parseRunRef, RUN_ID, stepRange, STEPS_PER_PAGE } from "./pages.ts";
import { PathSandbox } from "./sandbox.ts";
import { type InFlight, lastHumanPrompt, LIMITS, type Narration, narrationKey, pageSteps, promptPreview, recordBytes, redactValue, type Run, type SessionRecord, type SessionStore, type Step, type SubagentInfo } from "./session-store.ts";

export const STATE_VERSION = 2;
export const SESSION_FILE = "session.json";
export const DEFAULT_FLUSH_MS = 1500;
/** Refuse to parse anything bigger (a full page is far below this). */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DIR_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,127}|h\.[0-9a-f]{64})$/;

/** Directory name for a session id; never contains a path separator or dot-segment. */
export function sessionDirName(session_id: string): string {
  return PLAIN_ID.test(session_id) ? session_id : `h.${crypto.createHash("sha256").update(session_id).digest("hex")}`;
}

/** File of a run ("r3") or of one of its pages ("r3.2"). */
export const runFileName = (id: string) => `run-${id}.json`;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const Num = z.number().finite();
const NarrationS = z.object({ text: z.string(), truncated: z.boolean() });

const StepS = z.object({
  step_id: z.number().int().nonnegative(),
  tool: z.string().max(4096),
  use_id: z.string().max(512).optional(),
  input: z.unknown(),
  output: z.string(),
  output_truncated: z.boolean(),
  output_meta: z.object({ count: Num.optional() }).optional(),
  exit_code: z.number().int().optional(),
  is_error: z.boolean(),
  ts: Num,
  step_index: z.number().int().nonnegative().optional(),
  line: z.string(),
  narration: NarrationS.optional(),
  details_dropped: z.boolean().optional(),
});

/** One page's worth of steps with consecutive ids. */
const StepsS = z
  .array(StepS)
  .max(STEPS_PER_PAGE)
  .refine((a) => a.every((s, i) => s.step_id === a[0]!.step_id + i), "step ids are not consecutive");

const RunHeadS = z.object({
  run_id: z.string().regex(RUN_ID),
  prompt: z.string(),
  started_at: Num,
  ended_at: Num.optional(),
  dropped_steps: z.number().int().nonnegative(),
  last_step: z.number().int().nonnegative(),
  origin: z.enum(["subagent_report", "question_reply"]).optional(),
  final_response: z.string().optional(),
});

const RunFileS = z.object({ version: z.literal(STATE_VERSION), session_id: z.string(), run: RunHeadS });
const PageFileS = z.object({ version: z.literal(STATE_VERSION), session_id: z.string(), run_id: z.string(), page: z.number().int().positive(), steps: StepsS });
const RunFileV1S = z.object({ version: z.literal(1), session_id: z.string(), run: RunHeadS.omit({ last_step: true }).extend({ steps: StepsS }) });
type RunData = z.infer<typeof RunHeadS> & { steps: z.infer<typeof StepsS> };

const InFlightS = z.object({
  key: z.string().min(1).max(512),
  use_id: z.string().max(512).optional(),
  tool: z.string().max(256),
  line: z.string(),
  since: Num,
  state: z.enum(["running", "unknown"]),
  question: z.unknown().optional(),
  awaiting_reply: z.boolean().optional(),
  narration: NarrationS.optional(),
});

const SubagentS = z.object({
  id: z.string().min(1).max(512),
  type: z.string().optional(),
  model: z.string().optional(),
  started_at: Num,
  ended_at: Num.optional(),
  steps: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  last_tool: z.string(),
  last_ts: Num,
  last_message: z.string().optional(),
  name: z.string().optional(),
  last_message_to_parent: z.string().optional(),
});

const SessionFileS = z.object({
  version: z.union([z.literal(1), z.literal(STATE_VERSION)]),
  session_id: z.string().min(1).max(256),
  harness: Harness,
  cwd: z.string().min(1).max(4096),
  branch: z.string().max(1024),
  status: SessionStatus,
  transcript_path: z.string().max(4096).optional(),
  run_seq: z.number().int().nonnegative(),
  created_at: Num,
  last_activity_at: Num,
  run_ids: z.array(z.string().regex(RUN_ID)).max(LIMITS.runsPerSession),
  /** For `periscope sessions`, which reads no run files. Absent in version 1. */
  run_count: z.number().int().nonnegative().optional(),
  last_prompt_preview: z.string().max(1024).optional(),
  in_flight: z.array(InFlightS).max(LIMITS.inFlightPerSession),
  done_ids: z.array(z.string().max(512)).max(LIMITS.doneIdsPerSession),
  compacting: z.object({ trigger: z.string().optional(), instructions: z.string().optional(), since: Num, state: z.literal("unknown").optional() }).optional(),
  subagents: z.array(SubagentS).max(LIMITS.subagentsPerSession),
  /** Narration not yet attached to a stored step (e.g. of a running call). */
  narrations: z.array(z.tuple([z.string().min(1).max(512), NarrationS])).max(LIMITS.doneIdsPerSession),
  saved_at: Num,
});
export type SessionFile = z.infer<typeof SessionFileS>;

// ---------------------------------------------------------------------------
// Record <-> file
// ---------------------------------------------------------------------------

export function sessionFile(rec: SessionRecord, now: number): SessionFile {
  const attached = new Set<string>();
  for (const r of rec.runs)
    for (const s of r.steps) {
      const k = s.narration ? narrationKey(s) : undefined;
      if (k) attached.add(k);
    }
  return {
    version: STATE_VERSION,
    session_id: rec.session_id,
    harness: rec.harness,
    cwd: rec.cwd,
    branch: rec.branch,
    status: rec.status,
    ...(rec.transcript_path !== undefined ? { transcript_path: rec.transcript_path } : {}),
    run_seq: rec.run_seq,
    created_at: rec.created_at,
    last_activity_at: rec.last_activity_at,
    run_ids: rec.runs.map((r) => r.run_id),
    run_count: rec.runs.length,
    last_prompt_preview: promptPreview(lastHumanPrompt(rec)),
    in_flight: [...rec.in_flight.values()],
    done_ids: rec.done_ids,
    ...(rec.compacting ? { compacting: rec.compacting } : {}),
    subagents: [...rec.subagents.values()],
    narrations: [...rec.narrations].filter(([k]) => !attached.has(k)),
    saved_at: now,
  };
}

const R = (s: string) => redactSecrets(s);
const Ro = (s: string | undefined) => (s === undefined ? undefined : redactSecrets(s));

function restoreNarration(n: Narration): Narration {
  const r = redactAndTruncate(n.text, LIMITS.narrationBytes);
  return { text: r.text, truncated: n.truncated || r.truncated };
}

function restoreStep(s: z.infer<typeof StepS>): Step {
  const o = redactAndTruncate(s.output, LIMITS.fieldBytes);
  return {
    ...s,
    tool: R(s.tool),
    input: redactValue(s.input, LIMITS.fieldBytes),
    output: o.text,
    output_truncated: s.output_truncated || o.truncated,
    line: R(s.line),
    narration: s.narration && restoreNarration(s.narration),
  };
}

function restoreRun(r: RunData): Run {
  return {
    ...r,
    prompt: redactAndTruncate(r.prompt, LIMITS.promptBytes).text,
    final_response: r.final_response === undefined ? undefined : redactAndTruncate(r.final_response, LIMITS.finalResponseBytes).text,
    steps: r.steps.map(restoreStep),
  };
}

/**
 * "restart": the daemon takes the session back after being down, when a call seen running may
 * have ended meanwhile, so running calls and compaction become "unknown" (no guessing).
 * "snapshot": a read-only view of the file as the running daemon last wrote it (local CLI).
 */
export type RestoreMode = "restart" | "snapshot";

function restoreInFlight(e: z.infer<typeof InFlightS>, mode: RestoreMode): InFlight {
  return {
    ...e,
    tool: R(e.tool),
    line: R(e.line),
    question: e.question === undefined ? undefined : redactValue(e.question, LIMITS.questionBytes),
    narration: e.narration && restoreNarration(e.narration),
    state: mode === "snapshot" || e.awaiting_reply ? e.state : "unknown",
  };
}

function restoreSubagent(t: z.infer<typeof SubagentS>): SubagentInfo {
  return { ...t, type: Ro(t.type), model: Ro(t.model), last_tool: R(t.last_tool), last_message: Ro(t.last_message), name: Ro(t.name), last_message_to_parent: Ro(t.last_message_to_parent) };
}

/** Build a record from a validated session file and its runs (cwd must still exist). */
export function restoreSession(doc: SessionFile, runs: RunData[], mode: RestoreMode = "restart"): SessionRecord {
  const sandbox = new PathSandbox(doc.cwd); // realpath; throws if the directory is gone
  const restoredRuns = runs.map(restoreRun);
  const seq = Math.max(doc.run_seq, ...restoredRuns.map((r) => Number(r.run_id.slice(1))));
  const narrations = new Map<string, Narration>();
  for (const r of restoredRuns)
    for (const s of r.steps) {
      const k = narrationKey(s);
      if (k && s.narration) narrations.set(k, s.narration);
    }
  for (const [k, n] of doc.narrations) narrations.set(k, restoreNarration(n));
  while (narrations.size > LIMITS.doneIdsPerSession) narrations.delete(narrations.keys().next().value!);
  return {
    bytes: recordBytes(restoredRuns),
    session_id: doc.session_id,
    harness: doc.harness,
    cwd: sandbox.root,
    sandbox,
    project: path.basename(sandbox.root) || sandbox.root,
    branch: R(doc.branch),
    status: doc.status,
    pairing_token: "", // set by SessionStore.restore
    transcript_path: doc.transcript_path,
    runs: restoredRuns,
    run_seq: seq,
    created_at: doc.created_at,
    last_activity_at: doc.last_activity_at,
    in_flight: new Map(doc.in_flight.map((e) => [e.key, restoreInFlight(e, mode)])),
    done_ids: doc.done_ids,
    compacting: doc.compacting && {
      trigger: Ro(doc.compacting.trigger),
      instructions: doc.compacting.instructions === undefined ? undefined : redactAndTruncate(doc.compacting.instructions, LIMITS.questionBytes).text,
      since: doc.compacting.since,
      state: mode === "snapshot" ? doc.compacting.state : "unknown",
    },
    subagents: new Map(doc.subagents.map((t) => [t.id, restoreSubagent(t)])),
    narrations,
  };
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/** Create (0700) or check a private directory: a real directory (not a symlink) owned by us. */
function ensurePrivateDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${path.basename(dir)} is not a directory`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${path.basename(dir)} is not owned by this user`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/**
 * Atomic replace, same pattern as write_feedback. No fsync: losing the newest snapshot on a
 * power cut is acceptable, and a damaged file is skipped on load.
 */
function writeAtomic(target: string, data: string): void {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeSync(fd, data);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Read a regular file (never through a symlink), bounded, as JSON. */
function readJson(file: string): unknown {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.size > MAX_FILE_BYTES) throw new Error("file too large");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

const versionOf = (v: unknown): unknown => (v && typeof v === "object" ? (v as { version?: unknown }).version : undefined);

/**
 * A session directory's session.json, validated. Returns the version instead when the file
 * is of another schema version; throws if it is unreadable or invalid. Changes nothing.
 */
function readSessionDoc(dir: string): { doc: SessionFile } | { version: unknown } {
  const raw = readJson(path.join(dir, SESSION_FILE));
  const version = versionOf(raw);
  if (version !== STATE_VERSION && version !== 1) return { version };
  const parsed = SessionFileS.safeParse(raw);
  if (!parsed.success) throw new Error("invalid session file");
  return { doc: parsed.data };
}

/** A run file of either version. Version 1 comes with its steps; version 2 has them in pages. */
function readRunFile(dir: string, session_id: string, run_id: string): { run: RunData; v1: boolean } {
  const raw = readJson(path.join(dir, runFileName(run_id)));
  const v1 = versionOf(raw) === 1;
  let f: { session_id: string; run: RunData };
  if (v1) {
    const old = RunFileV1S.parse(raw);
    f = { ...old, run: { ...old.run, last_step: old.run.steps[old.run.steps.length - 1]?.step_id ?? old.run.dropped_steps } };
  } else {
    const head = RunFileS.parse(raw);
    f = { ...head, run: { ...head.run, steps: [] } };
  }
  if (f.session_id !== session_id || f.run.run_id !== run_id) throw new Error("file does not match its name");
  return { run: f.run, v1 };
}

function readPage(dir: string, session_id: string, run_id: string, page: number): RunData["steps"] {
  const f = PageFileS.parse(readJson(path.join(dir, runFileName(pageId(run_id, page)))));
  if (f.session_id !== session_id || f.run_id !== run_id || f.page !== page || f.steps.some((s) => pageOf(s.step_id) !== page)) throw new Error("file does not match its name");
  return f.steps;
}

/**
 * Load the pages holding steps `from` to `to` (as far as they were kept) into a version 2 run.
 * The newest page may hold steps written after the run file: they count.
 */
function loadPages(dir: string, session_id: string, run: RunData, from: number, to: number, skip: (page_id: string) => void): void {
  if (run.last_step <= run.dropped_steps) return;
  for (let p = pageOf(Math.max(from, run.dropped_steps + 1)); p <= pageOf(Math.min(to, run.last_step)); p++) {
    try {
      run.steps.push(...readPage(dir, session_id, run.run_id, p));
    } catch {
      skip(pageId(run.run_id, p));
    }
  }
  run.last_step = Math.max(run.last_step, run.steps[run.steps.length - 1]?.step_id ?? 0);
}

/** The store needs steps without gaps: after an unreadable page, keep only what follows it. */
function closeGaps(run: RunData): void {
  let i = run.steps.length;
  while (i > 0 && run.steps[i - 1]!.step_id === run.last_step - (run.steps.length - i)) i--;
  run.steps = run.steps.slice(i);
  run.dropped_steps = run.last_step - run.steps.length;
}

/** Every run a session file lists, with all its steps; unreadable runs and pages are reported and skipped. */
function readRuns(dir: string, doc: SessionFile, skip: (id: string) => void): { runs: RunData[]; v1: Set<string> } {
  const runs: RunData[] = [];
  const v1 = new Set<string>();
  for (const id of doc.run_ids) {
    try {
      const r = readRunFile(dir, doc.session_id, id);
      if (r.v1) v1.add(id);
      else loadPages(dir, doc.session_id, r.run, 1, r.run.last_step, skip);
      closeGaps(r.run);
      runs.push(r.run);
    } catch {
      skip(id);
    }
  }
  return { runs, v1 };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface PersistOptions {
  /** State directory, e.g. ~/.periscope/state. */
  dir: string;
  store: SessionStore;
  /** Throttle for ordinary changes; urgent ones (Stop, session end) are written at once. */
  flushMs?: number;
  log?: (m: string) => void;
}

export class SessionPersistence {
  readonly dir: string;
  private readonly store: SessionStore;
  private readonly flushMs: number;
  private readonly log: (m: string) => void;
  /** session id -> runs and pages changed since the last write (the session file is always rewritten). */
  private readonly pending = new Map<string, Set<string>>();
  /** session id -> runs whose file on disk is still version 1. */
  private readonly v1Runs = new Map<string, Set<string>>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private lastErrorLog = 0;

  constructor(o: PersistOptions) {
    this.dir = o.dir;
    this.store = o.store;
    this.flushMs = o.flushMs ?? DEFAULT_FLUSH_MS;
    this.log = o.log ?? (() => {});
  }

  private sessionDir(session_id: string): string {
    return path.join(this.dir, sessionDirName(session_id));
  }

  /** `parts`: changed runs ("r3") and pages ("r3.2"). */
  markDirty(session_id: string, parts: string[], urgent: boolean): void {
    if (this.closed) return;
    let p = this.pending.get(session_id);
    if (!p) this.pending.set(session_id, (p = new Set()));
    for (const id of parts) p.add(id);
    if (urgent) this.flush(session_id);
    else if (!this.timer) {
      // A throttle, not a debounce: steady activity still reaches disk every flushMs.
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flushAll();
      }, this.flushMs);
      this.timer.unref();
    }
  }

  /** The session was evicted: drop its files. */
  remove(session_id: string): void {
    if (this.closed) return;
    this.pending.delete(session_id);
    this.v1Runs.delete(session_id);
    try {
      this.removeDir(session_id);
    } catch (e) {
      this.error(session_id, e);
    }
  }

  /** Delete a session's directory, but never through a symlinked (or foreign) state dir. */
  private removeDir(session_id: string): void {
    ensurePrivateDir(this.dir);
    fs.rmSync(this.sessionDir(session_id), { recursive: true, force: true });
  }

  flush(session_id: string): void {
    const parts = this.pending.get(session_id);
    if (!parts) return;
    this.pending.delete(session_id);
    try {
      this.write(session_id, parts);
    } catch (e) {
      // Keep the marks: the next scheduled flush (or shutdown) retries.
      const p = this.pending.get(session_id) ?? new Set();
      for (const id of parts) p.add(id);
      this.pending.set(session_id, p);
      this.error(session_id, e);
    }
  }

  flushAll(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const id of [...this.pending.keys()]) this.flush(id);
  }

  /** Shutdown: write everything pending, then ignore later changes. */
  close(): void {
    this.flushAll();
    this.closed = true;
  }

  /** Startup failed (e.g. another daemon owns the port): write nothing, so its newer files stay. */
  discard(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.closed = true;
  }

  private write(session_id: string, parts: Set<string>): void {
    const rec = this.store.get(session_id);
    if (!rec) return this.removeDir(session_id);
    const dir = this.sessionDir(session_id);
    ensurePrivateDir(this.dir);
    ensurePrivateDir(dir);
    const v1 = this.v1Runs.get(session_id);
    const changed = new Set([...parts].map((id) => parseRunRef(id)?.run_id));
    const keep = new Set<string>();
    const heads: Run[] = [];
    // Order matters (see the top of this file): pages, runs, session file, then deletions.
    for (const run of rec.runs) {
      const all = v1?.has(run.run_id) && changed.has(run.run_id); // first change of a version 1 run: rewrite it whole
      if (run.last_step > run.dropped_steps)
        for (let page = pageOf(run.dropped_steps + 1); page <= pageOf(run.last_step); page++) {
          const id = pageId(run.run_id, page);
          keep.add(runFileName(id));
          if (all || parts.has(id)) writeAtomic(path.join(dir, runFileName(id)), JSON.stringify({ version: STATE_VERSION, session_id, run_id: run.run_id, page, steps: pageSteps(run, page) }));
        }
      keep.add(runFileName(run.run_id));
      if (all || parts.has(run.run_id)) heads.push(run);
    }
    for (const { steps: _steps, trimmed_to: _trimmed, ...run } of heads) writeAtomic(path.join(dir, runFileName(run.run_id)), JSON.stringify({ version: STATE_VERSION, session_id, run }));
    writeAtomic(path.join(dir, SESSION_FILE), JSON.stringify(sessionFile(rec, Date.now())));
    for (const run of heads) v1?.delete(run.run_id);
    for (const f of fs.readdirSync(dir)) {
      if ((f.startsWith("run-") && !keep.has(f)) || (f.startsWith(".") && f.endsWith(".tmp"))) fs.rmSync(path.join(dir, f), { force: true });
    }
  }

  private error(session_id: string, e: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorLog < 60_000) return;
    this.lastErrorLog = now;
    const code = (e as NodeJS.ErrnoException).code;
    this.log(`state: write failed for session ${session_id.slice(0, 8)}: ${code ?? (e instanceof Error ? e.message : String(e))}`);
  }

  /**
   * Read every snapshot (call before any event is ingested). Skips, and leaves alone, files
   * of another schema version; removes snapshots idle past the eviction age, and damaged ones
   * once they are that old too. Sessions whose cwd no longer exists are skipped.
   */
  load(now: number = Date.now()): SessionRecord[] {
    let names: string[];
    try {
      ensurePrivateDir(this.dir);
      names = fs.readdirSync(this.dir);
    } catch (e) {
      this.log(`state: cannot use the state directory: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      return [];
    }
    const out: SessionRecord[] = [];
    for (const name of names.sort()) {
      if (!DIR_NAME.test(name)) continue;
      try {
        const rec = this.loadOne(name, now);
        if (rec) out.push(rec);
      } catch (e) {
        this.log(`state: skipped ${name.slice(0, 8)}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
    }
    return out;
  }

  private loadOne(name: string, now: number): SessionRecord | undefined {
    const dir = path.join(this.dir, name);
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return undefined;
    const expired = now - st.mtimeMs > LIMITS.endedEvictMs;
    let read: ReturnType<typeof readSessionDoc>;
    try {
      read = readSessionDoc(dir);
    } catch (e) {
      if (expired) fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    if (!("doc" in read)) {
      this.log(`state: skipped ${name.slice(0, 8)}: schema version ${JSON.stringify(read.version)}`);
      return undefined;
    }
    const doc = read.doc;
    if (sessionDirName(doc.session_id) !== name) throw new Error("session id does not match its directory");
    if (now - doc.last_activity_at > LIMITS.endedEvictMs) {
      fs.rmSync(dir, { recursive: true, force: true });
      return undefined;
    }
    const { runs, v1 } = readRuns(dir, doc, (id) => this.log(`state: ${name.slice(0, 8)}: run ${id} unreadable, skipped`));
    const rec = restoreSession(doc, runs); // throws if cwd is gone (kept on disk for a later start)
    if (v1.size) this.v1Runs.set(doc.session_id, v1);
    return rec;
  }
}

// ---------------------------------------------------------------------------
// Read-only access (local audit CLI)
// ---------------------------------------------------------------------------

/** A valid, unexpired session snapshot found on disk; its runs are read only on demand. */
export interface SnapshotEntry {
  dir: string;
  doc: SessionFile;
}

/**
 * List the snapshots in a state directory without changing anything there: no mkdir, chmod
 * or deletion, even of expired or damaged files (that is the daemon's job). Skips what the
 * daemon would not load: other schema versions, invalid files, id/directory mismatches and
 * sessions idle past the eviction age. Refuses a state directory that is a symlink, like the
 * daemon; ownership is not checked here, because harness sandboxes may remap user ids.
 */
export function readSnapshots(stateDir: string, now: number = Date.now()): { entries: SnapshotEntry[]; skipped: { name: string; reason: string }[] } {
  const st = fs.lstatSync(stateDir); // ENOENT/EACCES go to the caller
  if (!st.isDirectory()) throw new Error(`${stateDir} is not a directory`);
  const entries: SnapshotEntry[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const name of fs.readdirSync(stateDir).sort()) {
    if (!DIR_NAME.test(name)) continue;
    const dir = path.join(stateDir, name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const read = readSessionDoc(dir);
      if (!("doc" in read)) {
        skipped.push({ name, reason: `schema version ${JSON.stringify(read.version)}` });
        continue;
      }
      if (sessionDirName(read.doc.session_id) !== name) throw new Error("session id does not match its directory");
      if (now - read.doc.last_activity_at > LIMITS.endedEvictMs) continue;
      entries.push({ dir, doc: read.doc });
    } catch (e) {
      skipped.push({ name, reason: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
    }
  }
  return { entries, skipped };
}

/** A snapshot's metadata and live state as a record WITHOUT runs. Throws if the session's cwd is gone. */
export function readSnapshotMeta(entry: SnapshotEntry): SessionRecord {
  return restoreSession(entry.doc, [], "snapshot");
}

/** Preview of the last prompt a human typed; version 1 files don't store it, so look it up. */
export function snapshotPromptPreview(entry: SnapshotEntry): string {
  const { doc, dir } = entry;
  if (doc.last_prompt_preview !== undefined) return promptPreview(redactSecrets(doc.last_prompt_preview));
  for (const id of [...doc.run_ids].reverse()) {
    try {
      const { run } = readRunFile(dir, doc.session_id, id);
      if (!run.origin) return promptPreview(redactSecrets(run.prompt));
    } catch {
      // unreadable: try the one before
    }
  }
  return "";
}

/** What to load of a run: the latest steps (default), one page, or the page holding one step. */
export interface SnapshotWant {
  run_id?: string;
  page?: number;
  step_id?: number;
}

/**
 * Read one run of a snapshot, and only the page files needed: every text field redacted again,
 * live state kept as the daemon wrote it ("snapshot" mode). Without `run_id`: the newest
 * readable run. The record's other runs are empty stand-ins that only carry their ids.
 */
export function readSnapshot(entry: SnapshotEntry, want: SnapshotWant = {}): { record: SessionRecord; saved_at: number; unreadable: string[] } {
  const { dir, doc } = entry;
  const unreadable: string[] = [];
  let found: RunData | undefined;
  for (const id of want.run_id !== undefined ? doc.run_ids.filter((r) => r === want.run_id) : [...doc.run_ids].reverse()) {
    try {
      const { run, v1 } = readRunFile(dir, doc.session_id, id);
      const { from, to } = want.step_id !== undefined ? { from: want.step_id, to: want.step_id } : stepRange(run.last_step, want.page);
      if (!v1) loadPages(dir, doc.session_id, run, from, to, (p) => unreadable.push(p));
      found = run;
      break;
    } catch {
      unreadable.push(id);
    }
  }
  const runs = doc.run_ids
    .filter((id) => !unreadable.includes(id))
    .map((id): RunData => (id === found?.run_id ? found : { run_id: id, prompt: "", started_at: 0, dropped_steps: 0, last_step: 0, steps: [] }));
  return { record: restoreSession(doc, runs, "snapshot"), saved_at: doc.saved_at, unreadable };
}
