import type { PluginSocket } from "@agent-strata/plugin-sdk";
import type {
  BrowserBridgeOptions,
  BrowserGrant,
  Connection,
  HistoryEntry,
  OpenedTab,
  Pending,
} from "./bridge-types";
import type { TabInfo } from "./protocol";
import type { PairingStore } from "./store";

/** Internal shared mutable state owned by a BrowserBridge instance. */
export interface BridgeState {
  readonly store: PairingStore;
  readonly options: BrowserBridgeOptions;
  readonly now: () => number;
  readonly timeoutMs: number;
  readonly idleMs: number;
  readonly pairingTtlMs: number;
  readonly protectedOrigins: Set<string>;
  readonly bySocket: Map<PluginSocket, Connection>;
  readonly byClient: Map<string, Connection>;
  readonly pending: Map<string, Pending>;
  readonly grants: Map<string, BrowserGrant>;
  readonly excludedTabs: Map<string, Set<number>>;
  readonly browserSessions: Map<string, string>;
  readonly activePage: Map<string, string>;
  readonly tabsByClient: Map<string, Map<number, TabInfo>>;
  readonly lastActor: Map<string, string>;
  readonly openedTabs: Map<string, OpenedTab>;
  readonly histories: Map<string, HistoryEntry[]>;
  pairing: { code: string; expiresAt: number } | undefined;
  sequence: number;
  historySequence: number;
}
