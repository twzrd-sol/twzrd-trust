/**
 * The trust service's base URL must be https, or plain http to a loopback address. A bad value
 * throws at config time, so no payment is approved on an answer that could be changed on the way.
 * Run: npx tsx --test test/intel-base.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import http from "node:http";
import type { AddressInfo } from "node:net";

import { createTwzrdCloudflareBaseApproval, twzrdBasePreflight } from "../src/cloudflare-base.js";
import { checkedIntelBase, resolveConfig } from "../src/config.js";
import { listResources, listX402Directory } from "../src/directory.js";
import { fetchMerchantCardResult } from "../src/merchant-card.js";
import { twzrdApprovePayment } from "../src/policy.js";
import { quickCheck } from "../src/quick.js";
import { twzrdPayerScreen } from "../src/seller-hook.js";
import { evaluateWashOnlyBeforePayment } from "../src/wash-default.js";

test("https and loopback http are accepted, and trailing slashes are dropped", () => {
  assert.equal(resolveConfig({ intelBase: "https://intel.example//" }).intelBase, "https://intel.example");
  assert.equal(resolveConfig({ intelBase: "https://intel.example/base/" }).intelBase, "https://intel.example/base");
  for (const ok of ["http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:9", "http://127.9.9.9"]) {
    assert.equal(checkedIntelBase(ok), ok);
  }
});

test("plain http to another machine, other schemes and non-URLs are refused", () => {
  for (const bad of ["http://intel.example", "http://10.0.0.5:8080", "http://127.0.0.1.evil.example", "http://0.0.0.0:8080", "ftp://intel.example", "file:///etc/passwd", "javascript:alert(1)", "data:text/plain,x", "intel.twzrd.xyz", "//intel.twzrd.xyz", ""]) {
    assert.throws(() => resolveConfig({ intelBase: bad }), /\[twzrd\] intelBase/, JSON.stringify(bad));
  }
});

test("TWZRD_INTEL_BASE is checked the same way, and an override still wins", () => {
  const saved = process.env.TWZRD_INTEL_BASE;
  try {
    process.env.TWZRD_INTEL_BASE = "http://intel.example";
    assert.throws(() => resolveConfig(), /\[twzrd\] intelBase must be an https URL/);
    assert.equal(resolveConfig({ intelBase: "https://intel.example" }).intelBase, "https://intel.example");
    delete process.env.TWZRD_INTEL_BASE;
    assert.equal(resolveConfig().intelBase, "https://intel.twzrd.xyz");
  } finally {
    if (saved === undefined) delete process.env.TWZRD_INTEL_BASE;
    else process.env.TWZRD_INTEL_BASE = saved;
  }
});

test("the error does not repeat the value, which can carry a token", () => {
  assert.throws(
    () => resolveConfig({ intelBase: "http://user:s3cret-token@intel.example/?key=s3cret-token" }),
    (e: Error) => !e.message.includes("s3cret-token") && !e.message.includes("intel.example"),
  );
});

const BASE_ACCEPTS = [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCd6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xfB9819456bd9248A9D3c9E12F4cb7bBda5fc2578", amount: "1000", maxTimeoutSeconds: 60 }];
const SOL_OFFER = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs", amount: "1000" };

test("every lookup that resolves its own base refuses plain http to another machine, and sends nothing", async () => {
  let calls = 0;
  const allowAll = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ readiness_card: { decision: "allow", trust_score: 95, can_spend: true }, wash_flagged: false, confidence: "full", resources: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const bad = "http://intel.example";
  await assert.rejects(() => twzrdBasePreflight({ resource: "https://s.test", accepts: BASE_ACCEPTS }, { fetch: allowAll, intelBase: bad }), /intelBase must be an https URL/);
  assert.equal(await createTwzrdCloudflareBaseApproval({ fetch: allowAll, intelBase: bad })({ resource: "https://s.test", accepts: BASE_ACCEPTS }), false);
  assert.throws(() => twzrdPayerScreen({ intelBase: bad, fetch: allowAll }), /intelBase must be an https URL/);
  await assert.rejects(() => listResources({ intelBase: bad, fetch: allowAll }), /intelBase must be an https URL/);
  await assert.rejects(() => listX402Directory({ intelBase: bad, fetch: allowAll }), /intelBase must be an https URL/);
  await assert.rejects(() => evaluateWashOnlyBeforePayment(SOL_OFFER as never, { intelBase: bad, fetch: allowAll }), /intelBase must be an https URL/);
  const quick = await quickCheck("GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs", { intelBase: bad, x402Fetch: allowAll });
  assert.equal(quick.available, false);
  assert.equal(quick.reason, "intelBase must be an https URL");
  assert.equal(calls, 0, "no request may leave for a refused base");
  // The same calls with an https base do reach the fetch.
  assert.equal(await createTwzrdCloudflareBaseApproval({ fetch: allowAll, intelBase: "https://intel.example" })({ resource: "https://s.test", accepts: BASE_ACCEPTS }), true);
  assert.ok(calls > 0);
});

test("TWZRD_INTEL_BASE is checked by the lookups that read it themselves", async () => {
  const saved = process.env.TWZRD_INTEL_BASE;
  const never = (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch;
  try {
    process.env.TWZRD_INTEL_BASE = "http://intel.example";
    assert.throws(() => twzrdPayerScreen({ fetch: never }), /intelBase must be an https URL/);
    await assert.rejects(() => listResources({ fetch: never }), /intelBase must be an https URL/);
    await assert.rejects(() => evaluateWashOnlyBeforePayment(SOL_OFFER as never, { fetch: never }), /intelBase must be an https URL/);
  } finally {
    if (saved === undefined) delete process.env.TWZRD_INTEL_BASE;
    else process.env.TWZRD_INTEL_BASE = saved;
  }
});

// Two real loopback servers: the first answers every request with a redirect to the second, which
// would say "allow". Nothing may follow the redirect, and nothing may be approved.
test("a redirect from the trust service is not followed and approves nothing", async () => {
  let secondHits = 0;
  const second = http.createServer((_req, res) => {
    secondHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ readiness_card: { decision: "allow", trust_score: 95, can_spend: true }, decision: "allow", trust_score: 95, wash_flagged: false, confidence: "full" }));
  });
  await new Promise<void>((r) => second.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(second.address() as AddressInfo).port}`;
  let firstHits = 0;
  const first = http.createServer((req, res) => {
    firstHits += 1;
    req.resume();
    res.writeHead(307, { location: target + req.url });
    res.end();
  });
  await new Promise<void>((r) => first.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(first.address() as AddressInfo).port}`;
  try {
    const approval = await twzrdApprovePayment({ payTo: "S", priceUsdc: 0.01 }, resolveConfig({ intelBase: base }));
    assert.equal(approval.approved, false);
    const card = await fetchMerchantCardResult("GFpLvocNdEjnSsLH3VJQL6wGcjGxTbUBrj6fqN3Qe1Gs", { intelBase: base, fetch: globalThis.fetch });
    assert.equal(card.reachable, false, "a redirect is an outage, never an unseen wallet");
    assert.equal(card.error, "http_307");
    await assert.rejects(() => twzrdBasePreflight({ resource: "https://s.test", accepts: BASE_ACCEPTS }, { intelBase: base }), /Base preflight HTTP 307/);
    assert.equal(await createTwzrdCloudflareBaseApproval({ intelBase: base })({ resource: "https://s.test", accepts: BASE_ACCEPTS }), false);
    assert.ok(firstHits >= 4, "each call reached the configured service");
    assert.equal(secondHits, 0, "the redirect target must never be contacted");
  } finally {
    await new Promise((r) => first.close(r));
    await new Promise((r) => second.close(r));
  }
});
