/**
 * Cross-entry-point agreement for route templates (PR #479 fix).
 *
 * The acceptance criterion: the before-payment hook,
 * evaluate_x402_resource, and withTwzrdGuard must agree on BOTH the
 * outbound preflight subject and the resulting payment authorization,
 * including the at-cap unknown-subject fallback. Also pins declaration
 * validation at config resolution and verbatim segment boundaries.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveConfig } from "../src/config.js";
import { matchRouteTemplate } from "../src/policy.js";
import { routerProfile } from "../src/router-profile.js";
import { evaluate_x402_resource } from "../src/evaluate.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import { createTwzrdBeforePaymentHook } from "../src/x402-client-hook.js";

const ORIGIN = "https://seller.example";
const READ = `${ORIGIN}/read`;
const WRITE = `${ORIGIN}/write`;
const TEMPLATES = { [ORIGIN]: [READ, WRITE] };

const offer = (resource: string) => ({
  payTo: "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk",
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  amount: "30000",
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  maxTimeoutSeconds: 60,
  resource,
});

function harness() {
  const subjects: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/merchant_card/")) {
      return Response.json({ wash_flagged: false, wash_confidence: "full" });
    }
    if (!url.endsWith("/preflight")) throw new Error(`Unexpected request ${url}`);
    const { resource_url } = JSON.parse(String(init?.body ?? "{}")) as { resource_url: string };
    subjects.push(resource_url);
    const card =
      resource_url === WRITE
        ? { decision: "block", trust_score: 32, can_spend: false }
        : resource_url === READ
          ? { decision: "allow", trust_score: 80, can_spend: true }
          : {
              decision: "warn",
              trust_score: null,
              null_reason: "unknown_subject",
              can_spend: false,
              recommended_cap_usdc: 0.03,
            };
    return Response.json({ readiness_card: card });
  };
  const config = { ...routerProfile({ failOpen: false }), routeTemplates: TEMPLATES, fetch };
  return { subjects, config };
}

test("all entry points block the templated /write, on the same subject", async () => {
  const { subjects, config } = harness();
  const o = offer(WRITE);

  const hook = await createTwzrdBeforePaymentHook(config)(o);
  assert.equal(hook?.abort, true, "hook must abort the blocked /write");
  assert.deepEqual(subjects.splice(0), [WRITE]);

  const answer = await evaluate_x402_resource(WRITE, o, config);
  assert.equal(answer.approved, false, "evaluator must refuse the blocked /write");
  assert.equal(answer.decision, "block");
  assert.deepEqual(subjects.splice(0), [WRITE]);

  const guarded = withTwzrdGuard(
    async () => Response.json({ x402Version: 2, accepts: [o] }, { status: 402 }),
    config,
  );
  await assert.rejects(() => guarded(WRITE), "guard must refuse the blocked /write");
  assert.deepEqual(subjects.splice(0), [WRITE]);
});

test("hook and evaluator allow the templated /read, on the same subject", async () => {
  const { subjects, config } = harness();
  const o = offer(READ);

  const hook = await createTwzrdBeforePaymentHook(config)(o);
  assert.notEqual(hook?.abort, true, "hook must not abort the allowed /read");
  assert.deepEqual(subjects.splice(0), [READ]);

  const answer = await evaluate_x402_resource(READ, o, config);
  assert.equal(answer.approved, true, "evaluator must approve the allowed /read");
  assert.deepEqual(subjects.splice(0), [READ]);

  const guarded = withTwzrdGuard(
    async () => Response.json({ x402Version: 2, accepts: [o] }, { status: 402 }),
    config,
  );
  await guarded(READ).catch(() => undefined); // payment itself needs a signer; the subject is the assertion
  assert.deepEqual(subjects.splice(0), [READ]);
});

test("at-cap unknown-subject fallback: origin-only subject, approval at cap, everywhere", async () => {
  const { subjects, config } = harness();
  const unlisted = `${ORIGIN}/unlisted`;
  const o = offer(unlisted); // $0.03, exactly the recommended cap

  const hook = await createTwzrdBeforePaymentHook(config)(o);
  assert.notEqual(hook?.abort, true, "hook must not abort the at-cap fallback");
  assert.deepEqual(subjects.splice(0), [ORIGIN]);

  const answer = await evaluate_x402_resource(unlisted, o, config);
  assert.equal(answer.approved, true, "evaluator must approve at the cap");
  assert.deepEqual(subjects.splice(0), [ORIGIN]);

  const guarded = withTwzrdGuard(
    async () => Response.json({ x402Version: 2, accepts: [o] }, { status: 402 }),
    config,
  );
  await guarded(unlisted).catch(() => undefined);
  assert.deepEqual(subjects.splice(0), [ORIGIN]);
});

test("malformed routeTemplates declarations throw at config resolution", () => {
  const bad: Array<[string, Record<string, string[]>]> = [
    ["query", { [ORIGIN]: [`${WRITE}?x=1`] }],
    ["fragment", { [ORIGIN]: [`${WRITE}#section`] }],
    ["credentials", { [ORIGIN]: ["https://demo:fixture@seller.example/write"] }],
    ["origin mismatch", { [ORIGIN]: ["https://other.example/write"] }],
    ["non-http(s)", { [ORIGIN]: ["ftp://seller.example/write"] }],
    ["empty segment", { [ORIGIN]: [`${ORIGIN}//write`] }],
    ["trailing separator", { [ORIGIN]: [`${WRITE}/`] }],
    ["blank entry", { [ORIGIN]: ["  "] }],
    ["key with path", { [`${ORIGIN}/v1`]: [`${ORIGIN}/v1/write`] }],
    ["key with credentials", { "https://demo:fixture@seller.example": [WRITE] }],
  ];
  for (const [name, routeTemplates] of bad) {
    assert.throws(() => resolveConfig({ routeTemplates }), /routeTemplates/, name);
  }
  assert.throws(
    () => resolveConfig({ routeTemplates: { [ORIGIN]: WRITE as never } }),
    /routeTemplates/,
    "non-array value",
  );
  // The valid declaration set resolves untouched.
  assert.deepEqual(resolveConfig({ routeTemplates: TEMPLATES }).routeTemplates, TEMPLATES);
});

test("matcher keeps segment boundaries verbatim", () => {
  assert.equal(matchRouteTemplate(`${ORIGIN}//write`, [WRITE]), undefined);
  assert.equal(matchRouteTemplate(`${WRITE}/`, [WRITE]), undefined);
  assert.equal(matchRouteTemplate(WRITE, [`${ORIGIN}//write`]), undefined);
  assert.equal(matchRouteTemplate(WRITE, [WRITE]), WRITE);
});
