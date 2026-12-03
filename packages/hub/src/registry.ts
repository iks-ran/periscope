/**
 * In-memory routing table of connected daemons (hosts) and their sessions,
 * heartbeat sweep, and the RPC router.
 *
 *  - Calls to an offline host fail synchronously with HOST_OFFLINE (no I/O, well under 10 ms).
 *  - A dropped socket rejects every in-flight RPC for that host with HOST_DISCONNECTED.
 *  - Per-RPC hard timeout 15 s (RPC_TIMEOUT).
 *  - A reconnecting host (same host_name) replaces the old socket; its host_sync restores sessions.
 */
import crypto from "node:crypto";
import type WebSocket from "ws";
import {
  DaemonToHubMessage,
  ErrorCode,
  HOST_OFFLINE_AFTER_MS,
  type HubToDaemonMessage,
  parseFrame,
  RPC_TIMEOUT_MS,
  type SessionSummary,
} from "@periscope/shared/protocol";

export class RpcFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: RpcFailure) => void;
  timer: NodeJS.Timeout;
}

interface HostEntry {
  name: string;
  ws: WebSocket | null;
  sessions: Map<string, SessionSummary>;
  lastSeen: number;
  offlineSince: number | null;
  pending: Map<string, Pending>;
}

export interface SessionListing extends SessionSummary {
  session_key: string;
  host_name: string;
  host_online: boolean;
}

export interface RegistryOptions {
  offlineAfterMs?: number;
  rpcTimeoutMs?: number;
  /** Offline hosts are forgotten after this long. */
  forgetAfterMs?: number;
  maxPendingPerHost?: number;
  syncTimeoutMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}

export const sessionKey = (host: string, session_id: string) => `${host}:${session_id}`;

export class Registry {
  private readonly hosts = new Map<string, HostEntry>();
  private readonly o: Required<Omit<RegistryOptions, "log">> & Pick<RegistryOptions, "log">;

  constructor(o: RegistryOptions = {}) {
    this.o = {
      offlineAfterMs: o.offlineAfterMs ?? HOST_OFFLINE_AFTER_MS,
      rpcTimeoutMs: o.rpcTimeoutMs ?? RPC_TIMEOUT_MS,
      forgetAfterMs: o.forgetAfterMs ?? 24 * 3600_000,
      maxPendingPerHost: o.maxPendingPerHost ?? 64,
      syncTimeoutMs: o.syncTimeoutMs ?? 10_000,
      now: o.now ?? Date.now,
      log: o.log,
    };
  }

  /** Adopt a freshly accepted daemon socket. The first frame must be host_sync. */
  attach(ws: WebSocket): void {
    let host: HostEntry | null = null;
    const syncTimer = setTimeout(() => ws.close(4000, "host_sync expected"), this.o.syncTimeoutMs);

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const msg = parseFrame(DaemonToHubMessage, data.toString());
      if (!msg) return; // malformed frames are dropped silently
      if (!host) {
        if (msg.type !== "host_sync" || msg.host_name.includes(":")) return void ws.close(4001, "bad host_sync");
        clearTimeout(syncTimer);
        host = this.adopt(msg.host_name, ws, msg.sessions);
        return;
      }
      if (host.ws !== ws) return; // superseded socket
      host.lastSeen = this.o.now();
      switch (msg.type) {
        case "host_sync":
          host.sessions = new Map(msg.sessions.map((s) => [s.session_id, s]));
          break;
        case "session_upsert":
          host.sessions.set(msg.session.session_id, msg.session);
          break;
        case "session_remove":
          host.sessions.delete(msg.session_id);
          break;
        case "ping":
          this.send(ws, { type: "pong", ts: msg.ts });
          break;
        case "rpc_response": {
          const p = host.pending.get(msg.req_id);
          if (!p) break;
          host.pending.delete(msg.req_id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new RpcFailure(msg.error?.code ?? ErrorCode.INTERNAL, msg.error?.message ?? "daemon error"));
          break;
        }
      }
    });

    ws.on("close", () => {
      clearTimeout(syncTimer);
      if (host && host.ws === ws) this.markOffline(host, ErrorCode.HOST_DISCONNECTED);
    });
    ws.on("error", () => {});
  }

  private adopt(name: string, ws: WebSocket, sessions: SessionSummary[]): HostEntry {
    let host = this.hosts.get(name);
    if (host?.ws && host.ws !== ws) {
      const old = host.ws;
      this.markOffline(host, ErrorCode.HOST_DISCONNECTED);
      old.terminate();
    }
    if (!host) {
      host = { name, ws: null, sessions: new Map(), lastSeen: 0, offlineSince: null, pending: new Map() };
      this.hosts.set(name, host);
    }
    host.ws = ws;
    host.offlineSince = null;
    host.lastSeen = this.o.now();
    host.sessions = new Map(sessions.map((s) => [s.session_id, s]));
    this.o.log?.(`host ${name} online (${sessions.length} sessions)`);
    return host;
  }

  private markOffline(host: HostEntry, code: string): void {
    host.ws = null;
    host.offlineSince = this.o.now();
    for (const [id, p] of host.pending) {
      clearTimeout(p.timer);
      p.reject(new RpcFailure(code, `host ${host.name} disconnected`));
      host.pending.delete(id);
    }
    this.o.log?.(`host ${host.name} offline`);
  }

  private send(ws: WebSocket, msg: HubToDaemonMessage): void {
    ws.send(JSON.stringify(msg));
  }

  /** Close silent sockets; forget long-offline hosts. */
  sweep(): void {
    const now = this.o.now();
    for (const host of this.hosts.values()) {
      if (host.ws && now - host.lastSeen > this.o.offlineAfterMs) {
        const ws = host.ws;
        this.markOffline(host, ErrorCode.HOST_DISCONNECTED);
        ws.terminate();
      } else if (!host.ws && host.offlineSince !== null && now - host.offlineSince > this.o.forgetAfterMs) {
        this.hosts.delete(host.name);
      }
    }
  }

  isOnline(hostName: string): boolean {
    return !!this.hosts.get(hostName)?.ws;
  }

  listSessions(includeEnded = false): SessionListing[] {
    const out: SessionListing[] = [];
    for (const host of this.hosts.values()) {
      for (const s of host.sessions.values()) {
        if (!includeEnded && s.status === "ended") continue;
        out.push({ ...s, session_key: sessionKey(host.name, s.session_id), host_name: host.name, host_online: !!host.ws });
      }
    }
    return out.sort((a, b) => b.last_activity_at - a.last_activity_at);
  }

  /** Resolve a session key ("host:session_id") or a pairing token. */
  resolve(tokenOrKey: string): SessionListing | undefined {
    const all = this.listSessions(true);
    return all.find((s) => s.session_key === tokenOrKey) ?? all.find((s) => s.pairing_token === tokenOrKey);
  }

  /** Route a tool call to the daemon that owns `key`. */
  call(key: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const i = key.indexOf(":");
    if (i <= 0) return Promise.reject(new RpcFailure(ErrorCode.INVALID_ARGS, "session_key must look like host:session_id"));
    const hostName = key.slice(0, i);
    const session_id = key.slice(i + 1);
    const host = this.hosts.get(hostName);
    if (!host) return Promise.reject(new RpcFailure(ErrorCode.SESSION_NOT_FOUND, `unknown host ${hostName}`));
    const ws = host.ws;
    if (!ws) return Promise.reject(new RpcFailure(ErrorCode.HOST_OFFLINE, `host ${hostName} is offline`));
    if (!host.sessions.has(session_id)) return Promise.reject(new RpcFailure(ErrorCode.SESSION_NOT_FOUND, `session not found on ${hostName}`));
    if (host.pending.size >= this.o.maxPendingPerHost) return Promise.reject(new RpcFailure(ErrorCode.INTERNAL, "too many in-flight calls"));

    const req_id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        host.pending.delete(req_id);
        reject(new RpcFailure(ErrorCode.RPC_TIMEOUT, `no answer from ${hostName} within ${this.o.rpcTimeoutMs} ms`));
      }, this.o.rpcTimeoutMs);
      host.pending.set(req_id, { resolve, reject, timer });
      try {
        this.send(ws, { type: "rpc_request", req_id, session_id, tool, args });
      } catch {
        clearTimeout(timer);
        host.pending.delete(req_id);
        reject(new RpcFailure(ErrorCode.HOST_DISCONNECTED, `host ${hostName} disconnected`));
      }
    });
  }

  closeAll(): void {
    for (const host of this.hosts.values()) {
      const ws = host.ws;
      if (ws) {
        this.markOffline(host, ErrorCode.HOST_DISCONNECTED);
        ws.terminate();
      }
    }
  }
}
