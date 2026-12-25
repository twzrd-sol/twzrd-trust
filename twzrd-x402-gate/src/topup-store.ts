/**
 * Durable record of credit top-ups: one small JSON file per account.
 *
 * The rule this file exists to keep: a purchase is written down as "paying"
 * BEFORE anything is signed. If the process dies, the reply is lost, or a
 * second process starts, the record is still there and nothing signs again.
 *
 * Every change is a read, edit and atomic replace under a cross-process lock.
 * A file that does not parse is refused, never read as "no purchases".
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { runLocked } from "./spend-ledger-file.js";

/**
 * - `quoted`: nothing has been signed. Safe to retry or to leave.
 * - `paying`: signing was started. Money may have moved, so nothing signs again.
 * - `needs_human`: money may have moved and the seller cannot confirm it.
 * - `credited`: the seller reports the credits on the account.
 * - `closed_paid` / `closed_not_paid`: a person checked and closed it.
 */
export type TopupStatus = "quoted" | "paying" | "needs_human" | "credited" | "closed_paid" | "closed_not_paid";

export type TopupRecord = {
  purchase: string;
  creditsUsd: string;
  /** Sent to the seller. The same value for the life of the purchase once anything is signed. */
  idempotencyKey: string;
  /** When the seller first saw the key. It forgets a key a day after that. */
  keyFirstUsedAt: number;
  status: TopupStatus;
  createdAt: number;
  /** Set together, before signing. A purchase put back to "quoted" keeps its last quoted total. */
  signingAt?: number;
  totalMicro?: string;
  /** A recovered payment with no quote or seller total reserves the cap until confirmed. */
  provisionalTotal?: true;
  /** Highest conflicting seller total. Keep the original quote intact for reconciliation. */
  disputedTotalMicro?: string;
  challengeId?: string;
  /** After this the signed payment is no longer valid. */
  challengeExpiresAt?: number;
  /** The wallet handed back a credential. Unset means its request may still be open. */
  walletReturnedAt?: number;
  /** Written just before the paid request leaves. Unset means this module sent no payment. */
  sentAt?: number;
  recipient?: string;
  asset?: string;
  network?: string;
  decisionId?: string;
  /** The seller's id for the purchase, once known. */
  purchaseId?: string;
  sellerStatus?: string;
  /** The seller has said, at least once, that it saw a payment for this purchase. */
  sellerSawPaymentAt?: number;
  /** Transaction hash or payment id from the seller's receipt. */
  paymentReference?: string;
  reason?: string;
  note?: string;
  updatedAt: number;
};

export type TopupErrorCode =
  | "INVALID_REQUEST"
  | "STATE_UNREADABLE"
  | "PURCHASE_NAME_REUSED"
  | "EARLIER_TOPUP_UNRESOLVED"
  | "QUOTE_FAILED"
  | "QUOTE_CHANGED"
  | "NO_SUPPORTED_OFFER"
  | "OVER_PURCHASE_CAP"
  | "OVER_DAILY_CAP"
  | "BLOCKED"
  | "NOT_SIGNED"
  | "UNKNOWN_PURCHASE"
  | "TOO_EARLY_TO_CLOSE"
  | "WALLET_NOT_ANSWERED"
  | "SELLER_SAW_PAYMENT"
  | "RECORD_UNAVAILABLE";

export class TopupError extends Error {
  readonly code: TopupErrorCode;
  /** True when money may already have moved. Never answer it with another payment. */
  readonly mayHavePaid: boolean;
  /** The purchase that may have been paid, when one is known. */
  readonly purchase?: string;
  constructor(code: TopupErrorCode, message: string, detail?: { mayHavePaid?: boolean; purchase?: string; cause?: unknown }) {
    super(`[twzrd] ${message}`, detail?.cause === undefined ? undefined : { cause: detail.cause });
    this.name = "TopupError";
    this.code = code;
    this.mayHavePaid = detail?.mayHavePaid ?? false;
    if (detail?.purchase) this.purchase = detail.purchase;
  }
}

const STATUSES: ReadonlySet<string> = new Set(["quoted", "paying", "needs_human", "credited", "closed_paid", "closed_not_paid"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function assertTopupName(label: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || !NAME.test(value)) {
    throw new TopupError("INVALID_REQUEST", `${label} must be 1 to 100 letters, digits, dots, dashes or underscores`);
  }
}

/** True while a purchase stops the account from signing another one. */
export function isUnresolved(record: TopupRecord): boolean {
  return record.status === "paying" || record.status === "needs_human";
}

/** Home-based, not relative to the working directory: an agent restarted elsewhere must still see its purchases. */
export function defaultTopupDir(): string {
  const named = process.env.TWZRD_TOPUP_DIR?.trim();
  if (named) return named;
  if (!isAbsolute(homedir())) throw new TopupError("INVALID_REQUEST", "there is no usable home directory; set TWZRD_TOPUP_DIR");
  return join(homedir(), ".twzrd", "topups");
}

/**
 * The record directory, absolute. A blank one, e.g. from an unset variable, would
 * mean the current directory: started elsewhere, the same purchase would be paid again.
 */
export function topupDir(dir?: string | null): string {
  if (dir != null && (typeof dir !== "string" || dir.trim() === "")) {
    throw new TopupError("INVALID_REQUEST", "the record directory is blank; give a path, or leave it out for the default. If this worked before, the records are in the directory it was started from: give that path");
  }
  return resolve(dir ?? defaultTopupDir());
}

function parse(raw: string, file: string): TopupRecord[] {
  const bad = (): never => {
    throw new TopupError("STATE_UNREADABLE", `the top-up record ${file} is damaged; refusing to pay until a person restores or checks it`, { mayHavePaid: true });
  };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return bad(); }
  const body = value as { v?: unknown; purchases?: unknown } | null;
  if (!body || typeof body !== "object" || body.v !== 1 || !Array.isArray(body.purchases)) return bad();
  const seen = new Set<string>();
  for (const entry of body.purchases as Array<Partial<TopupRecord> | null>) {
    if (
      !entry || typeof entry !== "object" ||
      typeof entry.purchase !== "string" || !NAME.test(entry.purchase) || seen.has(entry.purchase) ||
      typeof entry.creditsUsd !== "string" || typeof entry.idempotencyKey !== "string" || !entry.idempotencyKey ||
      typeof entry.status !== "string" || !STATUSES.has(entry.status) ||
      !Number.isFinite(entry.createdAt) || !Number.isFinite(entry.updatedAt) || !Number.isFinite(entry.keyFirstUsedAt)
    ) return bad();
    // Anything past `quoted` must say when and how much, or the daily cap would miss it.
    if (entry.status !== "quoted" && (!Number.isFinite(entry.signingAt) || typeof entry.totalMicro !== "string" || !/^\d+$/.test(entry.totalMicro))) return bad();
    if (entry.disputedTotalMicro !== undefined && (typeof entry.disputedTotalMicro !== "string" || !/^\d+$/.test(entry.disputedTotalMicro))) return bad();
    if (entry.provisionalTotal !== undefined && (entry.provisionalTotal !== true || entry.challengeId !== undefined || entry.sentAt !== undefined)) return bad();
    for (const time of [entry.challengeExpiresAt, entry.walletReturnedAt, entry.sentAt, entry.sellerSawPaymentAt]) if (time !== undefined && !Number.isFinite(time)) return bad();
    seen.add(entry.purchase);
  }
  return body.purchases as TopupRecord[];
}

function replaceFile(file: string, dir: string, text: string): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      const bytes = Buffer.from(text);
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* never created, or already renamed */ }
    throw err;
  }
  // The rename itself must survive a power cut. Not every platform can sync a directory.
  try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* unsupported here */ }
}

export type TopupStore = {
  file: string;
  /** A snapshot. Replacement is atomic, so no lock is needed to read. */
  read(): TopupRecord[];
  /** Edit under the lock. The change is on disk when this resolves; if `edit` throws, nothing is written. */
  update<T>(edit: (purchases: TopupRecord[]) => T): Promise<T>;
};

export function openTopupStore(options: { dir?: string; account?: string } = {}): TopupStore {
  const account = options.account ?? "default";
  assertTopupName("account", account);
  const dir = topupDir(options.dir);
  const file = join(dir, `${account}.json`);
  const read = (): TopupRecord[] => {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new TopupError("RECORD_UNAVAILABLE", `the top-up record ${file} could not be read; an earlier top-up may already have been paid`, { mayHavePaid: true, cause: err });
    }
    return parse(raw, file);
  };
  return {
    file,
    read,
    async update(edit) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return runLocked(`${file}.lock`, () => {
        const purchases = read();
        const result = edit(purchases);
        replaceFile(file, dir, `${JSON.stringify({ v: 1, purchases }, null, 2)}\n`);
        return result;
      });
    },
  };
}

/**
 * Every error a caller sees passes through here, so `mayHavePaid` is right
 * whatever failed. It is true while any purchase on the account is unresolved,
 * when the record cannot be read to find out, and whenever `step` had named a
 * purchase in `at` as possibly signed, even if its record has since vanished.
 */
export async function withPaidWarning<T>(store: TopupStore, step: (at: { signing?: string }) => Promise<T>): Promise<T> {
  const at: { signing?: string } = {};
  try { return await step(at); }
  catch (err) {
    if (err instanceof TopupError && err.mayHavePaid) throw err;
    let suspect = at.signing;
    let unreadable = false;
    try { suspect ??= store.read().find(isUnresolved)?.purchase; } catch { unreadable = true; }
    if (err instanceof TopupError && !suspect && !unreadable) throw err;
    const what = err instanceof TopupError ? err.message.replace("[twzrd] ", "") : "the top-up record could not be read or changed";
    const warning = suspect ? `. Top-up ${suspect} may already have been paid; check it, and do not buy it another way`
      : unreadable ? ". An earlier top-up may already have been paid; do not buy it another way" : "";
    throw new TopupError(err instanceof TopupError ? err.code : "RECORD_UNAVAILABLE", what + warning, { mayHavePaid: Boolean(suspect) || unreadable, purchase: suspect, cause: err });
  }
}
