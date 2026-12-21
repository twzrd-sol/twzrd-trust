import { AsyncLocalStorage } from "node:async_hooks";
import { preferHybridTlsGroups } from "./tls-groups.js";
import { twzrdSentinelRefusal } from "./binding-plane.js";
import { capUsdcToMicroUsd, effectiveRecommendedCapUsdc } from "./policy.js";
import { createHash, createPublicKey, randomUUID, verify as edVerify } from "node:crypto";
import { isTwzrdAutoGateDisabled } from "./auto-gate.js";
import { wrapFetchRecordFulfillment, type FulfillmentRecord } from "./fulfillment-record.js";
import { UNRECORDABLE_REQUIREMENT_REASON, createOutcomeLedgerX402Binding, type OutcomeLedgerX402Options } from "./outcome-ledger-x402.js";
import type { OutcomeLedger } from "./outcome-ledger.js";
import { toMicroUsd } from "./intent.js";
import { PAYMENT_DECISION_SCHEMA } from "./payment-decision.js";
import {
  approvedRequirementOf,
  offerTimeoutSeconds,
  paymentBindingRefusal,
  paymentHeadersOf,
  refuseRecoveredPayments,
  requestHeadersOf,
  signedHoldExpiryMs,
  type ApprovedRequirement,
} from "./payment-binding.js";
import { maxValidityWindowRefusal, isUsdcRequirement, resolveMaxValidityWindowSeconds, resolveRequirementFields } from "./payto.js";
import {
  createTwzrdPayKitBeforePaymentHook,
  type BeforePaymentCreationContext,
  type BeforePaymentCreationResult,
  type InstallX402ClientHookOptions,
  type X402ClientLike,
} from "./x402-client-hook.js";
import { base64ToUtf8Strict, decodeBase64Strict } from "./strict-base64.js";
import { DEFAULT_SPEND_LEDGER_FILE, sharedFileSpendLedger } from "./spend-ledger-file.js";

const HOUR_MS = 60 * 60 * 1000;
const guardedClients = new WeakSet<object>();

export type GuardedX402FetchOptions = {
  /** Configured x402 client with its payment schemes and wallet signer. */
  client: X402ClientLike;
  /** Raw HTTP transport. The returned fetch handles x402 402 challenges. */
  fetch?: typeof fetch;
  /** Maximum amount for one payment, in USDC (six decimal places). */
  maxPricePerCall?: number | string;
  /** Maximum spend in a rolling 60-minute window, in USDC. */
  hourlyBudgetCap?: number | string;
  /** Durable v2 settlement ledger; defaults to .twzrd/spend-v2.jsonl. */
  spendLedgerFile?: string;
  /** Shared ledger budget partition. Defaults to `default`. */
  budgetScope?: string;
  /** If provided, only these payTo values are allowed. An empty list denies all. */
  allowedRecipients?: readonly string[];
  /**
   * Longest a signed payment authorization may stay settleable, in seconds
   * (default 300). An offer of any scheme on any network that is not Solana
   * asking for more — or with a missing, zero, negative, NaN, infinite or
   * non-integer `maxTimeoutSeconds` — refuses with
   * `max_validity_window_refused` before signing. An `exact` EIP-3009 Gateway
   * batching offer keeps its own 8-day rule; Solana offers are not checked.
   * Also passed to the TWZRD evaluator unless `twzrd.maxValidityWindowSeconds`
   * is set.
   */
  maxValidityWindowSeconds?: number;
  /** Options passed to the existing TWZRD x402 pre-sign evaluator. */
  twzrd?: Omit<InstallX402ClientHookOptions, "x402Fetch"> & { disabled?: boolean };
  /** Injectable clock for deterministic host-side integrations. */
  now?: () => number;
  /**
   * A vault-spend transaction this process already holds. Checked before any
   * fetch or RPC socket. Absent on the ordinary 402 path. This gate is not
   * the exclusive signer: refusing the copy does not stop a direct submission
   * of bytes the Demand Desk already signed.
   */
  heldVaultSpend?: HeldVaultSpendCopy;
  /**
   * Opt-in local fulfillment record for each paid call: who was paid, the
   * settlement tx, who the seller says served, and readiness. Never sent
   * anywhere; never changes what is allowed or refused. Pass
   * `createFileFulfillmentLog(path).record` to keep a JSONL file.
   */
  onFulfillment?: (record: FulfillmentRecord) => void;
  /**
   * Opt-in outcome ledger (outcome-ledger.ts). One durable record per
   * attempt, keyed on the intent hash of the selected requirement + request.
   * The `signing` row is appended BEFORE the scheme signs; a paid retry that
   * throws or returns no PAYMENT-RESPONSE leaves the record `unknown`, and a
   * later call for the same intent aborts in the hook (`unresolved_attempt`)
   * until the record is reconciled. Pass a ledger, or options with a
   * validator for the paid response. With a ledger set, pay through the
   * returned fetch: calling client.createPaymentPayload() directly strands a
   * `signing` record nothing resolves. See docs/OUTCOME_CONTRACT.md.
   */
  outcomeLedger?: OutcomeLedger | OutcomeLedgerX402Options;
};

function parseLimit(value: number | string | undefined, label: string): bigint | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === "number" ? String(value) : value;
  try {
    return toMicroUsd(text);
  } catch {
    throw new TypeError(`[twzrd-x402-gate] ${label} must be a non-negative USDC decimal with at most 6 fractional digits`);
  }
}

function recipientMatches(payTo: string, allowed: readonly string[]): boolean {
  // EVM addresses are case-insensitive; Solana base58 addresses are not.
  const key = payTo.startsWith("0x") ? payTo.toLowerCase() : payTo;
  return allowed.some((candidate) =>
    (candidate.startsWith("0x") ? candidate.toLowerCase() : candidate) === key,
  );
}


function abort(reason: string): BeforePaymentCreationResult {
  return { abort: true, reason: `[twzrd-guarded-fetch] ${reason}` };
}

/** Deployed budget vault. The program is immutable and is not replaced here. */
export const VAULT_PROGRAM_ID = "4sJCaNbz7HUz58qsA6vtFefPq2RBaN9o4mZ1gXBZryGS";
/** Settlement mint. USDC, not a desk capability mint. */
export const SETTLEMENT_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const SPEND_DISCRIMINATOR = createHash("sha256").update("global:spend_with_policy").digest().subarray(0, 8);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export type HeldVaultSpendCopy = {
  /** Exact transaction bytes already in hand. This function does not fetch them. */
  serializedTransaction: string;
  /** Pinned Demand Desk Ed25519 public key, base58. */
  demandDeskPubkey: string;
  /** Short capability expiry, unix seconds. */
  expiresAtTs: number;
  nowTs: number;
  /** spend_with_policy instruction data the capability binds, hex. */
  boundInstructionHex: string;
  /**
   * Optional advisory `twzrd.payment_decision.v1`. Never sufficient to move USDC.
   */
  advisoryPaymentDecision?: unknown;
};

export type HeldVaultSpendVerdict = {
  refused: boolean;
  reason: string;
  /** This check does not open a socket. The count on a refusal is 0. */
  rpc_sockets_opened: 0;
};

function base58Decode(text: string): Buffer | null {
  if (text.length === 0) return null;
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros += 1;
  const bytes: number[] = [];
  for (let i = zeros; i < text.length; i += 1) {
    const value = B58.indexOf(text[i]!);
    if (value < 0) return null;
    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = Buffer.alloc(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[out.length - 1 - i] = bytes[i]!;
  return out;
}

function readShortvec(buf: Buffer, offset: number): { value: number; offset: number } | null {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 3; i += 1) {
    if (offset >= buf.length) return null;
    const byte = buf[offset]!;
    offset += 1;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset };
    shift += 7;
  }
  return null;
}

type ParsedSpend = {
  message: Buffer;
  signatures: Buffer[];
  accountKeys: Buffer[];
  requiredSignatures: number;
  instructionData: Buffer;
  mint: Buffer;
};

function parseVaultSpend(raw: Buffer): ParsedSpend | null {
  let offset = 0;
  const sigCount = readShortvec(raw, offset);
  if (!sigCount || sigCount.value < 1 || sigCount.value > 16) return null;
  offset = sigCount.offset;
  const signatures: Buffer[] = [];
  for (let i = 0; i < sigCount.value; i += 1) {
    if (offset + 64 > raw.length) return null;
    signatures.push(raw.subarray(offset, offset + 64));
    offset += 64;
  }
  const messageStart = offset;
  if (offset + 3 > raw.length) return null;
  const requiredSignatures = raw[offset]!;
  offset += 3;
  const keyCount = readShortvec(raw, offset);
  if (!keyCount || keyCount.value < 1 || keyCount.value > 64) return null;
  offset = keyCount.offset;
  const accountKeys: Buffer[] = [];
  for (let i = 0; i < keyCount.value; i += 1) {
    if (offset + 32 > raw.length) return null;
    accountKeys.push(raw.subarray(offset, offset + 32));
    offset += 32;
  }
  if (offset + 32 > raw.length) return null;
  offset += 32;
  const ixCount = readShortvec(raw, offset);
  if (!ixCount || ixCount.value !== 1) return null;
  offset = ixCount.offset;
  if (offset >= raw.length) return null;
  const programIndex = raw[offset]!;
  offset += 1;
  if (programIndex >= accountKeys.length) return null;
  const program = accountKeys[programIndex]!;
  const vault = base58Decode(VAULT_PROGRAM_ID);
  if (!vault || program.length !== vault.length || !program.equals(vault)) return null;
  const accounts = readShortvec(raw, offset);
  if (!accounts || accounts.value !== 7) return null;
  offset = accounts.offset;
  if (offset + 7 > raw.length) return null;
  const indexes = [...raw.subarray(offset, offset + 7)];
  offset += 7;
  if (indexes.some((index) => index >= accountKeys.length)) return null;
  const dataLen = readShortvec(raw, offset);
  if (!dataLen || dataLen.value !== 49) return null;
  offset = dataLen.offset;
  if (offset + 49 > raw.length) return null;
  const instructionData = raw.subarray(offset, offset + 49);
  if (!instructionData.subarray(0, 8).equals(SPEND_DISCRIMINATOR)) return null;
  const mint = accountKeys[indexes[3]!]!;
  const usdc = base58Decode(SETTLEMENT_USDC_MINT);
  if (!usdc || !mint.equals(usdc)) return null;
  return {
    message: raw.subarray(messageStart),
    signatures,
    accountKeys,
    requiredSignatures,
    instructionData,
    mint,
  };
}

function advisoryOnly(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as { schema?: unknown }).schema === PAYMENT_DECISION_SCHEMA,
  );
}

function deskSignature(parsed: ParsedSpend, desk: Buffer): Buffer | null {
  const index = parsed.accountKeys.findIndex((key) => key.equals(desk));
  if (index < 0 || index >= parsed.requiredSignatures || index >= parsed.signatures.length) return null;
  return parsed.signatures[index]!;
}

/**
 * Decide a vault spend from the transaction copy already held.
 * No DNS, no socket, no RPC. A refusal here is about this copy only.
 * `twzrd.payment_decision.v1` is not accepted as the spending credential.
 * This function does not submit the transaction and is not the exclusive signer.
 */
export function decideHeldVaultSpend(copy: HeldVaultSpendCopy): HeldVaultSpendVerdict {
  const refuse = (reason: string): HeldVaultSpendVerdict => ({
    refused: true,
    reason,
    rpc_sockets_opened: 0,
  });
  const raw = decodeBase64Strict(copy.serializedTransaction);
  if (!raw) return refuse("vault_spend_unreadable");
  const parsed = parseVaultSpend(raw);
  if (!parsed) return refuse("vault_spend_unreadable");
  const bound = copy.boundInstructionHex.trim().toLowerCase();
  if (parsed.instructionData.toString("hex") !== bound) return refuse("instruction_bytes_differ");
  const desk = base58Decode(copy.demandDeskPubkey);
  if (!desk || desk.length !== 32) return refuse("missing_demand_desk_signature");
  const signature = deskSignature(parsed, desk);
  const missing = !signature || signature.every((byte) => byte === 0);
  if (missing) {
    return refuse(
      advisoryOnly(copy.advisoryPaymentDecision)
        ? "advisory_payment_decision_does_not_move_usdc"
        : "missing_demand_desk_signature",
    );
  }
  let verified = false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, desk]),
      format: "der",
      type: "spki",
    });
    verified = edVerify(null, parsed.message, key, signature);
  } catch {
    verified = false;
  }
  if (!verified) return refuse("forged_demand_desk_signature");
  if (!Number.isSafeInteger(copy.expiresAtTs) || !Number.isSafeInteger(copy.nowTs) || copy.nowTs >= copy.expiresAtTs) {
    return refuse("authorization_expired");
  }
  return { refused: false, reason: "desk_signature_present", rpc_sockets_opened: 0 };
}

/**
 * Build a paying fetch around a configured x402 client. Local recipient and
 * spend controls run on the selected 402 requirement; the existing TWZRD
 * pre-sign evaluator then runs before the x402 client can create a signature.
 *
 * The rolling budget lives in memory for the lifetime of this returned fetch.
 * It is intentionally conservative: once all pre-sign checks pass, the amount
 * is recorded before the hook returns, so a subsequent signer error still
 * consumes budget.
 */
export function createGuardedX402Fetch(options: GuardedX402FetchOptions): typeof fetch {
  preferHybridTlsGroups();
  if (!options || !options.client || typeof options.client.onBeforePaymentCreation !== "function") {
    throw new TypeError("[twzrd-x402-gate] createGuardedX402Fetch requires a configured x402 client");
  }
  if (guardedClients.has(options.client as object)) {
    throw new Error("[twzrd-x402-gate] createGuardedX402Fetch is already installed on this client");
  }
  if ((options.twzrd as InstallX402ClientHookOptions | undefined)?.x402Fetch) {
    throw new TypeError(
      "[twzrd-x402-gate] configure a separate guarded x402 client for paid TWZRD Path A; " +
        "an external paying fetch cannot share this hourly ledger",
    );
  }

  const maxPerCall = parseLimit(options.maxPricePerCall, "maxPricePerCall");
  const hourlyCap = parseLimit(options.hourlyBudgetCap, "hourlyBudgetCap");
  const recipients = options.allowedRecipients;
  const transport = options.fetch ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? Date.now;
  const maxValidity = resolveMaxValidityWindowSeconds(options.maxValidityWindowSeconds);
  const outcome = options.outcomeLedger
    ? createOutcomeLedgerX402Binding(
        "begin" in options.outcomeLedger
          ? { ledger: options.outcomeLedger, now }
          : { now, ...options.outcomeLedger },
      )
    : undefined;
  const fulfilled = options.onFulfillment
    ? wrapFetchRecordFulfillment(transport, options.onFulfillment)
    : transport;
  // One store per call of the returned fetch: whether the pre-sign hook ran in
  // it, and the requirement the hook approved. The approval is for one payment;
  // the transport checks the payment header against it before the request is made.
  const calls = new AsyncLocalStorage<{ checked: boolean; approved?: ApprovedRequirement; signal?: AbortSignal; holdId?: string; maxTimeoutSeconds?: number; signed?: boolean; recommendedCapMicro?: bigint; url?: string }>();
  const spendLedger = sharedFileSpendLedger(options.spendLedgerFile ?? DEFAULT_SPEND_LEDGER_FILE);
  const bound: typeof fetch = async (input, init) => {
    const call = calls.getStore();
    // Every request of this call goes out under the caller's own AbortSignal.
    // @x402/fetch sends the paid leg as a clone of a clone of the caller's
    // Request, and on Node 24 a cloned Request stops following its source's
    // signal after a garbage collection: the caller's timeout is then ignored
    // and a paid request that never answers hangs until the transport gives up.
    if (call?.signal) init = { ...init, signal: call.signal };
    const payments = call?.checked ? paymentHeadersOf(requestHeadersOf(input, init)) : [];
    // A header on a call the hook never ran in is the caller's own; it is not ours to judge.
    if (call?.checked) {
      if (payments.length > 0) {
        if (!call.approved) throw new Error("[twzrd-guarded-fetch] payment_without_approval");
        for (const header of payments) {
          const differs = paymentBindingRefusal(call.approved!, header);
          if (differs !== undefined) throw new Error(`[twzrd-guarded-fetch] ${differs}`);
        }
      }
    }
    const holdId = call?.holdId;
    // A signed authorization is collectable until its validBefore, so its hold
    // counts until then, not only for the hour after it was reserved.
    if (holdId && payments.length > 0) {
      const signedAt = now();
      await spendLedger.markSignedAsync(holdId, signedHoldExpiryMs(payments, signedAt, call?.maxTimeoutSeconds, maxValidity));
      if (call) call.signed = true;
    }
    const response = await fulfilled(input, init);
    // The response may already be paid: a ledger write that fails here must not
    // cost the caller that response. An unresolved signed hold stays counted.
    try {
      if (holdId && payments.length > 0) {
        // v2 names the settlement header PAYMENT-RESPONSE, v1 X-PAYMENT-RESPONSE.
        const raw = response.headers.get("PAYMENT-RESPONSE") ?? response.headers.get("X-PAYMENT-RESPONSE");
        if (raw) {
          let receipt: Record<string, unknown> | undefined;
          try { receipt = JSON.parse(base64ToUtf8Strict(raw)) as Record<string, unknown>; } catch { /* preserve the response; unresolved signed hold recovers conservatively */ }
          const reference = receipt && (typeof receipt.transaction === "string" ? receipt.transaction : typeof receipt.reference === "string" ? receipt.reference : typeof receipt.settlement_ref === "string" ? receipt.settlement_ref : undefined);
          if (receipt?.success === true && reference) await spendLedger.commitAsync(holdId, reference);
        }
        // Nothing else resolves a signed hold. `success: false`, a failure status and a
        // missing header are the seller's word, and the seller can still settle what was
        // signed: the hold stays counted, so a seller that never delivers cannot take a
        // fresh signature on every retry.
      } else if (holdId && !call?.signed && !response.ok) await spendLedger.releaseAsync(holdId);
    } catch { /* see above */ }
    return response;
  };
  const fetchImpl = outcome ? outcome.wrapTransport(bound) : bound;
  const twzrdHook = createTwzrdPayKitBeforePaymentHook({
    ...options.twzrd,
    // The evaluator checks the validity window too. Without this a raised
    // top-level cap was still refused at the evaluator's default (300 s); an
    // explicit twzrd.maxValidityWindowSeconds still wins for the evaluator.
    maxValidityWindowSeconds: options.twzrd?.maxValidityWindowSeconds ?? maxValidity,
    onApproval(approval) {
      const supplied = options.twzrd?.onApproval;
      try { supplied?.(approval); } catch { /* observer */ }
      const cap = effectiveRecommendedCapUsdc(approval.card);
      const activeCall = calls.getStore();
      try { if (activeCall) activeCall.recommendedCapMicro = typeof cap === "number" && Number.isFinite(cap) && cap >= 0 ? capUsdcToMicroUsd(cap) : undefined; }
      catch { if (activeCall) activeCall.recommendedCapMicro = undefined; }
    },
  });

  // `.kill` / `.pause` are read here, not only inside the TWZRD evaluator:
  // switching the evaluator off (twzrd.disabled, TWZRD_AUTO_GATE=0,
  // TWZRD_GATE_ENABLED=false) must not switch the sentinels off with it.
  const sentinelAbort = (): BeforePaymentCreationResult => {
    const halted = twzrdSentinelRefusal(options.twzrd);
    return halted === undefined ? undefined : abort(halted);
  };

  const innerHook = async (
    context: BeforePaymentCreationContext,
  ): Promise<BeforePaymentCreationResult> => {
    const activeCallAtStart = calls.getStore();
    if (activeCallAtStart) activeCallAtStart.recommendedCapMicro = undefined;
    // On entry: a halted payment reserves no budget.
    const haltedOnEntry = sentinelAbort();
    if (haltedOnEntry) return haltedOnEntry;

    const selected = context.selectedRequirements ?? context.requirements ?? {};
    const fields = resolveRequirementFields(selected);
    if (fields.conflict) return abort(fields.conflict);
    const timeoutRefusal = maxValidityWindowRefusal(selected, maxValidity);
    if (timeoutRefusal) return abort(timeoutRefusal);

    const payTo = fields.payTo;
    if (recipients !== undefined) {
      if (!payTo) return abort("recipient_missing");
      if (!recipientMatches(payTo, recipients)) return abort("unauthorized_recipient");
    }

    const hasSpendRule = maxPerCall !== undefined || hourlyCap !== undefined;
    let amountMicro: bigint | undefined;
    if (hasSpendRule) {
      if (!isUsdcRequirement(selected as Record<string, unknown>)) {
        return abort("unsupported_or_non_usdc_asset");
      }
      if (fields.amount === undefined || !/^\d+$/.test(fields.amount)) {
        return abort("amount_missing_or_malformed");
      }
      try {
        amountMicro = BigInt(fields.amount);
      } catch {
        return abort("amount_missing_or_malformed");
      }
      if (maxPerCall !== undefined && amountMicro > maxPerCall) {
        return abort("price_cap_exceeded");
      }
    } else if (isUsdcRequirement(selected as Record<string, unknown>) && fields.amount !== undefined && /^\d+$/.test(fields.amount)) {
      amountMicro = BigInt(fields.amount);
    }

    const recordedAt = now();
    let durableHold: string | undefined;
    let hookPassed = false;
    try {
      // Reserve under the cross-process ledger lock before async preflight or
      // signing. The lock is released immediately; network work never holds it.
      if (amountMicro !== undefined && isUsdcRequirement(selected as Record<string, unknown>)) {
        const id = randomUUID();
        if (!await spendLedger.reserveAsync(`guarded:${options.budgetScope ?? "default"}`, amountMicro, id, hourlyCap, HOUR_MS, recordedAt)) return abort("hourly_budget_exceeded");
        durableHold = id;
        const activeCall = calls.getStore();
        if (activeCall) { activeCall.holdId = id; activeCall.maxTimeoutSeconds = offerTimeoutSeconds(selected); }
      }
      // Match installTwzrdAutoGate's switch semantics: disabling TWZRD's
      // reputation evaluation never disables these local hard spend controls.
      if (!isTwzrdAutoGateDisabled(options.twzrd)) {
        // This fetch owns the request, so it supplies the requested resource
        // itself: the requirement is evaluated against the URL actually
        // being fetched, whether or not the selected offer claims a
        // different one, and never against the 402 envelope's claim (F2).
        // Only the evaluation sees the stamp; the caller's context is untouched.
        const callUrl = calls.getStore()?.url;
        const selectedReq = context.selectedRequirements ?? context.requirements;
        const stripClaim = (r: Record<string, unknown> | undefined) => {
          if (!r) return r;
          const copy = { ...r };
          delete copy.resource;
          return copy;
        };
        let evalContext: BeforePaymentCreationContext = callUrl
          ? { ...context, selectedRequirements: { ...(selectedReq ?? {}), resource: callUrl } }
          : { ...context };
        if (!callUrl) {
          // No fetched URL on this call: the requirement's own resource
          // is the seller's claim, so the evaluation copy carries none
          // (F2) -- the unknown-subject policy governs.
          const strippedSel = stripClaim(selectedReq as Record<string, unknown> | undefined);
          if (strippedSel) evalContext = { ...evalContext, selectedRequirements: strippedSel as typeof selectedReq };
          const strippedReq = stripClaim(context.requirements as Record<string, unknown> | undefined);
          if (strippedReq) evalContext = { ...evalContext, requirements: strippedReq as typeof context.requirements };
        }
        const result = await twzrdHook(evalContext);
        if (result?.abort) return result;
      }

      const dynamicCap = calls.getStore()?.recommendedCapMicro;
      if (amountMicro !== undefined && dynamicCap !== undefined && amountMicro > dynamicCap) return abort("intel_recommended_cap_exceeded");

      // Last look, with the evaluator on or off. Nothing is awaited between
      // this read and the go-ahead the scheme signs on.
      const haltedAtGoAhead = sentinelAbort();
      if (haltedAtGoAhead) return haltedAtGoAhead;
      // The caller already gave up on this call (its signal fired while the
      // checks above were running): sign nothing and charge nothing for it.
      if (calls.getStore()?.signal?.aborted) return abort("request_aborted");

      hookPassed = true;
      return undefined;
    } finally {
      if (durableHold && !hookPassed) await spendLedger.releaseAsync(durableHold);
    }
  };

  // The outcome ledger brackets the checks: begin() before them, refuse() on
  // an abort, markSigning() (durable) when they pass and before the scheme
  // signs. An unresolved earlier attempt on the same intent aborts here.
  const ledgeredHook = async (
    context: BeforePaymentCreationContext,
  ): Promise<BeforePaymentCreationResult> => {
    if (!outcome) return innerHook(context);
    const opened = outcome.open(context);
    if (opened && "abort" in opened) return abort(opened.abort);
    let result: BeforePaymentCreationResult;
    try {
      result = await innerHook(context);
    } catch (err) {
      // The signer did not run: refused is accurate, and the intent is not left in `approved`.
      if (opened) outcome.close(opened.intentHash, { abort: true, reason: `hook_threw:${(err as Error)?.name ?? "Error"}` });
      throw err;
    }
    if (opened) return outcome.close(opened.intentHash, result);
    // The ledger could not write a row for this requirement. The checks above
    // refuse a malformed one with their own reason; if they passed it, the
    // signer would run for a payment nothing records. Refuse.
    return result?.abort ? result : abort(UNRECORDABLE_REQUIREMENT_REASON);
  };

  // Record what was approved, for the transport check. Each creation is
  // approved on its own: an earlier approval in the same call does not carry over.
  const guardedHook = async (
    context: BeforePaymentCreationContext,
  ): Promise<BeforePaymentCreationResult> => {
    const call = calls.getStore();
    if (call) {
      call.checked = true;
      call.approved = undefined;
    }
    const result = await ledgeredHook(context);
    if (call && !result?.abort) {
      call.approved = approvedRequirementOf(context.selectedRequirements ?? context.requirements);
    }
    return result;
  };

  // Register our composite hook once. It applies local limits first, then the
  // same official x402 pre-sign evaluator used by AutoGate 0.9.13.
  options.client.onBeforePaymentCreation(guardedHook);
  // A payment that fails to build stays failed. A scheme may otherwise answer
  // the failure with a payload for a different accepts[] entry, which none of
  // the checks above has seen.
  refuseRecoveredPayments(options.client, () => {
    const call = calls.getStore();
    if (call) call.approved = undefined;
  });
  guardedClients.add(options.client as object);

  let payingFetch: typeof fetch | undefined;
  let initializing: Promise<typeof fetch> | undefined;
  const getPayingFetch = (): Promise<typeof fetch> => {
    if (payingFetch) return Promise.resolve(payingFetch);
    if (!initializing) {
      initializing = import("@x402/fetch").then(
        ({ wrapFetchWithPayment }) => {
          payingFetch = wrapFetchWithPayment(fetchImpl, options.client as never);
          return payingFetch;
        },
        (cause: unknown) => {
          initializing = undefined;
          throw new Error(
            "[twzrd-x402-gate] createGuardedX402Fetch needs @x402/fetch, an optional peer dependency " +
              "npm does not install for you. Run: npm install @x402/fetch @x402/core and your scheme " +
              "package (@x402/svm for Solana, @x402/evm for Base).",
            { cause },
          );
        },
      );
    }
    return initializing;
  };

  return async (input, init) => {
    if (options.heldVaultSpend) {
      const verdict = decideHeldVaultSpend(options.heldVaultSpend);
      if (verdict.refused) {
        throw new Error(`[twzrd-guarded-fetch] ${verdict.reason}`);
      }
    }
    // The caller's signal: init wins over a Request's own, as in fetch itself.
    // As in fetch itself: init wins over a Request's own signal, an explicit
    // `signal: null` means no signal, and `undefined` falls back to the Request's.
    const signal =
      (init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined) ?? undefined;
    signal?.throwIfAborted();
    const paying = await getPayingFetch();
    const run = async () => {
      try {
        return await paying(input, init);
      } catch (error) {
        const activeCall = calls.getStore();
        // An unsigned hold paid nothing. A failed release leaves it to orphan resolution (released once this process exits); the caller still gets the payment error.
        if (activeCall?.holdId && !activeCall.signed) {
          try { await spendLedger.releaseAsync(activeCall.holdId); } catch { /* see above */ }
        }
        throw explainCoreSpendControls(error);
      }
    };
    // With a ledger, the caller's own {url, method, body} is bound to this call so the
    // pre-sign hook and the paid leg record the request actually being paid for.
    const settled = calls.run({ checked: false, signal, url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url }, () =>
      outcome ? outcome.bindCall(input, init, run) : run(),
    );
    if (!signal) return settled;
    // Reject with the signal's own reason the moment it fires, whatever the
    // layers underneath do with it. The transport is cancelled by the same
    // signal (see `bound`); this is the caller-facing guarantee. A payment the
    // signer already produced stays counted against the budget.
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    // The call may settle after the abort won the race; that late rejection is
    // already reported to the caller as the abort.
    settled.catch(() => {});
    try {
      return await Promise.race([settled, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };
}

const CORE_SPEND_CONTROLS_HINT =
  "[twzrd-x402-gate] @x402/core refused this payment with its own default spend controls " +
  "(recognized assets only, $1 per payment) before the TWZRD checks ran. To let " +
  "maxPricePerCall / hourlyBudgetCap / allowedRecipients govern instead, disable or widen core's " +
  "controls on the client you pass in: client.setSpendControls(false), or build it with " +
  "x402Client.fromConfig({ ..., spendControls: { maxAmountPerPayment: ..., allowedAssets: [...] } }). " +
  "Note: new x402Client({ spendControls: false }) does NOT disable them.";

/** Rewrap @x402/core's spend-control refusal so the caller learns how to fix it. */
export function explainCoreSpendControls(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!/spendControls/.test(message)) return error;
  return new Error(`${CORE_SPEND_CONTROLS_HINT} Original: ${message}`, { cause: error });
}
