import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  createInMemoryDurableProcessKernel,
  durableRecoveryIdentity,
  openSqliteDurableProcessKernel,
  semanticRequestFingerprint,
  parseDurableSubprocessRecord,
  type DurableProcessStoreKernel,
  type DurableProcessRuntimeWriter,
  type DurableSubprocessRecord,
  type PreparedSubprocessClaim,
} from "../src/durable-process-store.js";
import { assertSubprocessCleanupSettled } from "../src/inspection-cleanup.js";
import { verifyFullWindowsBoot } from "../src/windows-reboot-recovery.js";

const stateKey = new Uint8Array(32).fill(7);
const semantic = {
  intent: {
    runId: "run-1",
    invocationId: "invoke-1",
    kind: "command",
    executable: "tool",
    arguments: ["--token=secret-value"],
    workingDirectory: "C:\\host\\project",
    requiredLifecycleScope: "contained_workload",
    requestedCapabilities: [],
  },
  ambientEnvironment: { API_KEY: "secret-value", PATH: "safe" },
  grantId: "grant-1",
  grantBindingDigest: "b".repeat(64),
  deadline: "2026-01-01T01:00:00.000Z",
  signalPresent: false,
  signalInitiallyAborted: false,
} as const;
const fingerprint = semanticRequestFingerprint(stateKey, semantic);
const prepared = (
  overrides: Partial<PreparedSubprocessClaim> = {},
): PreparedSubprocessClaim => ({
  schemaVersion: 2,
  revision: 0,
  logicalProcessId: "proc-1",
  invocationId: "invoke-1",
  runId: "run-1",
  requestFingerprint: fingerprint,
  retryKey: fingerprint,
  ownerId: "owner-1",
  leaseExpiresAt: "2026-01-01T00:05:00.000Z",
  outputOwnerId: "output-proc-1",
  outputPrepared: false,
  state: "prepared",
  history: [{ state: "prepared", at: "2026-01-01T00:00:00.000Z" }],
  requiredLifecycleScope: "contained_workload",
  requiredCapabilities: [],
  environmentAudit: {
    inheritedNames: [],
    removedNames: [],
    explicitSafeNames: [],
    grantedNames: [],
  },
  escalation: [],
  cleanup: { state: "pending" },
  ...overrides,
});
function writerFor(kernel: DurableProcessStoreKernel): {
  claim: DurableProcessRuntimeWriter["claim"];
  apply(command: Record<string, unknown>): DurableSubprocessRecord;
} {
  for (const key of Object.getOwnPropertySymbols(kernel)) {
    const value = Object.getOwnPropertyDescriptor(kernel, key)?.value as
      DurableProcessRuntimeWriter | undefined;
    if (
      value &&
      typeof value.claim === "function" &&
      typeof value.apply === "function"
    )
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
  throw new Error("missing test writer");
}

test("current prepared claims durably bind explicit lifecycle scope", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const claim = {
    ...prepared(),
    requiredLifecycleScope: "process_group",
  } as unknown as PreparedSubprocessClaim;
  const record = writerFor(kernel).claim(claim).record;
  assert.equal((record as DurableSubprocessRecord & { requiredLifecycleScope?: string }).requiredLifecycleScope, "process_group");
});

test("offline full Windows reboot retires only the fenced pending observation and preserves unknown output", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "aiboard-windows-reboot-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "state.sqlite");
  const kernel = openSqliteDurableProcessKernel(file, stateKey);
  try {
    const writer = writerFor(kernel);
    let record = writer.claim(prepared()).record;
    const apply = (command: Record<string, unknown>) => writer.apply({ invocationId: record.invocationId, expectedRevision: record.revision, ...command });
    record = apply({ type: "mark_output_prepared", at: "2026-01-01T00:00:01.000Z" });
    record = apply({ type: "mark_launching", at: "2026-01-01T00:00:02.000Z" });
    const binding = {
      registryId: "registry", backendId: "runner-windows-job-v1", implementationGeneration: "generation",
      implementationDigest: "b".repeat(64), attestationVersion: 1, attestationDigest: "c".repeat(64), opaqueIdentity: "identity",
      birthFingerprint: { observedAt: "2026-01-01T00:00:03.000Z", discriminator: "birth" },
      rootPid: 123, startedAt: "2026-01-01T00:00:03.000Z",
    };
    record = apply({ type: "bind_launch", at: binding.startedAt, binding });
    record = apply({ type: "begin_effect", at: "2026-01-01T00:00:04.000Z", effectId: "observe-1", family: "backend_observe", resolution: "commit" });
    const proof = {
      originalBootStartedAt: "2025-12-31T23:00:00.000Z", originalBootRecordId: 10, bootStartedAt: "2026-01-01T01:00:00.000Z",
      bootRecordId: 100, bootTypeRecordId: 105, supervisorLogHash: "d".repeat(64), bindingFingerprint: durableRecoveryIdentity(binding),
      interruptedEffectId: "observe-1", sameInstallationConfirmed: true,
    };
    const retire = { type: "retire_windows_observation_after_reboot", at: "2026-01-01T02:00:00.000Z", ownerId: "recovery-1", fencingToken: 2, proof };
    assert.throws(() => apply({ type: "takeover_lease", at: retire.at, leaseExpiresAt: retire.at, ownerId: "recovery-1", fencingToken: 2 }), /unresolved/i);
    assert.throws(() => apply({ ...retire, expectedRevision: record.revision - 1 }), /revision/i);
    assert.throws(() => apply({ ...retire, fencingToken: 1 }), /fence/i);
    assert.throws(() => apply({ ...retire, proof: { ...proof, sameInstallationConfirmed: false } }), /installation/i);
    assert.throws(() => apply({ ...retire, proof: { ...proof, bindingFingerprint: "e".repeat(64) } }), /match/i);
    assert.throws(() => apply({ ...retire, proof: { ...proof, interruptedEffectId: "observe-2" } }), /stale/i);
    assert.throws(() => apply({ ...retire, proof: { ...proof, bootStartedAt: "2026-01-01T00:02:00.000Z" } }), /expired lease/i);
    const retired = apply(retire);
    assert.deepEqual(retired.mutations.slice(0, -1), record.mutations);
    assert.equal(retired.observation, undefined);
    assert.equal(retired.output, undefined);
    assert.equal(retired.result, undefined);
    assert.deepEqual(retired.pendingEffects, []);
  } finally { kernel.store.close(); }
  const reopened = openSqliteDurableProcessKernel(file, stateKey, { readOnly: true });
  try {
    assert.deepEqual(reopened.store.listUnsettledRowIds?.(), []);
    assert.equal(reopened.store.readByInvocation("invoke-1")?.state, "reboot_retired");
    assert.deepEqual(assertSubprocessCleanupSettled(reopened.store).cleaned, []);
  } finally { reopened.store.close(); }
});

test("Windows boot recovery requires the current full boot, matching local events, and stable chronology", () => {
  const old = "2026-01-01T00:00:00.000Z";
  const birth = "2026-01-01T06:00:00.000Z";
  const boot = "2026-01-02T00:00:00.000Z";
  const now = "2026-01-02T08:00:00.000Z";
  const records = {
    machine: "localhost", osBoot: boot,
    starts: [{ id: 20, machine: "localhost", at: boot, logged: boot }, { id: 10, machine: "localhost", at: old, logged: old }],
    type: { id: 23, machine: "localhost", at: boot, value: "0" }, adjustments: [],
  };
  assert.equal(verifyFullWindowsBoot(records, birth, now).bootRecordId, 20);
  assert.throws(() => verifyFullWindowsBoot(records, boot, now), /verified/i);
  assert.throws(() => verifyFullWindowsBoot({ ...records, osBoot: old }, birth, now), /verified/i);
  assert.throws(() => verifyFullWindowsBoot({ ...records, type: { ...records.type, value: "1" } }, birth, now), /verified/i);
  assert.throws(() => verifyFullWindowsBoot({ ...records, type: { ...records.type, machine: "other" } }, birth, now), /verified/i);
  assert.throws(() => verifyFullWindowsBoot({ ...records, adjustments: [{ id: 11, old, new: birth }] }, birth, now), /clock change/i);
});

test("Runner-created store kernel rejects structural authority and claims output intent durably", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  writerFor(kernel).claim(prepared());
  assert.throws(
    () => writerFor({ store: kernel.store } as never),
    /missing test writer/i,
  );
  assert.equal(
    kernel.store.readByInvocation("invoke-1")?.outputOwnerId,
    "output-proc-1",
  );
});

test("strict per-state parser rejects forged prepared completion and illegal state fields", () => {
  const base = writerFor(createInMemoryDurableProcessKernel(stateKey)).claim(
    prepared(),
  ).record;
  const forged = {
    ...base,
    result: { outcome: "exited", finishedAt: "x" },
    backendBinding: {
      registryId: "r",
      backendId: "b",
      attestationVersion: 1,
      attestationDigest: "b".repeat(64),
      opaqueIdentity: "o",
      birthFingerprint: { observedAt: "x", discriminator: "d" },
    },
  };
  assert.throws(
    () => parseDurableSubprocessRecord(forged),
    /durable process record|prepared/i,
  );
  assert.throws(
    () => parseDurableSubprocessRecord({ ...base, unknown: true }),
    /unknown field/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...base,
        cleanup: { state: "verified_empty", verifiedAt: "x" },
      }),
    /durable process record|prepared|cleanup|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...base,
        state: "backend_unavailable",
        history: [...base.history, { state: "backend_unavailable", at: "x" }],
        result: { outcome: "exited", finishedAt: "x" },
      }),
    /cannot contain a result|unknown field/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...base,
        state: "cleaned",
        history: [...base.history, { state: "cleaned", at: "x" }],
      }),
    /illegal transition|requires|history|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...base,
        revision: 2,
        outputPrepared: true,
        state: "running",
        history: [
          ...base.history,
          { state: "launching", at: "b" },
          { state: "running", at: "c" },
        ],
        backendBinding: {
          registryId: "registry",
          backendId: "fake",
          implementationGeneration: "generation",
          implementationDigest: "d".repeat(64),
          attestationVersion: 1,
          attestationDigest: "b".repeat(64),
          opaqueIdentity: "",
          birthFingerprint: { observedAt: "c", discriminator: "birth" },
          rootPid: 42,
          startedAt: "c",
        },
      }),
    /opaqueIdentity|invalid/i,
  );
});

test("closed mutation log is the sole authority for prepared and terminal row facts", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  const claimed = writer.claim(prepared()).record;
  assert.deepEqual(
    claimed.mutations.map((entry) => (entry as { readonly kind: string }).kind),
    ["prepared"],
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...claimed,
        outputPrepared: true,
        environmentAudit: {
          inheritedNames: ["FORGED"],
          removedNames: [],
          explicitSafeNames: [],
          grantedNames: [],
        },
      }),
    /mutation|derived|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...claimed,
        revision: 1,
        history: [
          ...claimed.history,
          {
            state: "prepared",
            at: "2026-01-01T00:00:01.000Z",
            reason: "forged_duplicate",
          },
        ],
        mutations: [
          ...claimed.mutations,
          {
            ...claimed.mutations[0],
            revision: 1,
            at: "2026-01-01T00:00:01.000Z",
          },
        ],
      }),
    /prepared mutation|mutation.*invalid|sequence/i,
  );

  let record = writer.apply({
    type: "mark_output_prepared",
    invocationId: "invoke-1",
    expectedRevision: claimed.revision,
    at: "2026-01-01T00:00:01.000Z",
  });
  record = writer.apply({
    type: "record_environment",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:02.000Z",
    environmentAudit: {
      inheritedNames: ["PATH"],
      removedNames: [],
      explicitSafeNames: [],
      grantedNames: [],
    },
  });
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...record,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      }),
    /mutation|derived|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...record,
        history: record.history.map((entry, index) =>
          index === 1 ? { ...entry, reason: "forged_kind" } : entry,
        ),
      }),
    /mutation|derived|projection/i,
  );
  const reordered = structuredClone(record) as unknown as Record<string, unknown>;
  reordered.mutations = [
    record.mutations[0]!,
    record.mutations[2]!,
    record.mutations[1]!,
  ];
  assert.throws(
    () => parseDurableSubprocessRecord(reordered),
    /mutation sequence|projection|invalid/i,
  );
});

test("monotonic fencing rejects a stale owner even after it rereads the new revision", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  const initial = writer.claim(prepared()).record as DurableSubprocessRecord & {
    readonly fencingToken?: number;
  };
  assert.equal(initial.fencingToken, 1);
  const taken = writer.apply({
    type: "takeover_lease",
    invocationId: "invoke-1",
    expectedRevision: initial.revision,
    ownerId: "owner-2",
    fencingToken: 2,
    at: "2026-01-01T00:06:00.000Z",
    leaseExpiresAt: "2026-01-01T00:11:00.000Z",
  } as never) as typeof initial;
  assert.equal(taken.fencingToken, 2);
  assert.throws(
    () =>
      writer.apply({
        type: "mark_output_prepared",
        invocationId: "invoke-1",
        expectedRevision: taken.revision,
        ownerId: "owner-1",
        fencingToken: 1,
        at: "2026-01-01T00:06:01.000Z",
      } as never),
    /owner|fenc/i,
  );
});

test("effect journal rejects takeover, stale settlement, and replay until semantic commit", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  let record = writer.claim(prepared()).record;
  record = writer.apply({
    type: "begin_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:01.000Z",
    effectId: "effect-read",
    family: "backend_reconcile",
    resolution: "settle",
  });
  assert.throws(
    () =>
      writer.apply({
        type: "settle_effect",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: "2026-01-01T00:00:02.000Z",
        effectId: "effect-forged",
        leaseExpiresAt: "2026-01-01T00:10:00.000Z",
      }),
    /stale|replayed/i,
  );
  assert.throws(
    () =>
      writer.apply({
        type: "settle_effect",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        ownerId: "owner-forged",
        fencingToken: record.fencingToken,
        at: "2026-01-01T00:00:02.000Z",
        effectId: "effect-read",
        leaseExpiresAt: "2026-01-01T00:10:00.000Z",
      }),
    /owner|fencing|stale/i,
  );
  record = writer.apply({
    type: "settle_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:02.000Z",
    effectId: "effect-read",
    leaseExpiresAt: "2026-01-01T00:10:00.000Z",
  });
  assert.deepEqual(record.pendingEffects, []);
  assert.throws(
    () =>
      writer.apply({
        type: "settle_effect",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: "2026-01-01T00:00:03.000Z",
        effectId: "effect-read",
        leaseExpiresAt: "2026-01-01T00:10:00.000Z",
      }),
    /no matching|settlement/i,
  );

  record = writer.apply({
    type: "begin_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:04.000Z",
    effectId: "effect-write",
    family: "output_finalize",
    resolution: "commit",
  });
  record = writer.apply({
    type: "complete_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:05.000Z",
    effectId: "effect-write",
    leaseExpiresAt: "2026-01-01T00:10:00.000Z",
  });
  assert.equal(record.pendingEffects[0]?.phase, "completed");
  assert.throws(
    () =>
      writer.apply({
        type: "takeover_lease",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        ownerId: "owner-2",
        fencingToken: record.fencingToken + 1,
        at: "2026-01-01T00:20:00.000Z",
        leaseExpiresAt: "2026-01-01T00:25:00.000Z",
      }),
    /effect outcome.*unresolved/i,
  );
  record = writer.apply({
    type: "mark_output_prepared",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:06.000Z",
  });
  assert.equal(record.pendingEffects[0]?.family, "output_finalize");
  assert.equal(record.outputPrepared, true);
  const legacy = structuredClone(record) as unknown as Record<string, unknown>;
  legacy.pendingEffect = record.pendingEffects[0];
  delete legacy.pendingEffects;
  assert.equal(
    parseDurableSubprocessRecord(legacy).pendingEffects[0]?.effectId,
    "effect-write",
  );
});

test("effect journal preserves concurrent markers and consumes only the exact family effect id", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  let record = writer.claim(prepared()).record;
  for (const [effectId, family] of [
    ["effect-reopen", "output_reopen"],
    ["effect-reconcile", "backend_reconcile"],
  ] as const) {
    record = writer.apply({
      type: "begin_effect",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: "2026-01-01T00:00:01.000Z",
      effectId,
      family,
      resolution: "commit",
    });
  }
  assert.deepEqual(
    (record as unknown as { pendingEffects: readonly { effectId: string }[] })
      .pendingEffects.map(({ effectId }) => effectId),
    ["effect-reopen", "effect-reconcile"],
  );
  for (const effectId of ["effect-reconcile", "effect-reopen"] as const) {
    record = writer.apply({
      type: "complete_effect",
      invocationId: record.invocationId,
      expectedRevision: record.revision,
      at: "2026-01-01T00:00:02.000Z",
      effectId,
      leaseExpiresAt: "2026-01-01T00:05:00.000Z",
    });
    if (effectId === "effect-reconcile")
      assert.deepEqual(
        (record as unknown as {
          pendingEffects: readonly { effectId: string; phase: string }[];
        }).pendingEffects.map(({ effectId: id, phase }) => ({ id, phase })),
        [
          { id: "effect-reopen", phase: "started" },
          { id: "effect-reconcile", phase: "completed" },
        ],
      );
  }
  record = writer.apply({
    type: "mark_output_prepared",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:03.000Z",
  });
  assert.equal(
    (record as unknown as { pendingEffects: readonly unknown[] }).pendingEffects
      .length,
    2,
  );
  record = writer.apply({
    type: "record_output_reopen",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:04.000Z",
    effectId: "effect-reopen",
  });
  assert.deepEqual(
    (record as unknown as { pendingEffects: readonly { effectId: string }[] })
      .pendingEffects.map(({ effectId }) => effectId),
    ["effect-reconcile"],
  );
  assert.throws(
    () =>
      writer.apply({
        type: "record_output_reopen",
        invocationId: record.invocationId,
        expectedRevision: record.revision,
        at: "2026-01-01T00:00:05.000Z",
        effectId: "effect-reconcile",
      }),
    /family|consumer|effect/i,
  );
  assert.equal(
    (kernel.store.readByInvocation("invoke-1") as unknown as {
      pendingEffects: readonly unknown[];
    }).pendingEffects.length,
    1,
  );
});

test("effect family consumer matrix accepts only the exact semantic mutation", () => {
  const families = [
    "output_reopen",
    "backend_reconcile",
    "backend_observe",
    "backend_signal",
    "output_finalize",
    "backend_verify_empty",
    "backend_release",
  ] as const;
  type Family = (typeof families)[number];
  const binding = {
    registryId: "registry",
    backendId: "fake",
    implementationGeneration: "generation",
    implementationDigest: "b".repeat(64),
    attestationVersion: 1,
    attestationDigest: "c".repeat(64),
    opaqueIdentity: "identity",
    birthFingerprint: {
      observedAt: "2026-01-01T00:00:00.000Z",
      discriminator: "birth",
    },
    startedAt: "2026-01-01T00:00:00.000Z",
  };
  const setup = (family: Family) => {
    const kernel = createInMemoryDurableProcessKernel(stateKey);
    const writer = writerFor(kernel);
    let record = writer.claim(prepared()).record;
    const apply = (command: Record<string, unknown>) => {
      record = writer.apply({
        ...command,
        invocationId: record.invocationId,
        expectedRevision: record.revision,
      });
    };
    const running = () => {
      apply({ type: "mark_output_prepared", at: "2026-01-01T00:00:01.000Z" });
      apply({
        type: "record_environment",
        at: "2026-01-01T00:00:02.000Z",
        environmentAudit: {
          inheritedNames: [],
          removedNames: [],
          explicitSafeNames: [],
          grantedNames: [],
        },
      });
      apply({ type: "mark_launching", at: "2026-01-01T00:00:03.000Z" });
      apply({ type: "bind_launch", at: "2026-01-01T00:00:04.000Z", binding });
    };
    if (["backend_observe", "backend_signal", "output_finalize", "backend_release"].includes(family))
      running();
    if (family === "backend_signal") {
      apply({ type: "request_stop", at: "2026-01-01T00:00:05.000Z", reason: "cancelled" });
      apply({ type: "start_escalation", requestedAt: "2026-01-01T00:00:06.000Z", action: "interrupt" });
    }
    if (family === "output_finalize" || family === "backend_release")
      apply({
        type: "record_exit",
        at: "2026-01-01T00:00:05.000Z",
        observation: { exitCode: 0, observedAt: "2026-01-01T00:00:05.000Z" },
      });
    if (family === "backend_release") {
      apply({ type: "begin_verify", at: "2026-01-01T00:00:06.000Z", output: [] });
      apply({
        type: "begin_effect",
        at: "2026-01-01T00:00:07.000Z",
        effectId: "seed-verify",
        family: "backend_verify_empty",
        resolution: "commit",
      });
      apply({
        type: "complete_effect",
        at: "2026-01-01T00:00:08.000Z",
        effectId: "seed-verify",
        leaseExpiresAt: "2026-01-01T00:05:00.000Z",
      });
      apply({
        type: "record_empty_verification",
        at: "2026-01-01T00:00:09.000Z",
        effectId: "seed-verify",
        verification: { empty: true, proofArtifactId: "proof" },
      });
    }
    return { kernel, writer, get record() { return record; }, apply };
  };
  const consumer = (family: Family, effectId: string) => {
    const common = { at: "2026-01-01T00:01:00.000Z", effectId };
    switch (family) {
      case "output_reopen":
        return { ...common, type: "record_output_reopen" };
      case "backend_reconcile":
        return { ...common, type: "record_reconciliation", outcome: "running" };
      case "backend_observe":
        return {
          ...common,
          type: "record_exit",
          observation: { exitCode: 0, observedAt: common.at },
        };
      case "backend_signal":
        return {
          ...common,
          type: "finish_escalation",
          action: "interrupt",
          completedAt: common.at,
          outcome: "exited",
        };
      case "output_finalize":
        return { ...common, type: "begin_verify", output: [] };
      case "backend_verify_empty":
        return {
          ...common,
          type: "record_empty_verification",
          verification: { empty: true, proofArtifactId: "proof" },
        };
      case "backend_release":
        return {
          ...common,
          type: "complete",
          cleanup: { state: "verified_empty", verifiedAt: common.at },
          result: {
            outcome: "exited",
            exitCode: 0,
            startedAt: binding.startedAt,
            finishedAt: common.at,
          },
        };
    }
  };

  for (const family of families) {
    const context = setup(family);
    const effectId = `effect-${family}`;
    context.apply({
      type: "begin_effect",
      at: "2026-01-01T00:00:10.000Z",
      effectId,
      family,
      resolution: "commit",
    });
    context.apply({
      type: "complete_effect",
      at: "2026-01-01T00:00:11.000Z",
      effectId,
      leaseExpiresAt: "2026-01-01T00:05:00.000Z",
    });
    for (const wrong of families.filter((candidate) => candidate !== family)) {
      assert.throws(
        () => context.apply(consumer(wrong, effectId)),
        /wrong semantic consumer family/i,
        `${family} must reject ${wrong}`,
      );
      assert.equal(context.record.pendingEffects[0]?.effectId, effectId);
    }
    context.apply(consumer(family, effectId));
    assert.deepEqual(context.record.pendingEffects, [], family);
  }
});

test("late exact signal consumer cannot weaken an already proven exit", () => {
  for (const lateOutcome of ["running", "failed"] as const) {
    const kernel = createInMemoryDurableProcessKernel(stateKey);
    const writer = writerFor(kernel);
    let record = writer.claim(prepared()).record;
    const apply = (command: Record<string, unknown>) => {
      record = writer.apply({
        ...command,
        invocationId: record.invocationId,
        expectedRevision: record.revision,
      });
    };
    apply({
      type: "mark_output_prepared",
      at: "2026-01-01T00:00:01.000Z",
    });
    apply({
      type: "record_environment",
      at: "2026-01-01T00:00:02.000Z",
      environmentAudit: {
        inheritedNames: [],
        removedNames: [],
        explicitSafeNames: [],
        grantedNames: [],
      },
    });
    apply({ type: "mark_launching", at: "2026-01-01T00:00:03.000Z" });
    apply({
      type: "bind_launch",
      at: "2026-01-01T00:00:04.000Z",
      binding: {
        registryId: "registry",
        backendId: "fake",
        implementationGeneration: "generation",
        implementationDigest: "b".repeat(64),
        attestationVersion: 1,
        attestationDigest: "c".repeat(64),
        opaqueIdentity: "identity",
        birthFingerprint: {
          observedAt: "2026-01-01T00:00:04.000Z",
          discriminator: "birth",
        },
        startedAt: "2026-01-01T00:00:04.000Z",
      },
    });
    apply({
      type: "begin_effect",
      at: "2026-01-01T00:00:05.000Z",
      effectId: "effect-observe",
      family: "backend_observe",
      resolution: "commit",
    });
    apply({
      type: "request_stop",
      at: "2026-01-01T00:00:06.000Z",
      reason: "cancelled",
    });
    apply({
      type: "start_escalation",
      requestedAt: "2026-01-01T00:00:07.000Z",
      action: "interrupt",
    });
    apply({
      type: "begin_effect",
      at: "2026-01-01T00:00:08.000Z",
      effectId: "effect-signal",
      family: "backend_signal",
      resolution: "commit",
    });
    apply({
      type: "complete_effect",
      at: "2026-01-01T00:00:09.000Z",
      effectId: "effect-observe",
      leaseExpiresAt: "2026-01-01T00:05:00.000Z",
    });
    apply({
      type: "record_exit",
      at: "2026-01-01T00:00:10.000Z",
      effectId: "effect-observe",
      observation: {
        exitCode: 0,
        observedAt: "2026-01-01T00:00:10.000Z",
      },
    });
    apply({
      type: "complete_effect",
      at: "2026-01-01T00:00:11.000Z",
      effectId: "effect-signal",
      leaseExpiresAt: "2026-01-01T00:05:00.000Z",
    });
    const provenExit = record;
    apply({
      type: "finish_escalation",
      completedAt: "2026-01-01T00:00:12.000Z",
      effectId: "effect-signal",
      action: "interrupt",
      outcome: lateOutcome,
    });
    assert.equal(record.state, "exited", lateOutcome);
    assert.deepEqual(record.observation, provenExit.observation, lateOutcome);
    assert.deepEqual(
      record.history.slice(0, provenExit.history.length),
      provenExit.history,
      lateOutcome,
    );
    assert.ok(
      record.history
        .slice(provenExit.history.length)
        .every(({ state }) => state === "exited"),
      lateOutcome,
    );
    assert.equal(record.escalation.at(-1)?.outcome, "exited", lateOutcome);
    assert.deepEqual(record.pendingEffects, [], lateOutcome);
  }
});

test("completed effect marker survives SQLite restart and tampering fails integrity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-effect-journal-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "process.sqlite");
  const first = openSqliteDurableProcessKernel(path, stateKey);
  const writer = writerFor(first);
  let record = writer.claim(prepared()).record;
  record = writer.apply({
    type: "begin_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:01.000Z",
    effectId: "effect-release",
    family: "backend_release",
    resolution: "commit",
  });
  record = writer.apply({
    type: "begin_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:01.500Z",
    effectId: "effect-reopen",
    family: "output_reopen",
    resolution: "commit",
  });
  record = writer.apply({
    type: "complete_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:02.000Z",
    effectId: "effect-release",
    leaseExpiresAt: "2026-01-01T00:05:00.000Z",
  });
  record = writer.apply({
    type: "complete_effect",
    invocationId: record.invocationId,
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:02.500Z",
    effectId: "effect-reopen",
    leaseExpiresAt: "2026-01-01T00:05:00.000Z",
  });
  assert.deepEqual(
    record.pendingEffects.map(({ family, phase }) => ({ family, phase })),
    [
      { family: "backend_release", phase: "completed" },
      { family: "output_reopen", phase: "completed" },
    ],
  );
  first.store.close();

  const reopened = openSqliteDurableProcessKernel(path, stateKey);
  const persisted = reopened.store.readByInvocation("invoke-1")!;
  assert.equal(persisted.pendingEffects[0]?.family, "backend_release");
  assert.equal(persisted.pendingEffects[0]?.phase, "completed");
  assert.equal(persisted.pendingEffects[1]?.family, "output_reopen");
  const legacyProjection = structuredClone(persisted) as unknown as Record<
    string,
    unknown
  >;
  legacyProjection.pendingEffect = persisted.pendingEffects[0];
  delete legacyProjection.pendingEffects;
  assert.throws(
    () => parseDurableSubprocessRecord(legacyProjection),
    /projection|mutation|journal/i,
    "a singular legacy projection cannot erase a concurrent marker",
  );
  assert.throws(
    () =>
      writerFor(reopened).apply({
        type: "takeover_lease",
        invocationId: persisted.invocationId,
        expectedRevision: persisted.revision,
        ownerId: "owner-2",
        fencingToken: persisted.fencingToken + 1,
        at: "2026-01-01T00:10:00.000Z",
        leaseExpiresAt: "2026-01-01T00:15:00.000Z",
      }),
    /effect outcome.*unresolved/i,
  );
  reopened.store.close();

  const raw = new DatabaseSync(path);
  const row = raw
    .prepare("SELECT record_json FROM durable_processes WHERE invocation_id = ?")
    .get("invoke-1") as { record_json: string };
  const forged = JSON.parse(row.record_json) as {
    pendingEffects: Array<{ family: string }>;
  };
  forged.pendingEffects[0]!.family = "backend_reconcile";
  raw
    .prepare("UPDATE durable_processes SET record_json = ? WHERE invocation_id = ?")
    .run(JSON.stringify(forged), "invoke-1");
  raw.close();
  const corrupted = openSqliteDurableProcessKernel(path, stateKey);
  assert.throws(
    () => corrupted.store.readByInvocation("invoke-1"),
    /corrupt|integrity/i,
  );
  corrupted.store.close();
});

test("blocked-exit recovery mutation is authenticated and scoped only to bound cleanup blockers", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  let record = writer.claim(prepared()).record;
  for (const command of [
    { type: "mark_output_prepared", at: "2026-01-01T00:00:01.000Z" },
    {
      type: "record_environment",
      at: "2026-01-01T00:00:02.000Z",
      environmentAudit: {
        inheritedNames: [],
        removedNames: [],
        explicitSafeNames: [],
        grantedNames: [],
      },
    },
    { type: "mark_launching", at: "2026-01-01T00:00:03.000Z" },
  ]) record = writer.apply({ ...command, invocationId: "invoke-1", expectedRevision: record.revision });
  record = writer.apply({
    type: "bind_launch",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:04.000Z",
    binding: {
      registryId: "registry",
      backendId: "fake",
      implementationGeneration: "generation",
      implementationDigest: "b".repeat(64),
      attestationVersion: 1,
      attestationDigest: "c".repeat(64),
      opaqueIdentity: "identity",
      birthFingerprint: { observedAt: "2026-01-01T00:00:04.000Z", discriminator: "birth" },
      startedAt: "2026-01-01T00:00:04.000Z",
    },
  });
  assert.throws(() => writer.apply({
    type: "resume_blocked_exit",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:05.000Z",
    observation: { exitCode: 0, observedAt: "2026-01-01T00:00:05.000Z" },
  }), /illegal.*running|cleanup_blocked/i);
  record = writer.apply({
    type: "fail",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:05.000Z",
    state: "cleanup_blocked",
    detail: "owned process remains",
    cleanup: {
      state: "failed",
      failedAt: "2026-01-01T00:00:05.000Z",
      code: "launch_cleanup_blocked",
      detail: "owned process remains",
    },
    result: {
      outcome: "cleanup_failed",
      startedAt: "2026-01-01T00:00:04.000Z",
      finishedAt: "2026-01-01T00:00:05.000Z",
    },
  });
  assert.throws(() => writer.apply({
    type: "resume_blocked_exit",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    ownerId: "owner-stale",
    fencingToken: record.fencingToken,
    at: "2026-01-01T00:00:06.000Z",
    observation: { exitCode: 0, observedAt: "2026-01-01T00:00:06.000Z" },
  }), /owner|fenc/i);
  record = writer.apply({
    type: "resume_blocked_exit",
    invocationId: "invoke-1",
    expectedRevision: record.revision,
    at: "2026-01-01T00:00:06.000Z",
    observation: { exitCode: 0, observedAt: "2026-01-01T00:00:06.000Z" },
  });
  assert.equal(record.state, "exited");
  assert.equal(record.result, undefined);
  assert.deepEqual(record.cleanup, { state: "pending" });
  assert.equal(record.mutations.at(-1)?.kind, "resume_blocked_exit");
});

test("terminal parser cross-validates history revision observation stop result escalation and cleanup", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  const preparedBase = writer.claim(prepared()).record;
  let valid = preparedBase;
  valid = writer.apply({
    type: "mark_output_prepared",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:01.000Z",
  });
  valid = writer.apply({
    type: "record_environment",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:02.000Z",
    environmentAudit: {
      inheritedNames: ["PATH"],
      removedNames: [],
      explicitSafeNames: [],
      grantedNames: [],
    },
  });
  valid = writer.apply({
    type: "mark_launching",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:03.000Z",
  });
  valid = writer.apply({
    type: "bind_launch",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:04.000Z",
    binding: {
      registryId: "registry",
      backendId: "fake",
      implementationGeneration: "generation",
      implementationDigest: "b".repeat(64),
      attestationVersion: 1,
      attestationDigest: "c".repeat(64),
      opaqueIdentity: "identity",
      birthFingerprint: {
        observedAt: "2026-01-01T00:00:04.000Z",
        discriminator: "birth",
      },
      startedAt: "2026-01-01T00:00:04.000Z",
    },
  });
  valid = writer.apply({
    type: "record_exit",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:05.000Z",
    observation: {
      exitCode: 0,
      observedAt: "2026-01-01T00:00:05.000Z",
    },
  });
  const output = [
    {
      stream: "stdout" as const,
      tail: "",
      totalBytes: 0,
      truncated: false,
      spillBytes: 0,
      lossyBytes: 0,
    },
    {
      stream: "stderr" as const,
      tail: "",
      totalBytes: 0,
      truncated: false,
      spillBytes: 0,
      lossyBytes: 0,
    },
  ];
  valid = writer.apply({
    type: "begin_verify",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:06.000Z",
    output,
  });
  valid = writer.apply({
    type: "complete",
    invocationId: "invoke-1",
    expectedRevision: valid.revision,
    at: "2026-01-01T00:00:07.000Z",
    cleanup: {
      state: "verified_empty",
      verifiedAt: "2026-01-01T00:00:07.000Z",
    },
    result: {
      outcome: "exited",
      exitCode: 0,
      startedAt: "2026-01-01T00:00:04.000Z",
      finishedAt: "2026-01-01T00:00:07.000Z",
    },
  });
  assert.doesNotThrow(() => parseDurableSubprocessRecord(valid));
  assert.throws(
    () => parseDurableSubprocessRecord({ ...valid, outputPrepared: false }),
    /output.*prepared|projection/i,
  );
  assert.throws(
    () => parseDurableSubprocessRecord({ ...valid, revision: 5 }),
    /history|revision|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...valid,
        history: [{ state: "running", at: "a" }, ...valid.history.slice(1)],
      }),
    /history|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...valid,
        result: { ...valid.result, exitCode: 9 },
      }),
    /consistent|invalid|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...valid,
        stopIntent: { reason: "cancelled", requestedAt: "d" },
      }),
    /consistent|invalid|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...preparedBase,
        escalation: [
          {
            action: "interrupt",
            requestedAt: "a",
            completedAt: "b",
            outcome: "running",
          },
        ],
      }),
    /escalation|projection/i,
  );
  assert.throws(
    () =>
      parseDurableSubprocessRecord({
        ...preparedBase,
        stopIntent: { reason: "cancelled", requestedAt: "a" },
        escalation: [
          {
            action: "interrupt",
            requestedAt: "a",
            completedAt: "b",
            outcome: "running",
          },
        ],
      }),
    /escalation|projection/i,
  );
});

test("keyed semantic fingerprint covers environment and deadline without dictionary-guessable SHA", () => {
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fingerprint.includes("secret-value"), false);
  assert.notEqual(
    semanticRequestFingerprint(stateKey, {
      ...semantic,
      ambientEnvironment: { ...semantic.ambientEnvironment, API_KEY: "other" },
    }),
    fingerprint,
  );
  assert.notEqual(
    semanticRequestFingerprint(stateKey, { ...semantic, signalPresent: true }),
    fingerprint,
  );
  assert.notEqual(
    semanticRequestFingerprint(stateKey, {
      ...semantic,
      deadline: "2026-01-01T02:00:00.000Z",
    }),
    fingerprint,
  );
  assert.notEqual(
    semanticRequestFingerprint(new Uint8Array(32).fill(8), semantic),
    fingerprint,
  );
});

test("exact prepare retries converge while divergent retries and stale CAS commands conflict", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  assert.equal(writer.claim(prepared()).won, true);
  assert.equal(
    writer.claim(prepared({ logicalProcessId: "proc-retry" })).record
      .logicalProcessId,
    "proc-1",
  );
  assert.throws(
    () => writer.claim(prepared({ requestFingerprint: "c".repeat(64) })),
    /idempotency conflict/i,
  );
  writer.apply({
    type: "mark_output_prepared",
    invocationId: "invoke-1",
    expectedRevision: 0,
    at: "2026-01-01T00:00:00.500Z",
  });
  writer.apply({
    type: "record_environment",
    invocationId: "invoke-1",
    expectedRevision: 1,
    at: "2026-01-01T00:00:00.600Z",
    environmentAudit: {
      inheritedNames: ["PATH"],
      removedNames: ["API_KEY"],
      explicitSafeNames: [],
      grantedNames: [],
    },
  });
  const launching = writer.apply({
    type: "mark_launching",
    invocationId: "invoke-1",
    expectedRevision: 2,
    at: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(launching.revision, 3);
  assert.throws(
    () =>
      writer.apply({
        type: "fail_launch",
        invocationId: "invoke-1",
        expectedRevision: 0,
        at: "x",
        detail: "stale",
      }),
    /revision conflict/i,
  );
});

test("a stop requested while launching survives a launch that is then not proven", () => {
  const kernel = createInMemoryDurableProcessKernel(stateKey);
  const writer = writerFor(kernel);
  writer.claim(prepared());
  let revision = 0;
  const apply = (command: Record<string, unknown>) => {
    const record = writer.apply({ invocationId: "invoke-1", expectedRevision: revision, ...command } as never);
    revision = record.revision;
    return record;
  };
  apply({ type: "mark_output_prepared", at: "2026-01-01T00:00:00.500Z" });
  apply({ type: "record_environment", at: "2026-01-01T00:00:00.600Z", environmentAudit: { inheritedNames: [], removedNames: [], explicitSafeNames: [], grantedNames: [] } });
  apply({ type: "mark_launching", at: "2026-01-01T00:00:01.000Z" });
  apply({ type: "request_stop", at: "2026-01-01T00:00:02.000Z", reason: "cancelled" });
  const failed = apply({ type: "fail_launch", at: "2026-01-01T00:00:03.000Z", detail: "cancelled before launch" });
  assert.equal(failed.state, "launch_not_proven");
  assert.equal(failed.stopIntent, undefined, "nothing ran, so the stop is satisfied");
  assert.equal(failed.result?.outcome, "launch_failed");
});

test("startup scans skip integrity-verified settled rows but keep unsettled and tampered ones", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-process-store-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "process.sqlite");
  const kernel = openSqliteDurableProcessKernel(path, stateKey);
  const writer = writerFor(kernel);
  const settle = (invocationId: string) => {
    writer.claim(prepared({ invocationId, logicalProcessId: `proc-${invocationId}`, outputOwnerId: `output-${invocationId}` }));
    let revision = 0;
    for (const command of [
      { type: "mark_output_prepared", at: "2026-01-01T00:00:00.500Z" },
      { type: "record_environment", at: "2026-01-01T00:00:00.600Z", environmentAudit: { inheritedNames: [], removedNames: [], explicitSafeNames: [], grantedNames: [] } },
      { type: "mark_launching", at: "2026-01-01T00:00:01.000Z" },
      { type: "fail_launch", at: "2026-01-01T00:00:03.000Z", detail: "not launched" },
    ]) revision = writer.apply({ invocationId, expectedRevision: revision, ...command } as never).revision;
  };
  settle("invoke-settled");
  settle("invoke-tampered");
  writer.claim(prepared({ invocationId: "invoke-open", logicalProcessId: "proc-open", outputOwnerId: "output-open" }));
  assert.equal(kernel.store.readByInvocation("invoke-settled")?.state, "launch_not_proven");
  kernel.store.close();
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT record_json FROM durable_processes WHERE invocation_id = ?").get("invoke-tampered") as { record_json: string };
  raw.prepare("UPDATE durable_processes SET record_json = ? WHERE invocation_id = ?")
    .run(row.record_json.replace("not launched", "forged detail"), "invoke-tampered");
  raw.close();
  const reopened = openSqliteDurableProcessKernel(path, stateKey, { readOnly: true });
  assert.deepEqual(reopened.store.listRowIds(), ["invoke-open", "invoke-settled", "invoke-tampered"]);
  assert.deepEqual(reopened.store.listUnsettledRowIds?.(), ["invoke-open", "invoke-tampered"],
    "a settled row is skipped only while its integrity holds");
  // Repeated warm scans on the same open store must preserve exact unsettled & tampered visibility.
  assert.deepEqual(reopened.store.listUnsettledRowIds?.(), ["invoke-open", "invoke-tampered"]);
  assert.deepEqual(reopened.store.listUnsettledAndCleanedBindings?.(), {
    unsettledIds: ["invoke-open", "invoke-tampered"],
    cleanedEntries: [],
  });
  assert.throws(() => reopened.store.readByInvocation("invoke-tampered"), /corrupt|integrity/i);
  reopened.store.close();
});

test("warm settled-row scans track newly claimed/cleaned rows, enforce inherited residue, and detect external in-place tampering", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-process-store-warm-"));
  const path = join(root, "process.sqlite");
  const kernel = openSqliteDurableProcessKernel(path, stateKey);
  t.after(async () => {
    kernel.store.close();
    await rm(root, { recursive: true, force: true });
  });
  const writer = writerFor(kernel);

  const claimAndClean = (invocationId: string, opaqueIdentity: string) => {
    writer.claim(prepared({ invocationId, logicalProcessId: `proc-${invocationId}`, outputOwnerId: `output-${invocationId}` }));
    let rev = 0;
    const output = [
      { stream: "stdout" as const, tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
      { stream: "stderr" as const, tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
    ];
    const steps: Array<Record<string, unknown>> = [
      { type: "mark_output_prepared", at: "2026-01-01T00:00:00.500Z" },
      { type: "record_environment", at: "2026-01-01T00:00:00.600Z", environmentAudit: { inheritedNames: [], removedNames: [], explicitSafeNames: [], grantedNames: [] } },
      { type: "mark_launching", at: "2026-01-01T00:00:01.000Z" },
      {
        type: "bind_launch",
        at: "2026-01-01T00:00:01.100Z",
        binding: {
          registryId: "registry",
          backendId: "fake",
          implementationGeneration: "generation",
          implementationDigest: "b".repeat(64),
          attestationVersion: 1,
          attestationDigest: "c".repeat(64),
          opaqueIdentity,
          birthFingerprint: { observedAt: "2026-01-01T00:00:01.100Z", discriminator: "birth" },
          startedAt: "2026-01-01T00:00:01.100Z",
        },
      },
      { type: "record_exit", at: "2026-01-01T00:00:02.000Z", observation: { exitCode: 0, observedAt: "2026-01-01T00:00:02.000Z" } },
      { type: "begin_verify", at: "2026-01-01T00:00:02.100Z", output },
      {
        type: "complete",
        at: "2026-01-01T00:00:02.200Z",
        cleanup: { state: "verified_empty", verifiedAt: "2026-01-01T00:00:02.200Z" },
        result: { outcome: "exited", exitCode: 0, startedAt: "2026-01-01T00:00:01.100Z", finishedAt: "2026-01-01T00:00:02.000Z" },
      },
    ];
    for (const step of steps) rev = writer.apply({ invocationId, expectedRevision: rev, ...step }).revision;
    return rev;
  };

  const rev1 = claimAndClean("invoke-clean-1", "identity-1");
  // Cold scan initializes PRAGMA data_version + verifiedSettled; subsequent scan is warm.
  assert.deepEqual(kernel.store.listUnsettledRowIds?.(), []);
  const firstSummary = kernel.store.listUnsettledAndCleanedBindings?.();
  assert.deepEqual(firstSummary?.unsettledIds, []);
  assert.equal(firstSummary?.cleanedEntries.length, 1);
  assert.equal(firstSummary?.cleanedEntries[0]?.invocationId, "invoke-clean-1");
  assert.equal(firstSummary?.cleanedEntries[0]?.revision, rev1);
  assert.equal(firstSummary?.cleanedEntries[0]?.binding.opaqueIdentity, "identity-1");

  // assertSubprocessCleanupSettled collects cleaned bindings and excludes inherited residue.
  const settledAll = assertSubprocessCleanupSettled(kernel.store);
  assert.deepEqual(settledAll.cleaned.map((b) => b.opaqueIdentity), ["identity-1"]);
  const settledWithInherited = assertSubprocessCleanupSettled(kernel.store, new Map([["invoke-clean-1", rev1]]));
  assert.deepEqual(settledWithInherited.cleaned, []);

  // Claim a new active invocation: must immediately surface as unsettled and fail assertSubprocessCleanupSettled.
  const active = writer.claim(prepared({ invocationId: "invoke-active-2", logicalProcessId: "proc-active-2", outputOwnerId: "output-active-2" })).record;
  assert.deepEqual(kernel.store.listUnsettledRowIds?.(), ["invoke-active-2"]);
  assert.throws(() => assertSubprocessCleanupSettled(kernel.store), /remains unverified/i);
  // Exempting active at its exact revision lets assertSubprocessCleanupSettled pass without including it in cleaned.
  const settledExempt = assertSubprocessCleanupSettled(kernel.store, new Map([[active.invocationId, active.revision]]));
  assert.deepEqual(settledExempt.cleaned.map((b) => b.opaqueIdentity), ["identity-1"]);

  // External SQLite handle mutating record_json in-place (same revision & integrity) must invalidate
  // the warm cache via PRAGMA data_version so both listUnsettledRowIds and teardown fail closed.
  const external = new DatabaseSync(path);
  try {
    const row = external.prepare("SELECT record_json FROM durable_processes WHERE invocation_id = ?").get("invoke-clean-1") as { record_json: string };
    external.prepare("UPDATE durable_processes SET record_json = ? WHERE invocation_id = ?")
      .run(row.record_json.replace("identity-1", "forged-id1"), "invoke-clean-1");
  } finally {
    external.close();
  }
  assert.deepEqual(kernel.store.listUnsettledRowIds?.(), ["invoke-active-2", "invoke-clean-1"],
    "external in-place record_json tampering must invalidate warm settled cache via PRAGMA data_version");
  assert.throws(
    () => assertSubprocessCleanupSettled(kernel.store, new Map([[active.invocationId, active.revision]])),
    /corrupt|integrity/i,
  );
});

test("SQLite prepare is atomic across concurrent store instances and divergent requests conflict", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-process-store-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "process.sqlite");
  const first = openSqliteDurableProcessKernel(path, stateKey);
  const second = openSqliteDurableProcessKernel(path, stateKey);
  const [left, right] = await Promise.all([
    Promise.resolve(writerFor(first).claim(prepared())),
    Promise.resolve(
      writerFor(second).claim(prepared({ logicalProcessId: "other-attempt" })),
    ),
  ]);
  assert.equal(left.record.logicalProcessId, right.record.logicalProcessId);
  assert.notEqual(left.won, right.won);
  assert.throws(
    () =>
      writerFor(second).claim(prepared({ requestFingerprint: "d".repeat(64) })),
    /idempotency conflict/i,
  );
  first.store.close();
  second.store.close();
});

test("SQLite corruption fails closed on reopen instead of returning a forged cached result", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-process-store-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "process.sqlite");
  const kernel = openSqliteDurableProcessKernel(path, stateKey);
  writerFor(kernel).claim(prepared());
  kernel.store.close();
  const raw = new DatabaseSync(path);
  const row = raw
    .prepare(
      "SELECT record_json FROM durable_processes WHERE invocation_id = ?",
    )
    .get("invoke-1") as { record_json: string };
  const stored = JSON.parse(row.record_json) as {
    ownerId: string;
    mutations: Array<{ ownerId: string }>;
  };
  const forged = {
    ...stored,
    ownerId: "forged-owner",
    mutations: stored.mutations.map((mutation, index) =>
      index === 0 ? { ...mutation, ownerId: "forged-owner" } : mutation,
    ),
  };
  raw
    .prepare(
      "UPDATE durable_processes SET record_json = ? WHERE invocation_id = ?",
    )
    .run(JSON.stringify(forged), "invoke-1");
  raw.close();
  const reopened = openSqliteDurableProcessKernel(path, stateKey, {
    readOnly: true,
  });
  assert.throws(
    () => reopened.store.readByInvocation("invoke-1"),
    /corrupt|integrity/i,
  );
  reopened.store.close();
});

test("actual persisted row contains no command, argument, cwd, secret, native handle, or spill path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-process-store-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "process.sqlite");
  const kernel = openSqliteDurableProcessKernel(path, stateKey);
  writerFor(kernel).claim(prepared());
  kernel.store.close();
  const bytes = await readFile(path);
  for (const forbidden of [
    "secret-value",
    "--token",
    "C:\\host\\project",
    "nativeHandle",
    "spill.tmp",
  ])
    assert.equal(bytes.includes(Buffer.from(forbidden)), false, forbidden);
});

test("SQLite transactionally migrates legacy writable schema without trusting old rows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-legacy-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(
    "CREATE TABLE durable_processes (invocation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record_json TEXT NOT NULL)",
  );
  legacy
    .prepare("INSERT INTO durable_processes VALUES (?, ?, ?)")
    .run("legacy", 0, "{}");
  legacy.close();
  const kernel = openSqliteDurableProcessKernel(path, stateKey);
  assert.deepEqual(kernel.store.listRowIds(), ["legacy"]);
  assert.throws(
    () => kernel.store.readByInvocation("legacy"),
    /corrupt|integrity/i,
  );
  assert.equal(writerFor(kernel).claim(prepared()).won, true);
  assert.equal(kernel.store.readByInvocation("invoke-1")?.state, "prepared");
  kernel.store.close();
});

test("read-only legacy inspection neither mutates schema nor globally crashes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "runner-v2-legacy-ro-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(
    "CREATE TABLE durable_processes (invocation_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record_json TEXT NOT NULL)",
  );
  legacy
    .prepare("INSERT INTO durable_processes VALUES (?, ?, ?)")
    .run("legacy", 0, "{}");
  legacy.close();
  const kernel = openSqliteDurableProcessKernel(path, stateKey, {
    readOnly: true,
  });
  assert.deepEqual(kernel.store.listRowIds(), ["legacy"]);
  assert.throws(
    () => kernel.store.readByInvocation("legacy"),
    /corrupt|integrity/i,
  );
  kernel.store.close();
  const inspect = new DatabaseSync(path, { readOnly: true });
  const columns = (
    inspect
      .prepare("PRAGMA table_info(durable_processes)")
      .all() as unknown as Array<{ name: string }>
  ).map(({ name }) => name);
  inspect.close();
  assert.equal(columns.includes("integrity"), false);
});
