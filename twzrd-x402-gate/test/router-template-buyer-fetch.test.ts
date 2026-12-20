/**
 * createBuyerFetch is a router-privacy seat too: it sends the free preflight
 * with the resource URL, and it takes routerPrivacy / routeTemplates like the
 * hooks do. It pins its own refusal policy (a never-evaluated subject refuses),
 * so it cannot share the hook matrix's authorization oracle for an unknown
 * subject. What it must share is the outbound subject, and the decision for
 * every subject Intel has evaluated.
 *
 * Run: npx tsx --test test/router-template-buyer-fetch.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { x402Client } from "@x402/fetch";
import type { SchemeNetworkClient } from "@x402/core/types";

import { BuyerFetchBlockedError, createBuyerFetch } from "../src/buyer-fetch.js";
import { sharedFileDecisionLedger } from "../src/decision-ledger-file.js";

const ORIGIN = "https://seller.example";
const NETWORK = "eip155:8453" as const;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const TEMPLATES = {
  [ORIGIN]: [`${ORIGIN}/read`, `${ORIGIN}/write`, `${ORIGIN}/users/:id/read`],
};
const ROUTES: Record<string, { url: string; template?: string }> = {
  read: { url: `${ORIGIN}/read`, template: `${ORIGIN}/read` },
  write: { url: `${ORIGIN}/write`, template: `${ORIGIN}/write` },
  idPath: { url: `${ORIGIN}/users/12345/read`, template: `${ORIGIN}/users/:id/read` },
  noMatch: { url: `${ORIGIN}/other/path` },
  doubleSlash: { url: `${ORIGIN}//write` },
};

type Mode = "template" | "origin" | "off";
const subjectOf = (mode: Mode, route: { url: string; template?: string }) =>
  mode === "off" ? route.url : mode === "origin" ? ORIGIN : (route.template ?? ORIGIN);
const cardFor = (subject: string): "allow" | "block" | "unknown" =>
  subject === `${ORIGIN}/read` || subject === `${ORIGIN}/users/:id/read`
    ? "allow"
    : subject === `${ORIGIN}/write`
      ? "block"
      : "unknown";

async function run(mode: Mode, url: string, options: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "twzrd-router-buyer-"));
  const decisionFile = join(dir, "decisions.jsonl");
  const sent: Array<{ resource_url: unknown; resource_name: unknown; seller_wallet: unknown }> = [];
  let signs = 0;
  const client = new x402Client();
  client.setSpendControls(false);
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    async createPaymentPayload(version) {
      signs += 1;
      return { x402Version: version, payload: { fixture: true } };
    },
  };
  client.register(NETWORK, scheme);
  const payment = {
    x402Version: 2,
    resource: { url },
    accepts: [
      { scheme: "exact", network: NETWORK, asset: USDC, amount: "1000", payTo: SELLER, maxTimeoutSeconds: 60, extra: {} },
    ],
  };
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.includes("/v1/intel/preflight")) {
      const body = (await request.json()) as (typeof sent)[number];
      sent.push({ resource_url: body.resource_url, resource_name: body.resource_name, seller_wallet: body.seller_wallet });
      const kind = cardFor(String(body.resource_url));
      const card =
        kind === "allow"
          ? { decision: "allow", trust_score: 80, seller_wallet: SELLER, recommended_cap_usdc: 1 }
          : kind === "block"
            ? { decision: "block", trust_score: 32, seller_wallet: SELLER }
            : { decision: "warn", trust_score: null, null_reason: "unknown_subject", seller_wallet: SELLER, recommended_cap_usdc: 0.03 };
      return Response.json({ readiness_card: card });
    }
    if (request.url.includes("/v1/intel/merchant_card/")) {
      return Response.json({ wash_flagged: false, wash_confidence: "full" });
    }
    if (request.headers.has("payment-signature")) return Response.json({ ok: true });
    return new Response(null, {
      status: 402,
      headers: { "payment-required": Buffer.from(JSON.stringify(payment)).toString("base64") },
    });
  }) as typeof fetch;
  try {
    const buyerFetch = createBuyerFetch({
      client,
      maxPricePerCall: "0.05",
      allowedRecipients: [SELLER],
      decisionFile,
      spendLedgerFile: join(dir, "spend.jsonl"),
      intelTimeoutMs: 2000,
      fetch: transport,
      routerPrivacy: mode,
      routeTemplates: TEMPLATES,
      ...options,
    } as never);
    let approved: boolean | string;
    try {
      await buyerFetch(url);
      approved = true;
    } catch (error) {
      approved = error instanceof BuyerFetchBlockedError ? false : `threw ${(error as Error).message}`;
    }
    await sharedFileDecisionLedger(decisionFile).flush();
    return { approved, sent, signs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const mode of ["template", "origin", "off"] as const) {
  test(`createBuyerFetch sends the router subject and decides on it: routerPrivacy "${mode}"`, async () => {
    const mismatches: string[] = [];
    for (const [name, route] of Object.entries(ROUTES)) {
      const subject = subjectOf(mode, route);
      const { approved, sent, signs } = await run(mode, route.url);
      const fields = mode === "off" ? [...new Set(sent.map((s) => s.resource_url))] : [...new Set(sent.flatMap((s) => [s.resource_url, s.resource_name]))];
      if (fields.length !== 1 || fields[0] !== subject) mismatches.push(`${name}: sent ${JSON.stringify(fields)}, want ${subject}`);
      // Evaluated subjects: the same decision as every other seat. An unknown subject refuses on this seat by design.
      const want = cardFor(subject) === "allow";
      if (approved !== want) mismatches.push(`${name}: approved ${approved}, want ${want}`);
      if (approved === false && signs !== 0) mismatches.push(`${name}: signed a refused payment`);
    }
    assert.deepEqual(mismatches, []);
  });
}

test("createBuyerFetch refuses an invalid routeTemplates declaration at construction", () => {
  const client = new x402Client();
  assert.throws(
    () =>
      createBuyerFetch({
        client,
        maxPricePerCall: "0.05",
        allowedRecipients: [SELLER],
        routeTemplates: { [ORIGIN]: [`${ORIGIN}/write?x=1`] },
      } as never),
    TypeError,
  );
});
