/**
 * scripts/install-agent-tools.sh (run by install-local.sh): a `periscope` wrapper on PATH and the
 * periscope-local-auditor skill linked into each harness found, both following `current`; idempotent;
 * never touches files or links it did not create.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/install-agent-tools.sh");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-agent-tools-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A fresh HOME and install base (with a space, a quote and a $ in its path) holding one fake release. */
function setup(harnesses: string[] = [".claude", ".codex", ".gemini/config"]) {
  const home = path.join(root, `home${n++}`);
  const base = path.join(home, ".local/share/peri $cope's");
  for (const h of harnesses) fs.mkdirSync(path.join(home, h), { recursive: true });
  release(base, "r1");
  return { home, base, bin: path.join(home, ".local/bin/periscope") };
}

/** Writes release <name> (a CLI that echoes its argv and tag) and points `current` at it. */
function release(base: string, name: string) {
  const rel = path.join(base, "releases", name);
  fs.mkdirSync(path.join(rel, "packages/cli/src"), { recursive: true });
  fs.writeFileSync(
    path.join(rel, "packages/cli/src/periscope.ts"),
    `console.log(JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]));\n`,
  );
  fs.mkdirSync(path.join(rel, "skills/periscope-local-auditor"), { recursive: true });
  fs.writeFileSync(path.join(rel, "skills/periscope-local-auditor/SKILL.md"), `---\nname: periscope-local-auditor\n---\n${name}\n`);
  fs.rmSync(path.join(base, "current"), { force: true });
  fs.symlinkSync(rel, path.join(base, "current"));
}

function run(home: string, base: string, env: Record<string, string> = {}) {
  const r = spawnSync("sh", [SCRIPT, base], {
    env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function periscope(bin: string, ...args: string[]) {
  const r = spawnSync(bin, args, { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 15_000 });
  expect(r.stderr).toBe("");
  return JSON.parse(r.stdout) as string[];
}

const skillLink = (home: string, dir: string) => path.join(home, dir, "skills/periscope-local-auditor");
const skillTag = (home: string, dir: string) => fs.readFileSync(path.join(skillLink(home, dir), "SKILL.md"), "utf8").trim().split("\n").pop();

describe("install-agent-tools.sh", () => {
  it("installs a periscope wrapper and links the skill into every harness found", () => {
    const { home, base, bin } = setup([".claude", ".codex"]); // no Antigravity here
    const r = run(home, base);
    expect(r.code).toBe(0);
    expect(fs.statSync(bin).mode & 0o777).toBe(0o755);
    // Runs the installed release with a node baked in at install time (not found on the caller's PATH).
    expect(periscope(bin, "sessions", "a b", "it's")).toEqual(["r1", "sessions", "a b", "it's"]);
    for (const h of [".claude", ".codex"]) {
      expect(fs.readlinkSync(skillLink(home, h))).toBe(path.join(base, "current/skills/periscope-local-auditor"));
      expect(skillTag(home, h)).toBe("r1");
    }
    expect(fs.existsSync(path.join(home, ".gemini"))).toBe(false); // no harness dir created
    expect(r.err).toContain("is not on PATH");
  });

  it("is idempotent and follows a release swap without reinstalling", () => {
    const { home, base, bin } = setup();
    expect(run(home, base).code).toBe(0);
    const wrapper = fs.readFileSync(bin, "utf8");
    const again = run(home, base);
    expect(again.code).toBe(0);
    expect(again.out.match(/\(unchanged\)/g)).toHaveLength(3);
    expect(fs.readFileSync(bin, "utf8")).toBe(wrapper);

    release(base, "r2");
    expect(periscope(bin, "view")).toEqual(["r2", "view"]);
    for (const h of [".claude", ".codex", ".gemini/config"]) expect(skillTag(home, h)).toBe("r2");
  });

  it("leaves files and links it did not create alone", () => {
    const { home, base, bin } = setup();
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const own = skillLink(home, ".claude");
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, "SKILL.md"), "my copy");
    const elsewhere = path.join(home, "elsewhere");
    fs.mkdirSync(path.join(home, ".codex/skills"), { recursive: true });
    fs.symlinkSync(elsewhere, skillLink(home, ".codex"));

    const r = run(home, base);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(bin, "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("my copy");
    expect(fs.readlinkSync(skillLink(home, ".codex"))).toBe(elsewhere);
    expect(r.err.match(/skipped/g)).toHaveLength(3);
    expect(skillTag(home, ".gemini/config")).toBe("r1"); // the rest is still installed

    // A symlink at the wrapper path is not ours either, even if it points at a periscope wrapper.
    const other = setup();
    expect(run(other.home, other.base).code).toBe(0);
    fs.rmSync(bin);
    fs.symlinkSync(other.bin, bin);
    expect(run(home, base).err).toContain(`skipped ${bin}`);
    expect(fs.readlinkSync(bin)).toBe(other.bin);
  });

  it("replaces its own earlier links and honors CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
    const { home, base } = setup([]);
    const claude = path.join(home, "cc");
    const codex = path.join(home, "cx");
    fs.mkdirSync(path.join(claude, "skills"), { recursive: true });
    fs.mkdirSync(codex);
    fs.symlinkSync(path.join(base, "releases/r1/skills/periscope-local-auditor"), path.join(claude, "skills/periscope-local-auditor"));

    const r = run(home, base, { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex });
    expect(r.code).toBe(0);
    for (const d of [claude, codex]) {
      expect(fs.readlinkSync(path.join(d, "skills/periscope-local-auditor"))).toBe(path.join(base, "current/skills/periscope-local-auditor"));
    }
    expect(fs.existsSync(path.join(home, ".claude"))).toBe(false);
    expect(r.err).not.toContain("skipped");
  });
});
