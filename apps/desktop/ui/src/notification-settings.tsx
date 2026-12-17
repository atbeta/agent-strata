import { createResource, createSignal, Show } from "solid-js";
import { Switch } from "@/components/ui/switch";
import {
  disableNotify,
  enableNotify,
  readNotify,
  type NotifyKind,
} from "./notify";
import { readThinkingOpen, saveThinkingOpen } from "./thinking";
import {
  readRunStatusMode,
  readStallAfterMs,
  RUN_STATUS_MODES,
  saveRunStatusMode,
  saveStallAfterMs,
  STALL_CHOICES,
  type RunStatusMode,
} from "./run-status-pref";
import { readConfirmQuit, saveConfirmQuit } from "./quit-confirm";
import { inDesktopShell } from "./shell";
import { fadeSignal } from "./errors";
import { t } from "./i18n";
import { Icon } from "./icons";
import { Card, Group, Row, Segmented } from "./settings-blocks";
import { SoundSettings } from "./sound-settings";

export function NotificationSettings() {
  const [thinkingOpen, setThinkingOpen] = createSignal(readThinkingOpen());
  const [runMode, setRunMode] = createSignal<RunStatusMode>(readRunStatusMode());
  const [stallAfter, setStallAfter] = createSignal(readStallAfterMs());
  // The shell's file is the truth here, not the page: the toggle reads it back
  // rather than trusting a copy the webview keeps.
  const [confirmQuit, { mutate: setConfirmQuit }] = createResource(readConfirmQuit);
  const [notifyDone, setNotifyDone] = createSignal(readNotify("done"));
  const [notifyQuestion, setNotifyQuestion] = createSignal(readNotify("question"));
  const [notifyErr, setNotifyErr] = fadeSignal<{ kind: NotifyKind; text: string } | undefined>(undefined);

  const toggleNotify = async (kind: NotifyKind) => {
    const on = kind === "done" ? notifyDone() : notifyQuestion();
    const setOn = kind === "done" ? setNotifyDone : setNotifyQuestion;
    if (on) {
      disableNotify(kind);
      setOn(false);
      setNotifyErr(undefined);
      return;
    }
    const ok = await enableNotify(kind);
    setOn(readNotify(kind) && ok);
    setNotifyErr(ok ? undefined : { kind, text: t("settings.notify.blocked") });
    if (!ok) disableNotify(kind);
  };

  const notifyRow = (kind: NotifyKind, on: () => boolean) => (
    <Row
      label={t(`settings.notify.${kind}.title`)}
      note={
        <Show when={notifyErr()?.kind === kind}>
          <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
            <Icon name="alert" class="size-3 shrink-0" />
            {notifyErr()?.text}
          </p>
        </Show>
      }
    >
      <Switch
        checked={on()}
        aria-label={t(`settings.notify.${kind}.title`)}
        onChange={(next) => {
          if (next !== on()) void toggleNotify(kind);
        }}
      />
    </Row>
  );

  return (
    <>
      <Group label={t("settings.session.group")}>
        <Card>
          <Row label={t("settings.thinking.title")} hint={t("settings.thinking.hint")}>
            <Switch
              checked={thinkingOpen()}
              aria-label={t("settings.thinking.title")}
              onChange={(next) => {
                setThinkingOpen(next);
                saveThinkingOpen(next);
              }}
            />
          </Row>
          <Row label={t("settings.runStatus.title")} hint={t("settings.runStatus.hint")}>
            <Segmented
              label={t("settings.runStatus.title")}
              value={runMode()}
              options={RUN_STATUS_MODES.map((mode) => ({
                id: mode,
                label: t(`settings.runStatus.mode.${mode}`),
              }))}
              onChange={(id) => {
                const mode = id as RunStatusMode;
                setRunMode(mode);
                saveRunStatusMode(mode);
              }}
            />
          </Row>
          {/* The threshold only means anything while the line is drawn at all. */}
          <Show when={runMode() !== "off"}>
            <Row
              label={t("settings.runStatus.stall.title")}
              hint={t("settings.runStatus.stall.hint")}
            >
              <Segmented
                label={t("settings.runStatus.stall.title")}
                value={String(stallAfter())}
                options={STALL_CHOICES.map((ms) => ({
                  id: String(ms),
                  label: t("latency.s", { n: ms / 1000 }),
                }))}
                onChange={(id) => {
                  const ms = Number(id);
                  setStallAfter(ms);
                  saveStallAfterMs(ms);
                }}
              />
            </Row>
          </Show>
          {/* Quitting is a shell affair — a browser tab has no close request
              to intercept, so the row itself is desktop-only. */}
          <Show when={inDesktopShell()}>
            <Row label={t("settings.quitConfirm.title")} hint={t("settings.quitConfirm.hint")}>
              <Switch
                checked={confirmQuit() ?? false}
                aria-label={t("settings.quitConfirm.title")}
                onChange={(next) => {
                  setConfirmQuit(next);
                  void saveConfirmQuit(next);
                }}
              />
            </Row>
          </Show>
        </Card>
      </Group>
      <Group label={t("settings.notify.group")} hint={t("settings.notify.hint")}>
        <Card>
          {notifyRow("done", notifyDone)}
          {notifyRow("question", notifyQuestion)}
        </Card>
      </Group>
      <SoundSettings />
    </>
  );
}
