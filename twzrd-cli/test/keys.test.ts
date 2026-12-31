import assert from "node:assert/strict";
import { createServer, request, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { NetError } from "../src/http.js";
import { didKeys, fetchDid, hostName, KeyError, multibaseKey, parseKeyFile, publicAddress, type Net } from "../src/keys.js";

test("only addresses on the public internet are allowed", () => {
  for (const ip of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.100.100.200", "198.18.0.1", "192.0.0.192", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fe80::1%eth0", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::1", "2001:db8::1", "2001::1", "ff02::1", "", "nonsense", "1.2.3"]) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001:81b::200e", "2001:4860:4860::8888"]) assert.equal(publicAddress(ip), true, ip);
});

test("a host name is a public DNS name and nothing else", () => {
  for (const h of ["localhost", "127.0.0.1", "0x7f.1", "2130706433", "[::1]", "a.com:8443", "a.com/x", "user@a.com", "a..com", ".a.com", "a.com.", "-a.com", "a b.com", "a.com\n", "a.com%00", "", "a_b.com", "ex\u00e4mple.com", "x".repeat(64) + ".com"]) assert.equal(hostName(h), null, JSON.stringify(h));
  assert.equal(hostName("API.Example.com"), "api.example.com");
  assert.equal(hostName("xn--exmple-cua.com"), "xn--exmple-cua.com");
});

/** A plain local server standing in for https://HOST. */
async function site(answer: RequestListener, body: (net: Partial<Net>, hits: string[]) => Promise<void>): Promise<void> {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(`${req.method} ${req.headers.host} ${req.url}`); answer(req, res); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await body({ request: request as unknown as Net["request"], port: (server.address() as AddressInfo).port, resolve: (_h, done) => done(null, [{ address: "127.0.0.1", family: 4 }]), allowed: () => true, timeoutMs: 400 }, hits);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}
const refused = (p: Promise<unknown>, why: RegExp) => assert.rejects(p, (e) => e instanceof NetError && why.test(e.message));

test("a key file is one GET of the fixed address", () => site((_q, res) => res.end('{"id":"x"}'), async (net, hits) => {
  assert.deepEqual(await fetchDid("seller.example", net), { id: "x" });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!, /^GET seller\.example:\d+ \/\.well-known\/did\.json$/);
}));

test("a name that points inside the network is refused before connecting", () => site((_q, res) => res.end("{}"), async (net, hits) => {
  const { allowed: _, ...real } = net;
  await refused(fetchDid("seller.example", real), /not on the public internet/);
  // One private address among public ones is enough to refuse.
  await refused(fetchDid("seller.example", { ...real, resolve: (_h, done) => done(null, [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]) }), /not on the public internet/);
  await refused(fetchDid("seller.example", { ...real, resolve: (_h, done) => done(null, []) }), /not on the public internet/);
  for (const h of ["localhost", "127.0.0.1", "seller.example:80", "Seller.example"]) await refused(fetchDid(h, net), /not a public host name/);
  assert.deepEqual(hits, []);
}));

test("redirects are not followed", () => site((_q, res) => res.writeHead(302, { location: "/elsewhere" }).end(), async (net, hits) => {
  await refused(fetchDid("seller.example", net), /HTTP 302/);
  assert.equal(hits.length, 1);
}));

test("a slow, broken or huge key file is an error, in bounded time", async () => {
  const started = Date.now();
  await site(() => undefined, (net) => refused(fetchDid("seller.example", net), /did not answer in time/));
  await site((_q, res) => { res.write("{"); const t = setInterval(() => res.write(" "), 20); res.on("close", () => clearInterval(t)); }, (net) => refused(fetchDid("seller.example", net), /did not answer in time/));
  await site((_q, res) => res.end(" ".repeat(300 * 1024)), (net) => refused(fetchDid("seller.example", net), /too large/));
  await site((_q, res) => res.end("<html>"), (net) => refused(fetchDid("seller.example", net), /not JSON/));
  await site((_q, res) => { res.write("{"); setTimeout(() => res.destroy(), 20); }, (net) => refused(fetchDid("seller.example", net), /could not be reached/));
  await refused(fetchDid("seller.example", { timeoutMs: 100, resolve: () => undefined }), /did not answer in time/);
  await refused(fetchDid("seller.example", { resolve: (_h, done) => done(new Error("ENOTFOUND"), []) }), /could not be reached/);
  assert.ok(Date.now() - started < 5000);
});

test("reads keys the user saved, and refuses a private one", () => {
  const jwk = { kty: "OKP", crv: "Ed25519", x: "osdiih4mXxHQPfVzCNz8StRgc-_Aozr2ReqOhOuLhJQ" };
  assert.deepEqual(parseKeyFile(jwk), [{ id: null, jwk }]);
  assert.deepEqual(parseKeyFile({ keys: [{ ...jwk, kid: "a" }, 5] }).map((k) => k.id), ["a"]);
  assert.deepEqual(parseKeyFile({ id: "did:web:a.com", verificationMethod: [{ id: "#k", publicKeyJwk: jwk }] }).map((k) => k.id), ["did:web:a.com#k"]);
  assert.throws(() => parseKeyFile({ ...jwk, d: "secret" }), (e) => e instanceof KeyError && !e.message.includes("secret"));
  for (const bad of [null, [], 5, {}, { keys: [] }, { verificationMethod: [] }]) assert.throws(() => parseKeyFile(bad), KeyError);
  assert.throws(() => didKeys({ id: "did:web:other.com", verificationMethod: [] }, "did:web:a.com"), /another name/);
});

test("reads did:key names of all three kinds", () => {
  // Vectors from the did:key specification.
  assert.deepEqual(multibaseKey("z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp"), { kty: "OKP", crv: "Ed25519", x: "O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik" });
  assert.equal(multibaseKey("zDnaerDaTF5BXEavCrfRZEk316dpbLsfPDZ3WJ5hRTPFU2169")?.["crv"], "P-256");
  assert.equal(multibaseKey("zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme")?.["crv"], "secp256k1");
  for (const bad of ["", "z", "z6Mk0OIl", "u6MkiTBz", "z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooW", "z" + "1".repeat(48)]) assert.equal(multibaseKey(bad), null, bad);
});
