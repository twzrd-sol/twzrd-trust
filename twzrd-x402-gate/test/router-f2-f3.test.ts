/**
 * F2/F3 regression: the two entry-point disagreements found on the 0.32.0
 * base and fixed in 0.33.0 (founder GO, Dec 20).
 *
 * F2: a 402 envelope's `resource` is the seller's claim. Hooks score the
 * requested resource over the claim; a hook fed only a claim scores no
 * subject (the profile's at-cap fallback governs). The guard and the
 * evaluator score the URL they were given, never an offer's claim.
 *
 * F3: a card's `maximum_recommended_spend_usdc` binds every seat, not only
 * the fetch wrappers: with maximum 0.01, price 0.02 and recommended cap
 * 0.03, all seven seats refuse; without the field, all seven approve.
 *
 * Run: npx tsx --test test/router-f2-f3.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveConfig } from "../src/config.js";
import { routerProfile } from "../src/router-profile.js";
import { evaluate_x402_resource } from "../src/evaluate.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import { wrapFetchWithTwzrdGate } from "../src/wrap-fetch.js";
import {
  createTwzrdBeforePaymentHook,
  createTwzrdPayKitBeforePaymentHook,
} from "../src/x402-client-hook.js";
import { twzrdOnPaymentRequested } from "../src/mcp-hook.js";

const ORIGIN = "https://seller.example";
const PAYTO = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
const OTHER_PAYTO = "GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs";
const NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const mk = (resource: string | undefined, price: number, payTo = PAYTO) => ({
  scheme: "exact",
  network: NETWORK,
  payTo,
  amount: String(Math.round(price * 1e6)),
  asset: USDC,
  maxTimeoutSeconds: 60,
  ...(resource ? { resource } : {}),
});

function intel(cardFor: (url: string | undefined) => Record<string, unknown>) {
  const sent: Array<string | undefined> = [];
  const fn = async (input: unknown, init?: { body?: unknown }) => {
    const u = String(input);
    if (u.includes("/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    const b = JSON.parse(String(init?.body)) as { resource_url?: string };
    sent.push(b.resource_url);
    return Response.json({ readiness_card: cardFor(b.resource_url) });
  };
  return { fn: fn as unknown as typeof fetch, sent };
}

const cfgFor = (fn: typeof fetch) => ({ ...routerProfile({ failOpen: false }), routerPrivacy: "off" as const, fetch: fn });

const guardRun = async (cfg: ReturnType<typeof cfgFor>, url: string, body: unknown) => {
  try {
    await withTwzrdGuard((async () => Response.json(body, { status: 402 })) as unknown as typeof fetch, cfg)(url);
    return true;
  } catch {
    return false;
  }
};

// ---------------- F3 ----------------

const f3Seats = (variant: "A" | "B") => {
  const url = `${ORIGIN}/read`;
  const price = 0.02;
  const card = () => ({
    decision: "warn",
    trust_score: null,
    null_reason: "unknown_subject",
    can_spend: false,
    recommended_cap_usdc: 0.03,
    ...(variant === "A" ? { maximum_recommended_spend_usdc: 0.01 } : {}),
  });
  const seats: Record<string, (cfg: ReturnType<typeof cfgFor>) => Promise<boolean>> = {
    "x402-solana hook": async (cfg) => !(await createTwzrdBeforePaymentHook(cfg)(mk(url, price)))?.abort,
    "PayKit hook": async (cfg) =>
      !(await createTwzrdPayKitBeforePaymentHook(cfg)({
        selectedRequirements: mk(undefined, price),
        paymentRequired: { resource: { url } },
      }))?.abort,
    "MCP hook": async (cfg) =>
      twzrdOnPaymentRequested(
        { toolName: "t", arguments: {}, paymentRequired: { x402Version: 2, resource: { url }, accepts: [mk(undefined, price)] } } as never,
        resolveConfig(cfg),
      ),
    evaluate_x402_resource: async (cfg) => (await evaluate_x402_resource(url, mk(url, price) as never, cfg)).approved,
    "withTwzrdGuard first offer": (cfg) => guardRun(cfg, url, { x402Version: 2, accepts: [mk(url, price)] }),
    "withTwzrdGuard alternate offer": (cfg) =>
      guardRun(cfg, url, { x402Version: 2, accepts: [mk(url, 0.01, OTHER_PAYTO), mk(url, price)] }),
    wrapFetchWithTwzrdGate: async (cfg) => {
      try {
        await wrapFetchWithTwzrdGate(
          (async () => Response.json({ x402Version: 2, accepts: [mk(url, price)] }, { status: 402 })) as unknown as typeof fetch,
          resolveConfig(cfg),
        )(url);
        return true;
      } catch {
        return false;
      }
    },
  };
  return { seats, card };
};

for (const [variant, want] of [["A", false], ["B", true]] as const) {
  test(`F3 variant ${variant}: maximum_recommended_spend_usdc ${variant === "A" ? "binds" : "absent, control"} on every seat`, async () => {
    const { seats, card } = f3Seats(variant);
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const [name, seat] of Object.entries(seats)) {
        const { fn } = intel(card);
        const approved = await seat(cfgFor(fn));
        assert.equal(approved, want, `${name}: approved ${approved}, want ${want}`);
      }
    } finally {
      console.warn = warn;
    }
  });
}

// ---------------- F2 ----------------

const f2Card = (u: string | undefined) =>
  u === `${ORIGIN}/read`
    ? { decision: "allow", trust_score: 80, can_spend: true }
    : u === `${ORIGIN}/write`
      ? { decision: "block", trust_score: 32, can_spend: false }
      : { decision: "warn", trust_score: null, null_reason: "unknown_subject", can_spend: false, recommended_cap_usdc: 0.03 };

test("F2: a hook fed only an envelope claim scores no subject (PayKit)", async () => {
  const claimed = `${ORIGIN}/read`;
  for (const [price, want] of [[0.02, true], [0.04, false]] as const) {
    const { fn, sent } = intel(f2Card);
    const r = await createTwzrdPayKitBeforePaymentHook(cfgFor(fn))({
      selectedRequirements: mk(undefined, price),
      paymentRequired: { resource: { url: claimed } },
    });
    assert.equal(!r?.abort, want, `price ${price}: the at-cap fallback governs an unscored subject`);
    assert.ok(!sent.includes(claimed), "the claimed /read must never be the scored subject");
    assert.ok(sent.every((s) => s === undefined), `subjects sent: ${JSON.stringify(sent)}`);
  }
});

test("F2: a hook fed only an envelope claim scores no subject (MCP)", async () => {
  const claimed = `${ORIGIN}/read`;
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const [price, want] of [[0.02, true], [0.04, false]] as const) {
      const { fn, sent } = intel(f2Card);
      const ok = await twzrdOnPaymentRequested(
        { toolName: "t", arguments: {}, paymentRequired: { x402Version: 2, resource: { url: claimed }, accepts: [mk(undefined, price)] } } as never,
        resolveConfig(cfgFor(fn)),
      );
      assert.equal(ok, want, `price ${price}: the at-cap fallback governs an unscored subject`);
      assert.ok(!sent.includes(claimed), "the claimed /read must never be the scored subject");
    }
  } finally {
    console.warn = warn;
  }
});

test("F2: the x402-solana hook scores the caller's requestUrl over the declared claim", async () => {
  const { fn, sent } = intel(f2Card);
  const r = await createTwzrdBeforePaymentHook(cfgFor(fn))(
    mk(undefined, 0.02) as never,
    { requestUrl: `${ORIGIN}/write`, declaredResource: `${ORIGIN}/read` } as never,
  );
  assert.equal(r?.abort, true, "the requested /write is blocked");
  assert.deepEqual([...new Set(sent)], [`${ORIGIN}/write`]);
});

test("F2: the guard scores the requested URL over envelope and offer claims", async () => {
  const claimed = `${ORIGIN}/read`;
  const requested = `${ORIGIN}/write`;
  {
    const { fn, sent } = intel(f2Card);
    const ok = await guardRun(cfgFor(fn), requested, { x402Version: 2, resource: { url: claimed }, accepts: [mk(undefined, 0.02)] });
    assert.equal(ok, false);
    assert.deepEqual([...new Set(sent)], [requested]);
  }
  {
    const { fn, sent } = intel(f2Card);
    const ok = await guardRun(cfgFor(fn), requested, { x402Version: 2, accepts: [mk(claimed, 0.02)] });
    assert.equal(ok, false);
    assert.deepEqual([...new Set(sent)], [requested]);
  }
});

test("F2: the evaluator scores its URL argument over the offer's claim, in both directions", async () => {
  {
    const { fn, sent } = intel(f2Card);
    const r = await evaluate_x402_resource(`${ORIGIN}/write`, mk(`${ORIGIN}/read`, 0.02) as never, cfgFor(fn));
    assert.equal(r.approved, false);
    assert.deepEqual([...new Set(sent)], [`${ORIGIN}/write`]);
  }
  {
    const { fn, sent } = intel(f2Card);
    const r = await evaluate_x402_resource(`${ORIGIN}/read`, mk(`${ORIGIN}/write`, 0.02) as never, cfgFor(fn));
    assert.equal(r.approved, true);
    assert.deepEqual([...new Set(sent)], [`${ORIGIN}/read`]);
  }
});
