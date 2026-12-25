/**
 * Pay-once OpenRouter top-ups. The claim under test: whatever goes wrong after
 * the wallet signs, the same money is never sent twice.
 *
 * Offline: the seller is a stand-in and nothing here signs with a real wallet.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { closeTopup, createOpenRouterTopup, TopupError, TopupNotSignedError, type OpenRouterTopupOptions } from "../src/openrouter-topup.js";
import { runTopupCli, type TopupCliIo } from "../src/topup-cli.js";
import { credentialFor, FakeOpenRouter, TEST_KEY, USDCE } from "./helpers/fake-openrouter.js";
import { tempDir } from "./helpers/tmpdir.js";

const ten = { purchase: "dec-25", creditsUsd: "10.00" };

function setup(edit: Partial<OpenRouterTopupOptions> = {}, seller = new FakeOpenRouter()) {
  const recordDir = edit.recordDir ?? tempDir("twzrd-topup-");
  const make = (more: Partial<OpenRouterTopupOptions> = {}) => createOpenRouterTopup({
    managementKey: TEST_KEY, pay: seller.pay, maxTotalUsd: "11.00", maxPerDayUsd: "50.00",
    recordDir, fetch: seller.fetch, now: seller.clock, sleep: seller.sleep, ...edit, ...more,
  });
  return { seller, recordDir, make, topup: make(), file: join(recordDir, "default.json") };
}
const refuses = (code: string, mayHavePaid = false) => (err: unknown) => {
  assert.ok(err instanceof TopupError, String(err));
  assert.equal(err.code, code, err.message);
  assert.equal(err.mayHavePaid, mayHavePaid);
  return true;
};

test("a normal top-up pays once and reports the credits", async () => {
  const { seller, topup } = setup();
  const r = await topup.buy(ten);
  assert.equal(r.status, "credited");
  assert.equal(r.signedNow, true);
  assert.equal(r.totalUsd, "10.5");
  assert.match(r.purchaseId!, /^pi_/);
  assert.match(r.paymentReference!, /^0x(ab){32}$/);
  assert.deepEqual([seller.signatures, seller.transfers], [1, 1]);
});

test("asking for the same purchase again returns it, with no request and no payment", async () => {
  const { seller, topup, make } = setup();
  await topup.buy(ten);
  const sent = seller.requests.length;
  for (const client of [topup, make()]) {
    const r = await client.buy(ten);
    assert.deepEqual([r.status, r.signedNow], ["credited", false]);
  }
  assert.deepEqual([seller.requests.length, seller.transfers], [sent, 1]);
});

for (const paidReply of ["lost", "503_blank", "503_named"] as const) {
  test(`paid but the reply was ${paidReply}: confirmed without paying again`, async () => {
    const { seller, topup } = setup();
    seller.paidReply = paidReply;
    const r = await topup.buy(ten);
    assert.equal(r.status, "credited");
    assert.deepEqual([seller.signatures, seller.transfers], [1, 1]);
    assert.equal(seller.requests.filter((q) => q.paid).length, 1);
    assert.equal(new Set(seller.requests.filter((q) => q.method === "POST").map((q) => q.headers.get("idempotency-key"))).size, 1);
  });
}

for (const paidReply of ["never_arrives", "400"] as const) {
  test(`paid request ends in ${paidReply}: waits, then stops for a person and never signs again`, async () => {
    const { seller, topup, make } = setup();
    seller.paidReply = paidReply;
    assert.equal((await topup.buy(ten)).status, "pending");
    seller.now += 11 * 60 * 1000;
    const r = await make().buy(ten);
    assert.equal(r.status, "needs_human");
    assert.match(r.reason!, /check the wallet/);
    await assert.rejects(topup.buy({ purchase: "another", creditsUsd: "10.00" }), refuses("EARLIER_TOPUP_UNRESOLVED", true));
    for (let i = 0; i < 5; i += 1) await topup.buy(ten);
    assert.deepEqual([seller.signatures, seller.transfers], [1, 0]);
  });
}

test("a purchase that lands late is still picked up after it was flagged", async () => {
  const { seller, topup } = setup({ waitMs: 0 });
  seller.paidReply = "never_arrives";
  await topup.buy(ten);
  seller.now += 11 * 60 * 1000;
  assert.equal((await topup.check("dec-25")).status, "needs_human");
  for (const p of seller.purchases.values()) p.paid = true;
  await topup.check("dec-25");
  assert.equal((await topup.check("dec-25")).status, "credited");
  assert.equal(seller.signatures, 1);
});

test("credits never confirmed: flagged after 30 minutes, not before", async () => {
  const { seller, topup } = setup({ waitMs: 0 });
  seller.settledStatus = "processing";
  await topup.buy(ten);
  seller.now += 29 * 60 * 1000;
  assert.equal((await topup.check("dec-25")).status, "pending");
  seller.now += 2 * 60 * 1000;
  assert.equal((await topup.check("dec-25")).status, "needs_human");
});

test("a failed payment or a wrong credited amount stops for a person", async () => {
  const failed = setup();
  failed.seller.settledStatus = "failed";
  assert.equal((await failed.topup.buy(ten)).status, "needs_human");
  const wrong = setup();
  wrong.seller.creditedAmount = "1.00";
  const r = await wrong.topup.buy(ten);
  assert.equal(r.status, "needs_human");
  assert.match(r.reason!, /different amount/);
});

test("price caps and offers are checked before the wallet is asked", async () => {
  const cases: Array<[string, Partial<OpenRouterTopupOptions>, (s: FakeOpenRouter) => void]> = [
    ["OVER_PURCHASE_CAP", { maxTotalUsd: "10.49" }, () => {}],
    ["OVER_PURCHASE_CAP", { maxTotalUsd: "9.00" }, () => {}],
    ["OVER_DAILY_CAP", { maxPerDayUsd: "10.49" }, () => {}],
    ["QUOTE_FAILED", {}, (s) => { s.amountOverride = "9000000"; }],
    ["QUOTE_FAILED", {}, (s) => { s.lifeMs = 5_000; }],
    ["QUOTE_FAILED", {}, (s) => { s.quoteStatus = 500; }],
    ["NO_SUPPORTED_OFFER", {}, (s) => { s.chainId = 42431; }],
    ["NO_SUPPORTED_OFFER", {}, (s) => { s.currencies = [USDCE]; }],
    ["BLOCKED", {}, (s) => { s.chainId = 1; }],
  ];
  for (const [code, options, prepare] of cases) {
    const { seller, topup } = setup(options);
    prepare(seller);
    await assert.rejects(topup.buy(ten), refuses(code));
    assert.equal(seller.signatures, 0, code);
  }
  const usdce = setup({ token: "USDC.e" });
  assert.equal((await usdce.topup.buy(ten)).status, "credited");
});

test("the daily limit counts fees, spans purchases and frees up after 24 hours", async () => {
  const { seller, topup } = setup({ maxPerDayUsd: "21.00" });
  await topup.buy({ purchase: "a", creditsUsd: "10.00" });
  await topup.buy({ purchase: "b", creditsUsd: "10.00" });
  await assert.rejects(topup.buy({ purchase: "c", creditsUsd: "5.00" }), refuses("OVER_DAILY_CAP"));
  seller.now += 24 * 60 * 60 * 1000 + 1;
  assert.equal((await topup.buy({ purchase: "c", creditsUsd: "5.00" })).status, "credited");
  assert.equal(seller.transfers, 3);
});

test("a .kill file stops the payment", async () => {
  const stateDir = tempDir("twzrd-topup-state-");
  writeFileSync(join(stateDir, ".kill"), "");
  const early = setup({ stateDir });
  await assert.rejects(early.topup.buy(ten), refuses("BLOCKED"));
  assert.equal(early.seller.signatures, 0);
  assert.equal(early.topup.list()[0]!.status, "not_started");
});

test("the wallet says it signed nothing: the purchase can be tried again", async () => {
  const { seller, topup, make } = setup();
  const broke = make({ pay: async () => { throw new TopupNotSignedError("no funds"); } });
  await assert.rejects(broke.buy(ten), refuses("NOT_SIGNED"));
  assert.equal(topup.list()[0]!.status, "not_started");
  assert.equal((await topup.buy(ten)).status, "credited");
  assert.equal(seller.transfers, 1);
});

test("the wallet fails without saying so, or answers a different challenge: treated as maybe paid", async () => {
  const cases: Array<OpenRouterTopupOptions["pay"]> = [
    async () => { throw new Error("socket closed"); },
    async ({ response }) => credentialFor(response, (c) => { c.id = "other"; }),
    async ({ response }) => credentialFor(response, (c) => { c.request = Buffer.from('{"amount":"1"}').toString("base64url"); }),
    async () => "Payment not-json",
    async () => "Payment abc\r\nX-Evil: 1",
  ];
  for (const pay of cases) {
    const { seller, topup } = setup({ pay });
    const r = await topup.buy(ten);
    assert.equal(r.status, "needs_human");
    assert.equal(seller.requests.filter((q) => q.paid).length, 0);
    await assert.rejects(topup.buy({ purchase: "next", creditsUsd: "10.00" }), refuses("EARLIER_TOPUP_UNRESOLVED", true));
  }
});

test("a person can close a stuck purchase, but not as unpaid while it could still land", async () => {
  const { seller, topup, recordDir } = setup({ waitMs: 0 });
  seller.paidReply = "never_arrives";
  await topup.buy(ten);
  const close = { purchase: "dec-25", outcome: "not_paid" as const, recordDir, now: seller.clock };
  await assert.rejects(closeTopup({ ...close, note: "nothing in the wallet" }), refuses("TOO_EARLY_TO_CLOSE", true));
  seller.now += 11 * 60 * 1000;
  await assert.rejects(closeTopup({ ...close, note: " " }), refuses("INVALID_REQUEST"));
  assert.equal((await closeTopup({ ...close, note: "nothing in the wallet" })).status, "closed_not_paid");
  seller.paidReply = "ok";
  assert.equal((await topup.buy(ten)).status, "closed_not_paid");
  await topup.buy({ purchase: "dec-25-b", creditsUsd: "10.00" });
  assert.deepEqual([seller.signatures, seller.transfers], [2, 1]);
});

test("separate accounts do not block each other", async () => {
  const { seller, topup, make } = setup({ waitMs: 0 });
  seller.paidReply = "never_arrives";
  await topup.buy(ten);
  seller.paidReply = "ok";
  assert.equal((await make({ account: "team-b", waitMs: 60_000 }).buy(ten)).status, "credited");
});

test("a purchase name cannot be reused for a different amount", async () => {
  const { topup } = setup();
  await topup.buy(ten);
  await assert.rejects(topup.buy({ ...ten, creditsUsd: "5.00" }), refuses("PURCHASE_NAME_REUSED"));
  assert.equal((await topup.buy({ ...ten, creditsUsd: "10" })).status, "credited");
});

test("a damaged record refuses to pay", async () => {
  const { seller, topup, file } = setup();
  await topup.buy(ten);
  const good = readFileSync(file, "utf8");
  for (const bad of ["", "{", '{"v":2,"purchases":[]}', '{"v":1}', good.replace(/"totalMicro": "\d+",/, ""), good.replace('"credited"', '"done"')]) {
    writeFileSync(file, bad);
    await assert.rejects(topup.buy({ purchase: "next", creditsUsd: "10.00" }), refuses("STATE_UNREADABLE", true));
  }
  assert.equal(seller.transfers, 1);
});

test("a changed price gets a new key only while nothing is signed", async () => {
  const { seller, topup } = setup();
  seller.quoteStatus = 409;
  await assert.rejects(topup.buy(ten), refuses("QUOTE_CHANGED"));
  const first = seller.requests[0]!.headers.get("idempotency-key");
  seller.quoteStatus = undefined;
  const r = await topup.buy(ten);
  assert.equal(r.status, "credited");
  assert.notEqual(r.idempotencyKey, first);
});

test("a purchase already paid outside this record is followed, not paid", async () => {
  const { seller, topup } = setup();
  seller.quoteStatus = 500;
  await assert.rejects(topup.buy(ten), refuses("QUOTE_FAILED"));
  seller.quoteStatus = undefined;
  const key = seller.requests[0]!.headers.get("idempotency-key")!;
  seller.purchases.set(key, { id: "pi_restored", credits: "10.00", status: "x", paid: true, charge: "10500000" });
  const r = await topup.buy(ten);
  assert.deepEqual([r.status, r.signedNow, r.totalUsd], ["credited", false, "10.5"]);
  assert.equal(seller.signatures, 0);
});

test("the key goes only to openrouter.ai, and is never recorded or quoted in an error", async () => {
  const { seller, topup, file, make } = setup();
  seller.location = "https://evil.example/api/v1/credits/purchases/pi_x";
  assert.equal((await topup.buy(ten)).status, "credited");
  for (const q of seller.requests) assert.ok(q.url.startsWith("https://openrouter.ai/api/v1/credits/purchases"), q.url);
  assert.ok(!readFileSync(file, "utf8").includes(TEST_KEY));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await assert.rejects(make({ managementKey: "secret-value\nX: 1" }).buy({ ...ten, purchase: "z" }), (err: Error) => refuses("INVALID_REQUEST")(err) && !err.message.includes("secret-value"));
});

test("seller text never reaches the caller", async () => {
  const { seller, topup } = setup();
  seller.quoteStatus = 403;
  await assert.rejects(topup.buy(ten), (err: Error) => refuses("QUOTE_FAILED")(err) && !/IGNORE/.test(err.message));
});

const child = (args: string[]) => new Promise<{ out: string; signal: string | null }>((done) => {
  const script = fileURLToPath(new URL("./helpers/topup-child.ts", import.meta.url));
  execFile(process.execPath, ["--import", "tsx", script, ...args], { timeout: 60_000 }, (err, out) => done({ out: out.trim(), signal: (err as { signal?: string } | null)?.signal ?? null }));
});

test("six processes buy at once: one signature in total", async () => {
  for (const names of [Array(6).fill("same"), ["a", "b", "c", "d", "e", "f"]] as string[][]) {
    const recordDir = tempDir("twzrd-topup-race-");
    const count = join(recordDir, "count.txt");
    const results = await Promise.all(names.map((name) => child([recordDir, count, name, "ok"])));
    const parsed = results.map((r) => JSON.parse(r.out) as { signedNow?: boolean; code?: string });
    assert.equal(readFileSync(count, "utf8"), "x", JSON.stringify(parsed));
    assert.equal(parsed.filter((r) => r.signedNow).length, 1);
    for (const r of parsed) assert.ok(r.code === undefined || r.code === "EARLIER_TOPUP_UNRESOLVED", r.code);
  }
});

test("the process dies while the wallet is signing: the next run does not sign", async () => {
  const recordDir = tempDir("twzrd-topup-crash-");
  const count = join(recordDir, "count.txt");
  assert.equal((await child([recordDir, count, "dec-25", "crash"])).signal, "SIGKILL");
  assert.ok(existsSync(join(recordDir, "default.json")));
  assert.deepEqual(JSON.parse((await child([recordDir, count, "dec-25", "ok"])).out), { status: "pending", signedNow: false });
  assert.deepEqual(JSON.parse((await child([recordDir, count, "other", "ok"])).out), { code: "EARLIER_TOPUP_UNRESOLVED" });
  assert.equal(readFileSync(count, "utf8"), "x");
});

test("a .kill that lands while the claim is being written still stops the signature", async () => {
  const stateDir = tempDir("twzrd-topup-state-");
  const { seller, topup, make, file } = setup({ stateDir });
  // Hold the record's lock from the quote on, so the claim waits; the .kill lands during that wait.
  const lock = `${file}.lock`;
  const held = make({ fetch: (async (url: string, init: RequestInit) => {
    const reply = await seller.fetch(url, init);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, hostname: "test", acquiredAt: Date.now(), token: "t" }));
    setTimeout(() => { writeFileSync(join(stateDir, ".kill"), ""); renameSync(lock, `${lock}.done`); }, 400);
    return reply;
  }) as typeof globalThis.fetch });
  await assert.rejects(held.buy(ten), refuses("BLOCKED"));
  assert.equal(seller.signatures, 0);
  assert.equal(topup.list()[0]!.status, "not_started");
});

test("twzrd-topup lists, checks and closes, and never pays", async () => {
  const { seller, topup, recordDir } = setup({ waitMs: 0, now: undefined });
  const printed: string[] = [];
  const cli = (args: string[], io: TopupCliIo = {}) => runTopupCli([...args, "--dir", recordDir], { print: (t) => printed.push(t), fetch: seller.fetch, isTty: true, ...io });
  assert.equal(await cli(["list"]), 0);
  assert.match(printed.pop()!, /no top-ups recorded/);
  seller.now = Date.now();
  seller.paidReply = "never_arrives";
  await topup.buy(ten);
  assert.equal(await cli(["list"]), 0);
  assert.match(printed.pop()!, /dec-25 {2}pending .*\n[^]*recipient[^]*idempotency key/);
  assert.equal(await cli(["close", "dec-25", "--not-paid", "--note", "x"], { isTty: false }), 2);
  assert.equal(await cli(["close", "dec-25", "--not-paid", "--note", "x"], { ask: async () => "yes" }), 1);
  assert.equal(await cli(["close", "dec-25", "--not-paid", "--note", "x"], { ask: async () => "dec-25" }), 1);
  assert.match(printed.pop()!, /wait 10 minutes/);
  assert.equal(await cli(["close", "dec-25", "--paid", "--not-paid"]), 2);
  assert.equal(await cli(["close", "dec-25", "--paid", "--note", "tx 0x1"], { ask: async () => "dec-25" }), 0);
  assert.equal(topup.list()[0]!.status, "closed_paid");
  assert.equal(await cli(["check", "nope"]), 1);
  assert.equal(await cli(["pay", "dec-25"]), 2);
  assert.equal(seller.signatures, 1);
});
