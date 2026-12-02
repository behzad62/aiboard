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
});
