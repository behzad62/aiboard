"use client";

import React, { useEffect, useState } from "react";
import { Activity, AlertTriangle, Cpu, Gauge, Terminal, Timer } from "lucide-react";

import type {
  NativeBuildObservability,
  NativeBuildPerformanceObservability,
  NativeRunnerConnection,
} from "@/lib/client/runner-v2";
import {
  applyLiveEvidenceEvent,
  followNativeLiveEvidenceOutput,
  seedLiveEvidenceEntries,
  type NativeLiveEvidenceStreamEntry,
} from "@/lib/client/native-evidence-output";
import { Badge } from "@/components/ui/badge";

export function formatPerfDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatPerfPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0%";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatPerfUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export function BuildPerformanceInspector({
  runId,
  performance,
  connection,
  initialLiveEntries,
}: {
  runId: string;
  performance: NativeBuildPerformanceObservability | undefined;
  connection?: NativeRunnerConnection;
  /** Optional override for SSR/unit testing live-stream rendering. */
  initialLiveEntries?: NativeLiveEvidenceStreamEntry[];
}) {
  const [liveEntries, setLiveEntries] = useState<NativeLiveEvidenceStreamEntry[]>(() =>
    initialLiveEntries ?? seedLiveEvidenceEntries(performance?.liveEvidence),
  );
  const [streamStatus, setStreamStatus] = useState<"idle" | "connected" | "error">("idle");

  useEffect(() => {
    if (initialLiveEntries) {
      setLiveEntries(initialLiveEntries);
      return;
    }
    if (performance?.liveEvidence && performance.liveEvidence.length > 0) {
      setLiveEntries((current) => {
        if (current.length > 0) return current;
        return seedLiveEvidenceEntries(performance.liveEvidence);
      });
    }
  }, [initialLiveEntries, performance?.liveEvidence]);

  useEffect(() => {
    if (!connection || !runId) return;
    const abort = new AbortController();
    let cursor = 0;
    let active = true;

    const connect = async () => {
      while (active && !abort.signal.aborted) {
        try {
          setStreamStatus("connected");
          cursor = await followNativeLiveEvidenceOutput(
            connection,
            runId,
            cursor,
            (event, isSnapshot) => {
              setLiveEntries((prev) => applyLiveEvidenceEvent(prev, event, isSnapshot));
            },
            abort.signal,
          );
          if (!active || abort.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 1_500));
        } catch {
          if (!active || abort.signal.aborted) break;
          setStreamStatus("error");
          await new Promise((r) => setTimeout(r, 3_000));
        }
      }
    };
    void connect();
    return () => {
      active = false;
      abort.abort();
    };
  }, [connection, runId]);

  if (!performance) return null;

  const { wallClock, evidence, model, tools, perTask, capacity, stalls, parallelism } = performance;

  return (
    <section
      aria-label="Build performance inspector"
      data-build-performance-inspector=""
      className="border-t px-4 py-4 sm:px-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Gauge className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold">Build performance inspector</h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">Durable telemetry</Badge>
          {capacity.cooledDownProviders.length > 0 && (
            <Badge variant="warning">
              {capacity.cooledDownProviders.length} provider cooldown
              {capacity.cooledDownProviders.length === 1 ? "" : "s"}
            </Badge>
          )}
          {stalls.readOnlyStallCount + stalls.preEditBudgetSuspensionCount + stalls.postTestHangCount > 0 && (
            <Badge variant="warning">
              {stalls.readOnlyStallCount + stalls.preEditBudgetSuspensionCount + stalls.postTestHangCount} stall/hang event
              {stalls.readOnlyStallCount + stalls.preEditBudgetSuspensionCount + stalls.postTestHangCount === 1 ? "" : "s"}
            </Badge>
          )}
        </div>
      </div>

      {/* Primary KPI Strip */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <MetricCard
          icon={<Timer className="h-3.5 w-3.5" />}
          label="Wall / Active"
          value={`${formatPerfDurationMs(wallClock.totalWallMs)} / ${formatPerfDurationMs(wallClock.activeMs)}`}
          sub={`Paused ${formatPerfDurationMs(wallClock.pausedMs)}`}
        />
        <MetricCard
          icon={<Cpu className="h-3.5 w-3.5" />}
          label="Model & Cache"
          value={`${model.modelCalls} calls · ${formatPerfUsd(model.estimatedCostUsd)}`}
          sub={`Cache hit ${formatPerfPercent(model.cacheHitRate)} · Active ${formatPerfDurationMs(model.modelActiveMs)}`}
        />
        <MetricCard
          icon={<Activity className="h-3.5 w-3.5" />}
          label="Evidence Reuse"
          value={`${evidence.reusedCommands}/${evidence.totalCommands} (${formatPerfPercent(evidence.reuseRate)})`}
          sub={`Exec ${formatPerfDurationMs(evidence.totalCommandDurationMs)} · Timeouts ${evidence.timedOutCommands}`}
        />
        <MetricCard
          icon={<Activity className="h-3.5 w-3.5" />}
          label="Tool Union Time"
          value={formatPerfDurationMs(tools.totalUnionDurationMs)}
          sub={`${tools.totalCalls} calls · ${tools.errorCalls} errors`}
        />
        <MetricCard
          icon={<Gauge className="h-3.5 w-3.5" />}
          label="Worker Capacity"
          value={`${capacity.activeWorkersCount}/${capacity.configuredMaxConcurrency ?? "?"} active`}
          sub={`${capacity.readyTasksCount} ready · ${capacity.blockedTasksCount} blocked · ${capacity.healthyProvidersCount} healthy`}
        />
        <MetricCard
          icon={<AlertTriangle className="h-3.5 w-3.5" />}
          label="Stalls & Hangs"
          value={`${stalls.readOnlyStallCount} RO · ${stalls.postTestHangCount} hang`}
          sub={`${stalls.preEditBudgetSuspensionCount} pre-edit · ${stalls.providerCooldownEventCount} cooldowns`}
        />
      </div>

      {/* Provider Cooldown / Credit / Capacity Recovery Guidance */}
      {capacity.cooledDownProviders.length > 0 && (
        <div
          data-provider-recovery-guidance=""
          className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 space-y-2"
        >
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">
            Provider cooldown & capacity guidance (read-only)
          </p>
          <ul className="space-y-1.5 text-xs">
            {capacity.cooledDownProviders.map((prov) => (
              <li key={prov.providerId} className="leading-relaxed">
                <span className="font-mono font-medium">{prov.providerId}</span>
                {prov.failureKind ? ` (${prov.failureKind})` : ""} — {prov.consecutiveFailures} consecutive failure
                {prov.consecutiveFailures === 1 ? "" : "s"}.{" "}
                <span className="text-muted-foreground">{prov.recoveryHint}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* DAG Parallelism & Blocked Causes */}
      {(parallelism || capacity.blockedTasks.length > 0) && (
        <div className="grid gap-3 lg:grid-cols-2">
          {parallelism && (
            <div className="rounded-md border bg-muted/10 p-3 space-y-1.5">
              <p className="text-xs font-semibold">
                DAG parallelism: width {parallelism.maxWidth} (avg {parallelism.averageWidth}) across {parallelism.totalTasks} tasks
              </p>
              {parallelism.hints.length > 0 ? (
                <ul className="list-disc pl-4 space-y-1 text-[0.72rem] text-muted-foreground">
                  {parallelism.hints.map((hint) => (
                    <li key={hint}>{hint}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-[0.72rem] text-muted-foreground">No serialization or claim-overlap hints flagged.</p>
              )}
            </div>
          )}
          {capacity.blockedTasks.length > 0 && (
            <div className="rounded-md border bg-muted/10 p-3 space-y-1.5">
              <p className="text-xs font-semibold">Blocked tasks ({capacity.blockedTasksCount})</p>
              <ul className="space-y-1 text-[0.72rem] text-muted-foreground">
                {capacity.blockedTasks.slice(0, 6).map((item) => (
                  <li key={item.taskId} className="truncate">
                    <span className="font-mono font-medium text-foreground">{item.taskId}</span>: {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Per-Task Bottleneck Breakdown */}
      {perTask.length > 0 && (
        <div className="rounded-md border overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b bg-muted/30 text-[0.68rem] uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Task</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Model / Cost</th>
                <th className="px-3 py-2">Tool Union</th>
                <th className="px-3 py-2">Evidence</th>
                <th className="px-3 py-2">Reviews / Rejections</th>
                <th className="px-3 py-2">Boundary / Pause</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {perTask.slice(0, 12).map((row) => (
                <tr key={row.taskId} className="align-top">
                  <td className="px-3 py-2 font-mono font-medium">
                    {row.taskId}
                    {row.attempts > 1 ? ` (att ${row.attempts})` : ""}
                    {row.stallCount > 0 ? (
                      <span className="ml-1 text-[0.65rem] text-amber-600 dark:text-amber-400">
                        · {row.stallCount} stall
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">{row.status}</td>
                  <td className="px-3 py-2">
                    {row.modelCalls} calls · {formatPerfUsd(row.estimatedCostUsd)}
                  </td>
                  <td className="px-3 py-2">
                    {formatPerfDurationMs(row.toolUnionDurationMs)} ({row.toolCalls} / {row.toolErrors} err)
                  </td>
                  <td className="px-3 py-2">
                    {formatPerfDurationMs(row.evidenceDurationMs)} ({row.reusedCommands}/{row.evidenceCommands} reused
                    {row.timedOutCommands > 0 ? `, ${row.timedOutCommands} TO` : ""})
                  </td>
                  <td className="px-3 py-2">
                    {row.reviewCount} rev / {row.rejectionCount} rej
                    {row.rejectionReasons.length > 0 ? (
                      <p className="mt-0.5 max-w-xs truncate text-[0.68rem] text-amber-700 dark:text-amber-300" title={row.rejectionReasons.join(" | ")}>
                        {row.rejectionReasons[row.rejectionReasons.length - 1]}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {row.boundaryRuns > 0 ? `${row.boundaryRuns} (${formatPerfDurationMs(row.boundaryDurationMs)})` : "—"}
                    {row.pauseMs > 0 ? ` · pause ${formatPerfDurationMs(row.pauseMs)}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Transient Live Evidence Output Stream (Strictly Separate from Durable Evidence) */}
      <div
        data-live-evidence-panel=""
        className="rounded-md border border-dashed bg-muted/10 p-3 space-y-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Terminal className="h-3.5 w-3.5 text-primary" />
            <span>Live evidence command output</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant="outline" data-transient-evidence-badge="">
              Transient live stream — not durable evidence
            </Badge>
            {connection && (
              <Badge variant={streamStatus === "connected" ? "secondary" : "warning"}>
                {streamStatus}
              </Badge>
            )}
          </div>
        </div>
        {liveEntries.length === 0 ? (
          <p className="text-[0.72rem] text-muted-foreground">
            No evidence commands currently streaming. Verified outputs remain in durable Evidence records.
          </p>
        ) : (
          <div className="space-y-2">
            {liveEntries.map((entry) => (
              <div key={entry.callId} className="rounded border bg-background p-2 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[0.7rem]">
                  <span className="font-mono font-medium">
                    {entry.taskId ? `${entry.taskId} · ` : ""}
                    {entry.label}
                  </span>
                  <span className="text-muted-foreground">
                    {entry.status === "hang_detected"
                      ? "Post-test hang detected (fail-closed)"
                      : entry.status === "finished"
                        ? entry.timedOut
                          ? "Timed out"
                          : `Exited ${entry.exitCode ?? "?"}`
                        : `Running · ${entry.totalBytes} bytes`}
                  </span>
                </div>
                {entry.tail ? (
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/30 p-2 font-mono text-[0.68rem] leading-snug">
                    {entry.tail}
                  </pre>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function MetricCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="rounded-md border bg-background px-3 py-2 space-y-0.5">
      <div className="flex items-center gap-1.5 text-[0.68rem] text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <p className="text-xs font-semibold leading-snug">{value}</p>
      <p className="text-[0.66rem] text-muted-foreground leading-snug">{sub}</p>
    </div>
  );
}

export function hasPerformanceData(snapshot: NativeBuildObservability | null | undefined): boolean {
  return Boolean(snapshot?.performance);
}
