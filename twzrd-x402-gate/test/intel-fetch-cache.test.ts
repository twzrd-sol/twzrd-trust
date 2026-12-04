import assert from "node:assert/strict";
import test from "node:test";
import { createIntelFetchCache } from "../src/intel-fetch-cache.js";

const BASE = "https://intel.example";
const PREFLIGHT = `${BASE}/v1/intel/preflight`;
const card = (wallet: string) => `${BASE}/v1/intel/merchant_card/${wallet}?full=true`;
const POST = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seller_wallet: "S" }) };
const GET = { method: "GET", headers: { accept: "application/json" } };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A fake transport whose answers the test releases by hand. */
function gated() {
  const calls: { url: string; signal?: AbortSignal; release: (r: Response) => void; fail: (e: unknown) => void }[] = [];
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? undefined;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    calls.push({ url: String(input), signal, release: resolve, fail: reject });
  })) as typeof fetch;
  return { calls, fetchFn };
}

/** A transport that answers at once and counts its calls. */
function counting(answer: () => Response) {
  const state = { calls: 0 };
  const fetchFn = (async () => { state.calls++; return answer(); }) as typeof fetch;
  return { state, fetchFn };
}

test("identical preflights in flight share one request, and each caller reads its own body", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const pending = [f(PREFLIGHT, POST), f(PREFLIGHT, POST), f(PREFLIGHT, POST)];
  await tick();
  assert.equal(g.calls.length, 1);
  g.calls[0].release(Response.json({ readiness_card: { decision: "allow" } }));
  for (const response of await Promise.all(pending)) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { readiness_card: { decision: "allow" } });
  }
});

test("a different body, header or wallet is its own request, and a preflight answer is never kept", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const pending = [
    f(PREFLIGHT, POST),
    f(PREFLIGHT, { ...POST, body: JSON.stringify({ seller_wallet: "T" }) }),
    f(PREFLIGHT, { ...POST, headers: { ...POST.headers, "x-twzrd-run-id": "r2" } }),
    f(card("A"), GET),
    f(card("B"), GET),
  ];
  await tick();
  assert.equal(g.calls.length, 5);
  for (const call of g.calls) call.release(Response.json({ wash_flagged: false }));
  await Promise.all(pending);
  // The first preflight settled; the same request again goes to intel again.
  const again = f(PREFLIGHT, POST);
  await tick();
  assert.equal(g.calls.length, 6);
  g.calls[5].release(Response.json({ readiness_card: { decision: "warn" } }));
  assert.deepEqual(await (await again).json(), { readiness_card: { decision: "warn" } });
});

test("one caller's abort leaves the shared request to the others; the last one out cancels it", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const first = new AbortController();
  const second = new AbortController();
  const p1 = f(PREFLIGHT, { ...POST, signal: first.signal });
  const p2 = f(PREFLIGHT, { ...POST, signal: second.signal });
  await tick();
  first.abort();
  await assert.rejects(p1, { name: "AbortError" });
  assert.equal(g.calls[0].signal?.aborted, false);
  g.calls[0].release(Response.json({ n: 1 }));
  assert.deepEqual(await (await p2).json(), { n: 1 });

  const third = new AbortController();
  const fourth = new AbortController();
  const p3 = f(PREFLIGHT, { ...POST, signal: third.signal });
  const p4 = f(PREFLIGHT, { ...POST, signal: fourth.signal });
  await tick();
  assert.equal(g.calls.length, 2);
  third.abort();
  fourth.abort();
  await assert.rejects(p3, { name: "AbortError" });
  await assert.rejects(p4, { name: "AbortError" });
  assert.equal(g.calls[1].signal?.aborted, true);
  // The cancelled request is not joined: the next identical one starts fresh.
  const p5 = f(PREFLIGHT, POST);
  await tick();
  assert.equal(g.calls.length, 3);
  g.calls[2].release(Response.json({ n: 2 }));
  assert.deepEqual(await (await p5).json(), { n: 2 });
});

test("an already-aborted signal rejects without sending anything", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f(PREFLIGHT, { ...POST, signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(f(card("A"), { ...GET, signal: controller.signal }), { name: "AbortError" });
  assert.equal(g.calls.length, 0);
});

test("a failed shared request rejects every caller and is not reused", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const pending = [f(card("A"), GET), f(card("A"), GET)];
  await tick();
  assert.equal(g.calls.length, 1);
  const failure = new TypeError("fetch failed");
  g.calls[0].fail(failure);
  for (const p of pending) await assert.rejects(p, (error: unknown) => error === failure);
  const next = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 2);
  g.calls[1].release(Response.json({ wash_flagged: false }));
  assert.deepEqual(await (await next).json(), { wash_flagged: false });
});

test("a merchant card that answered 2xx with a JSON object is reused until the TTL, then asked again", async () => {
  let clock = 1_000;
  let served = 0;
  const base = (async () => Response.json({ wash_flagged: false, served: ++served })) as typeof fetch;
  const f = createIntelFetchCache(base, { intelBase: BASE, cardTtlMs: 30_000, now: () => clock });
  const read = async (wallet: string) => ((await (await f(card(wallet), GET)).json()) as { served: number }).served;
  assert.equal(await read("A"), 1);
  clock += 29_999;
  assert.equal(await read("A"), 1);
  clock += 1;
  assert.equal(await read("A"), 2);
  assert.equal(await read("B"), 3);
  assert.equal(await read("A"), 2);
  assert.equal(served, 3);
});

test("concurrent card reads share one request and later reads use the cached card", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const pending = [f(card("A"), GET), f(card("A"), GET)];
  await tick();
  assert.equal(g.calls.length, 1);
  g.calls[0].release(Response.json({ wash_flagged: true }));
  await Promise.all(pending);
  assert.deepEqual(await (await f(card("A"), GET)).json(), { wash_flagged: true });
  assert.equal(g.calls.length, 1);
});

test("outages, refusals, unreadable bodies and thrown fetches are never kept", async () => {
  const answers: Array<[string, () => Response]> = [
    ["503", () => new Response("down", { status: 503 })],
    ["429", () => new Response("slow down", { status: 429 })],
    ["404", () => Response.json({}, { status: 404 })],
    ["html", () => new Response("<html>captive portal</html>", { status: 200 })],
    ["null", () => new Response("null", { status: 200 })],
    ["string", () => new Response('"x"', { status: 200 })],
    ["array", () => Response.json([{ wash_flagged: false }])],
    ["throw", () => { throw new TypeError("fetch failed"); }],
  ];
  for (const [name, answer] of answers) {
    const c = counting(answer);
    const f = createIntelFetchCache(c.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
    for (let i = 0; i < 2; i++) await f(card("A"), GET).then((r) => r.text(), () => "threw");
    assert.equal(c.state.calls, 2, name);
  }
});

test("cardTtlMs 0 keeps no card", async () => {
  const c = counting(() => Response.json({ wash_flagged: false }));
  const f = createIntelFetchCache(c.fetchFn, { intelBase: BASE, cardTtlMs: 0 });
  await f(card("A"), GET);
  await f(card("A"), GET);
  assert.equal(c.state.calls, 2);
});

test("at most maxCards cards are kept, oldest dropped first", async () => {
  const c = counting(() => Response.json({ wash_flagged: false }));
  const f = createIntelFetchCache(c.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxCards: 2 });
  for (const wallet of ["A", "B", "C"]) await f(card(wallet), GET);
  assert.equal(c.state.calls, 3);
  await f(card("C"), GET);
  await f(card("B"), GET);
  assert.equal(c.state.calls, 3);
  await f(card("A"), GET);
  assert.equal(c.state.calls, 4);
});

test("anything that is not a free intel read passes straight through, unshared", async () => {
  const g = gated();
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000 });
  const pending = [
    f("https://seller.example/paid", GET),
    f("https://seller.example/paid", GET),
    f(`${BASE}/v1/intel/quick/A`, GET),
    f(`${BASE}/v1/intel/quick/A`, GET),
    f(card("A"), { ...GET, method: "POST" }),
    f(PREFLIGHT, GET),
    f(`https://other.example/v1/intel/merchant_card/A?full=true`, GET),
    f(PREFLIGHT, { ...POST, body: new TextEncoder().encode(POST.body) }),
    f(new Request(card("A"))),
  ];
  await tick();
  assert.equal(g.calls.length, pending.length);
  for (const call of g.calls) call.release(new Response("ok"));
  await Promise.all(pending);
});

test("a request sent maxJoinMs ago or earlier is not joined, and its late answer drops the newer card", async () => {
  const g = gated();
  let t = 0;
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => t });
  const old = f(card("A"), GET);
  await tick();
  t = 1_999;
  const joined = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 1);
  t = 2_000;
  const fresh = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 2);
  g.calls[1].release(Response.json({ wash_flagged: false }));
  assert.deepEqual(await (await fresh).json(), { wash_flagged: false });
  g.calls[0].release(Response.json({ wash_flagged: true }));
  assert.deepEqual(await (await old).json(), { wash_flagged: true });
  assert.deepEqual(await (await joined).json(), { wash_flagged: true });
  // The older request answered last, so nothing is kept and the next read asks again.
  const next = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 3);
  g.calls[2].release(Response.json({ wash_flagged: true }));
  assert.deepEqual(await (await next).json(), { wash_flagged: true });
});

test("a late answer to an older request drops the newer card even when the two agree", async () => {
  const g = gated();
  let t = 0;
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => t });
  const old = f(card("A"), GET);
  await tick();
  t = 2_000;
  const fresh = f(card("A"), GET);
  await tick();
  g.calls[1].release(Response.json({ wash_flagged: false }));
  await fresh;
  g.calls[0].release(Response.json({ wash_flagged: false }));
  await old;
  t = 2_001;
  const next = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 3);
  g.calls[2].release(Response.json({ wash_flagged: false }));
  await next;
  // That answer came from the newest request, so it is kept for its own 30 s.
  t = 32_000;
  await f(card("A"), GET);
  assert.equal(g.calls.length, 3);
});

test("an older request that answers first is not kept; the newer one's answer is", async () => {
  const g = gated();
  let t = 0;
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => t });
  const old = f(card("A"), GET);
  await tick();
  t = 2_000;
  const fresh = f(card("A"), GET);
  await tick();
  g.calls[0].release(Response.json({ served: "old" }));
  assert.deepEqual(await (await old).json(), { served: "old" });
  g.calls[1].release(Response.json({ served: "fresh" }));
  assert.deepEqual(await (await fresh).json(), { served: "fresh" });
  t = 2_001;
  assert.deepEqual(await (await f(card("A"), GET)).json(), { served: "fresh" });
  assert.equal(g.calls.length, 2);
});

test("with three requests in flight, only the newest answer is kept, and a later one from an older request drops it", async () => {
  const g = gated();
  let t = 0;
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => t });
  const a = f(card("A"), GET);
  await tick();
  t = 2_000;
  const b = f(card("A"), GET);
  await tick();
  t = 4_000;
  const c = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 3);
  g.calls[2].release(Response.json({ wash_flagged: false, from: "c" }));
  await c;
  g.calls[1].release(Response.json({ wash_flagged: true, from: "b" }));
  await b;
  g.calls[0].release(Response.json({ wash_flagged: false, from: "a" }));
  await a;
  // b dropped c's card, and a, older still, is not kept in its place.
  t = 4_001;
  const next = f(card("A"), GET);
  await tick();
  assert.equal(g.calls.length, 4);
  g.calls[3].release(Response.json({ wash_flagged: true, from: "d" }));
  assert.deepEqual(await (await next).json(), { wash_flagged: true, from: "d" });
});

test("a 4xx, 5xx or 429 answer to an older request leaves the newer card in place", async () => {
  const g = gated();
  let t = 0;
  const f = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => t });
  const old = f(card("A"), GET);
  await tick();
  t = 2_000;
  const fresh = f(card("A"), GET);
  await tick();
  g.calls[1].release(Response.json({ wash_flagged: false }));
  await fresh;
  g.calls[0].release(new Response("slow down", { status: 429 }));
  assert.equal((await old).status, 429);
  t = 2_001;
  assert.deepEqual(await (await f(card("A"), GET)).json(), { wash_flagged: false });
  assert.equal(g.calls.length, 2);
});

test("a card or a join is stale once either clock says so; wall time also counts a suspended host", async () => {
  const c = counting(() => Response.json({ wash_flagged: false }));
  let mono = 0;
  let wall = 1_000_000;
  const f = createIntelFetchCache(c.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, now: () => mono, wallNow: () => wall });
  await f(card("A"), GET);
  wall += 29_999;
  await f(card("A"), GET);
  assert.equal(c.state.calls, 1);
  wall += 1; // 30 s on the wall clock while the monotonic clock stood still
  await f(card("A"), GET);
  assert.equal(c.state.calls, 2);
  wall -= 3_600_000; // the wall clock steps back an hour
  await f(card("A"), GET);
  assert.equal(c.state.calls, 3);
  const g = gated();
  let joinWall = 0;
  const joins = createIntelFetchCache(g.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, maxJoinMs: 2_000, now: () => 0, wallNow: () => joinWall });
  const first = joins(PREFLIGHT, POST);
  await tick();
  joinWall = 2_000;
  const second = joins(PREFLIGHT, POST);
  await tick();
  assert.equal(g.calls.length, 2);
  for (const call of g.calls) call.release(Response.json({ readiness_card: { decision: "allow" } }));
  await Promise.all([first, second]);
});

test("a clock that steps back does not stretch a cached card past its TTL", async () => {
  const c = counting(() => Response.json({ wash_flagged: false }));
  let t = 1_000_000;
  const f = createIntelFetchCache(c.fetchFn, { intelBase: BASE, cardTtlMs: 30_000, now: () => t });
  await f(card("A"), GET);
  await f(card("A"), GET);
  assert.equal(c.state.calls, 1);
  t = 0;
  await f(card("A"), GET);
  assert.equal(c.state.calls, 2);
});

test("an answer the platform will not rebuild rejects the caller instead of hanging it", async () => {
  const odd = (async () => ({ status: 101, statusText: "", headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(0) })) as unknown as typeof fetch;
  const f = createIntelFetchCache(odd, { intelBase: BASE, cardTtlMs: 30_000 });
  await assert.rejects(f(PREFLIGHT, POST), RangeError);
});
