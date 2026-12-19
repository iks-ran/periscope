/**
 * `periscope hook <harness> <Event>`: invoked by a coding harness's lifecycle hook.
 *
 * Contract (fail-open, never disturbs the harness):
 *  - prints ONLY what the harness requires on stdout (nothing for Claude Code / Codex),
 *  - never throws, never writes to stderr, always exits 0,
 *  - gives up on the daemon after BRIDGE_HOOK_TIMEOUT_MS (default 300 ms).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { omitImages } from "@periscope/shared/images";
import type { Harness } from "@periscope/shared/protocol";
import { ADAPTERS } from "./adapters.ts";

const DEFAULT_PORT = 47891; // keep in sync with DEFAULT_DAEMON_PORT (not imported: avoids loading zod)
const MAX_STDIN_BYTES = 8 * 1024 * 1024;
/** Large string fields are cut before sending; the daemon re-truncates to 64 KB AFTER redaction. */
const MAX_FIELD_CHARS = 512 * 1024;

export function periscopeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.PERISCOPE_HOME || path.join(os.homedir(), ".periscope");
}

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const b = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += b.length;
    if (total > MAX_STDIN_BYTES) break;
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Recursively cap long strings so one huge tool output can't make the POST slow. */
export function capStrings(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > MAX_FIELD_CHARS ? v.slice(0, MAX_FIELD_CHARS) : v;
  if (depth > 20 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => capStrings(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = capStrings(x, depth + 1);
  return out;
}

export interface HookIO {
  argv: string[];
  stdin: NodeJS.ReadableStream;
  stdout: { write(s: string): unknown };
  env: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Runs the hook; resolves when done. Never rejects. */
export async function runHook(io: HookIO): Promise<void> {
  const [harness, event] = io.argv;
  const adapter = harness ? ADAPTERS[harness as Harness] : undefined;
  if (!adapter || !event) return;
  try {
    const raw = await readStdin(io.stdin);
    const payload: unknown = JSON.parse(raw);
    if (!payload || typeof payload !== "object") return;
    const normalized = adapter.normalize(event, payload as Record<string, unknown>, (io.now ?? Date.now)());
    if (!normalized) return;
    // Before capping: a cut data URL would still be up to 512 KB of useless base64.
    if (normalized.tool) normalized.tool.output = omitImages(normalized.tool.output);
    await post(capStrings(normalized), io.env);
  } catch {
    // fail open
  } finally {
    const out = adapter.stdout(event);
    if (out) io.stdout.write(out);
  }
}

async function post(body: unknown, env: NodeJS.ProcessEnv): Promise<void> {
  const port = Number(env.DAEMON_PORT) || DEFAULT_PORT;
  const timeoutMs = Number(env.BRIDGE_HOOK_TIMEOUT_MS) || 300;
  let token = "";
  try {
    token = fs.readFileSync(path.join(periscopeHome(env), "ingest-token"), "utf8").trim();
  } catch {
    return; // daemon never ran on this machine: nothing to talk to
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-periscope-token": token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
  } catch {
    // daemon down or slow: ignore
  }
}
