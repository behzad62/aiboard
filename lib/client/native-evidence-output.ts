import {
  NativeRunnerError,
  type NativeLiveEvidenceCommandState,
  type NativeRunnerConnection,
} from "./runner-v2";

export type NativeLiveEvidencePhase = "start" | "chunk" | "hang_detected" | "finish";

export interface NativeLiveEvidenceEvent {
  runId: string;
  sequence: number;
  sessionId: string;
  callId: string;
  taskId?: string;
  actor: { role: string; id: string };
  label: string;
  phase: NativeLiveEvidencePhase;
  stream?: "stdout" | "stderr";
  text?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  postTestHang?: boolean;
  occurredAt: string;
}

export interface NativeLiveEvidenceStreamEntry {
  callId: string;
  sessionId: string;
  taskId?: string;
  actor: { role: string; id: string };
  label: string;
  startedAt: string;
  status: "running" | "hang_detected" | "finished";
  tail: string;
  totalBytes: number;
  exitCode?: number | null;
  timedOut?: boolean;
  postTestHang?: boolean;
  updatedAt: string;
}

const MAX_TAIL_CHARS = 16_384;
const MAX_ENTRIES = 8;

export function seedLiveEvidenceEntries(
  initial: readonly NativeLiveEvidenceCommandState[] | undefined,
): NativeLiveEvidenceStreamEntry[] {
  if (!initial || initial.length === 0) return [];
  return initial.slice(-MAX_ENTRIES).map((item) => ({
    callId: item.callId,
    sessionId: item.sessionId,
    ...(item.taskId ? { taskId: item.taskId } : {}),
    actor: item.actor,
    label: item.label,
    startedAt: item.startedAt,
    status: item.hangDetected ? "hang_detected" : "running",
    tail: item.tail.slice(-MAX_TAIL_CHARS),
    totalBytes: item.totalBytes,
    postTestHang: item.hangDetected,
    updatedAt: item.startedAt,
  }));
}

/**
 * Pure reducer for transient live-evidence SSE updates. Strictly separate from durable
 * `snapshot.evidence` artifacts so live stdout/stderr tail never overwrites verified evidence.
 */
export function applyLiveEvidenceEvent(
  current: readonly NativeLiveEvidenceStreamEntry[],
  event: NativeLiveEvidenceEvent | (NativeLiveEvidenceCommandState & { runId: string }),
  isSnapshot: boolean,
): NativeLiveEvidenceStreamEntry[] {
  const next = [...current];
  const index = next.findIndex((entry) => entry.callId === event.callId);

  if (isSnapshot) {
    const snap = event as NativeLiveEvidenceCommandState & { runId: string };
    const entry: NativeLiveEvidenceStreamEntry = {
      callId: snap.callId,
      sessionId: snap.sessionId,
      ...(snap.taskId ? { taskId: snap.taskId } : {}),
      actor: snap.actor,
      label: snap.label,
      startedAt: snap.startedAt,
      status: snap.hangDetected ? "hang_detected" : "running",
      tail: (snap.tail ?? "").slice(-MAX_TAIL_CHARS),
      totalBytes: snap.totalBytes ?? 0,
      postTestHang: Boolean(snap.hangDetected),
      updatedAt: snap.startedAt,
    };
    if (index >= 0) next[index] = entry;
    else next.push(entry);
    return next.slice(-MAX_ENTRIES);
  }

  const ev = event as NativeLiveEvidenceEvent;
  const existing = index >= 0 ? next[index]! : undefined;
  const base: NativeLiveEvidenceStreamEntry = existing ?? {
    callId: ev.callId,
    sessionId: ev.sessionId,
    ...(ev.taskId ? { taskId: ev.taskId } : {}),
    actor: ev.actor,
    label: ev.label,
    startedAt: ev.occurredAt,
    status: "running",
    tail: "",
    totalBytes: 0,
    updatedAt: ev.occurredAt,
  };

  let updated: NativeLiveEvidenceStreamEntry;
  if (ev.phase === "start") {
    updated = {
      ...base,
      status: "running",
      startedAt: ev.occurredAt,
      updatedAt: ev.occurredAt,
    };
  } else if (ev.phase === "chunk") {
    const chunk = ev.text ?? "";
    const prefix = ev.stream === "stderr" ? "[stderr] " : "";
    const appended = chunk ? `${base.tail}${prefix}${chunk}` : base.tail;
    updated = {
      ...base,
      tail: appended.slice(-MAX_TAIL_CHARS),
      totalBytes: base.totalBytes + chunk.length,
      updatedAt: ev.occurredAt,
    };
  } else if (ev.phase === "hang_detected") {
    const note = ev.text ? `\n[hang_detected] ${ev.text}\n` : "\n[hang_detected]\n";
    updated = {
      ...base,
      status: "hang_detected",
      postTestHang: true,
      tail: `${base.tail}${note}`.slice(-MAX_TAIL_CHARS),
      updatedAt: ev.occurredAt,
    };
  } else {
    updated = {
      ...base,
      status: "finished",
      exitCode: ev.exitCode ?? null,
      timedOut: Boolean(ev.timedOut),
      postTestHang: Boolean(ev.postTestHang || base.postTestHang),
      updatedAt: ev.occurredAt,
    };
  }

  if (index >= 0) next[index] = updated;
  else next.push(updated);
  return next.slice(-MAX_ENTRIES);
}

/** Authenticated SSE reader for transient live evidence stdout/stderr (`GET /v2/runs/:runId/build/live-evidence`). */
export async function followNativeLiveEvidenceOutput(
  connection: NativeRunnerConnection,
  runId: string,
  after: number,
  onEvent: (
    event: NativeLiveEvidenceEvent | (NativeLiveEvidenceCommandState & { runId: string }),
    isSnapshot: boolean,
  ) => void,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const response = await fetchImpl(
    `${connection.url.replace(/\/$/, "")}/v2/runs/${encodeURIComponent(runId)}/build/live-evidence?after=${after}`,
    {
      headers: { Authorization: `Bearer ${connection.token}`, Accept: "text/event-stream" },
      signal,
      cache: "no-store",
    },
  );
  if (!response.ok || !response.body) {
    throw new NativeRunnerError(`Live evidence stream unavailable (HTTP ${response.status})`, response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let cursor = after;
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      if (buffer.length > 512_000) throw new Error("Live evidence SSE frame exceeded size limit");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const line = block.split("\n").find((value) => value.startsWith("data: "));
        if (!line) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!parsed || parsed.runId !== runId || typeof parsed.callId !== "string") continue;
        const isSnapshot = block.startsWith("event: snapshot") || block.includes("\nevent: snapshot");
        if (isSnapshot) {
          onEvent(parsed as unknown as NativeLiveEvidenceCommandState & { runId: string }, true);
        } else if (
          typeof parsed.sequence === "number" &&
          typeof parsed.phase === "string" &&
          ["start", "chunk", "hang_detected", "finish"].includes(parsed.phase)
        ) {
          if (parsed.sequence > cursor) {
            cursor = parsed.sequence;
            onEvent(parsed as unknown as NativeLiveEvidenceEvent, false);
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return cursor;
}
