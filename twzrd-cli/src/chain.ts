import { getJson, NetError } from "./http.js";
import { USDC, type Network } from "./quote.js";
import { atomic, isRecord, unixTime, type Json } from "./util.js";

export interface Transfer {
  from: string;
  to: string;
  amount: bigint;
  /** Solana: the token account credited. */
  toAccount?: string;
}

export interface Settlement {
  /** not_final: seen, but the chain could still drop it. */
  state: "not_found" | "failed" | "not_final" | "final";
  /** USDC transfers only, in the order the chain lists them. */
  transfers: Transfer[];
  /** One entry per signed USDC authorization the transaction used (Base only). */
  authorizers: string[];
  timeUnix: number | null;
}

export const DEFAULT_RPC: Record<Network, string> = {
  base: "https://mainnet.base.org",
  solana: "https://api.mainnet-beta.solana.com",
};

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const AUTHORIZATION_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
const SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const NOTHING: Settlement = { state: "not_found", transfers: [], authorizers: [], timeUnix: null };

const HASH = /^0x[0-9a-f]{64}$/;
const WORD_ADDRESS = /^0x0{24}[0-9a-f]{40}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/;

const odd = (what: string): never => {
  throw new NetError(`the RPC server sent an unusable ${what}`);
};
const quantity = (v: unknown, what: string): number => (typeof v === "string" && QUANTITY.test(v) ? Number(v) : odd(what));

export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

export const rpcOver = (url: string): Rpc => async (method, params) => {
  const r = await getJson(url, { jsonrpc: "2.0", id: 1, method, params });
  if (!isRecord(r)) return odd("answer");
  if (isRecord(r["error"])) throw new NetError(`the RPC server refused ${method} (code ${String(r["error"]["code"]).slice(0, 12)})`);
  return "result" in r ? r["result"] : odd("answer");
};

/** The network a transaction id belongs to, by its shape. */
export function networkOf(tx: string): Network | null {
  if (/^0x[0-9a-fA-F]{64}$/.test(tx)) return "base";
  return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(tx) ? "solana" : null;
}

export function parseBaseLogs(logs: unknown): Pick<Settlement, "transfers" | "authorizers"> {
  if (!Array.isArray(logs)) return odd("receipt");
  const transfers: Transfer[] = [];
  const authorizers: string[] = [];
  for (const log of logs) {
    if (!isRecord(log) || typeof log["address"] !== "string" || !Array.isArray(log["topics"])) return odd("log");
    if (log["address"].toLowerCase() !== USDC.base.toLowerCase()) continue;
    const [kind, a, b] = log["topics"] as unknown[];
    if (kind === AUTHORIZATION_USED) {
      if (typeof a !== "string" || !WORD_ADDRESS.test(a)) return odd("log");
      authorizers.push("0x" + a.slice(26));
    }
    if (kind !== TRANSFER) continue;
    if (typeof a !== "string" || typeof b !== "string" || !WORD_ADDRESS.test(a) || !WORD_ADDRESS.test(b)) return odd("log");
    if (typeof log["data"] !== "string" || !HASH.test(log["data"])) return odd("log");
    transfers.push({ from: "0x" + a.slice(26), to: "0x" + b.slice(26), amount: BigInt(log["data"]) });
  }
  return { transfers, authorizers };
}

export async function readBase(rpc: Rpc, tx: string): Promise<Settlement> {
  const hash = tx.toLowerCase();
  if ((await rpc("eth_chainId", [])) !== "0x2105") throw new NetError("this RPC server is not on Base mainnet");
  const r = await rpc("eth_getTransactionReceipt", [hash]);
  if (r === null) return NOTHING;
  if (!isRecord(r) || r["transactionHash"] !== hash || typeof r["blockHash"] !== "string") return odd("receipt");
  const number = quantity(r["blockNumber"], "receipt");
  const [block, finalized] = [await rpc("eth_getBlockByNumber", [r["blockNumber"], false]), await rpc("eth_getBlockByNumber", ["finalized", false])];
  if (!isRecord(block) || !isRecord(finalized)) return odd("block");
  const final = block["hash"] === r["blockHash"] && quantity(finalized["number"], "block") >= number;
  const timeUnix = unixTime(quantity(block["timestamp"], "block")) ?? odd("block");
  if (r["status"] === "0x0") return { ...NOTHING, state: final ? "failed" : "not_final", timeUnix };
  if (r["status"] !== "0x1") return odd("receipt");
  return { state: final ? "final" : "not_final", ...parseBaseLogs(r["logs"]), timeUnix };
}

/** USDC transfers from the parsed instructions, checked against the balance changes the chain recorded. */
export function parseSolanaTransfers(tx: Json): Transfer[] {
  const meta = tx["meta"];
  const message = isRecord(tx["transaction"]) ? tx["transaction"]["message"] : null;
  if (!isRecord(meta) || !isRecord(message) || !Array.isArray(message["accountKeys"])) return odd("transaction");
  const keys = message["accountKeys"].map((k) => (isRecord(k) && typeof k["pubkey"] === "string" ? k["pubkey"] : odd("transaction")) as string);

  const owner = new Map<string, string>();
  const moved = new Map<string, bigint>();
  for (const [list, sign] of [[meta["preTokenBalances"], -1n], [meta["postTokenBalances"], 1n]] as const) {
    if (!Array.isArray(list)) return odd("balance list");
    for (const b of list) {
      if (!isRecord(b) || !isRecord(b["uiTokenAmount"])) return odd("balance");
      if (b["mint"] !== USDC.solana) continue;
      const account = keys[b["accountIndex"] as number];
      const amount = atomic(b["uiTokenAmount"]["amount"]);
      if (account === undefined || amount === null || typeof b["owner"] !== "string") return odd("balance");
      // An account handed to another wallet moves its balance without a transfer.
      if ((owner.get(account) ?? b["owner"]) !== b["owner"]) throw new NetError("a USDC account changed hands in this transaction, which this tool cannot follow");
      owner.set(account, b["owner"]);
      moved.set(account, (moved.get(account) ?? 0n) + sign * amount);
    }
  }

  const inner = Array.isArray(meta["innerInstructions"]) ? meta["innerInstructions"] : [];
  const top = Array.isArray(message["instructions"]) ? message["instructions"] : odd("transaction");
  const all = (top as unknown[]).flatMap((ix, i) => [ix, ...inner.filter((g) => isRecord(g) && g["index"] === i).flatMap((g) => (g as Json)["instructions"] as unknown[])]);
  const transfers: Transfer[] = [];
  for (const ix of all) {
    const p = isRecord(ix) && ix["program"] === "spl-token" ? ix["parsed"] : null;
    if (!isRecord(p) || !isRecord(p["info"]) || (p["type"] !== "transfer" && p["type"] !== "transferChecked")) continue;
    const { source, destination, mint, tokenAmount } = p["info"];
    if (typeof source !== "string" || typeof destination !== "string") return odd("instruction");
    if (p["type"] === "transferChecked" ? mint !== USDC.solana : !owner.has(source) && !owner.has(destination)) continue;
    const amount = atomic(p["type"] === "transfer" ? p["info"]["amount"] : isRecord(tokenAmount) ? tokenAmount["amount"] : null);
    if (amount === null) return odd("instruction");
    if (amount === 0n) continue;
    moved.set(source, (moved.get(source) ?? 0n) + amount);
    moved.set(destination, (moved.get(destination) ?? 0n) - amount);
    transfers.push({ from: owner.get(source) ?? source, to: owner.get(destination) ?? destination, amount, toAccount: destination });
  }
  for (const [account, left] of moved) {
    if (left !== 0n && owner.has(account)) throw new NetError("USDC moved in this transaction in a way this tool cannot read");
  }
  return transfers;
}

export async function readSolana(rpc: Rpc, tx: string): Promise<Settlement> {
  if ((await rpc("getGenesisHash", [])) !== SOLANA_GENESIS) throw new NetError("this RPC server is not on Solana mainnet");
  const get = (commitment: string) => rpc("getTransaction", [tx, { commitment, encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
  const finalized = await get("finalized");
  const r = finalized ?? (await get("confirmed"));
  if (r === null) return NOTHING;
  const signatures = isRecord(r) && isRecord(r["transaction"]) ? r["transaction"]["signatures"] : null;
  if (!isRecord(r) || !isRecord(r["meta"]) || !Array.isArray(signatures) || signatures[0] !== tx || !("err" in r["meta"])) return odd("transaction");
  const timeUnix = unixTime(r["blockTime"]);
  if (r["meta"]["err"] !== null) return { ...NOTHING, state: finalized === null ? "not_final" : "failed", timeUnix };
  return { state: finalized === null ? "not_final" : "final", transfers: parseSolanaTransfers(r), authorizers: [], timeUnix };
}
