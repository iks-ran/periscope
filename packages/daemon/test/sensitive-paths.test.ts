/**
 * One sensitive-path policy (isSensitivePath) across get_git_state (status + diff), list_files,
 * read_file and search_code (rg and Node). The fixture contents are plain markers that token
 * redaction does NOT recognise, so a pass here proves PATH exclusion, not redaction.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSensitivePath } from "../src/sandbox.ts";
import { SessionStore } from "../src/session-store.ts";
import { findOnPath } from "../src/index.ts";
import { handleRpc, parseStatusZ, type ToolContext } from "../src/tools.ts";

const MARK = "UNREDACTABLE-MARKER"; // no secret pattern matches this
const SENSITIVE = [
  ".azure/config",
  ".kube/config",
  ".docker/config.json",
  "nested/deep/.SSH/known_hosts", // case variation of a blocked dir, nested
  "nested/.Aws/credentials",
  "Server.KEY",
  "certs/Client.PFX",
  "sub/.ENV.Production",
  ".Env",
  "app/Credentials.json",
  "keys/my_ID_DSA_backup",
  "deleted.pem",
  "renamed-from.pem",
];
const SAFE_TEMPLATE = "sub/.env.example";

let base: string;
let root: string;
let store: SessionStore;
const ctx: ToolContext = { feedbackFilename: "feedback.md", rgPath: null };
async function ok(tool: string, args: Record<string, unknown> = {}, c: ToolContext = ctx): Promise<any> {
  const r = await handleRpc(store, "s1", tool, args, c);
  if (!r.ok) throw new Error(`${tool} failed: ${r.error.code} ${r.error.message}`);
  return r.result;
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-sens-")));
  root = path.join(base, "proj");
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write("README.md", "hello\n");
  write("docs/plan.txt", "plan v1\n");
  write(SAFE_TEMPLATE, "API_URL=\n");
  SENSITIVE.forEach((p, i) => write(p, `${MARK}-${i} committed\n`));
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: root, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  // Working-tree changes: modify every remaining sensitive file, delete one, rename one out of
  // the blocklist and one normal file into a blocked dir, add an untracked sensitive file.
  SENSITIVE.forEach((p, i) => {
    if (p !== "deleted.pem" && p !== "renamed-from.pem") fs.appendFileSync(path.join(root, p), `${MARK}-${i} changed\n`);
  });
  git("rm", "-q", "deleted.pem");
  fs.writeFileSync(path.join(root, "renamed-from.pem"), "moved, now public\n");
  git("mv", "renamed-from.pem", "public-notes.txt");
  git("mv", "docs/plan.txt", ".kube/plan.txt");
  write(".docker/new-untracked.json", `${MARK} untracked\n`);
  fs.appendFileSync(path.join(root, "README.md"), "normal change\n");
  fs.appendFileSync(path.join(root, SAFE_TEMPLATE), "NEW_SETTING=\n");
  git("add", "-A");

  store = new SessionStore({ hostName: "h" });
  store.ingest({ harness: "claude-code", kind: "user_prompt", session_id: "s1", cwd: root, ts: 1, prompt: "x" });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("sensitive-path policy", () => {
  it("fixture paths are classified as intended", () => {
    for (const p of SENSITIVE) expect(isSensitivePath(p), p).toBe(true);
    expect(isSensitivePath(SAFE_TEMPLATE)).toBe(false);
    expect(isSensitivePath("public-notes.txt")).toBe(false);
  });

  it("get_git_state: no blocked path in status or diff (nested, case, deleted, renamed), useful diff kept", async () => {
    const g = await ok("get_git_state", { include_diff: true });
    const all = `${g.status}\n${g.diff}`;
    expect(all).not.toContain(MARK);
    const asPath = (p: string) => new RegExp(`(^|[\\s/])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\s)`, "im");
    for (const p of SENSITIVE) expect(all, p).not.toMatch(asPath(p));
    expect(all).not.toContain(".kube/plan.txt");
    expect(all).not.toContain("new-untracked");
    // Permitted changes are still there.
    expect(g.diff).toContain("+normal change");
    expect(g.diff).toContain("+NEW_SETTING="); // safe env template exception respected
    expect(g.diff).toContain("+moved, now public");
    expect(g.diff).toContain("-plan v1"); // the non-sensitive side of a rename into .kube/
    expect(g.status).toContain("README.md");
    expect(g.diff_omitted).toMatch(/omitted/);
  });

  it("get_git_state with a directory path_filter still omits blocked files beneath it", async () => {
    const g = await ok("get_git_state", { include_diff: true, path_filter: "nested" });
    expect(`${g.status}${g.diff}`).not.toContain(MARK);
    expect(g.diff).toBe("");
  });

  it("parseStatusZ drops entries where either side of a rename is sensitive", () => {
    const z = ["R  public.txt", "old.pem", "R  .ssh/x", "notes.txt", "M  ok.ts", "?? .AZURE/y", "A  fine.md", ""].join("\0");
    expect(parseStatusZ(z)).toEqual(["M  ok.ts", "A  fine.md"]);
  });

  it("list_files and read_file refuse every blocked path", async () => {
    const l = await ok("list_files", { max_entries: 5000 });
    for (const e of l.entries as string[]) expect(isSensitivePath(e.replace(/\/$/, "").replace(/ -> \(symlink\)$/, "")), e).toBe(false);
    expect(l.entries).toContain(SAFE_TEMPLATE);
    for (const p of SENSITIVE.filter((p) => fs.existsSync(path.join(root, p)))) {
      const r = await handleRpc(store, "s1", "read_file", { path: p }, ctx);
      expect(r.ok, p).toBe(false);
    }
  });

  it("search_code (Node fallback) never returns blocked files", async () => {
    const r = await ok("search_code", { query: MARK, max_matches: 500 });
    expect(r.matches).toEqual([]);
  });

  const rg = findOnPath("rg");
  it.skipIf(!rg)("search_code (ripgrep) never returns blocked files", async () => {
    const r = await ok("search_code", { query: MARK, max_matches: 500 }, { ...ctx, rgPath: rg });
    expect(r.engine).toBe("rg");
    expect(r.matches).toEqual([]);
    const n = await ok("search_code", { query: "normal change" }, { ...ctx, rgPath: rg });
    expect(n.matches.map((m: any) => m.path)).toEqual(["README.md"]);
  });
});
