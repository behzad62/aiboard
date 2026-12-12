import assert from "node:assert/strict";
import test from "node:test";
import { ProtectedContextOverflowError, type ContextLimits, type ContextPack } from "../src/context-assembler.js";
import type { CommandEvidenceFact, EvidenceRecord, EvidenceStore } from "../src/evidence-store.js";
import {
  condenseDiffEolNoiseForPrompt,
  DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  NativeDeliverableReviewRuntime,
  type DeliverableReviewInputs,
} from "../src/native-deliverable-review.js";

type AssembleFn = (
  context: Record<string, unknown>,
  pass: "obligations" | "findings" | "verdict",
  limits: ContextLimits,
) => ContextPack;

function makeRuntime(evidence?: { treeId: string; store: Pick<EvidenceStore, "list"> }): { assemblePassContext: AssembleFn } {
  const runtime = Object.create(NativeDeliverableReviewRuntime.prototype) as {
    projection: () => unknown;
    assemblePassContext: AssembleFn;
    options?: { evidenceStore: Pick<EvidenceStore, "list"> };
  };
  if (evidence) runtime.options = { evidenceStore: evidence.store };
  runtime.projection = () => ({
    delivery: {
      reviews: {
        "T-BIG": {
          reviewId: "delivery:T-BIG:2:1",
          obligations: [{ id: "O1", requirementId: "C1", description: "Verify runtime." }],
          findings: [],
          priorReviewId: "delivery:T-BIG:1:1",
          ...(evidence ? { reviewKeyInputs: { headTree: evidence.treeId } } : {}),
        },
      },
      reviewHistory: {
        "T-BIG": [{ reviewId: "delivery:T-BIG:1:1", findings: [] }],
      },
    },
    tasks: {},
  });
  return runtime;
}

function makeInputs(overrides: Partial<DeliverableReviewInputs> = {}): DeliverableReviewInputs {
  return {
    taskId: "T-BIG",
    attempt: 2,
    authorRuntimeId: "deepseek:deepseek-flash",
    objective: "Implement large task cleanly.",
    criteria: [{ id: "C1", text: "Everything works." }],
    changeSetId: "changeset_1",
    baselineRevision: "aaaa1111",
    taskRevision: "bbbb2222",
    changedPaths: ["runner-v2/src/solo-task-runtime.ts", "runner-v2/test/solo-task-runtime.test.ts"],
    diffText: "diff --git a/a.ts b/a.ts\n+" + "x".repeat(380_000),
    diffArtifactHash: "c".repeat(64),
    workerSummary: "Done.",
    unresolvedConcerns: [],
    claims: [],
    ...overrides,
  };
}

test("high-tier findings surface recorded commands for the submitted tree and attempt", () => {
  const treeId = "a".repeat(40);
  const startedAt = "2026-12-07T12:20:00.000Z";
  const finishedAt = "2026-12-07T12:31:00.000Z";
  const command = (id: string, overrides: Partial<CommandEvidenceFact> = {}): EvidenceRecord => ({
    id,
    runId: "run_1",
    taskId: "T-BIG",
    attempt: 2,
    actor: { role: "worker", id: "worker_1" },
    status: "observed",
    createdAt: finishedAt,
    idempotencyKey: id,
    fact: {
      kind: "command",
      label: "Matched suite",
      command: "node",
      args: ["--test", "suite.test.ts"],
      cwd: "workspace",
      workingTreeIdentity: { status: "known", treeId },
      startedAt,
      finishedAt,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      cleanup: { state: "verified_empty", verifiedAt: finishedAt },
      stdoutArtifactHash: "c".repeat(64),
      stderrArtifactHash: "d".repeat(64),
      ...overrides,
    },
  });
  const runtime = makeRuntime({
    treeId,
    store: {
      list: (input) => {
        assert.deepEqual(input, { runId: "run_1", taskId: "T-BIG", attempt: 2, limit: 100 });
        return [
          command("record-matching-tree-older"),
          command("record-matching-tree"),
          command("record-long-filter", {
            args: [
              "node_modules/tsx/dist/cli.mjs",
              "--test",
              "--test-concurrency=1",
              "--test-name-pattern=7-day expiry preserves receipted",
              "runner-v2/test/solo-task-exec-retention.test.ts",
            ],
          }),
          command("record-different-tree", { workingTreeIdentity: { status: "known", treeId: "b".repeat(40) } }),
          command("record-reused", { reused_from: "other execution" }),
          command("record-pending-cleanup", { cleanup: { state: "pending" } }),
        ];
      },
    },
  });
  const context = {
    request: { runId: "run_1", taskId: "T-BIG" },
    reviewId: "delivery:T-BIG:2:1",
    tier: "high",
    inputs: makeInputs({ diffText: "+small\n", workerSummary: "Worker summary held until verdict" }),
  };
  const findings = runtime.assemblePassContext(context, "findings", DELIVERABLE_REVIEW_CONTEXT_LIMITS);
  assert.match(findings.text, /record-matching-tree.*exit 0 after 660 s/);
  assert.doesNotMatch(findings.text, /record-matching-tree-older/);
  assert.match(findings.text, /"requestedTestNamePattern":"7-day expiry preserves receipted"/);
  assert.match(findings.text, /"commandArgs":".*solo-task-exec-retention\.test\.ts"/);
  assert.match(findings.text, /Do NOT re-run an identical test file, typecheck, or build command/);
  assert.doesNotMatch(findings.text, /record-different-tree|record-reused|record-pending-cleanup|Worker summary held/);
  const obligations = runtime.assemblePassContext(context, "obligations", DELIVERABLE_REVIEW_CONTEXT_LIMITS);
  assert.doesNotMatch(obligations.text, /submitted-command-evidence/);
});

test("delivery review links a large cumulative diff on a fix re-review before context overflow", () => {
  const runtime = makeRuntime();
  const deltaText = "FIX-DELTA-MARKER\n+" + "y".repeat(68_000);
  const deltaHash = "d".repeat(64);
  const cumulative = "CUMULATIVE-DIFF-MARKER\n+" + "x".repeat(270_000);
  const inputs = makeInputs({
    diffText: cumulative,
    fixDelta: {
      priorReviewId: "delivery:T-BIG:1:1",
      priorHeadTree: "1".repeat(40),
      headTree: "2".repeat(40),
      deltaFiles: ["runner-v2/src/solo-task-runtime.ts"],
      deltaText,
      deltaArtifactHash: deltaHash,
      priorReviewedFiles: ["runner-v2/src/solo-task-runtime.ts"],
      priorReadRanges: [],
      filesWithoutPriorFindings: [],
      overCorrection: false,
      cumulativeIncludedUpFront: true,
      cumulativeArtifactHash: "c".repeat(64),
      invalidatedEvidenceIds: [],
    },
  });
  const pack = runtime.assemblePassContext(
    { request: { runId: "run_1", taskId: "T-BIG" }, reviewId: "delivery:T-BIG:2:1", tier: "high", inputs },
    "findings",
    DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  );
  assert.ok(Buffer.byteLength(cumulative + deltaText) < DELIVERABLE_REVIEW_CONTEXT_LIMITS.maxBytes);
  assert.ok(pack.byteLength < 100_000, "the repair keeps room for evidence and subsequent tool results");
  assert.ok(pack.text.includes("FIX-DELTA-MARKER"), "fix delta stays inline when spilling cumulative diff is enough");
  assert.doesNotMatch(pack.text, /CUMULATIVE-DIFF-MARKER/);
  assert.ok(pack.text.includes("spilled to artifact reference"), "cumulative diff explains artifact spill");
  assert.ok(pack.text.includes("c".repeat(64)), "cumulative diff names authoritative diffArtifactHash");
  const submittedSection = pack.sections.find((s) => s.id === "submitted-diff");
  assert.equal(submittedSection?.artifactHash, "c".repeat(64));
});

test("delivery review spills initial review diff when diff alone exceeds protected context budget", () => {
  const runtime = makeRuntime();
  const inputs = makeInputs({
    diffText: "diff --git a/big.ts b/big.ts\n+" + "z".repeat(600_000),
  });
  const pack = runtime.assemblePassContext(
    { request: { runId: "run_1", taskId: "T-BIG" }, reviewId: "delivery:T-BIG:1:1", tier: "high", inputs },
    "findings",
    DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  );
  assert.ok(pack.byteLength <= DELIVERABLE_REVIEW_CONTEXT_LIMITS.maxBytes);
  assert.ok(pack.text.includes("runner-v2/src/solo-task-runtime.ts"), "changed paths remain listed");
  assert.ok(pack.text.includes("c".repeat(64)), "authoritative diffArtifactHash is included");
});

test("delivery review spills both cumulative diff and fix delta when fix delta alone overflows", () => {
  const runtime = makeRuntime();
  const deltaHash = "e".repeat(64);
  const inputs = makeInputs({
    diffText: "diff --git a/a.ts b/a.ts\n+" + "x".repeat(600_000),
    fixDelta: {
      priorReviewId: "delivery:T-BIG:1:1",
      priorHeadTree: "1".repeat(40),
      headTree: "2".repeat(40),
      deltaFiles: ["runner-v2/src/solo-task-runtime.ts"],
      deltaText: "diff --git a/a.ts b/a.ts\n+" + "y".repeat(600_000),
      deltaArtifactHash: deltaHash,
      priorReviewedFiles: ["runner-v2/src/solo-task-runtime.ts"],
      priorReadRanges: [],
      filesWithoutPriorFindings: [],
      overCorrection: true,
      cumulativeIncludedUpFront: true,
      cumulativeArtifactHash: "c".repeat(64),
      invalidatedEvidenceIds: [],
    },
  });
  const pack = runtime.assemblePassContext(
    { request: { runId: "run_1", taskId: "T-BIG" }, reviewId: "delivery:T-BIG:2:1", tier: "high", inputs },
    "findings",
    DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  );
  assert.ok(pack.byteLength <= DELIVERABLE_REVIEW_CONTEXT_LIMITS.maxBytes);
  assert.ok(pack.text.includes(deltaHash), "fix delta artifactHash is referenced");
  assert.ok(pack.text.includes("c".repeat(64)), "cumulative diffArtifactHash is referenced");
  assert.ok(pack.text.includes("runner-v2/src/solo-task-runtime.ts"), "changed paths remain intact");
});

test("delivery review still fails closed when non-diff protected sections exceed cap", () => {
  const runtime = makeRuntime();
  const inputs = makeInputs({ diffText: "+small\n" });
  assert.throws(
    () =>
      runtime.assemblePassContext(
        { request: { runId: "run_1", taskId: "T-BIG" }, reviewId: "delivery:T-BIG:1:1", tier: "high", inputs },
        "findings",
        { maxBytes: 64, maxEstimatedTokens: 16 },
      ),
    ProtectedContextOverflowError,
  );
});

test("delivery review condenses validationBudget segments and large full_suite selectedTests in prompt context", () => {
  const runtime = makeRuntime();
  const segments = Array.from({ length: 200 }, (_, i) => ({
    kind: i % 2 === 0 ? "evidence" as const : "boundary" as const,
    id: `seg-${i}`,
    startedAt: "2026-12-09T00:00:00.000Z",
    finishedAt: "2026-12-09T00:00:01.000Z",
    durationMs: 1_000,
    label: `cmd-${i}`,
  }));
  const selectedTests = [
    ...Array.from({ length: 500 }, (_, i) => `benchmarks/case-${i}/test-${i}.mts`),
    "runner-v2/test/solo-task-store.test.ts",
    ...Array.from({ length: 499 }, (_, i) => `scripts/test-other-${i}.mts`),
  ];
  const inputs = makeInputs({
    diffText: "+small\n",
    changedPaths: ["runner-v2/src/solo-task-store.ts", "runner-v2/test/solo-task-store.test.ts"],
    validationBudget: {
      summary: {
        scopeId: "validation-budget:run_1:T-BIG",
        budgetMs: 600_000,
        usedMs: 720_000,
        overBudget: true,
        segments,
      } as unknown as NonNullable<DeliverableReviewInputs["validationBudget"]>["summary"],
      justification: "Focused retries after rebase.",
    },
  });
  const pack = runtime.assemblePassContext(
    {
      request: { runId: "run_1", taskId: "T-BIG" },
      reviewId: "delivery:T-BIG:1:1",
      tier: "high",
      inputs,
      depthRecords: {
        affectedTests: {
          executedScope: "full_test_script",
          selectionRung: "full_suite",
          changedFiles: ["runner-v2/src/solo-task-store.ts", "runner-v2/test/solo-task-store.test.ts"],
          selectedTests,
          widened: false,
          wideningReasons: [],
          fullSuiteCount: 1000,
          command: "npm",
          args: ["test"],
          evidenceIds: ["ev_1"],
          exitCode: 0,
          outcome: "passed",
          report: { status: "passed", runner: "tsx --test", format: "junit", counts: { selected: 10, passed: 10, failed: 0, skipped: 0 } },
        },
        probe: {
          rung: "not_available",
          mutantsGenerated: 0,
          mutantsExecuted: 0,
          mutantsCaught: 0,
          survivors: [],
          partial: false,
          evidenceIds: [],
          notes: [],
        },
      },
    },
    "findings",
    DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  );
  assert.ok(pack.byteLength < 25_000, `expected compact prompt (<25KB), got ${pack.byteLength}`);
  assert.ok(pack.text.includes('"segmentCount":200'), "validation budget keeps segment count");
  assert.ok(pack.text.includes("Focused retries after rebase."), "validation budget keeps justification");
  assert.ok(!pack.text.includes("seg-199"), "raw validation budget segments omitted from prompt");
  assert.ok(pack.text.includes('"selectedTestsCount":1000'), "depth summary records full selected test count");
  assert.ok(pack.text.includes('"selectedTestsOmitted":980'), "depth summary records omitted count");
  assert.ok(pack.text.includes("runner-v2/test/solo-task-store.test.ts"), "changed test prioritized in sample");
  assert.ok(!pack.text.includes("scripts/test-other-498.mts"), "bulk full_suite test list omitted from prompt");
});

test("condenseDiffEolNoiseForPrompt strips CRLF/LF whole-file noise while keeping semantic edits and clean diffs intact", () => {
  const unchangedLines = Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`);
  const pureEolDiff = [
    "diff --git a/src/pure-eol.ts b/src/pure-eol.ts",
    "index 1111111..2222222 100644",
    "--- a/src/pure-eol.ts",
    "+++ b/src/pure-eol.ts",
    `@@ -1,${unchangedLines.length} +1,${unchangedLines.length} @@`,
    ...unchangedLines.map((l) => `-${l}\r`),
    ...unchangedLines.map((l) => `+${l}`),
  ].join("\n") + "\n";

  const mixedOld = [...unchangedLines];
  const mixedNew = [...unchangedLines];
  mixedNew[29] = "const line30 = 999; // semantic change";
  const mixedEolDiff = [
    "diff --git a/src/mixed-eol.ts b/src/mixed-eol.ts",
    "index 3333333..4444444 100644",
    "--- a/src/mixed-eol.ts",
    "+++ b/src/mixed-eol.ts",
    `@@ -1,${mixedOld.length} +1,${mixedNew.length} @@`,
    ...mixedOld.map((l) => `-${l}\r`),
    ...mixedNew.map((l) => `+${l}`),
  ].join("\n") + "\n";

  const cleanDiff = [
    "diff --git a/src/clean.ts b/src/clean.ts",
    "index 5555555..6666666 100644",
    "--- a/src/clean.ts",
    "+++ b/src/clean.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " const c = 4;",
  ].join("\n") + "\n";

  const combined = pureEolDiff + mixedEolDiff + cleanDiff;
  const condensed = condenseDiffEolNoiseForPrompt(combined);
  assert.ok(condensed.length < combined.length * 0.35, `expected major reduction, got ${condensed.length} vs ${combined.length}`);
  assert.match(condensed, /line-ending-only change \(CRLF -> LF, 60 lines; 0 semantic line changes\)/);
  assert.match(condensed, /file line endings changed \(CRLF -> LF\); showing semantic hunks/);
  assert.ok(condensed.includes("-const line30 = 30;"));
  assert.ok(condensed.includes("+const line30 = 999; // semantic change"));
  assert.ok(!condensed.includes("-const line1 = 1;"), "unchanged lines outside context must be omitted");
  assert.ok(condensed.includes(cleanDiff), "clean LF diff section must stay byte-identical");
});
