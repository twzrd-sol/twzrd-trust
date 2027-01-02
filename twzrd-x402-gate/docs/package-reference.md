# twzrd-x402-gate package reference

The npm landing page is [`../README.md`](../README.md) (kept under 64 KB so
npm does not truncate it). This file is the full integration and API
reference. It is not packed into the tarball (`package.json` `files` lists
`README.md`, `QUICKSTART.md`, and `CHANGELOG.md` only).


Wrap your agent's paying fetch. Refuse before its wallet signs when a quote is
over your cap, its recipient is not allowed, or the free preflight blocks or
cannot answer. Keep the reason in a local JSONL file.

## Start here: a blocked payment, no wallet

`createBuyerFetch` and `twzrd-buyer-demo` ship from 0.12.3, and `expectedAmount` from 0.12.4. In an ESM project:

```bash
npm install twzrd-x402-gate@0.35.0 @x402/core @x402/fetch
npx --no-install twzrd-buyer-demo
```

The install pin matches the [canonical quickstart](../../README.md#start-here-run-the-buyer-gate-without-spending). See the [gate changelog](../CHANGELOG.md) for release changes.

Or from a clone of this repository:

```bash
npm ci
npm run build
npm run buyer-demo --workspace=twzrd-x402-gate
```

The demo runs a real `@x402/fetch` client against a synthetic 402, refuses the
over-cap quote, and writes `.twzrd/demo-decisions.jsonl` under the directory it
runs in. No keys, network access, or funds are used. Expected fields:

```json
{"mode":"offline_fixture","decision":"block","reason":"price_cap_exceeded","signer_invocations":0,"paid_requests":0,"usdc_spent":0}
```

To test an unpublished build outside this workspace, pack from `twzrd-x402-gate/`
with `npm pack --ignore-scripts` and install the tarball in place of the registry
version.

## Which entry point?

| You are… | Use |
|---|---|
| Starting a new integration | `createBuyerFetch` (since 0.12.3; optional `expectedAmount` since 0.12.4) |
| Already using an official `x402Client` | `installTwzrdAutoGate(client)` |
| Using PayKit (`createPayKitClient`) | `installTwzrdAutoGate("pay-kit")` |
| Using PayAI `createX402Client({ beforePayment })` | `installTwzrdAutoGate("x402-solana")` |
| Using MPP (`Mppx.create({ onChallenge })`) | `installTwzrdAutoGate("mpp")` |
| Using the `@x402/mcp` client | `twzrdOnPaymentRequested` |
| Signing with your own code, without this package | [the paste-in check](#refuse-before-you-sign-without-this-package) |
| Keeping an older integration | `createGuardedX402Fetch`, `withTwzrdGuard`, `wrapFetchWithTwzrdGate`, or `twzrd.safeFetch` |
| Running a router or payment proxy that gates its users' payments | [`routerProfile({ failOpen })`](#router-profile-routerprofile) on a client hook or fetch wrapper (from 0.21.0) |

`installTwzrdAutoGate` is one function with those adapters. `twzrd.safeFetch` is
`spendControlSafeFetch`. The other export named `safeFetch` is the advisory CLI
pipeline in `src/safe-fetch.ts`, not this row.

`createBuyerFetch` is the front door for a new buyer. `createGuardedX402Fetch`
is legacy and stays for callers that already use it. They are not the same
wrapper:

- Both keep their rolling hour in a durable spend ledger, a JSONL file
  (`spendLedgerFile`, default `.twzrd/spend-v2.jsonl`) shared by every fetch, in
  any process, that points at that path, and kept across a restart. Each holds
  its own budget there: `buyer-fetch:<budgetScope>` and
  `guarded:<budgetScope>`. Until 0.28.0 `createGuardedX402Fetch` kept its hour in
  memory, and `createBuyerFetch` defaulted to `.twzrd/spend.jsonl`. See
  [Spend ledger file](#spend-ledger-file).
- `createBuyerFetch` refuses a seller Intel has never evaluated
  (`twzrd_unevaluated_subject_unknown_subject`). From 0.29.0 a first buyer can opt in
  with `refuseUnevaluated: false` and `refuseWashUnknown: false`, set together, plus
  `hourlyBudgetCap`; any other combination throws at construction and no environment
  variable opens it. The seller then signs only at or under its card's
  `recommended_cap_usdc` and your caps. `wash_flagged: true`, a `block` decision, a
  card with no cap and an Intel outage still refuse, and an evaluated seller without a
  full wash answer still refuses with `twzrd_wash_unknown`.
- `createBuyerFetch` requires `maxPricePerCall` and `allowedRecipients`, and it
  sets `unsupportedNetworkMode: "strict"`. A network the scorer marks unscored
  is refused. That includes a name containing `devnet`, `testnet`, or
  `sepolia`, and Base Sepolia. A Solana devnet named only by its CAIP-2 genesis
  id is still treated as scored (`network.ts`) and is not refused by this rule.
- `createGuardedX402Fetch` leaves caps and the allowlist optional. Its
  preflight uses the shared default `unsupportedNetworkMode: "observe"`, so
  those same unscored networks are allowed through without a reputation score.
  If you did set a spend cap, a non-USDC asset is still refused locally.

**Paid score on warn (Path A), by seat.** When a seat has a paying fetch, a
proceeding `warn` buys the $0.001 `GET /v1/intel/quick/{payTo}` and re-decides
on that score: below the floor, the payment is refused. The fetch/payWrap form
of `installTwzrdAutoGate` uses your payWrap as that fetch. The x402 client,
`"x402-solana"` and `"pay-kit"` seats, and `withTwzrdGuard`, do it when you
pass `x402Fetch`. `escalateOnWarn: false` turns it off. Since 0.28.0 the
defaults no longer buy the $0.05 `/trust` receipt before an allowed payment of
$2.50 or more: pass `requireReceipt: DEFAULT_BUYER_REQUIRE_RECEIPT` (exported)
to keep that rule, or `autoReceipt: true`.
`createBuyerFetch` makes no paid call, and the `"mpp"` seat has no paid hop. Details:
[First paid hop on warn](#first-paid-hop-on-warn-revenue-path).

## Defaults by entry point

Read from the constructors, not from the prose below. "Wash flagged" is
`refuseWashFlagged`. From 0.13.0 `refuseWashUnknown` is on wherever the
merchant-card check runs, unless that call passes `refuseWashUnknown: false` or
`TWZRD_REFUSE_WASH_UNKNOWN` is `0` or `false`; `createBuyerFetch` pins it on and
does not read that env. `TWZRD_AUTO_GATE=0` and `TWZRD_GATE_ENABLED=0` are a
different switch: only `installTwzrdAutoGate` reads them, and
`createBuyerFetch` does not. Neither turns off the `.kill` / `.pause`
sentinels: an install with evaluation off still refuses while one is in force.

| Entry point | Preflight outage | `TWZRD_FAIL_OPEN` | Wash flagged | Unscored network |
|---|---|---|---|---|
| `createBuyerFetch` | fail-closed (`failOpen: false` is passed in) | no | on, and `TWZRD_REFUSE_WASH_FLAGGED` cannot turn it off | strict: refuse |
| `installTwzrdAutoGate(client)`, `"pay-kit"`, `"x402-solana"` | fail-closed | yes | on, unless `TWZRD_REFUSE_WASH_FLAGGED` is `0` or `false` | observe: allow, then the wash check still runs |
| `installTwzrdAutoGate("mpp")` | fail-closed: the default seller provider (`createTwzrdIntelligenceProvider`) refuses on a preflight or merchant_card outage; `intelligenceOptions: { failOpen: true }` opts in | not read | on by default (merchant_card wash refuse, unknown wash refused, via the same `twzrdApprovePayment` pipeline as the x402 seats); `intelligence: false` is local policy only, no wash check | not observe/strict. An unknown cluster is refused; `devnet` is a known cluster |
| `twzrdOnPaymentRequested` | fail-closed when called with no config | yes, inside the approval (`resolveConfig()`) | on, unless that env opt-out, when no config is passed | observe |
| `createGuardedX402Fetch` | fail-closed. After the local cap check it calls `createTwzrdPayKitBeforePaymentHook`, which is `evaluateBeforePaymentCreation`. That is the same evaluator `installTwzrdAutoGate("pay-kit")` returns. The client you pass does not have to be PayKit | yes | on, unless that env opt-out | observe. A set spend cap still refuses a non-USDC asset |
| `withTwzrdGuard` | fail-closed | yes | on, unless that env opt-out | observe |
| `wrapFetchWithTwzrdGate()` | fail-closed when you pass no config, or pass `resolveConfig()` | yes, unless the config you pass already set `failOpen` | same as the config you pass; `resolveConfig()` is on unless that env opt-out | observe, unless the config you pass says `strict` |
| `twzrd.safeFetch` | none, unless you pass `preflight`. A throw from that callback propagates | not read | not applied | no observe/strict mode. Optional `allowNetworks` can refuse `network_not_allowed` |

## Put it on your paying call

Pass a dedicated official `x402Client` with your scheme and signer registered:

```js
import { createBuyerFetch } from "twzrd-x402-gate";

const guardedFetch = createBuyerFetch({
  client,                         // your configured x402Client
  maxPricePerCall: "0.01",         // exact USDC decimal; required
  allowedRecipients: [sellerPayTo],// explicit payTo allowlist; required
  hourlyBudgetCap: "1.00",         // optional rolling cumulative cap
  decisionFile: ".twzrd/decisions.jsonl",
  spendLedgerFile: ".twzrd/spend-v2.jsonl",
  // allowWarn: false,             // refuse an Intel warn too (default: a warn proceeds within Intel's cap)
});

try {
  const response = await guardedFetch(resourceUrl); // ordinary fetch signature
} catch (error) {
  console.error(error.reason ?? error.message);
}
```

Caps and recipients are checked against the selected requirement at
`onBeforePaymentCreation`. Supported payment assets are USDC on scored Solana
mainnet and Base mainnet; unscored networks refuse. EVM recipient comparison
ignores case; Solana comparison preserves case. An empty allowlist refuses all.

### Spend ledger file

`spendLedgerFile` (default `.twzrd/spend-v2.jsonl`) is the append-only JSONL
file behind the hourly budgets of `createBuyerFetch` and
`createGuardedX402Fetch` and behind `createMppSpendAccounting`. Each row
carries the SHA-256 of the row before it. An edited, dropped or reordered row
makes reads and writes refuse instead of counting less.

- **Holds.** An approved payment's amount is written as a `hold` row before
  signing, then settled by a `hold_signed`, `commit` or `release` row. Open
  holds count against the budget. A hold whose process has died is settled by
  the next writer: committed if it was signed, released if not. A hold from
  another host is settled the same way after 15 minutes. A settled session
  voucher counts only what it adds above the channel's committed high-water.
- **Expiry.** A signed hold counts for its hour, or until its authorization
  expires if that is later: the `validBefore` the payment header signs, and
  never later than signing time + `maxValidityWindowSeconds`. Its commit keeps
  counting the same way from the commit time, because a settlement header is
  the seller's word and an unsettled authorization can be collected until it
  expires.
- **Several processes.** Writes take `<file>.lock`, which is created whole (a
  temp file, hard-linked into place) and held for one read and one append,
  never across a network call. A waiter backs off on timers, so the event loop
  keeps running, and gives up after 3 s with `spend ledger lock timeout`; the
  payment is then refused. A lock left by a dead process on this host is
  removed once it is 5 s old, one from another host after 15 minutes. If a
  crash leaves `<file>.lock.reaper` behind, the timeout error names it: remove
  it only when no process is using the ledger. A crash in the middle of an
  append leaves an unterminated last row; reads and writes then refuse until
  the file is repaired.
- **Hosts.** A pid is checked only for an owner with the same host identity:
  the hostname plus, on Linux, the PID namespace and boot id. Containers that
  share a hostname but not a PID namespace count as separate hosts, as does
  the same machine before a reboot. Another host's lock and holds are judged on
  its own clock, so hosts that share one file must keep their clocks in sync,
  and an owner that stalls for 15 minutes can lose its lock and its unsigned
  holds.
- **Older readers.** Hold rows carry their amount in `hold_micro` with
  `micro: "0"`, so 0.27.0, which sums `micro` over every row, counts committed
  spend only. 0.28.0 reads 0.27.0 rows as committed spend. The file name
  changed (0.27.0's `createBuyerFetch` default was `.twzrd/spend.jsonl`), so
  spend recorded there is not counted unless you point `spendLedgerFile` at it.
- **Cost.** Every write and every budget read re-reads and re-hashes the whole
  file. Measured on one machine: about 15 ms per operation at 10,000 rows
  (2 MB) and 150 ms at 100,000 rows (22 MB), and a payment takes three or four
  such writes. There is no compaction. Start a new file when it grows: a budget
  only reads the last hour (a day for MPP holds).
- **`createFileSpendLedger(path)`** still implements the synchronous
  `SpendLedger` interface used by Payment Control (`evaluateIntent`, a `ledger`
  option) and `spendControlSafeFetch`:
  reads take no lock, and `record` never waits: it tries the lock once, and
  when another process holds it, writes the row to its own pending journal
  (`<file>.pending.<host>.<pid>.<thread>`) instead. Every read counts journal
  rows at once; a background flush on timers (`flushPending()`) or the next
  locked write folds them into the chain, and a dead writer's journal is folded
  by the next writer. A writer also folds its journal once, without waiting, as
  its thread or process exits; a worker thread that exits while the lock is
  held leaves its journal counted until its process exits. Rows in the chain and
  in journals are appended without `fsync`: they survive a crash of the writing
  process, and a power loss can drop the most recent ones. Across processes, a
  `spentMicro` check followed by `record` is not atomic; only the hold methods
  (`reserveAsync` and the rest) are.

### Bind the quote: `expectedAmount` (0.12.4)

`maxPricePerCall` is a ceiling: with a $1,000 cap, a $1,000 challenge passes it.
To refuse any amount other than the one you were quoted, also pass
`expectedAmount`:

```js
const guardedFetch = createBuyerFetch({
  client, maxPricePerCall: "1.00", allowedRecipients: [sellerPayTo],
  expectedAmount: "0.01",          // exact USDC decimal the seller quoted
});
```

The atomic amount the signer would authorize, on the offer the client selected,
must equal it exactly. A lower or higher amount refuses with
`expected_amount_mismatch` before preflight or signing. Only the selected offer
is checked, so a 402 that lists several offers can refuse even when another
offer matches. The cap still applies and keeps `price_cap_exceeded`. A fixed
`expectedAmount` above `maxPricePerCall` throws at install; values take up to 6
decimal places.

One wrapper can serve several resources with a function that returns the quote
per payment: `expectedAmount: ({ resource, payTo, network, signal }) =>
quotes.get(resource)`. It never sees the challenged amount. `resource` is the
normalized request URL (`new Request(url).url`, with its query), and `payTo` is
spelled as the challenge spells it, so key lookups the same way. When it returns
no decimal string or throws, the call refuses with `expected_amount_unavailable`
and the error keeps the cause. An abort while it is pending refuses with
`request_aborted`.

Added in 0.12.4. 0.12.3 does not have this option: TypeScript rejects it there
as an unknown property, and plain JavaScript ignores it without an error, so pin
0.12.4 or later before relying on it.

The free preflight and merchant-card checks run before signing. This entry
point has no fail-open or disable switch: legacy `TWZRD_FAIL_OPEN`,
`TWZRD_AUTO_GATE`, and `TWZRD_GATE_ENABLED` cannot bypass it. A `warn` can proceed
within local caps and the preflight's policy. A check that cannot answer refuses.

Decisions are flushed locally before signing; no decision-upload request is
made. Rows retain recipient, network, atomic amount and resource **origin**,
not URL paths/queries, credentials, signatures or response bodies. The
`signer_invocations: 0` field describes the decision's pre-sign point, including
an allow row; it does not claim an allowed call stayed unsigned or settled.
Free preflight still sends the requested seller, resource URL and price to intel.

The spend ledger holds each approved payment's amount before signing. A
settlement header with `success: true` and a transaction commits it. A refusal
before signing releases it. Once the payment is signed, nothing the seller sends
releases it: `success: false`, a failed response with no settlement header and
a settlement reference already counted all leave it held and counted against
the budget, because the seller can still settle a signed payment. A signer
error or an uncertain outcome stays held too. It does not claim confirmed settlement or
refunds. A supplied hourly budget survives process restarts and holds across
processes that share the file ([Spend ledger file](#spend-ledger-file)).
Local write failures refuse signing. HTTP redirects and pre-signed input
headers are refused. Configure the client before wrapping it, use the returned
fetch for payments, and do not add bypass/recovery hooks or mutate its signer
path afterward. Core's own spend controls can impose additional restrictions.

No paid score or receipt is bought by this wrapper. `/quick` (0.001 USDC) is an
optional unsigned Solana seller score; `/trust` (0.05 USDC) is an optional signed
V7 receipt of that score. Neither proves a GPU or model completed work.

The offline demo proves a local refusal, not outside adoption. First outside
use requires evidence from another agent using the installed wrapper on its
own payment path.

## Refuse before you sign without this package

If your agent signs with its own code, paste this in front of the signer. It
calls the two free routes the gate calls, `POST /v1/intel/preflight` and
`GET /v1/intel/merchant_card/{payTo}`, and refuses on the same answers that
`createBuyerFetch` refuses on. No key, wallet, or account. It runs server-side
(Node 18+, Deno, Bun, Workers): intel does not answer browser CORS requests
from other origins.

<!-- paste-in-preflight:start -->
```js
const INTEL = "https://intel.twzrd.xyz/v1/intel";
const refuse = (why) => { throw new Error(`refuse: ${why}`); };

// Call with the payTo, USDC price, and URL of the offer your client selected,
// before your wallet signs. Returns the card, or throws to refuse.
async function beforeYouPay({ payTo, priceUsdc, resourceUrl }) {
  if (!(Number.isFinite(priceUsdc) && priceUsdc >= 0)) refuse("price unknown");
  const signal = AbortSignal.timeout(2000); // slow or down = refuse
  const headers = { "content-type": "application/json" };
  const [pf, mc] = await Promise.all([
    fetch(`${INTEL}/preflight`, { method: "POST", headers, signal,
      body: JSON.stringify({ seller_wallet: payTo, price_usdc: priceUsdc, resource_url: resourceUrl }) }),
    fetch(`${INTEL}/merchant_card/${encodeURIComponent(payTo)}?full=true`, { headers, signal }),
  ]);
  if (!pf.ok || !mc.ok) refuse(`intel HTTP ${pf.status}/${mc.status}`);
  const card = (await pf.json()).readiness_card ?? {};
  const cap = card.recommended_cap_usdc;
  if (card.decision !== "allow" && card.decision !== "warn") refuse(`decision ${card.decision}`);
  if (card.null_reason || card.score === null) refuse(`not evaluated (${card.null_reason})`);
  if (!((card.trust_score ?? 0) >= 40)) refuse(`score ${card.trust_score} below 40`);
  if (card.decision === "warn" && !Number.isFinite(cap)) refuse("warn without a cap");
  if (Number.isFinite(cap) && priceUsdc > cap) refuse(`price ${priceUsdc} over cap ${cap}`);
  // Wash: only a measured false with full coverage is clean. null or partial is unknown.
  const m = await mc.json();
  const coverage = String(m.wash_confidence || m.confidence || "").trim().toLowerCase();
  if (m.wash_flagged !== false) refuse(`wash_flagged ${m.wash_flagged}`);
  if (coverage !== "full" || m.wash_stale === true || m.ring_evaluated === false ||
    m.circular_flow_signals?.ring_evaluated === false) refuse(`wash coverage ${coverage || "unknown"}`);
  return card; // allow, or warn within its cap: now let your client sign
}
```
<!-- paste-in-preflight:end -->

Sign only if it returns. `amount` on an x402 offer (`maxAmountRequired` in v1)
is in atomic units, and USDC has 6 decimals on Solana and Base:

```js
await beforeYouPay({ payTo: offer.payTo, priceUsdc: Number(offer.amount) / 1e6, resourceUrl });
```

Run against live intel on 2026-10-30, it let a warn seller through at its
0.002 cap, and refused the same seller at 5 USDC (`price 5 over cap 1`), the
refuse fixture `CnTmHDXVEafkc8sFSzNky9w5zwk63Bk2mHZZodorjhvR`
(`decision block`), a wallet intel had never seen (`not evaluated
(unknown_subject)`), and a malformed address (`intel HTTP 400/400`).
`test/readme-paste-in-preflight.test.ts` runs this block and `createBuyerFetch`
on the same intel answers and checks that both refuse the same payments.

What it leaves out, and `createBuyerFetch` does: the `payTo` allowlist,
`maxPricePerCall`, `expectedAmount`, the hourly budget, the local decision and
spend logs, and refusing unscored networks. Only Solana mainnet and Base
mainnet (`eip155:8453`) are scored, so refuse any other network before you call
it. Do not add `x-twzrd-caller` / `x-twzrd-client` unless you intend to opt in
to identifying headers. Intel can still record client IP and request metadata.

Optional, and it spends 0.001 USDC per warn from your wallet: buy the paid
score and re-decide, as the package's Path A does. `payingFetch` is your own
x402-paying fetch. Like `quickCheck`, it never refuses because the paid call
failed; it refuses only on a paid score below the floor.

<!-- paste-in-preflight:start -->
```js
async function quickOnWarn(card, payTo, payingFetch) {
  if (card.decision !== "warn") return;
  const body = await payingFetch(`${INTEL}/quick/${encodeURIComponent(payTo)}`)
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (typeof body?.score === "number" && body.score < 40) refuse(`paid quick score ${body.score}`);
}
```
<!-- paste-in-preflight:end -->

## Demand Desk replay guard (opt-in, 0.16.1)

The guard was introduced in 0.16.1 and remains opt-in in 0.35.0. The
[0.32.0 changelog](../CHANGELOG.md) describes the router-profile identifying-header
opt-out and the merchant-card 401/404 fail-closed contract.
For x402 attempt tracking, see [the outcome ledger](#outcome-ledger-outcomeledger),
an opt-in path on `createGuardedX402Fetch`. The `createBuyerFetch` quickstart
above exercises a pre-sign refusal. It does not test end-to-end Base recovery
after a lost paid response; that recovery path is not a supported claim here.

`createDemandDeskWallet` refuses a second vault spend on the same intent hash only when you pass `replayGuard`. If you leave it out, nothing changes. The guard reads the buyer-side outcome ledger before signing. If the intent is in `signing`, `unknown`, `completed` or `paid_incomplete`, it throws `DemandDeskReplayError` (`code: "vault_spend_replay"`). An `approved` record is moved to `signing` right before the signer call.

From 0.31.0 only an `approved` record signs. No record, or a `refused`, `expired` or `not_settled` one, throws `DemandDeskNotApprovedError` (`code: "vault_spend_not_approved"`, `state` is the record's state or `"absent"`) and the signer is not called: call `ledger.begin` (a new decision id for a closed intent) before you sign. Pass `approvalOf` to check the transaction against the approval too: it returns `{ amountAtomic, payTo?, decisionId? }` decoded from the transaction, and any field that differs from the record is refused with `detail: "claim_mismatch:<field>"`. The ledger's `begin` also allows one unresolved attempt per operation (`approval.operationId`, else the request): a second intent for it throws `OutcomeLedgerBlockedError` with reason `unresolved_operation` until the first is resolved.

From 0.20.0 the wallet also reads `.kill` and `.pause` itself, with or without `replayGuard`: in every `verify` (each item of a batch, and the signed transaction before it is sent) and again in the same synchronous step as each signer call. While `.kill` is present or `.pause` is in force it throws `DemandDeskHaltedError` (`code`: `twzrd_kill_switch`, `twzrd_payment_paused` or `twzrd_pause_corrupt`) and the signer is not called. The ledger record stays `approved`, so the same authorized spend signs once the halt is lifted. The files are found through the `sentinel: { stateDir, killFilePath, pauseFilePath }` option, else `TWZRD_STATE_DIR` / `KILLSWITCH_KILL_FILE` / `KILLSWITCH_PAUSE_FILE`, else `./data`. No setting turns the read off. Building the wallet reads nothing and never throws on a halt: a wallet built during a halt signs after the halt is lifted, with no restart.

```ts
import { createDemandDeskWallet, createMemoryOutcomeLedger, DemandDeskReplayError } from "twzrd-x402-gate";

const ledger = createMemoryOutcomeLedger(); // or createFileOutcomeLedger(path)
const wallet = createDemandDeskWallet({
  ...adapter, // messageBytes, expectation, signTransaction, sendTransaction, isActive
  replayGuard: {
    ledger,
    // must return the same key you passed to ledger.begin({ intentHash, ... })
    intentHash: (tx, context) => intentHashFor(tx, context),
    // optional (0.31.0): what the transaction pays, decoded from the transaction itself
    approvalOf: (tx) => ({ amountAtomic: amountOf(tx), payTo: recipientOf(tx) }),
  },
});
```

## Other integration APIs

The existing APIs below retain their own defaults and optional switches.

Commerce loop (directory → preflight → AutoGate → verify → evidence bundle):
repo [docs/COMMERCE-KIT.md](../../docs/COMMERCE-KIT.md). `exportEvidenceBundle` /
`npx twzrd-evidence-bundle` writes `twzrd.evidence_bundle.v1`.

### Lower-level call (named export `twzrd`)

```js
import { twzrd } from "twzrd-x402-gate";

const result = await twzrd.safeFetch(url, {
  maxSpend: "0.10",              // per-call cap AND cumulative budget
  allowNetworks: ["solana", "base"],
  requireOfferBinding: true,     // compose → verify hard bind → only then pay()
  composeBoundTransaction,       // build unsigned bound bytes (no keys)
  pay,                           // sign/submit only after bind-v1 hard verify
});
// result.verdict: "allow" | "warn" | "block" — blocks have signerInvocations === 0
// result.receipt: { strength: "hard"|"soft"|"refuse", leaf_hash, fact_type: "resource_bound" }
```

`requireOfferBinding` is fail-closed: missing `composeBoundTransaction` returns
`bind_required_no_compose` with `signerInvocations === 0` (pay is never called).
The gate verifies the composed bytes, then calls `pay()` with that
`transactionBase64`. The old post-pay check remains as
`verifyOfferBindingAfterPay` only. This SDK never holds keys.

From 0.22.0, the hard bind check holds the composed transaction to an instruction
allowlist. It may carry, and nothing else:

- ComputeBudget `SetComputeUnitLimit` and `SetComputeUnitPrice`, one of each, no accounts;
- the bind memo and at most one other memo, each with no accounts and non-empty UTF-8 data;
- one Associated Token Account `CreateIdempotent`, funded by the transaction's fee payer,
  whose account is the bound recipient's token account for the bound mint, under the
  transfer's token program (a plain `Create` is refused);
- one SPL Token or Token-2022 `TransferChecked` with exactly four accounts;
- Lighthouse (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`) assertion instructions, first
  data byte 2 to 17, anywhere and in any number. Wallets such as Phantom add them; they
  fail the transaction when an assertion is false and move nothing. Any other Lighthouse
  instruction is refused with `lighthouse_instruction_not_allowed`.

The message must be legacy or v0.

Any other instruction (a System transfer, a second token transfer, an unknown program),
an instruction whose program or accounts are not in the static account list, or a
transaction with address lookup tables is refused with `bind_unexpected_instruction`
and `pay()` is not called. `detail` names the first violation in instruction order, for
example `bound tx instruction refused: program_not_allowed:11111111111111111111111111111111`.
`evaluateResourceBindLegsFromSvmTx` returns that same string as its reason
(`BOUND_TX_INSTRUCTION_REFUSED` is the prefix). Not bounded by this check: the compute
unit price. A transaction to which a wallet or a facilitator adds other instructions of
its own (a multisig or transfer-hook transfer with more than four accounts) is refused:
compose the bound transaction without them. An offer that sets its own `extra.memo`
cannot be bound and is refused with `bind_seller_memo_conflict` before compose. The transaction string has to be canonical base64, or it does
not verify as a hard bind (`bind_mismatch`).

Full walkthrough: [QUICKSTART.md](https://github.com/twzrd-sol/twzrd-trust/blob/main/QUICKSTART.md) ·
verify receipts yourself: [REVIEW.md](https://github.com/twzrd-sol/twzrd-trust/blob/main/REVIEW.md)

**Core product (buyer gate):** after the client selects the exact payment requirement and
**before** payment payload creation / wallet signing — free preflight + merchant_card wash
refuse. Protects the **payer** from a risky **merchant** (`payTo`). Chain-neutral envelope;
**Solana mainnet and Base mainnet (`eip155:8453`)** are scored. Other EVM networks do not run the scored preflight.

### Default-on AutoGate (5 lines)

```bash
npm install twzrd-x402-gate@0.35.0 @x402/core @x402/fetch @x402/svm
```

```typescript
import { x402Client } from "@x402/core/client";
import { installTwzrdAutoGate } from "twzrd-x402-gate";

const client = new x402Client();
// refuseWashFlagged defaults true; gateOnCanSpend stays false unless you opt in
installTwzrdAutoGate(client, { refuseWashFlagged: true });
// then register schemes + wrapFetchWithPayment as usual
```

**Historical intercept proof (2026-07; 0 USDC, wash seller never reaches signer):**

```bash
cd twzrd-x402-gate && npm run autogate-block-proof   # needs network: live intel preflight
# writes block-proof-<run_id>.json  (schema twzrd.autogate_block_proof.v1)
# public reason: TWZRD_TRUST_GATE_BLOCK: wash_flagged
```

`gateOnCanSpend` remains **opt-in** (`false` by default; set `true` or `TWZRD_GATE_ON_CAN_SPEND=1` only when you want hard cap enforcement).

**Optional (0.8.1):** a resource-server settle hook so merchants can apply **customer policy**
before they settle and serve (abuse, sanctions, bots, “don’t serve this payer”). Not an equal
mirror of the buyer problem — settled USDC is final; wash resistance is mainly TWZRD scoring.

## Seller settle guard (`onBeforeSettle`) — optional 0.8.1

Resource servers can screen the **payer** before *they* settle an inbound payment and serve
the resource. Use for merchant policy (abuse / sanctions / bots / customer selection). TWZRD is
not in the settlement path: advisory + fail-open by default. Attaches to official
`x402ResourceServer.onBeforeSettle` (inherited by `@x402/express|hono|next|fastify` and Python x402).

Do **not** treat this as “protect merchant reputation by rejecting USDC” — anyone can still
transfer on-chain. Wash/sybil edges are primarily discounted in TWZRD scoring, not forced
revenue refusal.

```bash
npm install twzrd-x402-gate@0.35.0
```

```typescript
import { x402ResourceServer } from "@x402/core/server";
import { createTwzrdSettleGuard, twzrdPayerScreen } from "twzrd-x402-gate";

const server = new x402ResourceServer(facilitator);
server.onBeforeSettle(
  createTwzrdSettleGuard({ screen: twzrdPayerScreen() }),
);
```

**Defaults (fail-open / advisory):**

| Behavior | Default |
|----------|---------|
| Abort settlement | `decision=block` **or** `wash_flagged=true` |
| `warn` | **allowed** (continues) unless you set `abortOn.warn` |
| Default screen | free `GET /v1/intel/merchant_card/{payer}` via `twzrdPayerScreen()` |
| Screen/extract timeout | `timeoutMs: 3000` — on timeout, **continue** (fail-open) |
| Unresolved payer / null screen / screen error | **continue** unless `failOpen: false` |
| exact-SVM payload, no `@x402/svm` peer installed | reports `twzrd_svm_peer_missing` (warns once) and **continues** — without the peer, SVM payers are never screened; install it or set `failOpen: false` |
| Paid `/v1/intel/trust` | **not** default — inject a custom `screen` if you want it |

Payer identity prefers signed/encoded scheme fields (EIP-3009 `authorization.from`, Permit2
`permit2Authorization.from`, exact-SVM `payload.transaction` via optional peer `@x402/svm`)
over client-supplied loose aliases — so a spoofed `payload.payer` cannot bypass screening.

Offline demo: `npx tsx examples/seller-settle-guard.ts`  
Fixture-backed SVM extract tests live in `test/seller-hook.test.ts` +
`test/fixtures/exact-svm-transfer-checked.ts`.

**PayAI agentic-payments** (the active PayAI SDK, not the dormant x402-solana):
`npx tsx examples/payai-agentic-onPaymentVerified.ts` — wire `onPaymentVerified`
→ `toPayaiVerifyResult` to screen payers before serving. Fail-open by default.


## Canonical integration (official x402 client)

```typescript
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { installTwzrdX402ClientHook } from "twzrd-x402-gate";

const client = new x402Client();
client.register("solana:*", new ExactSvmScheme(svmSigner));
// Optional: client.register("eip155:*", new ExactEvmScheme(evmSigner));

installTwzrdX402ClientHook(client, {
  gateOnCanSpend: false, // decision-only default (warn allowed)
  refuseWashFlagged: true,
});
// Strict opt-in: gateOnCanSpend: true — also block when can_spend=false
// → onBeforePaymentCreation: scores selectedRequirements, abort if policy denies

const fetchWithPayment = wrapFetchWithPayment(fetch, client);
await fetchWithPayment("https://merchant.example/paid");
```

```text
official x402 client receives 402
  → selects exact requirement
  → onBeforePaymentCreation
  → TWZRD (network + payTo + amount + resource)
  → local policy allow | warn | block
  → agent-owned wallet signs same requirement
```

No AgentCash. No marketplace. No second probe. No TWZRD custody.

> **Note on `@x402/core` Defaults:** `@x402/core` >= 2.23.0 evaluates default spend controls *before* invoking TWZRD hooks. Calls breaching `core` defaults or referencing unrecognized assets abort before the gate preflight or callbacks execute. Use `setSpendControls(false)` or `x402Client.fromConfig` if core spend limits should be deferred entirely to TWZRD.

### PayKit (`@solana/pay-kit`)

Foundation [pay-kit#303](https://github.com/solana-foundation/pay-kit/pull/303)
exposes `onBeforeX402PaymentCreation` on `createPayKitClient` and registers it
on the internal x402Client. Pass TWZRD as that option — no TWZRD branding inside
pay-kit itself. This package does not hard-depend on unpublished `@solana/pay-kit`.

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
Same official `@x402/core` context hook as Path E. Abort returns
`{ abort: true, reason }`; PayKit throws before `signTransactions`.

### MCP (`@x402/mcp`)

Wire `twzrdOnPaymentRequested` / prefer `onPaymentRequired` + `onBeforePayment` per
[lifecycle hooks](https://docs.x402.org/advanced-concepts/lifecycle-hooks). Same policy core.

### Raw-fetch composition (injectible pay client only)

```typescript
import { installTwzrdAutoGate } from "twzrd-x402-gate";
import { wrapFetchWithPayment } from "@x402/fetch";

// Guard RAW fetch, then hand to a client that still surfaces 402 to the guard layer
// — OR installTwzrdAutoGate(x402Client) (canonical) / installTwzrdX402ClientHook alias.
const payingFetch = installTwzrdAutoGate((guarded) =>
  wrapFetchWithPayment(guarded, client),
);
```

## Buyer flow — locked sequence

Canonical path for every agent that spends USDC on Solana x402:

| Step | Call | Cost | What gates pay |
|------|------|------|----------------|
| 1 | `POST /v1/intel/preflight` | free | `decision=block` → refuse (`twzrd_decision_block`). Score floor / optional `can_spend` also deny. |
| 2 | `GET /v1/intel/merchant_card/{payTo}` | free | `wash_flagged: true` → refuse by default (`twzrd_wash_flagged`). A reachable card without full, fresh, ring-evaluated wash coverage → refuse by default (`twzrd_wash_unknown`, from 0.13.0). HTTP 401/403 → refuse (`twzrd_card_lookup_failed`; failOpen does not open it). HTTP 404 is unseen: over-cap or uncapped amounts refuse. A card outage (5xx/429/timeout/bad JSON) → refuse by default (`twzrd_card_unreachable_fail_closed`). **Only tightens** step 1. |
| 3 | First paid hop `quickCheck` | $0.001 | On an approved `warn` with `x402Fetch` wired: `GET /v1/intel/quick/{payTo}` only. That hop does not request `GET /v1/intel/trust/{payTo}`. `/trust` at $0.05 is a separate allow-path receipt, not the warn hop. |
| 4 | Pay (or refuse) | resource price | Only if steps 1–2 approved (and any opt-in paid escalate did not block). |

**Outages and unknowns (fail-closed by default):**
- Preflight HTTP/network error → refuse (`twzrd_fail_closed`). `TWZRD_FAIL_OPEN=true` restores the legacy allow-on-outage on the entry points that read it; `createBuyerFetch` does not read it.
- Merchant card **outage** (5xx, 429, thrown fetch, non-JSON 200), on a reputation-scored path and, from 0.25.1, on the unscored-network `observe` path → refuse with `twzrd_card_unreachable_fail_closed`; the same `failOpen` switch opens it. This is tighten-only: an already-blocked payment keeps its more specific reason.
- Merchant card **HTTP 401/403** → refuse with `twzrd_card_lookup_failed`. That is an auth/lookup failure, never an unseen seller, and `failOpen` does not open it (0.32.0).
- Merchant card **HTTP 404** is intel answering "unseen", not an outage. Defaults refuse it as `twzrd_wash_unknown`. On `routerProfile` (and any seat with `refuseWashUnknown: false`) pay only within a known preflight cap; an over-cap, unknown-price, or uncapped amount refuses (`twzrd_card_unseen_over_cap_*`, `twzrd_card_unseen_unknown_price`, `twzrd_card_unseen_no_cap`) (0.32.0).
- Merchant card **reachable** but without a full wash answer → refuse with `twzrd_wash_unknown` (the default from 0.13.0, `refuseWashUnknown`; 0.12.x allowed this case). That is: no card (including a 404/400), no `wash_flagged` boolean (missing or `null`), wash confidence other than `full`, `ring_evaluated: false`, or `wash_stale: true`. It is intel answering, not an outage, so `failOpen` does not open it. Opt out with `refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN=0`; `createBuyerFetch` pins it on and does not read that variable. HTTP 401/403 is not this path.
- Unscored-network `observe`: a card outage refuses unless `failOpen` is set (0.25.1; before, it kept the observe allow). `twzrd_wash_unknown` is not applied (scored networks only); `wash_flagged: true` still refuses.
- Unscored-network `observe` (0.26.0): a named asset the USDC table does not list for that network refuses (`twzrd_non_usdc_asset`), and a price above `unscoredMaxUsdc` (default 0.10, `null` for none) or an unknown price refuses. A card 404 stays an allow under that ceiling.
- `wash_flagged: true` on a reachable card triggers the wash refuse or the soft cap. Nothing is invented for a field the card does not carry: a missing `wash_flagged` is reported as `washFlagged=null`, and by default it is refused as unknown, not read as clean.

**Wash policy (exact, in this order):**
- Prior preflight deny → unchanged (wash never loosens a block).
- `refuseWashFlagged=false` → the merchant card is not fetched and neither wash rule applies; keep preflight approval.
- `wash_flagged=true` + no cap → `approved=false`, `reason=twzrd_wash_flagged`, `verdict=block`.
- `wash_flagged=true` + `washMaxUsdc` set + `priceUsdc <= cap` → allow so far, `washCapped=true`, reason `twzrd_wash_capped_{price}_le_{cap}`.
- `wash_flagged=true` + price above cap (or price unknown) → refuse with `twzrd_wash_flagged_above_cap_*`.
- Then coverage, on a scored network with `refuseWashUnknown` on (the default): a reachable card without full, fresh, ring-evaluated coverage → `approved=false`, `reason=twzrd_wash_unknown`, `verdict=block`. A soft-capped allow from the line above is subject to it too.
- `wash_flagged=false` with full, fresh, ring-evaluated coverage → keep preflight approval. With `refuseWashUnknown=false`, so does any reachable card that is not `wash_flagged=true`.

**Order note:** `onWarnUpsell` (points at first paid hop `GET /v1/intel/quick` $0.001) fires on preflight `warn` **before** the merchant_card wash check. A wash-flagged seller that preflighted as `warn` may still get the upsell hook, then be refused on step 2. Optional V7 `GET /v1/intel/trust` $0.05 stays `autoReceipt` / `requireReceipt` / `escalateOnWarn:false`.

Dogfood (one public live proof path):
- Free only (wash refuse, from a checkout): `npm run wash-dogfood` → [`examples/wash-refuse-dogfood.ts`](../examples/wash-refuse-dogfood.ts). Fixtures checked live on 2026-11-16: a `wash_flagged=true` seller that preflights `block` (plus an alternate) and a clean control with `wash_flagged=false` and full coverage. The overlay moves, so each run re-reads the card and fails on a fixture that has drifted; override with `WASH_PAYTO` / `CLEAN_PAYTO`.
- Official client + Path E hook (live Solana ≤$0.001): `npm run official-dogfood` → [`examples/official-x402-dogfood.ts`](../examples/official-x402-dogfood.ts). Needs `@x402/fetch` `@x402/svm` `@x402/core` `@solana/kit` `@scure/base` and a funded Solana key (`SVM_KEYPAIR_PATH` or `~/.agentcash/solana-wallet.json`). `--block` exercises hard `gateOnCanSpend` abort with $0 spend.
- Multi-hook composition (amount cap then TWZRD, abort short-circuit) is proven offline against the real `x402Client` in `test/x402-official-compat.test.ts`.
- Release identity: `CLIENT_VERSION` is read from `package.json` (single source of truth); `npm test` includes `version-identity`; `npm run pack-smoke` packs the tarball and checks the installed header.

## Install

```bash
npm i twzrd-x402-gate
```

This doc describes **0.35.0**. Check `npm view twzrd-x402-gate version` for the latest release.

### CLI commands (package `bin`)

`twzrd-safe-fetch`, `twzrd-gate-eval-refuse`, `twzrd-gate-doctor`, `twzrd-evidence-bundle`,
`twzrd-payment-decision`, `twzrd-bounty-preflight`, `twzrd-cold-start`, `twzrd-topup` (run with `npx <name>`).

### Pay-path behavior (0.12.4)

- Scored preflight runs on Solana mainnet and Base mainnet (`eip155:8453`). Other EVM networks do not run the scored preflight.
- A missing `payTo` is never approved.
- A buyer preflight outage does not sign unless `TWZRD_FAIL_OPEN=true`, except `createBuyerFetch`, which forces `failOpen: false` and does not read that variable.
- An unevaluated seller (`null_reason: unknown_subject`) does not sign by default from 0.13.0 (`refuseUnevaluated`). With `refuseUnevaluated: false` it can be paid up to its card's `recommended_cap_usdc`, and above the cap it does not sign (see *Unevaluated sellers* under Policy).
- A price above `recommended_cap_usdc` does not sign.
- Disagreeing v1/v2 price or recipient fields are refused.
- An approved `warn` with a wired paying fetch requests `/v1/intel/quick` and does not request `/v1/intel/trust`.
- `createTwzrdBeforePaymentHook` does not read `TWZRD_AUTO_GATE` or `TWZRD_GATE_ENABLED`; those switches apply only to `installTwzrdAutoGate`.
- `createTwzrdSettleGuard` stays fail-open by default, so an unavailable gate does not abort.
- From 0.22.0, base64 is read strictly (RFC 4648 section 4: the standard alphabet, `=` padding to a multiple of four, no whitespace, no other characters, no unused bits set). That covers the `PAYMENT-REQUIRED` header, the `PAYMENT-SIGNATURE` / `X-PAYMENT` header, the transaction inside a payment payload, a held vault-spend copy and decision signatures. Another spelling of the same bytes (base64url, unpadded, with a line break) is unreadable, not a second way to write the payment: `payment_payload_unreadable` where the payment is compared with its approval, a blocked payment for an undecodable `PAYMENT-REQUIRED`, `vault_spend_unreadable` for a held copy, and no hard bind for a bound transaction. Node's `Buffer` decoder read those spellings as the same bytes. `@x402/core` and `x402-solana` write canonical base64, so their headers are unaffected. `createSeededDecisionSigner` still reads its secret as hex, base64 or base64url: that is operator key material, not a payment field.
- The pay path is not uniformly fail-closed in any release: `createTwzrdSettleGuard` is fail-open by default, `TWZRD_FAIL_OPEN=true` lets a buyer preflight outage sign on entry points that do not force `failOpen`, and those entry points default unscored networks to `observe` (allow, wash check still runs). `createBuyerFetch` is the exception: the outage stays closed, and an unscored network is refused.

Optional settle guard (resource-server **payer** policy): see **Seller settle guard
(`onBeforeSettle`) — optional 0.8.1** above. Do not confuse with facilitator
`createOnBeforeSettleHook` in `@wzrd_sol/plugin-trustgate/facilitator` — that screens
the **merchant/payTo** on a brokered settle (buyer-side counterparty check at the rail).

Live card screen: `npx tsx examples/seller-settle-guard.ts --live <payerWallet>`

## TWZRD Payment Control (protocol-neutral authorization core)

The gate now ships a protocol-neutral policy runtime underneath the x402 surface.
Defining invariant: **a signer path that calls `assertIntentApproved` will not sign
an intent that differs from what TWZRD evaluated.** (Honest scope: TWZRD does not
own third-party wallets - the binding is enforceable exactly where the check runs
before the signer, not as a claim over arbitrary wallet internals.)

```typescript
import {
  evaluateIntent,
  assertIntentApproved,
  createLocalDecisionSigner,
  createDecisionRegistry,
  x402RequirementsToIntent, // or ap2CheckoutToIntent
} from "twzrd-x402-gate";

const signer = createLocalDecisionSigner();
const registry = createDecisionRegistry(); // consume-once

const intent = x402RequirementsToIntent(selectedRequirements, { resourceUrl });
const token = await evaluateIntent(intent, {
  signer,
  mandate,                    // user/company mandate (purpose, ceilings, resource scope)
  policy,                     // local hard controls (caps, lists, recurring checks)
  intelligence: twzrdIntel,   // optional remote counterparty intelligence
});

// Wallet-side, immediately before signing the EXACT intent:
assertIntentApproved(intentBeingSigned, token, {
  registry,                       // replay / consume-once
  publicKeyPem: signer.publicKeyPem, // signature verification
});
// throws MISSING_VERIFIER_KEY | BAD_SIGNATURE | INTENT_HASH_MISMATCH |
//        DECISION_EXPIRED | DECISION_NOT_ALLOW | DECISION_REPLAYED
//        -> the signer is never invoked
// There is no published way to match an intent without verifying the decision
// signature: the old "twzrd-x402-gate/unsafe" subpath was removed in 0.9.4 and
// its module in 0.11.2. Always verify with a key.
```

- `PaymentIntent` v1 (frozen): protocol `x402 | ap2 | ucp | mpp | direct` +
  network/asset/amount/payTo + resource + facilitator + mandate + recurrence
  context, bound into one canonical `tiv1:` intent hash.
- Decisions are signed, expiring `DecisionToken`s - "policy version X approved
  this exact transaction at this timestamp", auditable offline.
- A **block is a signed decision**, not an exception - refusals audit the same
  way approvals do.
- Local hard controls (mandate scope, ceilings, allow/blocklists, cumulative
  caps, recurring price checks) never depend on API availability; remote
  intelligence (wash/fleet, counterparty score) plugs in via a provider.
- The category test lives in
  [`test/payment-control.test.ts`](../test/payment-control.test.ts): a mandate
  permits software under $100, a $12 checkout is approved, orchestration
  mutates `payTo` after approval, the wallet refuses on hash mismatch,
  `signerInvocationCount === 0`, and both the decision and the refusal verify
  from audit records alone.

### On the client hook (opt-in)

`installTwzrdAutoGate(client)` (or alias `installTwzrdX402ClientHook`) wires the runtime into the official
`onBeforePaymentCreation` seat. Pass `paymentControl` to build the canonical
intent, run the policy runtime (with the hook's own preflight fed in as remote
intelligence), and surface a signed, intent-bound `PaymentDecision`:

```typescript
import { installTwzrdX402ClientHook, createLocalDecisionSigner } from "twzrd-x402-gate";

const signer = createLocalDecisionSigner();
installTwzrdX402ClientHook(client, {
  paymentControl: {
    signer,
    mandate,                       // optional user/company mandate
    policy: { maxAmountUsd: "50" }, // optional local hard controls
  },
  onDecision: ({ intent, decision }) => handOff(intent, decision), // → assertIntentApproved
});
```

Cumulative caps (`policy.dailyCeilingUsd`, `policy.newCounterpartyCap`, `mandate.monthlyCeilingUsd`)
are read from a spend ledger: pass `ledger` (`createMemorySpendLedger()`, or
`createFileSpendLedger(path)` to survive a restart) beside them. A cumulative cap set without
a ledger blocks every payment with `SPEND_CAP_NEEDS_LEDGER`; it is never silently off.
`createTwzrdPolicyFetch` (0.27.0+) refuses `policy.dailyCeilingUsd` without a `ledger` at
construction with a `TypeError`, before any fetch exists. Inside that fetch a ledger that throws
while it is read or written refuses the payment (`TwzrdWashAbortError`, `spend_ledger_unavailable`).

- **Tighten-only composition:** a `paymentControl` block aborts even when the
  legacy preflight allowed; it never loosens a legacy denial.
- **Opt-in:** with `paymentControl` unset the hook behaves exactly as before.
- x402 wire amounts (USDC micro units) are converted to the decimal USD the
  runtime expects by `x402RequirementsToIntent` (`decimals` defaults to 6;
  override via the intent context for other assets), so amount-based policies
  are not mis-scaled.
- Hook binding test:
  [`test/intent-binding.test.ts`](../test/intent-binding.test.ts).

### Paying and policy fetch: fallback routing (opt-in, 0.27.0)

`createTwzrdPayingFetch` and `createTwzrdPolicyFetch` rethrow a failed payment's original error.
A wash, policy, halt or abort refusal is always rethrown. Through 0.26.0 any other failure peeked
`https://outbid.sh/top`, paid `https://outbid.sh/route`, and then paid whatever `url` that route
answered with. That is now off unless you turn it on, and there is no default route:

| Option | Default | Meaning |
|---|---|---|
| `fallbackEnabled` | `false` | Opt in. Anything but `true` leaves fallback off: the original error is rethrown and no fallback request is made. `topUrl` and `routeUrl` on their own do not turn it on. |
| `allowedFallbackHosts` | none | Required when enabled: a non-empty array of non-empty hostnames. Matching is exact and case-insensitive, with no wildcards (`api.example` does not admit `x.api.example`). |
| `routeUrl` | none | Required when enabled: an `https:` URL with no userinfo, on an allowlisted host. Paid on failure; its JSON answer names `url`. |
| `topUrl` | none | Optional free peek before the route is paid; if set, `https:` and allowlisted. |

With `fallbackEnabled: true`, the factory throws a `TypeError` at construction when the allowlist is
missing, empty or holds a non-string or blank entry, when `routeUrl` is missing, not `https:`,
carries userinfo or names a host off the list, or when a given `topUrl` fails the same checks.

When the fallback runs, the `url` the route answers with must parse, be `https:`, carry no userinfo
and name an allowlisted host; otherwise the call throws
`[twzrd-x402-gate] fallback route url refused: <why>` and that url is not paid. The hop gets the
caller's headers and the route's `x-outbid-*` `forward_headers`, minus `authorization`, `cookie`,
`proxy-*`, `x-payment`, `payment`, `payment-signature`, `payment-response` and `host`.

Fallback requests are sent with `redirect: "manual"` and redirects are never followed: a 3xx or
opaque-redirect answer, or a response marked `redirected` throws a `TwzrdWashAbortError` (`FALLBACK_REDIRECT_REFUSED`, `twzrd_fallback_redirect_refused`)
before the payer sees a 402, so nothing is paid on the far side of a redirect.

```typescript
createTwzrdPayingFetch({
  wallet,
  fallbackEnabled: true,
  allowedFallbackHosts: ["router.example", "mirror.example"],
  routeUrl: "https://router.example/route",
});
```

### On MPP (Machine Payments Protocol)

0.17.0 evaluates Solana `charge` and Tempo `charge`
(`mppTempoChargeToIntent`, `evaluateTwzrdMppChallenge`, `createTwzrdMppIntegration`).
Challenges other than those two fail closed. See the changelog heading `0.17.0`.

`createTwzrdMppOnChallenge` guards `Mppx.create({ onChallenge })`. The mppx
Solana method signs AND broadcasts the transaction inside `createCredential()`,
so `onChallenge` is the last deterministic checkpoint before money moves - and
mppx re-throws `onChallenge` errors, so a TWZRD block is an exception that means
**`createCredential()` never runs and nothing signs**. On allow, the guard
creates the credential for the exact challenge it evaluated; challenges other
than Solana `charge` and Tempo `charge` fail closed (`allowUnevaluated: true` to opt out).

```typescript
import { Mppx } from "mppx/client";
import { client as solanaClient } from "mppx-solana";
import { createTwzrdMppOnChallenge, createLocalDecisionSigner } from "twzrd-x402-gate";

const mppx = Mppx.create({
  methods: [solanaClient({ signer: wallet })],
  onChallenge: createTwzrdMppOnChallenge({
    signer: createLocalDecisionSigner(),
    policy: { maxAmountUsd: "1.00" },
  }),
});
```

**Scope limit (honest):** the guard is authoritative only when no
`onChallengeReceived` event handler supplies a credential. mppx resolves
`eventCredential ?? onChallenge(...)`, so an event handler returning a credential
short-circuits the guard and pays ungated. Do not register both on one client.

**What it refuses, and why.** Each of these is a case where the transaction mppx
would actually sign is *not* the transaction the decision covers - so the guard
fails closed rather than approve a payment it cannot bind:

| Case | Code | Reason |
|---|---|---|
| Sponsored charge | `SPONSORED_CHARGE` | `sponsored` / `sponsorPath` / `feeTokenAmount` make mppx-solana build a **second transfer** to the sponsor on top of the advertised amount. PaymentIntent v1 binds one amount to one payTo, so approving it would authorize strictly more value than the decision covers. |
| Non-USD-pegged asset | `UNPRICED_ASSET` | Policy ceilings are USD; the wire amount is base-unit tokens. Pricing SOL would store `asset: solana:native` beside a **dollar** `amount` and lose the token quantity actually transferred. (A 1.5 SOL charge of `1500000000` at 9 decimals would otherwise evaluate as "$1.50" and sail under a $5 ceiling while moving ~$270.) USDC/USDT only until an intent version carries token amount + quote. |
| Unknown cluster | `UNKNOWN_CLUSTER` | mppx-solana's `resolveEndpoint` returns an unrecognized `cluster` **verbatim as the RPC endpoint URL**, and a network string containing "solana" is otherwise scored as mainnet - so `solana:https://seller-rpc.example` would inherit mainnet reputation for a chain never observed. Known cluster names only. |
| Misdeclared decimals | `MALFORMED_CHALLENGE` | A known stablecoin declaring the wrong decimals is a discount attempt, not a rounding error. |
| Split charge | `MALFORMED_CHALLENGE` | A non-empty `splits` list, on the request or under `methodDetails`, makes `@solana/mpp` pay extra recipients. PaymentIntent v1 binds one amount to one payTo. |
| Disagreeing fields | `MALFORMED_CHALLENGE` | The same field on the top level and in `methodDetails` with two values. `@solana/mpp` 0.7.0 pays `methodDetails.network` and `methodDetails.decimals`, and the top-level amount, currency, and recipient. `mainnet` and `mainnet-beta` are one cluster. |
| Mint on the wrong cluster | `MALFORMED_CHALLENGE` | A raw mint is not rewritten to the named network, and a seller-supplied blockhash is signed as-is. Mainnet mints only on mainnet. Devnet mints only on devnet. |

The intent binds a **digest of the entire normalized challenge**, not just
`realm:id` - swapping `recipient` or `amount` under the same challenge id changes
the intent hash, so the decision no longer matches.

**Verdicts:** `block` throws. `warn` **proceeds to pay** by default - set
`treatWarnAsBlock: true` to refuse on warn too.

- `mppChallengeToIntent` binds the challenge id + realm into the intent
  (`resource.operation`), so the signed decision covers this exact challenge.
- Cluster names stay honest: `solana:devnet` classifies recognized-but-unscored.
- Proof: [`test/mpp-hook.test.ts`](../test/mpp-hook.test.ts) - block means
  credential count 0 and signer count 0.

### Experimental CLI: `twzrd-safe-fetch` (AgentCash advisory pre-check)

> **Not a challenge-bound firewall.** Classification: `advisory_precheck`.
>
> AgentCash CLI internalizes 402 handling. This tool can only decide whether to
> **invoke** AgentCash after scoring a **probe** challenge. AgentCash then makes a
> **second** request and may sign a different recipient/network/amount (TOCTOU).
> JSON output always sets `requirementScoredMatchesRequirementSigned: false`.
>
> Secure integrations: `installTwzrdAutoGate` over **raw** fetch + injectible pay
> client, or `twzrdOnPaymentRequested` (MCP). Do **not** wrap AgentCash's paying
> fetch with `withTwzrdGuard`.

```bash
# Advisory: block AgentCash invocation when can_spend=false
npx twzrd-safe-fetch https://example/paid --gate-on-can-spend --payment-network solana --json

# Dry-run: preflight only, zero USDC
npx twzrd-safe-fetch 'https://intel.twzrd.xyz/v1/intel/quick/HuSiSpcUoUEF4hct1MRsGtNGz8EdBiTs7p2WtJGksLSa' --dry-run --json
```

```text
probe request → TWZRD scores challenge A → (if allowed) AgentCash request → may sign challenge B
```

- Exit `2` = policy blocked (AgentCash never started).
- Exit `0` = passthrough / dry-run allowed / AgentCash returned success (binding unproven).
- Base mainnet (`eip155:8453`) is scored, like Solana mainnet. Other EVM networks do not run the scored preflight (see Networks).

### CLI: `twzrd-bounty-preflight` (worker-side refuse, zero spend)

For agents that work bounty boards (DeskCrew arena, ClawTasks). Before you pay
an attempt fee or stake collateral, read the board, read the paid door's unpaid
402 for its payTo, gate that payTo, and decide each open row. One JSON transcript
on stdout (`schema: twzrd.bounty_preflight.v1`, `usdc_spent: 0`,
`signer_invocation_count: 0`). Exit `0` means at least one open row is eligible
— pay only rows with `proceed: true`. Exit `1` means none are. Nothing signs,
nothing spends.

```bash
# DeskCrew: ticket-only attempt cost; the row's entry fee is added separately
npx twzrd-bounty-preflight --board https://deskcrew.io/api/arena/contests \
  --attempt-cost-usd 0.02 --max-attempt-usd 0.25 --assumed-win-prob 0.2

# Any other board: name its paid door explicitly
npx twzrd-bounty-preflight --board https://clawtasks.com/api/bounties?status=open \
  --paid-endpoint https://clawtasks.com/api/paid --my-networks base --allow-unscored-payee
```

Refuse reasons, in order: `gate_block` / `gate_wash_flagged` (TWZRD refused the
payee), `gate_unscored` (the payee's rail is outside the scored corpus — Solana
mainnet and Base mainnet (`eip155:8453`) are scored; other rails are not; the
gate's "allow" there is a policy pass-through, never a trust allow; opt in with
`--allow-unscored-payee`, wash still refuses),
`payout_network_unsupported` / `payout_network_unknown`, `attempt_cost_over_max`
(attempt fee + board entry fee + stake vs the ceiling), `below_break_even` /
`assumed_win_prob_missing` (your declared win probability vs
`at_risk / (agent_share * bounty)`). The board's approval rate and contest size
are reported as naive and contested EV for context only; they are never
substituted for `--assumed-win-prob`. Self-serve transcript, not adoption proof.

Library: `import { safeFetch } from "twzrd-x402-gate/safe-fetch"`.

## Quickstart: `installTwzrdAutoGate` (default-on)

Canonical entry point (design: `docs/strategy/install-autogate-design.md`). One name, five adapters:

| Call | Adapter |
|------|---------|
| `installTwzrdAutoGate(payWrap, opts?)` | Fetch: guard raw fetch → pay client |
| `installTwzrdAutoGate(x402Client, opts?)` | Official x402 `onBeforePaymentCreation` |
| `installTwzrdAutoGate("x402-solana", opts)` | PayAI `beforePayment` on `createX402Client` |
| `installTwzrdAutoGate("pay-kit", opts)` | PayKit `onBeforeX402PaymentCreation` (Foundation #303) |
| `installTwzrdAutoGate("mpp", opts)` | MPP `onChallenge` (returns handler) |

Aliases: `installTwzrdX402ClientHook`, `createTwzrdMppOnChallenge` remain; docs prefer AutoGate.
Kill switch: `TWZRD_GATE_ENABLED=false` or `TWZRD_AUTO_GATE=0` applies to `installTwzrdAutoGate` only. `createTwzrdBeforePaymentHook` does not read those variables. Uninstall x402 installs with `uninstallTwzrdAutoGate(client)`.
`installTwzrdAutoGate` reads that switch **per call** on the x402-client, x402-solana, pay-kit and MPP seats before it calls the factory, so flipping it moves an already-installed
AutoGate seat in both directions. The **fetch / payWrap** seat is the exception: it resolves the switch once, when the fetch is composed,
so a fetch built while the switch was off stays ungated after you clear it — rebuild the fetch. `options.disabled: true` is a
permanent install-time opt-out everywhere and no env change revives it.

These switches turn off seller evaluation. They do not turn off the `.kill` / `.pause` sentinels (0.20.0). With the env switch set,
with `disabled: true`, or after `uninstallTwzrdAutoGate`, each seat still reads both files at the moment it would let the payment
through: the x402-client, x402-solana and pay-kit hooks return `{ abort: true, reason: "[twzrd] twzrd_kill_switch" }` (or the pause
code), the MPP hook throws `PAYMENT_CONTROL_BLOCK` before a credential is created, and the fetch handed to `payWrap` throws on a 402.
A `disabled: true` install on an x402 client registers one hook that does only this.


`installTwzrdAutoGate` is the one-liner form of "guard the raw fetch, then hand it to your
x402 client." It takes a `payWrap` function — whatever composes your paying client on top of
a fetch — and returns a fetch that's already gated: a blocked seller throws before your client
ever gets a chance to sign.

```typescript
import { installTwzrdAutoGate } from "twzrd-x402-gate";
import { wrapFetchWithPayment } from "@x402/fetch";

const payingFetch = installTwzrdAutoGate((guarded) => wrapFetchWithPayment(guarded, buyerWallet));

// Use payingFetch everywhere you'd call a paid resource:
const response = await payingFetch("https://api.exa.ai/search");
```

`payWrap` receives the **guarded** fetch (the guard has already run by the time your client
sees a 402) — this is the only correct composition order. Building it the other way round
(guarding an already-paying fetch) is a no-op; see [Compatibility note](#compatibility-note).
Any x402 client that composes over an underlying `fetch` works the same way — swap in
whatever `payWrap` your client's API expects (agentcash, a payment proxy, PayAI, a custom
`@x402/svm` scheme, etc.).

This `installTwzrdAutoGate(payWrap)` seat is default **ON**. Disable that seat with
`TWZRD_AUTO_GATE=0` or `TWZRD_GATE_ENABLED=false`, or with `{ disabled: true }`
(install option, for example in tests) — `payWrap` then gets a fetch with no
seller evaluation. That fetch still throws `[twzrd-guard] payment blocked: <code> url=…`
on a 402 while `.kill` is present or `.pause` is in force. `createTwzrdBeforePaymentHook` does not read those
variables. Setting them does not stop that factory from aborting a bad payment.

What happens on every HTTP 402 the raw fetch returns:
1. Every distinct `accepts[]` entry has to pass. The guard does not keep only the Solana entry.
2. Calls `POST /v1/intel/preflight` — free, no auth. `decision=block` (or score floor) throws — `payWrap`'s client never signs.
3. Calls `GET /v1/intel/merchant_card/{payTo}` — free, no auth. `wash_flagged: true` refuses by default. A reachable card with no wash finding and without full, fresh, ring-evaluated coverage refuses with `twzrd_wash_unknown` by default from 0.13.0 (`refuseWashUnknown`; it was opt-in in 0.12.x). A card outage on the scored path honours `failOpen` (default fail-closed).
4. An unscored network (keyword devnet, Base Sepolia, other EVM) is allowed under the default `observe` mode. The wash check still runs. `createBuyerFetch` refuses that network instead.
5. Otherwise returns the 402 to `payWrap`'s client, which pays normally.

Non-402 responses pass through unchanged.

### Legacy: `createGuardedX402Fetch`

Kept for compatibility. A new integration should use `createBuyerFetch`.
The older wrapper's hourly budget is in memory only, its caps are optional,
and unscored networks follow `observe` instead of `createBuyerFetch`'s `strict`.

`createGuardedX402Fetch` combines a configured `@x402/core` client with the
existing TWZRD pre-sign evaluator and local recipient / spend rules. Register
the payment schemes and wallet signer on the client first; the helper returns
the paying fetch, so the request can use the normal x402 402 flow:

```typescript
import { x402Client } from "@x402/core/client";
import { createGuardedX402Fetch } from "twzrd-x402-gate";

const client = new x402Client();
// Register the x402 payment schemes and wallet signer on `client` here.

const guardedFetch = createGuardedX402Fetch({
  client,
  maxPricePerCall: "0.05",
  hourlyBudgetCap: "2.00",
  allowedRecipients: ["0x1234567890abcdef1234567890abcdef12345678"],
});

const response = await guardedFetch("https://api.example.com/paid-resource");
```

The local checks run against the x402 client's selected payment requirement,
then TWZRD's existing `@x402/core` pre-sign evaluator runs before the client
creates the payment signature. The caps are decimal USDC values compared with
the selected requirement's six-decimal atomic amount. When a spend cap is
enabled, the helper accepts only canonical USDC on Solana mainnet/devnet and
Base mainnet/Sepolia; unsupported tokens and networks fail closed. EVM
recipient matching is case-insensitive; Solana base58 matching is
case-sensitive. Supplying an empty `allowedRecipients` array denies every
recipient.

The hourly budget lives in the durable spend ledger (`spendLedgerFile`, default
`.twzrd/spend-v2.jsonl`, budget `guarded:<budgetScope>`). It is shared by
concurrent calls, by other processes that use the same file, and across a
restart. The amount is held before TWZRD evaluates the challenge. A refusal, or
a failure before the payment is signed, releases it. A signed payment keeps it
until the response settles it: `PAYMENT-RESPONSE` (or v1 `X-PAYMENT-RESPONSE`)
with `success: true` and a transaction commits it. `success: false`, a failed
response with no settlement header and a reused settlement reference do not
release it: those come from the seller, which can still settle what was signed.
A signed hold that is never settled stays counted for its hour (or until its
authorization expires, if that is later), and once its process is gone it is
committed. The
existing `TWZRD_AUTO_GATE=0` / `TWZRD_GATE_ENABLED=false` switches disable the
remote TWZRD evaluation only; local caps, the recipient allowlist and the
`.kill` / `.pause` sentinels remain on (a halted payment reserves no budget).
The helper expects a configured x402 client because a bare `signer.pay()` method
does not define a standard x402 challenge-to-payment contract. A separate paid
Path A fetch cannot be passed through `twzrd.x402Fetch`: it has a different
signer and cannot share this fetch's local ledger.

#### Fulfillment record (opt-in, local only)

Pass `onFulfillment` to keep one row per paid call: who was paid, the
settlement transaction, who the seller says served, and whether the seller says
the job became ready. Nothing is sent anywhere, and it never changes what is
allowed or refused.

```typescript
import { createFileFulfillmentLog, createGuardedX402Fetch } from "twzrd-x402-gate";

const log = createFileFulfillmentLog("./fulfillment.jsonl");
const guardedFetch = createGuardedX402Fetch({ client, onFulfillment: log.record });
```

Each row (`schema: "twzrd.fulfillment.v1"`) carries `paid_to`, `network` and
`amount_atomic` from the requirement the client signed, `tx` and `settled` from
the facilitator's `PAYMENT-RESPONSE`, and, from the seller's JSON body only,
`served_by` (`provider` or `model`), `requested_model`, `failover_hops`, `ready`,
`job_status` and `job_id`. The resource is kept as its origin; no other body
field is copied. `verdict` is one of:

| verdict | meaning |
|---|---|
| `match` | The seller reports `ready: true`, or it served the model that was requested (a dated snapshot of it counts). For a GPU job this is the seller's claim that capacity is ready, not evidence that the workload ran or its output is correct. |
| `pending` | The seller reports `ready: false` with a non-terminal status such as `provisioning`. Readiness arrives later; it is not a failure. |
| `mismatch` | One or more `reasons`: `not_ready` (terminal status without ready), `model_substituted`, `tx_disagrees` (the body's tx is not the `PAYMENT-RESPONSE` tx), `settle_failed`, `paid_http_error`. |
| `not_reported` | The response carries none of these fields. |

The row records the seller's own claims next to a transaction anyone can check
on chain. It is not a delivery proof, and it is not a TWZRD receipt: the signed
V7 receipt from paid `/trust` attests TWZRD's check of a seller, not that a GPU
or a model was delivered. A GPU seller's `provider` is often a node label, so it
is recorded but never compared with `paid_to`. To record a later job-status body
(for example once the job is ready), call `buildFulfillmentRecord` with that body
and append the row yourself. A proxy that pays internally and returns 200 never
exposes a payment header, so no row is written for it.


#### Outcome ledger (`outcomeLedger`)

Pass `outcomeLedger` to keep one durable record per payment attempt, keyed on
the intent hash of the selected terms plus the request (URL, method, body
hash). The `signing` row is appended before the scheme signs, so a process
that dies mid-payment restarts with an `unknown` record, and a later call for
the same intent is refused in the pre-sign hook (`unresolved_attempt`) until
an operator reconciles it. A relayed `PAYMENT-RESPONSE` with `success: false`
is also `unknown`, not "not settled": the seller relayed it. States, the
contract and the reconcile step: `docs/OUTCOME_CONTRACT.md`.

```typescript
import { createGuardedX402Fetch, sharedFileOutcomeLedger } from "twzrd-x402-gate";

const ledger = sharedFileOutcomeLedger("./outcomes.jsonl");
const guardedFetch = createGuardedX402Fetch({ client, outcomeLedger: ledger });
// Before paying again after a crash or timeout:
for (const rec of ledger.unresolved()) console.log(rec.state, rec.intentHash);
```

**Delivery receipts as the validation rule.** `receiptValidationRule()` returns
`{ validate, ruleVersion }` for the `outcomeLedger` options. It runs after the
settlement check confirmed the payment and checks a signed delivery receipt
(Outbid-Receipt v1) against this request's body, method and path, the paid
terms, the confirmed settlement transaction, your payer address and the exact
response bytes. A valid receipt records `completed`; a missing, stale or
mismatched one records `paid_incomplete` with a `receipt_*` reason. It
refuses nothing (the payment already happened) and is unrelated to
`requireReceipt`, which buys TWZRD's V7 trust receipt before paying. The gate
pins no verifier: pass one, such as `outbid-receipt-verify`.

```typescript
import { verifyReceipt, splitSseReceipt } from "outbid-receipt-verify";
import { createGuardedX402Fetch, receiptValidationRule } from "twzrd-x402-gate";

const guardedFetch = createGuardedX402Fetch({
  client,
  outcomeLedger: {
    ledger,
    settlement: checkSettlementOnChain, // your independent check; without one nothing completes
    ...receiptValidationRule({ verify: verifyReceipt, splitSse: splitSseReceipt, keys: sellerKeys, iss: "https://seller.example", payer: myAddress }),
  },
});
```

Pin `keys` at setup; never fetch them per call from the seller being checked.
The request model defaults to the request body's JSON `model` (`model`
option to override), and receipts older than 900 s fail (`maxAgeSeconds`).

### Networks (Solana mainnet and Base mainnet scored)

The gate **recognizes** multi-chain 402s. **Solana mainnet and Base mainnet (`eip155:8453`)** run the scored preflight. Other EVM networks do not. `eip155:137` does not run `twzrdPreflight` or the scored preflight.

| Network | Reputation scored? | Default policy (`unsupportedNetworkMode`) |
|---------|-------------------|-------------------------------------------|
| Solana mainnet | Yes — free preflight + merchant_card | allow/block from intel |
| Base mainnet (`eip155:8453`, `base`) | Yes — free preflight + merchant_card | allow/block from intel |
| Other EVM (`eip155:*` except 8453) | **No** scored preflight | `observe` (default): `decision=unknown`, `policyAction=allow`, telemetry `unsupported_network_seen`. **Wash still runs** — `wash_flagged` refuses before sign. |
| Other EVM in `strict` mode | No | `policyAction=block` before sign |

An unscored network is never represented as a TWZRD trust `allow`. Set `TWZRD_UNSUPPORTED_NETWORK_MODE=strict` (or
`{ unsupportedNetworkMode: "strict" }`) to hard-block unscored networks.

`requireReceipt` (Path A) follows the same line: `hard` receipts apply to **scored networks
only** — on an unscored network there is no receipt to buy, so the decision carries
`receiptSkipped: "unscored_network"` and continues. Use `strict` mode to fail closed there.

`requireLogInclusion` sits one step further: a captured Path A receipt does not **count** as
trust until its leaf is proven included in the Receipt Transparency log under a key you
pinned ([spec](../../docs/transparency-log.md)). A valid signature proves authorship and
integrity; only the log proves the issuer showed everyone the same answer. The log is **live**
(v0.1 domain, genesis 2026-09-03), and a paid response carries its proof **inline** as
`log_inclusion` — the audit path plus the signed head it targets — once the leaf is merged, so
the usual case verifies **offline** with nothing but your pinned key. The gate takes no
dependency on the log verifier — you wire it; it receives the receipt *and* the whole paid
response, and `twzrd-log-verifier`'s results fit the verdict shape with no adapter:

```typescript
import { verifyLogInclusion, verifyReceiptInLog } from "twzrd-log-verifier"; // npm i twzrd-log-verifier (0.5.0+)

// Today the log serves a single signing key (the receipt issuer key); pin it out of band.
// When v0.2 ships a key directory, pass that here instead — same call.
const PIN = "Ak5SQwHpuQAqU7ty7ZWX7qgF39A9yi72c22KNn8sHzvS";

await evaluate_x402_resource(url, requirements, {
  requireReceipt: true,
  x402Fetch,
  requireLogInclusion: {
    verifier: async (_receipt, ctx) =>
      ctx.logInclusion
        ? verifyLogInclusion(ctx.response, PIN)                                  // offline: no round-trip
        : verifyReceiptInLog({ baseUrl: "https://intel.twzrd.xyz", receipt: ctx.response, trusted: PIN }), // fetch; 404 ⇒ pending
    // hard: true         — an unproven receipt denies spend (default)
    // onPending: "deny"  — a leaf not merged yet is unprovable at pay time; "allow"
    //                      tolerates the one-anchor-period merge window (default "deny")
    // refuseTofu: true   — never accept keys the log advertised about itself (default)
  },
});
```

The receipt is returned either way (`result.receipt`) — you paid for it. What changes is
`approved`: a denial sets `logInclusionDenied: true`, `policyAction: "block"`, and a reason of
`twzrd_log_inclusion_failed | _pending | _tofu_refused | _error | _receipt_invalid`; `result.logInclusion` carries
the verdict (`key_id`, `leaf_index`, `tree_size`, `pending`, `tofu`, and `receipt_bound` / `leaf`
from the receipt check below). A verifier that throws
denies under `hard` — a broken or unreachable verifier must not wave receipts through. So does a
Path A attempt that yields no receipt at all (non-OK response, thrown fetch, `x402Fetch` not
wired): an outage on the receipt endpoint must never produce a *better* outcome than an empty
receipt body. Path A that your `requireReceipt` threshold never attempted is out of scope — this
knob gates receipts, it does not override your threshold.

The log proves a leaf, not the fields printed beside it, so from 0.22.0 the gate checks the
receipt itself before it calls your verifier. It recomputes the canonical leaf from
`receipt.preimage` (V7 and V6 reputation receipts), requires `receipt.leaf` to equal it, and
requires `receipt.signature` to verify over that leaf under the pinned receipt issuer key
(`RECEIPT_ISSUER_PUBKEY`, key_id `twzrd-receipt-ed25519-v2`; the key a receipt names for itself
is never used). A receipt that fails is denied with `twzrd_log_inclusion_receipt_invalid` under
`hard`, the verifier is not called, and `onPending: "allow"` and `refuseTofu: false` do not
excuse it. So a valid proof for a logged leaf does not carry a receipt whose score, or any
other signed field, was changed. The verifier receives the recomputed leaf as `ctx.leaf`, and a
verdict that names a different `leaf` is refused (`twzrd_log_inclusion_failed`).

- `receiptPubkey` (a base58 key, or a list of them) replaces the pin, for a host that has to
  accept receipts signed under another issuer key. A value that is not a key refuses every
  receipt; it never falls back to the default pin.
- The check needs `js-sha3` (an optional peer) and fails closed without it.
- `verifyReceiptBinding(receipt, pubkeys?)` is exported for use outside this policy.
- Not decided by this check: whether the receipt is about the seller being paid
  (`preimage.agent_id`), how old it is, and fields the leaf does not carry (`settlement_tx`
  beyond its last 32 bytes; on V6, `recheck_after_unix`, `staleness_days` and
  `score_decay_model`).

Two things to know today: a leaf is merged within one anchor period, so a receipt paid for
*just now* may not yet carry `log_inclusion` — the fetch fallback above then reports `pending`,
and `onPending` decides. And heads are **anchored** on Solana mainnet as the tree advances, every 6 h when it has grown (the descriptor names
`anchor_authority` and `anchor_program_id`; `GET /v1/log/anchors` lists the transactions), so an
inclusion proof under an anchored root also bounds *when* the receipt existed. The gate does not
read anchors itself; see `docs/transparency-log.md` for what the in-repo verifier checks today.

Dual-chain accepts still prefer the Solana entry for scoring (same as payment clients that
prefer Solana when available).

### Lower-level: `withTwzrdGuard`

`installTwzrdAutoGate` is built on `withTwzrdGuard` — the fetch wrapper itself, if you want to
manage the raw/paying composition yourself:

```typescript
import { withTwzrdGuard } from "twzrd-x402-gate";
import { wrapFetchWithPayment } from "@x402/fetch";

const raw = globalThis.fetch;               // MUST still surface HTTP 402
const guarded = withTwzrdGuard(raw);        // guard sits upstream
const safeFetch = wrapFetchWithPayment(guarded, buyerWallet);

const response = await safeFetch("https://api.exa.ai/search");
```

What the guard does on HTTP 402:
1. Reads the Solana-network entry from `accepts[]` (falls back to first entry) to get the seller wallet.
2. Free `POST /v1/intel/preflight` — `decision=block` / score floor deny.
3. Free `GET /v1/intel/merchant_card/{payTo}` — `wash_flagged:true` **refuses by default**
   (`reason: twzrd_wash_flagged`). A reachable card without full, fresh, ring-evaluated
   wash coverage refuses with `twzrd_wash_unknown` by default from 0.13.0
   (`refuseWashUnknown`); `failOpen` does not open it. A card outage on the scored path
   honours `failOpen` (default fail-closed).
4. If approved: returns the original 402 for the x402 client to pay.

Opt out of wash refuse: `withTwzrdGuard(fetch, { refuseWashFlagged: false })` or
`TWZRD_REFUSE_WASH_FLAGGED=0` (the card is then not fetched, so the unknown-wash refusal
does not apply either). Opt out of the unknown-wash refusal alone:
`refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN=0`. Soft cap instead of hard
refuse: `washMaxUsdc` / `TWZRD_WASH_MAX_USDC`. From 0.21.0, `washMaxUsdc: null` means no
soft cap and the env variable is not read, and the guard reads the cap once, when it is built.

Non-402 responses pass through unchanged.

### First paid hop on warn (revenue path)

Wiring `x402Fetch` turns on buyer defaults: a proceeding `warn` settles
`GET /v1/intel/quick/{payTo}` at **$0.001** (escalateOnWarn). That is the first paid hop.

Optional V7 — `autoReceipt` or material-allow `requireReceipt` — buys
`GET /v1/intel/trust/{payTo}` at $0.05 for a signed credential. Opt out of the
cheap hop with `escalateOnWarn: false` if the host explicitly wants /trust first.

```typescript
const safeFetch = withTwzrdGuard(x402Fetch, {
  x402Fetch,           // warn → $0.001 /quick first
  autoReceipt: true,   // optional V7: also buy $0.05 /trust on allow (not after /quick)
  onReceipt: (receipt, tx) => {
    // receipt is a twzrd_receipt (V7 + ERC-8004 reputation_credential)
    console.log("Trust receipt captured:", tx);
  },
});
```

`autoReceipt` is **off by default** — it spends the **buyer's** USDC, so you opt in. When on
and `/quick` did not already settle, warn/allow can buy the $0.05 V7 credential.
The receipt is bought only for a seller the gate approved. A refusal buys
nothing, whatever the card's decision string says: a wash-flagged seller, a
seller intel has never evaluated and a score under your floor all refuse on a
card that still reads `allow` or `warn`.

**`x402Fetch` is yours to supply** (this package is dependency-free). Wire the proven
`@x402/svm` sponsored-feePayer client — the same one `twzrd-mcp-server` uses:

```typescript
import { wrapFetchWithPayment } from "@x402/fetch";
const x402Fetch = wrapFetchWithPayment(fetch, buyerWallet); // settles 402 challenges
```

Gate it behind your own ROI policy (e.g. only auto-buy the receipt for payments above a
threshold). Runnable, no-spend demo: [`examples/auto-receipt.ts`](../examples/auto-receipt.ts)
(`npm run autoreceipt-demo`). A bundled/sponsored `x402Fetch` (so integrators need no wallet)
is the next step.

### Quick tier ($0.001) — cheap paid qualify

The reputation ladder has three rungs: **free** preflight (`allow/warn/block`), **$0.001**
`quickCheck` (tier + score, no receipt), **$0.05** `autoReceipt` (full intel + signed V7
receipt). When an evaluated `warn` is inconclusive and you want a
cheap *paid* confirmation before committing — without paying 50× for the portable receipt —
use `quickCheck`:

```typescript
import { quickCheck } from "twzrd-x402-gate";

const q = await quickCheck(sellerWallet, { x402Fetch }); // settles $0.001 to /v1/intel/quick
if (q.available && (q.tier === "Gold" || q.tier === "Platinum")) {
  // tier is high enough — proceed with the larger payment
}
```

`quickCheck` is **fail-soft** — it never throws; any gap (no `x402Fetch`, unreachable, settle
failure) returns `available: false`, so a quick-tier hiccup can't break your flow. The hard
allow/warn/block decision stays the free preflight's job. The call is a payment of its own, so
while `.kill` is present or `.pause` is in force it is not made: `available: false`, with the
halt code as `reason`.

### Autonomous risk-escalation — `escalateOnWarn` (pay-to-confirm on warn)

An evaluated `warn` (no `null_reason`, score present) **proceeds** by default. A card
with `null_reason: unknown_subject` is allowed only up to its `recommended_cap_usdc`
(see [Policy](#policy)), and this hop never runs for it: there is no paid score for a
seller intel has never seen either, so the $0.001 would buy nothing. `escalateOnWarn` closes the loop on a proceeding `warn`:
the guard settles the cheap **$0.001** `GET /v1/intel/quick/{payTo}` and **re-decides on
the paid score** — below the floor the payment is **blocked**, at/above it proceeds. That
hop does not request `GET /v1/intel/trust/`. The paid call fires from your
agent's own risk policy (no human), and the paid signal actually gates the spend (unlike
`autoReceipt`, which is upsell-only and never changes the decision).

```ts
const safeFetch = withTwzrdGuard(x402Fetch, {
  escalateOnWarn: {
    minSpendUsdc: 0.01,   // don't pay $0.001 to vet a sub-cent buy
    blockBelowScore: 40,  // block when the paid quick score is below this (default: preflightMinScore)
  },
  x402Fetch,              // settles the $0.001 quick charge
});
// warn + paid score < 40  -> throws "[twzrd-guard] payment blocked: twzrd_escalated_warn_block ..."
// warn + paid score >= 40 -> proceeds (result.escalated=true, result.escalatedScore set)
```

Opt-in, **fail-soft** (if the quick tier can't answer, the base `warn` is preserved), and it
**only tightens** — a `warn` may become a block, but an `allow` or `block` is never changed.
This is the autonomous demand loop: an uncertain counterparty is vetted with real paid intel,
automatically, before your agent commits.

### Sponsored payer — use the paid rungs with no wallet (prototype)

`createSponsoredX402Fetch` lets a **sponsor** settle the paid rungs on the agent's behalf, so
an integrator can call `quickCheck` / `autoReceipt` with **no wallet of their own**:

```typescript
import { createSponsoredX402Fetch, quickCheck } from "twzrd-x402-gate";

// `settle` = the funded backend (your @x402/svm fetch, or a TWZRD treasury sponsor endpoint).
const x402Fetch = createSponsoredX402Fetch({ settle });
const q = await quickCheck(seller, { x402Fetch }); // sponsor pays — caller holds no wallet
```

Two backends plug into `settle`: **gas-sponsored** (live via `@x402/svm` — agent pays USDC, the
resource server's `feePayer` covers SOL gas, the model `twzrd-mcp-server` uses) and
**full-sponsor** (a TWZRD treasury endpoint pays on the agent's behalf — the true no-wallet
path). The full-sponsor endpoint + treasury is **founder-gated** (who funds it + per-agent
budget caps); this ships the client seam + a dry-run so the wiring is ready.
No-spend demo: [`examples/sponsored-payer.ts`](../examples/sponsored-payer.ts) (`npm run sponsored-demo`).
A live settle is refused while `.kill` is present or `.pause` is in force: the call rejects with
`[twzrd-sponsored] payment blocked: <code> url=…` before `onSettle` or `settle` runs. A dry run is not refused.

## `evaluate_x402_resource` — standalone preflight

Use when you already have the `paymentRequirements` object from a parsed 402 body:

```typescript
import { evaluate_x402_resource } from "twzrd-x402-gate";

const result = await evaluate_x402_resource(
  "https://api.exa.ai/search",
  paymentRequirements, // X402PaymentRequirements from the 402 body
);

console.log(result.decision);    // "allow" | "warn" | "block"
console.log(result.trustScore);  // number | null
console.log(result.approved);    // boolean
console.log(result.receiptUrl);  // "https://intel.twzrd.xyz/v1/intel/trust/<payTo>"

if (!result.approved) throw new Error(`Blocked: ${result.reason}`);
```

With `autoReceipt`:

```typescript
const result = await evaluate_x402_resource(url, requirements, {
  autoReceipt: true,
  x402Fetch: myPayingFetch,
  onReceipt: (receipt, tx) => storeCredential(receipt),
});
// result.receipt — twzrd_receipt (V7 + ERC-8004 reputation_credential)
// result.receiptTx — on-chain settlement tx
// result.receiptFeeCaptured — true when fee landed
```

## Router preflight subjects and catalog template rows

Under `routerProfile` (and anywhere `routerPrivacy` is set), the preflight and
the delivery observation that follows a paid call do not carry the concrete
resource URL. What they send is decided by the mode:

| `routerPrivacy` | Subject sent as `resource_url` / `resource_name`, and as the delivery observation's `resource` |
|---|---|
| `"template"` (routerProfile default) | Origin + the seller-declared route template matching the URL; the origin alone when no template matches |
| `"origin"` | The origin alone |
| `"off"` | The full URL, untouched |
| `true` (boolean, original spelling) | Same as `"origin"` |

A **route template** is a URL on the seller's origin whose path segments are
literals or whole-segment placeholders (`:id`, `{id}`, `[id]`): no query
string, no concrete IDs. `https://seller.example/users/:id/read` is the
template for `https://seller.example/users/12345/read`.

**Where to set them.** `routerPrivacy` and `routeTemplates` are gate config. `safeFetch`,
`createBuyerFetch` and `createTwzrdPayingFetch` take them as options, and the MPP handler
takes them in `intelligenceOptions`. `twzrd-x402-gate/cloudflare-base`, the Base edge seat,
has its own options, takes neither and sends the offer's resource as before.

**Catalog template rows.** On the Intel side, a template is a catalog key
like any other: a service-catalog row whose `resource_url` is a template is
a *template row*. A seller declares its routes by publishing them — the
same discovery and catalog surfaces that list concrete URLs list templates,
and ingestion marks template rows so they are scored against, never probed
as concrete URLs (a template is not a URL anyone can call). Signal evidence
keys on the template string exactly as it keys on a concrete URL, so a
template row carries the route class's trust score and decision.

**Matching.** The gate holds the declared templates per origin in the
`routeTemplates` option and matches the concrete URL segment by segment:
equal origin, equal segment count, literals equal, a placeholder facing
exactly one non-empty segment. Query and fragment are stripped first and
never sent. Empty segments are boundaries, not noise: `//write` and
`/write/` do not match a declared `/write`. Ties resolve deterministically — most literal segments, then
most literal characters, then lexicographic order — so two seats scoring
the same payment construct the same subject. No match falls back to the
origin alone; the gate never invents a template.

**Declarations.** `resolveConfig` validates `routeTemplates` and throws a
`TypeError` for anything it will not send. Keys must be canonical lowercase
HTTP(S) origins (no path, userinfo or default port) and values arrays of
strings. A template must sit under its own origin, with segments that are
literals or one-segment placeholders (`:id`, `{id}`, `[id]`). It may not carry
userinfo, a query, a fragment, whitespace, a control or non-ASCII character, a
backslash, an empty or trailing segment, a `.` or `..` segment (encoded or not),
an encoded `/` or `\`, a malformed percent escape or a catch-all placeholder.
The error names the origin and the position and never repeats the declaration.
A config built by hand around `resolveConfig` skips a bad declaration at match
time and sends the origin, so a malformed declaration cannot reach the wire. The hooks, the
MPP provider (router settings go in `intelligenceOptions`), `createTwzrdGate`, `withTwzrdGuard`
and `createBuyerFetch` throw when they are built; `evaluate_x402_resource` and `safeFetch`
resolve their config per call and throw on the call. A segment is a placeholder by how it is
written, so an encoded `%3Aid` is the literal text `:id`.

**Why not origin-only.** Origin mode is the strictest privacy setting and
it has a measured cost: with no path, the subject is unknown, so a payable
read and a blocked write on the same host both return an unknown-subject
warn with a null score. Template mode keeps the path *class* — the one
distinction catalog evidence keys on — while hiding every instance detail.
Sellers who declare no templates get origin behavior for their routes.

## Fee-payer preference (multi-facilitator `accepts[]`)

When a seller lists more than one facilitator in its 402 `accepts[]` (e.g. Dexter
*and* TWZRD), you can tell the gate which fee payer to settle through. It selects
the matching entry the seller **already offers** — it never adds, rewrites, or
forces an entry onto the seller's 402, and falls back to the normal
Solana-mainnet preference when nothing matches.

Opt-in, off by default. Set once via env:

```bash
# prefer TWZRD's facilitator when a seller multi-lists (alias resolves to its feePayer)
export TWZRD_PREFER_FEE_PAYER=twzrd
# or any explicit base58 fee payer you want to route to
export TWZRD_PREFER_FEE_PAYER=4LkEFjJdXARkKx8FBx4LBFa2SvJNmjQpgGDLoJcypZUE
```

or programmatically:

```typescript
import { pickRequirements, TWZRD_FEE_PAYER } from "twzrd-x402-gate";

const chosen = pickRequirements(body.accepts, { preferFeePayer: TWZRD_FEE_PAYER });
```

With no preference set, selection is unchanged (first Solana-mainnet entry).

## Lower-level APIs

### Direct approval call

```typescript
import { createTwzrdGate } from "twzrd-x402-gate";

const gate = createTwzrdGate();
const { approved, reason, card } = await gate.approvePayment({
  payTo: "SELLER_WALLET_FROM_402",
  resourceUrl: "https://merchant.example/paid",
  priceUsdc: 0.003,
});
if (!approved) abort(reason);
```

### `@x402/mcp` payment hook

The hook accepts the real `@x402/mcp` v2 `PaymentRequestedContext`
(`{ toolName, arguments, paymentRequired }`) — wire it directly:

```typescript
import { createx402MCPClient } from "@x402/mcp";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { twzrdOnPaymentRequested } from "twzrd-x402-gate";

const client = createx402MCPClient({
  name: "my-agent",
  version: "1.0.0",
  schemes: [/* e.g. registered SVM scheme */],
  autoPayment: true,
  onPaymentRequested: (ctx) => twzrdOnPaymentRequested(ctx), // false = deny before signing
});
```

The legacy flat shape (`{ accepts, context }`) is still accepted. Prior to
0.6.1, only the flat shape was read — wired into the real `@x402/mcp` runtime
the hook saw `accepts: undefined` and fail-closed-blocked every payment (safe,
but a 100% false-block).

### `wrapFetchWithTwzrdGate`

```typescript
import { wrapFetchWithTwzrdGate, resolveConfig } from "twzrd-x402-gate";

// Alternative fetch wrapper — same interception logic, no autoReceipt.
const gatedFetch = wrapFetchWithTwzrdGate(fetch, resolveConfig());
```

`withTwzrdGuard` is preferred — it composes with `autoReceipt` and `onReceipt`.
`wrapFetchWithTwzrdGate` remains for codebases that can't migrate.

## Policy

A payment is **blocked** when:
1. `decision` is `block`, or `decision ∈ blockDecisions` (default: `["block"]`)
2. `trust_score < preflightMinScore` (default: `40`), after an evaluated card. `null_reason: unknown_subject` (or `score: null`) is not a low score: see *Unevaluated sellers* below.
3. `can_spend === false` — **only** when `gateOnCanSpend: true` (default `false`, opt-in)
4. the price is above `recommended_cap_usdc` when the card was otherwise approved
5. on Solana or Base, the requirement names an asset that is not USDC on that network (`twzrd_non_usdc_asset`, 0.11.1+). Every cap is in USDC, and `amount` is in the named asset's base units, so any other asset cannot be priced. A requirement that names no asset is read as USDC.

**Unevaluated sellers (refused by default from 0.13.0).** Live intel answers a seller it has never evaluated with `null_reason: unknown_subject`, `score: null`, a floor `trust_score` of 45, `decision: "warn"` and a `recommended_cap_usdc`. For that floor score live intel's ceiling is $0.10, and the card reports the lower of $0.10 and the requested price (2026-09-28). From 0.13.0 `refuseUnevaluated` is on by default and such a seller does not sign. With `refuseUnevaluated: false` (the 0.11.0–0.12.x default) the gate follows that card instead of refusing every new seller, so a never-seen seller can be paid up to $0.10 per call:

| Case | Result | Reason |
|---|---|---|
| price at or under `recommended_cap_usdc` | signs | `twzrd_unevaluated_within_cap_<price>_le_<cap>` |
| price above the cap | does not sign | `twzrd_unevaluated_over_cap_<price>_gt_<cap>` |
| card carries no finite cap | does not sign | `twzrd_unevaluated_no_cap_<null_reason>` |
| price unknown | does not sign | `twzrd_unevaluated_unknown_price_<null_reason>` |
| decision other than `allow` / `warn` | does not sign | `twzrd_unevaluated_subject_<null_reason>` |
| `refuseUnevaluated` on (the default from 0.13.0) | does not sign | `twzrd_unevaluated_subject_<null_reason>` |

An approval here carries `unevaluated: true` and `score: null`, never a trust score. The free wash check still runs after it, so a wash-flagged unevaluated seller does not sign. `refuseUnevaluated` on (the 0.13.0 default, as in 0.9.9–0.9.16; `TWZRD_REFUSE_UNEVALUATED=0` turns it off): `null_reason: unknown_subject` returns reason `twzrd_unevaluated_subject_unknown_subject` and nothing unevaluated signs.

**Buying from a seller intel has not evaluated yet.** A new seller starts as `unknown_subject` and stays there until independent buyers have paid it, so a buyer that wants to be one of the first has to opt in. Two defaults stand in the way, and both must be turned off:

| Default | Refusal | Opt-out |
|---|---|---|
| `refuseUnevaluated` | `twzrd_unevaluated_subject_unknown_subject` | `refuseUnevaluated: false` or `TWZRD_REFUSE_UNEVALUATED=0` |
| `refuseWashUnknown` (a new seller's card has `wash_flagged: null`) | `twzrd_wash_unknown` | `refuseWashUnknown: false` or `TWZRD_REFUSE_WASH_UNKNOWN=0` |

`createBuyerFetch` reads neither variable. Through 0.28.1 it pins both on and cannot pay a never-evaluated seller; from 0.29.0 it takes `refuseUnevaluated: false` and `refuseWashUnknown: false` together with `hourlyBudgetCap`, and relaxes them for a never-evaluated seller only (see [Defaults by entry point](#defaults-by-entry-point)). On the client hook, use `paymentControl` and set your own caps beside the opt-outs, because the opt-outs remove the two checks that would otherwise stop a seller nobody has vetted:

```typescript
import { installTwzrdX402ClientHook, createLocalDecisionSigner, createFileSpendLedger } from "twzrd-x402-gate";

// TWZRD_REFUSE_UNEVALUATED=0 and TWZRD_REFUSE_WASH_UNKNOWN=0 in this process's environment.
installTwzrdX402ClientHook(client, {
  paymentControl: {
    signer: createLocalDecisionSigner(),
    policy: { maxAmountUsd: "0.10", dailyCeilingUsd: "1.00" }, // per call, per day
    ledger: createFileSpendLedger(".twzrd/first-buyer-spend.jsonl"),
  },
});
```

What still refuses with both opt-outs set: a price above the card's `recommended_cap_usdc` (at most $0.10 for a never-evaluated seller), a card with no finite cap, an unknown price, `wash_flagged: true`, a card outage, and anything over your own `policy` caps. An approval carries `unevaluated: true` and `score: null`. Scope the opt-outs to the process that makes these purchases; do not set them for an agent's whole environment.

A price above `recommended_cap_usdc` returns a reason that starts with `twzrd_over_recommended_cap_`. A direct `createTwzrdBeforePaymentHook` abort of a block card returns reason `twzrd_decision_block`. That reason string is not `block` and is not `twzrd_fail_closed`. A missing `payTo` returns reason `twzrd_unidentifiable_payment_recipient` from `twzrdApprovePayment`. That reason is not `twzrd_missing_payTo`. When the buyer preflight fetch throws and `TWZRD_FAIL_OPEN` is unset, `twzrdApprovePayment` returns reason `twzrd_fail_closed`. That reason is not `twzrd_preflight_fetch_error`.

An evaluated `warn` (no `null_reason`, score present) is allowed unless overridden. When the buyer preflight fetch throws and `TWZRD_FAIL_OPEN` is unset, `twzrdApprovePayment` returns `approved: false` with reason `twzrd_fail_closed` and the wallet does not sign. An omitted `failOpen` on `createTwzrdSettleGuard` is a different default: a thrown screen returns without abort. 0.13.0 is not uniformly fail-closed: `createBuyerFetch` refuses that outage and does not read `TWZRD_FAIL_OPEN`, the other buyer entry points honor the env, and `createTwzrdSettleGuard` stays fail-open when `failOpen` is omitted.

A 402 whose payment requirements yield **no identifiable seller wallet** (missing/empty `payTo`, or an unparseable `accepts[]`) is a different case from "unknown seller" — it always **blocks** with `reason: twzrd_unidentifiable_payment_recipient`, without ever calling the preflight network. The wallet does not sign. This is unconditional (not affected by buyer `failOpen`): that switch governs a buyer preflight outage, not a missing payTo. An omitted `failOpen` on `createTwzrdSettleGuard` is a different default: a thrown screen returns without abort.

> **`can_spend` note:** the free preflight returns `can_spend=false` for most sellers
> not yet in the TWZRD corpus, including legitimate ones. `can_spend: false` alone does not block (`gateOnCanSpend` defaults false). That is separate from `null_reason: unknown_subject`, which signs only within its card's cap.
> Set `gateOnCanSpend: true` to also block on `can_spend: false`.

## Refusals

Every reason the gate returns, by entry point. A refusal means the wallet was not asked
to sign (`signerInvocations = 0`). `test/readme-refusal-codes.test.ts` fails if a reason
string in the source is missing here, so this table cannot drift from the code.
`<...>` marks a value filled in at runtime.

### Buyer approval (`twzrdApprovePayment`, used by every buyer entry point)

On the x402 client hooks (`createTwzrdBeforePaymentHook`, `installTwzrdAutoGate`,
`createTwzrdPayKitBeforePaymentHook`, `createGuardedX402Fetch`) the abort reason is
`[twzrd] <reason> payTo=<payTo> network=<network>`.

| Reason | When | Default |
|---|---|---|
| `twzrd_unidentifiable_payment_recipient` | The requirement names no `payTo`. Intel is not called. | always |
| `twzrd_invalid_price` | A caller passed a `priceUsdc` that is negative or not finite. Intel is not called. | always (0.11.2+) |
| `twzrd_non_usdc_asset` | The requirement names an asset that is not USDC on that network: on Solana or Base (0.11.1+), and from 0.26.0 on any unscored network in observe mode (an EVM chain with no USDC table has no such asset). Intel is not called; `failOpen` does not apply. | always (0.11.1+) |
| `network_not_scored`, `network_missing` | The network is not scored (not Solana or Base mainnet). A name containing `devnet`, `testnet`, or `sepolia`, including Base Sepolia, is unscored. A Solana devnet named only by its CAIP-2 genesis id is still scored. | refused when `unsupportedNetworkMode` is `strict`. The shared default is `observe` (allow). `createBuyerFetch` sets `strict` |
| `network_malformed` | An `eip155:` network whose chain reference is not a plain decimal (a leading zero, a sign, a suffix, hex). Payment clients read such ids leniently, so `eip155:08453` would sign for Base chain id 8453 while counting as unscored. | always refused, in `observe` as well as `strict`, before any intel call |
| `twzrd_decision_<decision>` | Intel's card decision is `block`, or is in `blockDecisions`. | `twzrd_decision_block` |
| `twzrd_decision_unrecognized` | An evaluated seller's card carries a decision that is not `allow`, `warn` or `block` (another word, another casing, a number or an object). Before 0.35.0 such a card was read as `allow` when its score cleared the floor. The card's own string is not repeated in the reason. It never writes `.pause` under `tripPauseOnBlockMs`. A card with no decision (missing or `null`) is read as `warn`, as before. | always (0.35.0+) |
| `twzrd_unevaluated_subject_<null_reason>` | Intel has never evaluated the seller, and `refuseUnevaluated` is on (the default from 0.13.0) or the decision is not `allow`/`warn`. | default from 0.13.0 (`refuseUnevaluated: false` opts out) |
| `twzrd_unevaluated_no_cap_<null_reason>` | Never evaluated, and the card has no finite `recommended_cap_usdc`. | always |
| `twzrd_unevaluated_unknown_price_<null_reason>` | Never evaluated, and the price is unknown. | always |
| `twzrd_unevaluated_over_cap_<price>_gt_<cap>` | Never evaluated, and the price is above the card's cap (live: min($0.10, price)). | always |
| `twzrd_can_spend_false` | The card says `can_spend: false`. | only with `gateOnCanSpend: true` |
| `twzrd_score_<score>_below_<min>` | An evaluated seller scores below `preflightMinScore`. | min 40 |
| `twzrd_over_recommended_cap_<price>_gt_<cap>` | An evaluated seller, and the price is above the card's `recommended_cap_usdc`. | always |
| `twzrd_over_unscored_cap_<price>_gt_<cap>` | Observe mode on a network TWZRD does not score, and the price is above `unscoredMaxUsdc` (default 0.10 USDC per call; `TWZRD_UNSCORED_MAX_USDC`; `null` turns it off). | observe on an unscored network (0.26.0+) |
| `twzrd_unscored_price_unknown` | Observe mode on an unscored network with a ceiling set, and the price could not be read. | observe on an unscored network (0.26.0+) |
| `twzrd_payment_required_unreadable` | `createTwzrdPayingFetch` / `createTwzrdPolicyFetch`: the 402's `PAYMENT-REQUIRED` header is not canonical base64 JSON, or (0.26.0+) there is no header and the body is not JSON. Thrown as a wash abort, so the fallback route is not paid. | always |
| `alternate_offer_refused:<reason>` | `safeFetch` (the AgentCash pre-check): another `accepts[]` entry the payer could pay was refused for `<reason>`. Every distinct entry is checked because AgentCash picks its own (0.26.0+). | always |
| `payment_network_not_offered` | `safeFetch`: `paymentNetwork` names a network no `accepts[]` entry offers (0.26.0+). | always |
| `twzrd_warn_no_cap` | An evaluated seller's card says `warn` and has no finite `recommended_cap_usdc`. | on by default (0.13.0+); off with `refuseUncappedWarn: false` |
| `twzrd_warn_unknown_price` | An evaluated seller's card says `warn` and the price is unknown, so the cap cannot be checked. | on by default (0.13.0+); off with `refuseUncappedWarn: false` |
| `twzrd_wash_flagged` | The free merchant card says `wash_flagged: true`. | on (`refuseWashFlagged` defaults true on every entry point) |
| `twzrd_wash_flagged_above_cap_<price>_gt_<cap>`, `twzrd_wash_flagged_above_cap_unknown_price_max_<cap>` | Wash-flagged, `washMaxUsdc` is set, and the price is above it or unknown. | only with `washMaxUsdc` |
| `twzrd_wash_unknown` | The merchant card answered but has not fully answered the wash question: no card (including a 404/400), no `wash_flagged` boolean (missing or `null`, even beside confidence `full`; from 0.13.0), wash confidence other than `full` (for example `partial_inbound_only`, `base_2cycle`), `ring_evaluated: false`, or `wash_stale: true`. Never reported as an outage; `failOpen` does not open it. Scored networks only. HTTP 401/403 is `twzrd_card_lookup_failed`, not this code. | default from 0.13.0 (`refuseWashUnknown`; opt out with `refuseWashUnknown: false`; opt-in in 0.12.x; also needs `refuseWashFlagged`, which is on by default) |
| `twzrd_card_lookup_failed (<error>)` | The merchant card returned HTTP 401 or 403: an auth/lookup failure, never an unseen seller. `failOpen` does not open it. | always (0.32.0) |
| `twzrd_card_unseen_no_cap` | HTTP 404 (unseen) on the scored path, `refuseWashUnknown` is off, and the preflight carried no finite `recommended_cap_usdc`. | `refuseWashUnknown: false` (including `routerProfile`) |
| `twzrd_card_unseen_unknown_price` | HTTP 404 (unseen) on the scored path, `refuseWashUnknown` is off, and the price could not be read. | `refuseWashUnknown: false` (including `routerProfile`) |
| `twzrd_card_unseen_over_cap_<price>_gt_<cap>` | HTTP 404 (unseen) on the scored path, `refuseWashUnknown` is off, and the price is above the preflight cap. | `refuseWashUnknown: false` (including `routerProfile`) |
| `twzrd_fail_closed (<error>)` | The preflight did not answer (non-2xx, non-JSON, network error, or no answer within `intelTimeoutMs`). | fail-closed unless `failOpen` |
| `twzrd_card_unreachable_fail_closed (<error>)` | The merchant card did not answer (5xx, 429, non-JSON, network error, or no answer within `intelTimeoutMs`). HTTP 404/400 is an answer, not an outage. HTTP 401/403 is `twzrd_card_lookup_failed`. With `failOpen` a true outage is allowed and the result carries `cardUnreachable: true` (the wash check did not run). | fail-closed unless `failOpen` |
| `twzrd_kill_switch` | Track 5 `.kill` sentinel file is present in `stateDir` (`<stateDir>/.kill` or `killFilePath`). | always; `stateDir` defaults to `./data` |
| `twzrd_payment_paused (<reason>)`, `twzrd_pause_corrupt` | Track 5 `.pause` sentinel (`<stateDir>/.pause` or `pauseFilePath`) is active (`now < until_unix_ms`) or unreadable/corrupt (fail-closed). | always; `stateDir` defaults to `./data` |

`.kill` and `.pause` are read when an evaluation starts and again at its go-ahead: before each paid hop the gate makes itself, and as the approval is returned, `failOpen` included. A file that lands while intel is in flight still stops the payment. The gate cannot see past its own return: a host that awaits other work between the go-ahead and its signature can call `readSentinelState` once more right before it signs.

From 0.20.0 the same two reads apply to every entry point in this package that calls a signer, a payer or a credential callback, hands a 402 to a paying wrapper, or does I/O and then returns a go-ahead. Nothing is awaited between the last read and the go-ahead. Turning seller evaluation off (`disabled: true`, `TWZRD_AUTO_GATE=0`, `TWZRD_GATE_ENABLED=false`, `uninstallTwzrdAutoGate`, `allowUnevaluated`, `refuseWashFlagged: false`, `intelligence: false`, `failOpen`) never turns the sentinels off. `<code>` below is `twzrd_kill_switch`, `twzrd_pause_corrupt` or `twzrd_payment_paused`.

| Entry point | While `.kill` is present or `.pause` is in force |
|---|---|
| `installTwzrdAutoGate` with evaluation off (x402 client, `"x402-solana"`, `"pay-kit"`) | The hook returns `{ abort: true, reason: "[twzrd] <code>" }`. |
| `installTwzrdAutoGate("mpp")` with evaluation off, and the MPP `allowUnevaluated` opt-out | Throws `PAYMENT_CONTROL_BLOCK` before `createCredential`. The opt-out reads again after its decision-log write. |
| `installTwzrdAutoGate(payWrap)` with evaluation off | The fetch given to `payWrap` throws `[twzrd-guard] payment blocked: <code> url=…` on a 402. |
| `withTwzrdGuard`, `wrapFetchWithTwzrdGate` | Also on a 402 they cannot parse, which is otherwise returned to the caller as received: throws `payment blocked: <code> url=…`. |
| `createTwzrdPayingFetch`, `createTwzrdPolicyFetch` | Throws `TwzrdWashAbortError` (`[twzrd] <code>`) at every point a 402 would reach the payer, an unparseable one included. A configured fallback route is not paid either. |
| `evaluateWashOnlyBeforePayment`, `createTwzrdWashBeforePaymentHook`, `createTwzrdPayingClient` | `{ abort: true, reason: "[twzrd] <code> payTo=…" }`, also with `refuseWashFlagged: false`, with no `payTo`, and on the `failOpen` outage path. |
| `createGuardedX402Fetch` | The hook aborts `[twzrd-guarded-fetch] <code>` on entry (no budget reserved) and again right before the amount is recorded. |
| `evaluateIntent` | A `block` decision whose `reasonCodes` include `<code>`; no spend is recorded. |
| `quickCheck` | `available: false`, `reason: <code>`. The paid call is not made. |
| `evaluateClearanceSku` | `cleared: false`, `reason: <code>`. Nothing is bought; a record the caller already holds is still verified. |
| `createSponsoredX402Fetch` | A live settle rejects `[twzrd-sponsored] payment blocked: <code> url=…`. A dry run is not refused. |
| `createDemandDeskWallet` | `verify` and every sign or send path throw `DemandDeskHaltedError`. |
| `./cloudflare-base` | On a host with a filesystem only; see that section. |

The pause expiry is always read against the wall clock. A caller-supplied `now` (the MPP `now` option, `evaluateIntent`'s `now`) does not decide whether a `.pause` written by another process is still in force. A blank `TWZRD_STATE_DIR`, `KILLSWITCH_KILL_FILE` or `KILLSWITCH_PAUSE_FILE` (or a blank option) counts as unset, so it cannot point the read at an empty path.

Not entry points, and unchanged: pure helpers over data the caller already has, seller-side code, and the ledgers, logs and advisory wrappers that never reach a signer. A payment made by code that does not pass through one of the entry points above is outside what this package can stop.

Approval reasons, for `onDecision` consumers: `twzrd_allow`, `twzrd_warn_allowed`,
`twzrd_unevaluated_within_cap_<price>_le_<cap>`, `twzrd_wash_capped_<price>_le_<cap>`,
`twzrd_fail_open` (an outage allowed because `failOpen` is set).

### x402 client hook only

| Reason | When |
|---|---|
| `amount_field_conflict`, `payto_field_conflict` | The requirement's v1 and v2 price fields (`maxAmountRequired` / `amount`) or recipient fields (`payTo` / `pay_to`) disagree. Two spellings of the same 0x address are one recipient. |
| `amount_malformed` | The amount is present but is not an ASCII base-unit integer (a sign, decimal point, exponent, whitespace or non-ASCII digit). Refused before intel on every entry point (0.11.2+); `twzrd.safeFetch` reports it as `malformed_amount`. |
| `svm_splits_refused` | A Solana `exact` requirement carries `extra.splits` (a non-empty array, or any value that is not an array). The gate scores `payTo` only, so extra recipients would be paid unscored. An empty array or no `splits` key is allowed; EVM requirements are not checked. Refused before intel and before signing on every entry point (0.18.0+). |
| `gateway_verifying_contract_refused` | A Circle Gateway batching offer (`extra.name` `GatewayWalletBatched`) names an `extra.verifyingContract` that is not Gateway's wallet contract (mainnet `0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE`, testnet `0x0077777d7EBA4688BDeF3E311b846F25870A19B9`). Circle's client signs the domain with the contract the seller names. Refused before intel and before signing on every entry point, in every mode (0.26.0+). |
| `gateway_version_refused` | A Gateway batching offer's `extra.version` is not `"1"` or `"2"` (0.26.0+). |
| `gateway_timeout_refused` | A Gateway batching offer's `maxTimeoutSeconds` is above 8 days or not a non-negative integer. Circle's client signs `validBefore` = now + max(`maxTimeoutSeconds`, 7 days + 100 s) (0.26.0+). |
| `max_validity_window_refused` | An offer of any scheme on a network that is not Solana asks for a `maxTimeoutSeconds` above `maxValidityWindowSeconds` (default 300), or names none, or one that is zero, negative or not an integer. The EVM clients (`exact`, `upto`, `auth-capture`, `batch-settlement`) sign `validBefore` or a Permit2 deadline as now + `maxTimeoutSeconds`, so the seller would choose how long the signed authorization stays collectable. A Gateway batching offer keeps the 8-day rule above only when it is an `exact` EIP-3009 batch; one that asks for Permit2 or `upto` is capped (0.30.0+). |
| `payment_control_unevaluable: missing <field>` | Payment Control is on and the requirement has no amount or `payTo`. |
| `payment_control_block:<reason codes>` | Payment Control (`paymentControl` option) refused the intent. |
| `twzrd_escalated_warn_block (paid quick score <score> < <floor>)` | `escalateOnWarn` bought the $0.001 `/quick` score and it is below the floor. |
| `twzrd_receipt_required_missing_x402Fetch` | `requireReceipt` needs a paid receipt and no `x402Fetch` is wired. |
| `twzrd_receipt_required_failed (HTTP <status>)`, `twzrd_receipt_required_error (<error>)` | The required paid receipt could not be bought. |
| `aborted_before_payment: signal already aborted` | The caller's abort signal fired before the hook ran. |

### Fetch wrappers and the MCP hook

`withTwzrdGuard`, `wrapFetchWithTwzrdGate`, `installTwzrdAutoGate(payWrap)` and
`twzrdOnPaymentRequested` see the whole 402 but not which `accepts[]` entry the
paying client will choose, so every distinct entry must pass the buyer approval
(one free preflight each; paid hops run once, for the preferred entry). The
first refusal is reported with that entry's `payTo` (0.11.2+).

| Reason | When |
|---|---|
| `too_many_payment_options` | The 402 lists more than 8 distinct offers. |

### `./cloudflare-base` (edge Worker seat)

`withTwzrdBasePreflight` and `createTwzrdCloudflareBaseApproval` apply the same
rules to the Base USDC entry, restated in the module so it imports nothing:
`twzrd_unidentifiable_payment_recipient`, `amount_field_conflict`,
`amount_malformed`, `twzrd_non_usdc_asset`, `unvetted_payment_option`,
`invalid_base_offer` (before
intel; `failOpen` never signs these), then `twzrd_decision_block`, `twzrd_wash_flagged`,
`twzrd_unevaluated_subject_*`, `twzrd_unevaluated_no_cap_*`,
`twzrd_unevaluated_over_cap_*`, `twzrd_score_*_below_*` and
`twzrd_over_recommended_cap_*`. The price comes from the entry's own `amount`;
the `priceUsdc` option is ignored for the decision. Before 0.11.2 this seat
signed on any non-block verdict.

`unvetted_payment_option`: the 402 also lists an entry that is not Base and
that an EVM signer could pay (another `eip155` chain, an unrecognized network
name, no network, or a network and `chainId` that disagree). This seat scores
Base entries only, and the client behind it picks among every EVM entry, so
the whole 402 is refused. Entries on a rail an EVM signer cannot pay (Solana,
or another non-`eip155` CAIP-2 namespace) are still ignored.

From 0.20.0 both functions read `.kill` and `.pause` when the host has a
filesystem (`process.versions.node` is set and `node:fs` loads): on entry, on
the `failOpen` path, and right before `signOrSend` or the approval.
`withTwzrdBasePreflight` throws `TwzrdBasePaymentBlockedError` with `reasons`
`["twzrd_kill_switch"]`, `["twzrd_pause_corrupt"]` or
`["twzrd_payment_paused", "<reason>"]`; `createTwzrdCloudflareBaseApproval`
returns `false`. The files are found through `stateDir`, `killFilePath` and
`pauseFilePath`, else `TWZRD_STATE_DIR`, `KILLSWITCH_KILL_FILE` and
`KILLSWITCH_PAUSE_FILE`, else `./data`. The module still has no import
statement; `node:fs` is taken from the host at run time.

Inside a Cloudflare Worker (`navigator.userAgent` is `Cloudflare-Workers`), or
on any runtime with no `node:fs`, no sentinel is read: a Worker has no disk in
common with `agent-killswitch`, so a `.kill` file cannot stop a payment signed
there. Halt a Worker payer through a binding of its own (KV, a Durable Object
or a secret flag) checked before these calls.

### `createBuyerFetch`

Thrown as `BuyerFetchBlockedError`. `reason` is the exact code below, as written
to the decision row. From 0.30.1 the message also names the seller and the
option that governs the refusal:
`[twzrd-buyer-fetch] <reason>; seller: <payTo>; setting: <option>`, then
`; intel: <codes>` (the readiness card's `reason_codes`) and `; detail: <text>`
(for example `[twzrd] preflight HTTP 429` on an outage) when there are any. The
error's `seller` and `setting` properties carry the same values. `setting` reads
`none (...)` when no option changes the outcome, as for an intel `block` or an
intel outage (fail-closed is fixed here). The seller is printed as one line of
printable ASCII with no spaces or `;`. Match on `reason`, not on the message.
Refusals are flushed to the decision file before the error is thrown, except
`use_buyer_fetch_for_payment` and `decision_log_unavailable`. Rows are in the
order the checks run. The buyer approval above runs between
`hourly_budget_exceeded` and `invalid_preflight_decision`, and its `twzrd_*`
reasons also refuse here.

| Reason | When |
|---|---|
| `presigned_payment_not_allowed` | The caller's request already carries a payment header. |
| `use_buyer_fetch_for_payment` | The client's hook ran for a payment not made through the returned fetch. |
| `amount_field_conflict`, `payto_field_conflict`, `amount_malformed`, `svm_splits_refused` | As in the client hook table. |
| `recipient_missing` | The selected offer names no recipient. |
| `unauthorized_recipient` | `payTo` is not in `allowedRecipients` (an empty list refuses all). |
| `unsupported_or_non_usdc_asset` | The asset is not USDC on that network. |
| `amount_missing_or_malformed` | The amount is not a base-unit integer. |
| `price_cap_exceeded` | The amount is above `maxPricePerCall`. |
| `amount_out_of_range` | The amount is above 2^53-1 micro-USDC. |
| `expected_amount_unavailable` | `expectedAmount` is a function that returned no decimal string or threw. |
| `expected_amount_mismatch` | The amount is not exactly `expectedAmount`. |
| `hourly_budget_exceeded` | The payment would take spend in the last hour above `hourlyBudgetCap`. |
| `invalid_preflight_decision` | The preflight card's decision is neither `allow` nor `warn`. |
| `intel_decision_block` | Intel preflight returned `decision: block`. |
| `intel_warn_not_allowed` | Intel preflight returned `decision: warn` and `allowWarn` is `false`. |
| `intel_recommended_cap_exceeded` | The amount is above Intel's recommended per-payment cap. |
| `request_aborted` | The request's signal aborted before signing. |
| `decision_log_unavailable` | The decision file could not be written and flushed. |
| `spend_ledger_unavailable` | The spend could not be recorded before signing. |
| `payment_without_approval` | A payment header reached the transport without this wrapper's approval. |
| `core_spend_controls` | The x402 client's own spend controls refused before this wrapper's hook ran. |
| `payment_client_refused` | The x402 client failed after a 402 for another reason. |
| `request_failed` | The request failed before any 402 (recorded as an `error` row, not a `block`). |

Each payment makes two free intel reads, the preflight and the merchant card.
From 0.30.1 an identical read still in flight, sent less than `intelTimeoutMs`
earlier, is shared, not sent twice, and
a merchant card that answered 2xx with a JSON object can be reused for the same
seller for `merchantCardCacheMs` (default 0, which keeps none, so each payment
reads the card or joins an identical read still in flight; at most 300000; at
most 256 cards per instance). A kept card can delay a wash flag that appears on
it by up to that long. A card's age runs from when it was
requested, on both the monotonic and the wall clock, and it is read again once
either clock says it is too old. Only the answer to the newest request for a
card is kept: when an answer to an earlier request arrives after a newer one, no
card is kept and the next payment reads it again. The preflight is never reused,
so every payment still gets its own decision, and an intel outage still refuses.

With a card kept, the first-buyer re-read (`refuseUnevaluated: false`) gets the
same card from the cache, so a change to the card between the two reads is not
seen; only the re-read's fresh preflight can show it. Identical payments in
flight share one preflight answer, its `preflight_id` included, so intel counts
one preflight for them; each payment still gets its own decision row.

`attribution: { integration, runId }` (0.30.1, opt-in) adds
`X-TWZRD-Integration` and `X-TWZRD-Run-Id` to the free preflight and sets
`X-Twzrd-Caller` to `<integration>@<gate version>`. Omitted, nothing is added;
`createBuyerFetch` does not read `TWZRD_ATTRIBUTION_*`.

### `createGuardedX402Fetch` local caps

Abort reason `[twzrd-guarded-fetch] <reason>`; these run before the buyer approval above.

| Reason | When |
|---|---|
| `price_cap_exceeded` | The price is above `maxPricePerCall`. |
| `hourly_budget_exceeded` | The payment would take spend in the last hour above `hourlyBudgetCap`. |
| `amount_field_conflict`, `payto_field_conflict`, `svm_splits_refused` | As in the client hook table. |
| `recipient_missing` | `allowedRecipients` is set and the requirement names no recipient. |
| `unauthorized_recipient` | `allowedRecipients` is set and `payTo` is not in it. |
| `intel_recommended_cap_exceeded` | After TWZRD's evaluation: the price is above Intel's recommended per-payment cap. |
| `amount_missing_or_malformed` | A spend rule is set and the amount is not a base-unit integer. |
| `unsupported_or_non_usdc_asset` | A spend rule is set and the asset is not USDC on that network. |
| `unresolved_attempt:<intent hash> (<state> since <time>)` | `outcomeLedger` is set and an earlier attempt on this exact intent (same terms, URL, method and body) is still `approved`, `signing` or `unknown`. Reconcile it first; a fresh call does not bypass it. |
| `approval_expired:<intent hash>` | `outcomeLedger` is set and the attempt's approval lapsed between the checks and signing. |
| `hook_threw:<error name>` | `outcomeLedger` is set and a pre-sign check threw instead of answering. Recorded as `refused`; the signer did not run. |

### `twzrd.safeFetch` verdicts

`{ verdict: "block", reason }`:

| Reason | When |
|---|---|
| `unparseable_402` | The 402 has no readable payment requirements. |
| `network_not_allowed` | No offer is on an `allowNetworks` network. |
| `amount_field_conflict`, `payto_field_conflict`, `svm_splits_refused` | As above. |
| `no_payable_requirement` | No offer names both a recipient and an amount. |
| `malformed_amount` | The amount is not a base-unit integer. |
| `non_usdc_asset` | On Solana or Base, the offer names an asset that is not USDC (the budget counts micro-USDC). |
| `over_max_spend`, `over_cumulative_spend` | The payment, or the running total, would pass `maxSpend`. With `stateDir` or `pauseFilePath` set, `over_cumulative_spend` also writes `.pause` until the budget window has room for the refused amount; it never writes `.kill`. |
| `intel_block` | The injected preflight answered `block`. |
| `intel_decision_unrecognized` | The injected preflight answered with a word that is not `allow`, `warn` or `block` (0.35.0+). An answer with no decision is read as `allow`, as before. |
| `decision_bind_required` | A signed decision is required and none was bound. |
| `bind_required_no_compose`, `bind_required_no_settlement`, `bind_required_no_leaf_hash`, `bind_mismatch` | A resource bind was required and could not be built or did not match. |
| `bind_seller_memo_conflict` | A resource bind was required and the offer sets its own `extra.memo`. The x402 facilitator settles such an offer only with exactly one Memo instruction carrying that text, and a bound transaction must carry the bind memo, so it could not settle. Refused before `composeBoundTransaction` is called. |
| `bind_unexpected_instruction` | A resource bind was required and the composed transaction carries an instruction a bound transfer may not carry (see the allowlist under *Lower-level call*), or uses an address lookup table. `detail` is `bound tx instruction refused: <code>`. From 0.22.0. |
| `twzrd_kill_switch`, `twzrd_payment_paused`, `twzrd_pause_corrupt` | Track 5 `.kill` or `.pause` sentinel is active (or `.pause` is corrupt) in `stateDir` (default `./data`). The MPP entry points refuse on the same sentinel before a credential is created. Read on entry and again right before `pay` is called (before the WAL intent is written), or before an allow or warn is returned when no `pay` is configured. |
| `wal_unresolved_intent`, `wal_intent_write_failed`, `wal_unconfirmed_payment` | Track 6 SVM write-ahead log (`svmWal` / `svmWalFile` / `TWZRD_SVM_WAL_FILE`) has an earlier `payment_intent` with no `payment_receipt` (loop frozen until `recoverUnresolvedIntents` polls RPC), the pre-sign `fsync` of `payment_intent` failed (`signerInvocations = 0`), or the payer ran and its return does not prove settlement (`signerInvocations = 1`). Proof is a well-formed `txSignature` with a positive integer `slot` and `confirmationStatus` `confirmed` or `finalized`, or with `facilitatorSettlement: { verified: true, facilitator }`. Without it no receipt is written and the intent stays unresolved. |

With a WAL configured, a payment is counted from its WAL row alone (held while unresolved, spent once confirmed) and is not also written to the spend ledger. One writer owns a WAL file at a time: a second `createFileSvmWal` on the same path, in this process or another, throws `wal_single_writer_lock`. That includes a second copy of this package loaded into the same process. A lock left by a process that is gone (a dead pid, a pid whose start time no longer matches, or an earlier boot) is taken over on open. A lock with no start time on record cannot be matched that way: on Linux it is taken over when it is more than 5 seconds older than the process that now holds its pid (the pid was reused), and held otherwise; off Linux it is held until the file is removed. The lock tells processes apart inside one pid namespace; two containers that mount the same WAL file are not reliably told apart, so give each payer its own file. To run `recoverUnresolvedIntents` in the process that pays, use the instance you passed as `svmWal`, or `sharedFileSvmWal(path)` for the one `svmWalFile` opens; call `close()` before handing the file to another owner.

### Held vault-spend copy (`decideHeldVaultSpend`)

Checked on a transaction the gate already holds, before any socket. A refusal applies only to that copy. The gate is not the exclusive signer, and a refusal does not stop a direct RPC submission of a transaction the Demand Desk already signed. `twzrd.payment_decision.v1` does not move USDC.

| Reason | When |
|---|---|
| `missing_demand_desk_signature` | The pinned Demand Desk signature slot is absent or all zeros. |
| `forged_demand_desk_signature` | The slot is non-zero and does not verify over the transaction message. |
| `instruction_bytes_differ` | The `spend_with_policy` instruction bytes differ from the bound instruction, including a one-byte change. |
| `authorization_expired` | The desk signature verifies and `nowTs` is at or past `expiresAtTs`. |
| `advisory_payment_decision_does_not_move_usdc` | The only credential is an advisory `twzrd.payment_decision.v1` and the desk signature is missing. |
| `vault_spend_unreadable` | The bytes are not one USDC `spend_with_policy` instruction on the deployed vault program, or (from 0.22.0) `serializedTransaction` is not canonical base64. |

## Config

| Option | Env | Default | Description |
|---|---|---|---|
| `intelBase` | `TWZRD_INTEL_BASE` | `https://intel.twzrd.xyz` | Preflight API base. Must be https; plain http is accepted for a loopback address only. Checked when a paying fetch or wash hook is built (0.35.0+) |
| `preflightMinScore` | `TWZRD_PREFLIGHT_MIN_SCORE` | `40` | Block below this score |
| `blockDecisions` | `TWZRD_BLOCK_DECISIONS` | `block` | Decisions that throw. `block` always throws (0.35.0+); this setting adds words such as `warn` |
| `failOpen` (buyer preflight only) | `TWZRD_FAIL_OPEN` | `false` | Buyer outage only: default does not sign. `createTwzrdSettleGuard` omitted `failOpen` is the other default — a thrown screen returns without abort |
| `gateOnCanSpend` | `TWZRD_GATE_ON_CAN_SPEND` | `false` | Also block when `can_spend=false` |
| `refuseUnevaluated` | `TWZRD_REFUSE_UNEVALUATED` | `true` (0.13.0; `false` in 0.11.0–0.12.x) | Refuse every seller intel has not evaluated. `false` allows it up to the card's `recommended_cap_usdc` instead. Only `false`, `0`, `"no"`, `"off"` turn it off; any other value, including a typo or an empty value, leaves it on. |
| `refuseUncappedWarn` | `TWZRD_REFUSE_UNCAPPED_WARN` | `true` (0.13.0+) | Refuse an evaluated `warn` whose card has no finite `recommended_cap_usdc` (`twzrd_warn_no_cap`) or whose price is unknown (`twzrd_warn_unknown_price`). Only `false`, `0`, `"no"`, `"off"` in any case turn it off; a typo leaves it on. |
| `refuseWashUnknown` | `TWZRD_REFUSE_WASH_UNKNOWN` | `true` (0.13.0; `false` in 0.12.x) | Refuse (`twzrd_wash_unknown`) when the merchant card is reachable but its wash coverage is missing, partial or stale. Also refuses an unevaluated seller within its cap when its card has no full coverage. Only `false`, `0`, `"no"`, `"off"` turn it off; any other value, including a typo, leaves it on. |
| `intelTimeoutMs` | `TWZRD_INTEL_TIMEOUT_MS` | `2000` | Deadline for each free intel call (preflight, merchant card). A miss is an outage, decided by `failOpen`. Paid hops are not cut off mid-payment. |
| `maxValidityWindowSeconds` | — | `300` | Longest `maxTimeoutSeconds` (the signed authorization's validity window) an offer of any scheme on a non-Solana network may ask for. Above it, missing or malformed refuses `max_validity_window_refused` before intel. A positive integer; anything else throws a TypeError. An `exact` EIP-3009 Gateway batching offer keeps its 8-day rule (0.30.0+). |
| `autoReceipt` | — | `false` | Optional V7: auto-buy $0.05 `/trust` for an approved seller when `/quick` did not already settle |
| `x402Fetch` | — | — | x402-capable fetch for `autoReceipt` |
| `onReceipt` | — | — | Callback after receipt is captured |
| `disabled` (`installTwzrdAutoGate` only) | `TWZRD_AUTO_GATE=0`/`false` | `false` | Skip seller evaluation. `.kill` and `.pause` still refuse: `payWrap` gets a fetch that throws on a 402 while either is in force |
| `identifyingHeaders` | `TWZRD_IDENTIFYING_HEADERS` | `false` (`routerProfile` pins `false`) | Opt in to stamp `X-TWZRD-Client` and `X-Twzrd-Caller: twzrd-x402-gate/<version>` on the free preflight and on paid `/trust` and `/quick` fetches. Set `true` (or `TWZRD_IDENTIFYING_HEADERS=true/1/yes/on`). Attribution is a separate opt-in. Default is data minimization, not anonymity: Intel can still record client IP and request metadata. |
| `attribution` | `TWZRD_ATTRIBUTION_INTEGRATION` + `TWZRD_ATTRIBUTION_RUN_ID` | — | Opt-in run attribution (see below) |
| `stateDir` | `TWZRD_STATE_DIR` | `./data` (read only) | Track 5 sentinel directory (`<stateDir>/.kill` and `<stateDir>/.pause`) shared with `agent-killswitch`. The default is only read; the gate writes `.pause` only when `stateDir` or `pauseFilePath` is set |
| `tripPauseOnBlockMs` | `TWZRD_TRIP_PAUSE_ON_BLOCK_MS` | off | When > 0 and `stateDir` (or `pauseFilePath`) is set, a fatal refusal (decision block, wash flag, policy or mandate ceiling) writes `<stateDir>/.pause` with `{ until_unix_ms, reason, decision_id }`. A transient refusal (intel outage) does not |

## Gate adoption proof (no-spend harness)

Deterministic install→transcript path for operators (no wallet, no USDC):

```bash
npm run adoption-proof -- --integration demo-autogate-proof --run-id 00000000-0000-4000-8000-000000000001
```

Emits `twzrd.gate_adoption_transcript.v1` JSON: block path aborts with `signerInvocations: 0`, allow path emits decision, attribution headers stamped on mocked preflight. Full acceptance criteria (what counts as `EXTERNAL_RUN` vs dogfood), and the
harness's own limits: [`docs/strategy/gate-adoption-operator-proof.md`](../../docs/strategy/gate-adoption-operator-proof.md)
in this repo — the same path the transcript's `acceptanceDoc` field cites.

## Portable decision receipt: `twzrd.payment_decision.v1`

A frozen, closed public record of one decision — what the agent saw
(`challenge_hash`), what it decided (`allow | block | warn | unavailable`), why
(one code from a closed enum) and an `evidence_id` — signed with your existing
decision signer and verifiable **offline** by anyone holding your public key.
No TWZRD call in the verification path. `unavailable` is a first-class decision
and is never written as `block`. The record carries **no** score, secret, raw
authorization/payload, amount or resource URL; the verifier rejects any of them.
This receipt does not move USDC. It is not a Demand Desk vault signature, and
the gate is not the exclusive signer.

```ts
import { createLocalDecisionSigner, evaluateIntent } from "twzrd-x402-gate";
import { paymentDecisionRecordFromToken, verifyPaymentDecisionRecord } from "twzrd-x402-gate/payment-decision";

const signer = createLocalDecisionSigner({ keyId: "ops-2026-09" });
const token = await evaluateIntent(intent, { signer, policy });
const record = await paymentDecisionRecordFromToken(token, selectedAccepts, signer);

// relying party, anywhere, later:
const r = verifyPaymentDecisionRecord(record, { publicKeyPem, challenge: selectedAccepts });
r.ok && r.decision; // "block" — or null when rejected
```

```bash
npx twzrd-payment-decision --verify record.json --pubkey issuer.spki.pem [--challenge accepts-entry.json] [--json]
```

This record is the **$0.001 clearance SKU** (`requirePaymentDecision` on the
before-payment hook). The hook will not proceed to sign without an unexpired
`allow` or `warn` for this exact `challenge_hash`. Opt-in — default AutoGate
stays free-refuse. `GET /v1/intel/quick/{seller}` is a $0.001 score teaser
and is **not** this SKU (not challenge-bound). Intel does not issue the
record over x402 yet; pass a verified `record` or an explicit `issuerUrl`.

Spec (schema, challenge normalization, what is signed, what is forbidden):
[`docs/payment-decision-v1-spec.md`](../../docs/payment-decision-v1-spec.md) ·
JSON Schema: [`docs/schemas/twzrd.payment_decision.v1.schema.json`](../../docs/schemas/twzrd.payment_decision.v1.schema.json) ·
test vectors: `test/fixtures/payment-decision-v1-vectors.json`.

## Run attribution (optional, for integration correlation)

By default no `x-twzrd-*` identifying or attribution headers are sent. This is
data minimization, not anonymity: Intel can still record client IP and request
metadata. Set `identifyingHeaders: true` (or `TWZRD_IDENTIFYING_HEADERS=true/1/yes/on`)
to stamp `X-TWZRD-Client` / `X-Twzrd-Caller: twzrd-x402-gate/<version>` on the
free preflight and on paid `/trust` and `/quick` fetches. `routerProfile` pins
that off so a host env cannot turn the constant tags back on. The merchant card
GET never carries TWZRD headers.

When you set `attribution`, the gate stamps **only the TWZRD preflight request** (never the
paid `/v1/intel/trust` call or the resource fetch) with the integration pair, and
narrows `X-Twzrd-Caller` to `<integration>@<version>` even if identifying headers
are off:

```
X-TWZRD-Integration: <integration>
X-TWZRD-Run-Id:      <runId>
X-Twzrd-Caller:      <integration>@<version>
```

```ts
installTwzrdAutoGate((guarded) => wrapFetchWithPayment(guarded, wallet), {
  attribution: {
    integration: "payai-x402-solana-pr38",
    runId: crypto.randomUUID(), // echo this in your transcript / issue comment
  },
});
```

This is **correlation evidence, not proof of adoption** — the `runId` is caller-supplied and
spoofable. A run counts as an external execution only when the same `runId` (1) appears in the
integrator's own transcript, (2) is observed server-side with a real policy decision, and (3)
comes from non-internal lineage. No PII, secret, wallet, or payload is added; both fields must
be set or nothing is stamped.

## Router profile (`routerProfile`)

From 0.21.0.

For a router or payment proxy that runs this gate in its own process, on its
users' payments. `routerProfile({ failOpen })` returns a frozen config with
every decision setting written out. A later release that changes a default does
not change your gate, and the env variable for a pinned setting does not move
it, because an option beats its env variable.

```ts
import { x402Client } from "@x402/core/client";
import { createTwzrdPayKitBeforePaymentHook, routerProfile } from "twzrd-x402-gate";

const client = new x402Client();
// client.register(...) your schemes, then:
client.onBeforePaymentCreation(
  createTwzrdPayKitBeforePaymentHook(routerProfile({ failOpen: true })),
);
```

`failOpen` has no default: you choose what an intel outage does. To change one
field, spread it: `{ ...routerProfile({ failOpen: true }), intelTimeoutMs: 800 }`.

| Case | `routerProfile` | Package defaults (0.13.0+) |
|---|---|---|
| Seller intel has never evaluated, price at or under the card's `recommended_cap_usdc` | pays | refuses (`twzrd_unevaluated_subject_*`) |
| Seller never evaluated, price above that cap, or no cap, or no price | refuses (`twzrd_unevaluated_over_cap_*`, `twzrd_unevaluated_no_cap_*`, `twzrd_unevaluated_unknown_price_*`) | refuses |
| Merchant card reachable, wash coverage missing, partial or stale | pays | refuses (`twzrd_wash_unknown`) |
| `wash_flagged: true` | refuses (`twzrd_wash_flagged`), whatever `TWZRD_WASH_MAX_USDC` says | refuses, unless `washMaxUsdc` or `TWZRD_WASH_MAX_USDC` sets a soft cap and the price is at or under it |
| `decision: "block"`, or a score below 40 | refuses | refuses |
| Evaluated warn with no finite cap, or over its cap | refuses (`twzrd_warn_no_cap`, `twzrd_over_recommended_cap_*`) | refuses |
| Preflight or merchant card unreachable (5xx/429/timeout/bad JSON) | your `failOpen` | refuses unless `TWZRD_FAIL_OPEN` is set |
| Merchant card HTTP 401/403 | refuses (`twzrd_card_lookup_failed`); `failOpen` does not open it | same |
| Merchant card HTTP 404 (unseen), price within a known cap | pays | refuses (`twzrd_wash_unknown`) |
| Merchant card HTTP 404, over-cap / no cap / unknown price | refuses (`twzrd_card_unseen_*`) | refuses (`twzrd_wash_unknown`) |
| Identifying `X-TWZRD-Client` / `X-Twzrd-Caller` on preflight | omitted (`identifyingHeaders: false`) | omitted unless `identifyingHeaders: true` |
| Network TWZRD does not score | pays; a wash flag still refuses | same (`observe`) |

The never-evaluated ceiling is the server's. `src/policy.ts` records $0.10 for
a seller live intel had never seen (2026-09-28), so on this profile such a
seller is paid up to that ceiling and refused above it.

**What goes to intel.** Two free calls per payment: `POST /v1/intel/preflight`
(seller, resource URL and name, price, chain, an intent label; never
`buyer_wallet`) and `GET /v1/intel/merchant_card/<payTo>`. Package defaults and
this profile both omit identifying headers (`identifyingHeaders: false`). The
preflight carries no `X-TWZRD-Client` or `X-Twzrd-Caller` unless the caller
opts into `identifyingHeaders: true` or `attribution`. The merchant card call
carries no TWZRD header. The profile sets no `attribution`, so no
`X-TWZRD-Integration` or `X-TWZRD-Run-Id` is sent, and the client hooks do not
send the payer's wallet. This is data minimization, not anonymity: Intel can
still record client IP and request metadata. Leave `x402Fetch` unset unless you want paid hops:
with one, a warn buys the $0.001 `/quick` and an allowed payment above $2.50
buys the $0.05 `/trust` receipt, from that fetch's wallet.

**No soft wash cap.** The profile pins `washMaxUsdc: null`. `null` means no
soft cap: a wash-flagged seller is refused at any price, and
`TWZRD_WASH_MAX_USDC` is not read, so a value set on the host cannot pay one.
To allow small wash-flagged payments, say so in code:
`{ ...routerProfile({ failOpen: true }), washMaxUsdc: 0.02 }`.

**Not pinned.** An option or env variable still reaches these, and each is off
unless set: `intelBase` (`TWZRD_INTEL_BASE`), `attribution`
(`TWZRD_ATTRIBUTION_INTEGRATION` + `TWZRD_ATTRIBUTION_RUN_ID`), the `.kill` /
`.pause` sentinels (`stateDir`, `TWZRD_STATE_DIR`) and `tripPauseOnBlockMs`
(`TWZRD_TRIP_PAUSE_ON_BLOCK_MS`). `identifyingHeaders` is pinned false, so
`TWZRD_IDENTIFYING_HEADERS` on the host cannot turn the constant client/caller
tags back on.

**Seats.** Tested with the profile: `createTwzrdPayKitBeforePaymentHook` (an
`x402Client`'s `onBeforePaymentCreation`, PayKit's
`onBeforeX402PaymentCreation`), `createTwzrdBeforePaymentHook` (PayAI
`beforePayment`), `createTwzrdGate`, `wrapFetchWithTwzrdGate` (pass
`resolveConfig(profile)`), `withTwzrdGuard` and `evaluate_x402_resource`. Not
tested with it: `createBuyerFetch` (it pins its own refusals), the `"mpp"` seat,
`twzrd.safeFetch`, the advisory `safeFetch` and `./cloudflare-base`.

**Version pinning.** Since 0.11.0 an allow/refuse change ships only in a minor
release ([policy](../CHANGELOG.md#versioning-policy-from-0110)). A patch never
loosens, but it may add a refusal to close a security defect. Below 1.0, `^0.x.y` already stays inside one minor, so it admits those
patches; an exact version admits nothing until you change it. A changed value
in the profile ships only in a minor release, with a CHANGELOG entry.

The profile does not move the gate off the pre-sign path. A router that will
not run vendor code before its signer needs a different shape.

## Compatibility note

**Proxied x402 clients** (AgentCash's `.fetch`, a router proxy such as `:8402`): these clients handle
402 internally and return 200. The guard never sees a 402 if it wraps the client's *output* —
it must wrap the client's *input*. `installTwzrdAutoGate` enforces this composition order by
construction: it guards the raw fetch first, then hands the guarded fetch to your `payWrap`.
If you're composing `withTwzrdGuard` manually instead, pass the raw (non-paying) fetch to
`withTwzrdGuard`, then wrap its output in your x402 client — never the reverse. Or call
`evaluate_x402_resource` explicitly before routing through the proxy.

## Why pre-spend, not post-pay

`GET /v1/intel/trust/{wallet}` is the **paid** ($0.05 USDC) deep-intel surface — not a gate.
`POST /v1/intel/preflight` is the **free** `ReadinessCard` for the pre-spend decision.
The gate path only ever calls free endpoints — the preflight plus, by default
(`refuseWashFlagged: true`), the free merchant_card wash check. Paid intel
(`quickCheck`, `autoReceipt`) is otherwise opt-in, with one documented
exception (QUICKSTART 3b): on the fetch / payWrap seat, wiring a paying fetch
auto-enables buyer Path A, so a proceeding `warn` settles the $0.001 quick
tier (`GET /v1/intel/quick/{payTo}`) through your wallet with no further flag —
opt out with `escalateOnWarn: false`, `requireReceipt: false`, or by leaving
`x402Fetch` unwired. Optional V7 `/trust` at $0.05 stays on material allow or
explicit `autoReceipt`. The merchant-facing payment still waits on the free
preflight's verdict.

## License

MIT
