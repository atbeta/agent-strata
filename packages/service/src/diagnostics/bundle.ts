import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { countBrokenCopies, fileInfo } from "../maintenance";
import type { HousekeepingController } from "../housekeeping";
import type { ErrorCollector } from "./collector";
import { redactValue } from "./redact";
import { makeZip } from "./zip";
import type { StoreSchemaInfo } from "@agent-strata/store";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_TAIL_LINES = 2_000;
const MAX_REPORTS = 5;

export interface DiagnosticBundleDeps {
  dir: string;
  desktopDir: string;
  collector: ErrorCollector;
  housekeeping: HousekeepingController;
  connections(): {
    id: string;
    name?: string;
    backend: string;
    baseUrl?: string;
    status?: string;
    version?: string;
  }[];
  appVersion?: string;
  uiErrors?: unknown[];
  schemaInfo?: () => StoreSchemaInfo;
}

export interface BundleResult {
  name: string;
  path: string;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function tailLogLines(desktopDir: string, maxLines: number): string {
  const parts: string[] = [];
  for (const name of ["service.log.1", "service.log"]) {
    try {
      const text = readFileSync(join(desktopDir, name), "utf8");
      if (text) parts.push(text);
    } catch {
      // missing log file is fine
    }
  }
  if (parts.length === 0) return "";
  const lines = parts.join("\n").split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

function reportFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `strata-report-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}.zip`;
}

function availableReportName(reportsDir: string, now = new Date()): string {
  const base = reportFileName(now);
  if (!existsSync(join(reportsDir, base))) return base;
  const stem = base.slice(0, -4);
  for (let i = 1; i < 100; i++) {
    const candidate = `${stem}-${i}.zip`;
    if (!existsSync(join(reportsDir, candidate))) return candidate;
  }
  return `${stem}-${Date.now()}.zip`;
}

function pruneOldReports(reportsDir: string): void {
  try {
    const entries = readdirSync(reportsDir)
      .filter((name) => name.endsWith(".zip") && name === basename(name))
      .map((name) => fileInfo(join(reportsDir, name), name))
      .filter((info): info is NonNullable<typeof info> => info !== undefined)
      .sort((a, b) => b.modified_at - a.modified_at);
    for (const stale of entries.slice(MAX_REPORTS)) {
      try {
        unlinkSync(stale.path);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function buildSummaryText(deps: DiagnosticBundleDeps, now: Date): string {
  const status = readJsonFile(join(deps.desktopDir, "opencode-status.json")) as
    | { mode?: string; state?: string; url?: string }
    | undefined;
  const runtime = readJsonFile(join(deps.desktopDir, "opencode-runtime.json")) as
    | { bin?: string; version?: string; source?: string; error?: string; checked_at?: number }
    | undefined;
  const version = deps.appVersion ?? process.env.STRATA_APP_VERSION ?? "unknown";
  const build =
    process.env.STRATA_BUILD === "release" || process.execPath.includes("strata-service")
      ? "release"
      : "dev";
  return [
    `Agent Strata v${version}`,
    `generated_at: ${now.toISOString()}`,
    `os: ${process.platform}-${process.arch}`,
    `build: ${build}`,
    `mode: ${status?.mode ?? "—"}`,
    `state: ${status?.state ?? "—"}`,
    `url: ${status?.url ?? "—"}`,
    `opencode: ${runtime?.bin ?? "—"}`,
    `version: ${runtime?.version ?? "—"}`,
    `source: ${runtime?.source ?? "—"}`,
    `error: ${runtime?.error ?? "—"}`,
    `checked_at: ${runtime?.checked_at ? new Date(runtime.checked_at * 1000).toISOString() : "—"}`,
  ].join("\n");
}

function buildPluginsJson(deps: DiagnosticBundleDeps): unknown {
  const raw = readJsonFile(join(deps.desktopDir, "plugins-state.json"));
  const recentErrors = deps.collector
    .aggregate({ sinceMs: Date.now() - SEVEN_DAYS_MS, kind: ["bug", "env"] })
    .filter((entry) => entry.source.startsWith("plugin:"));
  const byPlugin: Record<string, { last_at: number; message: string; count: number }> = {};
  for (const err of recentErrors) {
    const id = err.source.slice("plugin:".length);
    if (!byPlugin[id]) {
      byPlugin[id] = { last_at: err.last_at, message: err.sample.message, count: err.count };
    }
  }
  return { state: raw ?? null, last_errors: byPlugin };
}

function buildConnectionsJson(deps: DiagnosticBundleDeps): unknown {
  const live = deps.connections().map((c) => ({
    id: c.id,
    name: c.name,
    backend: c.backend,
    baseUrl: c.baseUrl,
    status: c.status,
    version: c.version,
  }));
  const persisted = readJsonFile(join(deps.desktopDir, "connections.json"));
  return { live, persisted: persisted ?? null };
}

export async function createDiagnosticBundle(deps: DiagnosticBundleDeps): Promise<BundleResult> {
  const now = new Date();
  const redact = deps.collector.redact;

  const summaryText = redact(buildSummaryText(deps, now));
  const errors = deps.collector.aggregate({
    sinceMs: now.getTime() - SEVEN_DAYS_MS,
    kind: ["bug", "env"],
  });
  const uiErrors = redactValue(deps.uiErrors ?? [], redact);
  const logTail = redact(tailLogLines(deps.desktopDir, LOG_TAIL_LINES));
  const housekeepingState = deps.housekeeping.state();
  const summary = deps.housekeeping.summary();
  const pageStats = await deps.housekeeping.pageStats();
  const dbInfo = {
    schema: deps.schemaInfo?.() ?? null,
    bytes: summary.db.bytes,
    large: summary.large,
    db_corrupt: summary.db_corrupt,
    page_stats: pageStats ?? null,
    backups: summary.backups,
    broken_copies: countBrokenCopies(deps.dir),
    backend_db: summary.backend_db ?? null,
  };
  const plugins = redactValue(buildPluginsJson(deps), redact);
  const connections = redactValue(buildConnectionsJson(deps), redact);

  const jsonEntry = (value: unknown) => redact(JSON.stringify(value, null, 2));

  const zip = makeZip(
    [
      { name: "summary.txt", data: summaryText },
      { name: "errors.json", data: jsonEntry(errors) },
      { name: "ui-errors.json", data: jsonEntry(uiErrors) },
      { name: "service.log.tail", data: logTail },
      { name: "housekeeping.json", data: jsonEntry(housekeepingState) },
      { name: "db.json", data: jsonEntry(dbInfo) },
      { name: "plugins.json", data: jsonEntry(plugins) },
      { name: "connections.json", data: jsonEntry(connections) },
    ],
    now,
  );

  const reportsDir = join(deps.dir, "diagnostics", "reports");
  mkdirSync(reportsDir, { recursive: true });
  const name = availableReportName(reportsDir, now);
  const path = join(reportsDir, name);
  writeFileSync(path, zip);
  pruneOldReports(reportsDir);
  return { name, path };
}
