import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TASK_COHESION_GUIDELINE } from "./task-cohesion.js";

import type {
  NativeTool,
  ToolExecutionContext,
  ToolExecutionOutput,
  ValidationResult,
} from "./agent-contracts.js";
import {
  assertPendingUserGuidanceAllowsEvent,
  assertOpenArchitectQuestionAllowsEvent,
  assertCritiqueReconciledByPlanRevision,
  buildCompletionReadiness,
  finalVerificationKnownDefectIdsFrom,
  LEFT_TO_VERIFY_MAX_ITEMS,
  LEFT_TO_VERIFY_MAX_LENGTH,
  latestUnresolvedContextRecordingNote,
  readyPlanIdentity,
  rebuildSchedulerProjection,
  repairParentContractId,
  resolveTaskContractReference,
  undisposedCompletionFindings,
  type CompletionFindingDispositionInput,
  type SchedulerActor,
  type SchedulerStore,
} from "./scheduler-store.js";
import type { NativeBuildRunPolicy } from "./build-spec.js";
import type {
  BuildTask,
  PlanNewTask,
  PlanReconciliation,
  PlanTaskUpdate,
} from "./task-contracts.js";
import {
  assertSatisfiedVerdictsCiteGreenEvidence,
  validateAcceptanceCriteria,
  validateCriterionReviewVerdicts,
  type AcceptanceCriterion,
  type AcceptedEvidenceFailure,
  type CriterionReviewVerdict,
} from "./acceptance-contracts.js";
import type { EvidenceStore } from "./evidence-store.js";
import { captureArchitectEvidenceReads, architectTurnSessionId, type ArchitectReadProof } from "./review-evidence.js";
import type { ToolInvocationLedger } from "./tool-ledger.js";
import type { ArtifactStore } from "./artifact-store.js";
import {
  PROJECT_DOC_MAX_BYTES,
  projectDocRequestId,
  validateProjectDocPath,
} from "./project-docs.js";
import { validateTaskGraph } from "./task-graph.js";
import {
  FINAL_VERIFICATION_CATEGORIES,
  finalVerificationPlanSchema,
  planFinalVerification,
  validateFinalVerificationPlan,
  type FinalVerificationPlan,
  type FinalVerificationCategory,
} from "./final-verification-contracts.js";
import {
  cloneFinalVerificationExecutionProfile,
  verificationSuggestionsForProfile,
  type ArchitectRuntimeSmokeRequest,
  type FinalVerificationExecutionProfile,
} from "./final-verification-profile.js";
import {
  completeVerificationPlanV2,
  isVerificationPlanV2,
  verificationCheckNamesArchitectCommands,
  verificationPlanV2Schema,
  type VerificationCheckResultV2,
  type VerificationPlanV2,
} from "./verification-plan-v2.js";
import type { FinalVerificationSubmission } from "./final-verification-submission.js";
import type {
  ArchitectActionReason,
  ArchitectQuestionDecisionKind,
  UserGuidanceAcknowledgementResolution,
} from "./user-steering-contracts.js";
import {
  createPlanningTools,
  type PlanningSourceReader,
} from "./planning-tools.js";
import { createRequestTriageTools } from "./request-triage.js";
import { boundaryNeedsArchitect, boundaryResolutionGeneration, latestBoundary, currentSubmissionReview, deriveReviewTaskPrefill, diffReviewTaskVerdicts } from "./delivery-acceptance.js";
import { deliveryBoundaryRootCause, failingTestIdsByCategory, repairMemberIssues, withFailingIds } from "./repair-budget-contracts.js";
import { resolveEvidenceContent } from "./evidence-content.js";
import { validateRepairApproachDecision } from "./repair-approach-contracts.js";
import { lifecycleEventResult } from "./lifecycle-receipt.js";

export interface ArchitectToolsOptions {
  store: SchedulerStore;
  clock?: () => string;
  runPolicy?: NativeBuildRunPolicy;
  planOnlyCompletionAvailable?: boolean;
  finalVerificationPlanAvailable?: boolean;
  finalVerificationReviewAvailable?: boolean;
  finalVerificationRepairPlanAvailable?: boolean;
  verifierRepairPlanAvailable?: boolean;
  repairApproachAvailable?: boolean;
  /** T6b repair (B5): project identity for per-root-cause repair issues. */
  repairProjectId?: string;
  /** T6a: offered on a `delivery_boundary_failed` turn. */
  deliveryBoundaryResolutionAvailable?: boolean;
  evidenceStore?: EvidenceStore;
  /** W3 (AR-R29): ledger backing same-session read authority for review_task overrides. Absent fails closed. */
  architectReadLedger?: ToolInvocationLedger;
  architectAction?: {
    reason: ArchitectActionReason;
    sequence: number;
  };
  planCritiqueResolutionAvailable?: boolean;
  /**
   * New-policy evidence-gated planning tools (T3a). Set for runs whose durable
   * projection carries planningPolicyVersion 1; legacy runs omit it and keep
   * today's tools.
   */
  planningTools?: {
    readSource?: PlanningSourceReader;
  };
  /**
   * T3a repair (B1b): set while a new-policy run is in planning state (no
   * ready plan, triage not `answer`). The legacy plan/task tools
   * (plan_tasks, revise_task, reconcile_plan) are then not registered at
   * all; the reducer refuses the matching direct events too. Omit or set
   * false on every other turn.
   */
  planningState?: boolean;
  /**
   * T9 (EP39): true on triage-`answer` turns. Mutation lifecycle tools are
   * not offered (plan/task/review/integration/final-verification/repairs/
   * critique/acceptance/guidance); ask_user, complete_run, write_project_doc,
   * and the triage tools stay. The reducer refuses forged invokes as well.
   */
  answerPath?: boolean;
  /**
   * T9 (EP39): when true, the run is new-policy and triage tools
   * (record_triage, record_answer, convert_to_build) are registered.
   */
  triageTools?: boolean;
  /**
   * C4 (AR-R12): the run's durable docs policy version. Set to 2 for
   * docs-v2 turns so write_project_doc refuses kernel-owned paths and
   * states the anti-journaling rule. Omit (or set 1) to keep the exact v1
   * tool behavior.
   */
  projectDocsPolicyVersion?: number;
  /**
   * T9 repair cycle 1 (B3): when true, the turn also offers
   * `acknowledge_user_guidance` for inline acknowledgement of pending user
   * guidance. The runner sets it only on new-policy `plan_required` turns
   * (triage/answer/planning) with guidance pending; the tool re-checks the
   * policy and targets the exact oldest pending guidance.
   */
  acknowledgeGuidanceAvailable?: boolean;
  /** When set, every Architect turn — including plan_only — can request project docs. */
  artifacts?: ArtifactStore;
  finalVerificationProfileFor?: (targetRevision: string) => Promise<FinalVerificationExecutionProfile>;
  discardFinalVerificationProfile?: (profile: FinalVerificationExecutionProfile) => Promise<void>;
  /** Present only when the run may launch an Architect-named program (full access). */
  finalVerificationRuntimeSmoke?: (profile: FinalVerificationExecutionProfile, request: ArchitectRuntimeSmokeRequest) => Promise<FinalVerificationExecutionProfile>;
  /**
   * VF3: the run's final-verification contract. On 2 the final-verification tools plan, review
   * and repair the Architect's list of checks; absent keeps the four categories (pre-VF3 runs).
   */
  verificationContractVersion?: 2;
  /** VF3: resolves a v2 plan into the runner-owned execution profile. */
  finalVerificationWithPlan?: (profile: FinalVerificationExecutionProfile, plan: VerificationPlanV2) => Promise<FinalVerificationExecutionProfile>;
  /** VF3: a v2 check may launch commands the Architect wrote (full access only). */
  finalVerificationArchitectCommands?: boolean;
}

interface PlanTaskInput {
  id: string;
  objective: string;
  dependencies: string[];
  requiredCapabilities: string[];
  acceptanceCriteria: AcceptanceCriterion[];
}

interface PlanTasksInput {
  revision: number;
  tasks: PlanTaskInput[];
  riskDeclaration?: { risk: "low" | "high"; rationale: string };
}

interface ReviseTaskInput {
  taskId: string;
  revision: number;
  objective?: string;
  dependencies?: string[];
  requiredCapabilities?: string[];
  acceptanceCriteria?: AcceptanceCriterion[];
}

interface AcknowledgeUserGuidanceInput {
  guidanceId: string;
  expectedVersion: number;
  resolution: UserGuidanceAcknowledgementResolution;
}

interface AskUserInput {
  questionId: string;
  version: number;
  decisionKind: ArchitectQuestionDecisionKind;
  question: string;
}

interface AcceptanceContractUpgradeInput {
  revision: number;
  criteriaByTask: Array<{
    taskId: string;
    acceptanceCriteria: AcceptanceCriterion[];
  }>;
}

interface AnswerGuidanceInput {
  requestId: string;
  expectedVersion: number;
  answer: string;
  staleEvidenceExemptions?: Array<{
    criterionId: string;
    evidenceId: string;
    rationale: string;
  }>;
}

interface ReviewTaskInput {
  taskId: string;
  decision: "approved" | "rejected";
  summary: string;
  evidenceArtifactHashes: string[];
  criterionVerdicts?: CriterionReviewVerdict[];
  planReconciliation?: PlanReconciliation;
  findingDispositions?: Array<{ findingId: string; resolution: "plan_reconciled" | "rejected" | "deferred"; rationale: string; planRevisionId?: string; planDigest?: string }>;
  claimDispositions?: Array<{ claimId: string; status: "verified"; rationale: string }>;
}

interface TaskIdInput { taskId: string }
interface CompleteRunInput { summary: string; findingDispositions?: CompletionFindingDispositionInput[]; leftToVerify?: string[] }
interface PlanFinalVerificationInput { plan: FinalVerificationPlan; runtimeSmoke?: ArchitectRuntimeSmokeRequest }
interface FinalVerificationCategoryReviewInput {
  category: FinalVerificationCategory;
  verdict: "approved" | "repair_required";
  rationale: string;
  evidenceIds: string[];
}
interface ReviewFinalVerificationInput {
  taskId: string;
  generationId: string;
  targetRevision: string;
  submissionId: string;
  attempt: number;
  decision: "approved" | "repair_required";
  summary: string;
  architectRisk: "low" | "high";
  architectRiskRationale: string;
  categoryReviews: FinalVerificationCategoryReviewInput[];
}
interface FinalVerificationCheckReviewInput {
  checkId: string;
  verdict: "approved" | "repair_required";
  rationale: string;
  evidenceIds: string[];
}
interface ReviewFinalVerificationV2Input extends Omit<ReviewFinalVerificationInput, "categoryReviews"> {
  checkReviews: FinalVerificationCheckReviewInput[];
}
interface PlanFinalVerificationV2Input { plan: Record<string, unknown> }
interface VerificationRepairTaskInput {
  id: string;
  objective: string;
  /** v1: the failed categories; empty on v2. */
  categories: FinalVerificationCategory[];
  /** VF3: the failed v2 checks. */
  checkIds?: string[];
  evidenceIds: string[];
  dependencies: string[];
  requiredCapabilities: string[];
  acceptanceCriteria: AcceptanceCriterion[];
}
interface PlanVerificationRepairsInput {
  finalVerificationTaskId: string;
  generationId: string;
  targetRevision: string;
  source:
    | { type: "semantic_review"; submissionId: string; reviewId: string }
    | { type: "mechanical_failure"; failureId: string; issueIds: string[]; factIds: string[] };
  tasks: VerificationRepairTaskInput[];
}

interface VerifierRepairTaskInput {
  id: string;
  objective: string;
  criteria: Array<{ taskId: string; criterionId: string }>;
  evidenceIds: string[];
  dependencies: string[];
  requiredCapabilities: string[];
  acceptanceCriteria: AcceptanceCriterion[];
}

interface PlanVerifierRepairsInput {
  reviewId: string;
  targetRevision: string;
  tasks: VerifierRepairTaskInput[];
}

interface WriteProjectDocInput {
  path: string;
  content: string;
  summary: string;
  contentBytes: number;
}

interface ResolvePlanCritiqueInput {
  critiqueId: string;
  planRevision: number;
  resolutions: Array<{
    findingId: string;
    resolution: "plan_reconciled" | "rejected";
    rationale: string;
  }>;
  planReconciliation?: PlanReconciliation;
}

export function resolvePlanCritiqueTool(
  store: SchedulerStore,
  clock: () => string,
): NativeTool<ResolvePlanCritiqueInput> {
  return lifecycleTool({
    name: "resolve_plan_critique",
    description: "Resolve every blocking plan-critique finding exactly once: reconcile the plan (one atomic planReconciliation) for accepted findings, reject the rest with evidence-based rationale",
    schema: objectSchema({
      critiqueId: { type: "string", minLength: 1 },
      planRevision: { type: "integer", minimum: 1 },
      resolutions: {
        type: "array",
        items: objectSchema({
          findingId: { type: "string", minLength: 1 },
          resolution: { enum: ["plan_reconciled", "rejected"] },
          rationale: { type: "string", minLength: 1 },
          planRevisionId: { type: "string", minLength: 1 },
          planDigest: { type: "string", minLength: 1 },
        }, ["findingId", "resolution", "rationale"]),
      },
      planReconciliation: planReconciliationSchema(),
    }, ["critiqueId", "planRevision", "resolutions"]),
    validate: (input) => {
      const result = validateResolvePlanCritique(input);
      if (result.ok || !isRecord(input)) return result;
      const issues = resolvePlanCritiqueIssues(input);
      return { ok: false, issues: issues.length ? issues : result.issues };
    },
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const events = store.readRun(context.runId);
      const projection = events.length > 0 ? rebuildSchedulerProjection(events) : undefined;
      const current = projection?.planCritique?.current;
      const resolutionIds = input.resolutions.map((item) => item.findingId);
      if (
        !current ||
        current.status !== "submitted" ||
        current.critiqueId !== input.critiqueId ||
        current.planRevision !== input.planRevision ||
        !sameStringSet(current.blockingFindingIds ?? [], resolutionIds)
      ) {
        return errorOutput(
          "stale_plan_critique",
          planCritiqueMismatchMessage(current, input.critiqueId, input.planRevision, resolutionIds),
        );
      }
      // Evidence-gated runs: workers run only the approved contract (an in-place objective edit
      // stranded P7 dispatch with scheduler_contract_mismatch), so accepted findings must cite the
      // newer plan revision from revise_planning_plan instead of an in-place planReconciliation.
      const reconciled = input.resolutions.filter((item) => item.resolution === "plan_reconciled");
      if (projection?.planningPolicyVersion === 1 && reconciled.length > 0) {
        try {
          assertCritiqueReconciledByPlanRevision({
            reconciled,
            hasPlanReconciliation: input.planReconciliation !== undefined,
            plan: projection.planning?.plan,
            readiness: projection.planning?.readiness,
            critiquedRevisionId: current.critiquedPlanningRevisionId,
          });
        } catch (error) {
          return errorOutput(
            "mechanical_transition_rejected",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "plan_critique.resolved",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `plan-critique:resolve:${input.critiqueId}`,
        payload: {
          critiqueId: input.critiqueId,
          planRevision: input.planRevision,
          resolutions: input.resolutions.map((item) => ({ ...item })),
          ...(input.planReconciliation ? { planReconciliation: input.planReconciliation } : {}),
        },
      }, {
        type: "architect_action",
        action: "plan_critique_resolved",
        referenceId: input.critiqueId,
      });
    },
  });
}

function resolveContextRecordingTool(
  store: SchedulerStore,
  clock: () => string,
): NativeTool<{ resolution: "retry" | "proceed_without_manifest" | "abort"; rationale: string }> {
  return lifecycleTool({
    name: "resolve_context_recording",
    description: "Resolve a paused context-manifest recording failure by retrying, waiving the manifest with a rationale, or aborting the run",
    schema: objectSchema({
      resolution: { type: "string", enum: ["retry", "proceed_without_manifest", "abort"] },
      rationale: { type: "string", minLength: 1 },
    }, ["resolution", "rationale"]),
    validate: (input) => validateObject(input, (value) => {
      if (
        value.resolution !== "retry" &&
        value.resolution !== "proceed_without_manifest" &&
        value.resolution !== "abort"
      ) return null;
      if (typeof value.rationale !== "string" || value.rationale.length < 1) return null;
      if (value.resolution === "proceed_without_manifest" && value.rationale.trim().length === 0) {
        return null;
      }
      return {
        resolution: value.resolution,
        rationale: value.rationale,
      };
    }, "Context recording resolution is invalid."),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const note = latestUnresolvedContextRecordingNote(projection);
      if (!note) {
        return errorOutput(
          "context_recording_note_missing",
          "No unresolved context-manifest recording failure is waiting for a decision.",
        );
      }
      const actor: SchedulerActor = { role: "architect", id: context.actor.id };
      return appendEvent(store, {
        runId: context.runId,
        type: "context_manifest.recording_resolved",
        occurredAt: clock(),
        actor,
        idempotencyKey: `context-recording-resolved:${note.sequence}`,
        payload: {
          noteSequence: note.sequence,
          resolution: input.resolution,
          rationale: input.rationale,
        },
      }, {
        type: "architect_action",
        action: "context_recording_resolved",
        referenceId: String(note.sequence),
      });
    },
  });
}

function writeProjectDocTool(
  store: SchedulerStore,
  clock: () => string,
  artifacts: ArtifactStore,
  docsV2 = false,
): NativeTool<WriteProjectDocInput> {
  return lifecycleTool({
    name: "write_project_doc",
    // C4 (AR-R12): under docs v2 the description states the anti-journaling
    // rule and the kernel-owned refusals. The v1 text below is frozen.
    description: docsV2 ? WRITE_PROJECT_DOC_V2_DESCRIPTION : "Request a project document write for docs/project/** or the marked AGENTS.md or CLAUDE.md section. Stores the content and records the request. It does not change any project file.",
    schema: objectSchema({
      path: { type: "string", minLength: 1 },
      content: { type: "string" },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        pattern: "^[^\\r\\n\\u0000]+$",
        description: "One line; used as the commit message.",
      },
    }, ["path", "content", "summary"]),
    validate: validateWriteProjectDoc,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      // C4 (AR-R12): under docs v2 the kernel owns STATE.md, spec copies,
      // the marked AGENTS.md/CLAUDE.md sections and docs/project/evidence/**.
      // The admitted canonical path decides, compared case-insensitively
      // for the narrow protected set; ordinary product docs are untouched.
      // v1 refuses nothing new.
      if (docsV2) {
        const kernelOwned = kernelOwnedProjectDocRefusal(input.path);
        if (kernelOwned !== undefined) {
          return errorOutput("project_doc_kernel_owned", kernelOwned);
        }
      }
      const contentBytes = Buffer.byteLength(input.content, "utf8");
      if (contentBytes !== input.contentBytes || contentBytes > PROJECT_DOC_MAX_BYTES) {
        return errorOutput(
          "project_doc_too_large",
          `Project document content exceeds ${PROJECT_DOC_MAX_BYTES} bytes.`,
        );
      }
      let record;
      try {
        record = await artifacts.put(
          Buffer.from(input.content, "utf8"),
          "text/markdown",
          input.path,
        );
      } catch (error) {
        return errorOutput(
          "project_doc_artifact_failed",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (record.hash !== digestBytes(input.content) || record.byteLength !== contentBytes) {
        return errorOutput(
          "project_doc_artifact_failed",
          "Project document artifact does not match the requested content.",
        );
      }
      let requestId: string;
      try {
        const events = store.readRun(context.runId);
        const projection = events.length > 0 ? rebuildSchedulerProjection(events) : undefined;
        // Next log position, read immediately before append. Append is
        // synchronous and the store transaction is serialized, so two writes
        // in one Architect turn get different ids. A replay of an id already
        // on the pending list is still rejected by the reducer.
        requestId = projectDocRequestId((projection?.lastSequence ?? 0) + 1, input.path);
        const event = {
          runId: context.runId,
          type: "project_doc.requested" as const,
          occurredAt: clock(),
          actor: { role: "architect" as const, id: context.actor.id },
          idempotencyKey: requestId,
          payload: {
            requestId,
            path: input.path,
            contentArtifactHash: record.hash,
            contentBytes,
            summary: input.summary,
          },
        };
        if (projection) {
          assertPendingUserGuidanceAllowsEvent(projection, event);
          assertOpenArchitectQuestionAllowsEvent(projection, event);
        }
        store.append(event);
      } catch (error) {
        return errorOutput(
          "mechanical_transition_rejected",
          error instanceof Error ? error.message : String(error),
        );
      }
      return {
        content: [{ type: "text", text: `Project document requested: ${requestId}` }],
        isError: false,
      };
    },
  });
}

/**
 * C4 (AR-R12): docs-v2 write_project_doc description. States the
 * anti-journaling rule: the kernel snapshots STATE.md itself, so the model
 * keeps no journal and never writes kernel-owned paths.
 */
export const WRITE_PROJECT_DOC_V2_DESCRIPTION =
  "Write one project document (ordinary product docs under docs/project/**) as an immediate commit on the run's integration branch. Replaces the whole file. The user's working tree changes only at handoff. The kernel-owned docs/project/STATE.md, docs/project/specs/** and docs/project/evidence/** paths and the marked AGENTS.md/CLAUDE.md sections are refused. You do not need to keep a journal: the kernel snapshots STATE.md itself. Does not end the action.";

/**
 * C4 (AR-R12): kernel-owned project-doc paths under docs v2. Takes the
 * ALREADY ADMITTED canonical path from validateProjectDocPath and compares
 * it lower-cased: admission folds only the `docs/project/` prefix and the
 * AGENTS.md/CLAUDE.md aliases, while the remainder keeps its input casing —
 * so admitted `docs/project/state.md`, `docs/project/Specs/x.md` and
 * `docs/project/EVIDENCE/x.md` spellings must still refuse here (on a
 * case-insensitive checkout `state.md` overwrites `STATE.md`). Only this
 * narrow protected set is compared; ordinary product docs and path admission
 * itself are untouched, and v1 refuses nothing new.
 */
export function kernelOwnedProjectDocRefusal(canonicalPath: string): string | undefined {
  const lower = canonicalPath.toLowerCase();
  if (lower === "docs/project/state.md") {
    return "docs/project/STATE.md is kernel-owned under docs policy v2: the kernel snapshots it; model writes are refused.";
  }
  if (lower === "agents.md" || lower === "claude.md") {
    return `${canonicalPath} is kernel-owned under docs policy v2: the kernel writes the marked section; model writes are refused.`;
  }
  if (lower === "docs/project/specs" || lower.startsWith("docs/project/specs/")) {
    return "docs/project/specs/** is kernel-owned under docs policy v2: the kernel records approved-source spec copies; model writes are refused.";
  }
  if (lower === "docs/project/evidence" || lower.startsWith("docs/project/evidence/")) {
    return "docs/project/evidence/** is kernel-owned under docs policy v2: evidence is recorded through evidence tools; model writes are refused.";
  }
  return undefined;
}

function validateWriteProjectDoc(input: unknown): ValidationResult<WriteProjectDocInput> {
  return validateObject(input, (value) => {
    if (typeof value.path !== "string" || typeof value.content !== "string" || typeof value.summary !== "string") {
      return null;
    }
    if (!projectDocSummaryAccepted(value.summary)) return null;
    const checked = validateProjectDocPath(value.path);
    if (!checked.ok) return null;
    const contentBytes = Buffer.byteLength(value.content, "utf8");
    if (contentBytes > PROJECT_DOC_MAX_BYTES) return null;
    return {
      path: checked.path,
      content: value.content,
      summary: value.summary.trim(),
      contentBytes,
    };
  }, "Project document write is invalid.");
}

/** One line the integration commit can accept as its message. */
function projectDocSummaryAccepted(summary: string): boolean {
  if (summary.length < 1 || summary.length > 200) return false;
  if (/[\r\n\0]/.test(summary)) return false;
  const trimmed = summary.trim();
  return trimmed.length > 0 && trimmed.length <= 200;
}

function digestBytes(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function createArchitectTools(
  options: ArchitectToolsOptions
): NativeTool<unknown>[] {
  const clock = options.clock ?? (() => new Date().toISOString());
  if (options.architectAction?.reason.type === "context_recording_decision_required") {
    return [
      resolveContextRecordingTool(options.store, clock),
      askUserTool(options.store, clock, options.architectAction),
    ];
  }
  // T3a repair (B1b): while a new-policy run is in planning state the
  // legacy plan/task tools are not offered; the reducer (plus the per-tool
  // check below) refuses forged invokes as well. T9: same on the answer path.
  const answerPath = options.answerPath === true;
  const legacyPlanTools = options.planningState === true || answerPath
    ? []
    : [
        planTasksTool(options.store, clock),
        reviseTaskTool(options.store, clock),
      ];
  const baseCore = answerPath
    ? [...legacyPlanTools]
    : [
        ...legacyPlanTools,
        answerGuidanceTool(options.store, clock),
        upgradeAcceptanceContractTool(options.store, clock),
      ];
  const withQuestion = options.architectAction
    ? [...baseCore, askUserTool(options.store, clock, options.architectAction)]
    : baseCore;
  // T9 repair cycle 1 (B3): the dedicated guidance turn offers the
  // acknowledgement, and so does a new-policy triage/answer/planning turn
  // with guidance pending — the pending-guidance gate's "must be
  // acknowledged" refusal is then actionable in the same turn.
  const core = options.architectAction !== undefined &&
      (options.architectAction.reason.type === "user_guidance_required" ||
        options.acknowledgeGuidanceAvailable === true)
    ? [
        ...withQuestion,
        acknowledgeUserGuidanceTool(
          options.store,
          clock,
          options.architectAction,
          options.evidenceStore
        ),
      ]
    : withQuestion;
  // VF3: a v2 run plans, reviews and repairs the Architect's list of checks.
  const verificationV2 = options.verificationContractVersion === 2;
  const planning = options.finalVerificationPlanAvailable && !answerPath
    ? [...core, verificationV2
      ? planFinalVerificationV2Tool(
          options.store,
          clock,
          options.finalVerificationProfileFor,
          options.discardFinalVerificationProfile,
          options.finalVerificationWithPlan,
          options.finalVerificationArchitectCommands === true,
        )
      : planFinalVerificationTool(
          options.store,
          clock,
          options.finalVerificationProfileFor,
          options.discardFinalVerificationProfile,
          options.finalVerificationRuntimeSmoke,
        )]
    : core;
  const verification = options.finalVerificationReviewAvailable && !answerPath
    ? [...planning, verificationV2
      ? reviewFinalVerificationV2Tool(options.store, clock, options.evidenceStore)
      : reviewFinalVerificationTool(
          options.store,
          clock,
          options.evidenceStore,
        )]
    : planning;
  const repairPlanning = options.finalVerificationRepairPlanAvailable && !answerPath
    ? [...verification, planVerificationRepairsTool(options.store, clock, { projectId: options.repairProjectId, evidenceStore: options.evidenceStore }, verificationV2)]
    : verification;
  const verifierRepairPlanning = options.verifierRepairPlanAvailable && !answerPath
    ? [...repairPlanning, planVerifierRepairsTool(options.store, clock, { projectId: options.repairProjectId, evidenceStore: options.evidenceStore })]
    : repairPlanning;
  const repairApproach = options.repairApproachAvailable && !answerPath
    ? [...verifierRepairPlanning, recordRepairApproachDecisionTool(options.store, clock, options.evidenceStore, options.artifacts), recordExternalBlockerTool(options.store, clock, options.evidenceStore)]
    : verifierRepairPlanning;
  const boundaryResolution = options.deliveryBoundaryResolutionAvailable && !answerPath
    ? [...repairApproach, recordTestIntegrityReasonTool(options.store, clock), resolveDeliveryBoundaryFailureTool(options.store, clock, { projectId: options.repairProjectId, evidenceStore: options.evidenceStore })]
    : repairApproach;
  const critiqueResolution = options.planCritiqueResolutionAvailable && !answerPath
    ? [...boundaryResolution, resolvePlanCritiqueTool(options.store, clock)]
    : boundaryResolution;
  const tools = options.runPolicy === "plan_only"
    ? options.planOnlyCompletionAvailable
      ? [...critiqueResolution, completeRunTool(options.store, clock, "plan_only")]
      : critiqueResolution
    : [
        ...critiqueResolution,
        ...(options.planningState === true || answerPath
          ? []
          : [reconcilePlanTool(options.store, clock)]),
        ...(answerPath
          ? []
          : [
              reviewTaskTool(options.architectReadLedger, options.store, clock, options.evidenceStore),
              requestIntegrationTool(options.store, clock),
            ]),
        completeRunTool(options.store, clock, options.runPolicy ?? "finish"),
      ];
  const withPlanning = options.planningTools
    ? [
        ...tools,
        ...createPlanningTools({
          store: options.store,
          clock,
          ...(options.artifacts ? { artifacts: options.artifacts } : {}),
          ...(options.planningTools.readSource
            ? { readSource: options.planningTools.readSource }
            : {}),
          // T9 repair cycle 1 (N5): answer turns keep only the durable
          // read; the plan-progressing tools always refuse there.
          ...(answerPath ? { answerPath: true as const } : {}),
        }),
      ]
    : tools;
  // T9 (EP39): triage tools ride the new-policy turn alongside planning tools.
  const withTriage = options.triageTools === true
    ? [...withPlanning, ...createRequestTriageTools({ store: options.store, clock })]
    : withPlanning;
  if (!options.artifacts) return withTriage;
  return [
    ...withTriage,
    writeProjectDocTool(
      options.store,
      clock,
      options.artifacts,
      options.projectDocsPolicyVersion === 2,
    ),
  ];
}

function planVerificationRepairsTool(
  store: SchedulerStore,
  clock: () => string,
  toolOptions?: RepairPlanningToolOptions,
  v2 = false,
): NativeTool<PlanVerificationRepairsInput> {
  return lifecycleTool({
    name: "plan_verification_repairs",
    description: v2
      ? "Atomically create narrowly scoped worker tasks for every failed final-verification check, named by its check id"
      : "Atomically create narrowly scoped worker tasks for every failed final-verification review category",
    schema: objectSchema({
      finalVerificationTaskId: { type: "string", minLength: 1 },
      generationId: { type: "string", minLength: 1 },
      targetRevision: { type: "string", minLength: 1 },
      source: objectSchema({
        type: { type: "string", enum: ["semantic_review", "mechanical_failure"] },
        submissionId: { type: "string", minLength: 1 },
        reviewId: { type: "string", minLength: 1 },
        failureId: { type: "string", minLength: 1 },
        issueIds: { type: "array", items: { type: "string", minLength: 1 } },
        factIds: { type: "array", items: { type: "string", minLength: 1 } },
      }, ["type"]),
      tasks: {
        type: "array",
        minItems: 1,
        items: objectSchema({
          id: { type: "string", minLength: 1 },
          objective: { type: "string", minLength: 1 },
          ...(v2
            ? { checkIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "The failed checks this task repairs, by id." } }
            : {
                categories: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string", enum: [...FINAL_VERIFICATION_CATEGORIES] },
                },
              }),
          evidenceIds: { type: "array", items: { type: "string", minLength: 1 } },
          dependencies: { type: "array", items: { type: "string", minLength: 1 } },
          requiredCapabilities: { type: "array", items: { type: "string", minLength: 1 } },
          acceptanceCriteria: {
            type: "array",
            minItems: 1,
            items: criterionSchema(),
          },
        }, [
          "id", "objective", v2 ? "checkIds" : "categories", "evidenceIds", "dependencies",
          "requiredCapabilities", "acceptanceCriteria",
        ]),
      },
    }, [
      "finalVerificationTaskId", "generationId", "targetRevision", "source", "tasks",
    ]),
    validate: (input) => validateVerificationRepairPlan(input, v2),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const current = projection.finalVerification?.current;
      if (
        !current ||
        current.taskId !== input.finalVerificationTaskId ||
        current.generationId !== input.generationId ||
        current.targetRevision !== input.targetRevision ||
        projection.integrationRevision !== input.targetRevision ||
        !repairSourceMatchesCurrent(current, input.source)
      ) {
        return errorOutput(
          "stale_verification_repair_plan",
          "Verification repairs must reference the current durable mechanical failure or repair-required semantic review.",
        );
      }
      if (current.repairTaskIds) {
        if (repairPlanMatches(projection.tasks, current.repairTaskIds, input.tasks)) {
          return {
            content: [{ type: "json", value: { repairTaskIds: current.repairTaskIds } }],
            isError: false,
            lifecycle: {
              type: "architect_action",
              action: "verification_repairs_planned",
              referenceId: current.generationId,
            },
          };
        }
        return errorOutput(
          "conflicting_verification_repair_plan",
          "Verification repairs already have a conflicting durable plan.",
        );
      }
      // T6b repair (B4/B5): require a live recorded decision for every
      // member issue and charge one cycle per member on dispatch. Legacy
      // runs bypass the gate and the charge unchanged.
      if (projection.planningPolicyVersion === 1) {
        // A repair runs under the contract of the integrated task it repairs, found through its
        // dependencies; one naming none was accepted, then could neither run nor be cancelled (tunnel run).
        const orphans = input.tasks.filter((task) => repairParentContractId(projection, {
          id: task.id, kind: "verification_repair", objective: task.objective, dependencies: [...task.dependencies],
          status: "planned", requiredCapabilities: [], attempt: 0,
        } as BuildTask) === undefined);
        if (orphans.length > 0) {
          return errorOutput(
            "repair_parent_required",
            `Repair ${orphans.map((task) => task.id).join(", ")} must list in dependencies the integrated task(s) whose delivered work it repairs (for example ${integratedTaskExamples(projection)}); a repair runs under that task's contract.`,
          );
        }
        const members = repairMemberIssues(toolProjectId(toolOptions, context.runId), input.tasks.flatMap((task) => (task.checkIds ?? task.categories).map((category) => withFailingIds(category, failingTestIdsByCategory(projection.finalVerification?.current?.completedChecks ?? [])))));
        const taskEvidence = [...new Set(input.tasks.flatMap((task) => task.evidenceIds))];
        // T6b repair (N7): repair tasks cite durable evidence.
        if (toolOptions?.evidenceStore) {
          const known = new Set(toolOptions.evidenceStore.getByIds({ runId: context.runId, ids: taskEvidence }).map((record) => record.id));
          const fabricated = taskEvidence.find((id) => !known.has(id));
          if (fabricated !== undefined) return errorOutput("unknown_evidence", `Repair tasks cite unknown evidence id ${fabricated}.`);
        }
        // T6b repair (R4-B1): validate EVERY member before charging ANY.
        // A partial check-and-charge consumes a decision and spends a cycle
        // on a dispatch that never happens, and the retry then collides on
        // the charge key forever. The store has no multi-event transaction,
        // so all validations run before any append.
        const validated: Array<{ member: (typeof members)[number]; live: { approachId: string; hypothesis: string; evidenceIds: string[] }; evidenceIds: string[] }> = [];
        for (const member of members) {
          const issue = projection.repairIssues?.[member.issueId];
          if (issue?.externalBlocker) {
            return errorOutput("repair_external_blocker", `Issue ${member.rootCause} has a recorded external blocker; no futile dispatch.`);
          }
          if (issue && issue.used >= issue.limit) {
            return errorOutput("repair_issue_budget_exhausted", `Issue ${member.rootCause} used ${issue.used}/${issue.limit} repair cycles.`);
          }
          const live = requireLiveRepairDecision(issue, member.issueId, member.rootCause);
          if ("isError" in live) return live;
          const evidenceIds = [...new Set([...live.evidenceIds, ...taskEvidence])];
          if (evidenceIds.length === 0) {
            return errorOutput("repair_charge_evidence_required", `Dispatch for ${member.rootCause} requires durable evidence.`);
          }
          validated.push({ member, live, evidenceIds });
        }
        for (const { member, live, evidenceIds } of validated) {
          chargeRepairDispatch(store, context.runId, clock(), [member], {
            hypothesis: live.hypothesis,
            evidenceIds,
            approachId: live.approachId,
            idempotencyKey: current.generationId,
          });
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "final_verification.repairs_planned",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `final-verification-repairs:${current.generationId}`,
        payload: {
          finalVerificationTaskId: input.finalVerificationTaskId,
          taskId: input.finalVerificationTaskId,
          generationId: input.generationId,
          targetRevision: input.targetRevision,
          source: input.source,
          revision: projection.planRevision + 1,
          tasks: input.tasks.map(({ categories, checkIds, ...task }) => ({
            ...task,
            // VF3: a v2 repair names its checks; a v1 repair its categories.
            ...(checkIds !== undefined ? { checkIds: [...checkIds] } : { categories: [...categories] }),
            evidenceIds: [...task.evidenceIds],
            dependencies: [...task.dependencies],
            requiredCapabilities: [...task.requiredCapabilities],
            acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })),
          })),
        },
      }, {
        type: "architect_action",
        action: "verification_repairs_planned",
        referenceId: current.generationId,
      });
    },
  });
}

function validateVerificationRepairPlan(
  input: unknown,
  v2 = false,
): ValidationResult<PlanVerificationRepairsInput> {
  return validateObject(input, (value) => {
    if (
      !nonEmpty(value.finalVerificationTaskId) ||
      !nonEmpty(value.generationId) ||
      !nonEmpty(value.targetRevision) ||
      !isRecord(value.source) ||
      !Array.isArray(value.tasks) || value.tasks.length === 0
    ) return null;
    const source = value.source.type === "semantic_review" &&
      nonEmpty(value.source.submissionId) && nonEmpty(value.source.reviewId)
      ? {
          type: "semantic_review" as const,
          submissionId: value.source.submissionId,
          reviewId: value.source.reviewId,
        }
      : value.source.type === "mechanical_failure" &&
          nonEmpty(value.source.failureId) &&
          stringList(value.source.issueIds)?.length &&
          stringList(value.source.factIds)
        ? {
            type: "mechanical_failure" as const,
            failureId: value.source.failureId,
            issueIds: stringList(value.source.issueIds)!,
            factIds: stringList(value.source.factIds)!,
          }
        : null;
    if (!source || new Set(source.type === "mechanical_failure" ? source.issueIds : []).size !==
      (source.type === "mechanical_failure" ? source.issueIds.length : 0)) return null;
    const tasks: VerificationRepairTaskInput[] = [];
    for (const candidate of value.tasks) {
      if (!isRecord(candidate) || !nonEmpty(candidate.id) || !nonEmpty(candidate.objective)) return null;
      const evidenceIds = stringList(candidate.evidenceIds);
      const dependencies = stringList(candidate.dependencies);
      const requiredCapabilities = stringList(candidate.requiredCapabilities);
      const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
      if (v2) {
        const checkIds = stringList(candidate.checkIds);
        if (
          candidate.categories !== undefined ||
          !checkIds || checkIds.length === 0 || new Set(checkIds).size !== checkIds.length ||
          !evidenceIds || new Set(evidenceIds).size !== evidenceIds.length ||
          !dependencies || !requiredCapabilities || !acceptanceCriteria
        ) return null;
        tasks.push({
          id: candidate.id,
          objective: candidate.objective,
          categories: [],
          checkIds: [...checkIds].sort(),
          evidenceIds: [...evidenceIds].sort(),
          dependencies: [...dependencies].sort(),
          requiredCapabilities: [...requiredCapabilities].sort(),
          acceptanceCriteria,
        });
        continue;
      }
      const categories = stringList(candidate.categories) as FinalVerificationCategory[] | null;
      if (
        !categories || categories.length === 0 ||
        categories.some((category) => !FINAL_VERIFICATION_CATEGORIES.includes(category)) ||
        new Set(categories).size !== categories.length ||
        !evidenceIds || new Set(evidenceIds).size !== evidenceIds.length ||
        !dependencies || !requiredCapabilities || !acceptanceCriteria
      ) return null;
      tasks.push({
        id: candidate.id,
        objective: candidate.objective,
        categories: FINAL_VERIFICATION_CATEGORIES.filter((category) => categories.includes(category)),
        evidenceIds: [...evidenceIds].sort(),
        dependencies: [...dependencies].sort(),
        requiredCapabilities: [...requiredCapabilities].sort(),
        acceptanceCriteria,
      });
    }
    if (new Set(tasks.map((task) => task.id)).size !== tasks.length) return null;
    return {
      finalVerificationTaskId: value.finalVerificationTaskId,
      generationId: value.generationId,
      targetRevision: value.targetRevision,
      source,
      tasks: tasks.sort((left, right) => left.id.localeCompare(right.id)),
    };
  }, v2
    ? "current repair provenance and at least one valid scoped repair task, each naming its failed checks in checkIds, are required"
    : "current repair provenance and at least one valid scoped repair task are required");
}

function repairSourceMatchesCurrent(
  current: import("./scheduler-store.js").FinalVerificationGenerationProjection,
  source: PlanVerificationRepairsInput["source"],
): boolean {
  if (source.type === "semantic_review") {
    return current.review?.status === "repair_required" &&
      Boolean(current.review.decision) &&
      current.submission?.submissionId === source.submissionId &&
      current.review.reviewId === source.reviewId;
  }
  return Boolean(
    current.failure &&
    current.cleanup?.status === "succeeded" &&
    current.failure.failureId === source.failureId &&
    JSON.stringify(current.failure.issueIds) === JSON.stringify(source.issueIds) &&
    JSON.stringify(current.failure.factIds) === JSON.stringify(source.factIds)
  );
}

function repairPlanMatches(
  tasks: Record<string, BuildTask>,
  ids: readonly string[],
  proposed: readonly VerificationRepairTaskInput[],
): boolean {
  if (ids.length !== proposed.length) return false;
  return proposed.every((candidate) => {
    const task = tasks[candidate.id];
    return task?.kind === "verification_repair" &&
      task.objective === candidate.objective &&
      JSON.stringify(task.dependencies) === JSON.stringify(candidate.dependencies) &&
      JSON.stringify(task.requiredCapabilities) === JSON.stringify(candidate.requiredCapabilities) &&
      JSON.stringify(task.acceptanceCriteria) === JSON.stringify(candidate.acceptanceCriteria) &&
      JSON.stringify(task.verificationRepair?.categories) === JSON.stringify(candidate.categories) &&
      JSON.stringify(task.verificationRepair?.checkIds) === JSON.stringify(candidate.checkIds) &&
      JSON.stringify(task.verificationRepair?.evidenceIds) === JSON.stringify(candidate.evidenceIds);
  });
}

interface RecordRepairApproachDecisionInput {
  issueId: string;
  approachId: string;
  repeat: boolean;
  hypothesis: string;
  diagnosticSet: string[];
  evidenceIds: string[];
}

/** T6b repair (B4/B5): options shared by the repair planning tools. */
export interface RepairPlanningToolOptions {
  readonly projectId?: string;
  readonly evidenceStore?: EvidenceStore;
}

/**
 * T6b repair (B4): the kernel requires a live recorded decision before any
 * repair dispatch and never synthesizes one. A decision is live while the
 * latest recorded approach for the issue has not failed; after a failure
 * the Architect must record a new decision with new evidence first.
 * T6b repair (R3-B2): one decision authorizes exactly one dispatch — a
 * consumed (dispatched) approach is no longer live, while context and
 * display still show it pending (failed=false) until its validation
 * records it failed or a new decision supersedes it.
 */
function liveRepairApproach(issue: NonNullable<ReturnType<typeof rebuildSchedulerProjection>["repairIssues"]>[string]): { approachId: string; hypothesis: string; evidenceIds: string[] } | undefined {
  const latest = issue.approaches.at(-1);
  if (!latest || latest.failed || latest.dispatched) return undefined;
  return { approachId: latest.approachId, hypothesis: latest.hypothesis, evidenceIds: [...latest.evidenceIds] };
}

function requireLiveRepairDecision(
  issue: { approaches: { approachId: string; failed: boolean; dispatched: boolean; hypothesis: string; diagnosticSet: string[]; evidenceIds: string[]; failureEvidenceIds?: string[] }[] } | undefined,
  issueId: string,
  rootCause: string,
): { approachId: string; hypothesis: string; evidenceIds: string[] } | ReturnType<typeof errorOutput> {
  if (!issue) return errorOutput("unknown_repair_issue", `Repair dispatch requires the current durable issue ${issueId}.`);
  const live = liveRepairApproach(issue as Parameters<typeof liveRepairApproach>[0]);
  if (!live) {
    const failed = issue.approaches.filter((entry) => entry.failed).map((entry) => `${entry.approachId} (evidence ${entry.evidenceIds.join(", ") || "none"}; failure evidence ${(entry.failureEvidenceIds ?? []).join(", ") || "none"})`);
    return errorOutput(
      "repair_approach_decision_required",
      `No live repair approach for ${issueId} (${rootCause}). Call record_repair_approach_decision with that issueId first${failed.length > 0 ? `; prior failed approaches: ${failed.join("; ")}` : ""}.`,
    );
  }
  return live;
}

/**
 * T6b repair (B5): charge one issue-level cycle per member issue when a
 * correction is dispatched. The first failure opens the issue; the charge
 * lands here, so three real fixes are allowed and a fourth is refused by
 * the reducer guard (the dispatch gate pauses before ever reaching it).
 */
function toolProjectId(options: RepairPlanningToolOptions | undefined, runId: string): string {
  return options?.projectId ?? runId;
}

function chargeRepairDispatch(
  store: SchedulerStore,
  runId: string,
  occurredAt: string,
  members: readonly { issueId: string; rootCause: string }[],
  dispatch: { hypothesis: string; evidenceIds: readonly string[]; approachId: string; idempotencyKey: string },
): void {
  for (const member of members) {
    store.append({
      runId,
      type: "repair.cycle_recorded",
      occurredAt,
      actor: { role: "runner", id: "build-runtime" },
      idempotencyKey: `repair-cycle:${member.issueId}:${dispatch.idempotencyKey}:${dispatch.approachId}`,
      payload: {
        issueId: member.issueId,
        hypothesis: dispatch.hypothesis,
        outcome: "dispatched",
        evidenceIds: [...dispatch.evidenceIds],
        approachId: dispatch.approachId,
      },
    });
  }
}

function recordRepairApproachDecisionTool(
  store: SchedulerStore,
  clock: () => string,
  evidenceStore?: EvidenceStore,
  artifacts?: ArtifactStore,
): NativeTool<RecordRepairApproachDecisionInput> {
  return lifecycleTool({
    name: "record_repair_approach_decision",
    description: "Persist the Architect repair approach before dispatch; repeats require evidence NEW to the recorded diagnostic set",
    schema: objectSchema({
      issueId: { type: "string", minLength: 1 },
      approachId: { type: "string", minLength: 1 },
      repeat: { type: "boolean" },
      hypothesis: { type: "string", minLength: 1 },
      diagnosticSet: { type: "array", items: { type: "string", minLength: 1 } },
      evidenceIds: { type: "array", items: { type: "string", minLength: 1 } },
    }, ["issueId", "approachId", "repeat", "hypothesis", "diagnosticSet", "evidenceIds"]),
    validate: (input) => validateObject<RecordRepairApproachDecisionInput>(input, (value) => {
      const diagnosticSet = stringList(value.diagnosticSet);
      const evidenceIds = stringList(value.evidenceIds);
      if (!nonEmpty(value.issueId) || !nonEmpty(value.approachId) || typeof value.repeat !== "boolean" ||
          !nonEmpty(value.hypothesis) || !diagnosticSet || !evidenceIds) return null;
      return { issueId: value.issueId, approachId: value.approachId, repeat: value.repeat, hypothesis: value.hypothesis, diagnosticSet, evidenceIds };
    }, "issueId, approachId, repeat, hypothesis, diagnosticSet and evidenceIds are required"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const issue = projection.repairIssues?.[input.issueId];
      if (!issue) {
        // The Architect passed a verification failure's issue:... id, which names the failure, not the
        // repair issue (tunnel run). Naming the open issues ends the guessing.
        const open = Object.values(projection.repairIssues ?? {}).map((entry) => `${entry.issueId} (${entry.rootCause})`);
        return errorOutput("unknown_repair_issue", `${input.issueId} is not an open repair issue. ${open.length > 0 ? `Open repair issues: ${open.join(", ")}.` : "There are no open repair issues."}${input.issueId.startsWith("issue:") ? " An issue:... id from a verification failure names the failure, not its repair issue." : ""}`);
      }
      // T6b repair (B4): the kernel validates actor, lineage, prior
      // failure, and immutable evidence references here, where the
      // evidence store is available. Every cited id must exist; repeats
      // need evidence NEW to the failed approach's diagnostic set and
      // must not cite the failure's own evidence.
      if (projection.evidenceContentPolicyVersion === 1 && (!evidenceStore || !artifacts)) return errorOutput("evidence_content_unavailable", "Current repair policy requires authoritative evidence and artifact stores.");
      let evidenceContentDigests: Record<string, string> | undefined;
      try {
        const cited = [...new Set([...input.diagnosticSet, ...input.evidenceIds, ...issue.approaches.flatMap((entry) => [...entry.diagnosticSet, ...entry.evidenceIds, ...entry.failureEvidenceIds])])];
        const known = evidenceStore
          ? evidenceStore.getByIds({ runId: context.runId, ids: cited }).map((record) => record.id)
          : undefined;
        if (known !== undefined) {
          // Checked per field before content resolution: a repair id put in diagnosticSet came back as
          // "Unresolved current-run evidence repair:...", which did not say which field was wrong (tunnel run).
          for (const field of ["diagnosticSet", "evidenceIds"] as const) {
            const unknown = input[field].find((id) => !known.includes(id));
            if (unknown) {
              return errorOutput("unknown_evidence", `${field} entry ${unknown} is not an evidence id recorded in this run; ${field} lists evidence ids (evidence_...) only.`);
            }
          }
        }
        if (evidenceStore && artifacts) evidenceContentDigests = resolveEvidenceContent(evidenceStore, artifacts, context.runId, cited);
        validateRepairApproachDecision({
          actorRole: "architect",
          actorId: context.actor.id,
          decisionActorRole: "architect",
          decisionActorId: context.actor.id,
          priorApproaches: issue.approaches.map((entry) => ({
            approachId: entry.approachId,
            failed: entry.failed,
            hypothesis: entry.hypothesis,
            diagnosticSet: [...entry.diagnosticSet],
            evidenceIds: [...entry.evidenceIds],
            failureEvidenceIds: [...(entry.failureEvidenceIds ?? [])],
          })),
          decision: {
            approachId: input.approachId,
            repeat: input.repeat,
            hypothesis: input.hypothesis,
            diagnosticSet: [...input.diagnosticSet],
            evidenceIds: [...input.evidenceIds],
          },
          ...(known !== undefined ? { knownEvidenceIds: known } : {}),
          ...(evidenceContentDigests ? { evidenceContentDigests } : {}),
        });
      } catch (error) {
        return errorOutput("invalid_repair_approach_decision", error instanceof Error ? error.message : String(error));
      }
      // T6b repair (B4): recording the decision does NOT end the turn,
      // so the instructed record-then-plan sequence completes in one
      // turn. The reducer re-validates as a backstop.
      return appendEvent(store, {
        runId: context.runId,
        type: "repair.approach_decided",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `repair-approach:${input.issueId}:${input.approachId}:${input.repeat ? "repeat" : "new"}:${input.evidenceIds.join(",")}`,
        payload: {
          issueId: input.issueId,
          approachId: input.approachId,
          repeat: input.repeat,
          hypothesis: input.hypothesis,
          diagnosticSet: [...input.diagnosticSet],
          evidenceIds: [...input.evidenceIds],
          ...(evidenceContentDigests ? { contentPolicyVersion: 1, evidenceContentDigests } : {}),
        },
      });
    },
  });
}

interface RecordExternalBlockerInput {
  issueId: string;
  acceptanceCondition: string;
  evidence: string[];
  attemptedResolutions: string[];
  requiredOwnerAction: string;
}

function recordExternalBlockerTool(
  store: SchedulerStore,
  clock: () => string,
  evidenceStore?: EvidenceStore,
): NativeTool<RecordExternalBlockerInput> {
  return lifecycleTool({
    name: "record_external_blocker",
    description: "Record a proven external blocker for a repair issue with its exact acceptance condition, evidence, attempted resolutions and required owner action",
    schema: objectSchema({
      issueId: { type: "string", minLength: 1 },
      acceptanceCondition: { type: "string", minLength: 1 },
      evidence: { type: "array", items: { type: "string", minLength: 1 } },
      attemptedResolutions: { type: "array", items: { type: "string", minLength: 1 } },
      requiredOwnerAction: { type: "string", minLength: 1 },
    }, ["issueId", "acceptanceCondition", "evidence", "attemptedResolutions", "requiredOwnerAction"]),
    validate: (input) => validateObject<RecordExternalBlockerInput>(input, (value) => {
      const evidence = stringList(value.evidence);
      const attemptedResolutions = stringList(value.attemptedResolutions);
      if (!nonEmpty(value.issueId) || !nonEmpty(value.acceptanceCondition) ||
          !evidence || evidence.length === 0 || !attemptedResolutions || attemptedResolutions.length === 0 ||
          !nonEmpty(value.requiredOwnerAction)) return null;
      return { issueId: value.issueId, acceptanceCondition: value.acceptanceCondition, evidence, attemptedResolutions, requiredOwnerAction: value.requiredOwnerAction };
    }, "issueId, acceptanceCondition, non-empty evidence and attemptedResolutions, and requiredOwnerAction are required"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const issue = projection.repairIssues?.[input.issueId];
      if (!issue) return errorOutput("unknown_repair_issue", "External blocker requires the current durable issue.");
      // T6b repair (N7): blocker evidence must exist in the evidence store.
      if (evidenceStore) {
        const known = new Set(evidenceStore.getByIds({ runId: context.runId, ids: input.evidence }).map((record) => record.id));
        const fabricated = input.evidence.find((id) => !known.has(id));
        if (fabricated !== undefined) return errorOutput("unknown_evidence", `External blocker cites unknown evidence id ${fabricated}.`);
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "repair.external_blocker_recorded",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `repair-blocker:${input.issueId}`,
        payload: {
          issueId: input.issueId,
          acceptanceCondition: input.acceptanceCondition,
          evidence: [...input.evidence],
          attemptedResolutions: [...input.attemptedResolutions],
          requiredOwnerAction: input.requiredOwnerAction,
        },
      }, {
        type: "architect_action",
        action: "verification_repairs_planned",
        referenceId: input.issueId,
      });
    },
  });
}

function planVerifierRepairsTool(
  store: SchedulerStore,
  clock: () => string,
  toolOptions?: RepairPlanningToolOptions,
): NativeTool<PlanVerifierRepairsInput> {
  return lifecycleTool({
    name: "plan_verifier_repairs",
    description:
      "Atomically create narrowly scoped worker tasks for every criterion rejected by the current independent verifier",
    schema: objectSchema({
      reviewId: { type: "string", minLength: 1 },
      targetRevision: { type: "string", minLength: 1 },
      tasks: {
        type: "array",
        minItems: 1,
        items: objectSchema({
          id: { type: "string", minLength: 1 },
          objective: { type: "string", minLength: 1 },
          criteria: {
            type: "array",
            minItems: 1,
            items: objectSchema({
              taskId: { type: "string", minLength: 1 },
              criterionId: { type: "string", minLength: 1 },
            }, ["taskId", "criterionId"]),
          },
          evidenceIds: { type: "array", items: { type: "string", minLength: 1 } },
          dependencies: { type: "array", items: { type: "string", minLength: 1 } },
          requiredCapabilities: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 1 },
          },
          acceptanceCriteria: {
            type: "array",
            minItems: 1,
            items: criterionSchema(),
          },
        }, [
          "id",
          "objective",
          "criteria",
          "evidenceIds",
          "dependencies",
          "requiredCapabilities",
          "acceptanceCriteria",
        ]),
      },
    }, ["reviewId", "targetRevision", "tasks"]),
    validate: validateVerifierRepairPlan,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const current = projection.verifier?.current;
      if (
        !current || current.state !== "current" ||
        current.status !== "submitted" || current.verdict?.satisfied !== false ||
        current.reviewId !== input.reviewId ||
        current.targetRevision !== input.targetRevision ||
        projection.integrationRevision !== input.targetRevision
      ) {
        return errorOutput(
          "stale_verifier_repair_plan",
          "Verifier repairs must reference the current unsatisfied independent verdict.",
        );
      }
      if (current.repairTaskIds) {
        if (verifierRepairPlanMatches(
          projection.tasks,
          current.repairTaskIds,
          input.tasks,
        )) {
          return {
            content: [{
              type: "json",
              value: { repairTaskIds: [...current.repairTaskIds] },
            }],
            isError: false,
            lifecycle: {
              type: "architect_action",
              action: "verification_repairs_planned",
              referenceId: current.reviewId,
            },
          };
        }
        return errorOutput(
          "conflicting_verifier_repair_plan",
          "Verifier repairs already have a conflicting durable plan.",
        );
      }
      // T6b repair (B4/B5): require a live recorded decision for every
      // member criterion issue and charge one cycle per member on
      // dispatch. Legacy runs bypass the gate and the charge unchanged.
      if (projection.planningPolicyVersion === 1) {
        const members = repairMemberIssues(toolProjectId(toolOptions, context.runId), input.tasks.flatMap((task) => task.criteria.map((criterion) => `verifier:${criterion.taskId}:${criterion.criterionId}`)));
        const taskEvidence = [...new Set(input.tasks.flatMap((task) => task.evidenceIds))];
        // T6b repair (N7): repair tasks cite durable evidence.
        if (toolOptions?.evidenceStore) {
          const known = new Set(toolOptions.evidenceStore.getByIds({ runId: context.runId, ids: taskEvidence }).map((record) => record.id));
          const fabricated = taskEvidence.find((id) => !known.has(id));
          if (fabricated !== undefined) return errorOutput("unknown_evidence", `Repair tasks cite unknown evidence id ${fabricated}.`);
        }
        // T6b repair (R4-B1): validate EVERY member before charging ANY
        // (same partial-dispatch deadlock as the final-verification loop).
        const validated: Array<{ member: (typeof members)[number]; live: { approachId: string; hypothesis: string; evidenceIds: string[] }; evidenceIds: string[] }> = [];
        for (const member of members) {
          const issue = projection.repairIssues?.[member.issueId];
          if (issue?.externalBlocker) {
            return errorOutput("repair_external_blocker", `Issue ${member.rootCause} has a recorded external blocker; no futile dispatch.`);
          }
          if (issue && issue.used >= issue.limit) {
            return errorOutput("repair_issue_budget_exhausted", `Issue ${member.rootCause} used ${issue.used}/${issue.limit} repair cycles.`);
          }
          const live = requireLiveRepairDecision(issue, member.issueId, member.rootCause);
          if ("isError" in live) return live;
          const evidenceIds = [...new Set([...live.evidenceIds, ...taskEvidence])];
          if (evidenceIds.length === 0) {
            return errorOutput("repair_charge_evidence_required", `Dispatch for ${member.rootCause} requires durable evidence.`);
          }
          validated.push({ member, live, evidenceIds });
        }
        for (const { member, live, evidenceIds } of validated) {
          chargeRepairDispatch(store, context.runId, clock(), [member], {
            hypothesis: live.hypothesis,
            evidenceIds,
            approachId: live.approachId,
            idempotencyKey: current.reviewId,
          });
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "verifier.repairs_planned",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `verifier-repairs:${current.reviewId}`,
        payload: {
          reviewId: input.reviewId,
          targetRevision: input.targetRevision,
          revision: projection.planRevision + 1,
          tasks: input.tasks.map((task) => ({
            ...task,
            criteria: task.criteria.map((criterion) => ({ ...criterion })),
            evidenceIds: [...task.evidenceIds],
            dependencies: [...task.dependencies],
            requiredCapabilities: [...task.requiredCapabilities],
            acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })),
          })),
        },
      }, {
        type: "architect_action",
        action: "verification_repairs_planned",
        referenceId: current.reviewId,
      });
    },
  });
}

function recordTestIntegrityReasonTool(store: SchedulerStore, clock: () => string): NativeTool<{
  id: string; taskId: string; reason: string; allowedChanges: string[]; minimumExecuted: number;
}> {
  return lifecycleTool({
    name: "record_test_integrity_reason",
    description: "Record an explicit test command/configuration/count change reason tied to the current failed boundary and ready plan; then recheck through the normal boundary resolution tool. This cannot fabricate missing test evidence.",
    schema: objectSchema({ id: { type: "string", minLength: 1 }, taskId: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1 },
      allowedChanges: { type: "array", minItems: 1, items: { type: "string", enum: ["test_command_changed", "test_config_changed", "suite_shrank"] } },
      minimumExecuted: { type: "integer", minimum: 1 } }, ["id", "taskId", "reason", "allowedChanges", "minimumExecuted"]),
    validate: (input) => validateObject(input, (value) => {
      if (!nonEmpty(value.id) || !nonEmpty(value.taskId) || !nonEmpty(value.reason) || !Array.isArray(value.allowedChanges) || !value.allowedChanges.length ||
        value.allowedChanges.some((code) => !["test_command_changed", "test_config_changed", "suite_shrank"].includes(String(code))) || !Number.isSafeInteger(value.minimumExecuted) || Number(value.minimumExecuted) < 1) return null;
      return { id: value.id, taskId: value.taskId, reason: value.reason, allowedChanges: value.allowedChanges as string[], minimumExecuted: value.minimumExecuted as number };
    }, "id, taskId, reason, permitted changes and a positive minimum executed count are required"),
    execute: async (input, context) => appendEvent(store, { runId: context.runId, type: "delivery.test_integrity_exception_recorded",
      occurredAt: clock(), actor: { role: "architect", id: context.actor.id }, idempotencyKey: `test-integrity-reason:${input.id}`,
      payload: { ...input } }, { type: "architect_action", action: "test_integrity_reason_recorded", referenceId: input.id }),
  });
}

interface ResolveDeliveryBoundaryFailureInput {
  taskId: string;
  boundaryId: string;
  resolution: "recheck" | "repair_planned";
  rationale: string;
  tasks?: Array<{
    id: string;
    objective: string;
    dependencies: string[];
    requiredCapabilities: string[];
    acceptanceCriteria: AcceptanceCriterion[];
  }>;
}

/**
 * T6a (B3/B4): the Architect's legal responses to a failed or unknown
 * integrated-boundary check. `recheck` grants one more run on the same
 * integration revision (once per revision); `repair_planned` creates repair
 * tasks bound to the failed task's parent contract. The task stays
 * `integrated` and unaccepted until a later boundary passes.
 */
function resolveDeliveryBoundaryFailureTool(
  store: SchedulerStore,
  clock: () => string,
  toolOptions?: RepairPlanningToolOptions,
): NativeTool<ResolveDeliveryBoundaryFailureInput> {
  return lifecycleTool({
    name: "resolve_delivery_boundary_failure",
    description:
      "Resolve a failed or unknown post-integration boundary check: recheck once on the same revision, or plan repair tasks",
    schema: objectSchema({
      taskId: { type: "string", minLength: 1 },
      boundaryId: { type: "string", minLength: 1 },
      resolution: { type: "string", enum: ["recheck", "repair_planned"] },
      rationale: { type: "string", minLength: 1 },
      tasks: { type: "array", minItems: 1, items: taskSchema() },
    }, ["taskId", "boundaryId", "resolution", "rationale"]),
    validate: (input) => validateObject(input, (value) => {
      if (!nonEmpty(value.taskId) || !nonEmpty(value.boundaryId) || !nonEmpty(value.rationale)) return null;
      if (value.resolution !== "recheck" && value.resolution !== "repair_planned") return null;
      if (value.resolution === "recheck") {
        if (value.tasks !== undefined) return null;
        return {
          taskId: value.taskId,
          boundaryId: value.boundaryId,
          resolution: "recheck" as const,
          rationale: value.rationale,
        };
      }
      if (!Array.isArray(value.tasks) || value.tasks.length === 0) return null;
      const tasks: NonNullable<ResolveDeliveryBoundaryFailureInput["tasks"]> = [];
      for (const candidate of value.tasks) {
        if (!isRecord(candidate) || !nonEmpty(candidate.id) || !nonEmpty(candidate.objective)) return null;
        const dependencies = stringList(candidate.dependencies);
        const requiredCapabilities = stringList(candidate.requiredCapabilities);
        const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
        if (!dependencies || !requiredCapabilities || !acceptanceCriteria) return null;
        tasks.push({ id: candidate.id, objective: candidate.objective, dependencies, requiredCapabilities, acceptanceCriteria });
      }
      return {
        taskId: value.taskId,
        boundaryId: value.boundaryId,
        resolution: "repair_planned" as const,
        rationale: value.rationale,
        tasks,
      };
    }, "taskId, boundaryId, resolution, rationale, and repair tasks for repair_planned are required"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const boundary = latestBoundary(projection.delivery, input.taskId);
      const resolutionGeneration = boundary?.boundaryId === input.boundaryId
        ? boundaryResolutionGeneration(boundary)
        : 1;
      // T6b repair (B4/B5): a repair_planned resolution is a repair
      // dispatch: require a live recorded decision per failed check and
      // charge one cycle per member. Rechecks plan no correction and
      // charge nothing. Legacy runs bypass the gate and the charge.
      if (projection.planningPolicyVersion === 1 && input.resolution === "repair_planned" && input.tasks) {
        // T6b repair (R4-B1/NB-1): validate the resolution itself BEFORE any
        // charge — a resolve for a stale boundary, a consumed generation, or
        // an already-resolved boundary must refuse with nothing charged.
        const resolvable = boundary !== undefined &&
          boundary.boundaryId === input.boundaryId &&
          boundaryNeedsArchitect(boundary, (id) => projection.tasks[id]?.status) &&
          boundary.integrationRevision === projection.integrationRevision &&
          projection.tasks[input.taskId]?.status === "integrated" &&
          projection.delivery?.taskAcceptances[input.taskId] === undefined &&
          resolutionGeneration === boundaryResolutionGeneration(boundary);
        if (!resolvable) {
          return errorOutput(
            "stale_delivery_boundary_resolution",
            "Only the current failed boundary awaiting the Architect can be resolved.",
          );
        }
        // T6b repair (R3-B1): per-task, per-check keys via the shared
        // helper — the same identity the kernel opened before this turn.
        const failedChecks = (boundary?.checks ?? []).filter((check) => check.outcome !== "passed");
        const failedKeys = failedChecks.length > 0 ? failedChecks.map((check) => deliveryBoundaryRootCause({ taskId: input.taskId, checkId: check.checkId, failingIds: check.report?.failingTestIds })) : [deliveryBoundaryRootCause({ taskId: input.taskId, checkId: input.boundaryId })];
        const members = repairMemberIssues(toolProjectId(toolOptions, context.runId), failedKeys);
        const checkEvidence = [...new Set(failedChecks.flatMap((check) => check.evidenceIds))];
        // T6b repair (R4-B1): validate EVERY member before charging ANY
        // (same partial-dispatch deadlock as the other two loops).
        const validated: Array<{ member: (typeof members)[number]; live: { approachId: string; hypothesis: string; evidenceIds: string[] }; evidenceIds: string[] }> = [];
        for (const member of members) {
          const issue = projection.repairIssues?.[member.issueId];
          if (issue?.externalBlocker) {
            return errorOutput("repair_external_blocker", `Issue ${member.rootCause} has a recorded external blocker; no futile dispatch.`);
          }
          if (issue && issue.used >= issue.limit) {
            return errorOutput("repair_issue_budget_exhausted", `Issue ${member.rootCause} used ${issue.used}/${issue.limit} repair cycles.`);
          }
          const live = requireLiveRepairDecision(issue, member.issueId, member.rootCause);
          if ("isError" in live) return live;
          const evidenceIds = [...new Set([...live.evidenceIds, ...checkEvidence])];
          if (evidenceIds.length === 0) {
            return errorOutput("repair_charge_evidence_required", `Dispatch for ${member.rootCause} requires durable evidence.`);
          }
          validated.push({ member, live, evidenceIds });
        }
        for (const { member, live, evidenceIds } of validated) {
          chargeRepairDispatch(store, context.runId, clock(), [member], {
            hypothesis: live.hypothesis,
            evidenceIds,
            approachId: live.approachId,
            idempotencyKey: `${input.boundaryId}:${resolutionGeneration}`,
          });
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "delivery.boundary_failure_resolved",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `delivery-boundary-resolution:${input.boundaryId}:${resolutionGeneration}`,
        payload: {
          taskId: input.taskId,
          boundaryId: input.boundaryId,
          resolutionGeneration,
          resolution: input.resolution,
          rationale: input.rationale,
          ...(input.tasks
            ? {
                revision: projection.planRevision + 1,
                tasks: input.tasks.map((task) => ({
                  ...task,
                  dependencies: [...task.dependencies],
                  requiredCapabilities: [...task.requiredCapabilities],
                  acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })),
                })),
              }
            : {}),
        },
      }, {
        type: "architect_action",
        action: "delivery_boundary_failure_resolved",
        referenceId: input.boundaryId,
      });
    },
  });
}

function validateVerifierRepairPlan(
  input: unknown,
): ValidationResult<PlanVerifierRepairsInput> {
  return validateObject(input, (value) => {
    if (
      !nonEmpty(value.reviewId) || !nonEmpty(value.targetRevision) ||
      !Array.isArray(value.tasks) || value.tasks.length === 0
    ) return null;
    const tasks: VerifierRepairTaskInput[] = [];
    for (const candidate of value.tasks) {
      if (
        !isRecord(candidate) || !nonEmpty(candidate.id) ||
        !nonEmpty(candidate.objective) || !Array.isArray(candidate.criteria) ||
        candidate.criteria.length === 0
      ) return null;
      const criteria: Array<{ taskId: string; criterionId: string }> = [];
      for (const item of candidate.criteria) {
        if (!isRecord(item) || !nonEmpty(item.taskId) || !nonEmpty(item.criterionId)) {
          return null;
        }
        criteria.push({ taskId: item.taskId, criterionId: item.criterionId });
      }
      const criterionKeys = criteria.map(
        (criterion) => `${criterion.taskId}\u0000${criterion.criterionId}`,
      );
      const evidenceIds = stringList(candidate.evidenceIds);
      const dependencies = stringList(candidate.dependencies);
      const requiredCapabilities = stringList(candidate.requiredCapabilities);
      const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
      if (
        new Set(criterionKeys).size !== criterionKeys.length ||
        !evidenceIds || new Set(evidenceIds).size !== evidenceIds.length ||
        !dependencies || !requiredCapabilities || requiredCapabilities.length === 0 ||
        !acceptanceCriteria
      ) return null;
      tasks.push({
        id: candidate.id,
        objective: candidate.objective,
        criteria: criteria.sort((left, right) =>
          left.taskId.localeCompare(right.taskId) ||
          left.criterionId.localeCompare(right.criterionId)
        ),
        evidenceIds: [...evidenceIds].sort(),
        dependencies: [...dependencies].sort(),
        requiredCapabilities: [...requiredCapabilities].sort(),
        acceptanceCriteria,
      });
    }
    if (new Set(tasks.map((task) => task.id)).size !== tasks.length) return null;
    return {
      reviewId: value.reviewId,
      targetRevision: value.targetRevision,
      tasks: tasks.sort((left, right) => left.id.localeCompare(right.id)),
    };
  }, "current verifier provenance and at least one valid scoped repair task are required");
}

function verifierRepairPlanMatches(
  tasks: Record<string, BuildTask>,
  ids: readonly string[],
  proposed: readonly VerifierRepairTaskInput[],
): boolean {
  if (ids.length !== proposed.length) return false;
  return proposed.every((candidate) => {
    const task = tasks[candidate.id];
    return task?.kind === "verification_repair" &&
      task.objective === candidate.objective &&
      JSON.stringify(task.dependencies) === JSON.stringify(candidate.dependencies) &&
      JSON.stringify(task.requiredCapabilities) ===
        JSON.stringify(candidate.requiredCapabilities) &&
      JSON.stringify(task.acceptanceCriteria) ===
        JSON.stringify(candidate.acceptanceCriteria) &&
      JSON.stringify(task.verifierRepair?.criteria) ===
        JSON.stringify(candidate.criteria) &&
      JSON.stringify(task.verifierRepair?.evidenceIds) ===
        JSON.stringify(candidate.evidenceIds);
  });
}

function reviewFinalVerificationTool(
  store: SchedulerStore,
  clock: () => string,
  evidenceStore?: EvidenceStore,
): NativeTool<ReviewFinalVerificationInput> {
  return lifecycleTool({
    name: "review_final_verification",
    description: "Record the Architect's category-level semantic decision for the current verified integration revision",
    schema: objectSchema({
      taskId: { type: "string", minLength: 1 },
      generationId: { type: "string", minLength: 1 },
      targetRevision: { type: "string", minLength: 1 },
      submissionId: { type: "string", minLength: 1 },
      attempt: { type: "integer", minimum: 1 },
      decision: { type: "string", enum: ["approved", "repair_required"] },
      summary: { type: "string", minLength: 1 },
      architectRisk: { type: "string", enum: ["low", "high"] },
      architectRiskRationale: { type: "string", minLength: 1 },
      categoryReviews: {
        type: "array",
        minItems: FINAL_VERIFICATION_CATEGORIES.length,
        maxItems: FINAL_VERIFICATION_CATEGORIES.length,
        items: objectSchema({
          category: { type: "string", enum: [...FINAL_VERIFICATION_CATEGORIES] },
          verdict: { type: "string", enum: ["approved", "repair_required"] },
          rationale: { type: "string", minLength: 1 },
          evidenceIds: {
            type: "array",
            items: { type: "string", minLength: 1 },
          },
        }, ["category", "verdict", "rationale", "evidenceIds"]),
      },
    }, [
      "taskId",
      "generationId",
      "targetRevision",
      "submissionId",
      "attempt",
      "decision",
      "summary",
      "architectRisk",
      "architectRiskRationale",
      "categoryReviews",
    ]),
    validate: validateFinalVerificationReview,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const current = projection.finalVerification?.current;
      if (
        !current ||
        current.taskId !== input.taskId ||
        current.generationId !== input.generationId ||
        current.targetRevision !== input.targetRevision ||
        current.targetRevision !== projection.integrationRevision
      ) {
        return errorOutput(
          "stale_final_verification_review",
          "Final verification review must reference the current generation and integration revision.",
        );
      }
      if (
        !current.submission ||
        current.submission.submissionId !== input.submissionId ||
        current.submission.attempt !== input.attempt ||
        !current.submissionResult ||
        current.submissionResult.green !== true
      ) {
        return errorOutput(
          "final_verification_submission_not_green",
          "Final verification review requires the current fully executed mechanically green submission.",
        );
      }
      if (!current.review || current.review.status !== "requested") {
        if (
          current.review?.status === input.decision &&
          current.review.decision &&
          sameSemanticReview(current.review.decision, input)
        ) {
          return {
            content: [{ type: "json", value: current.review }],
            isError: false,
            lifecycle: {
              type: "architect_action",
              action: "final_verification_review_decided",
              referenceId: input.generationId,
            },
          };
        }
        return errorOutput(
          "final_verification_review_unavailable",
          "Final verification review is not currently requested or was already decided differently.",
        );
      }
      if (isVerificationPlanV2(current.plan)) {
        return errorOutput(
          "final_verification_contract_mismatch",
          "This generation is a list of checks: review each check by its checkId.",
        );
      }
      const checks = new Map(
        (current.submissionResult as FinalVerificationSubmission).checks.map((check) => [check.category, check]),
      );
      for (const review of input.categoryReviews) {
        const check = checks.get(review.category);
        if (!check || (!check.green && !check.notRun)) {
          return errorOutput(
            "final_verification_check_not_green",
            `Final verification category ${review.category} is not mechanically green.`,
          );
        }
        // VF2: the Runner recorded the check as not run because its tool is missing.
        if (check.notRun && review.verdict === "repair_required") {
          return errorOutput(
            "final_verification_check_not_run",
            `Final verification category ${review.category} was not run because ${check.notRun.tool} is missing; a task cannot repair a missing tool. Approve it and say what was not verified.`,
          );
        }
        const expected = [...check.evidenceIds].sort();
        const cited = [...new Set(review.evidenceIds)].sort();
        if (check.status === "required" && !check.notRun && expected.length === 0) {
          return errorOutput(
            "missing_final_verification_evidence",
            `Required final verification category ${review.category} has no persisted evidence.`,
          );
        }
        if (JSON.stringify(expected) !== JSON.stringify(cited)) {
          return errorOutput(
            "invalid_final_verification_evidence",
            `Final verification category ${review.category} cites unknown or incomplete evidence.`,
          );
        }
      }
      const evidenceIds = input.categoryReviews.flatMap((review) => review.evidenceIds);
      if (evidenceIds.length > 0) {
        if (!evidenceStore) {
          return errorOutput("evidence_store_required", "Final verification review requires the durable evidence store.");
        }
        const records = evidenceStore.getByIds({
          runId: context.runId,
          taskId: current.taskId,
          ids: [...new Set(evidenceIds)],
        });
        if (records.length !== new Set(evidenceIds).size) {
          return errorOutput(
            "invalid_final_verification_evidence",
            "Final verification review cites missing or foreign evidence.",
          );
        }
      }
      return appendFinalVerificationReview(store, clock, context, input);
    },
  });
}

function appendFinalVerificationReview(
  store: SchedulerStore,
  clock: () => string,
  context: ToolExecutionContext,
  input: ReviewFinalVerificationInput,
): ToolExecutionOutput {
  return appendEvent(store, {
    runId: context.runId,
    type: "final_verification.review_decided",
    occurredAt: clock(),
    actor: { role: "architect", id: context.actor.id },
    idempotencyKey: `final-verification-review:${input.generationId}`,
    payload: {
      ...input,
      reviewId: `final-verification-review:${input.generationId}`,
      categoryReviews: input.categoryReviews.map((review) => ({
        ...review,
        evidenceIds: [...review.evidenceIds],
      })),
    },
  }, {
    type: "architect_action",
    action: "final_verification_review_decided",
    referenceId: input.generationId,
  });
}

function validateFinalVerificationReview(
  input: unknown,
): ValidationResult<ReviewFinalVerificationInput> {
  return validateObject(input, (value) => {
    if (
      !nonEmpty(value.taskId) ||
      !nonEmpty(value.generationId) ||
      !nonEmpty(value.targetRevision) ||
      !nonEmpty(value.submissionId) ||
      !positiveInteger(value.attempt) ||
      (value.decision !== "approved" && value.decision !== "repair_required") ||
      !nonEmpty(value.summary) ||
      (value.architectRisk !== "low" && value.architectRisk !== "high") ||
      !nonEmpty(value.architectRiskRationale) ||
      !Array.isArray(value.categoryReviews)
    ) return null;
    const categoryReviews: FinalVerificationCategoryReviewInput[] = [];
    for (const candidate of value.categoryReviews) {
      if (!isRecord(candidate)) return null;
      if (!FINAL_VERIFICATION_CATEGORIES.includes(candidate.category as FinalVerificationCategory)) return null;
      if (candidate.verdict !== "approved" && candidate.verdict !== "repair_required") return null;
      if (!nonEmpty(candidate.rationale)) return null;
      const evidenceIds = stringList(candidate.evidenceIds);
      if (!evidenceIds || new Set(evidenceIds).size !== evidenceIds.length) return null;
      categoryReviews.push({
        category: candidate.category as FinalVerificationCategory,
        verdict: candidate.verdict,
        rationale: candidate.rationale,
        evidenceIds,
      });
    }
    if (
      categoryReviews.length !== FINAL_VERIFICATION_CATEGORIES.length ||
      new Set(categoryReviews.map((review) => review.category)).size !== FINAL_VERIFICATION_CATEGORIES.length
    ) return null;
    const reviewsByCategory = new Map(
      categoryReviews.map((review) => [review.category, review]),
    );
    const canonicalCategoryReviews = FINAL_VERIFICATION_CATEGORIES.map(
      (category) => reviewsByCategory.get(category)!,
    );
    const repairCount = canonicalCategoryReviews.filter(
      (review) => review.verdict === "repair_required",
    ).length;
    if (
      (value.decision === "approved" && repairCount > 0) ||
      (value.decision === "repair_required" && repairCount === 0)
    ) return null;
    return {
      taskId: value.taskId,
      generationId: value.generationId,
      targetRevision: value.targetRevision,
      submissionId: value.submissionId,
      attempt: value.attempt,
      decision: value.decision,
      summary: value.summary,
      architectRisk: value.architectRisk,
      architectRiskRationale: value.architectRiskRationale,
      categoryReviews: canonicalCategoryReviews,
    };
  }, "current final verification identity, decision, summary, and exactly one valid review per category are required");
}

function sameSemanticReview(
  decision: import("./scheduler-store.js").FinalVerificationReviewDecisionProjection,
  input: ReviewFinalVerificationInput,
): boolean {
  return decision.decision === input.decision &&
    decision.summary === input.summary &&
    decision.targetRevision === input.targetRevision &&
    decision.architectRisk.risk === input.architectRisk &&
    decision.architectRisk.rationale === input.architectRiskRationale &&
    decision.architectRisk.source === "architect" &&
    JSON.stringify(decision.categoryReviews) === JSON.stringify(input.categoryReviews);
}

function validSmokeStep(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const step = value as Record<string, unknown>;
  return nonEmpty(step.label) && nonEmpty(step.executable) && Array.isArray(step.args) &&
    step.args.every((arg) => typeof arg === "string") && (step.timeoutMs === undefined || Number.isSafeInteger(step.timeoutMs));
}

const PLAN_FINAL_VERIFICATION_V2_DESCRIPTION = [
  "Create the kernel-owned final verification for the current canonical integration revision as your list of checks.",
  "The Runner suggests checks (the prefill): the project's own from aiboard-validation.json (origin project), or what it detected when the project declares none; keep each one, change it, or list it in skipped with a reason; then add checks of your own for what the acceptance criteria and README say a user does.",
  "Each check has an id (lowercase, no colon), a label, a kind (build, tests, start or other) and either run {executable, args, cwd?, timeoutMs?} or start {executable, args, ready, steps?}.",
  "start runs the program the user runs: ready is {http: {path, status}} on the Runner-leased port ({port} in args), {outputLine} the program prints, or {exitCode} for a CLI that runs and exits; steps then run in order against it and each must exit 0.",
  "To check pages in a browser, the program is playwright-cli-session (no args, ready {outputLine: \"Daemon listening on\"}) and the steps run playwright-cli commands (the playwright-cli skill).",
  "outputs keeps files the commands write (screenshots, reports) as evidence. origin, mandatory and environment are the Runner's; a mandatory check cannot be skipped or changed, and a suggested check keeps its environment when you change its command.",
  "Checks whose commands you wrote need full access.",
].join(" ");

function planFinalVerificationV2Tool(
  store: SchedulerStore,
  clock: () => string,
  profileFor: ArchitectToolsOptions["finalVerificationProfileFor"],
  discardProfile: ArchitectToolsOptions["discardFinalVerificationProfile"],
  withPlan: ArchitectToolsOptions["finalVerificationWithPlan"],
  architectCommands: boolean,
): NativeTool<PlanFinalVerificationV2Input> {
  return lifecycleTool({
    name: "plan_final_verification",
    description: PLAN_FINAL_VERIFICATION_V2_DESCRIPTION,
    schema: objectSchema({ plan: verificationPlanV2Schema() }, ["plan"]),
    validate: (input) => validateObject(
      input,
      (value) => isRecord(value.plan) ? { plan: value.plan } : null,
      "plan must be { version: 2, checks, skipped }",
    ),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      if (projection.verificationContractVersion !== 2) {
        return errorOutput(
          "final_verification_contract_mismatch",
          "This run started before the list of checks and keeps the four fixed categories.",
        );
      }
      const implementationTasks = Object.values(projection.tasks).filter(
        (task) => task.kind !== "final_verification",
      );
      if (implementationTasks.some((task) => task.status !== "integrated" && task.status !== "cancelled")) {
        return errorOutput(
          "implementation_tasks_not_terminal",
          "Final verification cannot be planned until every implementation task is integrated or cancelled.",
        );
      }
      if (!projection.integrationRevision) {
        return errorOutput("integration_revision_required", "Final verification requires a canonical integration revision.");
      }
      if (!profileFor || !withPlan) {
        return errorOutput(
          "final_verification_profile_unavailable",
          "Final verification requires a runner-owned exact-revision execution profile authority.",
        );
      }
      let inspected: FinalVerificationExecutionProfile;
      try {
        inspected = cloneFinalVerificationExecutionProfile(await profileFor(projection.integrationRevision));
      } catch (error) {
        return errorOutput("final_verification_profile_unavailable", error instanceof Error ? error.message : String(error));
      }
      const refuse = async (
        profile: FinalVerificationExecutionProfile,
        code: string,
        message: string,
        issues?: string[],
      ): Promise<ToolExecutionOutput> => {
        if (discardProfile) {
          try { await discardProfile(profile); }
          catch (error) {
            return errorOutput("final_verification_profile_cleanup_failed", error instanceof Error ? error.message : String(error));
          }
        }
        return errorOutput(code, message, issues);
      };
      const suggestions = verificationSuggestionsForProfile(inspected).map((suggestion) => suggestion.check);
      const completed = completeVerificationPlanV2(input.plan, suggestions);
      if (!completed.ok) {
        return await refuse(inspected, "final_verification_plan_invalid", completed.issues.join(" "), completed.issues);
      }
      if (!architectCommands) {
        const named = completed.plan.checks.filter((check) => verificationCheckNamesArchitectCommands(
          check,
          suggestions.find((suggestion) => suggestion.id === check.id),
        ));
        if (named.length > 0) {
          return await refuse(
            inspected,
            "final_verification_commands_need_full_access",
            `Checks ${named.map((check) => check.id).join(", ")} run commands you wrote. That needs full access, where the Runner may launch them without a per-command approval. Keep the Runner's suggested commands, or skip a suggestion with a reason.`,
          );
        }
      }
      let executionProfile: FinalVerificationExecutionProfile;
      try {
        executionProfile = cloneFinalVerificationExecutionProfile(await withPlan(inspected, completed.plan));
      } catch (error) {
        return await refuse(inspected, "final_verification_plan_unresolvable", error instanceof Error ? error.message : String(error));
      }
      const revisionKey = shortHash(projection.integrationRevision);
      const planVersion = (projection.finalVerification?.history.length ?? 0) + 1;
      const generationSuffix = planVersion === 1 ? "" : `-${planVersion}`;
      try {
        const output = appendEvent(store, {
          runId: context.runId,
          type: "final_verification.generation_created",
          occurredAt: clock(),
          actor: { role: "runner", id: "build-runtime" },
          idempotencyKey: `final-verification-plan:${projection.integrationRevision}${generationSuffix}`,
          payload: {
            taskId: `final-verification-${revisionKey}${generationSuffix}`,
            generationId: `final-verification-generation-${revisionKey}${generationSuffix}`,
            targetRevision: projection.integrationRevision,
            planVersion,
            plan: completed.plan,
            executionProfile,
          },
        }, {
          type: "architect_action",
          action: "final_verification_planned",
          referenceId: projection.integrationRevision,
        });
        if (output.isError && discardProfile) {
          try { await discardProfile(executionProfile); }
          catch (error) {
            return errorOutput("final_verification_profile_cleanup_failed", error instanceof Error ? error.message : String(error));
          }
        }
        return output;
      } catch (error) {
        if (discardProfile) await discardProfile(executionProfile);
        throw error;
      }
    },
  });
}

function reviewFinalVerificationV2Tool(
  store: SchedulerStore,
  clock: () => string,
  evidenceStore?: EvidenceStore,
): NativeTool<ReviewFinalVerificationV2Input> {
  return lifecycleTool({
    name: "review_final_verification",
    description: "Record the Architect's decision on each executed final-verification check for the current verified integration revision",
    schema: objectSchema({
      taskId: { type: "string", minLength: 1 },
      generationId: { type: "string", minLength: 1 },
      targetRevision: { type: "string", minLength: 1 },
      submissionId: { type: "string", minLength: 1 },
      attempt: { type: "integer", minimum: 1 },
      decision: { type: "string", enum: ["approved", "repair_required"] },
      summary: { type: "string", minLength: 1 },
      architectRisk: { type: "string", enum: ["low", "high"] },
      architectRiskRationale: { type: "string", minLength: 1 },
      // A plan whose suggestions were all skipped, or that had none, runs no check
      // and has nothing to review: the list may be empty. execute still needs one
      // review per executed check.
      checkReviews: {
        type: "array",
        items: objectSchema({
          checkId: { type: "string", minLength: 1 },
          verdict: { type: "string", enum: ["approved", "repair_required"] },
          rationale: { type: "string", minLength: 1 },
          evidenceIds: { type: "array", items: { type: "string", minLength: 1 } },
        }, ["checkId", "verdict", "rationale", "evidenceIds"]),
      },
    }, [
      "taskId", "generationId", "targetRevision", "submissionId", "attempt", "decision",
      "summary", "architectRisk", "architectRiskRationale", "checkReviews",
    ]),
    validate: validateFinalVerificationReviewV2,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const current = projection.finalVerification?.current;
      if (
        !current ||
        current.taskId !== input.taskId ||
        current.generationId !== input.generationId ||
        current.targetRevision !== input.targetRevision ||
        current.targetRevision !== projection.integrationRevision
      ) {
        return errorOutput(
          "stale_final_verification_review",
          "Final verification review must reference the current generation and integration revision.",
        );
      }
      if (!isVerificationPlanV2(current.plan)) {
        return errorOutput(
          "final_verification_contract_mismatch",
          "This generation keeps the four fixed categories: review each category.",
        );
      }
      if (
        !current.submission ||
        current.submission.submissionId !== input.submissionId ||
        current.submission.attempt !== input.attempt ||
        !current.submissionResult ||
        current.submissionResult.green !== true
      ) {
        return errorOutput(
          "final_verification_submission_not_green",
          "Final verification review requires the current fully executed mechanically green submission.",
        );
      }
      if (!current.review || current.review.status !== "requested") {
        if (
          current.review?.status === input.decision &&
          current.review.decision &&
          sameSemanticReviewV2(current.review.decision, input)
        ) {
          return {
            content: [{ type: "json", value: current.review }],
            isError: false,
            lifecycle: {
              type: "architect_action",
              action: "final_verification_review_decided",
              referenceId: input.generationId,
            },
          };
        }
        return errorOutput(
          "final_verification_review_unavailable",
          "Final verification review is not currently requested or was already decided differently.",
        );
      }
      // VF8: a known defect failed at its repair limit; the handoff lists it, so it is not reviewed.
      const knownDefects = finalVerificationKnownDefectIdsFrom(current, "failure");
      const executed = current.plan.checks.map((check) => check.id).filter((id) => !knownDefects.has(id));
      const skipped = new Set(current.plan.skipped.map((entry) => entry.checkId));
      const reviewed = new Set(input.checkReviews.map((review) => review.checkId));
      const missing = executed.filter((id) => !reviewed.has(id));
      if (missing.length > 0) {
        return errorOutput(
          "final_verification_review_incomplete",
          `Review every executed check exactly once; missing: ${missing.join(", ")}.`,
        );
      }
      const checks = new Map(
        (current.submissionResult.checks as readonly VerificationCheckResultV2[]).map((check) => [check.checkId, check]),
      );
      for (const review of input.checkReviews) {
        if (knownDefects.has(review.checkId)) {
          return errorOutput(
            "final_verification_check_known_defect",
            `Check ${review.checkId} still failed at its repair limit and is recorded as a known defect; leave it out of the review. The handoff lists it for the owner.`,
          );
        }
        if (skipped.has(review.checkId)) {
          return errorOutput(
            "final_verification_check_skipped",
            `Check ${review.checkId} was skipped in the plan, so it has no result to review.`,
          );
        }
        const check = checks.get(review.checkId);
        if (!check || !executed.includes(review.checkId) || check.outcome === "failed") {
          return errorOutput(
            "final_verification_check_not_green",
            `Final verification check ${review.checkId} is not planned or not mechanically green.`,
          );
        }
        // VF2: the Runner recorded the check as not run because its tool is missing.
        if (check.outcome === "not_run" && review.verdict === "repair_required") {
          const tool = check.notRun?.reason === "tool_missing" ? check.notRun.tool : "its tool";
          return errorOutput(
            "final_verification_check_not_run",
            `Final verification check ${review.checkId} was not run because ${tool} is missing; a task cannot repair a missing tool. Approve it and say what was not verified.`,
          );
        }
        const expected = [...check.evidenceIds].sort();
        const cited = [...new Set(review.evidenceIds)].sort();
        if (check.outcome === "passed" && expected.length === 0) {
          return errorOutput(
            "missing_final_verification_evidence",
            `Final verification check ${review.checkId} has no persisted evidence.`,
          );
        }
        if (JSON.stringify(expected) !== JSON.stringify(cited)) {
          return errorOutput(
            "invalid_final_verification_evidence",
            `Final verification check ${review.checkId} cites unknown or incomplete evidence.`,
          );
        }
      }
      const evidenceIds = input.checkReviews.flatMap((review) => review.evidenceIds);
      if (evidenceIds.length > 0) {
        if (!evidenceStore) {
          return errorOutput("evidence_store_required", "Final verification review requires the durable evidence store.");
        }
        const records = evidenceStore.getByIds({ runId: context.runId, taskId: current.taskId, ids: [...new Set(evidenceIds)] });
        if (records.length !== new Set(evidenceIds).size) {
          return errorOutput("invalid_final_verification_evidence", "Final verification review cites missing or foreign evidence.");
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "final_verification.review_decided",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `final-verification-review:${input.generationId}`,
        payload: {
          ...input,
          reviewId: `final-verification-review:${input.generationId}`,
          checkReviews: input.checkReviews.map((review) => ({ ...review, evidenceIds: [...review.evidenceIds] })),
        },
      }, {
        type: "architect_action",
        action: "final_verification_review_decided",
        referenceId: input.generationId,
      });
    },
  });
}

function validateFinalVerificationReviewV2(input: unknown): ValidationResult<ReviewFinalVerificationV2Input> {
  return validateObject(input, (value) => {
    if (
      !nonEmpty(value.taskId) ||
      !nonEmpty(value.generationId) ||
      !nonEmpty(value.targetRevision) ||
      !nonEmpty(value.submissionId) ||
      !positiveInteger(value.attempt) ||
      (value.decision !== "approved" && value.decision !== "repair_required") ||
      !nonEmpty(value.summary) ||
      (value.architectRisk !== "low" && value.architectRisk !== "high") ||
      !nonEmpty(value.architectRiskRationale) ||
      !Array.isArray(value.checkReviews) ||
      value.categoryReviews !== undefined
    ) return null;
    const checkReviews: FinalVerificationCheckReviewInput[] = [];
    for (const candidate of value.checkReviews) {
      if (!isRecord(candidate) || !nonEmpty(candidate.checkId)) return null;
      if (candidate.verdict !== "approved" && candidate.verdict !== "repair_required") return null;
      if (!nonEmpty(candidate.rationale)) return null;
      const evidenceIds = stringList(candidate.evidenceIds);
      if (!evidenceIds || new Set(evidenceIds).size !== evidenceIds.length) return null;
      checkReviews.push({ checkId: candidate.checkId, verdict: candidate.verdict, rationale: candidate.rationale, evidenceIds });
    }
    if (new Set(checkReviews.map((review) => review.checkId)).size !== checkReviews.length) return null;
    const repairCount = checkReviews.filter((review) => review.verdict === "repair_required").length;
    if (
      (value.decision === "approved" && repairCount > 0) ||
      (value.decision === "repair_required" && repairCount === 0)
    ) return null;
    return {
      taskId: value.taskId,
      generationId: value.generationId,
      targetRevision: value.targetRevision,
      submissionId: value.submissionId,
      attempt: value.attempt,
      decision: value.decision,
      summary: value.summary,
      architectRisk: value.architectRisk,
      architectRiskRationale: value.architectRiskRationale,
      checkReviews: checkReviews.sort((left, right) => left.checkId.localeCompare(right.checkId)),
    };
  }, "current final verification identity, decision, summary, and exactly one valid review per executed check are required");
}

function sameSemanticReviewV2(
  decision: import("./scheduler-store.js").FinalVerificationReviewDecisionProjection,
  input: ReviewFinalVerificationV2Input,
): boolean {
  return decision.decision === input.decision &&
    decision.summary === input.summary &&
    decision.targetRevision === input.targetRevision &&
    decision.architectRisk.risk === input.architectRisk &&
    decision.architectRisk.rationale === input.architectRiskRationale &&
    decision.architectRisk.source === "architect" &&
    JSON.stringify(decision.checkReviews) === JSON.stringify(input.checkReviews);
}

function planFinalVerificationTool(
  store: SchedulerStore,
  clock: () => string,
  profileFor?: ArchitectToolsOptions["finalVerificationProfileFor"],
  discardProfile?: ArchitectToolsOptions["discardFinalVerificationProfile"],
  runtimeSmokeFor?: ArchitectToolsOptions["finalVerificationRuntimeSmoke"],
): NativeTool<PlanFinalVerificationInput> {
  return lifecycleTool({
    name: "plan_final_verification",
    description: "Create the kernel-owned final-verification generation for the current canonical integration revision. For a required runtime_smoke the runner does not detect itself, pass runtimeSmoke: the runner starts that program on a leased loopback port (args carry {port}) and expects HTTP 200 from readinessPath. A server answering its health path proves little: script the user's workflow from the acceptance criteria and README as runtimeSmoke.steps, run in order against the live program, each of which must exit 0 — the documented commands exactly as a user types them, or a smoke script in the repository that drives the whole workflow.",
    schema: objectSchema({
      plan: finalVerificationPlanSchema(),
      runtimeSmoke: objectSchema({
        label: { type: "string", minLength: 1, description: "What is started, e.g. relay server." },
        executable: { type: "string", minLength: 1, description: "Program to run in the verification checkout, e.g. node." },
        args: { type: "array", items: { type: "string" }, description: "Arguments; one must contain {port}, the runner-leased port." },
        readinessPath: { type: "string", minLength: 1, description: "HTTP path probed on 127.0.0.1:{port} until it answers 200, e.g. /healthz." },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
        steps: {
          type: "array",
          maxItems: 8,
          description: "The user's workflow against the live program, in order; each step must exit 0. {port} in args is the program's port.",
          items: objectSchema({
            label: { type: "string", minLength: 1, description: "What the step proves, e.g. pair a connector." },
            executable: { type: "string", minLength: 1, description: "Program to run in the verification checkout, e.g. node." },
            args: { type: "array", items: { type: "string" } },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
          }, ["label", "executable", "args"]),
        },
      }, ["label", "executable", "args", "readinessPath"]),
    }, ["plan"]),
    validate: (input) => validateObject(input, (value) => {
      const validation = validateFinalVerificationPlan(value.plan);
      if (!validation.valid) return null;
      const smoke = value.runtimeSmoke as Record<string, unknown> | undefined;
      if (smoke !== undefined && (typeof smoke !== "object" || smoke === null || Array.isArray(smoke) ||
          !nonEmpty(smoke.label) || !nonEmpty(smoke.executable) || !nonEmpty(smoke.readinessPath) ||
          !Array.isArray(smoke.args) || smoke.args.some((arg) => typeof arg !== "string") ||
          (smoke.timeoutMs !== undefined && !Number.isSafeInteger(smoke.timeoutMs)) ||
          (smoke.steps !== undefined && (!Array.isArray(smoke.steps) || !smoke.steps.every(validSmokeStep))))) return null;
      return {
        plan: canonicalFinalVerificationPlan(planFinalVerification(value.plan)),
        ...(smoke ? { runtimeSmoke: {
          label: smoke.label as string, executable: smoke.executable as string, args: [...smoke.args as string[]],
          readinessPath: smoke.readinessPath as string, ...(smoke.timeoutMs !== undefined ? { timeoutMs: smoke.timeoutMs as number } : {}),
          ...(Array.isArray(smoke.steps) ? { steps: (smoke.steps as Array<Record<string, unknown>>).map((step) => ({
            label: step.label as string, executable: step.executable as string, args: [...step.args as string[]],
            ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs as number } : {}),
          })) } : {}),
        } } : {}),
      };
    }, "plan must explicitly and validly represent build, tests, runtime_smoke, and browser; runtimeSmoke, when given, needs label, executable, args (strings) and readinessPath, and each of its steps label, executable and args"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const implementationTasks = Object.values(projection.tasks).filter(
        (task) => task.kind !== "final_verification",
      );
      if (
        implementationTasks.some(
          (task) => task.status !== "integrated" && task.status !== "cancelled",
        )
      ) {
        return errorOutput(
          "implementation_tasks_not_terminal",
          "Final verification cannot be planned until every implementation task is integrated or cancelled.",
        );
      }
      if (!projection.integrationRevision) {
        return errorOutput(
          "integration_revision_required",
          "Final verification requires a canonical integration revision.",
        );
      }
      if (!profileFor) {
        return errorOutput(
          "final_verification_profile_unavailable",
          "Final verification requires a runner-owned exact-revision execution profile authority.",
        );
      }
      let executionProfile: FinalVerificationExecutionProfile;
      try {
        executionProfile = cloneFinalVerificationExecutionProfile(
          await profileFor(projection.integrationRevision),
        );
      } catch (error) {
        return errorOutput(
          "final_verification_profile_unavailable",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (input.runtimeSmoke) {
        const refuse = async (code: string, message: string) => {
          if (discardProfile) await discardProfile(executionProfile).catch(() => undefined);
          return errorOutput(code, message);
        };
        if (input.plan.checks.find((check) => check.category === "runtime_smoke")?.status !== "required") {
          return await refuse("runtime_smoke_not_required", "runtimeSmoke names the program for a required runtime_smoke check, and this plan marks runtime_smoke not_applicable.");
        }
        if (!runtimeSmokeFor) {
          return await refuse("runtime_smoke_spec_unavailable", "This run cannot start an Architect-named program for runtime_smoke: that needs full access, where the runner may launch it without per-command approval. Mark runtime_smoke not_applicable with a rationale, and keep any start-and-probe proof in the tests.");
        }
        try {
          executionProfile = await runtimeSmokeFor(executionProfile, input.runtimeSmoke);
        } catch (error) {
          return await refuse("runtime_smoke_spec_invalid", error instanceof Error ? error.message : String(error));
        }
      }
      const authoritativeValidation = validateFinalVerificationPlan(input.plan, {
        detectedSignals: executionProfile.detectedSignals,
      });
      if (!authoritativeValidation.valid) {
        if (discardProfile) {
          try { await discardProfile(executionProfile); }
          catch (error) {
            return errorOutput(
              "final_verification_profile_cleanup_failed",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return errorOutput(
          "final_verification_plan_conflicts_with_repository",
          authoritativeValidation.issues.join(" "),
        );
      }
      const unrunnable = unrunnableRequiredChecks(input.plan, executionProfile, runtimeSmokeFor !== undefined);
      if (unrunnable.length > 0) {
        if (discardProfile) {
          try { await discardProfile(executionProfile); }
          catch (error) {
            return errorOutput(
              "final_verification_profile_cleanup_failed",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return errorOutput("final_verification_check_not_runnable", unrunnable.join(" "));
      }
      const revisionKey = shortHash(projection.integrationRevision);
      const planVersion = (projection.finalVerification?.history.length ?? 0) + 1;
      const generationSuffix = planVersion === 1 ? "" : `-${planVersion}`;
      try {
        const output = appendEvent(store, {
          runId: context.runId,
          type: "final_verification.generation_created",
          occurredAt: clock(),
          actor: { role: "runner", id: "build-runtime" },
          idempotencyKey: `final-verification-plan:${projection.integrationRevision}${generationSuffix}`,
          payload: {
            taskId: `final-verification-${revisionKey}${generationSuffix}`,
            generationId: `final-verification-generation-${revisionKey}${generationSuffix}`,
            targetRevision: projection.integrationRevision,
            planVersion,
            plan: input.plan,
            executionProfile,
          },
        }, {
          type: "architect_action",
          action: "final_verification_planned",
          referenceId: projection.integrationRevision,
        });
        if (output.isError && discardProfile) {
          try { await discardProfile(executionProfile); }
          catch (error) {
            return errorOutput(
              "final_verification_profile_cleanup_failed",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return output;
      } catch (error) {
        if (discardProfile) await discardProfile(executionProfile);
        throw error;
      }
    },
  });
}

function canonicalFinalVerificationPlan(plan: FinalVerificationPlan): FinalVerificationPlan {
  const checks = new Map(plan.checks.map((check) => [check.category, check]));
  return {
    checks: FINAL_VERIFICATION_CATEGORIES.map((category) => checks.get(category)!),
  };
}

function upgradeAcceptanceContractTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<AcceptanceContractUpgradeInput> {
  return lifecycleTool({
    name: "upgrade_acceptance_contract",
    description: "Record structured acceptance criteria for every non-cancelled task in a legacy in-flight run",
    schema: objectSchema({
      revision: { type: "integer", minimum: 1 },
      criteriaByTask: {
        type: "array",
        minItems: 1,
        items: objectSchema({
          taskId: { type: "string", minLength: 1 },
          acceptanceCriteria: {
            type: "array",
            minItems: 1,
            items: criterionSchema(),
          },
        }, ["taskId", "acceptanceCriteria"]),
      },
    }, ["revision", "criteriaByTask"]),
    validate: validateAcceptanceContractUpgrade,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      return appendEvent(store, {
        runId: context.runId,
        type: "acceptance_contract.upgraded",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `acceptance-contract-upgrade:${input.revision}`,
        payload: {
          revision: input.revision,
          criteriaByTask: input.criteriaByTask.map((entry) => ({
            taskId: entry.taskId,
            acceptanceCriteria: entry.acceptanceCriteria.map((criterion) => ({ ...criterion })),
          })),
        },
      }, {
        type: "architect_action",
        action: "acceptance_contract_upgraded",
        referenceId: String(input.revision),
      });
    },
  });
}

function reconcilePlanTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<PlanReconciliation> {
  return lifecycleTool({
    name: "reconcile_plan",
    description: "Atomically cancel or revise stale pending tasks and rewire their dependencies when current evidence invalidates the existing plan",
    schema: planReconciliationSchema(),
    validate: validatePlanReconciliation,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const answered = answeredRunRefused(store, context.runId, "reconcile the plan");
      if (answered) return answered;
      const notReady = newPolicyPlanNotReady(store, context.runId);
      if (notReady) return notReady;
      return appendEvent(store, {
        runId: context.runId,
        type: "plan.reconciled",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `plan-reconciliation:${input.revision}:${shortHash(input.summary)}`,
        payload: { ...input },
      }, {
        type: "architect_action",
        action: "plan_reconciled",
        referenceId: String(input.revision),
      });
    },
  });
}

function planTasksTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<PlanTasksInput> {
  return lifecycleTool({
    name: "plan_tasks",
    description: `Create the Architect-owned task graph; only graph mechanics are validated; declare riskDeclaration low or high with a rationale. ${TASK_COHESION_GUIDELINE}`,
    schema: {
      type: "object",
      properties: {
        revision: { type: "integer", minimum: 1 },
        tasks: { type: "array", items: taskSchema() },
        riskDeclaration: objectSchema({
          risk: { enum: ["low", "high"] },
          rationale: { type: "string", minLength: 1 },
        }, ["risk", "rationale"]),
      },
      required: ["revision", "tasks"],
      additionalProperties: false,
    },
    validate: validatePlan,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const answered = answeredRunRefused(store, context.runId, "create tasks");
      if (answered) return answered;
      const notReady = newPolicyPlanNotReady(store, context.runId);
      if (notReady) return notReady;
      const tasks: BuildTask[] = input.tasks.map((task) => ({
        ...task,
        dependencies: [...task.dependencies],
        requiredCapabilities: [...task.requiredCapabilities],
        acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })),
        acceptanceCriteriaVersion: 1,
        status: "planned",
        attempt: 0,
      }));
      const validation = validateTaskGraph(tasks, { requireAcceptanceCriteria: true });
      if (!validation.valid) {
        return errorOutput(
          "invalid_task_graph",
          `Plan has mechanical issues: ${validation.issues
            .map((issue) => issue.code)
            .join(", ")}.`,
          validation.issues.map((issue) => issue.message)
        );
      }
      return appendEvent(
        store,
        {
          runId: context.runId,
          type: "plan.created",
          occurredAt: clock(),
          actor: { role: "architect", id: context.actor.id },
          idempotencyKey: `plan:${input.revision}`,
          payload: {
            revision: input.revision,
            tasks,
            ...(input.riskDeclaration ? { riskDeclaration: input.riskDeclaration } : {}),
          },
        },
        {
          type: "architect_action",
          action: "plan_created",
          referenceId: String(input.revision),
        }
      );
    },
  });
}

function reviseTaskTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<ReviseTaskInput> {
  return lifecycleTool({
    name: "revise_task",
    description:
      "Revise a task; when it has already been attempted, grant the revised task one fresh attempt without interpreting its semantic intent. " +
      "On evidence-gated plans, do not alter objective or acceptanceCriteria away from the accepted plan contract (omit them to grant a fresh attempt, or use patch_planning_plan to revise the contract).",
    schema: {
      type: "object",
      properties: {
        taskId: { type: "string", minLength: 1 },
        revision: { type: "integer", minimum: 1 },
        objective: { type: "string", minLength: 1 },
        dependencies: { type: "array", items: { type: "string" } },
        requiredCapabilities: { type: "array", items: { type: "string" } },
        acceptanceCriteria: { type: "array", minItems: 1, items: criterionSchema() },
      },
      required: ["taskId", "revision"],
      additionalProperties: false,
    },
    validate: validateRevision,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const answered = answeredRunRefused(store, context.runId, "revise tasks");
      if (answered) return answered;
      const notReady = newPolicyPlanNotReady(store, context.runId);
      if (notReady) return notReady;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      const existingTask = projection.tasks[input.taskId];
      let syncedObjective: string | undefined;
      let syncedAcceptanceCriteria: AcceptanceCriterion[] | undefined;
      if (projection.planningPolicyVersion === 1) {
        const contractResolution = resolveTaskContractReference(projection, input.taskId);
        if (contractResolution.status === "current" && contractResolution.ref.taskId === input.taskId) {
          const normalizeCriteria = (values: readonly { id: string; text: string }[]) =>
            values.map(({ id, text }) => ({ id, text })).sort((left, right) => left.id.localeCompare(right.id));
          if (
            input.objective !== undefined &&
            input.objective !== contractResolution.contract.outcome.user
          ) {
            return errorOutput(
              "contract_mismatch",
              `Task ${input.taskId} is bound to accepted plan contract ${contractResolution.ref.revisionId}; ` +
              `revise_task cannot change objective away from the contract's outcome.user ` +
              `(${JSON.stringify(contractResolution.contract.outcome.user)}). ` +
              `To grant a fresh attempt without changing the contract, omit objective or pass the exact contract outcome.user; ` +
              `to change task scope or criteria, use patch_planning_plan.`
            );
          }
          if (input.acceptanceCriteria !== undefined) {
            if (
              !isDeepStrictEqual(
                normalizeCriteria(input.acceptanceCriteria),
                normalizeCriteria(contractResolution.contract.acceptance.criteria)
              )
            ) {
              return errorOutput(
                "contract_mismatch",
                `Task ${input.taskId} is bound to accepted plan contract ${contractResolution.ref.revisionId}; ` +
                `revise_task cannot change acceptanceCriteria away from the accepted plan contract. ` +
                `Use patch_planning_plan to revise criteria.`
              );
            }
          }
          // When granting a fresh attempt on a drifted task (e.g. after scheduler_contract_mismatch),
          // automatically resync omitted objective / acceptanceCriteria back to the accepted plan
          // contract so the next attempt does not fail with the same mismatch again.
          if (
            input.objective === undefined &&
            existingTask &&
            existingTask.objective !== contractResolution.contract.outcome.user
          ) {
            syncedObjective = contractResolution.contract.outcome.user;
          }
          if (
            input.acceptanceCriteria === undefined &&
            existingTask &&
            !isDeepStrictEqual(
              normalizeCriteria(existingTask.acceptanceCriteria ?? []),
              normalizeCriteria(contractResolution.contract.acceptance.criteria)
            )
          ) {
            syncedAcceptanceCriteria = contractResolution.contract.acceptance.criteria.map((criterion) => ({
              id: criterion.id,
              text: criterion.text,
            }));
          }
        }
      }
      const effectiveObjective = input.objective ?? syncedObjective;
      const effectiveAcceptanceCriteria = input.acceptanceCriteria ?? syncedAcceptanceCriteria;
      const patch = {
        ...(effectiveObjective !== undefined ? { objective: effectiveObjective } : {}),
        ...(input.dependencies ? { dependencies: [...input.dependencies] } : {}),
        ...(input.requiredCapabilities
          ? { requiredCapabilities: [...input.requiredCapabilities] }
          : {}),
        ...(effectiveAcceptanceCriteria
          ? { acceptanceCriteria: effectiveAcceptanceCriteria.map((criterion) => ({ ...criterion })) }
          : {}),
      };
      return appendEvent(store, {
        runId: context.runId,
        type: "task.revised",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `task-revision:${input.revision}:${input.taskId}`,
        payload: { taskId: input.taskId, revision: input.revision, patch },
      }, {
        type: "architect_action",
        action: "task_revised",
        referenceId: input.taskId,
      });
    },
  });
}

function answerGuidanceTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<AnswerGuidanceInput> {
  return lifecycleTool({
    name: "answer_guidance",
    description: "Answer a worker guidance request as the Architect",
    schema: objectSchema({
      requestId: { type: "string", minLength: 1 },
      expectedVersion: { type: "integer", minimum: 1 },
      answer: { type: "string", minLength: 1 },
      staleEvidenceExemptions: {
        type: "array",
        minItems: 1,
        description: "Optional explicit Architect authorization allowing the current task attempt to submit specific criterion/evidence pairs despite post-evidence workspace edits (still marked stale for independent review and Architect override).",
        items: {
          type: "object",
          properties: {
            criterionId: { type: "string", minLength: 1 },
            evidenceId: { type: "string", minLength: 1 },
            rationale: { type: "string", minLength: 1 },
          },
          required: ["criterionId", "evidenceId", "rationale"],
          additionalProperties: false,
        },
      },
    }, ["requestId", "expectedVersion", "answer"]),
    validate: (input) => validateObject(input, (value) => {
      if (!nonEmpty(value.requestId) || !positiveInteger(value.expectedVersion) || !nonEmpty(value.answer)) return null;
      if (value.staleEvidenceExemptions !== undefined) {
        if (!Array.isArray(value.staleEvidenceExemptions) || value.staleEvidenceExemptions.length === 0) return null;
        for (const item of value.staleEvidenceExemptions) {
          if (!item || typeof item !== "object" || Array.isArray(item)) return null;
          const rec = item as Record<string, unknown>;
          if (!nonEmpty(rec.criterionId) || !nonEmpty(rec.evidenceId) || !nonEmpty(rec.rationale)) return null;
        }
      }
      return value as unknown as AnswerGuidanceInput;
    }, "requestId, expectedVersion, and answer are required (and any staleEvidenceExemptions must have criterionId, evidenceId, and rationale)"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      return appendEvent(store, {
        runId: context.runId,
        type: "guidance.answered",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `guidance-answer:${input.requestId}:${input.expectedVersion}:${shortHash(JSON.stringify({ answer: input.answer, staleEvidenceExemptions: input.staleEvidenceExemptions ?? null }))}`,
        payload: {
          requestId: input.requestId,
          expectedVersion: input.expectedVersion,
          answer: input.answer,
          ...(input.staleEvidenceExemptions ? { staleEvidenceExemptions: input.staleEvidenceExemptions } : {}),
        },
      }, {
        type: "architect_action",
        action: "guidance_answered",
        referenceId: input.requestId,
      });
    },
  });
}

function reviewTaskTool(
  // W3 (AR-R29): read-authority ledger for unverified -> verified overrides; undefined fails closed.
  ledger: ToolInvocationLedger | undefined,
  store: SchedulerStore,
  clock: () => string,
  evidenceStore?: EvidenceStore
): NativeTool<ReviewTaskInput> {
  return lifecycleTool({
    name: "review_task",
    // Tunnel run: an Architect re-ran the suites from the repository root for stronger evidence, then
    // every verdict citing it was refused; say up front what a verdict may cite.
    description: "Record the Architect semantic review decision for a submitted task. Each criterion verdict cites only the evidence and artifacts the submission mapped to that criterion (inspect_evidence with the taskId lists them); your own command runs and their outputs cannot be cited. If the mapped evidence does not prove a criterion, reject the task and name the gap.",
    schema: objectSchema({
      taskId: { type: "string", minLength: 1 },
      decision: { type: "string", enum: ["approved", "rejected"] },
      summary: { type: "string", minLength: 1 },
      evidenceArtifactHashes: {
        type: "array",
        items: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      criterionVerdicts: {
        type: "array",
        minItems: 1,
        items: criterionReviewVerdictSchema(),
      },
      planReconciliation: planReconciliationSchema(),
      findingDispositions: {
        type: "array",
        items: objectSchema({
          findingId: { type: "string", minLength: 1 },
          resolution: { type: "string", enum: ["plan_reconciled", "rejected", "deferred"] },
          rationale: { type: "string", minLength: 1 },
          planRevisionId: { type: "string", minLength: 1 },
          planDigest: { type: "string", minLength: 1 },
        }, ["findingId", "resolution", "rationale"]),
      },
      claimDispositions: {
        type: "array",
        items: objectSchema({
          claimId: { type: "string", minLength: 1 },
          status: { type: "string", enum: ["verified"] },
          rationale: { type: "string", minLength: 1 },
        }, ["claimId", "status", "rationale"]),
      },
    }, ["taskId", "decision", "summary", "evidenceArtifactHashes"]),
    validate: validateReview,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      if (
        projection.acceptanceContractStatus ===
        "acceptance_contract_upgrade_required"
      ) {
        return errorOutput(
          "acceptance_contract_upgrade_required",
          "Task review is blocked until the Architect upgrades acceptance criteria for every non-cancelled task."
        );
      }
      const answered = answeredRunRefused(store, context.runId, "review tasks");
      if (answered) return answered;
      const task = projection.tasks[input.taskId];
      if (!task) return errorOutput("unknown_task", `Unknown task ${input.taskId}.`);
      // W3: runner-attested read proofs, populated by the confirm/override block below when criteria exist.
      const w3CriterionProofs = new Map<string, ArchitectReadProof[]>();
      const w3ClaimProofs = new Map<string, ArchitectReadProof[]>();
      // W3: claim dispositions without criteria (criteria tasks use the block
      // below). Same ledger-derived proofs; unknown claims stay refused by
      // the kernel, and a missing ledger fails closed.
      const w3BareReview = !task.acceptanceCriteria && projection.planningPolicyVersion === 1
        ? currentSubmissionReview(projection.delivery, task)
        : undefined;
      if (w3BareReview?.stage === "completed" && (input.claimDispositions?.length ?? 0) > 0) {
        const w3BareReads = ledger && context.sessionId === architectTurnSessionId(context.runId)
          ? captureArchitectEvidenceReads(ledger, {
            runId: context.runId,
            sessionId: context.sessionId,
            actorId: context.actor.id,
            taskId: task.id,
          }, evidenceStore)
          : undefined;
        for (const w3Disposition of input.claimDispositions ?? []) {
          const w3Claim = w3BareReview.claims?.find((candidate) => candidate.id === w3Disposition.claimId);
          if (!w3Claim) continue;
          if (w3Claim.evidenceIds.length === 0) {
            const w3DiffRead = (w3BareReads ?? []).find((proof) => proof.toolName === "artifact.read" && proof.artifactHash === w3BareReview.diffArtifactHash);
            if (!w3DiffRead) {
              return errorOutput("claim_override_read_required", `Worker claim ${w3Disposition.claimId} cites no evidence; verifying it requires this Architect session (${context.sessionId}) to have read the complete submitted diff ${w3BareReview.diffArtifactHash}.`);
            }
            w3ClaimProofs.set(w3Disposition.claimId, [w3DiffRead]);
          } else {
            const w3Missing = w3Claim.evidenceIds.filter((id) => !(w3BareReads ?? []).some((proof) => proof.evidenceId === id));
            if (w3Missing.length > 0) {
              return errorOutput("claim_override_read_required", `Worker claim ${w3Disposition.claimId} is unverified; verifying it requires this Architect session (${context.sessionId}) to have read the cited evidence: ${w3Missing.join(", ")}.`);
            }
            w3ClaimProofs.set(w3Disposition.claimId, (w3BareReads ?? []).filter((proof) => proof.evidenceId !== undefined && w3Claim.evidenceIds.includes(proof.evidenceId)));
          }
        }
      }
      if (task.acceptanceCriteria) {
        if (!input.criterionVerdicts) {
          return errorOutput(
            "criterion_review_required",
            `Task ${input.taskId} review requires one verdict per acceptance criterion.`
          );
        }
        if (!task.criterionEvidenceLinks) {
          return errorOutput(
            "criterion_evidence_required",
            `Task ${input.taskId} has no submitted criterion evidence mappings.`
          );
        }
        if (!evidenceStore) {
          return errorOutput(
            "evidence_store_required",
            "Criterion review requires the durable evidence store."
          );
        }
        const evidenceRecords = evidenceStore.getByIds({
          runId: context.runId,
          taskId: task.id,
          ids: [...new Set(task.criterionEvidenceLinks.flatMap((link) => [link.evidenceId]))],
        });
        const validation = validateCriterionReviewVerdicts(
          task.acceptanceCriteria,
          input.criterionVerdicts,
          task.criterionEvidenceLinks,
          {
            evidenceRecords,
            runId: context.runId,
            taskId: task.id,
            attempt: task.attempt,
            ...(task.assignedWorkerId
              ? { assignedWorkerId: task.assignedWorkerId }
              : {}),
          }
        );
        if (!validation.valid) {
          return errorOutput(
            "invalid_criterion_review",
            `Task review has invalid criterion verdicts: ${validation.issues.join(" ")}`
          );
        }
        try {
          assertSatisfiedVerdictsCiteGreenEvidence(
            input.criterionVerdicts,
            evidenceRecords,
            "Task review",
          );
        } catch (error) {
          return errorOutput(
            "failing_evidence_cited",
            error instanceof Error ? error.message : String(error),
          );
        }
        // W3 (AR-R29/AR-3): confirm-or-override against the runner prefill,
        // mirroring the kernel so the Architect fails fast with the same
        // rules. Read proofs are derived from the ledger below, never from
        // model input (the parser drops proof-shaped fields).
        const w3Review = projection.planningPolicyVersion === 1 ? currentSubmissionReview(projection.delivery, task) : undefined;
        const w3Prefill = w3Review?.stage === "completed"
          ? deriveReviewTaskPrefill({
              task: {
                id: task.id,
                attempt: task.attempt,
                changeSetId: task.changeSetId,
                acceptanceCriteria: task.acceptanceCriteria,
                criterionEvidenceLinks: task.criterionEvidenceLinks,
              },
              review: w3Review,
            })
          : undefined;
        const w3Deviations = diffReviewTaskVerdicts(w3Prefill, input.criterionVerdicts ?? []);
        let w3Reads: ArchitectReadProof[] | undefined;
        const w3EnsureReads = (): ArchitectReadProof[] | undefined => {
          if (w3Reads) return w3Reads;
          if (!ledger) return undefined;
          if (context.sessionId !== architectTurnSessionId(context.runId)) return undefined;
          w3Reads = captureArchitectEvidenceReads(ledger, {
            runId: context.runId,
            sessionId: context.sessionId,
            actorId: context.actor.id,
            taskId: task.id,
          }, evidenceStore);
          return w3Reads;
        };
        for (const w3Deviation of w3Deviations) {
          const w3Verdict = (input.criterionVerdicts ?? []).find((candidate) => candidate.criterionId === w3Deviation.criterionId);
          if (!w3Verdict) continue; // Unreachable: deviations mirror the submitted verdicts.
          if (!w3Deviation.deviates) {
            if (w3Verdict.overrideReason !== undefined) {
              return errorOutput("override_reason_without_deviation", `Task ${input.taskId} criterion ${w3Deviation.criterionId} confirms its prefilled verdict; an override reason without a deviation is refused.`);
            }
            continue;
          }
          if (typeof w3Verdict.overrideReason !== "string" || !w3Verdict.overrideReason.trim()) {
            return errorOutput("criterion_override_reason_required", `Task ${input.taskId} criterion ${w3Deviation.criterionId} overrides its prefilled ${w3Deviation.prefilled} verdict; a non-empty override reason is required.`);
          }
          if (w3Deviation.upgrades) {
            const w3Cover = (w3EnsureReads() ?? []).filter((proof) => proof.evidenceId !== undefined && w3Verdict.evidenceIds.includes(proof.evidenceId));
            const w3Missing = w3Verdict.evidenceIds.filter((id) => !w3Cover.some((proof) => proof.evidenceId === id));
            if (w3Missing.length > 0) {
              return errorOutput("criterion_override_read_required", `Task ${input.taskId} criterion ${w3Deviation.criterionId} overrides prefilled unsatisfied with satisfied; this Architect session (${context.sessionId}) has not read the cited evidence: ${w3Missing.join(", ")}.`);
            }
            w3CriterionProofs.set(w3Deviation.criterionId, w3Cover);
          }
        }
        if (w3Review?.stage === "completed") {
          for (const w3Disposition of input.claimDispositions ?? []) {
            const w3Claim = w3Review.claims?.find((candidate) => candidate.id === w3Disposition.claimId);
            if (!w3Claim) continue; // Unknown claims stay refused by the kernel below.
            const w3ReadsForClaim = w3EnsureReads();
            if (w3Claim.evidenceIds.length === 0) {
              const w3DiffRead = (w3ReadsForClaim ?? []).find((proof) => proof.toolName === "artifact.read" && proof.artifactHash === w3Review.diffArtifactHash);
              if (!w3DiffRead) {
                return errorOutput("claim_override_read_required", `Worker claim ${w3Disposition.claimId} cites no evidence; verifying it requires this Architect session (${context.sessionId}) to have read the complete submitted diff ${w3Review.diffArtifactHash}.`);
              }
              w3ClaimProofs.set(w3Disposition.claimId, [w3DiffRead]);
            } else {
              const w3Missing = w3Claim.evidenceIds.filter((id) => !(w3ReadsForClaim ?? []).some((proof) => proof.evidenceId === id));
              if (w3Missing.length > 0) {
                return errorOutput("claim_override_read_required", `Worker claim ${w3Disposition.claimId} is unverified; verifying it requires this Architect session (${context.sessionId}) to have read the cited evidence: ${w3Missing.join(", ")}.`);
              }
              w3ClaimProofs.set(w3Disposition.claimId, (w3ReadsForClaim ?? []).filter((proof) => proof.evidenceId !== undefined && w3Claim.evidenceIds.includes(proof.evidenceId)));
            }
          }
        }
        if (input.decision === "approved" && validation.unsatisfiedCriterionIds.length > 0) {
          return errorOutput(
            "unsatisfied_criterion",
            `Task ${input.taskId} cannot be approved with unsatisfied criteria: ${validation.unsatisfiedCriterionIds.join(", ")}.`
          );
        }
        if (input.decision === "rejected" && validation.unsatisfiedCriterionIds.length === 0) {
          return errorOutput(
            "rejection_requires_unsatisfied_criterion",
            `Rejected task ${input.taskId} must identify an unsatisfied criterion.`
          );
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "review.decided",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: task
          ? `review:${input.taskId}:attempt:${task.attempt}:changeset:${task.changeSetId ?? "none"}`
          : `review:${input.taskId}:unknown`,
        payload: {
          taskId: input.taskId,
          decision: input.decision,
          summary: input.summary,
          evidenceArtifactHashes: input.evidenceArtifactHashes,
          ...(input.criterionVerdicts
            ? {
                criterionVerdicts: input.criterionVerdicts.map((verdict) => ({
                  ...verdict,
                  ...(w3CriterionProofs.get(verdict.criterionId) ? { overrideReadProof: w3CriterionProofs.get(verdict.criterionId) } : {}),
                  evidenceIds: [...verdict.evidenceIds],
                  ...(verdict.artifactHashes
                    ? { artifactHashes: [...verdict.artifactHashes] }
                    : {}),
                })),
              }
            : {}),
          ...(input.planReconciliation
            ? { planReconciliation: input.planReconciliation }
            : {}),
          ...(input.findingDispositions ? { findingDispositions: input.findingDispositions } : {}),
          ...(input.claimDispositions ? { claimDispositions: input.claimDispositions.map((disposition) => ({ ...disposition, ...(w3ClaimProofs.get(disposition.claimId) ? { readProof: w3ClaimProofs.get(disposition.claimId) } : {}) })) } : {}),
        },
      }, {
        type: "architect_action",
        action: "review_decided",
        referenceId: input.taskId,
      });
    },
  });
}

function requestIntegrationTool(
  store: SchedulerStore,
  clock: () => string
): NativeTool<TaskIdInput> {
  return lifecycleTool({
    name: "request_integration",
    description: "Request serialized integration of an Architect-approved task",
    schema: objectSchema(
      { taskId: { type: "string", minLength: 1 } },
      ["taskId"]
    ),
    validate: (input) => validateObject(input, (value) =>
      nonEmpty(value.taskId) ? value as unknown as TaskIdInput : null,
    "taskId is required"),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const answered = answeredRunRefused(store, context.runId, "request integration");
      if (answered) return answered;
      const events = store.readRun(context.runId);
      const task = rebuildSchedulerProjection(events).tasks[input.taskId];
      const resolutionSequence = task?.status === "integration_resolution"
        ? events.findLast((event) =>
            event.type === "task.transitioned" &&
            event.payload.taskId === input.taskId &&
            event.payload.status === "integration_resolution"
          )?.sequence
        : undefined;
      const idempotencyKey = task?.status === "integration_resolution"
        ? `integration-resolution-request:${input.taskId}:sequence:${resolutionSequence ?? "missing"}`
        : `integration-request:${input.taskId}`;
      return appendEvent(store, {
        runId: context.runId,
        type: "task.transitioned",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey,
        payload: { taskId: input.taskId, status: "integrating" },
      }, {
        type: "architect_action",
        action: "integration_requested",
        referenceId: input.taskId,
      });
    },
  });
}

function completeRunTool(
  store: SchedulerStore,
  clock: () => string,
  runPolicy: NativeBuildRunPolicy
): NativeTool<CompleteRunInput> {
  return lifecycleTool({
    name: "complete_run",
    description: runPolicy === "plan_only"
      ? "Record the Architect's semantic decision that the plan is complete and request explicit project handoff"
      : "Record the Architect's semantic decision that the build is complete. Every review finding still open must be disposed of in findingDispositions: fixed (say where), not_a_defect (say why), or known_defect (it ships unrepaired, so the owner decides before the result is applied). A real defect in what users run or read is repaired before completion, not shipped as known.",
    schema: objectSchema(
      {
        summary: { type: "string", minLength: 1 },
        findingDispositions: {
          type: "array",
          description: "One entry per open review finding the runner lists; complete_run refuses while any is missing.",
          items: objectSchema({
            taskId: { type: "string", minLength: 1 },
            findingId: { type: "string", minLength: 1 },
            disposition: { type: "string", enum: ["fixed", "not_a_defect", "known_defect"] },
            rationale: { type: "string", minLength: 1 },
          }, ["taskId", "findingId", "disposition", "rationale"]),
        },
        leftToVerify: {
          type: "array",
          maxItems: LEFT_TO_VERIFY_MAX_ITEMS,
          description: "Optional: what only the owner can check, such as \"the installer on macOS\". The handoff lists each under Not verified.",
          items: { type: "string", minLength: 1, maxLength: LEFT_TO_VERIFY_MAX_LENGTH },
        },
      },
      ["summary"]
    ),
    validate: (input) => validateObject(input, (value): CompleteRunInput | null => {
      if (!nonEmpty(value.summary)) return null;
      const left = value.leftToVerify;
      if (left !== undefined && (!Array.isArray(left) || left.length > LEFT_TO_VERIFY_MAX_ITEMS ||
        !left.every((item) => nonEmpty(item) && (item as string).length <= LEFT_TO_VERIFY_MAX_LENGTH))) return null;
      const leftToVerify = left === undefined ? {} : { leftToVerify: [...new Set((left as string[]).map((item) => item.trim()))] };
      const dispositions = value.findingDispositions;
      if (dispositions === undefined) return { summary: value.summary, ...leftToVerify };
      if (!Array.isArray(dispositions) || !dispositions.every((entry) => isRecord(entry) &&
        nonEmpty(entry.taskId) && nonEmpty(entry.findingId) && nonEmpty(entry.rationale) &&
        (entry.disposition === "fixed" || entry.disposition === "not_a_defect" || entry.disposition === "known_defect"))) return null;
      return {
        summary: value.summary,
        findingDispositions: (dispositions as Array<Record<string, unknown>>).map((entry) => ({
          taskId: entry.taskId as string, findingId: entry.findingId as string,
          disposition: entry.disposition as CompletionFindingDispositionInput["disposition"], rationale: entry.rationale as string,
        })),
        ...leftToVerify,
      };
    }, `summary is required; each findingDispositions entry needs taskId, findingId, disposition (fixed, not_a_defect or known_defect) and rationale; leftToVerify, when given, is at most ${LEFT_TO_VERIFY_MAX_ITEMS} non-empty strings of at most ${LEFT_TO_VERIFY_MAX_LENGTH} characters`),
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      if (
        projection.acceptanceContractStatus ===
        "acceptance_contract_upgrade_required"
      ) {
        return errorOutput(
          "acceptance_contract_upgrade_required",
          "Run completion is blocked until the Architect upgrades acceptance criteria for every non-cancelled task."
        );
      }
      const readiness = buildCompletionReadiness(projection);
      if (!readiness.ready) {
        return errorOutput(
          "completion_not_ready",
          `Build completion is not ready: ${readiness.issues.join(" ")}`,
          readiness.issues,
        );
      }
      const lines = undisposedCompletionFindings(projection, input.findingDispositions);
      if (lines.length > 0) {
        return errorOutput(
          "findings_undisposed",
          `Say what became of every open review finding before completing: pass findingDispositions with fixed, not_a_defect or known_defect and a rationale for each. A real defect in what users run or read should be repaired first (reconcile_plan with a repair task); known_defect ships it, and the owner decides before the result is applied. Open: ${lines.join(" | ")}`,
          lines,
        );
      }
      // FX-2 (CR-1): key each handoff request by the withdrawals it follows.
      // Guidance withdraws a requested handoff into projectHandoffHistory
      // (history only grows), so its length is durable log state that is
      // stable on replay: 0 keeps the old key shape so old logs replay
      // unchanged, N keys the request after N withdrawals. The reducer never
      // inspects the key.
      const handoffRequests = projection.projectHandoffHistory?.length ?? 0;
      const handoffRequestKey = handoffRequests === 0
        ? "project-handoff-requested"
        : `project-handoff-requested:${handoffRequests}`;
      return appendEvent(store, {
        runId: context.runId,
        type: "project.handoff_requested",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: handoffRequestKey,
        payload: {
          summary: input.summary,
          ...(input.findingDispositions?.length ? { findingDispositions: input.findingDispositions } : {}),
          ...(input.leftToVerify?.length ? { leftToVerify: input.leftToVerify } : {}),
        },
      }, { type: "architect_action", action: "run_completed" });
    },
  });
}

interface LifecycleToolOptions<T> {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  validate: (input: unknown) => ValidationResult<T>;
  execute: NativeTool<T>["execute"];
}

function lifecycleTool<T>(options: LifecycleToolOptions<T>): NativeTool<T> {
  return {
    definition: {
      name: options.name,
      description: options.description,
      inputSchema: options.schema,
      readOnly: false,
      effect: "none",
      lifecycle: true,
    },
    validate: options.validate,
    execute: options.execute,
  };
}

function validatePlan(input: unknown): ValidationResult<PlanTasksInput> {
  return validateObject(input, (value) => {
    if (!positiveInteger(value.revision) || !Array.isArray(value.tasks)) return null;
    const tasks: PlanTaskInput[] = [];
    for (const candidate of value.tasks) {
      if (!isRecord(candidate) || !nonEmpty(candidate.id) || !nonEmpty(candidate.objective)) return null;
      const dependencies = stringList(candidate.dependencies);
      const capabilities = stringList(candidate.requiredCapabilities);
      const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
      if (!dependencies || !capabilities || !acceptanceCriteria) return null;
      tasks.push({
        id: candidate.id,
        objective: candidate.objective,
        dependencies,
        requiredCapabilities: capabilities,
        acceptanceCriteria,
      });
    }
    let riskDeclaration: PlanTasksInput["riskDeclaration"];
    if (value.riskDeclaration !== undefined) {
      if (!isRecord(value.riskDeclaration)) return null;
      const risk = value.riskDeclaration.risk;
      if (risk !== "low" && risk !== "high") return null;
      if (!nonEmpty(value.riskDeclaration.rationale)) return null;
      riskDeclaration = { risk, rationale: value.riskDeclaration.rationale };
    }
    return {
      revision: value.revision,
      tasks,
      ...(riskDeclaration ? { riskDeclaration } : {}),
    };
  }, "revision and valid tasks are required");
}

function validateRevision(input: unknown): ValidationResult<ReviseTaskInput> {
  return validateObject(input, (value) => {
    if (!nonEmpty(value.taskId) || !positiveInteger(value.revision)) return null;
    const objective = value.objective === undefined ? undefined : nonEmpty(value.objective) ? value.objective : null;
    const dependencies = value.dependencies === undefined ? undefined : stringList(value.dependencies);
    const capabilities = value.requiredCapabilities === undefined ? undefined : stringList(value.requiredCapabilities);
    const acceptanceCriteria = value.acceptanceCriteria === undefined
      ? undefined
      : parseAcceptanceCriteria(value.acceptanceCriteria);
    if (objective === null || dependencies === null || capabilities === null || acceptanceCriteria === null) return null;
    if (
      objective === undefined &&
      dependencies === undefined &&
      capabilities === undefined &&
      acceptanceCriteria === undefined
    ) return null;
    return {
      taskId: value.taskId,
      revision: value.revision,
      ...(objective !== undefined ? { objective } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
      ...(capabilities !== undefined ? { requiredCapabilities: capabilities } : {}),
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    };
  }, "taskId, revision, and at least one valid revision field are required");
}

function acknowledgeUserGuidanceTool(
  store: SchedulerStore,
  clock: () => string,
  architectAction: { reason: ArchitectActionReason; sequence: number },
  evidenceStore?: EvidenceStore,
): NativeTool<AcknowledgeUserGuidanceInput> {
  return lifecycleTool({
    name: "acknowledge_user_guidance",
    description: "Acknowledge the exact oldest pending user guidance: folded_into_planning only while the run has no ready plan, otherwise durable evidence proving no semantic plan change or one atomic plan reconciliation",
    schema: objectSchema({
      guidanceId: { type: "string", minLength: 1 },
      expectedVersion: { type: "integer", minimum: 1 },
      resolution: objectSchema({
        type: { type: "string", enum: ["no_plan_change", "plan_reconciled", "folded_into_planning"] },
        rationale: { type: "string", minLength: 1 },
        evidenceIds: {
          type: "array",
          minItems: 1,
          items: { type: "string", minLength: 1 },
        },
        planReconciliation: planReconciliationSchema(),
      }, ["type", "rationale"]),
    }, ["guidanceId", "expectedVersion", "resolution"]),
    validate: validateAcknowledgeUserGuidance,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const reason = architectAction.reason;
      if (reason.type !== "user_guidance_required" && reason.type !== "plan_required") {
        return errorOutput("wrong_architect_action", "User guidance acknowledgement is unavailable for this Architect action.");
      }
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      // T9 repair cycle 1 (B3): the inline acknowledgement on a plan_required
      // turn is new-policy only — legacy initial-plan turns proceed with
      // guidance pending by design (the plan.created carve-out).
      if (reason.type === "plan_required" && projection.planningPolicyVersion !== 1) {
        return errorOutput("wrong_architect_action", "User guidance acknowledgement is unavailable for this Architect action.");
      }
      const oldest = Object.values(projection.userGuidance)
        .filter((guidance) => guidance.status === "submitted")
        .sort((left, right) => left.version - right.version || left.guidanceId.localeCompare(right.guidanceId))[0];
      if (
        !oldest ||
        input.guidanceId !== oldest.guidanceId ||
        input.expectedVersion !== oldest.version ||
        (reason.type === "user_guidance_required" &&
          (reason.guidanceId !== oldest.guidanceId || reason.version !== oldest.version))
      ) {
        return errorOutput(
          "wrong_pending_guidance",
          "Acknowledgement must target the exact oldest pending guidance ID and version exposed by the current Architect action."
        );
      }
      if (input.resolution.type === "no_plan_change") {
        if (!evidenceStore) {
          return errorOutput(
            "authoritative_evidence_required",
            "No-plan-change acknowledgement requires the current run's authoritative durable evidence store."
          );
        }
        const records = evidenceStore.getByIds({
          runId: context.runId,
          ids: input.resolution.evidenceIds,
        });
        if (records.length !== input.resolution.evidenceIds.length) {
          return errorOutput(
            "invalid_guidance_evidence",
            "No-plan-change acknowledgement cites missing or foreign evidence."
          );
        }
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "user.guidance_acknowledged",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `user-guidance-ack:${input.guidanceId}:${input.expectedVersion}`,
        payload: {
          guidanceId: input.guidanceId,
          expectedVersion: input.expectedVersion,
          resolution: cloneGuidanceAcknowledgementResolution(input.resolution),
        },
      }, {
        type: "architect_action",
        action: "user_guidance_acknowledged",
        referenceId: input.guidanceId,
      });
    },
  });
}

function askUserTool(
  store: SchedulerStore,
  clock: () => string,
  architectAction: { reason: ArchitectActionReason; sequence: number },
): NativeTool<AskUserInput> {
  return lifecycleTool({
    name: "ask_user",
    description: "Block on a genuine user authority decision, destructive action, unresolved requirement conflict, unavailable external dependency, control weakening, or exhausted governed repair budget; never ask about routine technical work",
    schema: objectSchema({
      questionId: { type: "string", minLength: 1 },
      version: { type: "integer", minimum: 1 },
      decisionKind: {
        type: "string",
        enum: [
          "authority_decision",
          "destructive_action",
          "requirement_conflict",
          "external_dependency",
          "control_weakening",
          "repair_budget_exhausted",
        ],
      },
      question: { type: "string", minLength: 1 },
    }, ["questionId", "version", "decisionKind", "question"]),
    validate: validateAskUser,
    execute: async (input, context) => {
      const denied = architectOnly(context);
      if (denied) return denied;
      const projection = rebuildSchedulerProjection(store.readRun(context.runId));
      if (projection.blockingArchitectQuestionId) {
        return errorOutput(
          "architect_question_open",
          `Architect question ${projection.blockingArchitectQuestionId} is already open.`
        );
      }
      if (input.version !== projection.architectQuestionVersion + 1) {
        return errorOutput(
          "architect_question_version",
          `Architect question version must be ${projection.architectQuestionVersion + 1}.`
        );
      }
      return appendEvent(store, {
        runId: context.runId,
        type: "architect.question_requested",
        occurredAt: clock(),
        actor: { role: "architect", id: context.actor.id },
        idempotencyKey: `architect-question:${input.version}:${input.questionId}`,
        payload: {
          questionId: input.questionId,
          question: input.question,
          version: input.version,
          decisionKind: input.decisionKind,
          checkpoint: {
            reason: structuredClone(architectAction.reason),
            sequence: architectAction.sequence,
          },
        },
      }, {
        type: "architect_action",
        action: "user_question_requested",
        referenceId: input.questionId,
      });
    },
  });
}

function validateAcceptanceContractUpgrade(
  input: unknown
): ValidationResult<AcceptanceContractUpgradeInput> {
  return validateObject(input, (value) => {
    if (!positiveInteger(value.revision) || !Array.isArray(value.criteriaByTask)) {
      return null;
    }
    const criteriaByTask: AcceptanceContractUpgradeInput["criteriaByTask"] = [];
    for (const candidate of value.criteriaByTask) {
      if (!isRecord(candidate) || !nonEmpty(candidate.taskId)) return null;
      const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
      if (!acceptanceCriteria) return null;
      criteriaByTask.push({ taskId: candidate.taskId, acceptanceCriteria });
    }
    if (criteriaByTask.length === 0) return null;
    return { revision: value.revision, criteriaByTask };
  }, "revision and criteria for every non-cancelled task are required");
}

/**
 * One message for every nested problem told an Architect its present top-level fields were missing; it
 * concluded the payload was truncated and resent it blind (tunnel run). Each check now names its field.
 */
function validateReview(input: unknown): ValidationResult<ReviewTaskInput> {
  let issue = "taskId, decision, summary, and valid evidenceArtifactHashes are required";
  const result = validateObject<ReviewTaskInput>(input, (value) => {
    if (!nonEmpty(value.taskId) || (value.decision !== "approved" && value.decision !== "rejected") || !nonEmpty(value.summary)) return null;
    const hashes = stringList(value.evidenceArtifactHashes);
    if (!hashes || hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) return null;
    const criterionVerdicts = value.criterionVerdicts === undefined
      ? undefined
      : parseCriterionReviewVerdicts(value.criterionVerdicts);
    if (criterionVerdicts === null) {
      issue = criterionVerdictIssue(value.criterionVerdicts);
      return null;
    }
    issue = isRecord(value.planReconciliation) && Array.isArray(value.planReconciliation.taskUpdates) &&
      value.planReconciliation.taskUpdates.length === 0 && (!Array.isArray(value.planReconciliation.newTasks) || value.planReconciliation.newTasks.length === 0)
      ? "planReconciliation must change the plan (a taskUpdates or newTasks entry); to accept submission-scope findings without a plan change, omit it and give each finding resolution \"plan_reconciled\" with the current planRevisionId and planDigest in findingDispositions"
      : "planReconciliation is malformed: it needs revision, summary and taskUpdates entries with taskId and action cancel|revise";
    const planReconciliation = value.planReconciliation === undefined
      ? undefined
      : parsePlanReconciliation(value.planReconciliation);
    if (value.planReconciliation !== undefined && !planReconciliation) return null;
    issue = "findingDispositions is malformed: each needs findingId, resolution plan_reconciled|rejected|deferred, rationale, and non-empty planRevisionId/planDigest when provided";
    const rawFindingDispositions: unknown = value.findingDispositions;
    const findingDispositions = rawFindingDispositions === undefined ? undefined : Array.isArray(rawFindingDispositions) ? rawFindingDispositions.map((candidate: unknown) => isRecord(candidate) && nonEmpty(candidate.findingId) && (candidate.resolution === "plan_reconciled" || candidate.resolution === "rejected" || candidate.resolution === "deferred") && nonEmpty(candidate.rationale) && (candidate.planRevisionId === undefined || nonEmpty(candidate.planRevisionId)) && (candidate.planDigest === undefined || nonEmpty(candidate.planDigest)) ? { findingId: candidate.findingId, resolution: candidate.resolution as "plan_reconciled" | "rejected" | "deferred", rationale: candidate.rationale, ...(nonEmpty(candidate.planRevisionId) ? { planRevisionId: candidate.planRevisionId } : {}), ...(nonEmpty(candidate.planDigest) ? { planDigest: candidate.planDigest } : {}) } : null) : null;
    if (findingDispositions === null || findingDispositions?.some((candidate) => candidate === null)) return null;
    issue = "claimDispositions is malformed: each needs claimId, status verified and rationale";
    const claimDispositions = value.claimDispositions === undefined ? undefined : Array.isArray(value.claimDispositions) ? value.claimDispositions.map((candidate: unknown) => isRecord(candidate) && nonEmpty(candidate.claimId) && candidate.status === "verified" && nonEmpty(candidate.rationale) ? { claimId: candidate.claimId, status: "verified" as const, rationale: candidate.rationale } : null) : null;
    if (claimDispositions === null || claimDispositions?.some((candidate) => candidate === null)) return null;
    return {
      taskId: value.taskId,
      decision: value.decision,
      summary: value.summary,
      evidenceArtifactHashes: hashes,
      ...(criterionVerdicts !== undefined ? { criterionVerdicts } : {}),
      ...(planReconciliation ? { planReconciliation } : {}),
      ...(findingDispositions ? { findingDispositions: findingDispositions.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null) } : {}),
      ...(claimDispositions ? { claimDispositions: claimDispositions.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null) } : {}),
    };
  }, "");
  return result.ok ? result : { ok: false, issues: [issue] };
}

function validatePlanReconciliation(input: unknown): ValidationResult<PlanReconciliation> {
  return validateObject(
    input,
    parsePlanReconciliation,
    "revision, summary, and valid taskUpdates are required"
  );
}

function validateResolvePlanCritique(input: unknown): ValidationResult<ResolvePlanCritiqueInput> {
  return validateObject(input, (value) => {
    if (!nonEmpty(value.critiqueId) || !positiveInteger(value.planRevision) || !Array.isArray(value.resolutions)) {
      return null;
    }
    const resolutions: ResolvePlanCritiqueInput["resolutions"] = [];
    for (const candidate of value.resolutions) {
      if (
        !isRecord(candidate) ||
        !nonEmpty(candidate.findingId) ||
        (candidate.resolution !== "plan_reconciled" && candidate.resolution !== "rejected") ||
        !nonEmpty(candidate.rationale)
      ) return null;
      if (candidate.planRevisionId !== undefined && !nonEmpty(candidate.planRevisionId)) return null;
      if (candidate.planDigest !== undefined && !nonEmpty(candidate.planDigest)) return null;
      resolutions.push({
        findingId: candidate.findingId,
        resolution: candidate.resolution,
        rationale: candidate.rationale,
        ...(nonEmpty(candidate.planRevisionId) ? { planRevisionId: candidate.planRevisionId } : {}),
        ...(nonEmpty(candidate.planDigest) ? { planDigest: candidate.planDigest } : {}),
      });
    }
    const planReconciliation = value.planReconciliation === undefined
      ? undefined
      : parsePlanReconciliation(value.planReconciliation);
    if (value.planReconciliation !== undefined && !planReconciliation) return null;
    return {
      critiqueId: value.critiqueId,
      planRevision: value.planRevision,
      resolutions,
      ...(planReconciliation ? { planReconciliation } : {}),
    };
  }, "critiqueId, planRevision, and resolutions are required");
}

/**
 * The exact fields a refused resolve_plan_critique call got wrong. The generic message named three
 * fields that were all present, so the Architect guessed ("likely size") and resent (tunnel run).
 */
function resolvePlanCritiqueIssues(value: Record<string, unknown>): string[] {
  const issues: string[] = [];
  if (!nonEmpty(value.critiqueId)) issues.push("critiqueId must be the critique id from the action");
  if (!positiveInteger(value.planRevision)) issues.push("planRevision must be the critique's planRevision from the action (a positive integer)");
  if (!Array.isArray(value.resolutions)) issues.push("resolutions must be an array");
  else value.resolutions.forEach((candidate, index) => {
    if (!isRecord(candidate)) { issues.push(`resolutions[${index}] must be an object`); return; }
    if (!nonEmpty(candidate.findingId)) issues.push(`resolutions[${index}].findingId is required`);
    if (candidate.resolution !== "plan_reconciled" && candidate.resolution !== "rejected") {
      issues.push(`resolutions[${index}].resolution must be "plan_reconciled" or "rejected"`);
    }
    if (!nonEmpty(candidate.rationale)) issues.push(`resolutions[${index}].rationale is required`);
    for (const key of ["planRevisionId", "planDigest"] as const) {
      if (candidate[key] !== undefined && !nonEmpty(candidate[key])) issues.push(`resolutions[${index}].${key} must be non-empty when given`);
    }
  });
  if (value.planReconciliation !== undefined && !parsePlanReconciliation(value.planReconciliation)) {
    issues.push("planReconciliation is malformed; omit it when findings are reconciled by a plan revision (planRevisionId + planDigest)");
  }
  return issues;
}

/** Names exactly what a refused critique resolution got wrong, so the Architect fixes it in one retry. */
export function planCritiqueMismatchMessage(
  current: { status: string; critiqueId: string; planRevision: number; blockingFindingIds?: string[] } | undefined,
  critiqueId: string,
  planRevision: number,
  resolutionIds: readonly string[],
): string {
  const prefix = "Plan critique resolution does not match the current submitted critique:";
  if (!current) return `${prefix} no plan critique exists.`;
  if (current.status !== "submitted") return `${prefix} critique ${current.critiqueId} is ${current.status}, not awaiting resolution.`;
  const issues: string[] = [];
  if (current.critiqueId !== critiqueId) issues.push(`critiqueId must be ${current.critiqueId}`);
  if (current.planRevision !== planRevision) issues.push(`planRevision must be ${current.planRevision}`);
  const expected = current.blockingFindingIds ?? [];
  const missing = expected.filter((id) => !resolutionIds.includes(id));
  const unknown = resolutionIds.filter((id) => !expected.includes(id));
  const repeated = resolutionIds.filter((id, index) => resolutionIds.indexOf(id) !== index);
  if (missing.length) issues.push(`resolve missing blocking finding(s) ${missing.join(", ")}`);
  if (unknown.length) issues.push(`remove finding id(s) that are not blocking findings of this critique: ${unknown.join(", ")}`);
  if (repeated.length) issues.push(`resolve each finding once (repeated: ${[...new Set(repeated)].join(", ")})`);
  return `${prefix} ${issues.join("; ")}. The blocking findings are ${expected.join(", ") || "none"}.`;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const remaining = new Set(left);
  for (const value of right) {
    if (!remaining.delete(value)) return false;
  }
  return remaining.size === 0;
}

function validateAcknowledgeUserGuidance(
  input: unknown
): ValidationResult<AcknowledgeUserGuidanceInput> {
  return validateObject(input, (value) => {
    if (
      !nonEmpty(value.guidanceId) ||
      !positiveInteger(value.expectedVersion) ||
      !isRecord(value.resolution) ||
      !nonEmpty(value.resolution.rationale)
    ) return null;
    if (value.resolution.type === "no_plan_change") {
      const evidenceIds = stringList(value.resolution.evidenceIds);
      if (!evidenceIds || evidenceIds.length === 0 ||
        new Set(evidenceIds).size !== evidenceIds.length ||
        value.resolution.planReconciliation !== undefined) return null;
      return {
        guidanceId: value.guidanceId,
        expectedVersion: value.expectedVersion,
        resolution: { type: "no_plan_change" as const, rationale: value.resolution.rationale, evidenceIds },
      };
    }
    if (value.resolution.type === "plan_reconciled") {
      if (value.resolution.evidenceIds !== undefined) return null;
      const planReconciliation = parsePlanReconciliation(value.resolution.planReconciliation);
      if (!planReconciliation) return null;
      return {
        guidanceId: value.guidanceId,
        expectedVersion: value.expectedVersion,
        resolution: {
          type: "plan_reconciled" as const,
          rationale: value.resolution.rationale,
          planReconciliation,
        },
      };
    }
    // T9 repair cycle 2 (B3-r2): folded-into-planning carries no evidence
    // and no reconciliation — the kernel accepts it only while the run has
    // no ready plan. Extras are rejected so it cannot smuggle either path.
    if (value.resolution.type === "folded_into_planning") {
      if (value.resolution.evidenceIds !== undefined || value.resolution.planReconciliation !== undefined) return null;
      return {
        guidanceId: value.guidanceId,
        expectedVersion: value.expectedVersion,
        resolution: {
          type: "folded_into_planning" as const,
          rationale: value.resolution.rationale,
        },
      };
    }
    return null;
  }, "guidanceId, expectedVersion, and one valid acknowledgement resolution are required");
}

function validateAskUser(input: unknown): ValidationResult<AskUserInput> {
  const decisionKinds: ArchitectQuestionDecisionKind[] = [
    "authority_decision", "destructive_action", "requirement_conflict",
    "external_dependency", "control_weakening", "repair_budget_exhausted",
  ];
  return validateObject(input, (value) =>
    nonEmpty(value.questionId) && positiveInteger(value.version) &&
    typeof value.decisionKind === "string" &&
    decisionKinds.includes(value.decisionKind as ArchitectQuestionDecisionKind) &&
    nonEmpty(value.question)
      ? value as unknown as AskUserInput
      : null,
  "questionId, version, decisionKind, and a nonblank question are required");
}

function parsePlanReconciliation(
  input: Record<string, unknown> | unknown
): PlanReconciliation | null {
  if (!isRecord(input)) return null;
  if (
    !positiveInteger(input.revision) ||
    !nonEmpty(input.summary) ||
    !Array.isArray(input.taskUpdates)
  ) return null;
  const newTasks = input.newTasks === undefined
    ? undefined
    : parsePlanNewTasks(input.newTasks);
  if (input.newTasks !== undefined && newTasks === null) return null;
  if (input.taskUpdates.length === 0 && (!newTasks || newTasks.length === 0)) return null;
  const taskUpdates: PlanTaskUpdate[] = [];
  for (const candidate of input.taskUpdates) {
    if (!isRecord(candidate) || !nonEmpty(candidate.taskId)) return null;
    if (candidate.action !== "cancel" && candidate.action !== "revise") return null;
    const objective = candidate.objective === undefined
      ? undefined
      : nonEmpty(candidate.objective) ? candidate.objective : null;
    const dependencies = candidate.dependencies === undefined
      ? undefined
      : stringList(candidate.dependencies);
    const capabilities = candidate.requiredCapabilities === undefined
      ? undefined
      : stringList(candidate.requiredCapabilities);
    const acceptanceCriteria = candidate.acceptanceCriteria === undefined
      ? undefined
      : parseAcceptanceCriteria(candidate.acceptanceCriteria);
    if (objective === null || dependencies === null || capabilities === null || acceptanceCriteria === null) return null;
    taskUpdates.push({
      taskId: candidate.taskId,
      action: candidate.action,
      ...(objective !== undefined ? { objective } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
      ...(capabilities !== undefined ? { requiredCapabilities: capabilities } : {}),
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    });
  }
  return {
    revision: input.revision,
    summary: input.summary,
    taskUpdates,
    ...(newTasks ? { newTasks } : {}),
  };
}

function parsePlanNewTasks(value: unknown): PlanNewTask[] | null {
  if (!Array.isArray(value)) return null;
  const tasks: PlanNewTask[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate)) return null;
    const allowed = ["id", "objective", "dependencies", "requiredCapabilities", "acceptanceCriteria"];
    if (Object.keys(candidate).some((key) => !allowed.includes(key))) return null;
    if (!nonEmpty(candidate.id) || !nonEmpty(candidate.objective)) return null;
    const dependencies = stringList(candidate.dependencies);
    const requiredCapabilities = stringList(candidate.requiredCapabilities);
    const acceptanceCriteria = parseAcceptanceCriteria(candidate.acceptanceCriteria);
    if (!dependencies || !requiredCapabilities || !acceptanceCriteria) return null;
    tasks.push({
      id: candidate.id,
      objective: candidate.objective,
      dependencies,
      requiredCapabilities,
      acceptanceCriteria,
    });
  }
  return tasks.length > 0 ? tasks : null;
}

function validateObject<T>(
  input: unknown,
  parse: (value: Record<string, unknown>) => T | null,
  issue: string
): ValidationResult<T> {
  if (!isRecord(input)) return { ok: false, issues: [issue] };
  const value = parse(input);
  return value ? { ok: true, value } : { ok: false, issues: [issue] };
}

function appendEvent(
  store: SchedulerStore,
  event: Parameters<SchedulerStore["append"]>[0],
  lifecycle?: ToolExecutionOutput["lifecycle"]
): ToolExecutionOutput {
  try {
    const events = store.readRun(event.runId);
    const projection = events.length > 0
      ? rebuildSchedulerProjection(events)
      : undefined;
    if (projection) {
      assertPendingUserGuidanceAllowsEvent(projection, event);
      assertOpenArchitectQuestionAllowsEvent(projection, event);
    }
    const appended = store.append(event);
    return {
      content: [{ type: "json", value: lifecycleEventResult(appended) }],
      isError: false,
      ...(lifecycle ? { lifecycle } : {}),
    };
  } catch (error) {
    return errorOutput(
      "mechanical_transition_rejected",
      error instanceof Error ? error.message : String(error)
    );
  }
}

function architectOnly(context: ToolExecutionContext): ToolExecutionOutput | null {
  return context.actor.role === "architect"
    ? null
    : errorOutput("architect_only", "Only the Architect may use this tool.");
}

/**
 * T3a repair (B1a, extra): the tool-side half of the new-policy readiness
 * gate for the legacy plan/task tools. The reducer is the authority and
 * refuses the same events; this only produces a clearer error earlier.
 * Legacy runs and empty runs always pass.
 */
/**
 * T9 (EP39): per-tool half of the answered zero-mutation guarantee. The
 * reducer refuses forged invokes as well; this returns the precise error
 * before the tool does any other work.
 */
function answeredRunRefused(
  store: SchedulerStore,
  runId: string,
  action: string,
): ToolExecutionOutput | null {
  const events = store.readRun(runId);
  if (events.length === 0) return null;
  const projection = rebuildSchedulerProjection(events);
  if (projection.planningPolicyVersion === 1 && projection.planningTriageDecision === "answer") {
    return errorOutput(
      "answered_run",
      `Answered runs cannot ${action}; convert to build first.`,
    );
  }
  return null;
}

function newPolicyPlanNotReady(
  store: SchedulerStore,
  runId: string,
): ToolExecutionOutput | null {
  const events = store.readRun(runId);
  if (events.length === 0) return null;
  const projection = rebuildSchedulerProjection(events);
  if (projection.planningPolicyVersion === 1 && !readyPlanIdentity(projection)) {
    return errorOutput(
      "plan_not_ready",
      "Scheduler tasks on a new-policy run require a ready plan revision; finish evidence-gated planning first."
    );
  }
  return null;
}

function integratedTaskExamples(projection: ReturnType<typeof rebuildSchedulerProjection>): string {
  const integrated = Object.values(projection.tasks)
    .filter((task) => task.status === "integrated" && task.kind !== "verification_repair" && task.kind !== "final_verification")
    .map((task) => task.id)
    .sort();
  return integrated.length > 0 ? integrated.slice(0, 4).join(", ") : "an implementation task";
}

/** Required checks the runner found nothing to execute for at this revision, each with what to do instead. */
function unrunnableRequiredChecks(plan: FinalVerificationPlan, profile: FinalVerificationExecutionProfile, architectSmoke: boolean): string[] {
  const required = new Set(plan.checks.filter((check) => check.status === "required").map((check) => check.category));
  const issues: string[] = [];
  for (const category of ["build", "tests"] as const) {
    if (required.has(category) && !profile.commands[category]?.length) {
      issues.push(`${category} is required, but the runner found no ${category} command in this repository at this revision; mark it not_applicable with a rationale, or add the command to the project first.`);
    }
  }
  if (required.has("runtime_smoke") && !profile.runtimeSmoke) {
    issues.push(architectSmoke
      ? "runtime_smoke is required, but the runner detects no server to start at this revision. Name the program with runtimeSmoke (label, executable, args with {port}, readinessPath such as /healthz) and the runner will start it on a leased port and probe it, or mark runtime_smoke not_applicable with a rationale."
      : "runtime_smoke is required, but the runner detects no server to start at this revision, and this run cannot start an Architect-named program (that needs full access). Mark runtime_smoke not_applicable with a rationale, and keep any start-and-probe proof in the tests (for example an end-to-end test that starts the built program).");
  }
  if (required.has("browser") && !profile.browser) {
    issues.push("browser is required, but the runner detected no served UI to open at this revision. Mark browser not_applicable with a rationale.");
  }
  return issues;
}

function errorOutput(code: string, message: string, issues?: string[]): ToolExecutionOutput {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    error: { code, message, ...(issues ? { issues } : {}) },
  };
}

function taskSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1 },
      objective: { type: "string", minLength: 1 },
      dependencies: { type: "array", items: { type: "string" } },
      requiredCapabilities: { type: "array", items: { type: "string" } },
      acceptanceCriteria: { type: "array", minItems: 1, items: criterionSchema() },
    },
    required: ["id", "objective", "dependencies", "requiredCapabilities", "acceptanceCriteria"],
    additionalProperties: false,
  };
}

function planReconciliationSchema(): Record<string, unknown> {
  return objectSchema({
    revision: { type: "integer", minimum: 1 },
    summary: { type: "string", minLength: 1 },
    taskUpdates: {
      type: "array",
      items: objectSchema({
        taskId: { type: "string", minLength: 1 },
        action: { type: "string", enum: ["cancel", "revise"] },
        objective: { type: "string", minLength: 1 },
        dependencies: { type: "array", items: { type: "string" } },
        requiredCapabilities: { type: "array", items: { type: "string" } },
        acceptanceCriteria: { type: "array", minItems: 1, items: criterionSchema() },
      }, ["taskId", "action"]),
    },
    newTasks: {
      type: "array",
      minItems: 1,
      items: taskSchema(),
    },
  }, ["revision", "summary", "taskUpdates"]);
}

function criterionSchema(): Record<string, unknown> {
  return objectSchema({
    id: { type: "string", minLength: 1 },
    text: { type: "string", minLength: 1 },
  }, ["id", "text"]);
}

function criterionReviewVerdictSchema(): Record<string, unknown> {
  return objectSchema({
    criterionId: { type: "string", minLength: 1 },
    verdict: { type: "string", enum: ["satisfied", "unsatisfied"] },
    rationale: { type: "string", minLength: 1 },
    evidenceIds: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    artifactHashes: {
      type: "array",
      minItems: 1,
      items: { type: "string", pattern: "^[a-f0-9]{64}$" },
    },
    acceptedFailures: {
      type: "array",
      items: objectSchema({
        evidenceId: { type: "string", minLength: 1 },
        rationale: { type: "string", minLength: 1 },
      }, ["evidenceId", "rationale"]),
    },
    overrideReason: { type: "string", minLength: 1 },
  }, ["criterionId", "verdict", "rationale", "evidenceIds"]);
}

/**
 * The first concrete problem in criterionVerdicts. "each needs criterionId, a verdict, rationale and
 * evidenceIds" listed every field when only verdict was missing; the Architect guessed (tunnel run).
 */
function criterionVerdictIssue(value: unknown): string {
  if (!Array.isArray(value)) return "criterionVerdicts must be an array";
  for (const [index, candidate] of value.entries()) {
    const at = `criterionVerdicts[${index}]${isRecord(candidate) && nonEmpty(candidate.criterionId) ? ` (${candidate.criterionId})` : ""}`;
    if (!isRecord(candidate)) return `${at} must be an object`;
    if (!nonEmpty(candidate.criterionId)) return `${at} is missing criterionId`;
    if (candidate.verdict !== "satisfied" && candidate.verdict !== "unsatisfied") return `${at} needs verdict "satisfied" or "unsatisfied"`;
    if (!nonEmpty(candidate.rationale)) return `${at} is missing rationale`;
    const evidenceIds = stringList(candidate.evidenceIds);
    if (!evidenceIds || evidenceIds.length === 0) return `${at} needs at least one evidenceIds entry`;
    if (candidate.artifactHashes !== undefined) {
      const hashes = stringList(candidate.artifactHashes);
      if (!hashes || hashes.length === 0 || hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) return `${at} artifactHashes must be a non-empty list of 64-hex hashes`;
    }
    if (candidate.acceptedFailures !== undefined && parseAcceptedFailures(candidate.acceptedFailures) === null) return `${at} acceptedFailures is malformed`;
    if (candidate.overrideReason !== undefined && typeof candidate.overrideReason !== "string") return `${at} overrideReason must be a string`;
  }
  return "criterionVerdicts is malformed: each needs criterionId, a verdict, rationale and evidenceIds";
}

function parseCriterionReviewVerdicts(value: unknown): CriterionReviewVerdict[] | null {
  if (!Array.isArray(value)) return null;
  const verdicts: CriterionReviewVerdict[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || !nonEmpty(candidate.criterionId)) return null;
    if (candidate.verdict !== "satisfied" && candidate.verdict !== "unsatisfied") return null;
    if (!nonEmpty(candidate.rationale)) return null;
    const evidenceIds = stringList(candidate.evidenceIds);
    if (!evidenceIds || evidenceIds.length === 0) return null;
    const artifactHashes = candidate.artifactHashes === undefined
      ? undefined
      : stringList(candidate.artifactHashes);
    if (
      candidate.artifactHashes !== undefined &&
      (!artifactHashes || artifactHashes.length === 0 || artifactHashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash)))
    ) return null;
    const acceptedFailures = candidate.acceptedFailures === undefined
      ? undefined
      : parseAcceptedFailures(candidate.acceptedFailures);
    if (candidate.acceptedFailures !== undefined && acceptedFailures === null) return null;
    if (candidate.overrideReason !== undefined && typeof candidate.overrideReason !== "string") return null;
    verdicts.push({
      criterionId: candidate.criterionId,
      verdict: candidate.verdict,
      rationale: candidate.rationale,
      evidenceIds,
      ...(artifactHashes ? { artifactHashes } : {}),
      ...(typeof candidate.overrideReason === "string" ? { overrideReason: candidate.overrideReason } : {}),
      ...(acceptedFailures ? { acceptedFailures } : {}),
    });
  }
  return verdicts;
}

function parseAcceptanceCriteria(value: unknown): AcceptanceCriterion[] | null {
  if (!Array.isArray(value)) return null;
  const criteria: AcceptanceCriterion[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || !nonEmpty(candidate.id) || !nonEmpty(candidate.text)) {
      return null;
    }
    criteria.push({ id: candidate.id, text: candidate.text });
  }
  const validation = validateAcceptanceCriteria(criteria);
  return validation.valid ? criteria : null;
}

function objectSchema(
  properties: Record<string, unknown>,
  required: string[]
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(nonEmpty) ? [...value] : null;
}

function parseAcceptedFailures(value: unknown): AcceptedEvidenceFailure[] | null {
  if (!Array.isArray(value)) return null;
  const failures: AcceptedEvidenceFailure[] = [];
  const evidenceIds = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate) || !nonEmpty(candidate.evidenceId) || !nonEmpty(candidate.rationale)) {
      return null;
    }
    if (evidenceIds.has(candidate.evidenceId)) return null;
    evidenceIds.add(candidate.evidenceId);
    failures.push({
      evidenceId: candidate.evidenceId,
      rationale: candidate.rationale,
    });
  }
  return failures;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function cloneGuidanceAcknowledgementResolution(
  resolution: UserGuidanceAcknowledgementResolution
): UserGuidanceAcknowledgementResolution {
  if (resolution.type === "no_plan_change") {
    return { ...resolution, evidenceIds: [...resolution.evidenceIds] };
  }
  if (resolution.type === "folded_into_planning") {
    return { ...resolution };
  }
  return {
    ...resolution,
    planReconciliation: {
      ...resolution.planReconciliation,
      taskUpdates: resolution.planReconciliation.taskUpdates.map((update) => ({
        ...update,
        ...(update.dependencies ? { dependencies: [...update.dependencies] } : {}),
        ...(update.requiredCapabilities
          ? { requiredCapabilities: [...update.requiredCapabilities] }
          : {}),
        ...(update.acceptanceCriteria
          ? { acceptanceCriteria: update.acceptanceCriteria.map((criterion) => ({ ...criterion })) }
          : {}),
      })),
      ...(resolution.planReconciliation.newTasks
        ? {
            newTasks: resolution.planReconciliation.newTasks.map((task) => ({
              ...task,
              dependencies: [...task.dependencies],
              requiredCapabilities: [...task.requiredCapabilities],
              acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })),
            })),
          }
        : {}),
    },
  };
}
