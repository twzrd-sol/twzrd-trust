/**
 * twzrd quick tier — the $0.001 cheap paid qualify rung.
 *
 * The reputation ladder has three rungs:
 *   free   POST /v1/intel/preflight          -> allow/warn/block only (no wash/fleet)
 *   $0.001 GET  /v1/intel/quick/{seller}      -> seller wash risk + wallet reputation  <-- this file
 *   $0.05  GET  /v1/intel/trust/{seller}      -> full intel + signed V7 receipt (autoReceipt)
 *
 * Use `quickCheck` for an evaluated warn you choose to confirm. The
 * before-payment hook never runs this hop for a `null_reason: unknown_subject`
 * card (there is no paid score for it either), and the hop requests
 * `/v1/intel/quick/` rather than `/v1/intel/trust/`.
 * It settles $0.001 USDC to TWZRD via the
 * caller-supplied x402Fetch (same BYO-wallet seam as autoReceipt; @x402/svm etc.).
 *
 * FAIL-SOFT: this is an enrichment, not a gate — it NEVER throws. Any gap (no
 * x402Fetch, unreachable, unreadable answer) returns available=false with the
 * raw reason, so a quick-tier hiccup can't break the caller's flow. (The hard
 * allow/warn/block decision is the free preflight's job; see gate.ts.)
 */
import { twzrdSentinelRefusal } from "./binding-plane.js";
import { paymentResponseOf } from "./payment-binding.js";
import type { TwzrdGateConfig } from "./types.js";
import { CLIENT_VERSION } from "./version.js";

export type TwzrdTier = "Bronze" | "Silver" | "Gold" | "Platinum";

const DEFAULT_BASE = "https://intel.twzrd.xyz";
/** Server price for the quick tier (AMOUNT_TEASER = "1000" micro = $0.001). */
export const QUICK_PRICE_USDC = 0.001;

export type QuickLookupOutcome =
  | "lookup_succeeded"
  | "lookup_unavailable_before_sign"
  | "payment_outcome_unknown";

interface QuickDetails {
  outcome: QuickLookupOutcome;
  settlementRef: string | null;
  washLabel: string | null;
  fleetPct: number | null;
  activePayers: number | null;
}

export interface QuickCheckResult extends Partial<QuickDetails> {
  sellerWallet: string;
  /** Tier reported by Intel. */
  tier: TwzrdTier | null;
  score: number | null;
  payments: number | null;
  lastSeen: string | null;
  /** Legacy JSON claim: true only when the parsed body says paid === true. */
  paid: boolean;
  chargedUsdc: number | null;
  /** false when the quick endpoint could not produce an answer (fail-soft path). */
  available: boolean;
  reason: string;
}

export type QuickLookupResult = QuickCheckResult & QuickDetails;

export type QuickCheckOptions = Pick<
  TwzrdGateConfig,
  // stateDir / killFilePath / pauseFilePath: where `.kill` and `.pause` are read
  // from. Defaults follow TWZRD_STATE_DIR and KILLSWITCH_*_FILE.
  "intelBase" | "fetch" | "attribution" | "stateDir" | "killFilePath" | "pauseFilePath"
> & {
  /** x402-capable fetch that settles the $0.001 quick charge. Without it: available=false. */
  x402Fetch?: typeof fetch;
  /** ms before the quick call gives up. Default 5000. */
  timeoutMs?: number;
};

type ObservedPayer = (
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  beforeSign: () => void,
) => Promise<Response>;

const observedPayers = new WeakMap<typeof fetch, ObservedPayer>();

/**
 * Mark a paying fetch so `quickCheck` can tell a failure before the signer
 * ran from one after it. Uninstrumented fetches stay opaque: a failure is
 * `payment_outcome_unknown`, because the gate cannot see the signature.
 */
export function observeQuickPayer(pay: ObservedPayer): typeof fetch {
  const wrapped: typeof fetch = (input, init) => pay(input, init, () => {});
  observedPayers.set(wrapped, pay);
  return wrapped;
}

function nonempty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function unavailable(
  sellerWallet: string,
  reason: string,
  outcome: QuickLookupOutcome = "lookup_unavailable_before_sign",
  settlementRef: string | null = null,
): QuickLookupResult {
  return {
    sellerWallet, tier: null, score: null, payments: null, lastSeen: null,
    washLabel: null, fleetPct: null, activePayers: null, outcome, settlementRef,
    paid: false, chargedUsdc: null, available: false, reason,
  };
}

/** A late rejection after the race already chose a winner must not surface. */
function hang<T>(): Promise<T> {
  return new Promise(() => {});
}

/**
 * Race `main` against `deadline`. A loser that rejects afterwards is swallowed.
 * `suppressed` (the timeout flag) drops `main` even if its rejection is queued
 * before the deadline rejection.
 */
function raceWith<T>(
  main: Promise<T>,
  deadline: Promise<never>,
  suppressed: () => boolean,
): Promise<T> {
  let settled = false;
  const guarded = main.then(
    (value) => value,
    (err: unknown) => {
      if (settled || suppressed()) return hang<T>();
      throw err;
    },
  );
  const raced = Promise.race([guarded, deadline]);
  raced.then(() => { settled = true; }, () => { settled = true; });
  return raced;
}

/**
 * $0.001 paid tier+score check for a seller wallet. Never throws (fail-soft).
 * Requires an x402-capable `x402Fetch` to settle the charge. Buys nothing while
 * `.kill` is present or `.pause` is in force: `available: false`, with the halt
 * code as the reason.
 */
export async function quickCheck(
  sellerWallet: string,
  opts: QuickCheckOptions = {},
): Promise<QuickLookupResult> {
  if (!sellerWallet) return unavailable(sellerWallet, "no seller wallet supplied");
  const x402 = opts.x402Fetch;
  if (typeof x402 !== "function") {
    return unavailable(sellerWallet, "no x402Fetch — quick tier needs a paying fetch ($0.001)");
  }
  const base = (opts.intelBase ?? DEFAULT_BASE).replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 5000;
  // This call is a payment of its own. Read here, with nothing awaited before
  // the paying fetch is invoked.
  const halted = twzrdSentinelRefusal(opts);
  if (halted !== undefined) return unavailable(sellerWallet, halted);
  const ctrl = new AbortController();
  const observed = observedPayers.get(x402);
  let signingStarts = 0;
  const mayHaveSigned = () => !observed || signingStarts > 0;
  let closed = false;
  let settlementRef: string | null = null;
  let timedOut = false;

  const beforeSign = () => {
    if (closed || ctrl.signal.aborted) throw new Error("quick attempt closed");
    signingStarts += 1;
  };

  const pay: typeof fetch = observed
    ? (url, init) => observed(url, init, beforeSign)
    : x402;

  const outcomeFor = (
    available: boolean,
    pending = false,
  ): QuickLookupOutcome => {
    const acknowledged =
      settlementRef !== null && !pending && signingStarts <= 1;
    if (available && (!mayHaveSigned() || acknowledged)) {
      return "lookup_succeeded";
    }
    return mayHaveSigned()
      ? "payment_outcome_unknown"
      : "lookup_unavailable_before_sign";
  };

  const failed = (reason: string) =>
    unavailable(sellerWallet, reason, outcomeFor(false), settlementRef);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
      reject(new Error("quick timed out"));
    }, timeoutMs);
  });
  const clientTag = `twzrd-x402-gate/${CLIENT_VERSION}`;

  try {
    const resp = await raceWith(pay(
      `${base}/v1/intel/quick/${encodeURIComponent(sellerWallet)}`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          "X-TWZRD-Client": clientTag,
          "X-Twzrd-Caller": opts.attribution ? `${opts.attribution.integration}@${CLIENT_VERSION}` : clientTag,
        },
        signal: ctrl.signal,
      },
    ), deadline, () => timedOut);

    const settle = mayHaveSigned() ? paymentResponseOf(resp) : null;
    if (settle?.success) {
      settlementRef =
        nonempty(settle.transaction) ?? nonempty(settle.reference);
    }

    if (!resp.ok) return failed(`quick HTTP ${resp.status}`);

    const value: unknown = await raceWith(resp.json(), deadline, () => timedOut);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return failed("quick invalid body");
    }
    const body = value as Record<string, unknown>;
    const score = typeof body.score === "number" ? body.score : null;
    const tier = (typeof body.tier === "string" ? body.tier : null) as TwzrdTier | null;
    const payments = typeof body.payments === "number" ? body.payments : null;
    const lastSeen = typeof body.last_seen === "string" ? body.last_seen : null;
    const chargedUsdc = typeof body.charged_amount_usdc === "number" ? body.charged_amount_usdc : null;
    const available = score !== null || tier !== null;
    const pct = body.fleet_pct;
    const count = body.active_payers;
    const outcome = outcomeFor(
      available,
      nonempty(body.tx_pending) !== null,
    );
    const detail = available
      ? `quick tier ${tier ?? "?"} (score=${score})`
      : "quick missing score and tier";

    return {
      sellerWallet, tier, score, payments, lastSeen,
      available, settlementRef, outcome,
      washLabel: nonempty(body.wash_label),
      fleetPct:
        typeof pct === "number" &&
        Number.isFinite(pct) &&
        pct >= 0 &&
        pct <= 100
          ? pct
          : null,
      activePayers:
        typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0
          ? count
          : null,
      paid: body.paid === true,
      chargedUsdc,
      reason:
        outcome === "payment_outcome_unknown"
          ? `${detail} (reconcile quick payment)`
          : detail,
    };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 80);
    return failed(`quick unreachable: ${msg}`);
  } finally {
    closed = true;
    clearTimeout(timer);
  }
}
