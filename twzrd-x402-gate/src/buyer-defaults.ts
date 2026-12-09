/**
 * Buyer-seat Path A defaults.
 *
 * Facilitator onBeforeSettle stays free (abort on block only). These defaults
 * apply only on the *buyer* install, and only when a paying `x402Fetch` is
 * already wired — refuse-only seats stay free.
 *
 * Ladder (when x402Fetch is present and flags are unset):
 *   block                         → free refuse
 *   warn (any price)              → $0.001 GET /quick (escalateOnWarn)
 *   allow (any price)             → free proceed
 *
 * First paid hop is always /quick on warn. $0.05 /trust is opt-in V7: pass
 * `requireReceipt` (DEFAULT_BUYER_REQUIRE_RECEIPT restores the pre-0.28 rule:
 * allow at or above $2.50 buys /trust, hard) or `autoReceipt`. Until 0.28.0
 * `requireReceipt` defaulted to that rule. Opt out of the warn hop with
 * `escalateOnWarn: false`.
 */

import type { QuickLookupResult } from "./quick.js";
import type { RequireReceiptPolicy } from "./receipt-policy.js";

/** ROI break-even from productization (0.05 lookup vs ~2% bad rate). */
export const DEFAULT_BUYER_MATERIAL_USDC = 2.5;

export const DEFAULT_BUYER_REQUIRE_RECEIPT: RequireReceiptPolicy = {
  minSpendUsdc: DEFAULT_BUYER_MATERIAL_USDC,
  onWarn: false,
  hard: true,
  materialWarnOnly: true,
};

export const DEFAULT_BUYER_ESCALATE_ON_WARN = {
  minSpendUsdc: 0,
};

export type BuyerEscalateOnWarn =
  | false
  | {
      minSpendUsdc?: number;
      blockBelowScore?: number;
      onResult?: (
        quick: Readonly<QuickLookupResult>,
      ) => void | Promise<void>;
    };

export function reportQuickEscalation(
  quick: QuickLookupResult,
  policy: Exclude<BuyerEscalateOnWarn, false>,
): void {
  const warnIfUnknown = () => {
    if (quick.outcome === "payment_outcome_unknown") {
      console.warn(
        "[twzrd] /quick payment_outcome_unknown: reconcile before retrying",
      );
    }
  };
  if (!policy.onResult) return warnIfUnknown();
  try {
    void Promise.resolve(policy.onResult({ ...quick })).catch(warnIfUnknown);
  } catch {
    warnIfUnknown();
  }
}

export type BuyerPathAFlags = {
  x402Fetch?: typeof fetch;
  requireReceipt?: boolean | RequireReceiptPolicy;
  escalateOnWarn?: BuyerEscalateOnWarn;
};

/**
 * Apply buyer Path A defaults when a paying fetch is present and the caller
 * did not set the flags. No-op without x402Fetch (refuse-only stays free).
 */
export function resolveBuyerPathADefaults(opts: BuyerPathAFlags): BuyerPathAFlags {
  if (typeof opts.x402Fetch !== "function") return opts;
  const next: BuyerPathAFlags = { ...opts };
  if (opts.requireReceipt === undefined) {
    // Sellers need to publish a verification key and signed delivery receipt
    // before receipt enforcement can be enabled by default.
    next.requireReceipt = false;
  }
  if (opts.escalateOnWarn === undefined) {
    next.escalateOnWarn = { ...DEFAULT_BUYER_ESCALATE_ON_WARN };
  }
  return next;
}
