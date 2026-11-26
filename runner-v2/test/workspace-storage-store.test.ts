import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ControlServer } from "../src/control-server.js";
import { RunSupervisor } from "../src/run-supervisor.js";
import { SqliteEventStore } from "../src/sqlite-event-store.js";
import { WorkspaceStorageError, WorkspaceStorageStore } from "../src/workspace-storage-store.js";

test("WorkspaceStorageStore persists store, discussions, benchmarks, and artifacts with strict validation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiboard-ws-store-"));
  try {
    const store = new WorkspaceStorageStore(join(dir, "workspace-store"));

    assert.equal(await store.loadStore(), null);
    await store.saveStore('{"discussions":[]}');
    assert.equal(await store.loadStore(), '{"discussions":[]}');

    await store.saveDiscussionFile("disc-1", "discussion.json", '{"id":"disc-1"}');
    await store.saveDiscussionFile("disc-1", "build/checkpoint.json", '{"wave":2}');
    assert.deepEqual(await store.listDiscussionIds(), ["disc-1"]);
    assert.equal(await store.loadDiscussionFile("disc-1", "discussion.json"), '{"id":"disc-1"}');
    assert.equal(await store.loadDiscussionFile("disc-1", "build/checkpoint.json"), '{"wave":2}');

    await store.deleteDiscussionFile("disc-1", "build/checkpoint.json");
    assert.equal(await store.loadDiscussionFile("disc-1", "build/checkpoint.json"), null);
    await store.deleteDiscussion("disc-1");
    assert.deepEqual(await store.listDiscussionIds(), []);

    await store.saveBenchmarkRun("run:alpha/1".replace("/", "-"), '{"runs":[]}');
    assert.deepEqual(await store.listBenchmarkRunIds(), ["run:alpha-1"]);
    assert.equal(await store.loadBenchmarkRun("run:alpha-1"), '{"runs":[]}');
    await store.deleteBenchmarkRun("run:alpha-1");
    assert.deepEqual(await store.listBenchmarkRunIds(), []);

    const bytes = new Uint8Array([0, 1, 2, 254, 255]);
    const ref = await store.saveProviderArtifact("art-1", bytes);
    assert.equal(ref, "provider-artifact:art-1");
    const loaded = await store.loadProviderArtifact("art-1");
    assert.deepEqual(loaded, bytes);
    await store.deleteProviderArtifact("art-1");
    assert.equal(await store.loadProviderArtifact("art-1"), null);

    await assert.rejects(
      () => store.loadDiscussionFile("../escape", "discussion.json"),
      (err: unknown) => err instanceof WorkspaceStorageError && err.code === "invalid_storage_key"
    );
    await assert.rejects(
      () => store.saveDiscussionFile("disc-1", "../evil.json", "{}"),
      (err: unknown) => err instanceof WorkspaceStorageError && err.code === "invalid_storage_key"
    );
    await assert.rejects(
      () => store.loadBenchmarkRun(".."),
      (err: unknown) => err instanceof WorkspaceStorageError && err.code === "invalid_storage_key"
    );
    for (const badId of ["CON", "nul.json", "COM1", "foo.", "...", "a*b", "😀".repeat(25)]) {
      await assert.rejects(
        () => store.saveBenchmarkRun(badId, "{}"),
        (err: unknown) => err instanceof WorkspaceStorageError && err.code === "invalid_storage_key",
        `Expected ${JSON.stringify(badId)} to be rejected`
      );
    }

    // Symlink/junction escape refusal: a linked folder under discussions/ must be refused.
    const outsideDir = join(dir, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "discussion.json"), '{"secret":true}', "utf8");
    const discussionsDir = join(dir, "workspace-store", "discussions");
    mkdirSync(discussionsDir, { recursive: true });
    const linkPath = join(discussionsDir, "linked-disc");
    symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(
      () => store.loadDiscussionFile("linked-disc", "discussion.json"),
      (err: unknown) => err instanceof WorkspaceStorageError && err.code === "unsafe_storage_path"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ControlServer /v2/storage endpoints round-trip workspace data and allow DELETE CORS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiboard-ws-http-"));
  const eventStore = new SqliteEventStore(join(dir, "events.sqlite"));
  const supervisor = new RunSupervisor(eventStore);
  const workspaceStorage = new WorkspaceStorageStore(join(dir, "workspace-store"));
  const token = "test-workspace-storage-token";
  const server = new ControlServer({
    supervisor,
    token,
    workspaceStorage,
    runnerInfo: { projectPath: dir, nodeVersion: process.versions.node },
    bootstrapRun: async () => ({ baselineRevision: "abc", baselineRef: "refs/heads/main" }),
  });

  try {
    const { url: base } = await server.start(0);
    const auth = { Authorization: `Bearer ${token}` };

    const health = await fetch(`${base}/v2/health`, { headers: auth });
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { capabilities: { workspaceStorage?: boolean } };
    assert.equal(healthJson.capabilities.workspaceStorage, true);

    const preflight = await fetch(`${base}/v2/storage/discussions/d1`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "DELETE",
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /\bDELETE\b/);

    const infoRes = await fetch(`${base}/v2/storage/info`, { headers: auth });
    assert.equal(infoRes.status, 200);
    const info = (await infoRes.json()) as { root: string; available: boolean };
    assert.equal(info.available, true);
    assert.equal(info.root, workspaceStorage.rootDirectory);

    const putStore = await fetch(`${base}/v2/storage/store`, {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ blob: '{"version":2}' }),
    });
    assert.equal(putStore.status, 200);
    const getStore = await fetch(`${base}/v2/storage/store`, { headers: auth });
    assert.deepEqual(await getStore.json(), { blob: '{"version":2}' });

    const putDisc = await fetch(`${base}/v2/storage/discussions/chat-42/files?path=${encodeURIComponent("messages.json")}`, {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ blob: '[{"id":"m1"}]' }),
    });
    assert.equal(putDisc.status, 200);
    const listDisc = await fetch(`${base}/v2/storage/discussions`, { headers: auth });
    assert.deepEqual(await listDisc.json(), { ids: ["chat-42"] });
    const getDisc = await fetch(`${base}/v2/storage/discussions/chat-42/files?path=${encodeURIComponent("messages.json")}`, {
      headers: auth,
    });
    assert.deepEqual(await getDisc.json(), { blob: '[{"id":"m1"}]' });

    const badPath = await fetch(`${base}/v2/storage/discussions/chat-42/files?path=${encodeURIComponent("../../secret")}`, {
      headers: auth,
    });
    assert.equal(badPath.status, 400);

    const delDisc = await fetch(`${base}/v2/storage/discussions/chat-42`, {
      method: "DELETE",
      headers: auth,
    });
    assert.equal(delDisc.status, 200);
    const listAfterDel = await fetch(`${base}/v2/storage/discussions`, { headers: auth });
    assert.deepEqual(await listAfterDel.json(), { ids: [] });

    const putBench = await fetch(`${base}/v2/storage/benchmarks/bench-9`, {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ blob: '{"run":"bench-9"}' }),
    });
    assert.equal(putBench.status, 200);
    const getBench = await fetch(`${base}/v2/storage/benchmarks/bench-9`, { headers: auth });
    assert.deepEqual(await getBench.json(), { blob: '{"run":"bench-9"}' });

    const putArt = await fetch(`${base}/v2/storage/provider-artifacts/bin-1`, {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/octet-stream" },
      body: new Uint8Array([10, 20, 30]),
    });
    assert.equal(putArt.status, 200);
    assert.deepEqual(await putArt.json(), { storageRef: "provider-artifact:bin-1" });
    const getArt = await fetch(`${base}/v2/storage/provider-artifacts/bin-1`, { headers: auth });
    assert.equal(getArt.status, 200);
    assert.deepEqual(new Uint8Array(await getArt.arrayBuffer()), new Uint8Array([10, 20, 30]));
  } finally {
    await server.close();
    supervisor.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
