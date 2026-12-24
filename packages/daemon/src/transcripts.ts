/**
 * Recover data that hooks don't carry, from harness transcripts (JSONL):
 *  - final assistant response (Claude Code / Codex when last_assistant_message is absent; always for agy),
 *  - narration: assistant text written before each tool call (Claude Code, Codex commentary,
 *    agy text beside a call or in mid-turn text steps),
 *  - shell exit codes (Codex, agy: their hooks don't flag a failed command),
 *  - Antigravity compactions (no hook reports them),
 *  - Antigravity tool output (its PostToolUse hook has no result field).
 *
 * transcript_path arrives over the loopback ingest, so it is only honoured when it
 * resolves (realpath) under a known harness data directory and ends in .jsonl.
 * Formats are undocumented/unstable: every parser is defensive and returns undefined
 * rather than throwing. See docs/harness-adapters.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Harness } from "@periscope/shared/protocol";

const TAIL_BYTES = 4 * 1024 * 1024;

export function transcriptRoots(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const roots = [
    path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"),
    path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
    path.join(env.CODEX_HOME || path.join(home, ".codex"), "archived_sessions"),
    path.join(home, ".gemini", "antigravity"),
    path.join(home, ".gemini", "antigravity-cli"),
    path.join(home, ".gemini", "antigravity-ide"),
  ];
  if (env.PERISCOPE_EXTRA_TRANSCRIPT_ROOT) roots.push(env.PERISCOPE_EXTRA_TRANSCRIPT_ROOT);
  return roots.flatMap((r) => {
    try {
      return [fs.realpathSync(r)];
    } catch {
      return [];
    }
  });
}

/** Real path of an allowed transcript, or undefined. */
export function allowedTranscript(p: string | undefined, roots: string[]): string | undefined {
  if (!p || !path.isAbsolute(p) || !p.endsWith(".jsonl") || p.includes("\0")) return undefined;
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    return undefined;
  }
  return roots.some((r) => real.startsWith(r + path.sep)) && real.endsWith(".jsonl") ? real : undefined;
}

/** Parse the last `maxBytes` of a JSONL file (drops the possibly partial first line). */
export function readJsonlTail(file: string, maxBytes = TAIL_BYTES): unknown[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1);
    const out: unknown[] = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        /* partial or foreign line */
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

type O = Record<string, unknown>;
const isO = (v: unknown): v is O => !!v && typeof v === "object" && !Array.isArray(v);

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is O => isO(c) && typeof c.text === "string" && (c.type === undefined || c.type === "text" || c.type === "output_text"))
    .map((c) => c.text as string)
    .join("\n");
}

/** Prefer agy's untruncated sibling transcript when present. */
function agyFull(file: string): string {
  const full = file.replace(/transcript\.jsonl$/, "transcript_full.jsonl");
  return full !== file && fs.existsSync(full) ? full : file;
}

export function lastAssistantText(harness: Harness, file: string): string | undefined {
  const rows = readJsonlTail(harness === "antigravity" ? agyFull(file) : file);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!isO(r)) continue;
    let text = "";
    if (harness === "antigravity") {
      // Only this turn's answer: a turn can end without one (`/compact`), and Stop can come
      // before the answer is written (then undefined, so `retry` keeps looking).
      if (r.type === "USER_INPUT") return undefined;
      if (r.type === "PLANNER_RESPONSE" && !(Array.isArray(r.tool_calls) && r.tool_calls.length)) text = textOfContent(r.content);
    } else if (harness === "codex") {
      const p = r.payload;
      if (r.type === "response_item" && isO(p) && p.type === "message" && p.role === "assistant") text = textOfContent(p.content);
    } else if (r.type === "assistant" && isO(r.message)) {
      text = textOfContent(r.message.content);
    }
    if (text.trim()) return text;
  }
  return undefined;
}

/**
 * Claude Code: the assistant's text written between the previous tool call (or the prompt)
 * and the tool_use `useId`, i.e. the narration that introduced this call. Hooks don't carry
 * it. Returns "" when the call is found with no text before it, and undefined when the
 * call is not (yet) in the transcript, so `retry` keeps looking.
 */
export function claudeTextBeforeTool(file: string, useId: string): string | undefined {
  // The call is almost always near the end: parse a small tail first (~1 ms vs ~8 ms for 4 MB).
  const small = textBeforeTool(readJsonlTail(file, 256 * 1024), useId);
  return small?.complete ? small.text : textBeforeTool(readJsonlTail(file), useId)?.text;
}

/** complete=false: the walk ran off the start of the window without reaching a boundary. */
function textBeforeTool(rows: unknown[], useId: string): { text: string; complete: boolean } | undefined {
  const blocks = (r: unknown): O[] => (isO(r) && isO(r.message) && Array.isArray(r.message.content) ? r.message.content.filter(isO) : []);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!isO(r) || r.type !== "assistant") continue;
    const bs = blocks(r);
    const k = bs.findIndex((b) => b.type === "tool_use" && b.id === useId);
    if (k < 0) continue;
    const texts: string[] = [];
    const take = (b: O[]): boolean => {
      // Walk a message's blocks backwards; true = hit a boundary (earlier tool call).
      for (let j = b.length - 1; j >= 0; j--) {
        const x = b[j]!;
        if (x.type === "tool_use") return true;
        if (x.type === "text" && typeof x.text === "string" && x.text.trim()) texts.unshift(x.text);
      }
      return false;
    };
    const done = (complete: boolean) => ({ text: texts.join("\n\n"), complete });
    if (take(bs.slice(0, k))) return done(true);
    for (let j = i - 1; j >= 0; j--) {
      const q = rows[j];
      if (!isO(q)) continue;
      if (q.type === "user") {
        const c = isO(q.message) ? q.message.content : undefined;
        if (typeof c === "string" || (Array.isArray(c) && !c.some((x) => isO(x) && x.type === "tool_result"))) return done(true); // the prompt
        continue;
      }
      if (q.type === "assistant" && take(blocks(q))) return done(true);
    }
    return done(false);
  }
  return undefined;
}

/**
 * Codex: the assistant's commentary written before call `useId`. Codex has no id link
 * between a hook's `exec-…` id (an item_completed row, written when the command ends) and
 * the model's `call_…` row that ran it, but rows are in order: [commentary] -> call row ->
 * its item(s). The commentary belongs to the first item of a call; later items of the same
 * call get "". `call_…` ids (non-shell tools) match the call row directly. Same return
 * contract as claudeTextBeforeTool.
 */
export function codexTextBeforeTool(file: string, useId: string): string | undefined {
  const small = codexWalk(readJsonlTail(file, 256 * 1024), useId);
  return small?.complete ? small.text : codexWalk(readJsonlTail(file), useId)?.text;
}

const CODEX_CALLS = new Set(["function_call", "custom_tool_call", "local_shell_call"]);
/** item_completed types that are not a tool's own result. */
const CODEX_NON_TOOL_ITEMS = new Set(["AgentMessage", "Reasoning", "UserMessage", "ContextCompaction"]);

function codexWalk(rows: unknown[], useId: string): { text: string; complete: boolean } | undefined {
  type Kind = "call" | "item" | "text" | "prompt" | "other";
  const kind = (r: unknown): { k: Kind; id?: string; text?: string } => {
    if (!isO(r) || !isO(r.payload)) return { k: "other" };
    const p = r.payload;
    if (r.type === "response_item") {
      if (typeof p.type === "string" && CODEX_CALLS.has(p.type)) return { k: "call", id: typeof p.call_id === "string" ? p.call_id : undefined };
      if (p.type === "message" && p.role === "assistant" && p.phase !== "final_answer") return { k: "text", text: textOfContent(p.content) };
      if (p.type === "message" && p.role === "user") return { k: "prompt" };
    } else if (r.type === "event_msg") {
      if (p.type === "user_message") return { k: "prompt" };
      if (p.type === "item_completed" && isO(p.item) && typeof p.item.type === "string" && !CODEX_NON_TOOL_ITEMS.has(p.item.type))
        return { k: "item", id: typeof p.item.id === "string" ? p.item.id : undefined };
    }
    return { k: "other" };
  };
  for (let i = rows.length - 1; i >= 0; i--) {
    const t = kind(rows[i]);
    if (!((t.k === "call" || t.k === "item") && t.id === useId)) continue;
    let j = i - 1;
    if (t.k === "item") {
      // Find the parent call; another tool item first means this isn't the call's first item.
      for (; j >= 0; j--) {
        const q = kind(rows[j]).k;
        if (q === "item") return { text: "", complete: true };
        if (q === "call" || q === "prompt") break;
      }
      if (j < 0) return { text: "", complete: false };
      if (kind(rows[j]).k === "prompt") return { text: "", complete: true };
      j--;
    }
    const texts: string[] = [];
    for (; j >= 0; j--) {
      const q = kind(rows[j]);
      if (q.k === "call" || q.k === "item" || q.k === "prompt") return { text: texts.join("\n\n"), complete: true };
      if (q.k === "text" && q.text?.trim()) texts.unshift(q.text);
    }
    return { text: texts.join("\n\n"), complete: false };
  }
  return undefined;
}

/**
 * Antigravity: visible text written before the call whose result is `resultStep`. It comes as
 * separate text-only PLANNER_RESPONSE steps mid-turn and/or (seen since 2026-12-20) as
 * `content` beside the planner's own tool_calls; `thinking` is private and never used. A
 * planner at k with N calls has results k+1..k+N, so the text belongs to the planner's first
 * call (result k+1); its other calls get "". Same return contract as claudeTextBeforeTool.
 */
export function agyTextBeforeStep(file: string, resultStep: number): string | undefined {
  const full = agyFull(file);
  const small = agyWalk(readJsonlTail(full, 256 * 1024), resultStep);
  return small?.complete ? small.text : agyWalk(readJsonlTail(full), resultStep)?.text;
}

function agyWalk(all: unknown[], resultStep: number): { text: string; complete: boolean } | undefined {
  const rows = all.filter(isO);
  const calls = (r: O) => (r.type === "PLANNER_RESPONSE" && Array.isArray(r.tool_calls) ? r.tool_calls.length : 0);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    const n = calls(r);
    if (!n || typeof r.step_index !== "number" || r.step_index >= resultStep || r.step_index + n < resultStep) continue;
    if (resultStep !== r.step_index + 1) return { text: "", complete: true };
    const own = textOfContent(r.content); // beside the calls: the last thing said before them
    const texts: string[] = own.trim() ? [own] : [];
    for (let j = i - 1; j >= 0; j--) {
      const q = rows[j]!;
      if (q.type === "USER_INPUT" || calls(q)) return { text: texts.join("\n\n"), complete: true };
      if (q.type === "PLANNER_RESPONSE") {
        const t = textOfContent(q.content);
        if (t.trim()) texts.unshift(t);
      }
    }
    return { text: texts.join("\n\n"), complete: false };
  }
  return undefined;
}

/**
 * Antigravity tool output. A PLANNER_RESPONSE with N tool_calls is followed by N GENERIC
 * result steps, in order. `stepIdx` from the hook may point at the GENERIC result itself
 * or at the planner step that issued the call; both are handled.
 */
export function agyToolOutput(file: string, stepIdx: number, toolName: string): string | undefined {
  const rows = readJsonlTail(agyFull(file)).filter(isO);
  const at = rows.findIndex((r) => r.step_index === stepIdx);
  if (at < 0) return undefined;
  const row = rows[at]!;
  const text = (r: O) => [textOfContent(r.content), typeof r.error === "string" ? r.error : ""].filter(Boolean).join("\n");
  if (row.type === "GENERIC") return text(row);
  if (row.type === "PLANNER_RESPONSE" && Array.isArray(row.tool_calls)) {
    const k = row.tool_calls.findIndex((c) => isO(c) && c.name === toolName);
    const res = rows[at + 1 + Math.max(k, 0)];
    if (res && res.type === "GENERIC") return text(res);
  }
  return undefined;
}

/**
 * agy reports a failed command as a normal result: the hook's `error` stays empty and only the
 * transcript's GENERIC result row has a structured `exit_code` (run_command, seen since
 * 2026-12-13). undefined = the row isn't written yet (`retry` keeps looking); null = it is, but
 * without an exit code (another tool, an older agy, or a command sent to the background, whose
 * code never reaches this row).
 */
export function agyExecResult(file: string, resultStep: number): { exit_code: number; failed: boolean } | null | undefined {
  const full = agyFull(file);
  for (const bytes of [256 * 1024, TAIL_BYTES]) {
    const row = readJsonlTail(full, bytes).find((r): r is O => isO(r) && r.step_index === resultStep);
    if (row) return row.type === "GENERIC" && typeof row.exit_code === "number" ? { exit_code: row.exit_code, failed: row.exit_code !== 0 } : null;
  }
  return undefined;
}

export interface AgyCheckpoint {
  step_index: number;
  /** "manual" when the turn's prompt is `/compact`; otherwise unknown (never guessed). */
  trigger?: "manual";
  summary: string;
  ts?: number;
}

/**
 * agy compactions of the current turn. No hook reports them, but a finished one leaves a
 * CHECKPOINT row whose content is the summary that replaces the history (seen for `/compact`,
 * 2026-12-23/24). Rows of earlier turns are left out: they were reported in their own turn, or
 * happened before periscope watched the session.
 */
export function agyCheckpoints(file: string, tailBytes = 256 * 1024): AgyCheckpoint[] {
  const rows = readJsonlTail(agyFull(file), tailBytes).filter(isO);
  const from = rows.findLastIndex((r) => r.type === "USER_INPUT");
  const manual = from >= 0 && /^\s*(?:<USER_REQUEST>\s*)?\/compact(?:\s|<|$)/.test(textOfContent(rows[from]!.content));
  return rows.slice(from + 1).flatMap((r) => {
    if (r.type !== "CHECKPOINT" || typeof r.step_index !== "number") return [];
    const ts = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
    return [{ step_index: r.step_index, ...(manual ? { trigger: "manual" as const } : {}), summary: textOfContent(r.content), ...(Number.isFinite(ts) ? { ts } : {}) }];
  });
}

export interface AgyPendingCall {
  /** step_index of the GENERIC result this call will produce (= PostToolUse stepIdx). */
  result_step: number;
  tool: string;
  input: unknown;
  since: number;
}

/**
 * agy tool calls of the current turn whose result hasn't been written yet. agy has no usable
 * PreToolUse (no neutral output), so "running" comes from the transcript: a PLANNER_RESPONSE
 * with N tool_calls is followed by exactly N GENERIC results, in order (verified locally).
 * Reads a small tail of the light transcript.jsonl; called repeatedly while a session works.
 */
export function agyPendingCalls(file: string, tailBytes = 256 * 1024): AgyPendingCall[] {
  return agyCallState(file, tailBytes).pending;
}

/**
 * Current-turn agy tool calls: `pending` (no result step yet) and `written` (result steps that
 * exist: the call has returned to the model, even if a backgrounded command still runs).
 */
export function agyCallState(file: string, tailBytes = 256 * 1024): { pending: AgyPendingCall[]; written: number[] } {
  const light = file.replace(/transcript_full\.jsonl$/, "transcript.jsonl");
  const rows = readJsonlTail(light !== file && fs.existsSync(light) ? light : file, tailBytes).filter(isO);
  let from = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.type === "USER_INPUT") {
      from = i;
      break;
    }
  }
  const have = new Set(rows.map((r) => r.step_index).filter((x): x is number => typeof x === "number"));
  const out: AgyPendingCall[] = [];
  const written: number[] = [];
  for (const r of rows.slice(from)) {
    if (r.type !== "PLANNER_RESPONSE" || !Array.isArray(r.tool_calls) || typeof r.step_index !== "number") continue;
    const since = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
    r.tool_calls.forEach((c, k) => {
      if (!isO(c) || typeof c.name !== "string") return;
      const result_step = (r.step_index as number) + k + 1;
      if (have.has(result_step)) {
        written.push(result_step); // result written (even a backgrounded RUNNING one)
        return;
      }
      out.push({ result_step, tool: c.name, input: decodeAgyArgs(c.args), since: Number.isFinite(since) ? since : Date.now() });
    });
  }
  return { pending: out, written };
}

/** The light transcript.jsonl stores each arg JSON-encoded ("\"ls\"", "30"); decode them. */
function decodeAgyArgs(args: unknown): unknown {
  if (!isO(args)) return args;
  const out: O = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v !== "string") {
      out[k] = v;
      continue;
    }
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** Retry `fn` with backoff until it yields a value (transcript writes race the hooks). */
/**
 * Codex hooks have no failure event and the PostToolUse output carries no exit code, so a
 * failed shell command looks successful. The transcript's CommandExecution item has the
 * status and exit code, keyed by the same id the hook sends as tool_use_id ("exec-...").
 */
export function codexExecResult(file: string, useId: string): { exit_code: number; failed: boolean } | undefined {
  const recs = readJsonlTail(file);
  for (let i = recs.length - 1; i >= 0; i--) {
    const item = (recs[i] as { payload?: { item?: Record<string, unknown> } } | null)?.payload?.item;
    if (item && item.type === "CommandExecution" && item.id === useId && typeof item.exit_code === "number") {
      return { exit_code: item.exit_code, failed: item.status === "failed" || item.exit_code !== 0 };
    }
  }
  return undefined;
}

export async function retry<T>(fn: () => T | undefined, delaysMs = [150, 400, 1000, 2500]): Promise<T | undefined> {
  for (let i = 0; ; i++) {
    const v = fn();
    if (v !== undefined) return v;
    if (i >= delaysMs.length) return undefined;
    await new Promise((r) => setTimeout(r, delaysMs[i]));
  }
}
