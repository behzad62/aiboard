import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { BuildRuntime } from "../src/build-runtime.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import {
  analyzePlanParallelism,
  effectiveImplementationDependencies,
  effectiveIntegrationDependencies,
  validateTaskContractGraph,
  type ExecutionTaskContract,
} from "../src/planning-contracts.js";
import { rebuildSchedulerProjection } from "../src/scheduler-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";
import type { BuildTask } from "../src/task-contracts.js";
import {
  dependencyBlockReason,
  integrationDependencyBlockReason,
  readyTaskIds,
} from "../src/task-graph.js";
import { TaskScheduler } from "../src/task-scheduler.js";
import { findClaimConflict } from "../src/task-resource-claims.js";
import {
  createChangeSet,
  IntegrationManager,
  runGit,
  WorkspaceManager,
} from "./support/git-fixture.js";

function makeContract(id: string, overrides: Partial<ExecutionTaskContract> = {}): ExecutionTaskContract {
  return {
    id,
    lineage: [],
    accountablePhaseId: "P1",
    requirementIds: ["REQ-1"],
    outcome: { user: `Deliver ${id}`, system: `${id} complete` },
    scope: { includes: [`src/${id}.ts`], excludes: ["docs/project/STATE.md"] },
    writableSurfaces: [`src/${id}.ts`],
    forbiddenSurfaces: ["docs/project/STATE.md"],
    dependencies: [],
    requiredBase: "rev-1",
    inputs: ["plan"],
    outputs: [`src/${id}.ts`],
    steps: ["implement"],
    acceptance: { criteria: [{ id: "c1", text: `${id} works` }], definitionOfDone: "tests pass" },
    validation: { targetedRationale: "unit", affectedScopeRationale: "module" },
    negativeProofApplicability: { applicable: false, rationale: "new" },
    reviewCriteria: ["review"],
    integrationChecks: ["tests"],
    cleanup: { cleanup: "none", recovery: "retry", rollback: "revert" },
    requirementCriteriaMap: [{ taskLocalCriterionId: "c1", requirementId: "REQ-1" }],
    ...overrides,
  };
}

test("P1-1: contract-first implementationDependencies vs integrationDependencies allow parallel implementation with ordered integration", () => {
  const c0 = makeContract("T-CONTRACT", { writableSurfaces: ["src/types.ts"] });
  const cA = makeContract("T-IMPL-A", {
    writableSurfaces: ["src/a.ts"],
    dependencies: ["T-CONTRACT"],
  });
  const cB = makeContract("T-IMPL-B", {
    writableSurfaces: ["src/b.ts"],
    dependencies: ["T-CONTRACT"],
    integrationDependencies: ["T-IMPL-A"],
  });

  assert.equal(validateTaskContractGraph([c0, cA, cB]).valid, true);
  assert.deepEqual(effectiveImplementationDependencies(cB), ["T-CONTRACT"]);
  assert.deepEqual(effectiveIntegrationDependencies(cB), ["T-CONTRACT", "T-IMPL-A"]);

  const cyclicA = makeContract("T-IMPL-A", {
    dependencies: ["T-CONTRACT"],
    integrationDependencies: ["T-IMPL-B"],
  });
  assert.equal(validateTaskContractGraph([c0, cyclicA, cB]).valid, false);

  const tasks: BuildTask[] = [
    { id: "T-CONTRACT", objective: "types", dependencies: [], status: "integrated", requiredCapabilities: [], attempt: 1 },
    { id: "T-IMPL-A", objective: "impl a", dependencies: ["T-CONTRACT"], status: "planned", requiredCapabilities: [], attempt: 0 },
    {
      id: "T-IMPL-B",
      objective: "impl b",
      dependencies: ["T-CONTRACT"],
      implementationDependencies: ["T-CONTRACT"],
      integrationDependencies: ["T-IMPL-A"],
      status: "planned",
      requiredCapabilities: [],
      attempt: 0,
    },
  ];
  assert.deepEqual(readyTaskIds(tasks), ["T-IMPL-A", "T-IMPL-B"]);
  assert.equal(dependencyBlockReason(tasks, "T-IMPL-B"), undefined);

  tasks[1]!.status = "running";
  tasks[2]!.status = "approved";
  assert.match(integrationDependencyBlockReason(tasks, "T-IMPL-B") ?? "", /T-IMPL-A/);

  tasks[1]!.status = "integrated";
  assert.equal(integrationDependencyBlockReason(tasks, "T-IMPL-B"), undefined);
});

test("P1-1 / Gap 2: analyzePlanParallelism flags serial chains, wildcard surfaces, and overlapping concurrent claims", () => {
  const serial = [
    makeContract("T1", { writableSurfaces: ["."] }),
    makeContract("T2", { dependencies: ["T1"], writableSurfaces: ["runner-v2/**"] }),
    makeContract("T3", { dependencies: ["T2"], writableSurfaces: ["src/t3.ts"] }),
  ];
  const report = analyzePlanParallelism(serial);
  assert.equal(report.taskCount, 3);
  assert.equal(report.criticalPathLength, 3);
  assert.equal(report.maxWidth, 1);
  assert.ok(report.wildcardSurfaces.some((w) => w.taskId === "T1" && w.surface === "."));
  assert.ok(report.wildcardSurfaces.some((w) => w.taskId === "T2" && w.surface === "runner-v2/**"));

  const overlapping = [
    makeContract("T-LEFT", { writableSurfaces: ["runner-v2/test/**"] }),
    makeContract("T-RIGHT", { writableSurfaces: ["runner-v2/test/foo.test.ts"] }),
  ];
  const overlapReport = analyzePlanParallelism(overlapping);
  assert.equal(overlapReport.maxWidth, 2);
  assert.equal(overlapReport.concurrentClaimConflicts.length, 1);
  assert.equal(overlapReport.concurrentClaimConflicts[0]?.taskA, "T-LEFT");
  assert.equal(overlapReport.concurrentClaimConflicts[0]?.taskB, "T-RIGHT");
  assert.ok(overlapReport.hints.some((h) => /overlap on writable surfaces/i.test(h)));
});

test("P1-1 / Gap 2 end-to-end: real TaskScheduler dispatches 2 concurrent workers on isolated Git worktrees, enforces ordered integration onto final tree, and survives store reopen", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-gap2-parallel-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  await runGit({ cwd: project, args: ["init"] });
  await runGit({ cwd: project, args: ["config", "user.email", "test@aiboard.local"] });
  await runGit({ cwd: project, args: ["config", "user.name", "Test"] });
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/contract.ts"), "export interface Contract { a: number; b: number; }\n");
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "base"] });
  const baseline = (await runGit({ cwd: project, args: ["rev-parse", "HEAD"] })).stdout.trim();

  const dbPath = join(state, "scheduler.sqlite");
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  let store = new SqliteSchedulerStore(dbPath, { evidenceStore });
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const workspaces = new WorkspaceManager({
    runId: "run_gap2",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: baseline,
  });
  const integrator = new IntegrationManager({
    runId: "run_gap2",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: baseline,
  });

  try {
    store.append({
      runId: "run_gap2",
      type: "run.initialized",
      occurredAt: "2026-12-02T00:00:00.000Z",
      actor: { role: "runner", id: "runner" },
      idempotencyKey: "init",
      payload: { objective: "parallel e2e", baselineRevision: baseline },
    });
    store.append({
      runId: "run_gap2",
      type: "plan.created",
      occurredAt: "2026-12-02T00:00:01.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "plan",
      payload: {
        revision: 1,
        tasks: [
          {
            id: "T-A",
            objective: "implement A",
            dependencies: [],
            status: "planned",
            attempt: 0,
            requiredCapabilities: [],
            acceptanceCriteria: [{ id: "c1", text: "a exported" }],
          },
          {
            id: "T-B",
            objective: "implement B",
            dependencies: [],
            implementationDependencies: [],
            integrationDependencies: ["T-A"],
            status: "planned",
            attempt: 0,
            requiredCapabilities: [],
            acceptanceCriteria: [{ id: "c1", text: "b exported" }],
          },
        ],
      },
    });

    // Track real simultaneous execution (peak concurrency MUST reach 2!)
    let activeNow = 0;
    let peakActive = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((resolve) => { bothStartedResolve = resolve; });
    const changeSets = new Map<string, Awaited<ReturnType<typeof createChangeSet>>>();

    const workspaceByTask = new Map<string, Awaited<ReturnType<WorkspaceManager["createTaskWorkspace"]>>>();
    const scheduler = new TaskScheduler({
      runId: "run_gap2",
      store,
      maxConcurrency: 2,
      workspaceFor: async (taskValue) => {
        const ws = await workspaces.createTaskWorkspace(taskValue.id);
        workspaceByTask.set(taskValue.id, ws);
        return { path: ws.path, workspaceId: ws.workspaceId, baselineRevision: ws.baselineRevision };
      },
      driver: {
        run: async (assignment) => {
          activeNow += 1;
          peakActive = Math.max(peakActive, activeNow);
          if (peakActive >= 2) bothStartedResolve();
          try {
            if (assignment.task.id === "T-A") {
              await gateA; // Hold T-A so T-B finishes & gets approved FIRST!
              writeFileSync(join(assignment.workspacePath, "src/a.ts"), "export const a = 1;\n");
            } else {
              writeFileSync(join(assignment.workspacePath, "src/b.ts"), "export const b = 2;\n");
            }
            const ws = workspaceByTask.get(assignment.task.id)!;
            const commit = await workspaces.commitWorkspace(ws, `deliver ${assignment.task.id}`);
            const evArtifact = await artifacts.put(Buffer.from(`${assignment.task.id} ok\n`), "text/plain");
            const errArtifact = await artifacts.put(Buffer.alloc(0), "text/plain");
            const evRec = evidenceStore.record({
              runId: "run_gap2",
              taskId: assignment.task.id,
              attempt: assignment.task.attempt,
              actor: { role: "worker", id: assignment.workerId },
              createdAt: "2026-12-02T00:00:04.000Z",
              idempotencyKey: `ev-${assignment.task.id}`,
              fact: {
                kind: "command",
                label: "unit",
                command: "node",
                args: ["--test"],
                cwd: assignment.workspacePath,
                startedAt: "2026-12-02T00:00:03.000Z",
                finishedAt: "2026-12-02T00:00:04.000Z",
                exitCode: 0,
                signal: null,
                timedOut: false,
                cancelled: false,
                outputTruncated: false,
                stdoutArtifactHash: evArtifact.hash,
                stderrArtifactHash: errArtifact.hash,
              },
            });
            const cs = await createChangeSet({
              workspacePath: assignment.workspacePath,
              artifacts,
              taskCommit: commit,
              evidenceArtifactHashes: [evArtifact.hash],
              attempt: assignment.task.attempt,
              assignedWorkerId: assignment.workerId,
            });
            changeSets.set(assignment.task.id, cs);
            return {
              type: "submitted",
              changeSetId: cs.id,
              criterionEvidenceLinks: [{
                criterionId: "c1",
                evidenceId: evRec.id,
                artifactHashes: [evArtifact.hash],
              }],
            };
          } finally {
            activeNow -= 1;
          }
        },
      },
    });

    // Tick dispatches BOTH T-A and T-B concurrently!
    await scheduler.tick();
    await bothStarted;
    assert.equal(peakActive, 2, "scheduler must run T-A and T-B concurrently (width >= 2)");

    // Wait briefly for T-B to submit while T-A is still running
    for (let i = 0; i < 40; i += 1) {
      if (scheduler.projection().tasks["T-B"]?.status === "submitted") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      scheduler.projection().tasks["T-B"]?.status,
      "submitted",
      `T-B failed: ${scheduler.projection().tasks["T-B"]?.failureReason}`,
    );
    assert.equal(scheduler.projection().tasks["T-A"]?.status, "running");

    // Approve T-B while T-A is STILL running -> integrationDependencyBlockReason MUST block T-B!
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:05.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "rev-b",
      payload: { taskId: "T-B", status: "architect_review" },
    });
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:06.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "app-b",
      payload: { taskId: "T-B", status: "approved" },
    });
    const blockedBeforeA = integrationDependencyBlockReason(Object.values(scheduler.projection().tasks), "T-B");
    assert.match(blockedBeforeA ?? "", /T-A/, "T-B MUST wait to integrate until T-A is integrated");

    // Now release T-A, let it finish, approve & integrate T-A FIRST
    releaseA();
    await scheduler.awaitIdle();
    assert.equal(scheduler.projection().tasks["T-A"]?.status, "submitted");
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:07.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "rev-a",
      payload: { taskId: "T-A", status: "architect_review" },
    });
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:08.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "app-a",
      payload: { taskId: "T-A", status: "approved" },
    });
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:09.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "int-a-start",
      payload: { taskId: "T-A", status: "integrating" },
    });
    const intA = await integrator.integrate(changeSets.get("T-A")!);
    assert.equal(intA.status, "integrated");
    store.append({
      runId: "run_gap2",
      type: "task.transitioned",
      occurredAt: "2026-12-02T00:00:10.000Z",
      actor: { role: "runner", id: "integration-manager" },
      idempotencyKey: "int-a-done",
      payload: { taskId: "T-A", status: "integrated", patch: { integrationRevision: intA.integrationRevision } },
    });

    // Pause/reopen SQLite store to verify replay preserves integrationDependencies!
    store.close();
    store = new SqliteSchedulerStore(dbPath, { evidenceStore });
    const replayed = rebuildSchedulerProjection(store.readRun("run_gap2"));
    assert.equal(integrationDependencyBlockReason(Object.values(replayed.tasks), "T-B"), undefined, "after T-A integrates and store reopens, T-B is eligible to integrate");

    // Now integrate T-B cleanly ON TOP OF T-A's integration revision -> final tree has BOTH src/a.ts and src/b.ts!
    const intB = await integrator.integrate(changeSets.get("T-B")!);
    assert.equal(intB.status, "integrated");
    assert.notEqual(intB.integrationRevision, intA.integrationRevision);
    assert.notEqual(intB.integrationRevision, changeSets.get("T-B")!.taskRevision, "post-integration tree differs from T-B's pre-integration candidate tree");
    const finalA = await runGit({ cwd: project, args: ["show", `${intB.integrationRevision}:src/a.ts`] });
    const finalB = await runGit({ cwd: project, args: ["show", `${intB.integrationRevision}:src/b.ts`] });
    assert.match(finalA.stdout, /export const a = 1/);
    assert.match(finalB.stdout, /export const b = 2/);

    // Verify disjoint vs overlapping writableSurfaces / glob / sharedResourceClaims claim-conflict blocking
    assert.equal(
      findClaimConflict(
        { taskId: "T-A", files: ["src/a.ts"], resources: [], worktree: "wt-a" },
        [{ taskId: "T-B", files: ["src/b.ts"], resources: [], worktree: "wt-b" }],
      ),
      undefined,
      "disjoint files on separate worktrees must be permitted concurrently",
    );
    const fileConflict = findClaimConflict(
      { taskId: "T-C1", files: ["src/shared.ts"], resources: [], worktree: "wt-c1" },
      [{ taskId: "T-C2", files: ["src/shared.ts"], resources: [], worktree: "wt-c2" }],
    );
    assert.ok(fileConflict, "overlapping exact writableSurface must block concurrent admission");
    const globConflict = findClaimConflict(
      { taskId: "T-G1", files: ["runner-v2/test/**"], resources: [], worktree: "wt-g1" },
      [{ taskId: "T-G2", files: ["runner-v2/test/solo.test.ts"], resources: [], worktree: "wt-g2" }],
    );
    assert.ok(globConflict, "broad wildcard writableSurface overlapping a specific file must block concurrent admission");
    const resourceConflict = findClaimConflict(
      { taskId: "T-R1", files: ["src/r1.ts"], resources: ["config:package.json"], worktree: "wt-r1" },
      [{ taskId: "T-R2", files: ["src/r2.ts"], resources: ["config:package.json"], worktree: "wt-r2" }],
    );
    assert.ok(resourceConflict, "overlapping sharedResourceClaims must block concurrent admission");

    // Verify planning-time diagnostics also surface pairwise claim conflicts before freeze:
    const conflictAnalysis = analyzePlanParallelism([
      makeContract("T-C1", {
        writableSurfaces: ["src/shared.ts"],
        sharedResourceClaims: ["package.json"],
      }),
      makeContract("T-C2", {
        writableSurfaces: ["src/shared.ts"],
        sharedResourceClaims: ["package.json"],
      }),
    ]);
    assert.equal(conflictAnalysis.concurrentClaimConflicts.length, 1);
    assert.match(conflictAnalysis.hints.join("\n"), /T-C1.*T-C2/);

    // Backward compatibility: tasks omitting implementationDependencies/integrationDependencies serialize strictly on dependencies
    const legacyTasks: BuildTask[] = [
      { id: "L-1", objective: "legacy 1", dependencies: [], requiredCapabilities: [], status: "planned", attempt: 0 },
      { id: "L-2", objective: "legacy 2", dependencies: ["L-1"], requiredCapabilities: [], status: "planned", attempt: 0 },
    ];
    assert.deepEqual(readyTaskIds(legacyTasks), ["L-1"]);
    assert.match(integrationDependencyBlockReason(legacyTasks, "L-2") ?? "", /L-1/);
  } finally {
    store.close();
    evidenceStore.close();
  }
});

test("Finding 2 (P1 parallel lifecycle proof): real BuildRuntime dispatches disjoint workers concurrently, blocks B before A integrates, invalidates stale pre-rebase evidence/approval on R0->R1 drift, requires fresh post-rebase evidence & independent review on final tree, refuses rejected candidates, and survives SQLite reopen", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-finding2-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  await runGit({ cwd: project, args: ["init"] });
  await runGit({ cwd: project, args: ["config", "user.email", "test@aiboard.local"] });
  await runGit({ cwd: project, args: ["config", "user.name", "Test"] });
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/contract.ts"), "export interface Contract { a: number; b: number; }\n");
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "base"] });
  const r0 = (await runGit({ cwd: project, args: ["rev-parse", "HEAD"] })).stdout.trim();

  const dbPath = join(state, "scheduler.sqlite");
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  let store = new SqliteSchedulerStore(dbPath, { evidenceStore });
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const workspaces = new WorkspaceManager({
    runId: "run_finding2",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: r0,
  });
  const integrator = new IntegrationManager({
    runId: "run_finding2",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: r0,
  });

  // Track real execution metrics & independent reviews
  let activeWorkers = 0;
  let peakWorkers = 0;
  let markConsumerSubmitted!: () => void;
  const consumerSubmitted = new Promise<void>((resolve) => { markConsumerSubmitted = resolve; });
  const changeSets = new Map<string, Awaited<ReturnType<typeof createChangeSet>>>();
  const workspaceByKey = new Map<string, Awaited<ReturnType<WorkspaceManager["createTaskWorkspace"]>>>();
  const independentReviews: Array<{ taskId: string; attempt: number; changeSetId: string; baselineRevision: string; treeId: string }> = [];
  const integratedOrder: string[] = [];
  let consumerRejectedOnceAfterRebase = false;
  let clockSeq = 0;
  const nextIso = () => new Date(Date.parse("2026-12-02T12:00:00.000Z") + (++clockSeq) * 1000).toISOString();

  const projOf = (s: SqliteSchedulerStore) => rebuildSchedulerProjection(s.readRun("run_finding2"));
  const makeRuntime = (activeStore: SqliteSchedulerStore) =>
    new BuildRuntime({
      runId: "run_finding2",
      store: activeStore,
      evidenceStore,
      maxConcurrency: 2,
      maxTaskAttempts: 3,
      clock: nextIso,
      workspaceFor: async (taskValue, attempt) => {
        // Real production behavior: allocate each fresh task attempt from the CURRENT integration revision!
        const currentBase = projOf(activeStore).integrationRevision ?? r0;
        const ws = await workspaces.createTaskWorkspace(`${taskValue.id}-a${attempt}`, { baselineRevision: currentBase });
        workspaceByKey.set(`${taskValue.id}:${attempt}`, ws);
        return { path: ws.path, workspaceId: ws.workspaceId, baselineRevision: ws.baselineRevision };
      },
      workerDriver: {
        run: async (assignment) => {
          activeWorkers += 1;
          peakWorkers = Math.max(peakWorkers, activeWorkers);
          try {
            if (assignment.task.id === "T-2-provider") {
              // Wait until T-1-consumer has finished its R0 work so both run simultaneously and consumer submits first!
              await consumerSubmitted;
              writeFileSync(join(assignment.workspacePath, "src/a.ts"), "export const a = 1;\n");
            } else {
              // T-1-consumer writes src/b.ts; attempt 2 intentionally triggers Architect rejection, attempt 3 fixes it!
              const content =
                assignment.attempt === 2
                  ? "export const b = 0; // needs fix\n"
                  : "export const b = 2;\n";
              writeFileSync(join(assignment.workspacePath, "src/b.ts"), content);
            }
            const ws = workspaceByKey.get(`${assignment.task.id}:${assignment.attempt}`)!;
            const commit = await workspaces.commitWorkspace(ws, `deliver ${assignment.task.id} attempt ${assignment.attempt}`);
            const treeId = (await runGit({ cwd: assignment.workspacePath, args: ["rev-parse", `${commit.revision}^{tree}`] })).stdout.trim();
            const evArtifact = await artifacts.put(Buffer.from(`${assignment.task.id} att ${assignment.attempt} ok\n`), "text/plain");
            const errArtifact = await artifacts.put(Buffer.alloc(0), "text/plain");
            const evRec = evidenceStore.record({
              runId: "run_finding2",
              taskId: assignment.task.id,
              attempt: assignment.attempt,
              actor: { role: "worker", id: assignment.workerId },
              createdAt: nextIso(),
              idempotencyKey: `ev-${assignment.task.id}-${assignment.attempt}`,
              fact: {
                kind: "command",
                label: `unit-${assignment.task.id}-a${assignment.attempt}`,
                command: "node",
                args: ["--test"],
                cwd: assignment.workspacePath,
                startedAt: nextIso(),
                finishedAt: nextIso(),
                exitCode: 0,
                signal: null,
                timedOut: false,
                cancelled: false,
                outputTruncated: false,
                workingTreeIdentity: { status: "known", treeId },
                stdoutArtifactHash: evArtifact.hash,
                stderrArtifactHash: errArtifact.hash,
              },
            });
            const cs = await createChangeSet({
              workspacePath: assignment.workspacePath,
              artifacts,
              taskCommit: commit,
              evidenceArtifactHashes: [evArtifact.hash],
              attempt: assignment.attempt,
              assignedWorkerId: assignment.workerId,
            });
            changeSets.set(cs.id, cs);
            if (assignment.task.id === "T-1-consumer" && assignment.attempt === 1) {
              markConsumerSubmitted();
            }
            return {
              type: "submitted",
              changeSetId: cs.id,
              criterionEvidenceLinks: [{
                criterionId: "c1",
                evidenceId: evRec.id,
                artifactHashes: [evArtifact.hash],
              }],
            };
          } finally {
            activeWorkers -= 1;
          }
        },
      },
      architectDriver: {
        run: async (request) => {
          const { reason, projection } = request;
          if (reason.type === "review_required") {
            const task = projection.tasks[reason.taskId]!;
            const cs = changeSets.get(reason.changeSetId)!;
            // Independent review check: verify fresh evidence matches this exact candidate tree
            const treeId = (await runGit({ cwd: project, args: ["rev-parse", `${cs.taskRevision}^{tree}`] })).stdout.trim();
            const evId = task.criterionEvidenceLinks?.[0]?.evidenceId;
            const evRec = evidenceStore.list({ runId: "run_finding2", taskId: task.id }).find((r) => r.id === evId);
            assert.equal(evRec?.fact.kind, "command");
            if (evRec?.fact.kind === "command") {
              assert.equal(evRec.fact.workingTreeIdentity?.status, "known");
              if (evRec.fact.workingTreeIdentity?.status === "known") {
                assert.equal(evRec.fact.workingTreeIdentity.treeId, treeId, "independent review verifies fresh evidence bound to exact candidate tree");
              }
            }
            independentReviews.push({
              taskId: task.id,
              attempt: task.attempt,
              changeSetId: cs.id,
              baselineRevision: cs.baselineRevision,
              treeId,
            });
            activeStore.append({
              runId: "run_finding2",
              type: "task.transitioned",
              occurredAt: nextIso(),
              actor: { role: "architect", id: "arch" },
              idempotencyKey: `arch-rev:${task.id}:${task.attempt}`,
              payload: { taskId: task.id, status: "architect_review" },
            });
            // Reject T-1-consumer attempt 2 (first rebased submission) to prove a rejected candidate CANNOT integrate!
            if (task.id === "T-1-consumer" && task.attempt === 2 && !consumerRejectedOnceAfterRebase) {
              consumerRejectedOnceAfterRebase = true;
              activeStore.append({
                runId: "run_finding2",
                type: "task.transitioned",
                occurredAt: nextIso(),
                actor: { role: "architect", id: "arch" },
                idempotencyKey: `arch-rej:${task.id}:${task.attempt}`,
                payload: { taskId: task.id, status: "rejected" },
              });
              return;
            }
            activeStore.append({
              runId: "run_finding2",
              type: "task.transitioned",
              occurredAt: nextIso(),
              actor: { role: "architect", id: "arch" },
              idempotencyKey: `arch-app:${task.id}:${task.attempt}`,
              payload: { taskId: task.id, status: "approved" },
            });
            return;
          }
          if (reason.type === "integration_approval_required") {
            const task = projection.tasks[reason.taskId]!;
            activeStore.append({
              runId: "run_finding2",
              type: "task.transitioned",
              occurredAt: nextIso(),
              actor: { role: "architect", id: "arch" },
              idempotencyKey: `arch-int:${task.id}:${task.attempt}:${reason.changeSetId}`,
              payload: { taskId: task.id, status: "integrating" },
            });
            return;
          }
          if (reason.type === "completion_decision_required") {
            activeStore.append({
              runId: "run_finding2",
              type: "run.completed",
              occurredAt: nextIso(),
              actor: { role: "architect", id: "arch" },
              idempotencyKey: "arch-done",
              payload: { summary: "all integrated" },
            });
          }
        },
      },
      integrationDriver: {
        integrate: async ({ taskId, changeSetId }) => {
          const cs = changeSets.get(changeSetId)!;
          const res = await integrator.integrate(cs);
          if (res.status === "integrated") {
            integratedOrder.push(taskId);
            return { status: "integrated", integrationRevision: res.integrationRevision };
          }
          return {
            status: "conflict",
            integrationRevision: res.integrationRevision,
            conflictPaths: res.conflictPaths,
          };
        },
      },
    });

  try {
    store.append({
      runId: "run_finding2",
      type: "run.initialized",
      occurredAt: nextIso(),
      actor: { role: "runner", id: "runner" },
      idempotencyKey: "init",
      payload: { objective: "parallel runtime lifecycle proof", baselineRevision: r0 },
    });
    store.append({
      runId: "run_finding2",
      type: "plan.created",
      occurredAt: nextIso(),
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "plan",
      payload: {
        revision: 1,
        tasks: [
          {
            id: "T-1-consumer",
            objective: "implement B depending on A at integration only",
            dependencies: [],
            implementationDependencies: [],
            integrationDependencies: ["T-2-provider"],
            status: "planned",
            attempt: 0,
            requiredCapabilities: [],
            acceptanceCriteria: [{ id: "c1", text: "b exported" }],
          },
          {
            id: "T-2-provider",
            objective: "implement A",
            dependencies: [],
            status: "planned",
            attempt: 0,
            requiredCapabilities: [],
            acceptanceCriteria: [{ id: "c1", text: "a exported" }],
          },
        ],
      },
    });

    let runtime = makeRuntime(store);

    // 1. Dispatch BOTH disjoint workers concurrently from R0; T-1-consumer submits first while T-2-provider runs alongside!
    const step1 = await runtime.step();
    assert.equal(step1.status, "progressed");
    assert.equal(peakWorkers, 2, "real BuildRuntime must dispatch both disjoint workers concurrently");
    assert.equal(projOf(store).tasks["T-1-consumer"]?.status, "submitted");
    assert.equal(projOf(store).tasks["T-2-provider"]?.status, "submitted");

    // 2. BuildRuntime reviews & approves T-1-consumer FIRST (on R0) BEFORE T-2-provider integrates!
    await runtime.step(); // reviews & approves T-1-consumer (attempt 1, base R0)
    assert.equal(projOf(store).tasks["T-1-consumer"]?.status, "approved");
    assert.equal(projOf(store).tasks["T-1-consumer"]?.workspaceBaselineRevision, r0);
    // Kernel itself MUST refuse integrating T-1-consumer while T-2-provider is not yet integrated!
    assert.throws(
      () =>
        store.append({
          runId: "run_finding2",
          type: "task.transitioned",
          occurredAt: nextIso(),
          actor: { role: "architect", id: "arch" },
          idempotencyKey: "illegal-early-int-b",
          payload: { taskId: "T-1-consumer", status: "integrating" },
        }),
      /integrate/i,
      "kernel must refuse integrating T-1-consumer while integrationDependency T-2-provider is not integrated",
    );

    // 3. Drive BuildRuntime so T-2-provider gets reviewed, approved, and integrated -> advances integrationRevision to R1 !== R0!
    for (let i = 0; i < 10; i += 1) {
      if (projOf(store).tasks["T-2-provider"]?.status === "integrated") break;
      await runtime.step();
    }
    const r1 = projOf(store).integrationRevision!;
    assert.equal(projOf(store).tasks["T-2-provider"]?.status, "integrated");
    assert.ok(r1 && r1 !== r0, "T-2-provider integration must advance integrationRevision from R0 to R1");

    // 4. Durable pause/reopen SQLite store right after T-2-provider integrates while T-1-consumer holds stale R0 approval!
    store.close();
    store = new SqliteSchedulerStore(dbPath, { evidenceStore });
    runtime = makeRuntime(store);
    assert.equal(projOf(store).tasks["T-1-consumer"]?.status, "approved");
    assert.equal(projOf(store).tasks["T-1-consumer"]?.workspaceBaselineRevision, r0);

    // 5. CRITICAL GATE: Stale prior approval/evidence from R0 MUST NOT authorize integration onto R1!
    assert.throws(
      () =>
        store.append({
          runId: "run_finding2",
          type: "task.transitioned",
          occurredAt: nextIso(),
          actor: { role: "architect", id: "arch" },
          idempotencyKey: "illegal-stale-base-int-b",
          payload: { taskId: "T-1-consumer", status: "integrating" },
        }),
      /stale|rebase|baseline/i,
      "kernel must refuse integrating stale-baseline T-1-consumer candidate from R0 after integrationRevision moved to R1",
    );

    // 6. Drive BuildRuntime through automatic rebase (attempt 2 -> rejected -> attempt 3 -> fresh review on R1 -> integrate onto R1 -> R2)!
    let sawRebaseAction = false;
    let sawRejectedIntegrationRefusal = false;
    for (let i = 0; i < 30; i += 1) {
      const proj = projOf(store);
      if (proj.tasks["T-1-consumer"]?.status === "rejected" && !sawRejectedIntegrationRefusal) {
        sawRejectedIntegrationRefusal = true;
        assert.throws(
          () =>
            store.append({
              runId: "run_finding2",
              type: "task.transitioned",
              occurredAt: nextIso(),
              actor: { role: "architect", id: "arch" },
              idempotencyKey: "illegal-rejected-int-b",
              payload: { taskId: "T-1-consumer", status: "integrating" },
            }),
          /transition|rejected/i,
          "rejected rebased candidate must never integrate",
        );
      }
      if (proj.tasks["T-1-consumer"]?.status === "integrated") break;
      const stepRes = await runtime.step();
      if (stepRes.action === "task_rebase_planned") sawRebaseAction = true;
    }

    assert.equal(sawRebaseAction, true, "BuildRuntime must automatically plan rebase for stale-baseline T-1-consumer");
    assert.equal(sawRejectedIntegrationRefusal, true, "rebased attempt 2 rejection must be enforced");
    assert.equal(projOf(store).tasks["T-1-consumer"]?.status, "integrated");
    assert.deepEqual(integratedOrder, ["T-2-provider", "T-1-consumer"], "integration order must strictly be T-2-provider then T-1-consumer");

    // Verify independent review ran fresh on the final R1-based candidate (attempt 3)!
    const finalBReview = independentReviews.filter((r) => r.taskId === "T-1-consumer").at(-1)!;
    assert.equal(finalBReview.attempt, 3, "final accepted T-1-consumer must be attempt 3 after rebase + rejection fix");
    assert.equal(finalBReview.baselineRevision, r1, "final T-1-consumer independent review must bind to post-provider baseline R1");

    // Verify final integrated tree R2 contains BOTH src/a.ts and final fixed src/b.ts (export const b = 2)
    const r2 = projOf(store).integrationRevision!;
    assert.notEqual(r2, r1);
    const finalA = await runGit({ cwd: project, args: ["show", `${r2}:src/a.ts`] });
    const finalB = await runGit({ cwd: project, args: ["show", `${r2}:src/b.ts`] });
    assert.match(finalA.stdout, /export const a = 1/);
    assert.match(finalB.stdout, /export const b = 2/);
  } finally {
    store.close();
    evidenceStore.close();
  }
});

test("Finding 2 (dual-integrating guard): two independent parallel tasks (no integrationDependencies) cannot enter integrating concurrently, and the second must rebase onto R1 with fresh evidence & review", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-finding2-dual-int-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  await runGit({ cwd: project, args: ["init"] });
  await runGit({ cwd: project, args: ["config", "user.email", "test@aiboard.local"] });
  await runGit({ cwd: project, args: ["config", "user.name", "Test"] });
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/base.ts"), "export const base = 0;\n");
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "base"] });
  const r0 = (await runGit({ cwd: project, args: ["rev-parse", "HEAD"] })).stdout.trim();

  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const store = new SqliteSchedulerStore(join(state, "scheduler.sqlite"), { evidenceStore });
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const workspaces = new WorkspaceManager({ runId: "run_dual_int", repositoryRoot: project, stateDirectory: state, baselineRevision: r0 });
  const integrator = new IntegrationManager({ runId: "run_dual_int", repositoryRoot: project, stateDirectory: state, baselineRevision: r0 });
  const changeSets = new Map<string, Awaited<ReturnType<typeof createChangeSet>>>();
  const wsMap = new Map<string, Awaited<ReturnType<WorkspaceManager["createTaskWorkspace"]>>>();
  const reviewsByTask = new Map<string, Array<{ attempt: number; baselineRevision: string }>>();
  let seq = 0;
  const iso = () => new Date(Date.parse("2026-12-02T14:00:00.000Z") + (++seq) * 1000).toISOString();
  const proj = () => rebuildSchedulerProjection(store.readRun("run_dual_int"));

  try {
    store.append({ runId: "run_dual_int", type: "run.initialized", occurredAt: iso(), actor: { role: "runner", id: "runner" }, idempotencyKey: "init", payload: { objective: "dual int guard", baselineRevision: r0 } });
    store.append({
      runId: "run_dual_int",
      type: "plan.created",
      occurredAt: iso(),
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "plan",
      payload: {
        revision: 1,
        tasks: [
          { id: "T-Ind-1", objective: "ind 1", dependencies: [], status: "planned", attempt: 0, requiredCapabilities: [], acceptanceCriteria: [{ id: "c1", text: "ok" }] },
          { id: "T-Ind-2", objective: "ind 2", dependencies: [], status: "planned", attempt: 0, requiredCapabilities: [], acceptanceCriteria: [{ id: "c1", text: "ok" }] },
        ],
      },
    });

    const runtime = new BuildRuntime({
      runId: "run_dual_int",
      store,
      evidenceStore,
      maxConcurrency: 2,
      maxTaskAttempts: 3,
      clock: iso,
      workspaceFor: async (taskValue, attempt) => {
        const base = proj().integrationRevision ?? r0;
        const ws = await workspaces.createTaskWorkspace(`${taskValue.id}-a${attempt}`, { baselineRevision: base });
        wsMap.set(`${taskValue.id}:${attempt}`, ws);
        return { path: ws.path, workspaceId: ws.workspaceId, baselineRevision: ws.baselineRevision };
      },
      workerDriver: {
        run: async (assignment) => {
          writeFileSync(join(assignment.workspacePath, `src/${assignment.task.id}.ts`), `export const v = "${assignment.task.id}-${assignment.attempt}";\n`);
          const ws = wsMap.get(`${assignment.task.id}:${assignment.attempt}`)!;
          const commit = await workspaces.commitWorkspace(ws, `deliver ${assignment.task.id} a${assignment.attempt}`);
          const treeId = (await runGit({ cwd: assignment.workspacePath, args: ["rev-parse", `${commit.revision}^{tree}`] })).stdout.trim();
          const evArt = await artifacts.put(Buffer.from("ok\n"), "text/plain");
          const errArt = await artifacts.put(Buffer.alloc(0), "text/plain");
          const ev = evidenceStore.record({
            runId: "run_dual_int",
            taskId: assignment.task.id,
            attempt: assignment.attempt,
            actor: { role: "worker", id: assignment.workerId },
            createdAt: iso(),
            idempotencyKey: `ev:${assignment.task.id}:${assignment.attempt}`,
            fact: {
              kind: "command",
              label: "unit",
              command: "node",
              args: ["--test"],
              cwd: assignment.workspacePath,
              startedAt: iso(),
              finishedAt: iso(),
              exitCode: 0,
              signal: null,
              timedOut: false,
              cancelled: false,
              outputTruncated: false,
              workingTreeIdentity: { status: "known", treeId },
              stdoutArtifactHash: evArt.hash,
              stderrArtifactHash: errArt.hash,
            },
          });
          const cs = await createChangeSet({ workspacePath: assignment.workspacePath, artifacts, taskCommit: commit, evidenceArtifactHashes: [evArt.hash], attempt: assignment.attempt, assignedWorkerId: assignment.workerId });
          changeSets.set(cs.id, cs);
          return { type: "submitted", changeSetId: cs.id, criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: ev.id, artifactHashes: [evArt.hash] }] };
        },
      },
      architectDriver: {
        run: async ({ reason, projection }) => {
          if (reason.type === "review_required") {
            const task = projection.tasks[reason.taskId]!;
            const cs = changeSets.get(reason.changeSetId)!;
            reviewsByTask.set(task.id, [...(reviewsByTask.get(task.id) ?? []), { attempt: task.attempt, baselineRevision: cs.baselineRevision }]);
            store.append({ runId: "run_dual_int", type: "task.transitioned", occurredAt: iso(), actor: { role: "architect", id: "arch" }, idempotencyKey: `r:${task.id}:${task.attempt}`, payload: { taskId: task.id, status: "architect_review" } });
            store.append({ runId: "run_dual_int", type: "task.transitioned", occurredAt: iso(), actor: { role: "architect", id: "arch" }, idempotencyKey: `a:${task.id}:${task.attempt}`, payload: { taskId: task.id, status: "approved" } });
          } else if (reason.type === "integration_approval_required") {
            const task = projection.tasks[reason.taskId]!;
            store.append({ runId: "run_dual_int", type: "task.transitioned", occurredAt: iso(), actor: { role: "architect", id: "arch" }, idempotencyKey: `i:${task.id}:${task.attempt}:${reason.changeSetId}`, payload: { taskId: task.id, status: "integrating" } });
          }
        },
      },
      integrationDriver: {
        integrate: async ({ changeSetId }) => {
          const res = await integrator.integrate(changeSets.get(changeSetId)!);
          return res.status === "integrated"
            ? { status: "integrated", integrationRevision: res.integrationRevision }
            : { status: "conflict", integrationRevision: res.integrationRevision, conflictPaths: res.conflictPaths };
        },
      },
    });

    await runtime.step(); // dispatches both concurrently from R0
    await runtime.step(); // approves T-Ind-1 on R0
    await runtime.step(); // approves T-Ind-2 on R0
    assert.equal(proj().tasks["T-Ind-1"]?.status, "approved");
    assert.equal(proj().tasks["T-Ind-2"]?.status, "approved");

    // Next step transitions T-Ind-1 -> integrating
    await runtime.step();
    assert.equal(proj().tasks["T-Ind-1"]?.status, "integrating");

    // Kernel MUST refuse concurrent T-Ind-2 -> integrating while T-Ind-1 is in integrating!
    assert.throws(
      () => store.append({ runId: "run_dual_int", type: "task.transitioned", occurredAt: iso(), actor: { role: "architect", id: "arch" }, idempotencyKey: "dual-int-illegal", payload: { taskId: "T-Ind-2", status: "integrating" } }),
      /cannot enter integrating while T-Ind-1 is already in integrating/i,
    );

    // Next step MUST execute integrating (T-Ind-1) BEFORE approved (T-Ind-2), advancing R0 -> R1!
    const intStep = await runtime.step();
    assert.equal(intStep.action, "integration_integrated");
    const r1 = proj().integrationRevision!;
    assert.notEqual(r1, r0);
    assert.equal(proj().tasks["T-Ind-1"]?.status, "integrated");
    assert.equal(proj().tasks["T-Ind-2"]?.status, "approved");

    // Now T-Ind-2 MUST rebase onto R1 (cannot integrate stale R0 candidate), run fresh evidence + review on R1, and integrate onto R1 -> R2!
    let sawRebase = false;
    for (let i = 0; i < 15; i += 1) {
      if (proj().tasks["T-Ind-2"]?.status === "integrated") break;
      const stepRes = await runtime.step();
      if (stepRes.action === "task_rebase_planned") sawRebase = true;
    }
    assert.equal(sawRebase, true, "second independent parallel task must automatically rebase onto R1");
    assert.equal(proj().tasks["T-Ind-2"]?.status, "integrated");
    const lastRev2 = (reviewsByTask.get("T-Ind-2") ?? []).at(-1)!;
    assert.equal(lastRev2.attempt, 2);
    assert.equal(lastRev2.baselineRevision, r1, "T-Ind-2 final review must bind to post-T-Ind-1 baseline R1");
  } finally {
    store.close();
    evidenceStore.close();
  }
});

test("docsV2 stop-snapshot chain is current for integrationRevision while pre-integration baselines stay stale", async () => {
  const { isBaselineCurrentForIntegrationRevision } = await import("../src/scheduler-store.js");
  const r0 = "00b334f4558cce7377c8d11784c48d86e2d26f84";
  const snap1 = "654697753273b7f8fb79139f9c5a0b5e120ffd01";
  const snap2 = "0b9e94d663b7ca7f9192d4b143fbe4d4da24e7dc";
  const snap3 = "653725cf8383302bdc2e4b60f0659f94ecbb3c82";
  const r1 = "1ddff3d80340d3949b164644c9d459d4153b65be";
  const oldSnap = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  const projectionAtR0 = {
    integrationRevision: r0,
    projectDocsPolicyVersion: 2 as const,
    projectDocs: {
      snapshots: [
        { stopSequence: 10, stopKind: "paused" as const, revision: "9999999999999999999999999999999999999999", commit: oldSnap, parent: "9999999999999999999999999999999999999999", head: oldSnap, paths: ["docs/project/STATE.md"] },
        { stopSequence: 413, stopKind: "paused" as const, revision: r0, commit: snap1, parent: r0, head: snap1, paths: ["docs/project/STATE.md"] },
        { stopSequence: 419, stopKind: "paused" as const, revision: r0, commit: snap2, parent: snap1, head: snap2, paths: ["docs/project/STATE.md"] },
        { stopSequence: 434, stopKind: "paused" as const, revision: r0, commit: snap3, parent: snap2, head: snap3, paths: ["docs/project/STATE.md"] },
      ],
    },
  };

  assert.equal(isBaselineCurrentForIntegrationRevision(projectionAtR0, r0), true);
  assert.equal(isBaselineCurrentForIntegrationRevision(projectionAtR0, snap1), true);
  assert.equal(isBaselineCurrentForIntegrationRevision(projectionAtR0, snap3), true, "chained docsV2 stop snapshot rooted at current integrationRevision must be current");
  assert.equal(isBaselineCurrentForIntegrationRevision(projectionAtR0, oldSnap), false, "snapshot from an earlier integrationRevision must remain stale");
  assert.equal(isBaselineCurrentForIntegrationRevision({ ...projectionAtR0, projectDocsPolicyVersion: 1 }, snap3), false, "non-v2 policy must require exact equality");
  assert.equal(isBaselineCurrentForIntegrationRevision({ ...projectionAtR0, integrationRevision: r1 }, snap3), false, "once integrationRevision advances to R1, R0's stop snapshot chain must become stale");
});
