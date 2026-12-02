import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  openSqliteDurableProcessKernel,
  semanticRequestFingerprint,
  type DurableProcessRuntimeWriter,
  type DurableProcessStoreKernel,
  type DurableSubprocessRecord,
  type PreparedSubprocessClaim,
} from "../src/durable-process-store.js";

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
