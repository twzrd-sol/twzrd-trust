import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, parseQuote, USDC } from "../src/index.js";
import { entry, OTHER, PAYER, quoteText, SELLER, settled } from "./helpers.js";

const quote = (...e: Record<string, unknown>[]) => parseQuote(quoteText(...e));
const pay = (amount: bigint, to = SELLER, from = PAYER) => ({ from, to, amount });
const why = (b: ReturnType<typeof judge>) => b.checks.filter((c) => c.status !== "pass").map((c) => `${c.id}:${c.status}`).join(",");

test("an exact charge passes, and addresses compare without case on Base", () => {
  const b = judge(quote(entry({ payTo: SELLER.toUpperCase().replace("0X", "0x") })), settled(), "base");
  assert.equal(b.result, "pass");
  assert.equal(b.checks.length, 4);
});

test("one base unit either way fails", () => {
  for (const [amount, text] of [[5001n, /0\.000001 USDC more/], [4999n, /0\.000001 USDC less/]] as const) {
    const b = judge(quote(), settled({ transfers: [pay(amount)] }), "base");
    assert.equal(b.result, "fail");
    assert.match(b.checks.find((c) => c.id === "amount")!.detail, text);
  }
});

test("upto passes at or under the maximum and fails above it", () => {
  const q = quote(entry({ scheme: "upto" }));
  assert.equal(judge(q, settled({ transfers: [pay(1n)] }), "base").result, "pass");
  assert.equal(judge(q, settled({ transfers: [pay(5000n)] }), "base").result, "pass");
  assert.equal(judge(q, settled({ transfers: [pay(5001n)] }), "base").result, "fail");
});

test("paying someone else, or moving no USDC, fails", () => {
  assert.equal(why(judge(quote(), settled({ transfers: [pay(5000n, OTHER)] }), "base")), "seller:fail");
  assert.equal(why(judge(quote(), settled({ transfers: [] }), "base")), "seller:fail");
  assert.equal(why(judge(quote(), settled({ state: "failed", transfers: [] }), "base")), "transaction:fail");
});

test("a seller moving USDC within its own wallet is not a payment", () => {
  const self = pay(5000n, SELLER, SELLER.toUpperCase().replace("0X", "0x"));
  for (const payer of [undefined, SELLER]) {
    const b = judge(quote(), settled({ transfers: [self] }), "base", payer);
    assert.equal(why(b), "seller:fail");
    assert.equal(b.settled, null);
    assert.equal(b.offer, null);
  }
  const both = settled({ transfers: [self, pay(5000n)] });
  assert.equal(judge(quote(), both, "base").payer, PAYER);
  assert.equal(judge(quote(), both, "base").result, "pass");
  assert.equal(judge(quote(), both, "base", SELLER).result, "incomplete");
});

test("a transfer between Solana accounts of one owner cannot pay that owner", () => {
  const s = settled({ transfers: [{ from: "Owner", to: "Owner", toAccount: "SecondAccount", amount: 5000n }], authorizers: [] });
  for (const payTo of ["Owner", "SecondAccount"]) {
    const b = judge(quote(entry({ network: "solana", asset: USDC.solana, payTo })), s, "solana");
    assert.equal(why(b), "seller:fail");
    assert.equal(b.settled, null);
  }
});

test("what cannot be told is incomplete, never a pass", () => {
  const cases: [string, ReturnType<typeof judge>][] = [
    ["not found", judge(quote(), settled({ state: "not_found", transfers: [] }), "base")],
    ["not final", judge(quote(), settled({ state: "not_final" }), "base")],
    ["no offer on this network", judge(quote(entry({ network: "eip155:137" })), settled(), "base")],
    ["another token", judge(quote(entry({ asset: OTHER })), settled(), "base")],
    ["unknown scheme", judge(quote(entry({ scheme: "batch-settlement" })), settled(), "base")],
    ["unreadable amount", judge(quote(entry({ amount: "0.005" })), settled(), "base")],
    ["paid twice", judge(quote(), settled({ transfers: [pay(5000n), pay(5000n)] }), "base")],
    ["several payers", judge(quote(), settled({ transfers: [pay(5000n), pay(5000n, SELLER, OTHER)] }), "base")],
  ];
  for (const [name, b] of cases) assert.equal(b.result, "incomplete", name);
});

test("a wrong amount still fails while the transaction is not final", () => {
  assert.equal(judge(quote(), settled({ state: "not_final", transfers: [pay(6000n)] }), "base").result, "fail");
});

test("--payer picks one wallet out of a shared settlement", () => {
  const s = settled({ transfers: [pay(5000n), pay(9000n, SELLER, OTHER)], authorizers: [PAYER, OTHER] });
  assert.equal(judge(quote(), s, "base", PAYER).result, "pass");
  assert.equal(judge(quote(), s, "base", OTHER).result, "fail");
  const nobody = judge(quote(), s, "base", "0x" + "d4".repeat(20));
  assert.equal(why(nobody), "seller:unknown");
  assert.match(nobody.checks.at(-1)!.detail, /sent no USDC in this transaction, and another wallet paid the seller/);
});

test("a buyer who paid a router in something other than USDC is not told the charge is wrong", () => {
  // The buyer pays a router in ether, a pool hands the router the quoted 5000, and the router pays the seller.
  const pool = "0x" + "d4".repeat(20);
  const s = settled({ transfers: [pay(5000n, OTHER, pool), pay(5000n, SELLER, OTHER)], authorizers: [] });
  assert.equal(why(judge(quote(), s, "base")), "wallet:unknown");
  assert.equal(why(judge(quote(), s, "base", PAYER)), "seller:unknown");
  const nothing = settled({ transfers: [pay(0n, OTHER, pool), pay(0n, SELLER, OTHER)] });
  assert.equal(why(judge(quote(), nothing, "base", PAYER)), "seller:fail", "a transfer of nothing paid nobody");
  // Nobody paid the seller: that is a mismatch, unless the quote is from after the payment.
  const missed = settled({ transfers: [pay(5000n, OTHER, pool)] });
  assert.equal(why(judge(quote(), missed, "base", PAYER)), "seller:fail");
  assert.equal(why(judge({ ...quote(), dateUnix: missed.timeUnix! + 3600 }, missed, "base", PAYER)), "quote:unknown,seller:unknown");
});

test("any one of several offers may match; none matching fails; one unreadable offer does not hide behind a mismatch", () => {
  assert.equal(judge(quote(entry({ amount: "1" }), entry()), settled(), "base").result, "pass");
  assert.equal(judge(quote(entry({ amount: "1" }), entry({ amount: "2" })), settled(), "base").result, "fail");
  assert.equal(judge(quote(entry({ amount: "1" }), entry({ scheme: "clearing" })), settled(), "base").result, "incomplete");
  assert.equal(judge(quote(entry({ payTo: OTHER, amount: "5000" }), entry({ amount: "1" })), settled(), "base").result, "fail");
});

test("more leaving the wallet is reported unless the payer signed for it", () => {
  const transfers = [pay(5000n), pay(100n, OTHER)];
  const unsigned = judge(quote(), settled({ transfers }), "base");
  assert.equal(why(unsigned), "wallet:unknown");
  assert.match(unsigned.checks.at(-1)!.detail, /0\.0001 USDC more left/);
  assert.equal(judge(quote(), settled({ transfers, authorizers: [PAYER, PAYER] }), "base").result, "pass");
  assert.equal(why(judge(quote(), settled({ transfers, authorizers: [PAYER, OTHER] }), "base")), "wallet:unknown");
});

test("money coming in never hides money going out", () => {
  for (const credit of [100n, 250n, 300n]) {
    const b = judge(quote(), settled({ transfers: [pay(5000n), pay(250n, OTHER), { from: OTHER, to: PAYER, amount: credit }] }), "base", PAYER);
    assert.equal(why(b), "wallet:unknown");
    assert.match(b.checks.at(-1)!.detail, new RegExp(`^0\\.00025 USDC more left .* 0\\.000${credit === 100n ? "1" : credit === 250n ? "25" : "3"} USDC also came in\\.$`));
  }
  assert.equal(judge(quote(), settled({ transfers: [pay(5000n), { from: OTHER, to: PAYER, amount: 250n }] }), "base", PAYER).result, "pass");
  // Two authorizations, three transfers: one of them was not signed for, even though one goes back to the payer.
  assert.equal(why(judge(quote(), settled({ transfers: [pay(5000n), pay(1n, PAYER), pay(250n, OTHER)], authorizers: [PAYER, PAYER] }), "base")), "wallet:unknown");
});

test("a payment passed on by another wallet is never judged as the buyer's", () => {
  // The buyer pays 9000 to a router, which pays the seller the quoted 5000.
  const routed = (sent: bigint, reached = 5000n) => settled({ transfers: [pay(sent, OTHER), pay(reached, SELLER, OTHER)], authorizers: [PAYER] });
  const b = judge(quote(), routed(9000n), "base");
  assert.equal(why(b), "wallet:unknown");
  assert.match(b.checks.at(-1)!.detail, /also received 0\.009 USDC from 0xa1.*Name your own wallet with --payer/);
  assert.equal(why(judge(quote(), routed(5000n, 4900n), "base")), "amount:unknown,wallet:unknown", "a fee taken on the way is not the seller's charge");
  for (const sent of [5000n, 9000n]) {
    const mine = judge(quote(), routed(sent), "base", PAYER);
    assert.equal(why(mine), "seller:unknown");
    assert.match(mine.checks.at(-1)!.detail, /another wallet paid the seller/);
  }
  assert.equal(judge(quote(), routed(9000n), "base", OTHER).result, "pass", "the router's own bill");
  const more = settled({ transfers: [pay(9000n, OTHER), pay(5000n, SELLER, OTHER), pay(70n, "0x" + "d4".repeat(20), OTHER)] });
  assert.match(judge(quote(), more, "base").checks.at(-1)!.detail, /It also sent 0\.00007 USDC elsewhere/);
});

test("a transfer of nothing is not a second payment, and cannot hide a real one", () => {
  assert.equal(judge(quote(), settled({ transfers: [pay(0n), pay(5000n), pay(0n, OTHER)] }), "base").result, "pass");
  // The authorization behind a zero transfer covers that transfer, not the 100 that also left.
  const s = settled({ transfers: [pay(5000n), pay(0n, OTHER), pay(100n, OTHER)], authorizers: [PAYER, PAYER] });
  assert.equal(why(judge(quote(), s, "base")), "wallet:unknown");
  assert.equal(judge(quote(), settled({ transfers: [pay(0n)] }), "base").result, "fail");
});

test("a refund coming back in the same transaction is reported, not hidden", () => {
  const b = judge(quote(), settled({ transfers: [pay(5000n), { from: SELLER, to: PAYER, amount: 5000n }] }), "base");
  assert.equal(b.result, "pass");
  assert.match(b.checks.at(-1)!.detail, /No other USDC left the paying wallet in this transaction\. 0\.005 USDC also came in\.$/);
});

test("a quote dated after the payment proves neither a match nor a mismatch", () => {
  const s = settled();
  const dated = (over: Record<string, unknown>, seconds: number) => judge({ ...quote(entry(over)), dateUnix: s.timeUnix! + seconds }, s, "base");
  assert.equal(why(dated({}, 3600)), "quote:unknown");
  assert.equal(why(dated({ amount: "1" }, 3600)), "quote:unknown,amount:unknown");
  assert.equal(why(dated({ payTo: OTHER }, 3600)), "quote:unknown,seller:unknown");
  assert.equal(dated({}, 60).result, "pass");
  assert.equal(dated({}, -3600).result, "pass");
  assert.equal(dated({ amount: "1" }, -3600).result, "fail");
});

test("a seller that forwards the money on is still paid by you", () => {
  assert.equal(judge(quote(), settled({ transfers: [pay(5000n), pay(5000n, OTHER, SELLER)] }), "base", PAYER).result, "pass");
});

test("Solana reports the address of the offer used for comparison, in either order", () => {
  const s = settled({ transfers: [{ from: "Payer", to: "Owner", toAccount: "Account", amount: 5000n }], authorizers: [] });
  const sol = (payTo: string, amount: string) => entry({ network: "solana", asset: USDC.solana, payTo, amount });
  for (const [selected, other] of [["Account", "Owner"], ["Owner", "Account"]]) {
    for (const amount of ["5000", "4999"]) {
      const a = sol(selected, amount), b = sol(other, "1");
      for (const q of [quote(a, b), quote(b, a)]) {
        const bill = judge(q, s, "solana");
        assert.equal(bill.result, amount === "5000" ? "pass" : "fail");
        assert.equal(bill.offer?.payTo, selected);
        assert.equal(bill.payTo, selected);
      }
    }
  }
});

test("Solana: a payTo may name the token account, and case matters", () => {
  const [wallet, account] = ["So1anaSe11er", "Acc0unt"];
  const s = settled({ transfers: [{ from: "Payer", to: wallet, amount: 5000n, toAccount: account }], authorizers: [] });
  const q = (payTo: string) => quote(entry({ network: "solana", asset: USDC.solana, payTo }));
  assert.equal(judge(q(wallet), s, "solana").result, "pass");
  assert.equal(judge(q(account), s, "solana").result, "pass");
  assert.equal(judge(q(wallet.toLowerCase()), s, "solana").result, "fail");
});
