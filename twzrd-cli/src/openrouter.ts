import { isRecord, unixTime, type Json } from "./util.js";
import type { Status } from "./bill.js";

/** Dollars are BigInt units of 1e-30 USD, so every price OpenRouter publishes and every product of it is exact. */
const DIGITS = 30;
/** A hundredth of a millionth of a dollar: the most that rounding is taken to explain. */
const TOLERANCE = 10n ** BigInt(DIGITS - 8);
/** A price list read this soon after a call counts as the price of that call. */
export const PRICE_SLACK_SECONDS = 600;
/** How far a response may be dated after this computer's clock before its price list counts as read at another time. */
const CLOCK_SKEW_SECONDS = 120;

export class ResponseError extends Error {}

export interface Usage {
  prompt: number;
  completion: number;
  cached: number;
  cacheWrite: number;
  /** Part of completion. */
  reasoning: number;
}
export interface Call {
  id: string | null;
  model: string | null;
  provider: string | null;
  tier: string | null;
  createdUnix: number | null;
  usage: Usage;
  cost: bigint | null;
  /** Reasons this cost cannot be compared with token prices at all. */
  unpriced: string[];
}
export interface CostCheck {
  id: "usage" | "price" | "cost";
  status: Status;
  detail: string;
}
export interface CostBill {
  result: "pass" | "fail" | "incomplete";
  checks: CostCheck[];
  /** Tokens times the listed price, and the listing it came from. */
  expected: bigint | null;
  endpoint: string | null;
  price: { prompt: string; completion: string; cacheRead: string | null } | null;
}

/** An exact decimal, or null. Takes the spelling JSON numbers have, exponent included. */
export function usd(v: unknown): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d+))?(?:e([+-]\d{1,2}))?$/i.exec(typeof v === "number" || typeof v === "string" ? String(v) : "");
  if (m === null) return null;
  const digits = m[1]! + (m[2] ?? "");
  const shift = DIGITS - (m[2] ?? "").length + Number(m[3] ?? 0);
  if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift);
  const unit = 10n ** BigInt(-shift);
  return BigInt(digits) % unit === 0n ? BigInt(digits) / unit : null;
}

export function dollars(v: bigint): string {
  const s = v.toString().padStart(DIGITS + 1, "0");
  const frac = s.slice(-DIGITS).replace(/0+$/, "");
  return s.slice(0, -DIGITS) + (frac === "" ? "" : "." + frac);
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const record = (v: unknown): Json => (isRecord(v) ? v : {});
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const positive = (v: unknown): boolean => typeof v === "number" && v > 0;

/** True when search, file or image results sit anywhere in the answer. */
function hasResults(answer: unknown): boolean {
  // A list of what is left to look at, not recursion: a deeply nested file must not exhaust the stack.
  const left = [answer];
  while (left.length > 0) {
    const v = left.pop();
    if (typeof v !== "object" || v === null) continue;
    for (const [k, x] of Object.entries(v)) {
      if ((k === "annotations" || k === "images") && Array.isArray(x) && x.length > 0) return true;
      left.push(x);
    }
  }
  return false;
}

/** The saved body: JSON, `curl -i` output, or a saved stream, whose last chunk carries the usage. */
function body(saved: string): { answer: Json; results: boolean } {
  let t = saved.replace(/^\uFEFF/, "").trim();
  if (/^HTTP\/\d/.test(t)) t = t.replace(/^[\s\S]*?\r?\n\r?\n/, "").trim();
  const lines = t.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  const parts = (t.startsWith("{") ? [t] : lines).flatMap((one) => {
    try {
      const v: unknown = JSON.parse(one);
      // A Responses API stream wraps the response in its last event.
      return isRecord(v) ? [isRecord(v["response"]) ? v["response"] : v] : [];
    } catch {
      return [];
    }
  });
  const answer = parts.reverse().find((r) => isRecord(r["usage"]));
  if (answer !== undefined) return { answer, results: parts.some(hasResults) };
  throw new ResponseError("this file is not an OpenRouter response with a usage record");
}

/** Reads a saved chat completion or Responses API answer. */
export function parseCall(saved: string): Call {
  const { answer: r, results } = body(saved);
  const u = record(r["usage"]);
  const chat = "prompt_tokens" in u;
  const input = record(u[chat ? "prompt_tokens_details" : "input_tokens_details"]);
  const output = record(u[chat ? "completion_tokens_details" : "output_tokens_details"]);
  const prompt = count(u[chat ? "prompt_tokens" : "input_tokens"]);
  const completion = count(u[chat ? "completion_tokens" : "output_tokens"]);
  const cached = count(input["cached_tokens"] ?? 0);
  const cacheWrite = count(input["cache_write_tokens"] ?? 0);
  // Anthropic's own message format counts cached tokens outside input_tokens.
  if ("cache_read_input_tokens" in u || "cache_creation_input_tokens" in u) throw new ResponseError("this is an Anthropic Messages answer; only chat completions and Responses API answers can be read");
  const reasoning = count(output["reasoning_tokens"] ?? 0);
  if (reasoning === null || prompt === null || completion === null || cached === null || cacheWrite === null) throw new ResponseError("the token counts in this response cannot be read");

  const details = record(u["cost_details"]);
  const tools = record(u["server_tool_use_details"]);
  const unpriced: string[] = [];
  if (u["is_byok"] === true) unpriced.push("it used your own provider key, so the cost here is not the token price");
  if (u["deferred_tools_details"] != null) unpriced.push("it ran several model turns, and only the last one's tokens are itemized");
  if ([input, output].some((d) => ["audio_tokens", "video_tokens", "image_tokens"].some((k) => positive(d[k])))) unpriced.push("it used audio, video or image tokens");
  if (Object.values(tools).some(positive) || positive(details["server_tool_cost"])) unpriced.push("it used server tools, which are billed separately");
  if (positive(details["upstream_inference_request_cost"])) unpriced.push("it carries a fee per request");
  if (results) unpriced.push("it carries search, file or image results, which can be billed separately");
  return {
    id: text(r["id"]), model: text(r["model"]), provider: text(r["provider"]), tier: text(r["service_tier"]),
    createdUnix: unixTime(r["created"] ?? r["created_at"]), usage: { prompt, completion, cached, cacheWrite, reasoning }, cost: usd(u["cost"]), unpriced,
  };
}

/** A price per token, as the price per million tokens that price pages show. */
export const perMillion = (price: string): string => dollars((usd(price) ?? 0n) * 1_000_000n);

/** The public price page of a model, or null when the name cannot be one. */
export const pricesUrl = (model: string): string | null =>
  /^~?[\w.-]+\/[\w.-]+(:[\w.-]+)?$/.test(model) && !model.includes("..") ? `https://openrouter.ai/api/v1/models/${model}/endpoints` : null;

interface Endpoint {
  provider: string;
  tag: string;
  tier: string;
  pricing: Json;
}
/** null when the answer is not a price page. */
function endpoints(page: unknown): Endpoint[] | null {
  const list = record(record(page)["data"])["endpoints"];
  if (!Array.isArray(list)) return null;
  return list.filter(isRecord).map((e) => ({ provider: String(e["provider_name"]), tag: String(e["tag"]), tier: tierName(text(e["service_tier"])), pricing: record(e["pricing"]) }));
}
/** The response and the price page spell the same tier differently. */
const tierName = (t: string | null): string => (t === null || t === "standard" || t === "auto" ? "default" : t === "fast" ? "priority" : t);

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const CONDITIONS = ["min_prompt_tokens", "utc_start", "utc_end", "utc_days"];
/** Applies the documented conditional prices. null when a condition is not one this tool knows: all else in an entry is a price. */
function priceFor(pricing: Json, call: Call): Json | null {
  const list = pricing["overrides"] ?? [];
  if (!Array.isArray(list) || !list.every(isRecord)) return null;
  let out = pricing;
  let long: { above: number; entry: Json } | null = null;
  for (const o of list) {
    const start = o["utc_start"], end = o["utc_end"], days = o["utc_days"], above = o["min_prompt_tokens"];
    if (Object.entries(o).some(([k, v]) => !CONDITIONS.includes(k) && (/^(min_|max_|utc_)/.test(k) || typeof v !== "string" || usd(v) === null))) return null;
    if (start !== undefined || end !== undefined || days !== undefined) {
      if (call.createdUnix === null || typeof start !== typeof end || !["number", "undefined"].includes(typeof start) || !(days === undefined || (Array.isArray(days) && days.length > 0 && days.every((d) => DAYS.includes(d))))) return null;
      // Past midnight the page does not say which of the two days counts.
      if (days !== undefined && typeof start === "number" && typeof end === "number" && start > end) return null;
      const at = new Date(call.createdUnix * 1000);
      const now = at.getUTCHours() * 100 + at.getUTCMinutes();
      if (Array.isArray(days) && !days.includes(DAYS[at.getUTCDay()])) continue;
      if (typeof start === "number" && typeof end === "number" && !(start <= end ? now >= start && now < end : now >= start || now < end)) continue;
    }
    if (above === undefined) out = { ...out, ...o };
    else if (typeof above !== "number") return null;
    else if (call.usage.prompt > above && (long === null || above > long.above)) long = { above, entry: o };
  }
  return long === null ? out : { ...out, ...long.entry };
}

interface Priced {
  endpoint: Endpoint;
  /** More than one when the response does not say which cache-write price applies. */
  totals: bigint[];
  pricing: Json;
  doubt: string | null;
  /** The listed price of one web search; 0 when none is listed. */
  search: bigint;
  /** Reasoning has its own listed price, so no total here is the listed one. */
  split: boolean;
}
function priced(e: Endpoint, call: Call): Priced | null {
  const p = priceFor(e.pricing, call);
  if (p === null) return null;
  const { prompt, completion, cached, cacheWrite, reasoning } = call.usage;
  const [input, output] = [usd(p["prompt"]), usd(p["completion"])];
  if (input === null || output === null) return null;
  const read = usd(p["input_cache_read"]);
  const writes = ["input_cache_write", "input_cache_write_1h"].map((k) => usd(p[k])).filter((x): x is bigint => x !== null);
  const fee = usd(p["request"] ?? "0");
  if (fee === null) return null;
  const base = input * BigInt(prompt - cached - cacheWrite) + output * BigInt(completion) + (read ?? input) * BigInt(cached) + fee;
  const differs = (key: string, from: bigint): boolean => p[key] !== undefined && usd(p[key]) !== 0n && usd(p[key]) !== from;
  const split = reasoning > 0 && differs("internal_reasoning", output);
  const doubt = cacheWrite > 0 ? "the response does not say how long the cached text was stored, which changes its price"
    : cached > 0 && read === null ? "this provider lists no price for cached input"
    : positive(p["discount"]) ? "the listed price carries a discount"
    : fee !== 0n ? "the listed price carries a fee per request"
    : split ? "this provider lists its own price for reasoning"
    : differs("image", input) ? "this provider lists its own price for images, and the response does not say whether you sent any"
    : differs("audio", input) ? "this provider lists its own price for audio, and the response does not say whether you sent any" : null;
  return { endpoint: e, totals: cacheWrite > 0 && writes.length > 0 ? writes.map((w) => base + w * BigInt(cacheWrite)) : [base + input * BigInt(cacheWrite)], pricing: p, doubt, search: usd(p["web_search"]) ?? 0n, split };
}

const apart = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);
/** Close enough for rounding to explain. */
const near = (a: bigint, b: bigint): boolean => apart(a, b) <= TOLERANCE;
/** The same amount: near, and within a tenth of a percent, so that a tiny call cannot hide a large markup. */
const same = (a: bigint, b: bigint): boolean => near(a, b) && apart(a, b) * 1000n <= b;
/** A small enough search price goes into any difference a whole number of times. One answer does not take more than this. */
const MAX_SEARCHES = 20n;

/** Search charges must use the same endpoint's token total and search rate. */
function possibleSearches(row: Priced, cost: bigint): bigint {
  if (row.search === 0n) return 0n;
  const extra = cost - max(row.totals);
  if (extra <= 0n) return 0n;
  const count = (extra + row.search / 2n) / row.search;
  return count > 0n && count <= MAX_SEARCHES && near(extra, count * row.search) ? count : 0n;
}

// OpenRouter catalog pairs (canonical_slug -> id, 2026-09-09). Match the full IDs in
// this direction only. Stripping dates or variant suffixes can mix different tariffs.
const livePriceIds = new Map([
  ["openai/gpt-5.2-20251211", "openai/gpt-5.2"],
  ["poolside/laguna-xs-2.1-20260625", "poolside/laguna-xs-2.1"],
]);

function matchesModel(model: string, listed: string, canonical: unknown, live: boolean): boolean {
  const requested = model.toLowerCase();
  const id = listed.toLowerCase();
  if (requested === id) return true;
  if (!live || livePriceIds.get(requested) !== id) return false;
  // A live page that names a different checkpoint supersedes the catalog snapshot.
  return canonical === undefined || text(canonical)?.toLowerCase() === requested;
}

/** How many times b goes into a, to four decimals. */
export function times(a: bigint, b: bigint): string {
  const n = (a * 100000n / b + 5n) / 10n;
  return `${n / 10000n}.${(n % 10000n).toString().padStart(4, "0")}`.replace(/\.?0+$/, "");
}
export const span = (seconds: number): string => {
  const [n, unit] = seconds < 5400 ? [seconds / 60, "minute"] : seconds < 172800 ? [seconds / 3600, "hour"] : [seconds / 86400, "day"];
  const whole = Math.max(1, Math.round(n));
  return `${whole} ${unit}${whole === 1 ? "" : "s"}`;
};

/**
 * Compares a call's recorded cost with its tokens at the serving provider's listed price. Pure.
 * `readUnix` is when the price page was read, or null for a saved one the caller vouches for.
 * A cost above the list is a failure only when nothing the tool knows of can explain it.
 */
export function judgeCost(call: Call, page: unknown, readUnix: number | null): CostBill {
  const checks: CostCheck[] = [];
  const bill: CostBill = { result: "incomplete", checks, expected: null, endpoint: null, price: null };
  const done = (id: CostCheck["id"], status: Status, detail: string): CostBill => {
    checks.push({ id, status, detail });
    bill.result = checks.some((c) => c.status === "unknown") ? "incomplete" : checks.some((c) => c.status === "fail") ? "fail" : id === "cost" ? "pass" : "incomplete";
    return bill;
  };
  const { usage: u, cost } = call;
  if (u.cached + u.cacheWrite > u.prompt) return done("usage", "unknown", "The response counts more cached tokens than input tokens, so its counts cannot be priced.");
  if (cost === null) return done("usage", "unknown", "The response states no cost.");
  if (call.unpriced.length > 0) return done("usage", "unknown", `This call cannot be priced from its tokens alone: ${call.unpriced.join("; ")}.`);
  checks.push({ id: "usage", status: "pass", detail: "The response states its tokens and its cost." });

  const all = endpoints(page);
  if (all === null) return done("price", "unknown", "The price page could not be read.");
  if (call.model === null) return done("price", "unknown", "The response does not name its model. Name it with --model.");
  const data = record(record(page)["data"]);
  const listed = text(data["id"]);
  if (listed === null) return done("price", "unknown", "The price page does not say which model it is for.");
  if (!matchesModel(call.model, listed, data["canonical_slug"], readUnix !== null)) {
    return done("price", "unknown", `The price page is for ${listed}, and the response is from ${call.model}.${readUnix === null ? ` If they are the same model, add --model ${listed}.` : ""}`);
  }
  if (call.provider === null) return done("price", "unknown", "The response does not name the provider that served the call. Name it with --provider; your OpenRouter activity page shows it.");
  const mine = all.filter((e) => e.provider.toLowerCase() === call.provider!.toLowerCase());
  if (mine.length === 0) return done("price", "unknown", `${call.provider} is not on this model's price page${readUnix === null ? "" : " today"}, so there is no price to compare with.${all.length === 0 ? "" : ` Listed: ${[...new Set(all.map((e) => e.provider))].join(", ")}.`}`);
  const known = mine.map((e) => priced(e, call));
  if (known.some((k) => k === null)) return done("price", "unknown", `${call.provider}'s listed price has conditions this tool cannot read.`);
  const tier = tierName(call.tier);
  const rows = known as Priced[];
  const served = rows.filter((k) => k.endpoint.tier === tier);
  const matches = (k: Priced) => !k.split && k.totals.some((t) => same(cost, t));
  const use = (k: Priced, total: bigint): void => {
    bill.expected = total;
    bill.endpoint = k.endpoint.tag;
    bill.price = { prompt: String(k.pricing["prompt"]), completion: String(k.pricing["completion"]), cacheRead: text(k.pricing["input_cache_read"]) };
  };
  // The dearest listing of the tier that served the call: a cost above it is above all of them.
  const top = (served.length > 0 ? served : rows).reduce((a, b) => (max(b.totals) > max(a.totals) ? b : a));
  const hit = served.find(matches);
  let shown = hit ?? top;
  // Before calling a charge above every listed price an overcharge, check the
  // other endpoints on this tier. Report the row that explains the uncertainty.
  if (!hit && cost > max(top.totals)) {
    const uncertain = (k: Priced) => k.doubt !== null || k.totals.some((t) => near(cost, t)) || possibleSearches(k, cost) > 0n;
    if (!uncertain(top)) shown = served.find(uncertain) ?? top;
  }
  use(shown, hit ? hit.totals.find((t) => same(cost, t))! : max(shown.totals));

  const age = readUnix === null || call.createdUnix === null ? null : readUnix - call.createdUnix;
  const early = age !== null && age < -CLOCK_SKEW_SECONDS;
  const old = readUnix !== null && (age === null || age > PRICE_SLACK_SECONDS);
  checks.push({ id: "price", status: "pass", detail: `${call.provider} is on the price page${readUnix === null ? " you saved" : age === null ? "" : early ? `, though the response is dated ${span(-age)} after this computer's clock` : old ? `, read ${span(age)} after the call` : ""}.` });
  if (hit) return done("cost", "pass", `The cost equals the tokens times the listed price${positive(Number(hit.pricing["request"] ?? 0)) ? ", plus the listed fee per request" : ""}.`);

  const expected = bill.expected!;
  const ratio = expected === 0n ? "The listed price is zero" : `The cost is ${times(cost, expected)} times what the tokens come to at the listed price`;
  const other = rows.find((k) => k.endpoint.tier !== tier && matches(k));
  if (other) return done("cost", "unknown", `The cost equals ${call.provider}'s ${other.endpoint.tier} price, but the response reports the ${tier} tier. OpenRouter can bill the tier it routed to when the provider served another one.`);
  if (cost === 0n) return done("cost", "unknown", "This call cost nothing. OpenRouter does not charge for empty answers or for answers from its response cache.");
  if (served.length === 0) return done("cost", "unknown", `${ratio}, but ${call.provider} lists no ${tier} price, the tier the response reports.`);
  if (shown.doubt !== null) return done("cost", "unknown", `${ratio}, but ${shown.doubt}.`);
  if (shown.totals.some((t) => near(cost, t))) return done("cost", "unknown", `${ratio}, but the difference is less than a hundredth of a millionth of a dollar, which rounding could explain.`);
  // Searches are billed on top of the tokens, and a response does not always say that it searched.
  const searches = possibleSearches(shown, cost);
  if (searches > 0n) return done("cost", "unknown", `${ratio}. The difference is exactly the listed price of ${searches} web search${searches === 1n ? "" : "es"}, and the response does not say whether it searched.`);
  if (early) return done("cost", "unknown", `${ratio}. The response is dated ${span(-age!)} after this computer's clock, so that price may not be the one you were charged at.`);
  if (old) return done("cost", "unknown", `${ratio}. That price was read ${age === null ? "at an unknown time after the call" : `${span(age)} after the call`}, so it may not be the price you were charged at.`);
  if (cost < expected) return done("cost", "unknown", `${ratio}. A batch price or a discount would explain a lower cost; the response does not say.`);
  return done("cost", "fail", `${ratio}.`);
}
const max = (list: bigint[]): bigint => list.reduce((a, b) => (b > a ? b : a));
