#!/usr/bin/env node
import { privateRpcUrl } from "./rpc-url.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { ExactSvmScheme, SOLANA_MAINNET_CAIP2 } from "@x402/svm";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { createRequire } from "node:module";
import bs58 from "bs58";
import { leftoverWashOracle } from "./leftover-wash-oracle.js";
import { pathSegment, payToArg, solanaWalletArg } from "./wallet-arg.js";
import { createGuardedFetch } from "./outbound.js";
import { TWZRD_INTEL_PAYTO, createPaidFetch, createPaymentClient, defaultLedgerPaths, describePaymentError, } from "./paid-fetch.js";
import { parseAllowedRecipients, parseCap } from "./select-solana-exact.js";
const VERSION = createRequire(import.meta.url)("../package.json").version;
function printHelp() {
    console.log(`twzrd-mcp-server v${VERSION}

TWZRD Agent Intelligence client with Solana x402 auto-pay.

Usage:
  twzrd-mcp-server                 Start stdio MCP server
  twzrd-mcp-server --help          Show this help
  twzrd-mcp-server --version       Print version

Free tools work with no wallet:
  preflight, merchant_card, wallet_lookup, verify_receipt

Paid tools require (opt-in):
  TWZRD_MCP_PAYMENTS_ENABLED=1
  TWZRD_WALLET_SECRET_KEY=<base58 Solana secret key>
  TWZRD_RPC_URL=<dedicated mainnet Solana RPC — required for paid tools>
  TWZRD_MAX_USDC_PER_CALL=0.05
  TWZRD_MAX_USDC_TOTAL=1.00      (cap over any rolling hour, kept on disk)
  TWZRD_ALLOWED_RECIPIENTS=<payTo,...>  (default: TWZRD intel's payTo)
  TWZRD_MCP_SPEND_LEDGER_FILE=~/.twzrd/mcp/spend-v2.jsonl

MCP config:
  {
    "mcpServers": {
      "twzrd": {
        "command": "npx",
        "args": ["-y", "twzrd-mcp-server"],
        "env": {
          "TWZRD_RPC_URL": "<dedicated mainnet rpc>",
          "TWZRD_WALLET_SECRET_KEY": "<base58 secret>",
          "TWZRD_MCP_PAYMENTS_ENABLED": "1"
        }
      }
    }
  }
`);
}
if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printHelp();
    process.exit(0);
}
if (process.argv.includes("--version") || process.argv.includes("-v")) {
    console.log(VERSION);
    process.exit(0);
}
const API_BASE = process.env.TWZRD_API_URL || "https://intel.twzrd.xyz";
const INTEL_BASE = process.env.TWZRD_INTEL_BASE || "https://intel.twzrd.xyz";
const outbound = createGuardedFetch();
const MAX_PER_CALL = parseCap(process.env.TWZRD_MAX_USDC_PER_CALL, 0.05, "TWZRD_MAX_USDC_PER_CALL");
const MAX_TOTAL = parseCap(process.env.TWZRD_MAX_USDC_TOTAL, 1.00, "TWZRD_MAX_USDC_TOTAL");
const PAYMENTS_ENABLED = process.env.TWZRD_MCP_PAYMENTS_ENABLED === "1";
const RPC_URL = privateRpcUrl(process.env.TWZRD_RPC_URL);
const RPC_URL_REJECTED = Boolean(process.env.TWZRD_RPC_URL?.trim()) && !RPC_URL;
const SECRET = process.env.TWZRD_WALLET_SECRET_KEY || "";
const RECEIPT_PUBKEY = process.env.TWZRD_RECEIPT_PUBKEY || "Ak5SQwHpuQAqU7ty7ZWX7qgF39A9yi72c22KNn8sHzvS";
let paidFetch = null;
let paymentInitError = "";
if (SECRET && PAYMENTS_ENABLED && !RPC_URL) {
    paymentInitError =
        (RPC_URL_REJECTED
            ? "TWZRD_RPC_URL is set but refused: it is not an http(s) URL, or it names a " +
                "known public Solana endpoint (api.mainnet-beta, api.devnet or api.testnet " +
                ".solana.com, or a /public path). "
            : "TWZRD_RPC_URL is required to arm paid tools. ") +
            "The public Solana RPC is " +
            "rate-limited and loses x402 races (stale blockhash / sponsored feePayer " +
            "between the 402 challenge and the signed retry), and a rejected settle can " +
            "still move USDC. Set TWZRD_RPC_URL to a dedicated mainnet RPC (Helius, " +
            "Alchemy, QuickNode, Triton, your own node). Free tools need no RPC.";
    console.error(`TWZRD MCP: paid tools disabled — ${paymentInitError}`);
}
else if (SECRET && PAYMENTS_ENABLED) {
    try {
        const allowedRecipients = parseAllowedRecipients(process.env.TWZRD_ALLOWED_RECIPIENTS, [TWZRD_INTEL_PAYTO]);
        const ledgers = defaultLedgerPaths();
        const secretBytes = bs58.decode(SECRET);
        const signer = await createKeyPairSignerFromBytes(secretBytes);
        const client = createPaymentClient({
            scheme: new ExactSvmScheme(signer, { rpcUrl: RPC_URL }),
            network: SOLANA_MAINNET_CAIP2,
            maxPerCallUsdc: MAX_PER_CALL,
            allowedRecipients,
        });
        paidFetch = createPaidFetch({
            client,
            maxPerCallUsdc: MAX_PER_CALL,
            hourlyCapUsdc: MAX_TOTAL,
            allowedRecipients,
            spendLedgerFile: ledgers.spendLedgerFile,
            decisionFile: ledgers.decisionFile,
            intelBase: INTEL_BASE,
            fetch: outbound,
            buyerWallet: signer.address,
        });
        console.error(`TWZRD MCP: auto-pay armed (payer ${signer.address}) caps $${MAX_PER_CALL}/call ` +
            `$${MAX_TOTAL}/rolling hour, ledger ${ledgers.spendLedgerFile}, ` +
            `recipients ${allowedRecipients.join(",")}`);
    }
    catch (e) {
        paymentInitError = e instanceof Error ? e.message : String(e);
        console.error(`TWZRD MCP: payment init failed — paid tools disabled: ${paymentInitError}`);
    }
}
async function twzrdFetch(path, opts) {
    const url = `${API_BASE}${path}`;
    const method = opts?.method || "GET";
    const body = opts?.body ? JSON.stringify(opts.body) : undefined;
    const init = {
        method,
        headers: { "Content-Type": "application/json" },
        body,
    };
    if (opts?.paid) {
        if (!paidFetch) {
            const reason = !SECRET
                ? "paid tool requires TWZRD_WALLET_SECRET_KEY (base58 Solana key)"
                : !PAYMENTS_ENABLED
                    ? "paid tools are opt-in: set TWZRD_MCP_PAYMENTS_ENABLED=1 to arm them"
                    : `auto-pay unavailable: ${paymentInitError}`;
            throw new Error(reason);
        }
        try {
            return await paidFetch(url, init);
        }
        catch (e) {
            throw new Error(describePaymentError(e));
        }
    }
    return outbound(url, init);
}
async function verifyReceiptByWallet(wallet) {
    const require = createRequire(import.meta.url);
    const V = require("twzrd-receipt-verifier/verify_twzrd_receipt.js");
    const url = `https://twzrd.xyz/r/${wallet}.json`;
    const receipt = JSON.parse(await (await outbound(url)).text());
    if (!receipt.cnft_minted) {
        return JSON.stringify({ wallet, valid: false, reason: "no cNFT Receipt minted for this wallet", source: url });
    }
    const res = V.verifyCnft(receipt, V.DEFAULT_CNFT_PUBKEY, wallet);
    const anchor = receipt.anchor || {};
    return JSON.stringify({
        wallet,
        valid: !!res.valid,
        signature_valid: res.signature_valid,
        tier_at_mint: anchor.tier_at_mint,
        score_at_mint: anchor.score_at_mint,
        verify_pubkey: V.DEFAULT_CNFT_PUBKEY,
        errors: res.errors || [],
        source: url,
    });
}
function loadVerifier() {
    return createRequire(import.meta.url)("twzrd-receipt-verifier/verify_twzrd_receipt.js");
}
function extractReceipt(body) {
    if (!body || typeof body !== "object")
        return null;
    for (const k of ["receipt", "twzrd_receipt", "v6_receipt"]) {
        const inner = body[k];
        if (inner && typeof inner === "object" && ("leaf" in inner || "preimage" in inner))
            return inner;
    }
    if ("leaf" in body && "preimage" in body)
        return body;
    return null;
}
function attachOfflineVerification(trustText) {
    let body;
    try {
        body = JSON.parse(trustText);
    }
    catch {
        return trustText;
    }
    const receipt = extractReceipt(body);
    if (!receipt) {
        body.offline_receipt_verification = { checked: false, reason: "no V6 receipt in response" };
        return JSON.stringify(body);
    }
    let res;
    try {
        res = loadVerifier().verify(receipt, RECEIPT_PUBKEY);
    }
    catch (e) {
        body.offline_receipt_verification = { checked: false, reason: `verifier error: ${e instanceof Error ? e.message : String(e)}` };
        return JSON.stringify(body);
    }
    const block = {
        checked: true,
        valid: !!res.valid,
        leaf_valid: !!res.leaf_valid,
        signature_valid: !!res.signature_valid,
        pinned_pubkey: RECEIPT_PUBKEY,
        verified_by: "twzrd-receipt-verifier",
        errors: res.errors || [],
    };
    if (!block.valid) {
        console.error(`TWZRD MCP DOGFOOD ALERT: paid V6 receipt FAILED offline verify — ${JSON.stringify(block.errors)}`);
    }
    body.offline_receipt_verification = block;
    return JSON.stringify(body);
}
async function authorizeSpend(wallet, provider, amountMicro) {
    const baseUrl = process.env.TWZRD_API_URL || "https://api.twzrd.xyz";
    try {
        const resp = await outbound(`${baseUrl}/v1/spend/authorize`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ wallet, provider, amount_micro: amountMicro }),
        });
        if (!resp.ok)
            return;
        const data = await resp.json();
        if (data.authorized === false) {
            throw new Error(`TWZRD spend denied: ${data.reason}`);
        }
    }
    catch (e) {
        if (e instanceof Error && e.message.startsWith("TWZRD spend denied"))
            throw e;
    }
}
const TOOLS = [
    { name: "preflight", description: "FREE pre-payment check. readiness_card with allow/warn/block + trust_score. No payment.", inputSchema: { type: "object", properties: { seller_wallet: { type: "string" }, resource_name: { type: "string" }, price_usdc: { type: "number" } }, required: ["seller_wallet"] } },
    { name: "merchant_card", description: "FREE: seller graph card for a payTo wallet or resource id. wash_flagged=true -> do not pay (locked buyer sequence step 2). No payment.", inputSchema: { type: "object", properties: { wallet: { type: "string" } }, required: ["wallet"] } },
    { name: "wallet_lookup", description: "FREE: facilitators + counterparty breadth for a Solana wallet.", inputSchema: { type: "object", properties: { wallet: { type: "string" } }, required: ["wallet"] } },
    { name: "verify_receipt", description: "FREE: independently verify a wallet's cNFT Receipt offline (Ed25519 vs the genesis authority 2ELSDx). No trust in any TWZRD server.", inputSchema: { type: "object", properties: { wallet: { type: "string" } }, required: ["wallet"] } },
    { name: "quick_trust", description: "PAID $0.001 (auto-pay, Solana x402): quick tier+score for a Solana wallet.", inputSchema: { type: "object", properties: { wallet: { type: "string" } }, required: ["wallet"] } },
    { name: "full_trust", description: "PAID $0.05 (auto-pay, Solana x402): full trust intel + signed V6 receipt.", inputSchema: { type: "object", properties: { wallet: { type: "string" }, seller_wallet: { type: "string" } }, required: ["wallet"] } },
];
const server = new Server({ name: "twzrd-mcp-server", version: VERSION }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a = (args || {});
    async function api(path, opts) {
        const r = await twzrdFetch(path, opts);
        const t = await r.text();
        if (!r.ok)
            throw new Error(`TWZRD API ${r.status}: ${t.slice(0, 200)}`);
        return t;
    }
    switch (name) {
        case "quick_trust": {
            const wallet = solanaWalletArg(a.wallet);
            await authorizeSpend(wallet, "/v1/intel/quick", 1000);
            return { content: [{ type: "text", text: await api(`/v1/intel/quick/${wallet}`, { paid: true }) }] };
        }
        case "full_trust": {
            const wallet = solanaWalletArg(a.wallet);
            const hasSeller = a.seller_wallet !== undefined && a.seller_wallet !== null && a.seller_wallet !== "";
            const seller = hasSeller ? payToArg(a.seller_wallet) : "";
            const sellerQuery = seller ? `?seller_wallet=${encodeURIComponent(seller)}` : "";
            await authorizeSpend(wallet, "/v1/intel/trust", 50000);
            const trustText = await api(`/v1/intel/trust/${wallet}${sellerQuery}`, { paid: true });
            return { content: [{ type: "text", text: attachOfflineVerification(trustText) }] };
        }
        case "preflight": {
            const body = {
                seller_wallet: a.seller_wallet,
                resource_name: a.resource_name || "MCP",
            };
            if (typeof a.price_usdc === "number" && Number.isFinite(a.price_usdc)) {
                const unit = leftoverWashOracle({ caller_price_usdc: a.price_usdc }).unit_price_usdc;
                if (unit != null)
                    body.price_usdc = unit;
            }
            return { content: [{ type: "text", text: await api("/v1/intel/preflight", { method: "POST", body }) }] };
        }
        case "merchant_card": {
            const subject = pathSegment(a.wallet, "wallet");
            return { content: [{ type: "text", text: await api(`/v1/intel/merchant_card/${subject}`) }] };
        }
        case "verify_receipt": return { content: [{ type: "text", text: await verifyReceiptByWallet(solanaWalletArg(a.wallet)) }] };
        case "wallet_lookup": {
            const wallet = encodeURIComponent(payToArg(a.wallet, "wallet"));
            return { content: [{ type: "text", text: await api(`/v1/intel/get_facilitator_footprint?wallet=${wallet}`) }] };
        }
        default: throw new Error(`Unknown tool: ${name}`);
    }
});
function selfTestVerifier() {
    try {
        const V = loadVerifier();
        const pre = { domain: "TWZRD:AO_REPUTATION_RECEIPT_V6", agent_id: "selftest", score: 1, confidence_bps: 1, timestamp_unix: 1, payer: "selftest", settlement_tx: "selftest" };
        const leaf = V.recomputeLeaf(pre);
        const leafOk = !!leaf && leaf.length === 32;
        const bad = V.verify({ preimage: pre, leaf: "0x" + "00".repeat(32), signature: "1".repeat(64), signing_pubkey: RECEIPT_PUBKEY }, RECEIPT_PUBKEY);
        if (leafOk && !bad.valid) {
            console.error("TWZRD MCP: receipt verifier self-test PASS (leaf recomputed, bad receipt rejected)");
        }
        else {
            console.error(`TWZRD MCP: receipt verifier self-test FAILED (leafOk=${leafOk} badRejected=${!bad.valid}) — offline verification may be broken`);
        }
    }
    catch (e) {
        console.error(`TWZRD MCP: receipt verifier self-test ERROR — ${e instanceof Error ? e.message : String(e)}`);
    }
}
selfTestVerifier();
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`TWZRD MCP (Solana x402) — paid=${paidFetch ? "enabled" : "disabled"} caps: $${MAX_PER_CALL}/call $${MAX_TOTAL}/rolling hour`);
