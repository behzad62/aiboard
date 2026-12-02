import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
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
