import { createSignal, Match, onCleanup, onMount, Switch } from "solid-js";
import { App } from "./App";
import { APP_NAME } from "./app-name";
import { Button } from "./components/ui/button";
import { TextField, TextFieldInput, TextFieldLabel } from "./components/ui/text-field";
import { t } from "./i18n";
import { loginWeb, onWebLock, webSession } from "./web-auth";

/**
 * The page a browser gets before the app.
 *
 * Web mode may ask for a password. Until that answer is known the app must
 * not mount: mounting it fires the session list, the stream and the backend
 * calls, all of which would come back locked and paint a startup failure
 * over a door that only needs a password.
 */
export function WebGate() {
  const [phase, setPhase] = createSignal<"pending" | "login" | "app">("pending");
  const [password, setPassword] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  onMount(() => {
    const stop = onWebLock(() => {
      setPassword("");
      setError("");
      setPhase("login");
    });
    onCleanup(stop);
    void webSession().then((session) => {
      setPhase(!session.required || session.ok ? "app" : "login");
    });
  });

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const value = password().trim();
    if (!value || busy()) return;
    setBusy(true);
    setError("");
    const result = await loginWeb(value);
    setBusy(false);
    if (result === "ok") {
      setPassword("");
      setPhase("app");
      return;
    }
    setError(t(result === "limited" ? "web.limited" : result === "offline" ? "web.offline" : "web.denied"));
  };

  return (
    <Switch>
      <Match when={phase() === "app"}>
        <App />
      </Match>
      <Match when={phase() === "login"}>
        <div class="flex h-full items-center justify-center bg-background px-6 py-10">
          <form class="w-full max-w-[420px]" onSubmit={(event) => void submit(event)}>
            <div class="flex items-center gap-2.5">
              <img src="/favicon.svg" alt="" draggable={false} class="size-8 shrink-0" />
              <span class="text-sm font-medium">{APP_NAME}</span>
            </div>
            <h1 class="mt-6 text-lg font-medium">{t("web.signIn")}</h1>
            <p class="mt-1.5 text-sm leading-6 text-muted-foreground">{t("web.hint")}</p>
            <TextField class="mt-6">
              <TextFieldLabel>{t("web.password")}</TextFieldLabel>
              <TextFieldInput
                type="password"
                name="password"
                autocomplete="current-password"
                autofocus
                value={password()}
                onInput={(event) => setPassword(event.currentTarget.value)}
              />
            </TextField>
            <p class="mt-2 min-h-5 text-2xs text-destructive" role="alert">
              {error()}
            </p>
            <Button type="submit" class="w-full" disabled={busy() || password().trim().length === 0}>
              {busy() ? t("web.submitting") : t("web.signIn")}
            </Button>
          </form>
        </div>
      </Match>
    </Switch>
  );
}
