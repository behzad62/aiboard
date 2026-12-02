import type {
  AcceptanceCriterion,
  CriterionEvidenceLink,
} from "./acceptance-contracts.js";
import type { FinalVerificationCategory } from "./final-verification-contracts.js";
import type { AnyFinalVerificationPlan } from "./verification-plan-v2.js";
import type { SubmissionScopeRecord } from "./submission-scope-contracts.js";
import type { ValidationScope } from "./validation-scope.js";
import type { ValidationBudgetSubmission } from "./validation-budget.js";

export type TaskStatus =
  | "planned"
  | "assigned"
  | "running"
  | "waiting_guidance"
  | "submitted"
  | "architect_review"
  | "approved"
  | "rejected"
  | "integrating"
  | "integration_resolution"
  | "integrated"
  | "failed"
  | "cancelled";

export type BuildTaskKind = "implementation" | "verification_repair" | "final_verification";

export type ReplanReason =
  | "scope_exceeded"
  | "requirement_conflict"
  | "architecture_contradiction"
  | "dependency_missing";

export const REPLAN_REASONS: readonly ReplanReason[] = [
  "scope_exceeded",
  "requirement_conflict",
  "architecture_contradiction",
  "dependency_missing",
];

export interface ReplanRequest {
  reason: ReplanReason;
  summary: string;
  proposedChange: string;
}

export interface VerificationRepairProvenance {
  sourceGenerationId: string;
  finalVerificationTaskId: string;
  targetRevision: string;
  /** v1: the failed categories it repairs. Empty on v2, which names checks in `checkIds`. */
  categories: FinalVerificationCategory[];
  /** VF3: the failed v2 checks it repairs. */
  checkIds?: string[];
  evidenceIds: string[];
  source:
    | { type: "semantic_review"; submissionId: string; reviewId: string }
    | { type: "mechanical_failure"; failureId: string; issueIds: string[]; factIds: string[] };
}

export interface VerifierRepairProvenance {
  sourceReviewId: string;
  targetRevision: string;
  criteria: Array<{ taskId: string; criterionId: string }>;
  evidenceIds: string[];
}

/**
 * T6a: provenance of a repair task planned for a failed integrated-boundary
 * check; it cites the integrated task it repairs.
 */
export interface DeliveryRepairProvenance {
  sourceTaskId: string;
  boundaryId: string;
  integrationRevision: string;
  evidenceIds: string[];
}

/**
 * C5 (AR-R15/AR-R16): the authoritative accepted contract reference a
 * scheduler task carries — the current ready plan revision, its digest and
 * the contract id this task was bridged from. Stamped and refreshed by the
 * kernel bridge (scheduler-store.ts); workers and reviewers resolve the
 * compact semantic contract through it from durable state. Never
 * model-authored: model prose copies are not authoritative. Absent only on
 * legacy runs and pre-bridge tasks.
 */
export interface TaskContractRef {
  readonly revisionId: string;
  readonly digest: string;
  readonly taskId: string;
}

export interface BuildTask {
  reviewSignals?: import("./review-integrity.js").ReviewSignalsRecord;
  encodingSubmission?: import("./encoding-safety.js").EncodingSubmissionRecord;
  submissionScope?: SubmissionScopeRecord;
  /** IV-1: the worker's durable validation-scope report for the current submission (a claim, not evidence). */
  validationScope?: ValidationScope;
  validationBudget?: ValidationBudgetSubmission;
  id: string;
  /** Legacy implementation tasks omit this field; final verification is explicit. */
  kind?: BuildTaskKind;
  objective: string;
  dependencies: string[];
  /** Optional contract-first worker dispatch dependencies (defaults to `dependencies`). */
  implementationDependencies?: string[];
  /** Optional ordered integration dependencies (unioned with `dependencies`). */
  integrationDependencies?: string[];
  status: TaskStatus;
  requiredCapabilities: string[];
  /** Immutable for an active attempt; absent only on legacy pre-P1 plans. */
  acceptanceCriteria?: AcceptanceCriterion[];
  /** Monotonically versions the criterion set across plan revisions. */
  acceptanceCriteriaVersion?: number;
  /** C5: the authoritative accepted contract reference (kernel-stamped). */
  contractRef?: TaskContractRef;
  /** Immutable evidence mapping captured when the current attempt is submitted. */
  criterionEvidenceLinks?: CriterionEvidenceLink[];
  attempt: number;
  /** Architect-granted mechanical ceiling after revising an exhausted failure. */
  attemptLimit?: number;
  assignedWorkerId?: string;
  workspacePath?: string;
  workspaceId?: string;
  workspaceBaselineRevision?: string;
  changeSetId?: string;
  guidanceRequestId?: string;
  failureReason?: string;
  integrationRevision?: string;
  conflictPaths?: string[];
  /** Immutable identity and plan metadata for a kernel-owned final-verification task. */
  generationId?: string;
  targetRevision?: string;
  planVersion?: number;
  verificationPlan?: AnyFinalVerificationPlan;
  verificationSubmissionId?: string;
  verificationReviewId?: string;
  verificationRepair?: VerificationRepairProvenance;
  verifierRepair?: VerifierRepairProvenance;
  deliveryRepair?: DeliveryRepairProvenance;
}

export type FinalVerificationTask = Omit<
  BuildTask,
  "kind" | "generationId" | "targetRevision" | "planVersion" | "verificationPlan" | "changeSetId"
> & {
  kind: "final_verification";
  generationId: string;
  targetRevision: string;
  planVersion: number;
  verificationPlan: AnyFinalVerificationPlan;
  changeSetId?: never;
};

export function isFinalVerificationTask(task: BuildTask): task is FinalVerificationTask {
  return task.kind === "final_verification";
}

export interface TaskGraph {
  tasks: BuildTask[];
  revision: number;
}

export interface PlanTaskUpdate {
  taskId: string;
  action: "cancel" | "revise";
  objective?: string;
  dependencies?: string[];
  requiredCapabilities?: string[];
  acceptanceCriteria?: AcceptanceCriterion[];
}

export interface PlanNewTask {
  id: string;
  objective: string;
  dependencies: string[];
  requiredCapabilities: string[];
  acceptanceCriteria: AcceptanceCriterion[];
}

export interface PlanReconciliation {
  revision: number;
  summary: string;
  taskUpdates: PlanTaskUpdate[];
  /** New scope added atomically beside revise/cancel updates. */
  newTasks?: PlanNewTask[];
}

export type TaskGraphIssueCode =
  | "duplicate_task_id"
  | "missing_dependency"
  | "dependency_cycle"
  | "invalid_final_verification_task"
  | "missing_acceptance_criteria"
  | "invalid_acceptance_criterion"
  | "duplicate_acceptance_criterion_id";

export interface TaskGraphIssue {
  code: TaskGraphIssueCode;
  taskId?: string;
  dependencyId?: string;
  cycle?: string[];
  message: string;
}

export interface TaskGraphValidation {
  valid: boolean;
  issues: TaskGraphIssue[];
}
