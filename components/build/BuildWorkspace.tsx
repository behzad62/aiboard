"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  FileCode2,
  LayoutDashboard,
  ListTodo,
  PanelRight,
  Settings2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { BuildTaskCriterionView, BuildTaskView } from "@/components/BuildTaskBoard";

export interface WorkspaceTaskReviewFinding {
  id: string;
  severity?: string;
  category?: string;
  claim?: string;
  location?: string;
}

export interface WorkspaceTaskReview {
  reviewId: string;
  stage?: string;
  satisfied?: boolean;
  summary?: string;
  reviewer?: string;
  findings: WorkspaceTaskReviewFinding[];
  historicalCount: number;
}

export interface WorkspaceCriterionEvidenceMeta {
  kind?: string;
  label?: string;
  command?: string;
  exitCode?: number | null;
  freshness?: string;
  summary?: string;
}

export interface WorkspaceTaskCriterion extends BuildTaskCriterionView {
  evidenceMeta?: WorkspaceCriterionEvidenceMeta;
}

export interface WorkspaceTask {
  id: string;
  title: string;
  status: BuildTaskView["status"];
  worker?: string;
  kind?: BuildTaskView["kind"];
  /** Retired by the runner without being done: shown as such and left out of the done count. */
  retired?: "cancelled" | "superseded";
  dependencies: string[];
  attempt?: number;
  failureReason?: string;
  conflictPaths?: string[];
  changeSetId?: string;
  integrationRevision?: string;
  criteria: WorkspaceTaskCriterion[];
  phaseId?: string;
  phasePurpose?: string;
  requirementIds?: string[];
  definitionOfDone?: string;
  writableSurfaces?: string[];
  forbiddenSurfaces?: string[];
  unblocks?: string[];
  revisionTag?: "added" | "modified";
  latestReview?: WorkspaceTaskReview;
}

export type BuildView =
  | { kind: "overview" }
  | { kind: "plan" }
  | { kind: "tasks" }
  | { kind: "task"; taskId: string }
  | { kind: "files" }
  | { kind: "transcript" }
  | { kind: "activity" }
  | { kind: "settings" };

export interface WorkspaceCrew {
  architect?: string;
  workers: string[];
  verifiers: string[];
}

export interface WorkspaceDecision {
  id: string;
  node: ReactNode;
}

const TASK_STATUS: Record<
  BuildTaskView["status"],
  { word: string; dot: string; tone: string }
> = {
  planned: {
    word: "Queued",
    dot: "border-2 border-muted-foreground/50",
    tone: "text-muted-foreground",
  },
  in_progress: {
    word: "Building",
    dot: "bg-primary motion-safe:animate-pulse",
    tone: "text-primary",
  },
  review: { word: "In review", dot: "bg-warning", tone: "text-warning" },
  fixing: { word: "Fixing", dot: "bg-warning", tone: "text-warning" },
  done: { word: "Done", dot: "bg-success", tone: "text-success" },
  failed: { word: "Failed", dot: "bg-destructive", tone: "text-destructive" },
};

const RETIRED_STATUS: Record<
  NonNullable<WorkspaceTask["retired"]>,
  { word: string; dot: string; tone: string }
> = {
  cancelled: { word: "Cancelled", dot: "border-2 border-muted-foreground/30", tone: "text-muted-foreground" },
  superseded: { word: "Superseded", dot: "border-2 border-muted-foreground/30", tone: "text-muted-foreground" },
};

const PAUSED_TASK_STATUS = {
  word: "Paused",
  dot: "bg-warning",
  tone: "text-warning",
};

function taskMeta(task: Pick<WorkspaceTask, "status" | "retired">, runPaused = false) {
  if (task.retired) return RETIRED_STATUS[task.retired];
  if (runPaused && task.status === "in_progress") return PAUSED_TASK_STATUS;
  return TASK_STATUS[task.status];
}

export function taskStatusWord(status: BuildTaskView["status"]): string {
  return TASK_STATUS[status].word;
}

function needsAttention(task: WorkspaceTask): boolean {
  return task.status === "failed" || task.status === "fixing" || task.status === "review";
}

/** Role glyphs shared with the home composer: ◆ architect, ● worker, ◯ verifier. */
export function RoleGlyph({ role }: { role: "architect" | "worker" | "verifier" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-2.5 w-2.5 shrink-0",
        role === "architect" && "rotate-45 rounded-[2px] bg-primary",
        role === "worker" && "rounded-full bg-foreground/70",
        role === "verifier" && "rounded-full border-2 border-success"
      )}
    />
  );
}

export function DecisionCard({
  title,
  tone = "warn",
  children,
  actions,
}: {
  title: string;
  tone?: "warn" | "danger" | "info" | "success";
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        "glass-strong rounded-2xl border p-4",
        tone === "warn" && "border-warning/50",
        tone === "danger" && "border-destructive/50",
        tone === "info" && "border-primary/40",
        tone === "success" && "border-success/50"
      )}
    >
      <h3 id={headingId} className="text-sm font-semibold">
        {title}
      </h3>
      {children && (
        <div className="mt-1 space-y-1 text-sm text-muted-foreground">{children}</div>
      )}
      {actions && <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
    </section>
  );
}

export function BuildWorkspace({
  topic,
  statusPill,
  crew,
  runnerChip,
  actions,
  notifications,
  live,
  banner,
  tasks,
  view,
  onViewChange,
  overview,
  plan,
  planBadge,
  files,
  transcript,
  activity,
  settings,
  fileCount,
  decisions,
  composer,
  details,
  runPaused = false,
}: {
  topic: string;
  statusPill: ReactNode;
  crew: WorkspaceCrew;
  runnerChip: ReactNode;
  actions: ReactNode;
  notifications?: ReactNode;
  live?: string | null;
  banner?: ReactNode;
  tasks: WorkspaceTask[];
  view: BuildView;
  onViewChange: (view: BuildView) => void;
  overview: ReactNode;
  plan?: ReactNode;
  planBadge?: string;
  files: ReactNode;
  transcript: ReactNode;
  activity: ReactNode;
  settings: ReactNode;
  fileCount?: number;
  decisions: WorkspaceDecision[];
  composer: ReactNode;
  details: ReactNode;
  runPaused?: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [decisionsExpanded, setDecisionsExpanded] = useState(view.kind === "overview");
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const decisionsKey = decisions.map((decision) => decision.id).join("|");
  const prevViewKindRef = useRef<BuildView["kind"]>(view.kind);
  const prevDecisionsKeyRef = useRef<string>(decisionsKey);
  const wide = useMediaQuery("(min-width: 1280px)");

  useEffect(() => {
    const prevViewKind = prevViewKindRef.current;
    const prevDecisionsKey = prevDecisionsKeyRef.current;
    prevViewKindRef.current = view.kind;
    prevDecisionsKeyRef.current = decisionsKey;

    if (view.kind !== prevViewKind) {
      setDecisionsExpanded(view.kind === "overview");
      return;
    }
    if (view.kind === "overview" && decisionsKey && decisionsKey !== prevDecisionsKey) {
      const prevIds = new Set(prevDecisionsKey ? prevDecisionsKey.split("|") : []);
      const hasNewDecision = decisionsKey.split("|").some((id) => !prevIds.has(id));
      if (hasNewDecision) {
        setDecisionsExpanded(true);
      }
    }
  }, [view.kind, decisionsKey]);

  const activeTaskId = view.kind === "task" ? view.taskId : "";
  useEffect(() => {
    if (view.kind !== "overview") {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }, [view.kind, activeTaskId]);

  const implementation = tasks.filter((task) => task.kind !== "final_verification" && !task.retired);
  const doneCount = implementation.filter((task) => task.status === "done").length;
  const attentionCount = tasks.filter(needsAttention).length;
  const visibleTasks = attentionOnly ? tasks.filter(needsAttention) : tasks;
  const selectedTask =
    view.kind === "task" ? tasks.find((task) => task.id === view.taskId) : undefined;

  const closeDetails = () => {
    setDetailsOpen(false);
    detailsButtonRef.current?.focus();
  };

  const navItems: Array<{
    view: BuildView;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
    badge?: string;
    mobileOnly?: boolean;
  }> = [
    { view: { kind: "overview" }, label: "Overview", icon: LayoutDashboard },
    { view: { kind: "plan" }, label: "Plan", icon: ClipboardList, badge: planBadge },
    {
      view: { kind: "tasks" },
      label: "Tasks",
      icon: ListTodo,
      count: implementation.length,
      mobileOnly: true,
    },
    { view: { kind: "files" }, label: "Files", icon: FileCode2, count: fileCount },
    { view: { kind: "activity" }, label: "Activity", icon: Activity },
    { view: { kind: "settings" }, label: "Session settings", icon: Settings2 },
  ];

  const taskList = (
    <TaskList
      tasks={visibleTasks}
      selectedId={selectedTask?.id}
      onSelect={(taskId) => onViewChange({ kind: "task", taskId })}
      runPaused={runPaused}
      empty={
        attentionOnly
          ? "Nothing needs attention."
          : "No tasks yet. The architect plans them first."
      }
    />
  );

  const main = (() => {
    switch (view.kind) {
      case "plan":
        return plan ?? <p className="text-sm text-muted-foreground">No plan recorded yet.</p>;
      case "task":
        return selectedTask ? (
          <TaskDetail
            task={selectedTask}
            tasks={tasks}
            onSelect={(taskId) => onViewChange({ kind: "task", taskId })}
            onOpenPlan={() => onViewChange({ kind: "plan" })}
            runPaused={runPaused}
          />
        ) : (
          <p className="text-sm text-muted-foreground">That task is no longer in the plan.</p>
        );
      case "tasks":
        return (
          <section aria-labelledby="tasks-view-title" className="space-y-3">
            <TaskListHeading
              id="tasks-view-title"
              doneCount={doneCount}
              total={implementation.length}
              attentionCount={attentionCount}
              attentionOnly={attentionOnly}
              onToggle={() => setAttentionOnly((current) => !current)}
            />
            {taskList}
          </section>
        );
      case "files":
        return files;
      case "transcript":
        return transcript;
      case "activity":
        return activity;
      case "settings":
        return settings;
      default:
        return overview;
    }
  })();

  return (
    <div className="-mx-4 -my-8 sm:-mx-6">
      <div
        className={cn(
          "grid min-h-[calc(100dvh-3.5rem)] lg:grid-cols-[272px_minmax(0,1fr)]",
          detailsOpen && wide && "xl:grid-cols-[272px_minmax(0,1fr)_400px] 2xl:grid-cols-[272px_minmax(0,1fr)_420px]"
        )}
      >
        <aside
          aria-label="Build navigation"
          className="glass-bar sticky top-14 hidden h-[calc(100dvh-3.5rem)] overflow-y-auto border-r px-3 py-5 lg:block"
        >
          <Link
            href="/"
            className="mb-4 inline-flex items-center gap-1.5 px-2 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Workspace
          </Link>
          <NavList
            items={navItems.filter((item) => !item.mobileOnly)}
            view={view}
            onViewChange={onViewChange}
          />
          <div className="mt-6 space-y-2">
            <TaskListHeading
              id="sidebar-tasks-title"
              doneCount={doneCount}
              total={implementation.length}
              attentionCount={attentionCount}
              attentionOnly={attentionOnly}
              onToggle={() => setAttentionOnly((current) => !current)}
            />
            {taskList}
          </div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <div className="flex-1 space-y-5 px-4 pb-6 pt-6 sm:px-8">
            <div className="glass-bar sticky top-14 z-30 -mx-4 -mt-6 border-b px-4 pb-3 pt-4 shadow-[0_12px_28px_-16px_rgba(0,0,0,0.55)] sm:-mx-8 sm:px-8">
              <header className="space-y-2.5">
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground lg:hidden"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                Workspace
              </Link>
              <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">
                <h1
                  className="line-clamp-2 min-w-0 max-w-4xl font-sans text-base font-semibold leading-snug tracking-tight sm:text-lg"
                  title={topic}
                >
                  {topic}
                </h1>
                <div className="flex shrink-0 flex-wrap items-center gap-2 md:justify-end">
                  {notifications}
                  {actions}
                  <button
                    ref={detailsButtonRef}
                    type="button"
                    aria-expanded={detailsOpen}
                    aria-controls="run-details"
                    onClick={() => (detailsOpen ? closeDetails() : setDetailsOpen(true))}
                    className={cn(
                      "inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition-colors hover:bg-accent",
                      detailsOpen && "bg-accent text-accent-foreground"
                    )}
                  >
                    <PanelRight className="h-4 w-4" aria-hidden="true" />
                    <span className="sr-only sm:not-sr-only">Run details</span>
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                {statusPill}
                <CrewLine crew={crew} />
                {runnerChip}
              </div>
              {implementation.length > 0 && (
                <div className="flex max-w-xl items-center gap-3">
                  <div
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/10"
                    role="progressbar"
                    aria-label="Tasks done"
                    aria-valuemin={0}
                    aria-valuemax={implementation.length}
                    aria-valuenow={doneCount}
                  >
                    <div
                      className="h-full rounded-full bg-success transition-[width] duration-500"
                      style={{ width: `${(doneCount / implementation.length) * 100}%` }}
                    />
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {doneCount} of {implementation.length} tasks done
                  </span>
                </div>
              )}
              {live && (
                <p className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
                  <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
                    <span className="absolute inline-flex h-full w-full rounded-full bg-primary/60 motion-safe:animate-ping" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
                  </span>
                  <span className="truncate">{live}</span>
                </p>
              )}
            </header>

            <nav
              aria-label="Build views"
              className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:hidden"
            >
              {navItems.map((item) => (
                <NavButton key={item.label} item={item} view={view} onViewChange={onViewChange} compact />
              ))}
            </nav>
            </div>

            {banner}
            <div className="min-w-0">{main}</div>
          </div>

          <div className="sticky bottom-0 z-20 px-4 pb-4 sm:px-8">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 -top-10 bottom-0 bg-gradient-to-b from-transparent via-background/85 to-background backdrop-blur-md [mask-image:linear-gradient(to_bottom,transparent,#000_40px)]"
            />
            <div className="relative space-y-3">
              {decisions.length > 0 && (
                <section aria-labelledby="needs-you-title" aria-live="polite" className="space-y-2">
                  {decisionsExpanded ? (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <h2
                          id="needs-you-title"
                          className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-warning"
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />
                          Needs you · {decisions.length}
                        </h2>
                        <button
                          type="button"
                          aria-expanded="true"
                          onClick={() => setDecisionsExpanded(false)}
                          className="inline-flex items-center gap-1 rounded-md border border-warning/30 bg-background/80 px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <span>Hide</span>
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      <div className="max-h-[38vh] space-y-2 overflow-y-auto">
                        {decisions.map((decision) => (
                          <div key={decision.id}>{decision.node}</div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-warning/45 bg-warning-soft/90 px-3 py-2 shadow-sm">
                      <h2
                        id="needs-you-title"
                        className="flex min-w-0 items-center gap-2 text-xs font-semibold text-warning"
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                        <span className="truncate">
                          Needs you · {decisions.length} — Action required
                        </span>
                      </h2>
                      <button
                        type="button"
                        aria-expanded="false"
                        onClick={() => setDecisionsExpanded(true)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warning/40 bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                      >
                        <span>Show</span>
                        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </section>
              )}
              {composer}
            </div>
          </div>
        </div>

        {detailsOpen && wide && (
          <aside
            id="run-details"
            aria-labelledby="run-details-title"
            className="glass-bar sticky top-14 h-[calc(100dvh-3.5rem)] overflow-y-auto border-l px-5 pb-5 pt-0"
            onKeyDown={(event) => {
              if (event.key === "Escape") closeDetails();
            }}
          >
            <DetailsHeader onClose={closeDetails} />
            <div className="mt-4 space-y-5">{details}</div>
          </aside>
        )}
      </div>

      {detailsOpen && !wide && (
        <DetailsSheet onClose={closeDetails}>{details}</DetailsSheet>
      )}
    </div>
  );
}

function DetailsHeader({ onClose, autoFocus = true }: { onClose: () => void; autoFocus?: boolean }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (autoFocus) headingRef.current?.focus();
  }, [autoFocus]);
  return (
    <div className="sticky top-0 z-10 -mx-5 flex items-center justify-between gap-3 border-b bg-background/95 px-5 py-3.5 backdrop-blur-md">
      <h2
        id="run-details-title"
        ref={headingRef}
        tabIndex={-1}
        className="text-base font-semibold outline-none"
      >
        Run details
      </h2>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close run details"
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

function DetailsSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !panelRef.current) return;
    const focusable = Array.from(
      panelRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
      )
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  return (
    <div className="fixed inset-0 z-50">
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-[#0613296b] backdrop-blur-[3px]"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        id="run-details"
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-details-title"
        onKeyDown={onKeyDown}
        className="glass-strong absolute inset-y-0 right-0 w-full max-w-md overflow-y-auto border-l px-5 pb-5 pt-0"
      >
        <DetailsHeader onClose={onClose} />
        <div className="mt-4 space-y-5">{children}</div>
      </div>
    </div>
  );
}

function CrewLine({ crew }: { crew: WorkspaceCrew }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
      {crew.architect && (
        <span className="inline-flex items-center gap-1.5">
          <RoleGlyph role="architect" />
          <span className="sr-only">Architect:</span>
          <span className="text-foreground">{crew.architect}</span>
        </span>
      )}
      {crew.workers.length > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <RoleGlyph role="worker" />
          <span className="sr-only">Workers:</span>
          <span className="text-foreground">{crew.workers.join(", ")}</span>
        </span>
      )}
      {crew.verifiers.length > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <RoleGlyph role="verifier" />
          <span className="sr-only">Verifier:</span>
          <span className="text-foreground">{crew.verifiers.join(", ")}</span>
        </span>
      )}
    </span>
  );
}

function NavList({
  items,
  view,
  onViewChange,
}: {
  items: Array<{
    view: BuildView;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
    badge?: string;
  }>;
  view: BuildView;
  onViewChange: (view: BuildView) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((item) => (
        <li key={item.label}>
          <NavButton item={item} view={view} onViewChange={onViewChange} />
        </li>
      ))}
    </ul>
  );
}

function NavButton({
  item,
  view,
  onViewChange,
  compact = false,
}: {
  item: {
    view: BuildView;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
    badge?: string;
  };
  view: BuildView;
  onViewChange: (view: BuildView) => void;
  compact?: boolean;
}) {
  const active = item.view.kind === view.kind;
  const Icon = item.icon;
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={() => onViewChange(item.view)}
      className={cn(
        "flex items-center gap-2 rounded-lg text-sm transition-colors hover:bg-accent hover:text-accent-foreground",
        compact ? "shrink-0 px-3 py-1.5" : "w-full px-2 py-1.5",
        active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"
      )}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{item.label}</span>
      {(item.badge || (item.count !== undefined && item.count > 0)) && (
        <span className={cn("inline-flex shrink-0 items-center gap-1.5", !compact && "ml-auto")}>
          {item.badge && (
            <span className="rounded bg-foreground/10 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {item.badge}
            </span>
          )}
          {item.count !== undefined && item.count > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span>
          )}
        </span>
      )}
    </button>
  );
}

function TaskListHeading({
  id,
  doneCount,
  total,
  attentionCount,
  attentionOnly,
  onToggle,
}: {
  id: string;
  doneCount: number;
  total: number;
  attentionCount: number;
  attentionOnly: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-2">
      <h2 id={id} className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
        Tasks {total > 0 && <span className="normal-case tracking-normal">· {doneCount}/{total}</span>}
      </h2>
      {attentionCount > 0 && (
        <button
          type="button"
          aria-pressed={attentionOnly}
          onClick={onToggle}
          className={cn(
            "rounded-full border px-2 py-0.5 text-xs transition-colors",
            attentionOnly
              ? "border-warning/60 bg-warning-soft text-warning"
              : "text-muted-foreground hover:bg-accent"
          )}
        >
          {attentionCount} need attention
        </button>
      )}
    </div>
  );
}

function TaskList({
  tasks,
  selectedId,
  onSelect,
  empty,
  runPaused = false,
}: {
  tasks: WorkspaceTask[];
  selectedId?: string;
  onSelect: (taskId: string) => void;
  empty: string;
  runPaused?: boolean;
}) {
  if (tasks.length === 0) {
    return <p className="px-2 text-sm text-muted-foreground">{empty}</p>;
  }
  return (
    <ul className="space-y-0.5">
      {tasks.map((task) => {
        const meta = taskMeta(task, runPaused);
        const selected = task.id === selectedId;
        return (
          <li key={task.id}>
            <button
              type="button"
              aria-current={selected ? "true" : undefined}
              onClick={() => onSelect(task.id)}
              className={cn(
                "flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent",
                selected && "bg-accent"
              )}
            >
              <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", meta.dot)} aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-mono text-[11px] font-medium text-muted-foreground">
                    {task.id}
                  </span>
                  {task.revisionTag && (
                    <span
                      className={cn(
                        "shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none",
                        task.revisionTag === "added"
                          ? "bg-primary/15 text-primary"
                          : "bg-warning/15 text-warning"
                      )}
                    >
                      {task.revisionTag === "added" ? "New" : "Updated"}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 line-clamp-2 text-sm leading-snug text-foreground">{task.title}</span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  <span className={meta.tone}>{meta.word}</span>
                  {task.kind === "final_verification" && " · Final verification"}
                  {task.kind === "verification_repair" && " · Repair"}
                  {task.worker && ` · ${task.worker}`}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function TaskDetail({
  task,
  tasks,
  onSelect,
  onOpenPlan,
  runPaused = false,
}: {
  task: WorkspaceTask;
  tasks: WorkspaceTask[];
  onSelect: (taskId: string) => void;
  onOpenPlan?: () => void;
  runPaused?: boolean;
}) {
  const meta = taskMeta(task, runPaused);
  const satisfied = task.criteria.filter((criterion) => criterion.verdict?.verdict === "satisfied").length;
  const hasScope =
    Boolean(task.definitionOfDone) ||
    Boolean(task.writableSurfaces && task.writableSurfaces.length > 0) ||
    Boolean(task.forbiddenSurfaces && task.forbiddenSurfaces.length > 0);
  const latestReview = task.latestReview;

  return (
    <article aria-labelledby="task-detail-title" className="space-y-5">
      <header className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-medium text-muted-foreground">
              {task.id}
              {task.kind === "final_verification" && " · final verification"}
              {task.kind === "verification_repair" && " · verification repair"}
            </span>
            {task.phaseId && (
              <span
                title={task.phasePurpose}
                className="rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] text-foreground"
              >
                {task.phaseId}
              </span>
            )}
            {task.revisionTag && (
              <span
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                  task.revisionTag === "added"
                    ? "border-primary/30 bg-primary/10 text-primary"
                    : "border-warning/40 bg-warning-soft text-warning"
                )}
              >
                {task.revisionTag === "added" ? "New in plan" : "Updated in plan"}
              </span>
            )}
          </div>
          {onOpenPlan && (
            <button
              type="button"
              onClick={onOpenPlan}
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <span>View in Plan</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <h2 id="task-detail-title" className="font-display text-2xl font-semibold tracking-tight">
          {task.title}
        </h2>
        <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1.5 text-sm">
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Status</dt>
            <dd className={cn("font-medium", meta.tone)}>{meta.word}</dd>
          </div>
          {task.worker && (
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Worker</dt>
              <dd>{task.worker}</dd>
            </div>
          )}
          {task.attempt !== undefined && task.attempt >= 1 && (
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Attempt</dt>
              <dd className="tabular-nums">{task.attempt}</dd>
            </div>
          )}
          {task.phaseId && (
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">Phase</dt>
              <dd className="flex flex-wrap items-baseline gap-1.5">
                <span className="font-mono text-xs">{task.phaseId}</span>
                {task.phasePurpose && (
                  <span className="text-xs text-muted-foreground">{task.phasePurpose}</span>
                )}
              </dd>
            </div>
          )}
          {task.requirementIds && task.requirementIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <dt className="text-muted-foreground">Requirements</dt>
              <dd className="flex flex-wrap gap-1">
                {task.requirementIds.map((reqId) => (
                  <span
                    key={reqId}
                    className="rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {reqId}
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>
      </header>

      {task.failureReason && (
        <p role="status" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          {task.failureReason}
        </p>
      )}
      {task.conflictPaths && task.conflictPaths.length > 0 && (
        <div className="rounded-xl border border-warning/40 bg-warning-soft px-4 py-3 text-sm">
          <p className="font-medium text-warning">Integration conflict</p>
          <ul className="mt-1 list-disc pl-5 font-mono text-xs">
            {task.conflictPaths.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </div>
      )}

      {hasScope && (
        <section aria-labelledby="task-scope-title" className="glass space-y-3 rounded-2xl border p-5">
          <h3 id="task-scope-title" className="text-sm font-semibold">
            Definition of done &amp; scope
          </h3>
          {task.definitionOfDone && (
            <p className="text-sm leading-relaxed text-foreground/90">{task.definitionOfDone}</p>
          )}
          {task.writableSurfaces && task.writableSurfaces.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">Owned surfaces</p>
              <ul className="flex flex-wrap gap-1.5">
                {task.writableSurfaces.map((surface) => (
                  <li
                    key={surface}
                    className="rounded-md border border-border bg-background/60 px-2 py-0.5 font-mono text-xs text-foreground"
                  >
                    {surface}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {task.forbiddenSurfaces && task.forbiddenSurfaces.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">Excluded surfaces</p>
              <ul className="flex flex-wrap gap-1.5">
                {task.forbiddenSurfaces.map((surface) => (
                  <li
                    key={surface}
                    className="rounded-md border border-destructive/25 bg-destructive/5 px-2 py-0.5 font-mono text-xs text-muted-foreground"
                  >
                    {surface}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {latestReview && (
        <section
          aria-labelledby="task-review-title"
          className={cn(
            "glass space-y-3 rounded-2xl border p-5",
            latestReview.satisfied === false && "border-destructive/40",
            latestReview.satisfied === true && "border-success/35"
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="task-review-title" className="text-sm font-semibold">
                Latest verifier review
              </h3>
              <span className="font-mono text-xs text-muted-foreground">
                {latestReview.reviewId}
              </span>
              {latestReview.stage && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {latestReview.stage.replaceAll("_", " ")}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {latestReview.reviewer && (
                <span className="text-muted-foreground">{latestReview.reviewer}</span>
              )}
              <span
                className={cn(
                  "rounded-full border px-2 py-0.5 font-medium",
                  latestReview.satisfied === true
                    ? "border-success/40 bg-success/10 text-success"
                    : latestReview.satisfied === false
                      ? "border-destructive/40 bg-destructive/10 text-destructive"
                      : "border-warning/40 bg-warning-soft text-warning"
                )}
              >
                {latestReview.satisfied === true
                  ? "Satisfied"
                  : latestReview.satisfied === false
                    ? "Unsatisfied"
                    : "In progress"}
              </span>
              {latestReview.historicalCount > 0 && (
                <span className="text-muted-foreground">
                  ({latestReview.historicalCount} prior{" "}
                  {latestReview.historicalCount === 1 ? "review" : "reviews"})
                </span>
              )}
            </div>
          </div>

          {latestReview.summary && (
            <p className="text-sm leading-relaxed text-foreground/90">{latestReview.summary}</p>
          )}

          {latestReview.findings.length > 0 && (
            <ul className="space-y-2">
              {latestReview.findings.map((finding) => {
                const isBlocking = finding.severity?.toLowerCase() === "blocking";
                return (
                  <li
                    key={finding.id}
                    className={cn(
                      "rounded-xl border px-3.5 py-2.5 text-xs",
                      isBlocking
                        ? "border-destructive/35 bg-destructive/5"
                        : "border-border bg-background/40"
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {finding.severity && (
                        <span
                          className={cn(
                            "rounded border px-1.5 py-0.5 text-[11px] font-medium",
                            isBlocking
                              ? "border-destructive/40 bg-destructive/15 text-destructive"
                              : "border-border bg-muted text-muted-foreground"
                          )}
                        >
                          {finding.severity}
                        </span>
                      )}
                      {finding.category && (
                        <span className="rounded bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {finding.category}
                        </span>
                      )}
                      {finding.location && (
                        <span className="break-all font-mono text-[11px] text-muted-foreground">
                          {finding.location}
                        </span>
                      )}
                    </div>
                    {finding.claim && (
                      <p className="mt-1.5 text-sm leading-snug text-foreground">{finding.claim}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <section aria-labelledby="task-criteria-title" className="glass rounded-2xl border p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="task-criteria-title" className="text-sm font-semibold">
            Acceptance criteria
          </h3>
          {task.criteria.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {satisfied} of {task.criteria.length} accepted by the verifier
            </span>
          )}
        </div>
        {task.criteria.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No acceptance criteria were recorded for this task.</p>
        ) : (
          <ol className="mt-3 space-y-3">
            {task.criteria.map((criterion) => {
              const evMeta = criterion.evidenceMeta;
              const commandFailed =
                evMeta?.exitCode !== undefined && evMeta.exitCode !== null && evMeta.exitCode !== 0;
              return (
                <li key={criterion.id} className="rounded-xl border bg-background/40 px-4 py-3">
                  <p className="text-sm">
                    <span className="mr-2 font-mono text-xs text-muted-foreground">{criterion.id}</span>
                    {criterion.text}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 font-medium",
                        criterion.verdict?.verdict === "satisfied"
                          ? "border-success/40 bg-success/10 text-success"
                          : criterion.verdict?.verdict === "unsatisfied"
                            ? "border-destructive/40 bg-destructive/10 text-destructive"
                            : "border-border bg-muted/40 text-muted-foreground"
                      )}
                    >
                      {criterion.verdict?.verdict === "satisfied"
                        ? "Accepted"
                        : criterion.verdict?.verdict === "unsatisfied"
                          ? "Rejected"
                          : "Not reviewed"}
                    </span>
                    {criterion.evidence ? (
                      <span className="flex flex-wrap items-center gap-1.5 text-foreground">
                        {evMeta?.command ? (
                          <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                            {evMeta.command}
                          </code>
                        ) : evMeta?.label ? (
                          <span>{evMeta.label}</span>
                        ) : null}
                        {evMeta?.summary && (
                          <span
                            className={cn(
                              "font-medium",
                              commandFailed
                                ? "text-destructive"
                                : evMeta.exitCode === 0
                                  ? "text-success"
                                  : "text-muted-foreground"
                            )}
                          >
                            {evMeta.summary}
                          </span>
                        )}
                        {evMeta?.freshness && (
                          <span className="text-muted-foreground">({evMeta.freshness})</span>
                        )}
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {evMeta ? `· ${criterion.evidence.evidenceId.slice(0, 12)}` : `Evidence ${criterion.evidence.evidenceId.slice(0, 12)}`}
                        </span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground">No evidence yet</span>
                    )}
                  </div>
                  {criterion.verdict?.rationale && (
                    <p className="mt-2 border-l-2 pl-3 text-xs text-muted-foreground">
                      {criterion.verdict.rationale}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {task.dependencies.length > 0 && (
        <section aria-labelledby="task-deps-title" className="space-y-2">
          <h3 id="task-deps-title" className="text-sm font-semibold">
            Depends on
          </h3>
          <ul className="flex flex-wrap gap-2">
            {task.dependencies.map((dependencyId) => {
              const dependency = tasks.find((candidate) => candidate.id === dependencyId);
              return (
                <li key={dependencyId}>
                  <button
                    type="button"
                    onClick={() => onSelect(dependencyId)}
                    className="inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-left text-xs transition-colors hover:bg-accent"
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        dependency ? taskMeta(dependency, runPaused).dot : "bg-muted-foreground"
                      )}
                      aria-hidden="true"
                    />
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {dependencyId}
                    </span>
                    {dependency?.title && (
                      <span className="truncate text-foreground">{dependency.title}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {task.unblocks && task.unblocks.length > 0 && (
        <section aria-labelledby="task-unblocks-title" className="space-y-2">
          <h3 id="task-unblocks-title" className="text-sm font-semibold">
            Unblocks
          </h3>
          <ul className="flex flex-wrap gap-2">
            {task.unblocks.map((childId) => {
              const child = tasks.find((candidate) => candidate.id === childId);
              return (
                <li key={childId}>
                  <button
                    type="button"
                    onClick={() => onSelect(childId)}
                    className="inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-left text-xs transition-colors hover:bg-accent"
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        child ? taskMeta(child, runPaused).dot : "bg-muted-foreground"
                      )}
                      aria-hidden="true"
                    />
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {childId}
                    </span>
                    {child?.title && (
                      <span className="truncate text-foreground">{child.title}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {(task.changeSetId || task.integrationRevision) && (
        <dl className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-4">
          {task.changeSetId && (
            <>
              <dt>Change set</dt>
              <dd className="font-mono">{task.changeSetId}</dd>
            </>
          )}
          {task.integrationRevision && (
            <>
              <dt>Integrated at</dt>
              <dd className="font-mono">{task.integrationRevision.slice(0, 12)}</dd>
            </>
          )}
        </dl>
      )}
    </article>
  );
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}
