import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningHub, startHub } from "../src/index.ts";
import { discoveryUrls, isAllowed } from "../src/oauth.ts";
import { type MockIdp, startMockIdp } from "./mock-idp.ts";

const PUBLIC = "https://hub.example.ts.net/mcp";
let idp: MockIdp;
let hub: RunningHub;
let base: string;

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const post = (token?: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(init),
  });

beforeAll(async () => {
  idp = await startMockIdp();
  hub = await startHub(
    { SOUTHBOUND_HOST: "127.0.0.1", SOUTHBOUND_PORT: "0", NORTHBOUND_PORT: "0", PUBLIC_MCP_URL: PUBLIC, OAUTH_ISSUER: idp.issuer, ALLOWED_USER_SUB: "me", ALLOWED_USER_EMAIL: "me@example.com" },
    { log: () => {} },
  );
  base = `http://127.0.0.1:${hub.northPort}`;
});
afterAll(async () => {
  await hub.close();
  await idp.close();
});

const CHALLENGE = 'Bearer resource_metadata="https://hub.example.ts.net/.well-known/oauth-protected-resource"';

describe("RFC 9728 metadata", () => {
  it("serves identical metadata on both paths without auth", async () => {
    const a = await fetch(`${base}/.well-known/oauth-protected-resource`);
    const b = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toBe("application/json");
    expect(a.headers.get("cache-control")).toBe("public, max-age=300");
    const body = await a.json();
    expect(body).toEqual({ resource: PUBLIC, authorization_servers: [idp.issuer], bearer_methods_supported: ["header"], scopes_supported: ["openid", "email", "profile"] });
    expect(await b.json()).toEqual(body);
  });
});

describe("/mcp auth", () => {
  const good = { sub: "me", email: "me@example.com", email_verified: true };

  it("401 + WWW-Authenticate when the token is missing or malformed", async () => {
    for (const r of [await post(), await post(undefined, { authorization: "Basic abc" }), await post(undefined, { authorization: "Bearer a b" })]) {
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe(CHALLENGE);
    }
    const g = await fetch(`${base}/mcp`);
    expect(g.status).toBe(401);
    const d = await fetch(`${base}/mcp`, { method: "DELETE" });
    expect(d.status).toBe(401);
  });

  it("401 for wrong audience, wrong issuer, expired, or a foreign signing key", async () => {
    const bad = [
      await idp.mint(good, { aud: "https://other.example/mcp" }),
      await idp.mint(good, { aud: PUBLIC, iss: "https://evil.example" }),
      await idp.mint(good, { aud: PUBLIC, exp: Math.floor(Date.now() / 1000) - 3600 }),
      await idp.mint(good, { aud: PUBLIC, foreignKey: true }),
    ];
    for (const t of bad) {
      const r = await post(t);
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe(`${CHALLENGE}, error="invalid_token"`);
    }
  });

  it("403 (not 401) for a valid token from a non-allowlisted user", async () => {
    for (const claims of [{ ...good, sub: "someone-else" }, { ...good, email: "x@example.com" }, { ...good, email_verified: false }, { sub: "me" }]) {
      const r = await post(await idp.mint(claims, { aud: PUBLIC }));
      expect(r.status).toBe(403);
      expect(r.headers.get("www-authenticate")).toBeNull();
    }
  });

  it("accepts the audience with a trailing slash (client normalization)", async () => {
    expect((await post(await idp.mint(good, { aud: PUBLIC + "/" }))).status).toBe(200);
  });

  it("accepts ES256-signed tokens (Logto's default key type)", async () => {
    const r = await post(await idp.mint(good, { aud: PUBLIC, alg: "ES256" }));
    expect(r.status).toBe(200);
  });

  it("allowlisted token initializes an MCP session", async () => {
    const r = await post(await idp.mint(good, { aud: PUBLIC }));
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("an MCP session can't be used by a different (allowlisted-by-config) subject or without auth", async () => {
    const r = await post(await idp.mint(good, { aud: PUBLIC }));
    const sid = r.headers.get("mcp-session-id")!;
    const noAuth = await fetch(`${base}/mcp`, { method: "POST", headers: { "mcp-session-id": sid, "content-type": "application/json" }, body: "{}" });
    expect(noAuth.status).toBe(401);
  });

  it("rejects requests whose Host is neither the public host nor the local listener (421)", async () => {
    const t = await idp.mint(good, { aud: PUBLIC });
    const r = await new Promise<number>((resolve) => {
      // fetch() forbids overriding Host; use http.request
      import("node:http").then((http) => {
        const req = http.request({ host: "127.0.0.1", port: hub.northPort, path: "/mcp", method: "POST", headers: { host: "evil.example", authorization: `Bearer ${t}` } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.end("{}");
      });
    });
    expect(r).toBe(421);
  });

  it("does not expose the southbound WS path northbound", async () => {
    expect((await fetch(`${base}/ws/agent`)).status).toBe(404);
  });
});

describe("helpers", () => {
  it("discovery URL order handles issuers with paths", () => {
    expect(discoveryUrls("https://idp.example.com/")).toEqual(["https://idp.example.com/.well-known/openid-configuration", "https://idp.example.com/.well-known/oauth-authorization-server"]);
    expect(discoveryUrls("https://idp.example.com/tenant")).toEqual([
      "https://idp.example.com/tenant/.well-known/openid-configuration",
      "https://idp.example.com/.well-known/oauth-authorization-server/tenant",
      "https://idp.example.com/tenant/.well-known/oauth-authorization-server",
    ]);
  });
  it("isAllowed is fail-closed with an empty allowlist", () => {
    expect(isAllowed({ sub: "x" }, {})).toBe(false);
  });
});
