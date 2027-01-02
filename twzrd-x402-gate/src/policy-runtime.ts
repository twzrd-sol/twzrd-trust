/**
 * TWZRD Payment Control — the protocol-neutral policy runtime.
 *
 * `evaluateIntent(intent, { policy, mandate, intelligence })` combines:
 *   - LOCAL hard controls (ceilings, network/asset restrictions, allow/block
 *     lists, mandate validation, cumulative caps, recurring price checks) —
 *     deterministic, no network, keeps working through an API outage;
 *   - REMOTE intelligence (counterparty score, wash/fleet detection) via an
 *     injectable async provider;
 * and returns a signed, expiring DecisionToken bound to the intent hash.
 *
 * Deliberately NOT a policy language. Five concrete policies, evaluated in a
 * fixed order with stable reason codes.
 */

import {
  newDecisionId,
  normalizeCitedOutcomes,
  signDecision,
  type DecisionSigner,
  type PaymentDecision,
  type PaymentDecisionVerdict,
} from "./decision-token.js";
import { twzrdSentinelRefusal } from "./binding-plane.js";
import { fromMicroUsd, intentHash, toMicroUsd, type PaymentIntent } from "./intent.js";

export const POLICY_VERSION = "twzrd-pc-v1";

/** Agent-facing budget refuse code (maps POLICY_MAX_AMOUNT / daily / monthly ceilings). */
export const TWZRD_BUDGET_EXCEEDED = "twzrd_budget_exceeded";

/* ------------------------------------------------------------------ */
/* Policy + mandate models (v1: concrete, not a language)              */
/* ------------------------------------------------------------------ */

export type SpendPolicy = {
  /** Refuse wash-flagged counterparties (default true when intelligence runs). */
  refuseWashFlagged?: boolean;
  /** Unknown merchant: allow small spend, act above the line. */
  unknownCounterparty?: {
    allowUnderUsd: string;
    aboveAction?: "block" | "warn";
  };
  /** New counterparty: cumulative cap over a rolling window. */
  newCounterpartyCap?: {
    capUsd: string;
    windowHours: number;
  };
  /** Recurring service: block a price increase above this percentage. */
  recurringMaxPriceIncreasePct?: number;
  allowedNetworks?: string[];
  allowedAssets?: string[];
  maxAmountUsd?: string;
  /**
   * Global cumulative ceiling over a rolling 24h, all counterparties. Needs a
   * ledger: without one every intent is blocked (`SPEND_CAP_NEEDS_LEDGER`).
   */
  dailyCeilingUsd?: string;
  blocklist?: string[];
  allowlist?: string[];
};

export type Mandate = {
  mandateId: string;
  /** Allowed spend purposes (e.g. ["software", "research_api"]). */
  purposes?: string[];
  maxPerTransactionUsd?: string;
  monthlyCeilingUsd?: string;
  /**
   * Resource binding: absolute URL scopes this mandate may pay for. A scope
   * matches its exact URL path or a child path on the same origin; it is never
   * a raw string prefix. Approval for /weather cannot pay weather.evil,
   * /weather-archive, or another origin.
   */
  resourceAllow?: string[];
  /** Explicitly forbidden payees (e.g. personal wallets). */
  payeeBlocklist?: string[];
  expiresAt?: string;
};

/** What remote intelligence contributes. All fields optional; absent = unknown. */
export type CounterpartyIntelligence = {
  known?: boolean;
  washFlagged?: boolean;
  decision?: "allow" | "warn" | "block";
  trustScore?: number;
};

export type IntelligenceProvider = (
  intent: PaymentIntent,
) => Promise<CounterpartyIntelligence> | CounterpartyIntelligence;

/* ------------------------------------------------------------------ */
/* Spend ledger (local state for cumulative + monthly caps)            */
/* ------------------------------------------------------------------ */

export type SpendLedger = {
  /** Total recorded spend (micro-USD) for a scope key within the window. */
  spentMicro(scopeKey: string, windowMs: number, now: number): bigint;
  record(scopeKey: string, amountMicro: bigint, at: number): void;
  /** First time this scope key was seen, if ever. */
  firstSeen(scopeKey: string): number | undefined;
};

export function createMemorySpendLedger(): SpendLedger {
  const entries = new Map<string, Array<{ at: number; micro: bigint }>>();
  const first = new Map<string, number>();
  return {
    spentMicro(scopeKey, windowMs, now) {
      const list = entries.get(scopeKey) ?? [];
      let total = 0n;
      for (const e of list) if (now - e.at <= windowMs) total += e.micro;
      return total;
    },
    record(scopeKey, amountMicro, at) {
      const list = entries.get(scopeKey) ?? [];
      list.push({ at, micro: amountMicro });
      entries.set(scopeKey, list);
      if (!first.has(scopeKey)) first.set(scopeKey, at);
    },
    firstSeen(scopeKey) {
      return first.get(scopeKey);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Evaluation                                                          */
/* ------------------------------------------------------------------ */

export type EvaluateIntentOptions = {
  policy?: SpendPolicy;
  mandate?: Mandate;
  intelligence?: IntelligenceProvider;
  /** Mark local-only MPP evaluation when reputation intelligence is absent. */
  reputationUnchecked?: boolean;
  ledger?: SpendLedger;
  signer: DecisionSigner;
  /** Token time-to-live in ms (default 120s — decisions are point-in-time). */
  ttlMs?: number;
  now?: number;
  /** Record allowed spend into the ledger (default true). */
  recordSpend?: boolean;
  /**
   * Prior Decision Outcome Attestation V1 leaves ("0x" + 64 hex) this
   * decision cites as evidence. Verify them BEFORE passing (the token
   * signature commits to the citation, not to the cited artifact's
   * validity). Malformed leaves throw at issuance (fail closed).
   */
  citedOutcomes?: string[];
  /**
   * Where the `.kill` / `.pause` sentinels live. Defaults: TWZRD_STATE_DIR
   * (else `./data`), KILLSWITCH_KILL_FILE, KILLSWITCH_PAUSE_FILE. A blank
   * value counts as unset. While either is in force the decision is a signed
   * block (`twzrd_kill_switch`, `twzrd_payment_paused`, `twzrd_pause_corrupt`).
   */
  stateDir?: string;
  killFilePath?: string;
  pauseFilePath?: string;
};

/**
 * Block reason set whenever a cumulative cap (`dailyCeilingUsd`,
 * `monthlyCeilingUsd`, `newCounterpartyCap`) is configured and
 * `evaluateIntent` is called without a `ledger`. A second reason names the
 * cap: `NEEDS_LEDGER_DAILY_CEILING`, `NEEDS_LEDGER_MONTHLY_CEILING` or
 * `NEEDS_LEDGER_NEW_COUNTERPARTY_CAP`. It is a configuration refusal, not a
 * budget refusal: on its own it carries no `twzrd_budget_exceeded` and no
 * `budgetRemainingUsdc` (a per-payment cap that also trips still adds both).
 * Like the halt codes, these are not in the closed `payment_decision.v1`
 * reason enum, so such a token cannot be projected to a v1 record.
 */
export const SPEND_CAP_NEEDS_LEDGER = "SPEND_CAP_NEEDS_LEDGER";

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/**
 * One spelling per recipient. An EVM address names the same account in any
 * letter case (EIP-55 case is a checksum), so it is compared and keyed in
 * lower case. Solana base58 is case-sensitive and is left as it is.
 */
function recipientKey(payTo: string): string {
  return EVM_ADDRESS.test(payTo) ? payTo.toLowerCase() : payTo;
}
/** The ledger scope a recipient's spend is booked under. */
export function counterpartyScope(payTo: string): string {
  return `counterparty:${recipientKey(payTo)}`;
}
function listsRecipient(list: readonly string[], payTo: string): boolean {
  const key = recipientKey(payTo);
  return list.some((entry) => recipientKey(entry) === key);
}

/**
 * Authorization-safe URL scope match for mandate.resourceAllow.
 *
 * URL string prefixes are not authority boundaries: for example,
 * `https://api.example/weather` must not authorize
 * `https://api.example/weather.evil` or `https://api.example/weather-archive`.
 * A scoped query, when present, is exact; an unqualified query permits the
 * same origin/path scope with any query parameters.
 */
function resourceScopeAllows(scopeRaw: string, resourceRaw: string): boolean {
  try {
    const scope = new URL(scopeRaw);
    const resource = new URL(resourceRaw);
    if (scope.origin !== resource.origin) return false;
    // Userinfo is not a meaningful HTTP resource authority and makes human
    // inspection of an allowlist misleading. Fail closed for either side.
    if (scope.username || scope.password || resource.username || resource.password) return false;

    const exactPath = resource.pathname === scope.pathname;
    const childPrefix = scope.pathname.endsWith("/")
      ? scope.pathname
      : `${scope.pathname}/`;
    if (!exactPath && !resource.pathname.startsWith(childPrefix)) return false;
    return !scope.search || resource.search === scope.search;
  } catch {
    // A malformed configured scope or challenge resource grants nothing.
    return false;
  }
}

/**
 * Evaluate one PaymentIntent. Never throws on a policy outcome — a block is a
 * signed block decision (auditable), not an exception. Throws only on
 * malformed input (bad amounts) or signer failure.
 */
export async function evaluateIntent(
  intent: PaymentIntent,
  options: EvaluateIntentOptions,
): Promise<PaymentDecision> {
  const now = options.now ?? Date.now();
  const { policy, mandate } = options;
  const amountMicro = toMicroUsd(intent.amount);
  const reasons: string[] = [];
  let blocked = false;
  let warned = false;
  /** Set only when a budget ceiling blocks; last writer wins if both fire. */
  let budgetRemainingUsdc: string | undefined;
  const block = (code: string) => {
    blocked = true;
    reasons.push(code);
  };
  const warn = (code: string) => {
    warned = true;
    reasons.push(code);
  };
  const blockBudget = (technicalCode: string, remainingMicro: bigint) => {
    block(technicalCode);
    if (!reasons.includes(TWZRD_BUDGET_EXCEEDED)) block(TWZRD_BUDGET_EXCEEDED);
    budgetRemainingUsdc = fromMicroUsd(remainingMicro < 0n ? 0n : remainingMicro);
  };
  /* A cumulative cap cannot be read without a spend ledger. Configuring one
     and passing no ledger used to skip the check and allow; it now refuses
     with a signed block that names the cap, so the cap is never silently off. */
  const capWithoutLedger = (cap: string) => {
    block(`NEEDS_LEDGER_${cap}`);
    if (!reasons.includes(SPEND_CAP_NEEDS_LEDGER)) block(SPEND_CAP_NEEDS_LEDGER);
  };
  const mandateCeilingCheck = () => {
    if (mandate?.monthlyCeilingUsd === undefined) return;
    if (!options.ledger) return capWithoutLedger("MONTHLY_CEILING");
    const spent = options.ledger.spentMicro(`mandate:${mandate.mandateId}`, MONTH_MS, now);
    const ceiling = toMicroUsd(mandate.monthlyCeilingUsd);
    if (spent + amountMicro > ceiling) {
      const remaining = ceiling > spent ? ceiling - spent : 0n;
      blockBudget("MANDATE_MONTHLY_CEILING", remaining);
    }
  };
  const dailyCeilingCheck = () => {
    if (policy?.dailyCeilingUsd === undefined) return;
    if (!options.ledger) return capWithoutLedger("DAILY_CEILING");
    const spent = options.ledger.spentMicro("policy:global", DAY_MS, now);
    const ceiling = toMicroUsd(policy.dailyCeilingUsd);
    if (spent + amountMicro > ceiling) {
      const remaining = ceiling > spent ? ceiling - spent : 0n;
      blockBudget("POLICY_DAILY_CEILING", remaining);
    }
  };
  const counterpartyCapCheck = () => {
    if (!policy?.newCounterpartyCap) return;
    if (!options.ledger) return capWithoutLedger("NEW_COUNTERPARTY_CAP");
    const windowMs = policy.newCounterpartyCap.windowHours * 3_600_000;
    // A ledger written before recipients were keyed case-insensitively holds
    // an EVM recipient under the spelling it was paid in; that row still counts.
    const scopes = [...new Set([counterpartyScope(intent.payTo), `counterparty:${intent.payTo}`])];
    const firsts = scopes.map((s) => options.ledger!.firstSeen(s)).filter((t): t is number => t !== undefined);
    const seen = firsts.length > 0 ? Math.min(...firsts) : undefined;
    const isNew = seen === undefined || now - seen <= windowMs;
    if (isNew) {
      const spent = scopes.reduce((sum, s) => sum + options.ledger!.spentMicro(s, windowMs, now), 0n);
      if (spent + amountMicro > toMicroUsd(policy.newCounterpartyCap.capUsd)) {
        block("NEW_COUNTERPARTY_CAP");
      }
    }
  };

  /* 0. Operator halt. No allow or warn token is issued while `.kill` is
     present or `.pause` is in force. The pause expiry is read against the
     wall clock, not `options.now`: a caller-supplied clock must not be able
     to walk a pause out of force. */
  const haltCheck = () => {
    const halted = twzrdSentinelRefusal(options);
    if (halted === undefined) return;
    const code = halted.startsWith("twzrd_payment_paused") ? "twzrd_payment_paused" : halted;
    if (!reasons.includes(code)) block(code);
  };
  haltCheck();

  /* 1. Mandate validation (local, deterministic) */
  if (mandate) {
    if (mandate.expiresAt && now >= Date.parse(mandate.expiresAt)) {
      block("MANDATE_EXPIRED");
    }
    if (mandate.purposes && !mandate.purposes.includes(intent.context?.purpose ?? "")) {
      block("MANDATE_PURPOSE");
    }
    if (mandate.resourceAllow) {
      const url = intent.resource?.url ?? "";
      if (!mandate.resourceAllow.some((scope) => resourceScopeAllows(scope, url))) {
        block("MANDATE_RESOURCE_SCOPE");
      }
    }
    if (mandate.payeeBlocklist && listsRecipient(mandate.payeeBlocklist, intent.payTo)) {
      block("MANDATE_PAYEE_BLOCKED");
    }
    if (
      mandate.maxPerTransactionUsd !== undefined &&
      amountMicro > toMicroUsd(mandate.maxPerTransactionUsd)
    ) {
      // Per-tx mandate ceiling is also a budget refuse for agents.
      blockBudget(
        "MANDATE_MAX_PER_TX",
        toMicroUsd(mandate.maxPerTransactionUsd),
      );
    }
    mandateCeilingCheck();
  }

  /* 2. Company policy — local hard controls */
  if (policy) {
    if (policy.blocklist && listsRecipient(policy.blocklist, intent.payTo)) block("POLICY_BLOCKLIST");
    if (policy.allowlist && !listsRecipient(policy.allowlist, intent.payTo)) {
      block("POLICY_NOT_ALLOWLISTED");
    }
    if (policy.allowedNetworks && !policy.allowedNetworks.includes(intent.network)) {
      block("POLICY_NETWORK");
    }
    if (policy.allowedAssets && !policy.allowedAssets.includes(intent.asset)) {
      block("POLICY_ASSET");
    }
    if (policy.maxAmountUsd !== undefined && amountMicro > toMicroUsd(policy.maxAmountUsd)) {
      // Remaining headroom for a compliant retry is the per-tx cap itself.
      blockBudget("POLICY_MAX_AMOUNT", toMicroUsd(policy.maxAmountUsd));
    }
    dailyCeilingCheck();
    if (
      policy.recurringMaxPriceIncreasePct !== undefined &&
      intent.context?.recurring &&
      intent.context.priorSpend
    ) {
      const prior = toMicroUsd(intent.context.priorSpend);
      const ceiling =
        prior + (prior * BigInt(Math.round(policy.recurringMaxPriceIncreasePct * 100))) / 10_000n;
      if (amountMicro > ceiling) block("RECURRING_PRICE_INCREASE");
    }
    counterpartyCapCheck();
  }

  /* 3. Remote intelligence (skipped when already blocked locally) */
  if (!blocked && options.intelligence) {
    const intel = await options.intelligence(intent);
    if (intel.washFlagged && policy?.refuseWashFlagged !== false) {
      block("WASH_FLAGGED");
    }
    if (intel.decision === "block") block("INTEL_BLOCK");
    if (intel.decision === "warn") warn("INTEL_WARN");
    // A caller's own provider can return a word the type does not list
    // ("BLOCK", "deny"). It is not a pass. Reported as INTEL_BLOCK: the
    // payment_decision.v1 reason codes are a closed list.
    const word: unknown = intel.decision;
    if (word != null && word !== "allow" && word !== "warn" && word !== "block") block("INTEL_BLOCK");
    if (intel.known === false && intel.decision === undefined) {
      warn("reputation_unchecked");
    }
    if (policy?.unknownCounterparty && intel.known === false) {
      if (amountMicro <= toMicroUsd(policy.unknownCounterparty.allowUnderUsd)) {
        warn("UNKNOWN_UNDER_LIMIT");
      } else if (policy.unknownCounterparty.aboveAction === "warn") {
        warn("UNKNOWN_ABOVE_LIMIT");
      } else {
        block("UNKNOWN_ABOVE_LIMIT");
      }
    }
  }
  if (!blocked && !options.intelligence && options.reputationUnchecked) {
    warn("reputation_unchecked");
  }

  /* 3b. Re-check the ledger caps in the same synchronous segment as the record
     in step 4. The early checks ran before `await intelligence`, so a
     concurrent evaluation can record in between; without this, two intents
     read one headroom and both clear the ceiling. No await from here to 4.
     The halt is re-read here for the same reason: it may have landed while
     intelligence was in flight, and a halted intent records no spend. */
  haltCheck();
  if (!blocked && options.ledger) {
    mandateCeilingCheck();
    dailyCeilingCheck();
    counterpartyCapCheck();
  }

  const verdict: PaymentDecisionVerdict = blocked ? "block" : warned ? "warn" : "allow";
  if (verdict === "allow" && reasons.length === 0) reasons.push("ALLOW");

  /* 4. Record spend that will be permitted (feeds cumulative/monthly caps) */
  if (!blocked && options.ledger && options.recordSpend !== false) {
    options.ledger.record(counterpartyScope(intent.payTo), amountMicro, now);
    // Global scope only when the ceiling is on — ledgers that don't opt in
    // keep the one-record-per-allow invariant (hook-single-eval guard).
    if (policy?.dailyCeilingUsd !== undefined) {
      options.ledger.record("policy:global", amountMicro, now);
    }
    if (mandate) options.ledger.record(`mandate:${mandate.mandateId}`, amountMicro, now);
  }

  /* 5. Signed, expiring token bound to the exact intent */
  const cited = options.citedOutcomes?.length
    ? normalizeCitedOutcomes(options.citedOutcomes)
    : undefined;
  return signDecision(
    {
      decision: verdict,
      reasonCodes: reasons,
      intentHash: intentHash(intent),
      policyVersion: POLICY_VERSION,
      decisionId: newDecisionId(),
      expiresAt: new Date(now + (options.ttlMs ?? 120_000)).toISOString(),
      ...(cited ? { citedOutcomes: cited } : {}),
      ...(budgetRemainingUsdc !== undefined
        ? { budgetRemainingUsdc }
        : {}),
    },
    options.signer,
  );
}
