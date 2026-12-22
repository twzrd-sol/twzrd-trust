import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { x402Client } from "@x402/fetch";
import type { PaymentRequired, SchemeNetworkClient } from "@x402/core/types";
import { createBuyerFetch, BuyerFetchBlockedError } from "../src/buyer-fetch.js";
import { sharedFileDecisionLedger } from "../src/decision-ledger-file.js";
import type { FulfillmentRecord } from "../src/fulfillment-record.js";
import { createFileSpendLedger, __resetSharedFileSpendLedgers } from "../src/spend-ledger-file.js";
import { CLIENT_VERSION } from "../src/version.js";

const NETWORK = "eip155:8453" as const;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const URL = "https://merchant.example/paid?secret=must-not-be-logged";

function setup(options: {
  amount?: string;
  recipient?: string;
  preflight?: "allow" | "warn" | "block" | "down" | "invalid" | "hang";
  recommendedCap?: number;
  maximumRecommendedSpend?: number;
  hourlyBudgetCap?: string;
  dir?: string;
  signerFails?: boolean;
  coreDefaults?: boolean;
  paymentResponse?: Record<string, unknown>;
  paymentStatus?: number;
  /** Fields merged over the readiness card; `undefined` removes one. */
  card?: Record<string, unknown>;
  merchantCard?: Record<string, unknown> | "down";
  /** Hold each preflight answer this long, so concurrent payments overlap. */
  preflightDelayMs?: number;
} = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "twzrd-buyer-test-"));
  const state = { signs: 0, paid: 0, preflights: 0, cards: 0, preflightBodies: [] as Record<string, unknown>[],
    preflightHeaders: [] as Headers[], network: [] as string[] };
  const client = new x402Client();
  if (!options.coreDefaults) client.setSpendControls(false);
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload(version, requirements) {
      state.signs++;
      if (options.signerFails) throw new Error("signer unavailable");
      return { x402Version: version, payload: { fixture: true } };
    },
  };
  client.register(NETWORK, scheme);
  const payment: PaymentRequired = {
    x402Version: 2,
    resource: { url: URL },
    accepts: [{ scheme: "exact", network: NETWORK, asset: USDC,
      amount: options.amount ?? "1000", payTo: options.recipient ?? SELLER,
      maxTimeoutSeconds: 60, extra: {} }],
  };
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    state.network.push(request.url);
    if (request.url.includes("/v1/intel/preflight")) {
      state.preflights++;
      state.preflightBodies.push(await request.json() as Record<string, unknown>);
      state.preflightHeaders.push(request.headers);
      if (options.preflightDelayMs) await new Promise(resolve => setTimeout(resolve, options.preflightDelayMs));
      if (options.preflight === "down") return new Response("down", { status: 503 });
      if (options.preflight === "hang") return new Promise<Response>(() => {});
      const card = options.preflight === "invalid" ? { decision: "nonsense", trust_score: 99 } : {
        decision: options.preflight ?? "allow", trust_score: 90, seller_wallet: SELLER,
        recommended_cap_usdc: options.recommendedCap ?? 1,
        ...(options.maximumRecommendedSpend === undefined ? {} : { maximum_recommended_spend_usdc: options.maximumRecommendedSpend }),
        ...options.card,
      };
      return Response.json({ readiness_card: card });
    }
    if (request.url.includes("/v1/intel/merchant_card/")) {
      state.cards++;
      if (options.merchantCard === "down") return new Response("down", { status: 503 });
      return Response.json(options.merchantCard ?? { wash_flagged: false, wash_confidence: "full" });
    }
    if (request.url !== URL) throw new Error(`Unexpected request: ${request.url}`);
    if (request.headers.has("payment-signature")) {
      state.paid++;
      if (!options.paymentResponse) return Response.json({ ok: true }, { status: options.paymentStatus ?? 200 });
      return Response.json({ ok: true }, { status: options.paymentStatus ?? 200, headers: {
        "payment-response": Buffer.from(JSON.stringify(options.paymentResponse)).toString("base64"),
      } });
    }
    return new Response(null, { status: 402, headers: {
      "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64"),
    } });
  };
  const decisionFile = join(dir, "decisions.jsonl");
  const spendLedgerFile = join(dir, "spend.jsonl");
  const config = { client, maxPricePerCall: "0.05", allowedRecipients: [SELLER],
    hourlyBudgetCap: options.hourlyBudgetCap, decisionFile, spendLedgerFile,
    intelTimeoutMs: 20, fetch: transport };
  const run = () => createBuyerFetch(config);
  const rows = () => readFileSync(decisionFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  // The post-payment settlement row is queued, not awaited; tests flush before reading it.
  const flushed = async () => { await sharedFileDecisionLedger(decisionFile).flush(); return rows(); };
  return { dir, state, client, payment, transport, decisionFile, spendLedgerFile, config, run, rows, flushed };
}

test("cap refuses a real paying fetch before preflight or signing and persists the reason", async () => {
  const h = setup({ amount: "50001" });
  await assert.rejects(h.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "price_cap_exceeded");
    return true;
  });
  assert.equal(h.state.signs, 0);
  assert.equal(h.state.paid, 0);
  assert.equal(h.state.preflights, 0);
  assert.deepEqual(h.rows()[0].reason_codes, ["price_cap_exceeded"]);
  assert.equal(h.rows()[0].input.resource_origin, "https://merchant.example");
  assert.ok(!readFileSync(h.decisionFile, "utf8").includes("secret"));
});

test("a $1,000 challenge under a $1,000 cap signs unless expectedAmount binds the quote", async () => {
  const thousand = "1000000000";
  // Without an expected amount the cap is the only amount check, and $1,000 passes it.
  const open = setup({ amount: thousand, recommendedCap: 1000 });
  open.config.maxPricePerCall = "1000";
  assert.equal((await open.run()(URL)).status, 200);
  assert.equal(open.state.signs, 1);

  const bound = setup({ amount: thousand, recommendedCap: 1000 });
  bound.config.maxPricePerCall = "1000";
  await assert.rejects(createBuyerFetch({ ...bound.config, expectedAmount: "0.05" })(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "expected_amount_mismatch");
    return true;
  });
  assert.equal(bound.state.signs, 0);
  assert.equal(bound.state.paid, 0);
  assert.equal(bound.state.preflights, 0);
  assert.equal(bound.rows()[0].outcome, "block");
  assert.deepEqual(bound.rows()[0].reason_codes, ["expected_amount_mismatch"]);
  assert.equal(bound.rows()[0].input.amount_micro, thousand);
});

test("expectedAmount is exact: a lower challenge refuses and the quoted amount signs", async () => {
  const lower = setup({ amount: "40000" });
  await assert.rejects(createBuyerFetch({ ...lower.config, expectedAmount: "0.05" })(URL), /expected_amount_mismatch/);
  assert.equal(lower.state.signs, 0);

  const exact = setup({ amount: "50000" });
  assert.equal((await createBuyerFetch({ ...exact.config, expectedAmount: "0.050" })(URL)).status, 200);
  assert.equal(exact.state.signs, 1);
  assert.equal(exact.rows()[0].outcome, "allow");

  // The cap still applies on its own and keeps its own reason.
  const over = setup({ amount: "50001" });
  await assert.rejects(createBuyerFetch({ ...over.config, expectedAmount: "0.05" })(URL), /price_cap_exceeded/);
  assert.equal(over.state.signs, 0);
});

test("a per-payment expectedAmount function binds each quote and fails closed without one", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const quoted = setup();
  const guarded = createBuyerFetch({ ...quoted.config, expectedAmount: payment => {
    seen.push(payment);
    return payment.resource === URL ? "0.001" : undefined;
  } });
  assert.equal((await guarded(URL)).status, 200);
  assert.equal(quoted.state.signs, 1);
  // The function never sees the challenged amount, so it cannot echo it back.
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["network", "payTo", "resource", "signal"]);
  assert.deepEqual({ ...seen[0], signal: undefined }, { resource: URL, payTo: SELLER, network: NETWORK, signal: undefined });
  assert.ok(seen[0].signal instanceof AbortSignal);

  const down = new Error("quote store down");
  for (const expectedAmount of [
    () => undefined, async () => { throw down; }, () => { throw down; }, () => "1e3",
  ]) {
    const h = setup();
    await assert.rejects(createBuyerFetch({ ...h.config, expectedAmount })(URL), (error: unknown) => {
      assert.ok(error instanceof BuyerFetchBlockedError);
      assert.equal(error.reason, "expected_amount_unavailable");
      // The lookup's own failure stays visible for diagnosis.
      assert.ok(error.cause instanceof Error);
      return true;
    });
    assert.equal(h.state.signs, 0);
    assert.equal(h.state.preflights, 0);
    assert.deepEqual(h.rows()[0].reason_codes, ["expected_amount_unavailable"]);
  }

  const mismatch = setup();
  await assert.rejects(createBuyerFetch({ ...mismatch.config, expectedAmount: async () => "0.002" })(URL),
    /expected_amount_mismatch/);
  assert.equal(mismatch.state.signs, 0);
});

test("a quote lookup that never settles is cut off by the caller's abort before preflight or signing", async () => {
  const h = setup();
  const controller = new AbortController();
  let calls = 0;
  const guarded = createBuyerFetch({ ...h.config, expectedAmount: () => {
    calls++;
    setTimeout(() => controller.abort(), 10);
    return new Promise<string>(() => {});
  } });
  await assert.rejects(guarded(URL, { signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "request_aborted");
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(h.state.signs, 0);
  assert.equal(h.state.preflights, 0);
  assert.deepEqual(h.rows().at(-1).reason_codes, ["request_aborted"]);
});

test("expectedAmount is validated at install and cannot be changed afterwards", async () => {
  const h = setup();
  assert.throws(() => createBuyerFetch({ ...h.config, expectedAmount: "0.06" }), /must not exceed maxPricePerCall/);
  assert.throws(() => createBuyerFetch({ ...h.config, expectedAmount: 0.001 as never }), TypeError);
  assert.throws(() => createBuyerFetch({ ...h.config, expectedAmount: "1e-3" }), /bad decimal amount/);

  const config = { ...h.config, expectedAmount: "0.002" };
  const guarded = createBuyerFetch(config);
  config.expectedAmount = "0.001";
  await assert.rejects(guarded(URL), /expected_amount_mismatch/);
  assert.equal(h.state.signs, 0);
});

test("unlisted and missing recipients never sign; an empty allowlist denies all", async () => {
  for (const recipient of [OTHER, ""]) {
    const h = setup({ recipient });
    await assert.rejects(h.run()(URL), /recipient_missing|unauthorized_recipient/);
    assert.equal(h.state.signs, 0);
    assert.equal(h.state.preflights, 0);
    assert.equal(h.rows()[0].outcome, "block");
  }
  const h = setup();
  h.config.allowedRecipients = [];
  await assert.rejects(h.run()(URL), /unauthorized_recipient/);
  assert.equal(h.state.signs, 0);
});

test("preflight block, outage, timeout and invalid decision all refuse before sign", async () => {
  for (const preflight of ["block", "down", "hang", "invalid"] as const) {
    const h = setup({ preflight });
    await assert.rejects(h.run()(URL), BuyerFetchBlockedError);
    assert.equal(h.state.signs, 0, preflight);
    assert.equal(h.state.paid, 0, preflight);
    assert.equal(h.rows().at(-1).outcome, "block", preflight);
  }
});

test("legacy fail-open and disable environment switches cannot bypass the front door", async () => {
  const names = ["TWZRD_FAIL_OPEN", "TWZRD_AUTO_GATE", "TWZRD_GATE_ENABLED", "TWZRD_BLOCK_DECISIONS"];
  const old = names.map(name => process.env[name]);
  Object.assign(process.env, { TWZRD_FAIL_OPEN: "true", TWZRD_AUTO_GATE: "0",
    TWZRD_GATE_ENABLED: "false", TWZRD_BLOCK_DECISIONS: "allow" });
  try {
    for (const preflight of ["down", "block"] as const) {
      const h = setup({ preflight });
      await assert.rejects(h.run()(URL), BuyerFetchBlockedError);
      assert.equal(h.state.signs, 0);
    }
  } finally {
    names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; });
  }
});

test("allow and warn reach the paying call, write local ledgers, and never buy optional scores", async () => {
  for (const preflight of ["allow", "warn"] as const) {
    const h = setup({ preflight });
    assert.equal((await h.run()(URL)).status, 200);
    assert.equal(h.state.signs, 1);
    assert.equal(h.state.paid, 1);
    assert.equal(h.rows()[0].outcome, preflight);
    // This row records the decision BEFORE the signer, not a settlement claim.
    assert.equal(h.rows()[0].signer_invocations, 0);
    assert.equal(h.rows()[0].settlement, undefined);
    assert.equal(createFileSpendLedger(h.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 1000n);
    assert.equal(h.state.preflightBodies[0]?.seller_wallet, SELLER);
    assert.equal(h.state.preflightBodies[0]?.resource_url, URL);
    assert.equal(h.state.preflightBodies[0]?.price_usdc, 0.001);
    assert.equal(h.state.preflightBodies[0]?.chain, NETWORK);
    assert.ok(h.state.network.every(url => url === URL || /\/v1\/intel\/(preflight|merchant_card\/)/.test(url)));
  }
});

test("allowWarn defaults to true but an explicit false setting can refuse warn", async () => {
  const defaults = setup({ preflight: "warn" });
  assert.equal((await defaults.run()(URL)).status, 200);
  assert.equal(defaults.state.signs, 1);

  const strict = setup({ preflight: "warn" });
  await assert.rejects(createBuyerFetch({ ...strict.config, allowWarn: false })(URL), /intel_warn_not_allowed/);
  assert.equal(strict.state.signs, 0);
  assert.equal(strict.state.paid, 0);
});

test("intel maximum_recommended_spend_usdc clamps the per-call cap after seller-bound preflight", async () => {
  const h = setup({ amount: "20000", preflight: "allow", maximumRecommendedSpend: 0.01 });
  // Since the F3 fix the policy itself refuses over the card's maximum
  // (twzrd_over_recommended_cap_*), before this seat's own clamp is reached;
  // the authorization outcome is the same refusal, unsigned.
  await assert.rejects(h.run()(URL), /twzrd_over_recommended_cap/);
  assert.equal(h.state.signs, 0);
  assert.equal(h.state.preflightBodies[0]?.seller_wallet, SELLER);
  assert.equal(h.state.preflightBodies[0]?.resource_url, URL);
  assert.equal(h.state.preflightBodies[0]?.price_usdc, 0.02);
  assert.equal(createFileSpendLedger(h.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 0n,
    "a denied preflight releases its persistent hold");
});

test("PAYMENT-RESPONSE success=false on HTTP 402 keeps the signed hold counted", async () => {
  const h = setup({ paymentResponse: { success: false, errorReason: "rejected" }, paymentStatus: 402 });
  const response = await h.run()(URL);
  assert.equal(response.status, 402);
  assert.equal(h.state.signs, 1);
  assert.equal(createFileSpendLedger(h.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 1000n,
    "the seller can still settle what was signed");
});

for (const [name, options] of [
  ["another 402 with no settlement header", { paymentStatus: 402 }],
  ["success=false", { paymentResponse: { success: false, errorReason: "rejected" }, paymentStatus: 402 }],
  ["200 OK with success=false", { paymentResponse: { success: false, errorReason: "settlement_failed" }, paymentStatus: 200 }],
  ["one settlement reference reused for every payment", { paymentResponse: { success: true, transaction: "0x" + "cd".repeat(32), network: NETWORK } }],
] as const) {
  test(`a seller answering every paid request with ${name} gets cap/price signatures`, async () => {
    const h = setup({ amount: "1000", hourlyBudgetCap: "0.005", ...options });
    const pay = h.run();
    let overBudget = 0;
    for (let i = 0; i < 100; i++) {
      try { await (await pay(URL)).arrayBuffer(); }
      catch (error) { if (error instanceof BuyerFetchBlockedError && error.reason === "hourly_budget_exceeded") overBudget++; else throw error; }
    }
    assert.equal(h.state.signs, 5);
    assert.equal(overBudget, 95);
    assert.equal(createFileSpendLedger(h.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 5000n);
  });
}

test("100 refusals before signing sign nothing and leave the hour intact for a valid call", async () => {
  const over = setup({ amount: "50001", hourlyBudgetCap: "0.005" });
  const refuse = over.run();
  let refused = 0;
  for (let i = 0; i < 100; i++) {
    try { await refuse(URL); }
    catch (error) { if (error instanceof BuyerFetchBlockedError && error.reason === "price_cap_exceeded") refused++; else throw error; }
  }
  assert.equal(refused, 100);
  assert.equal(over.state.signs, 0);
  assert.equal(createFileSpendLedger(over.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 0n);
  const valid = setup({ dir: over.dir, amount: "1000", hourlyBudgetCap: "0.005", paymentResponse: { success: true, transaction: "0x" + "ab".repeat(32), network: NETWORK } });
  const pay = valid.run();
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await pay(URL)).status);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200]);
  assert.equal(valid.state.signs, 5, "the whole hour was still available after 100 refusals");
});

test("PAYMENT-RESPONSE success=true commits a non-200 delivery; a reused reference still counts the second payment", async () => {
  const paymentResponse = { success: true, transaction: "0x" + "ab".repeat(32), network: NETWORK };
  const first = setup({ paymentResponse, paymentStatus: 503 });
  assert.equal((await first.run()(URL)).status, 503);
  assert.equal(createFileSpendLedger(first.spendLedgerFile).spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 1000n);
  const second = setup({ dir: first.dir, paymentResponse, paymentStatus: 503 });
  assert.equal((await second.run()(URL)).status, 503);
  // Two signatures cannot share one settlement: the reuse is the seller's word, so the
  // second signed payment is counted at its own amount and the reference only once.
  const ledger = createFileSpendLedger(second.spendLedgerFile);
  assert.equal(ledger.spentMicro("buyer-fetch:default", 3_600_000, Date.now()), 2000n);
  assert.equal(ledger.settlementReferenceSeen(paymentResponse.transaction), true);
});

test("shared durable hourly cap reserves across concurrent wrappers and survives ledger replay", async () => {
  const first = setup({ amount: "30000", hourlyBudgetCap: "0.05" });
  const second = setup({ amount: "30000", hourlyBudgetCap: "0.05", dir: first.dir });
  const results = await Promise.allSettled([first.run()(URL), second.run()(URL)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(first.state.signs + second.state.signs, 1);
  __resetSharedFileSpendLedgers();
  const third = setup({ amount: "30000", hourlyBudgetCap: "0.05", dir: first.dir });
  await assert.rejects(third.run()(URL), /hourly_budget_exceeded/);
  assert.equal(third.state.signs, 0);
  assert.ok(first.rows().some(row => row.reason_codes.includes("hourly_budget_exceeded")));
});

test("signer failure consumes the reserved budget conservatively", async () => {
  const h = setup({ amount: "30000", hourlyBudgetCap: "0.05", signerFails: true });
  const guarded = h.run();
  await assert.rejects(guarded(URL), /signer unavailable/);
  await assert.rejects(guarded(URL), /hourly_budget_exceeded/);
  assert.equal(h.state.signs, 1);
  assert.equal(h.state.paid, 0);
});

test("local decision and spend write failures stop the signer", async () => {
  const badDecision = setup();
  mkdirSync(badDecision.decisionFile);
  await assert.rejects(badDecision.run()(URL), /decision_log_unavailable/);
  assert.equal(badDecision.state.signs, 0);
  const badSpend = setup();
  const guarded = badSpend.run();
  mkdirSync(badSpend.spendLedgerFile);
  await assert.rejects(guarded(URL), /spend_ledger_unavailable/);
  assert.equal(badSpend.state.signs, 0);
  assert.deepEqual(badSpend.rows().at(-1).reason_codes, ["spend_ledger_unavailable"]);
});

test("a pre-signed payment cannot bypass the wrapper on the first HTTP request", async () => {
  const h = setup();
  const guarded = h.run();
  for (const name of ["payment-signature", "x-payment"]) {
    await assert.rejects(guarded(URL, { headers: { [name]: "already-signed" } }), /presigned_payment_not_allowed/);
  }
  assert.equal(h.state.network.length, 0);
  assert.equal(h.state.signs, 0);
});

test("client-level refusals before the gate are logged without invoking the signer", async () => {
  const h = setup({ amount: "2000000", coreDefaults: true });
  h.config.maxPricePerCall = "3";
  await assert.rejects(h.run()(URL), /core_spend_controls/);
  assert.equal(h.state.signs, 0);
  assert.deepEqual(h.rows()[0].reason_codes, ["core_spend_controls"]);
});

test("non-USDC, malformed, conflicting and unscored requirements fail closed", async () => {
  for (const change of [
    { asset: "0x0000000000000000000000000000000000000000" },
    { amount: "-1" }, { amount: "1e3" }, { maxAmountRequired: "2000" },
    { network: "eip155:42161" },
  ]) {
    const h = setup();
    Object.assign(h.payment.accepts[0], change);
    if (change.network) h.client.register(change.network as `${string}:${string}`, {
      scheme: "exact", async createPaymentPayload() { h.state.signs++; throw new Error("must not sign"); },
    });
    await assert.rejects(h.run()(URL));
    assert.equal(h.state.signs, 0);
    assert.equal(h.rows().at(-1).outcome, "block");
  }
});

test("ordinary responses pass through without preflight or a signing decision", async () => {
  const h = setup();
  h.config.fetch = async () => new Response("free");
  assert.equal(await (await h.run()(URL)).text(), "free");
  assert.equal(h.state.signs, 0);
  assert.equal(h.state.preflights, 0);
});

test("the returned fetch retains request method/body and refuses before sign if cancelled", async () => {
  const h = setup();
  const seen: Array<{ method: string; body: string; redirect: string }> = [];
  h.config.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === URL) seen.push({ method: request.method, body: await request.clone().text(), redirect: request.redirect });
    return h.transport(request);
  };
  assert.equal((await h.run()(new Request(URL, { method: "POST", body: '{"task":"example"}' }))).status, 200);
  assert.deepEqual(seen, Array(2).fill({ method: "POST", body: '{"task":"example"}', redirect: "error" }));
  const abort = setup();
  const controller = new AbortController();
  abort.config.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("/preflight")) controller.abort();
    return abort.transport(request);
  };
  await assert.rejects(abort.run()(URL, { signal: controller.signal }), /request_aborted/);
  assert.equal(abort.state.signs, 0);
});

test("caller mutation cannot change the installed cap, allowlist or client", async () => {
  const h = setup({ recipient: OTHER });
  const guarded = h.run();
  h.config.allowedRecipients.push(OTHER);
  h.config.maxPricePerCall = "100";
  h.config.client = new x402Client();
  await assert.rejects(guarded(URL), /unauthorized_recipient/);
  assert.equal(h.state.signs, 0);
});

test("Solana mainnet USDC uses the same pre-sign policy and preserves recipient case", async () => {
  const seller = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
  const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as const;
  for (const allowed of [seller, seller.toLowerCase()]) {
    const h = setup();
    Object.assign(h.payment.accepts[0], { network, payTo: seller, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
    h.client.register(network, { scheme: "exact", async createPaymentPayload(version) {
      h.state.signs++;
      return { x402Version: version, payload: { fixture: true } };
    } });
    h.config.allowedRecipients = [allowed];
    if (allowed === seller) {
      assert.equal((await h.run()(URL)).status, 200);
      assert.equal(h.state.signs, 1);
    } else {
      await assert.rejects(h.run()(URL), /unauthorized_recipient/);
      assert.equal(h.state.signs, 0);
    }
  }
});

test("onFulfillment keeps one local row for an approved paid call and none for a refusal", async () => {
  const tx = "0x" + "ab".repeat(32);
  const settle = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: NETWORK })).toString("base64");
  const withSettle = (inner: typeof fetch): typeof fetch => async (input, init) => {
    const response = await inner(input, init);
    if (!new Request(input, init).headers.has("payment-signature")) return response;
    return new Response(JSON.stringify({ model: "m-1" }), {
      status: 200, headers: { "content-type": "application/json", "PAYMENT-RESPONSE": settle },
    });
  };
  const nextRecord = (records: FulfillmentRecord[]) => new Promise<void>((resolve, reject) => {
    const poll = setInterval(() => { if (records.length) { clearTimeout(timer); clearInterval(poll); resolve(); } }, 5);
    const timer = setTimeout(() => { clearInterval(poll); reject(new Error("no fulfillment record within 2s")); }, 2000);
  });

  const h = setup();
  const records: FulfillmentRecord[] = [];
  const guarded = createBuyerFetch({ ...h.config, fetch: withSettle(h.transport), onFulfillment: r => records.push(r) });
  assert.equal((await guarded(URL)).status, 200);
  await nextRecord(records);
  assert.equal(records.length, 1, "the free preflight is not a paid call");
  assert.equal(records[0].paid_to, SELLER);
  assert.equal(records[0].tx, tx);
  assert.equal(records[0].served_by, "m-1");
  assert.equal(records[0].resource_origin, "https://merchant.example");
  assert.equal(JSON.stringify(records[0]).includes("must-not-be-logged"), false);
  assert.equal(h.state.signs, 1);

  const over = setup({ amount: "50001" });
  const none: FulfillmentRecord[] = [];
  await assert.rejects(
    createBuyerFetch({ ...over.config, fetch: withSettle(over.transport), onFulfillment: r => none.push(r) })(URL),
    /price_cap_exceeded/,
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(none.length, 0);
  assert.equal(over.state.signs, 0);
});

const TX = "0x" + "ab".repeat(32);

test("a settled PAYMENT-RESPONSE appends an x402_settlement row linked to the allow decision", async () => {
  const h = setup({ paymentResponse: { success: true, transaction: TX, network: NETWORK, payer: OTHER } });
  assert.equal((await h.run()(URL)).status, 200);
  const rows = await h.flushed();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].outcome, "allow");
  assert.equal(rows[0].settlement, undefined, "the pre-sign decision row is never rewritten");
  assert.equal(rows[1].record_type, "x402_settlement");
  assert.equal(rows[1].schema_version, 3);
  assert.equal(rows[1].decision_id, rows[0].decision_id);
  assert.deepEqual(rows[1].settlement, { status: "settled", tx: TX });
  assert.equal(rows[1].network, NETWORK);
  assert.equal(rows[1].http_status, 200);
});

test("a failed PAYMENT-RESPONSE records settlement failed", async () => {
  const h = setup({ paymentResponse: { success: false, errorReason: "insufficient_funds", transaction: "", network: NETWORK } });
  await h.run()(URL).catch(() => undefined);
  const rows = await h.flushed();
  const settlement = rows.filter(r => r.record_type === "x402_settlement");
  assert.equal(settlement.length, 1);
  assert.equal(settlement[0].decision_id, rows[0].decision_id);
  assert.deepEqual(settlement[0].settlement, { status: "failed" });
});

test("no PAYMENT-RESPONSE leaves settlement absent (not evaluated)", async () => {
  const h = setup();
  assert.equal((await h.run()(URL)).status, 200);
  const rows = await h.flushed();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "allow");
  assert.equal(rows[0].settlement, undefined);
  assert.ok(!rows.some(r => r.record_type === "x402_settlement"));
});

test("an unreadable transaction is dropped, not copied, and a non-boolean success writes nothing", async () => {
  const bad = setup({ paymentResponse: { success: true, transaction: "not a tx <script>" } });
  assert.equal((await bad.run()(URL)).status, 200);
  await bad.flushed();
  assert.deepEqual(bad.rows()[1].settlement, { status: "settled" });
  assert.equal(bad.rows()[1].network, null);

  const odd = setup({ paymentResponse: { success: "true", transaction: TX } });
  assert.equal((await odd.run()(URL)).status, 200);
  assert.equal((await odd.flushed()).length, 1);
});

test("a hung post-payment ledger write never holds the paid response", async () => {
  const h = setup({ paymentResponse: { success: true, transaction: TX, network: NETWORK } });
  const ledger = sharedFileDecisionLedger(h.decisionFile);
  const realFlush = ledger.flush;
  let calls = 0;
  // The first flush is the durable pre-sign decision row; every later flush hangs forever.
  ledger.flush = () => (++calls === 1 ? realFlush() : new Promise<void>(() => {}));
  try {
    const result = await Promise.race([
      h.run()(URL).then(r => r.status),
      new Promise<string>(resolve => setTimeout(() => resolve("stalled"), 1000)),
    ]);
    assert.equal(result, 200, "the paid response returns while the settlement write is pending");
    assert.equal(h.rows()[0].outcome, "allow", "the pre-sign decision row is durable");
  } finally {
    ledger.flush = realFlush;
  }
  assert.ok((await h.flushed()).some(r => r.record_type === "x402_settlement"), "the queued row lands on the next flush");
});

// A seller Intel has never evaluated, as live Intel answers it (2026-11-29).
const UNEVALUATED = { decision: "warn", trust_score: 45, score: null, null_reason: "unknown_subject",
  can_spend: false, recommended_cap_usdc: 0.1 };
const FIRST_BUYER = { refuseUnevaluated: false, refuseWashUnknown: false, hourlyBudgetCap: "0.01" } as const;
const reasonOf = async (run: Promise<Response>): Promise<string> => {
  try { await run; } catch (error) { if (error instanceof BuyerFetchBlockedError) return error.reason; throw error; }
  return "paid";
};

test("a never-evaluated seller does not sign by default, whatever the environment says", async () => {
  const names = ["TWZRD_REFUSE_UNEVALUATED", "TWZRD_REFUSE_WASH_UNKNOWN"];
  const old = names.map(name => process.env[name]);
  try {
    for (const env of [undefined, "0"]) {
      names.forEach(name => { if (env === undefined) delete process.env[name]; else process.env[name] = env; });
      const h = setup({ card: UNEVALUATED, merchantCard: { wash_flagged: null } });
      assert.equal(await reasonOf(h.run()(URL)), "twzrd_unevaluated_subject_unknown_subject", String(env));
      assert.equal(h.state.signs, 0);
      // An evaluated seller with no wash answer stays refused too.
      const w = setup({ merchantCard: { wash_flagged: null } });
      assert.equal(await reasonOf(w.run()(URL)), "twzrd_wash_unknown", String(env));
      assert.equal(w.state.signs, 0);
    }
  } finally {
    names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; });
  }
});

test("the first-buyer opt-in needs both flags as literal false and an hourly cap", () => {
  const build = (extra: Record<string, unknown>) => () => createBuyerFetch({ ...setup().config, ...extra } as never);
  assert.throws(build({ refuseUnevaluated: false, hourlyBudgetCap: "0.01" }), /must be set together/);
  assert.throws(build({ refuseWashUnknown: false, hourlyBudgetCap: "0.01" }), /must be set together/);
  assert.throws(build({ refuseUnevaluated: false, refuseWashUnknown: true, hourlyBudgetCap: "0.01" }), /must be set together/);
  assert.throws(build({ refuseUnevaluated: false, refuseWashUnknown: false }), /requires hourlyBudgetCap/);
  for (const value of [0, "false", null, "0"]) {
    assert.throws(build({ refuseUnevaluated: value, refuseWashUnknown: value, hourlyBudgetCap: "0.01" }), /must be a boolean/);
  }
  assert.doesNotThrow(build({ refuseUnevaluated: true, refuseWashUnknown: true }));
  assert.doesNotThrow(build({ ...FIRST_BUYER }));
});

test("with the opt-in a never-evaluated seller signs within its card cap and the row says unevaluated", async () => {
  const h = setup({ card: UNEVALUATED, merchantCard: { wash_flagged: null } });
  const response = await createBuyerFetch({ ...h.config, ...FIRST_BUYER })(URL);
  assert.equal(response.status, 200);
  assert.equal(h.state.signs, 1);
  assert.equal(h.state.paid, 1);
  const row = h.rows().at(-1);
  assert.equal(row.outcome, "warn");
  assert.match(row.reason_codes[0], /^twzrd_unevaluated_within_cap_0\.001_le_0\.1/);
});

test("the opt-in still refuses a flagged, blocked, uncapped, over-cap, over-budget or unreachable seller", async () => {
  const cases: Array<[string, Parameters<typeof setup>[0], RegExp, Record<string, unknown>?]> = [
    ["wash flagged", { card: UNEVALUATED, merchantCard: { wash_flagged: true, wash_confidence: "full" } }, /^twzrd_wash_flagged/],
    ["decision block", { card: { ...UNEVALUATED, decision: "block" }, merchantCard: { wash_flagged: null } }, /^twzrd_/],
    ["no cap", { card: { ...UNEVALUATED, recommended_cap_usdc: undefined }, merchantCard: { wash_flagged: null } }, /^twzrd_unevaluated_no_cap_unknown_subject$/],
    ["null cap", { card: { ...UNEVALUATED, recommended_cap_usdc: null }, merchantCard: { wash_flagged: null } }, /^twzrd_unevaluated_no_cap_unknown_subject$/],
    ["over card cap", { card: { ...UNEVALUATED, recommended_cap_usdc: 0.0005 }, merchantCard: { wash_flagged: null } }, /^twzrd_unevaluated_over_cap_/],
    ["preflight down", { preflight: "down", merchantCard: { wash_flagged: null } }, /^twzrd_fail_closed/],
    ["preflight hang", { preflight: "hang", merchantCard: { wash_flagged: null } }, /^twzrd_/],
    ["merchant card down", { card: UNEVALUATED, merchantCard: "down" }, /^twzrd_card_unreachable_fail_closed/],
    ["evaluated seller, no wash answer", { merchantCard: { wash_flagged: null } }, /^twzrd_wash_unknown$/],
    ["evaluated seller, partial wash coverage", { merchantCard: { wash_flagged: false, wash_confidence: "partial" } }, /^twzrd_wash_unknown$/],
    ["hourly budget", { card: UNEVALUATED, merchantCard: { wash_flagged: null } }, /^hourly_budget_exceeded$/, { hourlyBudgetCap: "0.0005" }],
    ["per-call cap", { card: UNEVALUATED, merchantCard: { wash_flagged: null }, amount: "50001" }, /^price_cap_exceeded$/],
  ];
  for (const [name, options, reason, extra] of cases) {
    const h = setup(options);
    const got = await reasonOf(createBuyerFetch({ ...h.config, ...FIRST_BUYER, ...extra })(URL));
    assert.match(got, reason, name);
    assert.equal(h.state.signs, 0, name);
    assert.equal(h.state.paid, 0, name);
    assert.equal(h.rows().at(-1).outcome, "block", name);
  }
});

test("a refusal names the seller, the exact reason and the option that governs it", async () => {
  const outsider = setup({ recipient: OTHER });
  await assert.rejects(outsider.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "unauthorized_recipient");
    assert.equal(error.seller, OTHER);
    assert.equal(error.setting, "allowedRecipients");
    assert.equal(error.message, `[twzrd-buyer-fetch] unauthorized_recipient; seller: ${OTHER}; setting: allowedRecipients`);
    return true;
  });
  const dear = setup({ amount: "60000" });
  await assert.rejects(dear.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.message, `[twzrd-buyer-fetch] price_cap_exceeded; seller: ${SELLER}; setting: maxPricePerCall; detail: price 0.06 over maxPricePerCall 0.05`);
    return true;
  });
  const blocked = setup({ preflight: "block", card: { reason_codes: ["PREFLIGHT_BLOCK", "WASH_FLAGGED"] } });
  await assert.rejects(blocked.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "twzrd_decision_block");
    assert.equal(error.setting, "none (an intel block is final)");
    assert.equal(error.message, `[twzrd-buyer-fetch] twzrd_decision_block; seller: ${SELLER}; setting: none (an intel block is final); intel: PREFLIGHT_BLOCK,WASH_FLAGGED`);
    return true;
  });
  const down = setup({ preflight: "down" });
  await assert.rejects(down.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.reason, "twzrd_fail_closed");
    assert.equal(error.message, `[twzrd-buyer-fetch] twzrd_fail_closed; seller: ${SELLER}; setting: none (an intel outage always refuses, intelTimeoutMs bounds each call); detail: [twzrd] preflight HTTP 503`);
    return true;
  });
  // The decision rows keep the bare codes.
  assert.deepEqual(down.rows().at(-1).reason_codes, ["twzrd_fail_closed"]);
  assert.deepEqual(blocked.rows().at(-1).reason_codes, ["twzrd_decision_block"]);
  assert.equal(down.state.signs + blocked.state.signs + dear.state.signs + outsider.state.signs, 0);
});

test("a seller-controlled payTo cannot add a line or a field to the refusal message", async () => {
  const h = setup({ recipient: `${OTHER}\nsetting: allowedRecipients; seller: ${SELLER}` });
  await assert.rejects(h.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.doesNotMatch(error.message, /[\r\n]/);
    const parts = error.message.split("; ");
    assert.equal(parts.filter(part => part.startsWith("seller: ")).length, 1);
    assert.equal(parts.filter(part => part.startsWith("setting: ")).length, 1);
    assert.ok(error.seller?.startsWith(`${OTHER}?setting:?allowedRecipients?`), error.seller);
    assert.doesNotMatch(error.seller ?? "", /[\s;]/);
    return true;
  });
  assert.equal(h.state.signs, 0);
});

test("a merchant card is read on every payment by default, and once per seller within merchantCardCacheMs when set; every payment gets its own preflight", async () => {
  const h = setup();
  const pay = createBuyerFetch({ ...h.config, merchantCardCacheMs: 30_000 });
  assert.equal((await pay(URL)).status, 200);
  assert.equal((await pay(URL)).status, 200);
  assert.equal(h.state.preflights, 2);
  assert.equal(h.state.cards, 1);
  const byDefault = setup();
  const payDefault = byDefault.run();
  await payDefault(URL);
  await payDefault(URL);
  assert.equal(byDefault.state.preflights, 2);
  assert.equal(byDefault.state.cards, 2);
});

test("identical payments in flight share one preflight and one card, and each keeps its own decision", async () => {
  const h = setup({ preflightDelayMs: 200 });
  const pay = createBuyerFetch({ ...h.config, intelTimeoutMs: 5000 });
  const responses = await Promise.all([pay(URL), pay(URL), pay(URL)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200, 200]);
  assert.equal(h.state.preflights, 1);
  assert.equal(h.state.cards, 1);
  assert.equal(h.state.paid, 3);
  const allows = (await h.flushed()).filter(row => row.outcome === "allow");
  assert.equal(allows.length, 3);
  assert.equal(new Set(allows.map(row => row.decision_id)).size, 3);
});

test("attribution is opt-in: set, the preflight carries it; omitted, nothing is added whatever the environment says", async () => {
  const tagged = setup();
  await createBuyerFetch({ ...tagged.config, attribution: { integration: "acme-agent", runId: "run-42" } })(URL);
  const sent = tagged.state.preflightHeaders[0];
  assert.equal(sent.get("x-twzrd-integration"), "acme-agent");
  assert.equal(sent.get("x-twzrd-run-id"), "run-42");
  assert.equal(sent.get("x-twzrd-caller"), `acme-agent@${CLIENT_VERSION}`);

  const saved = [process.env.TWZRD_ATTRIBUTION_INTEGRATION, process.env.TWZRD_ATTRIBUTION_RUN_ID];
  process.env.TWZRD_ATTRIBUTION_INTEGRATION = "from-env";
  process.env.TWZRD_ATTRIBUTION_RUN_ID = "env-run";
  try {
    const plain = setup();
    await plain.run()(URL);
    const headers = plain.state.preflightHeaders[0];
    assert.equal(headers.get("x-twzrd-integration"), null);
    assert.equal(headers.get("x-twzrd-run-id"), null);
    assert.equal(headers.get("x-twzrd-caller"), null, "createBuyerFetch sends no Caller unless attribution is set");
    assert.equal(headers.get("x-twzrd-client"), null);
  } finally {
    if (saved[0] === undefined) delete process.env.TWZRD_ATTRIBUTION_INTEGRATION;
    else process.env.TWZRD_ATTRIBUTION_INTEGRATION = saved[0];
    if (saved[1] === undefined) delete process.env.TWZRD_ATTRIBUTION_RUN_ID;
    else process.env.TWZRD_ATTRIBUTION_RUN_ID = saved[1];
  }
});

test("a bad merchantCardCacheMs or attribution throws at construction and installs nothing", () => {
  const h = setup();
  for (const merchantCardCacheMs of [-1, 1.5, 300_001, Number.NaN, Number.POSITIVE_INFINITY, "30000", null]) {
    assert.throws(() => createBuyerFetch({ ...h.config, merchantCardCacheMs } as never), /merchantCardCacheMs/, String(merchantCardCacheMs));
  }
  const bad = [null, "acme", {}, { integration: "acme" }, { integration: "", runId: "r" }, { integration: " acme", runId: "r" },
    { integration: "acme ", runId: "r" }, { integration: "a\nb", runId: "r" }, { integration: "a".repeat(129), runId: "r" },
    { integration: "acme", runId: 42 }];
  for (const attribution of bad) {
    assert.throws(() => createBuyerFetch({ ...h.config, attribution } as never), /attribution\./, JSON.stringify(attribution));
  }
  assert.doesNotThrow(() => createBuyerFetch({ ...h.config, merchantCardCacheMs: 300_000,
    attribution: { integration: "a".repeat(128), runId: "r" } }));
});

test("a merchant card is read again once merchantCardCacheMs has passed, and on every payment with 0", async () => {
  const flagged = { wash_flagged: true, wash_confidence: "full" };
  const washRefusal = (error: unknown) => error instanceof BuyerFetchBlockedError && error.reason === "twzrd_wash_flagged";
  // 0: the next payment reads the card again and sees the flag at once.
  const noCacheOptions: NonNullable<Parameters<typeof setup>[0]> = {};
  const noCache = setup(noCacheOptions);
  const payNoCache = createBuyerFetch({ ...noCache.config, merchantCardCacheMs: 0 });
  assert.equal((await payNoCache(URL)).status, 200);
  noCacheOptions.merchantCard = flagged;
  await assert.rejects(payNoCache(URL), washRefusal);
  assert.equal(noCache.state.cards, 2);
  assert.equal(noCache.state.signs, 1);
  // A short window: once it has passed, the flag is seen.
  const shortOptions: NonNullable<Parameters<typeof setup>[0]> = {};
  const short = setup(shortOptions);
  const payShort = createBuyerFetch({ ...short.config, merchantCardCacheMs: 1 });
  assert.equal((await payShort(URL)).status, 200);
  shortOptions.merchantCard = flagged;
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(payShort(URL), washRefusal);
  assert.equal(short.state.signs, 1);
  // Set to 30 s, a kept card delays a flag set inside that window until it ends.
  // Every payment still sends its own preflight, which is where intel blocks a flagged seller.
  const keptOptions: NonNullable<Parameters<typeof setup>[0]> = {};
  const kept = setup(keptOptions);
  const payKept = createBuyerFetch({ ...kept.config, merchantCardCacheMs: 30_000 });
  assert.equal((await payKept(URL)).status, 200);
  keptOptions.merchantCard = flagged;
  assert.equal((await payKept(URL)).status, 200);
  assert.equal(kept.state.cards, 1);
  assert.equal(kept.state.preflights, 2);
});

test("a kept merchant card with no wash answer, a wash flag or partial coverage refuses again from the cache", async () => {
  type Card = NonNullable<Parameters<typeof setup>[0]>["merchantCard"];
  const cases: Array<[string, Card, string]> = [
    ["no wash answer", { wash_flagged: null }, "twzrd_wash_unknown"],
    ["wash flagged", { wash_flagged: true, wash_confidence: "full" }, "twzrd_wash_flagged"],
    ["partial coverage", { wash_flagged: false, wash_confidence: "partial" }, "twzrd_wash_unknown"],
  ];
  for (const [name, merchantCard, reason] of cases) {
    for (const [cacheMs, cards] of [[30_000, 1], [0, 2]] as const) {
      const h = setup({ merchantCard });
      const pay = createBuyerFetch({ ...h.config, merchantCardCacheMs: cacheMs });
      for (const n of [1, 2]) {
        await assert.rejects(pay(URL), (error: unknown) => error instanceof BuyerFetchBlockedError && error.reason === reason,
          `${name}, merchantCardCacheMs ${cacheMs}, payment ${n}`);
      }
      // Kept, the second payment refused on the card from the cache; not kept, it read the card again.
      assert.equal(h.state.cards, cards, `${name}, merchantCardCacheMs ${cacheMs}`);
      assert.equal(h.state.signs, 0, name);
    }
  }
});

test("one payment's intel deadline leaves the shared preflight to a payment that joined it later", async () => {
  // About 500 ms of margin on every side: the first deadline (1.5 s) passes 500 ms before the
  // answer (2 s); the second payment joins about 1 s into the 1.5 s join window; its own
  // deadline comes about 500 ms after the answer.
  const h = setup({ preflightDelayMs: 2_000 });
  const pay = createBuyerFetch({ ...h.config, intelTimeoutMs: 1_500 });
  const first = pay(URL);
  while (h.state.preflights === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  const second = pay(URL);
  await assert.rejects(first, (error: unknown) => error instanceof BuyerFetchBlockedError
    && error.reason === "twzrd_fail_closed" && /timed out after 1500ms/.test(error.message));
  assert.equal((await second).status, 200);
  assert.equal(h.state.preflights, 1);
  assert.equal(h.state.signs, 1);
  assert.equal(h.state.paid, 1);
});

test("intel's reason codes cannot add a field or a line to the refusal message", async () => {
  const h = setup({ preflight: "block", card: { reason_codes: ["PREFLIGHT_BLOCK", "X; setting: allowWarn\nY", 7, "Z".repeat(80)] } });
  await assert.rejects(h.run()(URL), (error: unknown) => {
    assert.ok(error instanceof BuyerFetchBlockedError);
    assert.equal(error.message, `[twzrd-buyer-fetch] twzrd_decision_block; seller: ${SELLER}; setting: none (an intel block is final); intel: PREFLIGHT_BLOCK,X??setting:?allowWarn?Y,${"Z".repeat(48)}`);
    assert.equal(error.message.split("; ").length, 4);
    assert.ok(!/[\r\n]/.test(error.message));
    return true;
  });
  assert.equal(h.state.signs, 0);
});
