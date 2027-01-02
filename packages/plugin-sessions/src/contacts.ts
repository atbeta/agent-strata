// contacts.json — durable log of peer-to-peer session messages (`sessions_send`
// to sessions not created by the sender).
//
// Kept separate from links.json so peer contact history cannot corrupt or widen
// the blast radius of the creation tree, while using the exact same atomic
// temp-rename + 0600 + crash-recovery discipline.

import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Logger } from "@agent-strata/plugin-sdk";
import type { DeliveryState, LinksIo } from "./links";

/** Maximum contact deliveries retained on disk so the log stays bounded. */
export const MAX_CONTACT_RECORDS = 500;

export interface ContactDelivery {
  id: string;
  source: string;
  target: string;
  connection_id: string;
  workspace: string;
  message_id: string;
  call_id?: string;
  /** 1-based relay depth starting from the most recent human-authored turn. */
  hop: number;
  /** Session ids along the current unbroken relay chain, ending at `source`. */
  chain: string[];
  state: DeliveryState;
  at: string;
  error?: string;
}

interface ContactsDocument {
  version: 1;
  deliveries: ContactDelivery[];
}

const realIo: LinksIo = {
  writeFileSync: (path, data, options) => writeFileSync(path, data, options),
  renameSync: (from, to) => renameSync(from, to),
};

export class ContactsFile {
  private deliveries: ContactDelivery[];

  constructor(
    private readonly path: string,
    private readonly logger?: Logger,
    private readonly io: LinksIo = realIo,
  ) {
    this.deliveries = this.read();
  }

  private read(): ContactDelivery[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<ContactsDocument>;
      if (!Array.isArray(raw.deliveries)) throw new Error("no deliveries array");
      return raw.deliveries;
    } catch (error) {
      const aside = `${this.path}.corrupt-${Date.now()}`;
      try {
        renameSync(this.path, aside);
      } catch {
        // Cannot move corrupt file aside; the next save writes over it.
      }
      this.logger?.error(`contacts.json was unreadable and was moved to ${aside}; starting empty`, String(error));
      return [];
    }
  }

  all(): ContactDelivery[] {
    return structuredClone(this.deliveries);
  }

  byCall(source: string, callId: string): ContactDelivery | undefined {
    for (let i = this.deliveries.length - 1; i >= 0; i--) {
      const row = this.deliveries[i]!;
      if (row.source === source && row.call_id === callId) return structuredClone(row);
    }
    return undefined;
  }

  /** Latest peer delivery sent from `source` to `target`. */
  latestBetween(source: string, target: string): ContactDelivery | undefined {
    for (let i = this.deliveries.length - 1; i >= 0; i--) {
      const row = this.deliveries[i]!;
      if (row.source === source && row.target === target) return structuredClone(row);
    }
    return undefined;
  }

  /** Find a recorded delivery that created a specific turn (`message_id`) in `target`. */
  byTargetMessage(target: string, messageId: string): ContactDelivery | undefined {
    for (let i = this.deliveries.length - 1; i >= 0; i--) {
      const row = this.deliveries[i]!;
      if (row.target === target && row.message_id === messageId) return structuredClone(row);
    }
    return undefined;
  }

  /**
   * Count non-failed deliveries between an unordered pair `{a, b}` inside
   * `[now - windowMs, now]`. Includes `sending` and `unknown` so indeterminate
   * or in-flight sends still count against the rate budget.
   */
  recentPairCount(a: string, b: string, windowMs: number, now = Date.now()): number {
    const cutoff = now - windowMs;
    let count = 0;
    for (const row of this.deliveries) {
      if (row.state === "failed" || row.state === "cancelled") continue;
      const samePair = (row.source === a && row.target === b) || (row.source === b && row.target === a);
      if (!samePair) continue;
      const ts = Date.parse(row.at);
      if (Number.isFinite(ts) && ts >= cutoff) count += 1;
    }
    return count;
  }

  /** Distinct peer session ids contacted by / that contacted `sessionId`, newest first. */
  peersOf(sessionId: string): { contacted: string[]; contacted_by: string[] } {
    const contacted: string[] = [];
    const contactedBy: string[] = [];
    const seenOut = new Set<string>();
    const seenIn = new Set<string>();
    for (let i = this.deliveries.length - 1; i >= 0; i--) {
      const row = this.deliveries[i]!;
      if (row.state !== "submitted" && row.state !== "unknown") continue;
      if (row.source === sessionId && !seenOut.has(row.target)) {
        seenOut.add(row.target);
        contacted.push(row.target);
      }
      if (row.target === sessionId && !seenIn.has(row.source)) {
        seenIn.add(row.source);
        contactedBy.push(row.source);
      }
    }
    return { contacted, contacted_by: contactedBy };
  }

  mutate<T>(fn: (deliveries: ContactDelivery[]) => T): T {
    const next = structuredClone(this.deliveries);
    const out = fn(next);
    if (next.length > MAX_CONTACT_RECORDS) {
      next.splice(0, next.length - MAX_CONTACT_RECORDS);
    }
    this.save(next);
    this.deliveries = next;
    return out;
  }

  private save(deliveries: ContactDelivery[]): void {
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    const doc: ContactsDocument = { version: 1, deliveries };
    this.io.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // A test seam that never wrote the file has nothing to chmod.
    }
    try {
      this.io.renameSync(tmp, this.path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** Settle any in-flight `"sending"` rows left behind by an abrupt stop. */
  recover(landed: (target: string, messageId: string) => boolean): void {
    const stale = this.deliveries.some((row) => row.state === "sending");
    if (!stale) return;
    this.mutate((deliveries) => {
      for (const row of deliveries) {
        if (row.state !== "sending") continue;
        row.state = landed(row.target, row.message_id) ? "submitted" : "unknown";
      }
    });
  }
}
