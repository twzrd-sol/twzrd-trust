import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { dollars, judgeCost, parseCall, pricesUrl, ResponseError, run, usd } from "../src/index.js";
import { fixture } from "./helpers.js";

// A real saved answer (psdhali/agent-evals, MIT) with its text removed and OpenRouter's name for the model put back:
// the client that saved it had renamed the model. 2026-09 list price from the Internet Archive's copy of OpenRouter's list.
const SAVED = fixture("openrouter-response.json");
const real = JSON.parse(SAVED) as { created: number; model: string; usage: { cost: number } & Record<string, unknown> };
const LIST = { prompt: "0.00000006", completion: "0.00000012", input_cache_read: "0.00000003", discount: 0 };
type Row = Record<string, unknown>;
const row = (over: Row = {}, pricing: Row = {}): Row => ({ provider_name: "Poolside", tag: "poolside", service_tier: null, pricing: { ...LIST, ...pricing }, ...over });
const page = (...rows: Row[]) => ({ data: { id: real.model, endpoints: rows.length ? rows : [row()] } });
const NOW = real.created + 60;

// A made-up call: 1,000 tokens in, 100 out, at 2 and 10 dollars per million: 0.003 dollars.
const answer = (usage: Row = {}, over: Row = {}): string => JSON.stringify({
  id: "gen-1", object: "chat.completion", created: 1796000000, model: "openai/gpt-5.2", provider: "OpenAI", service_tier: "default", choices: [],
  usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.003, is_byok: false, ...usage }, ...over,
});
const openai = (over: Row = {}, pricing: Row = {}): Row => row({ provider_name: "OpenAI", tag: "openai", ...over }, { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002", ...pricing });
const at = (usage: Row = {}, over: Row = {}, rows: Row[] = [openai()], readAfter: number | null = 60) =>
  judgeCost(parseCall(answer(usage, over)), { data: { id: "openai/gpt-5.2", endpoints: rows } }, readAfter === null ? null : 1796000000 + readAfter);
const last = (b: ReturnType<typeof at>) => b.checks[b.checks.length - 1]!.detail;

test("a real answer matches the listed price of its time, cached input included", () => {
  const b = judgeCost(parseCall(SAVED), page(), NOW);
  assert.equal(b.result, "pass");
  assert.equal(b.expected, usd(real.usage.cost));
});

test("changing any one number of the real answer or the price stops it passing", () => {
  const altered = [
    ...["prompt_tokens", "completion_tokens", "cost"].map((k) => SAVED.replace(new RegExp(`("${k}": )[\\d.e-]+`), "$17")),
    SAVED.replace(/("cached_tokens": )\d+/, "$10"),
  ];
  for (const a of altered) {
    assert.notEqual(a, SAVED);
    assert.notEqual(judgeCost(parseCall(a), page(), NOW).result, "pass");
  }
  for (const k of ["prompt", "completion", "input_cache_read"]) assert.notEqual(judgeCost(parseCall(SAVED), page(row({}, { [k]: "0.00000011" })), NOW).result, "pass");
});

test("a cost above the list fails only when the price was read soon after the call or was supplied", () => {
  assert.deepEqual([at({ cost: 0.006 }).result, last(at({ cost: 0.006 }))], ["fail", "The cost is 2 times what the tokens come to at the listed price."]);
  assert.equal(at({ cost: 0.006 }, {}, [openai()], null).result, "fail");
  const late = at({ cost: 0.006 }, {}, [openai()], 3 * 86400);
  assert.equal(late.result, "incomplete");
  assert.match(last(late), /^The cost is 2 times .* read 3 days after the call, so it may not be the price you were charged at\.$/);
  assert.equal(at({}, {}, [openai()], 3 * 86400).result, "pass", "an equal cost still passes, with the date in the output");
  assert.equal(at({ cost: 0.006 }, { created: undefined }).result, "incomplete");
});

test("a cost below the list, or none, is reported and never fails", () => {
  assert.match(last(at({ cost: 0.0015 })), /^The cost is 0\.5 times .*batch price or a discount/);
  assert.match(last(at({ cost: 0 })), /cost nothing/);
  for (const cost of [0.0015, 0]) assert.equal(at({ cost }).result, "incomplete");
});

test("a saved price page for another model, or for no stated model, prices nothing", () => {
  const saved = (id: unknown, over: Row = {}, cost = 0.003) => judgeCost(parseCall(answer({ cost }, over)), { data: { id, endpoints: [openai()] } }, null);
  assert.equal(saved("openai/gpt-5.2").result, "pass");
  assert.equal(saved("OpenAI/GPT-5.2").result, "pass");
  // The same rates and dearer ones: neither a match nor a mismatch.
  for (const cost of [0.003, 0.006]) for (const id of ["openai/gpt-5.2-mini", "openai/gpt-5.2:free", "openai/gpt-5.2-20251211"]) {
    const b = saved(id, {}, cost);
    assert.deepEqual([b.result, b.expected], ["incomplete", null]);
    assert.equal(last(b), `The price page is for ${id}, and the response is from openai/gpt-5.2. If they are the same model, add --model ${id}.`);
  }
  assert.equal(saved("openai/gpt-5.2", { model: "openai/gpt-5.2:batch" }).result, "incomplete");
  for (const id of [undefined, null, "", 7]) assert.match(last(saved(id)), /does not say which model it is for/);
  assert.match(last(saved("openai/gpt-5.2", { model: null })), /does not name its model\. Name it with --model/);
});

test("a dated name is answered with its model's page, but never with another variant's", () => {
  // OpenRouter answers openai/gpt-5.2-20251211 with the page whose id is openai/gpt-5.2.
  assert.equal(at({}, { model: "openai/gpt-5.2-20251211" }).result, "pass");
  assert.match(last(at({}, { model: "openai/gpt-5.2:batch" })), /^The price page is for openai\/gpt-5\.2, and the response is from openai\/gpt-5\.2:batch\.$/);
});

test("a live price page must identify the same model even when provider, variant and price agree", () => {
  for (const [model, id] of [
    ["openai/gpt-5.2", "openai/gpt-5.2-mini"],
    ["openai/gpt-5.2", "other/gpt-5.2"],
    ["openai/gpt-5.2:free", "other/model:free"],
    ["openai/gpt-5.2:batch", "openai/gpt-5.2-mini:batch"],
    ["openai/gpt-5.2-20250101", "openai/gpt-5.2"],
    ["openai/gpt-5.2", "openai/gpt-5.2-20251211"],
    ["openai/gpt-5.2-20251211", "openai/gpt-5.2-pro"],
    ["openai/gpt-5.2-20251211", "openai/gpt-5.2:free"],
  ]) {
    const call = parseCall(answer({}, { model }));
    const b = judgeCost(call, { data: { id, endpoints: [openai()] } }, 1796000060);
    assert.deepEqual([b.result, b.expected, b.endpoint, b.price], ["incomplete", null, null, null], model + " vs " + id);
    assert.deepEqual(b.checks.map((c) => [c.id, c.status]), [["usage", "pass"], ["price", "unknown"]]);
  }
});

test("a known live alias cannot override conflicting checkpoint metadata", () => {
  const model = "poolside/laguna-xs-2.1-20260625";
  const call = { ...parseCall(SAVED), model };
  const live = (slug: unknown) => judgeCost(call, { data: { ...page().data, canonical_slug: slug } }, NOW);
  assert.equal(judgeCost(call, page(), NOW).result, "pass");
  assert.equal(live(model).result, "pass");
  for (const slug of ["poolside/laguna-xs-2.1-20260701", null, 123]) {
    assert.equal(live(slug).result, "incomplete");
  }
});

test("model matching preserves case-insensitive IDs, explicit variants and the saved-page boundary", () => {
  const call = parseCall(answer({}, { model: "OpenAI/GPT-5.2:batch" }));
  const prices = { data: { id: "openai/gpt-5.2:batch", endpoints: [openai()] } };
  assert.equal(judgeCost(call, prices, 1796000060).result, "pass");
  assert.equal(at({}, { model: "OpenAI/GPT-5.2-20251211" }).result, "pass");
  assert.equal(at({}, { model: "openai/gpt-5.2-20251211" }, [openai()], null).result, "incomplete");
});

test("a listed fee per request is part of the price", () => {
  const rows = [openai({}, { request: "0.01" })];
  const whole = at({ cost: 0.013 }, {}, rows);
  assert.equal(whole.result, "pass");
  assert.match(last(whole), /plus the listed fee per request\.$/);
  // Without the fee, or above it, the response does not say what was billed.
  for (const cost of [0.003, 0.02]) {
    assert.equal(at({ cost }, {}, rows).result, "incomplete");
    assert.match(last(at({ cost }, {}, rows)), /a fee per request/);
  }
  assert.equal(at({}, {}, [openai({}, { request: "free" })]).result, "incomplete");
});

test("a response dated after this computer's clock never fails", () => {
  const twice = (readAfter: number) => at({ cost: 0.006 }, {}, [openai()], readAfter);
  for (const s of [-120, 0, 600]) assert.equal(twice(s).result, "fail", String(s));
  for (const s of [-86400, -121, 601]) assert.equal(twice(s).result, "incomplete", String(s));
  assert.match(last(twice(-86400)), /dated 24 hours after this computer's clock/);
});

test("a very small call cannot hide a markup in rounding, and is not accused over rounding either", () => {
  const tiny = (cost: number) => at({ prompt_tokens: 1, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 }, cost }, {}, [openai({}, { prompt: "0.00000006" })]);
  assert.equal(tiny(0.00000006).result, "pass");
  for (const cost of [0.00000007, 0.00000005]) {
    assert.equal(tiny(cost).result, "incomplete");
    assert.match(last(tiny(cost)), /which rounding could explain/);
  }
  assert.equal(tiny(0.00000008).result, "fail");
  // On an ordinary call the same gap is rounding.
  assert.equal(at({ cost: 0.003000009 }).result, "pass");
});

test("reasoning with its own listed price is never called a match", () => {
  const b = at({ completion_tokens_details: { reasoning_tokens: 50 } }, {}, [openai({}, { internal_reasoning: "0.000003" })]);
  assert.equal(b.result, "incomplete");
  assert.match(last(b), /its own price for reasoning/);
});

test("the tier in the answer picks the price, and another tier's price is named", () => {
  const rows = [openai({ service_tier: "flex", tag: "openai/flex" }, { prompt: "0.000001", completion: "0.000005" }), openai(), openai({ service_tier: "priority", tag: "openai/fast" }, { prompt: "0.000004", completion: "0.00002" })];
  assert.equal(at({}, {}, rows).endpoint, "openai");
  assert.equal(at({ cost: 0.006 }, { service_tier: "priority" }, rows).result, "pass");
  assert.equal(at({ cost: 0.0015 }, { service_tier: "flex" }, rows).result, "pass");
  const routed = at({ cost: 0.006 }, {}, rows);
  assert.equal(routed.result, "incomplete");
  assert.match(last(routed), /equals OpenAI's priority price, but the response reports the default tier/);
  assert.equal(at({ cost: 0.009 }, {}, rows).result, "fail");
  assert.equal(at({ cost: 0.009 }, { service_tier: "ultrafast" }, rows).result, "incomplete");
});

test("conditional prices follow OpenRouter's rules", () => {
  const long = openai({}, { overrides: [{ min_prompt_tokens: 999, prompt: "0.000004" }, { min_prompt_tokens: 1000, prompt: "0.000009" }] });
  assert.equal(at({ cost: 0.005 }, {}, [long]).result, "pass", "strictly above 999, not above 1000; the completion price is inherited");
  const night = (o: Row) => openai({}, { overrides: [{ prompt: "0.000001", ...o }] });
  const hhmm = (d: Date) => d.getUTCHours() * 100 + d.getUTCMinutes();
  const now = hhmm(new Date(1796000000 * 1000)), day = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][new Date(1796000000 * 1000).getUTCDay()]!;
  assert.equal(at({ cost: 0.002 }, {}, [night({ utc_start: now, utc_end: now - 1 })]).result, "pass", "a window that wraps past midnight");
  assert.equal(at({}, {}, [night({ utc_start: now - 100, utc_end: now })]).result, "pass", "the end is exclusive");
  assert.equal(at({ cost: 0.002 }, {}, [night({ utc_days: [day] })]).result, "pass");
  const others = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].filter((d) => d !== day);
  assert.equal(at({}, {}, [night({ utc_days: others })]).result, "pass", "not today");
  assert.equal(at({ cost: 0.002 }, {}, [night({ utc_days: [day], utc_start: now - 1, utc_end: now + 1 })]).result, "pass");
  assert.equal(at({ cost: 0.006 }, {}, [night({ utc_days: others, utc_start: now, utc_end: now - 1 })]).result, "incomplete", "a window past midnight belongs to two days");
  for (const o of [{ min_unit_index: 5 }, { max_new_thing: 1 }, { utc_start: 1 }]) assert.equal(at({}, {}, [night(o)]).result, "incomplete", "a condition it does not know");
  for (const o of [{ utc_start: "02:00", utc_end: "03:00" }, { utc_start: null, utc_end: null }, { utc_days: "monday" }, { utc_days: null }, { utc_days: ["Monday"] }, { utc_days: [1] }, { utc_days: [] }, { utc_days: [day, "someday"] }]) assert.equal(at({}, {}, [night(o)]).result, "incomplete", JSON.stringify(o));
  for (const o of [{ weekdays: ["monday"] }, { region: "eu" }, { above_tokens: 5 }]) assert.equal(at({ cost: 0.002 }, {}, [night(o)]).result, "incomplete", JSON.stringify(o));
  for (const entry of ["prompt", 5, null, []]) assert.equal(at({}, {}, [openai({}, { overrides: [entry] })]).result, "incomplete", `an entry that is ${JSON.stringify(entry)}`);
});

test("what tokens alone cannot price is never compared", () => {
  const cases: [Row, Row?][] = [
    [{ is_byok: true }], [{ deferred_tools_details: { turns: 2 } }], [{ server_tool_use_details: { web_search_requests: 1 } }],
    [{ cost_details: { server_tool_cost: 0.01 } }], [{ cost_details: { upstream_inference_request_cost: 0.01 } }], [{ prompt_tokens_details: { audio_tokens: 5 } }],
    [{ completion_tokens_details: { image_tokens: 5 } }], [{}, { choices: [{ message: { annotations: [{ type: "url_citation" }] } }] }],
    [{ cost: null }], [{ cost: "0.003x" }], [{ prompt_tokens_details: { cached_tokens: 1001 } }], [{}, { provider: null }], [{}, { provider: "Nobody" }],
  ];
  for (const [usage, over] of cases) assert.equal(at(usage, over).result, "incomplete", JSON.stringify([usage, over]));
  for (const bad of [null, {}, { data: {} }, { data: { endpoints: [] } }]) assert.equal(judgeCost(parseCall(answer()), bad, 1796000060).result, "incomplete");
  assert.equal(at({}, {}, [openai({}, { prompt: "-1" })]).result, "incomplete");
});

test("prices this tool cannot tell apart can pass but not fail", () => {
  const writes = { prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 500 } };
  const both = openai({}, { input_cache_write: "0.0000025", input_cache_write_1h: "0.000004" });
  for (const cost of [0.00325, 0.004]) assert.equal(at({ ...writes, cost }, {}, [both]).result, "pass");
  assert.equal(at({ ...writes, cost: 0.1 }, {}, [both]).result, "incomplete");
  assert.equal(at({ prompt_tokens_details: { cached_tokens: 500 }, cost: 0.1 }, {}, [openai({}, { input_cache_read: undefined })]).result, "incomplete");
  assert.equal(at({ cost: 0.1 }, {}, [openai({}, { discount: 0.3 })]).result, "incomplete");
  assert.equal(at({ cost: 0.1 }, {}, [openai({}, { request: "0.01" })]).result, "incomplete");
  assert.equal(at({ cost: 0.1 }, {}, [openai({}, { image: "0.001" })]).result, "incomplete");
  assert.equal(at({ cost: 0.1 }, {}, [openai({}, { image: "0.000002", audio: "0" })]).result, "fail");
  const reasoned = { completion_tokens_details: { reasoning_tokens: 50 }, cost: 0.1 };
  assert.equal(at(reasoned, {}, [openai({}, { internal_reasoning: "0.00002" })]).result, "incomplete");
  assert.equal(at(reasoned, {}, [openai({}, { internal_reasoning: "0.00001" })]).result, "fail");
});

test("each price on the serving tier can explain a search charge, in either order", () => {
  const plain = openai();
  const search = openai({ tag: "openai/search" }, { web_search: "0.01" });
  const cheaper = openai({ tag: "openai/lower" }, { prompt: "0.000001", web_search: "0.011" });
  for (const [alternative, tag, price] of [[search, "openai/search", "0.003"], [cheaper, "openai/lower", "0.002"]] as const) {
    for (const rows of [[plain, alternative], [alternative, plain]]) {
      const b = at({ cost: 0.013 }, {}, rows);
      assert.deepEqual([b.result, b.endpoint, b.expected], ["incomplete", tag, usd(price)]);
      assert.match(last(b), /listed price of 1 web search,/);
      assert.equal(at({ cost: 0.014 }, {}, rows).result, "fail", "never combine one row's tokens with another's search rate");
    }
  }
});

test("uncertainty on a cheaper row matters only for the same provider and tier", () => {
  const plain = openai();
  const fee = openai({ tag: "openai/fee" }, { prompt: "0.000001", request: "0.0005" });
  for (const rows of [[plain, fee], [fee, plain]]) {
    const b = at({ cost: 0.013 }, {}, rows);
    assert.deepEqual([b.result, b.endpoint, b.expected], ["incomplete", "openai/fee", usd("0.0025")]);
    assert.match(last(b), /fee per request/);
    assert.equal(at({}, {}, rows).result, "pass", "an exact match takes precedence");
  }
  for (const other of [{ service_tier: "flex" }, { provider_name: "Other" }]) {
    assert.equal(at({ cost: 0.013 }, {}, [plain, { ...fee, ...other }]).result, "fail");
  }
});

test("a cost that is off by exactly the listed web searches is not an overcharge", () => {
  const rows = [openai({}, { web_search: "0.01" })];
  for (const [cost, said] of [[0.013, /listed price of 1 web search,/], [0.033, /listed price of 3 web searches,/]] as const) {
    assert.equal(at({ cost }, {}, rows).result, "incomplete");
    assert.match(last(at({ cost }, {}, rows)), said);
  }
  for (const cost of [0.006, 0.0125, 0.0134]) assert.equal(at({ cost }, {}, rows).result, "fail", String(cost));
  assert.equal(at({ cost: 0.013 }).result, "fail", "no search price listed");
  // A tiny search price goes into any difference: 20 searches can explain it, more do not.
  const tiny = [openai({}, { web_search: "0.000003" })];
  assert.equal(at({ cost: 0.00306 }, {}, tiny).result, "incomplete");
  assert.equal(at({ cost: 0.003063 }, {}, tiny).result, "fail");
  assert.equal(at({ cost: 0.006 }, {}, tiny).result, "fail");
  assert.equal(at({}, {}, rows).result, "pass");
});

test("a deeply nested answer or an impossible date is read like any other", async () => {
  const deep = answer({}, { x: 0 }).replace('"x":0', `"x":${"[".repeat(100_000)}${"]".repeat(100_000)}`);
  assert.equal(parseCall(deep).model, "openai/gpt-5.2");
  assert.equal(parseCall(answer({}, { created: 9e15 })).createdUnix, null);
});

test("streams, curl -i output and Responses API answers are read; other files are refused", () => {
  const chunk = JSON.stringify({ ...JSON.parse(answer()), object: "chat.completion.chunk" });
  const responses = { id: "gen-2", object: "response", created_at: 1796000000, model: "openai/gpt-5.2", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 100, cost: 0.00228 } };
  for (const t of [`: OPENROUTER PROCESSING\n\ndata: {"choices":[]}\n\ndata: ${chunk}\n\ndata: [DONE]\n`, `HTTP/2 200 \r\ncontent-type: application/json\r\n\r\n\n  ${answer()}`]) assert.deepEqual(parseCall(t), parseCall(answer()));
  const cited = `data: {"choices":[{"delta":{"annotations":[{"type":"url_citation"}]}}]}\n\ndata: ${chunk}\n\n`;
  assert.equal(parseCall(cited).unpriced.length, 1, "results in an earlier chunk count");
  assert.equal(parseCall(JSON.stringify({ ...responses, output: [{ type: "message", content: [{ annotations: [{}] }] }] })).unpriced.length, 1);
  for (const t of [JSON.stringify(responses), `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: responses })}\n\n`]) {
    const c = parseCall(t);
    assert.deepEqual([c.usage, c.createdUnix, c.provider], [{ prompt: 1000, completion: 100, cached: 400, cacheWrite: 0, reasoning: 0 }, 1796000000, null]);
    assert.equal(judgeCost({ ...c, provider: "openai" }, { data: { id: "openai/gpt-5.2", endpoints: [openai()] } }, 1796000060).result, "pass");
  }
  for (const t of ["", "[]", "null", "not json", "{}", '{"usage":null}', "data: [DONE]", answer({ prompt_tokens: -1 }), answer({ completion_tokens: 1.5 }), JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 9 } })]) assert.throws(() => parseCall(t), ResponseError, t);
});

test("dollars are exact in every spelling JSON uses", () => {
  assert.equal(dollars(usd("0.0000000416666666666667")!), "0.0000000416666666666667");
  assert.deepEqual([usd(1e-7), usd(1.5e-9), usd(12)].map((v) => dollars(v!)), ["0.0000001", "0.0000000015", "12"]);
  for (const v of ["-1", "", "0x1", "1e", " 1", null, NaN, Infinity, "1".padEnd(40, "0")]) assert.equal(usd(v), null);
});

test("only a model name reaches the address of the price page", () => {
  assert.equal(pricesUrl("poolside/laguna-xs-2.1:free"), "https://openrouter.ai/api/v1/models/poolside/laguna-xs-2.1:free/endpoints");
  for (const bad of ["laguna", "../../x", "a/..", "a/b/c", "a/b?x=1", "a/b#", "a b/c", "a/b%2f", ""]) assert.equal(pricesUrl(bad), null);
});

const dir = mkdtempSync(join(tmpdir(), "twzrd-cli-or-"));
after(() => rmSync(dir, { recursive: true, force: true }));
async function cli(args: string[], stdin = SAVED, prices: unknown = page(), now = NOW) {
  let [out, err] = ["", ""];
  const asked: string[] = [];
  const code = await run(["check", "bill", ...args], { out: (t) => void (out += t), err: (t) => void (err += t), stdin: () => stdin, now: () => now * 1000, getPrices: async (u) => (asked.push(u), prices) });
  return { code, out, err, asked };
}

test("the command prints the result, sends the model's name only, and exits 0, 1 or 3", async () => {
  const ok = await cli(["--openrouter", "-"]);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /^PASS /);
  assert.match(ok.out, /Price +0\.06 in, 0\.03 cached, 0\.12 out, USD per million {2}\(openrouter\.ai, poolside\)/);
  assert.match(ok.out, /Not checked: whether the token counts are right/);
  assert.match(ok.out, /Sent: the model's name to openrouter\.ai\./);
  assert.deepEqual(ok.asked, ["https://openrouter.ai/api/v1/models/poolside/laguna-xs-2.1/endpoints"]);
  const doubled = SAVED.replace(/("cost": )[\d.e-]+/, `$1${real.usage.cost * 2}`);
  assert.equal((await cli(["--openrouter", "-"], doubled)).code, 1);
  const old = await cli(["--openrouter", "-", "--json"], doubled, page(), NOW + 86400);
  const j = JSON.parse(old.out);
  assert.deepEqual([old.code, j.schema, j.result, j.exitCode, j.costUsd, j.listedUsd], [3, "twzrd.check-bill-openrouter.v0", "incomplete", 3, dollars(usd(real.usage.cost * 2)!), dollars(usd(real.usage.cost)!)]);
});

test("another model's live rates cannot clear a bill at the same price", async () => {
  const wrong = { data: { id: "poolside/another-model", endpoints: [row()] } };
  const same = await cli(["--openrouter", "-"], SAVED, wrong);
  assert.equal(same.code, 3);
  assert.match(same.out, /^INCOMPLETE /);
  assert.match(same.out, /price page is for poolside\/another-model/);
  assert.doesNotMatch(same.out, /^\s*Listed\s/m);
  assert.deepEqual(same.asked, [pricesUrl(real.model)]);
});

test("a cheaper live page for another model reports no comparison in JSON", async () => {
  const half = { prompt: "0.00000003", completion: "0.00000006", input_cache_read: "0.000000015" };
  const wrong = { data: { id: "poolside/another-model", endpoints: [row({}, half)] } };
  const lower = await cli(["--openrouter", "-", "--json"], SAVED, wrong);
  const bill = JSON.parse(lower.out);
  assert.deepEqual([lower.code, bill.exitCode, bill.result, bill.listedUsd, bill.price], [3, 3, "incomplete", null, null]);
  assert.deepEqual(lower.asked, [pricesUrl(real.model)]);
});

test("a saved price page is used without the network, and names can be given", async () => {
  const file = join(dir, "prices.json");
  writeFileSync(file, JSON.stringify(page()));
  const renamed = SAVED.replace("poolside/laguna-xs-2.1", "laguna-mini").replace('"provider": "Poolside"', '"provider": null');
  const r = await cli(["--openrouter", "-", "--prices", file, "--model", "poolside/laguna-xs-2.1", "--provider", "poolside"], renamed);
  assert.deepEqual([r.code, r.asked], [0, []]);
  assert.match(r.out, /Sent: nothing\./);
  assert.match(r.out, /when the price page you saved was in force/);
  assert.match(r.out, /Model +poolside\/laguna-xs-2\.1 {2}\(you named it; the response says laguna-mini\)/);
  assert.match(r.out, /Provider +poolside {2}\(you named it; the response names none\)/);
  const j = JSON.parse((await cli(["--openrouter", "-", "--prices", file, "--model", "poolside/laguna-xs-2.1", "--provider", "poolside", "--json"], renamed)).out) as Row;
  assert.deepEqual([j["model"], j["inResponse"]], ["poolside/laguna-xs-2.1", { model: "laguna-mini", provider: null }]);
  const unnamed = await cli(["--openrouter", "-"], renamed);
  assert.deepEqual([unnamed.code, unnamed.asked], [3, []]);
  assert.match(unnamed.out, /Name it with --model/);
});

test("mixed or wrong options exit 2 and send nothing", async () => {
  const cases = [["--openrouter", "-", "--tx", "0x1"], ["--openrouter", "-", "--rpc", "https://a"], ["--prices", "x"], ["--openrouter", "/none"], ["--openrouter", "-", "--prices", "-"], ["--openrouter", "-", "--model", "../x"], ["--openrouter", "-", "--prices", "/none"]];
  for (const args of cases) {
    const r = await cli(args);
    assert.deepEqual([r.code, r.out, r.asked], [2, "", []], args.join(" "));
  }
  assert.equal((await cli(["--openrouter", "-"], "{}")).code, 2);
});

test("text in the answer or the price page cannot drive the terminal", async () => {
  const esc = "\u001b[2J\u202e";
  const r = await cli(["--openrouter", "-"], answer({}, { id: esc, provider: `OpenAI${esc}`, service_tier: esc }), page(openai({ provider_name: `x${esc}`, tag: esc })));
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.out, /[\u001b\u202e]/);
});
