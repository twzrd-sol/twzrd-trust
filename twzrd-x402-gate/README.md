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
npm install twzrd-x402-gate@0.34.0 @x402/core @x402/fetch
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

Already on an official `x402Client`, PayKit, PayAI `beforePayment`, or MPP? Use
`installTwzrdAutoGate` — see [Which entry point?](#which-entry-point). On the
`@x402/mcp` client, wire `twzrdOnPaymentRequested` instead; `installTwzrdAutoGate`
has no MCP adapter.
Signing with your own code, without this package: the tested paste-in is in
the [package reference](./docs/package-reference.md#refuse-before-you-sign-without-this-package).

## Which entry point?

New integrations start with `createBuyerFetch` (above). Seats already on an
official `x402Client`, PayKit, PayAI `beforePayment`, or MPP use
`installTwzrdAutoGate`; the `@x402/mcp` client uses `twzrdOnPaymentRequested`;
routers gating their users' payments use [`routerProfile`](#router-profile);
and the older wrappers each wire differently — the full matrix, seat-specific
wiring, spend-ledger scope, Path A paid hops, and quote binding live in the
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

`routerProfile({ failOpen })` is a frozen config, not its own fetch wrapper,
for routers and payment proxies gating their users' payments. It pins
`identifyingHeaders: false`, pays an unevaluated seller or a 404-unseen card
only within a known cap, and always refuses a merchant-card 401/403
(`twzrd_card_lookup_failed`). `failOpen` has no default: choose what an intel
outage does. Full semantics and the case table:
[package reference](./docs/package-reference.md#router-profile-routerprofile).

**Router preflight (0.33.0).** The router profile ignores ambient attribution and
sends origin + the seller-declared route template matching the resource URL
(`routerPrivacy: "template"`, the profile default) as resource name and URL, so
path-class catalog evidence survives without disclosing concrete IDs or query
strings. A route with no declared template is sent as the origin alone, which
scores as an unknown subject: a warn with no score and a small cap. Declare every
route you pay in `routeTemplates` (an invalid declaration throws at construction),
or set `routerPrivacy: "off"` to send the full URL. The delivery observation posted after a
paid call names the same subject.

## More docs

| Doc | What it is |
|---|---|
| [docs/package-reference.md](./docs/package-reference.md) | Entry-point wiring, networks, Path A, config table, **every refusal code** (asserted by tests) |
| [docs/openrouter-topup.md](./docs/openrouter-topup.md) | Buy OpenRouter credits with an agent wallet, at most once per purchase |
| [docs/history.md](./docs/history.md) | Dated wash-refuse and foreign-wallet proofs (July 2026) |
| [QUICKSTART.md](./QUICKSTART.md) | Runnable buyer-wrapper walkthrough |
| [CHANGELOG.md](./CHANGELOG.md) | Versioning policy: allow/refuse changes ship in a minor only |
| [COMPATIBILITY.md](./COMPATIBILITY.md) | Registry identity and behavioural deltas |
| [Receipt log](https://github.com/twzrd-sol/twzrd-trust/blob/main/docs/transparency-log.md) | twzrd-log-verifier (0.5.0+) |

## License

MIT
