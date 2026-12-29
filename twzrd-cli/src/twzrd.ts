// TWZRD's own receipts, checked by twzrd-receipt-verifier with the keys built into it. Nothing is sent.
import verifier from "twzrd-receipt-verifier";
import type { Status } from "./bill.js";
import { isRecord, type Json } from "./util.js";

export interface TwzrdVerdict {
  status: Status;
  detail: string;
  /** Such as "v7" or "cnft". */
  format: string;
  /** What the receipt states and its signature covers. */
  states: Json;
  /** Values the receipt carries that its signature does not cover. */
  unsigned: string[];
}

/** The TWZRD receipt in a saved answer, or null. */
export function findTwzrd(doc: unknown): Json | null {
  const r = isRecord(doc) && !("preimage" in doc) && !("anchor" in doc) && isRecord(doc["twzrd_receipt"]) ? doc["twzrd_receipt"] : doc;
  if (!isRecord(r)) return null;
  const domain = isRecord(r["preimage"]) ? r["preimage"]["domain"] : undefined;
  return verifier.isCnftReceipt(r) || (typeof domain === "string" && domain.startsWith("TWZRD:")) ? r : null;
}

const CNFT = ["tier_at_mint", "score_at_mint", "verified_tx", "behavior_proof", "minted_at"];

const int = (max: number) => (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const text = (v: unknown): boolean => typeof v === "string";
/**
 * How each signed value must be written. V5 and V6 hash numbers after rounding them and cutting them to size, so
 * 65603 or "67" in the file would pass for a signed 67. V7 checks this itself.
 */
const WRITTEN: Record<string, (v: unknown) => boolean> = {
  agent_id: text, payer: text, score: int(65535), attention_score: int(65535), confidence_bps: int(10_000), timestamp_unix: int(Number.MAX_SAFE_INTEGER),
  reputation_score: (v) => Number.isSafeInteger(v), reputation_confidence_bps: int(65535), reputation_feature_window_start_unix: int(Number.MAX_SAFE_INTEGER),
  reputation_score_version: text, reputation_data_quality: text,
};
/** The members of a receipt file that its check accounts for. Anything else beside them is not signed. V7 also fixes its own labels. */
const PARTS = { cnft: ["anchor", "wallet"], leaf: ["preimage", "leaf", "signature", "signing_pubkey", "key_id"], v7: ["kind", "version", "signing_alg"] };
/** Every version signs only the end of the payment's transaction ID. */
const TX_SIGNED = 32;

/** Splits what a genuine receipt says into what its signature covers and what it does not. */
function split(preimage: Json, version: string): Pick<TwzrdVerdict, "states" | "unsigned"> {
  const covered = new Set(version === "v7" ? Object.keys(preimage) : verifier.boundFieldNames(preimage, version === "v6"));
  const states: Json = {};
  const unsigned: string[] = [];
  for (const [k, v] of Object.entries(preimage)) {
    if (v === null || k === "version" || (k === "settlement_anchor" && version === "v7")) continue;
    if (k === "settlement_tx" && typeof v === "string" && /^\w+$/.test(v)) {
      states["settlement_tx_end"] = v.slice(-TX_SIGNED);
      if (v.length > TX_SIGNED) unsigned.push(`settlement_tx before its last ${TX_SIGNED} characters`);
    } else if (covered.has(k) && !k.startsWith("settlement_")) states[k] = v;
    else unsigned.push(k);
  }
  return { states, unsigned };
}

/** `testKey` stands in for TWZRD's keys in tests, which cannot sign as TWZRD. */
export function checkTwzrd(receipt: Json, file: string, testKey?: string): TwzrdVerdict {
  const cnft = verifier.isCnftReceipt(receipt);
  const out: TwzrdVerdict = { status: "unknown", detail: "", format: cnft ? "cnft" : "unknown", states: {}, unsigned: [] };
  const say = (status: Status, detail: string): TwzrdVerdict => {
    const parts = cnft ? PARTS.cnft : out.format === "v7" ? [...PARTS.leaf, ...PARTS.v7] : PARTS.leaf;
    return { ...out, status, detail, unsigned: [...out.unsigned, ...Object.keys(receipt).filter((k) => receipt[k] !== null && !parts.includes(k))] };
  };
  try {
    if (cnft) {
      const { wallet } = verifier.resolveWallet({ receipt, receiptPath: file });
      if (wallet === undefined) return say("unknown", "The signature was not checked: it covers the wallet's address, which this file leaves out. Name the file after the wallet, as WALLET.json.");
      const anchor = receipt["anchor"] as Json;
      out.states = { wallet, ...Object.fromEntries(CNFT.filter((k) => anchor[k] !== undefined).map((k) => [k, anchor[k]])) };
      out.unsigned = Object.keys(anchor).filter((k) => !CNFT.includes(k) && !["wallet", "signature", "verify_pubkey"].includes(k));
      return verifier.verifyCnft(receipt, testKey ?? verifier.DEFAULT_CNFT_PUBKEY, wallet).valid
        ? say("pass", "Unaltered, and signed with TWZRD's key.")
        : say("fail", "The signature does not match this text and wallet under TWZRD's key.");
    }
    const preimage = receipt["preimage"] as Json;
    if (!verifier.KNOWN_RECEIPT_DOMAINS.has(preimage["domain"] as string)) return say("unknown", "This is a kind of TWZRD receipt this version does not verify.");
    const r = verifier.verify(receipt, testKey ?? verifier.CURRENT_RECEIPT_PUBKEY);
    out.format = r.leaf_version ?? "unknown";
    if (!r.valid) return say("fail", `This is not a genuine TWZRD receipt: ${r.errors[0] ?? "the signature does not match"}.`);
    Object.assign(out, split(preimage, out.format));
    const odd = out.format === "v7" ? undefined : Object.keys(out.states).find((k) => WRITTEN[k]?.(out.states[k]) === false);
    if (odd !== undefined) return { ...say("fail", `The ${odd} in this file is not written the way it was signed, so it was changed.`), states: {} };
    return say("pass", "Unaltered where it is signed, and signed with TWZRD's key.");
  } catch {
    return say("unknown", "The signature was not checked: the receipt is malformed.");
  }
}
