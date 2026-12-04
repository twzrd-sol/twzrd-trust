/**
 * createGuardedX402Fetch keeps a signed hold counted until its authorization's
 * validBefore, on the file spend ledger, with the validity-window cap raised.
 *
 * Loopback only: every fetch is a local stub and the TWZRD evaluator is off.
 * The payment payloads are unsigned EIP-3009 shapes: the guard reads
 * validBefore from the header and never verifies the signature (the buyer-fetch
 * loopback proof, max-validity-hole-loopback.test.ts, signs for real).
 * Clock: the guard's own `now` option, which also times the reservation.
 *
 * Run: npx tsx --test test/guarded-signed-hold-expiry.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaymentRequired, PaymentRequirements, SchemeNetworkClient } from "@x402/core/types";
import { x402Client } from "@x402/fetch";
import { createGuardedX402Fetch } from "../src/guarded-x402-fetch.js";

const NETWORK = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const URL = "https://merchant.example/paid";
const YEAR = 31_536_000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const overCap = /hourly_budget_exceeded/;

/**
 * `extra`: the offer's extra (default: the USDC EIP-712 domain fields).
 * `defaultCap`: leave maxValidityWindowSeconds at its default (300 s) instead of raising it.
 * `settle`: the seller answers a payment with a PAYMENT-RESPONSE claiming success and a fresh
 * transaction, which commits the hold (nothing settles).
 */
function guardedSeat(t: { after: (fn: () => void) => void }, maxTimeoutSeconds: number, opts: { opaque?: boolean; extra?: Record<string, unknown>; defaultCap?: boolean; settle?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-guarded-expiry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spendLedgerFile = join(dir, "spend.jsonl");
  const state = { now: T0, signDelayMs: 0 };
  const validBefores: number[] = [];
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload(x402Version: number, req: PaymentRequirements) {
      state.now += state.signDelayMs; // time spent between the reservation and the signature
      const validBefore = Math.floor(state.now / 1000) + req.maxTimeoutSeconds;
      validBefores.push(validBefore);
      const authorization = { from: BUYER, to: req.payTo, value: req.amount, validAfter: "0", validBefore: String(validBefore), nonce: `0x${String(validBefores.length).padStart(64, "0")}` };
      return { x402Version, payload: opts.opaque ? { signature: "0x", transfer: "opaque" } : { authorization, signature: "0x" } };
    },
  };
  const client = new x402Client();
  client.setSpendControls(false);
  client.register(NETWORK, scheme);
  const offer: PaymentRequirements = {
    scheme: "exact", network: NETWORK, asset: USDC, amount: "5000", payTo: SELLER,
    maxTimeoutSeconds, extra: opts.extra ?? { name: "USD Coin", version: "2" },
  };
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [offer] };
  const outside: string[] = [];
  let claims = 0;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(URL)) { outside.push(request.url); return new Response(null, { status: 599 }); }
    // The seller: 402 until the request carries a payment, then 200 with no settlement header,
    // so each signed hold stays an open signed hold (with `settle`: a success claim).
    if (request.headers.has("payment-signature")) {
      if (!opts.settle) return Response.json({ ok: true });
      const claim = { success: true, transaction: `0x${String(++claims).padStart(64, "0")}`, network: NETWORK };
      return Response.json({ ok: true }, { headers: { "payment-response": Buffer.from(JSON.stringify(claim)).toString("base64") } });
    }
    return new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64") } });
  };
  const pay = createGuardedX402Fetch({
    client,
    fetch: transport,
    maxPricePerCall: "0.01",
    hourlyBudgetCap: "0.005", // exactly one payment
    ...(opts.defaultCap ? {} : { maxValidityWindowSeconds: Number.MAX_SAFE_INTEGER }), // the cap raised
    spendLedgerFile,
    twzrd: { disabled: true },
    now: () => state.now,
  });
  const rows = () => readFileSync(spendLedgerFile, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { type?: string; at: number; expires_at?: number });
  return {
    pay, state, validBefores, outside,
    holdTimes: () => rows().filter((row) => row.type === "hold").map((row) => row.at),
    signedExpiries: () => rows().filter((row) => row.type === "hold_signed").map((row) => row.expires_at),
    commitTimes: () => rows().filter((row) => row.type === "commit").map((row) => row.at),
  };
}

test("guarded fetch, cap raised: a far-future validBefore keeps the signed hold counted, so payment 2 at 61 minutes refuses", async (t) => {
  const seat = guardedSeat(t, YEAR);
  assert.equal((await seat.pay(URL)).status, 200, "payment 1 signs at t = 0");
  assert.equal(seat.validBefores.length, 1);
  const validBefore = Math.floor(T0 / 1000) + YEAR;
  assert.equal(seat.validBefores[0], validBefore);
  assert.deepEqual(seat.holdTimes(), [T0]);
  assert.deepEqual(seat.signedExpiries(), [validBefore * 1000], "the hold_signed row records validBefore in ms");

  // t = 61 min: hold 1 has left the hourly window; authorization 1 can still settle.
  seat.state.now = T0 + 61 * 60_000;
  await assert.rejects(seat.pay(URL), overCap);
  assert.equal(seat.validBefores.length, 1, "no second signature");

  // validBefore + 1 s: authorization 1 can no longer settle, so payment 2 signs.
  seat.state.now = (validBefore + 1) * 1000;
  assert.equal((await seat.pay(URL)).status, 200);
  assert.equal(seat.validBefores.length, 2);
  assert.deepEqual(seat.holdTimes(), [T0, (validBefore + 1) * 1000], "the refused attempt reserved nothing");
  assert.deepEqual(seat.outside, [], "no request left loopback");
});

test("guarded fetch, cap raised, a seller that claims settlement: the commit still counts until validBefore, so payment 2 at 61 minutes refuses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 }); // the ledger stamps a commit with Date.now()
  const seat = guardedSeat(t, YEAR, { settle: true });
  const setNow = (ms: number) => { seat.state.now = ms; t.mock.timers.setTime(ms); };
  assert.equal((await seat.pay(URL)).status, 200, "payment 1 signs at t = 0");
  const validBefore = Math.floor(T0 / 1000) + YEAR;
  assert.equal(seat.validBefores[0], validBefore);
  assert.deepEqual(seat.commitTimes(), [T0], "the claim committed hold 1");

  setNow(T0 + 61 * 60_000);
  await assert.rejects(seat.pay(URL), overCap);
  setNow(validBefore * 1000 - 1);
  await assert.rejects(seat.pay(URL), overCap);
  assert.equal(seat.validBefores.length, 1, "no second signature before validBefore");

  setNow((validBefore + 1) * 1000);
  assert.equal((await seat.pay(URL)).status, 200);
  assert.equal(seat.validBefores.length, 2);
  assert.deepEqual(seat.commitTimes(), [T0, (validBefore + 1) * 1000]);
  assert.deepEqual(seat.outside, [], "no request left loopback");
});

test("guarded fetch, fallback: a payment that names no validBefore holds until the signing clock + maxTimeoutSeconds", async (t) => {
  const TWO_HOURS = 7_200;
  const seat = guardedSeat(t, TWO_HOURS, { opaque: true });
  const SIGN_DELAY = 10 * 60_000;
  seat.state.signDelayMs = SIGN_DELAY;
  assert.equal((await seat.pay(URL)).status, 200);
  seat.state.signDelayMs = 0;
  const signedAt = T0 + SIGN_DELAY;
  assert.deepEqual(seat.holdTimes(), [T0], "reserved before the delay");
  const [expiry] = seat.signedExpiries();
  assert.ok(expiry !== undefined && expiry >= signedAt + TWO_HOURS * 1000, "the expiry is at least the signing time plus the window");
  assert.equal(expiry, signedAt + TWO_HOURS * 1000);

  seat.state.now = T0 + TWO_HOURS * 1000 + 1_000; // past reserve time + window
  await assert.rejects(seat.pay(URL), overCap);
  seat.state.now = expiry - 1;
  await assert.rejects(seat.pay(URL), overCap);
  assert.equal(seat.validBefores.length, 1);
  seat.state.now = expiry + 1_000;
  assert.equal((await seat.pay(URL)).status, 200);
  assert.equal(seat.validBefores.length, 2);
  assert.deepEqual(seat.outside, [], "no request left loopback");
});

/** A Circle Gateway batching offer passes gatewayBatchRefusal: allowlisted wallet contract, version 1. */
const GATEWAY_EXTRA = { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee" };

test("guarded fetch, Gateway batching, default cap: a 7-day validBefore holds only until signing time + 300 s, so payment 2 at 61 minutes signs", async (t) => {
  const WEEK = 7 * 86_400;
  const seat = guardedSeat(t, WEEK, { extra: GATEWAY_EXTRA, defaultCap: true });
  const SIGN_DELAY = 5_000;
  seat.state.signDelayMs = SIGN_DELAY;
  assert.equal((await seat.pay(URL)).status, 200, "the validity-window cap exempts Gateway batching");
  seat.state.signDelayMs = 0;
  const signedAt = T0 + SIGN_DELAY;
  assert.equal(seat.validBefores[0], Math.floor(signedAt / 1000) + WEEK, "authorization 1 is settleable for 7 days");
  assert.deepEqual(seat.holdTimes(), [T0]);
  assert.deepEqual(seat.signedExpiries(), [signedAt + 300_000], "the recorded expiry is signing time + 300 s, not validBefore");

  seat.state.now = T0 + 30 * 60_000;
  await assert.rejects(seat.pay(URL), overCap, "the hour still counts");
  assert.equal(seat.validBefores.length, 1);

  seat.state.now = T0 + 61 * 60_000;
  assert.equal((await seat.pay(URL)).status, 200, "no multi-day lockout");
  assert.equal(seat.validBefores.length, 2);
  assert.deepEqual(seat.signedExpiries(), [signedAt + 300_000, T0 + 61 * 60_000 + 300_000]);
  assert.deepEqual(seat.outside, [], "no request left loopback");
});
