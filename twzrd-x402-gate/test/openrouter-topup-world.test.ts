/**
 * The top-up guard against random trouble. Each seed is one repeatable story;
 * a failure prints the seed and everything that happened. Replay or widen with
 *   TWZRD_TOPUP_SEEDS=1234 npx tsx --test test/openrouter-topup-world.test.ts
 *   TWZRD_TOPUP_SEEDS=0-5000 npx tsx --test test/openrouter-topup-world.test.ts
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./helpers/tmpdir.js";
import { TopupWorld } from "./helpers/topup-world.js";

const [first, last] = (process.env.TWZRD_TOPUP_SEEDS ?? "1-400").split("-").map(Number) as [number, number?];

test("random trouble: never paid twice, never over a limit, never past a stop, never a false \"nothing was paid\"", async (t) => {
  const dir = tempDir("twzrd-topup-world-");
  let sends = 0, restores = 0;
  for (let seed = first; seed <= (last ?? first); seed += 1) {
    const world = new TopupWorld(seed, join(dir, String(seed)));
    try {
      for (let i = 0; i < 40; i += 1) await world.step();
      await world.finish();
    } catch (err) {
      throw new Error(`seed ${seed}: ${(err as Error).message}\n${world.trace.join("\n")}`, { cause: err });
    }
    sends += world.sends;
    restores += world.restores;
  }
  t.diagnostic(`${sends} payments left, ${restores} older copies restored`);
  assert.ok(sends > 0);
});
