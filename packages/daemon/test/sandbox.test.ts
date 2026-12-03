import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSensitivePath, PathSandbox, SandboxError } from "../src/sandbox.ts";

let base: string;
let root: string;
let outside: string;
let sb: PathSandbox;

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof SandboxError) return e.code;
    throw e;
  }
  return undefined;
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-sb-")));
  root = path.join(base, "project");
  outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export {}");
  fs.writeFileSync(path.join(root, ".env"), "X=1");
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]");
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
  // symlink escapes
  fs.symlinkSync(outside, path.join(root, "link-out"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "src", "innocent.txt"));
  // in-root symlink with a harmless name pointing at a blocked file
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "src", "config.txt"));
  // sibling directory sharing the root's name as a prefix: /base/project-evil
  fs.mkdirSync(path.join(base, "project-evil"));
  fs.writeFileSync(path.join(base, "project-evil", "x"), "x");
  sb = new PathSandbox(root);
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("PathSandbox.resolveExisting", () => {
  it("resolves normal files and the root", () => {
    expect(sb.resolveExisting("src/a.ts")).toEqual({ abs: path.join(root, "src", "a.ts"), rel: "src/a.ts" });
    expect(sb.resolveExisting(".").rel).toBe("");
    expect(sb.resolveExisting(path.join(root, "src")).rel).toBe("src");
  });

  it("blocks ../ traversal", () => {
    expect(codeOf(() => sb.resolveExisting("../outside/secret.txt"))).toBe("PATH_OUTSIDE_SANDBOX");
    expect(codeOf(() => sb.resolveExisting("src/../../outside/secret.txt"))).toBe("PATH_OUTSIDE_SANDBOX");
    expect(codeOf(() => sb.resolveExisting(".."))).toBe("PATH_OUTSIDE_SANDBOX");
  });

  it("blocks absolute paths outside the root, including prefix-sharing siblings", () => {
    expect(codeOf(() => sb.resolveExisting("/etc/passwd"))).toBe("PATH_OUTSIDE_SANDBOX");
    expect(codeOf(() => sb.resolveExisting(path.join(base, "project-evil", "x")))).toBe("PATH_OUTSIDE_SANDBOX");
  });

  it("blocks symlink escapes (directory and file)", () => {
    expect(codeOf(() => sb.resolveExisting("link-out/secret.txt"))).toBe("PATH_OUTSIDE_SANDBOX");
    expect(codeOf(() => sb.resolveExisting("link-out"))).toBe("PATH_OUTSIDE_SANDBOX");
    expect(codeOf(() => sb.resolveExisting("src/innocent.txt"))).toBe("PATH_OUTSIDE_SANDBOX");
  });

  it("blocks sensitive files directly and via in-root symlinks", () => {
    expect(codeOf(() => sb.resolveExisting(".env"))).toBe("PATH_BLOCKED");
    expect(codeOf(() => sb.resolveExisting(".git/config"))).toBe("PATH_BLOCKED");
    expect(codeOf(() => sb.resolveExisting("src/config.txt"))).toBe("PATH_BLOCKED");
  });

  it("rejects NUL bytes and reports missing files", () => {
    expect(codeOf(() => sb.resolveExisting("src/a.ts\0.png"))).toBe("INVALID_PATH");
    expect(codeOf(() => sb.resolveExisting("src/missing.ts"))).toBe("NOT_FOUND");
  });

  it("rejects a relative root", () => {
    expect(codeOf(() => new PathSandbox("relative/dir"))).toBe("INVALID_PATH");
  });
});

describe("PathSandbox.resolveWriteTarget", () => {
  it("returns <root>/<name> for a plain file name", () => {
    expect(sb.resolveWriteTarget("feedback.md")).toBe(path.join(root, "feedback.md"));
  });

  it("rejects names with path components or blocked names", () => {
    for (const bad of ["../feedback.md", "sub/feedback.md", "/tmp/x", "..", ".", ""]) {
      expect(codeOf(() => sb.resolveWriteTarget(bad)), bad).toBe("INVALID_PATH");
    }
    expect(codeOf(() => sb.resolveWriteTarget(".env"))).toBe("PATH_BLOCKED");
  });

  it("refuses when the target is a symlink (could redirect the write)", () => {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "evil.md"));
    expect(codeOf(() => sb.resolveWriteTarget("evil.md"))).toBe("INVALID_PATH");
  });
});

describe("isSensitivePath", () => {
  const blocked = [
    ".env", ".env.local", ".env.production", ".env.example.local", ".env.example.bak", "config/.ENV", "certs/server.pem", "tls/server.key",
    "a.p12", "a.pfx", "home/.ssh/id_rsa", "keys/id_ed25519.pub", "id_ecdsa", ".npmrc", ".netrc",
    ".git/config", "vendor/.git/config", ".git/modules/sub/config", ".ssh", ".aws/credentials",
    "deploy\\.env",
  ];
  const allowed = [".env.example", "app/.env.sample", ".ENV.TEMPLATE", "src/env.ts", "environment.md", "src/keyboard.ts", "README.md", ".gitignore", ".git/HEAD", "config/app.json", "", "."];
  for (const p of blocked) it(`blocks ${JSON.stringify(p)}`, () => expect(isSensitivePath(p)).toBe(true));
  for (const p of allowed) it(`allows ${JSON.stringify(p)}`, () => expect(isSensitivePath(p)).toBe(false));
});
