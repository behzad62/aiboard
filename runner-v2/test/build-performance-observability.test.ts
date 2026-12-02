import assert from "node:assert/strict";
import test from "node:test";

import { projectBuildPerformanceObservability } from "../src/build-observability.js";
import { publishLiveEvidenceOutput } from "../src/live-evidence-output.js";
import type { BudgetProjection } from "../src/budget-ledger.js";
import type { EvidenceRecord } from "../src/evidence-store.js";
import type { SchedulerEvent, SchedulerProjection } from "../src/scheduler-store.js";

test("P2-1: projectBuildPerformanceObservability computes wall-clock, pauses, reuse rate, timeouts, model/tool stats, and runs under 200ms at large-run scale", () => {
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const events: SchedulerEvent[] = [];
  for (let i = 0; i < 2500; i += 1) {
    const type = i === 100 ? "build.paused" : i === 200 ? "build.resumed" : "task.status_changed";
    events.push({
      sequence: i + 1,
      eventId: `evt-${i + 1}`,
      runId: "run-perf",
      type,
      occurredAt: new Date(baseMs + i * 10_000).toISOString(),
      actor: { role: "runner", id: "scheduler" },
      idempotencyKey: `ev-${i}`,
      payload: {},
    } as unknown as SchedulerEvent);
  }

  const evidence: EvidenceRecord[] = [];
  for (let i = 0; i < 750; i += 1) {
    const start = new Date(baseMs + i * 30_000).toISOString();
    const durMs = i === 10 ? 900_000 : 1_500;
    const finish = new Date(baseMs + i * 30_000 + durMs).toISOString();
    evidence.push({
      id: `ev_${i}`,
      runId: "run-perf",
      taskId: `T-${i % 10}`,
      attempt: 1,
      status: "observed",
      actor: { role: "worker", id: "w1" },
      createdAt: finish,
      idempotencyKey: `ik-${i}`,
      fact: {
        kind: "command",
        label: `cmd-${i}`,
        command: "npx",
        args: ["tsx", "--test"],
        cwd: ".",
        startedAt: start,
        finishedAt: finish,
        exitCode: i === 10 ? null : 0,
        signal: null,
        timedOut: i === 10,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: "a".repeat(64),
        stderrArtifactHash: "b".repeat(64),
        ...(i % 5 === 0 && i > 0 ? { reused_from: "ev_0" } : {}),
      },
    } as EvidenceRecord);
  }

  const usage = {
    modelCalls: 420,
    toolCalls: 1200,
    inputTokens: 1_000_000,
    cachedInputTokens: 4_000_000,
    outputTokens: 250_000,
    estimatedCostMicros: 42_500_000,
    activeMs: 1_800_000,
    artifactBytes: 1024,
  };
  const budget: BudgetProjection = {
    scopeId: "run-perf",
    reservations: {},
    activeSegments: {},
    effective: usage,
    lifetime: usage,
    window: { index: 0 },
    lastSequence: 10,
  };

  const tools = Array.from({ length: 500 }, (_, i) => ({
    sequence: i + 1,
    sessionId: "worker:T-1:1",
    callId: `c-${i}`,
    toolName: i % 3 === 0 ? "fs.read" : i % 3 === 1 ? "run_evidence_command" : "fs.edit",
    status: "completed" as const,
    actor: { role: "worker" as const, id: "w1" },
    occurredAt: new Date(baseMs + i * 1000).toISOString(),
    isError: i % 25 === 0,
  }));

  publishLiveEvidenceOutput({
    runId: "run-perf",
    sessionId: "worker:T-1:1",
    callId: "live-call-1",
    taskId: "T-1",
    actor: { role: "worker", id: "w1" },
    label: "live test",
    phase: "start",
    occurredAt: new Date(baseMs + 999_000).toISOString(),
  });

  const t0 = Date.now();
  const perf = projectBuildPerformanceObservability({
    runId: "run-perf",
    events,
    evidence,
    budget,
    tools,
    projection: { runId: "run-perf", tasks: {} } as unknown as SchedulerProjection,
    maxConcurrency: 2,
    workerRuntimeCount: 2,
    includeLiveEvidence: true,
  });
  const elapsedMs = Date.now() - t0;

  // Clean up transient live state after snapshot
  publishLiveEvidenceOutput({
    runId: "run-perf",
    sessionId: "worker:T-1:1",
    callId: "live-call-1",
    taskId: "T-1",
    actor: { role: "worker", id: "w1" },
    label: "live test",
    phase: "finish",
    occurredAt: new Date(baseMs + 1_000_000).toISOString(),
  });

  assert.ok(elapsedMs < 200, `performance inspector rollup must stay <200ms (took ${elapsedMs}ms)`);
  assert.equal(perf.wallClock.pausedMs, 1_000_000);
  assert.equal(perf.wallClock.totalWallMs, 24_990_000);
  assert.equal(perf.wallClock.activeMs, 23_990_000);
  assert.equal(perf.evidence.totalCommands, 750);
  assert.equal(perf.evidence.reusedCommands, 149);
  assert.equal(perf.evidence.timedOutCommands, 1);
  assert.equal(perf.evidence.timedOutDurationMs, 900_000);
  assert.equal(perf.evidence.slowestCommands[0]?.id, "ev_10");
  assert.equal(perf.model.estimatedCostUsd, 42.5);
  assert.equal(perf.model.cacheHitRate, 0.8);
  assert.equal(perf.tools.totalCalls, 500);
  assert.equal(perf.tools.errorCalls, 20);
  assert.equal(perf.liveEvidence.length, 1);
  assert.equal(perf.perTask.length, 10);
});

test("Gap 4: per-task decomposition, tool interval union, rejection reasons, stalls, provider recovery hints, and live-evidence SSE endpoint", async () => {
  const baseMs = Date.parse("2026-12-02T10:00:00.000Z");
  const events = [
    {
      sequence: 1,
      eventId: "e1",
      runId: "run-gap4",
      type: "run.initialized",
      occurredAt: new Date(baseMs).toISOString(),
      actor: { role: "runner", id: "runner" },
      idempotencyKey: "k1",
      payload: {},
    },
    {
      sequence: 2,
      eventId: "e2",
      runId: "run-gap4",
      type: "task.transitioned",
      occurredAt: new Date(baseMs + 10_000).toISOString(),
      actor: { role: "runner", id: "scheduler" },
      idempotencyKey: "k2",
      payload: { taskId: "T-A", sessionId: "sess-a" },
    },
    {
      sequence: 3,
      eventId: "e3",
      runId: "run-gap4",
      type: "run.paused",
      occurredAt: new Date(baseMs + 20_000).toISOString(),
      actor: { role: "user", id: "owner" },
      idempotencyKey: "k3",
      payload: { reason: "owner_pause" },
    },
    {
      sequence: 4,
      eventId: "e4",
      runId: "run-gap4",
      type: "run.resumed",
      occurredAt: new Date(baseMs + 50_000).toISOString(),
      actor: { role: "user", id: "owner" },
      idempotencyKey: "k4",
      payload: {},
    },
    {
      sequence: 5,
      eventId: "e5",
      runId: "run-gap4",
      type: "provider.health_changed",
      occurredAt: new Date(baseMs + 60_000).toISOString(),
      actor: { role: "runner", id: "provider" },
      idempotencyKey: "k5",
      payload: { providerId: "openai", status: "cooldown" },
    },
    {
      sequence: 6,
      eventId: "e6",
      runId: "run-gap4",
      type: "task.transitioned",
      occurredAt: new Date(baseMs + 100_000).toISOString(),
      actor: { role: "runner", id: "scheduler" },
      idempotencyKey: "k6",
      payload: { taskId: "T-A" },
    },
  ] as unknown as SchedulerEvent[];

  const budget: BudgetProjection = {
    scopeId: "run-gap4",
    reservations: {
      r1: {
        reservationId: "r1",
        kind: "model",
        attribution: {
          runtimeId: "rt-1",
          providerId: "anthropic",
          modelId: "claude-sonnet",
          role: "worker",
          sessionId: "sess-a",
          taskId: "T-A",
        },
        estimate: { inputTokens: 1000, outputTokens: 200, estimatedCostMicros: 50_000 },
        actual: { inputTokens: 1200, cachedInputTokens: 4800, outputTokens: 300, estimatedCostMicros: 120_000 },
        status: "settled",
        windowIndex: 0,
      },
    },
    activeSegments: {},
    effective: {
      modelCalls: 1,
      toolCalls: 2,
      inputTokens: 1200,
      cachedInputTokens: 4800,
      outputTokens: 300,
      estimatedCostMicros: 120_000,
      activeMs: 5_000,
      artifactBytes: 0,
    },
    lifetime: {
      modelCalls: 1,
      toolCalls: 2,
      inputTokens: 1200,
      cachedInputTokens: 4800,
      outputTokens: 300,
      estimatedCostMicros: 120_000,
      activeMs: 5_000,
      artifactBytes: 0,
    },
    window: { index: 0 },
    lastSequence: 2,
  };

  // Two overlapping tools on sess-a: [t+10s, t+16s] (6s) and [t+12s, t+18s] (6s) => union MUST be 8_000ms (NOT 12_000ms!)
  const tools = [
    {
      sequence: 1,
      sessionId: "sess-a",
      callId: "c1",
      toolName: "fs.read",
      status: "completed" as const,
      occurredAt: new Date(baseMs + 16_000).toISOString(),
      durationMs: 6_000,
      isError: false,
    },
    {
      sequence: 2,
      sessionId: "sess-a",
      callId: "c2",
      toolName: "fs.search",
      status: "completed" as const,
      occurredAt: new Date(baseMs + 18_000).toISOString(),
      durationMs: 6_000,
      isError: true,
    },
  ];

  const evidence: EvidenceRecord[] = [
    {
      id: "ev-boundary",
      runId: "run-gap4",
      taskId: "T-A",
      attempt: 1,
      status: "observed",
      actor: { role: "verifier", id: "delivery-check-runtime" },
      createdAt: new Date(baseMs + 75_000).toISOString(),
      idempotencyKey: "ev-b",
      fact: {
        kind: "command",
        label: "boundary check",
        command: "npm",
        args: ["run", "typecheck:runner-v2"],
        cwd: ".",
        startedAt: new Date(baseMs + 70_000).toISOString(),
        finishedAt: new Date(baseMs + 75_000).toISOString(),
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        stdoutArtifactHash: "a".repeat(64),
        stderrArtifactHash: "b".repeat(64),
      },
    } as EvidenceRecord,
  ];

  const projection = {
    runId: "run-gap4",
    tasks: {
      "T-A": {
        id: "T-A",
        objective: "Implement A",
        dependencies: [],
        status: "running",
        requiredCapabilities: [],
        attempt: 2,
      },
      "T-B": {
        id: "T-B",
        objective: "Implement B",
        dependencies: ["T-A"],
        status: "planned",
        requiredCapabilities: [],
        attempt: 0,
      },
    },
    reviews: {},
    reviewHistory: {
      "T-A": [
        {
          taskId: "T-A",
          attempt: 1,
          status: "rejected",
          summary: "Missing fail-closed stale evidence check",
          evidenceArtifactHashes: [],
        },
        {
          taskId: "T-A",
          attempt: 2,
          status: "approved",
          summary: "Fixed cleanly",
          evidenceArtifactHashes: [],
        },
      ],
    },
    runtime: {
      providerHealth: {
        anthropic: {
          providerId: "anthropic",
          status: "healthy",
          consecutiveFailures: 0,
          updatedAt: baseMs,
        },
        openai: {
          providerId: "openai",
          status: "cooldown",
          consecutiveFailures: 3,
          updatedAt: baseMs + 60_000,
          failureKind: "quota_exhausted",
          failureMessage: "Insufficient credit allowance",
          cooldownUntil: baseMs + 360_000,
        },
      },
    },
  } as unknown as SchedulerProjection;

  const agents = [
    {
      sessionId: "sess-a",
      actor: { role: "worker" as const, id: "worker:T-A:attempt-1" },
      status: "suspended" as const,
      turns: 25,
      suspensionReason: "read_only_stall: 15 read-only turns without edits",
      lastSequence: 25,
    },
  ];

  const perf = projectBuildPerformanceObservability({
    runId: "run-gap4",
    events,
    evidence,
    budget,
    tools,
    agents,
    projection,
    maxConcurrency: 2,
    workerRuntimeCount: 2,
    includeLiveEvidence: false,
  });

  const taskA = perf.perTask.find((t) => t.taskId === "T-A")!;
  assert.ok(taskA);
  assert.equal(taskA.modelCalls, 1);
  assert.equal(taskA.estimatedCostUsd, 0.12);
  assert.equal(taskA.toolCalls, 2);
  assert.equal(taskA.toolErrors, 1);
  assert.equal(taskA.toolUnionDurationMs, 8_000, "overlapping tool intervals must be unioned, not summed");
  assert.equal(taskA.reviewCount, 2);
  assert.equal(taskA.rejectionCount, 1);
  assert.deepEqual(taskA.rejectionReasons, ["Missing fail-closed stale evidence check"]);
  assert.equal(taskA.boundaryRuns, 1);
  assert.equal(taskA.boundaryDurationMs, 5_000);
  assert.equal(taskA.stallCount, 1);
  assert.equal(taskA.pauseMs, 30_000);

  assert.equal(perf.capacity.activeWorkersCount, 1);
  assert.equal(perf.capacity.healthyProvidersCount, 1);
  assert.equal(perf.capacity.cooledDownProviders.length, 1);
  assert.match(perf.capacity.cooledDownProviders[0]!.recoveryHint, /quota or credit/i);
  assert.equal(perf.capacity.blockedTasksCount, 1);
  assert.equal(perf.capacity.blockedTasks[0]?.taskId, "T-B");
  assert.equal(perf.stalls.readOnlyStallCount, 1);
  assert.equal(perf.stalls.providerCooldownEventCount, 1);
});

test("Gap 4 SSE: GET /v2/runs/:runId/build/live-evidence streams transient snapshots and live chunks with auth without touching durable evidence", async () => {
  const { ControlServer } = await import("../src/control-server.js");
  const { RunSupervisor } = await import("../src/run-supervisor.js");
  const token = "test-live-evidence-token";
  const supervisor = new RunSupervisor({
    listRunIds: () => [],
    readRun: () => [],
    append: () => { throw new Error("unused"); },
  } as unknown as ConstructorParameters<typeof RunSupervisor>[0]);
  const server = new ControlServer({
    supervisor,
    token,
    bootstrapRun: async () => { throw new Error("unused"); },
    builds: {
      projection: (runId: string) => ({ runId } as unknown as SchedulerProjection),
    } as unknown as import("../src/build-runtime-registry.js").BuildControlPlane,
  });
  try {
    const { port } = await server.start(0);
    const runId = "run-live-sse";
    // Start an active evidence command before client connects (should arrive as event: snapshot!)
    publishLiveEvidenceOutput({
      runId,
      sessionId: "sess-1",
      callId: "call-sse-1",
      taskId: "T-1",
      actor: { role: "worker", id: "w1" },
      label: "typecheck",
      phase: "start",
      occurredAt: "2026-12-02T10:00:00.000Z",
    });
    const abort = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/v2/runs/${runId}/build/live-evidence?after=0`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
      signal: abort.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    // Publish a live chunk and finish after connecting
    setTimeout(() => {
      publishLiveEvidenceOutput({
        runId,
        sessionId: "sess-1",
        callId: "call-sse-1",
        taskId: "T-1",
        actor: { role: "worker", id: "w1" },
        label: "typecheck",
        phase: "chunk",
        stream: "stdout",
        text: "PASS 1/1\n",
        occurredAt: "2026-12-02T10:00:01.000Z",
      });
      publishLiveEvidenceOutput({
        runId,
        sessionId: "sess-1",
        callId: "call-sse-1",
        taskId: "T-1",
        actor: { role: "worker", id: "w1" },
        label: "typecheck",
        phase: "finish",
        exitCode: 0,
        timedOut: false,
        occurredAt: "2026-12-02T10:00:02.000Z",
      });
    }, 30);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !received.includes("event: finish")) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    abort.abort();
    await reader.cancel().catch(() => {});
    assert.match(received, /event: snapshot/);
    assert.match(received, /event: chunk/);
    assert.match(received, /PASS 1\/1/);
    assert.match(received, /event: finish/);
  } finally {
    await server.close();
  }
});
