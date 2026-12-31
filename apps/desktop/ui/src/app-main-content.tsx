import { Show, type Accessor } from "solid-js";
import { AutomationsView } from "./automations-view";
import { PageShell } from "./chrome";
import { CompareView } from "./compare";
import { Guarded } from "./error-boundary";
import { FleetView } from "./fleet-view";
import { t } from "./i18n";
import { settled } from "./resource";
import { sessionBackHref, type Route } from "./routes";
import { SessionDetail } from "./session-detail";
import { SettingsPage } from "./settings";
import { ConnectionEmpty, ConnectionNotice, type ConnectionsCtl } from "./use-connections";
import type { SchedulesController } from "./use-schedules";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

export interface AppMainContentProps {
  route: Accessor<Route>;
  settingsFrom: Accessor<Route | undefined>;
  conns: ConnectionsCtl;
  list: SessionListCtl;
  ws: WorkspaceCtl;
  schedules: SchedulesController;
  clock: Accessor<number>;
  usageKey: Accessor<number>;
  onOpenSession: (id: string) => void;
  onOpenAutomation: (id?: string) => void;
  onOpenProject: (dir: string) => void;
  onNewSession: (dir?: string, worktree?: boolean) => void;
}

export function AppMainContent(props: AppMainContentProps) {
  return (
    <main class="@container/main relative min-w-0 flex-1">
      <Guarded scope="main" page={props.route().name} resetOn={props.route}>
        <Show when={props.route().name === "fleet"}>
          <PageShell title={t("fleet.nav")}>
            <Show
              when={props.conns.phase() === "connected"}
              fallback={
                <Show
                  when={Boolean(settled(props.list.data)) && props.list.sessions().length > 0}
                  fallback={
                    <div class="flex h-full items-center justify-center">
                      <ConnectionEmpty conns={props.conns} />
                    </div>
                  }
                >
                  <FleetView
                    sessions={props.list.sessions()}
                    schedules={props.schedules.rows()}
                    runs={props.schedules.runs()}
                    now={props.clock()}
                    refreshKey={props.usageKey()}
                    live={false}
                    notice={<ConnectionNotice conns={props.conns} />}
                    onOpen={props.onOpenSession}
                    onOpenAutomation={props.onOpenAutomation}
                    onOpenProject={props.onOpenProject}
                  />
                </Show>
              }
            >
              <FleetView
                onNewSession={() => props.onNewSession()}
                loadingSessions={props.list.data.loading}
                sessionsFailed={Boolean(props.list.data.error)}
                retrySessions={() => void props.list.refetch()}
                sessions={props.list.sessions()}
                schedules={props.schedules.rows()}
                runs={props.schedules.runs()}
                now={props.clock()}
                refreshKey={props.usageKey()}
                onOpen={props.onOpenSession}
                onOpenAutomation={props.onOpenAutomation}
                onOpenProject={props.onOpenProject}
              />
            </Show>
          </PageShell>
        </Show>
        <Show when={props.route().name === "automations"}>
          <PageShell title={t("automation.nav")}>
            <AutomationsView
              controller={props.schedules}
              workspaces={props.ws.projectDirs}
              selectedId={() => {
                const current = props.route();
                return current.name === "automations" ? current.id : undefined;
              }}
              createSession={() => {
                const current = props.route();
                return current.name === "automations" && current.create ? current.session : undefined;
              }}
            />
          </PageShell>
        </Show>
        <Show when={props.route().name === "session"}>
          <SessionDetail
            id={(props.route() as { id: string }).id}
            sessions={(settled(props.list.data)?.sessions ?? []).filter((s) => !s.deleted)}
            connections={settled(props.conns.conns)?.connections ?? []}
            schedules={props.schedules}
            scheduleWorkspaces={props.ws.projectDirs}
            onNewSession={props.onNewSession}
          />
        </Show>
        <Show when={props.route().name === "compare" ? (props.route() as { name: "compare"; a: string; b: string }) : undefined}>
          {(r) => {
            const known = () => props.list.library().some((s) => s.summary.session_id === r().a);
            return (
              <PageShell
                title={t("nav.compare")}
                back={
                  known()
                    ? {
                        href: `/session/${encodeURIComponent(r().a)}`,
                        label: t("nav.backToSession"),
                      }
                    : { href: "/", label: t("nav.backToFleet") }
                }
              >
                <CompareView a={r().a} b={r().b} sessions={props.list.sessions()} />
              </PageShell>
            );
          }}
        </Show>
        <Show when={props.route().name === "settings"}>
          <PageShell
            title={t("settings.title")}
            back={(() => {
              const from = props.settingsFrom();
              if (from?.name !== "session") return undefined;
              const href = sessionBackHref(from.id, (id) =>
                props.list.library().some((s) => s.summary.session_id === id),
              );
              return href ? { href, label: t("nav.backToSession") } : undefined;
            })()}
          >
            <SettingsPage
              section={(props.route() as { section?: string }).section}
              plugin={(props.route() as { plugin?: string }).plugin}
              skill={(props.route() as { skill?: string }).skill}
              conns={props.conns}
            />
          </PageShell>
        </Show>
      </Guarded>
    </main>
  );
}
