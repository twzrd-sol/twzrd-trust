import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

interface Reservation {
  atMs: number;
  totalTokens: number;
  costUsd: number;
  tool: boolean;
  /** For the person who finds the file: which tool, and the caller's own id. */
  name?: string;
  requestId?: string | null;
}

// Only files this class wrote. A stray file (one a copy tool or an editor
// left) is not a hold, and must not stop startup.
const HOLD_FILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

function check(r: Reservation): void {
  if (!Number.isFinite(r.atMs) || !Number.isFinite(r.costUsd) || r.costUsd < 0 ||
      !Number.isFinite(r.totalTokens) || r.totalTokens < 0 || typeof r.tool !== "boolean") {
    throw new Error("Invalid budget reservation");
  }
}

// The rename is the admission boundary. Only a complete .json file permits
// forwarding. A process killed before rename leaves an inert temporary file.
export class Reservations {
  private readonly active = new Map<string, Reservation>();
  private readonly local = new Map<number, string>();
  private serial = 0;
  private recovered = 0;
  private readonly memoryOnly = new Set<string>();
  constructor(private readonly dir: string) {}

  private write(key: string, row: Reservation): void {
    check(row);
    // Parents first, with normal permissions: `mode` would also apply to them,
    // and `.kill` often lives there. A process under another user that cannot
    // enter that directory reads the kill file as absent.
    fs.mkdirSync(dirname(this.dir), { recursive: true });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, randomUUID() + ".tmp");
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(row));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, join(this.dir, key + ".json"));
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Inert either way: only a .json file is a hold.
      }
      throw error;
    }
    this.active.set(key, row);
    this.memoryOnly.delete(key);
  }

  hold(row: Reservation): number {
    const key = randomUUID();
    this.write(key, row);
    this.local.set(++this.serial, key);
    return this.serial;
  }

  key(id: number): string {
    const key = this.local.get(id);
    if (!key) throw new Error("Unknown or closed reservation");
    return key;
  }

  raise(id: number, amount: number): void {
    const key = this.key(id);
    const row = this.active.get(key)!;
    // Written so that NaN raises nothing: a NaN total passes every limit.
    if (amount > row.costUsd) row.costUsd = amount;
    else if (!this.memoryOnly.has(key)) return;
    this.memoryOnly.add(key);
    this.write(key, row);
  }

  // Replay settlement IDs before admitting work. A crash between ledger
  // append and unlink must never charge both the bill and the estimate.
  close(key: string, settled: boolean): void {
    if (!this.active.has(key)) return;
    try {
      fs.unlinkSync(join(this.dir, key + ".json"));
    } catch (error) {
      if (!settled && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A committed ledger entry wins even if cleanup has to wait for replay.
    }
    this.memoryOnly.delete(key);
    this.active.delete(key);
    for (const [id, k] of this.local) if (k === key) this.local.delete(id);
  }

  load(): void {
    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      files = [];
    }
    const own = new Set(this.local.values());
    for (const key of this.active.keys()) if (!own.has(key)) this.active.delete(key);
    for (const name of files) {
      if (!HOLD_FILE.test(name)) continue;
      const key = name.slice(0, -5);
      if (own.has(key)) continue;
      const file = join(this.dir, name);
      let row: Reservation;
      try {
        row = JSON.parse(fs.readFileSync(file, "utf8"));
        check(row);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new Error(`Invalid budget reservation ${file}: ${(error as Error).message}`, { cause: error });
      }
      this.active.set(key, row);
    }
  }

  /**
   * Forget holds this process did not make once their file is gone: the
   * process that made them settled or released them. A release writes no
   * ledger line, so the missing file is the only sign of it. A directory that
   * cannot be listed proves nothing, and every hold keeps counting.
   *
   * Call this before reading the ledger. A settlement is appended before its
   * file is removed, so a hold dropped here already has its line to read; in
   * the other order a settlement landing in between is counted by neither.
   */
  dropClosedElsewhere(): void {
    const own = new Set(this.local.values());
    const others = [...this.active.keys()].filter((key) => !own.has(key));
    if (others.length === 0) return;
    let files: Set<string>;
    try {
      files = new Set(fs.readdirSync(this.dir));
    } catch {
      return;
    }
    for (const key of others) if (!files.has(key + ".json")) this.active.delete(key);
  }

  finishReplay(): void {
    this.values();
    this.recovered = this.active.size - this.local.size;
  }

  values() {
    const own = new Set(this.local.values());
    for (const [key, row] of this.active) {
      if (!row.tool && Date.now() - row.atMs >= 86_400_000 && !own.has(key)) {
        // It counts for nothing now, so a file that cannot be deleted is not a
        // reason to fail the call that found it.
        this.close(key, true);
      }
    }
    return this.active.values();
  }

  /**
   * Tool holds this process did not make. They count in every window until
   * someone removes them; a chat hold leaves the windows as it ages.
   */
  toolsLeftOpen(): { count: number; costUsd: number } {
    const own = new Set(this.local.values());
    let count = 0;
    let costUsd = 0;
    for (const [key, row] of this.active) {
      if (own.has(key) || !row.tool) continue;
      count += 1;
      costUsd += row.costUsd;
    }
    return { count, costUsd };
  }

  stats() {
    const lost = new Set(this.memoryOnly);
    for (const key of this.local.values()) {
      if (!fs.existsSync(join(this.dir, key + ".json"))) lost.add(key);
    }
    return {
      in_flight: this.active.size,
      reservations_recovered: this.recovered,
      reservations_lost_in_memory: lost.size,
    };
  }
}
