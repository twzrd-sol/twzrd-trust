/**
 * Read the `Payment` challenges out of a WWW-Authenticate value.
 *
 * Strict on purpose: a header this parser cannot read whole gives no challenges
 * at all, so nothing is paid from a half-understood offer. Each challenge keeps
 * its raw text, so a wallet can be handed exactly the one that was approved.
 */
import type { MppChallenge } from "./mpp-hook.js";

export type ParsedPaymentChallenge = { raw: string; challenge: MppChallenge };

const MAX_HEADER = 64 * 1024;

type Param = { key: string; value: string };

/** Split into schemes with their auth-params. Returns null when the value is not well formed. */
function readSchemes(value: string): Array<{ scheme: string; raw: string; params: Param[] }> | null {
  const out: Array<{ scheme: string; raw: string; params: Param[] }> = [];
  const token = /[A-Za-z0-9!#$%&'*+.^_`|~-]+/y;
  let i = 0;
  let start = 0;
  let current: { scheme: string; raw: string; params: Param[] } | undefined;
  const skip = (chars: RegExp) => { while (i < value.length && chars.test(value[i]!)) i += 1; };
  const word = (): string | null => {
    token.lastIndex = i;
    const m = token.exec(value);
    if (!m) return null;
    i = token.lastIndex;
    return m[0];
  };
  const close = (end: number) => { if (current) current.raw = value.slice(start, end).replace(/[\s,]+$/, ""); };
  for (;;) {
    skip(/[\s,]/);
    if (i >= value.length) break;
    const at = i;
    const name = word();
    if (!name) return null;
    skip(/[ \t]/);
    if (value[i] !== "=") {
      // A token with no "=" starts the next scheme.
      close(at);
      current = { scheme: name.toLowerCase(), raw: "", params: [] };
      out.push(current);
      start = at;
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
  close(value.length);
  return out;
}

export function parsePaymentChallenges(header: string | null): ParsedPaymentChallenge[] {
  if (!header || header.length > MAX_HEADER) return [];
  const schemes = readSchemes(header);
  if (!schemes) return [];
  const found: ParsedPaymentChallenge[] = [];
  for (const { scheme, raw, params } of schemes) {
    if (scheme !== "payment") continue;
    const p = new Map(params.map((x) => [x.key, x.value]));
    const id = p.get("id"), realm = p.get("realm"), method = p.get("method"), intent = p.get("intent"), request = p.get("request");
    if (!id || !realm || !method || !intent || !request) return [];
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.from(request, "base64url").toString("utf8")); } catch { return []; }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return [];
    const expires = p.get("expires"), description = p.get("description");
    found.push({
      raw,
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
