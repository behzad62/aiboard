/** Native Runner V2 build discovery tests (run: npx tsx scripts/test-native-build-discovery.mts) */
import assert from "node:assert/strict";
import type { Discussion } from "../lib/db/schema";
import {
  clearLauncherSession,
  storeLauncherSession,
  withResolvedRunnerToken,
  type StorageLike,
} from "../lib/client/local-runner-handoff";
import {
  discoverAndAttachRunnerBuilds,
  mapRunnerBuildStateToDiscussionStatus,
  runnerBuildDiscussionId,
} from "../lib/client/native-build-discovery";
import {
  listNativeBuilds,
  type NativeBuildProjection,
  type NativeBuildReference,
  type NativeRunProjection,
  type NativeRunnerConnection,
} from "../lib/client/runner-v2";
import {
  __resetClientStoreForTests,
  getDiscussionById,
  insertDiscussion,
  listDiscussions,
} from "../lib/client/store";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS - ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL - ${name}:`, error instanceof Error ? error.stack ?? error.message : error);
  }
}

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProjection(
  runId: string,
  overrides: Partial<NativeBuildProjection> = {}
): NativeBuildProjection {
  return {
    runId,
    status: "running",
    planRevision: 1,
    tasks: {},
    guidance: {},
    reviews: {},
    runtime: {
      providerHealth: {},
      workerAssignments: {},
      architect: {
        runtimeId: "openai:gpt-5",
      },
    },
    lastSequence: 5,
    ...overrides,
  };
}

function makeRun(
  runId: string,
  overrides: Partial<NativeRunProjection> = {}
): NativeRunProjection {
  return {
    runId,
    state: "running",
    projectPath: "D:\\project",
    permissionProfile: "full",
    createdAt: "2026-11-25T08:00:00.000Z",
    updatedAt: "2026-11-25T08:10:00.000Z",
    lastSequence: 5,
    ...overrides,
  };
}

function makeFakeFetch(routes: {
  builds: NativeBuildReference[];
  projections: Record<string, NativeBuildProjection | { status: number; error: string }>;
  runs?: Record<string, NativeRunProjection | { status: number; error: string }>;
  seenRequests?: Array<{ url: string; auth: string | null }>;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    routes.seenRequests?.push({ url, auth: headers.get("Authorization") });

    const parsed = new URL(url);
    if (parsed.pathname === "/v2/builds") {
      return jsonResponse({ builds: routes.builds });
    }
    const buildMatch = /^\/v2\/runs\/([^/]+)\/build$/.exec(parsed.pathname);
    if (buildMatch) {
      const runId = decodeURIComponent(buildMatch[1]!);
      const entry = routes.projections[runId];
      if (!entry) return jsonResponse({ error: "Not found" }, 404);
      if ("error" in entry && "status" in entry && typeof entry.status === "number") {
        return jsonResponse({ error: entry.error }, entry.status);
      }
      return jsonResponse(entry);
    }
    const runMatch = /^\/v2\/runs\/([^/]+)$/.exec(parsed.pathname);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]!);
      const entry = routes.runs?.[runId];
      if (!entry) return jsonResponse({ error: "Not found" }, 404);
      if ("error" in entry && "status" in entry && typeof entry.status === "number") {
        return jsonResponse({ error: entry.error }, entry.status);
      }
      return jsonResponse(entry);
    }
    return jsonResponse({ error: `Unhandled route ${parsed.pathname}` }, 404);
  }) as typeof fetch;
}

await test("listNativeBuilds requests GET /v2/builds with Bearer auth", async () => {
  const seenRequests: Array<{ url: string; auth: string | null }> = [];
  const builds: NativeBuildReference[] = [
    {
      runId: "native-1",
      projectId: "proj-1",
      state: "running",
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T08:05:00.000Z",
    },
  ];
  const connection: NativeRunnerConnection = {
    source: "launcher",
    url: "http://127.0.0.1:43123/",
    token: "launcher-secret-token",
  };
  const result = await listNativeBuilds(connection, makeFakeFetch({ builds, projections: {}, seenRequests }));
  assert.equal(result.length, 1);
  assert.equal(result[0]?.runId, "native-1");
  assert.equal(seenRequests[0]?.url, "http://127.0.0.1:43123/v2/builds");
  assert.equal(seenRequests[0]?.auth, "Bearer launcher-secret-token");
});

await test("discoverAndAttachRunnerBuilds attaches missing builds newest-first without persisting launcher tokens", async () => {
  __resetClientStoreForTests();
  const storage = makeMemoryStorage();
  clearLauncherSession(storage);
  storeLauncherSession(
    {
      kind: "runner",
      instanceId: "inst-1",
      port: 43124,
      sessionToken: "tab-only-launcher-token-xyz",
    },
    storage
  );

  const connection: NativeRunnerConnection = {
    source: "launcher",
    url: "http://127.0.0.1:43124/",
    token: "tab-only-launcher-token-xyz",
  };

  const builds: NativeBuildReference[] = [
    {
      runId: "run-older",
      projectId: "old-proj",
      state: "completed",
      createdAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-24T11:00:00.000Z",
    },
    {
      runId: "run-newest",
      projectId: "new-proj",
      state: "running",
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T09:00:00.000Z",
    },
    {
      runId: "run-paused",
      projectId: "paused-proj",
      state: "paused",
      createdAt: "2026-11-25T06:00:00.000Z",
      updatedAt: "2026-11-25T07:00:00.000Z",
    },
  ];

  const fakeFetch = makeFakeFetch({
    builds,
    projections: {
      "run-older": makeProjection("run-older", {
        status: "completed",
        initialObjective: undefined,
        runtime: {
          providerHealth: {},
          workerAssignments: {},
          architect: { runtimeId: "anthropic:claude-opus-4-6" },
        },
      }),
      "run-newest": makeProjection("run-newest", {
        status: "running",
        initialObjective: "Build automatic Runner discovery in the web UI",
        runPolicy: "budgeted",
        runtime: {
          providerHealth: {},
          architect: { runtimeId: "openai:gpt-5" },
          workerAssignments: {
            "worker-1": { runtimeId: "anthropic:claude-sonnet-4-6#high" },
            "worker-2": { runtimeId: "google:gemini-2.5-pro" },
          },
        },
        verifierPolicy: {
          mode: "risk_based",
          candidateRuntimeIds: ["openai:gpt-5", "anthropic:claude-opus-4-6"],
          alwaysRequireIndependentVerifier: false,
          twoPass: true,
        },
      }),
      "run-paused": makeProjection("run-paused", {
        status: "paused",
        initialObjective: "Paused migration build",
        runtime: {
          providerHealth: {},
          workerAssignments: {},
          architect: { runtimeId: "openai:gpt-5" },
        },
      }),
    },
    runs: {
      "run-older": makeRun("run-older", { state: "completed", permissionProfile: "project" }),
      "run-newest": makeRun("run-newest", { state: "running", permissionProfile: "full" }),
      "run-paused": makeRun("run-paused", { state: "paused", permissionProfile: "guarded" }),
    },
  });

  const { attached, allRunnerBuilds } = await discoverAndAttachRunnerBuilds(connection, {
    fetchImpl: fakeFetch,
  });

  assert.equal(attached.length, 3);
  assert.equal(allRunnerBuilds.length, 3);
  assert.deepEqual(
    attached.map((d) => d.nativeBuildRunId),
    ["run-newest", "run-paused", "run-older"]
  );
  assert.deepEqual(
    listDiscussions().map((d) => d.nativeBuildRunId),
    ["run-newest", "run-paused", "run-older"]
  );

  const newest = getDiscussionById(runnerBuildDiscussionId("run-newest"));
  assert.ok(newest);
  assert.equal(newest.mode, "build");
  assert.equal(newest.topic, "Build automatic Runner discovery in the web UI");
  assert.equal(newest.status, "running");
  assert.equal(newest.runnerUrl, "http://127.0.0.1:43124");
  assert.equal(newest.runnerToken, null);
  assert.equal(newest.runnerAccess, "full");
  assert.equal(newest.buildRunPolicy, "budgeted");
  assert.equal(newest.judgeModelId, "openai:gpt-5");
  assert.equal(newest.reviewerModelId, "anthropic:claude-opus-4-6");
  assert.deepEqual(JSON.parse(newest.modelIds), [
    "openai:gpt-5",
    "anthropic:claude-opus-4-6",
    "anthropic:claude-sonnet-4-6#high",
    "google:gemini-2.5-pro",
  ]);
  assert.deepEqual(JSON.parse(newest.buildWorkers ?? "[]"), [
    { modelId: "anthropic:claude-sonnet-4-6", reasoningEffort: "high" },
    { modelId: "google:gemini-2.5-pro", reasoningEffort: "default" },
  ]);

  const paused = getDiscussionById(runnerBuildDiscussionId("run-paused"));
  assert.ok(paused);
  assert.equal(paused.status, "stopped");
  assert.equal(paused.runnerAccess, "ask");
  assert.equal(paused.runnerToken, null);

  const older = getDiscussionById(runnerBuildDiscussionId("run-older"));
  assert.ok(older);
  assert.equal(older.topic, "Build run-older");
  assert.equal(older.status, "completed");
  assert.equal(older.runnerAccess, "project");
  assert.equal(older.runnerToken, null);

  // Opening the attached discussion in memory resolves the tab's launcher token automatically.
  const resolved = withResolvedRunnerToken(newest, storage);
  assert.equal(resolved?.runnerUrl, "http://127.0.0.1:43124");
  assert.equal(resolved?.runnerToken, "tab-only-launcher-token-xyz");
  // Persisted record remains token-free.
  assert.equal(getDiscussionById(newest.id)?.runnerToken, null);
  clearLauncherSession(storage);
});

await test("discoverAndAttachRunnerBuilds is idempotent and updates status, runnerUrl, and newer updatedAt without leaking tokens", async () => {
  __resetClientStoreForTests();

  const preExisting: Discussion = {
    id: "user-created-uuid-1",
    topic: "Original local discussion",
    mode: "build",
    effort: "high",
    status: "running",
    modelIds: JSON.stringify(["openai:gpt-5"]),
    judgeModelId: "openai:gpt-5",
    reviewerModelId: null,
    buildWorkers: null,
    attachmentIds: null,
    runnerUrl: "http://127.0.0.1:40001",
    runnerToken: null,
    runnerAccess: "full",
    nativeBuildRunId: "run-existing",
    currentRound: 0,
    maxRounds: 0,
    convergenceScore: null,
    createdAt: "2026-11-25T08:00:00.000Z",
    updatedAt: "2026-11-25T08:05:00.000Z",
  };
  insertDiscussion(preExisting);

  const connection1: NativeRunnerConnection = {
    source: "launcher",
    url: "http://127.0.0.1:40002",
    token: "launcher-token-1",
  };

  const buildsPass1: NativeBuildReference[] = [
    {
      runId: "run-existing",
      projectId: "user-created-uuid-1",
      state: "running",
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T08:04:00.000Z", // older than existing updatedAt
    },
    {
      runId: "run-new",
      projectId: "other-proj",
      state: "running",
      createdAt: "2026-11-25T08:10:00.000Z",
      updatedAt: "2026-11-25T08:11:00.000Z",
    },
  ];

  const pass1 = await discoverAndAttachRunnerBuilds(connection1, {
    fetchImpl: makeFakeFetch({
      builds: buildsPass1,
      projections: {
        "run-new": makeProjection("run-new", { initialObjective: "Second run" }),
      },
    }),
  });

  assert.equal(pass1.attached.length, 1);
  assert.equal(pass1.allRunnerBuilds.length, 2);
  assert.equal(listDiscussions().length, 2);
  const existingAfterPass1 = getDiscussionById("user-created-uuid-1");
  assert.equal(existingAfterPass1?.runnerUrl, "http://127.0.0.1:40002");
  assert.equal(existingAfterPass1?.updatedAt, "2026-11-25T08:05:00.000Z"); // kept newer timestamp
  assert.equal(existingAfterPass1?.runnerToken, null);

  // Second pass: Runner moved port again and both builds transitioned states with newer updatedAt.
  const connection2: NativeRunnerConnection = {
    source: "launcher",
    url: "http://127.0.0.1:40099",
    token: "launcher-token-2",
  };
  const buildsPass2: NativeBuildReference[] = [
    {
      runId: "run-existing",
      projectId: "user-created-uuid-1",
      state: "completed",
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T08:30:00.000Z",
    },
    {
      runId: "run-new",
      projectId: "other-proj",
      state: "failed",
      createdAt: "2026-11-25T08:10:00.000Z",
      updatedAt: "2026-11-25T08:25:00.000Z",
    },
  ];

  const pass2 = await discoverAndAttachRunnerBuilds(connection2, {
    fetchImpl: makeFakeFetch({
      builds: buildsPass2,
      projections: {}, // should not need to refetch projections for already-attached runs
    }),
  });

  assert.equal(pass2.attached.length, 0);
  assert.equal(pass2.allRunnerBuilds.length, 2);
  assert.equal(listDiscussions().length, 2);

  const existingAfterPass2 = getDiscussionById("user-created-uuid-1");
  assert.equal(existingAfterPass2?.status, "completed");
  assert.equal(existingAfterPass2?.runnerUrl, "http://127.0.0.1:40099");
  assert.equal(existingAfterPass2?.updatedAt, "2026-11-25T08:30:00.000Z");
  assert.equal(existingAfterPass2?.runnerToken, null);

  const newAfterPass2 = getDiscussionById(runnerBuildDiscussionId("run-new"));
  assert.equal(newAfterPass2?.status, "failed");
  assert.equal(newAfterPass2?.runnerUrl, "http://127.0.0.1:40099");
  assert.equal(newAfterPass2?.updatedAt, "2026-11-25T08:25:00.000Z");
  assert.equal(newAfterPass2?.runnerToken, null);
});

await test("a 404 or failing build projection for one run does not break attaching other runs", async () => {
  __resetClientStoreForTests();

  const connection: NativeRunnerConnection = {
    source: "launcher",
    url: "http://127.0.0.1:43125",
    token: "launcher-secret-3",
  };

  const builds: NativeBuildReference[] = [
    {
      runId: "run-good-1",
      projectId: "p1",
      state: "running",
      createdAt: "2026-11-25T08:00:00.000Z",
      updatedAt: "2026-11-25T08:10:00.000Z",
    },
    {
      runId: "run-missing-404",
      projectId: "p2",
      state: "failed",
      createdAt: "2026-11-25T08:02:00.000Z",
      updatedAt: "2026-11-25T08:08:00.000Z",
    },
    {
      runId: "run-broken-500",
      projectId: "p3",
      state: "paused",
      createdAt: "2026-11-25T08:03:00.000Z",
      updatedAt: "2026-11-25T08:07:00.000Z",
    },
    {
      runId: "run-good-2",
      projectId: "p4",
      state: "completed",
      createdAt: "2026-11-25T08:01:00.000Z",
      updatedAt: "2026-11-25T08:05:00.000Z",
    },
  ];

  const fakeFetch = makeFakeFetch({
    builds,
    projections: {
      "run-good-1": makeProjection("run-good-1", { initialObjective: "Healthy active build" }),
      "run-missing-404": { status: 404, error: "Run not found" },
      "run-broken-500": { status: 500, error: "Corrupt projection" },
      "run-good-2": makeProjection("run-good-2", {
        status: "completed",
        initialObjective: "Healthy completed build",
      }),
    },
  });

  const { attached, allRunnerBuilds } = await discoverAndAttachRunnerBuilds(connection, {
    fetchImpl: fakeFetch,
  });

  assert.equal(attached.length, 2);
  assert.equal(allRunnerBuilds.length, 2);
  assert.deepEqual(
    attached.map((d) => d.nativeBuildRunId),
    ["run-good-1", "run-good-2"]
  );
  assert.equal(getDiscussionById(runnerBuildDiscussionId("run-missing-404")), undefined);
  assert.equal(getDiscussionById(runnerBuildDiscussionId("run-broken-500")), undefined);
  assert.equal(getDiscussionById(runnerBuildDiscussionId("run-good-1"))?.runnerToken, null);
  assert.equal(getDiscussionById(runnerBuildDiscussionId("run-good-2"))?.runnerToken, null);
});

await test("mapRunnerBuildStateToDiscussionStatus maps all states to valid DiscussionStatus values", () => {
  assert.equal(mapRunnerBuildStateToDiscussionStatus("created"), "pending");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("running"), "running");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("active"), "running");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("paused"), "stopped");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("blocked"), "stopped");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("stopping"), "stopped");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("stopped"), "stopped");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("completed"), "completed");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("done"), "completed");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("failed"), "failed");
  assert.equal(mapRunnerBuildStateToDiscussionStatus("cancelled"), "failed");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
