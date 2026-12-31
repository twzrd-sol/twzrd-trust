import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { USDC, type Settlement } from "../src/index.js";

// Compiled tests run from dist/test; fixtures stay in test/.
export const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)), "utf8");
export const real = JSON.parse(fixture("base-payment.json")) as { receipt: Record<string, unknown> & { logs: Record<string, unknown>[] }; block: Record<string, string> };

export const PAYER = "0x" + "a1".repeat(20);
export const SELLER = "0x" + "b2".repeat(20);
export const OTHER = "0x" + "c3".repeat(20);

export const entry = (over: Record<string, unknown> = {}) => ({ scheme: "exact", network: "eip155:8453", amount: "5000", payTo: SELLER, asset: USDC.base, ...over });
export const quoteText = (...entries: Record<string, unknown>[]): string => JSON.stringify({ x402Version: 2, resource: { url: "https://seller.example/data" }, accepts: entries.length ? entries : [entry()] });
export const settled = (over: Partial<Settlement> = {}): Settlement => ({ state: "final", transfers: [{ from: PAYER, to: SELLER, amount: 5000n }], authorizers: [PAYER], timeUnix: 1796000000, ...over });

/** A local JSON-RPC server; `answer` returns a result, or { http } for a bare status. */
export async function rpcServer(answer: (method: string, params: unknown[]) => unknown): Promise<{ url: string; calls: string[]; close: () => Promise<void> }> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { method, params } = JSON.parse(body) as { method: string; params: unknown[] };
      calls.push(method);
      const r = answer(method, params) as { http?: number; raw?: string; location?: string } | null;
      res.statusCode = r?.http ?? 200;
      res.setHeader("content-type", "application/json");
      if (r?.location) res.setHeader("location", r.location);
      res.end(r?.raw ?? JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/SECRETKEY`, calls, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

export const baseRpc = (over: Record<string, unknown> = {}) => (method: string, params: unknown[]): unknown => {
  const key = method === "eth_getBlockByNumber" ? (params[0] === "finalized" ? "finalized" : "block") : method;
  if (key in over) return over[key];
  return { eth_chainId: "0x2105", eth_getTransactionReceipt: real.receipt, block: real.block, finalized: { ...real.block, number: "0x5f5e100" } }[key];
};

// ---- signed offers and receipts, with throwaway keys

type Alg = "EdDSA" | "ES256" | "ES256K";
export const signer = (alg: Alg) => {
  const { privateKey, publicKey } = alg === "EdDSA" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: alg === "ES256" ? "prime256v1" : "secp256k1" });
  return { alg, privateKey, jwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
};
export const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
export const DID = "did:web:seller.example";
export const KID = `${DID}#k1`;
export function jws(s: { alg: string; privateKey: KeyObject }, payload: unknown, header: Record<string, unknown> = {}): string {
  const input = `${b64({ alg: s.alg, kid: KID, ...header })}.${b64(payload)}`;
  return `${input}.${sign(s.alg === "EdDSA" ? null : "sha256", Buffer.from(input), s.alg === "EdDSA" ? s.privateKey : { key: s.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
export const OFFER = { version: 1, resourceUrl: "https://seller.example/data", scheme: "exact", network: "eip155:8453", asset: USDC.base, payTo: SELLER, amount: "5000", validUntil: 1796000300 };
export const RECEIPT = { version: 1, resourceUrl: "https://seller.example/data", network: "eip155:8453", payer: "0x" + "a1".repeat(20), issuedAt: 1796000000, transaction: "0x" + "ab".repeat(32) };
export const did = (...keys: { jwk: Record<string, unknown>; id?: string }[]) => ({ id: DID, verificationMethod: keys.map((k) => ({ id: k.id ?? KID, publicKeyJwk: k.jwk })) });
