/**
 * A random, repeatable world for the top-up guard: slow and broken wallets, lost
 * replies, late credits, stop files, crashes, and people who close purchases,
 * sometimes wrongly. It keeps its own account of where money went and checks the
 * guard's promises at the moment each payment leaves. No network, no keys.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeTopup, createOpenRouterTopup, TopupError, TopupNotSignedError, type TopupResult } from "../../src/openrouter-topup.js";
import type { TopupRecord } from "../../src/topup-store.js";
import { credentialFor, FakeOpenRouter, TEST_KEY } from "./fake-openrouter.js";

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MAX_TOTAL = 11, MAX_DAY = 16;
const NAMES = ["a", "b", "c", "d", "e"];
const CREDITS = ["5.00", "10.00"];
const STATES = ["credited", "credited", "processing", "failed", "awaiting_payment", "refunded"];
const micro = (usd: number) => BigInt(usd * 1e6);

/** What really happened to one purchase, kept apart from the guard's own record. */
type Truth = {
  sentAt?: number; expiresAt?: number; landedAt?: number; quoted?: bigint; cost: bigint;
  /** The guard has been told of a payment, or a person said it was paid. */
  known: boolean;
  /** The guard has been given any sign that a payment may exist, even a failed or unknown one. Never taken back. */
  told?: boolean;
  /** Credited in a reply the guard got, or closed by a person. */
  settled: boolean;
  closedNotPaid?: boolean;
};

export class TopupWorld {
  readonly seller = new FakeOpenRouter();
  readonly trace: string[] = [];
  readonly truth = new Map<string, Truth>();
  sends = 0;
  restores = 0;
  /** Kept here because the guard catches errors from the seller and the wallet, which would hide a failed check. */
  private broken?: unknown;
  private readonly file: string;
  private readonly kill: string;
  /** How far this computer's clock is behind the seller's. */
  private skew = 0;
  private depth = 0;
  private state: number;
  private hung: Array<{ name: string; answer: () => Promise<void> }> = [];
  private calm = false;
  /** The next answers arrive at once: used where the guard can only be as good as the seller's reply. */
  private steady = false;

  constructor(readonly seed: number, private readonly dir: string) {
    this.state = seed;
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "default.json");
    this.kill = join(dir, ".kill");
  }

  // --- chance ---------------------------------------------------------------
  private random(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }
  private chance(p: number): boolean { return !this.calm && this.random() < p; }
  private pick<T>(from: readonly T[]): T { return from[Math.floor(this.random() * from.length)]!; }

  // --- the world ------------------------------------------------------------
  private clock = () => this.seller.now - this.skew;
  private records(): TopupRecord[] {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as { purchases: TopupRecord[] }).purchases : [];
  }
  private unresolved = () => this.records().filter((r) => r.status === "paying" || r.status === "needs_human");
  private truthOf(name: string): Truth {
    let t = this.truth.get(name);
    if (!t) this.truth.set(name, t = { cost: 0n, known: false, settled: false });
    return t;
  }
  private note(text: string): void { this.trace.push(`${"  ".repeat(this.depth)}${new Date(this.seller.now).toISOString()} ${text}`); }

  /** What must hold when the wallet is asked, and again when the payment leaves. */
  private checkRoom(what: string, name: string, cost: bigint): void {
    assert.ok(!existsSync(this.kill), `${what} ${name} went past a stop file`);
    assert.ok(cost <= micro(MAX_TOTAL), `${what} ${name} was over the purchase limit`);
    let day = cost;
    for (const [other, t] of this.truth) {
      if (other === name) continue;
      assert.ok(t.sentAt === undefined || t.settled, `${what} ${name} while ${other} was unresolved`);
      if (t.known && t.landedAt !== undefined && t.landedAt > this.seller.now - DAY) day += t.cost;
    }
    assert.ok(day <= micro(MAX_DAY), `${what} ${name} made ${day} in 24 hours`);
  }

  /** The promises, checked against the truth as a payment leaves. */
  private checkSend(name: string, record: TopupRecord, cost: bigint): void {
    const now = this.seller.now;
    const mine = this.truthOf(name);
    this.sends += 1;
    this.note(`SEND ${name} ${cost}`);
    assert.equal(mine.sentAt, undefined, `${name} was sent twice`);
    assert.equal(mine.settled, false, `${name} was sent after it was settled`);
    assert.ok(!mine.known && !mine.told, `${name} was sent after the seller had reported a purchase or payment for it`);
    assert.ok(this.clock() < record.challengeExpiresAt!, `${name} was sent after its quote ran out`);
    this.checkRoom("sending", name, cost);
    Object.assign(mine, { sentAt: now, expiresAt: record.challengeExpiresAt! + this.skew, cost, quoted: cost });
  }

  private checkCredited(r: TopupResult): void {
    if (r.status !== "credited") return;
    const t = this.truthOf(r.purchase);
    assert.ok(t.landedAt !== undefined, `${r.purchase} is called credited but no money moved`);
    if (t.quoted !== undefined) assert.equal(t.cost, t.quoted, `${r.purchase} is called credited though the bill was higher than the quote`);
  }

  private land(name: string): void {
    const t = this.truthOf(name);
    t.landedAt ??= this.seller.now;
  }

  /** The seller, as this computer sees it. After `die` it never answers: the process is gone. */
  private fetchFor = (die: () => void) => (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const paying = headers.has("payment-authorization");
    const key = headers.get("idempotency-key");
    const record = this.records().find((r) => key ? r.idempotencyKey === key : url.endsWith(`/${r.purchaseId}`));
    if (paying) {
      try {
        assert.ok(record, "a payment left with no record of it");
        this.checkSend(record.purchase, record, BigInt(this.seller.purchases.get(key!)!.charge));
      } catch (err) { this.broken ??= err; throw err; }
      this.seller.paidReply = this.calm ? "ok" : this.pick(["ok", "ok", "ok", "lost", "never_arrives", "503_named", "503_blank", "400"] as const);
      this.note(`  reply: ${this.seller.paidReply}`);
    } else if (!this.steady && this.chance(0.1)) await this.meanwhile("while asking the seller");
    if (!this.steady && this.chance(0.08) && !paying) throw new TypeError("fetch failed");
    try {
      let reply = await this.seller.fetch(url, init);
      const sold = record && [...this.seller.purchases].find(([k, p]) => k === record.idempotencyKey || p.id === record.purchaseId)?.[1];
      if (sold?.paid && reply.ok) {
        const t = this.truthOf(record!.purchase);
        if (reply.status === 202 && this.chance(0.1)) {
          // OpenRouter's way of saying it does not know.
          this.note("  503, naming the purchase");
          t.told = true;
          return new Response(JSON.stringify({ error: { metadata: { purchase_id: sold.id } } }), { status: 503 });
        }
        // Some replies lose their body on the way, and some carry a receipt, not always one that can be read.
        const garbled = this.chance(0.15);
        const receipt = this.chance(0.3) ? this.pick([`0x${"cd".repeat(32)}`, "not a receipt"]) : undefined;
        if (garbled || receipt) {
          const headers = new Headers(reply.headers);
          if (receipt) headers.set("Payment-Receipt", receipt);
          reply = new Response(garbled ? "<html>" : await reply.text(), { status: reply.status, headers });
          this.note(`  ${garbled ? "no readable body" : "full reply"}, ${receipt ? "with" : "without"} a receipt`);
        }
        if (reply.status === 202 || receipt || reply.headers.has("payment-receipt") || !garbled) t.told = true;
        const credited = init.method === "GET" && this.seller.settledStatus === "credited" && !garbled;
        if (reply.status === 202 || reply.headers.has("payment-receipt") || credited || (this.seller.settledStatus === "processing" && !garbled)) {
          t.known = true;
          // Closed as not paid, wrongly: it is open again until it is credited or closed once more.
          t.settled = credited || (t.settled && !t.closedNotPaid);
          t.closedNotPaid = false;
        }
        if (credited && BigInt(sold.charge) > t.cost) t.cost = BigInt(sold.charge);
      }
      return reply;
    } finally {
      const sold = record && this.seller.purchases.get(record.idempotencyKey);
      if (paying && sold?.paid) this.land(record!.purchase);
      if (paying && this.chance(0.08)) { this.note("  the process dies"); die(); await new Promise(() => {}); }
    }
  }) as typeof globalThis.fetch;

  /** Things that can happen while someone else is waiting. */
  private async meanwhile(why: string): Promise<void> {
    if (this.depth >= 2) return;
    this.depth += 1;
    this.note(why);
    for (let i = 1 + Math.floor(this.random() * 3); i > 0; i -= 1) await this.step();
    this.depth -= 1;
  }

  // --- what people and programs do -------------------------------------------
  private async buy(name: string, credits: string): Promise<TopupResult | undefined> {
    let die!: () => void;
    const dead = new Promise<undefined>((done) => { die = () => done(undefined); });
    let hang!: () => void;
    const hanging = new Promise<undefined>((done) => { hang = () => done(undefined); });
    let asked = false;
    const topup = createOpenRouterTopup({
      managementKey: TEST_KEY, maxTotalUsd: `${MAX_TOTAL}`, maxPerDayUsd: `${MAX_DAY}`, recordDir: this.dir,
      now: this.clock, sleep: this.seller.sleep, waitMs: this.chance(0.5) ? 0 : 20 * SECOND, fetch: this.fetchFor(die),
      pay: async ({ response }) => {
        if (asked) this.broken ??= new Error("one call asked the wallet twice");
        asked = true;
        this.seller.signatures += 1;
        const mine = this.records().find((r) => r.purchase === name)!;
        const cost = BigInt(mine.totalMicro!);
        try {
          assert.equal(this.truthOf(name).sentAt, undefined, `the wallet was asked again for ${name}, which was already sent`);
          assert.ok(!this.truthOf(name).known && !this.truthOf(name).told, `the wallet was asked for ${name} after the seller had reported a purchase or payment for it`);
          this.checkRoom("signing", name, cost);
        } catch (err) { this.broken ??= err; }
        if (this.chance(0.35)) await this.meanwhile(`while the wallet signs ${name}`);
        if (this.chance(0.5)) this.seller.now += this.pick([5 * SECOND, 4 * MINUTE, 9 * MINUTE, 9 * MINUTE + 50 * SECOND, 11 * MINUTE, 3 * HOUR]);
        if (this.chance(0.06)) throw new TopupNotSignedError();
        if (this.chance(0.05) && !this.truthOf(name).settled && this.clock() < mine.challengeExpiresAt!) {
          // A wallet that breaks its promise: it paid, and says it signed nothing. Only fair once the seller has told us.
          this.walletPays(name, mine, cost);
          await this.check(name);
          if (this.chance(0.5)) this.seller.settledStatus = this.pick(STATES);
          if (this.chance(0.7)) await this.check(name);
          if (this.truthOf(name).told) {
            if (this.chance(0.5)) { this.note(`the wallet hands over a second payment for ${name}`); return credentialFor(response); }
            this.note(`the wallet denies signing ${name}`);
            throw new TopupNotSignedError();
          }
          throw new Error("socket closed");
        }
        if (this.chance(0.1)) {
          // Some wallets send the transfer themselves, then fail to say so.
          if (this.chance(0.5) && !this.truthOf(name).settled && this.clock() < mine.challengeExpiresAt!) {
            this.walletPays(name, mine, cost);
          }
          throw new Error("socket closed");
        }
        if (this.chance(0.04)) return "Payment abc";
        if (this.chance(0.1)) {
          this.note(`the wallet hangs on ${name}`);
          await new Promise<void>((resume) => {
            this.hung.push({ name, answer: async () => { resume(); await Promise.race([call, dead]); } });
            hang();
          });
        }
        return credentialFor(response);
      },
    });
    const call = topup.buy({ purchase: name, creditsUsd: credits }).then((r) => {
      this.note(`${name}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`);
      this.checkCredited(r);
      if (r.status === "not_started") assert.equal(this.truthOf(name).sentAt, undefined, `${name} is called not started but was sent`);
      return r;
    }, (err: unknown) => {
      assert.ok(err instanceof TopupError, String((err as Error)?.stack ?? err));
      this.note(`${name}: ${err.code} mayHavePaid=${err.mayHavePaid}`);
      if (!err.mayHavePaid) {
        assert.deepEqual(this.unresolved().map((r) => r.purchase), [], `"${err.message}" hides an unresolved purchase`);
        if (/nothing was (paid|signed)/.test(err.message)) assert.equal(this.truthOf(name).sentAt, undefined, `"${err.message}" hides a payment for ${name}`);
      }
      return undefined;
    });
    return Promise.race([call, dead, hanging]);
  }

  private walletPays(name: string, record: TopupRecord, cost: bigint): void {
    this.note(`the wallet pays for ${name} itself`);
    Object.assign(this.truthOf(name), { sentAt: this.seller.now, expiresAt: record.challengeExpiresAt! + this.skew, cost, quoted: cost });
    this.seller.purchases.get(record.idempotencyKey)!.paid = true;
    this.land(name);
  }

  /**
   * The records come back from an older copy that does not know of a payment, and the same purchase
   * is asked for again. While the seller remembers the key, it must be found, not paid again.
   */
  private async restore(): Promise<boolean> {
    const all = this.records();
    const r = all.find((x) => (x.status === "paying" || x.status === "needs_human") && this.truthOf(x.purchase).landedAt !== undefined && Math.abs(this.clock() - x.keyFirstUsedAt) < 23.9 * HOUR);
    // With another one open the guard refuses to buy anything, so it would not get to ask.
    if (!r || this.unresolved().length > 1 || this.depth > 0 || this.hung.length > 0) return false;
    this.note(`an older copy of the records is restored, without the payment for ${r.purchase}`);
    const { purchase, creditsUsd, idempotencyKey, keyFirstUsedAt, createdAt } = r;
    all[all.indexOf(r)] = { purchase, creditsUsd, idempotencyKey, keyFirstUsedAt, createdAt, updatedAt: createdAt, status: "quoted" };
    writeFileSync(this.file, JSON.stringify({ v: 1, purchases: all }));
    // The quote went with the payment, so a higher bill cannot be noticed any more.
    this.truthOf(purchase).quoted = undefined;
    this.steady = true;
    try { await this.buy(purchase, creditsUsd); } finally { this.steady = false; }
    this.restores += 1;
    assert.ok(this.records().find((x) => x.purchase === purchase)!.status !== "quoted", `the payment for ${purchase} was not found again`);
    return true;
  }

  private async check(name: string): Promise<void> {
    const client = createOpenRouterTopup({
      // The limits the command line checks with.
      managementKey: TEST_KEY, maxTotalUsd: "0.01", maxPerDayUsd: "0.01", recordDir: this.dir, now: this.clock, sleep: this.seller.sleep,
      fetch: this.fetchFor(() => {}), pay: async () => assert.fail("check asked the wallet to pay"),
    });
    try {
      const r = await client.check(name);
      this.note(`check ${name}: ${r.status}`);
      this.checkCredited(r);
    } catch (err) { assert.ok(err instanceof TopupError, String((err as Error)?.stack ?? err)); }
  }

  private async close(name: string, outcome: "paid" | "not_paid"): Promise<void> {
    const t = this.truthOf(name);
    try {
      await closeTopup({
        purchase: name, outcome, note: "looked at the wallet", recordDir: this.dir, now: this.clock,
        walletRequestCancelled: !this.chance(0.2), overrideSeller: !this.chance(0.4),
      });
      this.note(`a person closes ${name} as ${outcome}`);
    } catch (err) {
      assert.ok(err instanceof TopupError, String(err));
      return;
    }
    if (outcome === "not_paid" && t.expiresAt !== undefined) assert.ok(this.seller.now >= t.expiresAt, `${name} was closed as not paid while it could still land`);
    t.settled = true;
    t.known = outcome === "paid";
    t.closedNotPaid = !t.known;
  }

  async step(): Promise<void> {
    try { await this.act(); } catch (err) { this.broken ??= err; }
    if (this.broken) throw this.broken;
  }

  private async act(): Promise<void> {
    // While someone waits, news about earlier purchases is what matters, so it comes more often.
    const roll = this.depth > 0 && this.chance(0.5) ? 0.36 + this.random() * 0.32 : this.random();
    if (roll < 0.04 && await this.restore()) return;
    if (roll < 0.36) { await this.buy(this.pick(NAMES), this.pick(CREDITS)); return; }
    if (roll < 0.52) {
      const known = this.records();
      if (known.length === 0) return;
      const doubtful = known.filter((r) => r.status === "closed_not_paid");
      const name = this.pick(doubtful.length > 0 && this.chance(0.5) ? doubtful : known).purchase;
      await this.check(name);
      return;
    }
    if (roll < 0.68) {
      const open = this.unresolved();
      if (open.length === 0) return;
      const { purchase } = this.pick(open);
      const paid = this.truthOf(purchase).landedAt !== undefined;
      await this.close(purchase, this.chance(0.25) !== paid ? "paid" : "not_paid");
      return;
    }
    if (roll < 0.84) {
      const by = this.pick([MINUTE, 11 * MINUTE, 11 * MINUTE, 11 * MINUTE, 31 * MINUTE, 6 * HOUR, DAY - 12 * MINUTE, DAY - 5 * MINUTE, DAY - SECOND, DAY, DAY + 5 * MINUTE]);
      this.note(`${by / MINUTE} minutes pass`);
      this.seller.now += by;
      return;
    }
    if (roll < 0.88) {
      // A payment that seemed lost arrives after all, while its quote is still good.
      for (const [name, t] of this.truth) {
        if (t.sentAt === undefined || t.landedAt !== undefined || this.seller.now >= t.expiresAt!) continue;
        const record = this.records().find((r) => r.purchase === name)!;
        this.seller.purchases.get(record.idempotencyKey)!.paid = true;
        this.land(name);
        this.note(`${name} lands late`);
      }
      return;
    }
    if (roll < 0.91) { this.seller.settledStatus = this.pick(STATES); return; }
    if (roll < 0.94) {
      if (existsSync(this.kill)) rmSync(this.kill); else writeFileSync(this.kill, "");
      this.note(`stop file ${existsSync(this.kill) ? "set" : "removed"}`);
      return;
    }
    if (roll < 0.96) {
      // The final bill is higher than the quote.
      for (const r of this.unresolved()) { const p = this.seller.purchases.get(r.idempotencyKey); if (p?.paid) p.charge = "12000000"; }
      return;
    }
    if (roll < 0.97) { this.skew += this.pick([30 * SECOND, 2 * MINUTE]); this.note(`the clock is ${this.skew / SECOND} s behind`); return; }
    const waiting = this.hung.shift();
    if (waiting) { this.note(`the wallet answers for ${waiting.name} at last`); await waiting.answer(); }
  }

  /** The guard must not be safe by refusing everything: once all is settled and a day has passed, it buys. */
  async finish(): Promise<void> {
    this.calm = true;
    rmSync(this.kill, { force: true });
    this.seller.settledStatus = "credited";
    this.skew = 0;
    while (this.hung.length > 0) await this.hung.shift()!.answer();
    this.seller.now += HOUR;
    for (const r of this.unresolved()) await this.close(r.purchase, "paid");
    this.seller.now += DAY + HOUR;
    const r = await this.buy("last", "10.00");
    if (this.broken) throw this.broken;
    assert.equal(r?.status, "credited", "nothing was in the way, but the last purchase was not made");
  }
}
