import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { APP_NAME, BRAND, SOURCE_URL, brandText } from "./app-name";
import { openOpencodeLog } from "./opencode-runtime";
import { settled } from "./resource";
import { inDesktopShell } from "./shell";
import { logoutWeb, webSession } from "./web-auth";
import { LOCALES, LOCALE_LABEL, locale, setLocale, t, type Locale } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { Icon } from "./icons";
import {
  readDensity,
  readScheme,
  readShape,
  readTheme,
  resolvedScheme,
  saveAppearance,
  THEME_GROUPS,
  themeMeta,
  type ColorScheme,
  type Density,
  type ResolvedScheme,
  type Shape,
  type Theme,
  type ThemeId,
} from "./theme";
import { contentW, setContentWidth } from "./session-chrome";
import { CONTENT_W_DEFAULT, CONTENT_W_MAX, CONTENT_W_MIN } from "./content-width";
import {
  BUNDLED_MONO_FONT,
  isInstalled,
  readFonts,
  saveFonts,
  type CodeLeading,
  type ContentSize,
  type FontChoice,
} from "./font";
import { NotificationSettings } from "./notification-settings";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { Switch } from "@/components/ui/switch";
import { TextFieldInput } from "@/components/ui/text-field";
import { RangeField } from "@/components/ui/range-field";
import { Card, Group, Row, Segmented, pickerTrigger } from "./settings-blocks";
import { BackendSettings } from "./backend-settings";
import type { ConnectionsCtl } from "./use-connections";
import { connectionName } from "./connection-name";
import { PolicyEditor } from "./policy";
import { ProviderSettings } from "./providers";
import { PluginSettings } from "./plugin-settings";
import { SkillSettings } from "./skill-settings";
import { McpSettings } from "./mcp-settings";
import { DataSettings } from "./data-settings";
import { InterfaceBackgroundSettings } from "./interface-background-settings";
import { BundleExportRow } from "./bundle-export";
import { SETTINGS_SECTIONS, settingsSection } from "./settings-sections";
import { handleRovingKey } from "./roving-key";
import { ShapePicker } from "./shape-picker";

const CODE_PRESETS = [
  "SF Mono",
  "Menlo",
  "Cascadia Code",
  "Cascadia Mono",
  "Consolas",
  "JetBrains Mono",
  "Sarasa Gothic SC",
  "Maple Mono",
];

const UI_PRESETS = [
  "PingFang SC",
  "Segoe UI",
  "Microsoft YaHei",
  "Inter",
  "Noto Sans",
  "Source Han Sans SC",
];

const PREVIEW_CODE = `const greeting = "你好";
const width = (ch: string) =>
  ch.codePointAt(0)! >= 255 && ch !== " " ? 2 : 1;`;

// The source link comes from the brand, so a white-label build points wherever
// its own build points rather than at the upstream repository.

/**
 * A font picker that shows what is chosen. The dropdown carries the families
 * this computer actually has, and anything else is reached through one text
 * field — so the control always reads back what the app is using, instead of
 * leaving a free-text box that no longer agrees with the row above it.
 */
function FontPicker(props: {
  label: string;
  value: string;
  defaultLabel: string;
  presets: string[];
  mono?: boolean;
  onChange: (family: string) => void;
}) {
  const [editing, setEditing] = createSignal(false);
  // Availability cannot change while the window is open, so it is asked once.
  const available = createMemo(() => props.presets.filter((name) => isInstalled(name)));
  const chosen = () => (props.value === "" ? props.defaultLabel : props.value);
  const missing = () => props.value !== "" && !isInstalled(props.value);

  return (
    <div class="w-full">
      <DropdownMenu>
        <DropdownMenuTrigger class={pickerTrigger}>
          <span class={`truncate ${missing() ? "text-destructive" : ""}`}>{chosen()}</span>
          <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent class="max-h-72 w-[var(--kb-popper-anchor-width)] overflow-y-auto">
          <DropdownMenuItem class="justify-between gap-2" onSelect={() => props.onChange("")}>
            <span class="truncate">{props.defaultLabel}</span>
            <Show when={props.value === ""}>
              <Icon name="check" class="size-3 shrink-0 text-foreground" />
            </Show>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <For each={available()}>
            {(name) => (
              <DropdownMenuItem
                class="justify-between gap-2 text-xs"
                onSelect={() => props.onChange(name)}
              >
                <span
                  class="truncate"
                  style={{ "font-family": `"${name}", ${props.mono ? "monospace" : "sans-serif"}` }}
                >
                  {name}
                </span>
                <Show when={props.value === name}>
                  <Icon name="check" class="size-3 shrink-0 text-foreground" />
                </Show>
              </DropdownMenuItem>
            )}
          </For>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setEditing(true)}>
            {t("settings.font.custom")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Show when={editing() || missing()}>
        <TextFieldInput
          size="sm"
          class="mt-2"
          placeholder={t("settings.font.placeholder")}
          aria-label={props.label}
          value={props.value}
          onInput={(e) => props.onChange(e.currentTarget.value)}
          onBlur={() => setEditing(false)}
        />
      </Show>
      <Show when={missing()}>
        <p class="mt-1.5 text-2xs leading-4 text-destructive">{t("settings.font.missing")}</p>
      </Show>
    </div>
  );
}

/** Three marks from the palette: the page, a surface on it, and the accent. */
function ThemeSwatch(props: { theme: Theme; scheme: ResolvedScheme }) {
  const colors = () => props.theme.swatch[props.scheme];
  return (
    <span
      class="inline-flex shrink-0 items-center -space-x-0.5 rounded-full bg-foreground/[0.06] p-[2px] ring-1 ring-border/70"
      aria-hidden="true"
    >
      <span
        class="size-3 rounded-full ring-1 ring-inset ring-foreground/25"
        style={{ background: colors().background }}
      />
      <span
        class="size-3 rounded-full ring-1 ring-inset ring-foreground/25"
        style={{ background: colors().surface }}
      />
      <span
        class="size-3 rounded-full ring-1 ring-inset ring-foreground/25"
        style={{ background: colors().accent }}
      />
    </span>
  );
}

/**
 * A palette is chosen by name, with its own colours in front of it. The swatch
 * follows the current scheme, so the picker previews the rendering the reader
 * would actually get rather than always showing the dark one.
 */
export function ThemePicker(props: {
  label: string;
  value: ThemeId;
  scheme: ResolvedScheme;
  onChange: (id: ThemeId) => void;
}) {
  const current = () => themeMeta(props.value);
  // A flyout needs a second menu's width and a precise pointer path.
  // Keep the menu anchored and swap only its rows, including for touch.
  type Group = "classic" | "vivid";
  const [group, setGroup] = createSignal<Group>();
  let menu!: HTMLDivElement;
  const navigate = (next?: Group) => {
    const previous = group();
    setGroup(next);
    const target = next ? "[data-palette]" : `[data-theme-group="${previous}"]`;
    // Wait for the new menu collection to finish assigning its initial focus.
    requestAnimationFrame(() => {
      if (menu.hasAttribute("data-expanded")) menu.querySelector<HTMLElement>(target)?.focus();
    });
  };
  const item = (theme: Theme) => (
    <DropdownMenuItem data-palette={theme.id} onSelect={() => props.onChange(theme.id)}>
      <ThemeSwatch theme={theme} scheme={props.scheme} />
      <span class="min-w-0 flex-1 truncate">{theme.name}</span>
      <Show when={theme.id === props.value}>
        <Icon name="check" class="ml-auto size-3 shrink-0" />
      </Show>
    </DropdownMenuItem>
  );
  return (
    <div class="w-full">
      <DropdownMenu onOpenChange={(open) => { if (open) setGroup(undefined); }}>
        <DropdownMenuTrigger class={pickerTrigger} aria-label={props.label}>
          <span class="flex min-w-0 items-center gap-2">
            <ThemeSwatch theme={current()} scheme={props.scheme} />
            <span class="truncate">{current().name}</span>
          </span>
          <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          ref={menu}
          class="max-h-80 w-[var(--kb-popper-anchor-width)] overflow-y-auto"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" || !group()) return;
            event.preventDefault();
            navigate();
          }}
        >
          <Show when={group()}>
            <DropdownMenuItem closeOnSelect={false} onSelect={() => navigate()}>
              <Icon name="arrow-left" class="size-3.5" />
              {t("settings.theme.back")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </Show>
          <For each={THEME_GROUPS[group() ?? "featured"]}>{item}</For>
          <Show when={!group()}>
            <DropdownMenuSeparator />
            <For each={["classic", "vivid"] as const}>
              {(id) => (
                <DropdownMenuItem
                  data-theme-group={id}
                  closeOnSelect={false}
                  onSelect={() => navigate(id)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowRight") return;
                    event.preventDefault();
                    navigate(id);
                  }}
                >
                  <span class="flex min-w-0 flex-1 items-center gap-1.5">
                    <span class="truncate">{t(`settings.theme.${id}`)}</span>
                    <Show when={THEME_GROUPS[id].includes(current())}>
                      <span
                        data-active-theme-group=""
                        aria-hidden="true"
                        class="size-1.5 shrink-0 rounded-full bg-primary"
                      />
                    </Show>
                  </span>
                  <Icon name="chevron-right" class="size-3 shrink-0 text-faint-foreground" />
                </DropdownMenuItem>
              )}
            </For>
          </Show>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

const SCHEMES = (): { id: ColorScheme; label: string }[] => [
  { id: "dark", label: t("settings.scheme.dark") },
  { id: "light", label: t("settings.scheme.light") },
  { id: "system", label: t("settings.scheme.system") },
];

/** How corners and edges are drawn. Its own row, because it is not a palette:
 *  a reader who wants square corners wants them in the colours they already
 *  read in, and a theme that carried its own geometry would ask them to change
 *  colour to get it. */
const SHAPE_OPTIONS = (): { id: Shape; label: string }[] => [
  { id: "soft", label: t("settings.shape.soft") },
  { id: "lifted", label: t("settings.shape.lifted") },
  { id: "outline", label: t("settings.shape.outline") },
  { id: "angular", label: t("settings.shape.angular") },
];

const DENSITY_OPTIONS = (): { id: Density; label: string }[] => [
  { id: "compact", label: t("settings.density.compact") },
  { id: "standard", label: t("settings.density.standard") },
  { id: "relaxed", label: t("settings.density.relaxed") },
];

export function SettingsPage(props: { section?: string; plugin?: string; skill?: string; conns: ConnectionsCtl }) {
  const section = () => settingsSection(props.section);
  const [scheme, setScheme] = createSignal<ColorScheme>(readScheme());
  const [theme, setTheme] = createSignal<ThemeId>(readTheme());
  const [shape, setShape] = createSignal<Shape>(readShape());
  const [density, setDensity] = createSignal<Density>(readDensity());
  const [diagNote, setDiagNote] = fadeSignal("");
  const [diagErr, setDiagErr] = fadeSignal("");
  const [fonts, setFonts] = createSignal<FontChoice>(readFonts());
  const [fontPreviewOpen, setFontPreviewOpen] = createSignal(false);
  const [webRequired] = createResource(async () => (inDesktopShell() ? false : (await webSession()).required));

  const patchFonts = (patch: Partial<FontChoice>) => {
    const next = { ...fonts(), ...patch };
    setFonts(next);
    saveFonts(next);
  };

  const unreachedBackends = () =>
    (settled(props.conns.conns)?.connections ?? [])
      .filter((conn) => conn.plugins === false)
      .map((conn) => connectionName(conn));

  const openLog = async () => {
    setDiagErr("");
    setDiagNote("");
    try {
      const path = await openOpencodeLog();
      setDiagNote(t("settings.about.logOpened", { path }));
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      setDiagErr(message.includes("log file") ? t("settings.about.noLog") : explain(e, "error.openLog"));
    }
  };

  const pickScheme = (next: ColorScheme) => {
    setScheme(next);
    saveAppearance({ theme: theme(), scheme: next, shape: shape(), density: density() });
  };

  const pickTheme = (next: ThemeId) => {
    setTheme(next);
    saveAppearance({ theme: next, scheme: scheme(), shape: shape(), density: density() });
  };

  const pickShape = (next: Shape) => {
    setShape(next);
    saveAppearance({ theme: theme(), scheme: scheme(), shape: next, density: density() });
  };

  const pickDensity = (next: Density) => {
    setDensity(next);
    saveAppearance({ theme: theme(), scheme: scheme(), shape: shape(), density: next });
  };

  const readingWidthText = () => {
    const boundary =
      contentW() === CONTENT_W_MIN
        ? t("settings.readingWidth.min")
        : contentW() === CONTENT_W_MAX
          ? t("settings.readingWidth.max")
          : "";
    return `${contentW()}px${boundary ? ` · ${boundary}` : ""}`;
  };

  const sectionItems: HTMLButtonElement[] = [];
  let page!: HTMLDivElement;
  // Switching via the pinned navigation can leave the next section halfway
  // down the page. Keep focus on the tab while bringing its heading into view.
  createEffect(on(section, () => {
    const scroller = page.parentElement;
    if (scroller) scroller.scrollTop = 0;
  }, { defer: true }));
  const selectSection = (id: string) => {
    location.hash = id === SETTINGS_SECTIONS[0].id ? "/settings" : `/settings/${id}`;
  };

  const activeMeta = () =>
    SETTINGS_SECTIONS.find((item) => item.id === section()) ?? SETTINGS_SECTIONS[0];
  const wideSection = () =>
    section() === "plugins" || section() === "skills" || section() === "mcp";
  const navDividerBefore = new Set(["backends", "about"]);

  return (
    <div ref={page} class="mx-auto flex w-full max-w-[78rem] flex-col items-start gap-5 px-5 py-6 @min-[880px]/main:flex-row @min-[880px]/main:gap-8 @min-[880px]/main:p-8">
      {/* Pin the flex item itself. A sticky nav in a wrapper of the same
          height has no room to travel. Narrow windows keep wrapping tabs. */}
      <div class="w-full shrink-0 @min-[880px]/main:sticky @min-[880px]/main:top-8 @min-[880px]/main:w-fit @min-[880px]/main:min-w-44 @min-[880px]/main:border-r @min-[880px]/main:border-border/55 @min-[880px]/main:pr-6">
        <nav class="flex flex-wrap gap-1 @min-[880px]/main:flex-col @min-[880px]/main:gap-0.5" role="tablist" aria-label={t("settings.title")}>
          <For each={SETTINGS_SECTIONS}>
            {(item, index) => (
              <>
                <Show when={navDividerBefore.has(item.id)}>
                  <div
                    aria-hidden="true"
                    class="hidden @min-[880px]/main:my-2 @min-[880px]/main:block @min-[880px]/main:border-t @min-[880px]/main:border-border/55"
                  />
                </Show>
                <RowButton
                  ref={(el) => (sectionItems[index()] = el)}
                  role="tab"
                  id={`settings-tab-${item.id}`}
                  aria-selected={section() === item.id}
                  aria-controls="settings-panel"
                  tabIndex={section() === item.id ? 0 : -1}
                  class={`w-auto shrink-0 whitespace-nowrap px-2.5 py-1.5 @min-[880px]/main:w-full ${
                    section() === item.id
                      ? "font-medium bg-accent text-foreground hover:bg-accent"
                      : "font-normal text-muted-foreground hover:text-foreground"
                  }`}
                  active={section() === item.id}
                  onClick={() => selectSection(item.id)}
                  onKeyDown={(event) =>
                    handleRovingKey(event, index(), SETTINGS_SECTIONS, selectSection, sectionItems)
                  }
                >
                  <Icon
                    name={item.icon}
                    class={`size-3.5 shrink-0 ${section() === item.id ? "text-foreground" : "text-faint-foreground"}`}
                  />
                  {t(item.label)}
                </RowButton>
              </>
            )}
          </For>
        </nav>
      </div>

      <div class={`w-full min-w-0 flex-1 ${wideSection() ? "max-w-5xl" : "max-w-3xl"}`}>
        <header class="mb-6 border-b border-border/60 pt-1 pb-3.5">
          <h1 class="text-base font-semibold tracking-tight text-foreground">
            {t(activeMeta().label)}
          </h1>
        </header>

      <div role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${section()}`} class="[&>section:first-child]:mt-0">
      <Show when={section() === "interface"}>
      <Group label={t("settings.appearance")} hint={t("settings.appearance.hint")}>
        <Card>
          {/* Right-aligned like every other row on the page — a bare Segmented
              under the group heading was the ragged edge that Row prevents. */}
          <Row label={t("settings.scheme")}>
            <Segmented
              label={t("settings.scheme")}
              value={scheme()}
              onChange={(id) => pickScheme(id as ColorScheme)}
              options={SCHEMES()}
            />
          </Row>

          <Row label={t("settings.theme")} hint={t("settings.theme.hint")}>
            <ThemePicker
              label={t("settings.theme")}
              value={theme()}
              scheme={resolvedScheme(scheme())}
              onChange={pickTheme}
            />
          </Row>

          <Row label={t("settings.shape")} hint={t("settings.shape.hint")}>
            <ShapePicker
              label={t("settings.shape")}
              value={shape()}
              scheme={resolvedScheme(scheme())}
              onChange={pickShape}
              options={SHAPE_OPTIONS()}
            />
          </Row>

          <Row label={t("settings.density")} hint={t("settings.density.hint")}>
            <Segmented
              label={t("settings.density")}
              value={density()}
              onChange={(id) => pickDensity(id as Density)}
              options={DENSITY_OPTIONS()}
            />
          </Row>
          <Row label={t("settings.readingWidth")} hint={t("settings.readingWidth.hint")}>
            <div class="flex w-full items-center gap-2">
              <RangeField
                id="reading-width"
                aria-label={t("settings.readingWidth")}
                min={CONTENT_W_MIN}
                max={CONTENT_W_MAX}
                step={16}
                value={contentW()}
                aria-valuetext={readingWidthText()}
                onInput={(event) => setContentWidth(Number(event.currentTarget.value))}
              />
              <output for="reading-width" class="w-20 shrink-0 text-right text-2xs text-muted-foreground tabular-nums">
                {readingWidthText()}
              </output>
              <Button type="button" variant="quiet" size="xs" onClick={() => setContentWidth(CONTENT_W_DEFAULT)}>
                {t("settings.font.default")}
              </Button>
            </div>
          </Row>

          <Row label={t("settings.language")}>
            {/* Each language in its own name. "English" is not a translation of
                "英文" to someone who cannot read the one they are looking at. */}
            <Segmented
              label={t("settings.language")}
              value={locale()}
              onChange={(id) => setLocale(id as Locale)}
              options={LOCALES.map((id) => ({ id, label: LOCALE_LABEL[id] }))}
            />
          </Row>
        </Card>
      </Group>

      <Group
        label={t("settings.font.group")}
        hint={t("settings.font.hint")}
        aside={
          <Button
            type="button"
            size="xs"
            variant="quiet"
            class="gap-1 text-2xs text-muted-foreground hover:text-foreground"
            aria-expanded={fontPreviewOpen()}
            onClick={() => setFontPreviewOpen((open) => !open)}
          >
            <Icon name={fontPreviewOpen() ? "eye-off" : "eye"} class="size-3.5" />
            {fontPreviewOpen() ? t("settings.font.previewHide") : t("settings.font.previewShow")}
          </Button>
        }
      >
        <Card>
          <Show when={fontPreviewOpen()}>
            {/* Size the label column to the current language. Full-bleed sticky
                header keeps interface, prose, and code samples visible while
                adjusting the controls below without leaking scrolling rows at
                the card edges. */}
            <div class="sticky top-0 z-10 -mx-4 grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 rounded-t-lg bg-card px-4 py-4">
              <span class="text-2xs text-faint-foreground">{t("settings.font.ui")}</span>
              <span class="truncate text-sm text-foreground">{t("settings.font.sample")}</span>
              <span class="text-2xs text-faint-foreground">{t("settings.font.prose")}</span>
              <span class="md truncate text-sm text-foreground">{t("settings.font.proseSample")}</span>
              <span class="text-2xs text-faint-foreground">{t("settings.font.code")}</span>
              <pre class="code-content overflow-x-auto rounded-md bg-secondary/35 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre">{PREVIEW_CODE}</pre>
            </div>
          </Show>

          <Row label={t("settings.font.ui")}>
            <FontPicker
              label={t("settings.font.ui")}
              value={fonts().ui}
              defaultLabel={t("settings.font.system")}
              presets={UI_PRESETS}
              onChange={(ui) => patchFonts({ ui })}
            />
          </Row>

          <Row label={t("settings.font.code")}>
            <FontPicker
              label={t("settings.font.code")}
              value={fonts().code}
              defaultLabel={t("settings.font.bundled", { name: BUNDLED_MONO_FONT })}
              presets={CODE_PRESETS}
              mono
              onChange={(code) => patchFonts({ code })}
            />
          </Row>

          <Row label={t("settings.font.terminal")} hint={t("settings.font.terminal.hint")}>
            <FontPicker
              label={t("settings.font.terminal")}
              value={fonts().terminal}
              defaultLabel={t("settings.font.followCode", { name: fonts().code || BUNDLED_MONO_FONT })}
              presets={CODE_PRESETS}
              mono
              onChange={(terminal) => patchFonts({ terminal })}
            />
          </Row>

          <Row label={t("settings.font.size")} hint={t("settings.font.size.hint")}>
            <Segmented
              label={t("settings.font.size")}
              value={fonts().size}
              options={[
                { id: "sm", label: t("settings.font.size.sm") },
                { id: "", label: t("settings.font.size.normal") },
                { id: "lg", label: t("settings.font.size.lg") },
                { id: "xl", label: t("settings.font.size.xl") },
              ]}
              onChange={(size) => patchFonts({ size: size as ContentSize | "" })}
            />
          </Row>

          <Row label={t("settings.font.leading")}>
            <Segmented
              label={t("settings.font.leading")}
              value={fonts().leading}
              options={[
                { id: "compact", label: t("settings.font.leading.compact") },
                { id: "", label: t("settings.font.leading.normal") },
                { id: "relaxed", label: t("settings.font.leading.relaxed") },
              ]}
              onChange={(leading) => patchFonts({ leading: leading as CodeLeading | "" })}
            />
          </Row>

          <Row label={t("settings.font.ligatures")} hint={t("settings.font.ligatures.hint")}>
            <Switch
              checked={fonts().ligatures}
              aria-label={t("settings.font.ligatures")}
              onChange={(next) => patchFonts({ ligatures: next })}
            />
          </Row>
        </Card>
      </Group>

      <InterfaceBackgroundSettings />

      </Show>

      <Show when={section() === "notifications"}>
        <NotificationSettings />
      </Show>

      <Show when={section() === "backends"}>
        <BackendSettings conns={props.conns} />
      </Show>


      <Show when={section() === "skills"}>
        <SkillSettings conns={props.conns} skillId={props.skill} />
      </Show>

      <Show when={section() === "mcp"}>
        <McpSettings conns={props.conns} />
      </Show>

      <Show when={section() === "models"}>
      {/* Filling a key is a first-run task, not runtime surgery: it gets its
          own section instead of the bottom of the process manager. The keys
          themselves are written to OpenCode either way. */}
      <ProviderSettings conns={props.conns} />
      </Show>

      <Show when={section() === "plugins"}>
        <PluginSettings pluginId={props.plugin} unreached={unreachedBackends()} />
      </Show>

      <Show when={section() === "permission"}>
      {/* Policy is global to strata rather than to one backend, so it is not
          filed under OpenCode. It lives here as the editor itself: one place
          to reach it, and the deep link is the section. */}
      <PolicyEditor />
      </Show>

      <Show when={section() === "about"}>
      {/* The caption bar already carries the mark, but only at 24px and only
          when the window draws its own title bar. This is the one surface that
          states the build outright — the first thing anyone checks before
          filing a bug — so the icon is worth showing at a readable size. */}
      <Group>
        <Card>
          <div class="flex flex-col items-center py-7 text-center">
            <div class="size-14 overflow-hidden rounded-[13px] ring-1 ring-foreground/10">
              <img
                src="/favicon.svg"
                alt=""
                draggable={false}
                class="-m-1 block size-16 max-w-none"
              />
            </div>
            <div class="mt-3 flex items-center gap-2">
              <span class="text-base font-semibold tracking-tight text-foreground">{APP_NAME}</span>
              <span class="rounded-sm bg-secondary/70 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                v{__APP_VERSION__}
              </span>
            </div>
            <p class="mt-1 max-w-md text-xs leading-5 text-muted-foreground">
              {t("settings.about.tagline")}
            </p>
          </div>

          <Row
            label={brandText(BRAND.sourceTitle) || t("settings.about.source")}
            hint={brandText(BRAND.sourceHint) || t("settings.about.sourceHint")}
            controlClass="w-auto"
          >
            <Show when={SOURCE_URL}>
              <a
                href={SOURCE_URL}
                target="_blank"
                rel="noreferrer"
                class="inline-flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                <Icon name="globe" class="size-3.5 shrink-0" />
                <span class="truncate">{brandText(BRAND.sourceLabel) || SOURCE_URL}</span>
              </a>
            </Show>
          </Row>

          <Show when={settled(webRequired)}>
            <Row label={t("web.signOut")} hint={t("web.signOutHint")}>
              <Button type="button" size="sm" variant="outline" onClick={() => void logoutWeb()}>
                {t("web.signOutAction")}
              </Button>
            </Row>
          </Show>
        </Card>
      </Group>
      <DataSettings />
      <Group label={t("settings.about.reportGroup")}>
        <Card>
          <BundleExportRow />
          <Show when={inDesktopShell()}>
            <Row
              label={t("settings.about.logLabel")}
              hint={t("settings.about.logHint")}
              controlClass="w-auto"
              note={
                <Show when={diagNote() || diagErr()}>
                  <p
                    role={diagErr() ? "alert" : "status"}
                    class={`mt-1.5 flex items-center gap-1.5 text-2xs ${
                      diagErr() ? "text-destructive" : "text-muted-foreground"
                    }`}
                  >
                    <Icon name={diagErr() ? "alert" : "check"} class="size-3 shrink-0" />
                    {diagErr() || diagNote()}
                  </p>
                </Show>
              }
            >
              <Button type="button" size="sm" variant="outline" onClick={() => void openLog()}>
                {t("settings.about.openLog")}
              </Button>
            </Row>
          </Show>
        </Card>
      </Group>
      </Show>
      </div>
      </div>
    </div>
  );
}
