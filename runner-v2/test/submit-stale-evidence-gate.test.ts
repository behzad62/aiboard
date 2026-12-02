import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { findStaleCriterionEvidence } from "../src/change-set.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { createSubmitTaskTool } from "../src/worker-lifecycle-tools.js";
import {
  submitWorkerTask,
  workerSubmissionContext,
} from "../src/worker-runtime.js";
import { createRunGitExecutionContext } from "../src/git-run-context.js";
import { createExecutionGrantAuthority } from "../src/execution-grants.js";
import {
  runGit,
  runGitBytes,
  WorkspaceManager,
} from "./support/git-fixture.js";

async function initRepo(project: string, files: Record<string, string>): Promise<string> {
  mkdirSync(project, { recursive: true });
  await runGit({ cwd: project, args: ["init"] });
  await runGit({ cwd: project, args: ["config", "user.email", "test@aiboard.local"] });
  await runGit({ cwd: project, args: ["config", "user.name", "Test"] });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(project, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "init"] });
  return (await runGit({ cwd: project, args: ["rev-parse", "HEAD"] })).stdout.trim();
}

function makeFixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p01-failclosed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setupWorkspaceAndStores(root: string, options: { revParseFailure?: boolean } = {}) {
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const baseline = await initRepo(project, { "src/app.ts": "export const value = 1;\n" });
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const ledger = new SqliteToolLedger(join(state, "ledger.sqlite"));
  const schedulerStore = new SqliteSchedulerStore(join(state, "scheduler.sqlite"));
  const grants = createExecutionGrantAuthority();
  const execution = {
    execute: async (request: { workingDirectory: string; arguments: readonly string[]; explicitEnvironment?: Record<string, string | undefined>; context: { callId: string; executionGrant?: unknown } }) => {
      if (options.revParseFailure && request.arguments.includes("rev-parse") && request.arguments.some((a) => a.includes("^{tree}"))) {
        return {
          enforcement: "unconfined_explicit_full",
          disclosure: "unconfined_explicit_full",
          capturedOutput: { stdout: Buffer.alloc(0), stderr: Buffer.from("simulated rev-parse failure"), complete: true },
          process: {
            logicalProcessId: request.context.callId,
            outcome: "exited",
            exitCode: 128,
            finishedAt: new Date().toISOString(),
            cleanup: { state: "verified_empty", verifiedAt: new Date().toISOString() },
            output: [
              { stream: "stdout", tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
              { stream: "stderr", tail: "simulated rev-parse failure", totalBytes: 27, truncated: false, spillBytes: 0, lossyBytes: 0 },
            ],
          },
        };
      }
      const res = await runGitBytes({
        cwd: request.workingDirectory,
        args: request.arguments,
        env: request.explicitEnvironment,
        allowFailure: true,
      });
      return {
        enforcement: "unconfined_explicit_full",
        disclosure: "unconfined_explicit_full",
        capturedOutput: { stdout: res.stdout, stderr: Buffer.from(res.stderr), complete: true },
        process: {
          logicalProcessId: request.context.callId,
          outcome: "exited",
          exitCode: res.exitCode,
          finishedAt: new Date().toISOString(),
          cleanup: { state: "verified_empty", verifiedAt: new Date().toISOString() },
          output: [
            { stream: "stdout", tail: res.stdout.toString("utf8"), totalBytes: res.stdout.byteLength, truncated: false, spillBytes: 0, lossyBytes: 0 },
            { stream: "stderr", tail: res.stderr, totalBytes: Buffer.byteLength(res.stderr), truncated: false, spillBytes: 0, lossyBytes: 0 },
          ],
        },
      };
    },
  } as unknown as import("../src/one-shot-command-executor.js").OneShotCommandExecutor;

  const git = createRunGitExecutionContext({
    runId: "run_p01",
    projectRoot: project,
    stateDirectory: state,
    permissionProfile: "full",
    execution,
    executionGrants: grants,
    artifacts: { stat: async () => { throw new Error("unused"); }, get: async () => { throw new Error("unused"); } },
    assertOpen: () => undefined,
  });

  const workspaceManager = new WorkspaceManager({
    runId: "run_p01",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: baseline,
  });
  const workspace = await workspaceManager.createTaskWorkspace("T1");

  schedulerStore.append({
    runId: "run_p01",
    type: "run.initialized",
    occurredAt: "2026-12-02T00:00:00.000Z",
    actor: { role: "runner", id: "runner" },
    idempotencyKey: "created",
    payload: { objective: "test", baselineRevision: baseline },
  });
  schedulerStore.append({
    runId: "run_p01",
    type: "plan.created",
    occurredAt: "2026-12-02T00:00:01.000Z",
    actor: { role: "architect", id: "arch" },
    idempotencyKey: "plan",
    payload: {
      revision: 1,
      tasks: [{
        id: "T1",
        objective: "update app",
        dependencies: [],
        status: "planned",
        attempt: 0,
        requiredCapabilities: [],
        acceptanceCriteria: [{ id: "c1", text: "app exports 2" }],
      }],
    },
  });
  schedulerStore.append({
    runId: "run_p01",
    type: "task.transitioned",
    occurredAt: "2026-12-02T00:00:02.000Z",
    actor: { role: "runner", id: "scheduler" },
    idempotencyKey: "assign-1",
    payload: { taskId: "T1", status: "assigned", patch: { attempt: 1, assignedWorkerId: "worker_1", workspacePath: workspace.path } },
  });
  schedulerStore.append({
    runId: "run_p01",
    type: "task.transitioned",
    occurredAt: "2026-12-02T00:00:03.000Z",
    actor: { role: "runner", id: "scheduler" },
    idempotencyKey: "run-1",
    payload: { taskId: "T1", status: "running", patch: { attempt: 1, assignedWorkerId: "worker_1" } },
  });

  return {
    project,
    state,
    artifacts,
    evidenceStore,
    ledger,
    schedulerStore,
    grants,
    git,
    workspaceManager,
    workspace,
    close: async () => {
      await grants.revokeAll("cleanup");
      evidenceStore.close();
      ledger.close();
      schedulerStore.close();
    },
  };
}

test("P0-1 Gap 1: worker cannot self-bypass stale evidence, unknown tree identity and rev-parse/git failures fail closed, and legacy undefined identity remains compatible", async (t) => {
  // 1. Worker submit_task schema & validator MUST NOT expose allowStaleEvidence
  const submitTool = createSubmitTaskTool(
    async () => { throw new Error("unused"); },
    { requireCriterionEvidenceLinks: true },
  );
  const props = (submitTool.definition.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  assert.equal("allowStaleEvidence" in props, false, "worker submit_task schema must NEVER expose unilateral allowStaleEvidence bypass");

  // 2. findStaleCriterionEvidence fails closed on invalid submittedTreeId and on unknown workingTreeIdentity
  assert.throws(
    () => findStaleCriterionEvidence({ submittedTreeId: "not-a-hash", criterionEvidenceLinks: [], evidenceRecords: [] }),
    /invalid candidate tree identity/i,
  );
  const validTree = "a".repeat(40);
  const unknownItems = findStaleCriterionEvidence({
    submittedTreeId: validTree,
    criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: "ev_unknown", artifactHashes: ["b".repeat(64)] }],
    evidenceRecords: [{
      id: "ev_unknown",
      runId: "r",
      taskId: "T1",
      attempt: 1,
      status: "observed",
      actor: { role: "worker", id: "w" },
      createdAt: "2026-12-02T00:00:00Z",
      idempotencyKey: "k",
      fact: {
        kind: "command",
        label: "test",
        command: "node",
        args: [],
        cwd: ".",
        startedAt: "2026-12-02T00:00:00Z",
        finishedAt: "2026-12-02T00:00:01Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: "b".repeat(64),
        stderrArtifactHash: "c".repeat(64),
        workingTreeIdentity: { status: "unknown", reason: "capture_failed" },
      },
    }],
  });
  assert.equal(unknownItems.length, 1);
  assert.equal(unknownItems[0]?.status, "unknown_tree_identity");

  // 3. Live workspace test: rev-parse failure AND missing git BOTH fail closed (never silently pass!)
  const root = makeFixture(t);
  const env = await setupWorkspaceAndStores(root, { revParseFailure: true });
  try {
    writeFileSync(join(env.workspace.path, "src/app.ts"), "export const value = 2;\n");
    const out = await env.artifacts.put(Buffer.from("ok\n"), "text/plain");
    const err = await env.artifacts.put(Buffer.alloc(0), "text/plain");
    const staleRecord = env.evidenceStore.record({
      runId: "run_p01",
      taskId: "T1",
      attempt: 1,
      actor: { role: "worker", id: "worker_1" },
      createdAt: "2026-12-02T00:00:04.000Z",
      idempotencyKey: "ev-1",
      fact: {
        kind: "command",
        label: "unit",
        command: "node",
        args: ["--test"],
        cwd: env.workspace.path,
        startedAt: "2026-12-02T00:00:03.000Z",
        finishedAt: "2026-12-02T00:00:04.000Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: out.hash,
        stderrArtifactHash: err.hash,
        workingTreeIdentity: { status: "known", treeId: "1".repeat(40) },
      },
    });

    const ctxWithFailingRevParse = workerSubmissionContext({
      git: env.git,
      runId: "run_p01",
      sessionId: "worker:T1:1",
      taskId: "T1",
      actorId: "worker_1",
      attempt: 1,
      workspace: env.workspace,
      workspaceManager: env.workspaceManager,
      artifacts: env.artifacts,
      ledger: env.ledger,
      schedulerStore: env.schedulerStore,
      evidenceStore: env.evidenceStore,
    });
    await assert.rejects(
      () => submitWorkerTask(ctxWithFailingRevParse, {
        summary: "attempt submit when rev-parse fails",
        readiness: "ready_for_architect_review",
        unresolvedConcerns: [],
        criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: staleRecord.id, artifactHashes: [out.hash] }],
      }),
      /failed to resolve candidate working tree identity/i,
    );

    // Missing options.git MUST ALSO fail closed when tracked command criterion evidence is submitted
    const ctxWithoutGit = workerSubmissionContext({
      runId: "run_p01",
      sessionId: "worker:T1:1",
      taskId: "T1",
      actorId: "worker_1",
      attempt: 1,
      workspace: env.workspace,
      workspaceManager: env.workspaceManager,
      artifacts: env.artifacts,
      ledger: env.ledger,
      schedulerStore: env.schedulerStore,
      evidenceStore: env.evidenceStore,
    });
    await assert.rejects(
      () => submitWorkerTask(ctxWithoutGit, {
        summary: "attempt submit without git runner",
        readiness: "ready_for_architect_review",
        unresolvedConcerns: [],
        criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: staleRecord.id, artifactHashes: [out.hash] }],
      }),
      /Git runner is unavailable to verify candidate working tree freshness/i,
    );

    // Legacy pre-V1 record with workingTreeIdentity === undefined stays compatible without requiring git freshness check
    const legacyRecord = env.evidenceStore.record({
      runId: "run_p01",
      taskId: "T1",
      attempt: 1,
      actor: { role: "worker", id: "worker_1" },
      createdAt: "2026-12-02T00:00:05.000Z",
      idempotencyKey: "ev-legacy",
      fact: {
        kind: "command",
        label: "legacy",
        command: "node",
        args: ["--test"],
        cwd: env.workspace.path,
        startedAt: "2026-12-02T00:00:04.000Z",
        finishedAt: "2026-12-02T00:00:05.000Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: out.hash,
        stderrArtifactHash: err.hash,
      },
    });
    const legacyChangeSet = await submitWorkerTask(ctxWithFailingRevParse, {
      summary: "legacy submission without workingTreeIdentity",
      readiness: "ready_for_architect_review",
      unresolvedConcerns: [],
      criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: legacyRecord.id, artifactHashes: [out.hash] }],
    });
    assert.ok(legacyChangeSet.id);
  } finally {
    await env.close();
  }
});

test("P0-1 Gap 1: only durable Architect-authorized scoped exemption permits stale evidence submission (wrong actor/evidence/attempt still refused)", async (t) => {
  const root = makeFixture(t);
  const env = await setupWorkspaceAndStores(root);
  try {
    writeFileSync(join(env.workspace.path, "src/app.ts"), "export const value = 2;\n");
    const headBefore = (await runGit({ cwd: env.workspace.path, args: ["rev-parse", "HEAD"] })).stdout.trim();
    const out = await env.artifacts.put(Buffer.from("tests 1 pass 1\n"), "text/plain");
    const err = await env.artifacts.put(Buffer.alloc(0), "text/plain");
    const staleRecord = env.evidenceStore.record({
      runId: "run_p01",
      taskId: "T1",
      attempt: 1,
      actor: { role: "worker", id: "worker_1" },
      createdAt: "2026-12-02T00:00:04.000Z",
      idempotencyKey: "ev-stale",
      fact: {
        kind: "command",
        label: "unit",
        command: "node",
        args: ["--test"],
        cwd: env.workspace.path,
        startedAt: "2026-12-02T00:00:03.000Z",
        finishedAt: "2026-12-02T00:00:04.000Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: out.hash,
        stderrArtifactHash: err.hash,
        workingTreeIdentity: { status: "known", treeId: "1".repeat(40) },
      },
    });

    const ctx = workerSubmissionContext({
      git: env.git,
      runId: "run_p01",
      sessionId: "worker:T1:1",
      taskId: "T1",
      actorId: "worker_1",
      attempt: 1,
      workspace: env.workspace,
      workspaceManager: env.workspaceManager,
      artifacts: env.artifacts,
      ledger: env.ledger,
      schedulerStore: env.schedulerStore,
      evidenceStore: env.evidenceStore,
    });

    // 1. Without Architect exemption, stale submission is refused BEFORE commit (HEAD unchanged!)
    await assert.rejects(
      () => submitWorkerTask(ctx, {
        summary: "unapproved stale submit",
        readiness: "ready_for_architect_review",
        unresolvedConcerns: [],
        criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: staleRecord.id, artifactHashes: [out.hash] }],
      }),
      /failed tree freshness verification/i,
    );
    const headAfterRefusal = (await runGit({ cwd: env.workspace.path, args: ["rev-parse", "HEAD"] })).stdout.trim();
    assert.equal(headAfterRefusal, headBefore, "refused submission must create zero throwaway commits");

    // 2. Worker asks Architect; non-Architect actor trying to grant exemption is rejected by scheduler reducer!
    env.schedulerStore.append({
      runId: "run_p01",
      type: "guidance.requested",
      occurredAt: "2026-12-02T00:00:05.000Z",
      actor: { role: "worker", id: "worker_1" },
      idempotencyKey: "g-req-1",
      payload: { requestId: "g-stale-1", taskId: "T1", question: "Exempt c1?", blocking: true, evidenceSequence: 0 },
    });
    assert.throws(
      () => env.schedulerStore.append({
        runId: "run_p01",
        type: "guidance.answered",
        occurredAt: "2026-12-02T00:00:06.000Z",
        actor: { role: "worker", id: "worker_1" },
        idempotencyKey: "g-forged-1",
        payload: {
          requestId: "g-stale-1",
          expectedVersion: 1,
          answer: "self-approved",
          staleEvidenceExemptions: [{ criterionId: "c1", evidenceId: staleRecord.id, rationale: "forged" }],
        },
      }),
      /Only the Architect may answer guidance/i,
    );

    // 3. Architect grants exemption for WRONG evidenceId -> still refused!
    env.schedulerStore.append({
      runId: "run_p01",
      type: "guidance.answered",
      occurredAt: "2026-12-02T00:00:06.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "g-ans-wrong",
      payload: {
        requestId: "g-stale-1",
        expectedVersion: 1,
        answer: "exempt other evidence",
        staleEvidenceExemptions: [{ criterionId: "c1", evidenceId: "ev_other", rationale: "other" }],
      },
    });
    await assert.rejects(
      () => submitWorkerTask(ctx, {
        summary: "mismatched exemption",
        readiness: "ready_for_architect_review",
        unresolvedConcerns: [],
        criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: staleRecord.id, artifactHashes: [out.hash] }],
      }),
      /failed tree freshness verification/i,
    );

    // 4. Architect grants scoped exemption for EXACT (T1, attempt 1, c1, staleRecord.id) -> succeeds, preserving stale annotation for reviewer!
    env.schedulerStore.append({
      runId: "run_p01",
      type: "guidance.requested",
      occurredAt: "2026-12-02T00:00:07.000Z",
      actor: { role: "worker", id: "worker_1" },
      idempotencyKey: "g-req-2",
      payload: { requestId: "g-stale-2", taskId: "T1", question: "Exempt exact c1?", blocking: true, evidenceSequence: 0 },
    });
    env.schedulerStore.append({
      runId: "run_p01",
      type: "guidance.answered",
      occurredAt: "2026-12-02T00:00:08.000Z",
      actor: { role: "architect", id: "arch" },
      idempotencyKey: "g-ans-exact",
      payload: {
        requestId: "g-stale-2",
        expectedVersion: 1,
        answer: "Exempted exact stale evidence for notes-only change.",
        staleEvidenceExemptions: [{ criterionId: "c1", evidenceId: staleRecord.id, rationale: "Notes-only change outside criterion scope" }],
      },
    });
    const cs = await submitWorkerTask(ctx, {
      summary: "submit with Architect-authorized scoped exemption",
      readiness: "ready_for_architect_review",
      unresolvedConcerns: [],
      criterionEvidenceLinks: [{ criterionId: "c1", evidenceId: staleRecord.id, artifactHashes: [out.hash] }],
    });
    assert.equal(cs.criterionEvidenceLinks?.[0]?.freshness?.status, "stale", "stale freshness fact must remain truthfully recorded for reviewer & Architect override");
  } finally {
    await env.close();
  }
});
