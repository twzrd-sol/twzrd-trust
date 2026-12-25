/** WWW-Authenticate `Payment` parsing: read whole, or not at all. */
import assert from "node:assert/strict";
import test from "node:test";
import { parsePaymentChallenges } from "../src/mpp-challenge-header.js";

const request = Buffer.from('{"amount":"1"}').toString("base64url");
const one = `Payment id="a", realm="r", method="tempo", intent="charge", request="${request}"`;

test("several challenges, other schemes and quoted commas", () => {
  const found = parsePaymentChallenges(`Bearer realm="x, Payment id=1", ${one}, description="5, \\"six\\" \\u2014 ok", expires="2026-12-25T00:00:00Z", payment id=b, realm=r, method=stripe, intent=charge, request=${request}`);
  assert.deepEqual(found.map((f) => [f.challenge.id, f.challenge.method]), [["a", "tempo"], ["b", "stripe"]]);
  assert.equal(found[0]!.challenge.description, '5, "six" \u2014 ok');
  assert.deepEqual(found[0]!.challenge.request, { amount: "1" });
  assert.ok(found[0]!.header.startsWith('Payment id="a", realm="r"') && found[0]!.header.endsWith('expires="2026-12-25T00:00:00Z"'));
  for (const f of found) assert.deepEqual(parsePaymentChallenges(f.header), [f]);
});

test("the wallet gets rebuilt text: known fields kept, unknown ones dropped, one spelling", () => {
  const [f] = parsePaymentChallenges(`${one}, x-extra="1", opaque="b3A", digest="sha-256=q", header="Payment-Authorization"`);
  assert.equal(f!.header, `Payment id="a", realm="r", method="tempo", intent="charge", request="${request}", digest="sha-256=q", header="Payment-Authorization", opaque="b3A"`);
});

test("a request with two possible readings is refused", () => {
  const text = Buffer.from('{"amount":"10500000","x":"??>>"}').toString("base64url");
  assert.equal(parsePaymentChallenges(one.replace(request, text)).length, 1);
  const invalidUtf8 = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]).toString("base64url");
  for (const odd of [`${text.slice(0, 8)}!${text.slice(8)}`, `${text.slice(0, 8)}.AA${text.slice(8)}`, `${text}=`, ` ${text}`, Buffer.from('{"x":"??>>"}').toString("base64"), invalidUtf8]) {
    assert.deepEqual(parsePaymentChallenges(one.replace(request, odd)), [], odd);
  }
});

test("anything malformed gives no challenges", () => {
  for (const bad of [
    null, "", "Bearer x", "Payment", `${one}, id="b"`, `${one}, amount="9`, 'id="a"', `Payment id="a", realm="r", method="tempo", intent="charge"`,
    one.replace(request, "!!"), one.replace(request, Buffer.from("[1]").toString("base64url")), `${one}, ${"x".repeat(70_000)}`, `${one}, Payment id="z"`, `${one}, k=`,
  ]) assert.deepEqual(parsePaymentChallenges(bad), [], String(bad).slice(0, 80));
});
