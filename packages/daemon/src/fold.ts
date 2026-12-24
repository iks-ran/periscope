/**
 * Fold one tool step into a single timeline line, across harnesses:
 *   #4 Bash  "npm test -- token.test.ts" -> EXIT 1 (Fail: expected 401...)
 *   #6 Edit  src/auth/token.test.ts (+3 / -3) -> OK
 *   #1 Read  src/auth/token.ts (lines 1-120) -> OK
 *   #2 Grep  "retry" in src/auth/ -> 4 matches
 *   #8 mcp__x__y  {"a":1} -> OK
 * Inputs are already redacted; the returned line is redacted again by the caller.
 */
import path from "node:path";

export interface FoldableStep {
  step_id: number;
  tool: string;
  input: unknown;
  output: string;
  is_error: boolean;
  /** Structured tool response, when the harness provided one (Claude Code Grep/Glob). */
  output_meta?: { count?: number };
  /** Exit code recovered from a transcript (Codex), when the output doesn't carry one. */
  exit_code?: number;
}

const BASH = new Set(["bash", "shell", "local_shell", "exec_command", "exec", "run_command", "run_terminal_command"]);
const EDIT = new Set(["edit", "multiedit", "write", "notebookedit", "apply_patch", "edit_file", "write_file", "replace_file_content", "write_to_file"]);
const READ = new Set(["read", "read_file", "view_file"]);
const SEARCH = new Set(["grep", "glob", "grep_search", "find_by_name", "search_files"]);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 3) + "..." : one;
}

function rel(p: string, cwd: string): string {
  if (!path.isAbsolute(p)) return p;
  const r = path.relative(cwd, p);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return p;
  return p.endsWith("/") ? r + "/" : r; // keep the directory hint
}

const lineCount = (t: string | undefined): number => (t ? t.split("\n").length : 0);

// A harness's own failure banner, as a WHOLE line: Claude Code "Exit code 1" / "Error: Exit code 1",
// agy "exit status 1". Never matched inside other text (a doc quoting "exit status 1").
const EXIT_BANNER = /^(?:error:\s*)?(?:exit code:?|exit status|process exited with code)\s+(-?\d+)$/i;

/** Exit code from a banner line of `output`, if any (callers use it for failed calls only). */
export function parseExitCode(output: string): number | undefined {
  for (const line of output.slice(0, 4000).split("\n")) {
    const m = EXIT_BANNER.exec(line.trim());
    if (m) return Number(m[1]);
  }
  return undefined;
}

function firstMeaningfulLine(output: string): string {
  // Skip the "Exit code N" banner: the exit code is already shown, the cause is more useful.
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l && parseExitCode(l) === undefined);
  const hit = lines.find((l) => /(fail|error|expected|assert|exception|denied|not found)/i.test(l));
  return hit ?? lines[0] ?? "";
}

/** agy's run_command result opens with a header ("Command exited with code 1." … "Command output:"): keep what follows. */
function agyCommandOutput(output: string): string {
  const banner = /^Command exited with code -?\d+\.\r?$/m.exec(output.slice(0, 4000));
  if (!banner) return output;
  const marker = "\nCommand output:\n";
  const at = output.indexOf(marker, banner.index);
  return at < 0 ? "" : output.slice(at + marker.length); // no marker: "No output from the command."
}

function status(step: FoldableStep): string {
  return step.is_error ? "ERROR" : "OK";
}

function foldBash(step: FoldableStep, i: Obj): string {
  const cmd = s(i.command) ?? s(i.CommandLine) ?? (Array.isArray(i.command) ? i.command.join(" ") : s(i.cmd)) ?? "";
  // Trusted sources only: a structured exit code (Codex or agy transcript), or the failure banner of a
  // call the harness itself flagged as failed. A successful call's output is never parsed.
  const code = step.exit_code ?? (step.is_error ? parseExitCode(step.output) : undefined);
  let result: string;
  if (code !== undefined && code !== 0) result = `EXIT ${code}`;
  else if (step.is_error) result = "ERROR";
  else result = code === 0 ? "EXIT 0" : "OK";
  const failed = step.is_error || (code !== undefined && code !== 0);
  const detail = failed ? firstMeaningfulLine(step.tool === "run_command" ? agyCommandOutput(step.output) : step.output) : "";
  return `"${clip(cmd, 80)}" -> ${result}${detail ? ` (${clip(detail, 60)})` : ""}`;
}

/** Count +/- lines and touched files in a Codex apply_patch / unified diff body. */
function patchStats(patch: string): { files: string[]; add: number; del: number } {
  const files: string[] = [];
  let add = 0;
  let del = 0;
  for (const line of patch.split("\n")) {
    const f = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line) ?? /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) files.push(f[1]!.trim());
    else if (line.startsWith("+") && !line.startsWith("+++")) add++;
    else if (line.startsWith("-") && !line.startsWith("---")) del++;
  }
  return { files, add, del };
}

function foldEdit(step: FoldableStep, i: Obj, cwd: string): string {
  const tool = step.tool.toLowerCase();
  let file = s(i.file_path) ?? s(i.Path) ?? s(i.path) ?? s(i.TargetFile) ?? s(i.notebook_path) ?? "";
  let add = 0;
  let del = 0;
  if (tool === "apply_patch") {
    const st = patchStats(s(i.command) ?? s(i.patch) ?? s(i.input) ?? "");
    file = st.files.length > 2 ? `${st.files.slice(0, 2).join(", ")} +${st.files.length - 2}` : st.files.join(", ");
    add = st.add;
    del = st.del;
  } else if (Array.isArray(i.edits)) {
    for (const e of i.edits) {
      const eo = obj(e);
      add += lineCount(s(eo.new_string));
      del += lineCount(s(eo.old_string));
    }
  } else if (s(i.old_string) !== undefined || s(i.Target) !== undefined) {
    add = lineCount(s(i.new_string) ?? s(i.Replacement));
    del = lineCount(s(i.old_string) ?? s(i.Target));
  } else {
    add = lineCount(s(i.content) ?? s(i.Content) ?? s(i.new_source));
  }
  return `${rel(file, cwd)} (+${add} / -${del}) -> ${status(step)}`;
}

function foldRead(step: FoldableStep, i: Obj, cwd: string): string {
  const file = s(i.file_path) ?? s(i.Path) ?? s(i.path) ?? s(i.AbsolutePath) ?? "";
  const start = n(i.offset) ?? n(i.StartLine) ?? n(i.start_line);
  const limit = n(i.limit);
  const end = n(i.EndLine) ?? n(i.end_line) ?? (limit !== undefined ? (start ?? 1) + limit - 1 : undefined);
  const range = start !== undefined || end !== undefined ? ` (lines ${start ?? 1}-${end ?? "end"})` : "";
  return `${rel(file, cwd)}${range} -> ${status(step)}`;
}

function foldSearch(step: FoldableStep, i: Obj, cwd: string): string {
  const pattern = s(i.pattern) ?? s(i.Query) ?? s(i.query) ?? s(i.Pattern) ?? "";
  const where = s(i.path) ?? s(i.SearchPath) ?? s(i.SearchDirectory) ?? s(i.glob);
  if (step.is_error) return `"${clip(pattern, 60)}"${where ? ` in ${rel(where, cwd)}` : ""} -> ERROR`;
  const count = step.output_meta?.count ?? step.output.split("\n").filter((l) => l.trim()).length;
  return `"${clip(pattern, 60)}"${where ? ` in ${rel(where, cwd)}` : ""} -> ${count} match${count === 1 ? "" : "es"}`;
}

const QUESTION = new Set(["askuserquestion", "ask_question", "request_user_input_async"]);

/** `ask_question "Which DB?" (+1 more) -> A1: Postgres`: the question, and agy's answer line if any. */
function foldQuestion(step: FoldableStep, i: Obj): string {
  let qs: unknown = i.questions;
  if (typeof qs === "string") {
    try {
      qs = JSON.parse(qs);
    } catch {
      /* leave as is */
    }
  }
  const list = Array.isArray(qs) ? qs.map(obj) : [];
  const first = list[0] ? (s(list[0].question) ?? s(list[0].header) ?? s(list[0].title)) : (s(i.question) ?? s(i.prompt));
  const more = list.length > 1 ? ` (+${list.length - 1} more)` : "";
  const answer = step.is_error ? undefined : step.output.split("\n").find((l) => /^A\d+:\s/.test(l.trim()));
  return `"${clip(first ?? "", 60)}"${more} -> ${answer ? clip(answer.trim(), 80) : status(step)}`;
}

export function foldStep(step: FoldableStep, cwd: string): string {
  const key = step.tool.toLowerCase();
  const i = obj(step.input);
  let body: string;
  if (EDIT.has(key)) body = foldEdit(step, i, cwd);
  else if (BASH.has(key) || (s(i.CommandLine) !== undefined && !READ.has(key))) body = foldBash(step, i);
  else if (READ.has(key)) body = foldRead(step, i, cwd);
  else if (SEARCH.has(key)) body = foldSearch(step, i, cwd);
  else if (QUESTION.has(key)) body = foldQuestion(step, i);
  else {
    const args = typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {});
    body = `${clip(args ?? "", 80)} -> ${status(step)}`;
  }
  return `#${step.step_id} ${step.tool}  ${body}`;
}

/** One-line description of a call that hasn't finished: the folded line without "#n" and result. */
export function foldCall(tool: string, input: unknown, cwd: string): string {
  const line = foldStep({ step_id: 0, tool, input, output: "", is_error: false }, cwd).replace(/^#0 /, "");
  const cut = line.lastIndexOf(" -> ");
  return cut > 0 ? line.slice(0, cut) : line;
}
