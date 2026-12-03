/**
 * Generate harness hook configs whose commands use ABSOLUTE paths to node and the CLI.
 * Harnesses run hooks with their own (often minimal) PATH: Codex, for one, doesn't see an
 * nvm-installed node, so `periscope hook ...` fails with exit 127.
 */
export const HOOK_HARNESSES = ["claude-code", "codex", "antigravity"] as const;
export type HookHarness = (typeof HOOK_HARNESSES)[number];

const EVENTS: Record<HookHarness, string[]> = {
  // PreToolUse is synchronous (~65 ms per tool call, measured): simpler and more reliable
  // than async hooks, whose events can arrive out of order or get lost.
  "claude-code": ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"],
  codex: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"],
  antigravity: ["SessionStart", "PreInvocation", "PostToolUse", "Stop"],
};

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

/** POSIX single-quote a word. */
export function shQuote(s: string): string {
  return /^[A-Za-z0-9_\-./:=@%+]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function hookCommand(nodePath: string, cliPath: string, harness: HookHarness, event: string): string {
  return [nodePath, "--disable-warning=ExperimentalWarning", cliPath, "hook", harness, event].map(shQuote).join(" ");
}

export function hookConfig(harness: HookHarness, nodePath: string, cliPath: string): unknown {
  const handler = (event: string) => ({
    type: "command",
    command: hookCommand(nodePath, cliPath, harness, event),
    // Codex caps SessionEnd hooks at 3 s (default 1 s); the hook gives up after ~1 s anyway.
    timeout: harness === "codex" && event === "SessionEnd" ? 2 : 5,
  });
  if (harness === "antigravity") {
    return {
      periscope: Object.fromEntries(
        EVENTS.antigravity.map((e) => [e, TOOL_EVENTS.has(e) ? [{ matcher: "*", hooks: [handler(e)] }] : [handler(e)]]),
      ),
    };
  }
  return {
    hooks: Object.fromEntries(
      EVENTS[harness].map((e) => [e, TOOL_EVENTS.has(e) ? [{ matcher: "*", hooks: [handler(e)] }] : [{ hooks: [handler(e)] }]]),
    ),
  };
}
