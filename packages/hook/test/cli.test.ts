/**
 * Phase-2 acceptance: drive the real `periscope hook` CLI as a subprocess.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningDaemon, startDaemon } from "@periscope/daemon";
import { handleRpc } from "@periscope/daemon/tools";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../cli/src/periscope.ts");

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function runHook(args: string[], stdin: string, env: Record<string, string>): Promise<Result> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "hook", ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr, ms: performance.now() - t0 }));
    p.stdin.end(stdin);
  });
}

let home: string;
let project: string;
beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-hook-")));
  project = path.join(home, "proj");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "a.ts"), "export {}\n");
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe("hook CLI with the daemon down", () => {
  it("exits 0 silently and fast when the port is closed", async () => {
    const ph = path.join(home, "ph-down");
    fs.mkdirSync(ph);
    fs.writeFileSync(path.join(ph, "ingest-token"), "x".repeat(40));
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r())); // now refused
    // warm the module cache once (first run compiles); then measure
    await runHook(["claude-code", "Stop"], "{}", { PERISCOPE_HOME: ph, DAEMON_PORT: String(port) });
    const r = await runHook(["claude-code", "Stop"], JSON.stringify({ session_id: "s", cwd: project }), { PERISCOPE_HOME: ph, DAEMON_PORT: String(port) });
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(r.ms).toBeLessThan(350);
  });

  it("gives up on a daemon that accepts but never answers, still exiting 0", async () => {
    const ph = path.join(home, "ph-hang");
    fs.mkdirSync(ph);
    fs.writeFileSync(path.join(ph, "ingest-token"), "x".repeat(40));
    const sockets: net.Socket[] = [];
    const srv = net.createServer((s) => sockets.push(s)); // blackhole
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    const r = await runHook(["claude-code", "Stop"], JSON.stringify({ session_id: "s", cwd: project }), { PERISCOPE_HOME: ph, DAEMON_PORT: String(port) });
    sockets.forEach((s) => s.destroy());
    srv.close();
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(r.ms).toBeLessThan(1000);
  });

  it("sends a placeholder instead of image data, but leaves printed base64 alone", async () => {
    const ph = path.join(home, "ph-image");
    fs.mkdirSync(ph);
    fs.writeFileSync(path.join(ph, "ingest-token"), "x".repeat(40));
    const bodies: string[] = [];
    const srv = http.createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        bodies.push(b);
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const env = { PERISCOPE_HOME: ph, DAEMON_PORT: String((srv.address() as net.AddressInfo).port), BRIDGE_HOOK_TIMEOUT_MS: "5000" };
    const b64 = "iVBORw0KGgo".repeat(60_000); // 660k chars: over the per-field cap
    const post = (tool_name: string, tool_response: unknown) =>
      runHook(["codex", "PostToolUse"], JSON.stringify({ session_id: "s", cwd: project, tool_name, tool_input: { path: "shot.png" }, tool_response }), env);
    const r = await post("view_image", [{ type: "input_image", image_url: `data:application/octet-stream;base64,${b64}` }]);
    await post("shell", b64.slice(0, 5000));
    srv.close();
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(bodies[0]!.length).toBeLessThan(1000);
    expect(JSON.parse(bodies[0]!).tool).toMatchObject({ input: { path: "shot.png" }, output: [{ type: "text", text: "[image omitted: application/octet-stream, ~645 KB base64]" }] });
    expect(JSON.parse(bodies[1]!).tool.output).toBe(b64.slice(0, 5000));
  });

  it("exits 0 on garbage stdin, unknown harness and missing args", async () => {
    for (const args of [["claude-code", "Stop"], ["nope", "Stop"], []]) {
      const r = await runHook(args, "not json", { PERISCOPE_HOME: path.join(home, "none") });
      expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    }
  });

  it("prints agy's required JSON even when the daemon is down", async () => {
    const r = await runHook(["antigravity", "Stop"], "{}", { PERISCOPE_HOME: path.join(home, "none") });
    expect(r).toMatchObject({ code: 0, stdout: '{"decision":"stop"}' });
  });
});

describe("hook CLI -> daemon pipeline (Claude Code event sequence)", () => {
  let d: RunningDaemon;
  let env: Record<string, string>;
  beforeAll(async () => {
    const ph = path.join(home, "ph-live");
    d = await startDaemon({ HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: "0", PERISCOPE_HOME: ph, HOST_NAME: "testhost" }, () => {});
    env = { PERISCOPE_HOME: ph, DAEMON_PORT: String(d.port) };
  });
  afterAll(() => d.close());

  it("SessionStart -> UserPromptSubmit -> PostToolUse -> Stop produces a run", async () => {
    const base = { session_id: "cc-1", cwd: project, transcript_path: "/nonexistent.jsonl" };
    const events: Array<[string, object]> = [
      ["SessionStart", { source: "startup" }],
      ["UserPromptSubmit", { prompt: "make the test pass" }],
      ["PostToolUse", { tool_name: "Read", tool_input: { file_path: path.join(project, "a.ts") }, tool_response: { type: "text" } }],
      ["PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 1\nexpected 401" }],
      ["Stop", { last_assistant_message: "Fixed it." }],
    ];
    for (const [event, extra] of events) {
      const r = await runHook(["claude-code", event], JSON.stringify({ ...base, hook_event_name: event, ...extra }), env);
      expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    }
    const ctx = { feedbackFilename: "feedback.md", rgPath: null };
    const view = await handleRpc(d.store, "cc-1", "get_run_tui_view", {}, ctx);
    expect(view).toMatchObject({
      ok: true,
      result: { prompt: "make the test pass", final_response: "Fixed it.", timeline: ["#1 Read  a.ts -> OK", '#2 Bash  "npm test" -> EXIT 1 (expected 401)'] },
    });
    const step = await handleRpc(d.store, "cc-1", "expand_run_step", { run_id: "r1", step_id: 2 }, ctx);
    expect(step).toMatchObject({ ok: true, result: { output: "Exit code 1\nexpected 401", is_error: true } });
    expect(await handleRpc(d.store, "cc-1", "write_feedback", { content: "# Review\nLGTM" }, ctx)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(project, "feedback.md"), "utf8")).toBe("# Review\nLGTM");
  });

  it("rejects ingest without the local token", async () => {
    const res = await fetch(`http://127.0.0.1:${d.port}/ingest`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });
});
