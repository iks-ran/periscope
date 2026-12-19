/**
 * Local audit CLI (`periscope sessions | view | expand`): reads the daemon's snapshots from
 * disk, read-only; matches sessions by directory/repository; keeps live state as written.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { HookEvent } from "@periscope/shared/protocol";
import { gitCommonDir, plain, runLocalAudit } from "../src/local-audit.ts";
import { runFileName, SESSION_FILE, SessionPersistence, sessionDirName } from "../src/persist.ts";
import { SessionStore } from "../src/session-store.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-local-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const T = Date.now();
const SECRET = ["ghp", "_", "b".repeat(36)].join("");

/** A fake HOME with a git repo (plus a linked worktree), a subdir, and an unrelated project. */
function layout(name: string) {
  const home = path.join(tmp, name);
  const repo = path.join(home, "repo");
  const sub = path.join(repo, "packages", "x");
  const wt = path.join(home, "repo-wt");
  const other = path.join(home, "other");
  for (const d of [sub, path.join(repo, ".git", "worktrees", "wt"), wt, other]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "wt")}\n`);
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
  const ph = path.join(home, ".periscope");
  fs.mkdirSync(ph);
  return { home, repo, sub, wt, other, ph, state: path.join(ph, "state") };
}

function writer(stateDir: string) {
  let p: SessionPersistence | undefined;
  const store = new SessionStore({ hostName: "h", onDirty: (id, runs, urgent) => p?.markDirty(id, runs, urgent) });
  p = new SessionPersistence({ dir: stateDir, store, flushMs: 60_000 });
  return { store, persist: p };
}

type Ev = Partial<HookEvent> & Pick<HookEvent, "kind">;
const mk = (session_id: string, cwd: string, ts = T) => (e: Ev): HookEvent => ({ harness: "claude-code", session_id, cwd, ts, ...e });

function run(cmd: "sessions" | "view" | "expand", argv: string[], o: { cwd: string; home: string; ph?: string; env?: Record<string, string> }) {
  let out = "";
  let err = "";
  const code = runLocalAudit(cmd, argv, {
    env: { HOME: o.home, PERISCOPE_HOME: o.ph ?? path.join(o.home, ".periscope"), ...o.env },
    cwd: o.cwd,
    out: (s) => (out += s),
    err: (s) => (err += s),
    now: T + 5000,
  });
  return { code, out, err };
}

/** Every path under dir with its mode, size, mtime and content hash. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    const hash = st.isFile() ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") : "";
    out.push(`${path.relative(dir, p)} ${st.mode.toString(8)} ${st.size} ${st.mtimeMs} ${hash}`);
    if (st.isDirectory()) for (const n of fs.readdirSync(p).sort()) walk(path.join(p, n));
  };
  walk(dir);
  return out;
}

describe("gitCommonDir", () => {
  it("finds the shared git dir from a subdirectory and from a linked worktree", () => {
    const L = layout("git");
    const common = path.join(L.repo, ".git");
    expect(gitCommonDir(L.sub)).toBe(common);
    expect(gitCommonDir(L.wt)).toBe(common);
    expect(gitCommonDir(L.other)).toBeUndefined();
  });
});

describe("periscope sessions", () => {
  const L = layout("sessions");
  const { store, persist } = writer(L.state);
  const ids = { same: "session-same", sub: "session-sub", wt: "session-wt", home: "session-home", other: "session-other" };
  const cwds = { same: L.repo, sub: L.sub, wt: L.wt, home: L.home, other: L.other };
  let i = 0;
  for (const k of ["other", "home", "wt", "sub", "same"] as const) {
    const ev = mk(ids[k], cwds[k], T - 60_000 + ++i * 1000); // "same" is the newest
    store.ingest(ev({ kind: "user_prompt", prompt: `task in ${k}` }));
    store.ingest(ev({ kind: "stop", final_response: `done ${k}` }));
  }
  persist.flushAll();

  it("lists this directory, subdirectories, parents (not HOME) and the same repository, newest first", () => {
    const r = run("sessions", ["--json"], { cwd: L.repo, home: L.home });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.cwd).toBe(L.repo);
    expect(j.sessions.map((s: any) => [s.session_id, s.relation])).toEqual([
      ["session-same", "same dir"],
      ["session-sub", "subdir"],
      ["session-wt", "same repo"],
    ]);
    expect(j.other_sessions).toBe(2); // session-home (HOME is never a "parent dir") and s-other
    expect(j.sessions[0]).toMatchObject({ harness: "claude-code", status: "idle", run_count: 1, last_prompt_preview: "task in same", self: false });

    const fromSub = JSON.parse(run("sessions", ["--json"], { cwd: L.sub, home: L.home }).out);
    expect(fromSub.sessions.find((s: any) => s.session_id === "session-same").relation).toBe("parent dir");

    const all = JSON.parse(run("sessions", ["--all", "--json"], { cwd: L.repo, home: L.home }).out);
    expect(all.sessions).toHaveLength(5);
    expect(all.sessions.find((s: any) => s.session_id === "session-other").relation).toBeNull();
    expect(all.other_sessions).toBeUndefined();
  });

  it("prints a readable list and points at --all", () => {
    const r = run("sessions", [], { cwd: L.repo, home: L.home });
    expect(r.out).toContain(`Sessions recorded for ${L.repo}`);
    expect(r.out).toMatch(/\nsession-sa  claude-code  idle  repo  1 run  last event \d+s ago\n/); // shortest unique prefix
    expect(r.out).toContain(`where:    ${L.wt} (same repo)`);
    expect(r.out).toContain("2 more sessions in other directories: periscope sessions --all");
    const empty = path.join(L.home, "empty");
    fs.mkdirSync(empty);
    const none = run("sessions", [], { cwd: empty, home: L.home });
    expect(none.out).toContain(`No sessions recorded for ${empty}`);
  });

  it("marks the caller's own session (its id in the environment) and view skips it", () => {
    const env = { CLAUDE_CODE_SESSION_ID: "session-same" };
    const j = JSON.parse(run("sessions", ["--json"], { cwd: L.repo, home: L.home, env }).out);
    expect(j.sessions.map((s: any) => s.self)).toEqual([true, false, false]);
    expect(run("sessions", [], { cwd: L.repo, home: L.home, env }).out).toContain("(your own session)");

    const v = run("view", [], { cwd: L.repo, home: L.home, env });
    expect(v.code).toBe(0);
    expect(v.out).toContain("Session session-sub ·");
    expect(v.out).toContain("Picked the most recently active of 2 matching sessions. Others: session-w (claude-code, idle).");
    expect(v.out).toContain("Skipped as your own (its id is in your environment, possibly inherited from a parent agent): session-sa; name it to view it anyway.");
    expect(run("view", [], { cwd: L.repo, home: L.home }).out).toContain("Session session-same ·");
    // An explicit id may name any session, own or unrelated.
    expect(run("view", ["session-same"], { cwd: L.repo, home: L.home, env }).out).toContain("your own session");
    expect(run("view", ["session-other"], { cwd: L.repo, home: L.home }).out).toContain("done other");
    // Every matching session is "own" (e.g. ids inherited from parent agents): explain, don't guess.
    const allOwn = { A: "session-same", B: "session-sub", C: "session-wt" };
    const none = run("view", [], { cwd: L.repo, home: L.home, env: allOwn });
    expect(none.code).toBe(1);
    expect(none.err).toContain(`no other session with runs recorded for ${L.repo}. Skipped as your own`);
    expect(none.err).toContain("session-sa, session-su, session-w; name it to view it anyway.");
  });

  it("resolves id prefixes and rejects ambiguous or unknown ones", () => {
    expect(run("view", ["session-w"], { cwd: L.repo, home: L.home }).out).toContain("done wt");
    expect(run("view", ["ses"], { cwd: L.repo, home: L.home }).code).toBe(2); // fewer than 4 characters
    const many = run("expand", ["session-s", "r1", "1"], { cwd: L.repo, home: L.home });
    expect(many).toMatchObject({ code: 1, out: "" });
    expect(many.err).toContain('"session-s" matches 2 sessions (session-sa, session-su): give more of the id');
    const unknown = run("view", ["nope-nope"], { cwd: L.repo, home: L.home });
    expect(unknown).toMatchObject({ code: 1, out: "" });
    expect(unknown.err).toContain('no session matches "nope-nope"');
    expect(run("view", ["session-same", "r7"], { cwd: L.repo, home: L.home }).err).toContain("run r7 not found");
    expect(run("view", ["--bogus"], { cwd: L.repo, home: L.home }).code).toBe(2);
    expect(run("sessions", ["--max-chars", "5"], { cwd: L.repo, home: L.home }).code).toBe(2);
    expect(run("expand", ["r1", "1", "--max-chars", "999999"], { cwd: L.repo, home: L.home }).code).toBe(2);
    expect(run("view", ["--help"], { cwd: L.repo, home: L.home }).out).toContain("usage:");
  });
});

describe("periscope view / expand", () => {
  const L = layout("view");
  const { store, persist } = writer(L.state);
  const ev = mk("live-1", L.repo);
  store.ingest(ev({ kind: "user_prompt", prompt: "fix the failing test" }));
  store.ingest(ev({ kind: "tool_start", tool: { name: "Bash", use_id: "t1", input: { command: "npm test" }, is_error: false } }));
  store.setNarration("live-1", "t1", "Running the tests first.\nThen I'll read the failure.");
  store.ingest(ev({ kind: "tool_result", tool: { name: "Bash", use_id: "t1", input: { command: "npm test" }, output: { stdout: "FAIL x.test.ts\n" + "y".repeat(500), stderr: "" }, is_error: true } }));
  store.ingest(ev({ kind: "stop", final_response: "The test fails because of X." }));
  const later = mk("live-1", L.repo, T + 1000);
  store.ingest(later({ kind: "user_prompt", prompt: "now fix it" }));
  store.setNarration("live-1", "t2", "Rebuilding.");
  store.ingest(later({ kind: "tool_start", tool: { name: "Bash", use_id: "t2", input: { command: "npm run build" }, is_error: false } }));
  const questions = [{ question: "Which fix?", header: "Fix", options: [{ label: "A" }, { label: "B" }], multiSelect: false }];
  store.ingest(later({ kind: "tool_start", tool: { name: "AskUserQuestion", use_id: "q1", input: { questions }, is_error: false } }));
  persist.flushAll();
  const at = { cwd: L.repo, home: L.home };

  it("shows the latest run with narration, timeline and live state as written (running, not unknown)", () => {
    const r = run("view", [], at);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Session live-1 · claude-code · repo · working");
    expect(r.out).toMatch(/Snapshot written .*\(\d+s ago\); live state below is as of then\./);
    expect(r.out).toContain("Run r2 ·");
    expect(r.out).toContain("not ended");
    expect(r.out).toContain("Prompt:\n  now fix it");
    expect(r.out).toContain("In flight:");
    expect(r.out).toMatch(/- Bash +"npm run build".* · running since/);
    expect(r.out).toContain('    says: "Rebuilding."');
    expect(r.out).toContain('"question": "Which fix?"');
    expect(r.out).toContain("Final response:\n  (run not finished)");
    expect(r.out).toContain("Recent runs: r2 r1");
    expect(r.out).not.toContain("unknown");

    const j = JSON.parse(run("view", ["--json"], at).out);
    expect(j).toMatchObject({ session_id: "live-1", relation: "same dir", run_id: "r2", ended_at: null });
    expect(j.in_flight.map((e: any) => e.state)).toEqual(["running", "running"]);
    expect(j.saved_at).toBeGreaterThan(0);

    // The daemon restoring the same files after a restart may not assume the calls still run.
    const st2 = new SessionStore({ hostName: "h" });
    for (const rec of new SessionPersistence({ dir: L.state, store: st2 }).load()) st2.restore(rec);
    expect([...st2.get("live-1")!.in_flight.values()].map((e) => e.state)).toEqual(["unknown", "unknown"]);
  });

  it("shows an older run with its multi-line narration and final response", () => {
    const r = run("view", ["r1"], at);
    expect(r.code).toBe(0);
    expect(r.out).toContain('   says: "Running the tests first.\n  Then I\'ll read the failure."');
    expect(r.out).toContain("#1 Bash");
    expect(r.out).toContain("Final response:\n  The test fails because of X.");
    expect(r.out).not.toContain("In flight:");
    expect(run("view", ["live", "r1"], at).out).toBe(r.out);
  });

  it("expands one step; --max-chars cuts the shown text", () => {
    const r = run("expand", ["r1", "#1"], at);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Session live-1 · run r1 · step #1 · Bash · failed");
    expect(r.out).toContain("Says:\n  Running the tests first.\n  Then I'll read the failure.");
    expect(r.out).toContain('"command": "npm test"');
    expect(r.out).toContain("FAIL x.test.ts");
    expect(r.out).not.toContain("Truncated");
    const cut = run("expand", ["live-1", "r1", "1", "--max-chars=20"], at);
    expect(cut.out).toContain("(Truncated:");
    expect(cut.out).not.toContain("y".repeat(100));
    const j = JSON.parse(run("expand", ["r1", "1", "--json"], at).out);
    expect(j).toMatchObject({ session_id: "live-1", run_id: "r1", step_id: 1, tool: "Bash", is_error: true, truncated: false });
    expect(run("expand", ["r1", "9"], at).err).toContain("step 9 not found in r1");
  });

  it("redacts every text field again on load", () => {
    const M = layout("redact");
    const w = writer(M.state);
    const e = mk("sec-1", M.repo);
    w.store.ingest(e({ kind: "user_prompt", prompt: "harmless" }));
    w.store.ingest(e({ kind: "tool_result", tool: { name: "Bash", use_id: "t1", input: { command: "echo hi" }, output: "hi", is_error: false } }));
    w.store.ingest(e({ kind: "stop", final_response: "ok" }));
    w.persist.flushAll();
    // As if written by an older daemon whose patterns missed this secret.
    const rf = path.join(M.state, sessionDirName("sec-1"), runFileName("r1"));
    const doc = JSON.parse(fs.readFileSync(rf, "utf8"));
    doc.run.prompt = `deploy with ${SECRET}`;
    doc.run.final_response = `used ${SECRET}`;
    fs.writeFileSync(rf, JSON.stringify(doc));
    const pf = path.join(M.state, sessionDirName("sec-1"), runFileName("r1.1"));
    const pg = JSON.parse(fs.readFileSync(pf, "utf8"));
    Object.assign(pg.steps[0], { input: { command: `echo ${SECRET}` }, output: SECRET });
    fs.writeFileSync(pf, JSON.stringify(pg));
    const sf = path.join(M.state, sessionDirName("sec-1"), SESSION_FILE);
    fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, "utf8")), last_prompt_preview: `deploy with ${SECRET}` }));
    const outs = [run("view", [], { cwd: M.repo, home: M.home }), run("view", ["--json"], { cwd: M.repo, home: M.home }), run("expand", ["r1", "1"], { cwd: M.repo, home: M.home }), run("sessions", ["--json"], { cwd: M.repo, home: M.home })];
    for (const o of outs) {
      expect(o.code).toBe(0);
      expect(o.out).not.toContain(SECRET);
    }
    expect(outs[0]!.out).toContain("deploy with");
  });

  it("strips terminal escape sequences from agent text, in text and JSON output", () => {
    const M = layout("escape");
    const w = writer(M.state);
    const e = mk("esc-1", M.repo);
    const nasty = "title\x1b]0;pwned\x07 clip\x1b]52;c;aGk=\x07 \x1b[31mred\x1b[0m csi\x9b2J bell\x07 cr\rend";
    w.store.ingest(e({ kind: "user_prompt", prompt: nasty }));
    w.store.ingest(e({ kind: "stop", final_response: nasty }));
    w.persist.flushAll();
    const t = run("view", [], { cwd: M.repo, home: M.home }).out;
    expect(t).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(t).toContain("title clip red csi�2J bell� cr\n");
    const j = run("view", ["--json"], { cwd: M.repo, home: M.home }).out;
    expect(j).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(JSON.parse(j).prompt).toBe(nasty); // JSON keeps the text exactly, escaped
    expect(plain("a\tb\nc")).toBe("a\tb\nc");
  });
});

describe("snapshot access", () => {
  it("is strictly read-only, even with expired, damaged and future-version snapshots", () => {
    const M = layout("readonly");
    const w = writer(M.state);
    const ok = mk("ok-1", M.repo);
    w.store.ingest(ok({ kind: "user_prompt", prompt: "current" }));
    w.store.ingest(ok({ kind: "stop" }));
    const old = mk("old-1", M.repo, T - 30 * 3600_000); // idle past the 24 h eviction age
    w.store.ingest(old({ kind: "user_prompt", prompt: "yesterday" }));
    w.store.ingest(old({ kind: "stop" }));
    w.persist.flushAll();
    const broken = path.join(M.state, "broken-1");
    fs.mkdirSync(broken, { mode: 0o700 });
    fs.writeFileSync(path.join(broken, SESSION_FILE), "{not json", { mode: 0o600 });
    fs.utimesSync(broken, new Date(T - 30 * 3600_000), new Date(T - 30 * 3600_000));
    const future = path.join(M.state, "future-1");
    fs.mkdirSync(future, { mode: 0o700 });
    fs.writeFileSync(path.join(future, SESSION_FILE), JSON.stringify({ version: 3, session_id: "future-1" }), { mode: 0o600 });
    fs.chmodSync(M.state, 0o750); // the daemon would tighten this to 0700
    fs.writeFileSync(path.join(M.state, sessionDirName("ok-1"), ".run-r9.json.abc.tmp"), "partial"); // the daemon would delete it

    const before = tree(M.state);
    const at = { cwd: M.repo, home: M.home };
    const results = [
      run("sessions", [], at),
      run("sessions", ["--all", "--json"], at),
      run("view", [], at),
      run("view", ["ok-1", "r1", "--json"], at),
      run("expand", ["r1", "1"], at),
      run("view", ["old-1"], at),
    ];
    expect(tree(M.state)).toEqual(before);

    expect(results[0]!.out).toContain("2 snapshots skipped: unreadable or of another schema version");
    expect(JSON.parse(results[1]!.out).sessions.map((s: any) => s.session_id)).toEqual(["ok-1"]); // expired one hidden
    expect(results[5]!.code).toBe(1);
    // ...whereas the daemon's own load cleans up the expired and damaged snapshots.
    new SessionPersistence({ dir: M.state, store: new SessionStore({ hostName: "h" }) }).load(T);
    expect(fs.existsSync(path.join(M.state, sessionDirName("old-1")))).toBe(false);
    expect(fs.existsSync(broken)).toBe(false);
    expect(fs.existsSync(future)).toBe(true);
  });

  it("leaves out sessions whose project directory is gone", () => {
    const M = layout("gone");
    const w = writer(M.state);
    const gone = path.join(M.repo, "tmp-worktree");
    fs.mkdirSync(gone);
    const e = mk("gone-1", gone);
    w.store.ingest(e({ kind: "user_prompt", prompt: "x" }));
    w.store.ingest(e({ kind: "stop" }));
    w.persist.flushAll();
    fs.rmSync(gone, { recursive: true });
    const r = run("sessions", [], { cwd: M.repo, home: M.home });
    expect(r.out).toContain("No sessions recorded for");
    expect(r.out).toContain("1 session left out: project directory no longer exists");
  });

  it("explains a missing state directory and refuses a symlinked one", () => {
    const M = layout("nostate");
    const missing = run("sessions", [], { cwd: M.repo, home: M.home });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`no session snapshots at ${M.state}`);
    expect(missing.err).toContain(`--add-dir ${M.state}`);

    const real = path.join(M.home, "elsewhere");
    fs.mkdirSync(real);
    fs.symlinkSync(real, M.state);
    const linked = run("sessions", [], { cwd: M.repo, home: M.home });
    expect(linked.code).toBe(1);
    expect(linked.err).toContain("is not a directory");
  });
});

describe("long runs", () => {
  const M = layout("long");
  const w = writer(M.state);
  const e = mk("long-1", M.repo);
  w.store.ingest(e({ kind: "user_prompt", prompt: "first" }));
  w.store.ingest(e({ kind: "stop", final_response: "ok" }));
  w.store.ingest(e({ kind: "user_prompt", prompt: "the long one" }));
  for (let i = 1; i <= 450; i++) w.store.ingest(e({ kind: "tool_result", tool: { name: "Bash", use_id: `t${i}`, input: { command: `echo ${i}` }, output: `out ${i}`, is_error: false } }));
  w.store.ingest(e({ kind: "stop", final_response: "all done" }));
  w.persist.flushAll();
  const at = { cwd: M.repo, home: M.home };
  const dir = path.join(M.state, sessionDirName("long-1"));
  /** Run with some files unreadable: only what a command really needs may be missing. */
  const without = (names: string[], f: () => void) => {
    for (const n of names) fs.renameSync(path.join(dir, runFileName(n)), path.join(dir, `hidden-${n}`));
    try {
      f();
    } finally {
      for (const n of names) fs.renameSync(path.join(dir, `hidden-${n}`), path.join(dir, runFileName(n)));
    }
  };

  it("shows the latest 200 steps, or one fixed page", () => {
    const r = run("view", [], at).out;
    expect(r).toContain("Run r2 ·");
    expect(r).toContain("(steps 251-450 of 450 · pages: r2.1 to r2.3)");
    expect(r).toContain("#251 Bash");
    expect(r).not.toContain("#250 Bash");
    expect(r).toContain("Final response:\n  all done");
    const p = run("view", ["long-1", "r2.1"], at).out;
    expect(p).toContain("Run r2.1 ·");
    expect(p).toContain("(steps 1-200 of 450 · pages: r2.1 to r2.3)");
    expect(p).toContain("#200 Bash");
    expect(p).not.toContain("#201 Bash");
    expect(p).not.toContain("all done");
    expect(p).toContain("Final response and live state: not on this page: the final response and live state are on r2.3 (or r2).");
    expect(run("view", ["r2.4"], at).err).toContain("r2.4 not found: r2 has 450 steps (r2.1 to r2.3)");
    expect(run("view", ["r2.0"], at).code).toBe(1); // not a run reference: taken as a session id
    expect(run("expand", ["r2.x", "1"], at).code).toBe(2);
  });

  it("expands by run-wide step id and names the right page on a mismatch", () => {
    expect(run("expand", ["r2", "123"], at).out).toContain("out 123");
    expect(run("expand", ["r2.1", "123"], at).out).toContain("out 123");
    expect(run("expand", ["r2.2", "450"], at).err).toContain("step 450 is on r2.3, not on r2.2");
    expect(run("expand", ["r2", "451"], at).err).toContain("step 451 not found in r2 (last step: 450)");
  });

  it("reads only the files a command needs", () => {
    without(["r1", "r2", "r2.1", "r2.2", "r2.3"], () => {
      const j = JSON.parse(run("sessions", ["--json"], at).out);
      expect(j.sessions[0]).toMatchObject({ run_count: 2, last_prompt_preview: "the long one" });
    });
    without(["r1", "r2.1"], () => expect(run("view", [], at).out).not.toContain("Not readable"));
    without(["r1", "r2.2", "r2.3"], () => {
      expect(run("view", ["r2.1"], at).out).toContain("#200 Bash");
      expect(run("expand", ["r2", "123"], at).out).toContain("out 123");
    });
  });

  it("says when a file it needs is unreadable instead of hiding steps", () => {
    without(["r2.2"], () => {
      expect(run("view", ["r2.2"], at)).toMatchObject({ code: 1, err: expect.stringContaining("Not readable right now (being rewritten?): r2.2") });
      expect(run("expand", ["r2", "201"], at).err).toContain("r2.2");
      const v = run("view", [], at);
      expect(v.code).toBe(0);
      expect(v.out).toContain("Not readable right now (being rewritten?): r2.2");
      expect(v.out).toContain("#450 Bash");
    });
    without(["r2"], () => expect(run("view", [], at).out).toMatch(/Not readable right now[^\n]* r2\.[\s\S]*Run r1 ·/));
  });
});
