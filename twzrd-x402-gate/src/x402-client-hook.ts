/**
 * Canonical Path E integration: official x402 client lifecycle hook.
 *
 * Registers on `x402Client.onBeforePaymentCreation` so TWZRD evaluates the
 * **exact** selected payment requirement after the client chooses it and
 * **before** payment payload construction / wallet signing.
 *
 * This eliminates TOCTOU from probe-then-shell-out wrappers (twzrd-safe-fetch).
 *
 * @see https://docs.x402.org/advanced-concepts/lifecycle-hooks
 */

import { wrapX402ClientEchoAttempt } from "./attempt-echo.js";
import { resolveBuyerPathADefaults } from "./buyer-defaults.js";
import { assertRouterPrivacyOptions, resolveConfig, type ResolvedTwzrdGateConfig } from "./config.js";
import { intelReceiptHeaders } from "./intel-headers.js";
import { maxValidityWindowRefusal, priceUsdcFromAmountMicro, requirementAsset, resolveMaxValidityWindowSeconds, resolveRequirementFields } from "./payto.js";
import { twzrdApprovePayment, twzrdSentinelRefusal } from "./policy.js";
import { quickCheck } from "./quick.js";
import type { TwzrdApprovalResult, TwzrdGateConfig } from "./types.js";
import { x402RequirementsToIntent } from "./intent-adapters.js";
import { evaluateIntent, type Mandate, type SpendLedger, type SpendPolicy } from "./policy-runtime.js";
import { createSpendReservation, type SpendReservation } from "./spend-reservation.js";
import {
  createSeededDecisionSigner,
  type DecisionSigner,
  type PaymentDecision,
} from "./decision-token.js";
import { counterpartyKnownFromApproval } from "./intelligence.js";
import type { PaymentIntent } from "./intent.js";
import {
  resolveRequireReceiptPolicy,
  shouldRequirePathAReceipt,
  type RequireReceiptPolicy,
} from "./receipt-policy.js";
import {
  evaluateClearanceSku,
  resolveRequirePaymentDecisionPolicy,
  type RequirePaymentDecision,
} from "./clearance.js";
import {
  stampResourceBind,
  type ResourceBindDecision,
} from "./resource-bind.js";

/** Minimal shape of x402 payment requirements used by the hook. */
export type X402SelectedRequirements = {
  payTo?: string;
  pay_to?: string;
  network?: string;
  amount?: string;
  maxAmountRequired?: string;
  asset?: string;
  resource?: string;
  scheme?: string;
  /**
   * The seller-set validity window (seconds) the paying client derives the
   * authorization's `validBefore` from. Required on every non-Solana
   * requirement, whatever its scheme, since 0.30.0: without it the max-validity-window
   * refusal fires, so an adapter that builds this object field by field must
   * pass it through.
   */
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
};

/**
 * Context passed to onBeforePaymentCreation (official x402Client).
 * Field names follow TypeScript docs: context.selectedRequirements.
 */
export type BeforePaymentCreationContext = {
  selectedRequirements: X402SelectedRequirements;
  /** Full 402 body (v2: resource.url lives here, not on accepts[]). */
  paymentRequired?: unknown;
  /** Some client versions may nest under requirements */
  requirements?: X402SelectedRequirements;
};

export type BeforePaymentCreationResult = void | { abort: true; reason: string };

/**
 * Minimal client surface — no hard dependency on @x402/core at compile time.
 *
 * Must stay assignable FROM the official x402Client under strictFunctionTypes:
 * the hook type we claim the client accepts must satisfy the client's own
 * BeforePaymentCreationHook — async-only, returning nothing or
 * `{ abort: true, reason }`. A sync return branch or an `{ abort: false }`
 * variant here makes `new x402Client()` fail to typecheck against this
 * surface. Proven by test/x402-official-compat.test.ts against @x402/fetch.
 */
export type X402ClientLike = {
  onBeforePaymentCreation: (
    hook: (
      context: BeforePaymentCreationContext,
    ) => Promise<BeforePaymentCreationResult>,
  ) => unknown;
};

/**
 * Opt-in TWZRD Payment Control on the client hook. When set, the hook builds a
 * canonical PaymentIntent from the selected requirement and runs the policy
 * runtime — local mandate + company policy as deterministic hard controls, with
 * the hook's own preflight fed in as remote intelligence — producing a signed,
 * expiring PaymentDecision bound to the exact intent (surfaced on
 * onDecision.decision). A downstream cooperating signer re-checks it with
 * assertIntentApproved and refuses if the intent changed after approval.
 *
 * The decision can only TIGHTEN the legacy gate: a policy/mandate block aborts
 * even when preflight allowed; it never loosens a legacy denial. Leaving
 * paymentControl unset preserves the exact prior behavior.
 */
type X402PaymentControlCommon = {
  policy?: SpendPolicy;
  mandate?: Mandate;
  ledger?: SpendLedger;
  /** Token time-to-live in ms (default 120s). */
  ttlMs?: number;
  /** Spend purpose bound into the intent (matched against mandate.purposes). */
  purpose?: string;
  facilitator?: string;
  /** Resource method bound into the intent (GET/POST/…). */
  method?: string;
  /**
   * The URL the buyer is fetching for the payment in progress. Required when
   * `mandate.resourceAllow` is set: this hook only sees the seller's 402, and
   * the resource URL in a 402 is whatever the seller wrote, so the scope
   * cannot be checked against it. Return the URL your code passed to the
   * paying fetch (a closure or AsyncLocalStorage around the call). Without it
   * a resource-scoped mandate refuses with `mandate_resource_unverifiable`.
   * `createTwzrdPolicyFetch` owns the fetch and needs no such callback.
   */
  requestUrl?: () => string | undefined;
};

/** Reason the hook refuses a resource-scoped mandate it cannot check. */
export const MANDATE_RESOURCE_UNVERIFIABLE = "mandate_resource_unverifiable";

/**
 * Exactly one signing source. Modeled as a union so the type system rejects
 * both-at-once, and checked again at runtime for JS callers: silently
 * preferring one over the other would let an operator believe decisions are
 * signed by a key that is not in fact signing them.
 */
export type X402PaymentControlOptions = X402PaymentControlCommon &
  (
    | {
        /** Ed25519 decision signer (createLocalDecisionSigner() or a remote signer). */
        signer: DecisionSigner;
        secret?: never;
      }
    | {
        /**
         * High-entropy key material (32+ bytes, hex or base64 — `openssl rand -hex 32`)
         * deterministically derived into an Ed25519 signer. Verifiers receive the
         * signer's `publicKeyPem`, never this secret.
         */
        secret: string;
        signer?: never;
      }
  );

export type InstallX402ClientHookOptions = TwzrdGateConfig & {
  /** Opt-in Payment Control: signed intent-bound decisions + local policy/mandate. */
  paymentControl?: X402PaymentControlOptions;
  /** Clock for decision issue time, Unix ms. Injectable for tests. Default Date.now. */
  now?: () => number;
  /**
   * Clearance SKU (#99). When set, the hook will not proceed to sign without
   * an unexpired `twzrd.payment_decision.v1` `allow` or `warn` for this
   * exact challenge. Opt-in: default AutoGate stays free-refuse. Not
   * `quickCheck` — that door is not challenge-bound.
   */
  requirePaymentDecision?: RequirePaymentDecision;
  /**
   * Host threshold policy for Path A V6 (same semantics as evaluate_x402_resource).
   * Requires `x402Fetch` when hard require is active.
   */
  requireReceipt?: boolean | RequireReceiptPolicy;
  /**
   * x402-capable fetch used to buy Path A when requireReceipt triggers.
   * Not used for free refuse-only installs. When present and flags are
   * unset, buyer Path A defaults turn on (warn → $0.001 /quick;
   * material allow → optional V7 $0.05 /trust). Facilitator settle hooks stay free.
   */
  x402Fetch?: typeof fetch;
  /**
   * Autonomous $0.001 re-decide on a proceeding warn. Default on when
   * `x402Fetch` is wired and this flag is unset. Set false to opt out.
   */
  escalateOnWarn?: false | {
    minSpendUsdc?: number;
    blockBelowScore?: number;
  };
  /**
   * Called after a successful Path A purchase from the beforePayment seat.
   */
  onReceipt?: (receipt: unknown, tx: string | undefined) => void | Promise<void>;
  /**
   * Raw `twzrdApprovePayment` result, before abort/allow mapping.
   * Sidecar issuers (APN packet) bind a payment_decision.v1 to this object.
   * Never throws into the payment path.
   */
  onApproval?: (approval: TwzrdApprovalResult) => void;
  /**
   * Optional callback after each policy decision (telemetry / logging).
   * Never throws into the payment path.
   */
  onDecision?: (detail: {
    approved: boolean;
    reason: string;
    verdict: string;
    payTo?: string;
    network?: string;
    amountMicro?: string;
    reputationScored?: boolean;
    policyAction?: string;
    /** Canonical evaluated intent (present when paymentControl is set). */
    intent?: PaymentIntent;
    /** Signed, intent-bound decision (present when paymentControl is set). */
    decision?: PaymentDecision;
    /**
     * Refuse-transcript field: decimal USDC still available under the budget
     * that blocked (POLICY_MAX_AMOUNT / daily / monthly ceiling). Null/absent when
     * the refuse was not budget-related.
     */
    budget_remaining_usdc?: string | null;
    /** true when Path A was required by threshold/warn policy */
    receiptRequired?: boolean;
    receiptFeeCaptured?: boolean;
    /**
     * Path A was required but could not be attempted: `"unscored_network"`
     * when TWZRD does not score this network (Base, Polygon, devnet, …), so
     * there is no receipt to buy. `requireReceipt.hard` is honoured as
     * "scored networks only"; to fail closed on unscored networks instead,
     * set `unsupportedNetworkMode: "strict"`.
     */
    receiptSkipped?: "unscored_network";
    resourceBind?: ResourceBindDecision;
    /** true when requirePaymentDecision denied before the signer */
    clearanceDenied?: boolean;
    clearanceReason?: string;
  }) => void;
};

/** v2 402: resource URL is on the envelope, not on the selected accepts[] entry. */
export function resourceUrlFromPaymentRequired(paymentRequired: unknown): string | undefined {
  if (!paymentRequired || typeof paymentRequired !== "object") return undefined;
  const r = (paymentRequired as { resource?: unknown }).resource;
  if (typeof r === "string" && r.length > 0) return r;
  return flattenDeclaredResource(r as X402DeclaredResource | undefined);
}

function pickReq(ctx: BeforePaymentCreationContext): X402SelectedRequirements {
  // The 402 envelope's `resource` is the seller's claim and is never stamped
  // in as the scored subject (F2): a hook scores the selected requirement's
  // own resource, or no subject (the profile's at-cap fallback governs).
  return { ...(ctx.selectedRequirements ?? ctx.requirements ?? {}) };
}

/**
 * Resolve Payment Control signer once at install / first evaluate.
 * EXACTLY one of signer/secret — never silently prefer one when both are set.
 */
export function resolvePaymentControlSigner(
  paymentControl: X402PaymentControlOptions | undefined,
): DecisionSigner | undefined {
  if (!paymentControl) return undefined;
  const { signer, secret } = paymentControl as {
    signer?: DecisionSigner;
    secret?: string;
  };
  const hasSigner = signer != null;
  const hasSecret = typeof secret === "string" && secret.length > 0;
  if (hasSigner && hasSecret) {
    throw new Error(
      "[twzrd] paymentControl: provide exactly one of `signer` or `secret` — both were given. " +
        "Silently choosing one would sign decisions with a key you did not intend.",
    );
  }
  if (!hasSigner && !hasSecret) {
    throw new Error(
      "[twzrd] paymentControl: provide exactly one of `signer` or `secret` — neither was given. " +
        "Decisions must be signed to be verifiable at the signer boundary.",
    );
  }
  return hasSigner ? signer : createSeededDecisionSigner(secret as string);
}

/**
 * Shared evaluator used by both `installTwzrdX402ClientHook` and
 * `twzrdBeforePaymentCreation`. Same legacy preflight + optional Payment
 * Control + onDecision telemetry — one security semantic under both entry points.
 *
 * @param pcSigner Pre-resolved signer (install-time) or leave undefined to
 *   resolve from options.paymentControl on each call.
 */
export async function evaluateBeforePaymentCreation(
  selectedRequirements: X402SelectedRequirements,
  options?: InstallX402ClientHookOptions,
  pcSigner?: DecisionSigner,
  paymentRequired?: unknown,
): Promise<BeforePaymentCreationResult> {
  // Payment Control spend is held while the remaining gates run and written to
  // the ledger only on the go-ahead. Every other way out (an abort from a later
  // gate, a throw) drops it: a payment that is never signed books nothing.
  const spend: SpendHold = {};
  try {
    return await evaluateHoldingSpend(selectedRequirements, options, pcSigner, paymentRequired, spend);
  } finally {
    spend.reservation?.release();
  }
}

/** The Payment Control spend of one hook call, held until the go-ahead. */
type SpendHold = { reservation?: SpendReservation };

async function evaluateHoldingSpend(
  selectedRequirements: X402SelectedRequirements,
  options: InstallX402ClientHookOptions | undefined,
  pcSigner: DecisionSigner | undefined,
  paymentRequired: unknown,
  spend: SpendHold,
): Promise<BeforePaymentCreationResult> {
  const maxValidity = resolveMaxValidityWindowSeconds(options?.maxValidityWindowSeconds);
  options = resolveBuyerPathADefaults(options ?? {});
  const cfg: ResolvedTwzrdGateConfig = resolveConfig(options);
  const fields = resolveRequirementFields(selectedRequirements);
  const payTo = fields.payTo;
  const amountMicro = fields.amount;
  const priceUsdc = priceUsdcFromAmountMicro(amountMicro, selectedRequirements);
  const network = selectedRequirements.network;
  // Unconditional: without paymentControl a merely missing amount proceeds on a
  // preflight allow (documented below), so a conflict must not reach that path.
  if (fields.conflict) {
    const reason = `[twzrd] ${fields.conflict}`;
    try {
      options.onDecision?.({
        approved: false,
        reason,
        verdict: "block",
        payTo,
        network,
        amountMicro,
        policyAction: "block",
      });
    } catch {
      /* telemetry */
    }
    return { abort: true, reason };
  }

  // Same class as the conflict refusal, and also unconditional: a non-Solana
  // offer that would keep the signed authorization settleable past the
  // payer's cap must not reach intel or the signer. An exact EIP-3009 Gateway
  // batch keeps its own 8-day rule; Solana offers are not checked here.
  const maxValidityRefusal = maxValidityWindowRefusal(selectedRequirements, maxValidity);
  if (maxValidityRefusal) {
    const reason = `[twzrd] ${maxValidityRefusal}`;
    try {
      options.onDecision?.({
        approved: false,
        reason,
        verdict: "block",
        payTo,
        network,
        amountMicro,
        policyAction: "block",
      });
    } catch {
      /* telemetry */
    }
    return { abort: true, reason };
  }

  const approval = await twzrdApprovePayment(
    {
      resourceUrl: selectedRequirements.resource,
      payTo,
      priceUsdc,
      agentIntent: "x402_onBeforePaymentCreation",
      chain: network,
      asset: requirementAsset(selectedRequirements),
    },
    cfg,
  );
  try {
    options.onApproval?.(approval);
  } catch {
    /* telemetry */
  }

  // Opt-in Payment Control: build the canonical intent and run the policy
  // runtime, feeding the preflight result in as remote intelligence.
  //
  // KNOWN FAIL-OPEN — the previous note here ("the legacy gate already denies
  // those") is FALSE for amount and was measured to be so. The legacy gate
  // denies a missing payTo (policy.ts:148 twzrd_unidentifiable_payment_recipient)
  // but has NO amount check, so when `amount`/`maxAmountRequired` is missing or
  // "" the guard below skips and a preflight `allow` proceeds to sign with every
  // Payment Control ceiling — allowlist, maxAmountUsd, mandate, cumulative and
  // newCounterparty caps — never evaluated. Worse, the proceed path then emits
  // onDecision({approved:true}) with `intent` and `decision` undefined, which is
  // byte-identical to "paymentControl was never configured", so nothing
  // downstream can tell the operator's caps were bypassed.
  //
  // AUDIT FIX: abort with `payment_control_unevaluable` here, matching the
  // fail-closed precedent in payto.ts. Missing payTo is belt-and-suspenders
  // (the legacy gate denies it too), but a configured Payment Control must
  // never fall back to legacy-only handling: with every ceiling unevaluated,
  // "proceed" is indistinguishable downstream from "never configured".
  // Regression cases: test/audit-paymentcontrol-unevaluable.test.ts.
  if (options?.paymentControl && !(payTo && amountMicro)) {
    const reason = `[twzrd] payment_control_unevaluable: missing ${payTo ? "amount" : "payTo"} payTo=${payTo ?? "unknown"}`;
    try {
      options.onDecision?.({
        approved: false,
        reason,
        verdict: String(approval.verdict),
        payTo,
        network: approval.network ?? network,
        amountMicro,
        reputationScored: approval.reputationScored,
        policyAction: "block",
      });
    } catch {
      /* telemetry */
    }
    return { abort: true, reason };
  }
  // A mandate scoped to resources is checked against the URL the buyer is
  // fetching. The only URL this hook can see is the one in the seller's 402,
  // so the buyer's own must be supplied; a scope checked against the seller's
  // word passes whenever the seller names an allowed URL.
  let requestUrl: string | undefined;
  if (options?.paymentControl) {
    try {
      const named = options.paymentControl.requestUrl?.();
      requestUrl = typeof named === "string" && named.trim() !== "" ? named : undefined;
    } catch {
      requestUrl = undefined;
    }
    if (options.paymentControl.mandate?.resourceAllow && !requestUrl) {
      const reason = `[twzrd] ${MANDATE_RESOURCE_UNVERIFIABLE}: mandate.resourceAllow needs paymentControl.requestUrl payTo=${payTo ?? "unknown"}`;
      try {
        options.onDecision?.({
          approved: false,
          reason,
          verdict: String(approval.verdict),
          payTo,
          network: approval.network ?? network,
          amountMicro,
          reputationScored: approval.reputationScored,
          policyAction: "block",
        });
      } catch {
        /* telemetry */
      }
      return { abort: true, reason };
    }
  }
  let intent: PaymentIntent | undefined;
  let decision: PaymentDecision | undefined;
  if (options?.paymentControl && payTo && amountMicro) {
    const signer = pcSigner ?? resolvePaymentControlSigner(options.paymentControl);
    const pc = options.paymentControl;
    // x402RequirementsToIntent converts the wire micro-amount to decimal USD.
    intent = x402RequirementsToIntent(selectedRequirements, {
      resourceUrl: requestUrl ?? selectedRequirements.resource,
      method: pc.method,
      facilitator: pc.facilitator,
      purpose: pc.purpose,
    });
    // The caps are checked against recorded spend plus every hold in flight,
    // and this decision's spend becomes a hold in the same synchronous step.
    spend.reservation = pc.ledger ? createSpendReservation(pc.ledger) : undefined;
    decision = await evaluateIntent(intent, {
      signer: signer!,
      policy: pc.policy,
      mandate: pc.mandate,
      ledger: spend.reservation?.ledger,
      ttlMs: pc.ttlMs,
      now: options.now?.(),
      stateDir: cfg.stateDir,
      killFilePath: cfg.killFilePath,
      pauseFilePath: cfg.pauseFilePath,
      // Ledger hygiene: never hold spend for a payment the legacy gate
      // already denied — the hook aborts it regardless of this decision,
      // so recording would pollute cumulative/monthly caps. What is held
      // here reaches the ledger only at the go-ahead below.
      recordSpend: approval.approved,
      intelligence: () => ({
        // NOT reputationScored — that flag is true for any scored Solana path,
        // including a wallet we have never observed, which would mark every
        // recipient known:true and disable unknownCounterparty entirely.
        // Same shared mapping as the standalone intelligence provider.
        known: counterpartyKnownFromApproval(approval),
        washFlagged: approval.washFlagged ?? undefined,
        decision:
          approval.verdict === "allow" ||
          approval.verdict === "warn" ||
          approval.verdict === "block"
            ? approval.verdict
            : undefined,
        trustScore: approval.score ?? undefined,
      }),
    });
  }

  // Payment Control can only TIGHTEN: abort if the legacy gate denied OR the
  // signed decision blocks. Never loosen a legacy denial.
  const pcBlocks = decision?.decision === "block";
  if (!approval.approved || pcBlocks) {
    const reason =
      pcBlocks && approval.approved
        ? `[twzrd] payment_control_block:${decision?.reasonCodes.join(",")} payTo=${payTo ?? "unknown"}`
        : `[twzrd] ${approval.reason} payTo=${payTo ?? "unknown"} network=${network ?? "unknown"}`;
    try {
      options?.onDecision?.({
        approved: false,
        reason,
        verdict: String(approval.verdict),
        payTo,
        network: approval.network ?? network,
        amountMicro,
        reputationScored: approval.reputationScored,
        policyAction: approval.policyAction,
        intent,
        decision,
        budget_remaining_usdc: decision?.budgetRemainingUsdc ?? null,
      });
    } catch {
      // never break payment path on telemetry
    }
    return { abort: true, reason };
  }

  // Last look. The approval read the sentinels when it was made; everything
  // below awaits the network, and a `.kill` or `.pause` can land meanwhile.
  // Asked before each paid hop (the gate buys nothing once payments are
  // halted) and once more before the go-ahead.
  const haltedBySentinel = (): BeforePaymentCreationResult | undefined => {
    const halted = twzrdSentinelRefusal(cfg);
    if (halted === undefined) return undefined;
    const reason = `[twzrd] ${halted} payTo=${payTo ?? "unknown"} network=${network ?? "unknown"}`;
    try {
      options?.onDecision?.({
        approved: false,
        reason,
        verdict: "block",
        payTo,
        network: approval.network ?? network,
        amountMicro,
        reputationScored: approval.reputationScored,
        policyAction: "block",
        intent,
        decision,
      });
    } catch {
      /* telemetry */
    }
    return { abort: true, reason };
  };

  // Clearance SKU: paid, challenge-bound payment_decision.v1. After free
  // refuse (never tax a block), before Path A gift shop and before sign.
  const clearancePolicy = resolveRequirePaymentDecisionPolicy(options?.requirePaymentDecision);
  if (clearancePolicy) {
    const haltedBeforeClearance = haltedBySentinel();
    if (haltedBeforeClearance) return haltedBeforeClearance;
    const clearance = await evaluateClearanceSku({
      policy: clearancePolicy,
      challenge: selectedRequirements,
      x402Fetch: options.x402Fetch,
      now: options.now?.(),
      stateDir: cfg.stateDir,
      killFilePath: cfg.killFilePath,
      pauseFilePath: cfg.pauseFilePath,
    });
    if (!clearance.cleared && clearancePolicy.hard) {
      const reason = `[twzrd] ${clearance.reason} payTo=${payTo ?? "unknown"}`;
      try {
        options?.onDecision?.({
          approved: false,
          reason,
          verdict: String(approval.verdict),
          payTo,
          network: approval.network ?? network,
          amountMicro,
          reputationScored: approval.reputationScored,
          policyAction: "block",
          intent,
          decision,
          clearanceDenied: true,
          clearanceReason: clearance.reason,
        });
      } catch {
        /* telemetry */
      }
      return { abort: true, reason };
    }
  }

  // Host threshold: Path A V6 before signing high-value or warn spends.
  const receiptPolicy = resolveRequireReceiptPolicy(options?.requireReceipt);
  const freeDecision =
    approval.verdict === "allow" ||
    approval.verdict === "warn" ||
    approval.verdict === "block"
      ? approval.verdict
      : String(approval.verdict);
  // No paid receipt for a seller intel has never evaluated: there is no paid
  // score for it either, the same rule as the /quick hop below (0.11.2).
  const receiptRequired =
    approval.unevaluated !== true &&
    shouldRequirePathAReceipt({
      policy: receiptPolicy,
      decision: freeDecision,
      priceUsdc,
    });

  let receiptFeeCaptured = false;
  let receiptSkipped: "unscored_network" | undefined;
  // First paid hop on warn is $0.001 /quick. Skip $0.05 /trust when the
  // cheap hop already ran (no double settle, no JC9-style bounce).
  const esc = options.escalateOnWarn;
  const wantQuick =
    !!esc &&
    approval.reputationScored !== false &&
    typeof options.x402Fetch === "function" &&
    !!payTo &&
    approval.verdict === "warn" &&
    approval.approved &&
    // An unevaluated seller has no paid score either: /quick would settle $0.001
    // and could not change the decision. Its bound is the card's cap.
    approval.unevaluated !== true &&
    (priceUsdc ?? 0) >= (esc.minSpendUsdc ?? 0);
  if (wantQuick && payTo && esc) {
    const haltedBeforeQuick = haltedBySentinel();
    if (haltedBeforeQuick) return haltedBeforeQuick;
    const floor = esc.blockBelowScore ?? cfg.preflightMinScore;
    const quick = await quickCheck(payTo, {
      intelBase: cfg.intelBase,
      fetch: cfg.fetch,
      x402Fetch: options.x402Fetch,
      stateDir: cfg.stateDir,
      killFilePath: cfg.killFilePath,
      pauseFilePath: cfg.pauseFilePath,
    });
    if (quick.available && quick.score !== null && quick.score < floor) {
      const reason = `[twzrd] twzrd_escalated_warn_block (paid quick score ${quick.score} < ${floor})`;
      try {
        options?.onDecision?.({
          approved: false,
          reason,
          verdict: String(approval.verdict),
          payTo,
          network: approval.network ?? network,
          amountMicro,
          reputationScored: approval.reputationScored,
          policyAction: "block",
          intent,
          decision,
        });
      } catch {
        /* telemetry */
      }
      return { abort: true, reason };
    }
  } else if (receiptRequired) {
    if (typeof options?.x402Fetch !== "function") {
      const reason =
        "[twzrd] twzrd_receipt_required_missing_x402Fetch (wire x402Fetch for Path A)";
      try {
        options?.onDecision?.({
          approved: false,
          reason,
          verdict: String(approval.verdict),
          payTo,
          network: approval.network ?? network,
          amountMicro,
          reputationScored: approval.reputationScored,
          policyAction: "block",
          intent,
          decision,
          receiptRequired: true,
        });
      } catch {
        /* telemetry */
      }
      if (receiptPolicy?.hard !== false) {
        return { abort: true, reason };
      }
    } else if (payTo && approval.reputationScored !== false) {
      const haltedBeforeReceipt = haltedBySentinel();
      if (haltedBeforeReceipt) return haltedBeforeReceipt;
      try {
        // Same identifying/attribution pair as twzrdPreflight. This paid receipt
        // fetch previously sent no identity headers at all, so every Path A
        // challenge event landed with caller_id=NULL.
        const headers: Record<string, string> = {
          ...intelReceiptHeaders(cfg),
        };
        if (typeof approval.preflightId === "number") {
          headers["x-twzrd-preflight-id"] = String(approval.preflightId);
        }
        const resp = await options.x402Fetch(
          `${cfg.intelBase}/v1/intel/trust/${encodeURIComponent(payTo)}`,
          { method: "GET", headers },
        );
        if (resp.ok) {
          const body = (await resp.json()) as {
            tx?: string;
            tx_pending?: string;
            charged?: boolean;
            twzrd_receipt?: Record<string, unknown>;
          };
          const receipt = body.twzrd_receipt;
          const preimage = receipt?.preimage as Record<string, unknown> | undefined;
          const tx =
            body.tx ??
            body.tx_pending ??
            (typeof preimage?.settlement_tx === "string"
              ? preimage.settlement_tx
              : undefined);
          receiptFeeCaptured = !!tx || body.charged === true;
          try {
            if (options.onReceipt) void Promise.resolve(options.onReceipt(receipt, tx)).catch(() => {});
          } catch {
            /* never break path */
          }
        } else if (receiptPolicy?.hard !== false) {
          const reason = `[twzrd] twzrd_receipt_required_failed (HTTP ${resp.status}) payTo=${payTo}`;
          try {
            options?.onDecision?.({
              approved: false,
              reason,
              verdict: String(approval.verdict),
              payTo,
              network: approval.network ?? network,
              amountMicro,
              reputationScored: approval.reputationScored,
              policyAction: "block",
              intent,
              decision,
              receiptRequired: true,
            });
          } catch {
            /* telemetry */
          }
          return { abort: true, reason };
        }
      } catch (e) {
        if (receiptPolicy?.hard !== false) {
          const msg = e instanceof Error ? e.message : String(e);
          const reason = `[twzrd] twzrd_receipt_required_error (${msg}) payTo=${payTo}`;
          try {
            options?.onDecision?.({
              approved: false,
              reason,
              verdict: String(approval.verdict),
              payTo,
              network: approval.network ?? network,
              amountMicro,
              reputationScored: approval.reputationScored,
              policyAction: "block",
              intent,
              decision,
              receiptRequired: true,
            });
          } catch {
            /* telemetry */
          }
          return { abort: true, reason };
        }
      }
    } else {
      // Path A receipts come from TWZRD's Solana scoring; an unscored network
      // has none to buy. (The payTo-less leg never reaches here — it blocks
      // earlier as twzrd_unidentifiable_payment_recipient.) Say so on the
      // decision instead of silently continuing: `hard` means "scored
      // networks only" (W-2026-0902 #2).
      receiptSkipped = "unscored_network";
    }
  }

  // Nothing is awaited between this read and the return that lets the client sign.
  const haltedBeforeSign = haltedBySentinel();
  if (haltedBeforeSign) return haltedBeforeSign;

  const resourceBind = stampResourceBind(selectedRequirements, paymentRequired);

  // Every gate has passed: the spend is booked now, and only now. A ledger
  // that cannot take the record throws, and the payment is not signed.
  spend.reservation?.commit();

  try {
    options?.onDecision?.({
      approved: true,
      reason: approval.reason,
      verdict: String(approval.verdict),
      payTo,
      network: approval.network ?? network,
      amountMicro,
      reputationScored: approval.reputationScored,
      policyAction: approval.policyAction,
      intent,
      decision,
      receiptRequired: wantQuick ? undefined : receiptRequired || undefined,
      receiptFeeCaptured: receiptFeeCaptured || undefined,
      receiptSkipped,
      resourceBind,
    });
  } catch {
    // never break payment path on telemetry
  }

  // void / undefined → proceed to payment payload creation (same selectedRequirements)
  return undefined;
}

/**
 * Official `@x402/core` `BeforePaymentCreationHook` for PayKit callers.
 *
 * Solana Foundation pay-kit PR #303 adds
 * `createPayKitClient({ onBeforeX402PaymentCreation })` and registers that
 * option on the internal x402Client via `onBeforePaymentCreation`. Pass this
 * factory's return value — same shared evaluator as
 * `twzrdBeforePaymentCreation` / `installTwzrdX402ClientHook`. No TWZRD
 * branding belongs inside pay-kit itself.
 *
 * Duck-typed: no runtime dependency on `@solana/pay-kit`.
 *
 * @example
 * ```ts
 * import { createPayKitClient } from "@solana/pay-kit";
 * import { createTwzrdPayKitBeforePaymentHook } from "twzrd-x402-gate";
 *
 * const client = await createPayKitClient({
 *   accept: ["x402"],
 *   onBeforeX402PaymentCreation: createTwzrdPayKitBeforePaymentHook({
 *     refuseWashFlagged: true,
 *   }),
 *   rpcUrl,
 *   signer,
 * });
 * ```
 *
 * Alias via AutoGate: `installTwzrdAutoGate("pay-kit", opts)`.
 */
export function createTwzrdPayKitBeforePaymentHook(
  options?: InstallX402ClientHookOptions,
): (context: BeforePaymentCreationContext) => Promise<BeforePaymentCreationResult> {
  assertRouterPrivacyOptions(options);
  const pcSigner = resolvePaymentControlSigner(options?.paymentControl);
  return (context) =>
    evaluateBeforePaymentCreation(pickReq(context), options, pcSigner, context.paymentRequired);
}

/**
 * Install TWZRD as the default onBeforePaymentCreation policy engine.
 *
 * @example
 * ```ts
 * import { x402Client } from "@x402/core/client";
 * import { wrapFetchWithPayment } from "@x402/fetch";
 * import { ExactSvmScheme } from "@x402/svm/exact/client";
 * import { installTwzrdX402ClientHook } from "twzrd-x402-gate";
 *
 * const client = new x402Client();
 * client.register("solana:*", new ExactSvmScheme(svmSigner));
 * installTwzrdX402ClientHook(client, { gateOnCanSpend: true });
 *
 * const fetchWithPayment = wrapFetchWithPayment(fetch, client);
 * await fetchWithPayment("https://merchant.example/paid");
 * ```
 */
export function installTwzrdX402ClientHook(
  client: X402ClientLike,
  options?: InstallX402ClientHookOptions,
): X402ClientLike {
  // Resolve Payment Control signer once at install (fail fast). Body is ONLY
  // the shared evaluator — never inline a second preflight/PC path here.
  client.onBeforePaymentCreation(createTwzrdPayKitBeforePaymentHook(options));
  // Funnel join is not a gate: echo even when the caller only wanted the hook.
  wrapX402ClientEchoAttempt(client);
  return client;
}

/**
 * Standalone handler for runtimes that expose an equivalent hook API
 * (Python on_before_payment_creation, Go OnBeforePaymentCreation).
 *
 * Full parity with `installTwzrdX402ClientHook`: same shared evaluator
 * (legacy preflight + optional Payment Control + onDecision). Prefer the
 * install helper when you have an x402Client instance; use this when the host
 * only provides the selected requirements object.
 */
export async function twzrdBeforePaymentCreation(
  selectedRequirements: X402SelectedRequirements,
  options?: InstallX402ClientHookOptions,
): Promise<BeforePaymentCreationResult> {
  return evaluateBeforePaymentCreation(selectedRequirements, options);
}

/**
 * Context shape from PayAI `x402-solana` `beforePayment` (config seat on
 * `createX402Client`). 2.1.0 passed `declaredResource` as a string; 3.0.0
 * passes the v2 resource object `{ url, description?, mimeType? }`. We flatten
 * `.url` so the same hook copy-paste runs on both. No hard dependency.
 */
export type X402DeclaredResource = string | { url?: string };

export type X402SolanaBeforePaymentContext = {
  requestUrl?: string;
  responseUrl?: string;
  declaredResource?: X402DeclaredResource;
  protocolVersion?: 1 | 2;
  signal?: AbortSignal;
};

/** Flatten 3.0.0 resource object or 2.1.0 string to a URL. */
export function flattenDeclaredResource(
  declared?: X402DeclaredResource,
): string | undefined {
  if (typeof declared === "string") return declared.length > 0 ? declared : undefined;
  if (declared && typeof declared.url === "string" && declared.url.length > 0) {
    return declared.url;
  }
  return undefined;
}

/**
 * Map PayAI stock-client requirements (+ optional context) into the shared
 * evaluator input. The scored resource is the buyer's requested route --
 * the context's requestUrl -- and nothing else (F2): the requirement's
 * own resource and the challenge-declared resource are the seller's
 * claims, kept for comparison only, and neither is an authorization
 * fallback on any seat. With no buyer route the mapped resource is
 * absent and the caller's unknown-subject policy governs.
 */
export function mapX402SolanaRequirements(
  requirements: X402SelectedRequirements & Record<string, unknown>,
  context?: X402SolanaBeforePaymentContext,
): X402SelectedRequirements {
  const fields = resolveRequirementFields(requirements);
  const payTo = fields.payTo;
  const amount = fields.amount;
  const resource =
    typeof context?.requestUrl === "string" && context.requestUrl.length > 0
      ? context.requestUrl
      : undefined;
  // Keep extra and the window on every return. Dropping extra let a caller
  // score the mapped object and never see extra.splits; dropping
  // maxTimeoutSeconds let a refused window read clean on the copy (0.30.0).
  // The window is carried as given, so a string or other malformed value
  // still refuses on the copy.
  const carried: Pick<X402SelectedRequirements, "extra" | "maxTimeoutSeconds"> = {};
  if (Object.prototype.hasOwnProperty.call(requirements, "extra")) {
    carried.extra = requirements.extra as X402SelectedRequirements["extra"];
  }
  if (Object.prototype.hasOwnProperty.call(requirements, "maxTimeoutSeconds")) {
    carried.maxTimeoutSeconds = requirements.maxTimeoutSeconds as number;
  }
  // A conflicted entry keeps its RAW fields. Collapsing them into one value
  // here used to launder the conflict: every check downstream saw a clean,
  // consistent entry while the client paid from the original.
  if (fields.conflict) {
    return {
      payTo: requirements.payTo as string | undefined,
      pay_to: requirements.pay_to as string | undefined,
      network: requirements.network as string | undefined,
      amount: requirements.amount as string | undefined,
      maxAmountRequired: requirements.maxAmountRequired as string | undefined,
      asset: requirements.asset as string | undefined,
      resource,
      scheme: requirements.scheme as string | undefined,
      ...carried,
    };
  }
  return {
    payTo,
    pay_to: payTo,
    network: requirements.network as string | undefined,
    amount,
    maxAmountRequired: amount,
    asset: requirements.asset as string | undefined,
    resource,
    scheme: requirements.scheme as string | undefined,
    ...carried,
  };
}

/**
 * Stock PayAI client seat: `createX402Client({ beforePayment })`.
 *
 * Returns a hook with the x402-solana@2.1.0 / @3.0.0 `beforePayment`
 * signature: `(requirements, context) => Promise<{ abort: true, reason } | void>`.
 * Runs AFTER requirement selection and BEFORE `signTransaction`.
 * 3.0.0 `declaredResource` objects are flattened to `.url`.
 *
 * Same security semantic as `installTwzrdX402ClientHook` /
 * `evaluateBeforePaymentCreation` — shared evaluator, refuse/wash/can_spend.
 * This factory does not read `TWZRD_AUTO_GATE` or `TWZRD_GATE_ENABLED`.
 * Those switches apply only to `installTwzrdAutoGate`. An approved warn
 * whose paying fetch is wired requests `/v1/intel/quick/` and does not
 * request `/v1/intel/trust/`.
 * A direct call that aborts a block card returns reason `twzrd_decision_block`.
 * That reason string is not `block` and is not `twzrd_fail_closed`.
 *
 * @example
 * ```ts
 * import { createX402Client } from "x402-solana/client";
 * import { createTwzrdBeforePaymentHook } from "twzrd-x402-gate";
 *
 * const client = createX402Client({
 *   wallet,
 *   network: "solana",
 *   beforePayment: createTwzrdBeforePaymentHook({ refuseWashFlagged: true }),
 * });
 * ```
 *
 * Alias via AutoGate: `installTwzrdAutoGate("x402-solana", opts)`.
 */
export function createTwzrdBeforePaymentHook(
  options?: InstallX402ClientHookOptions,
): (
  requirements: X402SelectedRequirements & Record<string, unknown>,
  context?: X402SolanaBeforePaymentContext,
) => Promise<BeforePaymentCreationResult> {
  // Fail fast on an invalid router-privacy option, as the PayKit hook does.
  assertRouterPrivacyOptions(options);
  // Resolve Payment Control signer once (fail fast) — same as install path.
  const pcSigner = resolvePaymentControlSigner(options?.paymentControl);

  return async (requirements, context) => {
    // Honor AbortSignal if the stock client forwarded one (cancel → no sign).
    if (context?.signal?.aborted) {
      return {
        abort: true,
        reason: "[twzrd] aborted_before_payment: signal already aborted",
      };
    }
    const mapped = mapX402SolanaRequirements(requirements, context);
    // Evaluate a copy whose resource is the buyer's route, or no
    // resource at all: the caller's original requirement must not
    // reintroduce its own (seller-claimed) resource when the mapped
    // route is absent (F2).
    const evalRequirements = { ...requirements };
    if (mapped.resource) evalRequirements.resource = mapped.resource;
    else delete evalRequirements.resource;
    return evaluateBeforePaymentCreation(evalRequirements, options, pcSigner);
  };
}
