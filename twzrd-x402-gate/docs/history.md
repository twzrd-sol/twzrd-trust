# Historical proofs (twzrd-x402-gate)

Dated records. Current install pin and policy live in [`../README.md`](../README.md) and [`../CHANGELOG.md`](../CHANGELOG.md).

## Historical: demonstrable refuse mechanism (2026-07-16; free, reproducible)

**Status (2026-07-16):** mechanism proof — not adoption or demand.

Install the published gate and run against wash fixtures:

```bash
npm install twzrd-x402-gate@0.33.0
# from package root after install, or from a checkout:
npm run wash-dogfood
```

**Verified live (2026-07-16):**

| Fixture | preflight_id | decision | note |
|---------|--------------|----------|------|
| `7G73PL…` wash dogfood | 378468 | **block** | wash_flagged=true |
| `HuSiSpc…` | 378469 | **block** | wash_flagged=true, fleet≈98% |
| `BJGds…` alt wash | 378470 | warn | wash_flagged=true (nuance — not all wash is hard-block) |
| `4LkEF…` clean control | 378471 | warn | not wash |

Gate dogfood: `approved=false` `reason=twzrd_decision_block`, **USDC spent = 0**, **tx broadcast = none**, ALL PASS.

**Re-checked 2026-11-16:** the overlay has moved since July. `7G73PL…` and `BJGds…` no longer read `wash_flagged=true` on the live merchant card; `HuSiSpc…` still does and preflights `block`. `npm run wash-dogfood` now defaults to `HuSiSpc…` with a fresh alternate. The table above is the July record.

**Public transcript:** https://gist.github.com/twzrd-sol/2882bddee912f89e99061f3bc1da8227

**Accurate paste line:**

> Preflight returned decision=block on wash seller 7G73PL… / HuSiSpc… (preflight_id 378468 / 378469, wash_flagged=true). Gate approved=false reason=twzrd_decision_block. No USDC spent. No tx broadcast. Repro: `npm i twzrd-x402-gate@0.33.0 && npm run wash-dogfood` or gist above.

This is a **reproducible demonstration** that the free gate blocks known wash sellers with stamped `preflight_id`s and zero spend. It is **not** proof that external agents already default to this path at scale.

### Historical: foreign-wallet block proof (2026-07-23; official @x402 stack, fresh key, zero history)

**Verified 2026-07-23:** the same pre-sign block with a **brand-new wallet that has
zero TWZRD/corpus history** — proving the mechanism is wallet-independent, not a
whitelisted internal path.

- Wallet: `3GMuabSAATKEXTchSpyP1y5raBS7y6Kx8GShdAbiDLce` (generated fresh; corpus
  pre-check: `intel_score: 0`, `paid_calls: 0`, facilitator footprint `found: false`)
- Stack: official `@x402/core` client + `@x402/fetch` + `@x402/svm` `ExactSvmScheme`,
  TWZRD via `installTwzrdX402ClientHook` at `onBeforePaymentCreation`
- Result: `verdict: green_block` · `reason: twzrd_can_spend_false` ·
  `sign_after_abort: false` · `decision_count: 1` · `usdc_spent: 0` — payload
  creation aborted on a live mainnet 402 (`payTo GFpLvo…`, $0.001) before any signing

Repro with your own fresh key (no SOL/USDC needed — the block path never funds):

```bash
node --input-type=module -e "
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';
import { base58 } from '@scure/base';
const seed = randomBytes(32);
const s = await createKeyPairSignerFromPrivateKeyBytes(seed);
writeFileSync('fresh-wallet.json', JSON.stringify({ privateKey: base58.encode(seed), address: s.address }), { mode: 0o600 });
console.log(s.address);
"
SVM_KEYPAIR_PATH=./fresh-wallet.json npm run official-dogfood -- --block
```

Honest scope: run by the TWZRD team on TWZRD infra, so it is wallet-independence
proof, **not** an external adoption datapoint — that requires a non-internal
operator running this same command with their own attribution flags.
