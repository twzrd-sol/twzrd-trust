// Signed x402 offers and receipts in JWS form (the offer-receipt extension, v0.6).
import { verify as verifySignature } from "node:crypto";
import type { Status } from "./bill.js";
import { NetError } from "./http.js";
import { didKeys, hostName, KeyError, keyFor, multibaseKey, sameKind, type Alg, type PublishedKey } from "./keys.js";
import { offer, QuoteError, type Offer } from "./quote.js";
import { isRecord, unixTime, type Json } from "./util.js";

export type Kind = "offer" | "receipt";

/** One signed thing as it was found in the file. Where it was found is only a hint: the signed text says what it is. */
export interface Found {
  foundAs: Kind | null;
  format: string;
  token: string | null;
}

/** Signed things in one JSON document: a 402, a settlement response, or the bare { format, signature } object. */
export function findSigned(doc: unknown): Found[] {
  if (!isRecord(doc)) return [];
  const one = (v: unknown, foundAs: Kind | null): Found[] =>
    isRecord(v) && typeof v["format"] === "string" ? [{ foundAs, format: v["format"], token: typeof v["signature"] === "string" ? v["signature"] : null }] : [];
  const extension = isRecord(doc["extensions"]) ? doc["extensions"]["offer-receipt"] : undefined;
  const info = isRecord(extension) ? extension["info"] : undefined;
  if (!isRecord(info)) return one(doc, null);
  return [...(Array.isArray(info["offers"]) ? info["offers"].flatMap((o) => one(o, "offer")) : []), ...one(info["receipt"], "receipt")];
}

const ALGS: readonly string[] = ["EdDSA", "ES256", "ES256K"] satisfies Alg[];
const MAX_TOKEN = 64 * 1024;

export interface Signed {
  kind: Kind;
  /** The site the signed text is about. */
  host: string;
  resource: string;
  alg: Alg;
  /** The signer as the token names it: a DID, and the full name of one of its keys. */
  did: string;
  kid: string;
  payload: Json;
  /** An offer's terms; null for a receipt. */
  terms: Offer | null;
  /** When an offer stops being valid, or when a receipt was issued. */
  timeUnix: number | null;
  signed: Buffer;
  signature: Buffer;
  /** The key inside the token, if any. It proves nothing, but it may not differ from the published one. */
  jwk: unknown;
}
class Unreadable extends Error {}

function part(text: string): Json {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "base64url")));
  } catch {
    v = undefined;
  }
  if (!isRecord(v)) throw new Unreadable("it is not a readable JWS");
  return v;
}

/** Reads a token without judging it. Throws Unreadable. */
function readToken(found: Found): Signed {
  if (found.format !== "jws") throw new Unreadable(found.format === "eip712" ? "it is signed in the EIP-712 format, which this version does not verify" : "it is in a format this version does not verify");
  const pieces = found.token === null || found.token.length > MAX_TOKEN ? null : /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(found.token);
  if (pieces === null) throw new Unreadable("it is not a readable JWS");
  const [, h, p, s] = pieces as unknown as [string, string, string, string];
  const [header, payload] = [part(h), part(p)];
  const { alg, kid, jwk } = header;
  if (typeof alg !== "string" || !ALGS.includes(alg)) throw new Unreadable("its signature type is not one this version verifies");
  if ("crit" in header || "b64" in header) throw new Unreadable("it uses a JWS extension this version does not know");
  if (typeof kid !== "string" || !kid.startsWith("did:") || !kid.includes("#")) throw new Unreadable("it does not name its signer");

  const resource = payload["resourceUrl"];
  let host = "";
  try {
    const url = new URL(resource as string);
    if (url.protocol === "https:" || url.protocol === "http:") host = url.hostname;
  } catch { /* host stays empty */ }
  if (payload["version"] !== 1 || typeof resource !== "string" || host === "") throw new Unreadable("its text is not a version 1 x402 offer or receipt");
  const base = { host, resource, alg: alg as Alg, kid, did: kid.slice(0, kid.indexOf("#")), payload, jwk, signed: Buffer.from(`${h}.${p}`), signature: Buffer.from(s, "base64url") };
  // An offer names a price and who to pay; a receipt names who paid. Nothing may read as both.
  const [asOffer, asReceipt] = ["payTo" in payload || "amount" in payload, "payer" in payload];
  if (asOffer && !asReceipt) {
    let terms: Offer;
    try {
      terms = offer(payload);
    } catch (e) {
      throw e instanceof QuoteError ? new Unreadable("its text is not a version 1 x402 offer or receipt") : e;
    }
    if (terms.amount !== null && !(payload["validUntil"] !== undefined && payload["validUntil"] !== 0 && unixTime(payload["validUntil"]) === null)) {
      return { ...base, kind: "offer", terms, timeUnix: unixTime(payload["validUntil"]) || null };
    }
  } else if (asReceipt && !asOffer && typeof payload["payer"] === "string" && typeof payload["network"] === "string" && unixTime(payload["issuedAt"]) !== null) {
    return { ...base, kind: "receipt", terms: null, timeUnix: unixTime(payload["issuedAt"]) };
  }
  throw new Unreadable("its text is not a version 1 x402 offer or receipt");
}

const fits = (s: Signed, key: PublishedKey): boolean => {
  const k = keyFor(s.alg, key.jwk);
  try {
    return k !== null && verifySignature(s.alg === "EdDSA" ? null : "sha256", s.signed, s.alg === "EdDSA" ? k : { key: k, dsaEncoding: "ieee-p1363" }, s.signature);
  } catch {
    return false;
  }
};

/** The x402 rule: a key carried in the token must be the very key that was looked up. null when it is, or none is carried. */
const carriedProblem = (s: Signed, key: PublishedKey): [Status, string] | null => {
  if (s.jwk === undefined || s.jwk === null) return null;
  const inside = isRecord(s.jwk) ? s.jwk : {};
  const [carried, looked] = [keyFor(s.alg, { ...inside, use: undefined }), keyFor(s.alg, key.jwk)];
  const otherKind = typeof inside["kty"] === "string" && !sameKind(s.alg, inside);
  if (!otherKind && (carried === null || looked === null)) return ["unknown", "The signature fits, but the token also carries a key this version cannot read. The x402 rules require that key to be the one that signed."];
  return !otherKind && carried!.equals(looked!) ? null : ["fail", "The key inside the token is not the key that signed it, which the x402 rules do not allow."];
};

export interface Trust {
  /** The site the user says they dealt with. The only place a key is ever fetched from. */
  seller?: string;
  /** Keys the user saved, and what to call the file they came from. */
  keys?: { list: PublishedKey[]; from: string };
  offline?: boolean;
  /** Reads https://HOST/.well-known/did.json. */
  fetchDid: (host: string) => Promise<unknown>;
}
export interface Verdict {
  status: Status;
  detail: string;
  signed: Signed | null;
  foundAs: Kind | null;
  /** Who signed, in words, once that is established. */
  signer: string | null;
}

/**
 * Checks one signed offer or receipt. The names in it are compared before anything is sent, and a request goes only
 * to the site the user named: a file from a stranger can neither pick an address nor learn that it was opened.
 */
export async function checkSigned(found: Found, trust: Trust): Promise<Verdict> {
  let s: Signed;
  const say = (status: Status, detail: string, signed: Signed | null, signer: string | null = null): Verdict => ({ status, detail, signed, foundAs: found.foundAs, signer });
  try {
    s = readToken(found);
  } catch (e) {
    if (e instanceof Unreadable) return say("unknown", `The signature was not checked: ${e.message}.`, null);
    throw e;
  }
  const { seller, keys } = trust;
  const web = /^did:web:([^:%/?]+)$/.exec(s.did);
  const signerHost = web === null ? null : hostName(web[1]!);

  // Before any request: the names must already agree.
  if (seller !== undefined && s.host !== seller) return say("fail", `This is signed for ${s.host}, not for ${seller}.`, s);
  if (seller !== undefined && signerHost !== null && signerHost !== seller) return say("fail", `This names ${signerHost} as its signer, not ${seller}.`, s);
  if (found.foundAs !== null && found.foundAs !== s.kind) return say("fail", `The signed text is ${s.kind === "offer" ? "an offer" : "a receipt"}, but the file presents it as ${found.foundAs === "offer" ? "an offer" : "a receipt"}.`, s);

  if (s.did.startsWith("did:key:")) {
    const jwk = multibaseKey(s.did.slice("did:key:".length));
    if (jwk === null) return say("unknown", "The signature was not checked: its key is written in a form this version does not read.", s);
    if (!fits(s, { id: s.kid, jwk })) return say("fail", "The signature does not match the text. It was altered, or signed with another key.", s);
    const carried = carriedProblem(s, { id: s.kid, jwk });
    if (carried !== null) return say(...carried, s);
    if (keys?.list.some((k) => fits(s, k))) return say("pass", `Unaltered, and signed with a key in ${keys.from}.`, s, `a key in ${keys.from}`);
    return say("unknown", `Unaltered since it was signed, but the signer is a bare key that names no site. Nothing here ties it to ${s.host}.`, s);
  }
  if (web === null) return say("unknown", "The signature was not checked: its signer is named in a way this version cannot look up.", s);
  if (signerHost === null) return say("unknown", "The signature was not checked: its signer is not a public site.", s);
  if (signerHost !== s.host) return say("unknown", `This is about ${s.host} but names ${signerHost} as its signer. Nothing here shows that ${signerHost} may sign for ${s.host}.`, s);

  let list: PublishedKey[];
  let from: string;
  if (keys !== undefined) {
    [list, from] = [keys.list.filter((k) => k.id === null || k.id === s.kid), keys.from];
    if (list.length === 0) return say("unknown", `The signature was not checked: ${from} does not hold the key it names.`, s);
  } else {
    if (trust.offline) return say("unknown", `The signature was not checked: the key is on ${signerHost}, and you used --offline. Save its key file and pass it with --keys.`, s);
    if (seller === undefined) return say("unknown", `The signature was not checked: it names ${signerHost} as its signer. If that is who you dealt with, add --seller ${signerHost} to fetch its key.`, s);
    from = `${signerHost}'s published key file`;
    try {
      list = didKeys(await trust.fetchDid(seller), s.did).filter((k) => k.id === s.kid);
    } catch (e) {
      if (e instanceof NetError) return say("unknown", `The signature was not checked: ${e.message}.`, s);
      if (e instanceof KeyError) return say("unknown", `The signature was not checked: ${signerHost}'s key file could not be used, because ${e.message}.`, s);
      throw e;
    }
    if (list.length === 0) return say("unknown", `The signature was not checked: ${signerHost} does not list the key it names today. Sites change keys, so this can be an older one.`, s);
  }
  const match = list.find((k) => fits(s, k));
  const carried = match === undefined ? null : carriedProblem(s, match);
  if (carried !== null) return say(...carried, s);
  // A saved key without a name says nothing about whose it is; only the text claims that, unless the user named the seller.
  if (match?.id === null && seller === undefined) return say("pass", `Unaltered, and signed with a key in ${from}. That key names no site: that it belongs to ${signerHost} is only what the text says.`, s, `a key in ${from}`);
  if (match !== undefined) return say("pass", `Unaltered, and signed by ${signerHost} with a key in ${from}.`, s, signerHost);
  // A published key that cannot be read says nothing about the signature.
  if (list.every((k) => sameKind(s.alg, k.jwk) && keyFor(s.alg, k.jwk) === null)) return say("unknown", `The signature was not checked: the key in ${from} cannot be read.`, s);
  return say("fail", `The signature does not match the key in ${from}. The text was altered, someone else signed it, or ${signerHost} has replaced that key under the same name.`, s);
}
