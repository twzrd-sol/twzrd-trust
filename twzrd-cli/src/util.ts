export type Json = Record<string, unknown>;

export const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Atomic USDC (6 decimals) to an exact decimal string. No floats. */
export function usdc(atomic: bigint): string {
  const neg = atomic < 0n;
  const s = (neg ? -atomic : atomic).toString().padStart(7, "0");
  const frac = s.slice(-6).replace(/0+$/, "");
  return (neg ? "-" : "") + s.slice(0, -6) + (frac ? "." + frac : "");
}

/** Text from a seller, a file or a server, made safe to print: no control, bidi or invisible characters. */
export function clean(v: unknown, max = 200): string {
  const s = String(v).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}]/gu, "?");
  return s.length > max ? s.slice(0, max) + "..." : s;
}

const ATOMIC = /^(0|[1-9][0-9]{0,38})$/;
export const atomic = (v: unknown): bigint | null => (typeof v === "string" && ATOMIC.test(v) ? BigInt(v) : null);

/** Seconds since 1970 up to the year 5138, or null: anything else is not a date this tool should print. */
export const unixTime = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 1e11 ? v : null);

/** Addresses compare without case on Base only; Solana addresses are case-sensitive. */
export const sameAddress = (a: string, b: string): boolean =>
  a === b || (/^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() === b.toLowerCase());
