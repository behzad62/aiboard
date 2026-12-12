import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolResult } from "../src/agent-contracts.js";
import { captureGitBaseline } from "./support/git-fixture.js";
import { createGitTools } from "./support/git-fixture.js";
import { runGit } from "./support/git-fixture.js";
import { ToolBroker } from "../src/tool-broker.js";
import { WorkspaceManager } from "./support/git-fixture.js";

test("task-safe Git tools inspect and commit only the worker branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-git-tools-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "app.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_git",
    });
    const workspaces = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_git",
      baselineRevision: baseline.revision,
    });
    const workspace = await workspaces.createTaskWorkspace("task_git");
    writeFileSync(join(workspace.path, "app.txt"), "changed\n");
    const broker = brokerWithGit(workspace.path);

    const status = await invoke(broker, "status", "git.status", {});
    assert.deepEqual((json(status) as { entries: unknown[] }).entries, [
      { index: " ", worktree: "M", path: "app.txt" },
    ]);
    const diff = await invoke(broker, "diff", "git.diff", {});
    assert.match(text(diff), /-baseline[\s\S]*\+changed/);

    const commit = await invoke(broker, "commit", "git.commit", {
      message: "Implement task change",
    });
    assert.equal(commit.isError, false);
    assert.match((json(commit) as { revision: string }).revision, /^[a-f0-9]{40,64}$/);
    assert.equal(readFileSync(join(project, "app.txt"), "utf8"), "baseline\n");
    const log = await invoke(broker, "log", "git.log", { limit: 2 });
    assert.equal((json(log) as { commits: Array<{ subject: string }> }).commits[0].subject, "Implement task change");
    const show = await invoke(broker, "show", "git.show", { revision: "HEAD" });
    assert.match(text(show), /changed/);
    const showStat = await invoke(broker, "show_stat", "git.show", { revision: "HEAD", statOnly: true });
    assert.equal(showStat.isError, false);
    assert.match(text(showStat), /app\.txt/);
    assert.doesNotMatch(text(showStat), /\+changed/);
    const showScoped = await invoke(broker, "show_paths", "git.show", { revision: "HEAD", paths: ["app.txt"] });
    assert.equal(showScoped.isError, false);
    assert.match(text(showScoped), /\+changed/);
    const showMissingPath = await invoke(broker, "show_other_path", "git.show", { revision: "HEAD", paths: ["other.txt"] });
    assert.equal(showMissingPath.isError, false);
    assert.doesNotMatch(text(showMissingPath), /\+changed/);
    assert.equal((await invoke(broker, "show_conflict", "git.show", { revision: "HEAD", path: "app.txt", statOnly: true })).isError, true);
    // One file at a revision, as an Architect reads a submission its fs tools do not show.
    const committed = (json(commit) as { revision: string }).revision;
    assert.equal(text(await invoke(broker, "show_file", "git.show", { revision: committed, path: "app.txt" })), "changed\n");
    assert.equal(text(await invoke(broker, "show_base", "git.show", { revision: baseline.revision, path: "app.txt" })), "baseline\n");
    for (const path of ["../app.txt", "/app.txt", "-p", "a//b"]) {
      assert.equal((await invoke(broker, `show_bad_${path}`, "git.show", { revision: committed, path })).isError, true, path);
    }
    // A reviewer matches evidence tree ids to the submission (tunnel run: ^{tree} was refused).
    const treeId = (await runGit({ cwd: workspace.path, args: ["rev-parse", `${committed}^{tree}`] })).stdout.trim();
    const tree = text(await invoke(broker, "show_tree", "git.show", { revision: `${committed}^{tree}` }));
    assert.ok(tree.startsWith(`tree ${treeId}\n`), tree);
    assert.match(tree, /app\.txt/);
    assert.equal((await invoke(broker, "show_tree_path", "git.show", { revision: `${committed}^{tree}`, path: "app.txt" })).isError, true);
    assert.equal((await invoke(broker, "show_bad_peel", "git.show", { revision: `${committed}^{blob}` })).isError, true);

    const remote = join(root, "remote.git");
    mkdirSync(remote);
    await runGit({ cwd: remote, args: ["init", "--bare"] });
    await runGit({ cwd: workspace.path, args: ["remote", "add", "origin", remote] });
    const remotes = await invoke(broker, "remotes", "git.remotes", {});
    assert.deepEqual((json(remotes) as { remotes: unknown[] }).remotes, [
      { name: "origin", fetchUrl: remote, pushUrl: remote },
    ]);
    const deniedPush = await invoke(broker, "push_denied", "git.push", {
      remote: "origin",
      source: "HEAD",
      destination: "refs/heads/task-result",
    });
    assert.equal(deniedPush.error?.code, "approval_required");
    const fullBroker = brokerWithGit(workspace.path, "full");
    const pushed = await invoke(fullBroker, "push", "git.push", {
      remote: "origin",
      source: "HEAD",
      destination: "refs/heads/task-result",
    });
    assert.equal(pushed.isError, false);
    const remoteRevision = await runGit({
      cwd: remote,
      args: ["rev-parse", "refs/heads/task-result"],
    });
    assert.equal(
      remoteRevision.stdout.trim(),
      (json(commit) as { revision: string }).revision
    );

    const canonicalBroker = brokerWithGit(project);
    writeFileSync(join(project, "app.txt"), "unsafe\n");
    const protectedCommit = await invoke(
      canonicalBroker,
      "protected",
      "git.commit",
      { message: "Must not commit main" }
    );
    assert.equal(protectedCommit.error?.code, "protected_ref");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("git.commit matches captureWorkingTreeIdentity even when a worker pre-staged CRLF files with core.autocrlf=true", async () => {
  const { captureWorkingTreeIdentity } = await import("../src/command-evidence-identity.js");
  const root = mkdtempSync(join(tmpdir(), "aiboard-git-tools-crlf-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "app.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_git_crlf",
    });
    const workspaces = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_git_crlf",
      baselineRevision: baseline.revision,
    });
    const workspace = await workspaces.createTaskWorkspace("task_git_crlf");
    writeFileSync(join(workspace.path, "crlf-helper.ts"), "export const a = 1;\r\nexport const b = 2;\r\n");
    execFileSync("git", ["-c", "core.autocrlf=true", "add", "crlf-helper.ts"], { cwd: workspace.path });

    const broker = brokerWithGit(workspace.path);
    const commit = await invoke(broker, "commit_crlf", "git.commit", {
      message: "Commit CRLF helper",
    });
    assert.equal(commit.isError, false);
    const revision = (json(commit) as { revision: string }).revision;
    const committedTree = (await runGit({ cwd: workspace.path, args: ["rev-parse", `${revision}^{tree}`] })).stdout.trim();
    const evidenceIdentity = await captureWorkingTreeIdentity(
      workspace.path,
      join(root, "evidence-index"),
      runGit,
    );
    assert.equal(evidenceIdentity.status, "known");
    assert.equal(
      committedTree,
      evidenceIdentity.treeId,
      "git.commit tree must match captureWorkingTreeIdentity so subsequent evidence is never marked stale",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function brokerWithGit(
  workspace: string,
  permissionProfile: "project" | "full" = "project"
): ToolBroker {
  const broker = new ToolBroker({
    permissionProfile,
    workspacePath: workspace,
  });
  for (const tool of createGitTools()) broker.register(tool);
  return broker;
}

async function invoke(
  broker: ToolBroker,
  callId: string,
  name: string,
  args: unknown
): Promise<ToolResult> {
  return await broker.invoke(
    { type: "tool_call", callId, name, arguments: args },
    {
      runId: "run_git",
      sessionId: "session_git",
      actor: { role: "worker", id: "worker_git" },
    }
  );
}

function json(result: ToolResult): unknown {
  return result.content.find((block) => block.type === "json")?.value;
}

function text(result: ToolResult): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}
