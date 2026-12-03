import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { SessionSummary } from "@periscope/shared/protocol";
import { Registry, type RegistryOptions, RpcFailure } from "../src/registry.ts";

const summary = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  session_id: id, project: "p", branch: "main", harness: "claude-code", status: "idle", pairing_token: `tok-${id}`,
  last_prompt_preview: "", run_count: 0, last_activity_at: 1, ...extra,
});

let srv: http.Server;
let url: string;
let reg: Registry;
const peers: WebSocket[] = [];

async function setup(o: RegistryOptions = {}) {
  reg = new Registry(o);
  srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  wss.on("connection", (ws) => reg.attach(ws));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  url = `ws://127.0.0.1:${(srv.address() as { port: number }).port}`;
}

/** A fake daemon; `respond` decides how to answer rpc_requests (undefined = never). */
async function daemon(host: string, sessions: SessionSummary[], respond?: (m: any) => object | undefined): Promise<WebSocket> {
  const ws = new WebSocket(url);
  peers.push(ws);
  await new Promise((r) => ws.once("open", r));
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === "rpc_request" && respond) {
      const r = respond(m);
      if (r) ws.send(JSON.stringify({ type: "rpc_response", req_id: m.req_id, ...r }));
    }
  });
  ws.send(JSON.stringify({ type: "host_sync", host_name: host, sessions }));
  await until(() => reg.isOnline(host));
  return ws;
}

async function until(cond: () => boolean, ms = 2000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RpcFailure ? e.code : String(e);
  }
};

beforeEach(() => setup());
afterEach(async () => {
  peers.splice(0).forEach((p) => p.terminate());
  reg.closeAll();
  await new Promise((r) => srv.close(r));
});

describe("Registry", () => {
  it("routes RPCs and lists sessions with keys", async () => {
    await daemon("alpha", [summary("s1")], (m) => ({ ok: true, result: { echo: m.tool, args: m.args } }));
    expect(await reg.call("alpha:s1", "read_file", { path: "a" })).toEqual({ echo: "read_file", args: { path: "a" } });
    expect(reg.listSessions().map((s) => s.session_key)).toEqual(["alpha:s1"]);
    expect(reg.resolve("tok-s1")?.session_key).toBe("alpha:s1");
    expect(reg.resolve("alpha:s1")?.session_id).toBe("s1");
  });

  it("propagates daemon errors with their code", async () => {
    await daemon("alpha", [summary("s1")], () => ({ ok: false, error: { code: "PATH_BLOCKED", message: "no" } }));
    expect(await codeOf(reg.call("alpha:s1", "read_file", {}))).toBe("PATH_BLOCKED");
  });

  it("fails fast (<10 ms) with HOST_OFFLINE once a host disconnects", async () => {
    const ws = await daemon("alpha", [summary("s1")], () => ({ ok: true, result: 1 }));
    ws.terminate();
    await until(() => !reg.isOnline("alpha"));
    const t0 = performance.now();
    const code = await codeOf(reg.call("alpha:s1", "read_file", {}));
    expect(code).toBe("HOST_OFFLINE");
    expect(performance.now() - t0).toBeLessThan(10);
    expect(reg.listSessions()[0]).toMatchObject({ host_online: false }); // still listed, marked offline
  });

  it("rejects in-flight RPCs with HOST_DISCONNECTED when the socket drops", async () => {
    const ws = await daemon("alpha", [summary("s1")]); // never answers
    const p = codeOf(reg.call("alpha:s1", "search_code", {}));
    await new Promise((r) => setTimeout(r, 20));
    ws.terminate();
    expect(await p).toBe("HOST_DISCONNECTED");
  });

  it("times out silent RPCs", async () => {
    reg.closeAll();
    await new Promise((r) => srv.close(r));
    await setup({ rpcTimeoutMs: 50 });
    await daemon("alpha", [summary("s1")]);
    expect(await codeOf(reg.call("alpha:s1", "x", {}))).toBe("RPC_TIMEOUT");
  });

  it("sweeps hosts that stop sending (heartbeat timeout)", async () => {
    let now = 1000;
    reg.closeAll();
    await new Promise((r) => srv.close(r));
    await setup({ offlineAfterMs: 35_000, now: () => now });
    await daemon("alpha", [summary("s1")]);
    now += 36_000;
    reg.sweep();
    expect(reg.isOnline("alpha")).toBe(false);
  });

  it("a reconnecting host replaces the old socket and restores sessions from host_sync", async () => {
    const old = await daemon("alpha", [summary("s1")]);
    const pending = codeOf(reg.call("alpha:s1", "x", {}));
    await daemon("alpha", [summary("s2")], () => ({ ok: true, result: "new" }));
    expect(await pending).toBe("HOST_DISCONNECTED");
    await until(() => old.readyState === WebSocket.CLOSED);
    expect(reg.listSessions().map((s) => s.session_key)).toEqual(["alpha:s2"]);
    expect(await reg.call("alpha:s2", "x", {})).toBe("new");
    expect(await codeOf(reg.call("alpha:s1", "x", {}))).toBe("SESSION_NOT_FOUND");
  });

  it("applies upserts/removes and hides ended sessions by default", async () => {
    const ws = await daemon("alpha", [summary("s1")]);
    ws.send(JSON.stringify({ type: "session_upsert", session: summary("s2", { status: "ended" }) }));
    ws.send(JSON.stringify({ type: "session_remove", session_id: "s1" }));
    await until(() => reg.listSessions(true).length === 1 && reg.listSessions(true)[0]!.session_id === "s2");
    expect(reg.listSessions()).toEqual([]);
  });

  it("ignores malformed frames and requires host_sync first", async () => {
    const ws = new WebSocket(url);
    peers.push(ws);
    await new Promise((r) => ws.once("open", r));
    ws.send("garbage");
    ws.send(JSON.stringify({ type: "ping", ts: 1 }));
    const closed = new Promise<number>((r) => ws.once("close", (c) => r(c)));
    expect(await closed).toBe(4001);
  });

  it("rejects host names containing ':' and unknown hosts", async () => {
    expect(await codeOf(reg.call("nohost:s", "x", {}))).toBe("SESSION_NOT_FOUND");
    expect(await codeOf(reg.call("bad", "x", {}))).toBe("INVALID_ARGS");
  });
});
