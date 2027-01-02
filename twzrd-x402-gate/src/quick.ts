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
 * x402Fetch, unreachable, non-200, settle failure) returns available=false with the
 * raw reason, so a quick-tier hiccup can't break the caller's flow. (The hard
 * allow/warn/block decision is the free preflight's job; see gate.ts.)
 */
import { twzrdSentinelRefusal } from "./binding-plane.js";
import { intelReceiptHeaders } from "./intel-headers.js";
import type { TwzrdGateConfig } from "./types.js";
import { checkedIntelBase } from "./intel-base.js";

export type TwzrdTier = "Bronze" | "Silver" | "Gold" | "Platinum";

const DEFAULT_BASE = "https://intel.twzrd.xyz";
/** Server price for the quick tier (AMOUNT_TEASER = "1000" micro = $0.001). */
export const QUICK_PRICE_USDC = 0.001;

export interface QuickCheckResult {
  sellerWallet: string;
  /** Bronze <40, Silver >=40, Gold >=100, Platinum >=180 (server thresholds). */
  tier: TwzrdTier | null;
  score: number | null;
  payments: number | null;
  lastSeen: string | null;
  /** true when the $0.001 settle landed and data came back. */
  paid: boolean;
  chargedUsdc: number | null;
  /** false when the quick endpoint could not produce an answer (fail-soft path). */
  available: boolean;
  reason: string;
}

export type QuickCheckOptions = Pick<
  TwzrdGateConfig,
  // stateDir / killFilePath / pauseFilePath: where `.kill` and `.pause` are read
  // from. Defaults follow TWZRD_STATE_DIR and KILLSWITCH_*_FILE.
  "intelBase" | "fetch" | "identifyingHeaders" | "attribution" | "stateDir" | "killFilePath" | "pauseFilePath"
> & {
  /** x402-capable fetch that settles the $0.001 quick charge. Without it: available=false. */
  x402Fetch?: typeof fetch;
  /** ms before the quick call gives up. Default 5000. */
  timeoutMs?: number;
};

function unavailable(sellerWallet: string, reason: string): QuickCheckResult {
  return { sellerWallet, tier: null, score: null, payments: null, lastSeen: null,
    paid: false, chargedUsdc: null, available: false, reason };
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
): Promise<QuickCheckResult> {
  if (!sellerWallet) return unavailable(sellerWallet, "no seller wallet supplied");
  const x402 = opts.x402Fetch;
  if (typeof x402 !== "function") {
    return unavailable(sellerWallet, "no x402Fetch — quick tier needs a paying fetch ($0.001)");
  }
  let base: string;
  try {
    base = checkedIntelBase(opts.intelBase ?? DEFAULT_BASE);
  } catch {
    // This call pays. Nothing is sent to a base that is not https.
    return unavailable(sellerWallet, "intelBase must be an https URL");
  }
  const timeoutMs = opts.timeoutMs ?? 5000;
  // This call is a payment of its own. Read here, with nothing awaited before
  // the paying fetch is invoked.
  const halted = twzrdSentinelRefusal(opts);
  if (halted !== undefined) return unavailable(sellerWallet, halted);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Same identifying/attribution pair as twzrdPreflight. This quick-tier call
    // previously sent {accept} only, so every $0.001 challenge event landed
    // with caller_id=NULL.
    const resp = await x402(
      `${base}/v1/intel/quick/${encodeURIComponent(sellerWallet)}`,
      {
        method: "GET",
        headers: intelReceiptHeaders({
          identifyingHeaders: opts.identifyingHeaders === true,
          attribution: opts.attribution,
        }),
        signal: ctrl.signal,
      },
    );
    if (!resp.ok) return unavailable(sellerWallet, `quick HTTP ${resp.status}`);
    const body = (await resp.json()) as Record<string, unknown>;
    const score = typeof body.score === "number" ? body.score : null;
    const tier = (typeof body.tier === "string" ? body.tier : null) as TwzrdTier | null;
    const payments = typeof body.payments === "number" ? body.payments : null;
    const lastSeen = typeof body.last_seen === "string" ? body.last_seen : null;
    const chargedUsdc = typeof body.charged_amount_usdc === "number" ? body.charged_amount_usdc : null;
    return {
      sellerWallet, tier, score, payments, lastSeen,
      paid: body.paid === true,
      chargedUsdc,
      available: score !== null || tier !== null,
      reason: `quick tier ${tier ?? "?"} (score=${score})`,
    };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 80);
    return unavailable(sellerWallet, `quick unreachable: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}
