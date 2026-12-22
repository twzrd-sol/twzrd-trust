/**
 * One input, every seat: the router-privacy subject and the payment decision
 * must be the same through every entry point (#479 review, spec section 8).
 *
 * Each cell is (mode, route, price). Every seat gets the same offer and the
 * same synthetic Intel stub, and each result is compared with one oracle for
 * (a) the preflight subject it put on the wire, both resource_url and
 * resource_name, and (b) whether the payment is authorized, including the
 * at-cap fallback for an unknown subject (the stub's cap is 0.03: below and
 * at the cap pay, above refuses). The seats: the x402-solana hook, the same
 * hook through installTwzrdAutoGate, the PayKit hook, the MCP hook (v2 and
 * legacy context shapes), evaluate_x402_resource, withTwzrdGuard with the
 * cell on the first offer and on an alternate offer, and the intelligence
 * provider the MPP seat uses. All stubs: no wallet, no network, no payment.
 *
 * F2 (0.33.0): the 402 envelope's `resource` is the seller's claim and is
 * never a hook's scored subject. Three seats are fed ONLY an envelope claim
 * (the PayKit v2 seat, the install-runtime seat, the MCP v2-envelope seat):
 * they score no subject, and the unknown-subject at-cap fallback decides
 * (at or under the stub cap pays, above refuses) in every mode. Alternate
 * offers name the requested resource, as a well-formed 402 does; an
 * alternate that claims a different resource is covered by
 * test/router-f2-f3.test.ts.
 *
 * Run: npx tsx --test test/router-template-entry-points.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { installTwzrdAutoGate } from "../src/auto-gate.js";
import { resolveConfig } from "../src/config.js";
import { evaluate_x402_resource } from "../src/evaluate.js";
import { createLocalDecisionSigner } from "../src/decision-token.js";
import { createTwzrdCloudflareX402Approval } from "../src/cloudflare-x402.js";
import { createTwzrdGate } from "../src/gate.js";
import { createTwzrdIntelligenceProvider } from "../src/intelligence.js";
import { twzrdOnPaymentRequested } from "../src/mcp-hook.js";
import type { MppChallenge } from "../src/mpp-hook.js";
import { routerProfile } from "../src/router-profile.js";
import { safeFetch } from "../src/safe-fetch.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import { wrapFetchWithTwzrdGate } from "../src/wrap-fetch.js";
import {
  createTwzrdBeforePaymentHook,
  createTwzrdPayKitBeforePaymentHook,
  installTwzrdX402ClientHook,
} from "../src/x402-client-hook.js";

const ORIGIN = "https://seller.example";
const PAYTO = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
const OTHER_PAYTO = "GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs";
const NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CAP = 0.03;

const TEMPLATES = {
  [ORIGIN]: [`${ORIGIN}/read`, `${ORIGIN}/write`, `${ORIGIN}/users/:id/read`],
};

type Mode = "template" | "origin" | "off";
type Wire = { resource_url: unknown; resource_name: unknown; seller_wallet: unknown };

/** A declared template for a concrete route, or none: the oracle's own matcher. */
const ROUTES: Record<string, { url: string; template?: string }> = {
  read: { url: `${ORIGIN}/read`, template: `${ORIGIN}/read` },
  write: { url: `${ORIGIN}/write`, template: `${ORIGIN}/write` },
  idPath: {
    url: `${ORIGIN}/users/12345/read?token=synthetic`,
    template: `${ORIGIN}/users/:id/read`,
  },
  noMatch: { url: `${ORIGIN}/other/path` },
  // Empty segments are boundaries, not noise: neither is /write.
  doubleSlash: { url: `${ORIGIN}//write` },
  trailingSlash: { url: `${ORIGIN}/write/` },
};
const PRICES = [0.02, 0.03, 0.04];

function subjectOf(mode: Mode, route: { url: string; template?: string }): string {
  if (mode === "off") return route.url;
  if (mode === "origin") return ORIGIN;
  return route.template ?? ORIGIN;
}

function cardFor(subject: string): "allow" | "block" | "unknown" {
  if (subject === `${ORIGIN}/read` || subject === `${ORIGIN}/users/:id/read`) return "allow";
  if (subject === `${ORIGIN}/write`) return "block";
  return "unknown";
}

function oracle(mode: Mode, route: { url: string; template?: string }, price: number) {
  const subject = subjectOf(mode, route);
  const card = cardFor(subject);
  return { subject, approved: card === "allow" ? true : card === "block" ? false : price <= CAP };
}

function stub() {
  const wire: Wire[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/merchant_card/")) {
      return Response.json({ wash_flagged: false, wash_confidence: "full" });
    }
    assert.ok(url.includes("/v1/intel/preflight"), `unexpected intel url ${url}`);
    const b = JSON.parse(String(init?.body)) as Wire;
    wire.push({ resource_url: b.resource_url, resource_name: b.resource_name, seller_wallet: b.seller_wallet });
    const kind = cardFor(String(b.resource_url));
    const card =
      kind === "allow"
        ? { decision: "allow", trust_score: 80, can_spend: true }
        : kind === "block"
          ? { decision: "block", trust_score: 32, can_spend: false }
          : { decision: "warn", trust_score: null, null_reason: "unknown_subject", can_spend: false, recommended_cap_usdc: CAP };
    return Response.json({ readiness_card: card });
  }) as unknown as typeof fetch;
  return { fn, wire };
}

const offer = (payTo: string, price: number, resource?: string) => ({
  scheme: "exact",
  network: NETWORK,
  payTo,
  amount: String(Math.round(price * 1e6)),
  asset: USDC,
  maxTimeoutSeconds: 60,
  ...(resource !== undefined ? { resource } : {}),
});

type Cfg = Parameters<typeof resolveConfig>[0];
type Seat = (cfg: NonNullable<Cfg>, url: string, price: number) => Promise<boolean>;

const challenge = (accepts: unknown[]) => async () =>
  Response.json({ x402Version: 2, accepts }, { status: 402 });
const guarded = async (cfg: NonNullable<Cfg>, url: string, accepts: unknown[]) => {
  try {
    await withTwzrdGuard(challenge(accepts) as unknown as typeof fetch, cfg)(url);
    return true;
  } catch {
    return false;
  }
};

/** A merchant that answers its own origin with the 402 and sends everything else to the intel stub. */
const merchant = (inner: typeof fetch, accepts: unknown[]) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith(`${ORIGIN}/`)) return Response.json({ x402Version: 2, accepts }, { status: 402 });
    return inner(input, init);
  }) as typeof fetch;

const SEATS: Record<string, Seat> = {
  "x402-solana hook": async (cfg, url, price) =>
    !(await createTwzrdBeforePaymentHook(cfg)(
      offer(PAYTO, price, url),
      { requestUrl: url } as never,
    ))?.abort,
  "x402-solana via installTwzrdAutoGate": async (cfg, url, price) =>
    !(await (installTwzrdAutoGate("x402-solana", cfg) as (o: unknown, c?: unknown) => Promise<{ abort?: boolean } | void>)(
      offer(PAYTO, price, url),
      { requestUrl: url },
    ))?.abort,
  "PayKit hook (envelope claim only)": async (cfg, url, price) =>
    !(await createTwzrdPayKitBeforePaymentHook(cfg)({
      selectedRequirements: offer(PAYTO, price),
      paymentRequired: { resource: { url } },
    }))?.abort,
  "MCP hook (v2 offers only, no caller route)": async (cfg, url, price) =>
    twzrdOnPaymentRequested(
      { toolName: "t", arguments: {}, paymentRequired: { accepts: [offer(PAYTO, price, url)] } } as never,
      resolveConfig(cfg),
    ),
  "MCP hook (legacy context)": async (cfg, url, price) =>
    twzrdOnPaymentRequested(
      { accepts: [offer(PAYTO, price)], context: { resource: url } } as never,
      resolveConfig(cfg),
    ),
  "MCP hook (envelope claim only)": async (cfg, url, price) =>
    twzrdOnPaymentRequested(
      {
        toolName: "t",
        arguments: {},
        paymentRequired: { x402Version: 2, resource: { url }, accepts: [offer(PAYTO, price)] },
      } as never,
      resolveConfig(cfg),
    ),
  "createTwzrdGate": async (cfg, url, price) =>
    (
      await createTwzrdGate(cfg).approvePayment({
        resourceUrl: url,
        payTo: PAYTO,
        priceUsdc: price,
        chain: NETWORK,
        asset: USDC,
      } as never)
    ).approved,
  "wrapFetchWithTwzrdGate, first offer": async (cfg, url, price) => {
    try {
      await wrapFetchWithTwzrdGate(challenge([offer(PAYTO, price)]) as unknown as typeof fetch, resolveConfig(cfg))(url);
      return true;
    } catch {
      return false;
    }
  },
  "wrapFetchWithTwzrdGate, alternate offer": async (cfg, url, price) => {
    try {
      await wrapFetchWithTwzrdGate(
        challenge([offer(OTHER_PAYTO, 0.01, url), offer(PAYTO, price, url)]) as unknown as typeof fetch,
        resolveConfig(cfg),
      )(url);
      return true;
    } catch {
      return false;
    }
  },
  "safeFetch (dry run)": async (cfg, url, price) => {
    const r = await safeFetch({
      ...cfg,
      url,
      fetch: merchant(cfg.fetch as typeof fetch, [offer(PAYTO, price)]),
      runPayer: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      deliveryCapture: false,
      dryRun: true,
    } as never);
    return r.phase !== "blocked";
  },
  "installTwzrdX402ClientHook (runtime, envelope claim only)": async (cfg, url, price) => {
    let handler: ((context: unknown) => Promise<{ abort?: boolean } | void>) | undefined;
    installTwzrdX402ClientHook({ onBeforePaymentCreation: (h: never) => { handler = h; } } as never, cfg);
    return !(await handler!({ paymentRequired: { resource: { url } }, selectedRequirements: offer(PAYTO, price) }))?.abort;
  },
  "createTwzrdCloudflareX402Approval (v2 envelope)": async (cfg, url, price) =>
    createTwzrdCloudflareX402Approval(cfg)({ x402Version: 2, resource: { url }, accepts: [offer(PAYTO, price)] } as never),
  "createTwzrdCloudflareX402Approval (legacy envelope, resource string)": async (cfg, url, price) =>
    createTwzrdCloudflareX402Approval(cfg)({ x402Version: 1, resource: url, accepts: [offer(PAYTO, price)] } as never),
  "evaluate_x402_resource": async (cfg, url, price) =>
    (await evaluate_x402_resource(url, offer(PAYTO, price, url) as never, cfg)).approved,
  "withTwzrdGuard, cell on the first offer": (cfg, url, price) =>
    guarded(cfg, url, [offer(PAYTO, price, url)]),
  "withTwzrdGuard, cell on an alternate offer": (cfg, url, price) =>
    guarded(cfg, url, [offer(OTHER_PAYTO, 0.01, url), offer(PAYTO, price, url)]),
  "intelligence provider (MPP seat)": async (cfg, url, price) =>
    (
      await createTwzrdIntelligenceProvider(cfg)({
        protocol: "x402",
        network: NETWORK,
        asset: USDC,
        amount: price.toFixed(2),
        payTo: PAYTO,
        resource: { url },
      } as never)
    ).decision !== "block",
};

/** Alternate-offer seats: every offer is scored at the requested subject, so
 * the subject evidence is the whole wire, not only the PAYTO offer's entries
 * (a refusal on the alternate short-circuits before the PAYTO offer is read). */
const ALTERNATE_SEATS = new Set([
  "wrapFetchWithTwzrdGate, alternate offer",
  "withTwzrdGuard, cell on an alternate offer",
]);

/** Seats with no trusted buyer route -- only seller-claimed resources
 * (the envelope's, or the offers' own): no subject is scored (F2). */
const ENVELOPE_ONLY_SEATS = new Set([
  "PayKit hook (envelope claim only)",
  "MCP hook (v2 offers only, no caller route)",
  "MCP hook (envelope claim only)",
  "installTwzrdX402ClientHook (runtime, envelope claim only)",
]);

for (const mode of ["template", "origin", "off"] as const) {
  test(`every seat agrees on subject and authorization: routerPrivacy "${mode}"`, async () => {
    const mismatches: string[] = [];
    let cells = 0;
    // The MCP hook warns on every refusal; the matrix refuses on purpose.
    const warn = console.warn;
    console.warn = () => {};
    try {
    for (const [routeName, route] of Object.entries(ROUTES)) {
      for (const price of PRICES) {
        const baseWant = oracle(mode, route, price);
        for (const [seatName, seat] of Object.entries(SEATS)) {
          const { fn, wire } = stub();
          const cfg = { ...routerProfile({ failOpen: false }), routerPrivacy: mode, routeTemplates: TEMPLATES, fetch: fn };
          let approved: boolean | string;
          try {
            approved = await seat(cfg, route.url, price);
          } catch (error) {
            approved = `threw ${(error as Error).message}`;
          }
          cells += 1;
          const want = ENVELOPE_ONLY_SEATS.has(seatName)
            ? { subject: undefined as string | undefined, approved: price <= CAP }
            : baseWant;
          const mine = wire.filter((w) => w.seller_wallet === PAYTO);
          // "off" is the unchanged pre-#478 wire: resource_name stays whatever the seat sends
          // today (the MCP seat sends the tool name), so only the URL is the subject there.
          // "template" and "origin" replace both fields, and that is checked for every seat.
          const fields = (w: Wire) => (mode === "off" ? [w.resource_url] : [w.resource_url, w.resource_name]);
          const subjectWire = ALTERNATE_SEATS.has(seatName) ? wire : mine;
          const subjects = [...new Set(subjectWire.flatMap(fields))];
          const label = `${seatName} | ${routeName} @ ${price}`;
          if (approved !== want.approved) mismatches.push(`${label}: approved ${approved}, want ${want.approved}`);
          if (want.subject === undefined) {
            if (mine.some((w) => w.resource_url !== undefined)) {
              mismatches.push(`${label}: sent a resource_url, want no subject`);
            }
            // The MCP offers-only seat must still record its preflight:
            // an empty trace proves nothing, and the recorded name is
            // the unknown-subject marker (round-3 review note).
            if (seatName === "MCP hook (v2 offers only, no caller route)" || seatName === "MCP hook (envelope claim only)") {
              if (mine.length === 0) {
                mismatches.push(`${label}: no preflight recorded, want a recorded no-subject preflight`);
              }
              if (mine.some((w) => w.resource_name !== "unknown_x402_resource")) {
                mismatches.push(`${label}: resource_name ${JSON.stringify(mine.map((w) => w.resource_name))}, want unknown_x402_resource`);
              }
            }
          } else if (subjects.length !== 1 || subjects[0] !== want.subject) {
            mismatches.push(`${label}: sent ${JSON.stringify(subjects)}, want ${want.subject}`);
          }
        }
      }
    }
    } finally {
      console.warn = warn;
    }
    assert.equal(cells, Object.keys(ROUTES).length * PRICES.length * Object.keys(SEATS).length);
    assert.deepEqual(mismatches, []);
  });
}

test("the matrix is not vacuous: the oracle refuses a /write and pays an at-cap unknown subject", () => {
  assert.deepEqual(oracle("template", ROUTES.write, 0.02), { subject: `${ORIGIN}/write`, approved: false });
  assert.deepEqual(oracle("template", ROUTES.read, 0.04), { subject: `${ORIGIN}/read`, approved: true });
  assert.deepEqual(oracle("template", ROUTES.noMatch, CAP), { subject: ORIGIN, approved: true });
  assert.deepEqual(oracle("template", ROUTES.noMatch, 0.04), { subject: ORIGIN, approved: false });
  assert.deepEqual(oracle("template", ROUTES.doubleSlash, 0.04), { subject: ORIGIN, approved: false });
  assert.deepEqual(oracle("origin", ROUTES.write, 0.02), { subject: ORIGIN, approved: true });
});

test("an invalid router-privacy option fails when the seat is built, not on the first payment", () => {
  const BAD = [
    { routeTemplates: { [ORIGIN]: [`${ORIGIN}/write?x=1`] } },
    { routeTemplates: { [ORIGIN]: [`${ORIGIN}//write`] } },
    { routeTemplates: { "https://seller.example/": [`${ORIGIN}/write`] } },
    { routerPrivacy: "junk" },
  ];
  const BUILD: Record<string, (o: never) => unknown> = {
    "createTwzrdBeforePaymentHook": (o) => createTwzrdBeforePaymentHook(o),
    "createTwzrdPayKitBeforePaymentHook": (o) => createTwzrdPayKitBeforePaymentHook(o),
    "installTwzrdX402ClientHook": (o) => installTwzrdX402ClientHook({ onBeforePaymentCreation: () => {} } as never, o),
    "createTwzrdIntelligenceProvider": (o) => createTwzrdIntelligenceProvider(o),
    "createTwzrdGate": (o) => createTwzrdGate(o),
    "withTwzrdGuard": (o) => withTwzrdGuard(fetch, o),
  };
  for (const [seat, build] of Object.entries(BUILD)) {
    for (const bad of BAD) {
      assert.throws(() => build(bad as never), TypeError, `${seat} built with ${JSON.stringify(Object.keys(bad))}`);
    }
    assert.doesNotThrow(
      () => build({ routerPrivacy: "template", routeTemplates: TEMPLATES } as never),
      `${seat} must accept a valid declaration`,
    );
  }
});

test("the MPP handler takes router settings through intelligenceOptions and sends the same subject", async () => {
  const charge = (price: number): MppChallenge => ({
    id: "ch_1",
    realm: "seller.example",
    method: "solana",
    intent: "charge",
    request: { amount: String(Math.round(price * 1e6)), currency: USDC, decimals: 6, recipient: PAYTO },
  });
  const mismatches: string[] = [];
  let cells = 0;
  for (const mode of ["template", "origin", "off"] as const) {
    for (const name of ["read", "write", "idPath", "noMatch"] as const) {
      const route = ROUTES[name];
      const { fn, wire } = stub();
      const hook = installTwzrdAutoGate("mpp", {
        signer: createLocalDecisionSigner(),
        resourceUrl: route.url,
        intelligenceOptions: { ...routerProfile({ failOpen: false }), routerPrivacy: mode, routeTemplates: TEMPLATES, fetch: fn },
      } as never) as (c: MppChallenge, h: { createCredential: () => Promise<string> }) => Promise<string | undefined>;
      let refused = false;
      try {
        await hook(charge(0.02), { createCredential: async () => "cred" });
      } catch {
        refused = true;
      }
      cells += 1;
      const want = oracle(mode, route, 0.02);
      const fields = (w: Wire) => (mode === "off" ? [w.resource_url] : [w.resource_url, w.resource_name]);
      const subjects = [...new Set(wire.flatMap(fields))];
      const label = `${mode} ${name}`;
      if (subjects.length !== 1 || subjects[0] !== want.subject) mismatches.push(`${label}: sent ${JSON.stringify(subjects)}, want ${want.subject}`);
      if (refused === want.approved) mismatches.push(`${label}: refused ${refused}, want approved ${want.approved}`);
    }
  }
  assert.equal(cells, 12);
  assert.deepEqual(mismatches, []);
});
