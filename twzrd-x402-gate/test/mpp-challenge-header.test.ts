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
  assert.ok(found[0]!.raw.startsWith("Payment id=") && found[0]!.raw.endsWith('expires="2026-12-25T00:00:00Z"'));
  assert.deepEqual(parsePaymentChallenges(found[0]!.raw), [found[0]]);
});

test("anything malformed gives no challenges", () => {
  for (const bad of [
    null, "", "Bearer x", "Payment", `${one}, id="b"`, `${one}, amount="9`, 'id="a"', `Payment id="a", realm="r", method="tempo", intent="charge"`,
    one.replace(request, "!!"), one.replace(request, Buffer.from("[1]").toString("base64url")), `${one}, ${"x".repeat(70_000)}`, `${one}, Payment id="z"`, `${one}, k=`,
  ]) assert.deepEqual(parsePaymentChallenges(bad), [], String(bad).slice(0, 80));
});
