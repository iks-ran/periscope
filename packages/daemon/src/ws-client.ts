/**
 * Southbound WebSocket client: daemon -> hub over the tailnet. No credentials
 * (tailnet membership + ACLs are the admission control).
 *  - on (re)connect: full host_sync of all sessions,
 *  - ping every 15 s,
 *  - exponential backoff 1 s -> 30 s with 0-500 ms jitter,
 *  - rpc_request -> handler -> rpc_response.
 */
import WebSocket from "ws";
import {
  type DaemonToHubMessage,
  HEARTBEAT_INTERVAL_MS,
  HubToDaemonMessage,
  MAX_FRAME_BYTES,
  parseFrame,
  type SessionSummary,
} from "@periscope/shared/protocol";
import type { RpcResult } from "./tools.ts";

export interface WsClientOptions {
  url: string;
  hostName: string;
  snapshot: () => SessionSummary[];
  onRpc: (session_id: string, tool: string, args: Record<string, unknown>) => Promise<RpcResult>;
  heartbeatMs?: number;
  backoff?: { baseMs: number; maxMs: number; jitterMs: number };
  log?: (msg: string) => void;
}

export class HubClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly o: WsClientOptions;

  constructor(o: WsClientOptions) {
    this.o = o;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws?.terminate();
    this.ws = null;
  }

  /** Send if connected; otherwise drop (the next host_sync restores full state). */
  send(msg: DaemonToHubMessage): void {
    if (this.connected) this.ws!.send(JSON.stringify(msg));
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.o.url, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 10_000, perMessageDeflate: false });
    this.ws = ws;
    ws.on("open", () => {
      this.attempt = 0;
      this.o.log?.(`connected to hub ${this.o.url}`);
      this.send({ type: "host_sync", host_name: this.o.hostName, sessions: this.o.snapshot() });
      this.heartbeat = setInterval(() => this.send({ type: "ping", ts: Date.now() }), this.o.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const msg = parseFrame(HubToDaemonMessage, data.toString());
      if (!msg || msg.type !== "rpc_request") return;
      this.o.onRpc(msg.session_id, msg.tool, msg.args).then(
        (r) => this.send({ type: "rpc_response", req_id: msg.req_id, ...r }),
        () => this.send({ type: "rpc_response", req_id: msg.req_id, ok: false, error: { code: "INTERNAL", message: "internal error" } }),
      );
    });
    ws.on("close", () => this.scheduleReconnect(ws));
    ws.on("error", () => {
      /* 'close' follows */
    });
  }

  private scheduleReconnect(ws: WebSocket): void {
    if (this.ws !== ws) return;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.ws = null;
    if (this.stopped) return;
    const b = this.o.backoff ?? { baseMs: 1000, maxMs: 30_000, jitterMs: 500 };
    const delay = Math.min(b.maxMs, b.baseMs * 2 ** this.attempt) + Math.random() * b.jitterMs;
    this.attempt = Math.min(this.attempt + 1, 30);
    this.timer = setTimeout(() => this.connect(), delay);
  }
}
