/**
 * The trust service's base URL. No imports, so every lookup that resolves its
 * own base (config, wash default, payer screen, directory, quick tier) can use
 * the one rule. cloudflare-base.ts restates it, because that module imports
 * no package code.
 *
 * https, or plain http to a loopback address (a local test server). Over plain
 * http to another machine, anyone on the path can turn a block into an allow.
 * A bad value throws, so nothing is approved. The value is not repeated in the
 * error: a base URL can carry a token.
 */
export function checkedIntelBase(raw: string): string {
  if (typeof raw !== "string") throw new Error("[twzrd] intelBase is not a URL");
  // The URL parser drops spaces and control characters at both ends. Drop them
  // here too: the value is used as text with a path appended, and a space left
  // before that path would make every call fail as an outage.
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  const text = raw.slice(start, end);
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Error("[twzrd] intelBase is not a URL");
  }
  const host = u.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error("[twzrd] intelBase must be an https URL (plain http is accepted for a loopback address only)");
  }
  return text.replace(/\/+$/, "");
}
