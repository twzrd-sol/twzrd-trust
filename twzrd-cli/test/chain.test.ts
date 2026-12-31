import assert from "node:assert/strict";
import { test } from "node:test";
import { networkOf, parseBaseLogs, parseSolanaTransfers, readBase, readListing, readSolana, USDC, type Rpc } from "../src/index.js";
import { baseRpc, real, SELLER } from "./helpers.js";

const rpc = (over: Record<string, unknown> = {}): Rpc => async (m, p) => baseRpc(over)(m, p);
const HASH = real.receipt["transactionHash"] as string;

test("reads a real Base payment", async () => {
  const s = await readBase(rpc(), HASH.toUpperCase().replace("0X", "0x"));
  assert.equal(s.state, "final");
  assert.equal(s.timeUnix, Date.parse("2026-11-24T12:19:31Z") / 1000);
  assert.deepEqual(s.transfers.map((t) => [t.to, t.amount]), [["0x480cd46e6fade651a0437deadda53d5c8e7d846a", 1000n]]);
  assert.deepEqual(s.authorizers, [s.transfers[0]!.from]);
});

test("Base: not found, failed, not final and dropped blocks are told apart", async () => {
  assert.equal((await readBase(rpc({ eth_getTransactionReceipt: null }), HASH)).state, "not_found");
  assert.equal((await readBase(rpc({ eth_getTransactionReceipt: { ...real.receipt, status: "0x0" } }), HASH)).state, "failed");
  assert.equal((await readBase(rpc({ finalized: { ...real.block, number: "0x1" } }), HASH)).state, "not_final");
  assert.equal((await readBase(rpc({ block: { ...real.block, hash: "0x" + "9".repeat(64) } }), HASH)).state, "not_final");
});

test("Base: a server on another chain, or one that answers for another transaction, is refused", async () => {
  await assert.rejects(readBase(rpc({ eth_chainId: "0x1" }), HASH), /not on Base/);
  await assert.rejects(readBase(rpc(), "0x" + "ab".repeat(32)), /unusable receipt/);
  for (const bad of [{ ...real.receipt, status: "0x2" }, { ...real.receipt, logs: null }, { ...real.receipt, blockNumber: "12" }, 5, "x"]) {
    await assert.rejects(readBase(rpc({ eth_getTransactionReceipt: bad }), HASH), /unusable/);
  }
});

test("a transfer event from a look-alike token is not USDC", () => {
  const fake = real.receipt.logs.map((l) => ({ ...l, address: SELLER }));
  assert.deepEqual(parseBaseLogs(fake), { transfers: [], authorizers: [] });
});

const KEYS = ["FeePayer", "PayerAta", "SellerAta", "PayerWallet"];
const balance = (accountIndex: number, owner: string, amount: string, mint = USDC.solana) => ({ accountIndex, mint, owner, uiTokenAmount: { amount } });
const move = (type: "transfer" | "transferChecked", amount: string, mint = USDC.solana) => ({
  program: "spl-token",
  parsed: { type, info: { source: "PayerAta", destination: "SellerAta", ...(type === "transfer" ? { amount } : { mint, tokenAmount: { amount } }) } },
});
const solana = (over: { instructions?: unknown[]; inner?: unknown[]; post?: unknown[]; err?: unknown } = {}) => ({
  blockTime: 1796448089,
  meta: {
    err: over.err ?? null,
    preTokenBalances: [balance(1, "PayerWallet", "9000"), balance(2, "SellerWallet", "0")],
    postTokenBalances: over.post ?? [balance(1, "PayerWallet", "4000"), balance(2, "SellerWallet", "5000")],
    innerInstructions: over.inner ?? [],
  },
  transaction: { signatures: ["sig"], message: { accountKeys: KEYS.map((pubkey) => ({ pubkey })), instructions: over.instructions ?? [{ program: "compute-budget" }, move("transferChecked", "5000")] } },
});
const expected = [{ from: "PayerWallet", to: "SellerWallet", amount: 5000n, toAccount: "SellerAta" }];

test("Solana: reads checked, plain and nested transfers as wallets, not token accounts", () => {
  assert.deepEqual(parseSolanaTransfers(solana()), expected);
  assert.deepEqual(parseSolanaTransfers(solana({ instructions: [move("transfer", "5000")] })), expected);
  assert.deepEqual(parseSolanaTransfers(solana({ instructions: [{ program: "router" }], inner: [{ index: 0, instructions: [move("transferChecked", "5000")] }] })), expected);
});

test("Solana: transfers that do not add up to the recorded balances are refused, not guessed", () => {
  for (const bad of [solana({ instructions: [] }), solana({ instructions: [move("transferChecked", "4999")] }), solana({ instructions: [move("transferChecked", "5000", "OtherMint")] }),
    solana({ post: [balance(1, "PayerWallet", "3000"), balance(2, "SellerWallet", "5000")] })]) {
    assert.throws(() => parseSolanaTransfers(bad), /cannot read/);
  }
  assert.throws(() => parseSolanaTransfers(solana({ post: [balance(9, "X", "1")] })), /unusable balance/);
});

test("Solana: an account handed to another wallet is refused", () => {
  const instructions = [move("transferChecked", "5000")];
  assert.throws(() => parseSolanaTransfers(solana({ instructions, post: [balance(1, "Buyer2", "4000"), balance(2, "SellerWallet", "5000")] })), /changed hands/);
});

test("a time no calendar has is refused or left out", async () => {
  for (const timestamp of ["0xffffffffffffffff", "0x174876e800"]) await assert.rejects(readBase(rpc({ block: { ...real.block, timestamp } }), HASH), /unusable block/);
  const at = (blockTime: unknown): Rpc => async (m) => (m === "getGenesisHash" ? "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" : { ...solana(), blockTime });
  for (const t of [9e15, -1, 1.5, "1796448089"]) assert.equal((await readSolana(at(t), "sig")).timeUnix, null, String(t));
});

test("Solana: finalized, confirmed only, failed, missing and wrong cluster", async () => {
  const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  const at = (final: unknown, confirmed: unknown, g = genesis): Rpc => async (m, p) => (m === "getGenesisHash" ? g : (p[1] as { commitment: string }).commitment === "finalized" ? final : confirmed);
  assert.equal((await readSolana(at(solana(), null), "sig")).state, "final");
  assert.equal((await readSolana(at(null, solana()), "sig")).state, "not_final");
  assert.equal((await readSolana(at(null, null), "sig")).state, "not_found");
  assert.equal((await readSolana(at(solana({ err: { InstructionError: [0, "x"] } }), null), "sig")).state, "failed");
  await assert.rejects(readSolana(at(solana(), null, "devnet"), "sig"), /not on Solana mainnet/);
  await assert.rejects(readSolana(at(solana(), null), "other"), /unusable transaction/);
});

test("a transaction id names its network by shape", () => {
  assert.equal(networkOf(HASH), "base");
  assert.equal(networkOf("3inwEjmqpzgApYPjn1P1BHk9CXyru692iM1RMXL3eJ83gKF55dq4E5b4dCao2yHuvNpY4y9mJLQPWPDfYziTDfX8"), "solana");
  for (const s of ["", "0x12", HASH + "0", "0".repeat(70), "l".repeat(70), "https://basescan.org/tx/" + HASH]) assert.equal(networkOf(s), null, s);
});

test("the listing: exact page and terms only, several prices, paging and a cut-off read", async () => {
  const item = (resource: string, amount: string, over = {}) => ({ resource, accepts: [{ scheme: "exact", network: "eip155:8453", amount, payTo: SELLER, asset: USDC.base, ...over }] });
  const urls: string[] = [];
  const read = (pages: unknown[][]) => { let i = 0; return readListing("https://s.example/a?x=1", SELLER, "base", "exact", async (u) => (urls.push(u), { resources: pages[i++] ?? [] })); };
  const other = item("https://s.example/b", "9");
  assert.deepEqual(await read([[other, item("https://s.example/a/", "30"), item("https://s.example/a", "4"), item("https://s.example/a", "7", { scheme: "upto" }), item("https://s.example/a", "8", { network: "solana" }), { resource: "https://s.example/a" }]]), { state: "listed", amounts: [4n, 30n] });
  assert.deepEqual(await read([[other]]), { state: "not_listed" });
  assert.deepEqual(await read([Array(100).fill(other), [item("https://s.example/a", "4")]]), { state: "listed", amounts: [4n] });
  assert.deepEqual(await read(Array(9).fill(Array(100).fill(other))), { state: "partial" });
  // An early match does not rule out a higher price just beyond the page limit.
  const first = [item("https://s.example/a", "4"), ...Array(99).fill(other)];
  const full = Array(100).fill(other);
  const later = [item("https://s.example/a", "30")];
  const before = urls.length;
  assert.deepEqual(await read([first, full, full, full, full, later]), { state: "partial" });
  assert.equal(urls.length - before, 5);
  assert.deepEqual(await read([first, full, full, full, later]), { state: "listed", amounts: [4n, 30n] });
  assert.ok(urls.every((u) => !u.includes("s.example")), "the user's URL is never sent");
});
