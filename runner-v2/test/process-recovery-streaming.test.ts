import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createExecutionGrantAuthority } from "../src/execution-grants.js";
import {
  combineProcessRecoveryRuntimes,
  createStreamingProcessRecoveryRuntime,
  recoveryScope,
  type RecoveryAuditRecord,
  type RecoveryTarget,
} from "../src/process-recovery.js";

const now = new Date("2026-09-15T00:00:00.000Z");
const capabilities = {
  tree_termination: "enforced", crash_cleanup: "enforced",
  verified_emptiness: "enforced", write_confinement: "unverified",
} as const;

function fixtureRecord() {
  return {
    revision: 7, sessionId: "stream-session", ownerId: "stream-owner", fencingToken: 4,
    leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(), runId: "run",
    agentSessionId: "worker:run:task:1", state: "backend_unavailable",
    cleanupOwner: "session_authority", effects: [],
    lease: { providerId: "oci-provider", invocationId: "stream-invocation" },
    backendBinding: {
      registryId: "registry", backendId: "stream-backend", implementationGeneration: "generation",
      implementationDigest: "a".repeat(64), attestationVersion: 1, attestationDigest: "b".repeat(64),
      capabilities, opaqueIdentity: "opaque-stream", birthFingerprint: { observedAt: now.toISOString(), discriminator: "birth-stream" },
      rootPid: 456, startedAt: now.toISOString(),
    },
    history: [{ state: "backend_unavailable", at: now.toISOString() }],
  };
}
test("streaming recovery projects exact provider/backend identity and semantic capabilities", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "aiboard-task11-streaming-project-"));
  const authority = createExecutionGrantAuthority({ clock: () => now });
  const record = fixtureRecord();
  try {
    const runtime = createStreamingProcessRecoveryRuntime({
      runtime: { canRecoverExceptional: () => true, cleanupOwnedSession: async () => ({ released: true as const }) },
      store: { readBySession: () => record as never, listSessionIds: () => [record.sessionId] },
      executionGrants: authority, permissionProfile: "full", workspacePath: root, clock: () => now,
    });
    const target = runtime.inspect("stream-invocation");
    assert.ok(target);
    assert.equal(target.scope.kind, "streaming");
    assert.equal(target.scope.logicalProcessId, record.sessionId);
    assert.equal(target.scope.sessionId, record.agentSessionId);
    assert.equal(target.scope.rootPid, 456);
    assert.match(target.scope.backendIdentity, /^[a-f0-9]{64}$/);
    assert.match(target.scope.birthFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(target.capabilities, capabilities);
    assert.deepEqual(target.backend, {
      backendId: "stream-backend", implementationDigest: "a".repeat(64), providerId: "oci-provider",
    });
  } finally {
    void authority.revokeAll("cleanup"); fs.rmSync(root, { recursive: true, force: true });
  }
});
test("streaming terminate uses one exact native recovery grant and verified cleanup", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "aiboard-task11-streaming-effect-"));
  const authority = createExecutionGrantAuthority({ clock: () => now });
  let record = fixtureRecord(); let cleanupCalls = 0; let authorityChecks = 0;
  const runtime = createStreamingProcessRecoveryRuntime({
    runtime: {
      canRecoverExceptional: () => true,
      cleanupOwnedSession: async (input) => {
        cleanupCalls += 1; input.assertAuthority?.(); authorityChecks += 1;
        assert.equal(authority.activeSnapshots().length, 1);
        record = { ...record, revision: record.revision + 1, state: "released",
          history: [...record.history, { state: "released", at: now.toISOString() }] };
        return { released: true as const };
      },
    },
    store: { readBySession: () => record as never, listSessionIds: () => [record.sessionId] },
    executionGrants: authority, permissionProfile: "full", workspacePath: root, clock: () => now,
  });
  try {
    const target = runtime.inspect("stream-invocation")!;
    const audit = {
      scope: recoveryScope(target), requestedAction: "terminate",
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    } as RecoveryAuditRecord;
    const result = await runtime.execute(audit, {
      userApproved: true, signal: new AbortController().signal, assertCurrent() {},
    });
    assert.equal(cleanupCalls, 1); assert.ok(authorityChecks >= 1);
    assert.equal(result.observation, "exited");
    assert.equal(result.cleanup.state, "verified_empty");
    assert.deepEqual(authority.activeSnapshots(), []);
  } finally {
    await authority.revokeAll("cleanup"); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("combined recovery fails closed on cross-kind invocation collision", () => {
  const target = (kind: "subprocess" | "streaming", logicalProcessId: string, marker: string): RecoveryTarget => ({
    scope: { kind, runId: "run", invocationId: "same", logicalProcessId, revision: 1,
      ownerId: "owner", fencingToken: 1, state: kind === "streaming" ? "outcome_unknown" : "orphaned",
      backendIdentity: marker.repeat(64), birthFingerprint: (marker === "1" ? "2" : "4").repeat(64) },
    owned: true, pendingEffects: false, capabilities, cleanup: { state: "pending" },
  });
  const subprocess = { inspect: () => target("subprocess", "sub", "1"),
    execute: async () => { throw Error("must not dispatch"); } } as never;
  const streaming = { inspect: () => target("streaming", "stream", "3"),
    execute: async () => { throw Error("must not dispatch"); } } as never;
  const combined = combineProcessRecoveryRuntimes(subprocess, streaming);
  assert.equal(combined.inspect("same"), undefined);
});


test("streaming recovery identity survives safe restart adoption generations", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "aiboard-task11-streaming-identity-"));
  const authority = createExecutionGrantAuthority({ clock: () => now });
  let record = fixtureRecord();
  const runtime = createStreamingProcessRecoveryRuntime({
    runtime: { canRecoverExceptional: () => true, cleanupOwnedSession: async () => ({ released: true as const }) },
    store: { readBySession: () => record as never, listSessionIds: () => [record.sessionId] },
    executionGrants: authority, permissionProfile: "full", workspacePath: root, clock: () => now,
  });
  try {
    const before = runtime.inspect("stream-invocation")!;
    record = { ...record, backendBinding: { ...record.backendBinding,
      registryId: "registry-after-restart", implementationGeneration: "generation-after-restart" } };
    const after = runtime.inspect("stream-invocation")!;
    assert.equal(before.scope.backendIdentity, after.scope.backendIdentity);
    assert.equal(before.scope.birthFingerprint, after.scope.birthFingerprint);
  } finally {
    void authority.revokeAll("cleanup"); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("streaming recovery list and listGradually scan linearly and fail closed on duplicate invocationIds", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "aiboard-task11-streaming-linear-"));
  const authority = createExecutionGrantAuthority({ clock: () => now });
  const records = new Map<string, ReturnType<typeof fixtureRecord>>();
  for (let i = 0; i < 40; i += 1) {
    const base = fixtureRecord();
    records.set(`stream-session-${i}`, {
      ...base,
      sessionId: `stream-session-${i}`,
      lease: { ...base.lease, invocationId: `stream-invocation-${i}` },
    });
  }
  // Two distinct sessions sharing the same invocationId must be excluded fail-closed.
  const dupA = fixtureRecord();
  const dupB = fixtureRecord();
  records.set("dup-a", { ...dupA, sessionId: "dup-a", lease: { ...dupA.lease, invocationId: "dup-inv" } });
  records.set("dup-b", { ...dupB, sessionId: "dup-b", lease: { ...dupB.lease, invocationId: "dup-inv" } });

  let reads = 0;
  let throwTamper = false;
  const runtime = createStreamingProcessRecoveryRuntime({
    runtime: { canRecoverExceptional: () => true, cleanupOwnedSession: async () => ({ released: true as const }) },
    store: {
      listSessionIds: () => [...records.keys()],
      readBySession: (sessionId) => {
        reads += 1;
        if (throwTamper) throw new Error("tampered streaming record");
        return records.get(sessionId) as never;
      },
    },
    executionGrants: authority,
    permissionProfile: "full",
    workspacePath: root,
    clock: () => now,
  });
  try {
    const listed = runtime.list!();
    assert.equal(listed.length, 40, "unique streaming sessions returned; duplicate invocationId excluded fail-closed");
    assert.equal(listed.some((target) => target.scope.invocationId === "dup-inv"), false);
    assert.equal(reads, records.size, "list() must read each session once (O(N), not O(N^2))");

    reads = 0;
    let yieldedDuringGradual = false;
    const gradualPromise = runtime.listGradually!();
    setImmediate(() => { yieldedDuringGradual = true; });
    const gradual = await gradualPromise;
    assert.equal(yieldedDuringGradual, true, "listGradually() yields to the event loop between batches");
    assert.equal(gradual.length, 40);
    assert.equal(gradual.some((target) => target.scope.invocationId === "dup-inv"), false);
    assert.equal(reads, records.size, "listGradually() must read each session once (O(N), not O(N^2))");
    assert.equal(runtime.inspect("dup-inv"), undefined, "inspect() still fails closed on duplicate invocationId");

    // Overlapping listGradually() calls coalesce onto one scan, whereas listUnsettled() always starts fresh.
    reads = 0;
    const [g1, g2, unsettled] = await Promise.all([
      runtime.listGradually!(),
      runtime.listGradually!(),
      runtime.listUnsettled!(),
    ]);
    assert.equal(g1, g2, "overlapping listGradually() calls share one in-flight scan");
    assert.equal(unsettled.length, 40);
    assert.equal(reads, records.size * 2, "listUnsettled() starts its own fresh scan without joining gradualList");

    // A sequential listGradually() starts a new scan.
    reads = 0;
    await runtime.listGradually!();
    assert.equal(reads, records.size, "sequential listGradually() starts a fresh scan");

    // Tamper errors propagate fail-closed on both list() and listGradually() without wedging gradualList.
    throwTamper = true;
    assert.throws(() => runtime.list!(), /tampered streaming record/);
    await assert.rejects(() => runtime.listGradually!(), /tampered streaming record/);
    throwTamper = false;
    reads = 0;
    const recovered = await runtime.listGradually!();
    assert.equal(recovered.length, 40, "subsequent listGradually() succeeds after a rejected scan");
    assert.equal(reads, records.size);
  } finally {
    void authority.revokeAll("cleanup"); fs.rmSync(root, { recursive: true, force: true });
  }
});
