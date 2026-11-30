import type { LiveOutputSegment, NativeLiveModelEvent } from "./native-model-output";

export interface LiveModelTurn {
  id: string;
  sessionId: string;
  actor: NativeLiveModelEvent["actor"];
  turn: number;
  attempt: number;
  /** Answer text only (what the transcript keeps). */
  content: string;
  /** Everything streamed, in order: reasoning (collapsed in the UI), answer text, tool-call starts. */
  segments: LiveOutputSegment[];
  streaming: boolean;
}

const MAX_SEGMENT_CHARS = 100_000;

function appendSegment(segments: readonly LiveOutputSegment[], segment: LiveOutputSegment): LiveOutputSegment[] {
  const next = [...segments];
  const last = next.at(-1);
  if (last && last.channel === segment.channel && segment.channel !== "tool") {
    next[next.length - 1] = { channel: last.channel, text: (last.text + segment.text).slice(-MAX_SEGMENT_CHARS) };
  } else {
    next.push(segment);
  }
  return next.slice(-200);
}

export function applyLiveModelEvent(
  current: readonly LiveModelTurn[],
  event: NativeLiveModelEvent,
  snapshot = false
): LiveModelTurn[] {
  const key = `live:${event.sessionId}:${event.turn}`;
  const existing = current.find((item) => item.id === key);
  const supersedesEarlierToolStub = event.phase === "reset" || event.phase === "delta";
  const other = current.filter(
    (item) =>
      item.id !== key &&
      !(
        supersedesEarlierToolStub &&
        item.sessionId === event.sessionId &&
        item.turn < event.turn &&
        !item.streaming &&
        !item.content
      )
  );
  // Reject events from attempts superseded by a retry.
  if (existing && event.attempt < existing.attempt) return [...other, existing];
  if (event.phase === "discard") return other;
  if (event.phase === "reset") {
    return [...other, {
      id: key, sessionId: event.sessionId, actor: event.actor, turn: event.turn,
      attempt: event.attempt, content: "", segments: [], streaming: true,
    }];
  }
  const sameAttempt = existing?.attempt === event.attempt;
  const channel = event.channel ?? "text";
  const segments = snapshot
    ? event.segments ?? (event.text ? [{ channel: "text" as const, text: event.text }] : [])
    : event.phase === "delta" && event.text
      ? appendSegment(sameAttempt ? existing?.segments ?? [] : [], { channel, text: event.text })
      : existing?.segments ?? [];
  const content = snapshot
    ? event.text
    : event.phase === "delta" && channel === "text"
      ? (sameAttempt ? existing?.content ?? "" : "") + event.text
      : sameAttempt || event.phase !== "delta" ? existing?.content ?? "" : "";
  return [...other, {
    id: key, sessionId: event.sessionId, actor: event.actor, turn: event.turn,
    attempt: event.attempt, content: content.slice(-100_000), segments,
    streaming: event.phase !== "finish",
  }].slice(-32);
}

function latestTurnBySession(turns: readonly LiveModelTurn[]): Map<string, number> {
  const latest = new Map<string, number>();
  for (const turn of turns) {
    const prev = latest.get(turn.sessionId);
    if (prev === undefined || turn.turn > prev) latest.set(turn.sessionId, turn.turn);
  }
  return latest;
}

/**
 * Reconcile live turns when a durable checkpoint arrives: drop finalized text turns (now in the
 * durable transcript), but keep streaming turns and the latest reasoning/tool turn of any session
 * still actively executing tools so the active card stays steady between model calls.
 */
export function retainActiveLiveModelTurns(
  current: readonly LiveModelTurn[],
  activeSessionIds: ReadonlySet<string>
): LiveModelTurn[] {
  const latest = latestTurnBySession(current);
  return current.filter(
    (turn) =>
      turn.streaming ||
      (!turn.content &&
        turn.segments.length > 0 &&
        activeSessionIds.has(turn.sessionId) &&
        turn.turn === latest.get(turn.sessionId))
  );
}

/**
 * Turns to render in the live Build transcript: any streaming turn, any provisional text turn
 * awaiting checkpoint reconciliation, and the latest reasoning/tool turn for a still-working
 * session between model calls.
 */
export function visibleLiveModelTurns(
  current: readonly LiveModelTurn[],
  activeSessionIds: ReadonlySet<string>
): LiveModelTurn[] {
  const latest = latestTurnBySession(current);
  const streamingSessions = new Set(
    current.filter((turn) => turn.streaming).map((turn) => turn.sessionId)
  );
  return current.filter(
    (turn) =>
      turn.streaming ||
      Boolean(turn.content) ||
      (!streamingSessions.has(turn.sessionId) &&
        activeSessionIds.has(turn.sessionId) &&
        turn.segments.length > 0 &&
        turn.turn === latest.get(turn.sessionId))
  );
}
