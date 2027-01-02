import { t, type MessageKey } from "./i18n";
import type { Name } from "./icons";

const PLUGIN_ICONS: Record<string, Name> = {
  background: "image",
  browser: "globe",
  dev: "activity",
  schedule: "clock",
  sessions: "message",
  terminal: "terminal",
  memory: "brain",
  worktree: "branch",
};

const DECLARED_ICONS = new Set<Name>(Object.values(PLUGIN_ICONS));

export function pluginDisplayIcon(id: string, declared?: string): Name {
  if (declared && DECLARED_ICONS.has(declared as Name)) return declared as Name;
  return PLUGIN_ICONS[id] ?? "plug";
}

const NAME_KEYS: Record<string, MessageKey> = {
  background: "plugin.background.name",
  browser: "plugin.browser.name",
  dev: "plugin.dev.name",
  schedule: "plugin.schedule.name",
  sessions: "plugin.sessions.name",
  terminal: "plugin.terminal.name",
  memory: "plugin.memory.name",
  worktree: "plugin.worktree.name",
};

const DESCRIPTION_KEYS: Record<string, MessageKey> = {
  background: "plugin.background.description",
  browser: "plugin.browser.description",
  dev: "plugin.dev.description",
  schedule: "plugin.schedule.description",
  sessions: "plugin.sessions.description",
  terminal: "plugin.terminal.description",
  memory: "plugin.memory.description",
  worktree: "plugin.worktree.description",
};

const SUMMARY_KEYS: Record<string, MessageKey> = {
  background: "plugin.background.summary",
  browser: "plugin.browser.summary",
  dev: "plugin.dev.summary",
  schedule: "plugin.schedule.summary",
  sessions: "plugin.sessions.summary",
  terminal: "plugin.terminal.summary",
  memory: "plugin.memory.summary",
  worktree: "plugin.worktree.summary",
};

export function pluginDisplayName(id: string, fallback: string): string {
  const key = NAME_KEYS[id];
  return key ? t(key) : fallback;
}

export function pluginDisplayDescription(id: string, fallback = ""): string {
  const key = DESCRIPTION_KEYS[id];
  return key ? t(key) : fallback;
}

export function pluginDisplaySummary(id: string, fallback = ""): string {
  const key = SUMMARY_KEYS[id];
  return key ? t(key) : fallback;
}

const SETTING_KEYS: Record<string, MessageKey> = {
  "background.fit": "plugin.background.fit",
  "background.opacity": "plugin.background.opacity",
  "background.blur": "plugin.background.blur",
  "background.scrim": "plugin.background.scrim",
  "browser.protectedOrigins": "plugin.browser.protectedOrigins",
  "sessions.scope": "plugin.sessions.scope",
  "sessions.contactScope": "plugin.sessions.contactScope",
  "memory.maxPromptChars": "plugin.memory.maxPromptChars",
  "memory.maxEntries": "plugin.memory.maxEntries",
  "memory.maxEntryChars": "plugin.memory.maxEntryChars",
};

const SETTING_DESCRIPTION_KEYS: Record<string, MessageKey> = {
  "background.fit": "plugin.background.fit.description",
  "background.opacity": "plugin.background.opacity.description",
  "background.blur": "plugin.background.blur.description",
  "background.scrim": "plugin.background.scrim.description",
  "browser.protectedOrigins": "plugin.browser.protectedOrigins.description",
  "sessions.scope": "plugin.sessions.scope.description",
  "sessions.contactScope": "plugin.sessions.contactScope.description",
  "memory.maxPromptChars": "plugin.memory.maxPromptChars.description",
  "memory.maxEntries": "plugin.memory.maxEntries.description",
  "memory.maxEntryChars": "plugin.memory.maxEntryChars.description",
};

const SETTING_VALUE_KEYS: Record<string, MessageKey> = {
  "background.fit.cover": "plugin.background.fit.cover",
  "background.fit.contain": "plugin.background.fit.contain",
  "sessions.scope.workspace": "plugin.sessions.scope.workspace",
  "sessions.scope.global": "plugin.sessions.scope.global",
  "sessions.contactScope.created": "plugin.sessions.contactScope.created",
  "sessions.contactScope.workspace": "plugin.sessions.contactScope.workspace",
};

export function pluginSettingDescription(id: string, setting: string, fallback: string): string {
  const key = SETTING_DESCRIPTION_KEYS[`${id}.${setting}`];
  return key ? t(key) : fallback;
}

/** A setting's own label, in the app's words where it has them. */
export function pluginSettingTitle(id: string, setting: string, fallback: string): string {
  const key = SETTING_KEYS[`${id}.${setting}`];
  return key ? t(key) : fallback;
}

/** One structured section in a plugin's Guide tab. */
export interface PluginGuideSection {
  icon: Name;
  title: string;
  body: string;
  items?: string[];
}

const GUIDE_SPECS: Record<
  string,
  { icon: Name; title: MessageKey; body: MessageKey; items?: MessageKey[] }[]
> = {
  browser: [
    {
      icon: "plug",
      title: "plugin.browser.guide.howTitle",
      body: "plugin.browser.guide.howBody",
    },
    {
      icon: "sliders",
      title: "plugin.browser.guide.modesTitle",
      body: "plugin.browser.guide.modesBody",
      items: [
        "plugin.browser.guide.modeStrictItem",
        "plugin.browser.guide.modeSharedItem",
      ],
    },
    {
      icon: "globe",
      title: "plugin.browser.guide.controlsTitle",
      body: "plugin.browser.guide.controlsBody",
      items: [
        "plugin.browser.guide.controlMenuItem",
        "plugin.browser.guide.controlBadgeItem",
        "plugin.browser.guide.controlStopItem",
      ],
    },
    {
      icon: "shield",
      title: "plugin.browser.guide.privacyTitle",
      body: "plugin.browser.guide.privacyBody",
      items: [
        "plugin.browser.guide.privacyPasswordItem",
        "plugin.browser.guide.privacyNetworkItem",
      ],
    },
  ],
  memory: [
    {
      icon: "brain",
      title: "plugin.memory.guide.whenTitle",
      body: "plugin.memory.guide.whenBody",
      items: [
        "plugin.memory.guide.whenKeepItem",
        "plugin.memory.guide.whenSkipItem",
      ],
    },
    {
      icon: "folder",
      title: "plugin.memory.guide.scopeTitle",
      body: "plugin.memory.guide.scopeBody",
      items: [
        "plugin.memory.guide.scopeGlobalItem",
        "plugin.memory.guide.scopeWorkspaceItem",
      ],
    },
    {
      icon: "shield",
      title: "plugin.memory.guide.controlTitle",
      body: "plugin.memory.guide.controlBody",
    },
  ],
  worktree: [
    {
      icon: "branch",
      title: "plugin.worktree.guide.whenTitle",
      body: "plugin.worktree.guide.whenBody",
      items: [
        "plugin.worktree.guide.whenParallelItem",
        "plugin.worktree.guide.whenCurrentItem",
      ],
    },
    {
      icon: "folder",
      title: "plugin.worktree.guide.manageTitle",
      body: "plugin.worktree.guide.manageBody",
    },
  ],
};

export function pluginDisplayGuide(id: string): PluginGuideSection[] {
  const specs = GUIDE_SPECS[id];
  if (!specs) return [];
  return specs.map((spec) => ({
    icon: spec.icon,
    title: t(spec.title),
    body: t(spec.body),
    ...(spec.items ? { items: spec.items.map((key) => t(key)) } : {}),
  }));
}

/** One of a setting's values, in the app's words where it has them. */
export function pluginSettingValueLabel(id: string, setting: string, value: string): string {
  const key = SETTING_VALUE_KEYS[`${id}.${setting}.${value}`];
  return key ? t(key) : value;
}
