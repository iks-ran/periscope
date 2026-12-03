/**
 * Hub: two strictly separated listeners.
 *  - northbound 127.0.0.1:NORTHBOUND_PORT: /mcp (OAuth-protected Streamable HTTP) + RFC 9728
 *    metadata; exposed publicly ONLY via `tailscale funnel`.
 *  - southbound SOUTHBOUND_HOST:SOUTHBOUND_PORT: /ws/agent for daemons; Tailscale IP only.
 * Each listener serves only its own routes: the WS endpoint doesn't exist northbound, and /mcp
 * doesn't exist southbound.
 */
import crypto from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import { MAX_FRAME_BYTES, SOUTHBOUND_WS_PATH } from "@periscope/shared/protocol";
import { type HubConfig, isTailnetOrLoopbackPeer, loadHubConfig } from "./config.ts";
import { BindingMemory, createMcpServer } from "./mcp-server.ts";
import { type Authenticator, createAuthenticator, metadataPaths, protectedResourceMetadata } from "./oauth.ts";
import { Registry, type RegistryOptions } from "./registry.ts";

export { ConfigError, loadHubConfig } from "./config.ts";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MCP_SESSION_IDLE_MS = 6 * 3600_000;
const MAX_MCP_SESSIONS = 200;

interface McpSession {
  transport: StreamableHTTPServerTransport;
  /** JWT subject that created the session; other subjects can't use it. */
  sub: string;
  lastUsed: number;
}

export interface RunningHub {
  config: HubConfig;
  registry: Registry;
  northPort: number;
  southPort: number;
  close(): Promise<void>;
}

export interface HubOptions {
  log?: (m: string) => void;
  fetchImpl?: typeof fetch;
  registry?: RegistryOptions;
  sweepIntervalMs?: number;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
      } catch {
        reject(new Error("bad json"));
      }
    });
    req.on("error", reject);
  });
}

const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
};
const rpcError = (res: http.ServerResponse, status: number, message: string) =>
  json(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });

export async function startHub(env: NodeJS.ProcessEnv, opts: HubOptions = {}): Promise<RunningHub> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[periscope hub] ${m}\n`));
  const cfg = loadHubConfig(env); // throws ConfigError: refuse to start
  const auth: Authenticator = await createAuthenticator(cfg, opts.fetchImpl);
  if (cfg.devDisableAuth) log("WARNING: DEV_DISABLE_AUTH active (local PUBLIC_MCP_URL): /mcp is unauthenticated");
  const registry = new Registry({ log, ...opts.registry });
  const sessions = new Map<string, McpSession>();
  const bindings = new BindingMemory();
  const metaPaths = new Set(metadataPaths(cfg));
  const metadata = JSON.stringify(protectedResourceMetadata(cfg));
  const publicHost = new URL(cfg.publicMcpUrl).host;

  // ------------------------------------------------------------------ northbound
  const north = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && metaPaths.has(url.pathname)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300" }).end(metadata);
      return;
    }
    if (url.pathname !== cfg.mcpPath) return json(res, 404, { error: "not_found" });

    // DNS-rebinding guard: only the public host (via funnel) or the local listener itself.
    const host = req.headers.host ?? "";
    const localHosts = [`127.0.0.1:${(north.address() as { port: number }).port}`, `localhost:${(north.address() as { port: number }).port}`];
    if (host !== publicHost && !localHosts.includes(host)) return json(res, 421, { error: "misdirected_request" });

    const a = await auth.authenticate(req);
    delete req.headers.authorization; // no token passthrough beyond this point
    if (!a.ok) {
      // Access log: outcome only, never the token or its claims beyond the subject.
      log(`auth ${a.status} ${req.method} ${a.body.error}: ${a.body.error_description}`);
      return json(res, a.status, a.body, a.headers);
    }

    try {
      const sid = req.headers["mcp-session-id"];
      const body = req.method === "POST" ? await readBody(req) : undefined;
      if (typeof sid === "string") {
        const s = sessions.get(sid);
        if (s && s.sub === a.sub) {
          s.lastUsed = Date.now();
          await s.transport.handleRequest(req, res, body);
          return;
        }
        // Unknown id (hub restart, idle eviction) from an authenticated user: serve this one
        // POST statelessly instead of 404. Some clients (Gemini) re-initialize after a 404
        // without their bearer token and fail; others keep reusing pooled stale ids. Every
        // tool takes an explicit session_key, so nothing depends on the lost session state.
        // A live session belonging to ANOTHER subject still gets 404.
        if (!s && req.method === "POST" && !isInitializeRequest(body)) {
          log(`mcp session ${sid.slice(0, 8)} unknown; serving statelessly`);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          const server = createMcpServer(registry, { sub: a.sub, bindings });
          res.on("close", () => void server.close().catch(() => {}));
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        if (!s && req.method === "DELETE") return void res.writeHead(200).end(); // already gone
        if (!(s === undefined && isInitializeRequest(body))) {
          log(`mcp session ${sid.slice(0, 8)} not found (${req.method}); client must re-initialize`);
          return rpcError(res, 404, "Session not found");
        }
        // initialize carrying a stale id: fall through and open a fresh session
      }
      if (req.method !== "POST" || !isInitializeRequest(body)) return rpcError(res, 400, "Bad Request: missing Mcp-Session-Id");
      evictMcpSessions(sessions, MAX_MCP_SESSIONS - 1);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, sub: a.sub, lastUsed: Date.now() });
          const client = (body as { params?: { clientInfo?: { name?: unknown; version?: unknown } } }).params?.clientInfo;
          log(`mcp session ${id.slice(0, 8)} opened sub=${a.sub} client=${String(client?.name ?? "?").slice(0, 64)}/${String(client?.version ?? "?").slice(0, 32)}`);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId && sessions.delete(transport.sessionId)) log(`mcp session ${transport.sessionId.slice(0, 8)} closed`);
      };
      const server = createMcpServer(registry, { sub: a.sub, bindings });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) rpcError(res, (e as Error).message === "too large" ? 413 : 400, "Bad Request");
    }
  });

  // ------------------------------------------------------------------ southbound
  const south = http.createServer((_req, res) => {
    res.writeHead(404).end(); // WS upgrades only
  });
  const wss = new WebSocketServer({ server: south, path: SOUTHBOUND_WS_PATH, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  wss.on("connection", (ws, req) => {
    // Defence in depth: the bind address already limits reach to the tailnet.
    if (!isTailnetOrLoopbackPeer(req.socket.remoteAddress)) return ws.close(4003, "forbidden");
    registry.attach(ws);
  });

  const listen = (srv: http.Server, port: number, host: string) =>
    new Promise<number>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, host, () => resolve((srv.address() as { port: number }).port));
    });
  const northPort = await listen(north, cfg.northboundPort, cfg.northboundHost);
  let southPort: number;
  try {
    southPort = await listen(south, cfg.southboundPort, cfg.southboundHost);
  } catch (e) {
    north.close();
    throw e;
  }
  log(`northbound ${cfg.northboundHost}:${northPort}${cfg.mcpPath} (public ${cfg.publicMcpUrl}); southbound ws://${cfg.southboundHost}:${southPort}${SOUTHBOUND_WS_PATH}`);

  const sweeper = setInterval(() => {
    registry.sweep();
    const cutoff = Date.now() - MCP_SESSION_IDLE_MS;
    for (const [id, s] of sessions) if (s.lastUsed < cutoff) void s.transport.close().finally(() => sessions.delete(id));
  }, opts.sweepIntervalMs ?? 5000);
  sweeper.unref();

  return {
    config: cfg,
    registry,
    northPort,
    southPort,
    close: async () => {
      clearInterval(sweeper);
      registry.closeAll();
      for (const s of sessions.values()) await s.transport.close().catch(() => {});
      wss.close();
      north.closeAllConnections();
      south.closeAllConnections();
      await Promise.all([new Promise((r) => north.close(r)), new Promise((r) => south.close(r))]);
    },
  };
}

function evictMcpSessions(sessions: Map<string, McpSession>, keep: number): void {
  if (sessions.size <= keep) return;
  const byAge = [...sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [id, s] of byAge.slice(0, sessions.size - keep)) {
    void s.transport.close();
    sessions.delete(id);
  }
}
