/**
 * 0.32.0 regressions:
 * 1. Package defaults and routerProfile send no x-twzrd-caller / x-twzrd-client
 *    / integration / run-id on preflight. Opt in with identifyingHeaders: true
 *    or attribution. Preflight body never includes buyer_wallet.
 * 2. HTTP 401 on /merchant_card/ is an auth/lookup failure, refused under
 *    failOpen: false, never an "unseen" allow. HTTP 404 stays unseen but an
 *    over-cap or uncapped amount still refuses.
 *
 * Run: npx tsx --test test/router-privacy-and-card-status.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveConfig } from "../src/config.js";
import { fetchMerchantCardResult } from "../src/merchant-card.js";
import { twzrdApprovePayment, twzrdPreflight } from "../src/policy.js";
import { routerProfile } from "../src/router-profile.js";
import { CLIENT_VERSION } from "../src/version.js";
import { createTwzrdBeforePaymentHook, createTwzrdPayKitBeforePaymentHook } from "../src/x402-client-hook.js";

const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SELLER = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";

type Card = Record<string, unknown>;
type Call = { url: string; headers: Record<string, string>; body: unknown };

const ALLOW: Card = { decision: "allow", trust_score: 80, can_spend: true };
const UNEVALUATED: Card = {
  decision: "warn",
  trust_score: 45,
  score: null,
  null_reason: "unknown_subject",
  can_spend: true,
  recommended_cap_usdc: 0.1,
};
const CLEAN: Card = { wash_flagged: false, wash_confidence: "full" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function twzrdHeaderNames(headers: Record<string, string>): string[] {
  return Object.keys(headers)
    .filter((h) => h.toLowerCase().startsWith("x-twzrd-"))
    .sort();
}

/** Intel stub. `merchant` may be a JSON body (200) or an HTTP status for /merchant_card/. */
function intel(readiness: Card | "down", merchant: Card | number | "down" = CLEAN) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    calls.push({ url, headers, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (url.includes("/v1/intel/preflight")) {
      return readiness === "down" ? jsonResponse({ error: "down" }, 503) : jsonResponse({ readiness_card: readiness });
    }
    if (url.includes("/v1/intel/merchant_card/")) {
      if (merchant === "down") return jsonResponse({ error: "down" }, 503);
      if (typeof merchant === "number") {
        return new Response(merchant === 401 ? "unauthorized" : merchant === 404 ? "not found" : "nope", { status: merchant });
      }
      return jsonResponse(merchant);
    }
    throw new Error(`unexpected intel url ${url}`);
  }) as unknown as typeof fetch & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

const req = (amount: string) => ({
  payTo: SELLER,
  network: SOL,
  amount,
  asset: USDC,
  maxTimeoutSeconds: 60,
  resource: "https://merchant.example/paid",
});

const aborted = (r: { abort?: boolean; reason?: string } | void | undefined) => Boolean(r && r.abort === true);
const reasonOf = (r: { reason?: string } | void | undefined) => String(r?.reason ?? "");

test("routerProfile preflight sends no identifying headers and no buyer_wallet", async () => {
  const stub = intel(ALLOW, CLEAN);
  const r = await createTwzrdBeforePaymentHook({ ...routerProfile({ failOpen: false }), fetch: stub })(
    req("10000"),
    { requestUrl: "https://merchant.example/paid" } as never,
  );
  assert.equal(aborted(r), false, reasonOf(r));
  const preflight = stub.calls.find((c) => c.url.includes("/v1/intel/preflight"));
  assert.ok(preflight, "preflight was called");
  assert.equal(preflight.headers["x-twzrd-caller"], undefined, "routerProfile must not send x-twzrd-caller");
  assert.equal(preflight.headers["x-twzrd-client"], undefined, "routerProfile must not send x-twzrd-client");
  assert.equal(preflight.headers["x-twzrd-integration"], undefined);
  assert.equal(preflight.headers["x-twzrd-run-id"], undefined);
  assert.deepEqual(
    twzrdHeaderNames(preflight.headers),
    [],
    "routerProfile preflight carries no x-twzrd-* headers by default",
  );
  const body = preflight.body as Record<string, unknown>;
  assert.equal("buyer_wallet" in body, false, "preflight body must not include buyer_wallet");
  assert.equal(body.buyer_wallet, undefined);
  assert.equal(body.seller_wallet, SELLER);
  assert.equal(body.resource_url, "https://merchant.example");
  assert.equal(body.price_usdc, 0.01);
  assert.equal(body.chain, SOL);
  assert.equal(body.agent_intent, "x402_onBeforePaymentCreation");
  assert.equal(typeof body.resource_name, "string");
  assert.deepEqual(
    Object.keys(body).sort(),
    ["agent_intent", "chain", "price_usdc", "resource_name", "resource_url", "seller_wallet"],
    "exact preflight body fields: seller, resource, price, chain, intent; never buyer_wallet",
  );
  const card = stub.calls.find((c) => c.url.includes("/v1/intel/merchant_card/"));
  assert.ok(card, "merchant card was called");
  assert.deepEqual(twzrdHeaderNames(card.headers), [], "merchant card call carries no TWZRD header");
});

test("package defaults send no identifying headers; opt-in is identifyingHeaders or attribution", async () => {
  const omitted = intel(ALLOW, CLEAN);
  await twzrdPreflight(
    { resource_name: "r", seller_wallet: SELLER, price_usdc: 0.01 },
    resolveConfig({ fetch: omitted }),
  );
  const h = omitted.calls[0].headers;
  assert.equal(h["x-twzrd-caller"], undefined);
  assert.equal(h["x-twzrd-client"], undefined);
  assert.equal(h["x-twzrd-integration"], undefined);
  assert.equal(h["x-twzrd-run-id"], undefined);

  const tagged = intel(ALLOW, CLEAN);
  await twzrdPreflight(
    { resource_name: "r", seller_wallet: SELLER },
    resolveConfig({
      fetch: tagged,
      attribution: { integration: "router-x", runId: "run-1" },
    }),
  );
  const t = tagged.calls[0].headers;
  assert.equal(t["x-twzrd-integration"], "router-x");
  assert.equal(t["x-twzrd-run-id"], "run-1");
  assert.equal(t["x-twzrd-caller"], `router-x@${CLIENT_VERSION}`);
  assert.equal(t["x-twzrd-client"], undefined, "attribution does not restore the constant client tag");

  const opted = intel(ALLOW, CLEAN);
  await twzrdPreflight(
    { resource_name: "r", seller_wallet: SELLER },
    resolveConfig({ fetch: opted, identifyingHeaders: true }),
  );
  assert.equal(opted.calls[0].headers["x-twzrd-client"], `twzrd-x402-gate/${CLIENT_VERSION}`);
  assert.equal(opted.calls[0].headers["x-twzrd-caller"], `twzrd-x402-gate/${CLIENT_VERSION}`);

  const saved = process.env.TWZRD_IDENTIFYING_HEADERS;
  process.env.TWZRD_IDENTIFYING_HEADERS = "true";
  try {
    const fromEnv = intel(ALLOW, CLEAN);
    await twzrdPreflight(
      { resource_name: "r", seller_wallet: SELLER },
      resolveConfig({ fetch: fromEnv }),
    );
    assert.equal(fromEnv.calls[0].headers["x-twzrd-client"], `twzrd-x402-gate/${CLIENT_VERSION}`);
    const profile = intel(ALLOW, CLEAN);
    await twzrdPreflight(
      { resource_name: "r", seller_wallet: SELLER },
      resolveConfig({ ...routerProfile({ failOpen: false }), fetch: profile }),
    );
    assert.equal(profile.calls[0].headers["x-twzrd-client"], undefined, "routerProfile pin ignores TWZRD_IDENTIFYING_HEADERS");
  } finally {
    if (saved === undefined) delete process.env.TWZRD_IDENTIFYING_HEADERS;
    else process.env.TWZRD_IDENTIFYING_HEADERS = saved;
  }
});

test("HTTP 401 on merchant_card is a lookup failure, never an unseen allow", async () => {
  const lookup = await fetchMerchantCardResult(SELLER, {
    intelBase: "https://intel.example",
    fetch: intel(ALLOW, 401),
  });
  assert.equal(lookup.reachable, false, "401 is not a reachable unseen card");
  assert.equal(lookup.card, null);
  if (!lookup.reachable) {
    assert.equal(lookup.lookupFailed, true, "401 is lookupFailed, not a generic outage");
    assert.match(lookup.error, /http_401/);
  }

  const profile = routerProfile({ failOpen: false });
  const hook = await createTwzrdBeforePaymentHook({ ...profile, fetch: intel(ALLOW, 401) })(req("10000"));
  assert.equal(aborted(hook), true, "routerProfile failOpen:false must refuse a card 401, not treat it as unseen");
  assert.match(reasonOf(hook), /twzrd_card_lookup_failed \(http_401\)/);
  assert.doesNotMatch(reasonOf(hook), /wash_unknown/, "401 must not be relabelled as missing wash coverage");

  const closed = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ ...profile, fetch: intel(ALLOW, 401) }),
  );
  assert.equal(closed.approved, false);
  assert.match(closed.reason, /twzrd_card_lookup_failed \(http_401\)/);

  const open = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ ...routerProfile({ failOpen: true }), fetch: intel(ALLOW, 401) }),
  );
  assert.equal(open.approved, false, "failOpen does not wave an auth/lookup failure through");
  assert.match(open.reason, /twzrd_card_lookup_failed \(http_401\)/);

  const byDefault = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ failOpen: false, fetch: intel(ALLOW, 401) }),
  );
  assert.equal(byDefault.approved, false);
  assert.match(byDefault.reason, /twzrd_card_lookup_failed \(http_401\)/);
  assert.doesNotMatch(byDefault.reason, /twzrd_wash_unknown/);
});

test("HTTP 403 on merchant_card is a lookup failure under failOpen:false", async () => {
  const r = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ ...routerProfile({ failOpen: false }), fetch: intel(ALLOW, 403) }),
  );
  assert.equal(r.approved, false);
  assert.match(r.reason, /twzrd_card_lookup_failed \(http_403\)/);
});

test("HTTP 404 on merchant_card stays unseen: over-cap and uncapped refuse, within cap can pay", async () => {
  const unseen = await fetchMerchantCardResult(SELLER, {
    intelBase: "https://intel.example",
    fetch: intel(ALLOW, 404),
  });
  assert.equal(unseen.reachable, true, "404 is intel answering: unseen, not an outage");
  assert.equal(unseen.card, null);

  const profile = routerProfile({ failOpen: false });

  const over = await createTwzrdBeforePaymentHook({ ...profile, fetch: intel(UNEVALUATED, 404) })(req("200000"));
  assert.equal(aborted(over), true, "card 404 does not skip the unevaluated over-cap refusal");
  assert.match(reasonOf(over), /twzrd_unevaluated_over_cap_0\.2_gt_0\.1/);

  const noCap = await createTwzrdBeforePaymentHook({
    ...profile,
    fetch: intel({ ...UNEVALUATED, recommended_cap_usdc: null }, 404),
  })(req("10000"));
  assert.equal(aborted(noCap), true, "card 404 with no recommended cap refuses");
  assert.match(reasonOf(noCap), /twzrd_unevaluated_no_cap_unknown_subject/);

  const uncappedAllow = await createTwzrdBeforePaymentHook({ ...profile, fetch: intel(ALLOW, 404) })(req("10000"));
  assert.equal(aborted(uncappedAllow), true, "evaluated allow + card 404 with no cap is uncapped and must refuse");
  assert.match(reasonOf(uncappedAllow), /twzrd_card_unseen_no_cap/);

  const within = await createTwzrdBeforePaymentHook({ ...profile, fetch: intel(UNEVALUATED, 404) })(req("10000"));
  assert.equal(aborted(within), false, `card 404 within the preflight cap still pays on the profile: ${reasonOf(within)}`);

  const defaults404 = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ failOpen: false, fetch: intel(ALLOW, 404) }),
  );
  assert.equal(defaults404.approved, false);
  assert.equal(defaults404.reason, "twzrd_wash_unknown", "defaults still refuse a 404 as missing wash coverage");
});

test("card 429, 5xx, timeout and bad JSON stay fail-closed; failOpen still opens those outages", async () => {
  const profileClosed = routerProfile({ failOpen: false });
  const profileOpen = routerProfile({ failOpen: true });
  const cases: Array<[string, Card | number | "down"]> = [
    ["429", 429],
    ["503", 503],
    ["down", "down"],
  ];
  for (const [name, merchant] of cases) {
    const closed = await twzrdApprovePayment(
      { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
      resolveConfig({ ...profileClosed, fetch: intel(ALLOW, merchant) }),
    );
    assert.equal(closed.approved, false, `${name}: refuse under failOpen:false`);
    assert.match(closed.reason, /^twzrd_card_unreachable_fail_closed/, `${name}: outage reason`);

    const open = await twzrdApprovePayment(
      { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
      resolveConfig({ ...profileOpen, fetch: intel(ALLOW, merchant) }),
    );
    assert.equal(open.approved, true, `${name}: failOpen:true still pays an outage: ${open.reason}`);
    assert.equal(open.cardUnreachable, true, `${name}: reports the wash check did not run`);
  }

  const badJson: typeof fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/v1/intel/preflight")) return jsonResponse({ readiness_card: ALLOW });
    return new Response("<html>captive portal</html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;
  const badClosed = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ ...profileClosed, fetch: badJson }),
  );
  assert.equal(badClosed.approved, false);
  assert.match(badClosed.reason, /twzrd_card_unreachable_fail_closed \(bad_json\)/);

  const hung: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("/v1/intel/preflight")) return jsonResponse({ readiness_card: ALLOW });
    await new Promise<void>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
    throw new Error("unreachable");
  }) as unknown as typeof fetch;
  const timedOut = await twzrdApprovePayment(
    { payTo: SELLER, chain: SOL, priceUsdc: 0.01, asset: USDC },
    resolveConfig({ ...profileClosed, intelTimeoutMs: 50, fetch: hung }),
  );
  assert.equal(timedOut.approved, false);
  assert.match(timedOut.reason, /^twzrd_card_unreachable_fail_closed/);
});

test("PayKit router ignores inherited attribution but accepts an explicit pair", async (t) => {
  const names = ["TWZRD_ATTRIBUTION_INTEGRATION", "TWZRD_ATTRIBUTION_RUN_ID", "TWZRD_IDENTIFYING_HEADERS"];
  for (const key of names) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  process.env.TWZRD_ATTRIBUTION_INTEGRATION = "ambient";
  process.env.TWZRD_ATTRIBUTION_RUN_ID = "ambient-run";
  process.env.TWZRD_IDENTIFYING_HEADERS = "1";
  for (const attribution of [undefined, { integration: "explicit", runId: "explicit-run" }]) {
    const stub = intel(ALLOW, CLEAN);
    const hook = createTwzrdPayKitBeforePaymentHook({
      ...routerProfile({ failOpen: false }), fetch: stub, ...(attribution ? { attribution } : {}),
    });
    assert.equal(aborted(await hook({ selectedRequirements: req("10000") })), false);
    assert.equal(stub.calls.length, 2);
    const [preflight, merchant] = stub.calls;
    assert.deepEqual(twzrdHeaderNames(merchant.headers), []);
    assert.deepEqual(twzrdHeaderNames(preflight.headers), attribution
      ? ["x-twzrd-caller", "x-twzrd-integration", "x-twzrd-run-id"] : []);
    if (attribution) {
      assert.equal(preflight.headers["x-twzrd-caller"], `explicit@${CLIENT_VERSION}`);
      assert.equal(preflight.headers["x-twzrd-run-id"], attribution.runId);
    }
    assert.equal(JSON.stringify(stub.calls).includes("ambient"), false);
  }
  assert.equal(resolveConfig().attribution?.integration, "ambient");
});

test("PayKit router minimizes both URL fields without mutating the signing context", async () => {
  for (const url of ["https://alice:secret@merchant.example/private/123?token=secret#fragment", "invalid-secret", "data:,secret"]) {
    for (const nested of [true, false]) {
      const stub = intel(ALLOW, CLEAN);
      const context = {
        selectedRequirements: { ...req("10000"), resource: nested ? undefined : url },
        paymentRequired: { resource: { url } },
      };
      const before = JSON.stringify(context);
      const hook = createTwzrdPayKitBeforePaymentHook({ ...routerProfile({ failOpen: false }), fetch: stub });
      assert.equal(aborted(await hook(context)), false);
      assert.equal(JSON.stringify(context), before);
      const body = stub.calls[0].body as Record<string, unknown>;
      // F2: a resource carried on the requirement itself is the scored
      // subject (minimized here); the envelope claim alone (nested) scores
      // no subject at all, so nothing of it reaches the wire either way.
      assert.equal(body.resource_url, !nested && url.startsWith("https:") ? "https://merchant.example" : undefined);
      assert.equal(body.resource_name, body.resource_url ?? "unknown_x402_resource");
      assert.equal("buyer_wallet" in body, false);
      assert.equal(JSON.stringify(stub.calls).includes("secret"), false);
    }
  }
});
