import {
  assertCurrentConsumedExecutionGrantClaims,
  MAX_EXECUTION_GRANT_TTL_MS,
} from "./execution-grants.js";
import {
  captureInstalledWorkspaceStateDigest,
  commandReuseKey,
  crossWorktreeCommandReuseKey,
  findReusableCommand,
  verifyDeterministicCrossWorktreeCommand,
  type CommandExecutionSnapshot,
  type DeterministicCommandContract,
} from "./command-evidence-reuse.js";
import type { EvidenceRecord, EvidenceStore } from "./evidence-store.js";
import type { WorkingTreeIdentity } from "./command-evidence-identity.js";
import { fingerprintChildEnvironment, unknownChildEnvironment, type ChildEnvironmentIdentity } from "./command-evidence-identity.js";
import type { ToolExecutionContext } from "./agent-contracts.js";
import {
  freezeExecutionLifecycleRequirements,
  resolveRequiredLifecycleScope,
  type ExecutionLifecycleRequirements,
} from "./execution-lifecycle-policy.js";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { PermissionProfile } from "./contracts.js";
import { isWindowsAppsPathEntry, type ChildEnvironmentFactory } from "./child-environment.js";
import { packagedRootProgram } from "./language-server-executable.js";
import { BoundedOutputSpool } from "./bounded-output-spool.js";
import type { ArtifactStore } from "./artifact-store.js";
import type {
  ExecutionInvocationIntent,
  GenericProcessResult,
  ProcessOutputDisposition,
} from "./execution-safety-contracts.js";
import type {
  ExecutionGrantAuthority,
  ExecutionGrantBinding,
  OpaqueExecutionGrant,
} from "./execution-grants.js";
import type {
  ExecutionIsolationSelection,
  ExecutionIsolationSelector,
} from "./execution-isolation-provider.js";
import {
  createPostTestHangWatchdog,
  type PostTestHangDiagnosis,
} from "./post-test-hang-watchdog.js";
import type {
  ExecutionGrantController,
  ProcessOutputFactory,
  ProcessOutputSession,
  SubprocessRuntime,
} from "./subprocess-runtime.js";

export interface OneShotCommandRequest {
  /** Private bounded live bytes for protocol-like callers (Git). Not durable. */
  readonly captureOutputBytes?: number;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly explicitEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  /** Trusted lifecycle requirements; never inferred from argv or model text. */
  readonly lifecycleRequirements?: ExecutionLifecycleRequirements;
  /**
   * Always launch; never answer from earlier same-run evidence. Set when the caller keeps the files
   * the command writes (VF6 outputs): a reused result ran nothing, so its files would not be its own.
   */
  readonly freshExecution?: true;
  /** Transient observability callback for live stdout/stderr text. Never alters durable artifacts. */
  readonly onLiveOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Optional fail-closed post-test hang watchdog grace windows in ms. */
  readonly postTestHangGraceMs?: number;
  readonly postTestIdleHangMs?: number;
  readonly onPostTestHang?: (diagnosis: PostTestHangDiagnosis) => void;
  readonly context: Pick<ToolExecutionContext, "runId" | "sessionId" | "signal"> & {
    readonly actor: ExecutionGrantBinding["actor"];
    readonly callId: string;
    readonly toolName: string;
    readonly taskId?: string;
    readonly executionGrant?: OpaqueExecutionGrant;
    readonly runnerInternal?: true;
  };
}

export function createBoundedProcessOutputFactory(input: {
  readonly spillRoot: string;
  readonly projectRoot: string;
  readonly allowNestedRunnerState?: boolean;
  readonly artifacts: ArtifactStore;
  /** Per-stream spill cap; the spool's 64 MiB default when absent. */
  readonly spillBytes?: number;
}): ProcessOutputFactory {
  const sessions = new Map<string, ProcessOutputSession>();
  const create = (ownerId: string): ProcessOutputSession => {
    const ownerDigest = createHash("sha256").update(ownerId).digest("hex");
    const spool = new BoundedOutputSpool({
      // A durable output owner must have an independently claimable root. A
      // shared physical root races both directory creation and ownership-marker
      // validation when one-shot commands execute concurrently. The owner digest
      // is stable across restart, so reopen reaches the exact same private root.
      spillRoot: `${input.spillRoot}-${ownerDigest.slice(0, 20)}`,
      projectRoot: input.projectRoot,
      allowNestedRunnerState: input.allowNestedRunnerState,
      ownershipId: `process-output-${ownerDigest}`,
      artifactStore: input.artifacts,
      ...(input.spillBytes === undefined ? {} : { spillBytes: input.spillBytes }),
    });
    const session: ProcessOutputSession = Object.freeze({
      ownerId,
      write: async (
        stream: "stdout" | "stderr",
        bytes: Uint8Array,
      ) => await spool.write(stream, bytes),
      finalize: async () => {
        try { return await spool.finalize(); }
        finally { sessions.delete(ownerId); }
      },
      cleanup: async () => {
        try { await spool.cleanup(); }
        finally { sessions.delete(ownerId); }
      },
    });
    sessions.set(ownerId, session);
    return session;
  };
  return Object.freeze({
    prepare: async (ownerId: string) => {
      if (sessions.has(ownerId)) throw new Error("Output owner is already active.");
      return create(ownerId);
    },
    reopen: async (ownerId: string) => sessions.get(ownerId) ?? create(ownerId),
  });
}

export interface OneShotCommandResult {
  readonly executionSnapshot?: CommandExecutionSnapshot;
  readonly reuseSource?: EvidenceRecord;
  readonly childEnvironmentIdentity?: ChildEnvironmentIdentity;
  readonly childEnvironmentAudit?: import("./child-environment.js").ChildEnvironmentAudit;
  readonly capturedOutput?: Readonly<{ stdout: Uint8Array; stderr: Uint8Array; complete: boolean }>;
  readonly postTestHang?: PostTestHangDiagnosis;
  readonly process: GenericProcessResult;
  readonly enforcement:
    | "write_confinement_exact_grant"
    | "unconfined_explicit_full";
  readonly disclosure:
    | "provider_specific_not_universal_boundary"
    | "unconfined_explicit_full";
  readonly providerId?: string;
}

/** Call-scoped facade; the shared runtime and grant authority stay Runner-private. */
export interface OneShotCommandExecutor {
  execute(request: OneShotCommandRequest): Promise<OneShotCommandResult>;
}

export interface CommandEvidenceReuseAuthority {
  store: EvidenceStore;
  artifacts: ArtifactStore;
  captureTree: (cwd: string, request: OneShotCommandRequest) => Promise<WorkingTreeIdentity>;
  /** Finding 1: Optional trusted host-declared deterministic command contracts for cross-worktree reuse. */
  approvedCrossWorktreeContracts?: readonly DeterministicCommandContract[];
}
const REUSE_AUTHORITIES = new WeakMap<OneShotCommandExecutor, Map<string, CommandEvidenceReuseAuthority>>();
const REUSE_DELEGATES = new WeakMap<OneShotCommandExecutor, OneShotCommandExecutor>();
/** Trusted native composition: forward evidence-reuse bindings from a thin executor wrapper to its inner executor. */
export function delegateCommandEvidenceReuse(wrapper: OneShotCommandExecutor, target: OneShotCommandExecutor): void {
  REUSE_DELEGATES.set(wrapper, target);
}
/** Trusted native composition; never available to model arguments. */
export function bindCommandEvidenceReuse(executor: OneShotCommandExecutor, runId: string, authority: CommandEvidenceReuseAuthority): void {
  let resolved = executor;
  const seen = new Set<OneShotCommandExecutor>();
  while (REUSE_DELEGATES.has(resolved) && !seen.has(resolved)) {
    seen.add(resolved);
    resolved = REUSE_DELEGATES.get(resolved)!;
  }
  let runs = REUSE_AUTHORITIES.get(resolved);
  if (!runs) {runs = new Map(); REUSE_AUTHORITIES.set(resolved, runs);}
  runs.set(runId, authority);
}

const PRE_CAPTURED_TREES = new WeakMap<object, { readonly cwd: string; readonly tree: WorkingTreeIdentity }>();
/**
 * Trusted native composition: pass a working-tree identity already captured moments earlier for
 * the same command call so cache-miss reuse checks do not re-run 4+ Git subprocesses. Any cache
 * hit still captures a fresh post-lookup settledTree and verifies exact equality before reusing.
 */
export function bindPreCapturedWorkingTree(request: object, cwd: string, tree: WorkingTreeIdentity): void {
  if (tree.status === "known") PRE_CAPTURED_TREES.set(request, Object.freeze({ cwd, tree }));
}
export function propagatePreCapturedWorkingTree(from: object, to: object): void {
  const entry = PRE_CAPTURED_TREES.get(from);
  if (entry) {
    PRE_CAPTURED_TREES.delete(from);
    PRE_CAPTURED_TREES.set(to, entry);
  }
}
function consumePreCapturedWorkingTree(request: object): { readonly cwd: string; readonly tree: WorkingTreeIdentity } | undefined {
  const entry = PRE_CAPTURED_TREES.get(request);
  if (entry) PRE_CAPTURED_TREES.delete(request);
  return entry;
}
export interface RuntimeBackedOneShotCommandExecutorOptions {
  readonly evidenceReuse?: CommandEvidenceReuseAuthority;
  readonly runtime: SubprocessRuntime;
  readonly runtimeGrants: ExecutionGrantController;
  readonly executionGrants: ExecutionGrantAuthority;
  readonly isolation: ExecutionIsolationSelector;
  readonly permissionProfile: PermissionProfile;
  readonly ambientEnvironment: Readonly<Record<string, string | undefined>>;
  readonly environments: ChildEnvironmentFactory;
  readonly clock?: () => Date;
}

export function createRuntimeBackedOneShotCommandExecutor(
  options: RuntimeBackedOneShotCommandExecutorOptions,
): OneShotCommandExecutor {
  const clock = options.clock ?? (() => new Date());
  const executor: OneShotCommandExecutor = Object.freeze({
    async execute(request: OneShotCommandRequest): Promise<OneShotCommandResult> {
      const evidenceReuse = options.evidenceReuse ?? REUSE_AUTHORITIES.get(executor)?.get(request.context.runId);
      const capture = request.captureOutputBytes === undefined ? undefined : boundedLiveOutput(request.captureOutputBytes);
      let opaqueGrant = request.context.executionGrant;
      let internalGrant = false;
      if (!opaqueGrant && request.context.runnerInternal === true) {
        opaqueGrant = await options.executionGrants.issue({
          runId: request.context.runId,
          sessionId: request.context.sessionId,
          actor: request.context.actor,
          toolName: request.context.toolName,
          callId: request.context.callId,
          permissionProfile: options.permissionProfile,
          workspacePath: request.workingDirectory,
          access: [{ path: request.workingDirectory, mode: "write" }],
          externalApproved: false,
          destructiveApproved: false,
          networkApproved: false,
          ...(Number.isFinite(request.timeoutMs) && request.timeoutMs > 120_000
            ? { ttlMs: Math.min(Math.trunc(request.timeoutMs) + 60_000, MAX_EXECUTION_GRANT_TTL_MS) }
            : {}),
          ...(request.context.signal ? { signal: request.context.signal } : {}),
        });
        internalGrant = true;
      }
      if (!opaqueGrant) throw commandError(
        "execution_grant_unavailable",
        "An exact ToolBroker execution grant is required.",
      );
      const invocationId = safeInvocationId(
        request.context.runId,
        request.context.sessionId,
        request.context.callId,
      );
      let originalIntent: ExecutionInvocationIntent = Object.freeze({
        invocationId,
        runId: request.context.runId,
        sessionId: request.context.sessionId,
        ...(request.context.taskId ? { taskId: request.context.taskId } : {}),
        kind: "command" as const,
        executable: request.executable,
        arguments: Object.freeze([...request.arguments]),
        workingDirectory: request.workingDirectory,
        requiredLifecycleScope: resolveRequiredLifecycleScope({
          permissionProfile: options.permissionProfile,
          lifecycleRequirements: freezeExecutionLifecycleRequirements(request.lifecycleRequirements),
        }),
        requestedCapabilities: Object.freeze([]),
      });
      const claims = options.executionGrants.consume(opaqueGrant, {
        runId: request.context.runId,
        sessionId: request.context.sessionId,
        actor: request.context.actor,
        toolName: request.context.toolName,
        callId: request.context.callId,
        permissionProfile: options.permissionProfile,
      });
      let selection: ExecutionIsolationSelection | undefined;
      let process: GenericProcessResult | undefined;
      let runtimeGrantIssued = false;
      let effectiveEnvironment: Readonly<Record<string, string>> = {};
      let reuseSource: EvidenceRecord | undefined;
      let reuseKey: string | undefined;
      let crossWorktreeKey: string | undefined;
      let childEnvironmentAudit: import("./child-environment.js").ChildEnvironmentAudit | undefined;
      try {
        const prepared = options.environments.prepare({ workingDirectory: request.workingDirectory, ambient: options.ambientEnvironment, explicitOverrides: request.explicitEnvironment, runId: originalIntent.runId, ...(originalIntent.sessionId ? { sessionId: originalIntent.sessionId } : {}), invocationId });
        childEnvironmentAudit = prepared.audit;
        let rootProgramEnvironment: Readonly<Record<string, string>> | undefined;
        effectiveEnvironment = options.environments.withChildEnvironment(prepared.capability, (environment, root) => { rootProgramEnvironment = root; return environment; });
        // R3: a check's own program that is a Microsoft Store program is found on the PATH the child lost and started
        // as the Job's root, pinned to its package's own program (the child's PATH still holds no WindowsApps folder).
        if (options.permissionProfile === "full" && rootProgramEnvironment && rootProgramEnvironment !== effectiveEnvironment) {
          const pinned = await packagedRootProgram(request.executable, request.workingDirectory, rootProgramEnvironment, isWindowsAppsPathEntry);
          if (pinned) originalIntent = Object.freeze({ ...originalIntent, executable: pinned });
        }
        selection = await options.isolation.acquire({
          permissionProfile: options.permissionProfile, intent: originalIntent, grant: claims, environment: effectiveEnvironment,
        });
        const launchIntent = await options.isolation.prepareExecution(
          selection,
          originalIntent,
        );
        options.runtimeGrants.issue({
          grantId: claims.grantId,
          runId: claims.runId,
          invocationId,
          issuedAt: claims.issuedAt,
          expiresAt: claims.expiresAt,
          access: claims.access,
        });
        runtimeGrantIssued = true;
        let childEnvironmentIdentity = selection.enforcement === "write_confinement_exact_grant" ? await fingerprintChildEnvironment({ environment: effectiveEnvironment, executable: request.executable, cwd: request.workingDirectory,
          ...(selection.enforcement === "write_confinement_exact_grant" ? {provider: {providerId: selection.providerId, implementationDigest: selection.implementationDigest, ...(selection.lease.immutableImageId ? {immutableImageId: selection.lease.immutableImageId} : {})}} : {}) }) : unknownChildEnvironment();
        const useWatchdog =
          typeof request.postTestHangGraceMs === "number" &&
          Number.isFinite(request.postTestHangGraceMs) &&
          request.postTestHangGraceMs > 0;
        const watchdogAbort = useWatchdog ? new AbortController() : undefined;
        const onParentAbort = () => watchdogAbort?.abort(request.context.signal?.reason);
        if (watchdogAbort && request.context.signal) {
          if (request.context.signal.aborted) watchdogAbort.abort(request.context.signal.reason);
          else request.context.signal.addEventListener("abort", onParentAbort, { once: true });
        }
        let watchdogTriggeredBeforeParentAbort = false;
        const watchdog = useWatchdog
          ? createPostTestHangWatchdog({
              graceMs: request.postTestHangGraceMs!,
              ...(typeof request.postTestIdleHangMs === "number" && request.postTestIdleHangMs > 0
                ? { idleGraceMs: request.postTestIdleHangMs }
                : {}),
              onHang: (diagnosis) => {
                if (!request.context.signal?.aborted) watchdogTriggeredBeforeParentAbort = true;
                try { request.onPostTestHang?.(diagnosis); } catch { /* observability never breaks termination */ }
                watchdogAbort!.abort(new Error(`Post-test hang detected after ${diagnosis.marker}`));
              },
            })
          : undefined;
        const decoders =
          request.onLiveOutput || watchdog
            ? { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }
            : undefined;
        const combinedOnOutput =
          capture || request.onLiveOutput || watchdog
            ? (stream: "stdout" | "stderr", bytes: Uint8Array) => {
                capture?.write(stream, bytes);
                if (decoders && bytes.byteLength > 0) {
                  const text = decoders[stream].write(Buffer.from(bytes));
                  if (text.length > 0) {
                    if (request.onLiveOutput) {
                      try { request.onLiveOutput(stream, text); } catch { /* observability never breaks execution */ }
                    }
                    watchdog?.observe(text, stream);
                  }
                }
              }
            : undefined;
        const effectiveSignal = watchdogAbort ? watchdogAbort.signal : request.context.signal;
        let postTestHang: PostTestHangDiagnosis | undefined;
        let resolvedProcess: GenericProcessResult;
        try {
          let invoked = await options.runtime.invoke({
            // Gap 3 (Blocking #1): independent verifiers (`actor.role === "verifier"`) NEVER reuse cached evidence.
            // Cross-worktree reuse is additionally restricted strictly to worker/subagent `run_evidence_command`
            // so FinalVerificationRuntime, delivery boundary checks, flaky-test reruns, and Architect checks always execute fresh across worktrees.
            ...(selection.enforcement === "unconfined_explicit_full" && evidenceReuse && request.captureOutputBytes === undefined && request.freshExecution !== true && request.context.actor.role !== "verifier" && ["run_evidence_command", "final-verification.command"].includes(request.context.toolName) ? {
              assertReuseAuthority: () => assertCurrentConsumedExecutionGrantClaims(claims),
              reusePreparedEnvironment: async (environment: Readonly<Record<string, string>>, executionContext: {requiredLifecycleScope: string; implementationDigest: string; configDigest: string}) => {
                assertCurrentConsumedExecutionGrantClaims(claims);
                const reuse = evidenceReuse!;
                childEnvironmentIdentity = await fingerprintChildEnvironment({environment, executable: launchIntent.executable, cwd: launchIntent.workingDirectory});
                const preCaptured = consumePreCapturedWorkingTree(request);
                const sameDirectory = (a: string, b: string) =>
                  globalThis.process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
                const tree = preCaptured && sameDirectory(preCaptured.cwd, launchIntent.workingDirectory)
                  ? preCaptured.tree
                  : await reuse.captureTree(launchIntent.workingDirectory, request);
                reuseKey = commandReuseKey({...request, executable: launchIntent.executable, arguments: launchIntent.arguments, workingDirectory: launchIntent.workingDirectory}, tree, childEnvironmentIdentity, executionContext);
                const allowCrossWorktree =
                  request.context.toolName === "run_evidence_command" &&
                  (request.context.actor.role === "worker" || request.context.actor.role === "subagent");
                if (allowCrossWorktree && tree.status === "known") {
                  const [installedStateDigest, verifiedCommand] = await Promise.all([
                    captureInstalledWorkspaceStateDigest(launchIntent.workingDirectory),
                    verifyDeterministicCrossWorktreeCommand(
                      launchIntent.workingDirectory,
                      launchIntent.executable,
                      launchIntent.arguments,
                      { approvedContracts: reuse.approvedCrossWorktreeContracts },
                    ),
                  ]);
                  crossWorktreeKey = crossWorktreeCommandReuseKey(
                    {...request, executable: launchIntent.executable, arguments: launchIntent.arguments},
                    tree,
                    childEnvironmentIdentity,
                    executionContext,
                    installedStateDigest,
                    verifiedCommand,
                  );
                }
                if (!reuseKey) return undefined;
                const source = await findReusableCommand(reuse.store, reuse.artifacts, request.context.runId, reuseKey, {
                  ...(crossWorktreeKey ? { crossWorktreeKey } : {}),
                  requestTimeoutMs: request.timeoutMs,
                });
                assertCurrentConsumedExecutionGrantClaims(claims);
                if (!source) return undefined;
                const settledTree = await reuse.captureTree(launchIntent.workingDirectory, request);
                if (settledTree.status !== "known" || tree.status !== "known" || settledTree.treeId !== tree.treeId) {
                  reuseKey = undefined;
                  crossWorktreeKey = undefined;
                  return undefined;
                }
                reuseSource = source;
                return {reused_from: source.id, process: structuredClone((source.fact as import("./evidence-store.js").CommandEvidenceFact).executionSnapshot!.process)};
              },
            } : {}),
            intent: launchIntent,
            ...(combinedOnOutput ? { onOutput: combinedOnOutput } : {}),
            grantId: claims.grantId,
            ambientEnvironment: options.permissionProfile === "full"
              ? options.ambientEnvironment
              : {},
            ...(options.permissionProfile === "full" && request.explicitEnvironment ? {explicitEnvironment: request.explicitEnvironment} : {}),
            ...(selection.enforcement === "unconfined_explicit_full" ? {onPreparedEnvironment: async (environment: Readonly<Record<string, string>>) => {
              childEnvironmentIdentity = await fingerprintChildEnvironment({environment, executable: launchIntent.executable, cwd: launchIntent.workingDirectory});
            }} : {}),
            ...(effectiveSignal ? { signal: effectiveSignal } : {}),
            deadline: new Date(clock().getTime() + request.timeoutMs),
          });
          const hangDiag = watchdog?.diagnosis();
          if (hangDiag && watchdogTriggeredBeforeParentAbort && (invoked.outcome === "cancelled" || invoked.outcome === "timed_out")) {
            // Strictly fail-closed: rewrite watchdog abort to timed_out without exitCode while preserving cleanup proof.
            const { exitCode: _droppedExitCode, ...withoutExitCode } = invoked;
            invoked = { ...withoutExitCode, outcome: "timed_out" };
            postTestHang = hangDiag;
          }
          resolvedProcess = invoked;
          process = invoked;
        } finally {
          watchdog?.dispose();
          if (watchdogAbort && request.context.signal) {
            request.context.signal.removeEventListener("abort", onParentAbort);
          }
        }
        return {
          process: resolvedProcess,
          childEnvironmentIdentity,
          childEnvironmentAudit,
          ...(postTestHang ? { postTestHang } : {}),
          ...(reuseKey ? {executionSnapshot: {key: reuseKey, ...(crossWorktreeKey ? {crossWorktreeKey} : {}), process: structuredClone(resolvedProcess)}} : {}),
          ...(reuseSource ? {reuseSource} : {}),
          ...(capture ? { capturedOutput: capture.result(resolvedProcess) } : {}),
          enforcement: selection.enforcement,
          disclosure: selection.disclosure,
          ...(selection.enforcement === "write_confinement_exact_grant"
            ? { providerId: selection.providerId }
            : {}),
        };
      } finally {
        try {
          if (runtimeGrantIssued) options.runtimeGrants.revoke(claims.grantId);
        } finally {
          try {
            if (selection) await options.isolation.release(selection);
          } finally {
            if (internalGrant) await options.executionGrants.revoke(opaqueGrant, "cleanup");
          }
        }
      }
    },
  });
  return executor;
}

export function outputFor(
  result: GenericProcessResult,
  stream: "stdout" | "stderr",
): ProcessOutputDisposition {
  return result.output.find((entry) => entry.stream === stream) ?? {
    stream,
    tail: "",
    totalBytes: 0,
    truncated: false,
    spillBytes: 0,
    lossyBytes: 0,
  };
}

function safeInvocationId(runId: string, sessionId: string, callId: string): string {
  const source = `${runId}\0${sessionId}\0${callId}`;
  if (!runId.trim() || !sessionId.trim() || !callId.trim()) throw commandError(
    "execution_invocation_invalid",
    "Command invocation identity is invalid.",
  );
  return `inv-${createHash("sha256").update(source).digest("hex")}`;
}

function commandError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}


/** Bounded ephemeral transport capture. Disk loss is still reported separately.
 * Overflow keeps draining; it never kills a workload or returns partial success.
 */
function boundedLiveOutput(maximum: number) {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 128 * 1024 * 1024)
    throw new Error("Command output capture bound must be from 1 to 134217728 bytes.");
  const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  const totals = { stdout: 0, stderr: 0 };
  let overflow = false;
  return {
    write(stream: "stdout" | "stderr", bytes: Uint8Array): void {
      totals[stream] += bytes.byteLength;
      if (totals.stdout + totals.stderr > maximum) overflow = true;
      if (!overflow && bytes.byteLength) chunks[stream].push(Buffer.from(bytes));
    },
    result(process: GenericProcessResult) {
      const complete = !overflow && process.output.length === 2 && (["stdout", "stderr"] as const).every((stream) =>
        process.output.filter((entry) => entry.stream === stream).length === 1 &&
        process.output.find((entry) => entry.stream === stream)!.totalBytes === totals[stream]);
      return Object.freeze({ stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr), complete });
    },
  };
}
