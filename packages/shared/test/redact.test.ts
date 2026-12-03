import { describe, expect, it } from "vitest";
import { REDACTED, redactAndTruncate, redactSecrets } from "../src/redact.ts";

// Fixtures are assembled at runtime so this file itself doesn't trip secret scanners.
const j = (...p: string[]) => p.join("");

describe("redactSecrets", () => {
  const cases: Array<[string, string]> = [
    ["openai sk", j("sk-", "proj-", "a".repeat(40))],
    ["anthropic sk", j("sk-", "ant-api03-", "B".repeat(60))],
    ["github classic", j("ghp", "_", "x".repeat(36))],
    ["github fine-grained", j("github", "_pat_", "11ABC", "_", "y".repeat(60))],
    ["google", j("AIza", "S".repeat(35))],
    ["aws key id", j("AKIA", "ABCDEFGHIJKLMNOP")],
    ["slack", j("xox", "b-", "1234567890-abcdefghij")],
    ["jwt", j("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0NTYifQ", ".", "c2lnbmF0dXJlLXZhbHVl")],
  ];
  for (const [name, secret] of cases) {
    it(`redacts ${name}`, () => {
      const out = redactSecrets(`before ${secret} after`);
      expect(out).not.toContain(secret);
      expect(out).toBe(`before ${REDACTED} after`);
    });
  }

  it("redacts bearer tokens but keeps the scheme word", () => {
    const tok = "abcDEF0123456789._-~+/xyz==";
    expect(redactSecrets(`Authorization: Bearer ${tok}`)).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it("leaves prose mentioning Bearer alone", () => {
    expect(redactSecrets("use Bearer auth")).toBe("use Bearer auth");
  });

  it("redacts credentials in database URLs, keeping user and host", () => {
    const out = redactSecrets("DATABASE=postgres://app:s3cr3t-pw@db.internal:5432/main");
    expect(out).toBe(`DATABASE=postgres://app:${REDACTED}@db.internal:5432/main`);
    expect(redactSecrets("mongodb+srv://u:p%40ss@cluster0.x.net")).toBe(`mongodb+srv://u:${REDACTED}@cluster0.x.net`);
  });

  it("leaves URLs without credentials alone", () => {
    const s = "see https://example.com/a:b@c and git@github.com:org/repo.git";
    expect(redactSecrets(s)).toBe(s);
  });

  it("redacts PEM private key blocks, including unterminated ones", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nAAAA\n";
    const pem = j("-----BEGIN ", "RSA PRIVATE KEY-----\n", body, "-----END ", "RSA PRIVATE KEY-----");
    expect(redactSecrets(`x\n${pem}\ny`)).toBe(`x\n${REDACTED}\ny`);
    const cut = j("-----BEGIN ", "PRIVATE KEY-----\n", body);
    expect(redactSecrets(`x\n${cut}`)).toBe(`x\n${REDACTED}`);
  });

  it("does not redact public keys / certificates", () => {
    const cert = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    expect(redactSecrets(cert)).toBe(cert);
  });

  it("redacts UPPERCASE secret-ish env assignments, keeping quotes", () => {
    expect(redactSecrets("API_KEY=abcdef123456")).toBe(`API_KEY=${REDACTED}`);
    expect(redactSecrets(`DB_PASSWORD: "hunter2hunter2"`)).toBe(`DB_PASSWORD: "${REDACTED}"`);
  });

  it("leaves ordinary code and env references alone", () => {
    const code = "const token = getToken();\nAPI_KEY=$API_KEY\nGITHUB_TOKEN=${{ secrets.GH }}";
    expect(redactSecrets(code)).toBe(code);
  });

  it("catches distinctive tokens glued to word characters", () => {
    const tok = j("ghp", "_", "k".repeat(36));
    expect(redactSecrets(`X_${tok}`)).toBe(`X_${REDACTED}`);
    expect(redactSecrets(`aaa${j("AKIA", "ABCDEFGHIJKLMNOP")}`)).toBe(`aaa${REDACTED}`);
  });

  it("does not treat words like disk-/task- as sk- keys", () => {
    const s = "disk-usage-report-generator-v2 task-runner-configuration-x";
    expect(redactSecrets(s)).toBe(s);
  });

  it("is idempotent", () => {
    const s = `k=${j("sk-", "z".repeat(30))} Bearer ${"q".repeat(20)}`;
    expect(redactSecrets(redactSecrets(s))).toBe(redactSecrets(s));
  });
});

describe("redactAndTruncate", () => {
  it("does not truncate short text", () => {
    expect(redactAndTruncate("hello", 100)).toEqual({ text: "hello", truncated: false });
  });

  it("never leaks a partial secret that straddles the cut", () => {
    const secret = j("ghp", "_", "k".repeat(36));
    const text = "a".repeat(94) + " " + secret; // redacted form is 105 bytes > 100
    const { text: out, truncated } = redactAndTruncate(text, 100);
    expect(truncated).toBe(true);
    expect(out).not.toContain("ghp_k");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(100);
  });

  it("does not split multi-byte characters", () => {
    const { text: out } = redactAndTruncate("é".repeat(10), 5); // 2 bytes each
    expect(out).toBe("éé");
  });

  it("redacts a PEM whose END marker lies beyond the scan window", () => {
    const head = j("-----BEGIN ", "PRIVATE KEY-----\n");
    const text = "x" + head + "A".repeat(10_000) + j("-----END ", "PRIVATE KEY-----");
    const { text: out } = redactAndTruncate(text, 200);
    expect(out).toBe("x" + REDACTED);
  });
});
