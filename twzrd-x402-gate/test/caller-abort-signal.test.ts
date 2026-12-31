// The caller's AbortSignal governs the whole guarded call, the paid retry included.
//
// 2026-11-17: on Node 24 a cloned Request stops following its source's signal
// after a garbage collection, and @x402/fetch sends the paid retry as a clone of
// a clone. A caller's 300 ms timeout was then ignored on a paid request that
// never answered: the call hung for about 300 s (the transport's own limit).
// These tests force that collection between the clone and the paid request.
//
// No test here gives the round trip a fixed number of milliseconds. Until
// 2026-12-31 the first one did (300 ms for the 402, the signature, the
// collection and the paid request) and failed good gates on a busy machine.
// Now a controller is aborted by the mock seller when the paid request
// arrives, and the one test that needs Node's own timer signal waits longer
// and tries again when the timer fires before the paid request is out.
// Real loopback HTTP and the real fetch transport; the signer is synthetic.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import { x402Client } from '@x402/fetch';
import type { SchemeNetworkClient } from '@x402/core/types';
import { createGuardedX402Fetch } from './guarded-fetch-fixture.js';

v8.setFlagsFromString('--expose-gc');
const collect = vm.runInNewContext('gc') as () => void;

const network = 'eip155:8453';
const seller = '0x00000000000000000000000000000000000000a1';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
/** A failed guarantee must fail the test in seconds, never stall the suite. */
const STALL_MS = 10_000;

let server: http.Server;
let base = '';
// Counted per path: a request an earlier test abandoned can reach the seller
// late, and must not be read as this test's own.
const unpaidSeen = new Map<string, number>();
const paidSeen = new Map<string, number>();
const seen = (counts: Map<string, number>, path: string) => counts.get(path) ?? 0;
const count = (counts: Map<string, number>, path: string | undefined) => { counts.set(path ?? '', seen(counts, path ?? '') + 1); };
let answerPaid = false;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.headers['payment-signature']) {
      count(paidSeen, req.url);
      if (answerPaid) { res.writeHead(200); res.end('ok'); return; }
      return; // never answers
    }
    count(unpaidSeen, req.url);
    if (req.url === '/timeout') return; // hang before issuing a challenge
    const challenge = { x402Version: 2, resource: { url: `${base}${req.url}` }, accepts: [{
      scheme: 'exact', network, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '1000', payTo: seller, maxTimeoutSeconds: 60, extra: {},
    }] };
    res.writeHead(402, { 'PAYMENT-REQUIRED': b64(challenge) });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function setup(options: { beforeGate?: () => void; hourlyBudgetCap?: string } = {}) {
  let signs = 0;
  const client = x402Client.fromConfig({ schemes: [], spendControls: false as const });
  // Registered before the gate's own hook, so it runs first in each payment.
  if (options.beforeGate) {
    const beforeGate = options.beforeGate;
    client.onBeforePaymentCreation(async () => { beforeGate(); return undefined; });
  }
  const scheme: SchemeNetworkClient = {
    scheme: 'exact',
    async createPaymentPayload(x402Version) {
      signs++;
      // Between @x402/fetch's request.clone() and its paid fetch: let the
      // unpaid leg's garbage become collectable, then collect it.
      await new Promise((resolve) => setTimeout(resolve, 10));
      collect();
      return { x402Version, payload: { signature: 'offline', authorization: { to: seller, value: '1000' } } };
    },
  };
  client.register(network, scheme);
  return {
    signs: () => signs,
    fetch: createGuardedX402Fetch({
      client,
      twzrd: { disabled: true },
      ...(options.hourlyBudgetCap ? { hourlyBudgetCap: options.hourlyBudgetCap } : {}),
    }),
  };
}

/** Settle within STALL_MS or report a stall; never leave the test hanging. */
async function outcomeOf(call: Promise<Response>, stallMs = STALL_MS): Promise<{ error?: unknown; status?: number }> {
  let timer: NodeJS.Timeout | undefined;
  const stall = new Promise<{ error: unknown }>((resolve) => {
    timer = setTimeout(() => resolve({ error: new Error('STALLED: the caller signal was not honoured') }), stallMs);
  });
  const result = await Promise.race([call.then((r) => ({ status: r.status }), (error: unknown) => ({ error })), stall]);
  clearTimeout(timer);
  return result;
}

async function until(condition: () => boolean, ms = 2_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

// Keep a real timeout test, independent of how far the 402 round trip gets on a busy runner.
test('init.signal preserves the caller timeout reason while waiting for the challenge', async () => {
  const h = setup();
  const signal = AbortSignal.timeout(50);
  const out = await outcomeOf(h.fetch(`${base}/timeout`, { signal }));
  assert.equal((out.error as Error)?.name, 'TimeoutError');
  assert.equal(out.error, signal.reason);
  assert.equal(h.signs(), 0);
});

/** Cancel only after the seller has accepted the paid retry. The overall stall bound still applies. */
async function abortAtSeller(
  start: () => Promise<Response>,
  path: string,
  controller: AbortController,
  reason?: Error,
) {
  let closed = false;
  let abortedAt = 0;
  const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.url !== path || !req.headers['payment-signature']) return;
    res.once('close', () => { closed = true; });
    abortedAt = Date.now();
    controller.abort(reason);
  };
  server.on('request', onRequest);
  try {
    const out = await outcomeOf(start());
    assert.ok(abortedAt, 'the paid request reached the seller');
    assert.equal(seen(paidSeen, path), 1);
    assert.equal(out.error, controller.signal.reason);
    assert.ok(Date.now() - abortedAt < 2_000, 'rejection took too long after cancellation');
    assert.ok(await until(() => closed), 'the paid connection was closed');
    return out;
  } finally {
    server.off('request', onRequest);
  }
}

test('a signal in init aborts a paid request that never answers, after a GC', async () => {
  const h = setup();
  const controller = new AbortController();
  const reason = new DOMException('caller timed out', 'TimeoutError');
  await abortAtSeller(() => h.fetch(`${base}/a`, { signal: controller.signal }), '/a', controller, reason);
  assert.equal(h.signs(), 1, 'the payment was signed before the timeout');
});

// The caller's usual signal is Node's own AbortSignal.timeout(), and the caller
// keeps no reference to it: only the gate and the transport hold it across the
// collection. A controller cannot stand in for that, so this test keeps the
// real timer. The timer cannot be started by the seller, so a timer that fires
// before the paid request arrived proves nothing either way: wait four times
// longer and try again. Only the last wait can fail for being too short.
test('a timeout in init aborts a paid request that never answers, after a GC', async () => {
  const waits = [300, 1_200, 4_800, 19_200];
  for (const [attempt, ms] of waits.entries()) {
    const h = setup();
    const path = `/t${ms}`;
    let arrivedAt = 0;
    let closed = false;
    const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url !== path || !req.headers['payment-signature']) return;
      arrivedAt = Date.now();
      res.once('close', () => { closed = true; });
    };
    server.on('request', onRequest);
    try {
      const started = Date.now();
      const out = await outcomeOf(h.fetch(`${base}${path}`, { signal: AbortSignal.timeout(ms) }), ms + STALL_MS);
      const settledAt = Date.now();
      assert.equal((out.error as Error | undefined)?.name, 'TimeoutError', String((out.error as Error | undefined)?.message));
      if (!arrivedAt && attempt < waits.length - 1) continue; // fired before the paid request was out
      assert.ok(arrivedAt, `the paid request reached the seller within ${ms} ms`);
      assert.equal(h.signs(), 1, 'the payment was signed before the timeout');
      assert.ok(settledAt - started < ms + 2_000, `rejected ${settledAt - started} ms after the call, timer ${ms} ms`);
      // The transport itself was cancelled, not just the promise.
      assert.ok(await until(() => closed), 'the paid connection was closed');
      return;
    } finally {
      server.off('request', onRequest);
    }
  }
});

test('a signal carried by a Request aborts the paid request too, after a GC', async () => {
  const h = setup();
  const controller = new AbortController();
  const request = new Request(`${base}/b`, { signal: controller.signal });
  await abortAtSeller(() => h.fetch(request), '/b', controller, new Error('caller gave up'));
  assert.equal(h.signs(), 1);
});

test('an already aborted signal rejects with its reason before any request or signature', async () => {
  const h = setup();
  const reason = new Error('aborted before the call');
  const out = await outcomeOf(h.fetch(`${base}/c`, { signal: AbortSignal.abort(reason) }));
  assert.equal(out.error, reason);
  assert.equal(h.signs(), 0);
  assert.equal(seen(unpaidSeen, '/c'), 0);
  assert.equal(seen(paidSeen, '/c'), 0);
});

/**
 * Track the abort listeners the guarded fetch itself puts on a signal. Node's
 * own fetch and Request also listen on it and drop theirs only at a later
 * garbage collection, so the signal's total listener count is not ours to assert.
 */
function watchGateListeners(signal: AbortSignal): { added: () => number; left: () => number } {
  const ours = new Set<unknown>();
  let added = 0;
  const add = signal.addEventListener.bind(signal) as (...args: unknown[]) => void;
  const remove = signal.removeEventListener.bind(signal) as (...args: unknown[]) => void;
  Object.defineProperty(signal, 'addEventListener', { configurable: true, value: (...args: unknown[]) => {
    // Line 2 of the stack is the direct caller. Node's fetch also adds
    // listeners from inside calls the gate makes; those are not the gate's.
    const caller = (new Error().stack ?? '').split('\n')[2] ?? '';
    if (args[0] === 'abort' && /guarded-x402-fetch/.test(caller)) { ours.add(args[1]); added++; }
    return add(...args);
  } });
  Object.defineProperty(signal, 'removeEventListener', { configurable: true, value: (...args: unknown[]) => {
    if (args[0] === 'abort') ours.delete(args[1]);
    return remove(...args);
  } });
  return { added: () => added, left: () => ours.size };
}

test('the guarded fetch removes its own abort listener, on success and on abort', async () => {
  const h = setup();
  answerPaid = true;
  try {
    const controller = new AbortController();
    const watch = watchGateListeners(controller.signal);
    for (let i = 0; i < 5; i++) {
      const response = await h.fetch(`${base}/d${i}`, { signal: controller.signal });
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.equal(watch.added(), 5, 'the watcher saw the gate add one listener per call');
    assert.equal(watch.left(), 0, 'gate listeners left after 5 successful calls');
  } finally {
    answerPaid = false;
  }
  const controller = new AbortController();
  const watch = watchGateListeners(controller.signal);
  const out = await abortAtSeller(() => h.fetch(`${base}/e`, { signal: controller.signal }), '/e', controller);
  assert.equal((out.error as Error | undefined)?.name, 'AbortError');
  assert.equal(watch.added(), 1);
  assert.equal(watch.left(), 0, 'gate listeners left after an aborted call');
});

test('a signal that fires while the pre-sign checks run: nothing is signed and no budget is charged', async () => {
  // The budget fits exactly one 1000-micro payment in the hour.
  let controller = new AbortController();
  const reason = new Error('gave up during the checks');
  let abortInHook = true;
  const h = setup({ hourlyBudgetCap: '0.001', beforeGate: () => { if (abortInHook) controller.abort(reason); } });
  const out = await outcomeOf(h.fetch(`${base}/g`, { signal: controller.signal }));
  assert.equal(out.error, reason);
  // The abandoned call keeps running underneath; give it time to reach the signer if it is going to.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(h.signs(), 0, 'no payment was signed for a call the caller abandoned');
  assert.equal(seen(paidSeen, '/g'), 0, 'no paid request was sent');
  // The whole hour's budget is still there: the next call pays.
  abortInHook = false;
  controller = new AbortController();
  answerPaid = true;
  try {
    const response = await h.fetch(`${base}/g2`, { signal: controller.signal });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(h.signs(), 1);
  } finally {
    answerPaid = false;
  }
});

test('init.signal null means no signal, as in fetch: a Request\'s aborted signal is not enforced', async () => {
  const h = setup();
  answerPaid = true;
  try {
    const request = new Request(`${base}/h`, { signal: AbortSignal.abort(new Error('ignored')) });
    const response = await h.fetch(request, { signal: null });
    assert.equal(response.status, 200);
    await response.text();
  } finally {
    answerPaid = false;
  }
});

test('a call with no signal is unchanged: the paid response is returned', async () => {
  const h = setup();
  answerPaid = true;
  try {
    const response = await h.fetch(`${base}/f`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
    assert.equal(h.signs(), 1);
  } finally {
    answerPaid = false;
  }
});
