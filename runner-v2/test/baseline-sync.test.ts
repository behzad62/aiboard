import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import {
  BaselineSyncError,
  BaselineSyncSimulatedCrashError,
  executeOwnerBaselineSync,
  recoverInterruptedBaselineSync,
} from "../src/baseline-sync.js";
import { ControlServer } from "../src/control-server.js";
import type { FinalVerificationPlan } from "../src/final-verification-contracts.js";
import type { GitPreflightResult } from "../src/git-preflight.js";
import { IntegrationManager } from "../src/integration-manager.js";
import {
  NativeBuildManager,
  OwnerProcessRecoveryRequiredError,
} from "../src/native-build-manager.js";
import { RunSupervisor } from "../src/run-supervisor.js";
import { rebuildSchedulerProjection } from "../src/scheduler-store.js";
import { SqliteBuildSpecStore } from "../src/sqlite-build-spec-store.js";
import { SqliteEventStore } from "../src/sqlite-event-store.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";
import { WorkspaceManager } from "../src/workspace-manager.js";
import {
  acceptFinalVerificationProfile,
  emptyFinalVerificationProfile,
} from "./support/final-verification-profile.js";
import { captureGitBaseline, runGit } from "./support/git-fixture.js";

function finalVerificationPlan(): FinalVerificationPlan {
  const categories = ["build", "tests", "runtime_smoke", "browser"] as const;
  return {
    checks: categories.map((category) => ({
      category,
      status: "not_applicable" as const,
      rationale: `No ${category} fixture exists.`,
      repositoryInspection: {
        paths: ["package.json"],
        summary: `No ${category} entry point.`,
      },
    })),
  };
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "AIBoard Test",
  GIT_AUTHOR_EMAIL: "test@aiboard.local",
  GIT_COMMITTER_NAME: "AIBoard Test",
  GIT_COMMITTER_EMAIL: "test@aiboard.local",
};

const policyGit = runGit;

async function gitText(cwd: string, args: readonly string[]): Promise<string> {
  return (await runGit({ cwd, args })).stdout.trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function setupPausedBuildFixture(t: { after(fn: () => void): void }, name: string) {
  const root = mkdtempSync(join(tmpdir(), `aiboard-baseline-sync-${name}-`));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  const extraClosers: Array<() => void | Promise<void>> = [];

  // Initial repo commit B0
  writeFileSync(
    join(project, "shared.ts"),
    [
      "// line 1",
      "// line 2",
      "export const alpha = 1;",
      "// line 4",
      "// line 5",
      "// line 6",
      "// line 7",
      "// line 8",
      "// line 9",
      "// line 10",
      "export const beta = 2;",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(project, "existing.txt"), "base\n", "utf8");

  const runId = `run_sync_${name}`;
  const baseline = await captureGitBaseline({
    projectPath: project,
    stateDirectory: state,
    runId,
    execute: policyGit,
  });

  const integrationManager = new IntegrationManager({
    repositoryRoot: project,
    stateDirectory: state,
    runId,
    baselineRevision: baseline.revision,
    execute: policyGit,
  });
  await integrationManager.initialize();

  const workspaceManager = new WorkspaceManager({
    repositoryRoot: project,
    stateDirectory: state,
    runId,
    baselineRevision: baseline.revision,
    execute: policyGit,
  });

  // Commit accepted task T-1 onto integration branch -> R1
  const t1Ws = await workspaceManager.createTaskWorkspace("T-1", {
    workspaceId: "T-1:attempt:1",
    baselineRevision: integrationManager.revision,
  });
  writeFileSync(join(t1Ws.path, "t1-accepted.ts"), "export const t1 = 'accepted';\n", "utf8");
  const t1Commit = await workspaceManager.commitWorkspace(t1Ws, "T-1 accepted");
  const t1Integrated = await integrationManager.integrate({
    id: "cs-t1",
    runId,
    taskId: "T-1",
    baselineRevision: t1Commit.baselineRevision,
    taskRevision: t1Commit.revision,
    commits: t1Commit.commits,
    changedPaths: t1Commit.changedPaths,
    diffArtifactHash: "0".repeat(64),
    evidenceArtifactHashes: [],
    externalEffects: [],
    guidanceIds: [],
    memoryIds: [],
    unresolvedConcerns: [],
  });
  assert.equal(t1Integrated.status, "integrated");
  const r1 = t1Integrated.integrationRevision;

  // Commit a docsV2 stop snapshot on top of R1 -> S1 (emulating paused self-build 96e3c725 on top of eff67076)
  const stopSnap = await integrationManager.commitHandoffSnapshot({
    runId,
    snapshotKey: "stop-snapshot:12",
    summary: `AIBoard stop snapshot (paused) for run ${runId}`,
    writes: [{ path: "docs/project/STATE.md", content: "# STATE\n" }],
  });
  const s1 = stopSnap.commit;
  assert.equal(integrationManager.revision, s1);

  // Create main commit M_main modifying top of shared.ts + adding main-only.ts
  writeFileSync(
    join(project, "shared.ts"),
    [
      "// main header updated",
      "// line 2",
      "export const alpha = 100;",
      "// line 4",
      "// line 5",
      "// line 6",
      "// line 7",
      "// line 8",
      "// line 9",
      "// line 10",
      "export const beta = 2;",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(project, "main-only.ts"), "export const fromMain = true;\n", "utf8");
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "main updates"], env: GIT_ENV });
  const sourceMainRevision = await gitText(project, ["rev-parse", "HEAD"]);

  // Build verified two-parent merge commit M_reconciled in a separate reconcile worktree (S1 + M_main)
  const reconcileDir = join(root, "reconcile-wt");
  await runGit({
    cwd: project,
    args: ["worktree", "add", "-b", `reconcile-${name}`, reconcileDir, s1],
  });
  await runGit({
    cwd: reconcileDir,
    args: ["merge", "--no-ff", "-m", "reconcile S1 with latest main", sourceMainRevision],
    env: GIT_ENV,
  });
  const targetIntegrationRevision = await gitText(reconcileDir, ["rev-parse", "HEAD"]);
  await runGit({ cwd: project, args: ["worktree", "remove", "--force", reconcileDir] });

  // Create T-DX3 worktree at R1 with modified tracked file (bottom of shared.ts, disjoint from M_main),
  // intent-to-add new file, and pure untracked file.
  const dx3Ws = await workspaceManager.createTaskWorkspace("T-DX3", {
    workspaceId: "T-DX3:attempt:1",
    baselineRevision: r1,
  });
  writeFileSync(
    join(dx3Ws.path, "shared.ts"),
    [
      "// line 1",
      "// line 2",
      "export const alpha = 1;",
      "// line 4",
      "// line 5",
      "// line 6",
      "// line 7",
      "// line 8",
      "// line 9",
      "// line 10",
      "export const beta = 200; // T-DX3 edit",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(dx3Ws.path, "dx3-added.ts"), "export const dx3Added = 'intent-to-add';\n", "utf8");
  await runGit({ cwd: dx3Ws.path, args: ["add", "-N", "dx3-added.ts"] });
  writeFileSync(join(dx3Ws.path, "dx3-untracked.txt"), "pure untracked bytes\n", "utf8");

  // Create T-2 worktree at R1 (will be in `approved` state -> must be reset to `planned` with stale approvals cleared)
  const t2Ws = await workspaceManager.createTaskWorkspace("T-2", {
    workspaceId: "T-2:attempt:1",
    baselineRevision: r1,
  });

  // Seed SqliteSchedulerStore with realistic docsV2 paused run state
  const dbPath = join(state, "scheduler.sqlite");
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const recordEv = async (taskId: string, label: string) => {
    const out = await artifacts.put(Buffer.from(`${label}\n`), "text/plain");
    const err = await artifacts.put(Buffer.from(""), "text/plain");
    const rec = evidenceStore.record({
      runId,
      taskId,
      attempt: 1,
      actor: { role: "worker", id: `worker_${taskId}_1` },
      idempotencyKey: `ev:${taskId}:${label}`,
      createdAt: "2026-12-03T00:00:00.000Z",
      fact: {
        kind: "command",
        label,
        command: "node",
        args: ["-e", "0"],
        cwd: project,
        startedAt: "2026-12-03T00:00:00.000Z",
        finishedAt: "2026-12-03T00:00:00.100Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: out.hash,
        stderrArtifactHash: err.hash,
      },
    });
    return { evidenceId: rec.id, artifactHashes: [out.hash] };
  };
  const evT1 = await recordEv("T-1", "t1-pass");
  const evT2 = await recordEv("T-2", "t2-pass");
  const store = new SqliteSchedulerStore(dbPath, {
    evidenceStore,
    validateExecutionProfile: acceptFinalVerificationProfile,
  });
  let seq = 0;
  const iso = () => `2026-12-03T00:00:${String(++seq).padStart(2, "0")}.000Z`;
  store.append({
    runId,
    type: "project_docs.policy_configured",
    occurredAt: iso(),
    actor: { role: "runner", id: "build-runtime" },
    idempotencyKey: "docs-v2",
    payload: { version: 2 },
  });
  store.append({
    runId,
    type: "run.initialized",
    occurredAt: iso(),
    actor: { role: "runner", id: "build-runtime" },
    idempotencyKey: "init",
    payload: { objective: "Baseline sync fixture" },
  });
  store.append({
    runId,
    type: "plan.created",
    occurredAt: iso(),
    actor: { role: "architect", id: "arch" },
    idempotencyKey: "plan-1",
    payload: {
      revision: 1,
      tasks: [
        { id: "T-1", objective: "Accepted task", status: "planned", dependencies: [], requiredCapabilities: [], acceptanceCriteria: [{ id: "C1", text: "ok" }], acceptanceCriteriaVersion: 1 },
        { id: "T-DX3", objective: "Dirty guidance task", status: "planned", dependencies: ["T-1"], requiredCapabilities: [], acceptanceCriteria: [{ id: "C1", text: "ok" }], acceptanceCriteriaVersion: 1 },
        { id: "T-2", objective: "Stale approved task", status: "planned", dependencies: ["T-1"], requiredCapabilities: [], acceptanceCriteria: [{ id: "C1", text: "ok" }], acceptanceCriteriaVersion: 1 },
        { id: "T-3", objective: "Queued task", status: "planned", dependencies: ["T-DX3"], requiredCapabilities: [], acceptanceCriteria: [{ id: "C1", text: "ok" }], acceptanceCriteriaVersion: 1 },
      ],
    },
  });
  // T-1 accepted & integrated at R1
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "t1-a",
    payload: { taskId: "T-1", status: "assigned", patch: { attempt: 1, assignedWorkerId: "worker_T-1_1", workspaceId: t1Ws.workspaceId, workspacePath: t1Ws.path, workspaceBaselineRevision: baseline.revision } },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "t1-r",
    payload: { taskId: "T-1", status: "running" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "worker", id: "worker_T-1_1" }, idempotencyKey: "t1-s",
    payload: {
      taskId: "T-1",
      status: "submitted",
      patch: {
        changeSetId: "cs-t1",
        criterionEvidenceLinks: [{ criterionId: "C1", evidenceId: evT1.evidenceId, artifactHashes: evT1.artifactHashes }],
      },
    },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "architect", id: "arch" }, idempotencyKey: "t1-rev",
    payload: { taskId: "T-1", status: "architect_review" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "architect", id: "arch" }, idempotencyKey: "t1-ok",
    payload: { taskId: "T-1", status: "approved" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "architect", id: "arch" }, idempotencyKey: "t1-int",
    payload: { taskId: "T-1", status: "integrating" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "integration-manager" }, idempotencyKey: "t1-done",
    payload: { taskId: "T-1", status: "integrated", patch: { integrationRevision: r1 } },
  });

  // T-DX3 running -> waiting_guidance with open guidance g-1
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "dx3-a",
    payload: { taskId: "T-DX3", status: "assigned", patch: { attempt: 1, assignedWorkerId: "worker_T-DX3_1", workspaceId: dx3Ws.workspaceId, workspacePath: dx3Ws.path, workspaceBaselineRevision: r1 } },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "dx3-r",
    payload: { taskId: "T-DX3", status: "running" },
  });
  store.append({
    runId, type: "guidance.requested", occurredAt: iso(),
    actor: { role: "worker", id: "worker_T-DX3_1" }, idempotencyKey: "dx3-g",
    payload: { requestId: "t-dx3-c4-recovery-boundary", taskId: "T-DX3", blocking: true, question: "Preserve dirty worktree?", evidenceSequence: 10 },
  });

  // T-2 approved on R1 (stale after sync!)
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "t2-a",
    payload: { taskId: "T-2", status: "assigned", patch: { attempt: 1, assignedWorkerId: "worker_T-2_1", workspaceId: t2Ws.workspaceId, workspacePath: t2Ws.path, workspaceBaselineRevision: r1 } },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "runner", id: "scheduler" }, idempotencyKey: "t2-r",
    payload: { taskId: "T-2", status: "running" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "worker", id: "worker_T-2_1" }, idempotencyKey: "t2-s",
    payload: {
      taskId: "T-2",
      status: "submitted",
      patch: {
        changeSetId: "cs-t2",
        criterionEvidenceLinks: [{ criterionId: "C1", evidenceId: evT2.evidenceId, artifactHashes: evT2.artifactHashes }],
      },
    },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "architect", id: "arch" }, idempotencyKey: "t2-rev",
    payload: { taskId: "T-2", status: "architect_review" },
  });
  store.append({
    runId, type: "task.transitioned", occurredAt: iso(),
    actor: { role: "architect", id: "arch" }, idempotencyKey: "t2-ok",
    payload: { taskId: "T-2", status: "approved" },
  });

  // Record a final verification generation on R1 (must be invalidated on sync!)
  store.append({
    runId,
    type: "final_verification.generation_created",
    occurredAt: iso(),
    actor: { role: "runner", id: "build-runtime" },
    idempotencyKey: "fv-gen-1",
    payload: {
      taskId: "final-verification-1",
      generationId: "fv:1",
      targetRevision: r1,
      planVersion: 1,
      plan: finalVerificationPlan(),
      executionProfile: emptyFinalVerificationProfile(r1),
    },
  });

  // Pause run + record stop snapshot S1
  const pauseEv = store.append({
    runId,
    type: "run.paused",
    occurredAt: iso(),
    actor: { role: "user", id: "local-user" },
    idempotencyKey: "pause-1",
    payload: { reason: "owner_pause_for_sync" },
  });
  store.append({
    runId,
    type: "project_docs.handoff_snapshot_committed",
    occurredAt: iso(),
    actor: { role: "runner", id: "build-runtime" },
    idempotencyKey: "snap-s1",
    payload: {
      stopSequence: pauseEv.sequence,
      stopKind: "paused",
      revision: r1,
      commit: s1,
      parent: r1,
      head: s1,
      bodyDigest: sha256("# STATE\n"),
      paths: ["docs/project/STATE.md"],
      previousSnapshotEdited: false,
      agentsSectionCommitted: true,
      claudeLineCommitted: true,
    },
  });

  t.after(async () => {
    for (const closer of [...extraClosers].reverse()) {
      try { await closer(); } catch {}
    }
    try { store.close(); } catch {}
    try { evidenceStore.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  return {
    root,
    project,
    state,
    runId,
    dbPath,
    baselineRevision: baseline.revision,
    r1,
    s1,
    sourceMainRevision,
    targetIntegrationRevision,
    dx3Ws,
    t2Ws,
    store,
    evidenceStore,
    integrationManager,
    workspaceManager,
    onCleanup(fn: () => void | Promise<void>) {
      extraClosers.push(fn);
    },
  };
}

test("Sync Build with Main reconciles paused build, preserves accepted tasks & T-DX3 dirty files/guidance, invalidates stale approvals/verification, and stays paused", async (t) => {
  const f = await setupPausedBuildFixture(t, "happy");
  try {
    const origSharedBefore = readFileSync(join(f.dx3Ws.path, "shared.ts"), "utf8");
    const origAddedBefore = readFileSync(join(f.dx3Ws.path, "dx3-added.ts"), "utf8");
    const origUntrackedBefore = readFileSync(join(f.dx3Ws.path, "dx3-untracked.txt"), "utf8");

    const recordedTemps: string[] = [];
    const result = await executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
        tempRecorders: {
          recorded: (entry) => {
            recordedTemps.push(entry.path);
          },
          cleared: () => undefined,
        },
      },
      {
        syncId: "sync-happy-1",
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "local-user",
        reason: "Owner-authorized baseline reconciliation with latest main",
      },
    );

    assert.equal(result.status, "paused");
    assert.equal(result.resumed, false);
    assert.equal(result.idempotentReplay, false);
    assert.equal(result.newIntegrationRevision, f.targetIntegrationRevision);
    assert.equal(f.integrationManager.revision, f.targetIntegrationRevision);

    const proj = rebuildSchedulerProjection(f.store.readRun(f.runId));
    assert.equal(proj.status, "paused", "sync must never auto-resume");
    assert.equal(proj.integrationRevision, f.targetIntegrationRevision);
    assert.equal(proj.tasks["T-1"]?.status, "integrated", "accepted task provenance untouched");
    assert.equal(proj.tasks["T-3"]?.status, "planned", "queued task stays planned");

    // Stale approved T-2 must be invalidated & reset to planned (attempt preserved so next dispatch increments once)
    assert.equal(proj.tasks["T-2"]?.status, "planned");
    assert.equal(proj.tasks["T-2"]?.attempt, 1);
    assert.equal(proj.tasks["T-2"]?.attemptLimit, 3);
    assert.equal(proj.tasks["T-2"]?.changeSetId, undefined);
    assert.equal(proj.tasks["T-2"]?.workspaceBaselineRevision, undefined);
    assert.equal(proj.reviews["T-2"], undefined);
    assert.equal(proj.projectDocs?.documentTip, undefined, "stale pre-sync documentTip cleared");

    // Final verification on R1 must be invalidated
    assert.equal(proj.finalVerification?.current, undefined);
    assert.equal(proj.finalVerification?.history?.[0]?.state, "invalidated");
    assert.equal(proj.finalVerification?.history?.[0]?.invalidatedByRevision, f.targetIntegrationRevision);

    // T-DX3 migrated cleanly onto attempt 2 on M_reconciled with open guidance + fresh worker session + all 3 dirty files
    const dx3 = proj.tasks["T-DX3"]!;
    assert.equal(dx3.status, "waiting_guidance");
    assert.equal(dx3.guidanceRequestId, "t-dx3-c4-recovery-boundary");
    assert.equal(proj.guidance["t-dx3-c4-recovery-boundary"]?.status, "open");
    assert.equal(dx3.attempt, 2);
    assert.equal(dx3.assignedWorkerId, "worker_T-DX3_2", "must allocate fresh worker session identity");
    assert.equal(dx3.workspaceId, "T-DX3:attempt:2");
    assert.equal(dx3.workspaceBaselineRevision, f.targetIntegrationRevision);
    assert.notEqual(dx3.workspacePath, f.dx3Ws.path);
    assert.equal(recordedTemps.includes(dx3.workspacePath!), true, "new worktree recorded as Runner-owned temp");

    // Verify 3-way merged shared.ts contains BOTH main's top edit AND T-DX3's bottom edit!
    const migratedShared = readFileSync(join(dx3.workspacePath!, "shared.ts"), "utf8");
    assert.match(migratedShared, /export const alpha = 100;/, "reconciled main edit preserved");
    assert.match(migratedShared, /export const beta = 200; \/\/ T-DX3 edit/, "T-DX3 dirty edit preserved");
    assert.equal(readFileSync(join(dx3.workspacePath!, "dx3-added.ts"), "utf8"), origAddedBefore);
    assert.equal(readFileSync(join(dx3.workspacePath!, "dx3-untracked.txt"), "utf8"), origUntrackedBefore);
    assert.equal(readFileSync(join(dx3.workspacePath!, "main-only.ts"), "utf8"), "export const fromMain = true;\n");
    assert.equal(readFileSync(join(dx3.workspacePath!, "t1-accepted.ts"), "utf8"), "export const t1 = 'accepted';\n");

    // Original T-DX3 attempt 1 worktree MUST stay 100% untouched on disk!
    assert.equal(await gitText(f.dx3Ws.path, ["rev-parse", "HEAD"]), f.r1);
    assert.equal(readFileSync(join(f.dx3Ws.path, "shared.ts"), "utf8"), origSharedBefore);
    assert.equal(readFileSync(join(f.dx3Ws.path, "dx3-added.ts"), "utf8"), origAddedBefore);
    assert.equal(readFileSync(join(f.dx3Ws.path, "dx3-untracked.txt"), "utf8"), origUntrackedBefore);

    // Idempotent replay succeeds without duplicating events or worktrees
    const replay = await executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        syncId: "sync-happy-1",
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "local-user",
        reason: "Retry same syncId",
      },
    );
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.newIntegrationRevision, f.targetIntegrationRevision);

    // Durable SQLite reopen preserves exact synced state
    f.store.close();
    const reopened = new SqliteSchedulerStore(f.dbPath, {
      evidenceStore: f.evidenceStore,
      validateExecutionProfile: acceptFinalVerificationProfile,
    });
    try {
      const reopenedProj = rebuildSchedulerProjection(reopened.readRun(f.runId));
      assert.equal(reopenedProj.integrationRevision, f.targetIntegrationRevision);
      assert.equal(reopenedProj.tasks["T-DX3"]?.workspaceId, "T-DX3:attempt:2");
      assert.equal(reopenedProj.baselineSyncs?.length, 1);
      assert.equal(reopenedProj.baselineSyncs?.[0]?.syncId, "sync-happy-1");
    } finally {
      reopened.close();
    }
  } finally {
    try { f.store.close(); } catch {}
  }
});

test("Sync Build with Main fails closed on CAS mismatch, non-ancestor target, forged event, dirty conflict, or symlink", async (t) => {
  const f = await setupPausedBuildFixture(t, "guards");
  try {
    // 1. Wrong expectedIntegrationRevision CAS
    await assert.rejects(
      executeOwnerBaselineSync(
        { runId: f.runId, schedulerStore: f.store, integrationManager: f.integrationManager, workspaceManager: f.workspaceManager },
        {
          targetIntegrationRevision: f.targetIntegrationRevision,
          sourceMainRevision: f.sourceMainRevision,
          expectedIntegrationRevision: f.baselineRevision,
          expectedCanonicalHead: f.s1,
          authorizedBy: "local-user",
          reason: "bad CAS",
        },
      ),
      /CAS mismatch/i,
    );

    // 2. Non-ancestor target (passing sourceMainRevision directly, which lacks S1 / accepted T-1!)
    await assert.rejects(
      executeOwnerBaselineSync(
        { runId: f.runId, schedulerStore: f.store, integrationManager: f.integrationManager, workspaceManager: f.workspaceManager },
        {
          targetIntegrationRevision: f.sourceMainRevision,
          sourceMainRevision: f.sourceMainRevision,
          expectedIntegrationRevision: f.r1,
          expectedCanonicalHead: f.s1,
          authorizedBy: "local-user",
          reason: "drops accepted tasks",
        },
      ),
      /not a descendant of current integration HEAD/i,
    );

    // 3. Forged kernel event without ownerAuthorized: true is refused
    assert.throws(
      () =>
        f.store.append({
          runId: f.runId,
          type: "integration.baseline_synced",
          occurredAt: "2026-12-03T00:05:00.000Z",
          actor: { role: "runner", id: "build-runtime" },
          idempotencyKey: "forged-1",
          payload: {
            ownerAuthorized: false,
            syncId: "forged",
            authorizedBy: "nobody",
            reason: "forged",
            previousIntegrationRevision: f.r1,
            previousCanonicalHead: f.s1,
            sourceMainRevision: f.sourceMainRevision,
            newIntegrationRevision: f.targetIntegrationRevision,
            migratedTasks: [],
          },
        }),
      /owner authorization/i,
    );

    // 4. Introduce an untracked symlink in T-DX3 -> must fail closed and leave Git/SQLite/original worktree untouched
    const symPath = join(f.dx3Ws.path, "evil-link.txt");
    try {
      symlinkSync(join(f.project, "existing.txt"), symPath);
      await assert.rejects(
        executeOwnerBaselineSync(
          { runId: f.runId, schedulerStore: f.store, integrationManager: f.integrationManager, workspaceManager: f.workspaceManager },
          {
            targetIntegrationRevision: f.targetIntegrationRevision,
            sourceMainRevision: f.sourceMainRevision,
            expectedIntegrationRevision: f.r1,
            expectedCanonicalHead: f.s1,
            authorizedBy: "local-user",
            reason: "symlink refusal test",
          },
        ),
        /non-regular untracked entry/i,
      );
      assert.equal(f.integrationManager.revision, f.s1);
      assert.equal(rebuildSchedulerProjection(f.store.readRun(f.runId)).integrationRevision, f.r1);
    } catch (err) {
      // On Windows without Developer Mode, symlinkSync for files can throw EPERM; skip only symlink creation if EPERM.
      if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
    } finally {
      rmSync(symPath, { force: true });
    }

    // 5. Introduce a conflicting edit on line 3 of shared.ts (same line main changed!) -> 3-way apply fails closed & rolls back staged worktree
    writeFileSync(
      join(f.dx3Ws.path, "shared.ts"),
      readFileSync(join(f.dx3Ws.path, "shared.ts"), "utf8").replace("export const alpha = 1;", "export const alpha = 999;"),
      "utf8",
    );
    await assert.rejects(
      executeOwnerBaselineSync(
        { runId: f.runId, schedulerStore: f.store, integrationManager: f.integrationManager, workspaceManager: f.workspaceManager },
        {
          targetIntegrationRevision: f.targetIntegrationRevision,
          sourceMainRevision: f.sourceMainRevision,
          expectedIntegrationRevision: f.r1,
          expectedCanonicalHead: f.s1,
          authorizedBy: "local-user",
          reason: "conflict refusal test",
        },
      ),
      /3-way patch reapply failed|unresolved conflict/i,
    );
    assert.equal(f.integrationManager.revision, f.s1, "integration branch untouched on conflict");
    assert.equal(rebuildSchedulerProjection(f.store.readRun(f.runId)).integrationRevision, f.r1);
    assert.equal(sha256(readFileSync(join(f.dx3Ws.path, "dx3-untracked.txt"), "utf8")), sha256("pure untracked bytes\n"));
  } finally {
    f.store.close();
  }
});

test("Sync Build with Main crash recovery: rolls back prepared & git_advancing crashes, and rolls forward scheduler_committing crash", async (t) => {
  // Case A: Crash right after prepared journal written -> reopen rolls back staged worktree & clears journal
  {
    const f = await setupPausedBuildFixture(t, "crash-prepared");
    let stagedPath = "";
    try {
      await assert.rejects(
        executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
            faultHooks: {
              afterPrepared: (journal) => {
                stagedPath = journal.stagedWorkspaces[0]!.workspacePath;
                throw new BaselineSyncSimulatedCrashError("crash after prepared");
              },
            },
          },
          {
            syncId: "sync-crash-prep",
            targetIntegrationRevision: f.targetIntegrationRevision,
            sourceMainRevision: f.sourceMainRevision,
            expectedIntegrationRevision: f.r1,
            expectedCanonicalHead: f.s1,
            authorizedBy: "local-user",
            reason: "crash prepared test",
          },
        ),
        BaselineSyncSimulatedCrashError,
      );
      assert.equal(existsSync(stagedPath), true, "staged worktree exists at simulated crash");
      const rec = await recoverInterruptedBaselineSync({
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      });
      assert.equal(rec.recovered, true);
      assert.equal(rec.action, "rolled_back_interrupted_sync");
      assert.equal(existsSync(stagedPath), false, "staged worktree rolled back cleanly");
      assert.equal(existsSync(f.dx3Ws.path), true, "original T-DX3 worktree untouched");
      assert.equal(f.integrationManager.revision, f.s1);
      assert.equal(rebuildSchedulerProjection(f.store.readRun(f.runId)).integrationRevision, f.r1);
    } finally {
      f.store.close();
    }
  }

  // Case B: Crash right after Git fast-forward (phase git_advancing) -> reopen rolls Git BACK to S1 + cleans staged worktree
  {
    const f = await setupPausedBuildFixture(t, "crash-git");
    let stagedPath = "";
    try {
      await assert.rejects(
        executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
            faultHooks: {
              afterGitAdvanced: (journal) => {
                stagedPath = journal.stagedWorkspaces[0]!.workspacePath;
                throw new BaselineSyncSimulatedCrashError("crash after git ff");
              },
            },
          },
          {
            syncId: "sync-crash-git",
            targetIntegrationRevision: f.targetIntegrationRevision,
            sourceMainRevision: f.sourceMainRevision,
            expectedIntegrationRevision: f.r1,
            expectedCanonicalHead: f.s1,
            authorizedBy: "local-user",
            reason: "crash git test",
          },
        ),
        BaselineSyncSimulatedCrashError,
      );
      assert.equal(f.integrationManager.revision, f.targetIntegrationRevision);
      const rec = await recoverInterruptedBaselineSync({
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      });
      assert.equal(rec.recovered, true);
      assert.equal(rec.action, "rolled_back_interrupted_sync");
      assert.equal(f.integrationManager.revision, f.s1, "Git branch rolled back atomically to S1");
      assert.equal(existsSync(stagedPath), false);
      assert.equal(rebuildSchedulerProjection(f.store.readRun(f.runId)).integrationRevision, f.r1);
    } finally {
      f.store.close();
    }
  }

  // Case C: Crash at beforeSchedulerCommit (phase scheduler_committing, Git at M) -> reopen rolls forward idempotently!
  {
    const f = await setupPausedBuildFixture(t, "crash-sched");
    try {
      await assert.rejects(
        executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
            faultHooks: {
              beforeSchedulerCommit: () => {
                throw new BaselineSyncSimulatedCrashError("crash before scheduler commit");
              },
            },
          },
          {
            syncId: "sync-crash-sched",
            targetIntegrationRevision: f.targetIntegrationRevision,
            sourceMainRevision: f.sourceMainRevision,
            expectedIntegrationRevision: f.r1,
            expectedCanonicalHead: f.s1,
            authorizedBy: "local-user",
            reason: "crash scheduler commit test",
          },
        ),
        BaselineSyncSimulatedCrashError,
      );
      const rec = await recoverInterruptedBaselineSync({
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      });
      assert.equal(rec.recovered, true);
      assert.equal(rec.action, "rolled_forward_scheduler_commit");
      assert.equal(f.integrationManager.revision, f.targetIntegrationRevision);
      const proj = rebuildSchedulerProjection(f.store.readRun(f.runId));
      assert.equal(proj.integrationRevision, f.targetIntegrationRevision);
      assert.equal(proj.status, "paused");
      assert.equal(proj.tasks["T-DX3"]?.attempt, 2);
      assert.equal(proj.tasks["T-DX3"]?.workspaceBaselineRevision, f.targetIntegrationRevision);
    } finally {
      f.store.close();
    }
  }

  // Case D: Crash during `preparing` (before any worktree created, or half-staged) -> reopen rolls back & cleans journal
  {
    const f = await setupPausedBuildFixture(t, "crash-preparing");
    try {
      await assert.rejects(
        executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
            faultHooks: {
              afterPreparing: () => {
                throw new BaselineSyncSimulatedCrashError("crash after preparing");
              },
            },
          },
          {
            syncId: "sync-crash-preparing",
            targetIntegrationRevision: f.targetIntegrationRevision,
            sourceMainRevision: f.sourceMainRevision,
            expectedIntegrationRevision: f.r1,
            expectedCanonicalHead: f.s1,
            authorizedBy: "local-user",
            reason: "crash preparing test",
          },
        ),
        BaselineSyncSimulatedCrashError,
      );
      const rec = await recoverInterruptedBaselineSync({
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      });
      assert.equal(rec.recovered, true);
      assert.equal(rec.action, "rolled_back_interrupted_sync");
      assert.equal(f.integrationManager.revision, f.s1);
    } finally {
      f.store.close();
    }
  }
});

test("Sync Build with Main refuses when projectHandoff is requested and retains journal if rollback fails", async (t) => {
  // 1. Refuse when projectHandoff.status === "requested" (B4) on a paused plan_only run awaiting handoff choice
  const f = await setupPausedBuildFixture(t, "handoff-rollback");
  try {
    const handoffRunId = "run_handoff_pending";
    const handoffStore = new SqliteSchedulerStore(join(f.state, "handoff-scheduler.sqlite"));
    f.onCleanup(() => handoffStore.close());
    handoffStore.append({
      runId: handoffRunId,
      type: "project_docs.policy_configured",
      occurredAt: "2026-12-03T00:00:00.000Z",
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: "ho-docs",
      payload: { version: 2 },
    });
    handoffStore.append({
      runId: handoffRunId,
      type: "run.initialized",
      occurredAt: "2026-12-03T00:00:00.250Z",
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: "ho-start",
      payload: {
        objective: "Plan-only handoff test",
      },
    });
    handoffStore.append({
      runId: handoffRunId,
      type: "run.policy_configured",
      occurredAt: "2026-12-03T00:00:00.500Z",
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: "ho-policy",
      payload: { runPolicy: "plan_only" },
    });
    handoffStore.append({
      runId: handoffRunId,
      type: "plan.created",
      occurredAt: "2026-12-03T00:00:01.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "ho-plan",
      payload: {
        revision: 1,
        tasks: [
          {
            id: "T-PLAN",
            objective: "Plan task",
            status: "planned",
            dependencies: [],
            requiredCapabilities: [],
            acceptanceCriteria: [{ id: "C1", text: "ok" }],
            acceptanceCriteriaVersion: 1,
          },
        ],
      },
    });
    handoffStore.append({
      runId: handoffRunId,
      type: "project.handoff_requested",
      occurredAt: "2026-12-03T00:00:02.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "ho-req",
      payload: {
        summary: "Ready for handoff selection",
      },
    });
    await assert.rejects(
      executeOwnerBaselineSync(
        {
          runId: handoffRunId,
          schedulerStore: handoffStore,
          integrationManager: f.integrationManager,
          workspaceManager: f.workspaceManager,
        },
        {
          targetIntegrationRevision: f.targetIntegrationRevision,
          sourceMainRevision: f.sourceMainRevision,
          expectedIntegrationRevision: f.r1,
          expectedCanonicalHead: f.s1,
          authorizedBy: "local-user",
          reason: "must refuse requested handoff",
        },
      ),
      /project handoff/i,
    );
  } finally {
    f.store.close();
  }

  // 2. Rollback failure retains the journal on disk rather than silently clearing it (B1)
  const f2 = await setupPausedBuildFixture(t, "rollback-retain");
  try {
    const failingWorkspaceManager = Object.create(f2.workspaceManager) as WorkspaceManager;
    failingWorkspaceManager.rollbackStagedMigrationWorkspace = async () => {
      throw new Error("simulated_rollback_failure");
    };
    await assert.rejects(
      executeOwnerBaselineSync(
        {
          runId: f2.runId,
          schedulerStore: f2.store,
          integrationManager: f2.integrationManager,
          workspaceManager: failingWorkspaceManager,
          faultHooks: {
            afterPrepared() {
              throw new BaselineSyncSimulatedCrashError("crash after prepared");
            },
          },
        },
        {
          syncId: "rollback-fail-1",
          targetIntegrationRevision: f2.targetIntegrationRevision,
          sourceMainRevision: f2.sourceMainRevision,
          expectedIntegrationRevision: f2.r1,
          expectedCanonicalHead: f2.s1,
          authorizedBy: "local-user",
          reason: "verify journal retained when rollback fails",
        },
      ),
      /simulated_rollback_failure|crash after prepared/i,
    );
    const retained = await f2.integrationManager.readBaselineSyncJournal<{ syncId: string }>();
    assert.ok(retained, "journal must be retained on disk when rollback fails");
    assert.equal(retained.syncId, "rollback-fail-1");
    // Now real startup recovery with healthy workspaceManager cleans it up cleanly
    const rec = await recoverInterruptedBaselineSync({
      runId: f2.runId,
      schedulerStore: f2.store,
      integrationManager: f2.integrationManager,
      workspaceManager: f2.workspaceManager,
    });
    assert.equal(rec.recovered, true);
    assert.equal(rec.action, "rolled_back_interrupted_sync");
    assert.equal(await f2.integrationManager.readBaselineSyncJournal(), undefined);
  } finally {
    f2.store.close();
  }
});

test("Sync Build with Main control plane: HTTP 409 on refusal, HTTP 200 on valid sync, and manager refuses quarantined/historical runs", async (t) => {
  const f = await setupPausedBuildFixture(t, "http");
  const specs = new SqliteBuildSpecStore(join(f.state, "specs.sqlite"));
  const eventStore = new SqliteEventStore(join(f.state, "events.sqlite"));
  const supervisor = new RunSupervisor(eventStore);
  const gitReady: GitPreflightResult = {
    available: true,
    version: "2.45.1.windows.1",
    code: "git_ready",
    reason: null,
  };
  const mockRuntime = {
    id: f.runId,
    projection: () => rebuildSchedulerProjection(f.store.readRun(f.runId)),
  } as unknown as import("../src/build-runtime.js").BuildRuntime;
  let ownerRecoveryBlockers: { processId: string; pid: number; ownerId: string; command: string; startedAt: string }[] = [];
  const manager = new NativeBuildManager({
    specs,
    createRuntime: async () => ({
      runtime: mockRuntime,
      usage: () => ({} as never),
      observability: async () => ({} as never),
      transcript: async () => ({} as never),
      files: async () => ({} as never),
      compact: () => undefined,
      projectHandoff: async () => ({} as never),
      ownerRecovery: {
        inspect: async () => ownerRecoveryBlockers as never,
        acknowledge: async () => ({ acknowledgedProcessIds: [], remaining: [] }),
        setQuarantined: () => undefined,
      },
      syncBaseline: async (req) =>
        await executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
          },
          req,
        ),
      cleanup: () => undefined,
      close: () => undefined,
    }),
  });
  await manager.create({
    version: 2,
    runId: f.runId,
    projectId: "project-1",
    objective: "Sync HTTP test",
    permissionProfile: "full",
    budgetLimits: {},
    architectRuntimeId: "r-arch",
    workerRuntimeIds: ["r-work"],
    verifierRuntimeIds: ["r-ver"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 2,
    runPolicy: "finish",
    createdAt: "2026-12-03T00:00:00.000Z",
    idempotencyKey: "spec-http-1",
  });

  const server = new ControlServer({
    token: "secret-sync-token",
    supervisor,
    builds: manager,
    checkGit: async () => gitReady,
    bootstrapRun: async () => ({
      baselineRevision: f.baselineRevision,
      baselineRef: `refs/aiboard/runs/${f.runId}/baseline`,
    }),
  });
  const address = await server.start(0);
  f.onCleanup(async () => {
    await server.close();
    await manager.close();
    supervisor.close();
    specs.close();
  });
  const baseUrl = address.url;
  const createRunRes = await fetch(`${baseUrl}/v2/runs`, {
    method: "POST",
    headers: {
      Authorization: "Bearer secret-sync-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runId: f.runId,
      projectPath: f.project,
      permissionProfile: "full",
      idempotencyKey: "create-http-run-1",
    }),
  });
  assert.equal(createRunRes.status, 201);

  // 1. Quarantined run with unacknowledged dead-supervisor processes is refused (B5)
  ownerRecoveryBlockers = [
    { processId: "proc-1", pid: 99999, ownerId: "worker_T-DX3_1", command: "node", startedAt: "2026-12-03T00:00:00.000Z" },
  ];
  await assert.rejects(
    manager.syncBuildBaseline(f.runId, {
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "local-user",
      reason: "must refuse quarantined run",
    }),
    (err: unknown) => err instanceof OwnerProcessRecoveryRequiredError,
  );
  ownerRecoveryBlockers = [];

  // 2. Wrong CAS returns HTTP 409 (not 500!) with typed baseline_sync_refused code
  const badRes = await fetch(`${baseUrl}/v2/runs/${f.runId}/build/sync-baseline`, {
    method: "POST",
    headers: {
      Authorization: "Bearer secret-sync-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.baselineRevision,
      expectedCanonicalHead: f.s1,
      authorizedBy: "local-user",
      reason: "bad CAS via HTTP",
    }),
  });
  assert.equal(badRes.status, 409);
  const badBody = (await badRes.json()) as { code?: string; error?: string };
  assert.equal(badBody.code, "baseline_sync_refused");
  assert.match(badBody.error ?? "", /CAS mismatch/i);

  // 3. Valid owner-authorized sync returns HTTP 200, migrates T-DX3, and stays paused
  const okRes = await fetch(`${baseUrl}/v2/runs/${f.runId}/build/sync-baseline`, {
    method: "POST",
    headers: {
      Authorization: "Bearer secret-sync-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      syncId: "http-sync-1",
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "local-user",
      reason: "valid HTTP sync",
    }),
  });
  assert.equal(okRes.status, 200, await okRes.clone().text());
  const okBody = (await okRes.json()) as { status: string; resumed: boolean; newIntegrationRevision: string };
  assert.equal(okBody.status, "paused");
  assert.equal(okBody.resumed, false);
  assert.equal(okBody.newIntegrationRevision, f.targetIntegrationRevision);

  // 4. Direct rollback-failure guard: verify error thrown if workspaceRoot itself is passed to rollbackStagedMigrationWorkspace
  const fakePlanned = f.workspaceManager.planStagedTaskWorkspace("T-FAKE", "T-FAKE:attempt:99");
  await assert.rejects(
    f.workspaceManager.rollbackStagedMigrationWorkspace({
      workspacePath: join(fakePlanned.path, ".."),
      branch: fakePlanned.branch,
      expectedBaselineRevision: f.targetIntegrationRevision,
    }),
    /escaped workspaceRoot/i,
  );
  // Also refuse non-task branch deletion
  await assert.rejects(
    f.workspaceManager.rollbackStagedMigrationWorkspace({
      workspacePath: fakePlanned.path,
      branch: "refs/heads/main",
      expectedBaselineRevision: f.targetIntegrationRevision,
    }),
    /outside run task branch namespace/i,
  );
  assert.equal(new BaselineSyncError("x").status, 409);

  // 5. Historical terminal handle is refused with BaselineSyncError (B5)
  const histSpecs = new SqliteBuildSpecStore(join(f.state, "hist-specs.sqlite"));
  f.onCleanup(() => histSpecs.close());
  const histManager = new NativeBuildManager({
    specs: histSpecs,
    shouldRecoverSpec: () => false,
    createRuntime: async () => {
      throw new Error("should not create live runtime for historical handle");
    },
    terminalStateForHistoricalSpec: () => "completed",
    createHistoricalRuntime: async () => ({
      runtime: {
        id: "run_hist_sync",
        projection: () => rebuildSchedulerProjection(f.store.readRun(f.runId)),
      } as unknown as import("../src/build-runtime.js").BuildRuntime,
      historical: true,
      usage: () => ({} as never),
      observability: async () => ({} as never),
      transcript: async () => ({} as never),
      files: async () => ({} as never),
      compact: () => undefined,
      projectHandoff: async () => ({} as never),
      cleanup: () => undefined,
      close: () => undefined,
    }),
  });
  histSpecs.save({
    version: 2,
    runId: "run_hist_sync",
    projectId: "project-1",
    objective: "Historical sync refusal test",
    permissionProfile: "full",
    budgetLimits: {},
    architectRuntimeId: "r-arch",
    workerRuntimeIds: ["r-work"],
    verifierRuntimeIds: ["r-ver"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 2,
    runPolicy: "finish",
    createdAt: "2026-12-03T00:00:00.000Z",
    idempotencyKey: "spec-hist-1",
  });
  f.onCleanup(async () => await histManager.close());
  await histManager.recover();
  await assert.rejects(
    histManager.syncBuildBaseline("run_hist_sync", {
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "local-user",
      reason: "must refuse historical handle",
    }),
    (err: unknown) => err instanceof BaselineSyncError && /historical|not supported/i.test(err.message),
  );
});

test("Sync Build with Main audited resolvedFileOverrides: resolves genuine 3-way conflict with CAS, refuses stale/non-conflict/unsafe overrides, preserves original worktree, and survives crash/reopen", async (t) => {
  const f = await setupPausedBuildFixture(t, "override-pos");
  // Introduce a genuine overlapping conflict on shared.ts line 3 AND a disjoint edit on existing.txt
  const dx3ConflictingShared = [
    "// line 1",
    "// line 2",
    "export const alpha = 999; // T-DX3 conflict",
    "// line 4",
    "// line 5",
    "// line 6",
    "// line 7",
    "// line 8",
    "// line 9",
    "// line 10",
    "export const beta = 200; // T-DX3 edit",
    "",
  ].join("\n");
  writeFileSync(join(f.dx3Ws.path, "shared.ts"), dx3ConflictingShared, "utf8");
  writeFileSync(join(f.dx3Ws.path, "existing.txt"), "base\n+ T-DX3 non-conflicting edit\n", "utf8");

  const origSharedBytes = readFileSync(join(f.dx3Ws.path, "shared.ts"));
  const origExistingBytes = readFileSync(join(f.dx3Ws.path, "existing.txt"));
  const expectedSourceBlobSha256 = createHash("sha256").update(origSharedBytes).digest("hex");

  // Compute target blob SHA-256 directly from M_reconciled
  const targetSharedRaw = (
    await runGit({ cwd: f.project, args: ["show", `${f.targetIntegrationRevision}:shared.ts`] })
  ).stdout;
  const expectedTargetBlobSha256 = sha256(targetSharedRaw);

  const resolvedContent = [
    "// main header updated",
    "// line 2",
    "export const alpha = 100 + 999; // merged main + T-DX3",
    "// line 4",
    "// line 5",
    "// line 6",
    "// line 7",
    "// line 8",
    "// line 9",
    "// line 10",
    "export const beta = 200; // T-DX3 edit",
    "",
  ].join("\n");
  const resolvedContentSha256 = sha256(resolvedContent);

  // 1. Without resolvedFileOverrides, sync MUST fail closed on the conflict
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "must fail without override",
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /3-way patch reapply failed/i.test(err.message),
  );

  // 2. Negative: stale source blob SHA-256 refused
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "stale source sha",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256: "0".repeat(64),
            expectedTargetBlobSha256,
            resolvedContent,
            resolvedContentSha256,
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /source CAS mismatch/i.test(err.message),
  );

  // 3. Negative: stale target blob SHA-256 refused & staged workspace rolled back cleanly
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "stale target sha",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256,
            expectedTargetBlobSha256: "f".repeat(64),
            resolvedContent,
            resolvedContentSha256,
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /target CAS mismatch/i.test(err.message),
  );

  // 4. Negative: mismatched resolvedContentSha256 refused
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "bad resolved digest",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256,
            expectedTargetBlobSha256,
            resolvedContent,
            resolvedContentSha256: "a".repeat(64),
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /digest mismatch/i.test(err.message),
  );

  // 5. Negative: conflict markers inside resolvedContent refused
  const withMarkers = `${resolvedContent}\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> other\n`;
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "conflict markers refused",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256,
            expectedTargetBlobSha256,
            resolvedContent: withMarkers,
            resolvedContentSha256: sha256(withMarkers),
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /conflict markers/i.test(err.message),
  );

  // 6. Negative (anti-bypass): override targeting non-conflicting existing.txt is refused!
  const existingSourceSha = createHash("sha256").update(origExistingBytes).digest("hex");
  const existingTargetRaw = (
    await runGit({ cwd: f.project, args: ["show", `${f.targetIntegrationRevision}:existing.txt`] })
  ).stdout;
  const smuggledExisting = "smuggled arbitrary content\n";
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "anti-bypass non-conflicting file",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256,
            expectedTargetBlobSha256,
            resolvedContent,
            resolvedContentSha256,
          },
          {
            taskId: "T-DX3",
            relativePath: "existing.txt",
            expectedSourceBlobSha256: existingSourceSha,
            expectedTargetBlobSha256: sha256(existingTargetRaw),
            resolvedContent: smuggledExisting,
            resolvedContentSha256: sha256(smuggledExisting),
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /applied cleanly without conflict/i.test(err.message),
  );

  // 7. Negative: unsafe paths, unknown task, and untracked file overrides refused
  for (const badOverride of [
    { taskId: "T-1", relativePath: "shared.ts" }, // accepted task, not waiting_guidance
    { taskId: "T-DX3", relativePath: "../outside.ts" },
    { taskId: "T-DX3", relativePath: ".git/config" },
    { taskId: "T-DX3", relativePath: "dx3-untracked.txt" },
  ]) {
    await assert.rejects(
      executeOwnerBaselineSync(
        {
          runId: f.runId,
          schedulerStore: f.store,
          integrationManager: f.integrationManager,
          workspaceManager: f.workspaceManager,
        },
        {
          targetIntegrationRevision: f.targetIntegrationRevision,
          sourceMainRevision: f.sourceMainRevision,
          expectedIntegrationRevision: f.r1,
          expectedCanonicalHead: f.s1,
          authorizedBy: "owner",
          reason: `bad override ${badOverride.taskId}:${badOverride.relativePath}`,
          resolvedFileOverrides: [
            {
              taskId: badOverride.taskId,
              relativePath: badOverride.relativePath,
              expectedSourceBlobSha256,
              expectedTargetBlobSha256,
              resolvedContent,
              resolvedContentSha256,
            },
          ],
        },
      ),
      BaselineSyncError,
    );
  }

  // 8. Crash recovery after prepared WITH resolvedFileOverrides rolls back staged worktree cleanly
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
        faultHooks: {
          afterPrepared() {
            throw new BaselineSyncSimulatedCrashError("crash after prepared with override");
          },
        },
      },
      {
        syncId: "override-crash-1",
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "crash test with override",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256,
            expectedTargetBlobSha256,
            resolvedContent,
            resolvedContentSha256,
          },
        ],
      },
    ),
    BaselineSyncSimulatedCrashError,
  );
  const rec = await recoverInterruptedBaselineSync({
    runId: f.runId,
    schedulerStore: f.store,
    integrationManager: f.integrationManager,
    workspaceManager: f.workspaceManager,
  });
  assert.equal(rec.recovered, true);
  assert.equal(rec.action, "rolled_back_interrupted_sync");
  assert.equal(f.integrationManager.revision, f.s1);

  // 9. Positive path: valid owner-supplied conflict override succeeds cleanly
  const ok = await executeOwnerBaselineSync(
    {
      runId: f.runId,
      schedulerStore: f.store,
      integrationManager: f.integrationManager,
      workspaceManager: f.workspaceManager,
    },
    {
      syncId: "override-sync-1",
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "owner",
      reason: "Option A audited conflict resolution on shared.ts",
      resolvedFileOverrides: [
        {
          taskId: "T-DX3",
          relativePath: "shared.ts",
          expectedSourceBlobSha256,
          expectedTargetBlobSha256,
          resolvedContent,
          resolvedContentSha256,
        },
      ],
    },
  );
  assert.equal(ok.status, "paused");
  assert.equal(ok.resumed, false);
  assert.equal(ok.newIntegrationRevision, f.targetIntegrationRevision);
  const dx3Migrated = ok.migratedTasks.find((m) => m.taskId === "T-DX3");
  assert.ok(dx3Migrated);
  assert.equal(dx3Migrated.resolvedFileOverrides?.length, 1);
  assert.deepEqual(dx3Migrated.resolvedFileOverrides?.[0], {
    relativePath: "shared.ts",
    expectedSourceBlobSha256,
    expectedTargetBlobSha256,
    resolvedContentSha256,
  });
  // All dirty files preserved in staged T-DX3:attempt:2 with exact resolved content + clean existing.txt + untracked
  assert.ok(dx3Migrated.newWorkspacePath);
  assert.equal(readFileSync(join(dx3Migrated.newWorkspacePath, "shared.ts"), "utf8"), resolvedContent);
  assert.equal(
    readFileSync(join(dx3Migrated.newWorkspacePath, "existing.txt"), "utf8"),
    "base\n+ T-DX3 non-conflicting edit\n",
  );
  assert.equal(existsSync(join(dx3Migrated.newWorkspacePath, "dx3-untracked.txt")), true);
  // Original T-DX3:attempt:1 untouched byte-for-byte
  assert.deepEqual(readFileSync(join(f.dx3Ws.path, "shared.ts")), origSharedBytes);
  assert.deepEqual(readFileSync(join(f.dx3Ws.path, "existing.txt")), origExistingBytes);

  // 10. Idempotent replay succeeds with identical override digests, and refuses different override digests
  const replay = await executeOwnerBaselineSync(
    {
      runId: f.runId,
      schedulerStore: f.store,
      integrationManager: f.integrationManager,
      workspaceManager: f.workspaceManager,
    },
    {
      syncId: "override-sync-1",
      targetIntegrationRevision: f.targetIntegrationRevision,
      sourceMainRevision: f.sourceMainRevision,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "owner",
      reason: "idempotent replay",
      resolvedFileOverrides: [
        {
          taskId: "T-DX3",
          relativePath: "shared.ts",
          expectedSourceBlobSha256,
          expectedTargetBlobSha256,
          resolvedContent,
          resolvedContentSha256,
        },
      ],
    },
  );
  assert.equal(replay.idempotentReplay, true);
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        syncId: "override-sync-1",
        targetIntegrationRevision: f.targetIntegrationRevision,
        sourceMainRevision: f.sourceMainRevision,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "mismatched replay without overrides",
      },
    ),
    /idempotency conflict/i,
  );

  // 11. Survives SQLite reopen with durable audit trail intact
  f.store.close();
  const reopened = new SqliteSchedulerStore(f.dbPath, {
    evidenceStore: f.evidenceStore,
    validateExecutionProfile: acceptFinalVerificationProfile,
  });
  f.onCleanup(() => reopened.close());
  const proj = rebuildSchedulerProjection(reopened.readRun(f.runId));
  assert.equal(proj.status, "paused");
  assert.equal(proj.integrationRevision, f.targetIntegrationRevision);
  assert.equal(proj.tasks["T-1"]?.status, "integrated");
  assert.equal(proj.tasks["T-DX3"]?.attempt, 2);
  assert.equal(proj.baselineSyncs?.[0]?.migratedTasks.find((m) => m.taskId === "T-DX3")?.resolvedFileOverrides?.[0]?.resolvedContentSha256, resolvedContentSha256);
});

test("Sync Build with Main refuses unexpected conflict in a second un-overridden file and validates resolvedFileOverrides over HTTP", async (t) => {
  const f = await setupPausedBuildFixture(t, "override-http");
  // Also make main modify existing.txt in a new target commit so BOTH shared.ts AND existing.txt conflict!
  writeFileSync(join(f.project, "existing.txt"), "main-conflicting-base\n", "utf8");
  await runGit({ cwd: f.project, args: ["add", "existing.txt"] });
  await runGit({ cwd: f.project, args: ["commit", "-m", "main edits existing.txt"], env: GIT_ENV });
  const main2 = await gitText(f.project, ["rev-parse", "HEAD"]);
  const recDir = join(f.root, "rec-wt-2");
  await runGit({ cwd: f.project, args: ["worktree", "add", "-b", "reconcile-http-2", recDir, f.s1] });
  await runGit({ cwd: recDir, args: ["merge", "--no-ff", "-m", "reconcile S1 + main2", main2], env: GIT_ENV });
  const target2 = await gitText(recDir, ["rev-parse", "HEAD"]);
  await runGit({ cwd: f.project, args: ["worktree", "remove", "--force", recDir] });

  // Conflicting edits in T-DX3 on BOTH shared.ts and existing.txt
  writeFileSync(
    join(f.dx3Ws.path, "shared.ts"),
    [
      "// line 1",
      "// line 2",
      "export const alpha = 777;",
      "// line 4",
      "// line 5",
      "// line 6",
      "// line 7",
      "// line 8",
      "// line 9",
      "// line 10",
      "export const beta = 200;",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(f.dx3Ws.path, "existing.txt"), "dx3-conflicting-base\n", "utf8");

  const sharedSourceSha = createHash("sha256").update(readFileSync(join(f.dx3Ws.path, "shared.ts"))).digest("hex");
  const sharedTargetRaw = (await runGit({ cwd: f.project, args: ["show", `${target2}:shared.ts`] })).stdout;
  const sharedResolved = "// main header updated\nexport const alpha = 100 + 777;\nexport const beta = 200;\n";
  const existingSourceSha = createHash("sha256").update(readFileSync(join(f.dx3Ws.path, "existing.txt"))).digest("hex");
  const existingTargetRaw = (await runGit({ cwd: f.project, args: ["show", `${target2}:existing.txt`] })).stdout;
  const existingResolved = "main-conflicting-base + dx3-conflicting-base\n";

  // Supplying override ONLY for shared.ts MUST still fail closed because existing.txt conflicts unexpectedly!
  await assert.rejects(
    executeOwnerBaselineSync(
      {
        runId: f.runId,
        schedulerStore: f.store,
        integrationManager: f.integrationManager,
        workspaceManager: f.workspaceManager,
      },
      {
        targetIntegrationRevision: target2,
        sourceMainRevision: main2,
        expectedIntegrationRevision: f.r1,
        expectedCanonicalHead: f.s1,
        authorizedBy: "owner",
        reason: "unexpected conflict in second file must fail closed",
        resolvedFileOverrides: [
          {
            taskId: "T-DX3",
            relativePath: "shared.ts",
            expectedSourceBlobSha256: sharedSourceSha,
            expectedTargetBlobSha256: sha256(sharedTargetRaw),
            resolvedContent: sharedResolved,
            resolvedContentSha256: sha256(sharedResolved),
          },
        ],
      },
    ),
    (err: unknown) => err instanceof BaselineSyncError && /3-way patch reapply failed/i.test(err.message),
  );

  // Now test HTTP route with malformed override (400) and valid overrides for both conflicts (200)
  const specs = new SqliteBuildSpecStore(join(f.state, "specs-ov.sqlite"));
  const eventStore = new SqliteEventStore(join(f.state, "events-ov.sqlite"));
  const supervisor = new RunSupervisor(eventStore);
  const mockRuntime = {
    id: f.runId,
    projection: () => rebuildSchedulerProjection(f.store.readRun(f.runId)),
  } as unknown as import("../src/build-runtime.js").BuildRuntime;
  const manager = new NativeBuildManager({
    specs,
    createRuntime: async () => ({
      runtime: mockRuntime,
      usage: () => ({} as never),
      observability: async () => ({} as never),
      transcript: async () => ({} as never),
      files: async () => ({} as never),
      compact: () => undefined,
      projectHandoff: async () => ({} as never),
      syncBaseline: async (req) =>
        await executeOwnerBaselineSync(
          {
            runId: f.runId,
            schedulerStore: f.store,
            integrationManager: f.integrationManager,
            workspaceManager: f.workspaceManager,
          },
          req,
        ),
      cleanup: () => undefined,
      close: () => undefined,
    }),
  });
  await manager.create({
    version: 2,
    runId: f.runId,
    projectId: "project-1",
    objective: "HTTP override test",
    permissionProfile: "full",
    budgetLimits: {},
    architectRuntimeId: "r-arch",
    workerRuntimeIds: ["r-work"],
    verifierRuntimeIds: ["r-ver"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 2,
    runPolicy: "finish",
    createdAt: "2026-12-03T00:00:00.000Z",
    idempotencyKey: "spec-ov-1",
  });
  const server = new ControlServer({
    token: "secret-ov-token",
    supervisor,
    builds: manager,
    checkGit: async () => ({ available: true, version: "2.45.1", code: "git_ready", reason: null }),
    bootstrapRun: async () => ({ baselineRevision: f.baselineRevision, baselineRef: `refs/aiboard/runs/${f.runId}/baseline` }),
  });
  const address = await server.start(0);
  f.onCleanup(async () => {
    await server.close();
    await manager.close();
    supervisor.close();
    specs.close();
  });
  const createRes = await fetch(`${address.url}/v2/runs`, {
    method: "POST",
    headers: { Authorization: "Bearer secret-ov-token", "Content-Type": "application/json" },
    body: JSON.stringify({ runId: f.runId, projectPath: f.project, permissionProfile: "full", idempotencyKey: "cr-ov-1" }),
  });
  assert.equal(createRes.status, 201);

  // Extra unexpected key in override -> HTTP 400
  const badHttp = await fetch(`${address.url}/v2/runs/${f.runId}/build/sync-baseline`, {
    method: "POST",
    headers: { Authorization: "Bearer secret-ov-token", "Content-Type": "application/json" },
    body: JSON.stringify({
      targetIntegrationRevision: target2,
      sourceMainRevision: main2,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "owner",
      reason: "malformed override key",
      resolvedFileOverrides: [
        {
          taskId: "T-DX3",
          relativePath: "shared.ts",
          expectedSourceBlobSha256: sharedSourceSha,
          expectedTargetBlobSha256: sha256(sharedTargetRaw),
          resolvedContent: sharedResolved,
          resolvedContentSha256: sha256(sharedResolved),
          extraBypassFlag: true,
        },
      ],
    }),
  });
  assert.equal(badHttp.status, 400);

  // Valid overrides for both conflicting files -> HTTP 200
  const okHttp = await fetch(`${address.url}/v2/runs/${f.runId}/build/sync-baseline`, {
    method: "POST",
    headers: { Authorization: "Bearer secret-ov-token", "Content-Type": "application/json" },
    body: JSON.stringify({
      syncId: "http-ov-ok-1",
      targetIntegrationRevision: target2,
      sourceMainRevision: main2,
      expectedIntegrationRevision: f.r1,
      expectedCanonicalHead: f.s1,
      authorizedBy: "owner",
      reason: "valid dual-conflict override via HTTP",
      resolvedFileOverrides: [
        {
          taskId: "T-DX3",
          relativePath: "shared.ts",
          expectedSourceBlobSha256: sharedSourceSha,
          expectedTargetBlobSha256: sha256(sharedTargetRaw),
          resolvedContent: sharedResolved,
          resolvedContentSha256: sha256(sharedResolved),
        },
        {
          taskId: "T-DX3",
          relativePath: "existing.txt",
          expectedSourceBlobSha256: existingSourceSha,
          expectedTargetBlobSha256: sha256(existingTargetRaw),
          resolvedContent: existingResolved,
          resolvedContentSha256: sha256(existingResolved),
        },
      ],
    }),
  });
  assert.equal(okHttp.status, 200, await okHttp.clone().text());
  const okJson = (await okHttp.json()) as {
    status: string;
    resumed: boolean;
    migratedTasks: Array<{ taskId: string; resolvedFileOverrides?: unknown[] }>;
  };
  assert.equal(okJson.status, "paused");
  assert.equal(okJson.resumed, false);
  assert.equal(okJson.migratedTasks.find((m) => m.taskId === "T-DX3")?.resolvedFileOverrides?.length, 2);
});
