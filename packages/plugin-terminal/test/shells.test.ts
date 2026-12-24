import { describe, expect, test } from "bun:test";
import { shellArgv, shellByName, shellsPlatform } from "../src/shells";
import type { PtyShell } from "../src/types";

const shell = (name: string): PtyShell => ({ name, path: `/bin/${name}`, acceptable: true });

describe("agent and user shell profiles", () => {
  test("agent-created interactive shells skip user configuration", () => {
    expect(shellArgv(shell("zsh"), undefined, "darwin", { profile: false })).toEqual(["/bin/zsh", "-f"]);
    expect(shellArgv(shell("bash"), undefined, "linux", { profile: false })).toEqual([
      "/bin/bash",
      "--noprofile",
      "--norc",
    ]);
    expect(shellArgv(shell("fish"), undefined, "linux", { profile: false })).toEqual(["/bin/fish", "--no-config"]);
  });

  test("panel-created shells keep the user's normal profile and use login shells on macOS", () => {
    expect(shellArgv(shell("zsh"), undefined, "darwin", { profile: true })).toEqual(["/bin/zsh", "-l"]);
    expect(shellArgv(shell("bash"), undefined, "darwin", { profile: true })).toEqual(["/bin/bash", "-l"]);
    expect(shellArgv(shell("fish"), undefined, "darwin", { profile: true })).toEqual(["/bin/fish", "-l"]);
    expect(shellArgv(shell("sh"), undefined, "darwin", { profile: true })).toEqual(["/bin/sh"]);
    expect(shellArgv(shell("zsh"), undefined, "linux", { profile: true })).toEqual(["/bin/zsh"]);
    expect(shellArgv(shell("zsh"), undefined, "linux")).toEqual(["/bin/zsh"]);
  });

  test("command execution keeps shell -c semantics", () => {
    expect(shellArgv(shell("zsh"), "printf ok", "darwin", { profile: false })).toEqual([
      "/bin/zsh",
      "-f",
      "-c",
      "printf ok",
    ]);
    expect(shellArgv(shell("bash"), "printf ok", "linux", { profile: false })).toEqual([
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-c",
      "printf ok",
    ]);
    expect(shellArgv(shell("pwsh"), undefined, "win32", { profile: false })).toEqual([
      "/bin/pwsh",
      "-NoLogo",
      "-NoProfile",
    ]);
  });

  test("Windows shell names and platform detection tolerate case and .exe suffixes", () => {
    const shells: PtyShell[] = [
      { name: "PowerShell", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", acceptable: true },
      { name: "Cmd", path: "C:\\Windows\\System32\\cmd.exe", acceptable: true },
    ];
    expect(shellsPlatform(shells)).toBe("win32");
    expect(shellByName(shells, "powershell", "win32")?.name).toBe("PowerShell");
    expect(shellByName(shells, "CMD.EXE", "win32")?.name).toBe("Cmd");
    expect(shellArgv(shells[1]!, "echo ok", "win32")).toEqual([shells[1]!.path, "/d", "/s", "/c", "echo ok"]);
    expect(shellArgv(shells[1]!, undefined, "win32")).toEqual([shells[1]!.path]);

    const pwshOnly: PtyShell[] = [{ name: "pwsh", path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", acceptable: true }];
    expect(shellsPlatform(pwshOnly)).toBe("win32");
    expect(shellsPlatform([{ name: "bash", path: "/bin/bash", acceptable: true }])).toBe("linux");
    expect(shellByName([shell("bash")], "Bash", "linux")).toBeUndefined();
  });
});
