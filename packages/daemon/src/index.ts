/**
 * Local daemon: loopback ingest for hook events + southbound WS client to the hub.
 * Session state is snapshotted to ~/.periscope/state (persist.ts) and restored on start.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DEFAULT_DAEMON_PORT, HookEvent, INGEST_TOKEN_HEADER } from "@periscope/shared/protocol";
import { loadOrCreateIngestToken, tokensEqual } from "./ingest-token.ts";
import { HostInfo } from "./host-info.ts";
import { SessionPersistence } from "./persist.ts";
import { agyStepKey, SessionStore } from "./session-store.ts";
import { gitBranch, handleRpc, type ToolContext } from "./tools.ts";
import { agyCallState, agyCheckpoints, agyExecResult, agyTextBeforeStep, agyToolOutput, allowedTranscript, claudeTextBeforeTool, codexExecResult, codexTextBeforeTool, lastAssistantText, retry, transcriptRoots } from "./transcripts.ts";
import { HubClient } from "./ws-client.ts";

const MAX_INGEST_BYTES = 8 * 1024 * 1024;

export interface DaemonConfig {
  hubWsUrl: string;
  port: number;
  hostName: string;
  feedbackFilename: string;
  home: string;
}

export function loadDaemonConfig(env: NodeJS.ProcessEnv): DaemonConfig {
  const hubWsUrl = env.HUB_WS_URL;
  if (!hubWsUrl || !/^wss?:\/\//.test(hubWsUrl)) throw new Error("HUB_WS_URL is required (e.g. ws://100.64.x.x:8788/ws/agent)");
  const feedbackFilename = env.FEEDBACK_FILENAME || "feedback.md";
  if (feedbackFilename !== path.basename(feedbackFilename)) throw new Error("FEEDBACK_FILENAME must be a plain file name");
  return {
    hubWsUrl,
    port: env.DAEMON_PORT ? Number(env.DAEMON_PORT) : DEFAULT_DAEMON_PORT, // "0" = ephemeral (tests)
    hostName: env.HOST_NAME || os.hostname(),
    feedbackFilename,
    home: env.PERISCOPE_HOME || path.join(os.homedir(), ".periscope"),
  };
}

export function findOnPath(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export interface RunningDaemon {
  store: SessionStore;
  hub: HubClient;
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

export async function startDaemon(env: NodeJS.ProcessEnv, log: (m: string) => void = (m) => process.stderr.write(`[periscope daemon] ${m}\n`)): Promise<RunningDaemon> {
  const cfg = loadDaemonConfig(env);
  const token = loadOrCreateIngestToken(cfg.home);
  const roots = transcriptRoots(env);
  const ctx: ToolContext = { feedbackFilename: cfg.feedbackFilename, rgPath: env.PERISCOPE_RG ?? findOnPath("rg", env), allowImages: env.PERISCOPE_ALLOW_IMAGES === "1", hostName: cfg.hostName };
  ctx.hostInfo = new HostInfo({ transcriptRoots: roots, findBin: (b) => findOnPath(b, env) });

  let hub: HubClient;
  let persist: SessionPersistence | undefined;
  const store = new SessionStore({
    hostName: cfg.hostName,
    getBranch: gitBranch,
    onChange: (c) => {
      hub?.send(c.type === "upsert" ? { type: "session_upsert", session: c.session } : { type: "session_remove", session_id: c.session_id });
      if (c.type === "remove") persist?.remove(c.session_id);
    },
    onDirty: (id, runs, urgent) => persist?.markDirty(id, runs, urgent),
  });
  hub = new HubClient({
    url: cfg.hubWsUrl,
    hostName: cfg.hostName,
    snapshot: () => store.summaries(),
    onRpc: (sid, tool, args) => handleRpc(store, sid, tool, args, ctx),
    log,
  });

  // agy has no usable PreToolUse, so while an agy session works, the daemon reads its
  // transcript tail to see tool calls (incl. ask_question) that haven't returned yet.
  // One poller per session; backs off 1 s -> 5 s while nothing changes; stops when idle/ended.
  // The same poll reports compactions, which no agy hook does.
  const agyCompactions = (session_id: string, file: string): true | undefined => {
    const found = agyCheckpoints(file);
    for (const c of found) store.observeAgyCompaction(session_id, c);
    return found.length ? true : undefined;
  };
  const agyPollers = new Map<string, NodeJS.Timeout>();
  const pollAgy = (session_id: string, delay = 1000) => {
    if (agyPollers.has(session_id)) return;
    const tick = (d: number) => {
      agyPollers.set(
        session_id,
        setTimeout(() => {
          agyPollers.delete(session_id);
          const rec = store.get(session_id);
          const file = rec && rec.status === "working" ? allowedTranscript(rec.transcript_path, roots) : undefined;
          if (!rec || !file) return;
          let changed = false;
          try {
            const { pending, written } = agyCallState(file);
            changed = store.observeAgyPending(session_id, pending, written);
            agyCompactions(session_id, file);
            // A new running call: show the text written before it (first call of a planner only).
            if (changed)
              for (const c of pending) {
                const key = agyStepKey(c.result_step);
                if (store.hasNarration(session_id, key)) continue;
                const t = agyTextBeforeStep(file, c.result_step);
                if (t) store.setNarration(session_id, key, t);
              }
          } catch {
            /* unreadable transcript: try again later */
          }
          tick(changed ? 1000 : Math.min(d * 1.5, 5000));
        }, d).unref(),
      );
    };
    tick(delay);
  };

  const ingest = (ev: HookEvent) => {
    const { session, run, step } = store.ingest(ev);
    if (session.harness === "antigravity" && session.status === "working") pollAgy(session.session_id);
    const transcript = allowedTranscript(session.transcript_path, roots);
    if (!transcript) return;
    // Narration (text written before a call): fetched at PreToolUse so a running call shows it;
    // again at PostToolUse only if not recovered yet. Codex shell ids (`exec-…`) only reach the
    // rollout when the command ends, so those are fetched at PostToolUse only. agy (no
    // PreToolUse) is handled by its poller and, as a fallback, below by result step.
    const narrate = session.harness === "claude-code" ? claudeTextBeforeTool : session.harness === "codex" ? codexTextBeforeTool : undefined;
    const startId = ev.kind === "tool_start" && !(session.harness === "codex" && ev.tool?.use_id?.startsWith("exec-")) ? ev.tool?.use_id : undefined;
    const narrateId = narrate && !ev.agent ? (startId ?? step?.use_id) : undefined;
    if (narrate && narrateId && !store.hasNarration(session.session_id, narrateId)) {
      void retry(() => narrate(transcript, narrateId)).then((t) => t && store.setNarration(session.session_id, narrateId, t));
    }
    if (step && session.harness === "antigravity" && step.step_index !== undefined && !ev.agent) {
      const key = agyStepKey(step.step_index);
      const idx = step.step_index;
      if (!store.hasNarration(session.session_id, key)) void retry(() => agyTextBeforeStep(transcript, idx)).then((t) => t && store.setNarration(session.session_id, key, t));
    }
    // `/compact` is a turn of its own: its row can be written after the last poll, or after Stop.
    if (ev.kind === "stop" && session.harness === "antigravity") void retry(() => agyCompactions(session.session_id, transcript));
    if (!run) return;
    if (step && session.harness === "antigravity" && step.step_index !== undefined && !step.output) {
      const { run_id } = run;
      const { step_id, tool, step_index } = step;
      void retry(() => agyToolOutput(transcript, step_index, tool)).then((o) => o !== undefined && store.setStepOutput(session.session_id, run_id, step_id, o));
    }
    if (step && session.harness === "antigravity" && step.step_index !== undefined) {
      const { run_id } = run;
      const { step_id, step_index } = step;
      void retry(() => agyExecResult(transcript, step_index)).then((r) => r && store.setStepExit(session.session_id, run_id, step_id, r.exit_code, r.failed));
    }
    if (step && session.harness === "codex" && step.use_id?.startsWith("exec-")) {
      const { run_id } = run;
      const { step_id, use_id } = step;
      void retry(() => codexExecResult(transcript, use_id)).then((r) => r && store.setStepExit(session.session_id, run_id, step_id, r.exit_code, r.failed));
    }
    if (ev.kind === "stop" && !run.final_response) {
      const { run_id } = run;
      void retry(() => lastAssistantText(session.harness, transcript)).then((t) => t !== undefined && store.setFinalResponse(session.session_id, run_id, t));
    }
  };

  // Snapshots are restored only once this daemon owns the port: a duplicate daemon that hits
  // EADDRINUSE must not touch them (load and sweep delete expired ones). It runs synchronously
  // in the listen callback, so no request is handled before it ends, and before host_sync.
  const state = new SessionPersistence({ dir: path.join(cfg.home, "state"), store, log });
  persist = state;
  const restore = () => {
    let restored = 0;
    for (const rec of state.load()) if (store.restore(rec)) restored++;
    store.sweep(Date.now());
    for (const rec of store.all()) if (rec.harness === "antigravity" && rec.status === "working") pollAgy(rec.session_id);
    if (restored) log(`restored ${restored} session(s) from disk`);
  };

  let stopping = false;
  const server = http.createServer((req, res) => {
    const reply = (code: number, body = "") => {
      // While shutting down, don't keep the socket alive after this response: close() waits for it.
      res.writeHead(code, { "content-type": "text/plain", ...(stopping ? { connection: "close" } : {}) }).end(body);
    };
    if (req.method === "GET" && req.url === "/healthz") return reply(200, hub.connected ? "ok hub=connected" : "ok hub=disconnected");
    if (req.method !== "POST" || req.url !== "/ingest") return reply(404);
    const got = req.headers[INGEST_TOKEN_HEADER];
    if (typeof got !== "string" || !tokensEqual(got, token)) return reply(401);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_INGEST_BYTES) {
        reply(413);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      // Reply first: the hook is waiting with a 300 ms budget.
      let ev: HookEvent;
      try {
        ev = HookEvent.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        return reply(400);
      }
      reply(202);
      try {
        ingest(ev);
      } catch (e) {
        log(`dropped event for session ${ev.session_id}: ${(e as Error).message}`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Hardcoded loopback.
    server.listen(cfg.port, "127.0.0.1", () => {
      try {
        restore();
        resolve();
      } catch (e) {
        state.discard();
        for (const t of agyPollers.values()) clearTimeout(t);
        agyPollers.clear();
        server.close();
        reject(e);
      }
    });
  });
  const port = (server.address() as { port: number }).port;
  log(`ingest listening on 127.0.0.1:${port}; host_name=${cfg.hostName}; search=${ctx.rgPath ? "rg" : "node"}`);
  hub.start();
  const sweeper = setInterval(() => store.sweep(Date.now()), 10 * 60_000);
  sweeper.unref();

  return {
    store,
    hub,
    server,
    port,
    close: async () => {
      for (const t of agyPollers.values()) clearTimeout(t);
      agyPollers.clear();
      clearInterval(sweeper);
      stopping = true;
      state.flushAll(); // pending snapshots reach disk first, whatever happens next
      hub.stop();
      // Stop accepting, drop idle keep-alive sockets, and let an in-flight /ingest finish (bounded,
      // so the final write below always happens before the CLI's exit deadline).
      const closed = new Promise<void>((r) => server.close(() => r()));
      server.closeIdleConnections?.();
      let timer: NodeJS.Timeout | undefined;
      const drained = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 2000)))]);
      clearTimeout(timer);
      if (!drained) server.closeAllConnections?.();
      state.close(); // writes what drained requests changed, then ignores later changes
    },
  };
}
