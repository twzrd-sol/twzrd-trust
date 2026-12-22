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

// ---------------------------------------------------------------------------
// F2 round 2 (founder's expanded replay on 0537390, then his GO): the
// requirement's own resource and the declared resource are claims too.
// The solana hook, AutoGate and createGuardedX402Fetch score the
// buyer-requested route; with no buyer route there is no subject.
// F3 round 2: the lower valid ceiling governs.
// ---------------------------------------------------------------------------
import { installTwzrdAutoGate } from "../src/auto-gate.js";

const cardForR2 = (url: string | undefined) =>
  url === `${ORIGIN}/read`
    ? { decision: "allow", trust_score: 80, can_spend: true }
    : url === `${ORIGIN}/write`
      ? { decision: "block", trust_score: 32, can_spend: false }
      : { decision: "warn", trust_score: null, null_reason: "unknown_subject", can_spend: false, recommended_cap_usdc: 0.03 };

import { createGuardedX402Fetch } from "../src/guarded-x402-fetch.js";
import { x402Client } from "@x402/fetch";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("F2 round 2: solana hook scores the buyer's route, never the requirement's claim", async () => {
  const { fn, sent } = intel(cardForR2);
  const hook = createTwzrdBeforePaymentHook(cfgFor(fn));
  // Buyer asks /write; the selected requirement claims /read.
  const refused = await hook(mk(`${ORIGIN}/read`, 0.02) as never, { requestUrl: `${ORIGIN}/write` } as never);
  assert.equal(Boolean((refused as { abort?: boolean })?.abort), true);
  assert.deepEqual(sent, [`${ORIGIN}/write`]);
  // Buyer asks /read; the requirement claims /write.
  const ok = await hook(mk(`${ORIGIN}/write`, 0.02) as never, { requestUrl: `${ORIGIN}/read` } as never);
  assert.equal(Boolean((ok as { abort?: boolean })?.abort), false);
  assert.deepEqual(sent, [`${ORIGIN}/write`, `${ORIGIN}/read`]);
});

test("F2 round 2: AutoGate scores the buyer's route, never the requirement's claim", async () => {
  const { fn, sent } = intel(cardForR2);
  const gate = installTwzrdAutoGate("x402-solana", cfgFor(fn)) as unknown as (
    o: unknown, c?: unknown,
  ) => Promise<{ abort?: boolean } | void>;
  const refused = await gate(mk(`${ORIGIN}/read`, 0.02), { requestUrl: `${ORIGIN}/write` });
  assert.equal(Boolean(refused?.abort), true);
  assert.deepEqual(sent, [`${ORIGIN}/write`]);
});

test("F2 round 2: no buyer route -> no subject, whatever the claims say", async () => {
  const { fn, sent } = intel(cardForR2);
  const hook = createTwzrdBeforePaymentHook(cfgFor(fn));
  // The requirement claims /read (allow 80) but there is no buyer route:
  // the subject is unknown, so the at-cap fallback governs.
  const atCap = await hook(mk(`${ORIGIN}/read`, 0.02) as never, { declaredResource: `${ORIGIN}/read` } as never);
  assert.equal(Boolean((atCap as { abort?: boolean })?.abort), false);
  assert.deepEqual(sent, [undefined]);
  const overCap = await hook(mk(`${ORIGIN}/read`, 0.04) as never, {} as never);
  assert.equal(Boolean((overCap as { abort?: boolean })?.abort), true);
  assert.deepEqual(sent, [undefined, undefined]);
});

test("F2 round 2: guarded fetch scores the fetched URL, never the offer's claim", async (t) => {
  const run = async (fetchUrl: string) => {
    const dir = mkdtempSync(join(tmpdir(), "twzrd-f2r2-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { fn, sent } = intel(cardForR2);
    let payloads = 0;
    const scheme = {
      scheme: "exact",
      async createPaymentPayload(x402Version: number, req: Record<string, unknown>) {
        payloads += 1;
        return {
          x402Version,
          payload: {
            authorization: {
              from: "BuyerWa11et1111111111111111111111111111111",
              to: req.payTo as string,
              value: req.amount as string,
              validAfter: "0",
              validBefore: "9999999999",
              nonce: "0x00",
            },
            signature: "0x",
          },
        };
      },
    };
    const client = new x402Client();
    client.setSpendControls(false);
    client.register(NETWORK, scheme as never);
    const offer = { ...mk(`${ORIGIN}/read`, 0.02), extra: { name: "USD Coin", version: "2" } };
    const payment = { x402Version: 2, resource: { url: `${ORIGIN}/read` }, accepts: [offer] };
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input as Parameters<typeof fetch>[0], init);
      if (request.headers.has("payment-signature")) return Response.json({ ok: true });
      return new Response(null, {
        status: 402,
        headers: { "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64") },
      });
    };
    const pay = createGuardedX402Fetch({
      client,
      fetch: transport,
      maxPricePerCall: "0.05",
      hourlyBudgetCap: "1.00",
      spendLedgerFile: join(dir, "spend.jsonl"),
      twzrd: cfgFor(fn),
    });
    let status: number | undefined;
    let error: unknown;
    try {
      status = (await pay(fetchUrl)).status;
    } catch (e) {
      error = e;
    }
    return { status, error, payloads, sent };
  };

  // The offer (and its envelope) claim /read; the buyer fetches /write.
  const write = await run(`${ORIGIN}/write`);
  assert.equal(write.payloads, 0, "no payment payload may be created for /write");
  assert.ok(write.error || write.status !== 200, "the /write fetch must not complete as paid");
  assert.deepEqual(write.sent, [`${ORIGIN}/write`]);

  // Control: fetching the /read URL the offer claims pays normally.
  const read = await run(`${ORIGIN}/read`);
  assert.equal(read.status, 200);
  assert.equal(read.payloads, 1);
  assert.deepEqual(read.sent, [`${ORIGIN}/read`]);
});

test("F3 round 2: the lower valid ceiling governs on the evaluator", async () => {
  const price = 0.02;
  const evalWith = async (caps: Record<string, unknown>) => {
    const { fn } = intel(() => ({ decision: "allow", trust_score: 80, can_spend: true, ...caps }));
    return (await evaluate_x402_resource(`${ORIGIN}/read`, mk(`${ORIGIN}/read`, price) as never, cfgFor(fn))).approved;
  };
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: 0.03, recommended_cap_usdc: 0.01 }), false, "max 0.03 over rec 0.01: the lower ceiling refuses 0.02");
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: 0.01, recommended_cap_usdc: 0.03 }), false, "max 0.01 under rec 0.03: the lower ceiling refuses 0.02");
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: 0, recommended_cap_usdc: 0.03 }), false, "a zero maximum counts: it refuses any positive price");
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: 0.03 }), true, "maximum alone still binds as before");
  assert.equal(await evalWith({ recommended_cap_usdc: 0.01 }), false, "recommended alone still binds as before");
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: "0.03", recommended_cap_usdc: 0.01 }), false, "a malformed maximum is ignored; the valid recommended cap governs");
  assert.equal(await evalWith({ maximum_recommended_spend_usdc: 0.03, recommended_cap_usdc: 0.03 }), true, "agreeing ceilings at 0.03 approve 0.02");
});

// ---------------------------------------------------------------------------
// Round 3 (Codex review of 0f347f6, founder GO): safeFetch scores the
// fetched URL only; a fractional ceiling can never throw or skip the
// alternate-offer check; the pure policy evaluator applies the ceiling
// itself; a nullish evaluator URL scores no subject.
// ---------------------------------------------------------------------------
import { safeFetch } from "../src/safe-fetch.js";
import { evaluateReadinessCard } from "../src/policy.js";

test("F2 round 3: safeFetch scores the fetched URL, never the offer's claim", async () => {
  const { fn, sent } = intel(cardForR2);
  const merchant = (async (input: unknown, init?: unknown) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith(`${ORIGIN}/`)) {
      return Response.json(
        { x402Version: 2, accepts: [mk(`${ORIGIN}/read`, 0.02)] },
        { status: 402 },
      );
    }
    return fn(input as never, init as never);
  }) as unknown as typeof fetch;
  const r = await safeFetch({
    ...cfgFor(fn),
    url: `${ORIGIN}/write`,
    fetch: merchant,
    runPayer: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    deliveryCapture: false,
    dryRun: true,
  } as never);
  assert.equal(r.phase, "blocked");
  assert.ok(sent.length > 0, "a preflight was recorded");
  assert.ok(sent.every((s) => s === `${ORIGIN}/write`), `subjects were ${JSON.stringify(sent)}`);
});

test("F3 round 3: a fractional ceiling floors to micro and never skips the alternate-offer check", async () => {
  const fracCard = (url: string | undefined) =>
    url === `${ORIGIN}/read`
      ? {
          decision: "allow", trust_score: 80, can_spend: true,
          maximum_recommended_spend_usdc: 0.03, recommended_cap_usdc: 0.0200001,
        }
      : cardForR2(url);
  const { fn } = intel(fracCard);
  const cfg = resolveConfig({ ...routerProfile({ failOpen: true }), routerPrivacy: "off" as const, fetch: fn });
  // First offer 0.01 (under the floored 0.020000 ceiling), alternate
  // 0.025 (over it). Before the fix the conversion threw on the
  // seventh decimal and the MCP catch-all approved the set unchecked.
  const allowed = await twzrdOnPaymentRequested(
    {
      accepts: [mk(`${ORIGIN}/read`, 0.01), mk(`${ORIGIN}/read`, 0.025, OTHER_PAYTO)],
      context: { resource: `${ORIGIN}/read` },
    } as never,
    cfg,
  );
  assert.equal(allowed, false);
});

test("F3 round 3: the pure policy evaluator applies the ceiling itself", () => {
  const r = evaluateReadinessCard({
    card: {
      decision: "allow", trust_score: 80, can_spend: true,
      maximum_recommended_spend_usdc: 0.01, recommended_cap_usdc: 0.03,
    } as never,
    priceUsdc: 0.02,
    preflightMinScore: 40,
    blockDecisions: new Set(["block"]),
    gateOnCanSpend: true,
    refuseUnevaluated: true,
    refuseUncappedWarn: true,
  });
  assert.equal(r.approved, false);
  assert.ok(r.reason.startsWith("twzrd_over_recommended_cap_"), r.reason);
});

test("F2 round 3: a nullish evaluator URL scores no subject", async () => {
  const { fn, sent } = intel(cardForR2);
  const over = await evaluate_x402_resource(undefined as never, mk(`${ORIGIN}/read`, 0.04) as never, cfgFor(fn));
  assert.equal(over.approved, false);
  const atCap = await evaluate_x402_resource(undefined as never, mk(`${ORIGIN}/read`, 0.02) as never, cfgFor(fn));
  assert.equal(atCap.approved, true);
  assert.deepEqual(sent, [undefined, undefined]);
});

// ---------------------------------------------------------------------------
// Round 4 (Codex review of 5b51eb4, founder GO): the ceiling conversion
// is exact BigInt decimal arithmetic; the MCP hook names every
// no-subject preflight unknown_x402_resource in all modes.
// ---------------------------------------------------------------------------
import { capUsdcToMicroUsd } from "../src/policy.js";

test("F3 round 4: cap conversion is exact at the boundaries", () => {
  assert.equal(capUsdcToMicroUsd(0.0200001), 20000n);
  assert.equal(capUsdcToMicroUsd(0.03), 30000n);
  assert.equal(capUsdcToMicroUsd(2.5), 2500000n);
  assert.equal(capUsdcToMicroUsd(1e-7), 0n);
  assert.equal(capUsdcToMicroUsd(1e21), 10n ** 27n);
  assert.equal(capUsdcToMicroUsd(1e303), 10n ** 309n);
});

test("F3 round 4: an astronomical ceiling cannot skip the alternate-offer check", async () => {
  // The alternate is a different payee whose card blocks. Before the
  // exact conversion, the first offer's 1e303 ceiling threw inside the
  // alternate-offer loop and the MCP fail-open catch approved the set
  // with the alternate never checked (one preflight).
  const seen: Array<[unknown, unknown]> = [];
  const fn = (async (input: unknown, init?: { body?: unknown }) => {
    const u = String(input);
    if (u.includes("/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    const b = JSON.parse(String(init?.body)) as { resource_url?: unknown; seller_wallet?: unknown };
    seen.push([b.resource_url, b.seller_wallet]);
    const card =
      b.seller_wallet === OTHER_PAYTO
        ? { decision: "block", trust_score: 32, can_spend: false }
        : { decision: "allow", trust_score: 80, can_spend: true, maximum_recommended_spend_usdc: 1e303 };
    return Response.json({ readiness_card: card });
  }) as unknown as typeof fetch;
  const cfg = resolveConfig({ ...routerProfile({ failOpen: true }), routerPrivacy: "off" as const, fetch: fn });
  const allowed = await twzrdOnPaymentRequested(
    {
      accepts: [mk(`${ORIGIN}/read`, 0.01), mk(`${ORIGIN}/read`, 0.02, OTHER_PAYTO)],
      context: { resource: `${ORIGIN}/read` },
    } as never,
    cfg,
  );
  assert.equal(allowed, false);
  assert.deepEqual(seen, [
    [`${ORIGIN}/read`, PAYTO],
    [`${ORIGIN}/read`, OTHER_PAYTO],
  ]);
});

test("F2 round 4: the MCP hook names a no-subject preflight in off mode too", async () => {
  const names: unknown[] = [];
  const fn = (async (input: unknown, init?: { body?: unknown }) => {
    const u = String(input);
    if (u.includes("/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    const b = JSON.parse(String(init?.body)) as { resource_name?: unknown; resource_url?: unknown };
    names.push(b.resource_name);
    const card = cardForR2(typeof b.resource_url === "string" ? b.resource_url : undefined);
    return Response.json({ readiness_card: card });
  }) as unknown as typeof fetch;
  const cfg = resolveConfig({ ...routerProfile({ failOpen: false }), routerPrivacy: "off" as const, fetch: fn });
  const allowed = await twzrdOnPaymentRequested({ accepts: [mk(undefined, 0.02)] } as never, cfg);
  assert.equal(allowed, true);
  assert.deepEqual(names, ["unknown_x402_resource"]);
});

test("F2 round 5: an empty-string MCP resource is no subject, named unknown in off mode", async () => {
  const seen: Array<[unknown, unknown]> = [];
  const fn = (async (input: unknown, init?: { body?: unknown }) => {
    const u = String(input);
    if (u.includes("/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    const b = JSON.parse(String(init?.body)) as { resource_url?: unknown; resource_name?: unknown };
    seen.push([b.resource_url ?? null, b.resource_name]);
    return Response.json({ readiness_card: cardForR2(undefined) });
  }) as unknown as typeof fetch;
  const cfg = resolveConfig({ ...routerProfile({ failOpen: false }), routerPrivacy: "off" as const, fetch: fn });
  const allowed = await twzrdOnPaymentRequested(
    { accepts: [mk(undefined, 0.02)], context: { resource: "" } } as never,
    cfg,
  );
  assert.equal(allowed, true);
  assert.deepEqual(seen, [[null, "unknown_x402_resource"]]);
});
