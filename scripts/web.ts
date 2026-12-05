// One process for the browser UI.
//
// Builds the desktop UI, then starts the service in web mode with that build
// as its page. The desktop shell is not involved. A password, a public host
// list and the bind address all come from the environment, the same names
// the container uses.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const uiDir = join(root, "apps/desktop/ui/dist");
const skipBuild = process.argv.includes("--no-build");

if (!skipBuild) {
  const code = await exitCode(spawn("bun", ["run", "--cwd", "apps/desktop/ui", "build"], { cwd: root, stdio: "inherit" }));
  if (code !== 0) process.exit(code);
} else if (!existsSync(join(uiDir, "index.html"))) {
  console.error("no built UI at apps/desktop/ui/dist; run without --no-build");
  process.exit(1);
}

const child = spawn("bun", ["run", "packages/service/src/index.ts"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    STRATA_WEB: "1",
    STRATA_UI_DIR: process.env.STRATA_UI_DIR ?? uiDir,
  },
});

const code = await exitCode(child);
process.exit(code);

function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve) => {
    child.on("exit", (status) => resolve(status ?? 1));
    child.on("error", () => resolve(1));
  });
}
