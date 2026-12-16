/**
 * `periscope sessions | view | expand` as a subprocess, against snapshots written by the
 * daemon's persistence layer: works without any daemon running and exits with the right code.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SessionPersistence } from "@periscope/daemon/persist";
import { SessionStore } from "@periscope/daemon/session-store";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/periscope.ts");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-cli-local-")));
const project = path.join(tmp, "proj");
const home = path.join(tmp, "ph");
fs.mkdirSync(project);
fs.mkdirSync(home);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ID = "0f2c9b1e-6a43-4d7e-9a51-3c2b7d8e9f10";

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    cwd: project,
    env: { PATH: process.env.PATH ?? "", HOME: tmp, PERISCOPE_HOME: home }, // no daemon, no token
    encoding: "utf8",
    timeout: 15_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("periscope local audit commands", () => {
  it("reads the daemon's snapshots with no daemon running", () => {
    expect(cli("sessions").err).toContain("no session snapshots at"); // nothing written yet

    let p: SessionPersistence | undefined;
    const store = new SessionStore({ hostName: "t", onDirty: (id, runs, urgent) => p?.markDirty(id, runs, urgent) });
    p = new SessionPersistence({ dir: path.join(home, "state"), store });
    const ev = { harness: "codex" as const, session_id: ID, cwd: project, ts: Date.now() };
    store.ingest({ ...ev, kind: "user_prompt", prompt: "add a flag" });
    store.ingest({ ...ev, kind: "tool_result", tool: { name: "Bash", use_id: "c1", input: { command: "git diff" }, output: "diff --git a/x b/x", is_error: false } });
    store.ingest({ ...ev, kind: "stop", final_response: "Added --verbose." }); // written at once
    expect(fs.existsSync(path.join(home, "ingest-token"))).toBe(false);

    const list = cli("sessions", "--json");
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out).sessions).toMatchObject([{ session_id: ID, harness: "codex", relation: "same dir", run_count: 1 }]);

    const view = cli("view");
    expect(view.code).toBe(0);
    expect(view.out).toContain(`Session ${ID} · codex · proj · idle`);
    expect(view.out).toContain('#1 Bash  "git diff"');
    expect(view.out).toContain("Final response:\n  Added --verbose.");

    const step = cli("expand", "0f2c", "r1", "1");
    expect(step.code).toBe(0);
    expect(step.out).toContain("diff --git a/x b/x");

    expect(cli("expand", "r1", "5")).toMatchObject({ code: 1 });
    expect(cli("view", "--nope").code).toBe(2);
    expect(cli("sessions", "--help")).toMatchObject({ code: 0, out: expect.stringContaining("usage:") });
  });
});
