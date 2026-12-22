export type TwzrdDecision = "allow" | "warn" | "block";

/**
 * Extended decision used when the payment network is recognized but not scored
 * (Polygon, Arbitrum, Ethereum, testnets — not Base mainnet `eip155:8453`).
 * Distinct from reputation "allow" — never claim TWZRD intel
 * approved an unscored chain payment.
 */
export type TwzrdGateDecision = TwzrdDecision | "unknown";

export type TwzrdReadinessCard = {
  decision?: TwzrdDecision;
  trust_score?: number;
  can_spend?: boolean;
  /**
   * Normalized 0..1 score. `null` means the subject was NOT evaluated, which is
   * not the same as scoring low. When this is null the server states why in
   * `null_reason`, and `trust_score` carries a floor value that must never be
   * read as a measurement.
   */
  score?: number | null;
  /** Why `score` is null, e.g. "unknown_subject". Absent when the subject was evaluated. */
  null_reason?: string | null;
  /** Server-recommended ceiling for a single spend against this seller, in USDC. */
  recommended_cap_usdc?: number | null;
  /** Live intel preflight per-payment ceiling (preferred over the legacy alias). */
  maximum_recommended_spend_usdc?: number | null;
  /** Seller has real non-wash inbound settlements in the corpus. */
  clean_inbound_history?: boolean;
  proof?: unknown;
  caveats?: string[];
  resource_name?: string;
  seller_wallet?: string;
  /** Live server price for the optional V7 trust receipt (0.05 on current server). */
  full_report_price_usdc?: number;
  /** Optional V7 receipt path, e.g. /v1/intel/trust/{wallet}. Not the first paid hop. */
  paid_trust_endpoint?: string;
  /** First paid hop path the server returns, e.g. /v1/intel/quick/<wallet>. */
  paid_teaser?: string;
  /** First paid hop price (0.001). */
  paid_teaser_usdc?: number;
  /** Top-level first-hop alias when the server stamps paid_quick_endpoint. */
  paid_quick_endpoint?: string;
  /**
   * Server-issued preflight id (top-level `preflight_id` in the preflight response,
   * surfaced onto the card by twzrdPreflight). Echoed as `x-twzrd-preflight-id` on the
   * paid /v1/intel/trust call for verify->act funnel attribution.
   */
  preflight_id?: number;
  /**
   * ISO-8601 evidence as-of (seller last-activity, or live index read time).
   * Null when the subject was never measured. Never wall-clock "now" on
   * unknown_subject / insufficient_signal / evaluation_failed.
   *
   * Back-fill rule: this field CAN equal card-build time. A scored or
   * registry-backed read with no per-seller last-activity anchor executes at
   * request time and reports that instant (server preflight.py, the
   * `data_as_of_unix` fallback). Do not read it as "when the seller was last
   * seen"; that is `observed_at` below. The server's `basis[].observed_at`
   * (not declared here) follows this same build-time-capable rule, not the
   * top-level `observed_at` rule.
   */
  as_of?: string | null;
  /**
   * ISO-8601 seller clock: the seller's last live settle when known, else the
   * uploaded-corpus complete day as `corpus_complete_day` T00:00:00Z, else
   * null. Never card-build time (server seller_clock). Same rule and same
   * producer as `TwzrdMerchantCard.observed_at` in merchant-card.ts, so the
   * two cards agree on what this name promises. The build-time-capable twin on
   * this card is `as_of`.
   */
  observed_at?: string | null;
  /** Corpus-age warning (not wash-overlay refuse). */
  stale?: boolean;
  /** Uploaded Dune complete day (YYYY-MM-DD). */
  corpus_complete_day?: string | null;
  corpus_age_days?: number | null;
  /**
   * Typed evidence entries behind the score (x402 Trust Extension draft-02/03).
   * Declared so consumers stop casting to read `basis[].observed_at`, which
   * follows the `as_of` back-fill rule (it CAN be card-build time on a scored
   * read), not the top-level `observed_at` rule.
   */
  basis?: TwzrdReadinessBasisEntry[] | null;
};

/** One `TwzrdReadinessCard.basis` entry (server preflight.py builds these). */
export type TwzrdReadinessBasisEntry = {
  /** "behavioral" (corpus-derived settlement evidence) or "curated" (operator registry). */
  class?: string;
  kind?: string;
  source?: string;
  weight?: number;
  /**
   * ISO-8601. Seller last activity when known; null with
   * `observed_at_null_reason` on an honest-null card (no evidence measured);
   * otherwise card-build time (the read ran at request time).
   */
  observed_at?: string | null;
  observed_at_null_reason?: string | null;
};

export type TwzrdPreflightInput = {
  resource_name: string;
  seller_wallet?: string;
  resource_url?: string;
  price_usdc?: number;
  buyer_wallet?: string;
  agent_intent?: string;
  /** Chain context for the payment. Pass-through for server-side context ("solana", "base", etc.). */
  chain?: string;
};

/**
 * Router preflight subject minimization mode.
 * "template": origin + the seller-declared route template matching the
 * resource URL (routeTemplates), falling back to the origin alone.
 * "origin": the origin only. "off": the full resource URL.
 */
export type RouterPrivacyMode = "template" | "origin" | "off";

export type TwzrdGateConfig = {
  /** Base URL without trailing slash. Default: TWZRD_INTEL_BASE or https://intel.twzrd.xyz */
  intelBase?: string;
  /**
   * Longest a signed payment authorization may stay settleable, in seconds
   * (default 300). An offer of any scheme on any network that is not Solana
   * whose `maxTimeoutSeconds` exceeds it (or is missing, zero, negative, NaN,
   * infinite or non-integer) refuses with
   * `max_validity_window_refused` before intel and before any signature.
   * An `exact` EIP-3009 Gateway batching offer keeps its own 8-day rule;
   * Solana offers are not checked
   * (an exact label list, or `solana:` plus the mainnet, devnet or testnet
   * network reference, compared exactly; a look-alike is capped). Raisable by callers that knowingly want longer windows.
   */
  maxValidityWindowSeconds?: number;
  /** Block when trust_score is below this. Default: 40 */
  preflightMinScore?: number;
  /** decision values that deny payment. Default: ["block"] */
  blockDecisions?: Iterable<string>;
  /** On preflight HTTP/network failure, approve payment (fail-open). Default: false (fail-closed); opt in with TWZRD_FAIL_OPEN=true. Also the intel-down switch for merchant-card 5xx/429/timeout/bad JSON. HTTP 401/403 is not an outage and failOpen does not open it. */
  failOpen?: boolean;
  /**
   * Deny when the card reports can_spend=false. Default: false (decision-only; opt in with TWZRD_GATE_ON_CAN_SPEND=true).
   * Free-tier preflight returns can_spend=false for most sellers (including
   * well-known ones), so set false to follow the "gate only on decision=block"
   * policy used by an in-process payment proxy.
   */
  gateOnCanSpend?: boolean;
  /**
   * A seller the server has never evaluated (`null_reason` set, or `score: null`)
   * is refused by default (0.13.0, as in 0.9.9–0.9.16). Set false for the
   * 0.11.0–0.12.x behaviour: allowed up to the card's own `recommended_cap_usdc`,
   * and refused with no finite cap or a price above it.
   * Env: TWZRD_REFUSE_UNEVALUATED=0|false opts out.
   */
  refuseUnevaluated?: boolean;
  /**
   * An evaluated seller whose card says `warn` is paid only up to the card's own
   * `recommended_cap_usdc`, which needs both a finite cap and a known price.
   * Default true (0.13.0): a warn card with no finite cap refuses with
   * twzrd_warn_no_cap, and a payment with no known price refuses with
   * twzrd_warn_unknown_price. This is intel's own can_spend rule for warn. Set
   * false (or TWZRD_REFUSE_UNCAPPED_WARN=0|false) for the 0.12.x behaviour, which
   * paid such a warn with no ceiling.
   */
  refuseUncappedWarn?: boolean;
  /**
   * Deadline for each intel call (preflight, merchant card, paid receipts), in
   * ms. Default 2000. A call that misses it is an outage: failOpen decides it
   * (twzrd_fail_closed / twzrd_card_unreachable_fail_closed by default).
   * Env: TWZRD_INTEL_TIMEOUT_MS.
   */
  intelTimeoutMs?: number;
  /**
   * After free preflight, also GET free merchant_card for payTo and refuse
   * when wash_flagged=true. Default: true (trustless step 3 open default).
   * A reachable card without full wash coverage is decided by refuseWashUnknown. An
   * unreachable card (5xx/429/network/bad JSON) on the scored path honours
   * failOpen (default fail-closed). HTTP 401/403 is an auth/lookup failure and
   * always refuses (`twzrd_card_lookup_failed`); failOpen does not apply.
   * HTTP 404 is a service answer (unseen), not an outage.
   * Opt out of wash refuse with refuseWashFlagged:false or TWZRD_REFUSE_WASH_FLAGGED=0.
   */
  refuseWashFlagged?: boolean;
  /**
   * Refuse when the merchant_card is reachable but has not fully answered the wash
   * question: no card, wash confidence other than "full", ring_evaluated false, or
   * wash_stale. Reason twzrd_wash_unknown. Default true from 0.13.0 (CHANGELOG): opt
   * out with refuseWashUnknown:false or TWZRD_REFUSE_WASH_UNKNOWN=0|false. Applies on
   * the reputation-scored path only, and only when refuseWashFlagged is on. An
   * unreachable card is an outage and stays with failOpen. HTTP 401/403 is
   * lookupFailed, not this path. HTTP 404 opted out of this refusal still
   * refuses an over-cap or uncapped amount (`twzrd_card_unseen_*`, 0.32.0).
   */
  refuseWashUnknown?: boolean;
  /**
   * Soft cap instead of hard refuse: when wash_flagged and priceUsdc <= this,
   * allow (reason twzrd_wash_capped_*). Above the cap (or unknown price) refuse.
   * Only applies when refuseWashFlagged is true. Env: TWZRD_WASH_MAX_USDC.
   *
   * `null` means no soft cap: wash_flagged always refuses, and
   * TWZRD_WASH_MAX_USDC is not read (0.21.0; before that an explicit null fell
   * back to the env variable, the same as leaving the option out). Left out,
   * the env variable still applies.
   */
  washMaxUsdc?: number | null;
  /**
   * Per-call USDC ceiling for a payment that observe allows on a network TWZRD
   * does not score (0.26.0). Default 0.10. Above it, or at an unknown price,
   * refuse (twzrd_over_unscored_cap_* / twzrd_unscored_price_unknown). A named
   * asset that is not that network's USDC refuses in every case
   * (twzrd_non_usdc_asset). `null` means no ceiling and TWZRD_UNSCORED_MAX_USDC
   * is not read; left out, the env variable applies, then the default. Strict
   * mode refuses unscored networks before this.
   */
  unscoredMaxUsdc?: number | null;
  /**
   * How to handle payments on networks TWZRD does not reputation-score.
   * Solana mainnet and Base mainnet (`eip155:8453`) are scored and do not use
   * this mode. Other EVM networks do not run the scored preflight.
   * - observe (default): skip scored preflight, emit decision=unknown + telemetry.
   *   Does **not** skip merchant_card wash — wash_flagged still refuses before sign.
   * - strict: block before signing (policy_action=block), no intel calls
   * Env: TWZRD_UNSUPPORTED_NETWORK_MODE=observe|strict
   */
  unsupportedNetworkMode?: "observe" | "strict";
  /** Custom fetch (for tests or non-Node runtimes). Default: global fetch */
  fetch?: typeof fetch;
  /**
   * Called when an evaluated decision="warn" proceeds. `null_reason: unknown_subject`
   * does not reach this callback on a scored network.
   * First paid hop is GET /v1/intel/quick/{seller} at $0.001. Optional V7
   * GET /v1/intel/trust stays autoReceipt / requireReceipt / escalateOnWarn:false.
   * Return value is ignored — this is fire-and-forget for upsell/logging.
   * Example: (ctx) => paidFetch(`https://intel.twzrd.xyz${ctx.upsellUrl}`)
   */
  onWarnUpsell?: (ctx: TwzrdUpsellContext) => void | Promise<void>;
  /**
   * Stamp `X-TWZRD-Client` and `X-Twzrd-Caller: twzrd-x402-gate/<version>` on
   * the free preflight and on paid /trust and /quick fetches. Default false:
   * no identifying headers are sent. Opt in with `true` or
   * `TWZRD_IDENTIFYING_HEADERS=true|1|yes|on`. `routerProfile` pins false so a
   * host env cannot turn the tags back on. This is data minimization, not
   * anonymity: Intel can still record client IP and request metadata.
   * Attribution below is a separate opt-in.
   */
  identifyingHeaders?: boolean;
  /**
   * Router preflight subject minimization. "template" (the routerProfile
   * default) sends origin + the seller-declared route template matching
   * the resource URL, falling back to the origin alone when no template
   * matches. "origin" sends only the origin. "off" sends the full URL.
   * Boolean true reads as "origin"; false reads as "off". The delivery observation
   * posted after a paid call names the same subject. The "template" and "origin" modes also ignore ambient
   * attribution env vars.
   */
  routerPrivacy?: boolean | RouterPrivacyMode;
  /**
   * Seller-declared route templates per origin, consulted by the
   * "template" routerPrivacy mode:
   * { "https://seller.example": ["https://seller.example/read",
   * "https://seller.example/users/:id/read"] }. A template's path
   * segments are literals or single-segment ":param", "{param}" or
   * "[param]" placeholders; no query string, no concrete IDs. Templates are
   * catalog keys the seller published — the gate only matches against them,
   * never invents one. resolveConfig validates every declaration and throws
   * a TypeError, without echoing it, for userinfo, a query or fragment,
   * another origin, whitespace, a backslash, empty or dot segments, an
   * encoded separator, a malformed escape or a catch-all.
   */
  routeTemplates?: Record<string, string[]>;
  /**
   * Optional run attribution (integration + runId). Off unless this pair is
   * set (or both `TWZRD_ATTRIBUTION_INTEGRATION` and `TWZRD_ATTRIBUTION_RUN_ID`).
   * When identifyingHeaders is also on, preflight and paid /trust and /quick
   * fetches stamp:
   *   X-TWZRD-Client: twzrd-x402-gate/<version>
   *   X-Twzrd-Caller: twzrd-x402-gate/<version>
   * When this pair is set, preflight ALSO gets:
   *   X-TWZRD-Integration / X-TWZRD-Run-Id
   * (paid receipt fetches do not — that pair stays preflight-only) and every
   * stamped call narrows X-Twzrd-Caller to:
   *   X-Twzrd-Caller: <integration>@<version>
   * even if identifyingHeaders is false (Client stays omitted). runId is
   * caller-supplied and spoofable — pair with server-side observation.
   */
  attribution?: {
    /** Stable integration label, e.g. "payai-x402-solana-pr38". */
    integration: string;
    /** Unique per-run id (e.g. crypto.randomUUID()). Echo it in your transcript. */
    runId: string;
  };
  /**
   * Optional Track 5 binding-plane sentinel directory. When set (or via
   * TWZRD_STATE_DIR), the gate checks `<stateDir>/.kill` and `<stateDir>/.pause`
   * before evaluating or signing any payment.
   */
  stateDir?: string;
  /** Explicit `.kill` sentinel path override. */
  killFilePath?: string;
  /** Explicit `.pause` sentinel path override. */
  pauseFilePath?: string;
  /**
   * Opt-in, off by default. TTL (ms) of the `<stateDir>/.pause` written when a
   * payment is refused for a fatal reason (`isFatalGateRefusal`), halting the
   * sibling compute proxy (`429 payment_gate_halt`) with the refusal's
   * `decision_id` and `reason`. A transient refusal (intel outage) never
   * writes it. Env: TWZRD_TRIP_PAUSE_ON_BLOCK_MS.
   */
  tripPauseOnBlockMs?: number;
};

export type TwzrdApproveContext = {
  resourceUrl?: string;
  resourceName?: string;
  sellerWallet?: string;
  payTo?: string;
  priceUsdc?: number;
  buyerWallet?: string;
  agentIntent?: string;
  /** Chain context for the payment ("solana", "base", etc.). Pass-through to preflight. */
  chain?: string;
  /**
   * The asset the payment requirement names (mint or token contract). On a
   * scored network, a named asset that is not USDC on that network is refused
   * with `twzrd_non_usdc_asset` before intel is called: the gate prices every
   * cap in USDC and cannot price anything else (0.11.1). Omit when unknown.
   */
  asset?: string;
};

export type TwzrdUpsellContext = {
  sellerWallet: string | undefined;
  trustScore: number | null;
  /**
   * Relative path to the first paid hop, e.g. /v1/intel/quick/<wallet>.
   * Never a route template: one from the server is replaced by a path built
   * from the seller.
   */
  upsellUrl: string;
  /** First-hop price (0.001). Not the optional $0.05 V7 receipt. */
  priceUsdc: number;
};

export type TwzrdApprovalResult = {
  /** Stable support/audit join key, present for decisions and failures. */
  decisionId: string;
  approved: boolean;
  /**
   * Card decision when reputation-scored: allow | warn | block.
   * For unscored networks: "unknown" (never a reputation "allow").
   */
  verdict: TwzrdGateDecision;
  /** card.trust_score or null when unavailable / unscored network. */
  score: number | null;
  card: TwzrdReadinessCard;
  reason: string;
  /** true when fail-open allowed payment after preflight error */
  failOpen?: boolean;
  /** Server-issued preflight id, threaded from the preflight for verify->act funnel attribution. */
  preflightId?: number;
  /** Free merchant_card.wash_flagged when fetched; null if unavailable / fail-open */
  washFlagged?: boolean | null;
  /** true when wash_flagged but payment allowed under washMaxUsdc */
  washCapped?: boolean;
  /**
   * Server-recommended ceiling for a single spend against this seller, in USDC,
   * when the readiness card carried one. Present on an approval so a caller can
   * see the bound it was approved under, not only that it was approved.
   */
  recommendedCapUsdc?: number;
  /**
   * true when the server had not evaluated this seller (`null_reason` set, or
   * `score: null`). An approval with this flag was allowed only because the
   * price was at or under the card's recommended cap.
   */
  unevaluated?: boolean;
  /**
   * true when the free merchant card could not be read and the payment was
   * allowed anyway because failOpen is set: the wash check did not run.
   */
  cardUnreachable?: boolean;
  /** true when the price exceeded recommendedCapUsdc and the payment was refused */
  overRecommendedCap?: boolean;
  /** Raw payment network (CAIP-2 / x402 wire), when known */
  network?: string;
  /** True when the network identifier is recognized by the gate */
  networkSupported?: boolean;
  /** True only when TWZRD ran Solana behavioral reputation for this payment */
  reputationScored?: boolean;
  /**
   * Policy action for the payment (may allow an unscored network).
   * Distinct from reputation verdict — never confuse policy allow with trust allow.
   */
  policyAction?: "allow" | "block";
};

export type X402PaymentRequirements = {
  payTo?: string;
  pay_to?: string;
  maxAmountRequired?: string;
  amount?: string;
  resource?: string;
  description?: string;
  /** x402 wire field for chain context ("solana", "base-sepolia", "base-mainnet", etc.) */
  network?: string;
  /** Optional asset mint / token address from accepts[] */
  asset?: string;
};

export type X402PaymentRequiredBody = {
  accepts?: Array<Record<string, unknown>>;
  x402Version?: number;
};

export type X402McpPaymentRequest = {
  accepts?: Array<Record<string, unknown>>;
  context?: {
    resource?: string;
    toolName?: string;
    counterparty?: string;
    sellerWallet?: string;
    buyerWallet?: string;
  };
};

/**
 * The REAL `@x402/mcp` (v2.x) onPaymentRequested context shape:
 * `{ toolName, arguments, paymentRequired }` with accepts[] nested under
 * `paymentRequired` — NOT at the top level. Verified against
 * @x402/mcp@2.17.0 dist types (PaymentRequestedContext). twzrdOnPaymentRequested
 * accepts either this or the legacy flat X402McpPaymentRequest shape.
 */
export type X402McpPaymentRequestedContext = {
  /** The tool being called */
  toolName?: string;
  /** The arguments passed to the tool */
  arguments?: Record<string, unknown>;
  /** The payment requirements from the server ({ x402Version, accepts, ... }) */
  paymentRequired?: X402PaymentRequiredBody & Record<string, unknown>;
};
