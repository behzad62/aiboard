import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveAiboardHome } from "../src/aiboard-home-paths.js";
import { applyHomeBatch, readAiboardHome } from "../src/aiboard-home-store.js";
import { CachedHomeReader } from "../src/home-reader.js";
import { ControlServer } from "../src/control-server.js";
import { catalogVersion } from "../src/generated/model-catalog.js";
import { HomeBackedProviderConfigStore } from "../src/home-provider-configs.js";
import { LOCAL_ENDPOINT_PLACEHOLDER_SECRET } from "../src/home-runtime.js";
import { ModelProxy } from "../src/model-proxy.js";
import { publishLiveModelOutput } from "../src/live-model-output.js";
import { NativeBuildRuntimeInitializationError } from "../src/native-build-factory.js";
import { BuildCrewChangeConflictError } from "../src/native-build-manager.js";
import { BuildRuntimeRegistry, type BuildControlPlane } from "../src/build-runtime-registry.js";
import { BuildRuntime } from "../src/build-runtime.js";
import type { NativeBuildSpec } from "../src/build-spec.js";
import { HOME_SECRET_PLACEHOLDER, validateProviderConfigs, type RunnerProviderConfig } from "../src/provider-config-store.js";
import type { GitPreflightResult } from "../src/git-preflight.js";
import { RunSupervisor } from "../src/run-supervisor.js";
import { SqlitePermissionStore } from "../src/permission-store.js";
import { SqliteEventStore } from "../src/sqlite-event-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";

const token = "test-control-token";
const gitReady: GitPreflightResult = {
  available: true,
  version: "2.45.1.windows.1",
  code: "git_ready",
  reason: null,
};
const bootstrapRun = async () => ({
  baselineRevision: "a".repeat(40),
  baselineRef: "refs/aiboard/runs/test/baseline",
});

function authorized(init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function createSteeringControlFixture(
  directory: string,
  decorateBuilds?: (builds: BuildControlPlane) => BuildControlPlane,
) {
  const scheduler = new SqliteSchedulerStore(join(directory, "scheduler.sqlite"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const runtime = new BuildRuntime({
    runId: "run-steering",
    initialObjective: "Build exactly this application.\n",
    store: scheduler,
    workerDriver: { run: async () => ({ type: "paused" as const, reason: "unused" }) },
    architectDriver: { run: async () => undefined },
    integrationDriver: {
      integrate: async () => ({ status: "integrated" as const, integrationRevision: "unused" }),
    },
    maxConcurrency: 1,
    workspaceFor: async () => "C:/unused",
    clock: () => "2026-08-27T00:00:00.000Z",
  });
  const registry = new BuildRuntimeRegistry();
  registry.register(runtime);
  const server = new ControlServer({
    supervisor,
    token,
    bootstrapRun,
    builds: decorateBuilds?.(registry) ?? registry,
  });
  const address = await server.start(0);
  return {
    scheduler,
    server,
    url: `${address.url}/v2/runs/run-steering/build/user-guidance`,
    async close() {
      await server.close();
      scheduler.close();
      supervisor.close();
    },
  };
}

function durableGuidanceBody(
  guidanceId: string,
  text: string,
  idempotencyKey: string,
) {
  return { guidanceId, text, idempotencyKey };
}

test("control API authenticates every route and drives durable lifecycle", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-api-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite")),
    { clock: () => "2026-07-11T00:00:00.000Z" }
  );
  let preflightCalls = 0;
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => {
      preflightCalls += 1;
      return gitReady;
    },
    bootstrapRun,
    heartbeatMs: 50,
  });

  try {
    const address = await server.start(0);
    const base = address.url;
    const preflight = await fetch(`${base}/v2/health`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "http://localhost:3000"
    );
    const hostilePreflight = await fetch(`${base}/v2/health`, {
      method: "OPTIONS",
      headers: { Origin: "https://hostile.example" },
    });
    assert.equal(hostilePreflight.status, 403);
    assert.equal((await json(hostilePreflight)).code, "origin_not_allowed");
    assert.equal((await fetch(`${base}/v2/runs`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/v2/runs`, {
          headers: { Authorization: "Bearer wrong" },
        })
      ).status,
      401
    );

    const create = await fetch(
      `${base}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_1",
          projectPath: join(directory, "project"),
          permissionProfile: "project",
          idempotencyKey: "create:run_1",
        }),
      })
    );
    assert.equal(create.status, 201);
    assert.equal(preflightCalls, 1);
    assert.equal((await json(create)).state, "created");

    const started = await fetch(
      `${base}/v2/runs/run_1/commands`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          command: "start",
          idempotencyKey: "start:run_1",
        }),
      })
    );
    assert.equal(started.status, 200);
    assert.equal((await json(started)).state, "running");

    const projection = await fetch(
      `${base}/v2/runs/run_1`,
      authorized()
    );
    assert.equal(projection.status, 200);
    assert.equal((await json(projection)).lastSequence, 3);

    const events = await fetch(
      `${base}/v2/runs/run_1/events?after=0`,
      authorized()
    );
    const history = (await events.json()) as Array<{ sequence: number }>;
    assert.deepEqual(
      history.map((event) => event.sequence),
      [1, 2, 3]
    );
    assert.equal(events.headers.get("cache-control"), "no-store");
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("control API stores provider credentials without returning secrets and provisions native Builds", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-native-build-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite")),
    { clock: () => "2026-07-11T00:00:00.000Z" }
  );
  let configs: RunnerProviderConfig[] = [];
  const created: NativeBuildSpec[] = [];
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun,
    providerConfigs: {
      load: () => configs.map((config) => ({ ...config })),
      save: (next) => {
        configs = next.map((config) => ({ ...config, capabilities: [...config.capabilities] }));
      },
      close: () => undefined,
    },
    buildProvisioner: {
      create: async (spec) => {
        created.push(spec);
        return {} as never;
      },
      listSpecs: () => created,
    },
  });
  try {
    const { url } = await server.start(0);
    const configured = await fetch(
      `${url}/v2/provider-configs`,
      authorized({
        method: "PUT",
        body: JSON.stringify({
          configs: [{
            runtimeId: "chatgpt:gpt-5.5",
            providerId: "chatgpt",
            modelId: "gpt-5.5",
            transport: "account-runner",
            baseUrl: "http://127.0.0.1:9911",
            secret: "provider-secret",
            runnerToken: "runner-secret",
            capabilities: ["code"],
            priority: 1,
          }],
        }),
      })
    );
    assert.equal(configured.status, 200);
    const listed = await json(await fetch(`${url}/v2/provider-configs`, authorized()));
    assert.equal(JSON.stringify(listed).includes("provider-secret"), false);
    assert.equal(JSON.stringify(listed).includes("runner-secret"), false);
    const secondTab = await fetch(
      `${url}/v2/provider-configs`,
      authorized({
        method: "PUT",
        body: JSON.stringify({
          configs: [{
            runtimeId: "anthropic:claude-code",
            providerId: "anthropic",
            modelId: "claude-code",
            transport: "anthropic",
            secret: "second-provider-secret",
            capabilities: ["code"],
            priority: 2,
          }],
        }),
      })
    );
    assert.equal(secondTab.status, 200);
    assert.deepEqual(
      configs.map((config) => config.runtimeId).sort(),
      ["anthropic:claude-code", "chatgpt:gpt-5.5"],
      "a second tab upserts its runtime without deleting the first run's recovery credentials"
    );
    assert.equal(configs.find((config) => config.runtimeId === "chatgpt:gpt-5.5")?.secret, "provider-secret");

    const create = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_native",
          projectPath: join(directory, "project"),
          permissionProfile: "full",
          idempotencyKey: "create:run_native",
          build: {
            projectId: "project_native",
            objective: "Build the requested feature.",
            architectRuntimeId: "chatgpt:gpt-5.5",
            workerRuntimeIds: ["chatgpt:gpt-5.5"],
            verifierRuntimeIds: ["anthropic:claude-code"],
            alwaysRequireIndependentVerifier: false,
            maxConcurrency: 2,
            runPolicy: "finish",
            budgetLimits: {},
          },
        }),
      })
    );
    assert.equal(create.status, 201);
    assert.equal(created.length, 1);
    assert.deepEqual(created[0], {
      version: 2,
      runId: "run_native",
      projectId: "project_native",
      objective: "Build the requested feature.",
      architectRuntimeId: "chatgpt:gpt-5.5",
      workerRuntimeIds: ["chatgpt:gpt-5.5"],
      verifierRuntimeIds: ["anthropic:claude-code"],
      alwaysRequireIndependentVerifier: false,
      maxConcurrency: 2,
      permissionProfile: "full",
      runPolicy: "finish",
      budgetLimits: {},
      createdAt: "2026-07-11T00:00:00.000Z",
      idempotencyKey: "build:create:run_native",
    });

    const createBudgeted = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_budgeted",
          projectPath: join(directory, "project"),
          permissionProfile: "guarded",
          idempotencyKey: "create:run_budgeted",
          build: {
            projectId: "project_native",
            objective: "Build within the selected window.",
            architectRuntimeId: "chatgpt:gpt-5.5",
            workerRuntimeIds: ["chatgpt:gpt-5.5"],
            verifierRuntimeIds: ["chatgpt:gpt-5.5"],
            alwaysRequireIndependentVerifier: true,
            maxConcurrency: 1,
            runPolicy: "budgeted",
            budgetLimits: {
              maxEstimatedCostMicros: 2_750_000,
              maxActiveMs: 2_700_000,
            },
          },
        }),
      })
    );
    assert.equal(createBudgeted.status, 201);
    assert.deepEqual(created[1], {
      version: 2,
      runId: "run_budgeted",
      projectId: "project_native",
      objective: "Build within the selected window.",
      architectRuntimeId: "chatgpt:gpt-5.5",
      workerRuntimeIds: ["chatgpt:gpt-5.5"],
      verifierRuntimeIds: ["chatgpt:gpt-5.5"],
      alwaysRequireIndependentVerifier: true,
      maxConcurrency: 1,
      permissionProfile: "guarded",
      runPolicy: "budgeted",
      budgetLimits: {
        maxEstimatedCostMicros: 2_750_000,
        maxActiveMs: 2_700_000,
      },
      createdAt: "2026-07-11T00:00:00.000Z",
      idempotencyKey: "build:create:run_budgeted",
    });

    const createPlanOnly = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_plan_only",
          projectPath: join(directory, "project"),
          permissionProfile: "guarded",
          idempotencyKey: "create:run_plan_only",
          build: {
            projectId: "project_native",
            objective: "Plan without implementation.",
            architectRuntimeId: "chatgpt:gpt-5.5",
            workerRuntimeIds: ["chatgpt:gpt-5.5"],
            verifierRuntimeIds: ["chatgpt:gpt-5.5"],
            alwaysRequireIndependentVerifier: false,
            maxConcurrency: 1,
            runPolicy: "plan_only",
            budgetLimits: {},
          },
        }),
      })
    );
    assert.equal(createPlanOnly.status, 201);
    assert.deepEqual(created[2], {
      version: 2,
      runId: "run_plan_only",
      projectId: "project_native",
      objective: "Plan without implementation.",
      architectRuntimeId: "chatgpt:gpt-5.5",
      workerRuntimeIds: ["chatgpt:gpt-5.5"],
      verifierRuntimeIds: ["chatgpt:gpt-5.5"],
      alwaysRequireIndependentVerifier: false,
      maxConcurrency: 1,
      permissionProfile: "guarded",
      runPolicy: "plan_only",
      budgetLimits: {},
      createdAt: "2026-07-11T00:00:00.000Z",
      idempotencyKey: "build:create:run_plan_only",
    });

    const invalidBuilds = [
      {
        runId: "run_invalid_policy",
        runPolicy: "unbounded",
        budgetLimits: {},
      },
      {
        runId: "run_finish_with_ceiling",
        runPolicy: "finish",
        budgetLimits: { maxActiveMs: 60_000 },
      },
      {
        runId: "run_plan_with_ceiling",
        runPolicy: "plan_only",
        budgetLimits: { maxEstimatedCostMicros: 1_000_000 },
      },
      {
        runId: "run_budgeted_empty",
        runPolicy: "budgeted",
        budgetLimits: {},
      },
      {
        runId: "run_budgeted_call_token_only",
        runPolicy: "budgeted",
        budgetLimits: { maxModelCalls: 10, maxInputTokens: 1_000 },
      },
    ];
    for (const invalid of invalidBuilds) {
      const response = await fetch(
        `${url}/v2/runs`,
        authorized({
          method: "POST",
          body: JSON.stringify({
            runId: invalid.runId,
            projectPath: join(directory, "project"),
            permissionProfile: "guarded",
            idempotencyKey: `create:${invalid.runId}`,
            build: {
              projectId: "project_native",
              objective: "Reject an invalid policy and limit combination.",
              architectRuntimeId: "chatgpt:gpt-5.5",
              workerRuntimeIds: ["chatgpt:gpt-5.5"],
              verifierRuntimeIds: ["chatgpt:gpt-5.5"],
              alwaysRequireIndependentVerifier: false,
              maxConcurrency: 1,
              runPolicy: invalid.runPolicy,
              budgetLimits: invalid.budgetLimits,
            },
          }),
        })
      );
      assert.equal(response.status, 400, invalid.runId);
      assert.throws(
        () => supervisor.getRun(invalid.runId),
        new RegExp(`Unknown run ${invalid.runId}`)
      );
    }
    for (const [suffix, verifierRuntimeIds] of [
      ["empty", []],
      ["blank", [" "]],
      ["duplicate", ["chatgpt:gpt-5.5", "chatgpt:gpt-5.5"]],
    ] as const) {
      const invalidRunId = `run_invalid_verifiers_${suffix}`;
      const response = await fetch(
        `${url}/v2/runs`,
        authorized({
          method: "POST",
          body: JSON.stringify({
            runId: invalidRunId,
            projectPath: join(directory, "project"),
            permissionProfile: "guarded",
            idempotencyKey: `create:${invalidRunId}`,
            build: {
              projectId: "project_native",
              objective: "Reject malformed verifier candidates.",
              architectRuntimeId: "chatgpt:gpt-5.5",
              workerRuntimeIds: ["chatgpt:gpt-5.5"],
              verifierRuntimeIds,
              maxConcurrency: 1,
              runPolicy: "finish",
              budgetLimits: {},
            },
          }),
        })
      );
      assert.equal(response.status, 400, suffix);
      assert.throws(() => supervisor.getRun(invalidRunId), /Unknown run/);
    }
    assert.equal(created.length, 3);
    const references = await json(await fetch(
      `${url}/v2/builds?projectId=project_native`,
      authorized()
    ));
    assert.deepEqual(references, {
      builds: [
        {
          runId: "run_native",
          projectId: "project_native",
          quarantinedForOwnerRecovery: false,
          state: "created",
          createdAt: "2026-07-11T00:00:00.000Z",
          updatedAt: "2026-07-11T00:00:00.000Z",
        },
        {
          runId: "run_budgeted",
          projectId: "project_native",
          quarantinedForOwnerRecovery: false,
          state: "created",
          createdAt: "2026-07-11T00:00:00.000Z",
          updatedAt: "2026-07-11T00:00:00.000Z",
        },
        {
          runId: "run_plan_only",
          projectId: "project_native",
          quarantinedForOwnerRecovery: false,
          state: "created",
          createdAt: "2026-07-11T00:00:00.000Z",
          updatedAt: "2026-07-11T00:00:00.000Z",
        },
      ],
    });
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("control API lists and decides durable permission requests", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-permissions-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite"))
  );
  const permissions = new SqlitePermissionStore(join(directory, "permissions.sqlite"));
  const server = new ControlServer({
    supervisor,
    token,
    bootstrapRun,
    permissions,
  });
  try {
    const waiting = permissions.request({
      requestId: "perm_control",
      runId: "run_control",
      sessionId: "session_control",
      callId: "call_control",
      toolName: "deploy.release",
      actor: { role: "worker", id: "worker_1" },
      permissionProfile: "project",
      access: { capability: "deploy.release", external: true },
      outsideWorkspace: false,
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    const { url } = await server.start(0);
    const listed = await json(await fetch(
      `${url}/v2/permissions?runId=run_control`,
      authorized()
    ));
    assert.equal((listed.permissions as Array<{ status: string }>)[0].status, "pending");
    const decided = await json(await fetch(
      `${url}/v2/permissions/perm_control`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          decision: "approved",
          idempotencyKey: "approve:perm_control",
        }),
      })
    ));
    assert.equal(decided.status, "approved");
    assert.equal(await waiting, true);
  } finally {
    await server.close();
    permissions.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("run creation stops before persistence when Git is unavailable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-git-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite"))
  );
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => ({
      available: false,
      version: null,
      code: "git_missing",
      reason: "Git is required for Build V2.",
    }),
    bootstrapRun,
  });

  try {
    const { url } = await server.start(0);
    const response = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_blocked",
          projectPath: directory,
          permissionProfile: "project",
          idempotencyKey: "create:run_blocked",
        }),
      })
    );
    assert.equal(response.status, 412);
    assert.equal((await json(response)).code, "git_missing");
    assert.deepEqual(supervisor.listRuns(), []);
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Native Build initialization failure is reported with its bounded cause instead of a generic internal error", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-build-init-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const cause = "Native Build integration_workspace initialization failed: git worktree add failed with exit code 128: error: unable to create file deep.json: Filename too long.";
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun: async () => ({ baselineRevision: "a".repeat(40), baselineRef: "refs/aiboard/runs/run_init/baseline" }),
    buildProvisioner: {
      create: async () => { throw new NativeBuildRuntimeInitializationError("integration_workspace", cause); },
      listSpecs: () => [],
    },
  });
  const logged: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    const { url } = await server.start(0);
    const response = await fetch(`${url}/v2/runs`, authorized({
      method: "POST",
      body: JSON.stringify({
        runId: "run_init", projectPath: directory, permissionProfile: "full", idempotencyKey: "create:run_init",
        build: {
          projectId: "project", objective: "objective", architectRuntimeId: "a:architect",
          workerRuntimeIds: ["w:worker"], verifierRuntimeIds: ["a:architect", "w:worker"],
          alwaysRequireIndependentVerifier: false, maxConcurrency: 1, runPolicy: "finish", budgetLimits: {},
        },
      }),
    }));
    assert.equal(response.status, 500);
    const body = await json(response);
    assert.equal(body.code, "build_initialization_failed");
    assert.match(String(body.error), /Filename too long/);
    assert.equal(logged.length, 1);
    assert.match(String(logged[0]![0]), /POST \/v2\/runs -> 500 build_initialization_failed: .*Filename too long/);
  } finally {
    console.error = originalError;
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Git bootstrap failure becomes a durable failed run before model work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-bootstrap-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite"))
  );
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun: async () => {
      throw new Error("baseline capture failed");
    },
  });
  try {
    const { url } = await server.start(0);
    const response = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runId: "run_failed",
          projectPath: directory,
          permissionProfile: "project",
          idempotencyKey: "create:run_failed",
        }),
      })
    );
    assert.equal(response.status, 500);
    assert.equal(supervisor.getRun("run_failed").state, "failed");
    assert.match(supervisor.getRun("run_failed").stopReason ?? "", /baseline capture/);
    assert.deepEqual(
      supervisor.events("run_failed").map((event) => event.type),
      ["run.created", "run.failed"]
    );
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("terminal historical Build reads expose durable provenance through every GET endpoint and audit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-historical-build-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const runId = "run_historical";
  supervisor.createRun({
    runId,
    projectPath: directory,
    permissionProfile: "project",
    idempotencyKey: "create",
  });
  supervisor.captureBaseline(runId, "baseline", "a".repeat(40), "refs/aiboard/baseline");
  supervisor.start(runId, "start");
  supervisor.requestStop(runId, "stop-request", "Historical restart.");
  supervisor.confirmStopped(runId, "stopped", "Historical restart.");
  const projection = {
    runId,
    initialObjective: "Historical endpoint coverage.",
    runPolicy: "finish" as const,
    status: "stopped" as const,
    planRevision: 0,
    tasks: {},
    guidance: {},
    userGuidance: {},
    userGuidanceVersion: 0,
    architectQuestions: {},
    architectQuestionVersion: 0,
    reviews: {},
    runtime: { providerHealth: {}, workerAssignments: {}, architect: {} },
    lastSequence: 0,
  };
  const usage = {
    scopeId: runId,
    reservations: {},
    activeSegments: {},
    effective: {
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostMicros: 0,
      activeMs: 0,
      artifactBytes: 0,
    },
    lifetime: {
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostMicros: 0,
      activeMs: 0,
      artifactBytes: 0,
    },
    window: { index: 1 },
    lastSequence: 0,
    attributedModelReservationCount: 0,
    models: [],
    historicalProvenance: "unavailable" as const,
  };
  const historical = {
    terminalState: "stopped" as const,
    provenance: {
      usage: "unavailable" as const,
      transcript: "legacy_replay" as const,
      evidence: "legacy_replay" as const,
      memories: "unavailable" as const,
      skills: "durable" as const,
      processes: "durable" as const,
      capabilities: "durable" as const,
      events: "durable" as const,
      files: "unavailable" as const,
    },
  };
  const builds = {
    projection: (requestedRunId: string) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return projection;
    },
    usage: (requestedRunId: string) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return usage;
    },
    observability: async (requestedRunId: string) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return {
        runId,
        budget: usage,
        toolCallCount: 0,
        agents: [],
        tools: [],
        evidence: [],
        memories: [],
        skills: [],
        processes: [],
        providers: [],
        events: [],
        git: { integrationBranch: "", integrationRevision: "", commits: [] },
        historical,
        contextManifestCount: 0,
      };
    },
    transcript: async (requestedRunId: string, afterSequence = 0) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return { turns: [], cursor: afterSequence, historicalProvenance: "legacy_replay" as const };
    },
    files: async (requestedRunId: string) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return {
        source: "integration" as const,
        revision: "",
        appliedToProject: false,
        omittedFileCount: 0,
        files: [],
        historicalProvenance: "unavailable" as const,
      };
    },
    events: (requestedRunId: string) => {
      if (requestedRunId !== runId) throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return [];
    },
  } as unknown as BuildControlPlane;
  const server = new ControlServer({ supervisor, token, bootstrapRun, builds });
  try {
    const { url } = await server.start(0);
    for (const endpoint of ["", "/transcript", "/files", "/usage", "/observability", "/audit"]) {
      const response = await fetch(`${url}/v2/runs/${runId}/build${endpoint}`, authorized());
      assert.equal(response.status, 200, endpoint || "/build");
      const body = await json(response);
      if (endpoint === "/audit") {
        assert.equal((body.run as { state: string }).state, "stopped");
        assert.equal((body.build as { status: string }).status, "stopped");
        assert.deepEqual(
          (body.observability as { historical: unknown }).historical,
          historical,
        );
      }
    }
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native Build projections and pump controls are runner-owned API routes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-build-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite"))
  );
  supervisor.createRun({
    runId: "run_1",
    projectPath: directory,
    permissionProfile: "project",
    idempotencyKey: "create:run_1",
  });
  supervisor.captureBaseline(
    "run_1",
    "baseline:run_1",
    "b".repeat(40),
    "refs/aiboard/runs/run_1/baseline"
  );
  supervisor.start("run_1", "start:run_1");
  let steps = 0;
  const projection = {
    runId: "run_1",
    status: "running" as const,
    planRevision: 1,
    tasks: {
      task_a: {
        id: "task_a",
        objective: "Implement A",
        dependencies: [],
        status: "planned" as const,
        requiredCapabilities: ["code"],
        acceptanceCriteria: [{ id: "behavior", text: "The behavior works." }],
        acceptanceCriteriaVersion: 1,
        attempt: 0,
      },
    },
    guidance: {},
    reviews: {},
    runtime: { providerHealth: {}, workerAssignments: {}, architect: {} },
    lastSequence: 1,
  };
  let projectHandoffChoice = "";
  let verifierRuntimeChoice = "";
  let benchmarkContinuations = 0;
  let buildStatus: "running" | "paused" = "running";
  const builds = {
    projection: () => ({ ...projection, status: buildStatus }),
    events: () => [],
    transcript: (runId: string, afterSequence = 0) => {
      if (runId !== "run_1") throw new Error(`Unknown build runtime ${runId}.`);
      return {
        turns: afterSequence < 8
          ? [{
            id: "architect:run_1:message_1",
            sessionId: "architect:run_1",
            actor: { role: "architect", id: "architect_1" },
            sequence: 8,
            occurredAt: "2026-07-12T00:00:00.000Z",
            text: "The implementation is ready for review.",
            }]
          : [],
        cursor: 8,
      };
    },
    files: async (runId: string) => {
      if (runId !== "run_1") throw new Error(`Unknown build runtime ${runId}.`);
      return {
        source: "integration" as const,
        revision: "c".repeat(40),
        appliedToProject: false,
        omittedFileCount: 1,
        files: [{ path: "src/index.ts", content: "export {};\n" }],
      };
    },
    usage: () => ({
      scopeId: "run_1",
      reservations: {},
      activeSegments: {},
      models: [{
        runtimeId: "openai:gpt-code",
        providerId: "openai",
        modelId: "gpt-code",
        roles: ["architect", "worker"],
        status: "healthy",
        calls: 9,
        inputTokens: 12_000,
        cachedInputTokens: 2_000,
        cacheWriteInputTokens: 500,
        outputTokens: 3_000,
        totalTokens: 15_000,
        estimatedCostMicros: 125_000,
        costBasis: "api_estimate",
        usageQuality: "mixed",
        lastUsedAt: "2026-07-13T00:00:00.000Z",
      }],
      effective: {
        modelCalls: 9,
        toolCalls: 27,
        inputTokens: 12_000,
        outputTokens: 3_000,
        estimatedCostMicros: 125_000,
        activeMs: 45_000,
        artifactBytes: 1_024,
      },
      lastSequence: 42,
    }),
    observability: async () => ({
      runId: "run_1",
      toolCallCount: 1,
      budget: {
        scopeId: "run_1",
        reservations: {},
        activeSegments: {},
        effective: {
          modelCalls: 9,
          toolCalls: 27,
          inputTokens: 12_000,
          outputTokens: 3_000,
          estimatedCostMicros: 125_000,
          activeMs: 45_000,
          artifactBytes: 1_024,
        },
        lastSequence: 42,
      },
      agents: [{
        sessionId: "worker:run_1:task_a:1",
        actor: { role: "worker", id: "worker_task_a_1" },
        status: "submitted",
        turns: 4,
        changeSetId: "changeset_1",
        lastSequence: 8,
      }],
      tools: [{
        sequence: 1,
        sessionId: "worker:run_1:task_a:1",
        callId: "read_1",
        toolName: "fs.read",
        status: "completed",
        occurredAt: "2026-07-12T00:00:00.000Z",
        isError: false,
      }],
      evidence: [],
      memories: [],
      skills: [],
      processes: [],
      providers: [],
      events: [],
      git: { integrationBranch: "", integrationRevision: "", commits: [] },
      contextManifestCount: 0,
      finalVerification: {
        canonicalRevision: "revision_final",
        history: [],
        current: {
          generationId: "generation-1", taskId: "verify-1", targetRevision: "revision_final", revisionStatus: "current",
          categories: ["build", "tests", "runtime_smoke", "browser"].map((category) => ({ category, applicability: "required", status: "pending", evidenceIds: [], issues: [] })),
          submission: { status: "pending" }, cleanup: { status: "pending", diagnosticsAvailable: false }, review: { status: "pending" }, repairs: [],
        },
      },
    }),
    contextManifests: (requestedRunId: string) => {
      if (requestedRunId !== "run_1") throw new Error(`Unknown build runtime ${requestedRunId}.`);
      return [{
        manifestId: "manifest-worker-1",
        runId: "run_1",
        sessionId: "worker:run_1:task_a:1",
        actor: { role: "worker" as const, id: "worker_task_a_1" },
        role: "worker" as const,
        purpose: "worker:task",
        taskId: "task_a",
        attempt: 1,
        limits: { maxBytes: 1024, maxEstimatedTokens: 256 },
        packDigest: "d".repeat(64),
        byteLength: 12,
        estimatedTokens: 3,
        sections: [],
        omissions: [],
        recordedAt: "2026-07-12T00:00:00.000Z",
      }];
    },
    step: async () => {
      steps += 1;
      return { status: "progressed", action: "workers_advanced" };
    },
    runUntilBlocked: async (_runId: string, maxSteps?: number) => ({
      status: "idle",
      action: `max:${maxSteps ?? 100}`,
    }),
    activate: () => undefined,
    pause: () => {
      buildStatus = "paused";
      return { ...projection, status: buildStatus };
    },
    resume: () => {
      buildStatus = "running";
      return { ...projection, status: buildStatus };
    },
    continue: () => {
      benchmarkContinuations += 1;
      buildStatus = "running";
      return { ...projection, status: buildStatus };
    },
    selectArchitectHandoff: () => projection,
    selectVerifierRuntime: async (_runId: string, runtimeId: string) => {
      verifierRuntimeChoice = runtimeId;
      return projection;
    },
    extendRepairCycles: async () => projection,
    selectProjectHandoff: async (_runId: string, choice: "keep_integration_branch" | "apply_to_project") => {
      projectHandoffChoice = choice;
      return {
        ...projection,
        status: "completed",
        projectHandoff: {
          status: "selected",
          summary: "Done",
          options: ["keep_integration_branch", "apply_to_project"],
          choice,
          integrationRevision: "revision_final",
          integrationBranch: "aiboard/run/integration",
          appliedToProject: choice === "apply_to_project",
        },
      };
    },
  } as unknown as BuildControlPlane;
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun,
    builds,
  });
  try {
    const { url } = await server.start(0);
    const build = await fetch(`${url}/v2/runs/run_1/build`, authorized());
    assert.equal(build.status, 200);
    assert.equal((await json(build)).planRevision, 1);

    const usage = await fetch(
      `${url}/v2/runs/run_1/build/usage`,
      authorized()
    );
    assert.equal(usage.status, 200);
    const usageBody = await json(usage);
    assert.deepEqual(usageBody.effective, {
      modelCalls: 9,
      toolCalls: 27,
      inputTokens: 12_000,
      outputTokens: 3_000,
      estimatedCostMicros: 125_000,
      activeMs: 45_000,
      artifactBytes: 1_024,
    });
    assert.deepEqual(usageBody.models, [{
      runtimeId: "openai:gpt-code",
      providerId: "openai",
      modelId: "gpt-code",
      roles: ["architect", "worker"],
      status: "healthy",
      calls: 9,
      inputTokens: 12_000,
      cachedInputTokens: 2_000,
      cacheWriteInputTokens: 500,
      outputTokens: 3_000,
      totalTokens: 15_000,
      estimatedCostMicros: 125_000,
      costBasis: "api_estimate",
      usageQuality: "mixed",
      lastUsedAt: "2026-07-13T00:00:00.000Z",
    }]);

    const observability = await fetch(
      `${url}/v2/runs/run_1/build/observability`,
      authorized()
    );
    assert.equal(observability.status, 200);
    const observed = await json(observability);
    assert.equal((observed.agents as unknown[]).length, 1);
    assert.equal((observed.tools as unknown[]).length, 1);
    assert.equal((observed.finalVerification as { current: { generationId: string } }).current.generationId, "generation-1");

    const completeTranscript = await fetch(
      `${url}/v2/runs/run_1/build/transcript`,
      authorized()
    );
    assert.equal(completeTranscript.status, 200);
    assert.deepEqual(await completeTranscript.json(), {
      turns: [{
        id: "architect:run_1:message_1",
        sessionId: "architect:run_1",
        actor: { role: "architect", id: "architect_1" },
        sequence: 8,
        occurredAt: "2026-07-12T00:00:00.000Z",
        text: "The implementation is ready for review.",
      }],
      cursor: 8,
    });
    assert.deepEqual(
      await (await fetch(
        `${url}/v2/runs/run_1/build/transcript?after=8`,
        authorized()
      )).json(),
      { turns: [], cursor: 8 }
    );
    for (const after of ["-1", "1.5", "not-a-number", "1&after=2"]) {
      const invalid = await fetch(
        `${url}/v2/runs/run_1/build/transcript?after=${after}`,
        authorized()
      );
      assert.equal(invalid.status, 400, after);
      assert.equal((await json(invalid)).code, "invalid_after", after);
    }

    const files = await fetch(
      `${url}/v2/runs/run_1/build/files`,
      authorized()
    );
    assert.equal(files.status, 200);
    assert.deepEqual(await files.json(), {
      source: "integration",
      revision: "c".repeat(40),
      appliedToProject: false,
      omittedFileCount: 1,
      files: [{ path: "src/index.ts", content: "export {};\n" }],
    });
    for (const endpoint of ["transcript", "files"]) {
      const missing = await fetch(
        `${url}/v2/runs/missing/build/${endpoint}`,
        authorized()
      );
      assert.equal(missing.status, 404);
      assert.equal((await json(missing)).code, "build_runtime_not_found");
    }

    const auditResponse = await fetch(
      `${url}/v2/runs/run_1/build/audit`,
      authorized()
    );
    assert.equal(auditResponse.status, 200);
    const audit = await json(auditResponse);
    assert.equal(audit.protocolVersion, 2);
    assert.equal((audit.run as { runId: string }).runId, "run_1");
    assert.equal((audit.build as { planRevision: number }).planRevision, 1);
    assert.equal((audit.usage as { effective: { modelCalls: number } }).effective.modelCalls, 9);
    assert.equal((audit.usage as { models: unknown[] }).models.length, 1);
    assert.equal((audit.observability as { toolCallCount: number }).toolCallCount, 1);
    assert.equal((audit.contextManifests as Array<{ manifestId: string }>).length, 1);
    assert.equal((audit.contextManifests as Array<{ manifestId: string }>)[0]?.manifestId, "manifest-worker-1");
    assert.equal((audit.observability as { finalVerification: { current: { targetRevision: string } } }).finalVerification.current.targetRevision, "revision_final");
    assert.deepEqual(audit.acceptanceContract, {
      status: "current",
      planRevision: 1,
      tasks: {
        task_a: {
          acceptanceCriteria: [{ id: "behavior", text: "The behavior works." }],
          acceptanceCriteriaVersion: 1,
          criterionEvidenceLinks: [],
          criterionVerdicts: [],
          submissionHistory: [],
          reviewHistory: [],
        },
      },
    });
    assert.deepEqual(
      (audit.build as { tasks: { task_a: { acceptanceCriteria: unknown } } }).tasks.task_a.acceptanceCriteria,
      (audit.acceptanceContract as { tasks: { task_a: { acceptanceCriteria: unknown } } }).tasks.task_a.acceptanceCriteria
    );
    assert.equal((audit.runEvents as unknown[]).length, 3);
    assert.deepEqual(audit.buildEvents, []);
    assert.equal(JSON.stringify(audit).includes("provider-secret"), false);

    const tasks = await fetch(
      `${url}/v2/runs/run_1/build/tasks`,
      authorized()
    );
    assert.equal(((await tasks.json()) as unknown[]).length, 1);

    const step = await fetch(
      `${url}/v2/runs/run_1/build/step`,
      authorized({ method: "POST", body: "{}" })
    );
    assert.equal(step.status, 200);
    assert.equal((await json(step)).action, "workers_advanced");
    assert.equal(steps, 1);

    const pump = await fetch(
      `${url}/v2/runs/run_1/build/run`,
      authorized({ method: "POST", body: JSON.stringify({ maxSteps: 12 }) })
    );
    assert.equal((await json(pump)).action, "max:12");

    const invalidContinue = await fetch(
      `${url}/v2/runs/run_1/commands`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          command: "continue",
          idempotencyKey: "continue:not-paused",
        }),
      })
    );
    assert.equal(invalidContinue.status, 409);
    assert.equal(supervisor.getRun("run_1").state, "running");
    assert.equal(buildStatus, "running");
    assert.equal(benchmarkContinuations, 0);

    const pause = await fetch(
      `${url}/v2/runs/run_1/commands`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          command: "pause",
          idempotencyKey: "pause:benchmark-repair",
          reason: "protocol_error:invalid_lifecycle_batch",
        }),
      })
    );
    assert.equal(pause.status, 200);
    const continued = await fetch(
      `${url}/v2/runs/run_1/commands`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          command: "continue",
          idempotencyKey: "continue:benchmark-repair",
        }),
      })
    );
    assert.equal(continued.status, 200);
    assert.equal(benchmarkContinuations, 1);

    const verifierSelection = await fetch(
      `${url}/v2/runs/run_1/build/verifier-handoff`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          runtimeId: "fallback:verifier",
          idempotencyKey: "verifier:fallback",
          requiredSequence: 1,
        }),
      }),
    );
    assert.equal(verifierSelection.status, 200);
    assert.equal(verifierRuntimeChoice, "fallback:verifier");

    const handoff = await fetch(
      `${url}/v2/runs/run_1/build/project-handoff`,
      authorized({
        method: "POST",
        body: JSON.stringify({
          choice: "keep_integration_branch",
          idempotencyKey: "handoff:keep",
        }),
      })
    );
    assert.equal(handoff.status, 200);
    assert.equal((await json(handoff)).status, "completed");
    assert.equal(projectHandoffChoice, "keep_integration_branch");
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authenticated steering routes enforce validation, unique concurrency, idempotency conflicts, and exact question versions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-steering-"));
  const schedulerPath = join(directory, "scheduler.sqlite");
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  let scheduler: SqliteSchedulerStore | undefined;
  let server: ControlServer | undefined;
  const createServer = () => {
    scheduler = new SqliteSchedulerStore(schedulerPath);
    const runtime = new BuildRuntime({
      runId: "run-steering",
      initialObjective: "Build exactly this application.\n",
      store: scheduler,
      workerDriver: { run: async () => ({ type: "paused", reason: "unused" }) },
      architectDriver: { run: async () => undefined },
      integrationDriver: { integrate: async () => ({ status: "integrated", integrationRevision: "unused" }) },
      maxConcurrency: 1,
      workspaceFor: async () => "C:/unused",
      clock: () => "2026-08-27T00:00:00.000Z",
    });
    const builds = new BuildRuntimeRegistry();
    builds.register(runtime);
    server = new ControlServer({ supervisor, token, bootstrapRun, builds });
    return server;
  };
  const guidanceBody = (version: number, idempotencyKey = `guidance:${version}`) => ({
    guidanceId: `guidance-${version}`,
    text: `Durable guidance ${version}.`,
    idempotencyKey,
  });
  try {
    const control = createServer();
    const address = await control.start(0);
    const activeScheduler = scheduler!;
    const guidanceUrl = `${address.url}/v2/runs/run-steering/build/user-guidance`;
    assert.equal((await fetch(guidanceUrl, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(guidanceUrl, authorized())).status, 404);
    const invalid = await fetch(guidanceUrl, authorized({
      method: "POST",
      body: JSON.stringify({ ...guidanceBody(1), text: " " }),
    }));
    assert.equal(invalid.status, 400);
    assert.equal((await json(invalid)).code, "invalid_request");
    const oversized = await fetch(guidanceUrl, authorized({
      method: "POST",
      body: JSON.stringify({ ...guidanceBody(1), text: "x".repeat(1024 * 1024) }),
    }));
    assert.equal(oversized.status, 413);
    assert.equal((await json(oversized)).code, "body_too_large");

    const concurrent = await Promise.all([1, 2, 3].map((version) => fetch(
      guidanceUrl,
      authorized({ method: "POST", body: JSON.stringify(guidanceBody(version)) }),
    )));
    const concurrentBodies = await Promise.all(concurrent.map(async (response) => await response.clone().json()));
    assert.deepEqual(concurrent.map((response) => response.status), [200, 200, 200], JSON.stringify(concurrentBodies));
    const eventsAfterConcurrent = activeScheduler.readRun("run-steering");
    assert.equal(eventsAfterConcurrent.filter((event) => event.type === "user.guidance_submitted").length, 3);
    assert.equal(eventsAfterConcurrent.find((event) => event.type === "run.initialized")?.payload.objective, "Build exactly this application.\n");

    const duplicate = await fetch(guidanceUrl, authorized({
      method: "POST",
      body: JSON.stringify(guidanceBody(1)),
    }));
    assert.equal(duplicate.status, 200);
    const duplicateProjection = await json(duplicate);
    assert.equal(duplicateProjection.userGuidanceVersion, 3);
    assert.equal(Object.keys(duplicateProjection.userGuidance as object).length, 3);
    assert.equal(activeScheduler.readRun("run-steering").filter((event) => event.type === "user.guidance_submitted").length, 3);
    const conflict = await fetch(guidanceUrl, authorized({
      method: "POST",
      body: JSON.stringify({ ...guidanceBody(1), text: "Conflicting retry." }),
    }));
    assert.equal(conflict.status, 409);
    assert.equal((await json(conflict)).code, "idempotency_conflict");

    activeScheduler.append({
      runId: "run-steering",
      type: "architect.question_requested",
      occurredAt: "2026-08-27T00:00:01.000Z",
      actor: { role: "architect", id: "architect-test" },
      idempotencyKey: "question:1",
      payload: {
        questionId: "question-1",
        version: 1,
        decisionKind: "authority_decision",
        question: "Which documented behavior is authoritative?",
      },
    });
    const answerUrl = `${address.url}/v2/runs/run-steering/build/architect-questions/question-1/answer`;
    const stale = await fetch(answerUrl, authorized({
      method: "POST",
      body: JSON.stringify({ expectedVersion: 2, answer: "Use the public contract.", idempotencyKey: "answer:stale" }),
    }));
    assert.equal(stale.status, 409);
    assert.equal((await json(stale)).code, "invalid_transition");
    const forged = await fetch(answerUrl, authorized({
      method: "POST",
      body: JSON.stringify({
        expectedVersion: 1,
        answer: "Use the public contract.",
        idempotencyKey: "answer:forged",
        actor: { role: "worker", id: "worker-1" },
      }),
    }));
    assert.equal(forged.status, 400);
    const answered = await fetch(answerUrl, authorized({
      method: "POST",
      body: JSON.stringify({ expectedVersion: 1, answer: "Use the public contract.", idempotencyKey: "answer:1" }),
    }));
    assert.equal(answered.status, 200);
    const answeredProjection = await json(answered);
    assert.equal(
      (answeredProjection.architectQuestions as Record<string, { status: string; version: number }>)["question-1"].status,
      "answered",
    );
    assert.equal(answeredProjection.blockingArchitectQuestionId, undefined);
    assert.equal(JSON.stringify(answeredProjection).includes(token), false);
    const retryAnswer = await fetch(answerUrl, authorized({
      method: "POST",
      body: JSON.stringify({ expectedVersion: 1, answer: "Use the public contract.", idempotencyKey: "answer:1" }),
    }));
    assert.equal(retryAnswer.status, 200);
    const duplicateAnswer = await fetch(answerUrl, authorized({
      method: "POST",
      body: JSON.stringify({ expectedVersion: 1, answer: "Use another contract.", idempotencyKey: "answer:2" }),
    }));
    assert.equal(duplicateAnswer.status, 409);
    assert.equal((await json(duplicateAnswer)).code, "invalid_transition");
    assert.equal(activeScheduler.readRun("run-steering").filter((event) => event.type === "architect.question_answered").length, 1);
  } finally {
    await server?.close();
    scheduler?.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent identical guidance retries both succeed with one durable event and version", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-guidance-identical-"));
  let fixture: Awaited<ReturnType<typeof createSteeringControlFixture>> | undefined;
  try {
    fixture = await createSteeringControlFixture(directory);
    const body = durableGuidanceBody(
      "guidance-concurrent",
      "Apply the same durable direction.",
      "guidance:concurrent:same",
    );
    const responses = await Promise.all([
      fetch(fixture.url, authorized({ method: "POST", body: JSON.stringify(body) })),
      fetch(fixture.url, authorized({ method: "POST", body: JSON.stringify(body) })),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    const projections = await Promise.all(responses.map(async (response) => await json(response)));
    assert.deepEqual(projections.map((projection) => projection.userGuidanceVersion), [1, 1]);

    const events = fixture.scheduler.readRun("run-steering");
    const guidanceEvents = events.filter((event) => event.type === "user.guidance_submitted");
    assert.equal(guidanceEvents.length, 1);
    assert.equal(guidanceEvents[0]?.payload.guidanceId, "guidance-concurrent");
    assert.equal(guidanceEvents[0]?.payload.version, 1);
  } finally {
    await fixture?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent conflicting guidance retries yield one success, one conflict, and one durable winner", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-guidance-conflict-"));
  let fixture: Awaited<ReturnType<typeof createSteeringControlFixture>> | undefined;
  try {
    fixture = await createSteeringControlFixture(directory);
    const first = durableGuidanceBody(
      "guidance-conflict",
      "Choose the first direction.",
      "guidance:concurrent:conflict",
    );
    const second = durableGuidanceBody(
      "guidance-conflict",
      "Choose the second direction.",
      "guidance:concurrent:conflict",
    );
    const responses = await Promise.all([
      fetch(fixture.url, authorized({ method: "POST", body: JSON.stringify(first) })),
      fetch(fixture.url, authorized({ method: "POST", body: JSON.stringify(second) })),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const conflict = responses.find((response) => response.status === 409);
    assert.ok(conflict);
    assert.equal((await json(conflict)).code, "idempotency_conflict");

    const guidanceEvents = fixture.scheduler
      .readRun("run-steering")
      .filter((event) => event.type === "user.guidance_submitted");
    assert.equal(guidanceEvents.length, 1);
    assert.equal(guidanceEvents[0]?.payload.version, 1);
    assert.ok(
      guidanceEvents[0]?.payload.text === first.text
      || guidanceEvents[0]?.payload.text === second.text,
    );
  } finally {
    await fixture?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("guidance retry after a lost post-append response replays one WAL event without changing the objective", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-guidance-lost-response-"));
  let releaseResponse!: () => void;
  const responseReleased = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let signalAppended!: () => void;
  const appended = new Promise<void>((resolve) => {
    signalAppended = resolve;
  });
  let signalReturned!: () => void;
  const returned = new Promise<void>((resolve) => {
    signalReturned = resolve;
  });
  let fixture: Awaited<ReturnType<typeof createSteeringControlFixture>> | undefined;
  let recovered: Awaited<ReturnType<typeof createSteeringControlFixture>> | undefined;
  try {
    fixture = await createSteeringControlFixture(directory, (builds) => new Proxy(builds, {
      get(target, property, receiver) {
        if (property === "submitUserGuidance") {
          return async (
            runId: Parameters<BuildControlPlane["submitUserGuidance"]>[0],
            input: Parameters<BuildControlPlane["submitUserGuidance"]>[1],
          ) => {
            const projection = await target.submitUserGuidance(runId, input);
            signalAppended();
            await responseReleased;
            signalReturned();
            return projection;
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }));
    const body = durableGuidanceBody(
      "guidance-lost-response",
      "Persist this before acknowledging HTTP success.",
      "guidance:lost-response",
    );
    const abortController = new AbortController();
    const request = fetch(fixture.url, authorized({
      method: "POST",
      body: JSON.stringify(body),
      signal: abortController.signal,
    })).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );

    await appended;
    assert.equal(
      fixture.scheduler.readRun("run-steering").filter((event) => event.type === "user.guidance_submitted").length,
      1,
    );
    abortController.abort();
    releaseResponse();
    const lostResponse = await request;
    assert.ok("error" in lostResponse);
    assert.equal((lostResponse.error as Error).name, "AbortError");
    await returned;

    await fixture.close();
    fixture = undefined;
    recovered = await createSteeringControlFixture(directory);
    const retry = await fetch(recovered.url, authorized({
      method: "POST",
      body: JSON.stringify(body),
    }));
    assert.equal(retry.status, 200);
    const retryProjection = await json(retry);
    assert.equal(retryProjection.userGuidanceVersion, 1);

    const recoveredEvents = recovered.scheduler.readRun("run-steering");
    assert.equal(recoveredEvents.filter((event) => event.type === "user.guidance_submitted").length, 1);
    assert.equal(
      recoveredEvents.find((event) => event.type === "run.initialized")?.payload.objective,
      "Build exactly this application.\n",
    );
  } finally {
    releaseResponse();
    await fixture?.close();
    await recovered?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SSE reconnect replays only events after the acknowledged sequence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-sse-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite")),
    { clock: () => "2026-07-11T00:00:00.000Z" }
  );
  supervisor.createRun({
    runId: "run_1",
    projectPath: directory,
    permissionProfile: "project",
    idempotencyKey: "create:run_1",
  });
  supervisor.captureBaseline(
    "run_1",
    "baseline:run_1",
    "b".repeat(40),
    "refs/aiboard/runs/test/baseline"
  );
  supervisor.start("run_1", "start:run_1");
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun,
    heartbeatMs: 50,
  });

  try {
    const { url } = await server.start(0);
    const firstResponse = await fetch(
      `${url}/v2/runs/run_1/stream?after=0`,
      authorized({ headers: { Accept: "text/event-stream" } })
    );
    assert.equal(firstResponse.status, 200);
    const firstReader = firstResponse.body?.getReader();
    assert.ok(firstReader);
    const firstText = await readThroughEvent(firstReader, 3);
    await firstReader.cancel();
    assert.deepEqual(eventIds(firstText), [1, 2, 3]);

    supervisor.pause("run_1", "pause:run_1", "test");
    supervisor.resume("run_1", "resume:run_1");

    const response = await fetch(
      `${url}/v2/runs/run_1/stream?after=3`,
      authorized({ headers: { Accept: "text/event-stream" } })
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const reader = response.body?.getReader();
    assert.ok(reader);
    const text = await readThroughEvent(reader, 5);
    await reader.cancel();
    assert.deepEqual(eventIds(text), [4, 5]);
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function readThroughEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sequence: number
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(`id: ${sequence}`)) {
    const result = await reader.read();
    assert.equal(result.done, false);
    text += decoder.decode(result.value, { stream: true });
  }
  return text;
}

function eventIds(text: string): number[] {
  return [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
}

test("control API rejects request bodies larger than one MiB", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-limit-"));
  const supervisor = new RunSupervisor(
    new SqliteEventStore(join(directory, "events.sqlite"))
  );
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun,
  });
  try {
    const { url } = await server.start(0);
    const response = await fetch(
      `${url}/v2/runs`,
      authorized({
        method: "POST",
        body: JSON.stringify({ padding: "x".repeat(1024 * 1024) }),
      })
    );
    assert.equal(response.status, 413);
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("repair-cycle extension is a user POST that rejects a zero additional budget", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-repair-cycles-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const projection = {
    runId: "run_1",
    status: "running" as const,
    planRevision: 1,
    tasks: {},
    guidance: {},
    reviews: {},
    runtime: { providerHealth: {}, workerAssignments: {}, architect: {} },
    lastSequence: 2,
    repairCycles: { limit: 4, used: 1, extensions: 1 },
  };
  let received: { additionalRepairPlans: number; idempotencyKey: string } | undefined;
  const issueCalls: unknown[][] = [];
  const builds = {
    projection: () => projection,
    events: () => [],
    transcript: async () => ({ turns: [], cursor: 0 }),
    files: async () => ({
      source: "integration" as const,
      revision: "",
      appliedToProject: false,
      omittedFileCount: 0,
      files: [],
    }),
    usage: () => ({
      scopeId: "run_1",
      reservations: {},
      activeSegments: {},
      effective: {
        modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0,
        estimatedCostMicros: 0, activeMs: 0, artifactBytes: 0,
      },
      lastSequence: 2,
    }),
    observability: async () => ({
      runId: "run_1", toolCallCount: 0, budget: {
        scopeId: "run_1", reservations: {}, activeSegments: {},
        effective: {
          modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0,
          estimatedCostMicros: 0, activeMs: 0, artifactBytes: 0,
        },
        lastSequence: 2,
      },
      agents: [], tools: [], evidence: [], memories: [], skills: [], processes: [],
      providers: [], events: [], git: { integrationBranch: "", integrationRevision: "", commits: [] },
      contextManifestCount: 0,
    }),
    step: async () => ({ status: "idle" as const }),
    runUntilBlocked: async () => ({ status: "idle" as const }),
    activate: () => undefined,
    pause: () => projection,
    resume: () => projection,
    continue: () => projection,
    selectArchitectHandoff: () => projection,
    selectVerifierRuntime: async () => projection,
    extendRepairCycles: async (
      _runId: string,
      additionalRepairPlans: number,
      idempotencyKey: string,
    ) => {
      received = { additionalRepairPlans, idempotencyKey };
      return projection;
    },
    extendRepairIssueBudget: async (_runId: string, issueId: string, additionalCycles: number, idempotencyKey: string) => {
      issueCalls.push(["extend", issueId, additionalCycles, idempotencyKey]);
      return projection;
    },
    clearRepairExternalBlocker: async (_runId: string, issueId: string, idempotencyKey: string) => {
      issueCalls.push(["clear", issueId, idempotencyKey]);
      return projection;
    },
    selectProjectHandoff: async () => projection,
    submitUserGuidance: async () => projection,
    answerArchitectQuestion: async () => projection,
  } as unknown as BuildControlPlane;
  const server = new ControlServer({
    supervisor,
    token,
    checkGit: async () => gitReady,
    bootstrapRun,
    builds,
  });
  try {
    const { url } = await server.start(0);
    const rejected = await fetch(
      `${url}/v2/runs/run_1/build/repair-cycles`,
      authorized({
        method: "POST",
        body: JSON.stringify({ additionalRepairPlans: 0, idempotencyKey: "extend:0" }),
      }),
    );
    assert.equal(rejected.status, 400);
    const tooLarge = await fetch(
      `${url}/v2/runs/run_1/build/repair-cycles`,
      authorized({
        method: "POST",
        body: JSON.stringify({ additionalRepairPlans: 11, idempotencyKey: "extend:11" }),
      }),
    );
    assert.equal(tooLarge.status, 400);
    const accepted = await fetch(
      `${url}/v2/runs/run_1/build/repair-cycles`,
      authorized({
        method: "POST",
        body: JSON.stringify({ additionalRepairPlans: 2, idempotencyKey: "extend:2" }),
      }),
    );
    assert.equal(accepted.status, 200);
    const body = await json(accepted);
    assert.deepEqual(body.repairCycles, { limit: 4, used: 1, extensions: 1 });
    assert.deepEqual(received, { additionalRepairPlans: 2, idempotencyKey: "extend:2" });

    // A repair-issue pause has its own owner answers (tunnel run: nothing could resume one).
    const issue = encodeURIComponent("repair:abc123");
    const post = async (path: string, body: unknown) => (await fetch(`${url}/v2/runs/run_1/build/repair-issues/${issue}/${path}`, authorized({ method: "POST", body: JSON.stringify(body) }))).status;
    assert.equal(await post("extend", { additionalCycles: 0, idempotencyKey: "issue:0" }), 400);
    assert.equal(await post("extend", { additionalCycles: 1, idempotencyKey: "issue:1" }), 200);
    assert.equal(await post("clear-blocker", { idempotencyKey: "issue:clear" }), 200);
    assert.deepEqual(issueCalls, [["extend", "repair:abc123", 1, "issue:1"], ["clear", "repair:abc123", "issue:clear"]]);
  } finally {
    await server.close();
    supervisor.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("plan start resumes a supervisor run left paused by the planning gate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-plan-start-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const activated: string[] = [];
  let buildStatus = "paused";
  const builds = {
    projection: () => { throw new Error("Unknown build runtime run_plan"); },
    activate: (runId: string) => { activated.push(runId); },
    authorizeExplicitPlanStart: async () => {
      buildStatus = "running";
      return { runId: "run_plan", status: buildStatus, lastSequence: 42 };
    },
  } as unknown as BuildControlPlane;
  const server = new ControlServer({ supervisor, token, checkGit: async () => gitReady, bootstrapRun, builds });
  const address = await server.start(0);
  const call = (path: string, body: unknown) => fetch(`${address.url}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await call("/v2/runs", { runId: "run_plan", projectPath: join(directory, "project"), permissionProfile: "full", idempotencyKey: "create" })).status, 201);
    assert.equal((await call("/v2/runs/run_plan/commands", { command: "start", idempotencyKey: "start" })).status, 200);
    assert.equal((await call("/v2/runs/run_plan/commands", { command: "pause", idempotencyKey: "pause", reason: "native-build" })).status, 200);
    assert.equal(supervisor.getRun("run_plan").state, "paused");
    const started = await call("/v2/runs/run_plan/build/plan-start", {
      version: 1, planRevisionId: "plan-r1", planDigest: "a".repeat(64), sourceManifestId: "manifest-1",
      sourceArtifactDigest: "b".repeat(64), planningPolicyVersion: 1, projectDocsPolicyVersion: 2,
      ownerChoice: "execute", idempotencyKey: "owner-start",
    });
    assert.equal(started.status, 200, await started.text());
    assert.equal(supervisor.getRun("run_plan").state, "running", "the owner start must also resume the run");
    assert.deepEqual(activated, ["run_plan"]);
  } finally {
    await server.close();
    supervisor.close();
  }
});

test("choosing a verifier resumes a supervisor run left paused by the selection gate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-verifier-pick-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const activated: string[] = [];
  const builds = {
    projection: () => { throw new Error("Unknown build runtime run_pick"); },
    activate: (runId: string) => { activated.push(runId); },
    selectVerifierRuntime: () => ({ runId: "run_pick", status: "running", lastSequence: 80 }),
  } as unknown as BuildControlPlane;
  const server = new ControlServer({ supervisor, token, checkGit: async () => gitReady, bootstrapRun, builds });
  const address = await server.start(0);
  const call = (path: string, body: unknown) => fetch(`${address.url}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await call("/v2/runs", { runId: "run_pick", projectPath: join(directory, "project"), permissionProfile: "full", idempotencyKey: "create" })).status, 201);
    assert.equal((await call("/v2/runs/run_pick/commands", { command: "start", idempotencyKey: "start" })).status, 200);
    assert.equal((await call("/v2/runs/run_pick/commands", { command: "pause", idempotencyKey: "pause", reason: "native-build" })).status, 200);
    const picked = await call("/v2/runs/run_pick/build/verifier-handoff", { runtimeId: "google:verifier", idempotencyKey: "pick", requiredSequence: 78 });
    assert.equal(picked.status, 200, await picked.text());
    assert.equal(supervisor.getRun("run_pick").state, "running");
    assert.deepEqual(activated, ["run_pick"]);
  } finally {
    await server.close();
    supervisor.close();
  }
});

test("the crew route passes the owner's new role models to the Build and validates the body", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-crew-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const changes: unknown[] = [];
  const builds = {
    projection: () => { throw new Error("Unknown build runtime run_crew"); },
    changeCrew: async (runId: string, crew: unknown, idempotencyKey: string) => {
      if (idempotencyKey === "crew:running") throw new BuildCrewChangeConflictError();
      changes.push({ runId, crew, idempotencyKey });
      return { runId, status: "paused", lastSequence: 9 };
    },
  } as unknown as BuildControlPlane;
  const server = new ControlServer({ supervisor, token, checkGit: async () => gitReady, bootstrapRun, builds });
  const address = await server.start(0);
  const call = (body: unknown) => fetch(`${address.url}/v2/runs/run_crew/build/crew`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const crew = { architectRuntimeId: "openai:a", workerRuntimeIds: ["openai:w"], verifierRuntimeIds: ["openai:w", "openai:r"], reviewerRuntimeId: "openai:r" };
    const changed = await call({ ...crew, idempotencyKey: "crew:1" });
    assert.equal(changed.status, 200, await changed.text());
    assert.deepEqual(changes, [{ runId: "run_crew", crew, idempotencyKey: "crew:1" }]);
    const conflict = await call({ ...crew, idempotencyKey: "crew:running" });
    assert.equal(conflict.status, 409);
    assert.equal((await json(conflict)).code, "build_crew_change_requires_pause");
    for (const invalid of [
      { ...crew, workerRuntimeIds: [], idempotencyKey: "crew:2" },
      { ...crew, reviewerRuntimeId: "openai:a", idempotencyKey: "crew:3" },
      { ...crew, verifierRuntimeIds: ["openai:r", "openai:r"], idempotencyKey: "crew:4" },
      { ...crew },
    ]) {
      assert.equal((await call(invalid)).status, 400, JSON.stringify(invalid));
    }
    assert.equal(changes.length, 1);
  } finally {
    await server.close();
    supervisor.close();
  }
});

test("a provider-config save that changes a credential refreshes the paused Builds; a resend changes nothing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-credentials-"));
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  let configs: RunnerProviderConfig[] = [];
  const refreshes: unknown[] = [];
  const builds = {
    projection: () => { throw new Error("unused"); },
    providerCredentialsChanged: async (changes: unknown) => { refreshes.push(changes); return ["run_paused"]; },
  } as unknown as BuildControlPlane;
  const server = new ControlServer({
    supervisor, token, checkGit: async () => gitReady, bootstrapRun, builds,
    providerConfigs: {
      load: () => configs.map((config) => ({ ...config })),
      save: (next) => { configs = next.map((config) => ({ ...config })); },
      close: () => undefined,
    },
  });
  const chatgpt = {
    runtimeId: "chatgpt:gpt-6.1-sol", providerId: "chatgpt", modelId: "gpt-6.1-sol", transport: "account-runner",
    baseUrl: "http://127.0.0.1:1455", secret: "account", runnerToken: "token-before-restart", capabilities: ["*"], priority: 1,
  };
  try {
    const { url } = await server.start(0);
    const put = (config: unknown) => fetch(`${url}/v2/provider-configs`, authorized({ method: "PUT", body: JSON.stringify({ configs: [config] }) }));
    assert.equal((await put(chatgpt)).status, 200);
    assert.equal((await put(chatgpt)).status, 200);
    assert.deepEqual(refreshes, [], "a first save and an identical resend (every resume) never rebuild a Build");
    assert.equal((await put({ ...chatgpt, runnerToken: "token-after-restart" })).status, 200);
    assert.deepEqual(refreshes, [[{ runtimeId: "chatgpt:gpt-6.1-sol", providerId: "chatgpt" }]]);
    assert.equal((await put({ ...chatgpt, runnerToken: "token-after-restart", priority: 3 })).status, 200);
    assert.equal(refreshes.length, 1, "a non-credential change does not rebuild");
    assert.equal((await put({ ...chatgpt, runnerToken: "token-after-restart", priority: 3, baseUrl: "http://127.0.0.1:59804" })).status, 200);
    assert.equal(refreshes.length, 1, "an ephemeral loopback Account Runner port sync does not rebuild paused Builds");
    assert.equal((await put({ ...chatgpt, runnerToken: "token-after-second-restart", priority: 3, baseUrl: "http://127.0.0.1:63007" })).status, 200);
    assert.deepEqual(refreshes[1], [{ runtimeId: chatgpt.runtimeId, providerId: chatgpt.providerId, accountPeerTokenRotated: true }]);
    assert.equal((await put({ ...chatgpt, runnerToken: "token-after-second-restart", priority: 3, baseUrl: "https://proxy.example.com" })).status, 200);
    assert.deepEqual(refreshes[2], [{ runtimeId: chatgpt.runtimeId, providerId: chatgpt.providerId }]);
    // Browser-pushed account-runner configs omit `runnerToken` and place the ephemeral loopback
    // Account Runner pairing token in `secret` (`native-build-engine.ts`). Rotating port + secret
    // across a Runner restart must not rebuild paused Builds; rotating secret on the same port still does.
    const browserAccount = {
      runtimeId: "github-copilot:mai-code-2", providerId: "github-copilot", modelId: "mai-code-2",
      transport: "account-runner", baseUrl: "http://127.0.0.1:53999", secret: "pair-token-before-restart",
      capabilities: ["*"], priority: 2,
    };
    assert.equal((await put(browserAccount)).status, 200);
    assert.equal(refreshes.length, 3);
    assert.equal((await put({ ...browserAccount, baseUrl: "http://127.0.0.1:62602", secret: "pair-token-after-restart" })).status, 200);
    assert.deepEqual(refreshes[3], [{ runtimeId: browserAccount.runtimeId, providerId: browserAccount.providerId, accountPeerTokenRotated: true }]);
    assert.equal((await put({ ...browserAccount, baseUrl: "http://127.0.0.1:62602", secret: "pair-token-same-port-rotated" })).status, 200);
    assert.deepEqual(refreshes[4], [{ runtimeId: browserAccount.runtimeId, providerId: browserAccount.providerId }]);
  } finally {
    await server.close();
    supervisor.close();
  }
});

test("live model output SSE is authenticated and delivers isolated transient deltas", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-live-output-"));
  const fixture = await createSteeringControlFixture(directory);
  const endpoint = fixture.url.replace("/build/user-guidance", "/build/live-output");
  const controller = new AbortController();
  try {
    const forbidden = await fetch(endpoint);
    assert.equal(forbidden.status, 401);
    const stream = await fetch(endpoint, authorized({ signal: controller.signal }));
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    const reader = stream.body!.getReader();
    publishLiveModelOutput({
      runId: "run-steering", sessionId: "session1",
      actor: { role: "worker", id: "worker1" },
      turn: 1, attempt: 1, phase: "delta", text: "visible token",
    });
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE delta timeout")), 1500)),
    ]);
    assert.equal(chunk.done, false);
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /"phase":"delta"/);
    assert.match(text, /visible token/);
    assert.match(text, /"role":"worker"/);
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    controller.abort();
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ HM3: configs pushed without secrets

// Stub keys only; no provider is called.
const HOME_OPENAI_KEY = "sk-stub-home-openai-0123456789abcdef";
const HOME_REPLACED_KEY = "sk-stub-home-openai-replaced-0123456789";

async function homeControlFixture(options: { withHome?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "aiboard-control-home-configs-"));
  const userHome = join(directory, "user");
  mkdirSync(userHome, { recursive: true });
  const environment: NodeJS.ProcessEnv = { AIBOARD_HOME: join(directory, "home"), LOCALAPPDATA: join(directory, "local"), XDG_DATA_HOME: join(directory, "data") };
  const location = resolveAiboardHome({ platform: process.platform, environment, home: userHome });
  await applyHomeBatch(location, { baseRevision: 0, ops: [
    { path: "providers.openai", op: "set", value: { enabled: true } },
    { path: "credentials.providers.openai", op: "set", value: { secret: HOME_OPENAI_KEY } },
    { path: "providers.anthropic", op: "set", value: { enabled: true } },
    { path: "customModels.local-a", op: "set", value: { label: "Local", baseURL: "http://127.0.0.1:11434/v1", model: "gemma", createdAt: "2026-11-12T00:00:00.000Z" } },
  ] });
  const stored = { current: [] as RunnerProviderConfig[] };
  // The Runner's own reader: it reuses a snapshot only while the home's files are unchanged.
  const reader = new CachedHomeReader(location);
  const store = new HomeBackedProviderConfigStore({
    load: () => stored.current.map((config) => ({ ...config })),
    save: (next) => { validateProviderConfigs(next); stored.current = next.map((config) => ({ ...config })); },
    close: () => undefined,
  }, () => reader.readSync());
  const proxy = new ModelProxy({ home: location });
  const withHome = options.withHome !== false;
  if (withHome) await proxy.start(0);
  const supervisor = new RunSupervisor(new SqliteEventStore(join(directory, "events.sqlite")));
  const server = new ControlServer({
    supervisor, token, bootstrapRun,
    runnerInfo: { projectPath: directory, nodeVersion: process.versions.node },
    providerConfigs: store,
    ...(withHome ? { home: location, modelProxy: proxy } : {}),
  });
  const { url } = await server.start(0);
  const put = async (configs: unknown[]) => {
    const response = await fetch(`${url}/v2/provider-configs`, authorized({ method: "PUT", body: JSON.stringify({ configs }) }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as { code?: string; error?: string } };
  };
  return {
    location, url, store, stored, put,
    async close() {
      await server.close();
      await proxy.close();
      supervisor.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const pushedOpenAi = { runtimeId: "openai:gpt-5", providerId: "openai", modelId: "gpt-5", transport: "openai-compatible", capabilities: ["*"], priority: 1 };

test("health reports the home, model proxy and secretless provider config capabilities and the catalog version", async () => {
  const withHome = await homeControlFixture();
  const without = await homeControlFixture({ withHome: false });
  try {
    const health = await json(await fetch(`${withHome.url}/v2/health`, authorized()));
    assert.deepEqual(health.capabilities, { soloToolBench: false, extensions: false, chatSessions: false, home: true, modelProxy: true, secretlessProviderConfigs: true, browserInstall: false, cliWorkerChecks: false, workspaceStorage: false });
    assert.equal(health.catalogVersion, catalogVersion);
    assert.match(String(health.catalogVersion), /\S/);
    const old = await json(await fetch(`${without.url}/v2/health`, authorized()));
    assert.deepEqual(old.capabilities, { soloToolBench: false, extensions: false, chatSessions: false, home: false, modelProxy: false, secretlessProviderConfigs: false, browserInstall: false, cliWorkerChecks: false, workspaceStorage: false });
    const refused = await without.put([pushedOpenAi]);
    assert.equal(refused.status, 422, "a Runner without the home refuses a config with no secret");
    assert.equal(refused.body.code, "home_unavailable");
  } finally {
    await withHome.close();
    await without.close();
  }
});

test("a pushed config without a secret is resolved from the home: stored with secretSource home and no secret, filled at use", async () => {
  const fx = await homeControlFixture();
  try {
    // The pushed transport and protocol are ignored: the home decides them.
    const reply = await fx.put([{ ...pushedOpenAi, transport: "anthropic", protocol: "chat-completions", inputCostMicrosPerMillion: 1_250_000, outputCostMicrosPerMillion: 10_000_000, billingBasis: "api_priced" }]);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.text.includes(HOME_OPENAI_KEY), false);
    const [stored] = fx.stored.current;
    assert.equal(stored!.secret, HOME_SECRET_PLACEHOLDER, "stored with the placeholder, never the home's key");
    assert.equal(stored!.secretSource, "home");
    assert.equal(stored!.transport, "openai-compatible");
    assert.equal(stored!.baseUrl, "https://api.openai.com/v1");
    assert.equal(stored!.protocol, "responses");
    assert.equal(stored!.inputCostMicrosPerMillion, 1_250_000, "the pushed pricing and limits are kept");
    const [filled] = fx.store.load();
    assert.equal(filled!.secret, HOME_OPENAI_KEY, "a runtime built from the stored config takes the home's key");
    assert.equal(filled!.secretSource, undefined);
    const listed = await (await fetch(`${fx.url}/v2/provider-configs`, authorized())).json() as Array<{ secretSource?: string }>;
    assert.equal(listed[0]!.secretSource, "home");
    assert.equal(JSON.stringify(listed).includes(HOME_OPENAI_KEY), false);
    const both = await fx.put([{ ...pushedOpenAi, secretSource: "home", secret: "inline" }]);
    assert.equal(both.status, 400, "a config cannot name the home and carry a key");
  } finally {
    await fx.close();
  }
});

test("a pushed config with a foreign base URL gets upstream_mismatch and never a key", async () => {
  const fx = await homeControlFixture();
  try {
    for (const baseUrl of ["https://evil.example/v1", "https://api.openai.com.evil.example/v1", "http://api.openai.com/v1", "https://api.openai.com/v2"]) {
      const reply = await fx.put([{ ...pushedOpenAi, baseUrl }]);
      assert.equal(reply.status, 422, baseUrl);
      assert.equal(reply.body.code, "upstream_mismatch", baseUrl);
      assert.equal(reply.text.includes(HOME_OPENAI_KEY), false);
    }
    assert.deepEqual(fx.stored.current, [], "nothing was stored");
    assert.deepEqual(fx.store.load(), [], "so no runtime can send the home key anywhere");
    const same = await fx.put([{ ...pushedOpenAi, baseUrl: "https://api.openai.com/v1/" }]);
    assert.equal(same.status, 200, "the home's own upstream, spelled with a trailing slash, is the same upstream");
    const custom = await fx.put([{ runtimeId: "custom:local-a", providerId: "custom", modelId: "gemma", transport: "openai-compatible", baseUrl: "https://elsewhere.example/v1", capabilities: ["*"], priority: 2 }]);
    assert.equal(custom.body.code, "upstream_mismatch", "a custom model's upstream is its saved base URL");
  } finally {
    await fx.close();
  }
});

test("a keyless custom endpoint gets the placeholder secret, and a provider without a home key gets home_key_missing", async () => {
  const fx = await homeControlFixture();
  try {
    const custom = await fx.put([{ runtimeId: "custom:local-a", providerId: "custom", modelId: "gemma", transport: "openai-compatible", capabilities: ["*"], priority: 2 }]);
    assert.equal(custom.status, 200, custom.text);
    const [filled] = fx.store.load();
    assert.equal(filled!.secret, LOCAL_ENDPOINT_PLACEHOLDER_SECRET);
    assert.equal(filled!.baseUrl, "http://127.0.0.1:11434/v1");
    const missing = await fx.put([{ runtimeId: "anthropic:claude-opus-4-1", providerId: "anthropic", modelId: "claude-opus-4-1", transport: "anthropic", capabilities: ["*"], priority: 3 }]);
    assert.equal(missing.status, 422);
    assert.equal(missing.body.code, "home_key_missing");
    assert.match(String(missing.body.error), /Anthropic/, "the refusal names the provider");
    const disabled = await fx.put([{ runtimeId: "google:gemini-2.5-pro", providerId: "google", modelId: "gemini-2.5-pro", transport: "google", capabilities: ["*"], priority: 3 }]);
    assert.equal(disabled.body.code, "provider_not_configured");
  } finally {
    await fx.close();
  }
});

test("a removed key stops working without a new push, and a replaced key takes effect at once", async () => {
  const fx = await homeControlFixture();
  try {
    assert.equal((await fx.put([pushedOpenAi])).status, 200);
    assert.equal(fx.store.load()[0]!.secret, HOME_OPENAI_KEY);
    let home = await readAiboardHome(fx.location, { credentials: false });
    await applyHomeBatch(fx.location, { baseRevision: home.revision, ops: [{ path: "credentials.providers.openai", op: "set", value: { secret: HOME_REPLACED_KEY } }] });
    assert.equal(fx.store.load()[0]!.secret, HOME_REPLACED_KEY, "a replaced key is used by the next runtime");
    home = await readAiboardHome(fx.location, { credentials: false });
    await applyHomeBatch(fx.location, { baseRevision: home.revision, ops: [{ path: "credentials.providers.openai", op: "remove" }] });
    assert.deepEqual(fx.store.load(), [], "with its key removed the runtime is no longer configured");
    assert.equal(fx.stored.current.length, 1, "the stored config stays, so a new key brings it back");
    home = await readAiboardHome(fx.location, { credentials: false });
    await applyHomeBatch(fx.location, { baseRevision: home.revision, ops: [
      { path: "providers.openai", op: "merge", value: { baseUrl: "https://gateway.example.test/v1" } },
      { path: "credentials.providers.openai", op: "set", value: { secret: HOME_OPENAI_KEY } },
    ] });
    assert.equal(fx.store.load()[0]!.baseUrl, "https://gateway.example.test/v1", "the base URL also comes from the home at use, never from the stored config");
  } finally {
    await fx.close();
  }
});

test("an account-peer config is stored as pushed, never filled from the home and never refused with home_key_missing", async () => {
  const fx = await homeControlFixture();
  try {
    const chatgpt = {
      runtimeId: "chatgpt:gpt-5.5", providerId: "chatgpt", modelId: "gpt-5.5", transport: "account-runner",
      baseUrl: "http://127.0.0.1:9911", secret: "peer-session-token", runnerToken: "peer-runner-token", capabilities: ["*"], priority: 1,
    };
    const reply = await fx.put([chatgpt, pushedOpenAi]);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(fx.stored.current.find((config) => config.runtimeId === "chatgpt:gpt-5.5"), chatgpt, "the home has no ChatGPT entry, and the push is stored exactly as sent");
    assert.deepEqual(fx.store.load().find((config) => config.runtimeId === "chatgpt:gpt-5.5"), chatgpt);
    const keyless = await fx.put([{ ...chatgpt, secret: "" }]);
    assert.equal(keyless.status, 400, "an account-peer config is never resolved from the home: without its peer token it is invalid");
    assert.equal(keyless.body.code, "invalid_provider_config");
  } finally {
    await fx.close();
  }
});

test("secrets already stored for home-backed providers are deleted on the first push that names the home", async () => {
  const fx = await homeControlFixture();
  try {
    // What a Runner holds after the web before HM4a pushed configs with their keys.
    const legacy = [
      { runtimeId: "openai:gpt-4.1", providerId: "openai", modelId: "gpt-4.1", transport: "openai-compatible", baseUrl: "https://api.openai.com/v1", secret: "legacy-openai-secret", capabilities: ["*"], priority: 1 },
      { runtimeId: "anthropic:claude-sonnet-4-5", providerId: "anthropic", modelId: "claude-sonnet-4-5", transport: "anthropic", secret: "legacy-anthropic-secret", capabilities: ["*"], priority: 2 },
      { runtimeId: "chatgpt:gpt-5.5", providerId: "chatgpt", modelId: "gpt-5.5", transport: "account-runner", baseUrl: "http://127.0.0.1:9911", secret: "peer-session-token", capabilities: ["*"], priority: 3 },
    ];
    const old = await fx.put(legacy);
    assert.equal(old.status, 200, "a config that carries its own secret still passes through as before");
    assert.equal(fx.stored.current.find((config) => config.runtimeId === "openai:gpt-4.1")!.secret, "legacy-openai-secret");

    assert.equal((await fx.put([pushedOpenAi])).status, 200);
    const text = JSON.stringify(fx.stored.current);
    assert.equal(text.includes("legacy-openai-secret"), false);
    assert.equal(text.includes("legacy-anthropic-secret"), false);
    const openai = fx.stored.current.find((config) => config.runtimeId === "openai:gpt-4.1");
    assert.deepEqual({ secret: openai!.secret, secretSource: openai!.secretSource }, { secret: HOME_SECRET_PLACEHOLDER, secretSource: "home" }, "a provider the home has a key for now takes it from the home");
    assert.equal(fx.stored.current.some((config) => config.runtimeId === "anthropic:claude-sonnet-4-5"), false, "one the home has no key for is dropped with its secret");
    assert.equal(fx.stored.current.find((config) => config.runtimeId === "chatgpt:gpt-5.5")!.secret, "peer-session-token", "an account-peer config is untouched");
  } finally {
    await fx.close();
  }
});

/**
 * The check a Runner from before HM3 (0.3.16, provider-config-store.ts at 3903fc46) runs on every load
 * of its provider store: one config that fails it makes the whole store unreadable, so after
 * `aiboard update --rollback` that Runner could start no Build at all.
 */
function passesPreHomeStoreCheck(config: RunnerProviderConfig): boolean {
  return Boolean(config.runtimeId && config.providerId && config.modelId && config.secret);
}

test("a store with home-backed configs stays loadable by a Runner from before HM3, which never gets a real key from it", async () => {
  const fx = await homeControlFixture();
  try {
    const custom = { runtimeId: "custom:local-a", providerId: "custom", modelId: "gemma", transport: "openai-compatible", capabilities: ["*"], priority: 2 };
    assert.equal((await fx.put([pushedOpenAi, custom])).status, 200);
    assert.equal(fx.stored.current.length, 2);
    for (const config of fx.stored.current) {
      assert.equal(passesPreHomeStoreCheck(config), true, `${config.runtimeId} keeps the store loadable after a rollback`);
      assert.equal(config.secret, HOME_SECRET_PLACEHOLDER);
    }
    assert.equal(JSON.stringify(fx.stored.current).includes(HOME_OPENAI_KEY), false, "the store holds no home key");
    assert.notEqual(HOME_SECRET_PLACEHOLDER, LOCAL_ENDPOINT_PLACEHOLDER_SECRET);
    // This Runner never sends the placeholder: every runtime it builds takes the real key from the home.
    const built = fx.store.load();
    assert.equal(built.find((config) => config.runtimeId === pushedOpenAi.runtimeId)!.secret, HOME_OPENAI_KEY);
    assert.equal(built.some((config) => config.secret === HOME_SECRET_PLACEHOLDER), false);
    // And the store accepts the placeholder only for a home-backed config.
    assert.throws(() => validateProviderConfigs([{ ...fx.stored.current[0]!, secret: "" }]), /secret are required/);
    assert.throws(() => validateProviderConfigs([{ ...fx.stored.current[0]!, secret: "some-other-value" }]), /secret are required/);
  } finally {
    await fx.close();
  }
});
