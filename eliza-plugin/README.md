# @wzrd_sol/eliza-plugin

ElizaOS plugin for **TWZRD Agent Intel** — free preflight before x402 spends, optional paid
trust receipts, and offline verification. Default path (0.7+):

```text
seller → preflight → merchant_card → policy → optional V7 trust receipt → sign or refuse
```

The default export registers **intel actions only**. 0.8.0 removed the retired AO/CCM earn actions
(`WZRD_INFER`, `WZRD_REPORT`, `WZRD_EARN`, `WZRD_CLAIM`, `WZRD_REWARDS`) and the `legacyEarnActions` option.

## Buyer sequence (marketplace default)

Before any x402 spend:

1. **Free preflight** - `WZRD_INTEL_PREFLIGHT` / `preSpendGate` - ReadinessCard `allow` / `warn` / `block`
2. **Free merchant_card** - `WZRD_MERCHANT_CARD` (or inside `preSpendGate`) - if `wash_flagged: true`, **do not pay** (default)
3. **Optional paid trust** - `WZRD_INTEL_TRUST` (~0.05 USDC) - full score + **signed V7 receipt**
4. **Offline verify** - `WZRD_VERIFY_RECEIPT` via `twzrd-receipt-verifier`

This plugin exposes **actions + SDK helpers**. The free checks above do not enforce anything by
themselves: an action refuses only its own paid lookup, and nothing here intercepts a signature your
agent makes elsewhere. **`installTwzrdAutoGate` is what enforces.** It guards the raw fetch before your
x402 client's `payWrap` signs, so a payment made through the plugin's paying fetch is checked first
(see [Guard pattern](#guard-pattern-installtwzrdautogate)). A spend path that does not go through that
fetch needs its own gate, such as `preSpendGate` or standalone `twzrd-x402-gate`.

## 3-line quickstart

```typescript
import wzrdPlugin from '@wzrd_sol/eliza-plugin';
const agent = new AgentRuntime({ plugins: [wzrdPlugin] });
// "Preflight seller JUP6Lkb... at 0.25 USDC" -> allow/warn/block, free, no wallet
// "Merchant card for GFpLvoc..." -> wash_flagged refuse default
```

## Install

```bash
npm install @wzrd_sol/eliza-plugin
```

## Which package?

| Package | Role | Auto-gates every payment? |
|---------|------|---------------------------|
| **`@wzrd_sol/eliza-plugin`** (this) | Eliza actions: preflight, merchant_card, paid trust, verify; re-exports SDK `preSpendGate` | No - call-site / LLM actions |
| **`@wzrd_sol/plugin-trustgate`** | Smaller Eliza provider + `canSpendSafely` (preflight only) | No - opt-in `canSpendSafely` |
| **`twzrd-x402-gate`** | Framework-agnostic fetch wrapper (preflight + wash refuse on 402) | Only if you wrap fetch |

## Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `WZRD_INTEL_URL` | No | `https://intel.twzrd.xyz` | Agent Intel API (preflight, merchant_card, trust, verify) |
| `WZRD_INTEL_ALLOW_PAID` | For paid lookups | unset (off) | `true` lets `WZRD_INTEL_TRUST` spend ~0.05 USDC without a per-message `confirm_spend: true` |

## Intel actions (primary)

| Action | Auth/Pay | Description |
|--------|----------|-------------|
| `WZRD_INTEL_PREFLIGHT` | Free | ReadinessCard: `decision`, `trust_score`, `can_spend`, `caveats`, `preflight_id` |
| `WZRD_MERCHANT_CARD` | Free | Graph card: `wash_flagged`, coverage, tier, catalog join; **refuse if wash**; card unavailable = **refuse** (fail-closed) |
| `WZRD_INTEL_TRUST` | x402 (~0.05 USDC) | Paid trust payload + **V7** signed receipt + ERC-8004 `reputation_credential`. Needs `WZRD_INTEL_ALLOW_PAID=true` or `confirm_spend: true`; every refusal returns a zero-spend `twzrd.gate_eval_refuse.v1` record in `data.refuse` |
| `WZRD_VERIFY_RECEIPT` | Free (offline) | Leaf + Ed25519 verify via `twzrd-receipt-verifier`; V7 current, V6 labeled legacy |

### Receipt versions

| Version | Freshness | Notes |
|---------|-----------|-------|
| **V7** (current) | `signed` | `recheck_after_unix`, `staleness_days`, `score_decay_model` are leaf-bound. Claimed only after offline verify returns `valid` on a V7 domain with `freshness_unauthenticated === false`. |
| **V6** (legacy) | `derived_from_timestamp` | Those three fields are advisory. Enforce `max_age_seconds` against signed `timestamp_unix`. |
| **V5** (legacy) | `unauthenticated` | Provenance and freshness are unsigned. |

Classification uses the verifier domain allowlist only. Envelope `version` / `kind` cannot promote a V6 body to V7.

`verifyReceipt` and `getIntelClient().verify` are **synchronous**. They do not accept `fetchPubkey` / `apiBase` (0.6.1 SDK path) and return `receiptVersion` + `freshness` instead of SDK `leafVersion`. Default signing key is `CURRENT_RECEIPT_PUBKEY` (v2). The re-exported SDK `TRUSTED_RECEIPT_PUBKEY` is the same v2 key from 0.10.0 on. The legacy v1 key (`LEGACY_RECEIPT_PUBKEYS[0]` in `@wzrd_sol/sdk`) fails live V7 receipts closed.

### Preflight (free, no wallet)

```typescript
import { intelPreflightAction } from '@wzrd_sol/eliza-plugin';

await intelPreflightAction.handler(runtime, {
  content: {
    seller_wallet: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
    price_usdc: 0.25,
    agent_intent: 'quote preview',
  },
}, state, opts, callback);
```

### Merchant card (free wash / demand-quality gate)

```typescript
import { merchantCardAction, fetchMerchantCard } from '@wzrd_sol/eliza-plugin';

const card = await fetchMerchantCard(sellerPubkey);
if (card?.wash_flagged) return 'refuse dirty pay_to';
```

Catalog enrichment is listing metadata only — never overrides wash.

### Pre-spend gate (programmatic — both free checks)

```typescript
import { preSpendGate, fetchIntelTrust, fetchMerchantCard } from '@wzrd_sol/eliza-plugin';

const gate = await preSpendGate({ seller_wallet: sellerPubkey, price_usdc: 0.25 });
if (!gate.allow) return `Blocked (${gate.decision}): ${gate.reason}`;

const trust = await fetchIntelTrust(sellerPubkey, { fetchImpl: myX402Fetch });
```

**Default:** `refuseWashFlagged: true`. Soft cap: `{ washMaxUsdc: 0.05 }`. Opt out: `{ refuseWashFlagged: false }`.

### Guard pattern: `installTwzrdAutoGate`

```typescript
import wzrdPlugin, { installTwzrdAutoGate } from '@wzrd_sol/eliza-plugin';
import { wrapFetchWithPayment } from '@x402/svm';

installTwzrdAutoGate((guarded) => wrapFetchWithPayment(guarded, buyerWallet));
const agent = new AgentRuntime({ plugins: [wzrdPlugin] });
```

`payWrap` receives the **guarded** fetch. Opt out with `TWZRD_AUTO_GATE=0` or `{ disabled: true }`.
Lookups carry `X-TWZRD-Integration: eliza-plugin/<version>` unless you pass your own `attribution`.

On `twzrd-x402-gate` 0.29.0 the guard refuses each of these before `payWrap` signs (the 0.13 defaults, unchanged since):

| Refused by default | Reason | Opt out (restores the 0.12.5 outcome) |
|---|---|---|
| A merchant card that has not fully answered the wash question, including a wallet intel has never seen | `twzrd_wash_unknown` | `{ refuseWashUnknown: false }` or `TWZRD_REFUSE_WASH_UNKNOWN=0` |
| An evaluated `warn` with no `recommended_cap_usdc`, or at an unknown price | `twzrd_warn_no_cap`, `twzrd_warn_unknown_price` | `{ refuseUncappedWarn: false }` or `TWZRD_REFUSE_UNCAPPED_WARN=0` |
| A seller intel has never evaluated (`score: null` or `null_reason` set), even within its cap | `twzrd_unevaluated_subject_<null_reason>` | `{ refuseUnevaluated: false }` or `TWZRD_REFUSE_UNEVALUATED=0` |

An unreachable card is still an outage, decided by `failOpen`. The env opt-outs also accept
`false`, `no` and `off`; any other value leaves the refusal on.

The guard also refuses a 402 it cannot read the way a pay client does: a `payTo`, `asset` or
`network` that is not a string, or an amount that is an array or an object (`payto_malformed`,
`asset_malformed`, `network_malformed`, `amount_malformed`). These are refused before intel is
asked, and `failOpen` does not open them.

### Paid trust receipt

```typescript
import wzrdPlugin, { setPayingFetch } from '@wzrd_sol/eliza-plugin';
import { createAgentcashFetch } from 'agentcash';

setPayingFetch(createAgentcashFetch({ apiKey: process.env.AGENTCASH_API_KEY }));
const agent = new AgentRuntime({ plugins: [wzrdPlugin] });
// WZRD_INTEL_TRUST (with WZRD_INTEL_ALLOW_PAID=true or confirm_spend: true): free preflight +
// merchant_card, then pays ~$0.05 USDC, returns VC + V7 receipt, then offline-verifies
// before labeling freshness=signed
```

Without a paying fetch, `WZRD_INTEL_TRUST` returns the HTTP 402 requirements.

## 0.10.5 changes

The `@elizaos/core` peer range widens from `^1.0.0` to `^1.0.0 || ^2.0.0`. On 0.10.4, `npm install`
next to `@elizaos/core` 2.x stopped with `ERESOLVE`.

- No source change. The plugin imports only types from `@elizaos/core`.
- Tested on a real `AgentRuntime` of `@elizaos/core` 1.7.2 and 2.0.5: the four actions register,
  and the `installTwzrdAutoGate` guard pays an allow and refuses an unanswered wash question and a
  block before `payWrap` signs. Action handlers were not run end to end on 2.x.
- `@elizaos/core` 2.x needs Node 24 or later. The plugin itself still runs on Node 18 and later
  with `@elizaos/core` 1.x.
- Do not install with `--legacy-peer-deps`: it skips `@solana/web3.js`, a peer of `@wzrd_sol/sdk`,
  and the plugin then fails to load.

## 0.10.4 changes

The `twzrd-x402-gate` pin moves from `0.26.0` to `0.29.0`. npm marks gate 0.26.0 deprecated
(GHSA-6cqg-vwmj-qw2v, fallback routing in `createTwzrdPayingFetch` and `createTwzrdPolicyFetch`),
so installing plugin 0.10.3 prints that warning. This plugin calls neither function: its paying
path is `installTwzrdAutoGate`.

- The pin is exact, so this plugin installs its own copy of the gate: upgrade the plugin.
- The refusal defaults in the table above are unchanged from gate 0.26.0 to 0.29.0. The plugin's
  tests pass on 0.29.0 without a change to any expected outcome.
- One addition on `installTwzrdAutoGate`: when a 402 lists more than one offer, an alternate offer
  priced above the card's recommended cap is refused (`intel_recommended_cap_exceeded`, gate 0.28.0).
- The plugin does not use what gate 0.27.0 to 0.29.0 added: the opt-in fallback route, the
  durable spend ledger of `createBuyerFetch` and `createGuardedX402Fetch` (0.28.x), or the
  `createBuyerFetch` first-buyer opt-in (0.29.0). The gate's CHANGELOG has the full list.
- No other source change. `X-Twzrd-Caller` reads `eliza-plugin/0.10.4@0.29.0`.

## 0.10.3 changes

Security release: the `twzrd-x402-gate` pin moves from `0.20.2` to `0.26.0`. Gate 0.20.2 is inside
GHSA-c24w-mgfj-c8p8 (critical), GHSA-c6g3-6gf7-qc37 and GHSA-c7fj-pv9m-pjq4 (high), and
GHSA-3v2v-wcw4-25q9 (medium). npm marks gate 0.20.2 deprecated, so installing plugin 0.10.2 prints
that warning.

- The pin is exact, so this plugin installs its own copy of the gate. Upgrading `twzrd-x402-gate`
  in your app does not change the copy the plugin calls: upgrade the plugin.
- The move crosses gate 0.21.0 to 0.26.0. On `installTwzrdAutoGate`, each of these could be approved
  on gate 0.20.2 and is now refused before `payWrap` signs:
  - a `PAYMENT-REQUIRED` header that is not canonical base64 (the guard throws
    `payment blocked: undecodable PAYMENT-REQUIRED header`);
  - a `network` that is a non-canonical `eip155:` id such as `eip155:08453` (`network_malformed`);
  - an `auth-capture` offer (`auth_capture_refused`) and a Solana `upto` offer (`svm_upto_refused`);
  - a Circle Gateway batching offer (`extra.name: "GatewayWalletBatched"`) whose `verifyingContract`
    is not a Gateway wallet contract, whose `version` is not `"1"` or `"2"`, or whose
    `maxTimeoutSeconds` is above 8 days or not a non-negative integer
    (`gateway_verifying_contract_refused`, `gateway_version_refused`, `gateway_timeout_refused`);
  - on a chain TWZRD does not score (Arc, Base Sepolia, Polygon and others), in the default
    `observe` mode: a named asset that is not that network's USDC (`twzrd_non_usdc_asset`), an
    unknown price (`twzrd_unscored_price_unknown`), a price above 0.10 USDC per call
    (`twzrd_over_unscored_cap_<price>_gt_<cap>`; `TWZRD_UNSCORED_MAX_USDC` moves the ceiling), and a
    merchant card that does not answer (`twzrd_card_unreachable_fail_closed`, unless `failOpen`).
- The refusal defaults in the table above are unchanged. The gate's CHANGELOG has the full list of
  changes from 0.21.0 to 0.26.0.
- No other source change. `X-Twzrd-Caller` reads `eliza-plugin/0.10.3@0.26.0`.

## 0.10.2 changes

Security release: the `twzrd-x402-gate` pin moves from `0.14.0` to `0.20.2`.

- On gate 0.14.0, `installTwzrdAutoGate` read a 402 field of the wrong type as absent, or coerced
  it, while a pay client uses the raw value. A `payTo` sent as a one-element array was scored as
  the wallet inside it, and an `asset` that was not a string was read as no asset named. The guard
  could approve one payment while the client signed another. Gate 0.20.2 refuses these before
  `payWrap` signs.
- The pin is exact, so this plugin installs its own copy of the gate. Upgrading `twzrd-x402-gate`
  in your app does not change the copy the plugin calls: upgrade the plugin.
- The move crosses gate 0.15.0 to 0.20.2. On `installTwzrdAutoGate` that also means: a Solana
  `exact` offer that carries `extra.splits` is refused (`svm_splits_refused`), a `batch-settlement`
  offer is refused (`batch_settlement_refused`), and a `.kill` or `.pause` file in the gate's state
  directory (`stateDir`, `TWZRD_STATE_DIR`) refuses the payment. A well-formed offer is decided as
  before, and the refusal defaults in the table above are unchanged.
- No other source change. `X-Twzrd-Caller` reads `eliza-plugin/0.10.2@0.20.2`.

## 0.10.1 changes

- `verifyReceipt` and `getIntelClient().verify` report `freshnessUnauthenticated: false` only when the
  verify passes. `twzrd-receipt-verifier` 1.4.4 reports `freshness_unauthenticated: false` for any V7
  domain, even when it rejects the receipt, and 0.10.0 passed that through: a rejected V7 receipt read
  `valid: false` with `freshnessUnauthenticated: false`. `valid` and `freshness` (`unauthenticated`) were
  already correct there; only that flag was wrong.
- Dependency ranges and the `twzrd-x402-gate` `0.14.0` pin are unchanged. `X-Twzrd-Caller` reads
  `eliza-plugin/0.10.1@0.14.0`.

## 0.10.0 changes

- Depends on `@wzrd_sol/sdk` `^0.5.1` (was `^0.4.8`) and on `twzrd-x402-gate` exactly `0.14.0` (was `0.13.1`),
  the first gate release that exports `createDemandDeskWallet`. The guard's refusal defaults are those of
  0.13.1. Fetches this plugin owns stamp `X-Twzrd-Caller: eliza-plugin/<version>@0.14.0`.
- The re-exported `TRUSTED_RECEIPT_PUBKEY` is now the v2 receipt key, equal to `CURRENT_RECEIPT_PUBKEY`.
  It was the v1 key. If you verify old v1-signed receipts, pass `LEGACY_RECEIPT_PUBKEYS[0]` from
  `@wzrd_sol/sdk` explicitly.
- A preflight answer without a known decision is now an error (`preflight_invalid_payload`), not a
  result. `WZRD_INTEL_TRUST` refuses with no spend; SDK 0.4 read such an answer as `warn` and let the
  paid lookup go ahead. `WZRD_INTEL_PREFLIGHT` returns `refuse_pay: true` (`preflight_unavailable`)
  where it used to report the answer as a card. `getIntelClient().preflight` rejects instead of
  resolving.
- No new paid call. SDK 0.5's `preSpendGate` can escalate to the paid quick lookup, but only when
  `escalateAboveUsdc` is set, and this plugin does not set it.
- Adds `createDemandDeskWalletProvider` and `createWzrdPlugin({ walletProvider })`: a guarded
  Demand Desk wallet provider for host spend actions, built on `twzrd-x402-gate`'s
  `createDemandDeskWallet`.

## 0.9.0 changes

- Depends on `twzrd-x402-gate` exactly `0.13.1` (was `0.12.5`). Fetches this plugin owns stamp
  `X-Twzrd-Caller: eliza-plugin/<version>@0.13.1`.
- `installTwzrdAutoGate` now refuses more before your pay client signs: an unanswered wash question,
  an uncapped or unpriced `warn`, and a seller intel has never evaluated. The table under
  [Guard pattern](#guard-pattern-installtwzrdautogate) lists each reason and its opt-out.
- The actions' own checks are unchanged. `WZRD_INTEL_TRUST` still runs the SDK's `preSpendGate`, which
  refuses `wash_flagged: true` and a missing merchant card, and reports incomplete wash coverage
  without refusing it. When the paying fetch comes from `installTwzrdAutoGate`, the paid call itself
  also goes through the guard above.

## 0.8.0 changes (breaking)

- Removed the retired earn actions, `legacyEarnActions`, `wzrdPluginWithLegacyEarn`, `WzrdClient`,
  `getWzrdClient` and `clearClientCache`. The plugin no longer reads `SOLANA_PRIVATE_KEY` or `WZRD_API_URL`.
- `WZRD_INTEL_TRUST` spends only with `WZRD_INTEL_ALLOW_PAID=true` or `confirm_spend: true`.
- `WZRD_MERCHANT_CARD` is fail-closed when the card is unavailable (`refuse_pay: true`).
- A paid trust lookup also refuses, with no spend, when that card lookup does not answer. A card that answers with incomplete wash coverage is reported, not refused (0.9.0 keeps this for the action's own check).
- Depended on `twzrd-x402-gate` exactly `0.12.5`. 0.9.0 moves the pin to `0.13.1`.

## Programmatic SDK usage

```typescript
import {
  intelPreflight,
  fetchIntelTrust,
  fetchMerchantCard,
  verifyReceipt,
  preSpendGate,
  CURRENT_RECEIPT_PUBKEY,
  IntelPaymentRequiredError,
} from '@wzrd_sol/eliza-plugin';
```

## Test (source, not this tarball)

This npm package is a `dist/` artifact. Source and tests live in the
`twzrd-trust` monorepo as `eliza-plugin-source/`:

```bash
cd eliza-plugin-source
npm test
npm run typecheck
```

## Links

- [Agent Intel API](https://intel.twzrd.xyz)
- [API docs / llms.txt](https://intel.twzrd.xyz/llms.txt)
- [x402 gate](https://www.npmjs.com/package/twzrd-x402-gate)
- [plugin-trustgate](https://www.npmjs.com/package/@wzrd_sol/plugin-trustgate)

## License

MIT
