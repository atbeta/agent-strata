import { createSignal, For, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { RangeField } from "@/components/ui/range-field";
import { Switch } from "@/components/ui/switch";
import { setPluginLifecycle, setPluginSettings } from "./api";
import { BackgroundImageSettings } from "./background-image-settings";
import { explain, fadeSignal } from "./errors";
import { t } from "./i18n";
import { Icon } from "./icons";
import {
  pluginSettingDescription,
  pluginSettingTitle,
  pluginSettingValueLabel,
} from "./plugin-display";
import { pluginSummaries, refreshPlugins } from "./plugin-registry";
import { Card, Group, Row, Segmented } from "./settings-blocks";

/**
 * Custom window background settings, presented under Interface rather than
 * Built-in Capabilities so visual appearance stays together with themes and
 * fonts. Backed by the existing `background` plugin lifecycle & settings API.
 */
export function InterfaceBackgroundSettings() {
  const plugin = () => pluginSummaries().find((p) => p.id === "background");
  const [busy, setBusy] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [draft, setDraft] = createSignal<Record<string, string>>({});
  const [saved, setSaved] = fadeSignal("");
  const [err, setErr] = fadeSignal("");

  const enabled = () => {
    const p = plugin();
    return Boolean(p && p.state !== "disabled");
  };

  const toggle = async (next: boolean) => {
    setBusy(true);
    setErr("");
    try {
      await setPluginLifecycle("background", next ? "enable" : "disable");
      await refreshPlugins();
    } catch (e) {
      setErr(explain(e, "error.background"));
    } finally {
      setBusy(false);
    }
  };

  const settingValue = (key: string): unknown =>
    draft()[key] ?? plugin()?.settings?.values[key];

  const updateDraft = (key: string, value: string) => {
    setDraft((cur) => ({ ...cur, [key]: value }));
  };

  const hasDraft = () => Object.keys(draft()).length > 0;

  const save = async () => {
    const p = plugin();
    if (!p?.settings || !hasDraft()) return;
    const propsSchema = p.settings.schema.properties;
    const values: Record<string, unknown> = {};
    for (const [key, text] of Object.entries(draft())) {
      const schema = propsSchema[key];
      if (!schema) continue;
      if (schema.type === "number") {
        const parsed = Number(text);
        if (Number.isFinite(parsed)) values[key] = parsed;
      } else {
        values[key] = text;
      }
    }
    setSaving(true);
    setErr("");
    try {
      await setPluginSettings("background", values);
      setDraft({});
      await refreshPlugins();
      setSaved(t("settings.plugins.settings.saved"));
    } catch (e) {
      setErr(explain(e, "error.background"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Show when={plugin()}>
      {(bg) => (
        <Group label={t("plugin.background.name")} hint={t("plugin.background.summary")}>
          <Card>
            <Row
              label={t("plugin.background.name")}
              hint={t("plugin.background.description")}
              note={
                <Show when={err()}>
                  <p role="alert" class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
                    <Icon name="alert" class="size-3 shrink-0" />
                    {err()}
                  </p>
                </Show>
              }
            >
              <Switch
                checked={enabled()}
                disabled={busy() || bg().state === "starting" || bg().state === "stopping"}
                aria-label={t("plugin.background.name")}
                onChange={(next) => void toggle(next)}
              />
            </Row>

            <Show when={enabled()}>
              <div class="py-3">
                <BackgroundImageSettings onChanged={refreshPlugins} />
              </div>

              <Show when={bg().settings}>
                {(settings) => (
                  <>
                    <For each={Object.entries(settings().schema.properties)}>
                      {([key, setting]) => (
                        <Row
                          label={pluginSettingTitle("background", key, setting.title ?? key)}
                          hint={
                            setting.description
                              ? pluginSettingDescription("background", key, setting.description)
                              : undefined
                          }
                        >
                          <Show when={setting.type === "enum"}>
                            <Segmented
                              label={pluginSettingTitle("background", key, key)}
                              value={String(settingValue(key) ?? "")}
                              options={(setting.enum ?? []).map((value) => ({
                                id: value,
                                label: pluginSettingValueLabel("background", key, value),
                              }))}
                              onChange={(value) => updateDraft(key, value)}
                            />
                          </Show>
                          <Show
                            when={
                              setting.type === "number" &&
                              setting.minimum !== undefined &&
                              setting.maximum !== undefined
                            }
                          >
                            <div class="flex h-8 w-full items-center gap-3">
                              <RangeField
                                min={setting.minimum}
                                max={setting.maximum}
                                step={setting.step ?? 1}
                                value={String(settingValue(key) ?? "")}
                                aria-label={pluginSettingTitle("background", key, key)}
                                onInput={(e) => updateDraft(key, e.currentTarget.value)}
                              />
                              <span class="w-14 shrink-0 text-right text-2xs tabular-nums text-muted-foreground">
                                {String(settingValue(key) ?? "")}
                                {setting.unit}
                              </span>
                            </div>
                          </Show>
                        </Row>
                      )}
                    </For>
                    <Show when={hasDraft() || saved()}>
                      <div class="flex items-center justify-end gap-2 py-3">
                        <Show
                          when={hasDraft()}
                          fallback={
                            <p role="status" class="flex items-center gap-1.5 text-xs text-emerald-500">
                              <Icon name="check" class="size-3.5" />
                              {saved()}
                            </p>
                          }
                        >
                          <Button
                            type="button"
                            size="sm"
                            variant="quiet"
                            disabled={saving()}
                            onClick={() => setDraft({})}
                          >
                            {t("confirm.cancel")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={saving()}
                            aria-busy={saving()}
                            onClick={() => void save()}
                          >
                            {saving()
                              ? t("settings.plugins.settings.saving")
                              : t("settings.plugins.settings.saveOnly")}
                          </Button>
                        </Show>
                      </div>
                    </Show>
                  </>
                )}
              </Show>
            </Show>
          </Card>
        </Group>
      )}
    </Show>
  );
}
