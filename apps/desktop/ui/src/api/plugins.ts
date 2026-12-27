import { apiFetch, getJson, throwOnError } from "./request";

/** One plugin, as the UI needs it: what it contributes and whether it is on. */
export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description?: string;
  summary?: string;
  icon?: string;
  state: "disabled" | "starting" | "running" | "stopping" | "failed";
  error?: string;
  provides: string[];
  tools: { name: string; description: string }[];
  resources: { key: string; mime: string; scope: "session" | "global" }[];
  panel?: { id: string; title: string; kind: "logs" | "status" | "component"; icon?: string; resource?: string };
  hooks?: { beforeTool: string[]; systemPrompt: boolean };
  /** Whether the plugin runs unless the reader says otherwise. */
  default?: "enabled" | "disabled";
  ui?: {
    background?: { resource: string };
    settings?: { component: string };
    toolRenderers: Record<string, { kind: string; icon?: string }>;
  };
  /** The settings the reader may change, with the values in force. */
  settings?: {
    schema: {
      type: "object";
      properties: Record<
        string,
        {
          type: "boolean" | "string" | "number" | "enum";
          title?: string;
          description?: string;
          enum?: string[];
          default?: unknown;
          minimum?: number;
          maximum?: number;
          step?: number;
          unit?: string;
        }
      >;
    };
    values: Record<string, unknown>;
  };
}

export function listPlugins(): Promise<PluginSummary[]> {
  return getJson<{ plugins: PluginSummary[] }>("/plugins", { signal: AbortSignal.timeout(10_000) }).then(
    (r) => r.plugins ?? [],
  );
}

export type PluginLifecycleAction = "enable" | "disable" | "restart";

export async function setPluginLifecycle(id: string, action: PluginLifecycleAction): Promise<void> {
  const res = await apiFetch(`/plugins/${encodeURIComponent(id)}/lifecycle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) await throwOnError(res);
}

/**
 * Record the reader's choices for a plugin's declared settings.
 *
 * The service restarts the plugin, so the new values are the ones in
 * force by the time this resolves.
 */
export async function setPluginSettings(id: string, values: Record<string, unknown>): Promise<void> {
  const res = await apiFetch(`/plugins/${encodeURIComponent(id)}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  });
  if (!res.ok) await throwOnError(res);
}
