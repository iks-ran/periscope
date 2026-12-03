import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionStore } from "../src/session-store.ts";
import { findOnPath } from "../src/index.ts";
import { handleRpc, MAX_FEEDBACK_BYTES, MAX_IMAGE_BYTES, sniffImage, type ToolContext } from "../src/tools.ts";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const secret = ["sk-", "proj-", "z".repeat(40)].join("");
let base: string;
let root: string;
let store: SessionStore;
const ctx: ToolContext = { feedbackFilename: "feedback.md", rgPath: null };
const call = (tool: string, args: Record<string, unknown> = {}) => handleRpc(store, "s1", tool, args, ctx);
async function ok(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await call(tool, args);
  if (!r.ok) throw new Error(`${tool} failed: ${r.error.code} ${r.error.message}`);
  return r.result;
}
async function errCode(tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = await call(tool, args);
  if (r.ok) throw new Error(`${tool} unexpectedly succeeded`);
  return r.error.code;
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-tools-")));
  root = path.join(base, "proj");
  fs.mkdirSync(path.join(root, "src", "auth"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "auth", "token.ts"), Array.from({ length: 50 }, (_, i) => `line ${i + 1} retry`).join("\n"));
  fs.writeFileSync(path.join(root, "src", "config.ts"), `export const KEY = "${secret}";\n`);
  fs.writeFileSync(path.join(root, ".env"), `KEY=${secret}\nretry=1\n`);
  fs.writeFileSync(path.join(root, ".env.example"), "KEY=\n");
  fs.writeFileSync(path.join(root, "node_modules", "dep", "x.js"), "retry");
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(root, "shot.png"), Buffer.concat([PNG_MAGIC, Buffer.from([0, 0, 0, 13, 1, 2, 3])]));
  fs.writeFileSync(path.join(root, "huge.png"), Buffer.concat([PNG_MAGIC, Buffer.alloc(MAX_IMAGE_BYTES)]));
  fs.writeFileSync(path.join(root, "notreally.png"), "just text\n");
  fs.writeFileSync(path.join(base, "outside.txt"), "outside");
  fs.symlinkSync(base, path.join(root, "up"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } });
  git("init", "-q", "-b", "main");
  git("add", "src");
  git("commit", "-qm", "init");
  fs.appendFileSync(path.join(root, "src", "config.ts"), `// token ${secret}\n`);

  store = new SessionStore({ hostName: "h" });
  store.ingest({ harness: "claude-code", kind: "user_prompt", session_id: "s1", cwd: root, ts: 1, prompt: "fix it" });
  store.ingest({ harness: "claude-code", kind: "tool_result", session_id: "s1", cwd: root, ts: 2, tool: { name: "Bash", input: { command: "npm test" }, output: `boom ${secret}`, is_error: true } });
  store.ingest({ harness: "claude-code", kind: "stop", session_id: "s1", cwd: root, ts: 3, final_response: "done" });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("TUI tools", () => {
  it("get_run_tui_view returns prompt, timeline, final response and recent runs", async () => {
    const v = await ok("get_run_tui_view");
    expect(v).toMatchObject({ run_id: "r1", prompt: "fix it", final_response: "done", recent_run_ids: ["r1"] });
    expect(v.timeline).toEqual(['#1 Bash  "npm test" -> ERROR (boom [REDACTED])']);
  });

  it("expand_run_step returns redacted input/output", async () => {
    const s = await ok("expand_run_step", { run_id: "r1", step_id: 1 });
    expect(s.output).toBe("boom [REDACTED]");
    expect(JSON.parse(s.input)).toEqual({ command: "npm test" });
    expect(await errCode("expand_run_step", { run_id: "r1", step_id: 9 })).toBe("NOT_FOUND");
    expect(await errCode("expand_run_step", { run_id: "r1", step_id: "1" })).toBe("INVALID_ARGS");
  });

  it("unknown sessions fail cleanly", async () => {
    const r = await handleRpc(store, "nope", "list_files", {}, ctx);
    expect(r).toEqual({ ok: false, error: { code: "SESSION_NOT_FOUND", message: expect.any(String) } });
  });
});

describe("explore tools", () => {
  it("list_files skips .git, node_modules and sensitive files, never follows symlinks", async () => {
    const r = await ok("list_files");
    expect(r.entries).toContain("src/auth/token.ts");
    expect(r.entries).toContain(".env.example");
    expect(r.entries).toContain("up -> (symlink)");
    expect(r.entries.some((e: string) => e.startsWith(".git/") || e.startsWith("node_modules") || e === ".env" || e.includes("outside"))).toBe(false);
    expect(await errCode("list_files", { subdir: "../" })).toBe("PATH_OUTSIDE_SANDBOX");
    expect(await errCode("list_files", { subdir: "up" })).toBe("PATH_OUTSIDE_SANDBOX");
  });

  it("read_file reads slices, redacts, and enforces the sandbox", async () => {
    const r = await ok("read_file", { path: "src/auth/token.ts", start_line: 10, max_lines: 3 });
    expect(r).toMatchObject({ path: "src/auth/token.ts", start_line: 10, end_line: 12, total_lines: 50, content: "line 10 retry\nline 11 retry\nline 12 retry", truncated: true });
    expect((await ok("read_file", { path: "src/config.ts" })).content).not.toContain(secret);
    expect(await errCode("read_file", { path: ".env" })).toBe("PATH_BLOCKED");
    expect(await errCode("read_file", { path: "up/outside.txt" })).toBe("PATH_OUTSIDE_SANDBOX");
    expect(await errCode("read_file", { path: "/etc/passwd" })).toBe("PATH_OUTSIDE_SANDBOX");
    expect(await errCode("read_file", { path: "bin.dat" })).toBe("INVALID_PATH");
    expect(await errCode("read_file", { path: "src/auth/token.ts", max_lines: 401 })).toBe("INVALID_ARGS");
  });

  it("read_file images: off by default, opt-in returns base64, size-capped, sniffed by magic bytes", async () => {
    expect(await errCode("read_file", { path: "shot.png" })).toBe("INVALID_PATH");
    const img = (tool: string, args: Record<string, unknown>) => handleRpc(store, "s1", tool, args, { ...ctx, allowImages: true });
    const r: any = await img("read_file", { path: "shot.png" });
    expect(r.ok).toBe(true);
    expect(r.result).toMatchObject({ path: "shot.png", kind: "image", mime_type: "image/png", bytes: 15 });
    expect(Buffer.from(r.result.data_base64, "base64").subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    const big: any = await img("read_file", { path: "huge.png" });
    expect(big.ok ? null : big.error.code).toBe("PAYLOAD_TOO_LARGE");
    const fake: any = await img("read_file", { path: "notreally.png" });
    expect(fake.result.content).toBe("just text\n"); // extension alone doesn't make an image
    expect((await img("read_file", { path: ".env" }) as any).error.code).toBe("PATH_BLOCKED");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("GIF89a....", "latin1"))).toBe("image/gif");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
    expect(sniffImage(Buffer.from("<svg/>"))).toBeNull();
  });

  it("search_code (node fallback) finds matches, skips blocked/ignored files, redacts", async () => {
    const r = await ok("search_code", { query: "retry", max_matches: 500 });
    expect(r.engine).toBe("node");
    expect(r.matches.filter((m: any) => m.path === "src/auth/token.ts")).toHaveLength(50);
    expect(r.matches.some((m: any) => m.path === ".env" || m.path.startsWith("node_modules"))).toBe(false);
    const s = await ok("search_code", { query: "KEY", glob: "*.ts" });
    expect(s.matches).toEqual([{ path: "src/config.ts", line: 1, text: 'export const KEY = "[REDACTED]";' }]);
    expect(await errCode("search_code", { query: "x", glob: "../**" })).toBe("INVALID_ARGS");
    expect(await errCode("search_code", { query: "(", regex: true })).toBe("INVALID_ARGS");
  });

  const rg = findOnPath("rg");
  it.skipIf(!rg)("search_code via ripgrep matches the node fallback and excludes blocked files", async () => {
    const r = await handleRpc(store, "s1", "search_code", { query: "retry", max_matches: 500 }, { ...ctx, rgPath: rg });
    if (!r.ok) throw new Error(r.error.message);
    const res = r.result as { engine: string; matches: Array<{ path: string; text: string }> };
    expect(res.engine).toBe("rg");
    expect(res.matches.filter((m) => m.path === "src/auth/token.ts")).toHaveLength(50);
    expect(res.matches.some((m) => m.path === ".env" || m.path.startsWith("node_modules"))).toBe(false);
    const k = await handleRpc(store, "s1", "search_code", { query: "KEY", glob: "*.ts" }, { ...ctx, rgPath: rg });
    expect(k).toMatchObject({ ok: true, result: { matches: [{ path: "src/config.ts", line: 1, text: 'export const KEY = "[REDACTED]";' }] } });
  });

  it("get_git_state returns branch, HEAD, status and a redacted diff", async () => {
    const g = await ok("get_git_state", { include_diff: true });
    expect(g.branch).toBe("main");
    expect(g.head).toMatch(/^[0-9a-f]{40}$/);
    expect(g.status).toContain("src/config.ts");
    expect(g.status).not.toMatch(/\.env$/m);
    expect(g.diff).toContain("+// token [REDACTED]");
    expect(g.diff).not.toContain(secret);
    expect(await errCode("get_git_state", { path_filter: "../x" })).toBe("PATH_OUTSIDE_SANDBOX");
    expect(await errCode("get_git_state", { path_filter: ".env" })).toBe("PATH_BLOCKED");
  });
});

describe("write_feedback", () => {
  it("atomically overwrites <root>/feedback.md and leaves no temp files", async () => {
    expect(await ok("write_feedback", { content: "first" })).toEqual({ path: "feedback.md", bytes: 5 });
    await ok("write_feedback", { content: "second review" });
    expect(fs.readFileSync(path.join(root, "feedback.md"), "utf8")).toBe("second review");
    expect(fs.readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("accepts no path argument and enforces the 256 KB cap", async () => {
    expect(await errCode("write_feedback", { content: "x", path: "../evil.md" })).toBe("INVALID_ARGS");
    expect(await errCode("write_feedback", { content: "x".repeat(MAX_FEEDBACK_BYTES + 1) })).toBe("PAYLOAD_TOO_LARGE");
    expect(fs.existsSync(path.join(base, "evil.md"))).toBe(false);
  });

  it("refuses to write through a symlinked feedback file", async () => {
    fs.rmSync(path.join(root, "feedback.md"));
    fs.symlinkSync(path.join(base, "outside.txt"), path.join(root, "feedback.md"));
    expect(await errCode("write_feedback", { content: "pwn" })).toBe("INVALID_PATH");
    expect(fs.readFileSync(path.join(base, "outside.txt"), "utf8")).toBe("outside");
    fs.rmSync(path.join(root, "feedback.md"));
  });
});
