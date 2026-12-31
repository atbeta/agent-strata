// The bridge's own small state file.
//
// Pairings, the reader's access mode and the last known grant list live here.
// Grants are tied to the Chrome browser run that made them (the extension
// reports a session id kept in Chrome's session storage): a service restart
// restores them, while a browser restart — where every tab id is new — starts
// clean instead of handing old tab numbers to different tabs.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserAccessMode, WireGrant } from "./protocol";

export interface PairedClient {
  /** Our id for this pairing (not the Chrome extension's id). */
  id: string;
  /** The Chrome extension origin id this credential is pinned to. */
  extensionId: string;
  /** sha256 of the credential the extension holds. */
  tokenHash: string;
  pairedAt: number;
  lastSeenAt?: number;
  extensionVersion?: string;
  /** The extension install id that last used this credential (keys its grants). */
  browserClientId?: string;
}

interface PairingFile {
  version: 1;
  clients: PairedClient[];
  accessMode?: BrowserAccessMode;
  resume?: Record<string, ResumeRecord>;
}

/** A grant list saved with the Chrome session it belongs to. */
export interface ResumeRecord {
  browserSessionId: string;
  grants: WireGrant[];
  /** Tabs the reader stopped individually while sharing all tabs. */
  excluded: number[];
}

const EMPTY: PairingFile = { version: 1, clients: [], accessMode: "shared", resume: {} };

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenMatches(token: string, hash: string): boolean {
  const got = Buffer.from(hashToken(token), "hex");
  let want: Buffer;
  try {
    want = Buffer.from(hash, "hex");
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function newClientId(): string {
  return `c_${randomBytes(8).toString("hex")}`;
}

/**
 * Reads and writes `bridge.json` beside the plugin's other data.
 *
 * A missing file is "no pairing yet". A corrupt one is an error the caller
 * reports: silently replacing it would throw away a pairing the reader made,
 * and silently ignoring it would leave them staring at a lone reconnect.
 */
export class PairingStore {
  private state: PairingFile = EMPTY;
  private loaded = false;

  constructor(private readonly dataDir: string) {}

  private get file(): string {
    return join(this.dataDir, "bridge.json");
  }

  load(): void {
    if (this.loaded) return;
    if (!existsSync(this.file)) {
      this.state = { version: 1, clients: [], accessMode: "shared", resume: {} };
      this.loaded = true;
      return;
    }
    const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<PairingFile>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.clients)) {
      throw new Error("bridge.json is not a version 1 pairing file");
    }
    const clients: PairedClient[] = [];
    for (const raw of parsed.clients) {
      if (
        raw &&
        typeof raw.id === "string" &&
        typeof raw.extensionId === "string" &&
        typeof raw.tokenHash === "string" &&
        typeof raw.pairedAt === "number"
      ) {
        clients.push({ ...raw });
      }
    }
    // Files written before modes existed keep the stricter handoff behaviour
    // those readers agreed to; a fresh data directory starts on shared.
    const accessMode: BrowserAccessMode =
      parsed.accessMode === "strict" || parsed.accessMode === "shared"
        ? parsed.accessMode
        : clients.length > 0
          ? "strict"
          : "shared";
    const resume: Record<string, ResumeRecord> = {};
    if (parsed.resume && typeof parsed.resume === "object" && !Array.isArray(parsed.resume)) {
      for (const [id, raw] of Object.entries(parsed.resume)) {
        if (!raw || typeof raw !== "object") continue;
        const record = raw as Partial<ResumeRecord>;
        if (typeof record.browserSessionId !== "string" || !Array.isArray(record.grants) || !Array.isArray(record.excluded)) {
          continue;
        }
        resume[id] = {
          browserSessionId: record.browserSessionId,
          grants: record.grants.filter(
            (grant): grant is WireGrant =>
              !!grant &&
              typeof grant === "object" &&
              typeof (grant as { id?: unknown }).id === "string" &&
              typeof (grant as { tabId?: unknown }).tabId === "number",
          ),
          excluded: record.excluded.filter((tabId): tabId is number => typeof tabId === "number" && Number.isInteger(tabId)),
        };
      }
    }
    this.state = { version: 1, clients, accessMode, resume };
    this.loaded = true;
  }

  clients(): readonly PairedClient[] {
    this.load();
    return this.state.clients;
  }

  byToken(token: string): PairedClient | undefined {
    for (const client of this.clients()) {
      if (tokenMatches(token, client.tokenHash)) return client;
    }
    return undefined;
  }

  get(id: string): PairedClient | undefined {
    return this.clients().find((client) => client.id === id);
  }

  accessMode(): BrowserAccessMode {
    this.load();
    return this.state.accessMode ?? "strict";
  }

  setAccessMode(mode: BrowserAccessMode): void {
    this.load();
    this.state.accessMode = mode;
    this.write();
  }

  resumeFor(clientId: string): ResumeRecord | undefined {
    this.load();
    const record = this.state.resume?.[clientId];
    return record ? structuredClone(record) : undefined;
  }

  resumeClientIds(): string[] {
    this.load();
    return Object.keys(this.state.resume ?? {});
  }

  setResume(clientId: string, record: ResumeRecord): void {
    this.load();
    this.state.resume = { ...this.state.resume, [clientId]: record };
    this.write();
  }

  clearResume(clientId: string): void {
    this.load();
    if (!this.state.resume || !(clientId in this.state.resume)) return;
    delete this.state.resume[clientId];
    this.write();
  }

  clearAllResume(): void {
    this.load();
    if (!this.state.resume || Object.keys(this.state.resume).length === 0) return;
    this.state.resume = {};
    this.write();
  }

  add(client: PairedClient): void {
    this.load();
    this.state = { ...this.state, clients: [...this.state.clients, client] };
    this.write();
  }

  touch(id: string, at: number, extensionVersion?: string, browserClientId?: string): void {
    this.load();
    const index = this.state.clients.findIndex((client) => client.id === id);
    if (index < 0) return;
    const client = this.state.clients[index]!;
    this.state.clients[index] = {
      ...client,
      lastSeenAt: at,
      ...(extensionVersion ? { extensionVersion } : {}),
      ...(browserClientId ? { browserClientId } : {}),
    };
    this.write();
  }

  revoke(id: string): boolean {
    this.load();
    const target = this.state.clients.find((client) => client.id === id);
    if (!target) return false;
    const next = this.state.clients.filter((client) => client.id !== id);
    const resume = { ...this.state.resume };
    delete resume[id];
    // Saved grant lists are keyed by the extension install id, not the
    // pairing credential id; revoking the pairing must drop both spellings.
    if (target.browserClientId) delete resume[target.browserClientId];
    this.state = { ...this.state, clients: next, resume };
    this.write();
    return true;
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.file);
    // rename preserves the temp file's mode; chmod keeps it true if the file
    // already existed with looser permissions.
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best-effort permission tightening; filesystems such as Windows ignore POSIX modes.
    }
  }
}
