/**
 * Buy OpenRouter credits with a machine payment, at most once per purchase.
 *
 * The failure this prevents: the payment goes through, the reply is lost, the
 * agent tries again, and the account is charged twice. OpenRouter's guide says
 * "do not pay again" for that case; this module makes it true across retries,
 * crashes, restarts and parallel processes.
 *
 *   1. Quote:    one unpaid request, answered 402 with the exact total.
 *   2. Check:    price cap, daily cap, Tempo mainnet, the expected dollar
 *                token, and the gate's .kill / .pause files.
 *   3. Record:   "paying" goes to disk before the wallet is asked to sign.
 *   4. Pay:      the wallet signs one challenge. The record, the expiry and the
 *                stop files are checked again, then one paid request is sent.
 *   5. Confirm:  poll until the credits arrive. If the outcome is unknown, ask
 *                again WITHOUT a payment. If it stays unknown, stop for a person.
 *
 * After step 3 no code path here signs again for that purchase, and no other
 * purchase on the same account can start until it is settled or a person closes
 * it with `closeTopup` (or `twzrd-topup close`).
 *
 * Limits. It covers payments made through it: a wallet used directly is not
 * covered. Processes must share the record directory to see each other. The
 * seller is identified by its HTTPS address, not by the deposit address, which
 * is new for each purchase and so has no reputation to look up.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readSentinelState, resolveSentinelPaths } from "./binding-plane.js";
import { createLocalDecisionSigner, type DecisionSigner } from "./decision-token.js";
import { canonicalJson, fromMicroUsd, toMicroUsd } from "./intent.js";
import { parsePaymentChallenges, strictBase64UrlJson, type ParsedPaymentChallenge } from "./mpp-challenge-header.js";
import { evaluateTwzrdMppChallenge, mppTempoChargeToIntent, refuseOnMppSentinel, TwzrdMppBlockError, type MppChallenge } from "./mpp-hook.js";
import {
  assertTopupName, isUnresolved, openTopupStore, topupDir, TopupError, withPaidWarning,
  type TopupRecord, type TopupStore,
} from "./topup-store.js";

export const OPENROUTER_PURCHASES_URL = "https://openrouter.ai/api/v1/credits/purchases";
const PURCHASES_PATH = "/api/v1/credits/purchases/";
const TEMPO_CHAIN_ID = 4217;
const TEMPO_MAINNET = `eip155:${TEMPO_CHAIN_ID}`;
const TOKENS = {
  OUSD: "0x20c0000000000000000000006a37da5c996874be",
  "USDC.e": "0x20c000000000000000000000b9537d11c60e8b50",
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
/** OpenRouter's guide: still no transfer after about 10 minutes, or no credits after 30, means ask a human. */
const UNSEEN_MS = 10 * 60 * 1000;
const UNCONFIRMED_MS = 30 * 60 * 1000;
/** Do not start signing a challenge about to expire. */
const MIN_CHALLENGE_LIFE_MS = 30 * 1000;
/** OpenRouter's challenges live 10 minutes. A longer one would let a signature land long after a person gave up on it. */
const MAX_CHALLENGE_LIFE_MS = 15 * 60 * 1000;
/** OpenRouter remembers a key for a day from its first use. Do not start paying under one older than this. */
const KEY_FRESH_MS = 20 * 60 * 60 * 1000;
const CLOCK_SLACK_MS = 60 * 1000;
const MAX_BODY = 64 * 1024;

export type TopupPayInput = {
  /** The one approved challenge, already checked. */
  challenge: MppChallenge;
  /** A 402 response that carries only that challenge, for clients that take a response. */
  response: Response;
};

/**
 * Throw this from `pay` ONLY when the wallet certainly signed and sent nothing,
 * for example when it refused for lack of funds. The purchase can then be tried
 * again. Any other error is treated as "may have paid".
 */
export class TopupNotSignedError extends Error {
  constructor(message = "nothing was signed") { super(message); this.name = "TopupNotSignedError"; }
}

export type OpenRouterTopupOptions = {
  /** OpenRouter management key with Billing (Read & Write). Sent only to openrouter.ai, never stored. */
  managementKey: string | (() => string | Promise<string>);
  /**
   * Create the payment credential, e.g. `({ response }) => mppx.createCredential(response)`, with
   * mppx in pull mode (`tempo.charge({ account, mode: "pull" })`). Not called again for a purchase
   * unless it threw `TopupNotSignedError`.
   */
  pay: (input: TopupPayInput) => Promise<string>;
  /** Most one purchase may cost, fee included, e.g. "10.50". */
  maxTotalUsd: string;
  /** Most all purchases on this account may cost in any 24 hours, fees included. */
  maxPerDayUsd: string;
  /** Stablecoin to pay with. Default OUSD. */
  token?: keyof typeof TOKENS;
  /** Separate accounts do not block each other. Default "default". */
  account?: string;
  /** Where purchases are recorded. Default TWZRD_TOPUP_DIR, else ~/.twzrd/topups. */
  recordDir?: string;
  /** How long `buy` waits for the credits before it returns "pending". Default 2 minutes. */
  waitMs?: number;
  pollMs?: number;
  requestTimeoutMs?: number;
  /** Gate stop files, as elsewhere in this package. `.kill` and `.pause` in the record directory always count too. */
  stateDir?: string;
  killFilePath?: string;
  pauseFilePath?: string;
  /** Decision log. Default `decisions.jsonl` in the record directory. */
  decisionFile?: string;
  signer?: DecisionSigner;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type TopupResult = {
  purchase: string;
  /**
   * `credited`: done. `pending`: paid or possibly paid, not confirmed yet; call
   * `check` later. `needs_human`: stop and show this to a person. `not_started`:
   * nothing was signed. `closed_*`: a person closed it.
   */
  status: "credited" | "pending" | "needs_human" | "not_started" | "closed_paid" | "closed_not_paid";
  creditsUsd: string;
  totalUsd?: string;
  /** True only for the call that asked the wallet to sign. */
  signedNow: boolean;
  purchaseId?: string;
  paymentReference?: string;
  idempotencyKey: string;
  recipient?: string;
  reason?: string;
};

export type OpenRouterTopup = {
  /** Buy, or return the state of the same purchase if it was already started. Safe to call again with the same name. */
  buy(input: { purchase: string; creditsUsd: string }): Promise<TopupResult>;
  /** Ask OpenRouter about a purchase. Never pays. */
  check(purchase: string): Promise<TopupResult>;
  /** Recorded purchases. No network. */
  list(): TopupResult[];
};

function view(r: TopupRecord, signedNow = false): TopupResult {
  const status = r.status === "quoted" ? "not_started" : r.status === "paying" ? "pending" : r.status;
  return {
    purchase: r.purchase,
    status,
    creditsUsd: r.creditsUsd,
    ...(r.status !== "quoted" && r.totalMicro !== undefined && !r.provisionalTotal ? { totalUsd: fromMicroUsd(BigInt(r.totalMicro)) } : {}),
    signedNow,
    ...(r.purchaseId ? { purchaseId: r.purchaseId } : {}),
    ...(r.paymentReference ? { paymentReference: r.paymentReference } : {}),
    idempotencyKey: r.idempotencyKey,
    ...(r.recipient ? { recipient: r.recipient } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
  };
}

function usd(label: string, value: unknown): bigint {
  let micro = 0n;
  try { if (typeof value === "string") micro = toMicroUsd(value); } catch { /* refused below */ }
  if (micro <= 0n) throw new TopupError("INVALID_REQUEST", `${label} must be a positive dollar amount written as text, like "10.00"`);
  return micro;
}

function creditsText(value: unknown): string {
  const m = typeof value === "string" ? /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(value) : null;
  if (!m || (Number(m[1]) === 0 && Number(m[2] ?? 0) === 0)) {
    throw new TopupError("INVALID_REQUEST", 'creditsUsd must be text with at most two decimals, like "10.00"');
  }
  return `${Number(m[1])}.${(m[2] ?? "").padEnd(2, "0")}`;
}

/** What a response tells us, with everything the seller controls checked before use. */
type Reply = { status: number; purchaseId?: string; sellerStatus?: string; creditsUsd?: string; totalUsd?: string; reference?: string; receipt: boolean; challenges: ParsedPaymentChallenge[] };

function asPurchaseId(value: unknown): string | undefined {
  return typeof value === "string" && /^pi_[A-Za-z0-9]{1,64}$/.test(value) ? value : undefined;
}

function receiptReference(raw: string | null): string | undefined {
  if (!raw || raw.length > 8192) return undefined;
  const plain = /^(0x[0-9a-fA-F]{64}|pi_[A-Za-z0-9]{1,64})$/;
  if (plain.test(raw)) return raw;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { reference?: unknown } | null;
    if (typeof value?.reference === "string" && plain.test(value.reference)) return value.reference;
  } catch { /* not a receipt we can read */ }
  return undefined;
}

async function readReply(response: Response): Promise<Reply> {
  const { status } = response;
  const receipt = response.headers.get("payment-receipt");
  // A receipt we cannot read is still the seller saying it was paid.
  const reply: Reply = { status, receipt: Boolean(receipt), challenges: parsePaymentChallenges(response.headers.get("www-authenticate")) };
  reply.reference = receiptReference(receipt);
  const location = response.headers.get("location");
  if (location && (status === 202 || status === 503)) {
    const path = location.startsWith("https://openrouter.ai/") ? location.slice("https://openrouter.ai".length) : location;
    if (path.startsWith(PURCHASES_PATH)) reply.purchaseId = asPurchaseId(path.slice(PURCHASES_PATH.length));
  }
  try {
    const text = await response.text();
    if (text.length <= MAX_BODY) {
      const body = JSON.parse(text) as { data?: Record<string, unknown>; error?: { metadata?: { purchase_id?: unknown } } } | null;
      const data = body?.data;
      const id = asPurchaseId(data?.id);
      if (status === 503) reply.purchaseId ??= asPurchaseId(body?.error?.metadata?.purchase_id);
      // A purchase's state counts only from a success reply that names that purchase.
      if (data && id && (status === 200 || status === 202)) {
        reply.purchaseId ??= id;
        if (id === reply.purchaseId) {
          if (typeof data.status === "string" && /^[a-z_]{1,40}$/.test(data.status)) reply.sellerStatus = data.status;
          if (typeof data.credit_amount_usd === "string") reply.creditsUsd = data.credit_amount_usd;
          if (typeof data.total_charged_usd === "string") reply.totalUsd = data.total_charged_usd;
        }
      }
    }
  } catch { /* no readable body: the status and headers still count */ }
  return reply;
}

/** The seller says it has seen a payment for this purchase. */
function showsPayment(reply: Reply | undefined): boolean {
  return reply !== undefined && (reply.status === 202 || reply.receipt || reply.sellerStatus === "processing" || reply.sellerStatus === "credited");
}

/**
 * A payment may exist for a purchase nothing is recorded as signed for, e.g. after a restored
 * backup. Besides a payment the seller has seen, that is any purchase it names that is not simply
 * waiting for payment: failed, a state we do not know, or a 503, which is how OpenRouter says it
 * does not know either.
 */
function mayShowPayment(reply: Reply | undefined): boolean {
  return showsPayment(reply) || (reply?.purchaseId !== undefined && reply.sellerStatus !== "awaiting_payment");
}

/**
 * The same question, asked of the record. Only fields that are never cleared count: the seller's
 * latest status can go back to "awaiting_payment" after a "failed". Any purchase id is enough,
 * since an unpaid request is answered with an offer, not an id. 0.34.0 could keep a receipt
 * without the time.
 */
function mayBePaid(r: TopupRecord): boolean {
  return r.sellerSawPaymentAt !== undefined || r.paymentReference !== undefined || r.purchaseId !== undefined;
}

function microOrUndefined(value: string | undefined): bigint | undefined {
  try { return value === undefined ? undefined : toMicroUsd(value); } catch { return undefined; }
}

export function createOpenRouterTopup(options: OpenRouterTopupOptions): OpenRouterTopup {
  const capMicro = usd("maxTotalUsd", options.maxTotalUsd);
  const dayCapMicro = usd("maxPerDayUsd", options.maxPerDayUsd);
  const asset = TOKENS[options.token ?? "OUSD"];
  if (!asset) throw new TopupError("INVALID_REQUEST", 'token must be "OUSD" or "USDC.e"');
  if (typeof options.pay !== "function") throw new TopupError("INVALID_REQUEST", "pay must be a function that returns a payment credential");
  // Made absolute once, so the records and their stop files stay put if the process changes directory.
  const recordDir = topupDir(options.recordDir);
  const store: TopupStore = openTopupStore({ dir: recordDir, account: options.account });
  const signer = options.signer ?? createLocalDecisionSigner();
  const doFetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const waitMs = options.waitMs ?? 120_000;
  const pollMs = Math.max(1, options.pollMs ?? 10_000);
  const timeoutMs = options.requestTimeoutMs ?? 60_000;

  const gate = {
    signer,
    policy: { maxAmountUsd: options.maxTotalUsd },
    now,
    purpose: "openrouter-credit-topup",
    resourceUrl: OPENROUTER_PURCHASES_URL,
    method: "POST",
    decisionFile: options.decisionFile ?? join(recordDir, "decisions.jsonl"),
    stateDir: options.stateDir,
    killFilePath: options.killFilePath,
    pauseFilePath: options.pauseFilePath,
  };
  /** The gate's usual stop files, plus `.kill` / `.pause` next to the records, which do not depend on the working directory. */
  const besideRecords = { stateDir: recordDir, killFilePath: join(recordDir, ".kill"), pauseFilePath: join(recordDir, ".pause") };
  const refuseIfStopped = async (challenge: MppChallenge): Promise<void> => {
    await refuseOnMppSentinel(challenge, gate);
    await refuseOnMppSentinel(challenge, { ...gate, ...besideRecords });
  };
  /** The same files, read in one step so it can be done while the record is locked. */
  const stopReason = (): string | undefined => {
    for (const where of [gate, besideRecords]) {
      const state = readSentinelState({ ...resolveSentinelPaths(where), now: now() });
      if (state.active) return state.reason ?? "stop file";
    }
    return undefined;
  };

  const get = (purchase: string): TopupRecord | undefined => store.read().find((r) => r.purchase === purchase);

  /** Change one record under the lock. `edit` sees the current state, not the caller's copy. */
  const change = (purchase: string, edit: (r: TopupRecord, all: TopupRecord[]) => void): Promise<TopupRecord> =>
    store.update((all) => {
      const r = all.find((x) => x.purchase === purchase);
      if (!r) throw vanished(purchase);
      edit(r, all);
      r.updatedAt = now();
      return structuredClone(r);
    });

  /**
   * Back to "quoted": only for a purchase whose wallet says it signed nothing. If it is in any
   * other state after that, the seller or a person has said more: that state is the answer.
   */
  const unclaim = (purchase: string, challengeId: string): Promise<TopupRecord | undefined> =>
    store.update((all) => {
      const at = all.findIndex((r) => r.purchase === purchase);
      const r = all[at];
      if (!r) throw vanished(purchase);
      if (r.status === "quoted") return undefined;
      // Any word from the seller outweighs the wallet's: keep what it said.
      if (!isUnresolved(r) || r.challengeId !== challengeId || mayBePaid(r)) return structuredClone(r);
      // The quoted total stays: if a payment is reported after all, it is what the daily limit must count.
      all[at] = { purchase, creditsUsd: r.creditsUsd, idempotencyKey: r.idempotencyKey, keyFirstUsedAt: r.keyFirstUsedAt, status: "quoted", createdAt: r.createdAt, updatedAt: now(), totalMicro: r.totalMicro };
      return undefined;
    });

  /** Only ever for a purchase nothing was signed for. */
  const newKey = (r: TopupRecord): void => { r.idempotencyKey = randomUUID(); r.keyFirstUsedAt = now(); };

  const authorization = async (): Promise<string> => {
    let key: unknown;
    // The callback's own error could quote the secret, so it is dropped, not passed on.
    try { key = typeof options.managementKey === "function" ? await options.managementKey() : options.managementKey; } catch { /* refused below */ }
    // Checked here so a bad key is never quoted back inside a header error.
    if (typeof key !== "string" || !/^[\x21-\x7e]{8,512}$/.test(key)) {
      throw new TopupError("INVALID_REQUEST", "the OpenRouter management key is missing or malformed");
    }
    return `Bearer ${key}`;
  };

  /** One request. Undefined means no answer, which says nothing about whether money moved. */
  const request = async (url: string, init: RequestInit): Promise<Reply | undefined> => {
    try {
      return await readReply(await doFetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }));
    } catch { return undefined; }
  };

  const post = (r: TopupRecord, auth: string, credential?: string) =>
    request(OPENROUTER_PURCHASES_URL, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Idempotency-Key": r.idempotencyKey,
        "Content-Type": "application/json",
        ...(credential ? { "Payment-Authorization": credential } : {}),
      },
      body: JSON.stringify({ credit_amount_usd: r.creditsUsd }),
    });

  const refuseIfBlocked = (all: TopupRecord[], purchase: string): void => {
    const other = all.find((r) => r.purchase !== purchase && isUnresolved(r));
    if (other) {
      throw new TopupError(
        "EARLIER_TOPUP_UNRESOLVED",
        `top-up ${other.purchase} may already have been paid and is not confirmed; check it before buying again`,
        { mayHavePaid: true, purchase: other.purchase },
      );
    }
  };

  // Reserve through the latest evidence of payment. A wallet can take minutes to
  // return, and a previously closed record may be confirmed by the seller later.
  // Called under the record lock at both reservation and final send.
  const spentByOthers = (all: TopupRecord[], purchase: string, at: number): bigint => {
    let spent = 0n;
    for (const r of all) {
      if (r.purchase === purchase || r.status === "quoted" || r.status === "closed_not_paid") continue;
      // Closed as paid before it landed: it can still land until its quote runs out.
      const canLand = r.status === "closed_paid" ? r.challengeExpiresAt ?? 0 : 0;
      const last = Math.max(startedAt(r), r.updatedAt, r.sellerSawPaymentAt ?? 0, canLand);
      if (last <= at - DAY_MS) continue;
      const quoted = BigInt(r.totalMicro!);
      const disputed = BigInt(r.disputedTotalMicro ?? "0");
      spent += disputed > quoted ? disputed : quoted;
    }
    return spent;
  };

  /** Fold one seller answer into the record. Never makes a purchase payable again. */
  const applyReply = (r: TopupRecord, reply: Reply | undefined): void => {
    const stop = (reason: string) => { r.status = "needs_human"; r.reason = reason; };
    if (r.status === "quoted" && mayShowPayment(reply)) {
      // Recorded even if another top-up is unresolved: nothing is signed here, and the evidence must not be lost.
      r.status = "paying";
      r.signingAt = now();
      // When it was signed is unknown, so allow for the longest quote.
      r.challengeExpiresAt = now() + MAX_CHALLENGE_LIFE_MS;
      const reported = microOrUndefined(reply?.totalUsd);
      if (reported === undefined || reported < toMicroUsd(r.creditsUsd)) {
        r.provisionalTotal = true;
        // This caller's limit may be lower than the buyer's: `twzrd-topup check` has almost none.
        const least = [toMicroUsd(r.creditsUsd), BigInt(r.totalMicro ?? "0")];
        r.totalMicro = least.reduce((a, b) => (b > a ? b : a), capMicro).toString();
      } else {
        r.totalMicro = reported.toString();
      }
    }
    const sawPayment = showsPayment(reply);
    if (sawPayment && (isUnresolved(r) || r.status === "closed_not_paid")) r.sellerSawPaymentAt ??= now();
    if (r.status === "closed_not_paid") {
      // Closed as unpaid, but the seller has the money after all: a person must know.
      if (!sawPayment) {
        // Not evidence, but knowing the id lets a later check ask by id after the seller forgets the key.
        r.purchaseId ??= reply?.purchaseId;
        return;
      }
      stop("this was closed as not paid, but the seller has since seen a payment");
    }
    // An in-flight check can finish after someone confirmed or closed the
    // purchase. Ignore old progress reports, but reconcile a final bill even
    // then, keeping a matching manual close intact.
    const alreadyPaid = r.status === "credited" || r.status === "closed_paid";
    if (!isUnresolved(r) && !(alreadyPaid && reply?.sellerStatus === "credited")) return;
    const clockMoved = clockWentBack(r, now());
    if (clockMoved) {
      // Count from now, or closing this would have to wait for the old time to come round again.
      r.signingAt = now();
      if (r.sentAt !== undefined) r.sentAt = now();
      r.challengeExpiresAt = now() + MAX_CHALLENGE_LIFE_MS;
    }
    if (reply?.purchaseId && r.purchaseId && reply.purchaseId !== r.purchaseId) return stop("the seller answered with a different purchase id");
    if (reply?.purchaseId) r.purchaseId = reply.purchaseId;
    if (reply?.reference) r.paymentReference ??= reply.reference;
    if (reply?.sellerStatus) r.sellerStatus = reply.sellerStatus;
    if (reply?.sellerStatus === "credited") {
      const charged = microOrUndefined(reply.totalUsd);
      if (charged === undefined) return stop("the seller did not confirm a valid charged total");
      const creditsMatch = microOrUndefined(reply.creditsUsd) === toMicroUsd(r.creditsUsd);
      // The operator has already resolved these two amounts. A different bill
      // still needs review, even if a previous reply reported a larger total.
      if (r.status === "closed_paid" && r.disputedTotalMicro !== undefined && creditsMatch &&
        (charged === BigInt(r.totalMicro!) || charged === BigInt(r.disputedTotalMicro))) return;
      if (r.provisionalTotal && charged >= toMicroUsd(r.creditsUsd)) {
        r.totalMicro = charged.toString();
        delete r.provisionalTotal;
      }
      if (charged !== BigInt(r.totalMicro!) && (r.disputedTotalMicro === undefined || charged > BigInt(r.disputedTotalMicro))) {
        r.disputedTotalMicro = charged.toString();
      }
      if (r.disputedTotalMicro !== undefined || charged < toMicroUsd(r.creditsUsd)) {
        return stop("the seller reported a different charged total from the purchase record");
      }
      if (!creditsMatch) return stop("the seller credited a different amount than was asked for");
      if (alreadyPaid) return;
      r.status = "credited";
      delete r.reason;
      return;
    }
    if (reply?.sellerStatus === "failed") return stop("the seller reports the payment failed; check the wallet for a transfer to the recipient before buying again");
    // Already waiting for a person: keep the reason it was flagged for, which says more than the time passed.
    if (r.status === "needs_human") return;
    const age = now() - startedAt(r);
    if (clockMoved) return stop("this computer's clock moved back, so the wait cannot be measured; check the wallet for a transfer to the recipient");
    const unseen = !r.purchaseId || r.sellerStatus === undefined || r.sellerStatus === "awaiting_payment";
    if (unseen && age >= UNSEEN_MS) stop(`the seller ${r.sellerSawPaymentAt === undefined ? "has seen no payment" : "accepted the payment but has not seen the transfer"} after 10 minutes; check the wallet for a transfer to the recipient`);
    else if (age >= UNCONFIRMED_MS) stop("the payment is still not confirmed after 30 minutes; contact the seller with the purchase id");
  };

  /** Ask the seller once, never paying. */
  const ask = async (r: TopupRecord, auth: string, at: { signing?: string }): Promise<TopupRecord> => {
    // Without an id, resend the same request with no payment: OpenRouter answers 202 once it has
    // seen the transfer. It remembers a key for a day from its first use, so do not resend after that.
    const reply = r.purchaseId
      ? await request(`${OPENROUTER_PURCHASES_URL}/${r.purchaseId}`, { method: "GET", headers: { Authorization: auth } })
      : now() - r.keyFirstUsedAt < DAY_MS ? await post(r, auth) : undefined;
    // Named before the write: if the record cannot be saved, the error must still say it may be paid.
    if (showsPayment(reply)) at.signing = r.purchase;
    return change(r.purchase, (current) => applyReply(current, reply));
  };

  /** Ask until the purchase settles or the wait runs out. */
  const confirm = async (start: TopupRecord, auth: string, wait: number, signedNow: boolean, at: { signing?: string }): Promise<TopupResult> => {
    let r = start;
    const deadline = now() + wait;
    while (isUnresolved(r)) {
      r = await ask(r, auth, at);
      if (r.status !== "paying" || now() + pollMs > deadline) break;
      await sleep(pollMs);
    }
    return view(r, signedNow);
  };

  /** One unpaid request, and the single challenge we are willing to pay. Nothing here can move money. */
  const quote = async (r: TopupRecord, auth: string, at: { signing?: string }): Promise<{ record: TopupRecord; offer?: ParsedPaymentChallenge }> => {
    const reply = await post(r, auth);
    if (mayShowPayment(reply)) {
      // Paid, or possibly paid, under this key by something other than this record. Follow it; never pay.
      at.signing = r.purchase;
      return { record: await change(r.purchase, (current) => applyReply(current, reply)) };
    }
    if (reply?.status === 409) {
      // Nothing was ever signed for this record, so a new key is safe. Any later 409 is not handled here.
      await change(r.purchase, (current) => {
        if (current.status === "quoted" && current.idempotencyKey === r.idempotencyKey) newKey(current);
      });
      throw new TopupError("QUOTE_CHANGED", "the seller's price changed; nothing was paid, call buy again for a new quote");
    }
    if (reply && reply.status >= 200 && reply.status < 300 && reply.sellerStatus !== "awaiting_payment") {
      // A success, but for what? Not recorded as paid, so a stray page cannot block every purchase; asking again settles it.
      throw new TopupError("QUOTE_FAILED", `OpenRouter's answer (HTTP ${reply.status}) could not be read, so this may already have been paid; call buy again with the same name`, { mayHavePaid: true, purchase: r.purchase });
    }
    if (reply?.status === 402 && Math.abs(now() - r.keyFirstUsedAt) > KEY_FRESH_MS) {
      // Unpaid, but the seller will soon forget this key, or has, and then a lost reply could not be
      // looked up. Renewed only after asking, so a payment made under the old key is found first.
      const renewed = await change(r.purchase, (current) => {
        if (current.status === "quoted" && current.idempotencyKey === r.idempotencyKey) newKey(current);
      });
      return renewed.status === "quoted" ? quote(renewed, auth, at) : { record: renewed };
    }
    if (reply?.status !== 402) {
      throw new TopupError("QUOTE_FAILED", `no quote from OpenRouter (${reply ? `HTTP ${reply.status}` : "no answer"}); nothing was paid`);
    }
    const offer = reply.challenges.find(({ challenge: c }) =>
      c.method === "tempo" && c.intent === "charge" && typeof c.request.currency === "string" && c.request.currency.toLowerCase() === asset && allowsPull(c));
    if (!offer) throw new TopupError("NO_SUPPORTED_OFFER", `OpenRouter did not offer ${options.token ?? "OUSD"} on Tempo in pull mode for this purchase; nothing was paid`);
    return { record: r, offer };
  };

  /** Every check that can refuse, all before the wallet is involved. */
  const approve = async (r: TopupRecord, challenge: MppChallenge) => {
    const intent = mppTempoChargeToIntent(challenge, { now: now() });
    // The wallet reads the chain only from methodDetails.chainId and otherwise uses its own, so it must be named there.
    const details = challenge.request.methodDetails as { chainId?: unknown } | undefined;
    if (intent.network !== TEMPO_MAINNET || details?.chainId !== TEMPO_CHAIN_ID) throw new TopupError("NO_SUPPORTED_OFFER", "the offer does not name Tempo mainnet as its chain; nothing was paid");
    const expiresAt = Date.parse(challenge.expires ?? "");
    const life = expiresAt - now();
    if (!(life >= MIN_CHALLENGE_LIFE_MS && life <= MAX_CHALLENGE_LIFE_MS)) {
      throw new TopupError("QUOTE_FAILED", "the quote has no expiry, is about to expire, or lasts longer than 15 minutes; nothing was paid");
    }
    const total = toMicroUsd(intent.amount);
    if (total < toMicroUsd(r.creditsUsd)) throw new TopupError("QUOTE_FAILED", "the quoted total is less than the credits asked for; nothing was paid");
    if (total > capMicro) {
      throw new TopupError("OVER_PURCHASE_CAP", `the total is $${intent.amount}, over the $${options.maxTotalUsd} limit; nothing was paid`);
    }
    await refuseIfStopped(challenge);
    const { decision, disposition } = await evaluateTwzrdMppChallenge(challenge, gate);
    if (disposition === "block") throw new TopupError("BLOCKED", `refused by policy: ${decision.reasonCodes.join(", ")}; nothing was paid`);
    return { intent, total, expiresAt, decisionId: decision.decisionId };
  };

  /**
   * The last step before money can move. A wallet can take minutes to answer, and by then a person
   * may have closed this purchase and bought another, a stop file may have landed, or the quote may
   * have run out. So the record is read again, and marked as sent, in one locked step.
   */
  const claimSend = async (purchase: string, challenge: MppChallenge, expiresAt: number): Promise<{ record: TopupRecord; send: boolean }> => {
    let stopped: string | undefined;
    try { await refuseIfStopped(challenge); } catch (err) { stopped = blockReason(err); }
    let send = false;
    const record = await change(purchase, (r, all) => {
      if (r.challengeId !== challenge.id) return;
      r.walletReturnedAt = now();
      const hold = (why: string) => {
        r.status = "needs_human";
        r.reason = `${why}, so the signed payment was not sent; check the wallet for a transfer to the recipient before buying again`;
      };
      if (r.status === "closed_not_paid") return hold("the wallet signed after this was closed as not paid");
      if (r.status !== "paying") return;
      if (mayBePaid(r)) return hold("the seller reported a purchase or a payment for this while the wallet was signing");
      stopped ??= stopReason();
      if (stopped) return hold(`a stop file was set while the wallet was signing (${stopped})`);
      // Another purchase can come back to life while this wallet request is open: closed as not paid, then seen by the seller.
      const other = all.find((x) => x.purchase !== purchase && isUnresolved(x));
      if (other) return hold(`top-up ${other.purchase} turned out to be unconfirmed while the wallet was signing`);
      const at = now();
      if (clockWentBack(r, at)) return hold("this computer's clock moved back while the wallet was signing");
      if (at >= expiresAt) return hold("the quote ran out while the wallet was signing");
      if (spentByOthers(all, purchase, at) + BigInt(r.totalMicro!) > dayCapMicro) {
        return hold("the purchase would now exceed the daily limit");
      }
      r.sentAt = at;
      send = true;
    });
    return { record, send };
  };

  const buy = async (input: { purchase: string; creditsUsd: string }, at: { signing?: string }): Promise<TopupResult> => {
    assertTopupName("purchase", input?.purchase);
    const purchase = input.purchase;
    const creditsUsd = creditsText(input.creditsUsd);
    const sameAmount = (known: TopupRecord): void => {
      if (known.creditsUsd !== creditsUsd) {
        throw new TopupError("PURCHASE_NAME_REUSED", `top-up ${purchase} was recorded for $${known.creditsUsd}; use a new name for a different purchase`);
      }
    };
    /** A purchase that is already past the wallet: report it, or ask about it. Never pay. */
    const follow = async (r: TopupRecord, auth?: string): Promise<TopupResult> => {
      if (!isUnresolved(r)) return view(r);
      at.signing = purchase;
      return confirm(r, auth ?? await authorization(), waitMs, false, at);
    };

    // An existing purchase is reported whatever today's limits or key are.
    const known = get(purchase);
    if (known) sameAmount(known);
    if (known && known.status !== "quoted") return follow(known);

    if (toMicroUsd(creditsUsd) > capMicro) throw new TopupError("OVER_PURCHASE_CAP", `$${creditsUsd} of credits is over the $${options.maxTotalUsd} limit`);
    const auth = await authorization();
    let record = await store.update((all) => {
      const found = all.find((r) => r.purchase === purchase);
      if (found) {
        sameAmount(found);
        if (found.status === "quoted") refuseIfBlocked(all, purchase);
        return structuredClone(found);
      }
      refuseIfBlocked(all, purchase);
      const created: TopupRecord = { purchase, creditsUsd, idempotencyKey: randomUUID(), keyFirstUsedAt: now(), status: "quoted", createdAt: now(), updatedAt: now() };
      all.push(created);
      return structuredClone(created);
    });
    if (record.status !== "quoted") return follow(record, auth);

    let offer: ParsedPaymentChallenge | undefined;
    let approved: Awaited<ReturnType<typeof approve>> | undefined;
    try {
      const quoted = await quote(record, auth, at);
      record = quoted.record;
      offer = quoted.offer;
      if (offer) approved = await approve(record, offer.challenge);
    } catch (err) {
      // Another caller may have paid for this same name since the record was read. Then its state is
      // the answer, not "nothing was paid".
      const current = get(purchase);
      if (!current) throw vanished(purchase);
      if (current.status !== "quoted" && !(err instanceof TopupError && err.mayHavePaid)) return follow(current, auth);
      if (err instanceof TwzrdMppBlockError) throw new TopupError("BLOCKED", `${blockReason(err)}: the offer was refused; nothing was paid`);
      throw err;
    }

    if (!offer || !approved) return follow(record, auth);
    const { challenge, header } = offer;
    const { intent, total, expiresAt, decisionId } = approved;

    // The claim. Exactly one caller can take a purchase from "quoted" to "paying", and it is on
    // disk before the wallet is asked for anything.
    const quotedKey = record.idempotencyKey;
    let claimed = false;
    record = await change(purchase, (r, all) => {
      if (r.status !== "quoted" || r.idempotencyKey !== quotedKey) return;
      refuseIfBlocked(all, purchase);
      const spent = spentByOthers(all, purchase, now());
      if (spent + total > dayCapMicro) {
        throw new TopupError("OVER_DAILY_CAP", `$${fromMicroUsd(spent)} was already spent in 24 hours and this costs $${intent.amount}, over the $${options.maxPerDayUsd} daily limit; nothing was paid`);
      }
      Object.assign(r, {
        status: "paying", signingAt: now(), totalMicro: total.toString(), challengeId: challenge.id, challengeExpiresAt: expiresAt,
        recipient: intent.payTo, asset, network: TEMPO_MAINNET, decisionId,
      });
      claimed = true;
    });
    if (!claimed) return follow(record, auth);
    at.signing = purchase;

    // A .kill or .pause that landed while the claim was written still stops the signature.
    try { await refuseIfStopped(challenge); }
    catch (err) {
      const left = await unclaim(purchase, challenge.id);
      if (left) return view(left);
      at.signing = undefined;
      throw new TopupError("BLOCKED", `${blockReason(err)}: refused before signing; nothing was paid`);
    }

    let credential: string;
    try {
      credential = await options.pay({
        challenge: structuredClone(challenge),
        response: new Response(null, { status: 402, headers: { "WWW-Authenticate": header } }),
      });
      assertCredential(credential, challenge);
    } catch (err) {
      if (err instanceof TopupNotSignedError) {
        const left = await unclaim(purchase, challenge.id);
        if (left) return view(left, true);
        at.signing = undefined;
        throw new TopupError("NOT_SIGNED", "the wallet signed nothing; nothing was paid, and this purchase can be tried again");
      }
      // The wallet failed without saying it signed nothing. Some wallets send the transfer themselves.
      return view(await change(purchase, (r) => {
        if (r.challengeId !== challenge.id || (r.status !== "paying" && r.status !== "closed_not_paid")) return;
        r.status = "needs_human";
        r.reason = "the wallet failed while paying; check it for a transfer to the recipient before buying again";
      }), true);
    }

    const ready = await claimSend(purchase, challenge, expiresAt);
    if (!ready.send) return view(ready.record, true);
    const reply = await post(record, auth, credential);
    record = await change(purchase, (r) => applyReply(r, reply));
    if (!isUnresolved(record) || waitMs <= 0) return view(record, true);
    if (!record.purchaseId) await sleep(Math.min(pollMs, waitMs));
    return confirm(record, auth, waitMs, true, at);
  };

  return {
    buy: (input) => withPaidWarning(store, (at) => buy(input, at)),
    check: (purchase) => withPaidWarning(store, async (at) => {
      assertTopupName("purchase", purchase);
      const record = get(purchase);
      if (!record) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${purchase} is recorded`);
      // Closed as not paid is a person's word, so the seller is still asked in case it knows better.
      if (record.status === "closed_not_paid") return view(await ask(record, await authorization(), at));
      if (!isUnresolved(record)) return view(record);
      at.signing = purchase;
      return confirm(record, await authorization(), 0, false, at);
    }),
    list: () => store.read().map((r) => view(r)),
  };
}

/** The record was there when this call began, so whatever it said about a payment is lost. */
const vanished = (purchase: string): TopupError =>
  new TopupError("RECORD_UNAVAILABLE", `the record of top-up ${purchase} disappeared while it was in use; it may already have been paid, so check the wallet and do not buy it another way`, { mayHavePaid: true, purchase });

/** When the payment last could have left: at sending, or at signing if nothing was sent. */
const startedAt = (r: TopupRecord): number => r.sentAt ?? r.signingAt ?? r.createdAt;

/** The payment started in the future, so no wait counted from it means anything. */
const clockWentBack = (r: TopupRecord, now: number): boolean => now - startedAt(r) < -CLOCK_SLACK_MS;

const blockReason = (err: unknown): string => err instanceof TwzrdMppBlockError ? err.reasonCodes?.join(", ") || err.code : "stop check failed";

/**
 * In pull mode the wallet only signs, and the seller sends the transfer, so a
 * signature that is never sent moves no money. An offer that rules it out would
 * have the wallet pay by itself, where nothing here could stop it.
 */
function allowsPull(challenge: MppChallenge): boolean {
  const details = challenge.request.methodDetails as { supportedModes?: unknown } | null | undefined;
  const modes = details?.supportedModes;
  return modes === undefined || (Array.isArray(modes) && modes.includes("pull"));
}

/**
 * The credential must answer the approved challenge. Anything else is not sent. The seller's own
 * `digest` and `opaque` are left for the seller to check: they do not change what the wallet signs.
 */
function assertCredential(credential: unknown, challenge: MppChallenge): asserts credential is string {
  const m = typeof credential === "string" && credential.length <= MAX_BODY ? /^Payment ([A-Za-z0-9_-]+)$/.exec(credential) : null;
  try {
    const { challenge: echoed } = strictBase64UrlJson(m?.[1] ?? "") as { challenge?: Record<string, unknown> };
    const request = typeof echoed?.request === "string" ? strictBase64UrlJson(echoed.request) : undefined;
    if (echoed?.id === challenge.id && echoed.realm === challenge.realm && echoed.method === challenge.method && echoed.intent === challenge.intent &&
      echoed.expires === challenge.expires && canonicalJson(request) === canonicalJson(challenge.request)) return;
  } catch { /* unreadable */ }
  throw new Error("the wallet returned a credential for a different payment");
}

/**
 * A person's answer for a purchase the seller could not confirm. Not on the object
 * an agent is given: whoever calls this vouches that they looked at the wallet.
 */
export async function closeTopup(input: {
  purchase: string; outcome: "paid" | "not_paid"; note: string;
  /** Needed for "not_paid" when the wallet never answered: its request was cancelled, so it cannot still be approved. */
  walletRequestCancelled?: boolean;
  /** Needed for "not_paid" when the seller has reported a payment: the person has seen that and still says no money left the wallet. */
  overrideSeller?: boolean;
  account?: string; recordDir?: string; now?: () => number;
}): Promise<TopupResult> {
  const store = openTopupStore({ dir: input.recordDir, account: input.account });
  return withPaidWarning(store, () => store.update((all) => {
    assertTopupName("purchase", input.purchase);
    if (input.outcome !== "paid" && input.outcome !== "not_paid") throw new TopupError("INVALID_REQUEST", 'outcome must be "paid" or "not_paid"');
    const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) : "";
    if (!note) throw new TopupError("INVALID_REQUEST", "say how it was checked, for example the transaction hash or \"no transfer in the wallet\"");
    const now = (input.now ?? Date.now)();
    const r = all.find((x) => x.purchase === input.purchase);
    if (!r) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${input.purchase} is recorded`);
    if (!isUnresolved(r)) throw new TopupError("INVALID_REQUEST", `top-up ${r.purchase} is ${r.status}; there is nothing to close`);
    if (input.outcome === "not_paid") {
      if (clockWentBack(r, now)) {
        throw new TopupError("TOO_EARLY_TO_CLOSE", "this computer's clock moved back since signing; run check once, then wait 15 minutes before closing it as not paid");
      }
      // 10 minutes from sending and past the end of the quote: nothing signed for it is valid after that.
      const safeAt = Math.max(startedAt(r) + UNSEEN_MS, (r.challengeExpiresAt ?? 0) + CLOCK_SLACK_MS);
      if (now < safeAt) {
        throw new TopupError("TOO_EARLY_TO_CLOSE", `a signed payment can still arrive; wait ${Math.ceil((safeAt - now) / 60_000)} more minutes before closing it as not paid`);
      }
      if (r.walletReturnedAt === undefined && input.walletRequestCancelled !== true) {
        throw new TopupError("WALLET_NOT_ANSWERED", "the wallet never gave an answer, so its payment request may still be open; cancel it there first, then confirm that");
      }
      const seen = r.paymentReference !== undefined || r.sellerSawPaymentAt !== undefined;
      if (seen && input.overrideSeller !== true) {
        throw new TopupError("SELLER_SAW_PAYMENT", `the seller has reported a payment for this${r.paymentReference ? ` (${r.paymentReference})` : ""}; look that up before closing it as not paid`);
      }
    }
    r.status = input.outcome === "paid" ? "closed_paid" : "closed_not_paid";
    r.note = note;
    r.updatedAt = now;
    return view(r);
  }));
}

export { TopupError } from "./topup-store.js";
export type { TopupErrorCode } from "./topup-store.js";
