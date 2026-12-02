import type {
  BuildTask,
  TaskGraphIssue,
  TaskGraphValidation,
  TaskStatus,
} from "./task-contracts.js";
import { isFinalVerificationTask } from "./task-contracts.js";
import { validateAcceptanceCriteria } from "./acceptance-contracts.js";
import { planAnyFinalVerification } from "./verification-plan-v2.js";

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  planned: ["assigned", "cancelled"],
  assigned: ["running", "planned", "cancelled"],
  running: ["waiting_guidance", "submitted", "failed", "cancelled"],
  waiting_guidance: ["running", "planned", "cancelled"],
  submitted: ["architect_review", "planned"],
  architect_review: ["approved", "rejected"],
  approved: ["integrating", "planned", "cancelled"],
  rejected: ["planned", "cancelled"],
  integrating: ["integrated", "integration_resolution"],
  integration_resolution: ["integrating", "cancelled"],
  integrated: [],
  failed: ["planned", "cancelled"],
  cancelled: [],
};

export function validateTaskGraph(
  tasks: readonly BuildTask[],
  options: { requireAcceptanceCriteria?: boolean } = {}
): TaskGraphValidation {
  const issues: TaskGraphIssue[] = [];
  const counts = new Map<string, number>();
  for (const task of tasks) counts.set(task.id, (counts.get(task.id) ?? 0) + 1);
  for (const [id, count] of counts) {
    if (count > 1) {
      issues.push({
        code: "duplicate_task_id",
        taskId: id,
        message: `Task ID ${id} occurs ${count} times.`,
      });
    }
  }

  const ids = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    if (isFinalVerificationTask(task)) {
      try {
        if (!task.generationId.trim() || !task.targetRevision.trim()) {
          throw new Error("generation and target revision are required");
        }
        if (!Number.isSafeInteger(task.planVersion) || task.planVersion < 1) {
          throw new Error("plan version must be a positive integer");
        }
        if (Object.hasOwn(task, "changeSetId") && task.changeSetId !== undefined) {
          throw new Error("final verification tasks cannot carry a ChangeSet");
        }
        planAnyFinalVerification(task.verificationPlan);
      } catch (error) {
        issues.push({
          code: "invalid_final_verification_task",
          taskId: task.id,
          message: `Final verification task ${task.id} is invalid: ${
            error instanceof Error ? error.message : String(error)
          }.`,
        });
      }
      continue;
    }
    if (task.kind === "verification_repair") {
      const hasFinalProvenance = Boolean(
        task.verificationRepair &&
        !task.verifierRepair &&
        !task.deliveryRepair &&
        task.verificationRepair.sourceGenerationId.trim() &&
        task.verificationRepair.finalVerificationTaskId.trim() &&
        validVerificationRepairSource(task.verificationRepair.source) &&
        task.verificationRepair.targetRevision.trim() &&
        // VF3: a v2 repair names its failed checks; a v1 repair its categories.
        (task.verificationRepair.checkIds !== undefined
          ? task.verificationRepair.categories.length === 0 &&
            task.verificationRepair.checkIds.length > 0 &&
            new Set(task.verificationRepair.checkIds).size === task.verificationRepair.checkIds.length
          : task.verificationRepair.categories.length > 0 &&
            new Set(task.verificationRepair.categories).size ===
              task.verificationRepair.categories.length),
      );
      const hasVerifierProvenance = Boolean(
        task.verifierRepair &&
        !task.verificationRepair &&
        !task.deliveryRepair &&
        validVerifierRepairProvenance(task.verifierRepair),
      );
      // T6a: a boundary-failure repair cites its integrated source task.
      const hasDeliveryProvenance = Boolean(
        task.deliveryRepair &&
        !task.verificationRepair &&
        !task.verifierRepair &&
        task.deliveryRepair.sourceTaskId.trim() &&
        task.deliveryRepair.boundaryId.trim() &&
        task.deliveryRepair.integrationRevision.trim() &&
        Array.isArray(task.deliveryRepair.evidenceIds),
      );
      if (!hasFinalProvenance && !hasVerifierProvenance && !hasDeliveryProvenance) {
        issues.push({
          code: "invalid_final_verification_task",
          taskId: task.id,
          message: `Verification repair task ${task.id} has invalid provenance.`,
        });
      }
    } else if (
      task.verificationRepair !== undefined ||
      task.verifierRepair !== undefined ||
      task.deliveryRepair !== undefined
    ) {
      issues.push({
        code: "invalid_final_verification_task",
        taskId: task.id,
        message: `Implementation task ${task.id} cannot carry verification repair provenance.`,
      });
    }
    if (
      task.generationId !== undefined ||
      task.targetRevision !== undefined ||
      task.planVersion !== undefined ||
      task.verificationPlan !== undefined ||
      task.verificationSubmissionId !== undefined ||
      task.verificationReviewId !== undefined
    ) {
      issues.push({
        code: "invalid_final_verification_task",
        taskId: task.id,
        message: `Implementation task ${task.id} cannot carry final verification metadata.`,
      });
    }
  }
  const strictCriteria = options.requireAcceptanceCriteria === true ||
    tasks.some((task) => task.acceptanceCriteria !== undefined);
  if (strictCriteria) {
    for (const task of tasks) {
      if (isFinalVerificationTask(task)) continue;
      if (task.status === "cancelled") continue;
      if (!task.acceptanceCriteria) {
        issues.push({
          code: "missing_acceptance_criteria",
          taskId: task.id,
          message: `Task ${task.id} requires at least one acceptance criterion.`,
        });
        continue;
      }
      const criteria = validateAcceptanceCriteria(task.acceptanceCriteria);
      for (const issue of criteria.issues) {
        issues.push({
          code: issue.toLowerCase().includes("duplicate")
            ? "duplicate_acceptance_criterion_id"
            : "invalid_acceptance_criterion",
          taskId: task.id,
          message: `Task ${task.id}: ${issue}`,
        });
      }
    }
  }
  const missing = new Set<string>();
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      const key = `${task.id}\0${dependency}`;
      if (!ids.has(dependency) && !missing.has(key)) {
        missing.add(key);
        issues.push({
          code: "missing_dependency",
          taskId: task.id,
          dependencyId: dependency,
          message: `Task ${task.id} depends on missing task ${dependency}.`,
        });
      }
    }
  }

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const cycle = findCycle(byId);
  if (cycle) {
    issues.push({
      code: "dependency_cycle",
      cycle,
      message: `Task dependencies contain a cycle: ${cycle.join(" -> ")}.`,
    });
  }
  return { valid: issues.length === 0, issues };
}

export function taskImplementationDependencies(task: Pick<BuildTask, "dependencies" | "implementationDependencies">): readonly string[] {
  return task.implementationDependencies ?? task.dependencies;
}

export function taskIntegrationDependencies(task: Pick<BuildTask, "dependencies" | "integrationDependencies">): readonly string[] {
  if (!task.integrationDependencies || task.integrationDependencies.length === 0) {
    return task.dependencies;
  }
  return [...new Set([...task.dependencies, ...task.integrationDependencies])];
}

export function readyTaskIds(tasks: readonly BuildTask[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks
    .filter(
      (task) =>
        !isFinalVerificationTask(task) &&
        task.status === "planned" &&
        taskImplementationDependencies(task).every(
          (dependency) => byId.get(dependency)?.status === "integrated"
        )
    )
    .map((task) => task.id);
}

/**
 * T4 (EP08/EP13): why a task is not dependency-eligible, or undefined when
 * its implementation dependencies are complete. A missing reference and an incomplete
 * dependency both block; phase labels never do — two unrelated complete
 * tasks need no phase-order dependency, and eligibility never follows
 * from unconditional phase completion.
 */
export function dependencyBlockReason(
  tasks: readonly BuildTask[],
  taskId: string,
): string | undefined {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const task = byId.get(taskId);
  if (!task) return `Unknown task ${taskId}.`;
  for (const dependency of taskImplementationDependencies(task)) {
    const parent = byId.get(dependency);
    if (!parent) {
      return `Task ${taskId} depends on missing task ${dependency}.`;
    }
    if (parent.status !== "integrated") {
      return (
        `Task ${taskId} waits for dependency ${dependency} ` +
        `(status ${parent.status}).`
      );
    }
  }
  return undefined;
}

/**
 * P1-1: why an approved/integrating task cannot yet integrate into the integration
 * branch, or undefined when all `dependencies` + `integrationDependencies` are integrated.
 */
export function integrationDependencyBlockReason(
  tasks: readonly BuildTask[],
  taskId: string,
): string | undefined {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const task = byId.get(taskId);
  if (!task) return `Unknown task ${taskId}.`;
  for (const dependency of taskIntegrationDependencies(task)) {
    const parent = byId.get(dependency);
    if (!parent) {
      return `Task ${taskId} cannot integrate: missing integration dependency ${dependency}.`;
    }
    if (parent.status !== "integrated") {
      return (
        `Task ${taskId} waits to integrate after ${dependency} ` +
        `(status ${parent.status}).`
      );
    }
  }
  return undefined;
}

export function applyTaskTransition(
  task: BuildTask,
  status: TaskStatus,
  patch: Partial<Omit<BuildTask, "id" | "status">> = {}
): BuildTask {
  if (
    task.kind === "verification_repair" &&
    (
      Object.hasOwn(patch, "verificationRepair") ||
      Object.hasOwn(patch, "verifierRepair") ||
      Object.hasOwn(patch, "deliveryRepair") ||
      Object.hasOwn(patch, "kind")
    )
  ) {
    throw new Error("Verification repair provenance and kind are immutable.");
  }
  if (isFinalVerificationTask(task)) {
    if (status !== "cancelled") {
      throw new Error(
        `Kernel-owned final verification task ${task.id} cannot be scheduled as a worker task.`
      );
    }
    if (Object.hasOwn(patch, "changeSetId") && patch.changeSetId !== undefined) {
      throw new Error("Final verification tasks cannot produce a ChangeSet.");
    }
    for (const field of [
      "kind",
      "generationId",
      "targetRevision",
      "planVersion",
      "verificationPlan",
    ] as const) {
      if (Object.hasOwn(patch, field)) {
        throw new Error(`Final verification task ${field} is immutable.`);
      }
    }
  }
  if (!TRANSITIONS[task.status].includes(status)) {
    throw new Error(
      `Task ${task.id} cannot transition from ${task.status} to ${status}.`
    );
  }
  if (Object.hasOwn(patch, "acceptanceCriteria")) {
    throw new Error("Acceptance criteria cannot mutate through a task transition.");
  }
  if (Object.hasOwn(patch, "criterionEvidenceLinks") && status !== "submitted") {
    throw new Error("Criterion evidence links may only be recorded when submitting a task.");
  }
  const isStaleBaselineRebase =
    status === "planned" &&
    (task.status === "submitted" || task.status === "approved");
  const startsRetry =
    status === "planned" &&
    (task.status === "rejected" || task.status === "failed" || task.status === "waiting_guidance" || isStaleBaselineRebase);
  return {
    ...task,
    ...patch,
    ...(task.acceptanceCriteria
      ? { acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ ...criterion })) }
      : {}),
    ...(task.criterionEvidenceLinks
      ? {
          criterionEvidenceLinks: task.criterionEvidenceLinks.map((link) => ({
            ...link,
            artifactHashes: [...link.artifactHashes],
          })),
        }
      : {}),
    ...(patch.criterionEvidenceLinks
      ? {
          criterionEvidenceLinks: patch.criterionEvidenceLinks.map((link) => ({
            ...link,
            artifactHashes: [...link.artifactHashes],
          })),
        }
      : {}),
    ...(startsRetry
      ? {
          assignedWorkerId: undefined,
          changeSetId: undefined,
          criterionEvidenceLinks: undefined,
          ...(task.submissionScope ? { submissionScope: undefined } : {}),
          ...(task.reviewSignals ? { reviewSignals: undefined } : {}),
          ...(task.encodingSubmission ? { encodingSubmission: undefined } : {}),
          ...(task.validationScope ? { validationScope: undefined } : {}),
          ...(task.validationBudget ? { validationBudget: undefined } : {}),
          ...(isStaleBaselineRebase
            ? {
                workspaceId: undefined,
                workspacePath: undefined,
                workspaceBaselineRevision: undefined,
              }
            : {}),
          failureReason: undefined,
        }
      : {}),
    status,
  };
}

function validVerifierRepairProvenance(
  provenance: import("./task-contracts.js").VerifierRepairProvenance,
): boolean {
  const criterionKeys = provenance.criteria.map(
    (criterion) => `${criterion.taskId}\u0000${criterion.criterionId}`,
  );
  return Boolean(
    provenance.sourceReviewId.trim() &&
    provenance.targetRevision.trim() &&
    provenance.criteria.length > 0 &&
    provenance.criteria.every(
      (criterion) => criterion.taskId.trim() && criterion.criterionId.trim(),
    ) &&
    new Set(criterionKeys).size === criterionKeys.length &&
    provenance.evidenceIds.length > 0 &&
    provenance.evidenceIds.every((evidenceId) => evidenceId.trim()) &&
    new Set(provenance.evidenceIds).size === provenance.evidenceIds.length
  );
}

function validVerificationRepairSource(
  source: import("./task-contracts.js").VerificationRepairProvenance["source"],
): boolean {
  if (source.type === "semantic_review") {
    return Boolean(source.submissionId.trim() && source.reviewId.trim());
  }
  return Boolean(
    source.failureId.trim() &&
    source.issueIds.length > 0 &&
    new Set(source.issueIds).size === source.issueIds.length &&
    new Set(source.factIds).size === source.factIds.length
  );
}

function findCycle(byId: ReadonlyMap<string, BuildTask>): string[] | null {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (id: string): string[] | null => {
    if (visiting.has(id)) {
      const start = path.indexOf(id);
      return [...path.slice(start), id];
    }
    if (visited.has(id)) return null;
    visiting.add(id);
    path.push(id);
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (!byId.has(dependency)) continue;
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.pop();
    visiting.delete(id);
    visited.add(id);
    return null;
  };

  for (const id of byId.keys()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}
