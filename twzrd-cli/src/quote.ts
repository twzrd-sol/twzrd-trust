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
  /** What this entry is for: x402 v1 says it on each entry, v2 once for all of them. */
  resource: string | null;
}

export interface Quote {
  offers: Offer[];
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
  const offers = list.map(offer).map((o) => ({ ...o, resource: o.resource ?? all }));
  return { offers, resource: all ?? offers[0]!.resource, headerBodyDiffer: false, dateUnix: null, docs: [v] };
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
 * The accepts[] entries for the network an offer names. An entry that names a network this tool does not know in the
 * other spelling can be for the same one, so it is included under the offer's own name for it.
 */
export const onNetwork = (accepts: unknown[], o: Offer): unknown[] =>
  accepts.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry["network"] !== "string") return [];
    const name = entry["network"];
    if ((Object.hasOwn(NETWORK, name) ? NETWORK[name] : name) === (o.network ?? o.networkName)) return [entry];
    return o.network === null && !Object.hasOwn(NETWORK, name) && otherSpelling(name, o.networkName) ? [{ ...entry, network: o.networkName }] : [];
  });
/** One name as x402 v1 wrote networks ("polygon"), the other as v2 does ("eip155:137"). */
const otherSpelling = (a: string, b: string): boolean => a.includes(":") !== b.includes(":");

/**
 * How a signed offer compares with the terms listed in a 402. "unknown" when a listed entry cannot be read, or names a
 * network this tool does not know in the x402 v1 way ("polygon") while the signature uses the v2 way ("eip155:137").
 */
export function listedIn(accepts: unknown[], terms: Offer): "yes" | "no" | "unknown" {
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
