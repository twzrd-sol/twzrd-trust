# Reproduce the receipt chain

Run from the project root. Use Node 22 or later. The checked build used Node 24.24.0 and npm 11.21.3 on Linux. For a first install use `npm ci --ignore-scripts --no-audit --no-fund`. Add `--offline` with a populated npm cache. No wallet, registry account, model, network listener or database is required to run the project.

## Fresh evidence in a new directory

```sh
npm run build -- fresh-run
npm run verify -- fresh-run
```

Choose a new directory for each run. Existing output directories are refused. Without a path, the builder creates a temporary run and prints its location. The output folders mirror [evidence](../evidence/). The pinned CLI and MCP executables are resolved from the local dependency tree.

1. Check the ten source cards and package files against [inputs.json](../inputs.json). Reject extra cards and symbolic links. Copy only the listed source cards into an isolated files scope. Memory, transcript and skill roots stay empty.
2. Run `knolo-box build` and `knolo-box export` with Apache-2.0. Require one files image, zero findings and zero overrides. Verify the V5 bytes and compare all chunks with the pinned sources.
3. Mount the exported image in a separate read-only MCP process using the consumer policy, file digest and state root. Run `knolo_verify`. Each `knolo_search` sends the order name combined with the unique contract term, for example `juniper OR spliceprotocol`. Require exactly two hits. Read both complete chunks with `knolo_get`, verify object IDs, roots, returned ranges and source bytes, then parse the order as data.
4. Use the real receipt ID returned by each search. Run the local CLI equivalent of the commands below. The temporary mount config and audit directory are discarded after export. No path or publisher registration is needed for subsequent verification.

```sh
knolo receipt export "$RECEIPT_ID" --config "$MCP_CONFIG" --out "$NEW_BUNDLE"
knolo receipt verify "$NEW_BUNDLE" --pack "$IMAGE"
knolo receipt cite "$NEW_BUNDLE" --pack "$IMAGE"
```

The builder supplies these paths internally. The exact verification and citation outputs are preserved under each case directory. A fresh query can change the receipt ID, creation time, measured duration, record digest, bundle digest and corresponding citation. Always keep the citation alongside its own bundle. The image, stable query roots and [decision reports](../evidence/juniper/report.json) reproduce independently of that run metadata.

## Verify an archived bundle on its own

```sh
node node_modules/@knolo/cli/bin/knolo.mjs receipt verify evidence/juniper/receipt.json --pack evidence/last-take.v5
node node_modules/@knolo/cli/bin/knolo.mjs receipt cite evidence/juniper/receipt.json --pack evidence/last-take.v5
```

The viewer bundles Knolo Core, the exact receipt bytes and image, and the decision module. Run `npm run review` to regenerate it from the archived evidence. The browser verifies the original bundles and citation digests locally. Its hypothetical cell changes do not alter the original receipt. Use the CLI for independent replay.

## Reuse

The [checker](../src/decision.mjs) takes a record with a lowercase order ID, integer upload count, three cells per lane and an untrusted claim string. See [Juniper](../pack/juniper.md) for the shape. Pass the record to `decide(order)` without Knolo dependencies. A different delivery contract requires a different checker. Keep this release's pinned inputs intact when experimenting.

The archive hashes allow comparison to this copy. A producer able to replace both a file and its pin can also replace the comparison. Use a trusted external pin for provenance. A verified search does not certify a claim or the identity of the publisher.

## References

- [Knolo pack sharing and MCP mounting](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/pack-share-mount.md)
- [Portable receipt bundles](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/receipt-bundle.md)
- [Verified answers and citations](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/verified-answer.md)
- [Public GENESIS methodology](https://github.com/twzrd-sol/twzrd-trust/issues/485)
