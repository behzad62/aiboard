import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  drainCompactSettledRecords,
  openSqliteDurableProcessKernel,
  semanticRequestFingerprint,
  type DurableProcessRuntimeWriter,
  type DurableProcessStoreKernel,
  type DurableSubprocessRecord,
  type PreparedSubprocessClaim,
} from "../src/durable-process-store.js";
import { createSubprocessProcessRecoveryRuntime } from "../src/process-recovery.js";
import { projectExecutionSafetyObservability, SETTLED_PROCESSES_LISTED } from "../src/build-observability.js";
import { createExecutionGrantAuthority } from "../src/execution-grants.js";
import { createProcessBackendRegistration, createProcessBackendRegistry } from "../src/process-backend.js";
import { createSubprocessRuntimeKernel, SubprocessRuntimeError } from "../src/subprocess-runtime.js";
import { createChildEnvironmentFactory } from "../src/child-environment.js";
import { createBoundedProcessOutputFactory } from "../src/one-shot-command-executor.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { NativeBuildManager, type NativeBuildRuntimeHandle } from "../src/native-build-manager.js";
import type { NativeBuildSpec } from "../src/build-spec.js";
import { SqliteAgentSessionStore } from "../src/sqlite-agent-session-store.js";
import { SqliteToolLedger } from "../src/sqlite-tool-ledger.js";
import { SqliteContextManifestStore } from "../src/sqlite-context-manifest-store.js";
import { SqliteBudgetLedger } from "../src/sqlite-budget-ledger.js";

function writerFor(kernel: DurableProcessStoreKernel): {
  claim: DurableProcessRuntimeWriter["claim"];
  apply(command: Record<string, unknown>): DurableSubprocessRecord;
} {
  for (const sym of Object.getOwnPropertySymbols(kernel)) {
    const value = Object.getOwnPropertyDescriptor(kernel, sym)?.value as DurableProcessRuntimeWriter | undefined;
    if (value && typeof value.claim === "function" && typeof value.apply === "function") {
      return {
        claim: value.claim,
        apply: (command) => {
          const invocationId = command.invocationId as string;
          const current = kernel.store.readByInvocation(invocationId);
          if (!current) throw new Error(`Unknown process ${invocationId}.`);
          return value.apply({
            ...command,
            ownerId: command.ownerId ?? current.ownerId,
            fencingToken: command.fencingToken ?? current.fencingToken,
          } as never);
        },
      };
    }
  }
  throw new Error("missing runtime writer");
}

function makePreparedClaim(invocationId: string, key: Uint8Array): PreparedSubprocessClaim {
  const fp = semanticRequestFingerprint(key, {
    intent: {
      runId: "run-compact",
      invocationId,
      kind: "command",
      executable: "npx",
      arguments: ["tsx", "--test"],
      workingDirectory: "C:/repo",
      requiredLifecycleScope: "process_group",
      requestedCapabilities: [],
    },
    ambientEnvironment: { PATH: "C:/node" },
    grantId: `grant-${invocationId}`,
    grantBindingDigest: "b".repeat(64),
    deadline: "2026-12-02T01:00:00.000Z",
    signalPresent: false,
    signalInitiallyAborted: false,
  });
  return {
    schemaVersion: 2,
    revision: 0,
    logicalProcessId: `proc-${invocationId}`,
    invocationId,
    runId: "run-compact",
    taskId: "T-COMPACT",
    sessionId: "worker:T-COMPACT:1",
    requestFingerprint: fp,
    retryKey: fp,
    ownerId: "owner-1",
    leaseExpiresAt: "2026-12-02T01:00:00.000Z",
    outputOwnerId: `out-${invocationId}`,
    outputPrepared: false,
    state: "prepared",
    history: [{ state: "prepared", at: "2026-12-02T00:00:00.000Z" }],
    requiredLifecycleScope: "process_group",
    requiredCapabilities: ["tree_termination", "crash_cleanup", "verified_emptiness"],
    environmentAudit: {
      inheritedNames: [],
      removedNames: [],
      explicitSafeNames: [],
      grantedNames: [],
    },
    escalation: [],
    cleanup: { state: "pending" },
  };
}

function advanceToCleaned(
  writer: ReturnType<typeof writerFor>,
  invocationId: string,
  key: Uint8Array,
  tailPayload: string,
  options: { readonly enforcedCapabilities?: boolean } = {},
): void {
  const claim = writer.claim(makePreparedClaim(invocationId, key));
  let rev = claim.record.revision;
  const apply = (cmd: Record<string, unknown>) => {
    const next = writer.apply({
      ...cmd,
      invocationId,
      expectedRevision: rev,
    });
    rev = next.revision;
    return next;
  };
  apply({ type: "mark_output_prepared", at: "2026-12-02T00:00:01.000Z" });
  apply({
    type: "record_environment",
    at: "2026-12-02T00:00:01.500Z",
    environmentAudit: {
      inheritedNames: ["PATH"],
      removedNames: [],
      explicitSafeNames: [],
      grantedNames: [],
    },
  });
  apply({ type: "mark_launching", at: "2026-12-02T00:00:02.000Z" });
  apply({
    type: "bind_launch",
    at: "2026-12-02T00:00:03.000Z",
    binding: {
      registryId: "reg-1",
      backendId: "windows-job",
      implementationGeneration: "gen-1",
      implementationDigest: "b".repeat(64),
      attestationVersion: 1,
      attestationDigest: "c".repeat(64),
      opaqueIdentity: `job-${invocationId}`,
      birthFingerprint: { observedAt: "2026-12-02T00:00:03.000Z", discriminator: "birth" },
      startedAt: "2026-12-02T00:00:03.000Z",
      ...(options.enforcedCapabilities
        ? {
            capabilities: {
              tree_termination: "enforced",
              crash_cleanup: "enforced",
              verified_emptiness: "enforced",
              write_confinement: "unavailable",
            },
          }
        : {}),
    },
  });
  apply({
    type: "record_exit",
    at: "2026-12-02T00:00:04.000Z",
    observation: { exitCode: 0, observedAt: "2026-12-02T00:00:04.000Z" },
  });
  const tailBytes = Buffer.from(tailPayload, "utf8");
  apply({
    type: "begin_verify",
    at: "2026-12-02T00:00:05.000Z",
    output: [
      {
        stream: "stdout",
        tail: tailPayload,
        tailBytesBase64: tailBytes.toString("base64"),
        tailByteLength: tailBytes.byteLength,
        totalBytes: tailBytes.byteLength + 1024,
        truncated: true,
        spillArtifactId: "a".repeat(64),
        spillBytes: tailBytes.byteLength + 1024,
        lossyBytes: 0,
      },
      {
        stream: "stderr",
        tail: "",
        totalBytes: 0,
        truncated: false,
        spillBytes: 0,
        lossyBytes: 0,
      },
    ],
  });
  apply({
    type: "complete",
    at: "2026-12-02T00:00:07.000Z",
    cleanup: {
      state: "verified_empty",
      verifiedAt: "2026-12-02T00:00:06.000Z",
      proofArtifactId: `windows-job-empty:${invocationId}`,
    },
    result: {
      outcome: "exited",
      exitCode: 0,
      startedAt: "2026-12-02T00:00:03.000Z",
      finishedAt: "2026-12-02T00:00:07.000Z",
    },
  });
}

test("P2-2: compactSettledRecords shrinks settled cleaned rows >95%, preserves HMAC/rollback invariants, and never touches active or tampered rows", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p22-compact-"));
  const dbPath = join(root, "subprocess-runtime.sqlite");
  const key = randomBytes(32);
  const bigTail = "X".repeat(64 * 1024);

  const kernel = openSqliteDurableProcessKernel(dbPath, key);
  let kernelClosed = false;
  let compactKernel: ReturnType<typeof openSqliteDurableProcessKernel> | undefined;
  let roKernel: ReturnType<typeof openSqliteDurableProcessKernel> | undefined;
  try {
    const writer = writerFor(kernel);

    // 1. Create 5 settled cleaned rows with 64 KiB stdout tails + base64 (~300 KiB/row)
    for (let i = 1; i <= 5; i += 1) {
      advanceToCleaned(writer, `inv-settled-${i}`, key, bigTail);
    }

    // 2. Create 1 active unsettled row (MUST NEVER be compacted)
    const activeClaim = writer.claim(makePreparedClaim("inv-active-running", key));
    writer.apply({
      type: "mark_output_prepared",
      invocationId: "inv-active-running",
      expectedRevision: activeClaim.record.revision,
      at: "2026-12-02T00:00:01.000Z",
    });

    // 3. Create 1 settled row that will be tampered externally in SQLite (MUST NEVER be compacted or re-signed!)
    advanceToCleaned(writer, "inv-tampered", key, bigTail);
    kernel.store.close();
    kernelClosed = true;

    // Tamper inv-tampered's record_json directly without updating HMAC
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.prepare("UPDATE durable_processes SET record_json = replace(record_json, 'T-COMPACT', 'T-EVIL') WHERE invocation_id = ?").run("inv-tampered");
    } finally {
      rawDb.close();
    }

    const sizeBefore = statSync(dbPath).size;

    // 4. Compact settled rows with vacuum=true and keepRecentCount=0 so tampered + active rows are tested directly too
    compactKernel = openSqliteDurableProcessKernel(dbPath, key);
    const result = compactKernel.store.compactSettledRecords!({
      keepRecentCount: 0,
      minRecordBytes: 4096,
      vacuum: true,
    });
    compactKernel.store.close();
    compactKernel = undefined;

    const sizeAfter = statSync(dbPath).size;
    assert.equal(result.compactedRows, 5, "all 5 valid settled rows should compact");
    assert.equal(result.skippedInvalidOrUnsettled, 1, "tampered row must be skipped fail-closed");
    assert.equal(result.vacuumed, true);
    const pctSaved = (result.bytesSaved / result.bytesBefore) * 100;
    assert.ok(pctSaved > 95, `expected >95% JSON shrinkage on settled rows, got ${pctSaved.toFixed(1)}%`);
    assert.ok(sizeAfter < sizeBefore * 0.5, `VACUUM must shrink SQLite file on disk (${sizeBefore} -> ${sizeAfter})`);

    // 5. Reopen read-only and verify full HMAC + deriveRecord parity + untouched active/tampered rows
    roKernel = openSqliteDurableProcessKernel(dbPath, key, { readOnly: true });
    assert.throws(() => roKernel!.store.compactSettledRecords!(), /read-only/i);

    const rec = roKernel.store.readByInvocation("inv-settled-1")!;
    assert.equal(rec.state, "cleaned");
    assert.equal(rec.cleanup.state, "verified_empty");
    assert.equal(rec.output?.[0]?.tail, "");
    assert.equal(rec.output?.[0]?.tailBytesBase64, undefined);
    assert.equal(rec.output?.[0]?.truncated, true);
    assert.equal(rec.output?.[0]?.totalBytes, Buffer.byteLength(bigTail) + 1024);
    assert.equal(rec.output?.[0]?.spillArtifactId, "a".repeat(64));

    const active = roKernel.store.readByInvocation("inv-active-running")!;
    assert.equal(active.state, "prepared");
    assert.equal(active.outputPrepared, true);

    // Tampered row MUST STILL fail HMAC verification (never masked!)
    assert.throws(() => roKernel!.store.readByInvocation("inv-tampered"), /corrupt/i);

    // Unsettled scan must list active + tampered, and NOT any of the 5 compacted settled rows!
    const unsettled = roKernel.store.listUnsettledRowIds!();
    assert.deepEqual(unsettled.sort(), ["inv-active-running", "inv-tampered"]);
  } finally {
    if (!kernelClosed) kernel.store.close();
    compactKernel?.store.close();
    roKernel?.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-2: drainCompactSettledRecords paginates past already-compact rows and vacuums freed pages", () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p22-drain-"));
  const dbPath = join(root, "subprocess-runtime.sqlite");
  const key = randomBytes(32);
  const kernel = openSqliteDurableProcessKernel(dbPath, key);
  try {
    const writer = writerFor(kernel);
    // First 6 rows: small output tails (already compact, still >= 2 KiB JSON)
    for (let i = 1; i <= 6; i += 1) {
      advanceToCleaned(writer, `inv-small-${i}`, key, "");
    }
    // Next 4 rows: large 32 KiB output tails that sit past the first batch window
    const bigTail = "Z".repeat(32 * 1024);
    for (let i = 1; i <= 4; i += 1) {
      advanceToCleaned(writer, `inv-big-${i}`, key, bigTail);
    }
    // Keep last 2 rows untouched by keepRecentCount=2 -> inv-small-1..6 + inv-big-1..2 compact first
    const firstDrain = drainCompactSettledRecords(kernel.store, {
      keepRecentCount: 2,
      minRecordBytes: 1_000,
      batchRows: 3,
      maxBatches: 20,
      vacuumIfFreelistAtLeastBytes: 4_096,
    });
    assert.equal(firstDrain.compactedRows, 8);
    assert.equal(firstDrain.hasMore, false);
    assert.equal(firstDrain.vacuumed, true);
    assert.equal(kernel.store.readByInvocation("inv-big-1")!.output?.[0]?.tail, "");
    assert.equal(kernel.store.readByInvocation("inv-big-2")!.output?.[0]?.tail, "");
    assert.equal(kernel.store.readByInvocation("inv-big-3")!.output?.[0]?.tail, bigTail, "keepRecentCount must preserve newest rows");
    assert.equal(kernel.store.readByInvocation("inv-big-4")!.output?.[0]?.tail, bigTail);

    // Add 2 more rows so inv-big-3 and inv-big-4 become eligible; second drain MUST paginate past
    // the 8 already-compacted rows (all >= 1_000 bytes) instead of getting stuck on rows 1..3!
    advanceToCleaned(writer, "inv-big-5", key, bigTail);
    advanceToCleaned(writer, "inv-big-6", key, bigTail);
    const secondDrain = drainCompactSettledRecords(kernel.store, {
      keepRecentCount: 2,
      minRecordBytes: 1_000,
      batchRows: 3,
      maxBatches: 20,
    });
    assert.equal(secondDrain.compactedRows, 2, "must paginate past already-compacted rows and compact inv-big-3 and inv-big-4");
    assert.equal(kernel.store.readByInvocation("inv-big-3")!.output?.[0]?.tail, "");
    assert.equal(kernel.store.readByInvocation("inv-big-4")!.output?.[0]?.tail, "");
    assert.equal(kernel.store.readByInvocation("inv-big-5")!.output?.[0]?.tail, bigTail);
  } finally {
    kernel.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("observability: listForObservability matches full list() bit-for-bit and fails closed on external tampering", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-obs-bounded-"));
  const dbPath = join(root, "subprocess-runtime.sqlite");
  const key = randomBytes(32);
  const kernel = openSqliteDurableProcessKernel(dbPath, key);
  try {
    const writer = writerFor(kernel);
    const totalSettled = SETTLED_PROCESSES_LISTED + 15;
    for (let i = 1; i <= totalSettled; i += 1) {
      advanceToCleaned(writer, `inv-s-${String(i).padStart(3, "0")}`, key, i % 5 === 0 ? "T".repeat(128) : "", {
        enforcedCapabilities: true,
      });
    }
    // Add 1 cleaned row whose capabilities were NOT enforced (must stay visible, never hidden!)
    advanceToCleaned(writer, "inv-unverified-cap", key, "", { enforcedCapabilities: false });
    // Add 1 active unsettled row
    const activeClaim = writer.claim(makePreparedClaim("inv-active-1", key));
    writer.apply({
      type: "mark_output_prepared",
      invocationId: "inv-active-1",
      expectedRevision: activeClaim.record.revision,
      at: "2026-12-02T00:00:01.000Z",
    });

    const grants = createExecutionGrantAuthority();
    const recovery = createSubprocessProcessRecoveryRuntime({
      runtime: {
        recoverExceptional: async () => {
          throw new Error("not expected");
        },
      },
      canRecoverExceptional: () => false,
      store: kernel.store,
      executionGrants: grants,
      permissionProfile: "full",
      workspacePath: root,
    });

    const isolation = {
      version: 1 as const,
      boundary: "provider_specific_not_universal_security_boundary" as const,
      records: [],
      recoverySummaries: [],
    };
    const fullTargets = recovery.list!();
    const fullObs = projectExecutionSafetyObservability({
      permissionProfile: "full",
      isolation,
      activeIsolationLeaseCount: 0,
      grantStates: [],
      processes: fullTargets,
      recovery: {},
    });

    const bounded = await recovery.listForObservability!(SETTLED_PROCESSES_LISTED);
    assert.equal(bounded.processes.length, SETTLED_PROCESSES_LISTED + 2, "should inspect unsettled + non-enforced + recent settled rows only");
    const boundedObs = projectExecutionSafetyObservability({
      permissionProfile: "full",
      isolation,
      activeIsolationLeaseCount: 0,
      grantStates: [],
      processes: bounded.processes,
      hiddenSettledSummary: bounded.hiddenSettled,
      recovery: {},
    });

    assert.deepEqual(boundedObs, fullObs, "bounded observability projection must match full-scan projection identically");

    // Verify listUnsettled returns only the 1 unsettled row
    const unsettled = await recovery.listUnsettled!();
    assert.deepEqual(unsettled.map((t) => t.scope.invocationId), ["inv-active-1"]);

    // Tamper an already-inspected recent settled row (same revision, modified record_json) AND an older settled row ->
    // PRAGMA data_version invalidates cache and listForObservability MUST bypass the inspected revision cache and fail closed!
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.prepare("UPDATE durable_processes SET record_json = replace(record_json, 'T-COMPACT', 'T-EVIL') WHERE invocation_id = ?").run("inv-s-035");
      rawDb.prepare("UPDATE durable_processes SET record_json = replace(record_json, 'T-COMPACT', 'T-EVIL') WHERE invocation_id = ?").run("inv-s-001");
    } finally {
      rawDb.close();
    }
    const postTamperSummary = kernel.store.summarizeForObservability!(SETTLED_PROCESSES_LISTED);
    assert.ok(postTamperSummary.unsettledIds.includes("inv-s-035"), "tampered recent cached settled row must be re-surfaced as unsettled fail-closed");
    assert.ok(postTamperSummary.unsettledIds.includes("inv-s-001"), "tampered older settled row must be re-surfaced as unsettled fail-closed");
    await assert.rejects(async () => await recovery.listForObservability!(SETTLED_PROCESSES_LISTED), /corrupt/i);
    await assert.rejects(async () => await recovery.listUnsettled!(), /corrupt/i);
  } finally {
    kernel.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess-runtime: concurrent escalate + observe failure never emits an unhandledRejection", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-unhandled-obs-"));
  const key = randomBytes(32);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const abort = new AbortController();
    const backend = {
      probe: async () => ({
        attestationVersion: 2,
        backendId: "test-backend",
        verified: true,
        platformLabel: process.platform,
        lifecycle: { scope: "contained_workload", termination: "enforced", emptiness: "enforced" },
        capabilities: {
          tree_termination: "enforced",
          crash_cleanup: "enforced",
          verified_emptiness: "enforced",
          write_confinement: "unavailable",
        },
      }),
      launch: async () => {
        // Trigger abort while launch is finishing so record.stopIntent is set before observe -> escalate_before_observe!
        abort.abort();
        await new Promise((r) => setTimeout(r, 15));
        return {
          opaqueIdentity: "opaque-unhandled-test",
          birthFingerprint: { observedAt: new Date().toISOString(), discriminator: "disc-1" },
          startedAt: new Date().toISOString(),
          rootPid: 12345,
        };
      },
      observe: async () => {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("connect ECONNREFUSED 127.0.0.1:56951 (observe)");
      },
      signal: async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("connect ECONNREFUSED 127.0.0.1:56951 (signal)");
      },
      reconcile: async () => ({ state: "unknown" }),
      verifyEmpty: async () => ({ empty: true, verifiedAt: new Date().toISOString() }),
      release: async () => ({ released: true }),
    };
    const registry = createProcessBackendRegistry([
      createProcessBackendRegistration({
        stableAdapterId: "test-adapter",
        backendId: "test-backend",
        codeDigest: "a".repeat(64),
        configDigest: "b".repeat(64),
        backend: backend as never,
      }),
    ]);
    const kernel = createSubprocessRuntimeKernel({
      registry,
      state: { kind: "memory" },
      stateKey: key,
      clock: {
        now: () => new Date(),
        sleep: async (ms) => await new Promise((r) => setTimeout(r, ms)),
      },
      environments: createChildEnvironmentFactory({
        credentialResolver: { consume: () => { throw new Error("none"); } },
      }),
      outputs: createBoundedProcessOutputFactory({
        spillRoot: join(root, "spill"),
        projectRoot: root,
        allowNestedRunnerState: true,
        artifacts: new ArtifactStore(join(root, "artifacts")),
      }),
    });
    const grantId = "grant-unhandled-1";
    kernel.grantsController.issue({
      grantId,
      runId: "run-unhandled",
      invocationId: "inv-unhandled-1",
      issuedAt: new Date().toISOString(),
      access: [],
    });
    await assert.rejects(
      async () =>
        await kernel.runtime.invoke({
          intent: {
            runId: "run-unhandled",
            invocationId: "inv-unhandled-1",
            kind: "command",
            executable: "git",
            arguments: ["status"],
            workingDirectory: root,
            requiredLifecycleScope: "contained_workload",
            requestedCapabilities: [],
          },
          grantId,
          ambientEnvironment: {},
          signal: abort.signal,
        }),
      (error: unknown) => error instanceof SubprocessRuntimeError && error.code === "backend_unavailable",
    );
    // Give observePromise time to reject on the next ticks and assert ZERO unhandledRejection events fired.
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled, [], "observePromise rejection must not escape as unhandledRejection");
    kernel.readOnlyStore.close();
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

test("compaction cursor advances across empty ranges and listForObservability avoids redundant listRowRevisions scan", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-cursor-obs-"));
  const dbPath = join(root, "subprocess-runtime.sqlite");
  const key = randomBytes(32);
  const kernel = openSqliteDurableProcessKernel(dbPath, key);
  try {
    const writer = writerFor(kernel);
    for (let i = 1; i <= 10; i += 1) {
      advanceToCleaned(writer, `inv-small-${i}`, key, "ok", { enforcedCapabilities: true });
    }
    // Zero rows exceed minRecordBytes=50_000, yet lastScannedRowId must advance to maxEligibleRowId (8)
    // so incremental auto-compaction does not repeatedly re-scan from rowid 0.
    const emptyPass = kernel.store.compactSettledRecords!({
      keepRecentCount: 2,
      minRecordBytes: 50_000,
      maxRows: 50,
      afterRowId: 0,
      vacuum: false,
    });
    assert.equal(emptyPass.compactedRows, 0);
    assert.equal(emptyPass.hasMore, false);
    assert.equal(emptyPass.lastScannedRowId, 8);

    // listForObservability must use summary.includedRows without calling listRowRevisions() directly.
    let directListRowRevisionsCalls = 0;
    const instrumentedStore = {
      ...kernel.store,
      readByInvocation: kernel.store.readByInvocation.bind(kernel.store),
      listRowIds: kernel.store.listRowIds.bind(kernel.store),
      listRowRevisions: () => {
        directListRowRevisionsCalls += 1;
        return kernel.store.listRowRevisions!();
      },
      summarizeForObservability: kernel.store.summarizeForObservability!.bind(kernel.store),
    };
    const recovery = createSubprocessProcessRecoveryRuntime({
      runtime: { recoverExceptional: async () => { throw new Error("not expected"); } },
      canRecoverExceptional: () => false,
      store: instrumentedStore,
      executionGrants: createExecutionGrantAuthority(),
      permissionProfile: "full",
      workspacePath: root,
    });
    const listing = await recovery.listForObservability!(3);
    assert.equal(listing.processes.length, 3);
    assert.equal(listing.hiddenSettled?.count, 7);
    assert.equal(directListRowRevisionsCalls, 0, "listForObservability must reuse summary.includedRows without a second full-table scan");
  } finally {
    kernel.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("NativeBuildManager startup recovery compacts healthy running and stopped runs post-quarantine and never compacts quarantined or quiesce-failed runs", async () => {
  const makeSpec = (runId: string): NativeBuildSpec => ({
    version: 2,
    runId,
    projectId: "proj-compact",
    objective: "Test startup compaction gating.",
    architectRuntimeId: "chatgpt:gpt-6.2-sol",
    workerRuntimeIds: ["chatgpt:gpt-6.2-sol"],
    verifierRuntimeIds: ["chatgpt:gpt-6.2-sol"],
    alwaysRequireIndependentVerifier: false,
    maxConcurrency: 1,
    permissionProfile: "full",
    runPolicy: "budgeted",
    budgetLimits: { maxEstimatedCostMicros: 1_000_000, maxActiveMs: 60_000 },
    createdAt: "2026-12-03T00:00:00.000Z",
    idempotencyKey: `spec:${runId}`,
  });
  const specs = [
    makeSpec("run-running-healthy"),
    makeSpec("run-stopped-healthy"),
    makeSpec("run-quarantined"),
    makeSpec("run-quiesce-failed"),
  ];
  const calls: string[] = [];
  const makeHandle = (
    runId: string,
    status: "running" | "stopped",
    mode: "healthy" | "quarantined" | "quiesce_failed",
  ): NativeBuildRuntimeHandle => ({
    runtime: {
      id: runId,
      projection: () => ({ status, userGuidance: {}, finalVerification: undefined }) as unknown as ReturnType<NativeBuildRuntimeHandle["runtime"]["projection"]>,
      step: async () => {
        calls.push(`step:${runId}`);
        return { status: "waiting", action: "noop" };
      },
      completeManagedUserGuidanceInterruption: () => undefined,
    } as unknown as NativeBuildRuntimeHandle["runtime"],
    usage: () => ({}) as ReturnType<NativeBuildRuntimeHandle["usage"]>,
    observability: async () => ({}) as Awaited<ReturnType<NativeBuildRuntimeHandle["observability"]>>,
    transcript: async () => ({ events: [], lastSequence: 0 }) as unknown as Awaited<ReturnType<NativeBuildRuntimeHandle["transcript"]>>,
    files: async () => ({ files: [], revision: "abc" }) as unknown as Awaited<ReturnType<NativeBuildRuntimeHandle["files"]>>,
    compact: () => { calls.push(`compact:${runId}`); },
    compactSubprocessHistory: () => { calls.push(`compactSubprocessHistory:${runId}`); },
    hasPendingArtifactCleanup: () => false,
    projectHandoff: async () => ({}) as Awaited<ReturnType<NativeBuildRuntimeHandle["projectHandoff"]>>,
    finalVerificationCleanup: {
      quiesceRun: async () => {
        if (mode !== "healthy") throw new Error(`quiesce failed for ${runId}`);
      },
    } as unknown as NativeBuildRuntimeHandle["finalVerificationCleanup"],
    ...(mode === "quarantined"
      ? {
          ownerRecovery: {
            inspect: async () => [{ processId: "p1", supportedForOwnerRecovery: true }] as unknown as Awaited<ReturnType<NonNullable<NativeBuildRuntimeHandle["ownerRecovery"]>["inspect"]>>,
            acknowledge: async () => ({ acknowledgedProcessIds: [], remaining: [] }),
            setQuarantined: (next: boolean) => { calls.push(`setQuarantined:${runId}:${next}`); },
          },
        }
      : {}),
    cleanup: () => undefined,
    close: () => undefined,
  });

  const manager = new NativeBuildManager({
    specs: {
      list: () => specs,
      get: (id) => {
        const found = specs.find((s) => s.runId === id);
        if (!found) throw new Error(`Unknown Build spec ${id}.`);
        return found;
      },
      save: (s) => s,
      close: () => undefined,
    },
    createRuntime: async (s) => {
      if (s.runId === "run-running-healthy") return makeHandle(s.runId, "running", "healthy");
      if (s.runId === "run-stopped-healthy") return makeHandle(s.runId, "stopped", "healthy");
      if (s.runId === "run-quarantined") return makeHandle(s.runId, "stopped", "quarantined");
      return makeHandle(s.runId, "stopped", "quiesce_failed");
    },
    shouldAutoRun: () => false,
  });

  const report = await manager.recover();
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]?.runId, "run-quiesce-failed");
  assert.ok(calls.includes("compact:run-stopped-healthy"), "healthy stopped run compacts via compact()");
  assert.ok(calls.includes("compactSubprocessHistory:run-running-healthy"), "healthy running run compacts subprocess history post-quarantine");
  assert.ok(calls.includes("setQuarantined:run-quarantined:true"), "quarantined run must be marked quarantined");
  assert.ok(!calls.some((c) => c.endsWith(":run-quarantined") && c.startsWith("compact")), "quarantined run must NEVER be compacted");
  assert.ok(!calls.some((c) => c.endsWith(":run-quiesce-failed") && c.startsWith("compact")), "quiescence-failed run must NEVER be compacted");
  await manager.close();
});

test("observability hot-path stores: listRunSummaries, listRunAfter, countRun, and readonlySnapshot match full reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-obs-hotpath-"));
  const artifacts = new ArtifactStore(join(root, "artifacts"));
  const sessions = new SqliteAgentSessionStore(join(root, "sessions.sqlite"), artifacts);
  const ledger = new SqliteToolLedger(join(root, "tool-ledger.sqlite"));
  const manifests = new SqliteContextManifestStore(join(root, "manifests.sqlite"));
  const budget = new SqliteBudgetLedger(join(root, "budget.sqlite"), {
    limitsFor: () => ({ maxEstimatedCostMicros: 10_000_000, maxActiveMs: 600_000 }),
  });
  try {
    // 1. SqliteAgentSessionStore.listRunSummaries matches listRun without touching checkpoint artifacts on disk
    sessions.create({
      sessionId: "sess-a",
      runId: "run-1",
      actor: { role: "architect", id: "arch-1" },
      occurredAt: "2026-12-03T00:00:00.000Z",
    });
    await sessions.checkpoint(
      "sess-a",
      { messages: [{ id: "m1", role: "user", content: "hello" }], turns: 7, seenCallIds: [] },
      "2026-12-03T00:00:01.000Z",
    );
    sessions.suspend("sess-a", "paused", "user paused", "2026-12-03T00:00:02.000Z");
    const full = await sessions.listRun("run-1");
    const summaries = sessions.listRunSummaries("run-1");
    assert.deepEqual(
      summaries.map((s) => ({
        sessionId: s.sessionId,
        actor: s.actor,
        status: s.status,
        turns: s.turns,
        suspensionReason: s.suspensionReason,
        error: s.error,
        lastSequence: s.lastSequence,
      })),
      full.map((s) => ({
        sessionId: s.sessionId,
        actor: s.actor,
        status: s.status,
        turns: s.checkpoint?.turns ?? 0,
        suspensionReason: s.suspensionReason,
        error: s.error,
        lastSequence: s.lastSequence,
      })),
    );

    // 2. SqliteToolLedger.listRunAfter returns exact incremental events
    const key1 = "run-1\0sess-a\0call-1";
    ledger.begin({
      key: key1,
      runId: "run-1",
      sessionId: "sess-a",
      callId: "call-1",
      toolName: "fs.read",
      fingerprint: "fp1",
      replaySafe: true,
      effect: "none",
      access: { capability: "fs.read" },
      outsideWorkspace: false,
      occurredAt: "2026-12-03T00:00:01.000Z",
    });
    const firstSlice = ledger.listRunAfter("run-1", 0);
    assert.equal(firstSlice.length, 1);
    ledger.complete(
      key1,
      "fp1",
      { callId: "call-1", toolName: "fs.read", isError: false, content: [{ type: "text", text: "ok" }] },
      "2026-12-03T00:00:02.000Z",
    );
    const secondSlice = ledger.listRunAfter("run-1", firstSlice[0]!.sequence);
    assert.equal(secondSlice.length, 1);
    assert.equal(secondSlice[0]!.type, "tool.completed");
    assert.equal(ledger.listRunAfter("run-1", secondSlice[0]!.sequence).length, 0);

    // 3. SqliteContextManifestStore.countRun matches listRun.length
    assert.equal(manifests.countRun("run-1"), 0);
    manifests.record({
      runId: "run-1",
      sessionId: "sess-a",
      actor: { role: "architect", id: "arch-1" },
      role: "architect",
      purpose: "architect:plan",
      limits: { maxBytes: 1000, maxEstimatedTokens: 250 },
      pack: { text: "hello", sections: [], omissions: [], digest: "d1", byteLength: 5, estimatedTokens: 2 },
      recordedAt: "2026-12-03T00:00:01.000Z",
    });
    assert.equal(manifests.countRun("run-1"), manifests.listRun("run-1").length);
    assert.equal(manifests.countRun("run-1"), 1);

    // 4. SqliteBudgetLedger.readonlySnapshot matches snapshot identically
    budget.startActive({
      scopeId: "run-1",
      segmentId: "seg-1",
      reserveMs: 100,
      occurredAt: "2026-12-03T00:00:01.000Z",
      idempotencyKey: "k1",
    });
    assert.deepEqual(budget.readonlySnapshot("run-1"), budget.snapshot("run-1"));
  } finally {
    sessions.close();
    ledger.close();
    manifests.close();
    budget.close();
    rmSync(root, { recursive: true, force: true });
  }
});
