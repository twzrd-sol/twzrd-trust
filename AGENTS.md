# AGENTS.md

## Cursor Cloud specific instructions

### Repo layout / what is actually developable

This repo is a **public mirror**. Most top-level directories are published-artifact
mirrors, **not** buildable source. For the folder-level atlas — every top-level
path, its role, and the invariants — see [docs/REPO-MAP.md](./docs/REPO-MAP.md):

- `twzrd-x402-gate/` — the primary package with real `src/` + `test/`. Gate
  development, linting, building, and testing happens here **after a root install**.
- `twzrd-log-verifier/` — real `src/` + `test/`. Gate typecheck imports this
  sibling; it is why a gate-only `npm ci` is not enough. Check the tarball with
  `npm run pack-smoke --workspace=twzrd-log-verifier`. Publish via
  `.github/workflows/publish-log-verifier.yml` (workflow_dispatch only).
- `twzrd-mandate/` — `@twzrd1111/mandate`: signed spend mandates, the `mandate` CLI and
  the sidecar (MCP proxy, HTTP proxy, control API). Real `src/` + `test/`. It compiles
  against the gate and `twzrd-log-verifier` workspace builds, so build with
  `npm run build:mandate` from the root. Test: `npm test --workspace=@twzrd1111/mandate`;
  end to end: `npm run test:e2e:mandate` and `npm run test:sentinel` (both need
  `npm run build:mandate`, and `test:e2e:mandate` also needs `agent-killswitch/dist`, which
  `npm run test:agent-killswitch` builds). Check the tarball with
  `npm run pack-smoke --workspace=@twzrd1111/mandate`. Publish via
  `.github/workflows/publish-mandate.yml` (workflow_dispatch only). All tests run on
  loopback; nothing in them signs with a real wallet.
- `twzrd-cli/` — `twzrd`: the command that checks bills and signed receipts. Real `src/` + `test/`; it uses no sibling
  workspace. Test: `npm test --workspace=twzrd`. Check the tarball with `npm run pack-smoke --workspace=twzrd`. Publish via
  `.github/workflows/publish-cli.yml` (workflow_dispatch only).
- `eliza-plugin-source/` — restored V7 Eliza plugin TypeScript (issue #90). Real
  `src/` + `test/`. Lint: `npm run typecheck --workspace=@wzrd_sol/eliza-plugin-source`.
  Test: `npm test --workspace=@wzrd_sol/eliza-plugin-source`. This is **not** the
  public artifact. `@wzrd_sol/eliza-plugin@0.10.5` is the live npm line. Pack with
  `npm run pack:eliza`. Publish via `.github/workflows/publish-eliza-plugin.yml`,
  dispatched on `main` (no tag trigger). Resync the mirror only from the live tarball:
  `node scripts/resync-eliza-plugin.mjs --version <live>`.
- `eliza-plugin/`, `plugin-trustgate/`, `twzrd-mcp-server/` — ship `dist/` only (no `src/`,
  no lockfile). Their `package.json` `test`/`build` scripts are no-ops in this
  mirror. Don't try to `npm install`/build them, and do not hand-edit `eliza-plugin/dist/`.
- `server/` — static docs + `.well-known` only. It cannot be built or run from this
  tree (`twzrd-agent-intel` is not published here).

### Install (read this before any command)

CI (`.github/workflows/ci.yml`) is the bootstrap: **root** `npm ci`, then
`npm run ci`. Node **24.5 or newer** in CI (OpenSSL 3.5; `config/tls-groups.cjs` offers
`X25519MLKEM768`, then X25519 and P-256). The root `engines` is `>=20` (the dev tree pins
`jayson@5`, which needs it) while the published `twzrd-x402-gate` stays `>=18`. Node 22+ works.

```bash
# from the repo root — the only supported install
npm ci
npm run build
npm run typecheck
npm test --workspace=twzrd-x402-gate
npm run gate-eval-refuse --workspace=twzrd-x402-gate
```

**Do not** `npm ci` inside `twzrd-x402-gate/`. Gate `tsconfig.check.json` typechecks
sibling `twzrd-log-verifier/src`, which needs `bs58`, `tweetnacl`, and `js-sha3`
from that workspace. Only the **root** `package-lock.json` installs them.
`twzrd-x402-gate/package-lock.json` is publish-only for that package on npm; it
is not a supported way to develop this checkout.

### twzrd-x402-gate (the one service)

It is an **ESM-only TypeScript library + CLI**, not a long-running server —
there is nothing to "serve". After the **root** install, run commands from
`twzrd-x402-gate/` or via `npm run <script> --workspace=twzrd-x402-gate`.

- Lint: there is **no separate lint script**. `npm run typecheck`
  (`tsc --noEmit -p tsconfig.check.json`, covers `src` + `test` + sibling
  verifier) is the lint/static-check.
- Build: `npm run build` (`tsc` → emits `dist/`, `src` only).
- Test: `npm test` — `tsx --test` over `test/*.test.ts` (self-contained; no
  external services).
- No-spend refusal: `npm run gate-eval-refuse`. The buyer trust gate
  refuses a bad merchant before the wallet signs (`signer_invocation_count: 0`,
  `usdc_spent: 0`). `npm run x402-solana-before-payment-proof` is a seat
  proof; it can exit 2 when the live clean fixture is wash-flagged. Do not
  use it as the first check.

**Fork relationship with the upstream monorepo.** TWZRD's private upstream monorepo
keeps its own copy of `twzrd-x402-gate`. It is an intentional **fork** of this package,
not a mirror or a lagging copy: it periodically overlays the latest `twzrd-trust`
release and then keeps diverging with fork-only files. In practice, a public npm
publish of `twzrd-x402-gate` has sometimes originated from that fork's content via a
manual `npm publish`, not through this repo's publish workflow. That is what happened
with the 0.9.10 release, ported back into this repo via PR #129. If a future agent
needs to re-sync divergence between the two packages, start from that PR.

### Non-obvious gotchas

- The `bin/` CLIs (e.g. `gate-eval-refuse`) load from `dist/`, so **`npm run build`
  must have run** first.
- `gate-eval-refuse` and several `examples/*` make **live network calls to
  `https://intel.twzrd.xyz`** (free preflight, no key/signup). They need outbound
  egress; they spend **no** USDC. If egress is blocked these demos fail even
  though unit tests pass.
- **House traffic tag.** Three repo scripts call live intel: `test:quickstart`
  (part of `npm run ci`), `scripts/check-gate-release-drift.mjs`, and
  `scripts/sync-intel-mirror.mjs`. They send `x-twzrd-caller: twzrd:internal:<subsystem>`
  only when `TWZRD_INTERNAL_CALLER` is set (`scripts/house-caller.mjs`; anything else
  is refused). This repo's workflows set it, guarded on `github.repository`. TWZRD's own
  local `npm run ci` gate runner should export `TWZRD_INTERNAL_CALLER=twzrd:internal:local-ci`.
  Never set it in examples, README quickstarts, or package code: an unset variable is
  what keeps outside runs countable as outside traffic. Gate SDK runs are tagged
  differently, through `attribution` / `TWZRD_ATTRIBUTION_INTEGRATION` +
  `TWZRD_ATTRIBUTION_RUN_ID`.
- `x402-solana` is an optional peer. Consumers install
  `twzrd-x402-gate@0.34.1 x402-solana@3.0.1`. This checkout lists `x402-solana`
  as a gate **devDependency** so the seat is present after root `npm ci`. It is
  still not required to typecheck, build, or run `gate-eval-refuse`.
