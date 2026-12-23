import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeName } from "../maintenance";
import type { HousekeepingController } from "../housekeeping";
import type { StoreSchemaInfo } from "@agent-strata/store";
import type { ErrorCollector, ErrorKind } from "./collector";
import { createDiagnosticBundle, previewDiagnosticBundle, type DiagnosticBundleDeps } from "./bundle";

const ALLOWED_KINDS = new Set<ErrorKind>(["bug", "env", "expected"]);

function parseSinceParam(raw: string | null, now = Date.now()): number | undefined {
  if (!raw) return undefined;
  const match = /^(\d+)([smhd])$/i.exec(raw.trim());
  if (match) {
    const n = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return now - n * mult;
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function parseKindParam(raw: string | null): ErrorKind[] | undefined {
  if (!raw) return undefined;
  const kinds = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ErrorKind => ALLOWED_KINDS.has(s as ErrorKind));
  return kinds.length > 0 ? kinds : undefined;
}

export async function diagnosticsRoute(
  req: Request,
  url: URL,
  deps: {
    dir: string;
    desktopDir: string;
    collector: ErrorCollector;
    housekeeping: HousekeepingController;
    connections: DiagnosticBundleDeps["connections"];
    appVersion?: string;
    schemaInfo?: () => StoreSchemaInfo;
    chromeExtension?: DiagnosticBundleDeps["chromeExtension"];
  },
): Promise<Response | undefined> {
  const path = url.pathname;

  if (path === "/diagnostics/summary" && req.method === "GET") {
    const summary = deps.housekeeping.summary();
    return Response.json({
      ...summary,
      ...(deps.schemaInfo ? { schema: deps.schemaInfo() } : {}),
    });
  }

  if (path === "/diagnostics/backup" && req.method === "POST") {
    try {
      const name = await deps.housekeeping.backupNow("manual", Date.now(), { throwOnError: true });
      if (!name) return Response.json({ error: "backup did not run", code: "backup_unavailable" }, { status: 400 });
      return Response.json({ ok: true, name });
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "backup_failed";
      const status = code === "backup_busy" ? 409 : code === "backup_failed" ? 500 : 400;
      const message = deps.collector.redact(error instanceof Error ? error.message : String(error));
      return Response.json({ error: message, code }, { status });
    }
  }

  if (path === "/diagnostics/errors" && req.method === "GET") {
    const sinceMs = parseSinceParam(url.searchParams.get("since"));
    const kind = parseKindParam(url.searchParams.get("kind"));
    const source = url.searchParams.get("source") ?? undefined;
    const code = url.searchParams.get("code") ?? undefined;
    const errors = deps.collector.aggregate({ sinceMs, kind, source, code });
    return Response.json({ errors });
  }

  if (path === "/diagnostics/errors" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as
      | {
          errors?: unknown[];
          message?: unknown;
          name?: unknown;
          stack?: unknown;
          where?: unknown;
          kind?: unknown;
          at?: unknown;
        }
      | null;
    if (!body || typeof body !== "object") {
      return Response.json({ error: "invalid payload" }, { status: 400 });
    }
    const items = Array.isArray(body.errors) ? body.errors : [body];
    let recorded = 0;
    for (const raw of items.slice(0, 50)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const message = typeof item.message === "string" ? item.message : "";
      if (!message) continue;
      const name = typeof item.name === "string" && item.name ? item.name : "UIError";
      const stack = typeof item.stack === "string" ? item.stack : undefined;
      const where = typeof item.where === "string" ? item.where : undefined;
      const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : undefined;
      const errObj: { name: string; message: string; stack?: string } = { name, message, stack };
      const saved = deps.collector.record({
        source: "ui",
        error: errObj,
        context: where ? { where } : undefined,
        at,
      });
      if (saved) recorded += 1;
    }
    return Response.json({ ok: true, recorded });
  }

  if (path === "/diagnostics/bundle" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { ui_errors?: unknown[]; preview?: boolean } | null;
    const bundleDeps: DiagnosticBundleDeps = {
      dir: deps.dir,
      desktopDir: deps.desktopDir,
      collector: deps.collector,
      housekeeping: deps.housekeeping,
      connections: deps.connections,
      appVersion: deps.appVersion,
      ...(deps.schemaInfo ? { schemaInfo: deps.schemaInfo } : {}),
      ...(deps.chromeExtension ? { chromeExtension: deps.chromeExtension } : {}),
      uiErrors: Array.isArray(body?.ui_errors) ? body.ui_errors.slice(0, 50) : [],
    };
    if (body?.preview === true) return Response.json(await previewDiagnosticBundle(bundleDeps));
    return Response.json(await createDiagnosticBundle(bundleDeps));
  }

  const download = path.match(/^\/diagnostics\/bundle\/([^/]+)$/);
  if (download && req.method === "GET") {
    const name = decodeURIComponent(download[1]!);
    if (!safeName(name) || !name.endsWith(".zip")) {
      return Response.json({ error: "invalid bundle name" }, { status: 400 });
    }
    const filePath = join(deps.dir, "diagnostics", "reports", name);
    if (!existsSync(filePath)) {
      return Response.json({ error: "bundle not found" }, { status: 404 });
    }
    const data = readFileSync(filePath);
    return new Response(data, {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "no-store",
      },
    });
  }

  return undefined;
}
