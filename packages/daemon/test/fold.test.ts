import { describe, expect, it } from "vitest";
import { foldStep, parseExitCode } from "../src/fold.ts";

const cwd = "/p";
const f = (tool: string, input: unknown, output = "", is_error = false, step_id = 1, output_meta?: { count?: number }) =>
  foldStep({ step_id, tool, input, output, is_error, output_meta }, cwd);

describe("foldStep", () => {
  it("folds Claude Code Bash failures with exit code and the failing line", () => {
    expect(f("Bash", { command: "npm test -- token.test.ts" }, "Error: Exit code 1\n> vitest\nFail: expected 401 got 200", true, 4))
      .toBe('#4 Bash  "npm test -- token.test.ts" -> EXIT 1 (Fail: expected 401 got 200)');
  });

  it("never reads an exit code from a successful call's output (r6#12 regression)", () => {
    const doc = 'PostToolUse payload:\n  "error": "exit status 1"\nExit code 1\nexit status 2';
    expect(f("Bash", { command: "sed -n 1,40p docs/hooks.md" }, doc)).toBe('#1 Bash  "sed -n 1,40p docs/hooks.md" -> OK');
    expect(f("run_command", { CommandLine: "cat notes" }, "Process exited with code 127")).toBe('#1 run_command  "cat notes" -> OK');
  });

  it("a failed call: only a whole banner line counts; otherwise ERROR, no guessed number", () => {
    expect(f("run_command", { CommandLine: "false" }, "boom\nexit status 1", true)).toBe('#1 run_command  "false" -> EXIT 1 (boom)');
    expect(f("Bash", { command: "x" }, 'log: "error": "exit status 3" seen', true)).toMatch(/-> ERROR/);
  });

  it("folds a successful command", () => {
    expect(f("Bash", { command: "ls" }, "a\nb")).toBe('#1 Bash  "ls" -> OK');
  });

  it("folds Codex shell output with an exit code and agy run_command", () => {
    expect(f("Bash", { command: "pytest" }, "Exit code: 2\nFAILED test_x - assert 1 == 2", true)).toMatch(/-> EXIT 2 \(FAILED test_x/);
    expect(f("run_command", { CommandLine: "go test ./..." }, "ok")).toBe('#1 run_command  "go test ./..." -> OK');
  });

  it("agy run_command: transcript exit code, with the detail taken from below its header", () => {
    const line = (output: string, exit_code: number) =>
      foldStep({ step_id: 1, tool: "run_command", input: { CommandLine: "go test" }, output, is_error: exit_code !== 0, exit_code }, "/p");
    const head = "Duration: 3s\nCommand exited with code 2.\n\nThere were sandbox errors that may or may not be related to the failure.\n\n";
    expect(line(`${head}Command output:\nmain.go:3: undefined: x\r\n`, 2)).toBe('#1 run_command  "go test" -> EXIT 2 (main.go:3: undefined: x)');
    expect(line("Command exited with code 1.\n\nNo output from the command.", 1)).toBe('#1 run_command  "go test" -> EXIT 1');
    expect(line("plain failure text", 1)).toBe('#1 run_command  "go test" -> EXIT 1 (plain failure text)');
    expect(line("Command exited with code 0.\n\nCommand output:\nok", 0)).toBe('#1 run_command  "go test" -> EXIT 0');
  });

  it("folds edits with +/- line counts and cwd-relative paths", () => {
    expect(f("Edit", { file_path: "/p/src/auth/token.test.ts", old_string: "a\nb\nc", new_string: "x\ny\nz" }, "", false, 6))
      .toBe("#6 Edit  src/auth/token.test.ts (+3 / -3) -> OK");
    expect(f("Write", { file_path: "/p/new.ts", content: "1\n2" })).toBe("#1 Write  new.ts (+2 / -0) -> OK");
    expect(f("MultiEdit", { file_path: "/p/a.ts", edits: [{ old_string: "a", new_string: "b\nc" }] })).toBe("#1 MultiEdit  a.ts (+2 / -1) -> OK");
    expect(f("edit_file", { Path: "/p/a.go", Target: "x", Replacement: "y\nz" })).toBe("#1 edit_file  a.go (+2 / -1) -> OK");
  });

  it("folds Codex apply_patch bodies", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n+more\n*** End Patch";
    expect(f("apply_patch", { command: patch })).toBe("#1 apply_patch  src/a.ts (+2 / -1) -> OK");
  });

  it("folds reads with line ranges", () => {
    expect(f("Read", { file_path: "/p/src/auth/token.ts", offset: 1, limit: 120 })).toBe("#1 Read  src/auth/token.ts (lines 1-120) -> OK");
    expect(f("read_file", { Path: "/p/x.ts", StartLine: 5, EndLine: 9 })).toBe("#1 read_file  x.ts (lines 5-9) -> OK");
    expect(f("Read", { file_path: "/p/x.ts" })).toBe("#1 Read  x.ts -> OK");
  });

  it("folds grep/glob with match counts", () => {
    expect(f("Grep", { pattern: "retry", path: "/p/src/auth/" }, "a.ts:1:x\nb.ts:2:y\nc:1\nd:2", false, 2)).toBe('#2 Grep  "retry" in src/auth/ -> 4 matches');
    expect(f("Glob", { pattern: "**/*.ts" }, "", false, 1, { count: 1 })).toBe('#1 Glob  "**/*.ts" -> 1 match');
  });

  it("folds other tools with clipped args", () => {
    const line = f("mcp__github__create_issue", { title: "x".repeat(200) }, "", true, 8);
    expect(line.startsWith('#8 mcp__github__create_issue  {"title":"xxx')).toBe(true);
    expect(line.endsWith("... -> ERROR")).toBe(true);
  });
});

describe("parseExitCode", () => {
  it.each([["Exit code: 1", 1], ["Error: Exit code 1\nfail", 1], ["Process exited with code 127", 127], ["out\nexit status 2", 2], ['"error": "exit status 1"', undefined], ["the exit code 5 is bad", undefined], ["all good", undefined]])("%s", (s, n) => {
    expect(parseExitCode(s)).toBe(n);
  });
});

describe("question tools", () => {
  const q = { questions: [{ question: "How would you like to proceed?", options: ["A", "B", "C"], is_multi_select: false }] };
  it("agy ask_question shows the question and the answer line", () => {
    expect(f("ask_question", q, "Created At: x\nCompleted At: y\nA1: (Recommended) Option A: Inspect the workspace first"))
      .toBe('#1 ask_question  "How would you like to proceed?" -> A1: (Recommended) Option A: Inspect the workspace first');
  });
  it("handles JSON-encoded questions and several questions; no answer line -> OK", () => {
    expect(f("AskUserQuestion", { questions: JSON.stringify([{ question: "Ship?" }, { question: "Tag?" }]) }, "done")).toBe('#1 AskUserQuestion  "Ship?" (+1 more) -> OK');
  });
});
