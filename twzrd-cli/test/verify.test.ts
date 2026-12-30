import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { run } from "../src/run.js";
import { checkTwzrd } from "../src/twzrd.js";
import { baseRpc, did, fixture, jws, OFFER, OTHER, RECEIPT, real, rpcServer, signer } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "twzrd-verify-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content: unknown, name = `f${n++}.json`): string => {
  const path = join(dir, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const key = signer("EdDSA");
async function cli(args: string[], over: { did?: unknown; stdin?: string } = {}) {
  let out = "", err = "";
  const asked: string[] = [];
  const code = await run(args, { out: (t) => void (out += t), err: (t) => void (err += t), stdin: () => over.stdin ?? "", now: () => 1_796_000_100_000, getListing: async () => ({ resources: [], pagination: { total: 0 } }), getDid: async (h) => { asked.push(h); return over.did ?? did(key); } });
  return { code, out, err, asked };
}
const ext = (info: unknown) => ({ "offer-receipt": { info } });
const offer402 = (...offers: unknown[]) => ({ x402Version: 2, resource: { url: OFFER.resourceUrl }, accepts: [{ scheme: "exact", network: OFFER.network, amount: OFFER.amount, payTo: OFFER.payTo, asset: OFFER.asset }], extensions: ext({ offers: offers.map((o) => ({ format: "jws", acceptIndex: 0, signature: jws(key, o) })) }) });
const paid = (receipt: unknown) => ({ success: true, network: "eip155:8453", extensions: ext({ receipt: { format: "jws", signature: jws(key, receipt) } }) });

test("says whether it is an offer or a receipt, and what that does not prove", async () => {
  const o = await cli(["verify", "receipt", file(offer402(OFFER)), "--seller", "seller.example"]);
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, /^PASS +Signed offer: signed by seller\.example, and unaltered\.\n/);
  assert.match(o.out, /Offer +0\.005 USDC on Base, to 0x/);
  assert.match(o.out, /Does not prove: that anyone paid, or that anything was delivered/);
  assert.match(o.out, /Sent: a request for its key file to seller\.example\.\n/);
  const r = await cli(["verify", "receipt", file(paid(RECEIPT)), "--seller", "seller.example"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS +Signed receipt: signed by seller\.example, and unaltered\.\n/);
  assert.match(r.out, /Does not prove: how much was paid: .*; that the delivery was complete or any good/);
});

test("reads every way a file is saved", async () => {
  const [q, s] = [offer402(OFFER), paid(RECEIPT)];
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
  for (const text of [
    JSON.stringify(q), b64(q), jws(key, OFFER), JSON.stringify(jws(key, OFFER)), JSON.stringify({ format: "jws", signature: jws(key, RECEIPT) }),
    `HTTP/2 402\r\npayment-required: ${b64(q)}\r\n\r\n{}`, `HTTP/2 200\r\nPayment-Response: ${b64(s)}\r\n\r\nplain text`, `HTTP/1.1 200 OK\nx-payment-response: ${b64(s)}\n\n{"data":1}`, `HTTP/2 402\r\nserver: x\r\n\r\n${JSON.stringify(q)}`,
    `HTTP/2 402\r\npayment-required: ${b64(q)}\r\n\r\n${JSON.stringify(q)}`,
  ]) {
    const r = await cli(["verify", "receipt", "-", "--seller", "seller.example"], { stdin: text });
    assert.equal(r.code, 0, text.slice(0, 80) + r.out + r.err);
    assert.equal(r.out.match(/^ {2}ok /gm)?.length, 1);
  }
});

test("sends nothing without --seller, with --offline, or for the wrong seller", async () => {
  const f = file(offer402(OFFER));
  const plain = await cli(["verify", "receipt", f]);
  assert.equal(plain.code, 3);
  assert.match(plain.out, /add --seller seller\.example to fetch its key/);
  const offline = await cli(["verify", "receipt", f, "--seller", "seller.example", "--offline"]);
  assert.equal(offline.code, 3);
  const wrong = await cli(["verify", "receipt", f, "--seller", "other.example"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /signed for seller\.example, not for other\.example/);
  for (const r of [plain, offline, wrong]) {
    assert.deepEqual(r.asked, []);
    assert.match(r.out, /Sent: nothing\./);
  }
  const keys = await cli(["verify", "receipt", f, "--offline", "--keys", file(did(key))]);
  assert.equal(keys.code, 0, keys.out);
  assert.deepEqual(keys.asked, []);
});

test("a file with mixed sellers can request a key only from the named seller, once", async () => {
  const other = { ...OFFER, resourceUrl: "https://other.example/data" };
  for (const offers of [[OFFER, other], [other, OFFER]]) {
    const r = await cli(["verify", "receipt", file(offer402(...offers)), "--seller", "seller.example"]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.asked, ["seller.example"]);
    assert.match(r.out, /signed for other\.example, not for seller\.example/);
  }
});

test("a signed offer must match the terms beside it, and the worst of several decides", async () => {
  const other = await cli(["verify", "receipt", file(offer402({ ...OFFER, amount: "9000" })), "--seller", "seller.example"]);
  assert.equal(other.code, 1);
  assert.match(other.out, /signed offer says 0\.009 USDC .* none of the terms this 402 asks for/);
  const mixed = offer402(OFFER, { ...OFFER, version: 2 });
  assert.equal((await cli(["verify", "receipt", file(mixed), "--seller", "seller.example"])).code, 3);
  const many = await cli(["verify", "receipt", file(offer402(...Array.from({ length: 12 }, (_, i) => ({ ...OFFER, validUntil: 1796000300 + i })))), "--seller", "seller.example"]);
  assert.equal(many.code, 3);
  assert.match(many.out, /Only the first 10 of 12/);
  assert.deepEqual(many.asked, ["seller.example"]); // one request, however many signatures
});

test("verify receipt checks the enclosing resource, including the path and query", async () => {
  const q = offer402(OFFER);
  const at = (resource: unknown) => cli(["verify", "receipt", file({ ...q, resource }), "--seller", "seller.example", "--json"]);
  for (const resource of [{ url: "https://seller.example/other" }, OFFER.resourceUrl + "?different=1", "invalid", { url: 42 }]) {
    const r = await at(resource);
    assert.equal(r.code, 3);
    const checked = JSON.parse(r.out);
    assert.equal(checked.result, "incomplete");
    assert.equal(checked.signer, null);
    assert.match(checked.items[0].detail, /resource|quote is for/);
    assert.doesNotMatch(r.out, /different=1/);
    assert.deepEqual(r.asked, ["seller.example"]);
  }
  assert.equal((await at({ url: "https://SELLER.EXAMPLE:443/data" })).code, 0);
  assert.equal((await at(undefined)).code, 0);
});

test("an entry's resource matters only for matching terms without a top-level resource", async () => {
  const q = offer402(OFFER);
  const match = { ...q.accepts[0], resource: OFFER.resourceUrl };
  const wrong = { ...match, resource: "https://seller.example/other" };
  const unrelated = { ...wrong, amount: "42" };
  const at = (accepts: object[], resource?: unknown) => cli(["verify", "receipt", file({ ...q, x402Version: 1, resource, accepts }), "--seller", "seller.example"]);
  assert.equal((await at([unrelated, match])).code, 0);
  assert.equal((await at([unrelated, wrong])).code, 3);
  assert.equal((await at([match, wrong])).code, 3);
  assert.equal((await at([wrong, match])).code, 3);
  assert.equal((await at([{ ...match, resource: {} }])).code, 3);
  assert.equal((await at([wrong], q.resource)).code, 0);
  assert.equal((await at([unrelated])).code, 1);
});

test("a repeated signature cannot hide a different resource in the 402 header or body", async () => {
  const q = offer402(OFFER);
  const other = { ...q, resource: { url: "https://seller.example/other" } };
  const at = (header: unknown, body: unknown) => {
    const saved = "HTTP/2 402\r\npayment-required: " + Buffer.from(JSON.stringify(header)).toString("base64") + "\r\n\r\n" + JSON.stringify(body);
    return cli(["verify", "receipt", file(saved), "--seller", "seller.example"]);
  };
  assert.equal((await at(q, other)).code, 3);
  assert.equal((await at(other, q)).code, 3);
  assert.equal((await at(q, { accepts: other.accepts, resource: other.resource })).code, 3);
  assert.equal((await at({ accepts: other.accepts, resource: other.resource }, { extensions: q.extensions })).code, 3);
});

test("terms that cannot be compared, or sit elsewhere in the file, are never skipped", async () => {
  const at = async (content: unknown) => { const r = await cli(["verify", "receipt", file(content), "--seller", "seller.example"]); return [r.code, r.out] as const; };
  const q = offer402(OFFER);
  const [listed] = q.accepts;
  const asks = (amount: string) => ({ ...listed, amount });
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
  const saved = (header: unknown, body: unknown) => `HTTP/2 402\r\npayment-required: ${b64(header)}\r\n\r\n${JSON.stringify(body)}`;

  // One unreadable entry does not switch the comparison off.
  for (const bad of [5, {}, { ...listed, amount: 9000 }]) {
    assert.equal((await at({ ...q, accepts: [asks("9000"), bad] }))[0], 3, JSON.stringify(bad));
    assert.equal((await at({ ...q, accepts: [bad, listed] }))[0], 0);
  }
  assert.equal((await at({ ...q, accepts: [asks("9000")] }))[0], 1);
  // Terms in the header, signature in the body.
  const { accepts: _, ...signedOnly } = q;
  assert.equal((await at(saved({ accepts: [asks("9000")] }, signedOnly)))[0], 1);
  assert.equal((await at(saved({ accepts: [listed] }, signedOnly)))[0], 0);
  // Both list terms: another network is fine, another price on the same one is not.
  const [code, out] = await at(saved({ accepts: [asks("9000")] }, q));
  assert.equal(code, 3);
  assert.match(out, /the header and the body of this 402 do not show the same terms/);
  assert.equal((await at(saved({ accepts: [{ ...listed, network: "eip155:137", amount: "9000" }] }, q)))[0], 0);

  // A signature repeated in the header and the body is one signature.
  const repeated = await cli(["verify", "receipt", file(saved(q, q)), "--seller", "seller.example", "--json"]);
  assert.equal(JSON.parse(repeated.out).items.length, 1);

  // x402 v1 writes "polygon" in the 402 and "eip155:137" in the signature.
  const polygon = offer402({ ...OFFER, network: "eip155:137" });
  const v1 = (over: object) => at({ ...polygon, accepts: [{ ...listed, network: "polygon", ...over }] });
  assert.equal((await v1({}))[0], 3);
  assert.equal((await v1({ amount: "9000" }))[0], 1);
  assert.equal((await v1({ network: "eip155:1" }))[0], 1);
  assert.equal((await v1({ network: "base" }))[0], 1);
  // The same across header and body: "polygon" at another price is not passed over, and at the same price is no difference.
  const v2 = { ...polygon, accepts: [{ ...listed, network: "eip155:137" }] };
  const beside = (...entries: object[]) => at(saved(v2, { accepts: entries.map((e) => ({ ...listed, network: "polygon", ...e })) }));
  assert.equal((await beside({ amount: "9000" }))[0], 3);
  assert.equal((await beside({}))[0], 0);
  assert.equal((await beside({ resource: "https://seller.example/other" }))[0], 3, "the other spelling can still name this resource");
  assert.equal((await beside({}, { network: "arbitrum" }))[0], 0);
  assert.equal((await beside({ network: "arbitrum" }, { amount: "9000" }))[0], 3, "either could be the signed network");
  assert.equal((await beside({ network: "eip155:137" }, { amount: "9000" }))[0], 0, "one entry names it outright");
  assert.equal((await beside({ network: "base", amount: "9000" }))[0], 0);
  assert.equal((await beside({ network: "eip155:1", amount: "9000" }))[0], 0, "another network in the same spelling");
});

test("a long list of terms is not read to the end, and what was not read is not a mismatch", async () => {
  const q = offer402(...Array.from({ length: 10 }, (_, i) => ({ ...OFFER, validUntil: 1796000300 + i })));
  const at = async (accepts: unknown[]) => (await cli(["verify", "receipt", file({ ...q, accepts }), "--seller", "seller.example"])).code;
  const started = process.cpuUsage().user;
  assert.equal(await at(Array.from({ length: 400_000 }, () => 1)), 3);
  assert.ok(process.cpuUsage(undefined).user - started < 2e6, "two seconds of work at most");
  const cheap = { ...q.accepts[0], amount: "1" };
  assert.equal(await at(Array.from({ length: 1000 }, () => cheap)), 1);
  assert.equal(await at(Array.from({ length: 1001 }, () => cheap)), 3);
  assert.equal(await at([q.accepts[0], ...Array(1000).fill(cheap)]), 3, "the unchecked tail could quote a different resource");
});

test("a file full of signatures costs little memory and is still counted", async () => {
  // Each header is its own JSON document with its own accepts[]. 8,000 lists copied for 8,000 items would be 64 million.
  const line = (i: number) => `payment-required: ${Buffer.from(JSON.stringify({ accepts: [i], format: "" })).toString("base64")}`;
  const before = process.memoryUsage().heapUsed;
  const r = await cli(["verify", "receipt", file(`HTTP/2 402\r\n${Array.from({ length: 8000 }, (_, i) => line(i)).join("\r\n")}`)]);
  assert.equal(r.code, 3);
  assert.match(r.out, /Only the first 10 of 8000 signatures were checked/);
  assert.ok(process.memoryUsage().heapUsed - before < 100e6);
});

test("text from the file cannot forge lines or hide", async () => {
  const evil = { ...RECEIPT, resourceUrl: "https://seller.example/a\nPASS", payer: "0x1\n  ok    Signed by TWZRD\u202e", transaction: "\u001b[2J" };
  const r = await cli(["verify", "receipt", file(paid(evil)), "--seller", "seller.example"]);
  assert.doesNotMatch(r.out, /[\u001b\u202e]/);
  assert.equal(r.out.match(/^ {2}ok /gm)?.length, 1);
  assert.doesNotMatch((await cli(["verify", "receipt", file(paid(evil)), "--seller", "seller.example", "--json"])).out, /[\u001b\u202e]|\\u001b/);
});

test("--json carries the same verdict", async () => {
  const r = JSON.parse((await cli(["verify", "receipt", file(offer402(OFFER)), "--seller", "seller.example", "--json"])).out);
  assert.deepEqual([r.schema, r.result, r.exitCode, r.issuer, r.kinds, r.signer], ["twzrd.verify-receipt.v0", "pass", 0, "x402", ["offer"], "seller.example"]);
  assert.equal(r.items[0].states.amount, "5000");
  assert.equal(r.doesNotProve.length, 2);
});

test("wrong usage is refused, with nothing sent", async () => {
  const f = file(offer402(OFFER));
  for (const args of [["verify", "receipt"], ["verify", "receipt", f, f], ["verify", "receipt", f, "--seller", "http://seller.example"], ["verify", "receipt", f, "--seller", "127.0.0.1"], ["verify", "receipt", f, "--seller", "localhost"], ["verify", "receipt", f, "--tx", "0x1"],
    ["verify", "receipt", file("hello")], ["verify", "receipt", file({ accepts: [] })], ["verify", "receipt", join(dir, "missing")], ["verify", "receipt", "-", "--keys", "-"], ["verify", "receipt", f, "--keys", file({})], ["verify", "receipt", f, "--keys", file("x")],
    ["verify", "receipt", file(fixture("twzrd-receipt-v7.json")), "--seller", "seller.example"], ["check", "receipt", f], ["check", "bill", "--tx", "0x" + "ab".repeat(32), "--quote", f, "--offline"], ["check", "bill", "--openrouter", f, "--seller", "seller.example"]]) {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(" ") + r.out);
    assert.deepEqual(r.asked, []);
  }
});

// ---- TWZRD receipts

const v7 = JSON.parse(fixture("twzrd-receipt-v7.json")) as { preimage: Record<string, unknown> } & Record<string, unknown>;

test("a real TWZRD receipt passes offline, alone or inside a saved answer", async () => {
  for (const f of [v7, { twzrd_receipt: v7, score: 1 }]) {
    const r = await cli(["verify", "receipt", file(f)]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^PASS +Signed receipt \(TWZRD V7\): signed by TWZRD, and unaltered\.\n/);
    assert.match(r.out, /that the score is right/);
    assert.match(r.out, /Sent: nothing\./);
    assert.deepEqual(r.asked, []);
  }
});

test("what stands beside a TWZRD receipt's signed text is listed as not covered", async () => {
  assert.doesNotMatch((await cli(["verify", "receipt", file(v7)])).out, /Not covered.*(kind|leaf|key_id)/);
  const f = file({ ...v7, score: 99, verdict: "SAFE", proof: [] });
  const r = await cli(["verify", "receipt", f]);
  assert.equal(r.code, 0);
  assert.match(r.out, /Not covered by the signature: .*score, verdict, proof\./);
  assert.match(r.out, /Score +67/);
  assert.deepEqual(JSON.parse((await cli(["verify", "receipt", f, "--json"])).out).items[0].notCovered.slice(-3), ["score", "verdict", "proof"]);
});

test("any changed value in a TWZRD receipt fails, except the part its signature leaves out, which is never shown", async () => {
  for (const [k, value] of Object.entries(v7.preimage)) {
    if (value === null) continue;
    const changed = typeof value === "number" ? value + 1 : value + "x";
    const r = await cli(["verify", "receipt", file({ ...v7, preimage: { ...v7.preimage, [k]: changed } })]);
    assert.notEqual(r.code, 0, k);
  }
  const tx = v7.preimage["settlement_tx"] as string;
  const r = await cli(["verify", "receipt", file({ ...v7, preimage: { ...v7.preimage, settlement_tx: "9999" + tx.slice(4) } })]);
  assert.match(r.out, /only the end of the transaction ID is signed/);
  assert.ok(!r.out.includes("9999"));
});

const require = createRequire(import.meta.url);
const pkg = require("twzrd-receipt-verifier") as Record<string, string> & { recomputeLeaf: (p: unknown) => Buffer };
/** Bytes to base58, for keys and signatures made in these tests. */
function base58(bytes: Buffer): string {
  const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let v = BigInt("0x" + bytes.toString("hex")), out = "";
  while (v > 0n) { out = digits[Number(v % 58n)] + out; v /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}
const issuer = generateKeyPairSync("ed25519");
const issuerKey = base58(Buffer.from(issuer.publicKey.export({ format: "jwk" }).x!, "base64url"));

test("older receipts show only what they sign, and numbers must be written as signed", () => {
  for (const [domain, format] of [[pkg["REPUTATION_V5_DOMAIN"], "v5"], [pkg["REPUTATION_V6_DOMAIN"], "v6"]] as const) {
    const preimage: Record<string, unknown> = { ...v7.preimage, domain, version: format };
    const receipt = { preimage, leaf: "0x" + pkg.recomputeLeaf(preimage).toString("hex"), signature: base58(sign(null, pkg.recomputeLeaf(preimage), issuer.privateKey)) };
    const at = (change: Record<string, unknown>) => checkTwzrd({ ...receipt, preimage: { ...preimage, ...change } }, "", issuerKey);
    const good = at({});
    assert.deepEqual([good.status, good.format, good.states["score"]], ["pass", format, 67], good.detail);
    // The package itself accepts every one of these.
    for (const change of [{ score: 65536 + 67 }, { score: 67.9 }, { score: "67" }, { confidence_bps: 6500.5 }, { confidence_bps: "6500 " }, { timestamp_unix: String(preimage["timestamp_unix"]) }, { agent_id: [preimage["agent_id"]] }]) assert.equal(at(change).status, "fail", JSON.stringify(change));
    const extra = at({ verdict: "trusted", recheck_after_unix: 1, settlement_anchor: "junk" });
    assert.equal(extra.status, "pass");
    for (const k of ["verdict", "recheck_after_unix", "settlement_anchor"]) {
      assert.ok(!(k in extra.states), k);
      assert.ok(extra.unsigned.includes(k), k);
    }
    assert.equal("reputation_data_quality" in good.states, format === "v6");
  }
  assert.equal(checkTwzrd({ preimage: { ...v7.preimage, domain: "TWZRD:AO_REPUTATION_RECEIPT_V8" } }, "").status, "unknown");
  assert.equal(checkTwzrd({ ...v7, signature: undefined }, "").status, "fail");
});

test("a cNFT receipt needs its wallet, from the text or the file name", () => {
  const wallet = issuerKey;
  const signed = { tier_at_mint: "Gold", score_at_mint: 200, verified_tx: "tx", behavior_proof: "ab", minted_at: 1782415336 };
  const anchor = { ...signed, signature: sign(null, Buffer.from(JSON.stringify({ wallet, ...signed })), issuer.privateKey).toString("hex"), mint_tx: "unsigned" };
  assert.equal(checkTwzrd({ anchor }, `/x/${wallet}.json`, issuerKey).status, "pass");
  assert.equal(checkTwzrd({ anchor: { ...anchor, wallet } }, "", issuerKey).status, "pass");
  assert.equal(checkTwzrd({ anchor }, "receipt.json", issuerKey).status, "unknown");
  assert.deepEqual(checkTwzrd({ anchor: { ...anchor, wallet } }, "", issuerKey).unsigned, ["mint_tx"]);
  assert.equal(checkTwzrd({ anchor: { ...anchor, wallet, score_at_mint: 201 } }, "", issuerKey).status, "fail");
  assert.equal(checkTwzrd({ anchor: { ...anchor, wallet } }, "").status, "fail"); // not TWZRD's key
});

// ---- the signer line in check bill

const TX = real.receipt["transactionHash"] as string;
const seller402 = JSON.parse(fixture("seller-402.txt").split(/\r?\n\r?\n/).slice(1).join("\n\n")) as { accepts: Record<string, string>[]; resource: { url: string } };

test("check bill names the signer, and checks it when told who the seller is", async () => {
  const rpc = await rpcServer(baseRpc());
  try {
    const paidOn = seller402.accepts.find((a) => a["network"] === "eip155:8453" || a["network"] === "base")!;
    const terms = { version: 1, resourceUrl: "https://seller.example/data", scheme: paidOn["scheme"], network: "eip155:8453", asset: paidOn["asset"], payTo: paidOn["payTo"], amount: paidOn["amount"] ?? paidOn["maxAmountRequired"] };
    const quote = (offers: unknown[], k = key, url: unknown = { url: terms.resourceUrl }) => file({ ...seller402, resource: url, extensions: ext({ offers: offers.map((o) => ({ format: "jws", signature: jws(k, o) })) }) });
    const bill = (f: string, ...more: string[]) => cli(["check", "bill", "--tx", TX, "--quote", f, "--rpc", rpc.url, "--no-listing", ...more]);

    const unsigned = await bill(file(seller402));
    assert.equal(unsigned.code, 0, unsigned.out);
    assert.doesNotMatch(unsigned.out, /Signer/);

    const remark = await bill(quote([terms]));
    assert.equal(remark.code, 0, remark.out);
    assert.match(remark.out, /Signer +not checked: the quote says seller\.example signed it/);
    assert.deepEqual(remark.asked, []);

    const good = await bill(quote([terms]), "--seller", "seller.example");
    assert.equal(good.code, 0, good.out);
    assert.match(good.out, /ok {4}The quoted terms are signed by seller\.example and unaltered\./);
    assert.match(good.out, /Sent: the transaction ID to .*; a request for its key file to seller\.example\./);

    const forged = await bill(quote([terms], signer("EdDSA")), "--seller", "seller.example");
    assert.equal(forged.code, 1);
    assert.match(forged.out, /^FAIL +The charge matches the quote, but the quote's signature does not check out\./);

    // With the chain out of reach, no charge was compared, and the headline does not say one was.
    const blind = await cli(["check", "bill", "--tx", TX, "--quote", quote([terms], signer("EdDSA")), "--rpc", "http://127.0.0.1:9", "--no-listing", "--seller", "seller.example"]);
    assert.equal(blind.code, 1);
    assert.match(blind.out, /^FAIL +The quote's signature does not check out\. The charge itself could not be fully checked\./);

    // The signature is for one address and the quote shows another.
    const elsewhere = await bill(quote([terms], key, { url: "https://seller.example/other" }), "--seller", "seller.example");
    assert.equal(elsewhere.code, 3);
    assert.match(elsewhere.out, /signed offer is for https:\/\/seller\.example\/data, but the quote is for https:\/\/seller\.example\/other/);
    // x402 v1 names the address on each entry: the one that was paid on counts, wherever it stands in the list.
    const entries = file({ ...seller402, resource: undefined, accepts: [{ ...paidOn, amount: "7", maxAmountRequired: "7", resource: terms.resourceUrl }, { ...paidOn, resource: "https://elsewhere.example/x" }], extensions: ext({ offers: [{ format: "jws", signature: jws(key, terms) }] }) });
    const second = await bill(entries, "--seller", "seller.example");
    assert.equal(second.code, 3, second.out);
    assert.match(second.out, /For +https:\/\/elsewhere\.example\/x/);
    assert.match(second.out, /signed offer is for https:\/\/seller\.example\/data, but the quote is for https:\/\/elsewhere\.example\/x/);
    // One address for the whole quote stands above any on an entry.
    const over = (url: string, own: string) => bill(file({ ...seller402, resource: { url }, accepts: [{ ...paidOn, resource: own }], extensions: ext({ offers: [{ format: "jws", signature: jws(key, terms) }] }) }), "--seller", "seller.example");
    const top = await over("https://elsewhere.example/x", terms.resourceUrl);
    assert.equal(top.code, 3);
    assert.match(top.out, /For +https:\/\/elsewhere\.example\/x/);
    for (const own of ["", "/data"]) assert.equal((await over(terms.resourceUrl, own)).code, 0);
    const nowhere = await bill(quote([terms], key, null), "--seller", "seller.example");
    assert.equal(nowhere.code, 0, nowhere.out);
    assert.match(nowhere.out, /signed by seller\.example, for https:\/\/seller\.example\/data, and unaltered/);

    const wrong = await bill(quote([terms]), "--seller", "other.example");
    assert.equal(wrong.code, 1);
    assert.deepEqual(wrong.asked, []);

    assert.equal((await bill(quote([{ ...terms, payTo: OTHER }]), "--seller", "seller.example")).code, 1); // signed terms are not the quoted ones
    const none = await bill(file(seller402), "--seller", "seller.example");
    assert.equal(none.code, 3);
    assert.match(none.out, /carries no signed offer/);

    const late = await bill(quote([{ ...terms, validUntil: 1000 }]), "--seller", "seller.example");
    assert.equal(late.code, 0);
    assert.match(late.out, /note {2}The signed offer was valid until 1970-01-01T00:16:40Z, before this payment\./);
    assert.equal(JSON.parse((await bill(quote([terms]), "--seller", "seller.example", "--json")).out).quoteSigned, "pass");
  } finally {
    await rpc.close();
  }
});
