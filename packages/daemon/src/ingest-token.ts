/**
 * Local ingest token: a random secret in ~/.periscope/ingest-token (0600) that the hook
 * sends with every POST. Loopback is reachable by every local user; this stops other
 * users on a shared machine from injecting events. (Diverges from the spec, see CLAUDE.md.)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function loadOrCreateIngestToken(home: string): string {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "ingest-token");
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && (st.mode & 0o077) === 0) {
      const t = fs.readFileSync(file, "utf8").trim();
      if (t.length >= 32) return t;
    }
    fs.rmSync(file, { force: true }); // wrong type/permissions/content: replace
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const token = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(file, token + "\n", { mode: 0o600, flag: "wx" });
  return token;
}

export function tokensEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
