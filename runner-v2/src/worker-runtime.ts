import { createImageTools } from "./image-tools.js";
import { ManagedBuildToolRuntime, withManagedBuildToolLifecycle, type ManagedBuildToolSource } from "./managed-build-tools.js";
import { withLanguageAgentLifecycle } from "./language-agent-lifecycle.js";
import { withMcpAgentLifecycle } from "./mcp-agent-lifecycle.js";
import type { RunGitExecutionContext } from "./git-run-context.js";
import type {
  AgentMessage,
  AgentModel,
  NativeTool,
} from "./agent-contracts.js";
import type { AcceptanceCriterion } from "./acceptance-contracts.js";
import {
  runAgentLoop,
  type AgentLoopResult,
  type RunAgentLoopOptions,
} from "./agent-loop.js";
import type { ArtifactStore } from "./artifact-store.js";
import { createArtifactTools } from "./artifact-tools.js";
import type { BudgetLedger } from "./budget-ledger.js";
import { BudgetedToolRuntime } from "./budgeted-tool-runtime.js";
import { createBrowserTools, type BrowserBackend } from "./browser-tools.js";
import type { CapabilityRegistry } from "./capability-registry.js";
import { createCodeIntelligenceTools } from "./code-intelligence-tools.js";
import {
  createChangeSet,
  findStaleCriterionEvidence,
  formatStaleCriterionEvidenceError,
  type ChangeSet,
  type ExternalEffectReference,
} from "./change-set.js";
import type { PermissionProfile } from "./contracts.js";
import { createEvidenceTools } from "./evidence-tools.js";
import {
  DEFAULT_VALIDATION_BUDGET_MS,
  parseValidationBudgetMs,
} from "./project-validation-config.js";
import {
  cloneValidationBudgetSummary,
  parseValidationBudgetJustification,
  summarizeValidationBudget,
} from "./validation-budget.js";
import { evidenceFactArtifactHashes, type EvidenceStore } from "./evidence-store.js";
import { openBlockingFindings, unverifiedClaims } from "./delivery-acceptance.js";
import { createFilesystemTools } from "./filesystem-tools.js";
import { createOpenRouterApplyPatchTool } from "./openrouter-apply-patch-tool.js";
import { createGitTools } from "./git-tools.js";
import { createProcessTools, processRunSupport } from "./process-tools.js";
import { createResearchTools } from "./research-tools.js";
import { RepositoryIntelligence } from "./repository-intelligence.js";
import { createSessionTools } from "./session-tools.js";
import type { SqliteAgentSessionStore } from "./sqlite-agent-session-store.js";
import type { SchedulerProjection, SchedulerStore } from "./scheduler-store.js";
import { rebuildSchedulerProjection } from "./scheduler-store.js";
import type { WorkerPriorReviewFeedback } from "./agent-prompts.js";
import type { SkillCatalog } from "./skill-catalog.js";
import { createSkillTools } from "./skill-tools.js";
import { createSubagentTools } from "./subagent-tools.js";
import type { ProjectMemoryStore } from "./project-memory.js";
import { rebuildProjectMemories } from "./project-memory.js";
import { createMemoryTools } from "./memory-tools.js";
import { createMcpTools, type McpManager } from "./mcp-tools.js";
import type { SqlitePermissionStore } from "./permission-store.js";
import type { ManagedProcessService } from "./managed-process.js";
import { createManagedProcessTools } from "./managed-process-tools.js";
import {
  assertRoleToolSurface,
  mcpToolAdmitted,
  roleToolSurface,
  staticToolAdmitted,
} from "./role-capabilities.js";
import { ToolBroker } from "./tool-broker.js";
import { TypeScriptIntelligence } from "./typescript-intelligence.js";
import type { LanguageIntelligenceProvider } from "./language-intelligence.js";
import type { OneShotCommandExecutor } from "./one-shot-command-executor.js";
import type { ExecutionGrantAuthority } from "./execution-grants.js";
import { registerExtensionCapabilities } from "./extension-runtime.js";
import type {
  ToolInvocationLedger,
  ToolLedgerEvent,
} from "./tool-ledger.js";
import type {
  TaskWorkspace,
  TaskCommit,
  WorkspaceManager,
} from "./workspace-manager.js";
import { NoTaskChangesError } from "./workspace-manager.js";
import { captureSubmissionScopeIdentity } from "./submission-scope-capture.js";
import { bindSubmissionScope } from "./submission-scope-contracts.js";
import { inspectSubmissionTree } from "./submission-guard-git.js";
import { requireGitRunner } from "./git-command.js";
import {
  createSubmitTaskTool,
  createWorkerLifecycleTools,
  type SubmitTaskInput,
} from "./worker-lifecycle-tools.js";

export interface RunWorkerTaskOptions {
  git?: RunGitExecutionContext;
  model: AgentModel;
  subagentModelForSession?: (sessionId: string) => AgentModel;
  runId: string;
  sessionId: string;
  taskId: string;
  acceptanceCriteria?: readonly AcceptanceCriterion[];
  acceptanceCriteriaVersion?: number;
  attempt?: number;
  actorId: string;
  permissionProfile: PermissionProfile;
  workspace: TaskWorkspace;
  workspaceManager: WorkspaceManager;
  artifacts: ArtifactStore;
  ledger: ToolInvocationLedger;
  sessions: SqliteAgentSessionStore;
  schedulerStore?: SchedulerStore;
  evidenceStore?: EvidenceStore;
  skillCatalog?: SkillCatalog;
  memoryStore?: ProjectMemoryStore;
  projectId?: string;
  continuationMessages?: readonly AgentMessage[];
  initialMessages: readonly AgentMessage[];
  clock?: () => string;
  browserBackend?: BrowserBackend;
  mcpManager?: McpManager;
  managedBuildTools?: ManagedBuildToolSource;
  permissions?: SqlitePermissionStore;
  managedProcesses?: ManagedProcessService;
  /**
   * Receives the attempt's cleanups that only this object can repeat (its
   * managed Build tool runtime), so a stop that is not proven can be retried.
   */
  retainCleanup?: (close: () => Promise<void>) => void;
  budgetLedger?: BudgetLedger;
  validationBudgetMs?: number;
  capabilityRegistry?: CapabilityRegistry;
  language?: LanguageIntelligenceProvider;
  allowedCommands?: readonly string[];
  hiddenPaths?: readonly string[];
  protectedPaths?: readonly string[];
  providerRetry?: RunAgentLoopOptions["providerRetry"];
  signal?: AbortSignal;
  execution?: OneShotCommandExecutor;
  executionGrants?: ExecutionGrantAuthority;
  /** Unlisted tools registered before the allow-list assert, so a missing assert fails open. */
  toolSurfaceProbe?: readonly NativeTool<unknown>[];
  /** Per-invocation turn allowance for productive workers; defaults to DEFAULT_WORKER_MAX_TURNS (120). */
  maxTurns?: number;
}

/**
 * Default per-invocation turn allowance for Build workers. Productive workers making surgical edits
 * and running multiple verification suites routinely need 55-90 turns, while spinning/read-only
 * workers are still stopped by the readOnlyStall guard and budget limits.
 */
export const DEFAULT_WORKER_MAX_TURNS = 120;
/**
 * Default read-only stall thresholds for Build workers: warn after 16 consecutive read-only turns
 * and suspend at 30 so fast tool-by-tool workers researching distinct files are not killed mid-stride.
 */
export const DEFAULT_WORKER_READ_ONLY_STALL = Object.freeze({ warnTurns: 16, suspendTurns: 30 });
/**
 * Cumulative pre-edit research budget for Build workers: warn after 20 turns with zero workspace edits
 * and suspend at 35 so workers cannot burn 70+ turns exploring while resetting the consecutive read-only
 * counter with setup/baseline shell commands (T-DX3 failure mode).
 */
export const DEFAULT_WORKER_PRE_EDIT_BUDGET = Object.freeze({ warnTurns: 20, suspendTurns: 35 });

export interface WorkerTaskResult {
  loop: AgentLoopResult;
  changeSet?: ChangeSet;
}

function registerStaticWorkerTool(broker: ToolBroker, tool: NativeTool<unknown>): void {
  if (staticToolAdmitted("worker", "task", tool.definition.name)) broker.register(tool);
}

export async function runWorkerTask(
  options: RunWorkerTaskOptions
): Promise<WorkerTaskResult> {
  const clock = options.clock ?? (() => new Date().toISOString());
  const schedulerProjection = schedulerState(options);
  const taskContract = schedulerProjection?.tasks[options.taskId];
  const acceptanceCriteria = options.acceptanceCriteria ?? taskContract?.acceptanceCriteria;
  const attempt = options.attempt ?? taskContract?.attempt;
  let messages = [...options.initialMessages];
  if (options.sessions.events(options.sessionId).length === 0) {
    await options.sessions.create({
      sessionId: options.sessionId,
      runId: options.runId,
      actor: { role: "worker", id: options.actorId },
      occurredAt: clock(),
    });
  } else {
    const recovered = await options.sessions.load(options.sessionId);
    if (recovered.checkpoint) messages = [...recovered.checkpoint.messages];
    if (recovered.status === "submitted" && recovered.changeSet) {
      let changeSet = recovered.changeSet;
      if (
        changeSet.submissionScope &&
        schedulerProjection?.submissionScopePolicyVersion === 1 &&
        options.git
      ) {
        const currentIdentity = captureSubmissionScopeIdentity(schedulerProjection, {
          runId: options.runId,
          taskId: options.taskId,
          attempt: attempt ?? 0,
          workerId: options.actorId,
          sessionId: options.sessionId,
          workspacePath: options.workspace.path,
          baselineRevision: options.workspace.baselineRevision,
        });
        if (currentIdentity && changeSet.submissionScope.claim.id !== currentIdentity.claim.id) {
          let files: Array<{ path: string; added: boolean }> = [];
          const findings = await inspectSubmissionTree({
            git: requireGitRunner(options.git.lifecycle("inspection").run),
            workspacePath: options.workspace.path,
            baselineRevision: options.workspace.baselineRevision,
            candidateRevision: changeSet.submissionScope.taskRevision,
            claim: currentIdentity.claim,
            captureInventory: (captured) => {
              files = captured;
            },
          });
          changeSet = {
            ...changeSet,
            submissionScope: bindSubmissionScope(
              currentIdentity,
              changeSet.id,
              changeSet.submissionScope.taskRevision,
              findings,
              files,
            ),
          };
        }
      }
      return {
        loop: {
          status: "submitted",
          changeSetId: changeSet.id,
          turns: recovered.checkpoint?.turns ?? 0,
          messages,
        },
        changeSet,
      };
    }
  }

  const broker = new ToolBroker({
    git: options.git,
    permissionProfile: options.permissionProfile,
    workspacePath: options.workspace.path,
    artifacts: options.artifacts,
    ledger: options.ledger,
    ...(options.permissions
      ? { approve: (request) => options.permissions!.requestTool(request) }
      : {}),
    ...(options.executionGrants ? { executionGrants: options.executionGrants } : {}),
  });
  const repository = new RepositoryIntelligence(options.git ? (request) => options.git!.current().run(request) : undefined);
  const language = options.language ?? new TypeScriptIntelligence(repository);
  for (const tool of createFilesystemTools({
    artifacts: options.artifacts,
    repository,
    diagnostics: language,
    ...(options.hiddenPaths ? { hiddenPaths: options.hiddenPaths } : {}),
    ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
  })) {
    registerStaticWorkerTool(broker, tool);
  }
  broker.register(
    createOpenRouterApplyPatchTool({
      ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
    })
  );
  for (const tool of createCodeIntelligenceTools({
    repository,
    language,
  })) {
    registerStaticWorkerTool(broker, tool);
  }
  for (const tool of createArtifactTools(options.artifacts)) registerStaticWorkerTool(broker, tool);
  for (const tool of createImageTools({ artifacts: options.artifacts, ...(options.hiddenPaths ? { hiddenPaths: options.hiddenPaths } : {}) })) registerStaticWorkerTool(broker, tool);
  for (const tool of createSessionTools(options.sessions)) registerStaticWorkerTool(broker, tool);
  // The same process tools Remote and local MCP get (remote-tool-runtime.ts), by Build's names.
  for (const tool of createProcessTools({
    ...(options.execution ? { execution: options.execution } : {}),
    ...(options.allowedCommands
      ? { allowedCommands: options.allowedCommands }
      : {}),
    support: processRunSupport(options.managedProcesses, options.artifacts),
  })) registerStaticWorkerTool(broker, tool);
  if (options.managedProcesses) {
    for (const tool of createManagedProcessTools(options.managedProcesses)) {
      registerStaticWorkerTool(broker, tool);
    }
  }
  for (const tool of createResearchTools({ artifacts: options.artifacts })) {
    registerStaticWorkerTool(broker, tool);
  }
  if (options.browserBackend) {
    for (const tool of createBrowserTools({
      backend: options.browserBackend,
      artifacts: options.artifacts,
      ...(options.evidenceStore ? { evidenceStore: options.evidenceStore } : {}),
      taskId: options.taskId,
      ...(attempt !== undefined ? { attempt } : {}),
      clock,
      ...(options.allowedCommands
        ? { allowedCommands: options.allowedCommands }
        : {}),
    })) registerStaticWorkerTool(broker, tool);
  }
  if (options.mcpManager) {
    const policy = roleToolSurface("worker", "task").mcpPolicy;
    for (const tool of createMcpTools(options.mcpManager, options.artifacts)) {
      if (mcpToolAdmitted(policy, tool.definition)) broker.register(tool);
    }
  }
  for (const tool of createGitTools(options.git)) registerStaticWorkerTool(broker, tool);
  if (options.evidenceStore) {
    for (const tool of createEvidenceTools({
      git: options.git,
      store: options.evidenceStore,
      ...(options.budgetLedger ? { validationAccounting: { ledger: options.budgetLedger, runId: options.runId } } : {}),
      artifacts: options.artifacts,
      taskId: options.taskId,
      ...(options.execution ? { execution: options.execution } : {}),
      clock,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(options.allowedCommands ? { allowedCommands: options.allowedCommands } : {}),
      ...(options.hiddenPaths ? { hiddenPaths: options.hiddenPaths } : {}),
    })) registerStaticWorkerTool(broker, tool);
  }
  if (options.skillCatalog) {
    for (const tool of createSkillTools(options.skillCatalog)) registerStaticWorkerTool(broker, tool);
  }
  if (options.memoryStore && options.projectId) {
    for (const tool of createMemoryTools({
      store: options.memoryStore,
      projectId: options.projectId,
      runId: options.runId,
      taskId: options.taskId,
      clock,
    })) registerStaticWorkerTool(broker, tool);
  }
  if (options.schedulerStore) {
    for (const tool of createWorkerLifecycleTools({
      store: options.schedulerStore,
      taskId: options.taskId,
      clock,
    })) registerStaticWorkerTool(broker, tool);
  }
  for (const tool of createSubagentTools({
    git: options.git,
    model: options.model,
    ...(options.subagentModelForSession
      ? { subagentModelForSession: options.subagentModelForSession }
      : {}),
    runId: options.runId,
    parentSessionId: options.sessionId,
    taskId: options.taskId,
    ...(attempt !== undefined ? { attempt } : {}),
    parentActorId: options.actorId,
    permissionProfile: options.permissionProfile,
    workspacePath: options.workspace.path,
    artifacts: options.artifacts,
    ledger: options.ledger,
    sessions: options.sessions,
    ...(options.budgetLedger ? { budgetLedger: options.budgetLedger } : {}),
    ...(options.evidenceStore ? { evidenceStore: options.evidenceStore } : {}),
    ...(options.skillCatalog ? { skillCatalog: options.skillCatalog } : {}),
    ...(options.memoryStore ? { memoryStore: options.memoryStore } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.browserBackend ? { browserBackend: options.browserBackend } : {}),
    ...(options.mcpManager ? { mcpManager: options.mcpManager } : {}),
    ...(options.managedBuildTools ? { managedBuildTools: options.managedBuildTools } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
    ...(options.managedProcesses
      ? { managedProcesses: options.managedProcesses }
      : {}),
    ...(options.allowedCommands
      ? { allowedCommands: options.allowedCommands }
      : {}),
    ...(options.hiddenPaths ? { hiddenPaths: options.hiddenPaths } : {}),
    ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
    ...(options.execution ? { execution: options.execution } : {}),
    ...(options.executionGrants ? { executionGrants: options.executionGrants } : {}),
    ...(options.retainCleanup ? { retainCleanup: options.retainCleanup } : {}),
    language,
  })) registerStaticWorkerTool(broker, tool);

  // IV-1: the trusted scheduler decides whether this run's worker path
  // requires a validationScope report. Never inferred from model input.
  const requireValidationScope =
    schedulerState(options)?.validationScopePolicyVersion === 1;
  let producedChangeSet: ChangeSet | undefined;
  const validationBudgetMs = options.validationBudgetMs === undefined
    ? DEFAULT_VALIDATION_BUDGET_MS
    : parseValidationBudgetMs(options.validationBudgetMs);
  const submission: WorkerSubmissionContext = {
    options, acceptanceCriteria, attempt, taskContract, requireValidationScope, validationBudgetMs,
  };
  broker.register(createSubmitTaskTool(async (input) => {
    producedChangeSet = await submitWorkerTask(submission, input);
    return producedChangeSet;
  }, { requireCriterionEvidenceLinks: acceptanceCriteria !== undefined, requireValidationScope }));
  for (const tool of options.toolSurfaceProbe ?? []) broker.register(tool);
  assertRoleToolSurface(
    "worker",
    "task",
    broker.definitions().map((definition) => definition.name),
  );
  if (options.capabilityRegistry) {
    registerExtensionCapabilities(options.capabilityRegistry, broker);
  }

  const managedRuntime = options.managedBuildTools ? new ManagedBuildToolRuntime(broker, options.managedBuildTools, {
    git: options.git, executionGrants: options.executionGrants, permissionProfile: options.permissionProfile,
    workspacePath: options.workspace.path, artifacts: options.artifacts, ledger: options.ledger,
    ...(options.permissions ? { approve: request => options.permissions!.requestTool(request) } : {}),
  }, tool => mcpToolAdmitted(roleToolSurface("worker", "task").mcpPolicy, tool.definition)) : undefined;
  if (managedRuntime) options.retainCleanup?.(() => managedRuntime.close());
  const toolRuntime = options.budgetLedger
    ? new BudgetedToolRuntime({
        runtime: managedRuntime ?? broker,
        ledger: options.budgetLedger,
        scopeId: options.runId,
        clock,
      })
    : managedRuntime ?? broker;
  const loop = await withManagedBuildToolLifecycle(managedRuntime, () => withLanguageAgentLifecycle(options.language, { runId: options.runId, sessionId: options.sessionId, actor: { role: "worker", id: options.actorId } }, () => withMcpAgentLifecycle(options.mcpManager, { runId: options.runId, sessionId: options.sessionId, actor: { role: "worker", id: options.actorId } }, () => runAgentLoop({
    model: options.model,
    registry: toolRuntime,
    beforeModelTurn: () => managedRuntime?.prepare() ?? Promise.resolve(),
    context: {
      runId: options.runId,
      sessionId: options.sessionId,
      actor: { role: "worker", id: options.actorId },
      workspacePath: options.workspace.path,
      signal: options.signal,
    },
    initialMessages: messages,
    ...(options.continuationMessages && options.continuationMessages.length > 0
      ? { postPendingMessages: options.continuationMessages }
      : {}),
    maxTurns: options.maxTurns ?? DEFAULT_WORKER_MAX_TURNS,
    readOnlyStall: DEFAULT_WORKER_READ_ONLY_STALL,
    preEditBudget: DEFAULT_WORKER_PRE_EDIT_BUDGET,
    ...(options.git
      ? {
          hasWorkspaceMutation: async () => {
            const git = options.git!.lifecycle("inspection").run;
            const status = await git({
              cwd: options.workspace.path,
              args: ["status", "--porcelain"],
              allowFailure: true,
            });
            if (status.exitCode !== 0) return true;
            if (status.stdout.trim().length > 0) return true;
            const head = await git({
              cwd: options.workspace.path,
              args: ["rev-parse", "HEAD"],
              allowFailure: true,
            });
            if (head.exitCode !== 0) return true;
            return head.stdout.trim() !== options.workspace.baselineRevision;
          },
        }
      : {}),
    signal: options.signal,
    ...(options.providerRetry ? { providerRetry: options.providerRetry } : {}),
    onCheckpoint: async (checkpoint) => {
      await options.sessions.checkpoint(options.sessionId, checkpoint, clock());
    },
  }))));

  if (loop.status === "submitted") {
    producedChangeSet ??= changeSetFromMessages(loop.messages, loop.changeSetId);
    if (!producedChangeSet) {
      throw new Error(`Submitted change set ${loop.changeSetId} is unavailable.`);
    }
    await options.sessions.submit(options.sessionId, producedChangeSet, clock());
  } else if (loop.status === "suspended") {
    options.sessions.suspend(
      options.sessionId,
      loop.reason,
      loop.error,
      clock()
    );
  } else if (loop.status === "waiting_for_architect") {
    options.sessions.suspend(
      options.sessionId,
      "waiting_for_architect",
      loop.requestId,
      clock()
    );
  }
  return { loop, ...(producedChangeSet ? { changeSet: producedChangeSet } : {}) };
}

/**
 * What the `submit_task` handler needs, fixed when the worker's attempt starts (CLI workers plan §3.5 step 8):
 * the API worker's tool and the CLI worker's collect step submit through the same function.
 */
export type SubmitWorkerTaskOptions = Pick<RunWorkerTaskOptions,
  "git" | "runId" | "sessionId" | "taskId" | "actorId" | "acceptanceCriteriaVersion" | "workspace" | "workspaceManager" |
  "artifacts" | "ledger" | "schedulerStore" | "evidenceStore" | "budgetLedger" | "memoryStore" | "projectId">;

export interface WorkerSubmissionContext {
  options: SubmitWorkerTaskOptions;
  acceptanceCriteria?: readonly AcceptanceCriterion[];
  attempt?: number;
  taskContract?: { acceptanceCriteriaVersion?: number };
  requireValidationScope: boolean;
  validationBudgetMs: number;
}

/** The submission context as runWorkerTask computes it at the start of an attempt. */
export function workerSubmissionContext(
  options: SubmitWorkerTaskOptions & Pick<RunWorkerTaskOptions, "acceptanceCriteria" | "attempt" | "validationBudgetMs">,
): WorkerSubmissionContext {
  const projection = schedulerState(options);
  const taskContract = projection?.tasks[options.taskId];
  return {
    options,
    acceptanceCriteria: options.acceptanceCriteria ?? taskContract?.acceptanceCriteria,
    attempt: options.attempt ?? taskContract?.attempt,
    taskContract,
    requireValidationScope: projection?.validationScopePolicyVersion === 1,
    validationBudgetMs: options.validationBudgetMs === undefined
      ? DEFAULT_VALIDATION_BUDGET_MS
      : parseValidationBudgetMs(options.validationBudgetMs),
  };
}

/**
 * The body of `submit_task`: the contract gate, the validation scope and budget, the evidence lookup, the guarded
 * commit and the change set. The tool's input checks run before it; a refusal throws.
 */
export async function submitWorkerTask(
  context: WorkerSubmissionContext,
  {
    summary,
    unresolvedConcerns,
    criterionEvidenceLinks,
    validationScope,
    validationBudgetJustification,
  }: SubmitTaskInput,
): Promise<ChangeSet> {
  const { options, acceptanceCriteria, attempt, taskContract, requireValidationScope, validationBudgetMs } = context;
  if (
    schedulerState(options)?.acceptanceContractStatus ===
    "acceptance_contract_upgrade_required"
  ) {
    throw new Error(
      "Task submission is blocked until the Architect upgrades the acceptance contract."
    );
  }
  if (requireValidationScope && validationScope === undefined) {
    throw new Error(
      "Task submission requires a validationScope report on this run."
    );
  }
  const validationBudget = options.budgetLedger
    ? summarizeValidationBudget(options.budgetLedger, {
        runId: options.runId,
        taskId: options.taskId,
        budgetMs: validationBudgetMs,
      })
    : undefined;
  if (validationBudget?.overBudget) {
    if (validationBudgetJustification === undefined) {
      throw new Error(
        "Task submission requires a validation-budget justification: measured validation time exceeds the advisory budget."
      );
    }
    parseValidationBudgetJustification(validationBudgetJustification);
  }
  const evidenceRecords = options.evidenceStore
    ? acceptanceCriteria
      ? options.evidenceStore.getByIds({
          runId: options.runId,
          taskId: options.taskId,
          ids: [...new Set((criterionEvidenceLinks ?? []).map((link) => link.evidenceId))],
        })
      : options.evidenceStore.list({
          runId: options.runId,
          taskId: options.taskId,
          limit: 1_000,
        })
    : [];
  const evidenceHashes = evidenceArtifactHashes(
    evidenceRecords,
    options.actorId,
    attempt
  );
  if (!acceptanceCriteria && evidenceHashes.length === 0) {
    throw new Error(
      "Task submission requires durable evidence; record command or browser facts first."
    );
  }
  const currentSubmissionProjection = schedulerState(options);
  const scopeIdentity = currentSubmissionProjection ? captureSubmissionScopeIdentity(currentSubmissionProjection, {
    runId: options.runId, taskId: options.taskId, attempt: attempt ?? 0, workerId: options.actorId, sessionId: options.sessionId,
    workspacePath: options.workspace.path, baselineRevision: options.workspace.baselineRevision,
  }) : undefined;
  const hasTrackedCommandCriterionEvidence =
    acceptanceCriteria !== undefined &&
    criterionEvidenceLinks !== undefined &&
    criterionEvidenceLinks.length > 0 &&
    criterionEvidenceLinks.some((link) => {
      const rec = evidenceRecords.find((entry) => entry.id === link.evidenceId);
      return rec?.fact.kind === "command" && rec.fact.workingTreeIdentity !== undefined;
    });
  const effectiveAttempt = attempt ?? currentSubmissionProjection?.tasks[options.taskId]?.attempt ?? 0;
  const architectExemptions = (
    currentSubmissionProjection?.staleEvidenceExemptions?.[options.taskId] ?? []
  ).filter((ex) => ex.taskId === options.taskId && ex.attempt === effectiveAttempt);
  const verifyEvidenceFreshnessForCandidate = async (candidateRevision: string): Promise<void> => {
    if (!hasTrackedCommandCriterionEvidence) return;
    if (!options.git) {
      throw new Error(
        "Submission refused before commit: Git runner is unavailable to verify candidate working tree freshness against criterion evidence.",
      );
    }
    const inspectionGit = requireGitRunner(options.git.lifecycle("inspection").run);
    const resolvedTree = await inspectionGit({
      cwd: options.workspace.path,
      args: ["rev-parse", "--verify", `${candidateRevision}^{tree}`],
      allowFailure: true,
    });
    if (resolvedTree.exitCode !== 0) {
      throw new Error(
        `Submission refused before commit: failed to resolve candidate working tree identity for revision ${candidateRevision} (${resolvedTree.stderr.trim() || `exit ${resolvedTree.exitCode}`}).`,
      );
    }
    const candidateTreeId = resolvedTree.stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(candidateTreeId)) {
      throw new Error(
        `Submission refused before commit: invalid candidate working tree identity "${candidateTreeId}" for revision ${candidateRevision}.`,
      );
    }
    const stale = findStaleCriterionEvidence({
      submittedTreeId: candidateTreeId,
      criterionEvidenceLinks: criterionEvidenceLinks!,
      evidenceRecords,
      exemptions: architectExemptions,
    });
    if (stale.length > 0) {
      throw new Error(formatStaleCriterionEvidenceError(stale));
    }
  };
  const inspectCandidate =
    scopeIdentity || hasTrackedCommandCriterionEvidence
      ? async (candidateRevision: string) => {
          if (scopeIdentity) {
            await inspectSubmissionTree({
              git: requireGitRunner(options.git?.lifecycle("inspection").run),
              workspacePath: options.workspace.path,
              baselineRevision: options.workspace.baselineRevision,
              candidateRevision,
              claim: scopeIdentity.claim,
            });
          }
          await verifyEvidenceFreshnessForCandidate(candidateRevision);
        }
      : undefined;
  let commit: TaskCommit;
  try {
    commit = await options.workspaceManager.commitWorkspace(
      options.workspace,
      summary,
      inspectCandidate,
    );
  } catch (error) {
    if (!(error instanceof NoTaskChangesError)) throw error;
    await verifyEvidenceFreshnessForCandidate(options.workspace.baselineRevision);
    commit = {
      runId: options.runId,
      taskId: options.taskId,
      revision: options.workspace.baselineRevision,
      baselineRevision: options.workspace.baselineRevision,
      commits: [],
      changedPaths: [],
    };
  }
  if (currentSubmissionProjection && attempt !== undefined && attempt > 1 && options.git) {
    const priorFeedback = buildWorkerPriorReviewFeedback(
      currentSubmissionProjection,
      options.taskId,
      attempt,
      options.workspace.baselineRevision,
    );
    const requiresCodeOrTestRework =
      priorFeedback !== undefined &&
      (priorFeedback.openRepairs.length > 0
        ? priorFeedback.openRepairs.some((issue) => !issue.rootCause.endsWith(":unverified_claim"))
        : priorFeedback.unsatisfiedCriteria.length > 0);
    if (priorFeedback?.previousCommitHash && requiresCodeOrTestRework) {
      const inspectionGit = options.git.lifecycle("inspection").run;
      const [candidateTree, priorTree] = await Promise.all([
        inspectionGit({
          cwd: options.workspace.path,
          args: ["rev-parse", `${commit.revision}^{tree}`],
          allowFailure: true,
        }),
        inspectionGit({
          cwd: options.workspace.path,
          args: ["rev-parse", `${priorFeedback.previousCommitHash}^{tree}`],
          allowFailure: true,
        }),
      ]);
      if (
        candidateTree.exitCode === 0 &&
        priorTree.exitCode === 0 &&
        candidateTree.stdout.trim().length > 0 &&
        candidateTree.stdout.trim() === priorTree.stdout.trim()
      ) {
        throw new Error(
          `Submitted tree is identical to rejected Attempt ${priorFeedback.previousAttempt} (${priorFeedback.previousCommitHash.slice(0, 8)}). ` +
          `Address the Architect's rejection findings and open repair items before calling submit_task.`
        );
      }
    }
  }
  return await createChangeSet({
    ...(validationScope ? { validationScope } : {}),
    ...(validationBudget?.overBudget && validationBudgetJustification !== undefined
      ? {
          validationBudget: {
            summary: cloneValidationBudgetSummary(validationBudget),
            justification: parseValidationBudgetJustification(validationBudgetJustification),
          },
        }
      : {}),
    ...(currentSubmissionProjection?.encodingSafetyPolicyVersion === 1 ? { encodingSafetyPolicyVersion: 1, executeBytes: options.git?.lifecycle("inspection").runBytes } : {}),
    ...(schedulerState(options)?.reviewIntegrityPolicyVersion === 1 ? { reviewIntegrityPolicyVersion: 1 } : {}),
    ...(scopeIdentity ? { submissionScopeIdentity: scopeIdentity } : {}),
    execute: options.git?.lifecycle("inspection").run,
    workspacePath: options.workspace.path,
    taskCommit: commit,
    artifacts: options.artifacts,
    ...(acceptanceCriteria
      ? {
          acceptanceCriteria,
          ...(options.acceptanceCriteriaVersion ?? taskContract?.acceptanceCriteriaVersion) !== undefined
            ? {
                acceptanceCriteriaVersion:
                  options.acceptanceCriteriaVersion ?? taskContract?.acceptanceCriteriaVersion,
              }
            : {},
          criterionEvidenceLinks,
          evidenceRecords,
          taskId: options.taskId,
          attempt,
          assignedWorkerId: options.actorId,
        }
      : { evidenceArtifactHashes: evidenceHashes }),
    externalEffects: externalEffectReferences(
      options.ledger.listRun(options.runId),
      options.sessionId
    ),
    guidanceIds: taskGuidanceIds(options),
    memoryIds: taskMemoryIds(options),
    unresolvedConcerns,
  });
}

export function externalEffectReferences(
  events: readonly ToolLedgerEvent[],
  sessionId: string
): ExternalEffectReference[] {
  const started = new Map<string, ToolLedgerEvent>();
  const effects: ExternalEffectReference[] = [];
  for (const event of events) {
    if (event.sessionId !== sessionId) continue;
    if (event.type === "tool.started" || event.type === "tool.retry_started") {
      started.set(event.key, event);
      continue;
    }
    const origin = started.get(event.key);
    if (!origin) continue;
    const external =
      origin.effect === "external" ||
      origin.access?.external === true ||
      origin.access?.credentialChange === true ||
      origin.outsideWorkspace === true;
    if (!external) continue;
    const artifactHash = event.result?.content.find(
      (block) => block.type === "artifact"
    );
    effects.push({
      kind: origin.access?.capability ?? origin.toolName ?? "external",
      idempotencyKey: origin.key,
      ...(artifactHash?.type === "artifact"
        ? { artifactHash: artifactHash.hash }
        : {}),
    });
  }
  return effects;
}

function taskGuidanceIds(options: Pick<RunWorkerTaskOptions, "schedulerStore" | "runId" | "taskId">): string[] {
  if (!options.schedulerStore) return [];
  const projection = rebuildSchedulerProjection(
    options.schedulerStore.readRun(options.runId)
  );
  return Object.values(projection.guidance)
    .filter((guidance) => guidance.taskId === options.taskId)
    .map((guidance) => guidance.requestId);
}

function taskMemoryIds(options: Pick<RunWorkerTaskOptions, "memoryStore" | "projectId" | "runId" | "taskId">): string[] {
  if (!options.memoryStore || !options.projectId) return [];
  return [...rebuildProjectMemories(
    options.memoryStore.events(options.projectId)
  ).values()]
    .filter(
      (memory) =>
        memory.runId === options.runId &&
        memory.taskId === options.taskId
    )
    .map((memory) => memory.id);
}

function evidenceArtifactHashes(
  records: ReturnType<EvidenceStore["list"]>,
  actorId: string,
  attempt?: number
): string[] {
  return [
    ...new Set(
      records
        .filter(
          (record) =>
            record.actor.id === actorId ||
            (record.actor.role === "subagent" &&
              record.actor.id.startsWith(`${actorId}:`))
        )
        .filter((record) =>
          attempt === undefined ||
          record.attempt === undefined ||
          record.attempt === attempt
        )
        .flatMap((record) => evidenceFactArtifactHashes(record.fact))
    ),
  ];
}

function schedulerState(options: Pick<RunWorkerTaskOptions, "schedulerStore" | "runId">) {
  if (!options.schedulerStore) return undefined;
  const events = options.schedulerStore.readRun(options.runId);
  if (events.length === 0) return undefined;
  return rebuildSchedulerProjection(events);
}

/**
 * Extracts structured rework feedback from the most recent rejected Architect review for a
 * previous attempt of `taskId`, including unsatisfied criteria, open repair items, and the
 * prior rejected attempt's commit hash when recorded in durable state.
 */
export function buildWorkerPriorReviewFeedback(
  projection: SchedulerProjection,
  taskId: string,
  currentAttempt: number,
  startingBaselineRevision?: string
): WorkerPriorReviewFeedback | undefined {
  if (!Number.isSafeInteger(currentAttempt) || currentAttempt <= 1) return undefined;
  const reviewCandidates = [
    ...(projection.reviewHistory?.[taskId] ?? []),
    ...(projection.reviews[taskId] ? [projection.reviews[taskId]!] : []),
  ].filter(
    (review) =>
      review.status === "rejected" &&
      (review.attempt === undefined || review.attempt < currentAttempt)
  );
  if (reviewCandidates.length === 0) return undefined;
  reviewCandidates.sort((left, right) => (left.attempt ?? 0) - (right.attempt ?? 0));
  const priorReview = reviewCandidates[reviewCandidates.length - 1]!;
  const previousAttempt = priorReview.attempt ?? currentAttempt - 1;
  const task = projection.tasks[taskId];
  const deliveryRecords = [
    ...(projection.delivery?.reviewHistory?.[taskId] ?? []),
    ...(projection.delivery?.reviews?.[taskId] ? [projection.delivery.reviews[taskId]!] : []),
  ].filter((record) => record.submissionAttempt === previousAttempt);
  const matchingDelivery = deliveryRecords.findLast((record) => record.stage === "completed");
  const previousCommitHash =
    matchingDelivery?.runnerScope?.taskRevision ??
    matchingDelivery?.runnerEncoding?.taskRevision ??
    task?.reviewSignals?.taskRevision ??
    task?.submissionScope?.taskRevision ??
    task?.encodingSubmission?.taskRevision;
  const unsatisfiedCriteria = (priorReview.criterionVerdicts ?? [])
    .filter((verdict) => verdict.verdict === "unsatisfied")
    .map((verdict) => ({
      criterionId: verdict.criterionId,
      rationale: verdict.rationale,
    }));
  const criterionIds = new Set(task?.acceptanceCriteria?.map((criterion) => criterion.id));
  const proofChecks: NonNullable<WorkerPriorReviewFeedback["proofChecks"]> = [
    ...openBlockingFindings(matchingDelivery).map((finding) => {
      const criterionId = finding.repairProof?.criterionId ?? finding.requirementId;
      return {
        id: finding.id,
        ...(criterionId && criterionIds.has(criterionId) ? { criterionId } : {}),
        location: finding.location,
        check: finding.repairProof?.check ?? finding.claim,
        expected: finding.repairProof?.expected,
        evidenceRefs: finding.evidenceRefs,
      };
    }),
    ...unverifiedClaims(matchingDelivery).map((claim) => {
      const criterionId = claim.claimId.replace(/^claim:/, "");
      return {
        id: claim.claimId,
        ...(criterionIds.has(criterionId) ? { criterionId } : {}),
        check: claim.rationale,
        expected: claim.claim,
        evidenceRefs: matchingDelivery?.claims?.find((item) => item.id === claim.claimId)?.evidenceIds ?? [],
      };
    }),
  ];
  const proofCriteria = new Set(proofChecks.map((item) => item.criterionId));
  const criterionChecks = (priorReview.criterionVerdicts ?? [])
    .filter((verdict) => verdict.verdict === "unsatisfied" && !proofCriteria.has(verdict.criterionId))
    .map((verdict) => ({
      id: verdict.criterionId,
      criterionId: verdict.criterionId,
      check: verdict.rationale,
      expected: task?.acceptanceCriteria?.find((criterion) => criterion.id === verdict.criterionId)?.text,
      evidenceRefs: verdict.evidenceIds,
    }));
  const taskToken = `:${taskId}:`;
  const taskSuffix = `:${taskId}`;
  const openRepairs = Object.values(projection.repairIssues ?? {})
    .filter(
      (issue) =>
        issue.rootCause.includes(taskToken) || issue.rootCause.endsWith(taskSuffix)
    )
    .map((issue) => {
      const latestActiveApproach = [...issue.approaches]
        .reverse()
        .find((approach) => !approach.failed && approach.hypothesis.trim().length > 0);
      const latestAnyApproach = [...issue.approaches]
        .reverse()
        .find((approach) => approach.hypothesis.trim().length > 0);
      const chosenApproach = latestActiveApproach ?? latestAnyApproach;
      return {
        issueId: issue.issueId,
        rootCause: issue.rootCause,
        used: issue.used,
        limit: issue.limit,
        ...(issue.hypotheses.length > 0
          ? { latestHypothesis: issue.hypotheses[issue.hypotheses.length - 1] }
          : {}),
        ...(chosenApproach
          ? {
              decidedApproach: {
                approachId: chosenApproach.approachId,
                hypothesis: chosenApproach.hypothesis,
              },
            }
          : {}),
      };
    });
  return {
    previousAttempt,
    reviewStatus: "rejected",
    reviewSummary: priorReview.summary ?? "",
    ...(previousCommitHash ? { previousCommitHash } : {}),
    ...(startingBaselineRevision ? { startingBaselineRevision } : {}),
    unsatisfiedCriteria,
    ...(proofChecks.length || criterionChecks.length ? { proofChecks: [...proofChecks, ...criterionChecks] } : {}),
    openRepairs,
  };
}

function changeSetFromMessages(
  messages: readonly AgentMessage[],
  changeSetId: string
): ChangeSet | undefined {
  for (const message of [...messages].reverse()) {
    if (
      message.role !== "tool" ||
      typeof message.content !== "object" ||
      Array.isArray(message.content)
    ) {
      continue;
    }
    for (const block of message.content.content) {
      if (
        block.type === "json" &&
        typeof block.value === "object" &&
        block.value !== null &&
        (block.value as { id?: unknown }).id === changeSetId
      ) {
        return block.value as ChangeSet;
      }
    }
  }
  return undefined;
}
