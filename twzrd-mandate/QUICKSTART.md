# Quickstart: enforce the mandate on your own agent

The guard behind Out of Policy is `@twzrd1111/mandate`. Ten steps put the same six pre-sign checks in front of your agent (Node 20+):

1. Check all six refusal layers on your machine, with no wallet and no network: `npx @twzrd1111/mandate verify-breakers`
2. Issue a signed mandate: `npx @twzrd1111/mandate init --daily 5.00 --per-call 0.10 --min-trust 50 --chains solana,base --expires 30d`. `init` defaults to `--min-trust 75`, and the sidecar refuses a seller scoring lower (`trust_gate_refused`, nothing signed). Outbid's payTos read 55.4 (Base) and 52 (Solana) on 2026-12-03, so the default refuses them and 50 clears both. The Base accept Outbid settles through Tempo has no TWZRD trust score yet (`unknown_subject`), so the mandate refuses it at any floor; pay on the direct Base accept or on Solana. A score moves: read the current one with the free preflight (https://intel.twzrd.xyz/skill.md) and set the floor you accept.
3. Allow only the hosts your agent may pay: add `--tools http:outbid.sh` (no wildcard; tool names are derived by the sidecar).
4. Allow only the recipients it may pay: add `--allow-counterparty <payTo address>` once per recipient.
5. Keep `operator.json` and `agent.json` (mode 0600) out of version control; `mandate.json` is the signed envelope.
6. Write `pay.mjs` exporting `wrapPay(guardedFetch)`, e.g. `wrapFetchWithPayment(guardedFetch, client)` from `@x402/fetch` with your signer. The sidecar holds no key.
7. Start the sidecar with the line `init` printed, plus your payer: `npx @twzrd1111/mandate serve --agent-key agent.json --trust-issuer <issuer> --pay-module ./pay.mjs`
8. Send paid calls through it: `http://127.0.0.1:4029/pay/<absolute-url>` for HTTP, or `claude mcp add --transport http twzrd-mandate http://127.0.0.1:4029/mcp` for MCP.
9. Through `/pay/`, a refused call is HTTP 403 with a JSON `error` object holding `type: "twzrd_mandate_refused"`, `layer`, `code` and `signatures: 0`. Through `/mcp`, the tool call returns an `isError` result whose `structuredContent.twzrd_mandate` carries the same `layer`, `code` and `signatures`. An expired or killed mandate refuses every call, free or paid; a paused one refuses a call only when the target answers 402, so a free answer still comes back. While the mandate is expired, killed or paused, other MCP requests (such as `tools/list`) get JSON-RPC error `-32001`. Refusal reasons: over cap or ceiling, wrong chain or recipient, a seller below `minTrustScore`, unlisted tool, expired or paused mandate, a 402 that changed after approval, or a duplicate purchase.
10. Operate it: `npx @twzrd1111/mandate status`, `ledger --verify`, `kill` (no token needed), `resume` (reads `control.token`).

Every flag, layer and limit: [README.md](./README.md). The signed format: [SPEC.md](./SPEC.md).
