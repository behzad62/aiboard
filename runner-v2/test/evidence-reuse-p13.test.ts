import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { RUNNER_PROCESS_MARK_NAME } from "../src/child-environment.js";
import { fingerprintChildEnvironment, workingTreeForRunner } from "../src/command-evidence-identity.js";
import {
  classifyDeterministicCrossWorktreeCommand,
  commandReuseKey,
  crossWorktreeCommandReuseKey,
  findReusableCommand,
} from "../src/command-evidence-reuse.js";
import { createEvidenceTools } from "../src/evidence-tools.js";
import { createExecutionHost } from "../src/execution-host.js";
import { snapshotNativeBuildAmbientEnvironment } from "../src/native-build-factory.js";
import { bindCommandEvidenceReuse } from "../src/one-shot-command-executor.js";
import { emptyRunnerCapabilitiesConfig } from "../src/runner-capabilities-config.js";
import { createRunnerCapabilityContract } from "../src/runner-capability-contract.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { openSqliteDurableProcessKernel } from "../src/durable-process-store.js";
import { captureGitBaseline, runGit, WorkspaceManager } from "./support/git-fixture.js";

test("P1-3: per-invocation AIBOARD_PROCESS_MARK stays out of environmentDigest and colocated node/npm/npx resolve deterministically", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p13-reuse-"));
  const nodeDir = dirname(process.execPath);
  const tree = { status: "known" as const, treeId: "a".repeat(40) };
  const execContext = {
    requiredLifecycleScope: "process_group",
    implementationDigest: "b".repeat(64),
    configDigest: "c".repeat(64),
  };
  try {
    const envA = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionA:inv1" },
      executable: "node",
      cwd: root,
    });
    const envB = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionB:inv2" },
      executable: "node",
      cwd: root,
    });
    assert.equal(envA.status, "known");
    assert.equal(envA.runtime?.versionSource, "runner_node_same_executable");
    assert.deepEqual(envA, envB, "different AIBOARD_PROCESS_MARK values must produce identical environment identity");

    const keyA = commandReuseKey(
      { executable: "node", arguments: ["--version"], workingDirectory: root, timeoutMs: 60_000 },
      tree,
      envA,
      execContext,
    );
    const keyB = commandReuseKey(
      { executable: "node", arguments: ["--version"], workingDirectory: root, timeoutMs: 60_000 },
      tree,
      envB,
      execContext,
    );
    assert.ok(keyA);
    assert.equal(keyA, keyB);

    // Colocated npm/npx resolve against the Runner's exact Node directory and produce a known reuse key.
    const npmEnv = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionA:inv3" },
      executable: "npm",
      cwd: root,
    });
    assert.equal(npmEnv.status, "known");
    assert.equal(npmEnv.runtime?.versionSource, "runner_node_colocated_npm");
    const npmKey = commandReuseKey(
      { executable: "npm", arguments: ["run", "typecheck:runner-v2"], workingDirectory: root, timeoutMs: 120_000 },
      tree,
      npmEnv,
      execContext,
    );
    assert.ok(npmKey, "colocated npm must produce a valid deterministic reuse key");

    // Non-colocated / arbitrary binaries still fail closed to status: "unknown" and undefined key.
    const pyEnv = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir },
      executable: "python",
      cwd: root,
    });
    assert.equal(pyEnv.status, "unknown");
    assert.equal(
      commandReuseKey(
        { executable: "python", arguments: ["-m", "pytest"], workingDirectory: root, timeoutMs: 60_000 },
        tree,
        pyEnv,
        execContext,
      ),
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gap 3 (P1-3): allowlist classifies pure read-only commands vs unsafe/path-mutating commands fail-closed", () => {
  assert.equal(classifyDeterministicCrossWorktreeCommand("npm", ["run", "typecheck:runner-v2"]).eligible, true);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npm.cmd", ["run", "lint"]).eligible, true);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["tsc", "--noEmit", "-p", "runner-v2/tsconfig.json"]).eligible, true);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["tsx", "--test", "--test-concurrency=1", "runner-v2/test/a.test.ts"]).eligible, true);
  assert.equal(classifyDeterministicCrossWorktreeCommand(process.execPath, ["--test", "a.test.mjs"]).eligible, true);

  // Refusals: arbitrary scripts, mutating suffixes/flags, output files, absolute/drive-relative paths, parent traversal, non-node binaries
  assert.equal(classifyDeterministicCrossWorktreeCommand("npm", ["run", "build"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npm", ["run", "lint:fix"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npm", ["run", "check:write"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["tsc", "--noEmit", "false"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["tsc", "--noEmit", "--build"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["tsc", "--noEmit", "--watch"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["eslint", "--fix", "src/a.ts"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["eslint", "--cache", "src/a.ts"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("npx", ["eslint", "-oout.txt", "src/a.ts"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "--test-reporter-destination=out.xml", "a.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "--test-update-snapshots", "a.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "--watch", "a.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "-r", "./preload.js", "a.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "C:/abs/a.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "C:rel.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["--test", "../escape.test.mjs"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("node", ["-e", "console.log(1)"]).eligible, false);
  assert.equal(classifyDeterministicCrossWorktreeCommand("python", ["-m", "pytest"]).eligible, false);
});

test("Gap 3 (P1-3) end-to-end: deterministic command reuses safely across isolated Git worktrees (>50% eligible hit rate) and fails closed on tree change, freshExecution, or path-dependent output", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-gap3-cross-wt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(project, "deterministic.test.mjs"),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('pure math', () => assert.equal(2 + 2, 4));\n",
  );
  writeFileSync(
    join(project, "path-leaky.test.mjs"),
    "import test from 'node:test'; test('prints cwd', () => console.log('CWD=' + process.cwd()));\n",
  );
  writeFileSync(join(project, "package-lock.json"), JSON.stringify({ name: "fixture", lockfileVersion: 3 }));
  await runGit({ cwd: project, args: ["init"] });
  await runGit({ cwd: project, args: ["config", "user.email", "test@aiboard.local"] });
  await runGit({ cwd: project, args: ["config", "user.name", "Test"] });
  await runGit({ cwd: project, args: ["add", "-A"] });
  await runGit({ cwd: project, args: ["commit", "-m", "initial"] });
  await captureGitBaseline({ projectPath: project, stateDirectory: state, runId: "gap3-cross" });
  const headRev = (await runGit({ cwd: project, args: ["rev-parse", "HEAD"] })).stdout.trim();
  const workspaces = new WorkspaceManager({
    runId: "gap3-cross",
    repositoryRoot: project,
    stateDirectory: state,
    baselineRevision: headRev,
  });
  const wt1 = await workspaces.createTaskWorkspace("T-1");
  const wt2 = await workspaces.createTaskWorkspace("T-2");
  const wt3 = await workspaces.createTaskWorkspace("T-3");
  assert.notEqual(wt1.path, wt2.path);

  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const evidence = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const ambient = { ...snapshotNativeBuildAmbientEnvironment() };
  delete ambient.NODE_TEST_CONTEXT;
  const host = createExecutionHost({
    projectRoot: project,
    stateDirectory: state,
    artifacts,
    ambientEnvironment: ambient,
  });
  try {
    const config = emptyRunnerCapabilitiesConfig();
    const capabilityContract = await createRunnerCapabilityContract(config);
    const binding = await host.bindRun({
      runId: "gap3-cross",
      permissionProfile: "full",
      capabilityContract,
      capabilitiesConfig: config,
    });
    bindCommandEvidenceReuse(binding.commandExecution, "gap3-cross", {
      store: evidence,
      artifacts,
      captureTree: async (cwd) =>
        (await binding.git.workingTreeForCurrentCall?.(cwd)) ??
        (await workingTreeForRunner(binding.git.lifecycle("verification").run, cwd)),
    });
    const runTool = async (opts: {
      callId: string;
      sessionId: string;
      taskId: string;
      workspacePath: string;
      args: string[];
      timeoutMs?: number;
      freshExecution?: boolean;
    }) => {
      const tool = createEvidenceTools({
        git: binding.git,
        store: evidence,
        artifacts,
        taskId: opts.taskId,
        execution: binding.commandExecution,
        ...(opts.freshExecution ? { freshExecution: true } : {}),
      }).find((item) => item.definition.name === "run_evidence_command")!;
      const actor = { role: "worker" as const, id: `worker-${opts.taskId}` };
      const identity = {
        runId: "gap3-cross",
        sessionId: opts.sessionId,
        actor,
        callId: opts.callId,
        toolName: "run_evidence_command",
        permissionProfile: "full" as const,
      };
      const grant = await binding.executionGrants.issue({
        ...identity,
        workspacePath: opts.workspacePath,
        access: [{ path: opts.workspacePath, mode: "write" }],
        externalApproved: true,
        destructiveApproved: false,
        networkApproved: false,
      });
      const context = { ...identity, workspacePath: opts.workspacePath, executionGrant: grant };
      const valid = tool.validate({
        label: opts.callId,
        command: process.execPath,
        args: opts.args,
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      });
      assert.equal(valid.ok, true);
      if (!valid.ok) throw new Error("invalid");
      try {
        const res = await binding.git.withCall(context, () => tool.execute(valid.value, context));
        assert.equal(res.isError, false, JSON.stringify(res));
      } finally {
        await binding.executionGrants.revoke(grant, "completed");
      }
      return evidence.list({ runId: "gap3-cross" }).find((r) => r.fact.kind === "command" && r.fact.label === opts.callId)!;
    };

    // 1. Cold run in wt1 -> miss (real execution)
    const r1 = await runTool({
      callId: "det-wt1",
      sessionId: "sess-1",
      taskId: "T-1",
      workspacePath: wt1.path,
      args: ["--test", "deterministic.test.mjs"],
      timeoutMs: 60_000,
    });
    assert.equal(r1.fact.kind, "command");
    if (r1.fact.kind !== "command") throw new Error("expected command");
    assert.equal(r1.fact.reused_from, undefined, "first execution in wt1 must execute fresh");
    assert.ok(r1.fact.executionSnapshot?.crossWorktreeKey, "allowlisted command must record crossWorktreeKey");

    // 2. Same deterministic command in SEPARATE worktree wt2 (different cwd, different session/process mark, different timeoutMs) -> HIT!
    const r2 = await runTool({
      callId: "det-wt2",
      sessionId: "sess-2",
      taskId: "T-2",
      workspacePath: wt2.path,
      args: ["--test", "deterministic.test.mjs"],
      timeoutMs: 90_000,
    });
    assert.equal(r2.fact.kind === "command" && r2.fact.reused_from, r1.id, "wt2 on identical tree must reuse wt1 deterministic result");

    // 3. Same deterministic command in SEPARATE worktree wt3 -> HIT! (2/3 = 66.7% > 50% eligible hit rate!)
    const r3 = await runTool({
      callId: "det-wt3",
      sessionId: "sess-3",
      taskId: "T-3",
      workspacePath: wt3.path,
      args: ["--test", "deterministic.test.mjs"],
      timeoutMs: 120_000,
    });
    assert.equal(r3.fact.kind === "command" && r3.fact.reused_from, r1.id, "wt3 on identical tree must reuse wt1 original (never chain)");
    const eligibleHitRate = [r1, r2, r3].filter((r) => r.fact.kind === "command" && Boolean(r.fact.reused_from)).length / 3;
    assert.ok(eligibleHitRate > 0.5, `expected >50% eligible hit rate across repeated runs, got ${(eligibleHitRate * 100).toFixed(1)}%`);

    // 4. freshExecution: true (used by independent reviews & boundary verification) MUST MISS!
    const rFresh = await runTool({
      callId: "det-wt2-fresh",
      sessionId: "sess-fresh",
      taskId: "T-2",
      workspacePath: wt2.path,
      args: ["--test", "deterministic.test.mjs"],
      freshExecution: true,
    });
    assert.equal(rFresh.fact.kind === "command" ? rFresh.fact.reused_from : "bad", undefined, "freshExecution must never reuse");

    // 5. Mutating a file in wt2 invalidates treeId -> MUST MISS!
    writeFileSync(join(wt2.path, "extra.txt"), "changed\n");
    const rChangedTree = await runTool({
      callId: "det-wt2-dirty",
      sessionId: "sess-dirty",
      taskId: "T-2",
      workspacePath: wt2.path,
      args: ["--test", "deterministic.test.mjs"],
    });
    assert.equal(rChangedTree.fact.kind === "command" ? rChangedTree.fact.reused_from : "bad", undefined, "changed tree must miss cache");

    // 6. Path-dependent output safeguard: test printing process.cwd() MUST NOT reuse across worktrees!
    const rLeak1 = await runTool({
      callId: "leak-wt1",
      sessionId: "sess-leak-1",
      taskId: "T-1",
      workspacePath: wt1.path,
      args: ["--test", "path-leaky.test.mjs"],
    });
    assert.equal(rLeak1.fact.kind === "command" ? rLeak1.fact.reused_from : "bad", undefined);
    const rLeak3 = await runTool({
      callId: "leak-wt3",
      sessionId: "sess-leak-3",
      taskId: "T-3",
      workspacePath: wt3.path,
      args: ["--test", "path-leaky.test.mjs"],
    });
    assert.equal(
      rLeak3.fact.kind === "command" ? rLeak3.fact.reused_from : "bad",
      undefined,
      "command whose stdout contains its worktree path must NOT be reused in another worktree",
    );

    // 7. Timeout honesty: findReusableCommand refuses cross-worktree reuse if requestTimeoutMs is missing, NaN, or <= recorded durationMs
    const crossKey = r1.fact.executionSnapshot!.crossWorktreeKey!;
    assert.equal(
      await findReusableCommand(evidence, artifacts, "gap3-cross", "0".repeat(64), {
        crossWorktreeKey: crossKey,
      }),
      undefined,
      "missing requestTimeoutMs must refuse cross-worktree reuse fail-closed",
    );
    assert.equal(
      await findReusableCommand(evidence, artifacts, "gap3-cross", "0".repeat(64), {
        crossWorktreeKey: crossKey,
        requestTimeoutMs: Number.NaN,
      }),
      undefined,
      "NaN requestTimeoutMs must refuse cross-worktree reuse fail-closed",
    );
    assert.equal(
      await findReusableCommand(evidence, artifacts, "gap3-cross", "0".repeat(64), {
        crossWorktreeKey: crossKey,
        requestTimeoutMs: 0,
      }),
      undefined,
      "timeoutMs <= source durationMs must refuse cross-worktree reuse",
    );
    assert.equal(
      (await findReusableCommand(evidence, artifacts, "gap3-cross", "0".repeat(64), {
        crossWorktreeKey: crossKey,
        requestTimeoutMs: 60_000,
      }))?.id,
      r1.id,
    );

    // 7b. Gitignored worktree divergence (.env.local added while Git treeId stays identical) MUST MISS!
    writeFileSync(join(wt3.path, ".gitignore"), ".env.local\n");
    // Instead of modifying tracked .gitignore, place a gitignored .env.local in wt3 (create .gitignore in initial commit? No, check installedStateDigest directly!)
    const { captureInstalledWorkspaceStateDigest } = await import("../src/command-evidence-reuse.js");
    const digestClean = await captureInstalledWorkspaceStateDigest(wt1.path);
    writeFileSync(join(wt3.path, ".env.local"), "SECRET=1\n");
    const digestWithEnvLocal = await captureInstalledWorkspaceStateDigest(wt3.path);
    assert.ok(digestClean && digestWithEnvLocal);
    assert.notEqual(digestClean, digestWithEnvLocal, "gitignored .env.local divergence must change installed workspace state digest");
    rmSync(join(wt3.path, ".gitignore"), { force: true });
    rmSync(join(wt3.path, ".env.local"), { force: true });

    // 7c. Independent verifier (actor.role === "verifier") & final-verification.command MUST NEVER reuse cross-worktree!
    const verifierExec = await (async () => {
      const actor = { role: "verifier" as const, id: "delivery-check-runtime" };
      const identity = {
        runId: "gap3-cross",
        sessionId: "sess-verifier",
        actor,
        callId: "verifier-boundary-check",
        toolName: "final-verification.command",
        permissionProfile: "full" as const,
      };
      const grant = await binding.executionGrants.issue({
        ...identity,
        workspacePath: wt2.path,
        access: [{ path: wt2.path, mode: "write" }],
        externalApproved: true,
        destructiveApproved: false,
        networkApproved: false,
      });
      try {
        return await binding.commandExecution.execute({
          executable: process.execPath,
          arguments: ["--test", "deterministic.test.mjs"],
          workingDirectory: wt2.path,
          timeoutMs: 60_000,
          context: { ...identity, taskId: "T-2", executionGrant: grant },
        });
      } finally {
        await binding.executionGrants.revoke(grant, "completed");
      }
    })();
    assert.equal(verifierExec.reuseSource, undefined, "verifier / final-verification.command must NEVER silently reuse worker evidence");

    // 8. Verify durable subprocess kernel honesty: exactly 2 'reused' entries (det-wt2 and det-wt3) with zero backend launch!
    const reopened = openSqliteDurableProcessKernel(
      binding.snapshot().subprocessStatePath,
      readFileSync(join(binding.runRoot, "subprocess-runtime.key")),
      { readOnly: true },
    );
    try {
      const procs = reopened.store.listRowIds().map((id) => reopened.store.readByInvocation(id)!);
      const reused = procs.filter((p) => p.state === "reused");
      assert.equal(reused.length, 2, "exactly det-wt2 and det-wt3 should record durable reused state without launching");
      for (const p of reused) {
        assert.equal(p.reused_from, r1.id);
        assert.equal(p.backendBinding, undefined);
        assert.equal(p.cleanup.state, "not_required");
      }
    } finally {
      reopened.store.close();
    }
  } finally {
    await host.close();
    evidence.close();
  }
});
