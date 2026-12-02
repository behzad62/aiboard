import type { ApprovedSourceInputV1 } from "../../runner-v2/src/planning-control-contracts.js";
import type { TaskDecompositionObservability } from "../../runner-v2/src/task-decomposition-contracts.js";
import type { PlanningFindingEvidence } from "../../runner-v2/src/planning-finding-evidence.js";
import type { ExplicitStartRequestV1, PlanningReadinessSnapshot, PlanningExportDocument, SourceAmendmentImpactV1 } from "../../runner-v2/src/planning-control-contracts.js";
export type { ApprovedSourceInputV1, ExplicitStartRequestV1, PlanningReadinessSnapshot, PlanningExportDocument };

export interface NativeSourceAmendmentInput extends ApprovedSourceInputV1 {
  predecessorManifestId: string;
  predecessorArtifactDigest: string;
  amendmentId: string;
  rationale: string;
  impact: SourceAmendmentImpactV1;
  idempotencyKey: string;
}

import type { BuildRunPolicy } from "../db/schema.js";

export const DEFAULT_RUNNER_V2_URL = "http://127.0.0.1:8787";

export interface NativeRunnerConnection {
  /** "launcher" tokens are tab-scoped session credentials and must never be persisted. */
  source?: "manual" | "launcher";
  url: string;
  token: string;
}

export interface NativeToolBenchSnapshot {
  sessionId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  reason: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: { status: string; reason?: string; error?: string; errorCode?: string; turns: number };
  usage?: NativeBuildUsageProjection;
  /** Tool names offered to the model (older Runners omit it). */
  availableTools?: string[];
  tools: Array<{ sequence: number; sessionId: string; callId: string; toolName: string; status: "started" | "completed"; occurredAt: string; isError?: boolean; errorCode?: string }>;
  evidence: NativeBuildObservability["evidence"];
  toolEvidence: { runId: string; tools: Array<{ sequence: number; callId: string; toolName: string; isError: boolean; errorCode?: string; input: NativeToolEvidenceInput; outputText: string }> };
}
/** Recorded call facts for hidden qualification; `offset`/`continued` come from newer Runners. */
export interface NativeToolEvidenceInput {
  path?: string;
  startLine?: number;
  endLine?: number;
  editCount?: number;
  offset?: number;
  continued?: boolean;
}
export interface NativeToolBenchSessionInput {
  sessionId: string;
  runtimeId: string;
  prompt: string;
  allowedCommands: string[];
  hiddenPaths: string[];
  protectedPaths: string[];
  editablePaths: string[];
  budget: { maxInputTokens?: number; maxOutputTokens?: number; maxModelCalls?: number; maxToolCalls?: number; maxEstimatedCostMicros?: number };
  maxWallClockMs: number;
  browser?: boolean;
  skills?: boolean;
}

export function startNativeToolBenchSession(connection: NativeRunnerConnection, input: NativeToolBenchSessionInput, signal?: AbortSignal): Promise<NativeToolBenchSnapshot> {
  return request(connection, "/v2/toolbench-sessions", { method: "POST", body: JSON.stringify(input), signal }, fetch);
}
export function getNativeToolBenchSession(connection: NativeRunnerConnection, sessionId: string, signal?: AbortSignal): Promise<NativeToolBenchSnapshot> {
  return request(connection, `/v2/toolbench-sessions/${encodeURIComponent(sessionId)}`, { method: "GET", signal }, fetch);
}
export function stopNativeToolBenchSession(connection: NativeRunnerConnection, sessionId: string, signal?: AbortSignal): Promise<NativeToolBenchSnapshot> {
  return request(connection, `/v2/toolbench-sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST", body: "{}", signal }, fetch);
}

export interface NativeRunnerHealth {
  ok: true;
  protocolVersion: 2;
  projectPath: string;
  nodeVersion: string;
  capabilities?: {
    soloToolBench?: boolean;
    extensions?: boolean;
    chatSessions?: boolean;
    home?: boolean;
    modelProxy?: boolean;
    secretlessProviderConfigs?: boolean;
    /** VF7b: `/v2/browser` and `POST /v2/browser/install` (Settings > Tools). */
    browserInstall?: boolean;
    /** CW3: `GET /v2/cli-workers` and `POST /v2/cli-workers/<id>/test`. */
    cliWorkerChecks?: boolean;
  };
  catalogVersion?: string;
}

/** VF7b: the browsers the Playwright CLI can use on the Runner's machine, and the owner's install. */
export interface NativeBrowserInstallState {
  status: "idle" | "running" | "succeeded" | "failed";
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  output: string[];
  browsers: { id: string; installed: boolean; path?: string }[];
  linuxLibraries?: { note: string; command: string };
}

export async function getNativeBrowserInstall(connection: NativeRunnerConnection, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBrowserInstallState> {
  return await request(connection, "/v2/browser", { signal }, fetchImpl);
}

/** Only the owner's button calls this: a Build never downloads a browser (VD-4). */
export async function startNativeBrowserInstall(connection: NativeRunnerConnection, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBrowserInstallState> {
  return await request(connection, "/v2/browser/install", { method: "POST", body: "{}", signal }, fetchImpl);
}

export interface NativeProviderConfig {
  runtimeId: string;
  providerId: string;
  modelId: string;
  displayName?: string;
  billingBasis: "account_not_metered" | "api_priced" | "unknown";
  /** "cli": a CLI worker (Codex CLI, Claude Code, agy), which signs in with its own login (CLI workers plan §3.1). */
  transport: "account-runner" | "openai-compatible" | "anthropic" | "google" | "cli";
  baseUrl?: string;
  /**
   * Absent on every web push since HM4a: home-backed configs name
   * `secretSource: "home"`, and account-backed ones carry the peer's token.
   */
  secret?: string;
  /** "home": the Runner fills the key, base URL and transport from the AIBoard home (HM3). */
  secretSource?: "home";
  runnerToken?: string;
  capabilities: string[];
  inputCapabilities?: {
    image: boolean;
    document: boolean;
    audio: boolean;
    video: boolean;
  };
  priority: number;
  reasoningEffort?: string;
  /** Only for `transport: "cli"`: the effort passed to the CLI. */
  cli?: { reasoningEffort?: string };
  protocol?: "chat-completions" | "responses";
  inputCostMicrosPerMillion?: number;
  outputCostMicrosPerMillion?: number;
  cachedInputCostMicrosPerMillion?: number;
  cacheWriteInputCostMicrosPerMillion?: number;
  /** The model's context window; the runner sizes each agent's working set from it. */
  contextWindowTokens?: number;
  /** Per-response generation limit, independent of the run's cumulative budget. */
  maxOutputTokens?: number;
}

export interface NativePermissionRequest {
  requestId: string;
  runId: string;
  sessionId: string;
  callId: string;
  toolName: string;
  actor: { role: "architect" | "worker" | "subagent" | "verifier"; id: string };
  permissionProfile: "guarded" | "project" | "full";
  access: { capability: string; external?: boolean; destructive?: boolean; credentialChange?: boolean };
  outsideWorkspace: boolean;
  status: "pending" | "approved" | "denied";
  occurredAt: string;
}

export interface CreateNativeBuildInput {
  runId: string;
  projectPath: string;
  permissionProfile: "guarded" | "project" | "full";
  idempotencyKey: string;
  build: {
    planningPolicy?: { version: 1 };
    specCopy?: boolean;
    answerReview?: boolean;
    handoffFiles?: "commit" | "export_only";
    approvedSource?: ApprovedSourceInputV1;
    projectId: string;
    objective: string;
    architectRuntimeId: string;
    workerRuntimeIds: string[];
    verifierRuntimeIds: string[];
    /** The owner's Reviewer; preferred for every verifier role, the other verifiers are its fallback. */
    reviewerRuntimeId?: string;
    alwaysRequireIndependentVerifier: boolean;
    maxConcurrency: number;
    runPolicy: BuildRunPolicy;
    budgetLimits: {
      maxEstimatedCostMicros?: number;
      maxActiveMs?: number;
    };
    benchmark?: {
      attemptId: string;
      allowedCommands: string[];
      hiddenPaths: string[];
      protectedPaths: string[];
    };
  };
}

export interface NativeBuildTask {
  id: string;
  objective: string;
  dependencies: string[];
  status: string;
  requiredCapabilities: string[];
  acceptanceCriteria?: NativeAcceptanceCriterion[];
  acceptanceCriteriaVersion?: number;
  criterionEvidenceLinks?: NativeCriterionEvidenceLink[];
  attempt: number;
  assignedWorkerId?: string;
  changeSetId?: string;
  failureReason?: string;
  integrationRevision?: string;
  conflictPaths?: string[];
  kind?: "implementation" | "verification_repair" | "final_verification";
  generationId?: string;
  targetRevision?: string;
  verificationRepair?: NativeVerificationRepairProvenance;
  verifierRepair?: {
    sourceReviewId: string;
    targetRevision: string;
    criteria: Array<{ taskId: string; criterionId: string }>;
    evidenceIds: string[];
  };
}

export type NativeFinalVerificationCategory = "build" | "tests" | "runtime_smoke" | "browser";
export type NativeFinalVerificationDiagnosticValue =
  | null | boolean | number | string
  | NativeFinalVerificationDiagnosticValue[]
  | { [key: string]: NativeFinalVerificationDiagnosticValue };

export interface NativeVerificationRepairProvenance {
  sourceGenerationId: string;
  finalVerificationTaskId: string;
  targetRevision: string;
  /** A pre-VF3 run's failed categories; empty on a v2 run, which names `checkIds`. */
  categories: NativeFinalVerificationCategory[];
  /** VF3: the failed v2 checks this repair covers. */
  checkIds?: string[];
  evidenceIds: string[];
  source:
    | { type: "semantic_review"; submissionId: string; reviewId: string }
    | { type: "mechanical_failure"; failureId: string; issueIds: string[]; factIds: string[] };
}

/** VF8: one item of the handoff snapshot's Not verified section, as the Runner lists it. */
export interface NativeNotVerifiedItem {
  kind: "not_run" | "skipped" | "known_defect" | "override" | "left_to_verify";
  /** What makes the item distinct (a check id, a task and check, a criterion); absent from older Runners. */
  key?: string;
  subject: string;
  detail: string;
}

export interface NativeFinalVerificationObservability {
  canonicalRevision?: string;
  current?: NativeFinalVerificationGenerationObservability;
  /** VF8: the handoff snapshot's Not verified items for the run as it stands. */
  notVerified?: NativeNotVerifiedItem[];
  history: Array<{
    generationId: string;
    taskId: string;
    targetRevision: string;
    revisionStatus: "stale";
    invalidatedByRevision?: string;
    invalidatedByGuidanceId?: string;
  }>;
}

/** Why the Runner did not run a final-verification check: its tool is missing, or (v2) the plan skipped it. */
export type NativeVerificationNotRun =
  | { reason: "tool_missing"; tool: string; detail: string }
  | { reason: "skipped"; detail: string };

/** VF3: one check of a v2 final verification (the Architect's list of checks). */
export interface NativeFinalVerificationCheckObservation {
  checkId: string;
  label: string;
  kind: "build" | "tests" | "start" | "other";
  origin: "detected" | "project" | "architect";
  mandatory: boolean;
  status: "pending" | "passed" | "failed" | "not_run";
  evidenceIds: string[];
  issues: string[];
  notRun?: NativeVerificationNotRun;
  /** VF8: a non-mandatory check that still failed at the repair limit; the Build went on without it. */
  knownDefect?: { reason: string };
}

/** VF8: a non-mandatory final-verification check that still failed at the repair limit. */
export interface NativeVerificationKnownDefect {
  checkId: string;
  label: string;
  reason: string;
  /** `failure`: the check failed when it ran. `review`: the Architect's review asked to repair it. */
  source?: "failure" | "review";
  /** The limit it reached: its kind, identity and counters. */
  limit?: { kind: "issue" | "run_budget" | "task_attempts"; issueId?: string; taskId?: string; used?: number; limit?: number; attempt?: number; attemptLimit?: number };
}

export interface NativeFinalVerificationGenerationObservability {
  generationId: string;
  taskId: string;
  targetRevision: string;
  revisionStatus: "current" | "stale";
  /** A pre-VF3 run's four categories; empty on a v2 run, which lists `checks`. */
  categories: Array<{
    category: NativeFinalVerificationCategory;
    applicability: "required" | "not_applicable";
    rationale?: string;
    repositoryInspection?: { inspectedPaths: string[]; summary: string };
    status: "pending" | "passed" | "failed" | "not_applicable";
    evidenceIds: string[];
    issues: string[];
    /** VF2: the Runner did not run this check because its tool is missing. */
    notRun?: NativeVerificationNotRun;
  }>;
  /** VF3: a v2 run's checks, in plan order then the skipped ones. */
  checks?: NativeFinalVerificationCheckObservation[];
  submission: { status: "pending" | "submitted"; submissionId?: string; green?: boolean };
  mechanicalFailure?: { failureId: string; failedCategories: NativeFinalVerificationCategory[]; failedCheckIds?: string[]; evidenceIds: string[] };
  cleanup: {
    status: "pending" | "started" | "succeeded" | "failed";
    attempt?: number;
    error?: string;
    diagnosticsAvailable: boolean;
    diagnostics?: {
      version: 1;
      kind: "final-verification-diagnostics";
      runId: string;
      generationId: string;
      taskId: string;
      targetRevision: string;
      changedPaths: string[];
      checks: NativeFinalVerificationDiagnosticValue[];
      evidenceReferences: string[];
      logs: string[];
    };
  };
  review: {
    status: "pending" | "requested" | "approved" | "repair_required" | "rejected";
    summary?: string;
    /** VF8: the review asks only for repairs of known defects at the repair limit, so it counts as approval. */
    acceptedWithKnownDefects?: true;
  };
  repairs: Array<{ taskId: string; status: string }>;
  /** VF8: the checks recorded as known defects at the repair limit. */
  knownDefects?: NativeVerificationKnownDefect[];
}

export type NativeAcceptanceContractStatus =
  | "current"
  | "acceptance_contract_upgrade_required"
  | "legacy_completed";

export interface NativeAcceptanceCriterion {
  id: string;
  text: string;
}

export interface NativeCriterionEvidenceLink {
  criterionId: string;
  evidenceId: string;
  artifactHashes: string[];
  taskId?: string;
  attempt?: number;
}

export interface NativeCriterionReviewVerdict {
  criterionId: string;
  verdict: "satisfied" | "unsatisfied";
  rationale: string;
  evidenceIds: string[];
  artifactHashes?: string[];
  acceptedFailures?: Array<{ evidenceId: string; rationale: string }>;
  /** W3: why the Architect's verdict differs from the Runner's prefill; on a satisfied verdict, accepted without Runner evidence. */
  overrideReason?: string;
}

export interface NativeCriterionSubmissionProjection {
  taskId: string;
  attempt: number;
  acceptanceCriteriaVersion?: number;
  changeSetId?: string;
  criterionEvidenceLinks?: NativeCriterionEvidenceLink[];
}

export interface NativeGuidanceProjection {
  requestId: string;
  taskId: string;
  blocking: boolean;
  question: string;
  evidenceSequence: number;
  version: number;
  status: "open" | "answered";
  answer?: string;
  challengeEvidenceSequence?: number;
  challengedVersion?: number;
  challengeReason?: string;
  kind?: "question" | "replan";
  replan?: { reason: string; summary: string; proposedChange: string };
}

export interface NativeReviewProjection {
  taskId: string;
  /** Omitted only for legacy projections that predate attempt binding. */
  attempt?: number;
  /** Omitted only for legacy projections that predate criterion versioning. */
  acceptanceCriteriaVersion?: number;
  status: "requested" | "approved" | "rejected";
  summary?: string;
  evidenceArtifactHashes: string[];
  criterionEvidenceLinks?: NativeCriterionEvidenceLink[];
  criterionVerdicts?: NativeCriterionReviewVerdict[];
}

export interface NativeUserGuidanceProjection {
  guidanceId: string;
  text: string;
  version: number;
  status: "submitted" | "acknowledged";
  /** Omitted only by Runner projections created before durable interruption completion. */
  interruptionStatus?: "pending" | "completed";
  resolution?:
    | { type: "no_plan_change"; rationale: string; evidenceIds: string[] }
    | {
        type: "plan_reconciled";
        rationale: string;
        planReconciliation: {
          revision: number;
          summary: string;
          taskUpdates: NativePlanTaskUpdate[];
          newTasks?: NativePlanNewTask[];
        };
      };
}

export interface NativePlanTaskUpdate {
  taskId: string;
  action: "cancel" | "revise";
  objective?: string;
  dependencies?: string[];
  requiredCapabilities?: string[];
  acceptanceCriteria?: NativeAcceptanceCriterion[];
}

export interface NativePlanNewTask {
  id: string;
  objective: string;
  dependencies: string[];
  requiredCapabilities: string[];
  acceptanceCriteria: NativeAcceptanceCriterion[];
}

export type NativeArchitectQuestionDecisionKind =
  | "authority_decision"
  | "destructive_action"
  | "requirement_conflict"
  | "external_dependency"
  | "control_weakening"
  | "repair_budget_exhausted";

export type NativeArchitectActionReason =
  | { type: "plan_required" }
  | { type: "acceptance_contract_upgrade_required" }
  | { type: "user_guidance_required"; guidanceId: string; version: number }
  | { type: "guidance_required"; requestId: string; taskId: string }
  | { type: "review_required"; taskId: string; changeSetId: string }
  | { type: "integration_approval_required"; taskId: string; changeSetId: string }
  | { type: "completion_decision_required"; runPolicy?: "plan_only" }
  | { type: "final_verification_plan_required"; integrationRevision: string }
  | {
      type: "final_verification_review_required";
      taskId: string;
      generationId: string;
      submissionId: string;
      targetRevision: string;
    }
  | {
      type: "final_verification_repair_plan_required";
      finalVerificationTaskId: string;
      generationId: string;
      targetRevision: string;
      source:
        | { type: "semantic_review"; submissionId: string; reviewId: string }
        | { type: "mechanical_failure"; failureId: string; issueIds: string[]; factIds: string[] };
      failedCategories: string[];
      /** VF3: a v2 run names the failed checks by id. */
      failedCheckIds?: string[];
      evidenceIds: string[];
    }
  | {
      type: "verifier_repair_plan_required";
      reviewId: string;
      targetRevision: string;
      unsatisfiedCriteria: Array<{
        taskId: string;
        criterionId: string;
        rationale: string;
        evidenceIds: string[];
      }>;
    }
  | { type: "task_failure_resolution_required"; taskId: string; attempt: number; failureReason: string }
  | { type: "integration_resolution_required"; taskId: string }
  | {
      type: "plan_critique_resolution_required";
      critiqueId: string;
      planRevision: number;
      blockingFindingIds: string[];
    };

export interface NativeArchitectQuestionProjection {
  questionId: string;
  question: string;
  version: number;
  decisionKind?: NativeArchitectQuestionDecisionKind;
  status: "open" | "answered";
  answer?: string;
  checkpoint?: {
    reason: NativeArchitectActionReason;
    sequence: number;
  };
  resumeStatus?: "pending" | "started" | "consumed" | "superseded";
  resumeStartedSequence?: number;
  resumeConsumedSequence?: number;
  resumeSupersededSequence?: number;
  supersededByGuidanceId?: string;
  supersededRationale?: string;
}

export type NativeBuildRiskReasonCode =
  | "architect_declared_high"
  | "stricter_qualification"
  | "destructive_effect"
  | "credential_effect"
  | "external_write_effect"
  | "integration_conflict"
  | "security_auth_crypto_path"
  | "migration_schema_data_path"
  | "dependency_lockfile"
  | "ci_deployment_infrastructure_path";

export interface NativeBuildRiskAssessmentProjection {
  targetRevision: string;
  input: {
    architectDeclaration: "low" | "high";
    stricterQualification: boolean;
    kernelFacts: {
      destructiveEffects: boolean;
      credentialEffects: boolean;
      externalWriteEffects: boolean;
      integrationConflict: boolean;
      changedPaths: string[];
    };
  };
  assessment: {
    risk: "low" | "high";
    reasons: Array<{ code: NativeBuildRiskReasonCode; evidence: string[] }>;
    normalizedChangedPaths: string[];
  };
  state: "current" | "invalidated" | "superseded";
  assessedAt: string;
  invalidatedByRevision?: string;
  invalidatedByGuidanceId?: string;
}

export interface NativeBuildRiskObservation {
  targetRevision: string;
  state: "current" | "invalidated" | "superseded";
  risk: "low" | "high";
  architectDeclaration: "low" | "high";
  architectRationale?: string;
  architectRiskSource?: "architect" | "legacy_default";
  stricterQualification: boolean;
  kernelFacts: {
    destructiveEffects: boolean;
    credentialEffects: boolean;
    externalWriteEffects: boolean;
    integrationConflict: boolean;
    changedPaths: string[];
  };
  reasons: Array<{ code: NativeBuildRiskReasonCode; evidence: string[] }>;
  normalizedChangedPaths: string[];
  assessedAt: string;
  invalidatedByRevision?: string;
  invalidatedByGuidanceId?: string;
}

export interface NativeVerifierRuntimeBinding {
  runtimeId: string;
  providerId: string;
  modelId: string;
  modelIdentity: string;
  sessionId: string;
}

export interface NativeVerifierReviewProjection {
  reviewId: string;
  targetRevision: string;
  finalVerificationGenerationId: string;
  runtime: NativeVerifierRuntimeBinding;
  excludedModels: Array<{
    source: "architect" | "accepted_change_author";
    runtimeId: string;
    modelIdentity: string;
  }>;
  /** Absent on legacy reviews, which replay as a distinct model. */
  independence?: "distinct_model" | "fresh_context";
  criteria: Array<{ taskId: string; criterionId: string }>;
  status: "requested" | "submitted";
  state: "current" | "invalidated" | "superseded";
  requestedAt: string;
  invalidatedByRevision?: string;
  invalidatedByGuidanceId?: string;
  supersededByReviewId?: string;
  repairTaskIds?: string[];
  twoPass?: boolean;
  baselineRevision?: string;
  expectations?: Array<{
    taskId: string;
    criterionId: string;
    expectedBehaviors: string[];
    edgeCases: string[];
    regressionSurfaces: string[];
    requiredTests: string[];
  }>;
  expectationsSessionId?: string;
  verdict?: {
    reviewId: string;
    targetRevision: string;
    sessionId: string;
    satisfied: boolean;
    criterionVerdicts: Array<{
      taskId: string;
      criterionId: string;
      verdict: "satisfied" | "unsatisfied";
      rationale: string;
      evidenceIds: string[];
      location?: { path: string; lines?: string };
      reproduction?: string[];
    }>;
    submittedAt: string;
  };
}

export interface NativeIndependentVerifierObservability {
  policy?: {
    mode: "risk_based";
    candidateRuntimeIds: string[];
    alwaysRequireIndependentVerifier: boolean;
    twoPass: boolean;
  };
  risk: {
    current?: NativeBuildRiskObservation;
    history: NativeBuildRiskObservation[];
  };
  selection?: {
    requiredSequence?: number;
    status: "required" | "selected";
    reason: string;
    requiredCapabilities: string[];
    candidateRuntimeIds: string[];
    selectedRuntimeId?: string;
  };
  review: {
    current?: NativeVerifierReviewProjection;
    history: NativeVerifierReviewProjection[];
  };
}

export interface NativePlanCritiqueFinding {
  findingId: string;
  severity: "blocking" | "advisory";
  category:
    | "ambiguous_criterion"
    | "untestable_criterion"
    | "missing_dependency"
    | "overlapping_scope"
    | "missing_failure_mode"
    | "unproven_assumption"
    | "oversized_task"
    | "undersized_task"
    | "incoherent_task"
    | "missing_integration_task";
  taskIds: string[];
  criterionIds?: Array<{ taskId: string; criterionId: string }>;
  claim: string;
  evidence: string[];
  blockingEvidence?: PlanningFindingEvidence;
}

export interface NativePlanCritiqueProjection {
  findingEvidencePolicyVersion?: 1;
  critiqueId: string;
  planRevision: number;
  runtime: NativeVerifierRuntimeBinding;
  excludedModels: Array<{
    source: "architect" | "accepted_change_author";
    runtimeId: string;
    modelIdentity: string;
  }>;
  /** Absent on legacy critiques, which replay as a distinct model. */
  independence?: "distinct_model" | "fresh_context";
  status: "requested" | "submitted" | "resolved";
  requestedAt: string;
  submittedAt?: string;
  resolvedAt?: string;
  findings?: NativePlanCritiqueFinding[];
  blockingFindingIds?: string[];
  resolution?: {
    planRevisionAfter: number;
    resolvedBy: "architect" | "runner";
    resolutions: Array<{
      findingId: string;
      resolution: "plan_reconciled" | "rejected";
      rationale: string;
    }>;
  };
  supersededByCritiqueId?: string;
}

export interface NativePlanCritiqueState {
  policy?: { mode: "risk_based" | "always" | "off" };
  risk?: {
    planRevision: number;
    architectDeclaration: "low" | "high";
    stricterQualification: boolean;
    assessment: {
      risk: "low" | "high";
      reasons: Array<{
        code: "architect_declared_high" | "stricter_qualification" | "task_count" | "dependency_fan_in";
        evidence: string[];
      }>;
    };
    assessedAt: string;
  };
  current?: NativePlanCritiqueProjection;
  history: NativePlanCritiqueProjection[];
  skipped?: {
    planRevision: number;
    reason: "policy_off" | "low_plan_risk" | "critic_failed" | "plan_only" | "covered_by_coverage_review";
    skippedAt: string;
  };
}

export interface NativeContextRecordingNote {
  sequence: number;
  purpose: string;
  attempts: number;
  reason: string;
  taskId?: string;
  attempt?: number;
  revision?: string;
  resolution?: {
    sequence: number;
    resolution: "retry" | "proceed_without_manifest" | "abort";
    rationale?: string;
  };
}

export interface NativeContextRecordingState {
  notes: NativeContextRecordingNote[];
  waiver?: {
    sequence: number;
    rationale: string;
  };
}

export function contextRecordingView(
  projection: Pick<NativeBuildProjection, "contextRecording"> | null | undefined,
): {
  purpose: string;
  attempts: number;
  reason: string;
  resolution?: string;
  rationale?: string;
  suspended: boolean;
} | undefined {
  const notes = projection?.contextRecording?.notes;
  if (!notes || notes.length === 0) return undefined;
  const latest = notes[notes.length - 1];
  if (!latest) return undefined;
  return {
    purpose: latest.purpose,
    attempts: latest.attempts,
    reason: latest.reason,
    ...(latest.resolution ? { resolution: latest.resolution.resolution } : {}),
    rationale: latest.resolution?.rationale ?? projection?.contextRecording?.waiver?.rationale,
    suspended: projection?.contextRecording?.waiver !== undefined,
  };
}

/** VF1: one tool of the Runner's inventory (runner-v2/src/verification-inventory.ts). */
export interface NativeEnvironmentInventoryTool {
  name: string;
  status: "found" | "missing" | "unknown";
  path?: string;
  version?: string;
  versionNote?: string;
  note?: string;
  usedBy: string[];
}

export interface NativeEnvironmentInventoryBrowser {
  id: "chrome" | "msedge" | "chromium";
  status: "found" | "missing" | "unknown";
  path?: string;
  version?: string;
  missingLibraries?: string[];
  note?: string;
}

/** VF1: what the Runner recorded about this machine before planning, or on the latest resume. Facts only. */
export interface NativeEnvironmentInventory {
  version: 1;
  trigger: "planning" | "resume";
  platform: string;
  arch: string;
  runnerNode: string;
  revision?: string;
  tools: NativeEnvironmentInventoryTool[];
  toolsOmitted: number;
  browsers: NativeEnvironmentInventoryBrowser[];
  playwrightBrowser: "chrome" | "msedge" | "chromium" | null;
  notes: string[];
  sequence: number;
  recordedAt: string;
}

export interface EnvironmentInventoryView {
  heading: string;
  recordedAt: string;
  tools: Array<{ name: string; status: "found" | "missing" | "unknown"; detail: string; usedBy: string }>;
  omitted?: string;
  browser: string;
  notes: string[];
}

const BROWSER_NAMES: Record<NativeEnvironmentInventoryBrowser["id"], string> = {
  chrome: "Chrome",
  msedge: "Edge",
  chromium: "Playwright's Chromium",
};

/** Run details: the Runner's tool inventory as display rows; undefined for a run recorded before VF1. */
export function environmentInventoryView(
  projection: Pick<NativeBuildProjection, "environmentInventory"> | null | undefined,
): EnvironmentInventoryView | undefined {
  const inventory = projection?.environmentInventory;
  if (!inventory) return undefined;
  const chosen = inventory.browsers.find((browser) => browser.id === inventory.playwrightBrowser);
  const unusable = inventory.browsers.find((browser) => browser.missingLibraries && browser.missingLibraries.length > 0);
  return {
    heading: `${inventory.trigger === "resume" ? "Recorded on resume" : "Recorded before planning"} · ${inventory.platform} ${inventory.arch} · Node ${inventory.runnerNode}`,
    recordedAt: inventory.recordedAt,
    tools: inventory.tools.map((tool) => ({
      name: tool.name,
      status: tool.status,
      detail: tool.status === "found"
        ? tool.version ?? tool.versionNote ?? "found"
        : tool.status === "missing" ? tool.note ?? "not found on PATH" : tool.note ?? "could not be checked",
      usedBy: tool.usedBy.join(", "),
    })),
    ...(inventory.toolsOmitted > 0 ? { omitted: `${inventory.toolsOmitted} more not recorded` } : {}),
    browser: chosen
      ? `${BROWSER_NAMES[chosen.id]}${chosen.version ? ` ${chosen.version}` : ""}`
      : unusable
        ? `None usable: ${BROWSER_NAMES[unusable.id]} is missing ${unusable.missingLibraries!.join(", ")}`
        : "None found",
    notes: [...inventory.notes],
  };
}

export interface NativeBuildProjection {
  /** Read-only mirrors of scheduler authority; no browser-side reducers. */
  planningPolicyVersion?: 1;
  specCopy?: boolean;
  handoffFiles?: "commit" | "export_only";
  projectDocsPolicyVersion?: number;
  planningTriageDecision?: "answer" | "build" | "clarify";
  planning?: import("../../runner-v2/src/planning-view-contracts").NativePlanningProjection;
  delivery?: import("../../runner-v2/src/planning-view-contracts").NativeDeliveryProjection;
  projectDocs?: { snapshots?: readonly { previousSnapshotEdited: boolean }[] };
  requestAnswer?: import("../../runner-v2/src/planning-view-contracts").NativeRequestAnswer;
  answerReviewOptIn?: { sequence: number };
  answerReviews?: Readonly<Record<string, import("../../runner-v2/src/planning-view-contracts").NativeAnswerReview>>;
  answerReviewUnavailable?: { reason: string };
  runId: string;
  /** Optional for event-log compatibility with runs created before P3.1. */
  initialObjective?: string;
  status: "running" | "paused" | "completed" | "failed" | "stopped";
  failureReason?: string;
  pauseReason?: {
    reason: string;
    taskId?: string;
    /** Runner explanation, e.g. a repair-issue pause names its cause and what to do. */
    detail?: string;
  };
  contextRecording?: NativeContextRecordingState;
  /** VF1: absent on runs recorded before the Runner took a tool inventory. */
  environmentInventory?: NativeEnvironmentInventory;
  runPolicy?: BuildRunPolicy;
  planRevision: number;
  acceptanceContractStatus?: NativeAcceptanceContractStatus;
  acceptanceUpgradeRequiredEventRecorded?: boolean;
  tasks: Record<string, NativeBuildTask>;
  guidance: Record<string, NativeGuidanceProjection>;
  /** Optional only for projections cached from Runner versions before durable steering. */
  userGuidance?: Record<string, NativeUserGuidanceProjection>;
  userGuidanceVersion?: number;
  /** Optional only for projections cached from Runner versions before durable steering. */
  architectQuestions?: Record<string, NativeArchitectQuestionProjection>;
  architectQuestionVersion?: number;
  blockingArchitectQuestionId?: string;
  reviews: Record<string, NativeReviewProjection>;
  submissionHistory?: Record<string, NativeCriterionSubmissionProjection[]>;
  reviewHistory?: Record<string, NativeReviewProjection[]>;
  runtime: {
    providerHealth: Record<string, unknown>;
    workerAssignments: Record<string, { runtimeId: string; sessionId?: string; taskId?: string }>;
    architect: {
      runtimeId?: string;
      handoff?: {
        requiredSequence?: number;
        reason: string;
        requiredCapabilities: string[];
        candidateRuntimeIds: string[];
      };
    };
  };
  projectHandoff?: {
    status: "requested" | "selected";
    summary: string;
    options: NativeProjectHandoffChoice[];
    choice?: NativeProjectHandoffChoice;
    integrationRevision?: string;
    integrationBranch?: string;
    appliedToProject?: boolean;
    projectRevision?: string;
    /** Review findings the Architect completed with unrepaired; the runner then never applies the result itself. */
    knownDefects?: NativeProjectHandoffKnownDefect[];
    /** VF8: final-verification checks that still failed at the repair limit; they hold the result for the owner too. */
    verificationKnownDefects?: NativeVerificationKnownDefect[];
    /** VF8: what the Architect says only the owner can check. */
    leftToVerify?: string[];
    /** VF8: the handoff snapshot's Not verified items when the handoff was requested. */
    notVerified?: NativeNotVerifiedItem[];
  };
  verifierPolicy?: NativeIndependentVerifierObservability["policy"];
  buildRisk?: {
    current?: NativeBuildRiskAssessmentProjection;
    history: NativeBuildRiskAssessmentProjection[];
  };
  verifierSelection?: NativeIndependentVerifierObservability["selection"];
  /** Per-root-cause repair budgets; a run pauses on one as `repair_issue_paused:<issueId>`. */
  repairIssues?: Record<string, { rootCause?: string; used: number; limit: number; externalBlocker?: unknown }>;
  repairCycles?: {
    limit: number;
    used: number;
    extensions: number;
    pause?: {
      source: "final_verification" | "verifier";
      targetRevision: string;
      used: number;
      limit: number;
    };
  };
  verifier?: {
    current?: NativeVerifierReviewProjection;
    history: NativeVerifierReviewProjection[];
  };
  planRiskDeclaration?: {
    risk: "low" | "high";
    rationale?: string;
    source: "architect" | "legacy_default";
  };
  planCritique?: NativePlanCritiqueState;
  projectHandoffHistory?: Array<{
    status: "withdrawn";
    summary: string;
    options: NativeProjectHandoffChoice[];
    choice?: NativeProjectHandoffChoice;
    integrationRevision?: string;
    integrationBranch?: string;
    appliedToProject?: boolean;
    projectRevision?: string;
    withdrawnByGuidanceId: string;
  }>;
  integrationRevision?: string;
  finalVerification?: {
    current?: {
      taskId: string;
      generationId: string;
      targetRevision: string;
      planVersion: number;
      /** A pre-VF3 run's four categories, or (VF3, `version: 2`) the Architect's list of checks. */
      plan:
        | { version?: undefined; checks: Array<{ category: NativeFinalVerificationCategory; status: "required" | "not_applicable"; rationale?: string; repositoryInspection?: { paths: string[]; summary: string } }> }
        | { version: 2; checks: Array<{ id: string; label: string; kind: NativeFinalVerificationCheckObservation["kind"]; origin: NativeFinalVerificationCheckObservation["origin"]; mandatory: boolean }>; skipped: Array<{ checkId: string; reason: string }> };
      /** The checks the Runner suggested; a skipped v2 check takes its label from here. */
      executionProfile?: { verification?: { suggestions?: Array<{ id: string; label: string }> } };
      state: "current" | "invalidated";
      invalidatedByRevision?: string;
      invalidatedByGuidanceId?: string;
      cleanup?: { generationId: string; taskId: string; targetRevision: string; attempt: number; status: "started" | "succeeded" | "failed"; startedAt: string; finishedAt?: string; error?: string; diagnosticsPath?: string };
      failure?: { failureId: string; generationId: string; taskId: string; targetRevision: string; attempt: number; failedCategories: NativeFinalVerificationCategory[]; failedCheckIds?: string[]; issueIds: string[]; factIds: string[]; evidenceIds: string[]; reportedAt: string };
      submission?: { submissionId: string; generationId: string; targetRevision: string; attempt: number };
      submissionResult?: { kind: "final_verification_submission"; generationId: string; runId: string; taskId: string; attempt: number; targetRevision: string; evidenceIds: string[]; submittedAt: string; green: boolean; knownDefectCheckIds?: string[] };
      review?: { reviewId: string; submissionId: string; generationId: string; targetRevision: string; attempt: number; status: "requested" | "approved" | "repair_required" | "rejected"; decision?: { decision: "approved" | "repair_required"; summary: string; targetRevision: string; architectRisk: { risk: "low" | "high"; rationale?: string; source: "architect" | "legacy_default" }; failedCategories: NativeFinalVerificationCategory[]; categoryReviews: Array<{ category: NativeFinalVerificationCategory; verdict: "approved" | "repair_required"; rationale: string; evidenceIds: string[] }>; /** VF3: a v2 review names checks by id; categoryReviews is then empty. */ checkReviews?: Array<{ checkId: string; verdict: "approved" | "repair_required"; rationale: string; evidenceIds: string[] }>; failedCheckIds?: string[] } };
      repairTaskIds?: string[];
      /** VF8: failed non-mandatory checks recorded as known defects at the repair limit. */
      knownDefects?: NativeVerificationKnownDefect[];
      /** A v1 check carries its category; a v2 check (VF3) its id, label, kind and outcome. */
      completedChecks?: Array<{ category?: NativeFinalVerificationCategory; status?: "required" | "not_applicable"; rationale?: string; checkId?: string; label?: string; kind?: NativeFinalVerificationCheckObservation["kind"]; outcome?: "passed" | "failed" | "not_run"; green: boolean; evidenceIds: string[]; issues: string[]; notRun?: NativeVerificationNotRun; attempt: number; startedAt: string; finishedAt: string }>;
    };
    history: Array<{ generationId: string; taskId: string; targetRevision: string; state: "invalidated"; invalidatedByRevision?: string; invalidatedByGuidanceId?: string }>;
  };
  lastSequence: number;
}

export interface NativeAcceptanceContractTaskProjection {
  acceptanceCriteria: NativeAcceptanceCriterion[];
  acceptanceCriteriaVersion?: number;
  criterionEvidenceLinks: NativeCriterionEvidenceLink[];
  criterionVerdicts: NativeCriterionReviewVerdict[];
  reviewStatus?: NativeReviewProjection["status"];
  submissionHistory: NativeCriterionSubmissionProjection[];
  reviewHistory: NativeReviewProjection[];
}

export interface NativeAcceptanceContractProjection {
  status: NativeAcceptanceContractStatus;
  planRevision: number;
  tasks: Record<string, NativeAcceptanceContractTaskProjection>;
}

export type NativeProjectHandoffChoice =
  | "keep_integration_branch"
  | "apply_to_project";

export interface NativeProjectHandoffKnownDefect {
  taskId: string;
  findingId: string;
  claim: string;
  location?: string;
  rationale: string;
}

export interface NativeBuildEvent {
  sequence: number;
  type: string;
  occurredAt: string;
  actor: { role: string; id: string };
  payload: Record<string, unknown>;
}

export interface NativeBuildUsageProjection {
  scopeId: string;
  reservations: Record<string, NativeBudgetReservationProjection>;
  activeSegments: Record<string, unknown>;
  effective: {
    modelCalls: number;
    toolCalls: number;
    inputTokens: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    outputTokens: number;
    estimatedCostMicros: number;
    activeMs: number;
    artifactBytes: number;
  };
  lifetime?: {
    modelCalls: number;
    toolCalls: number;
    inputTokens: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    outputTokens: number;
    estimatedCostMicros: number;
    activeMs: number;
    artifactBytes: number;
  };
  window?: { index: number; startedAt?: string };
  attributedModelReservationCount?: number;
  models?: NativeModelUsageProjection[];
  lastSequence: number;
}

export interface NativeBudgetReservationProjection {
  providerReportedCostUsd?: number;
  reservationId: string;
  kind: "model" | "tool";
  attribution?: {
    runtimeId: string;
    providerId: string;
    modelId: string;
    role: "architect" | "worker" | "subagent" | "verifier";
    sessionId: string;
    taskId?: string;
  };
  estimate: {
    inputTokens?: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    outputTokens?: number;
    estimatedCostMicros?: number;
    artifactBytes?: number;
  };
  actual?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    outputTokens?: number;
    estimatedCostMicros?: number;
    artifactBytes?: number;
  };
  tokenSources?: {
    inputTokens: "reported" | "estimated";
    outputTokens: "reported" | "estimated";
  };
  costBasis?: {
    kind: "api_estimate" | "account_not_metered" | "unknown";
  };
  settledAt?: string;
  status: "reserved" | "settled";
  windowIndex: number;
}

export type NativeModelUsageRole =
  | "architect"
  | "worker"
  | "subagent"
  | "verifier";
export type NativeModelUsageStatus =
  | "healthy"
  | "cooldown"
  | "unavailable"
  | "unused";
export type NativeModelCostBasis =
  | "api_estimate"
  | "account_not_metered"
  | "unknown";
export type NativeModelUsageQuality =
  | "reported"
  | "mixed"
  | "estimated"
  | "none";

export interface NativeModelUsageProjection {
  runtimeId: string;
  providerId: string;
  modelId: string;
  roles: NativeModelUsageRole[];
  status: NativeModelUsageStatus;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostMicros: number | null;
  costBasis: NativeModelCostBasis;
  usageQuality: NativeModelUsageQuality;
  lastUsedAt: string | null;
  displayName?: string;
  cooldownUntil?: number;
  failureCode?: string;
  failureSummary?: string;
}

export interface NativeCommandEvidenceFact {
  kind: "command";
  label: string;
  command: string;
  args: string[];
  cwd: string;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  stdoutArtifactHash: string;
  stderrArtifactHash: string;
  repositoryRevision?: string;
}

export interface NativeBrowserSnapshotEvidenceFact {
  kind: "browser_snapshot";
  label: string;
  url: string;
  title: string;
  capturedAt: string;
  htmlArtifactHash: string;
  htmlBytes: number;
  truncated: boolean;
}

export interface NativeBrowserScreenshotEvidenceFact {
  kind: "browser_screenshot";
  label: string;
  capturedAt: string;
  screenshotArtifactHash: string;
  mediaType: "image/png";
  byteLength: number;
}

export interface NativeBrowserEventsEvidenceFact {
  kind: "browser_events";
  label: string;
  capturedAt: string;
  eventsArtifactHash: string;
  consoleEventCount: number;
  consoleErrorCount: number;
  networkEventCount: number;
  networkFailureCount: number;
}

export type NativeBuildEvidenceFact =
  | NativeCommandEvidenceFact
  | NativeBrowserSnapshotEvidenceFact
  | NativeBrowserScreenshotEvidenceFact
  | NativeBrowserEventsEvidenceFact;

export type NativeExecutionSafetyCapabilityName =
  | "tree_termination"
  | "crash_cleanup"
  | "verified_emptiness"
  | "write_confinement";
export type NativeExecutionSafetyCapabilityState = "enforced" | "partial" | "unavailable" | "unverified";
export interface NativeProcessRecoveryScope {
  kind: "subprocess" | "streaming";
  runId: string;
  invocationId: string;
  logicalProcessId: string;
  taskId?: string;
  sessionId?: string;
  revision: number;
  ownerId: string;
  fencingToken: number;
  rootPid?: number;
  state: string;
  backendIdentity: string;
  birthFingerprint: string;
}
export interface NativeProcessRecoveryRecord {
  version: 1;
  proposalId: string;
  callId: string;
  scope: NativeProcessRecoveryScope;
  requestedAction: "inspect" | "terminate" | "remove_owned_artifact";
  targetScope: string[];
  requestedCapabilities: NativeExecutionSafetyCapabilityName[];
  expiresAt: string;
  proposalFingerprint: string;
  commandFingerprint: string;
  argumentsFingerprint: string;
  rationaleFingerprint: string;
  createdAt: string;
  updatedAt: string;
  state: "proposed" | "user_decision_required" | "authorized" | "executing" | "executed" | "rejected" | "failed" | "outcome_unknown";
  reason: "submitted" | "validated" | "destructive_requires_user" | "user_approved" | "user_denied" | "scope_changed" | "expired" | "execution_started" | "inspection_completed" | "cleanup_verified" | "effect_failed" | "effect_outcome_unknown" | "resolved_by_verified_cleanup" | "model_failed";
  attemptId?: string;
  observation?: "running" | "exited" | "identity_mismatch" | "outcome_unknown";
  cleanupState?: "not_required" | "pending" | "verified_empty" | "failed";
}
export interface NativeOwnerProcessRecoveryBlocker {
  processId: string;
  backendProcessId?: string;
  streamingSessionId?: string;
  runId: string;
  agentSessionId: string;
  command: string;
  args: string[];
  cwd: string;
  startedAt: string;
  pid: number | null;
  supervisorPid: number | null;
  supervisorAlive: boolean;
  childAlive: boolean;
  recoverableByOwner: boolean;
  blockReason?: string;
  fingerprint: string;
}
export interface NativeOwnerProcessRecoverySnapshot {
  runId: string;
  quarantined: boolean;
  blockers: NativeOwnerProcessRecoveryBlocker[];
  reason?: string;
}
export interface NativeOwnerProcessRecoveryAcknowledgeResult {
  runId: string;
  acknowledgedProcessIds: string[];
  remaining: NativeOwnerProcessRecoveryBlocker[];
  recovered: boolean;
  resumed: boolean;
}
export type NativeBuildExecutionSafetyObservability =
  | {
      availability: "live";
      fullBypass: boolean;
      isolation: {
        status: "unconfined_explicit_full" | "write_confinement_exact_grant" | "blocked" | "unverified";
        securityBoundary: "provider_specific_not_universal_security_boundary";
        activeLeaseCount: number;
        blockers: string[];
      };
      grants: { active: number; consumed: number };
      processes: Array<{
        kind: "subprocess" | "streaming";
        invocationId: string;
        logicalProcessId: string;
        lifecycleState: string;
        owned: boolean;
        pendingEffects: boolean;
        backend?: { backendId: string; implementationDigest: string; providerId?: string };
        lifecycle?: {
          scope: "process_group" | "contained_workload";
          termination: NativeExecutionSafetyCapabilityState;
          emptiness: NativeExecutionSafetyCapabilityState;
        };
        requiredLifecycleScope?: "process_group" | "contained_workload";
        capabilities: Record<NativeExecutionSafetyCapabilityName, NativeExecutionSafetyCapabilityState>;
        requiredCapabilities: string[];
        leaseExpiresAt?: string;
        cleanup: { state: "not_required" | "pending" | "verified_empty" | "failed"; detail?: string; verifiedAt?: string };
        output: { status: "complete" | "truncated" | "lossy"; totalBytes: number; truncated: boolean; lossyBytes: number } | { status: "unavailable" };
      }>;
      /** Totals over every recorded process; `processes` then lists only those needing attention plus the latest settled few. Absent from older runners. */
      processSummary?: {
        total: number;
        listed: number;
        incompleteOutputs: number;
        lossyBytes: number;
        latestIncomplete: string[];
      };
      recovery: Array<Pick<NativeProcessRecoveryRecord, "proposalId" | "requestedAction" | "state" | "reason" | "updatedAt" | "observation" | "cleanupState">>;
    }
  | { availability: "unavailable"; reason: "historical_execution_safety_unavailable" };

export interface NativeBuildObservability {
  /** Optional on older runners and when durable scheduler history is unavailable. */
  taskDecomposition?: TaskDecompositionObservability;
  /** Optional for older runner projections; never inferred on attachment. */
  planning?: {
    optedIn: boolean;
    readiness: "not_ready" | "ready";
    planRevisionId?: string;
    planDigest?: string;
    sourceManifestId?: string;
    sourceArtifactDigest?: string;
    startRequired: boolean;
    startAuthorized: boolean;
  };
  runId: string;
  budget: NativeBuildUsageProjection;
  toolCallCount: number;
  agents: Array<{
    sessionId: string;
    actor: { role: "architect" | "worker" | "subagent" | "verifier"; id: string };
    status: "active" | "suspended" | "submitted" | "completed";
    turns: number;
    suspensionReason?: string;
    error?: string;
    changeSetId?: string;
    lastSequence: number;
  }>;
  tools: Array<{
    sequence: number;
    sessionId: string;
    callId: string;
    toolName: string;
    extensionId?: string;
    status: "started" | "retrying" | "completed";
    occurredAt: string;
    isError?: boolean;
    errorCode?: string;
    errorMessage?: string;
    errorDetail?: string;
    targetPath?: string;
    durationMs?: number;
  }>;
  evidence: Array<{
    id: string;
    runId: string;
    taskId: string;
    actor: { role: "architect" | "worker" | "subagent" | "verifier"; id: string };
    status: "observed";
    fact: NativeBuildEvidenceFact;
    createdAt: string;
    idempotencyKey: string;
  }>;
  memories: Array<{
    id: string;
    content: string;
    concepts: string[];
    status: "proposed" | "promoted" | "archived";
    updatedAt: string;
  }>;
  skills: Array<{
    id: string;
    name: string;
    description: string;
    source: "project" | "built-in" | "user";
    digest: string;
  }>;
  processes: Array<{
    processId: string;
    sessionId: string;
    command: string;
    args: string[];
    status: "running" | "stopped" | "exited_unknown";
    startedAt: string;
    updatedAt: string;
    exitCode: number | null;
  }>;
  providers: Array<{
    providerId: string;
    status: "healthy" | "cooldown";
    consecutiveFailures: number;
    updatedAt: number;
    failureKind?: string;
    failureMessage?: string;
    cooldownUntil?: number;
  }>;
  events: Array<{
    sequence: number;
    type: string;
    occurredAt: string;
    actor: { role: string; id: string };
    payload: Record<string, unknown>;
  }>;
  git: {
    integrationBranch: string;
    integrationRevision: string;
    commits: Array<{ revision: string; parents: string[]; subject: string }>;
  };
  executionSafety?: NativeBuildExecutionSafetyObservability;
  finalVerification?: NativeFinalVerificationObservability;
  independentVerifier?: NativeIndependentVerifierObservability;
  contextManifestCount?: number;
  performance?: NativeBuildPerformanceObservability;
}

export interface NativeLiveEvidenceCommandState {
  callId: string;
  sessionId: string;
  taskId?: string;
  actor: { role: string; id: string };
  label: string;
  startedAt: string;
  tail: string;
  totalBytes: number;
  hangDetected: boolean;
}

export interface NativeBuildPerformanceTaskBreakdown {
  taskId: string;
  status: string;
  attempts: number;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  toolCalls: number;
  toolErrors: number;
  toolUnionDurationMs: number;
  evidenceCommands: number;
  reusedCommands: number;
  evidenceDurationMs: number;
  timedOutCommands: number;
  reviewCount: number;
  rejectionCount: number;
  rejectionReasons: string[];
  boundaryRuns: number;
  boundaryDurationMs: number;
  stallCount: number;
  pauseMs: number;
}

export interface NativeBuildPerformanceObservability {
  wallClock: {
    startedAt?: string;
    latestEventAt?: string;
    totalWallMs: number;
    pausedMs: number;
    activeMs: number;
  };
  evidence: {
    totalCommands: number;
    reusedCommands: number;
    reuseRate: number;
    timedOutCommands: number;
    totalCommandDurationMs: number;
    timedOutDurationMs: number;
    slowestCommands: Array<{
      id: string;
      taskId: string;
      label: string;
      command: string;
      durationMs: number;
      timedOut: boolean;
      reused: boolean;
    }>;
  };
  model: {
    modelCalls: number;
    estimatedCostUsd: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    modelActiveMs: number;
  };
  tools: {
    totalCalls: number;
    errorCalls: number;
    totalUnionDurationMs: number;
    topTools: Array<{ toolName: string; count: number; errorCount: number }>;
  };
  perTask: NativeBuildPerformanceTaskBreakdown[];
  capacity: {
    configuredMaxConcurrency?: number;
    configuredWorkerRuntimes?: number;
    activeWorkersCount: number;
    readyTasksCount: number;
    healthyProvidersCount: number;
    cooledDownProviders: Array<{
      providerId: string;
      status: "cooldown";
      consecutiveFailures: number;
      failureKind?: string;
      failureMessage?: string;
      cooldownUntil?: number;
      recoveryHint: string;
    }>;
    blockedTasksCount: number;
    blockedTasks: Array<{ taskId: string; reason: string }>;
  };
  stalls: {
    readOnlyStallCount: number;
    preEditBudgetSuspensionCount: number;
    postTestHangCount: number;
    providerCooldownEventCount: number;
  };
  parallelism?: {
    totalTasks: number;
    maxWidth: number;
    averageWidth: number;
    serialChainTasks: string[];
    broadWildcardTasks: string[];
    concurrentClaimConflicts?: Array<{ leftTaskId: string; rightTaskId: string; overlap: string }>;
    hints: string[];
    configuredMaxConcurrency?: number;
    configuredWorkerRuntimes?: number;
  };
  liveEvidence: NativeLiveEvidenceCommandState[];
}

export interface NativeContextManifestSection {
  id: string;
  kind: string;
  required: boolean;
  priority: number;
  byteLength: number;
  digest: string;
  sourceDigest?: string;
  artifactHash?: string;
}

export interface NativeContextManifestOmission {
  id: string;
  kind: string;
  reason: "byte_budget" | "token_budget";
  byteLength: number;
  digest: string;
  artifactHash?: string;
}

export interface NativeContextManifest {
  manifestId: string;
  runId: string;
  sessionId: string;
  actor: { role: "architect" | "worker" | "subagent" | "verifier"; id: string };
  role: "architect" | "worker" | "subagent" | "verifier";
  purpose: string;
  taskId?: string;
  attempt?: number;
  repositoryRevision?: string;
  limits: { maxBytes: number; maxEstimatedTokens: number };
  packDigest: string;
  byteLength: number;
  estimatedTokens: number;
  sections: NativeContextManifestSection[];
  omissions: NativeContextManifestOmission[];
  packArtifactHash?: string;
  recordedAt: string;
}

export interface NativeBuildAuditExport {
  protocolVersion: 2;
  run: NativeRunProjection;
  build: NativeBuildProjection;
  acceptanceContract: NativeAcceptanceContractProjection;
  usage: NativeBuildUsageProjection;
  observability: NativeBuildObservability;
  contextManifests: NativeContextManifest[];
  runEvents: Array<Record<string, unknown>>;
  buildEvents: NativeBuildEvent[];
}

/**
 * Projects the scheduler-owned acceptance contract into a stable client/audit
 * shape. Evidence links and Architect verdicts remain separate fields: the
 * presence of evidence never becomes a semantic verdict in this projection.
 */
export function projectNativeAcceptanceContract(
  projection: Pick<
    NativeBuildProjection,
    | "planRevision"
    | "tasks"
    | "reviews"
    | "submissionHistory"
    | "reviewHistory"
    | "acceptanceContractStatus"
  >
): NativeAcceptanceContractProjection {
  const tasks = Object.fromEntries(
    Object.values(projection.tasks).map((task) => {
      const candidateReview = projection.reviews[task.id];
      const review = candidateReview &&
        task.status !== "planned" &&
        isCurrentAcceptanceProjection(task, candidateReview)
        ? candidateReview
        : undefined;
      const criterionEvidenceLinks = (task.criterionEvidenceLinks ?? [])
        .filter((link) => link.attempt === undefined || link.attempt === task.attempt);
      return [task.id, {
        acceptanceCriteria: (task.acceptanceCriteria ?? []).map((criterion) => ({
          id: criterion.id,
          text: criterion.text,
        })),
        ...(task.acceptanceCriteriaVersion !== undefined
          ? { acceptanceCriteriaVersion: task.acceptanceCriteriaVersion }
          : {}),
        criterionEvidenceLinks: criterionEvidenceLinks.map((link) => ({
          criterionId: link.criterionId,
          evidenceId: link.evidenceId,
          artifactHashes: [...link.artifactHashes],
          ...(link.taskId !== undefined ? { taskId: link.taskId } : {}),
          ...(link.attempt !== undefined ? { attempt: link.attempt } : {}),
        })),
        criterionVerdicts: (review?.criterionVerdicts ?? []).map((verdict) => ({
          criterionId: verdict.criterionId,
          verdict: verdict.verdict,
          rationale: verdict.rationale,
          evidenceIds: [...verdict.evidenceIds],
          ...(verdict.artifactHashes
            ? { artifactHashes: [...verdict.artifactHashes] }
            : {}),
          ...(verdict.acceptedFailures
            ? {
                acceptedFailures: verdict.acceptedFailures.map((failure) => ({
                  ...failure,
                })),
              }
            : {}),
        })),
        ...(review ? { reviewStatus: review.status } : {}),
        submissionHistory: (projection.submissionHistory?.[task.id] ?? []).map(
          cloneNativeSubmissionProjection
        ),
        reviewHistory: (projection.reviewHistory?.[task.id] ?? []).map(
          cloneNativeReviewProjection
        ),
      } satisfies NativeAcceptanceContractTaskProjection];
    })
  ) as Record<string, NativeAcceptanceContractTaskProjection>;
  return {
    status: projection.acceptanceContractStatus ?? "current",
    planRevision: projection.planRevision,
    tasks,
  };
}

function isCurrentAcceptanceProjection(
  task: NativeBuildTask,
  projection: Pick<NativeReviewProjection, "attempt" | "acceptanceCriteriaVersion">
): boolean {
  return (
    (projection.attempt === undefined || projection.attempt === task.attempt) &&
    (projection.acceptanceCriteriaVersion === undefined ||
      task.acceptanceCriteriaVersion === undefined ||
      projection.acceptanceCriteriaVersion === task.acceptanceCriteriaVersion)
  );
}

function cloneNativeSubmissionProjection(
  submission: NativeCriterionSubmissionProjection
): NativeCriterionSubmissionProjection {
  return {
    ...submission,
    ...(submission.criterionEvidenceLinks
      ? {
          criterionEvidenceLinks: submission.criterionEvidenceLinks.map((link) => ({
            ...link,
            artifactHashes: [...link.artifactHashes],
          })),
        }
      : {}),
  };
}

function cloneNativeReviewProjection(
  review: NativeReviewProjection
): NativeReviewProjection {
  return {
    ...review,
    evidenceArtifactHashes: [...review.evidenceArtifactHashes],
    ...(review.criterionEvidenceLinks
      ? {
          criterionEvidenceLinks: review.criterionEvidenceLinks.map((link) => ({
            ...link,
            artifactHashes: [...link.artifactHashes],
          })),
        }
      : {}),
    ...(review.criterionVerdicts
      ? {
          criterionVerdicts: review.criterionVerdicts.map((verdict) => ({
            ...verdict,
            evidenceIds: [...verdict.evidenceIds],
            ...(verdict.artifactHashes
              ? { artifactHashes: [...verdict.artifactHashes] }
              : {}),
            ...(verdict.acceptedFailures
              ? {
                  acceptedFailures: verdict.acceptedFailures.map((failure) => ({
                    ...failure,
                  })),
                }
              : {}),
          })),
        }
      : {}),
  };
}

export interface NativeBuildStepResult {
  status: "progressed" | "paused" | "completed" | "idle" | "blocked" | "failed";
  action?: string;
}

export interface SubmitNativeBuildUserGuidanceInput {
  guidanceId: string;
  text: string;
  idempotencyKey: string;
}

export interface AnswerNativeArchitectQuestionInput {
  expectedVersion: number;
  answer: string;
  idempotencyKey: string;
}

export interface NativeRunProjection {
  runId: string;
  state: "created" | "running" | "paused" | "stopping" | "stopped" | "completed" | "failed";
  projectPath: string;
  permissionProfile: "guarded" | "project" | "full";
  createdAt: string;
  updatedAt: string;
  lastSequence: number;
  stopReason?: string;
}

export interface NativeBuildReference {
  runId: string;
  projectId: string;
  state: NativeRunProjection["state"];
  createdAt: string;
  updatedAt: string;
}

export type NativeBuildActorRole =
  | "architect"
  | "worker"
  | "subagent"
  | "verifier";

export interface NativeBuildTranscriptTurn {
  id: string;
  sessionId: string;
  actor: { role: NativeBuildActorRole; id: string };
  sequence: number;
  ordinal: number;
  occurredAt: string;
  text: string;
}

export interface NativeBuildTranscriptPage {
  turns: NativeBuildTranscriptTurn[];
  cursor: number;
}

export interface NativeBuildFileSnapshot {
  source: "integration" | "project";
  revision: string;
  appliedToProject: boolean;
  omittedFileCount: number;
  files: Array<{ path: string; content: string }>;
}

export class NativeRunnerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = "NativeRunnerError";
  }
}

export async function getNativeRunnerHealth(
  connection: NativeRunnerConnection,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeRunnerHealth> {
  return await request(connection, "/v2/health", { signal }, fetchImpl);
}

/** "Update AI Board" (lib/client/model-proxy-client.ts), kept here so this module stays store-free. */
const UPDATE_RUNNER_FOR_SECRETLESS_CONFIGS = "Update AI Board: run `aiboard update`";

/**
 * Pushes provider configs. Since HM4a a push carries no secret, so a Runner
 * without `capabilities.secretlessProviderConfigs` is refused before the push
 * with "Update AI Board" (plan §9 "Old Runners").
 */
export async function configureNativeProviders(
  connection: NativeRunnerConnection,
  configs: readonly NativeProviderConfig[],
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<void> {
  if (configs.some((config) => config.secretSource === "home" || config.secret === undefined)) {
    const health = await getNativeRunnerHealth(connection, fetchImpl, signal);
    if (health.capabilities?.secretlessProviderConfigs !== true) {
      throw new NativeRunnerError(UPDATE_RUNNER_FOR_SECRETLESS_CONFIGS, 426, "update_required");
    }
  }
  await request(connection, "/v2/provider-configs", {
    method: "PUT",
    body: JSON.stringify({ configs }),
    signal,
  }, fetchImpl);
}

export async function createNativeBuild(
  connection: NativeRunnerConnection,
  input: CreateNativeBuildInput,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<void> {
  await request(connection, "/v2/runs", {
    method: "POST",
    body: JSON.stringify(input),
    signal,
  }, fetchImpl);
}

export async function commandNativeRun(
  connection: NativeRunnerConnection,
  runId: string,
  command: "start" | "pause" | "resume" | "continue" | "stop",
  idempotencyKey: string,
  reason?: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<void> {
  await request(connection, `/v2/runs/${encodeURIComponent(runId)}/commands`, {
    method: "POST",
    body: JSON.stringify({ command, idempotencyKey, ...(reason ? { reason } : {}) }),
    signal,
  }, fetchImpl);
}

export async function getNativeRun(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeRunProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}`,
    { signal },
    fetchImpl
  );
}

export async function getNativeBuild(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build`,
    { signal },
    fetchImpl
  );
}

export async function listNativeBuilds(
  connection: NativeRunnerConnection,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildReference[]> {
  const result = await request<{ builds: NativeBuildReference[] }>(
    connection,
    "/v2/builds",
    { signal },
    fetchImpl
  );
  return Array.isArray(result.builds) ? result.builds : [];
}

export async function getNativeBuildReferences(
  connection: NativeRunnerConnection,
  projectId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildReference[]> {
  const result = await request<{ builds: NativeBuildReference[] }>(
    connection,
    `/v2/builds?projectId=${encodeURIComponent(projectId)}`,
    { signal },
    fetchImpl
  );
  return result.builds;
}

export async function resolveNativeBuildRunId(
  connection: NativeRunnerConnection,
  savedRunId: string,
  projectId: string,
  fetchImpl?: typeof fetch
): Promise<string>;
export async function resolveNativeBuildRunId(
  connection: NativeRunnerConnection,
  savedRunId: string,
  projectId: string,
  fetchImpl: typeof fetch,
  options: { allowMissing: true; requestedAt?: string | null }
): Promise<string | undefined>;
export async function resolveNativeBuildRunId(
  connection: NativeRunnerConnection,
  savedRunId: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch,
  options: { allowMissing?: boolean; requestedAt?: string | null } = {}
): Promise<string | undefined> {
  const [references, savedExists] = await Promise.all([
    getNativeBuildReferences(connection, projectId, fetchImpl),
    getNativeBuild(connection, savedRunId, fetchImpl).then(
      () => true,
      (error: unknown) => {
        if (error instanceof NativeRunnerError && error.status === 404) return false;
        throw error;
      }
    ),
  ]);

  const requestedAt = options.requestedAt
    ? Date.parse(options.requestedAt)
    : Number.NaN;
  const intentionalNewPass = options.allowMissing && Number.isFinite(requestedAt);
  const eligibleReferences = intentionalNewPass
    ? references.filter((reference) => Date.parse(reference.createdAt) >= requestedAt)
    : references;
  const newestReference = [...eligibleReferences].sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? 1 : -1;
    }
    if (left.runId === right.runId) return 0;
    return left.runId < right.runId ? 1 : -1;
  })[0];
  if (newestReference) return newestReference.runId;
  if (savedExists) return savedRunId;
  if (options.allowMissing) return undefined;
  throw new Error(
    `The saved Runner V2 Build ${savedRunId} no longer exists, and this project has no matching Build reference.`
  );
}

export async function getNativeBuildTranscript(
  connection: NativeRunnerConnection,
  runId: string,
  afterSequence = 0,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildTranscriptPage> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/transcript?after=${afterSequence}`,
    { signal },
    fetchImpl
  );
}

export async function getNativeBuildFiles(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildFileSnapshot> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/files`,
    { signal },
    fetchImpl
  );
}

export async function getNativeBuildUsage(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildUsageProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/usage`,
    { signal },
    fetchImpl
  );
}

export async function getNativeBuildObservability(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildObservability> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/observability`,
    { signal },
    fetchImpl
  );
}

/** A runner step in progress outside model turns (verification checkout, dependency install, check). */
export interface NativeBuildActivity {
  id: number;
  label: string;
  startedAt: string;
  taskId?: string;
}

/** Runner steps in progress; empty from a runner that predates the activity route. */
export async function getNativeBuildActivity(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildActivity[]> {
  try {
    const body = await request<{ activity?: NativeBuildActivity[] }>(
      connection,
      `/v2/runs/${encodeURIComponent(runId)}/build/activity`,
      { signal },
      fetchImpl
    );
    return Array.isArray(body.activity) ? body.activity : [];
  } catch (error) {
    if (error instanceof NativeRunnerError && error.status === 404) return [];
    throw error;
  }
}

export async function getNativeProcessRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeProcessRecoveryRecord[]> {
  const result = await request<{ records: NativeProcessRecoveryRecord[] }>(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/recovery`,
    { signal },
    fetchImpl,
  );
  return result.records;
}

export async function generateNativeProcessRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  invocationId: string,
  proposalId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeProcessRecoveryRecord> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/recovery/generate`,
    { method: "POST", body: JSON.stringify({ invocationId, proposalId }), signal },
    fetchImpl,
  );
}

export async function decideNativeProcessRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  proposalId: string,
  fingerprint: string,
  decision: "approve" | "reject",
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeProcessRecoveryRecord> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/recovery/${encodeURIComponent(proposalId)}/decision`,
    { method: "POST", body: JSON.stringify({ fingerprint, decision }), signal },
    fetchImpl,
  );
}

export async function executeNativeProcessRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  proposalId: string,
  fingerprint: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeProcessRecoveryRecord> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/recovery/${encodeURIComponent(proposalId)}/execute`,
    { method: "POST", body: JSON.stringify({ fingerprint }), signal },
    fetchImpl,
  );
}

export async function getNativeOwnerRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeOwnerProcessRecoverySnapshot> {
  return await request<NativeOwnerProcessRecoverySnapshot>(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/owner-recovery`,
    { signal },
    fetchImpl,
  );
}

export async function acknowledgeNativeOwnerRecovery(
  connection: NativeRunnerConnection,
  runId: string,
  input: {
    items: Array<{ processId: string; fingerprint: string }>;
    reason?: string;
    resume?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeOwnerProcessRecoveryAcknowledgeResult> {
  return await request<NativeOwnerProcessRecoveryAcknowledgeResult>(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/owner-recovery/acknowledge`,
    { method: "POST", body: JSON.stringify(input), signal },
    fetchImpl,
  );
}

export async function getNativeBuildAudit(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildAuditExport> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/audit`,
    { signal },
    fetchImpl
  );
}

export async function getNativeBuildEvents(
  connection: NativeRunnerConnection,
  runId: string,
  afterSequence = 0,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildEvent[]> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/events?after=${afterSequence}`,
    { signal },
    fetchImpl
  );
}

export async function pumpNativeBuild(
  connection: NativeRunnerConnection,
  runId: string,
  maxSteps = 100,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<NativeBuildStepResult> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/run`,
    {
      method: "POST",
      body: JSON.stringify({ maxSteps }),
      signal,
    },
    fetchImpl
  );
}

export async function prepareNativeBuildInitialVisuals(
  connection: NativeRunnerConnection,
  input: { runId: string; architectRuntimeId: string; text: string; attachments: Array<{ filename: string; mimeType: string; base64Data: string }> },
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ visualEvidence: string }> {
  return await request(connection, "/v2/builds/prepare-visuals", {
    method: "POST", body: JSON.stringify(input), signal,
  }, fetchImpl);
}

export interface NativeBuildMessageClassification {
  intent: "ask" | "check" | "change" | "clarify";
  reply?: string;
  inspectedPaths?: string[];
  visualEvidence?: string;
  attachments?: Array<{ filename: string; mimeType: string; hash: string; byteLength: number }>;
}

export async function classifyNativeBuildUserMessage(
  connection: NativeRunnerConnection,
  runId: string,
  input: { text: string; messageId: string; history?: Array<{ role: "user" | "assistant"; content: string }>; attachments?: Array<{ filename: string; mimeType: string; base64Data: string }> },
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeBuildMessageClassification> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/user-message`,
    { method: "POST", body: JSON.stringify(input), signal },
    fetchImpl,
  );
}

export async function submitNativeBuildUserGuidance(
  connection: NativeRunnerConnection,
  runId: string,
  input: SubmitNativeBuildUserGuidanceInput,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/user-guidance`,
    { method: "POST", body: JSON.stringify(input), signal },
    fetchImpl,
  );
}

export async function answerNativeArchitectQuestion(
  connection: NativeRunnerConnection,
  runId: string,
  questionId: string,
  input: AnswerNativeArchitectQuestionInput,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/architect-questions/${encodeURIComponent(questionId)}/answer`,
    { method: "POST", body: JSON.stringify(input), signal },
    fetchImpl,
  );
}

export async function stepNativeBuild(
  connection: NativeRunnerConnection,
  runId: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<NativeBuildStepResult> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/step`,
    { method: "POST", body: "{}", signal },
    fetchImpl
  );
}

export async function selectNativeArchitectHandoff(
  connection: NativeRunnerConnection,
  runId: string,
  runtimeId: string,
  idempotencyKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  requiredSequence?: number
): Promise<NativeBuildProjection> {
  if (!Number.isSafeInteger(requiredSequence) || requiredSequence! < 1) throw new Error("Selection must name the requirement displayed to the owner.");
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/architect-handoff`,
    {
      method: "POST",
      body: JSON.stringify({ runtimeId, idempotencyKey, requiredSequence }),
      signal,
    },
    fetchImpl
  );
}

/**
 * The owner's new role models for a paused Build. The runner records the change, rewrites the run's
 * spec and rebuilds its runtimes; the same crew is a no-op, and a running Build refuses.
 */
export async function changeNativeBuildCrew(
  connection: NativeRunnerConnection,
  runId: string,
  crew: { architectRuntimeId: string; workerRuntimeIds: string[]; verifierRuntimeIds: string[]; reviewerRuntimeId?: string },
  idempotencyKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/crew`,
    {
      method: "POST",
      body: JSON.stringify({ ...crew, idempotencyKey }),
      signal,
    },
    fetchImpl
  );
}

export async function selectNativeVerifierRuntime(
  connection: NativeRunnerConnection,
  runId: string,
  runtimeId: string,
  idempotencyKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  requiredSequence?: number,
): Promise<NativeBuildProjection> {
  if (!Number.isSafeInteger(requiredSequence) || requiredSequence! < 1) throw new Error("Selection must name the requirement displayed to the owner.");
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/verifier-handoff`,
    {
      method: "POST",
      body: JSON.stringify({ runtimeId, idempotencyKey, requiredSequence }),
      signal,
    },
    fetchImpl,
  );
}

/** The owner's answer to a repair-issue pause: more attempts for that root cause. */
export async function extendNativeRepairIssueBudget(
  connection: NativeRunnerConnection,
  runId: string,
  issueId: string,
  input: { additionalCycles: number; idempotencyKey: string },
  fetchImpl: typeof fetch = fetch,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/repair-issues/${encodeURIComponent(issueId)}/extend`,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

/** The owner's answer to a repair issue paused on an external blocker: it is cleared. */
export async function clearNativeRepairExternalBlocker(
  connection: NativeRunnerConnection,
  runId: string,
  issueId: string,
  input: { idempotencyKey: string },
  fetchImpl: typeof fetch = fetch,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/repair-issues/${encodeURIComponent(issueId)}/clear-blocker`,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

export async function extendNativeRepairCycles(
  connection: NativeRunnerConnection,
  runId: string,
  input: { additionalRepairPlans: number; idempotencyKey: string },
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/repair-cycles`,
    {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    },
    fetchImpl,
  );
}

export async function selectNativeProjectHandoff(
  connection: NativeRunnerConnection,
  runId: string,
  choice: NativeProjectHandoffChoice,
  idempotencyKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativeBuildProjection> {
  return await request(
    connection,
    `/v2/runs/${encodeURIComponent(runId)}/build/project-handoff`,
    {
      method: "POST",
      body: JSON.stringify({ choice, idempotencyKey }),
      signal,
    },
    fetchImpl
  );
}

export async function getNativePermissions(
  connection: NativeRunnerConnection,
  runId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativePermissionRequest[]> {
  const result = await request<{ permissions: NativePermissionRequest[] }>(
    connection,
    `/v2/permissions?runId=${encodeURIComponent(runId)}`,
    { signal },
    fetchImpl
  );
  return result.permissions;
}

export async function decideNativePermission(
  connection: NativeRunnerConnection,
  requestId: string,
  decision: "approved" | "denied",
  idempotencyKey: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<NativePermissionRequest> {
  return await request(
    connection,
    `/v2/permissions/${encodeURIComponent(requestId)}`,
    {
      method: "POST",
      body: JSON.stringify({ decision, idempotencyKey }),
      signal,
    },
    fetchImpl
  );
}

async function request<T>(
  connection: NativeRunnerConnection,
  path: string,
  init: RequestInit,
  fetchImpl: typeof fetch
): Promise<T> {
  const response = await fetchImpl(`${connection.url.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${connection.token}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const data = await response.json().catch(() => ({})) as {
    error?: string;
    code?: string;
  } & T;
  if (!response.ok) {
    throw new NativeRunnerError(
      data.error ?? `Native runner request failed (HTTP ${response.status}).`,
      response.status,
      data.code
    );
  }
  return data;
}

export async function registerNativePlanningSource(connection: NativeRunnerConnection, runId: string, input: { approvedSource: ApprovedSourceInputV1; idempotencyKey: string }, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBuildProjection> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/source`, { method: "POST", body: JSON.stringify(input), signal }, fetchImpl);
}
export async function amendNativePlanningSource(connection: NativeRunnerConnection, runId: string, input: NativeSourceAmendmentInput, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBuildProjection> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/source-amendments`, { method: "POST", body: JSON.stringify(input), signal }, fetchImpl);
}
export async function getNativePlanningReadiness(connection: NativeRunnerConnection, runId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<PlanningReadinessSnapshot> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/planning-readiness`, { method: "GET", signal }, fetchImpl);
}
export async function startNativeReadyPlan(connection: NativeRunnerConnection, runId: string, input: ExplicitStartRequestV1, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBuildProjection> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/plan-start`, { method: "POST", body: JSON.stringify(input), signal }, fetchImpl);
}
export async function exportNativePlanning(connection: NativeRunnerConnection, runId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<PlanningExportDocument> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/planning-export`, { method: "GET", signal }, fetchImpl);
}

export async function getNativeContextManifests(connection: NativeRunnerConnection, runId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeContextManifest[]> {
  const result = await request<{ manifests: NativeContextManifest[] }>(connection, `/v2/runs/${encodeURIComponent(runId)}/build/context-manifests`, { method: "GET", signal }, fetchImpl);
  return result.manifests;
}
export async function setNativeAnswerReview(connection: NativeRunnerConnection, runId: string, optedIn: boolean, idempotencyKey: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<NativeBuildProjection> {
  return request(connection, `/v2/runs/${encodeURIComponent(runId)}/build/answer-review`, { method: "POST", body: JSON.stringify({ optedIn, idempotencyKey }), signal }, fetchImpl);
}
export async function getNativePlanningSchedule(connection: NativeRunnerConnection, runId: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<import("../../runner-v2/src/planning-view-contracts").NativePlanningSchedule | null> {
  const result = await request<{ schedule: import("../../runner-v2/src/planning-view-contracts").NativePlanningSchedule | null }>(connection, `/v2/runs/${encodeURIComponent(runId)}/build/planning-schedule`, { method: "GET", signal }, fetchImpl);
  return result.schedule;
}
