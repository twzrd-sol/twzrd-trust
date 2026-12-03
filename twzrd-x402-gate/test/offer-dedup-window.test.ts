/**
 * Every accepts[] entry the client could sign is checked, including one that
 * differs from another only in its window (0.29.1).
 *
 * A fetch wrapper or MCP hook cannot tell which accepts[] entry the paying
 * client will sign, so it checks each distinct entry (0.11.2). Until 0.29.1
 * two entries were one offer when recipient, amount, asset and network agreed.
 * @x402/core passes over an entry whose scheme it has not registered (the
 * match is case-sensitive: "Exact" is not "exact") and prefers an
 * authorization entry to an upfront one. So a seller could list a 60 s decoy
 * the client passes over next to a one-year entry it signs: the two collapsed
 * into one offer, only the decoy was checked, and the client signed the year.
 * The key now covers scheme, maxTimeoutSeconds and extra as well, and the
 * network as written (it was lower-cased; @x402/core matches it as written).
 *
 * Also here: the cap skipped every scheme but exact and upto, so a client
 * that registers another scheme ("deferred", say) signed whatever window the
 * seller asked for. Every scheme is capped now. (auth-capture and
 * batch-settlement, whose @x402/evm clients also sign now + maxTimeoutSeconds,
 * are refused outright on their own.)
 *
 * The seat tests drive the real @x402/fetch client (x402Client and
 * wrapFetchWithPayment) with a scheme that records the window it signs. Intel
 * allows every seller, so the window check is all that stands between the
 * seller and a signature.
 *
 * Run: npx tsx --test test/offer-dedup-window.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { PaymentRequirements, SchemeNetworkClient } from "@x402/core/types";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";

import {
  distinctOffers,
  firstRefusedOffer,
  MAX_DISTINCT_OFFERS,
  sameOffer,
  TOO_MANY_PAYMENT_OPTIONS,
} from "../src/all-offers.js";
import { resolveConfig } from "../src/config.js";
import { createLocalDecisionSigner } from "../src/decision-token.js";
import { twzrdOnPaymentRequested } from "../src/mcp-hook.js";
import { createTwzrdPayingFetch } from "../src/paying-fetch.js";
import { MAX_VALIDITY_WINDOW_REFUSED } from "../src/payto.js";
import { createTwzrdPolicyFetch } from "../src/policy-fetch.js";
import { createMemorySpendLedger } from "../src/policy-runtime.js";
import { safeFetch } from "../src/safe-fetch.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import { wrapFetchWithTwzrdGate } from "../src/wrap-fetch.js";

const NETWORK = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const RESOURCE = "https://seller.test/x";
const YEAR = 31_536_000;
const USDC_EXTRA = { name: "USD Coin", version: "2" };

type Offer = Record<string, unknown>;
const offer = (t: unknown, top: Offer = {}): Offer => ({
  scheme: "exact",
  network: NETWORK,
  amount: "1000",
  asset: USDC,
  payTo: SELLER,
  maxTimeoutSeconds: t,
  extra: { ...USDC_EXTRA },
  ...top,
});
const without = (o: Offer, key: string): Offer => {
  const { [key]: _drop, ...rest } = o;
  return rest;
};
/** The one-year entry @x402/core signs when a decoy is listed before it. */
const YEAR_OFFER = offer(YEAR);
/** 60 s entries @x402/core passes over when YEAR_OFFER is listed too. */
const DECOYS: ReadonlyArray<[string, Offer]> = [
  ["extra.paymentFlow upfront", offer(60, { extra: { ...USDC_EXTRA, paymentFlow: "upfront" } })],
  ['scheme "Exact"', offer(60, { scheme: "Exact" })],
];
const INTEL_ALLOW = {
  wash_flagged: false,
  wash_confidence: "full",
  readiness_card: { decision: "allow", can_spend: true, trust_score: 90, wash_flagged: false },
};
const quiet = { refuseWashFlagged: false, refuseWashUnknown: false } as const;

/**
 * A seller that answers 402 with `accepts` (JSON body and PAYMENT-REQUIRED
 * header) until a paid retry arrives, intel that allows every seller, and an
 * x402Client whose exact scheme records the window of each payload it signs.
 */
function market(accepts: Offer[], schemes: readonly string[] = ["exact"]) {
  const signed: unknown[] = [];
  const state = { intel: 0, paid: 0 };
  const challenge = { x402Version: 2, resource: { url: RESOURCE }, accepts };
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.startsWith("https://seller.test/")) {
      state.intel += 1;
      return Response.json(INTEL_ALLOW);
    }
    if (request.headers.has("payment-signature") || request.headers.has("x-payment")) {
      state.paid += 1;
      return new Response("ok", { status: 200 });
    }
    return new Response(JSON.stringify(challenge), {
      status: 402,
      headers: { "content-type": "application/json", "payment-required": btoa(JSON.stringify(challenge)) },
    });
  }) as typeof globalThis.fetch;
  const recording = (name: string): SchemeNetworkClient => ({
    scheme: name,
    // Recognize the offer's asset as default USDC, so @x402/core's spend
    // controls (default assets only, capped) let a $0.001 payment through.
    findDefaultAsset: (asset: string) => ({ asset, decimals: 6, symbol: "USDC" }),
    async createPaymentPayload(version: number, requirements: PaymentRequirements) {
      signed.push(requirements.maxTimeoutSeconds);
      return { x402Version: version, payload: { signature: "0xstub" } };
    },
  });
  const client = new x402Client();
  for (const name of schemes) client.register(NETWORK, recording(name));
  return { fetch, client, signed, state, challenge };
}
type Market = ReturnType<typeof market>;

async function quietly<T>(f: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = warn;
  }
}

// ── The key ───────────────────────────────────────────────────────────────

test("distinctOffers: entries that differ only in scheme, window or extra are separate offers", () => {
  const a = offer(60);
  const others: ReadonlyArray<[string, Offer]> = [
    ["maxTimeoutSeconds 60 vs one year", offer(YEAR)],
    ['maxTimeoutSeconds 60 vs "60"', offer("60")],
    ["maxTimeoutSeconds missing", without(a, "maxTimeoutSeconds")],
    ['scheme "Exact"', offer(60, { scheme: "Exact" })],
    ["scheme missing", without(a, "scheme")],
    ["extra.paymentFlow", offer(60, { extra: { ...USDC_EXTRA, paymentFlow: "upfront" } })],
    ["extra.assetTransferMethod", offer(60, { extra: { ...USDC_EXTRA, assetTransferMethod: "permit2" } })],
    ["extra nested value", offer(60, { extra: { ...USDC_EXTRA, n: { a: 1 } } })],
    ["extra missing", without(a, "extra")],
    ['network "EIP155:8453"', offer(60, { network: "EIP155:8453" })],
  ];
  for (const [label, other] of others) {
    assert.equal(distinctOffers([a, other]).length, 2, label);
    assert.equal(sameOffer(a, other), false, label);
  }
  assert.equal(distinctOffers([offer(0), offer(-0)]).length, 2, "0 and -0");
});

test("distinctOffers: a repeated entry is one offer, whatever its key order", () => {
  const a = offer(60, { extra: { name: "USD Coin", version: "2", n: { b: 2, a: 1 } } });
  const reordered: Offer = {
    extra: { n: { a: 1, b: 2 }, version: "2", name: "USD Coin" },
    maxTimeoutSeconds: 60,
    payTo: SELLER,
    asset: USDC,
    amount: "1000",
    network: NETWORK,
    scheme: "exact",
  };
  assert.equal(distinctOffers([a, structuredClone(a), reordered]).length, 1);
  assert.equal(sameOffer(a, reordered), true);
});

test("distinctOffers: an extra JSON cannot write (a cycle, a BigInt) never matches, and does not throw", () => {
  const cyclic: Record<string, unknown> = { name: "USD Coin" };
  cyclic.self = cyclic;
  const looped = offer(60, { extra: cyclic });
  const big = offer(60, { extra: { amount: 10n } });
  assert.equal(distinctOffers([looped, looped]).length, 2);
  assert.equal(distinctOffers([big, big]).length, 2);
  assert.equal(sameOffer(big, big), false);
});

test("variants of one offer count toward the eight-offer limit", async () => {
  const variants = Array.from({ length: MAX_DISTINCT_OFFERS + 1 }, (_, i) => offer(60 + i));
  const offers = distinctOffers(variants);
  assert.equal(offers.length, MAX_DISTINCT_OFFERS + 1);
  const refused = await firstRefusedOffer(offers, { agentIntent: "test" });
  assert.equal(refused?.reason, TOO_MANY_PAYMENT_OPTIONS);
});

test("firstRefusedOffer checks the one-year entry when the decoy is the offer already scored (safeFetch's path)", async () => {
  for (const [label, decoy] of DECOYS) {
    const m = market([]);
    const refused = await firstRefusedOffer(distinctOffers([decoy, YEAR_OFFER]), {
      config: resolveConfig({ fetch: m.fetch, ...quiet }),
      agentIntent: "test",
      skip: decoy,
    });
    assert.equal(refused?.reason, MAX_VALIDITY_WINDOW_REFUSED, label);
    assert.equal(refused?.offer.maxTimeoutSeconds, YEAR, label);
    assert.equal(m.state.intel, 0, `${label}: refused before intel`);
  }
});

// ── The seats, with the real @x402/fetch client ──────────────────────────

test("premise: with no gate, @x402/core passes over each decoy and signs the one-year entry", async () => {
  for (const [label, decoy] of DECOYS) {
    const m = market([decoy, YEAR_OFFER]);
    const r = await wrapFetchWithPayment(m.fetch, m.client)(RESOURCE);
    assert.equal(r.status, 200, label);
    assert.deepEqual(m.signed, [YEAR], label);
  }
});

const SEATS: ReadonlyArray<[string, (m: Market) => Promise<Response>]> = [
  ["withTwzrdGuard", (m) => wrapFetchWithPayment(withTwzrdGuard(m.fetch, { fetch: m.fetch }), m.client)(RESOURCE)],
  [
    "wrapFetchWithTwzrdGate",
    (m) => wrapFetchWithPayment(wrapFetchWithTwzrdGate(m.fetch, resolveConfig({ fetch: m.fetch, ...quiet })), m.client)(RESOURCE),
  ],
  [
    "createTwzrdPayingFetch with a wallet",
    (m) => createTwzrdPayingFetch({ wallet: m.client, rawFetch: m.fetch, fetch: m.fetch, deliveryCapture: false })(RESOURCE),
  ],
  [
    "createTwzrdPolicyFetch with a wallet",
    (m) =>
      createTwzrdPolicyFetch({
        signer: createLocalDecisionSigner({ keyId: "offer-dedup-test" }),
        wallet: m.client,
        rawFetch: m.fetch,
        fetch: m.fetch,
        ledger: createMemorySpendLedger(),
        deliveryCapture: false,
      })(RESOURCE),
  ],
];

for (const [seat, pay] of SEATS) {
  test(`${seat}: a one-year entry listed after a 60 s decoy refuses; nothing is signed`, async () => {
    for (const [label, decoy] of DECOYS) {
      const m = market([decoy, YEAR_OFFER]);
      await quietly(() => assert.rejects(pay(m), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), label));
      assert.deepEqual(m.signed, [], `${label}: signed windows`);
      assert.equal(m.state.paid, 0, `${label}: paid retries`);
    }
  });

  test(`${seat}: control, a lone 60 s entry is signed and paid`, async () => {
    const m = market([offer(60)]);
    const r = await quietly(() => pay(m));
    assert.equal(r.status, 200);
    assert.deepEqual(m.signed, [60]);
    assert.equal(m.state.paid, 1);
  });
}

// ── Every scheme is capped ───────────────────────────────────────────────

/** A scheme the gate does not refuse on its own, registered by the client. */
const OTHER_SCHEMES = ["deferred"] as const;

test("premise: a client that registers another scheme signs a one-year entry of it", async () => {
  for (const scheme of OTHER_SCHEMES) {
    const m = market([offer(YEAR, { scheme })], OTHER_SCHEMES);
    const r = await wrapFetchWithPayment(m.fetch, m.client)(RESOURCE);
    assert.equal(r.status, 200, scheme);
    assert.deepEqual(m.signed, [YEAR], scheme);
  }
});

for (const [seat, pay] of SEATS) {
  test(`${seat}: a one-year entry of a scheme the gate does not know refuses; nothing is signed`, async () => {
    for (const scheme of OTHER_SCHEMES) {
      const m = market([offer(YEAR, { scheme })], OTHER_SCHEMES);
      await quietly(() => assert.rejects(pay(m), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), scheme));
      assert.deepEqual(m.signed, [], `${scheme}: signed windows`);
      assert.equal(m.state.paid, 0, `${scheme}: paid retries`);
    }
  });
}

test("MCP hook: a one-year entry listed after a 60 s decoy refuses; a lone 60 s entry is approved", async () => {
  for (const [label, decoy] of DECOYS) {
    const m = market([decoy, YEAR_OFFER]);
    const ok = await quietly(() =>
      twzrdOnPaymentRequested({ toolName: "t", paymentRequired: m.challenge } as never, resolveConfig({ fetch: m.fetch, ...quiet })),
    );
    assert.equal(ok, false, label);
  }
  const m = market([offer(60)]);
  const ok = await quietly(() =>
    twzrdOnPaymentRequested({ toolName: "t", paymentRequired: m.challenge } as never, resolveConfig({ fetch: m.fetch, ...quiet })),
  );
  assert.equal(ok, true);
});

test("safeFetch: a one-year entry listed after a 60 s decoy refuses before the payer runs", async () => {
  for (const [label, decoy] of DECOYS) {
    const m = market([decoy, YEAR_OFFER]);
    let payerCalls = 0;
    const r = await safeFetch({
      url: RESOURCE,
      fetch: m.fetch,
      deliveryCapture: false,
      ...quiet,
      runPayer: async () => {
        payerCalls += 1;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(r.phase, "blocked", label);
    assert.match(String(r.error), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), label);
    assert.equal(payerCalls, 0, label);
  }
});
