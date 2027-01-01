# Changelog

## 0.1.0 (2027-01-01)

First version.

- `twzrd check bill --tx HASH --quote FILE`: what an x402 payment in USDC on Base or Solana cost, against the seller's saved
  quote. With `--seller` or `--keys` it also checks who signed the quote.
- `twzrd check bill --openrouter FILE`: what an OpenRouter call cost, against the listed price of the provider that served it.
- `twzrd verify receipt FILE`: who signed an x402 receipt, a signed 402 offer or a TWZRD receipt, and whether it was altered.
