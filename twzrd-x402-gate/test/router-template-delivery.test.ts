/**
 * The delivery observation is a second channel that carries the resource to
 * Intel after a payment settles. Where routerPrivacy is set it must name the
 * same subject the preflight does, never the concrete URL. Unset or "off", it
 * keeps posting the URL, as in 0.32.0.
 *
 * Run: npx tsx --test test/router-template-delivery.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveConfig } from "../src/config.js";
import { captureDeliveryObservation, DELIVERY_OBSERVATION_PATH } from "../src/delivery-capture.js";
import { createTwzrdPayingFetch } from "../src/paying-fetch.js";
import { safeFetch } from "../src/safe-fetch.js";

const ORIGIN = "https://seller.example";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const PLATFORM = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
const CLEAN = "GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs";
const TEMPLATES = { [ORIGIN]: [`${ORIGIN}/users/:id/read`, `${ORIGIN}/write`] };
const CHALLENGE = { accepts: [{ network: SOL, payTo: PLATFORM, amount: "50000" }] };

type Mode = "unset" | "template" | "origin" | "off";
const MODES: Mode[] = ["unset", "template", "origin", "off"];
const CASES = [
  { name: "idPath", url: `${ORIGIN}/users/12345/read?token=synthetic#frag`, template: `${ORIGIN}/users/:id/read` },
  { name: "write", url: `${ORIGIN}/write`, template: `${ORIGIN}/write` },
  { name: "noMatch", url: `${ORIGIN}/other/path?q=synthetic`, template: undefined },
];
const expected = (mode: Mode, c: (typeof CASES)[number]) =>
  mode === "unset" || mode === "off" ? c.url : mode === "origin" ? ORIGIN : (c.template ?? ORIGIN);
const routerOptions = (mode: Mode) =>
  mode === "unset" ? {} : { routerPrivacy: mode, routeTemplates: TEMPLATES };
const LEAKS = ["synthetic", "12345", "frag", "other/path"];

function collector() {
  const posts: Array<{ resource?: string; body: string }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    if (u.includes(DELIVERY_OBSERVATION_PATH)) {
      const body = String(init?.body);
      posts.push({ resource: (JSON.parse(body) as { resource?: string }).resource, body });
      return Response.json({ ok: true });
    }
    if (u.includes("/preflight")) {
      return Response.json({
        readiness_card: { decision: "allow", can_spend: true, trust_score: 80, seller_wallet: PLATFORM },
      });
    }
    if (u.includes("/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    return new Response(JSON.stringify(CHALLENGE), { status: 402, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, posts };
}

const check = (label: string, mode: Mode, c: (typeof CASES)[number], got: { resource?: string; body: string }, out: string[]) => {
  const want = expected(mode, c);
  if (got.resource !== want) out.push(`${label} ${mode} ${c.name}: posted ${JSON.stringify(got.resource)}, want ${want}`);
  if (mode === "template" || mode === "origin") {
    for (const leak of LEAKS) if (got.body.includes(leak)) out.push(`${label} ${mode} ${c.name}: body carries ${leak}`);
  }
};

test("captureDeliveryObservation names the router subject, never the URL", async () => {
  const out: string[] = [];
  for (const mode of MODES) {
    for (const c of CASES) {
      const { fn, posts } = collector();
      const cfg = resolveConfig({ intelBase: "https://intel.test", fetch: fn, ...routerOptions(mode) });
      const r = await captureDeliveryObservation(
        { merchantWallet: PLATFORM, httpStatus: 200, resourceBody: { ok: true }, challengeBody: CHALLENGE, resource: c.url, network: SOL },
        cfg,
      );
      assert.equal(r.posted, true);
      assert.equal(posts.length, 1);
      check("capture", mode, c, posts[0], out);
      assert.equal(r.observation.resource, expected(mode, c), "the returned observation is what was posted");
    }
  }
  assert.deepEqual(out, []);
});

test("a resource that is not an HTTP(S) URL is left out under a router mode, not sent raw", async () => {
  for (const mode of ["template", "origin"] as const) {
    const { fn, posts } = collector();
    const cfg = resolveConfig({ intelBase: "https://intel.test", fetch: fn, routerPrivacy: mode, routeTemplates: TEMPLATES });
    await captureDeliveryObservation(
      { merchantWallet: PLATFORM, httpStatus: 200, resourceBody: {}, challengeBody: CHALLENGE, resource: "secret-label?token=synthetic" },
      cfg,
    );
    assert.equal(posts.length, 1);
    assert.equal(posts[0].resource, undefined);
    assert.ok(!posts[0].body.includes("synthetic"));
  }
});

test("safeFetch posts the router subject on the paid path", async () => {
  const out: string[] = [];
  for (const mode of MODES) {
    for (const c of CASES) {
      const { fn, posts } = collector();
      const r = await safeFetch({
        url: c.url,
        intelBase: "https://intel.test",
        refuseWashFlagged: false,
        fetch: fn,
        runPayer: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }),
        ...routerOptions(mode),
      } as never);
      assert.equal(r.phase, "paid", `${mode} ${c.name} did not reach the paid phase`);
      assert.equal(posts.length, 1);
      check("safeFetch", mode, c, posts[0], out);
    }
  }
  assert.deepEqual(out, []);
});

test("createTwzrdPayingFetch posts the router subject after a paid 200", async () => {
  const out: string[] = [];
  for (const mode of MODES) {
    for (const c of CASES) {
      const { fn, posts } = collector();
      const wrapPay = (g: typeof fetch): typeof fetch => async (input, init) => {
        const r = await g(input, init);
        return r.status === 402 ? new Response("paid", { status: 200 }) : r;
      };
      const rawFetch = (async () =>
        Response.json({ accepts: [{ payTo: CLEAN, amount: "10000", network: "solana" }] }, { status: 402 })) as unknown as typeof fetch;
      const paid = await createTwzrdPayingFetch({ fetch: fn, rawFetch, wrapPay, ...routerOptions(mode) } as never)(c.url);
      assert.equal(paid.status, 200);
      assert.equal(posts.length, 1, `${mode} ${c.name} posted ${posts.length} observations`);
      check("payingFetch", mode, c, posts[0], out);
    }
  }
  assert.deepEqual(out, []);
});

test("createTwzrdPayingFetch refuses an invalid router option when it is built", () => {
  assert.throws(
    () =>
      createTwzrdPayingFetch({
        routerPrivacy: "template",
        routeTemplates: { [ORIGIN]: [`${ORIGIN}/write?x=1`] },
      } as never),
    TypeError,
  );
  assert.throws(() => createTwzrdPayingFetch({ routerPrivacy: "junk" } as never), TypeError);
});
