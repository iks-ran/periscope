import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { BindingMemory, createMcpServer } from "../src/mcp-server.ts";
import { type Registry, RpcFailure } from "../src/registry.ts";

/** Fake registry: two online sessions; call() echoes the target key. */
function fakeRegistry(): Registry & { sessions: { session_key: string; status: string; host_online: boolean }[] } {
  const sessions = ["h:a", "h:b"].map((k) => ({ session_key: k, pairing_token: `tok-${k.slice(2)}`, host_online: true, status: "idle" }));
  return {
    sessions,
    listSessions: () => sessions,
    resolve: (t: string) => sessions.find((s) => s.session_key === t || s.pairing_token === t),
    call: async (key: string, tool: string, args: Record<string, unknown>) => {
      if (!sessions.some((s) => s.session_key === key)) throw new RpcFailure("SESSION_NOT_FOUND", "nope");
      if (args.path === "img.png") return { path: "img.png", kind: "image", mime_type: "image/png", bytes: 3, data_base64: "AQID" };
      if (args.path === "evil.png") return { path: "evil.png", kind: "image", mime_type: "text/html", bytes: 3, data_base64: "AQID" };
      return { key, tool };
    },
  } as unknown as Registry & { sessions: { session_key: string; status: string; host_online: boolean }[] };
}

/** Each call opens a fresh MCP session, like a pooling client. */
async function client(registry: Registry, sub: string, bindings: BindingMemory): Promise<Client> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await createMcpServer(registry, { sub, bindings }).connect(st);
  const c = new Client({ name: "t", version: "1" });
  await c.connect(ct);
  return c;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

describe("per-user binding fallback", () => {
  it("a fresh MCP session reuses the user's single recent binding", async () => {
    const reg = fakeRegistry();
    const mem = new BindingMemory();
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-a" } });
    const r = await (await client(reg, "u1", mem)).callTool({ name: "read_file", arguments: { path: "x" } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(textOf(r)).key).toBe("h:a");
  });

  it("never crosses users", async () => {
    const reg = fakeRegistry();
    const mem = new BindingMemory();
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-a" } });
    const r = await (await client(reg, "u2", mem)).callTool({ name: "read_file", arguments: { path: "x" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/^NOT_BOUND/);
  });

  it("refuses to guess when several sessions are in use", async () => {
    const reg = fakeRegistry();
    const mem = new BindingMemory();
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-a" } });
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-b" } });
    const r = await (await client(reg, "u1", mem)).callTool({ name: "write_feedback", arguments: { content: "hi" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/several sessions/);
    const ok = await (await client(reg, "u1", mem)).callTool({ name: "write_feedback", arguments: { content: "hi", session_key: "h:b" } });
    expect(JSON.parse(textOf(ok)).key).toBe("h:b");
  });

  it("an explicit session_key or this session's own binding wins over the fallback", async () => {
    const reg = fakeRegistry();
    const mem = new BindingMemory();
    const c = await client(reg, "u1", mem);
    await c.callTool({ name: "connect_session", arguments: { token_or_key: "tok-a" } });
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-b" } });
    expect(JSON.parse(textOf(await c.callTool({ name: "read_file", arguments: { path: "x" } }))).key).toBe("h:a");
  });

  it("ignores recent bindings whose session ended or whose host went offline", async () => {
    const reg = fakeRegistry();
    const mem = new BindingMemory();
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-a" } });
    await (await client(reg, "u1", mem)).callTool({ name: "connect_session", arguments: { token_or_key: "tok-b" } });
    reg.sessions[0]!.status = "ended";
    const c = await client(reg, "u1", mem);
    expect(JSON.parse(textOf(await c.callTool({ name: "list_sessions", arguments: {} }))).bound).toBe("h:b");
    expect(JSON.parse(textOf(await c.callTool({ name: "read_file", arguments: { path: "x" } }))).key).toBe("h:b");
    reg.sessions[1]!.host_online = false;
    const r = await (await client(reg, "u1", mem)).callTool({ name: "read_file", arguments: { path: "x" } });
    expect(textOf(r)).toMatch(/^NOT_BOUND: no session bound/);
  });

  it("turns a daemon image result into an MCP image block; refuses unknown mime types", async () => {
    const c = await client(fakeRegistry(), "u1", new BindingMemory());
    const r = (await c.callTool({ name: "read_file", arguments: { path: "img.png", session_key: "h:a" } })) as any;
    expect(r.content[0]).toEqual({ type: "image", data: "AQID", mimeType: "image/png" });
    expect(JSON.parse(r.content[1].text)).toEqual({ path: "img.png", bytes: 3, mime_type: "image/png" });
    const e = (await c.callTool({ name: "read_file", arguments: { path: "evil.png", session_key: "h:a" } })) as any;
    expect(e.content).toHaveLength(1);
    expect(e.content[0].type).toBe("text");
  });

  it("bindings expire", () => {
    let t = 0;
    const mem = new BindingMemory(1000, () => t);
    mem.touch("u", "h:a");
    t = 1001;
    expect(mem.recent("u")).toEqual([]);
  });
});
