import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  BuildPerformanceInspector,
  formatPerfDurationMs,
} from "../components/BuildPerformanceInspector";
import {
  applyLiveEvidenceEvent,
  followNativeLiveEvidenceOutput,
  seedLiveEvidenceEntries,
} from "../lib/client/native-evidence-output";
import type { NativeBuildPerformanceObservability } from "../lib/client/runner-v2";

async function main() {
  assert.equal(formatPerfDurationMs(0), "0s");
  assert.equal(formatPerfDurationMs(450), "450ms");
  assert.equal(formatPerfDurationMs(125_000), "2m 5s");
  assert.equal(formatPerfDurationMs(3_720_000), "1h 2m");

  const performance: NativeBuildPerformanceObservability = {
    wallClock: {
      startedAt: "2026-12-02T10:00:00.000Z",
      latestEventAt: "2026-12-02T11:00:00.000Z",
      totalWallMs: 3_600_000,
      pausedMs: 600_000,
      activeMs: 3_000_000,
    },
    evidence: {
      totalCommands: 10,
      reusedCommands: 6,
      reuseRate: 0.6,
      timedOutCommands: 1,
      totalCommandDurationMs: 120_000,
      timedOutDurationMs: 30_000,
      slowestCommands: [],
    },
    model: {
      modelCalls: 40,
      estimatedCostUsd: 3.45,
      inputTokens: 100_000,
      cachedInputTokens: 400_000,
      outputTokens: 20_000,
      cacheHitRate: 0.8,
      modelActiveMs: 900_000,
    },
    tools: {
      totalCalls: 150,
      errorCalls: 4,
      totalUnionDurationMs: 240_000,
      topTools: [{ toolName: "fs.read", count: 80, errorCount: 0 }],
    },
    perTask: [
      {
        taskId: "T-DX3",
        status: "running",
        attempts: 2,
        modelCalls: 25,
        inputTokens: 60_000,
        cachedInputTokens: 240_000,
        outputTokens: 12_000,
        estimatedCostUsd: 2.1,
        toolCalls: 90,
        toolErrors: 2,
        toolUnionDurationMs: 180_000,
        evidenceCommands: 6,
        reusedCommands: 4,
        evidenceDurationMs: 45_000,
        timedOutCommands: 1,
        reviewCount: 2,
        rejectionCount: 1,
        rejectionReasons: ["Stale evidence on earlier commit"],
        boundaryRuns: 1,
        boundaryDurationMs: 12_000,
        stallCount: 1,
        pauseMs: 60_000,
      },
    ],
    capacity: {
      configuredMaxConcurrency: 2,
      configuredWorkerRuntimes: 2,
      activeWorkersCount: 1,
      readyTasksCount: 1,
      healthyProvidersCount: 1,
      cooledDownProviders: [
        {
          providerId: "openai",
          status: "cooldown",
          consecutiveFailures: 3,
          failureKind: "quota_exhausted",
          recoveryHint: "Provider reported quota or credit exhaustion. Switch runtime manually.",
        },
      ],
      blockedTasksCount: 1,
      blockedTasks: [{ taskId: "T-DX4", reason: "Waiting on T-DX3" }],
    },
    stalls: {
      readOnlyStallCount: 1,
      preEditBudgetSuspensionCount: 0,
      postTestHangCount: 1,
      providerCooldownEventCount: 1,
    },
    parallelism: {
      totalTasks: 2,
      maxWidth: 1,
      averageWidth: 1,
      serialChainTasks: ["T-DX4"],
      broadWildcardTasks: ["T-DX3"],
      hints: ["Plan is strictly serial (width 1)."],
    },
    liveEvidence: [
      {
        callId: "call-1",
        sessionId: "sess-1",
        taskId: "T-DX3",
        actor: { role: "worker", id: "w1" },
        label: "unit tests",
        startedAt: "2026-12-02T10:59:00.000Z",
        tail: "ok 1 - passes\n",
        totalBytes: 14,
        hangDetected: false,
      },
    ],
  };

  // 1. Verify React SSR rendering includes KPIs, per-task rejections, provider guidance, DAG hints, and transient badge
  const html = renderToStaticMarkup(
    React.createElement(BuildPerformanceInspector, {
      runId: "run-ui-test",
      performance,
    }),
  );
  assert.match(html, /Build performance inspector/);
  assert.match(html, /Durable telemetry/);
  assert.match(html, /6\/10 \(60\.0%\)/);
  assert.match(html, /T-DX3/);
  assert.match(html, /Stale evidence on earlier commit/);
  assert.match(html, /Provider cooldown &amp; capacity guidance/);
  assert.match(html, /quota or credit exhaustion/);
  assert.match(html, /DAG parallelism: width 1/);
  assert.match(html, /Transient live stream — not durable evidence/);
  assert.match(html, /ok 1 - passes/);

  // 2. Verify live SSE follower + pure reducer live updates (snapshot -> chunk -> hang_detected -> finish)
  const frames = [
    `event: snapshot\ndata: ${JSON.stringify({ runId: "run-ui-test", callId: "call-2", sessionId: "s2", taskId: "T-DX4", actor: { role: "worker", id: "w2" }, label: "lint", startedAt: "2026-12-02T11:00:00.000Z", tail: "checking...\n", totalBytes: 12, hangDetected: false })}\n\n`,
    `id: 1\nevent: chunk\ndata: ${JSON.stringify({ runId: "run-ui-test", sequence: 1, callId: "call-2", sessionId: "s2", taskId: "T-DX4", actor: { role: "worker", id: "w2" }, label: "lint", phase: "chunk", stream: "stdout", text: "all clean\n", occurredAt: "2026-12-02T11:00:01.000Z" })}\n\n`,
    `id: 2\nevent: finish\ndata: ${JSON.stringify({ runId: "run-ui-test", sequence: 2, callId: "call-2", sessionId: "s2", taskId: "T-DX4", actor: { role: "worker", id: "w2" }, label: "lint", phase: "finish", exitCode: 0, timedOut: false, occurredAt: "2026-12-02T11:00:02.000Z" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  let entries = seedLiveEvidenceEntries(performance.liveEvidence);
  const cursor = await followNativeLiveEvidenceOutput(
    { url: "http://127.0.0.1:8787", token: "tok" },
    "run-ui-test",
    0,
    (event, isSnapshot) => {
      entries = applyLiveEvidenceEvent(entries, event, isSnapshot);
    },
    new AbortController().signal,
    async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
  );
  assert.equal(cursor, 2);
  const call2 = entries.find((e) => e.callId === "call-2");
  assert.ok(call2);
  assert.equal(call2.status, "finished");
  assert.equal(call2.exitCode, 0);
  assert.match(call2.tail, /checking\.\.\./);
  assert.match(call2.tail, /all clean/);

  // Re-render with updated live entries to prove live updates appear in rendered DOM
  const updatedHtml = renderToStaticMarkup(
    React.createElement(BuildPerformanceInspector, {
      runId: "run-ui-test",
      performance,
      initialLiveEntries: entries,
    }),
  );
  assert.match(updatedHtml, /all clean/);
  assert.match(updatedHtml, /Exited 0/);

  console.log("PASS BuildPerformanceInspector SSR rendering + live SSE updates verified");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
