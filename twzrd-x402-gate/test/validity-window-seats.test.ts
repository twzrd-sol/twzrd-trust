/**
 * Validity-window cap, second sweep: the seats 0.30.0 adds, the Gateway rule
 * on every seat, and every x402 v1 EVM network name.
 *
 * The x402 EVM clients sign `validBefore` (EIP-3009) or the Permit2 `deadline`
 * as now + `maxTimeoutSeconds`, so the seller decides how long a signed
 * authorization stays collectable. test/max-validity-window.test.ts covers the
 * cap on the seats that got it first. This file covers:
 *
 *   1. The Gateway batching rule (8 days, 0.26.0) on every seat that reads
 *      resolveRequirementFields, so a refactor cannot drop it silently.
 *   2. Two seats that reached a signer with no window check in 0.29.0:
 *      A. The wash seat (createTwzrdWashBeforePaymentHook,
 *         createTwzrdPayingClient, evaluateWashOnlyBeforePayment, and
 *         createTwzrdPayingFetch through it). mapWashRequirements dropped
 *         maxTimeoutSeconds, so a refused Gateway window read clean on the
 *         copy and was signed. mapX402SolanaRequirements dropped it too.
 *      B. twzrd-x402-gate/cloudflare-base read neither `extra` nor
 *         maxTimeoutSeconds: any window, and any Gateway verifyingContract,
 *         was approved and signed.
 *   3. Every x402 v1 EVM network name @x402/evm 2.33.0 maps to a chain id,
 *      plus names and ids it does not map: all are capped. Only an exact
 *      Solana label is exempt, so the cap does not depend on how
 *      classifyNetwork reads a name (it reads "sei-testnet" as a Solana
 *      testnet label).
 *
 * Adapted from the tests in PR #456, which found A and B.
 *
 * Run: npx tsx --test test/validity-window-seats.test.ts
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
  DEFAULT_MAX_VALIDITY_WINDOW_SECONDS,
  GATEWAY_MAX_TIMEOUT_SECONDS,
  GATEWAY_TIMEOUT_REFUSED,
  GATEWAY_WALLET_CONTRACTS,
  MAX_VALIDITY_WINDOW_REFUSED,
  maxValidityWindowRefusal,
  resolveRequirementFields,
} from "../src/payto.js";
import { safeFetch } from "../src/safe-fetch.js";
import {
  createTwzrdPayingClient,
  createTwzrdWashBeforePaymentHook,
  evaluateWashOnlyBeforePayment,
  mapWashRequirements,
} from "../src/wash-default.js";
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
const ONE_YEAR = 365 * 24 * 60 * 60;
const CAP = DEFAULT_MAX_VALIDITY_WINDOW_SECONDS;

const gatewayOffer = (extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: "eip155:8453",
  asset: BASE_USDC,
  amount: "10000",
  payTo: SELLER,
  resource: RESOURCE,
  maxTimeoutSeconds: 345600 as unknown,
  extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: MAINNET_GATEWAY, ...extra } as Record<string, unknown>,
  ...top,
});
/** A Gateway offer that asks for a window the pin refuses. */
const longGateway = (t: unknown = TEN_YEARS) => gatewayOffer({}, { maxTimeoutSeconds: t });
/** A plain EIP-3009 exact offer (Base unless `top` says otherwise). */
const exactOffer = (t: unknown, top: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: "eip155:8453",
  asset: BASE_USDC,
  amount: "10000",
  payTo: SELLER,
  resource: RESOURCE,
  maxTimeoutSeconds: t,
  extra: { name: "USD Coin", version: "2" } as Record<string, unknown>,
  ...top,
});
/** An exact offer with no maxTimeoutSeconds key at all. */
const noWindowOffer = (): Record<string, unknown> => {
  const { maxTimeoutSeconds: _t, ...rest } = exactOffer(60);
  return rest;
};
/** Windows the cap refuses whatever it is set to. */
const MALFORMED: unknown[] = [undefined, null, 0, -0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60", "300", [60], {}];
const show = (v: unknown): string =>
  typeof v === "number" ? (Object.is(v, -0) ? "-0" : String(v)) : (JSON.stringify(v) ?? String(v));
const reasonOf = (r: unknown): string => String((r as { reason?: unknown } | undefined | null)?.reason ?? "");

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

// ── Part 1: seats that reached the Gateway check before 0.30.0 ───────────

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

test("createTwzrdBeforePaymentHook refuses a 10-year Gateway window (it scores the raw requirements, not the mapped copy)", async () => {
  const intel = allowIntel();
  const hook = createTwzrdBeforePaymentHook({ fetch: intel.fetch, ...quiet });
  const r = (await hook(longGateway() as never)) as { abort?: boolean; reason?: string } | void;
  assert.ok(r && r.abort === true, `proceeded: ${JSON.stringify(r)}`);
  assert.match(String(r.reason), /gateway_timeout_refused/);
});

test("policy seats (x402RequirementsToIntent) refuse a 10-year Gateway window", () => {
  assert.throws(() => x402RequirementsToIntent(longGateway() as never, { resourceUrl: RESOURCE }), /gateway_timeout_refused/);
});

// ── Part 2: seats that reached a signer with no window check in 0.29.0 ───

test("A: the wash and Solana mappers keep maxTimeoutSeconds, conflicted or clean, as given", () => {
  for (const map of [mapWashRequirements, mapX402SolanaRequirements]) {
    const conflicted = map(longGateway() as never) as Record<string, unknown>;
    assert.equal(conflicted.maxTimeoutSeconds, TEN_YEARS, `${map.name} dropped the window on a conflicted entry`);
    assert.equal(resolveRequirementFields(conflicted).conflict, GATEWAY_TIMEOUT_REFUSED, `${map.name} laundered the refusal`);
    assert.equal((map(exactOffer(60) as never) as Record<string, unknown>).maxTimeoutSeconds, 60, map.name);
    assert.equal((map(exactOffer("60") as never) as Record<string, unknown>).maxTimeoutSeconds, "60", `${map.name}: raw value`);
    assert.equal(Object.prototype.hasOwnProperty.call(map(noWindowOffer() as never), "maxTimeoutSeconds"), false, map.name);
  }
});

test("A: the wash mapper keeps extra on a clean entry, so a pinned Gateway offer is still read as one", () => {
  const m = mapWashRequirements(gatewayOffer() as never) as Record<string, unknown>;
  assert.deepEqual(m.extra, gatewayOffer().extra);
  assert.equal(maxValidityWindowRefusal(m, CAP), undefined, "a 4-day Gateway window is the Gateway rule's, not the cap's");
});

test("A: the wash-only evaluator refuses a long, missing or malformed window before intel", async () => {
  const gw = allowIntel();
  const g = await evaluateWashOnlyBeforePayment(mapWashRequirements(longGateway() as never), { fetch: gw.fetch });
  assert.equal(g?.abort, true, `10-year Gateway window proceeded: ${JSON.stringify(g)}`);
  assert.match(reasonOf(g), /gateway_timeout_refused/);
  assert.equal(gw.intelCalls(), 0);
  const offers: Array<Record<string, unknown>> = [
    exactOffer(CAP + 1),
    exactOffer(3600),
    exactOffer(ONE_YEAR),
    noWindowOffer(),
    ...MALFORMED.map((t) => exactOffer(t)),
  ];
  for (const offer of offers) {
    const intel = allowIntel();
    const r = await evaluateWashOnlyBeforePayment(mapWashRequirements(offer as never), { fetch: intel.fetch });
    const label = show(offer.maxTimeoutSeconds);
    assert.equal(r?.abort, true, `${label} proceeded`);
    assert.match(reasonOf(r), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), label);
    assert.equal(intel.intelCalls(), 0, `${label}: refused before intel`);
  }
});

test("A: the wash-only evaluator lets a window inside the cap through to intel and reads a raised cap", async () => {
  const cases: Array<[Record<string, unknown>, { maxValidityWindowSeconds?: number }]> = [
    [exactOffer(60), {}],
    [exactOffer(CAP), {}],
    [exactOffer(600), { maxValidityWindowSeconds: 600 }],
    [gatewayOffer(), {}],
  ];
  for (const [offer, opts] of cases) {
    const intel = allowIntel();
    const r = await evaluateWashOnlyBeforePayment(mapWashRequirements(offer as never), { fetch: intel.fetch, ...opts });
    const label = show(offer.maxTimeoutSeconds);
    assert.doesNotMatch(reasonOf(r), /refused/, label);
    assert.ok(intel.intelCalls() > 0, `${label}: scored, not refused on shape`);
  }
});

test("A: createTwzrdWashBeforePaymentHook refuses before intel; a malformed cap throws when the hook is built", async () => {
  const intel = allowIntel();
  const hook = createTwzrdWashBeforePaymentHook({ fetch: intel.fetch });
  const r = await hook(exactOffer(3600) as never);
  assert.equal(r?.abort, true, `proceeded: ${JSON.stringify(r)}`);
  assert.match(reasonOf(r), /max_validity_window_refused/);
  const g = await hook(longGateway() as never);
  assert.equal(g?.abort, true);
  assert.match(reasonOf(g), /gateway_timeout_refused/);
  assert.equal(intel.intelCalls(), 0);
  for (const bad of [0, -1, 1.5, "300", Number.NaN, null]) {
    assert.throws(
      () => createTwzrdWashBeforePaymentHook({ fetch: intel.fetch, maxValidityWindowSeconds: bad as never }),
      TypeError,
      show(bad),
    );
  }
});

test("A: createTwzrdPayingClient hands maxValidityWindowSeconds to its hook, not to the client", async () => {
  const intel = allowIntel();
  const raised = createTwzrdPayingClient({ wallet: {}, fetch: intel.fetch, maxValidityWindowSeconds: 600 });
  assert.equal(Object.prototype.hasOwnProperty.call(raised, "maxValidityWindowSeconds"), false);
  assert.doesNotMatch(reasonOf(await raised.beforePayment(exactOffer(600) as never)), /refused/);
  const byDefault = createTwzrdPayingClient({ wallet: {}, fetch: intel.fetch });
  const r = await byDefault.beforePayment(exactOffer(600) as never);
  assert.equal(r?.abort, true);
  assert.match(reasonOf(r), /max_validity_window_refused/);
});

function withExtra(offer: Record<string, unknown>, more: Record<string, unknown>): Record<string, unknown> {
  return { ...offer, extra: { ...(offer.extra as Record<string, unknown>), ...more } };
}

async function cloudflareBase(accepts: Array<Record<string, unknown>>, extra: { maxValidityWindowSeconds?: number } = {}) {
  const intelFetch = (async () =>
    new Response(
      JSON.stringify({
        readiness_card: { decision: "allow", trust_score: 90, score: 90, recommended_cap_usdc: 100, wash_flagged: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const options = { fetch: intelFetch, ...extra };
  const requirements = { resource: RESOURCE, accepts } as never;
  const approved = await createTwzrdCloudflareBaseApproval(options)(requirements);
  let signed = 0;
  let reasons: string[] = [];
  try {
    await withTwzrdBasePreflight(requirements, options, async () => {
      signed += 1;
    });
  } catch (error) {
    assert.ok(error instanceof TwzrdBasePaymentBlockedError, String(error));
    reasons = error.verdict.reasons;
  }
  return { approved, signed, reasons };
}

test("B: the Cloudflare Base seat refuses a 10-year Gateway window and an unpinned Gateway contract", async () => {
  for (const offer of [longGateway(), gatewayOffer({ verifyingContract: ATTACKER })]) {
    const r = await cloudflareBase([offer]);
    assert.equal(r.approved, false);
    assert.equal(r.signed, 0);
    assert.deepEqual(r.reasons, [resolveRequirementFields(offer).conflict]);
  }
});

test("B: the Cloudflare Base seat caps a plain exact offer at 300 s and refuses a missing or malformed window", async () => {
  const refused: Array<Record<string, unknown>> = [
    exactOffer(CAP + 1),
    exactOffer(3600),
    exactOffer(TEN_YEARS),
    noWindowOffer(),
    ...MALFORMED.map((t) => exactOffer(t)),
  ];
  for (const offer of refused) {
    const label = show(offer.maxTimeoutSeconds);
    const r = await cloudflareBase([offer]);
    assert.equal(r.approved, false, label);
    assert.equal(r.signed, 0, label);
    assert.deepEqual(r.reasons, [MAX_VALIDITY_WINDOW_REFUSED], label);
  }
  for (const t of [1, 60, CAP]) {
    const r = await cloudflareBase([exactOffer(t)]);
    assert.equal(r.approved, true, String(t));
    assert.equal(r.signed, 1, String(t));
  }
});

test("B: the Cloudflare Base seat reads a raised maxValidityWindowSeconds; a malformed one throws", async () => {
  assert.equal((await cloudflareBase([exactOffer(600)], { maxValidityWindowSeconds: 600 })).signed, 1);
  assert.equal((await cloudflareBase([exactOffer(601)], { maxValidityWindowSeconds: 600 })).signed, 0);
  for (const bad of [0, -1, 1.5, "300", Number.NaN, null]) {
    assert.throws(() => createTwzrdCloudflareBaseApproval({ maxValidityWindowSeconds: bad as never }), TypeError, show(bad));
    let signed = 0;
    await assert.rejects(
      () =>
        withTwzrdBasePreflight(
          { resource: RESOURCE, accepts: [exactOffer(60)] } as never,
          { maxValidityWindowSeconds: bad as never },
          async () => {
            signed += 1;
          },
        ),
      TypeError,
      show(bad),
    );
    assert.equal(signed, 0, show(bad));
  }
});

test("B: the Cloudflare Base seat signs what the main entry signs and refuses with the same code", async () => {
  const offers: Array<Record<string, unknown>> = [
    exactOffer(60),
    exactOffer(CAP),
    exactOffer(CAP + 1),
    exactOffer("60"),
    noWindowOffer(),
    gatewayOffer(),
    longGateway(GATEWAY_MAX_TIMEOUT_SECONDS),
    longGateway(GATEWAY_MAX_TIMEOUT_SECONDS + 1),
    longGateway("60"),
    gatewayOffer({ verifyingContract: ATTACKER }),
    gatewayOffer({ version: "3" }),
    gatewayOffer({ version: undefined }),
    ...[...GATEWAY_WALLET_CONTRACTS].map((c) => gatewayOffer({ verifyingContract: c })),
    // 0.30.0: the 8-day rule holds only for an exact EIP-3009 batch.
    withExtra(gatewayOffer(), { assetTransferMethod: "permit2" }),
    withExtra(gatewayOffer(), { assetTransferMethod: "eip3009" }),
    withExtra(gatewayOffer(), { assetTransferMethod: "Permit2" }),
    withExtra(longGateway(GATEWAY_MAX_TIMEOUT_SECONDS), { assetTransferMethod: "permit2" }),
    { ...withExtra(gatewayOffer(), { assetTransferMethod: "permit2" }), maxTimeoutSeconds: CAP },
    { ...longGateway(GATEWAY_MAX_TIMEOUT_SECONDS), scheme: undefined },
    // The scheme is compared as written, as @x402/core matches it.
    { ...longGateway(GATEWAY_MAX_TIMEOUT_SECONDS), scheme: "Exact" },
    { ...longGateway(GATEWAY_MAX_TIMEOUT_SECONDS), scheme: " exact " },
    // upto is in the test below: this seat refuses any scheme but exact first, with its own code.
  ];
  for (const o of offers) {
    const expected = resolveRequirementFields(o).conflict ?? maxValidityWindowRefusal(o, CAP);
    const r = await cloudflareBase([o]);
    const label = JSON.stringify({ t: o.maxTimeoutSeconds, extra: o.extra });
    assert.equal(r.approved, expected === undefined, label);
    assert.equal(r.signed, expected === undefined ? 1 : 0, label);
    if (expected !== undefined) assert.deepEqual(r.reasons, [expected], label);
  }
});

test("B: the Cloudflare Base seat caps a Gateway-named offer that asks for Permit2 or upto, or spells exact another way", async () => {
  const eightDays = longGateway(GATEWAY_MAX_TIMEOUT_SECONDS);
  const cases: Array<[Record<string, unknown>, string]> = [
    [withExtra(eightDays, { assetTransferMethod: "permit2" }), MAX_VALIDITY_WINDOW_REFUSED],
    [{ ...eightDays, scheme: "upto" }, "scheme_not_exact"],
    [{ ...eightDays, scheme: "Exact" }, MAX_VALIDITY_WINDOW_REFUSED],
    [{ ...eightDays, scheme: " exact " }, MAX_VALIDITY_WINDOW_REFUSED],
  ];
  for (const [offer, code] of cases) {
    const r = await cloudflareBase([offer]);
    assert.equal(r.approved, false, JSON.stringify(offer));
    assert.equal(r.signed, 0, JSON.stringify(offer));
    assert.deepEqual(r.reasons, [code], JSON.stringify(offer));
    assert.equal(resolveRequirementFields(offer).conflict ?? maxValidityWindowRefusal(offer, CAP), MAX_VALIDITY_WINDOW_REFUSED);
  }
  assert.equal((await cloudflareBase([eightDays])).signed, 1);
});

test("Cloudflare x402 approval refuses a window above the cap before intel, and reads a raised cap", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const intel = allowIntel();
    const approve = createTwzrdCloudflareX402Approval({ fetch: intel.fetch, ...quiet });
    assert.equal(await approve({ x402Version: 2, resource: RESOURCE, accepts: [exactOffer(3600)] } as never), false);
    assert.equal(intel.intelCalls(), 0, "refused on the offer's shape");
    const raised = createTwzrdCloudflareX402Approval({ fetch: intel.fetch, ...quiet, maxValidityWindowSeconds: 3600 });
    await raised({ x402Version: 2, resource: RESOURCE, accepts: [exactOffer(3600)] } as never);
    assert.ok(intel.intelCalls() > 0, "with the cap raised the same offer is scored");
  } finally {
    console.warn = warn;
  }
});

// ── Part 3: every x402 v1 EVM network name is capped ────────────────────

/** Keys of @x402/evm 2.33.0 EVM_NETWORK_CHAIN_ID_MAP, copied 2026-12-03. */
const X402_EVM_V1_NETWORKS = [
  "ethereum", "sepolia", "abstract", "abstract-testnet", "base-sepolia", "base", "avalanche-fuji",
  "avalanche", "iotex", "sei", "sei-testnet", "polygon", "polygon-amoy", "peaq", "story", "educhain",
  "skale-base-sepolia", "megaeth", "monad", "monad-testnet", "stable", "stable-testnet", "celo",
  "flare", "hemi", "hemi-testnet",
];
/** Names and CAIP-2 ids that map does not list, which another client may still sign. */
const OTHER_EVM_NETWORKS = [
  "optimism", "bsc", "arbitrum", "evm:1", "eip155:1", "eip155:10", "eip155:56", "eip155:42161", "eip155:1329", "eip155:1328",
];
const ALL_EVM = [...X402_EVM_V1_NETWORKS, ...OTHER_EVM_NETWORKS];

test("every x402 v1 EVM network name, and every unlisted EVM name or id, is capped", () => {
  for (const network of ALL_EVM) {
    const offer = (t: unknown) => exactOffer(t, { network });
    assert.equal(maxValidityWindowRefusal(offer(ONE_YEAR), CAP), MAX_VALIDITY_WINDOW_REFUSED, `${network}: one year`);
    assert.equal(maxValidityWindowRefusal(offer(CAP + 1), CAP), MAX_VALIDITY_WINDOW_REFUSED, `${network}: cap + 1`);
    for (const t of MALFORMED) {
      assert.equal(maxValidityWindowRefusal(offer(t), CAP), MAX_VALIDITY_WINDOW_REFUSED, `${network}: ${show(t)}`);
    }
    assert.equal(maxValidityWindowRefusal(offer(CAP), CAP), undefined, `${network}: at the cap`);
  }
});

test("the official-client hook refuses a one-year window on every EVM name before intel, in observe and strict", async () => {
  for (const mode of ["observe", "strict"] as const) {
    for (const network of ALL_EVM) {
      const intel = allowIntel();
      const r = await evaluateBeforePaymentCreation(exactOffer(ONE_YEAR, { network }) as never, {
        fetch: intel.fetch,
        unsupportedNetworkMode: mode,
        ...quiet,
      });
      assert.equal(r?.abort, true, `${mode} ${network}: ${JSON.stringify(r)}`);
      assert.equal(intel.intelCalls(), 0, `${mode} ${network}: zero intel`);
      if (mode === "observe") assert.match(reasonOf(r), /max_validity_window_refused/, network);
    }
  }
});

test("the wash seat and the Cloudflare x402 approval refuse a one-year window on every EVM name", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const network of ALL_EVM) {
      const intel = allowIntel();
      const w = await createTwzrdWashBeforePaymentHook({ fetch: intel.fetch })(exactOffer(ONE_YEAR, { network }) as never);
      assert.equal(w?.abort, true, `wash ${network}`);
      assert.match(reasonOf(w), /max_validity_window_refused/, `wash ${network}`);
      const approve = createTwzrdCloudflareX402Approval({ fetch: intel.fetch, ...quiet });
      const accepts = [exactOffer(ONE_YEAR, { network })];
      assert.equal(await approve({ x402Version: 2, resource: RESOURCE, accepts } as never), false, `cloudflare-x402 ${network}`);
      assert.equal(intel.intelCalls(), 0, `${network}: zero intel`);
    }
  } finally {
    console.warn = warn;
  }
});
