/**
 * Refusal text for `createBuyerFetch` (0.30.1). The message names the seller,
 * the exact reason code, and the option that governs it, or "none (...)" when
 * no createBuyerFetch option changes the outcome. `reason`, the decision row
 * and every default are unchanged; this is wording only.
 */

const OFFER = "none (the seller's offer is malformed)";
const OUTAGE = "none (an intel outage always refuses, intelTimeoutMs bounds each call)";
const USDC = "none (USDC on Solana or Base mainnet only)";
const NETWORK = "none (createBuyerFetch pays on Solana and Base mainnet only)";
const INTEL_CAP = "none (intel's per-seller cap)";
const GATEWAY = "none (a Gateway offer needs Circle's wallet contract, version 1 or 2, and at most 8 days)";

const EXACT: Readonly<Record<string, string>> = {
  presigned_payment_not_allowed: "none (send the request without a payment header)",
  use_buyer_fetch_for_payment: "none (pay through the fetch createBuyerFetch returned)",
  decision_log_unavailable: "decisionFile",
  spend_ledger_unavailable: "spendLedgerFile",
  amount_field_conflict: OFFER,
  payto_field_conflict: OFFER,
  amount_malformed: OFFER,
  amount_missing_or_malformed: OFFER,
  amount_out_of_range: OFFER,
  recipient_missing: OFFER,
  svm_splits_refused: "none (split payments are never signed)",
  payto_malformed: OFFER,
  asset_malformed: OFFER,
  batch_settlement_refused: "none (batch-settlement offers are never signed)",
  auth_capture_refused: "none (auth-capture offers are never signed)",
  svm_upto_refused: "none (upto offers on Solana are never signed)",
  gateway_verifying_contract_refused: GATEWAY,
  gateway_version_refused: GATEWAY,
  gateway_timeout_refused: GATEWAY,
  max_validity_window_refused: "maxValidityWindowSeconds",
  unauthorized_recipient: "allowedRecipients",
  unsupported_or_non_usdc_asset: USDC,
  price_cap_exceeded: "maxPricePerCall",
  expected_amount_unavailable: "expectedAmount",
  expected_amount_mismatch: "expectedAmount",
  request_aborted: "none (the caller aborted the request)",
  hourly_budget_exceeded: "hourlyBudgetCap",
  intel_recommended_cap_exceeded: INTEL_CAP,
  intel_decision_block: "none (an intel block is final)",
  intel_warn_not_allowed: "allowWarn",
  invalid_preflight_decision: "none (intel answered no allow, warn or block)",
  payment_without_approval: "none (a payment left without an approval)",
  payment_differs_from_approval: "none (the payment is not the one approved)",
  payment_payload_unreadable: "none (the payment could not be read)",
  core_spend_controls: "the x402 client's own spend controls",
  payment_client_refused: "none (the x402 client refused)",
  request_failed: "none (the request failed before any payment)",
  twzrd_unidentifiable_payment_recipient: OFFER,
  twzrd_invalid_price: OFFER,
  twzrd_non_usdc_asset: USDC,
  network_not_scored: NETWORK,
  network_malformed: OFFER,
  network_missing: OFFER,
  twzrd_unscored_price_unknown: NETWORK,
  twzrd_decision_block: "none (an intel block is final)",
  twzrd_wash_flagged: "none (a wash-flagged seller is always refused)",
  twzrd_wash_unknown: "none (the seller's wash evidence was missing or incomplete, or changed between reads)",
  twzrd_warn_no_cap: "none (an intel warn needs a cap)",
  twzrd_warn_unknown_price: "none (an intel warn needs a known price)",
  twzrd_can_spend_false: "none (fixed in createBuyerFetch)",
  twzrd_fail_closed: OUTAGE,
  twzrd_card_unreachable_fail_closed: OUTAGE,
  twzrd_card_lookup_failed: "none (a merchant-card auth/lookup failure always refuses)",
  twzrd_card_unseen_unknown_price: INTEL_CAP,
  twzrd_card_unseen_no_cap: INTEL_CAP,
  twzrd_kill_switch: "the .kill file (TWZRD_STATE_DIR or KILLSWITCH_KILL_FILE)",
  twzrd_pause_corrupt: "the .pause file (TWZRD_STATE_DIR or KILLSWITCH_PAUSE_FILE)",
  twzrd_payment_paused: "the .pause file (TWZRD_STATE_DIR or KILLSWITCH_PAUSE_FILE)",
};

const PREFIX: ReadonlyArray<readonly [string, string]> = [
  ["twzrd_unevaluated_subject_", "refuseUnevaluated and refuseWashUnknown (first-buyer opt-in, needs hourlyBudgetCap)"],
  ["twzrd_unevaluated_", "none (intel's cap for a never-evaluated seller)"],
  ["twzrd_over_recommended_cap_", INTEL_CAP],
  ["twzrd_card_unseen_over_cap_", INTEL_CAP],
  ["twzrd_card_lookup_failed", "none (a merchant-card auth/lookup failure always refuses)"],
  ["twzrd_score_", "none (createBuyerFetch needs an intel score of 40)"],
  ["twzrd_decision_", "none (intel's decision is final)"],
  ["twzrd_wash_flagged_", "none (a wash-flagged seller is always refused)"],
  ["twzrd_over_unscored_cap_", NETWORK],
];

/**
 * The createBuyerFetch option that governs `reason`, or "none (...)". No
 * setting contains ";", the message's field separator.
 */
export function refusalSetting(reason: string): string {
  if (Object.prototype.hasOwnProperty.call(EXACT, reason)) return EXACT[reason];
  for (const [prefix, setting] of PREFIX) if (reason.startsWith(prefix)) return setting;
  return "none";
}

/**
 * One line of printable ASCII, at most `max` characters, or undefined when
 * nothing is left. Seller and intel text reach this from the network, so a
 * control character, a newline or a field separator can never shape the line.
 */
export function printable(value: unknown, max: number, separator = "?"): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[^\x20-\x7e]/g, "?").replace(/;/g, separator).trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** A seller address as it may appear in a message: no spaces, no separators. */
export function sellerLabel(value: unknown): string | undefined {
  return printable(typeof value === "string" ? value.replace(/\s/g, "?") : value, 100);
}

/** The text after a reason's code, without one pair of outer parentheses, or undefined. */
export function reasonDetail(full: string, code: string): string | undefined {
  const rest = full.slice(code.length).trim();
  if (!rest) return undefined;
  return rest.startsWith("(") && rest.endsWith(")") ? rest.slice(1, -1).trim() || undefined : rest;
}

/** Intel's own reason codes from a readiness card, when it sent any. */
export function intelCodes(card: unknown): string | undefined {
  const codes = card && typeof card === "object" ? (card as { reason_codes?: unknown }).reason_codes : undefined;
  if (!Array.isArray(codes)) return undefined;
  const kept = codes
    .filter((code): code is string => typeof code === "string")
    .map((code) => code.replace(/[^A-Za-z0-9_.:-]/g, "?").slice(0, 48))
    .filter(Boolean)
    .slice(0, 6);
  return kept.length ? kept.join(",") : undefined;
}

export type RefusalText = { seller?: string; detail?: string; intel?: string };

export function refusalMessage(reason: string, setting: string, text: RefusalText): string {
  const parts = [
    `[twzrd-buyer-fetch] ${printable(reason, 200) ?? "refused"}`,
    `seller: ${text.seller ?? "unknown"}`,
    `setting: ${setting}`,
  ];
  if (text.intel) parts.push(`intel: ${text.intel}`);
  if (text.detail) parts.push(`detail: ${text.detail}`);
  return parts.join("; ");
}
