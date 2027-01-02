// links.json — which session created which, and what was sent along.
//
// The relation is the plugin's own fact: the store only holds what backends
// reported, and `parent_session_id` would make the created session a read-only
// child. So it lives in the plugin's dataDir, written the way the schedule
// plugin writes its table: a temp file renamed over the old one, mode 0600,
// every change through one `mutate`.
//
// A record is written before the thing it records — `creating` before the
// backend is asked, `sending` before the prompt goes out — so a crash in the
// middle leaves a record that says "this may have happened", never silence.

import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Logger } from "@agent-strata/plugin-sdk";

export type LinkState = "creating" | "created" | "create_failed" | "create_unknown";
export type DeliveryState = "sending" | "submitted" | "failed" | "unknown" | "cancelled";

export interface Delivery {
  message_id: string;
  call_id?: string;
  tool: "create" | "send";
  /** Present when forwarding a peer message through a created session. */
  chain?: string[];
  state: DeliveryState;
  at: string;
  error?: string;
}

export interface Link {
  /** local record id; exists before the created session does */
  id: string;
  /** the creating session's full id */
  source: string;
  /** the created session's full id, once the backend named it */
  target?: string;
  connection_id: string;
  workspace: string;
  title?: string;
  call_id?: string;
  state: LinkState;
  created_at: string;
  error?: string;
  deliveries: Delivery[];
}

interface LinksDocument {
  version: 1;
  links: Link[];
}

/** The two filesystem calls a save makes; a seam so a test can fail one. */
export interface LinksIo {
  writeFileSync(path: string, data: string, options: { encoding: "utf8"; mode: number }): void;
  renameSync(from: string, to: string): void;
}

const realIo: LinksIo = {
  writeFileSync: (path, data, options) => writeFileSync(path, data, options),
  renameSync: (from, to) => renameSync(from, to),
};

export class LinksFile {
  private links: Link[];

  constructor(
    private readonly path: string,
    private readonly logger?: Logger,
    private readonly io: LinksIo = realIo,
  ) {
    this.links = this.read();
  }

  private read(): Link[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<LinksDocument>;
      if (!Array.isArray(raw.links)) throw new Error("no links array");
      return raw.links;
    } catch (error) {
      // Set aside whole, not repaired: a half-understood table would answer
      // "not created by you" for a session that was.
      const aside = `${this.path}.corrupt-${Date.now()}`;
      try {
        renameSync(this.path, aside);
      } catch {
        // cannot move it either; the next save writes over it
      }
      this.logger?.error(`links.json was unreadable and was moved to ${aside}; starting empty`, String(error));
      return [];
    }
  }

  /** A copy of every record; callers cannot change the table by holding one. */
  all(): Link[] {
    return structuredClone(this.links);
  }

  bySource(source: string): Link[] {
    return this.all().filter((link) => link.source === source);
  }

  /** The record that created this session, when the plugin created it. */
  byTarget(target: string): Link | undefined {
    return this.all().find((link) => link.target === target);
  }

  byCall(source: string, callId: string): { link: Link; delivery?: Delivery } | undefined {
    for (const link of this.all()) {
      if (link.source !== source) continue;
      if (link.call_id === callId) return { link, delivery: link.deliveries.find((d) => d.call_id === callId) };
      const delivery = link.deliveries.find((d) => d.call_id === callId);
      if (delivery) return { link, delivery };
    }
    return undefined;
  }

  /**
   * Change the table and write it down, or neither.
   *
   * The change runs on a copy; only a save that went through replaces what
   * the plugin answers from. Synchronous on purpose, so two tool calls cannot
   * interleave inside one read-modify-write.
   */
  mutate<T>(fn: (links: Link[]) => T): T {
    const next = structuredClone(this.links);
    const out = fn(next);
    this.save(next);
    this.links = next;
    return out;
  }

  private save(links: Link[]): void {
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    const doc: LinksDocument = { version: 1, links };
    this.io.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // a seam that never wrote the file has nothing to chmod
    }
    try {
      this.io.renameSync(tmp, this.path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /**
   * Settle what a previous run left in flight.
   *
   * A create that never answered may have made a session nobody knows the
   * id of; a send that never answered is checked against the target's turns,
   * which carry the message id when the backend kept it.
   */
  recover(landed: (target: string, messageId: string) => boolean): void {
    const stale = this.links.some(
      (link) => link.state === "creating" || link.deliveries.some((d) => d.state === "sending"),
    );
    if (!stale) return;
    this.mutate((links) => {
      for (const link of links) {
        if (link.state === "creating") {
          link.state = "create_unknown";
          link.error ??= "the service stopped before the backend answered";
        }
        for (const delivery of link.deliveries) {
          if (delivery.state !== "sending") continue;
          delivery.state = link.target && landed(link.target, delivery.message_id) ? "submitted" : "unknown";
        }
      }
    });
  }
}
