/**
 * Secret redaction applied to ALL text leaving the daemon (file contents,
 * search matches, git output, step input/output, final responses).
 *
 * Bias: over-redact rather than leak. Rules are applied in order; PEM blocks
 * first so their bodies are never partially matched by later rules.
 * Distinctive prefixes (ghp_, AIza, AKIA, eyJ...) deliberately have NO leading \b so
 * tokens glued to other word characters (`X_ghp_...`, `aaaghp_...`) are still caught;
 * only `sk-` and `Bearer` keep one, to avoid hitting words like `disk-`/`task-`.
 */

export const REDACTED = "[REDACTED]";

interface Rule {
  name: string;
  pattern: RegExp;
  replace: string | ((...m: string[]) => string);
}

const RULES: Rule[] = [
  {
    // Terminated block, or an unterminated one (e.g. cut off by truncation) up to end of text.
    name: "pem-private-key",
    pattern:
      /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:[\s\S]*?-----END \1PRIVATE KEY-----|[\s\S]*$)/g,
    replace: REDACTED,
  },
  {
    // user:password@ in any URL (postgres://, mysql://, mongodb+srv://, redis://, https://, ...)
    name: "url-credentials",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED}@`,
  },
  {
    name: "bearer",
    pattern: /\b(Bearer\s+)[A-Za-z0-9\-._~+/]{16,}=*/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED}`,
  },
  { name: "jwt", pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: REDACTED },
  // OpenAI / Anthropic style: sk-..., sk-proj-..., sk-ant-api03-...
  { name: "sk", pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: REDACTED },
  { name: "github-pat", pattern: /github_pat_[A-Za-z0-9_]{20,}/g, replace: REDACTED },
  { name: "github-token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g, replace: REDACTED },
  { name: "google-api-key", pattern: /AIza[0-9A-Za-z_-]{30,}/g, replace: REDACTED },
  { name: "aws-access-key-id", pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  { name: "slack-token", pattern: /xox[abposr]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  {
    // Env-style assignments with a secret-ish UPPERCASE name: API_KEY=..., DB_PASSWORD: "...".
    // Case-sensitive on purpose so ordinary code (`const token = getToken()`) is left alone.
    name: "secret-assignment",
    pattern:
      /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[=:]\s*)(["']?)([^\s"'$][^\s"']{7,})\2/g,
    replace: (_m, prefix, quote) => `${prefix}${quote}${REDACTED}${quote}`,
  },
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, rule.replace as (substring: string, ...args: string[]) => string);
  }
  return out;
}

/**
 * Redact, THEN truncate to at most `maxBytes` UTF-8 bytes. Redacting first means a
 * secret straddling the cut can never survive as an unrecognisable partial prefix.
 * Input is pre-cut to a bounded window (4x) to cap regex cost; anything beyond the
 * window is discarded anyway, and an unterminated PEM block is redacted to the end.
 */
export function redactAndTruncate(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const window = text.length > maxBytes * 4 ? text.slice(0, maxBytes * 4) : text;
  const redacted = redactSecrets(window);
  const buf = Buffer.from(redacted, "utf8");
  if (buf.byteLength <= maxBytes && window === text) return { text: redacted, truncated: false };
  // Decoding a cut that splits a code point yields a trailing U+FFFD; drop it.
  const sliced = new TextDecoder("utf-8").decode(buf.subarray(0, maxBytes)).replace(/\uFFFD$/, "");
  return { text: sliced, truncated: true };
}
