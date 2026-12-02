import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { captureGitBaseline } from "./support/git-fixture.js";
import { runGit } from "./support/git-fixture.js";
import { ForeignHistoryError, NoTaskChangesError, PROJECT_STATE_MAX_OUTPUT_BYTES } from "../src/workspace-manager.js";
import { GitCommandError, type GitCommandOptions } from "../src/git-command.js";
import { inspectSubmissionTree } from "../src/submission-guard-git.js";
import { policyGit } from "./support/cli-worker-fixture.js";
import { WorkspaceManager } from "./support/git-fixture.js";

test("T4 exclusive worktree ownership refuses a second task writer", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-exclusive-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_exclusive",
    });
    const first = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_exclusive",
      baselineRevision: baseline.revision,
    });
    await first.createTaskWorkspace("task-a", { workspaceId: "shared-attempt" });

    const second = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_exclusive",
      baselineRevision: baseline.revision,
    });
    await assert.rejects(
      second.createTaskWorkspace("task-b", { workspaceId: "shared-attempt" }),
      /owned by task task-a|ambiguous task ownership/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T4 ownership ledger refuses a second task owner without Git config", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-owner-ledger-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  try {
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_owner_ledger",
      baselineRevision: "a".repeat(40),
    });
    const descriptor = {
      runId: "run_owner_ledger",
      taskId: "task-a",
      workspaceId: "shared-attempt",
      path: join(root, "shared-attempt"),
      branch: "refs/heads/aiboard/run_owner_ledger/tasks/shared-attempt",
      baselineRevision: "a".repeat(40),
    };
    const privateManager = manager as unknown as {
      setWorkspaceTaskOwner(workspace: typeof descriptor, taskId: string): Promise<void>;
    };
    await privateManager.setWorkspaceTaskOwner(descriptor, "task-a");
    await assert.rejects(
      privateManager.setWorkspaceTaskOwner(descriptor, "task-b"),
      /owned by task task-a/,
    );
    const secondManager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_owner_ledger",
      baselineRevision: "a".repeat(40),
    });
    await assert.rejects(
      (
        secondManager as unknown as {
          assertWorkspaceTaskOwner(
            workspace: typeof descriptor,
            taskId: string,
          ): Promise<void>;
        }
      ).assertWorkspaceTaskOwner(descriptor, "task-b"),
      /owned by task task-a/,
    );
    const ownershipFiles = readdirSync(join(state, "workspace-owners"));
    assert.equal(ownershipFiles.length, 1);
    assert.match(
      readFileSync(join(state, "workspace-owners", ownershipFiles[0]!), "utf8"),
      /"taskId": "task-a"/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T4 runner-private ownership preserves independent task commits and cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-private-owner-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_private_owner",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_private_owner",
      baselineRevision: baseline.revision,
    });
    const first = await manager.createTaskWorkspace("task-a");
    const second = await manager.createTaskWorkspace("task-b");
    assert.equal(
      (await runGit({
        cwd: project,
        args: ["config", "--local", "--get-all", "aiboard.taskOwner"],
        allowFailure: true,
      })).stdout.trim(),
      "",
    );
    writeFileSync(join(first.path, "a.txt"), "a\n");
    writeFileSync(join(second.path, "b.txt"), "b\n");
    await manager.commitTask("task-a", "Commit first task");
    await manager.commitTask("task-b", "Commit second task");
    await manager.cleanup();
    assert.equal(existsSync(first.path), false);
    assert.equal(existsSync(second.path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("task worktrees isolate concurrent edits and create attributable commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspaces-"));
  const project = join(root, "project");
  const state = join(root, "runner state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "shared.txt"), "baseline\n");

  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run/one",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run/one",
      baselineRevision: baseline.revision,
    });

    const [first, second] = await Promise.all([
      manager.createTaskWorkspace("task/alpha"),
      manager.createTaskWorkspace("../../task beta"),
    ]);
    assert.notEqual(first.path, second.path);
    assert.equal(relative(state, first.path).startsWith(".."), false);
    assert.equal(relative(state, second.path).startsWith(".."), false);
    assert.equal(readFileSync(join(first.path, "shared.txt"), "utf8").trim(), "baseline");
    assert.equal(readFileSync(join(second.path, "shared.txt"), "utf8").trim(), "baseline");

    writeFileSync(join(first.path, "shared.txt"), "alpha\n");
    writeFileSync(join(first.path, "alpha.txt"), "alpha only\n");
    writeFileSync(join(second.path, "shared.txt"), "beta\n");
    writeFileSync(join(second.path, "beta.txt"), "beta only\n");
    assert.equal(readFileSync(join(project, "shared.txt"), "utf8"), "baseline\n");

    const [alphaCommit, betaCommit] = await Promise.all([
      manager.commitTask("task/alpha", "Implement alpha"),
      manager.commitTask("../../task beta", "Implement beta"),
    ]);
    assert.notEqual(alphaCommit.revision, betaCommit.revision);
    assert.equal(alphaCommit.baselineRevision, baseline.revision);
    assert.deepEqual(alphaCommit.changedPaths.sort(), ["alpha.txt", "shared.txt"]);
    assert.deepEqual(betaCommit.changedPaths.sort(), ["beta.txt", "shared.txt"]);
    assert.match(
      await gitText(first.path, ["show", "-s", "--format=%B", "HEAD"]),
      /AIBoard-Run: run\/one[\s\S]*AIBoard-Task: task\/alpha/
    );
    assert.equal(readFileSync(join(project, "shared.txt"), "utf8"), "baseline\n");

    const repeatedWorkspace = await manager.createTaskWorkspace("task/alpha");
    assert.deepEqual(repeatedWorkspace, first);
    const repeatedCommit = await manager.commitTask("task/alpha", "Implement alpha");
    assert.deepEqual(repeatedCommit, alphaCommit);
  } finally {
    await runGit({
      cwd: project,
      args: ["worktree", "prune", "--expire", "now"],
      allowFailure: true,
    }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("committing an unchanged task produces a typed mechanical error", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-clean-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_clean",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_clean",
      baselineRevision: baseline.revision,
    });
    await manager.createTaskWorkspace("task_clean");
    await assert.rejects(
      manager.commitTask("task_clean", "No changes"),
      (error: unknown) => error instanceof NoTaskChangesError
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("long run and task identifiers use bounded worktree and branch segments", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-bounded-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "baseline",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: `run-${"long-identifier-".repeat(12)}`,
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace(
      `task-${"long-identifier-".repeat(12)}`
    );
    assert.ok(workspace.path.split(/[\\/]/).at(-1)!.length <= 24);
    assert.ok(workspace.branch.length <= 80);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retries use fresh worktrees based on the current integration revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-retries-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "shared.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_retry",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_retry",
      baselineRevision: baseline.revision,
    });
    const first = await manager.createTaskWorkspace("task_a", {
      workspaceId: "task_a:attempt:1",
      baselineRevision: baseline.revision,
    });
    writeFileSync(join(first.path, "rejected.txt"), "do not inherit\n");
    await manager.commitWorkspace(first, "Rejected experiment");

    writeFileSync(join(project, "integrated.txt"), "accepted dependency\n");
    await runGit({ cwd: project, args: ["add", "integrated.txt"] });
    await runGit({
      cwd: project,
      args: ["commit", "-m", "Integrate dependency"],
      env: {
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    const integrationRevision = await gitText(project, ["rev-parse", "HEAD"]);
    const second = await manager.createTaskWorkspace("task_a", {
      workspaceId: "task_a:attempt:2",
      baselineRevision: integrationRevision,
    });

    assert.notEqual(second.path, first.path);
    assert.equal(second.baselineRevision, integrationRevision);
    assert.equal(existsSync(join(second.path, "rejected.txt")), false);
    assert.equal(
      readFileSync(join(second.path, "integrated.txt"), "utf8").trim(),
      "accepted dependency"
    );
  } finally {
    await runGit({
      cwd: project,
      args: ["worktree", "prune", "--expire", "now"],
      allowFailure: true,
    }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup removes every owned task worktree and branch, prunes, and is idempotent", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-cleanup-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  const commands: string[][] = [];
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_cleanup",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_cleanup",
      baselineRevision: baseline.revision,
      execute: async (options) => {
        commands.push([...options.args]);
        return await runGit(options);
      },
    });
    const first = await manager.createTaskWorkspace("first");
    const second = await manager.createTaskWorkspace("second", {
      workspaceId: "second:attempt:2",
    });

    await manager.cleanup();

    assert.equal(existsSync(first.path), false);
    assert.equal(existsSync(second.path), false);
    assert.equal(existsSync(dirname(first.path)), false);
    assert.equal(
      await gitText(project, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads/aiboard/",
      ]),
      ""
    );
    assert.equal(
      commands.some(
        (args) => args[0] === "worktree" && args[1] === "prune"
      ),
      true
    );

    await manager.cleanup();
    assert.equal(existsSync(first.path), false);
    assert.equal(existsSync(second.path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup preserves a file created immediately before workspace root removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-root-race-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_root_race",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_root_race",
      baselineRevision: baseline.revision,
      beforeWorkspaceRootRemoval: (workspaceRoot) => {
        writeFileSync(join(workspaceRoot, "raced.txt"), "preserve me\n");
      },
    });
    const workspace = await manager.createTaskWorkspace("task");
    const workspaceRoot = dirname(workspace.path);

    await assert.rejects(
      manager.cleanup(),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOTEMPTY"
    );

    assert.equal(existsSync(workspaceRoot), true);
    assert.equal(
      readFileSync(join(workspaceRoot, "raced.txt"), "utf8"),
      "preserve me\n"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup removes an empty task directory after its stale worktree record was pruned", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-empty-stale-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_empty_stale",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_empty_stale",
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace("task");
    rmSync(workspace.path, { recursive: true, force: true });
    await runGit({
      cwd: project,
      args: ["worktree", "prune", "--expire", "now"],
    });
    assert.equal(
      (await gitText(project, ["worktree", "list", "--porcelain"]))
        .replaceAll("\\", "/")
        .includes(workspace.path.replaceAll("\\", "/")),
      false
    );
    mkdirSync(workspace.path);

    await manager.cleanup();

    assert.equal(existsSync(workspace.path), false);
    assert.notEqual(
      (
        await runGit({
          cwd: project,
          args: ["rev-parse", "--verify", workspace.branch],
          allowFailure: true,
        })
      ).exitCode,
      0
    );
    assert.equal(
      (await gitText(project, ["worktree", "list", "--porcelain"]))
        .replaceAll("\\", "/")
        .includes(workspace.path.replaceAll("\\", "/")),
      false
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup refuses a nonempty invalid task directory with a stale worktree record", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-nonempty-stale-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_nonempty_stale",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_nonempty_stale",
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace("task");
    rmSync(workspace.path, { recursive: true, force: true });
    mkdirSync(workspace.path);
    writeFileSync(join(workspace.path, "user.txt"), "preserve me\n");

    await assert.rejects(manager.cleanup());

    assert.equal(readFileSync(join(workspace.path, "user.txt"), "utf8"), "preserve me\n");
    assert.equal(
      await gitText(project, ["rev-parse", "--verify", workspace.branch]),
      baseline.revision
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup rejects a task worktree whose ownership no longer matches", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-owner-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_owner",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_owner",
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace("task");
    await runGit({
      cwd: workspace.path,
      args: ["switch", "-c", "user/unexpected"],
    });

    await assert.rejects(manager.cleanup(), /unexpected branch/i);
    assert.equal(existsSync(workspace.path), true);
    assert.equal(
      await gitText(project, ["rev-parse", "--verify", workspace.branch]),
      baseline.revision
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup rejects a missing descriptor associated with another worktree path", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-associated-"));
  const project = join(root, "project");
  const state = join(root, "state");
  const unexpectedPath = join(root, "unexpected-task-path");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_associated",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_associated",
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace("task");
    await runGit({
      cwd: project,
      args: ["worktree", "move", workspace.path, unexpectedPath],
    });
    assert.equal(existsSync(workspace.path), false);

    await assert.rejects(manager.cleanup(), /unexpected worktree path/i);
    assert.equal(existsSync(unexpectedPath), true);
    assert.equal(
      await gitText(project, ["rev-parse", "--verify", workspace.branch]),
      baseline.revision
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function gitText(cwd: string, args: string[]): Promise<string> {
  return (await runGit({ cwd, args })).stdout.trim();
}

// ---------------------------------------------------------------------------------------------------------------
// CW5 (CLI workers plan §3.5, §3.7): what a CLI at Full access may leave in its worktree.

async function cliWorktree(label: string, withDocs = true) {
  // Git reports the worktree by its real path (macOS /private/var, a Windows 8.3 name spelled out), as the launcher
  // gives the Runner its project and state folders: realpathSync.native expands 8.3 names, plain realpathSync does not.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `aiboard-cw5-${label}-`)));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "value.txt"), "one\n");
  if (withDocs) {
    mkdirSync(join(project, "docs", "project"), { recursive: true });
    writeFileSync(join(project, "docs", "project", "STATE.md"), "state\n");
  }
  const baseline = await captureGitBaseline({ projectPath: project, stateDirectory: state, runId: "run_cw5" });
  // Production runs the manager's Git through the Runner Git policy; the fixture's plain runGit would hide a refused verb.
  const manager = new WorkspaceManager({ repositoryRoot: project, stateDirectory: state, runId: "run_cw5", baselineRevision: baseline.revision, execute: policyGit });
  const workspace = await manager.createTaskWorkspace("task_cli");
  const cliGit = async (...args: string[]) =>
    await gitText(workspace.path, ["-c", "user.name=Fake CLI", "-c", "user.email=fake-cli@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  return { root, project, manager, workspace, cliGit, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

test("CW5 undoForeignCommits moves the task branch back to the recorded tip and keeps the CLI's content for the guarded commit", async () => {
  const cli = await cliWorktree("undo");
  try {
    const tip = await gitText(cli.workspace.path, ["rev-parse", "HEAD"]);
    assert.deepEqual(await cli.manager.undoForeignCommits(cli.workspace, tip), { replacedCommits: 0, head: tip });
    writeFileSync(join(cli.workspace.path, "value.txt"), "two\n");
    await cli.cliGit("commit", "-q", "-am", "one");
    writeFileSync(join(cli.workspace.path, "extra.txt"), "extra\n");
    await cli.cliGit("add", "extra.txt");
    await cli.cliGit("commit", "-q", "-m", "two");
    assert.deepEqual(await cli.manager.undoForeignCommits(cli.workspace, tip), { replacedCommits: 2, head: tip });
    assert.equal(await gitText(cli.workspace.path, ["rev-parse", "HEAD"]), tip);
    assert.equal(readFileSync(join(cli.workspace.path, "value.txt"), "utf8"), "two\n");
    const commit = await cli.manager.commitWorkspace(cli.workspace, "The Runner's commit");
    assert.deepEqual([...commit.changedPaths].sort(), ["extra.txt", "value.txt"]);
    assert.equal(await gitText(cli.workspace.path, ["rev-parse", "HEAD~1"]), tip);
  } finally {
    cli.cleanup();
  }
});

test("CW5 a CLI's committed secret is refused by the guarded commit after the undo, and the branch stays at the recorded tip", async () => {
  const cli = await cliWorktree("secret");
  try {
    const tip = await gitText(cli.workspace.path, ["rev-parse", "HEAD"]);
    // Built at runtime so this file holds no literal key header.
    writeFileSync(join(cli.workspace.path, "notes.txt"), `${["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")}\nnot a real key\n`);
    await cli.cliGit("add", "notes.txt");
    await cli.cliGit("commit", "-q", "-m", "key");
    assert.equal((await cli.manager.undoForeignCommits(cli.workspace, tip)).replacedCommits, 1);
    await assert.rejects(
      cli.manager.commitWorkspace(cli.workspace, "The Runner's commit", async (candidateRevision) => {
        await inspectSubmissionTree({ git: runGit, workspacePath: cli.workspace.path, baselineRevision: cli.workspace.baselineRevision,
          candidateRevision, claim: { writableSurfaces: ["**"], forbiddenSurfaces: [] } });
      }),
      /Submission refused: secret or key material detected/,
    );
    assert.equal(await gitText(cli.workspace.path, ["rev-parse", "HEAD"]), tip);
  } finally {
    cli.cleanup();
  }
});

test("CW5 undoForeignCommits refuses rewritten history, a detached HEAD, another branch and an unsettled operation, changing nothing", async () => {
  const cli = await cliWorktree("refuse");
  try {
    writeFileSync(join(cli.workspace.path, "value.txt"), "runner\n");
    const runnerCommit = (await cli.manager.commitWorkspace(cli.workspace, "Runner commit")).revision;
    await cli.cliGit("reset", "-q", "--hard", "HEAD~1");
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, runnerCommit),
      (error: unknown) => error instanceof ForeignHistoryError && error.code === "cli_history_rewritten" && error.kind === "rewritten");
    await cli.cliGit("reset", "-q", "--hard", runnerCommit);

    await cli.cliGit("checkout", "-q", "--detach");
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, runnerCommit), (error: unknown) => error instanceof ForeignHistoryError && error.kind === "detached");
    await cli.cliGit("checkout", "-q", "-b", "cli-branch");
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, runnerCommit), (error: unknown) => error instanceof ForeignHistoryError && error.kind === "other_branch");
    await cli.cliGit("checkout", "-q", cli.workspace.branch.replace(/^refs\/heads\//, ""));

    const mergeHead = resolve(cli.workspace.path, await gitText(cli.workspace.path, ["rev-parse", "--git-path", "MERGE_HEAD"]));
    writeFileSync(mergeHead, `${runnerCommit}\n`);
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, runnerCommit), (error: unknown) => error instanceof ForeignHistoryError && error.kind === "unsettled");
    rmSync(mergeHead);
    assert.equal(await gitText(cli.workspace.path, ["rev-parse", "HEAD"]), runnerCommit);
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, "not-a-commit"), /not a commit id/);

    // A merge after the recorded tip brings in history from outside the task branch: refused, the branch unmoved.
    await cli.cliGit("checkout", "-q", "-b", "side", runnerCommit);
    writeFileSync(join(cli.workspace.path, "side.txt"), "side\n");
    await cli.cliGit("add", "side.txt");
    await cli.cliGit("commit", "-q", "-m", "side");
    await cli.cliGit("checkout", "-q", cli.workspace.branch.replace(/^refs\/heads\//, ""));
    writeFileSync(join(cli.workspace.path, "main.txt"), "main\n");
    await cli.cliGit("add", "main.txt");
    await cli.cliGit("commit", "-q", "-m", "on the task branch");
    await cli.cliGit("merge", "-q", "--no-ff", "--no-edit", "side");
    const merged = await gitText(cli.workspace.path, ["rev-parse", "HEAD"]);
    await assert.rejects(cli.manager.undoForeignCommits(cli.workspace, runnerCommit),
      (error: unknown) => error instanceof ForeignHistoryError && error.code === "cli_history_rewritten" && error.kind === "merge");
    assert.equal(await gitText(cli.workspace.path, ["rev-parse", "HEAD"]), merged);
    // The same check runs before a launch: on the task branch it passes; detached it refuses.
    await cli.manager.assertOnTaskBranch(cli.workspace);
    await cli.cliGit("checkout", "-q", "--detach");
    await assert.rejects(cli.manager.assertOnTaskBranch(cli.workspace), (error: unknown) => error instanceof ForeignHistoryError && error.kind === "detached");
    // createTaskWorkspace (every worker's entry) refuses it as before, now typed, so the CLI driver can code it.
    await assert.rejects(cli.manager.createTaskWorkspace("task_cli"), (error: unknown) => error instanceof ForeignHistoryError && error.kind === "detached");
    // Only exit 1 is a detached HEAD: Git's fatal 128 (a broken repository, a missing worktree) stays Git's error.
    const fatal = new WorkspaceManager({
      repositoryRoot: cli.project, stateDirectory: join(cli.root, "state"), runId: "run_cw5",
      baselineRevision: cli.workspace.baselineRevision,
      execute: async (options) => options.args[0] === "symbolic-ref"
        ? { exitCode: 128, stdout: "", stderr: "fatal: not a git repository" }
        : await policyGit(options),
    });
    await assert.rejects(fatal.createTaskWorkspace("task_cli"),
      (error: unknown) => error instanceof GitCommandError && !(error instanceof ForeignHistoryError) && /symbolic-ref --quiet HEAD failed: fatal: not a git repository/.test(error.message));
    await cli.cliGit("checkout", "-q", "-b", "cli-elsewhere");
    await assert.rejects(cli.manager.createTaskWorkspace("task_cli"),
      (error: unknown) => error instanceof ForeignHistoryError && error.kind === "other_branch" && /unexpected branch/.test(error.message));
  } finally {
    cli.cleanup();
  }
});

test("CW5 restoreProjectDocs puts docs/project back to the baseline in the worktree and the index, with or without it in the baseline", async () => {
  const cli = await cliWorktree("docs");
  try {
    assert.deepEqual(await cli.manager.restoreProjectDocs(cli.workspace), []);
    writeFileSync(join(cli.workspace.path, "docs", "project", "STATE.md"), "changed\n");
    writeFileSync(join(cli.workspace.path, "docs", "project", "staged.md"), "staged\n");
    await cli.cliGit("add", "docs/project/staged.md");
    mkdirSync(join(cli.workspace.path, "docs", "project", "deep"));
    writeFileSync(join(cli.workspace.path, "docs", "project", "deep", "new.md"), "new\n");
    writeFileSync(join(cli.workspace.path, "value.txt"), "kept\n");
    assert.deepEqual(await cli.manager.restoreProjectDocs(cli.workspace),
      ["docs/project/STATE.md", "docs/project/deep/new.md", "docs/project/staged.md"]);
    assert.equal(readFileSync(join(cli.workspace.path, "docs", "project", "STATE.md"), "utf8"), "state\n");
    assert.equal(existsSync(join(cli.workspace.path, "docs", "project", "staged.md")), false);
    assert.equal(existsSync(join(cli.workspace.path, "docs", "project", "deep")), false);
    assert.equal(await gitText(cli.workspace.path, ["diff", "--cached", "--name-only"]), "");
    assert.equal(readFileSync(join(cli.workspace.path, "value.txt"), "utf8"), "kept\n", "only docs/project is restored");
  } finally {
    cli.cleanup();
  }

  const bare = await cliWorktree("docs-absent", false);
  try {
    mkdirSync(join(bare.workspace.path, "docs", "project"), { recursive: true });
    writeFileSync(join(bare.workspace.path, "docs", "project", "a.md"), "a\n");
    writeFileSync(join(bare.workspace.path, "docs", "project", "b.md"), "b\n");
    await bare.cliGit("add", "docs/project/b.md");
    assert.deepEqual(await bare.manager.restoreProjectDocs(bare.workspace), ["docs/project/a.md", "docs/project/b.md"]);
    assert.equal(existsSync(join(bare.workspace.path, "docs", "project", "a.md")), false);
    assert.equal(existsSync(join(bare.workspace.path, "docs", "project", "b.md")), false);
    assert.equal(await gitText(bare.workspace.path, ["status", "--porcelain"]), "");
  } finally {
    bare.cleanup();
  }
});

test("CW5 projectFolderState changes with the project folder's HEAD, index and status", async () => {
  const cli = await cliWorktree("project-state");
  try {
    const before = await cli.manager.projectFolderState();
    assert.match(before.head, /^[a-f0-9]{40,64}$/);
    writeFileSync(join(cli.project, "outside.txt"), "written outside the worktree\n");
    const after = await cli.manager.projectFolderState();
    assert.equal(after.head, before.head);
    assert.equal(after.index, before.index);
    assert.notEqual(after.status, before.status);
    await gitText(cli.project, ["add", "outside.txt"]);
    assert.notEqual((await cli.manager.projectFolderState()).index, before.index);
  } finally {
    cli.cleanup();
  }
});

test("CW5 projectFolderState reads past Git's 4 MiB default and takes no optional lock, so it never writes the user's index", async () => {
  const cli = await cliWorktree("project-state-limit");
  try {
    const calls: GitCommandOptions[] = [];
    const recording = new WorkspaceManager({
      repositoryRoot: cli.project, stateDirectory: join(cli.root, "state"), runId: "run_cw5",
      baselineRevision: await gitText(cli.project, ["rev-parse", "HEAD"]),
      execute: async (options) => { calls.push(options); return await policyGit(options); },
    });
    // A tracked file whose stat changed: a status with optional locks would refresh and rewrite the index.
    const index = join(cli.project, ".git", "index");
    const indexBefore = readFileSync(index);
    utimesSync(join(cli.project, "value.txt"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const state = await recording.projectFolderState();
    assert.notEqual(state.status, "unknown");
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.maxOutputBytes === PROJECT_STATE_MAX_OUTPUT_BYTES));
    assert.equal(PROJECT_STATE_MAX_OUTPUT_BYTES, 64 * 1024 * 1024);
    assert.deepEqual(calls.find((call) => call.args[0] === "status")?.env, { GIT_OPTIONAL_LOCKS: "0" });
    assert.deepEqual(readFileSync(index), indexBefore, "status left the user's index as it was");

    // Past even that limit, Git's runner throws output_limit whatever allowFailure says: that read is "unknown" (the
    // before/after comparison skips it), never a thrown error that fails the attempt. Any other error still throws.
    const limited = (failing: string, error: Error) => new WorkspaceManager({
      repositoryRoot: cli.project, stateDirectory: join(cli.root, "state"), runId: "run_cw5",
      baselineRevision: state.head,
      execute: async (options) => { if (options.args[0] === failing) throw error; return await policyGit(options); },
    });
    const huge = await limited("ls-files", new GitCommandError("output_limit", "Git output exceeded 67108864 bytes.")).projectFolderState();
    assert.deepEqual(huge, { head: state.head, index: "unknown", status: huge.status });
    assert.match(huge.status, /^[a-f0-9]{64}$/);
    await assert.rejects(limited("status", new GitCommandError("command_failed", "Git runtime did not finish.")).projectFolderState(), /did not finish/);
  } finally {
    cli.cleanup();
  }
});

test("commitWorkspace matches captureWorkingTreeIdentity even when a worker staged CRLF files with core.autocrlf=true", async () => {
  const { captureWorkingTreeIdentity } = await import("../src/command-evidence-identity.js");
  const cli = await cliWorktree("autocrlf-index-parity");
  try {
    const newFile = join(cli.workspace.path, "crlf-helper.ts");
    writeFileSync(newFile, "export const a = 1;\r\nexport const b = 2;\r\n");
    // Simulate a worker shell git command (e.g. git checkout <rev> -- <path> or git add) running under
    // Windows system core.autocrlf=true, which stores an LF blob in .git/index while keeping CRLF on disk.
    await cli.cliGit("-c", "core.autocrlf=true", "add", "crlf-helper.ts");
    const evidenceIdentity = await captureWorkingTreeIdentity(
      cli.workspace.path,
      join(cli.root, "evidence-index"),
      policyGit,
    );
    assert.equal(evidenceIdentity.status, "known");

    const committed = await cli.manager.commitWorkspace(cli.workspace, "Commit CRLF helper");
    const committedTree = (await policyGit({ cwd: cli.workspace.path, args: ["rev-parse", `${committed.revision}^{tree}`] })).stdout.trim();
    assert.equal(
      committedTree,
      evidenceIdentity.treeId,
      "committed task tree must match captureWorkingTreeIdentity so fresh evidence is never marked stale",
    );

    // Also cover the case where a worker already committed a CRLF file via shell git under
    // core.autocrlf=true (leaving `git status --porcelain` clean once outside the racy-git window,
    // even though HEAD holds an LF blob while disk holds CRLF): commitWorkspace must still
    // reconcile the tree to match captureWorkingTreeIdentity rather than early-returning HEAD.
    const secondFile = join(cli.workspace.path, "crlf-shell-committed.ts");
    writeFileSync(secondFile, "export const c = 3;\r\nexport const d = 4;\r\n");
    const past = new Date(Date.now() - 10_000);
    utimesSync(secondFile, past, past);
    await cli.cliGit("-c", "core.autocrlf=true", "add", "crlf-shell-committed.ts");
    await cli.cliGit("-c", "core.autocrlf=true", "commit", "-m", "Shell commit under autocrlf=true");
    assert.equal(await gitText(cli.workspace.path, ["status", "--porcelain=v1"]), "");
    const secondEvidenceIdentity = await captureWorkingTreeIdentity(
      cli.workspace.path,
      join(cli.root, "evidence-index-2"),
      policyGit,
    );
    assert.equal(secondEvidenceIdentity.status, "known");
    const secondCommitted = await cli.manager.commitWorkspace(cli.workspace, "Reconcile shell-committed CRLF file");
    const secondCommittedTree = (await policyGit({ cwd: cli.workspace.path, args: ["rev-parse", `${secondCommitted.revision}^{tree}`] })).stdout.trim();
    assert.equal(
      secondCommittedTree,
      secondEvidenceIdentity.treeId,
      "commitWorkspace must reconcile a clean-looking worktree whose HEAD blob came from core.autocrlf=true",
    );
  } finally {
    cli.cleanup();
  }
});

test("reclaimTaskWorkspaces removes accepted and superseded worktrees, preserves refs/ownership, and stays compatible with run-end cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-reclaim-"));
  const project = join(root, "project");
  const state = join(root, "state");
  const externalCache = join(root, "external-dep-cache");
  mkdirSync(project);
  mkdirSync(state);
  mkdirSync(externalCache);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  writeFileSync(join(externalCache, "keep.txt"), "do not delete through link\n");
  const commands: string[][] = [];
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_reclaim",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_reclaim",
      baselineRevision: baseline.revision,
      execute: async (options) => {
        commands.push([...options.args]);
        return await runGit(options);
      },
    });
    // Accepted task with two attempts: real node_modules in attempt 1, symlink/junction node_modules in attempt 2.
    const t1a1 = await manager.createTaskWorkspace("T-1", { workspaceId: "T-1:attempt:1" });
    writeFileSync(join(t1a1.path, "t1.txt"), "v1\n");
    const t1a1Commit = await manager.commitWorkspace(t1a1, "T-1 attempt 1");
    mkdirSync(join(t1a1.path, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(t1a1.path, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    const t1a2 = await manager.createTaskWorkspace("T-1", { workspaceId: "T-1:attempt:2" });
    writeFileSync(join(t1a2.path, "t1.txt"), "v2\n");
    const t1a2Commit = await manager.commitWorkspace(t1a2, "T-1 attempt 2");
    symlinkSync(
      externalCache,
      join(t1a2.path, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // Task with a superseded attempt 1 and active retained attempt 2.
    const t2a1 = await manager.createTaskWorkspace("T-2", { workspaceId: "T-2:attempt:1" });
    writeFileSync(join(t2a1.path, "t2.txt"), "old\n");
    await manager.commitWorkspace(t2a1, "T-2 attempt 1");
    const t2a2 = await manager.createTaskWorkspace("T-2", { workspaceId: "T-2:attempt:2" });
    writeFileSync(join(t2a2.path, "t2.txt"), "current\n");

    // Protected task (e.g. unproven stop or live claim) must never be reclaimed even if listed.
    const t3a1 = await manager.createTaskWorkspace("T-3", { workspaceId: "T-3:attempt:1" });
    writeFileSync(join(t3a1.path, "t3.txt"), "protected\n");

    const result = await manager.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(["T-1", "T-3"]),
      retainPaths: new Set([t2a2.path]),
      protectedTaskIds: new Set(["T-3"]),
      supersededTaskIds: new Set(["T-2"]),
    });

    assert.deepEqual(result.skipped, []);
    assert.deepEqual(
      [...result.reclaimedPaths].sort(),
      [t1a1.path, t1a2.path, t2a1.path].sort(),
    );
    assert.equal(existsSync(t1a1.path), false);
    assert.equal(existsSync(t1a2.path), false);
    assert.equal(existsSync(t2a1.path), false);
    assert.equal(existsSync(t2a2.path), true);
    assert.equal(existsSync(t3a1.path), true);
    // External cache behind junction/symlink must be untouched.
    assert.equal(readFileSync(join(externalCache, "keep.txt"), "utf8"), "do not delete through link\n");
    // Branch refs and commits remain reachable until run-end cleanup.
    assert.equal(await gitText(project, ["rev-parse", "--verify", t1a1.branch]), t1a1Commit.revision);
    assert.equal(await gitText(project, ["rev-parse", "--verify", t1a2.branch]), t1a2Commit.revision);
    assert.equal(await gitText(project, ["cat-file", "-t", t1a2Commit.revision]), "commit");

    // T4 exclusive ownership persists after reclamation: another task cannot claim T-1:attempt:1.
    await assert.rejects(
      manager.createTaskWorkspace("T-OTHER", { workspaceId: "T-1:attempt:1" }),
      /owned by task T-1/,
    );

    // Second call with the same state is a zero-git no-op.
    const beforeSecond = commands.length;
    const second = await manager.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(["T-1", "T-3"]),
      retainPaths: new Set([t2a2.path]),
      protectedTaskIds: new Set(["T-3"]),
      supersededTaskIds: new Set(["T-2"]),
    });
    assert.deepEqual(second, { reclaimedPaths: [], skipped: [] });
    assert.equal(commands.length, beforeSecond);

    // Run-end cleanup removes remaining worktrees, all preserved branch refs, and workspaceRoot.
    await manager.cleanup();
    assert.equal(existsSync(t2a2.path), false);
    assert.equal(existsSync(t3a1.path), false);
    assert.equal(existsSync(dirname(t2a2.path)), false);
    assert.equal(
      await gitText(project, ["for-each-ref", "--format=%(refname)", "refs/heads/aiboard/"]),
      "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reclaimTaskWorkspaces fails closed on detached HEAD while still reclaiming valid worktrees", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-reclaim-failclosed-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_reclaim_fc",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_reclaim_fc",
      baselineRevision: baseline.revision,
    });
    const clean = await manager.createTaskWorkspace("T-CLEAN", { workspaceId: "T-CLEAN:attempt:1" });
    const detached = await manager.createTaskWorkspace("T-DETACHED", { workspaceId: "T-DETACHED:attempt:1" });
    await runGit({ cwd: detached.path, args: ["checkout", "--detach", "HEAD"] });

    const result = await manager.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(["T-CLEAN", "T-DETACHED"]),
      retainPaths: new Set(),
    });
    assert.deepEqual(result.reclaimedPaths, [clean.path]);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]!.path, detached.path);
    assert.match(result.skipped[0]!.reason, /detached|unexpected/i);
    assert.equal(existsSync(clean.path), false);
    assert.equal(existsSync(detached.path), true);
  } finally {
    await runGit({ cwd: project, args: ["worktree", "prune", "--expire", "now"], allowFailure: true }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("planTaskWorkspaceReclamation protects active, claimed, unproven-stop, and unaccepted worktrees", async () => {
  const { planTaskWorkspaceReclamation } = await import("../src/build-runtime.js");
  const projection = {
    runId: "run_plan",
    status: "running",
    planningPolicyVersion: 1,
    tasks: {
      "T-ACCEPTED": { id: "T-ACCEPTED", status: "integrated", attempt: 3, workspacePath: "/ws/t-accepted-3" },
      "T-INTEGRATED-UNACCEPTED": { id: "T-INTEGRATED-UNACCEPTED", status: "integrated", attempt: 2, workspacePath: "/ws/t-int-2" },
      "T-FAILED": { id: "T-FAILED", status: "failed", attempt: 2, workspacePath: "/ws/t-failed-2" },
      "T-RUNNING": { id: "T-RUNNING", status: "running", attempt: 1, workspacePath: "/ws/t-running-1" },
      "T-UNPROVEN": { id: "T-UNPROVEN", status: "integrated", attempt: 1, workspacePath: "/ws/t-unproven-1" },
      "T-CLAIMED": { id: "T-CLAIMED", status: "cancelled", attempt: 1, workspacePath: "/ws/t-claimed-1" },
      "T-CANCELLED": { id: "T-CANCELLED", status: "cancelled", attempt: 1, workspacePath: "/ws/t-cancelled-1" },
      "T-FV": { id: "T-FV", kind: "final_verification", status: "integrated", attempt: 1, workspacePath: "/ws/t-fv-1" },
    },
    delivery: {
      taskAcceptances: {
        "T-ACCEPTED": { taskId: "T-ACCEPTED" },
        "T-UNPROVEN": { taskId: "T-UNPROVEN" },
      },
    },
    unprovenWorkerStops: {
      "T-UNPROVEN": { taskId: "T-UNPROVEN", attempt: 1 },
    },
    planning: {
      assignments: {
        c1: {
          status: "claimed",
          claim: {
            id: "c1",
            packetId: "rev1::T-CLAIMED",
            state: "claimed",
            branchOrWorktree: "/ws/t-claimed-1",
          },
        },
      },
    },
  } as unknown as import("../src/scheduler-store.js").SchedulerProjection;

  const plan = planTaskWorkspaceReclamation(projection);
  assert.deepEqual([...plan.reclaimableTaskIds].sort(), ["T-ACCEPTED", "T-CANCELLED"]);
  assert.deepEqual(
    [...(plan.protectedTaskIds ?? [])].sort(),
    ["T-CLAIMED", "T-RUNNING", "T-UNPROVEN", "rev1::T-CLAIMED"],
  );
  assert.deepEqual(
    [...plan.retainPaths].sort(),
    ["/ws/t-claimed-1", "/ws/t-failed-2", "/ws/t-int-2", "/ws/t-running-1", "/ws/t-unproven-1"],
  );
  assert.deepEqual(
    [...(plan.supersededTaskIds ?? [])].sort(),
    ["T-FAILED", "T-INTEGRATED-UNACCEPTED"],
  );
});

test("reclaimTaskWorkspaces fails closed for supersededTaskIds when retainPaths does not match an active owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-superseded-fc-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_superseded_fc",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_superseded_fc",
      baselineRevision: baseline.revision,
    });
    const a1 = await manager.createTaskWorkspace("T-SUP", { workspaceId: "T-SUP:attempt:1" });
    const a2 = await manager.createTaskWorkspace("T-SUP", { workspaceId: "T-SUP:attempt:2" });

    // Empty retainPaths must fail closed and reclaim nothing for T-SUP.
    const emptyRetain = await manager.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(),
      retainPaths: new Set(),
      supersededTaskIds: new Set(["T-SUP"]),
    });
    assert.deepEqual(emptyRetain, { reclaimedPaths: [], skipped: [] });
    assert.equal(existsSync(a1.path), true);
    assert.equal(existsSync(a2.path), true);

    // Non-matching retainPaths must also fail closed and reclaim nothing for T-SUP.
    const mismatchedRetain = await manager.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(),
      retainPaths: new Set([join(state, "does-not-match")]),
      supersededTaskIds: new Set(["T-SUP"]),
    });
    assert.deepEqual(mismatchedRetain, { reclaimedPaths: [], skipped: [] });
    assert.equal(existsSync(a1.path), true);
    assert.equal(existsSync(a2.path), true);
  } finally {
    await runGit({ cwd: project, args: ["worktree", "prune", "--expire", "now"], allowFailure: true }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup recovers a verified owned worktree whose .git was removed by an interrupted mid-run reclamation", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-interrupted-rm-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_interrupted_rm",
    });
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_interrupted_rm",
      baselineRevision: baseline.revision,
    });
    const workspace = await manager.createTaskWorkspace("T-INT", { workspaceId: "T-INT:attempt:1" });
    writeFileSync(join(workspace.path, "leftover.txt"), "partial removal leftover\n");

    // Simulate interrupted mid-run reclamation leaving `.git` deleted while `reclaiming: true` is persisted.
    const crashed = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_interrupted_rm",
      baselineRevision: baseline.revision,
      execute: async (options) => {
        if (options.args[0] === "worktree" && options.args[1] === "remove") {
          const target = options.args[options.args.length - 1]!;
          rmSync(join(target, ".git"), { force: true });
          // Throw an error after `.git` is gone AND re-create leftover so we test run-end cleanup directly.
          throw new Error("simulated power loss");
        }
        if (options.args[0] === "worktree" && options.args[1] === "prune") {
          throw new Error("simulated power loss before prune");
        }
        return await runGit(options);
      },
    });
    const reclaimed = await crashed.reclaimTaskWorkspaces({
      reclaimableTaskIds: new Set(["T-INT"]),
      retainPaths: new Set(),
    });
    assert.equal(reclaimed.reclaimedPaths.length, 0);
    assert.equal(reclaimed.skipped.length, 1);
    // Re-seed leftover directory without `.git` as if `rm` itself hit EBUSY before power loss.
    mkdirSync(workspace.path, { recursive: true });
    writeFileSync(join(workspace.path, "leftover.txt"), "ebusy leftover\n");
    assert.equal(existsSync(join(workspace.path, ".git")), false);

    // Run-end cleanup must recover cleanly because Runner-private state recorded `reclaiming: true`.
    await manager.cleanup();
    assert.equal(existsSync(workspace.path), false);
    assert.equal(existsSync(dirname(workspace.path)), false);
    assert.equal(
      await gitText(project, ["for-each-ref", "--format=%(refname)", "refs/heads/aiboard/"]),
      "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BuildRuntime retries mid-run worktree reclamation after skipped entries and skips when paused", async () => {
  const { BuildRuntime } = await import("../src/build-runtime.js");
  const { SqliteSchedulerStore } = await import("../src/sqlite-scheduler-store.js");
  const root = mkdtempSync(join(tmpdir(), "aiboard-reclaim-retry-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    let calls = 0;
    const runtime = new BuildRuntime({
      runId: "run_reclaim_retry",
      store,
      maxConcurrency: 1,
      workspaceFor: async () => "/ws/unused",
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => {} },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "a".repeat(40) }) },
      reclaimTaskWorkspaces: async () => {
        calls += 1;
        if (calls === 1) {
          return { reclaimedPaths: [], skipped: [{ path: "/ws/t1", reason: "EBUSY" }] };
        }
        return { reclaimedPaths: ["/ws/t1"], skipped: [] };
      },
    });
    const invoke = runtime as unknown as {
      maybeReclaimTaskWorkspaces(projection: import("../src/scheduler-store.js").SchedulerProjection): Promise<void>;
    };
    const runningProjection = {
      runId: "run_reclaim_retry",
      status: "running",
      tasks: {
        "T-1": { id: "T-1", status: "integrated", attempt: 1, workspacePath: "/ws/t1" },
      },
    } as unknown as import("../src/scheduler-store.js").SchedulerProjection;

    // Paused projection must not trigger reclamation.
    await invoke.maybeReclaimTaskWorkspaces({ ...runningProjection, status: "paused" });
    assert.equal(calls, 0);

    // First running pass returns skipped -> signature not cached -> second pass retries.
    await invoke.maybeReclaimTaskWorkspaces(runningProjection);
    assert.equal(calls, 1);
    await invoke.maybeReclaimTaskWorkspaces(runningProjection);
    assert.equal(calls, 2);
    // Second pass had skipped.length === 0 -> signature cached -> third pass is a no-op.
    await invoke.maybeReclaimTaskWorkspaces(runningProjection);
    assert.equal(calls, 2);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("createTaskWorkspace fast-forwards an unowned clean pre-assignment worktree or branch after baseline advances", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-ff-unowned-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_ff_unowned",
    });
    // Advance repository with a handoff snapshot commit (child of baseline).
    writeFileSync(join(project, "STATE.md"), "paused snapshot\n");
    await runGit({ cwd: project, args: ["add", "STATE.md"] });
    await runGit({
      cwd: project,
      args: ["commit", "-m", "pause handoff snapshot"],
      env: {
        GIT_AUTHOR_NAME: "AIBoard",
        GIT_AUTHOR_EMAIL: "aiboard@local",
        GIT_COMMITTER_NAME: "AIBoard",
        GIT_COMMITTER_EMAIL: "aiboard@local",
      },
    });
    const advancedBaseline = await gitText(project, ["rev-parse", "HEAD"]);
    assert.notEqual(advancedBaseline, baseline.revision);

    // Case A: simulate `git worktree add` timing out after creating the worktree + branch at old baseline, before ownership is persisted.
    const timedOutWorktree = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_ff_unowned",
      baselineRevision: baseline.revision,
      execute: async (options) => {
        const result = await runGit(options);
        if (options.args[0] === "worktree" && options.args[1] === "add") {
          throw new Error("Git runtime did not finish with verified cleanup (timed_out/verified_empty) for git worktree.");
        }
        return result;
      },
    });
    await assert.rejects(
      timedOutWorktree.createTaskWorkspace("T-DX2R", {
        workspaceId: "T-DX2R:attempt:1",
        baselineRevision: baseline.revision,
      }),
      /timed_out\/verified_empty/,
    );

    // Resume calls createTaskWorkspace with the advanced baseline (e.g. post-pause handoff snapshot).
    const resumed = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_ff_unowned",
      baselineRevision: baseline.revision,
    });
    const recovered = await resumed.createTaskWorkspace("T-DX2R", {
      workspaceId: "T-DX2R:attempt:1",
      baselineRevision: advancedBaseline,
    });
    assert.equal(await gitText(recovered.path, ["rev-parse", "HEAD"]), advancedBaseline);
    assert.equal(existsSync(join(recovered.path, "STATE.md")), true);

    // Case B: simulate an unowned branch left behind at old baseline without a worktree directory.
    const timedOutBranch = await resumed.createTaskWorkspace("T-BRANCH-ONLY", {
      workspaceId: "T-BRANCH-ONLY:attempt:1",
      baselineRevision: advancedBaseline,
    });
    const branchName = timedOutBranch.branch;
    const branchPath = timedOutBranch.path;
    await runGit({ cwd: project, args: ["worktree", "remove", "--force", branchPath] });
    await runGit({ cwd: project, args: ["update-ref", branchName, baseline.revision] });
    // Clear ownership for T-BRANCH-ONLY to simulate pre-assignment state.
    const ownersPath = join(state, "workspace-owners", `${basename(dirname(branchPath))}.json`);
    const owners = JSON.parse(readFileSync(ownersPath, "utf8")) as Record<string, unknown>;
    delete owners[branchPath];
    writeFileSync(ownersPath, `${JSON.stringify(owners, null, 2)}\n`, "utf8");

    const branchRecovered = await resumed.createTaskWorkspace("T-BRANCH-ONLY", {
      workspaceId: "T-BRANCH-ONLY:attempt:1",
      baselineRevision: advancedBaseline,
    });
    assert.equal(await gitText(branchRecovered.path, ["rev-parse", "HEAD"]), advancedBaseline);
    assert.equal(existsSync(join(branchRecovered.path, "STATE.md")), true);
  } finally {
    await runGit({ cwd: project, args: ["worktree", "prune", "--expire", "now"], allowFailure: true }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("createTaskWorkspace refuses to fast-forward owned, dirty, diverged, or unsettled worktrees when baseline advances", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-workspace-ff-refuse-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project);
  mkdirSync(state);
  writeFileSync(join(project, "file.txt"), "baseline\n");
  try {
    const baseline = await captureGitBaseline({
      projectPath: project,
      stateDirectory: state,
      runId: "run_ff_refuse",
    });
    writeFileSync(join(project, "STATE.md"), "snapshot\n");
    await runGit({ cwd: project, args: ["add", "STATE.md"] });
    await runGit({
      cwd: project,
      args: ["commit", "-m", "advance baseline"],
      env: {
        GIT_AUTHOR_NAME: "AIBoard",
        GIT_AUTHOR_EMAIL: "aiboard@local",
        GIT_COMMITTER_NAME: "AIBoard",
        GIT_COMMITTER_EMAIL: "aiboard@local",
      },
    });
    const advancedBaseline = await gitText(project, ["rev-parse", "HEAD"]);
    const manager = new WorkspaceManager({
      repositoryRoot: project,
      stateDirectory: state,
      runId: "run_ff_refuse",
      baselineRevision: baseline.revision,
    });

    // 1. Owned worktree behind advancedBaseline must still fail closed (never silently mutated).
    const owned = await manager.createTaskWorkspace("T-OWNED", {
      workspaceId: "T-OWNED:attempt:1",
      baselineRevision: baseline.revision,
    });
    await assert.rejects(
      manager.createTaskWorkspace("T-OWNED", {
        workspaceId: "T-OWNED:attempt:1",
        baselineRevision: advancedBaseline,
      }),
      /escaped its baseline/,
    );
    assert.equal(await gitText(owned.path, ["rev-parse", "HEAD"]), baseline.revision);

    // Helper to create an unowned leftover worktree at old baseline.
    const createUnownedAtOldBaseline = async (taskId: string) => {
      const ws = await manager.createTaskWorkspace(taskId, {
        workspaceId: `${taskId}:attempt:1`,
        baselineRevision: baseline.revision,
      });
      const ownersPath = join(state, "workspace-owners", `${basename(dirname(ws.path))}.json`);
      const owners = JSON.parse(readFileSync(ownersPath, "utf8")) as Record<string, unknown>;
      delete owners[ws.path];
      writeFileSync(ownersPath, `${JSON.stringify(owners, null, 2)}\n`, "utf8");
      return ws;
    };

    // 2. Unowned worktree with dirty/untracked file must fail closed without discarding files.
    const dirty = await createUnownedAtOldBaseline("T-DIRTY");
    writeFileSync(join(dirty.path, "untracked.txt"), "keep me\n");
    await assert.rejects(
      manager.createTaskWorkspace("T-DIRTY", {
        workspaceId: "T-DIRTY:attempt:1",
        baselineRevision: advancedBaseline,
      }),
      /escaped its baseline/,
    );
    assert.equal(await gitText(dirty.path, ["rev-parse", "HEAD"]), baseline.revision);
    assert.equal(existsSync(join(dirty.path, "untracked.txt")), true);

    // 3. Unowned worktree with a local diverged commit must fail closed.
    const diverged = await createUnownedAtOldBaseline("T-DIVERGED");
    writeFileSync(join(diverged.path, "worker.txt"), "local work\n");
    await runGit({ cwd: diverged.path, args: ["add", "worker.txt"] });
    await runGit({
      cwd: diverged.path,
      args: ["commit", "-m", "worker commit"],
      env: {
        GIT_AUTHOR_NAME: "AIBoard",
        GIT_AUTHOR_EMAIL: "aiboard@local",
        GIT_COMMITTER_NAME: "AIBoard",
        GIT_COMMITTER_EMAIL: "aiboard@local",
      },
    });
    const divergedHead = await gitText(diverged.path, ["rev-parse", "HEAD"]);
    await assert.rejects(
      manager.createTaskWorkspace("T-DIVERGED", {
        workspaceId: "T-DIVERGED:attempt:1",
        baselineRevision: advancedBaseline,
      }),
      /escaped its baseline/,
    );
    assert.equal(await gitText(diverged.path, ["rev-parse", "HEAD"]), divergedHead);

    // 4. Unowned worktree with an unsettled MERGE_HEAD must fail closed.
    const unsettled = await createUnownedAtOldBaseline("T-UNSETTLED");
    const mergeHeadPath = resolve(unsettled.path, await gitText(unsettled.path, ["rev-parse", "--git-path", "MERGE_HEAD"]));
    writeFileSync(mergeHeadPath, `${advancedBaseline}\n`, "utf8");
    await assert.rejects(
      manager.createTaskWorkspace("T-UNSETTLED", {
        workspaceId: "T-UNSETTLED:attempt:1",
        baselineRevision: advancedBaseline,
      }),
      /escaped its baseline/,
    );
    assert.equal(await gitText(unsettled.path, ["rev-parse", "HEAD"]), baseline.revision);

    // 5. Option-like baselineRevision must not be passed to rev-parse/merge and must fail closed.
    const optionLike = await createUnownedAtOldBaseline("T-OPT");
    await assert.rejects(
      manager.createTaskWorkspace("T-OPT", {
        workspaceId: "T-OPT:attempt:1",
        baselineRevision: "--all",
      }),
      /escaped its baseline/,
    );
    assert.equal(await gitText(optionLike.path, ["rev-parse", "HEAD"]), baseline.revision);

    // 6. Corrupt/non-object ownership ledger (e.g. `[]`) must fail closed rather than reading as empty/unowned.
    const ownersPath = join(state, "workspace-owners", `${basename(dirname(owned.path))}.json`);
    const savedOwners = readFileSync(ownersPath, "utf8");
    writeFileSync(ownersPath, "[]\n", "utf8");
    try {
      await assert.rejects(
        manager.createTaskWorkspace("T-OWNED", {
          workspaceId: "T-OWNED:attempt:1",
          baselineRevision: advancedBaseline,
        }),
        /ownership ledger .* is corrupt/i,
      );
      assert.equal(await gitText(owned.path, ["rev-parse", "HEAD"]), baseline.revision);
    } finally {
      writeFileSync(ownersPath, savedOwners, "utf8");
    }

    // 7. Non-ENOENT read error on ownership ledger (e.g. EISDIR) must fail closed rather than reading as empty/unowned.
    rmSync(ownersPath, { force: true });
    mkdirSync(ownersPath);
    try {
      await assert.rejects(
        manager.createTaskWorkspace("T-OWNED", {
          workspaceId: "T-OWNED:attempt:1",
          baselineRevision: advancedBaseline,
        }),
        (error: unknown) => (error as NodeJS.ErrnoException)?.code !== "ENOENT",
      );
      assert.equal(await gitText(owned.path, ["rev-parse", "HEAD"]), baseline.revision);
    } finally {
      rmSync(ownersPath, { recursive: true, force: true });
      writeFileSync(ownersPath, savedOwners, "utf8");
    }
  } finally {
    await runGit({ cwd: project, args: ["worktree", "prune", "--expire", "now"], allowFailure: true }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
