import { parseArgs } from "node:util";
import { judge, type Bill } from "./bill.js";
import { DEFAULT_RPC, networkOf, readBase, readSolana, rpcOver } from "./chain.js";
import { allowedUrl, getJson, hostOf, NetError } from "./http.js";
import { LISTING_URL, readListing, type Listing } from "./listing.js";
import { dollars, judgeCost, parseCall, perMillion, pricesUrl, type Call } from "./openrouter.js";
import { parseQuote, resourceOf, type Quote } from "./quote.js";
import { EXIT, fileName, isoTime, print, read, Usage, type Io } from "./report.js";
import { clean, usdc } from "./util.js";
import { quoteSigner, trustFrom, verifyReceipt } from "./verify.js";

export const VERSION = "0.1.0";

const HELP = `twzrd ${VERSION}

  twzrd check bill --tx ID --quote FILE
  twzrd check bill --openrouter FILE
  twzrd verify receipt FILE

Reads only: it never asks for a wallet or a private key and never pays.

An x402 payment: compares what it really cost, read from the chain, with what the
seller quoted.

  --tx ID         the payment's transaction: 0x... on Base, a signature on Solana
  --quote FILE    the seller's 402 response as you saved it: the JSON body, the
                  PAYMENT-REQUIRED header, or the output of curl -i. "-" reads stdin
  --payer ADDR    your wallet, when several wallets moved USDC in one transaction
  --rpc URL       your own RPC server (default: the public one for the network)
  --no-listing    do not look up the seller's public listed price
  --seller HOST   also check that this site signed the quote

An OpenRouter call: compares the cost in the response with its tokens at the
price OpenRouter lists for the provider that served it.

  --openrouter FILE  the response as you saved it: JSON or a stream. "-" reads stdin
  --prices FILE      the model's price page as you saved it, for an older call
  --model NAME       the OpenRouter model, when a proxy renamed it in the response
  --provider NAME    the provider, when the response does not name it

A signed receipt or offer: checks who signed it and that it was not altered. FILE is
a TWZRD receipt, or a saved x402 response that carries a signed receipt (after you
paid) or a signed offer (the 402, before you pay). "-" reads stdin.

  --seller HOST   the site you dealt with, such as api.example.com. The signer's key
                  is fetched from this site only, and only when the file names it too
  --keys FILE     the signer's public key as you saved it: did.json, a JWKS or a JWK
  --offline       send nothing

  --json          machine-readable output

Exit code: 0 it checks out, 1 it does not, 2 wrong usage, 3 could not be fully checked.

Sent out: the transaction ID goes to the RPC server. The seller's address goes to
Coinbase's public x402 listing, unless you use --no-listing. For an OpenRouter call,
only the model's name goes to OpenRouter. --seller asks that site for its key file,
https://HOST/.well-known/did.json. Nothing goes to TWZRD.
`;

function options(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tx: { type: "string" }, quote: { type: "string" }, payer: { type: "string" }, rpc: { type: "string" },
        openrouter: { type: "string" }, prices: { type: "string" }, model: { type: "string" }, provider: { type: "string" },
        seller: { type: "string" }, keys: { type: "string" }, offline: { type: "boolean" },
        "no-listing": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
      },
    });
  } catch (e) {
    throw new Usage(e instanceof Error ? e.message : "bad arguments");
  }
}

function listingLine(bill: Bill, listing: Listing | null, why: string | null): string | null {
  if (listing === null) return why === null ? null : `not checked: ${why}`;
  if (listing.state === "partial") return "could not be read in full";
  if (listing.state === "not_listed") return "this URL is not listed at this address today";
  const today = `${listing.amounts.map(usdc).join(" or ")} USDC today`;
  if (bill.settled === null || listing.amounts.includes(bill.settled)) return `${today}, the same as you paid`;
  return `${today}. You paid ${aboveListing(bill, listing) ? "more" : "a different price"}. The listed price can have changed since your purchase.`;
}

/** More than every price the seller lists today for this URL. */
const aboveListing = (bill: Bill, listing: Listing | null): boolean =>
  listing?.state === "listed" && bill.settled !== null && bill.settled > listing.amounts[listing.amounts.length - 1]!;

const HEADLINE = {
  pass: "PASS        You were charged what you were quoted.",
  warn: "PASS, BUT CHECK THE PRICE   You were charged what you were quoted, and that is more than the seller lists today.",
  fail: "FAIL        This charge does not match the quote.",
  signature: "FAIL        The charge matches the quote, but the quote's signature does not check out.",
  signatureOnly: "FAIL        The quote's signature does not check out. The charge itself could not be fully checked.",
  incomplete: "INCOMPLETE  This bill could not be fully checked.",
};

const COST_HEADLINE = {
  pass: "PASS        This call cost what the provider's listed price comes to.",
  fail: "FAIL        This call cost more than the provider's listed price comes to.",
  incomplete: "INCOMPLETE  This cost could not be fully checked.",
};

async function openrouter(v: { openrouter: string; prices?: string; model?: string; provider?: string; json?: boolean }, io: Io): Promise<number> {
  if (v.openrouter === "-" && v.prices === "-") throw new Usage("only one file can come from stdin");
  const saved = read(v.openrouter, "response", 32, io, parseCall);
  const call: Call = { ...saved, model: v.model ?? saved.model, provider: v.provider ?? saved.provider };
  const url = call.model === null ? null : pricesUrl(call.model);
  if (v.model !== undefined && url === null) throw new Usage("--model is not an OpenRouter model name such as openai/gpt-5.2");

  let page: unknown = null;
  let problem: string | null = null;
  let readUnix: number | null = null;
  const sent: string[] = [];
  /** What --model or --provider replaced. */
  const named = (given: string | undefined, was: string | null): string =>
    given === undefined || given === was ? "" : `  (you named it; the response ${was === null ? "names none" : `says ${clean(was)}`})`;
  if (v.prices !== undefined) page = read(v.prices, "price", 8, io, (t) => JSON.parse(t) as unknown);
  else if (url === null) problem = `The response names the model ${call.model === null ? "nowhere" : `"${clean(call.model)}"`}, which is not an OpenRouter model name. Name it with --model.`;
  else {
    sent.push(`the model's name to ${hostOf(url)}`);
    readUnix = Math.floor((io.now ?? Date.now)() / 1000);
    try {
      page = await (io.getPrices ?? getJson)(url);
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      problem = `Could not read this model's price page: ${e.message}.`;
    }
  }
  const bill = judgeCost(call, page, readUnix);
  if (problem !== null) bill.checks = bill.checks.map((c) => (c.id === "price" ? { ...c, detail: problem! } : c));
  const code = EXIT[bill.result];
  const { usage: u, cost } = call;
  const notChecked = [
    "whether the token counts are right: they and the cost both come from OpenRouter's response",
    "what your account was debited",
    ...(v.prices !== undefined ? ["when the price page you saved was in force"] : []),
  ];

  if (v.json) {
    io.out(JSON.stringify({
      schema: "twzrd.check-bill-openrouter.v0", result: bill.result, exitCode: code,
      id: call.id === null ? null : clean(call.id), model: call.model === null ? null : clean(call.model), provider: call.provider === null ? null : clean(call.provider),
      // As the response has them, before --model and --provider.
      inResponse: { model: saved.model === null ? null : clean(saved.model), provider: saved.provider === null ? null : clean(saved.provider) },
      serviceTier: call.tier === null ? null : clean(call.tier), createdAtUnix: call.createdUnix, pricesReadAtUnix: readUnix,
      // Dollars as exact decimal strings.
      costUsd: cost === null ? null : dollars(cost), listedUsd: bill.expected === null ? null : dollars(bill.expected),
      tokens: { input: u.prompt, cachedInput: u.cached, cacheWrite: u.cacheWrite, output: u.completion },
      price: bill.price === null ? null : { endpoint: clean(bill.endpoint), inputPerToken: bill.price.prompt, cachedInputPerToken: bill.price.cacheRead, outputPerToken: bill.price.completion },
      checks: bill.checks.map((c) => ({ ...c, detail: clean(c.detail, 1000) })), notChecked, sent,
    }, null, 2) + "\n");
    return code;
  }

  const rows: [string, string][] = [];
  if (cost !== null) rows.push(["Cost", `${dollars(cost)} USD  (${fileName(v.openrouter)})`]);
  if (bill.expected !== null) rows.push(["Listed", `${dollars(bill.expected)} USD  (these tokens at the listed price)`]);
  rows.push(["Tokens", `${u.prompt} in${u.cached ? `, ${u.cached} of them from cache` : ""}${u.cacheWrite ? `, ${u.cacheWrite} written to cache` : ""}; ${u.completion} out`]);
  if (bill.price !== null) {
    const { prompt, completion, cacheRead } = bill.price;
    rows.push(["Price", `${perMillion(prompt)} in, ${cacheRead === null ? "" : `${perMillion(cacheRead)} cached, `}${perMillion(completion)} out, USD per million  (${v.prices === undefined ? `openrouter.ai, ${clean(bill.endpoint)}` : fileName(v.prices)})`]);
  }
  if (call.model !== null) rows.push(["Model", clean(call.model) + named(v.model, saved.model)]);
  if (call.provider !== null) rows.push(["Provider", clean(call.provider) + named(v.provider, saved.provider)]);
  if (call.createdUnix !== null) rows.push(["Date", isoTime(call.createdUnix)]);
  if (call.id !== null) rows.push(["Call", clean(call.id)]);
  io.out(print({ headline: COST_HEADLINE[bill.result], rows, checks: bill.checks, notes: [], notChecked, sent }));
  return code;
}

/** Returns the exit code. Never throws. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    const { values: v, positionals: p } = options(argv);
    if (v.version) return io.out(VERSION + "\n"), 0;
    if (v.help || (argv.length === 0)) return io.out(HELP), 0;
    const only = (names: Exclude<keyof typeof v, "json" | "help" | "version">[], why: string): void => {
      const extra = names.find((n) => v[n] !== undefined);
      if (extra !== undefined) throw new Usage(`--${extra} ${why}`);
    };
    const command = p.slice(0, 2).join(" ");
    if (command === "verify receipt") {
      only(["tx", "quote", "payer", "rpc", "no-listing", "openrouter", "prices", "model", "provider"], "is for check bill");
      if (p.length !== 3) throw new Usage("verify receipt needs one file");
      return await verifyReceipt(v, p[2]!, io);
    }
    if (command !== "check bill" || p.length !== 2) throw new Usage('the commands are "check bill" and "verify receipt"');
    only(["offline"], "is for verify receipt");
    if (v.openrouter !== undefined) {
      only(["tx", "quote", "payer", "rpc", "no-listing", "seller", "keys"], "is for x402 payments and cannot be used with --openrouter");
      return await openrouter({ ...v, openrouter: v.openrouter }, io);
    }
    only(["prices", "model", "provider"], "needs --openrouter");
    if (v.tx === undefined || v.quote === undefined) throw new Usage("check bill needs --tx and --quote, or --openrouter");
    const network = networkOf(v.tx);
    if (network === null) throw new Usage("--tx is neither a Base transaction hash nor a Solana signature");
    if (v.payer !== undefined && !(network === "base" ? /^0x[0-9a-fA-F]{40}$/ : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/).test(v.payer)) throw new Usage(`--payer is not a ${network} address`);
    const rpcUrl = v.rpc ?? DEFAULT_RPC[network];
    if (!allowedUrl(rpcUrl)) throw new Usage("--rpc must be an https URL, or http on this machine");
    if (v.quote === "-" && v.keys === "-") throw new Usage("only one file can come from stdin");
    const sent = [`the transaction ID to ${hostOf(rpcUrl)}`];
    const trust = trustFrom(v, io, sent);
    const quote = read(v.quote, "quote", 1, io, parseQuote);

    let bill: Bill;
    let settlement = null;
    let problem: string | null = null;
    try {
      const rpc = rpcOver(rpcUrl);
      settlement = await (network === "base" ? readBase(rpc, v.tx) : readSolana(rpc, v.tx));
      bill = judge(quote, settlement, network, v.payer);
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      problem = e.message;
      bill = { result: "incomplete", checks: [{ id: "transaction", status: "unknown", detail: `Could not read the chain: ${e.message}.` }], settled: null, payer: null, payTo: null, offer: null };
    }

    const charge = bill.result;
    const signer = await quoteSigner(quote, bill.offer, settlement?.timeUnix ?? null, trust);
    if (signer.check !== null) {
      bill.checks.push(signer.check);
      if (signer.check.status === "fail") bill.result = "fail";
      else if (signer.check.status === "unknown" && charge === "pass") bill.result = "incomplete";
    }

    const resource = resourceOf(quote, bill.offer);
    let listing: Listing | null = null;
    let listingWhy: string | null = null;
    if (bill.settled !== null && bill.payTo !== null) {
      if (v["no-listing"]) listingWhy = "you used --no-listing";
      else if (resource === null) listingWhy = "the quote does not name one URL";
      else {
        sent.push(`the seller's address to ${hostOf(LISTING_URL)}`);
        try {
          listing = await readListing(resource, bill.payTo, network, bill.offer?.scheme ?? "exact", io.getListing);
        } catch (e) {
          if (!(e instanceof NetError)) throw e;
          listingWhy = e.message;
        }
      }
    }
    const listed = listingLine(bill, listing, listingWhy);
    const above = aboveListing(bill, listing);
    const notes = quote.headerBodyDiffer ? ["The 402's PAYMENT-REQUIRED header and its body quote different terms. The header was used."] : [];
    notes.push(...signer.notes);
    const notChecked = ["whether the seller delivered what you bought", quote.dateUnix === null ? "when your quote was issued: it has no date, and if you saved it after paying, the seller may have changed it since" : "the date on your quote, which comes from the seller's server and is not signed"];
    const code = EXIT[bill.result];

    if (v.json) {
      io.out(JSON.stringify({
        schema: "twzrd.check-bill.v0", result: bill.result, exitCode: code, network, transaction: v.tx,
        settledAtUnix: settlement?.timeUnix ?? null, quoteDatedUnix: quote.dateUnix, aboveListedPrice: listing?.state === "listed" ? above : null,
        checks: bill.checks.map((c) => ({ ...c, detail: clean(c.detail, 1000) })),
        // Atomic USDC (6 decimals) as strings.
        settledAtomic: bill.settled?.toString() ?? null, quotedAtomic: bill.offer?.amount?.toString() ?? null, scheme: bill.offer ? clean(bill.offer.scheme) : null,
        payer: bill.payer, payTo: bill.payTo === null ? null : clean(bill.payTo), resource: resource === null ? null : clean(resource, 2000),
        listing: listing === null ? { state: "not_checked" } : listing.state === "listed" ? { state: "listed", amountsAtomic: listing.amounts.map(String) } : listing,
        quoteSigned: signer.check !== null ? signer.check.status : signer.remark === null ? "not_signed" : "not_checked",
        notes, notChecked, sent, chainError: problem === null ? null : clean(problem),
      }, null, 2) + "\n");
      return code;
    }

    const rows: [string, string][] = [];
    if (bill.settled !== null) rows.push(["Charged", `${usdc(bill.settled)} USDC  (chain, read through ${hostOf(rpcUrl)})`]);
    if (bill.offer?.amount != null) rows.push(["Quoted", `${bill.offer.scheme === "upto" ? "up to " : ""}${usdc(bill.offer.amount)} USDC  (${fileName(v.quote)})`]);
    if (listed !== null) rows.push(["Listed", clean(listed, 400) + (listing === null ? "" : "  (Coinbase x402 listing)")]);
    if (resource !== null) rows.push(["For", `${clean(resource)}  (your quote)`]);
    if (signer.remark !== null) rows.push(["Signer", signer.remark]);
    if (bill.payTo !== null) rows.push(["Paid to", clean(bill.payTo)]);
    if (bill.payer !== null) rows.push(["Paid by", clean(bill.payer)]);
    if (settlement?.timeUnix != null) rows.push(["Date", isoTime(settlement.timeUnix)]);
    io.out(print({ headline: HEADLINE[bill.result === "pass" && above ? "warn" : bill.result !== "fail" || charge === "fail" ? bill.result : charge === "pass" ? "signature" : "signatureOnly"], rows, checks: bill.checks, notes, notChecked, sent }));
    return code;
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`twzrd: ${clean(e.message, 400)}\nRun "twzrd --help" for usage.\n`);
      return 2;
    }
    io.err(`twzrd: unexpected error: ${clean(e instanceof Error ? e.message : e, 400)}\n`);
    return 3;
  }
}
