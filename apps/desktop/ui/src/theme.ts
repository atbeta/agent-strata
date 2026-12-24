import { inDesktopShell } from "./shell";

/**
 * Four independent choices make the window's look:
 *
 * - the color scheme says how much light the window has (dark, light, or the
 *   OS's answer),
 * - the theme says which palette paints it,
 * - the shape says how corners and edges are drawn, and
 * - the density says how much room controls and rows take.
 *
 * They are separate on purpose. A theme is a palette with a dark and a light
 * rendering — Catppuccin's Mocha and Latte, Dracula and Alucard — so switching
 * the scheme does not throw the reader's theme away, and switching the theme
 * does not change whether the window is dark. Shape and density are separate
 * from both for the same reason: someone who wants square corners or compact
 * rows wants them in the palette they already read in.
 */
export type ColorScheme = "dark" | "light" | "system";
export type ResolvedScheme = "dark" | "light";

export type ThemeId =
  | "default"
  | "catppuccin"
  | "dracula"
  | "gruvbox"
  | "one"
  | "solarized"
  | "tokyonight"
  | "nord"
  | "rosepine"
  | "everforest"
  | "github"
  | "kanagawa"
  | "flexoki"
  | "monokai"
  | "aurora-vivid"
  | "sunset-vivid"
  | "ocean-vivid"
  | "candy-vivid"
  | "forest-vivid"
  | "midnight-vivid"
  | "palenight-vivid"
  | "geist-vivid"
  | "ink";

/** Three marks that identify a palette in a picker: page, surface, accent. */
export type ThemeSwatch = {
  background: string;
  surface: string;
  accent: string;
};

export type Theme = {
  id: ThemeId;
  /** A product name, not copy: it is the same in every locale. */
  name: string;
  swatch: Record<ResolvedScheme, ThemeSwatch>;
};

/**
 * Every theme has both renderings, so the scheme never falls back to another
 * theme. The swatch values are also the native window backdrop; theme.test.ts
 * checks them against the matching blocks in theme.css.
 */
export const THEMES: readonly Theme[] = [
  {
    id: "default",
    name: "Strata",
    swatch: {
      dark: { background: "#121318", surface: "#1b1d24", accent: "#82a2f2" },
      light: { background: "#f7f8fb", surface: "#ffffff", accent: "#3b62c4" },
    },
  },
  {
    id: "catppuccin",
    name: "Catppuccin",
    swatch: {
      dark: { background: "#1e1e2e", surface: "#181825", accent: "#89b4fa" },
      light: { background: "#eff1f5", surface: "#ffffff", accent: "#1e66f5" },
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    swatch: {
      dark: { background: "#282a36", surface: "#21222c", accent: "#bd93f9" },
      light: { background: "#f5f6fa", surface: "#ffffff", accent: "#644ac9" },
    },
  },
  {
    id: "gruvbox",
    name: "Gruvbox",
    swatch: {
      dark: { background: "#282828", surface: "#32302f", accent: "#83a598" },
      light: { background: "#fbf1c7", surface: "#fff9e0", accent: "#076678" },
    },
  },
  {
    id: "one",
    name: "One",
    swatch: {
      dark: { background: "#282c34", surface: "#21252b", accent: "#61afef" },
      light: { background: "#fafafa", surface: "#ffffff", accent: "#2f66e0" },
    },
  },
  {
    id: "solarized",
    name: "Solarized",
    swatch: {
      dark: { background: "#002b36", surface: "#073642", accent: "#48a0de" },
      light: { background: "#fdf6e3", surface: "#eee8d5", accent: "#1b6c9e" },
    },
  },
  {
    id: "tokyonight",
    name: "Tokyo Night",
    swatch: {
      dark: { background: "#1a1b26", surface: "#1f2033", accent: "#7aa2f7" },
      light: { background: "#e1e2e7", surface: "#ffffff", accent: "#2b5cbf" },
    },
  },
  {
    id: "nord",
    name: "Nord",
    swatch: {
      dark: { background: "#2e3440", surface: "#353c4a", accent: "#88c0d0" },
      light: { background: "#eceff4", surface: "#ffffff", accent: "#4a6c94" },
    },
  },
  {
    id: "rosepine",
    name: "Rosé Pine",
    swatch: {
      dark: { background: "#191724", surface: "#1f1d2e", accent: "#ebbcba" },
      light: { background: "#faf4ed", surface: "#fffaf3", accent: "#9e5652" },
    },
  },
  {
    id: "everforest",
    name: "Everforest",
    swatch: {
      dark: { background: "#2d353b", surface: "#343f44", accent: "#a7c080" },
      light: { background: "#fdf6e3", surface: "#fffaf0", accent: "#5c7400" },
    },
  },
  {
    id: "github",
    name: "GitHub",
    swatch: {
      dark: { background: "#0d1117", surface: "#161b22", accent: "#4493f8" },
      light: { background: "#f6f8fa", surface: "#ffffff", accent: "#0969da" },
    },
  },
  {
    id: "kanagawa",
    name: "Kanagawa",
    swatch: {
      dark: { background: "#1f1f28", surface: "#16161d", accent: "#7e9cd8" },
      light: { background: "#f2ecbc", surface: "#faf6d4", accent: "#4d699b" },
    },
  },
  {
    id: "flexoki",
    name: "Flexoki",
    swatch: {
      dark: { background: "#100f0f", surface: "#1c1b1a", accent: "#4989c0" },
      light: { background: "#fffcf0", surface: "#ffffff", accent: "#205ea6" },
    },
  },
  {
    id: "monokai",
    name: "Monokai",
    swatch: {
      dark: { background: "#272822", surface: "#1e1f1c", accent: "#fa4989" },
      light: { background: "#f8f8f2", surface: "#ffffff", accent: "#dc0653" },
    },
  },
  {
    id: "ink",
    name: "Ink",
    swatch: {
      dark: { background: "#121110", surface: "#1a1917", accent: "#e8633a" },
      light: { background: "#fbfaf6", surface: "#ffffff", accent: "#b23a1e" },
    },
  },
  {
    id: "aurora-vivid",
    name: "Aurora Vivid",
    swatch: {
      dark: { background: "#151126", surface: "#1d1733", accent: "#c4a0ff" },
      light: { background: "#faf7ff", surface: "#ffffff", accent: "#7540c8" },
    },
  },
  {
    id: "sunset-vivid",
    name: "Sunset Vivid",
    swatch: {
      dark: { background: "#211216", surface: "#2b181d", accent: "#ffb26b" },
      light: { background: "#fff9f5", surface: "#ffffff", accent: "#b44218" },
    },
  },
  {
    id: "ocean-vivid",
    name: "Ocean Vivid",
    swatch: {
      dark: { background: "#071b2a", surface: "#0c2638", accent: "#64d9ff" },
      light: { background: "#f4fbff", surface: "#ffffff", accent: "#006eaa" },
    },
  },
  {
    id: "candy-vivid",
    name: "Candy Vivid",
    swatch: {
      dark: { background: "#211020", surface: "#2b162b", accent: "#ff9bd7" },
      light: { background: "#fff7fc", surface: "#ffffff", accent: "#a3267c" },
    },
  },
  {
    id: "forest-vivid",
    name: "Forest Vivid",
    swatch: {
      dark: { background: "#111c14", surface: "#19271d", accent: "#b4e582" },
      light: { background: "#f6fbf2", surface: "#ffffff", accent: "#4a730c" },
    },
  },
  {
    id: "midnight-vivid",
    name: "Midnight Vivid",
    swatch: {
      dark: { background: "#0a1024", surface: "#111a35", accent: "#8fa8ff" },
      light: { background: "#f5f7ff", surface: "#ffffff", accent: "#365bb5" },
    },
  },
  {
    id: "palenight-vivid",
    name: "Palenight Vivid",
    swatch: {
      dark: { background: "#1e2033", surface: "#292c47", accent: "#8fa8ff" },
      light: { background: "#f7f7ff", surface: "#ffffff", accent: "#4f46c8" },
    },
  },
  {
    id: "geist-vivid",
    name: "Geist Vivid",
    swatch: {
      dark: { background: "#0a0a0a", surface: "#1a1a1a", accent: "#ededed" },
      light: { background: "#ffffff", surface: "#ffffff", accent: "#171717" },
    },
  },
];

export const DEFAULT_THEME: ThemeId = "default";

// Keep the first menu within one screen and spread out similar blue-grey
// palettes. A change in placement must never invalidate a saved preference.
const featured: ThemeId[] = [DEFAULT_THEME, "ink", "catppuccin", "solarized", "everforest", "gruvbox", "rosepine"];
export const THEME_GROUPS = {
  featured: featured.map(themeMeta),
  classic: THEMES.filter(({ id }) => !featured.includes(id) && !id.endsWith("-vivid")),
  vivid: THEMES.filter(({ id }) => id.endsWith("-vivid")),
};

export const SCHEME_KEY = "strata.scheme";
/**
 * Before themes existed this key held dark/light/system. Reading it as a
 * fallback keeps the reader's answer across the upgrade instead of resetting
 * them to dark.
 */
export const LEGACY_SCHEME_KEY = "strata.theme";
export const THEME_KEY = "strata.palette";
export const SHAPE_KEY = "strata.shape";
export const DENSITY_KEY = "strata.density";

/**
 * How corners and edges are drawn, independent of the palette.
 *
 * `soft` is the app's own: the radius ladder in `@theme` and the chrome in
 * `:root`. Every other value is one `html[data-shape="<value>"]` block in
 * theme.css that restates geometry and the edge recipes — and never a colour,
 * so one recipe serves every palette. `theme.test.ts` holds that block to
 * geometry.
 */
export type Shape = "soft" | "lifted" | "outline" | "angular";

export const SHAPES: readonly Shape[] = ["soft", "lifted", "outline", "angular"];
export const DEFAULT_SHAPE: Shape = "soft";

export type Density = "compact" | "standard" | "relaxed";

export const DENSITIES: readonly Density[] = ["compact", "standard", "relaxed"];
export const DEFAULT_DENSITY: Density = "standard";

export type Appearance = {
  scheme: ColorScheme;
  theme: ThemeId;
  shape: Shape;
  density: Density;
};

function isScheme(value: unknown): value is ColorScheme {
  return value === "dark" || value === "light" || value === "system";
}

function isShape(value: unknown): value is Shape {
  return typeof value === "string" && (SHAPES as readonly string[]).includes(value);
}

function isDensity(value: unknown): value is Density {
  return typeof value === "string" && (DENSITIES as readonly string[]).includes(value);
}

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEMES.some((theme) => theme.id === value);
}

export function readScheme(): ColorScheme {
  try {
    const stored =
      localStorage.getItem(SCHEME_KEY) ?? localStorage.getItem(LEGACY_SCHEME_KEY);
    if (isScheme(stored)) return stored;
  } catch {
    // private mode can reject storage; stay on the dark default
  }
  return "dark";
}

export function readTheme(): ThemeId {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (isThemeId(stored)) return stored;
  } catch {
    // private mode can reject storage; stay on the default palette
  }
  return DEFAULT_THEME;
}

export function readShape(): Shape {
  try {
    const stored = localStorage.getItem(SHAPE_KEY);
    if (isShape(stored)) return stored;
  } catch {
    // private mode can reject storage; stay on the app's own corners
  }
  return DEFAULT_SHAPE;
}

export function readDensity(): Density {
  try {
    const stored = localStorage.getItem(DENSITY_KEY);
    if (isDensity(stored)) return stored;
  } catch {
    // private mode can reject storage; stay on the standard spacing
  }
  return DEFAULT_DENSITY;
}

export function readAppearance(): Appearance {
  return { scheme: readScheme(), theme: readTheme(), shape: readShape(), density: readDensity() };
}

export function themeMeta(id: ThemeId): Theme {
  return THEMES.find((theme) => theme.id === id) ?? THEMES[0]!;
}

export function resolvedScheme(choice: ColorScheme): ResolvedScheme {
  if (choice !== "system") return choice;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyAppearance(appearance: Appearance) {
  const scheme = resolvedScheme(appearance.scheme);
  const theme = themeMeta(appearance.theme);
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.dataset.scheme = scheme;
  // Stamped even for the default, so the attribute always says which recipe is
  // in force and a stylesheet never has to guess from its absence.
  root.dataset.shape = appearance.shape;
  root.dataset.density = appearance.density;
  root.style.colorScheme = scheme;
  // xterm bakes its colours into the canvas, like mermaid bakes them into an
  // SVG, so it needs to be told when the tokens behind it changed.
  window.dispatchEvent(new Event("strata-appearance"));
  if (!inDesktopShell()) return;
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
    getCurrentWindow().setBackgroundColor(theme.swatch[scheme].background),
  );
}

export function saveAppearance(appearance: Appearance) {
  try {
    localStorage.setItem(SCHEME_KEY, appearance.scheme);
    localStorage.setItem(THEME_KEY, appearance.theme);
    localStorage.setItem(SHAPE_KEY, appearance.shape);
    localStorage.setItem(DENSITY_KEY, appearance.density);
  } catch {
    // Storage may refuse writes; still apply appearance for this session.
  }
  applyAppearance(appearance);
}
