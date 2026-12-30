import type { Settlement } from "./chain.js";
import { USDC, type Network, type Offer, type Quote } from "./quote.js";
import { sameAddress, usdc } from "./util.js";

export type Status = "pass" | "fail" | "unknown";
export interface Check {
  id: "transaction" | "quote" | "seller" | "amount" | "wallet" | "signature";
  status: Status;
  detail: string;
}
export interface Bill {
  result: "pass" | "fail" | "incomplete";
  checks: Check[];
  /** What the transaction paid the quoted seller; null when that could not be established. */
  settled: bigint | null;
  payer: string | null;
  payTo: string | null;
  /** The offer the payment was judged against. */
  offer: Offer | null;
}

const CHAIN: Record<Network, string> = { base: "Base", solana: "Solana" };
/** Clocks differ a little; a quote this close to the payment still counts as earlier. */
const CLOCK_SLACK_SECONDS = 120;
const sum = (list: { amount: bigint }[]): bigint => list.reduce((n, t) => n + t.amount, 0n);
const day = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const unique = (list: string[]): string[] => [...new Set(list)];

/**
 * Compares one settled transaction with the quote. Pure. Anything that cannot be told from the
 * two inputs is "unknown", which makes the bill incomplete, never a pass.
 */
export function judge(quote: Quote, s: Settlement, network: Network, onlyPayer?: string): Bill {
  const checks: Check[] = [];
  const bill: Bill = { result: "incomplete", checks, settled: null, payer: null, payTo: null, offer: null };
  const add = (id: Check["id"], status: Status, detail: string) => void checks.push({ id, status, detail });
  const done = (): Bill => {
    const has = (x: Status) => checks.some((c) => c.status === x);
    bill.result = has("fail") ? "fail" : has("unknown") || checks.length < 4 ? "incomplete" : "pass";
    return bill;
  };

  if (s.state === "not_found") {
    add("transaction", "unknown", `${CHAIN[network]} has no such transaction. It may be too new, on another network, or no longer kept by this RPC server.`);
    return done();
  }
  if (s.state === "failed") {
    add("transaction", "fail", "The transaction failed on chain, so no USDC moved. This bill was not paid by it.");
    return done();
  }
  if (s.state === "final") add("transaction", "pass", `Settled and final on ${CHAIN[network]}.`);
  else add("transaction", "unknown", `Seen on ${CHAIN[network]} but not final yet. Run this again in about 20 minutes.`);

  const offers = quote.offers.filter((o) => o.network === network && sameAddress(o.asset, USDC[network]));
  // A quote fetched after paying shows the seller's later terms. It can prove neither a match nor a mismatch.
  const late = quote.dateUnix !== null && s.timeUnix !== null && quote.dateUnix > s.timeUnix + CLOCK_SLACK_SECONDS;
  const mismatch: Status = late ? "unknown" : "fail";
  if (late) add("quote", "unknown", `This quote is dated ${day(quote.dateUnix!)}, after the payment (${day(s.timeUnix!)}). It shows the seller's terms on that later date, not what you were quoted.`);
  if (offers.length === 0) {
    add("seller", "unknown", `The quote has no USDC offer on ${CHAIN[network]}, so there is nothing to compare this payment with.`);
    return done();
  }
  // Only money crossing wallets can pay a seller. Keep the original events for authorization counts below.
  const between = s.transfers.filter((t) => !sameAddress(t.from, t.to));
  const moved = between.some((t) => t.amount > 0n) ? between.filter((t) => t.amount > 0n) : between;
  if (moved.length === 0) {
    add("seller", "fail", "No USDC moved between wallets in this transaction.");
    return done();
  }

  const mine = onlyPayer === undefined ? moved : moved.filter((t) => sameAddress(t.from, onlyPayer));
  const goesTo = (payTo: string) => (t: Settlement["transfers"][number]) => sameAddress(t.to, payTo) || t.toAccount === payTo;
  const toSeller = (t: Settlement["transfers"][number]) => offers.some((o) => goesTo(o.payTo)(t));
  const payments = mine.filter(toSeller);
  const payers = unique(mine.map((t) => t.from));
  if (payments.length === 0) {
    if (payers.length > 1) {
      add("seller", "unknown", "Several wallets paid in this transaction and none paid the quoted seller. Name yours with --payer.");
    } else if (payers.length === 0) {
      // A router can take ether or another token and pay the seller in USDC, and an owner can name themselves for a smart wallet.
      const paid = moved.some((t) => t.amount > 0n && toSeller(t));
      add("seller", paid ? "unknown" : mismatch, `The wallet given with --payer sent no USDC in this transaction${paid ? ", and another wallet paid the seller. That wallet may have paid for you; the chain does not say." : ", and none went to the quoted seller."}`);
    } else if (moved.some(toSeller)) {
      bill.payer = payers[0]!;
      add("seller", "unknown", `This wallet sent ${usdc(sum(mine))} USDC, and another wallet paid the seller in the same transaction. The money may have been passed on; the chain does not say.`);
    } else {
      bill.payer = payers[0]!;
      const others = unique(mine.map((t) => t.to));
      add("seller", mismatch, `${usdc(sum(mine))} USDC went to ${others.join(", ")}, not to the quoted ${unique(offers.map((o) => o.payTo)).join(" or ")}. Check that this transaction belongs to this quote.`);
    }
    return done();
  }
  if (payments.length > 1) {
    const several = unique(payments.map((t) => t.from)).length > 1;
    add("seller", "unknown", several
      ? "Several wallets paid this seller in one transaction. Name yours with --payer."
      : `This wallet paid the seller ${payments.length} times in one transaction (${payments.map((t) => usdc(t.amount)).join(" + ")} USDC). That can be several purchases settled together or one charged twice; the chain does not say which.`);
    return done();
  }

  const payment = payments[0]!;
  const candidates = offers.filter((o) => goesTo(o.payTo)(payment));
  bill.payer = payment.from;
  bill.settled = payment.amount;
  add("seller", "pass", "Paid to the address in the quote.");

  // A wallet that was handed USDC and then paid may only have passed on someone else's money. A refund from the seller is not that.
  const credits = moved.filter((t) => sameAddress(t.to, payment.from));
  const handed = onlyPayer === undefined ? credits.filter((t) => !sameAddress(t.from, payment.to)) : [];

  const meets = (o: Offer) => o.amount !== null && ((o.scheme === "exact" && payment.amount === o.amount) || (o.scheme === "upto" && payment.amount <= o.amount));
  const match = candidates.find(meets);
  const readable = (o: Offer) => o.amount !== null && (o.scheme === "exact" || o.scheme === "upto");
  if (match) {
    bill.offer = match;
    add("amount", "pass", match.scheme === "exact" ? "Charged exactly what was quoted." : `Charged within the quoted maximum of ${usdc(match.amount!)} USDC.`);
  } else if (!candidates.every(readable)) {
    add("amount", "unknown", "The quote uses a payment scheme or amount this tool cannot compare with a single transaction.");
  } else {
    // The highest amount quoted: a charge above it is above every offer.
    const top = candidates.reduce((a, b) => (b.amount! > a.amount! ? b : a));
    bill.offer = top;
    const gap = payment.amount - top.amount!;
    add("amount", handed.length > 0 ? "unknown" : mismatch, gap > 0n
      ? `Charged ${usdc(gap)} USDC more than quoted.`
      : candidates.length === 1 ? `Charged ${usdc(-gap)} USDC less than quoted.` : "The charge matches none of the amounts quoted.");
  }

  // A Solana quote may name both the owner's wallet and its token account at different prices.
  bill.payTo = bill.offer?.payTo ?? candidates[0]!.payTo;

  // Money coming in never offsets money going out. Zero and same-wallet transfers can each use up an authorization.
  const outgoing = s.transfers.filter((t) => sameAddress(t.from, payment.from));
  const extra = outgoing.filter((t) => t !== payment && t.amount > 0n && !sameAddress(t.to, payment.from));
  const incoming = sum(credits);
  const back = incoming > 0n ? ` ${usdc(incoming)} USDC also came in.` : "";
  // Each signed authorization moves USDC once, so as many as there are transfers cover them all.
  const signed = s.authorizers.filter((a) => sameAddress(a, payment.from)).length;
  if (handed.length > 0) add("wallet", "unknown", `The wallet that paid the seller also received ${usdc(sum(handed))} USDC from ${unique(handed.map((t) => t.from)).join(", ")} in this transaction, so it may have passed on a payment.${extra.length === 0 ? "" : ` It also sent ${usdc(sum(extra))} USDC elsewhere.`} Name your own wallet with --payer.`);
  else if (extra.length === 0) add("wallet", "pass", `No other USDC left the paying wallet in this transaction.${back}`);
  else if (signed >= outgoing.length) add("wallet", "pass", `${usdc(sum(extra))} USDC more left the paying wallet, under ${extra.length} other payment authorization(s) it signed.${back}`);
  else add("wallet", "unknown", `${usdc(sum(extra))} USDC more left the paying wallet in the same transaction, to ${unique(extra.map((t) => t.to)).join(", ")}. The quote does not explain it.${back}`);
  return done();
}
