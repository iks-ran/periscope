/**
 * Recover data that hooks don't carry, from harness transcripts (JSONL):
 *  - final assistant response (Claude Code / Codex when last_assistant_message is absent; always for agy),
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
