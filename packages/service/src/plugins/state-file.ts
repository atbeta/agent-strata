import { existsSync, readFileSync } from "node:fs";
import { writeSecureJson } from "../secure-write";

export interface PluginStateData {
  disabled: Set<string>;
  enabled: Set<string>;
  settings: Map<string, Record<string, unknown>>;
}

export function loadPluginState(stateFile: string, state: PluginStateData): void {
  if (!existsSync(stateFile)) return;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return;
    const disabled = (raw as { disabled?: unknown }).disabled;
    if (Array.isArray(disabled)) {
      for (const id of disabled) if (typeof id === "string") state.disabled.add(id);
    }
    const enabled = (raw as { enabled?: unknown }).enabled;
    if (Array.isArray(enabled)) {
      for (const id of enabled) if (typeof id === "string") state.enabled.add(id);
    }
    const settings = (raw as { settings?: unknown }).settings;
    if (settings && typeof settings === "object") {
      for (const [id, values] of Object.entries(settings as Record<string, unknown>)) {
        if (values && typeof values === "object") {
          state.settings.set(id, values as Record<string, unknown>);
        }
      }
    }
  } catch {
    // A corrupt state file must not stop the service: the default is
    // "everything the manifest says", which is what a missing file means
    // too.
  }
}

export function savePluginState(
  stateFile: string,
  state: PluginStateData,
  onError: (error: unknown) => void,
): void {
  try {
    // The settings key appears only once a plugin has some, so a file
    // written before this existed stays byte for byte what it was.
    // The enabled key is the same: it appears only once a plugin that
    // ships disabled has been turned on.
    const doc: {
      disabled: string[];
      enabled?: string[];
      settings?: Record<string, Record<string, unknown>>;
    } = { disabled: [...state.disabled].sort() };
    if (state.enabled.size > 0) doc.enabled = [...state.enabled].sort();
    if (state.settings.size > 0) doc.settings = Object.fromEntries(state.settings);
    writeSecureJson(stateFile, doc);
  } catch (e) {
    onError(e);
  }
}
