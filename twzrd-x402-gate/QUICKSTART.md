# Quickstart: refuse before signing

`createBuyerFetch` and `twzrd-buyer-demo` ship in `twzrd-x402-gate@0.34.1`. The offline demo
runs without spending. A configured paying client can spend within its policy.

## 1. Run one blocked payment

In an ESM project:

```bash
npm install twzrd-x402-gate@0.34.1 @x402/core @x402/fetch
npx --no-install twzrd-buyer-demo
```

Or from a clone of this repository:

```bash
npm ci
npm run build
npm run buyer-demo --workspace=twzrd-x402-gate
```

The real x402 client receives a synthetic quote for 0.05 USDC. The wrapper's
cap is 0.001 USDC. It refuses before the fixture signer is invoked and writes
the decision to `.twzrd/demo-decisions.jsonl` in the package directory:

```json
{"mode":"offline_fixture","decision":"block","reason":"price_cap_exceeded","signer_invocations":0,"paid_requests":0,"usdc_spent":0}
```

No wallet, network, signup or API key is needed. This is a fixture run, not
evidence of an outside agent or a live payment.

## 2. Wrap your configured client

Your agent supplies its existing official `x402Client` with a payment scheme
and signer registered. Solana clients additionally install `@x402/svm`; Base
clients use `@x402/evm`. Configure that dedicated client before wrapping it.

```js
import { createBuyerFetch } from "twzrd-x402-gate";

const guardedFetch = createBuyerFetch({
  client,
  maxPricePerCall: "0.01",
  allowedRecipients: [sellerPayTo],
  hourlyBudgetCap: "1.00",
  decisionFile: ".twzrd/decisions.jsonl",
  spendLedgerFile: ".twzrd/spend.jsonl",
});

const response = await guardedFetch(resourceUrl);
```

`createBuyerFetch` requires both the cap and the allowlist: it throws a
`TypeError` without `maxPricePerCall` or `allowedRecipients`. An empty allowlist
denies every payment. Other entry points keep their own defaults; see
[Which entry point?](./README.md#which-entry-point).
Use the selected quote's recipient; do not infer a wallet from a hostname.
Calls over the cap, unlisted recipients, preflight blocks and check outages
throw `BuyerFetchBlockedError`; its `reason` is a stable machine-readable code.
Legacy bypass environment variables do not disable this entry point.

Decisions are written locally and flushed before signing. Only origin,
recipient, network and amount are retained, alongside outcome and reason.
No decision is uploaded. The free intelligence requests still send seller,
resource and price to intel. The spend file counts authorized attempts, not
settlement; signer failures conservatively retain budget. Files must have one
process owner. No paid score, receipt or delivery observation is requested.

Optional `/quick` is a 0.001-USDC unsigned Solana seller score. Optional `/trust`
is a 0.05-USDC signed V7 receipt of that score. Neither verifies a supplier's
GPU work or a model's output.

See [the package README](./README.md) for the supported networks, ledger scope,
client ownership and error details. A packaged demo or download is not outside
adoption; that needs evidence from an independent installed payment path.

## 3. Test an unpublished build

To try a change before it reaches npm, pack from this checkout's
`twzrd-x402-gate/` directory:

```bash
npm pack --ignore-scripts
```

`npm pack` prints the tarball name (`twzrd-x402-gate-<version>.tgz`, the
version in this checkout's `package.json`). In a separate consumer directory,
install that file and the peers:

```bash
npm install /path/to/twzrd-x402-gate-<version>.tgz @x402/core @x402/fetch
npx twzrd-buyer-demo
```

For application code use ESM (`.mjs` or `"type": "module"`). The package does
not silently install the optional payment peers or configure a wallet.

<details>
<summary>Existing client hooks and their legacy configuration (sections 4 to 11)</summary>

Refuses payment to a wash-flagged merchant **before your wallet signs**. Free intel, no
API key, no signup, no config — these older hooks accept `TWZRD_*` overrides. If intel
is unreachable the gate never *invents* a wash flag. A failed preflight, or a merchant_card
outage on a scored path, blocks by default (`TWZRD_FAIL_OPEN=true` to allow). A reachable
card with no wash signal still proceeds.

**Pin:** `twzrd-x402-gate@0.34.1` + stock PayAI client `x402-solana@3.0.1` (official
`beforePayment` seat). `@x402/core` Path E remains supported; refuse script is fallback.

## 4. Stock PayAI client (default seat — copy-paste)

```bash
npm install twzrd-x402-gate@0.34.1 x402-solana@3.0.1
```

> **ESM-only.** The package ships `import` conditions only — a CommonJS
> `require()` (e.g. a default `npm init -y` project without `"type": "module"`)
> fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Set `"type": "module"` in your
> package.json, use `.mjs`, or bundle ESM.

```typescript
import { createX402Client } from "x402-solana";
import { createTwzrdBeforePaymentHook } from "twzrd-x402-gate";

const client = createX402Client({
  wallet,
  network: "solana",
  beforePayment: createTwzrdBeforePaymentHook({ refuseWashFlagged: true }),
});
```

Equivalent: `beforePayment: installTwzrdAutoGate("x402-solana", { refuseWashFlagged: true })`.
Then: `await client.fetch("https://merchant.example/paid");`

## 5. Official `@x402/core` client (Path E)

```bash
npm install twzrd-x402-gate@0.34.1 @x402/core @x402/fetch @x402/svm
```

```typescript
import { x402Client } from "@x402/core/client";
import { installTwzrdAutoGate } from "twzrd-x402-gate";

const client = new x402Client();
// refuseWashFlagged defaults true; gateOnCanSpend stays false unless you opt in
installTwzrdAutoGate(client, { refuseWashFlagged: true });
// then register schemes + wrapFetchWithPayment as usual
```

## 6. PayKit (`createPayKitClient`) — Foundation #303

PayKit callers pass TWZRD as `onBeforeX402PaymentCreation`. No TWZRD branding
inside pay-kit itself. The option is on `solana-foundation/pay-kit#303` (and the
`twzrd-sol` fork); until Foundation merges, use the fork or wait.

```typescript
import { createPayKitClient } from "@solana/pay-kit";
import { createTwzrdPayKitBeforePaymentHook } from "twzrd-x402-gate";

const client = await createPayKitClient({
  accept: ["x402"],
  onBeforeX402PaymentCreation: createTwzrdPayKitBeforePaymentHook({
    refuseWashFlagged: true,
  }),
  rpcUrl,
  signer,
});
```

Equivalent: `onBeforeX402PaymentCreation: installTwzrdAutoGate("pay-kit", { refuseWashFlagged: true })`.
The hook is the official `@x402/core` context shape (same evaluator as Path E).
`@solana/pay-kit` is optional — this package does not hard-depend on it.
`createTwzrdPayKitBeforePaymentHook` does not read `TWZRD_AUTO_GATE` or
`TWZRD_GATE_ENABLED`. `installTwzrdAutoGate("pay-kit", opts)` is the seat that
reads that kill switch per call and then calls the factory. You cannot
`installTwzrdAutoGate(client)` after `createPayKitClient` — PayKit only accepts
the hook at construction.

## 7. Cold-start a foreign diet (0 USDC)

```bash
npx twzrd-cold-start
# policy.json: default-deny allowlist of foreign 402 hosts
# signer_invocation_count: 0, usdc_spent: 0
```

Probes a pinned foreign GET 402 diet (not `*.twzrd`), scores each `payTo` with
`evaluate_x402_resource` (wash refuse), writes `policy.json`, hops once from
the resource join. Does not spend. `--spend` is refused. Seat AutoGate on the
payer with
`beforePayment: installTwzrdAutoGate("x402-solana", { refuseWashFlagged: true })`
using that policy as the host allowlist. Live proof (needs egress):
`npm run cold-start-live`.

## 8. Prove it blocked something (spends nothing)

Refusal check from this package. It spends nothing and does not call the
signer. Needs a prior **repo-root** `npm ci` and `npm run build`; do not
`npm ci` in this directory:

```bash
npm run gate-eval-refuse
# signer_invocation_count: 0, usdc_spent: 0
```

Optional seat proofs (live intel; the clean-fixture leg can exit 2 when
`CLEAN_PAYTO` is wash-flagged. That is not the first check.):

```bash
# Stock-client seat proof (beforePayment). Needs x402-solana@3.0.1.
# Harness fallback runs without it but does not clear closure.
npm run x402-solana-before-payment-proof
# writes block-proof-<run_id>.json — hook: beforePayment

# @x402/core Path E proof (onBeforePaymentCreation)
npm run autogate-block-proof

# PayKit seat (fake createPayKitClient — no unpublished @solana/pay-kit)
npm run pay-kit-before-payment
```

That JSON is your receipt: a bad merchant intercepted with 0 USDC at risk.

Both proofs resolve their bad-seller fixture live: a `wash_flagged` merchant when
one is available, else a live `decision=block` seller (the wash overlay is
corpus-derived and drifts). The proof's public abort reason differs by basis:
`TWZRD_TRUST_GATE_BLOCK: wash_flagged` (wash) vs
`TWZRD_TRUST_GATE_BLOCK: decision_block` (readiness decision). The raw hook
abort string is prefixed `[twzrd]` — treat any reason matching
`TWZRD_TRUST_GATE_BLOCK|twzrd_decision_block|twzrd_wash_flagged` as a gate refuse.

**Fallback only:** `npx twzrd-gate-eval-refuse` / `npm run gate-eval-refuse` still works for
CLI smoke, but it is **not** the primary install story — agents that only summarize
`next_action.command` without seating a gate on a signer path never clears W1.

## 9. See your own seat

By default no identifying or attribution headers are sent (data minimization,
not anonymity: Intel can still record client IP). To stamp a seat identity,
pass `identifyingHeaders: true`. To make runs attributable to *you*:

```typescript
createTwzrdBeforePaymentHook({
  refuseWashFlagged: true,
  attribution: { integration: "<your-host-or-project>", runId: "<uuid-per-run>" },
});
```

## 10. Turn on Path A (buyer cash, not the rail)

Refuse stays free until you wire a paying fetch. Then a proceeding `warn`
settles the first paid hop: `GET /v1/intel/quick/{payTo}` at $0.001. Optional
V7 `$0.05` `/trust` stays on material allow or explicit `autoReceipt`.
Facilitator settle hooks stay free.

```typescript
import { wrapFetchWithPayment } from "@x402/svm";

const x402Fetch = wrapFetchWithPayment(fetch, wallet);
createTwzrdBeforePaymentHook({
  refuseWashFlagged: true,
  x402Fetch, // Path A defaults on
  // requireReceipt: false, escalateOnWarn: false  // opt out
});
```

`installTwzrdAutoGate((g) => wrapFetchWithPayment(g, wallet))` auto-wires the
payWrap as `x402Fetch`.

## 11. The only three knobs you need

| Knob | Effect |
|------|--------|
| `TWZRD_AUTO_GATE=0` | Kill switch for `installTwzrdAutoGate` only — that seat proceeds unguarded. `createTwzrdBeforePaymentHook` does not read `TWZRD_AUTO_GATE` or `TWZRD_GATE_ENABLED`, so a direct call still aborts a bad payment. `installTwzrdAutoGate` reads the switch per call on the x402-client / x402-solana / pay-kit / MPP seats before it calls the factory. The fetch (payWrap) seat resolves it once when the fetch is composed — rebuild the fetch to change it. |
| `refuseWashFlagged: false` | Stop refusing wash-flagged merchants (default `true`) |
| `gateOnCanSpend: true` | Opt-in hard cap: also block when `can_spend=false` (default `false`) |

Everything else (thresholds, wash caps, fail posture, settle guard): [README](./README.md).

## What this will NOT do

- **Base mainnet is scored.** Solana mainnet and Base mainnet (`eip155:8453`)
  run the scored preflight. Other EVM networks do not: they get an explicit
  `unknown` unless you set `TWZRD_UNSUPPORTED_NETWORK_MODE=strict`. Observe is
  not a wash bypass — `wash_flagged` still refuses before sign.
- **No delivery guarantee.** It screens the merchant before you pay, nothing after.
- **Not a wallet.** It never holds keys or signs — it only decides if your signer runs.

</details>
