import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildArchitectContext } from "../src/agent-prompts.js";
import type { ToolCallBlock } from "../src/agent-contracts.js";
import { ArtifactStore } from "../src/artifact-store.js";
import {
  BuildRuntime,
  type ArchitectActionRequest,
  type ArchitectRuntimeDriver,
  type IntegrationRuntimeDriver,
  type ProjectDocsPort,
} from "../src/build-runtime.js";
import {
  clearContextRecordingSuspension,
  ContextManifestRecordingError,
  isContextRecordingSuspended,
  recordContextPack,
  toContextManifest,
  type ContextManifest,
  type ContextManifestInput,
  type ContextManifestStore,
} from "../src/context-manifest-store.js";
import {
  CLAUDE_POINTER_LINE,
  DEFAULT_AGENTS_SECTION_BODY,
  DEFAULT_README_TEMPLATE,
  DEFAULT_STATE_TEMPLATE,
  agentsMarkedSectionSatisfies,
  agentsMarkedSectionSatisfiesV2,
  claudePointerSatisfies,
  claudePointerSatisfiesV2,
  spliceMarkedArchitectSection,
} from "../src/project-docs.js";
import { ProviderHealthRegistry } from "../src/provider-health.js";
import {
  buildCompletionReadiness,
  CONTEXT_RECORDING_RETRY_LIMIT,
  latestUnresolvedContextRecordingNote,
  rebuildSchedulerProjection,
  type SchedulerStore,
} from "../src/scheduler-store.js";
import { RuntimeRouter } from "../src/runtime-router.js";
import type { EnvironmentInventory } from "../src/verification-inventory.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import {
  TaskScheduler,
  type WorkerAssignment,
  type WorkerOutcome,
  type WorkerRuntimeDriver,
} from "../src/task-scheduler.js";
import {
  acceptFinalVerificationProfile,
  emptyFinalVerificationProfile,
} from "./support/final-verification-profile.js";
import {
  createFixture,
  event as verifierEvent,
  REVISION,
  RUN_ID,
} from "./support/verifier-run-fixture.js";

function planOnlyDocumentPort(): ProjectDocsPort {
  const tree = new Map<string, string>();
  let head = "baseline_revision";
  let commitCount = 0;
  return {
    commit: async (input) => {
      const parent = head;
      for (const write of input.writes) {
        if (write.path === "AGENTS.md" || write.path === "CLAUDE.md") {
          tree.set(write.path, spliceMarkedArchitectSection(tree.get(write.path) ?? "", write.content));
        } else {
          tree.set(write.path, write.content);
        }
      }
      commitCount += 1;
      const commit = `doc-${commitCount}`;
      head = commit;
      return {
        commit,
        parent,
        head,
        entryPoint: {
          readme: tree.has("docs/project/README.md"),
          agentsMarkedSection: agentsMarkedSectionSatisfies(tree.get("AGENTS.md") ?? ""),
          claudePointer: claudePointerSatisfies(tree.get("CLAUDE.md") ?? ""),
          agentsMarkedSectionV2: agentsMarkedSectionSatisfiesV2(tree.get("AGENTS.md") ?? ""),
          claudePointerV2: claudePointerSatisfiesV2(tree.get("CLAUDE.md") ?? ""),
        },
      };
    },
    relateRevision: async () => "strict_descendant",
    readHandoffSnapshotFile: async (input) => ({
      content: tree.get(input.path) ?? null,
      paths: [...tree.keys()],
    }),
    readIntegrationTipFile: async (input) => ({
      content: tree.get(input.path) ?? null,
      commit: head,
    }),
    findTrackedFileWithDigest: async (input) => {
      for (const [path, content] of tree) {
        if (
          Buffer.byteLength(content, "utf8") === input.byteLength &&
          createHash("sha256").update(content, "utf8").digest("hex") === input.digest
        ) {
          return { path };
        }
      }
      return null;
    },
    commitHandoffSnapshot: async (input) => {
      const parent = head;
      // C2b: the in-memory kernel mirrors the real one -- entry files go
      // through the marked-section splice, never a whole-file overwrite.
      for (const write of input.writes) {
        if (write.path === "AGENTS.md" || write.path === "CLAUDE.md") {
          tree.set(write.path, spliceMarkedArchitectSection(tree.get(write.path) ?? "", write.content));
        } else {
          tree.set(write.path, write.content);
        }
      }
      commitCount += 1;
      const commit = `snapshot-${commitCount}`;
      head = commit;
      return {
        commit,
        parent,
        head,
        entryPoint: {
          readme: tree.has("docs/project/README.md"),
          agentsMarkedSection: agentsMarkedSectionSatisfies(tree.get("AGENTS.md") ?? ""),
          claudePointer: claudePointerSatisfies(tree.get("CLAUDE.md") ?? ""),
          agentsMarkedSectionV2: agentsMarkedSectionSatisfiesV2(tree.get("AGENTS.md") ?? ""),
          claudePointerV2: claudePointerSatisfiesV2(tree.get("CLAUDE.md") ?? ""),
        },
      };
    },
    // C2b repair B1-R: both reconciliation methods are required on the
    // port; the in-memory kernel has no keyed lookup, so it reports none.
    findHandoffSnapshotCommit: async () => null,
    readIntegrationBaselineRevision: async () => ({ revision: "baseline_revision" }),
    canStageSpecPath: async () => ({ stageable: true }),
  };
}

test("build runtime plans final verification after ordinary integration across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-"));
  const database = join(root, "scheduler.sqlite");
  const health = new ProviderHealthRegistry({ clock: () => 1_000 });
  const router = new RuntimeRouter({
    health,
    candidates: [
      {
        runtimeId: "primary:code",
        providerId: "primary",
        modelId: "code",
        capabilities: ["code"],
        priority: 1,
      },
      {
        runtimeId: "fallback:code",
        providerId: "fallback",
        modelId: "code",
        capabilities: ["code"],
        priority: 2,
      },
    ],
  });
  const architect = new ScriptedArchitect();
  let recoveredStore: SqliteSchedulerStore | undefined;
  const evidenceStore = new SqliteEvidenceStore(":memory:");
  const evidenceHash = "e".repeat(64);
  const evidenceByTask = new Map<string, string>();
  for (const taskId of ["task_a", "task_b"]) {
    const evidence = evidenceStore.record({
      runId: "run_1",
      taskId,
      actor: { role: "worker", id: `worker_${taskId}_1` },
      fact: {
        kind: "browser_screenshot",
        label: `${taskId} evidence`,
        capturedAt: "2026-07-12T00:00:00.000Z",
        screenshotArtifactHash: evidenceHash,
        mediaType: "image/png",
        byteLength: 10,
      },
      createdAt: "2026-07-12T00:00:00.000Z",
      idempotencyKey: `evidence:${taskId}`,
      attempt: 1,
    });
    evidenceByTask.set(taskId, evidence.id);
  }
  const workers = new ScriptedWorkers(router, evidenceByTask);
  const integration = new ScriptedIntegration();
  const schedulerOptions = {
    evidenceStore,
    validateExecutionProfile: acceptFinalVerificationProfile,
  };
  try {
    for (let restart = 0; restart < 20; restart += 1) {
      const store = new SqliteSchedulerStore(database, schedulerOptions);
      const runtime = new BuildRuntime({
        runId: "run_1",
        store,
        workerDriver: workers,
        architectDriver: architect,
        integrationDriver: integration,
        maxConcurrency: 2,
        workspaceFor: async (task) => `C:/work/${task.id}`,
        clock: () => "2026-07-12T00:00:00.000Z",
        evidenceStore,
        finalVerificationProfileFor: async (revision) => emptyFinalVerificationProfile(revision),
      });
      const step = await runtime.step();
      const projection = runtime.projection();
      store.close();
      if (projection.finalVerification?.current) {
        assert.equal(step.status, "progressed");
        break;
      }
    }

    recoveredStore = new SqliteSchedulerStore(database, schedulerOptions);
    const recovered = new BuildRuntime({
      runId: "run_1",
      store: recoveredStore,
      workerDriver: workers,
      architectDriver: architect,
      integrationDriver: integration,
      maxConcurrency: 2,
      workspaceFor: async (task) => `C:/work/${task.id}`,
      evidenceStore,
      finalVerificationProfileFor: async (revision) => emptyFinalVerificationProfile(revision),
    });
    const projection = recovered.projection();
    assert.equal(projection.status, "running");
    assert.equal(projection.projectHandoff, undefined);
    assert.equal(projection.finalVerification?.current?.targetRevision, "revision_task_b");
    assert.deepEqual(
      Object.values(projection.tasks)
        .filter((task) => task.kind !== "final_verification")
        .map((task) => task.status),
      ["integrated", "integrated"]
    );
    assert.equal(
      projection.tasks[projection.finalVerification!.current!.taskId].status,
      "planned"
    );
    assert.equal(workers.providerFailures, 1);
    assert.equal(workers.callsByTask.task_a, 1, "provider failover stays inside one attempt");
    assert.equal(workers.callsByTask.task_b, 2, "blocking guidance resumes the same attempt");
    assert.deepEqual(integration.calls.sort(), ["task_a", "task_b"]);
    assert.equal(new Set(integration.calls).size, integration.calls.length);
    assert.equal(architect.planCalls, 1);
    assert.equal(architect.completeCalls, 0);
  } finally {
    recoveredStore?.close();
    evidenceStore.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
  }
});

test("pausing a Build aborts the active Architect lifecycle signal and carries its deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-cancel-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let request: ArchitectActionRequest | undefined;
  let admit!: () => void;
  const admitted = new Promise<void>((resolve) => {
    admit = resolve;
  });
  const architect: ArchitectRuntimeDriver = {
    run: async (value) => {
      request = value;
      admit();
      await new Promise<void>((resolve) => {
        value.context.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  try {
    const runtime = new BuildRuntime({
      runId: "run_cancel",
      store,
      workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
      architectDriver: architect,
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "unused",
      providerRetryDeadlineMs: () => 54_321,
    });
    const step = runtime.step();
    await admitted;
    assert.equal(request?.providerRetryDeadlineMs, 54_321);
    assert.equal(request?.context.signal?.aborted, false);
    runtime.pause("user", "pause:cancel-active");
    assert.equal(request?.context.signal?.aborted, true);
    assert.equal((await step).status, "paused");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan-only Builds stay behind the scheduling boundary and require explicit handoff", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-plan-only-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const originalTick = TaskScheduler.prototype.tick;
  let schedulerTicks = 0;
  let workspaceCreations = 0;
  let workerAssignments = 0;
  let integrations = 0;
  let completionDecisions = 0;
  let callSequence = 0;
  TaskScheduler.prototype.tick = async function () {
    schedulerTicks += 1;
    return originalTick.call(this);
  };
  try {
    const runtime = new BuildRuntime({
      runId: "run_plan_only",
      runPolicy: "plan_only",
      store,
      workerDriver: {
        run: async () => {
          workerAssignments += 1;
          return { type: "submitted", changeSetId: "forbidden_changeset" };
        },
      },
      architectDriver: {
        run: async (request) => {
          const invoke = async (name: string, argumentsValue: unknown) => {
            callSequence += 1;
            const result = await request.tools.invoke({
              type: "tool_call",
              callId: `plan_only_${callSequence}`,
              name,
              arguments: argumentsValue,
            }, request.context);
            assert.equal(
              result.isError,
              false,
              result.error?.message ?? `Architect ${name} action failed`
            );
          };
          if (request.reason.type === "plan_required") {
            assert.deepEqual(
              request.tools.definitions().map((tool) => tool.name).sort(),
              [
                "answer_guidance",
                "ask_user",
                "plan_tasks",
                "record_external_blocker",
                "record_repair_approach_decision",
                "revise_task",
                "upgrade_acceptance_contract",
                "write_project_doc",
              ]
            );
            for (const name of [
              "complete_run",
              "review_task",
              "request_integration",
            ]) {
              callSequence += 1;
              const rejected = await request.tools.invoke({
                type: "tool_call",
                callId: `plan_only_forbidden_${callSequence}`,
                name,
                arguments: {},
              }, request.context);
              assert.equal(rejected.isError, true, `${name} must be unavailable`);
              assert.equal(rejected.error?.code, "unknown_tool");
            }
            await invoke("plan_tasks", {
              revision: 1,
              tasks: [
                {
                  id: "task_a",
                  objective: "Draft the public API",
                  dependencies: [],
                  requiredCapabilities: ["code"],
                  acceptanceCriteria: [{ id: "api", text: "The public API is drafted." }],
                },
                {
                  id: "task_b",
                  objective: "Document the public API",
                  dependencies: ["task_a"],
                  requiredCapabilities: ["code"],
                  acceptanceCriteria: [{ id: "docs", text: "The public API is documented." }],
                },
              ],
            });
            return;
          }
          assert.deepEqual(request.reason, {
            type: "completion_decision_required",
            runPolicy: "plan_only",
          });
          assert.deepEqual(
            request.tools.definitions().map((tool) => tool.name).sort(),
            [
              "answer_guidance",
              "ask_user",
              "complete_run",
              "plan_tasks",
              "record_external_blocker",
              "record_repair_approach_decision",
              "revise_task",
              "upgrade_acceptance_contract",
              "write_project_doc",
            ]
          );
          for (const name of ["review_task", "request_integration"]) {
            callSequence += 1;
            const rejected = await request.tools.invoke({
              type: "tool_call",
              callId: `plan_only_post_plan_forbidden_${callSequence}`,
              name,
              arguments: {},
            }, request.context);
            assert.equal(rejected.isError, true, `${name} must remain unavailable`);
            assert.equal(rejected.error?.code, "unknown_tool");
          }
          completionDecisions += 1;
          if (completionDecisions === 1) {
            await invoke("revise_task", {
              taskId: "task_b",
              revision: 2,
              objective: "Document the stable public API",
            });
            return;
          }
          await invoke("write_project_doc", {
            path: "docs/project/README.md",
            content: DEFAULT_README_TEMPLATE,
            summary: "Write the project README",
          });
          await invoke("write_project_doc", {
            path: "AGENTS.md",
            content: DEFAULT_AGENTS_SECTION_BODY,
            summary: "Write the AGENTS.md documentation section",
          });
          await invoke("write_project_doc", {
            path: "CLAUDE.md",
            content: CLAUDE_POINTER_LINE,
            summary: "Write the CLAUDE.md documentation pointer",
          });
          await invoke("write_project_doc", {
            path: "docs/project/STATE.md",
            content: DEFAULT_STATE_TEMPLATE,
            summary: "Write the project state",
          });
          await invoke("complete_run", {
            summary: "The implementation plan is ready for handoff.",
          });
        },
      },
      integrationDriver: {
        integrate: async () => {
          integrations += 1;
          return {
            status: "integrated",
            integrationRevision: "forbidden_revision",
          };
        },
      },
      maxConcurrency: 2,
      workspaceFor: async () => {
        workspaceCreations += 1;
        return "C:/forbidden-workspace";
      },
      clock: () => "2026-07-13T00:00:00.000Z",
      artifacts: new ArtifactStore(join(root, "artifacts")),
      projectDocs: planOnlyDocumentPort(),
    });

    assert.equal((await runtime.step()).action, "plan_required");
    assert.equal((await runtime.step()).action, "completion_decision_required");
    const handoff = await runtime.step();

    assert.equal(handoff.status, "paused");
    assert.equal(handoff.action, "completion_decision_required");
    assert.equal(runtime.projection().projectHandoff?.status, "requested");
    assert.equal(runtime.projection().runPolicy, "plan_only");
    assert.equal(runtime.projection().tasks.task_a.status, "planned");
    assert.equal(runtime.projection().tasks.task_b.status, "planned");
    assert.equal(
      runtime.projection().tasks.task_b.objective,
      "Document the stable public API"
    );
    assert.equal(completionDecisions, 2);
    assert.equal(schedulerTicks, 0);
    assert.equal(workspaceCreations, 0);
    assert.equal(workerAssignments, 0);
    assert.equal(integrations, 0);

    const selected = runtime.selectProjectHandoff(
      "keep_integration_branch",
      {
        integrationRevision: "baseline_revision",
        integrationBranch: "aiboard/integration/run_plan_only",
        appliedToProject: false,
      },
      "handoff:plan-only:keep"
    );
    assert.equal(selected.status, "completed");
    const types = runtime.events().map((event) => event.type);
    const stateCommit = [...runtime.events()].reverse().find((event) =>
      event.type === "project_doc.committed" && event.payload.path === "docs/project/STATE.md"
    );
    assert.equal(stateCommit?.payload.readme, true);
    assert.equal(stateCommit?.payload.agentsMarkedSection, true);
    assert.equal(stateCommit?.payload.claudePointer, true);
    assert.ok(types.indexOf("project_doc.committed") < types.indexOf("project.handoff_requested"));
  } finally {
    TaskScheduler.prototype.tick = originalTick;
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy scheduler logs configure their migrated policy once before stepping", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-policy-recovery-"));
  const database = join(root, "scheduler.sqlite");
  let store = new SqliteSchedulerStore(database);
  try {
    store.append({
      runId: "run_policy_recovery",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_1",
          objective: "Preserve the recovered plan",
          dependencies: [],
          status: "planned",
          requiredCapabilities: ["code"],
          attempt: 0,
        }],
      },
    });
    const architectDriver: ArchitectRuntimeDriver = {
      run: async (request) => {
        if (request.reason.type === "acceptance_contract_upgrade_required") {
          const upgrade = await request.tools.invoke({
            type: "tool_call",
            callId: "upgrade_recovered_plan",
            name: "upgrade_acceptance_contract",
            arguments: {
              revision: 2,
              criteriaByTask: [{
                taskId: "task_1",
                acceptanceCriteria: [{
                  id: "preserved",
                  text: "The recovered plan remains inspectable.",
                }],
              }],
            },
          }, request.context);
          assert.equal(
            upgrade.isError,
            false,
            upgrade.error?.message ?? "Recovered plan upgrade failed"
          );
          return;
        }
        assert.deepEqual(request.reason, {
          type: "completion_decision_required",
          runPolicy: "plan_only",
        });
        const result = await request.tools.invoke({
          type: "tool_call",
          callId: "complete_recovered_plan",
          name: "complete_run",
          arguments: { summary: "Recovered plan is ready" },
        }, request.context);
        assert.equal(
          result.isError,
          false,
          result.error?.message ?? "Recovered plan completion failed"
        );
      },
    };
    const runtimeOptions = {
      runId: "run_policy_recovery",
      runPolicy: "plan_only" as const,
      workerDriver: { run: async () => ({ type: "failed" as const, reason: "unused" }) },
      architectDriver,
      integrationDriver: {
        integrate: async () => ({
          status: "integrated" as const,
          integrationRevision: "unused",
        }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
    };
    let runtime = new BuildRuntime({ ...runtimeOptions, store });
    assert.equal(runtime.projection().runPolicy, "plan_only");
    assert.equal((await runtime.step()).status, "progressed");
    assert.equal((await runtime.step()).status, "paused");
    assert.deepEqual(
      runtime.events().map((event) => event.type),
      [
        "plan.created",
        "run.policy_configured",
        "acceptance_contract.upgrade_required",
        "acceptance_contract.upgraded",
        "project.handoff_requested",
      ]
    );
    store.close();

    store = new SqliteSchedulerStore(database);
    runtime = new BuildRuntime({ ...runtimeOptions, store });
    assert.equal(runtime.projection().projectHandoff?.status, "requested");
    assert.equal(
      runtime.events().filter((event) => event.type === "run.policy_configured").length,
      1
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovered scheduler policy rejects a mismatched runtime policy", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-policy-mismatch-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    const common = {
      runId: "run_policy_mismatch",
      store,
      workerDriver: { run: async () => ({ type: "failed" as const, reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated" as const, integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
    };
    new BuildRuntime({ ...common, runPolicy: "finish" });
    assert.throws(
      () => new BuildRuntime({ ...common, runPolicy: "budgeted" }),
      /already configured as finish/i
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Architect prose or no-op return cannot fabricate scheduler progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-noop-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    const runtime = new BuildRuntime({
      runId: "run_noop",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
    });
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.deepEqual(
      store.readRun("run_noop").map((event) => event.type),
      ["project_docs.policy_configured", "run.initialized", "run.policy_configured", "repair.policy_configured", "plan_critique.policy_configured"]
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fresh native Builds expose an empty projection and obey durable user pause/resume", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-control-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    const runtime = new BuildRuntime({
      runId: "run_control",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-07-12T00:00:00.000Z",
    });
    assert.equal(runtime.projection().planRevision, 0);
    const paused = runtime.pause("user", "pause:1");
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.pauseReason, { reason: "user" });
    const history = t.mock.method(store, "readRun");
    paused.pauseReason!.reason = "mutated caller copy";
    assert.deepEqual(runtime.projection().pauseReason, { reason: "user" });
    assert.equal((await runtime.step()).status, "paused");
    assert.equal(history.mock.callCount(), 0, "SQLite's validated snapshot supplies the paused step and projection");
    const resumed = runtime.resume("resume:1");
    assert.equal(resumed.status, "running");
    assert.equal(resumed.pauseReason, undefined);
    assert.deepEqual(
      runtime.events().map((event) => event.type),
      ["project_docs.policy_configured", "run.initialized", "run.policy_configured", "repair.policy_configured", "plan_critique.policy_configured", "run.paused", "run.resumed"]
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("each explicit paused Resume renews exactly one budget window", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-budget-resume-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const renewals: string[] = [];
  try {
    const runtime = new BuildRuntime({
      runId: "run_budget_resume",
      runPolicy: "budgeted",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      renewBudgetWindow: (idempotencyKey) => renewals.push(idempotencyKey),
    });
    runtime.pause("budget_exhausted:modelCalls", "pause:budget");
    runtime.resume("resume:budget");
    runtime.resume("resume:duplicate-while-running");
    assert.deepEqual(renewals, ["budget-window:resume:budget"]);

    runtime.pause("user", "pause:user");
    runtime.resume("resume:user");
    assert.deepEqual(renewals, [
      "budget-window:resume:budget",
      "budget-window:resume:user",
    ]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("benchmark continuation resumes without renewing the budget window", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-budget-continue-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const renewals: string[] = [];
  try {
    const runtime = new BuildRuntime({
      runId: "run_budget_continue",
      store,
      workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      runPolicy: "budgeted",
      renewBudgetWindow: (idempotencyKey) => renewals.push(idempotencyKey),
    });
    runtime.pause("protocol_error:invalid_lifecycle_batch", "pause:protocol");
    const projection = runtime.continue("continue:protocol");
    assert.equal(projection.status, "running");
    assert.equal(projection.pauseReason, undefined);
    assert.deepEqual(renewals, []);
    assert.throws(
      () => runtime.continue("continue:not-paused"),
      /requires a paused Build/
    );
    assert.equal(runtime.projection().status, "running");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Finish and Plan-only resumes do not create budget windows", () => {
  for (const runPolicy of ["finish", "plan_only"] as const) {
    const root = mkdtempSync(join(tmpdir(), `aiboard-${runPolicy}-resume-`));
    const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
    const renewals: string[] = [];
    try {
      const runtime = new BuildRuntime({
        runId: `run_${runPolicy}`,
        runPolicy,
        store,
        workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
        architectDriver: { run: async () => undefined },
        integrationDriver: {
          integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
        },
        maxConcurrency: 1,
        workspaceFor: async () => "C:/unused",
        renewBudgetWindow: (idempotencyKey) => renewals.push(idempotencyKey),
      });
      runtime.pause("user", `pause:${runPolicy}`);
      runtime.resume(`resume:${runPolicy}`);
      assert.deepEqual(renewals, []);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("bounded run work yields progress without a durable step-budget pause", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-yield-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    const runtime = new BuildRuntime({
      runId: "run_yield",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
    });
    let steps = 0;
    runtime.step = async () => {
      steps += 1;
      return { status: "progressed", action: `step_${steps}` };
    };
    assert.deepEqual(await runtime.runUntilBlocked(100), {
      status: "progressed",
      action: "step_allowance_yielded",
    });
    assert.equal(steps, 100);
    assert.equal(runtime.events().some((event) => event.payload.reason === "build_step_budget"), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idempotently repeated worker pause remains paused instead of becoming idle", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-repeat-pause-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append({
      runId: "run_repeat_pause",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_a",
          objective: "Do work",
          dependencies: [],
          status: "running",
          requiredCapabilities: ["code"],
          acceptanceCriteria: [{ id: "work", text: "The work is completed." }],
          attempt: 1,
          assignedWorkerId: "worker_task_a_1",
          workspacePath: "C:/work/task_a",
        }],
      },
    });
    const runtime = new BuildRuntime({
      runId: "run_repeat_pause",
      store,
      workerDriver: { run: async () => ({ type: "paused", reason: "blocked" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/work/task_a",
      clock: () => "2026-07-12T00:00:00.000Z",
    });
    await runtime.step();
    runtime.resume("resume:repeat");
    assert.equal((await runtime.step()).status, "paused");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("exhausted failed tasks return to the Architect for revision instead of deadlocking", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-exhausted-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append({
      runId: "run_exhausted",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_a",
          objective: "Original approach",
          dependencies: [],
          status: "failed",
          requiredCapabilities: ["code"],
          acceptanceCriteria: [{ id: "work", text: "The revised approach is used." }],
          attempt: 2,
          failureReason: "model_ended_without_lifecycle",
        }],
      },
    });
    let reasonSeen: ArchitectActionRequest["reason"] | undefined;
    const runtime = new BuildRuntime({
      runId: "run_exhausted",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: {
        run: async (request) => {
          reasonSeen = request.reason;
          const result = await request.tools.invoke({
            type: "tool_call",
            callId: "revise_failed_task",
            name: "revise_task",
            arguments: {
              taskId: "task_a",
              revision: 2,
              objective: "Use a revised approach",
            },
          }, request.context);
          assert.equal(result.isError, false, result.error?.message ?? "revision failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      maxTaskAttempts: 2,
      workspaceFor: async () => "C:/work/task_a",
    });

    const step = await runtime.step();
    assert.equal(step.status, "progressed");
    assert.equal(reasonSeen?.type, "task_failure_resolution_required");
    assert.equal(runtime.projection().tasks.task_a.status, "planned");
    assert.equal(runtime.projection().tasks.task_a.attemptLimit, 3);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("exhausted rejected tasks return to the Architect instead of pausing in planned state", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-rejected-exhausted-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append({
      runId: "run_rejected_exhausted",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_browser",
          objective: "Collect browser acceptance evidence",
          dependencies: [],
          status: "rejected",
          requiredCapabilities: ["browser-acceptance"],
          acceptanceCriteria: [{ id: "evidence", text: "Acceptance evidence is collected." }],
          attempt: 2,
        }],
      },
    });
    let reasonSeen: ArchitectActionRequest["reason"] | undefined;
    const runtime = new BuildRuntime({
      runId: "run_rejected_exhausted",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: {
        run: async (request) => {
          reasonSeen = request.reason;
          const result = await request.tools.invoke({
            type: "tool_call",
            callId: "revise_rejected_task",
            name: "revise_task",
            arguments: {
              taskId: "task_browser",
              revision: 2,
              objective: "Collect durable browser acceptance facts",
            },
          }, request.context);
          assert.equal(result.isError, false, result.error?.message ?? "revision failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      maxTaskAttempts: 2,
      workspaceFor: async () => "C:/work/task_browser",
    });

    const step = await runtime.step();
    assert.equal(step.status, "progressed");
    assert.deepEqual(reasonSeen, {
      type: "task_failure_resolution_required",
      taskId: "task_browser",
      attempt: 2,
      failureReason: "architect_rejected_attempt_budget_exhausted",
    });
    assert.equal(runtime.projection().tasks.task_browser.status, "planned");
    assert.equal(runtime.projection().tasks.task_browser.attemptLimit, 3);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy exhausted planned checkpoints recover through Architect revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-planned-exhausted-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append({
      runId: "run_planned_exhausted",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_browser",
          objective: "Collect browser acceptance evidence",
          dependencies: [],
          status: "planned",
          requiredCapabilities: ["browser-acceptance"],
          acceptanceCriteria: [{ id: "evidence", text: "Acceptance evidence is collected." }],
          attempt: 2,
        }],
      },
    });
    let reasonSeen: ArchitectActionRequest["reason"] | undefined;
    const runtime = new BuildRuntime({
      runId: "run_planned_exhausted",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: {
        run: async (request) => {
          reasonSeen = request.reason;
          const result = await request.tools.invoke({
            type: "tool_call",
            callId: "revise_legacy_task",
            name: "revise_task",
            arguments: {
              taskId: "task_browser",
              revision: 2,
              objective: "Collect durable browser acceptance facts",
            },
          }, request.context);
          assert.equal(result.isError, false, result.error?.message ?? "revision failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      maxTaskAttempts: 2,
      workspaceFor: async () => "C:/work/task_browser",
    });

    const step = await runtime.step();
    assert.equal(step.status, "progressed");
    assert.deepEqual(reasonSeen, {
      type: "task_failure_resolution_required",
      taskId: "task_browser",
      attempt: 2,
      failureReason: "task_attempt_budget_exhausted",
    });
    assert.equal(runtime.projection().tasks.task_browser.attemptLimit, 3);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("exhausted stale tasks can be cancelled and rewired without a third worker attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-reconcile-exhausted-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let workerCalls = 0;
  try {
    store.append({
      runId: "run_reconcile_exhausted",
      type: "plan.created",
      occurredAt: "2026-07-12T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [
          {
            id: "task_a",
            objective: "Inspect the baseline",
            dependencies: [],
            status: "integrated",
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "baseline", text: "The baseline is inspected." }],
            attempt: 1,
          },
          {
            id: "task_b",
            objective: "Obsolete change disproved by inspection",
            dependencies: ["task_a"],
            status: "planned",
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "stale", text: "The stale change is not required." }],
            attempt: 2,
          },
          {
            id: "task_c",
            objective: "Continue useful implementation",
            dependencies: ["task_b"],
            status: "planned",
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "successor", text: "The useful implementation continues." }],
            attempt: 0,
          },
        ],
      },
    });
    const runtime = new BuildRuntime({
      runId: "run_reconcile_exhausted",
      store,
      workerDriver: {
        run: async () => {
          workerCalls += 1;
          return { type: "failed", reason: "worker must not receive stale task" };
        },
      },
      architectDriver: {
        run: async (request) => {
          assert.equal(request.reason.type, "task_failure_resolution_required");
          assert.equal(
            request.tools.definitions().some((tool) => tool.name === "reconcile_plan"),
            true
          );
          const result = await request.tools.invoke({
            type: "tool_call",
            callId: "reconcile_stale_plan",
            name: "reconcile_plan",
            arguments: {
              revision: 2,
              summary: "Inspection proved task_b was already satisfied.",
              taskUpdates: [
                { taskId: "task_b", action: "cancel" },
                { taskId: "task_c", action: "revise", dependencies: ["task_a"] },
              ],
            },
          }, request.context);
          assert.equal(result.isError, false, result.error?.message ?? "reconciliation failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      maxTaskAttempts: 2,
      workspaceFor: async () => "C:/work/unused",
    });

    const step = await runtime.step();
    assert.equal(step.status, "progressed");
    assert.equal(workerCalls, 0);
    assert.equal(runtime.projection().tasks.task_b.status, "cancelled");
    assert.equal(runtime.projection().tasks.task_c.status, "planned");
    assert.deepEqual(runtime.projection().tasks.task_c.dependencies, ["task_a"]);
    assert.equal(runtime.projection().planRevision, 2);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

class ScriptedWorkers implements WorkerRuntimeDriver {
  readonly callsByTask: Record<string, number> = { task_a: 0, task_b: 0 };
  providerFailures = 0;

  constructor(
    private readonly router: RuntimeRouter,
    private readonly evidenceByTask: ReadonlyMap<string, string>
  ) {}

  async run(assignment: WorkerAssignment): Promise<WorkerOutcome> {
    this.callsByTask[assignment.task.id] += 1;
    if (assignment.task.id === "task_a") {
      const selected = this.router.selectWorker(assignment.task.requiredCapabilities);
      assert.equal(selected.status, "assigned");
      const routed = this.router.routeWorkerFailure({
        currentRuntimeId: selected.runtime.runtimeId,
        requiredCapabilities: assignment.task.requiredCapabilities,
        failure: { kind: "provider_unavailable", message: "primary failed" },
        handoff: {
          runId: assignment.runId,
          taskId: assignment.task.id,
          sessionId: `${assignment.task.id}:${assignment.attempt}`,
          attempt: assignment.attempt,
          checkpointArtifactHash: "a".repeat(64),
          workspacePath: assignment.workspacePath,
        },
      });
      assert.equal(routed.status, "assigned");
      assert.equal(routed.runtime.runtimeId, "fallback:code");
      this.providerFailures += 1;
      return this.submitted("task_a", "changeset_a", assignment.attempt);
    }
    if (this.callsByTask.task_b === 1) {
      return {
        type: "guidance",
        requestId: "guidance_b",
        blocking: true,
        question: "Choose the public API name",
        evidenceSequence: 7,
      };
    }
    return this.submitted("task_b", "changeset_b", assignment.attempt);
  }

  private submitted(
    taskId: string,
    changeSetId: string,
    attempt: number
  ): WorkerOutcome {
    return {
      type: "submitted",
      changeSetId,
      criterionEvidenceLinks: [{
        criterionId: taskId === "task_a" ? "a" : "b",
        evidenceId: this.evidenceByTask.get(taskId) ?? "missing-evidence",
        artifactHashes: ["e".repeat(64)],
        taskId,
        attempt,
      }],
    };
  }
}

class ScriptedArchitect implements ArchitectRuntimeDriver {
  planCalls = 0;
  completeCalls = 0;
  private callSequence = 0;

  async run(request: ArchitectActionRequest): Promise<void> {
    if (request.reason.type === "plan_required") {
      this.planCalls += 1;
      await this.invoke(request, "plan_tasks", {
        revision: 1,
        tasks: [
          {
            id: "task_a",
            objective: "Implement A",
            dependencies: [],
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "a", text: "Task A is implemented." }],
          },
          {
            id: "task_b",
            objective: "Implement B",
            dependencies: [],
            requiredCapabilities: ["code"],
            acceptanceCriteria: [{ id: "b", text: "Task B is implemented." }],
          },
        ],
      });
      return;
    }
    if (request.reason.type === "guidance_required") {
      const guidance = request.projection.guidance[request.reason.requestId];
      await this.invoke(request, "answer_guidance", {
        requestId: guidance.requestId,
        expectedVersion: guidance.version,
        answer: "Use the stable public name.",
      });
      return;
    }
    if (request.reason.type === "review_required") {
      const task = request.projection.tasks[request.reason.taskId];
      const links = task.criterionEvidenceLinks ?? [];
      await this.invoke(request, "review_task", {
        taskId: request.reason.taskId,
        decision: "approved",
        summary: "Task intent is satisfied.",
        evidenceArtifactHashes: [...new Set(links.flatMap((link) => link.artifactHashes))],
        criterionVerdicts: (task.acceptanceCriteria ?? []).map((criterion) => {
          const link = links.find((candidate) => candidate.criterionId === criterion.id);
          return {
            criterionId: criterion.id,
            verdict: "satisfied",
            rationale: "The worker evidence supports this criterion.",
            evidenceIds: link ? [link.evidenceId] : [],
            artifactHashes: link?.artifactHashes,
          };
        }),
      });
      return;
    }
    if (request.reason.type === "integration_approval_required") {
      await this.invoke(request, "request_integration", {
        taskId: request.reason.taskId,
      });
      return;
    }
    if (request.reason.type === "final_verification_plan_required") {
      await this.invoke(request, "plan_final_verification", {
        plan: {
          checks: ["build", "tests", "runtime_smoke", "browser"].map((category) => ({
            category,
            status: "not_applicable",
            rationale: `No ${category} fixture is configured.`,
            repositoryInspection: {
              paths: ["package.json"],
              summary: `No ${category} fixture is configured.`,
            },
          })),
        },
      });
      return;
    }
    if (request.reason.type === "completion_decision_required") {
      this.completeCalls += 1;
      await this.invoke(request, "complete_run", {
        summary: "All intended work is accepted.",
      });
      return;
    }
    throw new Error(`Unexpected Architect reason ${request.reason.type}`);
  }

  private async invoke(
    request: ArchitectActionRequest,
    name: string,
    argumentsValue: unknown
  ): Promise<void> {
    this.callSequence += 1;
    const call: ToolCallBlock = {
      type: "tool_call",
      callId: `architect_${this.callSequence}`,
      name,
      arguments: argumentsValue,
    };
    const result = await request.tools.invoke(call, request.context);
    assert.equal(result.isError, false, result.error?.message ?? "Architect tool failed");
  }
}

test("architect context recording failure pauses with one note and no worker dispatch", async () => {
  const { root, store, workerCalls, architectCalls } = recordingHarness("run_architect_recording");
  const failure = contextRecordingFailure("run_architect_recording", "architect:plan_required");
  try {
    const runtime = openRecordingRuntime(store, "run_architect_recording", {
      architect: async () => {
        architectCalls.count += 1;
        throw failure;
      },
      worker: async () => {
        workerCalls.count += 1;
        return { type: "paused", reason: "unused" };
      },
    });
    const paused = await runtime.step();
    assert.equal(paused.status, "paused");
    assert.equal(paused.action, "context_recording_failed");
    const notes = store.readRun("run_architect_recording").filter((event) => event.type === "context_manifest.recording_failed");
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.payload.purpose, "architect:plan_required");
    assert.equal(notes[0]?.payload.attempts, 3);
    assert.equal(notes[0]?.payload.reason, failure.message);
    assert.equal(architectCalls.count, 1);
    assert.equal(workerCalls.count, 0);
    assert.equal(runtime.projection().pauseReason?.reason, "context_recording_failed");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completion question returns blocked without a missing-action error or extra model calls", async () => {
  const fixture = createFixture("completion-question");
  let calls = 0;
  try {
    const runtime = new BuildRuntime({
      runId: RUN_ID, runPolicy: "finish", store: fixture.store,
      workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
      architectDriver: { run: async request => {
        calls++;
        assert.equal(request.reason.type, "completion_decision_required");
        const result = await request.tools.invoke({ type: "tool_call", callId: "question", name: "ask_user", arguments: {
          questionId: "scope-conflict", version: 1, decisionKind: "requirement_conflict", question: "Which conflicting scope should apply?",
        } }, request.context);
        assert.equal(result.isError, false, result.error?.message ?? "ask_user failed");
      } },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: REVISION }) },
      maxConcurrency: 1, workspaceFor: async () => "C:/unused", clock: () => "2026-09-23T00:00:00.000Z",
    });
    assert.deepEqual(await runtime.step(), { status: "blocked", action: "architect_question_pending" });
    assert.equal(runtime.projection().blockingArchitectQuestionId, "scope-conflict");
    assert.deepEqual(await runtime.step(), { status: "blocked", action: "architect_question_pending" });
    assert.equal(calls, 1);
  } finally { fixture.close(); }
});

test("a completion-ready finish run refuses complete_run until the context recording note is resolved", async () => {
  const fixture = createFixture("recording-completion");
  const failure = new ContextManifestRecordingError({
    runId: RUN_ID,
    sessionId: "architect:completion",
    purpose: "architect:completion_decision_required",
    attempts: 3,
  }, new Error("disk full"));
  const docHash = "a".repeat(64);
  const docCommit = "b".repeat(40);
  fixture.store.append(verifierEvent(
    "project_docs.policy_configured",
    "project-docs-policy",
    { version: 1 },
  ));
  fixture.store.append(verifierEvent(
    "project_doc.requested",
    "project-doc:state",
    {
      requestId: "project-doc:state",
      path: "docs/project/STATE.md",
      contentArtifactHash: docHash,
      contentBytes: 24,
      summary: "Record the run state.",
    },
    { role: "architect", id: "architect_1" },
  ));
  fixture.store.append(verifierEvent(
    "project_doc.committed",
    "project-doc-committed:project-doc:state",
    {
      requestId: "project-doc:state",
      path: "docs/project/STATE.md",
      commit: docCommit,
      parent: REVISION,
      head: docCommit,
      readme: true,
      agentsMarkedSection: true,
      claudePointer: true,
    },
  ));
  let completionCalls = 0;
  try {
    const runtime = new BuildRuntime({
      runId: RUN_ID,
      runPolicy: "finish",
      store: fixture.store,
      workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
      architectDriver: {
        run: async (request) => {
          if (request.reason.type === "completion_decision_required") {
            completionCalls += 1;
            if (completionCalls === 1) throw failure;
            const completed = await request.tools.invoke({
              type: "tool_call",
              callId: "complete-after-recording-retry",
              name: "complete_run",
              arguments: { summary: "All intended work is accepted." },
            }, request.context);
            assert.equal(completed.isError, false, completed.error?.message ?? "complete_run failed after retry");
            return;
          }
          assert.equal(request.reason.type, "context_recording_decision_required");
          const refused = await request.tools.invoke({
            type: "tool_call",
            callId: "complete-during-recording",
            name: "complete_run",
            arguments: { summary: "All intended work is accepted." },
          }, request.context);
          const during = rebuildSchedulerProjection(fixture.store.readRun(RUN_ID));
          const unresolved = latestUnresolvedContextRecordingNote(during);
          assert.deepEqual(
            {
              handoff: during.projectHandoff?.status,
              pause: during.pauseReason?.reason,
              unresolved: unresolved?.sequence,
            },
            {
              handoff: undefined,
              pause: "context_recording_failed",
              unresolved: during.contextRecording?.notes.at(-1)?.sequence,
            },
          );
          assert.equal(refused.isError, true);
          assert.equal(refused.error?.code, "unknown_tool");
          const resolved = await request.tools.invoke({
            type: "tool_call",
            callId: "retry-recording",
            name: "resolve_context_recording",
            arguments: { resolution: "retry", rationale: "Retry the manifest." },
          }, request.context);
          assert.equal(resolved.isError, false, resolved.error?.message ?? "retry failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated", integrationRevision: REVISION }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-09-23T00:00:00.000Z",
    });
    const ready = buildCompletionReadiness(runtime.projection());
    assert.equal(ready.ready, true, ready.issues.join(" "));
    assert.equal(runtime.projection().projectDocsPolicyVersion, 1);
    const committed = runtime.projection().projectDocs?.committed ?? [];
    assert.equal(
      committed.some((commit) =>
        commit.path === "docs/project/STATE.md" &&
        commit.readme &&
        commit.agentsMarkedSection &&
        commit.claudePointer
      ),
      true,
    );
    const paused = await runtime.step();
    assert.deepEqual(paused, { status: "paused", action: "context_recording_failed" });
    const decision = await runtime.resolveContextRecordingFailure();
    assert.equal(decision, "resumed");
    assert.equal(runtime.projection().status, "running");
    assert.equal(latestUnresolvedContextRecordingNote(runtime.projection()), undefined);
    const handedOff = await runtime.step();
    assert.equal(handedOff.status, "paused");
    assert.equal(runtime.projection().projectHandoff?.status, "requested");
    assert.equal(completionCalls, 2);
  } finally {
    clearContextRecordingSuspension(RUN_ID);
    fixture.close();
  }
});

test("user resume of an unresolved context recording note is one retry resolution", async () => {
  const { root, store } = recordingHarness("run_user_recording");
  try {
    const runtime = openRecordingRuntime(store, "run_user_recording", {
      architect: async () => undefined,
      worker: async () => ({ type: "paused", reason: "unused" }),
    });
    const noted = appendRecordingPause(store, "run_user_recording");
    const resumed = runtime.resume("user-resume-recording");
    assert.equal(resumed.status, "running");
    const resolution = store.readRun("run_user_recording").find((event) => event.type === "context_manifest.recording_resolved");
    assert.equal(resolution?.actor.role, "user");
    assert.deepEqual(resolution?.payload, {
      noteSequence: noted.sequence,
      resolution: "retry",
      rationale: "User resumed the run.",
    });
    assert.equal(
      store.readRun("run_user_recording").filter((event) => event.type === "run.resumed").length,
      1,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("each context recording resolution is applied by the decision turn", async () => {
  for (const resolution of ["retry", "proceed_without_manifest", "abort"] as const) {
    const runId = `run_decision_${resolution}`;
    const { root, store } = recordingHarness(runId);
    try {
      const decided = await decideRecording(
        store,
        runId,
        resolution,
        resolution === "proceed_without_manifest" ? "The manifest is optional for this run." : "Chosen.",
      );
      if (resolution === "abort") {
        assert.equal(decided.decision, "aborted");
        assert.equal(decided.runtime.projection().status, "failed");
        assert.equal(decided.runtime.projection().failureReason, "context_recording_aborted");
        assert.throws(() => decided.runtime.resume("resume-after-abort"), /A failed Build cannot be resumed\./);
      } else {
        assert.equal(decided.decision, "resumed");
        assert.equal(decided.runtime.projection().status, "running");
      }
      if (resolution === "proceed_without_manifest") {
        assert.equal(isContextRecordingSuspended(runId), true);
        assert.equal(
          decided.runtime.projection().contextRecording?.waiver?.rationale,
          "The manifest is optional for this run.",
        );
      }
      const resolved = store.readRun(runId).filter((event) => event.type === "context_manifest.recording_resolved");
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0]?.actor.role, "architect");
      assert.equal(resolved[0]?.payload.resolution, resolution);
    } finally {
      clearContextRecordingSuspension(runId);
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("restart before a context recording decision does not dispatch", async () => {
  const { root, store, architectCalls, workerCalls } = recordingHarness("run_restart_paused");
  try {
    openRecordingRuntime(store, "run_restart_paused", {
      architect: async () => {
        architectCalls.count += 1;
      },
      worker: async () => {
        workerCalls.count += 1;
        return { type: "paused", reason: "unused" };
      },
    });
    appendRecordingPause(store, "run_restart_paused");
    const recovered = openRecordingRuntime(store, "run_restart_paused", {
      architect: async () => {
        architectCalls.count += 1;
      },
      worker: async () => {
        workerCalls.count += 1;
        return { type: "paused", reason: "unused" };
      },
    });
    const stepped = await recovered.step();
    assert.deepEqual(stepped, { status: "paused", action: "context_recording_failed" });
    assert.equal(architectCalls.count, 0, "no dispatch before the decision turn");
    assert.equal(workerCalls.count, 0, "no dispatch before the decision turn");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart after a context recording waiver re-derives suspension before dispatch", async () => {
  const runId = "run_restart_waiver";
  const records: ContextManifest[] = [];
  const { root, store, workerCalls } = recordingHarness(runId);
  try {
    openRecordingRuntime(store, runId, {
      architect: async () => undefined,
      worker: async () => ({ type: "paused", reason: "unused" }),
    });
    store.append({
      runId,
      type: "plan.created",
      occurredAt: "2026-09-23T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "plan:1",
      payload: {
        revision: 1,
        tasks: [{
          id: "task_a",
          objective: "Implement A",
          dependencies: [],
          acceptanceCriteria: [{ id: "ready", text: "Task A is complete." }],
          acceptanceCriteriaVersion: 1,
          status: "planned",
          requiredCapabilities: [],
          attempt: 0,
        }],
      },
    });
    const noted = appendRecordingPause(store, runId);
    store.append({
      runId,
      type: "context_manifest.recording_resolved",
      occurredAt: "2026-09-23T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: `context-recording-resolved:${noted.sequence}`,
      payload: {
        noteSequence: noted.sequence,
        resolution: "proceed_without_manifest",
        rationale: "Waive the manifest.",
      },
    });
    store.append({
      runId,
      type: "run.resumed",
      occurredAt: "2026-09-23T00:00:00.000Z",
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: `context-recording-resumed:${noted.sequence}`,
      payload: {},
    });
    clearContextRecordingSuspension(runId);
    const recovered = openRecordingRuntime(store, runId, {
      architect: async () => undefined,
      worker: async (assignment) => {
        workerCalls.count += 1;
        await recordContextPack({
          store: {
            record(input: ContextManifestInput) {
              const manifest = toContextManifest(input);
              records.push(manifest);
              return manifest;
            },
            get: () => undefined,
            listRun: () => records,
            close() {},
          },
          runId: assignment.runId,
          sessionId: "worker:task_a:1",
          actor: { role: "worker", id: "worker_a" },
          role: "worker",
          purpose: "worker:task",
          taskId: assignment.task.id,
          attempt: assignment.attempt,
          repositoryRevision: "baseline-1",
          limits: { maxBytes: 1024, maxEstimatedTokens: 128 },
          pack: {
            text: "pack",
            sections: [],
            omissions: [],
            byteLength: 4,
            estimatedTokens: 1,
            digest: "d".repeat(64),
          },
          recordedAt: "2026-09-23T00:00:00.000Z",
        });
        return { type: "paused", reason: "observed" };
      },
    });
    assert.equal(isContextRecordingSuspended(runId), true);
    assert.equal(rebuildSchedulerProjection(store.readRun(runId)).contextRecording?.waiver?.rationale, "Waive the manifest.");
    await recovered.step();
    assert.equal(workerCalls.count, 1);
    assert.equal(records.length, 0, "a re-derived waiver records nothing");
  } finally {
    clearContextRecordingSuspension(runId);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("two concurrent worker recording failures are covered by one Architect retry and both tasks redispatch", async () => {
  const runId = "run_two_worker_retry";
  const { root, store, calls } = concurrentRecordingHarness(runId);
  try {
    const runtime = openConcurrentRecordingRuntime(store, runId, calls, "retry", "Retry both workers.");
    const paused = await runtime.step();
    assert.deepEqual(paused, { status: "paused", action: "context_recording_failed" });
    const openNotes = runtime.projection().contextRecording?.notes ?? [];
    assert.equal(openNotes.length, 2);
    assert.equal(openNotes.every((note) => note.resolution === undefined), true);
    assert.deepEqual(openNotes.map((note) => note.taskId), ["task_a", "task_b"]);
    assert.equal(calls.length, 2);
    const decision = await runtime.resolveContextRecordingFailure();
    assert.equal(decision, "resumed");
    assert.equal(runtime.projection().status, "running");
    const notes = runtime.projection().contextRecording?.notes ?? [];
    assert.equal(retryResolutionEventCount(notes), 1, "budget used = 1");
    assert.equal(notes.length, 2);
    assert.deepEqual(notes[0]?.resolution, notes[1]?.resolution);
    assert.equal(notes[0]?.resolution?.resolution, "retry");
    assert.equal(notes[0]?.resolution?.actor.role, "architect");
    const resolutions = store.readRun(runId).filter((event) => event.type === "context_manifest.recording_resolved");
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0]?.payload.noteSequence, openNotes[1]?.sequence);
    await runtime.step();
    assert.equal(calls.filter((taskId) => taskId === "task_a").length, 2);
    assert.equal(calls.filter((taskId) => taskId === "task_b").length, 2);
  } finally {
    clearContextRecordingSuspension(runId);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("two concurrent worker recording failures are covered by a waiver or an abort", async () => {
  const waiverRunId = "run_two_worker_waiver";
  const waiver = concurrentRecordingHarness(waiverRunId);
  try {
    const runtime = openConcurrentRecordingRuntime(
      waiver.store,
      waiverRunId,
      waiver.calls,
      "proceed_without_manifest",
      "The manifest is optional for this run.",
    );
    const paused = await runtime.step();
    assert.deepEqual(paused, { status: "paused", action: "context_recording_failed" });
    assert.equal((runtime.projection().contextRecording?.notes ?? []).length, 2);
    const decision = await runtime.resolveContextRecordingFailure();
    assert.equal(decision, "resumed");
    assert.equal(runtime.projection().status, "running");
    assert.equal(isContextRecordingSuspended(waiverRunId), true);
    const notes = runtime.projection().contextRecording?.notes ?? [];
    assert.equal(notes.length, 2);
    assert.deepEqual(notes[0]?.resolution, notes[1]?.resolution);
    assert.equal(notes[0]?.resolution?.resolution, "proceed_without_manifest");
    assert.equal(
      runtime.projection().contextRecording?.waiver?.rationale,
      "The manifest is optional for this run.",
    );
  } finally {
    clearContextRecordingSuspension(waiverRunId);
    waiver.store.close();
    rmSync(waiver.root, { recursive: true, force: true });
  }

  const abortRunId = "run_two_worker_abort";
  const abort = concurrentRecordingHarness(abortRunId);
  try {
    const runtime = openConcurrentRecordingRuntime(
      abort.store,
      abortRunId,
      abort.calls,
      "abort",
      "Stop the build.",
    );
    const paused = await runtime.step();
    assert.deepEqual(paused, { status: "paused", action: "context_recording_failed" });
    assert.equal(abort.calls.length, 2);
    const decision = await runtime.resolveContextRecordingFailure();
    assert.equal(decision, "aborted");
    const notes = runtime.projection().contextRecording?.notes ?? [];
    assert.equal(notes.length, 2);
    assert.deepEqual(notes[0]?.resolution, notes[1]?.resolution);
    assert.equal(notes[0]?.resolution?.resolution, "abort");
    assert.equal(runtime.projection().status, "failed");
    assert.equal(runtime.projection().failureReason, "context_recording_aborted");
    const stepped = await runtime.step();
    assert.deepEqual(stepped, { status: "failed", action: "context_recording_aborted" });
    assert.equal(abort.calls.length, 2, "nothing dispatches after abort");
  } finally {
    clearContextRecordingSuspension(abortRunId);
    abort.store.close();
    rmSync(abort.root, { recursive: true, force: true });
  }
});

test("a failing manifest store still reaches the context recording decision", async () => {
  for (const resolution of ["retry", "proceed_without_manifest", "abort"] as const) {
    const runId = `run_failing_store_${resolution}`;
    const { root, store } = recordingHarness(runId);
    const calls = { count: 0 };
    const manifests = failingManifestStore(calls);
    let reached = false;
    try {
      const runtime = openFailingStoreRuntime(store, runId, manifests, resolution, () => {
        reached = true;
      });
      const paused = await runtime.step();
      assert.deepEqual(paused, { status: "paused", action: "context_recording_failed" });
      assert.equal((runtime.projection().contextRecording?.notes ?? []).length, 1);
      const recordsBeforeDecision = calls.count;
      assert.ok(recordsBeforeDecision >= 1);
      const decision = await runtime.resolveContextRecordingFailure();
      const expected = resolution === "abort" ? "aborted" : "resumed";
      assert.equal(reached ? decision : "unresolved", expected);
      assert.equal(reached, true, "Architect resolve_context_recording was reached");
      assert.equal(calls.count, recordsBeforeDecision, "decision turn does not record a context pack");
      if (resolution === "retry") {
        assert.equal(isContextRecordingSuspended(runId), false);
        const again = await runtime.step();
        assert.deepEqual(again, { status: "paused", action: "context_recording_failed" });
        const notes = runtime.projection().contextRecording?.notes ?? [];
        assert.equal(notes.length, 2, "retry then failure appends a new note");
        assert.equal(notes[0]?.resolution?.resolution, "retry");
        assert.equal(notes[1]?.resolution, undefined);
      } else if (resolution === "proceed_without_manifest") {
        assert.equal(isContextRecordingSuspended(runId), true);
        assert.equal(
          runtime.projection().contextRecording?.waiver?.rationale,
          "The manifest is optional for this run.",
        );
      } else {
        assert.equal(runtime.projection().status, "failed");
        assert.equal(runtime.projection().failureReason, "context_recording_aborted");
        assert.equal(isContextRecordingSuspended(runId), false);
      }
    } finally {
      clearContextRecordingSuspension(runId);
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a user resume with two unresolved context recording notes records one retry covering both", () => {
  const runId = "run_user_two_notes";
  const { root, store } = recordingHarness(runId);
  try {
    const runtime = openRecordingRuntime(store, runId, {
      architect: async () => undefined,
      worker: async () => ({ type: "paused", reason: "unused" }),
    });
    const first = store.append(recordingPauseEvent(runId, 1));
    store.append(recordingPausedEvent(runId, 1));
    const second = store.append(recordingPauseEvent(runId, 2));
    store.append(recordingPausedEvent(runId, 2));
    const resumed = runtime.resume("user-resume-two-notes");
    assert.equal(resumed.status, "running");
    const resolutions = store.readRun(runId).filter((event) => event.type === "context_manifest.recording_resolved");
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0]?.actor.role, "user");
    assert.equal(resolutions[0]?.payload.noteSequence, second.sequence);
    assert.equal(resolutions[0]?.payload.resolution, "retry");
    assert.equal(resolutions[0]?.payload.rationale, "User resumed the run.");
    const notes = resumed.contextRecording?.notes ?? [];
    assert.equal(notes.length, 2);
    assert.equal(notes[0]?.sequence, first.sequence);
    assert.deepEqual(notes[0]?.resolution, notes[1]?.resolution);
    assert.equal(notes[0]?.resolution?.resolution, "retry");
    assert.equal(notes[0]?.resolution?.actor.role, "user");
    assert.equal(notes[0]?.resolution?.sequence, resolutions[0]?.sequence);
    assert.equal(retryResolutionEventCount(notes), 1);
    assert.equal(store.readRun(runId).filter((event) => event.type === "run.resumed").length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the context recording decision turn registers only resolve_context_recording and ask_user", async () => {
  const runId = "run_recording_decision_tools";
  const { root, store } = recordingHarness(runId);
  let decision = 0;
  try {
    const runtime = openRecordingRuntime(store, runId, {
      architect: async (request) => {
        if (request.reason.type === "plan_required") {
          throw contextRecordingFailure(runId, "architect:plan_required");
        }
        assert.equal(request.reason.type, "context_recording_decision_required");
        if (request.reason.type !== "context_recording_decision_required") return;
        decision += 1;
        assert.deepEqual(
          request.tools.definitions().map((tool) => tool.name).sort(),
          ["ask_user", "resolve_context_recording"],
        );
        assert.equal(
          request.reason.retriesRemaining,
          decision === 1 ? CONTEXT_RECORDING_RETRY_LIMIT : CONTEXT_RECORDING_RETRY_LIMIT - 1,
        );
        const resolution = decision === 1 ? "retry" : "abort";
        const result = await request.tools.invoke({
          type: "tool_call",
          callId: `resolve-${decision}`,
          name: "resolve_context_recording",
          arguments: {
            resolution,
            rationale: decision === 1 ? "Retry the manifest." : "Stop the run.",
          },
        }, request.context);
        assert.equal(result.isError, false, result.error?.message ?? "resolution failed");
      },
      worker: async () => ({ type: "paused", reason: "unused" }),
    });
    assert.equal((await runtime.step()).action, "context_recording_failed");
    assert.equal(await runtime.resolveContextRecordingFailure(), "resumed");
    assert.equal((await runtime.step()).action, "context_recording_failed");
    assert.equal(await runtime.resolveContextRecordingFailure(), "aborted");
    assert.equal(decision, 2);
  } finally {
    clearContextRecordingSuspension(runId);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery abandons a recorded multiline project-doc summary and continues", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-doc-recovery-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const commits: string[] = [];
  const runId = "run_doc_recovery";
  try {
    const badBody = Buffer.from("stale state\n");
    const goodBody = Buffer.from("readme body\n");
    const bad = await artifacts.put(badBody, "text/markdown", "docs/project/STATE.md");
    const good = await artifacts.put(goodBody, "text/markdown", "docs/project/README.md");
    const options = {
      runId,
      store,
      artifacts,
      workerDriver: { run: async () => ({ type: "paused" as const, reason: "unused" }) },
      architectDriver: {
        run: async (request: ArchitectActionRequest) => {
          assert.equal(request.reason.type, "plan_required");
          const result = await request.tools.invoke({
            type: "tool_call",
            callId: "plan-after-recovery",
            name: "plan_tasks",
            arguments: {
              revision: 1,
              tasks: [{
                id: "task_a",
                objective: "Draft the public API",
                dependencies: [],
                requiredCapabilities: ["code"],
                acceptanceCriteria: [{ id: "api", text: "The public API is drafted." }],
              }],
            },
          }, request.context);
          assert.equal(result.isError, false, result.error?.message ?? "plan failed");
        },
      },
      integrationDriver: {
        integrate: async () => ({ status: "integrated" as const, integrationRevision: "unused" }),
      },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-09-23T00:00:00.000Z",
      projectDocs: {
        commit: async (input: { summary: string; writes: readonly { path: string }[] }) => {
          commits.push(input.summary);
          if (!input.summary.trim() || input.summary.includes("\n") || input.summary.includes("\0")) {
            throw new Error("Project document summary is invalid.");
          }
          return {
            commit: "c".repeat(40),
            parent: "p".repeat(40),
            head: "c".repeat(40),
            entryPoint: {
              readme: input.writes.some((write) => write.path === "docs/project/README.md"),
              agentsMarkedSection: false,
              claudePointer: false,
              agentsMarkedSectionV2: false,
              claudePointerV2: false,
            },
          };
        },
        relateRevision: async () => "strict_descendant" as const,
        commitHandoffSnapshot: async () => {
          throw new Error("unexpected handoff snapshot commit");
        },
        readHandoffSnapshotFile: async () => {
          throw new Error("unexpected handoff snapshot read");
        },
        readIntegrationTipFile: async () => {
          throw new Error("unexpected integration tip read");
        },
        findTrackedFileWithDigest: async () => {
          throw new Error("unexpected tracked file search");
        },
        findHandoffSnapshotCommit: async () => {
          throw new Error("unexpected handoff snapshot lookup");
        },
        readIntegrationBaselineRevision: async () => {
          throw new Error("unexpected baseline revision read");
        },
        canStageSpecPath: async () => {
          throw new Error("unexpected spec stageability check");
        },
      },
    };
    const runtime = new BuildRuntime(options);
    store.append({
      runId,
      type: "project_doc.requested",
      occurredAt: "2026-09-23T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "bad-state",
      payload: {
        requestId: "bad-state",
        path: "docs/project/STATE.md",
        contentArtifactHash: bad.hash,
        contentBytes: badBody.byteLength,
        summary: "line one\nline two",
      },
    });
    store.append({
      runId,
      type: "project_doc.requested",
      occurredAt: "2026-09-23T00:00:00.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "good-readme",
      payload: {
        requestId: "good-readme",
        path: "docs/project/README.md",
        contentArtifactHash: good.hash,
        contentBytes: goodBody.byteLength,
        summary: "Record the readme",
      },
    });
    const stepped = await runtime.step();
    assert.equal(stepped.action, "plan_required");
    assert.deepEqual(commits, ["Record the readme"]);
    const abandoned = store.readRun(runId).filter((event) => event.type === "project_doc.abandoned");
    assert.equal(abandoned.length, 1);
    assert.equal(abandoned[0]?.payload.requestId, "bad-state");
    assert.equal(abandoned[0]?.payload.reason, "Project document summary is invalid.");
    const projection = runtime.projection();
    assert.equal(
      projection.projectDocs?.pending?.some((request) => request.requestId === "bad-state"),
      false,
    );
    assert.equal(projection.projectDocs?.abandoned?.[0]?.path, "docs/project/STATE.md");
    const pack = buildArchitectContext({
      limits: { maxBytes: 64 * 1024, maxEstimatedTokens: 16 * 1024 },
      objective: "Document the project.",
      reason: { type: "plan_required" },
      projection,
      instructions: [],
      skills: [],
      memories: [],
      evidence: [],
      recentHistory: [],
    });
    assert.match(pack.text, /docs\/project\/STATE.md sequence=\d+ Project document summary is invalid\./);
    const restarted = new BuildRuntime(options);
    await restarted.step();
    assert.deepEqual(commits, ["Record the readme"]);
    assert.equal(
      store.readRun(runId).filter((event) => event.type === "project_doc.abandoned").length,
      1,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function recordingHarness(runId: string) {
  const root = mkdtempSync(join(tmpdir(), `aiboard-${runId}-`));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  return {
    root,
    store,
    architectCalls: { count: 0 },
    workerCalls: { count: 0 },
  };
}

function openRecordingRuntime(
  store: SqliteSchedulerStore,
  runId: string,
  drivers: {
    architect: ArchitectRuntimeDriver["run"];
    worker: WorkerRuntimeDriver["run"];
  },
): BuildRuntime {
  return new BuildRuntime({
    runId,
    store,
    architectDriver: { run: drivers.architect },
    workerDriver: { run: drivers.worker },
    integrationDriver: {
      integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
    },
    maxConcurrency: 1,
    workspaceFor: async () => "C:/work/task_a",
    clock: () => "2026-09-23T00:00:00.000Z",
  });
}

function concurrentRecordingHarness(runId: string) {
  return { ...recordingHarness(runId), calls: [] as string[] };
}

function retryResolutionEventCount(
  notes: ReadonlyArray<{ resolution?: { sequence: number; resolution: string } }>,
): number {
  return new Set(
    notes.flatMap((note) =>
      note.resolution?.resolution === "retry" ? [note.resolution.sequence] : [],
    ),
  ).size;
}

function openConcurrentRecordingRuntime(
  store: SqliteSchedulerStore,
  runId: string,
  calls: string[],
  resolution: "retry" | "proceed_without_manifest" | "abort",
  rationale: string,
): BuildRuntime {
  const runtime = new BuildRuntime({
    runId,
    store,
    architectDriver: {
      run: async (request) => {
        assert.equal(request.reason.type, "context_recording_decision_required");
        if (request.reason.type !== "context_recording_decision_required") return;
        const unresolved = (request.projection.contextRecording?.notes ?? []).filter((note) => !note.resolution);
        assert.equal(request.reason.noteSequence, unresolved.at(-1)?.sequence);
        const result = await request.tools.invoke({
          type: "tool_call",
          callId: "resolve-recording",
          name: "resolve_context_recording",
          arguments: { resolution, rationale },
        }, request.context);
        assert.equal(result.isError, false, result.error?.message ?? "resolution failed");
      },
    },
    workerDriver: {
      run: async (assignment) => {
        calls.push(assignment.task.id);
        if (calls.filter((taskId) => taskId === assignment.task.id).length === 1) {
          throw contextRecordingFailure(runId, "worker:task");
        }
        return { type: "paused", reason: "redispatched" };
      },
    },
    integrationDriver: {
      integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
    },
    maxConcurrency: 2,
    workspaceFor: async (task) => `C:/work/${task.id}`,
    clock: () => "2026-09-23T00:00:00.000Z",
  });
  store.append({
    runId,
    type: "plan.created",
    occurredAt: "2026-09-23T00:00:00.000Z",
    actor: { role: "architect", id: "architect_1" },
    idempotencyKey: "plan:1",
    payload: {
      revision: 1,
      tasks: ["task_a", "task_b"].map((taskId) => ({
        id: taskId,
        objective: `Implement ${taskId}`,
        dependencies: [],
        acceptanceCriteria: [{ id: "ready", text: `${taskId} is complete.` }],
        acceptanceCriteriaVersion: 1,
        status: "planned" as const,
        requiredCapabilities: [],
        attempt: 0,
      })),
    },
  });
  return runtime;
}

function failingManifestStore(calls: { count: number }): ContextManifestStore {
  return {
    record() {
      calls.count += 1;
      throw new Error("manifest store unavailable");
    },
    get: () => undefined,
    listRun: () => [],
    close() {},
  };
}

function failingContextPack() {
  return {
    text: "pack",
    sections: [],
    omissions: [],
    byteLength: 4,
    estimatedTokens: 1,
    digest: "d".repeat(64),
  };
}

function openFailingStoreRuntime(
  store: SqliteSchedulerStore,
  runId: string,
  manifests: ContextManifestStore,
  resolution: "retry" | "proceed_without_manifest" | "abort",
  onReached: () => void,
): BuildRuntime {
  const rationale = resolution === "proceed_without_manifest"
    ? "The manifest is optional for this run."
    : "Chosen.";
  const runtime = new BuildRuntime({
    runId,
    store,
    architectDriver: {
      run: async (request) => {
        assert.equal(request.reason.type, "context_recording_decision_required");
        await recordContextPack({
          store: manifests,
          sleep: async () => undefined,
          attemptBound: 1,
          runId,
          sessionId: `architect:${runId}`,
          actor: { role: "architect", id: "architect_1" },
          role: "architect",
          purpose: "architect:context_recording_decision_required",
          limits: { maxBytes: 1024, maxEstimatedTokens: 128 },
          pack: failingContextPack(),
          recordedAt: "2026-09-23T00:00:00.000Z",
        });
        onReached();
        const result = await request.tools.invoke({
          type: "tool_call",
          callId: "resolve-recording",
          name: "resolve_context_recording",
          arguments: { resolution, rationale },
        }, request.context);
        assert.equal(result.isError, false, result.error?.message ?? "resolution failed");
      },
    },
    workerDriver: {
      run: async (assignment) => {
        await recordContextPack({
          store: manifests,
          sleep: async () => undefined,
          attemptBound: 1,
          runId: assignment.runId,
          sessionId: `worker:${assignment.task.id}:${assignment.attempt}`,
          actor: { role: "worker", id: assignment.workerId },
          role: "worker",
          purpose: "worker:task",
          taskId: assignment.task.id,
          attempt: assignment.attempt,
          limits: { maxBytes: 1024, maxEstimatedTokens: 128 },
          pack: failingContextPack(),
          recordedAt: "2026-09-23T00:00:00.000Z",
        });
        return { type: "paused", reason: "recorded" };
      },
    },
    integrationDriver: {
      integrate: async () => ({ status: "integrated", integrationRevision: "unused" }),
    },
    maxConcurrency: 1,
    workspaceFor: async () => "C:/work/task_a",
    clock: () => "2026-09-23T00:00:00.000Z",
  });
  store.append({
    runId,
    type: "plan.created",
    occurredAt: "2026-09-23T00:00:00.000Z",
    actor: { role: "architect", id: "architect_1" },
    idempotencyKey: "plan:1",
    payload: {
      revision: 1,
      tasks: [{
        id: "task_a",
        objective: "Implement A",
        dependencies: [],
        acceptanceCriteria: [{ id: "ready", text: "Task A is complete." }],
        acceptanceCriteriaVersion: 1,
        status: "planned",
        requiredCapabilities: [],
        attempt: 0,
      }],
    },
  });
  return runtime;
}

function contextRecordingFailure(runId: string, purpose: string): ContextManifestRecordingError {
  return new ContextManifestRecordingError({
    runId,
    sessionId: `${purpose}:session`,
    purpose,
    attempts: 3,
  }, new Error("sqlite locked"));
}

function appendRecordingPause(store: SqliteSchedulerStore, runId: string) {
  const noted = store.append(recordingPauseEvent(runId, 1));
  store.append(recordingPausedEvent(runId, 1));
  return noted;
}

function recordingPauseEvent(runId: string, index: number) {
  return {
    runId,
    type: "context_manifest.recording_failed" as const,
    occurredAt: "2026-09-23T00:00:00.000Z",
    actor: { role: "runner" as const, id: "build-runtime" },
    idempotencyKey: `context-recording-failed:${runId}:${index}`,
    payload: {
      purpose: "worker:task",
      attempts: 3,
      reason: "disk full",
      taskId: "task_a",
      attempt: index,
      revision: "rev-1",
    },
  };
}

function recordingPausedEvent(runId: string, index: number) {
  return {
    runId,
    type: "run.paused" as const,
    occurredAt: "2026-09-23T00:00:00.000Z",
    actor: { role: "runner" as const, id: "build-runtime" },
    idempotencyKey: `context-recording-paused:${runId}:${index}`,
    payload: { reason: "context_recording_failed", taskId: "task_a" },
  };
}

async function decideRecording(
  store: SqliteSchedulerStore,
  runId: string,
  resolution: "retry" | "proceed_without_manifest" | "abort",
  rationale: string,
) {
  const runtime = openRecordingRuntime(store, runId, {
    architect: async (request) => {
      assert.equal(request.reason.type, "context_recording_decision_required");
      const result = await request.tools.invoke({
        type: "tool_call",
        callId: "resolve-recording",
        name: "resolve_context_recording",
        arguments: { resolution, rationale },
      }, request.context);
      assert.equal(result.isError, false, result.error?.message ?? "resolution failed");
    },
    worker: async () => ({ type: "paused", reason: "unused" }),
  });
  appendRecordingPause(store, runId);
  return { runtime, decision: await runtime.resolveContextRecordingFailure() };
}

class ScriptedIntegration implements IntegrationRuntimeDriver {
  readonly calls: string[] = [];
  async integrate(input: { taskId: string; changeSetId: string }) {
    this.calls.push(input.taskId);
    return {
      status: "integrated" as const,
      integrationRevision: `revision_${input.taskId}`,
    };
  }
}

function vf1Inventory(trigger: "planning" | "resume", gitVersion: string): EnvironmentInventory {
  return {
    version: 1,
    trigger,
    platform: "linux",
    arch: "x64",
    runnerNode: "v24.0.0",
    tools: [
      { name: "git", status: "found", path: "/usr/bin/git", version: gitVersion, usedBy: ["runner"] },
      { name: "cargo", status: "missing", usedBy: ["build: cargo build"] },
    ],
    toolsOmitted: 0,
    browsers: [],
    playwrightBrowser: null,
    notes: [],
  };
}

test("VF1 the inventory is recorded before the first planning turn and again after a resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf1-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const triggers: string[] = [];
  const seen: Array<{ reason: string; inventory: unknown; recorded: number }> = [];
  try {
    const runtime = new BuildRuntime({
      runId: "run_vf1",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: {
        run: async (request) => {
          seen.push({
            reason: request.reason.type,
            inventory: request.projection.environmentInventory,
            recorded: store.readRun("run_vf1").filter((event) => event.type === "environment.inventory_recorded").length,
          });
        },
      },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-11-13T00:00:00.000Z",
      environmentInventory: async ({ trigger }) => {
        triggers.push(trigger);
        return vf1Inventory(trigger, triggers.length === 1 ? "git version 2.43.0" : "git version 2.47.1");
      },
    });
    // The no-op Architect turn is refused, as for any run; the inventory came first.
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.deepEqual(triggers, ["planning"]);
    assert.equal(seen[0]?.reason, "plan_required");
    assert.equal(seen[0]?.recorded, 1, "recorded before the Architect's first planning turn");
    assert.equal((seen[0]?.inventory as { trigger?: string } | undefined)?.trigger, "planning");
    // A later step of the same epoch does not probe again.
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.deepEqual(triggers, ["planning"]);

    runtime.pause("user", "vf1-pause");
    assert.equal((await runtime.step()).status, "paused");
    assert.deepEqual(triggers, ["planning"], "a paused run records nothing");
    runtime.resume("vf1-resume");
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.deepEqual(triggers, ["planning", "resume"], "a resumed run records a new inventory");
    const events = store.readRun("run_vf1");
    const inventories = events.filter((event) => event.type === "environment.inventory_recorded");
    assert.equal(inventories.length, 2);
    const resumed = events.find((event) => event.type === "run.resumed")!;
    assert.ok(inventories[1]!.sequence > resumed.sequence);
    assert.equal(inventories[1]!.idempotencyKey, `environment-inventory:${resumed.sequence}`);
    assert.deepEqual(inventories[1]!.actor, { role: "runner", id: "build-runtime" });
    const projected = runtime.projection().environmentInventory;
    assert.equal(projected?.trigger, "resume");
    assert.equal(projected?.tools[0]?.version, "git version 2.47.1");
    assert.equal(projected?.sequence, inventories[1]!.sequence);
    assert.deepEqual(projected?.tools[1], { name: "cargo", status: "missing", usedBy: ["build: cargo build"] });
    // The record replays from the log alone.
    assert.deepEqual(rebuildSchedulerProjection(store.readRun("run_vf1")).environmentInventory, projected);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF4 a mandatory check whose tool is missing pauses once, before planning and any model call; the resume checks again", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const triggers: string[] = [];
  let architectTurns = 0;
  let tscInstalled = false;
  const inventoryFor = (trigger: "planning" | "resume"): EnvironmentInventory => ({
    ...vf1Inventory(trigger, "git version 2.47.1"),
    tools: [
      { name: "git", status: "found", path: "/usr/bin/git", version: "git version 2.47.1", usedBy: ["runner"] },
      tscInstalled
        ? { name: "tsc", status: "found", path: "/usr/bin/tsc", version: "Version 5.6.3", usedBy: ["check typecheck (mandatory): Type-check"] }
        : { name: "tsc", status: "missing", usedBy: ["check typecheck (mandatory): Type-check"] },
      { name: "eslint", status: "missing", usedBy: ["check lint: Lint"] },
    ],
    mandatoryChecks: [{ checkId: "typecheck", label: "Type-check", configLine: 9, tools: ["tsc"], missing: tscInstalled ? [] : ["tsc"] }],
  });
  try {
    // A run on the v1 contract (started before VF3) never runs project checks, so it never stops for one.
    let v1Turns = 0;
    const v1 = new BuildRuntime({
      runId: "run_vf4_v1",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => { v1Turns += 1; } },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-11-13T00:00:00.000Z",
      environmentInventory: async ({ trigger }) => inventoryFor(trigger),
    });
    await assert.rejects(() => v1.step(), /without a typed action/i);
    assert.equal(v1Turns, 1);
    assert.equal(store.readRun("run_vf4_v1").some((event) => event.type === "run.paused"), false);

    store.append({ runId: "run_vf4", type: "run.initialized", occurredAt: "2026-11-13T00:00:00.000Z", actor: { role: "runner", id: "runner" }, idempotencyKey: "init", payload: { verificationContractVersion: 2 } });
    const runtime = new BuildRuntime({
      runId: "run_vf4",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => { architectTurns += 1; } },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-11-13T00:00:00.000Z",
      environmentInventory: async ({ trigger }) => {
        triggers.push(trigger);
        return inventoryFor(trigger);
      },
    });
    const first = await runtime.step();
    assert.deepEqual(first, { status: "paused", action: "mandatory_check_tool_missing" });
    assert.equal(architectTurns, 0, "no model call before the pause");
    const events = store.readRun("run_vf4");
    const pauses = events.filter((event) => event.type === "run.paused");
    assert.equal(pauses.length, 1, "one pause, for every missing mandatory tool");
    assert.ok(pauses[0]!.sequence > events.find((event) => event.type === "environment.inventory_recorded")!.sequence);
    assert.deepEqual(pauses[0]!.actor, { role: "runner", id: "build-runtime" });
    const detail = String(pauses[0]!.payload.detail);
    assert.match(detail, /tsc \(needed by mandatory check "typecheck", aiboard-validation\.json line 9\)/);
    assert.doesNotMatch(detail, /eslint/, "a non-mandatory check's missing tool is no reason to stop");
    // Stepping the paused run does nothing more.
    assert.equal((await runtime.step()).status, "paused");
    assert.deepEqual(triggers, ["planning"]);
    assert.equal(store.readRun("run_vf4").filter((event) => event.type === "run.paused").length, 1);

    // A resume with the tool still missing records a new inventory and pauses again, before any work.
    runtime.resume("vf4-resume-1");
    assert.deepEqual(await runtime.step(), { status: "paused", action: "mandatory_check_tool_missing" });
    assert.deepEqual(triggers, ["planning", "resume"]);
    assert.equal(architectTurns, 0);

    // Once it is installed, the resume's inventory finds it and the Architect plans.
    tscInstalled = true;
    runtime.resume("vf4-resume-2");
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.deepEqual(triggers, ["planning", "resume", "resume"]);
    assert.equal(architectTurns, 1);
    assert.equal(runtime.projection().environmentInventory?.mandatoryChecks?.[0]?.missing.length, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function vf4Inventory(trigger: "planning" | "resume", extra: Partial<EnvironmentInventory>): EnvironmentInventory {
  return { ...vf1Inventory(trigger, "git version 2.47.1"), ...extra };
}

const VF4_MISSING_TSC: Partial<EnvironmentInventory> = {
  mandatoryChecks: [{ checkId: "typecheck", label: "Type-check", configLine: 9, tools: ["tsc"], missing: ["tsc"] }],
};

function vf4Runtime(store: SchedulerStore, runId: string, options: {
  inventory: (trigger: "planning" | "resume") => EnvironmentInventory;
  onArchitect: () => void;
  onInventory?: () => void;
}): BuildRuntime {
  return new BuildRuntime({
    runId,
    store,
    workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
    architectDriver: { run: async () => { options.onArchitect(); } },
    integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
    maxConcurrency: 1,
    workspaceFor: async () => "C:/unused",
    clock: () => "2026-11-13T00:00:00.000Z",
    environmentInventory: async ({ trigger }) => {
      options.onInventory?.();
      return options.inventory(trigger);
    },
  });
}

function initializeV2(store: SchedulerStore, runId: string): void {
  store.append({ runId, type: "run.initialized", occurredAt: "2026-11-13T00:00:00.000Z", actor: { role: "runner", id: "runner" }, idempotencyKey: "init", payload: { verificationContractVersion: 2 } });
}

test("VF4 the gate pauses ahead of an owner note sent while paused, and again on a resume with the tool still missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4-guidance-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let architectTurns = 0;
  let installed = false;
  try {
    initializeV2(store, "run_vf4_guidance");
    const runtime = vf4Runtime(store, "run_vf4_guidance", {
      inventory: (trigger) => vf4Inventory(trigger, installed
        ? { mandatoryChecks: [{ checkId: "typecheck", label: "Type-check", configLine: 9, tools: ["tsc"], missing: [] }] }
        : VF4_MISSING_TSC),
      onArchitect: () => { architectTurns += 1; },
    });
    assert.deepEqual(await runtime.step(), { status: "paused", action: "mandatory_check_tool_missing" });
    // The owner writes a note while the run waits, then resumes with tsc still missing.
    runtime.submitUserGuidance({ guidanceId: "note-1", text: "Use the strict tsconfig.", version: 1, idempotencyKey: "note-1" });
    runtime.resume("vf4-guidance-resume-1");
    assert.deepEqual(await runtime.step(), { status: "paused", action: "mandatory_check_tool_missing" }, "the pending note does not let the run past the gate");
    assert.equal(architectTurns, 0, "no guidance turn and no planning while the tool is missing");
    const events = store.readRun("run_vf4_guidance");
    assert.equal(events.filter((event) => event.type === "run.paused").length, 2);
    assert.equal(rebuildSchedulerProjection(events).userGuidance["note-1"]?.status, "submitted", "the note waits for the resume");

    installed = true;
    runtime.resume("vf4-guidance-resume-2");
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.equal(architectTurns, 1, "with the tool installed the Architect takes its turn");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF4 a Runner that died between the inventory and its pause still pauses: the gate reads the recorded inventory", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4-restart-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let architectTurns = 0;
  let inventories = 0;
  try {
    initializeV2(store, "run_vf4_restart");
    // The previous Runner recorded this epoch's inventory, then died before appending the pause.
    store.append({
      runId: "run_vf4_restart",
      type: "environment.inventory_recorded",
      occurredAt: "2026-11-13T00:00:00.000Z",
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: "environment-inventory:0",
      payload: { ...vf4Inventory("planning", VF4_MISSING_TSC) },
    });
    const restarted = vf4Runtime(store, "run_vf4_restart", {
      inventory: (trigger) => vf4Inventory(trigger, VF4_MISSING_TSC),
      onArchitect: () => { architectTurns += 1; },
      onInventory: () => { inventories += 1; },
    });
    assert.deepEqual(await restarted.step(), { status: "paused", action: "mandatory_check_tool_missing" });
    assert.equal(inventories, 0, "the epoch's inventory is not taken twice");
    assert.equal(architectTurns, 0);
    const pause = store.readRun("run_vf4_restart").find((event) => event.type === "run.paused")!;
    assert.match(String(pause.payload.detail), /tsc \(needed by mandatory check "typecheck", aiboard-validation\.json line 9\)/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF4 a gate pause that cannot be recorded fails the step; it never goes on to planning", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4-append-"));
  const sqlite = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let architectTurns = 0;
  try {
    initializeV2(sqlite, "run_vf4_append");
    const store = new Proxy(sqlite, {
      get(target, property) {
        if (property === "append") {
          return (event: Parameters<SchedulerStore["append"]>[0]) => {
            if (event.type === "run.paused") throw new Error("disk full");
            return target.append(event);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const runtime = vf4Runtime(store, "run_vf4_append", {
      inventory: (trigger) => vf4Inventory(trigger, VF4_MISSING_TSC),
      onArchitect: () => { architectTurns += 1; },
    });
    await assert.rejects(() => runtime.step(), /disk full/);
    await assert.rejects(() => runtime.step(), /disk full/, "every later step stops at the gate too");
    assert.equal(architectTurns, 0);
  } finally {
    sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF4 a malformed aiboard-validation.json stops a v2 run before planning: it names the file and the error and says to start a new Build; a resume stops again and says why", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4-config-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let architectTurns = 0;
  const error = "Project validation config aiboard-validation.json is malformed: checks[0].mandatory must be true or false.";
  // The run reads the file at its fixed starting revision, so every inventory of this run sees the same error.
  const broken = { projectConfigError: error, revision: "a".repeat(40) };
  try {
    // A v1 run does not read declared checks, so the file is no reason to stop it here.
    let v1Turns = 0;
    const v1 = vf4Runtime(store, "run_vf4_config_v1", {
      inventory: (trigger) => vf4Inventory(trigger, broken),
      onArchitect: () => { v1Turns += 1; },
    });
    await assert.rejects(() => v1.step(), /without a typed action/i);
    assert.equal(v1Turns, 1);

    initializeV2(store, "run_vf4_config");
    const triggers: string[] = [];
    const runtime = vf4Runtime(store, "run_vf4_config", {
      inventory: (trigger) => {
        triggers.push(trigger);
        return vf4Inventory(trigger, broken);
      },
      onArchitect: () => { architectTurns += 1; },
    });
    assert.deepEqual(await runtime.step(), { status: "paused", action: "project_validation_config_invalid" });
    assert.equal(architectTurns, 0, "no model call before the pause");
    assert.equal((await runtime.step()).status, "paused");
    let pauses = store.readRun("run_vf4_config").filter((event) => event.type === "run.paused");
    assert.equal(pauses.length, 1, "it pauses once");
    const detail = String(pauses[0]!.payload.detail);
    assert.match(detail, /aiboard-validation\.json is malformed: checks\[0\]\.mandatory must be true or false\./);
    assert.match(detail, /at the revision it started from \(aaaaaaaaaaaa\), so it cannot plan, and a fix made in the project now cannot reach it/);
    assert.match(detail, /start a new Build/);
    assert.doesNotMatch(detail, /then resume/, "it never promises a recovery this run cannot make");

    // A resume reads the same revision: it stops again, before any model call, and says resuming cannot fix it.
    runtime.resume("vf4-config-resume");
    assert.deepEqual(await runtime.step(), { status: "paused", action: "project_validation_config_invalid" });
    assert.deepEqual(triggers, ["planning", "resume"]);
    assert.equal(architectTurns, 0);
    pauses = store.readRun("run_vf4_config").filter((event) => event.type === "run.paused");
    assert.equal(pauses.length, 2);
    assert.match(String(pauses[1]!.payload.detail), /^Resuming cannot fix this, so the Build stopped here again\. /);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF4b the config pause names the revision it read: the start one, then the one a mid-run resume continues from; a retryable read says to resume and a resume gets past it", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf4b-config-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const error = "Project validation config aiboard-validation.json is malformed: checks[0].mandatory must be true or false.";
  try {
    // The run moved on (its integration revision) before the resume read the file again.
    initializeV2(store, "run_vf4b_moved");
    let revision = "a".repeat(40);
    const moved = vf4Runtime(store, "run_vf4b_moved", {
      inventory: (trigger) => vf4Inventory(trigger, { projectConfigError: error, revision }),
      onArchitect: () => assert.fail("no model call while the file is malformed"),
    });
    assert.deepEqual(await moved.step(), { status: "paused", action: "project_validation_config_invalid" });
    revision = "b".repeat(40);
    moved.resume("vf4b-moved-resume");
    assert.deepEqual(await moved.step(), { status: "paused", action: "project_validation_config_invalid" });
    const movedPauses = store.readRun("run_vf4b_moved").filter((event) => event.type === "run.paused").map((event) => String(event.payload.detail));
    assert.match(movedPauses[0]!, /at the revision it started from \(aaaaaaaaaaaa\)/);
    assert.match(movedPauses[1]!, /^Resuming cannot fix this, so the Build stopped here again\. /);
    assert.match(movedPauses[1]!, /at its current revision \(bbbbbbbbbbbb\), the one this resume continues from/);
    assert.doesNotMatch(movedPauses[1]!, /started from/);

    // A permission error in the Runner's checkout: the pause says a resume can help, and one does.
    initializeV2(store, "run_vf4b_retry");
    let readable = false;
    let architectTurns = 0;
    const unreadable = "Project validation config aiboard-validation.json is present but unreadable: the Runner has no permission to read it.";
    const retry = vf4Runtime(store, "run_vf4b_retry", {
      inventory: (trigger) => vf4Inventory(trigger, readable ? { revision: "c".repeat(40) } : { projectConfigError: unreadable, projectConfigErrorRetryable: true, revision: "c".repeat(40) }),
      onArchitect: () => { architectTurns += 1; },
    });
    assert.deepEqual(await retry.step(), { status: "paused", action: "project_validation_config_invalid" });
    const detail = String(store.readRun("run_vf4b_retry").find((event) => event.type === "run.paused")!.payload.detail);
    assert.match(detail, /every resume takes a new one, so this can pass on a resume/);
    assert.doesNotMatch(detail, /Resuming cannot fix this|start a new Build/);
    assert.equal(architectTurns, 0);
    readable = true;
    retry.resume("vf4b-retry-resume");
    await assert.rejects(() => retry.step(), /without a typed action/i);
    assert.equal(architectTurns, 1, "the resume's fresh checkout read the file, so the Architect plans");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF1 an inventory probe that throws is recorded as unavailable and never fails the step", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf1-fail-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  let calls = 0;
  let architectTurns = 0;
  try {
    const runtime = new BuildRuntime({
      runId: "run_vf1_fail",
      store,
      workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
      architectDriver: { run: async () => { architectTurns += 1; } },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      environmentInventory: async () => {
        calls += 1;
        throw new Error("checkout failed");
      },
    });
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    await assert.rejects(() => runtime.step(), /without a typed action/i);
    assert.equal(calls, 1, "the epoch's inventory is taken once, even when it fails");
    assert.equal(architectTurns, 2, "the Architect still gets its turns");
    const inventory = runtime.projection().environmentInventory;
    assert.deepEqual(inventory?.tools, []);
    assert.deepEqual(inventory?.notes, ["The inventory could not be taken: checkout failed"]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("VF7b a new run records Playwright CLI browsing before its first plan; a run from before keeps browser tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-build-runtime-vf7b-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  const configured: Array<{ runId: string; cli: boolean; browser: string | null }> = [];
  const open = (runId: string, browsing: boolean) => new BuildRuntime({
    runId,
    store,
    workerDriver: { run: async () => ({ type: "failed", reason: "unused" }) },
    architectDriver: { run: async () => {} },
    integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
    maxConcurrency: 1,
    workspaceFor: async () => "C:/unused",
    clock: () => "2026-11-13T00:00:00.000Z",
    environmentInventory: async ({ trigger }) => ({ ...vf1Inventory(trigger, "git version 2.47.1"), playwrightBrowser: "chromium" }),
    ...(browsing ? { browsing: { configure: (input: { cli: boolean; browser: string | null }) => { configured.push({ runId, ...input }); } } } : {}),
  });
  try {
    // A new run: the flag comes first, then the inventory, and the CLI is configured with its browser.
    const fresh = open("run_vf7b_new", true);
    await assert.rejects(() => fresh.step(), /without a typed action/i);
    const events = store.readRun("run_vf7b_new");
    const flag = events.find((event) => event.type === "run.browsing_configured")!;
    assert.ok(flag, "the run records how it browses");
    assert.deepEqual(flag.payload, { version: 1, surface: "playwright_cli" });
    assert.deepEqual(flag.actor, { role: "runner", id: "build-runtime" });
    assert.ok(flag.sequence < events.find((event) => event.type === "environment.inventory_recorded")!.sequence);
    assert.deepEqual(configured.at(-1), { runId: "run_vf7b_new", cli: true, browser: "chromium" });
    assert.deepEqual(rebuildSchedulerProjection(events).browsing, { version: 1, surface: "playwright_cli", sequence: flag.sequence });
    // A resume keeps the flag; it is never recorded twice.
    fresh.pause("user", "vf7b-pause");
    await fresh.step();
    fresh.resume("vf7b-resume");
    await assert.rejects(() => fresh.step(), /without a typed action/i);
    assert.equal(store.readRun("run_vf7b_new").filter((event) => event.type === "run.browsing_configured").length, 1);
    assert.deepEqual(configured.at(-1), { runId: "run_vf7b_new", cli: true, browser: "chromium" });
    // The reducer refuses a second flag and a flag from anyone but the build runtime.
    assert.throws(() => store.append({
      runId: "run_vf7b_new", type: "run.browsing_configured", occurredAt: "2026-11-13T00:00:00.000Z",
      actor: { role: "runner", id: "build-runtime" }, idempotencyKey: "second-flag", payload: { version: 1, surface: "playwright_cli" },
    }), /already configured/);

    // A run started by a Runner before VF7b, then resumed by this one: no flag, browser.* stay.
    const old = open("run_vf7b_old", false);
    await assert.rejects(() => old.step(), /without a typed action/i);
    old.pause("user", "old-pause");
    await old.step();
    old.resume("old-resume");
    const upgraded = open("run_vf7b_old", true);
    await assert.rejects(() => upgraded.step(), /without a typed action/i);
    const oldEvents = store.readRun("run_vf7b_old");
    assert.equal(oldEvents.some((event) => event.type === "run.browsing_configured"), false);
    assert.equal(rebuildSchedulerProjection(oldEvents).browsing, undefined);
    assert.deepEqual(configured.at(-1), { runId: "run_vf7b_old", cli: false, browser: "chromium" });
    assert.throws(() => store.append({
      runId: "run_vf7b_old", type: "run.browsing_configured", occurredAt: "2026-11-13T00:00:00.000Z",
      actor: { role: "user", id: "owner" }, idempotencyKey: "user-flag", payload: { version: 1, surface: "playwright_cli" },
    }), /Only the build runtime/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
