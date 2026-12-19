/**
 * Daemon-side tool implementations, invoked by hub RPCs. All are read-only except
 * write_feedback, which writes exactly one fixed file and takes no path argument.
 *
 * Every path goes through the session's PathSandbox; every outbound text goes
 * through redaction; every argument is validated with zod (the hub is reached by a
 * remote model and must be treated as untrusted input).
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ErrorCode } from "@periscope/shared/protocol";
import { redactAndTruncate, redactSecrets } from "@periscope/shared/redact";
import { isSensitivePath, SandboxError, SENSITIVE_SEARCH_GLOBS } from "./sandbox.ts";
import type { HostInfo } from "./host-info.ts";
import { pageId, pageOf, parseRunRef, stepRange } from "./pages.ts";
import { LIMITS, type Narration, type Run, type SessionRecord, type SessionStore, type Step } from "./session-store.ts";

export class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ToolContext {
  feedbackFilename: string;
  /** Path to `rg`, or null to force the Node fallback. */
  rgPath: string | null;
  /**
   * Let read_file return images (PERISCOPE_ALLOW_IMAGES=1). Off by default: image bytes
   * can't go through secret redaction, so a screenshot of a secret would leave as is.
   */
  allowImages?: boolean;
  /** get_host_info provider (absent in some tests). */
  hostInfo?: HostInfo;
  hostName?: string;
}

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_READ_FILE_BYTES = 20 * 1024 * 1024;
/** 2 MB raw is ~2.7 MB base64, under the 4 MB WS frame limit. */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_FEEDBACK_BYTES = 256 * 1024;

function run(cmd: string, args: string[], cwd: string, timeoutMs = 10_000, maxBuffer = 8 * 1024 * 1024): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout) => {
        if (err && typeof (err as { code?: unknown }).code !== "number") return reject(err);
        resolve({ stdout: String(stdout), code: err ? Number((err as { code?: unknown }).code) : 0 });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// TUI audit
// ---------------------------------------------------------------------------

const RunViewArgs = z.object({ run_id: z.string().max(32).optional() });

/** Resolve "r3", "r3.2" or nothing (the latest run). */
function findRun(rec: SessionRecord, ref?: string): { run: Run; page?: number } {
  const r = ref === undefined ? undefined : parseRunRef(ref);
  const run = ref === undefined ? rec.runs[rec.runs.length - 1] : rec.runs.find((x) => x.run_id === r?.run_id);
  if (!run) {
    if (!rec.runs.length) throw new ToolError(ErrorCode.NOT_FOUND, "no runs recorded yet");
    throw new ToolError(ErrorCode.NOT_FOUND, `run ${ref} not found (kept: ${span(rec.runs[0]!.run_id, rec.runs[rec.runs.length - 1]!.run_id)})`);
  }
  const page = r?.page;
  const last = pageOf(run.last_step);
  if (page !== undefined && page > last) throw new ToolError(ErrorCode.NOT_FOUND, `${ref} not found: ${run.run_id} has ${run.last_step} steps (${span(pageId(run.run_id, 1), pageId(run.run_id, last))})`);
  return { run, page };
}

const span = (a: string, b: string) => (a === b ? a : `${a} to ${b}`);
const DROPPED = "dropped to stay within the storage limit";

/** Where the shown steps sit in the run. Nothing to say for a short run held in full. */
function rangeNote(run: Run, shown: Step[], from: number, to: number): string[] {
  const lastPage = pageOf(run.last_step);
  const notes: string[] = [];
  if (lastPage > 1 || run.dropped_steps) {
    const kept = span(pageId(run.run_id, Math.min(pageOf(run.dropped_steps + 1), lastPage)), pageId(run.run_id, lastPage));
    notes.push(`steps ${Math.max(from, run.dropped_steps + 1)}-${to} of ${run.last_step}`, `pages: ${kept}`);
    if (run.dropped_steps) notes.push(`steps 1-${run.dropped_steps} ${DROPPED}`);
  }
  const trimmed = shown.filter((s) => s.details_dropped).length;
  if (trimmed) notes.push(`large inputs/outputs of ${trimmed} steps here ${DROPPED}`);
  return notes.length ? [`(${notes.join(" · ")})`] : [];
}

/**
 * Narration bytes one get_run_tui_view response shows in full. Steps keep up to
 * LIMITS.narrationBytes each, so a page of 200 steps could reach ~1.6 MB: past this budget, older
 * narration is clipped with a pointer to expand_run_step. Newest steps are filled first.
 */
export const NARRATION_VIEW_BUDGET = 32 * 1024;
const NARRATION_CLIP_CHARS = 200;

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const capNote = (n: Narration) => (n.truncated ? ` (cut at the ${kb(LIMITS.narrationBytes)} storage limit)` : "");

/** Timeline lines: each step, preceded by its narration in full (line breaks kept) within the budget. */
function timelineLines(steps: Step[]): string[] {
  const full = new Set<Step>();
  let spent = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const n = steps[i]!.narration;
    if (!n) continue;
    spent += Buffer.byteLength(n.text);
    if (spent > NARRATION_VIEW_BUDGET) break;
    full.add(steps[i]!);
  }
  return steps.flatMap((s) => {
    const n = s.narration;
    if (!n) return [s.line];
    const text = n.text.trim();
    const flat = text.replace(/\s+/g, " ");
    if (full.has(s) || flat.length <= NARRATION_CLIP_CHARS) return [`   says: "${text}"${capNote(n)}`, s.line];
    const shown = flat.slice(0, NARRATION_CLIP_CHARS).replace(/[\uD800-\uDBFF]$/, ""); // don't split a surrogate pair
    const hidden = Buffer.byteLength(flat) - Buffer.byteLength(shown);
    return [`   says: "${shown}..." (+${kb(hidden)}, expand #${s.step_id})`, s.line];
  });
}

export function getRunTuiView(rec: SessionRecord, raw: unknown) {
  const { run_id } = RunViewArgs.parse(raw);
  const { run, page } = findRun(rec, run_id);
  const { from, to } = stepRange(run.last_step, page);
  if (page !== undefined && run.last_step > 0 && to <= run.dropped_steps) throw new ToolError(ErrorCode.NOT_FOUND, `${run_id} (steps ${from}-${to}) was ${DROPPED}; ${run.run_id} still has steps ${run.dropped_steps + 1}-${run.last_step}`);
  const steps = run.steps.filter((s) => s.step_id >= from && s.step_id <= to);
  // The run ends on its last page: an earlier one must not look as if the run ended there.
  const lastPage = pageOf(run.last_step);
  const atEnd = page === undefined || page === lastPage;
  return {
    session: { project: redactSecrets(rec.project), branch: redactSecrets(rec.branch), harness: rec.harness, status: rec.status },
    run_id: run.run_id,
    ...(page !== undefined ? { page: pageId(run.run_id, page) } : {}),
    started_at: run.started_at,
    ended_at: run.ended_at ?? null,
    ...(run.origin ? { origin: ORIGIN_TEXT[run.origin] } : {}),
    prompt: run.prompt,
    timeline: [...rangeNote(run, steps, from, to), ...timelineLines(steps)],
    ...(atEnd ? { ...liveView(rec, run), final_response: run.final_response ?? null } : { run_end: `not on this page: the final response and live state are on ${pageId(run.run_id, lastPage)} (or ${run.run_id})` }),
    recent_run_ids: rec.runs.slice(-5).map((r) => r.run_id).reverse(),
  };
}

const ORIGIN_TEXT = {
  subagent_report: "subagent report (injected by the harness, not typed by the human)",
  question_reply: "the human's answer to the agent's question (wrapped by the harness)",
} as const;

/**
 * Live state for the LATEST run only: calls in flight (with full pending questions),
 * compaction, and subagents active during this run. Times are epoch ms; no "finished"
 * guesses: entries stay until an end event, Stop or a new prompt.
 */
function liveView(rec: SessionRecord, run: SessionRecord["runs"][number]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const latest = rec.runs[rec.runs.length - 1] === run;
  if (latest) {
    out.last_event_at = rec.last_activity_at;
    if (rec.in_flight.size) {
      out.in_flight = [...rec.in_flight.values()].map((e) => ({
        call: e.line,
        since: e.since,
        state: e.state,
        ...(e.narration ? { narration: e.narration.text.trim(), ...(e.narration.truncated ? { narration_truncated: true } : {}) } : {}),
        ...(e.question !== undefined ? { question: e.question } : {}),
        ...(e.awaiting_reply ? { awaiting_reply: true } : {}),
      }));
    }
    if (rec.compacting)
      out.compacting = {
        trigger: rec.compacting.trigger ?? null,
        instructions: rec.compacting.instructions ?? null,
        since: rec.compacting.since,
        ...(rec.compacting.state ? { state: rec.compacting.state } : {}),
      };
  }
  const end = run.ended_at ?? Infinity;
  const subs = [...rec.subagents.values()].filter((t) => t.last_ts >= run.started_at && t.started_at <= end);
  if (subs.length) {
    out.subagents = subs.map((t) => {
      const head = `${t.type ?? "subagent"}${t.name ? ` "${t.name}"` : ""} ${t.id.slice(0, 8)}${t.model ? ` (${t.model})` : ""}: ${t.ended_at ? "done" : "running or unknown"}`;
      const calls = `${t.steps} tool calls${t.errors ? ` (${t.errors} failed)` : ""}${t.last_tool ? `, last ${t.last_tool}` : ""}`;
      const msg = t.last_message ? ` | "${t.last_message}"` : t.last_message_to_parent ? ` | last message to parent: "${t.last_message_to_parent}"` : "";
      return `${head}, ${calls}${msg}`;
    });
  }
  return out;
}

const ExpandArgs = z.object({
  run_id: z.string().max(32),
  step_id: z.number().int().positive(),
  max_chars: z.number().int().positive().max(64 * 1024).default(20_000),
});

export function expandRunStep(rec: SessionRecord, raw: unknown) {
  const a = ExpandArgs.parse(raw);
  const { run, page } = findRun(rec, a.run_id);
  const home = pageId(run.run_id, pageOf(a.step_id));
  if (a.step_id <= run.dropped_steps) throw new ToolError(ErrorCode.NOT_FOUND, `step ${a.step_id} of ${run.run_id} was ${DROPPED}`);
  if (a.step_id > run.last_step) throw new ToolError(ErrorCode.NOT_FOUND, `step ${a.step_id} not found in ${run.run_id} (last step: ${run.last_step})`);
  if (page !== undefined && page !== pageOf(a.step_id)) throw new ToolError(ErrorCode.NOT_FOUND, `step ${a.step_id} is on ${home}, not on ${a.run_id}`);
  const step = run.steps.find((s) => s.step_id === a.step_id);
  if (!step) throw new ToolError(ErrorCode.NOT_FOUND, `step ${a.step_id} of ${run.run_id} is not readable right now`); // snapshot view with an unreadable page
  const cut = (t: string) => (t.length > a.max_chars ? { text: t.slice(0, a.max_chars), truncated: true } : { text: t, truncated: false });
  const input = cut(typeof step.input === "string" ? step.input : JSON.stringify(step.input, null, 2) ?? "");
  const output = cut(step.output);
  return {
    run_id: run.run_id,
    step_id: step.step_id,
    tool: redactSecrets(step.tool),
    line: step.line,
    is_error: step.is_error,
    ...(step.exit_code !== undefined ? { exit_code: step.exit_code } : {}),
    // Narration is never cut by max_chars: only the storage cap applies, flagged on its own.
    ...(step.narration ? { narration: step.narration.text, narration_truncated: step.narration.truncated } : {}),
    input: input.text,
    output: output.text,
    ...(step.details_dropped ? { details_dropped: true } : {}),
    truncated: input.truncated || output.truncated || step.output_truncated,
  };
}

// ---------------------------------------------------------------------------
// Explore
// ---------------------------------------------------------------------------

const ListArgs = z.object({
  subdir: z.string().max(4096).default("."),
  max_entries: z.number().int().positive().max(5000).default(500),
});

function listFiles(rec: SessionRecord, raw: unknown) {
  const a = ListArgs.parse(raw);
  const start = rec.sandbox.resolveExisting(a.subdir);
  if (!fs.statSync(start.abs).isDirectory()) throw new ToolError(ErrorCode.INVALID_PATH, "not a directory");
  const entries: string[] = [];
  const queue = [start.abs];
  let truncated = false;
  while (queue.length && !truncated) {
    const dir = queue.shift()!;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name));
    } catch {
      continue;
    }
    for (const d of names) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(rec.sandbox.root, abs).split(path.sep).join("/");
      if (SKIP_DIRS.has(d.name) || isSensitivePath(rel)) continue;
      if (entries.length >= a.max_entries) {
        truncated = true;
        break;
      }
      // Symlinks are listed but never followed (no escape through directory links).
      if (d.isDirectory()) {
        entries.push(rel + "/");
        queue.push(abs);
      } else entries.push(d.isSymbolicLink() ? `${rel} -> (symlink)` : rel);
    }
  }
  return { root: start.rel || ".", entries, truncated };
}

const SearchArgs = z.object({
  query: z.string().min(1).max(1000),
  glob: z.string().max(256).optional(),
  regex: z.boolean().default(false),
  max_matches: z.number().int().positive().max(500).default(100),
});

/**
 * rg exclusion globs: skipped dirs plus the blocklist-derived globs (matched case-insensitively).
 * Results are filtered again with isSensitivePath(), the authoritative policy.
 * No re-includes here: in rg a positive --glob restricts the search to matching files only,
 * so env templates stay unsearchable (read_file can still open them).
 */
const RG_EXCLUDES = [...SKIP_DIRS, ...SENSITIVE_SEARCH_GLOBS];

interface Match {
  path: string;
  line: number;
  text: string;
}

async function searchCode(rec: SessionRecord, raw: unknown, ctx: ToolContext) {
  const a = SearchArgs.parse(raw);
  if (a.glob && (a.glob.includes("..") || path.isAbsolute(a.glob))) throw new ToolError(ErrorCode.INVALID_ARGS, "glob must be relative to the project");
  let matches: Match[] = [];
  let engine = "rg";
  if (ctx.rgPath) {
    const args = ["--json", "--hidden", "--no-follow", "--glob-case-insensitive", "--max-columns=400", "--max-columns-preview", "--max-filesize=2M", "--max-count", String(a.max_matches)];
    for (const g of RG_EXCLUDES) args.push("--glob", "!" + g);
    if (a.glob) args.push("--glob", a.glob);
    if (!a.regex) args.push("--fixed-strings");
    args.push("-e", a.query, "--", ".");
    const { stdout, code } = await run(ctx.rgPath, args, rec.sandbox.root, 15_000, 32 * 1024 * 1024);
    if (code === 2 && !stdout) throw new ToolError(ErrorCode.INVALID_ARGS, "invalid search pattern");
    for (const line of stdout.split("\n")) {
      if (!line.startsWith('{"type":"match"')) continue;
      try {
        const m = JSON.parse(line).data;
        const p = String(m.path.text).replace(/^\.\//, "");
        if (isSensitivePath(p)) continue; // never let a blocked file use up the match budget
        matches.push({ path: p, line: m.line_number, text: String(m.lines.text ?? "").replace(/\n$/, "") });
      } catch {
        /* non-UTF8 path etc. */
      }
      if (matches.length >= a.max_matches) break;
    }
  } else {
    engine = "node";
    matches = nodeSearch(rec, a);
  }
  matches = matches.filter((m) => !isSensitivePath(m.path)).slice(0, a.max_matches);
  return {
    engine,
    matches: matches.map((m) => ({ ...m, text: redactSecrets(m.text.length > 400 ? m.text.slice(0, 400) + "..." : m.text) })),
    truncated: matches.length >= a.max_matches,
  };
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A glob without "/" matches the basename anywhere (rg semantics).
  return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}

function nodeSearch(rec: SessionRecord, a: z.infer<typeof SearchArgs>): Match[] {
  let re: RegExp;
  try {
    re = a.regex ? new RegExp(a.query) : new RegExp(a.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  } catch {
    throw new ToolError(ErrorCode.INVALID_ARGS, "invalid search pattern");
  }
  const globRe = a.glob ? globToRegExp(a.glob) : undefined;
  const out: Match[] = [];
  const stack = [rec.sandbox.root];
  const deadline = Date.now() + 10_000;
  while (stack.length && out.length < a.max_matches && Date.now() < deadline) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of ents) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(rec.sandbox.root, abs).split(path.sep).join("/");
      if (SKIP_DIRS.has(d.name) || isSensitivePath(rel)) continue;
      if (d.isDirectory()) stack.push(abs);
      else if (d.isFile() && (!globRe || globRe.test(rel))) {
        let text: string;
        try {
          if (fs.statSync(abs).size > 2 * 1024 * 1024) continue;
          const buf = fs.readFileSync(abs);
          if (buf.subarray(0, 8000).includes(0)) continue; // binary
          text = buf.toString("utf8");
        } catch {
          continue;
        }
        const lines = text.split("\n");
        for (let i = 0; i < lines.length && out.length < a.max_matches; i++) {
          if (re.test(lines[i]!)) out.push({ path: rel, line: i + 1, text: lines[i]! });
        }
      }
    }
  }
  return out;
}

const ReadArgs = z.object({
  path: z.string().min(1).max(4096),
  start_line: z.number().int().positive().default(1),
  max_lines: z.number().int().positive().max(400).default(200),
});

/** Image type from magic bytes (never from the extension alone). */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

function readFile(rec: SessionRecord, raw: unknown, ctx: ToolContext) {
  const a = ReadArgs.parse(raw);
  const r = rec.sandbox.resolveExisting(a.path);
  const st = fs.statSync(r.abs);
  if (!st.isFile()) throw new ToolError(ErrorCode.INVALID_PATH, "not a regular file");
  if (st.size > MAX_READ_FILE_BYTES) throw new ToolError(ErrorCode.PAYLOAD_TOO_LARGE, "file larger than 20 MB");
  const buf = fs.readFileSync(r.abs);
  const mime = sniffImage(buf);
  if (mime) {
    if (!ctx.allowImages) throw new ToolError(ErrorCode.INVALID_PATH, "image files are disabled on this machine (daemon setting PERISCOPE_ALLOW_IMAGES=1)");
    if (buf.length > MAX_IMAGE_BYTES) throw new ToolError(ErrorCode.PAYLOAD_TOO_LARGE, "image larger than 2 MB");
    return { path: r.rel, kind: "image", mime_type: mime, bytes: buf.length, data_base64: buf.toString("base64") };
  }
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError(ErrorCode.INVALID_PATH, "binary file");
  // Redact the WHOLE file first so multi-line secrets (PEM) are caught even when sliced.
  const lines = redactSecrets(buf.toString("utf8")).split("\n");
  const start = Math.min(a.start_line, lines.length + 1);
  const slice = lines.slice(start - 1, start - 1 + a.max_lines);
  const content = redactAndTruncate(slice.join("\n"), MAX_OUTPUT_BYTES);
  return {
    path: r.rel,
    start_line: start,
    end_line: start - 1 + slice.length,
    total_lines: lines.length,
    // Not "content": ChatGPT shows {} for a JSON text block that has a "content" field
    // (OpenAI community thread 1406893); Claude, Gemini and Codex just read the text.
    file_content: content.text,
    truncated: content.truncated || start - 1 + slice.length < lines.length,
  };
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

const GitArgs = z.object({
  include_diff: z.boolean().default(false),
  path_filter: z.string().max(4096).optional(),
});

/** Cap on files passed to one `git diff` (argv size); the output is capped at 64 KB anyway. */
const MAX_DIFF_FILES = 1000;
/** Never run repo-configured external programs on behalf of a remote reviewer. */
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "core.pager=cat", "--no-pager"];

async function getGitState(rec: SessionRecord, raw: unknown) {
  const a = GitArgs.parse(raw);
  const cwd = rec.sandbox.root;
  let pathspec: string[] = [];
  if (a.path_filter) {
    // The path may no longer exist (deleted file): check it lexically, then for sensitivity.
    const lexical = path.resolve(cwd, a.path_filter);
    if (!rec.sandbox.contains(lexical) || a.path_filter.includes("\0")) throw new ToolError(ErrorCode.PATH_OUTSIDE_SANDBOX, "path escapes the session root");
    const rel = path.relative(cwd, lexical).split(path.sep).join("/");
    if (isSensitivePath(rel)) throw new ToolError(ErrorCode.PATH_BLOCKED, "path is on the sensitive-file blocklist");
    pathspec = [`:(literal)${rel || "."}`];
  }
  const git = (...args: string[]) => run("git", [...GIT_SAFE, ...args], cwd);
  const inside = await git("rev-parse", "--is-inside-work-tree").catch(() => ({ stdout: "", code: 1 }));
  if (inside.code !== 0) throw new ToolError(ErrorCode.NOT_FOUND, "not a git repository");
  const [branch, head, status] = await Promise.all([
    git("rev-parse", "--abbrev-ref", "HEAD"),
    git("rev-parse", "HEAD"),
    git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...(pathspec.length ? pathspec : ["."])),
  ]);
  const result: Record<string, unknown> = {
    branch: redactSecrets(branch.stdout.trim()),
    head: head.code === 0 ? head.stdout.trim() : null,
    status: redactSecrets(parseStatusZ(status.stdout).join("\n")),
  };
  if (a.include_diff) {
    // Sensitive-path policy = isSensitivePath() only: list the changed paths exactly (-z, no
    // rename pairing, so both sides of a rename are separate entries), drop blocked ones, and
    // diff ONLY the remaining paths as literal pathspecs. Blocked files are omitted entirely.
    const base = head.code === 0 ? ["HEAD"] : [];
    const scope = pathspec.length ? pathspec : ["."];
    const names = await git("diff", "--no-renames", "--name-only", "-z", ...base, "--", ...scope);
    const changed = names.stdout.split("\0").filter(Boolean);
    const allowed = changed.filter((p) => !isSensitivePath(p));
    const files = allowed.slice(0, MAX_DIFF_FILES);
    const diff = files.length
      ? await git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", ...base, "--", ...files.map((p) => `:(literal)${p}`))
      : { stdout: "" };
    const d = redactAndTruncate(diff.stdout, MAX_OUTPUT_BYTES);
    result.diff = d.text;
    result.diff_truncated = d.truncated || files.length < allowed.length;
    if (changed.length > allowed.length) result.diff_omitted = `${changed.length - allowed.length} changed path(s) on the sensitive-file blocklist omitted`;
  }
  return result;
}

/**
 * `git status --porcelain=v1 -z` -> short-status lines, dropping any entry where EITHER side
 * of a rename/copy is sensitive. -z gives exact, unquoted paths ("XY new\0old\0" for renames).
 */
export function parseStatusZ(out: string): string[] {
  const parts = out.split("\0");
  const lines: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const p = e.slice(3);
    if (xy[0] === "R" || xy[0] === "C") {
      const from = parts[++i] ?? "";
      if (!isSensitivePath(p) && !isSensitivePath(from)) lines.push(`${xy} ${from} -> ${p}`);
    } else if (!isSensitivePath(p)) lines.push(`${xy} ${p}`);
  }
  return lines;
}

export async function gitBranch(cwd: string): Promise<string> {
  const r = await run("git", [...GIT_SAFE, "rev-parse", "--abbrev-ref", "HEAD"], cwd, 3000);
  return r.code === 0 ? r.stdout.trim() : "";
}

// ---------------------------------------------------------------------------
// Write channel
// ---------------------------------------------------------------------------

const FeedbackArgs = z.object({ content: z.string() }).strict(); // no path-like extras accepted

function writeFeedback(rec: SessionRecord, raw: unknown, ctx: ToolContext) {
  const { content } = FeedbackArgs.parse(raw);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_FEEDBACK_BYTES) throw new ToolError(ErrorCode.PAYLOAD_TOO_LARGE, `content exceeds ${MAX_FEEDBACK_BYTES} bytes`);
  const target = rec.sandbox.resolveWriteTarget(ctx.feedbackFilename);
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { path: path.basename(target), bytes };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export const DAEMON_TOOLS = ["get_run_tui_view", "expand_run_step", "list_files", "search_code", "read_file", "get_git_state", "write_feedback", "get_host_info"] as const;

export type RpcResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export async function handleRpc(store: SessionStore, session_id: string, tool: string, args: unknown, ctx: ToolContext): Promise<RpcResult> {
  const rec = store.get(session_id);
  if (!rec) return { ok: false, error: { code: ErrorCode.SESSION_NOT_FOUND, message: "session not found on this host" } };
  try {
    let result: unknown;
    switch (tool) {
      case "get_run_tui_view":
        result = getRunTuiView(rec, args);
        break;
      case "expand_run_step":
        result = expandRunStep(rec, args);
        break;
      case "list_files":
        result = listFiles(rec, args);
        break;
      case "search_code":
        result = await searchCode(rec, args, ctx);
        break;
      case "read_file":
        result = readFile(rec, args, ctx);
        break;
      case "get_git_state":
        result = await getGitState(rec, args);
        break;
      case "get_host_info":
        if (!ctx.hostInfo) throw new Error("host info unavailable");
        result = redactUnknown(await ctx.hostInfo.get(rec, ctx.hostName ?? ""));
        break;
      case "write_feedback":
        result = writeFeedback(rec, args, ctx);
        break;
      default:
        return { ok: false, error: { code: ErrorCode.INVALID_ARGS, message: `unknown tool ${tool}` } };
    }
    return { ok: true, result };
  } catch (e) {
    if (e instanceof SandboxError || e instanceof ToolError) return { ok: false, error: { code: e.code, message: e.message } };
    if (e instanceof z.ZodError) return { ok: false, error: { code: ErrorCode.INVALID_ARGS, message: z.prettifyError(e).slice(0, 2000) } };
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, error: { code: ErrorCode.NOT_FOUND, message: "not found" } };
    // Don't leak internal paths/stack traces to the remote side.
    return { ok: false, error: { code: ErrorCode.INTERNAL, message: "internal error" } };
  }
}

/** Defense in depth: every string in host info passes secret redaction too. */
function redactUnknown(v: unknown): unknown {
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map(redactUnknown);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactUnknown(x)]));
  return v;
}
