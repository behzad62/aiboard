"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Play, RefreshCw, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DecisionCard } from "@/components/build/BuildWorkspace";
import {
  acknowledgeNativeOwnerRecovery,
  getNativeOwnerRecovery,
  type NativeOwnerProcessRecoverySnapshot,
  type NativeRunnerConnection,
} from "@/lib/client/runner-v2";

export function OwnerProcessRecoveryCard({
  snapshot,
  connection,
  onSnapshot,
  onRecovered,
}: {
  snapshot: NativeOwnerProcessRecoverySnapshot;
  connection: NativeRunnerConnection | undefined;
  onSnapshot: (updated: NativeOwnerProcessRecoverySnapshot) => void;
  onRecovered: (resumed: boolean) => void;
}) {
  const [busy, setBusy] = useState<"resume" | "unlock" | "recheck" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const blockers = snapshot.blockers;
  const anyStillAlive = blockers.some((item) => !item.recoverableByOwner);
  const canAcknowledge = Boolean(connection) && blockers.length > 0 && !anyStillAlive && busy === null;

  const handleRecheck = async () => {
    if (!connection) return;
    setBusy("recheck");
    setError(null);
    try {
      const latest = await getNativeOwnerRecovery(connection, snapshot.runId);
      onSnapshot(latest);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not re-check process state.");
    } finally {
      setBusy(null);
    }
  };

  const handleAcknowledge = async (resume: boolean) => {
    if (!connection || !canAcknowledge) return;
    setBusy(resume ? "resume" : "unlock");
    setError(null);
    try {
      const result = await acknowledgeNativeOwnerRecovery(connection, snapshot.runId, {
        items: blockers.map((item) => ({
          processId: item.processId,
          fingerprint: item.fingerprint,
        })),
        reason: "Owner confirmed dead supervisor process in AI Board UI.",
        resume,
      });
      if (result.recovered) {
        onSnapshot({
          runId: snapshot.runId,
          quarantined: false,
          blockers: [],
        });
        onRecovered(result.resumed);
      } else {
        onSnapshot({
          ...snapshot,
          blockers: result.remaining,
        });
        setError("Some processes still require recovery before this Build can resume.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Process recovery failed.");
      // Refresh live state after a refusal (e.g. process still running or fingerprint changed).
      try {
        const latest = await getNativeOwnerRecovery(connection, snapshot.runId);
        onSnapshot(latest);
      } catch {
        // Keep the primary refusal error visible.
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <DecisionCard
      title="Process recovery required before resuming"
      tone={anyStillAlive ? "danger" : "warn"}
      actions={
        <>
          <Button
            size="sm"
            disabled={!canAcknowledge}
            onClick={() => void handleAcknowledge(true)}
            title={
              anyStillAlive
                ? "Stop the running process(es) listed above, then click Re-check"
                : "Confirm the interrupted process is stopped and resume this Build"
            }
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            {busy === "resume" ? "Recovering & resuming..." : "Confirm Stopped & Resume"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canAcknowledge}
            onClick={() => void handleAcknowledge(false)}
          >
            {busy === "unlock" ? "Recovering..." : "Confirm Stopped (Keep Paused)"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!connection || busy !== null}
            onClick={() => void handleRecheck()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "recheck" ? "animate-spin" : ""}`} aria-hidden="true" />
            Re-check
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          An unexpected shutdown (such as a PC restart or abrupt exit) ended a background process supervisor before it could confirm exit. AI Board kept this Build paused fail-closed until you confirm the process below is no longer running.
        </p>

        {blockers.length > 0 && (
          <div className="space-y-2">
            {blockers.map((blocker) => {
              const commandLine = [blocker.command, ...blocker.args].join(" ");
              return (
                <div
                  key={blocker.processId}
                  className="rounded-xl border border-border/60 bg-background/60 p-3 text-xs space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-medium text-foreground break-all">
                      {commandLine}
                    </span>
                    {blocker.recoverableByOwner ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                        Not running
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-2 py-0.5 font-medium text-destructive">
                        <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                        Still running
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground font-mono">
                    <span>PID: {blocker.pid ?? "n/a"}</span>
                    <span>Supervisor PID: {blocker.supervisorPid ?? "n/a"}</span>
                    <span>Process: {blocker.processId.slice(0, 12)}</span>
                    <span>Started: {new Date(blocker.startedAt).toLocaleString()}</span>
                  </div>
                  {blocker.blockReason && (
                    <div className="flex items-start gap-1.5 text-destructive">
                      <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                      <span>{blocker.blockReason}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          CLI equivalent: <code className="rounded bg-muted px-1.5 py-0.5 font-mono">aiboard recover {snapshot.runId}</code>
        </p>

        {error && (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}
      </div>
    </DecisionCard>
  );
}
