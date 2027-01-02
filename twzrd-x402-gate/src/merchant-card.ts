import { withDeadline } from "./deadline.js";
import { checkedIntelBase } from "./intel-base.js";
/**
 * Free merchant card client — wash refuse default for buyer agents.
 *
 * GET /v1/intel/merchant_card/{wallet} is free, no auth.
 *
 * `fetchMerchantCard` returns null for BOTH "intel answered and carries no
 * wash signal" and "intel was unreachable". Those are different facts and the
 * caller needs to tell them apart: the first is a genuine unknown that must
 * fail open (we do not invent wash_flagged), the second is an outage, which is
 * precisely what `failOpen` exists to decide. Collapsing them made the
 * configured `failOpen` unreachable on this path — the error was caught here
 * and turned into an allow before the caller's fail-closed branch could ever
 * see it (downstream removal notes, 2026-09-07: "converts a fast lookup
 * failure into allow internally, and ignores the failOpen we pass").
 *
 * `fetchMerchantCardResult` reports which of the two happened.
 * `fetchMerchantCard` still returns null for a reachable card with no wash
 * signal. An outage throws `MerchantCardUnreachableError` so callers cannot
 * collapse "intel down" into the no-signal allow path.
 */

/** fetch with an AbortSignal bound in, unless the caller already set one. */
function withSignal(f: typeof fetch, signal: AbortSignal): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    f(input, { ...init, signal: init?.signal ?? signal })) as typeof fetch;
}

export type TwzrdMerchantCard = {
  merchant?: string;
  wash_flagged?: boolean;
  wash_label?: string | null;
  provider_reputation_tier?: string | null;
  in_corpus?: boolean;
  catalog_enriched?: boolean;
  /**
   * ISO-8601 last live settle, or corpus_complete_day T00:00:00Z. Never "now".
   * Same rule and same producer (server seller_clock) as
   * `TwzrdReadinessCard.observed_at` in types.ts. The compact merchant card
   * also serves `as_of`, which on THIS card mirrors `observed_at` exactly;
   * on the readiness card `as_of` is a different field that can equal
   * card-build time. Read `observed_at` when you want the seller clock on
   * either card.
   */
  observed_at?: string | null;
  /** True when last settle / Dune snapshot is older than 7 days, or unknown. */
  stale?: boolean;
  corpus_complete_day?: string | null;
  corpus_age_days?: number | null;
  [key: string]: unknown;
};

/**
 * `reachable: true` means intel answered — a JSON object, or a 404/400 that is
 * the service saying "nothing for this wallet". `card` may still carry no
 * wash_flagged, which is a real unknown: never an outage, and refused as
 * twzrd_wash_unknown while refuseWashUnknown is on (the default from 0.13.0).
 * `reachable: false` means the lookup itself did not complete: 5xx, 429, a
 * body that is not a JSON object, or a thrown fetch (network, abort, timeout).
 * HTTP 401/403 is also unreachable, with `lookupFailed: true`: an auth or
 * lookup failure, never an unseen card. failOpen does not apply to it.
 */
export type MerchantCardLookup =
  | { reachable: true; card: TwzrdMerchantCard | null }
  | { reachable: false; card: null; error: string; lookupFailed?: boolean };

/** Intel lookup did not complete (5xx/429/bad JSON/throw/timeout). */
export class MerchantCardUnreachableError extends Error {
  readonly error: string;
  constructor(error: string) {
    super(`twzrd_card_unreachable (${error})`);
    this.name = "MerchantCardUnreachableError";
    this.error = error;
  }
}

export async function fetchMerchantCardResult(
  wallet: string,
  opts: { intelBase: string; fetch: typeof fetch; timeoutMs?: number },
): Promise<MerchantCardLookup> {
  const w = (wallet || "").trim();
  // No wallet to ask about is not an outage — there is nothing to look up.
  if (!w) return { reachable: true, card: null };
  // This lookup is exported, so it checks the base itself. A base the gate
  // will not use throws: it is a set-up error, not an outage for failOpen.
  const intelBase = checkedIntelBase(opts.intelBase);
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
    // A lookup that misses the deadline is an outage, like a thrown fetch.
    try {
      return await withDeadline(opts.timeoutMs, "merchant_card", (signal) =>
        fetchMerchantCardResult(w, { intelBase, fetch: withSignal(opts.fetch, signal) }),
      );
    } catch (err) {
      const msg = String((err as Error)?.message ?? err).slice(0, 80);
      return { reachable: false, card: null, error: `fetch_failed (${msg})` };
    }
  }
  try {
    const url = `${intelBase}/v1/intel/merchant_card/${encodeURIComponent(w)}?full=true`;
    const resp = await opts.fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      // The wash answer comes from the configured service or not at all. See
      // the preflight call in policy.ts for why this is "manual", not "error".
      redirect: "manual",
    });
    if (!resp.ok) {
      // Only a SERVICE failure is an outage. 5xx/429 mean intel could not
      // answer; failOpen decides those. HTTP 401/403 is an auth/lookup
      // failure: never "unseen", and failOpen does not pay through it.
      // A 404 (and other 4xx such as 400 for a malformed address) means it
      // DID answer and has nothing for this wallet. Live intel returns 200 +
      // wash_flagged:null + decision:"insufficient_evidence" for a wallet with
      // no observed demand, so a 404 is the unseen path, not "the gate is
      // down". Treating every 4xx as an outage would refuse every unscored
      // recipient under the default; 401/403 are the exception.
      if (resp.status === 401 || resp.status === 403) {
        return { reachable: false, card: null, error: `http_${resp.status}`, lookupFailed: true };
      }
      // Below 400 and not ok is a redirect (3xx, or status 0 in a browser):
      // the service did not answer, so it is an outage, never "unseen".
      if (resp.status < 400 || resp.status >= 500 || resp.status === 429) {
        return { reachable: false, card: null, error: `http_${resp.status}` };
      }
      return { reachable: true, card: null };
    }
    let body: TwzrdMerchantCard;
    try {
      body = (await resp.json()) as TwzrdMerchantCard;
    } catch {
      // 200 with a non-JSON body (captive portal, proxy error page).
      return { reachable: false, card: null, error: "bad_json" };
    }
    if (!body || typeof body !== "object") {
      return { reachable: false, card: null, error: "bad_json" };
    }
    return { reachable: true, card: body };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 80);
    return { reachable: false, card: null, error: `fetch_failed (${msg})` };
  }
}

/**
 * Reachable card, or null when intel answered and has no wash object.
 * Throws {@link MerchantCardUnreachableError} on outage — never null for that.
 */
export async function fetchMerchantCard(
  wallet: string,
  opts: { intelBase: string; fetch: typeof fetch },
): Promise<TwzrdMerchantCard | null> {
  const lookup = await fetchMerchantCardResult(wallet, opts);
  if (!lookup.reachable) {
    throw new MerchantCardUnreachableError(lookup.error);
  }
  return lookup.card;
}

export type WashPolicyInput = {
  /** Prior approval from readiness / preflight policy */
  approved: boolean;
  reason: string;
  /** From free merchant_card.wash_flagged; null/undefined = signal unavailable */
  washFlagged: boolean | null | undefined;
  /** Resource price in USDC when known */
  priceUsdc?: number | null;
  /**
   * When true (default), refuse payment if washFlagged === true.
   * When false, ignore the wash signal.
   */
  refuseWashFlagged: boolean;
  /**
   * Soft alternative to hard refuse: if wash_flagged and priceUsdc <= washMaxUsdc,
   * allow with reason twzrd_wash_capped. If wash_flagged and price above cap (or
   * price unknown), refuse. Only applies when refuseWashFlagged is true and
   * washMaxUsdc is a finite number >= 0.
   */
  washMaxUsdc?: number | null;
};

export type WashPolicyResult = {
  approved: boolean;
  reason: string;
  washFlagged: boolean | null;
  washCapped?: boolean;
};

/**
 * Pure wash policy. Only tightens: never turns a prior deny into allow.
 * Fail-open on missing wash signal (null/undefined) — no invent.
 */
export function applyWashFlaggedPolicy(input: WashPolicyInput): WashPolicyResult {
  const washFlagged =
    typeof input.washFlagged === "boolean" ? input.washFlagged : null;

  if (!input.approved) {
    return { approved: false, reason: input.reason, washFlagged };
  }
  if (!input.refuseWashFlagged || washFlagged !== true) {
    return { approved: true, reason: input.reason, washFlagged };
  }

  const cap =
    typeof input.washMaxUsdc === "number" && Number.isFinite(input.washMaxUsdc)
      ? input.washMaxUsdc
      : null;

  if (cap != null) {
    const price =
      typeof input.priceUsdc === "number" && Number.isFinite(input.priceUsdc)
        ? input.priceUsdc
        : null;
    if (price != null && price <= cap) {
      return {
        approved: true,
        reason: `twzrd_wash_capped_${price}_le_${cap}`,
        washFlagged: true,
        washCapped: true,
      };
    }
    return {
      approved: false,
      reason:
        price == null
          ? `twzrd_wash_flagged_above_cap_unknown_price_max_${cap}`
          : `twzrd_wash_flagged_above_cap_${price}_gt_${cap}`,
      washFlagged: true,
    };
  }

  return {
    approved: false,
    reason: "twzrd_wash_flagged",
    washFlagged: true,
  };
}
