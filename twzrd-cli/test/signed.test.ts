import assert from "node:assert/strict";
import { ECDH } from "node:crypto";
import { test } from "node:test";
import { NetError } from "../src/http.js";
import { parseKeyFile } from "../src/keys.js";
import { checkSigned, findSigned, type Found, type Trust } from "../src/signed.js";
import { b64, did, DID, fixture, jws, KID, OFFER, RECEIPT, signer } from "./helpers.js";

const found = (token: string, foundAs: Found["foundAs"] = null): Found => ({ foundAs, format: "jws", token });
/** Counts requests, so a test can say that none was made. */
function trust(doc: unknown, over: Partial<Trust> = {}): Trust & { asked: string[] } {
  const asked: string[] = [];
  return { seller: "seller.example", asked, fetchDid: async (h) => { asked.push(h); if (doc instanceof Error) throw doc; return doc; }, ...over };
}

test("each signature type passes with the site's published key, for offers and receipts", async () => {
  for (const alg of ["EdDSA", "ES256", "ES256K"] as const) for (const [payload, kind] of [[OFFER, "offer"], [RECEIPT, "receipt"]] as const) {
    const s = signer(alg);
    const t = trust(did(s));
    const v = await checkSigned(found(jws(s, payload), kind), t);
    assert.equal(v.status, "pass", v.detail);
    assert.equal(v.signer, "seller.example");
    assert.equal(v.signed!.kind, kind);
    assert.deepEqual(t.asked, ["seller.example"]);
  }
});

test("real signatures made by other people's software verify", async () => {
  const live = JSON.parse(fixture("signed-offers.json")) as { offers: Record<string, unknown>; dids: Record<string, unknown> };
  let n = 0;
  for (const [host, quote] of Object.entries(live.offers)) for (const f of findSigned(quote)) {
    const good = await checkSigned(f, trust(live.dids[host], { seller: host }));
    assert.equal(good.status, "pass", good.detail);
    const other = Object.keys(live.dids).find((h) => h !== host)!;
    const swapped = { ...(live.dids[other] as object), id: `did:web:${host}`, verificationMethod: [{ ...(live.dids[other] as { verificationMethod: object[] }).verificationMethod[0], id: good.signed!.kid }] };
    assert.equal((await checkSigned(f, trust(swapped, { seller: host }))).status, "fail");
    n++;
  }
  assert.equal(n, 3);
});

test("no changed character passes", async () => {
  const s = signer("ES256");
  const token = jws(s, RECEIPT);
  const t = trust(did(s));
  // The last character of a base64url part can carry unused bits; changing only those changes nothing that is signed.
  const lastOfSignature = token.length - 1;
  for (let i = 0; i < lastOfSignature; i++) {
    const c = token[i] === "A" ? "B" : "A";
    if (token[i] === ".") continue;
    const v = await checkSigned(found(token.slice(0, i) + c + token.slice(i + 1)), t);
    assert.notEqual(v.status, "pass", `character ${i}`);
  }
  for (const change of [{ payer: "0x" + "a2".repeat(20) }, { issuedAt: 1796000001 }, { transaction: "0x" }]) {
    const [h, , sig] = token.split(".");
    assert.equal((await checkSigned(found(`${h}.${b64({ ...RECEIPT, ...change })}.${sig}`), t)).status, "fail");
  }
});

test("a wrong seller or signer fails before anything is sent", async () => {
  const s = signer("EdDSA");
  for (const [payload, header, seller] of [
    [OFFER, {}, "other.example"],
    [{ ...OFFER, resourceUrl: "https://other.example/data" }, {}, "seller.example"],
    [OFFER, { kid: "did:web:evil.example#k1" }, "seller.example"],
    [{ ...OFFER, resourceUrl: "https://seller.example.evil.example/" }, {}, "seller.example"],
    [{ ...OFFER, resourceUrl: "https://seller.example@evil.example/" }, {}, "seller.example"],
  ] as const) {
    const t = trust(did(s), { seller });
    const v = await checkSigned(found(jws(s, payload, header)), t);
    assert.equal(v.status, "fail", v.detail);
    assert.deepEqual(t.asked, []);
  }
});

test("the file never decides where a request goes", async () => {
  const s = signer("EdDSA");
  const elsewhere = { jku: "https://evil.example/keys", x5u: "https://evil.example/x", jwk: s.jwk };
  const cases: [Record<string, unknown>, Partial<Trust>][] = [
    [{}, { seller: undefined }], // nobody named a site
    [elsewhere, { seller: undefined }],
    [{}, { offline: true }],
    ...["did:web:seller.example:user:alice#k1", "did:web:seller.example%3A8443#k1", "did:web:127.0.0.1#k1", "did:web:localhost#k1", "did:web:#k1", "did:ethr:0x1#k1", "https://seller.example/key#1", "k1", DID].map((kid): [Record<string, unknown>, Partial<Trust>] => [{ kid }, {}]),
    [{ crit: ["x"], x: 1 }, {}], [{ b64: false }, {}], [{ alg: "none" }, {}], [{ alg: "HS256" }, {}],
  ];
  for (const [header, over] of cases) {
    const t = trust(did(s), over);
    const v = await checkSigned(found(jws(s, OFFER, header)), t);
    assert.equal(v.status, "unknown", JSON.stringify(header) + v.detail);
    assert.deepEqual(t.asked, [], JSON.stringify(header));
  }
  // A key inside the token proves nothing, and its jku is ignored: the site's own file decides.
  const t = trust(did(signer("EdDSA")));
  assert.equal((await checkSigned(found(jws(s, OFFER, elsewhere)), t)).status, "fail");
  assert.deepEqual(t.asked, ["seller.example"]);
});

test("a key that cannot be confirmed is never a pass", async () => {
  const s = signer("ES256");
  const token = found(jws(s, OFFER));
  const status = async (doc: unknown) => (await checkSigned(token, trust(doc))).status;
  assert.equal(await status(new NetError("seller.example did not answer in time")), "unknown");
  assert.equal(await status(null), "unknown");
  assert.equal(await status({ ...did(s), id: "did:web:other.example" }), "unknown");
  assert.equal(await status(did({ ...s, id: `${DID}#older` })), "unknown"); // keys rotate
  assert.equal(await status(did({ jwk: { ...s.jwk, x: "AA" } })), "unknown"); // unreadable key
  assert.equal(await status(did(signer("ES256"))), "fail");
  assert.equal(await status(did(signer("EdDSA"))), "fail"); // the published key is of another kind
});

test("a key carried in the token must be the published one", async () => {
  for (const alg of ["EdDSA", "ES256", "ES256K"] as const) {
    const s = signer(alg);
    const at = async (jwk: unknown) => (await checkSigned(found(jws(s, OFFER, { jwk })), trust(did(s)))).status;
    assert.equal(await at(s.jwk), "pass");
    assert.equal(await at({ ...s.jwk, kid: "any", use: "sig" }), "pass");
    assert.equal(await at(null), "pass", "null is no key");
    for (const other of [signer(alg).jwk, signer(alg === "ES256" ? "EdDSA" : "ES256").jwk]) assert.equal(await at(other), "fail", JSON.stringify(other));
    // Nothing shows that an unreadable key differs, and nothing shows that it does not.
    for (const odd of [{ ...s.jwk, x: "AA" }, {}, "text", 5]) assert.equal(await at(odd), "unknown", JSON.stringify(odd));
    assert.equal((await checkSigned(found(jws(signer(alg), OFFER, { jwk: {} })), trust(did(s)))).status, "fail", "a forgery stays one");
  }
});

test("a signature that no longer matches says the key may have been replaced", async () => {
  const v = await checkSigned(found(jws(signer("EdDSA"), OFFER)), trust(did(signer("EdDSA"))));
  assert.equal(v.status, "fail");
  assert.match(v.detail, /or seller\.example has replaced that key under the same name/);
});

test("a bare did:key signer is intact or altered, but tied to no site", async () => {
  const s = signer("ES256");
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(s.jwk["x"] as string, "base64url"), Buffer.from(s.jwk["y"] as string, "base64url")]);
  const bytes = Buffer.concat([Buffer.from("8024", "hex"), ECDH.convertKey(point, "prime256v1", undefined, undefined, "compressed") as Buffer]);
  const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + bytes.toString("hex")), name = "";
  while (n > 0n) { name = digits[Number(n % 58n)] + name; n /= 58n; }
  const kid = `did:key:z${name}#z${name}`;
  const token = jws(s, OFFER, { kid });
  const t = trust(null);
  assert.equal((await checkSigned(found(token), t)).status, "unknown");
  assert.equal((await checkSigned(found(jws(signer("ES256"), OFFER, { kid })), t)).status, "fail");
  assert.equal((await checkSigned(found(jws(s, OFFER, { kid, jwk: s.jwk })), t)).status, "unknown");
  assert.equal((await checkSigned(found(jws(s, OFFER, { kid, jwk: signer("ES256").jwk })), t)).status, "fail");
  assert.equal((await checkSigned(found(token), { ...t, keys: { list: parseKeyFile(s.jwk), from: "key.json" } })).status, "pass");
  assert.equal((await checkSigned(found(token), { ...t, keys: { list: parseKeyFile(signer("ES256").jwk), from: "key.json" } })).status, "unknown");
  assert.deepEqual(t.asked, []);
});

test("saved keys work without the network, and only for the key the file names", async () => {
  const s = signer("EdDSA");
  const run = async (keys: unknown, header = {}, payload: unknown = OFFER) => {
    const t = trust(null, { offline: true, keys: { list: parseKeyFile(keys), from: "keys.json" } });
    const v = await checkSigned(found(jws(s, payload, header)), t);
    assert.deepEqual(t.asked, []);
    return v.status;
  };
  assert.equal(await run(did(s)), "pass");
  assert.equal(await run({ keys: [{ ...s.jwk, kid: KID }] }), "pass");
  assert.equal(await run(s.jwk), "pass");
  assert.equal(await run(did({ ...s, id: `${DID}#other` })), "unknown");
  assert.equal(await run(signer("EdDSA").jwk), "fail");
  // A saved key without a name does not say whose it is. Only the user can, with --seller.
  const nameless = (seller?: string) => checkSigned(found(jws(s, { ...OFFER, resourceUrl: "https://victim.example/" }, { kid: "did:web:victim.example#k1" })), trust(null, { seller, keys: { list: parseKeyFile(s.jwk), from: "keys.json" } }));
  const claimed = await nameless();
  assert.deepEqual([claimed.status, claimed.signer], ["pass", "a key in keys.json"]);
  assert.match(claimed.detail, /names no site: that it belongs to victim\.example is only what the text says/);
  assert.equal((await nameless("victim.example")).signer, "victim.example");
  // A site cannot vouch for another one, whoever saved its keys.
  const t = trust(null, { seller: undefined, keys: { list: parseKeyFile(s.jwk), from: "keys.json" } });
  assert.equal((await checkSigned(found(jws(s, { ...OFFER, resourceUrl: "https://victim.example/" })), t)).status, "unknown");
});

test("the signed text decides whether it is an offer or a receipt", async () => {
  const s = signer("EdDSA");
  const at = (payload: unknown, as: Found["foundAs"] = null) => checkSigned(found(jws(s, payload), as), trust(did(s)));
  assert.equal((await at(OFFER, "receipt")).status, "fail");
  assert.equal((await at(RECEIPT, "offer")).status, "fail");
  for (const odd of [{ ...OFFER, ...RECEIPT }, { ...OFFER, version: 2 }, { ...OFFER, amount: 5000 }, { ...OFFER, amount: "5e3" }, { ...OFFER, payTo: undefined }, { ...OFFER, validUntil: "soon" }, { ...RECEIPT, issuedAt: "now" },
    { ...RECEIPT, payer: 5 }, { ...OFFER, resourceUrl: "ftp://seller.example/" }, { ...OFFER, resourceUrl: 5 }, { version: 1, resourceUrl: "https://seller.example/" }, [], null, "text"]) assert.equal((await at(odd)).status, "unknown", JSON.stringify(odd));
});

test("unreadable or unsupported signatures are never judged", async () => {
  for (const f of [{ foundAs: null, format: "eip712", token: "0x" }, { foundAs: null, format: "jws", token: null }, found(""), found("a.b"), found("a.b.c"), found("a.b.c.d"), found("x".repeat(70_000) + ".b.c")] as Found[]) {
    assert.equal((await checkSigned(f, trust(null))).status, "unknown");
  }
});
