import { atomic, isRecord, sameAddress, unixTime } from "./util.js";

export type Network = "base" | "solana";

export const USDC: Record<Network, string> = {
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
};

/** CAIP-2 names (x402 v2) and the short names x402 v1 used. */
const NETWORK: Record<string, Network> = {
  "eip155:8453": "base",
  base: "base",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana",
  solana: "solana",
};

export interface Offer {
  scheme: string;
  /** null: a network this tool cannot read. */
  network: Network | null;
  networkName: string;
  /** null: missing, or not a whole number of base units. */
  amount: bigint | null;
  payTo: string;
  asset: string;
  /** What this entry is for. x402 v2 says it once for all entries, and that counts; v1 says it on each. */
  resource: string | null;
}

export interface Quote {
  offers: Offer[];
  /** The one address the quote is for; null when it names none, or several. */
  resource: string | null;
  /** The body of a saved response has an offer, on a network this tool reads, that its PAYMENT-REQUIRED header does not. */
  headerBodyDiffer: boolean;
  /** The saved response's own Date header, when it has one. Set by the seller's server, not signed. */
  dateUnix: number | null;
  /** The JSON documents in the file, the one the terms came from first. A signed offer sits beside accepts[]. */
  docs: unknown[];
}

/** What the quote is for: the address of the entry the payment was judged against, when there is one. */
export const resourceOf = (quote: Quote, judged: Offer | null): string | null => (judged === null ? quote.resource : judged.resource);

export class QuoteError extends Error {}

const url = (r: unknown): string | null => (typeof r === "string" ? r : isRecord(r) && typeof r["url"] === "string" ? r["url"] : null);

export function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

export function offer(v: unknown): Offer {
  if (!isRecord(v)) throw new QuoteError("an entry of accepts[] is not an object");
  const { scheme, network, payTo, asset } = v;
  if (typeof scheme !== "string" || typeof network !== "string" || typeof payTo !== "string" || typeof asset !== "string") {
    throw new QuoteError("an entry of accepts[] has no scheme, network, payTo or asset");
  }
  return {
    scheme,
    network: Object.hasOwn(NETWORK, network) ? NETWORK[network]! : null,
    networkName: network,
    amount: atomic(v["amount"] ?? v["maxAmountRequired"]),
    payTo,
    asset,
    resource: url(v["resource"]),
  };
}

export function fromJson(v: unknown): Quote {
  if (!isRecord(v)) throw new QuoteError("the quote is not a JSON object");
  // A 402 (accepts[]), a signed payment payload (accepted), or one bare entry.
  const list = Array.isArray(v["accepts"]) ? v["accepts"] : isRecord(v["accepted"]) ? [v["accepted"]] : "payTo" in v ? [v] : null;
  if (list === null) throw new QuoteError("no accepts[] in the quote: this does not look like an x402 402 response");
  if (list.length === 0) throw new QuoteError("accepts[] is empty: the seller quoted nothing");
  const all = url(v["resource"]);
  const offers = list.map(offer).map((o) => ({ ...o, resource: all ?? o.resource }));
  const first = offers[0]!.resource;
  return { offers, resource: offers.every((o) => o.resource === first) ? first : null, headerBodyDiffer: false, dateUnix: null, docs: [v] };
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function fromBase64(text: string): unknown {
  const t = text.trim();
  return /^[A-Za-z0-9+/_-]+={0,2}$/.test(t) ? parseJson(Buffer.from(t, "base64").toString("utf8")) : undefined;
}

/** Same terms, however spelled: v1 and v2 name one network differently, and Base addresses ignore case. */
export const sameTerms = (a: Offer, b: Offer): boolean =>
  (a.network ?? a.networkName) === (b.network ?? b.networkName) && a.scheme === b.scheme && a.amount === b.amount && sameAddress(a.payTo, b.payTo) && sameAddress(a.asset, b.asset);

/**
 * Whether an accepts[] list may ask for other terms on the network an offer names. Entries that name a network this tool
 * does not know in the other spelling can each be for that one, so they count when no entry names it outright.
 */
export function mayDiffer(accepts: unknown[], o: Offer): boolean {
  if (accepts.length > MAX_ENTRIES) return true;
  const named = accepts.filter(isRecord).filter((e) => typeof e["network"] === "string").map((entry) => ({ entry, name: entry["network"] as string }));
  const same = named.filter(({ name }) => (Object.hasOwn(NETWORK, name) ? NETWORK[name] : name) === (o.network ?? o.networkName)).map((e) => e.entry);
  if (same.length > 0) return listedIn(same, o) !== "yes";
  return o.network === null && named.some(({ entry, name }) => !Object.hasOwn(NETWORK, name) && otherSpelling(name, o.networkName) && listedIn([{ ...entry, network: o.networkName }], o) !== "yes");
}
/** One name as x402 v1 wrote networks ("polygon"), the other as v2 does ("eip155:137"). */
const otherSpelling = (a: string, b: string): boolean => a.includes(":") !== b.includes(":");

/** No real 402 comes near this many entries; what lies beyond is not read, and never counts as read. */
const MAX_ENTRIES = 1000;

/** The whole 402 names one resource in v2. In v1 only entries for these payment terms apply. */
export function resourceAgrees(doc: unknown, terms: Offer, signed: string): boolean {
  if (!isRecord(doc)) return true;
  const all = url(doc["resource"]);
  if (doc["resource"] != null) return all !== null && sameUrl(all, signed);
  const list = doc["accepts"];
  if (!Array.isArray(list)) return true;
  if (list.length > MAX_ENTRIES) return false;
  // As in mayDiffer, consider the other network spelling only if there is no direct match.
  const indirect = terms.network === null && !list.some((e) => isRecord(e) && e["network"] === terms.networkName);
  for (const entry of list) {
    if (!isRecord(entry) || entry["resource"] == null) continue;
    try {
      const o = offer(entry);
      const candidate = indirect && o.network === null && otherSpelling(o.networkName, terms.networkName) ? { ...o, networkName: terms.networkName } : o;
      if (sameTerms(candidate, terms) && (o.resource === null || !sameUrl(o.resource, signed))) return false;
    } catch (e) {
      if (!(e instanceof QuoteError)) throw e;
      // Unreadable terms are handled by listedIn.
    }
  }
  return true;
}

/**
 * How a signed offer compares with the terms listed in a 402. "unknown" when a listed entry cannot be read, or names a
 * network this tool does not know in the x402 v1 way ("polygon") while the signature uses the v2 way ("eip155:137").
 */
export function listedIn(accepts: unknown[], terms: Offer): "yes" | "no" | "unknown" {
  if (accepts.length > MAX_ENTRIES) return "unknown";
  let doubt = false;
  for (const entry of accepts) {
    let o: Offer;
    try {
      o = offer(entry);
    } catch (e) {
      if (!(e instanceof QuoteError)) throw e;
      doubt = true;
      continue;
    }
    if (sameTerms(o, terms)) return "yes";
    const spelled = o.network === null && terms.network === null && otherSpelling(o.networkName, terms.networkName);
    if (o.amount === null || (spelled && sameTerms({ ...o, networkName: terms.networkName }, terms))) doubt = true;
  }
  return doubt ? "unknown" : "no";
}

/**
 * Accepts what people actually save: the 402 body, the PAYMENT-REQUIRED header value, a whole
 * response with headers (`curl -i`), a payment payload, or one accepts[] entry.
 */
export function parseQuote(text: string): Quote {
  const input = text.replace(/^\uFEFF/, "").trim();
  if (input === "") throw new QuoteError("the quote is empty");
  const whole = parseJson(input);
  if (whole !== undefined) return fromJson(whole);
  const bare = fromBase64(input);
  if (bare !== undefined) return fromJson(bare);

  const split = input.search(/\r?\n\r?\n/);
  const head = split < 0 ? input : input.slice(0, split);
  const header = /^payment-required:[ \t]*(\S+)[ \t]*\r?$/im.exec(head);
  // The seller writes this header: no pattern here may backtrack over a long one.
  const date = /^date:(.*)$/im.exec(head)?.[1]!.trim() ?? "";
  const dateUnix = date.length > 100 ? null : unixTime(Math.floor(Date.parse(date) / 1000));
  const body = split < 0 ? undefined : parseJson(input.slice(split).trim());
  const fromBody = isRecord(body) && Array.isArray(body["accepts"]) && body["accepts"].length > 0 ? fromJson(body) : null;
  if (header) {
    const decoded = fromBase64(header[1]!);
    if (decoded === undefined) throw new QuoteError("the PAYMENT-REQUIRED header is not base64 JSON");
    const quote = fromJson(decoded);
    return { ...quote, dateUnix, docs: [decoded, body].filter(isRecord), headerBodyDiffer: fromBody !== null && fromBody.offers.some((o) => o.network !== null && !quote.offers.some((h) => sameTerms(h, o))) };
  }
  if (fromBody) return { ...fromBody, dateUnix };
  throw new QuoteError("the quote is not JSON, a PAYMENT-REQUIRED header or a saved 402 response");
}

const JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/;
/** Every JSON document in a saved file: JSON, base64 JSON, a bare JWS, or the headers and body of a saved response. */
export function savedDocs(text: string): unknown[] {
  const input = text.replace(/^\uFEFF/, "").trim();
  if (JWS.test(input)) return [{ format: "jws", signature: input }];
  const whole = parseJson(input) ?? fromBase64(input);
  if (whole !== undefined) return [typeof whole === "string" && JWS.test(whole) ? { format: "jws", signature: whole } : whole];
  const split = input.search(/\r?\n\r?\n/);
  const head = split < 0 ? input : input.slice(0, split);
  const headers = [...head.matchAll(/^(?:x-)?payment-(?:required|response):[ \t]*(\S+)[ \t]*\r?$/gim)].map((m) => fromBase64(m[1]!));
  return [...headers, split < 0 ? undefined : parseJson(input.slice(split).trim())].filter((d) => d !== undefined);
}
