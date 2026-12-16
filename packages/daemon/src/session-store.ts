/**
 * In-memory session/run/step store with ring buffers (snapshotted to disk by persist.ts).
 *
 * Everything is redacted BEFORE storage (redact-then-truncate), so nothing that
 * leaves the daemon can carry a raw secret, whichever tool returns it.
 */
import crypto from "node:crypto";
import path from "node:path";
import type { HookEvent, SessionActivity, SessionStatus, SessionSummary } from "@periscope/shared/protocol";
import { redactAndTruncate, redactSecrets } from "@periscope/shared/redact";
import { clip, foldCall, foldStep } from "./fold.ts";
import { PathSandbox } from "./sandbox.ts";

export const LIMITS = {
  runsPerSession: 20,
  stepsPerRun: 200,
  subagentsPerSession: 50,
  inFlightPerSession: 50,
  /** Recently finished tool ids, to ignore a late (out-of-order) start for them. */
  doneIdsPerSession: 200,
  questionBytes: 8 * 1024,
  subagentMessageChars: 300,
  fieldBytes: 64 * 1024,
  promptBytes: 64 * 1024,
  finalResponseBytes: 64 * 1024,
  narrationBytes: 8 * 1024,
  endedEvictMs: 24 * 3600_000,
  /** Sessions with no activity this long are marked ended (agy has no end event). */
  staleAfterMs: 12 * 3600_000,
} as const;

export interface Step {
  step_id: number;
  tool: string;
  use_id?: string;
  /** Redacted tool input; strings capped, whole value replaced by a string if too big. */
  input: unknown;
  /** Redacted, truncated text form of the tool output. */
  output: string;
  output_truncated: boolean;
  output_meta?: { count?: number };
  /** Exit code recovered from the transcript (Codex shell calls). */
  exit_code?: number;
  is_error: boolean;
  ts: number;
  /** Antigravity transcript index, for late output recovery. */
  step_index?: number;
  /** Folded TUI line (redacted). */
  line: string;
  /** Assistant text written just before this call (Claude Code transcript; redacted, capped). */
  narration?: Narration;
}

export interface Narration {
  /** Redacted text, capped at LIMITS.narrationBytes (the only cut applied when stored). */
  text: string;
  /** True only when LIMITS.narrationBytes cut the text. */
  truncated: boolean;
}

/** Tools that ask the human a question (both confirmed live: Claude Code, Codex 0.173). */
const QUESTION_TOOLS = new Set(["AskUserQuestion", "request_user_input_async", "ask_question"]);
/**
 * Codex's question tool returns {"accepted":true} at once; the human's answer arrives later as
 * a prompt wrapped in <send_user_message_question_reply>. Such a question stays pending past
 * Stop until the next prompt.
 */
const ASYNC_QUESTION_TOOLS = new Set(["request_user_input_async"]);

/** Prompts the harness injects for a subagent/background-task report, not typed by the human. */
const SUBAGENT_REPORT = /^\s*<(agent-message|task-notification)[\s>]/;
/** Codex wraps the human's answer to an async question like this. */
const QUESTION_REPLY = /^\s*<send_user_message_question_reply>/;

export interface InFlight {
  /** use_id, or a synthetic key when the harness gave none. */
  key: string;
  use_id?: string;
  tool: string;
  /** Folded one-line call (redacted). */
  line: string;
  since: number;
  /** "unknown": no use_id, so the end can't be paired reliably. */
  state: "running" | "unknown";
  /** AskUserQuestion: redacted questions with all options (capped). */
  question?: unknown;
  /** Async question accepted by the harness, waiting for the human's reply prompt. */
  awaiting_reply?: boolean;
  /** Narration that introduced this call, as stored (full text, storage cap only). */
  narration?: Narration;
}

export interface SubagentInfo {
  id: string;
  type?: string;
  model?: string;
  started_at: number;
  ended_at?: number;
  steps: number;
  errors: number;
  last_tool: string;
  last_ts: number;
  /** Redacted preview of its final message (SubagentStop). */
  last_message?: string;
  /** agy: Role given by the parent's invoke_subagent (e.g. "File Reader"). */
  name?: string;
  /**
   * agy: redacted preview of the child's latest successful send_message whose Recipient is
   * this (root) session. Content only: NOT a confirmed final report and NOT completion.
   */
  last_message_to_parent?: string;
}

export interface Run {
  run_id: string;
  prompt: string;
  started_at: number;
  ended_at?: number;
  steps: Step[];
  /** Steps evicted from this run by the ring buffer. */
  dropped_steps: number;
  /**
   * subagent_report: prompt injected by the harness for a subagent/background-task report.
   * question_reply: the human's answer to an async question, wrapped by the harness.
   */
  origin?: "subagent_report" | "question_reply";
  final_response?: string;
}

export interface SessionRecord {
  session_id: string;
  harness: HookEvent["harness"];
  cwd: string;
  sandbox: PathSandbox;
  project: string;
  branch: string;
  status: SessionStatus;
  pairing_token: string;
  transcript_path?: string;
  runs: Run[];
  run_seq: number;
  created_at: number;
  last_activity_at: number;
  /** Tool calls started but not yet confirmed finished (main agent only). */
  in_flight: Map<string, InFlight>;
  done_ids: string[];
  /** state "unknown": restored after a daemon restart, so it may have ended meanwhile. */
  compacting?: { trigger?: string; instructions?: string; since: number; state?: "unknown" };
  /** Subagents seen via SubagentStart (or their tool calls), keyed by agent id. */
  subagents: Map<string, SubagentInfo>;
  /** Narration recovered per use_id (bounded), kept until the call's step exists. */
  narrations: Map<string, Narration>;
}

export type StoreChange = { type: "upsert"; session: SessionSummary } | { type: "remove"; session_id: string };

export interface StoreOptions {
  hostName: string;
  /** Resolve the git branch for a cwd (async, best effort). */
  getBranch?: (cwd: string) => Promise<string>;
  onChange?: (change: StoreChange) => void;
  /**
   * Something to persist changed: session metadata/live state, plus the listed runs.
   * `urgent` (Stop, session end) asks for an immediate write instead of a throttled one.
   */
  onDirty?: (session_id: string, run_ids: string[], urgent: boolean) => void;
}

/** Deep-redact every string in a JSON-ish value and cap its size. */
export function redactValue(v: unknown, maxBytes: number): unknown {
  const walk = (x: unknown, depth: number): unknown => {
    if (typeof x === "string") return redactSecrets(x);
    if (depth > 30 || x === null || typeof x !== "object") return x;
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, y] of Object.entries(x)) out[k] = walk(y, depth + 1);
    return out;
  };
  const red = walk(v, 0);
  const json = JSON.stringify(red);
  if (json !== undefined && Buffer.byteLength(json) > maxBytes) return redactAndTruncate(json, maxBytes).text;
  return red;
}

/** Codex sends tool_input as a JSON-encoded string; decode objects/arrays so folding sees fields. */
export function decodeJsonString(v: unknown): unknown {
  if (typeof v !== "string" || !/^\s*[{[]/.test(v)) return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Text form of a tool response (Claude Bash returns {stdout, stderr}; others vary). */
export function outputToText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.stdout === "string" || typeof o.stderr === "string") {
      const parts = [o.stdout, o.stderr ? `[stderr]\n${o.stderr}` : ""].filter((p) => typeof p === "string" && p);
      return parts.join("\n");
    }
    // MCP-style content arrays
    if (Array.isArray(o.content) && o.content.every((c) => c && typeof c === "object" && "text" in c)) {
      return (o.content as Array<{ text: unknown }>).map((c) => String(c.text)).join("\n");
    }
  }
  return JSON.stringify(v, null, 2) ?? "";
}

function outputMeta(v: unknown): Step["output_meta"] {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const count = [o.numLines, o.numMatches, o.numFiles].find((x) => typeof x === "number") as number | undefined;
  return count === undefined ? undefined : { count };
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 4) || "x";

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly opts: StoreOptions;

  constructor(opts: StoreOptions) {
    this.opts = opts;
  }

  get(session_id: string): SessionRecord | undefined {
    return this.sessions.get(session_id);
  }

  all(): SessionRecord[] {
    return [...this.sessions.values()];
  }

  summaries(): SessionSummary[] {
    return this.all().map((s) => this.summary(s));
  }

  summary(s: SessionRecord): SessionSummary {
    const last = s.runs[s.runs.length - 1];
    return {
      session_id: s.session_id,
      project: redactSecrets(s.project),
      branch: redactSecrets(s.branch),
      harness: s.harness,
      status: s.status,
      pairing_token: s.pairing_token,
      last_prompt_preview: lastHumanPrompt(s).replace(/\s+/g, " ").slice(0, 160),
      run_count: s.runs.length,
      last_activity_at: s.last_activity_at,
      ...(activityOf(s) ? { activity: activityOf(s) } : {}),
    };
  }

  private emit(s: SessionRecord): void {
    this.opts.onChange?.({ type: "upsert", session: this.summary(s) });
  }

  private dirty(rec: SessionRecord, runs: (Run | undefined)[] = [], urgent = false): void {
    if (!this.opts.onDirty || this.sessions.get(rec.session_id) !== rec) return;
    const ids = new Set<string>();
    for (const r of runs) if (r) ids.add(r.run_id);
    this.opts.onDirty(rec.session_id, [...ids], urgent);
  }

  /**
   * Add a session loaded from disk (persist.ts). Its pairing token is derived again from this
   * daemon's host name. Returns false if the id is already live.
   */
  restore(rec: SessionRecord): boolean {
    if (this.sessions.has(rec.session_id)) return false;
    rec.pairing_token = pairingToken(this.opts.hostName, rec.project, rec.session_id);
    this.sessions.set(rec.session_id, rec);
    this.refreshBranch(rec);
    return true;
  }

  /** Get or create (also for mid-session events after a daemon restart). Throws if cwd is unusable. */
  private ensure(ev: HookEvent): SessionRecord {
    const existing = this.sessions.get(ev.session_id);
    if (existing) return existing;
    const sandbox = new PathSandbox(ev.cwd); // realpath; throws on a missing/relative cwd
    const project = path.basename(sandbox.root) || sandbox.root;
    const rec: SessionRecord = {
      session_id: ev.session_id,
      harness: ev.harness,
      cwd: sandbox.root,
      sandbox,
      project,
      branch: "",
      status: "idle",
      pairing_token: pairingToken(this.opts.hostName, project, ev.session_id),
      transcript_path: ev.transcript_path,
      runs: [],
      run_seq: 0,
      created_at: ev.ts,
      last_activity_at: ev.ts,
      in_flight: new Map(),
      done_ids: [],
      narrations: new Map(),
      subagents: new Map(),
    };
    this.sessions.set(ev.session_id, rec);
    this.refreshBranch(rec);
    return rec;
  }

  refreshBranch(rec: SessionRecord): void {
    if (!this.opts.getBranch) return;
    this.opts.getBranch(rec.cwd).then(
      (b) => {
        if (b !== rec.branch && this.sessions.get(rec.session_id) === rec) {
          rec.branch = b;
          this.emit(rec);
          this.dirty(rec);
        }
      },
      () => {},
    );
  }

  private newRun(rec: SessionRecord, prompt: string, ts: number): Run {
    const run: Run = {
      run_id: `r${++rec.run_seq}`,
      prompt: redactAndTruncate(prompt, LIMITS.promptBytes).text,
      started_at: ts,
      steps: [],
      dropped_steps: 0,
    };
    rec.runs.push(run);
    if (rec.runs.length > LIMITS.runsPerSession) rec.runs.splice(0, rec.runs.length - LIMITS.runsPerSession);
    return run;
  }

  private currentRun(rec: SessionRecord, ts: number): Run {
    const last = rec.runs[rec.runs.length - 1];
    if (last && last.ended_at === undefined) return last;
    return this.newRun(rec, "", ts); // tool activity without a captured prompt
  }

  /**
   * Apply one normalized hook event. Returns the touched session and, for
   * tool results, the new step (so the caller can schedule transcript enrichment).
   */
  ingest(ev: HookEvent): { session: SessionRecord; run?: Run; step?: Step } {
    const rec = this.ensure(ev);
    const lastBefore = rec.runs[rec.runs.length - 1];
    rec.last_activity_at = Math.max(rec.last_activity_at, ev.ts);
    if (ev.transcript_path) rec.transcript_path = ev.transcript_path;
    let out: { session: SessionRecord; run?: Run; step?: Step } = { session: rec };

    switch (ev.kind) {
      case "session_start":
        if (rec.status === "ended") rec.status = "idle"; // resumed
        break;
      case "user_prompt": {
        this.endInFlight(rec); // a new prompt confirms the previous turn's calls are over
        const last = rec.runs[rec.runs.length - 1];
        const prompt = redactAndTruncate(ev.prompt ?? "", LIMITS.promptBytes).text;
        // agy reports the prompt on every invocation: same prompt + open run => same run.
        if (last && last.ended_at === undefined && (last.prompt === prompt || (last.prompt === "" && last.steps.length === 0))) {
          last.prompt = prompt;
          out.run = last;
        } else {
          if (last && last.ended_at === undefined) last.ended_at = ev.ts; // superseded (e.g. interrupted)
          out.run = this.newRun(rec, ev.prompt ?? "", ev.ts);
          if (SUBAGENT_REPORT.test(ev.prompt ?? "")) out.run.origin = "subagent_report";
          else if (QUESTION_REPLY.test(ev.prompt ?? "")) out.run.origin = "question_reply";
        }
        rec.status = "working";
        break;
      }
      case "tool_result": {
        if (!ev.tool) break;
        const run = this.currentRun(rec, ev.ts);
        if (ev.agent) {
          // Subagent-internal call: tally it instead of flooding the main timeline.
          const t = this.touchSubagent(rec, ev.agent.id, ev.agent.type, ev.ts);
          t.steps++;
          if (ev.tool.is_error) t.errors++;
          t.last_tool = meta(ev.tool.name, 64);
          if (rec.harness === "antigravity" && ev.tool.name === "send_message" && !ev.tool.is_error) {
            const i = obj(ev.tool.input);
            if (i.Recipient === rec.session_id && typeof i.Message === "string") {
              t.last_message_to_parent = clip(redactSecrets(i.Message), LIMITS.subagentMessageChars);
            }
          }
          rec.status = "working";
          out = { session: rec, run };
          break;
        }
        if (rec.harness === "antigravity" && ev.tool.name === "invoke_subagent" && !ev.tool.is_error) {
          // The result names the child conversation: join Role/TypeName to it by id (the child's
          // SessionStart may arrive before or after this).
          const child = /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-fA-F-]{8,64})"/.exec(outputToText(ev.tool.output));
          if (child) {
            const i = obj(ev.tool.input);
            const t = this.touchSubagent(rec, child[1]!, typeof i.TypeName === "string" ? i.TypeName : undefined, ev.ts);
            if (!t.name && typeof i.Role === "string" && i.Role) t.name = meta(i.Role, 64) || undefined;
          }
        }
        if (ASYNC_QUESTION_TOOLS.has(ev.tool.name) && !ev.tool.is_error && /"accepted"\s*:\s*true/.test(outputToText(ev.tool.output))) {
          // Accepted, not answered: keep (or create) the pending entry until the reply prompt.
          const key = ev.tool.use_id ?? `noid:${ev.tool.name}:${ev.ts}`;
          const entry = rec.in_flight.get(key) ?? this.inFlightEntry(rec, key, ev.tool.name, ev.tool.use_id, ev.tool.input, ev.ts);
          entry.awaiting_reply = true;
          rec.in_flight.set(key, entry);
        } else {
          this.finishInFlight(rec, ev.tool.name, ev.tool.use_id, ev.tool.step_index);
        }
        const out_ = redactAndTruncate(outputToText(ev.tool.output), LIMITS.fieldBytes);
        const step: Step = {
          step_id: (run.steps[run.steps.length - 1]?.step_id ?? run.dropped_steps) + 1,
          tool: ev.tool.name,
          use_id: ev.tool.use_id,
          input: redactValue(decodeJsonString(ev.tool.input), LIMITS.fieldBytes),
          output: out_.text,
          output_truncated: out_.truncated,
          output_meta: outputMeta(ev.tool.output),
          is_error: ev.tool.is_error,
          ts: ev.ts,
          step_index: ev.tool.step_index,
          line: "",
        };
        step.line = redactSecrets(foldStep(step, rec.cwd));
        const nk = narrationKey(step);
        if (nk) step.narration = rec.narrations.get(nk);
        pushStep(run, step);
        rec.status = "working";
        out = { session: rec, run, step };
        break;
      }
      case "tool_start": {
        if (!ev.tool) break;
        rec.status = "working";
        if (ev.agent) {
          this.touchSubagent(rec, ev.agent.id, ev.agent.type, ev.ts); // subagent internals: no in-flight entry
          break;
        }
        const id = ev.tool.use_id;
        if (id && rec.done_ids.includes(id)) break; // late start for an already finished call
        const key = id ?? `noid:${ev.tool.name}:${ev.ts}:${crypto.randomUUID().slice(0, 8)}`;
        const prev = rec.in_flight.get(key); // duplicate start: keep the first timestamp
        const entry = this.inFlightEntry(rec, key, ev.tool.name, id, ev.tool.input, prev?.since ?? ev.ts);
        if (prev?.awaiting_reply) entry.awaiting_reply = true;
        if (id) entry.narration = rec.narrations.get(id);
        rec.in_flight.set(key, entry);
        while (rec.in_flight.size > LIMITS.inFlightPerSession) rec.in_flight.delete(rec.in_flight.keys().next().value!);
        break;
      }
      case "compact": {
        const c = ev.compact;
        if (!c) break;
        if (c.phase === "start") {
          rec.compacting = {
            trigger: c.trigger != null ? meta(c.trigger, 64) : undefined,
            instructions: c.instructions ? redactAndTruncate(c.instructions, LIMITS.questionBytes).text : undefined,
            since: ev.ts,
          };
          break;
        }
        // done: a milestone step in the latest run (manual /compact happens between turns).
        const started = rec.compacting;
        rec.compacting = undefined;
        const run = rec.runs[rec.runs.length - 1] ?? this.newRun(rec, "", ev.ts);
        const summary = c.summary ? redactAndTruncate(c.summary, LIMITS.fieldBytes) : undefined;
        const trigger = c.trigger != null ? meta(c.trigger, 64) : started?.trigger;
        const step: Step = {
          step_id: (run.steps[run.steps.length - 1]?.step_id ?? run.dropped_steps) + 1,
          tool: "Compact",
          input: { trigger: trigger ?? null, instructions: started?.instructions ?? null, started_at: started?.since ?? null },
          output: summary?.text ?? "",
          output_truncated: summary?.truncated ?? false,
          is_error: false,
          ts: ev.ts,
          line: "",
        };
        const size = c.summary ? `summary ${(Buffer.byteLength(c.summary) / 1024).toFixed(1)} KB` : "no summary from harness";
        step.line = `#${step.step_id} Compact  [${trigger ?? "?"}]${started?.instructions ? ` "${clip(started.instructions, 60)}"` : ""} -> ${size}`;
        pushStep(run, step);
        out = { session: rec, run, step };
        break;
      }
      case "subagent": {
        const sa = ev.subagent;
        if (!sa) break;
        if (sa.phase === "start") {
          const t = this.touchSubagent(rec, sa.id, sa.type, ev.ts);
          if (sa.model) t.model = meta(sa.model, 128) || undefined;
          break;
        }
        // Stop without a known start = harness-internal helper (e.g. Claude Code compaction): ignore.
        const t = rec.subagents.get(sa.id);
        if (!t) break;
        t.ended_at = ev.ts;
        t.last_ts = ev.ts;
        if (sa.last_message) t.last_message = clip(redactSecrets(sa.last_message), LIMITS.subagentMessageChars);
        break;
      }
      case "stop": {
        const run = rec.runs[rec.runs.length - 1];
        if (run) {
          if (run.ended_at === undefined) run.ended_at = ev.ts;
          if (ev.final_response) run.final_response = redactAndTruncate(ev.final_response, LIMITS.finalResponseBytes).text;
          out.run = run;
        }
        this.endInFlight(rec, true); // a Stop doesn't answer an async question
        rec.status = rec.in_flight.size ? "working" : "idle";
        this.refreshBranch(rec);
        break;
      }
      case "session_end": {
        const run = rec.runs[rec.runs.length - 1];
        if (run && run.ended_at === undefined) run.ended_at = ev.ts;
        this.endInFlight(rec);
        rec.status = "ended";
        break;
      }
    }
    this.emit(rec);
    // Superset of the runs this event can touch: the one open before it and the newest now.
    this.dirty(rec, [lastBefore, rec.runs[rec.runs.length - 1]], ev.kind === "stop" || ev.kind === "session_end");
    return out;
  }

  /**
   * Stop / new prompt / session end: whatever was in flight is confirmed over, except (on
   * Stop) async questions accepted by the harness: only the human's next prompt ends those.
   */
  private endInFlight(rec: SessionRecord, keepAwaitingReply = false): void {
    for (const [k, e] of rec.in_flight) {
      if (keepAwaitingReply && e.awaiting_reply) continue;
      if (e.use_id) this.markDone(rec, e.use_id);
      rec.in_flight.delete(k);
    }
    rec.compacting = undefined;
  }

  private inFlightEntry(rec: SessionRecord, key: string, tool: string, use_id: string | undefined, rawInput: unknown, since: number): InFlight {
    const input = redactValue(decodeJsonString(rawInput), LIMITS.fieldBytes);
    const entry: InFlight = {
      key,
      use_id,
      tool: tool.slice(0, 256),
      line: redactSecrets(clip(foldCall(tool, input, rec.cwd), 200)),
      since,
      state: use_id ? "running" : "unknown",
    };
    if (QUESTION_TOOLS.has(tool)) {
      const qs = input && typeof input === "object" && "questions" in input ? (input as { questions: unknown }).questions : input;
      entry.question = redactValue(qs, LIMITS.questionBytes);
    }
    return entry;
  }

  private markDone(rec: SessionRecord, id: string): void {
    rec.done_ids.push(id);
    if (rec.done_ids.length > LIMITS.doneIdsPerSession) rec.done_ids.splice(0, rec.done_ids.length - LIMITS.doneIdsPerSession);
  }

  private finishInFlight(rec: SessionRecord, tool: string, id?: string, stepIndex?: number): void {
    if (stepIndex !== undefined) {
      // agy: entries observed from the transcript are keyed by their result step.
      const key = agyStepKey(stepIndex);
      if (rec.in_flight.delete(key) || rec.harness === "antigravity") this.markDone(rec, key);
    }
    if (id) {
      rec.in_flight.delete(id);
      this.markDone(rec, id);
      return;
    }
    // No id: retire the oldest unpaired start of the same tool (state was "unknown" anyway).
    for (const [k, e] of rec.in_flight) {
      if (!e.use_id && e.tool === tool) {
        rec.in_flight.delete(k);
        return;
      }
    }
  }

  private touchSubagent(rec: SessionRecord, id: string, type: string | undefined, ts: number): SubagentInfo {
    let t = rec.subagents.get(id);
    if (!t) {
      t = { id, type: type ? meta(type, 128) || undefined : undefined, started_at: ts, steps: 0, errors: 0, last_tool: "", last_ts: ts };
      rec.subagents.set(id, t);
      while (rec.subagents.size > LIMITS.subagentsPerSession) rec.subagents.delete(rec.subagents.keys().next().value!);
    }
    if (!t.type && type) t.type = meta(type, 128) || undefined;
    t.last_ts = Math.max(t.last_ts, ts);
    return t;
  }

  /**
   * agy: tool calls seen in the transcript. `calls` (no result yet) add entries; `written`
   * (result steps present in the transcript) end them even when PostToolUse never arrives:
   * that is evidence, not a timeout. Other ends: PostToolUse step_index, next invocation, Stop,
   * session end. Returns whether anything changed.
   */
  observeAgyPending(session_id: string, calls: { result_step: number; tool: string; input: unknown; since: number }[], written: number[] = []): boolean {
    const rec = this.sessions.get(session_id);
    if (!rec || rec.status !== "working") return false;
    let changed = false;
    for (const n of written) {
      const key = agyStepKey(n);
      if (rec.in_flight.delete(key)) {
        this.markDone(rec, key);
        changed = true;
      }
    }
    for (const c of calls) {
      const key = agyStepKey(c.result_step);
      if (rec.in_flight.has(key) || rec.done_ids.includes(key)) continue;
      rec.in_flight.set(key, this.inFlightEntry(rec, key, c.tool, key, c.input, c.since));
      changed = true;
    }
    while (rec.in_flight.size > LIMITS.inFlightPerSession) rec.in_flight.delete(rec.in_flight.keys().next().value!);
    if (changed) {
      this.emit(rec);
      this.dirty(rec);
    }
    return changed;
  }

  /** Late output from transcript enrichment. */
  setStepOutput(session_id: string, run_id: string, step_id: number, output: string): void {
    const rec = this.sessions.get(session_id);
    const run = rec?.runs.find((r) => r.run_id === run_id);
    const step = run?.steps.find((s) => s.step_id === step_id);
    if (!rec || !step) return;
    const o = redactAndTruncate(output, LIMITS.fieldBytes);
    step.output = o.text;
    step.output_truncated = o.truncated;
    step.line = redactSecrets(foldStep(step, rec.cwd));
    this.dirty(rec, [run]);
  }

  /** Late exit status from transcript enrichment (Codex shell calls). */
  setStepExit(session_id: string, run_id: string, step_id: number, exit_code: number, failed: boolean): void {
    const rec = this.sessions.get(session_id);
    const run = rec?.runs.find((r) => r.run_id === run_id);
    const step = run?.steps.find((s) => s.step_id === step_id);
    if (!rec || !step) return;
    step.exit_code = exit_code;
    if (failed) step.is_error = true;
    step.line = redactSecrets(foldStep(step, rec.cwd));
    this.dirty(rec, [run]);
  }

  /**
   * Late narration from transcript enrichment: the text the agent wrote before a call, keyed by
   * use_id (agy: agyStepKey(result step)). Attributed by key only, so parallel calls finishing
   * out of order keep their own text.
   * Applies to the running entry and/or the finished step, whichever exists (first write wins).
   */
  setNarration(session_id: string, use_id: string, text: string): void {
    const rec = this.sessions.get(session_id);
    if (!rec || !text.trim() || rec.narrations.has(use_id)) return;
    const r = redactAndTruncate(text, LIMITS.narrationBytes);
    const n: Narration = { text: r.text, truncated: r.truncated };
    rec.narrations.set(use_id, n);
    while (rec.narrations.size > LIMITS.doneIdsPerSession) rec.narrations.delete(rec.narrations.keys().next().value!);
    const entry = rec.in_flight.get(use_id);
    if (entry) entry.narration = n;
    const touched: Run[] = [];
    for (let i = rec.runs.length - 1; i >= Math.max(0, rec.runs.length - 2); i--) {
      const step = rec.runs[i]!.steps.find((s) => narrationKey(s) === use_id);
      if (step && !step.narration) {
        step.narration = n;
        touched.push(rec.runs[i]!);
      }
    }
    this.dirty(rec, touched);
  }

  /** True once narration for this call was recovered (skip a second transcript read). */
  hasNarration(session_id: string, use_id: string): boolean {
    return !!this.sessions.get(session_id)?.narrations.has(use_id);
  }

  setFinalResponse(session_id: string, run_id: string, text: string): void {
    const rec = this.sessions.get(session_id);
    const run = rec?.runs.find((r) => r.run_id === run_id);
    if (!rec || !run || run.final_response) return;
    run.final_response = redactAndTruncate(text, LIMITS.finalResponseBytes).text;
    this.dirty(rec, [run]);
  }

  /** Mark stale sessions ended; evict ended sessions after 24 h of inactivity. */
  sweep(now: number): void {
    for (const rec of this.all()) {
      const idle = now - rec.last_activity_at;
      if (rec.status === "ended" && idle > LIMITS.endedEvictMs) {
        this.sessions.delete(rec.session_id);
        this.opts.onChange?.({ type: "remove", session_id: rec.session_id });
      } else if (rec.status !== "ended" && idle > LIMITS.staleAfterMs) {
        rec.status = "ended";
        this.emit(rec);
        this.dirty(rec);
      }
    }
  }
}

/**
 * Human-friendly alias for a session. NOT a credential: derived from host + session id so it
 * stays the same across daemon restarts and a reviewer's pairing token keeps working.
 */
export function pairingToken(hostName: string, project: string, sessionId: string): string {
  const h = crypto.createHash("sha256").update(`${hostName}\0${sessionId}`).digest("hex").slice(0, 4);
  return `${slug(hostName)}-${slug(project)}-${h}`;
}

function pushStep(run: Run, step: Step): void {
  run.steps.push(step);
  if (run.steps.length > LIMITS.stepsPerRun) {
    run.steps.shift();
    run.dropped_steps++;
  }
}

/** Latest prompt the human typed (subagent reports don't count). */
export function lastHumanPrompt(s: SessionRecord): string {
  for (let i = s.runs.length - 1; i >= 0; i--) if (!s.runs[i]!.origin) return s.runs[i]!.prompt;
  return "";
}

/** Headline activity for list_sessions: a pending question beats compaction beats a running tool. */
export function activityOf(s: SessionRecord): SessionActivity | undefined {
  if (s.status === "ended") return undefined;
  const all = [...s.in_flight.values()];
  const q = all.filter((e) => e.question !== undefined).pop();
  if (q) return { kind: "question", label: clip(questionLabel(q.question), 160), since: q.since, state: q.state };
  if (s.compacting) return { kind: "compacting", label: `compacting [${s.compacting.trigger ?? "?"}]`, since: s.compacting.since, state: s.compacting.state ?? "running" };
  const t = all.sort((a, b) => b.since - a.since)[0];
  if (t) return { kind: "tool", label: clip(t.line, 160), since: t.since, state: t.state };
  return undefined;
}

function questionLabel(q: unknown): string {
  const first = Array.isArray(q) ? q[0] : q;
  if (first && typeof first === "object") {
    const o = first as Record<string, unknown>;
    // Claude Code: question/header; Codex: title.
    const text = typeof o.question === "string" ? o.question : typeof o.title === "string" ? o.title : typeof o.header === "string" ? o.header : "";
    const more = Array.isArray(q) && q.length > 1 ? ` (+${q.length - 1} more)` : "";
    if (text) return text + more;
  }
  return typeof q === "string" ? q : "question pending";
}

export const agyStepKey = (n: number) => `agy-step:${n}`;

/** Key narration is stored under: agy steps by result step (hook ids are unreliable there), else use_id. */
export const narrationKey = (s: { use_id?: string; step_index?: number }) => (s.step_index !== undefined ? agyStepKey(s.step_index) : s.use_id);

/**
 * Untrusted display metadata (subagent name/type/model, tool names, triggers): redact THEN
 * clip, like every other outbound string. Correlation ids stay raw and are never shown whole.
 */
const meta = (s: string, max: number): string => clip(redactSecrets(s), max);

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
