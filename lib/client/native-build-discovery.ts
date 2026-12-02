import type { Discussion, DiscussionStatus, ReasoningEffort } from "@/lib/db/schema";
import { runtimeModelId, serializeBuildWorkers, type BuildCrewMember } from "./build-crew";
import { normalizeRunnerUrl } from "./local-runner-handoff";
import {
  getNativeBuild,
  getNativeRun,
  listNativeBuilds,
  type NativeBuildProjection,
  type NativeBuildReference,
  type NativeRunProjection,
  type NativeRunnerConnection,
} from "./runner-v2";
import {
  getDiscussionById,
  insertDiscussion,
  listDiscussions,
  updateDiscussion,
} from "./store";

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "default",
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function runnerBuildDiscussionId(runId: string): string {
  return `runner-build-${runId}`;
}

export function mapRunnerBuildStateToDiscussionStatus(state: string | undefined): DiscussionStatus {
  switch (state) {
    case "created":
      return "pending";
    case "running":
    case "active":
      return "running";
    case "completed":
    case "done":
      return "completed";
    case "failed":
    case "cancelled":
      return "failed";
    case "paused":
    case "blocked":
    case "stopping":
    case "stopped":
    default:
      return "stopped";
  }
}

function mapPermissionProfileToRunnerAccess(
  profile: string | undefined
): "ask" | "project" | "full" {
  if (profile === "guarded" || profile === "ask") return "ask";
  if (profile === "project") return "project";
  return "full";
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

function isTimestampNewer(candidate: string | undefined, current: string | undefined): boolean {
  if (!candidate) return false;
  if (!current) return true;
  const candidateMs = parseTimestampMs(candidate);
  const currentMs = parseTimestampMs(current);
  if (Number.isFinite(candidateMs) && Number.isFinite(currentMs)) {
    return candidateMs > currentMs;
  }
  return candidate > current;
}

function sortReferencesNewestFirst(refs: readonly NativeBuildReference[]): NativeBuildReference[] {
  return [...refs].sort((left, right) => {
    const leftStamp = left.updatedAt || left.createdAt;
    const rightStamp = right.updatedAt || right.createdAt;
    const leftMs = parseTimestampMs(leftStamp);
    const rightMs = parseTimestampMs(rightStamp);
    if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
      return rightMs - leftMs;
    }
    if (leftStamp !== rightStamp) {
      return leftStamp < rightStamp ? 1 : -1;
    }
    if (left.runId === right.runId) return 0;
    return left.runId < right.runId ? 1 : -1;
  });
}

function parseRuntimeEffort(runtimeId: string): ReasoningEffort {
  const hashIndex = runtimeId.lastIndexOf("#");
  if (hashIndex <= 0) return "default";
  const candidate = runtimeId.slice(hashIndex + 1) as ReasoningEffort;
  return VALID_REASONING_EFFORTS.has(candidate) ? candidate : "default";
}

function toCrewMember(runtimeId: string): BuildCrewMember {
  return {
    modelId: runtimeModelId(runtimeId),
    reasoningEffort: parseRuntimeEffort(runtimeId),
  };
}

function extractTopic(ref: NativeBuildReference, projection: NativeBuildProjection): string {
  const extended = projection as NativeBuildProjection & {
    objective?: unknown;
    goal?: unknown;
  };
  const candidates = [
    projection.initialObjective,
    typeof extended.objective === "string" ? extended.objective : undefined,
    typeof extended.goal === "string" ? extended.goal : undefined,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return `Build ${ref.runId}`;
}

function extractCrewFromProjection(projection: NativeBuildProjection): {
  modelIds: string[];
  judgeModelId: string | null;
  reviewerModelId: string | null;
  buildWorkers: string | null;
} {
  const workerRuntimeIds: string[] = [];
  const seenWorkers = new Set<string>();
  for (const assignment of Object.values(projection.runtime?.workerAssignments ?? {})) {
    const id = assignment?.runtimeId?.trim();
    if (!id || seenWorkers.has(id)) continue;
    seenWorkers.add(id);
    workerRuntimeIds.push(id);
  }

  const candidateVerifierIds = (projection.verifierPolicy?.candidateRuntimeIds ?? [])
    .map((id) => id.trim())
    .filter(Boolean);

  const architectRuntimeId =
    projection.runtime?.architect?.runtimeId?.trim() ||
    projection.runtime?.architect?.handoff?.candidateRuntimeIds?.[0]?.trim() ||
    candidateVerifierIds[0] ||
    workerRuntimeIds[0] ||
    null;

  const explicitReviewerId =
    projection.verifier?.current?.runtime?.runtimeId?.trim() ||
    projection.planCritique?.current?.runtime?.runtimeId?.trim() ||
    projection.planning?.coverageReview?.reviewerRuntimeId?.trim() ||
    candidateVerifierIds.find((id) => id !== architectRuntimeId) ||
    null;

  const uniqueRuntimeIds = Array.from(
    new Set(
      [architectRuntimeId, explicitReviewerId, ...workerRuntimeIds].filter(
        (id): id is string => Boolean(id)
      )
    )
  );

  return {
    modelIds: uniqueRuntimeIds,
    judgeModelId: architectRuntimeId,
    reviewerModelId: explicitReviewerId,
    buildWorkers:
      workerRuntimeIds.length > 0
        ? serializeBuildWorkers(workerRuntimeIds.map(toCrewMember))
        : null,
  };
}

function buildDiscoveredDiscussion(
  ref: NativeBuildReference,
  projection: NativeBuildProjection,
  run: NativeRunProjection | null,
  runnerUrl: string
): Discussion {
  const status = mapRunnerBuildStateToDiscussionStatus(ref.state);
  const crew = extractCrewFromProjection(projection);
  const extendedProjection = projection as NativeBuildProjection & {
    permissionProfile?: string;
  };
  const runnerAccess = mapPermissionProfileToRunnerAccess(
    run?.permissionProfile ?? extendedProjection.permissionProfile
  );
  const createdAt = ref.createdAt || run?.createdAt || new Date().toISOString();
  const updatedAt = ref.updatedAt || run?.updatedAt || createdAt;

  return {
    id: runnerBuildDiscussionId(ref.runId),
    topic: extractTopic(ref, projection),
    mode: "build",
    effort: "high",
    status,
    modelIds: JSON.stringify(crew.modelIds),
    judgeModelId: crew.judgeModelId,
    reviewerModelId: crew.reviewerModelId,
    buildWorkers: crew.buildWorkers,
    attachmentIds: null,
    projectFolderName: null,
    runnerUrl,
    // Security invariant: launcher session tokens are tab-scoped and must never be persisted.
    runnerToken: null,
    runnerAccess,
    nativeBuildRunId: ref.runId,
    nativeBuildRequestedAt: null,
    nativeBuildPassStartedAt: createdAt,
    buildRunPolicy: projection.runPolicy ?? "finish",
    ...(projection.specCopy !== undefined ? { buildSpecCopy: projection.specCopy } : {}),
    ...(projection.handoffFiles !== undefined
      ? { buildHandoffFiles: projection.handoffFiles }
      : {}),
    buildStopReason:
      status === "completed" ? "completed" : status === "stopped" ? "blocked" : null,
    buildStoppedAt: status === "running" || status === "pending" ? null : updatedAt,
    currentRound: 0,
    maxRounds: 0,
    convergenceScore: null,
    createdAt,
    updatedAt,
  };
}

export async function discoverAndAttachRunnerBuilds(
  connection: NativeRunnerConnection,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<{ attached: Discussion[]; allRunnerBuilds: Discussion[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const runnerUrl = normalizeRunnerUrl(connection.url);

  const refs = sortReferencesNewestFirst(
    await listNativeBuilds(connection, fetchImpl, signal)
  );
  const existingDiscussions = listDiscussions(500);
  const existingByRunId = new Map<string, Discussion>();
  const existingById = new Map<string, Discussion>();
  for (const discussion of existingDiscussions) {
    existingById.set(discussion.id, discussion);
    if (discussion.mode === "build" && discussion.nativeBuildRunId) {
      if (!existingByRunId.has(discussion.nativeBuildRunId)) {
        existingByRunId.set(discussion.nativeBuildRunId, discussion);
      }
    }
  }

  const attached: Discussion[] = [];
  const allRunnerBuilds: Discussion[] = [];

  for (const ref of refs) {
    if (signal?.aborted) break;
    const deterministicId = runnerBuildDiscussionId(ref.runId);
    const existing = existingByRunId.get(ref.runId) ?? existingById.get(deterministicId);
    if (existing) {
      const nextStatus = mapRunnerBuildStateToDiscussionStatus(ref.state);
      const patch: Partial<Discussion> = {};
      if (existing.status !== nextStatus) {
        patch.status = nextStatus;
        patch.buildStopReason =
          nextStatus === "completed"
            ? "completed"
            : nextStatus === "stopped"
              ? existing.buildStopReason ?? "blocked"
              : null;
        patch.buildStoppedAt =
          nextStatus === "running" || nextStatus === "pending"
            ? null
            : ref.updatedAt || new Date().toISOString();
      }
      if (normalizeRunnerUrl(existing.runnerUrl ?? "") !== runnerUrl) {
        patch.runnerUrl = runnerUrl;
      }
      if (isTimestampNewer(ref.updatedAt, existing.updatedAt)) {
        patch.updatedAt = ref.updatedAt;
      }
      if (Object.keys(patch).length > 0) {
        // Never write a launcher session token into Discussion.runnerToken.
        updateDiscussion(existing.id, patch);
      }
      const latest = getDiscussionById(existing.id) ?? { ...existing, ...patch };
      existingByRunId.set(ref.runId, latest);
      existingById.set(latest.id, latest);
      allRunnerBuilds.push(latest);
      continue;
    }

    try {
      const [projection, run] = await Promise.all([
        getNativeBuild(connection, ref.runId, fetchImpl, signal),
        getNativeRun(connection, ref.runId, fetchImpl, signal).catch(() => null),
      ]);
      const discussion = buildDiscoveredDiscussion(ref, projection, run, runnerUrl);
      attached.push(discussion);
      allRunnerBuilds.push(discussion);
      existingByRunId.set(ref.runId, discussion);
      existingById.set(discussion.id, discussion);
    } catch {
      // One missing/failing projection must never break discovery of other runs.
    }
  }

  // insertDiscussion unshifts onto the front of the list, so insert oldest-to-newest
  // to preserve newest-first ordering in Recent sessions.
  for (let i = attached.length - 1; i >= 0; i--) {
    insertDiscussion(attached[i]!);
  }

  return { attached, allRunnerBuilds };
}
