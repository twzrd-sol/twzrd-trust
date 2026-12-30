# Changelog

## Unreleased

- Reject inline key arrays before loading or creating key files. Key file
  errors and setup instructions no longer echo the supplied key paths.
- Validate the entire mandate before saving new keys. Keep mandate and pin
  outputs separate from keys, including when replacing an existing output.
  Check for conflicts with runtime state files at issuance and startup.
- Limit key reads to regular files up to 64 KiB. Existing 32-byte seed
  and 64-byte keypair formats remain supported.

## 0.2.0 (2026-12-04)

MCP tool pinning. Off unless `--mcp-tool-pins` is given. Without it the
proxy forwards as 0.1.3 does, except that the `tools/call` `_meta` and id
checks and the batch refusals below apply with pins off too.

- `mandate pin` lists an MCP upstream's tools, shows what is new or
  changed (escaped), asks for approval per tool, and writes a signed
  `twzrd.mcp-tool-pins.v1` file of hashes. `--yes` is refused when any
  tool is new or changed or the instructions changed.
- `serve` / `mcp-stdio --mcp-tool-pins <file>`: a tool whose definition
  does not match its pin, or has no pin, is withheld from `tools/list`
  and a `tools/call` to it is refused at layer 3 with nothing signed.
  Twelve new refusal codes (`mcp_prompts_resources_denied` among them, written
  only with `--mcp-deny-prompts-resources`; `mcp_tool_pins_invalid`, `mcp_tool_unpinned`,
  `mcp_tool_pin_mismatch`, `mcp_tool_unhashable`,
  `mcp_tools_list_duplicate_name`, `mcp_tools_list_changed`,
  `mcp_tools_list_unreadable`, `mcp_batch_refused`,
  `mcp_server_instructions_changed`, `mcp_server_info_changed`,
  `mcp_protocol_version_refused`). A bad pin file stops startup, and so
  does one issued before the newest pin file the state directory has used.
- `notifications/tools/list_changed` (stdio, the HTTP GET stream, or inside
  an SSE reply) refuses calls until a complete re-list passes; a listing
  that was in flight when the notification arrived does not clear it. A
  call with no listing in the last 60 s makes the proxy list first.
- `tools/call` refuses any `_meta` key that folds (case, NFKC, spaces) to an
  `x402` key, not only the exact `x402/payment`, a `__proto__`,
  `constructor` or `prototype` key anywhere in `_meta`, a `_meta` that is not
  an object, and a call whose id
  is not a string or number (a null id gets the refusal over stdio too). With pins on, a lone answer from the client is rebuilt
  before it goes upstream, and the `mcp-protocol-version` header echoes only a
  published version (pins off: a printable token of at most 64 characters).
- `initialize` is rebuilt: `serverInfo` name and version are pinned
  (`msv1:`) and approved in `mandate pin`; a changed one is replaced by a
  placeholder (`mcp_server_info_changed`). `protocolVersion` must be a
  published MCP version (`mcp_protocol_version_refused`).
- Changed `initialize` instructions are withheld. `--mcp-pins-strict`
  refuses the whole listing, and such an `initialize`, instead.
  `--mcp-deny-prompts-resources` refuses `prompts/*` and `resources/*`.
- Forwarded tools are rebuilt from their pinned members only; `_meta`,
  unknown members, `__proto__`/`constructor`/`prototype` keys and keys
  that collide under case folding or NFKC are never forwarded.
- Decision lines may carry `pinSha256`, `seenSha256` and
  `toolNameSha256`. They are optional; older ledgers still verify. A tool
  name taken from a listing is written in the clear only when it is pinned;
  an unpinned name is upstream text and is recorded as `toolNameSha256`.
- With pins on, nothing the upstream sends is handed on as it came: only the
  answer to the client's own request id (gated for tools/list and
  initialize, rebuilt as result or error, never both) and rebuilt messages
  that carry a method. Answers to other ids, including unsolicited answers
  from a stdio upstream, are dropped. SSE lines may end in a lone CR, and
  events are re-encoded, never copied. Non-2xx replies keep their status and
  headers with the proxy's own error body. A tools/call reply is cleaned
  before the runtime hashes it, so `responseSha256` matches what the client
  got. With pins on, the stdio proxy forwards server notifications and
  requests to the client (0.1.x dropped them).
- `initialize` is forwarded rebuilt (protocolVersion, capabilities,
  serverInfo name and version, matching instructions); a case or NFKC
  variant of `instructions` counts as changed.
- `mandate pin` shows each pin in full with every non-ASCII character
  escaped, reads approvals from a terminal unless `--answers-from-stdin`,
  and writes the pin file with mode 0600.
- Listing refusals are capped at 256 per session and `list_changed` is
  recorded once per stale period, so an upstream cannot flood the ledger.
  The first refusal for each pinned tool, and the first instructions
  change, are always recorded.
- Empty, nested and non-object JSON-RPC batches are refused with -32600
  and not forwarded, with pins on or off. With pins on, a batch of the
  client's answers is not forwarded while spending is halted, and its
  answers are rebuilt.
- `initialize` capabilities are rebuilt from the members MCP defines;
  `experimental` is dropped.
- A message nested deeper than 64 levels is dropped or answered with an
  error; a stdio server can no longer stop the proxy with one.
- The pin rollback record is kept per upstream; an unreadable record stops
  startup; pin files and the record are 0600 also over an existing file.
- Breaking: depends on `twzrd-x402-gate` 0.30.0 (was 0.29.0). A payment offer
  off Solana whose `maxTimeoutSeconds` is missing, invalid or over 300 seconds
  is now refused at layer 6 with `max_validity_window_refused`, before
  anything is signed, so a seller off Solana that omits `maxTimeoutSeconds` can
  no longer be paid. The one exception is a Circle Gateway batching offer with
  scheme `exact` that signs EIP-3009: it keeps the gate's 8-day rule, as in
  0.29.0, and may omit the window. 0.29.0 signed any such offer, so a seller
  could hold the signed authorization for as long as it asked.
  Known limit, for 0.2.1: offer selection does not look at the window, so a
  cheaper offer with too long a window refuses the whole call (nothing
  signed) even when another listed offer would be accepted.
- Test vectors in `test/vectors/mcp-tool-pins-v1.json`;
  `npm run demo:rug-pull`.
## 0.1.3 (2026-12-04)

Security fix. Upgrade from 0.1.2.

- Over MCP, the payment terms of a paid tool call are read only from the
  answer to that call's own JSON-RPC id, on the first try and on the paid
  retry.

## 0.1.2 (2026-11-30)

Depends on `twzrd-x402-gate` 0.29.0 (was 0.26.0, now deprecated under
GHSA-6cqg-vwmj-qw2v), so the `"overrides"` workaround is no longer needed.

- The duplicate-purchase key is computed from the request as sent: a URL
  fragment, a GET or HEAD body (neither is ever sent) and whitespace around
  `Idempotency-Key` (trimmed on the way out) no longer make an identical
  purchase look new. A non-string MCP `twzrd/idempotency-key` now names a
  purchase instead of being dropped.
- A clock stepped back never opens the dedupe window. The window restarts
  when the step is seen and holds for one window from then. (Earlier
  pre-release behaviour let a step back larger than the window pay again.)
- The `payment_unresolved` line written on restart carries the orphaned
  purchase's `dedupeKey`.
- A purchase is paid at most once inside the dedupe window. Each paid call
  is hashed (method, full URL, request body, `Idempotency-Key` header,
  recipient, chain, asset, amount); an identical one whose payment left in
  the last 60 seconds is refused at layer 4 with `duplicate_purchase` and
  nothing signed. The window runs from the end of the paid call, and an
  identical call is refused for as long as one is in flight. Over MCP a
  `tools/call` is keyed on tool name and arguments, not the JSON-RPC id;
  `params._meta["twzrd/idempotency-key"]` names a new purchase. Identical calls in flight together pay once, and a restart
  rebuilds the window from the decision ledger. A call that paid nothing
  does not count. Behaviour change: an agent that buys the same URL twice a
  minute on purpose must now send a new `Idempotency-Key`, or the operator
  sets `serve --dedupe-window off` (`dedupeWindowSeconds: 0`).
- The outcome line of a call that signed a payment carries `responseSha256`,
  the SHA-256 of the bytes the payment bought, and the `pending` and
  outcome lines carry `dedupeKey`. Both are optional members; existing
  ledgers verify unchanged.
- `trustScreen: "off"` (optional mandate member; `init --trust-screen off`)
  makes no trust lookup: the runtime skips the preflight and the gate's
  wash lookup. (With `requireMerkleInclusion` set, receipt inclusion proofs
  are still fetched from the receipt log, which defaults to the intel host.) It needs `minTrustScore` 0. The
  chain and counterparty lists, caps and 402 checks still apply. A mandate
  without the member is "required", and its signed bytes are unchanged.

## 0.1.1 (2026-11-18)

Security: depends on `twzrd-x402-gate` 0.26.0. 0.1.0 pinned 0.24.0, which is
inside GHSA-c6g3-6gf7-qc37 and GHSA-c7fj-pv9m-pjq4 (high) and is deprecated
on npm. The mandate's own code is unchanged since 0.1.0; the gate's CHANGELOG
(0.25.0 to 0.26.0) lists what changes underneath.

## 0.1.0 (2026-11-17)

First release.

- `twzrd.mandate.v1`: a signed spend mandate with three issuer modes
  (`human-operator`, `self-mandated`, `ephemeral-session`). An expired,
  edited, unsigned or malformed mandate stops the runtime.
- `mandate init`, `self-issue`, `session`, `verify`.
- `mandate serve`: a loopback sidecar with an MCP proxy (`/mcp`, and
  `mcp-stdio`), a governed paid-HTTP route (`/pay/<url>` and plain-http
  `HTTP_PROXY`), an OpenAI-compatible metered route (`/v1/*`), and a
  control API (`/health`, `/mandate/status`, `/mandate/ledger`,
  `/mandate/heartbeat`, `/mandate/kill`, `/mandate/resume`).
- Six pre-sign refusal layers, each proven with zero signatures by
  `mandate verify-breakers`.
- x402 exact-amount USDC settlement on Solana and Base through a pay module
  the operator supplies; the package holds no key.
- V7 receipt verification under the pinned key, and receipt-log inclusion,
  after a paid call when the mandate requires them.
- A hash-chained decision ledger and a signed heartbeat
  (`twzrd.mandate.heartbeat.v1`).

Hardened before release, after an internal security review:

- The signed amount is always the recorded spend; a settlement report that
  differs from it pauses spending instead of lowering the recorded spend.
- The spend and a `pending` decision line are written to disk before a
  payment leaves; a payment whose process died is recorded and pauses
  spending at the next start (`payment_unresolved`).
- A violation pause lasts until the mandate expires, or until `resume`.
- Receipts older than 900 seconds, or already accepted once, are refused;
  a wallet in the request's query string no longer counts as a subject.
- The MCP proxy forwards the message it parsed and refuses keys that a
  case-insensitive decoder could read differently.
- The `/v1` meter answers only the sidecar (per-start token) and does not
  start without `inference` in `allowedTools`.
- Pinning an operator issuer turns self-signed mandates off unless
  `--allow-self-mandate` is given.
- Response bodies are capped while they stream, not after.
- An agent's own `Authorization: Payment` header is dropped.
- A ledger that no longer contains the head the last heartbeat signed is
  refused on start.
- `mandate kill` and `resume` follow `killswitchDir` only from a mandate
  whose signature verifies, and `kill` always tells the sidecar too.
- A target URL with credentials is refused; URLs in ledger error text are
  cut to scheme, host and path.

Not in this release: MPP settlement (an MPP challenge is refused), and any
run against a funded wallet. See "Limits of 0.1.0" in the README.
