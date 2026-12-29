/**
 * A key file that cannot be loaded gives one fixed message.
 *
 * JSON.parse quotes the text it could not read, and Node prints the whole source
 * line of an uncaught parse error, so passing the parser's error on can put key
 * bytes in a terminal or a log. Each script runs here as a real child process.
 * Every key is random, made for this run, and holds nothing.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { base58 } from "@scure/base";
import { tempDir } from "./helpers/tmpdir.js";

const dir = tempDir("twzrd-key-file-errors-");
const scriptPath = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

function throwawayKey(): { secret: Uint8Array; pub: Uint8Array } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    secret: privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32),
    pub: publicKey.export({ format: "der", type: "spki" }).subarray(-32),
  };
}

let files = 0;
function keyFile(content: string): string {
  const file = join(dir, `key-${files++}.json`);
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/** What a script is given as its key path, for each way a key can be damaged. */
type Cases = Array<[string, string]>;

/** Damage that does not depend on the format. `at` is a place inside the key. */
function damaged(key: unknown, at: number, stray: string): Cases {
  const text = JSON.stringify(key);
  return [
    ["cut off part way", keyFile(text.slice(0, at))],
    ["a stray character in the middle", keyFile(text.slice(0, at) + stray + text.slice(at))],
    ["no opening bracket", keyFile(text.slice(1))],
    ["text after the end", keyFile(text + text)],
    ["an empty file", keyFile("")],
    ["JSON null", keyFile("null")],
    ["no such file", join(dir, "absent.json")],
    ["the key given in place of its path", text],
    ["a spaced key given in place of its path", JSON.stringify(key, null, 1).replace(/\n/g, " ")],
  ];
}

/** The Solana format: a JSON array of 32 secret bytes, then the 32 public bytes. */
const arrayKey = ({ secret, pub } = throwawayKey()) => [...secret, ...pub];
function damagedArrays(): Cases {
  const key = arrayKey();
  const text = JSON.stringify(key);
  return [
    ...damaged(key, text.indexOf(",", text.length / 2), "x"),
    ["not JSON at all", keyFile(`f${Buffer.from(key).toString("hex")}`)],
    ["one byte short", keyFile(JSON.stringify(key.slice(0, 63)))],
    ["halves that do not match", keyFile(JSON.stringify([...key.slice(0, 32), ...arrayKey().slice(32)]))],
  ];
}

/** The wallet format of official-x402-dogfood.ts: a base58 seed in `privateKey`. */
const walletKey = ({ secret, pub } = throwawayKey()) => ({
  privateKey: base58.encode(secret),
  address: base58.encode(pub),
});
function damagedWallets(): Cases {
  const { secret } = throwawayKey();
  return [
    // Character 40 is inside privateKey, and 0 is not a base58 letter.
    ...damaged(walletKey(), 40, "0"),
    ["the bare seed, not JSON", keyFile(base58.encode(secret))],
    ["one byte short", keyFile(JSON.stringify({ privateKey: base58.encode(secret.subarray(1)) }))],
    ["a key in the array format", keyFile(JSON.stringify(arrayKey()))],
    ["a seed that is not a string", keyFile(JSON.stringify({ privateKey: [...secret] }))],
  ];
}

// Loaded before each script. A request is reported and refused, so nothing here
// reaches a network. The stubbed packages are pinned in the e2e lockfiles, which
// the root install leaves out.
const preload = join(dir, "preload.mjs");
writeFileSync(preload, `
import { registerHooks } from "node:module";
globalThis.fetch = async () => { console.error("TEST_NETWORK_CALL"); throw new Error("no network in this test"); };
const stubs = {
  "mppx/client": "export const Mppx = { create: () => ({ fetch: globalThis.fetch }) }",
  "@solana/mpp/client": "export const charge = () => ({})",
  "@x402/mcp": "export const createPaymentWrapper = () => {}; export const wrapMCPClientWithPayment = () => {}",
};
registerHooks({
  resolve: (specifier, context, next) => stubs[specifier]
    ? { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true }
    : next(specifier, context),
});
`);

type Run = { code: number | null; stdout: string; stderr: string };
function run(nodeArgs: string[], env: Record<string, string> = {}): Promise<Run> {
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
const tsx = (rel: string) => ["--import", import.meta.resolve("tsx"), scriptPath(rel)];

const URL_ = "https://seller.invalid/paid";
const ARRAY_HINT = "Check the path, and that it is a JSON array of 64 bytes.";
const REACHED_NETWORK = /^TEST_NETWORK_CALL\n/;

type Script = {
  name: string;
  run: (key: string) => Promise<Run>;
  cases: Cases;
  /** The whole of stderr for a key that cannot be loaded. */
  message: string;
  /** The whole of stdout for a key that cannot be loaded. */
  stdout: string;
  goodKey: unknown;
  /** How stderr looks when the key did load. */
  loaded: RegExp;
  refusesHouseKeys: boolean;
};

const scripts: Script[] = [
  {
    name: "e2e/mpp/pay-quick-once.mjs",
    run: (key) => run([scriptPath("e2e/mpp/pay-quick-once.mjs"), key]),
    cases: damagedArrays(),
    message: `REFUSE: cannot load the key file. ${ARRAY_HINT}\n`,
    stdout: "",
    goodKey: arrayKey(),
    loaded: /^REFUSE: key is not the proof payer [1-9A-HJ-NP-Za-km-z]{32,44}\n$/,
    refusesHouseKeys: false,
  },
  {
    name: "examples/foreign-payer.ts",
    run: (key) => run([...tsx("examples/foreign-payer.ts"), URL_], { PAYER_SVM_KEY: key, MAX_USD: "0.01", DAILY_USD: "0.01" }),
    cases: damagedArrays(),
    message: `[twzrd] cannot load the key file in PAYER_SVM_KEY. ${ARRAY_HINT}\n`,
    stdout: "",
    goodKey: arrayKey(),
    loaded: REACHED_NETWORK,
    refusesHouseKeys: true,
  },
  {
    name: "e2e/mcp-presign-proof.ts",
    run: (key) => run([...tsx("e2e/mcp-presign-proof.ts"), "block"], { TWZRD_E2E_PAYER_KEYPAIR: key }),
    cases: damagedArrays(),
    message: `cannot load the key file in TWZRD_E2E_PAYER_KEYPAIR. ${ARRAY_HINT}\n`,
    stdout: "=== PHASE: block (free - no signing, no spend) ===\n",
    goodKey: arrayKey(),
    loaded: REACHED_NETWORK,
    refusesHouseKeys: true,
  },
  {
    name: "examples/official-x402-dogfood.ts",
    run: (key) => run(tsx("examples/official-x402-dogfood.ts"), { SVM_KEYPAIR_PATH: key, DOGFOOD_URL: URL_ }),
    cases: damagedWallets(),
    message:
      "cannot load the wallet file in SVM_KEYPAIR_PATH. Check the path, and that it is JSON with a base58 privateKey seed.\n",
    stdout: `official-x402-dogfood\nmode ALLOW (decision-only default)\nurl ${URL_}\nmax_amount_micro 1000\n`,
    goodKey: walletKey(),
    loaded: REACHED_NETWORK,
    refusesHouseKeys: false,
  },
];

for (const script of scripts) {
  describe(`${script.name} with a key it cannot load`, { concurrency: 4 }, () => {
    for (const [damage, key] of script.cases) {
      it(damage, async () => {
        const got = await script.run(key);
        assert.equal(got.code, 2, "exit code");
        // All of stdout and stderr is compared, so not one character of the key, the
        // path or the parser's own words can be there. assert.ok, not assert.equal: a
        // failure must not print the output it is complaining about.
        assert.ok(got.stderr === script.message, `stderr must be the fixed message, it has ${got.stderr.length} characters`);
        assert.ok(got.stdout === script.stdout, `stdout must be the usual lines, it has ${got.stdout.length} characters`);
      });
    }
    it("a good key still loads", async () => {
      const got = await script.run(keyFile(JSON.stringify(script.goodKey)));
      assert.match(got.stderr, script.loaded);
    });
    if (script.refusesHouseKeys) {
      it("a house key path is still refused by name", async () => {
        const got = await script.run(join(dir, "security/wallets/outbid/payer.json"));
        assert.match(got.stderr, /\[twzrd\] house payer key refused: /);
        assert.ok(!got.stderr.includes("TEST_NETWORK_CALL"), "refused before any request");
      });
    }
  });
}
