import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { BuildRuntime } from "../src/build-runtime.js";
import { withBuildCrew, type NativeBuildSpec } from "../src/build-spec.js";
import { NativeBuildManager } from "../src/native-build-manager.js";
import { selectRuntimeCandidates } from "../src/native-build-factory.js";
import type { RunnerProviderConfig } from "../src/provider-config-store.js";
import { rebuildSchedulerProjection } from "../src/scheduler-store.js";
import { SqliteBuildSpecStore } from "../src/sqlite-build-spec-store.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";

const spec: NativeBuildSpec = {
  version: 2,
  runId: "run_1",
  projectId: "project_1",
  objective: "Build a reliable application.",
  architectRuntimeId: "deepseek:flash",
  workerRuntimeIds: ["deepseek:flash"],
  verifierRuntimeIds: ["deepseek:flash", "openrouter:mimo"],
  alwaysRequireIndependentVerifier: false,
  maxConcurrency: 1,
  permissionProfile: "full",
  runPolicy: "finish",
  budgetLimits: {},
  createdAt: "2026-10-25T00:00:00.000Z",
  idempotencyKey: "build-spec:run_1",
};

const newCrew = {
  architectRuntimeId: "openai:architect",
  workerRuntimeIds: ["openai:worker-a", "openai:worker-b"],
  verifierRuntimeIds: ["openrouter:mimo", "openai:reviewer"],
  reviewerRuntimeId: "openai:reviewer",
};

test("a crew change retires every runtime that loses its role and keeps it as a candidate", () => {
  const next = withBuildCrew(spec, newCrew);
  assert.equal(next.architectRuntimeId, "openai:architect");
  assert.deepEqual(next.workerRuntimeIds, ["openai:worker-a", "openai:worker-b"]);
  assert.equal(next.reviewerRuntimeId, "openai:reviewer");
  assert.deepEqual(next.retiredRuntimeIds, ["deepseek:flash"], "mimo keeps a verifier role, so only flash retires");
  assert.equal(next.maxConcurrency, 2, "concurrency follows the worker count as at creation");
  assert.equal(next.idempotencyKey, spec.idempotencyKey);
  const back = withBuildCrew(next, { architectRuntimeId: "deepseek:flash", workerRuntimeIds: ["deepseek:flash"], verifierRuntimeIds: ["deepseek:flash"] });
  assert.deepEqual(back.retiredRuntimeIds?.sort(), ["openai:architect", "openai:reviewer", "openai:worker-a", "openai:worker-b", "openrouter:mimo"]);
  assert.equal(back.reviewerRuntimeId, undefined, "a crew without a Reviewer pick drops the old one");
  assert.throws(() => withBuildCrew(spec, { ...newCrew, reviewerRuntimeId: "openai:worker-a" }), /reviewer runtime must be one of its verifier/);
});

interface Fixture {
  root: string;
  manager: NativeBuildManager;
  specs: SqliteBuildSpecStore;
  created: NativeBuildSpec[];
  scheduler(): SqliteSchedulerStore;
  close(): Promise<void>;
}

/**
 * `configs`: run the Runner's own config check, as runner-start.ts's validateCrewSpec and the factory's create do
 * (`selectRuntimeCandidates(providerConfigs.load(), spec)`), with these provider configs.
 */
async function fixture(options: {
  refuseCrew?: string;
  closeFailures?: number;
  configs?: readonly RunnerProviderConfig[];
  saved?: readonly NativeBuildSpec[];
  onArchitect?: () => Promise<void>;
  onFiles?: () => Promise<import("../src/integration-manager.js").IntegrationFileSnapshot>;
  onClose?: () => void;
} = {}): Promise<Fixture> {
  let closeFailures = options.closeFailures ?? 0;
  const root = mkdtempSync(join(tmpdir(), "aiboard-crew-change-"));
  const schedulerPath = join(root, "scheduler.sqlite");
  const evidenceStore = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const seed = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
  seed.append({ runId: spec.runId, type: "run.initialized", occurredAt: "2026-10-25T00:00:00.500Z", actor: { role: "runner", id: "build-runtime" }, idempotencyKey: "run-initialized", payload: { objective: spec.objective } });
  seed.append({ runId: spec.runId, type: "architect.runtime_assigned", occurredAt: "2026-10-25T00:00:01.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "architect:assigned", payload: { runtimeId: "deepseek:flash" } });
  // The tunnel run's leftover: a transient provider failure asked for an Architect handoff.
  seed.append({ runId: spec.runId, type: "architect.handoff_required", occurredAt: "2026-10-25T00:00:02.000Z", actor: { role: "runner", id: "runtime-router" }, idempotencyKey: "architect:handoff", payload: { reason: "fetch failed", requiredCapabilities: ["code"], candidateRuntimeIds: ["deepseek:flash"] } });
  seed.close();
  const savedSpecs = new SqliteBuildSpecStore(join(root, "builds.sqlite"));
  for (const saved of options.saved ?? [spec]) savedSpecs.save(saved);
  savedSpecs.close();
  const specs = new SqliteBuildSpecStore(join(root, "builds.sqlite"));
  const created: NativeBuildSpec[] = [];
  let scheduler: SqliteSchedulerStore | undefined;
  const manager = new NativeBuildManager({
    specs,
    validateCrewSpec: (next) => {
      if (options.configs) selectRuntimeCandidates(options.configs, next);
      if (options.refuseCrew && next.workerRuntimeIds.includes(options.refuseCrew)) throw new Error(`Provider runtime ${options.refuseCrew} is not configured.`);
    },
    createRuntime: async (current) => {
      if (options.configs) selectRuntimeCandidates(options.configs, current);
      created.push(current);
      scheduler = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
      const runtime = new BuildRuntime({
        runId: current.runId,
        initialObjective: current.objective,
        runPolicy: "finish",
        store: scheduler,
        evidenceStore,
        workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
        architectDriver: { run: async () => { await options.onArchitect?.(); } },
        integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "a".repeat(40) }) },
        maxConcurrency: current.maxConcurrency,
        workspaceFor: async () => "unused",
        // As in production: the verifier policy is configured from the spec on every construction.
        independentVerifier: {
          candidateRuntimeIds: [...current.verifierRuntimeIds],
          alwaysRequireIndependentVerifier: current.alwaysRequireIndependentVerifier,
          twoPass: true,
          assessRisk: async () => { throw new Error("unused"); },
          verify: async () => { throw new Error("unused"); },
        },
      });
      const store = scheduler;
      return {
        runtime,
        endProviderCooldown: (providerId, source) => {
          runtime.clearProviderCooldowns([providerId], source);
          return true;
        },
        usage: () => { throw new Error("unused"); },
        observability: async () => { throw new Error("unused"); },
        transcript: async () => ({ turns: [], cursor: 0 }),
        files: async () => {
          if (options.onFiles) return await options.onFiles();
          throw new Error("unused");
        },
        compact: async () => undefined,
        projectHandoff: async () => { throw new Error("unused"); },
        cleanup: async () => undefined,
        close: async () => {
          options.onClose?.();
          if (closeFailures > 0) {
            closeFailures -= 1;
            throw new AggregateError([new Error("Subprocess inv-1 cleanup remains unverified in orphaned.")], "Could not close all native Build handle resources.");
          }
          store.close();
        },
      };
    },
  });
  await manager.recover();
  return {
    root, manager, specs, created,
    scheduler: () => scheduler!,
    close: async () => {
      await manager.close();
      evidenceStore.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("the owner changes a paused run's models: recorded, spec rewritten, runtime rebuilt", async () => {
  const f = await fixture();
  try {
    assert.equal(f.manager.projection(spec.runId).status, "paused");
    assert.equal(f.created.length, 1);
    const projection = await f.manager.changeCrew(spec.runId, newCrew, "crew:1");
    assert.equal(projection.status, "paused", "a crew change never resumes the run");
    assert.deepEqual(projection.runtime.architect, { runtimeId: "openai:architect" }, "the new Architect takes over and the stale handoff closes");
    assert.equal(f.created.length, 2, "the runtime was rebuilt");
    assert.deepEqual(f.created[1]!.workerRuntimeIds, newCrew.workerRuntimeIds);
    assert.deepEqual(f.specs.get(spec.runId).retiredRuntimeIds, ["deepseek:flash"]);
    assert.deepEqual(projection.verifierPolicy?.candidateRuntimeIds, newCrew.verifierRuntimeIds, "the recorded verifier policy follows the crew");
    assert.equal(projection.verifierPolicy?.twoPass, true);
    const changes = f.manager.events(spec.runId).filter((event) => event.type === "run.crew_changed");
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.actor.role, "user");

    await f.manager.changeCrew(spec.runId, newCrew, "crew:2");
    assert.equal(f.created.length, 2, "the same crew again is a no-op");
    assert.equal(f.manager.events(spec.runId).filter((event) => event.type === "run.crew_changed").length, 1);

    await f.manager.resume(spec.runId, "resume:1");
    await assert.rejects(
      f.manager.changeCrew(spec.runId, { ...newCrew, workerRuntimeIds: ["openai:worker-a"] }, "crew:3"),
      /Pause the Build/,
    );
  } finally {
    await f.close();
  }
});

test("changing the crew immediately after Pause waits for the admitted step to settle", async () => {
  let markStepStarted!: () => void;
  let releaseStep!: () => void;
  const stepStarted = new Promise<void>((resolve) => { markStepStarted = resolve; });
  const stepStopped = new Promise<void>((resolve) => { releaseStep = resolve; });
  const f = await fixture({ onArchitect: async () => {
    markStepStarted();
    await stepStopped;
  } });
  try {
    await f.manager.resume(spec.runId, "resume:start");
    f.manager.activate(spec.runId);
    await stepStarted;
    const paused = await f.manager.pause(spec.runId, "user", "pause:1");
    assert.equal(paused.status, "paused");

    const change = f.manager.changeCrew(spec.runId, newCrew, "crew:1");
    const earlyResult = await Promise.race([
      change.then(() => "applied", () => "refused"),
      setImmediate("waiting"),
    ]);
    assert.equal(earlyResult, "waiting");
    assert.deepEqual(f.specs.get(spec.runId).workerRuntimeIds, spec.workerRuntimeIds);
    assert.equal(f.created.length, 1);

    releaseStep();
    assert.equal((await change).status, "paused");
    await f.manager.resume(spec.runId, "resume:new-crew");
    assert.deepEqual(f.specs.get(spec.runId).workerRuntimeIds, newCrew.workerRuntimeIds);
    const lifecycle = f.manager.events(spec.runId).filter((event) =>
      event.type === "run.paused" || event.type === "run.crew_changed" || event.type === "run.resumed"
    );
    assert.deepEqual(lifecycle.slice(-3).map((event) => event.type), ["run.paused", "run.crew_changed", "run.resumed"]);
    assert.equal(f.created.length, 2);
  } finally {
    releaseStep();
    await f.close();
  }
});

test("a crew change whose old session will not close keeps the session for shutdown and says how to apply", async () => {
  const f = await fixture({ closeFailures: 1 });
  try {
    await assert.rejects(f.manager.changeCrew(spec.runId, newCrew, "crew:1"), (error: Error) => {
      assert.match(error.message, /new models are saved.*Restart the runner/);
      assert.match(String((error.cause as Error).message), /Could not close all/);
      return true;
    });
    assert.deepEqual(f.specs.get(spec.runId).workerRuntimeIds, newCrew.workerRuntimeIds, "the restarted runner builds the new crew");
    assert.equal(f.created.length, 1, "no second runtime was built over the unclosed one");
    assert.equal(f.manager.projection(spec.runId).status, "paused", "the old session stays registered so shutdown retries its teardown");
  } finally {
    await f.close();
  }
});

test("new credentials for a paused Build's provider end its cooldown and rebuild its runtimes", async () => {
  const f = await fixture();
  try {
    // The tunnel run's shape: the account runner restarted with a new token and the Architect's call was refused.
    f.scheduler().append({
      runId: spec.runId, type: "provider.health_changed", occurredAt: "2026-10-25T00:00:03.000Z",
      actor: { role: "runner", id: "runtime-router" }, idempotencyKey: "provider-health:auth",
      payload: { state: { providerId: "deepseek", status: "cooldown", consecutiveFailures: 1, updatedAt: 1, failureKind: "authentication", failureMessage: "Unauthorized runner token", cooldownUntil: Date.now() + 86_400_000 } },
    });
    assert.equal(f.manager.projection(spec.runId).runtime.providerHealth.deepseek?.status, "cooldown");

    assert.deepEqual(await f.manager.providerCredentialsChanged([{ runtimeId: "openai:other", providerId: "openai" }]), [], "a provider the Build does not use changes nothing");
    assert.equal(f.created.length, 1);

    assert.deepEqual(await f.manager.providerCredentialsChanged([{ runtimeId: "deepseek:flash", providerId: "deepseek" }]), [spec.runId]);
    assert.equal(f.created.length, 2, "the runtimes were rebuilt on the saved config");
    const projection = f.manager.projection(spec.runId);
    assert.equal(projection.runtime.providerHealth.deepseek?.status, "healthy");
    assert.equal(projection.status, "paused", "new credentials never resume the run");

    await f.manager.resume(spec.runId, "resume:1");
    assert.deepEqual(await f.manager.providerCredentialsChanged([{ runtimeId: "deepseek:flash", providerId: "deepseek" }]), [], "a running Build keeps its session");
    assert.equal(f.created.length, 2);
  } finally {
    await f.close();
  }
});

test("a rotated account peer token clears the paused Build's transport cooldown without rebuilding", async () => {
  const f = await fixture();
  try {
    const recordCooldown = (providerId: string, failureKind: "authentication" | "usage_limit", failureMessage: string) =>
      f.scheduler().append({
        runId: spec.runId, type: "provider.health_changed", occurredAt: "2026-10-25T00:00:03.000Z",
        actor: { role: "runner", id: "runtime-router" }, idempotencyKey: `provider-health:${providerId}`,
        payload: { state: { providerId, status: "cooldown", consecutiveFailures: 1, updatedAt: 1, failureKind, failureMessage, cooldownUntil: Date.now() + 86_400_000 } },
      });
    recordCooldown("deepseek", "authentication", "Unauthorized runner token");
    recordCooldown("openrouter", "usage_limit", "Usage limit reached");

    assert.deepEqual(await f.manager.providerCredentialsChanged([
      { runtimeId: "deepseek:flash", providerId: "deepseek", accountPeerTokenRotated: true },
      { runtimeId: "openrouter:mimo", providerId: "openrouter", accountPeerTokenRotated: true },
    ]), [spec.runId]);
    const projection = f.manager.projection(spec.runId);
    assert.equal(projection.status, "paused");
    assert.equal(projection.runtime.providerHealth.deepseek?.status, "healthy");
    assert.equal(projection.runtime.providerHealth.openrouter?.failureKind, "usage_limit");
    assert.equal(f.created.length, 1);
  } finally {
    await f.close();
  }
});

test("a crew the runner cannot construct is refused before anything changes", async () => {
  const f = await fixture({ refuseCrew: "openai:worker-b" });
  try {
    await assert.rejects(f.manager.changeCrew(spec.runId, newCrew, "crew:1"), /is not configured/);
    assert.deepEqual(f.specs.get(spec.runId).workerRuntimeIds, spec.workerRuntimeIds);
    assert.equal(f.manager.events(spec.runId).some((event) => event.type === "run.crew_changed"), false);
    assert.equal(f.created.length, 1);
  } finally {
    await f.close();
  }
});

test("resuming over a pending Architect handoff keeps the current Architect and closes the handoff", async () => {
  const f = await fixture();
  try {
    assert.equal(f.manager.projection(spec.runId).runtime.architect.handoff?.reason, "fetch failed");
    const resumed = await f.manager.resume(spec.runId, "resume:1");
    assert.equal(resumed.status, "running");
    assert.equal(resumed.runtime.architect.handoff, undefined);
    assert.equal(resumed.runtime.architect.runtimeId, "deepseek:flash");
    const kept = f.manager.events(spec.runId).find((event) => event.type === "architect.handoff_selected");
    assert.equal(kept?.actor.role, "user");
    assert.equal((kept?.payload as { runtimeId?: string }).runtimeId, "deepseek:flash");
  } finally {
    await f.close();
  }
});

test("the kernel accepts a crew change only from the owner of a paused run", async () => {
  const f = await fixture();
  try {
    const events = f.manager.events(spec.runId);
    const paused = rebuildSchedulerProjection(events);
    const payload = { architectRuntimeId: "openai:architect", workerRuntimeIds: ["openai:worker-a"], verifierRuntimeIds: ["openai:reviewer"] };
    const store = f.scheduler();
    assert.throws(
      () => store.append({ runId: spec.runId, type: "run.crew_changed", occurredAt: "2026-10-25T00:00:03.000Z", actor: { role: "architect", id: "architect" }, idempotencyKey: "crew:architect", payload }),
      /requires the user/,
    );
    assert.equal(paused.status, "paused");
    await f.manager.resume(spec.runId, "resume:1");
    assert.throws(
      () => store.append({ runId: spec.runId, type: "run.crew_changed", occurredAt: "2026-10-25T00:00:04.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "crew:running", payload }),
      /only while the run is paused/,
    );
  } finally {
    await f.close();
  }
});

const configured = (runtimeId: string, transport: RunnerProviderConfig["transport"] = "openai-compatible"): RunnerProviderConfig => {
  const [providerId, modelId] = runtimeId.split(":") as [string, string];
  return transport === "cli"
    ? { runtimeId, providerId, modelId, transport, secret: "", capabilities: ["*"], priority: 2, billingBasis: "account_not_metered" }
    : { runtimeId, providerId, modelId, transport, baseUrl: "http://127.0.0.1:9", secret: "unused", capabilities: ["code"], priority: 1 };
};
const crewConfigs = [
  ...["deepseek:flash", "openrouter:mimo", "openai:architect", "openai:worker-a", "openai:worker-b", "openai:reviewer"].map((id) => configured(id)),
  configured("claude-code:default", "cli"),
  configured("agy:default", "cli"),
];

test("CW4 a crew change that breaks a CLI rule is refused before the spec is saved", async () => {
  const f = await fixture({ configs: crewConfigs, saved: [{ ...spec, permissionProfile: "project" }] });
  try {
    // A CLI as the reviewer (and so a verifier), whatever the access level.
    await assert.rejects(
      f.manager.changeCrew(spec.runId, { ...newCrew, verifierRuntimeIds: ["openrouter:mimo", "agy:default"], reviewerRuntimeId: "agy:default" }, "crew:cli-reviewer"),
      (error: Error & { code?: string }) => error.code === "cli_runtime_role_refused",
    );
    // A CLI worker added to a Build under project access.
    await assert.rejects(
      f.manager.changeCrew(spec.runId, { ...newCrew, workerRuntimeIds: ["openai:worker-a", "claude-code:default"] }, "crew:cli-worker"),
      (error: Error & { code?: string }) => error.code === "cli_workers_require_full_access",
    );
    const saved = f.specs.get(spec.runId);
    assert.deepEqual(saved.workerRuntimeIds, spec.workerRuntimeIds, "the stored spec is unchanged");
    assert.equal(saved.reviewerRuntimeId, undefined);
    assert.equal(f.manager.events(spec.runId).some((event) => event.type === "run.crew_changed"), false);
    assert.equal(f.created.length, 1, "no runtime was rebuilt");
  } finally {
    await f.close();
  }
});

test("CW4 a spec saved before CW4 with a CLI verifier is a runtime_construction recovery failure, and startup goes on", async () => {
  const cliVerifier: NativeBuildSpec = {
    ...spec, runId: "run_cli_verifier", idempotencyKey: "build-spec:run_cli_verifier",
    workerRuntimeIds: ["deepseek:flash", "claude-code:default"], verifierRuntimeIds: ["deepseek:flash", "claude-code:default"],
  };
  const f = await fixture({ configs: crewConfigs, saved: [spec, cliVerifier] });
  try {
    const recovered = await f.manager.recover();
    assert.deepEqual(recovered.failures.map((failure) => [failure.runId, failure.stage]), [["run_cli_verifier", "runtime_construction"]]);
    assert.equal((recovered.failures[0]!.error as { code?: string }).code, "cli_runtime_role_refused");
    assert.deepEqual(f.created.map((created) => created.runId), [spec.runId], "the other Build recovered");
    assert.equal(f.manager.projection(spec.runId).runId, spec.runId);
  } finally {
    await f.close();
  }
});

test("providerCredentialsChanged waits for in-flight files() activity before closing the handle", async () => {
  const timeline: string[] = [];
  let releaseFiles!: () => void;
  let filesEntered!: () => void;
  const filesStarted = new Promise<void>((resolve) => { filesEntered = resolve; });
  const filesGate = new Promise<void>((resolve) => { releaseFiles = resolve; });

  const f = await fixture({
    onFiles: async () => {
      timeline.push("files:start");
      filesEntered();
      await filesGate;
      timeline.push("files:end");
      return {
        source: "integration",
        revision: "a".repeat(40),
        appliedToProject: false,
        omittedFileCount: 0,
        files: [],
      };
    },
    onClose: () => {
      timeline.push("handle:close");
    },
  });
  try {
    const filesPromise = f.manager.files(spec.runId);
    await filesStarted;

    // Trigger credential refresh while files() is still running (as happens on Runner reconnect).
    const refreshPromise = f.manager.providerCredentialsChanged([
      { runtimeId: "deepseek:flash", providerId: "deepseek" },
    ]);
    // Give microtasks a turn: handle.close() must NOT have fired yet.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(timeline, ["files:start"], "rebuildRuntime must wait for in-flight files() before closing the handle");

    // A concurrent resume() arriving during rebuild must wait and run on the newly rebuilt open handle.
    const resumePromise = f.manager.resume(spec.runId, "resume:after-refresh");
    releaseFiles();

    const [snapshot, refreshed, resumed] = await Promise.all([filesPromise, refreshPromise, resumePromise]);
    assert.equal(snapshot.revision, "a".repeat(40));
    assert.deepEqual(refreshed, [spec.runId]);
    assert.equal(resumed.status, "running");
    assert.deepEqual(timeline, ["files:start", "files:end", "handle:close"]);
    assert.equal(f.created.length, 2, "handle was cleanly rebuilt once files() settled");
  } finally {
    await f.close();
  }
});

test("providerCredentialsChanged keeps paused Build handle alive when a provider is disabled so owner can still switch crew", async () => {
  const mkConfig = (runtimeId: string, providerId: string, modelId: string): RunnerProviderConfig => ({
    runtimeId,
    providerId,
    modelId,
    transport: "openai-compatible",
    secret: "test-key",
    capabilities: ["code"],
    priority: 1,
  });
  const activeConfigs: RunnerProviderConfig[] = [
    mkConfig("deepseek:flash", "deepseek", "deepseek-flash"),
    mkConfig("openrouter:mimo", "openrouter", "mimo"),
    mkConfig("openai:gpt-6.2-sol", "openai", "gpt-6.2-sol"),
  ];
  let recoveringCalls = 0;
  let closedCount = 0;
  const root = mkdtempSync(join(tmpdir(), "aiboard-disabled-provider-"));
  const schedulerPath = join(root, "scheduler.sqlite");
  const evidenceStore = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const seed = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
  seed.append({ runId: spec.runId, type: "run.initialized", occurredAt: "2026-10-25T00:00:00.500Z", actor: { role: "runner", id: "build-runtime" }, idempotencyKey: "run-initialized", payload: { objective: spec.objective } });
  seed.append({ runId: spec.runId, type: "architect.runtime_assigned", occurredAt: "2026-10-25T00:00:01.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "architect:assigned", payload: { runtimeId: "deepseek:flash" } });
  seed.append({ runId: spec.runId, type: "run.paused", occurredAt: "2026-10-25T00:00:02.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "run-paused", payload: { reason: "paused" } });
  seed.close();
  const specs = new SqliteBuildSpecStore(join(root, "builds.sqlite"));
  specs.save(spec);
  const manager = new NativeBuildManager({
    specs,
    shouldAutoRun: () => true,
    validateCrewSpec: (next) => {
      selectRuntimeCandidates(activeConfigs, next);
    },
    createRuntime: async (current, opts) => {
      if (opts?.recovering) recoveringCalls += 1;
      const liveIds = new Set(activeConfigs.map((c) => c.runtimeId));
      const unavailable = [current.architectRuntimeId, ...current.workerRuntimeIds, ...current.verifierRuntimeIds]
        .filter((id) => !liveIds.has(id));
      if (unavailable.length > 0 && !opts?.recovering) {
        throw new Error(`Provider runtime ${unavailable[0]} is not configured.`);
      }
      const store = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
      const runtime = new BuildRuntime({
        runId: current.runId,
        initialObjective: current.objective,
        runPolicy: "finish",
        store,
        evidenceStore,
        workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
        architectDriver: { run: async () => undefined },
        integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "a".repeat(40) }) },
        maxConcurrency: current.maxConcurrency,
        workspaceFor: async () => "unused",
      });
      return {
        runtime,
        ...(unavailable.length > 0 ? { unavailableRuntimeIds: unavailable } : {}),
        usage: () => { throw new Error("unused"); },
        observability: async () => { throw new Error("unused"); },
        transcript: async () => ({ turns: [], cursor: 0 }),
        files: async () => { throw new Error("unused"); },
        compact: () => undefined,
        projectHandoff: async () => { throw new Error("unused"); },
        cleanup: () => undefined,
        close: () => { closedCount += 1; store.close(); },
      };
    },
  });
  try {
    // 1. Recover normally while deepseek:flash is enabled
    const rec1 = await manager.recover();
    assert.equal(rec1.failures.length, 0);
    assert.equal(recoveringCalls, 1);
    assert.equal(manager.projection(spec.runId).status, "paused");

    // 2. Owner disables deepseek:flash in Settings -> providerCredentialsChanged MUST NOT evict the paused Build!
    activeConfigs.splice(0, 1); // remove deepseek:flash
    const refreshed = await manager.providerCredentialsChanged([{ runtimeId: "deepseek:flash", providerId: "deepseek" }]);
    assert.deepEqual(refreshed, [], "disabled provider skips rebuild instead of evicting the paused Build");
    assert.equal(closedCount, 0, "existing paused handle must stay open and registered");
    assert.equal(manager.projection(spec.runId).status, "paused", "paused Build stays readable (no 404 eviction)");

    // 3. Owner switches crew to openai:gpt-6.2-sol -> succeeds cleanly and rebuilds handle
    const updated = await manager.changeCrew(
      spec.runId,
      {
        architectRuntimeId: "openai:gpt-6.2-sol",
        workerRuntimeIds: ["openai:gpt-6.2-sol"],
        verifierRuntimeIds: ["openai:gpt-6.2-sol"],
      },
      "crew:switch-to-openai",
    );
    assert.equal(updated.status, "paused");
    assert.equal(closedCount, 1, "handle rebuilt cleanly once valid new crew was saved");
    assert.equal(specs.get(spec.runId).architectRuntimeId, "openai:gpt-6.2-sol");
  } finally {
    await manager.close();
    evidenceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover() loads a paused Build with a disabled provider without auto-running so owner can switch crew after restart", async () => {
  const activeConfigs: RunnerProviderConfig[] = [
    {
      runtimeId: "openai:gpt-6.2-sol",
      providerId: "openai",
      modelId: "gpt-6.2-sol",
      transport: "openai-compatible",
      secret: "test-key",
      capabilities: ["code"],
      priority: 1,
    },
  ];
  let stepped = false;
  const root = mkdtempSync(join(tmpdir(), "aiboard-recover-disabled-"));
  const schedulerPath = join(root, "scheduler.sqlite");
  const evidenceStore = new SqliteEvidenceStore(join(root, "evidence.sqlite"));
  const seed = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
  seed.append({ runId: spec.runId, type: "run.initialized", occurredAt: "2026-10-25T00:00:00.500Z", actor: { role: "runner", id: "build-runtime" }, idempotencyKey: "run-initialized", payload: { objective: spec.objective } });
  seed.append({ runId: spec.runId, type: "architect.runtime_assigned", occurredAt: "2026-10-25T00:00:01.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "architect:assigned", payload: { runtimeId: "deepseek:flash" } });
  seed.append({ runId: spec.runId, type: "run.paused", occurredAt: "2026-10-25T00:00:02.000Z", actor: { role: "user", id: "local-user" }, idempotencyKey: "run-paused", payload: { reason: "paused" } });
  seed.close();
  const specs = new SqliteBuildSpecStore(join(root, "builds.sqlite"));
  specs.save(spec);
  const manager = new NativeBuildManager({
    specs,
    shouldAutoRun: () => true, // even if supervisor thought running, unavailable runtime must NOT auto-run
    validateCrewSpec: (next) => {
      selectRuntimeCandidates(activeConfigs, next);
    },
    createRuntime: async (current, opts) => {
      const liveIds = new Set(activeConfigs.map((c) => c.runtimeId));
      const unavailable = [current.architectRuntimeId, ...current.workerRuntimeIds, ...current.verifierRuntimeIds]
        .filter((id) => !liveIds.has(id));
      if (unavailable.length > 0 && !opts?.recovering) {
        throw new Error(`Provider runtime ${unavailable[0]} is not configured.`);
      }
      const store = new SqliteSchedulerStore(schedulerPath, { evidenceStore });
      const runtime = new BuildRuntime({
        runId: current.runId,
        initialObjective: current.objective,
        runPolicy: "finish",
        store,
        evidenceStore,
        workerDriver: { run: async () => { stepped = true; return { type: "paused", reason: "unused" }; } },
        architectDriver: { run: async () => { stepped = true; } },
        integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "a".repeat(40) }) },
        maxConcurrency: current.maxConcurrency,
        workspaceFor: async () => "unused",
      });
      return {
        runtime,
        ...(unavailable.length > 0 ? { unavailableRuntimeIds: unavailable } : {}),
        usage: () => { throw new Error("unused"); },
        observability: async () => { throw new Error("unused"); },
        transcript: async () => ({ turns: [], cursor: 0 }),
        files: async () => { throw new Error("unused"); },
        compact: () => undefined,
        projectHandoff: async () => { throw new Error("unused"); },
        cleanup: () => undefined,
        close: () => { store.close(); },
      };
    },
  });
  try {
    const rec = await manager.recover();
    assert.equal(rec.failures.length, 0);
    assert.equal(stepped, false, "recovered Build with unavailable runtime must NOT auto-run");
    assert.equal(manager.projection(spec.runId).status, "paused", "Build loads cleanly instead of 404");

    // Switching crew to disabled deepseek:flash is still strictly refused
    await assert.rejects(
      manager.changeCrew(
        spec.runId,
        {
          architectRuntimeId: "deepseek:flash",
          workerRuntimeIds: ["openai:gpt-6.2-sol"],
          verifierRuntimeIds: ["openai:gpt-6.2-sol"],
        },
        "crew:bad",
      ),
      /is not configured/,
    );

    // Switching crew to enabled openai:gpt-6.2-sol succeeds cleanly
    await manager.changeCrew(
      spec.runId,
      {
        architectRuntimeId: "openai:gpt-6.2-sol",
        workerRuntimeIds: ["openai:gpt-6.2-sol"],
        verifierRuntimeIds: ["openai:gpt-6.2-sol"],
      },
      "crew:ok",
    );
    assert.equal(specs.get(spec.runId).architectRuntimeId, "openai:gpt-6.2-sol");
  } finally {
    await manager.close();
    evidenceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-saving the same spec crew clears a pending Architect handoff and stale provider cooldown", async () => {
  const f = await fixture();
  try {
    const first = await f.manager.changeCrew(spec.runId, newCrew, "crew:initial");
    assert.deepEqual(first.runtime.architect, { runtimeId: "openai:architect" });

    // Simulate OpenAI hitting usage_limit cooldown and an Architect handoff switching to a failing fallback.
    f.scheduler().append({
      runId: spec.runId,
      type: "provider.health_changed",
      occurredAt: "2026-10-25T00:05:00.000Z",
      actor: { role: "runner", id: "runtime-router" },
      idempotencyKey: "health:openai-cooldown",
      payload: {
        state: {
          providerId: "openai",
          status: "cooldown",
          consecutiveFailures: 1,
          updatedAt: Date.parse("2026-10-25T00:05:00.000Z"),
          failureKind: "usage_limit",
          failureMessage: "You have no credits remaining.",
          cooldownUntil: Date.parse("2026-10-26T00:05:00.000Z"),
        },
      },
    });
    f.scheduler().append({
      runId: spec.runId,
      type: "architect.handoff_required",
      occurredAt: "2026-10-25T00:05:01.000Z",
      actor: { role: "runner", id: "runtime-router" },
      idempotencyKey: "handoff:req:1",
      payload: {
        reason: "Unauthorized runner token",
        requiredCapabilities: ["code"],
        candidateRuntimeIds: ["openrouter:mimo"],
      },
    });
    assert.ok(f.manager.projection(spec.runId).runtime.architect.handoff);
    assert.equal(f.manager.projection(spec.runId).runtime.providerHealth.openai?.status, "cooldown");

    // Re-saving the exact same spec crew (openai:architect) after topping up credits must NOT no-op:
    // it closes the pending Architect handoff, clears openai's stale cooldown, and rebuilds the paused runtime.
    const recovered = await f.manager.changeCrew(spec.runId, newCrew, "crew:recover-openai");
    assert.equal(recovered.status, "paused");
    assert.equal(recovered.runtime.architect.handoff, undefined);
    assert.deepEqual(recovered.runtime.architect, { runtimeId: "openai:architect" });
    assert.equal(recovered.runtime.providerHealth.openai?.status, "healthy");
    assert.equal(f.created.length, 3, "the paused runtime was rebuilt");
  } finally {
    await f.close();
  }
});
