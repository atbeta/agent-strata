import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ScheduleRun } from "./model";

const PER_SCHEDULE_LIMIT = 100;
const TOTAL_LIMIT = 2_000;

export class ScheduleRunsFile {
  constructor(private readonly path: string) {}

  load(): ScheduleRun[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as { runs?: ScheduleRun[] };
      return Array.isArray(raw.runs) ? raw.runs : [];
    } catch {
      try {
        renameSync(this.path, `${this.path}.bad-${Date.now()}`);
      } catch {
        // An unreadable history must not stop the scheduler itself.
      }
      return [];
    }
  }

  append(run: ScheduleRun): void {
    const counts = new Map<string, number>();
    const retained: ScheduleRun[] = [];
    for (const item of [...this.load(), run].reverse()) {
      const count = counts.get(item.schedule_id) ?? 0;
      if (count >= PER_SCHEDULE_LIMIT) continue;
      counts.set(item.schedule_id, count + 1);
      retained.push(item);
      if (retained.length >= TOTAL_LIMIT) break;
    }
    this.save(retained.reverse());
  }

  /** One synchronous reconciliation pass, with at most one atomic replacement. */
  updateAll(change: (runs: ScheduleRun[]) => boolean): boolean {
    const all = this.load();
    if (!change(all)) return false;
    this.save(all);
    return true;
  }

  private save(runs: ScheduleRun[]): void {
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify({ runs }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
