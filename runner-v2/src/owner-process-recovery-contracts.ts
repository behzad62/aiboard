import { createHash } from "node:crypto";

export interface OwnerProcessRecoveryBlocker {
  readonly processId: string;
  readonly backendProcessId?: string;
  readonly streamingSessionId?: string;
  readonly runId: string;
  readonly agentSessionId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startedAt: string;
  readonly pid: number | null;
  readonly supervisorPid: number | null;
  readonly supervisorAlive: boolean;
  readonly childAlive: boolean;
  /** True only when this blocker is backed by a verified dead-supervisor recovery path (not MSIX/unsupported). */
  readonly supportedForOwnerRecovery: boolean;
  readonly recoverableByOwner: boolean;
  readonly blockReason?: string;
  readonly fingerprint: string;
}

export interface OwnerProcessRecoverySnapshot {
  readonly runId: string;
  readonly quarantined: boolean;
  readonly blockers: readonly OwnerProcessRecoveryBlocker[];
  readonly reason?: string;
}

export interface OwnerProcessRecoverySummary {
  readonly runId: string;
  readonly processCount: number;
  readonly recoverableCount: number;
  readonly reason: string;
}

export interface OwnerProcessRecoveryAcknowledgeItem {
  readonly processId: string;
  readonly fingerprint: string;
}

export interface OwnerProcessRecoveryAcknowledgeRequest {
  readonly items: readonly OwnerProcessRecoveryAcknowledgeItem[];
  readonly reason?: string;
  readonly resume?: boolean;
}

export interface OwnerProcessRecoveryAcknowledgeResult {
  readonly runId: string;
  readonly acknowledgedProcessIds: readonly string[];
  readonly remaining: readonly OwnerProcessRecoveryBlocker[];
  readonly recovered: boolean;
  readonly resumed: boolean;
}

export function computeOwnerProcessRecoveryFingerprint(input: {
  readonly runId: string;
  readonly processId: string;
  readonly backendProcessId?: string;
  readonly streamingSessionId?: string;
  readonly launchRevision?: number;
  readonly startedAt: string;
  readonly pid: number | null;
  readonly supervisorPid: number | null;
  readonly command: string;
  readonly args: readonly string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        runId: input.runId,
        processId: input.processId,
        backendProcessId: input.backendProcessId ?? null,
        streamingSessionId: input.streamingSessionId ?? null,
        ...(input.launchRevision !== undefined ? { launchRevision: input.launchRevision } : {}),
        startedAt: input.startedAt,
        pid: input.pid,
        supervisorPid: input.supervisorPid,
        command: input.command,
        args: [...input.args],
      }),
    )
    .digest("hex");
}

/** Fail-closed OS PID liveness probe: returns false ONLY on ESRCH (absent). */
export function isPidAliveFailClosed(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
