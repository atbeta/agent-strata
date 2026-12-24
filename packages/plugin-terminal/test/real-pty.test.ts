import { describe, expect, test } from "bun:test";
import { PtyManager } from "../src/manager";

const posix = process.platform !== "win32";

async function waitFor(manager: PtyManager, id: string, wanted: string): Promise<string> {
  let output = "";
  for (let i = 0; i < 100; i++) {
    const page = manager.read("s", id, 0, 64 * 1024);
    output = new TextDecoder().decode(page.data);
    if (output.includes(wanted)) return output;
    await Bun.sleep(25);
  }
  throw new Error(`terminal did not print ${wanted}: ${output}`);
}

describe.skipIf(!posix)("native PTY", () => {
  test("a child sees a TTY and survives listener detach", async () => {
    const manager = new PtyManager();
    const info = manager.create({
      sessionId: "s",
      title: "probe",
      argv: ["/bin/sh", "-c", "printf 'tty='; if [ -t 0 ]; then echo yes; else echo no; fi; read line; printf 'got=%s\\n' \"$line\"; sleep 30"],
      command: "probe",
      cwd: process.cwd(),
      mode: "shared",
      rows: 24,
      cols: 80,
    });
    try {
      await waitFor(manager, info.id, "tty=yes");
      const attached = manager.attach("s", info.id, () => {});
      attached.unsubscribe();
      manager.write("s", info.id, "hello\n");
      await waitFor(manager, info.id, "got=hello");
      const reattached = manager.attach("s", info.id, () => {});
      expect(new TextDecoder().decode(reattached.replay)).toContain("got=hello");
      reattached.unsubscribe();
      manager.resize("s", info.id, 30, 100);
    } finally {
      await manager.closeAll();
    }
    expect(manager.list("s")).toEqual([]);
  }, 10_000);

  test("signals reach the foreground job without killing the shell", async () => {
    const manager = new PtyManager();
    const info = manager.create({
      sessionId: "s",
      title: "signal",
      argv: ["/bin/sh"],
      command: "/bin/sh",
      cwd: process.cwd(),
      mode: "shared",
      rows: 24,
      cols: 80,
    });
    try {
      manager.write("s", info.id, "sleep 30\n", "agent");
      await Bun.sleep(100);
      await manager.signal("s", info.id, "SIGTERM", "agent");
      manager.write("s", info.id, "printf 'shell-alive=%s\\n' \"$?\"\n", "agent");
      await waitFor(manager, info.id, "shell-alive=");
      await expect(manager.signal("s", info.id, "SIGTERM", "agent")).rejects.toThrow("shell itself");
      expect(await manager.close("s", info.id, "agent")).toEqual({ cleanup: "exited" });
    } finally {
      await manager.closeAll();
    }
  }, 10_000);

  test("closing a terminal kills stubborn children that ignore SIGHUP and SIGTERM", async () => {
    const manager = new PtyManager();
    const info = manager.create({
      sessionId: "s",
      title: "stubborn-child",
      argv: ["/bin/sh"],
      command: "/bin/sh",
      cwd: process.cwd(),
      mode: "shared",
      rows: 24,
      cols: 80,
    });
    let stubbornPid: number | undefined;
    try {
      manager.write(
        "s",
        info.id,
        "(trap '' HUP TERM; sh -c 'printf \"STUBBORN\"\"_PID=%s\\n\" \"$$\"; exec sleep 30')\n",
        "agent",
      );
      const out = await waitFor(manager, info.id, "STUBBORN_PID=");
      const match = /STUBBORN_PID=(\d+)/.exec(out);
      expect(match).not.toBeNull();
      stubbornPid = Number(match![1]);
      expect(() => process.kill(stubbornPid!, 0)).not.toThrow();

      expect(await manager.close("s", info.id, "agent")).toEqual({ cleanup: "exited" });
      let alive = true;
      try {
        process.kill(stubbornPid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (stubbornPid !== undefined) {
        try {
          process.kill(stubbornPid, "SIGKILL");
        } catch {}
      }
      await manager.closeAll();
    }
  }, 10_000);
});
