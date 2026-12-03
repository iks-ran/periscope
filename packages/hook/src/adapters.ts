/**
 * Harness adapters: map a raw hook payload (stdin JSON) to the normalized HookEvent.
 *
 * Only `import type` from the protocol module here: the hook must start fast, so it
 * never loads zod. The daemon validates every event with the zod schema on ingest.
 * See docs/harness-adapters.md for the payload research behind each mapping.
 */
import type { Harness, HookEvent } from "@periscope/shared/protocol";

type Json = Record<string, unknown>;

export interface Adapter {
  /** Returns null for events this adapter ignores. */
  normalize(event: string, payload: Json, now: number): HookEvent | null;
  /** What the hook must print to stdout for this event ("" = nothing). */
  stdout(event: string): string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Claude Code and Codex share the snake_case payload shape. */
function snakeCaseAdapter(harness: Harness): Adapter {
  return {
    normalize(event, p, now) {
      const session_id = str(p.session_id);
      const cwd = str(p.cwd);
      if (!session_id || !cwd) return null;
      const base = { harness, session_id, cwd, ts: now, transcript_path: str(p.transcript_path) };
      const agentId = str(p.agent_id);
      const agent = agentId ? { id: agentId, type: str(p.agent_type) } : undefined;
      switch (event) {
        case "SessionStart":
          return { ...base, kind: "session_start" };
        case "UserPromptSubmit":
          return { ...base, kind: "user_prompt", prompt: str(p.prompt) ?? "" };
        case "PreToolUse": {
          const name = str(p.tool_name);
          if (!name) return null;
          return { ...base, kind: "tool_start", ...(agent ? { agent } : {}), tool: { name, use_id: str(p.tool_use_id), input: p.tool_input, is_error: false } };
        }
        case "PreCompact":
          return { ...base, kind: "compact", compact: { phase: "start", trigger: str(p.trigger), instructions: str(p.custom_instructions) || undefined } };
        case "PostCompact":
          return { ...base, kind: "compact", compact: { phase: "done", trigger: str(p.trigger), summary: str(p.compact_summary) } };
        case "SubagentStart":
        case "SubagentStop":
          if (!agentId) return null;
          return {
            ...base,
            kind: "subagent",
            subagent: {
              phase: event === "SubagentStart" ? "start" : "stop",
              id: agentId,
              type: str(p.agent_type) || undefined,
              model: str(p.model),
              last_message: str(p.last_assistant_message),
            },
          };
        case "PostToolUse":
        case "PostToolUseFailure": {
          const name = str(p.tool_name);
          if (!name) return null;
          const failed = event === "PostToolUseFailure";
          return {
            ...base,
            kind: "tool_result",
            ...(agent ? { agent } : {}),
            tool: {
              name,
              use_id: str(p.tool_use_id),
              input: p.tool_input,
              output: failed ? (p.error ?? p.tool_response) : p.tool_response,
              is_error: failed,
            },
          };
        }
        case "Stop":
          return { ...base, kind: "stop", final_response: str(p.last_assistant_message) };
        case "SessionEnd":
          return { ...base, kind: "session_end" };
        default:
          return null;
      }
    },
    stdout: () => "", // Claude Code/Codex inject hook stdout into model context: print nothing.
  };
}

/** agy tool call from a PostToolUse payload, or null. */
function agyToolResult(p: Json) {
  const call = p.toolCall && typeof p.toolCall === "object" ? (p.toolCall as Json) : null;
  const name = call ? str(call.name) : undefined;
  if (!call || !name) return null;
  const error = str(p.error);
  // `result` is undocumented but present in live payloads (agy, 2026-12); when it's
  // missing, the daemon recovers the output from the transcript via step_index.
  const result = str(p.result);
  return {
    name,
    use_id: str(call.id),
    input: call.args,
    output: [result, error].filter(Boolean).join("\n") || undefined,
    is_error: Boolean(error),
    step_index: typeof p.stepIdx === "number" ? p.stepIdx : undefined,
  };
}

/** Events of an agy subagent conversation, reported under the root session. */
function subagentEvent(event: string, p: Json, base: { harness: "antigravity"; session_id: string; cwd: string; ts: number }, agentId: string): HookEvent | null {
  // No type in the child's payloads: the daemon learns Role/TypeName from the parent's
  // invoke_subagent call (joined by conversation id), so don't send a placeholder here.
  const agent = { id: agentId };
  switch (event) {
    case "SessionStart":
      return { ...base, kind: "subagent", subagent: { phase: "start", id: agentId, model: str(p.modelName) } };
    case "PostToolUse": {
      const tool = agyToolResult(p);
      // step_index refers to the SUBAGENT's transcript: drop it so the parent's isn't misread.
      return tool ? { ...base, kind: "tool_result", agent, tool: { ...tool, step_index: undefined } } : null;
    }
    case "Stop":
      if (p.fullyIdle === false) return null;
      return { ...base, kind: "subagent", subagent: { phase: "stop", id: agentId } };
    default:
      return null; // PreInvocation of a subagent is not a human prompt
  }
}

const antigravity: Adapter = {
  normalize(event, p, now) {
    const conversationId = str(p.conversationId);
    const workspaces = Array.isArray(p.workspacePaths) ? p.workspacePaths.filter((w): w is string => typeof w === "string") : [];
    const cwd = str(p.cwd) || workspaces[0];
    if (!conversationId || !cwd) return null;
    // A subagent runs as its own conversation whose rootConversationId is the parent's
    // (verified live, agy 1.5.23). Fold it into the root session as a subagent instead of
    // listing it as a separate session.
    const root = str(p.rootConversationId);
    if (root && root !== conversationId) return subagentEvent(event, p, { harness: "antigravity", session_id: root, cwd, ts: now }, conversationId);
    const session_id = conversationId;
    const base = { harness: "antigravity" as const, session_id, cwd, ts: now, transcript_path: str(p.transcriptPath) };
    switch (event) {
      case "SessionStart":
        return { ...base, kind: "session_start" };
      case "PreInvocation": {
        // No prompt-submit event: every invocation reports lastUserInput, and the daemon
        // opens a new run only when it differs from the current run's prompt.
        const prompt = str(p.lastUserInput);
        return prompt === undefined ? null : { ...base, kind: "user_prompt", prompt };
      }
      case "PostToolUse": {
        const tool = agyToolResult(p);
        return tool ? { ...base, kind: "tool_result", tool } : null;
      }
      case "Stop":
        // Stop also fires while background tasks still run; only a fully idle stop ends the run.
        if (p.fullyIdle === false) return null;
        return { ...base, kind: "stop" };
      default:
        return null;
    }
  },
  stdout(event) {
    // agy reads JSON from stdout. Stop requires `decision`: "continue" would keep the
    // agent running; any other value lets it stop.
    if (event === "Stop") return JSON.stringify({ decision: "stop" });
    // agy's PreToolUse has NO neutral output (verified live, agy 1.5.23): "allow" auto-approves
    // (skips "ask" prompts; user deny rules still win), "{}" denies every call, and "ask" /
    // "force_ask" add prompts. periscope therefore never hooks agy PreToolUse (hook-config
    // leaves it out). If someone hooks it anyway, fail safe: "ask" never grants anything.
    if (event === "PreToolUse") return JSON.stringify({ decision: "ask" });
    return "{}";
  },
};

export const ADAPTERS: Record<Harness, Adapter> = {
  "claude-code": snakeCaseAdapter("claude-code"),
  codex: snakeCaseAdapter("codex"),
  antigravity,
  generic: snakeCaseAdapter("generic"),
};
