import { machineTier } from "./connections";
import type { BackendDriver } from "./driver";

interface PluginProbeOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function v2PluginActive(body: unknown): boolean {
  if (!Array.isArray(body)) return false;
  return body.some((row) => {
    if (!row || typeof row !== "object") return false;
    const item = row as { id?: unknown; source?: { path?: unknown }; state?: { status?: unknown } };
    const path = typeof item.source?.path === "string" ? item.source.path : "";
    const ours = item.id === "strata" || path.includes("strata-shim-v2");
    return ours && item.state?.status === "active";
  });
}

/** OpenCode v2 loads plugins asynchronously; a cold catalog may be empty or partial. */
export async function probeV2Plugin(
  read: () => Promise<unknown>,
  apply: (active: boolean) => void,
  options: PluginProbeOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? 20;
  const delayMs = options.delayMs ?? 250;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < attempts; attempt++) {
    const body = await read();
    if (!Array.isArray(body)) return;
    const active = v2PluginActive(body);
    // A cold catalog is "not loaded yet", not a definite "not capable". Only
    // report true as soon as it is seen, and report false once the wait is
    // over; a probe that ends early on an unavailable catalog stays
    // inconclusive so the caller keeps its locality fallback.
    if (active || attempt === attempts - 1) {
      apply(active);
      return;
    }
    await sleep(delayMs);
  }
}

type Target = Pick<BackendDriver, "id" | "backend" | "baseUrl" | "directory" | "extension">;

/** The connections list and plugin reloads must agree about which backends have the shim. */
export function createPluginProbes(ready: Promise<void>, toolTable: () => readonly { name: string }[]) {
  // A late response belongs to the original connection, even if its id has been reused.
  const results = new WeakMap<Target, { active?: boolean }>();

  function capable(driver: Target): boolean {
    // ACP gets its tools over the session's MCP endpoint. For OpenCode, use
    // locality only until the backend has given a definite answer.
    if (driver.backend !== "opencode") return true;
    return results.get(driver)?.active ?? (machineTier(driver.backend, driver.baseUrl) === "local");
  }

  async function probe(driver: Target): Promise<void> {
    const ext = driver.extension;
    if (driver.backend !== "opencode" || ext?.kind !== "opencode") return;
    // Replace the slot on every probe. Late replies can only write to their own slot.
    const result = { active: results.get(driver)?.active };
    results.set(driver, result);
    try {
      // A partially populated tool table would make a working shim look absent.
      await ready;
      if (ext.apiVersion === "v2") {
        await probeV2Plugin(
          async () => {
            if (results.get(driver) !== result) return undefined;
            const response = await ext.get("/plugin", new URLSearchParams(), driver.directory);
            return response.ok ? response.json() : undefined;
          },
          (active) => { result.active = active; },
        );
        return;
      }
      const response = await ext.get("/experimental/tool/ids", new URLSearchParams(), driver.directory);
      if (!response.ok) return;
      const ids: unknown = await response.json();
      if (!Array.isArray(ids)) return;
      const names = new Set(toolTable().map((entry) => entry.name));
      if (names.size) result.active = ids.some((id) => typeof id === "string" && names.has(id));
    } catch {
      // An inconclusive probe leaves the previous answer or locality fallback intact.
    }
  }

  async function reload(drivers: Iterable<Target>): Promise<void> {
    await Promise.all([...drivers].map(async (driver) => {
      if (driver.backend !== "opencode" || !driver.extension?.reloadPlugins || !capable(driver)) return;
      try {
        await driver.extension.reloadPlugins();
        void probe(driver);
      } catch (error) {
        console.warn(
          `opencode plugin reload failed on ${driver.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }));
  }

  return { capable, probe, reload };
}
