import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { INGEST_TOKEN_HEADER, type HookEvent } from "@periscope/shared/protocol";
import { type RunningDaemon, startDaemon } from "../src/index.ts";
import { SESSION_FILE, SessionPersistence, runFileName, sessionDirName } from "../src/persist.ts";
import { activityOf, LIMITS, SessionStore } from "../src/session-store.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-persist-")));
const cwd = path.join(tmp, "proj");
fs.mkdirSync(cwd);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
const newStateDir = () => path.join(tmp, `state-${++n}`);
const T = Date.now();
const SECRET = ["ghp", "_", "a".repeat(36)].join("");

const ev = (e: Partial<HookEvent> & Pick<HookEvent, "kind">): HookEvent => ({ harness: "claude-code", session_id: "s1", cwd, ts: T, ...e });
const result = (name: string, use_id: string | undefined, input: unknown, output: unknown = "ok", ts = T) =>
  ev({ kind: "tool_result", ts, tool: { name, use_id, input, output, is_error: false } });

function make(dir: string, flushMs = 60_000, log: (m: string) => void = () => {}) {
  let p: SessionPersistence | undefined;
  const store = new SessionStore({
    hostName: "h",
    onChange: (c) => c.type === "remove" && p?.remove(c.session_id),
    onDirty: (id, runs, urgent) => p?.markDirty(id, runs, urgent),
  });
  const persist = new SessionPersistence({ dir, store, flushMs, log });
  p = persist;
  return { store, persist };
}

function reload(dir: string, log?: (m: string) => void) {
  const m = make(dir, 60_000, log);
  for (const rec of m.persist.load()) m.store.restore(rec);
  return m;
}

const sdir = (dir: string, id = "s1") => path.join(dir, sessionDirName(id));
const ino = (f: string) => fs.statSync(f).ino;

describe("SessionPersistence", () => {
  it("round-trips runs, steps, narration and final response; run ids and done ids carry on", () => {
    const dir = newStateDir();
    const { store } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "fix the test" }));
    store.ingest(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "t1", input: { command: "npm test" }, is_error: false } }));
    store.setNarration("s1", "t1", "Running the tests first.");
    store.ingest(result("Bash", "t1", { command: "npm test" }, { stdout: "FAIL", stderr: "" }));
    store.ingest(ev({ kind: "stop", final_response: "Fixed." })); // urgent: written at once
    const before = store.get("s1")!;

    const { store: st2 } = reload(dir);
    const rec = st2.get("s1")!;
    expect(rec.runs).toEqual(before.runs);
    expect(rec.runs[0]!.steps[0]!.narration?.text).toBe("Running the tests first.");
    expect(rec).toMatchObject({ status: "idle", cwd, project: "proj", pairing_token: before.pairing_token, run_seq: 1, done_ids: ["t1"] });
    expect(st2.hasNarration("s1", "t1")).toBe(true);
    st2.ingest(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "t1", input: {}, is_error: false } })); // late duplicate start
    expect(rec.in_flight.size).toBe(0);
    st2.ingest(ev({ kind: "user_prompt", prompt: "next" }));
    expect(rec.runs.map((r) => r.run_id)).toEqual(["r1", "r2"]);
  });

  it("writes a file per run and per page, and rewrites only what changed", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    for (const p of ["a", "b"]) {
      store.ingest(ev({ kind: "user_prompt", prompt: p }));
      store.ingest(ev({ kind: "stop" }));
    }
    const r1 = path.join(sdir(dir), runFileName("r1"));
    const sess = path.join(sdir(dir), SESSION_FILE);
    const [r1Ino, sessIno] = [ino(r1), ino(sess)];
    store.ingest(ev({ kind: "user_prompt", prompt: "c" }));
    store.ingest(result("Read", "u1", { file_path: `${cwd}/x.ts` }));
    expect(fs.existsSync(path.join(sdir(dir), runFileName("r3")))).toBe(false); // throttled
    persist.flushAll();
    expect(fs.existsSync(path.join(sdir(dir), runFileName("r3")))).toBe(true);
    expect(ino(r1)).toBe(r1Ino);
    expect(ino(sess)).not.toBe(sessIno);
    expect(JSON.parse(fs.readFileSync(sess, "utf8"))).toMatchObject({ version: 2, session_id: "s1", run_ids: ["r1", "r2", "r3"], run_seq: 3, run_count: 3, last_prompt_preview: "c" });

    // A full page stays as it is while the run goes on.
    for (let i = 2; i <= 201; i++) store.ingest(result("Read", `u${i}`, { file_path: `${cwd}/x.ts` }));
    persist.flushAll();
    const page = (p: number) => path.join(sdir(dir), runFileName(`r3.${p}`));
    const [p1, p2] = [ino(page(1)), ino(page(2))];
    store.ingest(result("Read", "u202", { file_path: `${cwd}/x.ts` }));
    persist.flushAll();
    expect(ino(page(1))).toBe(p1);
    expect(ino(page(2))).not.toBe(p2);
    expect(JSON.parse(fs.readFileSync(page(2), "utf8")).steps.map((s: any) => s.step_id)).toEqual([201, 202]);
    expect(reload(dir).store.get("s1")!.runs).toEqual(store.get("s1")!.runs);
  });

  it("throttles ordinary changes, writes at once on Stop and SessionEnd", async () => {
    const dir = newStateDir();
    const { store } = make(dir, 30);
    const sess = path.join(sdir(dir), SESSION_FILE);
    store.ingest(ev({ kind: "user_prompt", prompt: "go" }));
    expect(fs.existsSync(sess)).toBe(false);
    await new Promise((r) => setTimeout(r, 120));
    expect(JSON.parse(fs.readFileSync(sess, "utf8")).status).toBe("working");
    store.ingest(ev({ kind: "stop" }));
    expect(JSON.parse(fs.readFileSync(sess, "utf8")).status).toBe("idle");
    store.ingest(ev({ kind: "session_end" }));
    expect(JSON.parse(fs.readFileSync(sess, "utf8")).status).toBe("ended");
  });

  it("persists late transcript enrichment (output, exit code, final response)", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    store.ingest(ev({ harness: "codex", kind: "user_prompt", prompt: "x" }));
    store.ingest(ev({ harness: "codex", kind: "tool_result", tool: { name: "Bash", use_id: "exec-1", input: { command: "make" }, output: "", is_error: false } }));
    store.ingest(ev({ harness: "codex", kind: "stop" }));
    store.setStepOutput("s1", "r1", 1, "late output");
    store.setStepExit("s1", "r1", 1, 2, true);
    store.setFinalResponse("s1", "r1", "late answer");
    persist.flushAll();
    const run = reload(dir).store.get("s1")!.runs[0]!;
    expect(run.final_response).toBe("late answer");
    expect(run.steps[0]).toMatchObject({ output: "late output", exit_code: 2, is_error: true });
  });

  it("restores live state without guessing: running calls become unknown, async questions and since are kept", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    const s = (e: Partial<HookEvent> & Pick<HookEvent, "kind">) => store.ingest(ev({ harness: "codex", ...e }));
    s({ kind: "user_prompt", prompt: "x" });
    s({ kind: "tool_start", ts: T + 1, tool: { name: "Bash", use_id: "c1", input: { command: "sleep 999" }, is_error: false } });
    s({ kind: "tool_start", ts: T + 2, tool: { name: "request_user_input_async", use_id: "q1", input: { questions: [{ title: "Pick one?" }] }, is_error: false } });
    s({ kind: "tool_result", ts: T + 3, tool: { name: "request_user_input_async", use_id: "q1", input: {}, output: '{"accepted":true}', is_error: false } });
    s({ kind: "compact", ts: T + 4, compact: { phase: "start", trigger: "auto" } });
    persist.flushAll();

    const rec = reload(dir).store.get("s1")!;
    expect(rec.in_flight.get("c1")).toMatchObject({ state: "unknown", since: T + 1 });
    expect(rec.in_flight.get("q1")).toMatchObject({ state: "running", awaiting_reply: true, since: T + 2 });
    expect(rec.compacting).toMatchObject({ trigger: "auto", since: T + 4, state: "unknown" });
    expect(rec.status).toBe("working");
    expect(activityOf({ ...rec, in_flight: new Map() })).toMatchObject({ kind: "compacting", state: "unknown", since: T + 4 });
  });

  it("clears restored live state only on real events", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "x" }));
    store.ingest(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "c1", input: {}, is_error: false } }));
    store.ingest(ev({ kind: "tool_start", tool: { name: "Read", use_id: "c2", input: {}, is_error: false } }));
    persist.flushAll();
    const st = reload(dir).store;
    const rec = st.get("s1")!;
    st.ingest(result("Bash", "c1", {}));
    expect([...rec.in_flight.keys()]).toEqual(["c2"]);
    st.ingest(ev({ kind: "stop" }));
    expect(rec.in_flight.size).toBe(0);
    expect(rec.status).toBe("idle");
  });

  it("deletes run files over the run limit and the session dir on eviction", () => {
    const dir = newStateDir();
    const { store } = make(dir);
    for (let i = 0; i <= LIMITS.runsPerSession; i++) {
      store.ingest(ev({ kind: "user_prompt", prompt: `p${i}` }));
      store.ingest(ev({ kind: "stop" }));
    }
    const files = fs.readdirSync(sdir(dir)).filter((f) => f.startsWith("run-"));
    expect(files).toHaveLength(LIMITS.runsPerSession);
    expect(files).not.toContain(runFileName("r1"));
    store.ingest(ev({ kind: "session_end" }));
    store.sweep(T + LIMITS.endedEvictMs + 1);
    expect(fs.existsSync(sdir(dir))).toBe(false);
  });

  it("load skips other schema versions (untouched), damaged files and vanished cwds; removes expired snapshots", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    const gone = path.join(tmp, "gone");
    fs.mkdirSync(gone);
    store.ingest(ev({ session_id: "keep", kind: "user_prompt", prompt: "ok" }));
    store.ingest(ev({ session_id: "nocwd", cwd: gone, kind: "user_prompt", prompt: "x" }));
    store.ingest(ev({ session_id: "old", kind: "user_prompt", prompt: "x", ts: T - LIMITS.endedEvictMs - 60_000 }));
    persist.flushAll();
    fs.rmSync(gone, { recursive: true });
    fs.mkdirSync(path.join(dir, "future"));
    fs.writeFileSync(path.join(dir, "future", SESSION_FILE), JSON.stringify({ version: 3, session_id: "future" }));
    fs.mkdirSync(path.join(dir, "broken"));
    fs.writeFileSync(path.join(dir, "broken", SESSION_FILE), "{not json");
    fs.mkdirSync(path.join(dir, "brokenold"));
    fs.writeFileSync(path.join(dir, "brokenold", SESSION_FILE), "{not json");
    const old = new Date(T - LIMITS.endedEvictMs - 60_000);
    fs.utimesSync(path.join(dir, "brokenold"), old, old);

    const logs: string[] = [];
    const { store: st } = reload(dir, (m) => logs.push(m));
    expect(st.all().map((r) => r.session_id)).toEqual(["keep"]);
    expect(fs.readFileSync(path.join(dir, "future", SESSION_FILE), "utf8")).toContain('"version":3');
    expect(fs.existsSync(path.join(dir, "broken"))).toBe(true);
    expect(fs.existsSync(sdir(dir, "nocwd"))).toBe(true); // may come back (e.g. a remount)
    expect(fs.existsSync(sdir(dir, "old"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "brokenold"))).toBe(false);
    expect(logs.join("\n")).toMatch(/future.*schema version 3/);
  });

  it("skips a damaged run file but keeps the rest of the session", () => {
    const dir = newStateDir();
    const { store } = make(dir);
    for (const p of ["a", "b"]) {
      store.ingest(ev({ kind: "user_prompt", prompt: p }));
      store.ingest(ev({ kind: "stop" }));
    }
    fs.writeFileSync(path.join(sdir(dir), runFileName("r1")), JSON.stringify({ version: 1, session_id: "s1", run: { run_id: "r1" } }));
    const rec = reload(dir).store.get("s1")!;
    expect(rec.runs.map((r) => r.run_id)).toEqual(["r2"]);
    expect(rec.run_seq).toBe(2);
  });

  it("after an unreadable page, keeps the steps that follow it, without gaps", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "a" }));
    for (let i = 1; i <= 450; i++) store.ingest(result("Bash", `t${i}`, { command: `c${i}` }));
    persist.flushAll();
    fs.writeFileSync(path.join(sdir(dir), runFileName("r1.2")), "{cut off");
    const logs: string[] = [];
    const run = reload(dir, (m) => logs.push(m)).store.get("s1")!.runs[0]!;
    expect(run).toMatchObject({ dropped_steps: 400, last_step: 450 });
    expect(run.steps.map((s) => s.step_id)).toEqual(Array.from({ length: 50 }, (_, i) => 401 + i));
    expect(logs.join("\n")).toContain("run r1.2 unreadable");
  });

  it("loads steps written after the run file (crash between the two writes)", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "a" }));
    store.ingest(result("Bash", "t1", { command: "one" }));
    persist.flushAll();
    const head = fs.readFileSync(path.join(sdir(dir), runFileName("r1")), "utf8");
    store.ingest(result("Bash", "t2", { command: "two" }));
    persist.flushAll();
    fs.writeFileSync(path.join(sdir(dir), runFileName("r1")), head);
    const st = reload(dir).store;
    expect(st.get("s1")!.runs[0]!).toMatchObject({ last_step: 2, dropped_steps: 0 });
    expect(st.ingest(result("Bash", "t3", { command: "three" })).step!.step_id).toBe(3);
  });

  describe("version 1 snapshots", () => {
    /** Rewrite a session as releases before run pages wrote it: each run in one file, with its last 200 steps. */
    function downgrade(dir: string, store: SessionStore) {
      const d = sdir(dir);
      for (const f of fs.readdirSync(d)) if (f.startsWith("run-")) fs.rmSync(path.join(d, f));
      for (const { last_step, ...r } of store.get("s1")!.runs) {
        const steps = r.steps.slice(-200);
        fs.writeFileSync(path.join(d, runFileName(r.run_id)), JSON.stringify({ version: 1, session_id: "s1", run: { ...r, steps, dropped_steps: last_step - steps.length } }));
      }
      const { run_count: _c, last_prompt_preview: _p, ...sess } = JSON.parse(fs.readFileSync(path.join(d, SESSION_FILE), "utf8"));
      fs.writeFileSync(path.join(d, SESSION_FILE), JSON.stringify({ ...sess, version: 1 }));
    }
    const versions = (dir: string) =>
      Object.fromEntries(fs.readdirSync(sdir(dir)).sort().map((f) => [f, JSON.parse(fs.readFileSync(path.join(sdir(dir), f), "utf8")).version]));
    function seed() {
      const dir = newStateDir();
      const { store, persist } = make(dir);
      store.ingest(ev({ kind: "user_prompt", prompt: "a" }));
      store.ingest(result("Bash", "a1", { command: "first" }));
      store.ingest(ev({ kind: "stop", final_response: "A" }));
      store.ingest(ev({ kind: "user_prompt", prompt: "b" }));
      for (let i = 1; i <= 450; i++) store.ingest(result("Bash", `t${i}`, { command: `c${i}` }));
      persist.flushAll();
      downgrade(dir, store);
      return dir;
    }

    it("load as they are, and stay version 1 until the session changes", () => {
      const dir = seed();
      const before = fs.readFileSync(path.join(sdir(dir), runFileName("r2")), "utf8");
      const { store, persist } = reload(dir);
      persist.flushAll();
      expect(fs.readFileSync(path.join(sdir(dir), runFileName("r2")), "utf8")).toBe(before);
      expect(versions(dir)).toEqual({ "run-r1.json": 1, "run-r2.json": 1, "session.json": 1 });
      expect(store.get("s1")!.runs[1]!).toMatchObject({ dropped_steps: 250, last_step: 450 });
    });

    it("are rewritten run by run as version 2 on the first change, losing nothing", () => {
      const dir = seed();
      const { store, persist } = reload(dir);
      expect(store.ingest(result("Bash", "t451", { command: "c451" })).step!.step_id).toBe(451);
      persist.flushAll();
      // r1 did not change: still version 1 in a version 2 session, and both load.
      expect(versions(dir)).toEqual({ "run-r1.json": 1, "run-r2.2.json": 2, "run-r2.3.json": 2, "run-r2.json": 2, "session.json": 2 });
      const rec = reload(dir).store.get("s1")!;
      expect(rec.runs).toEqual(store.get("s1")!.runs);
      expect(rec.runs[1]!.steps.map((s) => s.step_id)).toEqual(Array.from({ length: 201 }, (_, i) => 251 + i));
      expect(rec.runs[0]).toMatchObject({ prompt: "a", final_response: "A", last_step: 1 });
    });

    it("load after a crash halfway through that rewrite", () => {
      const dir = seed();
      const v1 = fs.readFileSync(path.join(sdir(dir), SESSION_FILE), "utf8");
      const { store, persist } = reload(dir);
      store.ingest(result("Bash", "t451", { command: "c451" }));
      persist.flushAll();
      fs.writeFileSync(path.join(sdir(dir), SESSION_FILE), v1); // runs already rewritten, session.json not yet
      expect(reload(dir).store.get("s1")!.runs).toEqual(store.get("s1")!.runs);
    });
  });

  it("writes trimmed pages, deletes the files of dropped ones, and restores both", () => {
    const dir = newStateDir();
    let p: SessionPersistence | undefined;
    const limits = { sessionBytes: 1_500_000, totalBytes: 1e9 };
    const store = new SessionStore({ hostName: "h", limits, onDirty: (id, parts, urgent) => p?.markDirty(id, parts, urgent) });
    p = new SessionPersistence({ dir, store, flushMs: 60_000 });
    store.ingest(ev({ kind: "user_prompt", prompt: "a" }));
    for (let i = 1; i <= 650; i++) store.ingest(result("Bash", `t${i}`, { command: `c${i}` }, "x".repeat(3000)));
    p.flushAll();
    const run = store.get("s1")!.runs[0]!;
    expect(run.steps[0]).toMatchObject({ step_id: 1, details_dropped: true });
    const rec = reload(dir).store.get("s1")!;
    expect(rec.runs[0]!.steps).toEqual(run.steps);
    expect(rec.bytes).toBe(store.get("s1")!.bytes);

    // A lower limit at the next start: even timeline lines don't fit, so whole pages go.
    const { persist: p2 } = make(dir);
    let p3: SessionPersistence | undefined;
    const small = new SessionStore({ hostName: "h", limits: { sessionBytes: 200_000, totalBytes: 1e9 }, onDirty: (id, parts, urgent) => p3?.markDirty(id, parts, urgent) });
    p3 = new SessionPersistence({ dir, store: small, flushMs: 60_000 });
    for (const r of p2.load()) small.restore(r);
    p3.flushAll();
    expect(small.get("s1")!.runs[0]!).toMatchObject({ dropped_steps: 600, last_step: 650 });
    expect(fs.readdirSync(sdir(dir)).sort()).toEqual(["run-r1.4.json", "run-r1.json", "session.json"]);
    expect(reload(dir).store.get("s1")!.runs[0]!.steps).toHaveLength(50);
  });

  it("redacts again on load (a snapshot from an older release may hold text newer patterns catch)", () => {
    const dir = newStateDir();
    const { store } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "p" }));
    store.ingest(result("Bash", "c1", { command: "x" }, "out"));
    store.ingest(ev({ kind: "stop", final_response: "done" })); // urgent write
    const runFile = path.join(sdir(dir), runFileName("r1"));
    const doc = JSON.parse(fs.readFileSync(runFile, "utf8"));
    doc.run.prompt = `use ${SECRET}`;
    doc.run.final_response = SECRET;
    const pageFile = path.join(sdir(dir), runFileName("r1.1"));
    const pageDoc = JSON.parse(fs.readFileSync(pageFile, "utf8"));
    Object.assign(pageDoc.steps[0], { input: { command: `echo ${SECRET}` }, output: SECRET, line: SECRET, narration: { text: SECRET, truncated: false } });
    fs.writeFileSync(pageFile, JSON.stringify(pageDoc));
    fs.writeFileSync(runFile, JSON.stringify(doc));
    const sessFile = path.join(sdir(dir), SESSION_FILE);
    const sess = JSON.parse(fs.readFileSync(sessFile, "utf8"));
    sess.branch = SECRET;
    sess.subagents = [{ id: "a1", type: SECRET, started_at: T, steps: 0, errors: 0, last_tool: SECRET, last_ts: T, last_message: SECRET }];
    sess.in_flight = [{ key: "k1", tool: "Bash", line: SECRET, since: T, state: "running", question: [{ question: SECRET }], narration: { text: SECRET, truncated: false } }];
    sess.narrations = [["k1", { text: SECRET, truncated: false }]];
    sess.compacting = { trigger: SECRET, instructions: SECRET, since: T };
    fs.writeFileSync(sessFile, JSON.stringify(sess));

    const rec = reload(dir).store.get("s1")!;
    const all = JSON.stringify({ runs: rec.runs, branch: rec.branch, in_flight: [...rec.in_flight.values()], subagents: [...rec.subagents.values()], narrations: [...rec.narrations], compacting: rec.compacting });
    expect(all).not.toContain(SECRET);
    expect(all).toContain("[REDACTED]");
  });

  it("keeps state private: 0700 dirs, 0600 files, hashed dir names for odd ids, no symlinked state dir", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    const odd = "../../escape/x";
    store.ingest(ev({ session_id: odd, kind: "user_prompt", prompt: "x" }));
    store.ingest(ev({ session_id: odd, kind: "stop" }));
    const name = sessionDirName(odd);
    expect(name).toMatch(/^h\.[0-9a-f]{64}$/);
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.existsSync(path.join(tmp, "escape"))).toBe(false);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o700);
    for (const f of fs.readdirSync(path.join(dir, name))) expect(fs.statSync(path.join(dir, name, f)).mode & 0o777).toBe(0o600);
    expect(reload(dir).store.get(odd)?.runs).toHaveLength(1);
    persist.close();

    const target = path.join(tmp, `elsewhere-${n}`);
    fs.mkdirSync(target);
    const link = newStateDir();
    fs.symlinkSync(target, link);
    const logs: string[] = [];
    const m = make(link, 60_000, (l) => logs.push(l));
    expect(m.persist.load()).toEqual([]);
    m.store.ingest(ev({ kind: "user_prompt", prompt: "x" }));
    m.store.ingest(ev({ kind: "stop" }));
    expect(fs.readdirSync(target)).toEqual([]);
    expect(logs.join("\n")).toMatch(/not a directory/);
    // Eviction never deletes through the symlink either (remove(), and a write for a gone session).
    fs.mkdirSync(path.join(target, "s1"));
    fs.mkdirSync(path.join(target, "gone"));
    m.persist.remove("s1");
    m.persist.markDirty("gone", [], true);
    expect(fs.readdirSync(target).sort()).toEqual(["gone", "s1"]);
  });

  it("a daemon that fails to bind (another one is running) never touches snapshots", async () => {
    const home = path.join(tmp, "home-dup");
    fs.mkdirSync(home, { mode: 0o700 });
    // Load would delete the expired one, and the start-up sweep would mark the stale one ended.
    const seed = make(path.join(home, "state"));
    seed.store.ingest(ev({ session_id: "stale", kind: "user_prompt", prompt: "x", ts: Date.now() - LIMITS.staleAfterMs - 60_000 }));
    seed.store.ingest(ev({ session_id: "expired", kind: "user_prompt", prompt: "x", ts: Date.now() - LIMITS.endedEvictMs - 60_000 }));
    seed.persist.close();
    const sess = path.join(home, "state", "stale", SESSION_FILE);
    const before = fs.readFileSync(sess, "utf8");
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (blocker.address() as net.AddressInfo).port;
      await expect(startDaemon({ HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: String(port), PERISCOPE_HOME: home, HOST_NAME: "t" }, () => {})).rejects.toThrow(/EADDRINUSE/);
      expect(fs.existsSync(path.join(home, "state", "expired", SESSION_FILE))).toBe(true);
      expect(fs.readFileSync(sess, "utf8")).toBe(before);
    } finally {
      blocker.close();
    }
  });

  it("close() writes pending changes and ignores later ones", () => {
    const dir = newStateDir();
    const { store, persist } = make(dir);
    store.ingest(ev({ kind: "user_prompt", prompt: "pending" }));
    persist.close();
    expect(reload(dir).store.get("s1")!.runs[0]!.prompt).toBe("pending");
    store.ingest(ev({ kind: "stop" }));
    expect(reload(dir).store.get("s1")!.status).toBe("working");
    persist.remove("s1");
    expect(fs.existsSync(sdir(dir))).toBe(true);
  });
});

describe("daemon restart", () => {
  let d: RunningDaemon | undefined;
  afterEach(async () => {
    await d?.close();
    d = undefined;
  });

  it("restores sessions from ~/.periscope/state before serving, and flushes on close()", async () => {
    const home = path.join(tmp, "home");
    const env = { HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: "0", PERISCOPE_HOME: home, HOST_NAME: "testhost" };
    d = await startDaemon(env, () => {});
    const token = fs.readFileSync(path.join(home, "ingest-token"), "utf8").trim();
    const post = (e: HookEvent) =>
      fetch(`http://127.0.0.1:${d!.port}/ingest`, { method: "POST", headers: { "content-type": "application/json", [INGEST_TOKEN_HEADER]: token }, body: JSON.stringify(e) });
    expect((await post(ev({ kind: "user_prompt", prompt: "before restart" }))).status).toBe(202);
    expect((await post(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "b1", input: { command: "sleep 9" }, is_error: false } }))).status).toBe(202);
    const token1 = d.store.get("s1")!.pairing_token;
    await d.close(); // nothing urgent happened: only close() writes it
    d = await startDaemon(env, () => {});
    const rec = d.store.get("s1")!;
    expect(rec.runs[0]!.prompt).toBe("before restart");
    expect(rec.pairing_token).toBe(token1);
    expect(rec.in_flight.get("b1")).toMatchObject({ state: "unknown" });
    expect(fs.statSync(path.join(home, "state")).mode & 0o777).toBe(0o700);
  });

  it("close() lets an in-flight /ingest finish and persists it", async () => {
    const home = path.join(tmp, "home-drain");
    d = await startDaemon({ HUB_WS_URL: "ws://127.0.0.1:1/ws/agent", DAEMON_PORT: "0", PERISCOPE_HOME: home, HOST_NAME: "t" }, () => {});
    const token = fs.readFileSync(path.join(home, "ingest-token"), "utf8").trim();
    const body = JSON.stringify(ev({ session_id: "late", kind: "user_prompt", prompt: "arrived during shutdown" }));
    const req = http.request({
      host: "127.0.0.1",
      port: d.port,
      method: "POST",
      path: "/ingest",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), [INGEST_TOKEN_HEADER]: token },
    });
    const status = new Promise<number>((r) => req.on("response", (m) => (m.resume(), r(m.statusCode!))));
    req.write(body.slice(0, 10)); // headers + part of the body: the request is now in progress
    await new Promise((r) => setTimeout(r, 50));
    const closing = d.close();
    d = undefined;
    const t0 = Date.now();
    req.end(body.slice(10));
    expect(await status).toBe(202);
    await closing;
    expect(Date.now() - t0).toBeLessThan(1000); // the client's keep-alive socket doesn't hold shutdown
    expect(JSON.parse(fs.readFileSync(path.join(home, "state", "late", runFileName("r1")), "utf8")).run.prompt).toBe("arrived during shutdown");
  });
});
