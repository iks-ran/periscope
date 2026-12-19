/**
 * `periscope daemon` as a subprocess: SIGTERM/SIGINT (systemd stop/restart, Ctrl-C) write the
 * pending session snapshots before exit, even when the throttled write hasn't fired yet.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { INGEST_TOKEN_HEADER } from "@periscope/shared/protocol";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/periscope.ts");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-cli-daemon-")));
const project = path.join(tmp, "proj");
fs.mkdirSync(project);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function startCli(home: string): Promise<{ p: ChildProcess; port: number; exited: Promise<number | null> }> {
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "daemon"], {
    env: { PATH: process.env.PATH ?? "", HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: "0", PERISCOPE_HOME: home, HOST_NAME: "t" },
  });
  const exited = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
  return new Promise((resolve, reject) => {
    let err = "";
    const t = setTimeout(() => reject(new Error(`daemon did not start: ${err}`)), 10_000);
    p.stderr!.on("data", (d) => {
      err += d;
      const m = /ingest listening on 127\.0\.0\.1:(\d+)/.exec(err);
      if (m) {
        clearTimeout(t);
        resolve({ p, port: Number(m[1]), exited });
      }
    });
  });
}

describe("periscope daemon signals", () => {
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`${sig} flushes pending snapshots and exits 0`, async () => {
      const home = path.join(tmp, `home-${sig}`);
      const { p, port, exited } = await startCli(home);
      const token = fs.readFileSync(path.join(home, "ingest-token"), "utf8").trim();
      const body = { harness: "claude-code", kind: "user_prompt", session_id: "sig1", cwd: project, ts: Date.now(), prompt: `before ${sig}` };
      const res = await fetch(`http://127.0.0.1:${port}/ingest`, { method: "POST", headers: { "content-type": "application/json", [INGEST_TOKEN_HEADER]: token }, body: JSON.stringify(body) });
      expect(res.status).toBe(202);
      const runFile = path.join(home, "state", "sig1", "run-r1.json");
      expect(fs.existsSync(runFile)).toBe(false); // still inside the write throttle
      p.kill(sig);
      expect(await exited).toBe(0);
      expect(JSON.parse(fs.readFileSync(runFile, "utf8"))).toMatchObject({ version: 2, session_id: "sig1", run: { run_id: "r1", prompt: `before ${sig}` } });
    }, 15_000);
  }
});
