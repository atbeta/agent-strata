import type { OpencodeClient } from "@opencode-ai/sdk/v2";

/**
 * Providers the model picker may offer.
 *
 * OpenCode's `connected` list also names every sibling that shares an env var
 * with a key the user stored (`source: "api"`). Those siblings send that key
 * to a different product and the request fails. A provider that is itself only
 * an env var stays, because that var is the credential.
 */
export function pickableProviders<T extends { id: string }>(
  all: readonly T[],
  connected: readonly string[] | undefined,
): T[] {
  const listed = connected ? all.filter((row) => connected.includes(row.id)) : [...all];
  const claimed = new Set<string>();
  for (const row of listed) {
    if (providerSource(row) !== "api") continue;
    for (const name of providerEnv(row)) claimed.add(name);
  }
  if (claimed.size === 0) return listed;
  return listed.filter(
    (row) => providerSource(row) !== "env" || !providerEnv(row).some((name) => claimed.has(name)),
  );
}

function providerSource(row: { id: string }): string | undefined {
  const source = (row as { source?: unknown }).source;
  return typeof source === "string" ? source : undefined;
}

function providerEnv(row: { id: string }): string[] {
  const env = (row as { env?: unknown }).env;
  if (!Array.isArray(env)) return [];
  return env.filter((name): name is string => typeof name === "string" && name.length > 0);
}

export async function listOpencodeModels(
  client: OpencodeClient,
): Promise<{ providerID: string; modelID: string; name: string; variants: string[]; context?: number }[]> {
  const r = await client.provider.list();
  const out: { providerID: string; modelID: string; name: string; variants: string[]; context?: number }[] = [];
  for (const p of pickableProviders(r.data?.all ?? [], r.data?.connected)) {
    const def = r.data?.default?.[p.id];
    const models = Object.entries(p.models ?? {});
    models.sort(([a], [b]) => (a === def ? -1 : b === def ? 1 : 0));
    for (const [modelID, m] of models) {
      const raw = m as { name?: string; variants?: object; limit?: { context?: number } };
      const context = raw.limit?.context;
      out.push({
        providerID: p.id,
        modelID,
        name: raw.name ?? modelID,
        variants: Object.keys(raw.variants ?? {}),
        ...(typeof context === "number" && context > 0 ? { context } : {}),
      });
    }
  }
  return out;
}

export async function listOpencodeAgents(
  client: OpencodeClient,
): Promise<{ name: string; mode?: string }[]> {
  const r = await client.app.agents();
  // Same cut as the official desktop picker: subagents and hidden builtins stay out.
  return (r.data ?? [])
    .filter((a) => a.mode !== "subagent" && a.hidden !== true)
    .map((a) => ({ name: a.name, mode: a.mode }));
}

export async function listOpencodeWorkspaces(
  client: OpencodeClient,
): Promise<{ id: string; name?: string; directory: string }[]> {
  const r = await client.project.list();
  const out: { id: string; name?: string; directory: string }[] = [];
  for (const project of r.data ?? []) {
    out.push({ id: project.id, name: project.name, directory: project.worktree });
    for (const sandbox of project.sandboxes ?? []) {
      out.push({ id: project.id, name: project.name, directory: sandbox });
    }
  }
  return out;
}

export async function resolveDefaultModel(
  readClient: OpencodeClient,
  directory: string | undefined,
): Promise<{ providerID: string; modelID: string } | undefined> {
  const listed = await readClient.provider.list({ directory }).catch(() => undefined);
  const data = listed?.data as
    | {
        all?: { id: string; models?: Record<string, { id?: string }> }[];
        connected?: string[];
        default?: Record<string, string>;
      }
    | undefined;
  const connected = data?.connected ?? [];
  for (const pid of connected) {
    const mid = data?.default?.[pid] ?? Object.keys(data?.all?.find((p) => p.id === pid)?.models ?? {})[0];
    if (mid) return { providerID: pid, modelID: mid };
  }
  return undefined;
}
