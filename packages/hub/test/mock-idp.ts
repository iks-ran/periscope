/** A local OpenID issuer: discovery doc + JWKS + token minting, for auth tests. */
import http from "node:http";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";

export interface MockIdp {
  issuer: string;
  mint(claims: JWTPayload, opts?: { aud?: string; exp?: string | number; foreignKey?: boolean; iss?: string; alg?: "RS256" | "ES256" }): Promise<string>;
  close(): Promise<void>;
}

export async function startMockIdp(): Promise<MockIdp> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const foreign = await generateKeyPair("RS256");
  const ec = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const ecJwk = { ...(await exportJWK(ec.publicKey)), kid: "k2", alg: "ES256", use: "sig" };
  let issuer = "";
  const srv = http.createServer((req, res) => {
    if (req.url === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
    } else if (req.url === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk, ecJwk] }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  issuer = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return {
    issuer,
    async mint(claims, opts = {}) {
      const es = opts.alg === "ES256";
      return new SignJWT(claims)
        .setProtectedHeader(es ? { alg: "ES256", kid: "k2" } : { alg: "RS256", kid: "k1" })
        .setIssuer(opts.iss ?? issuer)
        .setAudience(opts.aud ?? "")
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? "5m")
        .sign(opts.foreignKey ? foreign.privateKey : es ? ec.privateKey : privateKey);
    },
    close: () => new Promise((r) => srv.close(() => r())),
  };
}
