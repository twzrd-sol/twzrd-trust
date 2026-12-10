import { createHash } from "node:crypto";
import { twzrdSentinelRefusal, type SentinelPathOptions } from "./binding-plane.js";
import { verifyDemandDeskAuthorization, type DemandDeskAuthorizationExpectation } from "./demand-desk-authorization.js";
import type { AttemptState, OutcomeLedger } from "./outcome-ledger.js";

export type DemandDeskWalletContext = { authorization: unknown; messageHash: string };

/**
 * Optional replay guard backed by the buyer-side outcome ledger (#274).
 * `intentHash` must return the same key the caller passed to `ledger.begin`.
 */
export type DemandDeskReplayGuard<T> = {
  ledger: Pick<OutcomeLedger, "get" | "markSigning">;
  intentHash(tx: T, context: DemandDeskWalletContext): string;
  /**
   * Optional. What the transaction itself pays, decoded from the transaction
   * (never caller metadata). Each field given must equal the approval on
   * record (`amountAtomic`, `payTo`) or its `decisionId`; otherwise the
   * spend is refused with `DemandDeskNotApprovedError` (`claim_mismatch`).
   */
  approvalOf?(tx: T, context: DemandDeskWalletContext): { amountAtomic: string; payTo?: string; decisionId?: string };
};

export type DemandDeskWalletAdapter<T> = {
  /** These callbacks must decode the transaction itself, not caller metadata. */
  messageBytes(tx: T): Uint8Array;
  expectation(tx: T): DemandDeskAuthorizationExpectation;
  signTransaction(tx: T): Promise<T>;
  sendTransaction(tx: T): Promise<string>;
  /** Authenticated local mandate/revocation check, immediately before signing. */
  isActive(): boolean;
  /** When set, a second vault spend on an intent the ledger already holds is refused before signing. */
  replayGuard?: DemandDeskReplayGuard<T>;
  /**
   * Where the `.kill` / `.pause` sentinels live. Defaults: TWZRD_STATE_DIR
   * (else `./data`), KILLSWITCH_KILL_FILE, KILLSWITCH_PAUSE_FILE. There is no
   * setting that turns the read off.
   */
  sentinel?: SentinelPathOptions;
};

/** Refusal code for a vault spend the outcome ledger does not hold as `approved` (0.31.0). */
export const DEMAND_DESK_NOT_APPROVED_REASON = "vault_spend_not_approved" as const;

/**
 * Thrown, with `replayGuard` set, when the ledger has no record for the intent
 * (`state: "absent"`), a record that never moved money and was closed
 * (`refused`, `expired`, `not_settled`), or an approval the transaction does
 * not match (`state: "approved"`, `detail: "claim_mismatch:<field>"`). A new
 * spend on a closed intent needs a fresh `ledger.begin` under a new decision id.
 */
export class DemandDeskNotApprovedError extends Error {
  override name = "DemandDeskNotApprovedError";
  readonly code = DEMAND_DESK_NOT_APPROVED_REASON;
  constructor(
    public readonly intentHash: string,
    public readonly state: AttemptState | "absent",
    public readonly detail?: string,
  ) {
    super(DEMAND_DESK_NOT_APPROVED_REASON);
  }
}

/** Refusal reason code for a replayed vault spend. */
export const DEMAND_DESK_REPLAY_REASON = "vault_spend_replay" as const;

/**
 * Ledger states that refuse another vault spend on the same intent hash.
 * `signing` / `unknown`: the signer ran or may have run and settlement is not
 * known, so a second spend could double-pay. `completed` / `paid_incomplete`:
 * settlement is confirmed, so a second spend is a double payment.
 * `refused`, `expired`, `not_settled` never moved money; from 0.31.0 they
 * refuse with DemandDeskNotApprovedError until a new approval is begun.
 * `approved` is the only state that signs: the facade moves it to `signing`
 * itself, synchronously, immediately before invoking the signer.
 */
export const DEMAND_DESK_REPLAY_STATES: ReadonlySet<AttemptState> = new Set<AttemptState>([
  "signing",
  "unknown",
  "completed",
  "paid_incomplete",
]);

export class DemandDeskReplayError extends Error {
  override name = "DemandDeskReplayError";
  readonly code = DEMAND_DESK_REPLAY_REASON;
  constructor(
    public readonly intentHash: string,
    public readonly state: AttemptState | "duplicate_in_batch",
  ) {
    super(DEMAND_DESK_REPLAY_REASON);
  }
}

/** The three halts a sentinel can call for. */
export type DemandDeskHaltCode = "twzrd_kill_switch" | "twzrd_payment_paused" | "twzrd_pause_corrupt";

/**
 * Thrown instead of signing or sending while `.kill` is present or `.pause` is
 * in force. Not a replay: the ledger record is left as it was, so the same
 * authorized spend signs once the halt is lifted.
 */
export class DemandDeskHaltedError extends Error {
  override name = "DemandDeskHaltedError";
  readonly code: DemandDeskHaltCode;
  /** `reason` is the gate's refusal string, e.g. `twzrd_payment_paused (payment_gate_halt)`. */
  constructor(reason: string) {
    super(reason);
    this.code = reason.startsWith("twzrd_payment_paused")
      ? "twzrd_payment_paused"
      : reason === "twzrd_pause_corrupt"
        ? "twzrd_pause_corrupt"
        : "twzrd_kill_switch";
  }
}

export function demandDeskMessageHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Exclusive capability facade for SVM and ElizaOS wallet providers. The raw
 * signer is retained only in this closure. Verification and signer invocation
 * have no asynchronous gap; batch calls validate every item before signing any,
 * sign a private copy of the batch, and validate each item again immediately
 * before its own signer call.
 * Without `replayGuard` the facade is stateless and one-use enforcement belongs
 * to the Desk. With it, the outcome ledger is consulted (and `approved` moved
 * to `signing`) in the same synchronous step as the signer call, and only an
 * `approved` record signs: a missing or closed record is refused.
 *
 * The facade is a signer in its own right, so it reads `.kill` / `.pause`
 * itself rather than relying on a gate upstream having done so: in `verify`
 * (every item of a batch, and the signed transaction before it is sent) and
 * again in the same synchronous step as each signer call. Constructing the
 * facade reads nothing and never throws on a halt; a facade built during a
 * halt signs once the halt is lifted, with no restart.
 */
export function createDemandDeskWallet<T>(adapter: DemandDeskWalletAdapter<T>) {
  function refuseIfHalted(): void {
    const halted = twzrdSentinelRefusal(adapter.sentinel);
    if (halted !== undefined) throw new DemandDeskHaltedError(halted);
  }
  function verify(tx: T, context: DemandDeskWalletContext): void {
    refuseIfHalted();
    if (!adapter.isActive()) throw new Error("mandate_inactive");
    if (!context || demandDeskMessageHash(adapter.messageBytes(tx)) !== context.messageHash) {
      throw new Error("transaction_message_mismatch");
    }
    const result = verifyDemandDeskAuthorization(context.authorization, adapter.expectation(tx));
    if (!result.ok) throw new Error(`demand_desk_${result.code}`);
  }
  /** Returns the intent hash to mark, or null when no guard is configured. */
  function checkReplay(tx: T, context: DemandDeskWalletContext): string | null {
    const guard = adapter.replayGuard;
    if (!guard) return null;
    const hash = guard.intentHash(tx, context);
    if (typeof hash !== "string" || !hash) throw new Error("replay_guard_intent_hash_missing");
    const record = guard.ledger.get(hash);
    if (record && DEMAND_DESK_REPLAY_STATES.has(record.state)) throw new DemandDeskReplayError(hash, record.state);
    if (!record) throw new DemandDeskNotApprovedError(hash, "absent");
    if (record.state !== "approved") throw new DemandDeskNotApprovedError(hash, record.state);
    if (guard.approvalOf) {
      const claim = guard.approvalOf(tx, context);
      const field = !claim || typeof claim.amountAtomic !== "string" || claim.amountAtomic !== record.approval.amountAtomic
        ? "amountAtomic"
        : claim.payTo !== undefined && claim.payTo !== record.approval.payTo
          ? "payTo"
          : claim.decisionId !== undefined && claim.decisionId !== record.decisionId
            ? "decisionId"
            : null;
      if (field) throw new DemandDeskNotApprovedError(hash, "approved", `claim_mismatch:${field}`);
    }
    return hash;
  }
  function markSigning(hash: string | null): void {
    if (hash === null) return;
    const ledger = adapter.replayGuard!.ledger;
    // Re-read right before signing; markSigning throws on expiry or a state change.
    const record = ledger.get(hash);
    if (record && DEMAND_DESK_REPLAY_STATES.has(record.state)) throw new DemandDeskReplayError(hash, record.state);
    if (!record) throw new DemandDeskNotApprovedError(hash, "absent");
    if (record.state !== "approved") throw new DemandDeskNotApprovedError(hash, record.state);
    // Throws (and records `expired`) when the approval has expired: the signer is not invoked.
    ledger.markSigning(hash);
  }
  function signChecked(tx: T, hash: string | null): Promise<T> {
    // Before markSigning: a spend refused by the halt stays `approved`.
    refuseIfHalted();
    markSigning(hash);
    return adapter.signTransaction(tx);
  }
  async function signTransaction(tx: T, context: DemandDeskWalletContext): Promise<T> {
    verify(tx, context);
    return signChecked(tx, checkReplay(tx, context));
  }
  return Object.freeze({
    signTransaction,
    async signAllTransactions(items: readonly { transaction: T; context: DemandDeskWalletContext }[]): Promise<T[]> {
      // Copy the batch before the first await. The caller's array stays the
      // caller's: an item swapped in or appended while an earlier one is being
      // signed is not in this copy, so it is neither verified nor signed.
      const batch = Array.from(items, (item) => ({
        transaction: item.transaction,
        context: { authorization: item.context?.authorization, messageHash: item.context?.messageHash },
      }));
      const hashes: (string | null)[] = [];
      const seen = new Set<string>();
      for (const item of batch) {
        verify(item.transaction, item.context);
        const hash = checkReplay(item.transaction, item.context);
        if (hash !== null) {
          if (seen.has(hash)) throw new DemandDeskReplayError(hash, "duplicate_in_batch");
          seen.add(hash);
        }
        hashes.push(hash);
      }
      const signed: T[] = [];
      for (let i = 0; i < batch.length; i++) {
        const { transaction, context } = batch[i]!;
        // The signer calls before this one were awaited. Check this item again,
        // in the same synchronous step as its own signer call: the transaction
        // object can have been changed in place (its bytes must still hash to
        // the message verified above), and the mandate can have been revoked.
        verify(transaction, context);
        if (checkReplay(transaction, context) !== hashes[i]) throw new Error("batch_item_changed");
        signed.push(await signChecked(transaction, hashes[i]!));
      }
      return signed;
    },
    async signAndSendTransaction(tx: T, context: DemandDeskWalletContext): Promise<string> {
      const signed = await signTransaction(tx, context);
      verify(signed, context);
      return adapter.sendTransaction(signed);
    },
  });
}
