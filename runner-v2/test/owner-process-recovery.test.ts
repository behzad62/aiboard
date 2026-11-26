import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AuthenticatedWindowsJobProcessHost,
  WindowsJobHostError,
} from "../src/windows-job-process-host.js";
import {
  NativeBuildManager,
  OwnerProcessRecoveryRequiredError,
  type NativeBuildRuntimeHandle,
} from "../src/native-build-manager.js";
import { computeOwnerProcessRecoveryFingerprint } from "../src/owner-process-recovery-contracts.js";
import { parseLauncherArguments } from "../src/launcher.js";
import type { BuildSpecStore, NativeBuildSpec } from "../src/build-spec.js";

function seedDeadSupervisorRecord(root: string, options: {
  processId?: string;
  runId?: string;
  sessionId?: string;
  pid?: number;
  durableChildPid?: number;
  supervisorPid?: number;
  startedAt?: string;
  stdoutText?: string;
  stderrText?: string;
  memberEvidence?: { count: number; entries: Array<{ pid: number; evidence: "packaged" | "unidentified"; package: string | null; detail: string }> };
  durableMemberEvidence?: { count: number; entries: Array<{ pid: number; evidence: "packaged" | "unidentified"; package: string | null; detail: string }> };
} = {}) {
  const processId = options.processId ?? "process_dead-supervisor-1";
  const runId = options.runId ?? "run-1";
  const sessionId = options.sessionId ?? "worker:run-1:task-1:1";
  const pid = options.pid ?? 79608;
  const durableChildPid = options.durableChildPid ?? pid;
  const supervisorPid = options.supervisorPid ?? 49992;
  const startedAt = options.startedAt ?? "2026-11-26T05:58:11.727Z";
  const dir = join(root, processId);
  mkdirSync(dir, { recursive: true });
  const stdoutPath = join(dir, "stdout.log");
  const stderrPath = join(dir, "stderr.log");
  const statusPath = join(dir, "supervisor.jsonl");
  const stdoutText = options.stdoutText ?? "hello from dead shell\n";
  const stderrText = options.stderrText ?? "stderr bytes\n";
  writeFileSync(stdoutPath, stdoutText, "utf8");
  writeFileSync(stderrPath, stderrText, "utf8");
  const statusLine = JSON.stringify({
    protocol: "aiboard-managed-process/v1",
    processId,
    supervisorPid,
    childPid: durableChildPid,
    port: 62023,
    status: "running",
    exitCode: null,
    signal: null,
    error: null,
    ownershipReleased: false,
    jobEmptyProof: false,
    terminationRequested: false,
    updatedAt: startedAt,
    retainedOutputChunks: 0,
    retainedOutputBytes: 0,
    ...(options.durableMemberEvidence ? { memberEvidence: options.durableMemberEvidence } : {}),
  });
  writeFileSync(statusPath, `${statusLine}\n`, "utf8");
  const record = {
    processId,
    pid,
    runId,
    sessionId,
    command: "C:\\Program Files\\Git\\bin\\bash.exe",
    args: ["--noprofile", "--norc"],
    cwd: root,
    environmentKeys: ["PATH"],
    startedAt,
    updatedAt: startedAt,
    status: "running",
    exitCode: null,
    signal: null,
    stdoutPath,
    stderrPath,
    supervisor: {
      protocol: "aiboard-managed-process/v1",
      token: "a".repeat(64),
      statusPath,
      supervisorPid,
      port: 62023,
    },
    interactive: true,
    nextInputSequence: 1,
    inputClosed: false,
    outputOffsets: { stdout: 0, stderr: 0 },
    outputSequences: { stdout: 0, stderr: 0 },
    currentFence: { ownerId: "recovery-session:s1", fencingToken: 3 },
    outputFrames: {},
    ...(options.memberEvidence ? { memberEvidence: options.memberEvidence } : {}),
  };
  writeFileSync(join(root, `${processId}.json`), JSON.stringify(record, null, 2), "utf8");
  return { processId, runId, sessionId, pid, supervisorPid, startedAt, statusPath, initialStatusLine: `${statusLine}\n`, fence: record.currentFence };
}

test("WindowsJobProcessHost owner dead-supervisor recovery fails closed when supervisor or child PID is alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-owner-recovery-live-"));
  try {
    const seeded = seedDeadSupervisorRecord(root);
    const alivePids = new Set<number>([seeded.supervisorPid]);
    const host = new AuthenticatedWindowsJobProcessHost({
      stateDirectory: root,
      controlDeadlineMs: 100,
      pidAliveProbe: (pid) => alivePids.has(pid),
    });

    const inspected1 = await host.inspectDeadSupervisorRecord(seeded.processId, { runId: seeded.runId, sessionId: seeded.sessionId });
    assert.ok(inspected1);
    assert.equal(inspected1.supervisorAlive, true);
    assert.equal(inspected1.childAlive, false);

    await assert.rejects(
      host.acknowledgeDeadSupervisor(seeded.processId, { runId: seeded.runId, sessionId: seeded.sessionId }, seeded.startedAt, { reason: "owner confirmed" }),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_still_alive",
    );

    // Supervisor dead, but child PID still alive -> still refuses fail-closed.
    alivePids.clear();
    alivePids.add(seeded.pid);
    const inspected2 = await host.inspectDeadSupervisorRecord(seeded.processId, { runId: seeded.runId, sessionId: seeded.sessionId });
    assert.ok(inspected2);
    assert.equal(inspected2.supervisorAlive, false);
    assert.equal(inspected2.childAlive, true);

    await assert.rejects(
      host.acknowledgeDeadSupervisor(seeded.processId, { runId: seeded.runId, sessionId: seeded.sessionId }, seeded.startedAt, { reason: "owner confirmed" }),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_still_alive",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WindowsJobProcessHost owner dead-supervisor recovery settles dead record without faking supervisor.jsonl and allows normal fenced release", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-owner-recovery-dead-"));
  try {
    const seeded = seedDeadSupervisorRecord(root);
    const host = new AuthenticatedWindowsJobProcessHost({
      stateDirectory: root,
      controlDeadlineMs: 100,
      pidAliveProbe: () => false,
    });
    const owner = { runId: seeded.runId, sessionId: seeded.sessionId };

    // Before owner acknowledgement, normal reconcile MUST fail closed.
    await assert.rejects(host.reconcileOwned(seeded.processId, owner, seeded.fence));

    // Wrong startedAt identity is rejected fail-closed.
    await assert.rejects(
      host.acknowledgeDeadSupervisor(seeded.processId, owner, "2020-01-01T00:00:00.000Z", { reason: "owner confirmed" }),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_identity_mismatch",
    );

    const acked = await host.acknowledgeDeadSupervisor(seeded.processId, owner, seeded.startedAt, {
      reason: "Owner confirmed after unexpected PC restart.",
      acknowledgedAt: "2026-11-26T06:30:00.000Z",
    });
    assert.equal(acked.status, "stopped");
    // supervisor.jsonl stays untouched/honest.
    assert.equal(readFileSync(seeded.statusPath, "utf8"), seeded.initialStatusLine);

    // Normal fenced reconcile + release now succeed through the exact release pipeline.
    const reconciled = await host.reconcileOwned(seeded.processId, owner, seeded.fence);
    assert.equal(reconciled.status, "stopped");
    assert.equal(reconciled.ownershipReleased, true);

    const released = await host.releaseOwned(seeded.processId, owner, seeded.startedAt, seeded.fence);
    assert.equal(released.status, "stopped");
    assert.equal(released.ownershipReleased, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WindowsJobProcessHost owner dead-supervisor recovery refuses when packaged-descendant memberEvidence is present in HostRecord or supervisor.jsonl, and checks durable childPid when HostRecord.pid is 0", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-owner-recovery-msix-"));
  try {
    const msix = {
      count: 1,
      entries: [{ pid: 99999, evidence: "packaged" as const, package: "ExampleApp", detail: "packaged member" }],
    };
    // Case A: memberEvidence only in supervisor.jsonl (never polled into HostRecord).
    const seededJsonl = seedDeadSupervisorRecord(root, { processId: "process_dead-msix-jsonl", durableMemberEvidence: msix });
    const host = new AuthenticatedWindowsJobProcessHost({
      stateDirectory: root,
      controlDeadlineMs: 100,
      pidAliveProbe: () => false,
    });
    const inspected = await host.inspectDeadSupervisorRecord(seededJsonl.processId, { runId: seededJsonl.runId, sessionId: seededJsonl.sessionId });
    assert.ok(inspected?.memberEvidence, "inspectDeadSupervisorRecord surfaces supervisor.jsonl memberEvidence");
    await assert.rejects(
      host.acknowledgeDeadSupervisor(seededJsonl.processId, { runId: seededJsonl.runId, sessionId: seededJsonl.sessionId }, seededJsonl.startedAt, { reason: "owner confirmed" }),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_stop_unproven_packaged_descendant",
    );

    // Case B: HostRecord.pid is 0 (mid-launch crash), durable supervisor.jsonl has live childPid.
    const seededMidLaunch = seedDeadSupervisorRecord(root, { processId: "process_dead-midlaunch", pid: 0, durableChildPid: 88123 });
    const hostLiveDurable = new AuthenticatedWindowsJobProcessHost({
      stateDirectory: root,
      controlDeadlineMs: 100,
      pidAliveProbe: (pid) => pid === 88123,
    });
    const inspectedMid = await hostLiveDurable.inspectDeadSupervisorRecord(seededMidLaunch.processId, { runId: seededMidLaunch.runId, sessionId: seededMidLaunch.sessionId });
    assert.equal(inspectedMid?.childAlive, true);
    await assert.rejects(
      hostLiveDurable.acknowledgeDeadSupervisor(seededMidLaunch.processId, { runId: seededMidLaunch.runId, sessionId: seededMidLaunch.sessionId }, seededMidLaunch.startedAt, { reason: "owner confirmed" }),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_still_alive",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("NativeBuildManager quarantines dead-supervisor quiescence failures, blocks mutations until owner acknowledges, and fails startup on non-process quiescence errors", async () => {
  const spec = { runId: "run-quarantine-1", projectId: "proj-1" } as NativeBuildSpec;
  const specs: BuildSpecStore = {
    save: () => spec,
    get: () => spec,
    list: () => [spec],
    close: () => undefined,
  };
  let deadProcessResolved = false;
  let quarantinedFlag = false;
  const quarantinedEvents: Array<{ runId: string; reason: string }> = [];
  const fingerprint = computeOwnerProcessRecoveryFingerprint({
    runId: spec.runId,
    processId: "proc-1",
    backendProcessId: "process_1",
    streamingSessionId: "managed-stream-proc-1",
    startedAt: "2026-11-26T05:58:11.727Z",
    pid: 79608,
    supervisorPid: 49992,
    command: "bash.exe",
    args: ["-c", "echo hi"],
  });

  const makeHandle = (withProcessBlocker: boolean): NativeBuildRuntimeHandle => ({
    runtime: {
      id: spec.runId,
      projection: () => ({ runId: spec.runId, status: "running", tasks: {}, userGuidance: {} }),
      step: async () => ({ status: "running", action: "noop" }),
      runUntilBlocked: async () => ({ status: "running", action: "noop" }),
      events: () => [],
    } as never,
    usage: () => ({} as never),
    observability: async () => ({} as never),
    transcript: async () => ({ events: [], lastSequence: 0 } as never),
    files: async () => ({ files: [] } as never),
    compact: () => undefined,
    projectHandoff: async () => ({} as never),
    finalVerificationCleanup: {
      quiesceRun: async () => {
        if (!deadProcessResolved) throw new Error("Managed process cleanup remains unverified.");
      },
    } as never,
    ownerRecovery: {
      inspect: async () => (withProcessBlocker && !deadProcessResolved
        ? [{
            processId: "proc-1",
            backendProcessId: "process_1",
            streamingSessionId: "managed-stream-proc-1",
            runId: spec.runId,
            agentSessionId: "worker:run-quarantine-1:t1:1",
            command: "bash.exe",
            args: ["-c", "echo hi"],
            cwd: tmpdir(),
            startedAt: "2026-11-26T05:58:11.727Z",
            pid: 79608,
            supervisorPid: 49992,
            supervisorAlive: false,
            childAlive: false,
            supportedForOwnerRecovery: true,
            recoverableByOwner: true,
            fingerprint,
          }]
        : []),
      acknowledge: async ({ items }) => {
        assert.equal(items[0]?.fingerprint, fingerprint);
        deadProcessResolved = true;
        return { acknowledgedProcessIds: ["proc-1"], remaining: [] };
      },
      setQuarantined: (next) => { quarantinedFlag = next; },
    },
    cleanup: () => undefined,
    close: () => undefined,
  });

  // Case 1: quiescence fails with an inspectable dead-supervisor blocker -> quarantined cleanly.
  const manager = new NativeBuildManager({
    specs,
    createRuntime: async () => makeHandle(true),
    shouldAutoRun: () => true,
    onOwnerRecoveryQuarantined: (runId, reason) => quarantinedEvents.push({ runId, reason }),
  });
  const report = await manager.recover();
  assert.equal(report.failures.length, 0);
  assert.equal(manager.hasUnverifiedRecovery(), true);
  assert.equal(manager.isQuarantinedForOwnerRecovery(spec.runId), true);
  assert.equal(quarantinedFlag, true);
  assert.equal(quarantinedEvents.length, 1);

  // Mutations are refused fail-closed while quarantined.
  await assert.rejects(manager.step(spec.runId), OwnerProcessRecoveryRequiredError);
  assert.throws(() => manager.activate(spec.runId), OwnerProcessRecoveryRequiredError);

  // Owner acknowledges -> re-runs quiesceRun(), clears quarantine, unlocks run.
  const ackResult = await manager.acknowledgeOwnerRecovery(spec.runId, {
    items: [{ processId: "proc-1", fingerprint }],
    reason: "owner confirmed",
  });
  assert.equal(ackResult.recovered, true);
  assert.equal(manager.hasUnverifiedRecovery(), false);
  assert.equal(manager.isQuarantinedForOwnerRecovery(spec.runId), false);
  assert.equal(quarantinedFlag, false);
  await manager.step(spec.runId);
  await manager.close();

  // Case 2: quiescence fails with ZERO inspectable process blockers -> still fails startup fail-closed!
  deadProcessResolved = false;
  const nonProcessManager = new NativeBuildManager({
    specs,
    createRuntime: async () => makeHandle(false),
  });
  const nonProcessReport = await nonProcessManager.recover();
  assert.equal(nonProcessReport.failures.length, 1);
  assert.equal(nonProcessReport.failures[0]?.stage, "quiescence");
  await nonProcessManager.close();
});

test("parseLauncherArguments parses aiboard recover flags and rejects them on other commands", () => {
  const parsed = parseLauncherArguments(["recover", "native-run-1", "--yes", "--no-resume"]);
  assert.equal(parsed.command, "recover");
  assert.equal(parsed.recoverRunId, "native-run-1");
  assert.equal(parsed.recoverYes, true);
  assert.equal(parsed.recoverNoResume, true);

  assert.throws(() => parseLauncherArguments(["status", "--yes"]), /--yes applies only to aiboard recover/);
  assert.throws(() => parseLauncherArguments(["stop", "--no-resume"]), /--no-resume applies only to aiboard recover/);
});
