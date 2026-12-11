/**
 * The published package offers X25519MLKEM768 first and still offers X25519
 * and P-256. The `?` keeps OpenSSL 3.0 from throwing on the hybrid name.
 * Run: npx tsx --test test/tls-groups.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { test } from "node:test";

import { HYBRID_TLS_GROUPS, preferHybridTlsGroups } from "../src/tls-groups.js";

const GROUP_NAMES: Record<number, string> = {
  0x0017: "secp256r1",
  0x001d: "x25519",
  0x11ec: "X25519MLKEM768",
};

function groupsOf(buf: Buffer): string[] {
  if (buf.length < 5 || buf[0] !== 22) throw new Error("not a handshake");
  let o = 5;
  if (buf[o] !== 1) throw new Error("not a client hello");
  o += 4 + 2 + 32;
  const sidLen = buf[o];
  o += 1 + sidLen;
  const csLen = buf.readUInt16BE(o);
  o += 2 + csLen;
  const compLen = buf[o];
  o += 1 + compLen;
  const extLen = buf.readUInt16BE(o);
  o += 2;
  const end = o + extLen;
  while (o + 4 <= end) {
    const type = buf.readUInt16BE(o);
    o += 2;
    const len = buf.readUInt16BE(o);
    o += 2;
    const data = buf.subarray(o, o + len);
    o += len;
    if (type === 10) {
      const glen = data.readUInt16BE(0);
      const groups: string[] = [];
      for (let i = 2; i + 1 < 2 + glen; i += 2) {
        const id = data.readUInt16BE(i);
        groups.push(GROUP_NAMES[id] ?? "0x" + id.toString(16));
      }
      return groups;
    }
  }
  throw new Error("no supported_groups");
}

function captureHello(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.once("data", (buf) => {
        try {
          resolve(groupsOf(buf));
        } catch (error) {
          reject(error);
        }
        sock.end();
        server.close();
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      const socket = tls.connect({
        host: "127.0.0.1",
        port: address.port,
        servername: "localhost",
        rejectUnauthorized: false,
      });
      socket.on("error", () => {});
    });
  });
}

test("the published group list keeps the hybrid optional and the classical names", () => {
  assert.equal(HYBRID_TLS_GROUPS, "?X25519MLKEM768:X25519:P-256");
});

test("preferHybridTlsGroups offers the hybrid first and still offers X25519 and P-256", async () => {
  preferHybridTlsGroups();
  assert.equal(tls.DEFAULT_ECDH_CURVE, HYBRID_TLS_GROUPS);
  assert.deepEqual(await captureHello(), ["X25519MLKEM768", "x25519", "secp256r1"]);
});

test("a classical peer still completes after the published pin", () => {
  preferHybridTlsGroups();
  const dir = mkdtempSync(join(tmpdir(), "gate-tls-groups-"));
  try {
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "ec",
      "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", join(dir, "key.pem"),
      "-out", join(dir, "cert.pem"),
      "-nodes", "-subj", "/CN=localhost", "-days", "1",
    ], { encoding: "utf8" });
    assert.equal(gen.status, 0, gen.stderr);
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e", NEGOTIATE,
    ], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        TLS_CERT: join(dir, "cert.pem"),
        TLS_KEY: join(dir, "key.pem"),
        TLS_GROUPS: HYBRID_TLS_GROUPS,
      },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const got = JSON.parse(child.stdout) as {
      x25519: { protocol: string; ephemeral: { name?: string } };
      p256: { protocol: string; ephemeral: { name?: string } };
    };
    assert.equal(got.x25519.protocol, "TLSv1.3");
    assert.equal(got.x25519.ephemeral.name, "X25519");
    assert.equal(got.p256.protocol, "TLSv1.3");
    assert.equal(got.p256.ephemeral.name, "prime256v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const NEGOTIATE = `
import fs from "node:fs";
import tls from "node:tls";
tls.DEFAULT_ECDH_CURVE = process.env.TLS_GROUPS;
const cert = fs.readFileSync(process.env.TLS_CERT);
const key = fs.readFileSync(process.env.TLS_KEY);
function once(ecdhCurve) {
  return new Promise((resolve, reject) => {
    const server = tls.createServer({ cert, key, ecdhCurve }, (sock) => sock.end());
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const socket = tls.connect({
        host: "127.0.0.1",
        port: server.address().port,
        servername: "localhost",
        rejectUnauthorized: false,
      }, () => {
        const info = { protocol: socket.getProtocol(), ephemeral: socket.getEphemeralKeyInfo() };
        socket.end();
        server.close(() => resolve(info));
      });
      socket.on("error", reject);
    });
  });
}
const x25519 = await once("X25519");
const p256 = await once("P-256");
process.stdout.write(JSON.stringify({ x25519, p256 }));
`;
