/**
 * maxValidityWindowSeconds: the cap on how long a signed authorization may
 * stay settleable. An offer of any scheme on any network that is not Solana
 * asking for more — or whose maxTimeoutSeconds is missing, zero, negative,
 * NaN, infinite or non-integer — refuses with `max_validity_window_refused`
 * before intel and before any signature, on every payer seat. Gateway batching
 * keeps its own 8-day rule; Solana offers are not checked (no validity-window
 * authorization). Solana means an exact label from a fixed list, or `solana:`
 * plus one of the three Solana network references (mainnet, devnet, testnet);
 * anything else, a look-alike included, is capped.
 * 0.29.1.
 *
 * Run: npx tsx --test test/max-validity-window.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaymentRequired, PaymentRequirements, SchemeNetworkClient } from "@x402/core/types";
import { x402Client } from "@x402/fetch";
import { createBuyerFetch, BuyerFetchBlockedError } from "../src/buyer-fetch.js";
import { createGuardedX402Fetch } from "../src/guarded-x402-fetch.js";
import {
  createTwzrdBeforePaymentHook,
  createTwzrdPayKitBeforePaymentHook,
  installTwzrdX402ClientHook,
  type BeforePaymentCreationContext,
  type BeforePaymentCreationResult,
  type X402ClientLike,
} from "../src/x402-client-hook.js";
import { wrapFetchWithTwzrdGate } from "../src/wrap-fetch.js";
import { safeFetch } from "../src/safe-fetch.js";
import { resolveConfig } from "../src/config.js";
import { twzrdOnPaymentRequested } from "../src/mcp-hook.js";
import { createLocalDecisionSigner } from "../src/decision-token.js";
import { createTwzrdPayingFetch, TwzrdWashAbortError } from "../src/paying-fetch.js";
import { createTwzrdPolicyFetch } from "../src/policy-fetch.js";
import { createMemorySpendLedger } from "../src/policy-runtime.js";
import { withTwzrdGuard } from "../src/with-guard.js";
import { SOLANA_DEVNET_REFERENCE, SOLANA_MAINNET_REFERENCE, SOLANA_TESTNET_REFERENCE } from "../src/network.js";
import {
  DEFAULT_MAX_VALIDITY_WINDOW_SECONDS,
  maxValidityWindowRefusal,
  GATEWAY_TIMEOUT_REFUSED,
  gatewayBatchRefusal,
  MAX_VALIDITY_WINDOW_REFUSED,
  resolveMaxValidityWindowSeconds,
} from "../src/payto.js";

const NETWORK = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const SOL_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_SELLER = "sLJ4uneGcD1mg6hKtkLYsY5HCw1nJ8GpNAmbzBWPBgk";
const URL = "https://merchant.example/paid";

// `network` widened to string: the cap tables use x402 v1 names (polygon, avalanche, ...).
const evmOffer = (o: Partial<Omit<PaymentRequirements, "network">> & { network?: string } = {}): PaymentRequirements => ({
  scheme: "exact",
  network: NETWORK,
  asset: USDC,
  amount: "5000",
  payTo: SELLER,
  maxTimeoutSeconds: 60,
  extra: {},
  ...o,
}) as PaymentRequirements;

/* ------------------------------------------------------------------ */
/* The shared refusal predicate                                          */
/* ------------------------------------------------------------------ */

test("maxValidityWindowRefusal: over the cap refuses; at the cap passes", () => {
  assert.equal(maxValidityWindowRefusal(evmOffer({ maxTimeoutSeconds: 301 }), 300), MAX_VALIDITY_WINDOW_REFUSED);
  assert.equal(maxValidityWindowRefusal(evmOffer({ maxTimeoutSeconds: 300 }), 300), undefined);
  // A year-long offer refuses at the default.
  assert.equal(maxValidityWindowRefusal(evmOffer({ maxTimeoutSeconds: 31_536_000 }), DEFAULT_MAX_VALIDITY_WINDOW_SECONDS), MAX_VALIDITY_WINDOW_REFUSED);
  // A raised cap signs what the default refuses.
  assert.equal(maxValidityWindowRefusal(evmOffer({ maxTimeoutSeconds: 301 }), 400), undefined);
});

/** Every maxTimeoutSeconds value that must refuse whatever the cap; `MISSING` drops the field. */
const MISSING = Symbol("missing");
const MALFORMED: ReadonlyArray<[string, unknown]> = [
  ["missing", MISSING],
  ["zero", 0],
  ["negative", -5],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["non-integer", 60.5],
  ["string", "60"],
  ["null", null],
];
const withTimeout = (offer: Record<string, unknown>, value: unknown): Record<string, unknown> => {
  const { maxTimeoutSeconds: _drop, ...rest } = offer;
  return value === MISSING ? rest : { ...rest, maxTimeoutSeconds: value };
};

test("maxValidityWindowRefusal: missing, zero, negative, NaN, infinite and non-integer refuse", () => {
  for (const [name, value] of MALFORMED) {
    assert.equal(maxValidityWindowRefusal(withTimeout(evmOffer(), value), 300), MAX_VALIDITY_WINDOW_REFUSED, name);
    // A raised cap does not admit them either.
    assert.equal(maxValidityWindowRefusal(withTimeout(evmOffer(), value), 1e12), MAX_VALIDITY_WINDOW_REFUSED, `${name}, raised cap`);
  }
  // The smallest window that signs.
  assert.equal(maxValidityWindowRefusal(evmOffer({ maxTimeoutSeconds: 1 }), 300), undefined);
});

/* Networks the cap applies to: every network that is not Solana. */
const CAPPED_NETWORKS = [
  "polygon", "polygon-amoy", "polygon-devnet", "arbitrum", "ethereum", "avalanche", "avalanche-testnet",
  "sei", "iotex", "base", "base-sepolia", "eip155:1", "eip155:8453", "eip155:137",
];
/** The exempt list, exactly as payto.ts spells it. */
const SOLANA_LABELS = [
  "solana", "solana-devnet", "solana-mainnet", "solana-testnet", "solana-mainnet-beta",
  "solana:mainnet", "solana:devnet",
];
const UNCAPPED_SOLANA = [
  ...SOLANA_LABELS,
  // Trimmed and case-insensitive.
  "SOLANA", " Solana-Devnet ", "\tsolana:devnet\n",
  // `solana:` plus one of the three network references (the prefix in any case).
  SOL_NETWORK, "SOLANA:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z",
];
/**
 * Strings that look Solana-ish but are not on the list. Each is capped,
 * including a bare cluster name (0.29.1). Base58 has no 0, O, I or l, so
 * `solana:localnet` is capped.
 */
const SOLANA_LOOKALIKES = [
  "", "   ", "devnet", "testnet", "localnet", "LOCALNET", "solana:", "solana-evil", "xsolana", "solana:../x", "solana:a/b", "solana: 5eykt",
  "solana:0abc", "solana:abcO", "solana:Iabc", "solana:localnet", "solana-devnet-evil", "devnet2",
  "mainnet-beta", "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  // Base58, but not one of the three references: short words, a truncated or
  // over-long mainnet reference, and the full mainnet genesis hash.
  "solana:attacker", "solana:abc", "solana:5eykt", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvd",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9dX", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
];

test("maxValidityWindowRefusal: every non-Solana network is capped; Solana is not", () => {
  for (const network of CAPPED_NETWORKS) {
    assert.equal(maxValidityWindowRefusal(evmOffer({ network, maxTimeoutSeconds: 31_536_000 }), 300), MAX_VALIDITY_WINDOW_REFUSED, `${network}: one-year offer`);
    assert.equal(maxValidityWindowRefusal(evmOffer({ network, scheme: "upto", maxTimeoutSeconds: 31_536_000 }), 300), MAX_VALIDITY_WINDOW_REFUSED, `${network}: one-year upto offer`);
    assert.equal(maxValidityWindowRefusal(evmOffer({ network, maxTimeoutSeconds: 60 }), 300), undefined, `${network}: 60 s offer`);
  }
  for (const network of UNCAPPED_SOLANA) {
    const solana = { scheme: "exact", network, asset: SOL_USDC, amount: "5000", payTo: SOL_SELLER, maxTimeoutSeconds: 31_536_000 };
    assert.equal(maxValidityWindowRefusal(solana, 300), undefined, `${network}: not capped`);
  }
  // No network, or a non-string one, is not Solana: capped (fail closed).
  const { network: _n, ...noNetwork } = evmOffer({ maxTimeoutSeconds: 31_536_000 });
  assert.equal(maxValidityWindowRefusal(noNetwork, 300), MAX_VALIDITY_WINDOW_REFUSED, "missing network");
  assert.equal(maxValidityWindowRefusal({ ...noNetwork, network: 8453 }, 300), MAX_VALIDITY_WINDOW_REFUSED, "numeric network");
  // A look-alike is not Solana.
  for (const network of SOLANA_LOOKALIKES) {
    assert.equal(maxValidityWindowRefusal(evmOffer({ network, maxTimeoutSeconds: 31_536_000 }), 300), MAX_VALIDITY_WINDOW_REFUSED, `${JSON.stringify(network)}: look-alike`);
  }
});

test("maxValidityWindowRefusal: only the three Solana network references are exempt, compared exactly", () => {
  const year = (network: string) => evmOffer({ network, maxTimeoutSeconds: 31_536_000 });
  const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  const TESTNET = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z";
  // The rule reads network.ts's constants; pin them to the canonical strings.
  assert.deepEqual([SOLANA_MAINNET_REFERENCE, SOLANA_DEVNET_REFERENCE, SOLANA_TESTNET_REFERENCE], [MAINNET, DEVNET, TESTNET]);
  for (const ref of [MAINNET, DEVNET, TESTNET]) {
    assert.equal(maxValidityWindowRefusal(year(`solana:${ref}`), 300), undefined, `solana:${ref}: exempt`);
  }
  const oneOff = `${MAINNET.slice(0, -1)}q`;
  const base58Ref = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const refuses: ReadonlyArray<[string, string, boolean]> = [
    // [why, network, would the earlier 32-to-44 base58 rule have exempted it?]
    ["a 32-character base58 word", "solana:attackerattackerattackerattacker", true],
    ["the mainnet reference one character off", `solana:${oneOff}`, true],
    ["the mainnet reference with a trailing character", `solana:${MAINNET}X`, true],
    ["the mainnet reference lower-cased", `solana:${MAINNET.toLowerCase()}`, true],
    ["a short base58 word", "solana:attacker", false],
    ["a three-character word", "solana:abc", false],
  ];
  assert.equal(oneOff.length, 32);
  assert.notEqual(oneOff, MAINNET);
  for (const [why, network, oldRuleExempt] of refuses) {
    assert.equal(base58Ref.test(network.slice("solana:".length)), oldRuleExempt, `${why}: shape`);
    assert.equal(maxValidityWindowRefusal(year(network), 300), MAX_VALIDITY_WINDOW_REFUSED, `${why}: capped`);
  }
  // The exact list keeps its short CAIP-2 names.
  assert.equal(maxValidityWindowRefusal(year("solana:mainnet"), 300), undefined);
  assert.equal(maxValidityWindowRefusal(year("solana:devnet"), 300), undefined);
});

test("maxValidityWindowRefusal: the Solana list is exact (named cases)", () => {
  const year = (network: unknown) => {
    const { network: _n, ...rest } = evmOffer({ maxTimeoutSeconds: 31_536_000 });
    return network === MISSING ? rest : { ...rest, network };
  };
  const refuses: ReadonlyArray<[string, unknown]> = [
    ["polygon-devnet", "polygon-devnet"],
    ["avalanche-testnet", "avalanche-testnet"],
    ["solana-evil", "solana-evil"],
    ["solana:../x", "solana:../x"],
    ["missing network", MISSING],
    ["empty string", ""],
  ];
  for (const [name, network] of refuses) {
    assert.equal(maxValidityWindowRefusal(year(network), 300), MAX_VALIDITY_WINDOW_REFUSED, `${name}: one-year offer refuses`);
  }
  for (const network of SOLANA_LABELS) {
    assert.equal(maxValidityWindowRefusal(year(network), 300), undefined, `${network}: listed, not capped`);
  }
});

test("maxValidityWindowRefusal: upto is checked; Solana and Gateway batching are not", () => {
  assert.equal(maxValidityWindowRefusal(evmOffer({ scheme: "upto", maxTimeoutSeconds: 1000 }), 300), MAX_VALIDITY_WINDOW_REFUSED);
  // Solana: x402-solana signs a transfer, not a validity-window authorization —
  // even a year-long field there is out of scope, and a missing one must not refuse.
  const solana = { scheme: "exact", network: SOL_NETWORK, asset: SOL_USDC, amount: "5000", payTo: SOL_SELLER, maxTimeoutSeconds: 31_536_000 };
  assert.equal(maxValidityWindowRefusal(solana, 300), undefined);
  const { maxTimeoutSeconds: _s, ...solanaNoTimeout } = solana;
  assert.equal(maxValidityWindowRefusal(solanaNoTimeout, 300), undefined);
  // Gateway batching keeps its own 8-day rule: 7 days passes both, a year is
  // caught by the Gateway rule, not by the window cap.
  const gatewayExtra = { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee" };
  const sevenDays = evmOffer({ maxTimeoutSeconds: 7 * 24 * 3600, extra: gatewayExtra });
  assert.equal(maxValidityWindowRefusal(sevenDays, 300), undefined);
  assert.equal(gatewayBatchRefusal(sevenDays), undefined);
  const gatewayYear = evmOffer({ maxTimeoutSeconds: 31_536_000, extra: gatewayExtra });
  assert.equal(maxValidityWindowRefusal(gatewayYear, 300), undefined);
  assert.equal(gatewayBatchRefusal(gatewayYear), GATEWAY_TIMEOUT_REFUSED);
  // Every scheme is capped (0.29.1): @x402/evm's auth-capture and
  // batch-settlement clients sign now + maxTimeoutSeconds too, and a missing,
  // empty or non-string scheme is no reason to skip the check.
  for (const scheme of ["auth-capture", "batch-settlement", "something-else", "", "  ", 5, null, undefined]) {
    const label = JSON.stringify(scheme) ?? "undefined";
    assert.equal(maxValidityWindowRefusal({ ...evmOffer(), scheme, maxTimeoutSeconds: 31_536_000 }, 300), MAX_VALIDITY_WINDOW_REFUSED, label);
    assert.equal(maxValidityWindowRefusal({ ...evmOffer(), scheme, maxTimeoutSeconds: 60 }, 300), undefined, label);
  }
});

test("resolveMaxValidityWindowSeconds: default 300, positive integers only", () => {
  assert.equal(resolveMaxValidityWindowSeconds(undefined), DEFAULT_MAX_VALIDITY_WINDOW_SECONDS);
  assert.equal(resolveMaxValidityWindowSeconds(500), 500);
  assert.throws(() => resolveMaxValidityWindowSeconds(0), /positive integer/);
  assert.throws(() => resolveMaxValidityWindowSeconds(-1), /positive integer/);
  assert.throws(() => resolveMaxValidityWindowSeconds(1.5), /positive integer/);
  assert.throws(() => resolveMaxValidityWindowSeconds("300"), /positive integer/);
});

/* ------------------------------------------------------------------ */
/* createBuyerFetch seat                                                */
/* ------------------------------------------------------------------ */

function buyerSetup(opts: { maxValidityWindowSeconds?: number; omitTimeout?: boolean; timeout?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-maxvalidity-buyer-"));
  const state = { signs: 0, preflights: 0 };
  const client = new x402Client();
  client.setSpendControls(false);
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload() {
      state.signs++;
      return { x402Version: 2, payload: { fixture: true } };
    },
  };
  client.register(NETWORK, scheme);
  const offer: Record<string, unknown> = {
    scheme: "exact", network: NETWORK, asset: USDC, amount: "5000", payTo: SELLER, extra: {},
  };
  // `=== undefined`, not `??`: a null timeout must reach the gate as null.
  if (!opts.omitTimeout) offer.maxTimeoutSeconds = opts.timeout === undefined ? 60 : opts.timeout;
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [offer as PaymentRequirements] };
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("/v1/intel/preflight")) {
      state.preflights++;
      return Response.json({ readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, recommended_cap_usdc: 1 } });
    }
    if (request.url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    if (request.headers.has("payment-signature")) return Response.json({ ok: true });
    return new Response(null, {
      status: 402,
      headers: { "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64") },
    });
  };
  const fetch = createBuyerFetch({
    client,
    maxPricePerCall: "0.01",
    allowedRecipients: [SELLER],
    decisionFile: join(dir, "decisions.jsonl"),
    spendLedgerFile: join(dir, "spend.jsonl"),
    intelTimeoutMs: 20,
    fetch: transport,
    ...(opts.maxValidityWindowSeconds === undefined ? {} : { maxValidityWindowSeconds: opts.maxValidityWindowSeconds }),
  });
  return { state, fetch };
}

test("buyer-fetch: a year-long authorization refuses before signing, zero intel", async () => {
  const { state, fetch } = buyerSetup({ timeout: 31_536_000 });
  await assert.rejects(fetch(URL), (e: unknown) => {
    assert.ok(e instanceof BuyerFetchBlockedError);
    assert.equal((e as BuyerFetchBlockedError).reason, MAX_VALIDITY_WINDOW_REFUSED);
    return true;
  });
  assert.equal(state.signs, 0);
  assert.equal(state.preflights, 0);
});

test("buyer-fetch: 300 s signs, 301 s refuses at the default; a raised option signs 301 s", async () => {
  {
    const { state, fetch } = buyerSetup({ timeout: 300 });
    const r = await fetch(URL);
    assert.equal(r.status, 200);
    assert.equal(state.signs, 1);
  }
  {
    const { state, fetch } = buyerSetup({ timeout: 301 });
    await assert.rejects(fetch(URL), (e: unknown) => (e as BuyerFetchBlockedError).reason === MAX_VALIDITY_WINDOW_REFUSED);
    assert.equal(state.signs, 0);
  }
  {
    const { state, fetch } = buyerSetup({ timeout: 301, maxValidityWindowSeconds: 400 });
    const r = await fetch(URL);
    assert.equal(r.status, 200);
    assert.equal(state.signs, 1);
  }
});

test("buyer-fetch: missing, zero, negative, non-integer, string and null maxTimeoutSeconds refuse with zero signatures", async () => {
  // The 402 travels as base64 JSON here, so NaN and ±Infinity cannot be sent
  // (JSON writes them as null, covered by "null"); the seats below take them
  // as objects.
  for (const [name, value] of MALFORMED.filter(([n]) => !["NaN", "Infinity", "-Infinity"].includes(n))) {
    const { state, fetch } = buyerSetup(value === MISSING ? { omitTimeout: true } : { timeout: value });
    await assert.rejects(fetch(URL), (e: unknown) => (e as BuyerFetchBlockedError).reason === MAX_VALIDITY_WINDOW_REFUSED, name);
    assert.equal(state.signs, 0, `${name}: zero signatures`);
    assert.equal(state.preflights, 0, `${name}: zero intel`);
  }
});

/* ------------------------------------------------------------------ */
/* createGuardedX402Fetch seat                                          */
/* ------------------------------------------------------------------ */

test("guarded-x402-fetch: year-long offer refuses before the signer runs", async () => {
  let signs = 0;
  const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload() {
      signs++;
      throw new Error("fake-signer-stop");
    },
  };
  client.register(NETWORK, scheme);
  createGuardedX402Fetch({ client, maxPricePerCall: "0.01", allowedRecipients: [SELLER], twzrd: { disabled: true } });
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 31_536_000 })] };
  await assert.rejects(client.createPaymentPayload(payment), new RegExp(MAX_VALIDITY_WINDOW_REFUSED));
  assert.equal(signs, 0);
});

test("guarded-x402-fetch: every malformed maxTimeoutSeconds refuses with zero signatures, even with the cap raised", async () => {
  for (const [name, value] of MALFORMED) {
    for (const maxValidityWindowSeconds of [undefined, 1e12]) {
      let signs = 0;
      const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
      const scheme: SchemeNetworkClient = {
        scheme: "exact",
        async createPaymentPayload() {
          signs++;
          throw new Error("fake-signer-stop");
        },
      };
      client.register(NETWORK, scheme);
      createGuardedX402Fetch({ client, maxPricePerCall: "0.01", allowedRecipients: [SELLER], twzrd: { disabled: true }, maxValidityWindowSeconds });
      const offer = withTimeout(evmOffer() as unknown as Record<string, unknown>, value) as unknown as PaymentRequirements;
      const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [offer] };
      await assert.rejects(client.createPaymentPayload(payment), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), `${name}, cap ${maxValidityWindowSeconds}`);
      assert.equal(signs, 0, `${name}, cap ${maxValidityWindowSeconds}: zero signatures`);
    }
  }
});

test("guarded-x402-fetch: control, a 60 s offer reaches the signer", async () => {
  let signs = 0;
  const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload() {
      signs++;
      throw new Error("fake-signer-stop");
    },
  };
  client.register(NETWORK, scheme);
  createGuardedX402Fetch({ client, maxPricePerCall: "0.01", allowedRecipients: [SELLER], twzrd: { disabled: true } });
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 60 })] };
  await assert.rejects(client.createPaymentPayload(payment), /fake-signer-stop/);
  assert.equal(signs, 1);
});

test("guarded-x402-fetch: a raised cap reaches the TWZRD evaluator too (evaluator on)", async () => {
  const intel = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    return Response.json({ readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, can_spend: true, recommended_cap_usdc: 1 } });
  }) as typeof fetch;
  for (const [cap, expectSigned] of [[undefined, false], [600, true]] as const) {
    let signs = 0;
    const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
    client.register(NETWORK, {
      scheme: "exact",
      async createPaymentPayload() {
        signs++;
        throw new Error("fake-signer-stop");
      },
    } satisfies SchemeNetworkClient);
    createGuardedX402Fetch({
      client, maxPricePerCall: "0.01", allowedRecipients: [SELLER], twzrd: { fetch: intel },
      ...(cap === undefined ? {} : { maxValidityWindowSeconds: cap }),
    });
    const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 600 })] };
    await assert.rejects(client.createPaymentPayload(payment), expectSigned ? /fake-signer-stop/ : /max_validity_window_refused/, `cap ${cap}`);
    assert.equal(signs, expectSigned ? 1 : 0, `cap ${cap}`);
  }
});

/* ------------------------------------------------------------------ */
/* Official-client hook seat (installTwzrdX402ClientHook)               */
/* ------------------------------------------------------------------ */

function mockClient() {
  let hook: ((ctx: BeforePaymentCreationContext) => Promise<BeforePaymentCreationResult>) | undefined;
  const client: X402ClientLike = {
    onBeforePaymentCreation(h) {
      hook = h;
      return client;
    },
  };
  return {
    client,
    async fire(ctx: BeforePaymentCreationContext): Promise<BeforePaymentCreationResult> {
      if (!hook) throw new Error("hook not installed");
      return hook(ctx);
    },
  };
}

test("official-client hook: year-long offer aborts with max_validity_window_refused, no intel", async () => {
  const { client, fire } = mockClient();
  let decisions = 0;
  installTwzrdX402ClientHook(client, {
    fetch: (async () => {
      throw new Error("intel must not be called");
    }) as typeof fetch,
    onDecision: () => {
      decisions++;
    },
  });
  const result = await fire({ selectedRequirements: evmOffer({ maxTimeoutSeconds: 31_536_000 }) });
  assert.ok(result && "abort" in result && result.abort === true);
  assert.match(String((result as { reason: string }).reason), new RegExp(MAX_VALIDITY_WINDOW_REFUSED));
  assert.equal(decisions, 1);
});

test("official-client hook on a real x402Client: every malformed maxTimeoutSeconds refuses with zero signatures and zero intel", async () => {
  for (const [name, value] of MALFORMED) {
    let signs = 0;
    let intel = 0;
    const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
    const scheme: SchemeNetworkClient = {
      scheme: "exact",
      async createPaymentPayload() {
        signs++;
        throw new Error("fake-signer-stop");
      },
    };
    client.register(NETWORK, scheme);
    installTwzrdX402ClientHook(client as unknown as X402ClientLike, {
      fetch: (async () => {
        intel++;
        throw new Error("intel must not be called");
      }) as typeof fetch,
    });
    const offer = withTimeout(evmOffer() as unknown as Record<string, unknown>, value) as unknown as PaymentRequirements;
    const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [offer] };
    await assert.rejects(client.createPaymentPayload(payment), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), name);
    assert.equal(signs, 0, `${name}: zero signatures`);
    assert.equal(intel, 0, `${name}: zero intel`);
  }
});

test("official-client hook: a one-year offer on every non-Solana network aborts before intel; Solana is left to the other rules", async () => {
  for (const network of CAPPED_NETWORKS) {
    const { client, fire } = mockClient();
    let intel = 0;
    installTwzrdX402ClientHook(client, {
      unsupportedNetworkMode: "observe",
      fetch: (async () => {
        intel++;
        throw new Error("intel must not be called");
      }) as typeof fetch,
    });
    const result = await fire({ selectedRequirements: evmOffer({ network, maxTimeoutSeconds: 31_536_000 }) });
    assert.ok(result && "abort" in result && result.abort === true, `${network} aborts`);
    assert.match(String((result as { reason: string }).reason), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), network);
    assert.equal(intel, 0, `${network}: zero intel`);
  }
  for (const network of SOLANA_LOOKALIKES) {
    const { client, fire } = mockClient();
    let intel = 0;
    installTwzrdX402ClientHook(client, {
      unsupportedNetworkMode: "observe",
      fetch: (async () => {
        intel++;
        throw new Error("intel must not be called");
      }) as typeof fetch,
    });
    const result = await fire({ selectedRequirements: evmOffer({ network, maxTimeoutSeconds: 31_536_000 }) });
    assert.ok(result && "abort" in result && result.abort === true, `${JSON.stringify(network)} aborts`);
    assert.match(String((result as { reason: string }).reason), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), JSON.stringify(network));
    assert.equal(intel, 0, `${JSON.stringify(network)}: zero intel`);
  }
  for (const network of UNCAPPED_SOLANA) {
    const { client, fire } = mockClient();
    installTwzrdX402ClientHook(client, {
      unsupportedNetworkMode: "observe",
      fetch: (async () => {
        throw new Error("intel down");
      }) as typeof fetch,
    });
    const result = await fire({
      selectedRequirements: { scheme: "exact", network, asset: SOL_USDC, amount: "5000", payTo: SOL_SELLER, maxTimeoutSeconds: 31_536_000 },
    });
    // Whatever else decides (here: intel is down, so it fails closed), the cap does not.
    assert.doesNotMatch(String((result as { reason?: string } | undefined)?.reason ?? ""), new RegExp(MAX_VALIDITY_WINDOW_REFUSED), network);
  }
});

/**
 * Intel that allows the seller and reports no wash, counting its calls. With
 * it, only the validity-window check can refuse a one-year offer: each test
 * below fails when its seat's check is removed.
 */
function allowIntel() {
  const state = { calls: 0 };
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    state.calls++;
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    return Response.json({ readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, can_spend: true, recommended_cap_usdc: 1 } });
  }) as typeof globalThis.fetch;
  return { state, fetch };
}

/** A real x402Client whose one scheme counts signatures, with the pay-kit hook on it. */
function payKitClient(intel: typeof fetch) {
  const state = { signs: 0 };
  const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
  client.register(NETWORK, {
    scheme: "exact",
    async createPaymentPayload() {
      state.signs++;
      return { x402Version: 2, payload: { fixture: true } };
    },
  } satisfies SchemeNetworkClient);
  (client as unknown as X402ClientLike).onBeforePaymentCreation(createTwzrdPayKitBeforePaymentHook({ fetch: intel }));
  return { state, client };
}

test("createTwzrdPayKitBeforePaymentHook: a one-year offer aborts with intel allowing; the signer never runs", async () => {
  const intel = allowIntel();
  const { state, client } = payKitClient(intel.fetch);
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 31_536_000 })] };
  await assert.rejects(client.createPaymentPayload(payment), new RegExp(MAX_VALIDITY_WINDOW_REFUSED));
  assert.equal(state.signs, 0, "zero signatures");
  assert.equal(intel.state.calls, 0, "refused before intel");
});

test("createTwzrdPayKitBeforePaymentHook: control, a 60 s offer clears intel and is signed", async () => {
  const intel = allowIntel();
  const { state, client } = payKitClient(intel.fetch);
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 60 })] };
  await client.createPaymentPayload(payment);
  assert.equal(state.signs, 1);
  assert.ok(intel.state.calls > 0, "intel was asked and allowed");
});

/**
 * The x402-solana `beforePayment` seat, fed an EVM-style requirement: the
 * stand-in client signs only when the hook does not abort.
 */
async function solanaSeatPays(requirements: Record<string, unknown>, intel: typeof fetch) {
  const hook = createTwzrdBeforePaymentHook({ fetch: intel });
  const result = await hook(requirements as Parameters<typeof hook>[0], { requestUrl: URL });
  const aborted = result !== undefined && "abort" in result && result.abort === true;
  return { signs: aborted ? 0 : 1, reason: aborted ? String((result as { reason: string }).reason) : undefined };
}

test("createTwzrdBeforePaymentHook (x402-solana): a one-year EVM requirement aborts with intel allowing; the signer never runs", async () => {
  const intel = allowIntel();
  const { signs, reason } = await solanaSeatPays(evmOffer({ maxTimeoutSeconds: 31_536_000 }) as unknown as Record<string, unknown>, intel.fetch);
  assert.equal(signs, 0, "zero signatures");
  assert.match(String(reason), new RegExp(MAX_VALIDITY_WINDOW_REFUSED));
  assert.equal(intel.state.calls, 0, "refused before intel");
});

test("createTwzrdBeforePaymentHook (x402-solana): control, a 60 s EVM requirement clears intel and is signed", async () => {
  const intel = allowIntel();
  const { signs, reason } = await solanaSeatPays(evmOffer({ maxTimeoutSeconds: 60 }) as unknown as Record<string, unknown>, intel.fetch);
  assert.equal(reason, undefined);
  assert.equal(signs, 1);
  assert.ok(intel.state.calls > 0, "intel was asked and allowed");
});

/* ------------------------------------------------------------------ */
/* safeFetch seat                                                       */
/* ------------------------------------------------------------------ */

test("safeFetch: year-long offer blocks before intel and before the payer", async () => {
  const payment: PaymentRequired = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds: 31_536_000 })] };
  const calls: string[] = [];
  const transport: typeof fetch = async (input) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify(payment), { status: 402, headers: { "content-type": "application/json" } });
  };
  const result = await safeFetch({ url: URL, fetch: transport, preflightOnly: true });
  assert.equal(result.phase, "blocked");
  assert.equal(result.error, MAX_VALIDITY_WINDOW_REFUSED);
  assert.ok(calls.every((u) => !u.includes("/v1/intel")), `no intel call expected, saw ${calls.join(",")}`);
});

test("safeFetch: a year-long alternate offer refuses too", async () => {
  const honest = { scheme: "exact", network: NETWORK, asset: USDC, amount: "5000", payTo: SELLER, maxTimeoutSeconds: 60, extra: {} };
  const yearAlt = { scheme: "exact", network: NETWORK, asset: USDC, amount: "5001", payTo: SELLER, maxTimeoutSeconds: 31_536_000, extra: {} };
  const payment = { x402Version: 2, resource: { url: URL }, accepts: [honest, yearAlt] };
  const transport: typeof fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    if (url.includes("/v1/intel")) {
      return Response.json({ readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, recommended_cap_usdc: 1 } });
    }
    return new Response(JSON.stringify(payment), { status: 402, headers: { "content-type": "application/json" } });
  };
  const result = await safeFetch({ url: URL, fetch: transport, preflightOnly: true });
  assert.equal(result.phase, "blocked");
  assert.match(String(result.error), new RegExp(MAX_VALIDITY_WINDOW_REFUSED));
});

/* ------------------------------------------------------------------ */
/* MCP hook seat (via the resolved config)                              */
/* ------------------------------------------------------------------ */

/** The MCP seat: the stand-in client signs only when the hook returns true. */
async function mcpSeatPays(maxTimeoutSeconds: number, intel: typeof fetch) {
  const req = {
    accepts: [evmOffer({ maxTimeoutSeconds }) as unknown as Record<string, unknown>],
    context: { toolName: "surf.market.price" },
  };
  const decision = await twzrdOnPaymentRequested(req, resolveConfig({ fetch: intel }));
  return { decision, signs: decision ? 1 : 0 };
}

test("MCP hook: year-long EVM offer is denied", async () => {
  // Intel allows the seller, so only the validity window can deny it.
  const intel = allowIntel();
  const { decision, signs } = await mcpSeatPays(31_536_000, intel.fetch);
  assert.equal(decision, false);
  assert.equal(signs, 0, "zero signatures");
  assert.equal(intel.state.calls, 0, "denied before intel");
});

test("MCP hook: control, a 60 s EVM offer is allowed by the same intel", async () => {
  const intel = allowIntel();
  const { decision, signs } = await mcpSeatPays(60, intel.fetch);
  assert.equal(decision, true);
  assert.equal(signs, 1);
  assert.ok(intel.state.calls > 0, "intel was asked and allowed");
});

/* ------------------------------------------------------------------ */
/* wrapFetchWithTwzrdGate seat (via firstRefusedOffer)                  */
/* ------------------------------------------------------------------ */

/** wrapFetchWithTwzrdGate returns an approved 402 to its caller, which then pays: count that. */
async function wrapSeatPays(maxTimeoutSeconds: number, intel: typeof fetch) {
  const payment = { x402Version: 2, resource: { url: URL }, accepts: [evmOffer({ maxTimeoutSeconds })] };
  const inner = (async () =>
    new Response(JSON.stringify(payment), { status: 402, headers: { "content-type": "application/json" } })) as typeof fetch;
  const gated = wrapFetchWithTwzrdGate(inner, resolveConfig({ fetch: intel }));
  const resp = await gated(URL);
  return { status: resp.status, signs: resp.status === 402 ? 1 : 0 };
}

test("wrapFetchWithTwzrdGate: a one-year offer is blocked with intel allowing; the caller never pays", async () => {
  const intel = allowIntel();
  let signs = 0;
  await assert.rejects(
    wrapSeatPays(31_536_000, intel.fetch).then((r) => {
      signs += r.signs;
    }),
    new RegExp(MAX_VALIDITY_WINDOW_REFUSED),
  );
  assert.equal(signs, 0, "zero signatures");
  assert.equal(intel.state.calls, 0, "blocked before intel");
});

test("wrapFetchWithTwzrdGate: control, a 60 s offer clears intel and goes back to the caller to pay", async () => {
  const intel = allowIntel();
  const { status, signs } = await wrapSeatPays(60, intel.fetch);
  assert.equal(status, 402);
  assert.equal(signs, 1);
  assert.ok(intel.state.calls > 0, "intel was asked and allowed");
});

/* ------------------------------------------------------------------ */
/* createTwzrdPayingFetch, createTwzrdPolicyFetch, withTwzrdGuard        */
/* ------------------------------------------------------------------ */

const YEAR = 31_536_000;
const json402 = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json" } });
const challengeOf = (offers: ReadonlyArray<Record<string, unknown>>) => ({ x402Version: 2, resource: { url: URL }, accepts: offers });
const offerRecord = (o: Parameters<typeof evmOffer>[0] = {}) => evmOffer(o) as unknown as Record<string, unknown>;
const ALT_SELLER = "0x2222222222222222222222222222222222222222";

/**
 * A seller that answers 402 with `offers` until a paid retry carries
 * `x-payment`, and a wallet (wrapPay) that counts each signature it would
 * make: it signs only after the gate hands the 402 over.
 */
function wrapPaySetup(offers: ReadonlyArray<Record<string, unknown>>) {
  const state = { signs: 0, paidLeg: 0, intel: 0, audits: 0 };
  const rawFetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (new Headers(init?.headers).has("x-payment")) {
      state.paidLeg++;
      return Response.json({ ok: true });
    }
    return json402(challengeOf(offers));
  }) as typeof fetch;
  const card = (async () => {
    state.intel++;
    return Response.json({ wash_flagged: false, wash_confidence: "full" });
  }) as typeof fetch;
  const wrapPay = (guarded: typeof fetch): typeof fetch => async (input, init) => {
    const r = await guarded(input, init);
    if (r.status !== 402) return r;
    state.signs++;
    return guarded(input, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), "x-payment": "stub" } });
  };
  return { state, rawFetch, card, wrapPay };
}

function payingFetchFor(offers: ReadonlyArray<Record<string, unknown>>, maxValidityWindowSeconds?: number) {
  const s = wrapPaySetup(offers);
  const pf = createTwzrdPayingFetch({
    fetch: s.card,
    rawFetch: s.rawFetch,
    wrapPay: s.wrapPay,
    deliveryCapture: false,
    ...(maxValidityWindowSeconds === undefined ? {} : { maxValidityWindowSeconds }),
  });
  return { ...s, pf };
}

function policyFetchFor(offers: ReadonlyArray<Record<string, unknown>>, maxValidityWindowSeconds?: number) {
  const s = wrapPaySetup(offers);
  const pf = createTwzrdPolicyFetch({
    signer: createLocalDecisionSigner({ keyId: "max-validity-test" }),
    fetch: s.card,
    rawFetch: s.rawFetch,
    wrapPay: s.wrapPay,
    ledger: createMemorySpendLedger(),
    onAudit: () => {
      s.state.audits++;
    },
    deliveryCapture: false,
    ...(maxValidityWindowSeconds === undefined ? {} : { maxValidityWindowSeconds }),
  });
  return { ...s, pf };
}

const isWindowAbort = (err: unknown) =>
  err instanceof TwzrdWashAbortError && err.message.includes(MAX_VALIDITY_WINDOW_REFUSED);

test("createTwzrdPayingFetch: a one-year offer aborts before the card lookup; the wallet never signs", async () => {
  const { pf, state } = payingFetchFor([offerRecord({ maxTimeoutSeconds: YEAR })]);
  await assert.rejects(pf(URL), isWindowAbort);
  assert.equal(state.signs, 0, "zero signatures");
  assert.equal(state.paidLeg, 0, "no paid retry");
  assert.equal(state.intel, 0, "refused before any card lookup");
});

test("createTwzrdPayingFetch: every offer is checked, and every malformed window refuses with zero signatures", async () => {
  const mixed = payingFetchFor([
    offerRecord({ maxTimeoutSeconds: 60 }),
    offerRecord({ payTo: ALT_SELLER, amount: "5001", maxTimeoutSeconds: YEAR }),
  ]);
  await assert.rejects(mixed.pf(URL), isWindowAbort, "a one-year second offer");
  assert.equal(mixed.state.signs, 0);
  assert.equal(mixed.state.intel, 0);
  for (const [name, value] of MALFORMED) {
    const { pf, state } = payingFetchFor([withTimeout(offerRecord(), value)], 1e12);
    await assert.rejects(pf(URL), isWindowAbort, name);
    assert.equal(state.signs, 0, `${name}: zero signatures`);
  }
});

test("createTwzrdPayingFetch: control, a 60 s offer is handed to the wallet and paid", async () => {
  const { pf, state } = payingFetchFor([offerRecord({ maxTimeoutSeconds: 60 })]);
  const resp = await pf(URL);
  assert.equal(resp.status, 200);
  assert.equal(state.signs, 1);
  assert.equal(state.paidLeg, 1);
});

test("createTwzrdPayingFetch: maxValidityWindowSeconds raises the cap and is validated at construction", async () => {
  const atDefault = payingFetchFor([offerRecord({ maxTimeoutSeconds: 600 })]);
  await assert.rejects(atDefault.pf(URL), isWindowAbort, "600 s refuses at the 300 s default");
  assert.equal(atDefault.state.signs, 0);
  const raised = payingFetchFor([offerRecord({ maxTimeoutSeconds: 600 })], 600);
  assert.equal((await raised.pf(URL)).status, 200);
  assert.equal(raised.state.signs, 1);
  assert.throws(() => payingFetchFor([offerRecord()], 0), /positive integer/);
});

test("createTwzrdPolicyFetch: a one-year offer refuses before the policy runs; the wallet never signs", async () => {
  const { pf, state } = policyFetchFor([offerRecord({ maxTimeoutSeconds: YEAR })]);
  await assert.rejects(pf(URL), isWindowAbort);
  assert.equal(state.signs, 0, "zero signatures");
  assert.equal(state.paidLeg, 0, "no paid retry");
  assert.equal(state.audits, 0, "evaluateIntent never ran");
});

test("createTwzrdPolicyFetch: a one-year second offer refuses too, and a raised cap is read", async () => {
  const mixed = policyFetchFor([
    offerRecord({ maxTimeoutSeconds: 60 }),
    offerRecord({ payTo: ALT_SELLER, amount: "5001", maxTimeoutSeconds: YEAR }),
  ]);
  await assert.rejects(mixed.pf(URL), isWindowAbort);
  assert.equal(mixed.state.signs, 0);
  assert.equal(mixed.state.audits, 0);
  const raised = policyFetchFor([offerRecord({ maxTimeoutSeconds: 600 })], 600);
  assert.equal((await raised.pf(URL)).status, 200);
  assert.equal(raised.state.signs, 1);
});

test("createTwzrdPolicyFetch: control, a 60 s offer clears the policy and is paid", async () => {
  const { pf, state } = policyFetchFor([offerRecord({ maxTimeoutSeconds: 60 })]);
  const resp = await pf(URL);
  assert.equal(resp.status, 200);
  assert.equal(state.signs, 1);
  assert.equal(state.audits, 1, "the policy decided the one offer");
});

/**
 * withTwzrdGuard hands an approved 402 back to its caller, who signs. `pay`
 * stands in for that caller and counts a signature for each 402 it receives.
 * `via` picks where the challenge travels: the JSON body, or the x402 v2
 * PAYMENT-REQUIRED header.
 */
function guardFor(
  offers: ReadonlyArray<Record<string, unknown>>,
  via: "body" | "header",
  opts: { maxValidityWindowSeconds?: number } = {},
) {
  const state = { signs: 0, intel: 0 };
  const challenge = challengeOf(offers);
  const merchant = (async () =>
    via === "body"
      ? json402(challenge)
      : new Response(null, {
        status: 402,
        headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64") },
      })) as unknown as typeof fetch;
  const intel = (async (input: Parameters<typeof fetch>[0]) => {
    state.intel++;
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/v1/intel/merchant_card/")) return Response.json({ wash_flagged: false, wash_confidence: "full" });
    return Response.json({
      readiness_card: { decision: "allow", trust_score: 90, seller_wallet: SELLER, can_spend: true, recommended_cap_usdc: 1 },
    });
  }) as typeof fetch;
  const guarded = withTwzrdGuard(merchant, { fetch: intel, ...opts });
  const pay = async () => {
    const r = await guarded(URL);
    if (r.status === 402) state.signs++;
    return r;
  };
  return { state, pay };
}

test("withTwzrdGuard: a one-year first offer refuses before intel, from the body and from the header", async () => {
  for (const via of ["body", "header"] as const) {
    const { state, pay } = guardFor([offerRecord({ maxTimeoutSeconds: YEAR })], via);
    await assert.rejects(pay(), /payment blocked: max_validity_window_refused/, via);
    assert.equal(state.signs, 0, `${via}: zero signatures`);
    assert.equal(state.intel, 0, `${via}: refused before intel`);
  }
});

test("withTwzrdGuard: a one-year offer refuses in either position", async () => {
  for (const via of ["body", "header"] as const) {
    // First position: the new check (firstRefusedOffer skips the first offer).
    const first = guardFor([offerRecord({ maxTimeoutSeconds: YEAR }), offerRecord({ payTo: ALT_SELLER, amount: "5001" })], via);
    await assert.rejects(first.pay(), /max_validity_window_refused/, `${via}: first`);
    assert.equal(first.state.signs, 0);
    assert.equal(first.state.intel, 0);
    // Second position: firstRefusedOffer.
    const second = guardFor([offerRecord(), offerRecord({ payTo: ALT_SELLER, amount: "5001", maxTimeoutSeconds: YEAR })], via);
    await assert.rejects(second.pay(), /max_validity_window_refused/, `${via}: second`);
    assert.equal(second.state.signs, 0);
  }
});

test("withTwzrdGuard: every malformed first-offer window refuses with zero signatures", async () => {
  for (const [name, value] of MALFORMED) {
    const { state, pay } = guardFor([withTimeout(offerRecord(), value)], "body", { maxValidityWindowSeconds: 1_000_000 });
    await assert.rejects(pay(), /max_validity_window_refused/, name);
    assert.equal(state.signs, 0, `${name}: zero signatures`);
    assert.equal(state.intel, 0, `${name}: zero intel`);
  }
});

test("withTwzrdGuard: control, a 60 s offer passes to the payer from the body and from the header", async () => {
  for (const via of ["body", "header"] as const) {
    const { state, pay } = guardFor([offerRecord({ maxTimeoutSeconds: 60 })], via);
    const resp = await pay();
    assert.equal(resp.status, 402, via);
    assert.equal(state.signs, 1, `${via}: handed to the payer`);
  }
});

test("withTwzrdGuard: with the cap raised to 600 a 600 s offer passes; at the default it refuses", async () => {
  for (const via of ["body", "header"] as const) {
    const atDefault = guardFor([offerRecord({ maxTimeoutSeconds: 600 })], via);
    await assert.rejects(atDefault.pay(), /max_validity_window_refused/, `${via}: default`);
    assert.equal(atDefault.state.signs, 0);
    const raised = guardFor([offerRecord({ maxTimeoutSeconds: 600 })], via, { maxValidityWindowSeconds: 600 });
    assert.equal((await raised.pay()).status, 402, `${via}: raised`);
    assert.equal(raised.state.signs, 1, `${via}: handed to the payer`);
    // The raised value reaches the other offers' check as well (resolveConfig).
    const two = guardFor(
      [offerRecord({ maxTimeoutSeconds: 600 }), offerRecord({ payTo: ALT_SELLER, amount: "5001", maxTimeoutSeconds: 600 })],
      via,
      { maxValidityWindowSeconds: 600 },
    );
    assert.equal((await two.pay()).status, 402, `${via}: two 600 s offers`);
    assert.equal(two.state.signs, 1);
  }
});
