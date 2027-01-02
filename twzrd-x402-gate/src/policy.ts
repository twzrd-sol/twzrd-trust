import { resolveConfig, type ResolvedTwzrdGateConfig } from "./config.js";
import {
  applyWashFlaggedPolicy,
  fetchMerchantCardResult,
  type MerchantCardLookup,
} from "./merchant-card.js";
import { intelPreflightHeaders } from "./intel-headers.js";
import { isUsdcRequirement } from "./payto.js";
import { isWashCoverageAdequate, washEvidenceFromCard } from "./wash-default.js";
import {
  amountBucket,
  classifyNetwork,
  decideUnsupportedNetwork,
  logUnsupportedNetwork,
  solanaCluster,
} from "./network.js";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  isFatalGateRefusal,
  sentinelPathSetting,
  twzrdSentinelRefusal,
  writePauseSentinel,
} from "./binding-plane.js";
import { withDeadline } from "./deadline.js";
import { preferHybridTlsGroups } from "./tls-groups.js";
import { QUICK_PRICE_USDC } from "./quick.js";
import {
  decodePathSegment,
  isRouteTemplateUrl,
  isTemplatePlaceholderSegment,
  pathSegments,
  routeTemplateRefusal,
} from "./route-template.js";
import type {
  RouterPrivacyMode,
  TwzrdApprovalResult,
  TwzrdApproveContext,
  TwzrdDecision,
  TwzrdGateDecision,
  TwzrdPreflightInput,
  TwzrdReadinessCard,
} from "./types.js";

/**
 * True only for a Solana devnet or testnet named by its CAIP-2 genesis id,
 * bare or `solana:`-prefixed, with no devnet/testnet/localnet keyword.
 * Keyword forms are already unscored in classifyNetwork.
 */
function strictRefusesGenesisCluster(network: string | undefined | null): boolean {
  if (network == null) return false;
  const n = String(network).trim().toLowerCase();
  if (!n || n.includes("devnet") || n.includes("testnet") || n.includes("localnet")) return false;
  const cluster = solanaCluster(network);
  return cluster === "devnet" || cluster === "testnet";
}

/**
 * First paid hop on warn. Ignore live paid_trust_endpoint ($0.05 V7).
 * The path handed to onWarnUpsell is never a route template: a server path
 * that is one (`/v1/intel/quick/{pubkey}`) is replaced by one built here.
 */
function warnUpsellHop(
  card: TwzrdReadinessCard,
  seller: string | undefined,
): { upsellUrl: string; priceUsdc: number } {
  const priceUsdc = card.paid_teaser_usdc ?? QUICK_PRICE_USDC;
  const teaser = card.paid_teaser ?? card.paid_quick_endpoint;
  if (typeof teaser === "string" && teaser.includes("/quick") && !isRouteTemplateUrl(teaser)) {
    return { upsellUrl: teaser, priceUsdc };
  }
  return {
    upsellUrl: seller
      ? `/v1/intel/quick/${seller}`
      : "/v1/intel/quick/unknown",
    priceUsdc,
  };
}

export type PolicyEvaluateInput = {
  card: TwzrdReadinessCard;
  preflightMinScore: number;
  blockDecisions: Set<string>;
  /** Deny on can_spend=false. Default FALSE when omitted (decision-only gating). */
  gateOnCanSpend?: boolean;
  /**
   * Refuse every unevaluated seller. Default TRUE when omitted (0.13.0); pass
   * false for the 0.11.0–0.12.x behaviour, which allows an unevaluated seller up
   * to the card's recommended_cap_usdc when `priceUsdc` is known and within it.
   */
  refuseUnevaluated?: boolean;
  /**
   * Refuse an evaluated warn that has no finite recommended_cap_usdc or no known
   * price. Default TRUE when omitted (0.13.0); pass false for the 0.12.x
   * behaviour, which paid such a warn with no ceiling.
   */
  refuseUncappedWarn?: boolean;
  /** Price of this payment in USDC. Required to allow an unevaluated seller or a warn. */
  priceUsdc?: number;
};

/** Pure card evaluation has no request lifecycle, therefore no decision ID. */
export type TwzrdCardEvaluation = Omit<TwzrdApprovalResult, "decisionId">;

/**
 * Pure policy — no network. Mirrors scripts/twzrd_gate_agentcash_fetch.sh semantics.
 */
/**
 * True when the server says it did not evaluate this subject.
 *
 * The preflight answers an unknown seller with `score: null` plus a
 * `null_reason` such as "unknown_subject", while still returning a floor
 * `trust_score` (45 today). That floor clears the default `preflightMinScore`
 * of 40, so reading `trust_score` alone turns "never seen" into "approved".
 * An unevaluated subject is never scored as if it were evaluated: it gets no
 * trust score, and it is only allowed up to the card's own
 * `recommended_cap_usdc` (see evaluateReadinessCard).
 */
export function isUnevaluatedCard(card: TwzrdReadinessCard): boolean {
  if (typeof card.null_reason === "string" && card.null_reason.trim() !== "") return true;
  // `score` present-and-null is an explicit not-evaluated marker. Absent
  // entirely means a server that does not emit the field, which is not a claim.
  return "score" in card && card.score === null;
}

/**
 * The spend ceiling every seat enforces for a card: the LOWER of
 * Intel's `maximum_recommended_spend_usdc` and `recommended_cap_usdc`
 * among the values that carry a finite, non-negative number (zero
 * counts), else undefined. The first F3 fix made the maximum win,
 * which made the seats agree but relaxed payments the recommended
 * cap alone refused whenever the maximum was the larger value; the
 * founder's ruling is that the lower valid ceiling governs, so no
 * card can widen another field's limit. The fetch seats read the
 * same helper, so a hook, the evaluator and a fetch wrapper refuse
 * the same payment.
 */
/**
 * Convert a valid ceiling to micro-units without ever throwing: the
 * decimal text is floored at 6 places, so a fractional ceiling like
 * 0.0200001 becomes 20000 micro (stricter, never wider). The strict
 * parser (toMicroUsd) throws past 6 decimals; in the alternate-offer
 * check that throw escaped and, on the MCP seat under failOpen,
 * approved the whole offer set unchecked (F3 round 3). A ceiling
 * below one micro-unit floors to zero; an exponential-magnitude
 * ceiling is effectively unbounded and converts by arithmetic.
 */
export function capUsdcToMicroUsd(cap: number): bigint {
  // Exact decimal arithmetic on the number's shortest round-trip text
  // (plain or exponent form): micro = digits x 10^(exp - fracLen + 6),
  // floored by BigInt division when the shift is negative. No floating
  // point anywhere: 1e303 converts exactly instead of overflowing to
  // Infinity, and 1e21 lands on exactly 10^27 micro, never a micro
  // above the ceiling (round-4 review).
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(cap));
  if (!m) return 0n;
  const digits = BigInt(m[1] + (m[2] ?? ""));
  const shift = BigInt(m[3] ?? "0") - BigInt((m[2] ?? "").length) + 6n;
  return shift >= 0n ? digits * 10n ** shift : digits / 10n ** -shift;
}

export function effectiveRecommendedCapUsdc(card: TwzrdReadinessCard): number | undefined {
  const valid = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  const max = card.maximum_recommended_spend_usdc;
  const rec = card.recommended_cap_usdc;
  if (valid(max) && valid(rec)) return Math.min(max, rec);
  if (valid(max)) return max;
  if (valid(rec)) return rec;
  return undefined;
}

export function evaluateReadinessCard(input: PolicyEvaluateInput): TwzrdCardEvaluation {
  const { card, preflightMinScore, blockDecisions, gateOnCanSpend, refuseUnevaluated, refuseUncappedWarn } = input;
  const decision = card.decision ?? "warn";
  const score = card.trust_score ?? 0;

  // "block" refuses whatever blockDecisions holds: TWZRD_BLOCK_DECISIONS=warn
  // replaces the set, and before 0.35.0 that paid a seller the service blocked.
  if (decision === "block" || blockDecisions.has(decision)) {
    // decision "block" returns twzrd_decision_block. That string is not "block"
    // and it is not twzrd_fail_closed.
    return { approved: false, verdict: decision as TwzrdDecision, score: card.trust_score ?? null, card, reason: `twzrd_decision_${decision}` };
  }
  // Not evaluated is not a low score. Checked before the numeric threshold,
  // because the floor trust_score would otherwise clear it, and a card that
  // omits trust_score would otherwise read as score 0.
  if (isUnevaluatedCard(card)) {
    return evaluateUnevaluatedCard(card, decision, input.priceUsdc, {
      refuseUnevaluated: refuseUnevaluated !== false,
      gateOnCanSpend: gateOnCanSpend === true,
    });
  }

  // An evaluated card's decision is allow | warn | block (types.ts). Any other
  // string is not a pass. Before 0.35.0 only the words in blockDecisions
  // refused, so a word from a newer server ("deny", "refuse"), a casing change
  // ("BLOCK") or an answer altered on the way was read as "allow" whenever the
  // score cleared the floor. The unevaluated branch above already refuses such
  // a word under its own reason. The raw string is not put in this reason:
  // callers show reasons to agents and write them to logs.
  if (decision !== "allow" && decision !== "warn" && decision !== "block") {
    return { approved: false, verdict: "block", score: card.trust_score ?? null, card, reason: "twzrd_decision_unrecognized" };
  }

  // Decision-only by default: deny on can_spend=false ONLY when the caller
  // explicitly opts in (gateOnCanSpend === true). Matches the documented default
  // (FALSE when omitted) and policy.test.ts. The wrapped integration path
  // (twzrdApprovePayment -> resolveConfig) still passes the resolved config default,
  // so live gating strictness is governed there, not here.
  if (gateOnCanSpend === true && card.can_spend === false) {
    return { approved: false, verdict: decision as TwzrdDecision, score: card.trust_score ?? null, card, reason: "twzrd_can_spend_false" };
  }
  if (score < preflightMinScore) {
    return {
      approved: false,
      verdict: decision as TwzrdDecision,
      score: card.trust_score ?? null,
      card,
      reason: `twzrd_score_${score}_below_${preflightMinScore}`,
    };
  }
  const recommendedCap = effectiveRecommendedCapUsdc(card);
  // The ceiling binds here, in the pure evaluation, not only in the
  // wrapper's post-check (F3 round 3): a price above the effective
  // ceiling refuses with the same reason twzrdApprovePayment used to
  // produce downstream, so a direct consumer of this evaluator gets
  // the same answer as every seat.
  if (
    recommendedCap !== undefined &&
    typeof input.priceUsdc === "number" &&
    Number.isFinite(input.priceUsdc) &&
    input.priceUsdc > recommendedCap
  ) {
    return {
      approved: false,
      verdict: "block",
      score: card.trust_score ?? null,
      card,
      reason: `twzrd_over_recommended_cap_${input.priceUsdc}_gt_${recommendedCap}`,
    };
  }
  // A warn is paid only under the card's own ceiling (0.13.0): intel's can_spend
  // rule for warn, and the bound the unevaluated branch already enforces. A price
  // above a known cap is refused by twzrdApprovePayment (twzrd_over_recommended_cap_*).
  if (decision === "warn" && refuseUncappedWarn !== false) {
    const refuse = (reason: string): TwzrdCardEvaluation => ({
      approved: false,
      verdict: "block",
      score: card.trust_score ?? null,
      card,
      reason,
    });
    if (recommendedCap === undefined) return refuse("twzrd_warn_no_cap");
    if (typeof input.priceUsdc !== "number" || !Number.isFinite(input.priceUsdc)) {
      return refuse("twzrd_warn_unknown_price");
    }
  }
  return {
    approved: true,
    verdict: (decision === "warn" ? "warn" : "allow") as TwzrdDecision,
    score: card.trust_score ?? null,
    card,
    reason: decision === "warn" ? "twzrd_warn_allowed" : "twzrd_allow",
    recommendedCapUsdc: effectiveRecommendedCapUsdc(card),
  };
}

/**
 * A seller the server has not evaluated (0.11.0+).
 *
 * The server still answers with a decision and a ceiling (`recommended_cap_usdc`).
 * For a seller it has never seen, live intel (2026-09-28) grades the floor score
 * to its lowest warn tier, $0.10, and reports min($0.10, requested price). Refusing every such seller stopped agents from paying anyone new,
 * including when the server itself said "warn, within cap". So with
 * refuseUnevaluated:false (the 0.11.0-0.12.x default; 0.13.0 refuses) the
 * gate follows the server: allow at or under the cap, refuse above it. Every
 * case where the bound cannot be checked still refuses:
 *
 *   refuseUnevaluated (default)     -> twzrd_unevaluated_subject_<null_reason>
 *   decision not allow / warn       -> twzrd_unevaluated_subject_<null_reason>
 *   can_spend false + gateOnCanSpend -> twzrd_can_spend_false
 *   no finite recommended_cap_usdc  -> twzrd_unevaluated_no_cap_<null_reason>
 *   price unknown                   -> twzrd_unevaluated_unknown_price_<null_reason>
 *   price above the cap             -> twzrd_unevaluated_over_cap_<price>_gt_<cap>
 *   price at or under the cap       -> approved, twzrd_unevaluated_within_cap_<price>_le_<cap>
 *
 * The approval carries `unevaluated: true`, `verdict: "warn"` and `score: null`:
 * 45 is a floor, not a score. The wash tighten still runs after this, so a
 * wash-flagged unevaluated seller is refused.
 */
function evaluateUnevaluatedCard(
  card: TwzrdReadinessCard,
  decision: string,
  priceUsdc: number | undefined,
  opts: { refuseUnevaluated: boolean; gateOnCanSpend: boolean },
): TwzrdCardEvaluation {
  const nullReason = card.null_reason ?? "score_null";
  const refuse = (reason: string, extra?: Partial<TwzrdCardEvaluation>): TwzrdCardEvaluation => ({
    approved: false,
    verdict: "unknown",
    score: null,
    card,
    reason,
    unevaluated: true,
    ...extra,
  });

  // null_reason unknown_subject returns twzrd_unevaluated_subject_unknown_subject.
  if (opts.refuseUnevaluated) return refuse(`twzrd_unevaluated_subject_${nullReason}`);
  if (decision !== "allow" && decision !== "warn") {
    return refuse(`twzrd_unevaluated_subject_${nullReason}`);
  }
  if (opts.gateOnCanSpend && card.can_spend === false) return refuse("twzrd_can_spend_false");

  const cap = effectiveRecommendedCapUsdc(card) ?? null;
  if (cap === null) return refuse(`twzrd_unevaluated_no_cap_${nullReason}`);

  const price =
    typeof priceUsdc === "number" && Number.isFinite(priceUsdc) ? priceUsdc : null;
  if (price === null) return refuse(`twzrd_unevaluated_unknown_price_${nullReason}`);
  if (price > cap) {
    return refuse(`twzrd_unevaluated_over_cap_${price}_gt_${cap}`, {
      overRecommendedCap: true,
      recommendedCapUsdc: cap,
    });
  }
  return {
    approved: true,
    verdict: "warn",
    score: null,
    card,
    reason: `twzrd_unevaluated_within_cap_${price}_le_${cap}`,
    recommendedCapUsdc: cap,
    unevaluated: true,
  };
}

export function buildPreflightInput(context: TwzrdApproveContext): TwzrdPreflightInput {
  const seller = context.sellerWallet ?? context.payTo;
  return {
    resource_name:
      context.resourceName ?? context.resourceUrl ?? "unknown_x402_resource",
    seller_wallet: seller,
    resource_url: context.resourceUrl,
    price_usdc: context.priceUsdc,
    buyer_wallet: context.buyerWallet,
    agent_intent: context.agentIntent ?? "x402_payment_gate",
    chain: context.chain,
  };
}

/**
 * Match a concrete resource URL against seller-declared route templates.
 * A template matches when the origin is equal, the segment counts are
 * equal, every literal segment is equal, and every placeholder segment
 * (":name", "{name}" or "[name]") faces exactly one non-empty segment. The
 * query and fragment never reach the path.
 *
 * Path boundaries are kept verbatim: "//write" has an empty first segment and
 * "/write/" an empty last one, so neither matches "/write". Nothing is
 * collapsed or normalized on either side, so a route never inherits another
 * route's evidence through an unstated rewrite. A declaration the config would
 * have refused (see routeTemplateRefusal) is skipped here too, so calling this
 * directly never returns one. The winner is deterministic: most literal
 * segments, then most literal characters (a placeholder's name carries no
 * specificity), then lexicographic order. Returns undefined when nothing
 * matches: the caller falls back to the origin alone and never guesses a
 * template.
 */
export function matchRouteTemplate(
  resourceUrl: string,
  templates: readonly string[],
): string | undefined {
  let url: URL;
  try {
    url = new URL(resourceUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  // A hand-built config can hold anything: a non-list is no declaration.
  if (!Array.isArray(templates as unknown)) return undefined;
  // URL parsing percent-encodes "{id}" to "%7Bid%7D" in a path; compare
  // decoded segments on both sides. The declared template string itself
  // is what gets returned and sent, never the re-encoded form.
  const segments = pathSegments(url.pathname).map(decodePathSegment);
  let best: { template: string; literals: number; literalChars: number } | undefined;
  for (const template of templates) {
    if (routeTemplateRefusal(url.origin, template) !== undefined) continue;
    // A segment is a placeholder by how it is WRITTEN: an encoded ":id" or
    // "{id}" is a literal that happens to decode to those characters, so it
    // matches that text and nothing else.
    const tsegs = template
      .slice(url.origin.length + 1)
      .split("/")
      .map((raw) => ({ placeholder: isTemplatePlaceholderSegment(raw), text: decodePathSegment(raw) }));
    if (tsegs.length !== segments.length) continue;
    if (
      !tsegs.every((ts, i) => (ts.placeholder ? segments[i].length > 0 : ts.text === segments[i]))
    ) {
      continue;
    }
    const literalSegs = tsegs.filter((ts) => !ts.placeholder);
    const literals = literalSegs.length;
    const literalChars = literalSegs.reduce((n, ts) => n + ts.text.length, 0);
    if (
      best === undefined ||
      literals > best.literals ||
      (literals === best.literals &&
        (literalChars > best.literalChars ||
          (literalChars === best.literalChars && template < best.template)))
    ) {
      best = { template, literals, literalChars };
    }
  }
  return best?.template;
}

// Only change the outbound copy. Local resource binding uses the original URL.
function routerPreflightBody(
  input: TwzrdPreflightInput,
  mode: RouterPrivacyMode,
  routeTemplates?: Record<string, string[]>,
): TwzrdPreflightInput {
  let origin: string | undefined;
  if (typeof input.resource_url === "string") {
    try {
      const url = new URL(input.resource_url);
      if (url.protocol === "https:" || url.protocol === "http:") origin = url.origin;
    } catch {
      // Malformed and relative identifiers must never fall back to the raw label.
    }
  }
  if (mode === "template" && origin !== undefined && typeof input.resource_url === "string") {
    const template = matchRouteTemplate(input.resource_url, routeTemplates?.[origin] ?? []);
    if (template !== undefined) {
      return { ...input, resource_url: template, resource_name: template };
    }
  }
  return { ...input, resource_url: origin, resource_name: origin ?? "unknown_x402_resource" };
}

/**
 * The subject the router modes send for a concrete resource URL: the matching
 * declared template, else the origin, else nothing (a URL that is not HTTP(S)
 * never falls back to the raw label). "off" returns the URL unchanged. Every
 * channel that carries the resource to Intel (the preflight, the delivery
 * observation) takes its subject from here, so they cannot disagree.
 */
export function routerSubject(
  resourceUrl: string | undefined,
  mode: RouterPrivacyMode,
  routeTemplates?: Record<string, string[]>,
): string | undefined {
  if (mode === "off") return resourceUrl;
  return routerPreflightBody({ resource_url: resourceUrl } as TwzrdPreflightInput, mode, routeTemplates).resource_url;
}

export async function twzrdPreflight(
  input: TwzrdPreflightInput,
  config?: ResolvedTwzrdGateConfig,
): Promise<TwzrdReadinessCard> {
  preferHybridTlsGroups();
  const cfg = config ?? resolveConfig();
  // Identifying client/caller tags are off by default. identifyingHeaders:
  // true (or TWZRD_IDENTIFYING_HEADERS) stamps them; attribution is a
  // separate opt-in. The generic resource/merchant fetch never gets these
  // headers — only TWZRD's own intel.twzrd.xyz endpoints are stamped.
  const headers = intelPreflightHeaders(cfg);
  // Bounded: a hung intel is an outage, decided by failOpen like any other
  // (0.11.2). Before this a stalled preflight held the payment indefinitely.
  const data = await withDeadline(cfg.intelTimeoutMs, "[twzrd] preflight", async (signal) => {
    const resp = await cfg.fetch(`${cfg.intelBase}/v1/intel/preflight`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        cfg.routerPrivacy !== undefined && cfg.routerPrivacy !== "off"
          ? routerPreflightBody(input, cfg.routerPrivacy, cfg.routeTemplates)
          : input,
      ),
      signal,
      // A trust answer comes from the configured service or not at all. Under
      // "manual" a redirect comes back as itself (3xx; status 0 in a browser)
      // and is not ok: an outage, decided by failOpen like any other. Not
      // "error": Cloudflare Workers with a compatibility date before
      // 2026-12-22 reject that mode before they send the request.
      redirect: "manual",
    });
    if (!resp.ok) {
      throw new Error(`[twzrd] preflight HTTP ${resp.status}`);
    }
    return (await resp.json()) as {
      readiness_card?: TwzrdReadinessCard;
    } & TwzrdReadinessCard;
  });
  const card = data.readiness_card ?? data;
  // Surface the server-issued preflight_id (a sibling of readiness_card) onto the card so
  // the verify->act funnel link can be echoed on the paid /v1/intel/trust call.
  if (card.preflight_id == null && typeof data.preflight_id === "number") {
    card.preflight_id = data.preflight_id;
  }
  return card;
}

/**
 * Trustless wash tighten (merchant_card). Wallet-keyed, chain-neutral.
 * Only tightens; never invents wash_flagged.
 *
 * An UNREACHABLE card (5xx/429, non-JSON body, thrown/aborted fetch) is an
 * outage and is decided by `cfg.failOpen`, exactly like a preflight outage:
 * fail-closed by default, allow only when the caller opted into failOpen —
 * subject to only-ever-tightening (see below). This holds on the unscored
 * observe path too (0.25.1).
 * A REACHABLE card carrying no wash_flagged is a genuine unknown and still fails
 * open — that is the no-invent rule and is unchanged. HTTP 404 (and 400) is the
 * service answering, not an outage; see fetchMerchantCardResult. HTTP 401/403
 * is an auth/lookup failure and always refuses.
 *
 * These were previously the same thing. fetchMerchantCard caught its own fetch
 * errors and returned null, so an outage arrived here indistinguishable from
 * "no signal" and always allowed, while the surrounding try/catch that honours
 * failOpen never saw the error. `failOpen: false` therefore documented a
 * guarantee this path could not give (downstream removal notes, 2026-09-07).
 */
async function tightenWithMerchantCardWash(input: {
  seller: string | undefined;
  approved: boolean;
  reason: string;
  verdict: TwzrdGateDecision;
  priceUsdc?: number;
  cfg: ResolvedTwzrdGateConfig;
  /**
   * True on the reputation-scored path, false on the unsupported-network
   * `observe` path. Only the scored path refuses a card that answered without
   * full wash coverage (`refuseWashUnknown`): observe already allows what it
   * cannot score, so thin coverage on an unscored chain is not a refusal.
   *
   * A card OUTAGE is decided by `cfg.failOpen` on both paths (0.25.1). Before,
   * the observe path kept its allow on an outage even under `failOpen: false`,
   * so the default config signed for a seller whose wash check never ran.
   */
  scoredPath: boolean;
  /** Finite recommended_cap_usdc from the preflight card, when known. */
  recommendedCapUsdc?: number;
}): Promise<{
  approved: boolean;
  reason: string;
  verdict: TwzrdGateDecision;
  washFlagged: boolean | null;
  washCapped?: boolean;
  cardUnreachable?: boolean;
}> {
  let washFlagged: boolean | null = null;
  let cardUnreachable = false;
  let coverageAdequate: boolean | null = null;
  let approved = input.approved;
  let reason = input.reason;
  let verdict = input.verdict;
  let lookup: MerchantCardLookup | undefined;

  if (input.cfg.refuseWashFlagged && input.seller) {
    lookup = await fetchMerchantCardResult(input.seller, {
      intelBase: input.cfg.intelBase,
      fetch: input.cfg.fetch,
      timeoutMs: input.cfg.intelTimeoutMs,
    });
    // Only TIGHTENS, like applyWashFlaggedPolicy below: an outage may refuse a
    // payment that was otherwise going through, but must never relabel a
    // payment already refused for a more specific reason (`input.approved`) —
    // the caller needs to see WHY it was blocked, and a denied payment is
    // denied either way.
    if (!lookup.reachable && input.approved) {
      if (lookup.lookupFailed) {
        // HTTP 401/403: auth/lookup failure. Never unseen, and failOpen does
        // not pay through it (failOpen is the intel-down switch).
        console.warn(
          `[twzrd-x402-gate] payment BLOCKED: merchant_card lookup failed — ${lookup.error}.`,
        );
        return {
          approved: false,
          reason: `twzrd_card_lookup_failed (${lookup.error})`,
          verdict: "block",
          washFlagged: null,
        };
      }
      if (!input.cfg.failOpen) {
        // Outage, and the caller did not opt into failOpen. Refuse before the
        // signer, and say which of the two unknowns this was.
        console.warn(
          `[twzrd-x402-gate] payment BLOCKED: merchant_card unreachable (fail-closed) — ${lookup.error}.`,
        );
        return {
          approved: false,
          reason: `twzrd_card_unreachable_fail_closed (${lookup.error})`,
          verdict: "block",
          washFlagged: null,
        };
      }
      // failOpen allowed an outage through: say so, so the result and the logs
      // show the wash check did not run (0.11.2; this used to be silent).
      console.warn(
        `[twzrd-x402-gate] merchant_card unreachable (fail-open) — ${lookup.error}. Wash check skipped.`,
      );
      cardUnreachable = true;
    }
    if (lookup.card && typeof lookup.card.wash_flagged === "boolean") {
      washFlagged = lookup.card.wash_flagged;
    }
    if (lookup.reachable) {
      coverageAdequate = lookup.card
        ? isWashCoverageAdequate(washEvidenceFromCard(lookup.card))
        : false;
    }
  }

  const wash = applyWashFlaggedPolicy({
    approved,
    reason,
    washFlagged,
    priceUsdc: input.priceUsdc,
    refuseWashFlagged: input.cfg.refuseWashFlagged,
    washMaxUsdc: input.cfg.washMaxUsdc,
  });
  approved = wash.approved;
  reason = wash.reason;
  washFlagged = wash.washFlagged;
  if (!approved && wash.washFlagged === true) {
    verdict = "block";
  }
  // Same order as wash-default.ts: measured wash first, then coverage. Scored path
  // only: the observe path already allows what it cannot score.
  if (
    approved &&
    input.cfg.refuseWashUnknown &&
    input.scoredPath &&
    coverageAdequate === false
  ) {
    approved = false;
    reason = "twzrd_wash_unknown";
    verdict = "block";
  }
  // HTTP 404 (unseen): not an outage. Defaults already refused as wash_unknown
  // above. On routerProfile (refuseWashUnknown false) pay only within a known
  // cap; an over-cap or uncapped amount refuses.
  if (
    approved &&
    input.scoredPath &&
    lookup?.reachable === true &&
    lookup.card == null
  ) {
    const cap =
      typeof input.recommendedCapUsdc === "number" && Number.isFinite(input.recommendedCapUsdc)
        ? input.recommendedCapUsdc
        : null;
    const price =
      typeof input.priceUsdc === "number" && Number.isFinite(input.priceUsdc) ? input.priceUsdc : null;
    if (price == null) {
      approved = false;
      reason = "twzrd_card_unseen_unknown_price";
      verdict = "block";
    } else if (cap == null) {
      approved = false;
      reason = "twzrd_card_unseen_no_cap";
      verdict = "block";
    } else if (price > cap) {
      approved = false;
      reason = `twzrd_card_unseen_over_cap_${price}_gt_${cap}`;
      verdict = "block";
    }
  }
  return {
    approved,
    reason,
    verdict,
    washFlagged,
    washCapped: wash.washCapped,
    ...(cardUnreachable ? { cardUnreachable: true } : {}),
  };
}

// The sentinel read lives with the sentinel rules; re-exported here because
// this is where callers have always imported it from.
export { twzrdSentinelRefusal };

export async function twzrdApprovePayment(
  context: TwzrdApproveContext,
  config?: ResolvedTwzrdGateConfig,
): Promise<TwzrdApprovalResult> {
  const cfg = config ?? resolveConfig();
  const decisionId = randomUUID();

  const sentinelRefusal = (): TwzrdApprovalResult | undefined => {
    const reason = twzrdSentinelRefusal(cfg);
    if (reason === undefined) return undefined;
    return {
      decisionId,
      approved: false,
      verdict: "block",
      score: null,
      card: {},
      reason,
      policyAction: "block",
    };
  };
  const haltedOnEntry = sentinelRefusal();
  if (haltedOnEntry) return haltedOnEntry;

  const finalize = (res: TwzrdApprovalResult): TwzrdApprovalResult => {
    // Last look. The entry check above ran before the awaited intel calls; a
    // `.kill` or `.pause` can land while they are in flight. An approval is
    // re-checked against the files at the moment it is returned, fail-open
    // included, and nothing is awaited between this read and the return.
    if (res.approved) return sentinelRefusal() ?? res;
    const pauseDir = sentinelPathSetting(cfg.stateDir, process.env.TWZRD_STATE_DIR);
    const pausePath =
      sentinelPathSetting(cfg.pauseFilePath, process.env.KILLSWITCH_PAUSE_FILE) ??
      (pauseDir ? path.join(pauseDir, ".pause") : undefined);
    // Opt-in (default off), and only for a fatal refusal: an outage, an
    // unevaluated seller, or a malformed input never pauses the planes.
    const ttlMs =
      typeof cfg.tripPauseOnBlockMs === "number" && Number.isFinite(cfg.tripPauseOnBlockMs)
        ? cfg.tripPauseOnBlockMs
        : 0;
    if (!res.approved && ttlMs > 0 && pausePath && isFatalGateRefusal(res.reason)) {
      try {
        writePauseSentinel(pausePath, {
          ttlMs,
          reason: res.reason,
          decisionId: res.decisionId,
        });
      } catch {
        /* best-effort backpressure file write; never mask the refusal */
      }
    }
    return res;
  };

  // Missing payTo is not approved. The reason is
  // twzrd_unidentifiable_payment_recipient, not twzrd_missing_payTo.
  // That is not an unknown_subject card: on Solana mainnet and Base mainnet,
  // null_reason unknown_subject is also not approved (isUnevaluatedCard),
  // even when trust_score is the floor 45.
  // failOpen is only the buyer preflight outage switch. Unset, that outage
  // does not sign. It does not approve a missing payTo.
  // Either field can name the seller on its own. When both are supplied,
  // a named seller must never mask an explicitly blank payment recipient.
  const { sellerWallet, payTo } = context;
  if (
    (sellerWallet == null && payTo == null) ||
    (sellerWallet != null && (typeof sellerWallet !== "string" || !sellerWallet.trim())) ||
    (payTo != null && (typeof payTo !== "string" || !payTo.trim()))
  ) {
    return finalize({
      decisionId,
      approved: false,
      verdict: "block",
      score: null,
      card: {},
      reason: "twzrd_unidentifiable_payment_recipient",
    });
  }

  // A computed price that is negative or not finite has no safe reading: a
  // negative number clears every `price > cap` comparison. Refused before
  // intel (0.11.2). Undefined stays "price unknown", handled per policy below.
  if (
    typeof context.priceUsdc === "number" &&
    (!Number.isFinite(context.priceUsdc) || context.priceUsdc < 0)
  ) {
    return finalize({
      decisionId,
      approved: false,
      verdict: "block",
      score: null,
      card: {},
      reason: "twzrd_invalid_price",
      policyAction: "block",
    });
  }

  // Classify before the scored preflight. Solana mainnet and Base mainnet
  // (eip155:8453) are scored. Other EVM networks are not: they do not run
  // twzrdPreflight. Observe still runs wash. A wash_flagged payTo on an
  // unscored network still refuses before sign.
  const classified = classifyNetwork(context.chain, context.payTo ?? context.sellerWallet);
  // classifyNetwork keeps a bare Solana devnet/testnet CAIP-2 genesis id scored
  // so harnesses and the USDC table still share solanaCluster. Strict mode
  // refuses that id before preflight. Keyword devnet/testnet/localnet is
  // already unscored and does not take this branch. Observe never does.
  const netCls =
    cfg.unsupportedNetworkMode === "strict" && strictRefusesGenesisCluster(context.chain)
      ? { ...classified, reputationScored: false, reason: "network_not_scored" }
      : classified;
  if (!netCls.reputationScored) {
    const undecided = decideUnsupportedNetwork(netCls, cfg.unsupportedNetworkMode);
    const unsupportedLog = (policyAction: "allow" | "block") =>
      logUnsupportedNetwork({
        network: netCls.network,
        payTo: context.payTo ?? context.sellerWallet,
        amountBucket: amountBucket(
          context.priceUsdc != null && Number.isFinite(context.priceUsdc)
            ? String(Math.round(context.priceUsdc * 1_000_000))
            : undefined,
        ),
        policyMode: cfg.unsupportedNetworkMode,
        policyAction,
        adapter: context.agentIntent,
      });
    // A Solana network label does not bind the transaction to a cluster: the
    // client pays on whatever RPC it is configured with, and takes the mint
    // from the requirement. So a devnet/testnet/localnet label is taken at its
    // word only for an asset that exists on that cluster alone, its own USDC
    // mint. Any other named asset is refused here, where observe would allow
    // it with no preflight: a seller that labels a mainnet USDC requirement
    // `solana-devnet` would otherwise be paid on mainnet unscreened. Same rule
    // as the MPP guard (mpp-hook.ts).
    // From 0.26.0 the same holds on every unscored network (F2): observe pays
    // only an asset the USDC table lists for that network, because every
    // ceiling is in USDC. An EVM chain with no USDC table has no such asset.
    const observeBlock = (reason: string) => {
      unsupportedLog("block");
      return finalize({
        decisionId,
        approved: false,
        verdict: "block",
        score: null,
        card: {},
        reason,
        network: undecided.network,
        networkSupported: undecided.networkSupported,
        reputationScored: false,
        policyAction: "block",
      });
    };
    if (
      undecided.policyAction !== "block" &&
      context.asset &&
      !isUsdcRequirement({
        network: context.chain ?? netCls.network,
        asset: context.asset,
        payTo: context.payTo ?? context.sellerWallet,
      })
    ) {
      return observeBlock("twzrd_non_usdc_asset");
    }
    // Observe on an unscored network has no reputation answer, so it pays only
    // up to a per-call ceiling (0.26.0, default 0.10 USDC; null turns it off).
    // A merchant card that answers 404 is a capped allow on this path, not a
    // refusal (the scored path applies its own unseen-cap rule).
    if (undecided.policyAction !== "block" && cfg.unscoredMaxUsdc !== null) {
      if (typeof context.priceUsdc !== "number" || !Number.isFinite(context.priceUsdc)) {
        return observeBlock("twzrd_unscored_price_unknown");
      }
      if (context.priceUsdc > cfg.unscoredMaxUsdc) {
        return observeBlock(`twzrd_over_unscored_cap_${context.priceUsdc}_gt_${cfg.unscoredMaxUsdc}`);
      }
    }
    // Strict: block before intel. Wash opt-out: keep the observe allow.
    // Observe + refuseWashFlagged (default): still GET merchant_card.
    if (undecided.policyAction === "block" || !cfg.refuseWashFlagged) {
      unsupportedLog(undecided.policyAction);
      return finalize({
        decisionId,
        approved: undecided.approved,
        verdict: "unknown",
        score: null,
        card: {},
        reason: undecided.reason,
        network: undecided.network,
        networkSupported: undecided.networkSupported,
        reputationScored: false,
        policyAction: undecided.policyAction,
      });
    }
    const wash = await tightenWithMerchantCardWash({
      seller: context.sellerWallet ?? context.payTo,
      approved: undecided.approved,
      reason: undecided.reason,
      verdict: "unknown",
      priceUsdc: context.priceUsdc,
      cfg,
      // observe on an unscored chain: a wash_flagged=true payTo refuses, and a
      // card OUTAGE refuses unless the caller opted into failOpen (0.25.1).
      // Thin coverage alone does not refuse here. See scoredPath.
      scoredPath: false,
    });
    unsupportedLog(wash.approved ? "allow" : "block");
    return finalize({
      decisionId,
      approved: wash.approved,
      verdict: wash.verdict,
      score: null,
      card: {},
      reason: wash.reason,
      washFlagged: wash.washFlagged,
      washCapped: wash.washCapped,
      ...(wash.cardUnreachable ? { cardUnreachable: true } : {}),
      network: undecided.network,
      networkSupported: undecided.networkSupported,
      reputationScored: false,
      policyAction: wash.approved ? "allow" : "block",
    });
  }

  // A USDC gate that cannot price the asset has nothing to evaluate. Every cap
  // here (recommended_cap_usdc, washMaxUsdc, the unevaluated-seller ceiling) is
  // in USDC, and `amount` is in the named asset's base units: an 8-decimal mint
  // at amount 100000 reads as $0.10 while it moves 0.001 of that token. Refused
  // before intel, and not an outage, so failOpen does not apply. Scored networks
  // only: an unscored network's observe policy never priced anything (0.11.1).
  if (
    context.asset &&
    !isUsdcRequirement({
      network: context.chain ?? netCls.network,
      asset: context.asset,
      payTo: context.payTo ?? context.sellerWallet,
    })
  ) {
    return finalize({
      decisionId,
      approved: false,
      verdict: "block",
      score: null,
      card: {},
      reason: "twzrd_non_usdc_asset",
      network: netCls.network,
      networkSupported: true,
      reputationScored: true,
      policyAction: "block",
    });
  }

  try {
    const card = await twzrdPreflight(buildPreflightInput(context), cfg);
    const result = evaluateReadinessCard({
      card,
      preflightMinScore: cfg.preflightMinScore,
      blockDecisions: cfg.blockDecisions,
      gateOnCanSpend: cfg.gateOnCanSpend,
      refuseUnevaluated: cfg.refuseUnevaluated,
      refuseUncappedWarn: cfg.refuseUncappedWarn,
      priceUsdc: context.priceUsdc,
    });
    // Fire upsell hook on warn (unknown/low-corpus seller) — fire-and-forget
    // Not for an unevaluated seller: there is no paid score for it either, so
    // the upsell hop buys nothing (the same rule as the /quick escalation).
    if (result.verdict === "warn" && result.unevaluated !== true && cfg.onWarnUpsell) {
      const seller = card.seller_wallet ?? context.sellerWallet ?? context.payTo;
      const hop = warnUpsellHop(card, seller);
      // Telemetry never changes the decision or crashes the host: a sync throw
      // must not reach the outage catch below, and a rejection must not go
      // unhandled (0.11.2).
      try {
        Promise.resolve(
          cfg.onWarnUpsell({
            sellerWallet: seller,
            trustScore: card.trust_score ?? null,
            upsellUrl: hop.upsellUrl,
            priceUsdc: hop.priceUsdc,
          }),
        ).catch(() => {});
      } catch {
        /* telemetry */
      }
    }

    // The card can carry a per-seller ceiling. Honour it: an approval that
    // ignores the bound it was given is not the decision the server made.
    // Applied before the wash tighten so a refusal here is reported as a cap
    // breach rather than as a wash outcome.
    if (
      result.approved &&
      typeof result.recommendedCapUsdc === "number" &&
      typeof context.priceUsdc === "number" &&
      Number.isFinite(context.priceUsdc) &&
      context.priceUsdc > result.recommendedCapUsdc
    ) {
      // Reason starts with twzrd_over_recommended_cap_.
      return finalize({
        ...result,
        decisionId,
        approved: false,
        verdict: "block",
        reason: `twzrd_over_recommended_cap_${context.priceUsdc}_gt_${result.recommendedCapUsdc}`,
        overRecommendedCap: true,
        preflightId: card.preflight_id,
        network: netCls.network,
        networkSupported: true,
        reputationScored: true,
        policyAction: "block",
      });
    }

    // Trustless step 3: free merchant_card wash refuse (default on).
    // Measured wash is checked first. When refuseWashUnknown is on, incomplete
    // coverage can still turn an approval into twzrd_wash_unknown. A reported
    // boolean remains visible in washFlagged even then. A missing measurement
    // stays null. An unreachable card follows failOpen (off by default).
    const wash = await tightenWithMerchantCardWash({
      seller: card.seller_wallet ?? context.sellerWallet ?? context.payTo,
      approved: result.approved,
      reason: result.reason,
      verdict: result.verdict,
      priceUsdc: context.priceUsdc,
      cfg,
      recommendedCapUsdc: result.recommendedCapUsdc,
      // Scored path: a card outage is decided by failOpen, and a card without
      // full wash coverage is decided by refuseWashUnknown. HTTP 401/403 always
      // refuses. HTTP 404 is unseen: over-cap and uncapped amounts refuse.
      scoredPath: true,
    });

    return finalize({
      ...result,
      decisionId,
      approved: wash.approved,
      reason: wash.reason,
      verdict: wash.verdict,
      preflightId: card.preflight_id,
      washFlagged: wash.washFlagged,
      washCapped: wash.washCapped,
      ...(wash.cardUnreachable ? { cardUnreachable: true } : {}),
      network: netCls.network,
      networkSupported: true,
      reputationScored: true,
      policyAction: wash.approved ? "allow" : "block",
    });
  } catch (err) {
    // Buyer outage, TWZRD_FAIL_OPEN unset: twzrdApprovePayment returns
    // approved false, reason twzrd_fail_closed, and the wallet does not sign.
    // That reason is not twzrd_preflight_fetch_error.
    // This is not createTwzrdSettleGuard. An omitted settle failOpen returns
    // without abort.
    if (!cfg.failOpen) {
      const msg = String((err as Error)?.message ?? err).slice(0, 120);
      console.warn(`[twzrd-x402-gate] payment BLOCKED: gate unreachable (fail-closed) — ${msg}.`);
      return finalize({
        decisionId,
        approved: false,
        verdict: "block",
        score: null,
        card: {},
        reason: `twzrd_fail_closed (${msg})`,
        failOpen: false,
        network: netCls.network,
        networkSupported: true,
        reputationScored: true,
        policyAction: "block",
      });
    }
    // fail-open: preflight unreachable must not hard-block the agent's payment.
    // It still goes through finalize: fail-open never skips the sentinels.
    return finalize({
      decisionId,
      approved: true,
      verdict: "warn",
      score: null,
      card: {},
      reason: "twzrd_fail_open",
      failOpen: true,
      network: netCls.network,
      networkSupported: true,
      reputationScored: true,
      policyAction: "allow",
    });
  }
}
