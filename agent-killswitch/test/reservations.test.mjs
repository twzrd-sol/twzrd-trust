import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Ledger } from "../dist/ledger.js";
import { createToolGuard, ToolNotSentError } from "../dist/tool-guard.js";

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
  writeFileSync(join(store, randomUUID() + ".json"), "{}");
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

// Each of these makes a file operation fail by what is on disk, not by
// permissions, so it also fails for root.

test("a bill above the estimate reaches the ledger when its hold cannot be rewritten", t => {
  const { reopen, store } = fixture(t);
  const ledger = reopen();
  const id = ledger.hold(10, 0.01);
  renameSync(store, store + ".away");
  writeFileSync(store, "not a directory");
  ledger.settle(id, { ...bill(), cost_usd: 5 });
  assert.equal(ledger.window().dayUsd, 5);
  rmSync(store);
  renameSync(store + ".away", store);
  assert.equal(reopen().window().dayUsd, 5, "the bill, not the old estimate, after a restart");
});

test("a bill that reaches neither the hold nor the ledger still counts in memory and can be retried", t => {
  const { path, reopen, store } = fixture(t);
  const ledger = reopen();
  const id = ledger.hold(10, 0.01);
  renameSync(store, store + ".away");
  writeFileSync(store, "not a directory");
  mkdirSync(path);
  assert.throws(() => ledger.settle(id, { ...bill(), cost_usd: 5 }));
  rmSync(path, { recursive: true });
  assert.equal(ledger.window().dayUsd, 5);
  ledger.settle(id, { ...bill(), cost_usd: 5 });
  assert.equal(ledger.window().dayUsd, 5);
});

test("only the hold directory is private: missing parents get normal permissions", t => {
  const { path } = fixture(t);
  const nested = join(dirname(path), "state", "deep", "ledger.jsonl");
  new Ledger(nested).hold(1, 0.1);
  const mode = p => statSync(p).mode & 0o777;
  const normal = 0o777 & ~process.umask();
  assert.equal(mode(join(dirname(path), "state")), normal);
  assert.equal(mode(dirname(nested)), normal);
  assert.equal(mode(nested + ".reservations"), 0o700);
});

test("a tool hold left behind says what it was for, and the refusal says it is there", t => {
  const { path, store } = fixture(t);
  const config = { ledgerPath: path, killFilePath: path + ".kill", pauseFilePath: path + ".pause",
    allowedTools: ["search"], maxCostPerCallUsd: 0.01, maxUsdPerHour: 0.01, maxUsdPerDay: 1 };
  killedWriter(path, `
    import { createToolGuard } from "${new URL("../dist/tool-guard.js", import.meta.url)}";
    createToolGuard(${JSON.stringify(config)}).authorize({ tool: "search", worstCaseUsd: 0.01, requestId: "req-7" });
  `);
  const [name] = readdirSync(store);
  const saved = JSON.parse(readFileSync(join(store, name), "utf8"));
  assert.equal(saved.name, "search");
  assert.equal(saved.requestId, "req-7");
  const refused = createToolGuard(config).authorize({ tool: "search", worstCaseUsd: 0.01 });
  assert.equal(refused.code, "budget_exceeded");
  assert.match(refused.message, /\$0\.01 of that is held by 1 call another process left open/);
  assert.ok(!refused.message.includes(store), "an agent reads this message: it must not name the file that frees budget");
});

test("a tool hold does not expire, however old", t => {
  const { reopen } = fixture(t);
  reopen().hold(0, 0.5, Date.now() - 30 * 86_400_000, true);
  assert.deepEqual(reopen().window(), { minuteTokens: 0, hourUsd: 0.5, dayUsd: 0.5 });
});

test("a hold stamped later than the clock still counts", t => {
  const { reopen } = fixture(t);
  reopen().hold(10, 0.5, Date.now() + 3_600_000);
  assert.deepEqual(reopen().window(), { minuteTokens: 10, hourUsd: 0.5, dayUsd: 0.5 });
});

test("a hold is found through a symlink to the ledger and through its real path", t => {
  const { path, reopen } = fixture(t);
  writeFileSync(path, "");
  const link = path + ".link";
  symlinkSync(path, link);
  new Ledger(link).hold(10, 0.5);
  assert.equal(reopen().window().dayUsd, 0.5);
});

test("an unreadable hold is named, and a file that is not a hold is ignored", t => {
  const { reopen, store } = fixture(t);
  reopen().hold(10, 0.5);
  const [name] = readdirSync(store);
  writeFileSync(join(store, "._" + name), "metadata a copy tool left");
  assert.equal(reopen().window().dayUsd, 0.5);
  writeFileSync(join(store, name), "{");
  assert.throws(() => reopen(), error => error.message.includes(join(store, name)));
});

test("an expired chat hold that cannot be deleted does not stop the ledger", async t => {
  const { reopen, store } = fixture(t);
  reopen().hold(10, 0.5, Date.now() - 86_400_000 + 300);
  const later = reopen();
  const file = join(store, readdirSync(store)[0]);
  rmSync(file);
  mkdirSync(file);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(later.window().dayUsd, 0);
  assert.equal(later.inFlight(), 0);
});

test("a failed hold write leaves no temporary file", t => {
  const { reopen, store } = fixture(t);
  const ledger = reopen();
  for (const step of ["fsyncSync", "renameSync"]) {
    const real = fs[step];
    const restore = () => { fs[step] = real; syncBuiltinESMExports(); };
    t.after(restore);
    fs[step] = () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); };
    syncBuiltinESMExports();
    assert.throws(() => ledger.hold(10, 0.5), /no space/, step);
    restore();
    assert.deepEqual(readdirSync(store), []);
    assert.equal(ledger.inFlight(), 0);
  }
});

test("a hold directory that cannot be listed stops startup", t => {
  const { reopen, store } = fixture(t);
  writeFileSync(store, "not a directory");
  assert.throws(reopen, { code: "ENOTDIR" });
});

test("a tool that was never sent reports its own error when the hold cannot be released", async t => {
  const { path, store } = fixture(t);
  const guard = createToolGuard({ ledgerPath: path, killFilePath: path + ".kill", pauseFilePath: path + ".pause",
    allowedTools: ["search"], maxCostPerCallUsd: 1, maxUsdPerHour: 1, maxUsdPerDay: 1 });
  await assert.rejects(guard.run({ tool: "search", worstCaseUsd: 0.4 }, async () => {
    const file = join(store, readdirSync(store)[0]);
    rmSync(file);
    mkdirSync(file);
    throw new ToolNotSentError("refused before sending");
  }), /refused before sending/);
  assert.equal(guard.spend().dayUsd, 0.4, "the hold keeps counting");
});

test("the refusal counts only tool holds: an old chat hold is not in the hourly total", t => {
  const { path, reopen } = fixture(t);
  reopen().hold(10, 0.7, Date.now() - 2 * 3_600_000);
  reopen().hold(0, 0.2, Date.now(), true, { name: "search" });
  const refused = createToolGuard({ ledgerPath: path, killFilePath: path + ".kill", pauseFilePath: path + ".pause",
    allowedTools: ["search"], maxCostPerCallUsd: 1, maxUsdPerHour: 1, maxUsdPerDay: 5 })
    .authorize({ tool: "search", worstCaseUsd: 0.9 });
  assert.match(refused.message, /on top of \$0\.2 this hour \(\$0\.2 of that is held by 1 call another/);
});

test("a bill that is not a number leaves the hold at its estimate", t => {
  const { reopen } = fixture(t);
  const ledger = reopen();
  const id = ledger.hold(10, 0.5);
  ledger.append = () => { throw Error("write failed"); };
  assert.throws(() => ledger.settle(id, { ...bill(), cost_usd: NaN }), /write failed/);
  assert.equal(ledger.window().dayUsd, 0.5);
});

test("holds made through a symlink survive its target being created", t => {
  const { path, reopen } = fixture(t);
  const link = path + ".link";
  symlinkSync(path, link);
  new Ledger(link).hold(10, 0.5);
  writeFileSync(path, "");
  const again = new Ledger(link);
  again.load();
  assert.equal(again.window().dayUsd, 0.5);
  assert.equal(reopen().window().dayUsd, 0.5);
});
