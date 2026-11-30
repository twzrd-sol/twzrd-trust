/**
 * 0.10.5: the plugin declares @elizaos/core ^1.0.0 || ^2.0.0. This file registers the
 * plugin on a real AgentRuntime of each major and runs the guarded pay path against
 * it. Stub fetches only: no network, no wallet, no key.
 *
 * @elizaos/core 2.x declares node >= 24, so its cases are skipped on older Node.
 * A skip is not a pass: with ELIZA_REQUIRE_CORE_V2=1 the run fails where it would
 * have skipped. CI's Node 24 job and the publish workflow set it.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import wzrdPlugin, { clearPayingFetch, installTwzrdAutoGate, resolvePayingFetch } from '../src/index.js';

const SELLER = '4LkEFjJdXARkKx8FBx4LBFa2SvJNmjQpgGDLoJcypZUE';
const RESOURCE = 'https://merchant.example/paid';
const ACTIONS = ['WZRD_INTEL_PREFLIGHT', 'WZRD_MERCHANT_CARD', 'WZRD_INTEL_TRUST', 'WZRD_VERIFY_RECEIPT'];
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const REQUIRE_CORE_V2 = process.env.ELIZA_REQUIRE_CORE_V2 === '1';

type AnyRuntime = {
  registerPlugin(plugin: unknown): Promise<void>;
  actions: Array<{ name: string }>;
};
type CoreModule = { AgentRuntime: new (opts: Record<string, unknown>) => AnyRuntime };

const MAJORS: Array<{ label: string; specifier: string; major: number; minNode: number }> = [
  { label: '@elizaos/core 1.x', specifier: '@elizaos/core', major: 1, minNode: 18 },
  { label: '@elizaos/core 2.x', specifier: '@elizaos/core-v2', major: 2, minNode: 24 },
];

/** The version of the @elizaos/core package that `specifier` really resolves to. */
function resolvedCoreVersion(specifier: string): string {
  let dir = dirname(fileURLToPath(import.meta.resolve(specifier)));
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string };
      if (typeof pkg.name === 'string') {
        assert.equal(pkg.name, '@elizaos/core', `${specifier} resolves into ${pkg.name}`);
        assert.equal(typeof pkg.version, 'string');
        return pkg.version as string;
      }
    }
    const parent = dirname(dir);
    assert.notEqual(parent, dir, `no @elizaos/core package.json above ${specifier}`);
    dir = parent;
  }
}

const merchant402 = (async () =>
  new Response(
    JSON.stringify({ accepts: [{ network: 'solana', payTo: SELLER, maxAmountRequired: '10000', resource: RESOURCE }] }),
    { status: 402, headers: { 'content-type': 'application/json' } },
  )) as unknown as typeof fetch;

function intel(readiness: Record<string, unknown>, merchant: Record<string, unknown>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const body = String(input).includes('/v1/intel/merchant_card/') ? merchant : { readiness_card: readiness };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

async function payThrough(runtime: AnyRuntime, readiness: Record<string, unknown>, merchant: Record<string, unknown>) {
  let signed = 0;
  const wrap = (guarded: typeof fetch): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await guarded(input, init);
      if (res.status !== 402) return res;
      signed += 1;
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;
  installTwzrdAutoGate(wrap, { rawFetch: merchant402, fetch: intel(readiness, merchant) });
  try {
    const res = await resolvePayingFetch(runtime as never)(RESOURCE);
    return { status: res.status as number | null, error: null as string | null, signed };
  } catch (e) {
    return { status: null, error: e instanceof Error ? e.message : String(e), signed };
  } finally {
    clearPayingFetch();
  }
}

// Counted so that a required 2.x run cannot pass by running nothing: a dropped MAJORS
// entry, a raised minNode or a --test-skip-pattern all leave this short of CORE_V2_CASES.
const CORE_V2_CASES = 4;
let coreV2CasesPassed = 0;
after(() => {
  if (!REQUIRE_CORE_V2) return;
  assert.equal(coreV2CasesPassed, CORE_V2_CASES, `ELIZA_REQUIRE_CORE_V2=1: ${coreV2CasesPassed} of ${CORE_V2_CASES} @elizaos/core 2.x cases passed`);
});

const ALLOW = { decision: 'allow', trust_score: 90, can_spend: true };
const CLEAN = { wash_flagged: false, wash_confidence: 'full' };

for (const m of MAJORS) {
  const skip = NODE_MAJOR < m.minNode ? `${m.label} needs node >= ${m.minNode} (this is ${process.versions.node})` : false;
  if (skip && m.major === 2 && REQUIRE_CORE_V2) {
    it(`${m.label} cases must run (ELIZA_REQUIRE_CORE_V2=1)`, () => {
      assert.fail(`${skip}; ELIZA_REQUIRE_CORE_V2=1 refuses the skip`);
    });
    continue;
  }
  describe(`plugin on ${m.label}`, { skip }, () => {
    const passed = () => {
      if (m.major === 2) coreV2CasesPassed += 1;
    };
    async function runtime(): Promise<AnyRuntime> {
      const core = (await import(m.specifier)) as unknown as CoreModule;
      // The alias name proves nothing: it could point at a 1.x release.
      const version = resolvedCoreVersion(m.specifier);
      assert.ok(version.startsWith(`${m.major}.`), `${m.specifier} resolves to @elizaos/core ${version}, not ${m.major}.x`);
      const rt = new core.AgentRuntime({ character: { name: `twzrd-core-${m.major}`, bio: 'test', plugins: [] } });
      await rt.registerPlugin(wzrdPlugin);
      return rt;
    }

    it('registers the four intel actions on a real AgentRuntime', async () => {
      const names = (await runtime()).actions.map((a) => a.name);
      for (const expected of ACTIONS) assert.ok(names.includes(expected), `${expected} must be registered`);
      passed();
    });

    it('pays an allow with a fully answered wash card', async () => {
      const r = await payThrough(await runtime(), ALLOW, CLEAN);
      assert.equal(r.error, null);
      assert.equal(r.signed, 1);
      passed();
    });

    it('refuses an unanswered wash question before the pay client signs', async () => {
      const r = await payThrough(await runtime(), ALLOW, { wash_flagged: null });
      assert.match(r.error ?? '', /twzrd_wash_unknown/);
      assert.equal(r.signed, 0);
      passed();
    });

    it('refuses a block decision before the pay client signs', async () => {
      const r = await payThrough(await runtime(), { decision: 'block', trust_score: 5, can_spend: false }, CLEAN);
      assert.match(r.error ?? '', /twzrd_decision_block/);
      assert.equal(r.signed, 0);
      passed();
    });
  });
}
