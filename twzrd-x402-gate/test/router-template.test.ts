/**
 * #478 v2: routerPrivacy is a mode — "template" | "origin" | "off".
 *
 * "template" (the routerProfile default) sends origin + the seller-declared
 * route template matching the resource URL, so path-class evidence
 * survives: /read scores allow and /write scores block, exactly as with
 * the full URL. An ID-bearing URL scores through its declared template.
 * No template match falls back to the origin alone (the "origin" mode
 * behavior). Boolean true (the original 0.32.0 spelling) reads as
 * "origin"; "off" sends the full URL.
 *
 * The Intel stub below answers by subject, mirroring the reconstructed
 * scoring replay (manual-checks/2026-12-20-478-v2-templated-replay):
 * a /read subject allows at 80, a /write subject blocks at 32, and an
 * origin-only subject is an unknown-subject warn with a null score.
 *
 * Run: npx tsx --test test/router-template.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveConfig } from "../src/config.js";
import { matchRouteTemplate, twzrdPreflight } from "../src/policy.js";
import { routerProfile } from "../src/router-profile.js";

const SELLER = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
const ORIGIN = "https://seller.example";

type Card = Record<string, unknown>;
type Call = { url: string; body: Record<string, unknown> };

const ALLOW: Card = { decision: "allow", trust_score: 80, can_spend: true };
const BLOCK: Card = { decision: "block", trust_score: 32, can_spend: false };
const UNKNOWN: Card = {
  decision: "warn",
  trust_score: null,
  null_reason: "unknown_subject",
  can_spend: false,
  recommended_cap_usdc: 0.03,
};

function intelBySubject() {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.ok(url.includes("/v1/intel/preflight"), `unexpected intel url ${url}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body });
    const subject = String(body.resource_url ?? "");
    // Exact-key semantics, like the real catalog lookup: only the declared
    // subjects score. A concrete ID-bearing URL is not a key and misses.
    const card =
      subject === `${ORIGIN}/read` || subject === `${ORIGIN}/users/:id/read`
        ? ALLOW
        : subject === `${ORIGIN}/write`
          ? BLOCK
          : UNKNOWN;
    return new Response(JSON.stringify({ readiness_card: card }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

const TEMPLATES: Record<string, string[]> = {
  [ORIGIN]: [`${ORIGIN}/read`, `${ORIGIN}/write`, `${ORIGIN}/users/:id/read`],
};

const preflight = (resourceUrl: string, config: Parameters<typeof resolveConfig>[0]) =>
  twzrdPreflight(
    { resource_url: resourceUrl, resource_name: resourceUrl, seller_wallet: SELLER, price_usdc: 0.03 },
    resolveConfig(config),
  );

test("routerPrivacy resolves to a mode: true is origin, false is off, junk throws", () => {
  assert.equal(resolveConfig({ routerPrivacy: true }).routerPrivacy, "origin");
  assert.equal(resolveConfig({ routerPrivacy: false }).routerPrivacy, "off");
  assert.equal(resolveConfig({ routerPrivacy: "template" }).routerPrivacy, "template");
  assert.equal(resolveConfig({ routerPrivacy: "origin" }).routerPrivacy, "origin");
  assert.equal(resolveConfig({ routerPrivacy: "off" }).routerPrivacy, "off");
  assert.equal(resolveConfig({}).routerPrivacy, undefined);
  assert.throws(
    () => resolveConfig({ routerPrivacy: "everything" as never }),
    /routerPrivacy must be/,
  );
  assert.equal(
    resolveConfig({ ...routerProfile({ failOpen: false }) }).routerPrivacy,
    "template",
    "routerProfile defaults to template mode",
  );
});

test("template mode: /read allow and /write block survive templating", async () => {
  const stub = intelBySubject();
  const cfg = { routerPrivacy: "template" as const, routeTemplates: TEMPLATES, fetch: stub };

  const read = await preflight(`${ORIGIN}/read`, cfg);
  assert.equal(read.decision, "allow");
  assert.equal(read.trust_score, 80);
  assert.equal(stub.calls[0].body.resource_url, `${ORIGIN}/read`);
  assert.equal(stub.calls[0].body.resource_name, `${ORIGIN}/read`);

  const write = await preflight(`${ORIGIN}/write`, cfg);
  assert.equal(write.decision, "block");
  assert.equal(write.trust_score, 32);
  assert.equal(stub.calls[1].body.resource_url, `${ORIGIN}/write`);
});

test("template mode: an ID-bearing URL scores through its declared template", async () => {
  const stub = intelBySubject();
  const card = await preflight(`${ORIGIN}/users/12345/read?token=<redacted>`, {
    routerPrivacy: "template",
    routeTemplates: TEMPLATES,
    fetch: stub,
  });
  assert.equal(card.decision, "allow");
  assert.equal(stub.calls[0].body.resource_url, `${ORIGIN}/users/:id/read`);
  assert.equal(JSON.stringify(stub.calls).includes("12345"), false, "the concrete ID never leaves the gate");
  assert.equal(JSON.stringify(stub.calls).includes("secret"), false, "the query never leaves the gate");
});

test("template mode: no matching template falls back to the origin alone", async () => {
  const stub = intelBySubject();
  const card = await preflight(`${ORIGIN}/unknown/path`, {
    routerPrivacy: "template",
    routeTemplates: TEMPLATES,
    fetch: stub,
  });
  assert.equal(card.decision, "warn");
  assert.equal(card.trust_score, null);
  assert.equal(stub.calls[0].body.resource_url, ORIGIN);
  assert.equal(stub.calls[0].body.resource_name, ORIGIN);

  const bare = intelBySubject();
  const noTemplates = await preflight(`${ORIGIN}/read`, {
    routerPrivacy: "template",
    fetch: bare,
  });
  assert.equal(noTemplates.decision, "warn", "template mode with no declared templates is origin behavior");
  assert.equal(bare.calls[0].body.resource_url, ORIGIN);
});

test("routerProfile defaults to template mode end to end", async () => {
  const stub = intelBySubject();
  const card = await preflight(`${ORIGIN}/write`, {
    ...routerProfile({ failOpen: false }),
    routeTemplates: TEMPLATES,
    fetch: stub,
  });
  assert.equal(card.decision, "block");
  assert.equal(stub.calls[0].body.resource_url, `${ORIGIN}/write`);
});

test("origin mode ignores templates; boolean true is origin; off sends the full URL", async () => {
  const originStub = intelBySubject();
  const originCard = await preflight(`${ORIGIN}/read`, {
    routerPrivacy: "origin",
    routeTemplates: TEMPLATES,
    fetch: originStub,
  });
  assert.equal(originCard.decision, "warn");
  assert.equal(originStub.calls[0].body.resource_url, ORIGIN);

  const boolStub = intelBySubject();
  await preflight(`${ORIGIN}/read`, { routerPrivacy: true, routeTemplates: TEMPLATES, fetch: boolStub });
  assert.equal(boolStub.calls[0].body.resource_url, ORIGIN, "boolean true keeps the #478 origin behavior");

  const offStub = intelBySubject();
  const offCard = await preflight(`${ORIGIN}/users/12345/read`, {
    routerPrivacy: "off",
    routeTemplates: TEMPLATES,
    fetch: offStub,
  });
  assert.equal(offStub.calls[0].body.resource_url, `${ORIGIN}/users/12345/read`, "off sends the URL untouched");
  assert.equal(offCard.decision, "warn", "the concrete ID URL is not a catalog key even in off mode");
});

test("matchRouteTemplate: deterministic winner, strict segment rules", () => {
  const at = (url: string, templates: string[]) => matchRouteTemplate(url, templates);
  // A literal beats a placeholder at the same position.
  assert.equal(at(`${ORIGIN}/a/b`, [`${ORIGIN}/a/:x`, `${ORIGIN}/a/b`]), `${ORIGIN}/a/b`);
  // Equal shapes resolve lexicographically, independent of declaration order.
  assert.equal(at(`${ORIGIN}/u/1`, [`${ORIGIN}/u/:name`, `${ORIGIN}/u/:id`]), `${ORIGIN}/u/:id`);
  assert.equal(at(`${ORIGIN}/u/1`, [`${ORIGIN}/u/:id`, `${ORIGIN}/u/:name`]), `${ORIGIN}/u/:id`);
  // The {name} and [name] spellings are placeholders too.
  assert.equal(at(`${ORIGIN}/u/1`, [`${ORIGIN}/u/{id}`]), `${ORIGIN}/u/{id}`);
  assert.equal(at(`${ORIGIN}/u/1`, [`${ORIGIN}/u/[id]`]), `${ORIGIN}/u/[id]`);
  // Segment count, origin, and literals must all agree.
  assert.equal(at(`${ORIGIN}/u/1/extra`, [`${ORIGIN}/u/:id`]), undefined);
  assert.equal(at(`${ORIGIN}/u/1`, [`https://other.example/u/:id`]), undefined);
  assert.equal(at(`${ORIGIN}/u/1`, [`${ORIGIN}/v/:id`]), undefined);
  // A malformed declared template is skipped, never matched or thrown on.
  assert.equal(at(`${ORIGIN}/u/1`, ["::not a url::", `${ORIGIN}/u/:id`]), `${ORIGIN}/u/:id`);
  // Query and fragment on the concrete URL do not affect matching.
  assert.equal(at(`${ORIGIN}/read?x=1#y`, [`${ORIGIN}/read`]), `${ORIGIN}/read`);
});
