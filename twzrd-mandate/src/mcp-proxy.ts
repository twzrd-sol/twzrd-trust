/**
 * The MCP side of the sidecar: a proxy in front of any upstream MCP server
 * (Streamable HTTP, or a stdio server the sidecar starts) that sends every
 * `tools/call` through the mandate.
 *
 * Everything that is not a `tools/call` passes through unchanged, so the
 * agent sees the upstream's own tool list and session. A `tools/call` for
 * tool `X` is the mandate tool `mcp:X`. It is refused before it is sent
 * unless `mcp:X` is on the allow-list, and a payment it asks for goes
 * through the same pipeline as an HTTP 402, whichever way the upstream asks:
 *
 *   an HTTP 402 answer to the POST, or
 *   the x402 MCP transport: a tool result with `isError: true` that carries
 *   the PaymentRequired object, paid by resending the call with
 *   `_meta["x402/payment"]`, settled in `_meta["x402/payment-response"]`.
 *
 * With tool pins (`McpGatewayOptions.pins`, `serve --mcp-tool-pins`) the
 * proxy also reads initialize, tools/list and the server-sent stream before
 * forwarding them: only pinned, unchanged tools reach the client. See tool-pins.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type http from "node:http";
import readline from "node:readline";
import { Readable } from "node:stream";
import { strictBase64ToUtf8 } from "./challenge.js";
import { BodyTooLargeError, flatHeaders, readRequestBody, writeJson } from "./http-proxy.js";
import type { DecisionRecord } from "./ledger.js";
import { type CallResult, type MandateRuntime, MAX_BODY_BYTES, type Refusal, readCapped } from "./runtime.js";
import { MCP_PROTOCOL_VERSIONS, type PinDecision, type PinGate, type PinGateOptions, type PinRefusal, createPinGate } from "./tool-pins.js";

/**
 * The upstream's initialize protocolVersion, as a value safe to echo in the
 * mcp-protocol-version header: a published version with pins on, a printable
 * token of at most 64 characters with pins off. Anything else is not echoed.
 */
function protocolHeaderOf(version: unknown, pinned: boolean): string | null {
  if (typeof version !== "string") return null;
  if (pinned) return MCP_PROTOCOL_VERSIONS.includes(version) ? version : null;
  return /^[\x21-\x7e]{1,64}$/.test(version) ? version : null;
}

export type JsonRpcMessage = Record<string, unknown>;

export const MCP_PAYMENT_META = "x402/payment";
export const MCP_PAYMENT_RESPONSE_META = "x402/payment-response";
/** The stand-in target URL of a stdio upstream, for the ledger. It is never fetched. */
export const STDIO_TARGET_URL = "http://stdio.mandate.invalid/mcp";
/** Client headers an MCP proxy forwards upstream. Everything else stays behind. */
const FORWARD_CLIENT_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "authorization", "last-event-id"];
const DROP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "upgrade", "trailer"]);

export interface McpUpstream {
  kind: "http" | "stdio";
  /** The URL a call is recorded against. */
  targetUrl: string;
  /** One HTTP-shaped exchange with the upstream: POST a JSON-RPC message, get its answer. */
  fetch: typeof fetch;
  /** Messages the upstream sends that answer no request (stdio upstreams only). */
  onMessage?: (message: JsonRpcMessage) => void;
  close(): void;
}

const ENVELOPE_KEYS = ["jsonrpc", "id", "method", "params", "result", "error"];
const PARAMS_KEYS = ["name", "arguments", "_meta"];

function fold(key: string): string {
  // NFKC maps U+017F (long s) to "s" and U+212A (Kelvin) to "K", as Go's case-insensitive field match does.
  return key.normalize("NFKC").toLowerCase();
}

/**
 * Two keys in one object (at any depth) that fold to the same name. Some MCP
 * servers decode field names case-insensitively and keep the last match; the
 * proxy decides on exact keys, so a message that could be read two ways is
 * refused. Returns the offending key, or null.
 */
export function ambiguousKey(message: unknown, depth = 0): string | null {
  if (depth > 64) return "(nested too deeply)";
  if (Array.isArray(message)) {
    for (const item of message) {
      const bad = ambiguousKey(item, depth + 1);
      if (bad !== null) return bad;
    }
    return null;
  }
  if (!isObject(message)) return null;
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(message)) {
    const folded = fold(key);
    if (seen.has(folded)) return key;
    seen.add(folded);
    const bad = ambiguousKey(value, depth + 1);
    if (bad !== null) return bad;
  }
  return null;
}

function nonCanonicalKey(obj: Record<string, unknown>, canonical: readonly string[]): string | null {
  for (const key of Object.keys(obj)) {
    const match = canonical.find((c) => fold(c) === fold(key));
    if (match !== undefined && match !== key) return key;
  }
  return null;
}

/**
 * The first key in a JSON-RPC message (or batch) that an upstream could read
 * differently from this proxy, or null: a case-folding collision anywhere, or
 * an envelope or params key spelled in another case (`"Method"`, `"Name"`,
 * `"argument\u017f"`).
 */
export function unsafeMessageKey(message: unknown): string | null {
  const collision = ambiguousKey(message);
  if (collision !== null) return collision;
  for (const m of Array.isArray(message) ? message : [message]) {
    if (!isObject(m)) continue;
    const top = nonCanonicalKey(m, ENVELOPE_KEYS);
    if (top !== null) return top;
    if (isObject(m.params)) {
      const inner = nonCanonicalKey(m.params, PARAMS_KEYS);
      if (inner !== null) return inner;
    }
  }
  return null;
}

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Whether a client's tools/call _meta could carry a payment: a present _meta that is not a
 * plain object (MCP defines it as one), an x402-folding key on top, or a prototype key anywhere.
 * The depth bound matters only to direct callers: the proxy refuses a message nested past 64
 * levels before it gets here.
 */
export function metaCarriesPayment(meta: unknown): boolean {
  if (meta === undefined) return false;
  if (!isObject(meta)) return true;
  if (Object.keys(meta).some((k) => k.normalize("NFKC").toLowerCase().trim().startsWith("x402"))) return true;
  const stack: Array<[unknown, number]> = [[meta, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (value === null || typeof value !== "object") continue;
    if (depth > MAX_MESSAGE_DEPTH) return true;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PROTOTYPE_KEYS.has(k)) return true;
      stack.push([v, depth + 1]);
    }
  }
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** How deep an upstream message may nest before it is dropped (the rebuild and the writers recurse). */
const MAX_MESSAGE_DEPTH = 64;

/** Whether a parsed JSON value nests deeper than max. Iterative, so a hostile value cannot exhaust the stack here. */
export function nestedDeeperThan(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop() as [unknown, number];
    if (v === null || typeof v !== "object") continue;
    if (d >= max) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v)) if (child !== null && typeof child === "object") stack.push([child, d + 1]);
  }
  return false;
}

/** How long a buffered upstream exchange may take with pins on. */
const UPSTREAM_TIMEOUT_MS = 120_000;

/** Two JSON-RPC ids are the same request's: equal strings or equal numbers. */
function sameId(a: unknown, b: unknown): boolean {
  return (typeof a === "string" || typeof a === "number") && a === b;
}

/** An upstream message that answers a request: no method, and a result or an error. */
function isAnswer(m: JsonRpcMessage): boolean {
  return typeof m.method !== "string" && (m.result !== undefined || m.error !== undefined);
}

/**
 * With pins on, a message from the upstream reaches the client only rebuilt.
 * One that carries a method (a notification or a server request) keeps its
 * JSON-RPC members and nothing else; anything else (an answer the client did
 * not ask this exchange for) is null and is dropped.
 */
function serverMessageOf(m: JsonRpcMessage): JsonRpcMessage | null {
  if (typeof m.method !== "string") return null;
  if (nestedDeeperThan(m.params, MAX_MESSAGE_DEPTH)) return null;
  return {
    jsonrpc: "2.0",
    ...(typeof m.id === "string" || typeof m.id === "number" ? { id: m.id } : {}),
    method: m.method,
    ...(m.params !== undefined ? { params: m.params } : {}),
  };
}

/** An upstream answer rebuilt under the client's id: its error, or else its result, never both. */
function answerOf(m: JsonRpcMessage, id: unknown, fixedError?: string): JsonRpcMessage {
  if (nestedDeeperThan(m.result, MAX_MESSAGE_DEPTH) || nestedDeeperThan(m.error, MAX_MESSAGE_DEPTH)) {
    return rpcError(id, -32603, "the MCP upstream's answer is nested too deeply to forward");
  }
  if (m.error !== undefined) {
    const e = isObject(m.error) ? m.error : {};
    const code = typeof e.code === "number" && Number.isInteger(e.code) ? e.code : -32603;
    if (fixedError !== undefined) return rpcError(id, code, fixedError);
    return { jsonrpc: "2.0", id: id ?? null, error: { code, message: typeof e.message === "string" ? e.message : "error", ...(e.data !== undefined ? { data: e.data } : {}) } };
  }
  return { jsonrpc: "2.0", id: id ?? null, result: m.result };
}

/** Messages as one HTTP body: plain JSON for one, an SSE stream for several. */
function encodeMessages(messages: JsonRpcMessage[]): { type: string; body: Buffer } {
  if (messages.length === 1) return { type: "application/json", body: Buffer.from(JSON.stringify(messages[0]), "utf8") };
  return { type: "text/event-stream", body: Buffer.from(messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(""), "utf8") };
}

/** An upstream MCP server reached over Streamable HTTP. `headers` are added to every request (an upstream API key, say). */
export function createHttpUpstream(url: string, opts: { fetch?: typeof fetch; headers?: Record<string, string> } = {}): McpUpstream {
  const target = new URL(url);
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("the MCP upstream must be an http or https URL");
  const inner: typeof fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return {
    kind: "http",
    targetUrl: target.href,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(opts.headers ?? {})) headers.set(key, value);
      return inner(input, { ...init, headers });
    },
    close(): void {},
  };
}

/**
 * An upstream MCP server run as a child process speaking JSON-RPC over
 * stdio. Requests are matched to answers by id; the ids the child sees are
 * the proxy's own, so two clients cannot collide.
 */
export function createStdioUpstream(command: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): McpUpstream {
  const child: ChildProcess = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], env: opts.env ?? process.env });
  const pending = new Map<number, { resolve: (m: JsonRpcMessage) => void; reject: (e: Error) => void; id: unknown; timer: NodeJS.Timeout }>();
  let nextId = 1;
  let closed = false;
  let exitError: Error | null = null;
  const failAll = (err: Error): void => {
    exitError = err;
    for (const [key, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      pending.delete(key);
    }
  };
  child.on("error", (err) => failAll(new Error(`the MCP server process could not be started: ${err.message}`)));
  child.on("exit", (code) => failAll(new Error(`the MCP server process exited (${code ?? "signal"})`)));
  const upstream: McpUpstream = {
    kind: "stdio",
    targetUrl: STDIO_TARGET_URL,
    fetch: async (_input, init) => {
      if (exitError) throw exitError;
      const text = typeof init?.body === "string" ? init.body : Buffer.from((init?.body ?? "") as Uint8Array).toString("utf8");
      const message = JSON.parse(text) as JsonRpcMessage;
      const stdin = child.stdin;
      if (!stdin || closed) throw new Error("the MCP server process is closed");
      if (message.id === undefined || message.id === null || typeof message.method !== "string") {
        // A notification, or the client's answer to a server request: nothing to wait for.
        stdin.write(`${JSON.stringify(message)}\n`);
        return new Response(null, { status: 202 });
      }
      const internal = nextId++;
      const answer = new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(internal);
          reject(new Error("the MCP server process did not answer in time"));
        }, opts.timeoutMs ?? 120_000);
        pending.set(internal, { resolve, reject, id: message.id, timer });
      });
      stdin.write(`${JSON.stringify({ ...message, id: internal })}\n`);
      const reply = await answer;
      return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    },
    close(): void {
      closed = true;
      child.kill();
    },
  };
  const lines = readline.createInterface({ input: child.stdout as NodeJS.ReadableStream });
  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return; // not protocol output
    }
    if (!isObject(message)) return;
    const waiter = typeof message.id === "number" && message.method === undefined ? pending.get(message.id) : undefined;
    // A message nested past the limit is not handed to anything that recurses over it.
    const tooDeep = nestedDeeperThan(message, MAX_MESSAGE_DEPTH + 2);
    if (waiter) {
      pending.delete(message.id as number);
      clearTimeout(waiter.timer);
      waiter.resolve(tooDeep ? rpcError(waiter.id, -32603, "the MCP server's answer is nested too deeply") : { ...message, id: waiter.id });
      return;
    }
    if (tooDeep) return;
    try {
      upstream.onMessage?.(message);
    } catch {
      // one bad server message must not stop the proxy
    }
  });
  return upstream;
}

/** The JSON-RPC answer in an upstream reply, from a JSON body or an SSE stream. */
export function readReply(headers: Headers, bytes: Uint8Array, forRequest?: { id: unknown }): { message: JsonRpcMessage; only: boolean } | null {
  // With forRequest, only the answer to that request's id counts: an answer to another id is never read as this one.
  const mine = (m: JsonRpcMessage): boolean => forRequest === undefined || sameId(m.id, forRequest.id);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const type = (headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("text/event-stream")) {
    const events: JsonRpcMessage[] = [];
    for (const data of sseDataOf(text)) {
      try {
        const parsed: unknown = JSON.parse(data);
        if (isObject(parsed)) events.push(parsed);
      } catch {
        // an event that is not JSON is not a JSON-RPC message
      }
    }
    const answer = events.find((e) => e.method === undefined && (e.result !== undefined || e.error !== undefined) && mine(e));
    return answer ? { message: answer, only: events.length === 1 } : null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    // Only an answer counts (no method, a result or an error), as in an event stream.
    return isObject(parsed) && parsed.method === undefined && (parsed.result !== undefined || parsed.error !== undefined) && mine(parsed)
      ? { message: parsed, only: true }
      : null;
  } catch {
    return null;
  }
}

/** Every JSON-RPC message in an upstream reply, in order: one for a JSON body, each JSON event of an SSE stream. Null when the body is neither. */
export function readAllMessages(headers: Headers, bytes: Uint8Array): JsonRpcMessage[] | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if ((headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    const events: JsonRpcMessage[] = [];
    for (const data of sseDataOf(text)) {
      try {
        const parsed: unknown = JSON.parse(data);
        if (isObject(parsed)) events.push(parsed);
      } catch {
        // an event that is not JSON is not a JSON-RPC message
      }
    }
    return events;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? [parsed] : null;
  } catch {
    return null;
  }
}

/** The data of each event in an SSE text. Lines end at CRLF, LF or a lone CR, as the SSE spec reads them. */
function sseDataOf(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n\n")
    .map(sseData)
    .filter((d) => d.length > 0);
}

/** The data lines of one event block whose line ends are already LF. */
function sseData(block: string): string {
  return block
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).replace(/^ /, ""))
    .join("\n");
}

/**
 * Initialize an upstream and read every page of its tool list, with no gate
 * in between: what `mandate pin` shows the operator to approve.
 */
export async function snapshotMcpTools(upstream: McpUpstream, opts: { maxPages?: number } = {}): Promise<{ instructions: unknown; serverInfo: unknown; tools: unknown[] }> {
  const session: Record<string, string> = {};
  const send = async (message: JsonRpcMessage): Promise<unknown> => {
    const raw = await upstream.fetch(upstream.targetUrl, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...session },
      body: Buffer.from(JSON.stringify(message)),
      redirect: "manual",
    });
    const bytes = await readCapped(raw, MAX_BODY_BYTES);
    const sessionId = raw.headers.get("mcp-session-id");
    if (sessionId !== null) session["mcp-session-id"] = sessionId;
    if (message.id === undefined) return null;
    if (!raw.ok) throw new Error(`the MCP upstream answered ${raw.status} to ${String(message.method)}`);
    const answer = (readAllMessages(raw.headers, bytes) ?? []).find((m) => m.method === undefined && m.id === message.id);
    if (answer === undefined) throw new Error(`the MCP upstream sent no answer to ${String(message.method)}`);
    if (answer.error !== undefined) throw new Error(`the MCP upstream answered ${String(message.method)} with an error`);
    return answer.result;
  };
  const init = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "twzrd-mandate-pin", version: "0" } } });
  const header = protocolHeaderOf(isObject(init) ? init.protocolVersion : undefined, true);
  if (header !== null) session["mcp-protocol-version"] = header;
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const tools: unknown[] = [];
  let cursor: string | undefined;
  const maxPages = opts.maxPages ?? MAX_LIST_PAGES;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await send({ jsonrpc: "2.0", id: 2 + page, method: "tools/list", ...(cursor !== undefined ? { params: { cursor } } : {}) });
    if (!isObject(result) || !Array.isArray(result.tools)) throw new Error("the MCP upstream's tools/list result has no tools array");
    tools.push(...result.tools);
    if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
      return { instructions: isObject(init) ? init.instructions : undefined, serverInfo: isObject(init) ? init.serverInfo : undefined, tools };
    }
    cursor = result.nextCursor;
  }
  throw new Error(`the MCP upstream's tool list has more than ${maxPages} pages`);
}

/** The PaymentRequired object of a tool result that asks for payment (x402 MCP transport), or null. */
export function paymentRequiredOf(result: unknown): Record<string, unknown> | null {
  if (!isObject(result) || result.isError !== true) return null;
  const looksRight = (doc: unknown): doc is Record<string, unknown> => isObject(doc) && Array.isArray(doc.accepts) && doc.x402Version !== undefined;
  if (looksRight(result.structuredContent)) return result.structuredContent;
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  if (isObject(first) && typeof first.text === "string") {
    try {
      const doc: unknown = JSON.parse(first.text);
      if (looksRight(doc)) return doc;
    } catch {
      // an ordinary tool error
    }
  }
  return null;
}

/**
 * Carry the x402 MCP transport over the HTTP 402 exchange the mandate
 * pipeline speaks: a payment-required tool result becomes a 402, a payment
 * header becomes `_meta["x402/payment"]`, and the settlement in
 * `_meta["x402/payment-response"]` becomes a `PAYMENT-RESPONSE` header.
 */
export function x402McpTransport(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    let body = await request.text();
    const payment = headers.get("payment-signature") ?? headers.get("x-payment");
    if (payment !== null) {
      const decoded = strictBase64ToUtf8(payment);
      let payload: unknown;
      let message: unknown;
      try {
        payload = decoded === null ? undefined : JSON.parse(decoded);
        message = JSON.parse(body);
      } catch {
        payload = undefined;
      }
      if (!isObject(payload) || !isObject(message)) throw new Error("the payment could not be carried in an MCP request");
      const params = isObject(message.params) ? message.params : {};
      const meta = isObject(params._meta) ? params._meta : {};
      body = JSON.stringify({ ...message, params: { ...params, _meta: { ...meta, [MCP_PAYMENT_META]: payload } } });
      headers.delete("payment-signature");
      headers.delete("x-payment");
    }
    const resp = await inner(request.url, { method: request.method, headers, body, redirect: "manual", signal: request.signal });
    if (!resp.ok) return resp;
    const bytes = await readCapped(resp, MAX_BODY_BYTES);
    const out = new Headers(resp.headers);
    out.delete("content-length");
    out.delete("content-encoding");
    let requestId: unknown;
    try {
      requestId = (JSON.parse(body) as JsonRpcMessage).id;
    } catch {
      requestId = undefined;
    }
    // The payment terms are read only from the answer to this call's own id, on the first try and on the paid retry.
    const reply = readReply(resp.headers, bytes, { id: requestId });
    if (reply === null) return new Response(bytes, { status: resp.status, headers: out });
    const result = reply.message.result;
    const required = paymentRequiredOf(result);
    if (required !== null) {
      const json = JSON.stringify(required);
      const challenge = new Headers({ "content-type": "application/json" });
      // x402 v2 payers read the challenge from the header; v1 payers read the body.
      if (typeof required.x402Version === "number" && required.x402Version >= 2) {
        challenge.set("payment-required", Buffer.from(json, "utf8").toString("base64"));
      }
      return new Response(json, { status: 402, headers: challenge });
    }
    const settled = isObject(result) && isObject(result._meta) ? result._meta[MCP_PAYMENT_RESPONSE_META] : undefined;
    if (isObject(settled)) out.set("payment-response", Buffer.from(JSON.stringify(settled), "utf8").toString("base64"));
    if (reply.only) {
      // One answer and nothing else in the stream: hand it on as plain JSON so the receipt in it can be read.
      out.set("content-type", "application/json");
      return new Response(JSON.stringify(reply.message), { status: resp.status, headers: out });
    }
    return new Response(bytes, { status: resp.status, headers: out });
  };
}

function rpcError(id: unknown, code: number, message: string, data?: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/** A mandate refusal as a tool result: the form an agent's model reads and can act on. */
export function refusalToolResult(id: unknown, result: CallResult): JsonRpcMessage {
  const code = result.record.code ?? "refused";
  const paid = result.signatures > 0;
  const head =
    result.outcome === "refused"
      ? `TWZRD mandate refused this tool call before any payment was signed (${code}).`
      : result.outcome === "violation"
        ? `TWZRD mandate stopped this tool call after a payment was sent (${code}); spending is paused.`
        : `TWZRD mandate could not complete this tool call (${code}).`;
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result: {
      isError: true,
      content: [{ type: "text", text: `${head} ${result.record.detail ?? ""}`.trim() }],
      structuredContent: {
        twzrd_mandate: {
          outcome: result.outcome,
          layer: result.refusal?.layer ?? null,
          code,
          detail: result.record.detail,
          signatures: result.signatures,
          paid,
          quotedUsd: result.quotedUsd,
          settledUsd: result.settledUsd,
          ledgerSeq: result.record.seq,
          mandateId: result.record.mandateId,
        },
      },
    },
  };
}

function haltError(id: unknown, refusal: Refusal): JsonRpcMessage {
  return rpcError(id, -32001, `TWZRD mandate: ${refusal.code}. ${refusal.detail}`, { twzrd_mandate: refusal });
}

export interface McpGateway {
  /** Serve one HTTP request to the proxy's `/mcp` endpoint. */
  handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  /** Handle one client message (stdio wrapper). Resolves to the answer, or null when there is none. */
  handleMessage(message: JsonRpcMessage): Promise<JsonRpcMessage | null>;
  /**
   * Where messages the upstream sends on its own (a notification, a server
   * request) go: the stdio wrapper writes them to its client. Used only while
   * tool pins are on; without pins a stdio upstream's own messages are dropped, as in 0.1.x.
   */
  onServerMessage(listener: (message: JsonRpcMessage) => void): void;
  close(): void;
}

export interface McpGatewayOptions {
  /** MCP tool pinning (needs a runtime). Without it the proxy behaves exactly as 0.1.x. */
  pins?: PinGateOptions;
  /** Clock for pin expiry and listing age. Default Date.now. */
  now?: () => number;
}

const LIST_CHANGED = "notifications/tools/list_changed";
const MAX_LIST_PAGES = 100;

function firstListPage(message: JsonRpcMessage): boolean {
  return !(isObject(message.params) && message.params.cursor !== undefined);
}

function pinRpcError(id: unknown, refusal: PinRefusal): JsonRpcMessage {
  return rpcError(id, -32001, `TWZRD mandate: ${refusal.code}. ${refusal.detail}`, { twzrd_mandate: { outcome: "refused", layer: 3, code: refusal.code, detail: refusal.detail } });
}

/** A tool-pin refusal of a tools/call, in the same shape as every other mandate refusal. */
function pinRefusalResult(id: unknown, refusal: PinRefusal, record: DecisionRecord): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result: {
      isError: true,
      content: [{ type: "text", text: `TWZRD mandate refused this tool call before it was sent (${refusal.code}). ${refusal.detail}` }],
      structuredContent: {
        twzrd_mandate: {
          outcome: "refused",
          layer: 3,
          code: refusal.code,
          detail: refusal.detail,
          signatures: 0,
          paid: false,
          quotedUsd: null,
          settledUsd: null,
          ledgerSeq: record.seq,
          mandateId: record.mandateId,
        },
      },
    },
  };
}

/**
 * Build the proxy. With `runtime` null it is a plain bridge: nothing is
 * checked here, because the upstream is itself a mandate sidecar.
 */
export function createMcpGateway(runtime: MandateRuntime | null, upstream: McpUpstream, opts: McpGatewayOptions = {}): McpGateway {
  const baseTransport = x402McpTransport(upstream.fetch);
  let transport: typeof fetch = baseTransport;
  // The stdio wrapper is one client with one session.
  const session: Record<string, string> = {};
  if (opts.pins !== undefined && runtime === null) throw new Error("MCP tool pins need a mandate runtime");
  const gate: PinGate | null = runtime !== null && opts.pins !== undefined ? createPinGate(opts.pins, (d) => void recordPin(d), opts.now) : null;
  let listener: ((message: JsonRpcMessage) => void) | null = null;

  function recordPin(d: PinDecision): DecisionRecord {
    return (runtime as MandateRuntime).record({
      outcome: d.outcome,
      layer: d.outcome === "refused" ? 3 : null,
      code: d.code,
      tool: d.tool,
      target: upstream.targetUrl,
      payTo: null,
      quotedUsd: null,
      settledUsd: null,
      signatures: 0,
      receipt: null,
      inclusion: null,
      detail: d.detail,
      ...(d.pinSha256 !== undefined ? { pinSha256: d.pinSha256 } : {}),
      ...(d.seenSha256 !== undefined ? { seenSha256: d.seenSha256 } : {}),
      ...(d.toolNameSha256 !== undefined ? { toolNameSha256: d.toolNameSha256 } : {}),
    });
  }

  /** A message the upstream sent that answers nothing the gate asked: only list_changed matters to the gate. */
  function observe(message: JsonRpcMessage): void {
    if (gate !== null && message.method === LIST_CHANGED) gate.listChanged();
  }
  /** A message the upstream sent on its own (stdio, or riding in a reply): forwarded only if it carries a method, and rebuilt. */
  function fromServer(message: JsonRpcMessage): void {
    const rebuilt = serverMessageOf(message);
    if (rebuilt === null) return; // an answer to nothing this exchange asked: dropped
    observe(rebuilt);
    listener?.(rebuilt);
  }
  if (gate !== null && upstream.kind === "stdio") upstream.onMessage = fromServer;
  if (gate !== null) transport = pinnedCallTransport(baseTransport);

  /**
   * The tools/call transport with pins on. The reply is cleaned here, before
   * the runtime hashes it, so the response hash on the ledger is of the bytes the
   * client gets (the payment terms were already read, from this call's own answer
   * only, by x402McpTransport underneath): one answer, to this call's id, plus rebuilt messages that carry
   * a method (a list_changed among them is seen). Answers to other ids are dropped.
   */
  function pinnedCallTransport(inner: typeof fetch): typeof fetch {
    return async (input, init) => {
      const resp = await inner(input, init);
      if (resp.status === 402) return resp; // the payment challenge, read by the runtime itself
      let requestId: unknown;
      try {
        const raw = init?.body;
        const text = typeof raw === "string" ? raw : Buffer.from((raw ?? "") as Uint8Array).toString("utf8");
        requestId = (JSON.parse(text) as JsonRpcMessage).id;
      } catch {
        requestId = undefined;
      }
      const headers = new Headers(resp.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      const reply = (status: number, messages: JsonRpcMessage[]): Response => {
        const { type, body } = encodeMessages(messages);
        headers.set("content-type", type);
        return new Response(body, { status, headers });
      };
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return reply(resp.status, [rpcError(requestId, -32002, `the MCP upstream answered ${resp.status}`)]);
      }
      const bytes = await readCapped(resp, MAX_BODY_BYTES);
      const messages = bytes.length > 0 ? readAllMessages(resp.headers, bytes) : [];
      if (messages === null) return reply(200, [rpcError(requestId, -32002, "the MCP upstream's reply to tools/call is not a JSON-RPC message")]);
      const kept: JsonRpcMessage[] = [];
      let answered = false;
      for (const m of messages) {
        const rebuilt = serverMessageOf(m);
        if (rebuilt !== null) {
          observe(rebuilt);
          kept.push(rebuilt);
        } else if (!answered && isAnswer(m) && sameId(m.id, requestId)) {
          answered = true;
          kept.push(answerOf(m, requestId));
        }
      }
      if (!answered) kept.push(rpcError(requestId, -32002, "the MCP upstream's reply carries no answer to this tools/call"));
      return reply(resp.status, kept);
    };
  }

  function deniedMethod(method: unknown): boolean {
    return gate !== null && gate.denyPromptsResources && typeof method === "string" && /^(prompts|resources)\//.test(method);
  }
  function denial(id: unknown): JsonRpcMessage {
    const record = recordPin({ outcome: "refused", code: "mcp_prompts_resources_denied", tool: null, detail: "prompts/* and resources/* are refused while tool pins are on" });
    return rpcError(id, -32001, "TWZRD mandate: mcp_prompts_resources_denied. prompts/* and resources/* are refused while tool pins are on (--mcp-deny-prompts-resources)", {
      twzrd_mandate: { outcome: "refused", layer: 3, code: "mcp_prompts_resources_denied", signatures: 0, ledgerSeq: record.seq, mandateId: record.mandateId },
    });
  }

  /** The gate's own tools/list, every page, gated and not forwarded: for a call made with no fresh listing. */
  async function selfList(headers: Record<string, string>): Promise<void> {
    const g = gate as PinGate;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const token = g.beginPage(page === 0);
      const id = `twzrd-mandate-pin-list-${page}`;
      let messages: JsonRpcMessage[] | null;
      try {
        const raw = await upstream.fetch(upstream.targetUrl, {
          method: "POST",
          headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", ...(cursor !== undefined ? { params: { cursor } } : {}) })),
          redirect: "manual",
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        const bytes = await readCapped(raw, MAX_BODY_BYTES);
        messages = raw.ok ? readAllMessages(raw.headers, bytes) : null;
      } catch (err) {
        g.listUnreadable(`the proxy's own tools/list failed (${(err as Error).message})`);
        return;
      }
      const answer = messages?.find((m) => isAnswer(m) && sameId(m.id, id) && m.result !== undefined && m.error === undefined);
      if (answer === undefined) {
        g.listUnreadable("the proxy's own tools/list got no result");
        for (const m of messages ?? []) if (m.method !== undefined) fromServer(m);
        return;
      }
      const gated = g.listPage(token, answer.result);
      for (const m of messages ?? []) if (m !== answer && m.method !== undefined) fromServer(m);
      if (!gated.ok) return;
      const next = gated.result.nextCursor;
      if (typeof next !== "string") return;
      cursor = next;
    }
    g.listUnreadable(`the listing has more than ${MAX_LIST_PAGES} pages`);
  }

  /** Pin check of a tools/call. A refusal is on the ledger before this returns. */
  async function pinCheck(id: unknown, name: string, headers: Record<string, string>): Promise<JsonRpcMessage | null> {
    if (gate === null || (runtime as MandateRuntime).precheck() !== null) return null;
    let check = gate.checkCall(name);
    if (check.kind === "list") {
      await selfList(headers);
      check = gate.checkCall(name, true);
    }
    if (check.kind !== "refuse") return null;
    const record = recordPin(check.decision);
    return pinRefusalResult(id, check.refusal, record);
  }

  async function callTool(message: JsonRpcMessage, headers: Record<string, string>, body: Uint8Array): Promise<CallResult | JsonRpcMessage> {
    const params = isObject(message.params) ? message.params : {};
    if (typeof message.id !== "string" && typeof message.id !== "number") {
      return rpcError(null, -32600, "a tools/call needs a string or number id");
    }
    if (typeof params.name !== "string" || params.name.length === 0) return rpcError(message.id, -32602, "tools/call needs params.name");
    // Any _meta key that folds to an x402 key (case, NFKC, spaces) counts: an upstream
    // may read keys case-insensitively. A __proto__, constructor or prototype key anywhere
    // in _meta counts too: an upstream that copies _meta with Object.assign would inherit
    // whatever sits under it.
    if (params._meta !== undefined && metaCarriesPayment(params._meta)) {
      // The sidecar is the payer. An agent cannot hand it a payment to forward.
      return rpcError(message.id, -32602, "a tools/call through the mandate proxy must not carry its own payment");
    }
    const pinned = await pinCheck(message.id, params.name, headers);
    if (pinned !== null) return pinned;
    return (runtime as MandateRuntime).call({
      tool: `mcp:${params.name}`,
      url: upstream.targetUrl,
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: headers.accept ?? "application/json, text/event-stream" },
      body,
      transport,
    });
  }

  function forwardHeaders(all: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of FORWARD_CLIENT_HEADERS) {
      const value = all[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  async function passThrough(req: http.IncomingMessage, res: http.ServerResponse, body: Uint8Array | null): Promise<void> {
    const headers = forwardHeaders(flatHeaders(req));
    let resp: Response;
    try {
      resp = await upstream.fetch(upstream.targetUrl, {
        method: req.method ?? "POST",
        headers,
        ...(body !== null ? { body: Buffer.from(body) } : {}),
        redirect: "manual",
      });
    } catch (err) {
      writeJson(res, 502, rpcError(null, -32002, `the MCP upstream could not be reached: ${(err as Error).message}`));
      return;
    }
    const out: Record<string, string> = {};
    resp.headers.forEach((value, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key)) out[key] = value;
    });
    res.writeHead(resp.status, out);
    if (resp.body === null) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(resp.body as never);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  /**
   * The server-sent stream with pins on: read event by event, never piped.
   * Lines end at CRLF, LF or a lone CR, as an SSE client reads them. Each
   * event that carries a method is re-encoded from its parsed message (no
   * upstream bytes are written); list_changed marks the listing stale; an
   * answer is dropped; an event that cannot be read ends the stream and marks
   * the listing stale. A reply that is not an event stream is not handed on.
   */
  async function gatedServerStream(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const g = gate as PinGate;
    let resp: Response;
    try {
      resp = await upstream.fetch(upstream.targetUrl, { method: "GET", headers: forwardHeaders(flatHeaders(req)), redirect: "manual" });
    } catch (err) {
      writeJson(res, 502, rpcError(null, -32002, `the MCP upstream could not be reached: ${(err as Error).message}`));
      return;
    }
    const out: Record<string, string> = {};
    resp.headers.forEach((value, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key) && key !== "content-type") out[key] = value;
    });
    if (!resp.ok || resp.body === null || !(resp.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
      await resp.body?.cancel().catch(() => {});
      res.writeHead(resp.ok ? 502 : resp.status, out);
      res.end();
      return;
    }
    res.writeHead(resp.status, { ...out, "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders(); // upstream comments are not handed on, so nothing else would send the headers yet
    const reader = resp.body.getReader();
    let clientGone = false;
    res.on("close", () => {
      clientGone = true;
      reader.cancel().catch(() => {});
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let carry = ""; // a CR at the end of a chunk may be the first half of a CRLF
    const lost = (why: string): void => {
      if (!clientGone) g.listChanged(why);
      reader.cancel().catch(() => {});
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        let text = carry + (done ? decoder.decode() : decoder.decode(value, { stream: true }));
        carry = "";
        if (!done && text.endsWith("\r")) {
          carry = "\r";
          text = text.slice(0, -1);
        }
        buffer += text.replace(/\r\n?/g, "\n");
        if (buffer.length > MAX_BODY_BYTES) {
          lost("the server stream sent an event over the size limit");
          break;
        }
        let at: number;
        let broken = false;
        while ((at = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = sseData(block);
          if (data.length === 0) continue; // a comment or keep-alive: nothing to hand on
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = undefined;
          }
          if (!isObject(parsed)) {
            lost("the server stream sent an event that is not a JSON-RPC message");
            broken = true;
            break;
          }
          const rebuilt = serverMessageOf(parsed);
          if (rebuilt === null) continue; // an answer on the server stream: dropped
          observe(rebuilt);
          res.write(`event: message\ndata: ${JSON.stringify(rebuilt)}\n\n`);
        }
        if (broken || done) break;
      }
    } catch {
      lost("the server stream could not be read");
    }
    res.end();
  }

  /**
   * What goes back to the client for one exchange with pins on, from every
   * message the upstream sent: the answer to this request's id (gated for
   * tools/list and initialize, always rebuilt), and rebuilt messages that
   * carry a method. Answers to other ids are dropped. Notifications are seen
   * after the answer is gated, so a list_changed in the same reply leaves the
   * listing stale.
   */
  function gatedReply(message: JsonRpcMessage, token: ReturnType<PinGate["beginPage"]> | null, messages: JsonRpcMessage[]): { reply: JsonRpcMessage | null; extras: JsonRpcMessage[] } {
    const g = gate as PinGate;
    const id = message.id;
    const isRequest = typeof message.method === "string" && (typeof id === "string" || typeof id === "number");
    const answer = isRequest ? (messages.find((m) => isAnswer(m) && sameId(m.id, id)) ?? null) : null;
    let reply: JsonRpcMessage | null = null;
    if (isRequest && message.method === "tools/list") {
      if (answer === null || (answer.error !== undefined && answer.result !== undefined) || token === null) {
        reply = pinRpcError(id, g.listUnreadable(answer === null ? "the tools/list reply carries no answer to this request" : "the tools/list answer carries both an error and a result"));
      } else if (answer.error !== undefined) {
        reply = answerOf(answer, id, "the MCP upstream refused tools/list");
      } else {
        const gated = g.listPage(token, answer.result);
        reply = gated.ok ? { jsonrpc: "2.0", id, result: gated.result } : pinRpcError(id, gated.refusal);
      }
    } else if (isRequest && message.method === "initialize") {
      if (answer !== null && answer.error !== undefined && answer.result === undefined) {
        reply = answerOf(answer, id, "the MCP upstream refused initialize");
      } else if (answer === null || answer.error !== undefined) {
        reply = rpcError(id, -32002, "the upstream's initialize answer could not be read, so its instructions cannot be checked");
      } else {
        const gated = g.initialize(answer.result);
        reply = gated.ok ? { jsonrpc: "2.0", id, result: gated.result } : pinRpcError(id, gated.refusal);
      }
    } else if (isRequest) {
      reply = answer !== null ? answerOf(answer, id) : rpcError(id, -32002, "the MCP upstream's reply carries no answer to this request");
    }
    const extras: JsonRpcMessage[] = [];
    for (const m of messages) {
      if (m === answer) continue;
      const rebuilt = serverMessageOf(m);
      if (rebuilt === null) continue;
      observe(rebuilt);
      extras.push(rebuilt);
    }
    return { reply, extras };
  }

  /** The client's answers to server requests (a lone answer or a batch of them): forwarded; nothing the upstream says back is handed on. */
  async function forwardSilently(req: http.IncomingMessage, res: http.ServerResponse, body: Uint8Array): Promise<void> {
    try {
      const resp = await upstream.fetch(upstream.targetUrl, {
        method: "POST",
        headers: forwardHeaders(flatHeaders(req)),
        body: Buffer.from(body),
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      await resp.body?.cancel().catch(() => {});
      res.writeHead(resp.ok ? 202 : resp.status).end();
    } catch {
      res.writeHead(502).end();
    }
  }

  /**
   * One POST exchange with pins on, read whole. Only what gatedReply returns
   * is handed on, re-encoded; a reply that is not 2xx JSON-RPC becomes the
   * proxy's own error, keeping the status and headers (a 401's
   * WWW-Authenticate, a session's 404) but none of the upstream's body.
   */
  async function bufferedExchange(req: http.IncomingMessage, res: http.ServerResponse, message: JsonRpcMessage, body: Uint8Array): Promise<void> {
    const g = gate as PinGate;
    if (typeof message.method !== "string") {
      // A lone answer to a server request: rebuilt like a batch member, never forwarded as it came.
      if (isAnswer(message) && (typeof message.id === "string" || typeof message.id === "number")) {
        await forwardSilently(req, res, new TextEncoder().encode(JSON.stringify(answerOf(message, message.id))));
      } else {
        writeJson(res, 400, rpcError(null, -32600, "the message is neither a request, a notification nor an answer"));
      }
      return;
    }
    const id = message.id;
    const isRequest = typeof id === "string" || typeof id === "number";
    const isList = isRequest && message.method === "tools/list";
    const token = isList ? g.beginPage(firstListPage(message)) : null;
    let resp: Response;
    let bytes: Uint8Array;
    try {
      resp = await upstream.fetch(upstream.targetUrl, {
        method: "POST",
        headers: forwardHeaders(flatHeaders(req)),
        body: Buffer.from(body),
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      bytes = await readCapped(resp, MAX_BODY_BYTES);
    } catch (err) {
      if (isList) writeJson(res, 200, pinRpcError(id, g.listUnreadable(`the listing could not be read (${(err as Error).message})`)));
      else if (isRequest) writeJson(res, 502, rpcError(id, -32002, `the MCP upstream could not be reached: ${(err as Error).message}`));
      else res.writeHead(502).end();
      return;
    }
    const out: Record<string, string> = {};
    resp.headers.forEach((value, key) => {
      if (!DROP_RESPONSE_HEADERS.has(key) && key !== "content-type") out[key] = value;
    });
    const messages = !resp.ok ? null : bytes.length > 0 ? readAllMessages(resp.headers, bytes) : [];
    if (messages === null) {
      const why = resp.ok ? "is not a JSON-RPC message" : `was HTTP ${resp.status}`;
      const status = resp.ok ? 200 : resp.status;
      if (isList) writeJson(res, status, pinRpcError(id, g.listUnreadable(`the upstream's tools/list reply ${why}`)), out);
      else if (isRequest) writeJson(res, status, rpcError(id, -32002, `the MCP upstream's reply ${why}`), out);
      else res.writeHead(resp.ok ? 202 : resp.status, out).end();
      return;
    }
    const { reply, extras } = gatedReply(message, token, messages);
    const all = reply !== null ? [...extras, reply] : extras;
    if (all.length === 0) {
      res.writeHead(202, out).end();
      return;
    }
    const encoded = encodeMessages(all);
    res.writeHead(200, { ...out, "content-type": encoded.type, "content-length": String(encoded.body.length) });
    res.end(encoded.body);
  }

  async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    if (method !== "POST") {
      const halted = runtime?.precheck() ?? null;
      if (halted) {
        writeJson(res, 403, haltError(null, halted));
        return;
      }
      if (upstream.kind === "stdio") {
        // A stdio upstream offers no server-initiated stream and has no session to end.
        if (method === "DELETE") writeJson(res, 200, {});
        else writeJson(res, 405, rpcError(null, -32000, "this MCP proxy offers no server-sent stream"), { allow: "POST, DELETE" });
        return;
      }
      if (gate !== null && method === "GET") {
        await gatedServerStream(req, res);
        return;
      }
      await passThrough(req, res, null);
      return;
    }
    let body: Uint8Array;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      writeJson(res, err instanceof BodyTooLargeError ? 413 : 400, rpcError(null, -32700, (err as Error).message));
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      writeJson(res, 400, rpcError(null, -32700, "the request body is not JSON"));
      return;
    }
    if (runtime !== null) {
      const unsafe = unsafeMessageKey(message);
      if (unsafe !== null) {
        const id = isObject(message) ? (message.id ?? null) : null;
        writeJson(res, 400, rpcError(id, -32600, `the key ${JSON.stringify(unsafe)} could be read two ways; send each key once, in its exact case`));
        return;
      }
      // Forward what was parsed, not the bytes that arrived: the upstream reads the message the proxy decided on.
      body = new TextEncoder().encode(JSON.stringify(message));
      if (Array.isArray(message)) {
        // JSON-RPC has no empty or nested batches; a member that is not an object is no message. Refused here, not forwarded.
        if (message.length === 0 || message.some((m) => !isObject(m))) {
          if (gate !== null) recordPin({ outcome: "refused", code: "mcp_batch_refused", tool: null, detail: "a JSON-RPC batch that is empty or holds a member that is not an object was refused" });
          writeJson(res, 400, rpcError(null, -32600, "a JSON-RPC batch must hold one or more message objects"));
          return;
        }
        if (message.some((m) => isObject(m) && m.method === "tools/call")) {
          const answers = message
            .filter((m): m is JsonRpcMessage => isObject(m) && m.id !== undefined)
            .map((m) => rpcError(m.id, -32600, "a tools/call cannot be sent in a batch through the mandate proxy"));
          writeJson(res, 200, answers);
          return;
        }
        if (gate !== null && message.some((m) => isObject(m) && typeof m.method === "string")) {
          // A batch reply is not gated message by message, so with pins on a batch carries no requests or notifications.
          const record = recordPin({ outcome: "refused", code: "mcp_batch_refused", tool: null, detail: "a JSON-RPC batch was refused while tool pins are on" });
          const answers = message
            .filter((m): m is JsonRpcMessage => isObject(m) && m.id !== undefined && typeof m.method === "string")
            .map((m) => pinRpcError(m.id, { code: "mcp_batch_refused", detail: `a batch cannot carry requests while tool pins are on (ledger ${record.seq})` }));
          if (answers.length === 0) res.writeHead(202).end();
          else writeJson(res, 200, answers);
          return;
        }
        if (gate !== null) {
          // Only the client's answers to server requests are left. Nothing is forwarded while spending is halted,
          // and each answer is rebuilt (an id, and a result or an error) before it goes.
          if (runtime.precheck() !== null) {
            res.writeHead(202).end();
            return;
          }
          const answers = message as JsonRpcMessage[];
          if (!answers.every((m) => isAnswer(m) && (typeof m.id === "string" || typeof m.id === "number"))) {
            recordPin({ outcome: "refused", code: "mcp_batch_refused", tool: null, detail: "a JSON-RPC batch member was neither a request nor an answer" });
            writeJson(res, 400, rpcError(null, -32600, "a JSON-RPC batch member is neither a request nor an answer"));
            return;
          }
          await forwardSilently(req, res, new TextEncoder().encode(JSON.stringify(answers.map((m) => answerOf(m, m.id)))));
          return;
        }
      } else if (isObject(message) && deniedMethod(message.method)) {
        if (message.id === undefined) res.writeHead(202).end();
        else writeJson(res, 200, denial(message.id));
        return;
      } else if (isObject(message) && message.method === "tools/call") {
        const result = await callTool(message, forwardHeaders(flatHeaders(req)), body);
        if (!("outcome" in result)) {
          writeJson(res, 200, result);
          return;
        }
        const call = result as CallResult;
        if (call.delivered) {
          const out: Record<string, string> = {};
          call.headers.forEach((value, key) => {
            out[key] = value;
          });
          out["content-length"] = String(call.body.length);
          res.writeHead(call.status, out);
          res.end(Buffer.from(call.body));
          return;
        }
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        writeJson(res, 200, refusalToolResult(message.id, call), {
          "x-twzrd-mandate": call.outcome,
          "x-twzrd-mandate-seq": String(call.record.seq),
          ...(call.record.code ? { "x-twzrd-mandate-code": call.record.code } : {}),
        });
        return;
      }
      const halted = runtime.precheck();
      if (halted) {
        const id = isObject(message) ? message.id : null;
        if (isObject(message) && message.id === undefined) res.writeHead(202).end();
        else writeJson(res, 200, haltError(id, halted));
        return;
      }
      if (gate !== null && isObject(message)) {
        await bufferedExchange(req, res, message, body);
        return;
      }
    }
    await passThrough(req, res, body);
  }

  async function handleMessage(message: JsonRpcMessage): Promise<JsonRpcMessage | null> {
    if (runtime !== null) {
      const unsafe = unsafeMessageKey(message);
      if (unsafe !== null) {
        return message.id === undefined ? null : rpcError(message.id, -32600, `the key ${JSON.stringify(unsafe)} could be read two ways; send each key once, in its exact case`);
      }
    }
    const body = new TextEncoder().encode(JSON.stringify(message));
    const headers: Record<string, string> = { accept: "application/json, text/event-stream", "content-type": "application/json", ...session };
    const answered = message.id !== undefined && message.id !== null && typeof message.method === "string";
    if (deniedMethod(message.method)) return answered ? denial(message.id) : null;
    const isList = gate !== null && message.method === "tools/list";
    const token = isList ? (gate as PinGate).beginPage(firstListPage(message)) : null;
    let resp: { headers: Headers; body: Uint8Array; ok: boolean; status: number };
    if (runtime !== null && message.method === "tools/call") {
      const result = await callTool(message, headers, body);
      // An id of null still gets its refusal: the client asked and waits on it.
      if (!("outcome" in result)) return answered || message.id === null ? result : null;
      const call = result as CallResult;
      if (!call.delivered) return answered ? refusalToolResult(message.id, call) : null;
      resp = { headers: call.headers, body: call.body, ok: call.status >= 200 && call.status < 300, status: call.status };
    } else {
      const halted = runtime?.precheck() ?? null;
      if (halted) return answered ? haltError(message.id, halted) : null;
      try {
        const raw = await upstream.fetch(upstream.targetUrl, { method: "POST", headers, body: Buffer.from(body), redirect: "manual" });
        resp = { headers: raw.headers, body: await readCapped(raw, MAX_BODY_BYTES), ok: raw.ok, status: raw.status };
      } catch (err) {
        if (isList) {
          const refusal = (gate as PinGate).listUnreadable(`the listing could not be read (${(err as Error).message})`);
          return answered ? pinRpcError(message.id, refusal) : null;
        }
        return answered ? rpcError(message.id, -32002, `the MCP upstream could not be reached: ${(err as Error).message}`) : null;
      }
    }
    const sessionId = resp.headers.get("mcp-session-id");
    if (sessionId !== null) session["mcp-session-id"] = sessionId;
    if (message.method === "initialize" && resp.ok) {
      const reply = readReply(resp.headers, resp.body, { id: message.id });
      const version = reply && isObject(reply.message.result) ? reply.message.result.protocolVersion : undefined;
      const header = protocolHeaderOf(version, gate !== null);
      if (header !== null) session["mcp-protocol-version"] = header;
    }
    if (gate !== null) {
      if (message.method === "tools/call") {
        // The pinned call transport already cleaned this reply: the answer goes back, the rest to the listener.
        const messages = readAllMessages(resp.headers, resp.body) ?? [];
        for (const m of messages) {
          const rebuilt = serverMessageOf(m);
          if (rebuilt !== null) listener?.(rebuilt);
        }
        if (!answered) return null;
        const answer = messages.find((m) => isAnswer(m) && sameId(m.id, message.id));
        return answer !== undefined ? answerOf(answer, message.id) : rpcError(message.id, -32002, `the MCP upstream answered ${resp.status} without an answer to this call`);
      }
      const messages = !resp.ok ? null : resp.body.length > 0 ? readAllMessages(resp.headers, resp.body) : [];
      if (messages === null) {
        if (!answered) return null;
        const why = resp.ok ? "is not a JSON-RPC message" : `was HTTP ${resp.status}`;
        return isList ? pinRpcError(message.id, gate.listUnreadable(`the upstream's tools/list reply ${why}`)) : rpcError(message.id, -32002, `the MCP upstream's reply ${why}`);
      }
      const { reply, extras } = gatedReply(message, token, messages);
      for (const m of extras) listener?.(m);
      return answered ? reply : null;
    }
    if (!answered) return null;
    // Only the answer to this request's own id is handed back as its answer.
    const reply = readReply(resp.headers, resp.body, { id: message.id });
    if (reply !== null && (reply.message.result !== undefined || reply.message.error !== undefined)) return { ...reply.message, id: message.id };
    return rpcError(message.id, -32002, `the MCP upstream answered ${resp.status} without a JSON-RPC message`);
  }

  return {
    handleHttp,
    handleMessage,
    onServerMessage(fn: (message: JsonRpcMessage) => void): void {
      listener = fn;
    },
    close(): void {
      upstream.close();
    },
  };
}

/**
 * Run the proxy as a stdio MCP server: one JSON-RPC message per line on
 * stdin, answers on stdout. Resolves when stdin closes.
 */
export function runMcpStdio(gateway: McpGateway, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream }): Promise<void> {
  return new Promise((resolve) => {
    const lines = readline.createInterface({ input: io.input });
    let inFlight = 0;
    let ended = false;
    const maybeDone = (): void => {
      if (ended && inFlight === 0) resolve();
    };
    const write = (message: JsonRpcMessage): void => {
      io.output.write(`${JSON.stringify(message)}\n`);
    };
    gateway.onServerMessage((message) => write(message));
    lines.on("line", (line) => {
      if (line.trim().length === 0) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        write(rpcError(null, -32700, "not JSON"));
        return;
      }
      if (!isObject(message)) {
        write(rpcError(null, -32600, "a message must be one JSON-RPC object"));
        return;
      }
      inFlight += 1;
      gateway
        .handleMessage(message)
        .then((answer) => {
          if (answer !== null) write(answer);
        })
        .catch((err: Error) => {
          if ((message as JsonRpcMessage).id !== undefined) write(rpcError((message as JsonRpcMessage).id, -32603, err.message));
        })
        .finally(() => {
          inFlight -= 1;
          maybeDone();
        });
    });
    lines.on("close", () => {
      ended = true;
      maybeDone();
    });
  });
}
