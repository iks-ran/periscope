import { describe, expect, it } from "vitest";
import { HookEvent } from "@periscope/shared/protocol";
import { ADAPTERS } from "../src/adapters.ts";
import { capStrings } from "../src/index.ts";

const now = 42;
const norm = (h: keyof typeof ADAPTERS, event: string, p: Record<string, unknown>) => {
  const e = ADAPTERS[h].normalize(event, p, now);
  if (e) HookEvent.parse(e); // every adapter output must satisfy the daemon's schema
  return e;
};

describe("claude-code / codex adapter", () => {
  const base = { session_id: "s", cwd: "/p", transcript_path: "/t.jsonl", hook_event_name: "x" };
  it.each(["claude-code", "codex"] as const)("%s maps the lifecycle", (h) => {
    expect(norm(h, "SessionStart", base)).toMatchObject({ harness: h, kind: "session_start", session_id: "s", cwd: "/p", ts: 42 });
    expect(norm(h, "UserPromptSubmit", { ...base, prompt: "hi" })).toMatchObject({ kind: "user_prompt", prompt: "hi" });
    expect(norm(h, "PostToolUse", { ...base, tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "ls" }, tool_response: { stdout: "a" } }))
      .toMatchObject({ kind: "tool_result", tool: { name: "Bash", use_id: "t1", input: { command: "ls" }, output: { stdout: "a" }, is_error: false } });
    expect(norm(h, "Stop", { ...base, last_assistant_message: "bye" })).toMatchObject({ kind: "stop", final_response: "bye" });
    expect(norm(h, "Stop", { ...base, last_assistant_message: null })).toMatchObject({ kind: "stop", final_response: undefined });
    expect(norm(h, "SessionEnd", base)).toMatchObject({ kind: "session_end" });
    expect(ADAPTERS[h].stdout("Stop")).toBe("");
  });
  it("maps PostToolUseFailure to an error step", () => {
    expect(norm("claude-code", "PostToolUseFailure", { ...base, tool_name: "Bash", tool_input: {}, error: "Exit code 1" }))
      .toMatchObject({ tool: { output: "Exit code 1", is_error: true } });
  });
  it("ignores unknown events and payloads without session_id/cwd", () => {
    expect(norm("claude-code", "PreToolUse", base)).toBeNull();
    expect(norm("claude-code", "SessionStart", { cwd: "/p" })).toBeNull();
  });
});

describe("antigravity adapter", () => {
  const base = { conversationId: "c1", workspacePaths: ["/ws"], cwd: "", transcriptPath: "/t/transcript.jsonl", lastUserInput: "do x" };
  it("uses workspacePaths[0] when cwd is empty", () => {
    expect(norm("antigravity", "SessionStart", base)).toMatchObject({ session_id: "c1", cwd: "/ws", transcript_path: "/t/transcript.jsonl" });
  });
  it("maps PreInvocation to user_prompt via lastUserInput", () => {
    expect(norm("antigravity", "PreInvocation", { ...base, invocationNum: 0 })).toMatchObject({ kind: "user_prompt", prompt: "do x" });
  });
  it("maps PostToolUse with stepIdx and error, tolerating a null toolCall", () => {
    expect(norm("antigravity", "PostToolUse", { ...base, toolCall: { id: "t", name: "run_command", args: { CommandLine: "ls" } }, stepIdx: 7, error: "" }))
      .toMatchObject({ kind: "tool_result", tool: { name: "run_command", input: { CommandLine: "ls" }, is_error: false, step_index: 7 } });
    expect(norm("antigravity", "PostToolUse", { ...base, toolCall: { id: "t", name: "x", args: {} }, stepIdx: 1, error: "boom" })?.tool)
      .toMatchObject({ output: "boom", is_error: true });
    expect(norm("antigravity", "PostToolUse", { ...base, toolCall: null })).toBeNull();
  });
  it("only a fully idle Stop ends the run", () => {
    expect(norm("antigravity", "Stop", { ...base, fullyIdle: false })).toBeNull();
    expect(norm("antigravity", "Stop", { ...base, fullyIdle: true })).toMatchObject({ kind: "stop" });
  });
  it("prints the JSON agy requires", () => {
    expect(JSON.parse(ADAPTERS.antigravity.stdout("Stop"))).toEqual({ decision: "stop" });
    expect(ADAPTERS.antigravity.stdout("PostToolUse")).toBe("{}");
    // Never "allow" (auto-approves) and never "{}" (denies): fail-safe "ask". Not hooked anyway.
    expect(JSON.parse(ADAPTERS.antigravity.stdout("PreToolUse"))).toEqual({ decision: "ask" });
  });
});

describe("capStrings", () => {
  it("caps long strings deep in a value", () => {
    const v = capStrings({ a: ["x".repeat(600_000)] }) as { a: string[] };
    expect(v.a[0]!.length).toBe(512 * 1024);
  });
});

describe("antigravity adapter vs recorded live payloads", async () => {
  const fs = await import("node:fs");
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/antigravity-live.json", import.meta.url), "utf8")) as {
    events: Array<{ event: string; payload: Record<string, unknown> }>;
  };
  const out = fixture.events.map((e) => norm("antigravity", e.event, e.payload));

  it("maps the real event sequence", () => {
    expect(out.map((e) => e?.kind ?? null)).toEqual(["session_start", "user_prompt", null, "tool_result", null, "user_prompt", null, "stop"]);
    for (const e of out.filter(Boolean)) expect(e).toMatchObject({ session_id: "863b1f89-e15f-4d40-96b1-299a3bbdfa3a", cwd: "/ws/agy-ws" });
  });

  it("takes the tool output from the undocumented `result` field and keeps stepIdx", () => {
    const t = out[3]!.tool!;
    expect(t).toMatchObject({ name: "read_file", is_error: false, step_index: 2 });
    expect(String(t.output)).toContain("hello from periscope");
  });

  it("hookEventName matches the argv event in live payloads", () => {
    for (const e of fixture.events) expect(e.payload.hookEventName).toBe(e.event);
  });
});

describe("codex adapter vs recorded live payloads", async () => {
  const fs = await import("node:fs");
  const { SessionStore } = await import("@periscope/daemon/session-store");
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/codex-live.json", import.meta.url), "utf8")) as {
    events: Array<{ event: string; payload: Record<string, unknown> }>;
  };

  it("maps every recorded event, including last_assistant_message", () => {
    const out = fixture.events.map((e) => norm("codex", e.event, e.payload));
    expect(out.map((e) => e?.kind)).toEqual(["user_prompt", "stop", "user_prompt", "tool_result", "stop", "user_prompt", "tool_result", "stop"]);
    expect(out[4]).toMatchObject({ final_response: expect.stringContaining("nvidia-smi") });
  });

  it("decodes Codex's JSON-string tool_input so Bash steps fold as commands", () => {
    const cwd = process.cwd(); // the recorded cwd doesn't exist here; any real directory works as sandbox root
    const store = new SessionStore({ hostName: "h" });
    for (const e of fixture.events) {
      const ev = norm("codex", e.event, e.payload);
      if (ev) store.ingest({ ...ev, cwd });
    }
    const runs = store.get(String(fixture.events[0]!.payload.session_id))!.runs;
    expect(runs).toHaveLength(3);
    expect(runs[1]!.steps[0]!.line).toBe('#1 Bash  "nvidia-smi" -> OK');
    expect(runs[2]!.steps[0]!.line).toBe('#1 request_user_input_async  "Favorite color" -> OK');
  });
});

describe("subagent tool events (Claude Code 2.1.335 live shape)", () => {
  // Shape from a live capture: inside a subagent, PostToolUse carries the PARENT session_id
  // plus agent_id/agent_type. Values here are synthetic.
  const p = {
    session_id: "parent-session",
    cwd: "/p",
    transcript_path: "/t.jsonl",
    hook_event_name: "PostToolUse",
    agent_id: "a0123456789abcdef",
    agent_type: "Explore",
    tool_name: "Grep",
    tool_input: { pattern: "x" },
    tool_response: "found",
    tool_use_id: "toolu_X",
  };
  it("tags the event with the agent", () => {
    expect(norm("claude-code", "PostToolUse", p)).toMatchObject({ kind: "tool_result", session_id: "parent-session", agent: { id: "a0123456789abcdef", type: "Explore" } });
    expect(norm("claude-code", "PostToolUseFailure", { ...p, error: "denied" })).toMatchObject({ agent: { id: "a0123456789abcdef" }, tool: { is_error: true } });
  });
  it("main-agent events carry no agent", () => {
    const { agent_id: _a, agent_type: _t, ...main } = p;
    expect(norm("claude-code", "PostToolUse", main)).not.toHaveProperty("agent");
  });
});

describe("v2 capture fixtures (sanitized live shapes, Claude Code 2.1.335 / Codex 0.173.0)", async () => {
  const fx: Record<string, Record<string, unknown>> = (await import("./fixtures/v2-capture.json", { with: { type: "json" } })).default;
  it.each(Object.keys(fx))("%s: adapters accept it without crashing; output (if any) satisfies the schema", (name) => {
    const [h, ev] = name.split(" ") as ["claude-code" | "codex", string];
    const e = norm(h, ev, fx[name]!);
    const kinds: Record<string, string> = {
      PreToolUse: "tool_start",
      PostToolUse: "tool_result",
      PreCompact: "compact",
      PostCompact: "compact",
      SubagentStart: "subagent",
      SubagentStop: "subagent",
    };
    expect(e).toMatchObject({ kind: kinds[ev] });
  });
});

describe("v2 event mapping (fixture shapes)", async () => {
  const fx: Record<string, Record<string, unknown>> = (await import("./fixtures/v2-capture.json", { with: { type: "json" } })).default;
  it("PreToolUse(AskUserQuestion) keeps the questions; Compact carries instructions/summary; Codex compact has none", () => {
    const q = norm("claude-code", "PreToolUse", fx["claude-code PreToolUse AskUserQuestion"]!);
    expect(q).toMatchObject({ kind: "tool_start", tool: { name: "AskUserQuestion", input: { questions: expect.any(Array) } } });
    expect(norm("claude-code", "PreCompact", fx["claude-code PreCompact"]!)).toMatchObject({ compact: { phase: "start", trigger: "manual", instructions: "<custom_instructions>" } });
    expect(norm("claude-code", "PostCompact", fx["claude-code PostCompact"]!)).toMatchObject({ compact: { phase: "done", summary: "<compact_summary>" } });
    expect(norm("codex", "PostCompact", fx["codex PostCompact"]!)).toEqual(expect.objectContaining({ compact: { phase: "done", trigger: "manual", summary: undefined } }));
  });
  it("Subagent lifecycle: id, type, model, last message; SubagentStop with empty type keeps type undefined", () => {
    expect(norm("codex", "SubagentStart", fx["codex SubagentStart"]!)).toMatchObject({ kind: "subagent", subagent: { phase: "start", id: "<agent_id>", model: "<model>" } });
    const stop = norm("claude-code", "SubagentStop", fx["claude-code SubagentStop"]!)!;
    expect(stop.subagent).toMatchObject({ phase: "stop", id: "<agent_id>", last_message: "<last_assistant_message>" });
    expect(stop.subagent!.type).toBeUndefined();
  });
  it("prints nothing on stdout for the new events", () => {
    for (const ev of ["PreToolUse", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop"]) {
      expect(ADAPTERS["claude-code"].stdout(ev)).toBe("");
      expect(ADAPTERS.codex.stdout(ev)).toBe("");
    }
  });
});

describe("antigravity subagents (agy 1.5.23 live shape)", () => {
  const sub = { conversationId: "child", rootConversationId: "root", cwd: "/ws", workspacePaths: ["/ws"], transcriptPath: "/t/transcript_full.jsonl", modelName: "m" };
  it("folds a subagent conversation into the root session", () => {
    expect(norm("antigravity", "SessionStart", sub)).toMatchObject({ kind: "subagent", session_id: "root", subagent: { phase: "start", id: "child", model: "m" } });
    expect(norm("antigravity", "SessionStart", sub)!.subagent!.type).toBeUndefined(); // no placeholder: type comes from invoke_subagent
    const t = norm("antigravity", "PostToolUse", { ...sub, stepIdx: 2, toolCall: { id: "c1", name: "read_file", args: { Path: "/ws/a" } }, result: "x", error: "" })!;
    expect(t).toMatchObject({ kind: "tool_result", session_id: "root", agent: { id: "child" }, tool: { name: "read_file" } });
    expect(t.tool!.step_index).toBeUndefined(); // the child's step numbers must not touch the root's
    expect(norm("antigravity", "PreInvocation", { ...sub, lastUserInput: "" })).toBeNull();
    expect(norm("antigravity", "Stop", { ...sub, fullyIdle: false })).toBeNull();
    expect(norm("antigravity", "Stop", { ...sub, fullyIdle: true })).toMatchObject({ kind: "subagent", subagent: { phase: "stop", id: "child" } });
  });
  it("a root conversation (root == own id) stays a normal session", () => {
    expect(norm("antigravity", "SessionStart", { ...sub, conversationId: "root" })).toMatchObject({ kind: "session_start", session_id: "root" });
  });
});
