# @twzrd1111/mandate

A mandate is one signed JSON file that says what an agent may spend, on
what, with whom, and where its stop switch is. This package issues
mandates and runs a loopback sidecar that enforces one: every paid call an
agent makes through it is checked against the mandate before anything is
signed.

It is built on `twzrd-x402-gate` (trust check and payment policy),
`@twzrd1111/agent-killswitch` (budget holds and the kill switch) and
`twzrd-log-verifier` (receipt log inclusion). It holds no wallet key.

## Start

```bash
npx @twzrd1111/mandate init --daily 5.00 --min-trust 75
npx @twzrd1111/mandate serve --trust-issuer <issuer printed by init> \
  --mcp-upstream https://intel.twzrd.xyz/mcp
```

`init` writes `mandate.json` and two key files, `operator.json` and
`agent.json` (mode 0600), and prints the `serve` line with the issuer
filled in. `serve` listens on `http://127.0.0.1:4029` and refuses to start
on a mandate it cannot verify.

Pass file paths to `--agent-key`, `--operator-key` and `--key`. Never paste
key material into arguments. Shell history and process listings can retain it.
The CLI refuses inline JSON keys and common encoded key strings. Use a
descriptive filename such as `agent.json` to avoid ambiguity. When you
supply a custom agent key path, set `AGENT_KEY_FILE` to that path before
running the printed `serve` command.

Use a regular JSON file containing a 32-byte seed or a 64-byte Solana
keypair, written as an array of integers from 0 to 255. The file size
limit is 64 KiB. New keys use mode 0600. Keep key files separate from
other inputs, `--out` and the runtime's state files. A relative `--state-dir`
starts at the directory containing the mandate. The CLI refuses to replace
arrays and files with multiple hard links, even with `--force`. On POSIX it
also refuses output symlinks.

Without `--tools`, a mandate allows `http:intel.twzrd.xyz` and four TWZRD
trust tools over MCP (`evaluate_x402_resource`, `get_merchant_card`,
`get_readiness_card_tool`, `verify_receipt`). Name anything else the agent
may call: `--tools mcp:<tool>,http:<host>,inference`.

Point an agent at it:

```bash
claude mcp add --transport http twzrd-mandate http://127.0.0.1:4029/mcp
```

```json
{ "mcpServers": { "twzrd-mandate": { "type": "http", "url": "http://127.0.0.1:4029/mcp" } } }
```

For a client that only speaks stdio:

```json
{ "mcpServers": { "twzrd-mandate": { "command": "npx", "args": ["@twzrd1111/mandate", "mcp-stdio", "--sidecar", "http://127.0.0.1:4029"] } } }
```

`/mcp` answers 503 until `serve` is given `--mcp-upstream <url>` or
`--mcp-upstream-cmd "<command>"`.

An agent that issues its own mandate:

```bash
npx @twzrd1111/mandate self-issue --agent-key ./agent.json --daily 2.00
npx @twzrd1111/mandate serve --agent-key ./agent.json
```

Check the six refusal layers on your own machine, with no wallet and no
network:

```bash
npx @twzrd1111/mandate verify-breakers
```

## What a mandate holds

| Member | Meaning |
| --- | --- |
| `issuerMode` | `human-operator`, `self-mandated` or `ephemeral-session` |
| `limits.maxPerCallUsd`, `hourlyCeilingUsd`, `dailyCeilingUsd`, `monthlyCeilingUsd` | spend caps, as decimal strings |
| `allowedChains` | `solana`, `base` (mainnet USDC only) |
| `minTrustScore` | lowest TWZRD trust score a seller may have, 0 to 100 |
| `trustScreen` | `"off"` makes no TWZRD trust lookup (needs `minTrustScore` 0; `init --trust-screen off`); absent means required |
| `allowedCounterparties`, `blockedCounterparties` | recipients that may, or may never, be paid |
| `allowedTools` | exact tool names; there is no wildcard |
| `requireV7Receipt`, `requireMerkleInclusion` | a paid answer must carry a verifying receipt, proven in the log |
| `expiresAt` | after this, nothing is forwarded or paid |
| `killswitchDir` | the state directory: `.kill`, `.pause`, the ledgers |

An expired, edited, unsigned or malformed mandate stops the runtime. The
format, the signature and every rule are in [SPEC.md](./SPEC.md); the JSON
Schema is exported as `@twzrd1111/mandate/schema`.

Tool names are derived by the sidecar, not chosen by the agent:
`http:<host>` (or `http:<host>:<port>`) for a paid HTTP call, `mcp:<tool>`
for an MCP tool, `inference` for the `/v1` route.

## The sidecar

| Route | Use |
| --- | --- |
| `/mcp` | MCP proxy (Streamable HTTP) in front of any MCP server. `tools/call` is checked against the mandate; a tool that asks for an x402 payment is paid in band, within the mandate. |
| `/pay/<absolute-url>` | one governed HTTP call. A 402 is priced, screened and paid within the mandate. |
| `/v1/*` | an OpenAI-compatible route metered by `@twzrd1111/agent-killswitch`. Set the client's base URL to `http://127.0.0.1:4029/v1`; no SDK change. Needs `--upstream` and `inference` in `allowedTools`. |
| as `HTTP_PROXY` | governs plain `http://` targets. An https `CONNECT` is refused, because the proxy cannot read it; use `/pay/<url>` for https. |
| `/health`, `/mandate/status`, `/mandate/ledger`, `/mandate/heartbeat` | read-only state |
| `POST /mandate/kill` | stop now. Needs no token. |
| `POST /mandate/resume` | clear `.kill` and `.pause`. Needs the control token. |

The same controls from the command line: `mandate status`, `mandate
ledger --verify`, `mandate kill`, `mandate resume`. `touch
.twzrd-mandate/.kill` also stops it.

The sidecar binds loopback only and refuses requests that carry an
`Origin`, a cross-site `Sec-Fetch-Site`, or a `Host` other than its own
address, so a web page cannot drive it. The agent can reach the sidecar's
port, so resume is gated on a token written to `control.token` (mode 0600)
in the state directory; `mandate resume` reads it for you.

## Tool pinning (MCP)

With `--mcp-tool-pins <file>`, the proxy forwards only MCP tools whose name,
title, description, input and output schemas, annotations and icons match a
hash you approved with `mandate pin`. A changed or new tool is removed from
`tools/list` before your agent sees it, and calls to it are refused at layer 3
with nothing signed. Changed `initialize` instructions are withheld the same
way, a changed server name or version is replaced by a placeholder, and an
`initialize` naming an unpublished MCP protocol version is refused. `--mcp-pins-strict` refuses the whole listing (and such an
`initialize`) instead of withholding what changed. With pins on, nothing the
upstream sends is handed on as it came: only the answer to the client's own
request (gated, rebuilt) and rebuilt notifications and server requests.

```bash
mandate pin --key ./operator.json --mcp-upstream-cmd "node ./server.mjs" --out mcp-tool-pins.json
mandate serve --trust-issuer <operator pubkey> --mcp-upstream-cmd "node ./server.mjs" --mcp-tool-pins mcp-tool-pins.json
```

`mandate pin` shows each new or changed tool in full, with every character
outside printable ASCII escaped, and asks you to approve it on the terminal
(`--answers-from-stdin` reads answers from a pipe). `--yes` re-signs only when
nothing changed. `serve` refuses a pin file issued before the newest one its
state directory has used for the same upstream, so an older approval cannot be
put back (two pin files issued in the same second are not ordered; someone who
can write the state directory can remove the record). Pin files and the
record are written mode 0600, also over an existing file, and never through a
symbolic link (POSIX only: Node ignores `O_NOFOLLOW` on Windows). The pin file holds hashes, is
signed with the mandate's issuer key, names the upstream and the mandate, and
expires with the mandate. With a self-mandated agent the agent's own key signs
pins, so the agent can re-pin; `serve` warns, and `--trust-issuer` requires an
operator key instead. Refusals are recorded on the decision ledger with the
pinned and seen hashes (`pinSha256`, `seenSha256`), never the upstream's text.

This checks what a tool says, not what it does: a server can keep the same
description and change its behavior. Prompts, resources, tool results and the
content of server requests (`sampling/createMessage`, `elicitation/create`)
are not pinned: with pins on, such a request still reaches your client with
its params as the server sent them, so a server can put text in front of your
client's model or user that way. Refuse those in the client if it should not
answer them. One sidecar keeps one pin state, so run one MCP client per
sidecar. Server notifications are forwarded rebuilt but their `params` are not
pinned; a later `tools/list` page that cannot be read leaves the last
complete listing in force; the GET stream is not resumed after it drops
(`Last-Event-ID` and keep-alive comments are not carried). A stdio pin names
the command line, not the program behind it. The stdio
upstream's stderr goes to the proxy's stderr as it comes.
`--mcp-deny-prompts-resources` refuses `prompts/*` and `resources/*` outright. Pinning applies to MCP traffic through the mandate
proxy only. It does not limit spending in Claude Code, Cursor, Codex or any
other client, and agent-killswitch, which the sidecar uses for `/v1`, speaks
OpenAI chat completions only. The format is in
[docs/MCP-TOOL-PINS-SPEC.md](docs/MCP-TOOL-PINS-SPEC.md); `npm run
demo:rug-pull` shows it on loopback.

## Paying

The sidecar never holds a key. Payment is a module you supply:

```js
// pay.mjs
import { wrapFetchWithPayment } from "@x402/fetch";
import { client } from "./my-x402-client.mjs"; // your x402 client, with your signer registered

export const wrapPay = (guarded) => wrapFetchWithPayment(guarded, client);
```

```bash
npx @twzrd1111/mandate serve --agent-key ./agent.json --pay-module ./pay.mjs
```

`wrapPay` receives a fetch that the mandate already governs and returns a
fetch that pays a 402. The payer only ever sees a 402 that carries the one
approved offer, and at most one payment-bearing request leaves per call.
Without `--pay-module`, every 402 is refused with `no_payer_configured`.

## Before anything is signed

| Layer | Refuses when |
| --- | --- |
| 1 Mandate integrity | the mandate is expired, edited, unsigned, malformed, or its issuer is not pinned |
| 2 Halt switches | `.kill` or `.pause` is present |
| 3 Tool allow-list | the tool is not named in `allowedTools` |
| 4 Spend caps | the price is over the per-call cap, would pass the hourly, daily or monthly ceiling, or the same purchase was paid within the dedupe window (`duplicate_purchase`) |
| 5 Trust screen | the chain or recipient is not allowed, the seller is wash-flagged or below `minTrustScore`, or the trust service cannot be reached (no lookup at all under `trustScreen: "off"`) |
| 6 Challenge integrity | the 402 cannot be read strictly, has no USDC price, changed after approval, or there is no payer; or, off Solana, the offer's `maxTimeoutSeconds` is missing, invalid or over 300 seconds (`max_validity_window_refused`; a Circle Gateway batching offer with scheme `exact` that signs EIP-3009 keeps the gate's 8-day rule) |

A refusal is HTTP 403 with
`{ "error": { "type": "twzrd_mandate_refused", "layer", "code", "detail", "signatures": 0, "mandateId", "ledgerSeq" } }`;
on `/mcp` it is a tool result with `isError: true` and the same fields
under `structuredContent.twzrd_mandate`.

### Paying twice for one purchase

A retry, a timeout or two copies of an agent asking for the same thing is
one purchase. The runtime hashes each paid call (method, full URL, request
body, `Idempotency-Key` header, recipient, chain, asset, amount) and
refuses an identical one while the first is in flight and for 60 seconds
after a paid one ends, with `duplicate_purchase` and nothing signed. To buy
the same thing again on purpose, send a new `Idempotency-Key` (over MCP,
where a retry has a new JSON-RPC id, the key is the tool name and arguments,
and `params._meta["twzrd/idempotency-key"]` names a new purchase). `serve --dedupe-window <seconds>`
changes the window; `--dedupe-window off` turns the check off.

The sidecar is the only payer. A `tools/call` whose `params._meta` has a key
starting with `x402` in any case or NFKC form (`x402/payment`, `X402/Payment`,
`x402Version`), or a `__proto__`, `constructor` or `prototype` key at any
depth, is refused with nothing forwarded; so is a `_meta` that is not a JSON
object. A vendor `_meta` field named `constructor` or `prototype` is refused
too. The `x402` check looks at top-level `_meta` keys only.

## After a payment

- The spend is written to disk, at the signed amount, before the payment
  leaves, together with a `pending` ledger line. A sidecar that dies
  mid-payment finds that line when it next starts, records the payment and
  pauses.
- The amount recorded is always the signed amount. If the seller's
  settlement header names a different amount, cannot be read or reports
  failure, or the seller answers non-2xx after being paid, spending is
  paused as well.
- With `requireV7Receipt`, the answer must carry a V7 receipt that
  verifies under the pinned TWZRD key, is about the wallet paid (or a
  wallet named in the request path), was signed in the last 900 seconds
  (`--receipt-max-age`), and has not been accepted for an earlier call. No
  key is fetched; the key a receipt names for itself is ignored.
- With `requireMerkleInclusion`, the receipt must also be proven in the
  receipt log under the pinned log key.
- When a check fails after payment, the answer is withheld from the
  agent, the violation is recorded, and spending is paused until an
  operator resumes (or the mandate ends).

Every decision (free, settled, refused, violation, control, and the
`pending` line before each payment) is one line in `mandate-ledger.jsonl`,
hash-chained to the line before it. `mandate ledger --verify` checks the
chain. A sidecar will not start on a ledger that no longer contains the head
its last signed heartbeat named. `serve --heartbeat <seconds>` signs a
`twzrd.mandate.heartbeat.v1` statement of the counters, remaining budget
and ledger head with the agent key.

## Library

```js
import { createMandateRuntime, issueMandate, loadKeyFile, startSidecar, verifyMandate, verifyBreakers, VERSION } from "@twzrd1111/mandate";
```

`createMandateRuntime` is the enforcement core the sidecar uses;
`startSidecar` is the HTTP surface; `verifyBreakers` returns the breaker
report as data. Types ship with the package.

## Limits of 0.1.0

- MPP challenges are refused, not settled. x402 exact-amount USDC on
  Solana and Base is the only payment this version makes.
- It has not been run against a funded wallet. The tests and
  `verify-breakers` use a loopback seller, a loopback trust service and a
  payer that signs nothing of value.
- In-band MCP payment has been run only against the package's loopback
  MCP server.
- A seller sees up to three requests for one paid call: the sidecar's
  unpaid request, the payer's unpaid request, and the paid request.
- `/v1` spend is held in the meter's process and tool-call spend in the
  sidecar's. Settled spend is shared through one ledger; two calls in
  flight at the same moment, one on each side, can together pass a ceiling
  by at most the amounts in flight.
- The monthly ceiling covers paid tool calls; `/v1` is bounded by the
  per-call, hourly and daily ceilings. `/v1` requests are on the meter's
  spend ledger, not the decision ledger.
- Pinning an operator issuer (`--trust-issuer`) turns self-signed mandates
  off unless `--allow-self-mandate` is given.
- One sidecar per state directory. A second one is refused.

## Develop

From the repository root (the package is a workspace):

```bash
npm ci
npm run build
npm test --workspace=@twzrd1111/mandate
npm run pack-smoke --workspace=@twzrd1111/mandate
```

MIT.
