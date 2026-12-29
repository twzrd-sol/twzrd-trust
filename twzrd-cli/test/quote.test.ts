import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuote, QuoteError, USDC } from "../src/index.js";
import { entry, fixture, quoteText, SELLER } from "./helpers.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("reads every form people save: body, header value, curl -i, signed payload, one entry", () => {
  const body = quoteText();
  for (const text of [body, "\uFEFF" + body, b64(body), `HTTP/2 402 \r\nPayment-Required: ${b64(body)}\r\n\r\n{}`, `HTTP/1.1 402 Payment Required\n\n${body}`,
    JSON.stringify({ x402Version: 2, accepted: entry(), payload: { signature: "0x" } }), JSON.stringify(entry())]) {
    const [o, ...rest] = parseQuote(text).offers;
    assert.equal(rest.length, 0);
    assert.deepEqual([o!.network, o!.scheme, o!.amount, o!.payTo], ["base", "exact", 5000n, SELLER]);
  }
});

test("reads x402 v1 names", () => {
  const { amount: _, ...rest } = entry({ network: "solana", asset: USDC.solana });
  const o = parseQuote(JSON.stringify({ accepts: [{ ...rest, maxAmountRequired: "1000", resource: "https://seller.example/v1" }] }));
  assert.deepEqual([o.offers[0]!.network, o.offers[0]!.amount, o.resource], ["solana", 1000n, "https://seller.example/v1"]);
});

test("a quote for several addresses is not shown as one for the first", () => {
  const at = (...urls: (string | undefined)[]) => parseQuote(JSON.stringify({ accepts: urls.map((resource) => entry({ resource })) })).resource;
  assert.equal(at("https://a.example/x", "https://a.example/x"), "https://a.example/x");
  assert.equal(at("https://a.example/x", "https://a.example/y"), null);
  assert.equal(at("https://a.example/x", undefined), null);
});

test("reads a real saved 402 with headers", () => {
  const q = parseQuote(fixture("seller-402.txt"));
  assert.equal(q.resource, "https://api.bitrefill.com/x402/checkout/info");
  assert.equal(q.headerBodyDiffer, false);
  assert.equal(q.offers.find((o) => o.network === "base")!.amount, 1000n);
});

test("reads the date of a saved response from its headers only", () => {
  const at = Date.parse("2026-11-24T12:00:00Z") / 1000;
  const save = (headers: string) => parseQuote(`HTTP/2 402 \r\n${headers}\r\n\r\n${quoteText()}`).dateUnix;
  assert.equal(save("date: Tue, 24 Nov 2026 12:00:00 GMT"), at);
  assert.equal(save(`Date: Tue, 24 Nov 2026 12:00:00 GMT\r\npayment-required: ${b64(quoteText())}`), at);
  for (const h of ["x-date: Tue, 24 Nov 2026 12:00:00 GMT", "date: soon", "date:"]) assert.equal(save(h), null, h);
  assert.equal(parseQuote(quoteText()).dateUnix, null);
});

test("a long Date header costs no time", () => {
  const started = Date.now();
  assert.equal(parseQuote(`HTTP/2 402 \r\ndate: a${" ".repeat(900_000)}b\r\n\r\n${quoteText()}`).dateUnix, null);
  assert.ok(Date.now() - started < 1000);
});

test("reports a header and body that quote different terms, and uses the header", () => {
  const q = parseQuote(`HTTP/2 402 \r\npayment-required: ${b64(quoteText())}\r\n\r\n${quoteText(entry({ amount: "1" }))}`);
  assert.equal(q.headerBodyDiffer, true);
  assert.equal(q.offers[0]!.amount, 5000n);
});

test("the same terms spelled another way in the body are not a difference", () => {
  const both = (header: string, body: string) => parseQuote(`HTTP/2 402 \r\npayment-required: ${b64(header)}\r\n\r\n${body}`).headerBodyDiffer;
  const { amount: _, ...rest } = entry({ network: "base", payTo: SELLER.toLowerCase(), asset: USDC.base.toLowerCase() });
  const v1 = { ...rest, maxAmountRequired: "5000" };
  const polygon = entry({ network: "polygon" });
  assert.equal(both(quoteText(), JSON.stringify({ accepts: [v1] })), false);
  assert.equal(both(JSON.stringify({ accepts: [entry(), entry({ amount: "9" })] }), quoteText()), false, "the body lists fewer offers");
  assert.equal(both(quoteText(), JSON.stringify({ accepts: [entry(), polygon] })), false, "a network this tool does not read");
  const changed = [{ maxAmountRequired: "5001" }, { payTo: "0x" + "9".repeat(40) }, { asset: "0x" + "9".repeat(40) }, { scheme: "upto" }];
  for (const change of changed) assert.equal(both(quoteText(), JSON.stringify({ accepts: [{ ...v1, ...change }] })), true, JSON.stringify(change));
  const [a, b] = ["EjwKsavtpL4MeboquZgFerQy6voUbKqJv5TyukEH8vPN", "ejwKsavtpL4MeboquZgFerQy6voUbKqJv5TyukEH8vPN"].map((payTo) => quoteText(entry({ network: "solana", asset: USDC.solana, payTo })));
  assert.equal(both(a!, b!), true, "Solana addresses are case-sensitive");
});

test("an amount that is not a string of base units is not a price", () => {
  for (const amount of [5000, "0.005", "5e3", "-5", "0x10", " 5000", "05000", "", null, "9".repeat(40)]) {
    assert.equal(parseQuote(quoteText(entry({ amount }))).offers[0]!.amount, null, String(amount));
  }
});

test("a network name is matched exactly, never through the prototype", () => {
  for (const network of ["constructor", "__proto__", "eip155:1", "base-sepolia", "BASE"]) {
    assert.equal(parseQuote(quoteText(entry({ network }))).offers[0]!.network, null, network);
  }
});

test("refuses what is not a quote", () => {
  for (const text of ["", "  ", "hello world", "[]", "null", "42", "{}", '{"accepts":[]}', '{"accepts":[null]}', '{"accepts":[{"scheme":"exact"}]}',
    "HTTP/2 402 \r\npayment-required: !!!\r\n\r\n", "HTTP/2 200 \r\n\r\nok"]) {
    assert.throws(() => parseQuote(text), QuoteError, text);
  }
});
