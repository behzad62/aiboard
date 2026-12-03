import { createHash, randomUUID } from "node:crypto";

import type { IntegrationManager } from "./integration-manager.js";
import type { WorkspaceManager } from "./workspace-manager.js";
import type { TempRecordSink } from "./cleanup-ownership.js";
import {
  isBaselineCurrentForIntegrationRevision,
  rebuildSchedulerProjection,
  type BaselineSyncMigratedTaskRecord,
  type BaselineSyncResolvedFileAudit,
  type SchedulerStore,
} from "./scheduler-store.js";
import { isFinalVerificationTask } from "./task-contracts.js";

export class BaselineSyncError extends Error {
  readonly status = 409;
  readonly code = "baseline_sync_refused";
  constructor(message: string) {
    super(message);
    this.name = "BaselineSyncError";
  }
}

export interface OwnerBaselineSyncFileOverride {
  readonly taskId: string;
  readonly relativePath: string;
  readonly expectedSourceBlobSha256: string;
  readonly expectedTargetBlobSha256: string;
  readonly resolvedContent: string;
  readonly resolvedContentSha256: string;
}

export interface OwnerBaselineSyncRequest {
  readonly targetIntegrationRevision: string;
  readonly sourceMainRevision: string;
  readonly expectedIntegrationRevision: string;
  readonly expectedCanonicalHead: string;
  readonly authorizedBy: string;
  readonly reason: string;
  readonly syncId?: string;
  readonly resolvedFileOverrides?: readonly OwnerBaselineSyncFileOverride[];
}

export interface OwnerBaselineSyncResult {
  readonly syncId: string;
  readonly runId: string;
  readonly previousIntegrationRevision: string;
  readonly previousCanonicalHead: string;
  readonly sourceMainRevision: string;
  readonly newIntegrationRevision: string;
  readonly status: "paused";
  readonly resumed: false;
  readonly idempotentReplay: boolean;
  readonly migratedTasks: readonly BaselineSyncMigratedTaskRecord[];
}

export interface BaselineSyncStagedWorkspace {
  readonly taskId: string;
  readonly workspacePath: string;
  readonly branch: string;
  readonly expectedBaselineRevision: string;
}

export interface BaselineSyncJournal {
  readonly version: 1;
  readonly runId: string;
  readonly syncId: string;
  readonly phase: "preparing" | "prepared" | "git_advancing" | "scheduler_committing" | "committed";
  readonly previousIntegrationRevision: string;
  readonly previousCanonicalHead: string;
  readonly sourceMainRevision: string;
  readonly targetIntegrationRevision: string;
  readonly authorizedBy: string;
  readonly reason: string;
  readonly startedAt: string;
  readonly stagedWorkspaces: readonly BaselineSyncStagedWorkspace[];
  readonly migratedTasks: readonly BaselineSyncMigratedTaskRecord[];
}

export class BaselineSyncSimulatedCrashError extends Error {
  constructor(message = "Simulated crash during baseline sync.") {
    super(message);
    this.name = "BaselineSyncSimulatedCrashError";
  }
}

export interface BaselineSyncFaultHooks {
  afterPreparing?(journal: BaselineSyncJournal): void | Promise<void>;
  afterPrepared?(journal: BaselineSyncJournal): void | Promise<void>;
  afterGitAdvanced?(journal: BaselineSyncJournal): void | Promise<void>;
  beforeSchedulerCommit?(journal: BaselineSyncJournal): void | Promise<void>;
}

export interface BaselineSyncRecoveryOutcome {
  readonly recovered: boolean;
  readonly action?:
    | "completed_committed_journal"
    | "rolled_forward_scheduler_commit"
    | "rolled_back_interrupted_sync";
  readonly syncId?: string;
}

export interface BaselineSyncContext {
  readonly runId: string;
  readonly schedulerStore: SchedulerStore;
  readonly integrationManager: IntegrationManager;
  readonly workspaceManager: WorkspaceManager;
  readonly quiesceRun?: () => Promise<void>;
  readonly tempRecorders?: TempRecordSink;
  readonly clock?: () => string;
  readonly faultHooks?: BaselineSyncFaultHooks;
}

function isCommitSha(value: string): boolean {
  return /^[a-f0-9]{40,64}$/.test(value);
}

function baselineSyncIdempotencyKey(syncId: string): string {
  return `baseline-sync:${syncId}`;
}

export async function recoverInterruptedBaselineSync(
  context: Pick<
    BaselineSyncContext,
    "runId" | "schedulerStore" | "integrationManager" | "workspaceManager" | "tempRecorders" | "clock"
  >,
): Promise<BaselineSyncRecoveryOutcome> {
  const journal = await context.integrationManager.readBaselineSyncJournal<BaselineSyncJournal>();
  if (!journal) return { recovered: false };
  if (journal.version !== 1 || journal.runId !== context.runId) {
    throw new BaselineSyncError(
      `Baseline sync journal mismatch for run ${context.runId} (found run ${String((journal as { runId?: unknown }).runId)}).`,
    );
  }
  const key = baselineSyncIdempotencyKey(journal.syncId);
  const events = context.schedulerStore.readRun(context.runId);
  const alreadyCommitted = events.some((event) => event.idempotencyKey === key);
  // Always read live on-disk Git HEAD rather than a potentially stale cached revision.
  const liveHead = await context.integrationManager.readLiveIntegrationHead();

  if (alreadyCommitted) {
    if (liveHead === journal.previousCanonicalHead) {
      await context.integrationManager.fastForwardToVerifiedBaselineSync({
        expectedHead: journal.previousCanonicalHead,
        targetRevision: journal.targetIntegrationRevision,
        sourceMainRevision: journal.sourceMainRevision,
      });
    } else if (liveHead !== journal.targetIntegrationRevision) {
      throw new BaselineSyncError(
        `Committed baseline sync ${journal.syncId} expects integration HEAD ${journal.targetIntegrationRevision}, found ${liveHead}.`,
      );
    }
    await context.integrationManager.clearBaselineSyncJournal();
    return {
      recovered: true,
      action: "completed_committed_journal",
      syncId: journal.syncId,
    };
  }

  if (
    journal.phase === "scheduler_committing" &&
    liveHead === journal.targetIntegrationRevision
  ) {
    try {
      context.schedulerStore.append({
        runId: context.runId,
        type: "integration.baseline_synced",
        occurredAt: (context.clock ?? (() => new Date().toISOString()))(),
        actor: { role: "runner", id: "build-runtime" },
        idempotencyKey: key,
        payload: {
          ownerAuthorized: true,
          syncId: journal.syncId,
          authorizedBy: journal.authorizedBy,
          reason: journal.reason,
          previousIntegrationRevision: journal.previousIntegrationRevision,
          previousCanonicalHead: journal.previousCanonicalHead,
          sourceMainRevision: journal.sourceMainRevision,
          newIntegrationRevision: journal.targetIntegrationRevision,
          migratedTasks: journal.migratedTasks,
        },
      });
      await context.integrationManager.clearBaselineSyncJournal();
      return {
        recovered: true,
        action: "rolled_forward_scheduler_commit",
        syncId: journal.syncId,
      };
    } catch {
      // Fall through to atomic rollback if scheduler state no longer matches the journal CAS.
    }
  }

  // Never swallow rollback failures: if Git or workspace rollback fails, leave the journal
  // intact on disk so startup recovery retries cleanly instead of silently diverging.
  if (liveHead === journal.targetIntegrationRevision) {
    await context.integrationManager.rollbackVerifiedBaselineSync({
      expectedHead: journal.targetIntegrationRevision,
      restoreHead: journal.previousCanonicalHead,
    });
  } else if (liveHead !== journal.previousCanonicalHead) {
    throw new BaselineSyncError(
      `Interrupted baseline sync ${journal.syncId} found unexpected integration HEAD ${liveHead}.`,
    );
  }
  for (const staged of [...journal.stagedWorkspaces].reverse()) {
    await context.workspaceManager.rollbackStagedMigrationWorkspace(staged);
    context.tempRecorders?.cleared(staged.workspacePath);
  }
  await context.integrationManager.clearBaselineSyncJournal();
  return {
    recovered: true,
    action: "rolled_back_interrupted_sync",
    syncId: journal.syncId,
  };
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

function validateAndIndexOverrides(
  overrides: readonly OwnerBaselineSyncFileOverride[] | undefined,
): Map<string, OwnerBaselineSyncFileOverride[]> {
  const byTask = new Map<string, OwnerBaselineSyncFileOverride[]>();
  if (!overrides || overrides.length === 0) return byTask;
  if (overrides.length > 20) {
    throw new BaselineSyncError("Baseline sync resolvedFileOverrides exceeds maximum count (20).");
  }
  const seen = new Set<string>();
  for (const entry of overrides) {
    const taskId = entry.taskId.trim();
    if (!taskId || taskId.length > 160) {
      throw new BaselineSyncError("Baseline sync resolvedFileOverrides entry requires a valid taskId.");
    }
    if (!isSafeRepoRelativePosixPath(entry.relativePath)) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides path ${entry.relativePath} for ${taskId} is invalid.`,
      );
    }
    const dedupeKey = `${taskId}\0${entry.relativePath}`;
    if (seen.has(dedupeKey)) {
      throw new BaselineSyncError(
        `Duplicate baseline sync resolvedFileOverrides entry for ${taskId}:${entry.relativePath}.`,
      );
    }
    seen.add(dedupeKey);
    if (
      !isSha256Hex(entry.expectedSourceBlobSha256) ||
      !isSha256Hex(entry.expectedTargetBlobSha256) ||
      !isSha256Hex(entry.resolvedContentSha256)
    ) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides digests for ${taskId}:${entry.relativePath} must be valid SHA-256 hex.`,
      );
    }
    const bytes = Buffer.from(entry.resolvedContent, "utf8");
    if (bytes.byteLength > 512 * 1024) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides content for ${taskId}:${entry.relativePath} exceeds 512 KiB.`,
      );
    }
    const computedSha = createHash("sha256").update(bytes).digest("hex");
    if (computedSha !== entry.resolvedContentSha256) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides digest mismatch for ${taskId}:${entry.relativePath}: computed ${computedSha}, expected ${entry.resolvedContentSha256}.`,
      );
    }
    if (entry.resolvedContentSha256 === entry.expectedTargetBlobSha256) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides for ${taskId}:${entry.relativePath} matches target verbatim; refusing silent discard.`,
      );
    }
    if (hasGitConflictMarkers(entry.resolvedContent)) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides for ${taskId}:${entry.relativePath} contains unresolved Git conflict markers.`,
      );
    }
    const list = byTask.get(taskId) ?? [];
    list.push({ ...entry, taskId });
    byTask.set(taskId, list);
  }
  for (const list of byTask.values()) {
    list.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  }
  return byTask;
}

function serializeOverrideFingerprint(
  entries: readonly { readonly taskId: string; readonly audit: BaselineSyncResolvedFileAudit }[],
): string {
  return JSON.stringify(
    [...entries]
      .sort((a, b) =>
        a.taskId === b.taskId
          ? a.audit.relativePath.localeCompare(b.audit.relativePath)
          : a.taskId.localeCompare(b.taskId),
      )
      .map((item) => [
        item.taskId,
        item.audit.relativePath,
        item.audit.expectedSourceBlobSha256,
        item.audit.expectedTargetBlobSha256,
        item.audit.resolvedContentSha256,
      ]),
  );
}

export async function executeOwnerBaselineSync(
  context: BaselineSyncContext,
  request: OwnerBaselineSyncRequest,
): Promise<OwnerBaselineSyncResult> {
  const clock = context.clock ?? (() => new Date().toISOString());
  const syncId = request.syncId?.trim() || randomUUID();
  const authorizedBy = request.authorizedBy.trim();
  const reason = request.reason.trim();
  if (!authorizedBy) throw new BaselineSyncError("Baseline sync requires a non-empty authorizedBy identity.");
  if (!reason) throw new BaselineSyncError("Baseline sync requires a non-empty reason.");
  for (const [label, sha] of [
    ["targetIntegrationRevision", request.targetIntegrationRevision],
    ["sourceMainRevision", request.sourceMainRevision],
    ["expectedIntegrationRevision", request.expectedIntegrationRevision],
    ["expectedCanonicalHead", request.expectedCanonicalHead],
  ] as const) {
    if (!isCommitSha(sha)) {
      throw new BaselineSyncError(`Baseline sync ${label} must be a valid commit SHA.`);
    }
  }

  const overridesByTask = validateAndIndexOverrides(request.resolvedFileOverrides);

  // First settle any interrupted journal before inspecting live state.
  await recoverInterruptedBaselineSync(context);

  const key = baselineSyncIdempotencyKey(syncId);
  const initialEvents = context.schedulerStore.readRun(context.runId);
  const existingEvent = initialEvents.find((event) => event.idempotencyKey === key);
  if (existingEvent) {
    const existingProjection = rebuildSchedulerProjection(initialEvents);
    const record = existingProjection.baselineSyncs?.find((entry) => entry.syncId === syncId);
    const requestedOverrideFingerprint = serializeOverrideFingerprint(
      [...overridesByTask.entries()].flatMap(([taskId, list]) =>
        list.map((item) => ({
          taskId,
          audit: {
            relativePath: item.relativePath,
            expectedSourceBlobSha256: item.expectedSourceBlobSha256,
            expectedTargetBlobSha256: item.expectedTargetBlobSha256,
            resolvedContentSha256: item.resolvedContentSha256,
          },
        })),
      ),
    );
    const recordedOverrideFingerprint = record
      ? serializeOverrideFingerprint(
          record.migratedTasks.flatMap((task) =>
            (task.resolvedFileOverrides ?? []).map((audit) => ({ taskId: task.taskId, audit })),
          ),
        )
      : "";
    if (
      !record ||
      record.newIntegrationRevision !== request.targetIntegrationRevision ||
      record.sourceMainRevision !== request.sourceMainRevision ||
      record.previousIntegrationRevision !== request.expectedIntegrationRevision ||
      record.previousCanonicalHead !== request.expectedCanonicalHead ||
      recordedOverrideFingerprint !== requestedOverrideFingerprint
    ) {
      throw new BaselineSyncError(`Baseline sync idempotency conflict for syncId ${syncId}.`);
    }
    const liveHead = await context.integrationManager.readLiveIntegrationHead();
    if (liveHead !== record.newIntegrationRevision) {
      throw new BaselineSyncError(
        `Idempotent baseline sync ${syncId} expects integration HEAD ${record.newIntegrationRevision}, found ${liveHead}.`,
      );
    }
    return {
      syncId: record.syncId,
      runId: context.runId,
      previousIntegrationRevision: record.previousIntegrationRevision,
      previousCanonicalHead: record.previousCanonicalHead,
      sourceMainRevision: record.sourceMainRevision,
      newIntegrationRevision: record.newIntegrationRevision,
      status: "paused",
      resumed: false,
      idempotentReplay: true,
      migratedTasks: record.migratedTasks,
    };
  }

  // Quiesce run before reading authoritative state or mutating anything.
  await context.quiesceRun?.();

  const projection = rebuildSchedulerProjection(context.schedulerStore.readRun(context.runId));
  if (projection.status !== "paused") {
    throw new BaselineSyncError(`Sync Build with Main requires a paused build; current status is ${projection.status}.`);
  }
  if (projection.projectHandoff?.status === "requested") {
    throw new BaselineSyncError(
      "Sync Build with Main refused while final project handoff is awaiting owner choice; withdraw or resolve handoff first.",
    );
  }
  const activeClaim = Object.values(projection.planning?.assignments ?? {}).find(
    (entry) => entry.claim.state === "claimed",
  );
  if (activeClaim) {
    throw new BaselineSyncError(
      `Sync Build with Main refused while claim ${activeClaim.claim.id} (${activeClaim.claim.packetId}) is active.`,
    );
  }
  const unprovenStops = Object.keys(projection.unprovenWorkerStops ?? {});
  if (unprovenStops.length > 0) {
    throw new BaselineSyncError(
      `Sync Build with Main refused while unproven worker stop(s) exist: ${unprovenStops.join(", ")}.`,
    );
  }
  if (projection.integrationRevision !== request.expectedIntegrationRevision) {
    throw new BaselineSyncError(
      `Sync Build with Main CAS mismatch: scheduler integrationRevision is ${projection.integrationRevision ?? "none"}, expected ${request.expectedIntegrationRevision}.`,
    );
  }
  if (!isBaselineCurrentForIntegrationRevision(projection, request.expectedCanonicalHead)) {
    throw new BaselineSyncError(
      `Sync Build with Main refused: expectedCanonicalHead (${request.expectedCanonicalHead}) is not current for integrationRevision (${request.expectedIntegrationRevision}).`,
    );
  }
  if (request.targetIntegrationRevision === request.expectedIntegrationRevision) {
    throw new BaselineSyncError("Sync Build with Main targetIntegrationRevision already matches scheduler integrationRevision.");
  }

  // Stage 1: Verify Git candidate BEFORE touching any worktree or writing any journal.
  let verifiedCandidate: Awaited<ReturnType<IntegrationManager["verifyBaselineSyncCandidate"]>>;
  try {
    verifiedCandidate = await context.integrationManager.verifyBaselineSyncCandidate({
      expectedHead: request.expectedCanonicalHead,
      targetRevision: request.targetIntegrationRevision,
      sourceMainRevision: request.sourceMainRevision,
    });
  } catch (error) {
    throw new BaselineSyncError(error instanceof Error ? error.message : String(error));
  }

  const nonTerminalTasks = Object.values(projection.tasks)
    .filter(
      (task) =>
        !isFinalVerificationTask(task) &&
        task.status !== "integrated" &&
        task.status !== "cancelled" &&
        task.workspaceBaselineRevision !== undefined &&
        task.workspaceBaselineRevision !== verifiedCandidate.targetRevision,
    )
    .sort((left, right) => left.id.localeCompare(right.id));

  // Pre-validate every non-terminal task & plan deterministic staged worktree descriptors BEFORE writing to disk.
  const plannedStagedWorkspaces: BaselineSyncStagedWorkspace[] = [];
  for (const task of nonTerminalTasks) {
    if (!task.workspaceId || !task.workspacePath || !task.workspaceBaselineRevision) {
      throw new BaselineSyncError(`Task ${task.id} (${task.status}) has incomplete workspace identity for baseline sync.`);
    }
    if (task.status === "waiting_guidance") {
      if (!task.guidanceRequestId) {
        throw new BaselineSyncError(`Task ${task.id} is waiting_guidance without a guidanceRequestId.`);
      }
      const openGuidance = projection.guidance[task.guidanceRequestId];
      if (!openGuidance || openGuidance.status !== "open" || openGuidance.taskId !== task.id) {
        throw new BaselineSyncError(`Task ${task.id} open guidance ${task.guidanceRequestId} is missing or not open.`);
      }
      const newWorkspaceId = `${task.id}:attempt:${task.attempt + 1}`;
      const planned = context.workspaceManager.planStagedTaskWorkspace(task.id, newWorkspaceId);
      plannedStagedWorkspaces.push({
        taskId: task.id,
        workspacePath: planned.path,
        branch: planned.branch,
        expectedBaselineRevision: verifiedCandidate.targetRevision,
      });
    } else if (
      task.status !== "submitted" &&
      task.status !== "approved" &&
      task.status !== "rejected" &&
      task.status !== "failed"
    ) {
      throw new BaselineSyncError(
        `Sync Build with Main refuses to reset task ${task.id} in status ${task.status} without an explicit worktree migration path.`,
      );
    }
  }

  // Ensure every owner-supplied conflict override targets an actual waiting_guidance task being migrated.
  const waitingGuidanceTaskIds = new Set(
    nonTerminalTasks.filter((task) => task.status === "waiting_guidance").map((task) => task.id),
  );
  for (const overrideTaskId of overridesByTask.keys()) {
    if (!waitingGuidanceTaskIds.has(overrideTaskId)) {
      throw new BaselineSyncError(
        `Baseline sync resolvedFileOverrides references task ${overrideTaskId}, which is not an active waiting_guidance task undergoing worktree migration.`,
      );
    }
  }

  const startedAt = clock();
  const stagedWorkspaces: BaselineSyncStagedWorkspace[] = [];
  const migratedTasks: BaselineSyncMigratedTaskRecord[] = [];

  // Write `preparing` journal BEFORE creating any worktree on disk so a hard crash during
  // staging is always rolled back cleanly on startup recovery.
  const preparingJournal: BaselineSyncJournal = {
    version: 1,
    runId: context.runId,
    syncId,
    phase: "preparing",
    previousIntegrationRevision: request.expectedIntegrationRevision,
    previousCanonicalHead: verifiedCandidate.canonicalHead,
    sourceMainRevision: verifiedCandidate.sourceMainRevision,
    targetIntegrationRevision: verifiedCandidate.targetRevision,
    authorizedBy,
    reason,
    startedAt,
    stagedWorkspaces: plannedStagedWorkspaces,
    migratedTasks: [],
  };
  await context.integrationManager.writeBaselineSyncJournal(preparingJournal);

  try {
    await context.faultHooks?.afterPreparing?.(preparingJournal);

    for (const task of nonTerminalTasks) {
      if (task.status === "waiting_guidance") {
        const newAttempt = task.attempt + 1;
        const newWorkspaceId = `${task.id}:attempt:${newAttempt}`;
        const taskOverrides = overridesByTask.get(task.id);
        let migrated: Awaited<ReturnType<WorkspaceManager["migrateDirtyTaskWorktreeToBaseline"]>>;
        try {
          migrated = await context.workspaceManager.migrateDirtyTaskWorktreeToBaseline({
            taskId: task.id,
            fromWorkspacePath: task.workspacePath!,
            expectedFromHead: task.workspaceBaselineRevision!,
            toWorkspaceId: newWorkspaceId,
            toBaselineRevision: verifiedCandidate.targetRevision,
            ...(taskOverrides ? { resolvedFileOverrides: taskOverrides } : {}),
          });
        } catch (error) {
          throw new BaselineSyncError(error instanceof Error ? error.message : String(error));
        }
        stagedWorkspaces.push({
          taskId: task.id,
          workspacePath: migrated.workspace.path,
          branch: migrated.workspace.branch,
          expectedBaselineRevision: verifiedCandidate.targetRevision,
        });
        context.tempRecorders?.recorded({
          path: migrated.workspace.path,
          ownerRunId: context.runId,
          kind: "directory",
          createdAt: clock(),
          retained: true,
        });
        migratedTasks.push({
          taskId: task.id,
          mode: "migrate_worktree",
          expectedStatus: "waiting_guidance",
          resultingStatus: "waiting_guidance",
          previousAttempt: task.attempt,
          newAttempt,
          previousWorkspaceBaselineRevision: task.workspaceBaselineRevision!,
          newWorkspaceBaselineRevision: verifiedCandidate.targetRevision,
          previousWorkspaceId: task.workspaceId!,
          newWorkspaceId: migrated.workspace.workspaceId,
          previousWorkspacePath: task.workspacePath!,
          newWorkspacePath: migrated.workspace.path,
          newAssignedWorkerId: `worker_${task.id}_${newAttempt}`,
          preservedGuidanceRequestId: task.guidanceRequestId!,
          preservedDirtyFiles: migrated.preservedFiles,
          diffSha256: migrated.diffSha256,
          ...(migrated.resolvedFileOverrides.length > 0
            ? { resolvedFileOverrides: migrated.resolvedFileOverrides }
            : {}),
        });
      } else {
        migratedTasks.push({
          taskId: task.id,
          mode: "reset_to_planned",
          expectedStatus: task.status,
          resultingStatus: "planned",
          previousAttempt: task.attempt,
          newAttempt: task.attempt,
          previousWorkspaceBaselineRevision: task.workspaceBaselineRevision!,
          previousWorkspaceId: task.workspaceId!,
          previousWorkspacePath: task.workspacePath!,
          preservedDirtyFiles: [],
        });
      }
    }

    const preparedJournal: BaselineSyncJournal = {
      ...preparingJournal,
      phase: "prepared",
      stagedWorkspaces,
      migratedTasks,
    };
    await context.integrationManager.writeBaselineSyncJournal(preparedJournal);
    await context.faultHooks?.afterPrepared?.(preparedJournal);

    // Stage 2: Re-verify CAS & advance journal to git_advancing.
    const rechecked = rebuildSchedulerProjection(context.schedulerStore.readRun(context.runId));
    if (
      rechecked.status !== "paused" ||
      rechecked.integrationRevision !== request.expectedIntegrationRevision
    ) {
      throw new BaselineSyncError("Run state changed during baseline sync prepare; aborting cleanly.");
    }
    const gitAdvancingJournal: BaselineSyncJournal = {
      ...preparedJournal,
      phase: "git_advancing",
    };
    await context.integrationManager.writeBaselineSyncJournal(gitAdvancingJournal);

    // Stage 3: Fast-forward integration branch & worktree via strict CAS.
    await context.integrationManager.fastForwardToVerifiedBaselineSync({
      expectedHead: verifiedCandidate.canonicalHead,
      targetRevision: verifiedCandidate.targetRevision,
      sourceMainRevision: verifiedCandidate.sourceMainRevision,
    });
    await context.faultHooks?.afterGitAdvanced?.(gitAdvancingJournal);

    const schedulerCommittingJournal: BaselineSyncJournal = {
      ...preparedJournal,
      phase: "scheduler_committing",
    };
    await context.integrationManager.writeBaselineSyncJournal(schedulerCommittingJournal);
    await context.faultHooks?.beforeSchedulerCommit?.(schedulerCommittingJournal);

    // Stage 4: Append durable kernel event (atomic invalidation + task migration + audit record).
    try {
      context.schedulerStore.append({
        runId: context.runId,
        type: "integration.baseline_synced",
        occurredAt: clock(),
        actor: { role: "runner", id: "build-runtime" },
        idempotencyKey: key,
        payload: {
          ownerAuthorized: true,
          syncId,
          authorizedBy,
          reason,
          previousIntegrationRevision: request.expectedIntegrationRevision,
          previousCanonicalHead: verifiedCandidate.canonicalHead,
          sourceMainRevision: verifiedCandidate.sourceMainRevision,
          newIntegrationRevision: verifiedCandidate.targetRevision,
          migratedTasks,
        },
      });
    } catch (appendError) {
      // Roll back strictly without swallowing rollback errors: if rollback fails, the journal
      // MUST remain on disk so startup recovery retries rather than silently diverging Git/SQLite.
      try {
        await context.integrationManager.rollbackVerifiedBaselineSync({
          expectedHead: verifiedCandidate.targetRevision,
          restoreHead: verifiedCandidate.canonicalHead,
        });
        for (const staged of [...stagedWorkspaces].reverse()) {
          await context.workspaceManager.rollbackStagedMigrationWorkspace(staged);
          context.tempRecorders?.cleared(staged.workspacePath);
        }
        await context.integrationManager.clearBaselineSyncJournal();
      } catch (rollbackError) {
        throw new Error(
          `Baseline sync scheduler commit failed (${appendError instanceof Error ? appendError.message : String(appendError)}) and rollback did not finish (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}); recovery journal retained on disk.`,
          { cause: appendError },
        );
      }
      throw appendError;
    }

    await context.integrationManager.writeBaselineSyncJournal({
      ...preparedJournal,
      phase: "committed",
    });
    await context.integrationManager.clearBaselineSyncJournal();

    return {
      syncId,
      runId: context.runId,
      previousIntegrationRevision: request.expectedIntegrationRevision,
      previousCanonicalHead: verifiedCandidate.canonicalHead,
      sourceMainRevision: verifiedCandidate.sourceMainRevision,
      newIntegrationRevision: verifiedCandidate.targetRevision,
      status: "paused",
      resumed: false,
      idempotentReplay: false,
      migratedTasks,
    };
  } catch (error) {
    if (error instanceof BaselineSyncSimulatedCrashError) {
      // Leave the on-disk journal untouched so crash-recovery tests can reopen and recover it.
      throw error;
    }
    const remainingJournal = await context.integrationManager
      .readBaselineSyncJournal<BaselineSyncJournal>()
      .catch(() => undefined);
    if (remainingJournal && remainingJournal.phase !== "scheduler_committing") {
      // Run recovery without deleting the journal if rollback itself fails.
      await recoverInterruptedBaselineSync(context).catch(() => undefined);
    }
    throw error;
  }
}
