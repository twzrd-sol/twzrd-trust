/**
 * Read the `Payment` challenges out of a WWW-Authenticate value.
 *
 * Strict on purpose: a header this parser cannot read whole gives no challenges
 * at all, so nothing is paid from a half-understood offer. The wallet is never
 * handed the seller's own text: `header` is rebuilt from the fields that were
 * read, so a more lenient parser in the wallet cannot see a different payment.
 */
import type { MppChallenge } from "./mpp-hook.js";

/** `header` is a WWW-Authenticate value with this one challenge, in one unambiguous spelling. */
export type ParsedPaymentChallenge = { header: string; challenge: MppChallenge };

const MAX_HEADER = 64 * 1024;

type Param = { key: string; value: string };

/** Fields the MPP challenge defines, in the order they are written back. The seller checks the ones it sent, so all are kept. */
const FIELDS = ["id", "realm", "method", "intent", "request", "description", "digest", "expires", "header", "opaque"] as const;

/**
 * Decode only base64url that has one reading. Decoders disagree about stray
 * characters (Node skips them, others read them as zero bits), so the same text
 * could be $10 here and $900 in the wallet. Text that does not encode back to
 * itself is refused.
 */
export function strictBase64UrlJson(text: string): unknown {
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw new Error("not canonical base64url");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function writeHeader(p: Map<string, string>): string | null {
  const parts: string[] = [];
  for (const key of FIELDS) {
    const value = p.get(key);
    if (value === undefined) continue;
    if (/[\x00-\x1f\x7f]/.test(value)) return null;
    const quoted = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    parts.push(`${key}="${quoted}"`);
  }
  return `Payment ${parts.join(", ")}`;
}

/** Split into schemes with their auth-params. Returns null when the value is not well formed. */
function readSchemes(value: string): Array<{ scheme: string; params: Param[] }> | null {
  const out: Array<{ scheme: string; params: Param[] }> = [];
  const token = /[A-Za-z0-9!#$%&'*+.^_`|~-]+/y;
  let i = 0;
  let current: { scheme: string; params: Param[] } | undefined;
  const skip = (chars: RegExp) => { while (i < value.length && chars.test(value[i]!)) i += 1; };
  const word = (): string | null => {
    token.lastIndex = i;
    const m = token.exec(value);
    if (!m) return null;
    i = token.lastIndex;
    return m[0];
  };
  for (;;) {
    skip(/[\s,]/);
    if (i >= value.length) break;
    const name = word();
    if (!name) return null;
    skip(/[ \t]/);
    if (value[i] !== "=") {
      // A token with no "=" starts the next scheme.
      current = { scheme: name.toLowerCase(), params: [] };
      out.push(current);
      continue;
    }
    if (!current) return null;
    i += 1;
    skip(/[ \t]/);
    let text = "";
    if (value[i] === '"') {
      i += 1;
      let done = false;
      while (i < value.length) {
        const c = value[i]!;
        i += 1;
        if (c === '"') { done = true; break; }
        if (c !== "\\") { text += c; continue; }
        const hex = /^u([0-9a-fA-F]{4})/.exec(value.slice(i, i + 5));
        if (hex) { text += String.fromCharCode(Number.parseInt(hex[1]!, 16)); i += 5; continue; }
        if (i >= value.length) return null;
        text += value[i]!;
        i += 1;
      }
      if (!done) return null;
    } else {
      const from = i;
      while (i < value.length && value[i] !== "," && !/\s/.test(value[i]!)) i += 1;
      text = value.slice(from, i);
      if (!text) return null;
    }
    const key = name.toLowerCase();
    if (current.params.some((p) => p.key === key)) return null;
    current.params.push({ key, value: text });
  }
  return out;
}

export function parsePaymentChallenges(header: string | null): ParsedPaymentChallenge[] {
  if (!header || header.length > MAX_HEADER) return [];
  const schemes = readSchemes(header);
  if (!schemes) return [];
  const found: ParsedPaymentChallenge[] = [];
  for (const { scheme, params } of schemes) {
    if (scheme !== "payment") continue;
    const p = new Map(params.map((x) => [x.key, x.value]));
    const id = p.get("id"), realm = p.get("realm"), method = p.get("method"), intent = p.get("intent"), request = p.get("request");
    if (!id || !realm || !method || !intent || !request) return [];
    let decoded: unknown;
    try { decoded = strictBase64UrlJson(request); } catch { return []; }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return [];
    const expires = p.get("expires"), description = p.get("description");
    const rebuilt = writeHeader(p);
    if (!rebuilt) return [];
    found.push({
      header: rebuilt,
      challenge: {
        id, realm, method, intent,
        request: decoded as Record<string, unknown>,
        ...(expires !== undefined ? { expires } : {}),
        ...(description !== undefined ? { description } : {}),
      },
    });
  }
  return found;
}
