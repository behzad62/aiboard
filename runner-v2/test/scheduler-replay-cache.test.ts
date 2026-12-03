import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  rebuildSchedulerProjection,
  reduceSchedulerEvent,
  reduceSchedulerEventForReplay,
  type NewSchedulerEvent,
  type SchedulerProjection,
} from "../src/scheduler-store.js";
import { SqliteSchedulerStore } from "../src/sqlite-scheduler-store.js";

const plan = (runId: string): NewSchedulerEvent => ({
  runId,
  type: "plan.created",
  occurredAt: "2026-10-19T00:00:00.000Z",
  actor: { role: "architect", id: "architect_1" },
  idempotencyKey: "plan:1",
  payload: {
    revision: 1,
    tasks: [{ id: "task_1", objective: "Implement feature", dependencies: [], status: "planned", requiredCapabilities: [], attempt: 0 }],
  },
});
const transition = (runId: string, key: string, payload: Record<string, unknown>): NewSchedulerEvent => ({
  runId,
  type: "task.transitioned",
  occurredAt: "2026-10-19T00:00:01.000Z",
  actor: { role: "runner", id: "runner_1" },
  idempotencyKey: key,
  payload,
});

test("the replay cache sees appends from another store on the same database and returns copies", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-replay-cache-"));
  const database = join(root, "scheduler.sqlite");
  const reader = new SqliteSchedulerStore(database);
  const writer = new SqliteSchedulerStore(database);
  try {
    writer.append(plan("run_1"));
    assert.equal(reader.readRun("run_1").length, 1);
    assert.equal(reader.readProjection("run_1")?.tasks.task_1?.status, "planned");

    writer.append(transition("run_1", "assign:1", { taskId: "task_1", status: "assigned", patch: { assignedWorkerId: "worker_1" } }));
    assert.deepEqual(reader.readRun("run_1", 1).map((event) => event.sequence), [2]);
    assert.equal(reader.readProjection("run_1")?.tasks.task_1?.status, "assigned");
    assert.deepEqual(reader.readProjection("run_1"), rebuildSchedulerProjection(writer.readRun("run_1")));

    // Callers own what they get back: changing it never reaches the next read.
    const events = reader.readRun("run_1");
    (events[0]!.payload as { revision: number }).revision = 99;
    reader.readProjection("run_1")!.tasks.task_1!.status = "failed";
    assert.equal((reader.readRun("run_1")[0]!.payload as { revision: number }).revision, 1);
    assert.equal(reader.readProjection("run_1")?.tasks.task_1?.status, "assigned");
  } finally {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused append leaves the cached replay unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-replay-cache-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append(plan("run_1"));
    const before = store.readProjection("run_1");
    assert.throws(() => store.append(transition("run_1", "bad:1", { taskId: "task_missing", status: "assigned", patch: {} })));
    assert.deepEqual(store.readProjection("run_1"), before);
    assert.equal(store.readRun("run_1").length, 1);
    store.append(transition("run_1", "assign:1", { taskId: "task_1", status: "assigned", patch: { assignedWorkerId: "worker_1" } }));
    assert.deepEqual(store.readProjection("run_1"), rebuildSchedulerProjection(store.readRun("run_1")));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rebuildSchedulerProjection returns an independent copy for identical events", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-replay-cache-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append(plan("run_1"));
    const first = rebuildSchedulerProjection(store.readRun("run_1"));
    first.tasks.task_1!.status = "failed";
    assert.equal(rebuildSchedulerProjection(store.readRun("run_1")).tasks.task_1?.status, "planned");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reduceSchedulerEventForReplay matches reduceSchedulerEvent byte-for-byte without mutating prior state", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-replay-cow-"));
  const store = new SqliteSchedulerStore(join(root, "scheduler.sqlite"));
  try {
    store.append(plan("run_cow"));
    store.append(transition("run_cow", "assign:1", { taskId: "task_1", status: "assigned", patch: { assignedWorkerId: "worker_1", attempt: 1 } }));
    store.append(transition("run_cow", "run:1", { taskId: "task_1", status: "running", patch: {} }));
    store.append({
      runId: "run_cow",
      type: "provider.health_changed",
      occurredAt: "2026-10-19T00:00:03.000Z",
      actor: { role: "runner", id: "runtime-router" },
      idempotencyKey: "health:1",
      payload: { state: { providerId: "anthropic", status: "healthy", consecutiveFailures: 0, updatedAt: 1_000 } },
    });
    store.append(transition("run_cow", "fail:1", { taskId: "task_1", status: "failed", patch: { failureReason: "timeout" } }));
    store.append({
      runId: "run_cow",
      type: "task.revised",
      occurredAt: "2026-10-19T00:00:05.000Z",
      actor: { role: "architect", id: "architect_1" },
      idempotencyKey: "revise:1",
      payload: { taskId: "task_1", revision: 2, patch: { objective: "Implement feature with retry" } },
    });
    const events = store.readRun("run_cow");
    let full: SchedulerProjection | undefined;
    let cow: SchedulerProjection | undefined;
    for (const event of events) {
      const priorSnapshot = cow ? structuredClone(cow) : undefined;
      full = reduceSchedulerEvent(full, event);
      const nextCow = reduceSchedulerEventForReplay(cow, event);
      if (priorSnapshot) {
        assert.deepEqual(cow, priorSnapshot, `copy-on-write replay must not mutate prior state on ${event.type}`);
      }
      assert.deepEqual(nextCow, full, `copy-on-write replay must match full reducer on ${event.type}`);
      cow = nextCow;
    }
    assert.deepEqual(rebuildSchedulerProjection(events), full);
    assert.deepEqual(store.readProjection("run_cow"), full);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("readRunSnapshot reuses cached replay on warm reads and invalidates on external SQLite tampering", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-replay-snapshot-"));
  const database = join(root, "scheduler.sqlite");
  const store = new SqliteSchedulerStore(database);
  const external = new DatabaseSync(database);
  try {
    store.append(plan("run_snap"));
    const first = store.readRunSnapshot("run_snap");
    const second = store.readRunSnapshot("run_snap");
    assert.strictEqual(first.projection, second.projection);
    assert.strictEqual(first.events, second.events);
    assert.equal(first.projection?.tasks.task_1?.status, "planned");

    // Local append bumps localWriteVersion and returns updated snapshot immediately.
    store.append(transition("run_snap", "assign:1", { taskId: "task_1", status: "assigned", patch: { assignedWorkerId: "worker_1" } }));
    const afterAppend = store.readRunSnapshot("run_snap");
    assert.equal(afterAppend.events.length, 2);
    assert.equal(afterAppend.projection?.tasks.task_1?.status, "assigned");

    // External in-place tampering on another SQLite connection increments PRAGMA data_version
    // and forces a full re-validation/re-read even within FULL_REPLAY_INTERVAL_MS.
    external.prepare("UPDATE scheduler_events SET payload_json = ? WHERE run_id = ? AND sequence = 2").run(
      JSON.stringify({ taskId: "task_missing", status: "assigned", patch: {} }),
      "run_snap",
    );
    assert.throws(() => store.readRunSnapshot("run_snap"), /Unknown task task_missing/i);
  } finally {
    external.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
