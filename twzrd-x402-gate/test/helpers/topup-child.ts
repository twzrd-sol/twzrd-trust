/**
 * Child process for the top-up tests. argv: recordDir, countFile, purchase, mode.
 * Every signature appends one byte to countFile, so signatures are counted
 * across processes. `crash` kills the process the moment the wallet is asked.
 */
import { appendFileSync } from "node:fs";
import { createOpenRouterTopup } from "../../src/openrouter-topup.js";
import { FakeOpenRouter, TEST_KEY } from "./fake-openrouter.js";

const [recordDir, countFile, purchase, mode] = process.argv.slice(2) as [string, string, string, string];
const seller = new FakeOpenRouter();
seller.now = Date.now();
if (mode === "crash") seller.paidReply = "never_arrives";
const topup = createOpenRouterTopup({
  managementKey: TEST_KEY,
  maxTotalUsd: "11.00",
  maxPerDayUsd: "1000.00",
  recordDir,
  waitMs: 0,
  fetch: seller.fetch,
  pay: async (input) => {
    appendFileSync(countFile, "x");
    if (mode === "crash") process.kill(process.pid, "SIGKILL");
    // Hold the claim for a moment so the other processes run into it.
    await new Promise((done) => setTimeout(done, 200));
    return seller.pay(input);
  },
});
try {
  const r = await topup.buy({ purchase, creditsUsd: "10.00" });
  console.log(JSON.stringify({ status: r.status, signedNow: r.signedNow }));
} catch (err) {
  console.log(JSON.stringify({ code: (err as { code?: string }).code ?? String(err) }));
}
