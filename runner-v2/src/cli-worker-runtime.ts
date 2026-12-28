/**
 * The CLI worker loop (docs/plans/2026-11-14-cli-workers.md §3.5, §3.7, §3.11, packet CW5): one attempt of a task by
 * Codex CLI (`codex-cli`), Claude Code (`claude-code`) or agy (`agy`), in place of the API worker's model loop.
 *
 * 1. Refusals before any launch: the CLI on this OS (§3.11), under root (§3.12), a Windows host whose Job containment
 *    is not verified, a `.cmd` the host cannot launch or whose exact argv a `.cmd` launcher refuses. Each is the
 *    Runner's own refusal (§3.11 case 1): the attempt fails with `process_launch_unproven:<code>` and the CLI's health
 *    is untouched; a second one in the same run pauses it with `process_launch_unproven_repeated:<code>`.
 * 2. Launch as the worker's owner, through the managed-process service (its Windows Job or POSIX group), in the task's
 *    worktree, with the prompt on stdin and `AIBOARD_MCP_DEPTH=2` for every process of that owner.
 * 3. Wait for the CLI's result (Claude Code's and agy's `result` event ends the turn, even while a background task
 *    keeps the process up) or its exit (Codex), the attempt's deadline, or the assignment's abort.
 * 4. Prove the stop of everything the owner started before anything is collected. An unproven stop never submits
 *    (§3.11 case 2): it returns `stop_unproven`, and #220's scheduler pause keeps the worktree claim. When the CLI had
 *    delivered its result or exited, the run is recorded `collected: false` first; once the stop is proven, the next
 *    run of the same attempt collects it from the Runner's result file without starting a CLI.
 * 5. Collect: undo the CLI's own commits, restore `docs/project`, compare the project folder, record
 *    `worker.cli_attempt_recorded`, and map the CLI's report onto the shared submit, ask and replan functions.
 *
 * The CLI's report is a claim. Only what the Runner runs itself is evidence (§3.6, CW6's re-runs).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentActor, ToolExecutionContext } from "./agent-contracts.js";
import type { CriterionEvidenceLink } from "./acceptance-contracts.js";
import { BudgetExceededError, type BudgetLedger } from "./budget-ledger.js";
import type { ChangeSet } from "./change-set.js";
import { LOCAL_MCP_DEPTH_LIMIT, type RunnerProcessEnvironment } from "./child-environment.js";
import {
  CLI_ATTEMPT_RECORD_ACTOR,
  CLI_ATTEMPT_RECORD_VERSION,
  CLI_ATTEMPT_RECORDED_EVENT_TYPE,
  boundedRecordText,
  parseCliAttemptRecord,
  resumableCliSession,
  type CliAttemptOutcomeKind,
  type CliAttemptRecord,
} from "./cli-worker-attempt-record.js";
import type { RestartWorkSource } from "./cli-worker-handoff.js";
import {
  CLI_WORKER_ADAPTERS,
  CLI_WORKER_DISPLAY_NAMES,
  buildCliWorkerArgs,
  buildCliWorkerPrompt,
  buildCliWorkerStdin,
  cliExecutableMissingFailure,
  cliWorkerPlatformRefusal,
  cliWorkerResultSchemaJson,
  cliWorkerRootRefusal,
  windowsBatchShimRefusedArguments,
  type CliExecutableForm,
  type CliExecutableResolution,
  type CliLaunchSpec,
  type CliRunReading,
  type CliStreamReader,
} from "./cli-worker-adapters.js";
import { isCliVersion, type CliWorkerProviderId } from "./cli-worker-config.js";
import { cliProviderFailure } from "./cli-worker-failures.js";
import {
  CLI_CHECKS_RERUN_FAILED,
  CLI_FIX_ROUNDS,
  cliCheckDecision,
  cliFixRoundPrompt,
  cliRerunTimeoutMs,
  type CliCheckDecision,
  type CliCheckRerun,
} from "./cli-worker-evidence.js";
import { parseCliWorkerResultText, type CliWorkerResultV1 } from "./cli-worker-result.js";
import type { WorkingTreeIdentity } from "./command-evidence-identity.js";
import type { PermissionProfile } from "./contracts.js";
import type { ExecutionGrantAuthority } from "./execution-grants.js";
import { publishLiveModelOutput } from "./live-model-output.js";
import type { ManagedProcessService } from "./managed-process.js";
import { MANAGED_OUTPUT_READ_MAX_BYTES, MANAGED_OUTPUT_WAIT_MAX_MS } from "./managed-process-contracts.js";
import { OwnedFenceLockUnavailableError } from "./owned-fence-lock.mjs";
import type { ProcessHostSemanticFact } from "./process-host-semantic-probes.js";
import { errorMessage, isProcessStopUnprovenError } from "./process-stop-proof.js";
import type { ProviderFailure } from "./provider-health.js";
import { runnerRunStateSegment } from "./run-state-identity.js";
import type { SchedulerStore } from "./scheduler-store.js";
import { redactSensitiveText } from "./sensitive-redaction.js";
import type { SqliteAgentSessionStore } from "./sqlite-agent-session-store.js";
import type { SettledWorkerOutcome } from "./task-scheduler.js";
import type { ValidationScope } from "./validation-scope.js";
import { requestArchitectGuidance, requestTaskReplan } from "./worker-lifecycle-tools.js";
import { submitWorkerTask, type WorkerSubmissionContext } from "./worker-runtime.js";
import { ForeignHistoryError, type ProjectFolderState, type TaskWorkspace, type WorkspaceManager } from "./workspace-manager.js";

// ---------------------------------------------------------------------------------------------------------------
// Seams

/** The exact owner every process of a worker attempt runs under (managed-process-transport.ts). */
export interface CliWorkerOwner {
  readonly runId: string;
  readonly sessionId: string;
  readonly actor: Readonly<AgentActor>;
}

/** What one read of the CLI's output returned since the previous read. */
export interface CliProcessOutput {
  stdout: string;
  stderr: string;
  /** Output that bounded retention no longer held was skipped: an unfinished line before it is broken. */
  gap: boolean;
  /** The process ended and its output was read to the end. */
  exited: boolean;
  exitCode: number | null;
}

export interface CliProcessHandle {
  readonly processId: string;
  /**
   * Writes `text` to stdin; with `closeInput`, stdin is closed after it. `signal` ends the wait for the CLI to read it
   * (the attempt's cancellation or deadline): the write then fails with an unknown outcome and is never resent.
   */
  write(text: string, closeInput: boolean, signal?: AbortSignal): Promise<void>;
  /** Waits up to `waitMs` for new output. */
  read(waitMs: number): Promise<CliProcessOutput>;
}

/**
 * Launches a CLI as the worker's owner, and stops that owner. Production runs it through `ManagedProcessService`
 * (createManagedCliProcessLauncher), so the CLI and its descendants run in the backend's containment (a Windows Job,
 * a POSIX group) and every process call carries its own grant.
 */
export interface CliProcessLauncher {
  start(input: { owner: CliWorkerOwner; executable: string; args: readonly string[]; cwd: string }): Promise<CliProcessHandle>;
  /** Stops every process the owner started and proves it; throws when the stop is not proven. */
  stopOwner(owner: CliWorkerOwner): Promise<void>;
}

/** The home's settings for one CLI, read when an attempt starts (§3.2, §3.3). */
export interface CliWorkerLaunchSettings {
  executable: CliExecutableResolution;
  /** The attempt's deadline: `maxMinutesPerAttempt` (CWD-6, default 90 minutes). */
  attemptLimitMs: number;
  /** Arguments put before the CLI's own (a test runs `node fake-cli.mjs`); production sets none. */
  argsPrefix?: readonly string[];
  /** The CLI's version, as the run's free checks recorded it. */
  version?: string;
}

export type CliWorkerLaunchSettingsSource = (providerId: CliWorkerProviderId) => Promise<CliWorkerLaunchSettings>;

/** The host facts a CLI launch is refused on (§3.11, §3.12, CW3's Job containment rule). */
export interface CliWorkerHostFacts {
  platform: NodeJS.Platform;
  isRoot: boolean;
  /** Windows: the batch-argv fact every `.cmd` launch reads. */
  windowsBatchArgv?: ProcessHostSemanticFact;
  /** Windows: CLI workers run only when this host's Job containment is verified. */
  jobContainment?: ProcessHostSemanticFact;
  /** Linux: CLI workers run only when this host's cgroup v2 containment is verified. */
  linuxCgroupContainment?: ProcessHostSemanticFact;
}

/**
 * CW8: the owner's Playwright CLI session (§3.10), started before the CLI in the task's worktree, and again for the
 * Runner's re-runs of the CLI's browser checks; production is cli-worker-browser.ts. It stops with the owner.
 */
export interface CliBrowserSessions {
  start?(owner: CliWorkerOwner, input: { workspacePath: string; signal?: AbortSignal }): Promise<
    | { status: "started"; note: string }
    | { status: "none"; note?: string }
    | { status: "start_failed"; reason: string }
  >;
  /**
   * The browser check after the owner's processes are proven stopped (§3.10), read afresh: the owner folder's browsers
   * plus its known escapes (`PlaywrightCliSessions.checkOwnerBrowsers`, the check `removeRun` runs). `escaped` or
   * `unknown` leaves the stop unproven; a known escape stays so until a later check proves it gone.
   */
  checkAfterStop?(owner: CliWorkerOwner): Promise<"none" | "exited" | "escaped" | "unknown">;
  /** The PIDs of the owner's browsers the last check found still running, for the pause reason the owner reads. */
  escapedPids?(owner: CliWorkerOwner): readonly number[];
}

/**
 * CW6: the Runner's re-runs of the checks the CLI reported, as the assigned worker (§3.6); production is
 * `createCliCheckRerunner` (cli-worker-evidence.ts). A throw fails the attempt with `cli_checks_rerun_failed`.
 */
export type CliCheckRerunner = (input: {
  owner: CliWorkerOwner;
  workspace: TaskWorkspace;
  taskId: string;
  attempt: number;
  result: CliWorkerResultV1;
  /** The CLI ran without a browser (case 3): its browser checks are not run. */
  browserUnavailable: boolean;
  /** The task's criteria and validation budget, as the submission reads them. */
  submission: WorkerSubmissionContext;
  /** The tree the CLI left, persisted before the re-runs: every check runs on it, and it is what is submitted. */
  treeBefore?: string;
  signal?: AbortSignal;
}) => Promise<{
  criterionEvidenceLinks: CriterionEvidenceLink[];
  notRun: { what: string; why: string }[];
  /** Each reported check as the Runner re-ran it; a failed one is a gap (§3.6). */
  reruns?: CliCheckRerun[];
  /** Files a re-run changed, which the Runner restored before the commit. */
  restoredPaths?: string[];
}>;

/**
 * Raises `AIBOARD_MCP_DEPTH` to the local MCP door's limit for every process of a CLI worker's owner (§3.11), from
 * before its launch until its stop is proven, so an `aiboard mcp serve` inside the CLI refuses by depth (and the
 * home commands refuse any depth of 1 or more). Composed into the run binding's per-owner environment
 * (child-environment.ts).
 */
/** CW8: set to "1" for every process of a CLI worker's owner (playwright-cli-guard.mjs startInstructionFor). */
export const CLI_WORKER_MARKER_ENV = "AIBOARD_CLI_WORKER";

export class CliWorkerOwners {
  private readonly owners = new Set<string>();

  register(owner: Pick<CliWorkerOwner, "runId" | "sessionId">): void { this.owners.add(ownerKey(owner)); }
  release(owner: Pick<CliWorkerOwner, "runId" | "sessionId">): void { this.owners.delete(ownerKey(owner)); }
  has(owner: Pick<CliWorkerOwner, "runId" | "sessionId">): boolean { return this.owners.has(ownerKey(owner)); }

  // CW8: AIBOARD_CLI_WORKER marks the owner's processes for playwright-cli-guard.mjs, whose "start a session with
  // process.start" instruction a CLI cannot follow; it is a plain marker, never a secret or an MCP setting.
  readonly environmentFor = (owner: { readonly runId: string; readonly sessionId: string }): RunnerProcessEnvironment | undefined =>
    this.owners.has(ownerKey(owner))
      ? Object.freeze({ values: Object.freeze({ [CLI_WORKER_MARKER_ENV]: "1" }), pathPrepend: Object.freeze([]), mcpDepth: LOCAL_MCP_DEPTH_LIMIT })
      : undefined;
}

function ownerKey(owner: Pick<CliWorkerOwner, "runId" | "sessionId">): string {
  return JSON.stringify([owner.runId, owner.sessionId]);
}

export interface CliWorkerRuntimeDeps {
  schedulerStore: SchedulerStore;
  sessions: SqliteAgentSessionStore;
  workspaceManager: WorkspaceManager;
  launcher: CliProcessLauncher;
  settings: CliWorkerLaunchSettingsSource;
  host: CliWorkerHostFacts;
  /** The Runner's state folder: the CLI's schema and result files go to `cli-workers/<run>/<session>/` there. */
  stateDirectory: string;
  /** A tree hash of a worktree's working files, built in a temporary index (command-evidence-identity.ts). */
  captureTree: (cwd: string) => Promise<WorkingTreeIdentity>;
  /**
   * Puts a worktree's working files back to a captured tree (restoreWorkingTree): a Runner that stopped during the
   * re-runs (§3.6) restores the tree the CLI left before it runs them again.
   */
  restoreTree?: (cwd: string, treeId: string) => Promise<string[]>;
  owners?: CliWorkerOwners;
  budgetLedger?: BudgetLedger;
  browser?: CliBrowserSessions;
  rerunChecks?: CliCheckRerunner;
  /**
   * §3.6: why the owner's one-shot commands (the Runner's re-runs) are not proven settled, or undefined when they are
   * (createCliOneShotSettlement). proveCliStop requires it, since the owner's managed stop does not cover them.
   */
  oneShotCommands?: (owner: CliWorkerOwner) => Promise<string | undefined>;
  clock?: () => string;
  now?: () => number;
  /** How long one read waits for output; the deadline and the abort are checked between reads. */
  readWaitMs?: number;
  /**
   * Test seam only: the per-OS refusals (§3.11, cliWorkerPlatformRefusal). Production never sets it, so every CLI stays
   * refused on Linux and macOS; a test lifts it to run a CLI's branch against the fake CLI on such a host.
   */
  platformRefusal?: (providerId: CliWorkerProviderId, platform: NodeJS.Platform) => string | undefined;
}

export interface CliWorkerRuntimeConfig {
  runtimeId: string;
  providerId: CliWorkerProviderId;
  /** null: the CLI's own default (no model flag). */
  model: string | null;
  reasoningEffort?: string;
}

export interface CliWorkerAttemptInput {
  runId: string;
  taskId: string;
  attempt: number;
  workerId: string;
  sessionId: string;
  owner: CliWorkerOwner;
  workspace: TaskWorkspace;
  config: CliWorkerRuntimeConfig;
  /** The same context pack text an API worker gets. */
  contextText: string;
  /**
   * CW7 (§3.9): the handoff from another worker that ran this attempt before, as the prompt's "Earlier work" section.
   * The driver sets it only on this runtime's first run after the switch.
   */
  earlierWork?: string;
  priorEvidence?: readonly string[];
  /**
   * CW7 (§3.5 step 10): the handoff this CLI gets when the work before this run is not the switch handoff's: an earlier
   * run of its own that left no CLI session to resume (as after a Runner restart that cut it off before it reported
   * one), or another runtime's launch on this attempt that a Runner restart cut off.
   */
  freshRestartWork?: (from: RestartWorkSource) => Promise<string | undefined>;
  submission: WorkerSubmissionContext;
  signal?: AbortSignal;
}

export type CliWorkerAttemptResult =
  | { type: "submitted"; changeSet: ChangeSet }
  | { type: "guidance"; requestId: string }
  | { type: "provider_failure"; failure: ProviderFailure }
  | { type: "settled"; outcome: SettledWorkerOutcome }
  | { type: "stop_unproven"; reason: string; outcome: SettledWorkerOutcome };

// ---------------------------------------------------------------------------------------------------------------
// Codes

/** §3.11 case 1: the attempt fails with this prefix and the code; the CLI's health is untouched. */
export const PROCESS_LAUNCH_UNPROVEN_PREFIX = "process_launch_unproven:";
/** A second case 1 in the same run pauses it instead. */
export const PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX = "process_launch_unproven_repeated:";
/** §3.11 case 2: the kept outcome of a CLI run whose result waits for a proven stop. */
export const CLI_COLLECT_PENDING_PREFIX = "cli_collect_pending:";
/**
 * §3.6: the kept outcome of an attempt whose re-runs left a stop unproven (a re-run's own cleanup, a broker timeout, the
 * re-run browser session): the Resume re-enters the attempt, which restores the CLI's tree and re-runs its checks.
 */
export const CLI_RERUNS_PENDING_PREFIX = "cli_reruns_pending:";
/** The worktree changed between the unproven stop and the collect: nothing is collected. */
export const CLI_COLLECT_WORKTREE_CHANGED = "cli_collect_worktree_changed";
/** The prompt did not reach the CLI's stdin (a write refused or past its limit); the stop was proven. */
export const CLI_STDIN_UNDELIVERED = "cli_stdin_undelivered";

class CliStdinUndeliveredError extends Error {
  readonly code = CLI_STDIN_UNDELIVERED;
  constructor(message: string) {
    super(message);
    this.name = "CliStdinUndeliveredError";
  }
}

/** The attempt was cancelled, or reached its deadline, while the prompt was still being delivered. */
class CliPromptDeliveryStoppedError extends Error {
  constructor(readonly stoppedBy: "cancelled" | "deadline", message: string) {
    super(message);
    this.name = "CliPromptDeliveryStoppedError";
  }
}

/** A launch the Runner refuses itself, before anything starts (§3.11 case 1). */
export class CliLaunchRefusedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CliLaunchRefusedError";
  }
}

/** Coded Runner refusals that `ManagedProcessService.start` throws alone, after proving its own cleanup (CW5a). */
const RUNNER_LAUNCH_REFUSAL_CODES = new Set(["windows_batch_argv_unverified"]);

/**
 * The code of a start failure that is case 1 of §3.11: a Runner launch refusal the stop classifier does not mark.
 * `ManagedProcessService.start` throws a failure alone only after its exact cleanup proved the record stopped; an
 * unproven cleanup is an aggregate the classifier marks, and that is case 2 even when its first error is a refusal.
 * Decided by code or class, never by message text; anything else is not case 1.
 */
export function runnerLaunchRefusalCode(error: unknown): string | undefined {
  if (isProcessStopUnprovenError(error)) return undefined;
  if (error instanceof CliLaunchRefusedError) return error.code;
  if (error instanceof AggregateError) return undefined;
  // The OS-lock fence claim at launch ran out of its deadline or was unavailable (§3.11a).
  if (error instanceof OwnedFenceLockUnavailableError) return "owned_fence_unavailable";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && RUNNER_LAUNCH_REFUSAL_CODES.has(code) ? code : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The attempt

const DEFAULT_READ_WAIT_MS = 1_000;
const STDERR_KEEP = 64 * 1024;
/** One stdin write stays under ManagedProcessService's 64 KiB: 16 Ki UTF-16 units are at most 48 KiB of UTF-8. */
const STDIN_CHUNK_UNITS = 16 * 1024;
const OUTPUT_FILE_MAX_BYTES = 4 * 1024 * 1024;
const LIVE_TAIL_CHUNK_CHARS = 4_000;
/** Live turns of a CLI run are numbered apart from an API worker's turns in the same session. */
export const LIVE_TURN_BASE = 1_000_000;
const CONCERN_MAX = 2_000;
const CONCERNS_MAX = 100;

/** The Runner's own record of one CLI run, written before its stop: the source a collect-on-resume reads. */
interface CliRunResultFile {
  version: 1;
  providerId: CliWorkerProviderId;
  runNumber: number;
  exitCode: number | null;
  exited: boolean;
  stoppedBy?: "deadline" | "cancelled";
  reading: CliRunReading;
  /** The task branch's tip before the CLI ran: what `undoForeignCommits` moves back to. */
  recordedTip: string;
  projectBefore: ProjectFolderState;
  browser?: CliAttemptRecord["browser"];
  cliVersion?: string;
  /** The run was launched with the attempt's fix round (§3.6): its `done` has no fix round left. */
  fixRound?: true;
  /** The run's deadline (epoch ms); a fix round after it keeps the same one, so one attempt stays inside CWD-6. */
  deadlineAt?: number;
}

interface Collectable {
  file: CliRunResultFile;
  resultDigest: string;
}

/** A run whose re-runs left a gap the CLI gets its fix round for (§3.6): the next run resumes its session. */
type CliRunResult = CliWorkerAttemptResult | { type: "fix_round" };

/**
 * One CLI attempt: refusals, launch, wait, verified stop, collect (§3.5), and the Runner's re-runs of the reported
 * checks (§3.6). A gap in them sends the CLI into its one fix round (CWD-3), a second run in the same call.
 */
export async function runCliWorkerAttempt(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput): Promise<CliWorkerAttemptResult> {
  // The fix round is counted from the attempt's durable records (submitCliResult), so this loop runs at most
  // 1 + CLI_FIX_ROUNDS times; the bound below only guards that count.
  // CW7's handoff goes to the call's first run only: a fix round after it resumes the session that already has it, and a
  // fresh start gets freshRestartWork.
  const { earlierWork: _earlierWork, ...later } = input;
  for (let run = 0; ; run += 1) {
    const result = await runCliWorkerRun(deps, run === 0 ? input : later);
    if (result.type !== "fix_round") return result;
    if (run >= CLI_FIX_ROUNDS) {
      return { type: "settled", outcome: { type: "failed", reason: `${CLI_CHECKS_RERUN_FAILED}: the CLI was sent into more fix rounds than it has.` } };
    }
  }
}

async function runCliWorkerRun(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput): Promise<CliRunResult> {
  const clock = deps.clock ?? (() => new Date().toISOString());
  const now = deps.now ?? Date.now;
  const { providerId } = input.config;
  const adapter = CLI_WORKER_ADAPTERS[providerId];
  const name = CLI_WORKER_DISPLAY_NAMES[providerId];

  // A submission this session already made is the attempt's outcome (a restart between its commit and its record).
  if (deps.sessions.events(input.sessionId).length === 0) {
    await deps.sessions.create({ sessionId: input.sessionId, runId: input.runId, actor: { role: "worker", id: input.workerId }, occurredAt: clock() });
  } else {
    const recovered = await deps.sessions.load(input.sessionId);
    if (recovered.status === "submitted" && recovered.changeSet) return { type: "submitted", changeSet: recovered.changeSet };
  }

  const folder = cliWorkerStateFolder(deps.stateDirectory, input.runId, input.sessionId);
  const records = cliAttemptRecords(deps.schedulerStore, input);

  // §3.11 case 2, once the stop was proven: collect what the CLI left, starting no CLI.
  const last = records.at(-1);
  if (last && !last.collected) return await collectPending(deps, input, last, records.length, folder, clock);

  if (input.signal?.aborted) return { type: "settled", outcome: { type: "paused", reason: "worker_cancelled" } };

  // §3.6: the Runner stopped during the re-runs of a collected `done` (a crash, a restart, an unproven re-run stop):
  // the tree the CLI left is restored and the re-runs run again, starting no CLI.
  const pendingReruns = await readPendingReruns(folder);
  if (pendingReruns) return await resumeReruns(deps, input, records, pendingReruns, folder, clock);

  // §3.11 case 1: the Runner's own refusals, before anything starts.
  const settings = await deps.settings(providerId);
  const refusal = launchRefusal(deps.host, providerId, settings.executable, deps.platformRefusal ?? cliWorkerPlatformRefusal);
  if (refusal && "failure" in refusal) {
    deps.sessions.suspend(input.sessionId, "provider_error", refusal.failure.message, clock());
    return refusal;
  }
  if (refusal) return launchUnproven(deps.schedulerStore, input.runId, refusal.code);
  const executable = settings.executable as Extract<CliExecutableResolution, { status: "found" }>;

  const runNumber = records.length + 1;
  await mkdir(folder, { recursive: true });
  const schemaPath = join(folder, "result.schema.json");
  const outputPath = join(folder, "last-message.json");
  // An earlier run's Codex result is never read as this one's (CW2 also requires turn.completed in the stream).
  await rm(outputPath, { force: true });
  if (adapter.schemaDelivery === "file") await writeFile(schemaPath, `${cliWorkerResultSchemaJson()}\n`, "utf8");

  const resume = resumableCliSession(records, input.config.runtimeId);
  // §3.6: the attempt's fix round, pending from the `done` whose re-runs left a gap until a run of it delivers a `done`
  // (a question or a provider failure in between keeps it). Its first launch in a resumed CLI session gets the fix round
  // alone; any other launch gets the task again before it.
  const fixRound = await readFixRound(folder);
  const taskContext = !fixRound ? input.contextText : resume && !fixRound.sent ? fixRound.prompt : `${input.contextText}\n\n${fixRound.prompt}`;
  const args = buildCliWorkerArgs(launchSpec(input, { schemaPath, outputPath, worktree: input.workspace.path, resume }));
  const cmdRefusal = cmdLaunchRefusal(deps.host, executable.form, args);
  if (cmdRefusal) return launchUnproven(deps.schedulerStore, input.runId, cmdRefusal);
  // CWD-6: the fix round runs inside the deadline of the run it follows, so a gap never gives the attempt a second time
  // limit. A run after a question or a provider failure (the last record is not that `done`) gets its own, as in CW5:
  // the wait for the answer is not the CLI's time.
  const fixDeadline = fixRound && records.at(-1)?.outcome === "done" ? fixRound.deadlineAt : undefined;
  const deadlineAt = Math.min(now() + settings.attemptLimitMs, fixDeadline ?? Number.POSITIVE_INFINITY);
  if (deadlineAt <= now()) {
    return { type: "settled", outcome: { type: "failed", reason: `cli_attempt_deadline: ${name} reached its time limit for one attempt before its fix round.` } };
  }

  // The tip and project state before this run, written before the launch: a Runner that stopped during the run (a crash,
  // a restart) runs it again with the tip recorded before the first launch, so the stopped CLI's commits are undone too.
  // §3.7: a worktree an earlier CLI left off the task branch is refused at every collect, so no CLI is started in it.
  try {
    await deps.workspaceManager.assertOnTaskBranch(input.workspace);
  } catch (error) {
    if (!(error instanceof ForeignHistoryError)) throw error;
    return { type: "settled", outcome: { type: "failed", reason: cliHistoryRefusal(error) } };
  }
  const { recordedTip, projectBefore, relaunchOf } = await launchBaseline(deps, input, folder, runNumber);
  const usage = beginUsage(deps.budgetLedger, input, clock, runNumber);
  if (usage.exhausted !== undefined) return { type: "settled", outcome: { type: "paused", reason: `budget_exhausted:${usage.exhausted}` } };

  deps.owners?.register(input.owner);
  // The owner's depth registration ends in the finally unless a path below keeps it: a stop not proven yet (the
  // scheduler's retried stop releases it), or a run that goes on to its stop below. A throw anywhere, even before the
  // launch (the browser, the prompt), releases it.
  let keepOwner = false;
  let file: CliRunResultFile;
  let resultDigest: string;
  try {
    // §3.5 step 10: a CLI that cannot resume a session of its own after its own earlier run here (a recorded one, or a
    // launch a Runner restart cut off) starts fresh with the handoff section. The cut-off launch is keyed on the
    // runtime that wrote it (an older launch record names none and counts as this runtime's, as before): another
    // runtime's cut-off launch, refused on its restart and failed over to this one, is the latest work in the worktree.
    const cutOffOwn = relaunchOf === null || relaunchOf === input.config.runtimeId;
    const cutOffOther = typeof relaunchOf === "string" && relaunchOf !== input.config.runtimeId ? relaunchOf : undefined;
    const ownEarlierRun = cutOffOwn || records.some((record) => record.runtimeId === input.config.runtimeId);
    const earlierWork = cutOffOther !== undefined
      ? await input.freshRestartWork?.({ kind: "cut_off", runtimeId: cutOffOther }) ?? input.earlierWork
      : input.earlierWork ?? (!resume && ownEarlierRun ? await input.freshRestartWork?.({ kind: "own", cutOff: cutOffOwn }) : undefined);
    const browser = await startBrowser(deps.browser, input);
    // CW8: before the CLI starts, a session start that failed (case 3) leaves nothing running, and a cancel during the
    // start (which the real start reports as a failed start) stops the session and launches nothing; either stop is
    // proven like any other (§3.11 case 2 when it is not).
    const cancelled = input.signal?.aborted === true;
    if (browser.record?.status === "start_failed" || (browser.record && cancelled)) {
      const settled = await settleBeforeLaunch(deps, input, cancelled ? { type: "paused", reason: "worker_cancelled" } : undefined);
      if (settled) {
        keepOwner = settled.type === "stop_unproven";
        return settled;
      }
    }
    // §3.6 and CW7: a fix round's prompt carries the handoff too, when this run gets one (the first run after a switch,
    // or a fresh start after an earlier run of its own).
    const prompt = buildCliWorkerPrompt({
      taskContext,
      deadlineAt,
      rerunTimeoutMs: cliRerunTimeoutMs(deps.budgetLedger, input.runId, input.taskId, input.submission.validationBudgetMs, input.attempt),
      ...(browser.note ? { browserNote: browser.note } : {}),
      ...(earlierWork ? { earlierWork } : {}),
      ...(input.priorEvidence?.length ? { priorEvidence: input.priorEvidence } : {}),
    });
    let handle: CliProcessHandle;
    try {
      handle = await deps.launcher.start({ owner: input.owner, executable: executable.path, args: [...(settings.argsPrefix ?? []), ...args], cwd: input.workspace.path });
    } catch (error) {
      const code = runnerLaunchRefusalCode(error);
      // A start failure the stop classifier marks keeps the owner's depth until the scheduler's retried stop proves it.
      if (!code) {
        keepOwner = isProcessStopUnprovenError(error);
        throw error;
      }
      // The managed start proved its own cleanup: nothing of this launch runs. The browser session started for it stops
      // with the owner first (CW8).
      const refused = launchUnproven(deps.schedulerStore, input.runId, code);
      if (browser.record?.status !== "started" || refused.type !== "settled") return refused;
      const settled = (await settleBeforeLaunch(deps, input, refused.outcome))!;
      keepOwner = settled.type === "stop_unproven";
      return settled;
    }
    try {
      // From here the CLI may read the fix round: a later launch gives it the task again too.
      if (fixRound && !fixRound.sent) await writeFixRound(folder, { ...fixRound, sent: true });
      const run = await waitForRun(deps, input, handle, adapter.createStreamReader(), adapter.resultDelivery,
        buildCliWorkerStdin(providerId, prompt), deadlineAt, now, runNumber,
        providerId === "codex-cli" ? () => codexOutputComplete(outputPath) : undefined);
      // Codex's -o file is complete at its exit (§3.5 step 4), or once its turn completed and the file parses (§3.11c).
      const outputFile = providerId === "codex-cli" && (run.exited || run.delivered) ? await readBounded(outputPath) : undefined;
      const reading = run.reader.read({
        stderr: run.stderr,
        exitCode: run.exited ? run.exitCode : null,
        ...(outputFile !== undefined ? { outputFile } : {}),
        ...(run.delivered ? { resultDelivered: true } : {}),
        now: now(),
      });
      file = {
        version: 1, providerId, runNumber, exitCode: run.exited ? run.exitCode : null, exited: run.exited,
        ...(run.stoppedBy ? { stoppedBy: run.stoppedBy } : {}),
        reading, recordedTip, projectBefore,
        ...(browser.record ? { browser: browser.record } : {}),
        // Recorded only in the form the attempt record accepts; anything else is left out, never fails the record.
        ...(isCliVersion(settings.version) ? { cliVersion: settings.version } : {}),
        ...(fixRound ? { fixRound: true as const } : {}),
        deadlineAt,
      };
      usage.finish(reading.usage);
      resultDigest = await writeResultFile(join(folder, `run-${runNumber}.result.json`), file);
      keepOwner = true;
    } catch (error) {
      // The wait failed with the CLI started (its stdin, its output): nothing is collected, and the error stands only
      // once the owner's stop is proven.
      const stopFailure = await proveCliStop(deps, input.owner);
      if (stopFailure) {
        keepOwner = true;
        return {
          type: "stop_unproven",
          reason: `${name}'s run failed after its launch (${boundedRecordText(errorMessage(error), 500)}); the stop of its processes is not proven: ${stopFailure}`,
          outcome: { type: "failed", reason: "process_stop_unproven" },
        };
      }
      // The stop is proven: a prompt that never reached the CLI is the Runner's coded failure. It is not a provider
      // failure, so the CLI's health and cooldown stay as they are.
      if (error instanceof CliStdinUndeliveredError) {
        return { type: "settled", outcome: { type: "failed", reason: `${CLI_STDIN_UNDELIVERED}: ${boundedRecordText(error.message, 500)}` } };
      }
      // Stopped while the prompt was still going in: the same outcomes as a run stopped later, with nothing collected.
      if (error instanceof CliPromptDeliveryStoppedError) {
        return error.stoppedBy === "cancelled"
          ? { type: "settled", outcome: { type: "paused", reason: "worker_cancelled" } }
          : { type: "settled", outcome: { type: "failed", reason: `cli_attempt_deadline: ${name} did not finish within its time limit for one attempt (its prompt was still being delivered).` } };
      }
      throw error;
    }
  } finally {
    usage.finish();
    if (!keepOwner) deps.owners?.release(input.owner);
  }

  // The stop: everything the owner started, proven, and the browser it ran (§3.10). Only a verified stop collects.
  const stopFailure = await proveCliStop(deps, input.owner);
  if (stopFailure) {
    if (file.reading.turnEnded || file.exited) {
      const worktree = await worktreeIdentity(deps, input.workspace).catch(() => undefined);
      // A record the store refuses (the run ended, the attempt moved on) keeps nothing to collect: failed below.
      const recorded = worktree !== undefined && (() => {
        try {
          appendRecord(deps.schedulerStore, input, clock, {
            ...recordBase(input, file), collected: false, resultDigest, worktree, stopFailure: boundedRecordText(stopFailure) || "not proven",
          });
          return true;
        } catch {
          return false;
        }
      })();
      if (recorded) {
        const exit = file.exited ? `${name} exited with code ${file.exitCode ?? "unknown"}` : `${name} delivered its result while its process was still running`;
        return {
          type: "stop_unproven",
          reason: `${exit}${file.stoppedBy ? ` after the Runner's ${file.stoppedBy} signal` : ""}; the stop of its processes is not proven: ${stopFailure}`,
          outcome: { type: "paused", reason: `${CLI_COLLECT_PENDING_PREFIX}${input.taskId}` },
        };
      }
    }
    return {
      type: "stop_unproven",
      reason: `${name} ${file.stoppedBy ? `was stopped by the Runner's ${file.stoppedBy}` : "was still running"} without a result; the stop of its processes is not proven: ${stopFailure}`,
      outcome: { type: "failed", reason: "process_stop_unproven" },
    };
  }
  return await collectReleasingOwner(deps, input, { file, resultDigest }, clock);
}

/**
 * The branch tip and project-folder state a run is measured against. A run's launch record is written once, before its
 * CLI starts; finding one means that run started before and has no attempt record, so the Runner stopped during it.
 * Its baseline is kept, and a result file it may have left (never recorded, so never digested) is removed.
 */
async function launchBaseline(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, folder: string, runNumber: number):
  Promise<{ recordedTip: string; projectBefore: ProjectFolderState; relaunchOf?: string | null }> {
  const path = join(folder, `run-${runNumber}.launch.json`);
  let text: string | undefined;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== undefined) {
    const earlier = JSON.parse(text) as { recordedTip?: unknown; projectBefore?: Partial<ProjectFolderState>; runtimeId?: unknown };
    const state = earlier.projectBefore;
    if (typeof earlier.recordedTip !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(earlier.recordedTip) || !state ||
      typeof state.head !== "string" || typeof state.index !== "string" || typeof state.status !== "string") {
      throw new Error(`The CLI run's launch record ${path} cannot be read.`);
    }
    await rm(join(folder, `run-${runNumber}.result.json`), { force: true });
    // CW7: the runtime whose launch was cut off; a launch record written before it was kept names none.
    const relaunchOf = typeof earlier.runtimeId === "string" && earlier.runtimeId ? earlier.runtimeId : null;
    return { recordedTip: earlier.recordedTip, projectBefore: { head: state.head, index: state.index, status: state.status }, relaunchOf };
  }
  // §3.7: the baseline or the Runner's own last commit, never HEAD, so commits an earlier CLI run left are undone too.
  const recordedTip = await deps.workspaceManager.runnerTip(input.workspace);
  const projectBefore = await deps.workspaceManager.projectFolderState();
  await writeFile(path, `${JSON.stringify({ version: 1, recordedTip, projectBefore, runtimeId: input.config.runtimeId })}
`, { encoding: "utf8", flag: "wx" });
  return { recordedTip, projectBefore };
}

/**
 * §3.6: the attempt's fix round, written when a `done`'s re-runs left a gap and kept until a run launched with it
 * delivers a `done` (its result file says `fixRound`). `sent`: a run was launched with it. `deadlineAt`: the deadline of
 * the run it follows (CWD-6).
 */
interface CliFixRoundFile {
  prompt: string;
  sent: boolean;
  deadlineAt?: number;
}

const FIX_ROUND_FILE = "fix-round.json";
const PENDING_RERUNS_FILE = "reruns-pending.json";

async function readFixRound(folder: string): Promise<CliFixRoundFile | undefined> {
  const parsed = await readStateFile(join(folder, FIX_ROUND_FILE)) as { version?: unknown; prompt?: unknown; sent?: unknown; deadlineAt?: unknown } | undefined;
  if (parsed === undefined) return undefined;
  if (parsed.version !== 1 || typeof parsed.prompt !== "string" || !parsed.prompt.trim() || typeof parsed.sent !== "boolean" ||
    (parsed.deadlineAt !== undefined && !Number.isFinite(parsed.deadlineAt))) {
    throw new Error(`The CLI attempt's fix-round record ${join(folder, FIX_ROUND_FILE)} cannot be read.`);
  }
  return { prompt: parsed.prompt, sent: parsed.sent, ...(parsed.deadlineAt !== undefined ? { deadlineAt: parsed.deadlineAt as number } : {}) };
}

/** Written before the run that delivers it starts, so a Runner that stops in between still runs the fix round. */
async function writeFixRound(folder: string, fixRound: CliFixRoundFile): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, FIX_ROUND_FILE), `${JSON.stringify({ version: 1, ...fixRound })}\n`, "utf8");
}

/**
 * §3.6: the tree the CLI left, written before the first re-run of a collected `done` and removed once that `done`'s
 * outcome is decided (submitted, a fix round written, or failed). Found on entry, the Runner stopped during the re-runs.
 */
interface PendingReruns {
  runNumber: number;
  resultDigest: string;
  treeId: string;
  /**
   * The time left on the CLI run's deadline when the re-runs started, less the time of re-run passes a held stop ended:
   * a fix round's deadline counts from it, so the owner's wait while the attempt is held is never the CLI's time.
   */
  remainingMs?: number;
}

async function readPendingReruns(folder: string): Promise<PendingReruns | undefined> {
  const parsed = await readStateFile(join(folder, PENDING_RERUNS_FILE)) as Partial<PendingReruns> & { version?: unknown } | undefined;
  if (parsed === undefined) return undefined;
  if (parsed.version !== 1 || !Number.isSafeInteger(parsed.runNumber) || typeof parsed.resultDigest !== "string" ||
    typeof parsed.treeId !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.treeId) ||
    (parsed.remainingMs !== undefined && !(Number.isFinite(parsed.remainingMs) && parsed.remainingMs >= 0))) {
    throw new Error(`The CLI attempt's re-run record ${join(folder, PENDING_RERUNS_FILE)} cannot be read.`);
  }
  return {
    runNumber: parsed.runNumber!, resultDigest: parsed.resultDigest, treeId: parsed.treeId,
    ...(parsed.remainingMs !== undefined ? { remainingMs: parsed.remainingMs } : {}),
  };
}

async function writePendingReruns(folder: string, pending: PendingReruns): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, PENDING_RERUNS_FILE), `${JSON.stringify({ version: 1, ...pending })}\n`, "utf8");
}

async function clearPendingReruns(folder: string): Promise<void> {
  await rm(join(folder, PENDING_RERUNS_FILE), { force: true });
}

/** Puts the tree the CLI left back after a failed re-run; returns why it could not, or undefined. */
async function restorePersistedTree(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, treeId: string): Promise<string | undefined> {
  try {
    const current = await deps.captureTree(input.workspace.path);
    if (current.status === "known" && current.treeId === treeId) return undefined;
    if (!deps.restoreTree) return "The tree the CLI left could not be restored: the working-tree restore is unavailable.";
    await deps.restoreTree(input.workspace.path, treeId);
    return undefined;
  } catch (error) {
    return `The tree the CLI left could not be restored: ${boundedRecordText(errorMessage(error), 500)}`;
  }
}

async function readStateFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`The CLI attempt's record ${path} cannot be read.`);
  }
}

/**
 * The re-runs of a collected `done` a stopped Runner left unfinished: the CLI's result is read again from the Runner's
 * own result file, the tree the CLI left is restored, and the re-runs run again.
 */
async function resumeReruns(
  deps: CliWorkerRuntimeDeps,
  input: CliWorkerAttemptInput,
  records: readonly CliAttemptRecord[],
  pending: PendingReruns,
  folder: string,
  clock: () => string,
): Promise<CliRunResult> {
  const failed = (why: string): CliRunResult => ({ type: "settled", outcome: { type: "failed", reason: `${CLI_CHECKS_RERUN_FAILED}: ${why}` } });
  if (!records.some((record) => record.collected && record.outcome === "done" && record.resultDigest === pending.resultDigest)) {
    return failed("the re-runs a stopped Runner left belong to no collected run of the CLI");
  }
  let text: string;
  try {
    text = await readFile(join(folder, `run-${pending.runNumber}.result.json`), "utf8");
  } catch {
    return failed("the Runner's result file for the CLI's run is missing");
  }
  const resultDigest = createHash("sha256").update(text).digest("hex");
  if (resultDigest !== pending.resultDigest) return failed("the Runner's result file for the CLI's run differs from its recorded digest");
  let file: CliRunResultFile;
  try {
    file = JSON.parse(text) as CliRunResultFile;
  } catch {
    return failed("the Runner's result file for the CLI's run cannot be read");
  }
  const outcome = file.reading?.outcome;
  if (file.version !== 1 || file.providerId !== input.config.providerId || file.runNumber !== pending.runNumber ||
    outcome?.type !== "result" || outcome.result.outcome !== "done") {
    return failed("the Runner's result file belongs to another CLI run");
  }
  if (!deps.restoreTree) return failed("the working-tree restore is unavailable, so the tree the CLI left cannot be restored");
  try {
    const current = await deps.captureTree(input.workspace.path);
    if (current.status !== "known" || current.treeId !== pending.treeId) await deps.restoreTree(input.workspace.path, pending.treeId);
  } catch (error) {
    return failed(`the tree the CLI left could not be restored: ${boundedRecordText(errorMessage(error), 1_000)}`);
  }
  // The re-runs run as the owner, with its depth registration held until their browser session is proven stopped (CW8).
  deps.owners?.register(input.owner);
  return await releasingOwner(deps, input, () => submitCliResult(deps, input, { file, resultDigest }, outcome.result, clock, pending));
}

/** The Runner-owned folder of one worker session's CLI files (§3.5 step 2), outside the worktree. */
export function cliWorkerStateFolder(stateDirectory: string, runId: string, sessionId: string): string {
  return join(stateDirectory, "cli-workers", runnerRunStateSegment(runId), runnerRunStateSegment(sessionId));
}

/**
 * Stops the CLI owner's processes, checks that the Runner's one-shot commands for it are settled (§3.6) and checks the
 * browser record of that stop (§3.10). Returns why the stop is not proven, or undefined when it is. The driver's
 * `retryStop` runs the same check for a CLI attempt, so a held re-run attempt re-enters only once its commands settle.
 */
export async function proveCliStop(deps: Pick<CliWorkerRuntimeDeps, "launcher" | "browser" | "oneShotCommands" | "rerunChecks">, owner: CliWorkerOwner): Promise<string | undefined> {
  try {
    await deps.launcher.stopOwner(owner);
  } catch (error) {
    return errorMessage(error);
  }
  // §3.6: the Runner's re-runs are one-shot commands the managed stop does not cover; each must be settled. Runtime
  // deps that re-run checks but cannot read those commands prove nothing about them, as the re-runner holds then too.
  try {
    if (!deps.oneShotCommands) {
      if (deps.rerunChecks) return "the Runner cannot check the commands it ran for this attempt";
    } else {
      const unsettled = await deps.oneShotCommands(owner);
      if (unsettled) return unsettled;
    }
  } catch (error) {
    return `the commands the Runner ran for this attempt could not be checked: ${boundedRecordText(errorMessage(error), 500)}`;
  }
  let browser: Awaited<ReturnType<NonNullable<CliBrowserSessions["checkAfterStop"]>>> | undefined;
  try {
    browser = await deps.browser?.checkAfterStop?.(owner);
  } catch {
    browser = "unknown";
  }
  if (browser === "escaped") {
    // The owner's way out: stop that browser, then Resume. Its PIDs, so the owner need not read the Runner's log.
    let pids: readonly number[] = [];
    try { pids = deps.browser?.escapedPids?.(owner) ?? []; } catch { /* the reason still stands without them */ }
    return `the browser the CLI's session ran is still running (${pids.length ? `PID${pids.length > 1 ? "s" : ""} ${pids.slice(0, 16).join(", ")}` : "its PIDs are in the Runner's log"}); stop it, then Resume`;
  }
  if (browser === "unknown") {
    return "the browser the CLI's session ran is not known to be stopped: the Runner could not read its processes (the Runner's log names what it found); Resume checks again";
  }
  return undefined;
}

/** The CLI runs of this attempt and session, oldest first. */
export function cliAttemptRecords(store: SchedulerStore, input: Pick<CliWorkerAttemptInput, "runId" | "taskId" | "attempt" | "sessionId">): CliAttemptRecord[] {
  return store.readRun(input.runId)
    .filter((event) => event.type === CLI_ATTEMPT_RECORDED_EVENT_TYPE)
    .map((event) => parseCliAttemptRecord(event.payload))
    .filter((record) => record.taskId === input.taskId && record.attempt === input.attempt && record.sessionId === input.sessionId);
}

function launchRefusal(host: CliWorkerHostFacts, providerId: CliWorkerProviderId, executable: CliExecutableResolution,
  platformRefusal: (providerId: CliWorkerProviderId, platform: NodeJS.Platform) => string | undefined):
  { code: string } | { type: "provider_failure"; failure: ProviderFailure } | undefined {
  if (platformRefusal(providerId, host.platform)) return { code: "cli_worker_platform_refused" };
  if (host.isRoot && cliWorkerRootRefusal(providerId)) return { code: "cli_worker_root_refused" };
  // CW3's rule (§3.11): on Windows a CLI runs only inside a Job this host verified it can hold.
  if (host.platform === "win32" && host.jobContainment !== "verified") return { code: "job_containment_unverified" };
  // On Linux a CLI runs only inside a cgroup v2 scope this host verified can contain detached descendants.
  if (host.platform === "linux" && host.linuxCgroupContainment !== "verified") return { code: "cgroup_containment_unverified" };
  // The executable is gone, or the home names one AIBoard does not launch: the owner must fix the setup (§3.8).
  if (executable.status === "missing") return { type: "provider_failure", failure: cliExecutableMissingFailure(providerId) };
  if (executable.status === "refused") return { type: "provider_failure", failure: cliProviderFailure("authentication", executable.reason, Date.now()) };
  if (executable.status === "unknown") return { code: "cli_executable_unknown" };
  return undefined;
}

/**
 * A `.cmd` CLI on Windows (§3.2, §3.5's open point): the host must launch `.cmd` files at all, and the exact argv must
 * hold none of the characters both Windows launchers refuse in a `.cmd` argument. A launch they refuse throws an
 * uncoded error, which is not case 1, so it must never be reached: it is refused here with a code.
 */
function cmdLaunchRefusal(host: CliWorkerHostFacts, form: CliExecutableForm, args: readonly string[]): string | undefined {
  if (host.platform !== "win32" || form !== "cmd") return undefined;
  if (host.windowsBatchArgv !== "verified") return "windows_batch_argv_unverified";
  return windowsBatchShimRefusedArguments(args).length > 0 ? "cli_launch_argv_unsafe" : undefined;
}

/** Case 1: `failed` the first time in the run, `paused` after (§3.11). */
function launchUnproven(store: SchedulerStore, runId: string, code: string): CliWorkerAttemptResult {
  const earlier = store.readRun(runId).some((event) => event.type === "task.transitioned" &&
    String((event.payload.patch as { failureReason?: unknown } | undefined)?.failureReason ?? "").startsWith(PROCESS_LAUNCH_UNPROVEN_PREFIX));
  return earlier
    ? { type: "settled", outcome: { type: "paused", reason: `${PROCESS_LAUNCH_UNPROVEN_REPEATED_PREFIX}${code}` } }
    : { type: "settled", outcome: { type: "failed", reason: `${PROCESS_LAUNCH_UNPROVEN_PREFIX}${code}` } };
}

function launchSpec(input: CliWorkerAttemptInput, paths: { schemaPath: string; outputPath: string; worktree: string; resume?: string }): CliLaunchSpec {
  const common = {
    mode: "worker" as const,
    model: input.config.model,
    ...(input.config.reasoningEffort !== undefined ? { reasoningEffort: input.config.reasoningEffort } : {}),
  };
  switch (input.config.providerId) {
    case "codex-cli":
      return { providerId: "codex-cli", ...common, schemaPath: paths.schemaPath, outputPath: paths.outputPath, worktree: paths.worktree,
        ...(paths.resume ? { resumeThreadId: paths.resume } : {}) };
    case "claude-code":
      return { providerId: "claude-code", ...common, schemaJson: cliWorkerResultSchemaJson(), sessionId: paths.resume ?? randomUUID(),
        ...(paths.resume ? { resume: true } : {}) };
    case "agy":
      return { providerId: "agy", ...common, schemaPath: paths.schemaPath, ...(paths.resume ? { resumeConversationId: paths.resume } : {}) };
  }
}

/** One budget-ledger entry per CLI run (§3.5 step 9): tokens when the CLI reported them, cost 0, and its active time. */
function beginUsage(ledger: BudgetLedger | undefined, input: CliWorkerAttemptInput, clock: () => string, runNumber: number):
  { exhausted?: string; finish(usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalInputTokens: number }): void } {
  if (!ledger) return { finish() {} };
  // One reservation per launch: a run the Runner stopped during (a crash, a restart, a wait that failed after its proven
  // stop) is launched again under the same run number and its own usage, so a key of the run number alone would settle
  // the same reservation twice with different amounts, which the ledger refuses as an idempotency conflict.
  const reservationId = `cli:${input.sessionId}:${runNumber}:${randomUUID()}`;
  try {
    ledger.reserve({
      scopeId: input.runId, reservationId, kind: "model",
      attribution: { runtimeId: input.config.runtimeId, providerId: input.config.providerId, modelId: input.config.model ?? "default", role: "worker", sessionId: input.sessionId, taskId: input.taskId },
      costBasis: { kind: "account_not_metered" },
      estimate: { inputTokens: 0, outputTokens: 0, estimatedCostMicros: 0 },
      occurredAt: clock(), idempotencyKey: `reserve:${reservationId}`,
    });
  } catch (error) {
    if (error instanceof BudgetExceededError) return { exhausted: error.message, finish() {} };
    throw error;
  }
  const segmentId = `active:${reservationId}`;
  ledger.startActive({ scopeId: input.runId, segmentId, occurredAt: clock(), idempotencyKey: `start:${segmentId}` });
  let settled = false;
  return {
    finish(usage) {
      if (settled) return;
      settled = true;
      const read = usage?.cacheReadTokens ?? 0, written = usage?.cacheWriteTokens ?? 0;
      ledger.settle({
        scopeId: input.runId, reservationId,
        actual: {
          inputTokens: usage ? Math.max(0, usage.totalInputTokens - read - written) : 0,
          cachedInputTokens: read, cacheWriteInputTokens: written,
          outputTokens: usage?.outputTokens ?? 0, estimatedCostMicros: 0,
        },
        tokenSources: { inputTokens: usage ? "reported" : "estimated", outputTokens: usage ? "reported" : "estimated" },
        costBasis: { kind: "account_not_metered" },
        occurredAt: clock(), idempotencyKey: `settle:${reservationId}`,
      });
      ledger.stopActive({ scopeId: input.runId, segmentId, occurredAt: clock(), idempotencyKey: `stop:${segmentId}` });
    },
  };
}

async function startBrowser(sessions: CliBrowserSessions | undefined, input: CliWorkerAttemptInput):
  Promise<{ note?: string; record?: CliAttemptRecord["browser"] }> {
  if (!sessions?.start) return {};
  // §3.11 case 3: a session that does not start is recorded; the CLI runs without a browser and the run never pauses.
  let started: Awaited<ReturnType<NonNullable<CliBrowserSessions["start"]>>>;
  try {
    started = await sessions.start(input.owner, { workspacePath: input.workspace.path, ...(input.signal ? { signal: input.signal } : {}) });
  } catch (error) {
    started = { status: "start_failed", reason: errorMessage(error) };
  }
  if (started.status === "started") return { note: started.note, record: { status: "started" } };
  if (started.status === "none") return { ...(started.note ? { note: started.note } : {}), record: { status: "none" } };
  return {
    note: "No browser is running for this task: the Runner could not start its Playwright CLI session, so browser checks are not run. Do not browse or start a session yourself; put any browser check in notRun with that reason.",
    record: { status: "start_failed", reason: boundedRecordText(started.reason, 300) },
  };
}

/**
 * CW8: proves the owner's stop before any CLI is launched: after a browser session start that failed (case 3), a
 * cancel during the start, or a launch the Runner refused after the session started. Undefined when the stop is proven
 * and there is no outcome to settle; otherwise the outcome, or `stop_unproven` keeping it when the stop is not proven
 * (§3.11 case 2: no CLI ran, so there is nothing to collect).
 */
async function settleBeforeLaunch(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, outcome: SettledWorkerOutcome | undefined):
  Promise<CliWorkerAttemptResult | undefined> {
  const stopFailure = await proveCliStop(deps, input.owner);
  if (stopFailure) {
    return {
      type: "stop_unproven",
      reason: `${CLI_WORKER_DISPLAY_NAMES[input.config.providerId]} was not started; the stop of the Playwright CLI session the Runner started for it is not proven: ${stopFailure}`,
      outcome: outcome ?? { type: "failed", reason: "process_stop_unproven" },
    };
  }
  return outcome ? { type: "settled", outcome } : undefined;
}

type CliRerunResult = Awaited<ReturnType<CliCheckRerunner>>;

/**
 * CW8: the Runner's re-runs of the CLI's checks (CW6's seam). When the CLI ran with a browser and reported checks, the
 * owner's session is started again for the re-runs (the CLI's own session stopped with the CLI) and stopped, proven,
 * before anything is submitted. A session that does not start makes the re-runs run
 * without a browser, so its browser checks are not run (case 3).
 */
async function rerunReportedChecks(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, file: CliRunResultFile, result: CliWorkerResultV1,
  treeBefore: string):
  Promise<{ reruns: CliRerunResult; concern?: string } | { stopUnproven: string }> {
  if (!deps.rerunChecks) return { reruns: { criterionEvidenceLinks: [], notRun: [] } };
  // Whenever the CLI ran with a browser: a check may browse from inside its own program (one that starts a server,
  // drives `playwright-cli` and stops it), so the re-runs get the environment the CLI had, not only bare commands.
  const browsing = file.browser?.status === "started" && result.checks.length > 0;
  const session = browsing ? (await startBrowser(deps.browser, input)).record : undefined;
  let reruns: CliRerunResult | undefined;
  let failure: { error: unknown } | undefined;
  try {
    reruns = await deps.rerunChecks({
      owner: input.owner, workspace: input.workspace, taskId: input.taskId, attempt: input.attempt, result,
      browserUnavailable: browsing ? session?.status !== "started" : file.browser?.status !== "started",
      submission: input.submission, treeBefore,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    failure = { error };
  }
  // The session's stop is proven whatever the re-runs did; an unproven stop wins over their result or error.
  if (session && session.status !== "none") {
    const stopFailure = await proveCliStop(deps, input.owner);
    if (stopFailure) return { stopUnproven: stopFailure };
  }
  if (failure) throw failure.error;
  return {
    reruns: reruns!,
    ...(session?.status === "start_failed"
      ? { concern: `The Runner could not start the Playwright CLI session for its re-runs, so the browser checks were not re-run: ${session.reason ?? "no reason recorded"}` }
      : {}),
  };
}

interface RunWait {
  reader: CliStreamReader;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  stoppedBy?: "deadline" | "cancelled";
  /** Codex: its turn completed and its -o file parsed while its Job still ran (§3.11c). */
  delivered?: boolean;
}

/**
 * §3.11c: whether Codex's -o file holds a whole result. Under the Windows Job the managed process counts as running
 * until every process in the Job has exited, so a server a Codex command left running would hold the run to its
 * deadline. Once the stream has `turn.completed` and the file parses, the result is Codex's, as Claude Code's `result`
 * event is; the owner's stop then ends what is left, and only a proven stop collects. A file Codex is still writing
 * does not parse, so it is read again on the next pass.
 */
async function codexOutputComplete(outputPath: string): Promise<boolean> {
  const bytes = await readBounded(outputPath);
  return bytes !== null && bytes.byteLength > 0 && parseCliWorkerResultText(Buffer.from(bytes).toString("utf8")).ok;
}

async function waitForRun(
  deps: CliWorkerRuntimeDeps,
  input: CliWorkerAttemptInput,
  handle: CliProcessHandle,
  reader: CliStreamReader,
  delivery: "exit_output_file" | "result_event",
  stdin: string,
  deadline: number,
  now: () => number,
  runNumber: number,
  /** For `exit_output_file`: whether the result is whole before the exit (codexOutputComplete). */
  outputComplete?: () => Promise<boolean>,
): Promise<RunWait> {
  const live = liveTail(input, runNumber);
  const chunks = stdinChunks(stdin);
  const stopped = (by: "cancelled" | "deadline", index: number) => new CliPromptDeliveryStoppedError(by,
    `The attempt was ${by === "cancelled" ? "cancelled" : "past its deadline"} while the prompt's write ${index + 1} of ${chunks.length} still waited for the CLI to read it.`);
  for (let index = 0; index < chunks.length; index += 1) {
    // Each write waits until the CLI reads it, up to ManagedProcessService's ceiling (MANAGED_INPUT_WRITE_CEILING_MS),
    // and never past the attempt's cancellation or what is left of its deadline, across all the chunks. A write that
    // still lands after either is read as before: the wait below records the stop.
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), Math.max(0, deadline - now()));
    try {
      await handle.write(chunks[index]!, index === chunks.length - 1, input.signal ? AbortSignal.any([input.signal, timer.signal]) : timer.signal);
    } catch (error) {
      if (input.signal?.aborted) throw stopped("cancelled", index);
      if (timer.signal.aborted || deadline - now() <= 0) throw stopped("deadline", index);
      // A CLI that has not started reading its stdin by the ceiling, with the pipe buffer full, reaches it: the
      // Runner's failure, not the CLI's.
      throw new CliStdinUndeliveredError(`The prompt's write ${index + 1} of ${chunks.length} to the CLI's stdin was not delivered: ${errorMessage(error)}`);
    } finally {
      clearTimeout(timeout);
    }
  }
  let stderr = "";
  let exited = false;
  let exitCode: number | null = null;
  let stoppedBy: RunWait["stoppedBy"];
  let delivered = false;
  try {
    for (;;) {
      if (input.signal?.aborted) {
        if (reader.noteRunnerStop("cancelled")) stoppedBy = "cancelled";
        break;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (reader.noteRunnerStop("deadline")) stoppedBy = "deadline";
        break;
      }
      const page = await handle.read(Math.max(0, Math.min(deps.readWaitMs ?? DEFAULT_READ_WAIT_MS, remaining)));
      // A skipped stretch breaks the line it cut; the reader drops that line, never misreads it.
      if (page.gap) reader.push("\n");
      if (page.stdout) {
        reader.push(page.stdout);
        live.delta(page.stdout);
      }
      if (page.stderr) stderr = (stderr + page.stderr).slice(-STDERR_KEEP);
      if (page.exited) {
        exited = true;
        exitCode = page.exitCode;
        break;
      }
      // Claude Code's and agy's result event ends the turn, even while a background task keeps the process up.
      if (delivery === "result_event" && reader.turnEnded) break;
      if (delivery === "exit_output_file" && reader.turnEnded && outputComplete && await outputComplete()) {
        delivered = true;
        break;
      }
    }
  } finally {
    reader.end();
    live.finish();
  }
  // A pending read can report the owner's stop before the loop checks the abort again.
  if (exited && exitCode === null && input.signal?.aborted && reader.noteRunnerStop("cancelled")) {
    stoppedBy = "cancelled";
  }
  return { reader, stderr, exited, exitCode, ...(stoppedBy ? { stoppedBy } : {}), ...(delivered ? { delivered } : {}) };
}

/** The prompt on stdin in writes ManagedProcessService accepts, never splitting a surrogate pair. */
export function stdinChunks(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + STDIN_CHUNK_UNITS);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks.length ? chunks : [""];
}

/** Run details' live tail (live-model-output.ts): the CLI's stdout as it arrives, redacted and bounded. */
function liveTail(input: CliWorkerAttemptInput, runNumber: number) {
  const identity = { runId: input.runId, sessionId: input.sessionId, actor: { role: "worker" as const, id: input.workerId }, turn: LIVE_TURN_BASE + runNumber, attempt: 1 };
  publishLiveModelOutput({ ...identity, phase: "reset", text: "" });
  return {
    delta(text: string) {
      for (let start = 0; start < text.length; start += LIVE_TAIL_CHUNK_CHARS) {
        const piece = redactSensitiveText(text.slice(start, start + LIVE_TAIL_CHUNK_CHARS), LIVE_TAIL_CHUNK_CHARS);
        if (piece) publishLiveModelOutput({ ...identity, phase: "delta", text: piece, channel: "tool" });
      }
    },
    finish() { publishLiveModelOutput({ ...identity, phase: "finish", text: "" }); },
  };
}

async function readBounded(path: string): Promise<Uint8Array | null> {
  try {
    const bytes = await readFile(path);
    return bytes.byteLength <= OUTPUT_FILE_MAX_BYTES ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

async function writeResultFile(path: string, file: CliRunResultFile): Promise<string> {
  const text = `${JSON.stringify(file)}\n`;
  await writeFile(path, text, { encoding: "utf8", flag: "wx" });
  return createHash("sha256").update(text).digest("hex");
}

async function worktreeIdentity(deps: CliWorkerRuntimeDeps, workspace: TaskWorkspace): Promise<{ head: string; tree?: string }> {
  const head = await deps.workspaceManager.workspaceHead(workspace);
  const tree = await deps.captureTree(workspace.path);
  return { head, ...(tree.status === "known" ? { tree: tree.treeId } : {}) };
}

function recordBase(input: CliWorkerAttemptInput, file: CliRunResultFile): Omit<CliAttemptRecord, "collected"> {
  const reading = file.reading;
  const outcome: CliAttemptOutcomeKind = reading.outcome.type === "result" ? reading.outcome.result.outcome
    : reading.outcome.type === "failure" ? "failure" : "stopped";
  const summary = reading.outcome.type === "result" ? reading.outcome.result.summary
    : reading.outcome.type === "failure" ? reading.outcome.failure.message : undefined;
  return {
    version: CLI_ATTEMPT_RECORD_VERSION,
    taskId: input.taskId, attempt: input.attempt, workerId: input.workerId, sessionId: input.sessionId,
    runtimeId: input.config.runtimeId, providerId: input.config.providerId,
    ...(file.cliVersion ? { cliVersion: file.cliVersion } : {}),
    ...(input.config.model ? { model: input.config.model } : {}),
    ...(reading.model ? { reportedModel: reading.model } : {}),
    ...(reading.sessionId ? { cliSessionId: reading.sessionId } : {}),
    exitCode: file.exitCode,
    ...(file.stoppedBy ? { stoppedBy: file.stoppedBy } : {}),
    outcome,
    ...(reading.outcome.type === "failure" ? { failureKind: reading.outcome.failure.kind } : {}),
    ...(summary?.trim() ? { summary: boundedRecordText(redactSensitiveText(summary, 4_000)) } : {}),
    ...(reading.usage ? { usage: { ...reading.usage } } : {}),
    ...(file.browser ? { browser: { ...file.browser } } : {}),
  };
}

function appendRecord(store: SchedulerStore, input: CliWorkerAttemptInput, clock: () => string, record: CliAttemptRecord): void {
  const index = cliAttemptRecords(store, input).length + 1;
  store.append({
    runId: input.runId,
    type: CLI_ATTEMPT_RECORDED_EVENT_TYPE,
    occurredAt: clock(),
    actor: { ...CLI_ATTEMPT_RECORD_ACTOR },
    idempotencyKey: `cli-attempt:${input.taskId}:${input.attempt}:${input.sessionId}:${index}`,
    payload: parseCliAttemptRecord(record) as unknown as Record<string, unknown>,
  });
}

/** §3.11 case 2, second Resume: the stop was proven; collect from the Runner's result file if nothing changed since. */
async function collectPending(
  deps: CliWorkerRuntimeDeps,
  input: CliWorkerAttemptInput,
  pending: CliAttemptRecord,
  runNumber: number,
  folder: string,
  clock: () => string,
): Promise<CliRunResult> {
  // Collected only after a proven stop, proven here too rather than trusted to the caller's retried stop.
  const stopFailure = await proveCliStop(deps, input.owner);
  if (stopFailure) {
    return {
      type: "stop_unproven",
      reason: `the stop of the CLI's processes is still not proven: ${stopFailure}`,
      outcome: { type: "paused", reason: `${CLI_COLLECT_PENDING_PREFIX}${input.taskId}` },
    };
  }
  const changed = (what: string): CliWorkerAttemptResult =>
    ({ type: "settled", outcome: { type: "failed", reason: `${CLI_COLLECT_WORKTREE_CHANGED}: ${what}` } });
  let text: string;
  try {
    text = await readFile(join(folder, `run-${runNumber}.result.json`), "utf8");
  } catch {
    return changed("the Runner's result file for the CLI's run is missing");
  }
  const resultDigest = createHash("sha256").update(text).digest("hex");
  if (resultDigest !== pending.resultDigest) return changed("the Runner's result file for the CLI's run differs from its recorded digest");
  let file: CliRunResultFile;
  try {
    file = JSON.parse(text) as CliRunResultFile;
  } catch {
    return changed("the Runner's result file for the CLI's run cannot be read");
  }
  if (file.version !== 1 || file.providerId !== input.config.providerId || file.runNumber !== runNumber) {
    return changed("the Runner's result file belongs to another CLI run");
  }
  const now = await worktreeIdentity(deps, input.workspace).catch(() => undefined);
  if (!now) return changed("the worktree as it is now could not be read");
  if (now.head !== pending.worktree!.head) return changed(`HEAD is ${now.head}, not ${pending.worktree!.head} as the CLI left it`);
  if (!pending.worktree!.tree || !now.tree) return changed("the working files' tree hash could not be built, so they cannot be compared");
  if (now.tree !== pending.worktree!.tree) return changed(`the working files differ from what the CLI left (tree ${now.tree}, not ${pending.worktree!.tree})`);
  return await collectReleasingOwner(deps, input, { file, resultDigest }, clock);
}

/**
 * §3.7: the coded failure the Architect sees (task_failure_resolution_required) when the CLI left the task branch's
 * history so the Runner cannot take its work. A history the CLI rewrote or merged into fails this run only. A worktree
 * left off the task branch (detached, another branch, an unsettled operation) is kept as the CLI left it, files
 * included, and every later CLI run in it is refused before its launch: the work needs a new task (a new worktree).
 */
export function cliHistoryRefusal(error: ForeignHistoryError): string {
  const offBranch = error.kind === "detached" || error.kind === "other_branch" || error.kind === "unsettled";
  return `${error.code}:${error.kind}: ${error.message}${offBranch
    ? " The task's worktree is kept as the CLI left it, and no CLI run is started in it again; replan the work as a new task."
    : ""}`;
}

/**
 * Collects, and releases the owner's depth registration (§3.11) once nothing of the attempt runs: after the re-runs'
 * browser session (CW8) is proven stopped, not before. A re-run session whose stop is not proven keeps it until the
 * scheduler's retried stop proves it.
 */
async function collectReleasingOwner(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, collectable: Collectable, clock: () => string): Promise<CliRunResult> {
  return await releasingOwner(deps, input, () => collect(deps, input, collectable, clock));
}

/**
 * Runs `work` and then releases the owner's depth registration, unless a stop it reached is not proven: a
 * `stop_unproven` result, or a re-run's classified stop error (CW6), keeps it until the scheduler's retried stop.
 */
async function releasingOwner(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, work: () => Promise<CliRunResult>): Promise<CliRunResult> {
  let result: CliRunResult;
  try {
    result = await work();
  } catch (error) {
    if (!isProcessStopUnprovenError(error)) deps.owners?.release(input.owner);
    throw error;
  }
  if (result.type !== "stop_unproven") deps.owners?.release(input.owner);
  return result;
}

/** §3.5 steps 6 and 7: after a proven stop. */
async function collect(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, collectable: Collectable, clock: () => string): Promise<CliRunResult> {
  const { file, resultDigest } = collectable;
  const name = CLI_WORKER_DISPLAY_NAMES[file.providerId];
  let replacedCliCommits = 0;
  let rewritten: string | undefined;
  try {
    replacedCliCommits = (await deps.workspaceManager.undoForeignCommits(input.workspace, file.recordedTip)).replacedCommits;
  } catch (error) {
    if (!(error instanceof ForeignHistoryError)) throw error;
    rewritten = cliHistoryRefusal(error);
  }
  const restoredProjectDocs = rewritten === undefined ? await deps.workspaceManager.restoreProjectDocs(input.workspace) : [];
  const projectAfter = await deps.workspaceManager.projectFolderState();
  const projectChangedDuringAttempt = (["head", "index", "status"] as const)
    .filter((key) => file.projectBefore[key] !== "unknown" && projectAfter[key] !== "unknown" && file.projectBefore[key] !== projectAfter[key]);
  appendRecord(deps.schedulerStore, input, clock, {
    ...recordBase(input, file), collected: true, resultDigest,
    ...(replacedCliCommits > 0 ? { replacedCliCommits } : {}),
    ...(restoredProjectDocs.length ? { restoredProjectDocs: restoredProjectDocs.slice(0, 64) } : {}),
    ...(projectChangedDuringAttempt.length ? { projectChangedDuringAttempt: [...projectChangedDuringAttempt] } : {}),
  });
  // §3.7: the CLI rewrote or left the task branch's history; nothing is submitted and the worktree stays as it is.
  if (rewritten !== undefined) return { type: "settled", outcome: { type: "failed", reason: rewritten } };

  const outcome = file.reading.outcome;
  if (outcome.type === "failure") {
    // CW7 (§3.5 step 7): the session is suspended with provider_error as an API worker's is; the driver fails over.
    deps.sessions.suspend(input.sessionId, "provider_error", outcome.failure.message, clock());
    return { type: "provider_failure", failure: outcome.failure };
  }
  if (outcome.type === "stopped") {
    return outcome.reason === "cancelled"
      ? { type: "settled", outcome: { type: "paused", reason: "worker_cancelled" } }
      : { type: "settled", outcome: { type: "failed", reason: `cli_attempt_deadline: ${name} did not finish within its time limit for one attempt.` } };
  }
  const result = outcome.result;
  const requester = { runId: input.runId, workerId: input.workerId, taskId: input.taskId, clock };
  if (result.outcome === "needs_decision") {
    const answer = requestArchitectGuidance(deps.schedulerStore, requester, {
      requestId: `cli-${input.taskId}-${input.attempt}-${file.runNumber}`,
      question: `${result.question?.trim() || result.summary.trim() || "The CLI asked for a decision without a question."}\n\n(Asked by the ${name} worker: ${result.summary.trim() || "no summary"})`,
      blocking: true,
    });
    return await guidanceResult(deps, input, answer, clock);
  }
  if (result.outcome === "cannot_do") {
    const answer = requestTaskReplan(deps.schedulerStore, requester, {
      requestId: `cli-${input.taskId}-${input.attempt}-${file.runNumber}`,
      reason: "scope_exceeded",
      summary: `${name} cannot do this task as planned: ${result.replanReason ?? result.summary}`.slice(0, 4_000),
      proposedChange: result.summary.trim().slice(0, 4_000) || "See the reason.",
    });
    return await guidanceResult(deps, input, answer, clock);
  }
  return await submitCliResult(deps, input, collectable, result, clock);
}

async function guidanceResult(deps: CliWorkerRuntimeDeps, input: CliWorkerAttemptInput, answer: ReturnType<typeof requestArchitectGuidance>, clock: () => string): Promise<CliWorkerAttemptResult> {
  if (answer.isError) return { type: "settled", outcome: { type: "failed", reason: `cli_guidance_refused: ${answer.error?.message ?? "the request was refused"}` } };
  const lifecycle = answer.lifecycle;
  if (!lifecycle || (lifecycle.type !== "ask_architect" && lifecycle.type !== "request_replan")) {
    return { type: "settled", outcome: { type: "failed", reason: "cli_guidance_refused: no blocking request was recorded" } };
  }
  deps.sessions.suspend(input.sessionId, "waiting_for_architect", lifecycle.requestId, clock());
  return { type: "guidance", requestId: lifecycle.requestId };
}

async function submitCliResult(
  deps: CliWorkerRuntimeDeps,
  input: CliWorkerAttemptInput,
  collectable: Collectable,
  result: CliWorkerResultV1,
  clock: () => string,
  /** What a stopped Runner or a held stop persisted for these re-runs (resumeReruns), its tree already restored. */
  persisted?: PendingReruns,
): Promise<CliRunResult> {
  const { file, resultDigest } = collectable;
  const name = CLI_WORKER_DISPLAY_NAMES[file.providerId];
  const folder = cliWorkerStateFolder(deps.stateDirectory, input.runId, input.sessionId);
  let reruns: Awaited<ReturnType<CliCheckRerunner>> = { criterionEvidenceLinks: [], notRun: [] };
  let criterionEvidenceLinks: CriterionEvidenceLink[] = [];
  let knownDefects: CliCheckRerun[] = [];
  let notVerified: Extract<CliCheckDecision, { type: "submit" }>["notVerified"] = [];
  let rerunConcern: string | undefined;
  if (deps.rerunChecks) {
    const failed = (why: string): CliRunResult => ({ type: "settled", outcome: { type: "failed", reason: `${CLI_CHECKS_RERUN_FAILED}: ${boundedRecordText(why, 2_000)}` } });
    const now = deps.now ?? Date.now;
    const passStartedAt = now();
    let pending = persisted;
    if (pending === undefined) {
      // The tree the CLI left, persisted before any re-run: a Runner that stops during them restores it (resumeReruns).
      let tree: WorkingTreeIdentity;
      try {
        tree = await deps.captureTree(input.workspace.path);
      } catch (error) {
        return failed(`the worktree's files could not be read before the re-runs: ${errorMessage(error)}`);
      }
      if (tree.status !== "known") return failed("the worktree's files could not be read before the re-runs, so they could not be restored after them");
      pending = {
        runNumber: file.runNumber, resultDigest, treeId: tree.treeId,
        ...(file.deadlineAt !== undefined ? { remainingMs: Math.max(0, file.deadlineAt - passStartedAt) } : {}),
      };
      await writePendingReruns(folder, pending);
    }
    const treeBefore = pending.treeId;
    const remainingNow = (): number | undefined =>
      pending.remainingMs === undefined ? undefined : Math.max(0, pending.remainingMs - (now() - passStartedAt));
    // §3.6: a stop the re-runs leave unproven holds the attempt: nothing is submitted, the scheduler keeps the worktree
    // claim and pauses (#220), and once the owner's stop is proven the Resume re-enters this attempt, whose next entry
    // restores the persisted tree and runs the re-runs again (resumeReruns), starting no CLI.
    // The pass's time counts against the CLI run's deadline; the wait until the Resume does not.
    const held = async (reason: string): Promise<CliRunResult> => {
      const remainingMs = remainingNow();
      await writePendingReruns(folder, { ...pending, ...(remainingMs !== undefined ? { remainingMs } : {}) });
      return {
        type: "stop_unproven", reason: boundedRecordText(reason, 2_000),
        outcome: { type: "paused", reason: `${CLI_RERUNS_PENDING_PREFIX}${input.taskId}` },
      };
    };
    // CW8: the re-runs go through the owner's re-run browser session, whose stop is proven before anything is
    // submitted; an unproven stop wins over the re-runs' result or error.
    let rerun: Awaited<ReturnType<typeof rerunReportedChecks>>;
    try {
      rerun = await rerunReportedChecks(deps, input, file, result, treeBefore);
    } catch (error) {
      // A re-run whose processes are not proven gone (CliRerunStopUnprovenError: a cleanup not verified, or a broker
      // timeout that stopped waiting for its command) holds the attempt.
      if (isProcessStopUnprovenError(error)) return await held(`a Runner re-run of ${name}'s checks did not prove its processes stopped: ${errorMessage(error)}`);
      // Any other throw may have cut a re-run short: the owner's stop (its managed processes and its browser) is proven
      // before the attempt fails, and the tree the CLI left is put back, so the next attempt in this worktree starts
      // from it, not from a re-run's changes.
      const stopFailure = await proveCliStop(deps, input.owner);
      if (stopFailure) return await held(`the Runner's re-runs of ${name}'s checks failed (${errorMessage(error)}); the stop of the owner's processes is not proven: ${stopFailure}`);
      const restore = await restorePersistedTree(deps, input, treeBefore);
      await clearPendingReruns(folder);
      return failed(`${errorMessage(error)}${restore ? ` ${restore}` : ""}`);
    }
    if ("stopUnproven" in rerun) {
      return await held(`the Runner re-ran ${name}'s browser checks in a Playwright CLI session; the stop of that session is not proven: ${rerun.stopUnproven}`);
    }
    reruns = rerun.reruns;
    rerunConcern = rerun.concern;
    // A cancelled attempt keeps the persisted tree too: its next entry runs the re-runs again, starting no CLI.
    if (input.signal?.aborted) return { type: "settled", outcome: { type: "paused", reason: "worker_cancelled" } };
    // §3.6, CWD-3: a gap gives the CLI one fix round; after it, an unsupported criterion fails the attempt (the task is
    // requeued), a criterion the budget cut short is submitted as not verified, and a re-run that still fails while no
    // criterion depends on it is a known defect.
    const decision = cliCheckDecision(name, input.submission.acceptanceCriteria, reruns, file.fixRound === true,
      { taskId: input.taskId, attempt: input.attempt });
    if (decision.type === "fail") {
      await clearPendingReruns(folder);
      return { type: "settled", outcome: { type: "failed", reason: decision.reason } };
    }
    if (decision.type === "fix_round") {
      // CWD-6: the fix round runs inside what is left of the CLI run's deadline, held time excluded (PendingReruns).
      const remainingMs = remainingNow();
      await writeFixRound(folder, {
        prompt: cliFixRoundPrompt({ name, gaps: decision.gaps, reruns: reruns.reruns ?? [] }),
        sent: false,
        ...(remainingMs !== undefined ? { deadlineAt: now() + remainingMs } : file.deadlineAt !== undefined ? { deadlineAt: file.deadlineAt } : {}),
      });
      await clearPendingReruns(folder);
      return { type: "fix_round" };
    }
    criterionEvidenceLinks = decision.criterionEvidenceLinks;
    knownDefects = decision.knownDefects;
    notVerified = decision.notVerified;
  }
  // Every collected run of the attempt (before a fix round or a question) counts: the Architect sees every commit the
  // Runner undid and every docs/project change it restored in this attempt, not only the last run's.
  const collected = cliAttemptRecords(deps.schedulerStore, input).filter((record) => record.collected);
  const replacedCliCommits = collected.reduce((sum, record) => sum + (record.replacedCliCommits ?? 0), 0);
  const restoredProjectDocs = [...new Set(collected.flatMap((record) => record.restoredProjectDocs ?? []))].sort();
  const projectChangedDuringAttempt = [...new Set(collected.flatMap((record) => record.projectChangedDuringAttempt ?? []))];
  const concerns = [
    ...notVerified.map((entry) => `Not verified by the Runner: ${entry.id === "task" ? "the task's work" : `criterion ${entry.id} (${entry.text})`}. Its re-run, ${entry.rerun.label} (${entry.rerun.command}), did not finish within the task's validation budget, even after ${name}'s fix round; its record (evidence ${entry.rerun.evidenceId}) is a timeout, not a pass.`),
    ...knownDefects.map((rerun) => `Known defect: the Runner's re-run of ${rerun.label} (${rerun.command}) still fails after ${name}'s fix round (${rerun.detail}${rerun.evidenceId ? `, evidence ${rerun.evidenceId}` : ""}); ${rerun.criterionIds.length ? "each criterion it names has a passing re-run" : "it names no criterion"}, so the work is submitted with it.`),
    ...(result.concerns ?? []).map((concern) => `${name} reported: ${concern}`),
    ...(rerunConcern ? [rerunConcern] : []),
    ...(reruns.restoredPaths?.length
      ? [`A Runner re-run of ${name}'s checks changed ${reruns.restoredPaths.length} file(s); the Runner restored them, so the submitted tree is the one ${name} left: ${reruns.restoredPaths.slice(0, 20).join(", ")}${reruns.restoredPaths.length > 20 ? ", …" : ""}`]
      : []),
    ...(restoredProjectDocs.length
      ? [`${name} changed docs/project, which belongs to the Architect; the Runner restored it from the baseline: ${restoredProjectDocs.join(", ")}`]
      : []),
    ...(projectChangedDuringAttempt.length
      ? [`The project folder's ${projectChangedDuringAttempt.join(", ")} changed while ${name} ran; a CLI at Full access can write outside its worktree.`]
      : []),
    ...(replacedCliCommits > 0
      ? [`${name} made ${replacedCliCommits} commit(s) of its own; the Runner undid them and submits their content through its guarded commit.`]
      : []),
  ].map((concern) => boundedRecordText(concern, CONCERN_MAX)).slice(0, CONCERNS_MAX);
  // The CLI's own entries are its report; the Runner's entries say what its re-runs did not run.
  const notRun = [...(result.notRun ?? []).map((entry) => ({ what: entry.what, why: `${name} reports: ${entry.why}` })), ...reruns.notRun];
  const summary = boundedRecordText(`${name} worker reports: ${result.summary.trim() || "no summary"}`, 4_000);
  let changeSet: ChangeSet;
  try {
    changeSet = await submitWorkerTask(input.submission, {
      summary,
      readiness: "ready_for_architect_review",
      unresolvedConcerns: concerns,
      criterionEvidenceLinks: deps.rerunChecks ? criterionEvidenceLinks : reruns.criterionEvidenceLinks,
      ...(input.submission.requireValidationScope ? { validationScope: cliValidationScope(name, result, notRun, reruns.reruns ?? []) } : {}),
      validationBudgetJustification: `${name} ran its own checks; the Runner's re-runs of the checks it reported are the evidence.`,
    });
  } catch (error) {
    await clearPendingReruns(folder);
    return { type: "settled", outcome: { type: "failed", reason: `cli_submission_refused: ${boundedRecordText(errorMessage(error), 2_000)}` } };
  }
  await deps.sessions.submit(input.sessionId, changeSet, clock());
  await clearPendingReruns(folder);
  return { type: "submitted", changeSet };
}

/** The validation-scope claim, marked as the CLI's report (§3.6): never evidence. */
function cliValidationScope(name: string, result: CliWorkerResultV1, notRun: readonly { what: string; why: string }[], reruns: readonly CliCheckRerun[]): ValidationScope {
  const bounded = (text: string) => boundedRecordText(text, 500);
  return {
    changed: [bounded(`${name}'s report: ${result.summary.trim() || "no summary"}`)],
    verified: [
      ...result.checks.slice(0, 25).map((check) => bounded(`${name} reports it ran ${check.label}: ${[check.executable, ...check.args].join(" ")}`)),
      // What the Runner observed itself (§3.6), apart from the CLI's claims.
      ...reruns.filter((rerun) => rerun.status !== "not_run").slice(0, 25)
        .map((rerun) => bounded(`The Runner re-ran ${rerun.label}: ${rerun.status === "passed" ? "passed" : `failed, ${rerun.detail}`}${rerun.evidenceId ? ` (evidence ${rerun.evidenceId})` : ""}`)),
    ],
    testsRun: [],
    notRun: [
      ...notRun.slice(0, 49).map((entry) => ({ what: bounded(entry.what) || "a check", why: bounded(entry.why) || "not given" })),
      { what: "test counts", why: bounded(`${name} reports no test counts; only the Runner's re-runs of its checks count as evidence.`) },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The managed-process launcher (production)

/**
 * Runs CLI processes through `ManagedProcessService` for the worker's exact owner: interactive stdin, offset-addressed
 * output reads, and `closeAgent` as the stop. Each call carries its own grant, issued and revoked as a ToolBroker call
 * would (the same pattern as final checks and CW3's Tests).
 */
export function createManagedCliProcessLauncher(options: {
  managedProcesses: ManagedProcessService;
  executionGrants: ExecutionGrantAuthority;
  permissionProfile: PermissionProfile;
}): CliProcessLauncher {
  const invoke = async <T>(owner: CliWorkerOwner, workspacePath: string, toolName: string, perform: (context: ToolExecutionContext) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const callId = `cli-worker:${randomUUID()}:${toolName}`;
    const grant = await options.executionGrants.issue({
      runId: owner.runId, sessionId: owner.sessionId, actor: { ...owner.actor }, toolName, callId,
      permissionProfile: options.permissionProfile, workspacePath, access: [{ path: workspacePath, mode: "write" }],
      externalApproved: false, destructiveApproved: false, networkApproved: false,
    });
    try {
      return await perform({ runId: owner.runId, sessionId: owner.sessionId, actor: { ...owner.actor }, callId, toolName, workspacePath, executionGrant: grant, ...(signal ? { signal } : {}) });
    } finally {
      await options.executionGrants.revoke(grant, "completed");
    }
  };
  const managed = options.managedProcesses;
  return Object.freeze({
    async start(input: { owner: CliWorkerOwner; executable: string; args: readonly string[]; cwd: string }): Promise<CliProcessHandle> {
      const started = await invoke(input.owner, input.cwd, "process.start", (context) =>
        managed.start({ command: input.executable, args: [...input.args], cwd: ".", interactive: true }, context, input.cwd));
      const processId = started.processId;
      let cursor: string | undefined;
      return Object.freeze({
        processId,
        async write(text: string, closeInput: boolean, signal?: AbortSignal) {
          // The signal ends the drain wait (an unknown outcome), never the admission.
          const written = await invoke(input.owner, input.cwd, "process.write_stdin", (context) =>
            managed.writeInput(processId, { writeId: randomUUID(), ...(text ? { data: text } : {}), ...(closeInput ? { closeInput: true } : {}) }, context), signal);
          if (written.status !== "acknowledged") throw new Error(`The CLI's stdin was not delivered (${written.status}${written.errorCode ? `: ${written.errorCode}` : ""}).`);
        },
        async read(waitMs: number): Promise<CliProcessOutput> {
          const result = await invoke(input.owner, input.cwd, "process.read_output", (context) =>
            managed.readOutput(processId, { ...(cursor ? { cursor } : {}), waitMs: Math.max(0, Math.min(Math.round(waitMs), MANAGED_OUTPUT_WAIT_MAX_MS)), maxBytes: MANAGED_OUTPUT_READ_MAX_BYTES }, context));
          cursor = result.cursor;
          let stdout = "", stderr = "", gap = false;
          for (const slice of result.slices) {
            if (slice.gap) gap = true;
            if (slice.stream === "stderr") stderr += slice.text;
            else stdout += slice.text;
          }
          // Terminal and read to the end of every stream; a lossy record still ends the wait.
          const exited = result.status !== "running" && result.slices.every((slice) => !slice.hasMore);
          return { stdout, stderr, gap, exited, exitCode: result.exitCode };
        },
      });
    },
    async stopOwner(owner: CliWorkerOwner): Promise<void> {
      await managed.closeAgent(owner);
    },
  });
}
