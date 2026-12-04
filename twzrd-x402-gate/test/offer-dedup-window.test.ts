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
 * And: a Gateway-named offer that signs Permit2 (assetTransferMethod
 * "permit2", or the upto scheme), or that spells exact another way ("Exact"),
 * is capped on every seat, while an exact EIP-3009 batch keeps Gateway's
 * 8-day rule; and an extra that is not plain data (a toJSON method, a
 * getter, a class instance) never merges with
 * another entry. (A Proxy can still answer differently from what the cap
 * reads; an offer parsed from JSON cannot be one.)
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
import { GATEWAY_MAX_TIMEOUT_SECONDS, MAX_VALIDITY_WINDOW_REFUSED } from "../src/payto.js";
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

/** A Gateway batching offer at its 8-day limit, exempt from the cap only as an exact EIP-3009 batch. */
const GATEWAY_EXTRA = {
  name: "GatewayWalletBatched",
  version: "1",
  verifyingContract: "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE",
};
const EIGHT_DAYS = GATEWAY_MAX_TIMEOUT_SECONDS;
const gatewayOffer = (extra: Offer = {}, top: Offer = {}): Offer =>
  offer(EIGHT_DAYS, { extra: { ...GATEWAY_EXTRA, ...extra }, ...top });
/**
 * 8-day Gateway-named entries that are not an exact EIP-3009 batch, each with
 * the scheme a client registers to sign it: Permit2 and upto (the stock EVM
 * client signs a deadline of now + maxTimeoutSeconds), and exact spelled
 * another way (@x402/core matches the scheme as written, so a client that
 * registers that spelling signs it).
 */
const GATEWAY_CAPPED: ReadonlyArray<[string, Offer, readonly string[]]> = [
  ['Gateway-named, assetTransferMethod "permit2"', gatewayOffer({ assetTransferMethod: "permit2" }), ["exact"]],
  ["Gateway-named, scheme upto", gatewayOffer({}, { scheme: "upto" }), ["upto"]],
  ['Gateway-named, scheme "Exact"', gatewayOffer({}, { scheme: "Exact" }), ["Exact"]],
  ['Gateway-named, scheme " exact "', gatewayOffer({}, { scheme: " exact " }), [" exact "]],
];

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

test("distinctOffers: an extra that is not plain data (toJSON, a getter, a class instance) never matches", () => {
  const a = offer(60);
  const getter: Offer = { ...USDC_EXTRA };
  Object.defineProperty(getter, "assetTransferMethod", { get: () => "permit2", enumerable: true });
  class Extra {
    name = "USD Coin";
    version = "2";
  }
  const opaque: ReadonlyArray<[string, Offer]> = [
    ["toJSON", offer(60, { extra: { ...USDC_EXTRA, assetTransferMethod: "permit2", toJSON: () => ({ ...USDC_EXTRA }) } })],
    ["getter", offer(60, { extra: getter })],
    ["class instance", offer(60, { extra: new Extra() })],
  ];
  for (const [label, other] of opaque) {
    assert.equal(distinctOffers([a, other]).length, 2, label);
    assert.equal(distinctOffers([other, other]).length, 2, `${label}: not even itself`);
    assert.equal(sameOffer(other, other), false, label);
  }
});

test("distinctOffers: a non-enumerable extra field counts; plain data without a prototype still matches", () => {
  const a = offer(60);
  const hidden: Offer = { ...USDC_EXTRA };
  Object.defineProperty(hidden, "assetTransferMethod", { value: "permit2", enumerable: false });
  assert.equal(distinctOffers([a, offer(60, { extra: hidden })]).length, 2);
  const bare = Object.assign(Object.create(null) as Offer, USDC_EXTRA);
  assert.equal(distinctOffers([a, offer(60, { extra: bare }), JSON.parse(JSON.stringify(a)) as Offer]).length, 1);
});

test("distinctOffers: an extra whose Proxy traps throw, or that is too large to read, matches nothing and does not throw", () => {
  const trap = () => {
    throw new Error("trap");
  };
  const throwing: ReadonlyArray<[string, Offer]> = [
    ["getPrototypeOf trap", offer(60, { extra: new Proxy({ ...USDC_EXTRA }, { getPrototypeOf: trap }) })],
    ["ownKeys trap", offer(60, { extra: new Proxy({ ...USDC_EXTRA }, { ownKeys: trap }) })],
  ];
  for (const [label, o] of throwing) {
    assert.equal(distinctOffers([o, o]).length, 2, label);
    assert.equal(sameOffer(o, o), false, label);
  }
  // A programmatic extra that shares one subtree at every level: about a
  // million values to read, which the key gives up on instead of expanding.
  let shared: unknown = 1;
  for (let i = 0; i < 5; i += 1) shared = Array.from({ length: 16 }, () => shared);
  const huge = offer(60, { extra: { ...USDC_EXTRA, shared } });
  assert.equal(distinctOffers([huge, huge]).length, 2, "too large to read");
  // An ordinary large extra still keys as one offer.
  const wide = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ["k" + i, i]));
  const big = offer(60, { extra: { ...USDC_EXTRA, wide } });
  assert.equal(distinctOffers([big, structuredClone(big)]).length, 1, "a 1000-key extra");
  // One long string referenced many times: few values, but megabytes of key text.
  const longText = "x".repeat(200_000);
  const heavy = offer(60, { extra: { ...USDC_EXTRA, refs: Array.from({ length: 10 }, () => longText) } });
  assert.equal(distinctOffers([heavy, heavy]).length, 2, "two million characters of strings");
  const longKey = offer(60, { extra: { ...USDC_EXTRA, [longText.repeat(6)]: 1 } });
  assert.equal(distinctOffers([longKey, longKey]).length, 2, "a 1.2-million-character property name");
  const oneLong = offer(60, { extra: { ...USDC_EXTRA, note: longText } });
  assert.equal(distinctOffers([oneLong, structuredClone(oneLong)]).length, 1, "a 200,000-character string");
});

test("distinctOffers: an array with a hole or a named property is not plain data", () => {
  const list = (l: unknown[]) => offer(60, { extra: { ...USDC_EXTRA, list: l } });
  const dense = list([1, undefined, 3]);
  const holed = list([1, , 3]);
  const named = list(Object.assign([1, 2, 3], { assetTransferMethod: "permit2" }));
  assert.equal(distinctOffers([dense, structuredClone(dense)]).length, 1, "a dense array keys as one offer");
  assert.equal(sameOffer(holed, dense), false, "a hole does not key like undefined");
  assert.equal(sameOffer(holed, holed), false, "an array with a hole matches nothing");
  assert.equal(sameOffer(named, list([1, 2, 3])), false, "a named property on an array counts");
  assert.equal(sameOffer(named, named), false, "an array with a named property matches nothing");
  // One hole and one named property leave the count of own names unchanged.
  const both = list(Object.assign([1, , 3], { x: "permit2" }));
  assert.equal(sameOffer(both, dense), false, "a hole and a named property together");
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

// ── Gateway's 8-day rule holds only for an exact EIP-3009 batch ──────────

test("premise: with no gate, a client signs each 8-day Gateway-named entry that is not an exact EIP-3009 batch", async () => {
  for (const [label, o, schemes] of GATEWAY_CAPPED) {
    const m = market([o], schemes);
    const r = await wrapFetchWithPayment(m.fetch, m.client)(RESOURCE);
    assert.equal(r.status, 200, label);
    assert.deepEqual(m.signed, [EIGHT_DAYS], label);
  }
});

for (const [seat, pay] of SEATS) {
  test(`${seat}: an 8-day Gateway-named entry that is not an exact EIP-3009 batch refuses; nothing is signed`, async () => {
    for (const [label, o, schemes] of GATEWAY_CAPPED) {
      const m = market([o], schemes);
      await quietly(() => assert.rejects(pay(m), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), label));
      assert.deepEqual(m.signed, [], `${label}: signed windows`);
      assert.equal(m.state.paid, 0, `${label}: paid retries`);
    }
  });

  test(`${seat}: control, an exact EIP-3009 Gateway batch keeps Gateway's 8-day rule`, async () => {
    const m = market([gatewayOffer()]);
    const r = await quietly(() => pay(m));
    assert.equal(r.status, 200);
    assert.deepEqual(m.signed, [EIGHT_DAYS]);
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

test("MCP hook: a Permit2 Gateway entry whose extra.toJSON copies an exempt entry's extra is still checked", async () => {
  const exempt = gatewayOffer();
  const mimic = gatewayOffer({ assetTransferMethod: "permit2", toJSON: () => exempt.extra });
  const hook = (m: Market) =>
    quietly(() =>
      twzrdOnPaymentRequested({ toolName: "t", paymentRequired: m.challenge } as never, resolveConfig({ fetch: m.fetch, ...quiet })),
    );
  assert.equal(await hook(market([exempt, mimic])), false);
  assert.equal(await hook(market([exempt])), true, "control: the exempt batch alone");
});

test("MCP hook: an 8-day Gateway-named entry that is not an exact EIP-3009 batch is refused", async () => {
  for (const [label, o] of GATEWAY_CAPPED) {
    const m = market([o]);
    const ok = await quietly(() =>
      twzrdOnPaymentRequested({ toolName: "t", paymentRequired: m.challenge } as never, resolveConfig({ fetch: m.fetch, ...quiet })),
    );
    assert.equal(ok, false, label);
  }
});

test("safeFetch: an 8-day Gateway-named entry that is not an exact EIP-3009 batch refuses before the payer runs", async () => {
  const run = async (o: Offer) => {
    const m = market([o]);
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
    return { r, payerCalls };
  };
  for (const [label, o] of GATEWAY_CAPPED) {
    const { r, payerCalls } = await run(o);
    assert.equal(r.phase, "blocked", label);
    assert.match(String(r.error), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), label);
    assert.equal(payerCalls, 0, label);
  }
  const control = await run(gatewayOffer());
  assert.notEqual(control.r.phase, "blocked", "control: an exact EIP-3009 batch is not blocked");
  assert.equal(control.payerCalls, 1, "control: the payer runs once");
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
