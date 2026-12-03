/**
 * Wire protocol shared by hook CLI -> daemon (normalized hook events) and
 * daemon <-> hub (southbound WebSocket frames).
 *
 * Every inbound frame is parsed with these zod schemas before use: the southbound
 * link is unauthenticated beyond tailnet membership, so peers are not trusted to
 * send well-formed data. String sizes are bounded to keep memory use predictable.
 */
import { z } from "zod";

export const SOUTHBOUND_WS_PATH = "/ws/agent";
export const DEFAULT_DAEMON_PORT = 47891;
/** Header carrying the local ingest token (see daemon/src/ingest-token.ts). */
export const INGEST_TOKEN_HEADER = "x-periscope-token";
export const DEFAULT_NORTHBOUND_PORT = 8787;
export const DEFAULT_SOUTHBOUND_PORT = 8788;

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HOST_OFFLINE_AFTER_MS = 35_000;
export const RPC_TIMEOUT_MS = 15_000;
/** Max size of a single WS frame, either direction. */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const HARNESSES = ["claude-code", "codex", "antigravity", "generic"] as const;
export const Harness = z.enum(HARNESSES);
export type Harness = z.infer<typeof Harness>;

const Id = z.string().min(1).max(256);
const ShortText = z.string().max(1024);

// ---------------------------------------------------------------------------
// Hook CLI -> daemon: harness-agnostic normalized event (POST /ingest)
// ---------------------------------------------------------------------------

export const HookEventKind = z.enum(["session_start", "user_prompt", "tool_start", "tool_result", "compact", "subagent", "stop", "session_end"]);
export type HookEventKind = z.infer<typeof HookEventKind>;

export const HookEvent = z.object({
  harness: Harness,
  kind: HookEventKind,
  session_id: Id,
  /** Absolute project directory; becomes the session's sandbox root. */
  cwd: z.string().min(1).max(4096),
  ts: z.number().int().nonnegative(),
  transcript_path: z.string().max(4096).optional(),
  /** kind=user_prompt */
  prompt: z.string().optional(),
  /** kind=tool_start (input only) / tool_result */
  tool: z
    .object({
      name: z.string().min(1).max(256),
      use_id: z.string().max(256).optional(),
      input: z.unknown(),
      output: z.unknown().optional(),
      is_error: z.boolean().default(false),
      /** Antigravity: transcript step index, used by the daemon to recover the tool output. */
      step_index: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * Set when the event comes from inside a subagent (Claude Code sends the parent's
   * session_id plus agent_id/agent_type). Such steps are counted, not put in the timeline.
   */
  agent: z.object({ id: z.string().min(1).max(256), type: z.string().max(256).optional() }).optional(),
  /** kind=compact: Claude Code sends instructions (Pre) and the summary (Post); Codex only the trigger. */
  compact: z
    .object({ phase: z.enum(["start", "done"]), trigger: z.string().max(64).optional(), instructions: z.string().optional(), summary: z.string().optional() })
    .optional(),
  /** kind=subagent: lifecycle of a subagent (SubagentStart/SubagentStop). */
  subagent: z
    .object({
      phase: z.enum(["start", "stop"]),
      id: z.string().min(1).max(256),
      type: z.string().max(256).optional(),
      model: z.string().max(256).optional(),
      last_message: z.string().optional(),
    })
    .optional(),
  /** kind=stop: last assistant message, if the harness provides it. */
  final_response: z.string().optional(),
});
export type HookEvent = z.infer<typeof HookEvent>;

// ---------------------------------------------------------------------------
// Daemon <-> hub (southbound WebSocket)
// ---------------------------------------------------------------------------

export const SessionStatus = z.enum(["idle", "working", "ended"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * What a session is doing right now, beyond idle/working/ended. Optional, so hubs that don't
 * know it simply drop it (zod strips unknown keys). Times are epoch ms; clients compute ages.
 */
export const SessionActivity = z.object({
  kind: z.enum(["tool", "question", "compacting"]),
  /** One line: folded tool call, question header, or compaction trigger. */
  label: ShortText,
  since: z.number().int().nonnegative(),
  /** "unknown" when the start can't be paired with an end (no tool id). */
  state: z.enum(["running", "unknown"]).default("running"),
});
export type SessionActivity = z.infer<typeof SessionActivity>;

export const SessionSummary = z.object({
  session_id: Id,
  /** path.basename(cwd) */
  project: ShortText,
  branch: ShortText,
  harness: Harness,
  status: SessionStatus,
  /** Human-friendly alias for connect_session, e.g. "macb-paym-7k3m". NOT a credential. */
  pairing_token: z.string().max(64),
  last_prompt_preview: ShortText,
  run_count: z.number().int().nonnegative(),
  last_activity_at: z.number().int().nonnegative(),
  activity: SessionActivity.optional(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const RpcError = z.object({ code: z.string().max(64), message: z.string().max(4096) });
export type RpcError = z.infer<typeof RpcError>;

export const DaemonToHubMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("host_sync"), host_name: Id, sessions: z.array(SessionSummary).max(1000) }),
  z.object({ type: z.literal("session_upsert"), session: SessionSummary }),
  z.object({ type: z.literal("session_remove"), session_id: Id }),
  z.object({ type: z.literal("ping"), ts: z.number() }),
  z.object({
    type: z.literal("rpc_response"),
    req_id: Id,
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: RpcError.optional(),
  }),
]);
export type DaemonToHubMessage = z.infer<typeof DaemonToHubMessage>;

export const HubToDaemonMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pong"), ts: z.number() }),
  z.object({
    type: z.literal("rpc_request"),
    req_id: Id,
    session_id: Id,
    tool: z.string().min(1).max(64),
    args: z.record(z.string(), z.unknown()),
  }),
]);
export type HubToDaemonMessage = z.infer<typeof HubToDaemonMessage>;

/** Error codes surfaced to MCP clients. */
export const ErrorCode = {
  HOST_OFFLINE: "HOST_OFFLINE",
  HOST_DISCONNECTED: "HOST_DISCONNECTED",
  RPC_TIMEOUT: "RPC_TIMEOUT",
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  NOT_BOUND: "NOT_BOUND",
  INVALID_ARGS: "INVALID_ARGS",
  PATH_OUTSIDE_SANDBOX: "PATH_OUTSIDE_SANDBOX",
  PATH_BLOCKED: "PATH_BLOCKED",
  NOT_FOUND: "NOT_FOUND",
  INVALID_PATH: "INVALID_PATH",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  INTERNAL: "INTERNAL",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Parse a raw WS text frame. Returns null on oversize, bad JSON or schema mismatch.
 * Callers should drop the frame (and may count/log the failure without its content).
 */
export function parseFrame<T>(schema: z.ZodType<T>, raw: string): T | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_FRAME_BYTES) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = schema.safeParse(json);
  return r.success ? r.data : null;
}
