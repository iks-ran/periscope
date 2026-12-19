/**
 * Replace inline image data in structured tool results with a short placeholder: base64 pixels
 * are no use to a reviewer, can't be redacted, and would fill the store (64 KB per step).
 *
 * Only known image BLOCKS are touched. Strings are never searched or parsed, so base64 that a
 * command printed (Bash stdout, a file's text) stays as it is. No zod here: the hook loads this.
 */

/** Shorter or non-base64 values are left alone: they are not worth hiding from a reviewer. */
const BASE64_START = /^[A-Za-z0-9+/_-]{64}/;
const DATA_URL = /^data:([^;,]{0,100})(?:;[^;,]{1,100}){0,5};base64,/i;
const MIME = /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,60}$/i;
const MAX_DEPTH = 20;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** Mime type and base64 length of an image block carrying inline data, else undefined. */
function inlineImage(o: Json): { mime: unknown; chars: number } | undefined {
  const found = (data: unknown, mime: unknown) => (typeof data === "string" && BASE64_START.test(data) ? { mime, chars: data.length } : undefined);
  if (o.type === "input_image") {
    // Codex view_image / OpenAI: { type, image_url: "data:<mime>;base64,..." }. Remote URLs stay.
    if (typeof o.image_url !== "string") return undefined;
    const m = DATA_URL.exec(o.image_url.slice(0, 1024));
    return m ? found(o.image_url.slice(m[0].length), m[1]) : undefined;
  }
  if (o.type !== "image") return undefined;
  if (isObj(o.source)) return o.source.type === "base64" ? found(o.source.data, o.source.media_type) : undefined; // Anthropic
  if (isObj(o.file)) return found(o.file.base64, o.file.type); // Claude Code's Read result
  return found(o.data, o.mimeType); // MCP
}

/** Copy of `v` with every inline image block replaced by a text block. Idempotent. */
export function omitImages(v: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => omitImages(x, depth + 1));
  const img = inlineImage(v as Json);
  if (img) {
    const mime = typeof img.mime === "string" && MIME.test(img.mime) ? img.mime : "unknown type";
    return { type: "text", text: `[image omitted: ${mime}, ~${Math.ceil(img.chars / 1024)} KB base64]` };
  }
  const out: Json = {};
  for (const [k, x] of Object.entries(v)) out[k] = omitImages(x, depth + 1);
  return out;
}
