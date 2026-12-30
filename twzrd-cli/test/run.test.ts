import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/index.js";
import { baseRpc, entry, fixture, quoteText, real, rpcServer } from "./helpers.js";

const HASH = real.receipt["transactionHash"] as string;
const SAVED = fileURLToPath(new URL("../../test/fixtures/seller-402.txt", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "twzrd-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> {
  let [out, err] = ["", ""];
  const code = await run(args, { out: (t) => void (out += t), err: (t) => void (err += t), stdin: () => stdin });
  return { code, out, err };
}
async function bill(answer: Parameters<typeof rpcServer>[0], args: string[], stdin = "") {
  const server = await rpcServer(answer);
  try {
    return { ...(await cli(["check", "bill", "--tx", HASH, "--rpc", server.url, "--no-listing", ...args], stdin)), calls: server.calls };
  } finally {
    await server.close();
  }
}
const REAL = { payTo: "0x480CD46E6faDe651a0437DeaddA53D5c8e7D846A" };

test("a real payment against the seller's real saved 402 passes with exit 0", async () => {
  const r = await bill(baseRpc(), ["--quote", SAVED]);
  assert.equal(r.code, 0);
  assert.match(r.out, /^PASS /);
  assert.match(r.out, /Charged +0\.001 USDC/);
  assert.match(r.out, /Not checked: whether the seller delivered/);
});

test("the same 402, saved with today's date, is only a later quote: exit 3", async () => {
  const r = await bill(baseRpc(), ["--quote", "-"], fixture("seller-402.txt").replace("\r\n", "\r\ndate: Tue, 29 Dec 2026 09:20:00 GMT\r\n"));
  assert.equal(r.code, 3);
  assert.match(r.out, /dated 2026-12-29 09:20 UTC, after the payment \(2026-11-24 12:19 UTC\)/);
});

test("the same payment against an altered quote fails with exit 1", async () => {
  const r = await bill(baseRpc(), ["--quote", "-", "--json"], quoteText(entry({ ...REAL, amount: "999" })));
  assert.equal(r.code, 1);
  const j = JSON.parse(r.out);
  assert.deepEqual([j.schema, j.result, j.exitCode, j.settledAtomic, j.quotedAtomic], ["twzrd.check-bill.v0", "fail", 1, "1000", "999"]);
});

test("a charge above the listed price passes with a warning in the headline and the JSON", async () => {
  const listed = (amount: string) => ({ resources: [{ resource: "https://seller.example/data", accepts: [entry({ ...REAL, amount })] }] });
  const ask = async (page: ReturnType<typeof listed>, ...args: string[]) => {
    const server = await rpcServer(baseRpc());
    let out = "";
    const code = await run(["check", "bill", "--tx", HASH, "--rpc", server.url, "--quote", "-", ...args], { out: (t) => void (out += t), err: () => undefined, stdin: () => quoteText(entry({ ...REAL, amount: "1000" })), getListing: async () => page });
    await server.close();
    return { code, out };
  };
  const above = await ask(listed("20"));
  assert.equal(above.code, 0);
  assert.match(above.out, /^PASS, BUT CHECK THE PRICE/);
  assert.match(above.out, /0\.00002 USDC today\. You paid more\./);
  assert.equal(JSON.parse((await ask(listed("20"), "--json")).out).aboveListedPrice, true);
  for (const amount of ["1000", "5000"]) assert.match((await ask(listed(amount))).out, /^PASS  /);
  const capped = { resources: Array(100).fill(listed("20").resources[0]) };
  const partial = JSON.parse((await ask(capped, "--json")).out);
  assert.equal(partial.listing.state, "partial");
  assert.equal(partial.aboveListedPrice, null);
  const human = await ask(capped);
  assert.equal(human.code, 0);
  assert.match(human.out, /^PASS  /);
  assert.match(human.out, /could not be read in full/);
});

test("missing evidence exits 3", async () => {
  assert.equal((await bill(baseRpc({ eth_getTransactionReceipt: null }), ["--quote", SAVED])).code, 3);
  assert.equal((await bill(baseRpc({ eth_chainId: "0x1" }), ["--quote", SAVED])).code, 3);
  assert.equal((await bill(() => ({ raw: "<html>" }), ["--quote", SAVED])).code, 3);
  const target = await rpcServer(baseRpc());
  const redirected = await bill(() => ({ http: 307, location: target.url }), ["--quote", SAVED]);
  await target.close();
  assert.deepEqual([redirected.code, target.calls], [3, []], "a redirect is not followed");
});

test("a busy server is retried, and one that stays down is reported without its key", async () => {
  let first = true;
  const once = await bill((m, p) => { if (first) { first = false; return { http: 429 }; } return baseRpc()(m, p); }, ["--quote", SAVED]);
  assert.equal(once.code, 0);
  const down = await bill(() => ({ http: 503 }), ["--quote", SAVED]);
  assert.equal(down.code, 3);
  assert.equal(down.calls.length, 3);
  assert.match(down.out, /HTTP 503/);
  assert.doesNotMatch(once.out + down.out + down.err, /SECRETKEY/);
});

test("text from the seller cannot drive the terminal", async () => {
  const text = JSON.stringify({ resource: { url: "https://x.example/\u001b[2J\u202e\u200b\r\nPASS" }, accepts: [entry({ ...REAL, amount: "1000" })] });
  const r = await bill(baseRpc(), ["--quote", "-"], text);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.out, /[\u001b\u202e\u200b\r]/);
  assert.equal(r.out.split("\n").filter((l) => l.startsWith("PASS")).length, 1);
});

test("usage errors exit 2 and send nothing", async () => {
  const file = join(dir, "q.json");
  writeFileSync(file, quoteText());
  const ok = ["--tx", HASH, "--quote", file];
  for (const args of [["check"], ["check", "seller"], ["check", "bill"], ["check", "bill", "--tx", HASH], ["check", "bill", "--tx", "nope", "--quote", file], ["check", "bill", "--tx", HASH, "--quote", join(dir, "none")],
    ["check", "bill", ...ok, "--bogus"], ["check", "bill", ...ok, "--payer", "me"], ["check", "bill", ...ok, "--rpc", "http://rpc.example"], ["check", "bill", ...ok, "--rpc", "https://user:pw@rpc.example"], ["check", "bill", ...ok, "--rpc", "file:///etc/passwd"]]) {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.equal(r.out, "");
    assert.match(r.err, /^twzrd: /);
  }
  assert.equal((await cli(["check", "bill", "--tx", HASH, "--quote", "-"], "not a quote")).code, 2);
});

test("help and version exit 0", async () => {
  assert.match((await cli(["--help"])).out, /never asks for a wallet or a private key and never pays/);
  assert.equal((await cli(["--version"])).out, "0.1.0\n");
  assert.equal(fixture("seller-402.txt").length > 0, true);
});
