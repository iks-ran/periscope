/**
 * get_host_info: compact, read-only technical context for the reviewing assistant. Not a
 * monitoring system: an allowlisted set of fields, no env dumps, no network identifiers, no
 * user name / home dir, no arbitrary commands. Static facts are cached; time is read per call.
 * Anything not reliably known is null ("unknown"), never guessed.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionRecord } from "./session-store.ts";
import { allowedTranscript, readJsonlTail } from "./transcripts.ts";

export interface HarnessVersion {
  value: string | null;
  /** session_transcript: recorded by the running session itself; installed_binary: `<bin> --version` now (may differ from the session's). */
  source: "session_transcript" | "installed_binary" | "unknown";
  detail?: string;
}

export interface HostInfoContext {
  transcriptRoots: string[];
  /** Absolute path of a harness binary on this host, or null. */
  findBin: (bin: string) => string | null;
}

/** First line of a file, bounded (Codex rollouts start with session_meta). */
function firstJsonLine(file: string, maxBytes = 64 * 1024): unknown {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    if (nl < 0) return undefined; // first line longer than the bound: unknown
    return JSON.parse(text.slice(0, nl));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const clean = (v: unknown): string | null => (typeof v === "string" && VERSION.test(v.trim()) ? v.trim() : null);

/** Harness version recorded by the session's own transcript (Claude Code, Codex). */
export function sessionHarnessVersion(harness: string, transcript: string | undefined): string | null {
  if (!transcript) return null;
  if (harness === "codex") {
    const meta = firstJsonLine(transcript) as { payload?: { cli_version?: unknown } } | undefined;
    return clean(meta?.payload?.cli_version);
  }
  if (harness === "claude-code") {
    const rows = readJsonlTail(transcript, 256 * 1024);
    for (let i = rows.length - 1; i >= 0; i--) {
      const v = clean((rows[i] as { version?: unknown } | null)?.version);
      if (v) return v;
    }
  }
  return null;
}

const BINARIES: Record<string, string> = { "claude-code": "claude", codex: "codex", antigravity: "agy" };

function probeVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { timeout: 3000, maxBuffer: 16 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = /\b(\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.-]+)?)\b/.exec(stdout);
      resolve(m ? m[1]! : null);
    });
  });
}

function osRelease(): string | null {
  try {
    const m = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(fs.readFileSync("/etc/os-release", "utf8"));
    return m ? m[1]!.slice(0, 128) : null;
  } catch {
    return null;
  }
}

/** The installed periscope release: releases/<sha> in this module's real path, else null. */
function periscopeRelease(): string | null {
  try {
    const real = fs.realpathSync(fileURLToPath(import.meta.url));
    const m = /[\\/]releases[\\/]([0-9a-f]{7,40})[\\/]/.exec(real);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

export class HostInfo {
  private readonly ctx: HostInfoContext;
  private staticInfo?: Record<string, unknown>;
  /** Installed-binary versions, probed at most once per daemon run (never per hook event). */
  private readonly probes = new Map<string, Promise<string | null>>();

  constructor(ctx: HostInfoContext) {
    this.ctx = ctx;
  }

  private static_(): Record<string, unknown> {
    if (this.staticInfo) return this.staticInfo;
    const cpus = os.cpus();
    let shell: string | null = null;
    try {
      shell = os.userInfo().shell ? path.basename(os.userInfo().shell!) : null; // basename only
    } catch {
      /* unknown */
    }
    const intl = Intl.DateTimeFormat().resolvedOptions();
    this.staticInfo = {
      os: {
        platform: process.platform,
        distribution: process.platform === "linux" ? osRelease() : process.platform === "win32" ? os.version() || null : null,
        kernel: `${os.type()} ${os.release()}`,
        arch: process.arch,
      },
      timezone: intl.timeZone ?? null,
      // The system locale setting (not Node's ICU default, which is "en-US" when unset).
      locale: clean(process.env.LC_ALL || process.env.LANG || undefined),
      default_shell: shell,
      cpu: cpus.length ? { model: cpus[0]!.model.trim().slice(0, 128) || null, logical_cores: cpus.length } : null,
      memory_total_mb: Math.round(os.totalmem() / 1048576),
      periscope: { installed_release: periscopeRelease(), node: process.versions.node },
    };
    return this.staticInfo;
  }

  private installed(harness: string): Promise<string | null> {
    const bin = BINARIES[harness];
    if (!bin) return Promise.resolve(null);
    let p = this.probes.get(bin);
    if (!p) {
      const abs = this.ctx.findBin(bin);
      p = abs ? probeVersion(abs) : Promise.resolve(null);
      this.probes.set(bin, p);
    }
    return p;
  }

  async get(rec: SessionRecord, hostName: string): Promise<Record<string, unknown>> {
    const now = new Date();
    const off = -now.getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const utc_offset = `${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
    const transcript = allowedTranscript(rec.transcript_path, this.ctx.transcriptRoots);
    const recorded = sessionHarnessVersion(rec.harness, transcript);
    const installed = await this.installed(rec.harness);
    const harness_version: { session: HarnessVersion; installed: HarnessVersion } = {
      session: recorded ? { value: recorded, source: "session_transcript" } : { value: null, source: "unknown", detail: "not recorded by this harness's session data" },
      installed: installed
        ? { value: installed, source: "installed_binary", detail: `${BINARIES[rec.harness]} --version on this host; the running session may use a different version` }
        : { value: null, source: "unknown" },
    };
    return {
      host_name: hostName,
      time: { now_epoch_ms: now.getTime(), utc_offset },
      ...this.static_(),
      session: { harness: rec.harness, harness_version },
      note: "periscope.installed_release is the daemon's deployed release, not the workspace HEAD.",
    };
  }
}
