/**
 * A payTo of only whitespace names no wallet. It reads as missing on every
 * seat, so each seat's missing-recipient refusal covers it before intel is
 * asked. Previously it read as a wallet. The wash-only evaluator approved
 * it (as it did a missing payTo), the paying fetch handed its 402 to the payer
 * through that evaluator, and the full engine sent it to the preflight, where
 * an intel outage with failOpen approved it.
 *
 * Run: npx tsx --test test/blank-payto.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolveConfig } from "../src/config.js";
import { x402RequirementsToIntent } from "../src/intent-adapters.js";
import { createTwzrdPayingFetch } from "../src/paying-fetch.js";
import { PAYTO_FIELD_CONFLICT, resolveRequirementFields } from "../src/payto.js";
import { twzrdApprovePayment } from "../src/policy.js";
import { createTwzrdBeforePaymentHook } from "../src/x402-client-hook.js";

const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SELLER = "GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs";
const BLANKS = ["   ", "\t", " \n ", "\u00a0\u2003"];
const stateDir = mkdtempSync(join(tmpdir(), "twzrd-blank-payto-"));

/** Intel that is down: every call is counted and answered 503. */
function downIntel(): { calls: string[]; fetchFn: typeof fetch } {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response("down", { status: 503 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test("resolveRequirementFields reads an empty or whitespace-only payTo as missing", () => {
  for (const blank of ["", ...BLANKS]) {
    for (const req of [{ payTo: blank, amount: "1000" }, { pay_to: blank, amount: "1000" }]) {
      const f = resolveRequirementFields(req);
      assert.equal(f.payTo, undefined, JSON.stringify(req));
      assert.equal(f.conflict, undefined, JSON.stringify(req));
    }
    // Compared as written first: a blank field beside a named one is still a conflict.
    const both = resolveRequirementFields({ payTo: blank, pay_to: SELLER, amount: "1000" });
    assert.equal(both.payTo, undefined);
    assert.equal(both.conflict, PAYTO_FIELD_CONFLICT);
  }
  assert.equal(resolveRequirementFields({ payTo: SELLER, amount: "1000" }).payTo, SELLER);
});

test("twzrdApprovePayment refuses a blank payTo before the preflight, failOpen or not", async () => {
  for (const blank of BLANKS) {
    for (const failOpen of [false, true]) {
      const intel = downIntel();
      const r = await twzrdApprovePayment(
        { payTo: blank, priceUsdc: 0.001, chain: SOLANA },
        resolveConfig({ fetch: intel.fetchFn, failOpen, stateDir }),
      );
      assert.equal(r.approved, false, `${JSON.stringify(blank)} failOpen=${failOpen}`);
      assert.equal(r.reason, "twzrd_unidentifiable_payment_recipient");
      assert.equal(intel.calls.length, 0, intel.calls.join(" "));
    }
  }
});

test("a named seller cannot mask an explicitly blank payment recipient", async () => {
  for (const failOpen of [false, true]) {
    const intel = downIntel();
    const config = resolveConfig({ fetch: intel.fetchFn, failOpen, stateDir });
    for (const blank of ["", ...BLANKS]) {
      for (const fields of [
        { sellerWallet: SELLER, payTo: blank },
        { sellerWallet: blank, payTo: SELLER },
      ]) {
        const decision = await twzrdApprovePayment({ ...fields, priceUsdc: 0.001, chain: SOLANA }, config);
        assert.equal(decision.approved, false);
        assert.equal(decision.reason, "twzrd_unidentifiable_payment_recipient");
      }
    }
    assert.equal(intel.calls.length, 0);
  }
});

test("direct approval rejects non-string recipients without coercing them", async () => {
  let conversions = 0;
  const disguised = { toString: () => { conversions++; return SELLER; } };
  const intel = downIntel();
  const config = resolveConfig({ fetch: intel.fetchFn, failOpen: true, stateDir });
  for (const invalid of [false, 42, [SELLER], disguised]) {
    for (const fields of [
      { sellerWallet: invalid },
      { payTo: invalid },
      { sellerWallet: SELLER, payTo: invalid },
    ]) {
      // Exercise callers outside TypeScript.
      const decision = await twzrdApprovePayment(fields as never, config);
      assert.equal(decision.approved, false);
      assert.equal(decision.reason, "twzrd_unidentifiable_payment_recipient");
    }
  }
  assert.equal(intel.calls.length, 0);
  assert.equal(conversions, 0);
});

test("direct approval still accepts a named sellerWallet on its own", async () => {
  let calls = 0;
  const config = resolveConfig({
    stateDir,
    fetch: (async () => {
      calls++;
      return Response.json({
        readiness_card: { decision: "allow", can_spend: true, trust_score: 90 },
        wash_flagged: false,
        wash_confidence: "full",
      });
    }) as typeof fetch,
  });
  const decision = await twzrdApprovePayment(
    { sellerWallet: SELLER, priceUsdc: 0.001, chain: SOLANA },
    config,
  );
  assert.equal(decision.approved, true);
  assert.ok(calls > 0);
});

test("the full-engine hook refuses a blank payTo before intel, failOpen or not", async () => {
  for (const blank of BLANKS) {
    for (const failOpen of [false, true]) {
      const intel = downIntel();
      const r = (await createTwzrdBeforePaymentHook({ fetch: intel.fetchFn, failOpen, stateDir } as never)({
        scheme: "exact", network: SOLANA, asset: USDC, payTo: blank, amount: "1000",
      } as never)) as { abort?: boolean; reason?: string } | undefined;
      assert.ok(r && r.abort === true, `${JSON.stringify(blank)} failOpen=${failOpen}: ${r?.reason}`);
      assert.match(String(r.reason), /twzrd_unidentifiable_payment_recipient/);
      assert.equal(intel.calls.length, 0, intel.calls.join(" "));
    }
  }
});

test("the paying fetch refuses a blank payTo exactly as it refuses a missing one", async () => {
  const challenge = (payTo: unknown) =>
    (async () =>
      new Response(
        JSON.stringify({
          x402Version: 1,
          accepts: [{ scheme: "exact", network: "solana", payTo, maxAmountRequired: "1000", asset: USDC, resource: "https://m.example/x" }],
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
  for (const payTo of [undefined, "", ...BLANKS]) {
    const intel = downIntel();
    const f = createTwzrdPayingFetch({ rawFetch: challenge(payTo), wrapPay: (g: typeof fetch) => g, fetch: intel.fetchFn, stateDir } as never);
    await assert.rejects(f("https://m.example/x"), (e: Error) => {
      assert.equal(e.name, "TwzrdWashAbortError", JSON.stringify(payTo));
      assert.equal(e.message, "twzrd_unidentifiable_payment_recipient", JSON.stringify(payTo));
      return true;
    });
    assert.equal(intel.calls.length, 0, intel.calls.join(" "));
  }
});

test("x402RequirementsToIntent throws on a blank payTo", () => {
  for (const blank of BLANKS) {
    assert.throws(
      () => x402RequirementsToIntent({ scheme: "exact", network: SOLANA, asset: USDC, payTo: blank, amount: "1000" } as never),
      /missing payTo/,
    );
  }
});
