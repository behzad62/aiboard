import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  applyDiscussionLiveStatus,
  applyNativeBuildPolicyEvent,
  buildVerificationSummary,
  createNativeBuildPolicySynchronizer,
  projectHandoffAppliesAutomatically,
  buildStopFallbackMessage,
  buildRunWorkflowStatus,
  durableBuildHandoffPanels,
  knownDefectRepairNote,
  nativeSessionIsWorking,
  verifierCandidateCooldown,
  nativeBuildTaskStatus,
  nativeBuildAttachmentIdentityPatch,
  nativeBuildDiscussionStatus,
  nativeBuildPauseDescription,
  cliTaskFailureText,
  nativeTaskRetirement,
  nativeTaskVerificationState,
  orderVerifierCandidates,
  reviewAcceptedWithKnownDefects,
  shouldShowBuildPauseAction,
  nativeBuildRunPolicy,
  nativeBuildPolicyChange,
  nativeBuildRestorationPolicyPatch,
  reconcileNativeBuildTranscript,
  selectNativeBuildAttachmentView,
  shouldShowLegacyBuildFileFallback,
  nextNativeBuildPoll,
  createNativeBuildAttachmentPoller,
  createNativeBuildAttachmentController,
  createNativeBuildAttachmentRefresh,
  createNativeBuildFileLoader,
  nativeBuildFileIdentity,
  nativeBuildUsageWindow,
  nativeActorModelIdentity,
  shouldRestoreDurableBuildProjection,
  shouldShowBuildStopFallback,
} from "../lib/client/discussion-live-state";

// Runner V2 Pause must not depend on a legacy browser stream. A reloaded
// discussion can be running while that stream is disconnected.
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: true, nativeStatus: "running",
}), true, "native running build keeps Pause visible without the legacy stream");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: true,
}), true, "cached running status shows Pause while native projection reconnects");
assert.equal(shouldShowBuildPauseAction({
  status: "stopped", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: true, nativeStatus: "running",
}), true, "authoritative native running projection overrides stale local status");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: true, nativeRunId: "run-1",
  nativeRunnerConfigured: true, nativeStatus: "paused",
}), false, "a paused native run must not offer Pause again");
assert.equal(shouldShowBuildPauseAction({
  status: "stopped", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: true, nativeStatus: "running", nativeRunState: "paused",
}), false, "a paused Runner run state must hide Pause even before projection catches up");
const cancelledPause = nativeBuildPauseDescription({
  status: "paused",
  pauseReason: { reason: "cancelled:Build native-1 paused.", detail: undefined },
});
assert.equal(cancelledPause?.detail.includes(".."), false, "paused reason must not double trailing periods");
assert.equal(cancelledPause?.detail.includes("cancelled:"), false, "paused reason must strip internal cancelled: prefix");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: true, nativeStatus: "completed",
}), false, "completed native builds do not show Pause");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: false, nativeRunId: "run-1",
  nativeRunnerConfigured: false, nativeStatus: "running",
}), false, "cannot Pause without the native runner connection");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: false, nativeRunnerConfigured: false,
}), false, "legacy build still requires its active stream");
assert.equal(shouldShowBuildPauseAction({
  status: "running", streamConnected: true, nativeRunnerConfigured: false,
}), true, "legacy in-tab builds retain their Stop action");

assert.deepEqual(
  nativeBuildAttachmentIdentityPatch(
    "native-attached-run",
    "2026-07-14T06:00:00.000Z"
  ),
  {
    nativeBuildRunId: "native-attached-run",
    nativeBuildRequestedAt: null,
    updatedAt: "2026-07-14T06:00:00.000Z",
  },
  "authoritative attachment clears provisional new-pass provenance"
);

assert.equal(
  buildRunWorkflowStatus({
    status: "failed",
    stopReason: "blocked",
    projectHandoffRequested: true,
  }),
  "Awaiting project handoff"
);
const synchronizedPolicies: string[] = [];
const synchronizePolicy = createNativeBuildPolicySynchronizer(
  "budgeted",
  (event) => synchronizedPolicies.push(event.policy)
);
synchronizePolicy({ runPolicy: "finish" } as never);
synchronizePolicy({ runPolicy: "finish" } as never);
assert.deepEqual(
  synchronizedPolicies,
  ["finish"],
  "the engine persistence/emission callback runs only for an actual change",
);
assert.equal(
  buildRunWorkflowStatus({
    status: "stopped",
    stopReason: "blocked",
    projectHandoffRequested: false,
  }),
  "stopped (blocked)"
);

const stopped = {
  id: "discussion_1",
  mode: "build",
  status: "stopped",
  buildStopReason: "blocked",
  buildStoppedAt: "2026-07-12T00:00:00.000Z",
} as never;

assert.deepEqual(
  applyDiscussionLiveStatus(stopped, "running"),
  {
    id: "discussion_1",
    mode: "build",
    status: "running",
    buildStopReason: null,
    buildStoppedAt: null,
  }
);

assert.equal(
  buildStopFallbackMessage("blocked"),
  "Build paused at its durable checkpoint after a recoverable blocker."
);
assert.doesNotMatch(buildStopFallbackMessage("blocked"), /repeated|budget/i);
assert.equal(
  shouldShowBuildStopFallback({
    stopReason: "blocked",
    status: "stopped",
    hasStopReport: false,
    hasArchitectHandoff: false,
    hasProjectHandoff: true,
  }),
  false
);
assert.equal(
  shouldShowBuildStopFallback({
    stopReason: "blocked",
    status: "stopped",
    hasStopReport: false,
    hasArchitectHandoff: false,
    hasProjectHandoff: false,
  }),
  true
);
assert.deepEqual(
  durableBuildHandoffPanels({
    projectHandoff: {
      status: "requested",
      summary: "Ready",
      options: ["keep_integration_branch", "apply_to_project"],
    },
    runtime: { architect: {} },
  } as never),
  {
    architect: null,
    verifier: null,
    project: {
      summary: "Ready",
      options: ["keep_integration_branch", "apply_to_project"],
    },
  }
);
assert.deepEqual(
  durableBuildHandoffPanels({
    verifierSelection: {
      status: "required",
      requiredSequence: 103,
      reason: "Choose a distinct verifier.",
      requiredCapabilities: ["code"],
      candidateRuntimeIds: ["google:verifier"],
    },
    runtime: { architect: {} },
  } as never),
  {
    architect: null,
    verifier: {
      requiredSequence: 103,
      reason: "Choose a distinct verifier.",
      requiredCapabilities: ["code"],
      candidateRuntimeIds: ["google:verifier"],
    },
    project: null,
  },
);
const automaticHandoffProjection = {
  runPolicy: "finish",
  projectHandoff: {
    status: "requested",
    summary: "Automatic apply pending",
    options: ["keep_integration_branch", "apply_to_project"],
  },
  runtime: { architect: {} },
} as never;
assert.equal(
  durableBuildHandoffPanels(automaticHandoffProjection, "running").project,
  null,
  "an in-flight successful automatic handoff does not flash a manual decision",
);
assert.notEqual(
  durableBuildHandoffPanels(automaticHandoffProjection, "paused").project,
  null,
  "a failed/recoverable automatic handoff remains actionable once the run pauses",
);
// Tunnel run: the headline said "Waiting for you: choose the handoff" while the card was hidden
// and the runner applied the result itself.
{
  const paused = { ...(automaticHandoffProjection as object), status: "paused" } as never;
  const finishing = nativeBuildPauseDescription(paused, "running");
  assert.equal(finishing?.waitingForOwner, false, "an automatic handoff in flight does not wait for the owner");
  assert.equal(finishing?.title, "Finishing: applying the result to your project");
  assert.equal(
    nativeBuildPauseDescription(paused, "paused")?.title,
    "Waiting for you: choose the handoff",
    "once the automatic apply fails and the run pauses, the owner chooses",
  );
}
// Tunnel run: a defect the reviewer named shipped silently. A build completed with known defects
// is held for the owner, who sees them and can ask for a repair first.
{
  const defect = { taskId: "task-7-readme", findingId: "pair-hint", claim: "The printed pairing command is not runnable.", location: "packages/relay/src/cli.ts:88", rationale: "Out of scope." };
  const withDefects = {
    ...(automaticHandoffProjection as object),
    status: "paused",
    projectHandoff: { ...(automaticHandoffProjection as { projectHandoff: object }).projectHandoff, knownDefects: [defect] },
  } as never;
  assert.deepEqual(durableBuildHandoffPanels(withDefects, "running").project?.knownDefects, [defect],
    "a handoff with known defects is shown to the owner even while the run is live");
  const pause = nativeBuildPauseDescription(withDefects, "running");
  assert.equal(pause?.waitingForOwner, true);
  assert.equal(pause?.title, "Waiting for you: the Build finished with 1 known defect");
  assert.equal(knownDefectRepairNote([defect]),
    "Repair these known defects before handing off, and prove each fix the way a user would hit it:\n" +
    "- The printed pairing command is not runnable. (packages/relay/src/cli.ts:88)");
}
// VF8 (VD-3): a final-verification check that still failed at the repair limit is a known defect
// too: the result is held for the owner, the card counts it, and Repair first names it.
{
  const verificationDefect = { checkId: "lint", label: "lint", reason: "still failing at the repair limit: issue final-verification:lint used 3/3 repair cycles" };
  const handoff = (automaticHandoffProjection as { projectHandoff: object }).projectHandoff;
  const withCheckDefect = {
    ...(automaticHandoffProjection as object),
    status: "paused",
    projectHandoff: { ...handoff, verificationKnownDefects: [verificationDefect], leftToVerify: ["the installer on macOS"] },
    finalVerification: {
      current: {
        taskId: "fv", generationId: "g", targetRevision: "r", planVersion: 1, state: "current",
        plan: {
          version: 2,
          checks: [
            { id: "build", label: "package build", kind: "build", origin: "detected", mandatory: true },
            { id: "lint", label: "lint", kind: "other", origin: "architect", mandatory: false },
            { id: "cargo", label: "cargo tests", kind: "tests", origin: "detected", mandatory: false },
          ],
          skipped: [{ checkId: "start", reason: "A static export has no server." }],
        },
        completedChecks: [
          { checkId: "build", outcome: "passed", green: true, evidenceIds: ["ev"], issues: [], attempt: 1, startedAt: "t", finishedAt: "t" },
          { checkId: "lint", outcome: "failed", green: false, evidenceIds: [], issues: ["lint exited 1"], attempt: 1, startedAt: "t", finishedAt: "t" },
          { checkId: "cargo", outcome: "not_run", green: false, evidenceIds: [], issues: [], notRun: { reason: "tool_missing", tool: "cargo", detail: "" }, attempt: 1, startedAt: "t", finishedAt: "t" },
        ],
        knownDefects: [verificationDefect],
      },
      history: [],
    },
    reviews: {
      T1: { taskId: "T1", status: "approved", evidenceArtifactHashes: [], criterionVerdicts: [
        { criterionId: "AC-2", verdict: "satisfied", rationale: "Read the code.", evidenceIds: [], overrideReason: "The tray icon cannot be driven by a test." },
      ] },
    },
  } as never;
  assert.equal(projectHandoffAppliesAutomatically(withCheckDefect, "running"), false, "a check that failed at its limit holds the result");
  assert.equal(nativeBuildPauseDescription(withCheckDefect, "running")?.title, "Waiting for you: the Build finished with 1 known defect");
  const panel = durableBuildHandoffPanels(withCheckDefect, "running").project;
  assert.deepEqual(panel?.verificationKnownDefects, [verificationDefect]);
  assert.equal(panel?.verification?.total, 3, "skipped checks are not counted as run");
  assert.equal(panel?.verification?.passed, 1);
  assert.deepEqual(panel?.verification?.notVerified.map((item) => item.label), [
    "lint", "cargo tests", "start", "the installer on macOS", "Task T1, criterion AC-2",
  ], "each thing not verified appears once");
  assert.match(panel!.verification!.notVerified[0]!.reason, /^Known defect: this check still failed after its repairs \(issue final-verification:lint used 3\/3 repair cycles\)/);
  assert.equal(knownDefectRepairNote([], [verificationDefect]),
    "Repair these known defects before handing off, and prove each fix the way a user would hit it:\n" +
    "- The final verification check \"lint\" still fails.");
  // The verification task is not "failed": the Build went on without the known defect.
  const fvTask = { id: "fv", kind: "final_verification", status: "planned" } as never;
  const state = nativeTaskVerificationState({ ...(withCheckDefect as object), tasks: { fv: fvTask } } as never, fvTask);
  assert.notEqual(nativeBuildTaskStatus("planned", { ...state, generation: { ...state.generation!, review: { status: "approved" }, cleanup: { status: "succeeded" } } }), "failed");
  // A run started before VF3 summarizes its four categories; a not-run one reads as not run.
  const v1 = buildVerificationSummary({ finalVerification: { current: {
    taskId: "fv", generationId: "g1", targetRevision: "r", planVersion: 1, state: "current",
    plan: { checks: [
      { category: "build", status: "required" }, { category: "tests", status: "required" },
      { category: "runtime_smoke", status: "not_applicable", rationale: "A library." }, { category: "browser", status: "not_applicable", rationale: "No UI." },
    ] },
    completedChecks: [
      { category: "build", status: "required", green: true, evidenceIds: [], issues: [], attempt: 1, startedAt: "t", finishedAt: "t" },
      { category: "tests", status: "required", green: false, evidenceIds: [], issues: [], notRun: { reason: "tool_missing", tool: "pytest", detail: "" }, attempt: 1, startedAt: "t", finishedAt: "t" },
    ],
  }, history: [] } } as never);
  assert.equal(v1?.passed, 1);
  assert.equal(v1?.total, 2);
  assert.deepEqual(v1?.notVerified.map((item) => item.reason), [
    "Not run: pytest is not installed on this machine, so this was not verified.",
    "Not applicable: A library.",
    "Not applicable: No UI.",
  ]);
  assert.equal(buildVerificationSummary({}), undefined, "no generation, no summary");

  // A skipped check takes its label from the Runner's suggestions, not its id.
  const fvCurrent = (withCheckDefect as { finalVerification: { current: object } }).finalVerification.current;
  const labelled = buildVerificationSummary({ ...(withCheckDefect as object), finalVerification: { current: {
    ...fvCurrent,
    executionProfile: { verification: { suggestions: [{ id: "start", label: "dev server" }] } },
  }, history: [] } } as never);
  assert.ok(labelled?.notVerified.some((item) => item.label === "dev server"), "the skipped check reads by its label");
  // A Runner that records the snapshot's Not verified items: the card lists exactly those, in order.
  const runnerItems = [
    { kind: "not_run", key: "check:cargo", subject: "final verification cargo tests", detail: "tool missing: cargo" },
    { kind: "skipped", key: "check:start", subject: "final verification dev server", detail: "A static export has no server." },
    { kind: "known_defect", key: "check:py-tests", subject: "final verification tests (py-tests)", detail: "still failing at the repair limit: the run's repair-plan budget is used up (0 of 0 repair plans)" },
    { kind: "known_defect", key: "check:rs-tests", subject: "final verification tests (rs-tests)", detail: "the Architect's review still asks for a repair at the repair limit: the run's repair-plan budget is used up (0 of 0 repair plans)" },
    { kind: "not_run", key: "boundary:T2:lint", subject: "boundary T2 lint", detail: "tool missing: eslint" },
    { kind: "override", key: "override:T1:AC-2", subject: "task T1 criterion AC-2", detail: "The tray icon cannot be driven by a test." },
    { kind: "left_to_verify", key: "left:the installer on macOS", subject: "the installer on macOS", detail: "" },
  ];
  const fromRunner = buildVerificationSummary({ ...(withCheckDefect as object), projectHandoff: { ...(withCheckDefect as { projectHandoff: object }).projectHandoff, notVerified: runnerItems } } as never);
  assert.equal(fromRunner?.total, 3);
  assert.equal(fromRunner?.passed, 1);
  assert.deepEqual(fromRunner?.notVerified.map((item) => item.label), [
    "Final verification cargo tests", "Final verification dev server", "Final verification tests (py-tests)",
    "Final verification tests (rs-tests)", "Boundary T2 lint", "Task T1 criterion AC-2", "The installer on macOS",
  ], "the same items as the snapshot, each once");
  assert.equal(new Set(fromRunner?.notVerified.map((item) => item.key)).size, runnerItems.length);
  assert.match(fromRunner!.notVerified[3]!.reason, /^Known defect: the Architect's review still asked for a repair of this check after its repairs \(the run's repair-plan budget/);
  assert.match(fromRunner!.notVerified[5]!.reason, /^Accepted on the Architect's judgement without Runner evidence: The tray icon/);
  // A review that only asks to repair known defects at the limit counts as approval.
  const reviewDefect = { checkId: "lint", label: "lint", reason: "the Architect's review still asks for a repair at the repair limit: x", source: "review" };
  const reviewed = { review: { status: "repair_required", decision: { checkReviews: [{ checkId: "lint", verdict: "repair_required" }, { checkId: "build", verdict: "approved" }] } }, knownDefects: [reviewDefect] };
  assert.equal(reviewAcceptedWithKnownDefects(reviewed as never), true);
  assert.equal(reviewAcceptedWithKnownDefects({ ...reviewed, knownDefects: [{ ...reviewDefect, source: "failure" }] } as never), false);
  const reviewedState = nativeTaskVerificationState({ tasks: { fv: fvTask }, finalVerification: { current: { ...fvCurrent, ...reviewed, completedChecks: [], cleanup: { status: "succeeded" } }, history: [] } } as never, fvTask);
  assert.equal(reviewedState.generation?.review.status, "approved");
  assert.equal(nativeBuildTaskStatus("planned", reviewedState), "done");
}
assert.equal(nativeBuildTaskStatus("integrated"), "done");
assert.equal(nativeBuildTaskStatus("running"), "in_progress");
assert.equal(nativeBuildTaskStatus("submitted"), "review");
assert.equal(nativeBuildTaskStatus("planned", {
  kind: "final_verification",
  generation: { categories: [{ status: "passed" }, { status: "pending" }], cleanup: { status: "pending" }, review: { status: "pending" }, repairs: [] },
}), "in_progress", "a kernel verification task reflects active checks instead of remaining planned");
assert.equal(nativeBuildTaskStatus("planned", {
  kind: "final_verification",
  generation: { categories: [{ status: "passed" }], cleanup: { status: "succeeded" }, review: { status: "requested" }, repairs: [] },
}), "review");
assert.equal(nativeBuildTaskStatus("planned", {
  kind: "final_verification",
  generation: { categories: [{ status: "failed" }], cleanup: { status: "succeeded" }, review: { status: "repair_required" }, repairs: [{ status: "running" }] },
}), "fixing");
assert.equal(nativeBuildTaskStatus("planned", {
  kind: "final_verification",
  generation: { categories: [{ status: "passed" }], cleanup: { status: "succeeded" }, review: { status: "approved" }, repairs: [] },
}), "done");
// Tunnel run, completed: the approved verification read "Queued" (the poll path passed no
// generation), the superseded one read "Queued", and the cancelled split task read "Done".
{
  const projection = {
    tasks: {
      "fv-1": { id: "fv-1", kind: "final_verification", status: "planned" },
      "fv-2": { id: "fv-2", kind: "final_verification", status: "planned" },
      "split": { id: "split", kind: "implementation", status: "cancelled" },
      "built": { id: "built", kind: "implementation", status: "integrated" },
    },
    finalVerification: {
      current: {
        taskId: "fv-2",
        completedChecks: [{ green: true }, { green: true }],
        cleanup: { status: "succeeded" },
        review: { status: "approved" },
      },
      history: [{ generationId: "g-1", taskId: "fv-1", targetRevision: "r", state: "invalidated" }],
    },
  } as unknown as Parameters<typeof nativeTaskVerificationState>[0];
  const task = (id: string) => (projection.tasks as Record<string, Parameters<typeof nativeTaskVerificationState>[1]>)[id]!;
  assert.equal(nativeBuildTaskStatus("planned", nativeTaskVerificationState(projection, task("fv-2"))), "done");
  // VF3: a v2 check the Runner did not run is not a failure; a failed one is.
  const v2 = (completedChecks: unknown[]) => ({
    ...projection,
    finalVerification: { ...projection.finalVerification, current: { ...projection.finalVerification!.current!, completedChecks, review: { status: "requested" } } },
  }) as unknown as Parameters<typeof nativeTaskVerificationState>[0];
  assert.equal(nativeBuildTaskStatus("planned", nativeTaskVerificationState(v2([
    { checkId: "build", outcome: "passed", green: true },
    { checkId: "relay", outcome: "not_run", green: false, notRun: { reason: "tool_missing", tool: "docker", detail: "" } },
  ]), task("fv-2"))), "review");
  assert.equal(nativeBuildTaskStatus("planned", nativeTaskVerificationState(v2([
    { checkId: "build", outcome: "failed", green: false },
  ]), task("fv-2"))), "failed");
  assert.equal(nativeTaskRetirement(projection as never, task("fv-2")), undefined);
  assert.equal(nativeTaskRetirement(projection as never, task("fv-1")), "superseded");
  assert.equal(nativeTaskRetirement(projection as never, task("split")), "cancelled");
  assert.equal(nativeTaskRetirement(projection as never, task("built")), undefined);
}
// Tunnel run: Gemini was the configured verifier, but the card led with the Architect's gpt-6.1-sol.
assert.deepEqual(
  orderVerifierCandidates(["chatgpt:gpt-6.1-sol", "google:gemini-4-argon", "deepseek:deepseek-flash"], "google:gemini-4-argon"),
  ["google:gemini-4-argon", "chatgpt:gpt-6.1-sol", "deepseek:deepseek-flash"],
);
assert.deepEqual(orderVerifierCandidates(["a", "b"], "missing"), ["a", "b"], "an unoffered configured verifier changes nothing");
assert.deepEqual(orderVerifierCandidates(["a", "b"], null), ["a", "b"]);
assert.equal(nativeBuildDiscussionStatus({ status: "running" } as never), "running");
assert.equal(nativeBuildDiscussionStatus({ status: "paused" } as never), "stopped");
assert.equal(nativeBuildDiscussionStatus({ status: "completed" } as never), "completed");
assert.equal(nativeBuildRunPolicy({ runPolicy: "finish" } as never, "budgeted"), "finish");
assert.equal(nativeBuildRunPolicy({} as never, "plan_only"), "plan_only");
const policyChange = nativeBuildPolicyChange(
  "budgeted",
  { runPolicy: "finish" } as never
);
assert.deepEqual(policyChange, { type: "native_build_policy", policy: "finish" });
assert.equal(
  nativeBuildPolicyChange(policyChange!.policy, { runPolicy: "finish" } as never),
  null,
  "the engine emits and persists a durable policy change only once",
);
assert.equal(
  applyNativeBuildPolicyEvent(
    { ...stopped, buildRunPolicy: "budgeted" } as never,
    policyChange!
  ).buildRunPolicy,
  "finish",
  "the live discussion event updates React-facing discussion state",
);
assert.deepEqual(
  nativeBuildRestorationPolicyPatch(
    { ...stopped, buildRunPolicy: "budgeted" } as never,
    { status: "paused", runPolicy: "plan_only" } as never
  ),
  { buildRunPolicy: "plan_only" },
  "stopped restoration synchronizes the Runner policy even when status is unchanged",
);
assert.equal(shouldRestoreDurableBuildProjection("stopped"), true);
assert.equal(shouldRestoreDurableBuildProjection("failed"), true);
assert.equal(shouldRestoreDurableBuildProjection("running"), true);
assert.equal(shouldRestoreDurableBuildProjection("completed"), true);
assert.equal(shouldRestoreDurableBuildProjection("pending"), true);

const transcriptProjection = {
  runtime: {
    architect: { runtimeId: "runtime-architect" },
    workerAssignments: {
      worker_T1_1: { runtimeId: "runtime-worker" },
    },
  },
} as never;
const transcriptUsage = {
  models: [
    {
      runtimeId: "runtime-architect",
      modelId: "architect-model",
      displayName: "Architect Model",
    },
    {
      runtimeId: "runtime-worker",
      modelId: "worker-model",
      displayName: "Worker Model",
    },
  ],
} as never;
const nativeTranscript = reconcileNativeBuildTranscript(
  null,
  "run_native",
  {
    turns: [
      {
        id: "native-1",
        sessionId: "architect:run_native",
        actor: { role: "architect", id: "architect" },
        sequence: 1,
        occurredAt: "2026-07-14T00:00:01.000Z",
        text: "Architect response",
      },
      {
        id: "native-user",
        sessionId: "user:run_native",
        actor: { role: "user", id: "local-user" },
        sequence: 2,
        occurredAt: "2026-07-14T00:00:02.000Z",
        text: "User note must not appear",
      },
      {
        id: "native-3",
        sessionId: "worker:run_native:T1:1",
        actor: { role: "worker", id: "worker_T1_1" },
        sequence: 3,
        occurredAt: "2026-07-14T00:00:03.000Z",
        text: "Worker response",
      },
      {
        id: "native-blank",
        sessionId: "worker:run_native:T1:1",
        actor: { role: "worker", id: "worker_T1_1" },
        sequence: 4,
        occurredAt: "2026-07-14T00:00:04.000Z",
        text: "   ",
      },
    ],
    cursor: 4,
  } as never,
  transcriptProjection,
  transcriptUsage,
);

// Real worker session IDs do not equal workerAssignments task:attempt keys.
// Prefer per-session budget attribution; it also survives a runtime failover.
const workspaceWorkerSession = "worker:run_native:task-1:2";
const workerWithTaskKey = {
  runtime: {
    architect: { runtimeId: "runtime-architect" },
    workerAssignments: {
      "task-1:2": { runtimeId: "runtime-new", sessionId: workspaceWorkerSession },
    },
  },
} as never;
const workerModelUsage = {
  models: [
    { runtimeId: "runtime-old", modelId: "deepseek-flash", displayName: "deepseek-flash" },
    { runtimeId: "runtime-new", modelId: "kimi", displayName: "kimi-k2" },
  ],
  reservations: {
    old: {
      reservationId: `model:${workspaceWorkerSession}:1`,
      kind: "model", status: "settled", settledAt: "2026-07-14T00:00:01.000Z",
      attribution: { sessionId: workspaceWorkerSession, role: "worker", runtimeId: "runtime-old", modelId: "deepseek-flash" },
    },
    new: {
      reservationId: `model:${workspaceWorkerSession}:2`,
      kind: "model", status: "settled", settledAt: "2026-07-14T00:00:04.000Z",
      attribution: { sessionId: workspaceWorkerSession, role: "worker", runtimeId: "runtime-new", modelId: "kimi" },
    },
  },
} as never;
const workerTranscript = reconcileNativeBuildTranscript(null, "run_native", {
  turns: [
    {
      id: "worker-first", sessionId: workspaceWorkerSession,
      actor: { role: "worker", id: "worker_task-1-workspace-shared_2" },
      sequence: 11, ordinal: 2, occurredAt: "2026-07-14T00:00:02.000Z", text: "First provider",
    },
    {
      id: "worker-second", sessionId: workspaceWorkerSession,
      actor: { role: "worker", id: "worker_task-1-workspace-shared_2" },
      sequence: 12, ordinal: 2, occurredAt: "2026-07-14T00:00:05.000Z", text: "After failover",
    },
  ],
  cursor: 12,
} as never, workerWithTaskKey, workerModelUsage);
assert.deepEqual(workerTranscript.messages.map((message) => message.modelName), [
  "Worker worker_task-1-workspace-shared_2 · deepseek-flash",
  "Worker worker_task-1-workspace-shared_2 · kimi-k2",
], "each saved worker turn uses its own attributed provider, not the current worker assignment");
const assignedWorkerWithoutUsage = reconcileNativeBuildTranscript(null, "run_native", {
  turns: [{
    id: "worker-assigned", sessionId: workspaceWorkerSession,
    actor: { role: "worker", id: "worker_task-1-workspace-shared_2" },
    sequence: 13, ordinal: 2, occurredAt: "2026-07-14T00:00:06.000Z", text: "Assignment fallback",
  }], cursor: 13,
} as never, workerWithTaskKey, { models: workerModelUsage.models, reservations: {} } as never);
assert.equal(assignedWorkerWithoutUsage.messages[0]?.modelId, "runtime-new",
  "worker runtime falls back to the explicit assigned sessionId, not the actor id");
assert.equal(nativeActorModelIdentity(
  { role: "worker", id: "worker_task-1-workspace-shared_2" },
  workspaceWorkerSession, workerWithTaskKey, workerModelUsage
)?.modelName, "kimi-k2", "live worker turn uses its latest attributed model");

// Provider-qualified names must not collapse distinct providers exposing
// identical model IDs. Task context comes from the attributed call and the plan.
const taskContextProjection = {
  runtime: {
    architect: { runtimeId: "architect-runtime" },
    workerAssignments: {
      "task-auth:1": { runtimeId: "openrouter-runtime", sessionId: "worker-auth", taskId: "task-auth" },
      "task-api:1": { runtimeId: "direct-runtime", sessionId: "worker-api", taskId: "task-api" },
    },
  },
  tasks: {
    "task-auth": { id: "task-auth", objective: "Implement OAuth session persistence" },
    "task-api": { id: "task-api", objective: "Build the MCP relay API" },
  },
} as never;
const taskContextUsage = {
  models: [
    { runtimeId: "openrouter-runtime", providerId: "openrouter", modelId: "deepseek/flash", displayName: "Flash" },
    { runtimeId: "direct-runtime", providerId: "deepseek", modelId: "deepseek/flash", displayName: "Flash" },
  ],
  reservations: {
    auth: {
      reservationId: "model:worker-auth:1", kind: "model", status: "settled",
      settledAt: "2026-10-19T12:00:01.000Z",
      attribution: { sessionId: "worker-auth", role: "worker", runtimeId: "openrouter-runtime",
        providerId: "openrouter", modelId: "deepseek/flash", taskId: "task-auth" },
    },
    api: {
      reservationId: "model:worker-api:1", kind: "model", status: "settled",
      settledAt: "2026-10-19T12:00:01.000Z",
      attribution: { sessionId: "worker-api", role: "worker", runtimeId: "direct-runtime",
        providerId: "deepseek", modelId: "deepseek/flash", taskId: "task-api" },
    },
  },
} as never;
const qualifiedTranscript = reconcileNativeBuildTranscript(null, "run-qualified", {
  turns: [
    { id: "auth-turn", actor: { role: "worker", id: "worker-auth" }, sessionId: "worker-auth",
      occurredAt: "2026-10-19T12:00:02.000Z", sequence: 1, ordinal: 0, text: "OAuth done" },
    { id: "api-turn", actor: { role: "worker", id: "worker-api" }, sessionId: "worker-api",
      occurredAt: "2026-10-19T12:00:02.000Z", sequence: 2, ordinal: 0, text: "API done" },
  ], cursor: 2,
} as never, taskContextProjection, taskContextUsage);
assert.deepEqual(qualifiedTranscript.messages.map((message) => [message.modelName, message.taskId, message.taskTitle]), [
  ["Worker worker-auth · openrouter / deepseek/flash", "task-auth", "Implement OAuth session persistence"],
  ["Worker worker-api · deepseek / deepseek/flash", "task-api", "Build the MCP relay API"],
], "same model name from different providers is disambiguated and saved turns keep task context");
assert.equal(nativeActorModelIdentity(
  { role: "worker", id: "worker-api" }, "worker-api", taskContextProjection, taskContextUsage
)?.taskTitle, "Build the MCP relay API", "active worker carries its current plan task");

const sameCheckpointTranscript = reconcileNativeBuildTranscript(
  null,
  "run_same_checkpoint",
  {
    turns: [
      {
        id: "z-first-durable-turn",
        sessionId: "architect:run_same_checkpoint",
        actor: { role: "architect", id: "architect" },
        sequence: 9,
        ordinal: 2,
        occurredAt: "2026-07-14T00:00:09.000Z",
        text: "First durable response",
      },
      {
        id: "a-second-durable-turn",
        sessionId: "architect:run_same_checkpoint",
        actor: { role: "architect", id: "architect" },
        sequence: 9,
        ordinal: 5,
        occurredAt: "2026-07-14T00:00:09.000Z",
        text: "Second durable response",
      },
    ],
    cursor: 9,
  } as never,
  transcriptProjection,
  transcriptUsage,
);
assert.deepEqual(
  sameCheckpointTranscript.messages.map((message) => message.id),
  ["z-first-durable-turn", "a-second-durable-turn"],
  "same-checkpoint turns preserve Runner sequence, ordinal, id order",
);
assert.deepEqual(
  nativeTranscript.messages.map((message) => ({
    id: message.id,
    round: message.round,
    modelId: message.modelId,
    modelName: message.modelName,
    content: message.content,
  })),
  [
    {
      id: "native-1",
      round: 1,
      modelId: "runtime-architect",
      modelName: "Architect · Architect Model",
      content: "Architect response",
    },
    {
      id: "native-3",
      round: 3,
      modelId: "runtime-worker",
      modelName: "Worker worker_T1_1 · Worker Model",
      content: "Worker response",
    },
  ],
  "native attachment maps only textual assistant model turns with actor/runtime names",
);
const reconnectedTranscript = reconcileNativeBuildTranscript(
  nativeTranscript,
  "run_native",
  {
    turns: [
      {
        id: "native-3",
        sessionId: "worker:run_native:T1:1",
        actor: { role: "worker", id: "worker_T1_1" },
        sequence: 3,
        occurredAt: "2026-07-14T00:00:03.000Z",
        text: "Worker response",
      },
      {
        id: "native-5",
        sessionId: "subagent:run_native:T1:1",
        actor: { role: "subagent", id: "worker_T1_1:call_1" },
        sequence: 5,
        occurredAt: "2026-07-14T00:00:05.000Z",
        text: "Subagent response",
      },
      {
        id: "native-6",
        sessionId: "subagent:run_native:architect",
        actor: { role: "subagent", id: "architect_1:call_2" },
        sequence: 6,
        occurredAt: "2026-07-14T00:00:06.000Z",
        text: "Architect subagent response",
      },
    ],
    cursor: 6,
  },
  transcriptProjection,
  transcriptUsage,
);
assert.deepEqual(
  reconnectedTranscript.messages.map((message) => message.id),
  ["native-1", "native-3", "native-5", "native-6"],
  "overlapping reconnect pages deduplicate by stable native turn id",
);
assert.equal(
  reconnectedTranscript.messages.find((message) => message.id === "native-6")?.modelName,
  "Subagent architect_1:call_2 · Architect Model",
  "Architect subagents inherit the Architect runtime display name",
);
assert.equal(reconnectedTranscript.cursor, 6);
assert.equal(
  reconnectedTranscript.messages.find((message) => message.id === "native-5")?.modelName,
  "Subagent worker_T1_1:call_1 · Worker Model",
  "subagents inherit their parent worker runtime display name",
);
const legacyBrowserMessages = [{
  id: "legacy-browser-message",
  round: 1,
  modelId: "legacy-model",
  modelName: "Legacy model",
  content: "Legacy cached response",
}];
const legacyBrowserFiles = [{
  path: "src/legacy-cache.ts",
  content: "export const legacy = true;",
}];
const nativeFileAttachment = {
  runId: "run_native",
  key: "run_native:integration:revision-native",
  snapshot: {
    source: "integration" as const,
    revision: "revision-native",
    appliedToProject: false,
    omittedFileCount: 0,
    files: [{
      path: "src/native-runner.ts",
      content: "export const native = true;",
    }],
  },
};
const pendingAttachmentView = selectNativeBuildAttachmentView({
  authoritativeRunId: "run_native",
  legacyMessages: legacyBrowserMessages,
  legacyFiles: legacyBrowserFiles,
  nativeTranscript: null,
  nativeFiles: null,
});
assert.deepEqual(
  pendingAttachmentView.messages.map((message) => message.id),
  ["legacy-browser-message"],
  "legacy transcript remains the visible/downloadable fallback before attachment succeeds",
);
assert.deepEqual(
  pendingAttachmentView.files.map((file) => file.path),
  ["src/legacy-cache.ts"],
  "legacy files remain visible before attachment succeeds",
);
assert.equal(
  shouldShowLegacyBuildFileFallback({
    hasNativeFiles: false,
    hasFinalResult: false,
    legacyFileCount: pendingAttachmentView.files.length,
    streamConnected: true,
  }),
  true,
  "an active/retrying native connection does not hide the legacy file fallback",
);
const attachedView = selectNativeBuildAttachmentView({
  authoritativeRunId: "run_native",
  legacyMessages: legacyBrowserMessages,
  legacyFiles: legacyBrowserFiles,
  nativeTranscript: reconnectedTranscript,
  nativeFiles: nativeFileAttachment,
});
assert.deepEqual(
  attachedView.messages.map((message) => message.id),
  ["native-1", "native-3", "native-5", "native-6"],
  "successful native attachment replaces seeded legacy browser messages",
);
assert.deepEqual(
  attachedView.files.map((file) => file.path),
  ["src/native-runner.ts"],
  "successful native attachment replaces seeded legacy browser files",
);
const switchedRunView = selectNativeBuildAttachmentView({
  authoritativeRunId: "run_after_switch",
  legacyMessages: legacyBrowserMessages,
  legacyFiles: legacyBrowserFiles,
  nativeTranscript: reconnectedTranscript,
  nativeFiles: nativeFileAttachment,
});
assert.deepEqual(
  switchedRunView.messages.map((message) => message.id),
  ["legacy-browser-message"],
  "a stale old-run transcript response cannot overwrite the run-switch fallback",
);
assert.deepEqual(
  switchedRunView.files.map((file) => file.path),
  ["src/legacy-cache.ts"],
  "a stale old-run file response cannot overwrite the run-switch fallback",
);

let pollState = { observedActive: false, terminalRefreshScheduled: false };
let poll = nextNativeBuildPoll(pollState, "running");
assert.equal(poll.action, "poll");
pollState = poll.state;
poll = nextNativeBuildPoll(pollState, "paused");
assert.equal(poll.action, "stop", "running-to-paused performs one final reconciliation and stops");

const initiallyPausedQueue: Array<() => Promise<void>> = [];
const initiallyPausedPoller = createNativeBuildAttachmentPoller({
  refresh: async () => ({ runState: "paused" as const }),
  apply: () => undefined,
  schedule: (callback) => {
    initiallyPausedQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
await initiallyPausedPoller.start();
assert.equal(initiallyPausedQueue.length, 0, "an initially paused run reconciles once and stops");

let fileFetches = 0;
const fileLoader = createNativeBuildFileLoader({
  load: async (runId, identity) => {
    fileFetches += 1;
    return {
      source: identity?.source ?? "integration" as const,
      revision: identity?.revision ?? (runId === "run_b" ? "b".repeat(40) : "a".repeat(40)),
      appliedToProject: false,
      omittedFileCount: 0,
      files: [],
    };
  },
});
const revisionA = { source: "integration" as const, revision: "a".repeat(40) };
await fileLoader.load("run_a", revisionA);
await fileLoader.load("run_a", revisionA);
assert.equal(fileFetches, 1, "an unchanged run/source/revision does not refetch files");
await fileLoader.load("run_a", { source: "integration", revision: "c".repeat(40) });
await fileLoader.load("run_a", { source: "integration", revision: "c".repeat(40) });
assert.equal(fileFetches, 2, "a revision change fetches files once");
await fileLoader.load("run_a", { source: "project", revision: "c".repeat(40) });
assert.equal(fileFetches, 3, "a source change fetches files once");
await fileLoader.load("run_b", { source: "integration", revision: "b".repeat(40) });
assert.equal(fileFetches, 4, "a run switch invalidates the old file snapshot");
assert.equal(fileLoader.peek("run_b", { source: "integration", revision: "b".repeat(40) })?.revision, "b".repeat(40));
assert.equal(fileLoader.peek("run_b", { source: "integration", revision: "e".repeat(40) }), undefined, "peek never fetches");
assert.equal(fileFetches, 4);
const concurrentRevision = { source: "integration" as const, revision: "f".repeat(40) };
await Promise.all([fileLoader.load("run_b", concurrentRevision), fileLoader.load("run_b", concurrentRevision)]);
assert.equal(fileFetches, 5, "concurrent polls share one in-flight file fetch");

// The runner answers with its own current revision, not the one the projection named (tunnel run:
// every 2 s poll then missed the cache and re-read the repository for hours).
let runnerFetches = 0;
const runnerFileLoader = createNativeBuildFileLoader({
  load: async () => {
    runnerFetches += 1;
    return { source: "integration" as const, revision: "9".repeat(40), appliedToProject: false, omittedFileCount: 0, files: [] };
  },
});
const projectionRevision = { source: "integration" as const, revision: "8".repeat(40) };
await runnerFileLoader.load("run_a", projectionRevision);
assert.equal(runnerFileLoader.peek("run_a", projectionRevision)?.revision, "9".repeat(40), "the requested identity finds the runner's answer");
await runnerFileLoader.load("run_a", projectionRevision);
assert.equal(runnerFetches, 1, "an unchanged requested identity does not refetch when the runner answered another revision");
assert.equal(runnerFileLoader.peek("run_a", { source: "integration", revision: "9".repeat(40) })?.revision, "9".repeat(40));
await runnerFileLoader.load("run_a", { source: "integration", revision: "7".repeat(40) });
assert.equal(runnerFetches, 2, "a new requested identity still fetches");

assert.deepEqual(
  nativeBuildFileIdentity({
    tasks: {},
    projectHandoff: {
      status: "selected",
      appliedToProject: true,
      projectRevision: "d".repeat(40),
    },
  } as never),
  { source: "project", revision: "d".repeat(40) }
);
pollState = poll.state;
poll = nextNativeBuildPoll(pollState, "completed");
assert.equal(poll.action, "terminal_refresh", "active-to-terminal schedules one final refresh");
pollState = poll.state;
poll = nextNativeBuildPoll(pollState, "completed");
assert.equal(poll.action, "stop", "the terminal refresh is performed only once");

const queuedPolls: Array<() => Promise<void>> = [];
const observedPollStates: string[] = [];
const pollSnapshots = [
  { runState: "running" as const },
  { runState: "completed" as const },
  { runState: "completed" as const },
];
const attachmentPoller = createNativeBuildAttachmentPoller({
  refresh: async () => pollSnapshots.shift()!,
  apply: (snapshot) => observedPollStates.push(snapshot.runState),
  schedule: (callback) => {
    queuedPolls.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
await attachmentPoller.start();
assert.equal(queuedPolls.length, 1);
await queuedPolls.shift()!();
assert.equal(queuedPolls.length, 1, "terminal transition queues one final reconciliation");
await queuedPolls.shift()!();
assert.deepEqual(observedPollStates, ["running", "completed", "completed"]);
assert.equal(queuedPolls.length, 0, "polling stops after the final terminal refresh");

let releaseStale!: (snapshot: { runState: "running" }) => void;
const staleSnapshot = new Promise<{ runState: "running" }>((resolve) => {
  releaseStale = resolve;
});
let staleApplyCount = 0;
const stalePoller = createNativeBuildAttachmentPoller({
  refresh: async () => await staleSnapshot,
  apply: () => { staleApplyCount += 1; },
  schedule: () => 1,
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
const staleStart = stalePoller.start();
stalePoller.cancel();
releaseStale({ runState: "running" });
await staleStart;
assert.equal(staleApplyCount, 0, "cancelled old-run responses cannot overwrite a newer attachment");

const attachmentRetryQueue: Array<() => Promise<void>> = [];
let resolutionAttempts = 0;
let fetchAttempts = 0;
const refreshAfterFailure = createNativeBuildAttachmentRefresh({
  savedRunId: "stale-saved-run",
  resolveRunId: async () => {
    resolutionAttempts += 1;
    if (resolutionAttempts === 1) throw new Error("runner temporarily unavailable");
    return "run_recovered";
  },
  load: async (runId) => {
    fetchAttempts += 1;
    if (fetchAttempts === 1) throw new Error("snapshot temporarily unavailable");
    return { runState: "completed" as const, marker: runId };
  },
});
const recoveredSnapshots: string[] = [];
const retryingAttachmentPoller = createNativeBuildAttachmentPoller({
  refresh: refreshAfterFailure,
  apply: (snapshot) => recoveredSnapshots.push(snapshot.marker),
  schedule: (callback) => {
    attachmentRetryQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
await retryingAttachmentPoller.start();
assert.equal(attachmentRetryQueue.length, 1, "initial resolution failure schedules a retry");
await attachmentRetryQueue.shift()!();
assert.equal(attachmentRetryQueue.length, 1, "initial snapshot failure also schedules a retry");
await attachmentRetryQueue.shift()!();
assert.deepEqual(recoveredSnapshots, ["run_recovered"]);
assert.equal(attachmentRetryQueue.length, 0, "terminal recovery stops cleanly after attachment");

const stableControllerQueue: Array<() => Promise<void>> = [];
let authoritativeRunId = "run_stable_a";
let stableLoads = 0;
const stableApplies: string[] = [];
const stableController = createNativeBuildAttachmentController({
  initialSavedRunId: authoritativeRunId,
  resolveRunId: async () => authoritativeRunId,
  load: async (runId) => {
    stableLoads += 1;
    return { runState: "paused" as const, marker: runId };
  },
  apply: (snapshot) => stableApplies.push(snapshot.marker),
  schedule: (callback) => {
    stableControllerQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
await stableController.start();
assert.deepEqual(stableApplies, ["run_stable_a"]);
assert.equal(stableLoads, 1);
assert.equal(stableControllerQueue.length, 1, "paused controllers keep lightweight discovery alive");
await stableControllerQueue.shift()!();
assert.deepEqual(stableApplies, ["run_stable_a"], "unchanged paused metadata does not reconcile twice");
assert.equal(stableLoads, 1, "unchanged paused metadata does not reload snapshots or files");
authoritativeRunId = "run_stable_b";
await stableControllerQueue.shift()!();
assert.deepEqual(stableApplies, ["run_stable_a", "run_stable_b"]);
assert.equal(stableLoads, 2, "a run switch loads the new run exactly once");
await stableControllerQueue.shift()!();
assert.deepEqual(stableApplies, ["run_stable_a", "run_stable_b"]);
assert.equal(stableLoads, 2, "the switched paused run is not fetched twice");
stableController.wake();
await stableControllerQueue.shift()!();
assert.deepEqual(
  stableApplies,
  ["run_stable_a", "run_stable_b", "run_stable_b"],
  "an explicit same-run Resume wakes the stable controller without recreating it"
);
assert.equal(stableLoads, 3);
stableController.cancel();

const probeQueue: Array<() => Promise<void>> = [];
let probeKey = "paused:10";
let probeRunState: "paused" | "running" = "paused";
let probeLoads = 0;
const probeController = createNativeBuildAttachmentController({
  initialSavedRunId: "run_probe",
  resolveRunId: async () => "run_probe",
  load: async () => {
    probeLoads += 1;
    return { runState: probeRunState };
  },
  apply: () => undefined,
  schedule: (callback) => {
    probeQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
  probe: async () => probeKey,
});
await probeController.start();
assert.equal(probeLoads, 1);
await probeQueue.shift()!();
assert.equal(probeLoads, 1, "an unchanged paused probe does not reload");
probeKey = "running:11";
probeRunState = "running";
await probeQueue.shift()!();
assert.equal(probeLoads, 2, "an external resume of a paused run is picked up without a page reload");
await probeQueue.shift()!();
assert.equal(probeLoads, 3, "an active run keeps polling");
probeController.cancel();

const wakeRaceQueue: Array<() => Promise<void>> = [];
let releaseOldResolution!: (runId: string) => void;
const oldResolution = new Promise<string>((resolve) => { releaseOldResolution = resolve; });
let resolveAttempt = 0;
const wakeRaceApplies: string[] = [];
const wakeRaceController = createNativeBuildAttachmentController({
  initialSavedRunId: "run_old",
  resolveRunId: async () => ++resolveAttempt === 1 ? await oldResolution : "run_new",
  load: async (runId) => ({ runState: "paused" as const, marker: runId }),
  apply: (snapshot) => wakeRaceApplies.push(snapshot.marker),
  schedule: (callback) => {
    wakeRaceQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
const oldStart = wakeRaceController.start();
wakeRaceController.wake();
await wakeRaceQueue.shift()!();
releaseOldResolution("run_old");
await oldStart;
assert.deepEqual(
  wakeRaceApplies,
  ["run_new"],
  "an in-flight pre-wake response cannot overwrite the resumed controller"
);
wakeRaceController.cancel();

const staleErrorQueue: Array<() => Promise<void>> = [];
let rejectStaleResolution!: (error: Error) => void;
const staleResolutionFailure = new Promise<string>((_, reject) => {
  rejectStaleResolution = reject;
});
let staleErrorAttempt = 0;
const staleErrors: string[] = [];
const staleErrorApplies: string[] = [];
const staleErrorController = createNativeBuildAttachmentController({
  initialSavedRunId: "run_error_old",
  resolveRunId: async () => ++staleErrorAttempt === 1
    ? await staleResolutionFailure
    : "run_error_new",
  load: async (runId) => ({ runState: "paused" as const, marker: runId }),
  apply: (snapshot) => staleErrorApplies.push(snapshot.marker),
  onError: (error) => staleErrors.push(String(error)),
  schedule: (callback) => {
    staleErrorQueue.push(callback);
    return callback;
  },
  cancelScheduled: () => undefined,
  intervalMs: 1,
});
const staleErrorStart = staleErrorController.start();
staleErrorController.wake();
await staleErrorQueue.shift()!();
rejectStaleResolution(new Error("stale discovery failed"));
await staleErrorStart;
assert.deepEqual(staleErrors, [], "a stale pre-Resume rejection is not reported");
assert.deepEqual(staleErrorApplies, ["run_error_new"]);
assert.equal(staleErrorQueue.length, 1, "the stale rejection does not schedule a duplicate loop");
staleErrorController.cancel();

const discussionClientSource = readFileSync(
  new URL("../app/discussion/discussion-client.tsx", import.meta.url),
  "utf8"
);
assert.match(
  discussionClientSource,
  /useEffect\(\(\) => \{[\s\S]*?createNativeBuildAttachmentController[\s\S]*?\}, \[nativeAttachmentControllerKey\]\);/,
  "the component owns one stable native attachment controller keyed only by discussion/runner configuration"
);
assert.deepEqual(
  nativeBuildUsageWindow({
    scopeId: "run_1",
    reservations: {},
    activeSegments: {},
    effective: {
      modelCalls: 9,
      toolCalls: 27,
      inputTokens: 12_000,
      outputTokens: 3_000,
      estimatedCostMicros: 125_000,
      activeMs: 45_000,
      artifactBytes: 1_024,
    },
    lastSequence: 42,
  }, "2026-07-12T00:00:00.000Z"),
  {
    startedAt: "2026-07-12T00:00:00.000Z",
    elapsedMs: 45_000,
    estimatedUsd: 0.125,
    unknownPricedModelIds: [],
    models: [{
      modelId: "runner-v2:aggregate",
      modelName: "Runner V2 models (legacy aggregate)",
      providerId: "runner-v2",
      roles: [],
      calls: 9,
      inputTokens: 12_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 3_000,
      totalTokens: 15_000,
      estimatedUsd: null,
      priced: false,
      usageQuality: "estimated",
      costBasis: "unknown",
      lastUsedAt: null,
      usageOrigin: "legacy_aggregate",
    }],
  }
);

assert.deepEqual(
  nativeBuildUsageWindow({
    scopeId: "run_2",
    reservations: {},
    activeSegments: {},
    effective: {
      modelCalls: 1,
      toolCalls: 0,
      inputTokens: 20,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 3,
      outputTokens: 7,
      estimatedCostMicros: 10_000,
      activeMs: 100,
      artifactBytes: 0,
    },
    models: [{
      runtimeId: "architect-runtime",
      providerId: "provider-a",
      modelId: "model-a",
      roles: ["architect"],
      status: "healthy",
      calls: 1,
      inputTokens: 20,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 3,
      outputTokens: 7,
      totalTokens: 27,
      estimatedCostMicros: null,
      costBasis: "account_not_metered",
      usageQuality: "reported",
      lastUsedAt: "2026-07-12T01:02:03.000Z",
    }],
    lastSequence: 2,
  }, "2026-07-12T00:00:00.000Z"),
  {
    startedAt: "2026-07-12T00:00:00.000Z",
    elapsedMs: 100,
    estimatedUsd: 0.01,
    unknownPricedModelIds: [],
    models: [{
      runtimeId: "architect-runtime",
      modelId: "model-a",
      modelName: "model-a",
      providerId: "provider-a",
      roles: ["architect"],
      status: "healthy",
      calls: 1,
      inputTokens: 20,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 3,
      outputTokens: 7,
      totalTokens: 27,
      estimatedUsd: null,
      priced: false,
      usageQuality: "reported",
      costBasis: "account_not_metered",
      lastUsedAt: "2026-07-12T01:02:03.000Z",
      usageOrigin: "native",
    }],
  }
);

const pricedWithUnusedRows = nativeBuildUsageWindow({
  scopeId: "run_3",
  reservations: {},
  activeSegments: {},
  effective: {
    modelCalls: 1,
    toolCalls: 0,
    inputTokens: 20,
    outputTokens: 7,
    estimatedCostMicros: 10_000,
    activeMs: 100,
    artifactBytes: 0,
  },
  models: [
    {
      runtimeId: "used-priced",
      providerId: "provider-a",
      modelId: "model-priced",
      roles: ["architect"],
      status: "healthy",
      calls: 1,
      inputTokens: 20,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 7,
      totalTokens: 27,
      estimatedCostMicros: 10_000,
      costBasis: "api_estimate",
      usageQuality: "reported",
      lastUsedAt: "2026-07-12T01:02:03.000Z",
    },
    {
      runtimeId: "unused-account",
      providerId: "provider-b",
      modelId: "model-account",
      roles: ["worker"],
      status: "unused",
      calls: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostMicros: null,
      costBasis: "account_not_metered",
      usageQuality: "none",
      lastUsedAt: null,
    },
    {
      runtimeId: "unused-unknown",
      providerId: "provider-c",
      modelId: "model-unused-unknown",
      roles: ["worker"],
      status: "unused",
      calls: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostMicros: null,
      costBasis: "unknown",
      usageQuality: "none",
      lastUsedAt: null,
    },
  ],
  lastSequence: 3,
}, "2026-07-12T00:00:00.000Z");
assert.deepEqual(pricedWithUnusedRows.unknownPricedModelIds, []);

const usedUnknownApi = nativeBuildUsageWindow({
  scopeId: "run_4",
  reservations: {},
  activeSegments: {},
  effective: {
    modelCalls: 1,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostMicros: 0,
    activeMs: 100,
    artifactBytes: 0,
  },
  models: [{
    runtimeId: "used-unknown",
    providerId: "provider-d",
    modelId: "model-unknown",
    roles: ["architect"],
    status: "healthy",
    calls: 1,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostMicros: null,
    costBasis: "unknown",
    usageQuality: "mixed",
    lastUsedAt: "2026-07-12T01:02:03.000Z",
  }],
  lastSequence: 4,
}, "2026-07-12T00:00:00.000Z");
assert.deepEqual(usedUnknownApi.unknownPricedModelIds, ["model-unknown"]);

const tokensOnlyUnknownApi = nativeBuildUsageWindow({
  scopeId: "run_5",
  reservations: {},
  activeSegments: {},
  effective: {
    modelCalls: 1,
    toolCalls: 0,
    inputTokens: 21,
    outputTokens: 7,
    estimatedCostMicros: 10_000,
    activeMs: 100,
    artifactBytes: 0,
  },
  models: [
    {
      runtimeId: "used-priced",
      providerId: "provider-a",
      modelId: "model-priced",
      roles: ["architect"],
      status: "healthy",
      calls: 1,
      inputTokens: 20,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 7,
      totalTokens: 27,
      estimatedCostMicros: 10_000,
      costBasis: "api_estimate",
      usageQuality: "reported",
      lastUsedAt: "2026-07-12T01:02:03.000Z",
    },
    {
      runtimeId: "tokens-only-unknown",
      providerId: "provider-e",
      modelId: "model-tokens-only",
      roles: ["worker"],
      status: "unused",
      calls: 0,
      inputTokens: 1,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      totalTokens: 1,
      estimatedCostMicros: null,
      costBasis: "unknown",
      usageQuality: "mixed",
      lastUsedAt: null,
    },
  ],
  lastSequence: 5,
}, "2026-07-12T00:00:00.000Z");
assert.deepEqual(
  tokensOnlyUnknownApi.unknownPricedModelIds,
  ["model-tokens-only"]
);

// A runner error pause names what failed instead of a bare reason code.
assert.deepEqual(
  nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "autonomous_pump_error", detail: "Canonical checkout revision changed after verification workspace creation." },
  } as never),
  {
    waitingForOwner: false,
    title: "Paused: the runner hit an error",
    detail: "Canonical checkout revision changed after verification workspace creation. Resume retries from the saved checkpoint.",
  }
);

// A worker stop the Runner could not prove pauses the run with the task's folder kept; the dock
// says so in plain words, not as the reason code, and Resume retries the stop.
{
  const pause = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "process_stop_unproven:task-7", taskId: "task-7", detail: "Managed process stop not proven: Shared managed cleanup did not prove release." },
    tasks: { "task-7": { objective: "Add the login form" } },
  } as never);
  assert.equal(pause?.waitingForOwner, false, "Resume stays available: it retries the stop");
  assert.equal(pause?.title, "Paused: a worker's processes could not be proven stopped");
  assert.match(pause!.detail, /^The whole Build is paused\./, "it says the whole run waits, not just the task");
  assert.match(pause!.detail, /worker on "Add the login form"/, "it names the task by its title");
  assert.doesNotMatch(pause!.detail, /task-7/);
  assert.match(pause!.detail, /Resume tries the stop again/);
  assert.match(pause!.detail, /What failed: Managed process stop not proven: Shared managed cleanup did not prove release\./);
  assert.doesNotMatch(pause!.detail, /process_stop_unproven|process stop unproven/);
  const untitled = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "process_stop_unproven:task-8", taskId: "task-8" },
  } as never);
  assert.match(untitled!.detail, /worker on task task-8 started/, "without a title it falls back to the id");
  const unrecorded = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "process_stop_unrecorded:task-7", taskId: "task-7", detail: "The Runner could not save the record that this worker's stop is unproven." },
    tasks: { "task-7": { objective: "Add the login form" } },
  } as never);
  assert.equal(unrecorded?.title, "Paused: restart the runner to retry a worker's stop");
  assert.equal(unrecorded?.waitingForOwner, false, "Resume stays available after the restart");
  assert.match(unrecorded!.detail, /Restart the runner, then press Resume/);
  assert.doesNotMatch(unrecorded!.detail, /Resume tries the stop again/, "the text and the action agree");
  const outcome = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "process_stop_outcome_unrecorded:task-7", taskId: "task-7", detail: "store busy" },
    tasks: { "task-7": { objective: "Add the login form" } },
  } as never);
  assert.equal(outcome?.title, "Paused: a worker's result could not be saved");
  assert.match(outcome!.detail, /"Add the login form" has stopped/);
  assert.match(outcome!.detail, /What failed: store busy Resume tries to save it again\./);
  assert.doesNotMatch(outcome!.detail, /could not be proven stopped|tries the stop again/);
}

// CLI workers (CW9): the two CLI pauses get their own text, the exact words of the plan's CW9 row, and both
// leave Resume available (waitingForOwner: false).
{
  const collect = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "cli_collect_pending:task-7", taskId: "task-7" },
    tasks: { "task-7": { objective: "Add the login form" } },
  } as never);
  assert.equal(collect?.waitingForOwner, false, "Resume collects, so it stays available");
  assert.equal(
    `${collect?.title}. ${collect?.detail}`,
    "Paused: a CLI worker's finished work is ready to collect. Its programs are now stopped; Resume collects what the CLI did on \"Add the login form\".",
  );
  assert.doesNotMatch(collect!.detail, /cli_collect_pending|task-7/);
  const untitled = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "cli_collect_pending:task-9" },
  } as never);
  assert.equal(untitled?.detail, "Its programs are now stopped; Resume collects what the CLI did on task task-9.");

  const launch = nativeBuildPauseDescription({
    status: "paused",
    pauseReason: { reason: "process_launch_unproven_repeated:windows_batch_argv_unverified" },
  } as never);
  assert.equal(launch?.waitingForOwner, false, "Resume tries the launch again");
  assert.equal(
    `${launch?.title}. ${launch?.detail}`,
    "Paused: the Runner could not start a CLI worker again. Windows can't safely start this CLI's .cmd launcher: point Settings > CLI workers at the CLI's .exe and press Test. Then press Resume, or take the CLI worker out of the crew.",
  );
  // The owner gets a next step, never the raw code, for every code the Runner names; an unknown one keeps its code.
  for (const code of ["cli_worker_platform_refused", "cli_worker_root_refused", "job_containment_unverified", "cli_executable_unknown", "cli_launch_argv_unsafe"]) {
    const paused = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: `process_launch_unproven_repeated:${code}` } } as never);
    assert.doesNotMatch(paused!.detail, new RegExp(code), code);
    assert.match(paused!.detail, /Then press Resume/, code);
  }
  const other = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: "process_launch_unproven_repeated:owned_fence_unavailable" } } as never);
  assert.match(other!.detail, /Starting the CLI failed \(owned_fence_unavailable\)/);
  assert.doesNotMatch(`${launch?.title}`, /twice in a row/, "the Runner pauses after any earlier launch failure in the run");
  // Neither falls through to the generic "Reason: …" text, and neither is the worker-stop text.
  for (const pause of [collect, untitled, launch]) {
    assert.doesNotMatch(pause!.detail, /^Reason:|could not be proven stopped/);
  }
}

// CLI workers (CW6, CW7): the two pauses that wait for a second Resume after a proven stop, like cli_collect_pending;
// both keep Resume available and say what the next Resume does.
{
  const tasks = { "task-3": { objective: "Fix the search box" } };
  const reruns = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: "cli_reruns_pending:task-3", taskId: "task-3" }, tasks } as never);
  assert.equal(reruns?.waitingForOwner, false, "Resume re-runs the checks");
  assert.equal(
    `${reruns?.title}. ${reruns?.detail}`,
    "Paused: the Runner's checks of a CLI worker's work are ready to run again. A program from the Runner's re-run of the checks on \"Fix the search box\" is now proven stopped. Resume restores the files the CLI left and runs those checks again; it does not start the CLI.",
  );
  const handoff = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: "worker_handoff_stop_pending:task-3", taskId: "task-3" }, tasks } as never);
  assert.equal(handoff?.waitingForOwner, false, "Resume starts the CLI");
  assert.equal(
    `${handoff?.title}. ${handoff?.detail}`,
    "Paused: a CLI worker is ready to take over a task. The worker that was on \"Fix the search box\" is now proven stopped. Resume starts the CLI worker it was handed to, on the same attempt.",
  );
  const untitled = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: "worker_handoff_stop_pending:task-8" } } as never);
  assert.match(untitled!.detail, /on task task-8 is now proven stopped/);
  // #238: a cancel while the prompt was going in pauses the run with worker_cancelled.
  const cancelled = nativeBuildPauseDescription({ status: "paused", pauseReason: { reason: "worker_cancelled" } } as never);
  assert.equal(cancelled?.waitingForOwner, false);
  assert.equal(
    `${cancelled?.title}. ${cancelled?.detail}`,
    "Paused: a worker was stopped before it finished. A worker's attempt was cancelled while it ran, so nothing it was doing was collected. Resume continues the Build, and the task runs again.",
  );
  for (const pause of [reruns, handoff, untitled, cancelled]) {
    assert.doesNotMatch(pause!.detail, /^Reason:|could not be proven stopped|cli_reruns_pending|worker_handoff_stop_pending|worker_cancelled/);
  }
}

// CLI workers (#238, CW5): a task's CLI failure reason in words; any other reason is shown as it is.
{
  assert.equal(
    cliTaskFailureText("cli_stdin_undelivered: the managed stdin write did not finish within its bound."),
    "The task never reached the CLI worker: the Runner could not finish writing its prompt (the managed stdin write did not finish within its bound). Its programs were stopped and nothing was collected; the CLI's health is unchanged.",
  );
  assert.equal(
    cliTaskFailureText("cli_attempt_deadline: Codex CLI did not finish within its time limit for one attempt (its prompt was still being delivered)."),
    "Codex CLI did not finish within its time limit for one attempt (its prompt was still being delivered). Nothing was collected. If the task needs longer, raise its time limit per attempt in Settings > CLI workers.",
  );
  assert.equal(
    cliTaskFailureText("cli_attempt_deadline: Claude Code reached its time limit for one attempt before its fix round."),
    "Claude Code reached its time limit for one attempt before its fix round. Nothing was collected. If the task needs longer, raise its time limit per attempt in Settings > CLI workers.",
  );
  assert.equal(
    cliTaskFailureText("process_launch_unproven:cli_executable_unknown"),
    "The Runner could not start the CLI worker. AI Board could not tell which program to start: set the CLI's program path in Settings > CLI workers and press Test.",
  );
  assert.equal(cliTaskFailureText("cli_checks_failing: npm test still fails"), "cli_checks_failing: npm test still fails");
  assert.equal(cliTaskFailureText(undefined), undefined);
  assert.match(readFileSync("app/discussion/discussion-client.tsx", "utf8"), /failureReason: cliTaskFailureText\(native\?\.failureReason\)/, "the task view shows the words");
}

// Tunnel run: four never-closed verifier sessions and a waiting Architect were all shown as
// "Working…". Only an open model or tool segment means a session is working now.
{
  const run = "native-run";
  const budget = { activeSegments: {
    [`active:model:architect:${run}:126`]: { segmentId: "x", startedAt: "t", durationMs: 1951 },
    [`active:tool:delivery:${run}:old:call_a`]: { segmentId: "x", startedAt: "t", durationMs: 40 },
    [`active:model:verifier:${run}:gem:3`]: { segmentId: "x", startedAt: "t" },
    [`active:tool:worker:${run}:w1:call_b`]: { segmentId: "x", startedAt: "t" },
    [`active:model:architect:${run}:sub:1`]: { segmentId: "x", startedAt: "t" },
  } } as unknown as Parameters<typeof nativeSessionIsWorking>[0];
  assert.equal(nativeSessionIsWorking(budget, `architect:${run}`), false, "a waiting Architect with only closed calls is not working");
  assert.equal(nativeSessionIsWorking(budget, `delivery:${run}:old`), false, "an abandoned review session is not working");
  assert.equal(nativeSessionIsWorking(budget, `verifier:${run}:gem`), true, "an open model call is working");
  assert.equal(nativeSessionIsWorking(budget, `worker:${run}:w1`), true, "an open tool call is working");
  assert.equal(nativeSessionIsWorking(budget, `architect:${run}:sub`), true);
  assert.equal(nativeSessionIsWorking(null, `verifier:${run}:gem`), false);
}

// Tunnel run: both ChatGPT models were offered as verifiers right after a usage limit, and the
// router skips a cooling provider, so choosing one only brought the same card back.
{
  const now = Date.UTC(2026, 9, 25, 17, 0);
  const projection = { runtime: { providerHealth: {
    chatgpt: { providerId: "chatgpt", status: "cooldown", consecutiveFailures: 1, updatedAt: now - 60_000, failureKind: "usage_limit", cooldownUntil: now + 3_540_000 },
    google: { providerId: "google", status: "healthy", consecutiveFailures: 0, updatedAt: now },
    deepseek: { providerId: "deepseek", status: "cooldown", consecutiveFailures: 1, updatedAt: now - 7_200_000, failureKind: "rate_limit", cooldownUntil: now - 1 },
  } } } as unknown as Parameters<typeof verifierCandidateCooldown>[0];
  assert.deepEqual(verifierCandidateCooldown(projection, "chatgpt:gpt-6.1-sol", now), { until: now + 3_540_000, failureKind: "usage_limit" });
  assert.deepEqual(verifierCandidateCooldown(projection, "chatgpt:gpt-6-luna", now), { until: now + 3_540_000, failureKind: "usage_limit" });
  assert.equal(verifierCandidateCooldown(projection, "google:gemini-4-argon", now), null, "a healthy provider is selectable");
  assert.equal(verifierCandidateCooldown(projection, "deepseek:deepseek-flash", now), null, "an expired cooldown is selectable again");
  assert.equal(verifierCandidateCooldown(projection, "openai:gpt-6", now), null, "a provider with no recorded health is selectable");
  assert.equal(verifierCandidateCooldown(null, "chatgpt:gpt-6.1-sol", now), null);
}

console.log("PASS Build live discussion state");
