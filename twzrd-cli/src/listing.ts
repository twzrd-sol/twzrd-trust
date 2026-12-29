import { getJson } from "./http.js";
import { fromJson, USDC, type Network } from "./quote.js";
import { isRecord, sameAddress } from "./util.js";

export const LISTING_URL = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/merchant";
const PAGE = 100;
const MAX_PAGES = 5;

export type Listing = { state: "listed"; amounts: bigint[] } | { state: "not_listed" } | { state: "partial" };

/** Same page, ignoring the query, the fragment and a trailing slash. */
function samePage(a: string, b: string): boolean {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    return x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

/** Today's public listed price for this seller's URL. Only the seller's address is sent. */
export async function readListing(resource: string, payTo: string, network: Network, scheme: string, get: (url: string) => Promise<unknown> = getJson): Promise<Listing> {
  const amounts = new Set<bigint>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await get(`${LISTING_URL}?payTo=${encodeURIComponent(payTo)}&limit=${PAGE}&offset=${page * PAGE}`);
    const items = isRecord(r) && Array.isArray(r["resources"]) ? r["resources"] : null;
    if (items === null) return { state: "partial" };
    for (const item of items) {
      if (!isRecord(item) || typeof item["resource"] !== "string" || !samePage(item["resource"], resource)) continue;
      try {
        for (const o of fromJson(item).offers) {
          if (o.network === network && o.scheme === scheme && o.amount !== null && sameAddress(o.payTo, payTo) && sameAddress(o.asset, USDC[network])) amounts.add(o.amount);
        }
      } catch {
        // A listing entry that cannot be read is not a price.
      }
    }
    if (items.length < PAGE) return amounts.size > 0 ? { state: "listed", amounts: [...amounts].sort((a, b) => (a < b ? -1 : 1)) } : { state: "not_listed" };
  }
  return amounts.size > 0 ? { state: "listed", amounts: [...amounts].sort((a, b) => (a < b ? -1 : 1)) } : { state: "partial" };
}
