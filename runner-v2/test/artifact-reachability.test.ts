import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ArtifactStore } from "../src/artifact-store.js";
import { ArtifactReachabilityGuard } from "../src/artifact-reachability.js";
import { SqliteAgentSessionStore } from "../src/sqlite-agent-session-store.js";

test("global artifact deletion is disabled outside quiescent startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-live-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("checkpoint"), "application/json");
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
    await artifacts.verify(artifact.hash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("quiescent global scan retains a shared artifact and deletes it after its final reference is gone", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-shared-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("checkpoint"), "application/json");
    const durable = join(root, "builds", "other-run", "evidence.json");
    mkdirSync(join(root, "builds", "other-run"), { recursive: true });
    writeFileSync(durable, JSON.stringify({ artifactHash: artifact.hash }));
    const guard = new ArtifactReachabilityGuard(root, artifacts);

    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
      await artifacts.verify(artifact.hash);
      unlinkSync(durable);
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), true);
    });
    await assert.rejects(artifacts.verify(artifact.hash), /not found/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unknown durable state is retained conservatively and can be retried after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-retry-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("checkpoint"), "application/json");
    const unknown = join(root, "unknown-state");
    mkdirSync(unknown);
    writeFileSync(join(unknown, "legacy-record.bin"), Buffer.from(`legacy:${artifact.hash}`));
    const first = new ArtifactReachabilityGuard(root, artifacts);
    await first.runQuiescent(async () => {
      await first.prepareReachabilityIndex();
      assert.equal(await first.removeIfGloballyUnreachable(artifact.hash), false);
    });
    rmSync(unknown, { recursive: true, force: true });

    const restarted = new ArtifactReachabilityGuard(root, artifacts);
    await restarted.runQuiescent(async () => {
      await restarted.prepareReachabilityIndex();
      assert.equal(await restarted.removeIfGloballyUnreachable(artifact.hash), true);
    });
    await assert.rejects(artifacts.verify(artifact.hash), /not found/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one quiescent index serves a deletion batch and ignores cleanup self-references", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-batch-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const database = join(root, "builds", "run_1", "sessions.sqlite");
  mkdirSync(join(root, "builds", "run_1"), { recursive: true });
  const guard = new ArtifactReachabilityGuard(root, artifacts);
  const store = new SqliteAgentSessionStore(database, artifacts, {
    deleteArtifactIfGloballyUnreachable: (hash) =>
      guard.removeIfGloballyUnreachable(hash),
  });
  try {
    await store.create({
      sessionId: "worker:run_1:task:1",
      runId: "run_1",
      actor: { role: "worker", id: "worker_1" },
      occurredAt: "2026-07-14T00:00:00.000Z",
    });
    await store.checkpoint("worker:run_1:task:1", {
      messages: [{ id: "assistant_1", role: "assistant", content: [{ type: "text", text: "one" }] }],
      turns: 1,
      seenCallIds: [],
    }, "2026-07-14T00:00:01.000Z");
    const firstHash = store.events("worker:run_1:task:1")[1]!.artifactHash!;
    await store.checkpoint("worker:run_1:task:1", {
      messages: [{ id: "assistant_2", role: "assistant", content: [{ type: "text", text: "two" }] }],
      turns: 2,
      seenCallIds: [],
    }, "2026-07-14T00:00:02.000Z");

    await guard.runQuiescent(async () => {
      await store.compactRun("run_1");
      await artifacts.verify(firstHash);
      await guard.prepareReachabilityIndex();
      await store.compactRun("run_1");
      assert.equal(guard.scanCount, 1);
    });
    await assert.rejects(artifacts.verify(firstHash), /not found/i);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("nested references from a durable root artifact retain their target", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-nested-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const target = await artifacts.put(Buffer.from("target"), "application/octet-stream");
    const rootArtifact = await artifacts.put(
      Buffer.from(JSON.stringify({ evidenceArtifactHashes: [target.hash] })),
      "application/json"
    );
    writeFileSync(join(root, "durable.json"), JSON.stringify({ changeSetArtifactHash: rootArtifact.hash }));
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(target.hash), false);
      assert.equal(guard.scanCount, 1);
    });
    await artifacts.verify(target.hash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a corrupt durable SQLite store reports the failed proof and deletes nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-corrupt-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("target"), "application/octet-stream");
    writeFileSync(
      join(root, "corrupt.sqlite"),
      Buffer.concat([Buffer.from("SQLite format 3\0", "binary"), Buffer.from("not-a-database")])
    );
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await assert.rejects(guard.prepareReachabilityIndex(), /artifact reachability scan failed/i);
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
    });
    await artifacts.verify(artifact.hash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an orphan SQLite companion file is scanned conservatively", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-orphan-wal-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("target"), "application/octet-stream");
    writeFileSync(join(root, "missing.sqlite-wal"), Buffer.from(`orphan:${artifact.hash}`));
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
    });
    await artifacts.verify(artifact.hash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown SQLite table named like Runner cleanup state still retains references", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-unknown-sqlite-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const databasePath = join(root, "unknown.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    const artifact = await artifacts.put(Buffer.from("target"), "application/octet-stream");
    database.exec("CREATE TABLE agent_artifact_cleanup (hash TEXT NOT NULL)");
    database.prepare("INSERT INTO agent_artifact_cleanup (hash) VALUES (?)").run(artifact.hash);
    database.close();

    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
    });
    await artifacts.verify(artifact.hash);
  } finally {
    try { database.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("a near-miss SQLite schema is not trusted as a Runner session store", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-near-miss-sqlite-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const database = new DatabaseSync(join(root, "near-miss.sqlite"));
  try {
    const artifact = await artifacts.put(Buffer.from("target"), "application/octet-stream");
    database.exec(`
      CREATE TABLE agent_session_events (
        session_id TEXT, event_type TEXT, payload_json TEXT, artifact_hash TEXT
      );
      CREATE TABLE agent_artifact_cleanup (hash TEXT);
      CREATE TABLE agent_compacted_checkpoint_idempotency (
        session_id TEXT, idempotency_key TEXT, payload_json TEXT, artifact_hash TEXT
      );
    `);
    database.prepare("INSERT INTO agent_artifact_cleanup (hash) VALUES (?)").run(artifact.hash);
    database.close();

    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), false);
    });
    await artifacts.verify(artifact.hash);
  } finally {
    try { database.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("verification checkouts are project content, not durable state: their npm workspace links do not fail the scan", async () => {
  // Tunnel run: every startup cleanup failed with "Artifact scan refuses symbolic link
  // ...\verification-workspaces\<run>\node_modules\@aiboard\client".
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-checkouts-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const artifact = await artifacts.put(Buffer.from("orphan"), "application/json");
    for (const checkout of ["verification-workspaces", "verifier-workspaces"]) {
      const modules = join(root, checkout, "run", "node_modules", "@scope");
      mkdirSync(modules, { recursive: true });
      mkdirSync(join(root, checkout, "run", "packages", "client"), { recursive: true });
      symlinkSync(join(root, checkout, "run", "packages", "client"), join(modules, "client"), "junction");
    }
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(artifact.hash), true);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a database left with a hot journal by a killed process is recovered, not a failed scan", async () => {
  // Tunnel run: a database killed mid-transaction failed every startup cleanup with "attempt to write a readonly
  // database"; a read-only connection cannot roll back a hot journal. (That run's database was a pre-FL2 job-host
  // fence lock; lock files are skipped by the scan since FL2, so this uses a store database.)
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-hot-journal-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const kept = await artifacts.put(Buffer.from("referenced"), "application/json");
    const orphan = await artifacts.put(Buffer.from("orphan"), "application/json");
    const live = join(root, "live.sqlite");
    const database = new DatabaseSync(live);
    database.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t(v TEXT);");
    database.prepare("INSERT INTO t VALUES (?)").run(kept.hash);
    database.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE;");
    for (let index = 0; index < 300; index += 1) database.prepare("INSERT INTO t VALUES (?)").run(`${orphan.hash}${"x".repeat(400)}`);
    const killed = join(root, "jobs");
    mkdirSync(killed);
    for (const suffix of ["", "-journal"]) copyFileSync(`${live}${suffix}`, join(killed, `process.sqlite${suffix}`));
    database.exec("ROLLBACK");
    database.close();
    rmSync(live);
    const guard = new ArtifactReachabilityGuard(root, artifacts);
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(kept.hash), false, "the committed reference is kept");
      assert.equal(await guard.removeIfGloballyUnreachable(orphan.hash), true, "the rolled-back rows are not references");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("schema-verified subprocess store, git-baselines, job logs, and non-artifact hashes do not slow or blow the byte cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-artifact-guard-perf-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  try {
    const kept = await artifacts.put(Buffer.from("kept-payload"), "application/json");
    const orphan = await artifacts.put(Buffer.from("orphan-payload"), "application/json");

    // A schema-verified subprocess-runtime.sqlite larger than maxBytes is skipped without blowing the byte cap.
    const buildDir = join(root, "builds", "run_big");
    mkdirSync(buildDir, { recursive: true });
    const subprocessDb = new DatabaseSync(join(buildDir, "subprocess-runtime.sqlite"));
    subprocessDb.exec("CREATE TABLE durable_processes (invocation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record_json TEXT NOT NULL, integrity TEXT NOT NULL)");
    const filler = "a".repeat(20_000);
    for (let i = 0; i < 4; i += 1) {
      subprocessDb.prepare("INSERT INTO durable_processes VALUES (?, ?, ?, ?)").run(
        `inv-${String(i).repeat(64).slice(0, 64)}`,
        1,
        JSON.stringify({ pad: filler, fakeHash: `${"b".repeat(63)}${i}` }),
        "c".repeat(64),
      );
    }
    subprocessDb.close();

    // git-baselines and managed-processes-job-host are excluded roots.
    mkdirSync(join(root, "git-baselines"), { recursive: true });
    writeFileSync(join(root, "git-baselines", "stat-cache.index"), Buffer.alloc(60_000, 0x61));
    mkdirSync(join(root, "managed-processes-job-host", "proc_1"), { recursive: true });
    writeFileSync(join(root, "managed-processes-job-host", "proc_1", "stdout.log"), "d".repeat(60_000));

    // A live durable file referencing `kept` plus bogus 64-hex hashes that do not exist in ArtifactStore.
    writeFileSync(
      join(buildDir, "durable.json"),
      JSON.stringify({ kept: kept.hash, bogus: ["e".repeat(64), "f".repeat(64)] }),
    );

    let getCalls = 0;
    const originalGet = artifacts.get.bind(artifacts);
    artifacts.get = async (hash: string) => {
      getCalls += 1;
      return await originalGet(hash);
    };

    // maxBytes is smaller than subprocess-runtime.sqlite + git-baselines + job logs,
    // proving they are excluded from scanning and byte-limit accounting.
    const guard = new ArtifactReachabilityGuard(root, artifacts, { maxBytes: 32 * 1024 });
    await guard.runQuiescent(async () => {
      await guard.prepareReachabilityIndex();
      assert.equal(await guard.removeIfGloballyUnreachable(kept.hash), false);
      assert.equal(await guard.removeIfGloballyUnreachable(orphan.hash), true);
    });
    assert.equal(getCalls, 1, "only the real existing artifact hash should be read via ArtifactStore.get");

    // Near-miss durable_processes store (extra column or table) is NOT skipped and retains referenced hashes.
    const kept2 = await artifacts.put(Buffer.from("kept-near-miss"), "application/json");
    const nearMiss = new DatabaseSync(join(buildDir, "near-miss.sqlite"));
    nearMiss.exec("CREATE TABLE durable_processes (invocation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record_json TEXT NOT NULL, integrity TEXT NOT NULL, extra TEXT)");
    nearMiss.prepare("INSERT INTO durable_processes VALUES (?, ?, ?, ?, ?)").run("id", 1, kept2.hash, "0".repeat(64), "x");
    nearMiss.close();
    const guard2 = new ArtifactReachabilityGuard(root, artifacts);
    await guard2.runQuiescent(async () => {
      await guard2.prepareReachabilityIndex();
      assert.equal(await guard2.removeIfGloballyUnreachable(kept2.hash), false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
