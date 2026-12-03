import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HostInfo, sessionHarnessVersion } from "../src/host-info.ts";
import type { SessionRecord } from "../src/session-store.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-hostinfo-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const write = (name: string, lines: unknown[], raw = "") => {
  const f = path.join(tmp, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + raw);
  return f;
};

describe("sessionHarnessVersion", () => {
  it("Codex: cli_version from the FIRST line (session_meta), bounded head read", () => {
    const f = write("codex/rollout.jsonl", [{ type: "session_meta", payload: { cli_version: "0.173.0", originator: "codex-tui" } }, ...Array.from({ length: 50 }, () => ({ type: "event_msg" }))]);
    expect(sessionHarnessVersion("codex", f)).toBe("0.173.0");
  });
  it("Claude Code: latest `version` field in the transcript tail", () => {
    const f = write("claude/t.jsonl", [{ type: "user", version: "2.1.300" }, { type: "assistant", version: "2.1.335" }, { type: "summary" }]);
    expect(sessionHarnessVersion("claude-code", f)).toBe("2.1.335");
  });
  it("unknown, never guessed: agy, missing file, junk values", () => {
    expect(sessionHarnessVersion("antigravity", write("agy/t.jsonl", [{ step_index: 0 }]))).toBeNull();
    expect(sessionHarnessVersion("codex", undefined)).toBeNull();
    expect(sessionHarnessVersion("codex", write("codex/bad.jsonl", [{ payload: { cli_version: "1.0 && rm -rf /" } }]))).toBeNull();
  });
});

describe("HostInfo.get", () => {
  const rec = (harness: string, transcript_path?: string) => ({ harness, transcript_path, session_id: "s", cwd: tmp }) as unknown as SessionRecord;

  it("separates session-recorded and installed versions; allowlisted fields only", async () => {
    const t = write("claude/s.jsonl", [{ version: "2.1.335" }]);
    let probes = 0;
    const hi = new HostInfo({ transcriptRoots: [tmp], findBin: () => (probes++, null) });
    const r = (await hi.get(rec("claude-code", t), "box")) as any;
    expect(r.session.harness_version.session).toEqual({ value: "2.1.335", source: "session_transcript" });
    expect(r.session.harness_version.installed).toEqual({ value: null, source: "unknown" });
    expect(r.host_name).toBe("box");
    expect(r.time.utc_offset).toMatch(/^[+-]\d\d:\d\d$/);
    expect(r.os.arch).toBe(process.arch);
    expect(Object.keys(r).sort()).toEqual(["cpu", "default_shell", "host_name", "locale", "memory_total_mb", "note", "os", "periscope", "session", "time", "timezone"]);
    // no user name / home dir / env leaks
    const s = JSON.stringify(r);
    expect(s).not.toContain(os.homedir());
    expect(s).not.toContain(`"${os.userInfo().username}"`);
    // the binary probe runs at most once per daemon run
    await hi.get(rec("claude-code", t), "box");
    expect(probes).toBe(1);
  });

  it("a transcript outside the known roots is not read", async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-out-")));
    const f = path.join(outside, "x.jsonl");
    fs.writeFileSync(f, JSON.stringify({ version: "9.9.9" }) + "\n");
    const hi = new HostInfo({ transcriptRoots: [path.join(tmp, "nope")], findBin: () => null });
    const r = (await hi.get(rec("claude-code", f), "box")) as any;
    expect(r.session.harness_version.session.value).toBeNull();
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
