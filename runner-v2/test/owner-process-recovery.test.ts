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
  createInMemoryStreamingSessionStore,
  openSqliteStreamingSessionStore,
  getStreamingSessionKernelWriter,
} from "../src/streaming-session-store.js";
import { createStreamingProcessSessionRuntime } from "../src/streaming-process-session-runtime.js";
import { createExecutionHost } from "../src/execution-host.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { emptyRunnerCapabilitiesConfig } from "../src/runner-capabilities-config.js";
import { persistManagedSessionRecord } from "../src/managed-process-record.js";
import type { RunnerCapabilityContract } from "../src/runner-capability-contract.js";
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
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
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
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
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
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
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

test("streaming runtime owner recovery settles unbound host_outcome_unknown launch with audit trail while keeping automatic cleanup fail-closed", async () => {
  let nowMs = Date.parse("2026-12-01T06:00:00.000Z");
  const clock = () => new Date(nowMs);
  const kernel = createInMemoryStreamingSessionStore();
  const runtime = createStreamingProcessSessionRuntime({
    kernel,
    clock,
    sessions: {
      authorizeSession: async () => { throw new Error("not used"); },
      authorizeOperation: async () => { throw new Error("not used"); },
      authorizeInteraction: async () => { throw new Error("not used"); },
    } as never,
    isolation: {
      acquire: async () => { throw new Error("not used"); },
      release: async () => undefined,
    },
    host: {
      launch: async () => { throw new Error("not used"); },
      quiesce: async () => "outcome_unknown",
      observeQuiescence: async () => "outcome_unknown",
      release: async () => "outcome_unknown",
    },
    channel: {
      version: 2,
      replayCapacityChunks: 8,
      replayCapacityBytes: 8192,
      acquire: async () => { throw new Error("not used"); },
      reattach: async () => { throw new Error("not used"); },
    },
    handshake: {
      verify: async () => { throw new Error("not used"); },
    },
    output: {
      maxQueueBytes: 8192,
      maxQueueChunks: 8,
      maxFrameBytes: 4096,
      maxAcceptedChunks: 8,
      protocolStreams: ["stdout", "stderr"],
      createEvidenceSpool: () => { throw new Error("not used"); },
      deliver: async () => undefined,
    },
  });

  const launchId = "managed-launch-unbound-1";
  const sessionId = "managed-stream-unbound-1";
  const runId = "run-unbound-1";
  const agentSessionId = "worker:run-unbound-1:T-1:1";
  const ownerId = "host:run-unbound-1";
  const preparedAt = "2026-12-01T05:56:19.000Z";
  const isolatedAt = "2026-12-01T05:56:19.050Z";
  const launchingAt = "2026-12-01T05:56:19.060Z";
  const cleanupAt = "2026-12-01T05:56:32.000Z";
  const blockedAt = "2026-12-01T05:56:32.010Z";
  const expiresAt = "2026-12-01T05:58:19.000Z";

  // Seed a cleanup_blocked unbound launch with host_outcome_unknown and already-settled isolation_lease.
  const writer = (kernel as unknown as {
    store: typeof kernel.store;
  });
  void writer;
  const lease = {
    leaseId: "lease-unbound-1",
    providerId: "runner-unconfined-explicit-full",
    invocationId: launchId,
    providerIdentity: "a".repeat(64),
    acquiredAt: isolatedAt,
    expiresAt,
    access: [{ canonicalPath: "C:\\workspace", mode: "write" as const }],
  };
  // Use the public streaming store writer via runtime.reconcileStartup after seeding through the store's kernel writer.
  const { getStreamingSessionKernelWriter } = await import("../src/streaming-session-store.js");
  const kernelWriter = getStreamingSessionKernelWriter(kernel);
  kernelWriter.prepareLaunch({
    recordKind: "runner.host-launch",
    schemaVersion: 2,
    revision: 0,
    launchId,
    sessionId,
    runId,
    agentSessionId,
    actor: { role: "worker", id: "worker_1" },
    toolName: "process.start",
    callId: "call_1",
    ownerId,
    fencingToken: 1,
    ownerExpiresAt: expiresAt,
    state: "prepared",
    cleanupOwner: "host_control",
    history: [{ state: "prepared", at: preparedAt }],
    effects: [{ effectId: `isolate:${launchId}`, kind: "isolate", status: "pending", ownerId, fencingToken: 1, createdAt: preparedAt }],
  });
  kernelWriter.transitionLaunch({ type: "bind_isolation", launchId, ownerId, fencingToken: 1, expectedRevision: 0, at: isolatedAt, lease });
  kernelWriter.transitionLaunch({ type: "begin_launch", launchId, ownerId, fencingToken: 1, expectedRevision: 1, at: launchingAt });
  kernelWriter.transitionLaunch({ type: "begin_cleanup", launchId, ownerId, fencingToken: 1, expectedRevision: 2, at: cleanupAt });
  const afterCleanup = kernel.store.readHostLaunch(launchId)!;
  const leaseResource = afterCleanup.effects.find((e) => e.kind === "cleanup")!.resources!.find((r) => r.resource === "isolation_lease")!;
  kernelWriter.transitionLaunch({
    type: "settle_cleanup_blocked",
    launchId,
    ownerId,
    fencingToken: 1,
    expectedRevision: 3,
    at: blockedAt,
    blocker: { code: "host_outcome_unknown", message: "Host outcome is unknown." },
    results: [
      { resource: "host", identity: `host:${launchId}`, ownerId, fencingToken: 1, status: "failed", failure: { code: "host_outcome_unknown", message: "Host outcome is unknown." } },
      { resource: "isolation_lease", identity: leaseResource.identity, ownerId, fencingToken: 1, status: "succeeded" },
    ],
  });

  // 1. Automatic cleanup remains strictly fail-closed!
  await assert.rejects(
    runtime.cleanupOwnedLaunch({ launchId, timeoutMs: 1_000 }),
    /Failed-launch cleanup has not certified exact resource release/,
  );
  assert.equal(kernel.store.readHostLaunch(launchId)?.state, "cleanup_blocked");

  // 2. Audited owner recovery settles the unbound host_outcome_unknown launch cleanly.
  nowMs = Date.parse("2026-12-01T06:05:00.000Z");
  const ack = await runtime.acknowledgeOwnerRecoveryLaunch({
    launchId,
    reason: "Owner confirmed no process running after failed spare claim.",
    timeoutMs: 1_000,
  });
  assert.equal(ack.released, true);
  const settled = kernel.store.readHostLaunch(launchId)!;
  assert.equal(settled.state, "released");
  const cleanup = settled.effects.find((e) => e.kind === "cleanup")!;
  assert.equal(cleanup.status, "acknowledged");
  assert.deepEqual(cleanup.ownerRecovery, {
    acknowledgedAt: "2026-12-01T06:05:00.000Z",
    reason: "Owner confirmed no process running after failed spare claim.",
  });

  // 3. Subsequent startup reconciliation is clean.
  const rec = await runtime.reconcileStartup({ maxRecords: 16, timeoutMs: 1_000 });
  assert.equal(rec.outcomes.length, 0);

  // 4. Negative store/runtime checks: reject non-host_outcome_unknown, unsettled isolation_lease, cleanup_pending, and stale fence/revision.
  const launch2 = "managed-launch-unbound-neg";
  kernelWriter.prepareLaunch({
    recordKind: "runner.host-launch",
    schemaVersion: 2,
    revision: 0,
    launchId: launch2,
    sessionId: "managed-stream-unbound-neg",
    runId,
    agentSessionId,
    actor: { role: "worker", id: "worker_1" },
    toolName: "process.start",
    callId: "call_2",
    ownerId,
    fencingToken: 1,
    ownerExpiresAt: expiresAt,
    state: "prepared",
    cleanupOwner: "host_control",
    history: [{ state: "prepared", at: preparedAt }],
    effects: [{ effectId: `isolate:${launch2}`, kind: "isolate", status: "pending", ownerId, fencingToken: 1, createdAt: preparedAt }],
  });
  kernelWriter.transitionLaunch({ type: "bind_isolation", launchId: launch2, ownerId, fencingToken: 1, expectedRevision: 0, at: isolatedAt, lease: { ...lease, invocationId: launch2 } });
  kernelWriter.transitionLaunch({ type: "begin_launch", launchId: launch2, ownerId, fencingToken: 1, expectedRevision: 1, at: launchingAt });
  kernelWriter.transitionLaunch({ type: "begin_cleanup", launchId: launch2, ownerId, fencingToken: 1, expectedRevision: 2, at: cleanupAt });
  // cleanup_pending must be rejected by both runtime and direct store command.
  await assert.rejects(runtime.acknowledgeOwnerRecoveryLaunch({ launchId: launch2, reason: "nope", timeoutMs: 1_000 }), /unbound blocked launches/);
  assert.throws(
    () => kernelWriter.transitionLaunch({ type: "acknowledge_owner_recovery_cleanup", launchId: launch2, ownerId, fencingToken: 1, expectedRevision: 3, reason: "nope", at: blockedAt }),
    /blocked host launch/,
  );
  const leaseRes2 = kernel.store.readHostLaunch(launch2)!.effects.find((e) => e.kind === "cleanup")!.resources!.find((r) => r.resource === "isolation_lease")!;
  // Unsettled isolation_lease must be rejected.
  kernelWriter.transitionLaunch({
    type: "settle_cleanup_blocked",
    launchId: launch2,
    ownerId,
    fencingToken: 1,
    expectedRevision: 3,
    at: blockedAt,
    blocker: { code: "host_outcome_unknown", message: "Host outcome is unknown." },
    results: [
      { resource: "host", identity: `host:${launch2}`, ownerId, fencingToken: 1, status: "failed", failure: { code: "host_outcome_unknown", message: "Host outcome is unknown." } },
      { resource: "isolation_lease", identity: leaseRes2.identity, ownerId, fencingToken: 1, status: "failed", failure: { code: "isolation_lease_release_failed", message: "Isolation lease release failed." } },
    ],
  });
  await assert.rejects(runtime.acknowledgeOwnerRecoveryLaunch({ launchId: launch2, reason: "nope", timeoutMs: 1_000 }), /non-host cleanup resources/);
  // Stale fence and revision must be rejected directly by the store.
  assert.throws(
    () => kernelWriter.transitionLaunch({ type: "acknowledge_owner_recovery_cleanup", launchId: launch2, ownerId, fencingToken: 99, expectedRevision: 4, reason: "nope", at: blockedAt }),
    /stale/,
  );
  assert.throws(
    () => kernelWriter.transitionLaunch({ type: "acknowledge_owner_recovery_cleanup", launchId: launch2, ownerId, fencingToken: 1, expectedRevision: 2, reason: "nope", at: blockedAt }),
    /non-host cleanup resources|revision/,
  );
});

test("SQLite streaming session store reloads an owner-recovered unbound host launch with audit trail intact", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-owner-recovery-sqlite-"));
  const dbPath = join(root, "streaming-sessions.sqlite");
  const key = Buffer.alloc(32, 7);
  try {
    const launchId = "managed-launch-sqlite-1";
    const ownerId = "host:run-sqlite-1";
    const preparedAt = "2026-12-01T05:56:19.000Z";
    const isolatedAt = "2026-12-01T05:56:19.050Z";
    const launchingAt = "2026-12-01T05:56:19.060Z";
    const cleanupAt = "2026-12-01T05:56:32.000Z";
    const blockedAt = "2026-12-01T05:56:32.010Z";
    const recoveredAt = "2026-12-01T06:05:00.000Z";
    const expiresAt = "2026-12-01T05:58:19.000Z";
    const lease = {
      leaseId: "lease-sqlite-1",
      providerId: "runner-unconfined-explicit-full",
      invocationId: launchId,
      providerIdentity: "b".repeat(64),
      acquiredAt: isolatedAt,
      expiresAt,
      access: [{ canonicalPath: "C:\\workspace", mode: "write" as const }],
    };

    const store1 = openSqliteStreamingSessionStore(dbPath, key);
    const writer1 = getStreamingSessionKernelWriter(store1);
    writer1.prepareLaunch({
      recordKind: "runner.host-launch",
      schemaVersion: 2,
      revision: 0,
      launchId,
      sessionId: "managed-stream-sqlite-1",
      runId: "run-sqlite-1",
      agentSessionId: "worker:run-sqlite-1:T-1:1",
      actor: { role: "worker", id: "worker_1" },
      toolName: "process.start",
      callId: "call_sqlite_1",
      ownerId,
      fencingToken: 1,
      ownerExpiresAt: expiresAt,
      state: "prepared",
      cleanupOwner: "host_control",
      history: [{ state: "prepared", at: preparedAt }],
      effects: [{ effectId: `isolate:${launchId}`, kind: "isolate", status: "pending", ownerId, fencingToken: 1, createdAt: preparedAt }],
    });
    writer1.transitionLaunch({ type: "bind_isolation", launchId, ownerId, fencingToken: 1, expectedRevision: 0, at: isolatedAt, lease });
    writer1.transitionLaunch({ type: "begin_launch", launchId, ownerId, fencingToken: 1, expectedRevision: 1, at: launchingAt });
    writer1.transitionLaunch({ type: "begin_cleanup", launchId, ownerId, fencingToken: 1, expectedRevision: 2, at: cleanupAt });
    const leaseResource = store1.store.readHostLaunch(launchId)!.effects.find((e) => e.kind === "cleanup")!.resources!.find((r) => r.resource === "isolation_lease")!;
    writer1.transitionLaunch({
      type: "settle_cleanup_blocked",
      launchId,
      ownerId,
      fencingToken: 1,
      expectedRevision: 3,
      at: blockedAt,
      blocker: { code: "host_outcome_unknown", message: "Host outcome is unknown." },
      results: [
        { resource: "host", identity: `host:${launchId}`, ownerId, fencingToken: 1, status: "failed", failure: { code: "host_outcome_unknown", message: "Host outcome is unknown." } },
        { resource: "isolation_lease", identity: leaseResource.identity, ownerId, fencingToken: 1, status: "succeeded" },
      ],
    });
    writer1.transitionLaunch({
      type: "acknowledge_owner_recovery_cleanup",
      launchId,
      ownerId,
      fencingToken: 1,
      expectedRevision: 4,
      reason: "Owner confirmed dead after restart.",
      at: recoveredAt,
    });
    store1.store.close();

    // Reopen from SQLite and verify full schema/lifecycle validation passes.
    const store2 = openSqliteStreamingSessionStore(dbPath, key);
    const reloaded = store2.store.readHostLaunch(launchId)!;
    assert.equal(reloaded.state, "released");
    assert.deepEqual(reloaded.effects.find((e) => e.kind === "cleanup")?.ownerRecovery, {
      acknowledgedAt: recoveredAt,
      reason: "Owner confirmed dead after restart.",
    });
    store2.store.close();
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
  }
});

test("WindowsJobProcessHost inspectUnboundSessionRecords enforces strict fail-closed checks on spares, memberEvidence, torn logs, and corrupt JSON", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-unbound-session-inspect-"));
  try {
    const owner = { runId: "run-u", sessionId: "worker:run-u:T-1:1" };
    // 1. Unclaimed dead spare (no claim, no child, supervisor dead) is skipped; live unclaimed spare is NOT skipped.
    const spareDir = join(root, "process_spare-unclaimed");
    mkdirSync(spareDir, { recursive: true });
    writeFileSync(join(spareDir, "stdout.log"), "", "utf8");
    writeFileSync(join(spareDir, "stderr.log"), "", "utf8");
    const spareStatusPath = join(spareDir, "supervisor.jsonl");
    writeFileSync(spareStatusPath, `${JSON.stringify({
      protocol: "aiboard-managed-process/v1",
      processId: "process_spare-unclaimed",
      supervisorPid: 41001,
      childPid: 0,
      port: 0,
      status: "starting",
      exitCode: null,
      signal: null,
      error: null,
      ownershipReleased: false,
      jobEmptyProof: false,
      terminationRequested: false,
      updatedAt: "2026-12-01T05:56:04.000Z",
      spare: true,
      claimed: false,
      spareReady: true,
    })}\n`, "utf8");
    writeFileSync(join(root, "process_spare-unclaimed.json"), JSON.stringify({
      processId: "process_spare-unclaimed",
      pid: 0,
      runId: owner.runId,
      sessionId: owner.sessionId,
      command: "",
      args: [],
      cwd: root,
      environmentKeys: [],
      startedAt: "2026-12-01T05:56:04.000Z",
      updatedAt: "2026-12-01T05:56:04.000Z",
      status: "running",
      exitCode: null,
      signal: null,
      stdoutPath: join(spareDir, "stdout.log"),
      stderrPath: join(spareDir, "stderr.log"),
      supervisor: { protocol: "aiboard-managed-process/v1", token: "a".repeat(64), statusPath: spareStatusPath, supervisorPid: 41001, port: 0 },
      interactive: true,
      nextInputSequence: 1,
      inputClosed: false,
      outputOffsets: { stdout: 0, stderr: 0 },
      outputSequences: { stdout: 0, stderr: 0 },
      spare: true,
      spareClaimed: false,
    }), "utf8");

    const alivePids = new Set<number>([41001]);
    const host = new AuthenticatedWindowsJobProcessHost({
      stateDirectory: root,
      controlDeadlineMs: 100,
      pidAliveProbe: (pid) => alivePids.has(pid),
    });
    // Rewrite spare file because constructor's recoverPreviousSpare reaps unclaimed spares on startup.
    mkdirSync(spareDir, { recursive: true });
    writeFileSync(spareStatusPath, `${JSON.stringify({
      protocol: "aiboard-managed-process/v1",
      processId: "process_spare-unclaimed",
      supervisorPid: 41001,
      childPid: 0,
      port: 0,
      status: "starting",
      exitCode: null,
      signal: null,
      error: null,
      ownershipReleased: false,
      jobEmptyProof: false,
      terminationRequested: false,
      updatedAt: "2026-12-01T05:56:04.000Z",
      spare: true,
      claimed: false,
      spareReady: true,
    })}\n`, "utf8");
    writeFileSync(join(root, "process_spare-unclaimed.json"), JSON.stringify({
      processId: "process_spare-unclaimed",
      pid: 0,
      runId: owner.runId,
      sessionId: owner.sessionId,
      command: "",
      args: [],
      cwd: root,
      environmentKeys: [],
      startedAt: "2026-12-01T05:56:04.000Z",
      updatedAt: "2026-12-01T05:56:04.000Z",
      status: "running",
      exitCode: null,
      signal: null,
      stdoutPath: join(spareDir, "stdout.log"),
      stderrPath: join(spareDir, "stderr.log"),
      supervisor: { protocol: "aiboard-managed-process/v1", token: "a".repeat(64), statusPath: spareStatusPath, supervisorPid: 41001, port: 0 },
      interactive: true,
      nextInputSequence: 1,
      inputClosed: false,
      outputOffsets: { stdout: 0, stderr: 0 },
      outputSequences: { stdout: 0, stderr: 0 },
      spare: true,
      spareClaimed: false,
    }), "utf8");

    const liveSpare = await host.inspectUnboundSessionRecords(owner);
    assert.equal(liveSpare.length, 1, "live unclaimed spare must not be skipped");
    assert.equal(liveSpare[0]?.supervisorAlive, true);

    alivePids.clear();
    const deadSpare = await host.inspectUnboundSessionRecords(owner);
    assert.equal(deadSpare.length, 0, "provably unclaimed dead spare with strict status is skipped");

    // 2. Torn trailing line in supervisor.jsonl must fail closed (childAlive: true).
    writeFileSync(spareStatusPath, `${readFileSync(spareStatusPath, "utf8")}{"torn": true\n`, "utf8");
    const tornSpare = await host.inspectUnboundSessionRecords(owner);
    assert.equal(tornSpare.length, 1);
    assert.equal(tornSpare[0]?.childAlive, true);
    rmSync(join(root, "process_spare-unclaimed.json"), { force: true });

    // 3. memberEvidence in durable supervisor.jsonl is propagated fail-closed.
    seedDeadSupervisorRecord(root, {
      processId: "process_member-ev",
      runId: owner.runId,
      sessionId: owner.sessionId,
      pid: 41002,
      supervisorPid: 41003,
      durableMemberEvidence: {
        count: 1,
        entries: [{ pid: 41009, evidence: "packaged", package: "Example.Pkg", detail: "packaged descendant" }],
      },
    });
    const withEv = await host.inspectUnboundSessionRecords(owner);
    assert.equal(withEv.length, 1);
    assert.equal(withEv[0]?.memberEvidence?.count, 1);
    rmSync(join(root, "process_member-ev.json"), { force: true });

    // 4. Corrupt .json file in stateDirectory fails closed instead of being skipped.
    writeFileSync(join(root, "process_corrupt.json"), "{not-valid-json", "utf8");
    await assert.rejects(
      host.inspectUnboundSessionRecords(owner),
      (error: unknown) => error instanceof WindowsJobHostError && error.code === "process_control_unavailable",
    );
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
  }
});

test("ExecutionHost inspectOwnerRecovery fails closed for unbound launches on non-Windows or when inspectUnboundSessionRecords is absent", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-unbound-host-gate-"));
  try {
    const project = join(root, "project");
    const state = join(root, "state");
    mkdirSync(project, { recursive: true });
    mkdirSync(state, { recursive: true });
    const artifacts = new ArtifactStore(join(state, "artifacts"));
    const runId = "run-unbound-gate";
    const processId = "proc-unbound-gate-1";
    const launchId = `managed-launch-${processId}`;
    const agentSessionId = `worker:${runId}:T-1:1`;

    const prepareBlockedState = async (hostPlatform: "posix" | "windows", withInspectMethod: boolean) => {
      const subState = join(state, `${hostPlatform}-${withInspectMethod ? "with" : "without"}`);
      mkdirSync(subState, { recursive: true });
      const fakeWindowsHost = {
        launchOwned: async () => { throw new Error("not used"); },
        signalOwned: async () => { throw new Error("not used"); },
        reconcileOwned: async () => { throw new Error("not used"); },
        releaseOwned: async () => { throw new Error("not used"); },
        readOwnedOutput: () => { throw new Error("not used"); },
        probeActiveJobCreateClose: async () => false,
        ...(withInspectMethod ? { inspectUnboundSessionRecords: async () => [] } : {}),
      };
      const host = createExecutionHost({
        projectRoot: project,
        stateDirectory: subState,
        artifacts,
        ambientEnvironment: {},
        platform: hostPlatform,
        windowsJobHost: fakeWindowsHost,
        processHostFacts: { portableDuplex: "unavailable", windowsBatchArgv: "unavailable", exactTreeBirth: "verified", jobContainment: "verified" },
      });
      const binding = await host.bindRun({
        runId,
        permissionProfile: "full",
        capabilityContract: { digest: "c".repeat(64) } as RunnerCapabilityContract,
        capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
      });
      const runRoot = binding.snapshot().runRoot;
      const streamingKey = readFileSync(join(runRoot, "streaming-sessions.key"));
      const streamingDb = openSqliteStreamingSessionStore(join(runRoot, "streaming-sessions.sqlite"), streamingKey);
      const writer = getStreamingSessionKernelWriter(streamingDb);
      const ownerId = `host:${runId}`;
      const t0 = "2026-12-01T05:56:19.000Z";
      const t1 = "2026-12-01T05:56:19.050Z";
      const t2 = "2026-12-01T05:56:19.060Z";
      const t3 = "2026-12-01T05:56:32.000Z";
      const t4 = "2026-12-01T05:56:32.010Z";
      const exp = "2026-12-01T05:58:19.000Z";
      writer.prepareLaunch({
        recordKind: "runner.host-launch",
        schemaVersion: 2,
        revision: 0,
        launchId,
        sessionId: `managed-stream-${processId}`,
        runId,
        agentSessionId,
        actor: { role: "worker", id: "worker_1" },
        toolName: "process.start",
        callId: "call_gate_1",
        ownerId,
        fencingToken: 1,
        ownerExpiresAt: exp,
        state: "prepared",
        cleanupOwner: "host_control",
        history: [{ state: "prepared", at: t0 }],
        effects: [{ effectId: `isolate:${launchId}`, kind: "isolate", status: "pending", ownerId, fencingToken: 1, createdAt: t0 }],
      });
      writer.transitionLaunch({
        type: "bind_isolation",
        launchId,
        ownerId,
        fencingToken: 1,
        expectedRevision: 0,
        at: t1,
        lease: {
          leaseId: "lease-gate-1",
          providerId: "runner-unconfined-explicit-full",
          invocationId: launchId,
          providerIdentity: "d".repeat(64),
          acquiredAt: t1,
          expiresAt: exp,
          access: [{ canonicalPath: project, mode: "write" }],
        },
      });
      writer.transitionLaunch({ type: "begin_launch", launchId, ownerId, fencingToken: 1, expectedRevision: 1, at: t2 });
      writer.transitionLaunch({ type: "begin_cleanup", launchId, ownerId, fencingToken: 1, expectedRevision: 2, at: t3 });
      const leaseRes = streamingDb.store.readHostLaunch(launchId)!.effects.find((e) => e.kind === "cleanup")!.resources!.find((r) => r.resource === "isolation_lease")!;
      writer.transitionLaunch({
        type: "settle_cleanup_blocked",
        launchId,
        ownerId,
        fencingToken: 1,
        expectedRevision: 3,
        at: t4,
        blocker: { code: "host_outcome_unknown", message: "Host outcome is unknown." },
        results: [
          { resource: "host", identity: `host:${launchId}`, ownerId, fencingToken: 1, status: "failed", failure: { code: "host_outcome_unknown", message: "Host outcome is unknown." } },
          { resource: "isolation_lease", identity: leaseRes.identity, ownerId, fencingToken: 1, status: "succeeded" },
        ],
      });
      streamingDb.store.close();
      persistManagedSessionRecord(join(subState, "managed-processes"), {
        processId,
        runId,
        sessionId: agentSessionId,
        actor: { role: "worker", id: "worker_1" },
        recordKind: "runner.managed-process",
        schemaVersion: 2,
        command: "cmd.exe",
        args: ["/c", "echo hi"],
        cwd: project,
        environmentKeys: [],
        configurationDigest: "e".repeat(64),
        streamingSessionId: `managed-stream-${processId}`,
        launchId,
        pid: 0,
        status: "exited_unknown",
        exitCode: null,
        signal: null,
        startedAt: t0,
        updatedAt: t0,
        stdout: "",
        stderr: "",
      });
      // Re-create host to load persisted managed-processes record.
      await binding.close().catch(() => undefined);
      await host.close().catch(() => undefined);
      const host2 = createExecutionHost({
        projectRoot: project,
        stateDirectory: subState,
        artifacts,
        ambientEnvironment: {},
        platform: hostPlatform,
        windowsJobHost: fakeWindowsHost,
        processHostFacts: { portableDuplex: "unavailable", windowsBatchArgv: "unavailable", exactTreeBirth: "verified", jobContainment: "verified" },
      });
      const binding2 = await host2.bindRun({
        runId,
        permissionProfile: "full",
        capabilityContract: { digest: "c".repeat(64) } as RunnerCapabilityContract,
        capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
      });
      try {
        return await binding2.inspectOwnerRecovery!();
      } finally {
        binding2.setQuarantined?.(true);
        await binding2.close().catch(() => undefined);
        await host2.close().catch(() => undefined);
      }
    };

    const linuxBlockers = await prepareBlockedState("posix", true);
    assert.equal(linuxBlockers.length, 1);
    assert.equal(linuxBlockers[0]?.supportedForOwnerRecovery, false, "non-Windows unbound launch must fail closed");
    assert.equal(linuxBlockers[0]?.recoverableByOwner, false);

    const missingMethodBlockers = await prepareBlockedState("windows", false);
    assert.equal(missingMethodBlockers.length, 1);
    assert.equal(missingMethodBlockers[0]?.supportedForOwnerRecovery, false, "missing inspectUnboundSessionRecords must fail closed");
    assert.equal(missingMethodBlockers[0]?.recoverableByOwner, false);
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* quarantined handle held until exit */ }
  }
});
