/**
 * A key file that cannot be loaded gives one fixed message.
 *
 * JSON.parse quotes the text it could not read, and Node prints the whole source
 * line of an uncaught parse error, so passing the parser's error on can put key
 * bytes in a terminal or a log. Both scripts run here as real child processes.
 * Every key is random, made for this run, and holds nothing.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "./helpers/tmpdir.js";

const dir = tempDir("twzrd-key-file-errors-");
const scriptPath = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** A Solana-format key: 32 secret bytes, then the 32 public bytes. */
function throwawayKey(): number[] {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const secret = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return [...secret, ...pub];
}

let files = 0;
function keyFile(content: string): string {
  const file = join(dir, `key-${files++}.json`);
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/** What the script is given as its key path, for each way a key can be damaged. */
function damagedKeys(): Array<[string, string]> {
  const key = throwawayKey();
  const text = JSON.stringify(key);
  const middle = text.indexOf(",", text.length / 2);
  return [
    ["cut off part way", keyFile(text.slice(0, middle))],
    ["a stray character in the middle", keyFile(`${text.slice(0, middle)}x${text.slice(middle)}`)],
    ["no opening bracket", keyFile(text.slice(1))],
    ["text after the end", keyFile(`${text}${text}`)],
    ["not JSON at all", keyFile(Buffer.from(key).toString("hex").replace(/^./, "f"))],
    ["one byte short", keyFile(JSON.stringify(key.slice(0, 63)))],
    ["halves that do not match", keyFile(JSON.stringify([...key.slice(0, 32), ...throwawayKey().slice(32)]))],
    ["an empty file", keyFile("")],
    ["no such file", join(dir, "absent.json")],
    ["the key given in place of its path", text],
    ["a spaced key given in place of its path", JSON.stringify(key, null, 1).replace(/\n/g, " ")],
  ];
}

// Loaded before each script. Nothing here may reach a network, and the two MPP
// packages are pinned in e2e/mpp's own lockfile, which the root install leaves out.
const preload = join(dir, "preload.mjs");
writeFileSync(preload, `
import { registerHooks } from "node:module";
globalThis.fetch = async () => { console.error("TEST_NETWORK_CALL"); throw new Error("no network in this test"); };
const stubs = {
  "mppx/client": "export const Mppx = { create: () => ({ fetch: globalThis.fetch }) }",
  "@solana/mpp/client": "export const charge = () => ({})",
};
registerHooks({
  resolve: (specifier, context, next) => stubs[specifier]
    ? { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true }
    : next(specifier, context),
});
`);

type Run = { code: number | null; stdout: string; stderr: string };
function run(nodeArgs: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, ...nodeArgs], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_NO_WARNINGS: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

const payQuickOnce = (key: string) => run([scriptPath("e2e/mpp/pay-quick-once.mjs"), key], {});
const foreignPayer = (key: string) =>
  run(["--import", import.meta.resolve("tsx"), scriptPath("examples/foreign-payer.ts"), "https://seller.invalid/paid"], {
    PAYER_SVM_KEY: key,
    MAX_USD: "0.01",
    DAILY_USD: "0.01",
  });

// The whole of stdout and stderr is compared, so not one character of the key,
// the path or the parser's own words can be there. assert.ok, not assert.equal:
// a failure must not print the output it is complaining about.
function assertOnly(got: Run, message: string): void {
  assert.equal(got.code, 2, "exit code");
  assert.ok(got.stdout === "", `stdout must be empty, it has ${got.stdout.length} characters`);
  assert.ok(got.stderr === `${message}\n`, `stderr must be the fixed message, it has ${got.stderr.length} characters`);
}

describe("e2e/mpp/pay-quick-once.mjs with a key it cannot load", { concurrency: 4 }, () => {
  const message = "REFUSE: cannot load the key file. Check the path, and that it is a JSON array of 64 bytes.";
  for (const [damage, key] of damagedKeys()) {
    it(damage, async () => assertOnly(await payQuickOnce(key), message));
  }
  it("a good key still loads, and is refused because it is not the proof payer", async () => {
    const got = await payQuickOnce(keyFile(JSON.stringify(throwawayKey())));
    assert.equal(got.code, 3);
    assert.match(got.stdout, /^payer [1-9A-HJ-NP-Za-km-z]{32,44} \n$/);
    assert.match(got.stderr, /^REFUSE: key is not the proof payer [1-9A-HJ-NP-Za-km-z]{32,44}\n$/);
  });
});

describe("examples/foreign-payer.ts with a key it cannot load", { concurrency: 4 }, () => {
  const message = "[twzrd] cannot load the key file in PAYER_SVM_KEY. Check the path, and that it is a JSON array of 64 bytes.";
  for (const [damage, key] of damagedKeys()) {
    it(damage, async () => assertOnly(await foreignPayer(key), message));
  }
  it("a good key still loads, and the run goes on to the request", async () => {
    const got = await foreignPayer(keyFile(JSON.stringify(throwawayKey())));
    assert.ok(got.stderr.startsWith("TEST_NETWORK_CALL\n"), "the first thing after a good key is the request");
  });
  it("a house key path is still refused by name", async () => {
    const got = await foreignPayer(join(dir, "security/wallets/outbid/payer.json"));
    assert.equal(got.code, 2);
    assert.match(got.stderr, /^\[twzrd\] house payer key refused: /);
  });
});
