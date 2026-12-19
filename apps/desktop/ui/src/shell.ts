/** True when the UI is hosted in the Tauri webview rather than a browser tab. */
export function inDesktopShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export type ShellPlatform = "macos" | "windows" | "linux";

/** Operating system derived from userAgent, in both Tauri and browser tabs. */
export function osPlatform(): ShellPlatform {
  if (typeof navigator === "undefined") return "linux";
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return "windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
  return "linux";
}

/** Stamp `data-platform` on <html> so platform typography rules apply cleanly. */
export function applyPlatform(): ShellPlatform {
  const platform = osPlatform();
  if (typeof document !== "undefined") {
    document.documentElement.dataset.platform = platform;
  }
  return platform;
}

/** Desktop OS, or null when this page is an ordinary browser tab. */
export function shellPlatform(): ShellPlatform | null {
  if (!inDesktopShell()) return null;
  return osPlatform();
}

/** macOS draws traffic lights over the top-left of the webview. */
function isMac(): boolean {
  return shellPlatform() === "macos";
}

/**
 * Windows has no native title bar (decorations are turned off in the shell).
 * Linux keeps the system title bar.
 */
export function usesCustomCaption(): boolean {
  return shellPlatform() === "windows";
}

/**
 * macOS only: the overlay traffic lights land in the sidebar's top-left
 * corner rather than on a strip of their own. Windows has its custom caption,
 * Linux and the browser have the OS title bar — none of them reserve space.
 */
export function hostsTrafficLights(): boolean {
  return isMac();
}

/**
 * Whether the left column may be folded away.
 *
 * macOS paints its traffic lights over the window's top-left corner, and that
 * corner belongs to the OS: the sidebar is what keeps them off the content,
 * so a gutter wide enough to hold them instead would take more room than the
 * column it replaced. Everywhere else the corner is ours to spend.
 */
export function canCollapseSidebar(): boolean {
  return !isMac();
}
