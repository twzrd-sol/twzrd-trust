/**
 * Autonomous risk-escalation (escalateOnWarn) contract test — no real network / no real spend.
 * Run: npx tsx test/escalation.test.ts
 *
 * Locks the autonomous risk loop: on a *proceeding* `warn`, the gate settles the cheap
 * $0.001 quick tier via x402Fetch and RE-DECIDES on the paid score — below the floor the
 * payment is denied, at/above it proceeds. The paid call fires from the agent's own policy,
 * and the paid signal gates the spend (only tightens; never loosens a block/allow).
 */
import assert from "node:assert/strict";

import { evaluate_x402_resource } from "../src/evaluate.js";
import { observeQuickPayer } from "../src/quick.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import type { X402PaymentRequirements } from "../src/types.js";

const SELLER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const URL_ = "https://merchant/x";
const REQ: X402PaymentRequirements = {
  payTo: SELLER,
  maxAmountRequired: "50000", // $0.05
  resource: URL_,
};

// config.fetch: the free preflight POST -> returns a readiness_card.
function preflightFetch(card: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ readiness_card: card, wash_flagged: false, confidence: "full" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

// x402Fetch: settles the $0.001 quick GET -> returns tier+score. Tracks calls.
function quickX402(score: number | null, tier: string | null = null) {
  const calls: string[] = [];
  const fn = (async (url: string | URL) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({ pubkey: SELLER, tier, score, paid: true, charged_amount_usdc: 0.001 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch & { calls: string[] };
  (fn as { calls: string[] }).calls = calls;
  return fn as typeof fetch & { calls: string[] };
}

async function run() {
  // 1. warn + escalate + paid score BELOW floor -> denied (autonomous block on paid intel).
  {
    const x402 = quickX402(28);
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: {},
      x402Fetch: x402,
    });
    assert.equal(x402.calls.length, 1, "one paid quick call on warn");
    assert.match(x402.calls[0], /\/v1\/intel\/quick\//, "escalation hits the cheap quick tier, not trust");
    assert.equal(r.escalated, true);
    assert.equal(r.escalatedScore, 28);
    assert.equal(r.approved, false, "paid score 28 < floor 40 -> denied");
    assert.match(r.reason, /twzrd_escalated_warn_block/);
    assert.equal(r.trustScore, 28, "trustScore now reflects the sharper paid signal");
  }

  // 2. warn + escalate + paid score AT/ABOVE floor -> proceeds, sharpened.
  {
    const x402 = quickX402(82, "Silver");
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: {},
      x402Fetch: x402,
    });
    assert.equal(r.approved, true, "paid score 82 >= floor 40 -> proceeds");
    assert.equal(r.escalated, true);
    assert.equal(r.escalatedScore, 82);
    assert.equal(r.escalatedTier, "Silver");
    assert.match(r.reason, /twzrd_escalated_warn_allow/);
  }

  // 3. custom blockBelowScore: paid 82 < 90 -> denied.
  {
    const x402 = quickX402(82);
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: { blockBelowScore: 90 },
      x402Fetch: x402,
    });
    assert.equal(r.approved, false, "paid 82 < custom floor 90 -> denied");
    assert.match(r.reason, /twzrd_escalated_warn_block/);
  }

  // 4. minSpendUsdc gate: price 0.05 < minSpend 1.00 -> NO escalation (no paid call).
  {
    const x402 = quickX402(10);
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: { minSpendUsdc: 1.0 },
      x402Fetch: x402,
    });
    assert.equal(x402.calls.length, 0, "sub-threshold spend does not pay to escalate");
    assert.equal(r.escalated, undefined, "no escalation");
    assert.equal(r.approved, true, "base warn proceeds");
  }

  // 5. allow decision -> no escalation (only warn escalates).
  {
    const x402 = quickX402(10);
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "allow", trust_score: 90 }),
      escalateOnWarn: {},
      x402Fetch: x402,
    });
    assert.equal(x402.calls.length, 0, "allow never escalates");
    assert.equal(r.escalated, undefined);
    assert.equal(r.approved, true);
  }

  // 6. escalateOnWarn set but no x402Fetch -> fail-soft, no escalation, base warn preserved.
  {
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: {},
    });
    assert.equal(r.escalated, undefined, "no x402Fetch -> escalation skipped");
    assert.equal(r.approved, true, "base warn preserved");
  }

  // 7. quick tier unreachable (non-200) -> fail-soft: base warn preserved, escalation flagged.
  {
    const bad = (async () => new Response("{}", { status: 402 })) as unknown as typeof fetch;
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: {},
      x402Fetch: bad,
    });
    assert.equal(r.escalated, true, "escalation attempted");
    assert.equal(r.escalatedScore, null, "quick could not answer");
    assert.equal(r.approved, true, "fail-soft preserves the base warn decision");
    assert.equal(r.quick?.outcome, "payment_outcome_unknown", "an opaque non-200 may have signed");
    assert.equal(r.decision, "warn");
  }

  // 8. NOT set -> current behavior (warn proceeds, no paid call). Regression guard.
  {
    const x402 = quickX402(10);
    const r = await evaluate_x402_resource(URL_, REQ, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      x402Fetch: x402,
    });
    assert.equal(x402.calls.length, 0, "no escalation when escalateOnWarn is unset");
    assert.equal(r.escalated, undefined);
    assert.equal(r.approved, true);
  }

  // 9. via withTwzrdGuard: warn + escalate + bad paid score -> guard THROWS before the caller pays.
  {
    const x402 = quickX402(15);
    const merchant402 = (async () =>
      new Response(
        JSON.stringify({
          accepts: [{ network: "solana", payTo: SELLER, maxAmountRequired: "50000", resource: URL_ }],
        }),
        { status: 402, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const gated = withTwzrdGuard(merchant402, {
      fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
      escalateOnWarn: {},
      x402Fetch: x402,
    });
    await assert.rejects(
      () => gated(URL_),
      /payment blocked: twzrd_escalated_warn_block/,
      "guard blocks the spend on a bad escalated paid score",
    );
    assert.equal(x402.calls.length, 1, "guard settled exactly one $0.001 quick call");
  }

  // 10. Lookup outcome is reported. A missing answer does not change the warn.
  {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
    try {
      const pre = observeQuickPayer(async () => { throw new Error("pre-sign"); });
      let seen: { outcome?: string; reason?: string } | undefined;
      const preR = await evaluate_x402_resource(URL_, REQ, {
        fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
        escalateOnWarn: {
          onResult(quick) {
            seen = quick;
            (quick as { reason: string }).reason = "mutated";
          },
        },
        x402Fetch: pre,
      });
      assert.equal(preR.approved, true);
      assert.equal(preR.decision, "warn");
      assert.equal(preR.quick?.outcome, "lookup_unavailable_before_sign");
      assert.equal(seen?.outcome, "lookup_unavailable_before_sign");
      assert.notEqual(preR.quick?.reason, "mutated", "onResult receives a copy");
      assert.equal(warns.length, 0, "a pre-sign miss is not a settlement to reconcile");

      warns.length = 0;
      const opaque = (async () => { throw new Error("opaque drop"); }) as unknown as typeof fetch;
      const unknownR = await evaluate_x402_resource(URL_, REQ, {
        fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
        escalateOnWarn: {},
        x402Fetch: opaque,
      });
      assert.equal(unknownR.approved, true, "unknown settlement keeps the warn");
      assert.equal(unknownR.quick?.outcome, "payment_outcome_unknown");
      assert.equal(warns.length, 1);
      assert.match(warns[0], /payment_outcome_unknown/);

      warns.length = 0;
      let calls = 0;
      const low = (async () => {
        calls += 1;
        return new Response(JSON.stringify({ tier: "Bronze", score: 10, paid: true }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      let threw = false;
      const lowR = await evaluate_x402_resource(URL_, REQ, {
        fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
        escalateOnWarn: {
          onResult() { threw = true; throw new Error("callback failed"); },
        },
        x402Fetch: low,
      });
      assert.equal(threw, true);
      assert.equal(lowR.approved, false, "a throwing onResult does not undo the low-score block");
      assert.equal(calls, 1, "no second paid lookup");
      assert.ok(warns.length >= 1, "a thrown callback still warns when settlement is unknown");

      warns.length = 0;
      const rejecting = observeQuickPayer(async () => { throw new Error("pre-sign again"); });
      const rejectR = await evaluate_x402_resource(URL_, REQ, {
        fetch: preflightFetch({ decision: "warn", trust_score: 45, recommended_cap_usdc: 1000 }),
        escalateOnWarn: { onResult() { return Promise.reject(new Error("async")); } },
        x402Fetch: rejecting,
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(rejectR.approved, true);
      assert.equal(rejectR.quick?.outcome, "lookup_unavailable_before_sign");
      assert.equal(warns.length, 0, "a rejected callback does not warn for a pre-sign miss");
    } finally {
      console.warn = orig;
    }
  }

  console.log("escalation.test.ts: ALL PASSED");
}

run().catch((e) => {
  console.error("escalation.test.ts FAILED:", e);
  process.exit(1);
});
