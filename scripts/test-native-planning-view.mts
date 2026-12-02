/** Unit tests for planRevisionSummary & taskPlanContext (run: npx tsx scripts/test-native-planning-view.mts) */
import assert from "node:assert/strict";
import { planRevisionSummary, taskPlanContext } from "../lib/client/native-planning-view";
import type { NativeBuildProjection, NativeBuildTask } from "../lib/client/runner-v2";
import type {
  NativeDeliveryReview,
  NativePlanPhase,
  NativePlanRevision,
  NativePlanTask,
  NativeSourceRequirement,
} from "../runner-v2/src/planning-view-contracts";

function makeRequirement(
  overrides: Partial<NativeSourceRequirement> & Pick<NativeSourceRequirement, "id" | "accountablePhaseId" | "contributingTaskIds">,
): NativeSourceRequirement {
  return {
    purpose: `Purpose for ${overrides.id}`,
    observableOutcome: `Observable outcome for ${overrides.id}`,
    reference: { sourceId: "src-1", sectionIds: ["sec-1"] },
    obligationKind: "functional",
    acceptanceConditions: [],
    applicability: { status: "applicable" },
    ...overrides,
  };
}

function makePlanTask(
  overrides: Partial<NativePlanTask> & Pick<NativePlanTask, "id"> & {
    accountablePhaseId?: string;
    phaseId?: string;
    requirementIds?: string[];
  },
): NativePlanTask {
  return {
    outcome: { user: `User outcome for ${overrides.id}` },
    dependencies: [],
    writableSurfaces: [`src/${overrides.id}.ts`],
    forbiddenSurfaces: ["runner-v2/protected/**"],
    acceptance: { definitionOfDone: `DoD for ${overrides.id}` },
    cleanup: { cleanup: "none", recovery: "revert", rollback: "git reset" },
    ...overrides,
  };
}

function makePhase(
  overrides: Partial<NativePlanPhase> & Pick<NativePlanPhase, "id"> & {
    contributingTaskIds?: string[];
    taskIds?: string[];
  },
): NativePlanPhase {
  return {
    purpose: `Phase purpose for ${overrides.id}`,
    requirementIds: [],
    exitCriteria: [`Exit ${overrides.id}`],
    ...overrides,
  };
}

function makeBuildTask(
  overrides: Partial<NativeBuildTask> & Pick<NativeBuildTask, "id" | "status">,
): NativeBuildTask {
  return {
    objective: `Objective for ${overrides.id}`,
    dependencies: [],
    requiredCapabilities: [],
    attempt: 0,
    ...overrides,
  };
}

function makeProjection(input: {
  currentRevisionId?: string;
  revisions?: Array<NativePlanRevision & { createdAt?: string }>;
  tasks?: Record<string, NativeBuildTask>;
  deliveryReviews?: Record<string, NativeDeliveryReview & Record<string, unknown>>;
  deliveryReviewHistory?: Record<string, Array<NativeDeliveryReview & Record<string, unknown>>>;
}): NativeBuildProjection {
  const revisionsById: Record<string, NativePlanRevision> = {};
  for (const revision of input.revisions ?? []) {
    revisionsById[revision.revisionId] = revision;
  }
  return {
    planningPolicyVersion: 1,
    planningTriageDecision: "build",
    runId: "run-1",
    status: "paused",
    planRevision: (input.revisions ?? []).length,
    tasks: input.tasks ?? {},
    guidance: {},
    reviews: {},
    runtime: { providerHealth: {}, workerAssignments: {}, architect: {} },
    lastSequence: 42,
    planning: {
      readiness: "ready",
      source: { currentManifestId: "m-1", manifestsById: {} },
      ...(input.currentRevisionId
        ? {
            plan: {
              currentRevisionId: input.currentRevisionId,
              currentDigest: `digest-${input.currentRevisionId}`,
              revisionsById,
            },
          }
        : {}),
      coverageReviewHistory: [],
    },
    ...(input.deliveryReviews || input.deliveryReviewHistory
      ? {
          delivery: {
            phaseAcceptances: {},
            reviews: input.deliveryReviews ?? {},
            reviewHistory: input.deliveryReviewHistory ?? {},
            boundaries: {},
          },
        }
      : {}),
  };
}

// 1. Null / undefined handling
{
  const empty = planRevisionSummary(null);
  assert.equal(empty.isMidRunRevision, false);
  assert.deepEqual(empty.addedTaskIds, []);
  assert.deepEqual(empty.removedTaskIds, []);
  assert.deepEqual(empty.modifiedTaskIds, []);
  assert.equal(empty.completedTaskCount, 0);
  assert.equal(empty.totalTaskCount, 0);

  const emptyCtx = taskPlanContext(undefined, "T-1");
  assert.deepEqual(emptyCtx, {
    requirementIds: [],
    writableSurfaces: [],
    forbiddenSurfaces: [],
    unblocksTaskIds: [],
  });
}

// 2. Initial plan (no previous revision, no completed/attempted tasks)
{
  const rev1: NativePlanRevision & { createdAt: string } = {
    revisionId: "rev-1",
    digest: "d-1",
    createdAt: "2026-11-25T10:00:00Z",
    requirements: [
      makeRequirement({ id: "R-1", accountablePhaseId: "P-1", contributingTaskIds: ["T-1", "T-2"] }),
    ],
    phases: [makePhase({ id: "P-1", requirementIds: ["R-1"] })],
    tasks: [
      makePlanTask({ id: "T-1" }),
      makePlanTask({ id: "T-2", dependencies: ["T-1"] }),
    ],
  };
  const projection = makeProjection({
    currentRevisionId: "rev-1",
    revisions: [rev1],
    tasks: {
      "T-1": makeBuildTask({ id: "T-1", status: "planned", attempt: 0 }),
      "T-2": makeBuildTask({ id: "T-2", status: "planned", attempt: 0, dependencies: ["T-1"] }),
    },
  });

  const summary = planRevisionSummary(projection);
  assert.equal(summary.currentRevisionId, "rev-1");
  assert.equal(summary.previousRevisionId, undefined);
  assert.equal(summary.isMidRunRevision, false);
  assert.deepEqual(summary.addedTaskIds, []);
  assert.deepEqual(summary.removedTaskIds, []);
  assert.deepEqual(summary.modifiedTaskIds, []);
  assert.equal(summary.completedTaskCount, 0);
  assert.equal(summary.totalTaskCount, 2);
}

// 3. Revision before execution starts (has previousRevisionId, but 0 completed and 0 attempts)
{
  const rev1: NativePlanRevision = {
    revisionId: "rev-1",
    digest: "d-1",
    requirements: [],
    phases: [],
    tasks: [makePlanTask({ id: "T-1" })],
  };
  const rev2: NativePlanRevision = {
    revisionId: "rev-2",
    digest: "d-2",
    requirements: [],
    phases: [],
    tasks: [makePlanTask({ id: "T-1" }), makePlanTask({ id: "T-2" })],
  };
  const projection = makeProjection({
    currentRevisionId: "rev-2",
    revisions: [rev2, rev1], // intentionally unsorted to test numeric suffix fallback
    tasks: {
      "T-1": makeBuildTask({ id: "T-1", status: "planned", attempt: 0 }),
      "T-2": makeBuildTask({ id: "T-2", status: "planned", attempt: 0 }),
    },
  });

  const summary = planRevisionSummary(projection);
  assert.equal(summary.currentRevisionId, "rev-2");
  assert.equal(summary.previousRevisionId, "rev-1");
  assert.equal(summary.isMidRunRevision, false);
  assert.deepEqual(summary.addedTaskIds, ["T-2"]);
  assert.deepEqual(summary.modifiedTaskIds, []);
  assert.deepEqual(summary.removedTaskIds, []);
}

// 4. Mid-run revision with added, modified, removed tasks, numeric suffix sorting (rev-2 vs rev-10), and completed count
{
  const rev2: NativePlanRevision = {
    revisionId: "rev-2",
    digest: "d-2",
    requirements: [],
    phases: [],
    tasks: [makePlanTask({ id: "T-EARLY" })],
  };
  const rev9: NativePlanRevision = {
    revisionId: "rev-9",
    digest: "d-9",
    requirements: [],
    phases: [],
    tasks: [
      makePlanTask({ id: "T-SB1" }),
      makePlanTask({ id: "T-SB2", dependencies: ["T-SB1"] }),
      makePlanTask({
        id: "T-SB4a",
        outcome: { user: "Original outcome" },
        dependencies: ["T-SB1", "T-SB2"],
        writableSurfaces: ["src/a.ts"],
        acceptance: { definitionOfDone: "Original DoD" },
      }),
      makePlanTask({ id: "T-OLD" }),
    ],
  };
  const rev10: NativePlanRevision = {
    revisionId: "rev-10",
    digest: "d-10",
    requirements: [],
    phases: [],
    tasks: [
      makePlanTask({ id: "T-SB1" }),
      // Reordering dependencies alone should not count as a modification
      makePlanTask({ id: "T-SB2", dependencies: ["T-SB1"] }),
      makePlanTask({
        id: "T-SB4a",
        outcome: { user: "Expanded outcome for T-SB4a" },
        dependencies: ["T-SB2", "T-SB1"],
        writableSurfaces: ["src/a.ts", "src/b.ts"],
        acceptance: { definitionOfDone: "Original DoD" },
      }),
      makePlanTask({ id: "T-PROCOBS", dependencies: ["T-SB4a"] }),
    ],
  };

  const projection = makeProjection({
    currentRevisionId: "rev-10",
    revisions: [rev10, rev2, rev9],
    tasks: {
      "T-SB1": makeBuildTask({ id: "T-SB1", status: "integrated", attempt: 1 }),
      "T-SB2": makeBuildTask({ id: "T-SB2", status: "done", attempt: 1 }),
      "T-SB4a": makeBuildTask({ id: "T-SB4a", status: "submitted", attempt: 2 }),
      "T-PROCOBS": makeBuildTask({ id: "T-PROCOBS", status: "planned", attempt: 0 }),
      "FV-1": makeBuildTask({ id: "FV-1", status: "done", kind: "final_verification", attempt: 1 }),
    },
  });

  const summary = planRevisionSummary(projection);
  assert.equal(summary.currentRevisionId, "rev-10");
  assert.equal(summary.previousRevisionId, "rev-9");
  assert.equal(summary.isMidRunRevision, true);
  assert.deepEqual(summary.addedTaskIds, ["T-PROCOBS"]);
  assert.deepEqual(summary.modifiedTaskIds, ["T-SB4a"]);
  assert.deepEqual(summary.removedTaskIds, ["T-OLD"]);
  assert.equal(summary.completedTaskCount, 2, "counts integrated + done, excludes final_verification");
  assert.equal(summary.totalTaskCount, 4);
}

// 5. Mid-run revision triggered by attempt > 0 even when completedTaskCount === 0
{
  const rev1: NativePlanRevision & { createdAt: string } = {
    revisionId: "plan-alpha",
    digest: "d-a",
    createdAt: "2026-11-25T11:00:00Z",
    requirements: [],
    phases: [],
    tasks: [makePlanTask({ id: "T-1", acceptance: { definitionOfDone: "v1" } })],
  };
  const rev2: NativePlanRevision & { createdAt: string } = {
    revisionId: "plan-beta",
    digest: "d-b",
    createdAt: "2026-11-25T11:15:00Z",
    requirements: [],
    phases: [],
    tasks: [makePlanTask({ id: "T-1", acceptance: { definitionOfDone: "v2" } })],
  };
  const projection = makeProjection({
    currentRevisionId: "plan-beta",
    revisions: [rev2, rev1],
    tasks: {
      "T-1": makeBuildTask({ id: "T-1", status: "running", attempt: 1 }),
    },
  });

  const summary = planRevisionSummary(projection);
  assert.equal(summary.previousRevisionId, "plan-alpha");
  assert.equal(summary.isMidRunRevision, true);
  assert.deepEqual(summary.modifiedTaskIds, ["T-1"]);
  assert.equal(summary.completedTaskCount, 0);
}

// 6. taskPlanContext: phase lookup, requirement mapping, unblocksTaskIds, latest review & findings
{
  const rev: NativePlanRevision = {
    revisionId: "rev-8",
    digest: "d-8",
    requirements: [
      makeRequirement({ id: "R-SB4a", accountablePhaseId: "P-2", contributingTaskIds: ["T-SB4a"] }),
      makeRequirement({ id: "R-OBS", accountablePhaseId: "P-2", contributingTaskIds: ["T-SB4a", "T-PROCOBS"] }),
      makeRequirement({ id: "R-CORE", accountablePhaseId: "P-1", contributingTaskIds: ["T-SB1"] }),
    ],
    phases: [
      makePhase({ id: "P-1", purpose: "Core scaffolding", requirementIds: ["R-CORE"], contributingTaskIds: ["T-SB1"] }),
      makePhase({ id: "P-2", purpose: "Sandbox & observability", requirementIds: ["R-SB4a", "R-OBS"] }),
    ],
    tasks: [
      makePlanTask({ id: "T-SB1" }),
      makePlanTask({
        id: "T-SB4a",
        accountablePhaseId: "P-2",
        outcome: { user: "Wire process observability into sandbox runner" },
        dependencies: ["T-SB1"],
        writableSurfaces: ["runner-v2/src/proc.ts", "runner-v2/test/proc.test.ts"],
        forbiddenSurfaces: ["runner-v2/src/fence.ts"],
        acceptance: { definitionOfDone: "All process snapshots pass targeted tests." },
      }),
      makePlanTask({ id: "T-PROCOBS", dependencies: ["T-SB4a"] }),
    ],
  };

  const projection = makeProjection({
    currentRevisionId: "rev-8",
    revisions: [rev],
    tasks: {
      "T-SB1": makeBuildTask({ id: "T-SB1", status: "integrated", attempt: 1 }),
      "T-SB4a": makeBuildTask({ id: "T-SB4a", status: "rejected", attempt: 2, dependencies: ["T-SB1"] }),
      "T-PROCOBS": makeBuildTask({ id: "T-PROCOBS", status: "planned", attempt: 0, dependencies: ["T-SB4a"] }),
      "T-REPAIR-1": makeBuildTask({ id: "T-REPAIR-1", status: "planned", attempt: 0, dependencies: ["T-SB4a"] }),
    },
    deliveryReviews: {
      "T-SB4a": {
        reviewId: "revw-2",
        stage: "completed",
        satisfied: false,
        summary: "Missing cleanup test for escaped child process.",
        reviewerRuntimeId: "reviewer-claude",
        findings: [
          {
            id: "F-1",
            severity: "blocking",
            category: "missing_failure_mode",
            claim: "Escaped child process handle is not closed on error.",
            location: "runner-v2/src/proc.ts:142",
          },
          {
            findingId: "F-2",
            severity: "advisory",
            category: "untestable_criterion",
            description: "Structured location formatting works.",
            location: { path: "runner-v2/test/proc.test.ts", line: 88 },
          },
        ],
      },
    },
    deliveryReviewHistory: {
      "T-SB4a": [
        { reviewId: "revw-1", stage: "completed", satisfied: false, summary: "First pass" },
      ],
      "T-SB1": [
        {
          reviewId: "revw-sb1-1",
          stage: "completed",
          satisfied: false,
          reviewerModelIdentity: "openai/gpt-5",
          summary: "Initial review",
        },
        {
          reviewId: "revw-sb1-2",
          stage: "completed",
          satisfied: true,
          reviewerModelIdentity: "openai/gpt-5",
          summary: "All findings resolved.",
          findings: [],
        },
      ],
    },
  });

  const ctx = taskPlanContext(projection, "T-SB4a");
  assert.equal(ctx.phaseId, "P-2");
  assert.equal(ctx.phasePurpose, "Sandbox & observability");
  assert.deepEqual(ctx.requirementIds, ["R-SB4a", "R-OBS"]);
  assert.equal(ctx.outcomeUser, "Wire process observability into sandbox runner");
  assert.equal(ctx.definitionOfDone, "All process snapshots pass targeted tests.");
  assert.deepEqual(ctx.writableSurfaces, ["runner-v2/src/proc.ts", "runner-v2/test/proc.test.ts"]);
  assert.deepEqual(ctx.forbiddenSurfaces, ["runner-v2/src/fence.ts"]);
  assert.deepEqual(ctx.unblocksTaskIds, ["T-PROCOBS", "T-REPAIR-1"]);
  assert.ok(ctx.latestReview, "extracts latest active delivery review");
  assert.equal(ctx.latestReview.reviewId, "revw-2");
  assert.equal(ctx.latestReview.stage, "completed");
  assert.equal(ctx.latestReview.satisfied, false);
  assert.equal(ctx.latestReview.summary, "Missing cleanup test for escaped child process.");
  assert.equal(ctx.latestReview.reviewer, "reviewer-claude");
  assert.equal(ctx.latestReview.historicalCount, 1);
  assert.deepEqual(ctx.latestReview.findings, [
    {
      id: "F-1",
      severity: "blocking",
      category: "missing_failure_mode",
      claim: "Escaped child process handle is not closed on error.",
      location: "runner-v2/src/proc.ts:142",
    },
    {
      id: "F-2",
      severity: "advisory",
      category: "untestable_criterion",
      claim: "Structured location formatting works.",
      location: "runner-v2/test/proc.test.ts:88",
    },
  ]);

  // Fallback to reviewHistory.at(-1) when delivery.reviews[taskId] is absent, and phase lookup via contributingTaskIds
  const sb1Ctx = taskPlanContext(projection, "T-SB1");
  assert.equal(sb1Ctx.phaseId, "P-1");
  assert.equal(sb1Ctx.phasePurpose, "Core scaffolding");
  assert.deepEqual(sb1Ctx.requirementIds, ["R-CORE"]);
  assert.deepEqual(sb1Ctx.unblocksTaskIds, ["T-SB4a"]);
  assert.ok(sb1Ctx.latestReview, "falls back to last item in reviewHistory");
  assert.equal(sb1Ctx.latestReview.reviewId, "revw-sb1-2");
  assert.equal(sb1Ctx.latestReview.satisfied, true);
  assert.equal(sb1Ctx.latestReview.reviewer, "openai/gpt-5");
  assert.equal(sb1Ctx.latestReview.historicalCount, 2);

  // Fallback to requirement.accountablePhaseId when task has no phaseId and phase has no contributingTaskIds
  const procobsCtx = taskPlanContext(projection, "T-PROCOBS");
  assert.equal(procobsCtx.phaseId, "P-2");
  assert.equal(procobsCtx.phasePurpose, "Sandbox & observability");
  assert.deepEqual(procobsCtx.requirementIds, ["R-OBS"]);
  assert.equal(procobsCtx.latestReview, undefined);
}

console.log("PASS native-planning-view");
