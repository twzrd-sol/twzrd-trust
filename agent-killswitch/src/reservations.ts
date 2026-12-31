import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

interface Reservation {
  atMs: number;
  totalTokens: number;
  costUsd: number;
  tool: boolean;
}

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
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, randomUUID() + ".tmp");
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(row));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, join(this.dir, key + ".json"));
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
    if (amount <= row.costUsd && !this.memoryOnly.has(key)) return;
    row.costUsd = Math.max(amount, row.costUsd);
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
      if (!name.endsWith(".json")) continue;
      const key = name.slice(0, -5);
      if (own.has(key)) continue;
      let row: Reservation;
      try {
        row = JSON.parse(fs.readFileSync(join(this.dir, name), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      check(row);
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
        this.close(key, false);
      }
    }
    return this.active.values();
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
