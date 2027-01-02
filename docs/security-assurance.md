# TWZRD Security & Trust Assurance

**Applies to:** `twzrd-x402-gate@0.35.0`, TWZRD Agent Intelligence, and V7 trust receipts<br>
**Last verified:** 2026-10-24 (live surfaces, registry versions, transparency-log anchors). The gate properties below were last re-verified against 0.11.2 on 2026-09-12. The install pin is now 0.35.0 (0.35.0 refuses a card decision other than `allow`, `warn` or `block`, always refuses `block` whatever `blockDecisions` holds, requires https for `intelBase` outside a loopback address, and does not follow redirects on the trust calls; 0.34.1 fixes how an OpenRouter top-up reports a payment the seller has already seen, and refuses a blank record directory; 0.34.0 adds the opt-in `createOpenRouterTopup` and `twzrd-topup`, and refuses a missing, empty or whitespace-only payment recipient on the wash-only evaluator, hook and paying client before the card lookup, even with `failOpen` on or `refuseWashFlagged` off; 0.33.0 stops sending the resource URL and path from `routerProfile` to the router preflight, sending the seller-declared route template or the origin alone instead, validates `routeTemplates` declarations when the config resolves, and ignores ambient `TWZRD_ATTRIBUTION_*` there; 0.32.0 omits identifying preflight headers on `routerProfile` and refuses merchant-card HTTP 401/403 as lookup failures and a 404 over-cap or uncapped amount; 0.31.0 lets the outcome ledger hold one unresolved attempt per operation (`unresolved_operation`) and makes the Demand Desk `replayGuard` sign only an intent whose ledger record is `approved` (`vault_spend_not_approved`); 0.30.1 shares an identical free intel read already in flight in `createBuyerFetch`, can reuse a merchant card for up to `merchantCardCacheMs` when the caller sets it (default 0, which keeps none; a kept card can delay a wash flag on it by up to that long), never keeps a preflight, and names the seller and the governing option in refusal messages; 0.30.0 refuses a non-Solana offer whose validity window is missing, malformed or over a 300 s default `maxValidityWindowSeconds` on every payer seat, checks every `accepts` entry that differs from another in scheme, window or `extra`, and keeps a signed payment's hold counted until its authorization expires when that is later than the hour; 0.29.0 adds the `createBuyerFetch` first-buyer opt-in and changes no default; 0.28.1 keeps a signed payment's spend hold counted until a settlement commits it, whatever the seller answers, and 0.28.0 is deprecated; 0.28.0 records buyer spend as a hold settled from the paid response in a ledger shared safely across processes, defaults Path A `requireReceipt` to `false` and enforces intel's `maximum_recommended_spend_usdc`; 0.27.0 makes fallback routing in the paying and policy fetches opt-in with a host allowlist and removes the implicit outbid.sh route, and refuses `dailyCeilingUsd` without a ledger at construction; 0.26.0 checks every `accepts[]` entry in `safeFetch`, caps `observe` on an unscored network at 0.10 USDC of listed USDC only, pins Circle Gateway batching offers to Gateway's contract, version and window, and refuses an unreadable 402 in the paying and policy fetches; 0.25.1 refuses a non-canonical `eip155:` network in every mode and a merchant-card outage on the unscored-network `observe` path unless `failOpen` is set; 0.25.0 makes a caller's timeout or abort govern the paid request and prices Arc USDC; 0.24.0 refuses a 402 whose `PAYMENT-REQUIRED` header it cannot read, counts a `createTwzrdPolicyFetch` payment when it is sent, and refuses `auth-capture` and Solana `upto` offers; 0.23.0 refuses a cumulative spend cap that has no spend ledger; 0.22.1 never picks or probes a route-template listing and reads directory rows as served, with no allow or refuse change; 0.22.0 holds a bound transaction to an instruction allowlist, checks a receipt's leaf and issuer signature before the transparency log under `requireLogInclusion`, and reads payment base64 strictly; 0.21.0 adds `routerProfile` and makes `washMaxUsdc: null` refuse a wash-flagged seller at any price; 0.18.0 refuses a Solana `exact` requirement that carries `extra.splits`; 0.17.1 fixes two fulfillment-ledger fields with no allow or refuse outcome change; 0.16.2, prepared 2026-11-05, is a security patch: the MPP auto-gate seat scores the seller by default and refuses a wash-flagged seller, `intelligence: false` opts out). 0.16.1 adds the opt-in Demand Desk `replayGuard`, refusal `vault_spend_replay`, with no default outcome change). 0.15.0 adds Demand Desk authorization `2.1.0-demand-desk`, which accepts capped Compute Budget instructions and one signed Memo beside the vault spend; no `2.0.0-demand-desk` outcome changes. 0.14.0 added the Demand Desk authorization v2 verifier and the `createDemandDeskWallet` signer facade; both are new entry points, and no existing allow or refuse outcome changed. 0.13.1 changes types and doc comments only. 0.13.0 turned three refusals on by default, each with a named opt-out: `refuseWashUnknown` (added as opt-in in 0.12.0), `refuseUncappedWarn` and `refuseUnevaluated` (gate `CHANGELOG.md`). Earlier: 0.12.4 added the opt-in `expectedAmount` refusal to `createBuyerFetch`, 0.12.3 the `createBuyerFetch` entry point and 0.12.2 the opt-in local fulfillment record. The release carries the 0.11.3 and 0.11.4 security fixes and requires `x402-solana@>=3.0.1`; 0.11.2 and 0.11.3 are deprecated on npm.<br>
**Disclosure Policy:** [SECURITY.md](../SECURITY.md)

This document states the security properties TWZRD implements, the evidence an evaluator can independently reproduce, and the explicit trust boundaries of the system.

---

## Security Objective

TWZRD provides **spend control and counterparty trust** for autonomous agents paying over x402. It evaluates whether a buyer should pay a specific seller and resource **before** a private key is reached to sign a payment. TWZRD does not custody funds or settle payments.

The security loop is:
1. **Discover:** evaluate counterparty identity and endpoint requirements.
2. **Preflight:** request a free advisory decision (`ReadinessCard`) and wash-screening.
3. **Paid check (optional):** `quickCheck` at **$0.001** (tier and score). Separately, the gate can issue a `twzrd.payment_decision.v1` from its decision, signed with your own signer. Path A $0.05 V7 is not the primary SKU.
4. **Enforce:** intercept before `wallet.signTransaction` (`signerInvocations: 0` on block).
5. **Bind:** bind settled on-chain transfers to the evaluated 402 offer (`bind-v1`).
6. **Verify:** independently verify portable Ed25519 V5, V6, or V7 receipts offline.

---

## Implemented Properties

| Property | Implementation | Public Evidence |
|---|---|---|
| **Pre-Sign Policy Gate** | `twzrd-x402-gate` intercepts payment requirements and halts execution before signature creation | [`twzrd-x402-gate/`](../twzrd-x402-gate/) |
| **Zero Signer Invocations on Block** | When policy blocks, `signerInvocations === 0` — the wallet is never called | [`examples/guard-demo.ts`](../twzrd-x402-gate/examples/guard-demo.ts) |
| **Decision Transparency** | Preflight returns `allow`, `warn`, or `block`, with confidence, reason codes, risk factors, and recommended budget caps | [`POST /v1/intel/preflight`](https://intel.twzrd.xyz/openapi.json) |
| **Offer Binding (`bind-v1`)** | Evaluates settled transaction memo and transfer legs against the scored 402 requirements | [`resource-bind-tx.ts`](../twzrd-x402-gate/src/resource-bind-tx.ts) |
| **Portable Proof** | V7 receipts bind provenance and freshness fields into a Keccak-256 leaf and sign the leaf with Ed25519 | [`docs/receipt-v6-spec.md`](./receipt-v6-spec.md) (V6 layout + V7 migration) |
| **Offline Verification** | Verifier pins the published Ed25519 key and validates receipts with zero network calls | [`twzrd-receipt-verifier@^1.4.0`](https://www.npmjs.com/package/twzrd-receipt-verifier) |
| **No Payment Custody** | TWZRD recommends or enforces buyer policy; the buyer's own wallet signs and broadcasts | [`README.md`](../README.md) |

---

## Reproduce the Receipt Proof

Fetch the labeled sample receipt, verify it over HTTP, and verify it offline with the pinned public key:

```bash
# 1. Fetch sample signed receipt
curl -fsS https://intel.twzrd.xyz/v1/receipts/example \
  | jq '.twzrd_receipt' > /tmp/twzrd-sample-receipt.json

# 2. Verify via HTTP API
curl -fsS -X POST https://intel.twzrd.xyz/v1/receipts/verify \
  -H 'content-type: application/json' \
  --data-binary @/tmp/twzrd-sample-receipt.json | jq '.result'

# 3. Offline verification (no network required)
npx -y twzrd-receipt-verifier@^1.4.0 \
  /tmp/twzrd-sample-receipt.json \
  --pubkey Ak5SQwHpuQAqU7ty7ZWX7qgF39A9yi72c22KNn8sHzvS \
  --self-test
```

A valid result proves:
- Recomputed Keccak-256 leaf matches `receipt.leaf`.
- Ed25519 signature is cryptographically valid for the pinned key (`Ak5SQwHpuQAqU7ty7ZWX7qgF39A9yi72c22KNn8sHzvS`).
- Mutating any signed field causes verification to fail.

The sample receipt has no settlement behind it. [verify-intel-receipt.md](./verify-intel-receipt.md)
runs the same checks, plus log inclusion and the settlement transaction, on a receipt from a
real mainnet payment.

---

## Trust Boundaries & Freshness

A valid receipt proves authorship and cryptographic integrity of the signed fields. It does **not** prove that:
- An unindexed seller is safe.
- An off-chain resource delivered the promised data after settlement.
- Unauthenticated advisory metadata (`recheck_after_unix`, `staleness_days`, `score_decay_model`) is current without comparing the signed `timestamp_unix` against relying-party max age policies.
- The issuer did not equivocate. Non-equivocation requires the Receipt Transparency log, which is **live** under spec v0.1 (genesis 2026-09-03; `/v1/log/sth`, `/v1/log/proof/inclusion`, `/v1/log/anchors`, and inline `log_inclusion` on paid responses) — verify inclusion and consistency with [`twzrd-log-verifier`](../twzrd-log-verifier/). A receipt whose inclusion has not been verified still proves only authorship and integrity.

---

## Current Limitations & Non-Claims

- No completed independent third-party SOC2 or smart contract audit is claimed (TWZRD runs zero smart contracts; all transfers use standard SPL Token).
- Scoring coverage is focused on observed Solana x402 transactions. Unseen sellers receive conservative default treatment.
- Receipt transparency is **live under spec v0.1 only** ([spec](./transparency-log.md), [`twzrd-log-verifier`](../twzrd-log-verifier/)): heads are signed under the single-key v0.1 domain by the receipt issuer key, and the descriptor carries no key directory, so the v0.2 rotation guarantees (`key_id` bound into the head; retired keys verify-only) are **not yet in force** — a key rotation today would require re-pinning.
- Tree heads **are anchored on Solana mainnet** (verified 2026-10-25: the descriptor names `anchor_authority`, `anchor_program_id` and `anchor_ledger_pda`, and `GET /v1/log/anchors` lists the anchor transactions, each tagged with its `cluster`; the newest mainnet row is for `tree_size` 15). The anchor job runs every 6 h (00/06/12/18 UTC) and anchors a head only when it has advanced; the descriptor's `anchor_cadence_seconds` still read 3600 on 2026-10-25 and is being corrected. An anchored root bounds *when* a receipt existed, so backdating past an anchor is detectable; the verifier establishes the authority's signature and the head binding from the transaction bytes, and takes chain inclusion, success and block time as the chosen RPC reports them. The live anchors are written through that on-chain program's `anchor_head` instruction with the authority as signer; they carry no SPL Memo. The `anchor` subcommand of `twzrd-log-verifier` 0.3.0 verifies that program form against a pinned authority, from a successful transaction only, and still accepts the memo form of the v0.2 spec draft. Inclusion and consistency proofs verify as documented.
- `twzrd-log-verifier` 0.5.4 is on npm (`npx -y twzrd-log-verifier selftest`); the source is in this repository. 0.5.3 and earlier accept a proof path entry that is not a string but prints as one, such as an array holding the hash; 0.5.2 and earlier accept a leaf that is not a string but prints as one, such as an array holding the leaf; 0.5.1 and earlier verify an inclusion proof beside a receipt that names no leaf of its own (`verifyLogInclusion`, `inclusion --proof` on a whole response); 0.5.0 and earlier follow a redirect from the log; 0.4.0 and earlier trust the RPC's parsed anchor transaction, and 0.3.0 also reports a failing different-size consistency path as equivocation: use 0.5.4.
