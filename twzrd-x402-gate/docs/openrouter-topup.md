# Pay-once OpenRouter top-ups

An agent buys $10 of OpenRouter credit. The payment goes through, the reply is
lost, the agent tries again, and pays twice. OpenRouter's guide says not to pay
again in that case. `createOpenRouterTopup` makes sure of it, across retries,
crashes, restarts and several processes at once.

```ts
import { Mppx, tempo } from "mppx/client";
import { createOpenRouterTopup } from "twzrd-x402-gate";

const mppx = Mppx.create({ polyfill: false, methods: [tempo.charge({ account })] });

const topup = createOpenRouterTopup({
  managementKey: () => process.env.OPENROUTER_MANAGEMENT_KEY!,
  pay: ({ response }) => mppx.createCredential(response),
  maxTotalUsd: "10.50",   // per purchase, fee included
  maxPerDayUsd: "21.00",  // any 24 hours, fees included
});

const r = await topup.buy({ purchase: "2026-12-25", creditsUsd: "10.00" });
```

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

Refusals throw a `TopupError` with a `code`. If `err.mayHavePaid` is true, do not
buy again by any other route.

## What it does

1. Asks for a quote. This costs nothing.
2. Refuses if the total is over either limit, the offer is not the expected
   dollar token on Tempo mainnet, or a `.kill` or `.pause` file is active.
3. Records the purchase as paying, on disk, before the wallet is asked to sign.
4. Asks the wallet to sign once and sends one paid request.
5. Waits for the credits. If the outcome is unknown, it asks again without a
   payment. After 10 minutes with no sign of the payment, or 30 without the
   credits, it stops for a person.

While one purchase is unconfirmed, no other purchase on the same `account`
starts. Other accounts carry on.

## When a person is needed

```sh
npx twzrd-topup list
npx twzrd-topup check 2026-12-25
npx twzrd-topup close 2026-12-25 --not-paid --note "no transfer to the recipient"
```

Look in the wallet for a transfer to the recipient shown. `close` asks you to
type the name, needs a terminal, and will not mark a purchase unpaid until 10
minutes after signing.

## If the wallet refuses

Any error from `pay` counts as "may have paid", because some wallets send the
transfer themselves. If your wallet code knows that nothing was signed, for
example because it lacked funds, throw `TopupNotSignedError` and the purchase can
be tried again.

## Limits

- It covers payments made through it. An agent that can use the wallet directly
  can still pay twice.
- Records live in `~/.twzrd/topups` (set `recordDir` or `TWZRD_TOPUP_DIR`).
  Processes must share that folder, on storage that survives a restart. Deleting
  it forgets every purchase.
- Tempo stablecoin payments only: OUSD by default, `token: "USDC.e"` as the
  alternative. Not cards.
- OpenRouter is identified by its HTTPS address. Each purchase has a new deposit
  address, so there is no seller history to check.
- The daily limit counts top-ups made through this record only.
