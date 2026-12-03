import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { GitCommandError, unavailableGitRunner, type GitCommandOptions } from "./git-command.js";
import type { GitRunner } from "./git-repository.js";
import {
  classifyOwnedWorktreeAssociations,
  isEmptyDirectory,
  parseWorktreeAssociations,
} from "./worktree-state.js";

/** CW5: the capture limit of the project-folder listings (the one inspectSubmissionTree uses), past Git's default 4 MiB. */
export const PROJECT_STATE_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const RUNNER_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "AIBoard Worker",
  GIT_AUTHOR_EMAIL: "worker@aiboard.local",
  GIT_COMMITTER_NAME: "AIBoard Worker",
  GIT_COMMITTER_EMAIL: "worker@aiboard.local",
};

export interface WorkspaceManagerOptions {
  repositoryRoot: string;
  stateDirectory: string;
  runId: string;
  baselineRevision: string;
  execute?: GitRunner;
  beforeWorkspaceRootRemoval?: (
    workspaceRoot: string
  ) => void | Promise<void>;
}

export interface TaskWorkspace {
  runId: string;
  taskId: string;
  workspaceId: string;
  path: string;
  branch: string;
  baselineRevision: string;
}

export interface TaskWorkspaceOptions {
  workspaceId?: string;
  baselineRevision?: string;
}

interface TaskWorkspaceOwner {
  runId: string;
  taskId: string;
  workspaceId: string;
  active: boolean;
  /**
   * Set in Runner-private state only after `assertOwnedWorkspace` passes and immediately
   * before `reclaimTaskWorkspaces` starts deleting the worktree directory. Lets a retry or
   * run-end `cleanup()` finish an interrupted removal if `.git` was already deleted, without
   * relaxing fail-closed refusal for an externally replaced directory.
   */
  reclaiming?: boolean;
  /**
   * CW5 (CLI workers plan §3.7): the Runner's own last commit on this worktree's branch, for the baseline it was made
   * on. Kept in the Runner's state, never read from the repository, which a CLI at Full access can rewrite.
   */
  runnerTip?: { baselineRevision: string; revision: string };
}

export interface TaskCommit {
  runId: string;
  taskId: string;
  revision: string;
  baselineRevision: string;
  commits: string[];
  changedPaths: string[];
}

export interface ReclaimTaskWorkspacesInput {
  /** Tasks whose worktrees are all reclaimable (e.g. accepted or cancelled, with no unproven stop or live claim). */
  readonly reclaimableTaskIds: ReadonlySet<string>;
  /** Worktree paths that must be retained (e.g. current worktrees of non-accepted tasks or live claim paths). */
  readonly retainPaths: ReadonlySet<string>;
  /** Tasks whose worktrees must never be reclaimed (e.g. unproven worker stop, live claim, or running/assigned). */
  readonly protectedTaskIds?: ReadonlySet<string>;
  /** Tasks whose non-retained earlier-attempt worktrees may be reclaimed because the task moved on to a newer worktree. */
  readonly supersededTaskIds?: ReadonlySet<string>;
}

export interface ReclaimTaskWorkspacesResult {
  readonly reclaimedPaths: string[];
  readonly skipped: Array<{ readonly path: string; readonly reason: string }>;
}

export class NoTaskChangesError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} has no changes to commit.`);
    this.name = "NoTaskChangesError";
  }
}

/** The project folder as `projectFolderState` read it: HEAD, and digests of the index and the status. */
export interface ProjectFolderState {
  head: string;
  index: string;
  status: string;
}

/** `undoForeignCommits` refused: the CLI rewrote or left the task branch's history (§3.7). Nothing was changed. */
export class ForeignHistoryError extends Error {
  readonly code = "cli_history_rewritten";
  constructor(readonly kind: "unsettled" | "detached" | "other_branch" | "rewritten" | "merge", message: string) {
    super(message);
    this.name = "ForeignHistoryError";
  }
}

export class WorkspaceManager {
  private readonly repositoryRoot: string;
  private readonly stateDirectory: string;
  private readonly workspaceRoot: string;
  private readonly runId: string;
  private readonly runSegment: string;
  private readonly baselineRevision: string;
  private readonly execute: GitRunner;
  private readonly beforeWorkspaceRootRemoval?: WorkspaceManagerOptions["beforeWorkspaceRootRemoval"];
  private operationQueue: Promise<void> = Promise.resolve();
  /**
   * T4 (EP11): exclusive worktree ownership — resolved worktree path to
   * owning task id. No two writers share one worktree; defense in depth
   * behind the scheduler claim gate, which refuses the second writer
   * before a workspace is even allocated.
   */
  private readonly ownershipPath: string;
  private readonly workspaceOwners = new Map<string, TaskWorkspaceOwner>();

  constructor(options: WorkspaceManagerOptions) {
    this.repositoryRoot = resolve(options.repositoryRoot);
    this.stateDirectory = resolve(options.stateDirectory);
    this.runId = options.runId;
    this.runSegment = safeName(options.runId);
    this.workspaceRoot = resolve(
      options.stateDirectory,
      "workspaces",
      this.runSegment
    );
    this.baselineRevision = options.baselineRevision;
    this.ownershipPath = resolve(
      options.stateDirectory,
      "workspace-owners",
      `${this.runSegment}.json`,
    );
    this.execute = options.execute ?? unavailableGitRunner;
    this.beforeWorkspaceRootRemoval = options.beforeWorkspaceRootRemoval;
  }

  /** The folder this run's task worktrees are created in; read only (CW4 checks its path before planning). */
  get root(): string {
    return this.workspaceRoot;
  }

  async createTaskWorkspace(
    taskId: string,
    options: TaskWorkspaceOptions = {}
  ): Promise<TaskWorkspace> {
    return await this.serialized(async () => {
      const descriptor = this.describe(
        taskId,
        options.workspaceId ?? taskId,
        options.baselineRevision ?? this.baselineRevision
      );
      await this.loadWorkspaceOwners();
      const ownedBy = this.findWorkspaceOwner(descriptor.path)?.owner;
      if (ownedBy && ownedBy.taskId !== taskId) {
        throw new Error(
          `Workspace ${descriptor.path} is already owned by task ${ownedBy.taskId}; ` +
          `no two writers share one worktree.`,
        );
      }
      await mkdir(this.workspaceRoot, { recursive: true });
      if (await pathExists(descriptor.path)) {
        if (!ownedBy) {
          await this.advanceUnownedPreAssignmentWorktree(descriptor);
        }
        await this.assertOwnedWorkspace(descriptor, !ownedBy);
        await this.setWorkspaceTaskOwner(descriptor, taskId);
        return descriptor;
      }

      const branchExists = await this.git(this.repositoryRoot, [
        "rev-parse",
        "--verify",
        descriptor.branch,
      ], true);
      const shortBranch = descriptor.branch.slice("refs/heads/".length);
      if (branchExists.exitCode === 0) {
        if (!ownedBy) {
          await this.advanceUnownedPreAssignmentBranch(descriptor);
        }
        await this.git(this.repositoryRoot, [
          "worktree",
          "add",
          descriptor.path,
          shortBranch,
        ]);
      } else {
        await this.git(this.repositoryRoot, [
          "worktree",
          "add",
          "-b",
          shortBranch,
          descriptor.path,
          descriptor.baselineRevision,
        ]);
        await this.clearRunnerTip(descriptor);
      }
      await this.assertOwnedWorkspace(descriptor, true);
      await this.setWorkspaceTaskOwner(descriptor, taskId);
      return descriptor;
    });
  }

  /**
   * T4: releases the exclusive worktree ownership held by a task. Called
   * when a task no longer writes (integrated, cancelled, or fenced after
   * failure). Unknown task ids are ignored.
   */
  async commitTask(taskId: string, summary: string): Promise<TaskCommit> {
    return await this.serialized(async () => {
      const workspace = await this.ensureWorkspace(taskId);
      return await this.commitWorkspaceUnlocked(workspace, summary);
    });
  }

  async commitWorkspace(
    workspace: TaskWorkspace,
    summary: string,
    inspectCandidate?: (revision: string) => Promise<void>,
  ): Promise<TaskCommit> {
    return await this.serialized(async () => {
      if (workspace.runId !== this.runId) {
        throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
      }
      await this.assertOwnedWorkspace(workspace);
      return await this.commitWorkspaceUnlocked(workspace, summary, inspectCandidate);
    });
  }

  /**
   * CLI workers plan §3.7 (CW5): a CLI at Full access can commit on the task branch. This moves the branch back to
   * `recordedTip` (the tip before the CLI ran: the baseline, or the Runner's own last commit) with a compare-and-set
   * `update-ref`, leaving the index and working files as they are, so the whole change goes through the guarded
   * commit and its secret check. It refuses, changing nothing, an unsettled merge, rebase, cherry-pick or revert, a
   * detached HEAD or another branch, and a `recordedTip` that is not an ancestor of HEAD (rewritten history).
   */
  async undoForeignCommits(workspace: TaskWorkspace, recordedTip: string): Promise<{ replacedCommits: number; head: string }> {
    return await this.serialized(async () => {
      if (workspace.runId !== this.runId) throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(recordedTip)) throw new Error("The recorded branch tip is not a commit id.");
      await this.assertOnTaskBranchUnlocked(workspace);
      const head = await this.head(workspace.path);
      if (head === recordedTip) return { replacedCommits: 0, head };
      const ancestry = await this.git(workspace.path, ["merge-base", "--is-ancestor", recordedTip, head], true);
      if (ancestry.exitCode !== 0) {
        throw new ForeignHistoryError("rewritten", "The task branch no longer contains the tip recorded before the CLI ran.");
      }
      const count = Number((await this.git(workspace.path, ["rev-list", "--count", `${recordedTip}..${head}`])).stdout.trim());
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("The CLI's commits could not be counted.");
      // A merge brings in history from outside the task branch: refused, never folded into the guarded commit.
      const merges = Number((await this.git(workspace.path, ["rev-list", "--merges", "--count", `${recordedTip}..${head}`])).stdout.trim());
      if (!Number.isSafeInteger(merges)) throw new Error("The CLI's merge commits could not be counted.");
      if (merges > 0) throw new ForeignHistoryError("merge", `The CLI's commits after the recorded tip include ${merges} merge commit(s).`);
      await this.git(workspace.path, ["update-ref", workspace.branch, recordedTip, head]);
      return { replacedCommits: count, head: recordedTip };
    });
  }

  /**
   * CW5 (CLI workers plan §3.7): checked before a CLI is launched in the worktree. A worktree an earlier CLI left
   * detached, on another branch or in an unsettled operation would be refused at the collect anyway, so no CLI is
   * started in it; the worktree is left as it is, the CLI's files included.
   */
  async assertOnTaskBranch(workspace: TaskWorkspace): Promise<void> {
    await this.serialized(async () => {
      if (workspace.runId !== this.runId) throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
      await this.assertOnTaskBranchUnlocked(workspace);
    });
  }

  private async assertOnTaskBranchUnlocked(workspace: TaskWorkspace): Promise<void> {
    await this.assertWorkspaceTaskOwner(workspace, workspace.taskId);
    // One rev-parse for the toplevel and every operation's metadata path (it prints one line each, in order), and one
    // symbolic-ref: this runs before every CLI launch and again at its collect.
    const names = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"] as const;
    const [paths, branch] = await Promise.all([
      this.git(workspace.path, ["rev-parse", "--show-toplevel", ...names.flatMap((name) => ["--git-path", name])]),
      this.git(workspace.path, ["symbolic-ref", "--quiet", "HEAD"], true),
    ]);
    const lines = paths.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length !== names.length + 1) throw new Error(`Path ${workspace.path} could not be inspected as a task worktree.`);
    if (!samePath(lines[0]!, workspace.path)) throw new Error(`Path ${workspace.path} is not the expected task worktree.`);
    for (const [index, name] of names.entries()) {
      if (await pathExists(resolve(workspace.path, lines[index + 1]!))) {
        throw new ForeignHistoryError("unsettled", `The worktree has an unsettled Git operation (${name}).`);
      }
    }
    // Exit 1 is a detached HEAD; anything else is Git's own failure, thrown as Git's.
    if (branch.exitCode === 1) throw new ForeignHistoryError("detached", "HEAD is detached from the task branch.");
    if (branch.exitCode !== 0) throw new GitCommandError("command_failed", `git symbolic-ref --quiet HEAD failed: ${branch.stderr.trim()}`, branch);
    if (branch.stdout.trim() !== workspace.branch) {
      throw new ForeignHistoryError("other_branch", `HEAD is on ${branch.stdout.trim()}, not the task branch.`);
    }
  }

  /**
   * CWD-7 (CW5): `docs/project/**` is the Architect's. Every change a CLI made there, tracked or not, is put back as
   * it is at the workspace's baseline, and the paths that changed are returned for the attempt's concern.
   */
  async restoreProjectDocs(workspace: TaskWorkspace): Promise<string[]> {
    return await this.serialized(async () => {
      if (workspace.runId !== this.runId) throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
      await this.assertOwnedWorkspace(workspace);
      const spec = ":(literal)docs/project";
      const [changed, untracked] = await Promise.all([
        this.git(workspace.path, ["diff", "--name-only", "-z", "--no-renames", workspace.baselineRevision, "--", spec]),
        this.git(workspace.path, ["ls-files", "--others", "--exclude-standard", "-z", "--", spec]),
      ]);
      const staged = await this.git(workspace.path, ["diff", "--cached", "--name-only", "-z", "--no-renames", workspace.baselineRevision, "--", spec]);
      const paths = [...new Set([...changed.stdout, ...staged.stdout, ...untracked.stdout].join("").split("\0").filter(Boolean))].sort();
      if (paths.length === 0) return [];
      // Only commands the Runner Git policy allows (git-execution-policy.ts, git-run-context.ts MECHANICAL): the index
      // back to the baseline (an added path leaves it), then the baseline's files back into the worktree, then the
      // paths now untracked removed. A baseline without docs/project has nothing to check out.
      await this.git(workspace.path, ["reset", "-q", workspace.baselineRevision, "--", spec]);
      const inBaseline = await this.git(workspace.path, ["ls-tree", "-z", "--name-only", workspace.baselineRevision, "--", spec]);
      if (inBaseline.stdout.length > 0) await this.git(workspace.path, ["checkout", workspace.baselineRevision, "--", spec]);
      await this.git(workspace.path, ["clean", "-f", "-d", "-q", "--", spec]);
      const [worktree, index, extra] = await Promise.all([
        this.git(workspace.path, ["diff", "--quiet", workspace.baselineRevision, "--", spec], true),
        this.git(workspace.path, ["diff", "--cached", "--quiet", workspace.baselineRevision, "--", spec], true),
        this.git(workspace.path, ["ls-files", "--others", "--exclude-standard", "-z", "--", spec]),
      ]);
      if (worktree.exitCode !== 0 || index.exitCode !== 0 || extra.stdout.length > 0) {
        throw new Error("docs/project could not be restored to the baseline.");
      }
      return paths;
    });
  }

  /** CW5: the task worktree's HEAD commit id: the branch tip recorded before a CLI runs (§3.7). */
  async workspaceHead(workspace: TaskWorkspace): Promise<string> {
    if (workspace.runId !== this.runId) throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
    const head = await this.head(workspace.path);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error(`Task workspace ${workspace.workspaceId} has no readable HEAD.`);
    return head;
  }

  /**
   * CW5 (CLI workers plan §3.7): the tip a CLI run is measured against, from what the Runner knows, never from HEAD:
   * the Runner's own last commit on this worktree for its baseline, or the baseline. A CLI commit an earlier attempt
   * left (it never reached Collect) is after this tip, so the next Collect undoes it too.
   */
  async runnerTip(workspace: TaskWorkspace): Promise<string> {
    if (workspace.runId !== this.runId) throw new Error(`Task workspace ${workspace.workspaceId} belongs to another run.`);
    return await this.serialized(async () => {
      await this.loadWorkspaceOwners();
      const recorded = this.findWorkspaceOwner(workspace.path)?.owner.runnerTip;
      return recorded && recorded.baselineRevision === workspace.baselineRevision && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(recorded.revision)
        ? recorded.revision
        : workspace.baselineRevision;
    });
  }

  /** CW5: the project folder's HEAD, index and status, compared before and after a CLI attempt (§3.5 step 6). */
  async projectFolderState(): Promise<ProjectFolderState> {
    // Read only: the listings of a large repository go well past Git's default 4 MiB capture (the limit
    // inspectSubmissionTree uses), and status takes no optional index lock, so it never writes to the user's repository.
    // A listing past even that limit is thrown whatever allowFailure says: read as a failed read, "unknown", which the
    // before/after comparison skips, so an attempt never fails on the size of the user's repository.
    const read = async (args: readonly string[], env?: Readonly<Record<string, string>>) => {
      try {
        return await this.execute({ cwd: this.repositoryRoot, args, allowFailure: true, maxOutputBytes: PROJECT_STATE_MAX_OUTPUT_BYTES, ...(env ? { env } : {}) });
      } catch (error) {
        if (error instanceof GitCommandError && error.code === "output_limit") return { exitCode: -1, stdout: "", stderr: "" };
        throw error;
      }
    };
    // Every read settles before this returns or throws: no Git call on the user's project outlives it.
    const settled = await Promise.allSettled([
      read(["rev-parse", "HEAD"]),
      read(["ls-files", "--stage", "-z"]),
      read(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { GIT_OPTIONAL_LOCKS: "0" }),
    ]);
    const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
    if (failed) throw failed.reason;
    const [head, index, status] = settled.map((entry) => (entry as PromiseFulfilledResult<Awaited<ReturnType<typeof read>>>).value) as [
      Awaited<ReturnType<typeof read>>, Awaited<ReturnType<typeof read>>, Awaited<ReturnType<typeof read>>];
    const digest = (text: string, exitCode: number) => exitCode === 0 ? createHash("sha256").update(text).digest("hex") : "unknown";
    return {
      head: head.exitCode === 0 ? head.stdout.trim() : "unknown",
      index: digest(index.stdout, index.exitCode),
      status: digest(status.stdout, status.exitCode),
    };
  }

  /**
   * Reclaims verified dead task worktree directories mid-run (accepted/cancelled tasks and
   * superseded earlier attempts) while keeping every task branch ref (`refs/heads/aiboard/...`)
   * and exclusive ownership entry (`active: false`) intact until run-end `cleanup()`.
   * Fail-closed per worktree: any unowned, symlinked, detached, or unexpectedly associated
   * worktree is left untouched and reported in `skipped`.
   */
  async reclaimTaskWorkspaces(
    input: ReclaimTaskWorkspacesInput,
  ): Promise<ReclaimTaskWorkspacesResult> {
    return await this.serialized(async () => {
      await this.loadWorkspaceOwners();
      const retainKeys = new Set<string>();
      for (const path of input.retainPaths) {
        if (!path) continue;
        retainKeys.add(normalizePathKey(path));
        const canonical = await realpath(path).catch(() => undefined);
        if (canonical) retainKeys.add(normalizePathKey(canonical));
      }
      const protectedTasks = input.protectedTaskIds ?? new Set<string>();
      const supersededTasks = input.supersededTaskIds ?? new Set<string>();
      const retainedOwnerPaths = new Set<string>();
      const retainedActiveTaskIds = new Set<string>();
      for (const [ownerPath, owner] of this.workspaceOwners.entries()) {
        if (owner.runId !== this.runId || owner.active === false) continue;
        let isRetained = retainKeys.has(normalizePathKey(ownerPath));
        if (!isRetained && retainKeys.size > 0) {
          const canonicalOwner = await realpath(ownerPath).catch(() => undefined);
          if (canonicalOwner && retainKeys.has(normalizePathKey(canonicalOwner))) {
            isRetained = true;
          }
        }
        if (isRetained) {
          retainedOwnerPaths.add(ownerPath);
          retainedActiveTaskIds.add(owner.taskId);
        }
      }
      const candidates: Array<{ readonly ownerPath: string; readonly owner: TaskWorkspaceOwner }> = [];
      for (const [ownerPath, owner] of this.workspaceOwners.entries()) {
        if (owner.runId !== this.runId || owner.active === false) continue;
        if (protectedTasks.has(owner.taskId)) continue;
        if (retainedOwnerPaths.has(ownerPath)) continue;
        const reclaimableAll = input.reclaimableTaskIds.has(owner.taskId);
        // Fail closed for supersededTasks: only reclaim earlier attempts when retainPaths
        // actually matched at least one active worktree owned by the same task.
        const reclaimableSuperseded =
          supersededTasks.has(owner.taskId) && retainedActiveTaskIds.has(owner.taskId);
        if (!reclaimableAll && !reclaimableSuperseded) {
          continue;
        }
        candidates.push({ ownerPath, owner });
      }
      if (candidates.length === 0) {
        return { reclaimedPaths: [], skipped: [] };
      }

      const branchPrefix = `refs/heads/aiboard/${this.runSegment}/tasks/`;
      const [refsResult, listResult] = await Promise.all([
        this.git(this.repositoryRoot, [
          "for-each-ref",
          "--format=%(refname)",
          branchPrefix,
        ]),
        this.git(this.repositoryRoot, [
          "worktree",
          "list",
          "--porcelain",
          "-z",
        ]),
      ]);
      const branchByPathKey = new Map<string, { readonly branch: string; readonly segment: string; readonly ownedPath: string }>();
      for (const branch of refsResult.stdout.split(/\r?\n/).filter(Boolean)) {
        const segment = branch.slice(branchPrefix.length);
        if (
          !branch.startsWith(branchPrefix) ||
          !segment ||
          segment.includes("/") ||
          !/^[a-z0-9-]+-[0-9a-f]{10}$/.test(segment)
        ) {
          continue;
        }
        const ownedPath = this.ownedWorkspacePath(segment);
        branchByPathKey.set(normalizePathKey(ownedPath), { branch, segment, ownedPath });
      }
      const associations = parseWorktreeAssociations(listResult.stdout);
      const reclaimedPaths: string[] = [];
      const skipped: Array<{ readonly path: string; readonly reason: string }> = [];
      const removedRecords: Array<{ readonly ownerPath: string; readonly owner: TaskWorkspaceOwner; readonly branch: string; readonly ownedPath: string }> = [];
      let ownersDirty = false;

      for (const { ownerPath, owner } of candidates) {
        const entry = branchByPathKey.get(normalizePathKey(ownerPath));
        if (!entry || !samePath(ownerPath, entry.ownedPath)) {
          skipped.push({ path: ownerPath, reason: "Worktree has no matching owned task branch." });
          continue;
        }
        const workspace: TaskWorkspace = {
          runId: this.runId,
          taskId: owner.taskId,
          workspaceId: owner.workspaceId,
          path: entry.ownedPath,
          branch: entry.branch,
          baselineRevision: this.baselineRevision,
        };
        try {
          const branchRevision = (
            await this.git(this.repositoryRoot, ["rev-parse", "--verify", entry.branch])
          ).stdout.trim();
          const ancestry = await this.git(
            this.repositoryRoot,
            ["merge-base", "--is-ancestor", this.baselineRevision, branchRevision],
            true,
          );
          if (ancestry.exitCode !== 0) {
            skipped.push({ path: workspace.path, reason: `Task branch ${entry.branch} escaped its run baseline.` });
            continue;
          }
          const descriptorExists = await pathExists(workspace.path);
          const associationState = classifyOwnedWorktreeAssociations(
            associations,
            entry.branch,
            workspace.path,
          );
          if (!descriptorExists) {
            if (associationState === "none") {
              const { reclaiming: _cleared, ...rest } = owner;
              this.workspaceOwners.set(ownerPath, { ...rest, active: false });
              ownersDirty = true;
              reclaimedPaths.push(ownerPath);
            } else {
              skipped.push({ path: ownerPath, reason: `Missing task worktree still has association state ${associationState}.` });
            }
            continue;
          }
          const stats = await lstat(workspace.path);
          if (stats.isSymbolicLink() || !stats.isDirectory()) {
            skipped.push({ path: workspace.path, reason: "Task worktree path is not a real directory." });
            continue;
          }
          if (associationState !== "exact") {
            skipped.push({ path: workspace.path, reason: `Task branch ${entry.branch} has unexpected worktree association (${associationState}).` });
            continue;
          }
          const interruptedReclaim =
            owner.reclaiming === true &&
            !(await pathExists(resolve(workspace.path, ".git")));
          if (interruptedReclaim) {
            await this.assertWorkspaceTaskOwner(workspace, workspace.taskId);
            await this.assertCanonicalOwnedWorktreePath(workspace.path, entry.segment);
            await rm(workspace.path, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 100,
            });
          } else {
            await this.assertOwnedWorkspace(workspace);
            if (!owner.reclaiming) {
              this.workspaceOwners.set(ownerPath, { ...owner, reclaiming: true });
              await this.saveWorkspaceOwners();
            }
            await this.removeOwnedWorktreeDirectory(workspace, entry.segment);
          }
          if (await pathExists(workspace.path)) {
            skipped.push({ path: workspace.path, reason: "Task worktree directory remained on disk after removal." });
            continue;
          }
          removedRecords.push({ ownerPath, owner, branch: entry.branch, ownedPath: workspace.path });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          skipped.push({ path: workspace.path, reason: message });
        }
      }

      if (removedRecords.length > 0) {
        await this.git(this.repositoryRoot, ["worktree", "prune", "--expire", "now"]);
        const remainingAssociations = parseWorktreeAssociations(
          (
            await this.git(this.repositoryRoot, [
              "worktree",
              "list",
              "--porcelain",
              "-z",
            ])
          ).stdout,
        );
        for (const record of removedRecords) {
          if (
            classifyOwnedWorktreeAssociations(
              remainingAssociations,
              record.branch,
              record.ownedPath,
            ) === "none"
          ) {
            const { reclaiming: _cleared, ...rest } = record.owner;
            this.workspaceOwners.set(record.ownerPath, { ...rest, active: false });
            ownersDirty = true;
            reclaimedPaths.push(record.ownerPath);
          } else {
            skipped.push({
              path: record.ownerPath,
              reason: `Task branch ${record.branch} still has an unexpected worktree association after removal.`,
            });
          }
        }
      }

      if (ownersDirty) {
        await this.saveWorkspaceOwners();
      }
      return { reclaimedPaths, skipped };
    });
  }

  async cleanup(): Promise<void> {
    await this.serialized(async () => {
      const branchPrefix = `refs/heads/aiboard/${this.runSegment}/tasks/`;
      const refs = await this.git(this.repositoryRoot, [
        "for-each-ref",
        "--format=%(refname)",
        branchPrefix,
      ]);
      for (const branch of refs.stdout.split(/\r?\n/).filter(Boolean)) {
        const workspaceSegment = branch.slice(branchPrefix.length);
        if (
          !branch.startsWith(branchPrefix) ||
          !workspaceSegment ||
          workspaceSegment.includes("/") ||
          !/^[a-z0-9-]+-[0-9a-f]{10}$/.test(workspaceSegment)
        ) {
          throw new Error(`Task branch ${branch} has unexpected ownership metadata.`);
        }
        await this.loadWorkspaceOwners();
        const owner = this.findWorkspaceOwner(this.ownedWorkspacePath(workspaceSegment))?.owner;
        const workspace: TaskWorkspace = {
          runId: this.runId,
          taskId: owner?.taskId ?? workspaceSegment,
          workspaceId: owner?.workspaceId ?? workspaceSegment,
          path: this.ownedWorkspacePath(workspaceSegment),
          branch,
          baselineRevision: this.baselineRevision,
        };
        const branchRevision = (
          await this.git(this.repositoryRoot, ["rev-parse", "--verify", branch])
        ).stdout.trim();
        const ancestry = await this.git(
          this.repositoryRoot,
          ["merge-base", "--is-ancestor", this.baselineRevision, branchRevision],
          true
        );
        if (ancestry.exitCode !== 0) {
          throw new Error(`Task branch ${branch} escaped its run baseline.`);
        }
        const descriptorExists = await pathExists(workspace.path);
        let associations = parseWorktreeAssociations(
          (
            await this.git(this.repositoryRoot, [
              "worktree",
              "list",
              "--porcelain",
              "-z",
            ])
          ).stdout
        );
        const associationState = classifyOwnedWorktreeAssociations(
          associations,
          branch,
          workspace.path
        );
        const descriptorIsEmpty =
          descriptorExists && (await isEmptyDirectory(workspace.path));
        let recoveredInvalidWorkspace = false;
        if (
          associationState !== "unexpected" &&
          (!descriptorExists || descriptorIsEmpty)
        ) {
          if (descriptorExists) {
            await rmdir(workspace.path);
          }
          await this.git(this.repositoryRoot, [
            "worktree",
            "prune",
            "--expire",
            "now",
          ]);
          recoveredInvalidWorkspace = true;
          associations = parseWorktreeAssociations(
            (
              await this.git(this.repositoryRoot, [
                "worktree",
                "list",
                "--porcelain",
                "-z",
              ])
            ).stdout
          );
          if (
            classifyOwnedWorktreeAssociations(
              associations,
              branch,
              workspace.path
            ) !== "none"
          ) {
            throw new Error(`Task branch ${branch} still has an unexpected worktree path.`);
          }
        } else if (
          descriptorExists &&
          owner?.reclaiming === true &&
          associationState === "exact" &&
          !(await pathExists(resolve(workspace.path, ".git")))
        ) {
          // Recover from an interrupted Runner-initiated `reclaimTaskWorkspaces` removal
          // that already deleted `.git` inside a canonically verified owned worktree while
          // its exact association remains. Externally replaced directories lack `reclaiming: true`
          // and continue to fail closed in `assertOwnedWorkspace`.
          await this.assertWorkspaceTaskOwner(workspace, workspace.taskId);
          await this.assertCanonicalOwnedWorktreePath(workspace.path, workspaceSegment);
          await rm(workspace.path, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 100,
          });
          await this.git(this.repositoryRoot, [
            "worktree",
            "prune",
            "--expire",
            "now",
          ]);
          recoveredInvalidWorkspace = true;
        } else if (descriptorExists) {
          await this.assertOwnedWorkspace(workspace);
          if (associationState !== "exact") {
            throw new Error(`Task branch ${branch} has an unexpected worktree path.`);
          }
        } else {
          throw new Error(`Task branch ${branch} has an unexpected worktree path.`);
        }
        if (descriptorExists && !recoveredInvalidWorkspace) {
          await this.removeOwnedWorktreeDirectory(workspace, workspaceSegment);
        }
        const remainingAssociations = parseWorktreeAssociations(
          (
            await this.git(this.repositoryRoot, [
              "worktree",
              "list",
              "--porcelain",
              "-z",
            ])
          ).stdout
        );
        if (
          classifyOwnedWorktreeAssociations(
            remainingAssociations,
            branch,
            workspace.path
          ) !== "none"
        ) {
          throw new Error(`Task branch ${branch} still has an unexpected worktree path.`);
        }
        await this.git(this.repositoryRoot, [
          "update-ref",
          "-d",
          branch,
          branchRevision,
        ]);
      }
      await this.git(this.repositoryRoot, ["worktree", "prune", "--expire", "now"]);
      if (await pathExists(this.workspaceRoot)) {
        await this.beforeWorkspaceRootRemoval?.(this.workspaceRoot);
        await rmdir(this.workspaceRoot);
      }
      this.workspaceOwners.clear();
      if (await pathExists(this.ownershipPath)) {
        await writeFile(this.ownershipPath, "{}\n", "utf8");
      }
    });
  }

  private async commitWorkspaceUnlocked(
    workspace: TaskWorkspace,
    summary: string,
    inspectCandidate?: (revision: string) => Promise<void>,
  ): Promise<TaskCommit> {
      if (inspectCandidate) {
        for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
          const metadata = (await this.git(workspace.path, ["rev-parse", "--git-path", name])).stdout.trim();
          if (await pathExists(resolve(workspace.path, metadata))) throw new Error("Guarded submission requires a settled Git operation.");
        }
      }
      // Rebuild the worktree index from HEAD under the Runner's isolated Git policy before
      // checking for changes. Checking `git status` first can miss CRLF files whose `.git/index`
      // or HEAD blob was created under ambient `core.autocrlf=true` on Windows, causing
      // `submit_task` to return HEAD while `captureWorkingTreeIdentity` hashes the raw disk bytes
      // into a different tree (falsely marking fresh evidence stale).
      await this.git(workspace.path, ["read-tree", "HEAD"]);
      await this.git(workspace.path, ["add", "-A"]);
      const staged = await this.git(
        workspace.path,
        ["diff", "--cached", "--quiet"],
        true
      );
      if (staged.exitCode === 0) {
        const head = await this.head(workspace.path);
        await inspectCandidate?.(head);
        if (inspectCandidate) await this.assertGuardedParent(workspace, head);
        if (head === workspace.baselineRevision) {
          throw new NoTaskChangesError(workspace.taskId);
        }
        return await this.taskCommit(workspace, head);
      }
      if (staged.exitCode !== 1) {
        throw new Error(`Could not inspect staged task changes: ${staged.stderr}`);
      }
      const subject = summary.trim();
      if (!subject) throw new Error("Task commit summary is required.");
      if (inspectCandidate) {
        // The guard and commit consume the same immutable tree, even if the
        // index changes while the asynchronous inspection is in progress.
        const previousHead = await this.head(workspace.path);
        const tree = (await this.git(workspace.path, ["write-tree"])).stdout.trim();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previousHead) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw new Error("Guarded task tree identity is invalid.");
        await inspectCandidate(tree);
        await this.assertGuardedParent(workspace, previousHead);
        const committed = await this.execute({ cwd: workspace.path,
          args: ["commit-tree", tree, "-p", previousHead, "-m", subject, "-m", `AIBoard-Run: ${this.runId}\nAIBoard-Task: ${workspace.taskId}`], env: RUNNER_IDENTITY });
        if (committed.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(committed.stdout.trim())) throw new Error("Guarded task commit could not be created.");
        const revision = committed.stdout.trim();
        await this.git(workspace.path, ["update-ref", workspace.branch, revision, previousHead]);
        await this.recordRunnerTip(workspace, revision);
        return await this.taskCommit(workspace, revision);
      }
      await this.execute({
        cwd: workspace.path,
        args: [
          "commit",
          "-m",
          subject,
          "-m",
          `AIBoard-Run: ${this.runId}\nAIBoard-Task: ${workspace.taskId}`,
        ],
        env: RUNNER_IDENTITY,
      });
      const revision = await this.head(workspace.path);
      await this.recordRunnerTip(workspace, revision);
      return await this.taskCommit(workspace, revision);
  }

  private async assertGuardedParent(workspace: TaskWorkspace, previousHead: string): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previousHead)) throw new Error("Guarded task parent identity is invalid.");
    await this.assertOwnedWorkspace(workspace);
    if ((await this.head(workspace.path)) !== previousHead) throw new Error("Guarded task parent changed during inspection.");
    await this.git(workspace.path, ["merge-base", "--is-ancestor", workspace.baselineRevision, previousHead]);
  }

  private async ensureWorkspace(taskId: string): Promise<TaskWorkspace> {
    const descriptor = this.describe(taskId, taskId, this.baselineRevision);
    if (!(await pathExists(descriptor.path))) {
      throw new Error(`Task workspace ${taskId} has not been created.`);
    }
    await this.assertOwnedWorkspace(descriptor);
    return descriptor;
  }

  private describe(
    taskId: string,
    workspaceId: string,
    baselineRevision: string
  ): TaskWorkspace {
    const workspaceSegment = safeName(workspaceId);
    const path = this.ownedWorkspacePath(workspaceSegment);
    return {
      runId: this.runId,
      taskId,
      workspaceId,
      path,
      branch: `refs/heads/aiboard/${this.runSegment}/tasks/${workspaceSegment}`,
      baselineRevision,
    };
  }

  private ownedWorkspacePath(workspaceSegment: string): string {
    const path = resolve(this.workspaceRoot, workspaceSegment);
    const traversal = relative(this.workspaceRoot, path);
    if (
      traversal.startsWith("..") ||
      traversal === "" ||
      traversal.includes("/") ||
      traversal.includes("\\")
    ) {
      throw new Error(`Workspace segment ${workspaceSegment} produced an invalid path.`);
    }
    return path;
  }

  private async loadWorkspaceOwners(): Promise<void> {
    let serialized: string;
    try {
      serialized = await readFile(this.ownershipPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.workspaceOwners.clear();
        return;
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(serialized);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Workspace ownership ledger ${this.ownershipPath} is corrupt.`);
    }
    const value = parsed as Record<string, TaskWorkspaceOwner>;
    this.workspaceOwners.clear();
    for (const [path, owner] of Object.entries(value)) {
      this.workspaceOwners.set(path, owner);
    }
  }

  private async saveWorkspaceOwners(): Promise<void> {
    await mkdir(resolve(this.ownershipPath, ".."), { recursive: true });
    const value = Object.fromEntries(this.workspaceOwners);
    const temporary = `${this.ownershipPath}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporary, this.ownershipPath);
  }

  private findWorkspaceOwner(
    workspacePath: string,
  ): { readonly key: string; readonly owner: TaskWorkspaceOwner } | undefined {
    const exact = this.workspaceOwners.get(workspacePath);
    if (exact) return { key: workspacePath, owner: exact };
    if (process.platform === "win32") {
      for (const [key, owner] of this.workspaceOwners.entries()) {
        if (samePath(key, workspacePath)) {
          return { key, owner };
        }
      }
    }
    return undefined;
  }

  private async setWorkspaceTaskOwner(
    workspace: TaskWorkspace,
    taskId: string,
  ): Promise<void> {
    await this.loadWorkspaceOwners();
    const matched = this.findWorkspaceOwner(workspace.path);
    const existing = matched?.owner;
    if (existing && existing.taskId !== taskId) {
      throw new Error(
        `Workspace ${workspace.path} is owned by task ${existing.taskId}; no two writers share one worktree.`,
      );
    }
    this.workspaceOwners.set(matched?.key ?? workspace.path, {
      runId: this.runId,
      taskId,
      workspaceId: workspace.workspaceId,
      active: true,
      ...(existing?.runnerTip ? { runnerTip: existing.runnerTip } : {}),
    });
    await this.saveWorkspaceOwners();
  }

  /** CW5: records a commit the Runner itself made as the worktree's branch tip, for the CLI's next recorded tip. */
  private async recordRunnerTip(workspace: TaskWorkspace, revision: string): Promise<void> {
    await this.loadWorkspaceOwners();
    const matched = this.findWorkspaceOwner(workspace.path);
    if (!matched) return;
    this.workspaceOwners.set(matched.key, { ...matched.owner, runnerTip: { baselineRevision: workspace.baselineRevision, revision } });
    await this.saveWorkspaceOwners();
  }

  /** CW5: forgets the Runner's tip when the worktree starts on a new branch at its baseline. */
  private async clearRunnerTip(workspace: TaskWorkspace): Promise<void> {
    await this.loadWorkspaceOwners();
    const matched = this.findWorkspaceOwner(workspace.path);
    if (!matched?.owner.runnerTip) return;
    const { runnerTip: _dropped, ...rest } = matched.owner;
    this.workspaceOwners.set(matched.key, rest);
    await this.saveWorkspaceOwners();
  }

  private async assertWorkspaceTaskOwner(
    workspace: TaskWorkspace,
    taskId: string,
  ): Promise<void> {
    await this.loadWorkspaceOwners();
    const owner = this.findWorkspaceOwner(workspace.path)?.owner;
    if (!owner) return;
    if (owner.taskId !== taskId || owner.runId !== this.runId) {
      throw new Error(
        `Workspace ${workspace.path} is owned by task ${owner.taskId}; no two writers share one worktree.`,
      );
    }
  }

  /**
   * Recovers an unowned pre-assignment task worktree left behind by a timed-out or
   * interrupted `git worktree add` when the run's integration tip advanced before
   * resume (for example, a pause handoff snapshot committed on top of the old
   * baseline). Fast-forwards strictly when the worktree is canonical, exact, clean,
   * settled, within the run's baseline lineage, and a strict ancestor of the new
   * baseline; otherwise leaves it untouched so `assertOwnedWorkspace` fails closed.
   */
  private async advanceUnownedPreAssignmentWorktree(descriptor: TaskWorkspace): Promise<void> {
    if (!descriptor.baselineRevision || descriptor.baselineRevision.startsWith("-")) return;
    const workspaceSegment = safeName(descriptor.workspaceId);
    try {
      await this.assertCanonicalOwnedWorktreePath(descriptor.path, workspaceSegment);
    } catch {
      return;
    }
    const unsettledNames = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"] as const;
    const [paths, branch, headResult, targetResult, listResult] = await Promise.all([
      this.git(descriptor.path, ["rev-parse", "--show-toplevel", ...unsettledNames.flatMap((name) => ["--git-path", name])], true),
      this.git(descriptor.path, ["symbolic-ref", "--quiet", "HEAD"], true),
      this.git(descriptor.path, ["rev-parse", "--verify", "HEAD^{commit}"], true),
      this.git(this.repositoryRoot, ["rev-parse", "--verify", `${descriptor.baselineRevision}^{commit}`], true),
      this.git(this.repositoryRoot, ["worktree", "list", "--porcelain", "-z"], true),
    ]);
    if (paths.exitCode !== 0 || branch.exitCode !== 0 || headResult.exitCode !== 0 || targetResult.exitCode !== 0 || listResult.exitCode !== 0) {
      return;
    }
    const lines = paths.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length !== unsettledNames.length + 1 || !samePath(lines[0]!, descriptor.path)) return;
    if (branch.stdout.trim() !== descriptor.branch) return;
    for (let index = 0; index < unsettledNames.length; index += 1) {
      if (await pathExists(resolve(descriptor.path, lines[index + 1]!))) return;
    }
    const associations = parseWorktreeAssociations(listResult.stdout);
    if (classifyOwnedWorktreeAssociations(associations, descriptor.branch, descriptor.path) !== "exact") return;
    const head = headResult.stdout.trim();
    const target = targetResult.stdout.trim();
    if (!isCommitSha(head) || !isCommitSha(target) || head === target) return;
    const [alreadyAtOrAhead, withinRunBaseline, strictBehindTarget, status] = await Promise.all([
      this.git(descriptor.path, ["merge-base", "--is-ancestor", target, head], true),
      this.git(descriptor.path, ["merge-base", "--is-ancestor", this.baselineRevision, head], true),
      this.git(descriptor.path, ["merge-base", "--is-ancestor", head, target], true),
      this.execute({
        cwd: descriptor.path,
        args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        allowFailure: true,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      }),
    ]);
    if (alreadyAtOrAhead.exitCode === 0) return;
    if (withinRunBaseline.exitCode !== 0 || strictBehindTarget.exitCode !== 0) return;
    if (status.exitCode !== 0 || status.stdout.length !== 0) return;
    await this.git(descriptor.path, ["merge", "--ff-only", "--no-edit", target]);
    await this.clearRunnerTip(descriptor);
  }

  /**
   * Counterpart to `advanceUnownedPreAssignmentWorktree` when an interrupted
   * `git worktree add` created the task branch ref before the worktree directory
   * existed and the integration tip advanced prior to resume.
   */
  private async advanceUnownedPreAssignmentBranch(descriptor: TaskWorkspace): Promise<void> {
    if (!descriptor.baselineRevision || descriptor.baselineRevision.startsWith("-")) return;
    const [branchHeadResult, targetResult, listResult] = await Promise.all([
      this.git(this.repositoryRoot, ["rev-parse", "--verify", `${descriptor.branch}^{commit}`], true),
      this.git(this.repositoryRoot, ["rev-parse", "--verify", `${descriptor.baselineRevision}^{commit}`], true),
      this.git(this.repositoryRoot, ["worktree", "list", "--porcelain", "-z"], true),
    ]);
    if (branchHeadResult.exitCode !== 0 || targetResult.exitCode !== 0 || listResult.exitCode !== 0) return;
    const associations = parseWorktreeAssociations(listResult.stdout);
    if (classifyOwnedWorktreeAssociations(associations, descriptor.branch, descriptor.path) !== "none") return;
    const branchHead = branchHeadResult.stdout.trim();
    const target = targetResult.stdout.trim();
    if (!isCommitSha(branchHead) || !isCommitSha(target) || branchHead === target) return;
    const [alreadyAtOrAhead, withinRunBaseline, strictBehindTarget] = await Promise.all([
      this.git(this.repositoryRoot, ["merge-base", "--is-ancestor", target, branchHead], true),
      this.git(this.repositoryRoot, ["merge-base", "--is-ancestor", this.baselineRevision, branchHead], true),
      this.git(this.repositoryRoot, ["merge-base", "--is-ancestor", branchHead, target], true),
    ]);
    if (alreadyAtOrAhead.exitCode === 0) return;
    if (withinRunBaseline.exitCode !== 0 || strictBehindTarget.exitCode !== 0) return;
    await this.git(this.repositoryRoot, ["update-ref", descriptor.branch, target, branchHead]);
    await this.clearRunnerTip(descriptor);
  }

  private async assertOwnedWorkspace(
    workspace: TaskWorkspace,
    allowUnownedCreation = false,
  ): Promise<void> {
    const [root, branch, ancestry] = await Promise.all([
      this.git(workspace.path, ["rev-parse", "--show-toplevel"]),
      this.git(workspace.path, ["symbolic-ref", "--quiet", "HEAD"], true),
      this.git(
        workspace.path,
        ["merge-base", "--is-ancestor", workspace.baselineRevision, "HEAD"],
        true
      ),
    ]);
    if (!allowUnownedCreation) {
      await this.assertWorkspaceTaskOwner(workspace, workspace.taskId);
    }
    if (!samePath(root.stdout.trim(), workspace.path)) {
      throw new Error(`Path ${workspace.path} is not the expected task worktree.`);
    }
    // Refused as before, typed so the CLI worker's driver can give the coded cli_history_rewritten:<kind> (§3.7) when
    // a CLI left the worktree off its branch; an API worker gets the same throw.
    // `symbolic-ref --quiet` exits 1 only for a detached HEAD; anything else (128: a broken repository, a missing
    // worktree) is Git's failure, thrown as it was before the detached case was typed.
    if (branch.exitCode === 1) {
      throw new ForeignHistoryError("detached", `Task workspace ${workspace.taskId} has a detached HEAD, not its task branch.`);
    }
    if (branch.exitCode !== 0) {
      throw new GitCommandError("command_failed", `git symbolic-ref --quiet HEAD failed: ${branch.stderr.trim()}`, branch);
    }
    if (branch.stdout.trim() !== workspace.branch) {
      throw new ForeignHistoryError("other_branch", `Task workspace ${workspace.taskId} is on an unexpected branch.`);
    }
    if (ancestry.exitCode !== 0) {
      throw new Error(`Task workspace ${workspace.taskId} escaped its baseline.`);
    }
  }

  private async taskCommit(
    workspace: TaskWorkspace,
    revision: string
  ): Promise<TaskCommit> {
    const [commits, changedPaths] = await Promise.all([
      this.git(workspace.path, [
        "rev-list",
        "--reverse",
        `${workspace.baselineRevision}..${revision}`,
      ]),
      this.git(workspace.path, [
        "diff",
        "--name-only",
        "-z",
        workspace.baselineRevision,
        revision,
      ]),
    ]);
    return {
      runId: this.runId,
      taskId: workspace.taskId,
      revision,
      baselineRevision: workspace.baselineRevision,
      commits: commits.stdout.split(/\r?\n/).filter(Boolean),
      changedPaths: changedPaths.stdout.split("\0").filter(Boolean),
    };
  }

  private async assertCanonicalOwnedWorktreePath(
    workspacePath: string,
    workspaceSegment: string,
  ): Promise<string> {
    const expectedPath = this.ownedWorkspacePath(workspaceSegment);
    if (!samePath(workspacePath, expectedPath)) {
      throw new Error(`Workspace path ${workspacePath} is outside the run workspace root.`);
    }
    const [rootStats, stats] = await Promise.all([
      lstat(this.workspaceRoot),
      lstat(workspacePath),
    ]);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new Error(`Workspace root ${this.workspaceRoot} is not a real directory.`);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Workspace path ${workspacePath} is not a real directory.`);
    }
    const [canonicalRoot, canonicalParent, canonicalTarget] = await Promise.all([
      realpath(this.workspaceRoot),
      realpath(dirname(workspacePath)),
      realpath(workspacePath),
    ]);
    if (
      !samePath(canonicalParent, canonicalRoot) ||
      !samePath(canonicalTarget, resolve(canonicalRoot, workspaceSegment))
    ) {
      throw new Error(`Workspace path ${workspacePath} escaped its canonical workspace root.`);
    }
    return canonicalTarget;
  }

  /**
   * Removes an already-verified owned task worktree directory while leaving its branch ref intact.
   * Pre-removes top-level `node_modules` inside the verified worktree so large Windows dependency
   * trees do not hit Git's subprocess timeout or Windows junction `Directory not empty` errors.
   */
  private async removeOwnedWorktreeDirectory(
    workspace: TaskWorkspace,
    workspaceSegment: string,
  ): Promise<void> {
    const canonicalWorkspace = await this.assertCanonicalOwnedWorktreePath(
      workspace.path,
      workspaceSegment,
    );
    const nodeModulesPath = resolve(workspace.path, "node_modules");
    const nmStats = await lstat(nodeModulesPath).catch(() => undefined);
    if (nmStats) {
      if (nmStats.isSymbolicLink()) {
        await unlink(nodeModulesPath);
      } else if (nmStats.isDirectory()) {
        const [canonicalNmParent, canonicalNmTarget] = await Promise.all([
          realpath(dirname(nodeModulesPath)),
          realpath(nodeModulesPath),
        ]);
        if (
          samePath(canonicalNmParent, canonicalWorkspace) &&
          samePath(canonicalNmTarget, resolve(canonicalWorkspace, "node_modules"))
        ) {
          await rm(nodeModulesPath, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 100,
          });
        }
      }
    }
    try {
      await this.git(this.repositoryRoot, [
        "worktree",
        "remove",
        "--force",
        workspace.path,
      ]);
    } catch (error) {
      const partialRemoval = !(await pathExists(resolve(workspace.path, ".git")));
      if (
        !partialRemoval &&
        (!(error instanceof Error) || !/failed to delete/i.test(error.message))
      ) {
        throw error;
      }
      // Recover when Git failed mid-removal (e.g. Windows junction-backed nested node_modules
      // or transient file locks after `.git` was already removed) on the canonically verified worktree.
      if (await pathExists(workspace.path)) {
        await this.assertCanonicalOwnedWorktreePath(workspace.path, workspaceSegment);
        await rm(workspace.path, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        });
      }
      await this.git(this.repositoryRoot, ["worktree", "prune", "--expire", "now"]);
    }
  }

  private async head(cwd: string): Promise<string> {
    return (await this.git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  }

  /**
   * Computes the deterministic Runner-owned path and branch for a staged migration worktree
   * without mutating disk, so the prepare journal can be written BEFORE creating any worktree.
   */
  planStagedTaskWorkspace(
    taskId: string,
    workspaceId: string,
  ): { readonly path: string; readonly branch: string } {
    const segment = safeName(workspaceId || taskId);
    const workspacePath = resolve(this.workspaceRoot, segment);
    if (!isStrictlyInside(this.workspaceRoot, workspacePath, false)) {
      throw new Error("Planned staged task workspace path escaped workspaceRoot.");
    }
    return {
      path: workspacePath,
      branch: `refs/heads/aiboard/${this.runSegment}/tasks/${segment}`,
    };
  }

  /**
   * Migrates an in-progress task's uncommitted dirty changes into a brand-new attempt worktree
   * based on `toBaselineRevision`, leaving `fromWorkspacePath` 100% untouched.
   * Refuses pre-existing destination paths or branches (never silently reuses orphaned worktrees).
   * Uses `git diff --binary <expectedFromHead>` + `git apply --3way` for tracked/staged/intent-to-add
   * files and verified byte-for-byte copy for pure untracked files.
   * Optional owner-supplied `resolvedFileOverrides` are strictly scoped to genuine tracked 3-way
   * conflicts: every override must pass exact source-blob SHA-256, target-blob SHA-256,
   * resolved-content SHA-256, conflict-marker refusal, canonical non-symlink path confinement,
   * and an explicit proof that `git apply --3way` actually conflicts on that path.
   * Fails closed and cleans up only the newly staged worktree if any check fails.
   */
  async migrateDirtyTaskWorktreeToBaseline(input: {
    readonly taskId: string;
    readonly fromWorkspacePath: string;
    readonly expectedFromHead: string;
    readonly toWorkspaceId: string;
    readonly toBaselineRevision: string;
    readonly resolvedFileOverrides?: readonly {
      readonly relativePath: string;
      readonly expectedSourceBlobSha256: string;
      readonly expectedTargetBlobSha256: string;
      readonly resolvedContent: string;
      readonly resolvedContentSha256: string;
    }[];
  }): Promise<{
    readonly workspace: TaskWorkspace;
    readonly preservedFiles: readonly string[];
    readonly diffSha256: string;
    readonly resolvedFileOverrides: readonly {
      readonly relativePath: string;
      readonly expectedSourceBlobSha256: string;
      readonly expectedTargetBlobSha256: string;
      readonly resolvedContentSha256: string;
    }[];
  }> {
    if (!isCommitSha(input.expectedFromHead) || !isCommitSha(input.toBaselineRevision)) {
      throw new Error("Worktree migration requires valid commit SHAs.");
    }
    const overrides = [...(input.resolvedFileOverrides ?? [])].sort((left, right) =>
      left.relativePath.localeCompare(right.relativePath),
    );
    if (overrides.length > 20) {
      throw new Error(`Too many conflict overrides for ${input.taskId} (maximum 20).`);
    }
    const seenOverridePaths = new Set<string>();
    for (const override of overrides) {
      if (!isSafeRepoRelativePosixPath(override.relativePath)) {
        throw new Error(`Unsafe override path ${override.relativePath} for ${input.taskId}.`);
      }
      if (seenOverridePaths.has(override.relativePath)) {
        throw new Error(`Duplicate conflict override path ${override.relativePath} for ${input.taskId}.`);
      }
      seenOverridePaths.add(override.relativePath);
      if (
        !isSha256Hex(override.expectedSourceBlobSha256) ||
        !isSha256Hex(override.expectedTargetBlobSha256) ||
        !isSha256Hex(override.resolvedContentSha256)
      ) {
        throw new Error(`Conflict override digests for ${input.taskId}:${override.relativePath} must be valid SHA-256 hex.`);
      }
      const resolvedBytes = Buffer.from(override.resolvedContent, "utf8");
      if (resolvedBytes.byteLength > 512 * 1024) {
        throw new Error(`Conflict override content for ${input.taskId}:${override.relativePath} exceeds 512 KiB.`);
      }
      const actualResolvedSha = createHash("sha256").update(resolvedBytes).digest("hex");
      if (actualResolvedSha !== override.resolvedContentSha256) {
        throw new Error(
          `Conflict override digest mismatch for ${input.taskId}:${override.relativePath}: computed ${actualResolvedSha}, expected ${override.resolvedContentSha256}.`,
        );
      }
      if (override.resolvedContentSha256 === override.expectedTargetBlobSha256) {
        throw new Error(
          `Conflict override for ${input.taskId}:${override.relativePath} matches target verbatim; refusing silent discard of task changes.`,
        );
      }
      if (hasGitConflictMarkers(override.resolvedContent)) {
        throw new Error(
          `Conflict override for ${input.taskId}:${override.relativePath} contains unresolved Git conflict markers.`,
        );
      }
    }

    const planned = this.planStagedTaskWorkspace(input.taskId, input.toWorkspaceId);
    if (await pathExists(planned.path)) {
      throw new Error(
        `Destination migration worktree ${input.toWorkspaceId} already exists at ${planned.path}; refusing to reuse an unverified directory.`,
      );
    }
    const existingBranch = await this.git(
      this.repositoryRoot,
      ["rev-parse", "--verify", planned.branch],
      true,
    );
    if (existingBranch.exitCode === 0) {
      throw new Error(
        `Destination migration branch ${planned.branch} already exists; refusing to reuse an existing branch.`,
      );
    }
    const sourceRoot = await realpath(input.fromWorkspacePath);
    const sourceHead = await this.head(sourceRoot);
    if (sourceHead !== input.expectedFromHead) {
      throw new Error(
        `Source task worktree ${input.taskId} HEAD (${sourceHead}) does not match expected baseline (${input.expectedFromHead}).`,
      );
    }
    const sourceStatus = (
      await this.git(sourceRoot, ["status", "--porcelain=v1", "-z"])
    ).stdout;
    for (const entry of parsePorcelainZ(sourceStatus)) {
      if (isUnmergedPorcelainCode(entry.code)) {
        throw new Error(`Source task worktree ${input.taskId} has unresolved merge conflict at ${entry.path}.`);
      }
    }
    const untrackedRaw = (
      await this.execute({
        cwd: sourceRoot,
        args: ["ls-files", "--others", "--exclude-standard", "-z"],
        maxOutputBytes: PROJECT_STATE_MAX_OUTPUT_BYTES,
      })
    ).stdout;
    const untrackedPaths = untrackedRaw
      .split("\0")
      .filter((entry) => entry.length > 0)
      .sort();
    const untrackedSet = new Set(untrackedPaths);

    // Pre-validate every override against the read-only source worktree BEFORE creating any destination worktree.
    const overridePatches = new Map<string, string>();
    for (const override of overrides) {
      if (untrackedSet.has(override.relativePath)) {
        throw new Error(
          `Conflict override path ${override.relativePath} is untracked in ${input.taskId}; overrides are permitted only for tracked conflicting modifications.`,
        );
      }
      const trackedSource = await this.git(
        sourceRoot,
        ["ls-files", "--error-unmatch", "--", override.relativePath],
        true,
      );
      if (trackedSource.exitCode !== 0) {
        throw new Error(
          `Conflict override path ${override.relativePath} is not tracked in source worktree ${input.taskId}.`,
        );
      }
      const canonicalSrcFile = await assertCanonicalRegularFileInside(
        sourceRoot,
        override.relativePath,
        `source worktree ${input.taskId}`,
      );
      const sourceBytes = await readFile(canonicalSrcFile);
      const actualSourceSha = createHash("sha256").update(sourceBytes).digest("hex");
      if (actualSourceSha !== override.expectedSourceBlobSha256) {
        throw new Error(
          `Conflict override source CAS mismatch for ${input.taskId}:${override.relativePath}: found ${actualSourceSha}, expected ${override.expectedSourceBlobSha256}.`,
        );
      }
      const singleDiff = await this.execute({
        cwd: sourceRoot,
        args: ["diff", "--binary", input.expectedFromHead, "--", override.relativePath],
        maxOutputBytes: PROJECT_STATE_MAX_OUTPUT_BYTES,
      });
      if (singleDiff.stdout.length === 0) {
        throw new Error(
          `Conflict override path ${override.relativePath} has no tracked diff against ${input.expectedFromHead} in ${input.taskId}.`,
        );
      }
      overridePatches.set(override.relativePath, singleDiff.stdout);
    }

    const diffArgs =
      overrides.length === 0
        ? ["diff", "--binary", input.expectedFromHead]
        : [
            "diff",
            "--binary",
            input.expectedFromHead,
            "--",
            ".",
            ...overrides.map((entry) => `:(exclude)${entry.relativePath}`),
          ];
    const diffResult = await this.execute({
      cwd: sourceRoot,
      args: diffArgs,
      maxOutputBytes: PROJECT_STATE_MAX_OUTPUT_BYTES,
    });
    const patchText = diffResult.stdout;

    const digest = createHash("sha256");
    digest.update(patchText, "utf8");

    const workspace = await this.createTaskWorkspace(input.taskId, {
      workspaceId: input.toWorkspaceId,
      baselineRevision: input.toBaselineRevision,
    });
    const destRoot = await realpath(workspace.path);
    const resolvedAudits: Array<{
      readonly relativePath: string;
      readonly expectedSourceBlobSha256: string;
      readonly expectedTargetBlobSha256: string;
      readonly resolvedContentSha256: string;
    }> = [];
    try {
      const patchDir = resolve(this.stateDirectory, "baseline-sync");
      if (overrides.length > 0 || patchText.length > 0) {
        await mkdir(patchDir, { recursive: true });
      }

      // First verify and apply each owner-supplied conflict override strictly on genuine 3-way conflicts.
      for (const override of overrides) {
        const trackedTarget = await this.git(
          destRoot,
          ["ls-files", "--error-unmatch", "--", override.relativePath],
          true,
        );
        if (trackedTarget.exitCode !== 0) {
          throw new Error(
            `Conflict override path ${override.relativePath} is not tracked at target baseline ${input.toBaselineRevision}.`,
          );
        }
        const canonicalTargetFile = await assertCanonicalRegularFileInside(
          destRoot,
          override.relativePath,
          `target worktree ${input.toWorkspaceId}`,
        );
        const targetBytes = await readFile(canonicalTargetFile);
        const actualTargetSha = createHash("sha256").update(targetBytes).digest("hex");
        if (actualTargetSha !== override.expectedTargetBlobSha256) {
          throw new Error(
            `Conflict override target CAS mismatch for ${input.taskId}:${override.relativePath}: found ${actualTargetSha}, expected ${override.expectedTargetBlobSha256}.`,
          );
        }

        // Anti-bypass check: prove that applying this single file's patch with --3way actually conflicts.
        const singlePatchText = overridePatches.get(override.relativePath)!;
        const singlePatchFile = resolve(
          patchDir,
          `conflict-check-${safeName(input.toWorkspaceId)}-${randomUUID()}.patch`,
        );
        if (!isStrictlyInside(patchDir, singlePatchFile, false)) {
          throw new Error("Conflict-check patch path escaped runner state directory.");
        }
        await writeFile(singlePatchFile, singlePatchText, { encoding: "utf8", flag: "wx" });
        let conflicted = false;
        try {
          const checkApplied = await this.git(
            destRoot,
            ["apply", "--3way", "--whitespace=nowarn", singlePatchFile],
            true,
          );
          if (checkApplied.exitCode !== 0) {
            conflicted = true;
          } else {
            const checkStatus = (
              await this.git(destRoot, ["status", "--porcelain=v1", "-z", "--", override.relativePath])
            ).stdout;
            for (const entry of parsePorcelainZ(checkStatus)) {
              if (isUnmergedPorcelainCode(entry.code)) {
                conflicted = true;
                break;
              }
            }
          }
        } finally {
          await rm(singlePatchFile, { force: true }).catch(() => undefined);
        }
        // Always restore target file and index entry cleanly back to HEAD before refusing or writing override.
        await this.git(destRoot, ["checkout", "--force", "HEAD", "--", override.relativePath]);
        const unmergedAfterReset = (
          await this.git(destRoot, ["ls-files", "--unmerged", "--", override.relativePath])
        ).stdout.trim();
        if (unmergedAfterReset.length > 0) {
          throw new Error(`Failed to clear unmerged index state for ${override.relativePath} after conflict check.`);
        }
        if (!conflicted) {
          throw new Error(
            `Refusing conflict override for ${input.taskId}:${override.relativePath}: 3-way patch applied cleanly without conflict; overrides are permitted only for genuine conflicts.`,
          );
        }

        // Re-verify canonical regular non-symlink target before writing resolved content.
        const verifiedWriteTarget = await assertCanonicalRegularFileInside(
          destRoot,
          override.relativePath,
          `target worktree ${input.toWorkspaceId}`,
        );
        const resolvedBytes = Buffer.from(override.resolvedContent, "utf8");
        await writeFile(verifiedWriteTarget, resolvedBytes);
        const postWriteTarget = await assertCanonicalRegularFileInside(
          destRoot,
          override.relativePath,
          `target worktree ${input.toWorkspaceId}`,
        );
        const verifyBytes = await readFile(postWriteTarget);
        const verifySha = createHash("sha256").update(verifyBytes).digest("hex");
        if (verifySha !== override.resolvedContentSha256) {
          throw new Error(`Byte verification mismatch after writing conflict override for ${override.relativePath}.`);
        }
        digest.update(
          `override:${override.relativePath}:${override.expectedSourceBlobSha256}:${override.expectedTargetBlobSha256}:${override.resolvedContentSha256}\n`,
          "utf8",
        );
        resolvedAudits.push({
          relativePath: override.relativePath,
          expectedSourceBlobSha256: override.expectedSourceBlobSha256,
          expectedTargetBlobSha256: override.expectedTargetBlobSha256,
          resolvedContentSha256: override.resolvedContentSha256,
        });
      }

      if (patchText.length > 0) {
        const patchFile = resolve(patchDir, `migrate-${safeName(input.toWorkspaceId)}-${randomUUID()}.patch`);
        if (!isStrictlyInside(patchDir, patchFile, false)) {
          throw new Error("Migration patch path escaped runner state directory.");
        }
        await writeFile(patchFile, patchText, { encoding: "utf8", flag: "wx" });
        try {
          const applied = await this.git(
            destRoot,
            ["apply", "--3way", "--whitespace=nowarn", patchFile],
            true,
          );
          if (applied.exitCode !== 0) {
            throw new Error(
              `Clean 3-way patch reapply failed for ${input.taskId}: ${(applied.stderr || applied.stdout || "unknown error").trim().slice(0, 400)}`,
            );
          }
        } finally {
          await rm(patchFile, { force: true }).catch(() => undefined);
        }
        const postApplyStatus = (
          await this.git(destRoot, ["status", "--porcelain=v1", "-z"])
        ).stdout;
        for (const entry of parsePorcelainZ(postApplyStatus)) {
          if (isUnmergedPorcelainCode(entry.code)) {
            throw new Error(`3-way patch reapply produced unresolved conflict at ${entry.path} for ${input.taskId}.`);
          }
        }
        // Unstage index entries created by --3way fallback without modifying any working tree bytes.
        await this.git(destRoot, ["reset", "--mixed", "HEAD"]);
      }

      for (const relPath of untrackedPaths) {
        if (
          relPath.startsWith("/") ||
          relPath.startsWith("\\") ||
          isAbsolute(relPath) ||
          relPath.split(/[\\/]/).includes("..")
        ) {
          throw new Error(`Unsafe untracked path ${relPath} in task worktree ${input.taskId}.`);
        }
        const srcPath = resolve(sourceRoot, relPath);
        if (!isStrictlyInside(sourceRoot, srcPath, false)) {
          throw new Error(`Untracked source path ${relPath} escaped source worktree.`);
        }
        const srcStat = await lstat(srcPath);
        if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
          throw new Error(`Refusing non-regular untracked entry ${relPath} during task worktree migration.`);
        }
        const canonicalSrc = await realpath(srcPath);
        if (!isStrictlyInside(sourceRoot, canonicalSrc, false)) {
          throw new Error(`Canonical untracked source path ${relPath} escaped source worktree.`);
        }
        const bytes = await readFile(canonicalSrc);
        const fileSha = createHash("sha256").update(bytes).digest("hex");
        digest.update(`untracked:${relPath}:${fileSha}\n`, "utf8");

        const dstPath = resolve(destRoot, relPath);
        if (!isStrictlyInside(destRoot, dstPath, false)) {
          throw new Error(`Untracked destination path ${relPath} escaped destination worktree.`);
        }
        // Verify every existing directory prefix under destRoot is a real non-symlink inside destRoot BEFORE mkdir.
        const parentRel = relative(destRoot, dirname(dstPath));
        if (parentRel !== "") {
          if (!isStrictlyInside(destRoot, dirname(dstPath), true)) {
            throw new Error(`Untracked destination parent for ${relPath} escaped destination worktree.`);
          }
          let cursor = destRoot;
          for (const segment of parentRel.split(/[\\/]/).filter(Boolean)) {
            cursor = resolve(cursor, segment);
            if (!isStrictlyInside(destRoot, cursor, false)) {
              throw new Error(`Destination prefix ${segment} escaped destination worktree.`);
            }
            if (await pathExists(cursor)) {
              const prefixStat = await lstat(cursor);
              if (prefixStat.isSymbolicLink() || !prefixStat.isDirectory()) {
                throw new Error(`Refusing symlink or non-directory prefix along destination path ${relPath}.`);
              }
              const canonicalPrefix = await realpath(cursor);
              if (!isStrictlyInside(destRoot, canonicalPrefix, false)) {
                throw new Error(`Canonical destination prefix for ${relPath} escaped destination worktree.`);
              }
            } else {
              await mkdir(cursor);
            }
          }
        }
        if (await pathExists(dstPath)) {
          throw new Error(`Untracked file collision at ${relPath} in reconciled baseline for ${input.taskId}.`);
        }
        const canonicalParent = await realpath(dirname(dstPath));
        if (!isStrictlyInside(destRoot, canonicalParent, true)) {
          throw new Error(`Destination parent for ${relPath} escaped destination worktree.`);
        }
        await writeFile(dstPath, bytes, { flag: "wx" });
        const verifyBytes = await readFile(dstPath);
        if (createHash("sha256").update(verifyBytes).digest("hex") !== fileSha) {
          throw new Error(`Byte verification mismatch after copying untracked file ${relPath}.`);
        }
      }

      // Final integrity check: every overridden file still matches resolvedContentSha256 and has zero unmerged state.
      for (const override of overrides) {
        const finalFile = await assertCanonicalRegularFileInside(
          destRoot,
          override.relativePath,
          `target worktree ${input.toWorkspaceId}`,
        );
        const finalBytes = await readFile(finalFile);
        const finalSha = createHash("sha256").update(finalBytes).digest("hex");
        if (finalSha !== override.resolvedContentSha256) {
          throw new Error(
            `Post-migration integrity mismatch on overridden file ${override.relativePath} for ${input.taskId}.`,
          );
        }
      }

      const finalStatus = (
        await this.git(destRoot, ["status", "--porcelain=v1", "-z"])
      ).stdout;
      const finalEntries = parsePorcelainZ(finalStatus);
      for (const entry of finalEntries) {
        if (isUnmergedPorcelainCode(entry.code)) {
          throw new Error(`Post-migration worktree has unresolved conflict at ${entry.path} for ${input.taskId}.`);
        }
      }
      const preservedFiles = finalEntries
        .map((entry) => entry.path)
        .sort();
      return {
        workspace,
        preservedFiles,
        diffSha256: digest.digest("hex"),
        resolvedFileOverrides: resolvedAudits,
      };
    } catch (error) {
      await this.rollbackStagedMigrationWorkspace({
        workspacePath: workspace.path,
        branch: workspace.branch,
        expectedBaselineRevision: input.toBaselineRevision,
      }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Removes ONLY an uncommitted newly-staged migration worktree and its unused branch
   * (strictly verifying canonical path confinement inside workspaceRoot, run task branch namespace,
   * and branch tip === expectedBaselineRevision).
   */
  async rollbackStagedMigrationWorkspace(input: {
    readonly workspacePath: string;
    readonly branch: string;
    readonly expectedBaselineRevision: string;
  }): Promise<void> {
    return await this.serialized(async () => {
      if (!isCommitSha(input.expectedBaselineRevision)) {
        throw new Error("Rollback requires a valid expectedBaselineRevision.");
      }
      const expectedBranchPrefix = `refs/heads/aiboard/${this.runSegment}/tasks/`;
      if (!input.branch.startsWith(expectedBranchPrefix) || input.branch.length <= expectedBranchPrefix.length) {
        throw new Error(`Staged migration branch ${input.branch} is outside run task branch namespace.`);
      }
      const targetPath = resolve(input.workspacePath);
      if (!isStrictlyInside(this.workspaceRoot, targetPath, false)) {
        throw new Error("Staged migration workspace path escaped workspaceRoot.");
      }
      if (await pathExists(this.workspaceRoot)) {
        const rootStat = await lstat(this.workspaceRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          throw new Error("workspaceRoot is not a real directory.");
        }
        const canonicalRoot = await realpath(this.workspaceRoot);
        if (await pathExists(dirname(targetPath))) {
          const canonicalParent = await realpath(dirname(targetPath));
          if (!isStrictlyInside(canonicalRoot, canonicalParent, true)) {
            throw new Error("Staged migration workspace parent escaped canonical workspaceRoot.");
          }
        }
      }
      if (await pathExists(targetPath)) {
        const stat = await lstat(targetPath);
        if (stat.isSymbolicLink()) {
          throw new Error("Refusing symlink as staged migration workspace.");
        }
        await this.git(this.repositoryRoot, ["worktree", "remove", "--force", targetPath], true);
        if (await pathExists(targetPath)) {
          await rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
        await this.git(this.repositoryRoot, ["worktree", "prune", "--expire", "now"], true);
      }
      const tip = await this.git(this.repositoryRoot, ["rev-parse", "--verify", input.branch], true);
      if (tip.exitCode === 0 && tip.stdout.trim() === input.expectedBaselineRevision) {
        const shortBranch = input.branch.slice("refs/heads/".length);
        await this.git(this.repositoryRoot, ["branch", "-D", shortBranch], true);
      }
      await this.loadWorkspaceOwners();
      const matched = this.findWorkspaceOwner(targetPath);
      if (matched) {
        this.workspaceOwners.delete(matched.key);
        await this.saveWorkspaceOwners();
      }
    });
  }

  private async git(
    cwd: string,
    args: readonly string[],
    allowFailure = false
  ) {
    const options: GitCommandOptions = { cwd, args, allowFailure };
    return await this.execute(options);
  }

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationQueue;
    let release!: () => void;
    this.operationQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function normalizePathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isCommitSha(value: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function isSafeRepoRelativePosixPath(value: string): boolean {
  if (!value || value.length > 512 || value.includes("\0") || value.includes("\\") || value.startsWith("/")) {
    return false;
  }
  const segments = value.split("/");
  return !segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git");
}

function hasGitConflictMarkers(content: string): boolean {
  return /^(?:<{7}(?: |\r?$)|={7}\r?$|>{7}(?: |\r?$))/m.test(content);
}

async function assertCanonicalRegularFileInside(
  canonicalRoot: string,
  relPosixPath: string,
  label: string,
): Promise<string> {
  const segments = relPosixPath.split("/");
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = resolve(cursor, segments[i]!);
    if (!isStrictlyInside(canonicalRoot, cursor, false)) {
      throw new Error(`Path prefix ${segments[i]} for ${relPosixPath} escaped ${label}.`);
    }
    const dirStat = await lstat(cursor);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory prefix along ${relPosixPath} in ${label}.`);
    }
    const canonicalPrefix = await realpath(cursor);
    if (!isStrictlyInside(canonicalRoot, canonicalPrefix, false)) {
      throw new Error(`Canonical prefix for ${relPosixPath} escaped ${label}.`);
    }
  }
  const target = resolve(canonicalRoot, relPosixPath);
  if (!isStrictlyInside(canonicalRoot, target, false)) {
    throw new Error(`Path ${relPosixPath} escaped ${label}.`);
  }
  const fileStat = await lstat(target);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error(`Refusing symlink or non-regular file ${relPosixPath} in ${label}.`);
  }
  const canonicalTarget = await realpath(target);
  if (!isStrictlyInside(canonicalRoot, canonicalTarget, false)) {
    throw new Error(`Canonical path ${relPosixPath} escaped ${label}.`);
  }
  return canonicalTarget;
}

function isStrictlyInside(root: string, candidate: string, allowEqual: boolean): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === "") return allowEqual;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

function parsePorcelainZ(output: string): Array<{ readonly code: string; readonly path: string }> {
  const entries: Array<{ readonly code: string; readonly path: string }> = [];
  const parts = output.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i] ?? "";
    if (raw.length < 4) continue;
    const code = raw.slice(0, 2);
    const path = raw.slice(3);
    entries.push({ code, path });
    // Renames/copies in -z output have a second NUL-delimited original path entry.
    if (code.includes("R") || code.includes("C")) {
      i += 1;
    }
  }
  return entries;
}

function isUnmergedPorcelainCode(code: string): boolean {
  return (
    code.includes("U") ||
    code === "AA" ||
    code === "DD"
  );
}

function samePath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

function safeName(value: string): string {
  const readable = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 12) || "item";
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 10);
  return `${readable}-${hash}`;
}
