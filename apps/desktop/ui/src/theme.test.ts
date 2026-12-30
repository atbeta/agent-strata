import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  applyAppearance,
  DEFAULT_DENSITY,
  DEFAULT_SHAPE,
  DEFAULT_THEME,
  DENSITIES,
  DENSITY_KEY,
  readAppearance,
  readDensity,
  readScheme,
  readShape,
  readTheme,
  resolvedScheme,
  saveAppearance,
  SCHEME_KEY,
  SHAPE_KEY,
  SHAPES,
  THEMES,
  THEME_GROUPS,
  THEME_KEY,
  themeMeta,
  type ResolvedScheme,
  type ThemeId,
} from "./theme";

const read = (...parts: string[]) => readFileSync(join(import.meta.dir, ...parts), "utf8");

/** Every source file under a directory, tests excluded: a test that mentions
 *  a token is not a consumer of it. */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "node_modules" || name === "dist") continue;
      found.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(tsx?|css)$/.test(name)) continue;
    if (/\.test\.|\.vtest\./.test(name)) continue;
    found.push(path);
  }
  return found;
}

const globals = globalThis as unknown as Record<string, unknown>;
const originals = {
  document: globals.document,
  localStorage: globals.localStorage,
  window: globals.window,
};

afterEach(() => {
  globals.document = originals.document;
  globals.localStorage = originals.localStorage;
  globals.window = originals.window;
});

function install(options: {
  scheme?: string;
  legacyScheme?: string;
  theme?: string;
  shape?: string;
  density?: string;
  light?: boolean;
  denied?: boolean;
} = {}) {
  const root = {
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
  };
  const store = new Map<string, string>();
  if (options.scheme !== undefined) store.set(SCHEME_KEY, options.scheme);
  if (options.legacyScheme !== undefined) store.set("strata.theme", options.legacyScheme);
  if (options.theme !== undefined) store.set(THEME_KEY, options.theme);
  if (options.shape !== undefined) store.set(SHAPE_KEY, options.shape);
  if (options.density !== undefined) store.set(DENSITY_KEY, options.density);
  const localStorage = {
    getItem(key: string) {
      if (options.denied) throw new Error("storage denied");
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
  const events: string[] = [];
  globals.document = { documentElement: root };
  globals.localStorage = localStorage;
  globals.window = {
    matchMedia: () => ({ matches: options.light === true }),
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
  return { root, store, events };
}

describe("color scheme", () => {
  test("dark is the default, including when storage is unavailable", () => {
    install();
    expect(readScheme()).toBe("dark");
    install({ denied: true });
    expect(readScheme()).toBe("dark");
  });

  test("only dark, light and system are accepted", () => {
    install({ scheme: "light" });
    expect(readScheme()).toBe("light");
    install({ scheme: "system" });
    expect(readScheme()).toBe("system");
    install({ scheme: "solarized" });
    expect(readScheme()).toBe("dark");
  });

  test("the old theme key still supplies the scheme after an upgrade", () => {
    install({ legacyScheme: "light" });
    expect(readScheme()).toBe("light");
    // The new key wins once it exists.
    install({ scheme: "dark", legacyScheme: "light" });
    expect(readScheme()).toBe("dark");
  });

  test("system follows the OS, explicit choices do not", () => {
    install({ light: true });
    expect(resolvedScheme("system")).toBe("light");
    expect(resolvedScheme("dark")).toBe("dark");
    install({ light: false });
    expect(resolvedScheme("system")).toBe("dark");
    expect(resolvedScheme("light")).toBe("light");
  });
});

describe("theme palette", () => {
  test("the short picker keeps every saved palette reachable exactly once", () => {
    const { featured, classic, vivid } = THEME_GROUPS;
    expect(featured[0]?.id).toBe(DEFAULT_THEME);
    expect(featured.length + 2).toBeLessThanOrEqual(9);
    expect([...featured, ...classic, ...vivid].map((theme) => theme.id).sort()).toEqual(
      THEMES.map((theme) => theme.id).sort(),
    );
    for (const theme of [...classic, ...vivid]) {
      install({ theme: theme.id });
      expect(readTheme()).toBe(theme.id);
      expect(vivid.includes(theme)).toBe(theme.id.endsWith("-vivid"));
    }
  });

  test("the default palette is used when nothing valid is stored", () => {
    install();
    expect(readTheme()).toBe(DEFAULT_THEME);
    install({ theme: "gruvbox" });
    expect(readTheme()).toBe("gruvbox");
    install({ theme: "not-a-theme" });
    expect(readTheme()).toBe(DEFAULT_THEME);
  });

  test("the theme id, scheme, shape and density are one appearance", () => {
    install({ theme: "dracula", scheme: "system", light: true });
    expect(readAppearance()).toEqual({ theme: "dracula", scheme: "system", shape: "soft", density: "standard" });
  });

  test("applying an appearance stamps all four attributes", () => {
    const { root, events } = install();
    applyAppearance({ theme: "solarized", scheme: "light", shape: "angular", density: "compact" });
    expect(root.dataset.theme).toBe("solarized");
    expect(root.dataset.scheme).toBe("light");
    expect(root.dataset.shape).toBe("angular");
    expect(root.dataset.density).toBe("compact");
    expect(root.style.colorScheme).toBe("light");
    expect(events).toContain("strata-appearance");
    applyAppearance({ theme: "one", scheme: "system", shape: "soft", density: "relaxed" });
    expect(root.dataset.theme).toBe("one");
    expect(root.dataset.scheme).toBe("dark");
    expect(root.dataset.shape).toBe("soft");
    expect(root.dataset.density).toBe("relaxed");
  });

  test("saving persists all four choices and applies them", () => {
    const { root, store } = install();
    saveAppearance({ theme: "catppuccin", scheme: "system", shape: "angular", density: "compact" });
    expect(store.get(SCHEME_KEY)).toBe("system");
    expect(store.get(THEME_KEY)).toBe("catppuccin");
    expect(store.get(SHAPE_KEY)).toBe("angular");
    expect(store.get(DENSITY_KEY)).toBe("compact");
    expect(root.dataset.theme).toBe("catppuccin");
    expect(root.dataset.shape).toBe("angular");
    expect(root.dataset.density).toBe("compact");
  });

  test("an unknown id still resolves to a theme", () => {
    expect(themeMeta("missing" as ThemeId).id).toBe(DEFAULT_THEME);
  });
});

describe("shape", () => {
  test("the app's own corners are the default, including when storage is unavailable", () => {
    install();
    expect(readShape()).toBe(DEFAULT_SHAPE);
    install({ denied: true });
    expect(readShape()).toBe(DEFAULT_SHAPE);
  });

  test("an unknown shape falls back to the app's own corners", () => {
    install({ shape: "angular" });
    expect(readShape()).toBe("angular");
    install({ shape: "brutalist" });
    expect(readShape()).toBe(DEFAULT_SHAPE);
  });

  test("a shape is stamped even when it is the default", () => {
    // An absent attribute would make every stylesheet guess which recipe is in
    // force; the default says so in the same place the others do.
    const { root } = install();
    applyAppearance({ theme: "default", scheme: "dark", shape: DEFAULT_SHAPE, density: DEFAULT_DENSITY });
    expect(root.dataset.shape).toBe(DEFAULT_SHAPE);
  });
});

describe("density", () => {
  test("standard spacing is the default, including when storage is unavailable", () => {
    install();
    expect(readDensity()).toBe(DEFAULT_DENSITY);
    install({ denied: true });
    expect(readDensity()).toBe(DEFAULT_DENSITY);
  });

  test("an unknown density falls back to standard spacing", () => {
    for (const density of DENSITIES) {
      install({ density });
      expect(readDensity()).toBe(density);
    }
    install({ density: "dense" });
    expect(readDensity()).toBe(DEFAULT_DENSITY);
  });
});

// Follow the entry's local imports in cascade order. A file left out of
// the build must also be missing from the contrast and swatch checks.
const styleSources = new Set([join(import.meta.dir, "theme.css")]);
const css = read("theme.css").replace(/^@import "(\.\/[^"]+\.css)";$/gm, (_, path: string) => {
  styleSources.add(join(import.meta.dir, path));
  return read(path);
});

function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const end = css.indexOf("\n}", start);
  return css.slice(start, end);
}

function tokens(source: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of source.matchAll(/^\s*(--[\w-]+):\s*(.+);$/gm)) {
    found.set(match[1]!, match[2]!.trim());
  }
  return found;
}

/** Only the plain `hsl(h s% l%)` form theme.css uses for the default palette. */
function hslToHex(value: string): string {
  const parts = /^hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%\s*\)$/.exec(value);
  if (!parts) throw new Error(`unexpected colour ${value}`);
  const h = Number(parts[1]);
  const s = Number(parts[2]) / 100;
  const l = Number(parts[3]) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  const channel = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${channel(r!)}${channel(g!)}${channel(b!)}`;
}

function colorToHex(value: string): string {
  const color = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(color)) return color;
  if (/^#[0-9a-f]{3}$/.test(color)) {
    return `#${[...color.slice(1)].map((part) => part + part).join("")}`;
  }
  return hslToHex(color);
}

function valuesFor(id: ThemeId, scheme: ResolvedScheme): Map<string, string> {
  if (id === DEFAULT_THEME) {
    return tokens(block(scheme === "light" ? 'html[data-scheme="light"]' : ":root"));
  }
  return tokens(block(`html[data-theme="${id}"][data-scheme="${scheme}"]`));
}

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channel = (at: number) => {
    const v = parseInt(value.slice(at, at + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function contrast(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe("theme.css", () => {
  const dark = tokens(block(":root"));
  const light = tokens(block('html[data-scheme="light"]'));
  // Hairlines, scrollbar and elevation belong to the scheme, not the palette.
  const shared = new Set([
    "--border",
    "--input",
    "--scrollbar",
    "--soft-border",
    "--soft-input",
    "--soft-scrollbar",
    "--soft-popover-shadow",
    "--soft-dialog-shadow",
    "--soft-composer-shadow",
    "--soft-action-shadow",
    "--shadow-color",
    "--lift-card",
    "--lift-panel",
    "--lift-overlay",
    "--lift-muted",
    "--lift-faint",
    "--lift-error",
    "--lift-destructive",
    "--lift-highlight",
    "--popover-shadow",
    "--dialog-shadow",
    "--composer-shadow",
    "--action-shadow",
  ]);
  const palette = [...dark.keys()].filter((token) => !shared.has(token)).sort();
  const themes = [...css.matchAll(/html\[data-theme="([a-z-]+)"\]\[data-scheme="(dark|light)"\]/g)];
  // A shape recipe is qualified by neither a theme nor a scheme: it is its own
  // axis, and none of what it says depends on the amount of light.
  const shapes = [...css.matchAll(/^\[data-shape="([a-z-]+)"\] \{/gm)].map((match) => match[1]!);
  const densities = [...css.matchAll(/html\[data-density="([a-z-]+)"\] \{/g)].map((match) => match[1]!);

  /**
   * What a recipe may restate. Everything else in this file is a colour, and a
   * colour belongs to the palette — a shape that could set `--primary` would
   * have two places to keep in step and one of them unchecked by the contrast
   * tests below.
   */
  const SHAPE_TOKENS = new Set([
    "--radius-sm",
    "--radius-md",
    "--radius-lg",
    "--radius-xl",
    "--radius-2xl",
    "--card-shadow",
    "--composer-fill",
    "--dialog-fill",
    "--popover-fill",
    "--popover-blur",
    "--border",
    "--input",
    "--scrollbar",
    "--shadow-color",
    "--popover-shadow",
    "--dialog-shadow",
    "--composer-shadow",
    "--action-shadow",
  ]);

  const DENSITY_TOKENS = new Set([
    "--control-xs",
    "--control-sm",
    "--control-md",
    "--control-lg",
    "--control-icon-xs",
    "--control-icon-sm",
    "--control-icon-md",
    "--control-icon-lg",
    "--list-row-height",
    "--list-row-y",
    "--settings-row-y",
  ]);

  test("the default light rendering defines every dark token", () => {
    expect([...light.keys()].sort()).toEqual([...dark.keys()].sort());
  });

  test("every named theme defines exactly the palette for both schemes", () => {
    const found = new Set(themes.map((match) => `${match[1]}/${match[2]}`));
    const expected = new Set(
      THEMES.filter((theme) => theme.id !== DEFAULT_THEME).flatMap((theme) =>
        (["dark", "light"] as const).map((scheme) => `${theme.id}/${scheme}`),
      ),
    );
    expect(found).toEqual(expected);
    expect(themes).toHaveLength(expected.size);
    for (const pair of expected) {
      const [id, scheme] = pair.split("/") as [ThemeId, ResolvedScheme];
      expect([...valuesFor(id, scheme).keys()].sort(), pair).toEqual(palette);
    }
  });

  test("every shape has a recipe, and nothing else has one", () => {
    // The axis is what the settings row offers and the block is what the
    // browser reads. A shape offered without a block would be a switch that
    // changes nothing, and a block nobody offered would redraw the corners of
    // every palette without a word anywhere saying so.
    expect([...shapes].sort()).toEqual([...SHAPES].sort());
  });

  test("every density but the default has a recipe, and nothing else has one", () => {
    expect([...densities].sort()).toEqual(DENSITIES.filter((density) => density !== DEFAULT_DENSITY).sort());
  });

  test("every density recipe moves the same complete geometry ladder", () => {
    for (const id of densities) {
      const recipe = tokens(block(`html[data-density="${id}"]`));
      expect([...recipe.keys()].sort(), id).toEqual([...DENSITY_TOKENS].sort());
      for (const [token, value] of recipe) {
        expect(value, `${id} ${token}`).toMatch(/^[\d.]+rem$/);
      }
    }
  });

  test("a palette block never carries geometry", () => {
    // The reason shape is its own axis: a recipe on a theme would mean a
    // reader who wants square corners has to change colour to get them, and
    // every palette would need a second copy of itself to offer both.
    expect([...css.matchAll(/html\[data-theme="([a-z-]+)"\] \{/g)].map((match) => match[1]!)).toEqual(
      [],
    );
  });

  test("a shape recipe restates geometry and chrome, never a palette colour", () => {
    for (const id of shapes) {
      const recipe = tokens(block(`[data-shape="${id}"]`));
      expect([...recipe.keys()].filter((token) => !SHAPE_TOKENS.has(token)), id).toEqual([]);
    }
  });

  test("a shape recipe takes its colours from the palette, never from a literal", () => {
    // Chrome is written once per scheme so a theme cannot fork a hue, and one
    // recipe has to serve every palette in the file. A recipe may say how much
    // ink an edge gets, and it has to say it in terms of a token the active
    // palette already defines — otherwise the light rendering of some theme
    // would be drawn in a colour its palette never chose, and none of the
    // contrast tests above would see it.
    for (const id of shapes) {
      const recipe = tokens(block(`[data-shape="${id}"]`));
      for (const [token, value] of recipe) {
        if (token.startsWith("--radius-")) {
          expect(value, `${id} ${token}`).toMatch(/^(0|none|[\d.]+(px|rem|em))$/);
          continue;
        }
        if (token === "--popover-blur") {
          expect(value, `${id} ${token}`).toMatch(/^[\d.]+px$/);
          continue;
        }
        if (value === "none") continue;
        expect(value, `${id} ${token}`).toContain("var(--");
        expect(value, `${id} ${token}`).not.toMatch(/#[0-9a-f]{3,8}\b|\bhsl\(|\brgb\(|\boklch\(/i);
      }
    }
  });

  test("flat shape cards never inherit a lifted shadow in a preview", () => {
    for (const id of ["soft", "outline", "angular"]) {
      const recipe = tokens(block(`[data-shape="${id}"]`));
      expect(recipe.get("--card-shadow"), id).toBe("none");
    }
  });

  test("raised surfaces separate from the dark canvas and keep text legible across palettes", () => {
    const lifted = tokens(block('[data-shape="lifted"]'));
    expect(lifted.get("--composer-fill")).toBe("var(--lift-panel)");
    expect(lifted.get("--popover-fill")).toBe("var(--lift-overlay)");
    expect(lifted.get("--dialog-fill")).toBe("var(--lift-overlay)");
    for (const { id } of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        const colors = valuesFor(id, scheme);
        const chrome = scheme === "light" ? light : dark;
        const hex = (name: string) => colorToHex(colors.get(name)!);
        // Resolve the scheme's actual sRGB mixes, not a second set of
        // hand-maintained swatches that could drift from the stylesheet.
        const resolve = (name: string) => {
          const value = chrome.get(name)!;
          const alias = /^var\((--[\w-]+)\)$/.exec(value);
          if (alias) return hex(alias[1]!);
          const mix = /^color-mix\(in srgb, (?:var\((--[\w-]+)\)|#fff) (\d+)%, var\((--[\w-]+)\)\)$/.exec(value);
          if (!mix) throw new Error(`unexpected ${name}: ${value}`);
          const weight = Number(mix[2]) / 100;
          const a = mix[1] ? hex(mix[1]) : "#ffffff";
          const b = hex(mix[3]!);
          return "#" + [1, 3, 5].map((i) => {
            const channel = (color: string) => parseInt(color.slice(i, i + 2), 16);
            return Math.round(channel(a) * weight + channel(b) * (1 - weight)).toString(16).padStart(2, "0");
          }).join("");
        };
        const card = resolve("--lift-card");
        const panel = resolve("--lift-panel");
        const overlay = resolve("--lift-overlay");
        if (scheme === "dark") {
          expect(luminance(panel), id).toBeGreaterThan(luminance(hex("--background")));
          expect(luminance(panel), id).toBeGreaterThan(luminance(card));
          expect(luminance(overlay), id).toBeGreaterThan(luminance(panel));
          expect(contrast(overlay, card), id).toBeGreaterThanOrEqual(1.1);
        }
        const textColors = [
          hex("--foreground"), resolve("--lift-muted"), resolve("--lift-faint"),
          hex("--status-active"), resolve("--lift-error"), resolve("--lift-destructive"),
        ];
        for (const text of textColors) {
          expect(Math.min(contrast(text, panel), contrast(text, overlay)), `${id}/${scheme} ${text}`).toBeGreaterThanOrEqual(4.45);
        }
      }
    }
  });

  test("picker swatches are the palette's own page, surface and accent", () => {
    for (const theme of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        const values = valuesFor(theme.id, scheme);
        const swatch = theme.swatch[scheme];
        expect(colorToHex(values.get("--background")!), `${theme.id}/${scheme} background`).toBe(
          swatch.background,
        );
        expect(colorToHex(values.get("--card")!), `${theme.id}/${scheme} card`).toBe(
          swatch.surface,
        );
        expect(colorToHex(values.get("--primary")!), `${theme.id}/${scheme} primary`).toBe(
          swatch.accent,
        );
      }
    }
  });

  test("text keeps AA contrast on the page and on a card, in every theme", () => {
    // The palette is allowed to be loud; the words are not. Faint metadata is
    // the smallest text in the app, so it is held to the same 4.5:1 as prose:
    // 4.45 leaves room for the rounding in a hand-written hex value.
    const roles = [
      "foreground",
      "muted-foreground",
      "faint-foreground",
      "status-active",
      "status-completed",
      "status-error",
      "status-cancelled",
      "status-pending",
      "event-user",
      "event-assistant",
      "event-tool",
      "event-permission",
      "event-file",
      "cost-up",
      "cost-down",
      "cost-flat",
      "destructive",
      "syntax-comment",
      "syntax-string",
      "syntax-number",
      "syntax-keyword",
      "syntax-function",
      "syntax-property",
      "syntax-type",
      "syntax-punctuation",
    ];
    for (const theme of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        const values = valuesFor(theme.id, scheme);
        const surfaces = ["--background", "--card"].map((token) =>
          colorToHex(values.get(token)!),
        );
        for (const role of roles) {
          const fg = colorToHex(values.get(`--${role}`)!);
          const minimum = Math.min(...surfaces.map((surface) => contrast(fg, surface)));
          expect(minimum, `${theme.id}/${scheme} ${role}`).toBeGreaterThanOrEqual(4.45);
        }
      }
    }
  });

  test("Vivid markdown aliases existing palette roles", () => {
    const vivid = tokens(block('html[data-theme$="-vivid"] .md'));
    expect(Object.fromEntries(vivid)).toEqual({
      "--md-heading": "var(--primary)",
      "--md-table-header": "var(--md-heading)",
      "--md-strong": "var(--syntax-number)",
      "--md-emphasis": "var(--syntax-keyword)",
      "--md-inline-code": "var(--syntax-property)",
      "--md-list-marker": "var(--event-file)",
      "--md-quote-border": "var(--event-tool)",
    });
    // Inline-code colour belongs to inline chips, not to unclassified fence text.
    expect(block(".md pre code")).toContain("color: var(--foreground)");
  });

  test("Vivid markdown text keeps AA contrast on its own surfaces", () => {
    for (const theme of THEMES.filter((theme) => theme.id.endsWith("-vivid"))) {
      for (const scheme of ["dark", "light"] as const) {
        const values = valuesFor(theme.id, scheme);
        for (const [role, surface, label] of [
          ["syntax-property", "code-header", "inline code"],
          ["primary", "secondary", "table header"],
        ] as const) {
          const ratio = contrast(
            colorToHex(values.get(`--${role}`)!),
            colorToHex(values.get(`--${surface}`)!),
          );
          expect(ratio, `${theme.id}/${scheme} ${label}`).toBeGreaterThanOrEqual(4.45);
        }
      }
    }
  });

  test("a filled button's label keeps AA contrast against its fill", () => {
    // The text test above never sees these pairs: the label is
    // `primary-foreground`, and the fill is `primary`, which is also drawn as
    // text on the page. White on the default dark blue was 3.4:1.
    for (const theme of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        const values = valuesFor(theme.id, scheme);
        const base = scheme === "light" ? light : dark;
        const get = (token: string) => values.get(token) ?? base.get(token)!;
        for (const pair of [
          ["primary-foreground", "primary"],
          ["destructive-foreground", "destructive"],
        ] as const) {
          const ratio = contrast(colorToHex(get(`--${pair[0]}`)), colorToHex(get(`--${pair[1]}`)));
          expect(ratio, `${theme.id}/${scheme} ${pair[0]} on ${pair[1]}`).toBeGreaterThanOrEqual(4.45);
        }
      }
    }
  });

  test("the native window backdrop matches the page background", () => {
    // The inline script paints before any stylesheet is guaranteed to be
    // there, so it carries literals. They must be the same literals.
    const html = read("..", "index.html");
    const inline = /var themes = (\{[\s\S]*?\});/.exec(html);
    expect(inline).not.toBeNull();
    const backdrops = JSON.parse(inline![1]!) as Record<string, Record<ResolvedScheme, string>>;
    expect(Object.keys(backdrops).sort()).toEqual(THEMES.map((theme) => theme.id).sort());
    for (const theme of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        expect(backdrops[theme.id]?.[scheme], `${theme.id}/${scheme}`).toBe(
          theme.swatch[scheme].background,
        );
      }
    }
    expect(html).toContain("root.dataset.theme = theme");
    expect(html).toContain("root.dataset.scheme = mode");
    expect(html).toContain("root.dataset.shape = shape");
    expect(html).toContain('localStorage.getItem("strata.palette")');
    expect(html).toContain('localStorage.getItem("strata.scheme")');
    expect(html).toContain('localStorage.getItem("strata.theme")');
    expect(html).toContain('localStorage.getItem("strata.shape")');

    // Tauri's static default is the default theme's dark backdrop.
    const conf = JSON.parse(read("..", "..", "src-tauri", "tauri.conf.json"));
    expect(conf.app.windows[0].backgroundColor.toLowerCase()).toBe(
      themeMeta(DEFAULT_THEME).swatch.dark.background,
    );
  });

  test("mermaid draws from tokens both schemes define, never from a JS palette", () => {
    const src = read("mermaid.ts");
    const used = new Set([...src.matchAll(/"--diagram-[a-z-]+"/g)].map((m) => m[0].slice(1, -1)));
    expect(used.size).toBe(12);
    for (const token of used) {
      expect(dark.has(token), token).toBe(true);
      expect(light.has(token), token).toBe(true);
    }
    expect(src).not.toMatch(/hsl\(/);
    expect(src).toContain('attributeFilter: ["data-theme", "data-scheme"]');
  });

  test("every palette token has a consumer", () => {
    // A token nobody reads is a promise the UI never keeps: the cost deltas
    // were defined in every palette block and drawn in none, so the compare
    // view showed every change in the same grey. The palette is where a
    // colour is declared; this is where it has to be spent.
    const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const tokens = [...root.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]!);
    expect(tokens.length).toBeGreaterThan(50);

    // The declarations themselves are not consumers: strip every block that
    // defines a token, and keep what the stylesheet spends.
    const spends = css
      .replace(/:root\s*\{[^}]*\}/g, "")
      .replace(/html\[data-(?:theme|scheme)[^\]]*\](?:\[[^\]]*\])?\s*\{[^}]*\}/g, "")
      .replace(/@theme inline\s*\{[^}]*\}/g, "");

    const sources = [spends];
    for (const file of sourceFiles(import.meta.dir)) {
      if (styleSources.has(file)) continue;
      sources.push(readFileSync(file, "utf8"));
    }
    const code = sources.join("\n");

    const spent = (token: string) => {
      const name = token.slice(2);
      return (
        code.includes(`var(${token})`) ||
        code.includes(`"${token}"`) ||
        code.includes(`'${token}'`) ||
        new RegExp(
          `(?:bg|text|border|ring|fill|shadow|outline|decoration|from|to|via|caret|accent|divide)-${name}(?![a-z0-9-])`,
        ).test(code)
      );
    };
    expect(tokens.filter((token) => !spent(token))).toEqual([]);
  });

  test("every theme's focus ring is its accent in both schemes", () => {
    // --ring draws the keyboard focus ring and the terminal's bright blue.
    // Every theme in both dark and light schemes uses the accent there; a ring
    // in another hue puts a cyan ring on a violet theme or a bright pink ring
    // on a muted dusty-rose theme.
    for (const theme of THEMES) {
      for (const scheme of ["dark", "light"] as const) {
        const values = valuesFor(theme.id, scheme);
        expect(values.get("--ring"), `${theme.id}/${scheme}`).toBe(values.get("--primary"));
      }
    }
  });

  test("light themes keep natural surface elevation, text hierarchy, and secondary-surface contrast", () => {
    const syntaxRoles = [
      "syntax-comment",
      "syntax-string",
      "syntax-number",
      "syntax-keyword",
      "syntax-function",
      "syntax-property",
      "syntax-type",
      "syntax-punctuation",
    ];
    for (const theme of THEMES) {
      const values = valuesFor(theme.id, "light");
      const hex = (name: string) => colorToHex(values.get(name)!);
      const bg = hex("--background");
      const sidebar = hex("--sidebar");
      const card = hex("--card");
      const codeSurface = hex("--code-surface");
      const fg = hex("--foreground");
      const muted = hex("--muted-foreground");
      const faint = hex("--faint-foreground");
      const primary = hex("--primary");

      // Cards sit brighter than the canvas, the sidebar recesses gently below
      // the canvas, and code blocks remain visually separated from both.
      expect(luminance(card), `${theme.id} card > bg`).toBeGreaterThan(luminance(bg));
      expect(luminance(sidebar), `${theme.id} sidebar < bg`).toBeLessThan(luminance(bg));
      expect(codeSurface, `${theme.id} code != bg`).not.toBe(bg);
      expect(codeSurface, `${theme.id} code != card`).not.toBe(card);

      // Primary copy is crisp (>= 7:1) and strictly stronger than muted and faint.
      const fgRatio = contrast(fg, bg);
      const mutedRatio = contrast(muted, bg);
      const faintRatio = contrast(faint, bg);
      expect(fgRatio, `${theme.id} fg on bg`).toBeGreaterThanOrEqual(7.0);
      expect(fgRatio - mutedRatio, `${theme.id} fg > muted`).toBeGreaterThanOrEqual(1.0);
      expect(mutedRatio - faintRatio, `${theme.id} muted > faint`).toBeGreaterThanOrEqual(0.35);

      // Secondary surfaces (sidebar, muted, secondary, accent) keep legible text.
      for (const surfaceToken of ["--sidebar", "--secondary", "--muted", "--accent"]) {
        const surface = hex(surfaceToken);
        expect(contrast(fg, surface), `${theme.id} fg on ${surfaceToken}`).toBeGreaterThanOrEqual(4.45);
        expect(contrast(muted, surface), `${theme.id} muted on ${surfaceToken}`).toBeGreaterThanOrEqual(4.45);
      }
      expect(contrast(primary, sidebar), `${theme.id} primary on sidebar`).toBeGreaterThanOrEqual(4.45);

      // Syntax highlighting stays legible against its own code surface.
      for (const role of syntaxRoles) {
        expect(
          contrast(hex(`--${role}`), codeSurface),
          `${theme.id} ${role} on code-surface`,
        ).toBeGreaterThanOrEqual(4.45);
      }
    }
  });
});
