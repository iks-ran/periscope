import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agyCallState, agyCheckpoints, agyExecResult, agyPendingCalls, agyTextBeforeStep, agyToolOutput, allowedTranscript, claudeTextBeforeTool, codexExecResult, codexTextBeforeTool, lastAssistantText, retry, transcriptRoots } from "../src/transcripts.ts";

let home: string;
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-tr-")));
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function write(rel: string, rows: unknown[]): string {
  const p = path.join(home, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, jsonl(rows));
  return p;
}

describe("allowedTranscript", () => {
  it("accepts only .jsonl files under harness data dirs (after realpath)", () => {
    const ok = write(".claude/projects/x/s.jsonl", []);
    const bad = write("elsewhere/s.jsonl", []);
    fs.symlinkSync(bad, path.join(home, ".claude/projects/x/link.jsonl"));
    const roots = transcriptRoots({}, home);
    expect(allowedTranscript(ok, roots)).toBe(ok);
    expect(allowedTranscript(bad, roots)).toBeUndefined();
    expect(allowedTranscript(path.join(home, ".claude/projects/x/link.jsonl"), roots)).toBeUndefined();
    expect(allowedTranscript(path.join(home, ".claude/projects/x/../../.ssh/id_rsa"), roots)).toBeUndefined();
    expect(allowedTranscript("relative.jsonl", roots)).toBeUndefined();
  });
});

describe("claudeTextBeforeTool", () => {
  const as = (...content: unknown[]) => ({ type: "assistant", message: { content } });
  const res = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  const p = () =>
    write(".claude/projects/x/n.jsonl", [
      as({ type: "text", text: "old turn answer" }),
      { type: "user", message: { content: "do it" } },
      as({ type: "thinking", thinking: "hmm" }),
      as({ type: "tool_use", id: "t1", name: "Bash" }),
      res("t1"),
      as({ type: "text", text: "Tool 1 shows X." }),
      as({ type: "thinking", thinking: "so" }),
      as({ type: "text", text: "Next, Y." }),
      as({ type: "tool_use", id: "t2", name: "Edit" }),
      as({ type: "tool_use", id: "t3", name: "Bash" }),
      res("t2"),
      res("t3"),
      as({ type: "text", text: "In one message" }, { type: "tool_use", id: "t4", name: "Read" }),
    ]);

  it("returns the text between the previous call (or prompt) and this call", () => {
    const f = p();
    expect(claudeTextBeforeTool(f, "t2")).toBe("Tool 1 shows X.\n\nNext, Y.");
    expect(claudeTextBeforeTool(f, "t4")).toBe("In one message");
  });

  it("returns \"\" when the call has no narration and never crosses the prompt", () => {
    const f = p();
    expect(claudeTextBeforeTool(f, "t1")).toBe(""); // "old turn answer" is before the prompt
    expect(claudeTextBeforeTool(f, "t3")).toBe(""); // parallel call right after t2
  });

  it("returns undefined while the call is not in the transcript", () => {
    expect(claudeTextBeforeTool(p(), "nope")).toBeUndefined();
  });

  it("falls back to the larger window when the narration starts before the small tail", () => {
    const f = write(".claude/projects/x/big.jsonl", [
      { type: "user", message: { content: "do it" } },
      as({ type: "text", text: "Long preamble." }),
      ...Array.from({ length: 400 }, () => as({ type: "thinking", thinking: "z".repeat(1000) })),
      as({ type: "tool_use", id: "far", name: "Bash" }),
    ]);
    expect(claudeTextBeforeTool(f, "far")).toBe("Long preamble.");
  });
});

describe("codexTextBeforeTool", () => {
  const ri = (payload: unknown) => ({ type: "response_item", payload });
  const item = (type: string, id: string) => ({ type: "event_msg", payload: { type: "item_completed", item: { type, id } } });
  const say = (text: string, phase = "commentary") => ri({ type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] });
  const p = () =>
    write(".codex/sessions/2026/12/05/rollout-n.jsonl", [
      say("old answer", "final_answer"),
      { type: "event_msg", payload: { type: "user_message", message: "go" } },
      ri({ type: "custom_tool_call", name: "exec", call_id: "call_1" }),
      item("CommandExecution", "exec-1"),
      ri({ type: "custom_tool_call_output", call_id: "call_1" }),
      ri({ type: "reasoning" }),
      item("Reasoning", "rs_1"),
      item("AgentMessage", "msg_1"),
      say("Scanning both files."),
      ri({ type: "custom_tool_call", name: "exec", call_id: "call_2" }),
      { type: "token_usage_record" },
      item("CommandExecution", "exec-2a"),
      item("CommandExecution", "exec-2b"),
      ri({ type: "custom_tool_call_output", call_id: "call_2" }),
      say("Telling the subagent."),
      ri({ type: "function_call", name: "send_message", call_id: "call_3" }),
    ]);

  it("attributes commentary to the first command of the exec call that followed it", () => {
    const f = p();
    expect(codexTextBeforeTool(f, "exec-2a")).toBe("Scanning both files.");
    expect(codexTextBeforeTool(f, "exec-2b")).toBe("");
  });

  it("matches non-shell calls by call_id", () => {
    expect(codexTextBeforeTool(p(), "call_3")).toBe("Telling the subagent.");
  });

  it("returns \"\" without commentary and never crosses the prompt or a final answer's turn", () => {
    expect(codexTextBeforeTool(p(), "exec-1")).toBe("");
  });

  it("returns undefined until the call is in the rollout", () => {
    expect(codexTextBeforeTool(p(), "exec-9")).toBeUndefined();
  });
});

describe("agyTextBeforeStep", () => {
  const dir = ".gemini/antigravity-cli/brain/n1/.system_generated/logs";
  const p = () => {
    write(`${dir}/transcript.jsonl`, [{ step_index: 0, type: "USER_INPUT", content: "light copy is ignored" }]);
    return write(`${dir}/transcript_full.jsonl`, [
      { step_index: 0, type: "PLANNER_RESPONSE", content: "old answer" },
      { step_index: 1, type: "USER_INPUT", content: "check every 30 min" },
      { step_index: 2, type: "PLANNER_RESPONSE", content: "", thinking: "private", tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: 3, type: "GENERIC", content: "out" },
      { step_index: 4, type: "PLANNER_RESPONSE", content: "Check 1 done: all fine." },
      { step_index: 5, type: "SYSTEM_MESSAGE", content: "timer fired" },
      { step_index: 6, type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "run_command", args: {} }, { name: "read_file", args: {} }] },
      { step_index: 7, type: "GENERIC", content: "a" },
      { step_index: 8, type: "GENERIC", content: "b" },
    ]);
  };

  it("gives mid-turn text to the first call of the next planner step, never thinking or the old turn", () => {
    const f = path.join(home, dir, "transcript.jsonl");
    p();
    expect(agyTextBeforeStep(f, 7)).toBe("Check 1 done: all fine.");
    expect(agyTextBeforeStep(f, 8)).toBe("");
    expect(agyTextBeforeStep(f, 3)).toBe("");
  });

  it("finds a running call's planner before its result is written, and is undefined for unknown steps", () => {
    p();
    const f = path.join(home, dir, "transcript_full.jsonl");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").split("\n").slice(0, 7).join("\n") + "\n"); // up to step 6
    expect(agyTextBeforeStep(f, 7)).toBe("Check 1 done: all fine.");
    expect(agyTextBeforeStep(f, 42)).toBeUndefined();
  });

  it("includes text beside the calls (agy since 2026-12-20): after earlier text steps, first call only", () => {
    const f = write(".gemini/antigravity-cli/brain/n2/.system_generated/logs/transcript.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "go" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Looking first.", thinking: "private", tool_calls: [{ name: "run_command", args: {} }, { name: "view_file", args: {} }] },
      { step_index: 2, type: "GENERIC", content: "a" },
      { step_index: 3, type: "GENERIC", content: "b" },
      { step_index: 4, type: "PLANNER_RESPONSE", content: "Found it." },
      { step_index: 5, type: "PLANNER_RESPONSE", content: "Which one?", tool_calls: [{ name: "ask_question", args: {} }] }, // still pending
    ]);
    expect(agyTextBeforeStep(f, 2)).toBe("Looking first.");
    expect(agyTextBeforeStep(f, 3)).toBe("");
    expect(agyTextBeforeStep(f, 6)).toBe("Found it.\n\nWhich one?"); // never the previous planner's text
  });
});

describe("lastAssistantText", () => {
  it("claude-code: last assistant message with text", () => {
    const p = write(".claude/projects/x/a.jsonl", [
      { type: "assistant", message: { content: [{ type: "text", text: "first" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "final answer" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } },
      { type: "user", message: { content: "hi" } },
    ]);
    expect(lastAssistantText("claude-code", p)).toBe("final answer");
  });

  it("codex: response_item assistant message", () => {
    const p = write(".codex/sessions/2026/12/03/rollout-x.jsonl", [
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex says" }] } },
      { type: "event_msg", payload: { type: "token_count" } },
    ]);
    expect(lastAssistantText("codex", p)).toBe("codex says");
  });

  it("antigravity: last PLANNER_RESPONSE without tool calls, preferring transcript_full", () => {
    const dir = ".gemini/antigravity-cli/brain/c1/.system_generated/logs";
    write(`${dir}/transcript.jsonl`, [{ step_index: 0, type: "PLANNER_RESPONSE", content: "trunc" }]);
    write(`${dir}/transcript_full.jsonl`, [
      { step_index: 0, type: "USER_INPUT", content: "do x" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: 2, type: "GENERIC", content: "out" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "all done" },
    ]);
    expect(lastAssistantText("antigravity", path.join(home, dir, "transcript.jsonl"))).toBe("all done");
  });

  it("antigravity: never the previous turn's answer", () => {
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "do x" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "x done" },
      { step_index: 2, type: "USER_INPUT", content: "do y" },
    ];
    const rel = ".gemini/antigravity-cli/brain/c3/.system_generated/logs/transcript.jsonl";
    expect(lastAssistantText("antigravity", write(rel, rows))).toBeUndefined(); // not written yet: retry
    expect(lastAssistantText("antigravity", write(rel, [...rows, { step_index: 3, type: "PLANNER_RESPONSE", content: "y done" }]))).toBe("y done");
  });
});

describe("agyToolOutput", () => {
  const p = () => path.join(home, ".gemini/antigravity/brain/c2/.system_generated/logs/transcript.jsonl");
  beforeAll(() => {
    write(".gemini/antigravity/brain/c2/.system_generated/logs/transcript.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "go" },
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: {} }, { name: "run_command", args: {} }] },
      { step_index: 2, type: "GENERIC", content: "file body" },
      { step_index: 3, type: "GENERIC", content: "cmd out", error: "exit 1" },
    ]);
  });
  it("resolves a stepIdx pointing at the GENERIC result", () => {
    expect(agyToolOutput(p(), 2, "read_file")).toBe("file body");
  });
  it("resolves a stepIdx pointing at the planner step, by tool position", () => {
    expect(agyToolOutput(p(), 1, "run_command")).toBe("cmd out\nexit 1");
  });
  it("returns undefined when the step isn't written yet", () => {
    expect(agyToolOutput(p(), 9, "x")).toBeUndefined();
  });
});

describe("agyCheckpoints", () => {
  const rel = ".gemini/antigravity-cli/brain/k1/.system_generated/logs/transcript.jsonl";
  const compact = [
    { step_index: 0, type: "USER_INPUT", content: "go" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: "done" },
    { step_index: 2, type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>" },
    { step_index: 3, type: "SYSTEM_MESSAGE", content: "background tasks stopped" },
    { step_index: 4, type: "CHECKPOINT", source: "SYSTEM", created_at: "2026-12-24T14:57:13Z", content: "# Resuming from a compaction" },
  ];
  it("reads a manual compaction of the current turn", () => {
    expect(agyCheckpoints(write(rel, compact))).toEqual([{ step_index: 4, trigger: "manual", summary: "# Resuming from a compaction", ts: Date.parse("2026-12-24T14:57:13Z") }]);
  });
  it("leaves out earlier turns, and doesn't guess the trigger of one the human didn't ask for", () => {
    const next = [...compact, { step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\nwhat does /compact do?\n</USER_REQUEST>" }];
    expect(agyCheckpoints(write(rel, next))).toEqual([]);
    expect(agyCheckpoints(write(rel, [...next, { step_index: 6, type: "CHECKPOINT", content: "S" }]))).toEqual([{ step_index: 6, summary: "S" }]);
  });
});

describe("agyExecResult", () => {
  const f = () =>
    write(".gemini/antigravity-cli/brain/x1/.system_generated/logs/transcript.jsonl", [
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: 2, type: "GENERIC", status: "DONE", exit_code: 2, content: "Command exited with code 2." },
      { step_index: 3, type: "GENERIC", status: "DONE", exit_code: 0, content: "ok" },
      { step_index: 4, type: "GENERIC", status: "RUNNING", content: "sent to the background" },
      { step_index: 5, type: "GENERIC", status: "DONE", content: "Command exited with code 1." },
    ]);
  it("reads the structured exit code of a result step", () => {
    expect(agyExecResult(f(), 2)).toEqual({ exit_code: 2, failed: true });
    expect(agyExecResult(f(), 3)).toEqual({ exit_code: 0, failed: false });
  });
  it("is null (stop retrying) for a written step without one, never parsed from text; undefined until written", () => {
    expect(agyExecResult(f(), 4)).toBeNull();
    expect(agyExecResult(f(), 5)).toBeNull();
    expect(agyExecResult(f(), 1)).toBeNull();
    expect(agyExecResult(f(), 6)).toBeUndefined();
  });
  it("finds a step further back than the small tail", () => {
    const p = write(".gemini/antigravity-cli/brain/x2/.system_generated/logs/transcript.jsonl", [
      { step_index: 1, type: "GENERIC", exit_code: 7, content: "" },
      { step_index: 2, type: "GENERIC", content: "x".repeat(300 * 1024) },
    ]);
    expect(agyExecResult(p, 1)).toEqual({ exit_code: 7, failed: true });
  });
});

describe("retry", () => {
  it("retries until a value appears", async () => {
    let n = 0;
    expect(await retry(() => (++n >= 3 ? "v" : undefined), [1, 1, 1])).toBe("v");
    expect(await retry(() => undefined, [1])).toBeUndefined();
  });
});

describe("codexExecResult (Codex 0.173 rollout shape)", () => {
  const exec = (id: string, exit_code: number, status: string) => ({
    timestamp: "t",
    type: "event_msg",
    payload: { type: "item_completed", item: { type: "CommandExecution", id, command: ["/bin/zsh", "-lc", "x"], status, aggregated_output: "", exit_code } },
  });
  it("finds the exit status by the hook's tool_use_id", () => {
    const f = write(".codex/sessions/2026/12/03/rollout-x.jsonl", [
      { type: "response_item", payload: { type: "message" } },
      exec("exec-aaa", 2, "failed"),
      exec("exec-bbb", 0, "completed"),
      exec("exec-ccc", 1, "completed"),
    ]);
    expect(codexExecResult(f, "exec-aaa")).toEqual({ exit_code: 2, failed: true });
    expect(codexExecResult(f, "exec-bbb")).toEqual({ exit_code: 0, failed: false });
    expect(codexExecResult(f, "exec-ccc")).toEqual({ exit_code: 1, failed: true });
    expect(codexExecResult(f, "exec-zzz")).toBeUndefined();
  });
});

describe("agyPendingCalls", () => {
  const at = "2026-12-03T13:00:00Z";
  it("lists calls of the current turn whose result step isn't written yet", () => {
    const f = write(".gemini/antigravity-cli/brain/c/.system_generated/logs/transcript.jsonl", [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "old" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "old" } }] },
      { step_index: 2, type: "USER_INPUT", status: "DONE", content: "new" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: at, tool_calls: [{ name: "read_file", args: { Path: "a" } }, { name: "ask_question", args: { questions: [{ question: "Q?", options: ["A", "B"] }] } }] },
      { step_index: 4, type: "GENERIC", status: "DONE", content: "file a" },
    ]);
    expect(agyPendingCalls(f.replace("transcript.jsonl", "transcript_full.jsonl"))).toEqual([
      { result_step: 5, tool: "ask_question", input: { questions: [{ question: "Q?", options: ["A", "B"] }] }, since: Date.parse(at) },
    ]);
  });
  it("a written result (even a backgrounded RUNNING one) is not pending", () => {
    const f = write(".gemini/antigravity-cli/brain/d/.system_generated/logs/transcript.jsonl", [
      { step_index: 0, type: "USER_INPUT" },
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: 2, type: "GENERIC", status: "RUNNING" },
    ]);
    expect(agyPendingCalls(f)).toEqual([]);
  });
});

it("agyPendingCalls decodes the light transcript's JSON-encoded args", () => {
  const f = write(".gemini/antigravity-cli/brain/e/.system_generated/logs/transcript.jsonl", [
    { step_index: 0, type: "USER_INPUT" },
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "ask_question", args: { CommandLine: '"sleep 9"', N: "30", questions: '[{"question":"Q?","options":["A"]}]', raw: "not json" } }] },
  ]);
  expect(agyPendingCalls(f)[0]!.input).toEqual({ CommandLine: "sleep 9", N: 30, questions: [{ question: "Q?", options: ["A"] }], raw: "not json" });
});

it("agyCallState reports written result steps of the current turn", () => {
  const f = write(".gemini/antigravity-cli/brain/g/.system_generated/logs/transcript.jsonl", [
    { step_index: 0, type: "USER_INPUT" },
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "a", args: {} }, { name: "b", args: {} }] },
    { step_index: 2, type: "GENERIC", status: "DONE" },
  ]);
  const s = agyCallState(f);
  expect(s.written).toEqual([2]);
  expect(s.pending.map((p) => p.result_step)).toEqual([3]);
});
