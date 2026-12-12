import { commandReuseMetadata } from "./command-evidence-reuse.js";
import { unknownWorkingTree, unknownChildEnvironment, settleWorkingTreeIdentity } from "./command-evidence-identity.js";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import type {
  NativeTool,
  ToolExecutionOutput,
  ValidationResult,
} from "./agent-contracts.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { CommandEvidenceFact, CommandEvidenceSource, EvidenceRecord, EvidenceStore, ExtendedEvidenceStore } from "./evidence-store.js";
import type { RunGitExecutionContext } from "./git-run-context.js";
import type { GitRunner } from "./git-repository.js";
import { isBenchmarkCommandAllowed } from "./benchmark-command-policy.js";
import {
  bindPreCapturedWorkingTree,
  outputFor,
  type OneShotCommandExecutor,
} from "./one-shot-command-executor.js";
import type { BudgetLedger } from "./budget-ledger.js";
import { recordValidationEvidenceSegment } from "./validation-budget.js";
import { isProcessStopUnprovenError } from "./process-stop-proof.js";
import {
  captureCommandOutputs,
  COMMAND_OUTPUT_LIMITS,
  commandOutputSummary,
  commandOutputVisualBlocks,
  normalizeOutputPatterns,
  outputCaptureBlocker,
  outputsNotCaptured,
  type CommandOutputCapture,
} from "./command-output-files.js";
import { isHiddenWorkspacePath } from "./filesystem-tools.js";
import { publishLiveEvidenceOutput } from "./live-evidence-output.js";
import {
  DEFAULT_POST_TEST_HANG_GRACE_MS,
  isLikelyTestRunnerCommand,
} from "./post-test-hang-watchdog.js";

interface RunEvidenceInput {
  label: string;
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  /** VF6: workspace-relative paths or globs whose files are kept as evidence after the command exits. */
  outputs?: string[];
}

export interface EvidenceValidationAccounting {
  ledger: BudgetLedger;
  runId: string;
}
export interface EvidenceToolsOptions {
  git?: RunGitExecutionContext;
  store: EvidenceStore;
  artifacts: ArtifactStore;
  taskId: string;
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
  maximumTimeoutMs?: number;
  clock?: () => string;
  allowedCommands?: readonly string[];
  attempt?: number;
  /** Keep delivery review evidence discovery to a small, recent page. */
  inspectionPageSize?: number;
  execution?: OneShotCommandExecutor;
  validationAccounting?: EvidenceValidationAccounting;
  /** Hidden-path policy (benchmark hidden tests): output files there are refused, never read. */
  hiddenPaths?: readonly string[];
  /** Optional fail-closed post-test hang grace window in ms (defaults to 15s for direct single test-runner commands). */
  postTestHangGraceMs?: number;
  /** Optional explicit opt-in post-activity idle silence threshold in ms (disabled by default so silent tests finish normally). */
  postTestIdleHangMs?: number;
  /**
   * CW6: stamped on every command fact this tool set records. Only the Runner's own instance for re-running a CLI
   * worker's checks sets it; no tool input can.
   */
  factSource?: CommandEvidenceSource;
  /** Gap 3: force fresh execution (disables all command reuse, e.g. for independent reviews/boundary verification). */
  freshExecution?: boolean;
}

export function createEvidenceTools(options: EvidenceToolsOptions): NativeTool<unknown>[] {
  return [runEvidenceTool(options), inspectEvidenceTool(options)];
}

/**
 * T5 (P6.6): inspect tools for durable validation observations and
 * applicability decisions. Separate from createEvidenceTools so the existing
 * two-tool surface (and its tests) stays byte-identical; later tasks wire
 * these into role surfaces. Both tools are read-only with no verdict.
 */
export function createValidationEvidenceTools(options: EvidenceToolsOptions): NativeTool<unknown>[] {
  return [inspectObservationsTool(options), inspectApplicabilityTool(options)];
}

function extendedStore(store: EvidenceStore): ExtendedEvidenceStore | undefined {
  const candidate = store as Partial<ExtendedEvidenceStore>;
  return typeof candidate.recordObservation === "function" &&
    typeof candidate.listObservations === "function" &&
    typeof candidate.recordApplicability === "function" &&
    typeof candidate.listApplicability === "function"
    ? (candidate as ExtendedEvidenceStore)
    : undefined;
}

function inspectObservationsTool(options: EvidenceToolsOptions): NativeTool<Record<string, never>> {
  return {
    definition: {
      name: "inspect_validation_observations",
      description: "Inspect durable validation observations (outcomes/counts/snapshots); no semantic verdict is provided",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      effect: "none",
    },
    validate: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return { ok: false, issues: ["arguments must be an object"] };
      }
      return { ok: true, value: {} };
    },
    execute: async (_input, context) => {
      const store = extendedStore(options.store);
      if (!store) return failure("validation_store_unavailable", "This evidence store does not support validation observations.");
      return {
        content: [{ type: "json", value: store.listObservations({ runId: context.runId }) }],
        isError: false,
      };
    },
  };
}

function inspectApplicabilityTool(options: EvidenceToolsOptions): NativeTool<Record<string, never>> {
  return {
    definition: {
      name: "inspect_applicability_decisions",
      description: "Inspect durable evidence applicability decisions (reusable/invalidated); no semantic verdict is provided",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      effect: "none",
    },
    validate: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return { ok: false, issues: ["arguments must be an object"] };
      }
      return { ok: true, value: {} };
    },
    execute: async (_input, context) => {
      const store = extendedStore(options.store);
      if (!store) return failure("validation_store_unavailable", "This evidence store does not support applicability decisions.");
      return {
        content: [{ type: "json", value: store.listApplicability({ runId: context.runId }) }],
        isError: false,
      };
    },
  };
}

function runEvidenceTool(options: EvidenceToolsOptions): NativeTool<RunEvidenceInput> {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  const maximumTimeoutMs = options.maximumTimeoutMs ?? 30 * 60_000;
  const clock = options.clock ?? (() => new Date().toISOString());
  return {
    definition: {
      name: "run_evidence_command",
      description: "Run one executable without a shell and record its exit code and output as durable evidence (no verdict). `command` is the executable (e.g. `dotnet`, `python`, `cmake`, `cargo`, `npm`); `args` is the argument list; pipes, `&&` and redirection are not interpreted. `cwd` is relative to the workspace. The result shows the exit code and the tail of stdout and stderr; the full output is stored as artifacts (artifact.read with the hash) when the tail is not enough. `outputs` keeps files the command writes (screenshots, test reports, logs) as evidence: after it exits they are stored as artifacts on the same record, PNG/JPEG/WebP images are shown to an image-capable model, and a path that matched nothing is listed as missing. Cite the returned evidence ID.",
      inputSchema: {
        type: "object",
        properties: {
          label: { type: "string", minLength: 1, description: "Short human label for this check, shown in evidence summaries." },
          command: { type: "string", minLength: 1, description: "One executable name or path; no shell, no argument string." },
          args: { type: "array", items: { type: "string" }, description: "Argument list passed verbatim; pipes and redirection are not interpreted." },
          cwd: { type: "string", description: "Working directory relative to the workspace." },
          timeoutMs: { type: "integer", minimum: 1, maximum: maximumTimeoutMs, description: "Timeout in milliseconds." },
          outputs: {
            type: "array",
            maxItems: COMMAND_OUTPUT_LIMITS.maxPatterns,
            items: { type: "string", minLength: 1, maxLength: COMMAND_OUTPUT_LIMITS.maxPatternLength },
            description: `Files to keep as evidence, relative to the workspace root (not cwd): paths or globs with *, ** and ?, e.g. "test-results/**/*.png". At most ${COMMAND_OUTPUT_LIMITS.maxFiles} files, ${COMMAND_OUTPUT_LIMITS.maxFileBytes / (1024 * 1024)} MiB each, ${COMMAND_OUTPUT_LIMITS.maxTotalBytes / (1024 * 1024)} MiB in all.`,
          },
        },
        required: ["label", "command", "args"],
        additionalProperties: false,
      },
      readOnly: false,
      effect: "external",
    },
    validate: (input) => validateRun(input, defaultTimeoutMs, maximumTimeoutMs),
    // The command's own timeout plus the working-tree captures and artifact writes around it.
    timeoutMs: (input) => input.timeoutMs + 5 * 60_000,
    // The working-tree identity is the whole workspace's, so a command in a subfolder also reads the
    // workspace root; writes stay granted to its cwd only.
    assessAccess: (input, context) => ({
      capability: "evidence.command",
      paths: [{ path: input.cwd, access: "write" }, ...(
        input.cwd === "." || (context.workspacePath && relative(resolve(context.workspacePath), resolve(context.workspacePath, input.cwd)) === "")
          ? [] : [{ path: ".", access: "read" as const }])],
      external: true,
    }),
    execute: async (input, context) => {
      if (!context.workspacePath) return failure("workspace_required", "Evidence command requires a workspace.");
      if (!isBenchmarkCommandAllowed(input, options.allowedCommands)) {
        return failure(
          "benchmark_command_denied",
          "Command is not allowlisted for this WorkBench attempt."
        );
      }
      try {
        const cwd = await containedDirectory(context.workspacePath, input.cwd);
        // Captured at the workspace root: from a subfolder the capture refused a wider snapshot, so
        // every package-level test run had an unknown tree and its claims could not be verified (tunnel run).
        const treeRoot = await containedDirectory(context.workspacePath, ".");
        const startedAt = clock();
        const [commandTree, revision] = await Promise.all([
          options.git?.workingTreeForCall?.(context, treeRoot) ?? Promise.resolve(unknownWorkingTree()),
          options.git ? gitRevision(cwd, options.git.forCall(context).run) : Promise.resolve(undefined),
        ]);
        if (!options.execution || !context.callId) {
          return failure(
            "process_runtime_unavailable",
            "The shared subprocess runtime is unavailable for this evidence command.",
          );
        }
        const isTestRunner = isLikelyTestRunnerCommand(input.command, input.args);
        const hangGraceMs =
          options.postTestHangGraceMs !== undefined
            ? options.postTestHangGraceMs
            : isTestRunner
              ? DEFAULT_POST_TEST_HANG_GRACE_MS
              : undefined;
        // Finding 3: activity-only idle termination is strictly explicit opt-in per caller;
        // ordinary silent tests within their declared timeoutMs must finish normally.
        const idleHangMs = options.postTestIdleHangMs;
        const liveBase = {
          runId: context.runId,
          sessionId: context.sessionId,
          callId: context.callId,
          taskId: options.taskId,
          actor: context.actor,
          label: input.label,
        };
        const commandRequest: Parameters<OneShotCommandExecutor["execute"]>[0] = {
          executable: input.command,
          arguments: input.args,
          workingDirectory: cwd,
          timeoutMs: input.timeoutMs,
          // Kept files must come from this execution, never from a reused earlier result; a re-run of a CLI's claim
          // (CW6) is a run of its own, never an earlier result. Independent verifiers and explicit
          // freshExecution callers also never reuse cached command evidence.
          ...(input.outputs || options.factSource || options.freshExecution || context.actor.role === "verifier"
            ? { freshExecution: true as const }
            : {}),
          onLiveOutput: (stream, chunk) => {
            publishLiveEvidenceOutput({
              ...liveBase,
              phase: "chunk",
              stream,
              text: chunk,
              occurredAt: clock(),
            });
          },
          ...(hangGraceMs !== undefined && hangGraceMs > 0
            ? {
                postTestHangGraceMs: hangGraceMs,
                ...(idleHangMs !== undefined && idleHangMs > 0 ? { postTestIdleHangMs: idleHangMs } : {}),
                onPostTestHang: (diagnosis) => {
                  publishLiveEvidenceOutput({
                    ...liveBase,
                    phase: "hang_detected",
                    text: `Post-test hang (${diagnosis.kind}) detected after ${diagnosis.marker} (${diagnosis.elapsedAfterMarkerMs} ms quiet). Terminating fail-closed.`,
                    postTestHang: true,
                    occurredAt: clock(),
                  });
                },
              }
            : {}),
          context: {
            runId: context.runId,
            sessionId: context.sessionId,
            actor: context.actor,
            taskId: options.taskId,
            callId: context.callId,
            toolName: "run_evidence_command",
            ...(context.executionGrant ? { executionGrant: context.executionGrant } : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          },
        };
        bindPreCapturedWorkingTree(commandRequest, treeRoot, commandTree);
        publishLiveEvidenceOutput({
          ...liveBase,
          phase: "start",
          occurredAt: clock(),
        });
        const validationStart = clock();
        let execution: Awaited<ReturnType<OneShotCommandExecutor["execute"]>> | undefined;
        try {
          execution = options.git
            ? await options.git.executeForCall(context, commandRequest)
            : await options.execution.execute(commandRequest);
        } finally {
          publishLiveEvidenceOutput({
            ...liveBase,
            phase: "finish",
            exitCode: execution?.process.exitCode ?? null,
            timedOut: execution?.process.outcome === "timed_out",
            postTestHang: Boolean(execution?.postTestHang?.detected),
            occurredAt: clock(),
          });
        }
        const validationFinish = clock();
        const executionDurationMs = Date.parse(validationFinish) - Date.parse(validationStart);
        if (options.validationAccounting && !execution.reuseSource && context.callId) {
          recordValidationEvidenceSegment(options.validationAccounting.ledger, {
            runId: options.validationAccounting.runId,
            taskId: options.taskId,
            sessionId: context.sessionId,
            callId: context.callId,
            startedAt: validationStart,
            finishedAt: validationFinish,
          });
        }
        const postTree = await options.git?.workingTreeForCall?.(context, treeRoot) ?? unknownWorkingTree();
        const workingTreeIdentity = settleWorkingTreeIdentity(commandTree, postTree);
        // Output files are read only now, after the command exited and its process tree was verified gone.
        const outputs = input.outputs
          ? await commandOutputs(options, input.label, input.outputs, treeRoot, execution, context)
          : undefined;
        const finishedAt = clock();
        const stdoutOutput = outputFor(execution.process, "stdout");
        const stderrOutput = outputFor(execution.process, "stderr");
        const [stdout, stderr] = await Promise.all([
          artifactForOutput(options.artifacts, stdoutOutput, `${input.label} stdout`),
          artifactForOutput(options.artifacts, stderrOutput, `${input.label} stderr`),
        ]);
        // Reusable command evidence binds startedAt and finishedAt to the process snapshot.
        const evidenceDurationMs = Date.parse(clock()) - Date.parse(startedAt);
        const fact: CommandEvidenceFact = {
          kind: "command",
          workingTreeIdentity,
          childEnvironmentIdentity: execution.childEnvironmentIdentity ?? unknownChildEnvironment(),
          ...(execution.childEnvironmentAudit ? {childEnvironmentAudit: execution.childEnvironmentAudit} : {}),
          label: input.label,
          command: input.command,
          args: [...input.args],
          cwd,
          startedAt,
          finishedAt,
          ...(!execution.reuseSource && Number.isSafeInteger(executionDurationMs) && executionDurationMs >= 0 ? { executionDurationMs } : {}),
          ...(!execution.reuseSource && Number.isSafeInteger(evidenceDurationMs) && evidenceDurationMs >= 0 ? { evidenceDurationMs } : {}),
          exitCode: execution.process.exitCode ?? null,
          signal: execution.process.signal ?? null,
          timedOut: execution.process.outcome === "timed_out",
          cancelled: execution.process.outcome === "cancelled",
          outputTruncated: execution.process.output.some((entry) => entry.truncated),
          outputLossy: execution.process.output.some((entry) => entry.lossyBytes > 0) ||
            stdout.fallbackLossy || stderr.fallbackLossy,
          cleanup: execution.process.cleanup,
          enforcement: execution.enforcement,
          disclosure: execution.disclosure,
          ...(execution.providerId ? { providerId: execution.providerId } : {}),
          stdoutArtifactHash: stdout.hash,
          stderrArtifactHash: stderr.hash,
          ...(revision ? { repositoryRevision: revision } : {}),
          ...commandReuseMetadata(execution),
          ...(outputs ? { outputs } : {}),
          ...(options.factSource ? { source: options.factSource } : {}),
        };
        const record = options.store.record({
          runId: context.runId,
          taskId: options.taskId,
          actor: context.actor,
          fact,
        createdAt: finishedAt,
        idempotencyKey: `evidence:${context.sessionId}:${context.callId}`,
        ...(options.attempt !== undefined ? { attempt: options.attempt } : {}),
      });
        const recordedOutputs = record.fact.kind === "command" ? record.fact.outputs : undefined;
        const visuals = await commandOutputVisualBlocks(options.artifacts, recordedOutputs, context.imageInput === true);
        return {
          content: [
            { type: "json", value: commandResultView(record) },
            ...(execution.postTestHang?.detected
              ? [
                  {
                    type: "text" as const,
                    text:
                      `POST_TEST_HANG_DETECTED: The test runner printed completion summary (${execution.postTestHang.marker}) ` +
                      `but the process stayed alive with no output for ${execution.postTestHang.elapsedAfterMarkerMs} ms ` +
                      `(likely an unclosed handle, timer, lock, or child process keeping the event loop open). ` +
                      `Terminated fail-closed (exitCode: null, timedOut: true); fix the teardown leak rather than raising timeouts.`,
                  },
                ]
              : fact.timedOut && isTestRunner
                ? [{ type: "text" as const, text: `The test command reached its ${input.timeoutMs} ms deadline. On retry, split the required coverage into smaller checks and record a completed result for each check.` }]
                : []),
            ...outputBlock("stdout", stdoutOutput, stdout.hash, 6 * 1024),
            ...outputBlock("stderr", stderrOutput, stderr.hash, 3 * 1024),
            ...(recordedOutputs
              ? [{ type: "text" as const, text: commandOutputSummary(recordedOutputs, visuals.shown, context.imageInput === true) }]
              : []),
            ...visuals.blocks,
          ],
          isError: false,
        };
      } catch (error) {
        // An unproven process stop keeps its classification as a code (CW6's re-runs pause on it, cli-worker-evidence.ts).
        return failure(
          (isProcessStopUnprovenError(error) ? "process_cleanup_unverified" : stableExecutionErrorCode(error)) ?? "evidence_command_failed",
          error instanceof Error ? error.message : String(error)
        );
      }
    },
  };
}

/**
 * The files a finished command was asked to keep. Nothing is read unless its process tree was
 * verified gone and the result is not a reuse of earlier evidence (nothing ran, so no file is its own).
 */
async function commandOutputs(
  options: EvidenceToolsOptions,
  label: string,
  patterns: readonly string[],
  workspace: string,
  execution: Awaited<ReturnType<OneShotCommandExecutor["execute"]>>,
  context: Parameters<NativeTool<RunEvidenceInput>["execute"]>[1],
): Promise<CommandOutputCapture> {
  const blocker = outputCaptureBlocker({ ...execution.process, reused: execution.reuseSource !== undefined });
  if (blocker) return outputsNotCaptured(patterns, blocker);
  const hiddenPaths = options.hiddenPaths;
  return await captureCommandOutputs({
    workspace,
    patterns,
    artifacts: options.artifacts,
    label,
    ...(hiddenPaths?.length ? { isHidden: (path: string) => isHiddenWorkspacePath(context, path, hiddenPaths) } : {}),
  });
}

function stableExecutionErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && new Set([
    "isolation_capability_unavailable",
    "isolation_revocation_failed",
    "outcome_unknown",
    "backend_unavailable",
    "identity_mismatch",
    "cleanup_blocked",
    "launch_not_proven",
  ]).has(code) ? code : undefined;
}

function inspectEvidenceTool(options: EvidenceToolsOptions): NativeTool<{ taskId?: string; evidenceId?: string; beforeEvidenceId?: string }> {
  const pageSize = options.inspectionPageSize;
  const listDescription = pageSize === undefined
    ? "Without evidenceId, returns the task list in a compact view (environment audit, cwd, process-cleanup details and false/null status flags omitted)."
    : `Without evidenceId, returns up to ${pageSize} newest records for the requested task in chronological order, with compact facts. To see older records, pass the first returned ID as beforeEvidenceId.`;
  return {
    definition: {
      name: "inspect_evidence",
      description: `Inspect immutable command and browser evidence facts. ${listDescription} With evidenceId (full ID or unique prefix), returns only that exact record in the same JSON array shape (the environment audit and internal execution snapshot omitted; output stays in its stdout/stderr artifacts).`,
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", minLength: 1, description: "Optional task ID whose evidence to inspect; omit to inspect the current task. Pass an explicit task ID only to inspect evidence from an earlier or dependency task in this run." },
          evidenceId: { type: "string", minLength: 1, description: "Optional singular evidence ID to read exactly; scoped to this run and the requested task." },
          ...(pageSize === undefined ? {} : {
            beforeEvidenceId: { type: "string", pattern: "^evidence_[a-f0-9]{64}$", description: "Full ID of the first record in the current page, within the same task. Omit evidenceId when paging." },
          }),
        },
        additionalProperties: false,
      },
      readOnly: true,
      effect: "none",
      inlineOutputBytes: 16 * 1024,
    },
    validate: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return { ok: false, issues: ["arguments must be an object"] };
      }
      const record = input as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (key !== "taskId" && key !== "evidenceId" && !(pageSize !== undefined && key === "beforeEvidenceId")) {
          return { ok: false, issues: [`unknown argument: ${key}`] };
        }
      }
      const taskId = record.taskId;
      const evidenceId = record.evidenceId;
      const beforeEvidenceId = record.beforeEvidenceId;
      if (taskId !== undefined && (typeof taskId !== "string" || !taskId.trim())) {
        return { ok: false, issues: ["taskId must be a non-empty string"] };
      }
      if (evidenceId !== undefined && (typeof evidenceId !== "string" || !evidenceId.trim())) {
        return { ok: false, issues: ["evidenceId must be a non-empty string"] };
      }
      if (beforeEvidenceId !== undefined && (typeof beforeEvidenceId !== "string" || !/^evidence_[a-f0-9]{64}$/.test(beforeEvidenceId) || evidenceId !== undefined)) {
        return { ok: false, issues: ["beforeEvidenceId must be a full evidence ID and may only be used when listing records"] };
      }
      return {
        ok: true,
        value: {
          ...(taskId !== undefined ? { taskId: taskId as string } : {}),
          ...(evidenceId !== undefined ? { evidenceId: evidenceId as string } : {}),
          ...(beforeEvidenceId !== undefined ? { beforeEvidenceId } : {}),
        },
      };
    },
    execute: async (input, context) => {
      const requestedTaskId = input.taskId?.trim();
      // Models occasionally read "defaults to the current task" literally and pass taskId: "current".
      // Fall back to options.taskId unless the run actually has evidence recorded under a task named "current".
      const taskId =
        !requestedTaskId ||
        (requestedTaskId.toLowerCase() === "current" &&
          options.taskId !== requestedTaskId &&
          options.store.list({ runId: context.runId, taskId: requestedTaskId, limit: 1 }).length === 0)
          ? options.taskId
          : requestedTaskId;
      if (input.evidenceId === undefined) {
        const page = pageSize === undefined ? {} : { limit: pageSize, newest: { beforeEvidenceId: input.beforeEvidenceId } };
        return {
          content: [
            {
              type: "json",
              value: options.store.list({ runId: context.runId, taskId, ...page }).map(compactEvidenceView),
            },
          ],
          isError: false,
        };
      }
      const rawEvidenceId = input.evidenceId.trim();
      const prefixCandidate = rawEvidenceId.length >= "evidence_".length + 8 && rawEvidenceId.startsWith("evidence_")
        ? rawEvidenceId
        : /^[a-f0-9]{8,64}$/i.test(rawEvidenceId)
          ? `evidence_${rawEvidenceId.toLowerCase()}`
          : undefined;
      const found = options.store.getByIds({ runId: context.runId, taskId, ids: [rawEvidenceId] });
      let record = found.find((candidate) => candidate.id === rawEvidenceId && candidate.runId === context.runId && candidate.taskId === taskId);
      // Models abbreviate the 64-hex IDs (evidence_06af1e76 or 06af1e76) and then retry the same miss;
      // a unique prefix resolves across up to 1000 task records (default list() stops at the oldest 100),
      // and a miss names the latest IDs that exist instead of dumping dozens of stale ones.
      const listed = record ? [] : options.store.list({ runId: context.runId, taskId, limit: 1_000 });
      if (!record && prefixCandidate) {
        const matches = listed.filter((candidate) => candidate.id.startsWith(prefixCandidate));
        if (matches.length === 1) record = matches[0];
      }
      // A reviewer's own commands are recorded under delivery:<task>; its verdict pass asked for them
      // by the task's ID and got evidence_not_found (tunnel run). The record keeps its real taskId.
      // The pair works both ways: a review defaults to delivery:<task>, and its verdict pass asked for
      // the worker's own evidence without naming the task and got evidence_not_found twice (tunnel run).
      const pairedScope = taskId.startsWith("delivery:") ? taskId.slice("delivery:".length) : `delivery:${taskId}`;
      let pairedListed: ReturnType<typeof options.store.list> = [];
      if (!record && pairedScope) {
        record = options.store.getByIds({ runId: context.runId, taskId: pairedScope, ids: [rawEvidenceId] })
          .find((candidate) => candidate.id === rawEvidenceId && candidate.runId === context.runId && candidate.taskId === pairedScope);
        if (!record) {
          pairedListed = options.store.list({ runId: context.runId, taskId: pairedScope, limit: 1_000 });
          if (prefixCandidate) {
            const pairedMatches = pairedListed.filter((candidate) => candidate.id.startsWith(prefixCandidate));
            if (pairedMatches.length === 1) record = pairedMatches[0];
          }
        }
      }
      if (!record) {
        const formatIds = (scope: string, records: typeof listed) => {
          const shown = records.slice(-8);
          const omitted = records.length - shown.length;
          return `Latest evidence IDs for task ${scope}: ${shown.map((candidate) => candidate.id).join(", ")}${omitted > 0 ? ` (${omitted} earlier omitted)` : ""}.`;
        };
        const details: string[] = [];
        if (/^[a-f0-9]{64}$/i.test(rawEvidenceId)) {
          details.push("If that 64-hex string is an artifact hash, read it with artifact.read instead.");
        }
        if (listed.length) details.push(formatIds(taskId, listed));
        if (pairedListed.length) details.push(formatIds(pairedScope, pairedListed));
        if (input.taskId === undefined) {
          details.push("Pass taskId explicitly to inspect evidence recorded under another task in this run.");
        }
        return failure(
          "evidence_not_found",
          `No evidence with that ID exists for this run and task. ${details.length
            ? details.join(" ")
            : `Task ${taskId} has no recorded evidence.`}`,
        );
      }
      // A reviewer whose model takes images sees the record's image outputs (screenshots of any kind of
      // app) as image input; any other reviewer gets the file references in the record only.
      const outputs = record.fact.kind === "command" ? record.fact.outputs : undefined;
      const visuals = await commandOutputVisualBlocks(options.artifacts, outputs, context.imageInput === true);
      return {
        content: [
          { type: "json", value: [singleEvidenceView(record)] },
          ...(outputs && !outputs.notCaptured && outputs.files.length
            ? [{ type: "text" as const, text: commandOutputSummary(outputs, visuals.shown, context.imageInput === true) }]
            : []),
          ...visuals.blocks,
        ],
        isError: false,
      };
    },
  };
}

function validateRun(
  input: unknown,
  defaultTimeoutMs: number,
  maximumTimeoutMs: number
): ValidationResult<RunEvidenceInput> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, issues: ["arguments must be an object"] };
  }
  const value = input as Record<string, unknown>;
  if (
    typeof value.label !== "string" ||
    !value.label.trim() ||
    typeof value.command !== "string" ||
    !value.command.trim() ||
    !Array.isArray(value.args) ||
    !value.args.every((item) => typeof item === "string") ||
    (value.cwd !== undefined && typeof value.cwd !== "string") ||
    (value.timeoutMs !== undefined &&
      (!Number.isSafeInteger(value.timeoutMs) || (value.timeoutMs as number) < 1))
  ) return { ok: false, issues: ["label, command, string args, cwd, and timeoutMs are invalid"] };
  // Refused before anything runs: `..`, absolute paths and over-long lists never reach the command.
  const outputs = value.outputs === undefined ? undefined : normalizeOutputPatterns(value.outputs);
  if (outputs && !outputs.ok) return { ok: false, issues: outputs.issues };
  return {
    ok: true,
    value: {
      label: value.label,
      command: value.command,
      args: value.args as string[],
      cwd: (value.cwd as string | undefined) ?? ".",
      timeoutMs: Math.min((value.timeoutMs as number | undefined) ?? defaultTimeoutMs, maximumTimeoutMs),
      ...(outputs?.ok && outputs.patterns.length ? { outputs: outputs.patterns } : {}),
    },
  };
}

async function containedDirectory(workspace: string, cwdInput: string): Promise<string> {
  const root = await realpath(resolve(workspace));
  const candidate = resolve(root, cwdInput);
  const traversal = relative(root, candidate);
  if (traversal.startsWith("..") || isAbsolute(traversal)) {
    throw new Error("Evidence cwd is outside workspace.");
  }
  const canonical = await realpath(candidate);
  const canonicalTraversal = relative(root, canonical);
  if (canonicalTraversal.startsWith("..") || isAbsolute(canonicalTraversal)) {
    throw new Error("Evidence cwd resolves outside workspace.");
  }
  return canonical;
}

async function gitRevision(cwd: string, execute: GitRunner): Promise<string | undefined> {
  try {
    const result = await execute({ cwd, args: ["rev-parse", "--verify", "HEAD"], allowFailure: true });
    return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
  } catch (error) {
    throw error;
  }
}

async function artifactForOutput(
  artifacts: ArtifactStore,
  output: ReturnType<typeof outputFor>,
  label: string,
): Promise<{ hash: string; fallbackLossy: boolean }> {
  if (output.spillArtifactId) {
    try {
      await artifacts.verify(output.spillArtifactId);
      return { hash: output.spillArtifactId, fallbackLossy: false };
    } catch {
      // Runtime cleanup remains authoritative; artifact framing degrades to its bounded tail.
    }
  }
  const artifact = await artifacts.put(Buffer.from(output.tail), "text/plain", label);
  return { hash: artifact.hash, fallbackLossy: output.spillArtifactId !== undefined };
}

const EVIDENCE_LIST_OMITTED_FACT_FIELDS = new Set([
  "childEnvironmentAudit", "childEnvironmentIdentity", "cwd", "cleanup", "enforcement", "disclosure", "startedAt", "executionSnapshot",
]);
const EVIDENCE_LIST_DEFAULT_FLAGS = new Set(["signal", "timedOut", "cancelled", "outputTruncated", "outputLossy"]);

/**
 * The environment audit alone is ~2.8 KB of variable names per command; a 12-command task list was
 * 54 KB, spilled the inline bound and left the reviewer paging the artifact (tunnel run). The
 * single-record view provides the remaining evidence details.
 */
export function compactEvidenceView(record: EvidenceRecord): unknown {
  const { idempotencyKey: _idempotencyKey, createdAt: _createdAt, ...rest } = record;
  const fact = Object.fromEntries(Object.entries(record.fact as unknown as Record<string, unknown>).filter(([key, value]) =>
    !EVIDENCE_LIST_OMITTED_FACT_FIELDS.has(key) && !(EVIDENCE_LIST_DEFAULT_FLAGS.has(key) && (value === false || value === null))));
  return { ...rest, fact };
}

/**
 * Internal reuse snapshots and environment audits stay in the evidence store. The model gets the
 * mechanical outcome and artifact references, with bounded output tails alongside command results.
 */
function evidenceFactView(fact: EvidenceRecord["fact"]): Record<string, unknown> {
  const { executionSnapshot: _snapshot, childEnvironmentAudit: _audit, ...visible } = fact as unknown as Record<string, unknown>;
  return visible;
}

function singleEvidenceView(record: EvidenceRecord): unknown {
  return { ...record, fact: evidenceFactView(record.fact) };
}

function commandResultView(record: EvidenceRecord): unknown {
  const { idempotencyKey: _idempotencyKey, createdAt: _createdAt, ...rest } = record;
  return { ...rest, fact: evidenceFactView(record.fact) };
}

/**
 * The tail of one output stream, inline. Returning only artifact hashes cost a whole extra turn of
 * artifact.read even for a 9-byte `node --version` (tunnel run); the full output stays in the artifact.
 */
function outputBlock(
  stream: "stdout" | "stderr",
  output: ReturnType<typeof outputFor>,
  hash: string,
  maximumBytes: number,
): Array<{ type: "text"; text: string }> {
  if (!output.tail) return [];
  const bytes = Buffer.from(output.tail);
  const shown = bytes.byteLength > maximumBytes
    ? bytes.subarray(bytes.byteLength - maximumBytes).toString("utf8")
    : output.tail;
  const omitted = Math.max(output.totalBytes, bytes.byteLength) - Buffer.byteLength(shown);
  const header = omitted > 0
    ? `${stream} (last ${Buffer.byteLength(shown)} of ${Math.max(output.totalBytes, bytes.byteLength)} bytes; artifact.read hash=${hash} for the rest):`
    : `${stream}:`;
  return [{ type: "text", text: `${header}\n${shown}` }];
}

function failure(code: string, message: string): ToolExecutionOutput {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    error: { code, message },
  };
}
