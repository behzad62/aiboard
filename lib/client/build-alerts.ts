import type { DiagnosticEntry } from "@/components/DiscussionDiagnostics";
import type { BuildAlert } from "@/components/build/BuildEventCenter";
import { alertsFromDiagnostics } from "@/components/build/BuildEventCenter";
import type {
  NativeBuildEvent,
  NativeBuildObservability,
  NativeBuildProjection,
} from "./runner-v2";

export interface BuildNativeAlertsInput {
  runId?: string | null;
  diagnostics: readonly DiagnosticEntry[];
  uiError?: string | null;
  attachError?: string | null;
  events?: readonly NativeBuildEvent[] | null;
  projection?: NativeBuildProjection | null;
  observability?: NativeBuildObservability | null;
  formatTime?: (occurredAt: string) => string;
}

const RECOVERABLE_TOOL_ERROR_CODES = new Set([
  "invalid_glob",
  "invalid_input",
  "invalid_arguments",
  "invalid_argument",
  "invalid_path",
  "invalid_regex",
  "not_found",
  "file_not_found",
  "path_not_found",
  "enoent",
  "edit_conflict",
  "stale_revision",
  "expected_revision_required",
  "revision_mismatch",
  "no_match",
  "pattern_not_found",
  "ambiguous_match",
  "validation_error",
  "schema_error",
  "unknown_tool",
]);

const TOOL_LABELS: Readonly<Record<string, string>> = {
  "fs.search": "File search",
  "fs.read": "File read",
  "fs.list": "Folder listing",
  "fs.write": "File write",
  "fs.patch": "File edit",
  "fs.edit": "File edit",
  "fs.create": "File creation",
  "fs.delete": "File deletion",
  "process.run": "Command run",
  "run_evidence_command": "Verification command",
  "git.status": "Git status",
  "git.diff": "Git diff",
  "patch_planning_plan": "Plan update",
  "draft_planning_plan": "Plan draft",
  "submit_task": "Task submission",
};

const ROLE_LABELS: Readonly<Record<string, string>> = {
  architect: "Architect",
  worker: "Worker",
  verifier: "Verifier",
  subagent: "Subagent",
  runner: "Runner",
  user: "You",
};

function defaultFormatTime(occurredAt: string): string {
  const ms = Date.parse(occurredAt);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function summarizeSnippet(text: string, maxChars = 190): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  const sentenceEnd = normalized.slice(0, maxChars).search(/[.!?]\s+[^.!?]*$/);
  if (sentenceEnd >= 60) return normalized.slice(0, sentenceEnd + 1);
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function humanizeCode(code: string): string {
  return code
    .replace(/^cancelled:\s*/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseTaskIdFromText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  // Matches worker_T-SB1_1, worker:runId:T-SB1:1, or direct task id segments.
  const workerPrefix = /^worker_([A-Za-z0-9][A-Za-z0-9._-]*)_\d+$/.exec(value);
  if (workerPrefix) return workerPrefix[1];
  const sessionMatch = /^worker:[^:]+:([^:]+):\d+$/.exec(value);
  if (sessionMatch) return sessionMatch[1];
  const verifierMatch = /^verifier:[^:]+:([^:]+):/.exec(value);
  if (verifierMatch) return verifierMatch[1];
  return undefined;
}

function formatDurationMs(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

function formatDetailBlock(lines: readonly (string | undefined | null | false)[]): string | undefined {
  const present = lines.filter((line): line is string => Boolean(line && line.trim()));
  return present.length > 0 ? present.join("\n") : undefined;
}

function clampBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function describeToolError(
  toolName: string,
  errorCode?: string,
  errorMessage?: string
): {
  kind: "warning" | "error";
  title: string;
  message: string;
  statusLabel?: string;
} {
  const normalizedCode = (errorCode ?? "").trim().toLowerCase();
  const toolLabel = TOOL_LABELS[toolName] ?? toolName;
  const cleanMessage = errorMessage?.trim();

  if (normalizedCode === "invalid_glob") {
    return {
      kind: "warning",
      title: `${toolLabel} skipped an invalid pattern`,
      message: cleanMessage || `An agent passed an invalid glob pattern to ${toolName} and can retry with a corrected filter.`,
      statusLabel: "Recoverable",
    };
  }
  if (normalizedCode === "not_found" || normalizedCode === "file_not_found" || normalizedCode === "path_not_found" || normalizedCode === "enoent") {
    return {
      kind: "warning",
      title: `${toolLabel} target not found`,
      message: cleanMessage || `An agent requested a file or path that does not exist in this workspace.`,
      statusLabel: "Recoverable",
    };
  }
  if (normalizedCode === "expected_revision_required") {
    return {
      kind: "warning",
      title: `${toolLabel} needed a fresh file read first`,
      message: cleanMessage || `The runner requires reading a file before patching it so its revision can be verified; the agent can read and retry.`,
      statusLabel: "Recoverable",
    };
  }
  if (normalizedCode === "edit_conflict" || normalizedCode === "stale_revision" || normalizedCode === "revision_mismatch" || normalizedCode === "no_match" || normalizedCode === "ambiguous_match") {
    return {
      kind: "warning",
      title: `${toolLabel} did not match current file contents`,
      message: cleanMessage || `The file changed or the edit target was ambiguous; the agent can re-read and retry.`,
      statusLabel: "Recoverable",
    };
  }
  if (normalizedCode === "invalid_input" || normalizedCode === "invalid_arguments" || normalizedCode === "invalid_argument" || normalizedCode === "validation_error" || normalizedCode === "schema_error") {
    return {
      kind: "warning",
      title: `${toolLabel} rejected invalid arguments`,
      message: cleanMessage || `An agent called ${toolName} with parameters that failed validation and can retry.`,
      statusLabel: "Recoverable",
    };
  }
  if (normalizedCode === "permission_denied" || normalizedCode === "policy_denied" || normalizedCode === "forbidden") {
    return {
      kind: "error",
      title: `${toolLabel} blocked by permissions`,
      message: cleanMessage || `The runner blocked a ${toolName} call under the active permission policy.`,
    };
  }
  if (
    normalizedCode === "timeout" ||
    normalizedCode === "process_timeout" ||
    normalizedCode === "command_timed_out" ||
    normalizedCode === "timed_out"
  ) {
    return {
      kind: "error",
      title: `${toolLabel} timed out`,
      message: cleanMessage || `A ${toolName} call exceeded its time limit and was stopped by the runner.`,
    };
  }

  const isRecoverable = normalizedCode !== "" && RECOVERABLE_TOOL_ERROR_CODES.has(normalizedCode);
  return {
    kind: isRecoverable ? "warning" : "error",
    title: `${toolLabel} failed`,
    message: cleanMessage || (
      errorCode
        ? `${toolName} returned "${humanizeCode(errorCode)}".`
        : `A ${toolName} call failed during this build.`
    ),
    ...(isRecoverable ? { statusLabel: "Recoverable" } : {}),
  };
}

function describePauseEvent(
  event: NativeBuildEvent,
  observability?: NativeBuildObservability | null
): Omit<BuildAlert, "id" | "at"> | null {
  const reason = typeof event.payload.reason === "string" ? event.payload.reason.trim() : "";
  const detail = typeof event.payload.detail === "string" ? event.payload.detail.trim() : "";
  const taskId = typeof event.payload.taskId === "string" ? event.payload.taskId : undefined;

  // Routine manual pauses and their secondary runtime cancellation echoes are not warnings.
  if (event.actor.role === "user" && (reason === "" || reason === "user" || reason === "owner_paused")) {
    return null;
  }
  if (/^cancelled:/i.test(reason) && /\bpaused\b/i.test(reason)) {
    return null;
  }
  if (reason === "owner_cancelled") {
    return null;
  }

  const pauseTechnicalDetail = formatDetailBlock([
    reason ? `Reason: ${reason}` : undefined,
    `Actor: ${event.actor.role} ${event.actor.id} (event #${event.sequence})`,
    taskId ? `Task: ${taskId}` : undefined,
    detail ? `\nDetail:\n${clampBlock(detail, 1_000)}` : undefined,
  ]);

  if (reason === "plan_start_required") {
    const started = Boolean(observability?.planning?.startAuthorized);
    return {
      kind: "warning",
      title: started ? "Plan approved and started" : "Plan ready for approval",
      message: started
        ? "The plan passed review and was approved to begin dispatching workers."
        : "The plan passed review and paused so you can confirm before workers start.",
      source: "Plan",
      ...(started ? { statusLabel: "Started" } : { statusLabel: "Waiting for you" }),
      technicalDetail: pauseTechnicalDetail,
    };
  }
  if (reason.startsWith("budget_exhausted")) {
    return {
      kind: "warning",
      title: "Build paused at budget limit",
      message: detail || "The build reached its configured token or spend budget window.",
      source: "Budget",
      ...(taskId ? { taskId } : {}),
      technicalDetail: pauseTechnicalDetail,
    };
  }
  if (reason === "no_mechanical_progress") {
    return {
      kind: "warning",
      title: "Build paused — no recent progress",
      message: detail || "The runner paused after repeated turns without measurable progress.",
      source: "Runner",
      ...(taskId ? { taskId } : {}),
      technicalDetail: pauseTechnicalDetail,
    };
  }
  if (
    reason === "autonomous_pump_error" ||
    reason === "handoff_snapshot_failed" ||
    reason === "context_recording_failed" ||
    reason === "coverage_reviewer_unavailable" ||
    reason === "answer_reviewer_unavailable" ||
    /\b(provider|credit|quota|error|failed|unavailable)\b/i.test(reason)
  ) {
    return {
      kind: "error",
      title: `Build paused: ${humanizeCode(reason) || "runner error"}`,
      message: detail || "The build paused because the runner encountered an error that needs attention.",
      source: ROLE_LABELS[event.actor.role] ?? event.actor.role,
      ...(taskId ? { taskId } : {}),
      technicalDetail: pauseTechnicalDetail,
    };
  }

  return {
    kind: "warning",
    title: reason ? `Build paused: ${humanizeCode(reason)}` : "Build paused",
    message: detail || "The runner paused the build at a checkpoint. Resume when ready.",
    source: ROLE_LABELS[event.actor.role] ?? event.actor.role,
    ...(taskId ? { taskId } : {}),
    ...(pauseTechnicalDetail ? { technicalDetail: pauseTechnicalDetail } : {}),
  };
}

function describeSuspendedAgent(
  agent: NativeBuildObservability["agents"][number],
  projection?: NativeBuildProjection | null
): Omit<BuildAlert, "id" | "at"> | null {
  const reason = (agent.suspensionReason ?? "").trim();
  const errorText = (agent.error ?? "").trim();
  const roleLabel = ROLE_LABELS[agent.actor.role] ?? agent.actor.role;
  const taskId = parseTaskIdFromText(agent.actor.id) ?? parseTaskIdFromText(agent.sessionId);

  if (reason === "cancelled" || reason === "paused") return null;

  const baseAgentDetail = formatDetailBlock([
    reason ? `Reason: ${reason}` : undefined,
    `Actor: ${agent.actor.role} ${agent.actor.id}`,
    `Session: ${agent.sessionId}`,
    `Turns: ${agent.turns} (seq #${agent.lastSequence})`,
    errorText ? `\nError:\n${clampBlock(errorText, 900)}` : undefined,
  ]);

  if (reason === "waiting_for_architect") {
    const guidance = errorText ? projection?.guidance?.[errorText] : undefined;
    const snippet = guidance?.question ? summarizeSnippet(guidance.question) : "";
    const resolved = guidance?.status === "answered";
    return {
      kind: "warning",
      title: guidance?.kind === "replan"
        ? `${roleLabel} requested a plan adjustment`
        : `${roleLabel} requested Architect guidance`,
      message: snippet || `${roleLabel} paused its attempt to ask the Architect how to proceed.`,
      source: roleLabel,
      ...(taskId ?? guidance?.taskId ? { taskId: taskId ?? guidance?.taskId } : {}),
      statusLabel: resolved ? "Answered" : "Waiting on Architect",
      technicalDetail: formatDetailBlock([
        `Status: ${resolved ? "Answered" : "Waiting on Architect"}`,
        errorText ? `Request: ${errorText}` : undefined,
        `Actor: ${agent.actor.role} ${agent.actor.id}`,
        `Session: ${agent.sessionId} (turns: ${agent.turns})`,
        guidance?.question ? `\nWorker message:\n${clampBlock(guidance.question, 1_400)}` : undefined,
        guidance?.answer ? `\nArchitect answer:\n${clampBlock(guidance.answer, 1_000)}` : undefined,
      ]),
    };
  }

  if (reason === "read_only_stall") {
    return {
      kind: "warning",
      title: `${roleLabel} paused after repeated read-only turns`,
      message: errorText || `${roleLabel} spent several turns inspecting without making edits or running checks.`,
      source: roleLabel,
      ...(taskId ? { taskId } : {}),
      technicalDetail: baseAgentDetail,
    };
  }

  if (reason === "repeated_evidence_failure") {
    return {
      kind: "warning",
      title: `${roleLabel} hit repeated check failures`,
      message: errorText || `The same verification command failed repeatedly without a new fix.`,
      source: roleLabel,
      ...(taskId ? { taskId } : {}),
      technicalDetail: baseAgentDetail,
    };
  }

  if (reason === "max_turns_reached" || reason === "turn_limit") {
    return {
      kind: "warning",
      title: `${roleLabel} reached its turn limit`,
      message: errorText || `${roleLabel} ran out of turns before finishing this attempt.`,
      source: roleLabel,
      ...(taskId ? { taskId } : {}),
      technicalDetail: baseAgentDetail,
    };
  }

  if (!errorText) return null;

  return {
    kind: "error",
    title: reason === "provider_error"
      ? `${roleLabel} model request failed`
      : `${roleLabel} session stopped`,
    message: errorText,
    source: roleLabel,
    ...(taskId ? { taskId } : {}),
    technicalDetail: baseAgentDetail,
  };
}

function isRawNativeSchedulerDiagnostic(entry: DiagnosticEntry): boolean {
  if (entry.id.startsWith("native:")) return true;
  return /^(user|runner|architect|worker|verifier|subagent)\s+\S+:\s+[a-z0-9_]+\.[a-z0-9_]+/i.test(
    entry.message.trim()
  );
}

type TimedBuildAlert = BuildAlert & { _sortMs?: number; _order: number };

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function collapseDuplicateAlerts(alerts: readonly TimedBuildAlert[]): BuildAlert[] {
  // Sort chronologically (oldest -> newest) so BuildEventCenter's reverse() always puts newest first.
  const ordered = [...alerts].sort((left, right) => {
    if (left._sortMs !== undefined && right._sortMs !== undefined && left._sortMs !== right._sortMs) {
      return left._sortMs - right._sortMs;
    }
    return left._order - right._order;
  });
  const result: BuildAlert[] = [];
  const bySignature = new Map<string, number>();

  for (const { _sortMs: _ignoredMs, _order: _ignoredOrder, ...alert } of ordered) {
    const signature = [
      alert.kind,
      alert.title ?? alert.message,
      alert.source ?? "",
      alert.taskId ?? "",
      alert.statusLabel ?? "",
    ].join("|");
    const existingIndex = bySignature.get(signature);
    if (existingIndex === undefined) {
      bySignature.set(signature, result.length);
      result.push({ ...alert });
      continue;
    }
    const existing = result[existingIndex]!;
    result[existingIndex] = {
      ...existing,
      // Keep the latest timestamp and id so unseen tracking catches newly repeated occurrences.
      id: alert.id,
      at: alert.at ?? existing.at,
      message: alert.message || existing.message,
      count: (existing.count ?? 1) + (alert.count ?? 1),
    };
  }
  return result;
}

export function buildNativeBuildAlerts(input: BuildNativeAlertsInput): BuildAlert[] {
  const formatTime = input.formatTime ?? defaultFormatTime;
  const runId = input.runId ?? "run";
  const hasNativeContext = Boolean(input.runId && (input.events?.length || input.projection || input.observability));
  const alerts: TimedBuildAlert[] = [];
  let order = 0;
  const push = (alert: BuildAlert, occurredAt?: string) => {
    alerts.push({ ...alert, _sortMs: parseTimestampMs(occurredAt), _order: order++ });
  };

  // 1. Diagnostics: keep genuine UI/legacy diagnostics, skip raw scheduler event dumps once Runner events are active.
  const filteredDiagnostics = hasNativeContext
    ? input.diagnostics.filter((entry) => !isRawNativeSchedulerDiagnostic(entry))
    : input.diagnostics;
  for (const alert of alertsFromDiagnostics(filteredDiagnostics)) {
    push({
      ...alert,
      source: alert.source ?? "Activity",
    });
  }

  // 2. Direct UI & Runner attachment errors.
  if (input.uiError) {
    push({
      id: `ui-error:${input.uiError}`,
      kind: "error",
      title: "Build action failed",
      message: input.uiError,
      source: "App",
    });
  }
  if (input.attachError) {
    push({
      id: `attach:${input.attachError}`,
      kind: "error",
      title: "Runner connection issue",
      message: input.attachError,
      source: "Connection",
    });
  }

  // 3. Durable Runner scheduler events (humanized).
  const answeredGuidanceById = new Map<string, string>();
  const seenGuidanceRequestIds = new Set<string>();
  for (const event of input.events ?? []) {
    if (event.type === "guidance.answered" && typeof event.payload.requestId === "string") {
      answeredGuidanceById.set(
        event.payload.requestId,
        typeof event.payload.answer === "string" ? event.payload.answer : ""
      );
    }
  }

  for (const event of input.events ?? []) {
    if (event.type === "run.paused") {
      const described = describePauseEvent(event, input.observability);
      if (described) {
        push({
          id: `event:${runId}:${event.sequence}`,
          ...described,
          at: formatTime(event.occurredAt),
        }, event.occurredAt);
      }
      continue;
    }

    if (event.type === "guidance.requested") {
      const requestId = typeof event.payload.requestId === "string" ? event.payload.requestId : undefined;
      if (requestId) seenGuidanceRequestIds.add(requestId);
      const guidance = requestId ? input.projection?.guidance?.[requestId] : undefined;
      const question =
        typeof event.payload.question === "string"
          ? event.payload.question
          : guidance?.question ?? "";
      const taskId =
        (typeof event.payload.taskId === "string" ? event.payload.taskId : undefined) ??
        guidance?.taskId ??
        parseTaskIdFromText(event.actor.id);
      const answer =
        guidance?.answer ||
        (requestId ? answeredGuidanceById.get(requestId) : undefined);
      const answered =
        guidance?.status === "answered" ||
        (requestId ? answeredGuidanceById.has(requestId) : false);
      const roleLabel = ROLE_LABELS[event.actor.role] ?? "Worker";
      push({
        id: `guidance:${runId}:${requestId ?? event.sequence}`,
        kind: "warning",
        title: guidance?.kind === "replan"
          ? `${roleLabel} requested a plan adjustment`
          : `${roleLabel} requested Architect guidance`,
        message: summarizeSnippet(question) || `${roleLabel} paused its attempt to ask the Architect for guidance.`,
        source: roleLabel,
        ...(taskId ? { taskId } : {}),
        statusLabel: answered ? "Answered" : "Waiting on Architect",
        technicalDetail: formatDetailBlock([
          `Status: ${answered ? "Answered" : "Waiting on Architect"}`,
          taskId ? `Task: ${taskId}` : undefined,
          requestId ? `Request: ${requestId}` : undefined,
          `Actor: ${event.actor.role} ${event.actor.id} (event #${event.sequence})`,
          question ? `\nWorker message:\n${clampBlock(question, 1_400)}` : undefined,
          answer ? `\nArchitect answer:\n${clampBlock(answer, 1_000)}` : undefined,
        ]),
        at: formatTime(event.occurredAt),
      }, event.occurredAt);
      continue;
    }

    if (event.type === "run.failed" || event.type === "repair.cycle_limit_reached") {
      const reason = typeof event.payload.reason === "string" ? event.payload.reason.trim() : "";
      const detail =
        (typeof event.payload.detail === "string" && event.payload.detail.trim()) ||
        (reason ? humanizeCode(reason) : "") ||
        (typeof event.payload.error === "string" && event.payload.error.trim()) ||
        "The runner stopped because a build error could not be recovered automatically.";
      const taskId = typeof event.payload.taskId === "string" ? event.payload.taskId : undefined;
      push({
        id: `event:${runId}:${event.sequence}`,
        kind: "error",
        title: event.type === "repair.cycle_limit_reached"
          ? "Repair limit reached"
          : "Build failed",
        message: detail,
        source: ROLE_LABELS[event.actor.role] ?? "Runner",
        ...(taskId ? { taskId } : {}),
        technicalDetail: formatDetailBlock([
          `Event: ${event.type} (#${event.sequence})`,
          reason ? `Reason: ${reason}` : undefined,
          taskId ? `Task: ${taskId}` : undefined,
          `Actor: ${event.actor.role} ${event.actor.id}`,
          detail ? `\nDetail:\n${clampBlock(detail, 1_000)}` : undefined,
        ]),
        at: formatTime(event.occurredAt),
      }, event.occurredAt);
    }
  }

  // 4. Tool call errors from observability (humanized & classified by recoverability).
  const agentBySession = new Map(
    (input.observability?.agents ?? []).map((agent) => [agent.sessionId, agent])
  );
  for (const tool of input.observability?.tools ?? []) {
    if (!tool.isError) continue;
    const described = describeToolError(tool.toolName, tool.errorCode, tool.errorMessage);
    const agent = agentBySession.get(tool.sessionId);
    const taskId = parseTaskIdFromText(agent?.actor.id) ?? parseTaskIdFromText(tool.sessionId);
    const roleLabel = agent ? (ROLE_LABELS[agent.actor.role] ?? agent.actor.role) : undefined;
    const duration = formatDurationMs(tool.durationMs);
    push({
      id: `tool:${runId}:${tool.callId}`,
      kind: described.kind,
      title: described.title,
      message: described.message,
      source: roleLabel ? `${roleLabel} · ${tool.toolName}` : `Tool · ${tool.toolName}`,
      ...(taskId ? { taskId } : {}),
      ...(described.statusLabel ? { statusLabel: described.statusLabel } : {}),
      technicalDetail: formatDetailBlock([
        `Tool: ${tool.toolName}${tool.extensionId ? ` (${tool.extensionId})` : ""}`,
        `Error code: ${tool.errorCode ?? "tool_error"}`,
        duration ? `Duration: ${duration}` : undefined,
        tool.targetPath ? `Target: ${tool.targetPath}` : undefined,
        agent ? `Actor: ${agent.actor.role} ${agent.actor.id}` : undefined,
        `Session: ${tool.sessionId}`,
        `Call: ${tool.callId} (seq #${tool.sequence})`,
        tool.errorMessage ? `\nError message:\n${clampBlock(tool.errorMessage, 600)}` : undefined,
        tool.errorDetail ? `\nOutput:\n${clampBlock(tool.errorDetail, 900)}` : undefined,
      ]),
      at: formatTime(tool.occurredAt),
    }, tool.occurredAt);
  }

  // 5. Agent session suspensions / errors (skip duplicates already shown by guidance.requested).
  for (const agent of input.observability?.agents ?? []) {
    if (!agent.error && agent.status !== "suspended") continue;
    if (
      agent.suspensionReason === "waiting_for_architect" &&
      agent.error &&
      seenGuidanceRequestIds.has(agent.error)
    ) {
      continue;
    }
    const described = describeSuspendedAgent(agent, input.projection);
    if (!described) continue;
    push({
      id: `agent:${runId}:${agent.sessionId}:${agent.suspensionReason ?? agent.error ?? "suspended"}`,
      ...described,
    });
  }

  return collapseDuplicateAlerts(alerts);
}
