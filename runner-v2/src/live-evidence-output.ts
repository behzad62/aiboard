/**
 * Transient, bounded, process-local live output fanout for evidence commands.
 * Strictly observability-only: never alters durable evidence artifacts or audit logs.
 */
import type { AgentActor } from "./agent-contracts.js";

export type LiveEvidencePhase = "start" | "chunk" | "hang_detected" | "finish";

export interface LiveEvidenceEvent {
  readonly runId: string;
  readonly sequence: number;
  readonly sessionId: string;
  readonly callId: string;
  readonly taskId?: string;
  readonly actor: AgentActor;
  readonly label: string;
  readonly phase: LiveEvidencePhase;
  readonly stream?: "stdout" | "stderr";
  readonly text?: string;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly postTestHang?: boolean;
  readonly occurredAt: string;
}

export interface ActiveEvidenceState {
  readonly callId: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly actor: AgentActor;
  readonly label: string;
  readonly startedAt: string;
  tail: string;
  totalBytes: number;
  hangDetected: boolean;
}

interface RunEvidenceBuffer {
  sequence: number;
  events: LiveEvidenceEvent[];
  active: Map<string, ActiveEvidenceState>;
  listeners: Set<(event: LiveEvidenceEvent) => void>;
}

const MAX_RUNS = 12;
const MAX_EVENTS = 512;
const MAX_CHUNK_CHARS = 4_096;
const MAX_ACTIVE_TAIL_CHARS = 32_768;
const runs = new Map<string, RunEvidenceBuffer>();

function runBuffer(runId: string): RunEvidenceBuffer {
  let buf = runs.get(runId);
  if (!buf) {
    if (runs.size >= MAX_RUNS) {
      const idle = [...runs].find(([, value]) => value.listeners.size === 0);
      if (idle) runs.delete(idle[0]);
    }
    buf = { sequence: 0, events: [], active: new Map(), listeners: new Set() };
    runs.set(runId, buf);
  }
  return buf;
}

export function publishLiveEvidenceOutput(
  input: Omit<LiveEvidenceEvent, "sequence">,
): void {
  const buf = runBuffer(input.runId);
  const boundedText =
    input.text !== undefined && input.text.length > MAX_CHUNK_CHARS
      ? input.text.slice(-MAX_CHUNK_CHARS)
      : input.text;

  if (input.phase === "start") {
    buf.active.set(input.callId, {
      callId: input.callId,
      sessionId: input.sessionId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      actor: input.actor,
      label: input.label,
      startedAt: input.occurredAt,
      tail: "",
      totalBytes: 0,
      hangDetected: false,
    });
  } else if (input.phase === "chunk" && boundedText) {
    const active = buf.active.get(input.callId);
    if (active) {
      active.totalBytes += Buffer.byteLength(boundedText, "utf8");
      active.tail = (active.tail + boundedText).slice(-MAX_ACTIVE_TAIL_CHARS);
    }
  } else if (input.phase === "hang_detected") {
    const active = buf.active.get(input.callId);
    if (active) active.hangDetected = true;
  } else if (input.phase === "finish") {
    buf.active.delete(input.callId);
  }

  const event: LiveEvidenceEvent = Object.freeze({
    ...input,
    ...(boundedText !== undefined ? { text: boundedText } : {}),
    sequence: ++buf.sequence,
  });
  buf.events.push(event);
  if (buf.events.length > MAX_EVENTS) {
    buf.events.splice(0, buf.events.length - MAX_EVENTS);
  }
  for (const listener of buf.listeners) {
    try {
      listener(event);
    } catch {
      buf.listeners.delete(listener);
    }
  }
}

export function recentLiveEvidenceOutput(
  runId: string,
  after = 0,
): LiveEvidenceEvent[] {
  return (runs.get(runId)?.events ?? []).filter((event) => event.sequence > after);
}

export function activeLiveEvidenceCommands(
  runId: string,
): ReadonlyArray<Readonly<ActiveEvidenceState>> {
  return [...(runs.get(runId)?.active.values() ?? [])].map((entry) =>
    Object.freeze({ ...entry }),
  );
}

export function subscribeLiveEvidenceOutput(
  runId: string,
  listener: (event: LiveEvidenceEvent) => void,
): () => void {
  const buf = runBuffer(runId);
  buf.listeners.add(listener);
  return () => buf.listeners.delete(listener);
}
