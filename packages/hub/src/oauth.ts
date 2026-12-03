/**
 * Northbound OAuth 2.1 Resource Server (IdP-agnostic: standards only).
 *  - RFC 9728 protected-resource metadata,
 *  - Bearer JWT verified against the issuer's JWKS (jose), issuer + audience (RFC 8707) + exp,
 *  - single-user allowlist: 403 on mismatch (never 401, so clients don't loop logins),
 *  - the raw token is never logged, stored or forwarded.
 */
import type { IncomingMessage } from "node:http";
import { createRemoteJWKSet, errors as joseErrors, type JWTPayload, jwtVerify } from "jose";
import type { HubConfig } from "./config.ts";

export function protectedResourceMetadata(cfg: HubConfig) {
  return {
    resource: cfg.publicMcpUrl,
    authorization_servers: cfg.oauthIssuer ? [cfg.oauthIssuer] : [],
    bearer_methods_supported: ["header"],
    scopes_supported: cfg.scopesSupported,
  };
}

export function metadataPaths(cfg: HubConfig): string[] {
  return ["/.well-known/oauth-protected-resource", `/.well-known/oauth-protected-resource${cfg.mcpPath}`];
}

/** Discovery documents to try, in order (OIDC first, then RFC 8414 in both path forms). */
export function discoveryUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const p = u.pathname.replace(/\/$/, "");
  const base = `${u.origin}${p}`;
  const urls = [`${base}/.well-known/openid-configuration`, `${u.origin}/.well-known/oauth-authorization-server${p}`];
  if (p) urls.push(`${base}/.well-known/oauth-authorization-server`);
  return [...new Set(urls)];
}

export async function discoverJwksUri(issuer: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const errs: string[] = [];
  for (const url of discoveryUrls(issuer)) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
      if (!res.ok) {
        errs.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      const doc = (await res.json()) as { jwks_uri?: unknown; issuer?: unknown };
      if (typeof doc.jwks_uri === "string") return doc.jwks_uri;
      errs.push(`${url}: no jwks_uri`);
    } catch (e) {
      errs.push(`${url}: ${(e as Error).message}`);
    }
  }
  throw new Error(`JWKS discovery failed for ${issuer} (${errs.join("; ")}); set OAUTH_JWKS_URI to override`);
}

export type AuthResult =
  | { ok: true; sub: string }
  | { ok: false; status: 401 | 403; headers: Record<string, string>; body: { error: string; error_description: string } };

export interface Authenticator {
  authenticate(req: IncomingMessage): Promise<AuthResult>;
}

/** Allowlist gate on verified claims. */
export function isAllowed(payload: JWTPayload, cfg: Pick<HubConfig, "allowedSub" | "allowedEmail">): boolean {
  if (!cfg.allowedSub && !cfg.allowedEmail) return false; // fail closed (also enforced at startup)
  if (cfg.allowedSub && payload.sub !== cfg.allowedSub) return false;
  if (cfg.allowedEmail) {
    if (typeof payload.email !== "string" || payload.email.toLowerCase() !== cfg.allowedEmail.toLowerCase()) return false;
    if ("email_verified" in payload && payload.email_verified !== true) return false;
  }
  return true;
}

const ALGS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

export async function createAuthenticator(cfg: HubConfig, fetchImpl: typeof fetch = fetch): Promise<Authenticator> {
  if (cfg.devDisableAuth) {
    return { authenticate: async () => ({ ok: true, sub: "dev" }) };
  }
  const jwksUri = cfg.oauthJwksUri ?? (await discoverJwksUri(cfg.oauthIssuer, fetchImpl));
  const jwks = createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
  const challenge = `Bearer resource_metadata="${cfg.publicOrigin}/.well-known/oauth-protected-resource"`;

  const unauthorized = (error: string, description: string): AuthResult => ({
    ok: false,
    status: 401,
    headers: { "WWW-Authenticate": error === "invalid_request" ? challenge : `${challenge}, error="${error}"` },
    body: { error, error_description: description },
  });

  return {
    async authenticate(req) {
      const h = req.headers.authorization;
      const m = typeof h === "string" ? /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/.exec(h) : null;
      if (!m) return unauthorized("invalid_request", "missing or malformed bearer token");
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(m[1]!, jwks, {
          issuer: cfg.oauthIssuer,
          audience: cfg.oauthAudience,
          algorithms: ALGS,
          requiredClaims: ["exp", "sub"],
          clockTolerance: 30,
        }));
      } catch (e) {
        // Don't echo verification details (or the token) back.
        const expired = e instanceof joseErrors.JWTExpired;
        return unauthorized("invalid_token", expired ? "token expired" : "token verification failed");
      }
      if (!isAllowed(payload, cfg)) {
        return { ok: false, status: 403, headers: {}, body: { error: "forbidden", error_description: "this account is not allowed to use this server" } };
      }
      return { ok: true, sub: String(payload.sub) };
    },
  };
}
