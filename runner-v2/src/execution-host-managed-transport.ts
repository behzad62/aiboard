import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ToolExecutionContext } from "./agent-contracts.js";
import {
  freezeExecutionLifecycleRequirements,
  resolveRequiredLifecycleScope,
} from "./execution-lifecycle-policy.js";
import type { PermissionProfile } from "./contracts.js";
import { assertCurrentConsumedExecutionGrantClaims, type ExecutionGrantBinding } from "./execution-grants.js";
import type { ExecutionHostRunBinding } from "./execution-host.js";
import { createChildEnvironmentFactory, type RunnerProcessEnvironmentResolver } from "./child-environment.js";
import { resolveLanguageServerExecutable } from "./language-server-executable.js";
import type { ArtifactStore } from "./artifact-store.js";
import { ManagedProcessError, type ManagedOutputEvidence, type ManagedProcessSnapshot } from "./managed-process-contracts.js";
import type { ManagedProcessIdentity, ManagedProcessRunRuntime, ManagedProcessTarget } from "./managed-process-transport.js";
import type { ProcessHostSemanticFact } from "./process-host-semantic-probes.js";
import { assertWindowsBatchArgumentsSafe, assertWindowsBatchLaunchAvailable } from "./windows-process-backend.js";
import type { OperationAuthorizationAssertion, SessionInteractionAuthorization, SessionOperationAuthorization } from "./session-authority.js";
import { AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS } from "./cleanup-timeouts.js";
import type { StreamingSessionRecord } from "./streaming-session-store.js";
import { InteractiveInputRefusedError } from "./interactive-process-channel.js";

type Facade = Awaited<ReturnType<ExecutionHostRunBinding["openStreaming"]>>;
type Observation = Awaited<ReturnType<ExecutionHostRunBinding["streamingRuntime"]["observeOutput"]>>;
type Entry = { abort: AbortController; opening?: Promise<Facade>; openingSettled?: boolean; facade?: Facade;
  terminal?: Readonly<{ exitCode: number | null; signal: NodeJS.Signals | null }>; cleanup?: Promise<void>;
  /** T1: the launching call, which may make its one first operation (a same-call readiness read). */
  launch?: Readonly<{ callId: string; grant: unknown }> };
type InputOperation = "write" | "close_input";
/** T1: one interaction call's input and observation authorizations; the input is usable once. */
type InteractionAuthority = { readonly operation: InputOperation; readonly authorization: Readonly<SessionInteractionAuthorization>; inputUsed: boolean };
const noExtraAccess = Object.freeze({ requestAccess: Object.freeze([]), credentialNames: Object.freeze([]),
  networkApproved: false, externalApproved: false, destructiveApproved: false });
const sessionId = (id: string) => `managed-stream-${id}`;
const launchId = (id: string) => `managed-launch-${id}`;

/** Family adapter only. ExecutionHost owns launch, attestation, bounded evidence,
 * durable authority, recovery and all physical cleanup. No process handles live here. */
export function createExecutionHostManagedRuntime(options: Readonly<{
  run: ExecutionHostRunBinding; permissionProfile: PermissionProfile;
  environment: Readonly<Record<string, string | undefined>>;
  /** Finalized spill evidence only; absent means earlier completed ranges are unavailable. */
  artifacts?: ArtifactStore;
  /** VF7b: the run's per-owner values, so the launch resolves the command on the same PATH it runs with. */
  processEnvironment?: RunnerProcessEnvironmentResolver;
  /**
   * CW5a: the Windows batch-argv fact the run's process backends launch under; absent off Windows. A resolved
   * `.cmd` or `.bat` is refused against it before any streaming launch state exists.
   */
  windowsBatchArgv?: ProcessHostSemanticFact;
}>): ManagedProcessRunRuntime {
  const { run } = options; const entries = new Map<string, Entry>();
  const environments = createChildEnvironmentFactory({ credentialResolver: { consume() { throw new Error("Managed credential grants are not configured."); } },
    ...(options.processEnvironment ? { processEnvironment: options.processEnvironment } : {}) });
  const recordOf = (target: ManagedProcessIdentity): Readonly<StreamingSessionRecord> | undefined => {
    if (target.runId !== run.runId || !/^[A-Za-z0-9._-]{1,96}$/.test(target.processId)) throw refused("Managed owner identity is invalid.");
    const record = run.streamingState.readSession(sessionId(target.processId));
    if (record && (record.runId !== target.runId || record.agentSessionId !== target.sessionId ||
        record.actor.role !== target.actor.role || record.actor.id !== target.actor.id)) throw refused("Managed session belongs to another exact owner.");
    return record;
  };
  const expected = (target: ManagedProcessIdentity, context: Readonly<ToolExecutionContext>, operation: "observe" | "stop"): OperationAuthorizationAssertion => {
    assertCall(context, target, run.runId, operation === "stop" ? ["process.signal"] : ["process.poll", "process.list", "process.read_output", "process.interact", "process.start", "process.run"]);
    return { ...noExtraAccess, sessionId: sessionId(target.processId), operation, binding: bindingFor(context, options.permissionProfile) };
  };
  const snapshot = async (target: ManagedProcessTarget, authorization?: SessionOperationAuthorization, assertion?: OperationAuthorizationAssertion, maximum = 65536): Promise<ManagedProcessSnapshot> => {
    const observation = authorization && assertion
      ? await run.streamingRuntime.observeOutput({ authorization, assertion })
      : await run.streamingRuntime.observeOwnedOutput({ sessionId: sessionId(target.processId), owner: target });
    return snapshotFrom(target, observation, maximum);
  };
  const snapshotFrom = (target: ManagedProcessTarget, observation: Observation, maximum: number): ManagedProcessSnapshot => {
    recordOf(target);
    const terminal = entries.get(target.processId)?.terminal;
    return Object.freeze({ processId: target.processId, pid: observation.record.backendBinding.rootPid ?? 0,
      status: observation.record.state === "released" ? "stopped" : observation.record.state === "active" ? "running" : "exited_unknown",
      exitCode: terminal?.exitCode ?? target.exitCode, signal: terminal?.signal ?? target.signal,
      startedAt: target.startedAt, updatedAt: new Date().toISOString(),
      stdout: tail(observation.output.streams.find(s => s.stream === "stdout")?.tail ?? "", maximum),
      stderr: tail(observation.output.streams.find(s => s.stream === "stderr")?.tail ?? "", maximum),
      ...(observation.record.backendBinding.lifecycle ? { lifecycleScope: observation.record.backendBinding.lifecycle.scope } : {}) });
  };
  const cleanup = async (target: ManagedProcessIdentity, timeoutMs: number): Promise<void> => {
    const entry = entries.get(target.processId);
    if (entry?.opening && !entry.facade && !entry.openingSettled) { entry.abort.abort(); await entry.opening.catch(() => undefined); }
    const record = recordOf(target);
    if (record) await run.streamingRuntime.cleanupOwnedSession({ sessionId: record.sessionId, timeoutMs });
    else if (run.streamingState.readHostLaunch(launchId(target.processId))) await run.streamingRuntime.cleanupOwnedLaunch({ launchId: launchId(target.processId), timeoutMs });
    const final = recordOf(target), launch = run.streamingState.readHostLaunch(launchId(target.processId));
    if (final && final.state !== "released" || !final && launch && launch.state !== "released")
      throw new ManagedProcessError("process_cleanup_unverified", "Exact managed release conjunction is not verified.");
  };
  /**
   * CW5a: a record the service saved `stopped` with pid 0 that never had a streaming session. Only the service's
   * stopExact saves that, after this runtime's stop proved release (cleanup() found no session, or none left), so
   * its start failed before any session existed: a refused or unresolvable launch. A host launch for it, if one was
   * written, must be released. A record with any session, live, unknown or released, never matches.
   */
  const neverStarted = (target: ManagedProcessTarget): boolean => {
    if (target.status !== "stopped" || target.pid !== 0 || recordOf(target)) return false;
    const launch = run.streamingState.readHostLaunch(launchId(target.processId));
    return !launch || launch.state === "released";
  };
  /** Bounded terminal metadata from the record; not a PID-based observation or release proof. */
  const recordedStop = (target: ManagedProcessTarget, maximum: number): ManagedProcessSnapshot => Object.freeze({
    processId: target.processId, pid: 0, status: "stopped" as const, exitCode: target.exitCode, signal: target.signal,
    startedAt: target.startedAt, updatedAt: target.updatedAt, stdout: tail(target.stdout, maximum), stderr: tail(target.stderr, maximum) });
  // Keyed by the exact frozen call context the service threads through one interaction.
  const interactions = new WeakMap<object, InteractionAuthority>();
  // Keyed the same way: the launching call's one observation, reused by that call's later reads.
  const launchReads = new WeakMap<object, SessionOperationAuthorization>();
  const interactionAuthority = (target: ManagedProcessIdentity, context: Readonly<ToolExecutionContext>, operation: InputOperation): InteractionAuthority => {
    const existing = interactions.get(context);
    if (existing) {
      if (existing.operation !== operation) throw refused("Interaction input operation does not match its authorization.");
      return existing;
    }
    const facade = entries.get(target.processId)?.facade;
    if (!facade) throw new ManagedProcessError("process_input_unavailable", "Process input needs this Runner's live owned session; a recovered or historical session is read-only.");
    facade.retainOwnership();
    const authorization = facade.authorizeInteraction({ ...noExtraAccess, sessionId: sessionId(target.processId), operation,
      binding: bindingFor(context, options.permissionProfile), grant: context.executionGrant! });
    const created: InteractionAuthority = { operation, authorization, inputUsed: false };
    interactions.set(context, created);
    return created;
  };
  const observeAuthorization = (target: ManagedProcessIdentity, context: Readonly<ToolExecutionContext>, assertion: OperationAuthorizationAssertion,
    interaction?: InputOperation): SessionOperationAuthorization => {
    const entry = entries.get(target.processId);
    // process.run reads a shell session (shell-session.ts): on the call that launched it, as process.start's readiness
    // read; on a later call, as the observation of the input it sent, as process.interact.
    if (context.toolName === "process.start" || context.toolName === "process.run" && !interaction) {
      // Only the exact launching call, through the launch-retained claims, for its one first operation.
      if (!entry?.facade || !entry.launch || entry.launch.callId !== context.callId || entry.launch.grant !== context.executionGrant)
        throw refused("A same-call readiness read must come from the exact launching call.");
      // A session's first command can outlast one bounded read, so that call's later reads reuse the same observation.
      const existing = launchReads.get(context);
      if (existing) return existing;
      const authorization = entry.facade.authorizeFirstOperation({ ...noExtraAccess, sessionId: assertion.sessionId, operation: "observe" });
      launchReads.set(context, authorization);
      return authorization;
    }
    if (context.toolName === "process.interact" || context.toolName === "process.run") {
      if (!interaction) throw refused("An interaction read needs its declared input operation.");
      return interactionAuthority(target, context, interaction).authorization.observe;
    }
    entry?.facade?.retainOwnership();
    return run.sessionAuthority.authorizeOperation({ ...assertion, grant: context.executionGrant! });
  };
  const runtime: ManagedProcessRunRuntime = {
    runId: run.runId,
    async start(request) {
      assertCall(request.context, request.identity, run.runId, ["process.start", "process.run"]);
      if (entries.has(request.identity.processId) || recordOf(request.identity)) throw refused("Managed launch identity cannot be replayed.");
      const abort = new AbortController(), entry: Entry = { abort,
        launch: Object.freeze({ callId: request.context.callId!, grant: request.context.executionGrant }) };
      entries.set(request.identity.processId, entry);
      const signal = request.context.signal ? AbortSignal.any([abort.signal, request.context.signal]) : abort.signal;
      let expired = false;
      const timer = setTimeout(() => { expired = true; abort.abort(); }, request.startTimeoutMs);
      const startedAt = new Date().toISOString();
      try {
        entry.opening = (async () => {
          const cwd = await realpath(request.cwd);
          const imageExecutable = !isAbsolute(request.command) && /^[A-Za-z0-9._-]+$/.test(request.command) ? request.command : undefined;
          if (options.permissionProfile !== "full" && !imageExecutable) {
            throw new ManagedProcessError("process_launch_failed", "Managed strict isolation cannot represent the host executable inside the configured image; launch is unavailable before process creation.");
          }
          const prepared = environments.prepare({ workingDirectory: cwd, ambient: options.environment, explicitOverrides: request.environment, runId: run.runId, sessionId: request.identity.sessionId });
          const executable = options.permissionProfile === "full"
            // R3: the program itself is looked up on the PATH that keeps WindowsApps, so an installed Store program is
            // found and pinned to its package's own program (the Job's root); the child's PATH holds no WindowsApps.
            ? await environments.withChildEnvironment(prepared.capability, (environment, rootProgramEnvironment) =>
                resolveLanguageServerExecutable(request.command, { commandSearchDirectory: cwd, environment: rootProgramEnvironment ?? environment }))
            : undefined;
          const launchExecutable = executable?.path ?? imageExecutable!;
          const launchIdentity = executable ?? Object.freeze({ imageExecutable });
          const requiredLifecycleScope = resolveRequiredLifecycleScope({
            permissionProfile: options.permissionProfile,
            lifecycleRequirements: freezeExecutionLifecycleRequirements(request.lifecycleRequirements),
          });
          if (signal.aborted) throw cancelled();
          // CW5a: the backends refuse a .cmd or .bat on this fact too, but only after the streaming runtime has durably
          // begun the launch, whose cleanup then cannot be proven. Only a full process_group launch selects the
          // unconfined provider, whose prepareExecution hands the backend this exact path; refuse that path first.
          if (executable && requiredLifecycleScope === "process_group" && options.windowsBatchArgv !== undefined) {
            assertWindowsBatchLaunchAvailable(executable.path, options.windowsBatchArgv);
            assertWindowsBatchArgumentsSafe(executable.path, request.args);
          }
          const id = request.identity.processId;
          return await run.openStreaming({ sessionId: sessionId(id), launchId: launchId(id),
            grant: request.context.executionGrant!, binding: bindingFor(request.context, options.permissionProfile), signal,
            failedLaunchCleanupTimeoutMs: Math.min(request.cleanupTimeoutMs, AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS), protocolStreams: [],
            explicitEnvironment: request.environment,
            envelope: { access: [{ canonicalPath: cwd, mode: "write" }], credentialNames: [], networkApproved: false, externalApproved: false, destructiveApproved: false },
            ...(imageExecutable ? { imageExecutable } : {}),
            intent: { invocationId: launchId(id), runId: run.runId, sessionId: request.identity.sessionId, kind: "command",
              executable: launchExecutable, arguments: request.args, workingDirectory: cwd,
              requiredLifecycleScope, requestedCapabilities: [] },
            // Arbitrary commands have no application handshake. The shared host
            // has already authenticated launch and channel ownership at this seam.
            verifyHandshake: async () => createHash("sha256").update(JSON.stringify({ id, executable: launchIdentity, args: request.args, cwd })).digest("hex"),
            onTerminal: observation => { entry.terminal = observation; request.onTerminal(observation); },
          });
        })().finally(() => { entry.openingSettled = true; });
        entry.facade = await entry.opening;
        if (signal.aborted) throw expired ? new ManagedProcessError("process_start_timeout", "Managed startup exceeded its bound.") : cancelled();
        const record = recordOf(request.identity)!;
        if (entry.terminal) await cleanup(request.identity, request.cleanupTimeoutMs);
        const initial: ManagedProcessTarget = { ...request.identity, pid: record.backendBinding.rootPid ?? 0,
          status: record.state === "released" ? "stopped" : "running", exitCode: entry.terminal?.exitCode ?? null,
          signal: entry.terminal?.signal ?? null, startedAt, updatedAt: startedAt, stdout: "", stderr: "" };
        return await snapshot(initial, undefined, undefined, request.maxOutputBytes);
      } catch (primary) {
        try { await cleanup(request.identity, request.cleanupTimeoutMs); }
        catch (cleanupError) { throw new AggregateError([primary, cleanupError], "Managed startup retains unverified shared cleanup."); }
        if (expired) throw new ManagedProcessError("process_start_timeout", "Managed startup exceeded its bound.");
        if (signal.aborted) throw cancelled();
        throw primary;
      } finally { clearTimeout(timer); }
    },
    async observe(target, context, maximum = 65536) {
      const durable = recordOf(target);
      if (!context && (!durable || durable.state !== "active" && durable.state !== "released")) {
        return Object.freeze({ ...target, stdout: tail(target.stdout, maximum), stderr: tail(target.stderr, maximum) });
      }
      if (neverStarted(target)) {
        // A rejected static discovery or a launch refused before its session never acquired a session. This is
        // bounded terminal metadata, not a PID-based native observation or release proof.
        if (context) {
          assertCall(context, target, run.runId, ["process.poll", "process.list"]);
          const claims = run.executionGrants.consume(context.executionGrant!, bindingFor(context, options.permissionProfile));
          assertCurrentConsumedExecutionGrantClaims(claims);
        }
        return recordedStop(target, maximum);
      }
      if (!context) { recordOf(target); return await snapshot(target, undefined, undefined, maximum); }
      const assertion = expected(target, context, "observe");
      // Like stop, an observation by the live owner renews its lease first: a worker that ran other
      // commands for a few minutes lost process.poll/list on its own relay with "ownership lease has
      // expired" (tunnel run).
      entries.get(target.processId)?.facade?.retainOwnership();
      const authorization = run.sessionAuthority.authorizeOperation({ ...assertion, grant: context.executionGrant! });
      const result = await snapshot(target, authorization, assertion, maximum);
      if (context.signal?.aborted) throw cancelled();
      run.sessionAuthority.assertOperationAuthorization(authorization, assertion);
      return result;
    },
    async observeMany(targets, context, maximum) {
      if (targets.length < 1 || targets.length > 128) throw refused("Managed observation batch exceeds its bound.");
      const assertions = targets.map(target => { recordOf(target); return expected(target, context, "observe"); });
      // CW5a: a never-started record has no session to authorize; it is answered from the record, the rest as one batch.
      const live = targets.flatMap((target, index) => neverStarted(target) ? [] : [index]);
      for (const index of live) entries.get(targets[index]!.processId)?.facade?.retainOwnership();
      const binding = bindingFor(context, options.permissionProfile);
      let authorizations: readonly SessionOperationAuthorization[] = [];
      if (live.length) {
        authorizations = run.sessionAuthority.authorizeObservationBatch({ ...noExtraAccess,
          sessionIds: live.map(index => assertions[index]!.sessionId), binding, grant: context.executionGrant! });
      } else assertCurrentConsumedExecutionGrantClaims(run.executionGrants.consume(context.executionGrant!, binding));
      const results = await Promise.all(targets.map((target, index) => {
        const position = live.indexOf(index);
        return position < 0 ? recordedStop(target, maximum) : snapshot(target, authorizations[position], assertions[index], maximum);
      }));
      if (context.signal?.aborted) throw cancelled();
      live.forEach((index, position) => run.sessionAuthority.assertOperationAuthorization(authorizations[position]!, assertions[index]!));
      return Object.freeze(results);
    },
    async stop(target, context, signal = "SIGTERM", timeoutMs = AUTHORIZED_STOP_CLEANUP_TIMEOUT_MS) {
      if (!["SIGTERM", "SIGINT", "SIGKILL"].includes(signal)) throw refused("Unsupported managed stop signal.");
      const record = recordOf(target);
      if (context) {
        const assertion = expected(target, context, "stop");
        if (record?.state === "active") {
          const facade = entries.get(target.processId)?.facade;
          if (!facade) throw new ManagedProcessError("process_cleanup_unverified", "Managed stop lost its exact streaming session facade.");
          const authorization = facade.authorizeOperation({ ...assertion, grant: context.executionGrant! });
          // The shared seam commits intent synchronously. Cancellation afterwards
          // cannot interrupt that already accepted exact-owner cleanup.
          await run.streamingRuntime.stopAuthorizedSession(authorization, assertion);
        } else if (record?.state === "released") {
          const observed = { ...assertion, operation: "observe" as const };
          const authorization = run.sessionAuthority.authorizeOperation({ ...observed, grant: context.executionGrant! });
          return await snapshot(target, authorization, observed);
        } else if (record) {
          const claims = run.executionGrants.consume(context.executionGrant!, bindingFor(context, options.permissionProfile));
          assertCurrentConsumedExecutionGrantClaims(claims);
          await cleanup(target, timeoutMs);
        } else if (neverStarted(target)) {
          // CW5a: nothing of this launch exists; the call's grant is used once and cleanup() re-proves there is no session.
          assertCurrentConsumedExecutionGrantClaims(run.executionGrants.consume(context.executionGrant!, bindingFor(context, options.permissionProfile)));
          await cleanup(target, timeoutMs);
          return recordedStop(target, 65536);
        } else throw new ManagedProcessError("process_cleanup_unverified", "Managed stop requires active exact authority or verified terminal history.");
      } else await cleanup(target, timeoutMs);
      if (!recordOf(target)) return Object.freeze({ ...target, status: "stopped" as const, updatedAt: new Date().toISOString() });
      return await snapshot(target);
    },
    async writeInput(target, context, request) {
      assertCall(context, target, run.runId, ["process.write_stdin", "process.interact", "process.run"]);
      const record = recordOf(target), facade = entries.get(target.processId)?.facade;
      if (!record || record.state !== "active" || entries.get(target.processId)?.terminal)
        throw new ManagedProcessError("process_input_unavailable", "Process input is unavailable: the owned session is no longer active.");
      if (!facade) throw new ManagedProcessError("process_input_unavailable", "Process input needs this Runner's live owned session; a recovered or historical session is read-only.");
      const operation = request.bytes.byteLength ? "write" as const : "close_input" as const;
      const assertion: OperationAuthorizationAssertion = { ...noExtraAccess, sessionId: sessionId(target.processId), operation, binding: bindingFor(context, options.permissionProfile) };
      let authorization: SessionOperationAuthorization;
      try {
        if (context.toolName === "process.interact" || context.toolName === "process.run") {
          const interaction = interactionAuthority(target, context, operation);
          if (interaction.inputUsed) throw refused("An interaction delivers its input once.");
          interaction.inputUsed = true; authorization = interaction.authorization.input;
        } else { facade.retainOwnership(); authorization = facade.authorizeOperation({ ...assertion, grant: context.executionGrant! }); }
        // A write may wait up to its bound for the reader: the lease covers it, as a read's wait does.
        facade.retainOwnership(request.timeoutMs);
      }
      catch (error) { throw new ManagedProcessError("process_input_rejected", `Process input was refused before delivery: ${error instanceof Error ? error.message : String(error)}`); }
      // From here a failure cannot prove the bytes were not delivered.
      try {
        // The call's cancellation ends the drain wait (unknown outcome), never the admission.
        if (request.bytes.byteLength) await facade.write(authorization, assertion, request.bytes, request.timeoutMs, context.signal);
        if (request.closeInput) await facade.closeInput(authorization, assertion, request.timeoutMs);
      } catch (error) {
        // A write refused before admission sent nothing: a certain refusal, never an unknown outcome.
        if (error instanceof InteractiveInputRefusedError) throw new ManagedProcessError("process_input_rejected", `Process input was refused before delivery: ${error.message}`);
        throw new ManagedProcessError("process_input_outcome_unknown", `Process input delivery was not acknowledged: ${error instanceof Error ? error.message : String(error)}`);
      }
      return Object.freeze({ inputClosed: request.closeInput });
    },
    async readOutput(target, context, request) {
      assertCall(context, target, run.runId, ["process.read_output", "process.interact", "process.start", "process.run"]);
      const durable = recordOf(target);
      if (!durable) throw new ManagedProcessError("process_output_unavailable", "This process never acquired an owned output session; no output evidence exists.");
      const assertion = expected(target, context, "observe");
      const authorization = observeAuthorization(target, context, assertion, request.interaction);
      const deadline = Date.now() + Math.max(0, request.waitMs);
      // T1: CPU evidence is read only when a wait asks for it; absence is never an error.
      const usage = async () => request.usage && run.observeProcessUsage
        ? await run.observeProcessUsage({ authorization, assertion }).catch(() => undefined) : undefined;
      let waited: ManagedOutputEvidence["waited"];
      for (;;) {
        // The renew window is shorter than the longest wait, so a read that landed just outside it used to wait
        // past its own lease and then fail with "ownership lease has expired" (Ledgerline run).
        entries.get(target.processId)?.facade?.retainOwnership(Math.max(0, deadline - Date.now()));
        const observation = await run.streamingRuntime.observeOutput({ authorization, assertion });
        if (context.signal?.aborted) throw cancelled();
        run.sessionAuthority.assertOperationAuthorization(authorization, assertion);
        const evidence = evidenceFrom(target, observation, waited, await usage());
        const remaining = deadline - Date.now();
        if (request.waitMs <= 0 || evidence.source !== "live" || waited === "terminal" || waited === "timeout" || remaining <= 0 || request.satisfied(evidence))
          return Object.freeze(request.waitMs > 0 && !waited && remaining <= 0 ? { ...evidence, waited: "timeout" as const } : evidence);
        const facade = entries.get(target.processId)?.facade;
        if (!facade) return Object.freeze({ ...evidence, waited: "unavailable" as const });
        // Event-driven: wakes on newly spooled evidence, terminal or close; cancellation ends only the wait.
        // Time-based conditions (T1 idle/port) also re-check every recheckMs; an intermediate tick is not a timeout.
        const slice = request.recheckMs ? Math.min(remaining, request.recheckMs) : remaining;
        const result = await facade.waitForEvidence(slice, context.signal);
        if (result === "cancelled") throw cancelled();
        waited = result === "timeout" && slice < remaining ? undefined : result;
      }
    },
    async readSpill(artifactId) {
      if (!/^[a-f0-9]{64}$/.test(artifactId) || !options.artifacts) throw new ManagedProcessError("process_output_unavailable", "Finalized output spill is unavailable.");
      return new Uint8Array(await options.artifacts.get(artifactId));
    },
  };
  const evidenceFrom = (target: ManagedProcessTarget, observation: Observation, waited: ManagedOutputEvidence["waited"],
    usage?: Readonly<{ cpuTimeMs: number; sampledAt: string; steady?: true }>): ManagedOutputEvidence => ({
    snapshot: snapshotFrom(target, observation, 1),
    source: observation.record.state === "released" ? "final" : "live",
    streams: observation.output.streams.map(value => {
      const spill = value as { spillArtifactId?: string; spillBytes?: number };
      return Object.freeze({ stream: value.stream, totalBytes: value.totalBytes, tail: new Uint8Array(Buffer.from(value.tailBytesBase64, "base64")),
        lossyBytes: value.lossyBytes, lossReasons: Object.freeze(value.lossReasons.map(reason => reason.code)),
        ...(spill.spillArtifactId && Number.isSafeInteger(spill.spillBytes) ? { spill: Object.freeze({ artifactId: spill.spillArtifactId, bytes: spill.spillBytes! }) } : {}) });
    }),
    ...(waited ? { waited } : {}),
    ...(usage ? { cpu: Object.freeze({ totalMs: usage.cpuTimeMs, sampledAt: usage.sampledAt, ...(usage.steady ? { steady: true as const } : {}) }) } : {}),
  });
  return Object.freeze(runtime);
}
function bindingFor(context: Readonly<ToolExecutionContext>, permissionProfile: PermissionProfile): ExecutionGrantBinding {
  return Object.freeze({ runId: context.runId, sessionId: context.sessionId, actor: Object.freeze({ ...context.actor }),
    callId: context.callId!, toolName: context.toolName!, permissionProfile });
}
function assertCall(context: Readonly<ToolExecutionContext>, target: ManagedProcessIdentity, runId: string, tools: readonly string[]): void {
  if (!context || context.runId !== runId || target.runId !== runId || context.sessionId !== target.sessionId ||
      context.actor.role !== target.actor.role || context.actor.id !== target.actor.id || !context.executionGrant ||
      !context.callId || !context.toolName || !tools.includes(context.toolName) || !context.workspacePath || !isAbsolute(context.workspacePath))
    throw refused("Managed operation requires its original exact ToolBroker owner and grant.");
  if (context.signal?.aborted) throw cancelled();
}
function refused(message: string): ManagedProcessError { return new ManagedProcessError("process_not_owned", message); }
function cancelled(): ManagedProcessError { return new ManagedProcessError("process_cancelled", "Managed operation was cancelled."); }
function tail(value: string, maximum: number): string {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 256 * 1024) throw refused("Managed observation byte bound is invalid.");
  const bytes = Buffer.from(value); let offset = Math.max(0, bytes.length - maximum);
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
  return bytes.subarray(offset).toString("utf8");
}
