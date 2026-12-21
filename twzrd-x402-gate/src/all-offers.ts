import type { ResolvedTwzrdGateConfig } from "./config.js";
import {
  DEFAULT_MAX_VALIDITY_WINDOW_SECONDS,
  maxValidityWindowRefusal,
  offerObjects,
  priceUsdcFromAmountMicro,
  requirementAsset,
  resolveRequirementFields,
  isUsdcRequirement,
} from "./payto.js";
import { capUsdcToMicroUsd, effectiveRecommendedCapUsdc, twzrdApprovePayment } from "./policy.js";
import { toMicroUsd } from "./intent.js";

/**
 * A fetch wrapper or MCP hook sees the whole 402 but not which accepts[] entry
 * the paying client will choose: @x402/core takes the first entry its schemes
 * can pay, x402-solana the first Solana entry, a fee-payer preference another.
 * So every distinct entry must pass before the payer gets the 402. Scoring one
 * entry let a seller list a clean wallet next to a refused one and be paid on
 * the refused one (0.11.2).
 */
export const MAX_DISTINCT_OFFERS = 8;
export const TOO_MANY_PAYMENT_OPTIONS = "too_many_payment_options";

let opaqueOffers = 0;
/**
 * Deepest nesting, longest array, most values, and most characters of strings
 * and property names a key part reads before it gives up.
 */
const MAX_KEY_DEPTH = 32;
const MAX_KEY_ARRAY = 10_000;
const MAX_KEY_VALUES = 100_000;
const MAX_KEY_CHARS = 1_000_000;

/**
 * A value as canonical text, or undefined when it is not plain data: what
 * JSON.parse returns, that is null, booleans, numbers, strings, arrays with no
 * hole and no named property, and objects whose prototype is Object.prototype
 * or null holding only data properties. Values are tagged by type, so 60 and
 * "60" differ, and so do 0 and -0; object keys are sorted, so key order does
 * not split one offer in two. Nothing here calls toJSON or an accessor, and a
 * non-enumerable property counts, because the cap and the signer read
 * properties directly (0.30.0: JSON.stringify keyed an extra by what its
 * toJSON method returned). A Proxy's traps still run, and a Proxy can answer
 * them differently from what the cap later reads; an offer parsed from JSON
 * cannot be one.
 */
function canonical(value: unknown, ancestors: Set<object>, budget: { values: number; chars: number }): string | undefined {
  if (--budget.values < 0) return undefined; // a shared subtree can expand without end
  if (value === undefined) return "u";
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return "n:" + (Object.is(value, -0) ? "-0" : String(value));
  if (typeof value === "string") {
    budget.chars -= value.length; // one long string can be referenced many times
    return budget.chars < 0 ? undefined : "s:" + JSON.stringify(value);
  }
  if (typeof value !== "object") return undefined; // a BigInt, a symbol, a function
  const obj = value as object;
  const isArray = Array.isArray(obj);
  const proto: unknown = Object.getPrototypeOf(obj);
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return undefined;
  if (ancestors.has(obj) || ancestors.size >= MAX_KEY_DEPTH) return undefined; // a cycle, or too deep
  ancestors.add(obj);
  try {
    const length = isArray ? (obj as unknown[]).length : 0;
    if (length > MAX_KEY_ARRAY) return undefined;
    const names = Object.getOwnPropertyNames(obj);
    if (names.length > budget.values) return undefined; // each name holds a value
    // A dense array's own names are its indices and "length". A hole is caught
    // in the loop below; with no hole, any other name is a named property.
    // JSON.parse makes neither.
    if (isArray && names.length !== length + 1) return undefined;
    const keys = isArray ? Array.from({ length }, (_, i) => String(i)) : names.sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (!isArray) {
        budget.chars -= k.length;
        if (budget.chars < 0) return undefined;
      }
      const d = Object.getOwnPropertyDescriptor(obj, k);
      if (d === undefined) return undefined; // a hole, or a name a Proxy listed and then denied
      if (!("value" in d)) return undefined; // a getter or a setter
      const part = canonical(d.value, ancestors, budget);
      if (part === undefined) return undefined;
      parts.push(isArray ? part : JSON.stringify(k) + ":" + part);
    }
    return isArray ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * One field of an offer as a key part. A value that is not plain data (a
 * BigInt, a cycle, a class instance, an accessor, a toJSON method, an array
 * with a hole), that is too large to read, or whose Proxy traps throw never
 * matches another entry, so each such entry is checked on its own.
 */
function keyPart(value: unknown): string {
  let part: string | undefined;
  try {
    part = canonical(value, new Set(), { values: MAX_KEY_VALUES, chars: MAX_KEY_CHARS });
  } catch {
    part = undefined; // a Proxy trap threw
  }
  if (part !== undefined) return part;
  opaqueOffers += 1;
  return "opaque:" + opaqueOffers;
}

/**
 * Two entries are one offer only when everything a client selects or signs
 * from agrees: recipient, amount and asset, and also scheme, maxTimeoutSeconds,
 * extra and the network as written (0.30.0; the network was lower-cased, and
 * @x402/core matches it as written). Without them, a seller could list a 60 s
 * entry the client passes over (a scheme in another case, or an
 * extra.paymentFlow it ranks lower) next to a one-year entry it signs: the two
 * collapsed into one offer, and only the first was checked.
 */
function offerKey(e: Record<string, unknown>): string {
  const f = resolveRequirementFields(e);
  return JSON.stringify([
    f.payTo ?? String(e.payTo ?? e.pay_to ?? ""),
    f.amount ?? String(e.amount ?? e.maxAmountRequired ?? ""),
    String(e.asset ?? ""),
    keyPart(e.network),
    f.conflict ?? "",
    keyPart(e.scheme),
    keyPart(e.maxTimeoutSeconds),
    keyPart(e.extra),
  ]);
}

/** The distinct offer objects in a seller-supplied accepts value. */
export function distinctOffers(accepts: unknown): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const e of offerObjects(accepts)) {
    const k = offerKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

export function sameOffer(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return offerKey(a) === offerKey(b);
}

/**
 * Free approval of every offer except `skip` (already evaluated by the caller).
 * Returns the first refusal, or undefined when all pass. No paid hops.
 */
export async function firstRefusedOffer(
  offers: Array<Record<string, unknown>>,
  opts: {
    config?: ResolvedTwzrdGateConfig;
    resourceUrl?: string;
    agentIntent: string;
    resourceName?: string;
    buyerWallet?: string;
    sellerWallet?: string;
    skip?: Record<string, unknown>;
  },
): Promise<{ offer: Record<string, unknown>; payTo?: string; reason: string } | undefined> {
  if (offers.length > MAX_DISTINCT_OFFERS) {
    return { offer: offers[0] ?? {}, reason: TOO_MANY_PAYMENT_OPTIONS };
  }
  for (const offer of offers) {
    if (opts.skip && sameOffer(offer, opts.skip)) continue;
    const f = resolveRequirementFields(offer);
    if (f.conflict) return { offer, payTo: f.payTo, reason: f.conflict };
    // Same class as the conflict refusal: whatever entry the payer selects,
    // a non-Solana offer whose signed authorization would outlive the
    // validity-window cap refuses (an exact EIP-3009 Gateway batch and
    // Solana are skipped inside the check).
    const maxValidity = opts.config?.maxValidityWindowSeconds ?? DEFAULT_MAX_VALIDITY_WINDOW_SECONDS;
    const timeoutRefusal = maxValidityWindowRefusal(offer, maxValidity);
    if (timeoutRefusal) return { offer, payTo: f.payTo, reason: timeoutRefusal };
    const approval = await twzrdApprovePayment(
      {
        // The caller's resource is the requested one; an offer's own
        // `resource` is the seller's claim and is never the scored
        // subject (F2). No caller route -> no subject: the profile's
        // unknown-subject policy governs the alternate offer too.
        resourceUrl: opts.resourceUrl,
        payTo: f.payTo,
        priceUsdc: priceUsdcFromAmountMicro(f.amount, offer),
        agentIntent: opts.agentIntent,
        resourceName: opts.resourceName,
        buyerWallet: opts.buyerWallet,
        sellerWallet: opts.sellerWallet,
        chain: offer.network as string | undefined,
        asset: requirementAsset(offer),
      },
      opts.config,
    );
    if (!approval.approved) return { offer, payTo: f.payTo, reason: approval.reason };
    // Keep the quote-only wrappers aligned with buyerFetch: Intel's returned
    // spend ceiling is authoritative even when can_spend=false on a warn.
    if (isUsdcRequirement(offer) && f.amount !== undefined && /^\d+$/.test(f.amount)) {
      const cap = effectiveRecommendedCapUsdc(approval.card);
      if (typeof cap === "number" && Number.isFinite(cap) && cap >= 0 && BigInt(f.amount) > capUsdcToMicroUsd(cap)) {
        return { offer, payTo: f.payTo, reason: "intel_recommended_cap_exceeded" };
      }
    }
  }
  return undefined;
}
