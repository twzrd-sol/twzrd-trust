import { wrapFetchEchoTwzrdAttempt } from "./attempt-echo.js";
import { resolveBuyerPathADefaults } from "./buyer-defaults.js";
import { distinctOffers, firstRefusedOffer, TOO_MANY_PAYMENT_OPTIONS, MAX_DISTINCT_OFFERS } from "./all-offers.js";
import { twzrdSentinelRefusal } from "./binding-plane.js";
import { resolveConfig } from "./config.js";
import { evaluate_x402_resource, type EvaluateX402Options } from "./evaluate.js";
import { maxValidityWindowRefusal, paymentRequiredFromResponse, payToFromRequirements, pickRequirements } from "./payto.js";
import type {
  TwzrdGateConfig,
  X402PaymentRequiredBody,
  X402PaymentRequirements,
} from "./types.js";

export type TwzrdGuardOptions = TwzrdGateConfig &
  Pick<
    EvaluateX402Options,
    "autoReceipt" | "x402Fetch" | "onReceipt" | "escalateOnWarn" | "requireReceipt"
  >;

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function requestUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Wraps a fetch implementation with TWZRD gate logic.
 *
 * On every 402 response, the guard:
 *   1. Runs free TWZRD preflight on the seller (via evaluate_x402_resource).
 *   2. If decision=block: throws before the caller can sign a payment.
 *   3. If decision=warn and x402Fetch is wired: first paid hop is GET
 *      /quick $0.001 (escalateOnWarn). Optional V7 GET /trust $0.05 only
 *      when autoReceipt / requireReceipt fires and /quick did not.
 *   4. If decision=allow: returns the original 402 for the caller to pay.
 *
 * Non-402 responses pass through unchanged.
 *
 * Usage:
 *   const safeFetch = withTwzrdGuard(fetch, { autoReceipt: true, x402Fetch: walletFetch });
 *   const resp = await safeFetch("https://example.com/paid-resource"); // 402 handled
 *   // caller attaches payment and retries (or uses an x402 wrapper around safeFetch)
 */
export function withTwzrdGuard(
  innerFetch: typeof fetch,
  opts?: TwzrdGuardOptions,
): typeof fetch {
  const paid = resolveBuyerPathADefaults({
    x402Fetch: opts?.x402Fetch,
    requireReceipt: opts?.requireReceipt,
    escalateOnWarn: opts?.escalateOnWarn,
  });
  // Resolve once at construction time so config errors surface early.
  const config = resolveConfig({
    intelBase: opts?.intelBase,
    preflightMinScore: opts?.preflightMinScore,
    blockDecisions: opts?.blockDecisions,
    failOpen: opts?.failOpen,
    gateOnCanSpend: opts?.gateOnCanSpend,
    maxValidityWindowSeconds: opts?.maxValidityWindowSeconds,
    refuseUnevaluated: opts?.refuseUnevaluated,
    refuseUncappedWarn: opts?.refuseUncappedWarn,
    refuseWashFlagged: opts?.refuseWashFlagged,
    refuseWashUnknown: opts?.refuseWashUnknown,
    washMaxUsdc: opts?.washMaxUsdc,
    unsupportedNetworkMode: opts?.unsupportedNetworkMode,
    intelTimeoutMs: opts?.intelTimeoutMs,
    fetch: opts?.fetch ?? innerFetch,
    identifyingHeaders: opts?.identifyingHeaders,
    routerPrivacy: opts?.routerPrivacy,
    routeTemplates: opts?.routeTemplates,
    attribution: opts?.attribution,
    stateDir: opts?.stateDir,
    killFilePath: opts?.killFilePath,
    pauseFilePath: opts?.pauseFilePath,
    tripPauseOnBlockMs: opts?.tripPauseOnBlockMs,
  });

  const echoing = wrapFetchEchoTwzrdAttempt(innerFetch);

  return async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const resp = await echoing(input, init);
    if (resp.status !== 402) return resp;

    // AUDIT FIX: header (v2) before body — the same precedence the payer uses.
    const body: X402PaymentRequiredBody | null = await paymentRequiredFromResponse(resp);
    if (body === null) {
      // No header and no JSON body — nothing an x402 payer can pay from, and
      // nothing here to score. A payer speaking another dialect may still pay
      // from this response, so it is not handed back past `.kill` / `.pause`.
      const halted = twzrdSentinelRefusal(config);
      if (halted !== undefined) {
        throw new Error(`[twzrd-guard] payment blocked: ${halted} url=${requestUrl(input)}`);
      }
      return resp;
    }

    const offers = distinctOffers(body.accepts);
    const first = pickRequirements(offers);
    const url = requestUrl(input);

    // The payer, not this guard, picks the entry it pays. Every other distinct
    // offer gets the free approval first (no paid hops), so a refused wallet
    // listed next to a clean one cannot be paid (0.11.2).
    if (offers.length > MAX_DISTINCT_OFFERS) {
      throw new Error(`[twzrd-guard] payment blocked: ${TOO_MANY_PAYMENT_OPTIONS} url=${url}`);
    }
    // firstRefusedOffer below skips `first`, and evaluate_x402_resource does not
    // read the validity window, so the entry the payer prefers is checked here,
    // before any intel call (0.30.0). The other entries are checked inside
    // firstRefusedOffer with the same resolved cap.
    if (offers.length > 0) {
      const firstWindow = maxValidityWindowRefusal(first, config.maxValidityWindowSeconds);
      if (firstWindow) {
        const { payTo } = payToFromRequirements(first);
        throw new Error(`[twzrd-guard] payment blocked: ${firstWindow} payTo=${payTo ?? "unknown"} url=${url}`);
      }
    }
    const refusedOther = await firstRefusedOffer(offers, {
      config,
      resourceUrl: url,
      agentIntent: "withTwzrdGuard_offer",
      skip: first as Record<string, unknown>,
    });
    if (refusedOther) {
      throw new Error(
        `[twzrd-guard] payment blocked: ${refusedOther.reason} payTo=${refusedOther.payTo ?? "unknown"} url=${url}`,
      );
    }

    const result = await evaluate_x402_resource(url, first, {
      intelBase: config.intelBase,
      preflightMinScore: config.preflightMinScore,
      blockDecisions: config.blockDecisions,
      failOpen: config.failOpen,
      gateOnCanSpend: config.gateOnCanSpend,
      refuseUnevaluated: config.refuseUnevaluated,
      refuseUncappedWarn: config.refuseUncappedWarn,
      refuseWashFlagged: config.refuseWashFlagged,
      refuseWashUnknown: config.refuseWashUnknown,
      // The resolved value, null included: `?? undefined` here sent a null (no
      // soft cap) back through resolveConfig, which then read TWZRD_WASH_MAX_USDC.
      washMaxUsdc: config.washMaxUsdc,
      unsupportedNetworkMode: config.unsupportedNetworkMode,
      intelTimeoutMs: config.intelTimeoutMs,
      fetch: config.fetch,
      identifyingHeaders: config.identifyingHeaders,
      routerPrivacy: config.routerPrivacy,
      routeTemplates: config.routeTemplates,
      attribution: config.attribution,
      stateDir: config.stateDir,
      killFilePath: config.killFilePath,
      pauseFilePath: config.pauseFilePath,
      tripPauseOnBlockMs: config.tripPauseOnBlockMs,
      autoReceipt: opts?.autoReceipt,
      x402Fetch: paid.x402Fetch,
      onReceipt: opts?.onReceipt,
      escalateOnWarn: paid.escalateOnWarn === false ? undefined : paid.escalateOnWarn,
      requireReceipt: paid.requireReceipt,
    });

    if (!result.approved) {
      const { payTo } = payToFromRequirements(first);
      throw new Error(
        `[twzrd-guard] payment blocked: ${result.reason} payTo=${payTo ?? "unknown"} url=${url}`,
      );
    }

    return resp;
  };
}
