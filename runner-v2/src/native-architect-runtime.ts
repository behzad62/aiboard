import { createImageTools } from "./image-tools.js";
import { ManagedBuildToolRuntime, withManagedBuildToolLifecycle, type ManagedBuildToolSource } from "./managed-build-tools.js";
import { createHash } from "node:crypto";

import { withLanguageAgentLifecycle } from "./language-agent-lifecycle.js";
import { withMcpAgentLifecycle } from "./mcp-agent-lifecycle.js";
import type { ExecutionGrantAuthority } from "./execution-grants.js";
import type { RunGitExecutionContext } from "./git-run-context.js";
import type {
  AgentMessage,
  AgentModel,
  ModelTurn,
  NativeTool,
  ToolCallBlock,
  ToolExecutionContext,
  ToolResult,
} from "./agent-contracts.js";
import {
  compactMessagesToSummary,
  runAgentLoop,
  type AgentProviderRetryEvent,
} from "./agent-loop.js";
import {
  ARCHITECT_BASE_SNAPSHOT_SECTION_ID,
  architectBaseSnapshotEligible,
  architectFullTaskGraphJson,
  buildArchitectContext,
  buildArchitectSystemPrompt,
  architectContextSections,
  type ArchitectBaseSnapshot,
  type ArchitectReviewSubmission,
  type PromptEvidence,
} from "./agent-prompts.js";
import { evidenceFactArtifactHashes, evidenceFactSummary } from "./evidence-store.js";
import type { ArtifactStore } from "./artifact-store.js";
import { createArtifactTools } from "./artifact-tools.js";
import { activeBrowserBackend, createBrowserTools, type BrowserBackend } from "./browser-tools.js";
import { createCodeIntelligenceTools } from "./code-intelligence-tools.js";
import type {
  BudgetLedger,
  ModelCallAttribution,
  ModelCostBasisSnapshot,
} from "./budget-ledger.js";
import { BudgetedAgentModel, type ModelCostEstimator } from "./budgeted-model.js";
import { BudgetedToolRuntime } from "./budgeted-tool-runtime.js";
import type {
  ArchitectActionReason,
  ArchitectActionRequest,
  ArchitectRuntimeDriver,
  StopNotesOutcome,
  StopNotesRequest,
} from "./build-runtime.js";
import { ContextAssembler, splitStaticInstructionSections, type ContextLimits } from "./context-assembler.js";
import { currentSubmissionReview, deriveReviewTaskPrefill, type ReviewTaskPrefill } from "./delivery-acceptance.js";
import type { BuildTask } from "./task-contracts.js";
import { agreedValidationScope } from "./validation-scope.js";
import { HANDOFF_SNAPSHOT_NOTES_MAX_LENGTH } from "./handoff-snapshot.js";
import { recordContextPack, type ContextManifestStore } from "./context-manifest-store.js";
import type { CapabilityRegistry } from "./capability-registry.js";
import type { EvidenceRecord, EvidenceStore } from "./evidence-store.js";
import { createEvidenceTools } from "./evidence-tools.js";
import { createFilesystemTools } from "./filesystem-tools.js";
import { createGitTools } from "./git-tools.js";
import { createMemoryTools } from "./memory-tools.js";
import type { ManagedProcessService } from "./managed-process.js";
import { createManagedProcessTools } from "./managed-process-tools.js";
import type { ManagedProcessOwner } from "./managed-process-transport.js";
import { resolveWorkerSessionId, standardWorkerId } from "./worker-identity.js";
import { createMcpTools, type McpManager } from "./mcp-tools.js";
import type { SqlitePermissionStore } from "./permission-store.js";
import type { PermissionProfile } from "./contracts.js";
import type { NativeBuildRunPolicy } from "./build-spec.js";
import type { ProjectMemoryStore } from "./project-memory.js";
import { discoverProjectInstructions } from "./project-context.js";
import {
  classifyProviderFailure,
  type ProviderHealthRegistry,
} from "./provider-health.js";
import type { AgentRuntimeCandidate, RuntimeRouter } from "./runtime-router.js";
import type { SchedulerProjection, SchedulerStore } from "./scheduler-store.js";
import {
  isPlanningState,
  readyPlanIdentity,
  rebuildSchedulerProjection,
} from "./scheduler-store.js";
import type { SqliteAgentSessionStore } from "./sqlite-agent-session-store.js";
import type { SkillCatalog } from "./skill-catalog.js";
import { rankSkillsForTask } from "./skill-routing.js";
import { createSkillTools } from "./skill-tools.js";
import { createResearchTools } from "./research-tools.js";
import { RepositoryIntelligence } from "./repository-intelligence.js";
import { createSessionTools } from "./session-tools.js";
import {
  assertArchitectInspectionMcpClass,
  assertRoleToolSurface,
  isCatalogToolName,
  isMcpToolName,
  mcpToolAdmitted,
  roleToolSurface,
  staticToolAdmitted,
} from "./role-capabilities.js";
import { ToolBroker } from "./tool-broker.js";
import { TypeScriptIntelligence } from "./typescript-intelligence.js";
import type { LanguageIntelligenceProvider } from "./language-intelligence.js";
import {
  assembleContextWithExtensions,
  registerExtensionCapabilities,
} from "./extension-runtime.js";
import type { OneShotCommandExecutor } from "./one-shot-command-executor.js";
import type { ToolInvocationLedger } from "./tool-ledger.js";
import {
  AgentProtocolError,
  ToolRegistry,
  type AgentToolRuntime,
} from "./tool-registry.js";
import type {
  RunnerProviderRetryRuntime,
} from "./provider-call-retry.js";

export function architectExecutionCompactionEpoch(projection: SchedulerProjection): {
  decidedReviews: number;
  acceptedTasks: number;
  boundaryResolutions: number;
  acknowledgedGuidance: number;
  total: number;
  markerId: string;
  header: string;
} {
  const decidedReviews = Object.values(projection.reviewHistory ?? {}).reduce(
    (total, history) => total + history.length,
    0,
  );
  const acceptedTasks = Object.keys(projection.delivery?.taskAcceptances ?? {}).length;
  const boundaryResolutions = Object.values(projection.delivery?.boundaries ?? {})
    .flat()
    .reduce(
      (total, boundary) =>
        total + (boundary.resolutionHistory?.length ?? 0) + (boundary.resolution ? 1 : 0),
      0,
    );
  const acknowledgedGuidance = Object.values(projection.userGuidance ?? {}).filter(
    (guidance) => guidance.status === "acknowledged",
  ).length;
  const total = decidedReviews + acceptedTasks + boundaryResolutions + acknowledgedGuidance;
  return {
    decidedReviews,
    acceptedTasks,
    boundaryResolutions,
    acknowledgedGuidance,
    total,
    markerId: `phase-compaction:execution:r${decidedReviews}:a${acceptedTasks}:b${boundaryResolutions}:g${acknowledgedGuidance}`,
    header: `EXECUTION_PHASE_COMPACTION (reviews=${decidedReviews}, accepted=${acceptedTasks}, boundaryResolutions=${boundaryResolutions}, guidance=${acknowledgedGuidance})`,
  };
}

export interface NativeArchitectRuntimeOptions {
  git?: RunGitExecutionContext;
  executionGrants?: ExecutionGrantAuthority;
  schedulerStore: SchedulerStore;
  router: RuntimeRouter;
  health: ProviderHealthRegistry;
  candidates: readonly AgentRuntimeCandidate[];
  models: ReadonlyMap<string, AgentModel>;
  initialRuntimeId: string;
  sessions: SqliteAgentSessionStore;
  artifacts: ArtifactStore;
  skillCatalog: SkillCatalog;
  /** User-facing coordinator only: extensions.* management tools (never under a benchmark). */
  extensionTools?: readonly NativeTool<unknown>[];
  memoryStore: ProjectMemoryStore;
  evidenceStore: EvidenceStore;
  projectId: string;
  projectRoot: string;
  canonicalProjectRoot?: string;
  objective: string;
  inspectReviewTestIntegrity?: (submission: ArchitectReviewSubmission, projection: ReturnType<typeof rebuildSchedulerProjection>) => Promise<ArchitectReviewSubmission["testIntegrity"]>;
  budgetLedger?: BudgetLedger;
  contextLimits?: ContextLimits;
  outputTokenReserve?: number;
  modelCostEstimators?: ReadonlyMap<string, ModelCostEstimator>;
  modelCostBases?: ReadonlyMap<string, ModelCostBasisSnapshot>;
  clock?: () => string;
  permissionProfile?: PermissionProfile;
  ledger?: ToolInvocationLedger;
  permissions?: SqlitePermissionStore;
  browserBackend?: BrowserBackend;
  /** VF7b: true for a run that browses through the Playwright CLI; the Architect gets no browser.* tools. */
  browserToolsRetired?: () => boolean;
  mcpManager?: McpManager;
  managedBuildTools?: ManagedBuildToolSource;
  runPolicy?: NativeBuildRunPolicy;
  allowedCommands?: readonly string[];
  hiddenPaths?: readonly string[];
  protectedPaths?: readonly string[];
  capabilityRegistry?: CapabilityRegistry;
  language?: LanguageIntelligenceProvider;
  providerRetryRuntime?: RunnerProviderRetryRuntime;
  contextManifests?: ContextManifestStore;
  recordContextPackText?: boolean;
  /** Disposable copy for `run_evidence_command`. Absent means the tool is absent. */
  commandWorkspace?: ArchitectCommandWorkspaceProvider;
  /**
   * T9 (EP41), VF5: the base revision for Architect command execution on an
   * evidence-gated run before any integration revision exists: the planning
   * state and the answer path. Production wires the integration baseline;
   * without it those turns list no command tool. Never used for plan_only
   * runs (no execution there).
   */
  baselineCommandRevision?: string;
  execution?: OneShotCommandExecutor;
  /**
   * VF5: the verifiers' live process tools, bound to the Architect's
   * disposable copy and registered only beside `run_evidence_command`.
   * Processes the Architect starts are stopped before its copy is removed.
   */
  managedProcesses?: ManagedProcessService;
  /**
   * C4 (AR-R11): live base-snapshot read for docs-v2 triage/planning turns.
   * Evaluated for each eligible context (never captured at construction):
   * the factory captures IntegrationManager.revision at call time and reads
   * `docs/project/STATE.md` from that immutable commit through the audited
   * Git path. Returns undefined when no snapshot is available; content null
   * labels an honestly missing or unreadable blob at a known revision.
   */
  readBaseSnapshot?: () => Promise<{ revision: string; content: string | null } | undefined>;
}

export interface ArchitectCommandWorkspaceProvider {
  readonly workspaceKind: "independent-verifier";
  create(targetRevision: string): Promise<{ readonly path: string }>;
  cleanup(): Promise<void>;
  tryLinkAnyCachedDependencies?(): Promise<boolean>;
}

/** W3 (AR-3): runner-owned prefilled disposition for new-policy confirm/override turns, else {}. */
function architectDispositionPrefillSpread(
  projection: SchedulerProjection,
  task: BuildTask,
): { dispositionPrefill?: ReviewTaskPrefill } {
  if (projection.planningPolicyVersion !== 1) return {};
  const prefill = deriveReviewTaskPrefill({
    task: {
      id: task.id,
      attempt: task.attempt,
      changeSetId: task.changeSetId,
      acceptanceCriteria: task.acceptanceCriteria ?? [],
      criterionEvidenceLinks: task.criterionEvidenceLinks,
    },
    review: currentSubmissionReview(projection.delivery, task),
  });
  return prefill ? { dispositionPrefill: prefill } : {};
}

export class NativeArchitectRuntime implements ArchitectRuntimeDriver {
  private static readonly DEFAULT_CONTEXT_LIMITS: ContextLimits = {
    maxBytes: 512 * 1024,
    maxEstimatedTokens: 128 * 1024,
  };
  private readonly clock: () => string;
  private readonly candidateById: Map<string, AgentRuntimeCandidate>;
  /** The open disposable copy of the current turn and the owner of its processes. */
  private architectCommandCopy: { readonly owner: ManagedProcessOwner } | undefined;

  constructor(private readonly options: NativeArchitectRuntimeOptions) {
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.candidateById = new Map(
      options.candidates.map((candidate) => [candidate.runtimeId, candidate])
    );
  }

  private get contextLimits(): ContextLimits {
    return this.options.contextLimits ?? NativeArchitectRuntime.DEFAULT_CONTEXT_LIMITS;
  }

  async run(request: ArchitectActionRequest): Promise<void> {
    this.ensureInitialized(request.runId);
    let projection = this.readProjection(request.runId);
    let runtimeId = projection.runtime.architect.runtimeId;
    if (!runtimeId) {
      this.options.router.confirmArchitectHandoff(
        this.options.initialRuntimeId,
        ["code"]
      );
      this.options.schedulerStore.append({
        runId: request.runId,
        type: "architect.runtime_assigned",
        occurredAt: this.clock(),
        actor: { role: "user", id: "local-user" },
        idempotencyKey: "architect-runtime:initial",
        payload: { runtimeId: this.options.initialRuntimeId },
      });
      runtimeId = this.options.initialRuntimeId;
      projection = this.readProjection(request.runId);
    }
    const model = this.options.models.get(runtimeId);
    const candidate = this.candidateById.get(runtimeId);
    if (!model || !candidate) {
      this.requireHandoff(request.runId, `runtime unavailable: ${runtimeId}`, ["code"], runtimeId);
      return;
    }
    const context = await this.context(request, projection);
    const sessionId = `architect:${request.runId}`;
    await recordContextPack({
      store: this.options.contextManifests,
      artifacts: this.options.artifacts,
      recordPackText: this.options.recordContextPackText,
      runId: request.runId,
      sessionId,
      actor: { role: "architect", id: candidate.runtimeId },
      role: "architect",
      purpose: `architect:${request.reason.type}`,
      ...("taskId" in request.reason ? { taskId: request.reason.taskId } : {}),
      repositoryRevision: projection.integrationRevision,
      limits: this.contextLimits,
      pack: context,
      recordedAt: this.clock(),
    });
    // T10 (M1): the system prompt is built centrally so v1 keeps the exact
    // legacy lines (T9 NOTE-1 included) while v2 carries only the general
    // lines with per-reason guidance in the context section.
    let messages: AgentMessage[] = [
      {
        id: "architect-system",
        role: "system",
        content: buildArchitectSystemPrompt({
          planningPolicyVersion: projection.planningPolicyVersion,
          projectDocsPolicyVersion: projection.projectDocsPolicyVersion,
        }),
      },
    ];
    if (this.options.sessions.events(sessionId).length === 0) {
      await this.options.sessions.create({
        sessionId,
        runId: request.runId,
        actor: { role: "architect", id: request.context.actor.id },
        occurredAt: this.clock(),
      });
    } else {
      const recovered = await this.options.sessions.load(sessionId);
      if (recovered.checkpoint) messages = [...recovered.checkpoint.messages];
    }
    // C4 (AR-R11): on docs-v2 runs, earlier context packs can carry snapshot
    // text into later requests. The fresh pack below carries the snapshot
    // exactly once on eligible turns and never otherwise, so stale
    // snapshot-bearing packs are dropped here. Tool results, assistant turns
    // and every other message survive untouched; v1 runs skip this entirely.
    if (projection.projectDocsPolicyVersion === 2) {
      messages = filterStaleBaseSnapshotPacks(messages);
    }
    // Once a first plan revision has been drafted, pre-draft exploration (hundreds of KB of
    // fs.read / repo.manifest / fs.search) is already distilled into the plan. Compact it once
    // so subsequent planning revisions after >5-minute coverage reviews do not re-write 400k+
    // tokens of exploration on every cache miss.
    if (
      projection.planningPolicyVersion === 1 &&
      isPlanningState(projection) &&
      projection.planning?.plan?.currentRevisionId
    ) {
      messages = compactMessagesToSummary(messages, {
        markerId: "phase-compaction:post-draft",
        header: `POST_DRAFT_PLANNING_COMPACTION (current plan revision ${projection.planning.plan.currentRevisionId})`,
        maxSummaryBytes: 16 * 1024,
        minBytesToCompact: 128 * 1024,
      });
    }
    // Once planning finishes and a plan revision is ready, pre-plan repository exploration
    // (hundreds of KB of fs.read / fs.search / draft plan messages) is both stale after worker
    // commits and expensive on every >5-minute post-plan wakeup. Compact it once at the phase
    // boundary into a bounded summary anchored by a stable marker id so subsequent execution
    // turns append to a byte-identical prefix.
    const readyPlan = readyPlanIdentity(projection);
    if (
      projection.planningPolicyVersion === 1 &&
      readyPlan &&
      !isPlanningState(projection)
    ) {
      messages = compactMessagesToSummary(messages, {
        markerId: "phase-compaction:post-planning",
        header: `POST_PLANNING_PHASE_COMPACTION (ready plan revision ${readyPlan.revisionId})`,
        maxSummaryBytes: 16 * 1024,
        minBytesToCompact: 64 * 1024,
      });
    }
    // Between settled execution actions (decided reviews, accepted tasks, resolved delivery
    // boundaries, acknowledged user guidance), compact settled tool outputs (git.show / fs.search /
    // boundary diagnostics / artifact reads) into a bounded summary anchored by the execution epoch.
    // Within a single active action the marker id stays fixed so the prompt cache prefix remains
    // byte-identical across turns.
    if (!isPlanningState(projection)) {
      const epoch = architectExecutionCompactionEpoch(projection);
      if (epoch.total > 0) {
        messages = compactMessagesToSummary(messages, {
          markerId: epoch.markerId,
          header: epoch.header,
          maxSummaryBytes: 16 * 1024,
          minBytesToCompact: 64 * 1024,
        });
      }
    }
    // Keep static project instructions (AGENTS.md, CLAUDE.md) in a stable system message on
    // docs-v2 runs so provider prompt caches survive Architect phase transitions (triage ->
    // planning -> reviews) instead of re-writing ~50 KB on every superseded `context:` user pack.
    let dynamicContextText = context.text;
    if (projection.projectDocsPolicyVersion === 2) {
      const split = splitStaticInstructionSections(context.text);
      if (split.staticInstructions && split.dynamicText) {
        dynamicContextText = split.dynamicText;
        const instructionMessage: AgentMessage = {
          id: "architect-instructions",
          role: "system",
          content: split.staticInstructions,
        };
        const existingIndex = messages.findIndex((message) => message.id === instructionMessage.id);
        if (existingIndex >= 0) {
          messages[existingIndex] = instructionMessage;
        } else {
          const systemIndex = messages.findIndex((message) => message.id === "architect-system");
          messages.splice(systemIndex >= 0 ? systemIndex + 1 : 0, 0, instructionMessage);
        }
      }
    }
    const postPendingMessages: AgentMessage[] = [];
    const contextMessage: AgentMessage = {
      id: `context:${context.digest}`,
      role: "user",
      content: dynamicContextText,
    };
    if (!messages.some((message) => message.id === contextMessage.id)) {
      postPendingMessages.push(contextMessage);
    } else {
      const reminder: AgentMessage = {
        id: `action-resume:${projection.lastSequence}`,
        role: "user",
        content: [
          "Resume the current Architect action from the runner's current durable state.",
          "Earlier mechanical tool errors may have been resolved since the prior attempt.",
          "Re-evaluate the requested action. End each action with exactly one decision tool. write_project_doc does not end the action; call it (alone in its turn) as many times as needed before the decision tool. Do not substitute prose or an unrelated lifecycle operation.",
          `Current action: ${JSON.stringify(request.reason)}`,
        ].join("\n"),
      };
      if (!messages.some((message) => message.id === reminder.id)) {
        postPendingMessages.push(reminder);
      }
    }
    const commandRevision = this.architectCommandRevision(
      await this.architectCommandCheckoutRevision(request, projection),
    );
    // The broker binds every tool call to its own workspace, so the inspection workspace has to
    // reach it, not just the loop context: a context-only change left fs.read on the owner's
    // baseline folder and final verification refused the plan (tunnel run).
    const inspectionWorkspace = architectInspectionWorkspace(
      request.reason,
      projection,
      this.options.projectRoot,
      this.options.canonicalProjectRoot,
    );
    // The exact owner the managed-process service records for every process
    // this turn starts: the loop's tool context carries these three fields.
    const processOwner: ManagedProcessOwner = {
      runId: request.context.runId,
      sessionId: request.context.sessionId,
      actor: request.context.actor,
    };
    let managedRuntime: ManagedBuildToolRuntime | undefined;
    try {
    const extras = createArchitectInspectionBroker({
      git: this.options.git,
      executionGrants: this.options.executionGrants,
      permissionProfile: this.options.permissionProfile ?? "project",
      projectRoot: inspectionWorkspace,
      artifacts: this.options.artifacts,
      sessions: this.options.sessions,
      evidenceStore: this.options.evidenceStore,
      skillCatalog: this.options.skillCatalog,
      ...(this.options.extensionTools ? { extensionTools: this.options.extensionTools } : {}),
      memoryStore: this.options.memoryStore,
      projectId: this.options.projectId,
      runId: request.runId,
      clock: this.clock,
      ...(this.options.ledger ? { ledger: this.options.ledger } : {}),
      ...(this.options.permissions ? { permissions: this.options.permissions } : {}),
      ...(this.options.hiddenPaths ? { hiddenPaths: this.options.hiddenPaths } : {}),
      ...(this.options.protectedPaths ? { protectedPaths: this.options.protectedPaths } : {}),
      ...activeBrowserBackend(this.options.browserBackend, this.options.browserToolsRetired),
      ...(this.options.mcpManager ? { mcpManager: this.options.mcpManager } : {}),
      ...(this.options.language ? { language: this.options.language } : {}),
    });
    if (this.options.capabilityRegistry) {
      registerExtensionCapabilities(this.options.capabilityRegistry, extras, {
        includeTool: ({ tool }) =>
          tool.definition.readOnly === true && tool.definition.effect === "none",
      });
    }
    // VF5: commands (and, when wired, live processes) run in a disposable
    // copy on every non-plan_only turn that has a copy revision, the planning
    // state included; before any integration that copy is the baseline.
    // plan_only never lists them (architectCommandRevision is undefined).
    let inspectionTools: AgentToolRuntime;
    if (this.options.runPolicy === "plan_only") {
      inspectionTools = new PlanOnlyInspectionRuntime(extras);
    } else if (commandRevision) {
      inspectionTools = composeArchitectInspection(extras, new LazyArchitectCommandRuntime(
        () => this.openArchitectCommandCopy(commandRevision, processOwner),
        {
          projectRoot: this.options.projectRoot,
          permissionProfile: this.options.permissionProfile ?? "project",
          artifacts: this.options.artifacts,
          evidenceStore: this.options.evidenceStore,
          clock: this.clock,
          ...(this.options.git ? { git: this.options.git } : {}),
          ...(this.options.executionGrants ? { executionGrants: this.options.executionGrants } : {}),
          ...(this.options.ledger ? { ledger: this.options.ledger } : {}),
          ...(this.options.permissions ? { permissions: this.options.permissions } : {}),
          ...(this.options.execution ? { execution: this.options.execution } : {}),
          ...(this.options.allowedCommands ? { allowedCommands: this.options.allowedCommands } : {}),
          ...(this.options.hiddenPaths ? { hiddenPaths: this.options.hiddenPaths } : {}),
          ...(this.options.managedProcesses ? { managedProcesses: this.options.managedProcesses } : {}),
        },
      ));
    } else {
      inspectionTools = extras;
    }
    const layeredTools = new LayeredToolRuntime(request.tools, inspectionTools);
    if (this.options.managedBuildTools) {
      managedRuntime = new ManagedBuildToolRuntime(layeredTools, this.options.managedBuildTools, {
        git: this.options.git, executionGrants: this.options.executionGrants,
        permissionProfile: this.options.permissionProfile ?? "project", workspacePath: inspectionWorkspace,
        artifacts: this.options.artifacts, ledger: this.options.ledger,
        ...(this.options.permissions ? { approve: approval => this.options.permissions!.requestTool(approval) } : {}),
      }, tool => mcpToolAdmitted(roleToolSurface("architect", this.options.runPolicy === "plan_only" ? "planOnly" : "inspection").mcpPolicy, tool.definition));
    }
    const tools = this.options.budgetLedger
      ? new BudgetedToolRuntime({
          runtime: managedRuntime ?? layeredTools,
          ledger: this.options.budgetLedger,
          scopeId: request.runId,
          clock: this.clock,
        })
      : managedRuntime ?? layeredTools;
    const runtimeModel = this.options.budgetLedger
      ? new BudgetedAgentModel({
          model,
          ledger: this.options.budgetLedger,
          scopeId: request.runId,
          attribution: architectModelAttribution(candidate, sessionId),
          outputTokenReserve: this.options.outputTokenReserve ?? 16_384,
          estimateCostMicros: this.options.modelCostEstimators?.get(runtimeId),
          costBasis: this.options.modelCostBases?.get(runtimeId),
          clock: this.clock,
        })
      : model;
    const result = await withManagedBuildToolLifecycle(managedRuntime, () => withLanguageAgentLifecycle(this.options.language, request.context, () => withMcpAgentLifecycle(this.options.mcpManager, request.context, () => runAgentLoop({
      model: runtimeModel,
      registry: tools,
      beforeModelTurn: () => managedRuntime?.prepare() ?? Promise.resolve(),
      context: {
        ...request.context,
        workspacePath: inspectionWorkspace,
      },
      initialMessages: messages,
      ...(postPendingMessages.length > 0 ? { postPendingMessages } : {}),
      signal: request.context.signal,
      providerRetry: {
        runtimeId: candidate.runtimeId,
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        deadlineMs: request.providerRetryDeadlineMs,
        classify: classifyProviderFailure,
        onRetry: (event) => this.persistProviderRetry(request.runId, event),
        ...(this.options.providerRetryRuntime
          ? {
              now: this.options.providerRetryRuntime.now,
              random: this.options.providerRetryRuntime.random,
              sleep: this.options.providerRetryRuntime.sleep,
            }
          : {}),
      },
      onCheckpoint: async (checkpoint) => {
        await this.options.sessions.checkpoint(sessionId, checkpoint, this.clock());
      },
    }))));
    if (result.status === "architect_action") {
      this.options.health.recordSuccess(candidate.providerId);
      this.persistHealth(request.runId, candidate.providerId);
      return;
    }
    if (result.status === "suspended" && result.reason === "provider_error") {
      this.options.sessions.suspend(
        sessionId,
        result.reason,
        result.error,
        this.clock()
      );
      const failure = classifyProviderFailure({
        ...result.providerError,
        message: result.error ?? "Architect provider failed.",
      });
      this.options.health.recordFailure(candidate.providerId, failure);
      this.persistHealth(request.runId, candidate.providerId);
      this.requireHandoff(request.runId, failure.message, ["code"], runtimeId);
      return;
    }
    if (result.status === "suspended" && result.reason === "cancelled") {
      const current = this.readProjection(request.runId);
      // The interrupted turn must not replace a pause already recorded by the owner.
      if (
        current.status !== "running" ||
        Object.values(current.userGuidance).some((guidance) => guidance.status === "submitted")
      ) return;
    }
    const reason =
      result.status === "suspended"
        ? result.reason === "protocol_error"
          ? `${result.reason}:${result.errorCode ?? "protocol_error"}:${result.error ?? ""}`
          : `${result.reason}:${result.error ?? ""}`
        : `unexpected_architect_lifecycle:${result.status}`;
    this.options.schedulerStore.append({
      runId: request.runId,
      type: "run.paused",
      occurredAt: this.clock(),
      actor: { role: "runner", id: "native-architect-runtime" },
      idempotencyKey: `architect-pause:${projection.lastSequence}`,
      payload: { reason },
    });
    } finally {
      await this.closeArchitectCommandCopy();
    }
  }

  private readProjection(runId: string): SchedulerProjection {
    const store = this.options.schedulerStore;
    return store.readProjection?.(runId) ?? rebuildSchedulerProjection(store.readRun(runId));
  }

  /**
  /**
   * C3b (AR-R09): one bounded Architect stop-notes call for an eligible
   * stop. This is a single one-shot `complete()` on the run's Architect
   * runtime model -- never a normal Architect turn: no loop, no tools, no
   * session, no stop change. The cost records purpose `handoff_notes`
   * (EP40) through the shared context manifest and the shared budgeted
   * model; the caller persists the text as `handoff.notes_recorded` and
   * renders it through C1. Never throws: every failure is a `{failed}`
   * outcome so the stop snapshot still writes.
   */
  async requestStopNotes(input: StopNotesRequest): Promise<StopNotesOutcome> {
    const projection = rebuildSchedulerProjection(
      this.options.schedulerStore.readRun(input.runId)
    );
    const runtimeId = projection.runtime.architect.runtimeId ?? this.options.initialRuntimeId;
    const candidate = this.candidateById.get(runtimeId);
    const model = this.options.models.get(runtimeId);
    if (!candidate || !model) {
      return { status: "failed", reason: `no Architect runtime is available for stop notes (${boundStopNotesField(runtimeId, 100)})` };
    }
    const facts = buildStopNotesFacts({
      runId: input.runId,
      stopKind: input.stopKind,
      reason: input.reason,
      detail: input.detail,
      taskCount: Object.keys(projection.tasks ?? {}).length,
      planRevisionId: projection.planning?.plan?.currentRevisionId,
    });
    const limits = { maxBytes: 8192, maxEstimatedTokens: 2048 };
    const pack = new ContextAssembler(limits).assemble([
      { id: "stop-notes-facts", kind: "stop-notes", required: true, priority: 0, content: facts },
    ]);
    const sessionId = `architect-notes:${input.runId}:${input.stopSequence}`;
    try {
      await recordContextPack({
        store: this.options.contextManifests,
        artifacts: this.options.artifacts,
        recordPackText: this.options.recordContextPackText,
        runId: input.runId,
        sessionId,
        actor: { role: "architect", id: candidate.runtimeId },
        role: "architect",
        purpose: STOP_NOTES_CONTEXT_PURPOSE,
        repositoryRevision: projection.integrationRevision,
        limits,
        pack,
        recordedAt: this.clock(),
      });
    } catch (error) {
      return { status: "failed", reason: `stop notes context recording failed (${boundStopNotesField(error instanceof Error ? error.message : String(error), 200)})` };
    }
    const runtimeModel = this.options.budgetLedger
      ? new BudgetedAgentModel({
          model,
          ledger: this.options.budgetLedger,
          scopeId: input.runId,
          attribution: architectModelAttribution(candidate, sessionId),
          outputTokenReserve: STOP_NOTES_OUTPUT_TOKEN_RESERVE,
          estimateCostMicros: this.options.modelCostEstimators?.get(runtimeId),
          costBasis: this.options.modelCostBases?.get(runtimeId),
          clock: this.clock,
        })
      : model;
    const messages = buildStopNotesMessages(facts);
    let turn: ModelTurn;
    try {
      turn = await runtimeModel.complete({
        sessionId,
        messages,
        tools: [],
        toolChoice: "none",
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      return { status: "failed", reason: `stop notes call failed (${boundStopNotesField(error instanceof Error ? error.message : String(error), 200)})` };
    }
    const notes = extractStopNotesText(turn);
    if (!notes) {
      return { status: "failed", reason: "the Architect returned no stop notes text" };
    }
    return { status: "noted", notes, runtimeId: candidate.runtimeId };
  }

  /**
  }

   * review_required checks out the submission's taskRevision.
   * Every other reason checks out the integration revision.
   * A missing review revision is an error, never a fallback to integration.
   */
  private async architectCommandCheckoutRevision(
    request: ArchitectActionRequest,
    projection: ReturnType<typeof rebuildSchedulerProjection>,
  ): Promise<string | undefined> {
    if (request.reason.type !== "review_required") {
      if (projection.integrationRevision) return projection.integrationRevision;
      // T9 (EP41), VF5: before any integration, an evidence-gated run's
      // commands run against the baseline revision, in a lazily created
      // disposable copy only: on the answer path and in the planning state
      // (before triage, under `clarify`, and under `build` without a ready
      // plan). plan_only never reaches execution (architectCommandRevision
      // returns undefined there). Legacy runs keep no command tool until an
      // integration revision exists.
      if (projection.planningPolicyVersion === 1) {
        return this.options.baselineCommandRevision?.trim()
          ? this.options.baselineCommandRevision
          : undefined;
      }
      return undefined;
    }
    const submission = await loadArchitectReviewSubmission(
      this.options.sessions,
      request.runId,
      request.reason,
      projection,
    );
    if (!submission?.taskRevision) {
      throw new Error("Review command copy requires the submission task revision.");
    }
    return submission.taskRevision;
  }

  /** Lists the command tool without creating a worktree. Creation waits for the first call. */
  private architectCommandRevision(revision: string | undefined): string | undefined {
    const provider = this.options.commandWorkspace;
    if (!provider || this.options.runPolicy === "plan_only") return undefined;
    if (provider.workspaceKind !== "independent-verifier") {
      throw new Error("Architect command workspace must be an independent verifier workspace.");
    }
    if (!revision || !/^[a-f0-9]{40,64}$/.test(revision)) return undefined;
    return revision;
  }

  private async openArchitectCommandCopy(revision: string, owner: ManagedProcessOwner): Promise<string> {
    const provider = this.options.commandWorkspace;
    if (!provider) throw new Error("Architect command workspace is unavailable.");
    if (provider.workspaceKind !== "independent-verifier") {
      throw new Error("Architect command workspace must be an independent verifier workspace.");
    }
    const workspace = await provider.create(revision);
    if (!workspace?.path) throw new Error("Architect command copy was not created.");
    await provider.tryLinkAnyCachedDependencies?.().catch(() => false);
    this.architectCommandCopy = { owner };
    return workspace.path;
  }

  /**
   * VF5: processes the Architect started in its copy are stopped first, the
   * way a verifier's end with its session, and only then is the copy
   * removed. A stop that cannot be proven throws before the removal, so a
   * copy is never deleted under a managed process that may still be running.
   * VF7b: a browser session's Chrome leaves the managed group on POSIX; when it
   * lingers after its session's proven stop it is recorded and blocks the run's
   * release (playwright-cli.ts), not this removal. It writes only into its
   * profile and temp folder in the Runner's state, never into the copy.
   */
  private async closeArchitectCommandCopy(): Promise<void> {
    const copy = this.architectCommandCopy;
    if (!copy) return;
    this.architectCommandCopy = undefined;
    await this.options.managedProcesses?.closeAgent(copy.owner);
    await this.options.commandWorkspace?.cleanup();
  }

  private ensureInitialized(runId: string): void {
    const events = this.options.schedulerStore.readRun(runId);
    if (events.length > 0) {
      const durableObjective = rebuildSchedulerProjection(events).initialObjective;
      if (
        durableObjective !== undefined &&
        durableObjective !== this.options.objective
      ) {
        throw new Error(
          "The durable initial objective does not match the native Architect configuration."
        );
      }
      return;
    }
    this.options.schedulerStore.append({
      runId,
      type: "run.initialized",
      occurredAt: this.clock(),
      actor: { role: "runner", id: "native-architect-runtime" },
      idempotencyKey: "run-initialized",
      payload: { objective: this.options.objective },
    });
  }

  private requireHandoff(
    runId: string,
    reason: string,
    requiredCapabilities: string[],
    failedRuntimeId: string
  ): void {
    const handoff = this.options.router.selectArchitectHandoff(
      requiredCapabilities,
      new Set([failedRuntimeId])
    );
    const candidateRuntimeIds = [
      failedRuntimeId,
      ...handoff.candidates.map((candidate) => candidate.runtimeId),
    ];
    this.options.schedulerStore.append({
      runId,
      type: "architect.handoff_required",
      occurredAt: this.clock(),
      actor: { role: "runner", id: "runtime-router" },
      idempotencyKey: `architect-handoff:${this.options.schedulerStore.readRun(runId).length + 1}`,
      payload: {
        reason,
        requiredCapabilities,
        candidateRuntimeIds,
      },
    });
  }

  private persistHealth(runId: string, providerId: string): void {
    const count = this.options.schedulerStore
      .readRun(runId)
      .filter((event) => event.type === "provider.health_changed").length;
    this.options.schedulerStore.append({
      runId,
      type: "provider.health_changed",
      occurredAt: this.clock(),
      actor: { role: "runner", id: "runtime-router" },
      idempotencyKey: `provider-health:${providerId}:${count + 1}`,
      payload: { state: this.options.health.get(providerId) },
    });
  }

  private persistProviderRetry(
    runId: string,
    event: AgentProviderRetryEvent
  ): void {
    this.options.schedulerStore.append({
      runId,
      type: "provider.retry_scheduled",
      occurredAt: this.clock(),
      actor: { role: "runner", id: "native-architect-runtime" },
      idempotencyKey: [
        "provider-retry",
        event.runtimeId,
        event.sessionId,
        event.turn,
        event.retry,
      ].join(":"),
      payload: { ...event },
    });
  }

  private async context(
    request: ArchitectActionRequest,
    projection: ReturnType<typeof rebuildSchedulerProjection>
  ) {
    const reviewSubmission = await this.reviewSubmission(request, projection);
    // C4 (AR-R11): docs v2 reads the existing STATE snapshot at the live base
    // revision on eligible turns only; every other policy keeps the exact
    // legacy artifact loader below. The v1 branch is frozen. The blob comes
    // from the audited immutable read at the captured revision — inherited
    // STATE or a later task integration — never the user's working tree, so
    // no snapshot-event gate stands between the read and the prompt. A known
    // revision with a missing blob renders its honest unavailable label.
    const docsV2 = projection.projectDocsPolicyVersion === 2;
    const baseSnapshot = docsV2 && architectBaseSnapshotEligible(request.reason, projection)
      ? await this.loadBaseSnapshot()
      : undefined;
    const projectDocsStateText = docsV2
      ? undefined
      : await this.loadCommittedStateText(request.runId, projection);
    const [instructions, metadata] = await Promise.all([
      discoverProjectInstructions({ projectRoot: this.options.projectRoot }),
      this.options.skillCatalog.discover(),
    ]);
    const relevantTasks = Object.values(projection.tasks).filter(
      (task) => task.status !== "integrated" && task.status !== "cancelled"
    );
    const requiredCapabilities = prioritizedArchitectCapabilities(
      request.reason,
      relevantTasks
    );
    const rankedSkills = rankSkillsForTask(
      metadata,
      `${this.options.objective}\n${JSON.stringify(request.reason)}`,
      requiredCapabilities,
      5
    );
    const skills = await Promise.all(rankedSkills.map((skill) =>
      this.options.skillCatalog.read(skill.id)
    ));
    const memories = this.options.memoryStore.search({
      projectId: this.options.projectId,
      query: JSON.stringify(request.reason),
      limit: 20,
    });
    const evidence: PromptEvidence[] = selectArchitectPromptEvidence({
      evidenceStore: this.options.evidenceStore,
      runId: request.runId,
      reason: request.reason,
      projection,
      ...(reviewSubmission ? { reviewSubmission } : {}),
    });
    const limits = this.contextLimits;
    // T10 (M11): the configured worker capability vocabulary (union over
    // candidates); rendered as a required section on docs-v2 turns only.
    const workerCapabilities = [...new Set(this.options.candidates.flatMap((candidate) => candidate.capabilities))];
    const taskGraphArtifactHash = projection.projectDocsPolicyVersion === 2
      ? (await this.options.artifacts.put(
          Buffer.from(architectFullTaskGraphJson(projection, this.options.objective)),
          "application/json",
          "architect task graph",
        )).hash
      : undefined;
    const input = {
      limits,
      objective: this.options.objective,
      reason: request.reason,
      projection,
      workerCapabilities,
      ...(reviewSubmission ? { reviewSubmission } : {}),
      ...(request.reason.type === "final_verification_plan_required" && request.reason.planPrefill ? { finalVerificationPrefill: request.reason.planPrefill } : {}),
      instructions,
      skills,
      memories,
      evidence,
      recentHistory: [],
      ...(projectDocsStateText !== undefined ? { projectDocsStateText } : {}),
      ...(baseSnapshot !== undefined ? { baseSnapshot } : {}),
      ...(taskGraphArtifactHash ? { taskGraphArtifactHash } : {}),
    };
    if (!this.options.capabilityRegistry) return buildArchitectContext(input);
    return (await assembleContextWithExtensions({
      registry: this.options.capabilityRegistry,
      assembler: new ContextAssembler(limits),
      baseSections: architectContextSections(input),
      request: {
        runId: request.runId,
        sessionId: request.context.sessionId,
        actor: request.context.actor,
        objective: this.options.objective,
        workspacePath: request.context.workspacePath ?? architectInspectionWorkspace(
          request.reason,
          projection,
          this.options.projectRoot,
          this.options.canonicalProjectRoot,
        ),
        ...("taskId" in request.reason ? { taskId: request.reason.taskId } : {}),
        signal: request.context.signal ?? new AbortController().signal,
      },
      artifacts: this.options.artifacts,
    })).pack;
  }

  /**
   * C4 (AR-R11): read the docs-v2 base snapshot through the live factory
   * callback. Undefined when no bridge is wired or the read fails; a null
   * content labels an honestly missing or unreadable blob at its revision.
   */
  private async loadBaseSnapshot(): Promise<ArchitectBaseSnapshot | undefined> {
    if (!this.options.readBaseSnapshot) return undefined;
    try {
      return await this.options.readBaseSnapshot();
    } catch {
      return undefined;
    }
  }

  private async loadCommittedStateText(
    runId: string,
    projection: ReturnType<typeof rebuildSchedulerProjection>,
  ): Promise<string | undefined> {
    const latest = [...(projection.projectDocs?.committed ?? [])]
      .filter((commit) => commit.path === "docs/project/STATE.md")
      .sort((left, right) => left.sequence - right.sequence)
      .at(-1);
    if (!latest) return undefined;
    const requested = this.options.schedulerStore.readRun(runId).find((event) =>
      event.type === "project_doc.requested" && event.payload.requestId === latest.requestId
    );
    const hash = requested?.payload.contentArtifactHash;
    if (typeof hash !== "string") return undefined;
    try {
      const bytes = await this.options.artifacts.get(hash);
      if (createHash("sha256").update(bytes).digest("hex") !== hash) return undefined;
      return bytes.toString("utf8");
    } catch {
      return undefined;
    }
  }

  private async reviewSubmission(
    request: ArchitectActionRequest,
    projection: ReturnType<typeof rebuildSchedulerProjection>
  ): Promise<ArchitectReviewSubmission | undefined> {
    const submission = await loadArchitectReviewSubmission(
      this.options.sessions,
      request.runId,
      request.reason,
      projection
    );
    if (!submission || !this.options.inspectReviewTestIntegrity) return submission;
    const testIntegrity = await this.options.inspectReviewTestIntegrity(submission, projection).catch(() => undefined);
    return testIntegrity?.findings.length ? { ...submission, testIntegrity } : submission;
  }
}

export async function loadArchitectReviewSubmission(
  sessions: Pick<SqliteAgentSessionStore, "load">,
  runId: string,
  reason: ArchitectActionReason,
  projection: ReturnType<typeof rebuildSchedulerProjection>
): Promise<ArchitectReviewSubmission | undefined> {
  if (reason.type !== "review_required") return undefined;
  const task = projection.tasks[reason.taskId];
  if (!task) throw new Error(`Unknown review task ${reason.taskId}.`);
  const sessionId = resolveWorkerSessionId(
    runId,
    task.id,
    task.attempt,
    task.assignedWorkerId ?? standardWorkerId(task.id, task.attempt),
    projection.runtime.workerAssignments[`${task.id}:${task.attempt}`]?.sessionId
  );
  const session = await sessions.load(sessionId);
  const changeSet = session.changeSet;
  if (!changeSet || changeSet.id !== reason.changeSetId) {
    throw new Error(
      `Submitted change set ${reason.changeSetId} is unavailable for review.`
    );
  }
  return {
    taskId: task.id,
    ...architectDispositionPrefillSpread(projection, task),
    attempt: task.attempt,
    changeSetId: changeSet.id,
    baselineRevision: changeSet.baselineRevision,
    taskRevision: changeSet.taskRevision,
    changedPaths: [...changeSet.changedPaths],
    diffArtifactHash: changeSet.diffArtifactHash,
    evidenceArtifactHashes: [...changeSet.evidenceArtifactHashes],
    // IV-1 (F3): the durable scope rides the current submission beside
    // the prefill after bidirectional task/changeSet agreement, so the
    // Architect sees what was and was not validated. Ordering is not
    // authority; the scheduler-bound task copy stands after agreement.
    ...(agreedValidationScope(task.validationScope, changeSet.validationScope)
      ? { validationScope: agreedValidationScope(task.validationScope, changeSet.validationScope)! }
      : {}),
    ...(changeSet.acceptanceCriteria
      ? { acceptanceCriteria: changeSet.acceptanceCriteria.map((criterion) => ({ ...criterion })) }
      : {}),
    ...(changeSet.acceptanceCriteriaVersion !== undefined
      ? { acceptanceCriteriaVersion: changeSet.acceptanceCriteriaVersion }
      : {}),
    ...(changeSet.criterionEvidenceLinks
      ? {
          criterionEvidenceLinks: changeSet.criterionEvidenceLinks.map((link) => ({
            ...link,
            artifactHashes: [...link.artifactHashes],
          })),
        }
      : {}),
  };
}

/**
 * C4 (AR-R11): drop recovered user context packs that carry a docs-v2 base
 * snapshot. Only `context:*` user messages whose text holds the snapshot
 * section marker match; tool results, assistant turns, reminders and legacy
 * packs are preserved untouched.
 */
function filterStaleBaseSnapshotPacks(messages: AgentMessage[]): AgentMessage[] {
  return messages.filter((message) =>
    message.role !== "user" ||
    !message.id.startsWith("context:") ||
    typeof message.content !== "string" ||
    !message.content.includes(ARCHITECT_BASE_SNAPSHOT_SECTION_ID)
  );
}

export function architectInspectionWorkspace(
  reason: ArchitectActionReason,
  projection: ReturnType<typeof rebuildSchedulerProjection>,
  projectRoot: string,
  canonicalProjectRoot?: string,
): string {
  if (reason.type === "review_required") {
    return projection.tasks[reason.taskId]?.workspacePath?.trim() || projectRoot;
  }
  // Every other turn plans or judges against the integrated revision. The owner's project folder
  // stays at the baseline until handoff, so reading it showed the Architect the initial scaffold
  // mid-build and it fell back to git.show one file at a time (tunnel run).
  return canonicalProjectRoot?.trim() || projectRoot;
}

export function prioritizedArchitectCapabilities(
  reason: ArchitectActionReason,
  tasks: readonly {
    id: string;
    requiredCapabilities: readonly string[];
  }[]
): string[] {
  const focusedTaskId = "taskId" in reason ? reason.taskId : undefined;
  const focused = focusedTaskId
    ? tasks.find((task) => task.id === focusedTaskId)?.requiredCapabilities ?? []
    : [];
  const broader = tasks
    .filter((task) => task.id !== focusedTaskId)
    .flatMap((task) => task.requiredCapabilities);
  return [...new Set([...focused, ...broader])];
}

/**
 * C3b (AR-R09, EP40): the context-manifest purpose every stop-notes model
 * pass records. The token cost rides along through the shared budgeted
 * model, exactly like every other Architect pass.
 */
export const STOP_NOTES_CONTEXT_PURPOSE = "handoff_notes";

/**
 * C3b: the budget reservation for one bounded stop-notes call. The notes
 * cap is 2000 characters (about 500 tokens), so this reserve bounds the
 * charge without starving the call.
 */
export const STOP_NOTES_OUTPUT_TOKEN_RESERVE = 2048;

/** C3b: bound one untrusted stop-notes field to a single capped line. */
export function boundStopNotesField(value: string, maxLength: number): string {
  return value
    .replace(/[\s\u0085]+/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, "")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .trim()
    .slice(0, maxLength);
}

/** C3b: the bounded actual run facts one stop-notes call may see. */
export function buildStopNotesFacts(input: {
  runId: string;
  stopKind: string;
  reason?: string;
  detail?: string;
  taskCount: number;
  planRevisionId?: string;
}): string {
  const lines = [
    `Run ${boundStopNotesField(input.runId, 100)} stopped (${boundStopNotesField(input.stopKind, 20)}${input.reason !== undefined ? `, reason: ${boundStopNotesField(input.reason, 200)}` : ""}).`,
  ];
  if (input.detail !== undefined && input.detail.trim()) {
    lines.push(`Detail: ${boundStopNotesField(input.detail, 200)}`);
  }
  lines.push(`Tasks recorded: ${Number.isSafeInteger(input.taskCount) && input.taskCount >= 0 ? input.taskCount : 0}.`);
  if (input.planRevisionId !== undefined && input.planRevisionId.trim()) {
    lines.push(`Plan revision: ${boundStopNotesField(input.planRevisionId, 100)}`);
  }
  return lines.join("\n");
}

/** C3b: the fixed short stop-notes prompt over bounded facts. No tools. */
export function buildStopNotesMessages(facts: string): AgentMessage[] {
  return [
    {
      id: "stop-notes-system",
      role: "system",
      content: "You are the AIBoard Architect writing stop notes for the next tool. In a few short lines record: notes for the next tool, what matters now, traps to avoid, and what to try next. Plain text only, no Markdown headings, no tool calls. Keep it under 1500 characters.",
    },
    {
      id: "stop-notes-facts",
      role: "user",
      content: facts,
    },
  ];
}

/**
 * C3b: the stop-notes text of one model turn: text blocks only, trimmed
 * and capped at the C1 notes bound. Tool calls (none are offered) and
 * non-text blocks never leak into the notes. Undefined when empty.
 */
export function extractStopNotesText(turn: ModelTurn): string | undefined {
  const text = turn.blocks
    .filter((block) => block.type === "text")
    .map((block) => (block as { text: string }).text)
    .join("\n")
    .trim();
  if (!text) return undefined;
  return text.length > HANDOFF_SNAPSHOT_NOTES_MAX_LENGTH
    ? text.slice(0, HANDOFF_SNAPSHOT_NOTES_MAX_LENGTH)
    : text;
}

export function architectModelAttribution(
  candidate: AgentRuntimeCandidate,
  sessionId: string
): ModelCallAttribution {
  return {
    runtimeId: candidate.runtimeId,
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    role: "architect",
    sessionId,
  };
}

export interface ArchitectInspectionBrokerInput {
  git?: RunGitExecutionContext;
  executionGrants?: ExecutionGrantAuthority;
  permissionProfile: PermissionProfile;
  projectRoot: string;
  artifacts: ArtifactStore;
  sessions: SqliteAgentSessionStore;
  evidenceStore: EvidenceStore;
  skillCatalog: SkillCatalog;
  extensionTools?: readonly NativeTool<unknown>[];
  memoryStore: ProjectMemoryStore;
  projectId: string;
  runId: string;
  clock: () => string;
  ledger?: ToolInvocationLedger;
  permissions?: SqlitePermissionStore;
  hiddenPaths?: readonly string[];
  protectedPaths?: readonly string[];
  browserBackend?: BrowserBackend;
  mcpManager?: McpManager;
  language?: LanguageIntelligenceProvider;
  /** Unlisted tools registered before the allow-list assert, so a missing assert fails open. */
  probeTools?: readonly NativeTool<unknown>[];
}

/** Correct wiring returns the disposable copy. `projectRoot` is the prove-red target. */
export function architectCommandWorkspacePath(disposablePath: string, projectRoot: string): string {
  void projectRoot;
  return disposablePath;
}

export interface ArchitectCommandBrokerInput {
  disposablePath: string;
  projectRoot: string;
  permissionProfile: PermissionProfile;
  artifacts: ArtifactStore;
  evidenceStore: EvidenceStore;
  clock: () => string;
  git?: RunGitExecutionContext;
  executionGrants?: ExecutionGrantAuthority;
  ledger?: ToolInvocationLedger;
  permissions?: SqlitePermissionStore;
  execution?: OneShotCommandExecutor;
  allowedCommands?: readonly string[];
  /** Benchmark hidden paths: output files there are refused, never read (VF6). */
  hiddenPaths?: readonly string[];
  /** Test double. Production uses `run_evidence_command` from `createEvidenceTools`. */
  commandTool?: NativeTool<unknown>;
  /** VF5: registers the live process tools on this broker, bound to the same copy. */
  managedProcesses?: ManagedProcessService;
}

/**
 * VF5: the verifiers' live process tools for the Architect, exactly as the
 * verifier command broker builds them, admitted against the Architect
 * inspection allow-list. Fails closed if the service offers a tool the list
 * does not name, so a new process tool never reaches the Architect unreviewed.
 */
function architectProcessTools(service: ManagedProcessService | undefined): NativeTool<unknown>[] {
  if (!service) return [];
  const tools = createManagedProcessTools(service);
  for (const tool of tools) {
    if (!staticToolAdmitted("architect", "inspection", tool.definition.name)) {
      throw new Error(`Architect process tool ${tool.definition.name} is not on the inspection allow-list.`);
    }
  }
  return tools;
}

export function createArchitectCommandBroker(input: ArchitectCommandBrokerInput): ToolBroker {
  const workspacePath = architectCommandWorkspacePath(input.disposablePath, input.projectRoot);
  const broker = new ToolBroker({
    ...(input.git ? { git: input.git } : {}),
    ...(input.executionGrants ? { executionGrants: input.executionGrants } : {}),
    permissionProfile: input.permissionProfile,
    workspacePath,
    artifacts: input.artifacts,
    clock: input.clock,
    ...(input.ledger ? { ledger: input.ledger } : {}),
    ...(input.permissions
      ? { approve: (approval) => input.permissions!.requestTool(approval) }
      : {}),
  });
  const tool = input.commandTool ?? evidenceCommandTool(createEvidenceTools({
    ...(input.git ? { git: input.git } : {}),
    store: input.evidenceStore,
    artifacts: input.artifacts,
    taskId: "architect",
    clock: input.clock,
    ...(input.execution ? { execution: input.execution } : {}),
    ...(input.allowedCommands ? { allowedCommands: input.allowedCommands } : {}),
    ...(input.hiddenPaths ? { hiddenPaths: input.hiddenPaths } : {}),
  }));
  if (tool.definition.name !== "run_evidence_command") {
    throw new Error("Architect command broker only registers run_evidence_command.");
  }
  if (!staticToolAdmitted("architect", "inspection", tool.definition.name)) {
    throw new Error("Architect command tool is not on the inspection allow-list.");
  }
  broker.register(tool);
  for (const processTool of architectProcessTools(input.managedProcesses)) broker.register(processTool);
  return broker;
}

/**
 * Lists `run_evidence_command` (and, when wired, the live process tools)
 * immediately and creates the disposable copy on the first execute of any of them.
 */
class LazyArchitectCommandRuntime implements AgentToolRuntime {
  private opening: Promise<ToolBroker> | undefined;
  private readonly listing = new ToolRegistry();
  private readonly input: Omit<ArchitectCommandBrokerInput, "disposablePath">;

  constructor(
    private readonly openCopy: () => Promise<string>,
    input: Omit<ArchitectCommandBrokerInput, "disposablePath">,
  ) {
    const tool = input.commandTool ?? evidenceCommandTool(createEvidenceTools({
      ...(input.git ? { git: input.git } : {}),
      store: input.evidenceStore,
      artifacts: input.artifacts,
      taskId: "architect",
      clock: input.clock,
      ...(input.execution ? { execution: input.execution } : {}),
      ...(input.allowedCommands ? { allowedCommands: input.allowedCommands } : {}),
      ...(input.hiddenPaths ? { hiddenPaths: input.hiddenPaths } : {}),
    }));
    this.input = { ...input, commandTool: tool };
    this.listing.register(tool);
    for (const processTool of architectProcessTools(input.managedProcesses)) this.listing.register(processTool);
  }

  definitions() {
    return this.listing.definitions();
  }

  isLifecycleTool(name: string): boolean {
    return this.listing.isLifecycleTool(name);
  }

  isReadOnlyTool(name: string): boolean {
    return this.listing.isReadOnlyTool(name);
  }

  assertUniqueCallIds(calls: readonly ToolCallBlock[], seen: ReadonlySet<string>): void {
    this.listing.assertUniqueCallIds(calls, seen);
  }

  async invoke(call: ToolCallBlock, context: ToolExecutionContext): Promise<ToolResult> {
    let broker: ToolBroker;
    try {
      broker = await this.ensureBroker();
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : "Architect command copy could not be created.";
      return {
        callId: call.callId,
        toolName: call.name,
        content: [{ type: "text", text: message }],
        isError: true,
        error: { code: "command_workspace_unavailable", message },
      };
    }
    return await broker.invoke(call, context);
  }

  private ensureBroker(): Promise<ToolBroker> {
    this.opening ??= this.openCopy().then((disposablePath) =>
      createArchitectCommandBroker({ ...this.input, disposablePath }),
    );
    return this.opening;
  }
}

export function composeArchitectInspection(
  reads: AgentToolRuntime,
  command: AgentToolRuntime,
): AgentToolRuntime {
  const composed = new LayeredToolRuntime(reads, command);
  assertArchitectInspectionMcpClass(composed.definitions());
  assertRoleToolSurface(
    "architect",
    "inspection",
    composed.definitions().map((definition) => definition.name),
  );
  return composed;
}

function evidenceCommandTool(tools: readonly NativeTool<unknown>[]): NativeTool<unknown> {
  const tool = tools.find((candidate) => candidate.definition.name === "run_evidence_command");
  if (!tool) throw new Error("Evidence tools did not include run_evidence_command.");
  return tool;
}

export function createArchitectInspectionBroker(input: ArchitectInspectionBrokerInput): ToolBroker {
  const broker = new ToolBroker({
    git: input.git,
    executionGrants: input.executionGrants,
    permissionProfile: input.permissionProfile,
    workspacePath: input.projectRoot,
    artifacts: input.artifacts,
    ...(input.ledger ? { ledger: input.ledger } : {}),
    ...(input.permissions
      ? { approve: (approval) => input.permissions!.requestTool(approval) }
      : {}),
  });
  const repository = new RepositoryIntelligence(input.git ? (request) => input.git!.current().run(request) : undefined);
  const language = input.language ?? new TypeScriptIntelligence(repository);
  registerAdmitted(broker, createFilesystemTools({
    artifacts: input.artifacts,
    repository,
    ...(input.hiddenPaths ? { hiddenPaths: input.hiddenPaths } : {}),
    ...(input.protectedPaths ? { protectedPaths: input.protectedPaths } : {}),
  }));
  registerAdmitted(broker, createCodeIntelligenceTools({ repository, language }));
  registerAdmitted(broker, createArtifactTools(input.artifacts));
  registerAdmitted(broker, createImageTools({ artifacts: input.artifacts, ...(input.hiddenPaths ? { hiddenPaths: input.hiddenPaths } : {}) }));
  registerAdmitted(broker, createSessionTools(input.sessions));
  registerAdmitted(broker, createGitTools(input.git));
  registerAdmitted(broker, createEvidenceTools({
    git: input.git,
    store: input.evidenceStore,
    artifacts: input.artifacts,
    taskId: "architect",
    clock: input.clock,
  }));
  registerAdmitted(broker, createSkillTools(input.skillCatalog));
  registerAdmitted(broker, input.extensionTools ?? []);
  registerAdmitted(broker, createMemoryTools({
    store: input.memoryStore,
    projectId: input.projectId,
    runId: input.runId,
    clock: input.clock,
  }));
  registerAdmitted(broker, createResearchTools({ artifacts: input.artifacts }));
  if (input.browserBackend) {
    registerAdmitted(broker, createBrowserTools({
      backend: input.browserBackend,
      artifacts: input.artifacts,
      evidenceStore: input.evidenceStore,
      taskId: "architect",
      clock: input.clock,
    }));
  }
  if (input.mcpManager) {
    const policy = roleToolSurface("architect", "inspection").mcpPolicy;
    for (const tool of createMcpTools(input.mcpManager, input.artifacts)) {
      if (mcpToolAdmitted(policy, tool.definition)) broker.register(tool);
    }
  }
  for (const tool of input.probeTools ?? []) broker.register(tool);
  assertArchitectInspectionMcpClass(broker.definitions());
  assertRoleToolSurface(
    "architect",
    "inspection",
    broker.definitions().map((definition) => definition.name),
  );
  return broker;
}

function registerAdmitted(broker: ToolBroker, tools: readonly NativeTool<unknown>[]): void {
  for (const tool of tools) {
    if (tool.definition.name === "run_evidence_command") continue;
    if (staticToolAdmitted("architect", "inspection", tool.definition.name)) broker.register(tool);
  }
}

export class PlanOnlyInspectionRuntime implements AgentToolRuntime {
  private readonly allowed: ReadonlySet<string>;

  constructor(
    private readonly runtime: AgentToolRuntime,
    options?: { readonly probeToolNames?: readonly string[] },
  ) {
    const probe = new Set(options?.probeToolNames ?? []);
    const policy = roleToolSurface("architect", "planOnly").mcpPolicy;
    const admitted = new Set<string>();
    const staticAdmitted: string[] = [];
    for (const definition of runtime.definitions()) {
      if (isMcpToolName(definition.name)) {
        if (mcpToolAdmitted(policy, definition)) admitted.add(definition.name);
        continue;
      }
      if (staticToolAdmitted("architect", "planOnly", definition.name)) {
        admitted.add(definition.name);
        staticAdmitted.push(definition.name);
        continue;
      }
      if (
        !isCatalogToolName(definition.name) &&
        definition.readOnly === true &&
        definition.effect !== "workspace"
      ) {
        admitted.add(definition.name);
      }
    }
    for (const name of probe) {
      admitted.add(name);
      staticAdmitted.push(name);
    }
    assertRoleToolSurface("architect", "planOnly", staticAdmitted);
    this.allowed = admitted;
  }

  definitions() {
    return this.runtime.definitions().filter((definition) => this.allowed.has(definition.name));
  }

  isLifecycleTool(name: string): boolean {
    return this.allowed.has(name) && this.runtime.isLifecycleTool(name);
  }

  isReadOnlyTool(name: string): boolean {
    return this.allowed.has(name) && this.runtime.isReadOnlyTool(name);
  }

  assertUniqueCallIds(calls: readonly ToolCallBlock[], seen: ReadonlySet<string>): void {
    this.runtime.assertUniqueCallIds(calls, seen);
  }

  async invoke(call: ToolCallBlock, context: ToolExecutionContext): Promise<ToolResult> {
    if (this.allowed.has(call.name)) return await this.runtime.invoke(call, context);
    return {
      callId: call.callId,
      toolName: call.name,
      content: [{ type: "text", text: `Tool ${call.name} is unavailable in Plan-only.` }],
      isError: true,
      error: {
        code: "plan_only_tool_denied",
        message: `Tool ${call.name} is unavailable in Plan-only.`,
      },
    };
  }
}

class LayeredToolRuntime implements AgentToolRuntime {
  private readonly owner = new Map<string, AgentToolRuntime>();

  constructor(...layers: AgentToolRuntime[]) {
    for (const layer of layers) {
      for (const definition of layer.definitions()) {
        if (this.owner.has(definition.name)) {
          throw new Error(`Duplicate layered tool ${definition.name}.`);
        }
        this.owner.set(definition.name, layer);
      }
    }
  }

  definitions() {
    return [...this.owner.entries()]
      .map(([name, owner]) => owner.definitions().find((item) => item.name === name)!)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  isLifecycleTool(name: string): boolean {
    return this.owner.get(name)?.isLifecycleTool(name) ?? false;
  }

  isReadOnlyTool(name: string): boolean {
    return this.owner.get(name)?.isReadOnlyTool(name) ?? false;
  }

  assertUniqueCallIds(calls: readonly ToolCallBlock[], seen: ReadonlySet<string>): void {
    const current = new Set<string>();
    for (const call of calls) {
      if (!call.callId || seen.has(call.callId) || current.has(call.callId)) {
        throw new AgentProtocolError("duplicate_call_id", `Tool call ID ${call.callId} was already used.`);
      }
      current.add(call.callId);
    }
  }

  async invoke(call: ToolCallBlock, context: ToolExecutionContext): Promise<ToolResult> {
    const owner = this.owner.get(call.name);
    if (owner) return await owner.invoke(call, context);
    return {
      callId: call.callId,
      toolName: call.name,
      content: [{ type: "text", text: `Tool ${call.name} is not registered.` }],
      isError: true,
      error: { code: "unknown_tool", message: `Tool ${call.name} is not registered.` },
    };
  }
}

const ARCHITECT_EVIDENCE_REVIEW_LIMIT = 60;
const ARCHITECT_EVIDENCE_TASK_FOCUS_LIMIT = 40;
const ARCHITECT_EVIDENCE_RUN_LEVEL_LIMIT = 30;
const ARCHITECT_EVIDENCE_SETTLED_STATUSES: ReadonlySet<string> = new Set(["integrated", "cancelled"]);

export function selectArchitectPromptEvidence(input: {
  evidenceStore: EvidenceStore;
  runId: string;
  reason: ArchitectActionReason;
  projection: SchedulerProjection;
  reviewSubmission?: ArchitectReviewSubmission;
}): PromptEvidence[] {
  const { evidenceStore, runId, reason, projection, reviewSubmission } = input;
  const focusTaskId = reviewSubmission?.taskId
    ?? ("taskId" in reason && typeof reason.taskId === "string" ? reason.taskId : undefined);

  let records: EvidenceRecord[];
  if (reviewSubmission) {
    const focusedWorkerId = projection.tasks[reviewSubmission.taskId]?.assignedWorkerId;
    records = evidenceStore
      .list({ runId, taskId: reviewSubmission.taskId, newest: {}, limit: 1_000 })
      .filter(
        (record) =>
          !focusedWorkerId ||
          record.actor.id === focusedWorkerId ||
          (record.actor.role === "subagent" &&
            record.actor.id.startsWith(`${focusedWorkerId}:`))
      )
      .slice(-ARCHITECT_EVIDENCE_REVIEW_LIMIT);
  } else if (focusTaskId) {
    const taskRecords = evidenceStore.list({ runId, taskId: focusTaskId, newest: {}, limit: 1_000 });
    const deliveryTaskId = `delivery:${focusTaskId}`;
    const deliveryRecords = deliveryTaskId === focusTaskId
      ? []
      : evidenceStore.list({ runId, taskId: deliveryTaskId, newest: {}, limit: 1_000 });
    const merged: EvidenceRecord[] = [];
    const seen = new Set<string>();
    for (const record of [...taskRecords, ...deliveryRecords]) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      merged.push(record);
    }
    merged.sort((left, right) =>
      left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
    );
    records = merged.slice(-ARCHITECT_EVIDENCE_TASK_FOCUS_LIMIT);
  } else {
    const isFinalVerification = reason.type.startsWith("final_verification");
    const settledTaskIds = new Set(
      Object.entries(projection.tasks)
        .filter(([, task]) => ARCHITECT_EVIDENCE_SETTLED_STATUSES.has(task.status))
        .map(([taskId]) => taskId)
    );
    const listed = evidenceStore.list({ runId, newest: {}, limit: 1_000 });
    const extraRecords: EvidenceRecord[] = [];
    if (reason.type === "final_verification_repair_plan_required") {
      if (typeof reason.finalVerificationTaskId === "string" && reason.finalVerificationTaskId.length > 0) {
        extraRecords.push(...evidenceStore.list({ runId, taskId: reason.finalVerificationTaskId, newest: {}, limit: 1_000 }));
      }
      if (Array.isArray(reason.evidenceIds) && reason.evidenceIds.length > 0) {
        extraRecords.push(...evidenceStore.getByIds({ runId, ids: reason.evidenceIds }));
      }
    }
    const combined: EvidenceRecord[] = [];
    const seen = new Set<string>();
    for (const record of [...listed, ...extraRecords]) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      const baseTaskId = record.taskId.startsWith("delivery:")
        ? record.taskId.slice("delivery:".length)
        : record.taskId;
      const task = projection.tasks[baseTaskId];
      if (isFinalVerification) {
        const isFinalVerifRecord =
          task?.kind === "final_verification" ||
          baseTaskId.startsWith("final_verification") ||
          (reason.type === "final_verification_repair_plan_required" &&
            (baseTaskId === reason.finalVerificationTaskId || reason.evidenceIds.includes(record.id)));
        const isRunLevelRecord = task === undefined && !record.taskId.startsWith("delivery:");
        if (!isFinalVerifRecord && !isRunLevelRecord) continue;
      } else {
        if (settledTaskIds.has(baseTaskId)) continue;
      }
      combined.push(record);
    }
    if (extraRecords.length > 0) {
      combined.sort((left, right) =>
        left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
      );
    }
    records = combined.slice(-ARCHITECT_EVIDENCE_RUN_LEVEL_LIMIT);
  }

  return records.map((record) => ({
    id: record.id,
    summary: `${record.taskId}: ${evidenceFactSummary(record.fact)}`,
    artifactHashes: evidenceFactArtifactHashes(record.fact),
  }));
}
