import type { Logger, ToolCallResult } from "@agent-strata/plugin-sdk";
import type {
  BatchStep,
  BrowserGrant,
  Connection,
  Expectation,
  HistoryEntry,
  OpenedPage,
} from "../bridge-types";
import type { PairingStore } from "../store";

/** Narrow bridge surface consumed by modular browser tool handlers. */
export interface BridgeToolHost {
  readonly dataDir: string;
  readonly logger?: Logger;
  readonly timeoutMs: number;
  readonly store: PairingStore;
  readonly byClient: ReadonlyMap<string, Connection>;
  readonly grants: ReadonlyMap<string, BrowserGrant>;
  readonly activePage: ReadonlyMap<string, string>;
  readonly histories: ReadonlyMap<string, HistoryEntry[]>;
  now(): number;
  allGrants(): BrowserGrant[];
  resolveTargets(sessionId: string, page: unknown): BrowserGrant[];
  requireActive(grant: BrowserGrant): void;
  requireExtensionFor(grant: BrowserGrant, minimum: [number, number, number?], what: string): void;
  connFor(grant: BrowserGrant): Connection;
  pickConnection(): Connection;
  ask<T>(conn: Connection, method: string, params: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  sendToGrant<T>(
    grant: BrowserGrant,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T>;
  touch(grant: BrowserGrant): void;
  frameIn(input: Record<string, unknown>, grant: BrowserGrant): { frame?: string };
  refIn(value: unknown, grant?: BrowserGrant): string;
  targetIn(
    input: Record<string, unknown>,
    required: boolean,
    grant?: BrowserGrant,
    allowText?: boolean,
  ): { params: Record<string, unknown>; label: string };
  grantOpenedPage(
    clientId: string,
    tabId: number,
    result: OpenedPage | undefined,
    fallbackUrl: string,
    sessionId: string,
  ): BrowserGrant;
  adoptTool(id: unknown, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult>;
  dropGrant(grant: BrowserGrant): void;
  releaseGrant(grant: BrowserGrant): void;
  pushState(clientId?: string): void;
  batchSteps(raw: Record<string, unknown>, sessionId: string): BatchStep[];
  issueApproval(grant: BrowserGrant, tool: string): Promise<string>;
  callTool(tool: string, input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult>;
  checkExpectation(
    grant: BrowserGrant,
    expected: Expectation,
    frame: { frame?: string },
    responseAfter: number | "last_action",
    signal?: AbortSignal,
  ): Promise<ToolCallResult>;
}
