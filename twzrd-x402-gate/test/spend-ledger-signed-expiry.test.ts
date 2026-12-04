/**
 * A signed hold counts until the later of its hourly window and the expiry its
 * signer recorded (the authorization's validBefore), on the file spend ledger.
 * So does its commit, by a settlement claim or as an orphan: from the commit,
 * for the later of an hour and that expiry.
 *
 * The ledger keeps no state between calls: every call replays the file. So
 * each case reads two ways: spentMicro (the lock-free snapshot) and
 * reserveAsync (the locked path that guards the cap), and a fresh instance
 * that replays the same bytes. createMemorySpendLedger (policy-runtime.ts) has
 * no holds and no markSigned, so there is no in-memory hold ledger to change.
 *
 * Run: npx tsx --test test/spend-ledger-signed-expiry.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { signedHoldExpiryMs, signedValidBeforeMs } from "../src/payment-binding.js";
import { createFileSpendLedger } from "../src/spend-ledger-file.js";

const HOUR = 3_600_000;
const T = Date.UTC(2026, 10, 26, 12, 0, 0);
const CAP = 10n; // one hold of 10 fills it

type Row = Record<string, unknown> & { type?: string; hold_id?: string };

function tmpLedger(t: { after: (fn: () => void) => void }, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-signed-expiry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, `${name}.jsonl`);
}
const rows = (file: string): Row[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
const signedRow = (file: string, holdId: string) => rows(file).find((row) => row.type === "hold_signed" && row.hold_id === holdId);

/** spentMicro from a fresh instance replaying the file (the writer's own reads are asserted separately). */
const spent = (file: string, at: number, scope = "s"): bigint => createFileSpendLedger(file).spentMicro(scope, HOUR, at);
/** Whether a cap-filling reservation is refused at `at` (the locked path); an accepted probe is released again. */
async function capFull(file: string, at: number, scope = "s"): Promise<boolean> {
  const ledger = createFileSpendLedger(file);
  const id = `probe-${at}`;
  if (!await ledger.reserveAsync(scope, CAP, id, CAP, HOUR, at)) return true;
  assert.equal(await ledger.releaseAsync(id), true);
  return false;
}

test("a signed hold with an expiry counts past its hour until the expiry, on both read paths", async (t) => {
  const file = tmpLedger(t, "counted");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  const expiresAt = T + 2 * HOUR;
  assert.equal(await ledger.markSignedAsync("h", expiresAt), true);
  assert.equal(signedRow(file, "h")?.expires_at, expiresAt, "the hold_signed row records the expiry");

  for (const at of [T + HOUR / 2, T + HOUR, T + HOUR + 1, T + 61 * 60_000, expiresAt - 1]) {
    assert.equal(ledger.spentMicro("s", HOUR, at), CAP, `counted at T+${at - T} ms (writer)`);
    assert.equal(spent(file, at), CAP, `counted at T+${at - T} ms (fresh replay)`);
    assert.equal(await capFull(file, at), true, `cap full at T+${at - T} ms (locked reserve)`);
  }
});

test("past its expiry a signed hold stops counting (validBefore is exclusive)", async (t) => {
  const file = tmpLedger(t, "expired");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  const expiresAt = T + 2 * HOUR;
  assert.equal(await ledger.markSignedAsync("h", expiresAt), true);
  for (const at of [expiresAt, expiresAt + 1, expiresAt + 1_000, T + 365 * 24 * HOUR]) {
    assert.equal(ledger.spentMicro("s", HOUR, at), 0n, `free at T+${at - T} ms (writer)`);
    assert.equal(spent(file, at), 0n, `free at T+${at - T} ms (fresh replay)`);
    assert.equal(await capFull(file, at), false, `a new reservation fits at T+${at - T} ms`);
  }
  // Still an open hold: the expiry only ends its count, never resolves it.
  assert.equal(await ledger.releaseAsync("h"), false, "a signed hold is still never released");
  assert.equal(await ledger.commitAsync("h", "late-settle"), true, "a late settlement still commits it");
});

test("an expiry earlier than the hour does not shorten the hour", async (t) => {
  const file = tmpLedger(t, "short");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  assert.equal(await ledger.markSignedAsync("h", T + 300_000), true);
  assert.equal(spent(file, T + 30 * 60_000), CAP);
  assert.equal(spent(file, T + HOUR), CAP);
  assert.equal(spent(file, T + HOUR + 1), 0n);
});

test("a signed hold without an expiry is unchanged: it counts for its hour only, and its row has no expires_at", async (t) => {
  const file = tmpLedger(t, "no-expiry");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  assert.equal(await ledger.markSignedAsync("h"), true);
  assert.equal(Object.hasOwn(signedRow(file, "h")!, "expires_at"), false, "the row is byte-shaped as before");
  assert.equal(spent(file, T + HOUR), CAP, "counted through the last ms of its hour");
  assert.equal(await capFull(file, T + HOUR), true);
  assert.equal(spent(file, T + HOUR + 1), 0n, "free one ms later");
  assert.equal(await capFull(file, T + HOUR + 1), false);
});

test("an unsigned hold ignores expiry: a release still frees it", async (t) => {
  const file = tmpLedger(t, "unsigned");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  assert.equal(await ledger.releaseAsync("h"), true);
  assert.equal(await ledger.markSignedAsync("h", T + 2 * HOUR), false, "a released hold cannot be signed");
  assert.equal(spent(file, T + 1), 0n);
});

test("a commit keeps the expiry: a settlement claim is the seller's word, so the spend counts until the later of the commit's hour and the expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T }); // the ledger stamps a commit with Date.now()
  const file = tmpLedger(t, "settled");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  const expiresAt = T + 10 * HOUR;
  assert.equal(await ledger.markSignedAsync("h", expiresAt), true);
  const committedAt = T + 30 * 60_000;
  t.mock.timers.setTime(committedAt);
  assert.equal(await ledger.commitAsync("h", "tx-1"), true);
  const [commit] = rows(file).filter((row) => row.type === "commit");
  assert.equal(commit.at, committedAt);
  assert.equal(Object.hasOwn(commit, "expires_at"), false, "the commit row is unchanged: replay reads the expiry from the hold_signed row");
  for (const at of [committedAt, committedAt + HOUR, committedAt + HOUR + 1, T + 5 * HOUR, expiresAt - 1]) {
    assert.equal(ledger.spentMicro("s", HOUR, at), CAP, `counted once at T+${at - T} ms (writer)`);
    assert.equal(spent(file, at), CAP, `counted once at T+${at - T} ms (fresh replay)`);
    assert.equal(await capFull(file, at), true, `cap full at T+${at - T} ms (locked reserve)`);
  }
  for (const at of [expiresAt, expiresAt + 1]) {
    assert.equal(ledger.spentMicro("s", HOUR, at), 0n, `free at T+${at - T} ms (writer)`);
    assert.equal(spent(file, at), 0n, `free at T+${at - T} ms (fresh replay)`);
    assert.equal(await capFull(file, at), false, `a new reservation fits at T+${at - T} ms`);
  }
  assert.equal(await ledger.commitAsync("h", "tx-2"), false, "the commit is final");
});

test("a commit at or after the expiry counts for its own hour only", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T });
  const file = tmpLedger(t, "late-commit");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  const expiresAt = T + 2 * HOUR;
  assert.equal(await ledger.markSignedAsync("h", expiresAt), true);
  t.mock.timers.setTime(expiresAt);
  assert.equal(await ledger.commitAsync("h", "tx-late"), true);
  assert.equal(spent(file, expiresAt + HOUR), CAP, "counted for the commit's hour");
  assert.equal(spent(file, expiresAt + HOUR + 1), 0n, "and no longer");
});

test("a reused settlement reference commits the second signed hold at its own amount, and it counts until its expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T });
  const file = tmpLedger(t, "duplicate");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", 4n, "h1", undefined, HOUR, T), true);
  assert.equal(await ledger.markSignedAsync("h1"), true, "no expiry: hold 1 counts for its hour");
  assert.equal(await ledger.commitAsync("h1", "tx-same"), true);
  assert.equal(await ledger.reserveAsync("s", 6n, "h2", undefined, HOUR, T), true);
  assert.equal(await ledger.markSignedAsync("h2", T + 10 * HOUR), true);
  assert.equal(await ledger.commitAsync("h2", "tx-same"), false, "the seller reuses the reference");
  assert.equal(spent(file, T + HOUR), 10n);
  assert.equal(spent(file, T + HOUR + 1), 6n, "hold 1 leaves with its hour; hold 2 counts until its expiry");
  assert.equal(spent(file, T + 10 * HOUR - 1), 6n);
  assert.equal(spent(file, T + 10 * HOUR), 0n);
});

test("markSignedAsync refuses an expiry that is not a finite, non-negative time and leaves the hold unsigned", async (t) => {
  const file = tmpLedger(t, "bad-arg");
  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("s", CAP, "h", CAP, HOUR, T), true);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    await assert.rejects(ledger.markSignedAsync("h", bad), RangeError);
  }
  assert.equal(rows(file).some((row) => row.type === "hold_signed"), false, "nothing was written");
  assert.equal(await ledger.releaseAsync("h"), true, "the hold is still unsigned");
});

/* ------------------------------------------------------------------ */
/* Files written before this field                                      */
/* ------------------------------------------------------------------ */

const sha256 = (line: string) => createHash("sha256").update(line).digest("hex");
/** Serialize rows as a chained ledger file: each prev is the sha256 of the line before it. */
function writeChain(file: string, list: Array<Record<string, unknown>>): void {
  let prev = "genesis";
  const lines = list.map((row) => { const line = JSON.stringify({ ...row, prev }); prev = sha256(line); return line; });
  writeFileSync(file, `${lines.join("\n")}\n`);
}
/** The owner identity this process writes, read back from a row it wrote. */
async function localIdentity(t: { after: (fn: () => void) => void }): Promise<string> {
  const file = tmpLedger(t, "identity");
  await createFileSpendLedger(file).reserveAsync("id", 0n, "id", undefined, HOUR, Date.now());
  return rows(file)[0].hostname as string;
}

test("a 0.28.x ledger (hold_signed rows with no expires_at) loads and counts each signed hold for its hour only", async (t) => {
  const file = tmpLedger(t, "old");
  const hostname = await localIdentity(t);
  const owner = { pid: process.pid, hostname };
  // The exact row shapes 0.28.1 writes: a 0.27.0 commit, then a v2 hold and its hold_signed.
  writeChain(file, [
    { at: T - 10, scope: "s", micro: "3" },
    { v: 2, type: "hold", hold_id: "old-h", at: T, scope: "s", micro: "0", hold_micro: "7", ...owner, signed: false },
    { v: 2, type: "hold_signed", hold_id: "old-h", at: T + 5, scope: "s", micro: "0", hold_micro: "7", ...owner, signed: true },
  ]);
  const ledger = createFileSpendLedger(file);
  assert.equal(ledger.spentMicro("s", HOUR, T), 10n, "the 0.27.0 commit and the signed hold");
  assert.equal(ledger.spentMicro("s", HOUR, T + HOUR - 10), 10n);
  assert.equal(ledger.spentMicro("s", HOUR, T + HOUR), 7n, "the commit has left its hour; the hold has not");
  assert.equal(ledger.spentMicro("s", HOUR, T + HOUR + 1), 0n, "an old signed hold counts for its hour only, as before");
  assert.equal(await ledger.releaseAsync("old-h"), false, "it is still a signed hold");

  // The same file keeps growing with the new field; the old hold keeps its old rule.
  assert.equal(await ledger.reserveAsync("s", 2n, "new-h", undefined, HOUR, T + 10), true);
  assert.equal(await ledger.markSignedAsync("new-h", T + 3 * HOUR), true);
  const reread = createFileSpendLedger(file);
  assert.equal(reread.spentMicro("s", HOUR, T + 2 * HOUR), 2n, "only the hold with an expiry outlives its hour");
  assert.equal(reread.spentMicro("s", HOUR, T + 3 * HOUR), 0n);
});

test("a hold_signed row whose expires_at is not a finite, non-negative number fails closed", async (t) => {
  const hostname = await localIdentity(t);
  const owner = { pid: process.pid, hostname };
  for (const bad of ["soon", -5, null, true]) {
    const file = tmpLedger(t, `corrupt-${String(bad)}`);
    writeChain(file, [
      { v: 2, type: "hold", hold_id: "h", at: T, scope: "s", micro: "0", hold_micro: "7", ...owner, signed: false },
      { v: 2, type: "hold_signed", hold_id: "h", at: T + 5, scope: "s", micro: "0", hold_micro: "7", ...owner, signed: true, expires_at: bad },
    ]);
    assert.throws(() => createFileSpendLedger(file), /spend ledger corrupt row/, `expires_at ${JSON.stringify(bad)}`);
  }
});

/* ------------------------------------------------------------------ */
/* Orphan resolution                                                     */
/* ------------------------------------------------------------------ */

test("a dead owner's signed hold with an expiry is committed at resolution time and counts until the later of that hour and its expiry", async (t) => {
  const file = tmpLedger(t, "orphan");
  const modulePath = resolve("src/spend-ledger-file.ts");
  const expiresAt = Date.now() + 365 * 24 * HOUR;
  const script = `import {createFileSpendLedger} from ${JSON.stringify(modulePath)}; const l=createFileSpendLedger(process.argv[1]); await l.reserveAsync('s',9n,'dead-signed',undefined,3600000,Date.now()); await l.markSignedAsync('dead-signed',Number(process.argv[2]));`;
  await new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, file, String(expiresAt)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; child.stderr.setEncoding("utf8").on("data", (x) => { err += x; });
    child.on("error", fail); child.on("close", (code) => code === 0 ? done() : fail(new Error(err)));
  });
  assert.equal(signedRow(file, "dead-signed")?.expires_at, expiresAt, "the dead owner recorded its expiry");
  // A lock-free read resolves the orphan in its own snapshot, the same way.
  assert.equal(createFileSpendLedger(file).spentMicro("s", HOUR, Date.now() + 2 * HOUR), 9n, "lock-free read: still counted two hours on");

  const ledger = createFileSpendLedger(file);
  assert.equal(await ledger.reserveAsync("other", 1n, "trigger", undefined, HOUR, Date.now()), true, "a locked call settles the orphan");
  const commit = rows(file).find((row) => row.type === "commit" && row.hold_id === "dead-signed");
  assert.ok(commit, "the dead owner's signed hold is committed");
  assert.equal(commit.micro, "9");
  assert.equal(Object.hasOwn(commit, "expires_at"), false, "the commit row is unchanged");
  assert.equal(await ledger.commitAsync("dead-signed", "late-tx"), false, "first resolution is final");
  const resolvedAt = commit.at as number;
  for (const at of [resolvedAt + HOUR, resolvedAt + HOUR + 1, expiresAt - 1]) {
    assert.equal(ledger.spentMicro("s", HOUR, at), 9n, `counted at resolution + ${at - resolvedAt} ms`);
    assert.equal(spent(file, at), 9n, `counted at resolution + ${at - resolvedAt} ms (fresh replay)`);
  }
  assert.equal(spent(file, expiresAt), 0n, "free at the dead owner's expiry");
});

/* ------------------------------------------------------------------ */
/* Reading validBefore from a payment header (buyer-fetch's expiry)      */
/* ------------------------------------------------------------------ */

const header = (body: unknown) => Buffer.from(JSON.stringify(body)).toString("base64");

test("signedValidBeforeMs reads payload.authorization.validBefore (seconds) as ms, and nothing else", () => {
  const authorization = { from: "0xa", to: "0xb", value: "1", validAfter: "0", validBefore: "1795694400", nonce: "0x00" };
  assert.equal(signedValidBeforeMs(header({ x402Version: 2, accepted: {}, payload: { authorization, signature: "0x" } })), 1_795_694_400_000, "v2");
  assert.equal(signedValidBeforeMs(header({ x402Version: 1, scheme: "exact", network: "base", payload: { authorization, signature: "0x" } })), 1_795_694_400_000, "v1");
  assert.equal(signedValidBeforeMs(header({ payload: { authorization: { validBefore: 1_795_694_400 } } })), 1_795_694_400_000, "an integer");
  assert.equal(signedValidBeforeMs(header({ payload: { authorization: { validBefore: "0" } } })), 0);
  // A validBefore past the last Date is a never-expiring authorization: clamped, never Infinity.
  assert.equal(signedValidBeforeMs(header({ payload: { authorization: { validBefore: (2n ** 256n - 1n).toString() } } })), 8_640_000_000_000_000);
  for (const [why, value] of [
    ["no authorization (a Solana transaction)", header({ payload: { transaction: "AAAA" } })],
    ["no payload", header({ x402Version: 2 })],
    ["hex", header({ payload: { authorization: { validBefore: "0x6b0a9c40" } } })],
    ["negative", header({ payload: { authorization: { validBefore: "-1" } } })],
    ["fraction", header({ payload: { authorization: { validBefore: 1.5 } } })],
    ["empty", header({ payload: { authorization: { validBefore: "" } } })],
    ["not base64 JSON", "not a header"],
  ] as const) {
    assert.equal(signedValidBeforeMs(value), undefined, why);
  }
});

test("signedHoldExpiryMs: the earlier of the signed validBefore and signing time + maxValidityWindowSeconds", () => {
  const signedAt = 1_795_694_400_000; // a whole second
  const s = signedAt / 1000;
  const until = (seconds: number | string) => header({ payload: { authorization: { validBefore: String(seconds) } } });
  const opaque = header({ payload: { transaction: "AAAA" } });

  assert.equal(signedHoldExpiryMs([until(s + 120)], signedAt, 120, 300), (s + 120) * 1000, "a validBefore before the bound wins");
  assert.equal(signedHoldExpiryMs([until(s + 7 * 86_400)], signedAt, 7 * 86_400, 300), signedAt + 300_000, "a validBefore after the bound loses (Gateway batching, 7 days)");
  assert.equal(signedHoldExpiryMs([until(s + 300)], signedAt, 300, 300), signedAt + 300_000, "equal");
  assert.equal(signedHoldExpiryMs([until(s + 31_536_000)], signedAt, 31_536_000, 1e12), (s + 31_536_000) * 1000, "a raised cap: validBefore is earlier");
  assert.equal(signedHoldExpiryMs([until((2n ** 256n - 1n).toString())], signedAt, undefined, Number.MAX_SAFE_INTEGER), 8_640_000_000_000_000, "never past the last Date");
  assert.equal(signedHoldExpiryMs([until(s + 60), until(s + 120)], signedAt, 120, 300), (s + 120) * 1000, "several headers: the latest, then bounded");

  // The fallback (no readable validBefore): signing time + the offer timeout, bounded the same way.
  assert.equal(signedHoldExpiryMs([opaque], signedAt, 60, 300), signedAt + 60_000);
  assert.equal(signedHoldExpiryMs([opaque], signedAt, 7 * 86_400, 300), signedAt + 300_000);
  assert.equal(signedHoldExpiryMs([opaque], signedAt, undefined, 300), undefined, "nothing to go on: no expiry, the hour alone");
  assert.equal(signedHoldExpiryMs([], signedAt, 60, 300), undefined, "no payment header");
});
