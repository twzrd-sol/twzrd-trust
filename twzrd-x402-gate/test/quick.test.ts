/**
 * quick-tier ($0.001) contract test — no real network / no real x402 spend.
 * Run: npx tsx test/quick.test.ts
 *
 * Locks the cheap qualify rung: quickCheck settles $0.001 to GET /v1/intel/quick/
 * {seller} via the caller's x402Fetch and parses tier+score. Fail-soft: never
 * throws (it's enrichment, not the gate).
 */
import assert from "node:assert/strict";

import { observeQuickPayer, quickCheck, QUICK_PRICE_USDC } from "../src/quick.js";
import { CLIENT_VERSION } from "../src/version.js";

const SELLER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

function x402Mock(body: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fn = (async (url: string | URL, init?: { headers?: RequestInit["headers"] }) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), {
      status, headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch & { calls: typeof calls };
  (fn as { calls: typeof calls }).calls = calls;
  return fn as typeof fetch & { calls: typeof calls };
}

async function run() {
  assert.equal(QUICK_PRICE_USDC, 0.001, "quick price is $0.001");

  // 1. happy path: x402Fetch settles -> tier+score parsed, hits the quick endpoint.
  {
    const x402 = x402Mock({
      pubkey: SELLER, tier: "Gold", score: 120, payments: 7,
      last_seen: "2026-06-26T00:00:00Z", paid: true, charged_amount_usdc: 0.001,
    });
    const r = await quickCheck(SELLER, { x402Fetch: x402 });
    assert.equal(x402.calls.length, 1, "one paid quick call");
    assert.match(x402.calls[0].url, /\/v1\/intel\/quick\//, "hits the quick endpoint, not trust");
    assert.match(x402.calls[0].url, new RegExp(SELLER), "targets the seller wallet");
    assert.equal(r.available, true);
    assert.equal(r.tier, "Gold");
    assert.equal(r.score, 120);
    assert.equal(r.payments, 7);
    assert.equal(r.lastSeen, "2026-06-26T00:00:00Z");
    assert.equal(r.paid, true);
    assert.equal(r.chargedUsdc, 0.001);
    // caller_id gap fix: this call previously sent {accept} only.
    assert.equal(
      x402.calls[0].headers.get("x-twzrd-client"),
      `twzrd-x402-gate/${CLIENT_VERSION}`,
      "quick-tier call must stamp X-TWZRD-Client (previously unstamped)",
    );
    assert.equal(
      x402.calls[0].headers.get("x-twzrd-caller"),
      `twzrd-x402-gate/${CLIENT_VERSION}`,
      "quick-tier call must stamp X-Twzrd-Caller (previously unstamped)",
    );
  }

  // 1b. attribution configured -> narrows X-Twzrd-Caller, same as preflight/trust.
  {
    const x402 = x402Mock({ tier: "Silver", score: 55 });
    await quickCheck(SELLER, {
      x402Fetch: x402,
      attribution: { integration: "payai-x402-solana-pr38", runId: "run-quick-1" },
    });
    assert.equal(
      x402.calls[0].headers.get("x-twzrd-caller"),
      `payai-x402-solana-pr38@${CLIENT_VERSION}`,
      "quick-tier call narrows X-Twzrd-Caller when attribution is configured",
    );
  }

  // 2. no x402Fetch -> available=false (quick tier needs a paying fetch); never throws.
  {
    const r = await quickCheck(SELLER, {});
    assert.equal(r.available, false);
    assert.equal(r.paid, false);
    assert.match(r.reason, /no x402Fetch/);
  }

  // 3. non-200 (e.g. the x402Fetch failed to settle, server still 402) -> fail-soft.
  {
    const x402 = x402Mock({ error: "payment_required" }, 402);
    const r = await quickCheck(SELLER, { x402Fetch: x402 });
    assert.equal(r.available, false);
    assert.match(r.reason, /quick HTTP 402/);
  }

  // 4. x402Fetch throws -> fail-soft (no throw, available=false).
  {
    const throwing = (async () => { throw new Error("settle blew up"); }) as unknown as typeof fetch;
    const r = await quickCheck(SELLER, { x402Fetch: throwing });
    assert.equal(r.available, false);
    assert.match(r.reason, /quick unreachable/);
  }

  // 5. empty seller -> available=false, no call attempted.
  {
    const x402 = x402Mock({ tier: "Gold", score: 120 });
    const r = await quickCheck("", { x402Fetch: x402 });
    assert.equal(r.available, false);
    assert.equal(x402.calls.length, 0, "no call without a seller");
  }

  // 6. Paid evidence fields, including the zeros that must stay valid.
  {
    const body = {
      tier: "Bronze", score: 0, payments: 0, paid: true, charged_amount_usdc: 0.001,
      wash_label: "  ring-a  ", fleet_pct: 0, active_payers: 0,
    };
    const x402 = observeQuickPayer(async () => new Response(JSON.stringify(body), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    const r = await quickCheck(SELLER, { x402Fetch: x402 });
    assert.equal(r.outcome, "lookup_succeeded");
    assert.equal(r.available, true);
    assert.equal(r.score, 0, "score 0 is a real score");
    assert.equal(r.washLabel, "ring-a");
    assert.equal(r.fleetPct, 0);
    assert.equal(r.activePayers, 0, "zero active payers is a real count");
    assert.equal(r.settlementRef, null);
  }

  // 7. Null, blank, omitted, and out-of-range evidence becomes null. Never throws.
  {
    const cases: Array<Record<string, unknown>> = [
      { wash_label: null, fleet_pct: null, active_payers: null },
      { wash_label: "  ", fleet_pct: -1, active_payers: -1 },
      { wash_label: 3, fleet_pct: 100.1, active_payers: 1.5 },
      { wash_label: "", fleet_pct: Number.NaN, active_payers: "4" },
      { fleet_pct: "12", active_payers: Number.MAX_SAFE_INTEGER + 1 },
      {},
    ];
    for (const extra of cases) {
      const x402 = observeQuickPayer(async () => new Response(JSON.stringify({
        tier: "Silver", score: 40, paid: true, ...extra,
      }), { status: 200, headers: { "content-type": "application/json" } }));
      const r = await quickCheck(SELLER, { x402Fetch: x402 });
      assert.equal(r.washLabel, null, JSON.stringify(extra));
      assert.equal(r.fleetPct, null, JSON.stringify(extra));
      assert.equal(r.activePayers, null, JSON.stringify(extra));
      assert.equal(r.outcome, "lookup_succeeded");
    }
    const bounds = observeQuickPayer(async () => new Response(JSON.stringify({
      tier: "Gold", score: 1, wash_label: "ok", fleet_pct: 100, active_payers: 8,
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const edge = await quickCheck(SELLER, { x402Fetch: bounds });
    assert.equal(edge.fleetPct, 100);
    assert.equal(edge.activePayers, 8);
    assert.equal(edge.washLabel, "ok");
  }

  // 8. Signer phase: before beforeSign, after beforeSign, and an opaque payer.
  {
    const pre = observeQuickPayer(async () => { throw new Error("intel down"); });
    const preR = await quickCheck(SELLER, { x402Fetch: pre });
    assert.equal(preR.outcome, "lookup_unavailable_before_sign");
    assert.equal(preR.available, false);
    assert.equal(preR.settlementRef, null);

    const post = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      throw new Error("response dropped");
    });
    const postR = await quickCheck(SELLER, { x402Fetch: post });
    assert.equal(postR.outcome, "payment_outcome_unknown");
    assert.match(postR.reason, /quick unreachable/);

    const opaque = (async () => { throw new Error("opaque"); }) as unknown as typeof fetch;
    const opaqueR = await quickCheck(SELLER, { x402Fetch: opaque });
    assert.equal(opaqueR.outcome, "payment_outcome_unknown");
  }

  // 9. Settlement headers. A valid reference is kept even when the body is not.
  {
    const tx = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response(JSON.stringify({ tier: "Gold", score: 90, paid: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "PAYMENT-RESPONSE": b64({ success: true, transaction: "tx-quick-1" }),
        },
      });
    });
    const txR = await quickCheck(SELLER, { x402Fetch: tx });
    assert.equal(txR.outcome, "lookup_succeeded");
    assert.equal(txR.settlementRef, "tx-quick-1");

    const xref = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response(JSON.stringify({ tier: "Gold", score: 90, paid: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "X-PAYMENT-RESPONSE": b64({ success: true, transaction: " ", reference: "ref-quick-9" }),
        },
      });
    });
    const xrefR = await quickCheck(SELLER, { x402Fetch: xref });
    assert.equal(xrefR.outcome, "lookup_succeeded");
    assert.equal(xrefR.settlementRef, "ref-quick-9");

    const badHeader = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response(JSON.stringify({ tier: "Gold", score: 90, paid: true }), {
        status: 200,
        headers: { "content-type": "application/json", "PAYMENT-RESPONSE": "%%%" },
      });
    });
    const badR = await quickCheck(SELLER, { x402Fetch: badHeader });
    assert.equal(badR.settlementRef, null);
    assert.equal(badR.outcome, "payment_outcome_unknown");
    assert.equal(badR.available, true, "a parsed score stays available");

    const failedSettle = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response(JSON.stringify({ tier: "Gold", score: 90, paid: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "PAYMENT-RESPONSE": b64({ success: false, errorReason: "insufficient_funds" }),
        },
      });
    });
    const failedR = await quickCheck(SELLER, { x402Fetch: failedSettle });
    assert.equal(failedR.settlementRef, null);
    assert.equal(failedR.outcome, "payment_outcome_unknown");

    const badBody = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response("not-json", {
        status: 200,
        headers: { "PAYMENT-RESPONSE": b64({ success: true, transaction: "tx-keep" }) },
      });
    });
    const badBodyR = await quickCheck(SELLER, { x402Fetch: badBody });
    assert.equal(badBodyR.available, false);
    assert.equal(badBodyR.paid, false);
    assert.equal(badBodyR.settlementRef, "tx-keep");
    assert.equal(badBodyR.outcome, "payment_outcome_unknown");
    assert.match(badBodyR.reason, /quick unreachable|quick invalid body/);
  }

  // 10. tx_pending keeps the reference and does not count as a finished lookup.
  {
    const pending = observeQuickPayer(async (_url, _init, beforeSign) => {
      beforeSign();
      return new Response(JSON.stringify({
        tier: "Silver", score: 55, paid: true, tx_pending: "pending-sig",
      }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "PAYMENT-RESPONSE": b64({ success: true, transaction: "tx-pending" }),
        },
      });
    });
    const r = await quickCheck(SELLER, { x402Fetch: pending });
    assert.equal(r.available, true);
    assert.equal(r.score, 55);
    assert.equal(r.settlementRef, "tx-pending");
    assert.equal(r.outcome, "payment_outcome_unknown");
    assert.match(r.reason, /reconcile quick payment/);
  }

  // 11. Two lookups on one observed payer do not share signer state.
  {
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const waitA = new Promise<void>((resolve) => { releaseA = resolve; });
    const waitB = new Promise<void>((resolve) => { releaseB = resolve; });
    const sellerA = "SellerA1111111111111111111111111111111111";
    const sellerB = "SellerB2222222222222222222222222222222222";
    const payer = observeQuickPayer(async (input, _init, beforeSign) => {
      const url = String(input);
      if (url.includes(sellerA)) {
        await waitA;
        beforeSign();
        throw new Error("a dropped");
      }
      beforeSign();
      await waitB;
      return new Response(JSON.stringify({ tier: "Gold", score: 10, paid: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "PAYMENT-RESPONSE": b64({ success: true, transaction: "tx-b" }),
        },
      });
    });
    const pendingA = quickCheck(sellerA, { x402Fetch: payer, timeoutMs: 2000 });
    await new Promise((resolve) => setImmediate(resolve));
    const pendingB = quickCheck(sellerB, { x402Fetch: payer, timeoutMs: 2000 });
    await new Promise((resolve) => setImmediate(resolve));
    releaseB();
    const gotB = await pendingB;
    releaseA();
    const gotA = await pendingA;
    assert.equal(gotB.outcome, "lookup_succeeded");
    assert.equal(gotB.settlementRef, "tx-b");
    assert.equal(gotA.outcome, "payment_outcome_unknown");
    assert.equal(gotA.settlementRef, null);
  }

  // 12. Timeout aborts the request and quickCheck itself does not throw.
  {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let aborted = false;
      const hanging = observeQuickPayer(async (_url, init, beforeSign) => {
        beforeSign();
        await new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
        });
        throw new Error("aborted after sign");
      });
      const r = await quickCheck(SELLER, { x402Fetch: hanging, timeoutMs: 30 });
      assert.equal(r.available, false);
      assert.equal(r.outcome, "payment_outcome_unknown");
      assert.match(r.reason, /quick timed out/);
      assert.equal(aborted, true, "the in-flight request was aborted");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, [], "a late abort rejection must not escape");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  console.log("quick.test.ts: ALL PASSED");
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

run().catch((e) => {
  console.error("quick.test.ts FAILED:", e);
  process.exit(1);
});
