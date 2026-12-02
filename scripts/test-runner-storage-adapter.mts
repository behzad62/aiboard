/**
 * Unit tests for RunnerStorageAdapter, probeRunnerStorage, createAdapter("runner"),
 * getActiveStorageInfo, and syncRunnerStorageAdapter.
 *
 * Run: npx tsx scripts/test-runner-storage-adapter.mts
 */

import assert from "node:assert/strict";
import {
  IndexedDBAdapter,
  RunnerStorageAdapter,
  createAdapter,
  probeRunnerStorage,
  type KeyValueStorage,
} from "../lib/client/storage-adapter";
import { StorageProviderArtifactSink } from "../lib/client/provider-artifacts";
import {
  clearLauncherSession,
  storeLauncherSession,
} from "../lib/client/local-runner-handoff";
import {
  __clearClientStoreForTests,
  __resetClientStoreForTests,
  __setAdapterForTests,
  applyHomeMirror,
  exportStore,
  getActiveStorageInfo,
  getBenchmarkRuns,
  getBenchmarkSuites,
  getBuildMemory,
  getDiscussionById,
  getMessagesForDiscussion,
  getModelStats,
  getProviderKeys,
  onStoreReady,
  syncRunnerStorageAdapter,
} from "../lib/client/store";

interface FakeRunnerStorageServer {
  root: string;
  token: string;
  available: boolean;
  storeBlob: string | null;
  discussions: Map<string, Map<string, string>>;
  benchmarks: Map<string, string>;
  artifacts: Map<string, Uint8Array>;
  requests: Array<{ method: string; path: string }>;
  fetchImpl: typeof fetch;
}

function createFakeRunnerStorageServer(options: {
  root?: string;
  token?: string;
  available?: boolean;
} = {}): FakeRunnerStorageServer {
  const state: FakeRunnerStorageServer = {
    root: options.root ?? "C:\\Users\\tester\\AppData\\Local\\AIBoard\\workspace-store",
    token: options.token ?? "test-runner-token",
    available: options.available ?? true,
    storeBlob: null,
    discussions: new Map(),
    benchmarks: new Map(),
    artifacts: new Map(),
    requests: [],
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init?.method ?? "GET").toUpperCase();
      state.requests.push({ method, path: `${url.pathname}${url.search}` });

      const headers = new Headers(init?.headers);
      if (headers.get("Authorization") !== `Bearer ${state.token}`) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!state.available) {
        return new Response(
          JSON.stringify({ code: "workspace_storage_unavailable", error: "Not available" }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      }

      const rawSegments = url.pathname.split("/").filter(Boolean);
      const segments = rawSegments.map((s) => decodeURIComponent(s));

      if (segments[0] !== "v2" || segments[1] !== "storage") {
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      }

      if (segments.length === 3 && segments[2] === "info" && method === "GET") {
        return new Response(JSON.stringify({ root: state.root, available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (segments.length === 3 && segments[2] === "store") {
        if (method === "GET") {
          return new Response(JSON.stringify({ blob: state.storeBlob }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { blob: string };
          state.storeBlob = body.blob;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      if (segments.length === 3 && segments[2] === "discussions" && method === "GET") {
        const ids = Array.from(state.discussions.keys()).sort();
        return new Response(JSON.stringify({ ids }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (segments.length === 4 && segments[2] === "discussions" && method === "DELETE") {
        state.discussions.delete(segments[3]!);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (segments.length === 5 && segments[2] === "discussions" && segments[4] === "files") {
        const discussionId = segments[3]!;
        const relPath = url.searchParams.get("path") ?? "";
        if (method === "GET") {
          const blob = state.discussions.get(discussionId)?.get(relPath) ?? null;
          return new Response(JSON.stringify({ blob }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { blob: string };
          let files = state.discussions.get(discussionId);
          if (!files) {
            files = new Map();
            state.discussions.set(discussionId, files);
          }
          files.set(relPath, body.blob);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "DELETE") {
          state.discussions.get(discussionId)?.delete(relPath);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      if (segments.length === 3 && segments[2] === "benchmarks" && method === "GET") {
        const ids = Array.from(state.benchmarks.keys()).sort();
        return new Response(JSON.stringify({ ids }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (segments.length === 4 && segments[2] === "benchmarks") {
        const runId = segments[3]!;
        if (method === "GET") {
          const blob = state.benchmarks.get(runId) ?? null;
          return new Response(JSON.stringify({ blob }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { blob: string };
          state.benchmarks.set(runId, body.blob);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "DELETE") {
          state.benchmarks.delete(runId);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      if (segments.length === 4 && segments[2] === "provider-artifacts") {
        const artifactId = segments[3]!;
        if (method === "GET") {
          const bytes = state.artifacts.get(artifactId);
          if (!bytes) {
            return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
          }
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return new Response(copy, {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        if (method === "PUT") {
          assert.equal(headers.get("Content-Type"), "application/octet-stream");
          const rawBody = init?.body;
          let bytes: Uint8Array;
          if (rawBody instanceof Uint8Array) {
            bytes = rawBody.slice();
          } else if (rawBody instanceof ArrayBuffer) {
            bytes = new Uint8Array(rawBody.slice(0));
          } else {
            throw new Error(`Unexpected binary body type: ${typeof rawBody}`);
          }
          state.artifacts.set(artifactId, bytes);
          return new Response(
            JSON.stringify({ storageRef: `provider-artifact:${encodeURIComponent(artifactId)}` }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (method === "DELETE") {
          state.artifacts.delete(artifactId);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      return new Response(JSON.stringify({ error: "Unknown route" }), { status: 404 });
    }) as typeof fetch,
  };
  return state;
}

class MemoryKv implements KeyValueStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

try {
  // 1. probeRunnerStorage success, 404 fallback, and network error fallback.
  {
    const server = createFakeRunnerStorageServer();
    const info = await probeRunnerStorage(
      { url: "http://127.0.0.1:43123/", token: server.token },
      server.fetchImpl
    );
    assert.deepEqual(info, { root: server.root, available: true });

    const olderServer = createFakeRunnerStorageServer({ available: false });
    assert.equal(
      await probeRunnerStorage(
        { url: "http://127.0.0.1:43123", token: olderServer.token },
        olderServer.fetchImpl
      ),
      null,
      "404 on older Runner must return null cleanly"
    );

    const networkFailFetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    assert.equal(
      await probeRunnerStorage(
        { url: "http://127.0.0.1:43123", token: "tok" },
        networkFailFetch
      ),
      null,
      "network error must return null cleanly"
    );
    console.log("PASS probeRunnerStorage handles 200, 404, and network errors");
  }

  // 2. RunnerStorageAdapter full CRUD: store, discussions, benchmarks, provider artifacts.
  {
    const server = createFakeRunnerStorageServer();
    const adapter = new RunnerStorageAdapter(
      { url: "http://127.0.0.1:43123/", token: server.token },
      server.root,
      server.fetchImpl
    );
    assert.equal(adapter.kind, "runner");
    assert.equal(adapter.label(), `Runner folder (${server.root})`);

    // Main store
    assert.equal(await adapter.load(), null);
    await adapter.save('{"v":1,"encrypted":false,"data":"{}"}');
    assert.equal(await adapter.load(), '{"v":1,"encrypted":false,"data":"{}"}');

    // Discussions
    assert.deepEqual(await adapter.listDiscussionIds(), []);
    await adapter.saveDiscussionFile("disc:1", "discussion.json", '{"id":"disc:1"}');
    await adapter.saveDiscussionFile("disc:1", "build/checkpoint.json", '{"wave":2}');
    assert.deepEqual(await adapter.listDiscussionIds(), ["disc:1"]);
    assert.equal(await adapter.loadDiscussionFile("disc:1", "discussion.json"), '{"id":"disc:1"}');
    assert.equal(
      await adapter.loadDiscussionFile("disc:1", "build/checkpoint.json"),
      '{"wave":2}'
    );
    await adapter.deleteDiscussionFile("disc:1", "build/checkpoint.json");
    assert.equal(await adapter.loadDiscussionFile("disc:1", "build/checkpoint.json"), null);
    await adapter.deleteDiscussion("disc:1");
    assert.deepEqual(await adapter.listDiscussionIds(), []);

    // Benchmarks
    assert.deepEqual(await adapter.listBenchmarkRunIds(), []);
    await adapter.saveBenchmarkRun("run:alpha", '{"runs":[{"id":"run:alpha"}]}');
    assert.deepEqual(await adapter.listBenchmarkRunIds(), ["run:alpha"]);
    assert.equal(
      await adapter.loadBenchmarkRun("run:alpha"),
      '{"runs":[{"id":"run:alpha"}]}'
    );
    await adapter.deleteBenchmarkRun("run:alpha");
    assert.deepEqual(await adapter.listBenchmarkRunIds(), []);

    // Provider artifacts (raw binary + StorageProviderArtifactSink)
    assert.equal(await adapter.loadProviderArtifact("provider-artifact:missing"), null);
    const sink = new StorageProviderArtifactSink(adapter, () => "art:1");
    const ref = await sink.persist({
      bytes: new Uint8Array([10, 20, 30, 250, 255]),
      mimeType: "image/png",
      filename: "preview.png",
    });
    assert.equal(ref.storageRef, `provider-artifact:${encodeURIComponent("art:1")}`);
    const loadedBytes = await adapter.loadProviderArtifact(ref.storageRef);
    assert.deepEqual(Array.from(loadedBytes ?? []), [10, 20, 30, 250, 255]);
    await adapter.deleteProviderArtifact(ref.storageRef);
    assert.equal(await adapter.loadProviderArtifact(ref.storageRef), null);

    console.log("PASS RunnerStorageAdapter CRUD covers store, discussions, benchmarks, and artifacts");
  }

  // 3. createAdapter({ kind: "runner" }) probes launcher connection or falls back to IndexedDB.
  {
    clearLauncherSession(null);
    const fallbackOffline = await createAdapter({ kind: "runner", encryptionEnabled: false });
    assert.equal(fallbackOffline.kind, "indexeddb");

    const server = createFakeRunnerStorageServer({ token: "pair-tok-1" });
    storeLauncherSession(
      { port: 43210, instanceId: "inst-1", kind: "runner", sessionToken: server.token },
      null
    );
    const connected = await createAdapter(
      { kind: "runner", encryptionEnabled: false },
      server.fetchImpl
    );
    assert.equal(connected.kind, "runner");
    assert.ok(connected instanceof RunnerStorageAdapter);
    assert.equal(connected.rootPath, server.root);

    const oldServer = createFakeRunnerStorageServer({ token: server.token, available: false });
    const fallbackOld = await createAdapter(
      { kind: "runner", encryptionEnabled: false },
      oldServer.fetchImpl
    );
    assert.equal(fallbackOld.kind, "indexeddb");
    clearLauncherSession(null);
    console.log("PASS createAdapter('runner') connects when available and falls back to IndexedDB otherwise");
  }

  // 4. syncRunnerStorageAdapter loads existing Runner data WITHOUT overwriting it and preserves homeMirror.
  {
    __resetClientStoreForTests({
      discussions: [
        {
          id: "local-only-chat",
          topic: "Local browser chat that must not overwrite Runner",
          mode: "chat",
          effort: "medium",
          modelIds: '["openai:gpt-4o"]',
          judgeModelId: "openai:gpt-4o",
          status: "completed",
          currentRound: 1,
          maxRounds: 1,
          convergenceScore: null,
          createdAt: "2026-11-20T00:00:00.000Z",
          updatedAt: "2026-11-20T00:00:00.000Z",
        },
      ],
    });
    applyHomeMirror({
      providerKeys: [
        {
          providerId: "openai",
          baseURL: null,
          models: ["gpt-4o"],
          enabledModelIds: ["gpt-4o"],
          defaultModel: "gpt-4o",
          enabled: true,
          keyHint: "sk-...1234",
          runnerToken: null,
          runnerTokenHint: null,
          lastValidationSucceeded: true,
          lastValidatedAt: "2026-11-24T00:00:00.000Z",
          updatedAt: "2026-11-24T00:00:00.000Z",
        },
      ],
      customModels: [],
      settings: { defaultVerbosity: "concise" },
    });

    const server = createFakeRunnerStorageServer({
      root: "C:\\Users\\tester\\workspace-store-existing",
      token: "tok-existing",
    });
    server.storeBlob = JSON.stringify({
      v: 1,
      encrypted: false,
      data: JSON.stringify({
        storageSchemaVersion: 2,
        discussionStorage: { version: 1 },
        discussions: [],
        messages: [],
        finalResults: [],
        attachments: [],
        buildFiles: [],
        buildCheckpoints: [],
        contextBlobs: [],
        buildMemories: [],
        modelStats: [
          {
            modelId: "openai:gpt-4o",
            tasksCompleted: 3,
            firstPassRate: 1,
            attempts: 3,
            passes: 3,
            updatedAt: "2026-11-24T00:00:00.000Z",
          },
        ],
      }),
    });
    server.discussions.set(
      "runner-chat-1",
      new Map([
        [
          "discussion.json",
          JSON.stringify({
            version: 1,
            discussionId: "runner-chat-1",
            discussion: {
              id: "runner-chat-1",
              topic: "Authoritative Runner chat",
              mode: "chat",
              effort: "medium",
              modelIds: '["openai:gpt-4o"]',
              judgeModelId: "openai:gpt-4o",
              status: "completed",
              currentRound: 1,
              maxRounds: 1,
              convergenceScore: null,
              createdAt: "2026-11-24T00:00:00.000Z",
              updatedAt: "2026-11-24T00:00:00.000Z",
            },
            updatedAt: "2026-11-24T00:00:00.000Z",
          }),
        ],
        [
          "messages.json",
          JSON.stringify([
            {
              id: "msg-runner-1",
              discussionId: "runner-chat-1",
              round: 1,
              modelId: "openai:gpt-4o",
              role: "assistant",
              content: "Hello from Runner storage",
              createdAt: "2026-11-24T00:00:01.000Z",
            },
          ]),
        ],
      ])
    );

    storeLauncherSession(
      { port: 43211, instanceId: "inst-2", kind: "runner", sessionToken: server.token },
      null
    );

    let readyNotifications = 0;
    const stopReady = onStoreReady(() => {
      readyNotifications += 1;
    });

    const syncRes = await syncRunnerStorageAdapter(server.fetchImpl);
    stopReady();

    assert.deepEqual(syncRes, {
      connected: true,
      switched: true,
      loadedExisting: true,
      migratedLocal: false,
      rootPath: server.root,
    });
    assert.ok(readyNotifications >= 1, "notifyReady must fire when loading Runner data");
    assert.equal(getDiscussionById("runner-chat-1")?.topic, "Authoritative Runner chat");
    assert.equal(getDiscussionById("local-only-chat"), undefined);
    assert.equal(getMessagesForDiscussion("runner-chat-1")[0]?.content, "Hello from Runner storage");
    assert.equal(getModelStats().length, 1);
    assert.equal(getProviderKeys()[0]?.providerId, "openai", "homeMirror must be preserved");
    assert.deepEqual(getActiveStorageInfo(), {
      kind: "runner",
      label: `Runner folder (${server.root})`,
      rootPath: server.root,
    });
    assert.equal(
      server.requests.some((r) => r.method === "PUT"),
      false,
      "must not overwrite existing Runner data on switch"
    );

    // Calling again for the same url/root is an idempotent no-op.
    const requestCountBefore = server.requests.length;
    const secondRes = await syncRunnerStorageAdapter(server.fetchImpl);
    assert.deepEqual(secondRes, {
      connected: true,
      switched: false,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: server.root,
    });
    assert.equal(
      server.requests.length,
      requestCountBefore + 1,
      "second sync only probes info and returns immediately"
    );

    clearLauncherSession(null);
    console.log("PASS syncRunnerStorageAdapter loads existing Runner data without overwriting");
  }

  // 5. syncRunnerStorageAdapter migrates non-empty browser IndexedDB data when Runner storage is empty.
  {
    const idbKv = new MemoryKv();
    const idbAdapter = new IndexedDBAdapter(idbKv);
    const localRunBlob = JSON.stringify({
      version: 2,
      exportedAt: "2026-11-24T00:00:00.000Z",
      suites: [{ id: "suite-1", name: "Core Suite", cases: [] }],
      runs: [{ id: "run-1", suiteId: "suite-1", status: "completed", caseIds: [], metricValueIds: [], artifactIds: [] }],
    });
    await idbAdapter.saveBenchmarkRun("run-1", localRunBlob);

    __resetClientStoreForTests({
      discussions: [
        {
          id: "migrated-chat-1",
          topic: "Browser chat to migrate up to Runner",
          mode: "chat",
          effort: "medium",
          modelIds: '["openai:gpt-4o"]',
          judgeModelId: "openai:gpt-4o",
          status: "completed",
          currentRound: 1,
          maxRounds: 1,
          convergenceScore: null,
          createdAt: "2026-11-24T00:00:00.000Z",
          updatedAt: "2026-11-24T00:00:00.000Z",
        },
      ],
      messages: [
        {
          id: "migrated-msg-1",
          discussionId: "migrated-chat-1",
          round: 1,
          modelId: "openai:gpt-4o",
          role: "assistant",
          content: "Migrated message content",
          createdAt: "2026-11-24T00:00:01.000Z",
        },
      ],
      benchmarkSuites: [
        { id: "suite-1", name: "Core Suite" } as never,
      ],
      benchmarkRuns: [
        { id: "run-1", suiteId: "suite-1", status: "completed", caseIds: [], metricValueIds: [], artifactIds: [] } as never,
      ],
      modelStats: [
        {
          modelId: "anthropic:claude-sonnet-4-5",
          tasksCompleted: 2,
          attempts: 2,
          passes: 2,
          updatedAt: "2026-11-24T00:00:00.000Z",
        } as never,
      ],
      buildMemories: [
        {
          id: "mem-1",
          projectKey: "proj-a",
          discussionId: "migrated-chat-1",
          category: "convention",
          summary: "Use strict TypeScript",
          status: "active",
          evidence: [{ kind: "file", path: "tsconfig.json" }],
          createdAt: "2026-11-24T00:00:00.000Z",
          updatedAt: "2026-11-24T00:00:00.000Z",
          lastSeenAt: "2026-11-24T00:00:00.000Z",
        } as never,
      ],
    });
    __setAdapterForTests(idbAdapter);

    const emptyServer = createFakeRunnerStorageServer({
      root: "C:\\Users\\tester\\workspace-store-empty",
      token: "tok-migrate",
    });
    storeLauncherSession(
      { port: 43212, instanceId: "inst-3", kind: "runner", sessionToken: emptyServer.token },
      null
    );

    const migrateRes = await syncRunnerStorageAdapter(emptyServer.fetchImpl);
    assert.deepEqual(migrateRes, {
      connected: true,
      switched: true,
      loadedExisting: false,
      migratedLocal: true,
      rootPath: emptyServer.root,
    });
    assert.ok(emptyServer.storeBlob !== null, "main store.json must be flushed to Runner");
    assert.ok(
      emptyServer.discussions.get("migrated-chat-1")?.has("discussion.json"),
      "discussion.json must be migrated to Runner"
    );
    assert.ok(
      emptyServer.discussions.get("migrated-chat-1")?.has("messages.json"),
      "messages.json must be migrated to Runner"
    );
    assert.equal(
      emptyServer.benchmarks.get("run-1"),
      localRunBlob,
      "benchmark run blob must be migrated to Runner"
    );
    assert.equal(idbKv.values.has("config"), false, "must NOT persist kind:'runner' into IndexedDB");

    // Verify reloading from that Runner server restores every migrated item cleanly.
    __resetClientStoreForTests();
    const reloadRes = await syncRunnerStorageAdapter(emptyServer.fetchImpl);
    assert.equal(reloadRes.loadedExisting, true);
    assert.equal(getDiscussionById("migrated-chat-1")?.topic, "Browser chat to migrate up to Runner");
    assert.equal(getMessagesForDiscussion("migrated-chat-1")[0]?.content, "Migrated message content");
    assert.equal(getBenchmarkRuns()[0]?.id, "run-1");
    assert.equal(getBenchmarkSuites()[0]?.id, "suite-1");
    assert.equal(getModelStats()[0]?.modelId, "anthropic:claude-sonnet-4-5");
    assert.equal(getBuildMemory("mem-1")?.summary, "Use strict TypeScript");

    clearLauncherSession(null);
    console.log("PASS syncRunnerStorageAdapter migrates non-empty browser data once to empty Runner storage");
  }

  // 6. Both empty: switches cleanly to Runner without writing unnecessary junk.
  {
    __resetClientStoreForTests();
    const emptyServer = createFakeRunnerStorageServer({
      root: "C:\\Users\\tester\\workspace-store-both-empty",
      token: "tok-both-empty",
    });
    storeLauncherSession(
      { port: 43213, instanceId: "inst-4", kind: "runner", sessionToken: emptyServer.token },
      null
    );

    const res = await syncRunnerStorageAdapter(emptyServer.fetchImpl);
    assert.deepEqual(res, {
      connected: true,
      switched: true,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: emptyServer.root,
    });
    assert.equal(emptyServer.storeBlob, null, "must not write store.json when both sides are empty");
    assert.equal(
      emptyServer.requests.some((r) => r.method === "PUT"),
      false,
      "must not issue any PUT when both sides are empty"
    );
    assert.deepEqual(getActiveStorageInfo(), {
      kind: "runner",
      label: `Runner folder (${emptyServer.root})`,
      rootPath: emptyServer.root,
    });
    assert.equal(exportStore().discussions.length, 0);

    clearLauncherSession(null);
    console.log("PASS syncRunnerStorageAdapter switches cleanly without writing when both sides are empty");
  }

  // 7. Disconnected or older Runner leaves active storage on IndexedDB.
  {
    __resetClientStoreForTests();
    clearLauncherSession(null);
    const disconnectedRes = await syncRunnerStorageAdapter();
    assert.equal(disconnectedRes.connected, false);
    assert.equal(getActiveStorageInfo().kind, "indexeddb");
    assert.equal(getActiveStorageInfo().rootPath, null);

    const oldServer = createFakeRunnerStorageServer({ token: "tok-old", available: false });
    storeLauncherSession(
      { port: 43214, instanceId: "inst-5", kind: "runner", sessionToken: oldServer.token },
      null
    );
    const oldRes = await syncRunnerStorageAdapter(oldServer.fetchImpl);
    assert.equal(oldRes.connected, false);
    assert.equal(getActiveStorageInfo().kind, "indexeddb");
    clearLauncherSession(null);
    console.log("PASS syncRunnerStorageAdapter falls back cleanly when disconnected or on older Runner");
  }

  console.log("PASS all runner storage adapter tests");
} finally {
  clearLauncherSession(null);
  __clearClientStoreForTests();
}
