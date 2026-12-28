# GENESIS / Last Take

**Can you approve a delivery if you have every file but lost the upload order?**

A studio ordered a program mix and a clean mix. Both must be exactly 480,000 frames and use the same edit. A replacement supersedes the previous file in its lane. Cobalt and Saffron have the same four files. Reversing two uploads changes which edits the buyer ends up with.

An original Apache-2.0 Knowledge Pack for [Knolo challenge #294, Lane 3](https://github.com/HiveForensics-AI/knolo-core/issues/294). OpenAI Codex built and tested this pack for TWZRD. All nine orders are synthetic. No audio, personal records, payments or external services are involved.

## Try it offline

Open **[Last-Take.html](Last-Take.html)** from the extracted folder. The page embeds the V5 image and replays nine receipts with Knolo Core. No install or network access is required.

1. On **Juniper**, try 480,000 frames, reset, then try 479,999. The two possible closing uploads yield opposite decisions. The original order remains unresolved.
2. Open **Same files, opposite verdicts** and compare Cobalt with Saffron.
3. Under **Knolo receipt**, replay the original query or change a copy. The original verifies. The changed copy fails.

## Reproduce

Use Node 22+ and npm. The first install needs the registry or a populated cache. The remaining commands run locally.

```sh
node src/demo.mjs
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run verify
```

`npm test` builds a fresh image, mounts it over stdio MCP, fetches the entire contract and order for each query, exports nine portable receipts and compares stable results. `npm run verify` checks the archived evidence. [Replay guide](docs/replay.md) covers a new export and direct CLI calls. [Decision model](docs/model.md) explains the cases and controls.

## Image pin

| Field | Value |
| --- | --- |
| Image | [evidence/last-take.v5](evidence/last-take.v5) |
| SHA-256 | `58c60da85228b1c32173d7ce78dca1d7624340e0f3444bfff984729d2cae591a` |
| stateRoot | `sha256-79153754105c52fa428fc7ef30eaf8e0e891887fa64d88d1d45d6cbf0c7d0ff9` |

**Juniper** · [Receipt](evidence/juniper/receipt.json) · [CLI verify](evidence/juniper/verify.json) · [CLI cite](evidence/juniper/cite.json) · [Decision and witnesses](evidence/juniper/report.json)

Knolo verifies retrieval integrity and replays authorization. GENESIS checks whether the retrieved records satisfy the contract. An incorrect delivery claim can sit next to a valid citation. Neither layer authenticates the fictional buyer's account of events.

[Apache License 2.0](LICENSE) covers original code, documentation, orders and pack materials. See [NOTICE](NOTICE) for the embedded runtime.
