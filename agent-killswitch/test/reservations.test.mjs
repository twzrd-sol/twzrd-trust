import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../dist/ledger.js";
import { createToolGuard } from "../dist/tool-guard.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ks-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.jsonl");
  const reopen = () => {
    const ledger = new Ledger(path);
    ledger.load();
    return ledger;
  };
  return { path, reopen, store: path + ".reservations" };
}

const bill = () => ({
  timestamp: new Date().toISOString(), model: "test", prompt_tokens: 1, completion_tokens: 2,
  total_tokens: 3, cost_usd: 0.02, allowed: true, veto_reason: null, request_id: "r",
});

function killedWriter(path, code) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { Ledger } from "${new URL("../dist/ledger.js", import.meta.url)}";
    const ledger = new Ledger(process.argv[1]);
    ledger.load();
    ${code}
    process.kill(process.pid, "SIGKILL");
  `, path], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.signal, "SIGKILL", result.stderr);
}

test("SIGKILL before settlement preserves active reservations across repeated restarts", t => {
  const { path, reopen } = fixture(t);
  killedWriter(path, "ledger.hold(90, 0.04); ledger.hold(20, 0.01);");
  for (const ledger of [reopen(), reopen()]) {
    assert.deepEqual(ledger.reservationStats(), { in_flight: 2, reservations_recovered: 2, reservations_lost_in_memory: 0 });
    assert.deepEqual(ledger.window(), { minuteTokens: 110, hourUsd: 0.05, dayUsd: 0.05 });
    const id = ledger.hold(5, 0.01);
    ledger.release(id);
    assert.equal(ledger.inFlight(), 2);
  }
});

test("a killed tool writer cannot free the daily budget for a retry", t => {
  const { path } = fixture(t);
  const config = { ledgerPath: path, killFilePath: path + ".kill", pauseFilePath: path + ".pause",
    allowedTools: ["search"], maxCostPerCallUsd: 0.01, maxUsdPerHour: 0.01, maxUsdPerDay: 0.01 };
  killedWriter(path, `
    import { createToolGuard } from "${new URL("../dist/tool-guard.js", import.meta.url)}";
    const guard = createToolGuard(${JSON.stringify(config)});
    if (!guard.authorize({tool: "search", worstCaseUsd: 0.01}).allowed) throw Error("unexpected veto");
  `);
  const retry = createToolGuard(config).authorize({ tool: "search", worstCaseUsd: 0.01 });
  assert.equal(retry.code, "budget_exceeded");
});

test("crash after ledger append before hold cleanup counts the bill exactly once", t => {
  const { path, reopen, store } = fixture(t);
  killedWriter(path, `
    const id = ledger.hold(100, 0.05);
    const append = ledger.append.bind(ledger);
    ledger.append = line => { append(line); process.kill(process.pid, "SIGKILL"); };
    ledger.settle(id, ${JSON.stringify(bill())});
  `);
  assert.equal(readdirSync(store).length, 1);
  assert.equal(reopen().reservationStats().reservations_recovered, 0);
  assert.equal(reopen().window().dayUsd, 0.02);
  assert.deepEqual(readdirSync(store), []);
});

test("failed append retains higher bill and settlement retry closes only once", t => {
  const { path, reopen } = fixture(t);
  const ledger = reopen();
  const id = ledger.hold(1, 0.01);
  const append = ledger.append.bind(ledger);
  ledger.append = () => { throw Error("write failed"); };
  assert.throws(() => ledger.settle(id, bill()), /write failed/);
  assert.equal(reopen().window().dayUsd, 0.02);
  ledger.append = append;
  ledger.settle(id, bill());
  assert.throws(() => ledger.settle(id, bill()), /closed/);
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1);
  assert.equal(reopen().window().dayUsd, 0.02);
});

test("missing backing is visible, invalid holds fail closed and partial temp files are inert", t => {
  const { reopen, store } = fixture(t);
  const ledger = reopen();
  ledger.hold(1, 0.01);
  rmSync(join(store, readdirSync(store)[0]));
  assert.equal(ledger.reservationStats().reservations_lost_in_memory, 1);
  assert.equal(ledger.window().dayUsd, 0.01);
  writeFileSync(join(store, "incomplete.tmp"), "{");
  writeFileSync(join(store, "invalid.json"), "{}");
  assert.throws(reopen, /Invalid budget reservation/);
});

test("a reservation write failure does not admit a memory-only request", t => {
  const { reopen, store } = fixture(t);
  const ledger = reopen();
  writeFileSync(store, "blocked");
  assert.throws(() => ledger.hold(10, 0.1));
  assert.equal(ledger.inFlight(), 0);
});

test("stale chat holds expire, releases remain closed after restart", t => {
  const { reopen, store } = fixture(t);
  const ledger = reopen();
  ledger.hold(12, 0.1, Date.now() - 86400001);
  ledger.release(ledger.hold(20, 0.2));
  writeFileSync(join(store, "orphan.tmp"), "{");
  assert.equal(reopen().inFlight(), 0);
  assert.equal(reopen().window().dayUsd, 0);
});

for (const tool of [false, true]) {
  const kind = tool ? "tool" : "chat";
  test(`a ${kind} hold another process released stops counting in this one`, t => {
    const { reopen } = fixture(t);
    const owner = reopen();
    const id = owner.hold(10, 0.5, Date.now(), tool);
    const peer = reopen();
    assert.equal(peer.window().dayUsd, 0.5);
    owner.release(id);
    assert.equal(peer.window().dayUsd, 0);
    assert.equal(peer.inFlight(), 0);
  });

  test(`a ${kind} hold another process settled is counted once, at the bill`, t => {
    const { reopen } = fixture(t);
    const owner = reopen();
    const id = owner.hold(10, 0.5, Date.now(), tool);
    const peer = reopen();
    owner.settle(id, bill());
    assert.equal(peer.window().dayUsd, 0.02);
    assert.equal(peer.inFlight(), 0);
  });
}

test("a settlement that lands between the hold check and the ledger read is not missed", t => {
  const { reopen } = fixture(t);
  const owner = reopen();
  const id = owner.hold(10, 0.5);
  const peer = reopen();
  const refresh = peer.refresh.bind(peer);
  let landed = false;
  // The other process settles at the worst moment: whichever read comes
  // second in window() must be able to see the bill or the hold.
  peer.refresh = (...args) => {
    const before = refresh(...args);
    if (!landed) {
      landed = true;
      owner.settle(id, bill());
    }
    return before;
  };
  assert.ok(peer.window().dayUsd >= 0.02);
  assert.equal(peer.window().dayUsd, 0.02);
});

test("a recovered hold still counts while its directory cannot be listed", t => {
  const { reopen, store } = fixture(t);
  reopen().hold(10, 0.5);
  const later = reopen();
  renameSync(store, store + ".away");
  assert.equal(later.window().dayUsd, 0.5);
});
