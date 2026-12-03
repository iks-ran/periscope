import { describe, expect, it } from "vitest";
import { ConfigError, isAllowedSouthboundHost, isTailnetOrLoopbackPeer, loadHubConfig } from "../src/config.ts";
import { startHub } from "../src/index.ts";

const good = {
  SOUTHBOUND_HOST: "100.101.102.103",
  PUBLIC_MCP_URL: "https://hub.example.ts.net/mcp",
  OAUTH_ISSUER: "https://idp.example.com/",
  ALLOWED_USER_SUB: "user-1",
};

describe("southbound bind hard-check", () => {
  it.each(["100.64.0.0", "100.101.102.103", "100.127.255.255", "127.0.0.1", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240"])("allows %s", (h) => {
    expect(isAllowedSouthboundHost(h)).toBe(true);
  });
  it.each(["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "100.63.255.255", "100.128.0.0", "192.168.1.10", "10.0.0.1", "127.0.0.2", "::1", "::ffff:100.64.0.1", "fd7a:115c:a1e1::1", "localhost", "hub.ts.net", ""])(
    "refuses %s",
    (h) => {
      expect(isAllowedSouthboundHost(h)).toBe(false);
      expect(() => loadHubConfig({ ...good, SOUTHBOUND_HOST: h })).toThrow(ConfigError);
    },
  );
  it("checks southbound peers", () => {
    expect(isTailnetOrLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
    expect(isTailnetOrLoopbackPeer("100.64.1.1")).toBe(true);
    expect(isTailnetOrLoopbackPeer("192.168.1.5")).toBe(false);
    expect(isTailnetOrLoopbackPeer(undefined)).toBe(false);
  });
});

describe("loadHubConfig", () => {
  it("accepts a good config and derives defaults", () => {
    const c = loadHubConfig(good);
    expect(c).toMatchObject({ northboundHost: "127.0.0.1", northboundPort: 8787, southboundPort: 8788, oauthAudience: [good.PUBLIC_MCP_URL, good.PUBLIC_MCP_URL + "/"], scopesSupported: ["openid", "email", "profile"], mcpPath: "/mcp", publicOrigin: "https://hub.example.ts.net", devDisableAuth: false });
  });
  it("accepts both trailing-slash spellings of the audience; scopes are configurable", () => {
    expect(loadHubConfig({ ...good, OAUTH_AUDIENCE: "https://a.example/mcp/" }).oauthAudience).toEqual(["https://a.example/mcp/", "https://a.example/mcp"]);
    expect(loadHubConfig({ ...good, OAUTH_SCOPES_SUPPORTED: "openid, profile" }).scopesSupported).toEqual(["openid", "profile"]);
  });
  it("refuses to start without an allowlist (fail closed)", () => {
    expect(() => loadHubConfig({ ...good, ALLOWED_USER_SUB: "" })).toThrow(/ALLOWED_USER/);
    expect(() => loadHubConfig({ ...good, ALLOWED_USER_SUB: undefined, ALLOWED_USER_EMAIL: "me@example.com" })).not.toThrow();
  });
  it("requires a canonical PUBLIC_MCP_URL and an issuer", () => {
    expect(() => loadHubConfig({ ...good, PUBLIC_MCP_URL: "https://hub.example.ts.net/mcp/" })).toThrow(/canonical/);
    expect(() => loadHubConfig({ ...good, PUBLIC_MCP_URL: "http://hub.example.ts.net/mcp" })).toThrow(/https/);
    expect(() => loadHubConfig({ ...good, PUBLIC_MCP_URL: "https://hub.example.ts.net" })).toThrow(/path/);
    expect(() => loadHubConfig({ ...good, OAUTH_ISSUER: "" })).toThrow(/OAUTH_ISSUER/);
  });
  it("honours DEV_DISABLE_AUTH only for a local URL", () => {
    expect(loadHubConfig({ ...good, DEV_DISABLE_AUTH: "true" }).devDisableAuth).toBe(false);
    expect(loadHubConfig({ ...good, DEV_DISABLE_AUTH: "true", PUBLIC_MCP_URL: "http://127.0.0.1:8787/mcp", OAUTH_ISSUER: "" }).devDisableAuth).toBe(true);
  });
});

describe("startHub refuses to start", () => {
  it("with SOUTHBOUND_HOST=0.0.0.0", async () => {
    await expect(startHub({ ...good, SOUTHBOUND_HOST: "0.0.0.0" }, { log: () => {} })).rejects.toThrow(ConfigError);
  });
  it("with SOUTHBOUND_HOST=::", async () => {
    await expect(startHub({ ...good, SOUTHBOUND_HOST: "::" }, { log: () => {} })).rejects.toThrow(ConfigError);
  });
  it("without an allowlist", async () => {
    await expect(startHub({ ...good, ALLOWED_USER_SUB: undefined }, { log: () => {} })).rejects.toThrow(ConfigError);
  });
});
