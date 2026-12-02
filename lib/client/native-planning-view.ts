import type { ApprovedSourceInputV1, ExplicitStartRequestV1, NativeBuildProjection, NativeBuildUsageProjection, NativeContextManifest, PlanningReadinessSnapshot } from "./runner-v2";
import type { NativeDeliveryReview, NativePlanPhase, NativePlanRevision, NativePlanTask, NativePlanningSchedule } from "../../runner-v2/src/planning-view-contracts";

export function currentPlanningSchedule(projection: NativeBuildProjection, schedule?: NativePlanningSchedule | null): NativePlanningSchedule | undefined {
  const plan = projection.planning?.plan;
  const manifest = projection.planning?.source.manifestsById[projection.planning.source.currentManifestId];
  return schedule?.runId === projection.runId && schedule.lastSequence === projection.lastSequence && schedule.planRevisionId === plan?.currentRevisionId && schedule.planDigest === plan?.currentDigest && schedule.sourceManifestId === manifest?.manifestId && schedule.sourceArtifactDigest === manifest?.artifactDigest ? schedule : undefined;
}

/** Freeze the exact approval shown on screen. Never obtain authority at click time. */
export function displayedPlanStart(readiness: PlanningReadinessSnapshot, idempotencyKey: string): ExplicitStartRequestV1 {
  if (readiness.status !== "ready_start_required" || !readiness.explicitStartRequired || readiness.explicitStartAuthorized || readiness.runPolicy === "plan_only" || readiness.triageDecision !== "build" || (readiness.unreadSectionIds?.length ?? 0) > 0) throw new Error("The displayed plan is not ready for an owner start.");
  if (!readiness.planRevisionId || !readiness.planDigest || !readiness.sourceManifestId || !readiness.sourceArtifactDigest || readiness.planningPolicyVersion !== 1 || readiness.projectDocsPolicyVersion === undefined) throw new Error("The displayed plan identity is incomplete.");
  return Object.freeze({ version: 1, planRevisionId: readiness.planRevisionId, planDigest: readiness.planDigest, sourceManifestId: readiness.sourceManifestId, sourceArtifactDigest: readiness.sourceArtifactDigest, planningPolicyVersion: 1, projectDocsPolicyVersion: readiness.projectDocsPolicyVersion, ownerChoice: "execute", idempotencyKey });
}

export function nativePlanningView(projection: NativeBuildProjection) {
  const planning = projection.planning;
  const revision = planning?.plan?.revisionsById[planning.plan.currentRevisionId];
  const requirements = revision?.requirements ?? planning?.ledger?.requirements ?? [];
  const phases = revision?.phases ?? planning?.ledger?.phases ?? [];
  const phaseRows = phases.map((phase) => {
    const acceptance = revision && projection.delivery?.phaseAcceptances[`${revision.revisionId}:${phase.id}`];
    return { phase, acceptance, verified: Boolean(acceptance && acceptance.planRevisionId === revision?.revisionId) };
  });
  const accepted = requirements.filter((requirement) => requirement.applicability.status === "applicable" && phaseRows.some((row) => row.phase.id === requirement.accountablePhaseId && row.verified && row.acceptance?.requirementIds.includes(requirement.id)));
  const unresolved = requirements.filter((requirement) => requirement.applicability.status === "conditional_pending");
  const applicable = requirements.filter((requirement) => requirement.applicability.status === "applicable");
  const answered = projection.planningTriageDecision === "answer" && projection.requestAnswer !== undefined;
  const complete = projection.status === "completed" && projection.planningTriageDecision === "build" && Boolean(revision) && phaseRows.length > 0 && phaseRows.every((row) => row.verified) && unresolved.length === 0 && accepted.length === applicable.length;
  return { planning, revision, requirements, phaseRows, accepted, unresolved, applicable, answered, complete,
    label: answered ? "Answered request" : complete ? "Delivery complete" : planning?.readiness === "ready" ? "Plan ready — delivery incomplete" : "Planning in progress",
    manifest: planning?.source.manifestsById[planning.source.currentManifestId],
    previousSnapshotEdited: projection.projectDocs?.snapshots?.at(-1)?.previousSnapshotEdited === true,
  };
}

/** A session can contain several calls. Attribute settled usage only when
 * its manifest identifies one purpose, never split totals by guessing. */
export function planningPassRows(manifests: readonly NativeContextManifest[], usage?: NativeBuildUsageProjection | null) {
  return manifests.map((manifest) => {
    const peers = manifests.filter((other) => other.sessionId === manifest.sessionId);
    const calls = Object.values(usage?.reservations ?? {}).filter((reservation) => reservation.kind === "model" && reservation.attribution?.sessionId === manifest.sessionId && reservation.status === "settled");
    const attributed = peers.length === 1 && calls.length > 0 && calls.every((call) => Number.isSafeInteger(call.actual?.inputTokens) && Number.isSafeInteger(call.actual?.outputTokens) && call.actual!.inputTokens! >= 0 && call.actual!.outputTokens! >= 0);
    return { manifest, attributed,
      inputTokens: attributed ? calls.reduce((sum, call) => sum + (call.actual?.inputTokens ?? 0), 0) : undefined,
      outputTokens: attributed ? calls.reduce((sum, call) => sum + (call.actual?.outputTokens ?? 0), 0) : undefined,
      costMicros: attributed && calls.every((call) => call.costBasis?.kind === "api_estimate" && Number.isSafeInteger(call.actual?.estimatedCostMicros) && call.actual!.estimatedCostMicros! >= 0) ? calls.reduce((sum, call) => sum + (call.actual?.estimatedCostMicros ?? 0), 0) : undefined,
      tokenQuality: attributed && calls.every((call) => call.tokenSources?.inputTokens === "reported" && call.tokenSources?.outputTokens === "reported") ? "reported" : "estimated or mixed",
    };
  });
}

/**
 * The owner's own Build request as an approved specification. Submitting the request is the
 * approval, so evidence-gated planning needs no separate document upload.
 */
export function requestSpecificationSource(requestText: string): ApprovedSourceInputV1 {
  const text = requestText.trim();
  if (!text) throw new Error("The Build request is empty, so it cannot serve as the specification.");
  const bytes = new TextEncoder().encode(`${text}\n`);
  if (bytes.length > 512 * 1024) throw new Error("The Build request is longer than the 512 KiB specification limit.");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { version: 1, approval: "approved_spec", bytesBase64: btoa(binary), mediaType: "text/markdown", encoding: "utf-8" };
}

export interface PlanRevisionSummary {
  currentRevisionId?: string;
  previousRevisionId?: string;
  isMidRunRevision: boolean;
  addedTaskIds: string[];
  removedTaskIds: string[];
  modifiedTaskIds: string[];
  completedTaskCount: number;
  totalTaskCount: number;
}

export interface TaskDeliveryReviewSummary {
  reviewId: string;
  stage?: string;
  satisfied?: boolean;
  summary?: string;
  reviewer?: string;
  findings: Array<{
    id: string;
    severity?: string;
    category?: string;
    claim?: string;
    location?: string;
  }>;
  historicalCount: number;
}

export interface TaskPlanContext {
  phaseId?: string;
  phasePurpose?: string;
  requirementIds: string[];
  outcomeUser?: string;
  definitionOfDone?: string;
  writableSurfaces: string[];
  forbiddenSurfaces: string[];
  unblocksTaskIds: string[];
  latestReview?: TaskDeliveryReviewSummary;
}

type RuntimePlanTask = NativePlanTask & {
  readonly phaseId?: string;
  readonly accountablePhaseId?: string;
  readonly requirementIds?: readonly string[];
};

type RuntimePlanPhase = NativePlanPhase & {
  readonly taskIds?: readonly string[];
  readonly contributingTaskIds?: readonly string[];
};

type RuntimePlanRevision = Omit<NativePlanRevision, "tasks" | "phases"> & {
  readonly createdAt?: string;
  readonly tasks: readonly RuntimePlanTask[];
  readonly phases: readonly RuntimePlanPhase[];
};

interface RuntimeReviewFinding {
  readonly id?: string;
  readonly findingId?: string;
  readonly severity?: string;
  readonly category?: string;
  readonly claim?: string;
  readonly description?: string;
  readonly message?: string;
  readonly location?: string | { readonly path?: string; readonly line?: number | string; readonly lines?: string };
  readonly path?: string;
  readonly line?: number | string;
}

type RuntimeDeliveryReview = NativeDeliveryReview & {
  readonly stage?: string;
  readonly summary?: string;
  readonly reviewerRuntimeId?: string;
  readonly reviewerModelIdentity?: string;
  readonly reviewer?: string;
  readonly findings?: readonly RuntimeReviewFinding[];
};

const COMPLETED_TASK_STATUSES: ReadonlySet<string> = new Set(["done", "accepted", "integrated"]);

function revisionNumericSuffix(revisionId: string): number | undefined {
  const match = /(\d+)$/.exec(revisionId);
  if (!match) return undefined;
  const value = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(value) ? value : undefined;
}

function sortPlanRevisions(revisions: readonly RuntimePlanRevision[]): RuntimePlanRevision[] {
  return revisions
    .map((revision, index) => ({
      revision,
      index,
      createdAtMs: typeof revision.createdAt === "string" ? Date.parse(revision.createdAt) : Number.NaN,
      numericSuffix: revisionNumericSuffix(revision.revisionId),
    }))
    .sort((left, right) => {
      const leftHasTime = Number.isFinite(left.createdAtMs);
      const rightHasTime = Number.isFinite(right.createdAtMs);
      if (leftHasTime && rightHasTime && left.createdAtMs !== right.createdAtMs) {
        return left.createdAtMs - right.createdAtMs;
      }
      if (left.numericSuffix !== undefined && right.numericSuffix !== undefined && left.numericSuffix !== right.numericSuffix) {
        return left.numericSuffix - right.numericSuffix;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.revision);
}

function sameStringList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  const a = [...(left ?? [])].sort();
  const b = [...(right ?? [])].sort();
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function isPlanTaskModified(previous: NativePlanTask, current: NativePlanTask): boolean {
  if (previous.outcome.user !== current.outcome.user) return true;
  if (!sameStringList(previous.dependencies, current.dependencies)) return true;
  if (previous.acceptance.definitionOfDone !== current.acceptance.definitionOfDone) return true;
  if (!sameStringList(previous.writableSurfaces, current.writableSurfaces)) return true;
  return false;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function formatFindingLocation(finding: RuntimeReviewFinding): string | undefined {
  const direct = nonEmptyString(finding.location);
  if (direct) return direct;
  if (finding.location && typeof finding.location === "object") {
    const path = nonEmptyString(finding.location.path);
    if (path) {
      const linePart =
        finding.location.line !== undefined && String(finding.location.line).trim().length > 0
          ? String(finding.location.line)
          : nonEmptyString(finding.location.lines);
      return linePart ? `${path}:${linePart}` : path;
    }
  }
  const fallbackPath = nonEmptyString(finding.path);
  if (fallbackPath) {
    const linePart = finding.line !== undefined && String(finding.line).trim().length > 0 ? String(finding.line) : undefined;
    return linePart ? `${fallbackPath}:${linePart}` : fallbackPath;
  }
  return undefined;
}

export function planRevisionSummary(projection: NativeBuildProjection | null | undefined): PlanRevisionSummary {
  if (!projection) {
    return {
      isMidRunRevision: false,
      addedTaskIds: [],
      removedTaskIds: [],
      modifiedTaskIds: [],
      completedTaskCount: 0,
      totalTaskCount: 0,
    };
  }

  const plan = projection.planning?.plan;
  const currentRevisionId = plan?.currentRevisionId;
  const revisionsById = (plan?.revisionsById ?? {}) as Readonly<Record<string, RuntimePlanRevision>>;
  const currentRevision = currentRevisionId ? revisionsById[currentRevisionId] : undefined;

  let previousRevision: RuntimePlanRevision | undefined;
  if (currentRevisionId) {
    const sorted = sortPlanRevisions(Object.values(revisionsById));
    const currentIndex = sorted.findIndex((candidate) => candidate.revisionId === currentRevisionId);
    if (currentIndex > 0) {
      previousRevision = sorted[currentIndex - 1];
    }
  }
  const previousRevisionId = previousRevision?.revisionId;

  const addedTaskIds: string[] = [];
  const removedTaskIds: string[] = [];
  const modifiedTaskIds: string[] = [];

  if (currentRevision && previousRevision) {
    const previousById = new Map(previousRevision.tasks.map((task) => [task.id, task]));
    const currentById = new Map(currentRevision.tasks.map((task) => [task.id, task]));

    for (const task of currentRevision.tasks) {
      const prior = previousById.get(task.id);
      if (!prior) {
        addedTaskIds.push(task.id);
      } else if (isPlanTaskModified(prior, task)) {
        modifiedTaskIds.push(task.id);
      }
    }

    for (const task of previousRevision.tasks) {
      if (!currentById.has(task.id)) {
        removedTaskIds.push(task.id);
      }
    }
  }

  const allTasks = Object.values(projection.tasks ?? {});
  const completedTaskCount = allTasks.filter(
    (task) => task.kind !== "final_verification" && COMPLETED_TASK_STATUSES.has(task.status),
  ).length;
  const totalTaskCount = currentRevision
    ? currentRevision.tasks.length
    : allTasks.filter((task) => task.kind !== "final_verification" && task.status !== "cancelled").length;
  const hasAnyAttempt = allTasks.some((task) => typeof task.attempt === "number" && task.attempt > 0);
  const isMidRunRevision = Boolean(previousRevisionId) && (completedTaskCount > 0 || hasAnyAttempt);

  return {
    ...(currentRevisionId ? { currentRevisionId } : {}),
    ...(previousRevisionId ? { previousRevisionId } : {}),
    isMidRunRevision,
    addedTaskIds,
    removedTaskIds,
    modifiedTaskIds,
    completedTaskCount,
    totalTaskCount,
  };
}

export function taskPlanContext(projection: NativeBuildProjection | null | undefined, taskId: string): TaskPlanContext {
  if (!projection || !taskId) {
    return {
      requirementIds: [],
      writableSurfaces: [],
      forbiddenSurfaces: [],
      unblocksTaskIds: [],
    };
  }

  const planning = projection.planning;
  const revision = (planning?.plan?.currentRevisionId
    ? planning.plan.revisionsById[planning.plan.currentRevisionId]
    : undefined) as RuntimePlanRevision | undefined;
  const requirements = revision?.requirements ?? planning?.ledger?.requirements ?? [];
  const phases = (revision?.phases ?? planning?.ledger?.phases ?? []) as readonly RuntimePlanPhase[];
  const planTask = revision?.tasks.find((task) => task.id === taskId);

  const requirementIdSet = new Set<string>();
  for (const requirement of requirements) {
    if (requirement.contributingTaskIds.includes(taskId)) {
      requirementIdSet.add(requirement.id);
    }
  }
  if (Array.isArray(planTask?.requirementIds)) {
    for (const requirementId of planTask.requirementIds) {
      if (typeof requirementId === "string" && requirementId.length > 0) {
        requirementIdSet.add(requirementId);
      }
    }
  }
  const requirementIds = [...requirementIdSet];

  const directPhaseId = nonEmptyString(planTask?.accountablePhaseId) ?? nonEmptyString(planTask?.phaseId);
  let matchedPhase = directPhaseId ? phases.find((phase) => phase.id === directPhaseId) : undefined;
  if (!matchedPhase) {
    matchedPhase = phases.find(
      (phase) => phase.contributingTaskIds?.includes(taskId) || phase.taskIds?.includes(taskId),
    );
  }
  let resolvedPhaseId = matchedPhase?.id ?? directPhaseId;
  if (!matchedPhase && !resolvedPhaseId) {
    const owningRequirement = requirements.find(
      (requirement) =>
        requirement.contributingTaskIds.includes(taskId) || requirementIdSet.has(requirement.id),
    );
    if (owningRequirement?.accountablePhaseId) {
      resolvedPhaseId = owningRequirement.accountablePhaseId;
      matchedPhase = phases.find((phase) => phase.id === resolvedPhaseId);
    }
  }
  if (!matchedPhase && requirementIds.length > 0) {
    matchedPhase = phases.find((phase) =>
      phase.requirementIds.some((requirementId) => requirementIdSet.has(requirementId)),
    );
    if (matchedPhase) resolvedPhaseId = matchedPhase.id;
  }

  const unblocksSet = new Set<string>();
  for (const candidate of revision?.tasks ?? []) {
    if (candidate.id !== taskId && candidate.dependencies.includes(taskId)) {
      unblocksSet.add(candidate.id);
    }
  }
  for (const candidate of Object.values(projection.tasks ?? {})) {
    if (candidate.id !== taskId && candidate.dependencies.includes(taskId)) {
      unblocksSet.add(candidate.id);
    }
  }

  const reviewHistory = (projection.delivery?.reviewHistory?.[taskId] ?? []) as readonly RuntimeDeliveryReview[];
  const rawReview = (projection.delivery?.reviews?.[taskId] ?? reviewHistory.at(-1)) as RuntimeDeliveryReview | undefined;
  let latestReview: TaskDeliveryReviewSummary | undefined;
  if (rawReview) {
    const reviewer =
      nonEmptyString(rawReview.reviewerRuntimeId) ??
      nonEmptyString(rawReview.reviewerModelIdentity) ??
      nonEmptyString(rawReview.reviewer);
    const findings = Array.isArray(rawReview.findings)
      ? rawReview.findings.map((finding, index) => {
          const claim =
            nonEmptyString(finding.claim) ??
            nonEmptyString(finding.description) ??
            nonEmptyString(finding.message);
          const location = formatFindingLocation(finding);
          return {
            id: nonEmptyString(finding.id) ?? nonEmptyString(finding.findingId) ?? `finding-${index + 1}`,
            ...(nonEmptyString(finding.severity) ? { severity: finding.severity } : {}),
            ...(nonEmptyString(finding.category) ? { category: finding.category } : {}),
            ...(claim ? { claim } : {}),
            ...(location ? { location } : {}),
          };
        })
      : [];
    latestReview = {
      reviewId: rawReview.reviewId,
      ...(nonEmptyString(rawReview.stage) ? { stage: rawReview.stage } : {}),
      ...(typeof rawReview.satisfied === "boolean" ? { satisfied: rawReview.satisfied } : {}),
      ...(nonEmptyString(rawReview.summary) ? { summary: rawReview.summary } : {}),
      ...(reviewer ? { reviewer } : {}),
      findings,
      historicalCount: reviewHistory.length,
    };
  }

  return {
    ...(resolvedPhaseId ? { phaseId: resolvedPhaseId } : {}),
    ...(matchedPhase?.purpose ? { phasePurpose: matchedPhase.purpose } : {}),
    requirementIds,
    ...(planTask?.outcome?.user ? { outcomeUser: planTask.outcome.user } : {}),
    ...(planTask?.acceptance?.definitionOfDone ? { definitionOfDone: planTask.acceptance.definitionOfDone } : {}),
    writableSurfaces: planTask?.writableSurfaces ? [...planTask.writableSurfaces] : [],
    forbiddenSurfaces: planTask?.forbiddenSurfaces ? [...planTask.forbiddenSurfaces] : [],
    unblocksTaskIds: [...unblocksSet],
    ...(latestReview ? { latestReview } : {}),
  };
}
