import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

import {
  PortableAuthorityUnavailableError,
  PortableOutputRetirementBlockedError,
  readPortableOutputSnapshot,
  resumePortableOutputRetirement,
  retirePortableOutputAcknowledgement,
  runPortableFenceEffectSync,
  runPortableFenceSnapshot,
  settlePortableSupervisorCommand,
} from "../src/portable-process-protocol.mjs";
import { createPortableProcessChannelProvider } from "../src/portable-process-channel.js";
import { NativeOwnedProcessBackend } from "../src/native-process-backend.js";

const supervisorSource = readFileSync(join(process.cwd(), "runner-v2", "src", "portable-process-supervisor.mjs"), "utf8");
const channelSource = readFileSync(join(process.cwd(), "runner-v2", "src", "portable-process-channel.ts"), "utf8");
const nativeBackendSource = readFileSync(join(process.cwd(), "runner-v2", "src", "native-process-backend.ts"), "utf8");

// macOS CI (runs 43317407980, 43174068091; reproduced 3/30 under load in diag run 43564030755): the supervisor applied a
// terminate inside the fence but published handledControl only at the end of its tick. The Runner's force, numbered
// from the state.json it read inside its own fenced effect, reused sequence 1, which the supervisor took as handled:
// the SIGTERM-ignoring workload ran on. The handled sequence is now published before the fence is released.
for (const path of ["applied", "retired as stale"] as const) {
  test(`a control the supervisor ${path} is published before its fence is released, so the Runner's next request gets the next sequence`, () => {
    const root = join(tmpdir(), `aiboard-supervisor-control-${process.pid}-${path.replace(/\s+/g, "-")}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    try {
      const statePath = join(root, "state.json"), controlPath = join(root, "control.json");
      const fence = { ownerId: "owner", fencingToken: path === "applied" ? 2 : 1 };
      const handledAtRelease: number[] = [];
      const context = vm.createContext({
        config: { nonce: "nonce", platform: "posix" }, process: { pid: 4242 }, statePath, controlPath,
        readFileSync, writeFileSync, unlinkSync, existsSync, renameSync: (from: string, to: string) => { writeFileSync(to, readFileSync(from)); unlinkSync(from); },
        SharedArrayBuffer, Int32Array, Atomics, Date, JSON, Symbol,
        settlePortableSupervisorCommand,
        readCurrentFenceStrict: () => ({ nonce: "nonce", ownerId: "owner", fencingToken: 2 }),
        // The fenced effect: the Runner can take the fence only once this returns, so read what it would see then.
        withCurrentFenceEffect: (ownerId: string, fencingToken: number, effect: () => unknown) => {
          if (fencingToken !== 2) return { status: "stale" };
          void ownerId;
          const value = effect();
          handledAtRelease.push(JSON.parse(readFileSync(statePath, "utf8")).handledControl);
          return { status: "applied", value };
        },
      });
      vm.runInContext(`
        const STATE_PUBLICATION_MAX_RETRY_MS = 15000, ATOMIC_REPLACEMENT_INITIAL_RETRY_MS = 1000;
        let revision = 0, lastPublishedSignature, lastPublishedStatus, handledControl = 0;
        let posixSupervisorBirth = "supervisor-birth", posixWorkloadGroup = { groupId: 9, leaderPid: 9, leaderBirth: "b" }, posixWorkloadCgroup = null;
        let posixWorkloadRetirement = { state: "active" }, launchEffect = "started", targetExitCode = 0, targetSignal = null, posixTerminalError = null;
        ${extractFunction(supervisorSource, "replaceAtomic")}
        ${extractFunction(supervisorSource, "publish")}
        ${extractFunction(supervisorSource, "publishHandledControl")}
        ${extractFunction(supervisorSource, "completeControl")}
        ${extractFunction(supervisorSource, "hasNewControlRequest")}
        publish("running");`, context);
      const terminate = { nonce: "nonce", ...fence, sequence: 1, action: "terminate" };
      writeFileSync(controlPath, JSON.stringify(terminate));
      context.terminate = terminate;
      let signalled = 0;
      // The signal is applied first: until it returns, state.json still shows the previous handled sequence.
      context.signal = () => {
        signalled += 1;
        assert.equal(JSON.parse(readFileSync(statePath, "utf8")).handledControl, 0, "the sequence is published only after the control is applied");
        return { state: "signalled" };
      };
      vm.runInContext("completeControl(terminate, signal)", context);
      assert.equal(signalled, path === "applied" ? 1 : 0, "a stale-fence control is retired, never applied");
      assert.deepEqual(handledAtRelease.at(-1), 1, "state.json already says sequence 1 is handled when the fence is free");
      // The Runner's next request, numbered as native-process-backend does: the published handledControl + 1.
      const published = JSON.parse(readFileSync(statePath, "utf8")) as { handledControl: number; status: string };
      assert.equal(published.status, "running", "the in-fence publication keeps the last published status");
      writeFileSync(controlPath, JSON.stringify({ nonce: "nonce", ownerId: "owner", fencingToken: 2, sequence: published.handledControl + 1, action: "force_terminate" }));
      assert.equal(vm.runInContext("hasNewControlRequest()", context), true, "the force is a new request, not one already handled");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("supervisor idle ACK polling does not contend for the writer fence", () => {
  let fenceReads = 0;
  let fenceEffects = 0;
  const context = vm.createContext({
    channelAckDirectory: "ack",
    channelDirectory: "channel",
    config: { nonce: "nonce" },
    existsSync: () => false,
    readdirSync: () => [],
    join,
    readCurrentFence: () => { fenceReads += 1; return oldFence; },
    withCurrentFenceEffect: () => { fenceEffects += 1; throw new Error("idle polling must not claim the writer fence"); },
    resumePortableOutputRetirement: () => undefined,
    retirePortableOutputAcknowledgement: () => undefined,
    PortableAuthorityUnavailableError,
  });
  vm.runInContext(`${extractFunction(supervisorSource, "handleChannelAcks")}`, context);
  assert.doesNotThrow(() => vm.runInContext("handleChannelAcks()", context));
  assert.deepEqual({ fenceReads, fenceEffects }, { fenceReads: 0, fenceEffects: 0 });
});

test("supervisor ACK takeover at the protected effect is a nonfatal stale no-op", () => {
  const expected = outputMetadata();
  let durableFence = { nonce: "nonce", ownerId: "owner-old", fencingToken: 3 };
  let outputDeletes = 0;
  let checkpointWrites = 0;
  let ackDeletes = 0;
  let retainedDeletes = 0;
  let lockCalls = 0;
  const reads: string[] = [];
  const context = vm.createContext({
    Atomics, Date, Int32Array, SharedArrayBuffer,
    FENCE_HOLDER_READ_RETRY_MS: 250,
    FENCE_HOLDER_READ_RETRY_DELAY_MS: 5,
    channelAckDirectory: "ack",
    channelDirectory: "channel",
    channelOutputDirectory: "output",
    config: { directory: "root", nonce: "nonce" },
    fencePath: join("root", "fence.json"),
    lockHolderPath: "lock-holder.json",
    outputCheckpointPath: "output-checkpoint.json",
    process: { pid: 9001 },
    retained: new Map([["stdout-000000000001", expected]]),
    retainedBytes: 4,
    PortableAuthorityUnavailableError,
    resumePortableOutputRetirement: () => undefined,
    retirePortableOutputAcknowledgement: () => { throw new Error("stale ACK retirement executed"); },
    readdirSync: () => ["stdout-000000000001.json"],
    readFileSync: (path: string) => {
      reads.push(path);
      if (path.endsWith("stdout-000000000001.json"))
        return JSON.stringify({ nonce: "nonce", ownerId: "owner-old", fencingToken: 3, metadata: expected });
      if (path.endsWith("fence.json")) return JSON.stringify(durableFence);
      if (path.endsWith("lock-holder.json")) return JSON.stringify({ nonce: "nonce", holderPid: 9001, holderBirth: "birth" });
      if (path.endsWith("output-checkpoint.json")) return JSON.stringify({ nonce: "nonce", stdout: { sequence: 0, endOffset: 0 }, stderr: { sequence: 0, endOffset: 0 } });
      throw new Error(`unexpected read ${path}`);
    },
    existsSync: () => false,
    join,
    unlinkSync: (path: string) => {
      if (path.includes("output")) outputDeletes += 1;
      else ackDeletes += 1;
    },
    writeAtomic: () => { checkpointWrites += 1; },
    runPortableFenceEffectSync: (options: { readCurrentFence: () => typeof durableFence; expectedFence: typeof durableFence; effect: () => unknown }) => {
      lockCalls += 1;
      if (lockCalls === 1) durableFence = { nonce: "nonce", ownerId: "owner-current", fencingToken: 4 };
      const current = options.readCurrentFence();
      return current.ownerId === options.expectedFence.ownerId && current.fencingToken === options.expectedFence.fencingToken
        ? { status: "applied", value: options.effect() }
        : { status: "stale" };
    },
  });
  const retained = context.retained as Map<string, unknown>;
  const originalDelete = retained.delete.bind(retained);
  retained.delete = (key: string) => { retainedDeletes += 1; return originalDelete(key); };
  vm.runInContext(`${extractFunction(supervisorSource, "readCurrentFence")}
${extractFunction(supervisorSource, "readCurrentFenceStrict")}
${extractFunction(supervisorSource, "readFenceHolderForEffect")}
const inspectionOwner = undefined;
${extractFunction(supervisorSource, "normalizeBirth")}
${extractFunction(supervisorSource, "sameBirth")}
${extractFunction(supervisorSource, "withCurrentFenceEffect")}
${extractFunction(supervisorSource, "forgetRetiredOutput")}
${extractFunction(supervisorSource, "handleChannelAcks")}`, context);
  assert.equal(vm.runInContext('retained.has("stdout-000000000001")', context), true);
  assert.equal(vm.runInContext('JSON.stringify(JSON.parse(readFileSync(join(channelAckDirectory, "stdout-000000000001.json"), "utf8")).metadata) === JSON.stringify(retained.get("stdout-000000000001"))', context), true);

  assert.doesNotThrow(
    () => vm.runInContext("handleChannelAcks()", context),
    "a legitimate takeover must not escape the handler and kill the supervisor tick",
  );
  assert.deepEqual({ outputDeletes, checkpointWrites, ackDeletes, retainedDeletes }, {
    outputDeletes: 0,
    checkpointWrites: 0,
    ackDeletes: 0,
    retainedDeletes: 0,
  });
  assert.equal(lockCalls, 1, `idle polling must not take a preliminary writer lock before the ACK protected effect; reads=${reads.join(",")}`);
});

test("supervisor ACK pass defers without a second mutation attempt when intent coordination is unavailable", () => {
  const expected = outputMetadata();
  let commits = 0;
  let retirements = 0;
  const context = vm.createContext({
    channelAckDirectory: "ack",
    channelDirectory: "channel",
    config: { nonce: "nonce" },
    retained: new Map([["stdout-000000000001", expected]]),
    readCurrentFence: () => oldFence,
    existsSync: () => false,
    readdirSync: () => ["stdout-000000000001.json"],
    readFileSync: () => JSON.stringify({ nonce: "nonce", ...oldFence, metadata: expected }),
    join,
    writeAtomic: () => undefined,
    resumePortableOutputRetirement: () => undefined,
    retirePortableOutputAcknowledgement: () => { retirements += 1; },
    forgetRetiredOutput: () => undefined,
    withCurrentFenceEffect: (_ownerId: string, _fencingToken: number, effect: () => unknown) => {
      commits += 1;
      if (commits === 1) return { status: "unavailable", cause: "coordination", error: new Error("busy") };
      return { status: "applied", value: effect() };
    },
    PortableAuthorityUnavailableError,
  });
  vm.runInContext(`${extractFunction(supervisorSource, "handleChannelAcks")}`, context);

  assert.doesNotThrow(() => vm.runInContext("handleChannelAcks()", context));
  assert.deepEqual({ commits, retirements }, { commits: 1, retirements: 0 });
});

function chunkMetadata(stream: "stdout" | "stderr", sequence: number) {
  const bytes = Buffer.from(`${stream}-${sequence}`);
  return { stream, sequence, startOffset: (sequence - 1) * bytes.byteLength, endOffset: sequence * bytes.byteLength,
    byteLength: bytes.byteLength, digest: createHash("sha256").update(bytes).digest("hex") };
}

function batchRetirementContext(options: {
  readonly retained: ReadonlyArray<readonly [string, ReturnType<typeof chunkMetadata>]>;
  readonly acks: readonly string[];
  readonly ackFence?: { ownerId: string; fencingToken: number };
  readonly failOn?: string;
}) {
  const retired: string[] = [];
  let effects = 0;
  const retained = new Map(options.retained);
  const context = vm.createContext({
    channelAckDirectory: "ack",
    channelDirectory: "channel",
    config: { nonce: "nonce" },
    retained,
    retainedBytes: options.retained.reduce((total, [, metadata]) => total + metadata.byteLength, 0),
    readCurrentFence: () => oldFence,
    existsSync: () => false,
    readdirSync: () => [...options.acks],
    readFileSync: (path: string) => {
      const key = path.split(/[\\/]/).at(-1)!.slice(0, -5);
      return JSON.stringify({ nonce: "nonce", ...(options.ackFence ?? oldFence), metadata: retained.get(key) });
    },
    join,
    writeAtomic: () => assert.fail("retirement is stubbed; nothing else may write"),
    resumePortableOutputRetirement: () => undefined,
    retirePortableOutputAcknowledgement: (retirement: { name: string; fence: typeof oldFence }) => {
      assert.deepEqual({ ...retirement.fence }, oldFence);
      if (retirement.name === options.failOn) throw new PortableOutputRetirementBlockedError("synthetic retirement failure");
      retired.push(retirement.name);
    },
    // Mirrors runPortableFenceEffectSync: a throw after the effect started is outcome_unknown.
    withCurrentFenceEffect: (ownerId: string, fencingToken: number, effect: () => unknown) => {
      effects += 1;
      assert.deepEqual({ ownerId, fencingToken }, oldFence);
      try { return { status: "applied", value: effect() }; }
      catch (error) { return { status: "outcome_unknown", error }; }
    },
    PortableAuthorityUnavailableError,
  });
  vm.runInContext(`${extractFunction(supervisorSource, "forgetRetiredOutput")}
${extractFunction(supervisorSource, "handleChannelAcks")}`, context);
  return { context, retained, retired, effects: () => effects };
}

test("supervisor retires every contiguous ACK in one fenced effect, oldest first, whatever the directory order", () => {
  const fixture = batchRetirementContext({
    retained: [
      ["stdout-000000000001", chunkMetadata("stdout", 1)],
      ["stdout-000000000002", chunkMetadata("stdout", 2)],
      ["stdout-000000000003", chunkMetadata("stdout", 3)],
      ["stderr-000000000001", chunkMetadata("stderr", 1)],
    ],
    acks: ["stdout-000000000003.json", "stderr-000000000001.json", "stdout-000000000002.json", "stdout-000000000001.json"],
  });
  vm.runInContext("handleChannelAcks()", fixture.context);
  assert.equal(fixture.effects(), 1, "one fenced effect retires the whole batch");
  assert.deepEqual(fixture.retired, [
    "stdout-000000000001.json", "stdout-000000000002.json", "stdout-000000000003.json", "stderr-000000000001.json",
  ]);
  assert.equal(fixture.retained.size, 0);
  assert.equal(vm.runInContext("retainedBytes", fixture.context), 0);
});

test("supervisor stops a stream at its first chunk without an ACK, as when a batch is seen half-written", () => {
  const fixture = batchRetirementContext({
    retained: [
      ["stdout-000000000001", chunkMetadata("stdout", 1)],
      ["stdout-000000000002", chunkMetadata("stdout", 2)],
      ["stdout-000000000003", chunkMetadata("stdout", 3)],
      ["stderr-000000000001", chunkMetadata("stderr", 1)],
      ["stderr-000000000002", chunkMetadata("stderr", 2)],
    ],
    acks: ["stdout-000000000001.json", "stdout-000000000003.json", "stderr-000000000002.json"],
  });
  vm.runInContext("handleChannelAcks()", fixture.context);
  assert.deepEqual(fixture.retired, ["stdout-000000000001.json"],
    "an ACK after a gap cannot continue its stream's checkpoint and must wait");
  assert.deepEqual([...fixture.retained.keys()].sort(), [
    "stderr-000000000001", "stderr-000000000002", "stdout-000000000002", "stdout-000000000003",
  ]);
});

test("supervisor takes no fenced effect when no retained chunk carries the current fence's ACK", () => {
  const fixture = batchRetirementContext({
    retained: [["stdout-000000000001", chunkMetadata("stdout", 1)]],
    acks: ["stdout-000000000001.json"],
    ackFence: currentFence,
  });
  vm.runInContext("handleChannelAcks()", fixture.context);
  assert.deepEqual({ effects: fixture.effects(), retired: fixture.retired }, { effects: 0, retired: [] });
  assert.equal(fixture.retained.size, 1);
});

test("supervisor batch retirement failing midway forgets only finished retirements and still fails closed", () => {
  const fixture = batchRetirementContext({
    retained: [
      ["stdout-000000000001", chunkMetadata("stdout", 1)],
      ["stdout-000000000002", chunkMetadata("stdout", 2)],
      ["stdout-000000000003", chunkMetadata("stdout", 3)],
    ],
    acks: ["stdout-000000000001.json", "stdout-000000000002.json", "stdout-000000000003.json"],
    failOn: "stdout-000000000002.json",
  });
  assert.throws(() => vm.runInContext("handleChannelAcks()", fixture.context),
    (error: unknown) => error instanceof PortableOutputRetirementBlockedError);
  assert.deepEqual(fixture.retired, ["stdout-000000000001.json"]);
  assert.deepEqual([...fixture.retained.keys()], ["stdout-000000000002", "stdout-000000000003"]);
  assert.equal(vm.runInContext("retainedBytes", fixture.context),
    chunkMetadata("stdout", 2).byteLength + chunkMetadata("stdout", 3).byteLength);
});

test("supervisor resume blocks a post-ACK intent whose filename is not bound to its metadata", () => {
  const fixture = outputFixture("mismatched-intent-name");
  const retained = new Map([["stdout-000000000001", fixture.retirement.metadata]]);
  try {
    writeFileSync(join(fixture.root, "channel", "output-checkpoint.json"), JSON.stringify({
      nonce: fixture.nonce,
      stdout: { sequence: 1, endOffset: 4 },
      stderr: { sequence: 0, endOffset: 0 },
    }));
    unlinkSync(fixture.outputPath);
    unlinkSync(fixture.ackPath);
    writeFileSync(fixture.intentPath, JSON.stringify({ ...fixture.intent, name: "stderr-000000000001.json" }));
    const context = vm.createContext({
      channelAckDirectory: join(fixture.root, "channel", "ack"),
      channelDirectory: join(fixture.root, "channel"),
      config: { nonce: fixture.nonce },
      retained,
      retainedBytes: 4,
      readCurrentFence: () => oldFence,
      withCurrentFenceEffect: (_ownerId: string, _fencingToken: number, effect: () => unknown) => ({ status: "applied", value: effect() }),
      resumePortableOutputRetirement,
      retirePortableOutputAcknowledgement: () => undefined,
      readdirSync: () => [],
      existsSync,
      readFileSync,
      join,
      writeAtomic: () => undefined,
      PortableAuthorityUnavailableError,
    });
    vm.runInContext(`${extractFunction(supervisorSource, "forgetRetiredOutput")}
${extractFunction(supervisorSource, "handleChannelAcks")}`, context);

    assert.throws(
      () => vm.runInContext("handleChannelAcks()", context),
      (error: unknown) => error instanceof PortableOutputRetirementBlockedError,
    );
    assert.equal(retained.has("stdout-000000000001"), true);
    assert.equal(vm.runInContext("retainedBytes", context), 4);
    assert.equal(existsSync(fixture.intentPath), true);
  } finally { removeFixture(fixture.root); }
});

test("supervisor control preserves a replacement published before apply or stale retirement", () => {
  const oldRequest = { nonce: "nonce", ...oldFence, sequence: 1, action: "interrupt" };
  const replacement = { nonce: "nonce", ...currentFence, sequence: 2, action: "terminate" };
  const runSchedule = (takeover: boolean) => {
    let request: { nonce: string; ownerId: string; fencingToken: number; sequence: number; action: string } = oldRequest;
    let present = true;
    let current: { ownerId: string; fencingToken: number } = oldFence;
    let commits = 0;
    let effects = 0;
    const context = vm.createContext({
      controlPath: "control.json",
      handledControl: 0,
      existsSync: () => present,
      readFileSync: () => JSON.stringify(request),
      unlinkSync: () => { present = false; },
      readCurrentFenceStrict: () => current,
      settlePortableSupervisorCommand,
      withCurrentFenceEffect: (_ownerId: string, _fencingToken: number, effect: () => unknown) => {
        commits += 1;
        if (commits === 1) {
          request = replacement;
          current = currentFence;
          if (takeover) return { status: "stale" };
        }
        return { status: "applied", value: effect() };
      },
    });
    vm.runInContext(`let lastPublishedStatus;\n${extractFunction(supervisorSource, "publishHandledControl")}\n${extractFunction(supervisorSource, "completeControl")}`, context);
    (context.completeControl as (request: typeof oldRequest, apply: () => void) => unknown)(oldRequest, () => { effects += 1; });
    return { context, request, present, commits, effects };
  };

  const takeover = runSchedule(true);
  assert.equal(takeover.present, true, "stale retirement must preserve the current owner's replacement");
  assert.deepEqual(takeover.request, replacement);
  assert.equal(takeover.effects, 0);
  assert.equal(vm.runInContext("handledControl", takeover.context), 0);

  const applied = runSchedule(false);
  assert.equal(applied.present, true);
  assert.deepEqual(applied.request, replacement);
  assert.equal(applied.effects, 0, "an old request must not execute after same-fence replacement");
  assert.equal(vm.runInContext("handledControl", applied.context), 0);
});

test("supervisor control rejects fractional and future-gap sequences before the effect boundary", () => {
  for (const sequence of [1.5, 3]) {
    let commits = 0;
    const request = { nonce: "nonce", ...oldFence, sequence, action: "interrupt" };
    const context = vm.createContext({
      config: { nonce: "nonce", platform: "windows" },
      controlPath: "control.json",
      handledControl: 0,
      targetExited: true,
      existsSync: () => true,
      readFileSync: () => JSON.stringify(request),
      unlinkSync: () => undefined,
      readCurrentFenceStrict: () => oldFence,
      settlePortableSupervisorCommand,
      withCurrentFenceEffect: (_ownerId: string, _fencingToken: number, effect: () => unknown) => {
        commits += 1;
        return { status: "applied", value: effect() };
      },
    });
    vm.runInContext(`let lastPublishedStatus;\n${extractFunction(supervisorSource, "publishHandledControl")}\n${extractFunction(supervisorSource, "completeControl")}
${extractFunction(supervisorSource, "handleControl")}`, context);

    assert.throws(() => vm.runInContext("handleControl()", context), /control command identity is invalid/);
    assert.equal(commits, 0, String(sequence));
    assert.equal(vm.runInContext("handledControl", context), 0, String(sequence));
  }
});

test("channel snapshot does not classify an ACK retirement between filename list and checkpoint read as corruption", async () => {
  const metadata = outputMetadata();
  const bytes = Buffer.from("data");
  const context = vm.createContext({
    Buffer,
    Error,
    Map,
    Uint8Array,
    createHash,
    join,
    readdirSync: () => ["stdout-000000000001.json"],
    readFileSync: () => JSON.stringify({ nonce: "nonce", metadata, bytes: bytes.toString("base64") }),
    validMetadata: (value: typeof metadata, actual: Uint8Array) =>
      value.digest === createHash("sha256").update(actual).digest("hex"),
  });
  vm.runInContext(compiledClassMethod(channelSource, "outputFiles"), context);
  const checkpoint = {
    stdout: { sequence: 1, endOffset: 4 },
    stderr: { sequence: 0, endOffset: 0 },
  };
  const channel = {
    authority: {
      nonce: "nonce",
      supervisorPid: 9001,
      snapshot: () => ({ status: "applied", value: { checkpoint, output: [], acknowledgements: [] } }),
    },
    outputDirectory: "output",
    deliveredOutput: new Set<string>(),
    outputCheckpoint: () => checkpoint,
    readOutputSnapshot: () => { throw new Error("torn filename/checkpoint schedule was observed"); },
    outputSnapshot() { return this.authority.snapshot(); },
    requireSnapshot(snapshot: { status: string; value: unknown }) {
      if (snapshot.status !== "applied") throw new Error("snapshot unavailable");
      return snapshot.value;
    },
  };

  await assert.doesNotReject(
    async () => await (context.outputFiles as (this: typeof channel) => Promise<unknown>).call(channel),
    "a valid concurrent filename/checkpoint transition must be retried or serialized",
  );
});

test("native output settlement rejects unexplained missing output without an authenticated retirement intent", () => {
  const context = vm.createContext({
    JSON,
    Error,
    Number,
    join,
    existsSync: () => false,
    readFileSync: (path: string) => {
      if (path.endsWith("output-checkpoint.json")) return JSON.stringify({
        nonce: "nonce",
        stdout: { sequence: 0, endOffset: 0 },
        stderr: { sequence: 0, endOffset: 0 },
      });
      throw new Error(`unexpected read ${path}`);
    },
    readdirSync: () => [],
    statSync: (path: string) => ({ size: path.endsWith("stdout.log") ? 4 : 0 }),
    validatePortableAcknowledgementEvidence: () => [],
    PortableOutputRetirementBlockedError,
  });
  vm.runInContext(compiledFunction(nativeBackendSource, "assertPortableOutputSettled"), context);

  assert.throws(
    () => vm.runInContext('assertPortableOutputSettled({ directory: "root", nonce: "nonce" })', context),
    (error: unknown) => error instanceof PortableOutputRetirementBlockedError,
  );
});

test("native output settlement retains a completed retirement intent until the protocol finalizes it", () => {
  const context = vm.createContext({
    JSON,
    Error,
    Number,
    join,
    existsSync: (path: string) => path.endsWith("output-retirement.json"),
    readFileSync: (path: string) => {
      if (path.endsWith("output-checkpoint.json")) return JSON.stringify({
        nonce: "nonce",
        stdout: { sequence: 1, endOffset: 4 },
        stderr: { sequence: 0, endOffset: 0 },
      });
      throw new Error(`unexpected read ${path}`);
    },
    readdirSync: () => [],
    statSync: (path: string) => ({ size: path.endsWith("stdout.log") ? 4 : 0 }),
    validatePortableAcknowledgementEvidence: () => [],
    PortableOutputRetirementBlockedError,
  });
  vm.runInContext(compiledFunction(nativeBackendSource, "assertPortableOutputSettled"), context);

  assert.throws(
    () => vm.runInContext('assertPortableOutputSettled({ directory: "root", nonce: "nonce" })', context),
    (error: unknown) => error instanceof PortableOutputRetirementBlockedError,
  );
});

const oldFence = { ownerId: "owner-old", fencingToken: 3 } as const;
const currentFence = { ownerId: "owner-current", fencingToken: 4 } as const;

test("portable supervisor stale command retirement advances sequence without executing or acknowledging the command", () => {
  const fixture = protocolFixture("takeover-command");
  let effects = 0;
  let acknowledgements = 0;
  let progress = 0;
  try {
    writeFence(fixture, currentFence);
    const result = settlePortableSupervisorCommand({
      expectedFence: oldFence,
      readCurrentFence: () => readFence(fixture),
      commit: (fence, effect) => runPortableFenceEffectSync({
        lockPath: fixture.lockPath,
        expectedFence: fence,
        readCurrentFence: () => readFence(fixture),
        effect,
      }),
      apply: () => { effects += 1; acknowledgements += 1; progress += 1; },
      retireStale: () => { progress += 1; },
    });

    assert.deepEqual(result, { status: "stale", retirement: "applied" });
    assert.equal(effects, 0);
    assert.equal(acknowledgements, 0);
    assert.equal(progress, 1);
  } finally { removeFixture(fixture.root); }
});

test("portable supervisor command defers coordination unavailability without effects, acknowledgement, or progress", () => {
  let effects = 0;
  let progress = 0;
  const result = settlePortableSupervisorCommand({
    expectedFence: oldFence,
    readCurrentFence: () => oldFence,
    commit: () => ({ status: "unavailable", cause: "coordination", error: new Error("busy") }),
    apply: () => { effects += 1; progress += 1; },
    retireStale: () => { progress += 1; },
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.cause, "coordination");
  assert.equal(effects, 0);
  assert.equal(progress, 0);
});

test("portable fence effect distinguishes missing authority from an indeterminate started effect", () => {
  const fixture = protocolFixture("effect-outcomes");
  try {
    const authority = runPortableFenceEffectSync({
      lockPath: fixture.lockPath,
      expectedFence: oldFence,
      readCurrentFence: () => { throw new PortableAuthorityUnavailableError("missing fence"); },
      effect: () => "unreachable",
    });
    assert.equal(authority.status, "unavailable");
    assert.equal(authority.cause, "authority");

    const indeterminate = runPortableFenceEffectSync({
      lockPath: fixture.lockPath,
      expectedFence: oldFence,
      readCurrentFence: () => oldFence,
      effect: () => { throw new Error("effect interrupted"); },
    });
    assert.equal(indeterminate.status, "outcome_unknown");
  } finally { removeFixture(fixture.root); }
});

test("portable read snapshot reports corrupt evidence as blocked rather than an indeterminate effect", async () => {
  const fixture = protocolFixture("snapshot-outcomes");
  try {
    const result = await runPortableFenceSnapshot({
      lockPath: fixture.lockPath,
      expectedFence: oldFence,
      readCurrentFence: () => oldFence,
      read: () => { throw new PortableOutputRetirementBlockedError("corrupt checkpoint"); },
    });
    assert.equal(result.status, "blocked");
  } finally { removeFixture(fixture.root); }
});

test("portable ACK retirement resumes every durable boundary exactly once", () => {
  for (const boundary of ["intent", "output", "checkpoint", "ack"] as const) {
    const fixture = outputFixture(`resume-${boundary}`);
    let interrupted = false;
    try {
      assert.throws(() => retirePortableOutputAcknowledgement({
        ...fixture.retirement,
        afterBoundary: (actual) => {
          if (!interrupted && actual === boundary) {
            interrupted = true;
            throw new Error(`interrupt after ${boundary}`);
          }
        },
      }), /interrupt/);

      retirePortableOutputAcknowledgement(fixture.retirement);
      assert.equal(existsSync(fixture.outputPath), false, boundary);
      assert.equal(existsSync(fixture.ackPath), false, boundary);
      assert.equal(existsSync(fixture.intentPath), false, boundary);
      assert.deepEqual(readCheckpoint(fixture.root).stdout, { sequence: 1, endOffset: 4 }, boundary);
    } finally { removeFixture(fixture.root); }
  }
});

test("a higher-fence owner resumes exact former-owner ACK intent without replaying or losing bytes", () => {
  const fixture = outputFixture("retirement-takeover");
  try {
    assert.throws(() => retirePortableOutputAcknowledgement({
      ...fixture.retirement,
      afterBoundary: (boundary) => {
        if (boundary === "output") throw new Error("interrupt after output");
      },
    }), /interrupt after output/);
    resumePortableOutputRetirement({
      channelDirectory: join(fixture.root, "channel"),
      nonce: fixture.nonce,
      fence: currentFence,
    });
    assert.equal(existsSync(fixture.outputPath), false);
    assert.equal(existsSync(fixture.ackPath), false);
    assert.equal(existsSync(fixture.intentPath), false);
    assert.deepEqual(readCheckpoint(fixture.root).stdout, { sequence: 1, endOffset: 4 });
  } finally { removeFixture(fixture.root); }
});

test("portable ACK resume rejects same-token foreign and future intent provenance before mutation", () => {
  for (const operation of ["resume", "existing-retire"] as const) for (const fault of ["same-token-foreign", "future"] as const) {
    const fixture = outputFixture(`intent-provenance-${operation}-${fault}`);
    try {
      writeFileSync(join(fixture.root, "channel", "output-checkpoint.json"), JSON.stringify({
        nonce: fixture.nonce,
        stdout: { sequence: 1, endOffset: 4 },
        stderr: { sequence: 0, endOffset: 0 },
      }));
      unlinkSync(fixture.outputPath);
      unlinkSync(fixture.ackPath);
      writeFileSync(fixture.intentPath, JSON.stringify({
        ...fixture.intent,
        ownerId: fault === "same-token-foreign" ? "owner-foreign" : "owner-future",
        fencingToken: fault === "same-token-foreign" ? currentFence.fencingToken : currentFence.fencingToken + 1,
      }));

      assert.throws(
        () => operation === "resume"
          ? resumePortableOutputRetirement({
              channelDirectory: join(fixture.root, "channel"),
              nonce: fixture.nonce,
              fence: currentFence,
            })
          : retirePortableOutputAcknowledgement({ ...fixture.retirement, fence: currentFence }),
        (error: unknown) => error instanceof PortableOutputRetirementBlockedError,
        `${operation}-${fault}`,
      );
      assert.equal(existsSync(fixture.intentPath), true, `${operation}-${fault}`);
      assert.deepEqual(readCheckpoint(fixture.root).stdout, { sequence: 1, endOffset: 4 }, `${operation}-${fault}`);
    } finally { removeFixture(fixture.root); }
  }
});

test("portable ACK retirement blocks foreign, corrupt, and unexplained partial evidence", () => {
  for (const fault of ["foreign", "corrupt", "missing_intent"] as const) {
    const fixture = outputFixture(`blocked-${fault}`);
    try {
      if (fault === "foreign") writeFileSync(fixture.intentPath, JSON.stringify({ ...fixture.intent, nonce: "foreign-nonce" }));
      else if (fault === "corrupt") writeFileSync(fixture.intentPath, "{not-json");
      else unlinkSync(fixture.outputPath);
      assert.throws(
        () => retirePortableOutputAcknowledgement(fixture.retirement),
        (error: unknown) => error instanceof PortableOutputRetirementBlockedError,
        fault,
      );
      assert.equal(existsSync(fixture.ackPath), true, fault);
    } finally { removeFixture(fixture.root); }
  }
});

test("portable snapshot validates one coherent checkpoint, retained suffix, and ACK state", () => {
  const fixture = outputFixture("coherent-snapshot");
  try {
    const before = readPortableOutputSnapshot({ channelDirectory: join(fixture.root, "channel"), nonce: fixture.nonce, supervisorPid: 9001 });
    assert.deepEqual(before.output.map((entry) => entry.metadata.sequence), [1]);
    assert.deepEqual(before.acknowledgements, ["stdout-000000000001.json"]);
    retirePortableOutputAcknowledgement(fixture.retirement);
    const after = readPortableOutputSnapshot({ channelDirectory: join(fixture.root, "channel"), nonce: fixture.nonce, supervisorPid: 9001 });
    assert.deepEqual(after.output, []);
    assert.deepEqual(after.acknowledgements, []);
    assert.deepEqual(after.checkpoint.stdout, { sequence: 1, endOffset: 4 });
  } finally { removeFixture(fixture.root); }
});

// The Runner's snapshot is async (FL3); the retirement is the supervisor's sync effect, in the supervisor's own process.
// While that retirement holds the lock between deleting the output and advancing the checkpoint, a snapshot cannot
// enter: a short one reports coordination, and a long one settles only after the retirement, with all of it.
test("portable snapshot and ACK retirement share the real owned lock and never expose a torn state", async () => {
  const fixture = outputFixture("real-lock-snapshot-retirement");
  const snapshot = (deadlineMs = 2_000) => runPortableFenceSnapshot({
    lockPath: fixture.lockPath,
    expectedFence: oldFence,
    readCurrentFence: () => readFence(fixture),
    read: () => readPortableOutputSnapshot({
      channelDirectory: join(fixture.root, "channel"),
      nonce: fixture.nonce,
      supervisorPid: 9001,
    }),
    lockOptions: { deadlineMs, retryDelayMs: 1 },
  });
  const assertRetired = (outcome: Awaited<ReturnType<typeof snapshot>> | undefined, label: string) => {
    assert.equal(outcome?.status, "applied", label);
    if (outcome?.status === "applied") {
      assert.deepEqual(outcome.value.output, [], label);
      assert.deepEqual(outcome.value.acknowledgements, [], label);
      assert.deepEqual(outcome.value.checkpoint.stdout, { sequence: 1, endOffset: 4 }, label);
    }
  };
  try {
    const before = await snapshot();
    assert.equal(before.status, "applied");
    if (before.status === "applied") {
      assert.deepEqual(before.value.output.map((entry) => entry.metadata.sequence), [1]);
      assert.deepEqual(before.value.checkpoint.stdout, { sequence: 0, endOffset: 0 });
    }

    const resumePath = join(fixture.root, "resume-retirement");
    const supervisor = spawn(process.execPath, [
      fileURLToPath(new URL("./fixtures/portable-retirement-pause.mjs", import.meta.url)),
      fixture.lockPath, fixture.fencePath, JSON.stringify(fixture.retirement), resumePath,
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const messages: Array<Record<string, unknown>> = [];
    let output = "";
    const waiters: Array<() => void> = [];
    supervisor.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      for (let newline = output.indexOf("\n"); newline >= 0; newline = output.indexOf("\n")) {
        messages.push(JSON.parse(output.slice(0, newline)) as Record<string, unknown>);
        output = output.slice(newline + 1);
      }
      for (const wake of waiters.splice(0)) wake();
    });
    let exited = false;
    supervisor.once("close", () => { exited = true; for (const wake of waiters.splice(0)) wake(); });
    const message = async (state: string) => {
      for (;;) {
        const found = messages.find((entry) => entry.state === state);
        if (found) return found;
        if (exited) throw new Error(`the retirement process exited before "${state}": ${JSON.stringify(messages)}`);
        await new Promise<void>((resolvePromise) => waiters.push(resolvePromise));
      }
    };
    try {
      await message("paused");
      const blocked = await snapshot(25);
      assert.equal(blocked.status, "unavailable", "a reader cannot enter between output deletion and checkpoint publication");
      if (blocked.status === "unavailable") assert.equal(blocked.cause, "coordination");
      let settled = false;
      const late = snapshot(20_000);
      void late.then(() => { settled = true; });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
      assert.equal(settled, false, "a snapshot asked for mid-retirement waits for it");
      writeFileSync(resumePath, "");
      assert.equal((await message("retired")).status, "applied");
      assertRetired(await late, "asked for mid-retirement, it reads the whole retirement");
    } finally {
      if (!exited) supervisor.kill("SIGKILL");
      if (!exited) await new Promise((resolvePromise) => supervisor.once("close", resolvePromise));
    }
    assertRetired(await snapshot(), "after");
  } finally { removeFixture(fixture.root); }
});

test("portable attach validates inside its existing effect lock and snapshots only after that effect releases", async () => {
  const fixture = outputFixture("attach-lock-composition");
  let inEffect = false;
  let inSnapshot = false;
  let snapshots = 0;
  try {
    writeFileSync(join(fixture.root, "channel", "client-state.json"), JSON.stringify({
      nonce: fixture.nonce,
      ...oldFence,
      nextCommand: 1,
      nextWrite: 1,
      inputClosed: false,
    }));
    const provider = createPortableProcessChannelProvider({
      replayCapacityChunks: 1,
      replayCapacityBytes: 8,
      pollIntervalMs: 5,
      authority: () => ({
        directory: fixture.root,
        nonce: fixture.nonce,
        fence: oldFence,
        supervisorPid: 9001,
        reattest: () => "live",
        effect: async (_kind, effect) => {
          inEffect = true;
          try { return effect(); }
          finally { inEffect = false; }
        },
        snapshot: (read) => {
          assert.equal(inEffect, false, "snapshot must not recursively acquire the attach effect lock");
          snapshots += 1;
          inSnapshot = true;
          try { return { status: "applied", value: read() }; }
          finally { inSnapshot = false; }
        },
      }),
    });
    const channel = await provider.acquire(syntheticBinding(fixture.root, fixture.nonce), oldFence);
    assert.deepEqual((await channel.retainedWindow()).map((entry) => entry.sequence), [1]);
    const delivered = new Promise<void>((resolve) => {
      const unsubscribe = channel.subscribeBackpressuredOutput(async (metadata) => {
        assert.equal(inSnapshot, false, "the output snapshot lock must release before invoking the consumer");
        unsubscribe();
        resolve();
        return metadata;
      });
    });
    await delivered;
    assert.equal(snapshots, 2);
    await channel.detach();
  } finally { removeFixture(fixture.root); }
});

test("native empty verification performs final output validation inside its existing fence effect without recursive locking", async () => {
  const fixture = settledNativeFixture("native-lock-composition");
  const backend = new NativeOwnedProcessBackend({
    stateDirectory: fixture.root,
    platform: "windows",
    backendId: "runner-windows-supervisor-v1",
    lifecycleScope: "process_group",
    capabilities: { tree_termination: "enforced", crash_cleanup: "enforced", verified_emptiness: "enforced", write_confinement: "unavailable" },
    operations: {
      inspectProcessBirth: () => ({ state: "absent" }),
      inspectProcessBirths: (pids) => new Map(pids.map((pid) => [pid, { state: "absent" as const }])),
      listPosixGroup: () => undefined,
      signal: () => undefined,
    },
  });
  try {
    const result = await backend.verifyEmpty(fixture.binding, oldFence) as { empty: boolean };
    assert.equal(result.empty, true);
  } finally { removeFixture(fixture.root); }
});

function outputMetadata() {
  const bytes = Buffer.from("data");
  return {
    stream: "stdout" as const,
    sequence: 1,
    startOffset: 0,
    endOffset: 4,
    byteLength: 4,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

function extractFunction(source: string, name: string): string {
  const file = ts.createSourceFile("source.mjs", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const declaration = file.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  );
  if (!declaration) throw new Error(`missing function ${name}`);
  return declaration.getText(file);
}

function compiledFunction(source: string, name: string): string {
  return ts.transpileModule(`${extractFunction(source, name)}\nglobalThis.${name} = ${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function compiledClassMethod(source: string, name: string): string {
  // A method of either kind: `private name(` or (FL3's snapshot readers) `private async name(`.
  const starts = [`private ${name}(`, `private async ${name}(`].map((marker) => source.indexOf(marker)).filter((index) => index >= 0);
  const start = starts.length === 0 ? -1 : Math.min(...starts);
  if (start < 0) throw new Error(`missing method ${name}`);
  const statementCandidates = [source.indexOf("\n    let names:", start), source.indexOf("\n    return ", start)].filter((index) => index >= 0);
  const firstStatement = Math.min(...statementCandidates);
  if (firstStatement < 0) throw new Error(`missing method body ${name}`);
  const bodyStart = source.lastIndexOf("{", firstStatement);
  const method = source.slice(start, matchingBraceEnd(source, bodyStart));
  return ts.transpileModule(`class Probe { ${method} }\nglobalThis.${name} = Probe.prototype.${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function matchingBraceEnd(source: string, start: number): number {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") { quote = character; continue; }
    if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return index + 1;
  }
  throw new Error("unterminated function");
}

function protocolFixture(label: string) {
  const root = join(tmpdir(), `aiboard-c1-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: false });
  const fencePath = join(root, "fence.json");
  const lockPath = join(root, ".fence.lock");
  writeFence({ fencePath }, oldFence);
  return { root, fencePath, lockPath };
}

function outputFixture(label: string) {
  const fixture = protocolFixture(label);
  const nonce = `nonce-${label}`;
  const channelDirectory = join(fixture.root, "channel");
  const outputDirectory = join(channelDirectory, "output");
  const acknowledgementDirectory = join(channelDirectory, "ack");
  mkdirSync(outputDirectory, { recursive: true });
  mkdirSync(acknowledgementDirectory, { recursive: true });
  const bytes = Buffer.from("data");
  const metadata = {
    stream: "stdout" as const,
    sequence: 1,
    startOffset: 0,
    endOffset: 4,
    byteLength: 4,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
  const name = "stdout-000000000001.json";
  const outputPath = join(outputDirectory, name);
  const ackPath = join(acknowledgementDirectory, name);
  const intentPath = join(channelDirectory, "output-retirement.json");
  writeFileSync(join(channelDirectory, "output-checkpoint.json"), JSON.stringify({
    nonce,
    stdout: { sequence: 0, endOffset: 0 },
    stderr: { sequence: 0, endOffset: 0 },
  }));
  writeFileSync(outputPath, JSON.stringify({ nonce, metadata, bytes: bytes.toString("base64") }));
  writeFileSync(ackPath, JSON.stringify({ nonce, ...oldFence, metadata }));
  const intent = {
    protocol: "aiboard-portable-output-retirement/v1",
    nonce,
    ownerId: oldFence.ownerId,
    fencingToken: oldFence.fencingToken,
    name,
    metadata,
    before: { sequence: 0, endOffset: 0 },
    after: { sequence: 1, endOffset: 4 },
  };
  return {
    ...fixture,
    nonce,
    outputPath,
    ackPath,
    intentPath,
    intent,
    retirement: { channelDirectory, nonce, fence: oldFence, name, metadata },
  };
}

function writeFence(fixture: { fencePath: string }, value: { ownerId: string; fencingToken: number }): void {
  writeFileSync(fixture.fencePath, JSON.stringify({ nonce: "protocol-nonce", ...value }));
}
function readFence(fixture: { fencePath: string }): { ownerId: string; fencingToken: number } {
  const value = JSON.parse(readFileSync(fixture.fencePath, "utf8"));
  if (value.nonce !== "protocol-nonce") throw new PortableAuthorityUnavailableError("foreign fence");
  return { ownerId: value.ownerId, fencingToken: value.fencingToken };
}
function readCheckpoint(root: string): { stdout: { sequence: number; endOffset: number } } {
  return JSON.parse(readFileSync(join(root, "channel", "output-checkpoint.json"), "utf8"));
}
function removeFixture(root: string): void {
  assert.match(root, /^.+aiboard-c1-/);
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
}

function syntheticBinding(directory: string, nonce: string) {
  return {
    registryId: "registry",
    backendId: "runner-windows-supervisor-v1",
    implementationGeneration: "generation",
    implementationDigest: "1".repeat(64),
    attestationVersion: 1,
    attestationDigest: "2".repeat(64),
    opaqueIdentity: Buffer.from(JSON.stringify({ directory, nonce })).toString("base64url"),
    birthFingerprint: { observedAt: "now", discriminator: "birth" },
    rootPid: 9001,
    startedAt: "now",
  };
}

function settledNativeFixture(label: string) {
  const base = protocolFixture(label);
  const directory = join(base.root, "owned-synthetic");
  const nonce = `native-${label}`;
  const supervisorPid = 9001;
  const supervisorBirth = "synthetic-birth";
  mkdirSync(join(directory, "channel", "output"), { recursive: true });
  mkdirSync(join(directory, "channel", "input"), { recursive: true });
  mkdirSync(join(directory, "channel", "ack"), { recursive: true });
  writeFileSync(join(directory, "fence.json"), JSON.stringify({ nonce, ...oldFence }));
  writeFileSync(join(directory, "stdout.log"), "");
  writeFileSync(join(directory, "stderr.log"), "");
  writeFileSync(join(directory, "channel", "output-checkpoint.json"), JSON.stringify({
    nonce,
    stdout: { sequence: 0, endOffset: 0 },
    stderr: { sequence: 0, endOffset: 0 },
  }));
  writeFileSync(join(directory, "state.json"), JSON.stringify({
    protocol: "aiboard-portable-process/v1",
    nonce,
    supervisorPid,
    launchEffect: "started",
    rootProcess: { pid: supervisorPid, birth: supervisorBirth },
    revision: 1,
    handledControl: 0,
    status: "stopped",
    exitCode: 0,
    signal: null,
    knownProcesses: [{ pid: supervisorPid, birth: supervisorBirth }],
    error: null,
    updatedAt: "2026-09-05T00:00:00.000Z",
  }));
  const identity = { version: 1, backendId: "runner-windows-supervisor-v1", nonce, directory, supervisorPid, supervisorBirth, fence: oldFence };
  return {
    root: base.root,
    binding: {
      ...syntheticBinding(directory, nonce),
      opaqueIdentity: Buffer.from(JSON.stringify(identity)).toString("base64url"),
      birthFingerprint: {
        observedAt: "2026-09-05T00:00:00.000Z",
        discriminator: createHash("sha256").update(`${nonce}\0${supervisorBirth}`).digest("hex"),
      },
    },
  };
}
