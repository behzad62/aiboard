"use client";

import React from "react";
import { CheckCircle2, ChevronRight, FileCheck2, GitCompareArrows, Layers } from "lucide-react";
import { cn } from "@/lib/utils";
import { NativePlanningPanel } from "@/components/NativePlanningPanel";
import {
  nativePlanningView,
  planRevisionSummary,
  taskPlanContext,
} from "@/lib/client/native-planning-view";
import type {
  NativeBuildProjection,
  NativeBuildUsageProjection,
  NativeRunnerConnection,
} from "@/lib/client/runner-v2";
import type { NativePlanTask } from "@/runner-v2/src/planning-view-contracts";

interface LiveTaskStatusVisual {
  word: string;
  dot: string;
  pill: string;
}

function liveTaskVisual(status: string | undefined): LiveTaskStatusVisual {
  if (status === "done" || status === "accepted" || status === "integrated") {
    return {
      word: "Done",
      dot: "bg-success",
      pill: "border-success/35 bg-success/15 text-success",
    };
  }
  if (
    status === "submitted" ||
    status === "architect_review" ||
    status === "approved" ||
    status === "integrating"
  ) {
    return {
      word: "In review",
      dot: "bg-warning",
      pill: "border-warning/40 bg-warning-soft text-warning",
    };
  }
  if (status === "assigned" || status === "running" || status === "waiting_guidance") {
    return {
      word: "Building",
      dot: "bg-primary motion-safe:animate-pulse",
      pill: "border-primary/40 bg-primary/15 text-primary",
    };
  }
  if (status === "rejected" || status === "integration_resolution") {
    return {
      word: "Fixing",
      dot: "bg-warning",
      pill: "border-warning/40 bg-warning-soft text-warning",
    };
  }
  if (status === "failed") {
    return {
      word: "Failed",
      dot: "bg-destructive",
      pill: "border-destructive/40 bg-destructive/15 text-destructive",
    };
  }
  if (status === "cancelled") {
    return {
      word: "Cancelled",
      dot: "border-2 border-muted-foreground/30",
      pill: "border-border/60 bg-muted/60 text-muted-foreground",
    };
  }
  return {
    word: "Queued",
    dot: "border-2 border-muted-foreground/50",
    pill: "border-border/60 bg-background/60 text-muted-foreground",
  };
}

function coverageFindingsCount(review: unknown): number | undefined {
  if (!review || typeof review !== "object") return undefined;
  const candidate = review as { findings?: unknown };
  return Array.isArray(candidate.findings) ? candidate.findings.length : undefined;
}

function PlanTaskRow({
  task,
  liveStatus,
  requirementIds,
  isNew,
  isUpdated,
  onSelectTask,
}: {
  task: NativePlanTask;
  liveStatus: string | undefined;
  requirementIds: string[];
  isNew: boolean;
  isUpdated: boolean;
  onSelectTask: (taskId: string) => void;
}) {
  const visual = liveTaskVisual(liveStatus);
  return (
    <button
      type="button"
      onClick={() => onSelectTask(task.id)}
      className="group flex w-full items-start gap-3 rounded-xl border bg-background/40 px-3.5 py-3 text-left transition-colors hover:bg-accent/60"
    >
      <span
        className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", visual.dot)}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground">
            {task.id}
          </span>
          <span
            className={cn(
              "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
              visual.pill,
            )}
          >
            {visual.word}
          </span>
          {isNew && (
            <span className="inline-flex items-center rounded-full border border-primary/40 bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
              New
            </span>
          )}
          {isUpdated && (
            <span className="inline-flex items-center rounded-full border border-warning/40 bg-warning-soft px-2 py-0.5 text-[11px] font-medium text-warning">
              Updated
            </span>
          )}
        </div>
        <p className="text-sm leading-snug text-foreground">{task.outcome.user}</p>
        {(task.dependencies.length > 0 || requirementIds.length > 0) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-xs text-muted-foreground">
            {task.dependencies.length > 0 && (
              <span>
                after{" "}
                <span className="font-mono text-foreground/80">
                  {task.dependencies.join(", ")}
                </span>
              </span>
            )}
            {requirementIds.length > 0 && (
              <span className="inline-flex flex-wrap items-center gap-1">
                {requirementIds.map((requirementId) => (
                  <span
                    key={requirementId}
                    className="rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                  >
                    {requirementId}
                  </span>
                ))}
              </span>
            )}
          </div>
        )}
      </div>
      <ChevronRight
        className="mt-1 h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
        aria-hidden="true"
      />
    </button>
  );
}

export function BuildPlanView({
  projection,
  usage,
  connection,
  onProjection,
  onSelectTask,
}: {
  projection: NativeBuildProjection | null;
  usage?: NativeBuildUsageProjection | null;
  connection?: NativeRunnerConnection;
  onProjection: (projection: NativeBuildProjection) => void;
  onSelectTask: (taskId: string) => void;
}) {
  if (!projection) {
    return (
      <section className="glass rounded-2xl border p-5 text-sm text-muted-foreground">
        No build plan is available yet. Once the Architect drafts a plan, its phases, tasks, and
        requirements will appear here.
      </section>
    );
  }

  const view = nativePlanningView(projection);
  const summary = planRevisionSummary(projection);

  if (projection.planningPolicyVersion !== 1) {
    const legacyTasks = Object.values(projection.tasks ?? {}).filter(
      (task) => task.kind !== "final_verification",
    );
    return (
      <div className="space-y-4">
        <section className="glass rounded-2xl border p-5 space-y-2">
          <h2 className="text-base font-semibold">Build plan</h2>
          <p className="text-sm text-muted-foreground">
            This run uses its saved legacy policy, so structured phases and requirements were not
            recorded.
          </p>
          {legacyTasks.length > 0 && (
            <ul className="mt-3 space-y-2">
              {legacyTasks.map((task) => {
                const visual = liveTaskVisual(task.status);
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => onSelectTask(task.id)}
                      className="flex w-full items-center gap-3 rounded-xl border bg-background/40 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/60"
                    >
                      <span
                        className={cn("h-2 w-2 shrink-0 rounded-full", visual.dot)}
                        aria-hidden="true"
                      />
                      <span className="font-mono text-xs font-semibold">{task.id}</span>
                      <span className="min-w-0 flex-1 truncate text-sm">{task.objective}</span>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                          visual.pill,
                        )}
                      >
                        {visual.word}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    );
  }

  const tasks = view.revision?.tasks ?? [];
  const addedSet = new Set(summary.addedTaskIds);
  const modifiedSet = new Set(summary.modifiedTaskIds);
  const acceptedReqIds = new Set(view.accepted.map((requirement) => requirement.id));
  const coverageReview = view.planning?.coverageReview;
  const coverageFindings = coverageFindingsCount(coverageReview);
  const verifiedPhaseCount = view.phaseRows.filter((row) => row.verified).length;

  const taskContexts = new Map(
    tasks.map((task) => [task.id, taskPlanContext(projection, task.id)]),
  );
  const phaseIdSet = new Set(view.phaseRows.map((row) => row.phase.id));
  const tasksByPhase = new Map<string, NativePlanTask[]>();
  const unassignedTasks: NativePlanTask[] = [];
  for (const task of tasks) {
    const phaseId = taskContexts.get(task.id)?.phaseId;
    if (phaseId && phaseIdSet.has(phaseId)) {
      const list = tasksByPhase.get(phaseId) ?? [];
      list.push(task);
      tasksByPhase.set(phaseId, list);
    } else {
      unassignedTasks.push(task);
    }
  }

  const hasRevisionDiff =
    summary.isMidRunRevision &&
    (summary.addedTaskIds.length > 0 ||
      summary.modifiedTaskIds.length > 0 ||
      summary.removedTaskIds.length > 0);

  const readinessTone = view.complete
    ? "border-success/40 bg-success/15 text-success"
    : view.planning?.readiness === "ready"
      ? "border-primary/40 bg-primary/15 text-primary"
      : "border-warning/40 bg-warning-soft text-warning";

  return (
    <div className="space-y-5">
      {/* Summary Header */}
      <section aria-labelledby="plan-summary-title" className="glass rounded-2xl border p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="plan-summary-title" className="text-base font-semibold tracking-tight">
                Execution Plan
              </h2>
              {summary.currentRevisionId && (
                <span className="rounded-md border border-border/70 bg-background/70 px-2 py-0.5 font-mono text-xs font-medium text-foreground">
                  {summary.currentRevisionId}
                </span>
              )}
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium",
                  readinessTone,
                )}
              >
                {view.label}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {summary.completedTaskCount} / {summary.totalTaskCount} tasks done ·{" "}
              {view.requirements.length} requirement{view.requirements.length === 1 ? "" : "s"} ·{" "}
              {view.phaseRows.length} phase{view.phaseRows.length === 1 ? "" : "s"}
            </p>
          </div>

          {coverageReview && (
            <div className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-success/35 bg-success/10 px-3 py-1.5 text-xs text-success">
              <FileCheck2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="font-medium">Coverage reviewed</span>
              <span className="font-mono text-foreground/90">{coverageReview.reviewerRuntimeId}</span>
              <span className="text-muted-foreground">
                ({coverageReview.independence.replaceAll("_", " ")})
              </span>
              {coverageFindings !== undefined && (
                <span className="rounded-full border border-success/30 bg-background/60 px-2 py-0.5 text-[11px] font-medium text-foreground">
                  {coverageFindings} finding{coverageFindings === 1 ? "" : "s"}
                </span>
              )}
            </div>
          )}
        </div>

        <dl className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border bg-background/40 px-3.5 py-2.5">
            <dt className="text-xs text-muted-foreground">Tasks completed</dt>
            <dd className="mt-0.5 font-mono text-lg font-semibold tabular-nums">
              {summary.completedTaskCount}
              <span className="text-sm font-normal text-muted-foreground">
                /{summary.totalTaskCount}
              </span>
            </dd>
          </div>
          <div className="rounded-xl border bg-background/40 px-3.5 py-2.5">
            <dt className="text-xs text-muted-foreground">Requirements accepted</dt>
            <dd className="mt-0.5 font-mono text-lg font-semibold tabular-nums">
              {view.accepted.length}
              <span className="text-sm font-normal text-muted-foreground">
                /{view.applicable.length} applicable
              </span>
            </dd>
          </div>
          <div className="rounded-xl border bg-background/40 px-3.5 py-2.5">
            <dt className="text-xs text-muted-foreground">Phases verified</dt>
            <dd className="mt-0.5 font-mono text-lg font-semibold tabular-nums">
              {verifiedPhaseCount}
              <span className="text-sm font-normal text-muted-foreground">
                /{view.phaseRows.length}
              </span>
            </dd>
          </div>
        </dl>

        {view.answered && projection.requestAnswer && (
          <div className="rounded-xl border bg-background/40 p-4 space-y-1.5 text-sm">
            <p className="font-semibold">Recorded answer</p>
            <p className="whitespace-pre-wrap text-foreground/90">
              {projection.requestAnswer.answerText}
            </p>
          </div>
        )}
      </section>

      {/* Revision Diff Banner */}
      {hasRevisionDiff && (
        <section
          aria-labelledby="plan-diff-title"
          className="rounded-2xl border border-warning/50 bg-warning-soft p-4 space-y-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <GitCompareArrows className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <h3 id="plan-diff-title" className="font-semibold text-foreground">
              Mid-run plan revision
            </h3>
            {summary.previousRevisionId && summary.currentRevisionId && (
              <span className="rounded-md border border-warning/40 bg-background/70 px-2 py-0.5 font-mono text-xs text-foreground">
                {summary.previousRevisionId} → {summary.currentRevisionId}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
            {summary.addedTaskIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-muted-foreground">Added:</span>
                {summary.addedTaskIds.map((taskId) => (
                  <button
                    key={taskId}
                    type="button"
                    onClick={() => onSelectTask(taskId)}
                    className="rounded-md border border-primary/40 bg-primary/15 px-2 py-0.5 font-mono text-xs font-medium text-primary transition-colors hover:bg-primary/25"
                  >
                    {taskId}
                  </button>
                ))}
              </div>
            )}
            {summary.modifiedTaskIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-muted-foreground">Updated:</span>
                {summary.modifiedTaskIds.map((taskId) => (
                  <button
                    key={taskId}
                    type="button"
                    onClick={() => onSelectTask(taskId)}
                    className="rounded-md border border-warning/40 bg-background/70 px-2 py-0.5 font-mono text-xs font-medium text-warning transition-colors hover:bg-background"
                  >
                    {taskId}
                  </button>
                ))}
              </div>
            )}
            {summary.removedTaskIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-muted-foreground">Removed:</span>
                {summary.removedTaskIds.map((taskId) => (
                  <span
                    key={taskId}
                    className="rounded-md border border-destructive/35 bg-destructive/10 px-2 py-0.5 font-mono text-xs font-medium text-destructive"
                  >
                    {taskId}
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Phases & Tasks (open by default) */}
      {!view.answered && (
        <section aria-labelledby="plan-phases-title" className="space-y-3">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <h3 id="plan-phases-title" className="text-sm font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              Phases &amp; Tasks
            </h3>
          </div>

          {view.phaseRows.length === 0 && unassignedTasks.length === 0 ? (
            <div className="glass rounded-2xl border p-5 text-sm text-muted-foreground">
              No phases or tasks have been drafted for this plan yet.
            </div>
          ) : (
            <div className="space-y-4">
              {view.phaseRows.map(({ phase, verified, acceptance }) => {
                const phaseTasks = tasksByPhase.get(phase.id) ?? [];
                const phaseDone = phaseTasks.filter((task) => {
                  const status = projection.tasks[task.id]?.status;
                  return status === "done" || status === "accepted" || status === "integrated";
                }).length;
                return (
                  <article key={phase.id} className="glass rounded-2xl border p-5 space-y-3.5">
                    <header className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-md border border-border/70 bg-background/70 px-2 py-0.5 font-mono text-xs font-semibold text-foreground">
                            {phase.id}
                          </span>
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
                              verified
                                ? "border-success/35 bg-success/15 text-success"
                                : "border-border/60 bg-background/60 text-muted-foreground",
                            )}
                          >
                            {verified && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
                            {verified ? "Verified" : "Incomplete"}
                          </span>
                        </div>
                        {phaseTasks.length > 0 && (
                          <span className="font-mono text-xs text-muted-foreground tabular-nums">
                            {phaseDone}/{phaseTasks.length} tasks done
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium text-foreground">{phase.purpose}</p>
                      {phase.exitCriteria.length > 0 && (
                        <p className="text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/80">Exit criteria:</span>{" "}
                          {phase.exitCriteria.join(" · ")}
                        </p>
                      )}
                      {acceptance && (
                        <p className="font-mono text-[11px] text-success">
                          Accepted at {acceptance.acceptedAt} · integration{" "}
                          {acceptance.integrationRevision.slice(0, 12)}
                        </p>
                      )}
                    </header>

                    {phaseTasks.length > 0 ? (
                      <div className="space-y-2">
                        {phaseTasks.map((task) => (
                          <PlanTaskRow
                            key={task.id}
                            task={task}
                            liveStatus={projection.tasks[task.id]?.status}
                            requirementIds={taskContexts.get(task.id)?.requirementIds ?? []}
                            isNew={summary.isMidRunRevision && addedSet.has(task.id)}
                            isUpdated={summary.isMidRunRevision && modifiedSet.has(task.id)}
                            onSelectTask={onSelectTask}
                          />
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        No tasks assigned to this phase in the current revision.
                      </p>
                    )}
                  </article>
                );
              })}

              {unassignedTasks.length > 0 && (
                <article className="glass rounded-2xl border p-5 space-y-3">
                  <header className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold">Other / Unassigned tasks</h4>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {unassignedTasks.length} task{unassignedTasks.length === 1 ? "" : "s"}
                    </span>
                  </header>
                  <div className="space-y-2">
                    {unassignedTasks.map((task) => (
                      <PlanTaskRow
                        key={task.id}
                        task={task}
                        liveStatus={projection.tasks[task.id]?.status}
                        requirementIds={taskContexts.get(task.id)?.requirementIds ?? []}
                        isNew={summary.isMidRunRevision && addedSet.has(task.id)}
                        isUpdated={summary.isMidRunRevision && modifiedSet.has(task.id)}
                        onSelectTask={onSelectTask}
                      />
                    ))}
                  </div>
                </article>
              )}
            </div>
          )}
        </section>
      )}

      {/* Requirements */}
      {!view.answered && view.requirements.length > 0 && (
        <section aria-labelledby="plan-requirements-title" className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3
              id="plan-requirements-title"
              className="text-sm font-semibold uppercase tracking-[0.12em] text-muted-foreground"
            >
              Requirements
            </h3>
            <span className="text-xs text-muted-foreground">
              {view.accepted.length} accepted · {view.applicable.length} applicable ·{" "}
              {view.requirements.length} total
            </span>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {view.requirements.map((requirement) => {
              const isAccepted = acceptedReqIds.has(requirement.id);
              const isNotApplicable = requirement.applicability.status === "not_applicable";
              const isConditional = requirement.applicability.status === "conditional_pending";
              const statusBadge = isAccepted
                ? { label: "Accepted", className: "border-success/35 bg-success/15 text-success" }
                : isNotApplicable
                  ? { label: "Not applicable", className: "border-border/60 bg-muted/60 text-muted-foreground" }
                  : isConditional
                    ? { label: "Conditional", className: "border-warning/40 bg-warning-soft text-warning" }
                    : { label: "Applicable", className: "border-primary/35 bg-primary/10 text-primary" };

              return (
                <article key={requirement.id} className="glass rounded-2xl border p-4 space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground">
                      {requirement.id}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
                        statusBadge.className,
                      )}
                    >
                      {statusBadge.label}
                    </span>
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {requirement.accountablePhaseId}
                    </span>
                  </div>
                  <p className="text-sm font-medium leading-snug text-foreground">
                    {requirement.purpose}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {requirement.observableOutcome}
                  </p>
                  {requirement.contributingTaskIds.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {requirement.contributingTaskIds.map((taskId) => {
                        const visual = liveTaskVisual(projection.tasks[taskId]?.status);
                        return (
                          <button
                            key={taskId}
                            type="button"
                            onClick={() => onSelectTask(taskId)}
                            className="inline-flex items-center gap-1.5 rounded-full border bg-background/60 px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-accent"
                          >
                            <span
                              className={cn("h-1.5 w-1.5 rounded-full", visual.dot)}
                              aria-hidden="true"
                            />
                            {taskId}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Planning controls, schedule, source & export */}
      <details className="glass rounded-2xl border p-4">
        <summary className="cursor-pointer select-none text-sm font-semibold text-foreground">
          Planning controls, schedule, source &amp; export
        </summary>
        <div className="mt-4">
          <NativePlanningPanel
            projection={projection}
            usage={usage}
            connection={connection}
            onProjection={onProjection}
          />
        </div>
      </details>
    </div>
  );
}
