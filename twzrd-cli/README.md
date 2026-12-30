# twzrd

Check a bill against the price you were given: an [x402](https://github.com/x402-foundation/x402) payment against the
seller's quote, or an [OpenRouter](https://openrouter.ai) call against the listed price. Check who signed a receipt or an offer.

It never asks for a wallet or a private key, and it never pays.

## An x402 payment

It reads the payment from the chain and compares it with the seller's 402 response.

```bash
# before you pay: keep the seller's quote, headers included
curl -si https://seller.example/data > quote.txt

# after you pay: compare it with what the chain says
npx twzrd check bill --tx 0x... --quote quote.txt
```

```text
PASS        You were charged what you were quoted.

  Charged  0.001 USDC  (chain, read through mainnet.base.org)
  Quoted   0.001 USDC  (quote.txt)
  Listed   0.001 USDC today, the same as you paid  (Coinbase x402 listing)
  ...
```

USDC on Base and Solana mainnet. `--tx` takes a Base transaction hash or a Solana signature.

`--quote` takes the 402 JSON body, the `PAYMENT-REQUIRED` header value, the output of `curl -i`, the payment payload your
client sent, or `-` for stdin.

It checks that:

1. The transaction succeeded and is final.
2. The money went from a different wallet to the address in the quote. Moving USDC between two accounts of one wallet does
   not count as paying a seller.
3. The amount is what was quoted: equal for `exact`, at or under the maximum for `upto`.
4. No other USDC left your wallet in the same transaction.

A router or a relayer can take your payment and pay the seller for you, in one transaction. When the wallet that paid the seller
was itself handed USDC in that transaction, the result is INCOMPLETE. If that wallet is yours, name it with `--payer`. If it is
not, the result stays INCOMPLETE when you name yours: the chain does not show that its payment was made for you.

It also shows the seller's public listed price today. Paying above that price adds a warning to the first line and leaves the
bill verdict unchanged. The CLI reads up to five pages of 100 listings. If the last page is still full, the price comparison
stays unknown and the CLI skips the warning.

## An OpenRouter call

It multiplies the tokens in a saved response by the price OpenRouter lists for the provider that served it, and compares the
result with the cost in the same response.

```bash
npx twzrd check bill --openrouter response.json
```

```text
PASS        This call cost what the provider's listed price comes to.

  Cost     0.00007986 USD  (response.json)
  Listed   0.00007986 USD  (these tokens at the listed price)
  Tokens   1193 in, 128 of them from cache; 101 out
  Price    0.06 in, 0.03 cached, 0.12 out, USD per million  (openrouter.ai, poolside)
  ...
```

It reads a chat completion or a Responses API answer, as JSON, as a saved stream, or from stdin with `-`.

OpenRouter publishes today's prices only. Run the check within 10 minutes of the call, or keep the price page and pass it with
`--prices`:

```bash
curl -s https://openrouter.ai/api/v1/models/openai/gpt-5.2/endpoints > prices.json
```

After 10 minutes a cost that equals today's price still passes, with the time of the call shown. A different cost is INCOMPLETE,
because the price may have changed. So is a cost below the list price, and any call that tokens alone do not price: your own
provider key, server tools, web search, images, audio.

The full model ID on the price page must match the response, ignoring case. This includes the author and any variant such
as `:free` or `:batch`. A mismatch gives INCOMPLETE and no listed price. If a proxy renamed the model or dropped the provider,
use `--model` or `--provider` after checking your records. The output also shows what the response said.

For live lookups, the CLI also recognizes these dated names from the [OpenRouter catalog](https://openrouter.ai/docs/guides/routing/model-variants/overview).
The exception applies only in the direction shown and only if the page does not identify a different checkpoint.
Saved pages (`--prices`) always require the full ID to match.

| Model in the response | Accepted live price page ID |
|---|---|
| `openai/gpt-5.2-20251211` | `openai/gpt-5.2` |
| `poolside/laguna-xs-2.1-20260625` | `poolside/laguna-xs-2.1` |

## A signed receipt or offer

Some x402 sellers sign their terms (an offer, in the 402 before you pay) or sign that they served you (a receipt, in the answer
after you pay). This checks that the text is unaltered and that the seller's own site published the key that signed it.

```bash
npx twzrd verify receipt answer.txt --seller api.example.com
```

```text
PASS        Signed offer: signed by api.example.com, and unaltered.

  Offer    0.001 USDC on Base, to 0x..., until 2026-12-29T09:58:27Z (passed)
  For      https://api.example.com/v1/data
  Signer   did:web:api.example.com#key-1

  ok    Unaltered, and signed by api.example.com with a key in api.example.com's published key file.

  Does not prove: that anyone paid, or that anything was delivered; that the site still offers these terms.
  Sent: a request for its key file to api.example.com.
```

The file is the 402 or the paid answer as you saved it: JSON, a `PAYMENT-REQUIRED` or `PAYMENT-RESPONSE` header value, the
output of `curl -i`, or the signature on its own.

`--seller` is the site you dealt with. The CLI checks each signature separately. A signature for a different site or naming a
different signing site fails without a key request for that signature. Another signature in the same file can still trigger
one request to `https://HOST/.well-known/did.json` on the site you named. The CLI never follows an address from the file.
Without `--seller`, or with `--offline`, nothing is sent. To check offline, save the key file and pass it with `--keys`.
A saved key without a site name proves only that this key signed. Without `--seller`, the output then names no site.

A signed offer is also compared with the terms the 402 lists beside it. If the 402 names a different resource, the result is
INCOMPLETE. The comparison includes the path and query string. A signature mismatch can mean that the text was altered or
that the site has since put a new key under the old name.

A signature by a bare `did:key` names no site, so it is INCOMPLETE unless you pass that key with `--keys`. So is a signature by
one site about another, and a key the site no longer lists. Signatures in the EIP-712 format are not verified yet.

`check bill` takes the same `--seller` and `--keys`, and then also checks that the seller signed the terms you were charged on,
for the address your quote shows.

**TWZRD receipts** (V5, V6, V7 and cNFT) need no options and no network: the keys are built in.

```bash
npx twzrd verify receipt twzrd-receipt.json
```

It shows only the values the signature covers and lists the rest. The payment's transaction ID is signed in part, its last 32
characters, so only those are shown.

## Results

| Exit code | Result | Meaning |
|---|---|---|
| 0 | PASS | The charge matches the quote or the listed price; the signature is genuine and from the site you named |
| 1 | FAIL | It does not |
| 2 | | Wrong usage, or the file cannot be read as what it should be |
| 3 | INCOMPLETE | Something could not be checked; the output says what |

`--json` prints the same facts for scripts. For x402, amounts are strings of atomic USDC (6 decimals) and
`aboveListedPrice` carries the price warning. For OpenRouter, amounts are exact decimal strings of dollars.

## What it cannot tell you

- **Whether the seller delivered.** A signed receipt is the seller's own word.
- **What a receipt was for in money.** An x402 receipt names no amount. Use `check bill` for that.
- **Whether a TWZRD score is right.** The signature shows that TWZRD wrote it.
- **Whether OpenRouter counted your tokens correctly.** The counts and the cost come from the same response.
- **Whether a web search was billed.** When a cost is off by exactly the listed price of up to 20 searches and the response
  does not mention any, the result is INCOMPLETE. Before reporting an overcharge, the CLI checks each listed endpoint for
  the same provider and service tier. It pairs each endpoint's search fee with its own token prices.
- **What you were quoted, if you saved the quote after paying.** Sellers change prices. When the saved response has a `date`
  header more than two minutes after the payment, the result is INCOMPLETE, whether or not the amounts agree. Without a date it
  cannot tell.
- **Whether two payments in one transaction are two purchases or one charged twice.** It reports them as INCOMPLETE.
- **Anything the RPC server hides or gets wrong.** Use `--rpc` to read the chain through a server you trust.

## What it sends

The transaction ID goes to the RPC server: `mainnet.base.org`, `api.mainnet-beta.solana.com` or your `--rpc`. The seller's
address goes to Coinbase's public x402 listing; `--no-listing` turns that off. For an OpenRouter call, only the model's name goes
to OpenRouter, and with `--prices` nothing is sent. With `--seller`, that site gets at most one request for its key file. Nothing goes to
TWZRD.

Node 18.3 or newer. One dependency, [`twzrd-receipt-verifier`](https://www.npmjs.com/package/twzrd-receipt-verifier), pinned to
one version. MIT.
