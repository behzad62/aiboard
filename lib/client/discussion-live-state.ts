import type {
  BuildStopReason,
  BuildRunPolicy,
  BuildUsageWindow,
  Discussion,
  DiscussionStatus,
} from "@/lib/db/schema";
import type {
  NativeBuildProjection,
  NativeBuildFileSnapshot,
  NativeBuildTranscriptPage,
  NativeFinalVerificationGenerationObservability,
  NativeVerificationNotRun,
  NativeBuildUsageProjection,
  NativeProjectHandoffChoice,
  NativeProjectHandoffKnownDefect,
  NativeRunProjection,
  NativeVerificationKnownDefect,
  NativeNotVerifiedItem,
} from "@/lib/client/runner-v2";
import { mapNativeBuildUsageModels } from "@/lib/client/native-model-usage";
import type { ModelPricing } from "@/lib/providers/pricing";
import { parseModelId } from "@/lib/providers/base";

export function applyDiscussionLiveStatus(
  discussion: Discussion,
  status: DiscussionStatus
): Discussion {
  if (discussion.mode !== "build" || status !== "running") {
    return discussion.status === status ? discussion : { ...discussion, status };
  }
  return {
    ...discussion,
    status,
    buildStopReason: null,
    buildStoppedAt: null,
  };
}

export interface NativeBuildPauseDescription {
  /** True when the run cannot continue until the owner acts (not just presses Resume). */
  waitingForOwner: boolean;
  title: string;
  detail: string;
}

/**
 * A finish/budgeted run hands its result to the project itself: while the run is still running the
 * runner is saving the handoff snapshot and will apply it, so the owner has nothing to choose. Once
 * the run pauses (the automatic apply failed) the choice is the owner's again.
 */
export function projectHandoffAppliesAutomatically(
  projection: Partial<Pick<NativeBuildProjection, "projectHandoff" | "runPolicy">>,
  runState?: NativeRunProjection["state"]
): boolean {
  return projection.projectHandoff?.status === "requested" &&
    runState === "running" &&
    (projection.runPolicy === "finish" || projection.runPolicy === "budgeted") &&
    // The runner holds a result with known defects for the owner.
    projectHandoffKnownDefectCount(projection.projectHandoff) === 0;
}

/** VF8: review findings and final-verification checks the Architect handed off unrepaired. */
export function projectHandoffKnownDefectCount(
  handoff: Pick<NonNullable<NativeBuildProjection["projectHandoff"]>, "knownDefects" | "verificationKnownDefects"> | null | undefined,
): number {
  return (handoff?.knownDefects?.length ?? 0) + (handoff?.verificationKnownDefects?.length ?? 0);
}

/** The owner's guidance asking the Architect to repair the known defects it completed with. */
export function knownDefectRepairNote(
  defects: readonly NativeProjectHandoffKnownDefect[],
  verificationDefects: readonly NativeVerificationKnownDefect[] = [],
): string {
  return [
    "Repair these known defects before handing off, and prove each fix the way a user would hit it:",
    ...defects.map((defect) => `- ${defect.claim}${defect.location ? ` (${defect.location})` : ""}`),
    ...verificationDefects.map((defect) => `- The final verification check "${defect.label}" still fails.`),
  ].join("\n");
}

/** runner-v2/src/cli-worker-runtime.ts `CLI_COLLECT_PENDING_PREFIX`. */
export const CLI_COLLECT_PENDING_PREFIX = "cli_collect_pending:";
/** runner-v2/src/cli-worker-runtime.ts `PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX`. */
export const PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX = "process_launch_unproven_repeated:";
/** runner-v2/src/cli-worker-runtime.ts `CLI_RERUNS_PENDING_PREFIX` (CW6). */
export const CLI_RERUNS_PENDING_PREFIX = "cli_reruns_pending:";
/** runner-v2/src/native-worker-driver.ts `WORKER_HANDOFF_STOP_PENDING_PREFIX` (CW7). */
export const WORKER_HANDOFF_STOP_PENDING_PREFIX = "worker_handoff_stop_pending:";
/** runner-v2/src/cli-worker-runtime.ts `PROCESS_LAUNCH_UNPROVEN_PREFIX`: one launch the Runner could not start fails the attempt. */
export const PROCESS_LAUNCH_UNPROVEN_PREFIX = "process_launch_unproven:";
/** runner-v2/src/cli-worker-runtime.ts `CLI_STDIN_UNDELIVERED` (#238). */
export const CLI_STDIN_UNDELIVERED = "cli_stdin_undelivered";
/** The deadline failure's code (cli-worker-runtime.ts). */
export const CLI_ATTEMPT_DEADLINE = "cli_attempt_deadline";

/** The Runner's pauses for a worker's stop, each of which keeps the task's folder and claim. */
const WORKER_STOP_PAUSES = [
  ["process_stop_unproven:", "unproven"],
  ["process_stop_unrecorded:", "unrecorded"],
  ["process_stop_outcome_unrecorded:", "outcome_unrecorded"],
] as const;

function workerStopPause(reason: string): { kind: (typeof WORKER_STOP_PAUSES)[number][1]; taskId: string } | undefined {
  const match = WORKER_STOP_PAUSES.find(([prefix]) => reason.startsWith(prefix));
  return match ? { kind: match[1], taskId: reason.slice(match[0].length) } : undefined;
}

/**
 * What the owner can do about a CLI launch the Runner could not start (cli-worker-runtime.ts `launchRefusal`,
 * `cmdLaunchRefusal` and `runnerLaunchRefusalCode`), said in words rather than as the code.
 */
export function cliLaunchFailureStep(code: string): string {
  switch (code) {
    case "cli_worker_platform_refused":
      return "This CLI can't run as a worker on this computer's operating system.";
    case "cli_worker_root_refused":
      return "This CLI refuses to run as root: start AI Board as a normal user.";
    case "job_containment_unverified":
      return "AI Board could not confirm it can contain the CLI's programs on this PC: update AI Board (`aiboard update`) and check Settings > CLI workers.";
    case "cli_executable_unknown":
      return "AI Board could not tell which program to start: set the CLI's program path in Settings > CLI workers and press Test.";
    case "windows_batch_argv_unverified":
    case "cli_launch_argv_unsafe":
      return "Windows can't safely start this CLI's .cmd launcher: point Settings > CLI workers at the CLI's .exe and press Test.";
    default:
      return `Starting the CLI failed (${code}): check it in Settings > CLI workers and press Test.`;
  }
}

/**
 * A task's failure reason in words, for the Runner's CLI worker codes (CW5, CW6, #238); any other reason is returned as
 * it is. The Runner writes each as `<code>: <sentence>` (the launch code as `process_launch_unproven:<code>`).
 */
export function cliTaskFailureText(reason: string | undefined): string | undefined {
  if (!reason) return reason;
  const rest = (code: string) => reason.slice(code.length).replace(/^:\s*/, "").trim();
  if (reason.startsWith(PROCESS_LAUNCH_UNPROVEN_PREFIX)) {
    return `The Runner could not start the CLI worker. ${cliLaunchFailureStep(rest(PROCESS_LAUNCH_UNPROVEN_PREFIX) || "unknown")}`;
  }
  if (reason.startsWith(`${CLI_STDIN_UNDELIVERED}:`) || reason === CLI_STDIN_UNDELIVERED) {
    const why = rest(CLI_STDIN_UNDELIVERED);
    return `The task never reached the CLI worker: the Runner could not finish writing its prompt${why ? ` (${why.replace(/\.$/, "")})` : ""}. Its programs were stopped and nothing was collected; the CLI's health is unchanged.`;
  }
  if (reason.startsWith(`${CLI_ATTEMPT_DEADLINE}:`)) {
    return `${rest(CLI_ATTEMPT_DEADLINE)} Nothing was collected. If the task needs longer, raise its time limit per attempt in Settings > CLI workers.`;
  }
  return reason;
}

/** Plain-language explanation of why a native Build is paused, or null when it is not paused. */
export function nativeBuildPauseDescription(
  projection: (Pick<NativeBuildProjection, "status" | "pauseReason"> &
    Partial<Pick<NativeBuildProjection, "verifierSelection" | "runtime" | "projectHandoff" | "runPolicy" | "tasks">>) | null | undefined,
  runState?: NativeRunProjection["state"]
): NativeBuildPauseDescription | null {
  if (!projection || projection.status !== "paused") return null;
  if (projectHandoffAppliesAutomatically(projection, runState)) {
    // Tunnel run: the headline said "Waiting for you: choose the handoff" for two minutes while the
    // card was (rightly) hidden and the runner applied the result itself.
    return {
      waitingForOwner: false,
      title: "Finishing: applying the result to your project",
      detail: "The Build finished. The runner is saving the handoff snapshot and then applies the result to your project; nothing is needed from you.",
    };
  }
  // Typed owner gates can hold a paused run without a pause reason; they take precedence.
  if (projection.verifierSelection?.status === "required") {
    return {
      waitingForOwner: true,
      title: "Waiting for you: choose a verifier",
      detail: projection.verifierSelection.reason === "plan_critique_no_independent_runtime"
        ? "The independent plan review did not finish. Pick the model that should review the plan."
        : "Pick an independent verifier below to continue.",
    };
  }
  if (projection.runtime?.architect.handoff) {
    return { waitingForOwner: true, title: "Waiting for you: choose the Architect", detail: "The Architect's model call failed. Pick a runtime below to continue." };
  }
  if (projection.projectHandoff?.status === "requested") {
    const defects = projectHandoffKnownDefectCount(projection.projectHandoff);
    if (defects > 0) {
      return {
        waitingForOwner: true,
        title: `Waiting for you: the Build finished with ${defects} known defect${defects === 1 ? "" : "s"}`,
        detail: "The Architect completed without repairing them, so the result was not applied. Ask for a repair first, or hand it off as it is.",
      };
    }
    return { waitingForOwner: true, title: "Waiting for you: choose the handoff", detail: "The Build finished. Choose how to hand the result to your project." };
  }
  const reason = projection.pauseReason?.reason ?? "";
  if (reason === "plan_start_required") {
    return {
      waitingForOwner: true,
      title: "Waiting for you: approve the plan",
      detail: "The Architect's plan passed its coverage review. Workers start only after you approve it.",
    };
  }
  if (reason === "planning_source_missing") {
    return {
      waitingForOwner: true,
      title: "Waiting for you: approve the specification",
      detail: "This Build plans only from an approved specification. Approve the exact document in Overview to let the Architect plan.",
    };
  }
  if (reason === "mandatory_check_tool_missing") {
    return {
      waitingForOwner: true,
      title: "Waiting for you: a mandatory check's tool is missing",
      detail: projection.pauseReason?.detail
        ?? "A check your aiboard-validation.json makes mandatory cannot run on this machine. Install its tool, then resume.",
    };
  }
  if (reason === "project_validation_config_invalid") {
    return {
      waitingForOwner: true,
      title: "Stopped: aiboard-validation.json cannot be read",
      detail: projection.pauseReason?.detail
        ?? "The project's aiboard-validation.json is malformed or could not be read, so this Build cannot plan. A malformed file needs a fix in the project and a new Build; a file the Runner could not read can pass on a resume.",
    };
  }
  if (reason === "verifier.selection_required") {
    return { waitingForOwner: true, title: "Waiting for you: choose a verifier", detail: "Pick an independent verifier below to continue." };
  }
  if (reason === "architect.handoff_required") {
    return { waitingForOwner: true, title: "Waiting for you: choose the Architect", detail: "The Architect's model call failed. Pick a runtime below to continue." };
  }
  if (reason === "project_handoff_required" || reason.startsWith("project_handoff")) {
    return { waitingForOwner: true, title: "Waiting for you: choose the handoff", detail: "The Build finished. Choose how to hand the result to your project." };
  }
  const taskName = (taskId: string): string => {
    const title = taskId ? projection.tasks?.[taskId]?.objective?.trim() : undefined;
    return title ? `"${title}"` : taskId ? `task ${taskId}` : "a task";
  };
  // CLI workers (CW5): the stop after a CLI's result was proven on the last Resume; the next one collects.
  if (reason.startsWith(CLI_COLLECT_PENDING_PREFIX)) {
    return {
      waitingForOwner: false,
      title: "Paused: a CLI worker's finished work is ready to collect",
      detail: `Its programs are now stopped; Resume collects what the CLI did on ${taskName(reason.slice(CLI_COLLECT_PENDING_PREFIX.length))}.`,
    };
  }
  // CLI workers (CW6, §3.6): a re-run's stop was unproven; the last Resume proved it, and the next one re-runs the
  // checks on the tree the CLI left. No CLI starts.
  if (reason.startsWith(CLI_RERUNS_PENDING_PREFIX)) {
    return {
      waitingForOwner: false,
      title: "Paused: the Runner's checks of a CLI worker's work are ready to run again",
      detail: `A program from the Runner's re-run of the checks on ${taskName(reason.slice(CLI_RERUNS_PENDING_PREFIX.length))} is now proven stopped. Resume restores the files the CLI left and runs those checks again; it does not start the CLI.`,
    };
  }
  // CLI workers (CW7, §3.9): the API worker before a CLI was not proven stopped; the last Resume proved it, and the
  // next one starts the CLI on the same attempt.
  if (reason.startsWith(WORKER_HANDOFF_STOP_PENDING_PREFIX)) {
    return {
      waitingForOwner: false,
      title: "Paused: a CLI worker is ready to take over a task",
      detail: `The worker that was on ${taskName(reason.slice(WORKER_HANDOFF_STOP_PENDING_PREFIX.length))} is now proven stopped. Resume starts the CLI worker it was handed to, on the same attempt.`,
    };
  }
  if (reason === "worker_cancelled") {
    return {
      waitingForOwner: false,
      title: "Paused: a worker was stopped before it finished",
      detail: "A worker's attempt was cancelled while it ran, so nothing it was doing was collected. Resume continues the Build, and the task runs again.",
    };
  }
  // CLI workers (CW5, §3.11 case 1): a launch the Runner can't start, after an earlier one in this run, pauses it.
  if (reason.startsWith(PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX)) {
    const code = reason.slice(PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX.length) || "unknown";
    return {
      waitingForOwner: false,
      title: "Paused: the Runner could not start a CLI worker again",
      detail: `${cliLaunchFailureStep(code)} Then press Resume, or take the CLI worker out of the crew.`,
    };
  }
  const stopPause = workerStopPause(reason);
  if (stopPause) {
    const task = taskName(stopPause.taskId);
    const failure = projection.pauseReason?.detail;
    const failed = failure ? `What failed: ${failure} ` : "";
    if (stopPause.kind === "unrecorded") {
      return {
        waitingForOwner: false,
        title: "Paused: restart the runner to retry a worker's stop",
        detail: `The whole Build is paused. A program the worker on ${task} started may still be running in its folder, and the runner could not save that, so the task keeps that folder and nothing else starts there. ${failed}Restart the runner, then press Resume: the restarted runner tries the stop again before the task runs.`,
      };
    }
    if (stopPause.kind === "outcome_unrecorded") {
      return {
        waitingForOwner: false,
        title: "Paused: a worker's result could not be saved",
        detail: `The whole Build is paused. The worker on ${task} has stopped, but the runner could not save how its attempt ended, so the task keeps its folder and nothing else starts there. ${failed}Resume tries to save it again.`,
      };
    }
    return {
      waitingForOwner: false,
      title: "Paused: a worker's processes could not be proven stopped",
      detail: `The whole Build is paused. A program the worker on ${task} started may still be running in its folder, so the task keeps that folder and nothing else starts there. ${failed}You can close any leftover program yourself. Resume tries the stop again; once it is proven, the Build goes on.`,
    };
  }
  if (reason === "coverage_reviewer_unavailable") {
    return {
      waitingForOwner: false,
      title: "Paused: the plan reviewer could not run",
      detail: "The coverage reviewer failed repeatedly (see Activity). Resume retries the review.",
    };
  }
  if (reason === "autonomous_pump_error") {
    const failure = projection.pauseReason?.detail;
    return {
      waitingForOwner: false,
      title: "Paused: the runner hit an error",
      detail: `${failure ? `${failure} ` : ""}Resume retries from the saved checkpoint.`,
    };
  }
  if (reason.startsWith("protocol_error")) {
    return {
      waitingForOwner: false,
      title: "Paused: the Architect broke the tool protocol",
      detail: "Nothing was executed. Resume lets the Architect see the error and retry.",
    };
  }
  if (reason === "budget_exhausted" || reason === "time_limit_reached") {
    return {
      waitingForOwner: false,
      title: reason === "budget_exhausted" ? "Paused: budget window used up" : "Paused: time limit reached",
      detail: "Resume starts a fresh budget window from the saved checkpoint.",
    };
  }
  if (reason.startsWith("cancelled:")) {
    const detail = reason.slice("cancelled:".length).trim().replace(/\.+$/, "");
    return {
      waitingForOwner: false,
      title: "Paused",
      detail: `${detail ? `${detail}. ` : ""}Resume continues from the saved checkpoint (task graph, files, and refs).`,
    };
  }
  const formattedReason = reason ? reason.replaceAll("_", " ").trim().replace(/\.+$/, "") : "";
  return {
    waitingForOwner: false,
    title: "Paused",
    detail: `${formattedReason ? `Reason: ${formattedReason}. ` : ""}Resume continues from the saved checkpoint (task graph, files, and refs).`,
  };
}

export function buildStopFallbackMessage(reason: BuildStopReason): string {
  if (reason === "blocked") {
    return "Build paused at its durable checkpoint after a recoverable blocker.";
  }
  if (reason === "user") {
    return "Build was interrupted or stopped before it could finish.";
  }
  if (reason === "completed") {
    return "Build completed and is awaiting its final handoff.";
  }
  return `Build stopped because the ${reason} guardrail was reached.`;
}

export function buildRunWorkflowStatus(input: {
  status: string;
  stopReason?: BuildStopReason | null;
  projectHandoffRequested?: boolean;
}): string {
  if (input.projectHandoffRequested) return "Awaiting project handoff";
  if (
    input.status === "completed" ||
    !input.stopReason ||
    input.stopReason === "completed"
  ) {
    return input.status;
  }
  return `${input.status} (${input.stopReason})`;
}

export function shouldShowBuildStopFallback(input: {
  stopReason: BuildStopReason | null | undefined;
  status: string;
  hasStopReport: boolean;
  hasArchitectHandoff: boolean;
  hasProjectHandoff: boolean;
}): boolean {
  return Boolean(
    input.stopReason &&
      input.status === "stopped" &&
      !input.hasStopReport &&
      !input.hasArchitectHandoff &&
      !input.hasProjectHandoff
  );
}

/**
 * The native Runner V2 is observed by its own durable attachment controller,
 * not the legacy in-tab streaming connection. Pausing must remain available
 * after refresh/reconnect even when the old stream is disconnected.
 */
export function shouldShowBuildPauseAction(input: {
  status: string;
  streamConnected: boolean;
  nativeRunId?: string | null;
  nativeRunnerConfigured: boolean;
  nativeStatus?: NativeBuildProjection["status"] | null;
  nativeRunState?: string | null;
}): boolean {
  if (!input.nativeRunId) {
    return input.streamConnected &&
      input.status !== "completed" &&
      input.status !== "failed" &&
      input.status !== "stopped";
  }
  if (!input.nativeRunnerConfigured) return false;
  if (
    input.nativeRunState === "paused" ||
    input.nativeRunState === "completed" ||
    input.nativeRunState === "failed" ||
    input.nativeRunState === "cancelled"
  ) {
    return false;
  }
  // Once loaded, the Runner's projection takes precedence over stale browser state.
  if (input.nativeStatus) return input.nativeStatus === "running";
  return input.status === "running";
}

export function shouldRestoreDurableBuildProjection(
  status: string
): boolean {
  return status !== "loading" && status !== "locked";
}

export interface NativeBuildTimelineMessage {
  id: string;
  round: number;
  ordinal: number;
  modelId: string;
  modelName: string;
  taskId?: string;
  taskTitle?: string;
  content: string;
  streaming?: boolean;
}

export interface NativeBuildTranscriptAttachment {
  runId: string;
  cursor: number;
  messages: NativeBuildTimelineMessage[];
}

export interface NativeBuildAttachmentViewMessage {
  id: string;
  round: number;
  ordinal?: number;
  modelId: string;
  modelName: string;
  taskId?: string;
  taskTitle?: string;
  content: string;
  streaming?: boolean;
}

export interface NativeBuildAttachmentViewFile {
  path: string;
  content: string;
}

export function nativeBuildAttachmentIdentityPatch(
  runId: string,
  updatedAt: string
): {
  nativeBuildRunId: string;
  nativeBuildRequestedAt: null;
  updatedAt: string;
} {
  return {
    nativeBuildRunId: runId,
    nativeBuildRequestedAt: null,
    updatedAt,
  };
}

export function selectNativeBuildAttachmentView(input: {
  authoritativeRunId: string | null | undefined;
  legacyMessages: readonly NativeBuildAttachmentViewMessage[];
  legacyFiles: readonly NativeBuildAttachmentViewFile[];
  nativeTranscript: NativeBuildTranscriptAttachment | null;
  nativeFiles: NativeBuildFileAttachment | null;
}): {
  messages: NativeBuildAttachmentViewMessage[];
  files: NativeBuildAttachmentViewFile[];
  nativeTranscript: NativeBuildTranscriptAttachment | null;
  nativeFiles: NativeBuildFileAttachment | null;
  nativeAttached: boolean;
} {
  const nativeTranscript = input.authoritativeRunId &&
    input.nativeTranscript?.runId === input.authoritativeRunId
    ? input.nativeTranscript
    : null;
  const nativeFiles = input.authoritativeRunId &&
    input.nativeFiles?.runId === input.authoritativeRunId
    ? input.nativeFiles
    : null;
  return {
    messages: [...(nativeTranscript?.messages ?? input.legacyMessages)],
    files: [...(nativeFiles?.snapshot.files ?? input.legacyFiles)],
    nativeTranscript,
    nativeFiles,
    nativeAttached: Boolean(nativeTranscript || nativeFiles),
  };
}

export function shouldShowLegacyBuildFileFallback(input: {
  hasNativeFiles: boolean;
  hasFinalResult: boolean;
  legacyFileCount: number;
  streamConnected: boolean;
}): boolean {
  return !input.hasNativeFiles && !input.hasFinalResult && input.legacyFileCount > 0;
}

export function reconcileNativeBuildTranscript(
  current: NativeBuildTranscriptAttachment | null,
  runId: string,
  page: NativeBuildTranscriptPage,
  projection: Pick<NativeBuildProjection, "runtime"> & Partial<Pick<NativeBuildProjection, "tasks">>,
  usage: Pick<NativeBuildUsageProjection, "models" | "reservations">
): NativeBuildTranscriptAttachment {
  const retained = current?.runId === runId ? current.messages : [];
  const byId = new Map(retained.map((message) => [message.id, message]));
  for (const turn of page.turns) {
    if (
      !["architect", "worker", "subagent", "verifier"].includes(turn.actor.role) ||
      !turn.text.trim()
    ) continue;
    const identity = nativeActorModelIdentity(turn.actor, turn.sessionId, projection, usage, turn.occurredAt);
    const actorName = turn.actor.role === "architect"
      ? "Architect"
      : `${capitalize(turn.actor.role)} ${turn.actor.id}`;
    byId.set(turn.id, {
      id: turn.id,
      round: turn.sequence,
      ordinal: turn.ordinal,
      modelId: identity?.runtimeId ?? `native:${turn.actor.role}:${turn.actor.id}`,
      modelName: identity ? `${actorName} · ${identity.modelName}` : `${actorName} · Model unavailable`,
      ...(identity?.taskId ? { taskId: identity.taskId } : {}),
      ...(identity?.taskTitle ? { taskTitle: identity.taskTitle } : {}),
      content: turn.text,
    });
  }
  return {
    runId,
    cursor: Math.max(current?.runId === runId ? current.cursor : 0, page.cursor),
    messages: [...byId.values()].sort(compareNativeBuildTimelineMessages),
  };
}

function compareNativeBuildTimelineMessages(
  left: NativeBuildTimelineMessage,
  right: NativeBuildTimelineMessage
): number {
  return left.round - right.round ||
    left.ordinal - right.ordinal ||
    compareCodeUnits(left.id, right.id);
}

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Resolve the actual model used by a session. Worker actor IDs are NOT keys
 * in workerAssignments (whose keys are taskId:attempt). Model reservations
 * are session-attributed and remain available after worker failover.
 */
export function nativeActorModelIdentity(
  actor: { role: "architect" | "worker" | "subagent" | "verifier"; id: string },
  sessionId: string,
  projection: (Pick<NativeBuildProjection, "runtime"> &
    Partial<Pick<NativeBuildProjection, "tasks">>) | null | undefined,
  usage: Pick<NativeBuildUsageProjection, "models" | "reservations"> | null | undefined,
  occurredAt?: string
): { runtimeId: string; modelName: string; taskId?: string; taskTitle?: string } | null {
  const calls = Object.values(usage?.reservations ?? {})
    .filter((reservation) => reservation.kind === "model" &&
      reservation.attribution?.sessionId === sessionId &&
      reservation.attribution.role === actor.role)
    .sort((left, right) => {
      const prefix = `model:${sessionId}:`;
      const a = Number(left.reservationId.slice(prefix.length));
      const b = Number(right.reservationId.slice(prefix.length));
      return a - b;
    });
  // Checkpoint timestamps identify the model that finished before this
  // turn. On a fresh/live call (no timestamp), use the newest reservation.
  const completed = occurredAt
    ? calls.filter((call) => call.settledAt && call.settledAt <= occurredAt)
    : calls;
  const attributed = completed.at(-1)?.attribution ??
    (new Set(calls.map((call) => call.attribution?.runtimeId)).size === 1
      ? calls.at(-1)?.attribution
      : undefined);

  const assignments = Object.entries(projection?.runtime.workerAssignments ?? {});
  const assignmentEntry = assignments.find(([, value]) => value.sessionId === sessionId) ??
    assignments.find(([key]) => actor.id === key || actor.id.startsWith(`${key}:`));
  const assignment = assignmentEntry?.[1];
  // Subagents may inherit a worker's runtime without a direct assignment.
  const parentEntry = actor.role === "subagent"
    ? assignments.find(([key]) => actor.id.startsWith(`${key}:`))
    : undefined;
  const parent = parentEntry?.[1];
  const runtimeId = attributed?.runtimeId ??
    (actor.role === "architect" ? projection?.runtime.architect.runtimeId
      : actor.role === "verifier" ? actor.id
      : assignment?.runtimeId ?? parent?.runtimeId ??
        (actor.role === "subagent" ? projection?.runtime.architect.runtimeId : undefined));
  if (!runtimeId) return null;
  const catalog = usage?.models?.find((model) => model.runtimeId === runtimeId);
  // Use the provider and full model identifier, not a possibly-ambiguous
  // display alias. Different providers can expose identical model names.
  const providerId = attributed?.providerId ?? catalog?.providerId;
  const modelId = attributed?.modelId ?? catalog?.modelId;
  const modelName = providerId && modelId
    ? `${providerId} / ${modelId}`
    : catalog?.displayName ?? modelId ?? runtimeId;
  const selectedEntry = assignmentEntry ?? parentEntry;
  const key = selectedEntry?.[0];
  const taskIdFromAssignment = selectedEntry?.[1].taskId ??
    (key && key.lastIndexOf(":") > 0 ? key.slice(0, key.lastIndexOf(":")) : undefined);
  const taskId = actor.role === "worker" || actor.role === "subagent"
    ? attributed?.taskId ?? taskIdFromAssignment
    : undefined;
  const taskTitle = taskId ? projection?.tasks?.[taskId]?.objective : undefined;
  return {
    runtimeId,
    modelName,
    ...(taskId ? { taskId } : {}),
    ...(taskTitle ? { taskTitle } : {}),
  };
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0].toUpperCase()}${value.slice(1)}`;
}

export interface NativeBuildPollState {
  observedActive: boolean;
  terminalRefreshScheduled: boolean;
}

export function createNativeBuildAttachmentRefresh<TSnapshot extends object>(options: {
  savedRunId: string;
  resolveRunId: (savedRunId: string) => Promise<string>;
  load: (runId: string) => Promise<TSnapshot>;
}): () => Promise<TSnapshot & { runId: string }> {
  let savedRunId = options.savedRunId;
  return async () => {
    const runId = await options.resolveRunId(savedRunId);
    const snapshot = await options.load(runId);
    savedRunId = runId;
    return { ...snapshot, runId };
  };
}

export interface NativeBuildFileAttachment {
  runId: string;
  key: string;
  snapshot: NativeBuildFileSnapshot;
}

export function reconcileNativeBuildFiles(
  current: NativeBuildFileAttachment | null,
  runId: string,
  snapshot: NativeBuildFileSnapshot
): NativeBuildFileAttachment {
  const key = `${runId}:${snapshot.source}:${snapshot.revision}`;
  return current?.key === key
    ? current
    : { runId, key, snapshot };
}

export interface NativeBuildFileIdentity {
  source: NativeBuildFileSnapshot["source"];
  revision: string;
}

export function nativeBuildFileIdentity(
  projection: Pick<
    NativeBuildProjection,
    "tasks" | "projectHandoff" | "integrationRevision"
  >
): NativeBuildFileIdentity | undefined {
  const handoff = projection.projectHandoff;
  if (handoff?.appliedToProject && handoff.projectRevision) {
    return { source: "project", revision: handoff.projectRevision };
  }
  if (handoff?.integrationRevision) {
    return { source: "integration", revision: handoff.integrationRevision };
  }
  if (projection.integrationRevision) {
    return { source: "integration", revision: projection.integrationRevision };
  }
  const revision = Object.values(projection.tasks)
    .map((task) => task.integrationRevision)
    .filter((candidate): candidate is string => Boolean(candidate))
    .at(-1);
  return revision ? { source: "integration", revision } : undefined;
}

export function createNativeBuildFileLoader(options: {
  load: (
    runId: string,
    identity?: NativeBuildFileIdentity
  ) => Promise<NativeBuildFileSnapshot>;
}): {
  load: (
    runId: string,
    identity?: NativeBuildFileIdentity
  ) => Promise<NativeBuildFileSnapshot>;
  /** The cached snapshot for this run/identity, without fetching. */
  peek: (
    runId: string,
    identity?: NativeBuildFileIdentity
  ) => NativeBuildFileSnapshot | undefined;
} {
  // Kept under the key that was asked for as well as the snapshot's own: the runner answers with its
  // current revision, and when that differed from the projection's, every 2 s poll missed the cache
  // and re-read the whole repository for hours (tunnel run).
  let cached: { keys: readonly string[]; snapshot: NativeBuildFileSnapshot } | undefined;
  // A file snapshot can take many seconds on a large repository; concurrent polls share one fetch.
  const inFlight = new Map<string, Promise<NativeBuildFileSnapshot>>();
  const keyFor = (runId: string, identity?: NativeBuildFileIdentity) => identity
    ? `${runId}:${identity.source}:${identity.revision}`
    : undefined;
  const hit = (runId: string, requestedKey: string | undefined) =>
    cached && (requestedKey ? cached.keys.includes(requestedKey) : cached.keys.some((key) => key.startsWith(`${runId}:`)))
      ? cached.snapshot
      : undefined;
  return {
    peek: (runId, identity) => hit(runId, keyFor(runId, identity)),
    load: async (runId, identity) => {
      const requestedKey = keyFor(runId, identity);
      const cachedSnapshot = hit(runId, requestedKey);
      if (cachedSnapshot) return cachedSnapshot;
      const flightKey = requestedKey ?? `${runId}:*`;
      const pending = inFlight.get(flightKey);
      if (pending) return await pending;
      const request = options.load(runId, identity).then((snapshot) => {
        const snapshotKey = `${runId}:${snapshot.source}:${snapshot.revision}`;
        cached = {
          keys: requestedKey && requestedKey !== snapshotKey ? [snapshotKey, requestedKey] : [snapshotKey],
          snapshot,
        };
        return snapshot;
      }).finally(() => inFlight.delete(flightKey));
      inFlight.set(flightKey, request);
      return await request;
    },
  };
}

export function nextNativeBuildPoll(
  state: NativeBuildPollState,
  runState: NativeRunProjection["state"]
): { state: NativeBuildPollState; action: "poll" | "terminal_refresh" | "stop" } {
  if (runState === "paused") return { state, action: "stop" };
  if (["created", "running", "stopping"].includes(runState)) {
    return {
      state: { observedActive: true, terminalRefreshScheduled: false },
      action: "poll",
    };
  }
  if (state.observedActive && !state.terminalRefreshScheduled) {
    return {
      state: { ...state, terminalRefreshScheduled: true },
      action: "terminal_refresh",
    };
  }
  return { state, action: "stop" };
}

export function createNativeBuildAttachmentPoller<
  TSnapshot extends { runState: NativeRunProjection["state"] },
>(options: {
  refresh: () => Promise<TSnapshot>;
  apply: (snapshot: TSnapshot) => void;
  schedule: (callback: () => Promise<void>, delayMs: number) => unknown;
  cancelScheduled: (handle: unknown) => void;
  intervalMs: number;
  onError?: (error: unknown) => void;
}): { start: () => Promise<void>; cancel: () => void } {
  let cancelled = false;
  let scheduled: unknown;
  let pollState: NativeBuildPollState = {
    observedActive: false,
    terminalRefreshScheduled: false,
  };

  const schedule = (delayMs: number) => {
    if (cancelled) return;
    scheduled = options.schedule(run, delayMs);
  };
  const run = async (): Promise<void> => {
    scheduled = undefined;
    try {
      const snapshot = await options.refresh();
      if (cancelled) return;
      options.apply(snapshot);
      const next = nextNativeBuildPoll(pollState, snapshot.runState);
      pollState = next.state;
      if (next.action === "poll") schedule(options.intervalMs);
      if (next.action === "terminal_refresh") schedule(0);
    } catch (error) {
      if (cancelled) return;
      options.onError?.(error);
      schedule(options.intervalMs);
    }
  };

  return {
    start: run,
    cancel: () => {
      cancelled = true;
      if (scheduled !== undefined) options.cancelScheduled(scheduled);
    },
  };
}

export function createNativeBuildAttachmentController<
  TSnapshot extends { runState: NativeRunProjection["state"] },
>(options: {
  initialSavedRunId: string;
  resolveRunId: (savedRunId: string) => Promise<string>;
  load: (runId: string) => Promise<TSnapshot>;
  apply: (snapshot: TSnapshot & { runId: string }) => void;
  schedule: (callback: () => Promise<void>, delayMs: number) => unknown;
  cancelScheduled: (handle: unknown) => void;
  intervalMs: number;
  onError?: (error: unknown) => void;
  /**
   * Cheap change detector for a settled (paused/terminal) run, e.g. `${state}:${lastSequence}` from
   * the run record. When it changes — a resume from another tab, the API, or runner recovery — the
   * controller reloads instead of showing the stale paused snapshot until a manual refresh.
   */
  probe?: (runId: string) => Promise<string>;
}): { start: () => Promise<void>; wake: () => void; cancel: () => void } {
  let cancelled = false;
  let scheduled: unknown;
  let savedRunId = options.initialSavedRunId;
  let observedRunId: string | undefined;
  let observedState: NativeRunProjection["state"] | undefined;
  let observedProbe: string | undefined;
  let generation = 0;

  const schedule = (delayMs = options.intervalMs) => {
    if (cancelled) return;
    scheduled = options.schedule(run, delayMs);
  };
  const run = async (): Promise<void> => {
    const runGeneration = generation;
    scheduled = undefined;
    try {
      const runId = await options.resolveRunId(savedRunId);
      if (cancelled || runGeneration !== generation) return;
      const settled = observedState !== undefined &&
        !["created", "running", "stopping"].includes(observedState);
      if (settled && observedRunId === runId) {
        const probed = options.probe ? await options.probe(runId) : undefined;
        if (cancelled || runGeneration !== generation) return;
        if (probed === undefined || probed === observedProbe) {
          schedule();
          return;
        }
      }
      const snapshot = await options.load(runId);
      if (cancelled || runGeneration !== generation) return;
      savedRunId = runId;
      observedRunId = runId;
      observedState = snapshot.runState;
      options.apply({ ...snapshot, runId });
      const nowSettled = !["created", "running", "stopping"].includes(snapshot.runState);
      observedProbe = nowSettled && options.probe ? await options.probe(runId) : undefined;
      if (cancelled || runGeneration !== generation) return;
      schedule();
    } catch (error) {
      if (cancelled || runGeneration !== generation) return;
      options.onError?.(error);
      schedule();
    }
  };

  return {
    start: run,
    wake: () => {
      if (cancelled) return;
      generation += 1;
      observedState = undefined;
      if (scheduled !== undefined) options.cancelScheduled(scheduled);
      schedule(0);
    },
    cancel: () => {
      cancelled = true;
      generation += 1;
      if (scheduled !== undefined) options.cancelScheduled(scheduled);
    },
  };
}

/**
 * Whether a session has a model or tool call open right now. A session's "active" status only means
 * it was never closed: abandoned delivery reviews and a waiting Architect stayed "active" for days,
 * and the transcript listed them all as "Working…" (tunnel run: four idle verifiers). The ledger
 * opens `active:model:<session>:<n>` / `active:tool:<session>:<call>` and closes it with a duration.
 */
export function nativeSessionIsWorking(
  budget: Pick<NativeBuildUsageProjection, "activeSegments"> | null | undefined,
  sessionId: string,
): boolean {
  return Object.entries(budget?.activeSegments ?? {}).some(([segmentId, segment]) => {
    if ((segment as { durationMs?: unknown } | null)?.durationMs !== undefined) return false;
    for (const kind of ["model", "tool"]) {
      const prefix = `active:${kind}:${sessionId}:`;
      if (segmentId.startsWith(prefix) && !segmentId.slice(prefix.length).includes(":")) return true;
    }
    return false;
  });
}

/**
 * The cooldown that keeps the runner from using a verifier candidate. The runner offers every
 * candidate but its router skips a provider still cooling down, so choosing one only brought the
 * same card back (tunnel run: both ChatGPT models were offered right after a usage limit).
 */
export function verifierCandidateCooldown(
  projection: Pick<NativeBuildProjection, "runtime"> | null,
  runtimeId: string,
  now: number,
): { until: number; failureKind?: string } | null {
  const health = projection?.runtime.providerHealth[parseModelId(runtimeId).providerId] as
    | { status?: unknown; cooldownUntil?: unknown; failureKind?: unknown }
    | undefined;
  if (health?.status !== "cooldown" || typeof health.cooldownUntil !== "number") return null;
  if (health.cooldownUntil <= now) return null;
  return {
    until: health.cooldownUntil,
    ...(typeof health.failureKind === "string" ? { failureKind: health.failureKind } : {}),
  };
}

export function durableBuildHandoffPanels(
  projection: NativeBuildProjection,
  runState?: NativeRunProjection["state"]
): {
  architect: { requiredSequence?: number; reason: string; candidateRuntimeIds: string[] } | null;
  verifier: {
    requiredSequence?: number;
    reason: string;
    requiredCapabilities: string[];
    candidateRuntimeIds: string[];
  } | null;
  project: {
    summary: string;
    options: NativeProjectHandoffChoice[];
    knownDefects?: NativeProjectHandoffKnownDefect[];
    verificationKnownDefects?: NativeVerificationKnownDefect[];
    /** VF8: how many checks passed and what was not verified. */
    verification?: BuildVerificationSummary;
  } | null;
} {
  const projectHandoff = projection.projectHandoff;
  if (projectHandoff?.status === "requested") {
    if (projectHandoffAppliesAutomatically(projection, runState)) {
      return { architect: null, verifier: null, project: null };
    }
    return {
      architect: null,
      verifier: null,
      project: {
        summary: projectHandoff.summary,
        options: [...projectHandoff.options],
        ...(projectHandoff.knownDefects?.length ? { knownDefects: projectHandoff.knownDefects.map((defect) => ({ ...defect })) } : {}),
        ...(projectHandoff.verificationKnownDefects?.length
          ? { verificationKnownDefects: projectHandoff.verificationKnownDefects.map((defect) => ({ ...defect })) }
          : {}),
        ...verificationSummaryField(projection),
      },
    };
  }
  const verifierSelection = projection.verifierSelection;
  if (verifierSelection?.status === "required") {
    return {
      architect: null,
      verifier: {
        requiredSequence: verifierSelection.requiredSequence,
        reason: verifierSelection.reason,
        requiredCapabilities: [...verifierSelection.requiredCapabilities],
        candidateRuntimeIds: [...verifierSelection.candidateRuntimeIds],
      },
      project: null,
    };
  }
  const architectHandoff = projection.runtime.architect.handoff;
  return {
    architect: architectHandoff
      ? {
          requiredSequence: architectHandoff.requiredSequence,
          reason: architectHandoff.reason,
          candidateRuntimeIds: [...architectHandoff.candidateRuntimeIds],
        }
      : null,
    verifier: null,
    project: null,
  };
}

export function nativeBuildTaskStatus(
  status: string,
  verification?: {
    kind?: string;
    generation?: {
      categories: Array<{ status: string }>;
      cleanup: { status: string };
      review: { status: string };
      repairs: Array<{ status: string }>;
    };
  },
): "planned" | "in_progress" | "review" | "fixing" | "done" | "failed" {
  if (verification?.kind === "final_verification" && verification.generation) {
    const generation = verification.generation;
    if (generation.repairs.length > 0 || generation.review.status === "repair_required") return "fixing";
    if (generation.categories.some((category) => category.status === "failed") || generation.cleanup.status === "failed") return "failed";
    if (generation.review.status === "approved") return "done";
    if (generation.cleanup.status === "succeeded" || generation.review.status === "requested") return "review";
    return "in_progress";
  }
  if (status === "planned") return "planned";
  if (["assigned", "running", "waiting_guidance"].includes(status)) {
    return "in_progress";
  }
  if (["submitted", "architect_review", "approved", "integrating"].includes(status)) {
    return "review";
  }
  if (["rejected", "integration_resolution"].includes(status)) return "fixing";
  if (["integrated", "cancelled"].includes(status)) return "done";
  return "failed";
}

/**
 * The runner lists verifier candidates in crew order, the Architect's model first. Tunnel run: the
 * owner had set Gemini as the verifier in Settings, but the card offered gpt-6.1-sol first with
 * nothing marking Gemini, and the Architect's model was picked. The configured verifier leads.
 */
export function orderVerifierCandidates(
  candidates: readonly string[],
  configured: string | null | undefined
): string[] {
  return configured && candidates.includes(configured)
    ? [configured, ...candidates.filter((runtimeId) => runtimeId !== configured)]
    : [...candidates];
}

type NativeBuildTask = NativeBuildProjection["tasks"][string];

/** One row of a final verification as the owner reads it, from either contract. */
export interface FinalVerificationCheckRow {
  key: string;
  label: string;
  status: "pending" | "passed" | "failed" | "not_applicable" | "not_run";
  issues: string[];
  rationale?: string;
  notRun?: NativeVerificationNotRun;
  /** VF8: a failed non-mandatory check the Build went on without, at the repair limit. */
  knownDefect?: { reason: string };
}

const FINAL_VERIFICATION_CATEGORY_LABELS: Record<string, string> = {
  build: "Build", tests: "Tests", runtime_smoke: "Runtime", browser: "Browser",
};

/**
 * VF3: a v2 run lists the Architect's checks by id and label; a run started before VF3 keeps the
 * four categories. A check the Runner did not run is `not_run`, never `failed`.
 */
export function finalVerificationCheckRows(
  generation: Pick<NativeFinalVerificationGenerationObservability, "generationId" | "categories" | "checks">,
): FinalVerificationCheckRow[] {
  if (generation.checks) {
    return generation.checks.map((check) => ({
      key: `${generation.generationId}:${check.checkId}`,
      label: check.label,
      status: check.status,
      issues: [...check.issues],
      ...(check.notRun ? { notRun: check.notRun } : {}),
      ...(check.knownDefect ? { knownDefect: { ...check.knownDefect } } : {}),
    }));
  }
  return generation.categories.map((category) => ({
    key: `${generation.generationId}:${category.category}`,
    label: FINAL_VERIFICATION_CATEGORY_LABELS[category.category] ?? category.category,
    status: category.notRun ? "not_run" : category.status,
    issues: [...category.issues],
    ...(category.rationale !== undefined ? { rationale: category.rationale } : {}),
    ...(category.notRun ? { notRun: category.notRun } : {}),
  }));
}

/** VF8: what a check at its repair limit tells the owner, from either source the Runner records. */
export function finalVerificationKnownDefectText(knownDefect: { reason: string }): string {
  const review = /^the Architect's review still asks for a repair at the repair limit: /;
  if (review.test(knownDefect.reason)) {
    return `Known defect: the Architect's review still asked for a repair of this check after its repairs (${knownDefect.reason.replace(review, "")}), so the Build went on without it.`;
  }
  return `Known defect: this check still failed after its repairs (${knownDefect.reason.replace(/^still failing at the repair limit: /, "")}), so the Build went on without it.`;
}

/**
 * VF8: the Runner's Not verified items (the handoff snapshot's section) as the owner reads them,
 * in the Runner's order.
 */
export function notVerifiedItemsSummary(items: readonly NativeNotVerifiedItem[]): BuildVerificationSummary["notVerified"] {
  return items.map((item, index) => ({
    key: `not-verified:${item.kind}:${item.key ?? item.subject}:${index}`,
    label: item.subject ? item.subject[0].toUpperCase() + item.subject.slice(1) : item.subject,
    reason: item.kind === "not_run"
      ? `Not run: ${item.detail}`
      : item.kind === "skipped"
        ? `Skipped: ${item.detail}`
        : item.kind === "known_defect"
          ? finalVerificationKnownDefectText({ reason: item.detail })
          : item.kind === "override"
            ? `Accepted on the Architect's judgement without Runner evidence: ${item.detail}`
            : "Left for you to check: the Architect could not verify this.",
  }));
}

/** VF8: how many final-verification checks passed, and each thing the Build did not verify. */
export interface BuildVerificationSummary {
  /** The checks the plan ran (v2) or required (v1); skipped and not-applicable ones are not counted. */
  total: number;
  passed: number;
  notVerified: Array<{ key: string; label: string; reason: string }>;
}

/**
 * VF8: the summary from the rows Run details shows: every not-run, skipped or not-applicable check
 * and every known defect, each once, plus the Architect's leftToVerify items.
 */
export function finalVerificationRowsSummary(
  rows: readonly FinalVerificationCheckRow[],
  leftToVerify: readonly string[] = [],
  /** The Runner's list (the snapshot's section); when given it is the list shown. Older Runners send none. */
  runnerItems?: readonly NativeNotVerifiedItem[],
): BuildVerificationSummary {
  const counted = rows.filter((row) => row.status !== "not_applicable" && row.notRun?.reason !== "skipped");
  if (runnerItems) {
    return { total: counted.length, passed: counted.filter((row) => row.status === "passed").length, notVerified: notVerifiedItemsSummary(runnerItems) };
  }
  const notVerified: BuildVerificationSummary["notVerified"] = [];
  for (const row of rows) {
    if (row.status === "not_run") {
      notVerified.push({ key: row.key, label: row.label, reason: finalVerificationNotRunText(row.notRun) });
    } else if (row.status === "not_applicable") {
      notVerified.push({ key: row.key, label: row.label, reason: `Not applicable: ${row.rationale ?? "no reason recorded"}` });
    } else if (row.knownDefect) {
      notVerified.push({ key: row.key, label: row.label, reason: finalVerificationKnownDefectText(row.knownDefect) });
    }
  }
  for (const [index, item] of leftToVerify.entries()) {
    notVerified.push({ key: `left-to-verify:${index}`, label: item, reason: "Left for you to check: the Architect could not verify this." });
  }
  return { total: counted.length, passed: counted.filter((row) => row.status === "passed").length, notVerified };
}

/**
 * VF8: the summary for the Build's final card, from the durable projection: the current
 * generation's checks (either contract), its known defects, the reviews that accepted a criterion
 * on an Architect override without Runner evidence, and the handoff's leftToVerify items.
 */
export function buildVerificationSummary(
  projection: Partial<Pick<NativeBuildProjection, "finalVerification" | "projectHandoff" | "reviews">>,
): BuildVerificationSummary | undefined {
  const current = projection.finalVerification?.current;
  if (!current) return undefined;
  const completed = current.completedChecks ?? [];
  const known = new Map((current.knownDefects ?? []).map((defect) => [defect.checkId, defect]));
  const rows: FinalVerificationCheckRow[] = [];
  if (current.plan.version === 2) {
    for (const planned of current.plan.checks) {
      const check = completed.find((candidate) => candidate.checkId === planned.id);
      const defect = known.get(planned.id);
      rows.push({
        key: `${current.generationId}:${planned.id}`,
        label: planned.label,
        status: !check ? "pending" : check.outcome ?? (check.notRun ? "not_run" : check.green ? "passed" : "failed"),
        issues: [...(check?.issues ?? [])],
        ...(check?.notRun ? { notRun: check.notRun } : {}),
        ...(defect ? { knownDefect: { reason: defect.reason } } : {}),
      });
    }
    const suggestions = new Map((current.executionProfile?.verification?.suggestions ?? []).map((check) => [check.id, check.label]));
    for (const skipped of current.plan.skipped) {
      rows.push({
        key: `${current.generationId}:${skipped.checkId}`,
        label: suggestions.get(skipped.checkId) ?? skipped.checkId,
        status: "not_run",
        issues: [],
        notRun: { reason: "skipped", detail: skipped.reason },
      });
    }
  } else {
    for (const planned of current.plan.checks) {
      const check = completed.find((candidate) => candidate.category === planned.category);
      rows.push({
        key: `${current.generationId}:${planned.category}`,
        label: FINAL_VERIFICATION_CATEGORY_LABELS[planned.category] ?? planned.category,
        status: planned.status === "not_applicable"
          ? "not_applicable"
          : !check ? "pending" : check.notRun ? "not_run" : check.green ? "passed" : "failed",
        issues: [...(check?.issues ?? [])],
        ...(planned.rationale !== undefined ? { rationale: planned.rationale } : {}),
        ...(check?.notRun ? { notRun: check.notRun } : {}),
      });
    }
  }
  const runnerItems = projection.projectHandoff?.notVerified;
  const summary = finalVerificationRowsSummary(rows, projection.projectHandoff?.leftToVerify ?? [], runnerItems);
  // A Runner that lists Not verified items already lists the overrides.
  if (runnerItems) return summary;
  for (const [taskId, review] of Object.entries(projection.reviews ?? {})) {
    if (review.status !== "approved") continue;
    for (const verdict of review.criterionVerdicts ?? []) {
      if (verdict.verdict !== "satisfied" || verdict.overrideReason === undefined) continue;
      summary.notVerified.push({
        key: `override:${taskId}:${verdict.criterionId}`,
        label: `Task ${taskId}, criterion ${verdict.criterionId}`,
        reason: `Accepted on the Architect's judgement without Runner evidence: ${verdict.overrideReason}`,
      });
    }
  }
  return summary;
}

function verificationSummaryField(
  projection: Partial<Pick<NativeBuildProjection, "finalVerification" | "projectHandoff" | "reviews">>,
): { verification?: BuildVerificationSummary } {
  const verification = buildVerificationSummary(projection);
  return verification ? { verification } : {};
}

/** What a not-run check tells the owner: the missing tool, or the Architect's reason to skip it. */
export function finalVerificationNotRunText(notRun: NativeVerificationNotRun | undefined): string {
  if (!notRun) return "Not run.";
  return notRun.reason === "tool_missing"
    ? `Not run: ${notRun.tool} is not installed on this machine, so this was not verified.`
    : `Skipped: ${notRun.detail}`;
}

/** What nativeBuildTaskStatus needs to know about a final-verification task's generation. */
export function nativeTaskVerificationState(
  projection: Pick<NativeBuildProjection, "finalVerification" | "tasks">,
  task: NativeBuildTask
): NonNullable<Parameters<typeof nativeBuildTaskStatus>[1]> {
  if (task.kind !== "final_verification") return { kind: task.kind };
  const current = projection.finalVerification?.current;
  return {
    kind: task.kind,
    ...(current && current.taskId === task.id ? { generation: {
      // A check the Runner did not run (its tool is missing, or the plan skipped it) is not a failure,
      // and neither is a known defect (VF8): the Build went on without it.
      categories: (current.completedChecks ?? []).map((check) => ({
        status: check.checkId !== undefined && current.knownDefects?.some((defect) => defect.checkId === check.checkId)
          ? "known_defect"
          : check.outcome ?? (check.notRun ? "not_run" : check.green ? "passed" : "failed"),
      })),
      cleanup: { status: current.cleanup?.status ?? "pending" },
      // VF8: a review that asks only for repairs of known defects at the limit counts as approval.
      review: { status: reviewAcceptedWithKnownDefects(current) ? "approved" : current.review?.status ?? "pending" },
      repairs: (current.repairTaskIds ?? []).map((taskId) => ({ status: projection.tasks[taskId]?.status ?? "missing" })),
    } } : {}),
  };
}

/**
 * VF8: the review is repair_required, but every check it sends to repair is a known defect the
 * review recorded at the repair limit, so the Build finishes without them (the kernel's
 * `finalVerificationReviewAccepted`).
 */
export function reviewAcceptedWithKnownDefects(
  current: Pick<NonNullable<NonNullable<NativeBuildProjection["finalVerification"]>["current"]>, "review" | "knownDefects">,
): boolean {
  const review = current.review;
  if (review?.status !== "repair_required" || !review.decision) return false;
  const failed = [...new Set([
    ...(review.decision.failedCheckIds ?? []),
    ...(review.decision.checkReviews ?? []).filter((check) => check.verdict === "repair_required").map((check) => check.checkId),
  ])];
  const fromReview = new Set((current.knownDefects ?? []).filter((defect) => defect.source === "review").map((defect) => defect.checkId));
  return failed.length > 0 && failed.every((checkId) => fromReview.has(checkId));
}

/**
 * A task the runner retired without doing it: a cancelled task, or the task of a final-verification
 * generation that a later generation replaced. Tunnel run: a cancelled split task read "Done" and a
 * superseded verification read "Queued" on a completed Build.
 */
export function nativeTaskRetirement(
  projection: Pick<NativeBuildProjection, "finalVerification">,
  task: Pick<NativeBuildTask, "id" | "kind" | "status">
): "cancelled" | "superseded" | undefined {
  if (task.status === "cancelled") return "cancelled";
  if (task.kind !== "final_verification") return undefined;
  const verification = projection.finalVerification;
  return verification?.current?.taskId !== task.id &&
    verification?.history.some((generation) => generation.taskId === task.id)
    ? "superseded"
    : undefined;
}

export function nativeBuildDiscussionStatus(
  projection: Pick<NativeBuildProjection, "status">
): DiscussionStatus {
  return projection.status === "paused" ? "stopped" : projection.status;
}

export function nativeBuildUsageWindow(
  projection: NativeBuildUsageProjection,
  startedAt: string,
  pricingForModel?: (id: string) => ModelPricing | null,
): BuildUsageWindow {
  const usage = projection.effective;
  const estimatedUsd = usage.estimatedCostMicros / 1_000_000;
  const models = mapNativeBuildUsageModels(projection, pricingForModel);
  return {
    startedAt,
    elapsedMs: usage.activeMs,
    estimatedUsd,
    unknownPricedModelIds: [...new Set(
      models.filter(hasUnpricedContributingNativeUsage).map((model) => model.modelId)
    )].sort(),
    models,
  };
}

export function nativeBuildRunPolicy(
  projection: Pick<NativeBuildProjection, "runPolicy">,
  fallback: BuildRunPolicy
): BuildRunPolicy {
  return projection.runPolicy ?? fallback;
}

export interface NativeBuildPolicyEvent {
  type: "native_build_policy";
  policy: BuildRunPolicy;
}

export function nativeBuildPolicyChange(
  current: BuildRunPolicy,
  projection: Pick<NativeBuildProjection, "runPolicy">
): NativeBuildPolicyEvent | null {
  const policy = nativeBuildRunPolicy(projection, current);
  return policy === current ? null : { type: "native_build_policy", policy };
}

export function createNativeBuildPolicySynchronizer(
  initial: BuildRunPolicy,
  onChange: (event: NativeBuildPolicyEvent) => void
): (projection: Pick<NativeBuildProjection, "runPolicy">) => void {
  let current = initial;
  return (projection) => {
    const change = nativeBuildPolicyChange(current, projection);
    if (!change) return;
    current = change.policy;
    onChange(change);
  };
}

export function applyNativeBuildPolicyEvent(
  discussion: Discussion,
  event: NativeBuildPolicyEvent
): Discussion {
  return discussion.buildRunPolicy === event.policy
    ? discussion
    : { ...discussion, buildRunPolicy: event.policy };
}

export function nativeBuildRestorationPolicyPatch(
  discussion: Pick<Discussion, "buildRunPolicy">,
  projection: Pick<NativeBuildProjection, "runPolicy">
): Pick<Discussion, "buildRunPolicy"> | Record<string, never> {
  const policy = nativeBuildRunPolicy(
    projection,
    discussion.buildRunPolicy ?? "finish"
  );
  return discussion.buildRunPolicy === policy ? {} : { buildRunPolicy: policy };
}

function hasUnpricedContributingNativeUsage(
  model: BuildUsageWindow["models"][number]
): boolean {
  if (
    model.usageOrigin !== "native" ||
    model.priced ||
    model.costBasis === "account_not_metered"
  ) return false;
  return (
    model.calls > 0 ||
    model.inputTokens > 0 ||
    (model.cachedInputTokens ?? 0) > 0 ||
    (model.cacheWriteInputTokens ?? 0) > 0 ||
    model.outputTokens > 0 ||
    model.totalTokens > 0
  );
}
