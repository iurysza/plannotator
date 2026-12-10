/**
 * Where a path an agent names files its messages (inbox-project-root.ts):
 * the folder, the repository's toplevel, or, for a linked worktree, its main
 * repository. Proved with real git repositories, worktrees, submodules and
 * bare repositories made in temp folders; the cache and the answers an old
 * or missing git gives through a scripted runner. The user's git config is
 * kept out (GIT_CONFIG_GLOBAL=/dev/null, set and restored per test).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInboxProjectRoots,
  folderHoldsOtherWork,
  guessableProjects,
  hasInboxProjectMarker,
  INBOX_PROJECT_CONTAINER_SCAN_MAX,
  INBOX_PROJECT_MARKER_FILE,
  INBOX_PROJECT_NAMED_PATH_TTL_MS,
  inboxGitRunner,
  inboxProjectFolderOf,
  checkoutsHolderOf,
  isHomeOrRootFolder,
  isHomeOrRootShape,
  inboxProjectRootGitEnv,
  nearestProjectHolding,
  resolveCheckoutsFolder,
  resolveInboxProjectRoot,
  type InboxGitRunner,
} from "./inbox-project-root";

const scratch: string[] = [];
const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Run git in `cwd` for the test's own setup; fails the test when git fails. */
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** git as a runner, for scripted runners that answer some calls themselves. */
function createRealRunnerFor(): InboxGitRunner {
  return async (args, cwd) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
    return { exitCode: result.exitCode, stdout: result.stdout.toString() };
  };
}

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-project-root-")));
  scratch.push(root);
  return root;
}

/** A repository with one commit, a subfolder, and a linked worktree beside it (`../<name>-wt`). */
function repoWithWorktree(root: string, name = "api") {
  const main = join(root, name);
  mkdirSync(join(main, "src"), { recursive: true });
  git(root, "init", "-q", main);
  writeFileSync(join(main, "src", "index.ts"), "export {};\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "init");
  const worktree = join(root, `${name}-wt`);
  git(main, "worktree", "add", "-q", worktree, "-b", "feature");
  return { main, worktree };
}

describe("resolveInboxProjectRoot", () => {
  test("a folder outside any repository is its own project", async () => {
    const root = tempRoot();
    const notes = join(root, "notes");
    mkdirSync(notes);
    expect(await resolveInboxProjectRoot(notes)).toEqual({ root: notes, name: "notes", folder: notes, worktree: null, settled: true });
  });

  test("a subfolder of a repository files under its toplevel", async () => {
    const { main } = repoWithWorktree(tempRoot());
    const resolved = await resolveInboxProjectRoot(join(main, "src"));
    expect(resolved).toEqual({ root: main, name: "api", folder: join(main, "src"), worktree: null, settled: true });
  });

  test("a linked worktree, and any folder in it, folds into the main repository", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    expect(await resolveInboxProjectRoot(worktree)).toEqual({ root: main, name: "api", folder: worktree, worktree, linked: true, settled: true });
    mkdirSync(join(worktree, "src", "deep"), { recursive: true });
    expect(await resolveInboxProjectRoot(join(worktree, "src", "deep"))).toEqual({
      root: main,
      name: "api",
      folder: join(worktree, "src", "deep"),
      worktree,
      linked: true,
      settled: true,
    });
  });

  test("a Claude Code agent worktree inside the repository folds into it", async () => {
    const { main } = repoWithWorktree(tempRoot());
    const agent = join(main, ".claude", "worktrees", "agent-aa0c12ba3edf0ee3f");
    git(main, "worktree", "add", "-q", agent, "-b", "agent");
    expect(await resolveInboxProjectRoot(agent)).toEqual({ root: main, name: "api", folder: agent, worktree: agent, linked: true, settled: true });
  });

  test("symlinks on either side: the worktree reached through a link, and a main repository reached through one", async () => {
    const root = tempRoot();
    const real = join(root, "real");
    mkdirSync(real);
    const { main, worktree } = repoWithWorktree(real);
    symlinkSync(worktree, join(root, "wt-link"));
    expect(await resolveInboxProjectRoot(join(root, "wt-link"))).toMatchObject({ root: main, folder: worktree, worktree });
    // A worktree made through a symlinked spelling of the main repository.
    symlinkSync(main, join(root, "main-link"));
    const viaLink = join(root, "wt2");
    git(join(root, "main-link"), "worktree", "add", "-q", viaLink, "-b", "second");
    expect(await resolveInboxProjectRoot(viaLink)).toMatchObject({ root: main, worktree: viaLink });
  });

  test("a submodule is not a worktree: it stays its own project, and its own worktrees fold into it", async () => {
    const root = tempRoot();
    const { main: library } = repoWithWorktree(root, "library");
    const superproject = join(root, "app");
    git(root, "init", "-q", superproject);
    writeFileSync(join(superproject, "README.md"), "app\n");
    git(superproject, "add", ".");
    git(superproject, "commit", "-qm", "init");
    git(superproject, "submodule", "add", "-q", library, "vendor/library");
    git(superproject, "commit", "-qm", "submodule");
    const submodule = join(superproject, "vendor", "library");
    expect(await resolveInboxProjectRoot(submodule)).toMatchObject({ root: submodule, worktree: null });
    expect(await resolveInboxProjectRoot(superproject)).toMatchObject({ root: superproject, worktree: null });
    // A linked worktree of the submodule's own repository: its main worktree
    // is the submodule's checkout (git records it as core.worktree).
    const subWorktree = join(root, "library-sub-wt");
    git(submodule, "worktree", "add", "-q", subWorktree, "-b", "sub-feature");
    expect(await resolveInboxProjectRoot(subWorktree)).toMatchObject({ root: submodule, worktree: subWorktree });
    // The superproject's own worktree carries its own submodule checkout: not folded into anything.
    const appWorktree = join(root, "app-wt");
    git(superproject, "worktree", "add", "-q", appWorktree, "-b", "app-feature");
    expect(await resolveInboxProjectRoot(appWorktree)).toMatchObject({ root: superproject, worktree: appWorktree });
  });

  test("a bare repository's worktrees fold into the repository, or the folder holding a `.bare` one", async () => {
    const root = tempRoot();
    const { main } = repoWithWorktree(root);
    const bare = join(root, "service.git");
    git(root, "clone", "-q", "--bare", main, bare);
    const bareWorktree = join(root, "service-main");
    git(bare, "worktree", "add", "-q", bareWorktree, "main");
    expect(await resolveInboxProjectRoot(bareWorktree)).toMatchObject({ root: bare, worktree: bareWorktree });

    const container = join(root, "tool");
    mkdirSync(container);
    git(container, "clone", "-q", "--bare", main, ".bare");
    writeFileSync(join(container, ".git"), "gitdir: ./.bare\n");
    const branch = join(container, "main");
    git(container, "worktree", "add", "-q", branch, "main");
    expect(await resolveInboxProjectRoot(branch)).toEqual({ root: container, name: "tool", folder: branch, worktree: branch, linked: true, settled: true });
  });

  test("a main repository that was moved: the worktree is its own project until `git worktree repair`", async () => {
    const root = tempRoot();
    const { main, worktree } = repoWithWorktree(root);
    const moved = join(root, "api-moved");
    renameSync(main, moved);
    // The worktree's link points at the old place: git cannot open it, so the folder (its toplevel) is the project.
    expect(await resolveInboxProjectRoot(worktree)).toEqual({ root: worktree, name: "api-wt", folder: worktree, worktree: null, settled: true });
    git(moved, "worktree", "repair", worktree);
    expect(await resolveInboxProjectRoot(worktree)).toMatchObject({ root: moved, worktree });
  });

  test("a main repository that was deleted: the worktree is its own project", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    rmSync(main, { recursive: true, force: true });
    expect(await resolveInboxProjectRoot(worktree)).toMatchObject({ root: worktree, worktree: null });
  });

  test("a separate git dir (`git init --separate-git-dir`): its worktrees keep their own toplevel", async () => {
    const root = tempRoot();
    const work = join(root, "sep-work");
    git(root, "init", "-q", "--separate-git-dir", join(root, "sep.git"), work);
    writeFileSync(join(work, "a.txt"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "a");
    expect(await resolveInboxProjectRoot(work)).toMatchObject({ root: work, worktree: null });
    const linked = join(root, "sep-wt");
    git(work, "worktree", "add", "-q", linked, "-b", "s");
    // Nothing in sep.git names sep-work as its work tree, so nothing is guessed.
    expect(await resolveInboxProjectRoot(linked)).toMatchObject({ root: linked, worktree: null });
  });

  test("a path that is not an existing absolute folder is refused", async () => {
    const root = tempRoot();
    writeFileSync(join(root, "file.txt"), "x");
    await expect(resolveInboxProjectRoot("relative/path")).rejects.toThrow("must be an absolute path");
    await expect(resolveInboxProjectRoot(join(root, "missing"))).rejects.toThrow("no such folder");
    await expect(resolveInboxProjectRoot(join(root, "file.txt"))).rejects.toThrow("no such folder");
  });
});

/**
 * The owner's layout (2026-11-02): `~/workspaces/projects/appnotes` is a plain folder of notes, and its
 * `worktrees` folder holds the repository's checkouts: the main checkout `worktrees/main` and linked
 * worktrees beside it. A session started in `appnotes` made a folder project named "appnotes" next to the
 * repository's, which reads "appnotes" too.
 */
function appnotesLayout(root: string) {
  const folder = join(root, "workspaces", "projects", "appnotes");
  mkdirSync(join(folder, "worktrees"), { recursive: true });
  for (const sub of ["scripts", "art", ".impeccable"]) mkdirSync(join(folder, sub));
  writeFileSync(join(folder, "DESIGN.md"), "# Design\n");
  const main = join(folder, "worktrees", "main");
  git(root, "init", "-q", main);
  writeFileSync(join(main, "README.md"), "appnotes\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "init");
  const branch = join(folder, "worktrees", "agent-pr-plan-box");
  git(main, "worktree", "add", "-q", branch, "-b", "agent-pr-plan-box");
  return { folder, main, branch };
}

describe("a plain folder that holds one repository's checkouts", () => {
  test("files into that repository's project, as its checkouts do; the folder is kept as the root an older Inbox used", async () => {
    const { folder, main, branch } = appnotesLayout(tempRoot());
    // Named for the repository ("appnotes"), not the checkout's folder ("main"), as the names read.
    expect(await resolveInboxProjectRoot(folder)).toEqual({ root: main, name: "appnotes", folder, worktree: folder, settled: true });
    expect(await resolveInboxProjectRoot(branch)).toMatchObject({ root: main, worktree: branch });
  });

  test("a plain subfolder files where its checkouts folder's holder does, as far as three folders up", async () => {
    const { folder, main } = appnotesLayout(tempRoot());
    // `appnotes/scripts` and `appnotes/worktrees`: each is its own folder, filed as the one holding the checkouts.
    for (const sub of [join(folder, "scripts"), join(folder, "worktrees")]) {
      expect(await resolveInboxProjectRoot(sub)).toEqual({ root: main, name: "appnotes", folder: sub, worktree: sub, settled: true });
    }
    const near = join(folder, "art", "2026", "q4");
    mkdirSync(near, { recursive: true });
    expect(await resolveInboxProjectRoot(near)).toMatchObject({ root: main, worktree: near });
    const far = join(folder, "art", "2026", "q4", "drafts");
    mkdirSync(far, { recursive: true });
    expect(await resolveInboxProjectRoot(far)).toMatchObject({ root: far, worktree: null });
  });

  test("a stray clone of another repository among many checkouts does not split the folder off; a close count does", async () => {
    const root = tempRoot();
    const { folder, main } = appnotesLayout(root);
    for (const branch of ["billing", "docs"]) git(main, "worktree", "add", "-q", join(folder, "worktrees", branch), "-b", branch);
    // Four of appnotes (main, agent-pr-plan-box, billing, docs) and one clone of another repository: appnotes speaks for the folder.
    git(root, "init", "-q", join(folder, "worktrees", "stray-clone"));
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: main, worktree: folder, settled: true });
    // A second stray: four of six is no clear majority (four in five are needed), so the folder is its own project.
    git(root, "init", "-q", join(folder, "worktrees", "another-clone"));
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
  });

  test("checkouts in `.worktrees` count the same way; checkouts right in a folder do not", async () => {
    const root = tempRoot();
    const dotted = join(root, "tool");
    mkdirSync(join(dotted, ".worktrees"), { recursive: true });
    const { main } = repoWithWorktree(join(dotted, ".worktrees"), "main");
    expect(await resolveInboxProjectRoot(dotted)).toMatchObject({ root: main, worktree: dotted, settled: true });
    // `code/api` and `code/api-wt` side by side: `code` is a folder of projects, not the repository.
    const code = join(root, "code");
    mkdirSync(code);
    repoWithWorktree(code);
    expect(await resolveInboxProjectRoot(code)).toMatchObject({ root: code, worktree: null });
  });

  test("checkouts of two repositories leave the folder its own project", async () => {
    const { folder, main } = appnotesLayout(tempRoot());
    const other = join(tempRoot(), "other");
    git(tempRoot(), "init", "-q", other);
    writeFileSync(join(other, "a.txt"), "a\n");
    git(other, "add", ".");
    git(other, "commit", "-qm", "a");
    git(other, "worktree", "add", "-q", join(folder, "worktrees", "other-fix"), "-b", "fix");
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null, settled: true });
    expect(await resolveInboxProjectRoot(join(folder, "worktrees", "main"))).toMatchObject({ root: main });
  });

  test("a lone main checkout in the worktrees folder makes it the repository's; checkouts of a repository elsewhere do not", async () => {
    const root = tempRoot();
    const wrapper = join(root, "wrapper");
    mkdirSync(join(wrapper, "worktrees"), { recursive: true });
    git(wrapper, "init", "-q", join(wrapper, "worktrees", "only"));
    // A main checkout (an empty repository still has a toplevel git confirms): the folder holds the repository.
    expect(await resolveInboxProjectRoot(wrapper)).toMatchObject({ root: join(wrapper, "worktrees", "only"), worktree: wrapper });
    // `elsewhere/worktrees/x` is a worktree of `api`, outside `elsewhere`: Codex's `~/.codex/worktrees/<id>` shape.
    const { main } = repoWithWorktree(root);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(join(elsewhere, "worktrees"), { recursive: true });
    git(main, "worktree", "add", "-q", join(elsewhere, "worktrees", "x"), "-b", "x");
    expect(await resolveInboxProjectRoot(elsewhere)).toMatchObject({ root: elsewhere, worktree: null });
  });

  test("a worktrees folder with more entries than the scan reads leaves the folder its own project", async () => {
    const { folder } = appnotesLayout(tempRoot());
    for (let i = 0; i < INBOX_PROJECT_CONTAINER_SCAN_MAX; i += 1) mkdirSync(join(folder, "worktrees", `n${i}`));
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
  });

  test("without git the folder is its own project; a git that does not answer for the checkout degrades to the main checkout read from disk", async () => {
    const { folder, main } = appnotesLayout(tempRoot());
    const none: InboxGitRunner = async () => ({ exitCode: 127, stdout: "" });
    expect(await resolveInboxProjectRoot(folder, { git: none })).toMatchObject({ root: folder, worktree: null, settled: true });
    // The folder's own git answers at once; the checkout's runs past the time limit. A fresh session still has a project.
    const real = createRealRunnerFor();
    const halfway: InboxGitRunner = async (args, cwd) => (cwd === main ? null : real(args, cwd));
    expect(await resolveInboxProjectRoot(folder, { git: halfway })).toMatchObject({ root: main, worktree: folder, settled: true });
  });

  test("~/work holding the repositories api and web beside worktrees/api-feat is a folder of repositories, not api's", async () => {
    const root = tempRoot();
    const work = join(root, "work");
    mkdirSync(join(work, "worktrees"), { recursive: true });
    const { main: api } = repoWithWorktree(work, "api");
    rmSync(join(work, "api-wt"), { recursive: true, force: true });
    git(api, "worktree", "prune");
    git(work, "init", "-q", join(work, "web"));
    git(api, "worktree", "add", "-q", join(work, "worktrees", "api-feat"), "-b", "api-feat");
    expect(await resolveInboxProjectRoot(work)).toMatchObject({ root: work, worktree: null, settled: true });
    // The same when the repository lies anywhere else in the folder (`proj/main` beside `proj/worktrees/x`).
    expect(await resolveInboxProjectRoot(join(work, "worktrees"))).toMatchObject({ root: join(work, "worktrees"), worktree: null });
  });

  test("~/work holding a repository right in it beside worktrees/api and worktrees/api-feat is a folder of repositories; without it, api's", async () => {
    const root = tempRoot();
    const work = join(root, "work");
    mkdirSync(join(work, "worktrees"), { recursive: true });
    const notes = join(work, "client-docs", "2024");
    mkdirSync(notes, { recursive: true });
    const api = join(work, "worktrees", "api");
    git(root, "init", "-q", api);
    writeFileSync(join(api, "a.txt"), "a\n");
    git(api, "add", ".");
    git(api, "commit", "-qm", "a");
    git(api, "worktree", "add", "-q", join(work, "worktrees", "api-feat"), "-b", "api-feat");
    git(root, "init", "-q", join(work, "web"));
    for (const folder of [work, notes]) expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null, settled: true });
    expect(await resolveInboxProjectRoot(join(work, "web"))).toMatchObject({ root: join(work, "web") });
    expect(await resolveInboxProjectRoot(join(work, "worktrees", "api-feat"))).toMatchObject({ root: api });
    // The repository right in the folder is what refuses it: moved out, `work` holds api's checkouts only.
    renameSync(join(work, "web"), join(root, "web"));
    expect(await resolveInboxProjectRoot(work)).toMatchObject({ root: api, worktree: work });
    expect(await resolveInboxProjectRoot(notes)).toMatchObject({ root: api, worktree: notes });
  });

  test("a checkout right in the folder splits it off only when it is of another repository, or its `.git` does not read", async () => {
    const { folder, main } = appnotesLayout(tempRoot());
    git(main, "worktree", "add", "-q", join(folder, "scratch-wt"), "-b", "scratch");
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: main, worktree: folder });
    mkdirSync(join(folder, "broken"));
    writeFileSync(join(folder, "broken", ".git"), "not a gitdir line\n");
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
    rmSync(join(folder, "broken"), { recursive: true });
    git(folder, "init", "-q", join(folder, "other"));
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
  });

  test("files beside the checkouts folder do not count toward the scan; folders past it leave the folder its own project", async () => {
    const { folder, main } = appnotesLayout(tempRoot());
    for (let i = 0; i < 300; i += 1) writeFileSync(join(folder, `note-${i}.md`), "x\n");
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: main, worktree: folder });
    for (let i = 0; i < INBOX_PROJECT_CONTAINER_SCAN_MAX; i += 1) mkdirSync(join(folder, `d${i}`));
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
  });

  test("this user's home (injected) holding a worktrees folder is never a checkouts folder, nor walked up to", async () => {
    const root = tempRoot();
    const home = join(root, "me");
    mkdirSync(join(home, "worktrees"), { recursive: true });
    const notes = join(home, "notes");
    mkdirSync(notes);
    const main = join(home, "worktrees", "main");
    git(root, "init", "-q", main);
    expect(isHomeOrRootFolder(home, home)).toBe(true);
    expect(isHomeOrRootFolder(home, null)).toBe(false);
    for (const shaped of ["/home/bob", "/Users/bob"]) expect(isHomeOrRootFolder(shaped, null)).toBe(true);
    for (const folder of [home, notes]) {
      expect(await checkoutsHolderOf(folder, home)).toBeNull();
      expect(await resolveInboxProjectRoot(folder, { home })).toMatchObject({ root: folder, worktree: null, settled: true });
    }
    await expect(createInboxProjectRoots({ home }).resolve(notes)).resolves.toMatchObject({ root: notes, worktree: null });
    // Any other folder of that shape is a checkouts folder: the home check is what refuses it.
    expect(await checkoutsHolderOf(notes, null)).toBe(home);
    expect(await resolveInboxProjectRoot(notes, { home: null })).toMatchObject({ root: main, worktree: notes });
  });

  test("a git that does not answer for linked checkouts whose main checkout lies outside leaves the folder its own; only a main checkout is read from disk", async () => {
    const root = tempRoot();
    const { main } = repoWithWorktree(root, "api");
    const folder = join(root, "holder");
    mkdirSync(join(folder, "worktrees"), { recursive: true });
    git(main, "worktree", "add", "-q", join(folder, "worktrees", "x"), "-b", "x");
    const real = createRealRunnerFor();
    const slow: InboxGitRunner = async (args, cwd) => (cwd.startsWith(join(folder, "worktrees")) || cwd === main ? null : real(args, cwd));
    expect(await resolveInboxProjectRoot(folder, { git: slow })).toMatchObject({ root: folder, worktree: null, settled: true });
  });

  test("a checkout git does not confirm as the repository (a separate git dir), or a main checkout moved out, leaves the folder its own", async () => {
    const root = tempRoot();
    const folder = join(root, "tool");
    mkdirSync(join(folder, "worktrees"), { recursive: true });
    // `worktrees/sep` names its own git dir elsewhere, with no `commondir`: git calls it a toplevel, not a linked worktree.
    const sep = join(folder, "worktrees", "sep");
    git(root, "init", "-q", "--separate-git-dir", join(root, "sep.git"), sep);
    writeFileSync(join(sep, "a.txt"), "a\n");
    git(sep, "add", ".");
    git(sep, "commit", "-qm", "a");
    expect(await resolveInboxProjectRoot(folder)).toMatchObject({ root: folder, worktree: null });
    // A linked worktree whose main checkout was moved out of the folder (and repaired): that repository lies elsewhere.
    const other = join(root, "other");
    mkdirSync(join(other, "worktrees"), { recursive: true });
    const { main } = repoWithWorktree(join(other, "worktrees"), "main");
    const moved = join(root, "moved-main");
    renameSync(main, moved);
    git(moved, "worktree", "repair");
    expect(await resolveInboxProjectRoot(other)).toMatchObject({ root: other, worktree: null });
  });

  test("a symlinked worktrees folder is not followed", async () => {
    const root = tempRoot();
    const { folder } = appnotesLayout(root);
    const linked = join(root, "linked");
    mkdirSync(linked);
    symlinkSync(join(folder, "worktrees"), join(linked, "worktrees"));
    expect(await resolveInboxProjectRoot(linked)).toMatchObject({ root: linked, worktree: null });
  });

  test("a home folder or a filesystem root, by its shape, is never folded or walked up to", () => {
    for (const folder of ["/Users/x", "/home/x", "C:\\Users\\x", "/root", "/", "C:\\", "\\\\server\\share"]) expect(isHomeOrRootShape(folder)).toBe(true);
    for (const folder of ["/Users/x/work", "/home/x/appnotes", "C:\\Users\\x\\src", "/srv/appnotes", "\\\\server\\share\\appnotes"]) expect(isHomeOrRootShape(folder)).toBe(false);
  });
});

describe("the real git runner", () => {
  /** Run `body` with PATH holding only `bin`, restored after. */
  async function withPath<T>(bin: string, body: () => Promise<T>): Promise<T> {
    const previous = process.env.PATH;
    process.env.PATH = bin;
    try {
      return await body();
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  }

  test("a git that runs past the time limit is killed and gives no answer; the resolution is not settled", async () => {
    const root = tempRoot();
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 5\n");
    chmodSync(join(bin, "git"), 0o755);
    const folder = join(root, "work");
    mkdirSync(folder);
    const started = Date.now();
    const resolved = await withPath(bin, () => resolveInboxProjectRoot(folder, { git: inboxGitRunner(200) }));
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(resolved).toMatchObject({ root: folder, worktree: null, settled: false });
  });

  test("no git on this machine is an answer: the folder is the project, settled", async () => {
    const root = tempRoot();
    const empty = join(root, "empty-bin");
    mkdirSync(empty);
    // A worktree, so a git that still ran would fold it and the test would see it.
    const { worktree } = repoWithWorktree(root);
    const resolved = await withPath(empty, () => resolveInboxProjectRoot(worktree, { git: inboxGitRunner(2_000) }));
    expect(resolved).toMatchObject({ root: worktree, worktree: null, settled: true });
  });

  test("GIT_DIR and its kin in the Inbox's environment are cleared: the folder's own repository answers", async () => {
    const root = tempRoot();
    const { main, worktree } = repoWithWorktree(root);
    const { main: other } = repoWithWorktree(root, "other");
    const keys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    process.env.GIT_INDEX_FILE = join(other, ".git", "index");
    process.env.GIT_COMMON_DIR = join(other, ".git");
    try {
      expect(await resolveInboxProjectRoot(worktree)).toMatchObject({ root: main, worktree, settled: true });
      expect(inboxProjectRootGitEnv()).not.toHaveProperty("GIT_DIR");
      // Config injected for one run goes too; the config file pointers stay.
      expect(
        inboxProjectRootGitEnv({
          PATH: "/usr/bin",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_PARAMETERS: "'core.worktree'='/elsewhere'",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.worktree",
          GIT_CONFIG_VALUE_0: "/elsewhere",
        }),
      ).toEqual({ PATH: "/usr/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
});

describe("git answers that do not fit", () => {
  test("a git too old for --git-common-dir echoes the flag back: the toplevel is the project", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    const oldGit: InboxGitRunner = async (args) =>
      args.includes("--git-common-dir") ? { exitCode: 0, stdout: `${worktree}\n${join(main, ".git", "worktrees", "api-wt")}\n--git-common-dir\n` } : null;
    expect(await resolveInboxProjectRoot(worktree, { git: oldGit })).toMatchObject({ root: worktree, worktree: null });
  });

  test("git gives no answer: the folder is the guess, marked unsettled", async () => {
    const { worktree } = repoWithWorktree(tempRoot());
    const none: InboxGitRunner = async () => null;
    expect(await resolveInboxProjectRoot(join(worktree, "src"), { git: none })).toMatchObject({ root: join(worktree, "src"), worktree: null, settled: false });
  });

  test("the worktree answered but its main repository's git did not: the worktree's toplevel, unsettled", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    const real = createRealRunnerFor();
    const halfway: InboxGitRunner = async (args, cwd) => (cwd === main ? null : real(args, cwd));
    expect(await resolveInboxProjectRoot(worktree, { git: halfway })).toMatchObject({ root: worktree, worktree: null, settled: false });
  });

  test("nearestProjectHolding picks the deepest project root that holds the folder", () => {
    const projects = [{ root: "/r" }, { root: "/r/api" }, { root: "/r/api-wt" }, { root: "/other" }];
    expect(nearestProjectHolding(projects, "/r/api/src")).toEqual({ root: "/r/api" });
    expect(nearestProjectHolding(projects, "/r/api-wt")).toEqual({ root: "/r/api-wt" });
    expect(nearestProjectHolding(projects, "/r/apiary")).toEqual({ root: "/r" });
    expect(nearestProjectHolding(projects, "/elsewhere")).toBeNull();
  });
});

describe("createInboxProjectRoots", () => {
  /** A runner that counts calls and can be switched off. */
  function countingGit() {
    const real = createRealRunnerFor();
    const state = { calls: 0, down: false };
    const runner: InboxGitRunner = async (args, cwd) => {
      state.calls += 1;
      return state.down ? null : real(args, cwd);
    };
    return { runner, state };
  }

  test("each folder asks git once; a fresh answer is used as it is", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    const { runner, state } = countingGit();
    const roots = createInboxProjectRoots({ git: runner });
    const [a, b] = await Promise.all([roots.resolve(worktree), roots.resolve(worktree)]);
    expect(a.root).toBe(main);
    expect(b).toEqual(a);
    const asked = state.calls;
    expect(asked).toBeGreaterThan(0);
    expect((await roots.resolve(`${worktree}/`)).root).toBe(main);
    expect(state.calls).toBe(asked);
  });

  test("a stale answer is used while a refresh runs; the refresh lands for the next call", async () => {
    const root = tempRoot();
    const { main, worktree } = repoWithWorktree(root);
    let now = 1_000;
    const { runner } = countingGit();
    const roots = createInboxProjectRoots({ git: runner, ttlMs: 100, now: () => now });
    expect((await roots.resolve(worktree)).root).toBe(main);
    rmSync(main, { recursive: true, force: true });
    now += 200;
    // Stale: answered from memory at once.
    expect((await roots.resolve(worktree)).root).toBe(main);
    // The background refresh saw the deleted main repository.
    await Bun.sleep(200);
    expect((await roots.resolve(worktree)).root).toBe(worktree);
  });

  test("an answer git could not give is used once and never cached", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot());
    const { runner, state } = countingGit();
    const roots = createInboxProjectRoots({ git: runner });
    state.down = true;
    expect((await roots.resolve(worktree)).root).toBe(worktree);
    state.down = false;
    expect((await roots.resolve(worktree)).root).toBe(main);
  });

  test("the oldest folder leaves once the cache is full", async () => {
    const root = tempRoot();
    const { runner, state } = countingGit();
    const roots = createInboxProjectRoots({ git: runner, max: 2 });
    const folders = ["a", "b", "c"].map((name) => {
      mkdirSync(join(root, name));
      return join(root, name);
    });
    for (const folder of folders) await roots.resolve(folder);
    const asked = state.calls;
    await roots.resolve(folders[2]!);
    expect(state.calls).toBe(asked);
    await roots.resolve(folders[0]!);
    expect(state.calls).toBeGreaterThan(asked);
  });

  test("validation errors come before the cache", async () => {
    const roots = createInboxProjectRoots({ git: async () => null });
    await expect(roots.resolve("not/absolute")).rejects.toThrow("must be an absolute path");
  });

  // #2788: every bridge poll names its session's folder; one started on another machine names a path this one lacks
  // (`/home/...` on macOS is an automount), and each lookup held the Inbox.
  test("a live session's path is looked up once a minute, a path naming nothing here too; a send's path every time", async () => {
    const root = tempRoot();
    const here = join(root, "here");
    const later = join(root, "later");
    mkdirSync(here);
    let now = 1_000;
    const looked: string[] = [];
    const roots = createInboxProjectRoots({
      git: async () => ({ exitCode: 127, stdout: "" }),
      now: () => now,
      folderOf: (path, home) => {
        looked.push(path);
        return inboxProjectFolderOf(path, home);
      },
    });
    for (let i = 0; i < 20; i++) {
      expect((await roots.resolveNamed(here)).root).toBe(here);
      await expect(roots.resolveNamed(later)).rejects.toThrow("no such folder");
      now += 2_000;
    }
    expect(looked).toEqual([here, later]);

    // The folder appears: a send sees it at once; a poll once its path's minute is up.
    mkdirSync(later);
    expect((await roots.resolve(later)).root).toBe(later);
    await expect(roots.resolveNamed(later)).rejects.toThrow("no such folder");
    now = 1_000 + INBOX_PROJECT_NAMED_PATH_TTL_MS;
    expect((await roots.resolveNamed(later)).root).toBe(later);
  });
});

describe(".plannotator-project marker", () => {
  test("nested marked subfolder becomes project root with optional display name; unmarked sibling uses git root", async () => {
    const root = tempRoot();
    const { main: vault } = repoWithWorktree(root, "obsidian-vault");
    const finance = join(vault, "knowledge-base", "finance");
    const deep = join(finance, "2026", "q4");
    const emptyMarked = join(vault, "knowledge-base", "journal");
    const unmarked = join(vault, "knowledge-base", "health");
    mkdirSync(deep, { recursive: true });
    mkdirSync(emptyMarked, { recursive: true });
    mkdirSync(unmarked, { recursive: true });
    writeFileSync(join(finance, INBOX_PROJECT_MARKER_FILE), "Personal Finance\n");
    writeFileSync(join(emptyMarked, INBOX_PROJECT_MARKER_FILE), "   \n");

    expect(hasInboxProjectMarker(finance)).toBe(true);
    expect(hasInboxProjectMarker(unmarked)).toBe(false);

    expect(await resolveInboxProjectRoot(finance)).toEqual({
      root: finance,
      name: "finance",
      displayName: "Personal Finance",
      folder: finance,
      worktree: null,
      settled: true,
    });
    expect(await resolveInboxProjectRoot(deep)).toEqual({
      root: finance,
      name: "finance",
      displayName: "Personal Finance",
      folder: deep,
      worktree: null,
      settled: true,
    });
    // Empty marker uses folder name with no displayName override.
    expect(await resolveInboxProjectRoot(emptyMarked)).toEqual({
      root: emptyMarked,
      name: "journal",
      folder: emptyMarked,
      worktree: null,
      settled: true,
    });
    // Unmarked sibling keeps existing git root behavior.
    expect(await resolveInboxProjectRoot(unmarked)).toEqual({
      root: vault,
      name: "obsidian-vault",
      folder: unmarked,
      worktree: null,
      settled: true,
    });
  });

  test("nested markers pick the closest (first reached walking up) marker", async () => {
    const root = tempRoot();
    const { main: repo } = repoWithWorktree(root, "mono");
    const outer = join(repo, "areas");
    const middle = join(outer, "notes");
    const inner = join(outer, "finance");
    const leaf = join(inner, "taxes");
    mkdirSync(middle, { recursive: true });
    mkdirSync(leaf, { recursive: true });
    writeFileSync(join(outer, INBOX_PROJECT_MARKER_FILE), "Areas\n");
    writeFileSync(join(inner, INBOX_PROJECT_MARKER_FILE), "finance\n");

    expect(await resolveInboxProjectRoot(leaf)).toMatchObject({ root: inner, displayName: "finance", folder: leaf });
    expect(await resolveInboxProjectRoot(middle)).toMatchObject({ root: outer, displayName: "Areas", folder: middle });
  });

  test("marker at git root sets display name and still folds linked worktrees into main", async () => {
    const { main, worktree } = repoWithWorktree(tempRoot(), "vault");
    writeFileSync(join(main, INBOX_PROJECT_MARKER_FILE), "My Vault\n");
    writeFileSync(join(worktree, INBOX_PROJECT_MARKER_FILE), "My Vault\n");

    expect(await resolveInboxProjectRoot(join(main, "src"))).toEqual({
      root: main,
      name: "vault",
      displayName: "My Vault",
      folder: join(main, "src"),
      worktree: null,
      settled: true,
    });
    expect(await resolveInboxProjectRoot(join(worktree, "src"))).toEqual({
      root: main,
      name: "vault",
      displayName: "My Vault",
      folder: join(worktree, "src"),
      worktree,
      linked: true,
      settled: true,
    });
  });

  test("marker above a git root is never crossed by a nested repository", async () => {
    const root = tempRoot();
    const parent = join(root, "workspace");
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, INBOX_PROJECT_MARKER_FILE), "Workspace\n");
    const { main: childRepo } = repoWithWorktree(parent, "child-repo");

    expect(await resolveInboxProjectRoot(join(childRepo, "src"))).toEqual({
      root: childRepo,
      name: "child-repo",
      folder: join(childRepo, "src"),
      worktree: null,
      settled: true,
    });
  });

  test("symlinks into a marked subfolder, and symlinks inside it, land on the marked folder rather than the repo root", async () => {
    const root = tempRoot();
    const { main: vault } = repoWithWorktree(root, "obsidian-vault");
    const finance = join(vault, "knowledge-base", "finance");
    const financeSub = join(finance, "2026");
    const otherMarked = join(vault, "knowledge-base", "taxes");
    const shared = join(vault, "shared", "docs");
    const outsidePlain = join(root, "outside-plain");
    mkdirSync(financeSub, { recursive: true });
    mkdirSync(otherMarked, { recursive: true });
    mkdirSync(shared, { recursive: true });
    mkdirSync(outsidePlain, { recursive: true });
    writeFileSync(join(finance, INBOX_PROJECT_MARKER_FILE), "finance\n");
    writeFileSync(join(otherMarked, INBOX_PROJECT_MARKER_FILE), "taxes\n");

    // 1. Symlink from outside the repo pointing directly to the marked subfolder and to a child inside it.
    const extLink = join(root, "finance-link");
    const extDeepLink = join(root, "finance-2026-link");
    symlinkSync(finance, extLink);
    symlinkSync(financeSub, extDeepLink);
    expect(await resolveInboxProjectRoot(extLink)).toMatchObject({ root: finance, displayName: "finance", folder: finance });
    expect(await resolveInboxProjectRoot(extDeepLink)).toMatchObject({ root: finance, displayName: "finance", folder: financeSub });

    // 2. Symlink INSIDE the marked subfolder pointing to an unmarked folder in the same repo (direct and nested).
    const siblingLink = join(finance, "shared-link");
    symlinkSync(join(vault, "shared"), siblingLink);
    expect(await resolveInboxProjectRoot(siblingLink)).toMatchObject({ root: finance, displayName: "finance", folder: join(vault, "shared") });
    expect(await resolveInboxProjectRoot(join(siblingLink, "docs"))).toMatchObject({ root: finance, displayName: "finance", folder: shared });

    // 3. Symlink INSIDE the marked subfolder pointing to a plain folder outside the repo.
    const outsideLink = join(finance, "outside-link");
    symlinkSync(outsidePlain, outsideLink);
    expect(await resolveInboxProjectRoot(outsideLink)).toMatchObject({ root: finance, displayName: "finance", folder: outsidePlain });

    // 4. Symlink INSIDE the marked subfolder pointing to ANOTHER marked subfolder resolves to the target's marker.
    const otherLink = join(finance, "taxes-link");
    symlinkSync(otherMarked, otherLink);
    expect(await resolveInboxProjectRoot(otherLink)).toMatchObject({ root: otherMarked, displayName: "taxes", folder: otherMarked });

    // 5. Cache isolation: resolving unmarked `shared` directly vs via `finance/shared-link` must not poison each other.
    const roots = createInboxProjectRoots();
    expect((await roots.resolve(shared)).root).toBe(vault);
    expect((await roots.resolve(join(siblingLink, "docs"))).root).toBe(finance);
    expect((await roots.resolve(shared)).root).toBe(vault);
  });

  test("a directory or symlink named .plannotator-project is ignored", async () => {
    const root = tempRoot();
    const { main: repo } = repoWithWorktree(root, "repo");
    const subDir = join(repo, "sub-dir");
    mkdirSync(join(subDir, INBOX_PROJECT_MARKER_FILE), { recursive: true });
    expect(hasInboxProjectMarker(subDir)).toBe(false);
    expect(await resolveInboxProjectRoot(subDir)).toMatchObject({ root: repo, name: "repo" });

    // A symlinked marker must never be followed (prevents reading arbitrary local files).
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "top-secret-token\n");
    const subLink = join(repo, "sub-link");
    mkdirSync(subLink, { recursive: true });
    symlinkSync(secret, join(subLink, INBOX_PROJECT_MARKER_FILE));
    expect(hasInboxProjectMarker(subLink)).toBe(false);
    const resolved = await resolveInboxProjectRoot(subLink);
    expect(resolved).toMatchObject({ root: repo, name: "repo" });
    expect(resolved.displayName).toBeUndefined();
  });

  test("marker content parsing handles BOM, CRLF/CR/Unicode newlines, and degrades gracefully on invalid or oversized content", async () => {
    const root = tempRoot();
    const { main: repo } = repoWithWorktree(root, "repo");

    const bom = join(repo, "bom");
    mkdirSync(bom);
    writeFileSync(join(bom, INBOX_PROJECT_MARKER_FILE), "\uFEFF\r\n  Alpha Finance  \rsecond line\u2028third line\n");
    expect(await resolveInboxProjectRoot(bom)).toEqual({
      root: bom,
      name: "bom",
      displayName: "Alpha Finance",
      folder: bom,
      worktree: null,
      settled: true,
    });

    // Control characters, bidi controls, > 64 chars, and > 4096 bytes still mark the folder but omit displayName.
    for (const [dirName, content] of [
      ["ctrl", "bad\u0007name\n"],
      ["bidi", "bad\u202Ename\n"],
      ["long", `${"a".repeat(65)}\n`],
      ["huge", `${"x".repeat(5000)}\n`],
    ] as const) {
      const folder = join(repo, dirName);
      mkdirSync(folder);
      writeFileSync(join(folder, INBOX_PROJECT_MARKER_FILE), content);
      const resolved = await resolveInboxProjectRoot(folder);
      expect(resolved).toEqual({
        root: folder,
        name: dirName,
        folder,
        worktree: null,
        settled: true,
      });
    }
  });

  test("walk boundaries: home marker is ignored, dotfiles home supports subfolder markers, .git/hooks never matches repo marker, no-git stops at .git", async () => {
    const root = tempRoot();
    const home = join(root, "me");
    mkdirSync(home, { recursive: true });
    git(root, "init", "-q", home);
    git(home, "commit", "-q", "--allow-empty", "-m", "dotfiles");
    // A stray marker directly in home must never swallow plain folders under home.
    writeFileSync(join(home, INBOX_PROJECT_MARKER_FILE), "Home\n");
    const plainUnderHome = join(home, "notes", "2026");
    mkdirSync(plainUnderHome, { recursive: true });
    expect(await resolveInboxProjectRoot(plainUnderHome, { home })).toEqual({
      root: plainUnderHome,
      name: "2026",
      folder: plainUnderHome,
      worktree: null,
      settled: true,
    });
    // A marked subfolder under a dotfiles home resolves to itself.
    const markedUnderHome = join(home, "areas", "finance");
    const markedChild = join(markedUnderHome, "2026");
    mkdirSync(markedChild, { recursive: true });
    writeFileSync(join(markedUnderHome, INBOX_PROJECT_MARKER_FILE), "Finance\n");
    expect(await resolveInboxProjectRoot(markedChild, { home })).toEqual({
      root: markedUnderHome,
      name: "finance",
      displayName: "Finance",
      folder: markedChild,
      worktree: null,
      settled: true,
    });

    // A path inside `.git/hooks` of a marked repo stays its own folder rather than climbing out of `.git`.
    const { main: repo } = repoWithWorktree(root, "marked-repo");
    writeFileSync(join(repo, INBOX_PROJECT_MARKER_FILE), "Marked Repo\n");
    const hooks = join(repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    expect(await resolveInboxProjectRoot(hooks, { home })).toEqual({
      root: hooks,
      name: "hooks",
      folder: hooks,
      worktree: null,
      settled: true,
    });

    // Without git installed, walking up outside a work tree stops at `.git` and never crosses a parent marker.
    const parent = join(root, "outer");
    mkdirSync(parent);
    writeFileSync(join(parent, INBOX_PROJECT_MARKER_FILE), "Outer\n");
    const innerRepo = join(parent, "inner");
    mkdirSync(join(innerRepo, "src"), { recursive: true });
    git(parent, "init", "-q", innerRepo);
    const noGit: InboxGitRunner = async () => ({ exitCode: 127, stdout: "" });
    expect(await resolveInboxProjectRoot(join(innerRepo, "src"), { git: noGit, home })).toEqual({
      root: join(innerRepo, "src"),
      name: "src",
      folder: join(innerRepo, "src"),
      worktree: null,
      settled: true,
    });
  });

  test("marker in a linked worktree subfolder folds into main with worktree=toplevel, and untracked markers on main are honored from worktrees", async () => {
    const root = tempRoot();
    const { main: repo } = repoWithWorktree(root, "vault");
    const mainFinance = join(repo, "knowledge-base", "finance");
    mkdirSync(mainFinance, { recursive: true });
    writeFileSync(join(mainFinance, INBOX_PROJECT_MARKER_FILE), "finance\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "mark finance");
    const wt = join(root, "vault-wt2");
    git(repo, "worktree", "add", "-q", wt, "-b", "wt-finance");
    const wtFinance = join(wt, "knowledge-base", "finance");

    expect(await resolveInboxProjectRoot(wtFinance)).toEqual({
      root: mainFinance,
      name: "finance",
      displayName: "finance",
      folder: wtFinance,
      worktree: wt,
      linked: true,
      settled: true,
    });

    // Untracked marker only on `main` (both subfolder and root) is still honored from a linked worktree.
    const mainTaxes = join(repo, "knowledge-base", "taxes");
    const wtTaxesNew = join(wt, "knowledge-base", "taxes", "drafts");
    mkdirSync(mainTaxes, { recursive: true });
    mkdirSync(wtTaxesNew, { recursive: true });
    writeFileSync(join(mainTaxes, INBOX_PROJECT_MARKER_FILE), "Taxes\n");
    expect(await resolveInboxProjectRoot(wtTaxesNew)).toEqual({
      root: mainTaxes,
      name: "taxes",
      displayName: "Taxes",
      folder: wtTaxesNew,
      worktree: wt,
      linked: true,
      settled: true,
    });

    writeFileSync(join(repo, INBOX_PROJECT_MARKER_FILE), "Vault Root\n");
    expect(await resolveInboxProjectRoot(join(wt, "src"))).toEqual({
      root: repo,
      name: "vault",
      displayName: "Vault Root",
      folder: join(wt, "src"),
      worktree: wt,
      linked: true,
      settled: true,
    });
  });

  test("marker in a plain non-git folder resolves to the marked folder, forwards displayName in checkouts container, and protects sibling detection and guessableProjects", async () => {
    const root = tempRoot();
    const plain = join(root, "plain-finance");
    const nested = join(plain, "2026");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(plain, INBOX_PROJECT_MARKER_FILE), "Plain Finance\n");
    expect(await resolveInboxProjectRoot(nested, { home: root })).toEqual({
      root: plain,
      name: "plain-finance",
      displayName: "Plain Finance",
      folder: nested,
      worktree: null,
      settled: true,
    });
    expect(await resolveCheckoutsFolder(plain, { home: root })).toEqual({ root: null, settled: true });

    // `repositoryHeldBy` / `heldRepositoryOf` forward `displayName` from the held main checkout's marker.
    const { folder: container, main: heldMain } = appnotesLayout(root);
    writeFileSync(join(heldMain, INBOX_PROJECT_MARKER_FILE), "AppNotes Custom\n");
    expect(await resolveInboxProjectRoot(container, { home: root })).toEqual({
      root: heldMain,
      name: "appnotes",
      displayName: "AppNotes Custom",
      folder: container,
      worktree: container,
      settled: true,
    });

    // `folderHoldsOtherWork` recognizes sibling `.plannotator-project` non-git folders.
    const areas = join(root, "areas");
    const areaA = join(areas, "a");
    const areaB = join(areas, "b");
    mkdirSync(areaA, { recursive: true });
    mkdirSync(areaB, { recursive: true });
    writeFileSync(join(areaA, INBOX_PROJECT_MARKER_FILE), "A\n");
    expect(folderHoldsOtherWork(areas, areaA)).toBe(false);
    writeFileSync(join(areaB, INBOX_PROJECT_MARKER_FILE), "B\n");
    expect(folderHoldsOtherWork(areas, areaA)).toBe(true);

    // `guessableProjects` + `nearestProjectHolding` prefer a marked subfolder over its parent git repo on git timeout.
    const { main: vault } = repoWithWorktree(root, "vault-guess");
    const markedSub = join(vault, "knowledge-base", "finance");
    const markedDeep = join(markedSub, "2026");
    mkdirSync(markedDeep, { recursive: true });
    writeFileSync(join(markedSub, INBOX_PROJECT_MARKER_FILE), "finance\n");
    const candidates = guessableProjects([{ root: vault }, { root: markedSub }], root);
    expect(nearestProjectHolding(candidates, markedDeep)).toEqual({ root: markedSub });
  });
});
