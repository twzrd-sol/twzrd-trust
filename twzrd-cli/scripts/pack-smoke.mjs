#!/usr/bin/env node
/**
 * Builds and packs twzrd, inspects the tarball, installs it from the public
 * registry into an empty folder, and runs the installed command and import.
 * The publish workflow runs this before `npm publish`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const temp = mkdtempSync(join(tmpdir(), "twzrd-cli-pack-"));
const fail = (why) => { throw new Error(`pack-smoke: ${why}`); };

function run(command, args, cwd, want = 0) {
  const r = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== want) {
    process.stderr.write(`${r.stdout ?? ""}${r.stderr ?? ""}`);
    fail(`${command} ${args.join(" ")} exited ${r.status}, expected ${want}`);
  }
  return r.stdout;
}

try {
  run("npm", ["run", "build"], root);
  const packed = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp], root))[0];
  if (packed.name !== pkg.name || packed.version !== pkg.version) fail(`packed ${packed.name}@${packed.version}`);
  const tarball = join(temp, packed.filename);

  // Read the tarball itself: npm install makes commands executable, which would hide a missing bit.
  const listing = run("tar", ["-tzvf", tarball], temp).split("\n").filter(Boolean);
  const paths = new Set(listing.map((l) => l.trim().split(/\s+/).pop().replace(/^package\//, "")));
  const required = ["package.json", "README.md", "CHANGELOG.md", "LICENSE"];
  for (const name of readdirSync(join(root, "src"))) {
    required.push(`src/${name}`);
    if (!name.endsWith(".d.ts")) required.push(`dist/src/${name.replace(/\.ts$/, ".js")}`, `dist/src/${name.replace(/\.ts$/, ".d.ts")}`);
  }
  const missing = required.filter((p) => !paths.has(p));
  if (missing.length) fail(`the tarball is missing ${missing.join(", ")}`);
  const extra = [...paths].filter((p) => !required.includes(p));
  if (extra.length) fail(`the tarball ships ${extra.join(", ")}`);
  const mode = listing.find((l) => l.endsWith("package/dist/src/cli.js"))?.trim().split(/\s+/, 1)[0] ?? "";
  if (mode[3] !== "x") fail(`dist/src/cli.js is not executable (${mode})`);

  const app = join(temp, "app");
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"], app);
  const bin = join(app, "node_modules", ".bin", "twzrd");
  if (run(bin, ["--version"], app).trim() !== pkg.version) fail("the installed command reports another version");
  if (!run(bin, ["--help"], app).includes("twzrd verify receipt FILE")) fail("the installed --help is not this version's");

  // A real TWZRD receipt passes with nothing sent; one changed character fails.
  const receipt = readFileSync(join(root, "test", "fixtures", "twzrd-receipt-v7.json"), "utf8");
  writeFileSync(join(app, "receipt.json"), receipt);
  if (!run(bin, ["verify", "receipt", "receipt.json"], app).includes("Sent: nothing.")) fail("a TWZRD receipt check sent something");
  const altered = receipt.replace(/("score"\s*:\s*)(\d)/, (_, k, d) => k + ((Number(d) + 1) % 9 || 1));
  if (altered === receipt) fail("the fixture has no score to alter");
  writeFileSync(join(app, "altered.json"), altered);
  run(bin, ["verify", "receipt", "altered.json"], app, 1);

  run("node", ["--input-type=module", "-e", `
    const t = await import("twzrd");
    for (const n of ["run", "judge", "judgeCost", "parseQuote", "checkSigned"]) if (typeof t[n] !== "function") throw new Error(n);`], app);
  console.log(`pack-smoke: passed (${pkg.name}@${pkg.version}, ${paths.size} files, ${packed.size} bytes)`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
