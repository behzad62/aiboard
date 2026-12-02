import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createExecutionGrantAuthority, ExecutionGrantError } from "../src/execution-grants.js";
import { createSessionAuthority, SessionAuthorityError } from "../src/session-authority.js";
import {
  HOST_LAUNCH_RECORD_VERSION,
  StreamingSessionStoreError,
  createInMemoryStreamingSessionStore,
  getStreamingSessionKernelWriter,
  parseHostLaunchRecord,
  openSqliteStreamingSessionStore,
} from "../src/streaming-session-store.js";

const now = "2026-08-30T00:00:00.000Z";

test("stageLaunch consumes the grant before an isolation effect and is alias-safe", async () => {
  const grants = createExecutionGrantAuthority({ clock: () => new Date(now) });
  const binding = {
    runId: "run-1", sessionId: "agent-1", actor: { role: "worker" as const, id: "worker-1" },
    toolName: "process.start", callId: "call-1", permissionProfile: "full" as const,
  };
  const grant = await grants.issue({
    ...binding, workspacePath: process.cwd(), access: [], externalApproved: false,
    destructiveApproved: false, networkApproved: false,
  });
  const authority = createSessionAuthority({
    grants, sessions: createInMemoryStreamingSessionStore(), clock: () => new Date(now),
  });
  const staged = authority.stageLaunch({ sessionId: "stream-1", launchId: "launch-1", grant, binding });
  assert.throws(() => grants.consume(grant, binding),
    (error) => error instanceof ExecutionGrantError && error.code === "grant_consumed");
  assert.throws(
    () => authority.stageLaunch({ sessionId: "stream-2", launchId: "launch-2", grant, binding }),
    (error) => error instanceof SessionAuthorityError && error.code === "launch_call_consumed",
  );
  assert.equal(JSON.stringify(staged), "{}");
});

test("staged authorization rejects forgery, identity mismatch, revocation, and expiry", async () => {
  let time = Date.parse(now); const grants = createExecutionGrantAuthority({ clock: () => new Date(time), ttlMs: 1_000 });
  const binding = { runId: "run-1", sessionId: "agent-1", actor: { role: "worker" as const, id: "worker-1" }, toolName: "process.start", callId: "call-1", permissionProfile: "full" as const };
  const grant = await grants.issue({ ...binding, workspacePath: process.cwd(), access: [], externalApproved: false, destructiveApproved: false, networkApproved: false });
  const authority = createSessionAuthority({ grants, sessions: createInMemoryStreamingSessionStore(), clock: () => new Date(time) });
  const staged = authority.stageLaunch({ sessionId: "stream-1", launchId: "launch-1", grant, binding });
  assert.throws(() => authority.validateStagedLaunch({} as typeof staged, { sessionId: "stream-1", launchId: "launch-1" }), (error) => error instanceof SessionAuthorityError && error.code === "launch_call_consumed");
  assert.throws(() => authority.validateStagedLaunch(staged, { sessionId: "stream-1", launchId: "wrong" }), (error) => error instanceof SessionAuthorityError && error.code === "binding_mismatch");
  await grants.revoke(grant, "cancelled");
  assert.throws(() => authority.validateStagedLaunch(staged, { sessionId: "stream-1", launchId: "launch-1" }), /grant_revoked/);
  const binding2 = { ...binding, callId: "call-2" }; const grant2 = await grants.issue({ ...binding2, workspacePath: process.cwd(), access: [], externalApproved: false, destructiveApproved: false, networkApproved: false });
  const staged2 = authority.stageLaunch({ sessionId: "stream-2", launchId: "launch-2", grant: grant2, binding: binding2 }); time += 2_000;
  assert.throws(() => authority.validateStagedLaunch(staged2, { sessionId: "stream-2", launchId: "launch-2" }), /grant_expired/);
});

test("host launch parser rejects forbidden recursive durable values", () => {
  const base = hostRecord();
  assert.equal(parseHostLaunchRecord(base).schemaVersion, HOST_LAUNCH_RECORD_VERSION);
  assert.throws(
    () => parseHostLaunchRecord({ ...base, command: { nested: { argv: ["secret"] } } }),
    (error) => error instanceof StreamingSessionStoreError &&
      ["unknown_field", "forbidden_durable_value"].includes(error.code),
  );
});

test("staged launch capabilities are issuer-scoped and reserve session ids", async () => {
  const grants = createExecutionGrantAuthority({ clock: () => new Date(now) });
  const base = { runId: "run-1", sessionId: "agent-1", actor: { role: "worker" as const, id: "worker-1" }, toolName: "process.start", permissionProfile: "full" as const };
  const firstBinding = { ...base, callId: "call-reserve-1" };
  const secondBinding = { ...base, callId: "call-reserve-2" };
  const first = await grants.issue({ ...firstBinding, workspacePath: process.cwd(), access: [], externalApproved: false, destructiveApproved: false, networkApproved: false });
  const second = await grants.issue({ ...secondBinding, workspacePath: process.cwd(), access: [], externalApproved: false, destructiveApproved: false, networkApproved: false });
  const issuing = createSessionAuthority({ grants, sessions: createInMemoryStreamingSessionStore(), clock: () => new Date(now) });
  const foreign = createSessionAuthority({ grants, sessions: createInMemoryStreamingSessionStore(), clock: () => new Date(now) });
  const staged = issuing.stageLaunch({ sessionId: "stream-reserved", launchId: "launch-reserved-1", grant: first, binding: firstBinding });
  assert.throws(
    () => foreign.validateStagedLaunch(staged, { sessionId: "stream-reserved", launchId: "launch-reserved-1" }),
    (error) => error instanceof SessionAuthorityError && error.code === "launch_call_consumed",
  );
  assert.throws(
    () => issuing.stageLaunch({ sessionId: "stream-reserved", launchId: "launch-reserved-2", grant: second, binding: secondBinding }),
    (error) => error instanceof SessionAuthorityError && error.code === "session_collision",
  );
  assert.throws(
    () => issuing.beginTransfer({ sessionId: "stream-reserved", grant: second, binding: secondBinding, lease: leaseBinding(), backendBinding: backendBinding(), envelope: { access: [], credentialNames: [], networkApproved: false, externalApproved: false, destructiveApproved: false } }),
    (error) => error instanceof SessionAuthorityError && error.code === "session_collision",
  );
});

test("host launch parser rejects impossible history, effects, and binding state", () => {
  const impossible = {
    ...hostRecord(), revision: 1, state: "cleanup_pending" as const,
    history: [{ state: "bound" as const, at: now }, { state: "cleanup_pending" as const, at: now }],
    effects: [{ effectId: "wrong-isolate", kind: "isolate" as const, status: "pending" as const, ownerId: "host:run-1", fencingToken: 99, createdAt: now },
      { effectId: "cleanup:launch-1", kind: "cleanup" as const, status: "pending" as const, ownerId: "host:run-1", fencingToken: 1, originOwnerId: "host:run-1", originFencingToken: 1, createdAt: now, takeovers: [] }],
  };
  assert.throws(
    () => parseHostLaunchRecord(impossible),
    (error) => error instanceof StreamingSessionStoreError && ["invalid_state", "invalid_effect"].includes(error.code),
  );
});

test("host launch effects are fenced, monotonic, idempotent, and capacity bounded", () => {
  const kernel = createInMemoryStreamingSessionStore({ maxHostLaunchRecords: 1 });
  const writer = getStreamingSessionKernelWriter(kernel);
  assert.equal(writer.prepareLaunch(hostRecord()).won, true);
  const isolated = writer.transitionLaunch({
    type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1,
    expectedRevision: 0, lease: leaseBinding(), at: now,
  });
  assert.equal(isolated.state, "isolated");
  assert.deepEqual(writer.transitionLaunch({
    type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1,
    expectedRevision: 0, lease: leaseBinding(), at: now,
  }), isolated);
  assert.throws(() => writer.transitionLaunch({
    type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 2,
    expectedRevision: 1, at: now,
  }), (error) => error instanceof StreamingSessionStoreError && error.code === "stale_fence");
  assert.throws(() => writer.prepareLaunch({ ...hostRecord(), launchId: "launch-2", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-2" }] }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "capacity_exceeded");
});

test("an expired host owner cannot advance a normal lifecycle effect", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  assert.throws(() => writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: "2026-08-30T00:02:00.000Z" }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "lease_expired");
  assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "prepared");
});

test("in-memory atomic adoption retains host ownership when session capacity is full", () => {
  const kernel = createInMemoryStreamingSessionStore({ maxRecords: 1 }); const writer = getStreamingSessionKernelWriter(kernel);
  writer.claim(activeSessionRecord("existing-session")); writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
  const host = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
  assert.throws(() => writer.commitAdoption({ launchId: "launch-1", ownerId: host.ownerId, fencingToken: host.fencingToken, expectedRevision: host.revision, at: now, sessionRecord: activeSessionRecord("stream-1") }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "capacity_exceeded");
  assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified"); assert.equal(kernel.store.readBySession("stream-1"), undefined);
});

test("finalizeLaunch atomically hands host ownership to one active session and consumes its alias once", async () => {
  const grants = createExecutionGrantAuthority({ clock: () => new Date(now) });
  const binding = { runId: "run-1", sessionId: "agent-1", actor: { role: "worker" as const, id: "worker-1" }, toolName: "process.start", callId: "call-1", permissionProfile: "full" as const };
  const grant = await grants.issue({ ...binding, workspacePath: process.cwd(), access: [], externalApproved: false, destructiveApproved: false, networkApproved: false });
  const kernel = createInMemoryStreamingSessionStore();
  const authority = createSessionAuthority({ grants, sessions: kernel, clock: () => new Date(now) });
  const staged = authority.stageLaunch({ sessionId: "stream-1", launchId: "launch-1", grant, binding });
  const stagedClaims = authority.validateStagedLaunch(staged, { sessionId: "stream-1", launchId: "launch-1" });
  const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: { ...outputCheckpointRecord(), ownerId: `session-authority:${stagedClaims.runId}:${stagedClaims.grantId}` } });
  const verified = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
  const finalize = { staged, launchId: "launch-1", sessionId: "stream-1", ownerId: verified.ownerId, fencingToken: verified.fencingToken, expectedRevision: verified.revision, lease: { leaseId: "lease-1", providerId: "fake", invocationId: "invoke-1", providerIdentity: "a".repeat(64), acquiredAt: now, access: [] }, backendBinding: backendBinding(), handshakeDigest: "b".repeat(64), envelope: { access: [], credentialNames: [], networkApproved: false, externalApproved: false, destructiveApproved: false } };
  for (const mismatch of [
    { ...finalize, launchId: "wrong-launch" },
    { ...finalize, lease: { ...finalize.lease, leaseId: "wrong-lease" } },
    { ...finalize, lease: { ...finalize.lease, invocationId: "wrong-invocation" } },
    { ...finalize, lease: { ...finalize.lease, acquiredAt: "2026-08-30T00:00:01.000Z" } },
    { ...finalize, backendBinding: { ...finalize.backendBinding, opaqueIdentity: "wrong-backend" } },
    { ...finalize, backendBinding: { ...finalize.backendBinding, implementationGeneration: "wrong-generation" } },
    { ...finalize, backendBinding: { ...finalize.backendBinding, attestationDigest: "e".repeat(64) } },
    { ...finalize, backendBinding: { ...finalize.backendBinding, rootPid: 43 } },
    { ...finalize, backendBinding: { ...finalize.backendBinding, birthFingerprint: { ...finalize.backendBinding.birthFingerprint, discriminator: "wrong-birth" } } },
    { ...finalize, handshakeDigest: "e".repeat(64) },
  ]) assert.throws(() => authority.finalizeLaunch(mismatch), (error) => error instanceof SessionAuthorityError && error.code === "binding_mismatch");
  const result = authority.finalizeLaunch(finalize);
  assert.equal(result.record.state, "active");
  assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handed_off");
  assert.throws(() => authority.finalizeLaunch({ staged, launchId: "launch-1", sessionId: "stream-1", ownerId: verified.ownerId, fencingToken: verified.fencingToken, expectedRevision: verified.revision, lease: result.record.lease, backendBinding: backendBinding(), handshakeDigest: "b".repeat(64), envelope: result.record.envelope }), (error) => error instanceof SessionAuthorityError && error.code === "launch_call_consumed");
  const operation = { sessionId: "stream-1", operation: "request" as const, requestAccess: [], credentialNames: [], networkApproved: false, externalApproved: false, destructiveApproved: false };
  const authorization = authority.authorizeLaunchOperation(operation);
  const copiedKernel = createInMemoryStreamingSessionStore(); getStreamingSessionKernelWriter(copiedKernel).claim(result.record);
  const foreign = createSessionAuthority({ grants, sessions: copiedKernel, clock: () => new Date(now) });
  assert.throws(() => foreign.assertOperationAuthorization(authorization, { ...operation, binding }),
    (error) => error instanceof SessionAuthorityError && error.code === "authorization_forged");
});

test("host cleanup is fenced through pending, blocked, expired-owner takeover, and released", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  let record = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, at: now });
  assert.equal(record.state, "cleanup_pending");
  const blockedFailure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  record = writer.transitionLaunch({ type: "settle_cleanup_blocked", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, blocker: blockedFailure, results: [{ resource: "host", identity: "host:launch-1", ownerId: "host:run-1", fencingToken: 1, status: "failed", failure: blockedFailure }], at: now });
  assert.equal(record.state, "cleanup_blocked");
  assert.throws(() => writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, newOwnerId: "recovery:1", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:02:00.000Z", at: "2026-08-30T00:00:30.000Z" }), (error) => error instanceof StreamingSessionStoreError && error.code === "lease_not_expired");
  record = writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, newOwnerId: "recovery:1", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:03:00.000Z", at: "2026-08-30T00:02:00.000Z" });
  const cleanup = record.effects.find((effect) => effect.kind === "cleanup")!;
  assert.throws(() => parseHostLaunchRecord({ ...record, effects: record.effects.map((effect) => effect.kind === "cleanup" ? { ...cleanup, takeovers: [{ ...cleanup.takeovers![0]!, fromOwnerId: "forged" }] } : effect) }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
  record = writer.transitionLaunch({ type: "settle_cleanup_cleaned", launchId: "launch-1", ownerId: "recovery:1", fencingToken: 2, expectedRevision: record.revision, results: [{ resource: "host", identity: "host:launch-1", ownerId: "recovery:1", fencingToken: 2, status: "succeeded" }], at: "2026-08-30T00:02:01.000Z" });
  assert.equal(record.state, "released"); assert.equal(record.cleanupOwner, "none");
});

test("kernel rejects a channel-only cleanup assertion for a fully bound launch without releasing ownership", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: { recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] } });
  assert.throws(() => writer.transitionLaunch({
    type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, at: now,
    resources: [{ resource: "channel", identity: "channel:80000af88202cc6a2970b7864ec660ac3ee64291fc00bfd0b912360c62050d39" }],
  }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
  const retained = kernel.store.readHostLaunch("launch-1")!;
  assert.equal(retained.state, "bound"); assert.equal(retained.ownerId, "host:run-1");
  assert.equal(retained.leaseBinding?.leaseId, "lease-1"); assert.equal(retained.backendBinding?.opaqueIdentity, "opaque-1");
});

test("parser refuses an unresolved cleanup fact authenticated only by a historical owner", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  let record = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, at: now, resources: [{ resource: "host", identity: "host:launch-1" }] });
  record = writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: record.revision, newOwnerId: "recovery:2", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:03:00.000Z", at: "2026-08-30T00:01:00.000Z" });
  const cleanup = record.effects.find((effect) => effect.kind === "cleanup")!;
  const stale = { ...record, effects: record.effects.map((effect) => effect.kind === "cleanup" ? { ...cleanup, resources: cleanup.resources!.map((fact) => ({ ...fact, ownerId: "host:run-1", fencingToken: 1 })) } : effect) };
  assert.throws(() => parseHostLaunchRecord(stale), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
});

test("cleanup ledger is exact, fully settled, and re-fences only unresolved duties on consecutive takeover", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: { recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] } });
  let record = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, at: now });
  const cleanup = record.effects.find((effect) => effect.kind === "cleanup")!; const facts = cleanup.resources!;
  assert.deepEqual(facts.map(({ resource, identity }) => ({ resource, identity })), [
    { resource: "host", identity: "host:launch-1" },
    { resource: "isolation_lease", identity: "lease:6e57ee9e9a077eef678d07fb49152ba73eb24dab6546330f3a297271a9121d83" },
    { resource: "channel", identity: "channel:80000af88202cc6a2970b7864ec660ac3ee64291fc00bfd0b912360c62050d39" },
    { resource: "output_checkpoint", identity: "checkpoint:stream-1" },
  ]);
  const malformed = [
    facts.slice(1),
    [...facts, { ...facts[0]!, resource: "not_a_resource" }],
    [...facts.slice(0, 3), { ...facts[0]! }],
    facts.map((fact, index) => index === 0 ? { ...fact, resource: "not_a_resource" } : fact),
    facts.map((fact, index) => index === 0 ? { ...fact, identity: "host:wrong" } : fact),
    facts.map((fact, index) => index === 0 ? { ...fact, ownerId: "wrong-owner" } : fact),
    facts.map((fact, index) => index === 0 ? { ...fact, fencingToken: 99 } : fact),
  ];
  for (const resources of malformed) assert.throws(() => parseHostLaunchRecord({ ...record, effects: record.effects.map((effect) => effect.kind === "cleanup" ? { ...effect, resources } : effect) }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
  const failure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  const firstResults = facts.map((fact) => ({ resource: fact.resource, identity: fact.identity, ownerId: fact.ownerId, fencingToken: fact.fencingToken, status: fact.resource === "host" ? "failed" : "succeeded", ...(fact.resource === "host" ? { failure } : {}) }));
  record = writer.transitionLaunch({ type: "settle_cleanup_blocked", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: record.revision, blocker: failure, results: firstResults, at: now });
  record = writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: record.revision, newOwnerId: "recovery:2", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:03:00.000Z", at: "2026-08-30T00:01:00.000Z" });
  let takeoverFacts = record.effects.find((effect) => effect.kind === "cleanup")!.resources!;
  assert.deepEqual(takeoverFacts.map((fact) => [fact.resource, fact.status, fact.ownerId, fact.fencingToken]), [
    ["host", "pending", "recovery:2", 2], ["isolation_lease", "succeeded", "host:run-1", 1],
    ["channel", "succeeded", "host:run-1", 1], ["output_checkpoint", "succeeded", "host:run-1", 1],
  ]);
  record = writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: "recovery:2", fencingToken: 2, expectedRevision: record.revision, newOwnerId: "recovery:3", newFencingToken: 3, ownerExpiresAt: "2026-08-30T00:04:00.000Z", at: "2026-08-30T00:03:00.000Z" });
  takeoverFacts = record.effects.find((effect) => effect.kind === "cleanup")!.resources!;
  assert.equal(takeoverFacts[0]?.ownerId, "recovery:3"); assert.equal(takeoverFacts[0]?.fencingToken, 3);
  const current = takeoverFacts[0]!;
  assert.throws(() => writer.transitionLaunch({ type: "settle_cleanup_cleaned", launchId: "launch-1", ownerId: "recovery:3", fencingToken: 3, expectedRevision: record.revision, results: [{ resource: current.resource, identity: current.identity, ownerId: "recovery:2", fencingToken: 2, status: "succeeded" }], at: "2026-08-30T00:03:01.000Z" }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
  record = writer.transitionLaunch({ type: "settle_cleanup_cleaned", launchId: "launch-1", ownerId: "recovery:3", fencingToken: 3, expectedRevision: record.revision, results: [{ resource: current.resource, identity: current.identity, ownerId: "recovery:3", fencingToken: 3, status: "succeeded" }], at: "2026-08-30T00:03:01.000Z" });
  assert.equal(record.state, "released"); assert.ok(record.effects.find((effect) => effect.kind === "cleanup")!.resources!.every((fact) => fact.status === "succeeded"));
});

test("cleanup failure parser accepts only the closed code-to-message schema", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel); writer.prepareLaunch(hostRecord());
  let record = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, at: now });
  const failure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  record = writer.transitionLaunch({ type: "settle_cleanup_blocked", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: record.revision, blocker: failure, results: [{ resource: "host", identity: "host:launch-1", ownerId: "host:run-1", fencingToken: 1, status: "failed", failure }], at: now });
  const cleanup = record.effects.find((effect) => effect.kind === "cleanup")!;
  for (const invalidFailure of [
    { code: "unknown_code", message: "Internal cleanup failed." },
    { code: "host_reconciliation_failed", message: "provider credential=B1_R6" },
    "legacy arbitrary failure text",
    { code: "host_reconciliation_failed", message: "Host reconciliation failed.", diagnostic: "stack=B1_R6" },
  ]) assert.throws(() => parseHostLaunchRecord({ ...record, effects: record.effects.map((effect) => effect.kind === "cleanup" ? { ...cleanup, blocker: invalidFailure, resources: cleanup.resources!.map((fact) => ({ ...fact, failure: invalidFailure })) } : effect) }), StreamingSessionStoreError);
});

test("impossible adoption pair leaves host ownership unchanged", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
  const host = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
  assert.throws(() => writer.commitAdoption({ launchId: "launch-1", ownerId: host.ownerId, fencingToken: host.fencingToken, expectedRevision: host.revision, at: now, sessionRecord: activeSessionRecord("wrong-session") }), (error) => error instanceof StreamingSessionStoreError && error.code === "identity_conflict");
  assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified");
  assert.equal(kernel.store.readBySession("wrong-session"), undefined);
});

test("expired pending cleanup supports consecutive fenced takeovers without lifecycle revival", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  let record = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, at: now });
  for (let fence = 2; fence <= 3; fence++) {
    record = writer.transitionLaunch({ type: "takeover_cleanup", launchId: "launch-1", ownerId: record.ownerId, fencingToken: record.fencingToken, expectedRevision: record.revision, newOwnerId: `recovery:${fence}`, newFencingToken: fence, ownerExpiresAt: `2026-08-30T00:0${fence + 1}:00.000Z`, at: `2026-08-30T00:0${fence}:00.000Z` });
    assert.equal(record.state, "cleanup_pending"); assert.equal(record.fencingToken, fence);
  }
  assert.equal(record.effects.find((effect) => effect.kind === "cleanup")!.takeovers!.length, 2);
});

test("adopted takeover atomically re-fences the exact output checkpoint", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.claim(activeSessionRecord("stream-1"));
  writer.claimOutputCheckpoint({ recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] });
  const taken = writer.takeoverAdoptedWithOutput({ sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, expectedRevision: 1, outputExpectedRevision: 0, newOwnerId: "recovery-owner", newFencingToken: 2, leaseExpiresAt: "2026-08-30T00:03:00.000Z", at: "2026-08-30T00:02:00.000Z" });
  assert.equal(taken.session.fencingToken, 2); assert.equal(taken.output.fencingToken, 2); assert.equal(taken.output.ownerId, "recovery-owner");
  assert.throws(() => writer.applyOutputCheckpoint({ type: "mark_outcome_unknown", sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, expectedRevision: 1, metadata: { stream: "stdout", sequence: 1, startOffset: 0, endOffset: 1, byteLength: 1, digest: "a".repeat(64) } }), (error) => error instanceof StreamingSessionStoreError && error.code === "stale_fence");
});

test("SQLite adopted takeover commits both fences or rolls back both", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-adopted-takeover-")); const path = join(root, "sessions.sqlite");
  let kernel = openSqliteStreamingSessionStore(path, Buffer.alloc(32, 5));
  try {
    let writer = getStreamingSessionKernelWriter(kernel); writer.claim(activeSessionRecord("stream-1"));
    writer.claimOutputCheckpoint({ recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] });
    const command = { sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, expectedRevision: 1, outputExpectedRevision: 0, newOwnerId: "recovery-owner", newFencingToken: 2, leaseExpiresAt: "2026-08-30T00:03:00.000Z", at: "2026-08-30T00:02:00.000Z" };
    assert.throws(() => writer.takeoverAdoptedWithOutput({ ...command, outputExpectedRevision: 99 }), /revision/i);
    assert.equal(kernel.store.readBySession("stream-1")?.fencingToken, 1); assert.equal(kernel.store.readOutputCheckpoint("stream-1")?.fencingToken, 1);
    writer.takeoverAdoptedWithOutput(command); kernel.store.close();
    kernel = openSqliteStreamingSessionStore(path, Buffer.alloc(32, 5)); writer = getStreamingSessionKernelWriter(kernel);
    assert.equal(kernel.store.readBySession("stream-1")?.fencingToken, 2); assert.equal(kernel.store.readOutputCheckpoint("stream-1")?.fencingToken, 2); void writer;
  } finally { try { kernel.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
});

test("SQLite host journal reopens with HMAC integrity and tamper fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-host-launch-")); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 4);
  try {
    let kernel = openSqliteStreamingSessionStore(path, key); getStreamingSessionKernelWriter(kernel).prepareLaunch(hostRecord()); kernel.store.close();
    kernel = openSqliteStreamingSessionStore(path, key); assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "prepared"); kernel.store.close();
    kernel = openSqliteStreamingSessionStore(path, key, { readOnly: true });
    assert.throws(() => getStreamingSessionKernelWriter(kernel).prepareLaunch({ ...hostRecord(), launchId: "launch-readonly", sessionId: "stream-readonly", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-readonly" }] }), /read-only/i);
    assert.throws(() => getStreamingSessionKernelWriter(kernel).transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now }), /read-only/i); kernel.store.close();
    const db = new DatabaseSync(path); db.prepare("UPDATE streaming_host_launches SET integrity = ? WHERE launch_id = ?").run("00", "launch-1"); db.close();
    kernel = openSqliteStreamingSessionStore(path, key); assert.throws(() => kernel.store.readHostLaunch("launch-1"), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record"); kernel.store.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("SQLite refuses a pre-marker output checkpoint instead of deriving an incomplete cleanup ledger", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-legacy-output-duty-")); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 19);
  let kernel = openSqliteStreamingSessionStore(path, key); let closed = false;
  try {
    const writer = getStreamingSessionKernelWriter(kernel); writer.prepareLaunch(hostRecord());
    writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
    writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
    writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
    kernel.store.close(); closed = true;
    const checkpoint = { recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] };
    const json = JSON.stringify(checkpoint); const integrity = createHmac("sha256", key).update(json).digest("hex"); const database = new DatabaseSync(path);
    database.prepare("INSERT INTO streaming_output_checkpoints (session_id, record_json, integrity, revision) VALUES (?, ?, ?, ?)").run("stream-1", json, integrity, 0); database.close();
    kernel = openSqliteStreamingSessionStore(path, key); closed = false;
    assert.throws(() => kernel.store.readHostLaunch("launch-1"), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
    assert.throws(() => getStreamingSessionKernelWriter(kernel).transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_effect");
    const inspect = new DatabaseSync(path, { readOnly: true }); try { const row = inspect.prepare("SELECT record_json FROM streaming_host_launches WHERE launch_id = ?").get("launch-1") as { record_json: string }; assert.equal(JSON.parse(row.record_json).state, "bound"); } finally { inspect.close(); }
  } finally { if (!closed) try { kernel.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
});

test("SQLite refuses an ambiguous legacy bound host before cleanup can release its possible channel", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-legacy-bound-channel-")); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 21);
  let kernel = openSqliteStreamingSessionStore(path, key); let closed = false;
  try {
    kernel.store.close(); closed = true;
    const legacy = legacyBoundHostRecord(); const json = JSON.stringify(legacy); const integrity = createHmac("sha256", key).update(json).digest("hex");
    const database = new DatabaseSync(path);
    database.prepare("INSERT INTO streaming_host_launches (launch_id, record_json, integrity, revision) VALUES (?, ?, ?, ?)").run(legacy.launchId, json, integrity, legacy.revision);
    database.close();
    const before = readRawHostRow(path, legacy.launchId);
    kernel = openSqliteStreamingSessionStore(path, key); closed = false;
    let refusal: unknown;
    try {
      const read = kernel.store.readHostLaunch(legacy.launchId)!;
      const writer = getStreamingSessionKernelWriter(kernel);
      const pending = writer.transitionLaunch({ type: "begin_cleanup", launchId: read.launchId, ownerId: read.ownerId, fencingToken: read.fencingToken, expectedRevision: read.revision, at: now });
      const resources = pending.effects.find((effect) => effect.kind === "cleanup")!.resources!;
      writer.transitionLaunch({ type: "settle_cleanup_cleaned", launchId: pending.launchId, ownerId: pending.ownerId, fencingToken: pending.fencingToken, expectedRevision: pending.revision, results: resources.map((resource) => ({ resource: resource.resource, identity: resource.identity, ownerId: resource.ownerId, fencingToken: resource.fencingToken, status: "succeeded" })), at: now });
    } catch (error) { refusal = error; }
    const after = readRawHostRow(path, legacy.launchId);
    const durable = JSON.parse(after.record_json) as { state: string; ownerId: string; backendBinding?: unknown };
    assert.ok(refusal instanceof StreamingSessionStoreError && refusal.code === "unsupported_active_version",
      `ambiguous legacy row reached ${JSON.stringify({ state: durable.state, ownerId: durable.ownerId, backendRetained: Boolean(durable.backendBinding) })}`);
    assert.deepEqual(after, before);
  } finally { if (!closed) try { kernel.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
});

test("every marker-relevant active legacy host generation is refused instead of laundered", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  const boundaries: unknown[] = [kernel.store.readHostLaunch("launch-1")];
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  boundaries.push(kernel.store.readHostLaunch("launch-1"));
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
  boundaries.push(kernel.store.readHostLaunch("launch-1"));
  writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
  boundaries.push(kernel.store.readHostLaunch("launch-1"));
  let cleanup = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 6, at: now });
  boundaries.push(cleanup);
  const failure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  cleanup = writer.transitionLaunch({ type: "settle_cleanup_blocked", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: cleanup.revision, blocker: failure, results: cleanup.effects.find((effect) => effect.kind === "cleanup")!.resources!.map((resource) => ({ resource: resource.resource, identity: resource.identity, ownerId: resource.ownerId, fencingToken: resource.fencingToken, status: "failed", failure })), at: now });
  boundaries.push(cleanup);
  for (const boundary of boundaries) assert.throws(
    () => parseHostLaunchRecord({ ...(boundary as object), schemaVersion: 1 }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "unsupported_active_version",
  );
});

test("new host generation permits exact pre-channel bound cleanup but requires markers before later progress", () => {
  const preChannelKernel = createInMemoryStreamingSessionStore(); const preChannel = getStreamingSessionKernelWriter(preChannelKernel);
  preChannel.prepareLaunch(hostRecord());
  preChannel.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  preChannel.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  preChannel.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  const pending = preChannel.transitionLaunch({ type: "begin_cleanup", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  assert.deepEqual(pending.effects.find((effect) => effect.kind === "cleanup")!.resources!.map((resource) => resource.resource), ["host", "isolation_lease"]);

  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
  assert.throws(() => writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, handshakeDigest: "b".repeat(64), at: now }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_state");
  assert.equal(kernel.store.readHostLaunch("launch-1")?.revision, 3);
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
  assert.throws(() => writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, handshakeDigest: "b".repeat(64), at: now }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_state");
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
  assert.equal(writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now }).state, "handshake_verified");
});

test("marker history cannot swap or backdate channel and checkpoint acquisition", () => {
  const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
  writer.prepareLaunch(hostRecord());
  writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: "2026-08-30T00:00:01.000Z" });
  writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: "2026-08-30T00:00:02.000Z" });
  writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: "2026-08-30T00:00:03.000Z" });
  writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: "2026-08-30T00:00:04.000Z" });
  writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: "2026-08-30T00:00:05.000Z", record: outputCheckpointRecord() });
  const marked = kernel.store.readHostLaunch("launch-1")!;
  assert.throws(() => parseHostLaunchRecord({ ...marked, channelAcquisitionStartedAt: marked.outputCheckpointCreatedAt, outputCheckpointCreatedAt: marked.channelAcquisitionStartedAt }),
    (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_state");
});

test("valid-HMAC legacy rows refuse read, list, transition, and write-fault paths without changing bytes", async () => {
  for (const operation of ["read", "list", "transition", "before_write", "after_write"] as const) {
    const root = await mkdtemp(join(tmpdir(), `runner-v2-legacy-refusal-${operation}-`)); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 22);
    let kernel = openSqliteStreamingSessionStore(path, key); let closed = false;
    try {
      kernel.store.close(); closed = true;
      const legacy = legacyBoundHostRecord(); const json = JSON.stringify(legacy); const integrity = createHmac("sha256", key).update(json).digest("hex"); const database = new DatabaseSync(path);
      database.prepare("INSERT INTO streaming_host_launches (launch_id, record_json, integrity, revision) VALUES (?, ?, ?, ?)").run(legacy.launchId, json, integrity, legacy.revision);
      if (operation === "before_write") database.exec("CREATE TRIGGER legacy_before_write BEFORE UPDATE ON streaming_host_launches BEGIN SELECT RAISE(ABORT, 'legacy before write'); END");
      if (operation === "after_write") database.exec("CREATE TRIGGER legacy_after_write AFTER UPDATE ON streaming_host_launches BEGIN SELECT RAISE(ABORT, 'legacy after write'); END");
      database.close(); const before = readRawHostRow(path, legacy.launchId);
      kernel = openSqliteStreamingSessionStore(path, key); closed = false;
      const invoke = () => operation === "read" ? kernel.store.readHostLaunch(legacy.launchId)
        : operation === "list" ? kernel.store.listHostLaunchIds()
          : getStreamingSessionKernelWriter(kernel).transitionLaunch({ type: "begin_cleanup", launchId: legacy.launchId, ownerId: legacy.ownerId, fencingToken: legacy.fencingToken, expectedRevision: legacy.revision, at: now });
      assert.throws(invoke, (error) => error instanceof StreamingSessionStoreError && error.code === "unsupported_active_version", operation);
      assert.deepEqual(readRawHostRow(path, legacy.launchId), before, operation);
      kernel.store.close(); closed = true; kernel = openSqliteStreamingSessionStore(path, key); closed = false;
      assert.throws(() => kernel.store.readHostLaunch(legacy.launchId), (error) => error instanceof StreamingSessionStoreError && error.code === "unsupported_active_version", `${operation}: reopen`);
      assert.deepEqual(readRawHostRow(path, legacy.launchId), before, `${operation}: reopen bytes`);
    } finally { if (!closed) try { kernel.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
  }
});

test("SQLite adoption faults expose only wholly pre- or post-adoption state", async () => {
  for (const point of ["before_session_insert", "after_session_insert", "before_launch_handoff_update", "after_launch_handoff_update", "before_commit", "after_commit"] as const) {
    const root = await mkdtemp(join(tmpdir(), `runner-v2-adoption-${point}-`)); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 9);
    let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
    try {
      let fired = false;
      kernel = openSqliteStreamingSessionStore(path, key, { adoptionFault: (actual) => { if (!fired && actual === point) { fired = true; throw new Error(`fault:${point}`); } } }); const writer = getStreamingSessionKernelWriter(kernel);
      writer.prepareLaunch(hostRecord()); writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now }); writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now }); writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now }); writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now }); writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() }); const host = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
      const adoption = { launchId: "launch-1", ownerId: host.ownerId, fencingToken: 1, expectedRevision: host.revision, at: now, sessionRecord: activeSessionRecord("stream-1") };
      assert.throws(() => writer.commitAdoption(adoption), new RegExp(`fault:${point}`));
      assert.equal(kernel.store.readBySession("stream-1") !== undefined, point === "after_commit"); assert.equal(kernel.store.readHostLaunch("launch-1")?.state, point === "after_commit" ? "handed_off" : "handshake_verified");
      if (point === "after_commit") assert.equal(writer.commitAdoption(adoption).launch.state, "handed_off");
    } finally { try { kernel?.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
  }
});

test("SQLite reopen after every host boundary retains one exact owner and state", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-host-boundaries-")); const path = join(root, "sessions.sqlite"); const key = Buffer.alloc(32, 6);
  let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    kernel = openSqliteStreamingSessionStore(path, key); getStreamingSessionKernelWriter(kernel).prepareLaunch(hostRecord()); kernel.store.close();
    const commands = [
      { type: "bind_isolation", expectedRevision: 0, lease: leaseBinding() },
      { type: "begin_launch", expectedRevision: 1 },
      { type: "bind_backend", expectedRevision: 2, backendBinding: backendBinding() },
      { type: "begin_channel", expectedRevision: 3 },
    ];
    for (const command of commands) {
      kernel = openSqliteStreamingSessionStore(path, key); getStreamingSessionKernelWriter(kernel).transitionLaunch({ ...command, launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, at: now }); kernel.store.close();
      kernel = openSqliteStreamingSessionStore(path, key); const record = kernel.store.readHostLaunch("launch-1")!; assert.equal(record.ownerId, "host:run-1"); assert.equal(record.fencingToken, 1); kernel.store.close();
    }
    kernel = openSqliteStreamingSessionStore(path, key); getStreamingSessionKernelWriter(kernel).claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() }); kernel.store.close();
    kernel = openSqliteStreamingSessionStore(path, key); assert.equal(kernel.store.readHostLaunch("launch-1")?.outputCheckpointCreatedAt, now); getStreamingSessionKernelWriter(kernel).transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now }); kernel.store.close();
    kernel = openSqliteStreamingSessionStore(path, key); assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified"); kernel.store.close();
  } finally { try { kernel?.store.close(); } catch {} await rm(root, { recursive: true, force: true }); }
});

test("durable SQL tables contain metadata only and reject every payload capability category", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-durable-scan-")); const path = join(root, "sessions.sqlite");
  const kernel = openSqliteStreamingSessionStore(path, Buffer.alloc(32, 3));
  let closed = false;
  try {
    const writer = getStreamingSessionKernelWriter(kernel);
    writer.prepareLaunch(hostRecord()); writer.claim(activeSessionRecord("scan-session"));
    writer.claimOutputCheckpoint({ recordKind: "runner.output-checkpoint", schemaVersion: 1, revision: 0, sessionId: "scan-session", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active", streams: [{ stream: "stdout", lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] });
    for (const key of ["grant", "authorization", "command", "argv", "env", "secret", "credentials", "payload", "endpoint", "port", "channel", "writer", "handle", "capability"]) {
      assert.throws(() => writer.prepareLaunch({ ...hostRecord(), [key]: "B1_PRIVATE_SENTINEL" }), StreamingSessionStoreError);
    }
    kernel.store.close(); closed = true; const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'streaming_%'").all() as Array<{ name: string }>;
      assert.ok(tables.length >= 3);
      const serialized = JSON.stringify(tables.flatMap(({ name }) => { assert.match(name, /^streaming_[a-z_]+$/); return db.prepare(`SELECT * FROM ${name}`).all(); }));
      assert.doesNotMatch(serialized, /B1_PRIVATE_SENTINEL|"(?:argv|command|env|secret|payload|endpoint|port|channel|writer|handle|capability)"/);
    } finally { db.close(); }
  } finally { if (!closed) kernel.store.close(); await rm(root, { recursive: true, force: true }); }
});

test("a late backend binding is kept only by blocked cleanup of the pending launch it answers", () => {
  const owner = { launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1 } as const;
  const late = "2026-08-30T00:00:10.000Z";
  const failure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  const refused = (code: string) => (error: unknown) => error instanceof StreamingSessionStoreError && error.code === code;
  const blockedCleanup = (phase: "prepared" | "isolated" | "launching") => {
    const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
    writer.prepareLaunch(hostRecord());
    if (phase !== "prepared") writer.transitionLaunch({ type: "bind_isolation", ...owner, expectedRevision: 0, lease: leaseBinding(), at: now });
    if (phase === "launching") {
      writer.transitionLaunch({ type: "begin_launch", ...owner, expectedRevision: 1, at: now });
      assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: 2, backendBinding: backendBinding(), at: now }), refused("invalid_state"),
        "a launch that is not in cleanup binds through bind_backend only");
    }
    let record = writer.transitionLaunch({ type: "begin_cleanup", ...owner, expectedRevision: kernel.store.readHostLaunch("launch-1")!.revision, at: now });
    assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: record.revision, backendBinding: backendBinding(), at: now }), refused("invalid_state"),
      "pending cleanup is still being worked by its owner");
    const results = record.effects.find((effect) => effect.kind === "cleanup")!.resources!.map((fact) => ({ resource: fact.resource, identity: fact.identity, ownerId: fact.ownerId, fencingToken: fact.fencingToken, status: fact.resource === "host" ? "failed" : "succeeded", ...(fact.resource === "host" ? { failure } : {}) }));
    record = writer.transitionLaunch({ type: "settle_cleanup_blocked", ...owner, expectedRevision: record.revision, blocker: failure, results, at: now });
    assert.equal(record.state, "cleanup_blocked");
    return { kernel, writer, record };
  };

  const prepared = blockedCleanup("prepared");
  assert.throws(() => prepared.writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: prepared.record.revision, backendBinding: backendBinding(), at: late }), refused("invalid_state"),
    "no isolation lease, so no launch could have created a backend");
  const isolated = blockedCleanup("isolated");
  assert.throws(() => isolated.writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: isolated.record.revision, backendBinding: backendBinding(), at: late }), refused("invalid_effect"),
    "a record that never began a launch has no launch for a backend to answer");

  const { kernel, writer, record: blocked } = blockedCleanup("launching");
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, fencingToken: 2, expectedRevision: blocked.revision, backendBinding: backendBinding(), at: late }), refused("stale_fence"));
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: blocked.revision, backendBinding: { ...backendBinding(), opaqueIdentity: "" }, at: late }));
  const bound = writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: blocked.revision, backendBinding: backendBinding(), at: late });
  assert.equal(bound.state, "cleanup_pending");
  assert.deepEqual(bound.backendBinding, backendBinding());
  assert.deepEqual(bound.history.slice(-2).map((entry) => entry.state), ["cleanup_blocked", "cleanup_pending"]);
  const launch = bound.effects.find((effect) => effect.kind === "launch")!;
  assert.equal(launch.status, "acknowledged"); assert.equal(launch.acknowledgedAt, late);
  const cleanup = bound.effects.find((effect) => effect.kind === "cleanup")!;
  assert.equal(cleanup.status, "pending");
  assert.deepEqual(cleanup.resources!.map((fact) => [fact.resource, fact.status]), [["host", "pending"], ["isolation_lease", "succeeded"]],
    "the obligations are unchanged; only the unresolved host duty is begun again");
  assert.deepEqual(kernel.store.readHostLaunch("launch-1"), bound, "the binding is durable");
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: blocked.revision, backendBinding: backendBinding(), at: late }), refused("invalid_state"),
    "a replay finds the cleanup already reopened and changes nothing");
  assert.deepEqual(kernel.store.readHostLaunch("launch-1"), bound);

  // The parser accepts a backend binding outside "bound" only through that exact late reopening of blocked cleanup.
  assert.throws(() => parseHostLaunchRecord({ ...blocked, backendBinding: backendBinding() }), refused("invalid_state"));
  assert.throws(() => parseHostLaunchRecord({ ...bound, effects: bound.effects.map((effect) => effect.kind === "launch" ? { ...effect, acknowledgedAt: now } : effect) }), refused("invalid_effect"));
  assert.throws(() => parseHostLaunchRecord({ ...bound, effects: bound.effects.map((effect) => effect.kind === "launch" ? { ...effect, status: "pending", acknowledgedAt: undefined } : effect) }), refused("invalid_state"));

  const host = cleanup.resources!.find((fact) => fact.resource === "host")!;
  const reblocked = writer.transitionLaunch({ type: "settle_cleanup_blocked", ...owner, expectedRevision: bound.revision, blocker: failure, results: [{ resource: "host", identity: host.identity, ownerId: host.ownerId, fencingToken: host.fencingToken, status: "failed", failure }], at: late });
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: reblocked.revision, backendBinding: { ...backendBinding(), opaqueIdentity: "opaque-2" }, at: late }), refused("identity_conflict"),
    "a late binding never replaces the backend already bound");
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: reblocked.revision, backendBinding: backendBinding(), at: late }), refused("identity_conflict"));
  const retried = writer.transitionLaunch({ type: "begin_cleanup", ...owner, expectedRevision: reblocked.revision, at: late });
  const retry = retried.effects.find((effect) => effect.kind === "cleanup")!.resources!.find((fact) => fact.resource === "host")!;
  const released = writer.transitionLaunch({ type: "settle_cleanup_cleaned", ...owner, expectedRevision: retried.revision, results: [{ resource: "host", identity: retry.identity, ownerId: retry.ownerId, fencingToken: retry.fencingToken, status: "succeeded" }], at: late });
  assert.equal(released.state, "released"); assert.deepEqual(released.backendBinding, backendBinding());
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, ownerId: "none", fencingToken: released.fencingToken, expectedRevision: released.revision, backendBinding: backendBinding(), at: late }), refused("invalid_state"),
    "released cleanup is terminal");
  assert.throws(() => writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: released.revision, backendBinding: backendBinding(), at: late }), refused("stale_fence"));
});

test("a late binding needs an unresolved host duty, and a takeover can never stand in for a late reopening", () => {
  const owner = { launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1 } as const;
  const late = "2026-08-30T00:00:10.000Z", expired = "2026-08-30T00:02:00.000Z";
  const failure = { code: "host_reconciliation_failed", message: "Host reconciliation failed." };
  const refused = (code: string) => (error: unknown) => error instanceof StreamingSessionStoreError && error.code === code;
  const blockedCleanup = (phase: "prepared" | "launching", failing: "host" | "isolation_lease") => {
    const kernel = createInMemoryStreamingSessionStore(); const writer = getStreamingSessionKernelWriter(kernel);
    writer.prepareLaunch(hostRecord());
    if (phase === "launching") {
      writer.transitionLaunch({ type: "bind_isolation", ...owner, expectedRevision: 0, lease: leaseBinding(), at: now });
      writer.transitionLaunch({ type: "begin_launch", ...owner, expectedRevision: 1, at: now });
    }
    const record = writer.transitionLaunch({ type: "begin_cleanup", ...owner, expectedRevision: kernel.store.readHostLaunch("launch-1")!.revision, at: now });
    const results = record.effects.find((effect) => effect.kind === "cleanup")!.resources!.map((fact) => ({ resource: fact.resource, identity: fact.identity, ownerId: fact.ownerId, fencingToken: fact.fencingToken, status: fact.resource === failing ? "failed" : "succeeded", ...(fact.resource === failing ? { failure } : {}) }));
    return { kernel, writer, record: writer.transitionLaunch({ type: "settle_cleanup_blocked", ...owner, expectedRevision: record.revision, blocker: failure, results, at: now }) };
  };

  // Only the lease blocked: the host duty already settled without this backend, which it never quiesced or released.
  const leaseOnly = blockedCleanup("launching", "isolation_lease");
  assert.throws(() => leaseOnly.writer.transitionLaunch({ type: "bind_cleanup_backend", ...owner, expectedRevision: leaseOnly.record.revision, backendBinding: backendBinding(), at: late }), refused("invalid_effect"));
  assert.deepEqual(leaseOnly.kernel.store.readHostLaunch("launch-1"), leaseOnly.record);

  // A takeover from blocked cleanup also steps cleanup_blocked -> cleanup_pending; a binding or lease forged at its
  // time is refused (a real late bind is written before the owner's lease expires, a takeover only after).
  const launching = blockedCleanup("launching", "host");
  const takenOver = launching.writer.transitionLaunch({ type: "takeover_cleanup", ...owner, expectedRevision: launching.record.revision, newOwnerId: "recovery:1", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:03:00.000Z", at: expired });
  assert.equal(takenOver.state, "cleanup_pending");
  assert.throws(() => parseHostLaunchRecord({ ...takenOver, backendBinding: backendBinding(), effects: takenOver.effects.map((effect) => effect.kind === "launch" ? { ...effect, status: "acknowledged", acknowledgedAt: expired } : effect) }), refused("invalid_effect"));
  const prepared = blockedCleanup("prepared", "host");
  const preparedTakeover = prepared.writer.transitionLaunch({ type: "takeover_cleanup", ...owner, expectedRevision: prepared.record.revision, newOwnerId: "recovery:1", newFencingToken: 2, ownerExpiresAt: "2026-08-30T00:03:00.000Z", at: expired });
  // A forged lease also needs its isolation_lease duty (the lease derives one), taken from the real launch record.
  const leaseDuty = { ...takenOver.effects.find((effect) => effect.kind === "cleanup")!.resources!.find((fact) => fact.resource === "isolation_lease")!, status: "pending" as const, ownerId: "recovery:1", fencingToken: 2, attempts: 1 };
  assert.throws(() => parseHostLaunchRecord({ ...preparedTakeover, leaseBinding: leaseBinding(), effects: preparedTakeover.effects.map((effect) =>
    effect.kind === "isolate" ? { ...effect, status: "acknowledged", acknowledgedAt: expired }
      : effect.kind === "cleanup" ? { ...effect, resources: [...effect.resources!, leaseDuty] } : effect) }), refused("invalid_effect"));

  // The new owner's own late bind after that takeover (blocked again first) is a separate, accepted reopening.
  const host = takenOver.effects.find((effect) => effect.kind === "cleanup")!.resources!.find((fact) => fact.resource === "host")!;
  const reblocked = launching.writer.transitionLaunch({ type: "settle_cleanup_blocked", launchId: "launch-1", ownerId: "recovery:1", fencingToken: 2, expectedRevision: takenOver.revision, blocker: failure, results: [{ resource: "host", identity: host.identity, ownerId: host.ownerId, fencingToken: host.fencingToken, status: "failed", failure }], at: expired });
  const bound = launching.writer.transitionLaunch({ type: "bind_cleanup_backend", launchId: "launch-1", ownerId: "recovery:1", fencingToken: 2, expectedRevision: reblocked.revision, backendBinding: backendBinding(), at: expired });
  assert.equal(bound.state, "cleanup_pending"); assert.deepEqual(bound.backendBinding, backendBinding());
  assert.deepEqual(parseHostLaunchRecord(structuredClone(bound)), bound);
});

test("settled launches and released sessions do not exhaust active host or session capacity (in-memory and SQLite)", async () => {
  const adoptOnly = (
    writer: ReturnType<typeof getStreamingSessionKernelWriter>,
    launchId: string,
    sessionId: string,
  ) => {
    const rec = { ...hostRecord(), launchId, sessionId, effects: [{ ...hostRecord().effects[0], effectId: `isolate:${launchId}` }] };
    writer.prepareLaunch(rec);
    writer.transitionLaunch({ type: "bind_isolation", launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
    writer.transitionLaunch({ type: "begin_launch", launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
    writer.transitionLaunch({ type: "bind_backend", launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
    writer.transitionLaunch({ type: "begin_channel", launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
    writer.claimHostOutputCheckpoint({ launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: { ...outputCheckpointRecord(), sessionId } });
    const verified = writer.transitionLaunch({ type: "verify_handshake", launchId, ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
    return writer.commitAdoption({
      launchId, ownerId: verified.ownerId, fencingToken: verified.fencingToken,
      expectedRevision: verified.revision, at: now, sessionRecord: activeSessionRecord(sessionId),
    });
  };

  const releaseSession = (
    writer: ReturnType<typeof getStreamingSessionKernelWriter>,
    sessionId: string,
    revision: number,
  ) => {
    let cleaning = writer.apply({
      type: "begin_cleanup", sessionId, expectedRevision: revision,
      ownerId: "session-owner", fencingToken: 1, at: now, effectId: `cleanup:${sessionId}`,
    });
    for (const resource of [
      "workload_quiescence",
      "retained_output_settlement",
      "evidence",
      "channel_detach",
      "backend_release",
      "isolation_release",
    ] as const) {
      cleaning = writer.apply({
        type: "begin_cleanup_resource", sessionId, ownerId: cleaning.ownerId,
        fencingToken: cleaning.fencingToken, expectedRevision: cleaning.revision,
        effectId: `cleanup:${sessionId}`, resource,
        startedAt: now, deadlineAt: "2026-08-30T00:00:30.000Z", at: now,
      });
      const attempt = cleaning.effects.find((effect) => effect.kind === "cleanup")!.progress!.resources.find((fact) => fact.resource === resource)!.attempt!;
      cleaning = writer.apply({
        type: "settle_cleanup_resource", sessionId, ownerId: cleaning.ownerId,
        fencingToken: cleaning.fencingToken, expectedRevision: cleaning.revision,
        effectId: `cleanup:${sessionId}`, resource,
        attemptId: attempt.attemptId, attemptOwnerId: attempt.ownerId,
        attemptFencingToken: attempt.fencingToken, result: "verified",
        ...(resource === "evidence" ? { evidence: { kind: "same_runtime_finalization", digest: "e".repeat(64), lossy: false } } : {}),
        at: now,
      });
    }
    const released = writer.apply({
      type: "acknowledge_cleanup", sessionId, expectedRevision: cleaning.revision,
      ownerId: "session-owner", fencingToken: 1, at: now, effectId: `cleanup:${sessionId}`,
    });
    assert.equal(released.state, "released");
  };

  const runScenario = (kernel: ReturnType<typeof createInMemoryStreamingSessionStore>) => {
    const writer = getStreamingSessionKernelWriter(kernel);
    // While an adopted session is still active, its handed_off launch still counts against launch capacity.
    const first = adoptOnly(writer, "launch-1", "stream-1");
    assert.throws(
      () => writer.prepareLaunch({ ...hostRecord(), launchId: "launch-2", sessionId: "stream-2", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-2" }] }),
      (error) => error instanceof StreamingSessionStoreError && error.code === "capacity_exceeded",
    );
    releaseSession(writer, "stream-1", first.session.revision);

    // Once stream-1 settles to released, launch-2 + stream-2 succeed even with capacity=1.
    const second = adoptOnly(writer, "launch-2", "stream-2");
    releaseSession(writer, "stream-2", second.session.revision);
    assert.equal(kernel.store.listHostLaunchIds().length, 2, "settled historical launches remain intact");
    assert.equal(kernel.store.listSessionIds().length, 2, "settled historical sessions remain intact");

    // While launch-3 is still active/unsettled, launch-4 MUST be refused with capacity_exceeded.
    const launch3 = { ...hostRecord(), launchId: "launch-3", sessionId: "stream-3", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-3" }] };
    const launch4 = { ...hostRecord(), launchId: "launch-4", sessionId: "stream-4", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-4" }] };
    writer.prepareLaunch(launch3);
    assert.throws(
      () => writer.prepareLaunch(launch4),
      (error) => error instanceof StreamingSessionStoreError && error.code === "capacity_exceeded",
    );
    assert.equal(kernel.store.readHostLaunch("launch-3")?.state, "prepared");
    assert.equal(kernel.store.readHostLaunch("launch-4"), undefined);
  };

  runScenario(createInMemoryStreamingSessionStore({ maxRecords: 1, maxHostLaunchRecords: 1 }));

  const root = await mkdtemp(join(tmpdir(), "runner-v2-active-cap-"));
  const dbPath = join(root, "sessions.sqlite");
  const key = new Uint8Array(32).fill(9);
  let sqliteKernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    sqliteKernel = openSqliteStreamingSessionStore(dbPath, key, { maxRecords: 1, maxHostLaunchRecords: 1 });
    runScenario(sqliteKernel);

    // Tampering with a settled SQLite row to forge state without valid HMAC fails closed on capacity scan.
    const raw = readRawHostRow(dbPath, "launch-1");
    const database = new DatabaseSync(dbPath);
    try {
      const tampered = raw.record_json.replace("\"handed_off\"", "\"released\"");
      database.prepare("UPDATE streaming_host_launches SET record_json = ? WHERE launch_id = ?").run(tampered, "launch-1");
    } finally {
      database.close();
    }
    const writer = getStreamingSessionKernelWriter(sqliteKernel);
    assert.throws(
      () => writer.prepareLaunch({ ...hostRecord(), launchId: "launch-5", sessionId: "stream-5", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-5" }] }),
      (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record",
    );
  } finally {
    try { sqliteKernel?.store.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite atomic adoption retains host ownership with capacity_exceeded when active session capacity is full", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-adopt-cap-"));
  const dbPath = join(root, "sessions.sqlite");
  const key = new Uint8Array(32).fill(11);
  let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    kernel = openSqliteStreamingSessionStore(dbPath, key, { maxRecords: 1, maxHostLaunchRecords: 2 });
    const writer = getStreamingSessionKernelWriter(kernel);
    writer.claim(activeSessionRecord("existing-active"));
    writer.prepareLaunch(hostRecord());
    writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
    writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
    writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
    writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
    writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
    const host = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
    assert.throws(
      () => writer.commitAdoption({ launchId: "launch-1", ownerId: host.ownerId, fencingToken: host.fencingToken, expectedRevision: host.revision, at: now, sessionRecord: activeSessionRecord("stream-1") }),
      (error) => error instanceof StreamingSessionStoreError && error.code === "capacity_exceeded",
    );
    assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified");
    assert.equal(kernel.store.readBySession("stream-1"), undefined);
  } finally {
    try { kernel?.store.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite row verification binds primary keys against signed row-substitution attacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-pk-binding-"));
  const dbPath = join(root, "sessions.sqlite");
  const key = new Uint8Array(32).fill(13);
  let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    kernel = openSqliteStreamingSessionStore(dbPath, key, { maxRecords: 1, maxHostLaunchRecords: 1 });
    const writer = getStreamingSessionKernelWriter(kernel);
    const first = { ...hostRecord(), launchId: "launch-settled", sessionId: "stream-settled", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-settled" }] };
    writer.prepareLaunch(first);
    const cleaningLaunch = writer.transitionLaunch({ type: "begin_cleanup", launchId: "launch-settled", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, at: now });
    writer.transitionLaunch({ type: "settle_cleanup_cleaned", launchId: "launch-settled", ownerId: "host:run-1", fencingToken: 1, expectedRevision: cleaningLaunch.revision, results: [{ resource: "host", identity: "host:launch-settled", ownerId: "host:run-1", fencingToken: 1, status: "succeeded" }], at: now });
    writer.prepareLaunch({ ...hostRecord(), launchId: "launch-active", sessionId: "stream-active", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-active" }] });

    writer.claim(activeSessionRecord("session-settled"));
    let sClean = writer.apply({ type: "begin_cleanup", sessionId: "session-settled", expectedRevision: 1, ownerId: "session-owner", fencingToken: 1, at: now, effectId: "cleanup:session-settled" });
    for (const resource of ["workload_quiescence", "retained_output_settlement", "evidence", "channel_detach", "backend_release", "isolation_release"] as const) {
      sClean = writer.apply({ type: "begin_cleanup_resource", sessionId: "session-settled", ownerId: sClean.ownerId, fencingToken: sClean.fencingToken, expectedRevision: sClean.revision, effectId: "cleanup:session-settled", resource, startedAt: now, deadlineAt: "2026-08-30T00:00:30.000Z", at: now });
      const attempt = sClean.effects.find((effect) => effect.kind === "cleanup")!.progress!.resources.find((fact) => fact.resource === resource)!.attempt!;
      sClean = writer.apply({ type: "settle_cleanup_resource", sessionId: "session-settled", ownerId: sClean.ownerId, fencingToken: sClean.fencingToken, expectedRevision: sClean.revision, effectId: "cleanup:session-settled", resource, attemptId: attempt.attemptId, attemptOwnerId: attempt.ownerId, attemptFencingToken: attempt.fencingToken, result: "verified", ...(resource === "evidence" ? { evidence: { kind: "same_runtime_finalization", digest: "e".repeat(64), lossy: false } } : {}), at: now });
    }
    writer.apply({ type: "acknowledge_cleanup", sessionId: "session-settled", expectedRevision: sClean.revision, ownerId: "session-owner", fencingToken: 1, at: now, effectId: "cleanup:session-settled" });
    writer.claim(activeSessionRecord("session-active"));

    // Substitute legitimately signed settled row payloads onto active PKs in both tables.
    const database = new DatabaseSync(dbPath);
    try {
      const settledLaunch = database.prepare("SELECT record_json, integrity, revision FROM streaming_host_launches WHERE launch_id = ?").get("launch-settled") as { record_json: string; integrity: string; revision: number };
      database.prepare("UPDATE streaming_host_launches SET record_json = ?, integrity = ?, revision = ? WHERE launch_id = ?")
        .run(settledLaunch.record_json, settledLaunch.integrity, settledLaunch.revision, "launch-active");
      const settledSession = database.prepare("SELECT record_json, integrity, revision FROM streaming_sessions WHERE session_id = ?").get("session-settled") as { record_json: string; integrity: string; revision: number };
      database.prepare("UPDATE streaming_sessions SET record_json = ?, integrity = ?, revision = ? WHERE session_id = ?")
        .run(settledSession.record_json, settledSession.integrity, settledSession.revision, "session-active");
    } finally {
      database.close();
    }

    assert.throws(() => kernel!.store.readHostLaunch("launch-active"), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record");
    assert.throws(() => writer.prepareLaunch({ ...hostRecord(), launchId: "launch-new", sessionId: "stream-new", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-new" }] }), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record");
    assert.throws(() => kernel!.store.readBySession("session-active"), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record");
    assert.throws(() => writer.claim(activeSessionRecord("session-new")), (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_record");
  } finally {
    try { kernel?.store.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite commitAdoption brackets actual insert with adoptionFault past settled capacity and enforces parity/tamper checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-adopt-fault-"));
  const dbPath = join(root, "sessions.sqlite");
  const key = new Uint8Array(32).fill(15);
  let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    let faultTriggered = false;
    let shouldFault = false;
    kernel = openSqliteStreamingSessionStore(dbPath, key, {
      maxRecords: 1,
      maxHostLaunchRecords: 1,
      adoptionFault: (point) => {
        if (shouldFault && point === "after_session_insert") {
          faultTriggered = true;
          throw new Error("injected:after_session_insert");
        }
      },
    });
    const writer = getStreamingSessionKernelWriter(kernel);
    // Fill table with 1 settled historical session so COUNT(*) >= maxRecords (1) while active count = 0.
    writer.claim(activeSessionRecord("stream-settled"));
    let sClean = writer.apply({ type: "begin_cleanup", sessionId: "stream-settled", expectedRevision: 1, ownerId: "session-owner", fencingToken: 1, at: now, effectId: "cleanup:stream-settled" });
    for (const resource of ["workload_quiescence", "retained_output_settlement", "evidence", "channel_detach", "backend_release", "isolation_release"] as const) {
      sClean = writer.apply({ type: "begin_cleanup_resource", sessionId: "stream-settled", ownerId: sClean.ownerId, fencingToken: sClean.fencingToken, expectedRevision: sClean.revision, effectId: "cleanup:stream-settled", resource, startedAt: now, deadlineAt: "2026-08-30T00:00:30.000Z", at: now });
      const attempt = sClean.effects.find((effect) => effect.kind === "cleanup")!.progress!.resources.find((fact) => fact.resource === resource)!.attempt!;
      sClean = writer.apply({ type: "settle_cleanup_resource", sessionId: "stream-settled", ownerId: sClean.ownerId, fencingToken: sClean.fencingToken, expectedRevision: sClean.revision, effectId: "cleanup:stream-settled", resource, attemptId: attempt.attemptId, attemptOwnerId: attempt.ownerId, attemptFencingToken: attempt.fencingToken, result: "verified", ...(resource === "evidence" ? { evidence: { kind: "same_runtime_finalization", digest: "e".repeat(64), lossy: false } } : {}), at: now });
    }
    writer.apply({ type: "acknowledge_cleanup", sessionId: "stream-settled", expectedRevision: sClean.revision, ownerId: "session-owner", fencingToken: 1, at: now, effectId: "cleanup:stream-settled" });

    // Prepare launch-1 to handshake_verified, then inject after_session_insert fault past settled capacity.
    writer.prepareLaunch(hostRecord());
    writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
    writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
    writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
    writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
    writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
    const verified = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });

    shouldFault = true;
    assert.throws(
      () => writer.commitAdoption({ launchId: "launch-1", ownerId: verified.ownerId, fencingToken: verified.fencingToken, expectedRevision: verified.revision, at: now, sessionRecord: activeSessionRecord("stream-1") }),
      /injected:after_session_insert/,
    );
    assert.equal(faultTriggered, true);
    assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified");
    assert.equal(kernel.store.readBySession("stream-1"), undefined);

    // Retry without fault succeeds atomically.
    shouldFault = false;
    const adopted = writer.commitAdoption({ launchId: "launch-1", ownerId: verified.ownerId, fencingToken: verified.fencingToken, expectedRevision: verified.revision, at: now, sessionRecord: activeSessionRecord("stream-1") });
    assert.equal(adopted.launch.state, "handed_off");
    assert.equal(adopted.session.state, "active");

    // Deleting the paired session of a handed_off launch fails closed during prepareLaunch capacity check.
    const database = new DatabaseSync(dbPath);
    try {
      database.prepare("DELETE FROM streaming_sessions WHERE session_id = ?").run("stream-1");
    } finally {
      database.close();
    }
    assert.throws(
      () => writer.prepareLaunch({ ...hostRecord(), launchId: "launch-2", sessionId: "stream-2", effects: [{ ...hostRecord().effects[0], effectId: "isolate:launch-2" }] }),
      (error) => error instanceof StreamingSessionStoreError && error.code === "identity_conflict",
    );
  } finally {
    try { kernel?.store.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite commitAdoption rejects identical existing session when launch is still handshake_verified (in-memory parity)", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-adopt-parity-"));
  const dbPath = join(root, "sessions.sqlite");
  const key = new Uint8Array(32).fill(17);
  let kernel: ReturnType<typeof openSqliteStreamingSessionStore> | undefined;
  try {
    kernel = openSqliteStreamingSessionStore(dbPath, key, { maxRecords: 2, maxHostLaunchRecords: 2 });
    const writer = getStreamingSessionKernelWriter(kernel);
    writer.claim(activeSessionRecord("stream-1"));
    writer.prepareLaunch(hostRecord());
    writer.transitionLaunch({ type: "bind_isolation", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 0, lease: leaseBinding(), at: now });
    writer.transitionLaunch({ type: "begin_launch", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 1, at: now });
    writer.transitionLaunch({ type: "bind_backend", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 2, backendBinding: backendBinding(), at: now });
    writer.transitionLaunch({ type: "begin_channel", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 3, at: now });
    writer.claimHostOutputCheckpoint({ launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 4, at: now, record: outputCheckpointRecord() });
    const verified = writer.transitionLaunch({ type: "verify_handshake", launchId: "launch-1", ownerId: "host:run-1", fencingToken: 1, expectedRevision: 5, handshakeDigest: "b".repeat(64), at: now });
    assert.throws(
      () => writer.commitAdoption({ launchId: "launch-1", ownerId: verified.ownerId, fencingToken: verified.fencingToken, expectedRevision: verified.revision, at: now, sessionRecord: activeSessionRecord("stream-1") }),
      (error) => error instanceof StreamingSessionStoreError && error.code === "invalid_state",
    );
    assert.equal(kernel.store.readHostLaunch("launch-1")?.state, "handshake_verified");
  } finally {
    try { kernel?.store.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

function hostRecord() {
  return {
    recordKind: "runner.host-launch" as const, schemaVersion: HOST_LAUNCH_RECORD_VERSION,
    revision: 0, launchId: "launch-1", sessionId: "stream-1", runId: "run-1",
    agentSessionId: "agent-1", actor: { role: "worker" as const, id: "worker-1" },
    toolName: "process.start", callId: "call-1", ownerId: "host:run-1", fencingToken: 1, ownerExpiresAt: "2026-08-30T00:01:00.000Z",
    state: "prepared" as const, cleanupOwner: "host_control" as const,
    history: [{ state: "prepared" as const, at: now }], effects: [{
      effectId: "isolate:launch-1", kind: "isolate" as const, status: "pending" as const,
      ownerId: "host:run-1", fencingToken: 1, createdAt: now,
    }],
  };
}

function backendBinding() {
  return { registryId: "registry-1", backendId: "fake", implementationGeneration: "g1", implementationDigest: "c".repeat(64), attestationVersion: 1, attestationDigest: "d".repeat(64), opaqueIdentity: "opaque-1", birthFingerprint: { observedAt: now, discriminator: "birth-1" }, rootPid: 42, startedAt: now };
}

function leaseBinding() {
  return { leaseId: "lease-1", providerId: "fake", invocationId: "invoke-1", providerIdentity: "a".repeat(64), acquiredAt: now, access: [] };
}

function outputCheckpointRecord() {
  return { recordKind: "runner.output-checkpoint" as const, schemaVersion: 1 as const, revision: 0, sessionId: "stream-1", ownerId: "session-owner", fencingToken: 1, capacity: 4, outcome: "active" as const, streams: [{ stream: "stdout" as const, lastConsumed: null, consumed: [], accepted: [], consumingIntent: null }] };
}

function activeSessionRecord(sessionId: string) {
  return { recordKind: "runner.streaming-session", schemaVersion: 3, revision: 1, sessionId, ownerId: "session-owner", fencingToken: 1, leaseExpiresAt: "2026-08-30T00:01:00.000Z", runId: "run-1", agentSessionId: "agent-1", actor: { role: "worker", id: "worker-1" }, toolName: "process.start", callId: "call-1", envelope: { access: [], credentialNames: [], networkApproved: false, externalApproved: false, destructiveApproved: false }, lease: { leaseId: "lease-1", providerId: "fake", invocationId: "invoke-1", providerIdentity: "a".repeat(64), acquiredAt: now, access: [] }, backendBinding: backendBinding(), cleanupCreationAuthority: null, cleanupOwner: "session_authority", state: "active", history: [{ state: "pending_transfer", at: now }, { state: "active", at: now }], effects: [{ effectId: "transfer:g", kind: "transfer", status: "acknowledged", owner: "tool_broker", fencingToken: 1, createdAt: now, acknowledgedAt: now }] };
}

function legacyBoundHostRecord() {
  return {
    ...hostRecord(), schemaVersion: 1, revision: 3, state: "bound" as const,
    leaseBinding: leaseBinding(), backendBinding: backendBinding(),
    history: [
      { state: "prepared" as const, at: now }, { state: "isolated" as const, at: now },
      { state: "launching" as const, at: now }, { state: "bound" as const, at: now },
    ],
    effects: [
      { ...hostRecord().effects[0], status: "acknowledged" as const, acknowledgedAt: now },
      { effectId: "launch:launch-1", kind: "launch" as const, status: "acknowledged" as const, ownerId: "host:run-1", fencingToken: 1, createdAt: now, acknowledgedAt: now },
    ],
  };
}

function readRawHostRow(path: string, launchId: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT record_json, integrity, revision FROM streaming_host_launches WHERE launch_id = ?").get(launchId) as { record_json: string; integrity: string; revision: number };
  } finally { database.close(); }
}
