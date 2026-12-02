import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { createEvidenceTools } from "../src/evidence-tools.js";
import {
  subscribeLiveEvidenceOutput,
  type LiveEvidenceEvent,
} from "../src/live-evidence-output.js";
import {
  createPostTestHangWatchdog,
  isLikelyTestRunnerCommand,
} from "../src/post-test-hang-watchdog.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { createTestOneShotCommandExecutor } from "./support/one-shot-command-executor.js";

test("P0-3: post-test hang watchdog detects quiescent hang after node:test summary and resets on continued output", async () => {
  assert.equal(
    isLikelyTestRunnerCommand("npx", ["tsx", "--test", "--test-concurrency=1", "runner-v2/test/foo.test.ts"]),
    true,
  );
  assert.equal(isLikelyTestRunnerCommand("npm", ["run", "typecheck:runner-v2"]), false);

  let fired = 0;
  let lastMarker = "";
  let lastKind = "";
  const wd = createPostTestHangWatchdog({
    graceMs: 120,
    idleGraceMs: 400,
    onHang: (diag) => {
      fired += 1;
      lastMarker = diag.marker;
      lastKind = diag.kind;
    },
  });
  try {
    wd.observe("✔ sample test (1.2ms)\nℹ tests 1\nℹ pass 1\nℹ duration_ms 12.3\n");
    await new Promise((r) => setTimeout(r, 70));
    // More output arrives before grace expires -> must reset timer and NOT fire yet.
    wd.observe("✖ trailing failure detail\n");
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(fired, 0, "watchdog must reset quiescence window when output continues");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fired, 1, "watchdog must fire once process stays silent past graceMs");
    assert.equal(lastKind, "post_summary");
    assert.match(lastMarker, /node:test spec duration_ms/);
  } finally {
    wd.dispose();
  }

  // Idle mode catches a leaked handle inside a node:test worker that prints test lines but never prints duration_ms.
  let idleKind = "";
  const wdIdle = createPostTestHangWatchdog({
    graceMs: 100,
    idleGraceMs: 120,
    onHang: (diag) => {
      idleKind = diag.kind;
    },
  });
  try {
    wdIdle.observe("compiling...\n");
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(idleKind, "", "non-test output must NOT arm idle watchdog");
    wdIdle.observe("✔ C4 live owner test (865.0ms)\n");
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(idleKind, "post_activity_idle");
  } finally {
    wdIdle.dispose();
  }

  // Indented TAP subtest `# duration_ms` must NOT latch post_summary, subsequent test activity must clear a prior summary latch, and huge newline-less lines must stay bounded.
  let subtestFired = 0;
  const wdSub = createPostTestHangWatchdog({
    graceMs: 80,
    idleGraceMs: 500,
    onHang: () => { subtestFired += 1; },
  });
  try {
    wdSub.observe(".".repeat(50_000)); // bounded overflow, must not throw or stall
    wdSub.observe("\n    # duration_ms 5.123\n");
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(subtestFired, 0, "indented TAP subtest duration_ms must NOT trigger post_summary");
    // Top-level summary followed by new test case must unlatch post_summary back to idleGraceMs.
    wdSub.observe("ℹ duration_ms 10.0\n✔ next suite test (1.0ms)\n");
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(subtestFired, 0, "subsequent test activity must unlatch prior summary marker");
  } finally {
    wdSub.dispose();
  }

  // Gap 5 false-positive guard: slow legitimate test emitting periodic progress lines (interval > graceMs, < idleGraceMs)
  // AND slow pre-test compilation/boot silence (> idleGraceMs before any test line) must NEVER falsely trigger!
  let slowFired = 0;
  const wdSlow = createPostTestHangWatchdog({
    graceMs: 60,
    idleGraceMs: 140,
    onHang: () => { slowFired += 1; },
  });
  try {
    // 1) Long silent boot/compile before any test case line (> idleGraceMs) -> must NOT fire
    wdSlow.observe("tsx compiling test suite...\n");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(slowFired, 0, "slow pre-test boot/compilation silence must never trigger hang watchdog");
    // 2) Legitimate slow test running across multiple ticks (> graceMs each, < idleGraceMs) -> resets timer, must NOT fire
    wdSlow.observe("✔ fast setup test (5.0ms)\n");
    for (let i = 0; i < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 85));
      wdSlow.observe(`still running slow integration step ${i + 1}\n`);
    }
    assert.equal(slowFired, 0, "slow legitimate test with periodic progress must never trigger hang watchdog");
  } finally {
    wdSlow.dispose();
  }
});

test("P0-3: run_evidence_command streams live stdout/stderr before exit and fails closed on post-test teardown hang", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p03-live-hang-"));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });

  // Fixture 1: streams two chunks separated by 250ms, then exits 0 cleanly.
  const streamScript = join(workspace, "stream-ok.mjs");
  writeFileSync(
    streamScript,
    [
      'process.stdout.write("chunk-1\\n");',
      'setTimeout(() => { process.stderr.write("err-2\\n"); process.stdout.write("chunk-2\\n"); }, 250);',
    ].join("\n"),
  );

  // Fixture 2: real node:test file that passes and leaks an open interval handle keeping worker alive (T-DX2c2 dfe48d27 mode).
  const hangTestFile = join(workspace, "leaked-handle.test.mjs");
  writeFileSync(
    hangTestFile,
    [
      'import test from "node:test";',
      'test("passes then leaks open timer", () => {',
      '  setInterval(() => {}, 60_000);',
      '});',
    ].join("\n"),
  );

  // Fixture 3: emits full node:test completion summary then leaks handle (T-DX2c2 delivery 1fee1b2a mode).
  const postSummaryHangScript = join(workspace, "post-summary-hang.mjs");
  writeFileSync(
    postSummaryHangScript,
    [
      'process.stdout.write("✔ suite finished (12.4ms)\\nℹ tests 1\\nℹ pass 1\\nℹ duration_ms 12.4\\n");',
      'setInterval(() => {}, 60_000);',
    ].join("\n"),
  );

  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const store = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const execution = createTestOneShotCommandExecutor(t, {
    artifacts,
  });

  const liveEvents: LiveEvidenceEvent[] = [];
  const unsubscribe = subscribeLiveEvidenceOutput("run_p03", (ev) => liveEvents.push(ev));

  try {
    const tools = createEvidenceTools({
      store,
      artifacts,
      taskId: "T-P03",
      execution,
      postTestHangGraceMs: 400,
      postTestIdleHangMs: 700,
    });
    const runTool = tools.find((t) => t.definition.name === "run_evidence_command")!;

    // 1. Live streaming check
    let sawChunkBeforeFinish = false;
    const liveUnsub2 = subscribeLiveEvidenceOutput("run_p03", (ev) => {
      if (ev.callId === "call_stream" && ev.phase === "chunk" && (ev.text ?? "").includes("chunk-1")) {
        const finished = liveEvents.some((e) => e.callId === "call_stream" && e.phase === "finish");
        if (!finished) sawChunkBeforeFinish = true;
      }
    });
    const streamRes = await runTool.execute(
      { label: "stream check", command: process.execPath, args: [streamScript], cwd: ".", timeoutMs: 15_000 },
      {
        runId: "run_p03",
        sessionId: "worker:T-P03:1",
        actor: { role: "worker", id: "worker_T-P03_1" },
        workspacePath: workspace,
        callId: "call_stream",
      },
    );
    liveUnsub2();
    assert.equal(streamRes.isError, false);
    assert.equal(sawChunkBeforeFinish, true, "live stdout chunk must be published before command exits");
    assert.ok(
      liveEvents.some((e) => e.callId === "call_stream" && e.phase === "chunk" && e.stream === "stderr" && (e.text ?? "").includes("err-2")),
      "live stderr chunk must be published",
    );

    // 2. Post-test hang fail-closed termination check (must finish well under 30s timeout!)
    const started = Date.now();
    const hangRes = await runTool.execute(
      {
        label: "leaked handle suite",
        command: process.execPath,
        args: ["--test", "--test-concurrency=1", hangTestFile],
        cwd: ".",
        timeoutMs: 30_000,
      },
      {
        runId: "run_p03",
        sessionId: "worker:T-P03:1",
        actor: { role: "worker", id: "worker_T-P03_1" },
        workspacePath: workspace,
        callId: "call_hang",
      },
    );
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 15_000, `hung test should terminate well before 30s timeout (took ${elapsedMs}ms)`);

    const recordView = (hangRes.content.find((b) => b.type === "json") as { value: Record<string, unknown> }).value;
    const fact = recordView.fact as Record<string, unknown>;
    // Strictly FAIL-CLOSED: never exitCode 0!
    assert.equal(fact.exitCode, null, "hung test must NEVER report exitCode 0");
    assert.equal(fact.timedOut, true, "hung test must be recorded as timedOut=true");
    assert.equal((fact.cleanup as { state?: string })?.state, "verified_empty", "managed cleanup proof must remain verified_empty");
    const allText = hangRes.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    assert.match(allText, /POST_TEST_HANG_DETECTED/);
    assert.ok(
      liveEvents.some((e) => e.callId === "call_hang" && e.phase === "hang_detected"),
      "live evidence channel must emit hang_detected event",
    );

    // 3. Post-summary teardown hang fail-closed termination check (1fee1b2a mode)
    const summaryStarted = Date.now();
    const summaryHangRes = await runTool.execute(
      {
        label: "post-summary leaked handle",
        command: process.execPath,
        args: [postSummaryHangScript],
        cwd: ".",
        timeoutMs: 30_000,
      },
      {
        runId: "run_p03",
        sessionId: "worker:T-P03:1",
        actor: { role: "worker", id: "worker_T-P03_1" },
        workspacePath: workspace,
        callId: "call_summary_hang",
      },
    );
    const summaryElapsedMs = Date.now() - summaryStarted;
    assert.ok(summaryElapsedMs < 15_000, `post-summary hung test should terminate fast (took ${summaryElapsedMs}ms)`);
    const summaryRecord = (summaryHangRes.content.find((b) => b.type === "json") as { value: Record<string, unknown> }).value;
    const summaryFact = summaryRecord.fact as Record<string, unknown>;
    assert.equal(summaryFact.exitCode, null, "post-summary hung test must NEVER report exitCode 0");
    assert.equal(summaryFact.timedOut, true);
    assert.equal((summaryFact.cleanup as { state?: string })?.state, "verified_empty");
    const summaryText = summaryHangRes.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    assert.match(summaryText, /POST_TEST_HANG_DETECTED/);
  } finally {
    unsubscribe();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Finding 3 (P2 hang watchdog conservative policy): legitimate long silent test after earlier test activity completes normally without opt-in, nested/multi-suite markers do not falsely trigger, and timeout/cancel preserve verified_empty cleanup", async (t) => {
  // 1. Multi-suite npm script must NOT auto-enable single-runner post-summary watchdog
  assert.equal(isLikelyTestRunnerCommand("npm", ["run", "test:home"]), false, "multi-suite npm scripts must not auto-enable post-summary watchdog");
  assert.equal(isLikelyTestRunnerCommand("npm", ["test"]), false, "npm test wrapper must not auto-enable post-summary watchdog");
  assert.equal(isLikelyTestRunnerCommand("node", ["--test", "a.test.mjs"]), true);
  assert.equal(isLikelyTestRunnerCommand("npx", ["--no", "--", "tsx", "--test", "a.test.ts"]), true);

  // 2. Stray `ℹ duration_ms` WITHOUT preceding unindented `ℹ tests <N>` must NOT latch post_summary;
  //    and multi-suite output (`ℹ tests 1\nℹ duration_ms 5.0\n` followed by `"Starting suite 2..."`) must UNLATCH!
  let falseTriggers = 0;
  const wdGuard = createPostTestHangWatchdog({
    graceMs: 80,
    onHang: () => { falseTriggers += 1; },
  });
  try {
    wdGuard.observe("ℹ duration_ms 5.0\n");
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(falseTriggers, 0, "bare duration_ms without top-level tests count must not latch post_summary");

    wdGuard.observe("  Duration 120ms\n");
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(falseTriggers, 0, "bare Vitest-like Duration log line without Test Files/Tests header must not latch post_summary");

    // Proven suite 1 summary followed by suite 2 banner (non-test-activity line) must unlatch summary!
    wdGuard.observe("ℹ tests 1\nℹ pass 1\nℹ duration_ms 5.0\nStarting integration suite 2...\n");
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(falseTriggers, 0, "subsequent non-summary output line must unlatch prior suite summary marker");
  } finally {
    wdGuard.dispose();
  }

  // 3. Real end-to-end: legitimate long silent test AFTER earlier test activity completes normally when postTestIdleHangMs is NOT opted in;
  //    AND real timeout + AbortSignal cancel both preserve cleanup: verified_empty!
  const root = mkdtempSync(join(tmpdir(), "aiboard-finding3-watchdog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });

  const silentLongTest = join(workspace, "silent-long.test.mjs");
  writeFileSync(
    silentLongTest,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("fast setup", () => assert.equal(1, 1));',
      'test("long silent integration step", async () => {',
      '  await new Promise((r) => setTimeout(r, 900));',
      '  assert.equal(2, 2);',
      '});',
    ].join("\n"),
  );
  const sleeperScript = join(workspace, "sleep.mjs");
  writeFileSync(sleeperScript, "setInterval(() => {}, 60_000);\n");

  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const store = new SqliteEvidenceStore(join(state, "evidence.sqlite"));
  const execution = createTestOneShotCommandExecutor(t, { artifacts });
  try {
    // Default createEvidenceTools (NO postTestIdleHangMs opt-in; tight postTestHangGraceMs: 250ms)
    const defaultTools = createEvidenceTools({
      store,
      artifacts,
      taskId: "T-F3",
      execution,
      postTestHangGraceMs: 250,
    });
    const runTool = defaultTools.find((item) => item.definition.name === "run_evidence_command")!;

    // 3a. Long silent test after earlier test activity (900ms > 250ms graceMs) completes cleanly with exitCode 0!
    const silentRes = await runTool.execute(
      {
        label: "silent long test",
        command: process.execPath,
        args: ["--test", "--test-concurrency=1", silentLongTest],
        cwd: ".",
        timeoutMs: 15_000,
      },
      {
        runId: "run_f3",
        sessionId: "worker:T-F3:1",
        actor: { role: "worker", id: "worker_T-F3_1" },
        workspacePath: workspace,
        callId: "call_silent_long",
      },
    );
    assert.equal(silentRes.isError, false);
    const silentFact = ((silentRes.content.find((b) => b.type === "json") as { value: Record<string, unknown> }).value.fact) as Record<string, unknown>;
    assert.equal(silentFact.exitCode, 0, "legitimate silent test after earlier test activity must finish with exitCode 0");
    assert.equal(silentFact.timedOut, false);
    assert.equal((silentFact.cleanup as { state?: string })?.state, "verified_empty");

    // 3b. Verify default createEvidenceTools does NOT attach postTestIdleHangMs when omitted
    const observedRequests: Array<{ postTestHangGraceMs?: number; postTestIdleHangMs?: number }> = [];
    const spyTools = createEvidenceTools({
      store,
      artifacts,
      taskId: "T-F3-spy",
      execution: {
        execute: async (req) => {
          observedRequests.push({
            postTestHangGraceMs: req.postTestHangGraceMs,
            postTestIdleHangMs: req.postTestIdleHangMs,
          });
          return await execution.execute(req);
        },
      },
    });
    const spyRun = spyTools.find((item) => item.definition.name === "run_evidence_command")!;
    await spyRun.execute(
      { label: "spy default", command: process.execPath, args: ["--test", "--test-concurrency=1", silentLongTest], cwd: ".", timeoutMs: 15_000 },
      { runId: "run_f3", sessionId: "worker:T-F3:1", actor: { role: "worker", id: "worker_T-F3_1" }, workspacePath: workspace, callId: "call_spy_default" },
    );
    assert.equal(observedRequests.length, 1);
    assert.ok(observedRequests[0]!.postTestHangGraceMs && observedRequests[0]!.postTestHangGraceMs > 0, "definitive post-summary grace remains active for direct node --test");
    assert.equal(observedRequests[0]!.postTestIdleHangMs, undefined, "activity-only idle abort must be explicit opt-in, NOT enabled by default");

    // 3c. Normal declared timeout terminates fail-closed with cleanup: verified_empty
    const timeoutRes = await runTool.execute(
      { label: "normal timeout", command: process.execPath, args: [sleeperScript], cwd: ".", timeoutMs: 350 },
      { runId: "run_f3", sessionId: "worker:T-F3:1", actor: { role: "worker", id: "worker_T-F3_1" }, workspacePath: workspace, callId: "call_timeout" },
    );
    const timeoutFact = ((timeoutRes.content.find((b) => b.type === "json") as { value: Record<string, unknown> }).value.fact) as Record<string, unknown>;
    assert.equal(timeoutFact.exitCode, null);
    assert.equal(timeoutFact.timedOut, true);
    assert.equal((timeoutFact.cleanup as { state?: string })?.state, "verified_empty");

    // 3d. AbortSignal cancel terminates cleanly with cleanup: verified_empty
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error("owner cancelled")), 250);
    const cancelRes = await runTool.execute(
      { label: "cancel check", command: process.execPath, args: [sleeperScript], cwd: ".", timeoutMs: 15_000 },
      { runId: "run_f3", sessionId: "worker:T-F3:1", actor: { role: "worker", id: "worker_T-F3_1" }, workspacePath: workspace, callId: "call_cancel", signal: abort.signal },
    );
    const cancelFact = ((cancelRes.content.find((b) => b.type === "json") as { value: Record<string, unknown> }).value.fact) as Record<string, unknown>;
    assert.equal(cancelFact.exitCode, null);
    assert.equal(cancelFact.cancelled, true);
    assert.equal((cancelFact.cleanup as { state?: string })?.state, "verified_empty");
  } finally {
    store.close();
  }
});
