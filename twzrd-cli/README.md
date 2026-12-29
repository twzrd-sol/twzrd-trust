# twzrd

Check a bill against the price you were given: an [x402](https://github.com/x402-foundation/x402) payment against the
seller's quote, or an [OpenRouter](https://openrouter.ai) call against the listed price.

It never asks for a wallet or a key, and it never pays.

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
2. The money went to the address in the quote.
3. The amount is what was quoted: equal for `exact`, at or under the maximum for `upto`.
4. No other USDC left your wallet in the same transaction.

It also shows the seller's public listed price today. A charge above it does not fail the bill, because you were quoted that
price, but the first line says so.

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
provider key, server tools, web search, images, audio. If a proxy renamed the model or dropped the provider, name them with
`--model` and `--provider`.

## Results

| Exit code | Result | Meaning |
|---|---|---|
| 0 | PASS | The charge matches the quote or the listed price |
| 1 | FAIL | It does not |
| 2 | | Wrong usage, or the file cannot be read as a quote or a response |
| 3 | INCOMPLETE | Something could not be checked; the output says what |

`--json` prints the same facts for scripts. For x402, amounts are strings of atomic USDC (6 decimals) and
`aboveListedPrice` carries the price warning. For OpenRouter, amounts are exact decimal strings of dollars.

## What it cannot tell you

- **Whether the seller delivered.** It checks the money only.
- **Whether OpenRouter counted your tokens correctly.** The counts and the cost come from the same response.
- **What you were quoted, if you saved the quote after paying.** Sellers change prices. When the saved response has a `date`
  header more than two minutes after the payment, the result is INCOMPLETE, whether or not the amounts agree. Without a date it
  cannot tell.
- **Whether two payments in one transaction are two purchases or one charged twice.** It reports them as INCOMPLETE.
- **Anything the RPC server hides or gets wrong.** Use `--rpc` to read the chain through a server you trust.

## What it sends

The transaction ID goes to the RPC server: `mainnet.base.org`, `api.mainnet-beta.solana.com` or your `--rpc`. The seller's
address goes to Coinbase's public x402 listing; `--no-listing` turns that off. For an OpenRouter call, only the model's name goes
to OpenRouter, and with `--prices` nothing is sent. Nothing goes to TWZRD.

Node 18.3 or newer. No dependencies. MIT.
