import { Reservations } from "./reservations.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { nextPrev } from "./chain.js";
import type { BreakerTripRecord } from "./breakers.js";
import type { SpendWindow } from "./gate.js";
import type { ToolCallRecord } from "./tool-guard.js";

export interface LedgerLine {
  timestamp: string;
  model: string;
  requested_model?: string;
  served_model?: string | null;
  model_mismatch?: boolean;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number;
  reservation_id?: string;
  allowed: boolean;
  veto_reason: string | null;
  request_id: string | null;
  /**
   * How an allowed line was metered: "usage" from upstream, or
   * "held_estimate" when the call finished without usage (timeout,
   * unreachable upstream, a 2xx with no usage) and the pre-call hold stands.
   * Absent on vetoes and on lines written before 0.1.5.
   */
  metered?: "usage" | "held_estimate";
  /**
   * Set on the line for an MPP session-management call (a channel `close`, a
   * deposit `topUp`, or a request with no body and no credential), which ran
   * no inference and was forwarded without a hold. Its `cost_usd` is 0 and its
   * `model` is "(session-management)". Absent on every other line.
   */
  session_action?: "close" | "topUp" | "empty";
  /**
   * Set on the line that records a breaker trip (breakers.ts). An
   * upstream-failure trip gets a line of its own, with `model` "(breaker)",
   * `allowed` false, cost 0, `veto_reason` "upstream_failure_breaker" and
   * the `request_id` of the call whose failure tripped it. A request-rate
   * trip is the veto line of the request it refused. Absent on every other line.
   */
  breaker?: BreakerTripRecord;
  /**
   * Set on every line the tool-call guard writes (tool-guard.ts), all with
   * `model` "(tool)" and zero tokens: a settled paid tool call (`allowed`
   * true, `cost_usd` the bill or the held worst case), a refusal, or a trip.
   * Absent on every other line.
   */
  tool?: ToolCallRecord;
  /**
   * SHA-256 (hex) of the line before this one, or "genesis" (chain.ts).
   * Written by `append()`; a value the caller passes is ignored. Absent on
   * lines written before the chain existed.
   */
  prev?: string;
}

interface TimedSpend {
  atMs: number;
  totalTokens: number;
  costUsd: number;
}

// Lines older than this are ignored on rebuild; the in-memory window only
// ever needs the last day, with headroom for a long-downtime restart.
const REPLAY_MS = 48 * 3600 * 1000;
const RETAIN_MS = 48 * 3600 * 1000;

/** The ledger's real path, so a symlink or a different spelling is the same file. */
export function canonicalPath(ledgerPath: string, hops = 40): string {
  const abs = path.resolve(ledgerPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Not created yet: resolve what exists.
  }
  let dir: string;
  try {
    dir = fs.realpathSync(path.dirname(abs));
  } catch {
    return abs;
  }
  const entry = path.join(dir, path.basename(abs));
  try {
    // A symlink to a file that does not exist yet. Its target is the name the
    // first write creates, so it is the ledger's name now as well.
    if (hops > 0) return canonicalPath(path.resolve(dir, fs.readlinkSync(entry)), hops - 1);
  } catch {
    // Not a symlink.
  }
  return entry;
}

/** Append-only JSONL ledger (source of truth) + in-memory sliding windows.
 *
 * Multi-instance: every Ledger tracks its own byte offset into the file.
 * `refresh()` stats the file and reads only the bytes this instance has not
 * consumed yet — including bytes another running copy appended. Budget
 * decisions see every copy's spend without a restart. `window()` refreshes
 * automatically, so both the chat-completions gate and /healthz get fresh
 * windows on every read; callers do not have to remember.
 *
 * The kill switch file is deliberately outside this class.
 */
export class Ledger {
  private spends: TimedSpend[] = [];
  // Timestamps of allowed lines whose cost_usd is not a finite non-negative
  // number. They are still applied as before; unreadableCostLines() lets a
  // caller refuse to rely on totals that include them.
  private badCosts: number[] = [];
  private readonly holds: Reservations;
  // Incremental-read bookkeeping: bytes consumed from the file by this
  // instance, a trailing unterminated line held between refreshes, and the
  // stat snapshot the fast path uses to skip no-op reads.
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);
  private lastSize = 0;
  private lastMtimeMs = 0;
  private lastInode = 0;

  constructor(private readonly filePath: string) {
    // Beside the real file, so a process that names the ledger through a
    // symlink finds the holds of one that does not.
    this.holds = new Reservations(canonicalPath(filePath) + ".reservations");
  }

  /** Replay the last 48 h of the ledger to rebuild the windows. */
  load(): number {
    this.spends = [];
    this.badCosts = [];
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.lastSize = 0;
    this.lastMtimeMs = 0;
    this.lastInode = 0;
    this.holds.load();
    const lines = this.refresh(true);
    this.holds.finishReplay();
    return lines;
  }

  /**
   * Stat the file and ingest whatever bytes this instance has not seen yet.
   * When nothing changed, this costs one stat and no read. Returns the number
   * of allowed lines applied.
   *
   * Torn tail: a chunk ending mid-line is held until the rest of the line
   * arrives, so a torn write never crashes a refresh nor half-counts. A file
   * that was truncated or replaced (new inode) resets the baseline and is
   * re-read from the start; the 48 h retention window keeps that cheap.
   */
  refresh(force: boolean = false): number {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.filePath);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return 0;
      throw err;
    }
    if (st.ino !== this.lastInode) {
      // Rotation: start over against the new file.
      this.offset = 0;
      this.pending = Buffer.alloc(0);
      this.spends = [];
      this.badCosts = [];
      this.lastInode = st.ino;
    }
    if (st.size < this.offset) {
      // Truncated: same reset.
      this.offset = 0;
      this.pending = Buffer.alloc(0);
      this.spends = [];
      this.badCosts = [];
    }
    if (!force && st.size === this.lastSize && st.mtimeMs === this.lastMtimeMs) {
      return 0;
    }
    const fh = fs.openSync(this.filePath, "r");
    try {
      const len = st.size - this.offset;
      if (len <= 0) {
        this.lastSize = st.size;
        this.lastMtimeMs = st.mtimeMs;
        return 0;
      }
      const buf = Buffer.alloc(len);
      const bytesRead = fs.readSync(fh, buf, 0, len, this.offset);
      const applied = this.ingest(buf.subarray(0, bytesRead));
      this.offset += bytesRead;
      this.lastSize = this.offset;
      this.lastMtimeMs = st.mtimeMs;
      return applied;
    } finally {
      fs.closeSync(fh);
    }
  }

  /** Apply complete lines from a byte chunk, holding any unterminated tail. */
  private ingest(chunk: Buffer): number {
    const data = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const cut = data.lastIndexOf(0x0a); // last newline
    const consumable = cut >= 0 ? data.subarray(0, cut) : Buffer.alloc(0);
    this.pending = cut >= 0 ? Buffer.from(data.subarray(cut + 1)) : Buffer.from(data);
    const cutoff = Date.now() - REPLAY_MS;
    let applied = 0;
    for (const raw of consumable.toString("utf8").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      let parsed: LedgerLine;
      try {
        parsed = JSON.parse(line) as LedgerLine;
      } catch {
        continue; // A torn write must never break a refresh.
      }
      if (!parsed.allowed) continue; // Vetoed calls cost nothing.
      if (parsed.reservation_id) this.holds.close(parsed.reservation_id, true);
      const atMs = Date.parse(parsed.timestamp);
      if (!Number.isFinite(atMs) || atMs < cutoff) continue;
      const cost = parsed.cost_usd;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) this.badCosts.push(atMs);
      this.spends.push({
        atMs,
        totalTokens: parsed.total_tokens ?? 0,
        costUsd: parsed.cost_usd ?? 0,
      });
      applied++;
    }
    // Bound memory: drop anything older than the replay horizon.
    if (this.spends.length > 10000) {
      this.spends = this.spends.filter((s) => s.atMs >= Date.now() - RETAIN_MS);
      this.badCosts = this.badCosts.filter((atMs) => atMs >= Date.now() - RETAIN_MS);
    }
    return applied;
  }

  window(nowMs: number = Date.now()): SpendWindow {
    this.holds.dropClosedElsewhere(); // Before refresh(): see its comment.
    this.refresh();
    let minuteTokens = 0;
    let hourUsd = 0;
    let dayUsd = 0;
    for (const s of [...this.spends, ...this.holds.values()]) {
      // An open tool hold never ages. A hold stamped after `nowMs` (the clock
      // stepped back) is still an open call, so it counts as new.
      const age = "tool" in s ? (s.tool ? 0 : Math.max(0, nowMs - s.atMs)) : nowMs - s.atMs;
      if (age < 0) continue;
      if (age < 24 * 3600 * 1000) {
        dayUsd += s.costUsd;
        if (age < 3600 * 1000) {
          hourUsd += s.costUsd;
          if (age < 60 * 1000) minuteTokens += s.totalTokens;
        }
      }
    }
    return { minuteTokens, hourUsd, dayUsd };
  }

  /**
   * How many allowed lines in the last 24 h carry a cost_usd that is not a
   * finite non-negative number (a string, null, NaN, a negative). Such a
   * line makes the window totals unreliable: a negative one can cancel real
   * spend while the total still looks valid.
   */
  unreadableCostLines(nowMs: number = Date.now()): number {
    this.refresh();
    let count = 0;
    for (const atMs of this.badCosts) {
      const age = nowMs - atMs;
      if (age >= 0 && age < 24 * 3600 * 1000) count++;
    }
    return count;
  }

  /** Reserve an in-flight estimate. Synchronous: call it in the same turn as the gate check. */
  hold(
    totalTokens: number,
    costUsd: number,
    atMs: number = Date.now(),
    tool = false,
    what: { name?: string; requestId?: string | null } = {},
  ): number {
    return this.holds.hold({ ...what, atMs, totalTokens, costUsd, tool });
  }

  /** Open tool holds made by another process, or by an earlier run of this one. */
  toolsLeftOpen(): { count: number; costUsd: number } {
    return this.holds.toolsLeftOpen();
  }

  release(id: number): void {
    this.holds.close(this.holds.key(id), false);
  }

  settle(id: number, line: LedgerLine): void {
    const key = this.holds.key(id);
    // The hold carries the bill if the append fails or the process dies before
    // it. When the hold cannot be rewritten the ledger still may be, so a
    // failure here must not keep the bill off it.
    try {
      this.holds.raise(id, line.cost_usd);
    } catch {
      // Raised in memory all the same, and shown by reservationStats().
    }
    this.append({ ...line, reservation_id: key });
    this.holds.close(key, true);
  }

  inFlight(): number {
    return this.holds.stats().in_flight;
  }

  reservationStats() {
    return this.holds.stats();
  }

  // True from an append that threw until the next one that completes.
  private appendFailed = false;

  /** True when the most recent append threw: the ledger may not be recording spend. */
  appendFailing(): boolean {
    return this.appendFailed;
  }

  append(line: LedgerLine): void {
    try {
      this.appendLine(line);
      this.appendFailed = false;
    } catch (err) {
      this.appendFailed = true;
      throw err;
    }
  }

  private appendLine(line: LedgerLine): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    // Read the current last line and append on the same O_APPEND descriptor,
    // so a row a peer copy wrote a moment ago is the one this row commits to
    // (chain.ts). The caller never chooses `prev`.
    const fd = fs.openSync(this.filePath, "a+");
    try {
      // End a torn last line first. A write cut short (a full disk, a crash)
      // leaves bytes with no newline; a row appended straight after them
      // would be part of one unparseable line that no reader counts.
      const size = fs.fstatSync(fd).size;
      if (size > 0) {
        const last = Buffer.alloc(1);
        if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) fs.writeSync(fd, "\n");
      }
      const { prev: _callerPrev, ...fields } = line;
      const buf = Buffer.from(JSON.stringify({ ...fields, prev: nextPrev(fd) }) + "\n", "utf8");
      let written = 0;
      while (written < buf.length) written += fs.writeSync(fd, buf, written, buf.length - written);
    } finally {
      fs.closeSync(fd);
    }
    // The hold check reads spend from window(), which refreshes from the
    // file. The append path deliberately does NOT cache appended bytes or
    // move the read cursor: the cursor advances only in refresh(), by the
    // bytes it parsed there. Anything a peer appended before or after this
    // write is ingested exactly once, in file order, on the next check.
    // (A cursor advanced by "whatever the file size was at the next stat"
    // after our own write absorbs that peer line without parsing it.)
  }
}
