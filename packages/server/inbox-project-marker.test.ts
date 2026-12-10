/**
 * Subfolder projects marked with `.plannotator-project` end to end through a
 * real Inbox server: messages sent from a marked subfolder (or through a
 * symlink into or inside it) land in the marked subfolder's project with its
 * display name, unmarked siblings still land in the git root, and Tidy does
 * not suggest combining a marked subfolder back into its parent repository.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { startInboxServer, type InboxServer } from "./inbox";
import { INBOX_PROJECT_MARKER_FILE } from "./inbox-project-root";

const scratch: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];
const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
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

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-c", "init.defaultBranch=main", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

async function send(client: Client, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = (await client.callTool({ name: "send_message", arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
    structuredContent: Record<string, any>;
  };
  if (result.isError) throw new Error(result.content[0]!.text);
  return result.structuredContent;
}

test("marked subfolders create distinct Inbox projects with display names while unmarked siblings file under the git root", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-marker-")));
  scratch.push(root);
  const vault = join(root, "obsidian-vault");
  const finance = join(vault, "knowledge-base", "finance");
  const financeNested = join(finance, "2026");
  const customNamed = join(vault, "knowledge-base", "fin-ops");
  const emptyMarked = join(vault, "knowledge-base", "journal");
  const unmarked = join(vault, "knowledge-base", "health");
  mkdirSync(financeNested, { recursive: true });
  mkdirSync(customNamed, { recursive: true });
  mkdirSync(emptyMarked, { recursive: true });
  mkdirSync(unmarked, { recursive: true });

  git(root, "init", "-q", vault);
  git(vault, "remote", "add", "origin", "https://github.com/example/obsidian-vault.git");
  writeFileSync(join(vault, "README.md"), "# Vault\n");
  writeFileSync(join(finance, INBOX_PROJECT_MARKER_FILE), "finance\n");
  writeFileSync(join(customNamed, INBOX_PROJECT_MARKER_FILE), "Personal Finance\n");
  writeFileSync(join(emptyMarked, INBOX_PROJECT_MARKER_FILE), "");
  git(vault, "add", ".");
  git(vault, "commit", "-qm", "init");

  const externalSymlink = join(root, "finance-link");
  symlinkSync(finance, externalSymlink);
  const internalSymlink = join(finance, "health-link");
  symlinkSync(unmarked, internalSymlink);

  const server = await startInboxServer({ dataDir: join(root, "data"), phones: false });
  servers.push(server);
  const client = new Client({ name: "inbox-project-marker-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);

  const fromFinance = await send(client, { project_path: financeNested, body: "Budget update.", agent_session: "ses_fin" });
  const fromExternalLink = await send(client, { project_path: externalSymlink, body: "Via external link.", agent_session: "ses_fin" });
  const fromInternalLink = await send(client, { project_path: internalSymlink, body: "Via internal link.", agent_session: "ses_fin" });
  const fromCustom = await send(client, { project_path: customNamed, body: "Ops check.", agent_session: "ses_ops" });
  const fromEmpty = await send(client, { project_path: emptyMarked, body: "Daily log.", agent_session: "ses_log" });
  const fromUnmarked = await send(client, { project_path: unmarked, body: "Health note.", agent_session: "ses_root" });

  expect(fromFinance.project.root).toBe(finance);
  expect(fromFinance.project.name).toBe("finance");
  expect(fromExternalLink.project.id).toBe(fromFinance.project.id);
  expect(fromInternalLink.project.id).toBe(fromFinance.project.id);

  expect(fromCustom.project.root).toBe(customNamed);
  expect(fromCustom.project.name).toBe("Personal Finance");

  expect(fromEmpty.project.root).toBe(emptyMarked);
  expect(fromEmpty.project.name).toBe("journal");

  expect(fromUnmarked.project.root).toBe(vault);
  expect(fromUnmarked.project.name).toBe("obsidian-vault");

  const projectsRes = await fetch(`http://127.0.0.1:${server.port}/api/inbox/projects`);
  expect(projectsRes.status).toBe(200);
  const projectsJson = (await projectsRes.json()) as { projects: { id: string; name: string; root: string }[] };
  expect(projectsJson.projects.map((p) => ({ name: p.name, root: p.root })).sort((a, b) => a.name.localeCompare(b.name))).toEqual(
    [
      { name: "finance", root: finance },
      { name: "journal", root: emptyMarked },
      { name: "obsidian-vault", root: vault },
      { name: "Personal Finance", root: customNamed },
    ].sort((a, b) => a.name.localeCompare(b.name)),
  );

  // Replying from an unseen marked subfolder carries its marker display name in `from_project`.
  const unseenMarked = join(vault, "knowledge-base", "tax-prep");
  mkdirSync(unseenMarked, { recursive: true });
  writeFileSync(join(unseenMarked, INBOX_PROJECT_MARKER_FILE), "Tax Prep\n");
  const replyFromUnseen = await send(client, {
    project_path: unseenMarked,
    reply_to: fromUnmarked.message_id,
    body: "Cross-project note.",
    agent_session: "ses_tax",
  });
  expect(server.store.message(replyFromUnseen.message_id)?.from_project).toEqual({
    name: "Tax Prep",
    root: unseenMarked,
  });

  // Tidy must not suggest combining marked subfolders back into the parent git repo, even after all repo reads finish.
  let tidyJson: { combine_loading?: boolean; combine?: { from: { root: string }; into: { root: string } }[] } = { combine_loading: true };
  const deadline = Date.now() + 5_000;
  while (tidyJson.combine_loading && Date.now() < deadline) {
    const tidyRes = await fetch(`http://127.0.0.1:${server.port}/api/inbox/tidy?surface=list`);
    expect(tidyRes.status).toBe(200);
    tidyJson = (await tidyRes.json()) as typeof tidyJson;
    if (tidyJson.combine_loading) await Bun.sleep(25);
  }
  expect(tidyJson.combine_loading).toBeFalsy();
  expect(tidyJson.combine ?? []).toEqual([]);

  // Persisted marker display_name survives store reload and can be reset to the folder name via renameProject(id, null).
  const reloaded = InboxStore.open(join(root, "data"));
  const reloadedCustom = reloaded.projectByRoot(customNamed)!;
  expect(reloadedCustom.name).toBe("Personal Finance");
  expect(reloadedCustom.display_name).toBe("Personal Finance");
  const reset = reloaded.renameProject(reloadedCustom.id, null);
  expect(reset.name).toBe("fin-ops");
  expect(reset.display_name).toBeUndefined();
});
