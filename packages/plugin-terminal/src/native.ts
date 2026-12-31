import { spawn as bunSpawn } from "bun";
import type { PtyProcess, PtySignal, PtySpawn, PtyTerminate, TerminalSignal } from "./types";

export const spawnPty: PtySpawn = (input) => {
  const child = bunSpawn(input.argv, {
    cwd: input.cwd,
    env: input.env,
    detached: input.detached,
    windowsHide: true,
    terminal: {
      cols: input.cols,
      rows: input.rows,
      data: (_terminal, data) => input.onData(data),
    },
  });
  if (!child.terminal) throw new Error("could not allocate a pseudo-terminal");
  return child as PtyProcess;
};

export const signalPty: PtySignal = async (child, signal, platform) => {
  if (platform === "win32") {
    if (signal !== "SIGINT") throw new Error(`${signal} is not supported for Windows terminals`);
    child.terminal.write("\x03");
    return;
  }
  const group = await foregroundProcessGroup(child);
  if (group === child.pid) {
    throw new Error("the signal would reach the shell itself; use terminal_close to end the terminal");
  }
  process.kill(-group, signal);
};

async function foregroundProcessGroup(child: PtyProcess): Promise<number> {
  const tty = (await ps(["-p", String(child.pid), "-o", "tty="])).trim();
  if (!tty || tty === "??" || tty === "?") throw new Error("could not find the terminal's foreground process group");
  const rows = (await ps(["-t", tty, "-o", "tpgid="])).trim().split(/\s+/);
  const group = Number(rows[0]);
  if (!Number.isSafeInteger(group) || group <= 0) {
    throw new Error("could not find the terminal's foreground process group");
  }
  return group;
}

async function ps(args: string[]): Promise<string> {
  const child = bunSpawn(["ps", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("could not inspect the terminal's foreground process group");
  return output;
}

async function terminalProcessGroups(child: PtyProcess): Promise<number[]> {
  const groups = new Set<number>([child.pid]);
  try {
    const tty = (await ps(["-p", String(child.pid), "-o", "tty="])).trim();
    if (tty && tty !== "??" && tty !== "?") {
      const rows = (await ps(["-t", tty, "-o", "pgid=,tpgid="])).trim().split(/\s+/);
      for (const token of rows) {
        const pgid = Number(token);
        if (Number.isSafeInteger(pgid) && pgid > 0) groups.add(pgid);
      }
    }
  } catch {
    // Best effort: fall back to the shell's own process group.
  }
  return [...groups];
}

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM means at least one member of the process group still exists.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export const terminatePty: PtyTerminate = async (child, platform) => {
  const waitExit = (ms: number) =>
    Promise.race([
      child.exited.then(() => true).catch(() => true),
      Bun.sleep(ms).then(() => false),
    ]);
  let exited = false;
  if (platform === "win32") {
    // Run `taskkill /T /F` while the root PID is still alive so Windows walks
    // and terminates the entire descendant process tree instead of stranding
    // grandchildren after the shell exits.
    try {
      const taskkill = bunSpawn(["taskkill", "/PID", String(child.pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      await taskkill.exited;
    } catch {
      // taskkill may fail if the process tree already exited before termination.
    }
    try {
      child.kill();
    } catch {
      // Child process may already have exited after taskkill.
    }
    exited = await waitExit(1000);
  } else {
    // Capture every process group attached to this PTY (the shell's group plus
    // any foreground/background job groups) before signaling the shell.
    const pgids = await terminalProcessGroups(child);
    const anyGroupAlive = () => pgids.some(processGroupAlive);
    const waitAllDead = async (budgetMs: number): Promise<boolean> => {
      const deadline = Date.now() + budgetMs;
      if (!exited) {
        const left = Math.max(0, deadline - Date.now());
        exited = await waitExit(left);
      }
      while (exited && anyGroupAlive() && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      return exited && !anyGroupAlive();
    };
    const signalGroups = (sig: NodeJS.Signals) => {
      for (const pgid of pgids) {
        try {
          process.kill(-pgid, sig);
        } catch (error) {
          // ESRCH means the process group has already exited; ignore race during teardown.
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") {
            // Best-effort teardown across discovered process groups; EPERM is non-fatal.
          }
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Shell process may already have exited after signaling its group.
      }
    };
    // Give interactive shells and foreground programs (SSH, editors, DB CLIs)
    // a brief chance to flush state and release locks on SIGHUP/SIGTERM before
    // escalating to SIGKILL for any surviving shell or job process group.
    signalGroups("SIGHUP");
    signalGroups("SIGTERM");
    let allDead = await waitAllDead(300);
    if (!allDead) {
      signalGroups("SIGKILL");
      allDead = await waitAllDead(700);
    }
    exited = allDead;
  }
  try {
    child.terminal.close();
  } catch {
    // PTY handle may already be closed when the child exits.
  }
  return exited ? "exited" : "unconfirmed";
};

export type { TerminalSignal };
