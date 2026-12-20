/**
 * #478 v2: routerPrivacy is a mode — "template" | "origin" | "off".
 *
 * "template" (the routerProfile default) sends origin + the seller-declared
 * route template matching the resource URL, so path-class evidence
 * survives: /read scores allow and /write scores block, exactly as with
 * the full URL. An ID-bearing URL scores through its declared template.
 * No template match falls back to the origin alone (the "origin" mode
 * behavior). Boolean true reads as "origin" and false as "off"; "off"
 * sends the full URL.
 *
 * The Intel stub below answers by subject, mirroring the reconstructed
 * scoring replay (manual-checks/2026-12-20-478-v2-templated-replay):
 * a /read subject allows at 80, a /write subject blocks at 32, and an
 * origin-only subject is an unknown-subject warn with a null score.
 *
 * Run: npx tsx --test test/router-template.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

// ---- #479 review: declarations are validated, path boundaries are verbatim ----

const VALID_DECLARATIONS = [
  `${ORIGIN}/read`,
  `${ORIGIN}/users/:id/read`,
  `${ORIGIN}/users/{id}/read`,
  `${ORIGIN}/users/[id]/read`,
  `${ORIGIN}/a-b_c.d/~x/@y`,
];

// Each one would put something other than a route class on the wire.
const INVALID_DECLARATIONS: Array<[string, unknown]> = [
  ["query and fragment", `${ORIGIN}/write?test=synthetic#section`],
  ["query only", `${ORIGIN}/write?x=1`],
  ["fragment only", `${ORIGIN}/write#frag`],
  ["user information", "https://demo:fixture@seller.example/write"],
  ["user information naming the origin as the user", "https://seller.example@evil.example/write"],
  ["another origin", "https://other.example/write"],
  ["another scheme", "http://seller.example/write"],
  ["an uppercase scheme and host", "HTTPS://SELLER.EXAMPLE/write"],
  ["a default port", "https://seller.example:443/write"],
  ["an empty segment", `${ORIGIN}//write`],
  ["an empty segment inside", `${ORIGIN}/a//b`],
  ["a trailing slash", `${ORIGIN}/write/`],
  ["no path", ORIGIN],
  ["the root only", `${ORIGIN}/`],
  ["a backslash", `${ORIGIN}/a\\b`],
  ["a space", `${ORIGIN}/a b`],
  ["a leading space", `  ${ORIGIN}/a`],
  ["a trailing newline", `${ORIGIN}/a` + "\n"],
  ["a non-ASCII character", `${ORIGIN}/caf` + "\u00e9"],
  ["a dot segment", `${ORIGIN}/a/./b`],
  ["a parent segment", `${ORIGIN}/a/../b`],
  ["an encoded parent segment", `${ORIGIN}/%2e%2e/b`],
  ["an encoded slash", `${ORIGIN}/a%2Fb`],
  ["an encoded backslash", `${ORIGIN}/a%5cb`],
  ["a malformed escape", `${ORIGIN}/a%zz`],
  ["a catch-all placeholder", `${ORIGIN}/docs/[...slug]`],
  ["a number", 42],
  ["null", null],
  ["undefined", undefined],
];

test("routeTemplates: valid declarations are accepted and copied", () => {
  const input = { [ORIGIN]: [...VALID_DECLARATIONS, VALID_DECLARATIONS[0]] };
  const cfg = resolveConfig({ routerPrivacy: "template", routeTemplates: input });
  assert.deepEqual(cfg.routeTemplates, { [ORIGIN]: VALID_DECLARATIONS }, "duplicates collapse");
  assert.notEqual(cfg.routeTemplates?.[ORIGIN], input[ORIGIN], "the config holds a copy");
  assert.deepEqual(
    resolveConfig({ routeTemplates: { "http://localhost:8080": ["http://localhost:8080/v1/x"] } }).routeTemplates,
    { "http://localhost:8080": ["http://localhost:8080/v1/x"] },
  );
  assert.equal(resolveConfig({ routeTemplates: {} }).routeTemplates, undefined);
  assert.equal(resolveConfig({ routeTemplates: { [ORIGIN]: [] } }).routeTemplates, undefined);
});

test("routeTemplates: every invalid declaration throws at config resolution and is never echoed", () => {
  for (const [why, declaration] of INVALID_DECLARATIONS) {
    for (const routerPrivacy of ["template", "origin", "off", undefined] as const) {
      assert.throws(
        () => resolveConfig({ routerPrivacy, routeTemplates: { [ORIGIN]: [VALID_DECLARATIONS[0], declaration as string] } }),
        (error: Error) => {
          assert.ok(error instanceof TypeError, `${why}: TypeError`);
          assert.match(error.message, /routeTemplates\["https:\/\/seller\.example"\] declaration #2 /, why);
          assert.doesNotMatch(error.message, /fixture|synthetic|evil\.example|demo/, `${why}: the declaration leaked into the message`);
          return true;
        },
        why,
      );
    }
  }
});

test("routeTemplates: keys must be canonical http(s) origins and the value an object of arrays", () => {
  for (const key of [
    "https://seller.example/",
    "https://seller.example/path",
    "https://Seller.Example",
    "https://user:pw@seller.example",
    "ftp://seller.example",
    "seller.example",
    "",
  ]) {
    assert.throws(
      () => resolveConfig({ routeTemplates: { [key]: [`${key}/x`] } }),
      (error: Error) => /routeTemplates key #1 is not a canonical HTTP\(S\) origin/.test(error.message) && !error.message.includes("pw"),
      key,
    );
  }
  for (const bad of [[], "x", 7, null] as unknown[]) {
    assert.throws(() => resolveConfig({ routeTemplates: bad as never }), /routeTemplates must be an object/);
  }
  assert.throws(
    () => resolveConfig({ routeTemplates: { [ORIGIN]: "https://seller.example/read" as never } }),
    /must be an array of route template strings/,
  );
});

test("a declaration edited after construction cannot reach the wire", async () => {
  const input = { [ORIGIN]: [`${ORIGIN}/write`] };
  const cfg = resolveConfig({ routerPrivacy: "template", routeTemplates: input });
  input[ORIGIN][0] = "https://demo:fixture@seller.example/write?test=synthetic#section";
  input[ORIGIN].push(`${ORIGIN}/read?q=1`);
  const stub = intelBySubject();
  await twzrdPreflight(
    { resource_url: `${ORIGIN}/write`, resource_name: `${ORIGIN}/write`, seller_wallet: SELLER, price_usdc: 0.03 },
    { ...cfg, fetch: stub },
  );
  assert.equal(stub.calls[0].body.resource_url, `${ORIGIN}/write`);
  assert.equal(stub.calls[0].body.resource_name, `${ORIGIN}/write`);
});

test("a hand-built config cannot send an invalid declaration either: it is skipped, origin is sent", async () => {
  const stub = intelBySubject();
  const base = resolveConfig({ routerPrivacy: "template", fetch: stub });
  for (const [why, declaration] of INVALID_DECLARATIONS) {
    if (typeof declaration !== "string") continue;
    const before = stub.calls.length;
    await twzrdPreflight(
      { resource_url: `${ORIGIN}/write`, resource_name: `${ORIGIN}/write`, seller_wallet: SELLER, price_usdc: 0.03 },
      { ...base, routeTemplates: { [ORIGIN]: [declaration] } },
    );
    const body = stub.calls[before].body;
    assert.equal(body.resource_url, ORIGIN, `${why}: resource_url`);
    assert.equal(body.resource_name, ORIGIN, `${why}: resource_name`);
  }
  assert.doesNotMatch(JSON.stringify(stub.calls), /fixture|synthetic|evil\.example|%2e/i);
});

test("matchRouteTemplate keeps path boundaries verbatim: nothing collapses", () => {
  const at = (url: string, templates: string[]) => matchRouteTemplate(url, templates);
  assert.equal(at(`${ORIGIN}/write`, [`${ORIGIN}/write`]), `${ORIGIN}/write`);
  assert.equal(at(`${ORIGIN}/write?x=1#y`, [`${ORIGIN}/write`]), `${ORIGIN}/write`, "query and fragment are not path");
  // A repeated or trailing separator is a different route.
  assert.equal(at(`${ORIGIN}//write`, [`${ORIGIN}/write`]), undefined);
  assert.equal(at(`${ORIGIN}/write/`, [`${ORIGIN}/write`]), undefined);
  assert.equal(at(`${ORIGIN}///write`, [`${ORIGIN}/write`]), undefined);
  // A declaration with an empty segment is refused, so it matches nothing, //write included.
  assert.equal(at(`${ORIGIN}//write`, [`${ORIGIN}//write`]), undefined);
  assert.equal(at(`${ORIGIN}/write`, [`${ORIGIN}//write`]), undefined);
  // A placeholder faces exactly one non-empty segment.
  const user = [`${ORIGIN}/users/:id/read`];
  assert.equal(at(`${ORIGIN}/users/1/read`, user), `${ORIGIN}/users/:id/read`);
  assert.equal(at(`${ORIGIN}/users//read`, user), undefined);
  assert.equal(at(`${ORIGIN}/users/1/read/`, user), undefined);
  assert.equal(at(`${ORIGIN}/users/1/2/read`, user), undefined);
  // The root and the bare origin match no template.
  assert.equal(at(`${ORIGIN}/`, [`${ORIGIN}/read`]), undefined);
  assert.equal(at(ORIGIN, [`${ORIGIN}/read`]), undefined);
});

test("template mode sends the origin for a route that only differs by an empty segment", async () => {
  for (const url of [`${ORIGIN}//write`, `${ORIGIN}/write/`]) {
    const stub = intelBySubject();
    const card = await preflight(url, { routerPrivacy: "template", routeTemplates: TEMPLATES, fetch: stub });
    assert.equal(card.decision, "warn", `${url}: it does not inherit /write's block`);
    assert.equal(stub.calls[0].body.resource_url, ORIGIN);
    assert.equal(stub.calls[0].body.resource_name, ORIGIN);
  }
});

test("every forwarder that carries routerPrivacy also carries routeTemplates", () => {
  // A seat that lists config fields one by one drops any field it does not
  // name. #479 shipped with routerPrivacy forwarded and routeTemplates not.
  const forwards = /(routerPrivacy|routeTemplates):\s*(?:opts\??|config)\./g;
  const lacking: string[] = [];
  const dir = new URL("../src/", import.meta.url);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts")) continue;
    const counts = { routerPrivacy: 0, routeTemplates: 0 };
    for (const m of readFileSync(new URL(name, dir), "utf8").matchAll(forwards)) {
      counts[m[1] as keyof typeof counts] += 1;
    }
    if (counts.routerPrivacy !== counts.routeTemplates) {
      lacking.push(`${name}: routerPrivacy ${counts.routerPrivacy}, routeTemplates ${counts.routeTemplates}`);
    }
  }
  assert.deepEqual(lacking, []);
});

test("a hand-built config that holds a non-list for an origin sends the origin and never throws", async () => {
  // Not a supported way to build a config, but it must neither fail open on a
  // thrown TypeError nor send anything but the origin.
  const stub = intelBySubject();
  const base = resolveConfig({ routerPrivacy: "template", failOpen: true, fetch: stub });
  for (const bad of [{}, "x", 7, null, { length: 1, 0: `${ORIGIN}/write` }]) {
    const before = stub.calls.length;
    const card = await twzrdPreflight(
      { resource_url: `${ORIGIN}/write`, resource_name: `${ORIGIN}/write`, seller_wallet: SELLER, price_usdc: 0.03 },
      { ...base, routeTemplates: { [ORIGIN]: bad as never } },
    );
    assert.equal(card?.decision, "warn", "it was scored, not treated as an outage");
    assert.equal(stub.calls[before].body.resource_url, ORIGIN);
    assert.equal(stub.calls[before].body.resource_name, ORIGIN);
  }
});

test("a declaration is a placeholder by how it is written, not by what it decodes to", () => {
  const encoded = [`${ORIGIN}/%7Bx%7D`, `${ORIGIN}/%3Aid`];
  for (const template of encoded) {
    assert.equal(matchRouteTemplate(`${ORIGIN}/zzz`, [template]), undefined, `${template} is a literal, not a wildcard`);
    assert.equal(matchRouteTemplate(`${ORIGIN}/write`, [template]), undefined);
  }
  assert.equal(matchRouteTemplate(`${ORIGIN}/{x}`, [`${ORIGIN}/%7Bx%7D`]), `${ORIGIN}/%7Bx%7D`, "it matches the text it decodes to");
  assert.equal(matchRouteTemplate(`${ORIGIN}/:id`, [`${ORIGIN}/%3Aid`]), `${ORIGIN}/%3Aid`);
  // Written plainly, the same text is a placeholder.
  assert.equal(matchRouteTemplate(`${ORIGIN}/zzz`, [`${ORIGIN}/:id`]), `${ORIGIN}/:id`);
  assert.equal(matchRouteTemplate(`${ORIGIN}/zzz`, [`${ORIGIN}/{id}`]), `${ORIGIN}/{id}`);
  assert.equal(matchRouteTemplate(`${ORIGIN}/zzz`, [`${ORIGIN}/[id]`]), `${ORIGIN}/[id]`);
});

test("every seat that lists config fields one by one forwards the router-privacy pair", () => {
  // The shape that dropped routeTemplates on the evaluator and the wrapper: a
  // resolveConfig({ ... }) literal that names identifyingHeaders but not the
  // router options. A file may opt out only for a reason written here.
  const EXEMPT: Record<string, string> = {};
  const missing: string[] = [];
  const dir = new URL("../src/", import.meta.url);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name in EXEMPT) continue;
    const text = readFileSync(new URL(name, dir), "utf8");
    if (!/resolveConfig\(\{/.test(text) || !/identifyingHeaders:/.test(text)) continue;
    for (const field of ["routerPrivacy", "routeTemplates"]) {
      if (!new RegExp(`${field}:\\s*(?:opts\\??|options\\??|config)\\.`).test(text)) missing.push(`${name} does not forward ${field}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("among several matching declarations, more literal segments win, then more literal characters, in any order", () => {
  const a = `${ORIGIN}/ab/:x`;
  const b = `${ORIGIN}/:y/c`;
  // One literal segment each: "ab" outweighs "c" on characters, not on the order they were declared.
  assert.equal(matchRouteTemplate(`${ORIGIN}/ab/c`, [a, b]), a);
  assert.equal(matchRouteTemplate(`${ORIGIN}/ab/c`, [b, a]), a);
  // More literal segments outweigh more characters.
  const long = `${ORIGIN}/:x/:y/zz`;
  const two = `${ORIGIN}/a/b/:z`;
  assert.equal(matchRouteTemplate(`${ORIGIN}/a/b/zz`, [long, two]), two);
});
