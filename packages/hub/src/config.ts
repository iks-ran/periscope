/**
 * Hub configuration + startup hard-checks. Every check here fails CLOSED: a bad or
 * missing value refuses to start rather than falling back to something permissive.
 */
import net from "node:net";
import { DEFAULT_NORTHBOUND_PORT, DEFAULT_SOUTHBOUND_PORT } from "@periscope/shared/protocol";

export interface HubConfig {
  northboundHost: "127.0.0.1";
  northboundPort: number;
  southboundHost: string;
  southboundPort: number;
  /** Canonical resource URL, e.g. https://hub.tailnet.ts.net/mcp */
  publicMcpUrl: string;
  publicOrigin: string;
  /** Path of the MCP endpoint, from publicMcpUrl (e.g. "/mcp"). */
  mcpPath: string;
  oauthIssuer: string;
  /** Accepted `aud` values: the configured audience with and without a trailing slash. */
  oauthAudience: string[];
  scopesSupported: string[];
  oauthJwksUri?: string;
  allowedSub?: string;
  allowedEmail?: string;
  devDisableAuth: boolean;
}

export class ConfigError extends Error {}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

/** Expand an IPv6 address to 8 hextets. */
function ipv6Hextets(ip: string): number[] {
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const fill = tail === undefined ? [] : new Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((x) => parseInt(x, 16));
}

/**
 * Southbound may bind only to: a Tailscale CGNAT address (100.64.0.0/10), a Tailscale
 * ULA (fd7a:115c:a1e0::/48), or 127.0.0.1 (tests). Never a wildcard, never a hostname.
 */
export function isAllowedSouthboundHost(host: string): boolean {
  const v = net.isIP(host);
  if (v === 4) {
    if (host === "127.0.0.1") return true;
    return (ipv4ToInt(host) & 0xffc00000) >>> 0 === ipv4ToInt("100.64.0.0");
  }
  if (v === 6) {
    if (host.includes(".")) return false; // v4-mapped forms: refuse rather than reason about them
    const x = ipv6Hextets(host.toLowerCase());
    return x.length === 8 && x[0] === 0xfd7a && x[1] === 0x115c && x[2] === 0xa1e0;
  }
  return false;
}

/** Same ranges, for checking the remote address of southbound peers. */
export function isTailnetOrLoopbackPeer(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || a.startsWith("127.") || isAllowedSouthboundHost(a);
}

function isLocalHttpUrl(u: URL): boolean {
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
}

function port(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new ConfigError(`${name} must be a port number`);
  return n;
}

/**
 * Some MCP clients normalize the resource URL with a trailing slash, and IdPs (e.g. Logto)
 * require the `resource` parameter to exactly match the registered API identifier. Accepting
 * both spellings of the same resource keeps tokens valid either way.
 */
export function audienceVariants(aud: string): string[] {
  const bare = aud.replace(/\/+$/, "");
  return bare === aud ? [aud, aud + "/"] : [aud, bare];
}

export function loadHubConfig(env: NodeJS.ProcessEnv): HubConfig {
  const southboundHost = env.SOUTHBOUND_HOST?.trim();
  if (!southboundHost) throw new ConfigError("SOUTHBOUND_HOST is required (this machine's Tailscale IP, or 127.0.0.1 for tests)");
  if (!isAllowedSouthboundHost(southboundHost)) {
    throw new ConfigError(
      `SOUTHBOUND_HOST=${southboundHost} refused: must be a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48) or 127.0.0.1; wildcard binds are forbidden`,
    );
  }

  const rawUrl = env.PUBLIC_MCP_URL?.trim();
  if (!rawUrl) throw new ConfigError("PUBLIC_MCP_URL is required (e.g. https://hub.your-tailnet.ts.net/mcp)");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError("PUBLIC_MCP_URL is not a valid URL");
  }
  if (url.protocol !== "https:" && !isLocalHttpUrl(url)) throw new ConfigError("PUBLIC_MCP_URL must be https (http only for 127.0.0.1/localhost)");
  if (rawUrl.endsWith("/") || url.search || url.hash || url.username || url.password) {
    throw new ConfigError("PUBLIC_MCP_URL must be canonical: no trailing slash, query, fragment or credentials");
  }
  if (url.pathname === "/" || url.pathname === "") throw new ConfigError("PUBLIC_MCP_URL must include the MCP path (e.g. /mcp)");

  // DEV_DISABLE_AUTH is honoured ONLY for a local URL; silently ignored otherwise.
  const devDisableAuth = env.DEV_DISABLE_AUTH === "true" && isLocalHttpUrl(url);

  const allowedSub = env.ALLOWED_USER_SUB?.trim() || undefined;
  const allowedEmail = env.ALLOWED_USER_EMAIL?.trim() || undefined;
  if (!allowedSub && !allowedEmail) throw new ConfigError("refusing to start: set ALLOWED_USER_SUB and/or ALLOWED_USER_EMAIL (single-user allowlist)");

  const oauthIssuer = env.OAUTH_ISSUER?.trim() ?? "";
  if (!oauthIssuer && !devDisableAuth) throw new ConfigError("OAUTH_ISSUER is required");
  if (oauthIssuer) {
    let iu: URL;
    try {
      iu = new URL(oauthIssuer);
    } catch {
      throw new ConfigError("OAUTH_ISSUER is not a valid URL");
    }
    if (iu.protocol !== "https:" && !isLocalHttpUrl(iu)) throw new ConfigError("OAUTH_ISSUER must be https");
  }
  const jwks = env.OAUTH_JWKS_URI?.trim() || undefined;
  if (jwks) {
    const ju = new URL(jwks);
    if (ju.protocol !== "https:" && !isLocalHttpUrl(ju)) throw new ConfigError("OAUTH_JWKS_URI must be https");
  }

  return {
    northboundHost: "127.0.0.1",
    northboundPort: port(env.NORTHBOUND_PORT, DEFAULT_NORTHBOUND_PORT, "NORTHBOUND_PORT"),
    southboundHost,
    southboundPort: port(env.SOUTHBOUND_PORT, DEFAULT_SOUTHBOUND_PORT, "SOUTHBOUND_PORT"),
    publicMcpUrl: rawUrl,
    publicOrigin: url.origin,
    mcpPath: url.pathname,
    oauthIssuer,
    oauthAudience: audienceVariants(env.OAUTH_AUDIENCE?.trim() || rawUrl),
    scopesSupported: (env.OAUTH_SCOPES_SUPPORTED ?? "openid email profile").split(/[\s,]+/).filter(Boolean),
    oauthJwksUri: jwks,
    allowedSub,
    allowedEmail,
    devDisableAuth,
  };
}
