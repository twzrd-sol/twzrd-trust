# Compatibility notes — twzrd-x402-gate (current release first; the 0.9.3 → 0.9.4 default change follows)

0.34.0 is the released identity of this package. It is a minor release that adds `createOpenRouterTopup` and the `twzrd-topup` command, which buy OpenRouter credits over MPP on Tempo at most once per named purchase and never run unless called. No existing seat, default or refusal changes. `^0.33.0` ranges never install it; pin 0.34.0. See `CHANGELOG.md`.

0.33.0 was a minor release that changes what `routerProfile` sends to the router preflight: the resource URL and path are replaced by the route template the seller declared (`routeTemplates`) or by the origin alone (`routerPrivacy`, default `"template"` on the profile). A route with no declared template is scored as the origin, an unknown-subject warn with no score, so a payment the full-URL card allowed can now refuse and a route the full-URL card blocked can read as a capped warn. `routerPrivacy: "off"` keeps the full URL. Under `"template"` and `"origin"` the gate ignores `TWZRD_ATTRIBUTION_*` in the environment. A malformed `routeTemplates` declaration throws at construction. The delivery observation after a paid call names the same subject. The MCP hook and `createTwzrdCloudflareX402Approval` now read the v2 envelope's `resource.url`, so a URL they scored as an unknown subject can refuse. This is data minimization, not anonymity. `^0.32.0` ranges never install it; pin 0.33.0. See `CHANGELOG.md`.

0.32.0 was a minor release with allow-to-refuse changes: identifying and attribution headers (`X-TWZRD-Client`, `X-Twzrd-Caller`, `X-TWZRD-Integration`, `X-TWZRD-Run-Id`) are off by default on every seat (opt in with `identifyingHeaders: true` and/or `attribution`; `routerProfile` pins identifying headers off); merchant-card HTTP 401/403 is `twzrd_card_lookup_failed` and is never treated as an unseen allow (`failOpen` does not open it); a card HTTP 404 with no cap, an unknown price, or a price over the preflight cap refuses on seats that opt out of `refuseWashUnknown` (`twzrd_card_unseen_*`). Package defaults still refuse a 404 as `twzrd_wash_unknown`. This is data minimization, not anonymity. `^0.31.0` ranges never install it; pin 0.32.0. See `CHANGELOG.md`.

0.31.0 was a minor release with two allow-to-refuse changes, both security fixes: `OutcomeLedger.begin` refuses a second unresolved attempt for one operation (`unresolved_operation`), and `createDemandDeskWallet` with `replayGuard` signs only an intent whose ledger record is `approved` (`DemandDeskNotApprovedError`, `vault_spend_not_approved`). Without `replayGuard`, and for the x402 binding, nothing changes. `^0.30.0` ranges never install it; pin 0.31.0. See `CHANGELOG.md`.

0.30.1 was a patch release on 0.30.0 for `createBuyerFetch` only: an identical free intel read already in flight is shared instead of sent twice; a merchant card that answered 2xx with a JSON object can be reused for `merchantCardCacheMs` when the caller sets it (default 0: no card is kept, so each payment reads the card or joins an identical read still in flight; a kept card can delay a wash flag that appears on it by up to that long), while the preflight is never kept; refusal messages name the seller, the exact reason code and the governing option (`reason`, the decision rows and every default are unchanged); and `attribution: { integration, runId }` is opt-in. 0.30.0 is a minor release on 0.29.0 because allows become refusals: every payer seat, the wash seat and `twzrd-x402-gate/cloudflare-base` included, refuses a non-Solana offer whose `maxTimeoutSeconds` is missing, malformed or above `maxValidityWindowSeconds` (default 300; `max_validity_window_refused`) before anything is signed; Gateway batching keeps its 8-day rule only for an `exact` offer that signs EIP-3009; `accepts` entries that differ only in `scheme`, `maxTimeoutSeconds`, `extra` or the network's spelling are each checked and each count toward the eight-offer limit; and a signed payment's hold counts against the hourly budget until its authorization expires, when that is later than the hour. Adapters that build `X402SelectedRequirements` field by field must pass `maxTimeoutSeconds` through. 0.29.0 is a minor release on 0.28.1 that adds the `createBuyerFetch` first-buyer opt-in (`refuseUnevaluated: false` and `refuseWashUnknown: false` together, with `hourlyBudgetCap`); no default changes, and a caller that does not pass both options behaves as on 0.28.1. 0.28.1 is a security patch on 0.28.0, which is deprecated: once a payment is signed, its spend hold stays counted until a settlement commits it. 0.28.0 released it on `success: false`, a failed response with no settlement header, a reused settlement reference, or an MPP charge failure or voucher rejection, all of which come from the seller, so a seller that never delivered could collect a signature per retry past every cumulative cap. 0.28.0 is a minor release on 0.27.0 with behavior changes: buyer spend becomes a hold written before signing and settled from the paid response, in `.twzrd/spend-v2.jsonl` (spend recorded in 0.27.0's `.twzrd/spend.jsonl` is not counted unless `spendLedgerFile` points at it); ledger writes are safe across processes sharing the file; Path A `requireReceipt` defaults to `false`; and intel's `maximum_recommended_spend_usdc` is enforced (`intel_recommended_cap_exceeded`). 0.27.0 is a minor release on 0.26.0 with a breaking change: fallback routing in `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` is opt-in (`fallbackEnabled: true` plus `allowedFallbackHosts`), the implicit `https://outbid.sh/top` and `https://outbid.sh/route` defaults are gone, the url a route names is paid only on an allowlisted https host, and `createTwzrdPolicyFetch` throws at construction when `policy.dailyCeilingUsd` has no `ledger`. 0.26.0 is a minor release on 0.25.1 because allows become refusals: `safeFetch` checks every `accepts[]` entry, `observe` on an unscored network pays only listed USDC under a 0.10 ceiling (`unscoredMaxUsdc`), Circle Gateway batching offers are pinned to Gateway's contract, version and window, and the paying and policy fetches refuse a 402 nobody can read. 0.25.1 is a patch release on 0.25.0: an `eip155:` network whose chain reference is not a plain decimal is refused in every mode (`network_malformed`), and on the unscored-network `observe` path a merchant-card outage now refuses (`twzrd_card_unreachable_fail_closed`) unless `failOpen` is set, as it already did on the scored path. 0.25.0 is a minor release on 0.24.0: Arc USDC is now priced, and the caller's `AbortSignal` now governs a guarded call through the paid retry (see `CHANGELOG.md`). 0.24.0, the release before it, is a security release, and a minor one because it turns allows into refusals. Upgrade from 0.23.0 or earlier if you use `createTwzrdPolicyFetch` or `createTwzrdPayingFetch`. What changes for a caller:

- A 402 whose `PAYMENT-REQUIRED` header cannot be read as canonical base64 throws `TwzrdWashAbortError` with `twzrd_payment_required_unreadable`. 0.23.0 and earlier handed it to the payer with no check.
- `createTwzrdPolicyFetch` writes the payment to the spend ledger before the paid request leaves, whatever the seller answers, and names the recipient that was paid. A payment that never reached the seller is counted too. If the ledger cannot be written, the paid request is not sent (`spend_ledger_unavailable`).
- A v2 payment that names a requirement the call did not clear is refused with `payment_differs_from_approval`.
- `auth-capture` offers are refused (`auth_capture_refused`), and `upto` offers on Solana are refused (`svm_upto_refused`). The Base Worker approval refuses any scheme but `exact` (`scheme_not_exact`). `upto` on an EVM network is unchanged.
- EVM recipients are compared and keyed in lower case. Ledger rows written under a mixed-case `counterparty:` scope still count for that spelling only.
- Under `requireOfferBinding`: a plain token-account `Create`, a create not funded by the fee payer, a message that is not legacy or v0, and an offer that sets `extra.memo` are refused. Lighthouse assertion instructions are now allowed.
- `twzrd.safeFetch` without a WAL keeps an amount held against `maxSpend` for the life of the process when its ledger write fails.

The refusal codes and new exports are listed in `CHANGELOG.md`.

0.23.0 (2026-11-17) is a minor release with one allow-to-refuse change: a policy that sets `dailyCeilingUsd`, `monthlyCeilingUsd` or `newCounterpartyCap` and passes no spend `ledger` is refused with `SPEND_CAP_NEEDS_LEDGER` (new export) and a reason naming the cap, where 0.22.1 and earlier skipped the cap and allowed. The x402 client hook, the MPP hook and `createTwzrdPolicyFetch` refuse the same way before any payment is built. Per-payment caps need no ledger and are unchanged. Pass a ledger (`createMemorySpendLedger()` or a file-backed one) to keep a cumulative cap.

0.22.1 (2026-11-16) is a patch over 0.22.0 with no allow or refuse change: a directory listing whose URL is a route template (`/quote/:ticker`, `/item/{id}`, `/docs/[slug]`, raw or percent-encoded) is never picked or probed (`isRouteTemplateUrl` and `isCallableListing` are new exports), `normalizeDirectoryRow` reads `/v1/intel/resources` rows as served (`DirectoryListing.callable` is new and optional), `listX402Directory` reads the overlay's `services` array, and `onWarnUpsell` never receives a route template.

0.22.0 (2026-11-14) is a minor release: `requireOfferBinding` holds a bound transaction to an instruction allowlist and refuses anything else with `bind_unexpected_instruction`; `requireLogInclusion` recomputes the receipt's leaf and verifies the issuer signature under the pinned key before it asks the log (`twzrd_log_inclusion_receipt_invalid`); and payment headers, payment payloads, bound transactions and decision signatures are read as canonical RFC 4648 base64 only. All three change allow/refuse results, which is why this is a minor release; see `CHANGELOG.md`. 0.21.0 added `routerProfile({ failOpen })`, one frozen gate config for a router or payment proxy that runs the gate in its own process; `withTwzrdGuard` and `evaluate_x402_resource` pass `refuseUncappedWarn`, `intelTimeoutMs` and `tripPauseOnBlockMs` through; and `washMaxUsdc: null` refuses a wash-flagged seller at any price instead of falling back to `TWZRD_WASH_MAX_USDC`; see `CHANGELOG.md`. 0.20.2 was a security release: every seat that reads a payment requirement refuses mistyped `payTo`, `asset`, `network` and amount fields and the `batch-settlement` scheme, the guarded fetches refuse a payment that differs from the requirement they approved, and spend is booked only when a payment is let through; see `CHANGELOG.md` for the full list. 0.20.1 made cold-start and bounty-preflight probes refuse HTTP redirects instead of letting native `fetch` follow them to an unvalidated destination. 0.20.0 added the Track 5 Binding Plane (`twzrd.binding_policy.v1`, `.kill`/`.pause` sentinels, `tripPauseOnBlockMs`) and the Track 6 SVM Execution Write-Ahead Log (`twzrd.svm_wal.v1`, synchronous pre-sign `fsync` of `payment_intent` and post-RPC `payment_receipt`, loop freeze `wal_unresolved_intent`, and `recoverUnresolvedIntents`); see `CHANGELOG.md`. With a WAL configured, a `pay()` return is recorded as `confirmed` only with a well-formed `txSignature` plus a positive `slot` and a `confirmed` or `finalized` `confirmationStatus`, or a verified `facilitatorSettlement`; anything else is `wal_unconfirmed_payment` and freezes new payments until recovery. `tripPauseOnBlockMs` is off unless set. 0.19.0 kept `extra` on both return paths of `mapX402SolanaRequirements`, so a mapped Solana requirement still carries `extra.splits`. 0.18.0 refuses a Solana `exact` requirement that carries `extra.splits` (`svm_splits_refused`) on the original object; see `CHANGELOG.md`. It evaluates Tempo `charge` challenges (`mppTempoChargeToIntent`, `evaluateTwzrdMppChallenge`, `createTwzrdMppIntegration`) and appends decision and fulfillment rows, schema version 3, to the shared file ledger. Unscored networks, including Tempo mainnet and Moderato, block unless `allowUnscoredNetwork: true` and `policy.maxAmountUsd` are both set. 0.16.2 remains the security patch: `installTwzrdAutoGate("mpp")` scores the seller by default; through 0.16.1 a wash-flagged MPP seller could be paid. `intelligence: false` restores the 0.16.1 behavior.

0.16.1 (2026-11-03) is a patch: it adds an opt-in replay guard to `createDemandDeskWallet` (`replayGuard`, refusal code `vault_spend_replay`) and changes no default allow or refuse outcome.

0.16.0 (2026-10-30) lets a Foundation `@solana/mpp` solana/charge, with `decimals` and `network` under `methodDetails`, reach preflight instead of throwing `MALFORMED_CHALLENGE`. `methodDetails.feePayer: true` stays a SOL fee-payer flag and is not `SPONSORED_CHARGE`. A non-empty `splits` list, and a field named twice with two values, are `MALFORMED_CHALLENGE`. That is an allow outcome a `0.15.0` install never had, so it ships as a minor. `^0.15.0` ranges never install it.

0.15.0 is the previous identity of this package. It adds Demand Desk authorization `2.1.0-demand-desk`, an allow outcome, so it ships as a minor: `verifyDemandDeskAuthorization` and `createDemandDeskWallet` accept a 2.1.0 token whose message is `[SetComputeUnitLimit?, SetComputeUnitPrice?, Memo?, vault spend]`, with the unit limit at or under the signed `max_compute_unit_limit`, the Memo bytes bound by the signed `memo_sha256`, and the priority fee counted against `max_network_fee_lamports`. Nothing a `2.0.0-demand-desk` token allows or refuses changes. `^0.14.0` ranges never install it.

0.14.0 added two entry points, both of which refuse: `verifyDemandDeskAuthorization`, an offline check of a Demand Desk `2.0.0-demand-desk` spend authorization against a key you trust locally and the exact vault instruction you are about to sign, and `createDemandDeskWallet`, a signer facade that runs that check before every sign. No existing entry point changed what it allows or refuses, and `^0.13.0` ranges never install it. Its instruction rule is strict and still holds for 2.0.0 tokens: a transaction with a ComputeBudget or Memo instruction beside the vault spend refuses with `instruction_mismatch`.

0.13.1 was a patch over 0.13.0 with no allow or refuse change: it exports the `TwzrdReadinessBasisEntry` type, types `TwzrdReadinessCard.basis`, and documents which `observed_at` fields can equal card-build time.

0.13.0 adds default refusals where 0.12.5 paid on missing evidence, each with an opt-out that restores the 0.12.5 outcome. An evaluated `warn` card is paid only under its own finite `recommended_cap_usdc` at a known price (`twzrd_warn_no_cap`, `twzrd_warn_unknown_price`; opt out with `refuseUncappedWarn: false` or `TWZRD_REFUSE_UNCAPPED_WARN=0`). `refuseWashUnknown` is on by default: on the reputation-scored path a reachable merchant card without full, fresh, ring-evaluated wash coverage refuses with `twzrd_wash_unknown`, which includes a wallet intel has never seen (opt out with `refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN=0`). A card with no `wash_flagged` boolean, even beside confidence `full`, is no longer coverage, on both engines; `createTwzrdWashBeforePaymentHook` refuses it with no flag. `^0.12.0` ranges never install it. `createBuyerFetch` records `policy_version: "buyer-fetch.v2"`. The Base seat (`cloudflare-base`) keeps its 0.12.5 rules.

0.13.0 also refuses a seller intel has never evaluated (`null_reason` set or `score: null`) by default, with `twzrd_unevaluated_subject_<null_reason>`, even within its `recommended_cap_usdc`. This reverts the 0.11.0 default below. Opt out with `refuseUnevaluated: false` or `TWZRD_REFUSE_UNEVALUATED=0`. `createBuyerFetch` pins it on; the Base seat (`cloudflare-base`) keeps it opt-in.

0.12.5 added one strict-mode refusal: a Solana devnet or testnet named only by its CAIP-2 genesis id is `network_not_scored` before preflight. Default observe outcomes do not change, `classifyNetwork` still scores those ids, and this is not the 0.13.0 `refuseWashUnknown` flip. 0.12.4 added an opt-in `expectedAmount` to `createBuyerFetch`, with two new refusals (`expected_amount_mismatch`, `expected_amount_unavailable`); without the option, no allow/refuse outcome changes, and no other entry point changes. 0.12.3 added the `createBuyerFetch` entry point (and the `twzrd-buyer-demo` bin); 0.12.2 added an opt-in local fulfillment record; 0.12.1 was docs and package metadata only over 0.12.0. 0.11.2 and 0.11.3 are deprecated on npm. The `paying-client-fail-closed` dist-tag is moved by hand after a publish; check `npm view twzrd-x402-gate dist-tags` for where it points.

0.12.0 adds `refuseWashUnknown`, off by default in 0.12.x. Opted in (`refuseWashUnknown: true` or `TWZRD_REFUSE_WASH_UNKNOWN=1`), on the reputation-scored path (Solana mainnet, Base mainnet) a reachable merchant card without full, fresh, ring-evaluated wash coverage, or with no wash object (including a 4xx card), refuses with `twzrd_wash_unknown`. It is off by default because intel reports partial coverage for clean scored sellers today; the default becomes `true` in 0.13.0 (see `CHANGELOG.md` for the condition, and for the 2026-10-25 re-measurement that met it). An unreachable card stays an outage decided by `failOpen`; unscored networks on `observe` are never refused for coverage. 0.12.0 also lowers the wash seat timeout to 2000 ms (was 3000), which is its allow/refuse change. 0.11.5 raised the `x402-solana` peer floor to `>=3.0.1`.

0.11.3 and 0.11.4 are security fixes; each change adds a refusal or makes one reliable. The paying and policy fetch wrappers check every offer and refuse an entry with no recipient; every boolean flag is read by one parser, so `failOpen: "false"` stays closed; the policy seat refuses a non-USDC asset instead of reading its base units as USD; and the Base Worker scores case and whitespace variants of the Base network name (`BASE`, `base`, or `eip155:8453` with a trailing space). See `CHANGELOG.md`.

0.11.2 is a security fix from a line-by-line audit of 0.11.1: an amount that is not an ASCII base-unit integer is refused on every entry point (`amount_malformed`); fetch wrappers and the MCP hook check every offer in `accepts[]`, not one; `./cloudflare-base` applies the package's signing rules instead of signing on any non-block verdict; genuine USDC is no longer refused when the network is omitted or spelled `mainnet-beta`; free intel calls have a deadline (`intelTimeoutMs`). See `CHANGELOG.md`.

0.11.1 is a security fix: on Solana and Base, a payment requirement that names an asset other than USDC is refused before intel (`twzrd_non_usdc_asset`; `non_usdc_asset` from `twzrd.safeFetch`). The gate prices every cap in USDC and used to read any asset's `amount` as micro-USDC, so a seller naming an 8-decimal mint could pass a $0.10 cap while moving a far larger value. A requirement naming USDC, or no asset, is unchanged. See `CHANGELOG.md`.

0.11.0 changes one default: a seller intel has never evaluated (`null_reason: unknown_subject`, `score: null`) is allowed up to the card's own `recommended_cap_usdc` instead of refused outright. Above the cap, with no cap on the card, or with an unknown price it is still refused, and the free wash check still runs. `refuseUnevaluated: true` (or `TWZRD_REFUSE_UNEVALUATED=1`) keeps the 0.9.9–0.9.16 behaviour. The $0.001 `/quick` escalation no longer runs for an unevaluated seller. See `CHANGELOG.md`, including why this is 0.11.0 and not 0.10.0.

0.9.16 unblocks `createGuardedX402Fetch` callers who could not pay for fixable reasons. With a spend rule set, Circle devnet USDC (`4zMMC9...`, the `@x402/svm` devnet default) is now accepted on devnet; before, it was refused as `unsupported_or_non_usdc_asset`. Each Solana USDC mint now counts only on its own cluster. When `@x402/core` refuses with its default spend controls (over $1, or an unrecognized asset) before TWZRD runs, the error now says how to widen core's controls, and the original is kept as `cause` (`explainCoreSpendControls`). A missing `@x402/fetch` peer now names the packages to install.

0.9.13 fixes a `twzrd.safeFetch` spend-cap leak present in 0.9.9 through 0.9.12. When your `pay` callback throws after the signer ran (for example a broadcast timeout with an unknown outcome), the spend is now recorded and the error is rethrown. 0.9.9 through 0.9.12 released the reservation instead, so the next call could pay again past `maxSpend`. A refusal that never reached the signer still records nothing. A `pay` callback that knows it never signed should return rather than throw. The ledger may now count a payment that did not land; reconcile it from chain if that matters to you.

0.9.11 refuses an `accepts[]` entry whose v1 and v2 price fields disagree (`maxAmountRequired` vs `amount`), or whose recipient fields disagree (`payTo` vs `pay_to`), on every path: `amount_field_conflict` / `payto_field_conflict`. Previously the package read these with two opposite precedences (v1-first in `payTo`-based paths, v2-first elsewhere), so a decoy in either field could put a payment under a spend cap that the client then paid from the other field. Both fields present and equal (dual-emit) is unchanged. New export: `resolveRequirementFields`. `payToFromRequirements` now also returns `conflict`.

Published in 0.9.10 (then the `paying-client-fail-closed` dist-tag; `latest` was still 0.9.9): the **wash engine** no longer
hardcodes allow on intel outage. Timeout / 5xx / 429 / throw / bad JSON
abort with `twzrd_card_unreachable_fail_closed` unless `failOpen: true` or
`TWZRD_FAIL_OPEN=1`. `fetchMerchantCard` throws `MerchantCardUnreachableError`
on outage instead of returning null. Reachable cards with no wash signal
still do not invent `wash_flagged`. The 0.9.4 table below is historical.

0.9.4 (published 2026-09-07) changed the default behavior of
`createTwzrdBeforePaymentHook()` when called with no options. A consumer
resolving `^0.9.3` gets 0.9.4 and silently gets the new default. This note
states the change and the exact per-engine failure semantics, verified against
the published tarballs (not source or memory).

## What changed

| | 0.9.3 | 0.9.4 |
|---|---|---|
| `createTwzrdBeforePaymentHook()` with no options | full preflight engine (`evaluateBeforePaymentCreation`) | wash-only engine — `engine` option added, default `"wash"` — plus a capacity-leash check ahead of it |
| 0.9.3 default behavior in 0.9.4 | n/a | `createTwzrdBeforePaymentHook({ engine: "full" })` or `createTwzrdFullBeforePaymentHook(opts)` |
| `installTwzrdX402ClientHook` / `createTwzrdPayKitBeforePaymentHook` | full engine | full engine (unchanged) |

The wash engine (`dist/wash-default.js`, self-described "product default paying
path") is intentionally minimal: one `GET /v1/intel/merchant_card/{payTo}`
before sign, no Path A, no requireReceipt, no preflight. The full engine is
the 0.8.x shared evaluator (preflight, payment control, decision tokens) and
does not call `merchant_card` at all — so the wash rows below apply only to
the default engine.

## Per-engine failure semantics (verified in dist)

| Condition | wash (0.9.4 default) | full (0.9.3 default; 0.9.4 opt-in) |
|---|---|---|
| Intel outage — timeout, non-2xx, invalid JSON, throw | **allow** (hardcoded fail-open) | **block** by default; honors `failOpen: true` or `TWZRD_FAIL_OPEN=1` |
| Intel up, payTo unscored / no corpus (live: HTTP 200 card with `wash_flagged: null`, `wash_confidence: null`, reason `no_corpus_inbound`) | **refuse** (`twzrd_wash_unknown`) unless price ≤ `washMaxUsdc` | n/a — full engine does not use `merchant_card` |
| Card present, `wash_flagged: true` | **refuse**, or allow when price ≤ `washMaxUsdc` (`twzrd_wash_capped`) | n/a |
| Card present, `wash_flagged: false`, coverage full (confidence `full`, ring evaluated, not stale) | **allow** (`twzrd_wash_ok`) | n/a |
| Card present, coverage partial / stale | **refuse** unless price ≤ `washMaxUsdc` (`twzrd_wash_unknown*`) | n/a |

Two points integrators have hit explicitly:

1. **`failOpen` is not an option of the wash engine.** The 0.9.4 wrapper does
   not forward it (`x402-client-hook.js` passes only `intelBase`, `fetch`,
   `attribution`, `refuseWashFlagged`, `washMaxUsdc`, `onDecision`), and the
   wash evaluator fails open unconditionally on outage. This is the current
   contract, not a configuration bug. If you need fail-closed on intel
   outage, use `{ engine: "full" }` or the install/PayKit helpers.
2. **Measured-clean is the only allow besides outage.** Verified live
   (2026-09-08): an unscored Solana wallet returns HTTP 200 with
   `wash_flagged: null, wash_confidence: null` (`no_corpus_inbound`) — a
   card, not a 404 — and that card refuses under the default engine
   (`twzrd_wash_unknown`). A recipient nobody has scored yet stops the
   payment. The only other allow is a card with `wash_flagged: false` and
   full coverage. If unknown-but-small payments should pass, set
   `washMaxUsdc` (option or `TWZRD_WASH_MAX_USDC`).

Identifying and attribution headers are off by default on the free preflight
and on paid `/trust` and `/quick` fetches. `identifyingHeaders: true` (or
`TWZRD_IDENTIFYING_HEADERS=true|1|yes|on`) stamps `X-TWZRD-Client` and
`X-Twzrd-Caller: twzrd-x402-gate/<version>`. `routerProfile` pins
`identifyingHeaders: false`. `attribution: { integration, runId }` adds
`X-TWZRD-Integration` / `X-TWZRD-Run-Id` on preflight and narrows Caller.
The merchant card GET carries no TWZRD header. This is data minimization, not
anonymity: Intel can still record client IP and request metadata.

## Registry state

- `latest` dist-tag: **0.34.0** (after publish). `paying-client-fail-closed` is moved by hand after a publish (it pointed at 0.12.0 on 2026-10-20). `0.10.0` and `0.10.1` are deprecated as
  unreproducible. Their deprecation text previously read "pin 0.9.3", which
  pointed integrators away from the maintained line; registry `latest` and the
  public trust source were re-verified on 2026-09-12 (maintained line then: 0.9.7). Treat 0.34.0 as the
  maintained line (0.11.2 and 0.11.3 are deprecated on npm for security fixes).
- From 0.11.0, a change to what the gate allows or refuses ships only in a minor
  release with a `CHANGELOG.md` entry. `^0.11.0` therefore takes fixes but never a
  new refusal policy; 0.12.0 is such a policy change. Pin the exact version (`twzrd-x402-gate@0.34.0`) if you want
  no change at all.
