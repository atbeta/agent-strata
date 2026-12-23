import { apiFetch, revealPath } from "./api";
import { ServiceError } from "./errors";
import { inDesktopShell } from "./shell";
import { readLoggedErrors, type LoggedError } from "./error-log";

export interface DiagnosticsBackup {
  name: string;
  bytes: number;
  modified_at: number;
}

export interface BackendDbSummary {
  backend: "opencode";
  path: string;
  bytes: number;
}

export interface DiagnosticsSummary {
  db: { path: string | null; bytes: number };
  last_backup?: { at: number; name: string };
  backups: DiagnosticsBackup[];
  db_corrupt: boolean;
  large: boolean;
  backend_db?: BackendDbSummary;
  schema?: {
    version: number;
    supported: number;
    newerThanSupported: boolean;
    migrationBackup?: string;
  };
}

export interface DiagnosticErrorSample {
  fp: string;
  source: string;
  kind: "bug" | "env" | "expected";
  code?: string;
  name: string;
  message: string;
  stack?: string;
  context?: {
    route?: string;
    backend?: string;
    backendVersion?: string;
    plugin?: string;
    where?: string;
  };
  at: number;
}

export interface AggregatedDiagnosticError {
  fp: string;
  kind: "bug" | "env" | "expected";
  source: string;
  code?: string;
  count: number;
  first_at: number;
  last_at: number;
  sample: DiagnosticErrorSample;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    throw ServiceError.http(res.status, body?.error, body?.code);
  }
  return (await res.json()) as T;
}

export function readDiagnosticsSummary(): Promise<DiagnosticsSummary> {
  return request<DiagnosticsSummary>("/diagnostics/summary");
}

export function runManualBackup(): Promise<{ ok: true; name: string }> {
  return request<{ ok: true; name: string }>("/diagnostics/backup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function readDiagnosticErrors(opts?: {
  since?: string;
  kind?: string;
  source?: string;
  code?: string;
}): Promise<{ errors: AggregatedDiagnosticError[] }> {
  const params = new URLSearchParams();
  if (opts?.since) params.set("since", opts.since);
  if (opts?.kind) params.set("kind", opts.kind);
  if (opts?.source) params.set("source", opts.source);
  if (opts?.code) params.set("code", opts.code);
  const qs = params.toString();
  return request<{ errors: AggregatedDiagnosticError[] }>(
    qs ? `/diagnostics/errors?${qs}` : "/diagnostics/errors",
  );
}

/**
 * Send UI errors to the local service. Never throws or re-triggers error logging.
 */
export async function postDiagnosticErrors(entries: readonly LoggedError[]): Promise<boolean> {
  if (entries.length === 0) return true;
  try {
    const res = await apiFetch("/diagnostics/errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        errors: entries.map((e) => ({
          name: e.kind === "boundary" ? "BoundaryError" : "UIError",
          message: e.message,
          stack: e.stack,
          where: e.where,
          at: e.at,
        })),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface DiagnosticBundleInfo {
  name: string;
  path: string;
}

export interface BundlePreview {
  files: { name: string; bytes: number }[];
  summaryText: string;
}

export async function previewDiagnosticBundle(uiErrors?: unknown[]): Promise<BundlePreview> {
  return request<BundlePreview>("/diagnostics/bundle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preview: true, ui_errors: uiErrors ?? readLoggedErrors() }),
  });
}

export async function createDiagnosticBundle(uiErrors?: unknown[]): Promise<DiagnosticBundleInfo> {
  return request<DiagnosticBundleInfo>("/diagnostics/bundle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ui_errors: uiErrors ?? readLoggedErrors() }),
  });
}

/**
 * Generate a diagnostic zip bundle and deliver it appropriately:
 * - Desktop shell: reveal the zip file in Finder / Explorer.
 * - Web mode: download the zip through the authenticated bundle endpoint.
 */
export async function exportDiagnosticBundle(uiErrors?: unknown[]): Promise<DiagnosticBundleInfo> {
  const bundle = await createDiagnosticBundle(uiErrors);
  if (inDesktopShell()) {
    await revealPath(bundle.path);
    return bundle;
  }
  const res = await apiFetch(`/diagnostics/bundle/${encodeURIComponent(bundle.name)}`);
  if (!res.ok) throw ServiceError.http(res.status);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = bundle.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
  return bundle;
}

/**
 * Ask the desktop shell to stop the service, set the current database aside as
 * `events.db.broken-*`, restore `backups/<name>`, and restart the service.
 */
export async function restoreBackup(name: string): Promise<{ ok: true; moved_aside: string }> {
  if (!inDesktopShell()) {
    throw new Error("backup restore is only available in the desktop app");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<{ ok: true; moved_aside: string }>("restore_backup", { name });
}
