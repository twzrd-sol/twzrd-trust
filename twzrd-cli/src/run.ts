import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { judge, type Bill } from "./bill.js";
import { DEFAULT_RPC, networkOf, readBase, readSolana, rpcOver } from "./chain.js";
import { allowedUrl, hostOf, NetError } from "./http.js";
import { LISTING_URL, readListing, type Listing } from "./listing.js";
import { parseQuote, QuoteError, type Quote } from "./quote.js";
import { clean, usdc } from "./util.js";

export const VERSION = "0.1.0";
const MAX_QUOTE_BYTES = 1024 * 1024;

const HELP = `twzrd ${VERSION}

  twzrd check bill --tx ID --quote FILE

Compares what an x402 payment really cost, read from the chain, with what the
seller quoted. Reads only: it never asks for a wallet or a key and never pays.

  --tx ID         the payment's transaction: 0x... on Base, a signature on Solana
  --quote FILE    the seller's 402 response as you saved it: the JSON body, the
                  PAYMENT-REQUIRED header, or the output of curl -i. "-" reads stdin
  --payer ADDR    your wallet, when several wallets paid in one transaction
  --rpc URL       your own RPC server (default: the public one for the network)
  --no-listing    do not look up the seller's public listed price
  --json          machine-readable output

Exit code: 0 the charge matches the quote, 1 it does not, 2 wrong usage,
3 could not be fully checked.

Sent out: the transaction ID goes to the RPC server. The seller's address goes to
Coinbase's public x402 listing, unless you use --no-listing. Nothing goes to TWZRD.
`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  stdin: () => string;
  /** Reads the public listing; replaced in tests. */
  getListing?: (url: string) => Promise<unknown>;
}

class Usage extends Error {}

function options(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tx: { type: "string" }, quote: { type: "string" }, payer: { type: "string" }, rpc: { type: "string" },
        "no-listing": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
      },
    });
  } catch (e) {
    throw new Usage(e instanceof Error ? e.message : "bad arguments");
  }
}

function readQuote(file: string, io: Io): Quote {
  let text: string;
  try {
    if (file !== "-" && statSync(file).size > MAX_QUOTE_BYTES) throw new Usage("the quote file is larger than 1 MB");
    text = file === "-" ? io.stdin() : readFileSync(file, "utf8");
  } catch (e) {
    if (e instanceof Usage) throw e;
    throw new Usage(`cannot read the quote file ${file}`);
  }
  try {
    return parseQuote(text);
  } catch (e) {
    if (e instanceof QuoteError) throw new Usage(e.message);
    throw e;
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
  incomplete: "INCOMPLETE  This bill could not be fully checked.",
};
const EXIT = { pass: 0, fail: 1, incomplete: 3 };

/** Returns the exit code. Never throws. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    const { values: v, positionals: p } = options(argv);
    if (v.version) return io.out(VERSION + "\n"), 0;
    if (v.help || (argv.length === 0)) return io.out(HELP), 0;
    if (p.length !== 2 || p[0] !== "check" || p[1] !== "bill") throw new Usage('the only command is "check bill"');
    if (v.tx === undefined || v.quote === undefined) throw new Usage("check bill needs --tx and --quote");
    const network = networkOf(v.tx);
    if (network === null) throw new Usage("--tx is neither a Base transaction hash nor a Solana signature");
    if (v.payer !== undefined && !(network === "base" ? /^0x[0-9a-fA-F]{40}$/ : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/).test(v.payer)) throw new Usage(`--payer is not a ${network} address`);
    const rpcUrl = v.rpc ?? DEFAULT_RPC[network];
    if (!allowedUrl(rpcUrl)) throw new Usage("--rpc must be an https URL, or http on this machine");
    const quote = readQuote(v.quote, io);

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

    let listing: Listing | null = null;
    let listingWhy: string | null = null;
    const sent = [`the transaction ID to ${hostOf(rpcUrl)}`];
    if (bill.settled !== null && bill.payTo !== null) {
      if (v["no-listing"]) listingWhy = "you used --no-listing";
      else if (quote.resource === null) listingWhy = "the quote names no URL";
      else {
        sent.push(`the seller's address to ${hostOf(LISTING_URL)}`);
        try {
          listing = await readListing(quote.resource, bill.payTo, network, bill.offer?.scheme ?? "exact", io.getListing);
        } catch (e) {
          if (!(e instanceof NetError)) throw e;
          listingWhy = e.message;
        }
      }
    }
    const listed = listingLine(bill, listing, listingWhy);
    const above = aboveListing(bill, listing);
    const notes = quote.headerBodyDiffer ? ["The 402's PAYMENT-REQUIRED header and its body quote different terms. The header was used."] : [];
    const notChecked = ["whether the seller delivered what you bought", quote.dateUnix === null ? "when your quote was issued: it has no date, and if you saved it after paying, the seller may have changed it since" : "the date on your quote, which comes from the seller's server and is not signed"];
    const code = EXIT[bill.result];

    if (v.json) {
      io.out(JSON.stringify({
        schema: "twzrd.check-bill.v0", result: bill.result, exitCode: code, network, transaction: v.tx,
        settledAtUnix: settlement?.timeUnix ?? null, quoteDatedUnix: quote.dateUnix, aboveListedPrice: listing?.state === "listed" ? above : null,
        checks: bill.checks.map((c) => ({ ...c, detail: clean(c.detail, 1000) })),
        // Atomic USDC (6 decimals) as strings.
        settledAtomic: bill.settled?.toString() ?? null, quotedAtomic: bill.offer?.amount?.toString() ?? null, scheme: bill.offer ? clean(bill.offer.scheme) : null,
        payer: bill.payer, payTo: bill.payTo === null ? null : clean(bill.payTo), resource: quote.resource === null ? null : clean(quote.resource, 2000),
        listing: listing === null ? { state: "not_checked" } : listing.state === "listed" ? { state: "listed", amountsAtomic: listing.amounts.map(String) } : listing,
        notes, notChecked, sent, chainError: problem === null ? null : clean(problem),
      }, null, 2) + "\n");
      return code;
    }

    const rows: [string, string][] = [];
    if (bill.settled !== null) rows.push(["Charged", `${usdc(bill.settled)} USDC  (chain, read through ${hostOf(rpcUrl)})`]);
    if (bill.offer?.amount != null) rows.push(["Quoted", `${bill.offer.scheme === "upto" ? "up to " : ""}${usdc(bill.offer.amount)} USDC  (${v.quote === "-" ? "stdin" : clean(basename(v.quote))})`]);
    if (listed !== null) rows.push(["Listed", clean(listed, 400) + (listing === null ? "" : "  (Coinbase x402 listing)")]);
    if (quote.resource !== null) rows.push(["For", `${clean(quote.resource)}  (your quote)`]);
    if (bill.payTo !== null) rows.push(["Paid to", clean(bill.payTo)]);
    if (bill.payer !== null) rows.push(["Paid by", clean(bill.payer)]);
    if (settlement?.timeUnix != null) rows.push(["Date", new Date(settlement.timeUnix * 1000).toISOString().replace(".000Z", "Z")]);
    const mark = { pass: "ok  ", fail: "FAIL", unknown: "?   " };
    io.out([
      HEADLINE[bill.result === "pass" && above ? "warn" : bill.result], "",
      ...rows.map(([k, t]) => `  ${k.padEnd(9)}${t}`), ...(rows.length ? [""] : []),
      ...bill.checks.map((c) => `  ${mark[c.status]}  ${clean(c.detail, 1000)}`),
      ...notes.map((n) => `  note  ${n}`), "",
      `  Not checked: ${notChecked.join("; ")}.`,
      `  Sent: ${sent.join("; ")}.`, "",
    ].join("\n"));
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
