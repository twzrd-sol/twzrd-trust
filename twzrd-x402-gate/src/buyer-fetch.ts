import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { resolveConfig } from "./config.js";
import { sharedFileDecisionLedger, type DecisionLedgerRow } from "./decision-ledger-file.js";
import { wrapFetchRecordFulfillment, type FulfillmentRecord } from "./fulfillment-record.js";
import { fromMicroUsd, toMicroUsd } from "./intent.js";
import { intelCodes, printable, reasonDetail, refusalMessage, refusalSetting, sellerLabel } from "./buyer-refusal.js";
import { createIntelFetchCache } from "./intel-fetch-cache.js";
import {
  approvedRequirementOf,
  paymentBindingRefusal,
  paymentHeadersOf,
  offerTimeoutSeconds,
  refuseRecoveredPayments,
  signedHoldExpiryMs,
  type ApprovedRequirement,
} from "./payment-binding.js";
import { maxValidityWindowRefusal, isUsdcRequirement, resolveMaxValidityWindowSeconds, resolveRequirementFields } from "./payto.js";
import { capUsdcToMicroUsd, effectiveRecommendedCapUsdc, twzrdApprovePayment, twzrdSentinelRefusal } from "./policy.js";
import type { SpendLedger } from "./policy-runtime.js";
import { DEFAULT_SPEND_LEDGER_FILE, sharedFileSpendLedger } from "./spend-ledger-file.js";
import type { X402ClientLike } from "./x402-client-hook.js";
import { base64ToUtf8Strict } from "./strict-base64.js";
import type { RouterPrivacyMode } from "./types.js";
import { preferHybridTlsGroups } from "./tls-groups.js";

type ExpectedAmountInput = { resource: string; payTo: string; network?: string; signal?: AbortSignal };

export type BuyerFetchOptions = {
  /** Dedicated official x402 client with schemes/signers already registered. */
  client: X402ClientLike;
  /** Required per-payment USDC ceiling, as an exact decimal string. */
  maxPricePerCall: string;
  /**
   * Optional exact USDC amount the caller expects to pay, as a decimal string
   * with up to 6 places, or a function returning it per payment. Any other
   * amount on the offer the client selected, lower or higher, refuses with
   * `expected_amount_mismatch` before signing, even under `maxPricePerCall`.
   * The cap bounds spend; this binds the challenge to the caller's quote.
   * A function sees no challenged amount. `resource` is the normalized request
   * URL (as `new Request(url).url`), `payTo` is spelled as the challenge spells
   * it, and `signal` is the request's. When the function returns no decimal
   * string or throws, the payment refuses with `expected_amount_unavailable`;
   * an abort while it is pending refuses with `request_aborted`.
   */
  expectedAmount?: string | ((payment: ExpectedAmountInput) => string | undefined | Promise<string | undefined>);
  /** Required payTo allowlist. Empty means refuse every payment. */
  allowedRecipients: readonly string[];
  /** Optional cumulative USDC ceiling over the preceding hour. */
  hourlyBudgetCap?: string;
  /**
   * Longest a signed payment authorization may stay settleable, in seconds
   * (default 300). An offer of any scheme on any network that is not Solana
   * asking for more — or with a missing, zero, negative, NaN, infinite or
   * non-integer `maxTimeoutSeconds` — refuses with
   * `max_validity_window_refused` before signing. An `exact` EIP-3009 Gateway
   * batching offer keeps its own 8-day rule; Solana offers are not checked.
   */
  maxValidityWindowSeconds?: number;
  /** Defaults to .twzrd/decisions.jsonl. One process must own each file. */
  decisionFile?: string;
  /**
   * Defaults to .twzrd/spend-v2.jsonl. Processes may share one file: holds are
   * written under a cross-process lock, so the hourly cap holds across them.
   */
  spendLedgerFile?: string;
  /** Optional buyer wallet sent to Intel preflight as-is (base58 or EVM 0x; Intel scores only a base58 wallet's history). */
  buyerWallet?: string;
  /** Proceed on a bounded Intel warn. Defaults to true; "block" always refuses. */
  allowWarn?: boolean;
  /**
   * First-buyer opt-in: pay a seller Intel has never evaluated. Both
   * `refuseUnevaluated` and `refuseWashUnknown` must be the literal `false`,
   * together, and `hourlyBudgetCap` must be set, or construction throws. No
   * environment variable turns either off. With the opt-in, a never-evaluated
   * seller signs only at or under its card's `recommended_cap_usdc` and the
   * local caps; `wash_flagged: true`, a `block` decision, a card with no
   * finite cap, and a preflight or merchant-card outage still refuse. An
   * evaluated seller is unaffected: without a full wash answer it still
   * refuses with `twzrd_wash_unknown`.
   */
  refuseUnevaluated?: boolean;
  /** See `refuseUnevaluated`: the two are set to `false` together or not at all. */
  refuseWashUnknown?: boolean;
  /** Shared budget scope within the spend ledger. Default: default. */
  budgetScope?: string;
  /** Raw HTTP transport, never an already-paying fetch. */
  fetch?: typeof fetch;
  /** Free intelligence transport; defaults to the raw transport. */
  preflightFetch?: typeof fetch;
  intelBase?: string;
  /** Timeout for each free intelligence call. Default: 2000ms. */
  intelTimeoutMs?: number;
  /**
   * How long a merchant card that intel answered (2xx, a JSON object) is reused
   * for the same seller, in ms, counted from when it was requested on both the
   * monotonic and the wall clock. Default 0: no card is kept and every payment
   * reads it, as 0.30.0 did. At most 300000. A kept card can delay a wash flag
   * that appears on it by up to this long. At most 256 cards are kept per
   * instance, oldest dropped first. Preflight answers are never kept, so every
   * payment gets its own intel decision.
   * An identical intel request still in flight, sent less than intelTimeoutMs
   * earlier, is always shared, whatever this is set to (0.30.1).
   */
  merchantCardCacheMs?: number;
  /**
   * Opt-in run attribution on the free preflight, as on the other seats:
   * `X-TWZRD-Integration`, `X-TWZRD-Run-Id`, and `X-Twzrd-Caller` set to
   * `<integration>@<gate version>`. Each value is 1-128 printable ASCII
   * characters with no leading or trailing space, or construction throws.
   * Omitted, nothing is added and no `TWZRD_ATTRIBUTION_*` variable is read
   * (0.30.1).
   */
  attribution?: { integration: string; runId: string };
  /**
   * Opt-in identifying tags on the free preflight (`X-TWZRD-Client` /
   * `X-Twzrd-Caller: twzrd-x402-gate/<version>`). Default false. This seat
   * does not read `TWZRD_IDENTIFYING_HEADERS`.
   */
  identifyingHeaders?: boolean;
  /**
   * Router preflight subject minimization, as on `TwzrdGateConfig.routerPrivacy`:
   * "template", "origin" or "off" (boolean true reads as "origin", false as
   * "off"). Default: the full resource URL.
   */
  routerPrivacy?: boolean | RouterPrivacyMode;
  /** Seller-declared route templates per origin; see `TwzrdGateConfig.routeTemplates`. */
  routeTemplates?: Record<string, string[]>;
  /**
   * Opt-in local fulfillment record for each paid call, as on
   * `createGuardedX402Fetch`. Never sent anywhere; never changes a decision.
   */
  onFulfillment?: (record: FulfillmentRecord) => void;
};

export type BuyerFetchBlockedErrorOptions = ErrorOptions & {
  /** The selected offer's payTo, when the refusal came after it was read. */
  seller?: string;
  /** More from the check that refused, e.g. the intel status behind an outage. */
  detail?: string;
  /** Intel's own reason codes from the readiness card, comma-separated. */
  intel?: string;
};

/**
 * `reason` is the exact refusal code, as written to the decision row. The
 * message is `[twzrd-buyer-fetch] <reason>; seller: <payTo>; setting: <option>`,
 * then `; intel: <codes>` and `; detail: <text>` when there are any (0.30.1).
 * `setting` names the createBuyerFetch option that governs the refusal, or
 * reads "none (...)" when no option changes it.
 */
export class BuyerFetchBlockedError extends Error {
  override name = "BuyerFetchBlockedError";
  /** The seller's payTo as one printable line, when the refusal came after it was read. */
  readonly seller?: string;
  /** The createBuyerFetch option that governs this refusal, or "none (...)". */
  readonly setting: string;
  constructor(public readonly reason: string, options?: BuyerFetchBlockedErrorOptions) {
    const seller = sellerLabel(options?.seller);
    const setting = refusalSetting(reason);
    super(
      refusalMessage(reason, setting, { seller, detail: printable(options?.detail, 200, ","), intel: options?.intel }),
      options !== undefined && "cause" in options ? { cause: options.cause } : undefined,
    );
    this.seller = seller;
    this.setting = setting;
  }
}

type Attempt = {
  resource: string;
  signal?: AbortSignal;
  challengeSeen: boolean;
  recorded: boolean;
  blocked?: BuyerFetchBlockedError;
  /**
   * The requirement the pre-sign checks approved for this attempt. A payment
   * header may leave only while this is set, and only if it names this
   * requirement: the approval is for one payment, not for the attempt.
   */
  approved?: ApprovedRequirement;
  /** decision_id of the durable allow/warn row that permitted signing. */
  decisionId?: string;
  reservationId?: string;
  /**
   * The selected offer's maxTimeoutSeconds: with the clock read at signing, the
   * expiry given to a signed hold whose payment names no validBefore.
   */
  maxTimeoutSeconds?: number;
  /** The reservation was marked signed: from here only a settlement resolves it. */
  signed?: boolean;
  input: { resource: string; pay_to?: string; network?: string; amount_micro?: string };
};

const clients = new WeakSet<object>();
const pending = new WeakMap<SpendLedger, Map<string, bigint>>();
const HOUR_MS = 3_600_000;

function limit(value: string, name: string): bigint {
  if (typeof value !== "string") throw new TypeError(`${name} must be a USDC decimal string`);
  return toMicroUsd(value);
}

/** The caller's quote in micro-USDC. Throws when it cannot be read or the request aborts first. */
async function expectedMicro(
  expected: bigint | Exclude<BuyerFetchOptions["expectedAmount"], string | undefined>,
  payment: ExpectedAmountInput,
): Promise<bigint> {
  if (typeof expected === "bigint") return expected;
  const signal = payment.signal;
  let onAbort = () => {};
  let value: unknown;
  try {
    // A quote lookup that never settles must not outlive the caller's abort.
    value = await new Promise((resolve, reject) => {
      onAbort = () => reject(signal?.reason);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(() => expected(payment)).then(resolve, reject);
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (typeof value !== "string") throw new TypeError(`expectedAmount returned ${typeof value}, not a USDC decimal string`);
  return toMicroUsd(value);
}

/** `success` and `transaction` from a base64-JSON PAYMENT-RESPONSE; null when absent or unreadable. */
function paymentResponseOf(response: Response): { success: boolean; transaction?: unknown; reference?: unknown; network?: unknown } | null {
  const header = response.headers.get("PAYMENT-RESPONSE") || response.headers.get("X-PAYMENT-RESPONSE");
  if (!header) return null;
  try {
    const value: unknown = JSON.parse(base64ToUtf8Strict(header));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const settle = value as Record<string, unknown>;
    if (typeof settle.success !== "boolean") return null;
    return { success: settle.success, transaction: settle.transaction, reference: settle.reference, network: settle.network };
  } catch { return null; }
}

/** True when the caller opted in to paying never-evaluated sellers. Throws on a partial or uncapped opt-in. */
function firstBuyerOptIn(options: BuyerFetchOptions, hourly: bigint | undefined): boolean {
  const off = (["refuseUnevaluated", "refuseWashUnknown"] as const).map(name => {
    const value: unknown = options[name];
    if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
    return value === false;
  });
  if (off[0] !== off[1]) {
    throw new TypeError("refuseUnevaluated: false and refuseWashUnknown: false must be set together");
  }
  if (off[0] && hourly === undefined) {
    throw new TypeError("refuseUnevaluated: false requires hourlyBudgetCap");
  }
  return off[0];
}

const MAX_CARD_CACHE_MS = 300_000;

function merchantCardCacheMs(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_CARD_CACHE_MS) {
    throw new TypeError(`merchantCardCacheMs must be an integer from 0 to ${MAX_CARD_CACHE_MS}`);
  }
  return value;
}

const ATTRIBUTION_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/;

/** The caller's attribution, checked and copied, or undefined when omitted. */
function attributionOf(value: unknown): { integration: string; runId: string } | undefined {
  if (value === undefined) return undefined;
  const fields = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  const out: Record<"integration" | "runId", string> = { integration: "", runId: "" };
  for (const name of ["integration", "runId"] as const) {
    const field = fields[name];
    if (typeof field !== "string" || !ATTRIBUTION_VALUE.test(field)) {
      throw new TypeError(`attribution.${name} must be 1-128 printable ASCII characters with no leading or trailing space`);
    }
    out[name] = field;
  }
  return out;
}

function recipientKey(value: string): string {
  return value.startsWith("0x") ? value.toLowerCase() : value;
}

/**
 * The buyer front door: exact local limits, mandatory fail-closed free
 * preflight, and local decision/spend records around the real paying fetch.
 * No paid scores, delivery capture or decision-reporting request is made.
 * Spend is committed before signing and conservatively retained on failure;
 * it records authorized attempts, not confirmed onchain settlement.
 * When the paid response carries a PAYMENT-RESPONSE with a boolean success,
 * an `x402_settlement` row with the facilitator-reported status and tx is
 * appended, linked by decision_id; a missing header leaves no such row.
 */
export function createBuyerFetch(options: BuyerFetchOptions): typeof fetch {
  preferHybridTlsGroups();
  if (!options?.client || typeof options.client.onBeforePaymentCreation !== "function") {
    throw new TypeError("createBuyerFetch requires a configured x402 client");
  }
  if (clients.has(options.client as object)) throw new TypeError("createBuyerFetch already installed on this client");
  const client = options.client;
  const max = limit(options.maxPricePerCall, "maxPricePerCall");
  const expected = typeof options.expectedAmount === "function" || options.expectedAmount === undefined
    ? options.expectedAmount : limit(options.expectedAmount, "expectedAmount");
  if (typeof expected === "bigint" && expected > max) {
    throw new TypeError("expectedAmount must not exceed maxPricePerCall");
  }
  const hourly = options.hourlyBudgetCap === undefined ? undefined : limit(options.hourlyBudgetCap, "hourlyBudgetCap");
  const maxValidity = resolveMaxValidityWindowSeconds(options.maxValidityWindowSeconds);
  if (!Array.isArray(options.allowedRecipients) || options.allowedRecipients.some(v => typeof v !== "string" || !v.trim())) {
    throw new TypeError("allowedRecipients must be an explicit array of recipient addresses");
  }
  const firstBuyer = firstBuyerOptIn(options, hourly);
  const cardCacheMs = merchantCardCacheMs(options.merchantCardCacheMs);
  const attribution = attributionOf(options.attribution);
  const recipients = new Set(options.allowedRecipients.map(recipientKey));
  const decisionPath = resolve(options.decisionFile ?? ".twzrd/decisions.jsonl");
  const spendPath = resolve(options.spendLedgerFile ?? DEFAULT_SPEND_LEDGER_FILE);
  if (decisionPath === spendPath) throw new TypeError("decisionFile and spendLedgerFile must be different files");
  const ledger = sharedFileSpendLedger(spendPath);
  const decisions = sharedFileDecisionLedger(decisionPath, { flushBeforeExit: false });
  const scope = `buyer-fetch:${options.budgetScope ?? "default"}`;
  let reservations = pending.get(ledger);
  if (!reservations) pending.set(ledger, (reservations = new Map()));
  const inFlight = reservations;
  const attempts = new AsyncLocalStorage<Attempt>();
  const base = options.fetch ?? globalThis.fetch.bind(globalThis);
  const raw = options.onFulfillment ? wrapFetchRecordFulfillment(base, options.onFulfillment) : base;
  // These guarantees are explicit, independent of legacy TWZRD_* bypasses.
  const cfg = resolveConfig({
    intelBase: options.intelBase ?? "https://intel.twzrd.xyz",
    intelTimeoutMs: options.intelTimeoutMs ?? 2000,
    fetch: options.preflightFetch ?? base,
    failOpen: false,
    blockDecisions: ["block"],
    preflightMinScore: 40,
    gateOnCanSpend: false,
    refuseUnevaluated: true,
    refuseUncappedWarn: true,
    refuseWashFlagged: true,
    refuseWashUnknown: true,
    unsupportedNetworkMode: "strict",
    identifyingHeaders: options.identifyingHeaders === true,
    routerPrivacy: options.routerPrivacy,
    routeTemplates: options.routeTemplates,
  });
  cfg.washMaxUsdc = null;
  // Opt-in only: no TWZRD_ATTRIBUTION_* variable reaches this seat.
  cfg.attribution = attribution;
  // Shares identical in-flight intel requests and, when merchantCardCacheMs is
  // set, keeps merchant cards briefly.
  // It decides nothing: an outage still refuses below.
  cfg.fetch = createIntelFetchCache(cfg.fetch,
    { intelBase: cfg.intelBase, cardTtlMs: cardCacheMs, maxJoinMs: cfg.intelTimeoutMs });
  // First-buyer opt-in: the relaxed config is used only after the strict one
  // refused the seller as never evaluated, so an evaluated seller without a
  // wash answer stays refused.
  const firstBuyerCfg = firstBuyer ? { ...cfg, refuseUnevaluated: false, refuseWashUnknown: false } : undefined;

  async function record(attempt: Attempt, outcome: DecisionLedgerRow["outcome"], reason: string): Promise<void> {
    try {
      const row = decisions.record({
        outcome, reason_codes: [reason], policy_version: "buyer-fetch.v2",
        input: attempt.input, signer_invocations: 0,
      });
      if (outcome === "allow" || outcome === "warn") attempt.decisionId = row.decision_id;
      // A local record must be durable before this wrapper permits signing.
      await decisions.flush();
      attempt.recorded = true;
    } catch (cause) {
      attempt.blocked = new BuyerFetchBlockedError("decision_log_unavailable", { cause, seller: attempt.input.pay_to });
      throw attempt.blocked;
    }
  }
  async function refuse(attempt: Attempt, reason: string, cause?: unknown,
    text?: { detail?: string; intel?: string }): Promise<never> {
    if (attempt.reservationId) {
      try { await ledger.releaseAsync(attempt.reservationId); } catch { /* fail closed below on decision write */ }
      attempt.reservationId = undefined;
    }
    await record(attempt, "block", reason);
    attempt.blocked = new BuyerFetchBlockedError(reason, {
      seller: attempt.input.pay_to, ...text, ...(cause === undefined ? {} : { cause }) });
    throw attempt.blocked;
  }

  client.onBeforePaymentCreation(async context => {
    const attempt = attempts.getStore();
    if (!attempt) {
      throw new BuyerFetchBlockedError("use_buyer_fetch_for_payment", {
        seller: resolveRequirementFields(context.selectedRequirements ?? context.requirements ?? {}).payTo });
    }
    // Each creation is approved on its own; an earlier approval does not carry over.
    attempt.approved = undefined;
    const selected = context.selectedRequirements ?? context.requirements ?? {};
    const fields = resolveRequirementFields(selected);
    attempt.input = { resource: attempt.resource, pay_to: fields.payTo,
      network: selected.network, amount_micro: fields.amount };
    if (fields.conflict) return refuse(attempt, fields.conflict);
    const timeoutRefusal = maxValidityWindowRefusal(selected, maxValidity);
    if (timeoutRefusal) return refuse(attempt, timeoutRefusal);
    if (!fields.payTo) return refuse(attempt, "recipient_missing");
    if (!recipients.has(recipientKey(fields.payTo))) return refuse(attempt, "unauthorized_recipient");
    if (!isUsdcRequirement(selected)) return refuse(attempt, "unsupported_or_non_usdc_asset");
    if (fields.amount === undefined || !/^\d+$/.test(fields.amount)) return refuse(attempt, "amount_missing_or_malformed");
    const micro = BigInt(fields.amount);
    if (micro > max) {
      return refuse(attempt, "price_cap_exceeded", undefined,
        { detail: `price ${fromMicroUsd(micro)} over maxPricePerCall ${fromMicroUsd(max)}` });
    }
    if (micro > BigInt(Number.MAX_SAFE_INTEGER)) return refuse(attempt, "amount_out_of_range");
    if (expected !== undefined) {
      let want: bigint;
      try {
        want = await expectedMicro(expected, { resource: attempt.resource, payTo: fields.payTo,
          network: selected.network, signal: attempt.signal });
      } catch (cause) {
        if (attempt.signal?.aborted) return refuse(attempt, "request_aborted");
        return refuse(attempt, "expected_amount_unavailable", cause);
      }
      if (micro !== want) {
        return refuse(attempt, "expected_amount_mismatch", undefined,
          { detail: `offer ${fromMicroUsd(micro)}, expected ${fromMicroUsd(want)}` });
      }
    }
    const now = Date.now();
    const holdId = randomUUID();
    try {
      if (!await ledger.reserveAsync(scope, micro, holdId, hourly, HOUR_MS, now)) {
        return refuse(attempt, "hourly_budget_exceeded", undefined, hourly === undefined ? undefined
          : { detail: `price ${fromMicroUsd(micro)} does not fit hourlyBudgetCap ${fromMicroUsd(hourly)}` });
      }
    } catch (cause) { return refuse(attempt, "spend_ledger_unavailable", cause); }
    attempt.reservationId = holdId;
    attempt.maxTimeoutSeconds = offerTimeoutSeconds(selected);
    inFlight.set(scope, (inFlight.get(scope) ?? 0n) + micro);
    try {
      const request = {
        resourceUrl: attempt.resource, payTo: fields.payTo, chain: selected.network,
        asset: selected.asset, priceUsdc: Number(micro) / 1_000_000,
        buyerWallet: options.buyerWallet,
        agentIntent: "buyer_fetch",
      };
      let approval = await twzrdApprovePayment(request, cfg);
      if (!approval.approved && firstBuyerCfg && approval.reason.startsWith("twzrd_unevaluated_subject_")) {
        approval = await twzrdApprovePayment(request, firstBuyerCfg);
        // The second read must still be the never-evaluated seller the first one refused.
        if (approval.approved && approval.unevaluated !== true) {
          return refuse(attempt, "twzrd_wash_unknown", undefined,
            { detail: "intel evaluated the seller between the strict read and the first-buyer read" });
        }
      }
      const intel = intelCodes(approval.card);
      if (!approval.approved) {
        const code = approval.reason.split(/[ (]/)[0];
        return refuse(attempt, code, undefined, { detail: reasonDetail(approval.reason, code), intel });
      }
      const capUsdc = effectiveRecommendedCapUsdc(approval.card);
      if (typeof capUsdc === "number" && Number.isFinite(capUsdc) && capUsdc >= 0) {
        let capMicro: bigint;
        try { capMicro = capUsdcToMicroUsd(capUsdc); }
        catch { return refuse(attempt, "intel_recommended_cap_exceeded", undefined, { detail: `intel cap ${capUsdc} unreadable`, intel }); }
        if (micro > (capMicro < max ? capMicro : max)) {
          return refuse(attempt, "intel_recommended_cap_exceeded", undefined,
            { detail: `price ${fromMicroUsd(micro)} over intel cap ${fromMicroUsd(capMicro)}`, intel });
        }
      }
      if (approval.card.decision === "block") return refuse(attempt, "intel_decision_block", undefined, { intel });
      if (approval.card.decision === "warn" && options.allowWarn === false) {
        return refuse(attempt, "intel_warn_not_allowed", undefined, { intel });
      }
      if (approval.card.decision !== "allow" && approval.card.decision !== "warn") {
        return refuse(attempt, "invalid_preflight_decision", undefined, { intel });
      }
      if (attempt.signal?.aborted) return refuse(attempt, "request_aborted");
      await record(attempt, approval.verdict === "warn" ? "warn" : "allow", approval.reason);
      // Check abort again after the async disk write, immediately before commit/sign.
      if (attempt.signal?.aborted) return refuse(attempt, "request_aborted");
      // Same for the sentinels: the approval read them before that write was awaited.
      const halted = twzrdSentinelRefusal(cfg);
      if (halted !== undefined) {
        const code = halted.split(/[ (]/)[0];
        return refuse(attempt, code, undefined, { detail: reasonDetail(halted, code) });
      }
      attempt.approved = approvedRequirementOf(selected);
    } finally {
      const left = (inFlight.get(scope) ?? 0n) - micro;
      if (left > 0n) inFlight.set(scope, left); else inFlight.delete(scope);
    }
  });
  // A payment that fails to build stays failed. A scheme may otherwise answer the failure with a
  // payload for a different accepts[] entry, which none of the checks above has seen.
  refuseRecoveredPayments(client, () => {
    const attempt = attempts.getStore();
    if (attempt) attempt.approved = undefined;
  });
  clients.add(client as object);

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const current = attempts.getStore();
    const payments = paymentHeadersOf(request.headers);
    if (current && payments.length > 0) {
      if (!current.approved) return refuse(current, "payment_without_approval");
      // The payload about to leave must be the payment that was approved, not merely one made
      // during an approved attempt.
      for (const header of payments) {
        const differs = paymentBindingRefusal(current.approved, header);
        if (differs !== undefined) return refuse(current, differs);
      }
      if (current.reservationId) {
        // A signed authorization is collectable until its validBefore, so its hold
        // counts until then, not only for the hour after it was reserved.
        const signedAt = Date.now();
        try { await ledger.markSignedAsync(current.reservationId, signedHoldExpiryMs(payments, signedAt, current.maxTimeoutSeconds, maxValidity)); }
        catch (cause) { return refuse(current, "spend_ledger_unavailable", cause); }
        current.signed = true;
      }
    }
    const response = await raw(request, { redirect: "error" });
    if (current?.reservationId) {
      const settle = paymentResponseOf(response);
      const ref = typeof settle?.transaction === "string" ? settle.transaction
        : typeof settle?.reference === "string" ? settle.reference : undefined;
      try {
        if (settle?.success === true && ref) {
          await ledger.commitAsync(current.reservationId, ref);
          current.reservationId = undefined;
        } else if (!current.signed && (settle?.success === false ||
          (!response.ok && !response.headers.has("PAYMENT-RESPONSE") && !response.headers.has("X-PAYMENT-RESPONSE")))) {
          await ledger.releaseAsync(current.reservationId);
          current.reservationId = undefined;
        }
        // A signed hold stays held and counted on anything but a settlement: `success: false`,
        // a failure status and a missing header are the seller's word, and the seller can
        // still settle what was signed.
      } catch { /* preserve the already-paid response; the unresolved hold is conservative */ }
    }
    if (current?.approved && current.decisionId &&
      (request.headers.has("payment-signature") || request.headers.has("x-payment"))) {
      const settle = paymentResponseOf(response);
      if (settle) {
        // Evidence only, never awaited: the response is already paid, so a slow or hung disk must
        // not hold it. The row is queued; the ledger's scheduled flush writes it, and a write error
        // surfaces on the next awaited flush (the next pre-sign decision fails closed) or on an
        // explicit sharedFileDecisionLedger(decisionFile).flush() at shutdown.
        try {
          decisions.recordX402Settlement({ decision_id: current.decisionId, http_status: response.status,
            network: settle.network, success: settle.success, transaction: settle.transaction });
        } catch { /* the decision row already stands; settlement stays unrecorded */ }
      }
    }
    if (response.status === 402) {
      const attempt = attempts.getStore();
      if (attempt) attempt.challengeSeen = true;
    }
    return response;
  };
  let paying: Promise<typeof fetch> | undefined;
  return async (input, init) => {
    const request = new Request(input, init);
    const attempt: Attempt = { resource: request.url, signal: request.signal,
      challengeSeen: false, recorded: false, input: { resource: request.url } };
    return attempts.run(attempt, async () => {
      if (request.headers.has("payment-signature") || request.headers.has("x-payment")) {
        return refuse(attempt, "presigned_payment_not_allowed");
      }
      paying ??= import("@x402/fetch").then(({ wrapFetchWithPayment }) =>
        wrapFetchWithPayment(transport, client as never));
      try { return await (await paying)(request); }
      catch (error) {
        // @x402/fetch rewraps hook exceptions without their original class.
        if (attempt.blocked) throw attempt.blocked;
        if (error instanceof BuyerFetchBlockedError || attempt.recorded) throw error;
        // Core can refuse before calling our hook. Keep that refusal visible too.
        const reason = /spendControls/.test(String(error)) ? "core_spend_controls"
          : attempt.challengeSeen ? "payment_client_refused" : "request_failed";
        await record(attempt, attempt.challengeSeen ? "block" : "error", reason);
        throw new BuyerFetchBlockedError(reason, { cause: error, seller: attempt.input.pay_to });
      }
    });
  };
}
