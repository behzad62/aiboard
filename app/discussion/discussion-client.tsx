"use client";

import {
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  Suspense,
} from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  DiscussionTimeline,
  type TimelineMessage,
} from "@/components/DiscussionTimeline";
import { BuildRunStats } from "@/components/BuildRunStats";
import { BuildNoteDraftField } from "@/components/BuildNoteDraftField";
import {
  RunnerV2ObservabilityPanel,
  RunnerV2SteeringPanel,
  runnerSteeringLedgerView,
} from "@/components/RunnerV2ObservabilityPanel";
import {
  BuildWorkspace,
  DecisionCard,
  RoleGlyph,
  type BuildView,
  type WorkspaceDecision,
  type WorkspaceTask,
} from "@/components/build/BuildWorkspace";
import {
  EMPTY_BUILD_CONTEXT_PANEL_STATE,
  reduceBuildContextPanelState,
} from "@/components/BuildContextPanel";
import { BuildStopReportPanel } from "@/components/BuildStopReportPanel";
import { BuildToolReviewPanel } from "@/components/BuildToolReviewPanel";
import {
  BuildTranscriptPanel,
  buildBuildTranscriptMarkdown,
} from "@/components/BuildTranscriptPanel";
import { BuildTranscriptFeed } from "@/components/build/BuildTranscriptFeed";
import { BuildEventCenter, type BuildAlert } from "@/components/build/BuildEventCenter";
import { buildNativeBuildAlerts } from "@/lib/client/build-alerts";
import { FinalAnswerCard } from "@/components/FinalAnswerCard";
import { BuildResultCard } from "@/components/BuildResultCard";
import { ArtifactPanel } from "@/components/ArtifactPanel";
import type { RunnerSelection } from "@/components/RunnerSetup";
import {
  DiscussionSessionSettings,
  type DiscussionSessionSettingsValue,
} from "@/components/DiscussionSessionSettings";
import { DiscussionAttachments } from "@/components/DiscussionAttachments";
import { ChatThread, type ChatThreadMessage } from "@/components/chat/ChatThread";
import { RunnerChatOperations } from "@/components/extensions/RunnerChatOperations";
import {
  discussionNeedsLauncherReconnect,
  withResolvedRunnerToken,
} from "@/lib/client/local-runner-handoff";
import type { ExtractedFile } from "@/lib/artifacts/extract";
import { getBuildCheckpoint, getBuildFiles, getDiscussionById, insertMessage, updateDiscussion } from "@/lib/client/store";
import {
  DiscussionDiagnostics,
  type DiagnosticEntry,
} from "@/components/DiscussionDiagnostics";
import type { AttachmentSummary } from "@/lib/attachments/types";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ArrowLeft,
  Bell,
  Download,
  Gavel,
  Loader2,
  ArrowUp,
  Paperclip,
  Play,
  RotateCcw,
  Settings2,
  Square,
  X,
} from "lucide-react";
import type {
  BuildStopReport,
  BuildToolReviewReport,
  BuildUsageWindow,
  Discussion,
} from "@/lib/db/schema";
import type { OrchestratorEvent } from "@/lib/orchestrator/engine";
import type { BuildSkillEvent } from "@/lib/skills/types";
import { formatModelChoiceLabel, getModelDisplayName } from "@/lib/providers/catalog";
import { getModelPricing } from "@/lib/providers/pricing";
import { getModeLabel, getReasoningLabel } from "@/lib/orchestrator/config";
import { diagnosticPhaseForBuildStop } from "@/lib/orchestrator/build-stop-diagnostics";
import {
  addBuildUsageCall,
  createBuildUsageWindow,
} from "@/lib/client/build-usage";
import {
  addDiscussionAttachments,
  addBuildNote,
  continueDiscussion,
  ensureReady,
  getDiscussionData,
  interruptOrphanedRunningBuild,
  loadDashboard,
  restartDiscussion,
  sendChatMessage,
  runDiscussion as runClientDiscussion,
  setDiscussionRunner,
  stopDiscussion,
  submitNativeBuildNote,
  updateDiscussionConfig,
} from "@/lib/client/api";
import {
  classifyBuildNoteDelivery,
  nativeBuildAttachmentNotice,
  preserveEditedBuildNoteDraft,
  resolveBuildNoteSubmissionRoute,
  resolveBuildGuidanceIdentity,
  type BuildGuidanceDeliveryIdentity,
} from "@/lib/client/build-notes";
import { saveAttachmentFile } from "@/lib/client/settings-api";
import { buildGuidanceWithTextFiles } from "@/lib/client/build-guidance-files";
import { prepareBuildUserAttachments, validateBuildComposerFiles } from "@/lib/client/build-user-attachments";
import {
  applyDiscussionLiveStatus,
  applyNativeBuildPolicyEvent,
  buildStopFallbackMessage,
  createNativeBuildAttachmentController,
  createNativeBuildFileLoader,
  durableBuildHandoffPanels,
  knownDefectRepairNote,
  projectHandoffKnownDefectCount,
  type BuildVerificationSummary,
  nativeSessionIsWorking,
  verifierCandidateCooldown,
  nativeBuildAttachmentIdentityPatch,
  nativeBuildDiscussionStatus,
  nativeBuildPauseDescription,
  cliTaskFailureText,
  nativeBuildFileIdentity,
  nativeBuildRestorationPolicyPatch,
  nativeBuildTaskStatus,
  nativeTaskRetirement,
  nativeTaskVerificationState,
  orderVerifierCandidates,
  nativeBuildUsageWindow,
  nativeActorModelIdentity,
  reconcileNativeBuildFiles,
  reconcileNativeBuildTranscript,
  selectNativeBuildAttachmentView,
  shouldShowBuildPauseAction,
  shouldShowLegacyBuildFileFallback,
  shouldShowBuildStopFallback,
  type NativeBuildFileAttachment,
  type NativeBuildTranscriptAttachment,
} from "@/lib/client/discussion-live-state";
import {
  getProjectHandle,
  queryProjectPermission,
  requestProjectPermission,
} from "@/lib/client/project-fs";
import {
  answerNativeArchitectQuestion,
  classifyNativeBuildUserMessage,
  commandNativeRun,
  decideNativePermission,
  getNativeBuild,
  getNativeBuildAudit,
  getNativeBuildEvents,
  getNativeBuildFiles,
  getNativeBuildObservability,
  getNativeBuildReferences,
  getNativeBuildActivity,
  registerNativePlanningSource,
  getNativeBuildTranscript,
  getNativeBuildUsage,
  getNativeOwnerRecovery,
  getNativeRun,
  getNativeRunnerHealth,
  resolveNativeBuildRunId,
  selectNativeArchitectHandoff,
  selectNativeVerifierRuntime,
  extendNativeRepairCycles,
  extendNativeRepairIssueBudget,
  clearNativeRepairExternalBlocker,
  selectNativeProjectHandoff,
  type NativeProjectHandoffChoice,
  type NativeProjectHandoffKnownDefect,
  type NativeVerificationKnownDefect,
  type NativeBuildObservability,
  type NativeBuildActivity,
  type NativeBuildEvent,
  type NativeBuildProjection,
  type NativeBuildUsageProjection,
  type NativeOwnerProcessRecoverySnapshot,
  type NativeRunProjection,
} from "@/lib/client/runner-v2";
import { nativeBuildActivityEntries } from "@/lib/client/native-build-activity";
import { discoverAndAttachRunnerBuilds } from "@/lib/client/native-build-discovery";
import { getLauncherConnection } from "@/lib/client/local-runner-handoff";
import { followNativeLiveModelOutput, type NativeLiveModelEvent } from "@/lib/client/native-model-output";
import {
  applyLiveModelEvent,
  retainActiveLiveModelTurns,
  visibleLiveModelTurns,
  type LiveModelTurn,
} from "@/lib/client/live-model-feed";
import {
  BuildTaskBoard,
  type BuildTaskView,
  type CommandRunView,
  type WrittenFileView,
} from "@/components/BuildTaskBoard";
import { NativePlanningPanel, NativePlanStartCard } from "@/components/NativePlanningPanel";
import { OwnerProcessRecoveryCard } from "@/components/build/OwnerProcessRecoveryCard";
import { BuildPlanView } from "@/components/build/BuildPlanView";
import { LoadingNotice } from "@/components/build/LoadingNotice";
import { EnvironmentInventoryPanel } from "@/components/build/EnvironmentInventoryPanel";
import { CliAttemptsPanel, type CliRunningTail } from "@/components/build/CliAttemptsPanel";
import { cliAttemptViews, cliLiveTails } from "@/lib/client/cli-workers";
import { VerificationSummary } from "@/components/build/VerificationSummary";
import { buildCrewFromDiscussion, selectBuildCrewRuntimes } from "@/lib/client/build-crew";
import {
  planRevisionSummary,
  requestSpecificationSource,
  taskPlanContext,
} from "@/lib/client/native-planning-view";
import {
  RepoWorkflowPanel,
  type RepoStatusView,
  type RepoDiffView,
  type RepoWorkflowView,
} from "@/components/RepoWorkflowPanel";
type CommandApprovalDecision = "allow" | "allow-all" | "deny";
import {
  accentFor,
  buildAccentMap,
  modelMonogram,
} from "@/lib/ui/model-accent";
import { downloadJson, downloadMarkdown, fileSlug } from "@/lib/ui/download";
import { chatTurns } from "@/lib/orchestrator/chat";

interface DiscussionData {
  discussion: Discussion;
  messages: Array<{
    id: string;
    round: number;
    modelId: string;
    content: string;
  }>;
  attachments: AttachmentSummary[];
  modelNames?: Record<string, string>;
  finalResult: {
    answer: string;
    confidence: number;
    dissent: string[];
  } | null;
}

const ACTIVE_STATUSES = new Set(["completed", "failed", "stopped"]);

// Activity-log persistence is tab-session only by design: it survives
// navigating away and back, but closing the tab clears it (sessionStorage).
const ACTIVITY_LOG_CAP = 40;
const VERIFIER_SELECTION_TIMEOUT_MS = 60_000;
const activityKey = (discussionId: string) => `activity-log:${discussionId}`;

function loadDiagnostics(discussionId: string): DiagnosticEntry[] {
  if (!discussionId || typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(activityKey(discussionId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as DiagnosticEntry[];
    return Array.isArray(parsed) ? parsed.slice(0, ACTIVITY_LOG_CAP) : [];
  } catch {
    return [];
  }
}

function saveDiagnostics(discussionId: string, entries: DiagnosticEntry[]) {
  if (!discussionId || typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      activityKey(discussionId),
      JSON.stringify(entries)
    );
  } catch {
    // quota exceeded / private mode — never break the page over a log cache.
  }
}

function clearDiagnostics(discussionId: string) {
  if (!discussionId || typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(activityKey(discussionId));
  } catch {
    // ignore
  }
}

function mergeAttachmentSummaries(
  current: AttachmentSummary[],
  added: AttachmentSummary[]
): AttachmentSummary[] {
  const seen = new Set(current.map((attachment) => attachment.id));
  const next = [...current];
  for (const attachment of added) {
    if (seen.has(attachment.id)) continue;
    seen.add(attachment.id);
    next.push(attachment);
  }
  return next;
}

function DiscussionPageInner() {
  const searchParams = useSearchParams();
  const id = searchParams.get("id") ?? "";
  const [storedDiscussion, setDiscussion] = useState<Discussion | null>(null);
  // The persisted record never holds a launcher session token; fill it in
  // from tab-scoped session storage for this tab's Runner calls only.
  const discussion = useMemo(
    () => withResolvedRunnerToken(storedDiscussion) ?? null,
    [storedDiscussion]
  );
  const runnerReconnectNeeded = discussionNeedsLauncherReconnect(discussion);
  const [attachments, setAttachments] = useState<AttachmentSummary[]>([]);
  const [enabledModels, setEnabledModels] = useState<
    ReturnType<typeof loadDashboard>["enabledModels"]
  >([]);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [messages, setMessages] = useState<TimelineMessage[]>([]);
  const [finalResult, setFinalResult] =
    useState<DiscussionData["finalResult"]>(null);
  const [currentRound, setCurrentRound] = useState(0);
  const [maxRounds, setMaxRounds] = useState(4);
  const [convergenceScore, setConvergenceScore] = useState<number | null>(null);
  const [status, setStatus] = useState("loading");
  const [notFoundRunnerBuilds, setNotFoundRunnerBuilds] = useState<Discussion[]>([]);
  const [notFoundRunnerConnected, setNotFoundRunnerConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticEntry[]>([]);
  const [streamConnected, setStreamConnected] = useState(false);
  const [buildTasks, setBuildTasks] = useState<BuildTaskView[]>([]);
  const [, setBuildContextState] = useState(
    EMPTY_BUILD_CONTEXT_PANEL_STATE
  );
  const [, setBuildSkillEvents] = useState<BuildSkillEvent[]>([]);
  const [buildUsage, setBuildUsage] = useState<BuildUsageWindow | null>(null);
  const [nativeUsage, setNativeUsage] =
    useState<NativeBuildUsageProjection | null>(null);
  const [nativeObservability, setNativeObservability] =
    useState<NativeBuildObservability | null>(null);
  const [nativeActivity, setNativeActivity] = useState<NativeBuildActivity[]>([]);
  const [nativeEvents, setNativeEvents] = useState<NativeBuildEvent[]>([]);
  const [nativeProjection, setNativeProjection] =
    useState<NativeBuildProjection | null>(null);
  const [nativeRunState, setNativeRunState] = useState<NativeRunProjection["state"] | undefined>(undefined);
  const [ownerRecovery, setOwnerRecovery] = useState<NativeOwnerProcessRecoverySnapshot | null>(null);
  /** The run's own access, fixed when it was made: session settings check a CLI crew against it (CW9). */
  const [nativeRunPermissionProfile, setNativeRunPermissionProfile] = useState<NativeRunProjection["permissionProfile"] | null>(null);
  const [specificationBusy, setSpecificationBusy] = useState(false);
  const [repairIssueBusy, setRepairIssueBusy] = useState(false);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [repairIssueError, setRepairIssueError] = useState<string | null>(null);
  const [nativeAttach, setNativeAttach] = useState<{ since: number; error?: string } | null>(null);
  const [nativeFilesLoad, setNativeFilesLoad] = useState<{ since: number; error?: string } | null>(null);
  const [specificationError, setSpecificationError] = useState<string | null>(null);
  const [nativeTranscript, setNativeTranscript] =
    useState<NativeBuildTranscriptAttachment | null>(null);
  const [nativeFiles, setNativeFiles] =
    useState<NativeBuildFileAttachment | null>(null);
  const [buildStopReport, setBuildStopReport] =
    useState<BuildStopReport | null>(null);
  const [buildToolReviewReport, setBuildToolReviewReport] =
    useState<BuildToolReviewReport | null>(null);
  const [architectHandoff, setArchitectHandoff] = useState<{
    requiredSequence?: number;
    reason: string;
    candidateRuntimeIds: string[];
  } | null>(null);
  // The owner's pick on the handoff card: which runtime is being applied, and why the last try failed.
  const [architectHandoffPending, setArchitectHandoffPending] = useState<string | null>(null);
  const [architectHandoffError, setArchitectHandoffError] = useState<string | null>(null);
  const [verifierSelectionPending, setVerifierSelectionPending] = useState<string | null>(null);
  const [verifierSelectionError, setVerifierSelectionError] = useState<string | null>(null);
  const [verifierSelection, setVerifierSelection] = useState<{
    requiredSequence?: number;
    reason: string;
    requiredCapabilities: string[];
    candidateRuntimeIds: string[];
  } | null>(null);
  // Re-reads provider cooldowns while the verifier card is open, so a candidate re-enables when its cooldown ends.
  const [verifierCooldownClock, setVerifierCooldownClock] = useState(() => Date.now());
  useEffect(() => {
    if (!verifierSelection) return;
    const timer = window.setInterval(() => setVerifierCooldownClock(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [verifierSelection]);
  const [projectHandoff, setProjectHandoff] = useState<{
    summary: string;
    options: NativeProjectHandoffChoice[];
    knownDefects?: NativeProjectHandoffKnownDefect[];
    verificationKnownDefects?: NativeVerificationKnownDefect[];
    verification?: BuildVerificationSummary;
  } | null>(null);
  const [nativePermissions, setNativePermissions] = useState<Array<{
    requestId: string;
    toolName: string;
    capability: string;
    actor: string;
    outsideWorkspace: boolean;
    external: boolean;
    destructive: boolean;
    credentialChange: boolean;
  }>>([]);
  const [writtenFiles, setWrittenFiles] = useState<WrittenFileView[]>([]);
  const [commandRuns, setCommandRuns] = useState<CommandRunView[]>([]);
  const [repoStatus, setRepoStatus] = useState<RepoStatusView | null>(null);
  const [repoDiff, setRepoDiff] = useState<RepoDiffView | null>(null);
  const [repoWorkflow, setRepoWorkflow] = useState<RepoWorkflowView | null>(null);
  const [pendingApproval, setPendingApproval] = useState<{
    command: string;
    reason?: string;
    resolve: (decision: CommandApprovalDecision) => void;
  } | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteFiles, setNoteFiles] = useState<File[]>([]);
  const [noteSending, setNoteSending] = useState(false);
  const [folderGrant, setFolderGrant] = useState<"checking" | "needed" | "ready">(
    "checking"
  );
  const [folderHandle, setFolderHandle] =
    useState<FileSystemDirectoryHandle | null>(null);
  const [persistedFiles, setPersistedFiles] = useState<ExtractedFile[]>([]);
  const [activeTab, setActiveTab] = useState("activity");
  const [buildView, setBuildView] = useState<BuildView>({ kind: "overview" });
  const [liveModelTurns, setLiveModelTurns] = useState<LiveModelTurn[]>([]);
  const notifiedRef = useRef(false);
  const streamingRef = useRef<Map<string, string>>(new Map());
  const nativeTranscriptRef = useRef<NativeBuildTranscriptAttachment | null>(null);
  const nativeEventsRef = useRef<{ runId: string; cursor: number; events: NativeBuildEvent[] } | null>(null);
  const nativeAttachmentControllerRef = useRef<{ wake: () => void } | null>(null);
  const noteDeliveryIdentityRef = useRef<BuildGuidanceDeliveryIdentity | null>(null);
  const discussionRef = useRef<Discussion | null>(discussion);
  discussionRef.current = discussion;
  const noteFileInputRef = useRef<HTMLInputElement | null>(null);
  const nativeAttachmentControllerKey = useMemo(() => {
    if (
      !id ||
      discussion?.mode !== "build" ||
      !discussion.runnerUrl ||
      !discussion.runnerToken
    ) return null;
    return JSON.stringify([
      id,
      discussion.id,
      discussion.runnerUrl,
      discussion.runnerToken,
    ]);
  }, [id, discussion?.id, discussion?.mode, discussion?.runnerUrl, discussion?.runnerToken]);
  // Native model text is intentionally ephemeral, separate from durable checkpoints.
  const nativeRunTerminal = status === "completed" || status === "failed" || status === "stopped";
  useEffect(() => {
    const runId = discussion?.nativeBuildRunId;
    const url = discussion?.runnerUrl;
    const token = discussion?.runnerToken;
    setLiveModelTurns([]);
    if (discussion?.mode !== "build" || !runId || !url || !token ||
      nativeRunTerminal) return;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const queued: Array<{ event: NativeLiveModelEvent; snapshot: boolean }> = [];
    const flush = () => {
      flushTimer = undefined;
      const batch = queued.splice(0);
      if (batch.length > 0 && !controller.signal.aborted) {
        setLiveModelTurns((current) => batch.reduce(
          (turns, item) => applyLiveModelEvent(turns, item.event, item.snapshot), current));
      }
    };
    const follow = async () => {
      while (!controller.signal.aborted) {
        try {
          // A fresh SSE connection receives an active-text snapshot, including
          // after a runner restart with a reset event sequence.
          if (flushTimer) clearTimeout(flushTimer);
          flushTimer = undefined;
          queued.length = 0;
          setLiveModelTurns([]);
          await followNativeLiveModelOutput(
            { url, token }, runId, 0,
            (event, snapshot) => {
              if (controller.signal.aborted) return;
              queued.push({ event, snapshot });
              if (!flushTimer) flushTimer = setTimeout(flush, 50);
            }, controller.signal,
          );
        } catch {
          // Older runners may not have the live output endpoint. Durable polling remains available.
        }
        if (controller.signal.aborted) break;
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, 1500);
          controller.signal.addEventListener("abort", () => {
            if (retryTimer) clearTimeout(retryTimer);
            resolve();
          }, { once: true });
        });
      }
    };
    void follow();
    return () => {
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
      if (flushTimer) clearTimeout(flushTimer);
    };
  }, [discussion?.id, discussion?.mode, discussion?.nativeBuildRunId,
    discussion?.runnerUrl, discussion?.runnerToken,
    nativeRunTerminal]);

  useEffect(() => {
    const runId = discussion?.nativeBuildRunId;
    const url = discussion?.runnerUrl;
    const token = discussion?.runnerToken;
    if (discussion?.mode !== "build" || !runId || !url || !token || nativeRunState === "running") {
      setOwnerRecovery(null);
      return;
    }
    const controller = new AbortController();
    void getNativeOwnerRecovery({ url, token }, runId, fetch, controller.signal)
      .then((snapshot) => {
        if (!controller.signal.aborted) {
          setOwnerRecovery(snapshot.quarantined ? snapshot : null);
        }
      })
      .catch(() => {
        // Older runners without the owner-recovery endpoint fall back gracefully.
      });
    return () => controller.abort();
  }, [
    discussion?.mode,
    discussion?.nativeBuildRunId,
    discussion?.runnerUrl,
    discussion?.runnerToken,
    nativeRunState,
    nativeProjection?.status,
  ]);

  const noteDeliveryMode = useMemo(
    () => discussion
      ? classifyBuildNoteDelivery(discussion, nativeProjection)
      : "memory_queue",
    [discussion, nativeProjection],
  );
  const noteAttachmentNotice = nativeBuildAttachmentNotice(noteDeliveryMode);

  const requestNotificationPermission = useCallback(async () => {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "default") {
        await Notification.requestPermission();
      }
    }
  }, []);

  const notifyComplete = useCallback((topic: string) => {
    if (notifiedRef.current) return;
    notifiedRef.current = true;
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "granted") {
        new Notification("Discussion complete", {
          body: `Best answer ready: ${topic.slice(0, 80)}${topic.length > 80 ? "..." : ""}`,
          icon: "/favicon.svg",
        });
      }
    }
  }, []);

  // A model that errors (or a stopped run) leaves message cards stuck in
  // their "Streaming…" state — settle them so the UI doesn't pulse forever.
  const settleStreamingMessages = useCallback(() => {
    streamingRef.current.clear();
    setMessages((prev) =>
      prev.some((m) => m.streaming)
        ? prev.map((m) => (m.streaming ? { ...m, streaming: false } : m))
        : prev
    );
  }, []);

  const handleEvent = useCallback(
    (event: OrchestratorEvent) => {
      switch (event.type) {
        case "status":
          setStatus(event.status);
          if (event.status === "running") {
            setBuildStopReport(null);
            setBuildToolReviewReport(null);
            setDiscussion((previous) =>
              previous
                ? applyDiscussionLiveStatus(previous, "running")
                : previous
            );
          }
          if (event.round !== undefined) setCurrentRound(event.round);
          if (event.maxRounds !== undefined) setMaxRounds(event.maxRounds);
          if (
            event.status === "completed" ||
            event.status === "failed" ||
            event.status === "stopped"
          ) {
            settleStreamingMessages();
          }
          break;
        case "message_start":
          streamingRef.current.set(event.messageId, "");
          setMessages((prev) => [
            ...prev.filter((m) => m.id !== event.messageId),
            {
              id: event.messageId,
              round: event.round,
              modelId: event.modelId,
              modelName: event.modelName,
              role: event.role,
              content: "",
              streaming: true,
            },
          ]);
          break;
        case "message_token": {
          const current =
            (streamingRef.current.get(event.messageId) ?? "") + event.token;
          streamingRef.current.set(event.messageId, current);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === event.messageId
                ? { ...m, content: current, streaming: true }
                : m
            )
          );
          break;
        }
        case "message_complete":
          streamingRef.current.delete(event.messageId);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === event.messageId
                ? { ...m, content: event.content, streaming: false }
                : m
            )
          );
          break;
        case "convergence":
          setConvergenceScore(event.score);
          break;
        case "build_plan":
          setBuildTasks(
            event.tasks.map((t) => ({
              id: t.id,
              title: t.title,
              status: t.status as BuildTaskView["status"],
              kind: t.kind,
            }))
          );
          break;
        case "task_status":
          setBuildTasks((prev) => {
            const idx = prev.findIndex((t) => t.id === event.taskId);
            const next: BuildTaskView = {
              id: event.taskId,
              title: event.title,
              status: event.status,
              worker: event.worker ?? (idx >= 0 ? prev[idx].worker : undefined),
              kind: event.kind ?? (idx >= 0 ? prev[idx].kind : undefined),
            };
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = next;
              return copy;
            }
            return [...prev, next];
          });
          break;
        case "file_written":
          setWrittenFiles((prev) => {
            const others = prev.filter((f) => f.path !== event.path);
            return [
              ...others,
              { path: event.path, bytes: event.bytes, location: event.location },
            ];
          });
          break;
        case "command_run":
          setCommandRuns((prev) => [
            ...prev,
            {
              command: event.command,
              exitCode: event.exitCode,
              durationMs: event.durationMs,
              outputPreview: event.outputPreview,
              denied: event.denied,
              background: event.background,
            },
          ]);
          break;
        case "repo_status":
          setRepoStatus(event.status);
          break;
        case "repo_diff":
          setRepoDiff(event.diff);
          break;
        case "repo_workflow":
          // Merge each milestone's non-null fields so issue/push/PR accumulate
          // across separate events (they land at different times).
          setRepoWorkflow((prev) => ({
            issue: event.issue ?? prev?.issue ?? null,
            issues: [
              ...new Set([...(prev?.issues ?? []), ...(event.issues ?? [])]),
            ],
            milestone: event.milestone ?? prev?.milestone ?? null,
            pushedBranch: event.pushedBranch ?? prev?.pushedBranch ?? null,
            prUrl: event.prUrl ?? prev?.prUrl ?? null,
          }));
          break;
        case "build_usage":
          setBuildUsage(event.usage);
          break;
        case "native_build_policy":
          setDiscussion((previous) =>
            previous ? applyNativeBuildPolicyEvent(previous, event) : previous
          );
          break;
        case "context_assembled":
        case "memory_event":
        case "context_blob":
        case "code_intel_status":
        case "build_budget":
          setBuildContextState((prev) =>
            reduceBuildContextPanelState(prev, event)
          );
          break;
        case "build_stopped":
          setBuildUsage(event.usage ?? null);
          setBuildStopReport(event.report ?? null);
          setBuildToolReviewReport(event.toolReviewReport ?? null);
          // Reflect the stop in live state so the stopped banner, the
          // BuildRunStats reason, and the Resume affordance appear immediately —
          // not only after a reload. (markStopped persists these to the store;
          // mirror them into the page's discussion object here.)
          setStatus(event.reason === "completed" ? "completed" : "stopped");
          setDiscussion((prev) =>
            prev
              ? {
                  ...prev,
                  status: event.reason === "completed" ? "completed" : "stopped",
                  buildStopReason: event.reason,
                  buildStoppedAt: new Date().toISOString(),
                }
              : prev
          );
          setDiagnostics((prev) => {
            const next: DiagnosticEntry[] = [
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                at: new Date().toLocaleTimeString(),
                phase: diagnosticPhaseForBuildStop(event.reason),
                message: event.message,
              },
              ...prev,
            ].slice(0, ACTIVITY_LOG_CAP);
            saveDiagnostics(id, next);
            return next;
          });
          break;
        case "architect_handoff_required":
          setArchitectHandoff({
            requiredSequence: event.requiredSequence,            reason: event.reason,
            candidateRuntimeIds: [...event.candidateRuntimeIds],
          });
          break;
        case "verifier_selection_required":
          setVerifierSelection({
            requiredSequence: event.requiredSequence,            reason: event.reason,
            requiredCapabilities: [...event.requiredCapabilities],
            candidateRuntimeIds: [...event.candidateRuntimeIds],
          });
          break;
        case "project_handoff_required":
          setProjectHandoff({
            summary: event.summary,
            options: [...event.options],
            ...(event.knownDefects?.length ? { knownDefects: event.knownDefects.map((defect) => ({ ...defect })) } : {}),
            ...(event.verificationKnownDefects?.length
              ? { verificationKnownDefects: event.verificationKnownDefects.map((defect) => ({ ...defect })) }
              : {}),
            ...(event.verification ? { verification: event.verification } : {}),
          });
          break;
        case "native_permission_required":
          setNativePermissions((previous) => [
            ...previous.filter((item) => item.requestId !== event.requestId),
            {
              requestId: event.requestId,
              toolName: event.toolName,
              capability: event.capability,
              actor: event.actor,
              outsideWorkspace: event.outsideWorkspace,
              external: event.external,
              destructive: event.destructive,
              credentialChange: event.credentialChange,
            },
          ]);
          break;
        case "tool_batch":
          setDiagnostics((prev) => {
            const next: DiagnosticEntry[] = [
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                at: new Date().toLocaleTimeString(),
                phase: "model_streaming" as const,
                message: `${event.actor}: ${event.summary}`,
              },
              ...prev,
            ].slice(0, ACTIVITY_LOG_CAP);
            saveDiagnostics(id, next);
            return next;
          });
          break;
        case "skill_evidence":
          setBuildSkillEvents((prev) =>
            [
              ...prev,
              {
                scope: event.scope,
                phase: event.phase,
                actor: event.actor,
                activeSkills: event.activeSkills,
                evidence: event.evidence,
                warnings: event.warnings,
              },
            ].slice(-80)
          );
          break;
        case "token_usage":
          if (discussion?.mode === "build") {
            setBuildUsage((prev) => {
              const startedAt = prev?.startedAt ?? new Date().toISOString();
              const base = prev ?? createBuildUsageWindow(startedAt);
              const elapsedSinceWindowStartMs = Math.max(
                base.elapsedMs,
                Date.now() - new Date(startedAt).getTime()
              );
              let pricing: ReturnType<typeof getModelPricing> = null;
              try {
                pricing = getModelPricing(
                  event.modelId,
                  loadDashboard().settings.modelPricingOverrides,
                  loadDashboard().settings.discoveredModelMetadata,
                );
              } catch {
                pricing = null;
              }
              return addBuildUsageCall(base, {
                modelId: event.modelId,
                modelName: event.modelName,
                providerId: event.providerId,
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                pricing,
                elapsedSinceWindowStartMs,
              });
            });
            break;
          }
          setDiagnostics((prev) => {
            const entry: DiagnosticEntry = {
              id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
              at: new Date().toLocaleTimeString(),
              phase: "model_completed",
              message: `${event.modelName}: ${event.usageSource === "reported" ? "reported" : event.usageSource === "partial" ? "partially reported" : "estimated"} ${event.totalTokens.toLocaleString()} tokens (${event.inputTokens.toLocaleString()} in / ${event.outputTokens.toLocaleString()} out)`,
              modelName: event.modelName,
              providerId: event.providerId,
              round: event.round,
              tokenUsage: {
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                totalTokens: event.totalTokens,
                maxTokens: event.maxTokens,
                estimated: event.estimated,
                usageSource: event.usageSource,
                reasoningTokens: event.reasoningTokens,
                cachedInputTokens: event.cachedInputTokens,
                cacheWriteInputTokens: event.cacheWriteInputTokens,
                inputAudioTokens: event.inputAudioTokens,
                outputAudioTokens: event.outputAudioTokens,
                providerCost: event.providerCost,
                providerCostUnit: event.providerCostUnit,
              },
            };
            const next: DiagnosticEntry[] = [
              entry,
              ...prev,
            ].slice(0, ACTIVITY_LOG_CAP);
            saveDiagnostics(id, next);
            return next;
          });
          break;
        case "final_answer":
          setFinalResult({
            answer: event.answer,
            confidence: event.confidence,
            dissent: event.dissent,
          });
          setBuildToolReviewReport(event.toolReviewReport ?? null);
          setStatus("completed");
          setDiscussion((prev) =>
            prev
              ? {
                  ...prev,
                  status: "completed",
                  buildStopReason:
                    prev.mode === "build" ? "completed" : prev.buildStopReason,
                  buildStoppedAt:
                    prev.mode === "build"
                      ? new Date().toISOString()
                      : prev.buildStoppedAt,
                }
              : prev
          );
          if (discussion) notifyComplete(discussion.topic);
          break;
        case "complete":
          setStatus("completed");
          break;
        case "error":
          setError(event.message);
          setStatus("failed");
          settleStreamingMessages();
          break;
        case "diagnostic":
          setDiagnostics((prev) => {
            const next: DiagnosticEntry[] = [
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                at: new Date().toLocaleTimeString(),
                phase: event.phase,
                message: event.message,
                modelName: event.modelName,
                providerId: event.providerId,
                round: event.round,
              },
              ...prev,
            ].slice(0, ACTIVITY_LOG_CAP);
            saveDiagnostics(id, next);
            return next;
          });
          break;
      }
    },
    [id, discussion, notifyComplete, settleStreamingMessages]
  );

  useEffect(() => {
    let cancelled = false;
    const discoveryController = new AbortController();
    requestNotificationPermission();
    nativeTranscriptRef.current = null;
    nativeEventsRef.current = null;
    setDiscussion(null);
    setStatus("loading");
    setNotFoundRunnerBuilds([]);
    setNotFoundRunnerConnected(false);
    setNativeTranscript(null);
    setNativeFiles(null);

    void (async () => {
      const { needsPassphrase } = await ensureReady();
      if (cancelled) return;
      if (needsPassphrase) {
        setStatus("locked");
        return;
      }
      interruptOrphanedRunningBuild(id);
      let data = getDiscussionData(id);
      if (!data) {
        const launcher = getLauncherConnection();
        if (launcher) {
          const discovered = await discoverAndAttachRunnerBuilds(launcher, {
            signal: discoveryController.signal,
          }).catch(() => ({
            attached: [] as Discussion[],
            allRunnerBuilds: [] as Discussion[],
          }));
          if (cancelled) return;
          data = getDiscussionData(id);
          if (!data) {
            setNotFoundRunnerConnected(true);
            setNotFoundRunnerBuilds(discovered.allRunnerBuilds);
            setStatus("not_found");
            return;
          }
        } else {
          setNotFoundRunnerConnected(false);
          setNotFoundRunnerBuilds([]);
          setStatus("not_found");
          return;
        }
      }
      if (cancelled) return;
      setEnabledModels(loadDashboard().enabledModels);
      setDiscussion(data.discussion);
      const checkpoint =
        data.discussion.mode === "build"
          ? getBuildCheckpoint(data.discussion.id)
          : null;
      setBuildStopReport(
        data.discussion.mode === "build" ? checkpoint?.stopReport ?? null : null
      );
      setBuildToolReviewReport(
        data.discussion.mode === "build"
          ? checkpoint?.toolReviewReport ?? null
          : null
      );
      setBuildUsage(
        data.discussion.mode === "build"
          ? createBuildUsageWindow(new Date().toISOString())
          : null
      );
      setBuildContextState(EMPTY_BUILD_CONTEXT_PANEL_STATE);
      setBuildSkillEvents(data.discussion.mode === "build" ? checkpoint?.skillEvents ?? [] : []);
      // Restore the tab-session activity log so it survives navigation.
      setDiagnostics(loadDiagnostics(id));
      setAttachments(data.attachments ?? []);
      setModelNames(data.modelNames ?? {});
      setCurrentRound(data.discussion.currentRound);
      setMaxRounds(data.discussion.maxRounds);
      setConvergenceScore(data.discussion.convergenceScore);
      setStatus(data.discussion.status);
      setMessages(
        data.messages.map((m) => ({
          id: m.id,
          round: m.round,
          modelId: m.modelId,
          role: m.role,
          modelName:
            m.modelId === "user"
              ? "Your note"
              : data.modelNames?.[m.modelId] ?? getModelDisplayName(m.modelId),
          content: m.content,
        }))
      );
      setFinalResult(data.finalResult);
      if (data.discussion.status === "completed" && data.finalResult) {
        notifyComplete(data.discussion.topic);
      }
    })().catch((loadError) => {
      if (cancelled) return;
      setError(
        loadError instanceof Error
          ? loadError.message
          : "Failed to load the discussion."
      );
      setStatus("failed");
    });
    return () => {
      cancelled = true;
      discoveryController.abort();
    };
  }, [id, requestNotificationPermission, notifyComplete]);

  useEffect(() => {
    if (activeTab !== "settings" || status === "loading" || status === "locked") {
      return;
    }
    try {
      setEnabledModels(loadDashboard().enabledModels);
    } catch {
      // The encrypted store may still be locked.
    }
  }, [activeTab, status]);

  // Build mode with a stored project folder needs a permission check before
  // the run starts (re-granting requires a user gesture, so we gate on a button).
  useEffect(() => {
    if (!discussion) return;
    if (discussion.mode !== "build") {
      setFolderGrant("ready");
      return;
    }
    if (discussion.runnerUrl && discussion.runnerToken) {
      setFolderGrant("ready");
      setFolderHandle(null);
      return;
    }
    (async () => {
      const handle = await getProjectHandle(discussion.id);
      if (!handle) {
        setFolderGrant("ready");
        return;
      }
      setFolderHandle(handle);
      setFolderGrant((await queryProjectPermission(handle)) ? "ready" : "needed");
    })();
  }, [discussion]);

  const grantFolderAccess = async () => {
    if (!folderHandle) return;
    if (await requestProjectPermission(folderHandle)) {
      setFolderGrant("ready");
    }
  };

  // Browser-cached files are a legacy fallback. Once the native attachment is
  // authoritative, its immutable Runner snapshot owns both display and download.
  useEffect(() => {
    if (!discussion || discussion.mode !== "build") {
      setPersistedFiles([]);
      return;
    }
    const stored = getBuildFiles(discussion.id);
    setPersistedFiles(
      stored.map((f) => ({
        path: f.path,
        language: languageOf(f.path),
        content: f.content,
      }))
    );
  }, [discussion, status]);

  // Attach / replace / disconnect the runner between runs. Persist it and
  // mirror into local discussion state so the RunnerChip re-pings the new URL.
  const handleRunnerChange = useCallback(
    (sel: RunnerSelection | null) => {
      if (!discussion) return;
      setDiscussionRunner(discussion.id, sel);
      setDiscussion((prev) =>
        prev
          ? {
              ...prev,
              runnerUrl: sel?.url ?? null,
              runnerToken: sel?.token ?? null,
              runnerAccess: sel?.access ?? null,
            }
          : prev
      );
    },
    [discussion]
  );

  // When `aiboard` restarts on a new ephemeral loopback port and the user re-pairs via /connect,
  // reattach automatically on Overview if the paired launcher owns this discussion's nativeBuildRunId.
  useEffect(() => {
    if (
      discussion?.mode !== "build" ||
      !discussion.nativeBuildRunId ||
      (discussion.runnerUrl && discussion.runnerToken)
    ) {
      return;
    }
    const launcher = getLauncherConnection();
    if (!launcher) return;
    let cancelled = false;
    const runId = discussion.nativeBuildRunId;
    const access = discussion.runnerAccess ?? "ask";
    void getNativeRun({ url: launcher.url, token: launcher.token }, runId)
      .then(() => {
        if (cancelled) return;
        handleRunnerChange({
          url: launcher.url,
          token: launcher.token,
          access,
        });
      })
      .catch(() => {
        // Different project's Runner or unreachable — keep the existing Runner URL untouched.
      });
    return () => {
      cancelled = true;
    };
  }, [
    discussion?.id,
    discussion?.mode,
    discussion?.nativeBuildRunId,
    discussion?.runnerUrl,
    discussion?.runnerToken,
    discussion?.runnerAccess,
    handleRunnerChange,
  ]);

  const handleSessionSettingsSave = useCallback(
    (value: DiscussionSessionSettingsValue) => {
      if (!discussion) return false;
      try {
        const updated = updateDiscussionConfig(discussion.id, value);
        setDiscussion(updated);
        const fresh = getDiscussionData(discussion.id);
        setModelNames(fresh?.modelNames ?? {});
        setError(null);
        // A paused native Build takes the new models at once; a running one gets them on Resume.
        // Resolve the tab's launcher token: updateDiscussionConfig returns the persisted record,
        // which intentionally strips launcher session tokens to null.
        if (updated.mode === "build" && updated.nativeBuildRunId) {
          void (async () => {
            const { syncSavedBuildCrewIfPaused } = await import("@/lib/client/native-build-engine");
            const applied = await syncSavedBuildCrewIfPaused(updated);
            if (applied) nativeAttachmentControllerRef.current?.wake();
          })().catch((crewError) => {
            setError(`Saved, but the Build kept its models: ${crewError instanceof Error ? crewError.message : String(crewError)}`);
          });
        }
        return true;
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Couldn't save session settings";
        setError(message);
        return false;
      }
    },
    [discussion]
  );

  // Build-mode command approval: the engine awaits this promise; the UI resolves
  // it when the user clicks Allow / Allow all / Deny.
  const requestCommandApproval = (
    command: string,
    reason?: string
  ): Promise<CommandApprovalDecision> =>
    new Promise((resolve) => {
      setPendingApproval({
        command,
        reason,
        resolve: (decision) => {
          setPendingApproval(null);
          resolve(decision);
        },
      });
    });

  // Keep the run callback fresh without restarting the run.
  const handleEventRef = useRef(handleEvent);
  handleEventRef.current = handleEvent;
  const startedRef = useRef(false);

  useEffect(() => {
    startedRef.current = false;
  }, [id]);

  useEffect(() => {
    if (!id || !discussion || discussion.id !== id || startedRef.current) return;
    if (
      status === "completed" ||
      status === "failed" ||
      status === "stopped" ||
      status === "locked" ||
      status === "loading" ||
      status === "not_found"
    )
      return;
    if (folderGrant !== "ready") return;
    // Wait for the automatic launcher reattach effect when a paired Runner is present
    // on a different port than the persisted runnerUrl.
    if (
      discussion.mode === "build" &&
      discussion.nativeBuildRunId &&
      discussion.runnerUrl &&
      !discussion.runnerToken &&
      Boolean(getLauncherConnection())
    ) {
      return;
    }

    // The engine runs entirely in this tab; events update state directly.
    startedRef.current = true;
    setStreamConnected(true);
    runClientDiscussion(
      id,
      (event) => handleEventRef.current(event),
      { requestCommandApproval }
    ).finally(() => setStreamConnected(false));
  }, [id, discussion, status, folderGrant]);

  useEffect(() => {
    if (
      !nativeAttachmentControllerKey ||
      discussion?.mode !== "build" ||
      !discussion.runnerUrl ||
      !discussion.runnerToken ||
      !discussion.nativeBuildRunId
    ) return;
    const initialRunId = discussion.nativeBuildRunId;
    const initialRequestedAt = discussion.nativeBuildRequestedAt;
    const connection = { url: discussion.runnerUrl, token: discussion.runnerToken };
    let persistedRunId = initialRunId;
    let hasPendingProvenance = Boolean(initialRequestedAt);
    let persistedStatus = discussion.status;
    let persistedPolicy = discussion.buildRunPolicy;
    let cachedObservability: { runId: string; at: number; value: NativeBuildObservability } | undefined;
    let observabilityInFlight: string | null = null;
    let verifiedRunId: string | null = null;
    setNativeAttach({ since: Date.now() });
    const fileLoader = createNativeBuildFileLoader({
      load: async (runId) => await getNativeBuildFiles(connection, runId),
    });
    const controller = createNativeBuildAttachmentController({
      initialSavedRunId: initialRunId,
      resolveRunId: async (savedRunId) => {
        const latestDiscussion = discussionRef.current;
        const requestedAt = latestDiscussion?.nativeBuildRequestedAt ?? initialRequestedAt;
        const latestSavedRunId = latestDiscussion?.nativeBuildRunId ?? savedRunId;
        if (!requestedAt) {
          if (verifiedRunId === latestSavedRunId) {
            const references = await getNativeBuildReferences(connection, discussion.id);
            const newestReference = [...references].sort((left, right) => {
              if (left.createdAt !== right.createdAt) {
                return left.createdAt < right.createdAt ? 1 : -1;
              }
              if (left.runId === right.runId) return 0;
              return left.runId < right.runId ? 1 : -1;
            })[0];
            return newestReference ? newestReference.runId : latestSavedRunId;
          }
          const resolved = await resolveNativeBuildRunId(
            connection,
            latestSavedRunId,
            discussion.id
          );
          verifiedRunId = resolved;
          return resolved;
        }
        const resolved = await resolveNativeBuildRunId(
          connection,
          latestSavedRunId,
          discussion.id,
          fetch,
          { allowMissing: true, requestedAt }
        );
        if (!resolved) {
          throw new Error(`Native Build ${latestSavedRunId} has not been provisioned yet.`);
        }
        verifiedRunId = resolved;
        return resolved;
      },
      load: async (runId) => {
        const cursor = nativeTranscriptRef.current?.runId === runId
          ? nativeTranscriptRef.current.cursor
          : 0;
        const eventsCursor = nativeEventsRef.current?.runId === runId
          ? nativeEventsRef.current.cursor
          : 0;
        // Observability is a large safety/audit snapshot (scanning durable process records on long builds);
        // like files, it loads in the background so it never holds back initial run status, tasks, or model badges.
        const observability = cachedObservability?.runId === runId ? cachedObservability.value : null;
        const needsObservabilityRefresh =
          !cachedObservability ||
          cachedObservability.runId !== runId ||
          Date.now() - cachedObservability.at >= OBSERVABILITY_REFRESH_MS;
        if (needsObservabilityRefresh && observabilityInFlight !== runId) {
          observabilityInFlight = runId;
          void getNativeBuildObservability(connection, runId)
            .then((value) => {
              cachedObservability = { runId, at: Date.now(), value };
              if (nativeAttachmentControllerRef.current !== controller) return;
              setNativeObservability(value);
            })
            .catch(() => {
              // Non-blocking background refresh; retried on the next poll window.
            })
            .finally(() => {
              if (observabilityInFlight === runId) observabilityInFlight = null;
            });
        }
        const [projection, usage, run, events, transcript, activity] =
          await Promise.all([
            getNativeBuild(connection, runId),
            getNativeBuildUsage(connection, runId),
            getNativeRun(connection, runId),
            getNativeBuildEvents(connection, runId, eventsCursor),
            getNativeBuildTranscript(connection, runId, cursor),
            // Checkouts, installs and checks run for minutes with no event; show them as they run.
            getNativeBuildActivity(connection, runId).catch(() => [] as NativeBuildActivity[]),
          ]);
        // Files are slow on large repositories (and can fail transiently); they must never hold back
        // the run status. Use the cached snapshot now and apply a fresh one when it arrives.
        const fileIdentity = nativeBuildFileIdentity(projection);
        const files = fileLoader.peek(runId, fileIdentity);
        if (!files) {
          setNativeFilesLoad((current) => current && !current.error ? current : { since: Date.now() });
          void fileLoader.load(runId, fileIdentity).then(
            (snapshot) => {
              if (nativeAttachmentControllerRef.current !== controller) return;
              setNativeFiles((current) => reconcileNativeBuildFiles(current, runId, snapshot));
              setNativeFilesLoad(null);
            },
            (error: unknown) => {
              if (nativeAttachmentControllerRef.current !== controller) return;
              setNativeFilesLoad({
                since: Date.now(),
                error: `${error instanceof Error ? error.message : String(error)} — retrying`,
              });
            }
          );
        }
        return {
          runState: run.state,
          projection,
          usage,
          run,
          events,
          observability,
          transcript,
          activity,
          files,
        };
      },
      apply: ({ runId, projection, usage, run, events, observability, transcript, activity, files }) => {
        setNativeAttach(null);
        if (runId !== persistedRunId || hasPendingProvenance) {
          const updatedAt = new Date().toISOString();
          const identityPatch = nativeBuildAttachmentIdentityPatch(runId, updatedAt);
          updateDiscussion(discussion.id, identityPatch);
          persistedRunId = runId;
          hasPendingProvenance = false;
          setDiscussion((current) => current
            ? { ...current, ...identityPatch }
            : current);
        }
        const durableStatus = nativeBuildDiscussionStatus(projection);
        const policyPatch = nativeBuildRestorationPolicyPatch(
          { buildRunPolicy: persistedPolicy },
          projection
        );
        const statusChanged = durableStatus !== persistedStatus;
        const policyChanged = "buildRunPolicy" in policyPatch;
        if (statusChanged || policyChanged) {
          const updatedAt = new Date().toISOString();
          const buildStopReason = durableStatus === "completed"
            ? "completed"
            : durableStatus === "stopped"
              ? "blocked"
              : null;
          const buildStoppedAt = durableStatus === "running" ? null : updatedAt;
          updateDiscussion(discussion.id, {
            ...(statusChanged
              ? { status: durableStatus, buildStopReason, buildStoppedAt }
              : {}),
            ...policyPatch,
            updatedAt,
          });
          persistedStatus = durableStatus;
          if (policyChanged) persistedPolicy = policyPatch.buildRunPolicy;
          setStatus(durableStatus);
          setError(null);
          setDiscussion((current) => current
            ? {
                ...current,
                ...(statusChanged
                  ? { status: durableStatus, buildStopReason, buildStoppedAt }
                  : {}),
                ...policyPatch,
                updatedAt,
              }
            : current);
        }

        const handoffs = durableBuildHandoffPanels(projection, run.state);
        setNativeProjection(projection);
        setNativeUsage(usage);
        setNativeRunState(run.state);
        setNativeRunPermissionProfile(run.permissionProfile);
        if (observability) setNativeObservability(observability);
        setNativeActivity(activity);
        const priorEvents = nativeEventsRef.current?.runId === runId ? nativeEventsRef.current.events : [];
        const mergedEvents = events.length === 0 && nativeEventsRef.current?.runId === runId
          ? priorEvents
          : (() => {
              const bySeq = new Map<number, NativeBuildEvent>();
              for (const ev of priorEvents) bySeq.set(ev.sequence, ev);
              for (const ev of events) bySeq.set(ev.sequence, ev);
              return [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
            })();
        const nextEventsCursor = mergedEvents.length > 0 ? mergedEvents[mergedEvents.length - 1]!.sequence : 0;
        const eventsChanged = mergedEvents !== priorEvents || nativeEventsRef.current?.runId !== runId;
        nativeEventsRef.current = { runId, cursor: nextEventsCursor, events: mergedEvents };
        if (eventsChanged) setNativeEvents(mergedEvents);
        setArchitectHandoff(handoffs.architect);
        setVerifierSelection(handoffs.verifier);
        setProjectHandoff(handoffs.project);
        setBuildTasks(
          Object.values(projection.tasks).map((task) => ({
            id: task.id,
            title: task.objective,
            // The poll path left out the generation, so an approved final verification read "Queued".
            status: nativeBuildTaskStatus(task.status, nativeTaskVerificationState(projection, task)),
            worker: task.assignedWorkerId,
            acceptanceCriteria: task.acceptanceCriteria?.map((criterion) => {
              const evidence = task.criterionEvidenceLinks?.find(
                (link) => link.criterionId === criterion.id
              );
              const verdict = projection.reviews[task.id]?.criterionVerdicts?.find(
                (candidate) => candidate.criterionId === criterion.id
              );
              return {
                id: criterion.id,
                text: criterion.text,
                ...(evidence
                  ? {
                      evidence: {
                        evidenceId: evidence.evidenceId,
                        artifactHashes: [...evidence.artifactHashes],
                      },
                    }
                  : {}),
                ...(verdict
                  ? {
                      verdict: {
                        verdict: verdict.verdict,
                        rationale: verdict.rationale,
                        evidenceIds: [...verdict.evidenceIds],
                        ...(verdict.artifactHashes
                          ? { artifactHashes: [...verdict.artifactHashes] }
                          : {}),
                        ...(verdict.acceptedFailures
                          ? {
                              acceptedFailures: verdict.acceptedFailures.map((failure) => ({
                                ...failure,
                              })),
                            }
                          : {}),
                      },
                    }
                  : {}),
              };
            }),
          }))
        );
        setBuildUsage(
          nativeBuildUsageWindow(usage, run.createdAt, (modelId) => {
            try {
              const settings = loadDashboard().settings;
              return getModelPricing(
                modelId,
                settings.modelPricingOverrides,
                settings.discoveredModelMetadata,
              );
            } catch {
              return null;
            }
          })
        );
        const durableActivity = nativeBuildActivityEntries(
          runId,
          events,
          ACTIVITY_LOG_CAP
        );
        setDiagnostics(durableActivity);
        saveDiagnostics(id, durableActivity);

        const nextTranscript = reconcileNativeBuildTranscript(
          nativeTranscriptRef.current,
          runId,
          transcript,
          projection,
          usage
        );
        nativeTranscriptRef.current = nextTranscript;
        streamingRef.current.clear();
        setNativeTranscript(nextTranscript);
        // The checkpoint is authoritative for finalized text turns; keep streaming turns and the
        // latest reasoning/tool turn of still-working sessions so the active card doesn't flicker.
        const activeWorkingSessions = new Set(
          run.state === "running"
            ? observability
              ? (observability.agents ?? [])
                  .filter((agent) => agent.status === "active" &&
                    nativeSessionIsWorking(observability.budget, agent.sessionId))
                  .map((agent) => agent.sessionId)
              : Object.entries(usage.activeSegments ?? {}).flatMap(([segmentId, segment]) => {
                  if ((segment as { durationMs?: unknown } | null)?.durationMs !== undefined) return [];
                  const match = /^active:(?:model|tool):(.+):[^:]+$/.exec(segmentId);
                  return match ? [match[1]!] : [];
                })
            : []
        );
        setLiveModelTurns((current) => retainActiveLiveModelTurns(current, activeWorkingSessions));
        if (files) setNativeFiles((current) => reconcileNativeBuildFiles(current, runId, files));
      },
      schedule: (callback, delayMs) =>
        window.setTimeout(() => void callback(), delayMs),
      cancelScheduled: (handle) => window.clearTimeout(handle as number),
      intervalMs: 2_000,
      onError: (error) => {
        verifiedRunId = null;
        setNativeAttach((current) => ({
          since: current?.since ?? Date.now(),
          error: error instanceof Error ? error.message : String(error),
        }));
      },
      probe: async (runId) => {
        const run = await getNativeRun(connection, runId);
        return `${run.state}:${run.lastSequence}`;
      },
    });

    nativeAttachmentControllerRef.current = controller;
    void controller.start();
    return () => {
      if (nativeAttachmentControllerRef.current === controller) {
        nativeAttachmentControllerRef.current = null;
      }
      controller.cancel();
    };
    // Mutable status, policy, provenance, and authoritative run metadata are
    // reconciled by this controller and must never recreate it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeAttachmentControllerKey]);

  // Stop: abort the engine (it winds down at the next streamed token). If a
  // command approval is pending, deny it so the engine isn't stuck awaiting.
  const handleStop = () => {
    pendingApproval?.resolve("deny");
    if (
      discussion?.mode === "build" &&
      discussion.runnerUrl &&
      discussion.runnerToken &&
      discussion.nativeBuildRunId
    ) {
      void commandNativeRun(
        { url: discussion.runnerUrl, token: discussion.runnerToken },
        discussion.nativeBuildRunId,
        "pause",
        `pause:${Date.now()}`,
        "user"
      ).catch((stopError) => {
        setError(
          stopError instanceof Error
            ? stopError.message
            : "Could not pause Runner V2."
        );
      });
    }
    stopDiscussion(id);
  };

  // Single-model chat: store the next user turn and re-arm the run effect,
  // which answers the newest unanswered turn.
  const handleChatSend = (text: string): boolean => {
    let updated: Discussion | undefined;
    try {
      updated = sendChatMessage(id, text);
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Couldn't send the message");
      return false;
    }
    if (!updated) return false;
    setMessages(
      (getDiscussionData(id)?.messages ?? []).map((m) => ({
        id: m.id,
        round: m.round,
        modelId: m.modelId,
        role: m.role,
        modelName:
          m.role === "user"
            ? "You"
            : modelNames[m.modelId] ?? getModelDisplayName(m.modelId),
        content: m.content,
      }))
    );
    setDiscussion(updated);
    setError(null);
    notifiedRef.current = false;
    startedRef.current = false;
    setStatus("pending");
    return true;
  };

  // Restart: wipe the previous run's output and re-queue; the run effect
  // picks the discussion up again as soon as status returns to "pending".
  const handleRestart = () => {
    let restarted: Discussion | undefined;
    try {
      restarted = restartDiscussion(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't restart");
      return;
    }
    if (restarted) setDiscussion(restarted);
    streamingRef.current.clear();
    notifiedRef.current = false;
    // The store keeps user notes through a restart — reload what's left.
    setMessages(
      (getDiscussionData(id)?.messages ?? []).map((m) => ({
        id: m.id,
        round: m.round,
        modelId: m.modelId,
        role: m.role,
        modelName:
          m.modelId === "user"
            ? "Your note"
            : modelNames[m.modelId] ?? getModelDisplayName(m.modelId),
        content: m.content,
      }))
    );
    setFinalResult(null);
    setError(null);
    setBuildTasks([]);
    setBuildUsage(
      discussion?.mode === "build"
        ? createBuildUsageWindow(new Date().toISOString())
        : null
    );
    setBuildStopReport(null);
    setBuildToolReviewReport(null);
    setNativePermissions([]);
    setNativeUsage(null);
    setNativeObservability(null);
    setNativeProjection(null);
    setNativeRunPermissionProfile(null);
    nativeTranscriptRef.current = null;
    nativeEventsRef.current = null;
    setNativeTranscript(null);
    setNativeFiles(null);
    setBuildContextState(EMPTY_BUILD_CONTEXT_PANEL_STATE);
    setBuildSkillEvents([]);
    setWrittenFiles([]);
    setCommandRuns([]);
    setRepoStatus(null);
    setRepoDiff(null);
    setRepoWorkflow(null);
    setDiagnostics([]);
    clearDiagnostics(id);
    setConvergenceScore(null);
    setCurrentRound(0);
    startedRef.current = false;
    setStatus("pending");
  };

  // Resume: keep everything already generated and continue from the failure
  // point. The engine skips rounds/models that already have saved responses
  // (so a judge-stage network error resumes straight at the judge); a build
  // re-plans over the kept transcript and the files already on disk.
  const handleResume = async () => {
    if (resumeBusy) return;
    const latestDiscussion = withResolvedRunnerToken(getDiscussionById(id) ?? discussionRef.current ?? discussion) ?? discussion;
    if (
      latestDiscussion?.mode === "build" &&
      latestDiscussion.runnerUrl &&
      latestDiscussion.runnerToken &&
      latestDiscussion.nativeBuildRunId
    ) {
      setResumeBusy(true);
      setError(null);
      try {
        const connection = {
          url: latestDiscussion.runnerUrl,
          token: latestDiscussion.runnerToken,
        };
        const nativeRun = await getNativeRun(
          connection,
          latestDiscussion.nativeBuildRunId
        );
        if (nativeRun.state === "paused") {
          // Models changed while the Build was running apply now, before it continues.
          const { applyNativeBuildCrew } = await import("@/lib/client/native-build-engine");
          await applyNativeBuildCrew(connection, latestDiscussion, latestDiscussion.nativeBuildRunId);
          await commandNativeRun(
            connection,
            latestDiscussion.nativeBuildRunId,
            "resume",
            `resume:explicit:${nativeRun.lastSequence + 1}`
          );
        }
        const continued = continueDiscussion(id);
        if (continued) setDiscussion(continued);
        notifiedRef.current = false;
        setError(null);
        setFinalResult(null);
        setBuildStopReport(null);
        setBuildToolReviewReport(null);
        setNativeRunState("running");
        setStatus("running");
        nativeAttachmentControllerRef.current?.wake();
        return;
      } catch (resumeError) {
        setError(
          resumeError instanceof Error
            ? resumeError.message
            : "Could not resume the native Build."
        );
        return;
      } finally {
        setResumeBusy(false);
      }
    }
    const continued = continueDiscussion(id);
    if (continued) setDiscussion(continued);
    notifiedRef.current = false;
    setError(null);
    setFinalResult(null);
    setBuildStopReport(null);
    setBuildToolReviewReport(null);
    setBuildContextState(EMPTY_BUILD_CONTEXT_PANEL_STATE);
    setNativeUsage(null);
    setNativeObservability(null);
    setNativeProjection(null);
    setNativeRunPermissionProfile(null);
    nativeTranscriptRef.current = null;
    nativeEventsRef.current = null;
    setNativeTranscript(null);
    setNativeFiles(null);
    startedRef.current = false;
    setStatus("pending");
  };

  const handleArchitectHandoff = async (runtimeId: string) => {
    const latestDiscussion = withResolvedRunnerToken(getDiscussionById(id) ?? discussionRef.current ?? discussion) ?? discussion;
    if (
      !latestDiscussion?.runnerUrl ||
      !latestDiscussion.runnerToken ||
      !latestDiscussion.nativeBuildRunId
    ) {
      setArchitectHandoffError("This session has no runner connection; reconnect the runner and try again.");
      return;
    }
    setArchitectHandoffPending(runtimeId);
    setArchitectHandoffError(null);
    try {
      // Refresh saved credentials and account-peer tokens for the crew AND the selected runtime
      // without prematurely rewriting the crew or closing the pending Architect handoff offer.
      const { refreshNativeBuildRuntimeConfigs } = await import("@/lib/client/native-build-engine");
      await refreshNativeBuildRuntimeConfigs(
        { url: latestDiscussion.runnerUrl, token: latestDiscussion.runnerToken },
        latestDiscussion,
        [runtimeId],
      );
      await selectNativeArchitectHandoff(
        { url: latestDiscussion.runnerUrl, token: latestDiscussion.runnerToken },
        latestDiscussion.nativeBuildRunId,
        runtimeId,
        `architect-handoff:${latestDiscussion.nativeBuildRunId}:${runtimeId}`,
        fetch, undefined, architectHandoff?.requiredSequence
      );
      setArchitectHandoff(null);
      await handleResume();
    } catch (handoffError) {
      setArchitectHandoffError(
        handoffError instanceof Error
          ? handoffError.message
          : "Could not select the Architect runtime."
      );
    } finally {
      setArchitectHandoffPending(null);
    }
  };

  const handleVerifierSelection = async (runtimeId: string) => {
    const latestDiscussion = withResolvedRunnerToken(getDiscussionById(id) ?? discussionRef.current ?? discussion) ?? discussion;
    if (
      !latestDiscussion?.runnerUrl ||
      !latestDiscussion.runnerToken ||
      !latestDiscussion.nativeBuildRunId
    ) {
      // Never a silent no-op: the owner clicked and must see why nothing happened (tunnel run).
      setVerifierSelectionError("This session has no runner connection; reconnect the runner and try again.");
      return;
    }
    setVerifierSelectionPending(runtimeId);
    setVerifierSelectionError(null);
    try {
      // Same as the Architect handoff: credentials and models saved since the pause reach the run first.
      const { applyNativeBuildCrew } = await import("@/lib/client/native-build-engine");
      await applyNativeBuildCrew(
        { url: latestDiscussion.runnerUrl, token: latestDiscussion.runnerToken },
        latestDiscussion,
        latestDiscussion.nativeBuildRunId,
      );
      // A busy runner must not leave the button hanging; the answer is idempotent, so a retry is safe.
      const projection = await selectNativeVerifierRuntime(
        { url: latestDiscussion.runnerUrl, token: latestDiscussion.runnerToken },
        latestDiscussion.nativeBuildRunId,
        runtimeId,
        `verifier-handoff:${latestDiscussion.nativeBuildRunId}:${runtimeId}`,
        fetch, AbortSignal.timeout(VERIFIER_SELECTION_TIMEOUT_MS), verifierSelection?.requiredSequence,
      );
      setNativeProjection(projection);
      setVerifierSelection(null);
      nativeAttachmentControllerRef.current?.wake();
    } catch (selectionError) {
      setVerifierSelectionError(
        selectionError instanceof DOMException && selectionError.name === "TimeoutError"
          ? "The runner did not answer in time; it may still be busy. Try again."
          : selectionError instanceof Error
            ? selectionError.message
            : "Could not select the independent verifier runtime."
      );
    } finally {
      setVerifierSelectionPending(null);
    }
  };

  const handleExtendRepairCycles = async (
    additionalRepairPlans: number,
    idempotencyKey: string,
  ) => {
    if (
      !discussion?.runnerUrl ||
      !discussion.runnerToken ||
      !discussion.nativeBuildRunId
    ) return;
    try {
      const projection = await extendNativeRepairCycles(
        { url: discussion.runnerUrl, token: discussion.runnerToken },
        discussion.nativeBuildRunId,
        { additionalRepairPlans, idempotencyKey },
      );
      setNativeProjection(projection);
      setError(null);
      nativeAttachmentControllerRef.current?.wake();
    } catch (extensionError) {
      setError(
        extensionError instanceof Error
          ? extensionError.message
          : "Could not extend the repair budget."
      );
    }
  };

  const handleProjectHandoff = async (choice: NativeProjectHandoffChoice) => {
    if (
      !discussion?.runnerUrl ||
      !discussion.runnerToken ||
      !discussion.nativeBuildRunId
    ) return;
    try {
      const projection = await selectNativeProjectHandoff(
        { url: discussion.runnerUrl, token: discussion.runnerToken },
        discussion.nativeBuildRunId,
        choice,
        `project-handoff:${discussion.nativeBuildRunId}:${choice}`
      );
      setNativeProjection(projection);
      setProjectHandoff(null);
      nativeAttachmentControllerRef.current?.wake();
    } catch (handoffError) {
      setError(
        handoffError instanceof Error
          ? handoffError.message
          : "Could not complete the final project handoff."
      );
    }
  };

  const handleNativePermission = async (
    requestId: string,
    decision: "approved" | "denied"
  ) => {
    if (!discussion?.runnerUrl || !discussion.runnerToken) return;
    try {
      await decideNativePermission(
        { url: discussion.runnerUrl, token: discussion.runnerToken },
        requestId,
        decision,
        `${decision}:${requestId}`
      );
      setNativePermissions((previous) =>
        previous.filter((item) => item.requestId !== requestId)
      );
    } catch (permissionError) {
      setError(
        permissionError instanceof Error
          ? permissionError.message
          : "Could not decide the native tool permission."
      );
    }
  };

  const handleArchitectQuestionAnswer = async (
    questionId: string,
    version: number,
    answer: string,
    idempotencyKey: string,
  ) => {
    if (
      !discussion?.runnerUrl ||
      !discussion.runnerToken ||
      !discussion.nativeBuildRunId
    ) {
      throw new Error("This Build is not connected to Runner V2.");
    }
    const projection = await answerNativeArchitectQuestion(
      { url: discussion.runnerUrl, token: discussion.runnerToken },
      discussion.nativeBuildRunId,
      questionId,
      { expectedVersion: version, answer, idempotencyKey },
    );
    setNativeProjection(projection);
    nativeAttachmentControllerRef.current?.wake();
  };

  const handleNoteFileSelection = (files: FileList | readonly File[] | null) => {
    const selected = Array.from(files ?? []);
    if (selected.length === 0) return;
    const merged = [...noteFiles, ...selected];
    if (discussion?.nativeBuildRunId) {
      const issue = validateBuildComposerFiles(merged);
      if (issue) {
        setError(issue);
        return;
      }
    }
    setError(null);
    setNoteFiles(merged);
  };

  const removeNoteFile = (index: number) => {
    setNoteFiles((prev) => prev.filter((_, i) => i !== index));
  };

  // Active native Builds receive durable text guidance. Browser-memory notes
  // remain only for legacy execution and finished follow-up passes.
  const submitNote = async () => {
    const submittedDraft = noteDraft;
    const note = submittedDraft.trim();
    if (!note && noteFiles.length === 0) return;
    if (noteSending) return;

    setNoteSending(true);
    try {
      if (!discussion) throw new Error("Discussion not found.");
      const resolvedRoute = await resolveBuildNoteSubmissionRoute(
        discussion,
        nativeProjection,
        async () => {
          if (
            !discussion.runnerUrl ||
            !discussion.runnerToken ||
            !discussion.nativeBuildRunId
          ) {
            throw new Error("Reconnect Runner V2 before sending guidance or starting a follow-up Build.");
          }
          return await getNativeBuild(
            { url: discussion.runnerUrl, token: discussion.runnerToken },
            discussion.nativeBuildRunId,
          );
        },
      );
      const deliveryMode = resolvedRoute.mode;
      if (resolvedRoute.projection !== nativeProjection) {
        setNativeProjection(resolvedRoute.projection);
      }

      let routedChangeText: string | null = null;
      if (discussion.nativeBuildRunId && deliveryMode !== "memory_queue") {
        if (!discussion.runnerUrl || !discussion.runnerToken) {
          throw new Error("Reconnect Runner V2 to route this message.");
        }
        const prepared = await prepareBuildUserAttachments(note, noteFiles);
        const guidanceText = prepared.text;
        const displayText = prepared.attachments.length
          ? `${guidanceText}\n\nAttached: ${prepared.attachments.map((file) => file.filename).join(", ")}`
          : guidanceText;
        const messageId = `native-message:${crypto.randomUUID()}`;
        const classification = await classifyNativeBuildUserMessage(
          { url: discussion.runnerUrl, token: discussion.runnerToken },
          discussion.nativeBuildRunId,
          { text: guidanceText, messageId, attachments: prepared.attachments,
            history: messages.filter((item) => item.id.startsWith("native-message:"))
              .slice(-6)
              .map((item) => ({ role: item.modelId === "user" ? "user" as const : "assistant" as const, content: item.content.slice(0, 1200) })),
          },
        );
        if (classification.intent !== "change") {
          if (!classification.reply) throw new Error("The runner returned no answer.");
          const round = messages.reduce((max, item) => Math.max(max, item.round), 0) + 1;
          const createdAt = new Date().toISOString();
          insertMessage({ id: `${messageId}:user`, discussionId: id, round, modelId: "user", role: "user", content: displayText, createdAt });
          insertMessage({ id: `${messageId}:assistant`, discussionId: id, round, modelId: discussion.judgeModelId ?? "architect", role: "assistant", content: classification.reply, createdAt });
          setMessages((current) => [...current,
            { id: `${messageId}:user`, round, modelId: "user", modelName: "You", content: displayText },
            { id: `${messageId}:assistant`, round, modelId: discussion.judgeModelId ?? "architect", modelName: classification.intent === "check" ? "Read-only inspection" : "Architect", content: classification.reply! },
          ]);
          setNoteDraft((current) => preserveEditedBuildNoteDraft(current, submittedDraft));
          setNoteFiles([]);
          setError(null);
          return;
        }
        // Preserve the model's visual observations for the durable Architect plan.
        const changeText = classification.visualEvidence
          ? `${guidanceText}\n\n${classification.visualEvidence}`
          : guidanceText;
        routedChangeText = changeText;
        if (deliveryMode === "native_active") {
        if (!changeText) throw new Error("Enter a request or attach a file.");
        const identity = resolveBuildGuidanceIdentity(
          noteDeliveryIdentityRef.current,
          changeText,
          () => crypto.randomUUID(),
        );
        noteDeliveryIdentityRef.current = identity;
        const delivered = await submitNativeBuildNote(
          id,
          changeText,
          {
            guidanceId: identity.guidanceId,
            idempotencyKey: identity.idempotencyKey,
          },
        );
        setNativeProjection(delivered.projection);
        nativeAttachmentControllerRef.current?.wake();
        setMessages((previous) => previous.some((message) => message.id === delivered.message.id)
          ? previous
          : [
              ...previous,
              {
                id: delivered.message.id,
                round: delivered.message.round,
                modelId: "user",
                modelName: "Your guidance",
                content: changeText,
              },
            ]);
        noteDeliveryIdentityRef.current = null;
        setNoteDraft((current) => preserveEditedBuildNoteDraft(current, submittedDraft));
        setNoteFiles([]);
        setError(null);
        return;
        }
      }

      let noteForArchitect = discussion.nativeBuildRunId
        ? routedChangeText ?? await buildGuidanceWithTextFiles(note, noteFiles)
        : note;
      let addedAttachments: AttachmentSummary[] = [];
      if (noteFiles.length > 0 && !discussion.nativeBuildRunId) {
        const savedAttachments = await Promise.all(
          noteFiles.map((file) => saveAttachmentFile(file))
        );
        addedAttachments = addDiscussionAttachments(
          id,
          savedAttachments.map((attachment) => attachment.id)
        );
        const fresh = getDiscussionData(id);
        if (fresh) {
          setDiscussion(fresh.discussion);
          setAttachments(fresh.attachments);
        } else {
          setAttachments((prev) =>
            mergeAttachmentSummaries(prev, addedAttachments)
          );
        }
        const filenames = savedAttachments
          .map((attachment) => attachment.filename)
          .join(", ");
        const fileNote = `Attached files for this follow-up pass: ${filenames}.`;
        noteForArchitect = note ? `${note}\n\n${fileNote}` : fileNote;
      }

      const saved = addBuildNote(id, noteForArchitect);
      setNoteDraft((current) => preserveEditedBuildNoteDraft(current, submittedDraft));
      setNoteFiles([]);
      setMessages((prev) => [
        ...prev,
        {
          id: saved.id,
          round: saved.round,
          modelId: "user",
          modelName: "Your note",
          content: noteForArchitect,
        },
      ]);
      if (
        deliveryMode === "follow_up" ||
        status === "completed" ||
        status === "stopped" ||
        status === "failed"
      ) {
        const continued = continueDiscussion(id, true);
        if (continued) setDiscussion(continued);
        notifiedRef.current = false;
        setFinalResult(null);
        setError(null);
        setBuildStopReport(null);
        setBuildToolReviewReport(null);
        setBuildContextState(EMPTY_BUILD_CONTEXT_PANEL_STATE);
        setNativeUsage(null);
        setNativeObservability(null);
        setNativeProjection(null);
        startedRef.current = false;
        setStatus("pending");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't send the guidance");
    } finally {
      setNoteSending(false);
    }
  };

  // Export the whole conversation — meta, every round's responses, and the
  // final answer — as one Markdown file.
  const downloadTranscript = () => {
    if (!discussion) return;
    if (discussion.mode === "build") {
      downloadMarkdown(
        `${fileSlug(discussion.topic)}-transcript.md`,
        buildBuildTranscriptMarkdown(discussion.topic, buildAttachmentView.messages)
      );
      return;
    }
    if (discussion.mode === "chat") {
      const turns = chatTurns(
        discussion.topic,
        messages.map((message) => ({
          id: message.id,
          round: message.round,
          role: message.role ?? "assistant",
          content: message.content,
          createdAt: "",
        }))
      );
      const chatModel = discussion.judgeModelId ?? "";
      const modelName = modelNames[chatModel] ?? getModelDisplayName(chatModel);
      const lines = [
        `# ${discussion.topic.split("\n")[0]!.slice(0, 120)}`,
        "",
        `- **Model:** ${modelName}`,
        `- **Date:** ${new Date(discussion.createdAt).toLocaleString()}`,
        "",
      ];
      for (const turn of turns) {
        lines.push(`## ${turn.role === "user" ? "You" : modelName}`, "", turn.content, "");
      }
      downloadMarkdown(`${fileSlug(discussion.topic)}-chat.md`, lines.join("\n"));
      return;
    }
    const nameOf = (modelId: string) =>
      modelId === "user"
        ? "Your note"
        : modelNames[modelId] ?? getModelDisplayName(modelId);

    const lines: string[] = [`# ${discussion.topic}`, ""];
    lines.push(`- **Mode:** ${getModeLabel(discussion.mode)}`);
    lines.push(`- **Effort:** ${discussion.effort}`);
    lines.push(
      `- **Date:** ${new Date(discussion.createdAt).toLocaleString()}`
    );
    try {
      const ids = JSON.parse(discussion.modelIds) as string[];
      lines.push(`- **Participants:** ${ids.map(nameOf).join(", ")}`);
    } catch {
      // unreadable participant list — leave it out of the export
    }
    if (discussion.judgeModelId) {
      lines.push(
        `- **Judge:** ${nameOf(discussion.judgeModelId)}`
      );
    }

    let lastRound: number | null = null;
    for (const msg of [...messages].sort((a, b) => a.round - b.round)) {
      if (!msg.content || msg.streaming) continue;
      if (msg.round !== lastRound) {
        lastRound = msg.round;
        lines.push("", `## Round ${msg.round}`);
      }
      lines.push("", `### ${msg.modelName}`, "", msg.content);
    }

    if (finalResult) {
      lines.push(
        "",
        `## Final answer (confidence ${finalResult.confidence}/10)`,
        "",
        finalResult.answer
      );
      if (finalResult.dissent.length > 0) {
        lines.push(
          "",
          "### Remaining disagreements",
          "",
          ...finalResult.dissent.map((d) => `- ${d}`)
        );
      }
    }

    downloadMarkdown(
      `${fileSlug(discussion.topic)}-transcript.md`,
      `${lines.join("\n")}\n`
    );
  };

  const downloadNativeAudit = async () => {
    if (
      !discussion?.runnerUrl ||
      !discussion.runnerToken ||
      !discussion.nativeBuildRunId
    ) return;
    try {
      const audit = await getNativeBuildAudit(
        { url: discussion.runnerUrl, token: discussion.runnerToken },
        discussion.nativeBuildRunId
      );
      downloadJson(`${fileSlug(discussion.topic)}-runner-v2-audit.json`, audit);
    } catch (auditError) {
      setError(
        auditError instanceof Error
          ? auditError.message
          : "Could not export the Runner V2 audit."
      );
    }
  };

  const participantIds = useMemo<string[]>(() => {
    if (!discussion) return [];
    try {
      return JSON.parse(discussion.modelIds) as string[];
    } catch {
      return [];
    }
  }, [discussion]);

  // Build runtime identities distinguish the same provider/model configured at
  // different reasoning efforts. They are also used for historical turns.
  const buildRuntimeEfforts = useMemo<Record<string, string>>(() => {
    if (!discussion || discussion.mode !== "build") return {};
    const crew = buildCrewFromDiscussion(discussion);
    if (!crew) return {};
    return Object.fromEntries(selectBuildCrewRuntimes(crew).runtimes.map(
      (runtime) => [runtime.runtimeId, runtime.reasoningEffort]
    ));
  }, [discussion]);

  // The verifier the owner set in Settings, as a runner runtime id.
  const configuredVerifierRuntimeId = useMemo<string | null>(() => {
    if (!discussion || discussion.mode !== "build") return null;
    const crew = buildCrewFromDiscussion(discussion);
    return crew ? selectBuildCrewRuntimes(crew).reviewerRuntimeId : null;
  }, [discussion]);

  const accentMap = useMemo(
    () => buildAccentMap(participantIds),
    [participantIds]
  );

  const buildAttachmentView = selectNativeBuildAttachmentView({
    authoritativeRunId: discussion?.nativeBuildRunId,
    legacyMessages: messages,
    legacyFiles: persistedFiles,
    nativeTranscript,
    nativeFiles,
  });
  const nativeCliAttempts = useMemo(() => {
    if (!nativeProjection || nativeProjection.runId !== discussion?.nativeBuildRunId) return [];
    return cliAttemptViews(nativeEvents, {
      taskTitles: Object.fromEntries(Object.values(nativeProjection.tasks).map((task) => [task.id, task.objective])),
      evidence: nativeObservability?.runId === nativeProjection.runId ? nativeObservability.evidence : undefined,
    });
  }, [discussion?.nativeBuildRunId, nativeEvents, nativeObservability, nativeProjection]);
  const currentNativeFiles = buildAttachmentView.nativeFiles;
  const nativeArtifactFiles = currentNativeFiles ? buildAttachmentView.files.map((file) => ({
    ...file,
    language: languageOf(file.path),
  })) : [];
  const legacyArtifactFiles = currentNativeFiles ? [] : buildAttachmentView.files.map((file) => ({
    ...file,
    language: languageOf(file.path),
  }));
  const buildTranscriptMessages = discussion?.mode === "build"
    ? [...buildAttachmentView.messages, ...messages.filter((message) =>
        message.id.startsWith("native-message:") &&
        !buildAttachmentView.messages.some((nativeMessage) => nativeMessage.id === message.id))]
    : messages;
  const hasNativeAttachment = buildAttachmentView.nativeAttached;
  const effectiveNativeUsage = nativeObservability?.budget ?? nativeUsage;
  const fallbackModelName = nativeProjection ? "Model unavailable" : "Loading model…";
  const activeNativeAgents = status === "running" || status === "pending"
    ? (nativeObservability?.agents ?? []).filter(
        (agent) =>
          agent.status === "active" &&
          nativeSessionIsWorking(effectiveNativeUsage, agent.sessionId)
      )
    : [];
  const activeWorkingSessionIds = new Set(activeNativeAgents.map((agent) => agent.sessionId));
  const nativeLiveTranscriptMessages = visibleLiveModelTurns(liveModelTurns, activeWorkingSessionIds)
    .map((turn, index) => {
      const identity = nativeActorModelIdentity(
        turn.actor, turn.sessionId, nativeProjection, effectiveNativeUsage
      );
      const role = `${turn.actor.role[0].toUpperCase()}${turn.actor.role.slice(1)}`;
      return {
        id: turn.id,
        sessionId: turn.sessionId,
        modelId: identity?.runtimeId ?? `native:${turn.actor.role}:${turn.actor.id}`,
        modelName: `${role} · ${identity?.modelName ?? fallbackModelName}`,
        ...(identity?.taskId ? { taskId: identity.taskId } : {}),
        ...(identity?.taskTitle ? { taskTitle: identity.taskTitle } : {}),
        content: turn.content,
        segments: turn.segments,
        streaming: turn.streaming,
        liveActive: turn.streaming || (!turn.content && activeWorkingSessionIds.has(turn.sessionId)),
        round: (buildTranscriptMessages.at(-1)?.round ?? 0) + index + 1,
        ordinal: index,
      };
    });

  // Lead participants (Architect/Judge) that aren't among the
  // workers in modelIds — they'd otherwise never appear in the Team row even
  // though they're the most important models. Rendered as standalone chips,
  // role-labelled, before the workers. If a lead IS in participantIds (the
  // non-build judge case), it keeps its inline gavel and is skipped here.
  const leadChips = useMemo<
    Array<{ modelId: string; role: string }>
  >(() => {
    if (!discussion) return [];
    const leads: Array<{
      modelId: string;
      role: string;
    }> = [];
    const isBuild = discussion.mode === "build";
    if (
      discussion.judgeModelId &&
      !participantIds.includes(discussion.judgeModelId)
    ) {
      leads.push({
        modelId: discussion.judgeModelId,
        role: isBuild ? "Architect" : "Judge",
      });
    }
    return leads;
  }, [discussion, participantIds]);

  const activeModelNames = buildTranscriptMessages
    .filter((m) => m.streaming)
    .map((m) => m.modelName);
  const workspaceTasks = useMemo<WorkspaceTask[]>(() => {
    const revisionSummary = planRevisionSummary(nativeProjection);
    const addedIds = new Set(revisionSummary.addedTaskIds);
    const modifiedIds = new Set(revisionSummary.modifiedTaskIds);
    const evidenceById = new Map(
      (nativeObservability?.evidence ?? []).map((entry) => [entry.id, entry])
    );
    return buildTasks.map((task) => {
      const native = nativeProjection?.tasks[task.id];
      const runtimeId = task.worker
        ? nativeProjection?.runtime.workerAssignments[task.worker]?.runtimeId
        : undefined;
      const planCtx = taskPlanContext(nativeProjection, task.id);
      const revisionTag: WorkspaceTask["revisionTag"] = revisionSummary.isMidRunRevision
        ? addedIds.has(task.id)
          ? "added"
          : modifiedIds.has(task.id)
            ? "modified"
            : undefined
        : undefined;
      const latestReview = planCtx.latestReview
        ? {
            ...planCtx.latestReview,
            reviewer: planCtx.latestReview.reviewer
              ? getModelDisplayName(planCtx.latestReview.reviewer)
              : undefined,
          }
        : undefined;
      const criteria = (task.acceptanceCriteria ?? []).map((criterion) => {
        const record = criterion.evidence
          ? evidenceById.get(criterion.evidence.evidenceId)
          : undefined;
        if (!record) return criterion;
        const { fact } = record;
        if (fact.kind === "command") {
          const commandText = [fact.command, ...fact.args].filter(Boolean).join(" ");
          const statusText = fact.timedOut
            ? "Timed out"
            : fact.cancelled
              ? "Cancelled"
              : fact.exitCode === 0
                ? "exit 0"
                : fact.exitCode !== null
                  ? `exit ${fact.exitCode}`
                  : fact.signal
                    ? `signal ${fact.signal}`
                    : undefined;
          return {
            ...criterion,
            evidenceMeta: {
              kind: fact.kind,
              label: fact.label,
              command: commandText,
              exitCode: fact.exitCode,
              summary: statusText,
            },
          };
        }
        if (fact.kind === "browser_snapshot") {
          return {
            ...criterion,
            evidenceMeta: {
              kind: fact.kind,
              label: fact.label,
              summary: `Snapshot: ${fact.title || fact.url}`,
            },
          };
        }
        if (fact.kind === "browser_screenshot") {
          return {
            ...criterion,
            evidenceMeta: {
              kind: fact.kind,
              label: fact.label,
              summary: `Screenshot (${Math.max(1, Math.round(fact.byteLength / 1024))} KB)`,
            },
          };
        }
        return {
          ...criterion,
          evidenceMeta: {
            kind: fact.kind,
            label: fact.label,
            summary: `${fact.consoleErrorCount} console error${fact.consoleErrorCount === 1 ? "" : "s"}, ${fact.networkFailureCount} network failure${fact.networkFailureCount === 1 ? "" : "s"}`,
          },
        };
      });
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        // Worker ids are runner-internal; show only the model behind one.
        worker: runtimeId ? getModelDisplayName(runtimeId) : undefined,
        kind: task.kind ?? native?.kind,
        retired: native && nativeProjection ? nativeTaskRetirement(nativeProjection, native) : undefined,
        dependencies: native?.dependencies ?? [],
        attempt: native?.attempt,
        failureReason: cliTaskFailureText(native?.failureReason),
        conflictPaths: native?.conflictPaths,
        changeSetId: native?.changeSetId,
        integrationRevision: native?.integrationRevision,
        criteria,
        phaseId: planCtx.phaseId,
        phasePurpose: planCtx.phasePurpose,
        requirementIds: planCtx.requirementIds,
        definitionOfDone: planCtx.definitionOfDone,
        writableSurfaces: planCtx.writableSurfaces,
        forbiddenSurfaces: planCtx.forbiddenSurfaces,
        unblocks: planCtx.unblocksTaskIds,
        revisionTag,
        latestReview,
      };
    });
  }, [buildTasks, nativeProjection, nativeObservability]);
  const latestDiagnostic = diagnostics[0];
  const isActive = !ACTIVE_STATUSES.has(status);
  const liveActivity =
    activeModelNames.length > 0
      ? `Generating: ${activeModelNames.join(", ")}`
      : latestDiagnostic?.message ?? "Orchestrating…";

  // Locked store: without this the page would sit on the loading spinner
  // forever (discussion stays null until the store is unlocked).
  if (status === "locked") {
    return (
      <div className="mx-auto max-w-md rounded-xl border bg-card p-6 text-center shadow-sm">
        <h2 className="font-display text-xl font-semibold">Storage is locked</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Your data is encrypted. Open{" "}
          <a href="/settings?tab=storage" className="underline">
            Settings → Storage
          </a>{" "}
          and enter your passphrase, then return to this discussion.
        </p>
      </div>
    );
  }

  if (status === "not_found") {
    return (
      <div className="mx-auto max-w-lg rounded-xl border bg-card p-6 shadow-sm">
        <div className="text-center">
          <h2 className="font-display text-xl font-semibold">Discussion unavailable</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {notFoundRunnerConnected
              ? notFoundRunnerBuilds.length > 0
                ? "This discussion is not in this browser's storage. Your connected Runner has these Builds ready to open:"
                : "This discussion is not in this browser's storage, and the connected Runner has no recorded Builds."
              : "This discussion is not in this browser's storage. Open your Workspace or connect a local Runner to load active Builds."}
          </p>
        </div>
        {notFoundRunnerBuilds.length > 0 && (
          <div className="mt-4 space-y-2 text-left">
            {notFoundRunnerBuilds.map((build) => {
              const badgeClass =
                build.status === "completed"
                  ? "bg-success/15 text-success"
                  : build.status === "failed"
                    ? "bg-destructive/15 text-destructive"
                    : build.status === "stopped"
                      ? "bg-warning/15 text-warning"
                      : "bg-primary/15 text-primary";
              const badgeLabel =
                build.status === "completed"
                  ? "Done"
                  : build.status === "failed"
                    ? "Failed"
                    : build.status === "stopped"
                      ? "Stopped"
                      : "Running";
              return (
                <Link
                  key={build.id}
                  href={`/discussion?id=${encodeURIComponent(build.id)}`}
                  className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 transition-colors hover:bg-accent"
                >
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 block text-sm font-medium leading-snug text-foreground">
                      {build.topic}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      Build · {build.nativeBuildRunId ?? build.id}
                    </span>
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badgeClass}`}
                  >
                    {badgeLabel}
                  </span>
                </Link>
              );
            })}
          </div>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3 text-sm">
          <Link href="/" className="font-medium text-foreground underline underline-offset-4">
            Open Workspace
          </Link>
          {!notFoundRunnerConnected && (
            <>
              <span aria-hidden="true" className="text-muted-foreground">·</span>
              <Link href="/connect" className="font-medium text-foreground underline underline-offset-4">
                Connect Runner
              </Link>
            </>
          )}
        </div>
      </div>
    );
  }

  if (status === "failed" && !discussion) {
    return (
      <div className="mx-auto max-w-md rounded-xl border bg-card p-6 text-center shadow-sm">
        <h2 className="font-display text-xl font-semibold">Discussion failed to load</h2>
        <p className="mt-2 text-sm text-destructive">
          {error ?? "An unexpected storage error prevented this discussion from loading."}
        </p>
        <a href="/settings?tab=storage" className="mt-3 inline-block text-sm underline">
          Open Storage settings
        </a>
      </div>
    );
  }

  if (!discussion) {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-muted border-t-primary" />
        <p className="mt-4 text-muted-foreground">Loading discussion…</p>
      </div>
    );
  }

  const sessionActions = (
    <>
      {shouldShowBuildPauseAction({
        status,
        streamConnected,
        nativeRunId: discussion.nativeBuildRunId,
        nativeRunnerConfigured: Boolean(discussion.runnerUrl && discussion.runnerToken),
        nativeStatus: nativeProjection?.status,
        nativeRunState,
      }) && (
        <Button
          variant={discussion?.nativeBuildRunId ? "outline" : "destructive"}
          size="sm"
          onClick={handleStop}
          title={discussion?.nativeBuildRunId
            ? "Pause at a durable checkpoint; Resume continues from there"
            : undefined}
        >
          <Square className="h-3.5 w-3.5" aria-hidden="true" />
          {/* A Runner V2 build is paused, never ended, by this button (handleStop sends "pause"). */}
          {discussion?.nativeBuildRunId ? "Pause" : "Stop"}
        </Button>
      )}
      {(status === "stopped" || status === "failed") && !streamConnected &&
        !(discussion?.nativeBuildRunId && !nativeProjection) && (
        <>
          {/* An owner gate (plan/spec approval or process recovery) is resolved in "Needs you"; Resume cannot pass it. */}
          {!nativeBuildPauseDescription(nativeProjection, nativeRunState)?.waitingForOwner && !ownerRecovery?.quarantined && <Button
            size="sm"
            onClick={handleResume}
            disabled={
              resumeBusy ||
              projectHandoff !== null ||
              architectHandoff !== null ||
              verifierSelection !== null
            }
            title="Continue from where the run stopped — already-generated work is kept"
          >
            {resumeBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {resumeBusy ? "Resuming…" : "Resume"}
          </Button>}
          <Button
            size="sm"
            variant="outline"
            onClick={handleRestart}
            title="Start over from scratch — wipes the previous run's output"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Restart
          </Button>
        </>
      )}
      <Button
        variant="ghost"
        size="icon"
        className="h-9 w-9"
        onClick={requestNotificationPermission}
        aria-label="Notify me when it finishes"
        title="Notify me when it finishes"
      >
        <Bell className="h-4 w-4" aria-hidden="true" />
      </Button>
    </>
  );

  const runnerReconnectBanner = runnerReconnectNeeded ? (
    <div role="alert" className="mb-4 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
      Reconnect: run `aiboard` again in this project and open the link it prints. This tab no longer has the session credential for its Runner, so it cannot reach the existing Build or chat session.
    </div>
  ) : null;

  const errorBanner = error ? (
    <div role="alert" className="rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
      {error}
    </div>
  ) : null;

  const modelLabel = (modelId: string) =>
    modelNames[modelId] ?? getModelDisplayName(modelId);

  if (discussion.mode === "build") {
    const steeringView = runnerSteeringLedgerView(nativeProjection);
    const pause = nativeBuildPauseDescription(nativeProjection, nativeRunState);
    // Until the first runner snapshot arrives, the saved discussion status may be stale.
    const nativeLoading = Boolean(discussion.nativeBuildRunId && !nativeProjection);
    const nativeConnection = discussion.runnerUrl && discussion.runnerToken
      ? { url: discussion.runnerUrl, token: discussion.runnerToken }
      : undefined;
    const acceptProjection = (updated: NativeBuildProjection) =>
      setNativeProjection((current) =>
        current?.runId === updated.runId && current.lastSequence > updated.lastSequence
          ? current
          : updated
      );
    const decisions: WorkspaceDecision[] = [];
    if (ownerRecovery?.quarantined) {
      decisions.push({
        id: "owner-process-recovery",
        node: (
          <OwnerProcessRecoveryCard
            snapshot={ownerRecovery}
            connection={nativeConnection}
            onSnapshot={(updated) => setOwnerRecovery(updated.quarantined ? updated : null)}
            onRecovered={(resumed) => {
              setOwnerRecovery(null);
              if (resumed) {
                setNativeRunState("running");
                setStatus("running");
              }
              nativeAttachmentControllerRef.current?.wake();
            }}
          />
        ),
      });
    }
    if (nativeProjection && pause && nativeProjection.pauseReason?.reason === "plan_start_required") {
      decisions.push({
        id: "plan-start",
        node: (
          <NativePlanStartCard
            projection={nativeProjection}
            connection={nativeConnection}
            onProjection={(updated) => {
              acceptProjection(updated);
              nativeAttachmentControllerRef.current?.wake();
            }}
            onOpenPlan={() => setBuildView({ kind: "plan" })}
            onSelectTask={(taskId) => setBuildView({ kind: "task", taskId })}
          />
        ),
      });
    }
    if (nativeProjection && pause && nativeProjection.pauseReason?.reason === "planning_source_missing") {
      decisions.push({
        id: "planning-source",
        node: (
          <DecisionCard
            title="Confirm what the Architect should build"
            actions={
              <>
                <Button
                  size="sm"
                  disabled={!nativeConnection || specificationBusy}
                  onClick={() => {
                    if (!nativeConnection || !discussion.nativeBuildRunId) return;
                    setSpecificationBusy(true);
                    setSpecificationError(null);
                    void registerNativePlanningSource(nativeConnection, discussion.nativeBuildRunId, {
                      approvedSource: requestSpecificationSource(discussion.topic),
                      idempotencyKey: `source-approval:${discussion.nativeBuildRunId}:request`,
                    })
                      .then((updated) => {
                        acceptProjection(updated);
                        nativeAttachmentControllerRef.current?.wake();
                      })
                      .catch((error: unknown) => setSpecificationError(error instanceof Error ? error.message : String(error)))
                      .finally(() => setSpecificationBusy(false));
                  }}
                >
                  {specificationBusy ? "Registering…" : "Use my Build request"}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setBuildView({ kind: "overview" })}>
                  Use a different document
                </Button>
              </>
            }
          >
            <p>
              This Build plans only from an approved specification. Your request is the natural
              one: <span className="italic">&ldquo;{discussion.topic.length > 160 ? `${discussion.topic.slice(0, 160)}…` : discussion.topic}&rdquo;</span>
            </p>
            {specificationError && <p role="alert" className="text-destructive">{specificationError}</p>}
          </DecisionCard>
        ),
      });
    }
    // A repair-issue pause had no card at all, so the run sat paused with nothing to answer (tunnel run).
    const repairIssueId = nativeProjection && pause && nativeProjection.pauseReason?.reason.startsWith("repair_issue_paused:")
      ? nativeProjection.pauseReason.reason.slice("repair_issue_paused:".length)
      : undefined;
    if (nativeProjection && repairIssueId && nativeConnection && discussion.nativeBuildRunId) {
      const issue = nativeProjection.repairIssues?.[repairIssueId];
      const detail = nativeProjection.pauseReason?.detail ?? "";
      const cause = /^repair:(budget_exhausted|external_blocker|approach_failed):/.exec(detail)?.[1];
      const explanation = detail.replace(/^repair:[a-z_]+:/, "");
      const runId = discussion.nativeBuildRunId;
      const answer = (call: () => Promise<NativeBuildProjection>) => {
        setRepairIssueBusy(true);
        setRepairIssueError(null);
        void call()
          .then((updated) => {
            acceptProjection(updated);
            nativeAttachmentControllerRef.current?.wake();
          })
          .catch((error: unknown) => setRepairIssueError(error instanceof Error ? error.message : String(error)))
          .finally(() => setRepairIssueBusy(false));
      };
      decisions.push({
        id: `repair-issue:${repairIssueId}`,
        node: (
          <DecisionCard
            title={cause === "external_blocker" ? "A repair is waiting on something outside the Build" : "A repair ran out of attempts"}
            actions={
              cause === "external_blocker" ? (
                <Button
                  size="sm"
                  disabled={repairIssueBusy}
                  onClick={() => answer(() => clearNativeRepairExternalBlocker(nativeConnection, runId, repairIssueId, { idempotencyKey: `repair-blocker-cleared:${repairIssueId}:${nativeProjection.lastSequence}` }))}
                >
                  {repairIssueBusy ? "Resuming…" : "It's resolved, continue"}
                </Button>
              ) : (
                <>
                  {[1, 2].map((additionalCycles) => (
                    <Button
                      key={additionalCycles}
                      size="sm"
                      variant={additionalCycles === 1 ? "default" : "outline"}
                      disabled={repairIssueBusy}
                      onClick={() => answer(() => extendNativeRepairIssueBudget(nativeConnection, runId, repairIssueId, { additionalCycles, idempotencyKey: `repair-issue-extend:${repairIssueId}:${nativeProjection.lastSequence}:${additionalCycles}` }))}
                    >
                      {repairIssueBusy ? "Resuming…" : `Allow ${additionalCycles} more attempt${additionalCycles === 1 ? "" : "s"}`}
                    </Button>
                  ))}
                </>
              )
            }
          >
            <p>{explanation || "The Build paused on a repair."}</p>
            {issue && <p className="text-muted-foreground">Used {issue.used} of {issue.limit} attempts{issue.rootCause ? ` for ${issue.rootCause}` : ""}.</p>}
            <p className="text-muted-foreground">
              Continuing gives the Architect a turn to recheck, re-plan or repair. To steer it, add guidance
              in the box below before you continue.
            </p>
            {repairIssueError && <p role="alert" className="text-destructive">{repairIssueError}</p>}
          </DecisionCard>
        ),
      });
    }
    if (steeringView.activeQuestion) {
      decisions.push({
        id: "architect-question",
        node: (
          <RunnerV2SteeringPanel
            projection={nativeProjection}
            onAnswerQuestion={handleArchitectQuestionAnswer}
            section="question"
          />
        ),
      });
    }
    if (pendingApproval) {
      decisions.push({
        id: "command-approval",
        node: (
          <DecisionCard
            title="The Architect wants to run a command"
            tone="info"
            actions={
              <>
                <Button size="sm" onClick={() => pendingApproval.resolve("allow")}>
                  Allow once
                </Button>
                <Button size="sm" variant="outline" onClick={() => pendingApproval.resolve("allow-all")}>
                  Allow all this run
                </Button>
                <Button size="sm" variant="outline" onClick={() => pendingApproval.resolve("deny")}>
                  Deny
                </Button>
              </>
            }
          >
            {pendingApproval.reason && <p>{pendingApproval.reason}</p>}
            <pre className="overflow-x-auto rounded-md bg-background/70 p-2 font-mono text-xs text-foreground">
              $ {pendingApproval.command}
            </pre>
          </DecisionCard>
        ),
      });
    }
    for (const permission of nativePermissions) {
      decisions.push({
        id: `permission-${permission.requestId}`,
        node: (
          <DecisionCard
            title="Runner permission required"
            tone={permission.destructive || permission.credentialChange ? "danger" : "warn"}
            actions={
              <>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleNativePermission(permission.requestId, "approved")}
                >
                  Approve once
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleNativePermission(permission.requestId, "denied")}
                >
                  Deny
                </Button>
              </>
            }
          >
            <p>
              {permission.actor} requests <code>{permission.toolName}</code> ({permission.capability}).
              {permission.outsideWorkspace ? " This accesses a path outside the project." : ""}
              {permission.external ? " This affects an external system." : ""}
              {permission.destructive ? " This operation is destructive." : ""}
              {permission.credentialChange ? " This changes credentials." : ""}
            </p>
          </DecisionCard>
        ),
      });
    }
    if (verifierSelection) {
      decisions.push({
        id: "verifier-selection",
        node: (
          <DecisionCard
            title="Choose an independent verifier to continue"
            actions={orderVerifierCandidates(verifierSelection.candidateRuntimeIds, configuredVerifierRuntimeId).map((runtimeId) => {
              const cooldown = verifierCandidateCooldown(nativeProjection, runtimeId, verifierCooldownClock);
              return (
                <Button
                  key={runtimeId}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={verifierSelectionPending !== null || cooldown !== null}
                  title={cooldown
                    ? `${cooldown.failureKind === "usage_limit" ? "Usage limit reached" : "Provider failed"}; the runner retries it after ${new Date(cooldown.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
                    : undefined}
                  onClick={() => void handleVerifierSelection(runtimeId)}
                >
                  {verifierSelectionPending === runtimeId ? "Selecting…" : formatRuntimeChoiceLabel(runtimeId)}
                  {runtimeId === configuredVerifierRuntimeId && (
                    <span className="ml-1 text-xs text-muted-foreground">(your verifier)</span>
                  )}
                  {cooldown && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      (until {new Date(cooldown.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})
                    </span>
                  )}
                </Button>
              );
            })}
          >
            <p>{verifierSelectionReasonText(verifierSelection.reason)}</p>
            {verifierSelection.requiredCapabilities.length > 0 && (
              <p className="text-xs">
                Required capabilities: {verifierSelection.requiredCapabilities.join(", ")}
              </p>
            )}
            <p className="text-xs">
              It must not have authored an accepted change. The Architect&apos;s own model is allowed and reviews in a fresh context.
            </p>
            {verifierSelectionError && (
              <p role="alert" className="text-destructive">{verifierSelectionError}</p>
            )}
          </DecisionCard>
        ),
      });
    }
    if (architectHandoff) {
      decisions.push({
        id: "architect-handoff",
        node: (
          <DecisionCard
            title="Select the Architect runtime to continue"
            actions={architectHandoff.candidateRuntimeIds.map((runtimeId) => (
              <Button
                key={runtimeId}
                type="button"
                size="sm"
                variant="outline"
                disabled={architectHandoffPending !== null}
                onClick={() => void handleArchitectHandoff(runtimeId)}
              >
                {architectHandoffPending === runtimeId ? "Switching…" : formatRuntimeChoiceLabel(runtimeId)}
              </Button>
            ))}
          >
            <p>{architectHandoff.reason}</p>
            {architectHandoffError && (
              <p role="alert" className="text-destructive">{architectHandoffError}</p>
            )}
          </DecisionCard>
        ),
      });
    }
    if (projectHandoff) {
      const knownDefects = projectHandoff.knownDefects ?? [];
      // VF8: final-verification checks that still failed at the repair limit are known defects too.
      const verificationDefects = projectHandoff.verificationKnownDefects ?? [];
      const defectCount = projectHandoffKnownDefectCount(projectHandoff);
      decisions.push({
        id: "project-handoff",
        node: (
          <DecisionCard
            title={defectCount
              ? `The Architect has finished with ${defectCount} known defect${defectCount === 1 ? "" : "s"}`
              : "The Architect has finished — choose the handoff"}
            tone={defectCount ? "warn" : "success"}
            actions={
              <>
                {defectCount > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setNoteDraft(knownDefectRepairNote(knownDefects, verificationDefects))}
                  >
                    Repair first
                  </Button>
                )}
                {projectHandoff.options.includes("apply_to_project") && (
                  <Button type="button" size="sm" onClick={() => void handleProjectHandoff("apply_to_project")}>
                    Apply to project
                  </Button>
                )}
                {projectHandoff.options.includes("keep_integration_branch") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleProjectHandoff("keep_integration_branch")}
                  >
                    Keep integration branch
                  </Button>
                )}
              </>
            }
          >
            <p className="whitespace-pre-wrap">{projectHandoff.summary}</p>
            {projectHandoff.verification && <VerificationSummary summary={projectHandoff.verification} />}
            {knownDefects.length > 0 && (
              <div className="space-y-1">
                <p className="font-medium">Shipped unrepaired:</p>
                <ul className="list-disc space-y-1 pl-5">
                  {knownDefects.map((defect) => (
                    <li key={`${defect.taskId}/${defect.findingId}`}>
                      {defect.claim}
                      {defect.location && <span className="text-muted-foreground"> ({defect.location})</span>}
                      <span className="block text-xs text-muted-foreground">Architect: {defect.rationale}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-xs">Repair first puts a repair request in the guidance box for you to send.</p>
              </div>
            )}
            {knownDefects.length === 0 && verificationDefects.length > 0 && (
              <p className="text-xs">Repair first puts a repair request in the guidance box for you to send.</p>
            )}
            <p className="text-xs">
              Applying first performs a Git dry run. If your project has conflicting
              local changes, Runner V2 leaves it untouched and keeps this decision open.
            </p>
          </DecisionCard>
        ),
      });
    }

    const banner = (
      <>
        {runnerReconnectBanner}
        {errorBanner}
        {folderGrant === "needed" && status !== "completed" && status !== "failed" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning-soft p-4 text-sm">
            <p>
              This build writes into the folder <strong>{folderHandle?.name}</strong>. The
              browser needs you to re-grant access before the run can start.
            </p>
            <div className="flex gap-2">
              <Button size="sm" onClick={grantFolderAccess}>
                Grant folder access
              </Button>
              <Button size="sm" variant="outline" onClick={() => setFolderGrant("ready")}>
                Continue without folder
              </Button>
            </div>
          </div>
        )}
        {pause && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm ${pause.waitingForOwner ? "border-warning/50 bg-warning-soft" : "border-border bg-muted/50"}`}
          >
            <p className="font-semibold">{pause.title}</p>
            <p className="text-muted-foreground">{pause.detail}</p>
          </div>
        )}
        {!pause && !nativeLoading && shouldShowBuildStopFallback({
          stopReason: discussion.buildStopReason,
          status,
          hasStopReport: Boolean(buildStopReport),
          hasArchitectHandoff: Boolean(architectHandoff),
          hasProjectHandoff: Boolean(projectHandoff),
        }) &&
          discussion.buildStopReason && (
            <p className="rounded-xl border border-warning/40 bg-warning-soft px-4 py-3 text-sm">
              {buildStopFallbackMessage(discussion.buildStopReason)} Resume starts a
              fresh budget window and keeps the current checkpoint (task graph, files,
              and repo/GitHub refs).
            </p>
          )}
      </>
    );

    const composer = (
      <form
        className="rounded-[22px] border border-border/70 bg-card/90 px-3 pb-2 pt-2 shadow-sm transition-colors focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20"
        onSubmit={(event) => {
          event.preventDefault();
          void submitNote();
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          const pasted = files.length ? files : Array.from(event.clipboardData.items)
            .filter((item) => item.kind === "file")
            .map((item) => item.getAsFile())
            .filter((file): file is File => file !== null);
          if (pasted.length && discussion.nativeBuildRunId) {
            event.preventDefault();
            handleNoteFileSelection(pasted);
          }
        }}
        onDragOver={(event) => { if (discussion.nativeBuildRunId) event.preventDefault(); }}
        onDrop={(event) => {
          if (discussion.nativeBuildRunId && event.dataTransfer.files.length) {
            event.preventDefault();
            handleNoteFileSelection(event.dataTransfer.files);
          }
        }}
      >
        <BuildNoteDraftField
          compact
          value={noteDraft}
          onChange={setNoteDraft}
          onSubmit={() => void submitNote()}
        />
        {noteFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-1 pb-2 pt-1">
            {noteFiles.map((file, index) => (
              <span
                key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-2 py-1 text-xs text-muted-foreground"
              >
                <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="max-w-44 truncate">{file.name}</span>
                <button
                  type="button"
                  className="rounded p-0.5 hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => removeNoteFile(index)}
                  aria-label={`Remove ${file.name}`}
                  disabled={noteSending}
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <input
              ref={noteFileInputRef}
              type="file"
              multiple
              accept={discussion.nativeBuildRunId
                ? ".txt,.md,.mdx,.json,.jsonl,.yaml,.yml,.toml,.xml,.csv,.tsv,.log,.ini,.cfg,.conf,.env,.ts,.tsx,.js,.jsx,.mjs,.cjs,.css,.scss,.html,.py,.go,.rs,.java,.cs,.sql,.sh,.ps1,.bat,.cmd,.diff,.patch,text/*,.png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf"
                : undefined}
              className="hidden"
              onChange={(event) => {
                handleNoteFileSelection(event.currentTarget.files);
                event.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              onClick={() => noteFileInputRef.current?.click()}
              disabled={noteSending}
              aria-label="Attach files, screenshots, or PDFs"
              title={noteAttachmentNotice ?? "Attach files"}
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
            <span className="truncate text-[11px] text-muted-foreground">
              {discussion.nativeBuildRunId
                ? "Message · automatically routed"
                : "Follow-up request"}
            </span>
          </div>
          <Button
            type="submit"
            size="icon"
            className="h-9 w-9 shrink-0 rounded-full"
            title="Send message"
            aria-label={noteSending ? "Sending" : "Send build message"}
            disabled={noteSending || (!noteDraft.trim() && noteFiles.length === 0)}
          >
            {noteSending ? <span className="text-xs">…</span> : <ArrowUp className="h-4 w-4" aria-hidden="true" />}
          </Button>
        </div>
      </form>
    );

    const overview = (
      <div className="space-y-6">
        <BuildTranscriptFeed
          messages={[...buildTranscriptMessages, ...nativeLiveTranscriptMessages]}
          active={isActive}
          runtimeEfforts={buildRuntimeEfforts}
          cliAttempts={nativeCliAttempts.length > 0 ? <CliAttemptsPanel attempts={nativeCliAttempts} /> : undefined}
          activeActors={isActive ? activeNativeAgents
            .slice(0, 8)
            .map((agent) => {
              const identity = nativeActorModelIdentity(
                agent.actor, agent.sessionId, nativeProjection, effectiveNativeUsage
              );
              return {
                id: agent.sessionId,
                role: agent.actor.role,
                name: identity?.modelName ?? fallbackModelName,
                ...(identity?.runtimeId ? { modelId: identity.runtimeId } : {}),
                ...(identity?.taskId ? { taskId: identity.taskId } : {}),
                ...(identity?.taskTitle ? { taskTitle: identity.taskTitle } : {}),
              };
            }) : []}
          runnerActivity={isActive ? nativeActivity.map((step) => ({
            ...step,
            ...(step.taskId && nativeProjection?.tasks[step.taskId]
              ? { taskTitle: nativeProjection.tasks[step.taskId]!.objective }
              : {}),
          })) : []}
          onDownload={downloadTranscript}
        />
        {discussion.nativeBuildRunId && !nativeProjection && (
          <LoadingNotice
            label="Loading the build from the runner"
            detail={nativeAttach?.error
              ? `Last attempt failed: ${nativeAttach.error}. Retrying every few seconds.`
              : "Reading run status, plan, tasks, and usage."}
            since={nativeAttach?.since}
          />
        )}
        {finalResult && !hasNativeAttachment && (
          <BuildResultCard
            answer={finalResult.answer}
            confidence={finalResult.confidence}
            dissent={finalResult.dissent}
            topic={discussion.topic}
            discussionId={discussion.id}
          />
        )}
      </div>
    );

    const fileCount = currentNativeFiles ? nativeArtifactFiles.length : legacyArtifactFiles.length;
    const filesView = (
      <div className="space-y-6">
        <DiscussionAttachments attachments={attachments} />
        {discussion.nativeBuildRunId && (nativeFilesLoad || (!currentNativeFiles && !nativeProjection)) && (
          <LoadingNotice
            label={currentNativeFiles ? "Refreshing project files" : "Reading project files from the runner"}
            detail={nativeFilesLoad?.error ?? "Large repositories can take a while; the rest of the page keeps updating."}
            since={nativeFilesLoad?.since ?? nativeAttach?.since}
          />
        )}
        {currentNativeFiles && (
          <ArtifactPanel files={nativeArtifactFiles} snapshot={currentNativeFiles.snapshot} />
        )}
        {shouldShowLegacyBuildFileFallback({
          hasNativeFiles: Boolean(currentNativeFiles),
          hasFinalResult: Boolean(finalResult),
          legacyFileCount: legacyArtifactFiles.length,
          streamConnected,
        }) && (
          <div className="space-y-3">
            <p className="rounded-xl border border-dashed px-4 py-3 text-sm text-muted-foreground">
              Files produced so far — the build didn&apos;t finish. Download them, or
              attach a runner in Session settings and Resume.
            </p>
            <ArtifactPanel files={legacyArtifactFiles} />
          </div>
        )}
        <BuildTaskBoard
          tasks={[]}
          files={writtenFiles}
          commands={commandRuns}
          folderName={discussion.projectFolderName}
        />
        {!currentNativeFiles && !nativeFilesLoad && !(discussion.nativeBuildRunId && !nativeProjection) && legacyArtifactFiles.length === 0 && writtenFiles.length === 0 && commandRuns.length === 0 && (
          <p className="text-sm text-muted-foreground">No files or commands yet.</p>
        )}
      </div>
    );

    const buildAlerts: BuildAlert[] = buildNativeBuildAlerts({
      runId: discussion.nativeBuildRunId,
      diagnostics,
      uiError: error,
      attachError: nativeAttach?.error,
      events: nativeEvents,
      projection: nativeProjection,
      observability: nativeObservability,
    });

    const crew = buildCrewFromDiscussion(discussion);
    const cliRunningTails: CliRunningTail[] = cliLiveTails(liveModelTurns).map((tail) => {
      const turn = liveModelTurns.find((candidate) => candidate.sessionId === tail.sessionId && candidate.actor.id === tail.workerId);
      const identity = turn ? nativeActorModelIdentity(turn.actor, turn.sessionId, nativeProjection, effectiveNativeUsage) : null;
      return {
        ...tail,
        name: identity?.modelName ?? "CLI worker",
        ...(identity?.taskTitle ? { taskTitle: identity.taskTitle } : {}),
      };
    });
    const crewModelLabel = (modelId: string) =>
      formatModelChoiceLabel(modelId, modelNames[modelId]);
    const withEffort = (member: { modelId: string; reasoningEffort: Parameters<typeof getReasoningLabel>[0] }) =>
      member.reasoningEffort === "default"
        ? crewModelLabel(member.modelId)
        : `${crewModelLabel(member.modelId)} (${getReasoningLabel(member.reasoningEffort).toLowerCase()})`;
    // No workers means the Architect's model implements the tasks.
    const workerNames = crew
      ? crew.workers.length > 0 ? crew.workers.map(withEffort) : [withEffort(crew.architect)]
      : participantIds.map(crewModelLabel);
    return (
      <BuildWorkspace
        topic={discussion.topic}
        runPaused={Boolean(pause)}
        statusPill={
          <StatusPill
            status={
              nativeLoading
                ? "connecting"
                : pause?.waitingForOwner
                ? "waiting_for_owner"
                : pause
                  ? "paused"
                  : status === "running"
                    ? "building"
                    : status
            }
          />
        }
        crew={{
          architect: crew ? withEffort(crew.architect) : undefined,
          workers: workerNames,
          verifiers: crew?.reviewer ? [withEffort(crew.reviewer)] : [],
        }}
        runnerChip={
          <RunnerChip
            url={discussion.runnerUrl ?? null}
            token={discussion.runnerToken ?? null}
            isActive={isActive}
            onManage={
              !isActive && !streamConnected
                ? () => setBuildView({ kind: "settings" })
                : undefined
            }
          />
        }
        actions={sessionActions}
        notifications={<BuildEventCenter scope={`${discussion.id}:${discussion.nativeBuildRunId ?? "legacy"}`} events={buildAlerts} />}
        live={isActive ? liveActivity : null}
        banner={banner}
        tasks={workspaceTasks}
        view={buildView}
        onViewChange={setBuildView}
        overview={overview}
        plan={
          <BuildPlanView
            projection={nativeProjection}
            usage={effectiveNativeUsage ?? undefined}
            connection={discussion.runnerUrl && discussion.runnerToken
              ? { url: discussion.runnerUrl, token: discussion.runnerToken }
              : undefined}
            onProjection={(updated) => setNativeProjection((current) =>
              current?.runId === updated.runId && current.lastSequence > updated.lastSequence
                ? current : updated)}
            onSelectTask={(taskId) => setBuildView({ kind: "task", taskId })}
          />
        }
        planBadge={nativeProjection?.planning?.plan?.currentRevisionId}
        files={filesView}
        fileCount={fileCount}
        transcript={
          <BuildTranscriptPanel
            messages={buildTranscriptMessages}
            accentMap={accentMap}
            onDownload={downloadTranscript}
          />
        }
        activity={
          <div className="space-y-6">
            <h2 className="text-base font-semibold">Run activity &amp; diagnostics</h2>
            <DiscussionDiagnostics
              entries={diagnostics}
              connected={streamConnected}
              active={isActive}
              variant="sidebar"
              roundLabel="turn"
              showEntryTokenUsage={false}
            />
            {discussion.nativeBuildRunId && <RunnerV2SteeringPanel projection={nativeProjection} section="ledger" />}
            <NativePlanningPanel
              projection={nativeProjection}
              usage={effectiveNativeUsage ?? undefined}
              connection={discussion.runnerUrl && discussion.runnerToken
                ? { url: discussion.runnerUrl, token: discussion.runnerToken }
                : undefined}
              onProjection={(updated) => setNativeProjection((current) =>
                current?.runId === updated.runId && current.lastSequence > updated.lastSequence
                  ? current : updated)}
            />
            <RunnerV2ObservabilityPanel
              snapshot={nativeObservability}
              projection={nativeProjection}
              connection={discussion.runnerUrl && discussion.runnerToken
                ? { url: discussion.runnerUrl, token: discussion.runnerToken }
                : undefined}
              onDownloadAudit={discussion.nativeBuildRunId ? () => void downloadNativeAudit() : undefined}
              onExtendRepairCycles={discussion.nativeBuildRunId ? handleExtendRepairCycles : undefined}
            />
            {!discussion.nativeBuildRunId && buildStopReport && <BuildStopReportPanel report={buildStopReport} />}
            {!discussion.nativeBuildRunId && buildToolReviewReport && <BuildToolReviewPanel report={buildToolReviewReport} />}
            <BuildTranscriptPanel messages={buildTranscriptMessages} accentMap={accentMap} onDownload={downloadTranscript} />
          </div>
        }
        settings={
          <DiscussionSessionSettings
            discussion={discussion}
            enabledModels={enabledModels}
            attachments={attachments}
            canEdit={!isActive && !streamConnected}
            onSave={handleSessionSettingsSave}
            runPermissionProfile={nativeRunPermissionProfile}
            onRunnerChange={handleRunnerChange}
          />
        }
        decisions={decisions}
        composer={composer}
        details={
          <>
            <section aria-labelledby="details-crew-title" className="space-y-2 text-sm">
              <h3 id="details-crew-title" className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                Crew
              </h3>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
                <dt className="flex items-center gap-1.5 text-muted-foreground">
                  <RoleGlyph role="architect" /> Architect
                </dt>
                <dd>{crew ? withEffort(crew.architect) : "—"}</dd>
                <dt className="flex items-center gap-1.5 text-muted-foreground">
                  <RoleGlyph role="worker" /> Workers
                </dt>
                <dd>{workerNames.length > 0 ? workerNames.join(", ") : "—"}</dd>
                <dt className="flex items-center gap-1.5 text-muted-foreground">
                  <RoleGlyph role="verifier" /> Verifier
                </dt>
                <dd>
                  {crew?.reviewer
                    ? `${withEffort(crew.reviewer)}, falls back to another model when unavailable`
                    : discussion.buildAlwaysRequireIndependentVerifier
                      ? "Independent model required"
                      : "Chosen by the runner"}
                </dd>
              </dl>
            </section>
            <section aria-labelledby="details-runner-title" className="space-y-2 text-sm">
              <h3 id="details-runner-title" className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                Runner
              </h3>
              <RunnerChip
                url={discussion.runnerUrl ?? null}
                token={discussion.runnerToken ?? null}
                isActive={isActive}
              />
              {!isActive && !streamConnected && (
                <button
                  type="button"
                  className="block text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                  onClick={() => setBuildView({ kind: "settings" })}
                >
                  Change runner in Session settings
                </button>
              )}
            </section>
            <EnvironmentInventoryPanel projection={nativeProjection} />
            <CliAttemptsPanel attempts={nativeCliAttempts} tails={cliRunningTails} />
            <BuildRunStats
              status={status}
              policy={discussion.buildRunPolicy ?? "finish"}
              budgetUsd={discussion.buildBudgetUsd ?? 0}
              timeLimitMinutes={discussion.buildTimeLimitMinutes ?? 120}
              stopReason={discussion.buildStopReason}
              branch={repoWorkflow?.pushedBranch ?? repoStatus?.currentBranch ?? null}
              prUrl={repoWorkflow?.prUrl ?? null}
              usage={buildUsage}
              projectHandoffRequested={Boolean(projectHandoff)}
              compact
            />
            <RepoWorkflowPanel status={repoStatus} diff={repoDiff} workflow={repoWorkflow} />
            {discussion.nativeBuildRunId && (
              <Button variant="outline" size="sm" onClick={() => void downloadNativeAudit()}>
                <Download className="h-4 w-4" aria-hidden="true" />
                Download run audit
              </Button>
            )}
          </>
        }
      />
    );
  }

  if (discussion.mode === "chat") {
    const chatModelId = participantIds[0] ?? discussion.judgeModelId ?? "";
    const chatModelName = chatModelId ? modelLabel(chatModelId) : "Model";
    const threadMessages: ChatThreadMessage[] = [
      { id: `${discussion.id}:opening`, role: "user", content: discussion.topic },
      ...messages
        .map((message, index) => ({ message, index }))
        .sort((a, b) =>
          a.message.round !== b.message.round
            ? a.message.round - b.message.round
            : a.message.role === b.message.role
              ? a.index - b.index
              : a.message.role === "user"
                ? -1
                : 1
        )
        .map(({ message }) => ({
          id: message.id,
          role: message.role === "user" ? ("user" as const) : ("assistant" as const),
          content: message.content,
          modelName: message.role === "user" ? undefined : chatModelName,
          streaming: message.streaming,
        })),
    ];
    const replying = isActive;
    const interrupted = (status === "failed" || status === "stopped") && !streamConnected;
    const settingsOpen = activeTab === "settings";
    return (
      <div className="mx-auto max-w-3xl">
        <header className="mb-6 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/"
              aria-label="Back to workspace"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Link>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold" title={discussion.topic}>
                {discussion.topic}
              </h1>
              <p className="truncate text-xs text-muted-foreground">
                {chatModelName}
                {replying ? " · replying…" : status === "failed" ? " · reply failed" : status === "stopped" ? " · stopped" : ""}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {interrupted && (
              <Button size="sm" onClick={handleResume}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9"
              onClick={downloadTranscript}
              aria-label="Download conversation as Markdown"
              title="Download conversation as Markdown"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9"
              aria-expanded={settingsOpen}
              aria-controls="chat-settings"
              onClick={() => setActiveTab(settingsOpen ? "activity" : "settings")}
              aria-label="Chat settings"
              title="Chat settings"
            >
              <Settings2 className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </header>
        {runnerReconnectBanner}
        {errorBanner}
        {settingsOpen && (
          <div id="chat-settings" className="mb-6">
            <DiscussionSessionSettings
              discussion={discussion}
              enabledModels={enabledModels}
              attachments={attachments}
              canEdit={!isActive && !streamConnected}
              onSave={handleSessionSettingsSave}
              runPermissionProfile={nativeRunPermissionProfile}
              onRunnerChange={handleRunnerChange}
            />
          </div>
        )}
        <DiscussionAttachments attachments={attachments} />
        {discussion.chatRunnerTools && discussion.runnerUrl && discussion.runnerToken && (
          <RunnerChatOperations
            discussionId={discussion.id}
            runnerUrl={discussion.runnerUrl}
            runnerToken={discussion.runnerToken}
            replying={replying}
          />
        )}
        <ChatThread
          messages={threadMessages}
          running={replying}
          canSend={!replying}
          sendHint={
            interrupted
              ? "The last reply didn't finish. Retry it, or send another message."
              : null
          }
          onSend={handleChatSend}
          onStop={handleStop}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto grid max-w-[90rem] gap-6 pb-16 xl:grid-cols-[minmax(0,1fr)_360px] xl:items-start xl:pb-0">
      <div className="min-w-0 space-y-6">
        <header className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Workspace
            </Link>
            <div className="flex flex-wrap items-center justify-end gap-2">{sessionActions}</div>
          </div>
          <h1 className={cnTopic(discussion.topic.length)} title={discussion.topic}>
            {discussion.topic}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill status={status} />
            <MetaChip>{getModeLabel(discussion.mode)}</MetaChip>
            <MetaChip>{discussion.effort} effort</MetaChip>
            {convergenceScore != null && (
              <MetaChip>Convergence {convergenceScore.toFixed(1)}/10</MetaChip>
            )}
          </div>
          {(participantIds.length > 0 || leadChips.length > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {leadChips.map((lead) => (
                <span
                  key={lead.modelId}
                  className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-accent/60 py-1 pl-1 pr-2.5"
                  title={`${lead.role}: ${modelLabel(lead.modelId)}`}
                >
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary/15 text-primary">
                    <Gavel className="h-3 w-3" aria-hidden="true" />
                  </span>
                  <span className="text-xs font-medium">{modelLabel(lead.modelId)}</span>
                  <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">
                    {lead.role}
                  </span>
                </span>
              ))}
              {participantIds.map((modelId) => {
                const accent = accentFor(accentMap, modelId);
                const isJudge = discussion.judgeModelId === modelId;
                return (
                  <span
                    key={modelId}
                    className="inline-flex items-center gap-1.5 rounded-full border bg-background/50 py-1 pl-1 pr-2.5"
                    title={isJudge ? "Final judge" : undefined}
                  >
                    <span className={cnChip(accent.chipBg, accent.text)}>
                      {modelMonogram(modelId)}
                    </span>
                    <span className="text-xs font-medium">{modelLabel(modelId)}</span>
                    {isJudge && <Gavel className="h-3 w-3 text-muted-foreground" aria-label="Judge" />}
                  </span>
                );
              })}
            </div>
          )}
          {isActive && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>Round {Math.max(currentRound, 0)} of {maxRounds}</span>
                <span className="truncate" aria-live="polite">{liveActivity}</span>
              </div>
              <ProgressBar value={currentRound} max={maxRounds} />
            </div>
          )}
        </header>

        {runnerReconnectBanner}
        {errorBanner}

        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-5">
          <TabsList>
            <TabsTrigger value="activity">Conversation</TabsTrigger>
            <TabsTrigger value="settings">Session settings</TabsTrigger>
          </TabsList>

          <TabsContent value="activity" className="space-y-6">
            {finalResult && (
              <FinalAnswerCard
                answer={finalResult.answer}
                confidence={finalResult.confidence}
                dissent={finalResult.dissent}
                topic={discussion.topic}
              />
            )}
            <DiscussionAttachments attachments={attachments} />
            <section aria-labelledby="transcript-title" className="space-y-5">
              <div className="flex items-center gap-3">
                <h2
                  id="transcript-title"
                  className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground"
                >
                  {finalResult ? "Transcript" : "Live discussion"}
                </h2>
                <span className="h-px flex-1 bg-border" aria-hidden="true" />
                {messages.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={downloadTranscript}
                    title="Download the whole conversation as one Markdown file"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Download .md
                  </Button>
                )}
              </div>
              <DiscussionTimeline messages={messages} accentMap={accentMap} />
            </section>
          </TabsContent>

          <TabsContent value="settings">
            <DiscussionSessionSettings
              discussion={discussion}
              enabledModels={enabledModels}
              attachments={attachments}
              canEdit={!isActive && !streamConnected}
              onSave={handleSessionSettingsSave}
              runPermissionProfile={nativeRunPermissionProfile}
              onRunnerChange={handleRunnerChange}
            />
          </TabsContent>
        </Tabs>
      </div>

      <aside aria-label="Activity log" className="hidden xl:sticky xl:top-20 xl:block xl:self-start">
        <DiscussionDiagnostics
          entries={diagnostics}
          connected={streamConnected}
          active={isActive}
          variant="sidebar"
          roundLabel="round"
          showEntryTokenUsage
        />
      </aside>

      <div className="xl:hidden">
        <DiscussionDiagnostics
          entries={diagnostics}
          connected={streamConnected}
          active={isActive}
          variant="footer"
          roundLabel="round"
          showEntryTokenUsage
        />
      </div>
    </div>
  );
}

function languageOf(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path);
  return ext ? ext[1].toLowerCase() : "";
}

function cnChip(bg: string, text: string): string {
  return `flex h-5 w-5 items-center justify-center rounded-full font-mono text-[0.6rem] font-bold ${bg} ${text}`;
}

/** Topic heading size: large for short titles, smaller for long build specs. */
function cnTopic(length: number): string {
  const base =
    "mt-4 max-w-4xl font-display font-semibold tracking-tight text-foreground";
  if (length > 280) {
    return `${base} text-lg leading-snug sm:text-xl`;
  }
  if (length > 120) {
    return `${base} text-xl leading-snug sm:text-2xl`;
  }
  return `${base} text-3xl leading-[1.15] sm:text-4xl`;
}

function MetaChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center rounded-full border bg-background/60 px-2.5 py-0.5 text-xs font-medium capitalize text-muted-foreground">
      {children}
    </span>
  );
}

type RunnerState =
  | { kind: "none" }
  | { kind: "checking" }
  | { kind: "reachable"; dir?: string }
  | { kind: "unreachable"; error?: string };

/**
 * Build-mode runner status: is Runner V2 attached, reachable, and what
 * folder does it point at? Pings /health and, while a run is active, re-checks
 * every 30s. An unreachable active runner stops Build execution; there is no
 * browser fallback.
 */
function RunnerChip({
  url,
  token,
  isActive,
  onManage,
}: {
  url: string | null;
  token: string | null;
  isActive: boolean;
  onManage?: () => void;
}) {
  const configured = !!url && !!token;
  const [state, setState] = useState<RunnerState>(
    configured ? { kind: "checking" } : { kind: "none" }
  );

  useEffect(() => {
    if (!url || !token) {
      setState({ kind: "none" });
      return;
    }
    let cancelled = false;
    const ping = async () => {
      let next: RunnerState;
      try {
        const res = await getNativeRunnerHealth({ url, token });
        next = { kind: "reachable", dir: res.projectPath };
      } catch (error) {
        next = {
          kind: "unreachable",
          error: error instanceof Error ? error.message : "Runner V2 is unreachable.",
        };
      }
      if (cancelled) return;
      setState(next);
    };
    ping();
    // Re-poll only while the run is live; a finished run's runner going offline
    // is normal and shouldn't trigger background fetches forever.
    const interval = isActive ? window.setInterval(ping, 30_000) : undefined;
    return () => {
      cancelled = true;
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [url, token, isActive]);

  const base =
    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium";
  const hint = onManage ? " — click to manage the runner connection" : "";
  // When onManage is provided, render as an interactive button (with a hover
  // affordance) so the chip itself is the way into the runner editor; otherwise
  // a plain, non-interactive span.
  const Chip = ({
    className,
    title,
    children,
  }: {
    className: string;
    title: string;
    children: React.ReactNode;
  }) =>
    onManage ? (
      <button
        type="button"
        onClick={onManage}
        className={`${className} hover:bg-accent/40 cursor-pointer transition-colors`}
        title={`${title}${hint}`}
      >
        {children}
      </button>
    ) : (
      <span className={className} title={title}>
        {children}
      </span>
    );
  const dot = (cls: string, pulse?: boolean) => (
    <span className="relative flex h-1.5 w-1.5">
      {pulse && (
        <span
          className={`absolute inline-flex h-full w-full animate-ping rounded-full ${cls} opacity-70`}
        />
      )}
      <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${cls}`} />
    </span>
  );

  if (state.kind === "none") {
    return (
      <Chip
        className={`${base} bg-background/60 text-muted-foreground`}
        title="Runner V2 is required for Build mode. Attach it in Session settings before resuming."
      >
        {dot("bg-slate-400")}
        Runner V2 required
      </Chip>
    );
  }

  if (state.kind === "checking") {
    return (
      <Chip
        className={`${base} bg-background/60 text-muted-foreground`}
        title={`Checking Runner V2 at ${url}…`}
      >
        {dot("bg-slate-400", true)}
        Runner: checking…
      </Chip>
    );
  }

  if (state.kind === "reachable") {
    return (
      <Chip
        className={`${base} border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300`}
        title={`Runner V2 connected at ${url}${state.dir ? ` — ${state.dir}` : ""}`}
      >
        {dot("bg-emerald-500")}
        {/* dir is an absolute path — keep long ones from blowing up the chip */}
        <span className="max-w-[14rem] truncate">
          Runner: {state.dir ?? "connected"}
        </span>
      </Chip>
    );
  }

  // unreachable
  if (isActive) {
    return (
      <Chip
        className={`${base} border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300`}
        title={`Can't reach Runner V2 at ${url}${state.error ? ` — ${state.error}` : ""}. Build execution is paused.`}
      >
        {dot("bg-amber-500", true)}
        Runner unreachable
      </Chip>
    );
  }
  return (
    <Chip
      className={`${base} bg-background/60 text-muted-foreground`}
      title={
        onManage
          ? `Runner V2 at ${url} is unreachable. If you restarted it with a new token, paste that token here before resuming.`
          : `Runner V2 at ${url} is offline. That's normal once a run has finished.`
      }
    >
      {dot("bg-slate-400")}
      {onManage ? "Runner offline — reconnect" : "Runner attached (offline now)"}
    </Chip>
  );
}

function ProgressBar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 transition-[width] duration-500 ease-out"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const meta = statusMeta(status);
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${meta.bg} ${meta.text}`}
    >
      <span className="relative flex h-1.5 w-1.5">
        {meta.pulse && (
          <span
            className={`absolute inline-flex h-full w-full animate-ping rounded-full ${meta.dot} opacity-70`}
          />
        )}
        <span
          className={`relative inline-flex h-1.5 w-1.5 rounded-full ${meta.dot}`}
        />
      </span>
      {meta.label}
    </span>
  );
}

function statusMeta(status: string): {
  label: string;
  bg: string;
  text: string;
  dot: string;
  pulse: boolean;
} {
  switch (status) {
    case "completed":
      return {
        label: "Completed",
        bg: "bg-emerald-500/12",
        text: "text-emerald-700 dark:text-emerald-300",
        dot: "bg-emerald-500",
        pulse: false,
      };
    case "connecting":
      return {
        label: "Connecting…",
        bg: "bg-slate-500/12",
        text: "text-slate-600 dark:text-slate-300",
        dot: "bg-slate-400",
        pulse: true,
      };
    case "waiting_for_owner":
      return {
        label: "Waiting for you",
        bg: "bg-amber-500/15",
        text: "text-amber-700 dark:text-amber-300",
        dot: "bg-amber-500",
        pulse: true,
      };
    case "paused":
      return {
        label: "Paused",
        bg: "bg-orange-500/12",
        text: "text-orange-700 dark:text-orange-300",
        dot: "bg-orange-500",
        pulse: false,
      };
    case "building":
      return {
        label: "Building",
        bg: "bg-sky-500/12",
        text: "text-sky-700 dark:text-sky-300",
        dot: "bg-sky-500",
        pulse: true,
      };
    case "stopped":
      return {
        label: "Stopped",
        bg: "bg-orange-500/12",
        text: "text-orange-700 dark:text-orange-300",
        dot: "bg-orange-500",
        pulse: false,
      };
    case "failed":
      return {
        label: "Failed",
        bg: "bg-rose-500/12",
        text: "text-rose-700 dark:text-rose-300",
        dot: "bg-rose-500",
        pulse: false,
      };
    case "judging":
      return {
        label: "Synthesizing verdict",
        bg: "bg-violet-500/12",
        text: "text-violet-700 dark:text-violet-300",
        dot: "bg-violet-500",
        pulse: true,
      };
    case "stagnation_detected":
      return {
        label: "Converged early",
        bg: "bg-sky-500/12",
        text: "text-sky-700 dark:text-sky-300",
        dot: "bg-sky-500",
        pulse: true,
      };
    case "running":
      return {
        label: "In discussion",
        bg: "bg-amber-500/12",
        text: "text-amber-700 dark:text-amber-300",
        dot: "bg-amber-500",
        pulse: true,
      };
    default:
      return {
        label: "Starting",
        bg: "bg-slate-500/12",
        text: "text-slate-600 dark:text-slate-300",
        dot: "bg-slate-400",
        pulse: true,
      };
  }
}

const OBSERVABILITY_REFRESH_MS = 30_000;

function formatRuntimeChoiceLabel(runtimeId: string): string {
  return formatModelChoiceLabel(runtimeId);
}

function verifierSelectionReasonText(reason: string): string {
  switch (reason) {
    case "plan_critique_no_independent_runtime":
      return "The independent plan review did not finish (the reviewer ran out of turns or failed). Choose the model that should review the plan; work starts after its review.";
    case "no_independent_healthy_capability_match":
      return "No healthy model other than the Architect and the change authors can verify this work. Choose one to continue.";
    default:
      return reason.replaceAll("_", " ");
  }
}

export default function DiscussionPage() {
  return (
    <Suspense>
      <DiscussionPageInner />
    </Suspense>
  );
}
