import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { type HookEvent, INGEST_TOKEN_HEADER } from "@periscope/shared/protocol";
import { type RunningDaemon, startDaemon } from "../src/index.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-enrich-")));
const cwd = path.join(tmp, "proj");
const root = path.join(tmp, "transcripts");
fs.mkdirSync(cwd);
fs.mkdirSync(root);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("transcript enrichment through /ingest (agy)", () => {
  let d: RunningDaemon | undefined;
  afterEach(async () => {
    await d?.close();
    d = undefined;
  });

  async function start(name: string) {
    const home = path.join(tmp, name);
    const transcript_path = path.join(root, `${name}.jsonl`);
    const row = (r: object) => fs.appendFileSync(transcript_path, JSON.stringify(r) + "\n");
    const boot = async () => (d = await startDaemon({ HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: "0", PERISCOPE_HOME: home, HOST_NAME: "t", PERISCOPE_EXTRA_TRANSCRIPT_ROOT: root }, () => {}));
    await boot();
    const token = fs.readFileSync(path.join(home, "ingest-token"), "utf8").trim();
    const post = async (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => {
      const body = JSON.stringify({ harness: "antigravity", session_id: "g1", cwd, ts: Date.now(), transcript_path, ...e });
      const r = await fetch(`http://127.0.0.1:${d!.port}/ingest`, { method: "POST", headers: { "content-type": "application/json", [INGEST_TOKEN_HEADER]: token }, body });
      expect(r.status).toBe(202);
    };
    return { row, post, boot };
  }

  it("a failed command the hook reports as successful gets its exit code and the text beside the call", async () => {
    const { row, post } = await start("exec");
    row({ step_index: 0, type: "USER_INPUT", content: "go" });
    row({ step_index: 1, type: "PLANNER_RESPONSE", content: "Running the tests.", tool_calls: [{ name: "run_command", args: { CommandLine: "go test" } }] });
    const output = "Command exited with code 2.\n\nCommand output:\nmain.go:3: undefined: x\n";
    await post({ kind: "user_prompt", prompt: "go" });
    await post({ kind: "tool_result", tool: { name: "run_command", input: { CommandLine: "go test" }, output, is_error: false, step_index: 2 } });
    const step = () => d!.store.get("g1")!.runs[0]!.steps[0]!;
    expect(step()).toMatchObject({ is_error: false }); // the hook can beat the transcript: nothing guessed from the text
    row({ step_index: 2, type: "GENERIC", status: "DONE", exit_code: 2, content: output });
    await vi.waitFor(() => expect(step()).toMatchObject({ exit_code: 2, is_error: true }), { timeout: 4000, interval: 20 });
    expect(step().line).toBe('#1 run_command  "go test" -> EXIT 2 (main.go:3: undefined: x)');
    await vi.waitFor(() => expect(step().narration?.text).toBe("Running the tests."), { timeout: 4000, interval: 20 });
  });

  it("/compact becomes one Compact step (redacted summary), without the previous turn's answer, also after a restart", async () => {
    const { row, post, boot } = await start("compact");
    row({ step_index: 0, type: "USER_INPUT", content: "go" });
    row({ step_index: 1, type: "PLANNER_RESPONSE", content: "first answer" });
    await post({ kind: "user_prompt", prompt: "go" });
    await post({ kind: "stop" });
    const run = (i: number) => d!.store.get("g1")!.runs[i]!;
    await vi.waitFor(() => expect(run(0).final_response).toBe("first answer"), { timeout: 4000, interval: 20 });
    row({ step_index: 2, type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" });
    await post({ kind: "user_prompt", prompt: "/compact" });
    await post({ kind: "stop" });
    const secret = ["ghp", "_", "a".repeat(36)].join("");
    row({ step_index: 3, type: "CHECKPOINT", content: `Summary with ${secret}` }); // written after Stop
    await vi.waitFor(() => expect(run(1).steps).toHaveLength(1), { timeout: 4000, interval: 20 });
    expect(run(1).steps[0]!.line).toMatch(/^#1 Compact  \[manual\] -> summary /);
    expect(run(1).steps[0]!.output).toMatch(/^Summary with /);
    expect(run(1).steps[0]!.output).not.toContain(secret);
    expect(run(1).final_response).toBeUndefined();
    await d!.close();
    await boot();
    await post({ kind: "stop" }); // looks at the same turn again
    await new Promise((r) => setTimeout(r, 300));
    expect(run(1).steps).toHaveLength(1);
  });

  it("a compaction in the middle of a turn is reported while the turn still runs", async () => {
    const { row, post } = await start("mid");
    row({ step_index: 0, type: "USER_INPUT", content: "long task" });
    await post({ kind: "user_prompt", prompt: "long task" });
    row({ step_index: 1, type: "CHECKPOINT", content: "S" });
    const rec = () => d!.store.get("g1")!;
    await vi.waitFor(() => expect(rec().runs[0]!.steps.map((s) => s.line)).toEqual(["#1 Compact  [?] -> summary 0.0 KB"]), { timeout: 4000, interval: 20 });
    expect(rec().status).toBe("working");
  });
});
