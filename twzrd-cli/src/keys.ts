// Finds the key behind an x402 signature. The file being checked is untrusted, so it never decides where a
// request goes: the caller fetches only from the host the user named, and this module refuses the rest.
import { createPublicKey, ECDH, type KeyObject } from "node:crypto";
import { lookup } from "node:dns";
import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIPv4, isIPv6, type LookupFunction } from "node:net";
import { NetError } from "./http.js";
import { isRecord, type Json } from "./util.js";

export type Alg = "EdDSA" | "ES256" | "ES256K";
export interface PublishedKey {
  /** The key's own name; null when the file gives none. */
  id: string | null;
  jwk: Json;
}
export class KeyError extends Error {}

// ---- where a key may be fetched from

const V4 = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) V4.addSubnet(net, bits, "ipv4");
const V6 = new BlockList();
V6.addSubnet("2000::", 3, "ipv6");
const V6_NOT = new BlockList();
// Inside 2000::/3 but not ordinary hosts: Teredo and other special use, documentation, and 6to4, which can carry a private IPv4 address.
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) V6_NOT.addSubnet(net, bits, "ipv6");

/** An address on the public internet: not this machine, a local network, a cloud metadata service or a reserved range. */
export const publicAddress = (ip: string): boolean =>
  isIPv4(ip) ? !V4.check(ip, "ipv4") : isIPv6(ip) && !ip.includes("%") && V6.check(ip, "ipv6") && !V6_NOT.check(ip, "ipv6");

/** A public DNS name in its one spelling, or null: no IP address, port, path or single-word name such as localhost. */
export function hostName(v: string): string | null {
  const name = v.toLowerCase();
  return name.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(name) ? name : null;
}

export interface Net {
  request: typeof httpsRequest;
  resolve: (host: string, done: (error: Error | null, list: { address: string; family: number }[]) => void) => void;
  allowed: (ip: string) => boolean;
  port: number;
  timeoutMs: number;
}
const NET: Net = { request: httpsRequest, resolve: (host, done) => lookup(host, { all: true }, done), allowed: publicAddress, port: 443, timeoutMs: 5000 };
const MAX_BYTES = 256 * 1024;

/**
 * GET https://HOST/.well-known/did.json, and nothing else: no redirect, no proxy, no credentials. The address is
 * checked as the connection opens, so a name that changes its answer between a check and the request gains nothing.
 */
export function fetchDid(host: string, over: Partial<Net> = {}): Promise<unknown> {
  const net = { ...NET, ...over };
  if (hostName(host) !== host) return Promise.reject(new NetError(`${host} is not a public host name`));
  return new Promise((resolve, reject) => {
    let req: ClientRequest | undefined;
    const stop = (why: string): void => {
      clearTimeout(timer);
      reject(new NetError(why));
      req?.destroy();
    };
    // Covers the name lookup, the connection and a server that sends one byte at a time.
    const timer = setTimeout(() => stop(`${host} did not answer in time`), net.timeoutMs);
    const checked: LookupFunction = (name, options, done) => net.resolve(name, (error, list) => {
      if (error) return done(error, "", 0);
      if (list.length === 0 || !list.every((a) => net.allowed(a.address))) {
        stop(`${host} points to an address that is not on the public internet`);
        return done(new Error("refused"), "", 0);
      }
      return options.all ? done(null, list) : done(null, list[0]!.address, list[0]!.family);
    });
    req = net.request({ host, port: net.port, path: "/.well-known/did.json", method: "GET", headers: { accept: "application/json" }, agent: false, lookup: checked, rejectUnauthorized: true }, (res) => {
      if (res.statusCode !== 200) return stop(`${host} answered HTTP ${res.statusCode} for its key file`);
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) stop(`the key file of ${host} is too large`);
        else chunks.push(c);
      });
      res.on("error", () => stop(`${host} could not be reached`));
      res.on("aborted", () => stop(`${host} could not be reached`));
      res.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new NetError(`the key file of ${host} is not JSON`));
        }
      });
    });
    req.on("error", () => stop(`${host} could not be reached`));
    req.end();
  });
}

// ---- reading a key

const CURVE: Record<Alg, [kty: string, crv: string]> = { EdDSA: ["OKP", "Ed25519"], ES256: ["EC", "P-256"], ES256K: ["EC", "secp256k1"] };

export const sameKind = (alg: Alg, jwk: Json): boolean => jwk["kty"] === CURVE[alg][0] && jwk["crv"] === CURVE[alg][1];

/** The key when it is of the kind this algorithm uses, otherwise null. */
export function keyFor(alg: Alg, jwk: Json): KeyObject | null {
  const [kty, crv] = CURVE[alg];
  if (!sameKind(alg, jwk) || (jwk["use"] !== undefined && jwk["use"] !== "sig")) return null;
  const { x, y } = jwk;
  if (typeof x !== "string" || (kty === "EC" && typeof y !== "string")) return null;
  try {
    return createPublicKey({ key: kty === "EC" ? { kty, crv, x, y: y as string } : { kty, crv, x }, format: "jwk" });
  } catch {
    return null;
  }
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A `z...` multibase key, as did:key and DID documents write it. */
export function multibaseKey(text: string): Json | null {
  if (!/^z[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(text)) return null;
  let n = 0n;
  for (const c of text.slice(1)) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n.toString(16);
  const bytes = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  const [prefix, key] = [bytes.subarray(0, 2).toString("hex"), bytes.subarray(2)];
  if (prefix === "ed01" && key.length === 32) return { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") };
  const curve = prefix === "e701" ? ["secp256k1", "secp256k1"] : prefix === "8024" ? ["P-256", "prime256v1"] : null;
  if (curve === null || key.length !== 33) return null;
  try {
    const point = ECDH.convertKey(key, curve[1]!, undefined, undefined, "uncompressed") as Buffer;
    return { kty: "EC", crv: curve[0]!, x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") };
  } catch {
    return null;
  }
}

/** The keys a DID document lists for `did`. */
export function didKeys(doc: unknown, did: string): PublishedKey[] {
  if (!isRecord(doc) || !Array.isArray(doc["verificationMethod"])) throw new KeyError("it lists no keys");
  if (doc["id"] !== did) throw new KeyError("it is for another name");
  return doc["verificationMethod"].filter(isRecord).flatMap((m): PublishedKey[] => {
    const id = typeof m["id"] !== "string" ? null : m["id"].startsWith("#") ? did + m["id"] : m["id"];
    const jwk = isRecord(m["publicKeyJwk"]) ? m["publicKeyJwk"] : typeof m["publicKeyMultibase"] === "string" ? multibaseKey(m["publicKeyMultibase"]) : null;
    return jwk === null ? [] : [{ id, jwk }];
  });
}

/** Keys the buyer saved: the seller's did.json, a JWKS, or one JWK. */
export function parseKeyFile(v: unknown): PublishedKey[] {
  const keys = !isRecord(v) ? []
    : Array.isArray(v["verificationMethod"]) ? (typeof v["id"] === "string" ? didKeys(v, v["id"]) : [])
    : (Array.isArray(v["keys"]) ? v["keys"] : [v]).filter(isRecord).filter((k) => "kty" in k).map((jwk) => ({ id: typeof jwk["kid"] === "string" ? jwk["kid"] : null, jwk }));
  if (keys.length === 0) throw new KeyError("the key file has no keys: it should be the seller's did.json, a JWKS or one JWK");
  if (keys.some((k) => "d" in k.jwk)) throw new KeyError("the key file holds a private key. Keep only the public part");
  return keys;
}
