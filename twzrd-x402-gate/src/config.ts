import type { RouterPrivacyMode, TwzrdGateConfig, TwzrdUpsellContext } from "./types.js";
import { resolveMaxValidityWindowSeconds } from "./payto.js";
import { isCanonicalHttpOrigin, routeTemplateRefusal } from "./route-template.js";

export type ResolvedTwzrdGateConfig = {
  intelBase: string;
  preflightMinScore: number;
  blockDecisions: Set<string>;
  failOpen: boolean;
  gateOnCanSpend: boolean;
  /**
   * Longest a signed payment authorization may stay settleable, in seconds
   * (default 300). Resolved and validated here so every seat that resolves a
   * config (MCP hook included) reads the same value.
   */
  maxValidityWindowSeconds: number;
  /** Default true (0.13.0): refuse every seller the server never evaluated. */
  refuseUnevaluated: boolean;
  /** Default true (0.13.0): an evaluated warn needs a finite recommended cap and a known price. */
  refuseUncappedWarn: boolean;
  /** Deadline for each intel call (preflight, merchant card, paid receipts), ms. Default 2000. */
  intelTimeoutMs: number;
  /** Default true: refuse when free merchant_card.wash_flagged */
  refuseWashFlagged: boolean;
  /** Default true (0.13.0): refuse a reachable card whose wash coverage is missing, partial or stale. */
  refuseWashUnknown: boolean;
  /** Soft cap USDC when wash_flagged; null = hard refuse */
  washMaxUsdc: number | null;
  /** Default 0.10 (0.26.0): per-call ceiling for an observe allow on an unscored network; null = none. */
  unscoredMaxUsdc: number | null;
  /**
   * Policy for networks that are not scored. Solana mainnet and Base mainnet
   * (`eip155:8453`) are scored. Other EVM networks are not. Default observe.
   * @see UnsupportedNetworkMode in network.ts
   */
  unsupportedNetworkMode: "observe" | "strict";
  fetch: typeof fetch;
  onWarnUpsell?: (ctx: TwzrdUpsellContext) => void | Promise<void>;
  /**
   * Stamp X-TWZRD-Client / X-Twzrd-Caller on preflight and paid receipt fetches.
   * Default false. Opt in with identifyingHeaders: true or TWZRD_IDENTIFYING_HEADERS.
   * routerProfile pins false so a host env cannot turn the tags back on.
   */
  identifyingHeaders: boolean;
  routerPrivacy?: RouterPrivacyMode;
  routeTemplates?: Record<string, string[]>;
  /** Opt-in preflight run attribution (see TwzrdGateConfig.attribution). */
  attribution?: { integration: string; runId: string };
  stateDir?: string;
  killFilePath?: string;
  pauseFilePath?: string;
  tripPauseOnBlockMs?: number;
};

function resolveRouterPrivacyMode(
  raw: boolean | RouterPrivacyMode | undefined,
): RouterPrivacyMode | undefined {
  if (raw === undefined) return undefined;
  if (raw === true) return "origin";
  if (raw === false) return "off";
  if (raw === "template" || raw === "origin" || raw === "off") return raw;
  throw new TypeError(
    `[twzrd-x402-gate] routerPrivacy must be "template", "origin", "off", or a boolean; got ${JSON.stringify(raw)}`,
  );
}

/**
 * Validate and copy `routeTemplates`. A declaration is sent to Intel as the
 * preflight subject, so a bad one throws here, at construction, instead of
 * being filtered, matched or forwarded. The key must be a canonical HTTP(S)
 * origin and every template must sit on it (see routeTemplateRefusal). The
 * errors name the origin and the position, never the declaration: it may hold
 * credentials. The copy means a later edit to the caller's object cannot put
 * an unchecked declaration into a running gate.
 */
function resolveRouteTemplates(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(
      "[twzrd-x402-gate] routeTemplates must be an object mapping an origin to an array of route templates",
    );
  }
  const out: Record<string, string[]> = {};
  let position = 0;
  for (const [origin, templates] of Object.entries(raw as Record<string, unknown>)) {
    position += 1;
    if (!isCanonicalHttpOrigin(origin)) {
      throw new TypeError(
        `[twzrd-x402-gate] routeTemplates key #${position} is not a canonical HTTP(S) origin (scheme://host[:port], lowercase, no path, query, fragment or user information)`,
      );
    }
    if (!Array.isArray(templates)) {
      throw new TypeError(
        `[twzrd-x402-gate] routeTemplates[${JSON.stringify(origin)}] must be an array of route template strings`,
      );
    }
    const clean: string[] = [];
    templates.forEach((template, index) => {
      const refusal = routeTemplateRefusal(origin, template);
      if (refusal !== undefined) {
        throw new TypeError(
          `[twzrd-x402-gate] routeTemplates[${JSON.stringify(origin)}] declaration #${index + 1} ${refusal}`,
        );
      }
      if (!clean.includes(template as string)) clean.push(template as string);
    });
    if (clean.length > 0) out[origin] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate the router-privacy options on their own. Factories that resolve the
 * whole config per payment call this at construction, so an invalid mode or
 * route template declaration fails when the hook is built, not on the first
 * payment.
 */
export function assertRouterPrivacyOptions(
  options?: Pick<TwzrdGateConfig, "routerPrivacy" | "routeTemplates">,
): void {
  resolveRouterPrivacyMode(options?.routerPrivacy);
  resolveRouteTemplates(options?.routeTemplates);
}

function parseBlockDecisions(raw: string | undefined): Set<string> {
  const source = raw?.trim() || "block";
  return new Set(
    source
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Opt-in strict knobs (gateOnCanSpend) read any common
 * truthy spelling as on: true, 1, "true", "1", "yes", "on" in any case.
 * A typo must not silently leave strict mode off (0.11.2).
 */
const TRUTHY = new Set(["true", "1", "yes", "on"]);
const FALSY = new Set(["", "false", "0", "no", "off"]);
const warnedFlags = new Set<string>();
/**
 * One reading of a boolean flag for every seat (0.11.3): true, 1, or the strings
 * true/1/yes/on in any case are on. Everything else is off, and an unrecognised
 * non-empty string (a typo) is off with a one-time warning, never silently on.
 */
export function isTrueFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (TRUTHY.has(t)) return true;
    if (!FALSY.has(t) && !warnedFlags.has(t)) {
      warnedFlags.add(t);
      console.warn(`[twzrd-x402-gate] unrecognised flag value ${JSON.stringify(v)} treated as off; use true/false`);
    }
  }
  return false;
}
function strictFlag(override: unknown, env: string | undefined): boolean {
  return isTrueFlag(override !== undefined && override !== null ? override : env);
}
const OFF = new Set(["false", "0", "no", "off"]);
/**
 * A refusal that is on by default (0.13.0). Only an explicit off turns it off:
 * false, 0, or the strings false/0/no/off in any case, as an option or, when the
 * option is unset, in the env. Unset, empty, or a typo leaves it on, with a
 * one-time warning for the typo: a typo must not silently open a refusal.
 */
function defaultOnFlag(override: unknown, env: string | undefined): boolean {
  const v = override !== undefined && override !== null ? override : env;
  if (v === false || v === 0) return false;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (OFF.has(t)) return false;
    if (t !== "" && !TRUTHY.has(t) && !warnedFlags.has(t)) {
      warnedFlags.add(t);
      console.warn(`[twzrd-x402-gate] unrecognised flag value ${JSON.stringify(v)} treated as on; use true/false`);
    }
  }
  return true;
}

const DEFAULT_INTEL_TIMEOUT_MS = 2000;
/** Per-call USDC ceiling for an observe allow on a network TWZRD does not score (0.26.0). */
export const DEFAULT_UNSCORED_MAX_USDC = 0.1;
function intelTimeout(override: unknown, env: string | undefined): number {
  const raw = override ?? env;
  const n = typeof raw === "number" ? raw : raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 2_147_483_647) : DEFAULT_INTEL_TIMEOUT_MS;
}

/**
 * The trust service's base URL: https, or plain http to a loopback address (a
 * local test server). Over plain http to another machine, anyone on the path
 * can turn a block into an allow. A bad value throws, so nothing is approved.
 * The value is not repeated in the error: a base URL can carry a token.
 */
export function checkedIntelBase(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("[twzrd] intelBase is not a URL");
  }
  const host = u.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error("[twzrd] intelBase must be an https URL (plain http is accepted for a loopback address only)");
  }
  return raw.replace(/\/+$/, "");
}

export function resolveConfig(overrides?: TwzrdGateConfig): ResolvedTwzrdGateConfig {
  const intelBase = checkedIntelBase(
    overrides?.intelBase ??
    process.env.TWZRD_INTEL_BASE ??
    "https://intel.twzrd.xyz",
  );

  const rawMin =
    overrides?.preflightMinScore ??
    Number(process.env.TWZRD_PREFLIGHT_MIN_SCORE ?? "40");
  const preflightMinScore = (Number.isFinite(rawMin) && rawMin >= 0) ? rawMin : 40;

  const blockDecisions =
    overrides?.blockDecisions != null
      ? new Set([...overrides.blockDecisions].map((s) => s.trim()).filter(Boolean))
      : parseBlockDecisions(process.env.TWZRD_BLOCK_DECISIONS);

  // Default false (fail-closed): block and log loudly on preflight outage,
  // and on merchant_card outage on the reputation-scored path.
  // Opt in to legacy fail-open with TWZRD_FAIL_OPEN=true or TWZRD_FAIL_OPEN=1.
  const failOpen =
    overrides?.failOpen != null
      ? isTrueFlag(overrides.failOpen)
      : process.env.TWZRD_FAIL_OPEN === "true" || process.env.TWZRD_FAIL_OPEN === "1";

  // Default false: can_spend false alone does not block. null_reason
  // unknown_subject is handled earlier (refuseUnevaluated) and is not this
  // knob. Opt in to strict can_spend gating with TWZRD_GATE_ON_CAN_SPEND (true/1/yes/on, any case).
  const gateOnCanSpend = strictFlag(overrides?.gateOnCanSpend, process.env.TWZRD_GATE_ON_CAN_SPEND);

  // Default true (0.13.0): a seller the server never evaluated is refused. 0.11.0
  // to 0.12.x allowed it up to the card's recommended_cap_usdc instead. Opt out
  // with refuseUnevaluated:false or TWZRD_REFUSE_UNEVALUATED=0|false.
  const refuseUnevaluated = defaultOnFlag(overrides?.refuseUnevaluated, process.env.TWZRD_REFUSE_UNEVALUATED);

  // Default true (0.13.0): an evaluated warn is paid only under the card's own
  // finite recommended_cap_usdc, at a known price (intel's can_spend rule for
  // warn). Opt out: refuseUncappedWarn:false or TWZRD_REFUSE_UNCAPPED_WARN=0|false.
  const refuseUncappedWarn = defaultOnFlag(overrides?.refuseUncappedWarn, process.env.TWZRD_REFUSE_UNCAPPED_WARN);

  // Default true: free merchant_card.wash_flagged → refuse pay (trustless step 3).
  // Opt out: refuseWashFlagged:false or TWZRD_REFUSE_WASH_FLAGGED=0|false.
  const refuseWashEnv = process.env.TWZRD_REFUSE_WASH_FLAGGED;
  const refuseWashFlagged =
    overrides?.refuseWashFlagged ??
    !(refuseWashEnv === "0" || refuseWashEnv === "false");

  // Default true (0.13.0): a reachable merchant_card that has not fully answered
  // the wash question (no card, partial/unknown confidence, ring not evaluated,
  // stale) refuses with twzrd_wash_unknown, the rule wash-default.ts already
  // applies. 0.12.x kept it off until intel reported full coverage for scored
  // sellers without a wash finding; the 2026-10-25 re-measurement did (CHANGELOG).
  // Opt out: refuseWashUnknown:false or TWZRD_REFUSE_WASH_UNKNOWN=0|false.
  const refuseWashUnknown = defaultOnFlag(overrides?.refuseWashUnknown, process.env.TWZRD_REFUSE_WASH_UNKNOWN);

  // An explicit null is a decision, not a missing value: no soft cap, and the
  // env variable is not read. Only an omitted (undefined) option falls back to
  // TWZRD_WASH_MAX_USDC. Before 0.21.0 null fell through to the env too, so a
  // value set on the host could pay a wash-flagged seller under a config that
  // said wash refuses.
  let washMaxUsdc: number | null = null;
  if (overrides?.washMaxUsdc === null) {
    washMaxUsdc = null;
  } else if (overrides?.washMaxUsdc != null && Number.isFinite(overrides.washMaxUsdc)) {
    washMaxUsdc = overrides.washMaxUsdc;
  } else if (process.env.TWZRD_WASH_MAX_USDC != null && process.env.TWZRD_WASH_MAX_USDC !== "") {
    const n = Number(process.env.TWZRD_WASH_MAX_USDC);
    if (Number.isFinite(n) && n >= 0) washMaxUsdc = n;
  }

  // Default 0.10 (0.26.0): observe on an unscored network pays at most this per
  // call, in USDC. Before 0.26.0 it had no ceiling (an Arc offer for 1e16 base
  // units signed). An explicit null is a decision (no ceiling, env not read); a
  // negative or non-finite value is ignored and the default applies.
  let unscoredMaxUsdc: number | null = DEFAULT_UNSCORED_MAX_USDC;
  if (overrides?.unscoredMaxUsdc === null) {
    unscoredMaxUsdc = null;
  } else if (
    typeof overrides?.unscoredMaxUsdc === "number" &&
    Number.isFinite(overrides.unscoredMaxUsdc) &&
    overrides.unscoredMaxUsdc >= 0
  ) {
    unscoredMaxUsdc = overrides.unscoredMaxUsdc;
  } else if (overrides?.unscoredMaxUsdc === undefined) {
    const raw = process.env.TWZRD_UNSCORED_MAX_USDC;
    if (raw != null && raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) unscoredMaxUsdc = n;
    }
  }

  // Default observe for unscored networks. Solana mainnet and Base mainnet
  // are scored, so they run the preflight. Other EVM networks skip that
  // preflight and are marked decision=unknown (policy allow ≠ reputation
  // allow). Wash still runs — wash_flagged refuses before sign. Strict blocks
  // unscored networks outright.
  const envMode = (process.env.TWZRD_UNSUPPORTED_NETWORK_MODE ?? "").trim().toLowerCase();
  const unsupportedNetworkMode: "observe" | "strict" =
    overrides?.unsupportedNetworkMode ??
    (envMode === "strict" ? "strict" : "observe");

  const fetchFn = overrides?.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("[twzrd-x402-gate] fetch is not available; pass config.fetch");
  }

  // Identifying client/caller tags. Default off (data minimization, not
  // anonymity). Opt in: identifyingHeaders: true or TWZRD_IDENTIFYING_HEADERS
  // true/1/yes/on. routerProfile pins false so the host env cannot turn them on.
  const identifyingHeaders = strictFlag(
    overrides?.identifyingHeaders,
    process.env.TWZRD_IDENTIFYING_HEADERS,
  );

  // Run attribution (integration + runId). Opt-in; when set, also narrows
  // X-Twzrd-Caller. X-TWZRD-Client is stamped only when identifyingHeaders is on.
  let attribution: { integration: string; runId: string } | undefined;
  const routerPrivacyMode = resolveRouterPrivacyMode(overrides?.routerPrivacy);
  const routeTemplates = resolveRouteTemplates(overrides?.routeTemplates);
  const privacyMode = routerPrivacyMode === "template" || routerPrivacyMode === "origin";
  const attrIntegration =
    overrides?.attribution?.integration ?? (privacyMode ? undefined : process.env.TWZRD_ATTRIBUTION_INTEGRATION);
  const attrRunId =
    overrides?.attribution?.runId ?? (privacyMode ? undefined : process.env.TWZRD_ATTRIBUTION_RUN_ID);
  if (attrIntegration && attrRunId) {
    attribution = { integration: attrIntegration, runId: attrRunId };
  }

  const rawStateDir = overrides?.stateDir ?? process.env.TWZRD_STATE_DIR;
  const stateDir = typeof rawStateDir === "string" && rawStateDir.trim() !== "" ? rawStateDir.trim() : undefined;
  const killFilePath =
    typeof overrides?.killFilePath === "string" && overrides.killFilePath.trim() !== ""
      ? overrides.killFilePath.trim()
      : undefined;
  const pauseFilePath =
    typeof overrides?.pauseFilePath === "string" && overrides.pauseFilePath.trim() !== ""
      ? overrides.pauseFilePath.trim()
      : undefined;
  const rawTripPause = overrides?.tripPauseOnBlockMs ?? process.env.TWZRD_TRIP_PAUSE_ON_BLOCK_MS;
  const tripPauseNum = typeof rawTripPause === "number" ? rawTripPause : rawTripPause == null || rawTripPause === "" ? NaN : Number(rawTripPause);
  const tripPauseOnBlockMs = Number.isFinite(tripPauseNum) && tripPauseNum > 0 ? Math.floor(tripPauseNum) : undefined;

  return {
    intelBase,
    preflightMinScore,
    blockDecisions,
    failOpen,
    gateOnCanSpend,
    maxValidityWindowSeconds: resolveMaxValidityWindowSeconds(overrides?.maxValidityWindowSeconds),
    refuseUnevaluated,
    refuseUncappedWarn,
    intelTimeoutMs: intelTimeout(overrides?.intelTimeoutMs, process.env.TWZRD_INTEL_TIMEOUT_MS),
    refuseWashFlagged,
    refuseWashUnknown,
    washMaxUsdc,
    unscoredMaxUsdc,
    unsupportedNetworkMode,
    fetch: fetchFn,
    onWarnUpsell: overrides?.onWarnUpsell,
    identifyingHeaders,
    ...(routerPrivacyMode !== undefined ? { routerPrivacy: routerPrivacyMode } : {}),
    ...(routeTemplates !== undefined ? { routeTemplates } : {}),
    attribution,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(killFilePath !== undefined ? { killFilePath } : {}),
    ...(pauseFilePath !== undefined ? { pauseFilePath } : {}),
    ...(tripPauseOnBlockMs !== undefined ? { tripPauseOnBlockMs } : {}),
  };
}
