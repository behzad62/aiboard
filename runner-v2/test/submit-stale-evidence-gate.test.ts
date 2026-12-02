import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { captureWorkingTreeIdentity } from "../src/command-evidence-identity.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { SqliteAgentSessionStore } from "../src/sqlite-agent-session-store.js";
import { submitWorkerTask, workerSubmissionContext } from "../src/worker-runtime.js";
import {
  captureGitBaseline,
  fixtureGitContext,
  runGitAsync,
  WorkspaceManager,
} from "./support/git-fixture.js";

async function createSubmissionFixture(name: string) {
  const root = mkdtempSync(join(tmpdir(), `aiboard-stale-gate-${name}-`));
  const project = join(root, "project");
  const state = join(root, "state");
  const indexRoot = join(state, "command-index");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(project, "value.txt"), "initial\n");
  const baseline = await captureGitBaseline({
    projectPath: project,
    stateDirectory: state,
    runId: `run_${name}`,
  });
  const workspaces = new WorkspaceManager({
    repositoryRoot: project,
    stateDirectory: state,
    runId: `run_${name}`,
    baselineRevision: baseline.revision,
  });
  const workspace = await workspaces.createTaskWorkspace("T1");
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const evidenceStore = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const ledger = new SqliteToolLedger(join(state, "tool-ledger.sqlite"));
  const sessions = new SqliteAgentSessionStore(join(state, "sessions.sqlite"), artifacts);
  const git = fixtureGitContext();

  const recordCommandEvidence = async (
    idKey: string,
    workingTreeIdentity: Awaited<ReturnType<typeof captureWorkingTreeIdentity>>,
  ) => {
    const out = await artifacts.put(Buffer.from("ok\n"), "text/plain", `${idKey} stdout`);
    const err = await artifacts.put(Buffer.from(""), "text/plain", `${idKey} stderr`);
    return evidenceStore.record({
      runId: `run_${name}`,
      taskId: "T1",
      attempt: 1,
      actor: { role: "worker", id: "worker_T1_1" },
      createdAt: "2026-12-02T09:00:00.000Z",
      idempotencyKey: idKey,
      fact: {
        kind: "command",
        workingTreeIdentity,
        label: idKey,
        command: process.execPath,
        args: ["-e", "console.log('ok')"],
        cwd: workspace.path,
        startedAt: "2026-12-02T09:00:00.000Z",
        finishedAt: "2026-12-02T09:00:01.000Z",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: out.hash,
        stderrArtifactHash: err.hash,
        repositoryRevision: baseline.revision,
      },
    });
  };

  const context = workerSubmissionContext({
    runId: `run_${name}`,
    taskId: "T1",
    attempt: 1,
    actorId: "worker_T1_1",
    sessionId: "worker:T1:1",
    workspace,
    workspaceManager: workspaces,
    artifacts,
    evidenceStore,
    ledger,
    git,
    acceptanceCriteria: [{ id: "C1", text: "value.txt updated and verified" }],
  });

  return {
    root,
    workspace,
    indexRoot,
    git,
    context,
    recordCommandEvidence,
    cleanup: () => {
      evidenceStore.close();
      ledger.close();
      sessions.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("P0-1: submitWorkerTask refuses stale command evidence before creating a commit, then accepts fresh evidence", async () => {
  const fx = await createSubmissionFixture("refuse-then-refresh");
  try {
    writeFileSync(join(fx.workspace.path, "value.txt"), "v1\n");
    const treeV1 = await captureWorkingTreeIdentity(
      fx.workspace.path,
      fx.indexRoot,
      fx.git.lifecycle("inspection").run,
    );
    assert.equal(treeV1.status, "known");
    const ev1 = await fx.recordCommandEvidence("ev-v1", treeV1);
    const out1 = ev1.fact.kind === "command" ? ev1.fact.stdoutArtifactHash : "";

    // Post-evidence edit makes ev1 stale.
    writeFileSync(join(fx.workspace.path, "value.txt"), "v2\n");
    const headBefore = (
      await runGitAsync({ cwd: fx.workspace.path, args: ["rev-parse", "HEAD"] })
    ).stdout.trim();

    await assert.rejects(
      () =>
        submitWorkerTask(fx.context, {
          summary: "Attempt with stale evidence",
          readiness: "ready_for_architect_review",
          unresolvedConcerns: [],
          criterionEvidenceLinks: [
            { criterionId: "C1", evidenceId: ev1.id, artifactHashes: [out1] },
          ],
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /stale/i);
        assert.match(msg, /C1/);
        assert.match(msg, new RegExp(ev1.id));
        return true;
      },
    );

    // No throwaway commit should have been created when refused.
    const headAfterRefusal = (
      await runGitAsync({ cwd: fx.workspace.path, args: ["rev-parse", "HEAD"] })
    ).stdout.trim();
    assert.equal(headAfterRefusal, headBefore);

    // Refresh evidence on v2 and resubmit cleanly.
    const treeV2 = await captureWorkingTreeIdentity(
      fx.workspace.path,
      fx.indexRoot,
      fx.git.lifecycle("inspection").run,
    );
    assert.equal(treeV2.status, "known");
    assert.notEqual(treeV2.treeId, treeV1.treeId);
    const ev2 = await fx.recordCommandEvidence("ev-v2", treeV2);
    const out2 = ev2.fact.kind === "command" ? ev2.fact.stdoutArtifactHash : "";

    const changeSet = await submitWorkerTask(fx.context, {
      summary: "Fresh submission after re-running evidence",
      readiness: "ready_for_architect_review",
      unresolvedConcerns: [],
      criterionEvidenceLinks: [
        { criterionId: "C1", evidenceId: ev2.id, artifactHashes: [out2] },
      ],
    });
    assert.equal(changeSet.criterionEvidenceLinks?.[0]?.freshness?.status, "current");
  } finally {
    fx.cleanup();
  }
});

test("P0-1: submitWorkerTask refuses tree_changed_during_command evidence by default", async () => {
  const fx = await createSubmissionFixture("changed-during-cmd");
  try {
    writeFileSync(join(fx.workspace.path, "value.txt"), "v1\n");
    const ev = await fx.recordCommandEvidence("ev-mutated", {
      status: "unknown",
      reason: "tree_changed_during_command",
      capturedTreeId: "a".repeat(40),
      settledTreeId: "b".repeat(40),
    });
    const out = ev.fact.kind === "command" ? ev.fact.stdoutArtifactHash : "";

    await assert.rejects(
      () =>
        submitWorkerTask(fx.context, {
          summary: "Mutated mid-command",
          readiness: "ready_for_architect_review",
          unresolvedConcerns: [],
          criterionEvidenceLinks: [
            { criterionId: "C1", evidenceId: ev.id, artifactHashes: [out] },
          ],
        }),
      /tree_changed_during_command|changed while/i,
    );
  } finally {
    fx.cleanup();
  }
});

test("P0-1: explicit allowStaleEvidence opt-in permits submission while preserving stale freshness annotation", async () => {
  const fx = await createSubmissionFixture("allow-stale-opt-in");
  try {
    writeFileSync(join(fx.workspace.path, "value.txt"), "v1\n");
    const treeV1 = await captureWorkingTreeIdentity(
      fx.workspace.path,
      fx.indexRoot,
      fx.git.lifecycle("inspection").run,
    );
    const ev1 = await fx.recordCommandEvidence("ev-v1", treeV1);
    const out1 = ev1.fact.kind === "command" ? ev1.fact.stdoutArtifactHash : "";

    writeFileSync(join(fx.workspace.path, "value.txt"), "v2\n");
    const changeSet = await submitWorkerTask(fx.context, {
      summary: "Intentional stale submission for Architect override",
      readiness: "ready_for_architect_review",
      unresolvedConcerns: [],
      allowStaleEvidence: true,
      criterionEvidenceLinks: [
        { criterionId: "C1", evidenceId: ev1.id, artifactHashes: [out1] },
      ],
    } as Parameters<typeof submitWorkerTask>[1]);
    assert.equal(changeSet.criterionEvidenceLinks?.[0]?.freshness?.status, "stale");
    assert.equal(changeSet.criterionEvidenceLinks?.[0]?.freshness?.reason, "taken before later edits");
  } finally {
    fx.cleanup();
  }
});
