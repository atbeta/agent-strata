import type { OpencodeRuntime } from "./api";
import { inDesktopShell } from "./shell";

/**
 * The shell, not the service, owns the binary. These commands re-inspect it and
 * save a chosen path; neither starts or restarts anything, because a running
 * server keeps the binary it was launched with.
 */
export async function checkOpencodeRuntime(): Promise<OpencodeRuntime | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<OpencodeRuntime>("opencode_runtime");
}

export async function setOpencodeBinary(path: string | null): Promise<OpencodeRuntime | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<OpencodeRuntime>("set_opencode_bin", { path });
}

/** The native picker; the title is passed in so the caller can localize it. */
export async function chooseOpencodeBinary(title: string): Promise<string | null> {
  if (!inDesktopShell()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ multiple: false, directory: false, title });
  return typeof picked === "string" ? picked : null;
}

/** Ask the shell's supervisor to replace the embedded server. */
export async function restartOpencode(): Promise<void> {
  if (!inDesktopShell()) throw new Error("desktop only");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("restart_opencode");
}

/**
 * Answer the embedded server's domain login prompt. The forked CLI reads the
 * pair from stdin before it will serve; a refusal keeps the prompt parked and
 * flips the launch state to authFailed so the form can be submitted again.
 */
export async function opencodeLogin(username: string, password: string): Promise<void> {
  if (!inDesktopShell()) throw new Error("desktop only");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("opencode_login", { username, password });
}

/** Open the shell/OpenCode log; returns the path that was opened. */
export async function openOpencodeLog(): Promise<string> {
  if (!inDesktopShell()) throw new Error("desktop only");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("open_log_file");
}

/**
 * Why the shell could not start its service, when it knows.
 *
 * The one cause that looks exactly like a hang from the page's side is a port
 * somebody else holds: there is no process to connect to, no error in any read
 * the page makes, and the only evidence is a line in the shell's own log. The
 * shell files it; this reads it so the launch screen can say which port.
 */
/**
 * Ask the shell to start the service again.
 *
 * The first launch already gave up when the port was taken, and probing
 * `/health` cannot undo that: the occupant answers it, and this process was
 * never spawned. A retry has to go back to the shell.
 */
export async function retryDesktopService(opts?: { force?: boolean }): Promise<void> {
  if (!inDesktopShell()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  // `force` replaces a child that is still alive. The launch screen must not
  // pass it: a service that never started has nothing to replace, and a live
  // one there is the thing the reader is retrying toward. The watchdog does,
  // because a child that accepts the connection and never answers is exactly
  // the stuck service, and leaving it running is what made the retry a no-op.
  await invoke("retry_service", opts?.force ? { force: true } : {});
}

/**
 * Why the service stopped, when it wrote it down.
 *
 * The service is the only one that knows: it is the process that died. It
 * writes the reason beside its own log, and this reads it back so the page
 * can say what happened rather than only that it did.
 */
export async function readServiceCrash(): Promise<{ code?: string; detail?: string; at?: string } | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const value = await invoke<{ code?: string; detail?: string; at?: string } | null>("service_crash");
    return value ?? undefined;
  } catch {
    // An older shell has no such command, and a reason it cannot read is the
    // same as no reason at all.
    return undefined;
  }
}

export interface ServiceErrorInfo {
  code?: string;
  port?: number;
  detail?: string;
}

export async function readServiceError(): Promise<ServiceErrorInfo | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const value = await invoke<ServiceErrorInfo | null>("service_error");
    return value ?? undefined;
  } catch {
    // An older shell has no such command, and a missing explanation is the
    // same as none having been written.
    return undefined;
  }
}

export async function readServiceStarting(): Promise<boolean> {
  if (!inDesktopShell()) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return (await invoke<boolean>("service_starting")) === true;
  } catch {
    // Older shells without this command fall back to the fixed boot timeout.
    return false;
  }
}
