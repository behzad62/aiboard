"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, ChevronRight, FolderClosed, X } from "lucide-react";
import type { DiagnosticEntry } from "@/components/DiscussionDiagnostics";
import { cn } from "@/lib/utils";

export type BuildAlertKind = "error" | "warning";
export interface BuildAlert {
  id: string;
  kind: BuildAlertKind;
  /** Plain-English headline shown prominently in the popover. */
  title?: string;
  /** Supporting human-readable context (or fallback headline when `title` is omitted). */
  message: string;
  /** Optional short source/actor label (e.g. "Worker", "Plan", "Connection"). */
  source?: string;
  /** Optional task chip (e.g. "T-SB1"). */
  taskId?: string;
  /** Optional raw technical code/id tucked behind an expandable toggle. */
  technicalDetail?: string;
  /** Count when repeated identical notices are collapsed. */
  count?: number;
  /** Optional status pill (e.g. "Answered", "Waiting on Architect", "Recoverable"). */
  statusLabel?: string;
  at?: string;
}

export function alertsFromDiagnostics(entries: readonly DiagnosticEntry[]): BuildAlert[] {
  return entries.flatMap((entry) => {
    const message = entry.message;
    const kind: BuildAlertKind | null =
      entry.phase === "model_failed" || /\b(error|failed|failure|exception|crash|denied|timed out)\b/i.test(message)
        ? "error"
        : /\b(warn(?:ing)?|retry(?:ing)?|reconnect(?:ing)?|blocked|paused|degraded|conflict|limit|attention|suspended)\b/i.test(message)
          ? "warning"
          : null;
    return kind ? [{ id: entry.id, kind, message, at: entry.at }] : [];
  });
}

const seenKey = (scope: string) => `aiboard:build-alerts-seen:${scope}`;

function readSeen(scope: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(seenKey(scope)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeSeen(scope: string, ids: string[]) {
  try {
    window.localStorage.setItem(seenKey(scope), JSON.stringify(ids.slice(-500)));
  } catch {
    // Storage may be unavailable; the in-memory acknowledgement still works.
  }
}

function statusPillTone(label: string): string {
  const normalized = label.toLowerCase();
  if (normalized === "answered" || normalized === "started" || normalized === "resolved") {
    return "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }
  if (normalized.includes("waiting")) {
    return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  }
  return "border-border bg-muted/70 text-muted-foreground";
}

export function BuildEventCenter({ scope, events }: { scope: string; events: BuildAlert[] }) {
  const [seenState, setSeenState] = useState<{ scope: string; ids: string[] } | null>(null);
  const [open, setOpen] = useState<BuildAlertKind | null>(null);
  const [freshOnOpen, setFreshOnOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedDetails, setExpandedDetails] = useState<Readonly<Record<string, boolean>>>({});
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSeenState({ scope, ids: readSeen(scope) });
    setOpen(null);
    setFreshOnOpen(new Set());
    setExpandedDetails({});
  }, [scope]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const seen = new Set(seenState?.scope === scope ? seenState.ids : []);
  const list = (kind: BuildAlertKind) => events.filter((event) => event.kind === kind);
  const unread = (kind: BuildAlertKind) => list(kind).filter((event) => !seen.has(event.id)).length;

  const toggle = (kind: BuildAlertKind) => {
    if (open === kind) {
      setOpen(null);
      return;
    }
    const items = list(kind);
    const newlySeen = new Set(items.filter((event) => !seen.has(event.id)).map((event) => event.id));
    setFreshOnOpen(newlySeen);
    const ids = [...new Set([...(seenState?.scope === scope ? seenState.ids : []), ...items.map((event) => event.id)])].slice(-500);
    setSeenState({ scope, ids });
    writeSeen(scope, ids);
    setOpen(kind);
  };

  const openItems = open ? [...list(open)].reverse() : [];
  const freshCount = open ? openItems.filter((item) => freshOnOpen.has(item.id)).length : 0;

  return (
    <div ref={containerRef} className="relative flex items-center gap-1" aria-label="Build notices">
      {(["warning", "error"] as const).map((kind) => {
        const count = unread(kind);
        const total = list(kind).length;
        const Icon = kind === "error" ? AlertCircle : AlertTriangle;
        return (
          <button key={kind} type="button" aria-label={`View ${kind}s${count ? `, ${count} new` : ""}`}
            title={`${kind === "error" ? "Errors" : "Warnings"}${count ? ` · ${count} new` : total ? ` · ${total} recorded` : " · none"}`}
            aria-expanded={open === kind}
            onClick={() => toggle(kind)}
            className={cn(
              "relative inline-flex h-9 items-center gap-1 rounded-lg px-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
              open === kind && "bg-accent text-foreground",
              count > 0 && (kind === "error" ? "text-destructive" : "text-warning")
            )}>
            {count > 0 && <span aria-hidden="true" className={cn("absolute left-2 top-2 h-5 w-5 rounded-full motion-safe:animate-ping opacity-30",
              kind === "error" ? "bg-destructive" : "bg-warning")} />}
            <Icon className="relative h-4 w-4" aria-hidden="true" />
            {count > 0 && <span className="text-[11px] font-semibold tabular-nums">{count}</span>}
          </button>
        );
      })}
      {open && (
        <div role="dialog" aria-label={open === "error" ? "Build errors" : "Build warnings"}
          className="absolute right-0 top-full z-50 mt-2 w-[min(28rem,calc(100vw-2rem))] overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <div className="flex items-center gap-2">
              {open === "error"
                ? <AlertCircle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                : <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />}
              <div>
                <h3 className="text-sm font-semibold">{open === "error" ? "Errors" : "Warnings"}</h3>
                <p className="text-xs text-muted-foreground">
                  {openItems.length === 0
                    ? `No ${open}s in this build`
                    : `${openItems.length} ${open}${openItems.length === 1 ? "" : "s"}${freshCount > 0 ? ` · ${freshCount} new` : " · all read"}`}
                </p>
              </div>
            </div>
            <button type="button" onClick={() => setOpen(null)} aria-label="Close notices"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="max-h-[min(28rem,60vh)] overflow-y-auto p-2">
            {openItems.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                No {open}s recorded for this build.
              </p>
            ) : (
              <ol className="space-y-2">
                {openItems.map((event) => {
                  const isFresh = freshOnOpen.has(event.id);
                  const hasSeparateTitle = Boolean(event.title && event.title !== event.message);
                  const headline = event.title ?? event.message;
                  const showDetails = Boolean(expandedDetails[event.id]);
                  const hasMeta = Boolean(event.source || event.taskId || event.statusLabel || (event.count && event.count > 1));
                  return (
                    <li
                      key={event.id}
                      className={cn(
                        "rounded-lg border px-3 py-2.5 text-sm transition-colors",
                        isFresh
                          ? open === "error"
                            ? "border-destructive/30 bg-destructive/5"
                            : "border-warning/30 bg-warning/5"
                          : "border-border/60 bg-card/40 hover:bg-accent/40"
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {isFresh && (
                            <span
                              className={cn(
                                "h-1.5 w-1.5 shrink-0 rounded-full",
                                open === "error" ? "bg-destructive" : "bg-warning"
                              )}
                              aria-label="New"
                              title="New since last opened"
                            />
                          )}
                          <p className="min-w-0 break-words font-medium leading-snug text-foreground">
                            {headline}
                          </p>
                        </div>
                        {event.at && (
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                            {event.at}
                          </span>
                        )}
                      </div>
                      {hasMeta && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {event.taskId && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-violet-400/20 bg-violet-500/15 px-1.5 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-200">
                              <FolderClosed className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                              {event.taskId}
                            </span>
                          )}
                          {event.source && (
                            <span className="rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                              {event.source}
                            </span>
                          )}
                          {event.statusLabel && (
                            <span className={cn("rounded-md border px-1.5 py-0.5 text-[11px] font-medium", statusPillTone(event.statusLabel))}>
                              {event.statusLabel}
                            </span>
                          )}
                          {event.count && event.count > 1 && (
                            <span className="rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                              ×{event.count}
                            </span>
                          )}
                        </div>
                      )}
                      {hasSeparateTitle && event.message && (
                        <p className="mt-1.5 break-words text-xs leading-relaxed text-muted-foreground">
                          {event.message}
                        </p>
                      )}
                      {event.technicalDetail && (
                        <div className="mt-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedDetails((current) => ({ ...current, [event.id]: !showDetails }))}
                            aria-expanded={showDetails}
                            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <ChevronRight className={cn("h-3 w-3 transition-transform", showDetails && "rotate-90")} aria-hidden="true" />
                            Technical details
                          </button>
                          {showDetails && (
                            <pre className="mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                              {event.technicalDetail}
                            </pre>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
