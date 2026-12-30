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
  | "vesper"
  | "espresso"
  | "eink"
  | "aurora-vivid"
  | "sunset-vivid"
  | "ocean-vivid"
  | "candy-vivid"
  | "forest-vivid"
  | "osaka-jade-vivid"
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
      light: { background: "#eff1f5", surface: "#ffffff", accent: "#4b56e0" },
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    swatch: {
      dark: { background: "#282a36", surface: "#21222c", accent: "#bd93f9" },
      light: { background: "#f4f2f8", surface: "#fdfcff", accent: "#6c3ec7" },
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
      light: { background: "#f4f4f5", surface: "#ffffff", accent: "#016ead" },
    },
  },
  {
    id: "solarized",
    name: "Solarized",
    swatch: {
      dark: { background: "#002b36", surface: "#073642", accent: "#48a0de" },
      light: { background: "#f5eedb", surface: "#fdf9ee", accent: "#1a6696" },
    },
  },
  {
    id: "tokyonight",
    name: "Tokyo Night",
    swatch: {
      dark: { background: "#1a1b26", surface: "#1f2033", accent: "#7aa2f7" },
      light: { background: "#eef0f7", surface: "#fafbff", accent: "#2959c2" },
    },
  },
  {
    id: "nord",
    name: "Nord",
    swatch: {
      dark: { background: "#2e3440", surface: "#353c4a", accent: "#88c0d0" },
      light: { background: "#e9eff5", surface: "#f7fafc", accent: "#356480" },
    },
  },
  {
    id: "rosepine",
    name: "Rosé Pine",
    swatch: {
      dark: { background: "#191724", surface: "#1f1d2e", accent: "#ebbcba" },
      light: { background: "#faf4ed", surface: "#fffaf5", accent: "#944d49" },
    },
  },
  {
    id: "everforest",
    name: "Everforest",
    swatch: {
      dark: { background: "#2d353b", surface: "#343f44", accent: "#a7c080" },
      light: { background: "#f3f5ea", surface: "#fbfcf7", accent: "#4f6b00" },
    },
  },
  {
    id: "github",
    name: "GitHub",
    swatch: {
      dark: { background: "#0d1117", surface: "#161b22", accent: "#4493f8" },
      light: { background: "#f6f8fa", surface: "#ffffff", accent: "#0761c9" },
    },
  },
  {
    id: "kanagawa",
    name: "Kanagawa",
    swatch: {
      dark: { background: "#1f1f28", surface: "#16161d", accent: "#7e9cd8" },
      light: { background: "#f5efd6", surface: "#fdfaf0", accent: "#415d8f" },
    },
  },
  {
    id: "flexoki",
    name: "Flexoki",
    swatch: {
      dark: { background: "#100f0f", surface: "#1c1b1a", accent: "#4989c0" },
      light: { background: "#faf6e8", surface: "#fffef9", accent: "#205ea6" },
    },
  },
  {
    id: "monokai",
    name: "Monokai",
    swatch: {
      dark: { background: "#272822", surface: "#1e1f1c", accent: "#fa4989" },
      light: { background: "#f5f5ec", surface: "#fdfdf9", accent: "#c9084d" },
    },
  },
  {
    id: "vesper",
    name: "Vesper",
    swatch: {
      dark: { background: "#101010", surface: "#181818", accent: "#ffc799" },
      light: { background: "#f3f2ef", surface: "#fcfcfa", accent: "#964e15" },
    },
  },
  {
    id: "espresso",
    name: "Espresso",
    swatch: {
      dark: { background: "#1e1612", surface: "#281e19", accent: "#e09052" },
      light: { background: "#f1e4d3", surface: "#fbf5ec", accent: "#8c4312" },
    },
  },
  {
    id: "eink",
    name: "E-Ink",
    swatch: {
      dark: { background: "#171716", surface: "#20201f", accent: "#b5b4ae" },
      light: { background: "#ebe9e2", surface: "#f7f6f1", accent: "#3b3b3e" },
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
      light: { background: "#f5ebff", surface: "#fdf9ff", accent: "#8228cc" },
    },
  },
  {
    id: "sunset-vivid",
    name: "Sunset Vivid",
    swatch: {
      dark: { background: "#211216", surface: "#2b181d", accent: "#ffb26b" },
      light: { background: "#fff2e8", surface: "#fffaf6", accent: "#a63d06" },
    },
  },
  {
    id: "ocean-vivid",
    name: "Ocean Vivid",
    swatch: {
      dark: { background: "#071b2a", surface: "#0c2638", accent: "#64d9ff" },
      light: { background: "#eaf7fc", surface: "#f8fdff", accent: "#00679e" },
    },
  },
  {
    id: "candy-vivid",
    name: "Candy Vivid",
    swatch: {
      dark: { background: "#211020", surface: "#2b162b", accent: "#ff9bd7" },
      light: { background: "#fdeff7", surface: "#fff9fc", accent: "#a61f78" },
    },
  },
  {
    id: "forest-vivid",
    name: "Forest Vivid",
    swatch: {
      dark: { background: "#111c14", surface: "#19271d", accent: "#b4e582" },
      light: { background: "#eef7e8", surface: "#f9fdf6", accent: "#3b720b" },
    },
  },
  {
    id: "osaka-jade-vivid",
    name: "Osaka Jade Vivid",
    swatch: {
      dark: { background: "#111c18", surface: "#182822", accent: "#2dd5b7" },
      light: { background: "#eaf5ef", surface: "#f7fcf9", accent: "#00735f" },
    },
  },
  {
    id: "midnight-vivid",
    name: "Midnight Vivid",
    swatch: {
      dark: { background: "#0a1024", surface: "#111a35", accent: "#8fa8ff" },
      light: { background: "#e8f0ff", surface: "#f7faff", accent: "#1d4ed8" },
    },
  },
  {
    id: "palenight-vivid",
    name: "Palenight Vivid",
    swatch: {
      dark: { background: "#1e2033", surface: "#292c47", accent: "#8fa8ff" },
      light: { background: "#f0eef9", surface: "#faf9ff", accent: "#5b45c9" },
    },
  },
  {
    id: "geist-vivid",
    name: "Geist Vivid",
    swatch: {
      dark: { background: "#0a0a0a", surface: "#1a1a1a", accent: "#ededed" },
      light: { background: "#f5f5f5", surface: "#ffffff", accent: "#171717" },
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
