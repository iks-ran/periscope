import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { HookEvent } from "@periscope/shared/protocol";
import { LIMITS, recordBytes, SessionStore, type StoreChange } from "../src/session-store.ts";
import { handleRpc } from "../src/tools.ts";

const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-store-")));
afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

const ev = (e: Partial<HookEvent> & Pick<HookEvent, "kind">): HookEvent => ({ harness: "claude-code", session_id: "s1", cwd, ts: 1000, ...e });
const tool = (name: string, input: unknown, output: unknown = "ok") => ev({ kind: "tool_result", tool: { name, input, output, is_error: false } });

describe("SessionStore", () => {
  it("builds runs from a prompt -> tools -> stop sequence and emits summaries", () => {
    const changes: StoreChange[] = [];
    const st = new SessionStore({ hostName: "MacBook-Pro", onChange: (c) => changes.push(c) });
    st.ingest(ev({ kind: "session_start" }));
    st.ingest(ev({ kind: "user_prompt", prompt: "fix the token test" }));
    st.ingest(tool("Bash", { command: "npm test" }, { stdout: "FAIL", stderr: "" }));
    st.ingest(ev({ kind: "stop", final_response: "Done." }));
    const rec = st.get("s1")!;
    expect(rec.runs).toHaveLength(1);
    expect(rec.runs[0]).toMatchObject({ run_id: "r1", prompt: "fix the token test", final_response: "Done." });
    expect(rec.runs[0]!.steps[0]!.line).toBe('#1 Bash  "npm test" -> OK');
    const last = changes[changes.length - 1]!;
    expect(last.type).toBe("upsert");
    if (last.type === "upsert") {
      expect(last.session).toMatchObject({ project: path.basename(cwd), status: "idle", run_count: 1, last_prompt_preview: "fix the token test" });
      expect(last.session.pairing_token).toMatch(/^macb-[a-z0-9]{1,4}-[0-9a-f]{4}$/);
    }
  });

  it("auto-creates a session for a mid-session event after a restart", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(tool("Read", { file_path: `${cwd}/a.ts` }));
    expect(st.get("s1")?.runs[0]?.steps).toHaveLength(1);
    expect(st.get("s1")?.status).toBe("working");
  });

  it("rejects events whose cwd doesn't exist (no sandbox can be built)", () => {
    const st = new SessionStore({ hostName: "h" });
    expect(() => st.ingest(ev({ kind: "session_start", cwd: path.join(cwd, "nope") }))).toThrow();
  });

  it("redacts secrets before storage in prompts, inputs, outputs and final responses", () => {
    const secret = ["ghp", "_", "a".repeat(36)].join("");
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: `use ${secret}` }));
    st.ingest(tool("Bash", { command: `curl -H "Authorization: token ${secret}"` }, `echo ${secret}`));
    st.ingest(ev({ kind: "stop", final_response: secret }));
    expect(JSON.stringify(st.get("s1")!.runs)).not.toContain(secret);
  });

  it("stores a placeholder instead of image data, and keeps the path and printed base64", () => {
    const b64 = "iVBORw0KGgo".repeat(20_000);
    const st = new SessionStore({ hostName: "h" });
    st.ingest(tool("view_image", { path: "shot.png" }, [{ type: "input_image", image_url: `data:application/octet-stream;base64,${b64}` }]));
    st.ingest(tool("Read", { file_path: `${cwd}/shot.png` }, { type: "image", file: { base64: b64, type: "image/png" } }));
    st.ingest(tool("mcp__x__shot", {}, { content: [{ type: "text", text: "took it" }, { type: "image", data: b64, mimeType: "image/png" }] }));
    st.ingest(tool("Bash", { command: "base64 shot.png" }, { stdout: b64.slice(0, 5000), stderr: "" }));
    const [view, read, mcp, bash] = st.get("s1")!.runs[0]!.steps;
    expect(view).toMatchObject({ input: { path: "shot.png" }, output_truncated: false });
    expect(view!.output).toContain("[image omitted: application/octet-stream, ~215 KB base64]");
    expect(view!.output.length).toBeLessThan(200);
    expect(read!.output).toBe("[image omitted: image/png, ~215 KB base64]");
    expect(mcp!.output).toBe("took it\n[image omitted: image/png, ~215 KB base64]");
    expect(bash!.output).toBe(b64.slice(0, 5000));
  });

  it("dedupes agy's repeated prompt per invocation but opens a new run after stop", () => {
    const st = new SessionStore({ hostName: "h" });
    const p = (prompt: string) => st.ingest(ev({ harness: "antigravity", kind: "user_prompt", prompt }));
    p("do x");
    st.ingest(tool("run_command", { CommandLine: "ls" }));
    p("do x");
    expect(st.get("s1")!.runs).toHaveLength(1);
    st.ingest(ev({ kind: "stop" }));
    p("do x");
    expect(st.get("s1")!.runs).toHaveLength(2);
  });

  it("keeps the latest 200 runs and every step, with 64 KB fields", () => {
    const st = new SessionStore({ hostName: "h" });
    for (let i = 0; i < LIMITS.runsPerSession + 5; i++) {
      st.ingest(ev({ kind: "user_prompt", prompt: `p${i}` }));
      st.ingest(ev({ kind: "stop" }));
    }
    const rec = st.get("s1")!;
    expect(rec.runs).toHaveLength(LIMITS.runsPerSession);
    expect(rec.runs[0]!.run_id).toBe("r6");
    st.ingest(ev({ kind: "user_prompt", prompt: "many" }));
    for (let i = 0; i < 205; i++) st.ingest(tool("Bash", { command: `c${i}` }, "x".repeat(i === 204 ? 200_000 : 1)));
    const run = rec.runs[rec.runs.length - 1]!;
    expect(run).toMatchObject({ dropped_steps: 0, last_step: 205 });
    expect(run.steps.map((s) => s.step_id)).toEqual(Array.from({ length: 205 }, (_, i) => i + 1));
    const big = run.steps[run.steps.length - 1]!;
    expect(big.step_id).toBe(205);
    expect(big.output_truncated).toBe(true);
    expect(Buffer.byteLength(big.output)).toBeLessThanOrEqual(LIMITS.fieldBytes);
  });

  it("marks stale sessions ended, then evicts ended ones after 24 h", () => {
    const changes: StoreChange[] = [];
    const st = new SessionStore({ hostName: "h", onChange: (c) => changes.push(c) });
    st.ingest(ev({ kind: "session_start", ts: 0 }));
    st.sweep(LIMITS.staleAfterMs + 1);
    expect(st.get("s1")?.status).toBe("ended");
    st.sweep(LIMITS.endedEvictMs + 2);
    expect(st.get("s1")).toBeUndefined();
    expect(changes[changes.length - 1]).toEqual({ type: "remove", session_id: "s1" });
  });
});

describe("pairingToken", () => {
  it("is stable across daemon restarts and differs per session", async () => {
    const { pairingToken } = await import("../src/session-store.ts");
    expect(pairingToken("host", "proj", "s1")).toBe(pairingToken("host", "proj", "s1"));
    expect(pairingToken("host", "proj", "s1")).not.toBe(pairingToken("host", "proj", "s2"));
    expect(pairingToken("My Host", "proj", "s1")).toMatch(/^[a-z0-9-]+-[0-9a-f]{4}$/);
  });
});

describe("v2 live observability", () => {
  const view = async (st: SessionStore, run_id?: string): Promise<any> => {
    const r: any = await handleRpc(st, "s1", "get_run_tui_view", run_id ? { run_id } : {}, { feedbackFilename: "feedback.md", rgPath: null });
    if (!r.ok) throw new Error(r.error.message);
    return r.result;
  };
  const start = (name: string, input: unknown, use_id?: string, ts = 1000) => ev({ kind: "tool_start", ts, tool: { name, use_id, input, is_error: false } });
  const done = (name: string, use_id?: string, ts = 2000) => ev({ kind: "tool_result", ts, tool: { name, use_id, input: {}, output: "ok", is_error: false } });
  const summaryOf = (st: SessionStore) => st.summary(st.get("s1")!);

  it("tracks a running call until its matching end, then shows it in the timeline", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    st.ingest(start("Bash", { command: "npm test" }, "t1", 1500));
    let v = await view(st);
    expect(v.in_flight).toEqual([{ call: 'Bash "npm test"', since: 1500, state: "running" }]);
    expect(summaryOf(st).activity).toEqual({ kind: "tool", label: 'Bash "npm test"', since: 1500, state: "running" });
    st.ingest(done("Bash", "t1"));
    v = await view(st);
    expect(v.in_flight).toBeUndefined();
    expect(summaryOf(st).activity).toBeUndefined();
    expect(v.timeline).toHaveLength(1);
  });

  it("handles out-of-order and duplicate events by use_id", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    st.ingest(done("Read", "t2")); // end arrives first (async hooks)
    st.ingest(start("Read", { file_path: "x" }, "t2"));
    expect((await view(st)).in_flight).toBeUndefined();
    st.ingest(start("Bash", { command: "a" }, "t3", 1000));
    st.ingest(start("Bash", { command: "a" }, "t3", 1200)); // duplicate keeps the first timestamp
    expect((await view(st)).in_flight).toEqual([{ call: 'Bash "a"', since: 1000, state: "running" }]);
  });

  it("calls without an id are 'unknown' and retired by the next same-tool end; Stop / new prompt confirm the end", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    st.ingest(start("Bash", { command: "a" }));
    expect((await view(st)).in_flight[0].state).toBe("unknown");
    st.ingest(done("Bash"));
    expect((await view(st)).in_flight).toBeUndefined();
    st.ingest(start("Bash", { command: "b" }, "t9"));
    st.ingest(ev({ kind: "stop" }));
    expect((await view(st)).in_flight).toBeUndefined();
    st.ingest(start("Bash", { command: "c" }, "t10"));
    st.ingest(ev({ kind: "user_prompt", prompt: "next" }));
    expect((await view(st)).in_flight).toBeUndefined();
    st.ingest(start("Bash", { command: "late" }, "t9")); // start after its turn was confirmed over
    expect((await view(st)).in_flight).toBeUndefined();
  });

  it("surfaces a pending AskUserQuestion with every option, redacted", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    const questions = [
      {
        question: "Which DB?",
        header: "DB",
        multiSelect: false,
        options: [
          { label: "Postgres", description: "uses key sk-ant-REDACTME0123456789abcdefghij" },
          { label: "SQLite", description: "file based" },
        ],
      },
    ];
    st.ingest(start("AskUserQuestion", { questions }, "q1", 1700));
    const v = await view(st);
    expect(v.in_flight[0].question[0].options.map((o: any) => o.label)).toEqual(["Postgres", "SQLite"]);
    expect(JSON.stringify(v.in_flight[0].question)).not.toContain("REDACTME");
    expect(summaryOf(st).activity).toEqual({ kind: "question", label: "Which DB?", since: 1700, state: "running" });
    st.ingest(done("AskUserQuestion", "q1"));
    expect(summaryOf(st).activity).toBeUndefined();
  });

  it("records compaction as a milestone step with the native summary", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    st.ingest(ev({ kind: "stop" }));
    st.ingest(ev({ kind: "compact", ts: 3000, compact: { phase: "start", trigger: "manual", instructions: "focus on the timeline" } }));
    expect(summaryOf(st).activity).toMatchObject({ kind: "compacting", since: 3000 });
    st.ingest(ev({ kind: "compact", ts: 3500, compact: { phase: "done", trigger: "manual", summary: "S".repeat(2048) } }));
    const v = await view(st);
    expect(v.timeline.at(-1)).toBe('#1 Compact  [manual] "focus on the timeline" -> summary 2.0 KB');
    expect(summaryOf(st).activity).toBeUndefined();
    const step: any = await handleRpc(st, "s1", "expand_run_step", { run_id: v.run_id, step_id: 1 }, { feedbackFilename: "f", rgPath: null });
    expect(step.ok).toBe(true);
    expect(JSON.stringify(step.result)).toContain("SSSS");
    // Codex: done without a summary
    st.ingest(ev({ kind: "compact", compact: { phase: "done", trigger: "auto" } }));
    expect((await view(st)).timeline.at(-1)).toBe("#2 Compact  [auto] -> no summary from harness");
  });

  it("keeps subagent internals out of the timeline; overview keyed on SubagentStart; ignores unmatched stops", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "go", ts: 1000 }));
    st.ingest(ev({ kind: "subagent", ts: 1100, subagent: { phase: "start", id: "a9c7fccf34be1d3e9", type: "Explore" } }));
    const sub = (name: string, is_error = false, kind: "tool_start" | "tool_result" = "tool_result") =>
      ev({ kind, ts: 1200, agent: { id: "a9c7fccf34be1d3e9", type: "Explore" }, tool: { name, input: {}, output: "x", is_error } });
    st.ingest(sub("Grep", false, "tool_start"));
    st.ingest(sub("Grep", true));
    st.ingest(sub("Read"));
    st.ingest(tool("Bash", { command: "ls" }));
    st.ingest(ev({ kind: "subagent", ts: 1300, subagent: { phase: "stop", id: "a9c7fccf34be1d3e9", last_message: "found it" } }));
    st.ingest(ev({ kind: "subagent", ts: 1300, subagent: { phase: "stop", id: "internal-helper", last_message: "compaction text" } }));
    const v = await view(st);
    expect(v.timeline).toHaveLength(1);
    expect(v.timeline[0]).toMatch(/^#1 Bash/);
    expect(v.in_flight).toBeUndefined();
    expect(v.subagents).toEqual(['Explore a9c7fccf: done, 2 tool calls (1 failed), last Read | "found it"']);
  });

  it("caps tracked subagents", () => {
    const st = new SessionStore({ hostName: "h" });
    for (let i = 0; i < LIMITS.subagentsPerSession + 5; i++) st.ingest(ev({ kind: "subagent", subagent: { phase: "start", id: `a${i}` } }));
    expect(st.get("s1")!.subagents.size).toBe(LIMITS.subagentsPerSession);
  });

  it("labels harness-injected subagent reports and keeps the human's prompt as the preview", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ev({ kind: "user_prompt", prompt: "fix the bug" }));
    st.ingest(ev({ kind: "stop" }));
    st.ingest(ev({ kind: "user_prompt", prompt: '<agent-message from="a9c7">\nreport\n</agent-message>' }));
    const v = await view(st);
    expect(v.origin).toMatch(/^subagent report/);
    expect(summaryOf(st).last_prompt_preview).toBe("fix the bug");
    expect(summaryOf(st).run_count).toBe(2);
    expect((await view(st, "r1")).origin).toBeUndefined();
  });
});

describe("setStepExit (Codex exit code from the transcript)", () => {
  it("marks the step failed and refolds it with the exit code", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest({ ...ev({ kind: "user_prompt", prompt: "go" }), harness: "codex" });
    const { run, step } = st.ingest({
      ...ev({ kind: "tool_result", tool: { name: "Bash", use_id: "exec-1", input: { command: "ls /nope" }, output: "ls: cannot access '/nope': No such file or directory\n", is_error: false } }),
      harness: "codex",
    });
    expect(step!.line).toBe('#1 Bash  "ls /nope" -> OK');
    st.setStepExit("s1", run!.run_id, step!.step_id, 2, true);
    expect(step!.is_error).toBe(true);
    expect(step!.exit_code).toBe(2);
    expect(step!.line).toBe(`#1 Bash  "ls /nope" -> EXIT 2 (ls: cannot access '/nope': No such file or directory)`);
  });
});

describe("Codex async question (request_user_input_async, live shape 0.173)", () => {
  const cx = (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => ({ ...ev(e), harness: "codex" as const });
  const input = { questions: [{ title: "Which option?", options: ["Keep — keep it", "Delete — remove it"] }] };
  const view = async (st: SessionStore, run_id?: string): Promise<any> => {
    return ((await handleRpc(st, "s1", "get_run_tui_view", run_id ? { run_id } : {}, { feedbackFilename: "f", rgPath: null })) as any).result;
  };

  it("stays pending after {accepted:true} and a Stop, until the human's reply prompt", async () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(cx({ kind: "user_prompt", prompt: "ask me" }));
    st.ingest(cx({ kind: "tool_start", ts: 1100, tool: { name: "request_user_input_async", use_id: "call_1", input, is_error: false } }));
    st.ingest(cx({ kind: "tool_result", ts: 1101, tool: { name: "request_user_input_async", use_id: "call_1", input, output: '{"accepted":true}', is_error: false } }));
    st.ingest(cx({ kind: "stop", ts: 1200 }));
    const rec = st.get("s1")!;
    expect(st.summary(rec).activity).toEqual({ kind: "question", label: "Which option?", since: 1100, state: "running" });
    expect(st.summary(rec).status).toBe("working");
    const v = await view(st);
    expect(v.in_flight[0]).toMatchObject({ awaiting_reply: true, question: [{ title: "Which option?", options: ["Keep — keep it", "Delete — remove it"] }] });
    expect(v.timeline).toHaveLength(1); // the accepted call is still history

    st.ingest(cx({ kind: "user_prompt", ts: 1300, prompt: '<send_user_message_question_reply>\n[{"answer":"Keep — keep it"}]\n</send_user_message_question_reply>' }));
    expect(st.summary(rec).activity).toBeUndefined();
    const v2 = await view(st);
    expect(v2.origin).toMatch(/^the human's answer/);
    expect(st.summary(rec).last_prompt_preview).toBe("ask me");
  });

  it("an accepted result without a prior start still creates the pending question", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(cx({ kind: "user_prompt", prompt: "ask" }));
    st.ingest(cx({ kind: "tool_result", ts: 1500, tool: { name: "request_user_input_async", use_id: "c2", input, output: '{"accepted":true}', is_error: false } }));
    expect(st.summary(st.get("s1")!).activity).toMatchObject({ kind: "question", since: 1500 });
  });

  it("a rejected/failed async question is not pending", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(cx({ kind: "user_prompt", prompt: "ask" }));
    st.ingest(cx({ kind: "tool_start", tool: { name: "request_user_input_async", use_id: "c3", input, is_error: false } }));
    st.ingest(cx({ kind: "tool_result", tool: { name: "request_user_input_async", use_id: "c3", input, output: '{"accepted":false}', is_error: false } }));
    expect(st.summary(st.get("s1")!).activity).toBeUndefined();
  });
});

describe("antigravity in-flight from the transcript", () => {
  const ag = (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => ({ ...ev(e), harness: "antigravity" as const });
  const q = { questions: [{ question: "Replace or stack?", options: ["Replace", "Stack"], is_multi_select: false }] };
  it("shows pending calls (incl. ask_question) until PostToolUse(stepIdx), next invocation or Stop", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" }));
    expect(st.observeAgyPending("s1", [{ result_step: 2, tool: "run_command", input: { CommandLine: "npm test" }, since: 1500 }])).toBe(true);
    expect(st.observeAgyPending("s1", [{ result_step: 2, tool: "run_command", input: { CommandLine: "npm test" }, since: 1500 }])).toBe(false);
    const rec = st.get("s1")!;
    expect(st.summary(rec).activity).toMatchObject({ kind: "tool", since: 1500, state: "running" });
    st.ingest(ag({ kind: "tool_result", tool: { name: "run_command", use_id: "call_1", input: {}, output: "ok", is_error: false, step_index: 2 } }));
    expect(st.summary(rec).activity).toBeUndefined();
    // a late poll must not resurrect it
    st.observeAgyPending("s1", [{ result_step: 2, tool: "run_command", input: {}, since: 1500 }]);
    expect(rec.in_flight.size).toBe(0);

    st.observeAgyPending("s1", [{ result_step: 5, tool: "ask_question", input: q, since: 1700 }]);
    expect(st.summary(rec).activity).toEqual({ kind: "question", label: "Replace or stack?", since: 1700, state: "running" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" })); // next invocation (same prompt) = previous calls returned
    expect(rec.in_flight.size).toBe(0);
  });
  it("ignores observations for sessions that aren't working", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" }));
    st.ingest(ag({ kind: "stop" }));
    expect(st.observeAgyPending("s1", [{ result_step: 9, tool: "x", input: {}, since: 1 }])).toBe(false);
  });
});

it("agy: a result step written to the transcript ends the entry even without PostToolUse", () => {
  const st = new SessionStore({ hostName: "h" });
  st.ingest({ ...ev({ kind: "user_prompt", prompt: "go" }), harness: "antigravity" });
  st.observeAgyPending("s1", [{ result_step: 2, tool: "run_command", input: {}, since: 1 }]);
  const rec = st.get("s1")!;
  expect(rec.in_flight.size).toBe(1);
  expect(st.observeAgyPending("s1", [], [2])).toBe(true);
  expect(rec.in_flight.size).toBe(0);
  expect(st.observeAgyPending("s1", [{ result_step: 2, tool: "run_command", input: {}, since: 1 }], [])).toBe(false); // never resurrected
  expect(st.observeAgyPending("s1", [], [7])).toBe(false); // unknown step: nothing to end
});

it("agy: a compaction seen in the transcript is recorded once per row, however many calls follow", () => {
  const st = new SessionStore({ hostName: "h" });
  const ag = (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => st.ingest({ ...ev(e), harness: "antigravity" });
  ag({ kind: "user_prompt", prompt: "go" });
  const seen = { step_index: 4, trigger: "manual", summary: "S".repeat(2048), ts: 1234 };
  st.observeAgyCompaction("s1", seen);
  for (let i = 0; i < LIMITS.doneIdsPerSession + 5; i++) ag({ kind: "tool_result", tool: { name: "run_command", input: {}, output: "ok", is_error: false, step_index: 10 + i } });
  st.observeAgyCompaction("s1", seen);
  st.observeAgyCompaction("s1", { step_index: 900, summary: "" });
  st.observeAgyCompaction("nope", seen); // unknown session: ignored
  const steps = st.get("s1")!.runs[0]!.steps.filter((s) => s.tool === "Compact");
  expect(steps.map((s) => s.line)).toEqual(["#1 Compact  [manual] -> summary 2.0 KB", `#${LIMITS.doneIdsPerSession + 7} Compact  [?] -> no summary from harness`]);
  expect(steps[0]).toMatchObject({ ts: 1234, step_index: 4 });
  expect(st.get("nope")).toBeUndefined();
});

describe("antigravity subagent metadata (joined by conversation id)", () => {
  const ag = (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => ({ ...ev(e), harness: "antigravity" as const });
  const invoke = (child: string) =>
    ag({
      kind: "tool_result",
      tool: {
        name: "invoke_subagent",
        input: { Prompt: "read hello.txt", Role: "File Reader", TypeName: "research" },
        output: `Created At: x\nCreated the following subagent:\n{\n  "conversationId":  "${child}",\n  "logAbsoluteUri": "file:///x"\n}`,
        is_error: false,
      },
    });
  const start = (child: string) => ag({ kind: "subagent", subagent: { phase: "start", id: child, model: "gemini-x" } });
  const send = (child: string, Recipient: string, Message: string, is_error = false) =>
    ag({ kind: "tool_result", agent: { id: child }, tool: { name: "send_message", input: { Message, Recipient }, output: "sent", is_error } });

  it.each([["invoke first", true], ["child start first", false]])("%s: name/type set, never replaced by a placeholder", (_, invokeFirst) => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" }));
    const c = "646682b7-cde7-46f9-b536-5e7a9e09e464";
    if (invokeFirst) {
      st.ingest(invoke(c));
      st.ingest(start(c));
    } else {
      st.ingest(start(c));
      st.ingest(invoke(c));
    }
    const t = st.get("s1")!.subagents.get(c)!;
    expect(t).toMatchObject({ type: "research", name: "File Reader", model: "gemini-x" });
    expect(st.get("s1")!.subagents.size).toBe(1);
  });

  it("last_message_to_parent: only successful messages addressed to the root, redacted and clipped; not completion", () => {
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" }));
    const c = "c1";
    st.ingest(start(c));
    st.ingest(send(c, "someone-else", "not for the parent"));
    expect(st.get("s1")!.subagents.get(c)!.last_message_to_parent).toBeUndefined();
    st.ingest(send(c, "s1", "progress 1"));
    st.ingest(send(c, "s1", "failed send", true));
    const t = st.get("s1")!.subagents.get(c)!;
    expect(t.last_message_to_parent).toBe("progress 1");
    expect(t.ended_at).toBeUndefined(); // a message is not completion
    st.ingest(send(c, "s1", "key ghp_" + "a".repeat(36) + " " + "x".repeat(1000)));
    expect(t.last_message_to_parent).not.toContain("ghp_aaaa");
    expect(t.last_message_to_parent!.length).toBeLessThanOrEqual(300);
  });
});

describe("outbound metadata is redacted before it is clipped", () => {
  // A token placed so a clip-before-redact would leave an unrecognisable "ghp_aaaa..." prefix.
  const tok = "ghp_" + "a".repeat(36);
  const straddle = (n: number) => "x".repeat(n) + " " + tok;

  it("subagent name/type/model/last tool/last messages, compaction trigger, step tool name, branch/project", async () => {
    const dir = path.join(cwd, tok); // project = basename(cwd)
    fs.mkdirSync(dir, { recursive: true });
    const e = (x: Partial<HookEvent> & Pick<HookEvent, "kind">): HookEvent => ({ ...ev(x), cwd: dir });
    const ag = (x: Partial<HookEvent> & Pick<HookEvent, "kind">): HookEvent => ({ ...e(x), harness: "antigravity" });
    const st = new SessionStore({ hostName: "h" });
    st.ingest(ag({ kind: "user_prompt", prompt: "go" }));
    const child = "646682b7-cde7-46f9-b536-5e7a9e09e464";
    st.ingest(ag({ kind: "subagent", subagent: { phase: "start", id: child, type: straddle(110), model: straddle(110) } }));
    st.ingest(
      ag({
        kind: "tool_result",
        tool: {
          name: "invoke_subagent",
          input: { Role: straddle(40), TypeName: "ignored-type-already-set" },
          output: `Created the following subagent:\n{ "conversationId": "${child}" }`,
          is_error: false,
        },
      }),
    );
    st.ingest(ag({ kind: "tool_result", agent: { id: child }, tool: { name: straddle(40), input: {}, output: "ok", is_error: false } }));
    st.ingest(ag({ kind: "tool_result", agent: { id: child }, tool: { name: "send_message", input: { Recipient: "s1", Message: straddle(250) }, output: "sent", is_error: false } }));
    st.ingest(ag({ kind: "tool_result", tool: { name: `mcp_${tok}`, input: {}, output: "ok", is_error: false } }));
    st.ingest(ag({ kind: "compact", compact: { phase: "start", trigger: straddle(40) } }));
    st.get("s1")!.branch = `feature/${tok}`;

    // Correlation by the raw conversation id still works: one subagent, enriched in place.
    const rec = st.get("s1")!;
    expect(rec.subagents.size).toBe(1);
    const t = rec.subagents.get(child)!;
    expect(t.steps).toBe(2);
    expect(t.name).toMatch(/^x{40} \[REDACTED/);
    for (const v of [t.name, t.type, t.model, t.last_tool, t.last_message_to_parent, rec.compacting!.trigger]) {
      expect(v).toBeDefined();
      expect(v).not.toContain("ghp_");
    }
    const summaryBefore = JSON.stringify(st.summary(rec));
    expect(summaryBefore).not.toContain("ghp_");

    st.ingest(ag({ kind: "compact", compact: { phase: "done", trigger: straddle(40) } }));
    st.ingest(ag({ kind: "subagent", subagent: { phase: "stop", id: child, last_message: straddle(250) } }));
    expect(t.last_message).not.toContain("ghp_");

    const c = { feedbackFilename: "feedback.md", rgPath: null };
    const view: any = await handleRpc(st, "s1", "get_run_tui_view", {}, c);
    expect(view.ok).toBe(true);
    expect(view.result.subagents).toHaveLength(1);
    const steps = rec.runs[0]!.steps;
    const outs = [JSON.stringify(view), JSON.stringify(st.summary(rec))];
    for (const s of steps) outs.push(JSON.stringify(await handleRpc(st, "s1", "expand_run_step", { run_id: "r1", step_id: s.step_id }, c)));
    for (const o of outs) expect(o).not.toContain("ghp_");
  });
});

describe("run pages", () => {
  const rpc = async (st: SessionStore, name: string, args: Record<string, unknown>): Promise<any> => handleRpc(st, "s1", name, args, { feedbackFilename: "f", rgPath: null });
  const st = new SessionStore({ hostName: "h" });
  st.ingest(ev({ kind: "user_prompt", prompt: "long" }));
  for (let i = 1; i <= 400; i++) st.ingest(tool("Bash", { command: `c${i}` }, `out ${i}`));
  const view = async (run_id?: string) => (await rpc(st, "get_run_tui_view", run_id ? { run_id } : {})).result;
  const ids = (v: any) => v.timeline.flatMap((l: string) => /^#(\d+)/.exec(l)?.[1] ?? []).map(Number);

  it("keeps page boundaries fixed while the run grows; the plain run id slides", async () => {
    const before = await view("r1.1");
    expect(ids(before)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect((await view("r1.2")).timeline[0]).toBe("(steps 201-400 of 400 · pages: r1.1 to r1.2)");
    st.ingest(tool("Bash", { command: "c401" }));
    expect(ids(await view("r1.1"))).toEqual(ids(before));
    expect(ids(await view("r1.3"))).toEqual([401]);
    const tail = ids(await view());
    expect([tail.length, tail[0], tail[199]]).toEqual([200, 202, 401]);
  });

  it("keeps the final response and live state off earlier pages", async () => {
    st.ingest(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "run", input: { command: "sleep 9" }, is_error: false } }));
    const early = await view("r1.1");
    expect(early).toMatchObject({ run_id: "r1", page: "r1.1", prompt: "long", run_end: expect.stringContaining("r1.3 (or r1)") });
    for (const k of ["final_response", "in_flight", "last_event_at", "compacting", "subagents"]) expect(early).not.toHaveProperty(k);
    for (const ref of ["r1", "r1.3"]) expect(await view(ref)).toMatchObject({ final_response: null, in_flight: [{ state: "running" }] });
  });

  it("answers wrong pages and steps with the right place to look", async () => {
    const err = async (name: string, args: Record<string, unknown>) => (await rpc(st, name, args)).error;
    expect(await err("get_run_tui_view", { run_id: "r1.4" })).toMatchObject({ code: "NOT_FOUND", message: "r1.4 not found: r1 has 401 steps (r1.1 to r1.3)" });
    expect(await err("expand_run_step", { run_id: "r1.2", step_id: 401 })).toMatchObject({ code: "NOT_FOUND", message: "step 401 is on r1.3, not on r1.2" });
    expect(await err("get_run_tui_view", { run_id: "r9" })).toMatchObject({ message: "run r9 not found (kept: r1)" });
    expect((await rpc(st, "expand_run_step", { run_id: "r1", step_id: 7 })).result.output).toBe("out 7");
    expect((await rpc(st, "expand_run_step", { run_id: "r1.1", step_id: 7 })).result.output).toBe("out 7");
  });

  it("adds nothing for a short run", async () => {
    const s = new SessionStore({ hostName: "h" });
    s.ingest(ev({ kind: "user_prompt", prompt: "p" }));
    s.ingest(tool("Bash", { command: "ls" }));
    const r = (await rpc(s, "get_run_tui_view", {})).result;
    expect(r.timeline).toHaveLength(1);
    expect(r).not.toHaveProperty("page");
    expect((await rpc(s, "get_run_tui_view", { run_id: "r1.1" })).result.timeline).toEqual(r.timeline);
  });
});

describe("storage limits", () => {
  const rpc = async (st: SessionStore, id: string, name: string, args: Record<string, unknown>): Promise<any> => handleRpc(st, id, name, args, { feedbackFilename: "f", rgPath: null });
  const big = "x".repeat(5000);
  const bash = (i: number, output: unknown = big, e: Partial<HookEvent> = {}) => ev({ kind: "tool_result", ...e, tool: { name: "Bash", use_id: `t${i}`, input: { command: `c${i}` }, output, is_error: false } });
  const store = (sessionBytes: number, totalBytes = 1e9) => new SessionStore({ hostName: "h", limits: { sessionBytes, totalBytes } });

  it("leave room for a full newest page of maximum-size steps", () => {
    expect(LIMITS.sessionBytes).toBeGreaterThan(200 * (2 * LIMITS.fieldBytes + LIMITS.narrationBytes));
  });

  it("drop large inputs/outputs from the oldest pages first, keeping lines, narration and small fields", async () => {
    const st = store(2_500_000);
    st.ingest(ev({ kind: "user_prompt", prompt: "p" }));
    st.setNarration("s1", "t1", "why I do this");
    st.ingest(bash(1));
    st.ingest(bash(2, "small"));
    for (let i = 3; i <= 600; i++) st.ingest(bash(i));
    const rec = st.get("s1")!;
    const run = rec.runs[0]!;
    expect(rec.bytes).toBeLessThanOrEqual(2_500_000);
    expect(run).toMatchObject({ dropped_steps: 0, last_step: 600 });
    expect(run.steps[0]).toMatchObject({ input: { command: "c1" }, output: "[4.9 KB output dropped: storage limit reached]", details_dropped: true, line: '#1 Bash  "c1" -> OK', narration: { text: "why I do this" } });
    expect(run.steps[1]).toMatchObject({ output: "small" });
    expect(run.steps[1]!.details_dropped).toBeUndefined();
    expect(run.steps.slice(400).every((s) => s.output === big)).toBe(true);

    const v = (await rpc(st, "s1", "get_run_tui_view", { run_id: "r1.1" })).result;
    expect(v.timeline[0]).toContain("large inputs/outputs of 199 steps here dropped to stay within the storage limit");
    expect((await rpc(st, "s1", "expand_run_step", { run_id: "r1", step_id: 1 })).result).toMatchObject({ details_dropped: true, narration: "why I do this" });
    // Late enrichment must neither bring details back nor refold the line from a missing input.
    st.setStepOutput("s1", "r1", 1, big);
    st.setStepExit("s1", "r1", 1, 2, true);
    expect(run.steps[0]).toMatchObject({ output: expect.stringContaining("dropped"), line: '#1 Bash  "c1" -> OK', exit_code: 2, is_error: true });
  });

  it("then drop whole oldest runs, then the oldest pages of the only run, never its newest page", async () => {
    const st = store(150_000);
    for (const p of ["a", "b"]) {
      st.ingest(ev({ kind: "user_prompt", prompt: p }));
      for (let i = 1; i <= 100; i++) st.ingest(bash(i, "ok"));
      st.ingest(ev({ kind: "stop" }));
    }
    st.ingest(ev({ kind: "user_prompt", prompt: "c" }));
    // Narration alone can fill a session: it goes with its page.
    for (let i = 1; i <= 450; i++) {
      st.setNarration("s1", `n${i}`, "because ".repeat(60));
      st.ingest(ev({ kind: "tool_result", tool: { name: "Bash", use_id: `n${i}`, input: { command: `c${i}` }, output: "ok", is_error: false } }));
    }
    const rec = st.get("s1")!;
    expect(rec.runs.map((r) => r.run_id)).toEqual(["r3"]);
    expect(rec.runs[0]!).toMatchObject({ prompt: "c", dropped_steps: 400, last_step: 450 });
    expect(rec.runs[0]!.steps.map((s) => s.step_id)).toEqual(Array.from({ length: 50 }, (_, i) => 401 + i));
    expect(rec.bytes).toBeLessThanOrEqual(150_000);

    expect((await rpc(st, "s1", "get_run_tui_view", {})).result.timeline[0]).toBe("(steps 401-450 of 450 · pages: r3.3 · steps 1-400 dropped to stay within the storage limit)");
    expect((await rpc(st, "s1", "get_run_tui_view", { run_id: "r3.1" })).error.message).toBe("r3.1 (steps 1-200) was dropped to stay within the storage limit; r3 still has steps 401-450");
    expect((await rpc(st, "s1", "expand_run_step", { run_id: "r3", step_id: 5 })).error.message).toContain("step 5 of r3 was dropped");

    const one = store(10_000); // far below one page: the newest page still stays whole
    one.ingest(ev({ kind: "user_prompt", prompt: "c" }));
    for (let i = 1; i <= 150; i++) one.ingest(bash(i));
    expect(one.get("s1")!.runs[0]!.steps.map((s) => s.output)).toEqual(Array(150).fill(big));
  });

  it("trim the least recently active sessions first when all sessions together are over", () => {
    const changes: string[] = [];
    const st = new SessionStore({ hostName: "h", limits: { sessionBytes: 1e9, totalBytes: 5_000_000 }, onDirty: (id, parts) => parts.some((p) => p === "r1.1") && changes.push(id) });
    const fill = (id: string, ts: number) => {
      st.ingest(ev({ session_id: id, ts, kind: "user_prompt", prompt: "p" }));
      for (let i = 1; i <= 300; i++) st.ingest(bash(i, big, { session_id: id, ts }));
    };
    fill("newer", 2000);
    fill("older", 1000);
    fill("active", 3000);
    changes.length = 0;
    for (let i = 301; i <= 400; i++) st.ingest(bash(i, big, { session_id: "active", ts: 3000 }));
    const dropped = (id: string) => st.get(id)!.runs[0]!.steps.filter((s) => s.details_dropped).length;
    expect([dropped("older"), dropped("newer"), dropped("active")]).toEqual([200, 0, 0]);
    expect(changes).toContain("older"); // trimmed sessions are written to disk too
    expect(st.all().reduce((n, r) => n + r.bytes, 0)).toBeLessThanOrEqual(5_000_000);
  });

  it("keep the running byte count equal to a fresh count through every kind of change", () => {
    const st = store(400_000);
    const check = () => expect(st.get("s1")!.bytes).toBe(recordBytes(st.get("s1")!.runs));
    for (let r = 1; r <= 4; r++) {
      st.ingest(ev({ kind: "tool_result", tool: { name: "Bash", use_id: `p${r}`, input: {}, output: "before any prompt", is_error: false } }));
      check();
      st.ingest(ev({ kind: "user_prompt", prompt: `prompt ${r}` }));
      for (let i = 1; i <= 230; i++) st.ingest(bash(r * 1000 + i, "y".repeat(i * 10)));
      st.setNarration("s1", `t${r * 1000 + 230}`, "late");
      st.setStepOutput("s1", `r${st.get("s1")!.run_seq}`, 230, "late output");
      st.setStepExit("s1", `r${st.get("s1")!.run_seq}`, 230, 1, true);
      check();
      st.ingest(ev({ kind: "compact", compact: { phase: "done", trigger: "auto", summary: "s".repeat(2000) } }));
      st.ingest(ev({ kind: "stop" }));
      st.setFinalResponse("s1", `r${st.get("s1")!.run_seq}`, "late final");
      check();
    }
    expect(st.get("s1")!.runs.length).toBeLessThan(5); // limits were at work
  });
});
