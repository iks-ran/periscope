import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOOK_HARNESSES, hookCommand, hookConfig, shQuote } from "../src/hook-config.ts";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/periscope.ts");

describe("hook-config", () => {
  it("quotes paths with spaces or quotes safely", () => {
    expect(shQuote("/usr/bin/node")).toBe("/usr/bin/node");
    expect(shQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
    expect(hookCommand("/n/node", "/x y/p.ts", "codex", "Stop")).toBe("/n/node --disable-warning=ExperimentalWarning '/x y/p.ts' hook codex Stop");
  });

  it("produces each harness's config shape", () => {
    const cc = hookConfig("claude-code", "/n", "/c") as any;
    expect(Object.keys(cc.hooks)).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "PostCompact",
      "SubagentStart",
      "SubagentStop",
      "Stop",
      "SessionEnd",
    ]);
    expect(cc.hooks.PostToolUse[0].matcher).toBe("*");
    expect(cc.hooks.PreToolUse[0].matcher).toBe("*");
    expect(cc.hooks.PreCompact[0].matcher).toBeUndefined();
    const agy = hookConfig("antigravity", "/n", "/c") as any;
    expect(agy.periscope.Stop[0].command).toBe("/n --disable-warning=ExperimentalWarning /c hook antigravity Stop");
    expect((hookConfig("codex", "/n", "/c") as any).hooks.SessionEnd[0].hooks[0].timeout).toBe(2);
  });

  it("the CLI prints a config whose command runs with an EMPTY-ish PATH (no node on PATH)", () => {
    const out = JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "hook-config", "codex"]).toString());
    const cmd: string = out.hooks.Stop[0].hooks[0].command;
    expect(cmd.startsWith(process.execPath)).toBe(true);
    const r = spawnSync("/bin/sh", ["-c", cmd], { input: "{}", env: { PATH: "/usr/bin:/bin", PERISCOPE_HOME: "/nonexistent" } });
    expect({ status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() }).toEqual({ status: 0, stdout: "", stderr: "" });
  });
});

describe("hook-config --cli", () => {
  it("uses the given stable path, and rejects a relative one", () => {
    const out = JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "hook-config", "claude-code", "--cli", "/opt/periscope/current/cli.ts"]).toString());
    expect(out.hooks.Stop[0].hooks[0].command).toContain(" /opt/periscope/current/cli.ts hook claude-code Stop");
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "hook-config", "codex", "--cli", "rel/path.ts"]);
    expect(r.status).toBe(2);
  });
});

describe("antigravity hook-config", () => {
  it("never hooks PreToolUse (agy has no neutral PreToolUse decision)", () => {
    const agy = hookConfig("antigravity", "/n", "/c") as any;
    expect(Object.keys(agy.periscope)).not.toContain("PreToolUse");
  });

  it("configs/*.example.json match the generator (illustrative paths) and never hook PermissionRequest or agy PreToolUse", () => {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = { "claude-code": "claude-hooks", codex: "codex-hooks", antigravity: "antigravity-hooks" } as const;
    for (const h of HOOK_HARNESSES) {
      const raw = fs.readFileSync(path.join(repo, "configs", `${file[h]}.example.json`), "utf8");
      const expected = hookConfig(h, "/usr/local/bin/node", "/home/you/.local/share/periscope/current/packages/cli/src/periscope.ts");
      expect(JSON.parse(raw), h).toEqual(expected);
      expect(raw).not.toContain("PermissionRequest");
      if (h === "antigravity") expect(raw).not.toContain("PreToolUse");
    }
  });
});
