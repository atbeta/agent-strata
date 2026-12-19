import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  branchFromHead,
  canonical,
  toplevel,
  worktreeAdd,
  worktreeInfo,
  worktreeList,
  worktreeRemove,
  worktreeRoots,
  withWorktrees,
} from "../src/worktree";
import { delegateWorktree } from "../src/worktree-delegate";
import { opencodeExtension } from "../src/opencode-extension";

/**
 * Real git, real temp repos — the functions are thin wrappers over git's own
 * answers, so the meaningful test is whether those answers land where the
 * routes and the sidebar expect them.
 */

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "strata-wt-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8" });

/** A committed file, so `worktree add` has a HEAD to start from. */
function makeRepo(): string {
  const repo = tempDir();
  git(repo, "init");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "f"), "x");
  git(repo, "add", "f");
  git(repo, "commit", "-m", "init");
  return repo;
}

describe("toplevel", () => {
  test("finds the repo root from a nested dir, nothing outside a repo", async () => {
    const repo = makeRepo();
    expect(await toplevel(repo)).toBeTruthy();
    expect(await toplevel(tempDir())).toBeUndefined();
  });
});

describe("branchFromHead", () => {
  const checkout = (head: string): string => {
    const dir = tempDir();
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), head);
    return dir;
  };

  test("reads the branch from a nested directory without starting git", () => {
    const repo = checkout("ref: refs/heads/feature/login\r\n");
    expect(branchFromHead(repo)).toBe("feature/login");
    const nested = join(repo, "packages", "app");
    mkdirSync(nested, { recursive: true });
    expect(branchFromHead(nested)).toBe("feature/login");
  });

  test("a detached HEAD is null, distinct from an unknown layout", () => {
    expect(branchFromHead(checkout("0123456789abcdef0123456789abcdef01234567\n"))).toBeNull();
  });

  test("follows a linked worktree's .git file, relative or absolute", () => {
    const gitDir = join(tempDir(), "gitdir");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/linked\n");
    const rel = tempDir();
    writeFileSync(join(rel, ".git"), `gitdir: ${relative(rel, gitDir)}\n`);
    expect(branchFromHead(rel)).toBe("linked");
    const abs = tempDir();
    writeFileSync(join(abs, ".git"), `gitdir: ${gitDir}\n`);
    expect(branchFromHead(abs)).toBe("linked");
  });

  test("unreadable or unfamiliar layouts stay unknown so the caller falls back to git", () => {
    expect(branchFromHead(tempDir())).toBeUndefined();
    const missingHead = tempDir();
    mkdirSync(join(missingHead, ".git"));
    expect(branchFromHead(missingHead)).toBeUndefined();
    expect(branchFromHead(checkout("not a branch or an object id\n"))).toBeUndefined();
    expect(branchFromHead(join(checkout("ref: refs/heads/main\n"), "gone"))).toBeUndefined();
  });
});

test("session VCS follows local checkouts even when OpenCode keeps reporting the old branch", async () => {
  const repo = makeRepo();
  const dir = join(tempDir(), "linked");
  expect(git(repo, "worktree", "add", "-b", "first", dir).status).toBe(0);
  const stale = { branch: "old", default_branch: "main" };
  const read = async (baseUrl: string, apiVersion: "v1" | "v2") => {
    const ext = opencodeExtension({
      baseUrl,
      apiVersion,
      fetch: (async (_input: string | URL | Request) => Response.json(apiVersion === "v1" ? stale : {
        location: { directory: dir },
        data: { branch: { current: "old", default: "main" } },
      })) as typeof fetch,
    });
    return (await ext.get("/vcs", new URLSearchParams({ directory: repo }), dir)).json();
  };
  const local = "http://127.0.0.1:4096";
  expect(await read(local, "v1")).toEqual({ ...stale, branch: "first" });
  expect(git(dir, "checkout", "-b", "second").status).toBe(0);
  expect(await read(local, "v2")).toEqual({ ...stale, branch: "second" });
  expect(await read("https://remote.example", "v2")).toEqual(stale);
  expect(git(dir, "checkout", "--detach").status).toBe(0);
  expect(await read(local, "v2")).toEqual({ ...stale, branch: null });
});

describe("worktreeAdd", () => {
  test("creates a checkout under the state dir on a strata branch", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    // canonical() resolves /var → /private/var, so compare against the
    // resolved root the way the implementation does
    expect(wt.directory.startsWith(canonical(join(state, "worktrees")))).toBe(true);
    expect(wt.branch.startsWith("strata/")).toBe(true);
    expect(wt.repo).toBeTruthy();
    expect(existsSync(join(wt.directory, "f"))).toBe(true);
  });

  test("rejects a directory that is not a repo", async () => {
    await expect(worktreeAdd({ dir: tempDir(), stateDir: tempDir() })).rejects.toThrow(
      "not a git repository",
    );
  });

  test("a name cannot escape the checkout root", async () => {
    const repo = makeRepo();
    const state = tempDir();
    await expect(
      worktreeAdd({ dir: repo, stateDir: state, name: "../../escaped", branch: "strata/safe" }),
    ).rejects.toThrow("invalid worktree name");
    expect(existsSync(join(state, "escaped"))).toBe(false);
    await expect(worktreeAdd({ dir: repo, stateDir: state, name: "nested/name" })).rejects.toThrow(
      "invalid worktree name",
    );
    for (const bad of ["bad..name", "has space", "feat~1", "a:b", "foo.lock", ".hidden", "a\\b"]) {
      await expect(worktreeAdd({ dir: repo, stateDir: state, name: bad })).rejects.toThrow(
        "invalid worktree name",
      );
    }
  });

  test("two adds in a row do not collide on the same name", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const a = await worktreeAdd({ dir: repo, name: "fixed", stateDir: state });
    const b = await worktreeAdd({ dir: repo, name: "fixed", stateDir: state });
    expect(a.directory).not.toBe(b.directory);
    expect(existsSync(a.directory)).toBe(true);
  });
});

describe("worktreeInfo / worktreeList", () => {
  test("the linked checkout reports its repo and branch; the main checkout does not", async () => {
    const repo = makeRepo();
    const wt = await worktreeAdd({ dir: repo, stateDir: tempDir() });
    const info = await worktreeInfo(wt.directory);
    expect(info?.branch).toBe(wt.branch);
    expect(info?.repo).toBe(wt.repo);
    expect(await worktreeInfo(repo)).toBeUndefined();
  });

  test("list sees the worktree git knows about", async () => {
    const repo = makeRepo();
    const wt = await worktreeAdd({ dir: repo, stateDir: tempDir() });
    const list = await worktreeList(repo);
    expect(list.length).toBe(2);
    const linked = list.find((e) => e.path === wt.directory);
    expect(linked?.branch).toBe(wt.branch);
    expect(linked?.main).toBe(false);
    expect(list.find((e) => e.main)?.path).toBe(wt.repo);
  });
});

describe("worktreeRemove", () => {
  test("removes a clean worktree and keeps its branch", async () => {
    const repo = makeRepo();
    const wt = await worktreeAdd({ dir: repo, stateDir: tempDir() });
    await worktreeRemove({ dir: wt.directory, stateDir: tempDir() });
    expect(existsSync(wt.directory)).toBe(false);
    const branches = git(repo, "branch", "--list", wt.branch).stdout;
    expect(branches).toContain(wt.branch);
  });

  test("refuses a dirty worktree until forced", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    writeFileSync(join(wt.directory, "dirty"), "x");
    await expect(worktreeRemove({ dir: wt.directory, stateDir: state })).rejects.toThrow(
      "uncommitted changes",
    );
    await worktreeRemove({ dir: wt.directory, force: true, stateDir: state });
    expect(existsSync(wt.directory)).toBe(false);
  });

  test("missing git metadata does not bypass the dirty check", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    writeFileSync(join(wt.directory, "dirty"), "do not lose");
    rmSync(join(wt.directory, ".git"));

    await expect(
      worktreeRemove({ dir: wt.directory, stateDir: state, repos: async () => [repo] }),
    ).rejects.toThrow("uncommitted changes");
    expect(readFileSync(join(wt.directory, "dirty"), "utf8")).toBe("do not lose");

    await worktreeRemove({ dir: wt.directory, stateDir: state, force: true, repos: async () => [repo] });
    expect(existsSync(wt.directory)).toBe(false);
  });

  test("the main checkout is not removable through this door", async () => {
    const repo = makeRepo();
    await expect(
      worktreeRemove({ dir: repo, stateDir: tempDir() }),
    ).rejects.toThrow("not a worktree");
  });

  test("a locked worktree asks for the second click, then goes", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    git(repo, "worktree", "lock", wt.directory);
    // One --force refuses a locked checkout outright, so the reader could
    // never remove one; the error asks for the click that forces it.
    await expect(worktreeRemove({ dir: wt.directory, stateDir: state })).rejects.toThrow(
      "worktree locked",
    );
    await worktreeRemove({ dir: wt.directory, force: true, stateDir: state });
    expect(existsSync(wt.directory)).toBe(false);
  });

  test("a folder something still holds says so, not git's own sentence", async () => {
    // A directory nobody can write into cannot be emptied — the same shape as
    // a file a dev server or an editor still has open on Windows.
    if (process.platform === "win32") return;
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    writeFileSync(join(wt.directory, "locked"), "x");
    chmodSync(wt.directory, 0o500);
    try {
      await expect(
        worktreeRemove({ dir: wt.directory, force: true, stateDir: state }),
      ).rejects.toThrow("worktree in use");
      expect(existsSync(wt.directory)).toBe(true);
      // The checkout is not stranded by the failure: git still knows it, so
      // it stays in the sidebar and the reader can try again once whatever
      // held the folder lets go.
      expect(git(repo, "worktree", "list", "--porcelain").stdout).toContain(wt.directory);
    } finally {
      chmodSync(wt.directory, 0o700);
    }
  });

  test("the folder is released only when it is the thing that will not empty", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    let released = 0;
    const release = async () => {
      released += 1;
    };
    // A dirty checkout only asks for a second click — nothing should die for it.
    writeFileSync(join(wt.directory, "dirty"), "x");
    await expect(
      worktreeRemove({ dir: wt.directory, stateDir: state, release }),
    ).rejects.toThrow("uncommitted changes");
    expect(released).toBe(0);
    // When the folder itself will not empty, it is asked for.
    rmSync(join(wt.directory, "dirty"));
    if (process.platform !== "win32") {
      chmodSync(wt.directory, 0o500);
      try {
        await expect(
          worktreeRemove({ dir: wt.directory, force: true, stateDir: state, release }),
        ).rejects.toThrow("worktree in use");
        expect(released).toBe(1);
      } finally {
        chmodSync(wt.directory, 0o700);
      }
    }
  });

  test("a checkout whose folder was emptied is still removable", async () => {
    // What a removal that emptied the folder and could not remove it leaves
    // behind: the checkout is gone from the disk, git still lists it by path,
    // and the empty folder cannot say which repository it belongs to.
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    for (const name of readdirSync(wt.directory)) {
      rmSync(join(wt.directory, name), { recursive: true, force: true });
    }
    // An emptied folder answers nothing…
    expect(await worktreeInfo(wt.directory)).toBeUndefined();
    // …but git still lists the checkout by path. Git spells a Windows path
    // with forward slashes and a path built here is spelled with backslashes,
    // so the two are compared in one spelling.
    const listed = git(repo, "worktree", "list", "--porcelain").stdout.replace(/\\/g, "/");
    expect(listed).toContain(wt.directory.replace(/\\/g, "/"));

    // Asked of the repositories the app knows about, the checkout is found
    // again and goes away.
    await worktreeRemove({ dir: wt.directory, force: true, stateDir: state, repos: async () => [repo] });
    expect(existsSync(wt.directory)).toBe(false);
    // The branch is not what was asked for.
    expect(git(repo, "branch", "--list", wt.branch).stdout).toContain(wt.branch);
  });

  test("a checkout whose folder was emptied is found through a sibling", async () => {
    // The app keeps one folder of checkouts per repository, and every checkout
    // in it points back at the same repository. A sibling that still has its
    // `.git` file therefore says which repository the folder belongs to — the
    // answer for a checkout whose own file went when the folder was emptied,
    // and the one the app would have if no session is in that repository any
    // more.
    const repo = makeRepo();
    const state = tempDir();
    const first = await worktreeAdd({ dir: repo, stateDir: state });
    const second = await worktreeAdd({ dir: repo, stateDir: state });
    for (const name of readdirSync(second.directory)) {
      rmSync(join(second.directory, name), { recursive: true, force: true });
    }
    // No repository is offered, and none is needed.
    await worktreeRemove({ dir: second.directory, force: true, stateDir: state });
    expect(existsSync(second.directory)).toBe(false);
    // The sibling is a checkout of its own, and it is not touched.
    expect(existsSync(first.directory)).toBe(true);
  });

  test("a checkout whose folder was deleted is still removable", async () => {
    // The folder is gone — the reader deleted it, or a removal emptied it and
    // something else finished the job — but git still lists the checkout, and
    // that listing is what puts the row in the sidebar. Refusing because the
    // directory cannot be found leaves the row up, and every later click
    // fails the same way.
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    rmSync(wt.directory, { recursive: true, force: true });
    expect(existsSync(wt.directory)).toBe(false);

    const marked = await withWorktrees([{ directory: repo }], state);
    expect(marked.some((w) => w.directory === wt.directory)).toBe(true);

    await worktreeRemove({
      dir: wt.directory,
      stateDir: state,
      repos: async () => [repo],
    });
    const listed = git(repo, "worktree", "list", "--porcelain").stdout.replace(/\\/g, "/");
    expect(listed).not.toContain(wt.directory.replace(/\\/g, "/"));
    // The branch is not what was asked for.
    expect(git(repo, "branch", "--list", wt.branch).stdout).toContain(wt.branch);
    // The row came from the registration. With that gone, the row is gone.
    const after = await withWorktrees([{ directory: repo }], state);
    expect(after.some((w) => w.directory === wt.directory)).toBe(false);
  });

  test("a deleted locked checkout still asks, then the registration goes", async () => {
    // The folder is already gone, so the lock is only protecting the row in
    // git's list. The second click is what clears it — the same click a
    // locked checkout that is still on disk asks for.
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    git(repo, "worktree", "lock", wt.directory);
    rmSync(wt.directory, { recursive: true, force: true });
    await expect(
      worktreeRemove({ dir: wt.directory, stateDir: state, repos: async () => [repo] }),
    ).rejects.toThrow("worktree locked");
    await worktreeRemove({
      dir: wt.directory,
      force: true,
      stateDir: state,
      repos: async () => [repo],
    });
    const listed = git(repo, "worktree", "list", "--porcelain").stdout.replace(/\\/g, "/");
    expect(listed).not.toContain(wt.directory.replace(/\\/g, "/"));
  });

  test("a deleted checkout is found through a sibling", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const first = await worktreeAdd({ dir: repo, stateDir: state });
    const second = await worktreeAdd({ dir: repo, stateDir: state });
    rmSync(second.directory, { recursive: true, force: true });
    await worktreeRemove({ dir: second.directory, stateDir: state });
    const listed = git(repo, "worktree", "list", "--porcelain").stdout.replace(/\\/g, "/");
    expect(listed).not.toContain(second.directory.replace(/\\/g, "/"));
    expect(existsSync(first.directory)).toBe(true);
  });

  test("a checkout git gave up on is still ours to remove", async () => {
    // What an older removal left behind: git dropped the registration, so
    // nothing in git names the checkout — only the folder is left.
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    const admin = join(repo, ".git", "worktrees");
    for (const name of readdirSync(admin)) {
      rmSync(join(admin, name), { recursive: true, force: true });
    }
    expect(git(repo, "worktree", "list", "--porcelain").stdout).not.toContain(wt.directory);
    // It is still listed, so the remove action can reach it…
    const listed = await withWorktrees([], state);
    const orphan = listed.find((w) => w.directory === wt.directory);
    expect(orphan?.worktree).toBeTruthy();
    // …and removing it works, even though git has forgotten it.
    await worktreeRemove({ dir: wt.directory, force: true, stateDir: state });
    expect(existsSync(wt.directory)).toBe(false);
  });
});

describe("withWorktrees", () => {
  test("marks session dirs that are worktrees and surfaces orphans under the root", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    const orphan = await worktreeAdd({ dir: repo, stateDir: state });
    const marked = await withWorktrees(
      [
        { directory: repo },
        { directory: wt.directory },
        { directory: tempDir() },
      ],
      state,
    );
    const byDir = new Map(marked.map((w) => [w.directory, w]));
    expect(byDir.get(repo)?.worktree).toBeUndefined();
    expect(byDir.get(wt.directory)?.worktree?.branch).toBe(wt.branch);
    // the worktree no session points at still gets a row — its remove button
    // lives on that empty group
    expect(byDir.get(orphan.directory)?.worktree?.branch).toBe(orphan.branch);
  });

  test("marks which dirs a repository claims — the worktree button's gate", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const wt = await worktreeAdd({ dir: repo, stateDir: state });
    const plain = tempDir();
    const marked = await withWorktrees(
      [{ directory: repo }, { directory: wt.directory }, { directory: plain }],
      state,
    );
    const byDir = new Map(marked.map((w) => [w.directory, w]));
    // canonical(), not realpathSync(): a Windows temp path spelled through
    // its 8.3 alias realpaths back short, and the service reports the long
    // name git itself prints.
    expect(byDir.get(repo)?.repo).toBe(canonical(repo));
    // a linked worktree names its repo's main checkout, not its own root —
    // the listing that ran inside it must not point the mark at itself
    expect(byDir.get(wt.directory)?.repo).toBe(canonical(repo));
    expect(byDir.get(plain)?.repo).toBeUndefined();
  });

  /**
   * Every `git` this module runs must stay off the desktop.
   *
   * On Windows a console program started from a GUI process gets its own
   * console window. One workspace listing runs a `rev-parse` per directory and
   * a `worktree list` per repository, so without `windowsHide` a reader with a
   * few hundred stored sessions got dozens of black windows opening and closing
   * — and the page retries that request, so the wave repeated.
   *
   * No test on this platform can observe the window; the assertion is on the
   * source, which is the only thing that can be checked from here. It is
   * deliberately narrow: one `spawn` call, and it must carry the flag.
   */
  test("no git runs without hiding its console window", () => {
    const src = readFileSync(new URL("../src/worktree.ts", import.meta.url), "utf8");
    const spawns = src.match(/spawn\(\[/g) ?? [];
    expect(spawns.length).toBe(1);
    // The options object that follows the single call has to name the flag.
    const at = src.indexOf('spawn(["git"');
    expect(at).toBeGreaterThan(-1);
    const options = src.slice(at, src.indexOf("});", at));
    expect(options).toContain("windowsHide: true");
  });
});

describe("where checkouts go", () => {
  /**
   * A configured root moves where new checkouts are made, and nothing else.
   *
   * The state dir's own `worktrees` stays a known root on purpose: checkouts
   * made before the setting existed still live there, and a sweep that only
   * knew the new root would leave them invisible and un-removable — a
   * directory the app created, cannot show, and refuses to delete.
   */
  test("a configured root takes new checkouts, and the old one still works", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const custom = tempDir();

    const fresh = await worktreeAdd({ dir: repo, stateDir: state, root: custom });
    expect(fresh.directory.startsWith(realpathSync(custom))).toBe(true);

    const legacy = await worktreeAdd({ dir: repo, stateDir: state });
    expect(legacy.directory.startsWith(realpathSync(state))).toBe(true);

    // Both are ours: the listing marks them, and both can be removed.
    const marked = await withWorktrees(
      [{ directory: repo }, { directory: fresh.directory }, { directory: legacy.directory }],
      state,
      { root: custom },
    );
    const byDir = new Map(marked.map((w) => [w.directory, w]));
    expect(byDir.get(fresh.directory)?.worktree?.branch).toBe(fresh.branch);
    expect(byDir.get(legacy.directory)?.worktree?.branch).toBe(legacy.branch);

    await worktreeRemove({ dir: fresh.directory, force: true, stateDir: state, root: custom });
    expect(existsSync(fresh.directory)).toBe(false);
    await worktreeRemove({ dir: legacy.directory, force: true, stateDir: state, root: custom });
    expect(existsSync(legacy.directory)).toBe(false);
  });

  test("a checkout under the old root is still found when the setting moved", async () => {
    // The one that would strand: made before the setting, listed while the
    // setting points elsewhere. It has to show up in the orphan sweep, and a
    // removal has to recognise it as ours.
    const repo = makeRepo();
    const state = tempDir();
    const custom = tempDir();
    const legacy = await worktreeAdd({ dir: repo, stateDir: state });

    const marked = await withWorktrees([{ directory: repo }], state, { root: custom });
    const row = marked.find((w) => w.directory === legacy.directory);
    expect(row?.worktree).toBeTruthy();

    await worktreeRemove({ dir: legacy.directory, force: true, stateDir: state, root: custom });
    expect(existsSync(legacy.directory)).toBe(false);
  });

  test("an empty setting falls back to the state dir", () => {
    const state = tempDir();
    const roots = worktreeRoots(state, "   ");
    expect(roots).toHaveLength(1);
    expect(roots[0]).toBe(realpathSync(state).endsWith("worktrees")
      ? realpathSync(state)
      : join(realpathSync(state), "worktrees"));
  });

  test("the two roots are both listed, configured first", () => {
    const state = tempDir();
    const custom = tempDir();
    const roots = worktreeRoots(state, custom);
    expect(roots).toHaveLength(2);
    expect(roots[0]).toBe(realpathSync(custom));
    expect(roots[1]).toBe(join(realpathSync(state), "worktrees"));
  });
});


describe("worktree delegation", () => {
  test("creates a real worktree and starts a session there with the complete task", async () => {
    const repo = makeRepo();
    const state = tempDir();
    const root = tempDir();
    const created: { connectionId: string; directory?: string }[] = [];
    const prompted: { sessionId: string; text: string }[] = [];
    const result = await delegateWorktree({
      directory: repo,
      connectionId: "local",
      backend: "opencode",
      baseUrl: "http://127.0.0.1:4096",
      task: "Implement the isolated feature",
      name: "feature-x",
      stateDir: state,
      root,
      control: {
        create: async (opts) => {
          created.push(opts);
          return { sessionId: "opencode:child" };
        },
        prompt: async (sessionId, text) => {
          prompted.push({ sessionId, text });
        },
      },
    });
    expect(result.sessionId).toBe("opencode:child");
    expect(result.branch).toBe("strata/feature-x");
    expect(result.directory.startsWith(canonical(root))).toBe(true);
    expect(existsSync(join(result.directory, "f"))).toBe(true);
    expect(created).toEqual([{ connectionId: "local", directory: result.directory }]);
    expect(prompted).toEqual([{ sessionId: "opencode:child", text: "Implement the isolated feature" }]);
  });

  test("a remote backend is refused before any worktree is created", async () => {
    const repo = makeRepo();
    const state = tempDir();
    let calls = 0;
    await expect(delegateWorktree({
      directory: repo,
      connectionId: "remote",
      backend: "opencode",
      baseUrl: "http://192.0.2.10:4096",
      task: "task",
      stateDir: state,
      control: {
        create: async () => { calls++; return { sessionId: "unused" }; },
        prompt: async () => { calls++; },
      },
    })).rejects.toThrow("requires a local backend");
    expect(calls).toBe(0);
    expect(existsSync(join(state, "worktrees"))).toBe(false);
  });

  test("a session failure leaves the created worktree visible and names its path", async () => {
    const repo = makeRepo();
    const state = tempDir();
    await expect(delegateWorktree({
      directory: repo,
      connectionId: "offline",
      backend: "opencode",
      baseUrl: "http://127.0.0.1:4096",
      task: "task",
      name: "kept",
      stateDir: state,
      control: {
        create: async () => { throw new Error("backend is offline"); },
        prompt: async () => { throw new Error("must not prompt"); },
      },
    })).rejects.toThrow(/worktree was created at .*kept.*no session could be started: backend is offline/);
    expect(existsSync(join(state, "worktrees"))).toBe(true);
  });
});
