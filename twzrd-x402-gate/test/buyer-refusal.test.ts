import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BuyerFetchBlockedError } from "../src/buyer-fetch.js";
import { refusalSetting } from "../src/buyer-refusal.js";

const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const found = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1]);

/** Reasons twzrdApprovePayment gives when it approves; they never become a refusal. */
const APPROVALS = new Set([
  "twzrd_allow", "twzrd_warn_allowed", "twzrd_unevaluated_within_cap_", "twzrd_fail_open", "twzrd_wash_capped_",
]);

/**
 * Every reason createBuyerFetch can raise, read from the code that produces it: its own
 * refusals, every code payto.ts exports, the network classifier's refusals, and what
 * twzrdApprovePayment, the wash policy and the sentinels return. Dynamic codes come out as their prefix. A code added
 * later without a setting fails the test below.
 */
function reachableCodes(): string[] {
  const buyer = source("buyer-fetch.ts");
  const outerCatch = /const reason = ([^;]+);/.exec(buyer)?.[1] ?? "";
  const codes = [
    ...found(buyer, /refuse\(attempt, "([a-z_]+)"/g),
    ...found(buyer, /BuyerFetchBlockedError\("([a-z_]+)"/g),
    ...found(outerCatch, /"([a-z_]+)"/g),
    ...found(source("payto.ts"), /^export const [A-Z_]+ = "([a-z_]+)";$/gm),
    ...found(source("network.ts"), /"(network_[a-z_]+)"/g),
    ...found(source("policy.ts"), /(?:reason(?::| =) |refuse\(|observeBlock\()[`"]([a-z][a-z0-9_]*)/g),
    ...found(source("merchant-card.ts"), /[`"](twzrd_wash_[a-z_]+)/g),
    ...found(source("binding-plane.ts"), /return [`"](twzrd_[a-z_]+)/g),
  ];
  return [...new Set(codes)].filter((code) => !APPROVALS.has(code));
}

test("every reason createBuyerFetch can raise names its setting or says why there is none", () => {
  const codes = reachableCodes();
  // If a pattern stops matching, this fails before the loop below can pass on nothing.
  for (const code of ["unauthorized_recipient", "decision_log_unavailable", "request_failed", "batch_settlement_refused",
    "gateway_timeout_refused", "max_validity_window_refused", "svm_upto_refused", "network_not_scored", "network_missing",
    "twzrd_fail_closed", "twzrd_card_unreachable_fail_closed",
    "twzrd_score_", "twzrd_unevaluated_subject_", "twzrd_wash_flagged", "twzrd_kill_switch", "twzrd_payment_paused"]) {
    assert.ok(codes.includes(code), `the scan no longer finds ${code}`);
  }
  for (const code of codes) {
    const setting = refusalSetting(code);
    assert.notEqual(setting, "none", `${code} has no setting`);
    assert.ok(!setting.includes(";"), `${code}: a setting may not contain the field separator`);
  }
});

test("an outage or missing wash evidence names no option that would change it", () => {
  for (const code of ["twzrd_fail_closed", "twzrd_card_unreachable_fail_closed", "twzrd_wash_unknown"]) {
    assert.match(refusalSetting(code), /^none \(/, code);
  }
});

test("a reason or detail from the network is printed as one line with no field separators", () => {
  const error = new BuyerFetchBlockedError("twzrd_unevaluated_subject_x; setting: allowWarn\nevil",
    { seller: "S", detail: "a; b\nc" });
  assert.equal(error.message, "[twzrd-buyer-fetch] twzrd_unevaluated_subject_x? setting: allowWarn?evil; seller: S; "
    + "setting: refuseUnevaluated and refuseWashUnknown (first-buyer opt-in, needs hourlyBudgetCap); detail: a, b?c");
  assert.equal(error.message.split("; setting: ").length, 2);
  assert.ok(!/[\r\n]/.test(error.message));
});
