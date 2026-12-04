/**
 * Loopback proof of the validity-window hole and of the 0.29.0 cap, on the
 * real createBuyerFetch seat, the real file spend ledger and a real EIP-712
 * TransferWithAuthorization (EIP-3009) signature from a throwaway key made in
 * this test. No network: every fetch is a local stub.
 *
 * Clock: createBuyerFetch reads Date.now() itself (it takes no injectable
 * clock), so the node:test mock timers fake Date only; real timers keep
 * running. The existing buyer-fetch tests use neither a clock option nor mock
 * timers.
 *
 * Signer: @x402/evm is not installed in this checkout. `eip3009Scheme` builds
 * the authorization the way @x402/evm 2.29.0's exact client does
 * (src/exact/client/eip3009.ts: validAfter "0", validBefore =
 * floor(Date.now() / 1000) + maxTimeoutSeconds, EIP-712 domain
 * { name, version, chainId, verifyingContract: asset }) and signs it with
 * secp256k1 from @noble/curves. The test recovers the signer from each
 * signature to show it is a valid authorization from the throwaway key.
 *
 * Phases: 1 is the legacy behavior, kept on a hold_signed row with no expiry
 * (what a 0.28.x writer records): the hourly cap frees a signed hold after an
 * hour while its authorization is still settleable. 2 is the default cap.
 * 3 raises the cap on the current writer, where a signed hold records its
 * authorization's validBefore and counts until then. With `settle`, the seller
 * answers each payment with a settlement header claiming success, which commits
 * the hold; the commit keeps the expiry, since the claim is the seller's word.
 *
 * Run: npx tsx --test test/max-validity-hole-loopback.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import type { PaymentRequired, PaymentRequirements, SchemeNetworkClient } from "@x402/core/types";
import { x402Client } from "@x402/fetch";
import { keccak256 } from "js-sha3";
import { BuyerFetchBlockedError, createBuyerFetch } from "../src/buyer-fetch.js";
import { MAX_VALIDITY_WINDOW_REFUSED } from "../src/payto.js";
import { sharedFileSpendLedger } from "../src/spend-ledger-file.js";

const NETWORK = "eip155:8453";
const CHAIN_ID = 8453n;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const URL = "https://merchant.example/paid";
const AMOUNT = "5000"; // 0.005 USDC
const HOURLY_CAP = "0.005"; // exactly one payment
const YEAR = 31_536_000;
const HOUR_MS = 3_600_000;
// A whole second, so Date.now() / 1000 is exact.
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);

/* ------------------------------------------------------------------ */
/* EIP-3009 signing with a throwaway key                                 */
/* ------------------------------------------------------------------ */

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const keccak = (...parts: Uint8Array[]) => new Uint8Array(keccak256.arrayBuffer(Buffer.concat(parts)));
const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
const word = (n: bigint) => new Uint8Array(Buffer.from(n.toString(16).padStart(64, "0"), "hex"));
const addressWord = (a: string) => new Uint8Array(Buffer.from(a.slice(2).toLowerCase().padStart(64, "0"), "hex"));
const addressOf = (uncompressed: Uint8Array) => `0x${hex(keccak(uncompressed.slice(1)).slice(12))}`;

const DOMAIN_TYPEHASH = keccak(utf8("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
const TRANSFER_TYPEHASH = keccak(utf8(
  "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
));

type Authorization = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };

function digestOf(auth: Authorization, req: PaymentRequirements): Uint8Array {
  const extra = req.extra as { name: string; version: string };
  const domain = keccak(DOMAIN_TYPEHASH, keccak(utf8(extra.name)), keccak(utf8(extra.version)), word(CHAIN_ID), addressWord(req.asset));
  const struct = keccak(
    TRANSFER_TYPEHASH, addressWord(auth.from), addressWord(auth.to), word(BigInt(auth.value)),
    word(BigInt(auth.validAfter)), word(BigInt(auth.validBefore)), new Uint8Array(Buffer.from(auth.nonce.slice(2), "hex")),
  );
  return keccak(new Uint8Array([0x19, 0x01]), domain, struct);
}

/**
 * `opaque`: the payload carries the signature but no readable authorization (as a payer's own
 * format would). `beforeSign`: runs after the reservation, before the authorization is built
 * (a test moves the clock there to model time spent between reserve and sign).
 */
type SchemeOptions = { opaque?: boolean; beforeSign?: () => void };
function eip3009Scheme(secretKey: Uint8Array, signed: Array<{ auth: Authorization; signature: string; req: PaymentRequirements }>, opts: SchemeOptions = {}): SchemeNetworkClient {
  const from = addressOf(secp256k1.getPublicKey(secretKey, false));
  return {
    scheme: "exact",
    async createPaymentPayload(x402Version: number, req: PaymentRequirements) {
      opts.beforeSign?.();
      const now = Math.floor(Date.now() / 1000);
      const auth: Authorization = {
        from,
        to: req.payTo,
        value: req.amount,
        validAfter: "0",
        validBefore: String(now + req.maxTimeoutSeconds),
        nonce: `0x${hex(secp256k1.utils.randomPrivateKey())}`,
      };
      const sig = secp256k1.sign(digestOf(auth, req), secretKey);
      const signature = `0x${hex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}`;
      signed.push({ auth, signature, req });
      return { x402Version, payload: opts.opaque ? { signature, transfer: "opaque" } : { authorization: auth, signature } };
    },
  };
}

function recoveredSigner(auth: Authorization, signature: string, req: PaymentRequirements): string {
  const raw = Buffer.from(signature.slice(2), "hex");
  const sig = secp256k1.Signature.fromCompact(new Uint8Array(raw.subarray(0, 64))).addRecoveryBit(raw[64] - 27);
  return addressOf(sig.recoverPublicKey(digestOf(auth, req)).toRawBytes(false));
}

/* ------------------------------------------------------------------ */
/* The buyer seat on loopback                                            */
/* ------------------------------------------------------------------ */

/**
 * `extra`: the offer's extra (default: the USDC EIP-712 domain fields).
 * `settle`: the seller answers a payment with a PAYMENT-RESPONSE claiming success and a fresh
 * transaction (nothing settles: the claim is all the buyer sees).
 */
function buyer(maxTimeoutSeconds: number, maxValidityWindowSeconds?: number, opts: SchemeOptions & { extra?: Record<string, unknown>; settle?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-maxvalidity-loopback-"));
  const spendLedgerFile = join(dir, "spend.jsonl");
  const secretKey = secp256k1.utils.randomPrivateKey(); // throwaway, never funded, never written to disk
  const signed: Array<{ auth: Authorization; signature: string; req: PaymentRequirements }> = [];
  const client = new x402Client();
  client.setSpendControls(false);
  client.register(NETWORK, eip3009Scheme(secretKey, signed, opts));
  const offer: PaymentRequirements = {
    scheme: "exact", network: NETWORK, asset: USDC, amount: AMOUNT, payTo: SELLER,
    maxTimeoutSeconds, extra: opts.extra ?? { name: "USD Coin", version: "2" },
  };
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [offer] };
  const outside: string[] = [];
  let claims = 0;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("/v1/intel/preflight")) {
      return Response.json({ readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, recommended_cap_usdc: 1 } });
    }
    if (request.url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    if (!request.url.startsWith(URL)) outside.push(request.url);
    // The seller: 402 until the request carries a payment, then 200.
    if (request.headers.has("payment-signature")) {
      if (!opts.settle) return Response.json({ ok: true });
      const claim = { success: true, transaction: `0x${String(++claims).padStart(64, "0")}`, network: NETWORK };
      return Response.json({ ok: true }, { headers: { "payment-response": Buffer.from(JSON.stringify(claim)).toString("base64") } });
    }
    return new Response(null, {
      status: 402,
      headers: { "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64") },
    });
  };
  const pay = createBuyerFetch({
    client,
    maxPricePerCall: "0.01",
    hourlyBudgetCap: HOURLY_CAP,
    allowedRecipients: [SELLER],
    decisionFile: join(dir, "decisions.jsonl"),
    spendLedgerFile,
    intelTimeoutMs: 1_000,
    fetch: transport,
    ...(maxValidityWindowSeconds === undefined ? {} : { maxValidityWindowSeconds }),
  });
  /** Reserve times of the holds on the real ledger file, in order. */
  const holdTimes = () => readFileSync(spendLedgerFile, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { at: number; type?: string; hold_id?: string })
    .filter((row) => row.type === "hold")
    .map((row) => row.at);
  /** expires_at of each hold_signed row on the real ledger file, in order (undefined: none recorded). */
  const signedExpiries = () => readFileSync(spendLedgerFile, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { type?: string; expires_at?: number })
    .filter((row) => row.type === "hold_signed")
    .map((row) => row.expires_at);
  /** Times of the commit rows on the real ledger file, in order. */
  const commitTimes = () => readFileSync(spendLedgerFile, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { at: number; type?: string })
    .filter((row) => row.type === "commit")
    .map((row) => row.at);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { pay, signed, holdTimes, signedExpiries, commitTimes, spendLedgerFile, outside, cleanup, from: addressOf(secp256k1.getPublicKey(secretKey, false)) };
}

const seconds = (ms: number) => BigInt(ms / 1000);

/** Any request that reaches the real global fetch fails the test: everything runs on loopback stubs. */
function noNetwork(t: { mock: { method: (obj: object, name: string, impl: () => never) => unknown } }) {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("network access in a loopback test");
  });
}

test("phase 1, legacy behavior (hold_signed with no expiry, as 0.28.x writes), cap raised: the hourly cap lets a second one-year authorization through while the first is still settleable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const b = buyer(YEAR, Number.MAX_SAFE_INTEGER);
  // A 0.28.x writer: buyer-fetch passes each authorization's expiry, and this
  // drops it before the ledger records the signed hold. createBuyerFetch holds
  // this same cached instance (sharedFileSpendLedger is keyed by path).
  const ledger = sharedFileSpendLedger(b.spendLedgerFile);
  const markSigned = ledger.markSignedAsync;
  const dropped: Array<number | undefined> = [];
  t.mock.method(ledger, "markSignedAsync", (holdId: string, expiresAt?: number) => {
    dropped.push(expiresAt);
    return markSigned(holdId);
  });
  try {
    // t = 0: payment 1 signs.
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    const first = b.signed[0];
    assert.equal(first.auth.validAfter, "0");
    assert.equal(first.auth.validBefore, String(seconds(T0) + BigInt(YEAR)));
    assert.equal(first.auth.value, AMOUNT);
    assert.equal(recoveredSigner(first.auth, first.signature, first.req), b.from, "a valid EIP-3009 signature from the throwaway key");
    assert.notEqual(recoveredSigner({ ...first.auth, validBefore: "1" }, first.signature, first.req), b.from, "the signature covers validBefore");

    // t = 30 min: the hourly cap still holds payment 1, so payment 2 refuses.
    t.mock.timers.setTime(T0 + 30 * 60_000);
    await assert.rejects(b.pay(URL), (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded");
    assert.equal(b.signed.length, 1);

    // t = 61 min: payment 1's hold has left the hourly window, so payment 2 signs.
    const t61 = T0 + 61 * 60_000;
    t.mock.timers.setTime(t61);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    const second = b.signed[1];
    assert.equal(second.auth.validBefore, String(seconds(t61) + BigInt(YEAR)));
    assert.equal(recoveredSigner(second.auth, second.signature, second.req), b.from);

    // The ledger: hold 1 was reserved at t = 0 and stopped counting at t = 60 min.
    assert.deepEqual(b.holdTimes(), [T0, t61]);
    assert.ok(T0 + HOUR_MS < t61, "hold 1 is outside the hourly window");

    // The hole: authorization 1 is still settleable at t = 61 min (for another
    // 364 days and 23 hours), so two authorizations, each the whole hourly cap,
    // are collectable at the same moment.
    assert.ok(BigInt(first.auth.validBefore) > seconds(t61), "authorization 1 outlives its hold");
    assert.equal(BigInt(first.auth.validBefore) - seconds(t61), BigInt(YEAR - 61 * 60));
    const live = b.signed.filter((s) => BigInt(s.auth.validBefore) > seconds(t61));
    assert.equal(live.length, 2);
    assert.equal(live.reduce((sum, s) => sum + BigInt(s.auth.value), 0n), 10_000n, "2x the hourly cap is settleable at once");
    assert.deepEqual(b.outside, [], "no request left loopback");

    // Why this is the legacy case: buyer-fetch handed over each validBefore (in ms),
    // and the 0.28.x-shaped ledger recorded neither.
    assert.deepEqual(dropped, [Number(seconds(T0) + BigInt(YEAR)) * 1000, Number(seconds(t61) + BigInt(YEAR)) * 1000]);
    assert.deepEqual(b.signedExpiries(), [undefined, undefined], "no hold_signed row carries an expiry");
  } finally {
    b.cleanup();
  }
});

test("phase 2, default cap: the one-year offer refuses with zero signatures; a 300 s authorization expires before its hold leaves the hourly window", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const year = buyer(YEAR);
  try {
    await assert.rejects(year.pay(URL), (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === MAX_VALIDITY_WINDOW_REFUSED);
    assert.equal(year.signed.length, 0, "zero signatures");
  } finally {
    year.cleanup();
  }

  const b = buyer(300);
  try {
    // t = 0: signs, valid until t + 300 s.
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    const first = b.signed[0];
    assert.equal(recoveredSigner(first.auth, first.signature, first.req), b.from);
    const [reservedAt] = b.holdTimes();
    assert.equal(reservedAt, T0, "the hold is reserved at t = 0");
    assert.equal(first.auth.validBefore, String(seconds(T0) + 300n));
    // validBefore (T0 + 300 s) is at or before the moment the hold leaves the
    // hourly window (reserve time + 1 h = T0 + 3600 s).
    assert.ok(BigInt(first.auth.validBefore) <= seconds(reservedAt + HOUR_MS));
    assert.equal(seconds(reservedAt + HOUR_MS) - BigInt(first.auth.validBefore), 3_300n);

    // t = 61 min: payment 2 signs, and authorization 1 has been expired for 56 minutes,
    // so at most one hourly cap is settleable at any moment.
    const t61 = T0 + 61 * 60_000;
    t.mock.timers.setTime(t61);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    assert.ok(BigInt(first.auth.validBefore) < seconds(t61));
    assert.equal(seconds(t61) - BigInt(first.auth.validBefore), 3_360n);
    assert.equal(b.signed.filter((s) => BigInt(s.auth.validBefore) > seconds(t61)).length, 1);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

test("phase 3, cap raised: a signed hold counts until its authorization's validBefore, so a one-year authorization holds the hourly cap for the year", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const b = buyer(YEAR, Number.MAX_SAFE_INTEGER);
  const refusedOverCap = (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded";
  try {
    // t = 0: payment 1 signs, valid for a year.
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    const first = b.signed[0];
    const validBefore = seconds(T0) + BigInt(YEAR);
    assert.equal(first.auth.validBefore, String(validBefore));
    assert.equal(recoveredSigner(first.auth, first.signature, first.req), b.from);
    // The ledger records validBefore, read from the signed payload, in ms.
    assert.deepEqual(b.signedExpiries(), [Number(validBefore) * 1000]);

    // t = 61 min: hold 1 has left its hourly window, but authorization 1 is still
    // settleable, so payment 2 refuses.
    t.mock.timers.setTime(T0 + 61 * 60_000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 1, "no second signature at 61 min");

    // validBefore - 1 s: still settleable, still refused.
    t.mock.timers.setTime(Number(validBefore - 1n) * 1000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 1, "no second signature a second before validBefore");

    // validBefore + 1 s: authorization 1 can no longer settle, so payment 2 signs.
    const after = Number(validBefore + 1n) * 1000;
    t.mock.timers.setTime(after);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    const second = b.signed[1];
    assert.equal(second.auth.validBefore, String(seconds(after) + BigInt(YEAR)));
    assert.equal(recoveredSigner(second.auth, second.signature, second.req), b.from);

    // At most one hourly cap is settleable at any moment, and the refused attempts reserved nothing.
    assert.equal(b.signed.filter((s) => BigInt(s.auth.validBefore) > seconds(after)).length, 1);
    assert.deepEqual(b.holdTimes(), [T0, after]);
    assert.deepEqual(b.signedExpiries(), [Number(validBefore) * 1000, Number(seconds(after) + BigInt(YEAR)) * 1000]);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

test("phase 3, a seller that claims settlement: its success header commits the hold, and the commit still counts until validBefore, so payment 2 at 61 minutes refuses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const b = buyer(YEAR, Number.MAX_SAFE_INTEGER, { settle: true });
  const refusedOverCap = (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded";
  try {
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    const validBefore = seconds(T0) + BigInt(YEAR);
    assert.equal(b.signed[0].auth.validBefore, String(validBefore));
    assert.deepEqual(b.commitTimes(), [T0], "the claim committed hold 1 at t = 0");

    // t = 61 min: the commit's hour is over, but nothing proves authorization 1 settled,
    // and it can still be collected for a year, so payment 2 refuses.
    t.mock.timers.setTime(T0 + 61 * 60_000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    t.mock.timers.setTime(Number(validBefore - 1n) * 1000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 1, "no second signature before validBefore");

    const after = Number(validBefore + 1n) * 1000;
    t.mock.timers.setTime(after);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    assert.deepEqual(b.commitTimes(), [T0, after]);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

test("default cap, a seller that claims settlement: the commit counts for its hour, so payment 2 at 61 minutes signs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const b = buyer(300, undefined, { settle: true });
  const refusedOverCap = (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded";
  try {
    assert.equal((await b.pay(URL)).status, 200);
    assert.deepEqual(b.commitTimes(), [T0]);
    t.mock.timers.setTime(T0 + 30 * 60_000);
    await assert.rejects(b.pay(URL), refusedOverCap, "the commit's hour still counts");
    t.mock.timers.setTime(T0 + 61 * 60_000);
    assert.equal((await b.pay(URL)).status, 200, "a 300 s authorization expired long before the hour ended");
    assert.equal(b.signed.length, 2);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

test("phase 3, fallback: a payment that names no validBefore holds until the signing clock + maxTimeoutSeconds, counting time spent between reserve and sign", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const TWO_HOURS = 7_200;
  let signDelay = 0;
  const b = buyer(TWO_HOURS, Number.MAX_SAFE_INTEGER, {
    opaque: true,
    beforeSign: () => { if (signDelay > 0) t.mock.timers.setTime(Date.now() + signDelay); },
  });
  const refusedOverCap = (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded";
  try {
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    assert.equal(b.signed[0].auth.validBefore, String(seconds(T0) + BigInt(TWO_HOURS)), "the signer still bounded it");
    const [reservedAt] = b.holdTimes();
    assert.deepEqual(b.signedExpiries(), [reservedAt + TWO_HOURS * 1000], "signing time (the clock has not moved since the reserve) + maxTimeoutSeconds, in ms");

    t.mock.timers.setTime(T0 + 61 * 60_000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    t.mock.timers.setTime(reservedAt + TWO_HOURS * 1000 - 1);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 1);

    // Payment 2 spends ten minutes between its reservation and its signature
    // (a slow approval or signer). The fallback counts from the signing clock.
    const SIGN_DELAY = 10 * 60_000;
    signDelay = SIGN_DELAY;
    t.mock.timers.setTime(reservedAt + TWO_HOURS * 1000 + 1_000);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    assert.deepEqual(b.outside, [], "no request left loopback");
    signDelay = 0;

    const reserve2 = reservedAt + TWO_HOURS * 1000 + 1_000;
    const signedAt2 = reserve2 + SIGN_DELAY;
    assert.equal(b.holdTimes()[1], reserve2, "hold 2 was reserved before the delay");
    assert.equal(b.signed[1].auth.validBefore, String(seconds(signedAt2) + BigInt(TWO_HOURS)), "the signer built its validBefore after the delay");
    const expiry2 = b.signedExpiries()[1];
    assert.ok(expiry2 !== undefined && expiry2 >= signedAt2 + TWO_HOURS * 1000, "the expiry is at least the signing time plus the window");
    assert.equal(expiry2, signedAt2 + TWO_HOURS * 1000);

    // Past reserve time + window but before signing time + window, authorization 2
    // can still settle, so payment 3 refuses; after it, payment 3 signs.
    t.mock.timers.setTime(reserve2 + TWO_HOURS * 1000 + 1_000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    t.mock.timers.setTime(expiry2 - 1);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 2);
    t.mock.timers.setTime(expiry2 + 1_000);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 3);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

/** A Circle Gateway batching offer passes gatewayBatchRefusal: allowlisted wallet contract, version 1. */
const GATEWAY_EXTRA = { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee" };
const WEEK = 7 * 86_400;

test("Gateway batching, default cap: a 7-day validBefore holds only until signing time + 300 s, so payment 2 at 61 minutes signs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const SIGN_DELAY = 5_000;
  let signDelay = SIGN_DELAY;
  const b = buyer(WEEK, undefined, {
    extra: GATEWAY_EXTRA,
    beforeSign: () => { if (signDelay > 0) t.mock.timers.setTime(Date.now() + signDelay); },
  });
  const refusedOverCap = (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded";
  try {
    // t = 0: the validity-window cap exempts Gateway batching, so the 7-day offer signs.
    assert.equal((await b.pay(URL)).status, 200);
    signDelay = 0;
    assert.equal(b.signed.length, 1);
    const first = b.signed[0];
    const signedAt = T0 + SIGN_DELAY;
    assert.equal(first.auth.validBefore, String(seconds(signedAt) + BigInt(WEEK)), "authorization 1 is settleable for 7 days");
    assert.equal(recoveredSigner(first.auth, first.signature, first.req), b.from);
    assert.deepEqual(b.holdTimes(), [T0]);
    assert.deepEqual(b.signedExpiries(), [signedAt + 300_000], "the recorded expiry is signing time + 300 s, not validBefore");

    // t = 30 min: the hour still counts.
    t.mock.timers.setTime(T0 + 30 * 60_000);
    await assert.rejects(b.pay(URL), refusedOverCap);
    assert.equal(b.signed.length, 1);

    // t = 61 min: no multi-day lockout.
    const t61 = T0 + 61 * 60_000;
    t.mock.timers.setTime(t61);
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 2);
    assert.deepEqual(b.signedExpiries(), [signedAt + 300_000, t61 + 300_000]);
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});

test("phase 3, cap raised to 1e12: signing time + 1e12 s is later than a one-year validBefore, so payment 2 at 61 minutes still refuses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  noNetwork(t);
  const b = buyer(YEAR, 1e12);
  try {
    assert.equal((await b.pay(URL)).status, 200);
    assert.equal(b.signed.length, 1);
    const validBefore = seconds(T0) + BigInt(YEAR);
    assert.equal(b.signed[0].auth.validBefore, String(validBefore));
    assert.deepEqual(b.signedExpiries(), [Number(validBefore) * 1000], "validBefore is the earlier of the two");

    t.mock.timers.setTime(T0 + 61 * 60_000);
    await assert.rejects(b.pay(URL), (err: unknown) => err instanceof BuyerFetchBlockedError && err.reason === "hourly_budget_exceeded");
    assert.equal(b.signed.length, 1, "no second signature");
    assert.deepEqual(b.outside, [], "no request left loopback");
  } finally {
    b.cleanup();
  }
});
