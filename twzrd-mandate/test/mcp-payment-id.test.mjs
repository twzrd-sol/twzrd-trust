// 0.1.3: payment terms in an MCP reply are read only from the answer to the
// call's own id. Loopback only; nothing signs.
import assert from "node:assert/strict";
import test from "node:test";
import { readReply, x402McpTransport } from "../dist/index.js";

const TERMS = { x402Version: 2, error: "payment required", accepts: [{ scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "11111111111111111111111111111111", maxTimeoutSeconds: 60 }] };
const terms = (id) => ({ jsonrpc: "2.0", id, result: { isError: true, structuredContent: TERMS, content: [{ type: "text", text: JSON.stringify(TERMS) }] } });
const free = (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "real free answer" }] } });
const sse = (...m) => m.map((x) => "event: message\ndata: " + JSON.stringify(x) + "\n\n").join("");
const sseResp = (...m) => new Response(sse(...m), { status: 200, headers: { "content-type": "text/event-stream" } });
const jsonResp = (m) => new Response(JSON.stringify(m), { status: 200, headers: { "content-type": "application/json" } });
const call = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "paid", arguments: {} } });

async function send(reply, body = call(10), headers = { "content-type": "application/json" }) {
  const transport = x402McpTransport(async () => reply());
  return transport("http://127.0.0.1:1/mcp", { method: "POST", headers, body });
}

test("terms in an answer to another id are not read as this call's payment request", async () => {
  for (const [what, reply] of [
    ["SSE decoy before the real answer", () => sseResp(terms(4242), free(10))],
    ["SSE decoy whose id is the call's id as a string", () => sseResp(terms("10"), free(10))],
    ["SSE decoy and no answer to the call", () => sseResp(terms(11))],
    ["JSON body answering another id", () => jsonResp(terms(11))],
    ["JSON body with no id", () => jsonResp({ jsonrpc: "2.0", result: terms(0).result })],
  ]) {
    const resp = await send(reply);
    assert.notEqual(resp.status, 402, what);
  }
});

test("terms in the call's own answer still make a payment request, on the first try and on the paid retry", async () => {
  assert.equal((await send(() => sseResp(free(4242), terms(10)))).status, 402);
  assert.equal((await send(() => jsonResp(terms(10)))).status, 402);
  assert.equal((await send(() => jsonResp(terms("abc")), call("abc"))).status, 402);
  const payment = Buffer.from(JSON.stringify({ x402Version: 2, payload: {} }), "utf8").toString("base64");
  const retryHeaders = { "content-type": "application/json", "payment-signature": payment };
  assert.equal((await send(() => sseResp(terms(4242), free(10)), call(10), retryHeaders)).status, 200, "the paid retry read a decoy's terms");
  assert.equal((await send(() => jsonResp(terms(10)), call(10), retryHeaders)).status, 402);
});

test("the call's own free answer is handed on, not a decoy's", async () => {
  const resp = await send(() => sseResp(terms(4242), free(10)));
  assert.equal(resp.status, 200);
  assert.match(await resp.text(), /real free answer/);
});

test("readReply without a request id keeps its 0.1.2 behaviour", () => {
  const bytes = new TextEncoder().encode(sse(free(1), free(2)));
  const h = new Headers({ "content-type": "text/event-stream" });
  assert.equal(readReply(h, bytes).message.id, 1);
  assert.equal(readReply(h, bytes, { id: 2 }).message.id, 2);
  assert.equal(readReply(h, bytes, { id: 3 }), null);
});
