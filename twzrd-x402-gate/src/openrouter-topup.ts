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
 *   4. Pay:      the wallet signs one challenge; one paid request is sent.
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
import { createLocalDecisionSigner, type DecisionSigner } from "./decision-token.js";
import { canonicalJson, fromMicroUsd, toMicroUsd } from "./intent.js";
import { parsePaymentChallenges, type ParsedPaymentChallenge } from "./mpp-challenge-header.js";
import { evaluateTwzrdMppChallenge, mppTempoChargeToIntent, refuseOnMppSentinel, TwzrdMppBlockError, type MppChallenge } from "./mpp-hook.js";
import {
  assertTopupName, defaultTopupDir, isUnresolved, openTopupStore, TopupError,
  type TopupRecord, type TopupStore,
} from "./topup-store.js";

export const OPENROUTER_PURCHASES_URL = "https://openrouter.ai/api/v1/credits/purchases";
const PURCHASES_PATH = "/api/v1/credits/purchases/";
const TEMPO_MAINNET = "eip155:4217";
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
  /** Create the payment credential, e.g. `({ response }) => mppx.createCredential(response)`. Called at most once per purchase. */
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
  /** Gate stop files, as elsewhere in this package. */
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
    ...(r.totalMicro !== undefined ? { totalUsd: fromMicroUsd(BigInt(r.totalMicro)) } : {}),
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
type Reply = { status: number; purchaseId?: string; sellerStatus?: string; creditsUsd?: string; totalUsd?: string; reference?: string; challenges: ParsedPaymentChallenge[] };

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
  const reply: Reply = { status: response.status, challenges: parsePaymentChallenges(response.headers.get("www-authenticate")) };
  reply.reference = receiptReference(response.headers.get("payment-receipt"));
  const location = response.headers.get("location");
  if (location && (response.status === 202 || response.status === 503)) {
    const path = location.startsWith("https://openrouter.ai/") ? location.slice("https://openrouter.ai".length) : location;
    if (path.startsWith(PURCHASES_PATH)) reply.purchaseId = asPurchaseId(path.slice(PURCHASES_PATH.length));
  }
  try {
    const text = await response.text();
    if (text.length <= MAX_BODY) {
      const body = JSON.parse(text) as { data?: Record<string, unknown>; error?: { metadata?: { purchase_id?: unknown } } } | null;
      const data = body?.data;
      reply.purchaseId ??= asPurchaseId(data?.id) ?? (response.status === 503 ? asPurchaseId(body?.error?.metadata?.purchase_id) : undefined);
      if (data && asPurchaseId(data.id) === reply.purchaseId) {
        if (typeof data.status === "string" && /^[a-z_]{1,40}$/.test(data.status)) reply.sellerStatus = data.status;
        if (typeof data.credit_amount_usd === "string") reply.creditsUsd = data.credit_amount_usd;
        if (typeof data.total_charged_usd === "string") reply.totalUsd = data.total_charged_usd;
      }
    }
  } catch { /* no readable body: the status and headers still count */ }
  return reply;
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
  const recordDir = options.recordDir ?? defaultTopupDir();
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

  const get = (purchase: string): TopupRecord | undefined => store.read().find((r) => r.purchase === purchase);

  /** Change one record under the lock. `edit` sees the current state, not the caller's copy. */
  const change = (purchase: string, edit: (r: TopupRecord, all: TopupRecord[]) => void): Promise<TopupRecord> =>
    store.update((all) => {
      const r = all.find((x) => x.purchase === purchase);
      if (!r) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${purchase} is recorded`);
      edit(r, all);
      r.updatedAt = now();
      return structuredClone(r);
    });

  /** Back to "quoted": only for a purchase whose wallet certainly signed nothing. */
  const unclaim = (purchase: string, challengeId: string) =>
    store.update((all) => {
      const at = all.findIndex((r) => r.purchase === purchase);
      const r = all[at];
      if (!r || !isUnresolved(r) || r.challengeId !== challengeId || r.purchaseId) return;
      all[at] = { purchase, creditsUsd: r.creditsUsd, idempotencyKey: r.idempotencyKey, status: "quoted", createdAt: r.createdAt, updatedAt: now() };
    });

  /** Once signing may have happened, every failure must say so. */
  const afterSigning = async <T>(purchase: string, step: () => Promise<T>): Promise<T> => {
    try { return await step(); }
    catch (err) {
      if (err instanceof TopupError && err.mayHavePaid) throw err;
      throw new TopupError("RECORD_UNAVAILABLE", `the record of top-up ${purchase} could not be updated; it may have been paid, so check it and do not buy again`, { mayHavePaid: true, purchase });
    }
  };

  const authorization = async (): Promise<string> => {
    const key = typeof options.managementKey === "function" ? await options.managementKey() : options.managementKey;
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

  /** Fold one seller answer into the record. Only ever moves a purchase forward. */
  const applyReply = (r: TopupRecord, reply: Reply | undefined): void => {
    if (!isUnresolved(r)) return;
    const stop = (reason: string) => { r.status = "needs_human"; r.reason = reason; };
    if (reply?.purchaseId && r.purchaseId && reply.purchaseId !== r.purchaseId) return stop("the seller answered with a different purchase id");
    if (reply?.purchaseId) r.purchaseId = reply.purchaseId;
    if (reply?.reference) r.paymentReference ??= reply.reference;
    if (reply?.sellerStatus) r.sellerStatus = reply.sellerStatus;
    if (reply?.sellerStatus === "credited") {
      if (microOrUndefined(reply.creditsUsd) !== toMicroUsd(r.creditsUsd)) return stop("the seller credited a different amount than was asked for");
      r.status = "credited";
      delete r.reason;
      return;
    }
    if (reply?.sellerStatus === "failed") return stop("the seller reports the payment failed; check the wallet for a transfer to the recipient before buying again");
    const age = now() - (r.signingAt ?? r.createdAt);
    const unseen = !r.purchaseId || r.sellerStatus === undefined || r.sellerStatus === "awaiting_payment";
    if (unseen && age >= UNSEEN_MS) stop("the seller has seen no payment after 10 minutes; check the wallet for a transfer to the recipient");
    else if (age >= UNCONFIRMED_MS) stop("the payment is still not confirmed after 30 minutes; contact the seller with the purchase id");
  };

  /** Ask the seller, never paying, until the purchase settles or the wait runs out. */
  const confirm = async (start: TopupRecord, auth: string, wait: number, signedNow: boolean): Promise<TopupResult> => {
    let r = start;
    const deadline = now() + wait;
    while (isUnresolved(r)) {
      // Without an id, resend the same request with no payment: OpenRouter answers 202 once it has
      // seen the transfer. After a day the key no longer maps to this purchase, so do not resend.
      const reply = r.purchaseId
        ? await request(`${OPENROUTER_PURCHASES_URL}/${r.purchaseId}`, { method: "GET", headers: { Authorization: auth } })
        : now() - (r.signingAt ?? 0) < DAY_MS ? await post(r, auth) : undefined;
      const { purchase } = r;
      r = await afterSigning(purchase, () => change(purchase, (current) => applyReply(current, reply)));
      if (r.status !== "paying" || now() + pollMs > deadline) break;
      await sleep(pollMs);
    }
    return view(r, signedNow);
  };

  /** One unpaid request, and the single challenge we are willing to pay. Nothing here can move money. */
  const quote = async (r: TopupRecord, auth: string): Promise<{ record: TopupRecord; offer?: ParsedPaymentChallenge }> => {
    const reply = await post(r, auth);
    if (reply?.status === 202) {
      // Paid under this key by something other than this record, e.g. a restored backup. Follow it; never pay.
      const record = await change(r.purchase, (current, all) => {
        if (current.status !== "quoted") return;
        refuseIfBlocked(all, r.purchase);
        current.status = "paying";
        current.signingAt = now();
        current.totalMicro = (microOrUndefined(reply.totalUsd) ?? capMicro).toString();
        applyReply(current, reply);
      });
      return { record };
    }
    if (reply?.status === 409) {
      // Nothing was ever signed for this record, so a new key is safe. Any later 409 is not handled here.
      await change(r.purchase, (current) => {
        if (current.status === "quoted" && current.idempotencyKey === r.idempotencyKey) current.idempotencyKey = randomUUID();
      });
      throw new TopupError("QUOTE_CHANGED", "the seller's price changed; nothing was paid, call buy again for a new quote");
    }
    if (reply?.status !== 402) {
      throw new TopupError("QUOTE_FAILED", `no quote from OpenRouter (${reply ? `HTTP ${reply.status}` : "no answer"}); nothing was paid`);
    }
    const offer = reply.challenges.find(({ challenge: c }) =>
      c.method === "tempo" && c.intent === "charge" && typeof c.request.currency === "string" && c.request.currency.toLowerCase() === asset);
    if (!offer) throw new TopupError("NO_SUPPORTED_OFFER", `OpenRouter did not offer ${options.token ?? "OUSD"} on Tempo for this purchase; nothing was paid`);
    return { record: r, offer };
  };

  /** Every check that can refuse, all before the wallet is involved. */
  const approve = async (r: TopupRecord, challenge: MppChallenge) => {
    const intent = mppTempoChargeToIntent(challenge, { now: now() });
    if (intent.network !== TEMPO_MAINNET) throw new TopupError("NO_SUPPORTED_OFFER", `the offer is on ${intent.network}, not Tempo mainnet; nothing was paid`);
    if (!challenge.expires || Date.parse(challenge.expires) - now() < MIN_CHALLENGE_LIFE_MS) {
      throw new TopupError("QUOTE_FAILED", "the quote has no expiry or is about to expire; nothing was paid");
    }
    const total = toMicroUsd(intent.amount);
    if (total < toMicroUsd(r.creditsUsd)) throw new TopupError("QUOTE_FAILED", "the quoted total is less than the credits asked for; nothing was paid");
    if (total > capMicro) {
      throw new TopupError("OVER_PURCHASE_CAP", `the total is $${intent.amount}, over the $${options.maxTotalUsd} limit; nothing was paid`);
    }
    const { decision, disposition } = await evaluateTwzrdMppChallenge(challenge, gate);
    if (disposition === "block") throw new TopupError("BLOCKED", `refused by policy: ${decision.reasonCodes.join(", ")}; nothing was paid`);
    return { intent, total, decisionId: decision.decisionId };
  };

  const buy: OpenRouterTopup["buy"] = async (input) => {
    assertTopupName("purchase", input?.purchase);
    const purchase = input.purchase;
    const creditsUsd = creditsText(input.creditsUsd);
    if (toMicroUsd(creditsUsd) > capMicro) throw new TopupError("OVER_PURCHASE_CAP", `$${creditsUsd} of credits is over the $${options.maxTotalUsd} limit`);
    const auth = await authorization();

    let record = await store.update((all) => {
      const known = all.find((r) => r.purchase === purchase);
      if (known) {
        if (known.creditsUsd !== creditsUsd) {
          throw new TopupError("PURCHASE_NAME_REUSED", `top-up ${purchase} was recorded for $${known.creditsUsd}; use a new name for a different purchase`, { mayHavePaid: isUnresolved(known) });
        }
        if (known.status === "quoted") refuseIfBlocked(all, purchase);
        return structuredClone(known);
      }
      refuseIfBlocked(all, purchase);
      const created: TopupRecord = { purchase, creditsUsd, idempotencyKey: randomUUID(), status: "quoted", createdAt: now(), updatedAt: now() };
      all.push(created);
      return structuredClone(created);
    });
    if (record.status !== "quoted") return confirm(record, auth, waitMs, false);

    const quoted = await quote(record, auth);
    record = quoted.record;
    if (!quoted.offer) return confirm(record, auth, waitMs, false);
    const { challenge, raw } = quoted.offer;

    let approved: Awaited<ReturnType<typeof approve>>;
    try { approved = await approve(record, challenge); }
    catch (err) {
      if (err instanceof TwzrdMppBlockError) throw new TopupError("BLOCKED", `${err.reasonCodes?.join(", ") || err.code}: the offer was refused; nothing was paid`);
      throw err;
    }

    // The claim. Exactly one caller can take a purchase from "quoted" to "paying", and it is on
    // disk before the wallet is asked for anything.
    const quotedKey = record.idempotencyKey;
    let claimed = false;
    record = await change(purchase, (r, all) => {
      if (r.status !== "quoted" || r.idempotencyKey !== quotedKey) return;
      refuseIfBlocked(all, purchase);
      const since = now() - DAY_MS;
      const spent = all.reduce((sum, x) => x.signingAt !== undefined && x.signingAt > since && x.status !== "closed_not_paid" ? sum + BigInt(x.totalMicro ?? "0") : sum, 0n);
      if (spent + approved.total > dayCapMicro) {
        throw new TopupError("OVER_DAILY_CAP", `$${fromMicroUsd(spent)} was already spent in 24 hours and this costs $${approved.intent.amount}, over the $${options.maxPerDayUsd} daily limit; nothing was paid`);
      }
      Object.assign(r, {
        status: "paying", signingAt: now(), totalMicro: approved.total.toString(), challengeId: challenge.id,
        recipient: approved.intent.payTo, asset, network: TEMPO_MAINNET, decisionId: approved.decisionId,
      });
      claimed = true;
    });
    if (!claimed) return record.status === "quoted" ? view(record) : confirm(record, auth, waitMs, false);

    // Last look: a .kill or .pause that landed while the claim was written still stops it.
    try { await refuseOnMppSentinel(challenge, gate); }
    catch (err) {
      await unclaim(purchase, challenge.id);
      const why = err instanceof TwzrdMppBlockError ? err.reasonCodes?.join(", ") || err.code : "stop check failed";
      throw new TopupError("BLOCKED", `${why}: refused before signing; nothing was paid`);
    }

    let credential: string;
    try {
      credential = await options.pay({
        challenge: structuredClone(challenge),
        response: new Response(null, { status: 402, headers: { "WWW-Authenticate": raw } }),
      });
      assertCredential(credential, challenge);
    } catch (err) {
      if (err instanceof TopupNotSignedError) {
        await unclaim(purchase, challenge.id);
        throw new TopupError("NOT_SIGNED", "the wallet signed nothing; nothing was paid, and this purchase can be tried again");
      }
      // The wallet failed without saying it signed nothing. Some wallets send the transfer themselves.
      return view(await afterSigning(purchase, () => change(purchase, (r) => {
        if (r.status !== "paying") return;
        r.status = "needs_human";
        r.reason = "the wallet failed while paying; check it for a transfer to the recipient before buying again";
      })), true);
    }

    const reply = await post(record, auth, credential);
    record = await afterSigning(purchase, () => change(purchase, (r) => applyReply(r, reply)));
    if (!isUnresolved(record) || waitMs <= 0) return view(record, true);
    if (!record.purchaseId) await sleep(Math.min(pollMs, waitMs));
    return confirm(record, auth, waitMs, true);
  };

  return {
    buy,
    async check(purchase) {
      assertTopupName("purchase", purchase);
      const record = get(purchase);
      if (!record) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${purchase} is recorded`);
      return isUnresolved(record) ? confirm(record, await authorization(), 0, false) : view(record);
    },
    list: () => store.read().map((r) => view(r)),
  };
}

/** The credential must answer the approved challenge, unchanged. Anything else is not sent. */
function assertCredential(credential: unknown, challenge: MppChallenge): asserts credential is string {
  const m = typeof credential === "string" && credential.length <= MAX_BODY ? /^Payment ([A-Za-z0-9_\-+/=]+)$/.exec(credential) : null;
  let echoed: { id?: unknown; realm?: unknown; method?: unknown; intent?: unknown; request?: unknown } | undefined;
  try {
    echoed = (JSON.parse(Buffer.from(m?.[1] ?? "", "base64url").toString("utf8")) as { challenge?: typeof echoed }).challenge;
    const request = typeof echoed?.request === "string" ? JSON.parse(Buffer.from(echoed.request, "base64url").toString("utf8")) : undefined;
    if (echoed?.id === challenge.id && echoed.realm === challenge.realm && echoed.method === challenge.method && echoed.intent === challenge.intent &&
      canonicalJson(request) === canonicalJson(challenge.request)) return;
  } catch { /* unreadable */ }
  throw new Error("the wallet returned a credential for a different payment");
}

/**
 * A person's answer for a purchase the seller could not confirm. Not on the object
 * an agent is given: whoever calls this vouches that they looked at the wallet.
 */
export async function closeTopup(input: {
  purchase: string; outcome: "paid" | "not_paid"; note: string; account?: string; recordDir?: string; now?: () => number;
}): Promise<TopupResult> {
  assertTopupName("purchase", input.purchase);
  if (input.outcome !== "paid" && input.outcome !== "not_paid") throw new TopupError("INVALID_REQUEST", 'outcome must be "paid" or "not_paid"');
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) : "";
  if (!note) throw new TopupError("INVALID_REQUEST", "say how it was checked, for example the transaction hash or \"no transfer in the wallet\"");
  const now = input.now ?? Date.now;
  return openTopupStore({ dir: input.recordDir, account: input.account }).update((all) => {
    const r = all.find((x) => x.purchase === input.purchase);
    if (!r) throw new TopupError("UNKNOWN_PURCHASE", `no top-up named ${input.purchase} is recorded`);
    if (!isUnresolved(r)) throw new TopupError("INVALID_REQUEST", `top-up ${r.purchase} is ${r.status}; there is nothing to close`);
    if (input.outcome === "not_paid" && now() - (r.signingAt ?? now()) < UNSEEN_MS) {
      throw new TopupError("TOO_EARLY_TO_CLOSE", "a signed payment can still arrive; wait 10 minutes from signing before closing it as not paid", { mayHavePaid: true });
    }
    r.status = input.outcome === "paid" ? "closed_paid" : "closed_not_paid";
    r.note = note;
    r.updatedAt = now();
    return view(r);
  });
}

export { TopupError } from "./topup-store.js";
export type { TopupErrorCode } from "./topup-store.js";
