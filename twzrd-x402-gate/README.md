# twzrd-x402-gate

Buyer-side x402 trust gate. Wrap the paying fetch; refuse before the wallet
signs when a quote is over your cap, the recipient is not allowed, or the free
preflight blocks or cannot answer. Keep the reason in a local JSONL file.

This page is the npm landing page. Full integration, refusal codes, networks,
and historical proofs live in the repository:

- [Package reference](./docs/package-reference.md)
- [Historical proofs](./docs/history.md)
- [Changelog](./CHANGELOG.md) · [Quickstart](./QUICKSTART.md) · [Compatibility](./COMPATIBILITY.md)

## Install

```bash
npm install twzrd-x402-gate@0.32.0 @x402/core @x402/fetch
npx --no-install twzrd-buyer-demo
```

From a clone of this repository:

```bash
npm ci
npm run build
npm run buyer-demo --workspace=twzrd-x402-gate
```

The demo runs a real `@x402/fetch` client against a synthetic 402, refuses the
over-cap quote, and writes `.twzrd/demo-decisions.jsonl`. No keys, network
access, or funds. Expected fields:

```json
{"mode":"offline_fixture","decision":"block","reason":"price_cap_exceeded","signer_invocations":0,"paid_requests":0,"usdc_spent":0}
```

## Quickstart

`createBuyerFetch` (since 0.12.3; optional `expectedAmount` since 0.12.4) is
the front door for a new buyer. Pass a dedicated official `x402Client` with
your scheme and signer registered:

```js
import { createBuyerFetch } from "twzrd-x402-gate";

const guardedFetch = createBuyerFetch({
  client,                          // your configured x402Client
  maxPricePerCall: "0.01",         // exact USDC decimal; required
  allowedRecipients: [sellerPayTo],// explicit payTo allowlist; required
  hourlyBudgetCap: "1.00",         // optional rolling cumulative cap
  decisionFile: ".twzrd/decisions.jsonl",
  spendLedgerFile: ".twzrd/spend-v2.jsonl",
});

try {
  const response = await guardedFetch(resourceUrl);
} catch (error) {
  console.error(error.reason ?? error.message);
}
```

Caps and recipients are checked against the selected requirement at
`onBeforePaymentCreation`. Scored networks are Solana mainnet and Base mainnet
(`eip155:8453`); other networks refuse on this seat (`unsupportedNetworkMode: "strict"`).
No paid score or receipt is bought by this wrapper.

Already on an official `x402Client`, PayKit, PayAI `beforePayment`, MPP, or
`@x402/mcp`? Use `installTwzrdAutoGate` — see [Which entry point?](#which-entry-point).
Signing with your own code, without this package: the tested paste-in is in
the [package reference](./docs/package-reference.md#refuse-before-you-sign-without-this-package).

## Which entry point?

| You are… | Use |
|---|---|
| Starting a new integration | `createBuyerFetch` |
| Already using an official `x402Client` | `installTwzrdAutoGate(client)` |
| Using PayKit (`createPayKitClient`) | `installTwzrdAutoGate("pay-kit")` |
| Using PayAI `createX402Client({ beforePayment })` | `installTwzrdAutoGate("x402-solana")` |
| Using MPP (`Mppx.create({ onChallenge })`) | `installTwzrdAutoGate("mpp")` |
| Using the `@x402/mcp` client | `twzrdOnPaymentRequested` |
| Running a router or payment proxy that gates its users' payments | [`routerProfile({ failOpen })`](#router-profile) on a client hook or fetch wrapper |
| Keeping an older integration | `createGuardedX402Fetch`, `withTwzrdGuard`, `wrapFetchWithTwzrdGate`, or `twzrd.safeFetch` |

Seat-specific wiring, spend-ledger scope, Path A paid hops, and quote binding:
[package reference](./docs/package-reference.md#which-entry-point).

## Defaults by entry point

Read from the constructors. "Wash flagged" is `refuseWashFlagged`. From 0.13.0
`refuseWashUnknown` is on wherever the merchant-card check runs, unless that
call passes `refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN` is `0` or
`false`; `createBuyerFetch` pins it on and does not read that env.

| Entry point | Preflight outage | `TWZRD_FAIL_OPEN` | Wash flagged | Unscored network |
|---|---|---|---|---|
| `createBuyerFetch` | fail-closed (`failOpen: false` is passed in) | no | on, and `TWZRD_REFUSE_WASH_FLAGGED` cannot turn it off | strict: refuse |
| `installTwzrdAutoGate(client)`, `"pay-kit"`, `"x402-solana"` | fail-closed | yes | on, unless `TWZRD_REFUSE_WASH_FLAGGED` is `0` or `false` | observe: allow, then the wash check still runs |
| `installTwzrdAutoGate("mpp")` | fail-closed (default seller provider); `intelligenceOptions: { failOpen: true }` opts in | not read | on by default; `intelligence: false` is local policy only, no wash check | unknown cluster refused; `devnet` is a known cluster |
| `twzrdOnPaymentRequested` | fail-closed when called with no config | yes, inside the approval (`resolveConfig()`) | on, unless that env opt-out, when no config is passed | observe |
| `createGuardedX402Fetch` | fail-closed | yes | on, unless that env opt-out | observe |
| `withTwzrdGuard` | fail-closed | yes | on, unless that env opt-out | observe |
| `wrapFetchWithTwzrdGate()` | fail-closed when you pass no config, or pass `resolveConfig()` | yes, unless the config you pass already set `failOpen` | same as the config you pass | observe, unless the config you pass says `strict` |
| `twzrd.safeFetch` | none, unless you pass `preflight` | not read | not applied | no observe/strict mode |

`routerProfile({ failOpen })` is a frozen config, not its own fetch wrapper.
It pins `refuseUnevaluated: false` and `refuseWashUnknown: false` (pay an
unevaluated seller or a 404-unseen card only within a known cap), `failOpen`
as you pass it, and `identifyingHeaders: false`. Findings still refuse
(`decision: "block"`, wash flagged, uncapped warn). Details:
[package reference](./docs/package-reference.md#router-profile-routerprofile).

## Data sent to Intel

Two free calls per payment. This is **data minimization, never anonymity**:
the Intel backend can still record client IP and other request metadata.

### Preflight — `POST /v1/intel/preflight`

Default headers: `content-type: application/json` only. No `x-twzrd-client`,
`x-twzrd-caller`, `x-twzrd-integration`, or `x-twzrd-run-id`.

Body fields the gate sends:

| Field | When |
|---|---|
| `seller_wallet` | the selected `payTo` |
| `resource_url` | the offer URL, when the seat has one |
| `resource_name` | a short label (seat name or URL) |
| `price_usdc` | when the seat parsed a price |
| `chain` | when the seat has a network |
| `agent_intent` | a seat label such as `x402_onBeforePaymentCreation` |
| `buyer_wallet` | **never**, unless the caller set `buyerWallet` |

### Merchant card — `GET /v1/intel/merchant_card/{wallet}?full=true`

Headers: `accept: application/json` only. No `x-twzrd-*` headers, ever.

### Identifying and attribution headers (opt-in only)

| Opt-in | Headers added |
|---|---|
| nothing (the default, including `routerProfile`) | none |
| `identifyingHeaders: true` or `TWZRD_IDENTIFYING_HEADERS=true\|1\|yes\|on` | `X-TWZRD-Client: twzrd-x402-gate/<version>` and `X-Twzrd-Caller: twzrd-x402-gate/<version>` on preflight and on paid `/trust` and `/quick` |
| `attribution: { integration, runId }` or both `TWZRD_ATTRIBUTION_INTEGRATION` and `TWZRD_ATTRIBUTION_RUN_ID` | `X-TWZRD-Integration` / `X-TWZRD-Run-Id` on **preflight only**; `X-Twzrd-Caller` becomes `<integration>@<version>` on preflight and paid hops. Does **not** restore `X-TWZRD-Client` |
| both | Client (package tag) + Integration + Run-Id (preflight) + Caller (`<integration>@<version>`) |

`createBuyerFetch` does not read `TWZRD_IDENTIFYING_HEADERS` or
`TWZRD_ATTRIBUTION_*`. Pass `identifyingHeaders: true` and/or `attribution`
on that constructor. `routerProfile` pins `identifyingHeaders: false`, so a
host env cannot turn the constant client/caller tags back on for that config.

## Router profile

```ts
import { createTwzrdPayKitBeforePaymentHook, routerProfile } from "twzrd-x402-gate";

client.onBeforePaymentCreation(
  createTwzrdPayKitBeforePaymentHook(routerProfile({ failOpen: false })),
);
```

`failOpen` has no default: choose what a 5xx/429/timeout/bad-JSON intel outage
does. HTTP 401/403 on `/merchant_card/` is `twzrd_card_lookup_failed` and
always refuses (`failOpen` does not open it). HTTP 404 stays unseen: pay only
within a known preflight cap, else `twzrd_card_unseen_*`.

| Case | `routerProfile` | Package defaults |
|---|---|---|
| Identifying / attribution headers | omitted unless you pass `attribution` or spread `identifyingHeaders: true` | omitted unless you opt in |
| Merchant card HTTP 401/403 | refuse (`twzrd_card_lookup_failed`) | same |
| Merchant card HTTP 404, price within a known cap | pays | refuses (`twzrd_wash_unknown`) |
| Merchant card HTTP 404, over-cap / no cap / unknown price | refuse (`twzrd_card_unseen_*`) | refuses (`twzrd_wash_unknown`) |
| Seller intel has never evaluated, price at or under the card cap | pays | refuses (`twzrd_unevaluated_subject_*`) |
| Wash flagged | refuses | refuses, unless a soft `washMaxUsdc` is set |

## More docs

| Doc | What it is |
|---|---|
| [docs/package-reference.md](./docs/package-reference.md) | Entry-point wiring, networks, Path A, config table, **every refusal code** (asserted by tests) |
| [docs/history.md](./docs/history.md) | Dated wash-refuse and foreign-wallet proofs (July 2026) |
| [QUICKSTART.md](./QUICKSTART.md) | Runnable buyer-wrapper walkthrough |
| [CHANGELOG.md](./CHANGELOG.md) | Versioning policy: allow/refuse changes ship in a minor only |
| [COMPATIBILITY.md](./COMPATIBILITY.md) | Registry identity and behavioural deltas |
| [Receipt log](https://github.com/twzrd-sol/twzrd-trust/blob/main/docs/transparency-log.md) | twzrd-log-verifier (0.5.0+) |

## License

MIT
