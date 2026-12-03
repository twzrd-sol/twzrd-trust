/**
 * Validity-window check: every seat that can reach a signer.
 *
 * The x402 EVM clients sign `validBefore` (EIP-3009) or `deadline` (Permit2)
 * as `now + maxTimeoutSeconds`, so the seller decides how long the signed
 * authorization stays spendable. The gate's only check on that window is the
 * Circle Gateway batching pin in payto.ts (`gatewayBatchRefusal`, 0.26.0 F4):
 * a `GatewayWalletBatched` offer asking for more than 8 days, or a
 * maxTimeoutSeconds that is not a non-negative integer, is refused as
 * `gateway_timeout_refused` through `resolveRequirementFields().conflict`.
 *
 * Part 1 locks in the seats that reach that check today, so a refactor cannot
 * drop it silently. gateway-offer-pin.test.ts covers the verifyingContract pin
 * on some of these seats; nothing covered the timeout pin per seat.
 *
 * Part 2 records the paths that reach signing WITHOUT the check. Each is
 * marked `todo`: it runs and reports, but does not fail the suite until the
 * fix lands. Drop the `todo` with the fix.
 *
 *   A. mapWashRequirements (wash-default.ts) and mapX402SolanaRequirements
 *      (x402-client-hook.ts) copy a conflicted entry field by field and leave
 *      out maxTimeoutSeconds. The evaluator re-reads the copy, the timeout is
 *      gone, and the Gateway check passes. Reached by createTwzrdPayingFetch
 *      (an @x402/fetch payer, so an EVM Gateway client), createTwzrdWashBeforePayment
 *      and createTwzrdBeforePaymentHook.
 *   B. cloudflare-base.ts restates the package rules without imports and
 *      never reads `extra` or maxTimeoutSeconds: a Gateway offer with any
 *      window (or any verifyingContract) is approved and signed.
 *   C. No seat checks the window on a plain `exact` EVM offer. A seller can
 *      ask for years, and a STRING maxTimeoutSeconds is concatenated by the
 *      official client: now + "60" is "<now>60", tens of thousands of years.
 *
 * Run: npx tsx --test test/validity-window-bypass.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createTwzrdCloudflareBaseApproval,
  TwzrdBasePaymentBlockedError,
  withTwzrdBasePreflight,
} from "../src/cloudflare-base.js";
import { createTwzrdCloudflareX402Approval } from "../src/cloudflare-x402.js";
import { resolveConfig } from "../src/config.js";
import { evaluate_x402_resource } from "../src/evaluate.js";
import { x402RequirementsToIntent } from "../src/intent-adapters.js";
import { twzrdOnPaymentRequested } from "../src/mcp-hook.js";
import {
  GATEWAY_MAX_TIMEOUT_SECONDS,
  GATEWAY_TIMEOUT_REFUSED,
  resolveRequirementFields,
} from "../src/payto.js";
import { safeFetch } from "../src/safe-fetch.js";
import { evaluateWashOnlyBeforePayment, mapWashRequirements } from "../src/wash-default.js";
import { wrapFetchWithTwzrdGate } from "../src/wrap-fetch.js";
import {
  createTwzrdBeforePaymentHook,
  evaluateBeforePaymentCreation,
  mapX402SolanaRequirements,
} from "../src/x402-client-hook.js";

const MAINNET_GATEWAY = "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE";
const ATTACKER = "0x1111111111111111111111111111111111111111";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x3803A19280DeeFe533D177C4A169412BD341101b";
const RESOURCE = "https://seller.example/api";
const TEN_YEARS = 10 * 365 * 24 * 60 * 60;

const gatewayOffer = (extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: "eip155:8453",
  asset: BASE_USDC,
  amount: "10000",
  payTo: SELLER,
  resource: RESOURCE,
  maxTimeoutSeconds: 345600,
  extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: MAINNET_GATEWAY, ...extra },
  ...top,
});
/** A Gateway offer that asks for a window the pin refuses. */
const longGateway = (t: unknown = TEN_YEARS) => gatewayOffer({}, { maxTimeoutSeconds: t });
/** A plain EIP-3009 exact offer on Base (the token contract is the EIP-712 domain). */
const exactOffer = (t: unknown) => ({
  scheme: "exact",
  network: "eip155:8453",
  asset: BASE_USDC,
  amount: "10000",
  payTo: SELLER,
  resource: RESOURCE,
  maxTimeoutSeconds: t,
  extra: { name: "USD Coin", version: "2" },
});

let currentAccepts: unknown[] = [];
/** Intel that allows every seller and counts calls; the seller URL answers 402 with currentAccepts. */
function allowIntel() {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith("https://seller.example/")) {
      return new Response(JSON.stringify({ x402Version: 2, accepts: currentAccepts }), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    }
    urls.push(u);
    return new Response(
      JSON.stringify({
        wash_flagged: false,
        wash_confidence: "full",
        readiness_card: { decision: "allow", can_spend: true, trust_score: 90, wash_flagged: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof globalThis.fetch;
  return { fetch, intelCalls: () => urls.length };
}
const quiet = { refuseWashFlagged: false, refuseWashUnknown: false } as const;

// ── Part 1: seats that reach the check today ─────────────────────────────

test("the pin refuses a long or non-integer Gateway window and keeps the recipient", () => {
  for (const t of [TEN_YEARS, GATEWAY_MAX_TIMEOUT_SECONDS + 1, "60", "345600", 1.5, -1]) {
    const f = resolveRequirementFields(longGateway(t));
    assert.equal(f.conflict, GATEWAY_TIMEOUT_REFUSED, String(t));
    // payTo survives the refusal. Seats that only test for a recipient must
    // still refuse on `conflict` (see Part 2, A).
    assert.equal(f.payTo, SELLER);
  }
  assert.equal(resolveRequirementFields(gatewayOffer()).conflict, undefined);
});

for (const mode of ["observe", "strict"] as const) {
  test(`client hook refuses a 10-year Gateway window in ${mode}, before intel`, async () => {
    for (const t of [TEN_YEARS, "60"]) {
      const intel = allowIntel();
      const r = await evaluateBeforePaymentCreation(longGateway(t) as never, {
        fetch: intel.fetch, unsupportedNetworkMode: mode, ...quiet,
      });
      assert.equal(r?.abort, true, JSON.stringify(r));
      assert.match(String(r?.reason), /gateway_timeout_refused/);
      assert.equal(intel.intelCalls(), 0);
    }
  });
}

test("evaluate_x402_resource refuses a 10-year Gateway window", async () => {
  const intel = allowIntel();
  const r = await evaluate_x402_resource(RESOURCE, longGateway() as never, { fetch: intel.fetch, ...quiet });
  assert.equal(r.approved, false);
  assert.equal(r.reason, GATEWAY_TIMEOUT_REFUSED);
});

test("safeFetch refuses a 10-year Gateway window listed beside a pinned offer", async () => {
  currentAccepts = [gatewayOffer(), longGateway()];
  const intel = allowIntel();
  let payerCalls = 0;
  const r = await safeFetch({
    url: RESOURCE,
    fetch: intel.fetch,
    deliveryCapture: false,
    ...quiet,
    runPayer: async () => {
      payerCalls += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  });
  assert.equal(r.phase, "blocked");
  assert.match(String(r.error), /gateway_timeout_refused/);
  assert.equal(payerCalls, 0);
});

test("wrapFetchWithTwzrdGate does not hand a 10-year Gateway window to the payer", async () => {
  currentAccepts = [longGateway(), gatewayOffer()];
  const intel = allowIntel();
  const gated = wrapFetchWithTwzrdGate(intel.fetch, resolveConfig({ fetch: intel.fetch, ...quiet }));
  await assert.rejects(() => gated(RESOURCE), /gateway_timeout_refused/);
});

test("MCP hook and Cloudflare x402 approval refuse a 10-year Gateway window", async () => {
  const intel = allowIntel();
  const accepts = [longGateway(), gatewayOffer()];
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      await twzrdOnPaymentRequested({ accepts } as never, resolveConfig({ fetch: intel.fetch, ...quiet })),
      false,
    );
    const approve = createTwzrdCloudflareX402Approval({ fetch: intel.fetch, ...quiet });
    assert.equal(await approve({ x402Version: 2, resource: RESOURCE, accepts } as never), false);
  } finally {
    console.warn = warn;
  }
});

test("policy seats (x402RequirementsToIntent) refuse a 10-year Gateway window", () => {
  assert.throws(() => x402RequirementsToIntent(longGateway() as never, { resourceUrl: RESOURCE }), /gateway_timeout_refused/);
});

// ── Part 2: paths that reach signing without the check ───────────────────

test(
  "A: the requirement mappers keep maxTimeoutSeconds on a conflicted entry",
  { todo: "mapWashRequirements and mapX402SolanaRequirements drop maxTimeoutSeconds, laundering gateway_timeout_refused" },
  () => {
    for (const map of [mapWashRequirements, mapX402SolanaRequirements]) {
      const m = map(longGateway() as never) as Record<string, unknown>;
      assert.equal(m.maxTimeoutSeconds, TEN_YEARS, `${map.name} dropped maxTimeoutSeconds`);
      assert.equal(resolveRequirementFields(m).conflict, GATEWAY_TIMEOUT_REFUSED, `${map.name} laundered the refusal`);
    }
  },
);

test(
  "A: the wash-only evaluator (createTwzrdPayingFetch's check) refuses a 10-year Gateway window",
  { todo: "createTwzrdPayingFetch scores mapWashRequirements(offer), which has no maxTimeoutSeconds" },
  async () => {
    const intel = allowIntel();
    const r = await evaluateWashOnlyBeforePayment(mapWashRequirements(longGateway() as never), { fetch: intel.fetch });
    assert.ok(r && r.abort === true, `proceeded: ${JSON.stringify(r)}`);
    assert.match(String(r.reason), /gateway_timeout_refused/);
  },
);

test(
  "A: createTwzrdBeforePaymentHook refuses a 10-year Gateway window",
  { todo: "the hook evaluates mapX402SolanaRequirements(requirements), which has no maxTimeoutSeconds" },
  async () => {
    const intel = allowIntel();
    const hook = createTwzrdBeforePaymentHook({ fetch: intel.fetch, ...quiet });
    const r = (await hook(longGateway() as never)) as { abort?: boolean; reason?: string } | void;
    assert.ok(r && r.abort === true, `proceeded: ${JSON.stringify(r)}`);
    assert.match(String(r.reason), /gateway_timeout_refused/);
  },
);

async function cloudflareBase(accepts: Array<Record<string, unknown>>) {
  const intelFetch = (async () =>
    new Response(
      JSON.stringify({
        readiness_card: { decision: "allow", trust_score: 90, score: 90, recommended_cap_usdc: 100, wash_flagged: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const requirements = { resource: RESOURCE, accepts };
  const approved = await createTwzrdCloudflareBaseApproval({ fetch: intelFetch })(requirements);
  let signed = 0;
  try {
    await withTwzrdBasePreflight(requirements, { fetch: intelFetch }, async () => {
      signed += 1;
    });
  } catch (error) {
    assert.ok(error instanceof TwzrdBasePaymentBlockedError, String(error));
  }
  return { approved, signed };
}

test(
  "B: the Cloudflare Base seat refuses a 10-year Gateway window",
  { todo: "cloudflare-base.ts baseOffer never reads maxTimeoutSeconds" },
  async () => {
    const r = await cloudflareBase([longGateway()]);
    assert.equal(r.approved, false);
    assert.equal(r.signed, 0);
  },
);

test(
  "B: the Cloudflare Base seat refuses an unpinned Gateway verifyingContract",
  { todo: "cloudflare-base.ts baseOffer never reads extra, so the 0.26.0 F3 pin is missing too" },
  async () => {
    const r = await cloudflareBase([gatewayOffer({ verifyingContract: ATTACKER })]);
    assert.equal(r.approved, false);
    assert.equal(r.signed, 0);
  },
);

for (const t of [TEN_YEARS, "60"]) {
  test(
    `C: the client hook refuses a plain exact EVM offer with maxTimeoutSeconds ${JSON.stringify(t)}`,
    { todo: "no seat bounds the validity window on a non-Gateway EVM offer" },
    async () => {
      const intel = allowIntel();
      const r = await evaluateBeforePaymentCreation(exactOffer(t) as never, {
        fetch: intel.fetch, unsupportedNetworkMode: "strict", ...quiet,
      });
      assert.equal(r?.abort, true, `proceeded: ${JSON.stringify(r)}`);
      assert.equal(intel.intelCalls(), 0, "refused on the offer's shape, before intel");
    },
  );
}
