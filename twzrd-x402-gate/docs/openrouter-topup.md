# Pay-once OpenRouter top-ups

An agent buys $10 of OpenRouter credit. The payment goes through, the reply is
lost, the agent tries again, and pays twice. OpenRouter's guide says not to pay
again in that case. `createOpenRouterTopup` enforces that for payments made through
it, across retries, crashes, restarts and several processes at once.

```ts
import { Mppx, tempo } from "mppx/client";
import { createOpenRouterTopup } from "twzrd-x402-gate";

const mppx = Mppx.create({ polyfill: false, methods: [tempo.charge({ account, mode: "pull" })] });

const topup = createOpenRouterTopup({
  managementKey: () => process.env.OPENROUTER_MANAGEMENT_KEY!,
  pay: ({ response }) => mppx.createCredential(response),
  maxTotalUsd: "10.50",   // per purchase, fee included
  maxPerDayUsd: "21.00",  // any 24 hours, fees included
});

const r = await topup.buy({ purchase: "2026-12-25", creditsUsd: "10.00" });
```

Keep `mode: "pull"`. The wallet then only signs and OpenRouter sends the transfer, so
a signature that is never sent moves no money. In push mode the wallet sends the
transfer itself, and the checks between signing and sending cannot stop it.

`purchase` is your name for this top-up. Use the same name to retry and a new
name only for a new purchase. Do not generate a fresh name on each attempt: the
name is how a retry is recognised after the credits have arrived.

| `r.status` | What it means | What to do |
|---|---|---|
| `credited` | The credits are on the account | Carry on |
| `pending` | Paid or possibly paid, not confirmed | Call `topup.check(name)` later. It never pays |
| `needs_human` | Money may have moved and OpenRouter cannot confirm it | Show `r.reason` to a person |
| `not_started` | Nothing was signed | Safe to call `buy` again |
| `closed_paid`, `closed_not_paid` | A person closed it | For another top-up, use a new name |

`buy` and `check` refuse by throwing a `TopupError` with a `code`. `err.mayHavePaid`
is true whenever a top-up on the account is unconfirmed, whatever the error itself is
about, and `err.purchase` names it when it is known. Do not buy again by any other route while it is true.

## What it does

1. Asks for a quote. This costs nothing.
2. Refuses if the total is over either limit, the offer is not the expected
   dollar token on Tempo mainnet in pull mode, the quote lasts longer than 15
   minutes, or a `.kill` or `.pause` file is active.
3. Records the purchase as paying, on disk, before the wallet is asked to sign.
4. Asks the wallet to sign once. When it answers, checks the stop files, the
   quote's expiry, the record and the daily limit again. A late credit for a
   different purchase can still stop the signed request before it leaves.
5. Waits for the credits. If the outcome is unknown, it asks again without a
   payment. After 10 minutes with no sign of the payment, or 30 without the
   credits, it stops for a person.

While one purchase is unconfirmed, no other purchase on the same `account`
starts. Other accounts carry on.

Nothing runs in the background. A purchase is only looked at when something calls
`buy` or `check`, so call `check` on a schedule, and pass `needs_human` on to a
person yourself.

## Stop files

An empty `.kill` file stops new payments. The guard looks in the record folder
(`~/.twzrd/topups` by default) and where the rest of this package looks: `stateDir`,
`killFilePath` and `pauseFilePath`, then `TWZRD_STATE_DIR`, `KILLSWITCH_KILL_FILE`
and `KILLSWITCH_PAUSE_FILE`, then `./data` under the working directory. The record
folder is the safer choice, because it does not depend on where the agent was started.
A stop file cannot recall a payment that has already been sent.

## When a person is needed

```sh
npx twzrd-topup list
npx twzrd-topup check 2026-12-25
npx twzrd-topup close 2026-12-25 --not-paid --note "no transfer to the recipient"
```

Look in the wallet for a transfer to the recipient shown. `close` asks you to
type the name and needs a terminal. It will not mark a purchase unpaid until 10
minutes after it was sent and a minute after the quote ran out. If the wallet never
answered, cancel its request in the wallet first; `close` asks you to confirm that.
If OpenRouter has ever reported a payment for it, `close` says so and asks again.

The package also exports `closeTopup`, the function behind this command. It checks the
same waiting times but cannot check that a person is there. Do not give it to an agent as
a tool.

You can still run `check` on a purchase closed as unpaid. If OpenRouter turns out to
have the money, the purchase is reopened.
If the listing shows no purchase id, this
works only for a day after the purchase began: OpenRouter forgets the key after that.

## If the wallet refuses

Any error from `pay` counts as "may have paid", because some wallets send the
transfer themselves. If your wallet code knows that nothing was signed, for
example because it lacked funds, throw `TopupNotSignedError` and the purchase can
be tried again.

## The network fee

The limits cover the price OpenRouter quotes, its own fee included. They do not cover a
network fee. OpenRouter has paid that fee on every offer we have seen, and the guard does
not insist on it. To refuse an offer that leaves the fee to your wallet:

```ts
import { TopupNotSignedError, type TopupPayInput } from "twzrd-x402-gate";

const pay = async ({ challenge, response }: TopupPayInput) => {
  const details = challenge.request.methodDetails as { feePayer?: boolean } | undefined;
  if (details?.feePayer !== true) {
    throw new TopupNotSignedError("the seller does not pay the network fee");
  }
  return mppx.createCredential(response);
};
```

`buy` then throws a `TopupError` with the code `NOT_SIGNED`, and the purchase can be tried
again. Your message is not passed on, so log the reason inside `pay` if you need it. If
OpenRouter has already reported a payment for this purchase, or a person has closed it,
`buy` returns that state instead.

## What has been tried for real

One purchase, on 2026-12-25, with `mppx` 0.17.0 and `token: "USDC.e"`: 5.25 USDC.e for
$5.00 of credits. It was credited on the first run, asking about it again signed nothing, and the chain
shows one transfer. That purchase was made before the daily-limit and charged-total checks
were tightened for 0.34.0. The code of 0.34.1 has since read the same purchase from
OpenRouter and confirmed its total, without paying; it has not made a new purchase.

Lost replies, crashes, several processes at once and refused offers are covered by tests
against a stand-in for OpenRouter, not by real payments. Nor has OUSD, the default, been
paid for real.

## Limits

- It covers payments made through it. An agent that can use the wallet directly
  can still pay twice.
- Records live in `~/.twzrd/topups` (set `recordDir` or `TWZRD_TOPUP_DIR`).
  Processes must share that folder, on storage that survives a restart. Deleting
  it forgets every purchase. Restoring an older copy forgets the purchases made
  since, and they could be paid again: check the wallet before you buy. OpenRouter is
  asked first, but that finds only a purchase the copy still names, for a day, and only
  once OpenRouter has seen the transfer. If its answer cannot be read, `buy` says the
  purchase may have been paid, but `list` still shows it as not started: call `buy`
  again with the same name before buying anything else.
- Tempo stablecoin payments only: OUSD by default, `token: "USDC.e"` as the
  alternative. Not cards.
- OpenRouter is identified by its HTTPS address. Each purchase has a new deposit
  address, so there is no seller history to check.
- The rolling limit covers this account's records. It reserves the total before
  signing and counts it for at least 24 hours after sending. Later confirmation
  or manual closure as paid can extend that window.
- A credited reply must confirm both the credits and the fee-inclusive total.
  A missing or conflicting total stops new purchases for reconciliation. If you
  close a disputed purchase as paid, the daily limit counts the higher of the
  quote and the reported charge. A recovered payment without a known price
  reserves the per-purchase limit until the seller confirms the total.
- Waiting times use this computer's clock. Setting it back during a payment is caught in
  most cases, not all: a change under a minute, or one shorter than the wallet took to
  answer, goes unnoticed. A clock that jumps forward ends the waits early and
  empties the 24-hour limit by as much as it jumped. Always check
  the wallet before closing a purchase.
