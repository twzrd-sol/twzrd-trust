import { isTrueFlag } from "./config.js";
/**
 * Product default paying path (2026-08-22).
 *
 * One job before sign:
 *   GET merchant_card/{payTo} → abort on measured wash, and on
 *   null/partial/stale/missing coverage (unknown ≠ clean).
 *   abort on timeout / 5xx / 429 / throw (intel outage). Opt in to
 *   proceed-on-outage with failOpen / TWZRD_FAIL_OPEN.
 *   abort, without asking intel, on an entry that names no payTo.
 *
 * No Path A, no requireReceipt, no escalateOnWarn, no payment-control tokens,
 * no readiness preflight. Framework authors can read this file in ~60s.
 *
 * The operator halt is not part of that list: `.kill` and an in-force `.pause`
 * are read on entry and again at every go-ahead below, including the two
 * that skip the card (refuseWashFlagged off, fail-open outage).
 *
 * Full 0.8.x engine: createTwzrdBeforePaymentHook({ engine: "full" }) or
 * createTwzrdFullBeforePaymentHook().
 *
 * Self-contained (no import from x402-client-hook) to avoid cycles.
 */

import {
  applyWashFlaggedPolicy,
  fetchMerchantCardResult,
  type MerchantCardLookup,
  type TwzrdMerchantCard,
} from "./merchant-card.js";
import { twzrdSentinelRefusal } from "./binding-plane.js";
import {
  maxValidityWindowRefusal,
  priceUsdcFromAmountMicro,
  resolveMaxValidityWindowSeconds,
  resolveRequirementFields,
} from "./payto.js";
import { CLIENT_VERSION } from "./version.js";
import { checkedIntelBase } from "./intel-base.js";

const PARTIAL_WASH_CONFIDENCE = new Set([
  "base_2cycle",
  "partial_inbound_only",
  "partial",
  "unknown",
  "unmeasured",
  "none",
]);

export type WashEvidence = {
  washFlagged: boolean | null;
  washConfidence: string | null;
  ringEvaluated: boolean | null;
  stale: boolean;
};

export function washEvidenceFromCard(card: TwzrdMerchantCard): WashEvidence {
  const rec = card as TwzrdMerchantCard & Record<string, unknown>;
  const washFlagged =
    typeof rec.wash_flagged === "boolean" ? rec.wash_flagged : null;
  const rawConfidence =
    typeof rec.wash_confidence === "string" && rec.wash_confidence.trim()
      ? rec.wash_confidence
      : typeof rec.confidence === "string" && String(rec.confidence).trim()
        ? String(rec.confidence)
        : null;
  const washConfidence = rawConfidence ? rawConfidence.trim() : null;
  const nested = rec.circular_flow_signals as { ring_evaluated?: boolean } | undefined;
  const ringEvaluated =
    typeof rec.ring_evaluated === "boolean"
      ? rec.ring_evaluated
      : typeof nested?.ring_evaluated === "boolean"
        ? nested.ring_evaluated
        : null;
  // Corpus-age `stale` on merchant_card is a warning, not wash-overlay refuse.
  const stale = rec.wash_stale === true;
  return { washFlagged, washConfidence, ringEvaluated, stale };
}

export function isWashCoverageAdequate(ev: {
  washFlagged?: boolean | null;
  washConfidence?: string | null;
  ringEvaluated?: boolean | null;
  stale?: boolean | null;
}): boolean {
  // No wash_flagged boolean is no wash answer, whatever the confidence says
  // (0.13.0). washEvidenceFromCard reports a missing or non-boolean field as null.
  if (typeof ev.washFlagged !== "boolean") return false;
  if (ev.stale === true) return false;
  if (ev.ringEvaluated === false) return false;
  const c = (ev.washConfidence ?? "").trim().toLowerCase();
  if (c) {
    if (PARTIAL_WASH_CONFIDENCE.has(c)) return false;
    if (c === "full") return true;
    return false;
  }
  return false;
}

/** Minimal requirements shape (same fields as x402-client-hook). */
export type WashSelectedRequirements = {
  payTo?: string;
  pay_to?: string;
  network?: string;
  amount?: string;
  maxAmountRequired?: string;
  asset?: string;
  resource?: string;
  scheme?: string;
  /**
   * Carried whenever present, so the re-read still sees `extra.splits` and
   * still reads a Gateway batching offer as one (0.30.0).
   */
  extra?: unknown;
  /**
   * Carried whenever present (0.30.0). The client signs `validBefore` from it;
   * dropping it let a refused Gateway window read clean on the copy.
   */
  maxTimeoutSeconds?: unknown;
};

export type WashDeclaredResource = string | { url?: string };

export type WashBeforePaymentContext = {
  requestUrl?: string;
  responseUrl?: string;
  declaredResource?: WashDeclaredResource;
  protocolVersion?: 1 | 2;
  signal?: AbortSignal;
};

export type WashBeforePaymentResult = void | { abort: true; reason: string };

export type WashDefaultOptions = {
  /** Default https://intel.twzrd.xyz */
  intelBase?: string;
  /** Injectable fetch (tests). Default globalThis.fetch */
  fetch?: typeof fetch;
  /** Opt-in run attribution. Identifying client/caller tags follow identifyingHeaders. */
  attribution?: { integration: string; runId: string };
  /** Stamp X-TWZRD-Client / X-Twzrd-Caller on intel hops that use resolveConfig. Default false. */
  identifyingHeaders?: boolean;
  /** merchant_card timeout ms. Default 2000 (the gate's intel deadline). On timeout → abort unless failOpen. */
  timeoutMs?: number;
  /**
   * When true, intel outage (5xx/429/throw/timeout/bad JSON) proceeds.
   * Default false (fail-closed). TWZRD_FAIL_OPEN=true/1 also opts in.
   */
  failOpen?: boolean;
  /**
   * Abort on measured wash and on unknown/partial/stale coverage.
   * Default true. Set false only to disable the product brake.
   */
  refuseWashFlagged?: boolean;
  /**
   * Soft cap: if wash_flagged and priceUsdc <= washMaxUsdc, allow.
   * Left out, TWZRD_WASH_MAX_USDC applies; with neither, wash_flagged is a
   * hard refuse. An explicit null is always a hard refuse and the env variable
   * is not read (0.21.0).
   */
  washMaxUsdc?: number | null;
  /**
   * Longest `maxTimeoutSeconds` a non-Solana offer of any scheme may ask for
   * (default 300). Above it, or missing, zero, negative or not an integer, the
   * offer refuses with `max_validity_window_refused` before intel (0.30.0).
   * An `exact` EIP-3009 Gateway batching offer keeps its 8-day rule. Anything
   * but a positive integer throws a TypeError.
   */
  maxValidityWindowSeconds?: number;
  /** Optional telemetry; never throws into the payment path. */
  onDecision?: (detail: {
    approved: boolean;
    reason: string;
    payTo?: string;
    washFlagged: boolean | null;
    failOpen?: boolean;
  }) => void;
  /**
   * Where the `.kill` / `.pause` sentinels live. Defaults: TWZRD_STATE_DIR
   * (else `./data`), KILLSWITCH_KILL_FILE, KILLSWITCH_PAUSE_FILE. A blank
   * value counts as unset. Neither failOpen nor refuseWashFlagged: false
   * skips this read.
   */
  stateDir?: string;
  killFilePath?: string;
  pauseFilePath?: string;
};

function flattenDeclaredResource(
  declared?: WashDeclaredResource,
): string | undefined {
  if (typeof declared === "string") return declared;
  if (declared && typeof declared.url === "string" && declared.url.length > 0) {
    return declared.url;
  }
  return undefined;
}

/** Map stock-client requirements into wash evaluator input. */
export function mapWashRequirements(
  requirements: WashSelectedRequirements & Record<string, unknown>,
  context?: WashBeforePaymentContext,
): WashSelectedRequirements {
  const fields = resolveRequirementFields(requirements);
  const payTo = fields.payTo;
  const amount = fields.amount;
  const reqResource = requirements.resource;
  const resourceFromReq =
    typeof reqResource === "string"
      ? reqResource
      : flattenDeclaredResource(reqResource as WashDeclaredResource | undefined);
  const resource =
    resourceFromReq ??
    flattenDeclaredResource(context?.declaredResource) ??
    context?.requestUrl;
  // Keep extra and the window on every return (0.30.0). The re-read needs
  // extra to see splits and to recognize a Gateway batching offer, and the
  // client signs validBefore from maxTimeoutSeconds: dropping the window let a
  // refused Gateway window read clean on the copy. Both are carried as given.
  const carried: Pick<WashSelectedRequirements, "extra" | "maxTimeoutSeconds"> = {};
  if (Object.prototype.hasOwnProperty.call(requirements, "extra")) carried.extra = requirements.extra;
  if (Object.prototype.hasOwnProperty.call(requirements, "maxTimeoutSeconds")) {
    carried.maxTimeoutSeconds = requirements.maxTimeoutSeconds;
  }
  // A conflicted entry keeps its RAW fields. Collapsing them into one value
  // here used to launder the conflict: every check downstream saw a clean,
  // consistent entry while the client paid from the original.
  if (fields.conflict) {
    return {
      payTo: requirements.payTo as string | undefined,
      pay_to: requirements.pay_to as string | undefined,
      network: requirements.network as string | undefined,
      amount: requirements.amount as string | undefined,
      maxAmountRequired: requirements.maxAmountRequired as string | undefined,
      asset: requirements.asset as string | undefined,
      resource,
      scheme: requirements.scheme as string | undefined,
      ...carried,
    };
  }
  return {
    payTo,
    pay_to: payTo,
    network: requirements.network as string | undefined,
    amount,
    maxAmountRequired: amount,
    asset: requirements.asset as string | undefined,
    resource,
    scheme: requirements.scheme as string | undefined,
    ...carried,
  };
}

function resolveIntelBase(opts?: WashDefaultOptions): string {
  return checkedIntelBase(
    opts?.intelBase ??
    process.env.TWZRD_INTEL_BASE ??
    "https://intel.twzrd.xyz",
  );
}

/**
 * Throws when the wash check is on and its base URL is one the gate will not
 * use. With the check off no card is fetched, so the base is not read. For the
 * code that builds a hook or a paying fetch; not part of the package surface.
 */
export function assertWashIntelBase(opts?: WashDefaultOptions): void {
  if (resolveRefuseWash(opts)) resolveIntelBase(opts);
}

function resolveFetch(opts?: WashDefaultOptions): typeof fetch {
  const f = opts?.fetch ?? globalThis.fetch;
  if (typeof f !== "function") {
    throw new Error("[twzrd-x402-gate] fetch is not available; pass options.fetch");
  }
  return f;
}

function resolveRefuseWash(opts?: WashDefaultOptions): boolean {
  if (opts?.refuseWashFlagged != null) return opts.refuseWashFlagged;
  const env = process.env.TWZRD_REFUSE_WASH_FLAGGED;
  if (env === "0" || env === "false") return false;
  return true;
}

function resolveWashMaxUsdc(opts?: WashDefaultOptions): number | null {
  // Same rule as resolveConfig: an explicit null is no soft cap, env not read.
  if (opts?.washMaxUsdc === null) return null;
  if (opts?.washMaxUsdc != null && Number.isFinite(opts.washMaxUsdc)) {
    return opts.washMaxUsdc;
  }
  if (process.env.TWZRD_WASH_MAX_USDC != null && process.env.TWZRD_WASH_MAX_USDC !== "") {
    const n = Number(process.env.TWZRD_WASH_MAX_USDC);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function resolveFailOpen(opts?: WashDefaultOptions): boolean {
  if (opts?.failOpen != null) return isTrueFlag(opts.failOpen);
  return process.env.TWZRD_FAIL_OPEN === "true" || process.env.TWZRD_FAIL_OPEN === "1";
}

async function fetchMerchantCardTimed(
  payTo: string,
  opts: {
    intelBase: string;
    fetch: typeof fetch;
    timeoutMs: number;
    attribution?: { integration: string; runId: string };
  },
): Promise<{ lookup: MerchantCardLookup; timedOut: boolean }> {
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 2000;
  let timedOut = false;
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer =
    ac &&
    setTimeout(() => {
      timedOut = true;
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }, timeoutMs);

  try {
    const wrappedFetch: typeof fetch = (input, init) => {
      const next = { ...(init ?? {}) } as RequestInit;
      if (ac && !next.signal) next.signal = ac.signal;
      return opts.fetch(input, next);
    };
    const lookup = await fetchMerchantCardResult(payTo, {
      intelBase: opts.intelBase,
      fetch: wrappedFetch,
    });
    return { lookup, timedOut };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Product evaluator: wash_flagged only (no trust score, no Path A). Refuses an
 * entry that names no payTo (twzrd_unidentifiable_payment_recipient) or whose
 * fields conflict or are malformed, an intel outage unless failOpen, and a card
 * with no wash_flagged boolean, a wash_confidence other than full,
 * wash_stale: true or ring_evaluated: false (twzrd_wash_unknown, 0.13.0; a card
 * that leaves ring_evaluated out is not refused for that). A measured wash
 * refuses unless the washMaxUsdc soft cap covers the price. With
 * refuseWashFlagged off it fetches no card and approves (twzrd_wash_disabled).
 */
export async function evaluateWashOnlyBeforePayment(
  selected: WashSelectedRequirements,
  options?: WashDefaultOptions,
): Promise<WashBeforePaymentResult> {
  const fields = resolveRequirementFields(selected);
  const payTo = fields.payTo;
  const amountMicro = fields.amount;
  const priceUsdc = priceUsdcFromAmountMicro(amountMicro, selected);

  const emit = (detail: {
    approved: boolean;
    reason: string;
    washFlagged: boolean | null;
    failOpen?: boolean;
  }) => {
    try {
      options?.onDecision?.({ ...detail, payTo });
    } catch {
      /* never break payment path */
    }
  };

  // `.kill` / an in-force `.pause`. Called on entry and immediately before
  // each `return undefined` below; nothing is awaited between that read and
  // the go-ahead the caller signs on.
  const halted = (): WashBeforePaymentResult => {
    const code = twzrdSentinelRefusal(options);
    if (code === undefined) return undefined;
    emit({ approved: false, reason: code, washFlagged: null });
    const hasPayTo = typeof payTo === "string" && payTo.trim() !== "";
    return { abort: true, reason: `[twzrd] ${code}${hasPayTo ? ` payTo=${payTo}` : ""}` };
  };

  const haltedOnEntry = halted();
  if (haltedOnEntry) return haltedOnEntry;

  // Before the no-payTo refusal below: a conflicted entry is adversarial by
  // construction, not merely unidentified, and keeps its own code.
  if (fields.conflict) {
    const reason = `[twzrd] ${fields.conflict}`;
    emit({ approved: false, reason: fields.conflict, washFlagged: null });
    return { abort: true, reason };
  }

  // The client signs validBefore = now + maxTimeoutSeconds. A window above the
  // cap, or a malformed one, refuses here as on every other seat (0.30.0).
  const windowRefused = maxValidityWindowRefusal(
    selected,
    resolveMaxValidityWindowSeconds(options?.maxValidityWindowSeconds),
  );
  if (windowRefused) {
    emit({ approved: false, reason: windowRefused, washFlagged: null });
    return { abort: true, reason: `[twzrd] ${windowRefused}` };
  }

  // Without a recipient we have no seller to screen. Refuse before the
  // lookup even if failOpen is on or refuseWashFlagged is off.
  if (!payTo) {
    const code = "twzrd_unidentifiable_payment_recipient";
    emit({ approved: false, reason: code, washFlagged: null });
    return { abort: true, reason: `[twzrd] ${code}` };
  }

  if (!resolveRefuseWash(options)) {
    const stop = halted();
    if (stop) return stop;
    emit({
      approved: true,
      reason: "twzrd_wash_disabled",
      washFlagged: null,
    });
    return undefined;
  }

  const intelBase = resolveIntelBase(options);
  const fetchFn = resolveFetch(options);
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : Number(process.env.TWZRD_WASH_TIMEOUT_MS ?? "2000") || 2000;

  const { lookup, timedOut } = await fetchMerchantCardTimed(payTo, {
    intelBase,
    fetch: fetchFn,
    timeoutMs,
    attribution: options?.attribution,
  });

  if (!lookup.reachable) {
    const error = timedOut ? "timeout" : lookup.error;
    if (lookup.lookupFailed) {
      const reason = `twzrd_card_lookup_failed (${error})`;
      emit({ approved: false, reason, washFlagged: null });
      return { abort: true, reason };
    }
    const reason = `twzrd_card_unreachable_fail_closed (${error})`;
    if (resolveFailOpen(options)) {
      // Fail-open covers an unreachable card. It does not cover the halt.
      const stop = halted();
      if (stop) return stop;
      emit({
        approved: true,
        reason: timedOut ? "twzrd_wash_fail_open_timeout" : "twzrd_wash_fail_open",
        washFlagged: null,
        failOpen: true,
      });
      return undefined;
    }
    emit({ approved: false, reason, washFlagged: null });
    return { abort: true, reason };
  }

  if (!lookup.card) {
    const reason = "twzrd_wash_unknown";
    emit({ approved: false, reason, washFlagged: null });
    return { abort: true, reason };
  }

  const evidence = washEvidenceFromCard(lookup.card);
  // Measured wash refuses even when coverage fields are absent.
  if (evidence.washFlagged === true) {
    const wash = applyWashFlaggedPolicy({
      approved: true,
      reason: "twzrd_wash_ok",
      washFlagged: true,
      refuseWashFlagged: true,
      washMaxUsdc: resolveWashMaxUsdc(options),
      priceUsdc,
    });
    if (!wash.approved) {
      const reason = `[twzrd] ${wash.reason} payTo=${payTo}`;
      emit({ approved: false, reason, washFlagged: wash.washFlagged });
      return { abort: true, reason };
    }
  }
  if (!isWashCoverageAdequate(evidence)) {
    const reason = "twzrd_wash_unknown";
    emit({
      approved: false,
      reason,
      washFlagged: evidence.washFlagged,
    });
    return { abort: true, reason };
  }
  const wash = applyWashFlaggedPolicy({
    approved: true,
    reason: "twzrd_wash_ok",
    washFlagged: evidence.washFlagged,
    refuseWashFlagged: true,
    washMaxUsdc: resolveWashMaxUsdc(options),
    priceUsdc,
  });

  if (!wash.approved) {
    const reason = `[twzrd] ${wash.reason} payTo=${payTo}`;
    emit({ approved: false, reason, washFlagged: wash.washFlagged });
    return { abort: true, reason };
  }

  // The card lookup was awaited: the halt may have landed since entry.
  const stop = halted();
  if (stop) return stop;

  emit({
    approved: true,
    reason: wash.reason,
    washFlagged: wash.washFlagged,
  });
  return undefined;
}

/**
 * Stock PayAI seat hook — product default (wash only).
 * Signature matches createX402Client({ beforePayment }).
 */
export function createTwzrdWashBeforePaymentHook(
  options?: WashDefaultOptions,
): (
  requirements: WashSelectedRequirements & Record<string, unknown>,
  context?: WashBeforePaymentContext,
) => Promise<WashBeforePaymentResult> {
  // A malformed cap throws here, when the hook is built, not mid-payment.
  resolveMaxValidityWindowSeconds(options?.maxValidityWindowSeconds);
  // So does a base URL the gate will not use.
  assertWashIntelBase(options);
  return async (requirements, context) => {
    if (context?.signal?.aborted) {
      return {
        abort: true,
        reason: "[twzrd] aborted_before_payment: signal already aborted",
      };
    }
    const selected = mapWashRequirements(requirements, context);
    return evaluateWashOnlyBeforePayment(selected, options);
  };
}

/**
 * Drop-in config for framework authors.
 *
 * Replace:
 *   createX402Client({ wallet })
 * with:
 *   createX402Client(createTwzrdPayingClient({ wallet }))
 *
 * Does not import x402-solana (peer). Returns the object you pass through.
 */
export type CreateTwzrdPayingClientInput<W = unknown> = WashDefaultOptions & {
  wallet: W;
  network?: string;
  /** Extra createX402Client fields (rpcUrl, …) — passed through. */
  [key: string]: unknown;
};

export type CreateTwzrdPayingClientResult<W = unknown> = {
  wallet: W;
  network: string;
  beforePayment: ReturnType<typeof createTwzrdWashBeforePaymentHook>;
  /** Stamped so hosts can log which seat they took. */
  twzrdGate: { version: string; engine: "wash" };
  [key: string]: unknown;
};

export function createTwzrdPayingClient<W = unknown>(
  input: CreateTwzrdPayingClientInput<W>,
): CreateTwzrdPayingClientResult<W> {
  const {
    wallet,
    network = "solana",
    intelBase,
    fetch: fetchFn,
    timeoutMs,
    refuseWashFlagged,
    washMaxUsdc,
    failOpen,
    onDecision,
    stateDir,
    killFilePath,
    pauseFilePath,
    maxValidityWindowSeconds,
    ...passthrough
  } = input;

  const washOpts: WashDefaultOptions = {
    intelBase,
    fetch: fetchFn,
    timeoutMs,
    refuseWashFlagged,
    washMaxUsdc,
    failOpen,
    onDecision,
    stateDir,
    killFilePath,
    pauseFilePath,
    maxValidityWindowSeconds,
  };

  return {
    ...passthrough,
    wallet,
    network,
    beforePayment: createTwzrdWashBeforePaymentHook(washOpts),
    twzrdGate: { version: CLIENT_VERSION, engine: "wash" },
  };
}
