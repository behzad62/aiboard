"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Download, FolderClosed, Network, ScrollText, Sparkles } from "lucide-react";
import { Markdown } from "@/components/Markdown";
import { cn } from "@/lib/utils";

export interface BuildFeedMessage {
  id: string;
  round: number;
  ordinal?: number;
  modelId: string;
  modelName: string;
  taskId?: string;
  taskTitle?: string;
  content: string;
  /** Live turns only: streamed reasoning / answer text / tool-call starts, in order. */
  segments?: Array<{ channel: "text" | "reasoning" | "tool"; text: string }>;
  streaming?: boolean;
  /** Live turns only: stays true while this session runs tools between model turns. */
  liveActive?: boolean;
  /** Live turns only: native agent session id for stable card identity across turns. */
  sessionId?: string;
}

export type BuildActorRole = "architect" | "worker" | "subagent" | "verifier" | "model";

const roleFilters = [
  { id: "all", label: "All" },
  { id: "architect", label: "Architect" },
  { id: "worker", label: "Workers" },
  { id: "verifier", label: "Verifier" },
] as const;

type RoleFilter = (typeof roleFilters)[number]["id"];

function matchesRole(role: BuildActorRole, filter: RoleFilter): boolean {
  return filter === "all" || role === filter || (filter === "worker" && role === "subagent");
}

/** A runner step in progress outside model turns: a verification checkout, an install, a check. */
export interface RunnerActivityRow {
  id: number;
  label: string;
  startedAt: string;
  taskId?: string;
  taskTitle?: string;
}

/** "45s", "3m 12s": how long a runner step has been going. */
export function runnerActivityElapsed(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export interface ActiveBuildActor {
  id: string;
  role: BuildActorRole;
  name: string;
  /** Runtime identity selects the per-role effort even for identical model names. */
  modelId?: string;
  taskId?: string;
  taskTitle?: string;
}

export function buildActorRole(message: Pick<BuildFeedMessage, "modelName" | "modelId">): BuildActorRole {
  const name = message.modelName.toLowerCase();
  const id = message.modelId.toLowerCase();
  if (name.startsWith("architect") || id.includes(":architect:")) return "architect";
  if (name.startsWith("verifier") || id.includes(":verifier:")) return "verifier";
  if (name.startsWith("subagent") || id.includes(":subagent:")) return "subagent";
  if (name.startsWith("worker") || id.includes(":worker:")) return "worker";
  return "model";
}

export function sortedBuildFeed(messages: readonly BuildFeedMessage[]): BuildFeedMessage[] {
  return [...messages].sort((a, b) =>
    a.round - b.round || (a.ordinal ?? 0) - (b.ordinal ?? 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function filterBuildFeed(messages: readonly BuildFeedMessage[], filter: RoleFilter): readonly BuildFeedMessage[] {
  return filter === "all" ? messages : messages.filter((message) => matchesRole(buildActorRole(message), filter));
}

const roleTone: Record<BuildActorRole, string> = {
  architect: "border-primary/30 bg-primary/10 text-primary",
  worker: "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-300",
  subagent: "border-indigo-500/30 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300",
  verifier: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  model: "border-border bg-muted text-muted-foreground",
};

/**
 * Role identity belongs to the timeline marker. The card heading is reserved
 * for the actual model/runtime name, not another copy of "Architect/Worker".
 */
export function buildModelDisplayName(
  message: Pick<BuildFeedMessage, "modelName" | "modelId">
): string {
  const role = buildActorRole(message);
  const name = message.modelName.trim();
  const separator = name.indexOf(" · ");
  if (separator >= 0) {
    const model = name.slice(separator + 3).trim();
    if (model) return model;
  }
  if (role !== "model") {
    const rolePrefix = new RegExp(`^${role}(?:\\s+|$)`, "i");
    const identifier = name.replace(rolePrefix, "").trim();
    return identifier || "Model output";
  }
  return name || "Model output";
}

/** Presentation only: retain verbatim text in the underlying transcript/export. */
export function buildDisplayText(content: string, role: BuildActorRole): string {
  if (role === "model") return content;
  // Only an explicit leading speaker label is redundant. Do not delete prose
  // that naturally begins with the word "architect", "worker", etc.
  const prefix = new RegExp(
    `^(\\s*)(?:\\*\\*)?${role}(?:\\s+\\d+)?(?:\\*\\*)?\\s*(?::|[—–])(?:\\*\\*)?\\s*`,
    "i"
  );
  const withoutLabel = content.replace(prefix, "$1");
  if (withoutLabel !== content) return withoutLabel;
  // Some models emit their role as a standalone Markdown heading.
  const standalone = new RegExp(
    `^(\\s*)(?:#{1,3}\\s+)?(?:\\*\\*)?${role}(?:\\*\\*)?\\s*\\r?\\n(?:\\r?\\n)?`,
    "i"
  );
  return content.replace(standalone, "$1");
}

/**
 * Provider-qualified Runner names have the shape "provider / modelId" or raw runtime ids
 * "provider:modelId" (optionally suffixed with "#effort").
 * Keep internal model slashes intact (e.g. deepseek/deepseek-chat).
 */
export function buildModelIdentityParts(value: string): { provider: string | null; model: string } {
  const canonicalNames: Record<string, string> = {
    openrouter: "OpenRouter",
    openai: "OpenAI",
    chatgpt: "ChatGPT",
    "github-copilot": "GitHub Copilot",
    anthropic: "Anthropic",
    deepseek: "DeepSeek",
    google: "Google",
    gemini: "Google",
    azure: "Azure",
    xai: "xAI",
    mistral: "Mistral",
    groq: "Groq",
    together: "Together AI",
    fireworks: "Fireworks",
    "codex-cli": "Codex CLI",
    "claude-code": "Claude Code",
    agy: "Antigravity",
  };
  const stripped = value.trim().replace(/#(none|default|low|medium|high|xhigh|max)$/, "");
  const separator = stripped.indexOf(" / ");
  if (separator > 0 && separator + 3 < stripped.length) {
    const rawProvider = stripped.slice(0, separator).trim();
    const model = stripped.slice(separator + 3).trim();
    if (rawProvider && model) {
      return { provider: canonicalNames[rawProvider.toLowerCase()] ?? rawProvider, model };
    }
  }
  const colon = stripped.indexOf(":");
  if (colon > 0 && colon + 1 < stripped.length) {
    const rawProvider = stripped.slice(0, colon).trim();
    const model = stripped.slice(colon + 1).trim();
    const canonical = canonicalNames[rawProvider.toLowerCase()];
    if (canonical && model) {
      return { provider: canonical, model };
    }
  }
  return { provider: null, model: stripped || "Model unavailable" };
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  default: "Default",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** Read the configured effort by runtime identity; never infer it from a model alias. */
export function buildRuntimeEffortLabel(
  runtimeId: string | undefined,
  efforts: Readonly<Record<string, string>>
): string | null {
  if (!runtimeId) return null;
  const configured = efforts[runtimeId];
  // The suffix is used when the same model has multiple effort-specific runtimes.
  const fallback = /#(none|default|low|medium|high|xhigh|max)$/.exec(runtimeId)?.[1];
  return EFFORT_LABELS[configured ?? fallback ?? ""] ?? null;
}

function ModelIdentityChip({ name, effort }: { name: string; effort?: string | null }) {
  const { provider, model } = buildModelIdentityParts(name);
  return (
    <span
      className="inline-flex min-w-0 max-w-full shrink items-center gap-1.5 rounded-lg border border-sky-400/25 bg-sky-500/10 px-2.5 py-1 text-xs text-foreground shadow-[inset_0_1px_0_rgb(255_255_255_/_0.05)] dark:bg-sky-400/10"
      title={effort ? `${name} (effort: ${effort})` : name}
    >
      <Network className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-300" aria-hidden="true" />
      {provider && (
        <>
          <span className="shrink-0 font-semibold text-foreground/90">{provider}</span>
          <span className="shrink-0 px-0.5 text-sky-500/80" aria-hidden="true">|</span>
        </>
      )}
      <span className="min-w-0 truncate font-medium">{model}</span>
      {effort && <span className="shrink-0 text-foreground/70" aria-label={`Reasoning effort: ${effort}`}>({effort})</span>}
    </span>
  );
}

function TaskContextChip({ taskId, taskTitle }: { taskId: string; taskTitle?: string }) {
  return (
    <span
      className="inline-flex max-w-[35%] shrink-0 items-center gap-1.5 rounded-lg border border-violet-400/20 bg-violet-500/15 px-2 py-1 text-[11px] text-violet-700 dark:text-violet-200"
      title={taskTitle ? `${taskId} — ${taskTitle}` : taskId}
      aria-label={taskTitle ? `Task ${taskId}: ${taskTitle}` : `Task ${taskId}`}
    >
      <FolderClosed className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate font-semibold">{taskId}</span>
    </span>
  );
}

const PAGE_SIZE = 25;
const FOLLOW_THRESHOLD_PX = 320;
/** Finished turns at most this long open by default; longer ones show a one-line preview. */
const AUTO_EXPAND_CHARS = 1_500;

export function BuildTranscriptFeed({
  messages,
  active,
  activeActors = [],
  runnerActivity = [],
  runtimeEfforts = {},
  cliAttempts,
  onDownload,
}: {
  messages: BuildFeedMessage[];
  active: boolean;
  activeActors?: ActiveBuildActor[];
  runnerActivity?: RunnerActivityRow[];
  runtimeEfforts?: Readonly<Record<string, string>>;
  cliAttempts?: ReactNode;
  onDownload: () => void;
}) {
  const sorted = useMemo(() => sortedBuildFeed(messages), [messages]);
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const filtered = useMemo(() => filterBuildFeed(sorted, roleFilter), [sorted, roleFilter]);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [now, setNow] = useState(() => Date.now());
  const hasRunnerActivity = roleFilter === "all" && runnerActivity.length > 0;
  const showCliAttempts = roleFilter === "worker" && Boolean(cliAttempts);
  useEffect(() => {
    if (!hasRunnerActivity) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunnerActivity]);
  const [manualExpansion, setManualExpansion] = useState<Record<string, boolean>>({});
  const tailRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const visible = filtered.slice(-visibleCount);
  const hiddenCount = filtered.length - visible.length;
  const activeLiveSessionIds = new Set(
    visible
      .filter((message) => Boolean(message.streaming || message.liveActive) && Boolean(message.sessionId))
      .map((message) => message.sessionId!)
  );
  const streamingActorKeys = new Set(
    visible
      .filter((message) => Boolean(message.streaming || message.liveActive))
      .map((message) => `${buildActorRole(message)}:${message.taskId ?? ""}:${message.modelId ?? ""}`)
  );
  const streamingRolesWithoutTask = new Set(
    visible
      .filter((message) => Boolean(message.streaming || message.liveActive) && !message.taskId)
      .map((message) => buildActorRole(message))
  );
  const unstreamedActiveActors = activeActors.filter((actor) => {
    if (!matchesRole(actor.role, roleFilter)) return false;
    if (activeLiveSessionIds.has(actor.id)) return false;
    const key = `${actor.role}:${actor.taskId ?? ""}:${actor.modelId ?? ""}`;
    if (streamingActorKeys.has(key)) return false;
    if (!actor.taskId && actor.role === "architect" && streamingRolesWithoutTask.has("architect")) return false;
    return true;
  });

  // "Following" is measured against the transcript's own tail, not the page end: panels below the
  // transcript and the sticky composer made the page-end distance exceed the threshold, so the feed
  // silently stopped following (tunnel run).
  useEffect(() => {
    const watchScroll = () => {
      const tail = tailRef.current;
      if (!tail) return;
      followRef.current = tail.getBoundingClientRect().top - window.innerHeight < FOLLOW_THRESHOLD_PX;
    };
    window.addEventListener("scroll", watchScroll, { passive: true });
    window.addEventListener("resize", watchScroll);
    return () => {
      window.removeEventListener("scroll", watchScroll);
      window.removeEventListener("resize", watchScroll);
    };
  }, []);

  const latest = filtered.at(-1);
  const latestSize = (latest?.content.length ?? 0) +
    (latest?.segments?.reduce((sum, segment) => sum + segment.text.length, 0) ?? 0);
  useEffect(() => {
    if (!active || !followRef.current || filtered.length === 0) return;
    const frame = requestAnimationFrame(() => tailRef.current?.scrollIntoView({ block: "end" }));
    return () => cancelAnimationFrame(frame);
  }, [active, latestSize, filtered.length]);

  return (
    <section aria-label="Build transcript" className="mx-auto w-full max-w-4xl">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <ScrollText className="h-5 w-5 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-base font-semibold tracking-tight">Build transcript</h2>
            <p className="text-xs text-muted-foreground">
              {filtered.length} turn{filtered.length === 1 ? "" : "s"}
            </p>
          </div>
        </div>
        <button type="button" onClick={onDownload} disabled={!sorted.length}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          title="Export all retained model turns as Markdown">
          <Download className="h-3.5 w-3.5" /> Export
        </button>
      </div>
      <div role="group" aria-label="Transcript role" className="mb-4 flex flex-wrap gap-1.5">
        {roleFilters.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={roleFilter === id}
            onClick={() => { setRoleFilter(id); setVisibleCount(PAGE_SIZE); }}
            className={cn(
              "rounded-md border px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-primary",
              roleFilter === id ? "border-primary/30 bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}>
            {label}
          </button>
        ))}
      </div>
      {showCliAttempts && <div className="mb-5">{cliAttempts}</div>}
      {filtered.length === 0 && unstreamedActiveActors.length === 0 && !hasRunnerActivity && !showCliAttempts ? (
        <div className="rounded-xl border border-dashed bg-card/30 px-6 py-14 text-center">
          <Sparkles className="mx-auto mb-3 h-7 w-7 text-primary/70" aria-hidden="true" />
          <h3 className="text-sm font-semibold">
            {roleFilter === "all"
              ? active ? "Waiting for the first model turn" : "No transcript recorded yet"
              : "No turns recorded for this role"}
          </h3>
        </div>
      ) : (
        <div className="relative">
          {hiddenCount > 0 && (
            <button type="button" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
              className="mb-5 ml-8 rounded-md border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent">
              Show {Math.min(PAGE_SIZE, hiddenCount)} earlier turns
            </button>
          )}
          <ol className="space-y-1">
            {visible.map((message) => {
              const role = buildActorRole(message);
              const modelLabel = buildModelDisplayName(message);
              const displayContent = buildDisplayText(message.content, role);
              const displaySegments = message.segments?.map((segment) =>
                segment.channel === "text"
                  ? { ...segment, text: buildDisplayText(segment.text, role) }
                  : segment
              );
              const isLiveActive = Boolean(message.streaming || message.liveActive);
              const itemKey = message.sessionId && (message.streaming || (message.liveActive && !message.content))
                ? `live-actor:${message.sessionId}`
                : message.id;
              // A fixed default per turn: the old "newest open, previous closed" rule reshuffled the
              // page whenever a new turn arrived.
              const expanded = manualExpansion[itemKey] ??
                (isLiveActive || message.content.length <= AUTO_EXPAND_CHARS);
              const preview = displayContent.trim().replace(/[#*_`>\[\]]/g, "").replace(/\s+/g, " ").slice(0, 200);
              return (
                <li key={itemKey} className="relative pl-9 pb-4 before:absolute before:bottom-0 before:left-[11px] before:top-7 before:w-px before:bg-border/70 last:before:hidden">
                  <span className={cn("absolute left-0 top-2 flex h-6 w-6 items-center justify-center rounded-full border text-[10px] font-bold uppercase", roleTone[role])} title={role} aria-hidden="true">
                    {role === "architect" ? "A" : role === "verifier" ? "V" : role === "worker" ? "W" : role === "subagent" ? "S" : "M"}
                  </span>
                  <article className={cn("min-w-0 overflow-hidden rounded-xl border transition-colors", expanded ? "bg-card/70" : "border-transparent hover:border-border hover:bg-card/50")}>
                    <button type="button" aria-expanded={expanded} aria-controls={`build-turn-${message.id}`}
                      onClick={() => setManualExpansion((current) => ({ ...current, [itemKey]: !expanded }))}
                      className="flex w-full items-start gap-2 px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-primary">
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
                          <span className={cn("shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase", roleTone[role])}>{role}</span>
                          <ModelIdentityChip name={modelLabel} effort={buildRuntimeEffortLabel(message.modelId, runtimeEfforts)} />
                          {message.taskId && <TaskContextChip taskId={message.taskId} taskTitle={message.taskTitle} />}
                          {message.taskTitle && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={message.taskTitle}>{message.taskTitle}</span>}
                          {message.streaming ? (
                            <span className="shrink-0 text-[11px] font-medium text-primary motion-safe:animate-pulse">Streaming…</span>
                          ) : message.liveActive ? (
                            <span className="shrink-0 text-[11px] font-medium text-muted-foreground motion-safe:animate-pulse">Working…</span>
                          ) : null}
                        </div>
                        {!expanded && <p className="mt-1.5 truncate text-xs text-muted-foreground">{preview || "Model response"}</p>}
                      </div>
                      <ChevronDown className={cn("mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-180")} aria-hidden="true" />
                    </button>
                    {expanded && (
                      <div id={`build-turn-${message.id}`} className="min-w-0 border-t border-border/60 px-4 py-4 text-sm">
                        {isLiveActive
                          ? <LiveTurnBody message={{ ...message, content: displayContent, segments: displaySegments }} streaming={Boolean(message.streaming)} />
                          : <Markdown content={displayContent} />}
                      </div>
                    )}
                  </article>
                </li>
              );
            })}
            {unstreamedActiveActors.map((actor) => (
              <li
                key={`live-actor:${actor.id}`}
                aria-label="Active model session"
                className="relative pl-9 pb-4 before:absolute before:bottom-0 before:left-[11px] before:top-7 before:w-px before:bg-border/70 last:before:hidden"
              >
                <span
                  className={cn(
                    "absolute left-0 top-2 flex h-6 w-6 items-center justify-center rounded-full border text-[10px] font-bold uppercase",
                    roleTone[actor.role]
                  )}
                  title={actor.role}
                  aria-hidden="true"
                >
                  {actor.role === "architect" ? "A" : actor.role === "verifier" ? "V" : actor.role === "worker" ? "W" : actor.role === "subagent" ? "S" : "M"}
                </span>
                <article className="min-w-0 overflow-hidden rounded-xl border bg-card/70 transition-colors">
                  <div className="flex w-full items-start gap-2 px-3 py-2.5 text-left">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
                        <span className={cn("shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase", roleTone[actor.role])}>{actor.role}</span>
                        <ModelIdentityChip name={actor.name} effort={buildRuntimeEffortLabel(actor.modelId, runtimeEfforts)} />
                        {actor.taskId && <TaskContextChip taskId={actor.taskId} taskTitle={actor.taskTitle} />}
                        {actor.taskTitle && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={actor.taskTitle}>{actor.taskTitle}</span>}
                        <span className="shrink-0 text-[11px] font-medium text-muted-foreground motion-safe:animate-pulse">Working…</span>
                      </div>
                    </div>
                  </div>
                  <div className="min-w-0 border-t border-border/60 px-4 py-4 text-sm">
                    <p className="text-sm text-muted-foreground motion-safe:animate-pulse">Working…</p>
                  </div>
                </article>
              </li>
            ))}
          </ol>
        </div>
      )}
      {hasRunnerActivity && (
        <div className="mt-2 space-y-2 border-t pt-4" aria-label="Runner steps in progress">
          {runnerActivity.map((step) => (
            <div key={step.id} className="flex min-w-0 flex-nowrap items-center gap-2 pl-2 text-sm text-muted-foreground">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground motion-safe:animate-pulse" aria-hidden="true" />
              <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground">runner</span>
              {step.taskId && <TaskContextChip taskId={step.taskId} taskTitle={step.taskTitle} />}
              <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={step.label}>{step.label}</span>
              <span className="ml-auto shrink-0 text-xs tabular-nums">{runnerActivityElapsed(step.startedAt, now)}</span>
            </div>
          ))}
        </div>
      )}
      {/* Scroll margin keeps the newest line above the sticky composer / Needs-you dock. */}
      <div ref={tailRef} aria-hidden="true" className="scroll-mb-56" />
    </section>
  );
}

/**
 * A streaming turn rendered like a coding-agent terminal: reasoning folds into one "Thinking" line
 * the owner can expand, tool calls are one-line entries, and only answer text shows in full.
 */
function LiveTurnBody({ message, streaming = true }: { message: BuildFeedMessage; streaming?: boolean }) {
  const segments = message.segments?.length
    ? message.segments
    : message.content ? [{ channel: "text" as const, text: message.content }] : [];
  if (segments.length === 0) {
    return (
      <p className="text-sm text-muted-foreground motion-safe:animate-pulse">
        {streaming ? "Generating…" : "Working…"}
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      {segments.map((segment, index) => {
        const last = index === segments.length - 1;
        if (segment.channel === "reasoning") return <ReasoningLine key={index} text={segment.text} active={streaming && last} />;
        if (segment.channel === "tool") {
          return (
            <p key={index} className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
              <span aria-hidden="true">→</span> {segment.text}
            </p>
          );
        }
        return (
          <div key={index} className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
            {segment.text}
            {streaming && last && <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-primary align-middle" aria-hidden="true" />}
          </div>
        );
      })}
    </div>
  );
}

function ReasoningLine({ text, active }: { text: string; active: boolean }) {
  const [open, setOpen] = useState(false);
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  return (
    <div className="text-xs text-muted-foreground">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground">
        <ChevronDown className={cn("h-3 w-3 transition-transform", !open && "-rotate-90")} aria-hidden="true" />
        <span className={cn(active && "motion-safe:animate-pulse")}>{active ? "Thinking…" : "Thought"}</span>
        <span className="tabular-nums">· {words} words</span>
      </button>
      {open && (
        <div className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border-l-2 border-border bg-muted/30 px-3 py-2 italic leading-relaxed">
          {text}
        </div>
      )}
    </div>
  );
}
