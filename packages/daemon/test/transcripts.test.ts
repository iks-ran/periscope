import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agyCallState, agyPendingCalls, agyToolOutput, allowedTranscript, codexExecResult, lastAssistantText, retry, transcriptRoots } from "../src/transcripts.ts";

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
