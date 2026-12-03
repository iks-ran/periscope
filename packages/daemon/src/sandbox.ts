/**
 * Per-session path sandbox. Every file read, search root and git path filter
 * coming from the hub (i.e. from a remote, possibly prompt-injected model) is
 * resolved through here.
 *
 * Guarantees:
 *  - The real (symlink-resolved) path equals the session root or lies beneath it.
 *  - Sensitive files/dirs are refused, checked on BOTH the requested path and the
 *    resolved real path (catches an innocuously named symlink pointing at `.env`).
 *  - No NUL bytes; the root itself is realpath'd once at construction.
 *
 * Known limit: there is a TOCTOU window between realpath() and the caller's open().
 * Accepted under the threat model: the remote reviewer cannot create files except
 * the fixed feedback file, so racing a symlink swap requires local write access.
 */
import fs from "node:fs";
import path from "node:path";
import { ErrorCode } from "@periscope/shared/protocol";

export class SandboxError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

/** Directory names whose entire subtree is off-limits. Compared case-insensitively. */
const BLOCKED_DIRS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"]);

/** Exact basenames (case-insensitive). */
const BLOCKED_NAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  "credentials.json",
]);

/** Committed env templates that hold placeholders, not secrets. Still redacted on read. */
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

const BLOCKED_SUFFIXES = [".pem", ".key", ".p12", ".pfx"];
const BLOCKED_SUBSTRINGS = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

/** Basename tests (input is lower-cased). */
const BLOCKED_NAME_TESTS: Array<(n: string) => boolean> = [
  (n) => n.startsWith(".env.") && !ALLOWED_ENV_TEMPLATES.has(n),
  (n) => BLOCKED_SUFFIXES.some((x) => n.endsWith(x)),
  (n) => BLOCKED_SUBSTRINGS.some((x) => n.includes(x)),
];

/**
 * ripgrep exclusion globs derived from the same lists (use with --glob-case-insensitive).
 * Bare names (no "/") match at any depth, so nested `.ssh/` etc. are pruned too. This is a
 * pre-filter only: callers must still drop results with isSensitivePath(), which stays the
 * single authoritative policy. `.env.*` also excludes the env templates (conservative).
 */
export const SENSITIVE_SEARCH_GLOBS: readonly string[] = [
  ...BLOCKED_DIRS,
  ...BLOCKED_NAMES,
  ".env.*",
  ...BLOCKED_SUFFIXES.map((x) => `*${x}`),
  ...BLOCKED_SUBSTRINGS.map((x) => `*${x}*`),
];

/**
 * True if a path RELATIVE to the sandbox root (any separator style) names a
 * sensitive file or lies inside a sensitive directory.
 */
export function isSensitivePath(relPath: string): boolean {
  const segments = relPath
    .split(/[\\/]+/)
    .filter((s) => s !== "" && s !== ".")
    .map((s) => s.toLowerCase());
  if (segments.length === 0) return false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    // Anything inside a blocked dir, and the dir itself (so it can't be listed).
    if (BLOCKED_DIRS.has(seg)) return true;
    // .git/config at any depth (submodules keep theirs under .git/modules/*/config)
    if (seg === ".git" && segments.slice(i + 1).includes("config")) return true;
  }

  const base = segments[segments.length - 1]!;
  if (BLOCKED_NAMES.has(base)) return true;
  return BLOCKED_NAME_TESTS.some((t) => t(base));
}

export interface ResolvedPath {
  /** Absolute real path. */
  abs: string;
  /** Path relative to the sandbox root, using "/" separators ("" for the root). */
  rel: string;
}

export class PathSandbox {
  /** Real path of the session root. */
  readonly root: string;
  private readonly rootPrefix: string;

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new SandboxError(ErrorCode.INVALID_PATH, "sandbox root must be absolute");
    this.root = fs.realpathSync(root);
    this.rootPrefix = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
  }

  /** True if an absolute REAL path is the root or beneath it. */
  contains(realAbs: string): boolean {
    return realAbs === this.root || realAbs.startsWith(this.rootPrefix);
  }

  private toRel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join("/");
  }

  /**
   * Resolve a user-supplied path (relative to the root, or absolute) to an existing
   * file/dir inside the sandbox that is not sensitive. Throws SandboxError.
   */
  resolveExisting(userPath: string): ResolvedPath {
    if (typeof userPath !== "string" || userPath.includes("\0")) {
      throw new SandboxError(ErrorCode.INVALID_PATH, "invalid path");
    }
    const lexical = path.resolve(this.root, userPath);
    // Cheap lexical rejection first: no fs access for obvious traversal.
    if (!this.contains(lexical)) {
      throw new SandboxError(ErrorCode.PATH_OUTSIDE_SANDBOX, "path escapes the session root");
    }
    if (isSensitivePath(this.toRel(lexical))) {
      throw new SandboxError(ErrorCode.PATH_BLOCKED, "path is on the sensitive-file blocklist");
    }

    let real: string;
    try {
      real = fs.realpathSync(lexical);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new SandboxError(ErrorCode.NOT_FOUND, "no such file or directory");
      throw new SandboxError(ErrorCode.INVALID_PATH, "cannot resolve path");
    }
    if (!this.contains(real)) {
      throw new SandboxError(ErrorCode.PATH_OUTSIDE_SANDBOX, "path escapes the session root");
    }
    const rel = this.toRel(real);
    if (isSensitivePath(rel)) {
      throw new SandboxError(ErrorCode.PATH_BLOCKED, "path is on the sensitive-file blocklist");
    }
    return { abs: real, rel };
  }

  /**
   * Resolve the fixed write target `<root>/<filename>`. `filename` comes from local
   * config (never from the remote side) but is still validated: a bare basename,
   * not sensitive, and if it already exists it must be a regular file (a symlink
   * there could redirect the write outside the project).
   */
  resolveWriteTarget(filename: string): string {
    if (!filename || filename !== path.basename(filename) || filename === "." || filename === ".." || filename.includes("\0")) {
      throw new SandboxError(ErrorCode.INVALID_PATH, "write target must be a plain file name");
    }
    if (isSensitivePath(filename)) {
      throw new SandboxError(ErrorCode.PATH_BLOCKED, "write target is on the sensitive-file blocklist");
    }
    const target = path.join(this.root, filename);
    try {
      const st = fs.lstatSync(target);
      if (!st.isFile()) throw new SandboxError(ErrorCode.INVALID_PATH, "write target exists and is not a regular file");
    } catch (e) {
      if (e instanceof SandboxError) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new SandboxError(ErrorCode.INVALID_PATH, "cannot stat write target");
    }
    return target;
  }
}
