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
    apply(active);
    if (active || attempt === attempts - 1) return;
    await sleep(delayMs);
  }
}
