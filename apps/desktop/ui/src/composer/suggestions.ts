import { createEffect, createSignal, onCleanup } from "solid-js";
import { findFiles, type CommandInfo } from "../api";
import { matchCommands, type Trigger } from "../composer-input";
import type { MenuItem } from "../composer-menu";
import { t } from "../i18n";

/** The controller owns the caret and editing. This hook only supplies suggestion rows. */
export function useComposerSuggestions(args: {
  trigger: () => Trigger | undefined;
  commands: () => CommandInfo[] | undefined;
  sessionId: () => string;
  opencode: () => boolean;
}) {
  const { trigger } = args;
  /** tagged with what they were found for, so a list never shows under the other trigger */
  const [menuList, setMenuList] = createSignal<{ kind: Trigger["kind"]; query: string; items: MenuItem[] }>({
    kind: "file",
    query: "",
    items: [],
  });
  const [menuActive, setMenuActive] = createSignal(0);

  const menuItems = () => (menuList().kind === trigger()?.kind ? menuList().items : []);
  /** a search still on its way, or not started, is not "no matches" */
  const menuHint = () => {
    const tr = trigger();
    const list = menuList();
    const stale = !tr || list.kind !== tr.kind || list.query !== tr.query;
    return tr?.kind === "file" && (!tr.query || stale) ? t("composer.menu.search_files") : undefined;
  };

  createEffect(() => {
    const tr = trigger();
    if (!tr || tr.kind !== "command") return;
    const list = matchCommands(args.commands() ?? [], tr.query).slice(0, 50);
    setMenuList({
      kind: "command",
      query: tr.query,
      items: list.map((c) => ({
        key: c.name,
        value: c.name,
        label: `/${c.name}`,
        detail: c.description,
        badge:
          c.source === "mcp"
            ? t("composer.menu.source.mcp")
            : c.source === "skill"
              ? t("composer.menu.source.skill")
              : undefined,
      })),
    });
    setMenuActive(0);
  });

  createEffect(() => {
    const tr = trigger();
    if (!tr || tr.kind !== "file" || !args.opencode()) return;
    if (!tr.query) {
      setMenuList({ kind: "file", query: "", items: [] });
      return;
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      void findFiles(args.sessionId(), tr.query, ctl.signal)
        .then((paths) => {
          if (ctl.signal.aborted) return;
          setMenuList({
            kind: "file",
            query: tr.query,
            items: (paths ?? []).map((p) => {
              const cut = p.lastIndexOf("/");
              return { key: p, value: p, label: p.slice(cut + 1), detail: cut > 0 ? p.slice(0, cut) : undefined };
            }),
          });
          setMenuActive(0);
        })
        .catch(() => {});
    }, 120);
    onCleanup(() => {
      clearTimeout(timer);
      ctl.abort();
    });
  });

  /** The row Enter would use. A menu still catching up to the query falls back to the first match. */
  const commandHighlight = () => {
    const tr = trigger();
    if (tr?.kind !== "command") return undefined;
    const list = menuList();
    if (list.kind === "command" && list.query === tr.query) return menuItems()[menuActive()]?.value;
    return matchCommands(args.commands() ?? [], tr.query)[0]?.name;
  };

  return { menuItems, menuHint, menuActive, setMenuActive, commandHighlight };
}
