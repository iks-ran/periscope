import { describe, expect, it } from "vitest";
import { DaemonToHubMessage, HookEvent, HubToDaemonMessage, MAX_FRAME_BYTES, parseFrame } from "../src/protocol.ts";

const session = {
  session_id: "s1", project: "app", branch: "main", harness: "claude-code", status: "idle",
  pairing_token: "host-app-7k3m", last_prompt_preview: "", run_count: 0, last_activity_at: 1,
};

describe("parseFrame", () => {
  it("accepts valid daemon frames", () => {
    expect(parseFrame(DaemonToHubMessage, JSON.stringify({ type: "host_sync", host_name: "mac", sessions: [session] }))?.type).toBe("host_sync");
    expect(parseFrame(DaemonToHubMessage, JSON.stringify({ type: "rpc_response", req_id: "r1", ok: true, result: { a: 1 } }))?.type).toBe("rpc_response");
  });

  it("rejects bad JSON, unknown types, wrong shapes and unknown harnesses", () => {
    expect(parseFrame(DaemonToHubMessage, "{nope")).toBeNull();
    expect(parseFrame(DaemonToHubMessage, JSON.stringify({ type: "rpc_request", req_id: "r", session_id: "s", tool: "t", args: {} }))).toBeNull();
    expect(parseFrame(DaemonToHubMessage, JSON.stringify({ type: "session_upsert", session: { ...session, harness: "vim" } }))).toBeNull();
    expect(parseFrame(HubToDaemonMessage, JSON.stringify({ type: "rpc_request", req_id: "r", session_id: "", tool: "t", args: {} }))).toBeNull();
  });

  it("rejects oversize frames before parsing", () => {
    expect(parseFrame(DaemonToHubMessage, " ".repeat(MAX_FRAME_BYTES + 1))).toBeNull();
  });
});

describe("HookEvent", () => {
  it("defaults tool.is_error to false", () => {
    const e = HookEvent.parse({ harness: "codex", kind: "tool_result", session_id: "s", cwd: "/p", ts: 1, tool: { name: "Bash", input: { command: "ls" } } });
    expect(e.tool?.is_error).toBe(false);
  });
});
