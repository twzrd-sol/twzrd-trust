# Changelog

All notable changes to `twzrd-x402-gate`. Dates are npm publish dates (UTC).

## 0.35.0 (2027-01-02)

Security hardening of the buyer approval. Three behaviours change, so the next release is a
minor one (0.35.0).

- **A decision the gate does not know is refused.** When an evaluated seller's card carries
  a decision, it must be `allow`, `warn` or `block`. Before this change only the words in
  `blockDecisions` refused, so `BLOCK`, `deny`, `refuse`, any other string, a number or an
  object was read as `allow` whenever the score cleared `preflightMinScore`. Such a card now
  refuses with `twzrd_decision_unrecognized`, with `failOpen` on as well. The card's own
  string is not repeated in the reason. It refuses that one payment and does not write
  `.pause` under `tripPauseOnBlockMs`: an unknown word is a mismatch between the service
  and this client, not a verdict on the seller. Unchanged: a card with no decision (missing
  or `null`) is read as `warn`, and a seller that was never evaluated keeps
  `twzrd_unevaluated_subject_<null_reason>`.
- **`block` always refuses.** `blockDecisions` and `TWZRD_BLOCK_DECISIONS` replace the
  default set, so `TWZRD_BLOCK_DECISIONS=warn` used to pay a seller the service had
  blocked. `block` now refuses with `twzrd_decision_block` whatever the set holds; the
  setting only adds words.
- **A caller's own provider is held to the same words.** `spendControlSafeFetch` refused
  only the exact string `block` from `opts.preflight`; any other word outside `allow` and
  `warn` now refuses with `intel_decision_unrecognized`. `evaluateIntent` does the same for
  `options.intelligence` and reports it as `INTEL_BLOCK` (the `payment_decision.v1` reason
  codes are a closed list). A provider that returns no decision behaves as before. Under
  `tripPauseOnBlockMs`, `intel_decision_unrecognized` does not pause; the `INTEL_BLOCK`
  from `evaluateIntent` pauses like any other `INTEL_BLOCK`, because the code is the same.
- **`intelBase` must be https.** A base URL that is not https throws (`quickCheck`, which
  never throws, answers `available: false` and sends nothing). Plain http is accepted for
  a loopback address only (`127.0.0.0/8`, `localhost`, `[::1]`), which is what a local
  test server uses. This covers the `intelBase` option and `TWZRD_INTEL_BASE` in
  `resolveConfig`, the wash default, `twzrdPayerScreen`, the directory listing,
  `quickCheck`, the Cloudflare Base preflight, and `fetchMerchantCardResult` and
  `fetchMerchantCard` called directly. `createTwzrdPayingFetch` and
  `createTwzrdWashBeforePaymentHook` check it when they are built (with
  `refuseWashFlagged` off they fetch no card and do not read it). If `TWZRD_INTEL_BASE`
  changes to a refused value afterwards, the paying fetch stops with a
  `TwzrdWashAbortError` and does not try its fallback route. Spaces and control characters
  at the ends of the value are dropped, as a URL parser drops them. If you point the gate
  at a plain-http address on another machine, payments stop until you change it.
- **The trust calls do not follow redirects.** The preflight `POST`, the wash lookup `GET`
  and the Cloudflare Base preflight are sent with `redirect: "manual"`, and a redirect
  answer is an outage, decided by `failOpen` like any other; on the wash lookup it is never
  read as "this wallet is unseen". `manual` and not `error`: Cloudflare Workers with a
  compatibility date before 2026-12-22 reject `redirect: "error"` before sending.

## 0.34.1 (2026-12-25)

Fixes to the OpenRouter top-ups added in 0.34.0. Nothing else changes. If you use
`createOpenRouterTopup`, upgrade.

- **"Nothing was paid" could be wrong.** If the wallet callback threw
  `TopupNotSignedError` after OpenRouter had already reported a payment for that
  purchase, or after a person had closed it, `buy` could throw `NOT_SIGNED` with
  `mayHavePaid: false`. An agent that believed it could buy again under a new name. `buy`
  now returns the recorded state, and keeps a payment the seller has reported. An ordinary
  refusal, such as no funds, still throws `NOT_SIGNED` and can be tried again.
- **A quote answered with a sign of an earlier payment** is recorded and followed: a
  payment receipt, readable or not, or a purchase that is processing, credited, failed or
  in a state this version does not know. These could be reported as unpaid, and the next
  call could pay again. It takes a payment the records do not have, such as after
  restoring an older copy of them. A successful answer that cannot be read now says the
  purchase may have been paid.
- **An old request key is asked about before it is replaced.** After 20 hours `buy` took a
  new key without asking, though OpenRouter remembers one for 24. A copy of the records
  restored in between could lead to a second payment.
- **A signed payment is no longer sent once the seller has reported one**, or named a
  purchase, for the same top-up while the wallet was open. It stops for a person to
  check. 0.34.0 could send it.
- **A payment receipt counts as a payment seen** wherever it arrives, including for a
  purchase closed as not paid, which is opened again.
- **The daily limit** counts a purchase closed as paid until its quote has run out plus 24
  hours. It could stop counting up to 15 minutes early if the payment landed after the
  purchase was closed. A recovered payment counts at the
  price the seller reports or, if it reports none, at least the last price quoted for it.
- **A blank record directory is refused**, as is an empty or relative home directory. Both
  meant the current directory, so the same purchase started from two places could be paid
  twice. If you ran 0.34.0 that way, the records are in the directory you started it from.
- The guide says what restoring an older copy of the records and a clock that jumps
  forward do.

## 0.34.0 (2026-12-25)

Minor release. Both new entry points are opt-in. The gate also tightens
recipient validation for existing integrations.

- **Payment recipient checks.** The wash-only evaluator, hook and paying client now
  refuse missing and blank recipients before the card lookup, including when
  `failOpen` is on or `refuseWashFlagged` is off. The shared reader treats whitespace
  as missing. Conflicting fields and invalid validity windows retain their own
  refusals. A direct `twzrdApprovePayment` call can still identify a seller by
  `sellerWallet` alone. Null and undefined fields count as absent. Every supplied
  recipient must be a nonblank string.

- **`createOpenRouterTopup` (new).** Buys OpenRouter credits over MPP on Tempo at most
  once per named purchase. The purchase is recorded before the wallet signs, so a lost
  reply, a crash or a second process cannot pay again; an unconfirmed purchase stops
  new ones on that account until it settles or a person closes it. The record, the
  quote's expiry and the stop files are checked again after the wallet signs and before
  anything is sent. Per-purchase and 24-hour limits, OpenRouter's fee
  included. Tempo stablecoins only. Used once with real money before this release, in
  USDC.e; the default, OUSD, has been tested only against a stand-in. See
  `docs/openrouter-topup.md`.
- **`twzrd-topup` (new command).** Lists, checks and closes recorded top-ups. Never pays.
- **`closeTopup` (new).** The function behind `twzrd-topup close`. It lets the next
  purchase start, and code that calls it skips the command's question to a person, so do
  not give it to an agent as a tool.

## 0.33.0 (2026-12-22)

Minor release. `routerProfile` stops sending the resource URL and path to the router
preflight: the subject becomes the route template the seller declared, or the origin
alone. That changes what the preflight scores, in both directions. A route with no
declared template is scored as the origin, which has no card of its own: an
unknown-subject warn with a null score and a small `recommended_cap_usdc`. A payment
the full-URL card allowed then pays only within that cap and can refuse, and a route
whose full-URL card blocked can read as that same warn and pay within the cap. Declare
every route you pay in `routeTemplates`, or set `routerPrivacy: "off"` to keep sending
the full URL. Seats that do not use `routerProfile` send what they sent in 0.32.0 until
`routerPrivacy` is set, except for the envelope fix under "Fixed" below.

- **`routerPrivacy` mode (new; `routerProfile` pins `"template"`).** `"template"`
  sends the origin plus the seller-declared route template that matches the resource
  URL, as resource name and URL, and falls back to the origin alone when none
  matches. `"origin"` sends only the HTTP(S) origin. `"off"` sends the full URL, as
  0.32.0 did. Boolean `true` reads as `"origin"` and `false` as `"off"`. Any other
  value throws. The original resource stays local; seller, price, chain and intent are
  unchanged. In `"template"` and `"origin"` the gate ignores
  `TWZRD_ATTRIBUTION_INTEGRATION` and `TWZRD_ATTRIBUTION_RUN_ID` in the environment (an
  `attribution` option passed in code still applies), so under `routerProfile` those
  variables no longer reach the preflight.
- **`routeTemplates` (new).** Declared per origin:
  `{ "https://seller.example": ["https://seller.example/read",
  "https://seller.example/users/:id/read"] }`. A segment is a literal or a
  one-segment placeholder (`:id`, `{id}`, `[id]`), told apart by how it is written: an
  encoded `%3Aid` is the literal text `:id`. Matching is segment by segment: the
  origin and the segment count are equal, literals are equal, and a placeholder faces
  one non-empty segment. The concrete URL's query and fragment are dropped first.
  Empty segments are boundaries, never noise: `//write` and `/write/` do not match a
  declared `/write`. When several templates match, the one with the most literal
  segments wins, then the most literal characters, then the lexicographically first, so
  every seat builds the same subject for the same payment. The gate only matches
  against declared templates; it never invents one.
- **Declarations are validated when the config resolves.** `routeTemplates` must be an
  object keyed by canonical lowercase HTTP(S) origins (no path, userinfo or default
  port), each holding an array of template strings. A template must sit under its own
  origin and may carry no userinfo, query, fragment, whitespace, control or non-ASCII
  character, backslash, empty or trailing segment, `.` or `..` segment, encoded `/` or
  `\`, malformed percent escape or catch-all placeholder. Anything else throws a
  `TypeError` that names the origin and the position and never repeats the
  declaration, so a malformed declaration cannot reach the preflight body. The hooks, the
  MPP provider, `createTwzrdGate`, `withTwzrdGuard` and `createBuyerFetch` throw when they
  are built; `evaluate_x402_resource` and `safeFetch` resolve their config per call and
  throw on the call.
- **The seats that read the gate config send the same subject.** `routerPrivacy` and
  `routeTemplates` reach the preflight on the x402, x402-solana and PayKit hooks
  (`installTwzrdX402ClientHook` included), the MCP hook (the caller's
  `context.resource`; the Cloudflare approval forwards the resource it was
  asked to approve there), `createTwzrdCloudflareX402Approval`, the MPP
  handler (pass them in `intelligenceOptions`), `evaluate_x402_resource`,
  `createTwzrdGate`, `wrapFetchWithTwzrdGate`, `withTwzrdGuard` (including its
  alternate-offer check), `safeFetch` and `createBuyerFetch`. `safeFetch`,
  `createBuyerFetch` and `createTwzrdPayingFetch` take both as new options. A replay
  matrix runs these seats over `/read`, `/write`, an ID path, an undeclared route,
  `//write` and `/write/`, below, at and above the unknown-subject cap, in every mode,
  and requires the same outbound subject and the same approve or refuse from each, for
  one resource and one offer per payment. A card carrying
  `maximum_recommended_spend_usdc` is covered by the F3 fix below, proven on the
  hook, evaluator, guard and wrapper seats by a separate regression.
  `createBuyerFetch` keeps its own rule that a never-evaluated subject refuses, so it is
  held to the same subject and to the same decision on every evaluated subject.
  `twzrd-x402-gate/cloudflare-base`, the Base edge seat, has its own options, takes no
  `routerPrivacy` and sends the offer's resource as before.
- **The delivery observation names the same subject.** After a paid call, `safeFetch`
  and `createTwzrdPayingFetch` post a delivery observation to Intel (on by default;
  `deliveryCapture: false` or `TWZRD_DELIVERY_CAPTURE=0` turns it off). Where
  `routerPrivacy` is set, its `resource` is the preflight's subject, and is left out when
  the URL is not HTTP(S), instead of the concrete URL. Unset or `"off"`, it posts the
  URL as before.
- **Fixed: the resource a seat scores is the buyer's requested route, never a
  seller-written one (F2).** A 402's `resource` — on the envelope, on the selected
  requirement, on an offer, or in the challenge's declared resource — is whatever
  the seller wrote. Before, seats scored those claims: the PayKit hook stamped the
  envelope's `resource.url` into the requirement it scored, the MCP hook read the
  envelope directly, the x402-solana hook preferred the requirement's own resource
  and fell back to the declared one, the guard's offer check fell back to an
  offer's own `resource`, and `createGuardedX402Fetch` let the offer's claim stand
  whenever the requirement carried one: a claim of an allowed `/read` was approved
  while the buyer was paying a blocked `/write`. Now every seat derives the scored
  route from a trusted buyer target before any privacy setting applies — the
  x402-solana hook scores only its context's `requestUrl`, the guarded fetch
  scores the URL it is fetching, the MCP hook and the Cloudflare approval score
  the caller's `context.resource`, and the guard and the evaluator score the URL
  they were given. Seller-written resources are kept for comparison only and are
  never an authorization fallback on any seat; the original requirement cannot
  reintroduce its resource when the mapped route is absent. With no trusted
  route a seat scores no subject, and the profile's unknown-subject fallback
  governs. This holds with or without `routerPrivacy`.
- **Fixed: `maximum_recommended_spend_usdc` is enforced on every seat, at the
  lower valid ceiling (F3).** The fetch wrappers read the card's maximum as the
  spend ceiling; the pure policy behind the hooks and the evaluator read only
  `recommended_cap_usdc`, so a card with a maximum of 0.01 and a recommended cap
  of 0.03 approved a 0.02 payment on the hook and evaluator seats while the
  wrappers refused it. Every seat now applies one effective ceiling: the lower
  of `maximum_recommended_spend_usdc` and `recommended_cap_usdc` among the
  values that are finite and non-negative — zero counts, a malformed value is
  ignored, and a single valid field binds as before — so no card field can widen
  another field's limit, and a stricter buyer-side limit still applies on top.
  The refusal names `twzrd_over_recommended_cap_*` or
  `twzrd_unevaluated_over_cap_*`.
New options: `routerPrivacy` and `routeTemplates` (gate config, `createBuyerFetch`, `safeFetch`).

Migration: list each route you pay in `routeTemplates`, or pass
`routerPrivacy: "off"` to keep the full URL. A `routerProfile` host that relied on
`TWZRD_ATTRIBUTION_*` in the environment must pass `attribution` in code. A malformed
`routeTemplates` declaration now throws at construction. A call whose only resource is seller-written — on the v2 envelope, on the
selected requirement, on an offer, or declared by the challenge — is scored as
an unknown subject (F2); pass the requested resource through the seat's buyer
channel (the solana hook's `requestUrl`, the MCP hook's `context.resource`) to
have it scored. The lower of a card's `maximum_recommended_spend_usdc` and
`recommended_cap_usdc` now refuses on every seat (F3), where 0.32.0 approved
above the maximum on the hook and evaluator seats.

## 0.32.0 (2026-12-20)

Minor release: both changes below turn an allow into a refusal. Identifying
and attribution headers are **off by default package-wide** (not only on
`routerProfile`); a merchant-card HTTP 401/403 is never an unseen allow; a
card 404 with no cap, an unknown price, or a price over the preflight cap
refuses on seats that opt out of `refuseWashUnknown` (including
`routerProfile`). Nothing that refused before allows now.

This is **data minimization, never anonymity**: the Intel backend can still
record client IP and other request metadata.

- **`identifyingHeaders` (default false).** Package defaults send no
  `X-TWZRD-Client`, `X-Twzrd-Caller`, `X-TWZRD-Integration`, or `X-TWZRD-Run-Id`
  on the free preflight or on paid `/trust` and `/quick` fetches. Opt in:
  `identifyingHeaders: true` or `TWZRD_IDENTIFYING_HEADERS=true|1|yes|on`
  stamps `X-TWZRD-Client` / `X-Twzrd-Caller: twzrd-x402-gate/<version>`.
  `attribution: { integration, runId }` (or both `TWZRD_ATTRIBUTION_*` env
  vars) is a separate opt-in: preflight gets `X-TWZRD-Integration` /
  `X-TWZRD-Run-Id`, and Caller becomes `<integration>@<version>` even if
  identifying headers stay off (Client is still omitted). `routerProfile`
  pins `identifyingHeaders: false` so a host env cannot turn the constant
  tags back on. `createBuyerFetch` does not read those env vars; pass the
  options on the constructor. The merchant card GET never carries TWZRD
  headers. The preflight body is seller, resource URL and name, price,
  chain, and an intent label; it never includes `buyer_wallet` unless the
  caller set `buyerWallet`.
- **Merchant-card HTTP 401/403 is `twzrd_card_lookup_failed`.**
  `fetchMerchantCardResult` reports `{ reachable: false, lookupFailed: true,
  error: "http_401"|"http_403" }`. That is an auth/lookup failure, never an
  unseen seller. `failOpen` does not pay through it (failOpen is the intel-down
  switch for 5xx/429/timeout/bad JSON). The wash seat refuses the same way.
- **Merchant-card HTTP 404 stays unseen, but an over-cap or uncapped amount
  refuses.** 404 (and 400) remains `reachable: true, card: null` in
  `src/merchant-card.ts`. Package defaults still refuse that as
  `twzrd_wash_unknown`. On `routerProfile` (`refuseWashUnknown: false`) pay only
  within a known preflight `recommended_cap_usdc`; an evaluated allow with no
  cap refuses `twzrd_card_unseen_no_cap`, an unknown price
  `twzrd_card_unseen_unknown_price`, and a price above the cap
  `twzrd_card_unseen_over_cap_<price>_gt_<cap>`. 429/5xx/timeout/bad JSON stay
  `twzrd_card_unreachable_fail_closed` unless `failOpen` is set.
- New option: `identifyingHeaders` / `TWZRD_IDENTIFYING_HEADERS`. New reasons:
  `twzrd_card_lookup_failed`, `twzrd_card_unseen_no_cap`,
  `twzrd_card_unseen_unknown_price`, `twzrd_card_unseen_over_cap_*`.

Migration: every seat that relied on the constant `twzrd-x402-gate/<version>`
client/caller tags must set `identifyingHeaders: true` (or the env var, except
on `createBuyerFetch` / `routerProfile`). A host that wants run correlation
must set `attribution`. Callers that treated a card 401 as unseen (and paid)
will now refuse. Callers with `refuseWashUnknown: false` that paid an evaluated
allow whose merchant card 404'd with no cap will now refuse.

The npm `README.md` is a short landing page (install, one quickstart, defaults,
exact preflight/merchant-card data). Full API, refusal codes, and historical
proofs moved to `docs/package-reference.md` and `docs/history.md` in the
repository; they are not packed into the tarball.

## 0.31.0 (2026-12-10)

Minor release: both changes below turn an allow into a refusal. Security advisory: see the repository's GitHub Security Advisories.

Two replay holes in the buyer-side outcome ledger and the Demand Desk wallet's `replayGuard` are closed.
Both turn an allow into a refusal; nothing that refused before allows now.

- `OutcomeLedger.begin` refuses a new intent while another intent of the same operation is still
  `approved`, `signing` or `unknown` (`OutcomeLedgerBlockedError`, new reason `unresolved_operation`,
  `record` = the blocking attempt). The operation is `approval.operationId`, else the stored request
  (method, origin+path, query hash, body hash), as `ApprovalBinding.operationId` has documented since
  the ledger shipped (0.16.0). Until now only the x402 binding applied this rule; a caller using the ledger directly could open
  a changed-price retry while the first payment was unknown. An `approved` attempt of that operation
  whose expiry has passed is recorded `expired` (`approval_expired`) and does not block; `signing` and
  `unknown` never lapse on time. `canAttempt` cannot see the operation (it has no approval) and is
  unchanged: `begin` is the authority. `operationKeyOf` now lives in the ledger module and is still
  exported from the package root.
  Migration: code that opens several concurrent attempts for one request on purpose must give each its
  own `operationId`.
- `createDemandDeskWallet` with `replayGuard` signs only an intent whose ledger record is `approved`.
  A missing record, or a `refused`, `expired` or `not_settled` one, now throws
  `DemandDeskNotApprovedError` (`code: "vault_spend_not_approved"`, `state` = the record's state or
  `"absent"`) before any signer call, where 0.30.1 signed without touching the ledger. A new spend on a
  closed intent needs a fresh `ledger.begin` under a new decision id. `vault_spend_replay` for
  `signing`, `unknown`, `completed` and `paid_incomplete` is unchanged. Without `replayGuard`
  nothing changes.
- New optional `replayGuard.approvalOf(tx, context)`: decode `{ amountAtomic, payTo?, decisionId? }` from
  the transaction itself; each field given must equal the approval on record, else
  `DemandDeskNotApprovedError` with `detail: "claim_mismatch:<field>"` and the record stays `approved`.
- New exports: `DemandDeskNotApprovedError`, `DEMAND_DESK_NOT_APPROVED_REASON`.

Still open, documented and unchanged: a ledger file has one writer per path, no lock and no `fsync`;
use `sharedFileOutcomeLedger` and one process per file. A completed operation retried under a new
intent is not refused by the ledger (only unresolved attempts are visible per operation).

## 0.30.1 (2026-12-04)

Patch release on 0.30.0 for `createBuyerFetch` only: fewer duplicate free intel reads, refusal
messages that name the seller and the governing option, and opt-in attribution. The merchant-card
cache is opt-in: `merchantCardCacheMs` defaults to 0, so every payment reads the card as 0.30.0
did, except that an identical read still in flight, sent less than `intelTimeoutMs` earlier, is
shared. Set, the cache can delay a wash flag that appears on a seller's card by up to that long.
The preflight is never kept.

- `createBuyerFetch` shares an identical free intel read already in flight (the preflight or
  the merchant card) instead of sending it again. With the new opt-in `merchantCardCacheMs`
  (default 0, none kept; at most 300000 and 256 cards per instance) it reuses a merchant card that
  answered 2xx with a JSON object for the same seller for that long. Preflight answers are never
  reused, so each payment still gets its own decision. Outages, 4xx, 429 and unreadable cards are
  never kept, and an intel outage still refuses. Each caller keeps its own deadline: one caller's
  timeout does not cancel the shared read for the others. A read is shared only with payments that
  start less than `intelTimeoutMs` after it was sent. A card's age counts on both the monotonic and
  the wall clock, so neither a clock step nor a suspended host stretches it. Only the answer to the
  newest request for a card is kept: when an answer to an earlier request arrives after a newer
  one, no card is kept and the next read asks intel again.
- `BuyerFetchBlockedError` messages name the seller, the exact reason code and the option that
  governs it: `[twzrd-buyer-fetch] <reason>; seller: <payTo>; setting: <option>`, then
  `; intel: <reason_codes>` and `; detail: <text>` when present (an outage now shows the intel
  status, such as `[twzrd] preflight HTTP 429`). New `seller` and `setting` properties. `reason`,
  the decision rows and every default are unchanged. Code that compared the whole message to
  `[twzrd-buyer-fetch] <reason>` should compare `reason`.
- `createBuyerFetch` takes an opt-in `attribution: { integration, runId }` for the free preflight
  (`X-TWZRD-Integration`, `X-TWZRD-Run-Id`, and `X-Twzrd-Caller` set to `<integration>@<version>`).
  Omitted, nothing is added and no `TWZRD_ATTRIBUTION_*` variable is read, as before. A malformed
  value throws at construction.

## 0.30.0 (2026-12-04)

Minor release, because allows become refusals: on a network that is not Solana, every payer
seat now refuses an offer whose validity window is missing, malformed or over the cap (300 s by
default) before anything is signed.

- Breaking: a payment requirement with no maxTimeoutSeconds, or with one that is zero, negative, or not a whole number, is now refused on every non-Solana network (a requirement that names no network counts as non-Solana), before anything is signed. The default cap is 300 seconds (maxValidityWindowSeconds). Adapters that rebuild X402SelectedRequirements field by field must pass maxTimeoutSeconds through.
- **Signed payment authorizations are capped at a 300 s validity window.** An `exact` (or
  `upto`) offer's `maxTimeoutSeconds` sets `validBefore` on the signed authorization, so the
  seller chose how long the signed payment stayed settleable; only Gateway batching offers were
  capped before (8 days, 0.26.0 F4). A one-year window stays collectable long after the hourly
  budget ledger stops counting its one-hour hold, so a seller could hoard approved signatures
  and settle them outside the hour the budget counted them in. Every payer seat now refuses an
  offer on any network that is not Solana whose window exceeds `maxValidityWindowSeconds`
  (default 300), or whose `maxTimeoutSeconds` is missing, zero, negative, NaN, infinite or not
  an integer, with `max_validity_window_refused`, before intel and before any signature:
  `createGuardedX402Fetch` (its `maxValidityWindowSeconds` also reaches its TWZRD evaluator,
  unless `twzrd.maxValidityWindowSeconds` sets one), `createBuyerFetch`, the official-client /
  pay-kit / x402-solana
  hooks, `safeFetch`, `wrapFetchWithTwzrdGate`, `withTwzrdGuard` (its first offer as well as
  the others; the option is now passed to its resolved config), `createTwzrdPayingFetch` and
  `createTwzrdPolicyFetch` (every offer, before the card lookup and before the policy runs, as a
  `TwzrdWashAbortError`, so the refusal never reads as a dead origin and pays the fallback
  route; both take `maxValidityWindowSeconds` and validate it at construction) and the MCP
  `twzrdOnPaymentRequested` hook (via the resolved config, so `createTwzrdCloudflareX402Approval`
  too), plus the wash seat and `twzrd-x402-gate/cloudflare-base` (both below). Solana is an exact, trimmed,
  case-insensitive list (`solana`, `solana-devnet`, `solana-mainnet`, `solana-testnet`,
  `solana-mainnet-beta`, `solana:mainnet`, `solana:devnet`) plus `solana:` followed by one of
  three Solana network references, compared case-sensitively: mainnet `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, devnet
  `EtWTRABZaYq6iMfeYKouRu166VU2xqa1` and testnet `4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z`. Only
  those three Solana network references are exempt; everything else is capped, including x402
  v1 EVM names (`polygon`, `avalanche`, ...), look-alikes such as `solana-evil` or
  `solana:../x`, any other `solana:` reference (a full genesis hash, a reference one
  character off or lower-cased, a base58 word such as `solana:attacker`), an empty string and
  an offer with no network.
  A Solana label outside the listed names (for example a bare `devnet`, `testnet` or `localnet`,
  `solana:testnet`, `solana:localnet`, a bare `mainnet-beta` or a bare genesis hash) is capped
  like any other network, so a Solana offer under such a label needs a `maxTimeoutSeconds`
  within the cap. Gateway batching keeps its 8-day rule where Circle's client signs it (below),
  and Solana offers are not checked (x402-solana signs a transfer, not a validity-window
  authorization). Callers that knowingly want longer windows
  raise the option; a malformed window refuses whatever the option says. The cap applies
  whatever the offer's `scheme` says, so a scheme the gate does not know is capped too.
  (`auth-capture` and `batch-settlement`, whose @x402/evm clients also sign now +
  `maxTimeoutSeconds`, are refused outright on their own.) The shared check is
  exported as `maxValidityWindowRefusal(requirements, maxSeconds)`, with
  `resolveMaxValidityWindowSeconds`, `MAX_VALIDITY_WINDOW_REFUSED` and
  `DEFAULT_MAX_VALIDITY_WINDOW_SECONDS`.
- **Every `accepts` entry is checked, including one that differs from another only in its
  window.** `withTwzrdGuard`, `wrapFetchWithTwzrdGate`, `safeFetch`, `createTwzrdPayingFetch`,
  `createTwzrdPolicyFetch` and the MCP hook check each distinct entry of a 402, and two entries
  counted as one when recipient, amount, asset and network (lower-cased) agreed. A seller could list a 60 s
  entry the client passes over (a scheme in another case, or an `extra.paymentFlow` it ranks
  lower) next to a one-year entry it signs, and only the 60 s entry was checked. Two entries now
  count as one only when `scheme`, `maxTimeoutSeconds` and `extra` agree as well, and the
  network as written (@x402/core matches it case-sensitively), so such variants also count
  separately toward the eight-offer limit: a seller that lists one asset on five networks, each
  as an EIP-3009 and a Permit2 entry, now shows ten offers and is refused
  `too_many_payment_options` (0.29.0 counted five). An `extra` that is a class instance, has a
  getter or a `toJSON` method, holds a cycle, or is too large to read never counts as the same
  offer as another entry.
- **Gateway's 8-day rule covers only what Circle's client signs.** A Gateway batching offer
  keeps the 8-day rule only when its scheme is exactly `exact` (compared as written, as
  @x402/core matches it) and it signs EIP-3009 (`extra.assetTransferMethod` absent or exactly
  `eip3009`). @x402/evm signs a Permit2 transfer when `assetTransferMethod` is
  `permit2`, and for `upto`, whatever `extra.name` says, with a deadline of now +
  `maxTimeoutSeconds`. A Gateway-named offer that asks for either is now capped like any other,
  in the main entry and in `twzrd-x402-gate/cloudflare-base`.
- **Adapters must pass `maxTimeoutSeconds` through.** Code that builds an
  `X402SelectedRequirements` field by field for `evaluateBeforePaymentCreation` or
  `createTwzrdBeforePaymentHook` and drops `maxTimeoutSeconds` now refuses every non-Solana
  offer. The APN prepare/approve example did; it now copies the field.
- Behavior change (shared spend ledger): a signed payment's hold counts against the hourly budget for one hour, or until its authorization expires if that is later. The expiry is the validBefore the payment header signs (signing time + maxTimeoutSeconds when the header names none), and never later than signing time + maxValidityWindowSeconds. Committing the payment does not end that count. A settlement header claiming success, or the cleanup of a hold whose owner can no longer resolve it (a dead process on this host, or another host's hold after 15 minutes), commits the spend, which then counts from the commit for one hour or until the expiry, whichever is later: the claim is the seller's word, and an authorization that never settled can still be collected until it expires. So with a raised cap, an honest settlement also holds the budget until its authorization expires. Under the default 300 s cap a commit always counts for the hour, so nothing changes unless you raise the cap; a Gateway batching authorization (up to 8 days) still counts for one hour (see the known gap below). Ledger files from older versions still load and behave as before. A 0.29.0 or older process sharing the file counts each signed payment for one hour only.
- **The wash seat checks the window it hands on.** `evaluateWashOnlyBeforePayment`,
  `createTwzrdWashBeforePaymentHook` and `createTwzrdPayingClient` refuse
  `max_validity_window_refused` before intel, under the same rules, with a
  `maxValidityWindowSeconds` option (default 300; the hook and the client validate it when built).
  In 0.29.0 `mapWashRequirements` dropped `maxTimeoutSeconds`, so the wash check never saw the
  window the client signs from: a Gateway batching offer asking for ten years read clean on the
  copy and was handed to the signer by `createTwzrdWashBeforePaymentHook` and
  `createTwzrdPayingFetch`. `mapWashRequirements` and `mapX402SolanaRequirements` now carry
  `maxTimeoutSeconds` and `extra` on every entry, as given, so a malformed window still refuses
  on the copy and a pinned Gateway offer is still read as one. `createTwzrdPayingFetch` passes its
  own cap to the wash check, so a raised cap is not re-read as 300. Found by PR #456.
- **`twzrd-x402-gate/cloudflare-base` reads the window and the Gateway domain.**
  `createTwzrdCloudflareBaseApproval`, `withTwzrdBasePreflight` and `twzrdBasePreflight` read
  neither `extra` nor `maxTimeoutSeconds` before 0.30.0, so they approved any validity window and
  any Gateway `verifyingContract`. They now refuse a Gateway batching offer whose contract,
  version or window the main entry refuses (`gateway_verifying_contract_refused`,
  `gateway_version_refused`, `gateway_timeout_refused`) and cap every other offer at
  `maxValidityWindowSeconds` (default 300; `max_validity_window_refused`). The module still
  imports nothing; a test checks that its copy of the rules agrees with the main entry. Found by
  PR #456.
- Not capped: `evaluate_x402_resource`, `twzrdApprovePayment` and
  `createTwzrdIntelligenceProvider` score or approve and hand nothing to a signer, so they do not
  apply the cap. Code that signs from one of their answers should use a guarded entry above, or
  call `maxValidityWindowRefusal` first.
- Known gap, accepted: Circle's client signs a Gateway batching authorization with
  `validBefore` = now + max(`maxTimeoutSeconds`, 7 days + 100 s), so a 300 s cap cannot hold
  there and Gateway keeps its 8-day rule. An unsettled Gateway authorization can stay collectable
  for days while its spend-ledger hold counts for one hour under the default cap. The exposure is
  bounded by the buyer's Gateway balance. The exemption covers only an `exact` offer that signs
  EIP-3009, so the stock @x402/evm Permit2 path cannot use it. The gate cannot tell which client
  will sign. @x402/evm's own `exact` client signs such an offer for the domain name
  "GatewayWalletBatched" with the offer's `asset` as `verifyingContract`. When `asset` is
  USDC, USDC does not accept that signature. When `asset` is the Gateway wallet, the signature
  is made for Gateway's own domain, and the same 8-day rule and this gap apply.

## 0.29.0 (2026-11-29)

- **`createBuyerFetch` first-buyer opt-in.** A seller Intel has never evaluated
  (`null_reason: unknown_subject`) stays refused by default. A buyer that means to be one of
  its first independent payers passes `refuseUnevaluated: false` and
  `refuseWashUnknown: false` together, with `hourlyBudgetCap` set. Only the literal `false`
  is accepted; one flag without the other, or no hourly cap, throws a `TypeError` at
  construction. `TWZRD_REFUSE_UNEVALUATED` and `TWZRD_REFUSE_WASH_UNKNOWN` are still not read.
  - With the opt-in, a never-evaluated seller signs at or under its card's
    `recommended_cap_usdc` (at most $0.10 today), `maxPricePerCall` and the hourly cap. The
    decision row is `warn` with `twzrd_unevaluated_within_cap_<price>_le_<cap>`.
  - Still refused: `wash_flagged: true`, a `block` decision, a card with no finite cap, a
    price above the card cap, a preflight outage and a merchant-card outage.
  - The relaxation applies to a never-evaluated seller only. An evaluated seller without a
    full wash answer still refuses with `twzrd_wash_unknown`.
  - A never-evaluated seller costs one extra free preflight and merchant-card read.

## 0.28.1 (2026-11-24)

Security patch on 0.28.0, which is deprecated on npm. 0.27.0 and earlier are not affected.
Upgrade every process that writes a shared spend ledger file: a 0.28.0 writer still releases
signed holds in it.

- **A signed payment stays counted until it settles.** 0.28.0 released a buyer spend hold after
  the payment was signed on four seller-controlled signals:
  1. `success: false` in the settlement header, at any status, `200 OK` included;
  2. a failed response with no settlement header;
  3. `success: true` with a settlement reference the ledger had already counted;
  4. in `createMppSpendAccounting`, a failed charge with no receipt, or a 409/410/429
     rejection of a session voucher.

  The seller can still settle a signed payment, so a seller that never delivered could take a
  fresh signature on every retry, past the hourly budget and every other cumulative cap on the
  ledger. The per-call price cap still held. Now only a hold that never signed is released. A
  signed hold is committed by a settlement, or when its process is gone, and otherwise counts
  for its window. `createBuyerFetch`, `createGuardedX402Fetch` and `createMppSpendAccounting`
  all follow this. The ledger's `releaseAsync` returns `false` for a signed hold, and the MPP
  `recordResponse` returns `pending` where it returned `released`. A settlement reference
  already counted commits the new signed hold at its own amount, without the reference:
  `commitAsync` resolves `false` and MPP reports `duplicate`.
- **Recovery signatures are counted.** `createGuardedX402Fetch` keeps its documented
  `onPaymentResponse` recovery behaviour. Each signature, the first and every recovery retry,
  reserves and marks its own hold, and none of them is released by the seller's answer, so 100
  calls against a seller that always asks again sign 5 times under a $0.005 hour at $0.001.
- **MPP session high-water is the signed voucher total.** A session commit now records
  `max(signed voucher total, receipt spent)` as the channel high-water. In 0.28.0 a seller
  reporting `spent` below the voucher it holds lowered the spend that other channels and
  charges in the same cap window saw. A receipt claiming more than was signed still leaves the
  hold pending. A committed voucher resolves, at zero, the signed holds on the same channel
  whose totals its high-water covers, as orphan resolution already did, so a rejected voucher
  does not stay counted beside the voucher that replaced it.
- New `test/signed-hold-stays-counted.test.ts` and extended `buyer-fetch` and
  `mpp-spend-accounting` tests: 100 hostile calls (402, `200` with `success: false`, 403,
  500, a reused reference, a recovery hook) give 5 signatures; 100 MPP charges answered 402,
  403 or not at all create 5 credentials under a $0.005 cap; 100 refusals before signing sign
  nothing and leave the hour for a valid call.

## 0.28.0 (2026-11-24)

Minor release. Behavior changes for `createBuyerFetch`, `createGuardedX402Fetch` and the
buyer Path A defaults; read the first three items before upgrading.

- **Durable, settlement-aware spend ledger v2 (`.twzrd/spend-v2.jsonl`).** Buyer spend is now a
  hold written before signing and settled from the paid response: a settlement header with
  `success: true` and a transaction commits it; `success: false`, or a failed response with no
  settlement header, releases it; anything else stays held and counted. A hold whose process
  died is committed if it was signed and released if not; another host's hold after 15 minutes.
  `createBuyerFetch` moves from `.twzrd/spend.jsonl` to `.twzrd/spend-v2.jsonl`: spend recorded
  in the old file is not counted unless `spendLedgerFile` points at it. 0.27.0 rows replay as
  committed spend, and hold rows keep `micro: "0"` (amount in `hold_micro`) so a 0.27.0 reader
  of a v2 file counts committed spend only.
- **Cross-process budgets.** Ledger writes take `<file>.lock`, created whole by hard-linking a
  fully written temp file and held for one read plus one append, never across network work. The
  hold API (`reserveAsync`, `reserveChannelAsync`, `markSignedAsync`, `commitAsync`,
  `releaseAsync`, `commitSettlementAsync`) waits on timers and rejects after 3 s with
  `spend ledger lock timeout`, which refuses the payment. Stale locks (a dead pid on this host
  after 5 s, another host after 15 minutes, an unreadable lock after 5 s) are removed under a
  `<file>.lock.reaper` mutex that re-checks the lock before removing it; a reaper left by a
  crash is named in the timeout error. A pid is trusted only for the same host identity
  (hostname plus, on Linux, PID namespace and boot id), so containers sharing a hostname are
  separate hosts; hosts sharing a file must keep their clocks in sync. The synchronous
  `SpendLedger` methods stay: reads take no lock and skip an unterminated last line only while
  the lock is held (otherwise they refuse); `record` never waits or sleeps the thread: when
  another process holds the lock it writes the row to a per-writer pending journal that every
  read counts at once and the next locked write (or `flushPending()`, or the writer's exit) folds
  into the chain. Rows are appended without `fsync`: they survive a process crash, not a power
  loss. Every
  operation still replays the whole file (about 150 ms at 100,000 rows on one machine).
- **`createGuardedX402Fetch` hourly budget is durable.** It moves from process memory to the
  ledger above (`spendLedgerFile`, `budgetScope`), with the same hold/settle rules. It now reads
  v1 `X-PAYMENT-RESPONSE` as well as `PAYMENT-RESPONSE`, and a ledger write that fails after a
  paid response no longer replaces that response with an error.
- **Path A default: no `/trust` purchase.** With a paying `x402Fetch`, `requireReceipt` now
  defaults to `false`; it was the $2.50 material-allow rule (`DEFAULT_BUYER_REQUIRE_RECEIPT`,
  still exported). The $0.001 `/quick` hop on warn is unchanged.
- **Intel's recommended cap is enforced.** `createBuyerFetch`, `createGuardedX402Fetch` and
  the quote-only offer helpers refuse an amount above the card's
  `maximum_recommended_spend_usdc` (or `recommended_cap_usdc`) with
  `intel_recommended_cap_exceeded`, converted exactly instead of through a float.
- **`createBuyerFetch`**: new `buyerWallet` (sent to preflight as given), `allowWarn` (default
  `true`; `false` refuses a warn with `intel_warn_not_allowed`); a `decision: block` card
  refuses with `intel_decision_block`.
- **MPP settlement accounting**: new `createMppSpendAccounting` (charge and session holds on the
  same ledger; session spend follows the channel's cumulative high-water and never reconciles
  downward), wired into the MPP hook via `spendAccounting`, `spendScope`, `spendLedgerFile` and
  `onSpendHold`. Its methods return Promises, and `onSpendHold`'s `recordResponse` resolves the
  outcome.
- **Outcome ledger**: `complete()` with a passing validation records `completed` with empty
  reason codes, and a failing validation with no codes records `validation_failed`. The x402
  binding resolves a v1 payment (`X-PAYMENT`, no `accepted` object) to its signing record
  through the bound call, set only after the attempt was recorded, so a v1 paid call no longer
  leaves an unresolved row.
- **Delivery receipts as an outcome rule**: new `receiptValidationRule()` (and
  `OUTBID_RECEIPT_RULE_V1`) returns `{ validate, ruleVersion }` for `outcomeLedger`. After a
  confirmed settlement it verifies a signed Outbid-Receipt v1 (header, or SSE trailer with a
  splitter) against the request, the paid terms, the settlement transaction, the payer and the
  exact response bytes: `completed` with `receipt_verified`, otherwise `paid_incomplete` with a
  `receipt_*` reason. The verifier is injected (no new dependency). The `OutcomeValidator`
  context gains `settlementTx` and `requestBody` (the bytes the buyer sent, when readable).

## 0.27.0 (2026-11-18)

Minor release. **BREAKING** for callers that relied on the fallback route: it is now opt-in, and
the implicit `outbid.sh` defaults are removed.

- **BREAKING: fallback routing in `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` is opt-in
  and host-allowlisted.** On any payment failure that was not a wash, policy, halt or abort refusal,
  the paying fetch peeked `topUrl` (default `https://outbid.sh/top`), paid `routeUrl` (default
  `https://outbid.sh/route`), then paid whatever `url` that route answered with, forwarding the
  route's `x-outbid-*` headers. It was on by default with no allowlist, so whoever held the route's
  top slot chose where every client's failed fetch was paid again.
  - New `fallbackEnabled` (default `false`). Off, the original error is rethrown and no fallback
    request is made. Setting `topUrl` or `routeUrl` alone does not turn it on.
  - New `allowedFallbackHosts`. With `fallbackEnabled: true` the factory throws a `TypeError` at
    construction unless it is a non-empty array of non-empty hostnames, `routeUrl` is set, is
    `https:`, has no userinfo and names an allowlisted host, and a given `topUrl` passes the same
    checks.
  - `topUrl` and `routeUrl` have no defaults. To keep the old behavior, set
    `fallbackEnabled: true`, `allowedFallbackHosts`, and `routeUrl` yourself.
  - The `url` a route answers with is paid only if it parses, is `https:`, carries no userinfo and
    its hostname is on the allowlist (exact, case-insensitive, no wildcards). Otherwise the call
    throws `[twzrd-x402-gate] fallback route url refused: <why>` and that url is not paid.
  - Headers stripped from the fallback hop widen from four names to `authorization`, `cookie`,
    `proxy-*`, `x-payment`, `payment`, `payment-signature`, `payment-response` and `host`, for the
    caller's headers and the route's `forward_headers` alike.
  - Fallback requests (the peek, the route and the hop, including the payer's signed retry) are
    sent with `redirect: "manual"`. A 3xx or opaque-redirect answer, or a response marked
    `redirected` is refused with a `TwzrdWashAbortError`
    whose message is `twzrd_fallback_redirect_refused` (exported as `FALLBACK_REDIRECT_REFUSED`)
    before the payer sees a 402, so an allowlisted host cannot redirect the payment elsewhere.

- **`createTwzrdPolicyFetch` refuses `policy.dailyCeilingUsd` without a `ledger` at construction.**
  Since 0.23.0 every call through such a fetch was refused with `SPEND_CAP_NEEDS_LEDGER`; the
  misconfiguration now throws a `TypeError` before any fetch exists. `evaluateIntent` and the client
  and MPP hooks keep their per-call signed block.

- **A spend ledger that throws while it is read refuses the payment in `createTwzrdPolicyFetch`.**
  A failed `spentMicro` or `firstSeen` now throws `TwzrdWashAbortError` with
  `spend_ledger_unavailable`, as a failed write already did, so it is never taken for a dead origin
  and sent to the fallback route.

## 0.26.0 (2026-11-18)

Minor release, because allows become refusals. Scored-chain decisions on a single-offer 402 are
unchanged.

- **`safeFetch` checks every `accepts[]` entry the payer could pay.** The AgentCash CLI re-fetches
  the 402 and pays an entry it picks itself, so approving only the first entry let a mixed 402 (a
  Base offer first, an Arc or attacker offer after it) pay the entry nobody checked. Every distinct
  entry now goes through the policy, with the same deduplication and eight-entry limit the fetch
  wrappers use (`src/all-offers.ts`). A refused entry blocks the call with
  `alternate_offer_refused:<reason>`; more than eight distinct entries block with
  `too_many_payment_options`. `paymentNetwork` narrows the candidates, and a network no entry offers
  blocks with `payment_network_not_offered`. The result carries `requirementsEvaluated`.

- **`observe` on an unscored network pays only listed USDC, under a 0.10 ceiling.** An Arc offer for
  1e16 base units reached the signer, and any ERC-20 on an unscored EVM chain was allowed.
  - A named asset that the USDC table does not list for that network refuses on every unscored
    network (`twzrd_non_usdc_asset`), as Solana labels already did.
  - New `unscoredMaxUsdc` option: default `0.10` per call, `TWZRD_UNSCORED_MAX_USDC` where env is
    read, an explicit `null` for no ceiling. Above it the gate refuses with
    `twzrd_over_unscored_cap_<price>_gt_<cap>`. An unknown price refuses with
    `twzrd_unscored_price_unknown`.
  - A merchant card that answers 404 stays an allow, now under that ceiling.
  - `createTwzrdMppIntegration` with `allowUnscoredNetwork` uses its required
    `policy.maxAmountUsd` as the ceiling unless `unscoredMaxUsdc` is set. Tempo assets on the MPP
    guard's USD list are no longer checked against the x402 USDC table.
  - `strict` and `createBuyerFetch` are unchanged: they refuse unscored chains before intel.

- **Circle Gateway batching offers are pinned to Gateway.** Circle's batching scheme signs the
  EIP-712 domain with the `extra.verifyingContract` and `extra.version` the seller names, and
  stretches `validBefore` with `maxTimeoutSeconds`. An offer with `extra.name:
  "GatewayWalletBatched"` now refuses before intel, in every mode and at every seat that checks
  requirement fields, when:
  - its `verifyingContract` is not one of Gateway's wallet contracts
    (`gateway_verifying_contract_refused`);
  - its `version` is not `"1"` or `"2"` (`gateway_version_refused`);
  - its `maxTimeoutSeconds` is above 8 days or is not a non-negative integer
    (`gateway_timeout_refused`).

  Offers without that name are untouched.

- **`createTwzrdPayingFetch` and `createTwzrdPolicyFetch` refuse a 402 nobody can read.** A 402 with
  no `PAYMENT-REQUIRED` header and a body that is not JSON was handed to the x402 payer. The payer
  threw a plain error, and the paying fetch took that for a dead origin and paid its fallback route.
  It now throws `twzrd_payment_required_unreadable` as a wash abort, as an undecodable header
  already did. `withTwzrdGuard` and `wrapFetchWithTwzrdGate` still pass such a 402 on, because the
  payers they wrap may read another dialect.

## 0.25.1 (2026-11-18)

Patch release. Two allows become refusals on the unscored-network `observe` path, the default for
entry points other than `createBuyerFetch`. Neither changes a scored-chain decision.

- **A non-canonical `eip155:` network is refused in every mode (`network_malformed`).** An id whose
  chain reference is not a plain decimal (`eip155:08453`, `eip155:0x2105`, `eip155:8453.0`, a sign,
  a suffix, whitespace, full-width digits) counted as an unscored chain, so `observe` allowed it,
  while payment clients read the number leniently and could sign for the scored chain it names
  (Base, 8453). Such an offer could carry a seller the scored path would block. It now refuses in
  `observe` and `strict` alike, before intel is called.

- **A merchant-card outage refuses on the unscored-network `observe` path.** On a chain TWZRD does
  not score (Arc, Arc testnet, Base Sepolia, Polygon and others), `observe` mode still GETs the
  payee's merchant card for the wash check. When that card did not answer (5xx, 429, non-JSON body,
  thrown or timed-out fetch), 0.25.0 and earlier kept the observe allow even under the default
  `failOpen: false`, so the default config signed for a seller whose wash check never ran. It now
  refuses with `twzrd_card_unreachable_fail_closed`, as the scored path already did.
  - `failOpen: true` (or `TWZRD_FAIL_OPEN=true` where read) keeps the old allow and reports
    `cardUnreachable: true`.
  - A card that answers without a wash signal is unchanged on `observe`: no `twzrd_wash_unknown`
    there. `strict` (and `createBuyerFetch`) is unchanged: it refuses unscored chains before intel.
  - `createTwzrdMppIntegration` with `allowUnscoredNetwork` now refuses a card outage too; that
    integration pins `failOpen: false`.

## 0.25.0 (2026-11-17)

Minor release. Pricing Arc USDC changes what a guarded fetch with a spend rule accepts or refuses
on Arc, so it ships as a minor version; the `AbortSignal` fix is a bug fix with one new refusal,
`request_aborted`, for a call the caller has already abandoned. Upgrading from 0.24.0 is otherwise
safe.

- **Arc USDC is in the USDC table.** Circle's Arc (`eip155:5042`) and Arc testnet
  (`eip155:5042002`) USDC, `0x3600000000000000000000000000000000000000` with 6 decimals as
  Circle's Gateway lists it, now counts as USDC. Matched by CAIP-2 id only; there is no `arc`
  alias, because `classifyNetwork` has none.
  - An Arc USDC offer is now priced, so `createBuyerFetch` and a guarded fetch with a spend
    rule no longer refuse it as `unsupported_or_non_usdc_asset`. `@twzrd1111/mandate` is
    unchanged: its chain list (Solana, Base) still refuses Arc as `chain_not_allowed`.
  - Arc is still not reputation-scored (`network_not_scored`), so the unsupported-network
    mode decides. In `strict`, which `createBuyerFetch` always uses, it is refused before
    signing. In `observe`, the default elsewhere, a guarded fetch with a spend rule now
    reaches the hook and proceeds as `unknown` within its USDC caps, as it already did
    with no spend rule.
  - Any other asset on Arc no longer has a USD price. Before, it was read as amount / 1e6,
    as if it were USDC.

- **A caller's timeout or abort is honoured on the paid request (`createGuardedX402Fetch`).** On
  Node 24 (seen on v24.22.1, undici 7.30.1) a cloned `Request` stops following its source's
  `AbortSignal` after a garbage collection, and `@x402/fetch` sends the paid retry as
  `fetch(clonedRequest.clone())`. A call with `AbortSignal.timeout(300)` could then ignore the
  timeout once the payment was signed, and wait for the seller (about 300 s in our tests). The
  guarded fetch now:
  - sends every request of the call under the caller's own signal, so the request is cancelled,
    not only the promise;
  - rejects with the signal's own `reason` (for example `TimeoutError`) as soon as it fires, or at
    once, before any request or signature, when it is already aborted;
  - removes the abort listener it added when the call settles.
  - A payment the signer already produced stays counted against the budget. If the signal fires
    while the pre-sign checks are still running, the abandoned call is refused with
    `request_aborted` before the signer runs: nothing is signed and no budget is charged.
  - `init.signal` wins over a `Request` input's own signal; an explicit `signal: null` means no
    signal, as in `fetch`. A call with no signal is unchanged.
  - Nothing else changes. Callers on other Node versions get the same behaviour; the bug it works
    around was only observed on Node 24.

## 0.24.0 (2026-11-17)

Security release. Every item but the Lighthouse one turns an allow into a refusal, so
this ships in a minor release. The changes are on `createTwzrdPolicyFetch`, `createTwzrdPayingFetch`,
Payment Control, the requirement reader, `requireOfferBinding` and the Base Worker
approval. The first six are payments the package signed or left uncounted through 0.23.0.

- **A 402 whose `PAYMENT-REQUIRED` header cannot be read is refused.**
  `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` read the header with the strict
  base64 reader. When that reader refused it (missing `=` padding, or unused low bits
  set), both handed the 402 to the payer unchecked, and the x402 client decodes with
  `atob`, which takes such text: the wash check, every policy check and the ledger were
  skipped. Both now throw `TwzrdWashAbortError` with `twzrd_payment_required_unreadable`
  (new export `PAYMENT_REQUIRED_UNREADABLE`) before the payer sees the 402. A 402 with
  no header and no JSON body is still handed over, as before: the x402 client cannot pay
  it. Do not wrap a payer for another 402 dialect in these two functions.
- **`createTwzrdPolicyFetch` books a payment when it is sent.** It booked only when the
  paid response was 2xx. A seller that took the signed payment and answered an error,
  another 402, or closed the connection was never counted against `dailyCeilingUsd`, a
  mandate's monthly ceiling or `newCounterpartyCap`. The amount is now recorded when the
  request carrying `PAYMENT-SIGNATURE` or `X-PAYMENT` passes through the gated fetch,
  whatever the answer. A payment that never reached the seller is therefore counted
  too. A 402 the payer does not pay still books nothing. A payer that sends its payment
  outside the gated fetch is booked on a 2xx only, as before; send through `gated`.
- **The booking names the recipient that was paid.** With several offers in one 402 the
  costliest offer's recipient was booked, whichever one the client paid, so a seller
  could list a dearer decoy and stay under `newCounterpartyCap`. A v2 payment names the
  requirement it pays, and that offer is booked. A v2 payment naming a requirement the
  call did not clear is refused before it is sent (`payment_differs_from_approval`).
  A v1 payment, or a header in the payer's own format, books every recipient it could
  be paying, each at its own price, and the cumulative scopes once at the costliest.
- **A payment the ledger cannot record is not sent.** A failed ledger write after a 2xx
  was thrown as an ordinary error, which `createTwzrdPayingFetch` reads as a dead origin
  and routes around by paying again. The write now happens before the paid request
  leaves, and a failure throws `TwzrdWashAbortError` with `spend_ledger_unavailable`
  (new export `SPEND_LEDGER_UNAVAILABLE`).
  `twzrd.safeFetch` without a WAL still records after the payer returns. When that
  write fails it now keeps the amount held against `maxSpend` for the life of the
  process; it released the hold, so every later call signed again under a ledger
  that could be read and not written. Another process reading the same ledger file
  does not see the held amount: use `svmWal` where that matters.
- **EVM recipients are compared without regard to letter case.** `blocklist`,
  `allowlist`, `payeeBlocklist` and the `counterparty:` ledger scope compared the
  recipient as text, so a blocklisted Base address was paid in its other spelling and
  `newCounterpartyCap` counted each spelling separately. A `0x` 40-hex recipient is now
  compared and keyed in lower case (new export `counterpartyScope`). Rows an older
  ledger holds under a mixed-case scope still count for that spelling. Solana recipients
  are unchanged.
- **`auth-capture` offers are refused** with `auth_capture_refused` (new exports
  `AUTH_CAPTURE_REFUSED`, `isAuthCapture`), on any network and on every entry point that
  reads the requirement. The offer's `extra.feeRecipient` can take up to
  `extra.maxFeeBps` of the payment (the x402 client accepts up to 10000, all of it) and
  `extra.captureAuthorizer` decides when it is captured; the gate scores payTo only. It
  was evaluated as an exact payment to payTo. The Base Worker approval
  (`createTwzrdCloudflareBaseApproval`, `withTwzrdBasePreflight`) now refuses any Base
  entry whose scheme is not `exact` (`scheme_not_exact`); it never read the scheme.
- **`upto` offers on Solana are refused** with `svm_upto_refused` (new export
  `SVM_UPTO_REFUSED`, check `isSvmUpto`). The x402 SVM client opens a payment channel:
  the deposit is `amount`, the payee is `extra.feePayer`, the settlement signer is
  `extra.receiverAuthorizer`, and `extra.splits` names recipients. It was evaluated as a
  transfer of at most `amount` to payTo, and `requireOfferBinding` accepted such an
  offer. `upto` on an EVM network is unchanged: a Permit2 authorization to payTo capped
  at `amount`. `challengeHashV1` and `x402RequirementsToIntent` throw on both refused
  schemes, as they do for `batch-settlement`.
- **A bound transaction's token-account create must be CreateIdempotent funded by the
  fee payer.** Under `requireOfferBinding` a plain Associated Token Account `Create`
  (data `[0]` or empty) is refused with `ata_create_not_idempotent`, and a create whose
  funder is not the transaction's fee payer with `ata_create_funder_not_fee_payer`. A
  seller could otherwise have a sponsored buyer pay the recipient account's rent in SOL
  on top of the quoted price. A buyer who is the fee payer may still fund it.
- **A bound transaction's message must be legacy or v0.** Any other version is refused
  with `transaction_version_not_allowed`, read from the wire bytes before a decoder
  runs. It was already never read as bound, but only because the decoder threw. Address
  lookup tables stay refused.

Two items line the bound-transaction check up with the x402 SVM facilitator (`@x402/svm` 2.31.0):

- **Lighthouse assertion instructions are allowed in a bound transaction.** Wallets such
  as Phantom add Lighthouse (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`) assertions to
  what they sign. The facilitator accepts them anywhere and in any number when the first
  data byte is 2 to 17; the gate refused every one with `program_not_allowed`, so a
  payment that would have settled was blocked. The same set is now allowed. Any other
  Lighthouse instruction (0 and 1 write and close memory accounts) is refused with
  `lighthouse_instruction_not_allowed`. This is the one item here that turns a refusal
  into an allow.
- **`requireOfferBinding` refuses an offer that sets `extra.memo`** with
  `bind_seller_memo_conflict` (new exports `BIND_SELLER_MEMO_CONFLICT`,
  `offerSetsSellerMemo`), before `composeBoundTransaction` is called. For such an offer
  the facilitator requires exactly one Memo instruction carrying the seller's text. A
  bound transaction carries the bind memo, so the gate passed a transaction (two memos,
  or the bind memo alone) that the facilitator then rejected, after the buyer had signed.

## 0.23.0 (2026-11-17)

Changes an allow into a refusal for one misconfiguration, so this ships in a minor release.
It also fixes spend that `createTwzrdPolicyFetch` did not record under concurrent calls.

- **A cumulative cap with no spend ledger refuses.** `dailyCeilingUsd`, `monthlyCeilingUsd`
  and `newCounterpartyCap` are read from a spend ledger. Through 0.22.1, setting one and
  passing no `ledger` skipped the check: every intent was allowed and nothing reported
  that the cap was off. `evaluateIntent` now returns a signed block with
  `SPEND_CAP_NEEDS_LEDGER` (new export) and a reason naming the cap
  (`NEEDS_LEDGER_DAILY_CEILING`, `NEEDS_LEDGER_MONTHLY_CEILING`,
  `NEEDS_LEDGER_NEW_COUNTERPARTY_CAP`). It is a configuration refusal: on its own it
  carries no `twzrd_budget_exceeded` and no `budgetRemainingUsdc`. These codes are not in
  the closed `payment_decision.v1` reason enum, so `paymentDecisionRecordFromToken` throws
  on such a token, as it does for a halt. The x402 client hook, the MPP hook
  and `createTwzrdPolicyFetch` refuse the same way, before any payment is built.
  To keep a cap, pass a ledger (`createMemorySpendLedger()` for one process, a
  file-backed one to survive a restart). Per-payment caps (`maxAmountUsd`,
  `maxPerTransactionUsd`) need no ledger and are unchanged.
- **Concurrent calls through one `createTwzrdPolicyFetch` are each recorded.** The fetch
  kept the offer it had cleared in one slot shared by every call on the instance. With
  two calls in flight, the first to finish recorded the other's amount and cleared the
  slot, so the second paid call was never recorded on the ledger; and both were checked
  against a cumulative ceiling before either was recorded, so together they could pass
  it. Through 0.22.1. Each call now keeps its own offer, an amount cleared to pay counts
  against `dailyCeilingUsd`, a mandate's monthly ceiling and `newCounterpartyCap` until
  the call ends, and offers are cleared one call at a time. Calls that are not
  concurrent behave as before. The reservation is per instance: two instances, or two
  processes, that share one ledger can still clear payments at the same moment, so hold
  one policy fetch per ledger. A payer that calls the gated fetch outside the call's
  async context (from its own queue or an event callback) shares one slot, as before.

## 0.22.1 (2026-11-16)

No allow/refuse decision changes. Discovery picks and the `onWarnUpsell` path can change.

- **A route template is never called (x402-foundation/x402#4284).** A listing whose URL
  is a route template (`/quote/:ticker`, `/item/{id}`, `/docs/[slug]`, raw or
  percent-encoded once or twice) is not a resource. `pickCallable` skips it, and the
  `twzrd-cold-start` hop never probes it, so the hop can land on a different host.
  `isRouteTemplateUrl` (new export) is the check; `isCallableListing` (new export)
  applies it, with the catalog's own flag, to a directory listing.
- **Directory rows read as served.** `normalizeDirectoryRow` reads a
  `/v1/intel/resources` row's live-402 state from `flags.has_live_402` or
  `discovery.live_402_verified`, its name from `discovery.service_name`, and the
  catalog's `flags.has_callable_url`. `DirectoryListing.callable` (new, optional) is
  false for a row that cannot be requested as listed and null for a row with no URL.
  `listX402Directory` now reads the overlay's `services` array; it read none of it
  before and returned no rows. A service's first `endpoints` URL is its `resourceUrl`.
- **`onWarnUpsell` never gets a route template.** A first-hop path from the server
  that is a route template is replaced by `/v1/intel/quick/<seller>` instead of
  being passed through.
- `twzrd-safe-fetch --help` shows a concrete wallet in its dry-run example.

## 0.22.0 (2026-11-14)

Every item adds a refusal or narrows what is read; none loosens one. The first three change
allow/refuse results, so this ships in a minor release, not a patch.

- **Instruction allowlist on a bound transaction (`requireOfferBinding`).** The hard
  bind check verified the memos and the first `TransferChecked`, and said nothing
  about any other instruction in the same transaction. It now refuses a bound
  transaction that carries anything but: ComputeBudget `SetComputeUnitLimit` and
  `SetComputeUnitPrice` (one of each, no accounts); the bind memo and at most one
  other memo (no accounts, non-empty UTF-8); one Associated Token Account `Create`
  or `CreateIdempotent` for the bound recipient's token account and the bound mint;
  and one SPL Token or Token-2022 `TransferChecked` with exactly four accounts.
  - `twzrd.safeFetch` returns `bind_unexpected_instruction` with
    `detail: "bound tx instruction refused: <code>"` and does not call `pay()`.
    `evaluateResourceBindLegsFromSvmTx` returns that string as its reason;
    `BOUND_TX_INSTRUCTION_REFUSED` (new export) is the prefix. The first violation
    in instruction order is the one reported.
  - Also refused: an instruction whose program or accounts are not in the static
    account list, and any transaction with address lookup tables.
  - Newly refused shapes a caller may already compose: a transfer with more than
    four accounts (multisig signers, transfer-hook accounts), a second memo beyond
    the one extra, and instructions a wallet or facilitator adds to the
    transaction (a Lighthouse assertion).
  - Not bounded: the compute unit price, and which account funds the token
    account create.
- **`requireLogInclusion` checks the receipt before the log.** A log proof says a
  leaf is in the log; it does not say the fields beside that leaf are the ones the
  issuer signed. The gate now recomputes the canonical leaf from `receipt.preimage`
  (V7 and V6 reputation receipts), requires `receipt.leaf` to equal it, and requires
  the Ed25519 signature to verify over it under the pinned receipt issuer key
  (`twzrd-receipt-ed25519-v2`), before the verifier is called.
  - New reason `twzrd_log_inclusion_receipt_invalid`. The verifier does not run,
    and `onPending: "allow"` and `refuseTofu: false` do not excuse it.
  - `result.logInclusion` gains `receipt_bound` and `leaf`. The verifier's context
    gains `leaf`. A verdict that names a different leaf is
    `twzrd_log_inclusion_failed`.
  - New policy option `receiptPubkey` (a key or a list) replaces the pin. New
    exports: `verifyReceiptBinding`, `RECEIPT_ISSUER_PUBKEY`,
    `RECEIPT_ISSUER_KEY_ID`, type `ReceiptBinding`.
  - Newly refused: a receipt signed under any other key (the retired v1 issuer
    keys included) unless the host pins that key; a V5 or attention-domain
    receipt; a receipt whose fields only encode to the signed bytes (score
    `65608` for `72`, `"72"` for `72`); and any receipt when `js-sha3` is not
    installed (optional peer; the check fails closed).
  - Not checked here: that the receipt is about the seller being paid, its age,
    and fields outside the leaf (`settlement_tx` beyond its last 32 bytes; on V6
    the three freshness fields).
- **Strict base64.** Payment fields were decoded with Node's `Buffer`, which
  accepts base64url characters, missing padding, whitespace and stray bytes, so
  one payment had many spellings. They are now read as RFC 4648 section 4 only:
  the standard alphabet, `=` padding to a multiple of four, nothing else, and no
  unused bits set, so each byte string has exactly one accepted text.
  - Read strictly: the `PAYMENT-REQUIRED` header, the `PAYMENT-SIGNATURE` /
    `X-PAYMENT` header (approval comparison, attempt echo, fulfillment record,
    settlement evidence, outcome ledger, payer extraction on the settle guard),
    the transaction of a bound payment, a held vault-spend copy, and the
    signatures on a decision token and a `twzrd.payment_decision.v1` record.
  - Outcomes for another spelling: `payment_payload_unreadable`; a blocked payment
    for an undecodable `PAYMENT-REQUIRED`; `vault_spend_unreadable`; a signature
    that does not verify (`bad_signature`); a bound transaction that is not a hard
    bind (`bind_mismatch`). An unreadable payment header on the outcome ledger's
    transport is treated as an unpaid leg, as before, so the attempt stays
    `signing` and keeps blocking.
  - Unpadded base64, which `atob` accepts, is one of the refused spellings.
    `@x402/core` and `x402-solana` write canonical base64.
  - Unchanged: `createSeededDecisionSigner` reads its secret as hex, base64 or
    base64url (operator key material), and `examples/`.
- **Docs.** The README buyer-flow section said a reachable merchant card with no
  wash answer does not refuse. From 0.13.0 it refuses by default
  (`twzrd_wash_unknown`), and a card outage refuses by default
  (`twzrd_card_unreachable_fail_closed`). The section now says so.

## 0.21.0 (2026-11-13)

The second and third items change allow/refuse results, so this ships in a minor release, not a patch.

- **`routerProfile({ failOpen })` (new export, `src/router-profile.ts`).** One frozen gate config for a router or payment proxy that runs the gate in its own process for its users. Every decision setting is written out, so a later default change does not reach it, and the env variable for a pinned setting does not move it (an option beats its env variable). Pinned: `refuseUnevaluated: false`, `refuseWashUnknown: false`, `refuseWashFlagged: true`, `washMaxUsdc: null`, `refuseUncappedWarn: true`, `preflightMinScore: 40`, `blockDecisions: ["block"]`, `gateOnCanSpend: false`, `unsupportedNetworkMode: "observe"`, `intelTimeoutMs: 2000`. `failOpen` is required and has no default; anything but a boolean throws a `TypeError`. No `attribution` is set.
  - Missing evidence does not refuse on its own: a seller intel has never evaluated is paid up to the card's `recommended_cap_usdc` (refused above it, or with no cap or no price), and a reachable merchant card without full wash coverage does not refuse. A finding still refuses: `decision: "block"`, a score below 40, a warn with no finite cap or over its cap, and `wash_flagged: true`.
  - `wash_flagged: true` refuses at any price. The profile pins `washMaxUsdc: null` (third item below), so `TWZRD_WASH_MAX_USDC` on the host does not pay a wash-flagged seller. A soft cap is a code override, `{ ...routerProfile({ failOpen: true }), washMaxUsdc: 0.02 }`, never the env variable.
  - Not pinned, so an option or env variable still reaches them, and each is off unless set: `intelBase`, `attribution`, the `.kill` / `.pause` sentinels, and `tripPauseOnBlockMs`.
  - Tested with the profile: `createTwzrdPayKitBeforePaymentHook`, `createTwzrdBeforePaymentHook`, `createTwzrdGate`, `wrapFetchWithTwzrdGate` (pass `resolveConfig(profile)`), `withTwzrdGuard` and `evaluate_x402_resource`. Not tested with it: `createBuyerFetch` (pins its own refusals), the `"mpp"` seat, `twzrd.safeFetch`, the advisory `safeFetch` and `./cloudflare-base`.
  - A changed value in the profile ships only in a minor release, with an entry here.
- **`withTwzrdGuard` and `evaluate_x402_resource` pass `refuseUncappedWarn`, `intelTimeoutMs` and `tripPauseOnBlockMs` through.** Both built their config from a hand-picked list of options that missed these three, so the env variable or the default applied instead. `refuseUncappedWarn: false` now pays an evaluated warn with no cap on these two entry points (it refused before), `intelTimeoutMs` now sets the preflight deadline (it was 2000 ms or `TWZRD_INTEL_TIMEOUT_MS`), and `tripPauseOnBlockMs` with `stateDir` now writes `.pause` on a fatal refusal (nothing was written unless `TWZRD_TRIP_PAUSE_ON_BLOCK_MS` was set).
- **`washMaxUsdc: null` means no soft cap, and `TWZRD_WASH_MAX_USDC` is not read.** An explicit `null` was treated as "not set": the env variable applied, and a wash-flagged payment at or under it was paid (`twzrd_wash_capped_*`) under a config that said wash refuses. `null` now refuses a wash-flagged seller at any price (`twzrd_wash_flagged`). Leaving the option out is unchanged (the env variable applies), and a number is unchanged (it is the cap, and it beats the env variable). `TwzrdGateConfig.washMaxUsdc` is now typed `number | null`.
  - Both resolvers follow the rule: `resolveConfig`, and the wash-default path's own (`evaluateWashOnlyBeforePayment`, `createTwzrdWashBeforePaymentHook`), whose option already documented `null` as a hard refuse but fell back to the env variable.
  - Tested with `null` under `TWZRD_WASH_MAX_USDC=1000`: `createTwzrdGate`, `createTwzrdBeforePaymentHook`, `createTwzrdPayKitBeforePaymentHook`, `wrapFetchWithTwzrdGate`, `withTwzrdGuard`, `evaluate_x402_resource`, `evaluateWashOnlyBeforePayment` and `createTwzrdWashBeforePaymentHook`.
  - `withTwzrdGuard` reads the wash cap once, when it is built, like its other settings. It handed a resolved "no cap" back through `resolveConfig` on every call, which read the env variable again, so a guard built with no cap could start paying wash-flagged sellers when `TWZRD_WASH_MAX_USDC` was set later. It no longer does. A guard built under an env cap keeps that cap, as before.
  - Not changed: the advisory `safeFetch` does not take the option and still reads the env variable; `createBuyerFetch` already had no soft cap; `wash_max_usdc: null` in a `twzrd.binding_policy.v1` policy is still rejected by `parseBindingPolicy`.

## 0.20.2 (2026-11-13)

Security fixes, shipped as a patch under the security clause of the versioning
policy below. Each one adds a refusal or narrows what is signed, paid or
recorded. One spelling case newly passes and is called out under
`allowNetworks`.

**New refusals**

- **Mistyped requirement fields.** A `payTo`, `asset`, `network` or amount that
  is present with the wrong type (an array, an object, a number where a string
  is read) is refused on every seat that reads a requirement: `payto_malformed`,
  `asset_malformed`, `network_malformed`, `amount_malformed`. They were read as
  absent, or coerced, while the payment client used the raw value. The MPP
  Solana charge guard type-checks `request` and `methodDetails` the same way,
  and refuses any sponsorship marker other than absent, `null` or `false`.
- **`batch-settlement` scheme.** Refused by the requirement reader on every
  entry point. Its client escrows a channel deposit (the seller's
  `extra.minDeposit`, or a multiple of the amount), which a cap or a budget on
  the amount does not bound.
- **Payment that differs from the approval.** `createBuyerFetch` and
  `createGuardedX402Fetch` compare the outgoing `PAYMENT-SIGNATURE` /
  `X-PAYMENT` header with the requirement that was approved (recipient, asset,
  network, amount, scheme) and refuse a mismatch: `payment_differs_from_approval`,
  or `payment_payload_unreadable` when the header is not base64 JSON. Both also
  keep a failed payment creation failed, so a scheme's or an extension's
  recovery hook no longer runs on a guarded client.
- **Solana cluster label and mint.** A requirement labeled devnet, testnet or
  localnet that names a mint other than that cluster's own USDC is refused
  (`twzrd_non_usdc_asset`) before any intel call. A devnet requirement naming
  devnet USDC, or no asset, keeps the observe-mode allow.
- **Requirement the outcome ledger cannot record.** `createGuardedX402Fetch`
  refuses it (`unrecordable_requirement`) instead of letting the signer run
  with no row. Amounts are stored in one spelling, so `"01000"` and `"1000"`
  are the same attempt.
- **Ambiguous payer on the settle guard.** `createTwzrdSettleGuard` reads the
  payer from the body the settlement rail uses (the signed transaction on
  Solana, the authorization on EVM). With no rail named, a payload carrying
  both is refused (`twzrd_payer_ambiguous`) whatever `failOpen` says. A
  caller-supplied `getPayer` is left alone.
- **Resource-scoped mandate.** `mandate.resourceAllow` is checked against the
  URL the buyer fetches, not the resource the 402 names. The bare pre-sign hook
  only sees the 402: with `resourceAllow` set it needs
  `paymentControl.requestUrl` and refuses with `mandate_resource_unverifiable`
  without it. `createTwzrdPolicyFetch` already passes the URL.
- **Base Worker seat (`./cloudflare-base`).** A 402 that lists any entry the
  seat did not score and an EVM signer could pay is refused with
  `unvetted_payment_option` before intel is called, and `failOpen` does not
  sign it: another `eip155` chain, an unrecognized or missing network, a
  mistyped entry, or a network and `chainId` that disagree. Solana and other
  non-`eip155` CAIP-2 entries are ignored as before.
- **`allowNetworks` on `twzrd.safeFetch`.** An entry matches a network id in
  full, case-insensitively. `"base"`, `"base-mainnet"` and `"eip155:8453"` all
  mean Base mainnet and match each other; none of them matches Base Sepolia any
  more. `"solana"` still means any Solana cluster, and never an `eip155` id.
  A prefix such as `"eip155"` is not a family alias: it matches nothing, and
  the offer is refused with `network_not_allowed`. Newly passing: an entry of
  `"eip155:8453"` now admits an offer the seller spells `"base"` or
  `"base-mainnet"`. It is the same chain, and it was refused before.
- **Evidence bundles.** `validateEvidenceBundle` applies its outcome rules to
  the signed preimage and requires the printed outcome to equal it
  (`outcome_contradicts_preimage`, `outcome_contradicts_decision`,
  `outcome_contradicts_signer`). `outcome_binds_decision` in
  `verifyBundleLinkage` fails when the signed verdict or outcome contradicts
  the bundle's decision. An honest bundle is unchanged.

**Narrower spending and recording**

- **Budget is booked at the go-ahead.** The pre-sign hook with Payment Control
  holds the decision's spend while its later gates run (clearance, `/quick`,
  receipt, the last halt read) and writes it to the ledger only when it lets
  the payment through. A refusal after the policy decision books nothing.
  Holds in flight count against every cap, so concurrent offers still cannot
  both clear one ceiling. Holds are per process and per ledger instance.
- **Paid trust receipt.** `evaluate_x402_resource` (and `withTwzrdGuard`) buys
  the $0.05 receipt only for a seller it approved. A wash-flagged seller, a
  seller intel has never evaluated and a score under the host's floor refuse
  with no paid call, whatever the card's decision string says.
- **Demand Desk batch signing.** `signAllTransactions` signs the batch it
  verified: the array is copied before the first await and each item is
  verified again in the same step as its signer call.
- **Offer binding.** `stampResourceBind` takes the leaf from the 402 being
  paid. A remembered v1 body is used only when it is that same offer, field for
  field, in another spelling of the same network. `twzrd.safeFetch` stamps from
  the body it just read (`currentInvoiceOnly`). `wrapFetchRememberInvoice`
  drops a URL's remembered body when its newest 402 has no v1 body.
- **Cold-start probe.** The hop probe connects to the addresses the SSRF guard
  checked, through a lookup that answers only from them, so a hostname whose
  DNS answer changes after the check cannot move the connection.
  `ColdStartDeps.pinnedFetch` is the test seam.

## 0.20.1 (2026-11-12)

- Cold-start probes now disable native redirect following and fail closed on
  every redirect response.
- Bounty preflight probes now disable native redirect following and refuse a
  redirected paid endpoint before reading or evaluating its payment challenge.

## 0.20.0 (2026-11-10)

Track 5 Binding Plane (`twzrd.binding_policy.v1` + `.kill` / `.pause` sentinels) and Track 6 SVM Execution Write-Ahead Log (`twzrd.svm_wal.v1`).

- **Track 5 Binding Plane (`src/binding-plane.ts`):**
  - `parseBindingPolicy`, `bindingPolicyToGateConfig`, and `bindingPolicyToSpendControlOptions` parse and validate the shared `twzrd.binding_policy.v1` policy envelope with section-isolated fail-closed checks (`compute` vs `payment`).
  - `checkKillSwitchFile`, `checkPauseSwitchFile`, `readSentinelState`, and atomic `writePauseSentinel` (temp file + `fsyncSync` + `renameSync`) implement `.kill` and `.pause` (`twzrd.pause_sentinel.v1`) coordination with `agent-killswitch`.
  - `twzrdApprovePayment`, `spendControlSafeFetch`, and the MPP entry points (`createTwzrdMppOnChallenge`, `evaluateTwzrdMppChallenge`, `createTwzrdMppIntegration`) read `.kill` and `.pause` from `stateDir` (`TWZRD_STATE_DIR`; default `./data`, the `agent-killswitch` default) or from `killFilePath` / `pauseFilePath`. They refuse before intel, before signing, and before an MPP credential is created on `.kill` (`twzrd_kill_switch`), an active `.pause` (`twzrd_payment_paused`), or a corrupt `.pause` file (`twzrd_pause_corrupt`). The MPP path reads the sentinel again right before it returns a result that is not a block. `failOpen`, `allowUnevaluated`, and `intelligence: false` do not skip it.
  - `.kill` and `.pause` are read on entry and again at the go-ahead, because either file can land while the gate awaits intel, a paid evidence hop, or a disk write. `spendControlSafeFetch` reads them right before it calls `pay` (before the WAL intent is written, so a refused payment leaves no row and holds no budget) and before it returns an allow or warn to a caller that signs for itself. `twzrdApprovePayment` reads them as it returns an approval, the `failOpen` approval included. The x402 client hook (`installTwzrdAutoGate`, `installTwzrdX402ClientHook`, `createTwzrdBeforePaymentHook`, `twzrdBeforePaymentCreation`) and `evaluate_x402_resource` (which the fetch `withTwzrdGuard` calls) read them before each paid hop of their own (clearance, quick check, trust receipt) and once more before the result that lets the client sign. `createBuyerFetch` reads them after its durable decision write, before it marks the attempt approved for signing. The `failOpen` branch of `twzrdOnPaymentRequested` reads them before it approves. Nothing is awaited between the last read and the go-ahead. The gate cannot see past its own return: a host that awaits other work before it signs can call `readSentinelState` once more.
  - `tripPauseOnBlockMs` (`TWZRD_TRIP_PAUSE_ON_BLOCK_MS`) is opt-in and off by default. When it is above 0 and `stateDir` or `pauseFilePath` is set, a fatal refusal (`isFatalGateRefusal`: a decision block, a wash flag, a policy or mandate ceiling) atomically writes `.pause` carrying `{ until_unix_ms, reason, decision_id }` so the sibling compute proxy halts (`429 payment_gate_halt`). A transient refusal (intel outage, unreachable card) never writes it.
  - Every other entry point that calls a signer, a payer or a credential callback, hands a 402 to a paying wrapper, or does I/O and then returns a go-ahead now reads `.kill` and `.pause` the same way: on entry and again at the go-ahead, with nothing awaited in between. `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` throw `TwzrdWashAbortError` (`[twzrd] twzrd_kill_switch`, `twzrd_pause_corrupt` or `twzrd_payment_paused (<reason>)`) wherever a 402 would reach the payer, so the outbid fallback route is not paid either. `evaluateWashOnlyBeforePayment` (and `createTwzrdWashBeforePaymentHook`, `createTwzrdPayingClient`) abort before each of its approvals, including `refuseWashFlagged: false`, a missing `payTo` and the `failOpen` outage path. `createGuardedX402Fetch` aborts on entry and right before it records the amount. `evaluateIntent` returns a `block` decision carrying the code and records no spend. `quickCheck` returns `available: false` and `evaluateClearanceSku` returns `cleared: false` without making their paid call. A live `createSponsoredX402Fetch` settle rejects before `onSettle` or `settle`. Each takes `stateDir` / `killFilePath` / `pauseFilePath`; `evaluate_x402_resource` and `withTwzrdGuard` now pass those three options through (they were dropped before, so only the env variables and the default applied).
  - Seller evaluation off is not sentinels off. `installTwzrdAutoGate` with `disabled: true`, `TWZRD_AUTO_GATE=0`, `TWZRD_GATE_ENABLED=false`, or after `uninstallTwzrdAutoGate` still refuses while `.kill` is present or `.pause` is in force: the x402-client, `"x402-solana"` and `"pay-kit"` hooks return an abort, the `"mpp"` hook throws `PAYMENT_CONTROL_BLOCK` before `createCredential`, and the fetch handed to `payWrap` throws on a 402. A `disabled: true` install on an x402 client now registers one hook that only reads the sentinels (it registered nothing before). The MPP `allowUnevaluated` opt-out reads the sentinels again after its decision-log write.
  - A 402 the gate cannot parse is no longer handed to a payer while halted: `withTwzrdGuard`, `wrapFetchWithTwzrdGate`, `installTwzrdAutoGate(payWrap)`, `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` throw instead of returning it. Without a halt it is returned as before.
  - `createDemandDeskWallet` reads `.kill` and `.pause` in every `verify` and again in the same synchronous step as each signer call, with or without `replayGuard`, and throws the new `DemandDeskHaltedError` (`code`: `DemandDeskHaltCode`). The ledger record stays `approved`. New adapter field `sentinel: { stateDir, killFilePath, pauseFilePath }`. Building the wallet reads nothing and does not throw on a halt, so a wallet built during a halt signs once the halt is lifted.
  - `./cloudflare-base`: `withTwzrdBasePreflight` (throws `TwzrdBasePaymentBlockedError`) and `createTwzrdCloudflareBaseApproval` (returns `false`) read the sentinels on entry, on the `failOpen` path and right before `signOrSend` or the approval, when the host has a filesystem. New options `stateDir`, `killFilePath`, `pauseFilePath`. The module still has no import statement: `node:fs` comes from `process.getBuiltinModule`, or a dynamic import on Node 18. Inside a Cloudflare Worker, or on a runtime with no `node:fs`, no sentinel is read; a Worker payer needs its own halt binding.
  - The pause expiry is always read against the wall clock. The MPP entry points used their `now` option for it before; they no longer do, and `evaluateIntent`'s `now` does not decide it either. A blank `TWZRD_STATE_DIR`, `KILLSWITCH_KILL_FILE` or `KILLSWITCH_PAUSE_FILE` (or a blank option) now counts as unset in every reader.
  - New exports: `twzrdSentinelRefusal`, `resolveSentinelPaths`, `sentinelPathSetting`, `SentinelPathOptions`, `DemandDeskHaltedError`, `DemandDeskHaltCode`.
  - A cumulative `maxSpend` trip in `spendControlSafeFetch` (`over_cumulative_spend`) writes that `.pause` when `stateDir` or `pauseFilePath` is set, with `until_unix_ms` at the moment the budget window has room for the refused amount again. It never writes `.kill`. Nothing is written when no sentinel location is configured, when only in-flight amounts put the request over, or when the request replays a settled challenge. While that `.pause` is active every payment is refused, including a smaller one that would fit; remove the file to lift it early.
- **Track 6 SVM Execution WAL (`src/svm-wal.ts`):**
  - `createFileSvmWal` and `sharedFileSvmWal` persist a two-phase `sha256` hash-chained JSONL write-ahead log (`twzrd.svm_wal.v1`).
  - One writer per file: opening takes an exclusive `<file>.lock` (`O_EXCL`; pid, instance id, and on Linux the process start time and boot id) before the file is read. A second owner is refused with `wal_single_writer_lock`, whether it is another process, the same process, or a second copy of this module loaded into the same process (the open-writer registry is process-wide). A lock is taken over only when its owner is gone: it was written under an earlier boot, the pid's start time no longer matches, or the pid is dead. A lock that carries this process's own pid is taken over only when its recorded start time differs from this process's; with no start time on record it is treated as held and the error names the file to remove, unless the Linux rule below applies. A lock with no start time on record cannot be matched by start time, so a reused pid could keep it held for good: on Linux such a lock is taken over when it is more than 5 seconds older than the process that now holds its pid, measured from the lock's own timestamp and `/proc`. With no usable timestamp, and off Linux, it stays held until the file is removed. An unreadable lock is treated as held. Every append re-proves ownership, and `close()` releases it.
  - `appendIntent` writes and flushes (`fsyncSync`) a `payment_intent` row (`intent_id`, `challenge_hash`, `payment_decision_id`, `pay_to`, `amount_micro`, `network`, optional `spend_scopes`, `prev`) before any signing key is invoked (`wal_intent_write_failed` with `signerInvocations: 0` if `fsync` fails). An intent row never carries `tx_signature`.
  - `appendReceipt` writes and flushes (`fsyncSync`) a terminal `payment_receipt` row (`confirmed` | `failed` | `expired_blockhash`). `confirmed` needs a well-formed `tx_signature` (`isWellFormedTxSignature`) plus a positive integer `slot` or a named `facilitator`; a `confirmation_status`, when present, must be `confirmed` or `finalized`. The same rule is applied when a file is replayed, so a hand-written `confirmed` row without evidence fails the open.
  - `spendControlSafeFetch` writes `confirmed` only when the payer returns a well-formed `txSignature` with a positive `slot` and `confirmationStatus` `confirmed` or `finalized`, or with `facilitatorSettlement: { verified: true, facilitator }`. Any other return, including `{}` and a `processed` status, is refused as `wal_unconfirmed_payment` with `signerInvocations: 1`: no receipt row is written, the intent stays unresolved, its amount stays held, and new payments are frozen until `recoverUnresolvedIntents` settles it.
  - The WAL is the only counter for a payment it tracks. Such a payment is not also written to the spend ledger; `maxSpend` is checked against the ledger plus `spentMicro()` (held and confirmed rows inside the window, matched by `spend_scopes`), so a confirmed payment counts exactly once, also after a restart or a recovery.
  - Pre-sign replay: a `challenge_hash` with a confirmed receipt returns the recorded `txSignature` idempotently (`signerInvocations: 0`). Any unresolved `payment_intent` freezes new payments (`wal_unresolved_intent`, `signerInvocations: 0`) and holds `heldMicro()` against cumulative `maxSpend` until `recoverUnresolvedIntents(poller)` writes the terminal receipt. A request that is over the cap while an intent is unresolved is reported as `wal_unresolved_intent`, not as a cap trip.

## 0.19.0 (2026-11-08)

`mapX402SolanaRequirements` keeps `extra` on both return paths. A caller that scores the mapped object still sees `extra.splits`. The shipped `beforePayment` hook already evaluated the original requirements.

## Versioning policy (from 0.11.0)

- **A change to what the gate allows or refuses ships in a minor release** (0.x.0 while
  the package is below 1.0), with an entry here. Below 1.0, npm's caret range stays
  within one minor (`^0.11.0` never resolves to 0.12.0), so nobody gets a new refusal
  policy without choosing it.
- **Patch releases** (0.x.y) carry fixes that do not change any allow/refuse outcome
  for a well-formed card, plus docs, types and tests. A patch may add a refusal to
  close a security defect, so that `^0.x.0` installs pick the fix up; a patch never
  loosens one.
- The package is published from this repository only, by the `publish` workflow with an
  `expected_version` input, with npm provenance.

## failOpen, stated once

- **Buyer side** (`createTwzrdBeforePaymentHook`, `createGuardedX402Fetch`,
  `withTwzrdGuard`, `evaluate_x402_resource`): fail-closed by default. A preflight that
  returns any non-2xx status or a non-JSON body, or throws, refuses with
  `twzrd_fail_closed`.
  A free merchant-card lookup that returns 5xx/429, a non-JSON body, or throws refuses
  with `twzrd_card_unreachable_fail_closed`. With `failOpen: true` (or
  `TWZRD_FAIL_OPEN=1`) both allow instead. A merchant-card HTTP 401/403 is an
  auth/lookup failure (`twzrd_card_lookup_failed`); failOpen does not open it
  (0.32.0). HTTP 404/400 is intel answering, not an outage: from 0.13.0 it is a
  card with no wash answer, refused by default as `twzrd_wash_unknown`
  (`refuseWashUnknown`); on `routerProfile` an over-cap or uncapped 404 refuses
  as `twzrd_card_unseen_*`.
- **Seller side** (`createTwzrdSettleGuard`): fail-open by default. A screen that throws
  returns without aborting settlement unless `failOpen: false`.

## 0.18.0 - 2026-11-08

New refusal: Solana `exact` splits.

- An x402 requirement on a Solana network (`solana:<genesis>`, or legacy `solana` /
  `solana-devnet`) with scheme `exact` that carries `extra.splits` is refused with
  `svm_splits_refused`, before intel and before any signature, on every buyer path that reads
  the requirement through `resolveRequirementFields` (client hook, guarded fetch, buyer fetch,
  paying fetch, `withTwzrdGuard`, `evaluate_x402_resource`, `twzrd.safeFetch`, spend control).
  The x402 spec lets an SVM exact offer name up to 8 extra recipients with absolute amounts,
  payTo keeping the remainder; the gate scores payTo only, so a split would pay recipients
  nobody scored. This mirrors the MPP splits refusal.
- A non-empty array, or a `splits` value that is not an array, is refused. An empty array or
  no `splits` key names no extra recipient and is allowed. A Solana entry with no scheme is
  read as `exact`. EVM requirements are not checked: x402 defines no splits for EVM exact.
- Defense in depth, not a security patch: the `@x402/svm` 2.29 exact client ignores
  `extra.splits` and pays payTo the full amount, so no money reached an unscored recipient
  through it. A client that honors splits would.
- `mapWashRequirements` keeps `extra` on a refused entry so the wash re-check sees the split.
- New exports: `SVM_SPLITS_REFUSED`, `hasSvmExactSplits`.

## 0.17.1 - 2026-11-07

Fulfillment-ledger fix. No allow or refuse outcome changes.

- `receipt_reference_mismatch` stores why receipt-reference verification failed, as a lowercase
  token (`payee_mismatch`, `amount_mismatch`, ...). 0.17.0 typed it boolean and dropped every
  string, so a failed check was written with its verdict (`receipt_reference_chain_verified:
  false`) but a null reason, which reads as "not evaluated".
- `receipt_reference_local_acceptance` stores `accepted` or `refused`. 0.17.0 typed it boolean
  and dropped both values.
- Both fields now match the record `@twzrd1111/clawrouter-mpp` 0.5.0 writes, so passing
  `createTwzrdMppIntegration()` to its `createMppFetch` type-checks. A boolean in either field
  is stored as null: it carries no reason, and the verdict stays on
  `receipt_reference_chain_verified`.
- A contract test copies the rail's record type and runs every reason it can send through the
  file sink.

## 0.17.0 - 2026-11-07

Tempo `charge` evaluation and the shared decision and fulfillment ledger. `0.16.2` remains the security patch that scores MPP sellers by default.

- `mppTempoChargeToIntent` and `evaluateTwzrdMppChallenge` evaluate Tempo `charge` challenges
  on the mainnet and Moderato USD TIP-20 allowlists; unknown chains/assets, split transfers, and
  machine-token routes refuse before credential creation.
- MPP evaluations durably append allow/warn/block/error decisions to the existing
  `.twzrd/decisions.jsonl` before the MPP signer can run. Ledger failure refuses the payment.
- `createTwzrdMppIntegration` pairs the TWZRD intelligence evaluator (fail-closed on scored
  networks) with a fulfillment sink that appends bounded MPP receipt/model-label rows to that same
  ledger. No second receipt file or network contribution is enabled; seller-reported model labels
  remain claims, not verification.
- The combined integration blocks unscored networks by default, including Tempo mainnet and
  Moderato, before any intelligence request. Explicit `allowUnscoredNetwork: true` requires
  `policy.maxAmountUsd`, and local policy (the amount ceiling, lists, caps) then decides. With the
  default provider no reputation runs on these networks: the gate fetches the payee's merchant card
  for the wash check only, refuses `wash_flagged: true` (`WASH_FLAGGED`), keeps the allow when the
  card is unreachable, and otherwise records a plain `ALLOW`, not a warning. `reputation_unchecked`
  is recorded only when a caller-supplied `intelligence` provider returns `known: false` with no
  decision.
- Decision and fulfillment writers share one process-local append queue. Fulfillment rows are
  schema version 3, discriminated from version-1 decision rows. The file sink keeps the complete-body
  digest (`response_bytes`, `body_sha256`) and the receipt-reference verification fields. A null
  verification field means not evaluated. The row does not store the response body, the raw receipt
  header, or the raw challenge id.
- `createBuyerFetch` appends an `x402_settlement` row (schema version 3) after a paid call whose
  response carries a `PAYMENT-RESPONSE` with a boolean `success`, linked to the allow/warn decision
  row by `decision_id`. It records the facilitator-reported status (`settled`/`failed`) and tx, not
  an onchain confirmation. The row is queued without holding the response; a missing or unreadable
  header leaves no row, which means "not evaluated", never "settled" or "failed".
- The outcome ledger, its x402 binding, and the opt-in Demand Desk replay guard stay. This release
  does not replace them with the decision ledger.

## 0.16.2 - 2026-11-05 (security: MPP seat scores the seller by default)

A patch that adds a refusal to close a security defect, as the policy above allows. Through
0.16.1 a wash-flagged seller could be paid through the MPP seat.

- `installTwzrdAutoGate("mpp")` now passes `createTwzrdIntelligenceProvider()` as
  `intelligence` when the caller gives none. The MPP seat runs the same seller pipeline as
  the x402 seats (free preflight, readiness policy, merchant_card wash refuse, unknown wash
  refused, outage fail-closed). Through 0.16.1 it ran local policy only (spend caps, lists,
  mandates) unless the caller passed a provider.
- `intelligence: false` keeps the 0.16.1 behavior. `intelligenceOptions` configures the
  default provider (`intelBase`, `fetch`, `failOpen`, ...).
- The low-level `createTwzrdMppOnChallenge` factory is unchanged: no provider, no remote
  check. Callers that use it directly must pass `intelligence` to get the wash check.
- Test: `test/mpp-autogate-intel.test.ts` (wash refused before `createCredential`, outage
  fail-closed, `false` opt-out, caller provider wins).

## 0.16.1 - 2026-11-03 (Demand Desk replay guard, opt-in)

Adds optional ledger-backed replay protection to `createDemandDeskWallet`. Existing callers retain their behavior; protection requires explicitly configuring `replayGuard`.

- **New, opt-in: `createDemandDeskWallet({ replayGuard: { ledger, intentHash } })`.** With an
  outcome ledger (#274) attached, a vault spend whose intent hash the ledger holds in
  `signing`, `unknown`, `completed` or `paid_incomplete` is refused before the signer runs,
  throwing `DemandDeskReplayError` with code `vault_spend_replay`. `refused`, `expired` and
  `not_settled` allow a new spend. An `approved` record is moved to `signing` synchronously
  right before the signer call. Two items with the same intent hash in one batch are refused
  (`duplicate_in_batch`), and neither is signed. Without `replayGuard`, nothing changes.

## 0.16.0 - 2026-10-30 (Foundation MPP charge reaches preflight)

A minor release under the policy above: a Foundation `@solana/mpp` solana/charge
that used to throw `MALFORMED_CHALLENGE` can now reach preflight and be allowed.
`^0.15.0` installs never receive it.

- `mppChallengeToIntent` reads `decimals` and `network` from `methodDetails` when
  they are absent at the top level. A string `decimals` stays `MALFORMED_CHALLENGE`.
  When the top level and `methodDetails` name `recipient`, `currency`, `amount`,
  `decimals`, or the cluster (`cluster` / `network`) with two different values,
  the charge is `MALFORMED_CHALLENGE`. `@solana/mpp` 0.7.0 pays
  `methodDetails.network` and `methodDetails.decimals`, and the top-level
  `amount`, `currency`, and `recipient`.
- A non-empty `splits` array on the request or under `methodDetails` is
  `MALFORMED_CHALLENGE`. That client pays each split recipient in addition to
  the primary. An empty array is not a split.
- A USD-pegged mint must belong to the named cluster. `mainnet` and
  `mainnet-beta` are one cluster and accept mainnet mints only. `devnet`
  accepts devnet mints only. `testnet`, `localnet`, and `localhost` are
  refused for these mints. `@solana/mpp` 0.7.0 does not rewrite a raw mint
  to the network's mint, and it will sign a seller-supplied blockhash.
- `methodDetails.feePayer: true` is the sponsored SOL fee payer on intel.twzrd.xyz.
  It is not the second token transfer (`sponsored`, `sponsorPath`, `feeTokenAmount`),
  so it does not throw `SPONSORED_CHARGE`.
- The intel server challenge bytes are unchanged. npm `0.15.0` does not parse the
  live MPP seat.

## 0.15.0 - 2026-10-26 (Demand Desk authorization 2.1.0: Compute Budget and one Memo)

A minor release under the policy above: it adds an allow outcome. Nothing a 2.0.0
authorization allows or refuses changes, and `^0.14.0` installs never receive it.

- **New contract version `2.1.0-demand-desk`.** `verifyDemandDeskAuthorization` accepts it
  beside `2.0.0-demand-desk`. Its `settlement_constraints` add `memo_sha256` (hex or null)
  and `max_compute_unit_limit`, both signed. Each version has its own exact field list, so a
  2.0.0 token carrying either field is `invalid_shape`.
- **A 2.1.0 message may be `[SetComputeUnitLimit?, SetComputeUnitPrice?, Memo?, vault spend]`.**
  Each slot appears at most once, in that order. Compute Budget instructions take no accounts
  and exact-length data, a price needs a limit, and the limit must be between 1 and
  `max_compute_unit_limit`. The Memo is SPL Memo v2 with no accounts and 1 to 512 bytes of
  printable ASCII, present exactly when `memo_sha256` is not null, and its bytes must hash to
  it. Anything else is `instruction_mismatch`.
- **The priority fee counts against the signed fee cap.** For 2.1.0 the verifier computes
  `ceil(limit * price / 1e6)` lamports from the message and refuses with `fee_exceeded` when
  `networkFeeLamports` plus that fee exceeds `max_network_fee_lamports`.
- **2.0.0 is unchanged.** A 2.0.0 token still refuses a Compute Budget or Memo instruction
  beside the vault spend (`instruction_mismatch`).
- New exports: `DEMAND_DESK_AUTHORIZATION_VERSION_2_1`, `COMPUTE_BUDGET_PROGRAM_ID`,
  `MEMO_PROGRAM_ID`, `MAX_SETTLEMENT_MEMO_BYTES`, and the type
  `DemandDeskSettlementConstraintsV2_1`. `UnsignedDemandDeskAuthorization` is now a union of
  the two versions. New schema: `schemas/demand-desk-authorization.v2.1.schema.json`.

## 0.14.0 - 2026-10-26 (Demand Desk authorization v2)

A minor release under the policy above. It adds two entry points, and both refuse.
No existing entry point changes what it allows or refuses, and `^0.13.0` installs never
receive it.

- **New: `verifyDemandDeskAuthorization(authorization, expectation)`.** An offline check
  of a Demand Desk `2.0.0-demand-desk` authorization before you sign the vault spend it
  allows. The Ed25519 signature covers every field except `signature` and must come from
  a key in `trustedDemandDeskPubkeys`; a key carried only by the token is never trusted.
  It returns `{ ok: true, authorization }` or `{ ok: false, code, message }` and does
  not throw. It refuses when:
  the shape or version is wrong (`invalid_shape`, `unsupported_version`); the key is not
  trusted or the signature fails (`untrusted_desk`, `signature_invalid`); the
  authorization was issued in the future (`not_yet_valid`; no clock skew is allowed
  unless you set `maxClockSkewMs`), has expired (`expired`), or lives longer than
  `maxTtlMs`, default 120000 ms (`ttl_exceeded`); the Desk decision is not `ALLOW` /
  `APPROVED` (`decision_refused`); the intent differs field for field from yours
  (`intent_mismatch`); the vault, vault program or policy PDA differ
  (`settlement_mismatch`); or the network fee is above the signed cap (`fee_exceeded`).
- **The instruction rule is strict** (`instruction_mismatch`). The transaction holds
  exactly one instruction: the vault program's seven-account `spend_with_policy`, with
  the authorized amount, accounts, signer and writable flags, and the signed
  `instruction_hash`. When you pass `receiptHashHex`, the instruction must carry that
  receipt commitment. A ComputeBudget or Memo instruction beside the vault spend
  refuses.
- **New: `createDemandDeskWallet(adapter)`.** A signer facade for SVM and ElizaOS wallet
  providers. `signTransaction`, `signAllTransactions` and `signAndSendTransaction` each
  check, before the wrapped signer runs, that the local mandate is active
  (`mandate_inactive`), that the transaction message hashes to the context's
  `messageHash` (`transaction_message_mismatch`), and that the authorization verifies
  (`demand_desk_<code>`). Each refusal throws. A batch is checked in full before any
  item is signed. The facade keeps no replay state; one-use enforcement belongs to the
  Desk. It is not the only way to spend: a Desk-signed transaction can still be
  submitted directly to RPC, and the vault does not require this facade.
- **Also exported:** `demandDeskMessageHash`, `demandDeskAuthorizationPreimage`,
  `immutableVaultInstructionHash`, the constants `DEMAND_DESK_AUTHORIZATION_VERSION`,
  `DEMAND_DESK_AUTHORIZATION_DOMAIN`, `IMMUTABLE_VAULT_INSTRUCTION_DOMAIN` and
  `DEMAND_DESK_REASON_CODES`, and their types.
- The JSON schema (`schemas/demand-desk-authorization.v2.schema.json`) and the contract
  (`docs/demand-desk-authorization-v2.md`) are in this package's directory in the
  repository; the npm tarball carries the code only.
- `twzrd.payment_decision.v1` is unchanged and still does not move USDC.

## 0.13.1 - 2026-10-25 (the readiness card's basis type)

A patch under the policy above: types and doc comments only. No allow or refuse
outcome changes.

- **New type: `TwzrdReadinessBasisEntry`, exported from the package root.**
  `TwzrdReadinessCard.basis` is now declared, as an optional, nullable array of it, so
  consumers no longer cast to read `basis[].observed_at`.
- **Which `observed_at` can be card-build time is written down.** The readiness card's
  `as_of`, and each `basis[].observed_at`, can equal card-build time: a scored read with
  no per-seller anchor reports the instant it ran. The readiness card's `observed_at`
  and the merchant card's `observed_at` are the seller clock (the last live settle, else
  the corpus complete day) and never build time. On the merchant card, `as_of` mirrors
  `observed_at`.

## 0.13.0 - 2026-10-25 (missing evidence refuses by default)

A minor release under the policy above: every change below adds a default
refusal, and each has a named opt-out that restores the 0.12.5 outcome.
`^0.12.0` installs never receive it.

- **`decisionFromApproval` records a seller intel never evaluated as a verdict.**
  A refusal projects to `block` / `UNKNOWN_ABOVE_LIMIT` and a within-cap approval to
  `warn` / `UNKNOWN_UNDER_LIMIT`, the policy runtime's unknown-counterparty codes.
  Up to 0.12.5 the refusal projected to `unavailable` / `NETWORK_NOT_SCORED` on Solana
  and Base mainnet, which are scored, because the gate reports an unevaluated seller with
  `verdict: "unknown"`. The within-cap approval projected to `INTEL_WARN`. What the gate
  allows or refuses does not change; only the `payment_decision.v1` record does.
- **`createBuyerFetch` records `policy_version: "buyer-fetch.v2"`** in its local
  decision ledger (was `buyer-fetch.v1`), because the refusals below change
  what it allows. Its knobs stay pinned and independent of the env.
- **New, opt-in: `decideHeldVaultSpend`, and `createGuardedX402Fetch({ heldVaultSpend })`.**
  Given a Demand Desk vault-spend transaction the process already holds, the gate
  refuses that copy before any fetch or RPC socket when the pinned desk signature is
  missing or forged, when its authorization has expired, when the `spend_with_policy`
  instruction bytes differ from the bound instruction, when the only credential is an advisory
  `payment_decision.v1`, or when the bytes are not one USDC `spend_with_policy`
  instruction on the vault program. The README lists each reason. Without
  `heldVaultSpend`, nothing changes. The gate is not the exclusive signer: a refusal
  does not stop a direct submission of a transaction the desk already signed.
- **The Base seat (`twzrd-x402-gate/cloudflare-base`) keeps its 0.12.5 rules.**
  It is a standalone module that reads one preflight card and no merchant card,
  so none of the changes below apply to it: it still pays an evaluated `warn`
  with no cap, and it reads `wash_flagged` only from the preflight card.

- **An evaluated `warn` is paid only under its own cap** (`refuseUncappedWarn`,
  default `true`). A card that says `warn` with no finite `recommended_cap_usdc`
  refuses with `twzrd_warn_no_cap`; a payment whose price is unknown refuses with
  `twzrd_warn_unknown_price`. A price above a known cap still refuses with
  `twzrd_over_recommended_cap_*`. This is intel's own `can_spend` rule for `warn`,
  and the bound the unevaluated-seller branch already applied; 0.12.x paid such a
  `warn` with no ceiling. Intel sends a cap on every `warn` card, so a live card
  with a known price is unaffected. The pure `evaluateReadinessCard` applies it
  when the option is omitted. Opt out with `refuseUncappedWarn: false` or
  `TWZRD_REFUSE_UNCAPPED_WARN=0|false|no|off`; any other value, including a typo,
  leaves it on. `createBuyerFetch` sets it explicitly.
- **`refuseWashUnknown` defaults to `true`.** On the reputation-scored path a
  reachable merchant card that has not fully answered the wash question (no
  card, including a 4xx; wash confidence other than `full`; `ring_evaluated:
  false`; `wash_stale: true`) refuses with `twzrd_wash_unknown`. This is the
  rule `createTwzrdWashBeforePaymentHook` has always applied; the full engine
  now agrees with it. The 0.12.0 condition for the flip was full coverage for
  the sellers with a 90-day settlement graph and no wash finding on the first
  page of `/v1/intel/resources`: 0 of 19 on 2026-10-10. Re-measured against
  live intel on 2026-10-25, every card read live: 17 of 17 on the first page
  (200 resources, now 18 distinct sellers where 2026-10-10 had 122), and 27 of
  27 across the first five pages (1000 resources, 76 sellers, no card errors).
  Those cards report `full` and not stale, and omit `ring_evaluated` (only
  `false` fails coverage) while carrying numeric ring counts. Of the 46 sellers
  on those pages with no 90-day graph, 31 had full coverage, 12 carried a wash
  finding (already refused), and 3 had no wash answer and now refuse. **A wallet intel has never seen now
  refuses:** its card answers 200 with `wash_flagged: null` and no confidence.
  An unreachable card is still an outage decided by `failOpen`, and unscored
  networks on `observe` are still not refused for coverage. Opt out with
  `refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN=0|false|no|off`; any
  other value, including a typo, leaves it on, and an empty value no longer
  means off (0.12.x read `TWZRD_REFUSE_WASH_UNKNOWN=` as off). `createBuyerFetch`
  pins it on.
- **A card with no `wash_flagged` boolean is not coverage.** A merchant card
  that reports confidence `full` but whose `wash_flagged` is missing or `null`
  has not answered the wash question, and now reads as inadequate coverage
  (`twzrd_wash_unknown`). 0.12.x counted it as full coverage. Both engines
  agree: the full engine refuses it while `refuseWashUnknown` is on, and
  `createTwzrdWashBeforePaymentHook`, which always applies the coverage rule,
  refuses it with no flag, as it refuses any unknown coverage. That module's
  header already said unknown is not clean; the coverage check never read
  `wash_flagged`. In the 2026-10-25 five-page sample no card had this shape,
  so it added no refusal there.
- **A seller intel has never evaluated is refused** (`refuseUnevaluated`,
  default `true`). A readiness card with `null_reason` set or `score: null`
  refuses with `twzrd_unevaluated_subject_<null_reason>`, even within its
  `recommended_cap_usdc`. This reverts the 0.11.0 default, which allowed such a
  seller up to that cap (live: $0.10, intel's lowest `warn` tier) because
  refusing every one stopped agents from paying anyone new. The 2026-10-25
  sample confirms that reason rather than refuting it: 46 of 76 sellers had no
  90-day settlement graph, and 31 of those 46 had full, clean wash coverage, so
  they pass every other 0.13.0 check. Up to 31 of 76 sampled sellers would
  newly refuse. That is an upper bound: the sample read merchant cards, not
  readiness cards, so which of those sellers is unevaluated was not measured.
  Opt out with `refuseUnevaluated: false` or
  `TWZRD_REFUSE_UNEVALUATED=0|false|no|off`; any other value, including a typo,
  leaves it on, and an empty value no longer means off (0.12.x read
  `TWZRD_REFUSE_UNEVALUATED=` as off). The pure `evaluateReadinessCard` applies
  it when the option is omitted. `createBuyerFetch` now pins it on (it pinned
  `false` in 0.12.x). The Base seat (`twzrd-x402-gate/cloudflare-base`) is
  unchanged: it still refuses an unevaluated seller only when its
  `refuseUnevaluated` option is true.

## 0.12.5 (strict mode refuses a Solana devnet or testnet genesis id)

A patch under the security-defect rule above. Not 0.13.0. Default `observe`
outcomes do not change. The `refuseWashUnknown` default flip stays reserved
for 0.13.0.

- **Strict mode refuses a Solana devnet or testnet named only by its CAIP-2
  genesis id** (`etwtrabzayq6imfeykouru166vu2xqa1`,
  `4uhcvjyu9pjkvqys88urdiswhxscky3z`, bare or `solana:`-prefixed, any case)
  with `network_not_scored` before preflight. `classifyNetwork` still reports
  those ids as reputation-scored, so harnesses on the default `observe` path
  still reach preflight, and devnet USDC mint matching is unchanged. A name
  that contains `devnet`, `testnet`, or `localnet` was already unscored. The
  mainnet genesis id stays scored under strict. `createBuyerFetch` hard-codes
  strict, so it picks this refusal up. Other entry points pick it up only when
  they set `unsupportedNetworkMode: "strict"`.

## 0.12.4 - 2026-10-20 (createBuyerFetch expectedAmount)

A patch release under the policy above: the two refusals (`expected_amount_mismatch`,
`expected_amount_unavailable`) apply only when `expectedAmount` is set. No other entry
point and no existing default changes. The 0.13.0 minor stays reserved for the
`refuseWashUnknown` default flip.

- **`createBuyerFetch` takes an optional `expectedAmount`.** `maxPricePerCall` is
  a ceiling, so a $1,000 challenge passed a $1,000 cap. With `expectedAmount`
  (an exact USDC decimal, or a function returning one per payment), any other
  atomic amount on the selected requirement refuses with
  `expected_amount_mismatch` before preflight or signing; a function that
  returns no decimal string or throws refuses with `expected_amount_unavailable`
  and keeps the cause. The function receives the request's `signal`, and an
  abort while it is pending refuses with `request_aborted`. The cap is unchanged
  and keeps `price_cap_exceeded`. A fixed value above `maxPricePerCall` throws
  at install. Opt-in: without the option, no outcome changes. 0.12.3 does not
  have the option (TypeScript rejects it; JavaScript ignores it).
- README `## Refusals` now has a `createBuyerFetch` table, and the
  refusal-codes doc test reads `src/buyer-fetch.ts`, so its reasons cannot go
  undocumented again.
- **The `refuseWashUnknown` default does not flip here.** The 0.12.0 entry
  scheduled that flip for 0.13.0, and this release leaves it there. The flip
  ships in 0.13.0 under the same condition: intel reports full coverage for
  scored sellers without a wash finding, measured on the same sample. Until
  then, strict consumers opt in as before.

## 0.12.3 - 2026-10-20 (buyer front door: createBuyerFetch)

- **Buyer front door: `createBuyerFetch` and `twzrd-buyer-demo`.** Required exact
  per-call cap and recipient allowlist, mandatory fail-closed free preflight,
  and local decision/spend files on the actual x402 paying call. The optional
  hourly cap shares in-process reservations and replays spend on restart.
  Logging failures refuse signing. Legacy disable/fail-open switches cannot
  bypass this entry point; existing APIs retain their defaults. No paid score,
  trust receipt, delivery capture or decision upload is enabled. The demo uses
  an offline 402 fixture with the official client and no wallet.
- Decision-ledger background flush failures remain observable through an
  awaited `flush()` without an unhandled rejection; callers that explicitly
  flush can opt out of the process `beforeExit` listener.
- `createBuyerFetch` accepts the same opt-in `onFulfillment` as
  `createGuardedX402Fetch`: one local row per paid call, recorded on the raw
  transport under the front door. No network call; no allow/refuse change.
- Two fail-closed warnings in `twzrdApprovePayment` no longer suggest setting
  `TWZRD_FAIL_OPEN=true`; the outcome is unchanged.

## 0.12.2 - 2026-10-20 (opt-in local fulfillment record)

- **New opt-in `onFulfillment` option on `createGuardedX402Fetch`.** After a paid call it builds one local record: `paid_to`, `network` and `amount_atomic` from the signed requirement, `tx` and `settled` from `PAYMENT-RESPONSE`, and the seller-reported `served_by` (`provider` or `model`), `failover_hops`, `ready`, `job_status` and `job_id`, with a `verdict` of `match`, `pending`, `mismatch` (with `reasons`) or `not_reported`. `ready: false` with a non-terminal status is `pending`, not a failure. It makes no network call and changes no allow/refuse outcome; without the option nothing is recorded.
- **New exports:** `buildFulfillmentRecord`, `wrapFetchRecordFulfillment`, `createFileFulfillmentLog` (append-only JSONL), `modelMatches`, `FULFILLMENT_RECORD_SCHEMA` (`twzrd.fulfillment.v1`), `FULFILLMENT_MAX_BODY_BYTES` and their types. Only named fields are copied from a response body, the resource is kept as its origin, event streams and JSON bodies over 1 MiB record header fields only, and a failing sink never reaches the pay path.

## 0.12.1 - 2026-10-19 (docs and package metadata only)

- **No runtime change.** No allow/refuse outcome, export, option or default differs from 0.12.0; `src/` changes only the install strings printed by `twzrd-gate-doctor`. This patch exists so the npm page carries the corrected description and README.
- **package.json `description`** is now one line: a free preflight before signing USDC on Solana mainnet and Base mainnet (`eip155:8453`), no signing by default if the preflight is down (`TWZRD_FAIL_OPEN` overrides), other EVM networks unscored. It previously carried release notes and an over-broad fail-closed claim.
- **README "Pay-path behavior"** holds the notes moved out of the description and corrects them: an unevaluated seller (`null_reason: unknown_subject`) can be paid up to its card's `recommended_cap_usdc` (unless `refuseUnevaluated`), and the pay path is not uniformly fail-closed (`createTwzrdSettleGuard` is fail-open by default, `TWZRD_FAIL_OPEN=true` lets a preflight outage sign, unscored EVM networks default to `observe`). Install pins move to 0.12.1; the README also lists the package's `bin` commands.

## 0.12.0 - 2026-10-10 (opt-in: refuse unknown wash coverage)

- **New `refuseWashUnknown` option, default `false` in 0.12.x.** Opted in, on the reputation-scored path a merchant card that answered but has not fully answered the wash question refuses with `twzrd_wash_unknown`: no card (including a 4xx), wash confidence other than `full` (`partial_inbound_only`, `base_2cycle`, `unknown`, ...), `ring_evaluated: false`, or `wash_stale: true`. This is the rule `createTwzrdWashBeforePaymentHook` already applies; the full-preflight entry points (`createTwzrdBeforePaymentHook`, `wrapFetchWithTwzrdGate`, `evaluate_x402_resource`, `safeFetch`, `withTwzrdGuard`, auto-gate seats) can now apply it too. Measured wash keeps `twzrd_wash_flagged` and is checked first. Opt in with `refuseWashUnknown: true` or `TWZRD_REFUSE_WASH_UNKNOWN=1|true|yes|on`; an explicit option wins over the env. It only applies while `refuseWashFlagged` is on.
- **Why it is off by default: partial coverage is the normal state for clean scored sellers today.** Sample, 2026-10-10: the first page of `/v1/intel/resources` (200 of 28,925 active resources, 122 distinct sellers), each seller's merchant card read live. Of the 27 sellers with a 90-day settlement graph, none has full coverage without a wash finding: 19 report `partial_inbound_only` with no wash flag, 7 report `partial_inbound_only` and are wash-flagged, and the only one with full coverage is itself wash-flagged. The catalog's only tier-B provider (83 payers in 90 days) is among the 19. Of the 95 sellers with no settlement graph, 81 cards report `full` (77 with `wash_flagged: false`). Turned on today, the check would refuse every scored seller that has no wash finding while passing most sellers nobody has paid.
- **Flip schedule.** `refuseWashUnknown` becomes `true` by default in **0.13.0**, a minor release with its own entry here, so `^0.12.0` never receives the new default. 0.13.0 ships only when intel reports full coverage (`full`, ring evaluated, not stale) for scored sellers without a wash finding, measured on the same sample. Until then, strict consumers opt in.
- **Not an outage.** Opted in, a card that answered is never reported as `twzrd_card_unreachable_fail_closed`, and `failOpen` does not open `twzrd_wash_unknown`. An unreachable card (5xx, 429, non-JSON, throw, timeout) is still decided by `failOpen`. The unsupported-network observe path is never refused for coverage.
- **Wash seat timeout 3000 -> 2000 ms** (`createTwzrdWashBeforePaymentHook` default and the `TWZRD_WASH_TIMEOUT_MS` fallback), matching the gate's `intelTimeoutMs`. A lookup slower than 2 s is an outage, decided by `failOpen` (fail-closed by default); this is the allow/refuse change that makes 0.12.0 a minor release.
- **`decideSolanaConsumerAction` (consumer-adjacency router, not exported) fails closed**: wash, unknown wash (`washFlagged` null or absent) and a missing or unknown preflight decision refuse; only a clean `warn` pays capped. It previously paid on a missing decision and capped on wash.

## 0.11.5 - 2026-10-02 (peer floor)

- **`x402-solana` peer floor raised to `>=3.0.1`** (was `>=3.0.0`). x402-solana 3.0.1 refuses a non-positive amount, or one above the u64 range, before it builds or signs a transfer; 3.0.0 accepted a negative amount. An install that resolves the stock PayAI client now gets that check. The gate's own `amount_malformed` refusal (0.11.2) already rejected a signed or non-integer amount on every gate entry point; this closes the same hole for a payer that calls `x402-solana` directly. No gate allow/refuse outcome changes.

## 0.11.4 - 2026-10-01 (security fix)

- **`createTwzrdPolicyFetch` and the x402 intent adapter refuse a non-USDC asset** (`twzrd_non_usdc_asset`) instead of reading its base units as USD: 5 wSOL (`500000000`) passed a $1000 cap as "$500". The hook and approval seats already refused it; the policy seat now agrees. A bare `"USDC"` symbol is not a mint and is refused like any other non-mint asset on a network with a known USDC set. The MPP seat has its own priced-asset table and is unchanged (it also prices USDT 1:1; the x402 seats do not).
- **Base Worker**: an entry whose network is spelled `BASE`, `base` or `eip155:8453 ` is scored like `eip155:8453` (it was skipped, so a clean sibling could approve a wash one). An amount too large for a finite number is refused (`twzrd_invalid_price`). The Worker pays EVM entries only; Solana siblings are not scored by it.

## 0.11.3 — 2026-10-01 (security fix)

Follow-up to a red-team of the published 0.11.2. Every change adds a refusal or makes one reliable.

- **One flag parser.** `failOpen` (override, wash seat, seller hook), `cloudflare-base` `failOpen` and `refuseUnevaluated`, and the MPP `treatWarnAsBlock`
  read a boolean the same way: true, 1, or true/1/yes/on in any case are on; anything else is off, and a typo warns once. `failOpen: "false"` no longer
  opens on an outage.
- **`createTwzrdPayingFetch` and `createTwzrdPolicyFetch` check every offer**, as the other wrappers do since 0.11.2, and refuse an entry with no recipient.
- **`./cloudflare-base` has a deadline** (`intelTimeoutMs`, default 2000) and honours string flags.
- An `async` `onReceipt` that rejects no longer crashes the host. `intelTimeoutMs` above 2^31-1 is clamped instead of becoming 1 ms (the main gate config and the Base Worker; `timeoutMs` on the wash seat and settle guard is not clamped and fails closed by default). `createTwzrdPolicyFetch` books the costliest offer in the spend ledger, since the client may pay any entry.
- Behavior changes to note: on the paying and policy fetch wrappers a 402 with a legitimate entry plus a sibling that has no recipient (e.g. another rail) is now refused whole (`twzrd_unidentifiable_payment_recipient`), matching `wrapFetchWithTwzrdGate`; more than 8 distinct entries is refused (`too_many_payment_options`); settle-guard `failOpen` of `"false"`/`"0"`/`0` now fails closed (was open).

## 0.11.2 — 2026-09-28 (security fix)

Fixes from a line-by-line audit of the published 0.11.1. Every change adds a
refusal or makes an existing one reliable; none loosens one.

- **Malformed amounts are refused on every entry point** (`amount_malformed`,
  before intel). An amount must be an ASCII base-unit integer: no sign, decimal
  point, exponent, whitespace or non-ASCII digit. Signing schemes build the
  transfer from this string, so there is no safe reading of anything else.
  `twzrd.safeFetch` keeps reporting it as `malformed_amount`. A computed
  `priceUsdc` that is negative or not finite is refused as `twzrd_invalid_price`.
- **Fetch wrappers and the MCP hook check every offer.** `withTwzrdGuard`,
  `wrapFetchWithTwzrdGate`, `installTwzrdAutoGate(payWrap)` and
  `twzrdOnPaymentRequested` scored one `accepts[]` entry while the paying client
  could choose another. Every distinct entry now gets the free approval (one
  preflight each; paid hops run once), and more than 8 distinct offers are
  refused (`too_many_payment_options`). The x402 client hooks already scored
  the selected entry and are unchanged.
- **`./cloudflare-base` applies the package's signing rules** to the Base USDC
  entry: asset, amount, block, wash, never-evaluated cap, score floor and
  recommended cap. It used to sign on any non-block verdict. The price is read
  from the entry's own `amount`; the `priceUsdc` option no longer affects the
  decision. New options `preflightMinScore` and `refuseUnevaluated`.
- **Genuine USDC is no longer refused as `twzrd_non_usdc_asset`** when the 402
  omits the network or names Solana mainnet as `mainnet-beta` or by its bare
  genesis id. One Solana cluster reading (`solanaCluster`) now serves both the
  network classifier and the USDC table; `solana:devnet` uses the devnet mints.
  Solana mints are compared exactly (base58 is case-sensitive).
- **Intel calls have a deadline.** New option `intelTimeoutMs` (env
  `TWZRD_INTEL_TIMEOUT_MS`, default 2000). A free preflight or merchant-card call
  that misses it is an outage, decided by `failOpen` as before. Paid hops are
  not cut off mid-payment.
- **Callbacks cannot change a decision.** A throwing or rejecting `onWarnUpsell`
  no longer crashes the host or turns into `twzrd_fail_open`; a throwing
  `onReceipt` no longer turns a paid receipt into a deny.
- A merchant-card outage allowed under `failOpen` is marked
  (`cardUnreachable: true` and a warning) instead of looking like a clean card.
- No paid `/trust` receipt and no `onWarnUpsell` for a seller intel has never
  evaluated (the same rule as the `/quick` hop since 0.11.0).
- `refuseUnevaluated` and `gateOnCanSpend` accept `true`, `1`, `"true"`,
  `"yes"`, `"on"` in any case; a typo no longer leaves strict mode silently off.
- A non-list `accepts` or a null entry is no offer, never a TypeError.
- Two spellings of the same 0x address in `payTo` / `pay_to` are one recipient.
- `createTwzrdPayingFetch` and `createTwzrdPolicyFetch` name the missing
  `@x402/fetch` peer instead of throwing a bare module error.
- The unreachable `dist/unsafe.js` is no longer shipped, and the README no
  longer documents a `twzrd-x402-gate/unsafe` import. LICENSE ships in the
  package.

Deliberately unchanged: a Solana devnet payment named only by its CAIP-2 id is
still scored (integration harnesses rely on it reaching the preflight).

## 0.11.1 — 2026-09-28 (security fix)

**A requirement that names an asset other than USDC is refused on Solana and Base.**

- `amount` is in the named asset's base units, but every price the gate computed was
  `amount / 1e6`, i.e. it assumed USDC. A seller could name another mint (for example
  one with 8 decimals) at `amount: "100000"`: the gate read $0.10, inside the 0.11.0
  unevaluated-seller cap and inside an evaluated seller's cap, while the signed
  transfer moved 0.001 of that token. Intel's own cap was computed from the same
  number, because the preflight is not told the asset.
- `twzrdApprovePayment` now refuses, before intel, when the requirement names an asset
  that is not USDC on a scored network (Solana mainnet, Base mainnet):
  `twzrd_non_usdc_asset`. It is not an outage, so `failOpen` does not apply. Every
  adapter passes the asset through: the x402 client hook (`createTwzrdBeforePaymentHook`,
  AutoGate, PayKit), `evaluate_x402_resource`, `withTwzrdGuard`, `wrapFetchWithTwzrdGate`,
  the MCP hook, `safeFetch` and the Payment Control intelligence provider.
- `priceUsdcFromAmountMicro(amount, requirement)` returns `undefined` for a non-USDC
  asset on a network with a known USDC set (Solana clusters, Base, Base Sepolia).
  Other networks keep the old reading. A devnet USDC mint named on mainnet is not USDC.
- `twzrd.safeFetch` refuses a non-USDC asset with `non_usdc_asset`: its budget counts
  micro-USDC, so another asset was counted in the wrong units.
- New exports: `isUsdcRequirement`, `requirementAsset`. `TwzrdApproveContext` gains
  `asset`.
- Unchanged: a requirement that names no asset, USDC itself, and unscored networks.
  (Corrected in 0.11.2: the schemes do not default an unnamed asset to USDC.
  x402-solana refuses a requirement with no mint and @x402/svm fetches the mint
  before building the transfer, so an unnamed asset fails before signing.)
- Who was exposed: clients on `@x402/core` ≥2.23 with default spend controls already
  refused an unrecognised asset before any TWZRD hook ran. The exposure was the PayAI
  `x402-solana` path, clients with spend controls turned off, and older core.
  0.11.0 widened it from evaluated sellers to any never-seen seller.

## 0.11.0 — 2026-09-28

**Behaviour change: unevaluated sellers follow the card's cap.**

- A seller intel has never evaluated (`null_reason` set, or `score: null`) is no longer
  refused outright. Live intel answers such a seller with `decision: "warn"` and a
  `recommended_cap_usdc` of min($0.10, requested price) on 2026-09-28; the gate now allows the
  payment at or under that cap (`twzrd_unevaluated_within_cap_<price>_le_<cap>`) and
  refuses it above the cap, when the card has no cap, or when the price is unknown.
  An approval carries `unevaluated: true` and `score: null`. The free wash check still
  runs after it.
- New option `refuseUnevaluated` (env `TWZRD_REFUSE_UNEVALUATED`), default `false`.
  `true` restores the 0.9.9–0.9.16 behaviour: every unevaluated seller is refused with
  `twzrd_unevaluated_subject_<null_reason>`. The bounty preflight CLI sets it, so bounty
  payees are still refused when unevaluated.
- Direct callers of the exported `evaluateReadinessCard` must pass `priceUsdc` to get
  an approval for an unevaluated card. Without it the reason is now
  `twzrd_unevaluated_unknown_price_<null_reason>` (was
  `twzrd_unevaluated_subject_<null_reason>`); `approved` is still `false`.
- The $0.001 `/quick` escalation (`escalateOnWarn`) no longer runs for an unevaluated
  seller: intel has no paid score for it either, so the hop spent money without being
  able to change the decision.
- Why a minor: 0.9.9 made "never evaluated" a refusal in a patch release, which meant
  every new seller was refused before signing even when intel itself said "warn,
  within cap". This reverses that default, so it ships as a minor.
- **Why 0.11.0 and not 0.10.0:** see the 0.10.x entry below. Those version numbers are
  taken on npm.

Unchanged in 0.11.0: attribution headers. Every preflight still sends
`X-TWZRD-Client` and `X-Twzrd-Caller` (the gate version); `X-TWZRD-Integration` and
`X-TWZRD-Run-Id` are sent only when `attribution` is configured.

## 0.9.16 — 2026-09-28

- `createGuardedX402Fetch` recognises devnet USDC (Circle and faucet mints) on Solana
  devnet instead of treating it as an unknown asset.
- An `@x402/core` spend-control refusal is rethrown with a hint explaining that core's
  default controls ran before the TWZRD hook.
- A missing optional `@x402/fetch` peer throws an install hint instead of a bare import
  error.

## 0.9.15 — 2026-09-27

- Docs: the package README explains `@x402/core` ≥2.23 default spend controls
  (recognised assets, $1 per payment), which run before any `beforePaymentCreation` hook.

## 0.9.14 — 2026-09-27

- Tests run against `@x402/core` ^2.26 with its default spend controls on. No `src`
  change.

## 0.9.13 — 2026-09-26

- `safeFetch` counts a `pay()` that throws after the signer ran against the budget,
  instead of releasing it.

Entries below were reconstructed on 2026-09-28 by diffing the published tarballs, so
each change is listed under the first version that actually contains it. Several of
them changed allow/refuse or paid behaviour in a patch release; 0.11.0's policy exists
because of that.

## 0.9.12 — 2026-09-26 (paid behaviour change in a patch release)

- Buyer Path A defaults changed. With `x402Fetch` wired and the flags unset, a `warn`
  now takes the $0.001 `/quick` hop at any price; before, a `warn` at $2.50 or more
  bought the $0.05 receipt. `requireReceipt` default `onWarn` went from `true` to
  `false`.

## 0.9.11 — 2026-09-26 (behaviour change in a patch release)

- An `accepts[]` entry whose v1 and v2 price fields (`maxAmountRequired` / `amount`)
  or recipient fields (`payTo` / `pay_to`) disagree is refused on every path
  (`amount_field_conflict` / `payto_field_conflict`). New export
  `resolveRequirementFields`.

## 0.9.10 — 2026-09-20 (behaviour change in a patch release)

- The wash engine no longer hardcodes allow on an intel outage (timeout, 5xx, 429,
  throw, bad JSON). New modules: `attempt-echo`, `cloudflare-x402`, `foreign-key`,
  `paying-fetch`, `policy-fetch`, `wash-default`. See `COMPATIBILITY.md`.

## 0.9.9 — 2026-09-15 (behaviour change in a patch release)

- Base mainnet (`eip155:8453`) is scored instead of abstaining.
- **A seller intel never evaluated is refused** (`twzrd_unevaluated_subject_*`). Every
  new seller was refused before signing. 0.11.0 reverses the default.

## 0.9.8 — 2026-09-13 (behaviour change in a patch release)

- A merchant-card outage obeys `failOpen` instead of silently allowing. Before this, a
  card lookup that failed was treated as "no wash signal" and allowed the payment even
  with `failOpen: false`.

## 0.9.7 — 2026-09-12

- `evaluateIntent` re-checks the mandate ceiling and new-counterparty cap in the same
  step that records the spend, so two concurrent intents can no longer both clear one
  ceiling.
- `safeFetch` hands the payer only the offer the gate approved (`accepts: [selected]`),
  not the whole `accepts[]`.

## 0.9.4 – 0.9.6 — 2026-09-07 to 2026-09-12

- 0.9.4: `./unsafe` removed from the exports map and from the release contract. The
  version line was moved from 0.10.1 back to 0.9.4 (see below).
- 0.9.5: portable payment decisions (`twzrd.payment_decision.v1`) with an offline
  verifier.
- 0.9.6: reproducible build.

## 0.10.0, 0.10.1 — 2026-09-02, 2026-09-07 (deprecated)

- Both exported `./unsafe`, a documented signature-bypass export, because the release
  contract at the time required it for a "complete" release. Both also carried the
  merchant-card fail-open defect fixed in 0.9.8, and neither build is reproducible from
  source in git.
- Both are deprecated on npm. The line continued at 0.9.4. Semver ranks 0.10.1 above
  every 0.9.x, so an install pinned to `^0.10` stays on the deprecated line: move to
  `^0.11.0`.
