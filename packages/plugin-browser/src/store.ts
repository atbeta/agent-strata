// The bridge's own small state file.
//
// Only pairings live here. Grants (who may operate which page) are
// deliberately memory-only: a service restart cannot know that a tab still
// shows the document the reader authorized, so nothing would be safe to
// restore. Pairing, by contrast, is a fact about two programs on this
// machine and should survive a restart.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
}

interface PairingFile {
  version: 1;
  clients: PairedClient[];
}

const EMPTY: PairingFile = { version: 1, clients: [] };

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
      this.state = { version: 1, clients: [] };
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
    this.state = { version: 1, clients };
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

  add(client: PairedClient): void {
    this.load();
    this.state = { version: 1, clients: [...this.state.clients, client] };
    this.write();
  }

  touch(id: string, at: number, extensionVersion?: string): void {
    this.load();
    const index = this.state.clients.findIndex((client) => client.id === id);
    if (index < 0) return;
    const client = this.state.clients[index]!;
    this.state.clients[index] = {
      ...client,
      lastSeenAt: at,
      ...(extensionVersion ? { extensionVersion } : {}),
    };
    this.write();
  }

  revoke(id: string): boolean {
    this.load();
    const next = this.state.clients.filter((client) => client.id !== id);
    if (next.length === this.state.clients.length) return false;
    this.state = { version: 1, clients: next };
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
    } catch {}
  }
}
