#!/usr/bin/env node
/**
 * Pack smoke: build, npm pack, clean-install, then verify public exports and
 * the version used in the preflight attribution header.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const temp = mkdtempSync(join(tmpdir(), "twzrd-x402-gate-pack-"));

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
  }
  return result;
}

try {
  run("npx", ["--yes", "tsc"], root);
  run("npm", ["pack", "--json", "--ignore-scripts"], root);
  const tarball = readdirSync(root).find((name) => name.endsWith(".tgz") && name.includes(pkg.version));
  if (!tarball) throw new Error(`npm pack produced no tarball for ${pkg.name}@${pkg.version}`);

  // Inspect the tarball itself. npm install chmod's extracted bins to 0755 even
  // when the packed file is 0644, so a post-install spawn would miss a 4f6cde7
  // regression (workspace/file: links then exit 126).
  const listing = run("tar", ["-tzvf", tarball], root).stdout;
  for (const rel of Object.values(pkg.bin || {})) {
    const packed = `package/${String(rel).replace(/^\.\//, "")}`;
    const line = listing.split("\n").find((l) => l.trimEnd().endsWith(packed));
    if (!line) throw new Error(`pack-smoke: tarball missing ${packed}`);
    const mode = line.trim().split(/\s+/, 1)[0];
    if (mode.length < 4 || mode[3] !== "x") {
      throw new Error(`pack-smoke: ${packed} is not owner-executable in tarball (${mode})`);
    }
  }

  // No packed file may carry the unsafe surface, even unreachable by specifier
  // (0.11.1 shipped dist/unsafe.js; 0.11.2 removed it).
  const unsafeFile = listing.split("\n").find((l) => /\/unsafe\.(js|d\.ts)(\.map)?$/.test(l.trimEnd()));
  if (unsafeFile) throw new Error(`pack-smoke: tarball ships an unsafe module: ${unsafeFile.trim()}`);
  // The published CHANGELOG must date the version it ships.
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  if (new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")} .*unreleased`, "m").test(changelog)) {
    throw new Error(`pack-smoke: CHANGELOG still says ${pkg.version} is unreleased`);
  }

  // npm truncates README at 64 KiB. The landing page must stay well under that.
  const readmeBytes = Buffer.byteLength(readFileSync(join(root, "README.md")));
  if (readmeBytes >= 20 * 1024) {
    throw new Error(`pack-smoke: README.md is ${readmeBytes} bytes; keep the npm landing page under 20 KiB (npm truncates at 64 KiB)`);
  }
  if (listing.split("\n").some((l) => /\/docs\//.test(l.trimEnd()))) {
    throw new Error("pack-smoke: tarball must not include docs/ (package reference stays in the repo)");
  }

  const consumer = join(temp, "consumer");
  run("mkdir", ["-p", consumer], temp);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
  copyFileSync(join(root, tarball), join(consumer, tarball));
  run("npm", ["install", `./${tarball}`, "--ignore-scripts", "--no-audit", "--no-fund"], consumer);

  writeFileSync(join(consumer, "smoke.mjs"), `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as gate from "twzrd-x402-gate";
const require = createRequire(import.meta.url);
const pkg = require("twzrd-x402-gate/package.json");
assert.equal(typeof gate.twzrd.safeFetch, "function");
assert.equal(typeof gate.createBuyerFetch, "function");
assert.equal(typeof gate.BuyerFetchBlockedError, "function");
assert.equal(typeof gate.spendControlSafeFetch, "function");
assert.equal(typeof gate.assertIntentApproved, "function");
assert.equal(typeof gate.exportEvidenceBundle, "function");
assert.equal(typeof gate.listDirectoryCallables, "function");
assert.equal(gate.EVIDENCE_BUNDLE_SCHEMA, "twzrd.evidence_bundle.v1");
assert.equal(gate.CLIENT_VERSION, pkg.version);
const declared = Object.keys(pkg.exports || {}).filter(
  (k) => k !== "." && k !== "./package.json",
);
for (const sub of declared) {
  const spec = pkg.exports[sub];
  const target = typeof spec === "string" ? spec : spec?.import;
  assert.ok(target, "declared export " + sub + " has no import target");
  await import("twzrd-x402-gate/" + sub.slice(2));
}
// Bypass API must not ship on the public surface (#2382).
assert.equal(gate.unsafeAssertIntentApprovedWithoutSignature, undefined);
assert.equal(pkg.exports["./unsafe"], undefined);
let seenDefault = "unset";
let seenOptIn = "unset";
const stub = (slot) => async (_url, init) => {
  slot.v = new Headers(init?.headers).get("X-TWZRD-Client");
  return new Response(JSON.stringify({ readiness_card: { decision: "allow", trust_score: 90 } }), {
    status: 200, headers: { "content-type": "application/json" },
  });
};
const def = { v: null };
await gate.twzrdPreflight({ resource_name: "pack-smoke", seller_wallet: "SELLER" }, gate.resolveConfig({
  fetch: stub(def),
}));
seenDefault = def.v;
assert.equal(seenDefault, null, "default preflight sends no X-TWZRD-Client");
const opt = { v: null };
await gate.twzrdPreflight({ resource_name: "pack-smoke", seller_wallet: "SELLER" }, gate.resolveConfig({
  identifyingHeaders: true,
  fetch: stub(opt),
}));
seenOptIn = opt.v;
assert.equal(seenOptIn, "twzrd-x402-gate/" + pkg.version);
console.log("pack-smoke consumer: OK v" + pkg.version);
`);
  const smoke = run("node", ["smoke.mjs"], consumer);
  process.stdout.write(smoke.stdout);
  console.log(`pack-smoke: ALL PASSED (${pkg.name}@${pkg.version})`);
} finally {
  for (const entry of readdirSync(root)) {
    if (entry.endsWith(".tgz")) rmSync(join(root, entry), { force: true });
  }
  rmSync(temp, { recursive: true, force: true });
}
