import type { ExecutionPlanRevision } from "./planning-contracts.js";

/** Kernel-stamped per revision ("accepted plan revision <id>"); comparing it marked every task changed. */
const RESTAMPED_TASK_FIELDS = ["requiredBase"] as const;
/** Derived from the tasks and requirements, which are diffed themselves; omitted from the review. */
const DERIVED_REQUIREMENT_FIELDS = ["contributingTaskIds"] as const;
const DERIVED_PHASE_FIELDS = ["requirementIds", "contributingTaskIds"] as const;

type Keyed = { readonly id: string };

export interface PlanSectionDiff {
  added: unknown[];
  changed: unknown[];
  removed: string[];
  unchanged: unknown[];
}

export interface PlanRevisionDiff {
  priorRevisionId: string;
  revisionId: string;
  note: string;
  tasks: PlanSectionDiff;
  /** Pre-revision versions of tasks in `tasks.changed`, so a re-reviewer can inspect the exact before/after contract. */
  priorChangedTasks?: unknown[];
  phases: PlanSectionDiff;
  requirements: PlanSectionDiff;
  planningDecisions: PlanSectionDiff;
  validationObligations: { changed: false } | { changed: true; before: readonly string[]; after: readonly string[] };
}

/**
 * What a coverage re-review needs from a revised plan: everything that changed since the revision the
 * prior review judged, in full, plus the prior versions of changed tasks and the full records of any
 * unchanged tasks directly coupled to or referenced by added/changed items (so relocated work or
 * dependency neighbors are never truncated away). Unrelated unchanged items stay compact by id.
 */
export function planRevisionDiff(prior: ExecutionPlanRevision, current: ExecutionPlanRevision): PlanRevisionDiff {
  const phases = diffSection(prior.phases, current.phases, (phase) => without(phase, DERIVED_PHASE_FIELDS));
  const requirements = diffSection(prior.requirements, current.requirements, (requirement) => without(requirement, DERIVED_REQUIREMENT_FIELDS));
  const planningDecisions = diffSection(prior.planningDecisions, current.planningDecisions);

  const priorTasksById = new Map(prior.tasks.map((task) => [task.id, task]));
  const nextTaskIds = new Set(current.tasks.map((task) => task.id));
  const addedTasks: ExecutionPlanRevision["tasks"][number][] = [];
  const changedTasks: ExecutionPlanRevision["tasks"][number][] = [];
  const unchangedTasks: ExecutionPlanRevision["tasks"][number][] = [];
  const priorChangedTasks: unknown[] = [];
  const removedTaskIds: string[] = [];

  for (const task of current.tasks) {
    const earlier = priorTasksById.get(task.id);
    if (!earlier) {
      addedTasks.push(task);
    } else if (stableJson(without(earlier, RESTAMPED_TASK_FIELDS)) !== stableJson(without(task, RESTAMPED_TASK_FIELDS))) {
      changedTasks.push(task);
      priorChangedTasks.push(without(earlier, RESTAMPED_TASK_FIELDS));
    } else {
      unchangedTasks.push(task);
    }
  }
  for (const task of prior.tasks) {
    if (!nextTaskIds.has(task.id)) removedTaskIds.push(task.id);
  }

  // Any unchanged task that depends on an added/changed task, is depended on by one,
  // or is named anywhere in the added/changed tasks, requirements, or planning decisions
  // rides in full so the coverage reviewer can verify relocated work and dependency edges.
  const touchedTaskIds = new Set<string>([
    ...addedTasks.map((t) => t.id),
    ...changedTasks.map((t) => t.id),
    ...removedTaskIds,
  ]);
  const touchedDeps = new Set<string>();
  for (const task of [...addedTasks, ...changedTasks]) {
    for (const dep of task.dependencies ?? []) touchedDeps.add(dep);
  }
  const changedPayloadText = JSON.stringify([
    addedTasks,
    changedTasks,
    priorChangedTasks,
    requirements.added,
    requirements.changed,
    planningDecisions.added,
    planningDecisions.changed,
  ]);
  const namedTaskIds = new Set<string>();
  // A longer task id identifies one task even when it contains another id.
  const otherPayloadText = changedPayloadText.replace(/[A-Za-z0-9_-]+/g, (token) => {
    if (!nextTaskIds.has(token) && !priorTasksById.has(token)) return token;
    namedTaskIds.add(token);
    return "";
  });

  const isCoupledUnchanged = (task: ExecutionPlanRevision["tasks"][number]): boolean => {
    if (touchedDeps.has(task.id)) return true;
    if ((task.dependencies ?? []).some((dep) => touchedTaskIds.has(dep))) return true;
    if (task.id.length < 2) return false;
    const referenceText = /^[A-Za-z0-9_-]+$/.test(task.id) ? otherPayloadText : changedPayloadText;
    return namedTaskIds.has(task.id) || referenceText.includes(task.id);
  };

  const tasks: PlanSectionDiff = {
    added: addedTasks.map((task) => without(task, RESTAMPED_TASK_FIELDS)),
    changed: changedTasks.map((task) => without(task, RESTAMPED_TASK_FIELDS)),
    removed: removedTaskIds,
    unchanged: unchangedTasks.map((task) =>
      isCoupledUnchanged(task)
        ? without(task, RESTAMPED_TASK_FIELDS)
        : {
            id: task.id,
            outcome: truncate((task as { outcome?: { user?: string } }).outcome?.user ?? "", 120),
          }
    ),
  };

  return {
    priorRevisionId: prior.revisionId,
    revisionId: current.revisionId,
    note: "Only what changed since the revision the prior review judged. Added and changed items are complete (priorChangedTasks holds the prior version of each changed task); unchanged tasks referenced by or coupled via dependencies to changed items are also included in full, while unrelated unchanged items are listed by id (tasks with a summary outcome).",
    tasks,
    ...(priorChangedTasks.length > 0 ? { priorChangedTasks } : {}),
    phases,
    requirements,
    planningDecisions,
    validationObligations: stableJson(prior.validationObligations) === stableJson(current.validationObligations)
      ? { changed: false }
      : { changed: true, before: prior.validationObligations, after: current.validationObligations },
  };
}

function diffSection<T extends Keyed>(
  before: readonly T[],
  after: readonly T[],
  comparable: (item: T) => unknown = (item) => item,
  unchangedSummary: (item: T) => unknown = (item) => item.id,
): PlanSectionDiff {
  const prior = new Map(before.map((item) => [item.id, item]));
  const next = new Set(after.map((item) => item.id));
  const diff: PlanSectionDiff = { added: [], changed: [], removed: [], unchanged: [] };
  for (const item of after) {
    const earlier = prior.get(item.id);
    if (!earlier) diff.added.push(comparable(item));
    else if (stableJson(comparable(earlier)) !== stableJson(comparable(item))) diff.changed.push(comparable(item));
    else diff.unchanged.push(unchangedSummary(item));
  }
  for (const item of before) if (!next.has(item.id)) diff.removed.push(item.id);
  return diff;
}

function without<T>(item: T, fields: readonly string[]): T {
  const copy = { ...(item as Record<string, unknown>) };
  for (const field of fields) delete copy[field];
  return copy as T;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Key order is not meaning: an upserted item with reordered keys is not a change. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)))
    : entry);
}
