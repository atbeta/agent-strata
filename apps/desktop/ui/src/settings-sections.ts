import type { MessageKey } from "./locales/zh";
import type { Name } from "./icons";

/**
 * Settings blocks, in the order the page shows them.
 * `#/settings` opens the first. `#/settings/<id>` opens that block.
 * A block added later is one entry here, a panel in settings.tsx, and its label
 * in both locales. An id the table does not know yet still opens settings, on
 * the first block, and the address is left as it is.
 */
export const SETTINGS_SECTIONS = [
  { id: "interface", label: "settings.section.interface", icon: "monitor" },
  { id: "notifications", label: "settings.section.notifications", icon: "bell" },
  { id: "backends", label: "settings.section.backends", icon: "server" },
  { id: "models", label: "settings.section.models", icon: "cube" },
  { id: "skills", label: "settings.section.skills", icon: "scroll-text" },
  { id: "mcp", label: "settings.section.mcp", icon: "mcp" },
  { id: "plugins", label: "settings.section.plugins", icon: "plug" },
  { id: "permission", label: "settings.section.permission", icon: "shield" },
  { id: "about", label: "settings.section.about", icon: "info" },
] as const satisfies readonly { id: string; label: MessageKey; icon: Name }[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

export function settingsPath(
  hashPath: string,
): { section: string | undefined; plugin?: string; skill?: string } | undefined {
  const match = /^\/settings(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(hashPath);
  if (!match) return undefined;
  const section = match[1];
  const detail = match[2];
  if (detail && section !== "plugins" && section !== "skills") return undefined;
  const decoded = detail ? decodeURIComponent(detail) : undefined;
  return {
    section,
    plugin: section === "plugins" ? decoded : undefined,
    skill: section === "skills" ? decoded : undefined,
  };
}

/** Sections that were folded into another; their old addresses still land somewhere sensible. */
const MOVED: Record<string, SettingsSectionId> = {
  opencode: "backends",
  maintenance: "about",
};

export function settingsSection(segment: string | undefined): SettingsSectionId {
  const id = (segment && MOVED[segment]) ?? segment;
  const found = SETTINGS_SECTIONS.find((section) => section.id === id);
  return found?.id ?? SETTINGS_SECTIONS[0].id;
}
