import assert from "node:assert/strict";
import test from "node:test";
import { ProtectedContextOverflowError, type ContextLimits, type ContextPack } from "../src/context-assembler.js";
import {
  DELIVERABLE_REVIEW_CONTEXT_LIMITS,
  NativeDeliverableReviewRuntime,
  type DeliverableReviewInputs,
} from "../src/native-deliverable-review.js";

type AssembleFn = (
  context: Record<string, unknown>,
  pass: "obligations" | "findings" | "verdict",
  limits: ContextLimits,
) => ContextPack;

function makeRuntime(): { assemblePassContext: AssembleFn } {
  const runtime = Object.create(NativeDeliverableReviewRuntime.prototype) as {
    projection: () => unknown;
    assemblePassContext: AssembleFn;
  };
  runtime.projection = () => ({
    delivery: {
      reviews: {
        "T-BIG": {
          reviewId: "delivery:T-BIG:2:1",
          obligations: [{ id: "O1", requirementId: "C1", description: "Verify runtime." }],
          findings: [],
          priorReviewId: "delivery:T-BIG:1:1",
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

test("delivery review spills cumulative diff to artifact.read first on high-tier fix re-review overflow", () => {
  const runtime = makeRuntime();
  const deltaText = "FIX-DELTA-MARKER\n+" + "y".repeat(200_000);
  const deltaHash = "d".repeat(64);
  const inputs = makeInputs({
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
  assert.ok(pack.byteLength <= DELIVERABLE_REVIEW_CONTEXT_LIMITS.maxBytes);
  assert.ok(pack.text.includes("FIX-DELTA-MARKER"), "fix delta stays inline when spilling cumulative diff is enough");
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
