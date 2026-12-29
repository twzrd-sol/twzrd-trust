// Outbound TLS from this repo's Node 24.5+ jobs and images offers X25519MLKEM768
// first, and still offers X25519 and P-256. The pin is Node's tls option.
// The handshake test reads the group the peer selects. A classical peer is a pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const rootDir = fileURLToPath(root);
const GROUPS_CJS = new URL('../config/tls-groups.cjs', import.meta.url);
const CURVE = 'X25519MLKEM768:X25519:P-256';
const TLS_NODE_OPTIONS = '--require ${{ github.workspace }}/config/tls-groups.cjs';
const NODE_SPEC = '>=24.5.0 <25.0.0';
const OFFERED = ['X25519MLKEM768', 'x25519', 'secp256r1'];

const GROUP_NAMES = {
  0x0017: 'secp256r1',
  0x0018: 'secp384r1',
  0x0019: 'secp521r1',
  0x001d: 'x25519',
  0x001e: 'x448',
  0x0100: 'ffdhe2048',
  0x0101: 'ffdhe3072',
  0x11ec: 'X25519MLKEM768',
};

test('config/tls-groups.cjs sets the hybrid and the two classical groups', () => {
  const source = readFileSync(GROUPS_CJS, 'utf8');
  assert.match(source, new RegExp(`tls\\.DEFAULT_ECDH_CURVE = "${CURVE}"`));
  assert.equal(source.includes('generateKeyPair'), false);
});

test('a Node process that loads the pin offers only those groups, hybrid first', () => {
  const child = spawnSync(process.execPath, [
    '--require', fileURLToPath(GROUPS_CJS),
    '--input-type=module',
    '-e', OFFER_SCRIPT,
  ], { cwd: rootDir, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.deepEqual(JSON.parse(child.stdout), OFFERED);
});

test('package engines stay where they were', () => {
  const rootPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const gatePkg = JSON.parse(readFileSync(new URL('../twzrd-x402-gate/package.json', import.meta.url), 'utf8'));
  const verifierPkg = JSON.parse(readFileSync(new URL('../twzrd-log-verifier/package.json', import.meta.url), 'utf8'));
  assert.equal(rootPkg.engines.node, '>=20');
  assert.equal(gatePkg.engines.node, '>=18');
  assert.equal(verifierPkg.engines.node, '>=18');
});

test('Docker images are Node 24.5 or newer and embed the same group list', () => {
  const assignment = `tls.DEFAULT_ECDH_CURVE = "${CURVE}"`;
  for (const path of [
    '../agent-killswitch/Dockerfile',
    '../examples/autonomous-sentinel/deploy/Dockerfile',
  ]) {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const froms = [...text.matchAll(/^FROM node:(\S+)/gm)];
    assert.ok(froms.length >= 1, path);
    for (const from of froms) {
      const version = /^24\.(\d+)(?:\.(\d+))?/.exec(from[1]);
      assert.ok(version, `${path} ${from[1]} is not Node 24.5 or newer`);
      assert.ok(Number(version[1]) >= 5, `${path} ${from[1]} is older than 24.5`);
    }
    assert.doesNotMatch(text, /^FROM node:24(?:[^.\d]|$)/m, path);
    assert.doesNotMatch(text, /node:22|node:20/);
    assert.ok(text.includes(assignment), path);
    assert.match(text, /NODE_OPTIONS="--require \/etc\/twzrd\/tls-groups\.cjs"/);
    assert.doesNotMatch(text, /ssh/i);
  }
});

test('every setup-node job is Node 24.5 or newer and pins groups without handing them to actions', () => {
  const yaml = createRequire(new URL('../agent-killswitch/package.json', import.meta.url))('js-yaml');
  const dir = new URL('../.github/workflows/', import.meta.url);
  const names = readdirSync(dir).filter((name) => name.endsWith('.yml'));
  assert.ok(names.includes('ci.yml'));
  for (const name of names) {
    const text = readFileSync(new URL(name, dir), 'utf8');
    assert.doesNotMatch(text, /node-version:\s*['"]?20\b/);
    assert.doesNotMatch(text, /node-version:\s*['"]?22\b/);
    assert.doesNotMatch(text, /node-version:\s*['"]?24(?:['"]|\s|$)/);
    assert.doesNotMatch(text, /node-version:\s*['"]?24\.[0-4](?:\D|$)/);
    assert.doesNotMatch(text, /fromJSON\('\[24\]'\)/);
    assert.doesNotMatch(text, /fromJSON\('\[[^\]]*\b(?:20|22)\b/);
    if (!text.includes('setup-node')) continue;
    const doc = yaml.load(text);
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      const steps = job.steps ?? [];
      if (!steps.some((step) => String(step.uses ?? '').includes('setup-node'))) continue;
      assert.equal(job.env?.NODE_OPTIONS, TLS_NODE_OPTIONS, `${name} ${jobName}`);
      for (const step of steps) {
        const version = step.with?.['node-version'];
        if (version !== undefined) {
          assert.equal(String(version), NODE_SPEC, `${name} ${jobName} node-version ${version}`);
        }
        if (step.uses) {
          assert.equal(step.env?.NODE_OPTIONS, '', `${name} ${jobName} ${step.uses} must clear NODE_OPTIONS`);
        }
      }
    }
  }
});

test('npm publish still requests provenance', () => {
  for (const name of [
    'publish.yml',
    'publish-mandate.yml',
    'publish-cli.yml',
    'publish-log-verifier.yml',
    'publish-eliza-plugin.yml',
    'publish-agent-killswitch.yml',
  ]) {
    const text = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    assert.match(text, /npm publish --access public --provenance/);
  }
});

const OFFER_SCRIPT = `
import net from "node:net";
import tls from "node:tls";
const names = ${JSON.stringify(GROUP_NAMES)};
function groupsOf(buf) {
  if (buf.length < 5 || buf[0] !== 22) throw new Error("not a handshake");
  let o = 5;
  if (buf[o] !== 1) throw new Error("not a client hello");
  o += 4 + 2 + 32;
  const sidLen = buf[o]; o += 1 + sidLen;
  const csLen = buf.readUInt16BE(o); o += 2 + csLen;
  const compLen = buf[o]; o += 1 + compLen;
  const extLen = buf.readUInt16BE(o); o += 2;
  const end = o + extLen;
  while (o + 4 <= end) {
    const type = buf.readUInt16BE(o); o += 2;
    const len = buf.readUInt16BE(o); o += 2;
    const data = buf.subarray(o, o + len);
    o += len;
    if (type === 10) {
      const glen = data.readUInt16BE(0);
      const groups = [];
      for (let i = 2; i + 1 < 2 + glen; i += 2) {
        const id = data.readUInt16BE(i);
        groups.push(names[id] || "0x" + id.toString(16));
      }
      return groups;
    }
  }
  throw new Error("no supported_groups");
}
const server = net.createServer((sock) => {
  sock.once("data", (buf) => {
    process.stdout.write(JSON.stringify(groupsOf(buf)));
    sock.end();
    server.close();
  });
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  const socket = tls.connect({ host: "127.0.0.1", port, servername: "localhost", rejectUnauthorized: false });
  socket.on("error", () => {});
});
`;

test('a handshake reports the group the peer selects, including X25519 and P-256', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tls-groups-'));
  try {
    const gen = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'ec',
      '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', join(dir, 'key.pem'),
      '-out', join(dir, 'cert.pem'),
      '-nodes', '-subj', '/CN=localhost', '-days', '1',
    ], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const child = spawnSync(process.execPath, [
      '--require', fileURLToPath(GROUPS_CJS),
      '--input-type=module',
      '-e', NEGOTIATE_SCRIPT,
    ], {
      cwd: rootDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TLS_CERT: join(dir, 'cert.pem'),
        TLS_KEY: join(dir, 'key.pem'),
      },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const got = JSON.parse(child.stdout);
    assert.equal(got.x25519.protocol, 'TLSv1.3');
    assert.deepEqual(got.x25519.ephemeral, { type: 'ECDH', name: 'X25519', size: 253 });
    assert.equal(got.p256.protocol, 'TLSv1.3');
    assert.deepEqual(got.p256.ephemeral, { type: 'ECDH', name: 'prime256v1', size: 256 });
    // This test used to require an empty ephemeral object for the hybrid
    // handshake. Node 24.19.0 and 24.22.1 report the named group instead, so
    // accept exactly that shape or the empty one, and nothing else. X25519 and
    // P-256 above are accepted; the peer is not required to pick the hybrid.
    assert.equal(got.hybrid.protocol, 'TLSv1.3');
    if (Object.hasOwn(got.hybrid.ephemeral, 'name')) {
      assert.deepEqual(got.hybrid.ephemeral, { type: 'TLSGroup', name: 'X25519MLKEM768' });
    } else {
      assert.deepEqual(got.hybrid.ephemeral, {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const NEGOTIATE_SCRIPT = `
import fs from "node:fs";
import tls from "node:tls";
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
const hybrid = await once("X25519MLKEM768");
const x25519 = await once("X25519");
const p256 = await once("P-256");
process.stdout.write(JSON.stringify({ hybrid, x25519, p256 }));
`;
