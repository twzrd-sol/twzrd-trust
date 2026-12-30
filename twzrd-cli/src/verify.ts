// `twzrd verify receipt`, and the signer check in `twzrd check bill`.
import type { Check, Status } from "./bill.js";
import { fetchDid, hostName, parseKeyFile } from "./keys.js";
import { listedIn, mayDiffer, resourceAgrees, resourceOf, sameTerms, sameUrl, savedDocs, USDC, type Offer, type Quote } from "./quote.js";
import { EXIT, fileName, isoTime, print, read, Usage, type Io, type Report } from "./report.js";
import { checkSigned, findSigned, type Found, type Kind, type Signed, type Trust, type Verdict } from "./signed.js";
import { checkTwzrd, findTwzrd } from "./twzrd.js";
import { clean, isRecord, sameAddress, usdc, type Json } from "./util.js";

const MAX_ITEMS = 10;
export interface TrustOptions { seller?: string; keys?: string; offline?: boolean }

/** What the user vouches for. Every request made under it is recorded in `sent`, and a site is asked once. */
export function trustFrom(v: TrustOptions, io: Io, sent: string[]): Trust {
  const seller = v.seller === undefined ? undefined : hostName(v.seller);
  if (seller === null) throw new Usage("--seller is a site name such as api.example.com");
  const asked = new Map<string, Promise<unknown>>();
  return {
    ...(seller === undefined ? {} : { seller }),
    ...(v.keys === undefined ? {} : { keys: { list: read(v.keys, "key", 1, io, (t) => parseKeyFile(JSON.parse(t))), from: fileName(v.keys) } }),
    ...(v.offline ? { offline: true } : {}),
    fetchDid: (host) => {
      if (!asked.has(host)) {
        sent.push(`a request for its key file to ${host}`);
        asked.set(host, (io.getDid ?? fetchDid)(host));
      }
      return asked.get(host)!;
    },
  };
}

/** `lists` holds the accepts[] of every JSON document in the file, shared by all items; `at` is the one the signature is in. */
interface Item { found: Found; at: number; lists: unknown[][]; docs: unknown[] }
function itemsIn(docs: unknown[]): Item[] {
  const items: Item[] = [];
  const seen = new Set<string>();
  const lists = docs.map((d) => (isRecord(d) && Array.isArray(d["accepts"]) ? d["accepts"] : []));
  docs.forEach((doc, at) => {
    for (const found of findSigned(doc)) {
      // A response often repeats its header in its body.
      const key = `${found.foundAs} ${found.token}`;
      if (found.token !== null && seen.has(key)) continue;
      seen.add(key);
      items.push({ found, at, lists, docs });
    }
  });
  return items;
}

/** Why a signed offer cannot stand as the terms of the 402 it came in, or null. */
function termsProblem({ at, lists }: Item, terms: Offer): Pick<Verdict, "status" | "detail"> | null {
  const own = lists[at]!;
  const other = lists.filter((l, i) => i !== at && l.length > 0);
  const [beside, rest] = own.length > 0 ? [own, other] : [other.flat(), []];
  const listed = beside.length === 0 ? "yes" : listedIn(beside, terms);
  if (listed === "no") return { status: "fail", detail: `The signed offer says ${price(terms)}, which is none of the terms this 402 asks for.` };
  if (listed === "unknown") return { status: "unknown", detail: `The signed offer says ${price(terms)}. The terms this 402 asks for include some this version cannot read or compare, so nothing shows that they agree.` };
  // The header and the body may list different networks, but not different terms on one.
  return rest.some((list) => mayDiffer(list, terms)) ? { status: "unknown", detail: `The signed offer says ${price(terms)}, but the header and the body of this 402 do not show the same terms.` } : null;
}

/** Checks them in order; an offer must also match the terms shown beside it. */
async function checkItems(items: Item[], trust: Trust, quoted: string | null = null): Promise<Verdict[]> {
  const out: Verdict[] = [];
  for (const item of items.slice(0, MAX_ITEMS)) {
    const v = await checkSigned(item.found, trust);
    const problem = v.status === "fail" || v.signed?.terms == null ? null : termsProblem(item, v.signed.terms);
    if (problem === null && v.status === "pass" && v.signed?.terms != null) {
      const { terms, resource } = v.signed;
      // Repeated signatures are checked once, but every enclosing quote still has to agree.
      const mismatch = quoted !== null && !sameUrl(quoted, resource);
      if (mismatch || item.docs.some((doc) => !resourceAgrees(doc, terms, resource))) {
        const detail = mismatch ? `The signed offer is for ${resource}, but the quote is for ${quoted}.` : "The signed offer and the surrounding 402 do not agree on the resource.";
        out.push({ ...v, status: "unknown", detail, signer: null });
        continue;
      }
    }
    out.push(problem === null || (problem.status === "unknown" && v.status === "unknown") ? v : { ...v, ...problem, signer: null });
  }
  if (items.length > MAX_ITEMS) out.push({ status: "unknown", detail: `Only the first ${MAX_ITEMS} of ${items.length} signatures were checked.`, signed: null, foundAs: null, signer: null });
  return out;
}

const worst = (list: Status[]): keyof typeof EXIT => (list.includes("fail") ? "fail" : list.length === 0 || list.includes("unknown") ? "incomplete" : "pass");
const unique = (list: string[]): string[] => [...new Set(list)];

function price(o: Offer): string {
  const net = o.network === null ? clean(o.networkName, 60) : o.network === "base" ? "Base" : "Solana";
  const usd = o.network !== null && sameAddress(o.asset, USDC[o.network]);
  return `${o.scheme === "upto" ? "up to " : ""}${usd ? `${usdc(o.amount!)} USDC` : `${o.amount} base units of ${clean(o.asset, 80)}`} on ${net}, to ${clean(o.payTo, 80)}`;
}

/** The signer line for `check bill`: a check when the user named the seller or gave its keys, otherwise a plain remark. */
export async function quoteSigner(quote: Quote, judged: Offer | null, paidUnix: number | null, trust: Trust): Promise<{ check: Check | null; remark: string | null; notes: string[] }> {
  const items = itemsIn(quote.docs).filter((i) => i.found.foundAs !== "receipt");
  const check = (status: Status, detail: string, notes: string[] = []) => ({ check: { id: "signature" as const, status, detail }, remark: null, notes });
  if (trust.seller === undefined && trust.keys === undefined) {
    if (items.length === 0) return { check: null, remark: null, notes: [] };
    const named = (await checkSigned(items[0]!.found, trust)).signed;
    const host = named?.did.startsWith("did:web:") ? hostName(named.did.slice("did:web:".length)) : null;
    return { check: null, notes: [], remark: host === null ? "not checked: the quote is signed, but its signature names no site" : `not checked: the quote says ${host} signed it. If that is who you dealt with, add --seller ${host}` };
  }
  if (items.length === 0) return check("unknown", "This quote carries no signed offer, so nothing shows who wrote it.");
  const quoted = resourceOf(quote, judged);
  const verdicts = await checkItems(items, trust, quoted);
  const bad = verdicts.find((v) => v.status === "fail");
  if (bad) return check("fail", `The quote's signature: ${bad.detail}`);
  const about = judged === null ? verdicts : verdicts.filter((v) => v.signed?.terms != null && sameTerms(v.signed.terms, judged));
  if (about.length === 0) return check("unknown", "None of the signed offers in this quote has the terms you paid on.");
  const good = about.find((v) => v.status === "pass");
  if (!good) return check("unknown", `The quote's signature: ${about[0]!.detail}`);
  const { resource, timeUnix: until } = good.signed!;
  return check("pass", `The quoted terms are signed by ${good.signer}${quoted === null ? `, for ${resource},` : ""} and unaltered.`, until !== null && paidUnix !== null && paidUnix > until ? [`The signed offer was valid until ${isoTime(until)}, before this payment.`] : []);
}

const NOT_PROVED: Record<Kind | "twzrd", string[]> = {
  offer: ["that anyone paid, or that anything was delivered", "that the site still offers these terms"],
  receipt: ["how much was paid: an x402 receipt names no amount, and the payment was not looked up on chain (use check bill)", "that the delivery was complete or any good: it is the seller's own word"],
  twzrd: ["that the score is right: it is TWZRD's own opinion on that date", "that the payment it names settled"],
};

export async function verifyReceipt(v: TrustOptions & { json?: boolean }, file: string, io: Io): Promise<number> {
  if (file === "-" && v.keys === "-") throw new Usage("only one file can come from stdin");
  const docs = read(file, "receipt", 1, io, savedDocs);
  const items = itemsIn(docs);
  const twzrd = docs.map(findTwzrd).find((r) => r !== null) ?? null;
  if (items.length === 0 && twzrd === null) throw new Usage("there is no signed offer or receipt in this file that this version knows");
  if (items.length === 0) return twzrdReceipt(v, twzrd!, file, io);

  const sent: string[] = [];
  const verdicts = await checkItems(items, trustFrom(v, io, sent));
  const result = worst(verdicts.map((x) => x.status));
  const signed = verdicts.flatMap((x) => (x.signed === null ? [] : [x.signed]));
  const kinds = unique(verdicts.flatMap((x) => x.signed?.kind ?? x.foundAs ?? [])) as Kind[];
  const label = kinds.length === 1 ? `Signed ${kinds[0]}${verdicts.length > 1 ? "s" : ""}` : kinds.length === 2 ? "Signed offer and receipt" : "Signed text";
  const signers = unique(verdicts.flatMap((x) => x.signer ?? []));
  const headline = {
    pass: `PASS        ${label}: signed by ${signers.join(" and ")}, and unaltered.`,
    fail: `FAIL        ${label}: do not rely on ${verdicts.length > 1 ? "them" : "it"}.`,
    incomplete: `INCOMPLETE  ${label}: not fully checked.`,
  }[result];
  const notProved = kinds.flatMap((k) => NOT_PROVED[k]);
  const notes = [
    ...(result === "pass" || signed.length === 0 ? [] : ["The details above are what the file says, not what was confirmed."]),
    ...(twzrd === null ? [] : ["This file also holds a TWZRD receipt. Save that part on its own to check it."]),
  ];
  return finish(v, io, {
    result, headline, notes, notProved, notChecked: [], sent, checks: verdicts.filter((x, i) => verdicts.findIndex((y) => y.status === x.status && y.detail === x.detail) === i),
    rows: signed.length === 0 ? [] : rowsFor(signed, Math.floor((io.now ?? Date.now)() / 1000)),
  }, {
    issuer: "x402", kinds, signer: signers.length === 1 ? signers[0] : null,
    items: verdicts.map((x) => ({
      kind: x.signed?.kind ?? x.foundAs, status: x.status, detail: clean(x.detail, 1000), signer: x.signer,
      ...(x.signed === null ? {} : { resource: clean(x.signed.resource, 2000), alg: x.signed.alg, kid: clean(x.signed.kid, 400), states: tidy(x.signed.payload) }),
    })),
  });
}

function rowsFor(signed: Signed[], now: number): [string, string][] {
  const rows: [string, string][] = [];
  for (const s of signed) {
    if (s.terms !== null) rows.push(["Offer", price(s.terms) + (s.timeUnix === null ? "" : `, until ${isoTime(s.timeUnix)}${s.timeUnix < now ? " (passed)" : ""}`)]);
    else {
      rows.push(["Paid by", clean(s.payload["payer"])]);
      if (typeof s.payload["transaction"] === "string" && s.payload["transaction"] !== "") rows.push(["Payment", `${clean(s.payload["transaction"])} on ${clean(s.payload["network"], 60)}`]);
      rows.push(["Issued", isoTime(s.timeUnix!)]);
    }
  }
  rows.push(...unique(signed.map((s) => s.resource)).map((r): [string, string] => ["For", clean(r)]), ...unique(signed.map((s) => s.kid)).map((k): [string, string] => ["Signer", clean(k)]));
  return rows;
}

function twzrdReceipt(v: TrustOptions & { json?: boolean }, receipt: Json, file: string, io: Io): number {
  if (v.seller !== undefined || v.keys !== undefined) throw new Usage("this is a TWZRD receipt, which is checked with the keys built into this tool: leave out --seller and --keys");
  const r = checkTwzrd(receipt, file === "-" ? "" : file);
  const result = worst([r.status]);
  const label = r.format === "cnft" ? "Signed receipt (TWZRD cNFT)" : r.format === "unknown" ? "Signed receipt (TWZRD)" : `Signed receipt (TWZRD ${r.format.toUpperCase()})`;
  const s = r.states;
  const rows: [string, string][] = [];
  if (result === "pass") {
    const add = (name: string, value: unknown, tail = "") => void (value === undefined || rows.push([name, clean(value) + tail]));
    const when = s["timestamp_unix"] ?? s["minted_at"];
    add("About", s["agent_id"] ?? s["wallet"]);
    add("Score", s["score"] ?? s["attention_score"] ?? s["score_at_mint"], s["tier_at_mint"] === undefined ? "" : `, ${clean(s["tier_at_mint"], 40)}`);
    if (typeof when === "number" && when > 0 && when < 1e11) rows.push(["Issued", isoTime(when)]);
    add("Paid by", s["payer"]);
    if (s["settlement_tx_end"] !== undefined) rows.push(["Payment", `...${clean(s["settlement_tx_end"])}  (only the end of the transaction ID is signed)`]);
  }
  return finish(v, io, {
    result, rows, checks: [r], notes: result === "pass" && r.unsigned.length > 0 ? [`Not covered by the signature: ${clean(r.unsigned.join(", "), 600)}.`] : [], notChecked: [], sent: [], notProved: NOT_PROVED.twzrd,
    headline: { pass: `PASS        ${label}: signed by TWZRD, and unaltered.`, fail: `FAIL        ${label}: do not rely on it.`, incomplete: `INCOMPLETE  ${label}: not fully checked.` }[result],
  }, { issuer: "twzrd", kinds: ["receipt"], signer: result === "pass" ? "twzrd" : null, items: [{ kind: "receipt", status: r.status, detail: clean(r.detail, 1000), format: r.format, states: result === "pass" ? tidy(s) : null, notCovered: r.unsigned.map((u) => clean(u)) }] });
}

/** A signed text's own values, safe to print; nested values are left out. */
const tidy = (v: Json): Json => Object.fromEntries(Object.entries(v).slice(0, 40).filter(([, x]) => typeof x !== "object" || x === null).map(([k, x]) => [clean(k, 80), typeof x === "string" ? clean(x, 2000) : x]));

function finish(v: { json?: boolean }, io: Io, r: Report & { result: keyof typeof EXIT }, extra: Json): number {
  const exitCode = EXIT[r.result];
  if (v.json) io.out(JSON.stringify({ schema: "twzrd.verify-receipt.v0", result: r.result, exitCode, ...extra, doesNotProve: r.notProved, notes: r.notes, sent: r.sent }, null, 2) + "\n");
  else io.out(print(r));
  return exitCode;
}
