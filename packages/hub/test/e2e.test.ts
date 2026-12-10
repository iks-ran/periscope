/**
 * Phase-3 E2E: hub + 2 daemons (real daemon code) + 2 MCP client sessions (real SDK client,
 * real JWTs from a mock issuer). Verifies session isolation, HOST_OFFLINE fast-fail after a
 * disconnect, and automatic recovery when the daemon reconnects.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningDaemon, startDaemon } from "@periscope/daemon";
import { type RunningHub, startHub } from "../src/index.ts";
import { type MockIdp, startMockIdp } from "./mock-idp.ts";

const PUBLIC = "https://hub.example.ts.net/mcp";
let idp: MockIdp;
let hub: RunningHub;
let tmp: string;
const daemons: Record<string, RunningDaemon> = {};
const clients: Client[] = [];

async function until(cond: () => boolean, ms = 5000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function mcpClient(): Promise<Client> {
  const token = await idp.mint({ sub: "me" }, { aud: PUBLIC });
  const c = new Client({ name: "e2e", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${hub.northPort}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}

async function tool(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json?: any }> {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = r.content[0]?.text ?? "";
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: !!r.isError, text, json };
}

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-e2e-")));
  idp = await startMockIdp();
  hub = await startHub(
    { SOUTHBOUND_HOST: "127.0.0.1", SOUTHBOUND_PORT: "0", NORTHBOUND_PORT: "0", PUBLIC_MCP_URL: PUBLIC, OAUTH_ISSUER: idp.issuer, ALLOWED_USER_SUB: "me" },
    { log: () => {} },
  );
  for (const host of ["alpha", "beta"]) {
    const project = path.join(tmp, `${host}-app`);
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "README.md"), `# ${host}\n`);
    const d = await startDaemon(
      { HUB_WS_URL: `ws://127.0.0.1:${hub.southPort}/ws/agent`, DAEMON_PORT: "0", PERISCOPE_HOME: path.join(tmp, `${host}-home`), HOST_NAME: host },
      () => {},
    );
    daemons[host] = d;
    d.store.ingest({ harness: "claude-code", kind: "user_prompt", session_id: `${host}-s`, cwd: project, ts: Date.now(), prompt: `task on ${host}` });
    d.store.ingest({ harness: "claude-code", kind: "tool_result", session_id: `${host}-s`, cwd: project, ts: Date.now(), tool: { name: "Read", input: { file_path: path.join(project, "README.md") }, output: "ok", is_error: false } });
    d.store.ingest({ harness: "claude-code", kind: "stop", session_id: `${host}-s`, cwd: project, ts: Date.now(), final_response: `done on ${host}` });
  }
  await until(() => hub.registry.listSessions().length === 2);
});

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const d of Object.values(daemons)) await d.close();
  await hub.close();
  await idp.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("E2E", () => {
  it("exposes exactly the 10 tools", async () => {
    const c = await mcpClient();
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["connect_session", "expand_run_step", "get_git_state", "get_host_info", "get_run_tui_view", "list_files", "list_sessions", "read_file", "search_code", "write_feedback"]);
  });


  it("isolates concurrent MCP sessions bound to different coding sessions", async () => {
    const a = await mcpClient();
    const b = await mcpClient();
    const list = await tool(a, "list_sessions");
    expect(list.json.sessions.map((s: any) => s.session_key).sort()).toEqual(["alpha:alpha-s", "beta:beta-s"]);
    const betaToken = list.json.sessions.find((s: any) => s.host_name === "beta").pairing_token;

    expect((await tool(a, "get_run_tui_view")).text).toMatch(/^NOT_BOUND/);
    const ca = await tool(a, "connect_session", { token_or_key: "alpha:alpha-s" });
    expect(ca.json.latest_run).toMatchObject({ prompt: "task on alpha", final_response: "done on alpha", timeline: ["#1 Read  README.md -> OK"] });
    await tool(b, "connect_session", { token_or_key: betaToken });

    expect((await tool(a, "get_run_tui_view")).json.prompt).toBe("task on alpha");
    expect((await tool(b, "get_run_tui_view")).json.prompt).toBe("task on beta");
    expect((await tool(a, "read_file", { path: "README.md" })).json.file_content).toBe("# alpha\n");
    expect((await tool(b, "read_file", { path: "README.md" })).json.file_content).toBe("# beta\n");

    // explicit session_key override doesn't change the binding
    expect((await tool(a, "read_file", { path: "README.md", session_key: "beta:beta-s" })).json.file_content).toBe("# beta\n");
    expect((await tool(a, "read_file", { path: "README.md" })).json.file_content).toBe("# alpha\n");

    await tool(b, "write_feedback", { content: "beta review" });
    expect(fs.readFileSync(path.join(tmp, "beta-app", "feedback.md"), "utf8")).toBe("beta review");
    expect(fs.existsSync(path.join(tmp, "alpha-app", "feedback.md"))).toBe(false);

    const blocked = await tool(a, "read_file", { path: "../beta-app/README.md" });
    expect(blocked).toMatchObject({ isError: true });
    expect(blocked.text).toMatch(/^PATH_OUTSIDE_SANDBOX/);
  });

  it("fails fast with HOST_OFFLINE after a disconnect and recovers on reconnect", async () => {
    const c = await mcpClient();
    await tool(c, "connect_session", { token_or_key: "alpha:alpha-s" });
    daemons.alpha!.hub.stop();
    await until(() => !hub.registry.isOnline("alpha"));

    const t0 = performance.now();
    const r = await tool(c, "list_files");
    const ms = performance.now() - t0;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^HOST_OFFLINE/);
    expect(ms).toBeLessThan(50);
    // the other host is unaffected
    expect((await tool(c, "read_file", { path: "README.md", session_key: "beta:beta-s" })).json.file_content).toBe("# beta\n");

    daemons.alpha!.hub.start();
    await until(() => hub.registry.isOnline("alpha"));
    expect((await tool(c, "read_file", { path: "README.md" })).json.file_content).toBe("# alpha\n");
  });

  it("daemons resync automatically after a hub restart", async () => {
    const southPort = hub.southPort;
    const northPort = hub.northPort;
    await hub.close();
    hub = await startHub(
      { SOUTHBOUND_HOST: "127.0.0.1", SOUTHBOUND_PORT: String(southPort), NORTHBOUND_PORT: String(northPort), PUBLIC_MCP_URL: PUBLIC, OAUTH_ISSUER: idp.issuer, ALLOWED_USER_SUB: "me" },
      { log: () => {} },
    );
    await until(() => hub.registry.listSessions().length === 2, 8000); // backoff starts at 1 s
    const c = await mcpClient();
    await tool(c, "connect_session", { token_or_key: "beta:beta-s" });
    expect((await tool(c, "get_run_tui_view")).json.final_response).toBe("done on beta");
  }, 15_000);
  it("serves a POST with an unknown (stale) Mcp-Session-Id statelessly for the authenticated user", async () => {
    const token = await idp.mint({ sub: "me" }, { aud: PUBLIC });
    const key = hub.registry.listSessions()[0]!.session_key;
    const post = (auth: string | null, body: unknown, sid = "0694c05b-dead-beef-0000-000000000000") =>
      fetch(`http://127.0.0.1:${hub.northPort}/mcp`, {
        method: "POST",
        headers: {
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sid,
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify(body),
      });
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { session_key: key, path: "README.md" } } };
    const r = await post(token, call);
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(/# (alpha|beta)/);
    // still authenticated: no token -> 401, never served
    expect((await post(null, call)).status).toBe(401);
    // DELETE of an unknown session is a no-op success
    const d = await fetch(`http://127.0.0.1:${hub.northPort}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "mcp-session-id": "nope" } });
    expect(d.status).toBe(200);
  });

  it("does not let another user's token use a live MCP session", async () => {
    const c = await mcpClient();
    const sid = (c as any)._transport?.sessionId as string;
    expect(sid).toBeTruthy();
    const other = await idp.mint({ sub: "intruder" }, { aud: PUBLIC });
    // non-allowlisted subject is rejected at the auth gate already
    const r = await fetch(`http://127.0.0.1:${hub.northPort}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${other}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status).toBe(403);
  });

  it("carries a session's live activity (pending question) through the hub to list_sessions", async () => {
    const d = daemons.alpha!;
    const cwd = d.store.get("alpha-s")!.cwd;
    d.store.ingest({ harness: "claude-code", kind: "user_prompt", session_id: "alpha-s", cwd, ts: Date.now(), prompt: "next" });
    d.store.ingest({
      harness: "claude-code",
      kind: "tool_start",
      session_id: "alpha-s",
      cwd,
      ts: Date.now(),
      tool: { name: "AskUserQuestion", use_id: "q1", input: { questions: [{ question: "Ship it?", header: "Ship", options: [{ label: "Yes", description: "" }] }] }, is_error: false },
    });
    await until(() => hub.registry.listSessions().some((s) => s.activity?.kind === "question"));
    const c = await mcpClient();
    const list = await tool(c, "list_sessions");
    expect(list.json.sessions.find((s: any) => s.session_id === "alpha-s").activity).toMatchObject({ kind: "question", label: "Ship it?", state: "running" });
    const v = await tool(c, "get_run_tui_view", { session_key: "alpha:alpha-s" });
    expect(v.json.in_flight[0].question[0].options[0].label).toBe("Yes");
  });

  it("get_host_info is routed by session_key to that session's host", async () => {
    const c = await mcpClient();
    const r = await tool(c, "get_host_info", { session_key: "beta:beta-s" });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ host_name: "beta", session: { harness: "claude-code" } });
    expect(r.json.os.arch).toBe(process.arch);
  });
});
