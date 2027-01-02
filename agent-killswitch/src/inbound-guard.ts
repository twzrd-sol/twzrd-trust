/**
 * Who may call the proxy. It holds the operator's upstream API key and has no
 * sign-in, so before this guard a page open in the operator's browser could
 * spend on that key (a cross-site POST needs no permission from the proxy),
 * read the answers through DNS rebinding (the Host header was not checked),
 * and POST /kill. The guard refuses what only a browser sends and, on a
 * loopback listener, any Host that is not that listener.
 *
 * It is not a sign-in: another process on the machine can still call the
 * proxy. That is the documented trust boundary.
 */
import type { IncomingHttpHeaders } from "node:http";

export type InboundRefusal = "browser_origin_not_allowed" | "host_not_allowed";

export interface InboundContext {
  /** The local address the connection arrived on (socket.localAddress). */
  localAddress: string | undefined;
  /** The local port the connection arrived on (socket.localPort). */
  localPort: number | undefined;
  /** Extra Host values to accept, lowercase, as `host` or `host:port`. */
  allowedHosts?: ReadonlySet<string>;
}

/** 127.0.0.0/8, ::1, and the IPv4-mapped form Node reports on a dual-stack socket. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase();
  if (a === "::1") return true;
  const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
  return /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(v4);
}

/** KILLSWITCH_ALLOWED_HOSTS: comma-separated `host` or `host:port`, for a container or LAN listener. */
export function parseAllowedHosts(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const host = part.trim().toLowerCase();
    if (/^[a-z0-9.\-[\]:]{1,255}$/.test(host)) out.add(host);
  }
  return out;
}

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

function hostAllowed(hostHeader: string, port: number | undefined, extra: ReadonlySet<string>): boolean {
  if (extra.has(hostHeader)) return true;
  // `host` alone in the allow-list accepts that name on any port.
  const bare = hostHeader.startsWith("[") ? hostHeader.replace(/\]:\d+$/, "]") : hostHeader.replace(/:\d+$/, "");
  if (extra.has(bare)) return true;
  if (port === undefined) return false;
  const names = ["127.0.0.1", "localhost", "[::1]"];
  // A client leaves the port out of Host only for port 80.
  return names.some((n) => hostHeader === `${n}:${port}` || (port === 80 && hostHeader === n));
}

/**
 * null when the request may proceed, else why it is refused.
 *
 * - Any Origin header is refused. Browsers send it on every cross-site request
 *   that can carry a body, and on same-site POSTs. The proxy offers no CORS,
 *   so no browser client could read an answer anyway.
 * - Sec-Fetch-Site other than "none" is refused: that catches cross-site GETs,
 *   which carry no Origin. "none" is a person typing the address.
 * - On a loopback connection the Host must name this listener. A page that
 *   rebinds its own name to 127.0.0.1 still sends its own name as Host.
 * - On any other listener (a container, a LAN address) the Host is checked
 *   only when KILLSWITCH_ALLOWED_HOSTS is set, because the name callers use
 *   is the operator's to choose.
 */
export function inboundRefusal(headers: IncomingHttpHeaders, ctx: InboundContext): InboundRefusal | null {
  if (headers.origin !== undefined) return "browser_origin_not_allowed";
  const site = single(headers["sec-fetch-site"]);
  if (site !== undefined && site.trim().toLowerCase() !== "none") return "browser_origin_not_allowed";

  const extra = ctx.allowedHosts ?? new Set<string>();
  const loopback = isLoopbackAddress(ctx.localAddress);
  if (!loopback && extra.size === 0) return null;
  const hostHeader = (single(headers.host) ?? "").trim().toLowerCase();
  if (!hostHeader) return "host_not_allowed";
  return hostAllowed(hostHeader, loopback ? ctx.localPort : undefined, extra) ? null : "host_not_allowed";
}

export const INBOUND_REFUSAL_MESSAGE: Record<InboundRefusal, string> = {
  browser_origin_not_allowed:
    "agent-killswitch answers local, non-browser clients only: a request from a web page is refused",
  host_not_allowed:
    "the Host header does not name this proxy; set KILLSWITCH_ALLOWED_HOSTS to the name your clients use",
};
