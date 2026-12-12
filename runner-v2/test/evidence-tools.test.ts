import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentMessage, ToolResult } from "../src/agent-contracts.js";
import { validateCriterionEvidenceLinks } from "../src/acceptance-contracts.js";
import { ArtifactStore } from "../src/artifact-store.js";
import type { CommandOutputCapture } from "../src/command-output-files.js";
import { commandEvidenceElapsedMs, evidenceFactArtifactHashes, evidenceFactSummary, RUNNER_RERUN_OF_CLI_CLAIM, type CommandEvidenceFact } from "../src/evidence-store.js";
import { createEvidenceTools } from "../src/evidence-tools.js";
import { createExecutionGrantAuthority } from "../src/execution-grants.js";
import type { GenericProcessResult } from "../src/execution-safety-contracts.js";
import { encodePng } from "../src/image-inspection.js";
import type { OneShotCommandExecutor, OneShotCommandRequest } from "../src/one-shot-command-executor.js";
import { SqliteEvidenceStore } from "../src/sqlite-evidence-store.js";
import { pendingVisualArtifacts } from "../src/tool-visual-input.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { ToolBroker } from "../src/tool-broker.js";
import { createTestOneShotCommandExecutor } from "./support/one-shot-command-executor.js";
import { createProductionOneShotCommandFixture } from "./support/one-shot-command-executor.js";

test("evidence command routes through shared execution and keeps complete spill artifacts", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const complete = Buffer.from("complete spill output");
  try {
    const spill = await artifacts.put(complete, "application/octet-stream", "runtime spill");
    const process: GenericProcessResult = {
      logicalProcessId: "evidence-process",
      outcome: "exited",
      exitCode: 0,
      startedAt: "2026-08-29T00:00:00.000Z",
      finishedAt: "2026-08-29T00:00:07.608Z",
      output: [
        { stream: "stdout", tail: "bounded-tail", totalBytes: 70 * 1024 * 1024, truncated: true, spillArtifactId: spill.hash, spillBytes: complete.byteLength, lossyBytes: 6 * 1024 * 1024 },
        { stream: "stderr", tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
      ],
      cleanup: { state: "verified_empty", verifiedAt: "2026-08-29T00:00:07.608Z" },
    };
    const executionSnapshot = { key: "a".repeat(64), process };
    let calls = 0;
    let now = Date.parse("2026-08-29T00:00:00.000Z");
    const putArtifact = artifacts.put.bind(artifacts);
    t.mock.method(artifacts, "put", async (...args: Parameters<ArtifactStore["put"]>) => {
      const saved = await putArtifact(...args);
      if (args[2] === "spill stderr") now += 119_595;
      return saved;
    });
    const execution: OneShotCommandExecutor = {
      execute: async () => {
        calls += 1;
        now += 7_608;
        return {
          process,
          executionSnapshot,
          enforcement: "unconfined_explicit_full",
          disclosure: "unconfined_explicit_full",
          childEnvironmentAudit: { inheritedNames: ["PATH"], removedNames: [], explicitSafeNames: [], grantedNames: [], decisions: [] },
        };
      },
    };
    const registry = new ToolRegistry();
    for (const tool of createEvidenceTools({
      store,
      artifacts,
      taskId: "task_a",
      execution,
      clock: () => new Date(now).toISOString(),
    })) registry.register(tool);
    const result = await registry.invoke({
      type: "tool_call",
      callId: "spill",
      name: "run_evidence_command",
      arguments: { label: "spill", command: "fixture", args: [] },
    }, { ...workerContext(fixture.workspace), executionGrant: {} as never });
    assert.equal(calls, 1);
    assert.equal(result.isError, false);
    const record = jsonValue(result) as { fact: { stdoutArtifactHash: string; outputLossy: boolean } };
    assert.deepEqual(await artifacts.get(record.fact.stdoutArtifactHash), complete);
    assert.equal(record.fact.outputLossy, true);
    const texts = result.content.flatMap((block) => block.type === "text" ? [block.text] : []);
    assert.deepEqual(texts, [
      `stdout (last 12 of ${70 * 1024 * 1024} bytes; artifact.read hash=${spill.hash} for the rest):\nbounded-tail`,
    ]);
    assert.equal("childEnvironmentAudit" in record.fact, false);
    assert.equal("executionSnapshot" in record.fact, false);
    const stored = store.list({ runId: "run_1", taskId: "task_a" })[0]?.fact;
    assert.equal(stored?.kind, "command");
    assert.equal(stored.executionDurationMs, 7_608);
    assert.equal(commandEvidenceElapsedMs(stored), 127_203);
    assert.equal(stored.startedAt, process.startedAt);
    assert.equal(stored.finishedAt, process.finishedAt);
    assert.deepEqual(stored.childEnvironmentAudit?.inheritedNames, ["PATH"]);
    assert.deepEqual(stored.executionSnapshot, executionSnapshot);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence family production graph scrubs inherited secrets and survives output beyond spill capacity", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const secretName = "RUNNER_MATRIX_INHERITED_SECRET";
  const previous = process.env[secretName];
  process.env[secretName] = "must-not-reach-evidence-child";
  // Beyond the spill cap is what matters, not the production cap's 64 MiB: the POSIX portable channel moves
  // output at about 1 MiB/s (16 KiB chunks, one fenced ack each), so 65 MiB could not finish inside the deadline there.
  const graph = createProductionOneShotCommandFixture(t, { artifacts, spillBytes: 64 * 1024 });
  let observedCommandTimeoutMs: number | undefined;
  const guardedExecution = {
    execute: async (request: Parameters<typeof graph.execution.execute>[0]) => {
      observedCommandTimeoutMs = request.timeoutMs;
      return await graph.execution.execute(request);
    },
  };
  const broker = new ToolBroker({
    permissionProfile: "full", workspacePath: fixture.workspace,
    executionGrants: graph.executionGrants, toolTimeoutMs: 60_000,
  });
  for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: guardedExecution })) broker.register(tool);
  try {
    const result = await broker.invoke({
      type: "tool_call", callId: "evidence-production-large", name: "run_evidence_command",
      arguments: {
        label: "large", command: process.execPath, timeoutMs: 25_000,
        args: ["-e", `const marker=String(process.env.${secretName} ?? "absent"); process.stdout.write(marker+"|"); process.stdout.write("x".repeat(512*1024)); process.stdout.write("|"+marker);`],
      },
    }, { runId: "run_1", sessionId: "worker_session", actor: { role: "worker", id: "worker_1" } });
    assert.equal(result.isError, false, result.error?.message ?? "evidence command unexpectedly failed");
    assert.equal(observedCommandTimeoutMs, 25_000, "the test-only broker wrapper must not raise the production command deadline");
    const record = jsonValue(result) as { fact: { stdoutArtifactHash: string; outputLossy: boolean; disclosure: string } };
    const output = await artifacts.get(record.fact.stdoutArtifactHash);
    assert.equal(output.includes(Buffer.from("must-not-reach-evidence-child")), false);
    assert.equal(output.includes(Buffer.from("absent")), true);
    assert.equal(record.fact.outputLossy, true);
    assert.equal(record.fact.disclosure, "unconfined_explicit_full");
  } finally {
    if (previous === undefined) delete process.env[secretName]; else process.env[secretName] = previous;
    store.close();
    fixture.cleanup();
  }
});

test("evidence family production graph keeps its mechanical outcome on spill setup failure", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const graph = createProductionOneShotCommandFixture(t, { artifacts, spillFault: true });
  const broker = new ToolBroker({
    permissionProfile: "full", workspacePath: fixture.workspace, executionGrants: graph.executionGrants,
  });
  for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: graph.execution })) broker.register(tool);
  try {
    const result = await broker.invoke({
      type: "tool_call", callId: "evidence-production-spill-fault", name: "run_evidence_command",
      arguments: { label: "spill fault", command: process.execPath, args: ["-e", "process.stdout.write('z'.repeat(256*1024))"] },
    }, { runId: "run_1", sessionId: "worker_session", actor: { role: "worker", id: "worker_1" } });
    assert.equal(result.isError, false);
    const record = jsonValue(result) as { fact: { outputLossy: boolean; exitCode: number; stdoutArtifactHash: string } };
    assert.equal(record.fact.exitCode, 0);
    assert.equal(record.fact.outputLossy, true);
    assert.match((await artifacts.get(record.fact.stdoutArtifactHash)).toString(), /runner output lossy/);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence command falls back to its bounded tail when a spill is missing or corrupt", async (t) => {
  for (const mode of ["missing", "corrupt"] as const) {
    await t.test(mode, async () => {
      const fixture = evidenceFixture();
      const store = new SqliteEvidenceStore(fixture.database);
      const artifacts = new ArtifactStore(fixture.artifacts);
      try {
        let spill = { hash: "a".repeat(64) };
        if (mode === "corrupt") {
          const created = await artifacts.put(Buffer.from("complete spill"), "text/plain", "spill");
          writeFileSync(created.path, "corrupt bytes");
          spill = { hash: created.hash };
        }
        const execution: OneShotCommandExecutor = {
          execute: async () => ({
            process: {
              logicalProcessId: `evidence-${mode}`,
              outcome: "exited",
              exitCode: 0,
              finishedAt: new Date().toISOString(),
              output: [
                { stream: "stdout", tail: `bounded-${mode}`, totalBytes: 256 * 1024, truncated: true, spillArtifactId: spill.hash, spillBytes: 128 * 1024, lossyBytes: 0 },
                { stream: "stderr", tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
              ],
              cleanup: { state: "verified_empty", verifiedAt: new Date().toISOString() },
            },
            enforcement: "unconfined_explicit_full",
            disclosure: "unconfined_explicit_full",
          }),
        };
        const registry = new ToolRegistry();
        for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution })) registry.register(tool);
        const result = await registry.invoke({
          type: "tool_call", callId: `spill-${mode}`, name: "run_evidence_command",
          arguments: { label: mode, command: "fixture", args: [] },
        }, { ...workerContext(fixture.workspace), executionGrant: {} as never });
        assert.equal(result.isError, false);
        const record = jsonValue(result) as { fact: { stdoutArtifactHash: string; outputLossy: boolean; exitCode: number } };
        assert.equal(record.fact.exitCode, 0);
        assert.equal(record.fact.outputLossy, true);
        assert.equal((await artifacts.get(record.fact.stdoutArtifactHash)).toString(), `bounded-${mode}`);
      } finally {
        store.close();
        fixture.cleanup();
      }
    });
  }
});

test("evidence command preserves stable isolation and runtime failure codes", async (t) => {
  for (const code of ["isolation_capability_unavailable", "isolation_revocation_failed", "outcome_unknown"] as const) {
    await t.test(code, async () => {
      const fixture = evidenceFixture();
      const store = new SqliteEvidenceStore(fixture.database);
      try {
        const registry = new ToolRegistry();
        for (const tool of createEvidenceTools({
          store, artifacts: new ArtifactStore(fixture.artifacts), taskId: "task_a",
          execution: { execute: async () => { throw Object.assign(new Error(code), { code }); } },
        })) registry.register(tool);
        const result = await registry.invoke({
          type: "tool_call", callId: code, name: "run_evidence_command",
          arguments: { label: code, command: "fixture", args: [] },
        }, { ...workerContext(fixture.workspace), executionGrant: {} as never });
        assert.equal(result.isError, true);
        assert.equal(result.error?.code, code);
      } finally {
        store.close();
        fixture.cleanup();
      }
    });
  }
});

test("evidence command records mechanical facts and artifacts without a verdict", async (t) => {
  const fixture = evidenceFixture();
  let store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const registry = tools(store, artifacts, t);
    const result = await registry.invoke(
      {
        type: "tool_call",
        callId: "evidence_1",
        name: "run_evidence_command",
        arguments: {
          label: "focused test",
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write('APPROVED complete'); process.stderr.write('note'); process.exit(3)",
          ],
          cwd: ".",
          timeoutMs: 5_000,
        },
      },
      workerContext(fixture.workspace)
    );
    assert.equal(result.isError, false);
    assert.equal(result.lifecycle, undefined);
    const record = jsonValue(result) as {
      id: string;
      fact: {
        exitCode: number;
        stdoutArtifactHash: string;
        stderrArtifactHash: string;
      };
    };
    assert.equal(record.fact.exitCode, 3);
    assert.equal((record as { attempt?: number }).attempt, 1);
    assert.equal("verdict" in record, false);
    assert.match(
      (await artifacts.get(record.fact.stdoutArtifactHash)).toString("utf8"),
      /APPROVED complete$/,
    );
    assert.match((await artifacts.get(record.fact.stderrArtifactHash)).toString("utf8"), /note$/);
    store.close();

    store = new SqliteEvidenceStore(fixture.database);
    const recovered = store.list({ runId: "run_1", taskId: "task_a" });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].id, record.id);
    assert.equal(recovered[0].fact.kind, "command");
    if (recovered[0].fact.kind === "command") {
      assert.equal(recovered[0].fact.exitCode, 3);
    }
    assert.equal(recovered[0].attempt, 1);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("a test deadline preserves the timeout fact and suggests smaller checks", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const fake = fakeExecution({ process: { outcome: "timed_out", exitCode: undefined } });
  const registry = new ToolRegistry();
  for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fake.execution })) registry.register(tool);
  try {
    const result = await registry.invoke({ type: "tool_call", callId: "deadline", name: "run_evidence_command",
      arguments: { label: "large suite", command: "node", args: ["--test", "large.test.js"], timeoutMs: 600_000 },
    }, workerContext(fixture.workspace));
    assert.equal(fake.requests[0]?.timeoutMs, 600_000);
    assert.equal((jsonValue(result) as { fact: CommandEvidenceFact }).fact.timedOut, true);
    assert.ok(result.content.some((block) => block.type === "text" && /600000 ms deadline.*split the required coverage/.test(block.text)));
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence inspection is factual, read-only, and task scoped", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const graph = createProductionOneShotCommandFixture(undefined, { artifacts });
  try {
    const workerTools = new ToolRegistry();
    for (const tool of createEvidenceTools({
      store,
      artifacts,
      taskId: "task_a",
      maxOutputBytes: 1024 * 1024,
      attempt: 1,
      execution: graph.internalExecution,
    })) workerTools.register(tool);
    const commandResult = await workerTools.invoke(
      {
        type: "tool_call",
        callId: "evidence_1",
        name: "run_evidence_command",
        arguments: {
          label: "syntax check",
          command: process.execPath,
          args: ["--check", "missing.js"],
          cwd: ".",
        },
      },
      workerContext(fixture.workspace)
    );
    assert.equal(commandResult.isError, false, JSON.stringify(commandResult.error));
    const inspected = await workerTools.invoke(
      {
        type: "tool_call",
        callId: "inspect_1",
        name: "inspect_evidence",
        arguments: { taskId: "task_a" },
      },
      {
        runId: "run_1",
        sessionId: "architect_session",
        actor: { role: "architect", id: "architect_1" },
        workspacePath: fixture.workspace,
      }
    );
    assert.equal(inspected.isError, false);
    assert.equal(inspected.lifecycle, undefined);
    const records = jsonValue(inspected) as Array<{ status: string; fact: unknown }>;
    assert.equal(records[0].status, "observed");
    assert.ok(records[0].fact);
  } finally {
    await graph.close();
    store.close();
    fixture.cleanup();
  }
});

test("evidence command cannot escape the task workspace", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const result = await tools(store, artifacts, t).invoke(
      {
        type: "tool_call",
        callId: "escape",
        name: "run_evidence_command",
        arguments: { label: "escape", command: process.execPath, args: ["--version"], cwd: ".." },
      },
      workerContext(fixture.workspace)
    );
    assert.equal(result.isError, true);
    assert.match(result.error?.message ?? "", /outside workspace/i);
    assert.deepEqual(store.list({ runId: "run_1", taskId: "task_a" }), []);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence commands declare arbitrary process execution as an external effect", () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  try {
    const tool = createEvidenceTools({
      store,
      artifacts: new ArtifactStore(fixture.artifacts),
      taskId: "task_1",
    }).find((candidate) => candidate.definition.name === "run_evidence_command");
    assert.equal(tool?.definition.effect, "external");
    assert.equal(tool?.assessAccess?.({
      label: "test",
      command: "node",
      args: ["--version"],
      cwd: ".",
      timeoutMs: 1_000,
    }, workerContext(fixture.workspace)).external, true);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence command accepts the absolute workspace root without widening subfolder access", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    mkdirSync(join(fixture.workspace, "child"));
    const evidenceTools = createEvidenceTools({ store, artifacts, taskId: "task_a", execution: createTestOneShotCommandExecutor(t, { artifacts }) });
    const evidenceCommand = evidenceTools.find(tool => tool.definition.name === "run_evidence_command")!;
    const context = workerContext(fixture.workspace);
    const broker = new ToolBroker({ permissionProfile: "full", workspacePath: fixture.workspace });
    for (const tool of evidenceTools) broker.register(tool);
    for (const [index, cwd] of [".", fixture.workspace, join(fixture.workspace, ".")].entries()) {
      const result = await broker.invoke({ type: "tool_call", callId: `root-${index}`, name: "run_evidence_command", arguments: { label: "root", command: process.execPath, args: ["-e", "process.stdout.write('ok')"], cwd } }, context);
      assert.equal(result.isError, false, JSON.stringify(result.error));
      assert.equal((jsonValue(result) as { fact: { exitCode: number } }).fact.exitCode, 0);
    }
    const args = { label: "child", command: "node", args: [], cwd: "child", timeoutMs: 1000 };
    assert.deepEqual(evidenceCommand.assessAccess!(args, context).paths, [{ path: "child", access: "write" }, { path: ".", access: "read" }]);
    const outside = await broker.invoke({ type: "tool_call", callId: "outside", name: "run_evidence_command", arguments: { label: "outside", command: process.execPath, args: ["--version"], cwd: ".." } }, context);
    assert.equal(outside.isError, true);
  } finally { store.close(); fixture.cleanup(); }
});

test("benchmark evidence policy rejects commands outside the exact allowlist", async (t) => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const registry = new ToolRegistry();
    for (const tool of createEvidenceTools({
      store,
      artifacts,
      taskId: "task_a",
    allowedCommands: [`${process.execPath} --version`],
      execution: createTestOneShotCommandExecutor(t, { artifacts }),
    })) registry.register(tool);
    const result = await registry.invoke(
      {
        type: "tool_call",
        callId: "denied",
        name: "run_evidence_command",
        arguments: {
          label: "denied",
          command: process.execPath,
          args: ["-e", "console.log('no')"],
          cwd: ".",
        },
      },
      workerContext(fixture.workspace)
    );
    assert.equal(result.isError, true);
    assert.equal(result.error?.code, "benchmark_command_denied");
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("exact evidence lookup resolves records beyond the oldest 1000 and omits missing IDs", () => {
  const store = new SqliteEvidenceStore(":memory:");
  const artifactHash = "a".repeat(64);
  try {
    const records = [];
    for (let index = 0; index < 1_001; index += 1) {
      records.push(store.record({
        runId: "run_exact_lookup",
        taskId: "task_exact_lookup",
        actor: { role: "worker", id: "worker_exact_lookup" },
        fact: {
          kind: "browser_screenshot",
          label: `evidence-${index}`,
          capturedAt: "2026-08-26T00:00:00.000Z",
          screenshotArtifactHash: artifactHash,
          mediaType: "image/png",
          byteLength: 1,
        },
        createdAt: "2026-08-26T00:00:00.000Z",
        idempotencyKey: `evidence-${index}`,
        attempt: 1,
      }));
    }
    const tail = records[1_000];
    assert.deepEqual(
      store.getByIds({
        runId: "run_exact_lookup",
        taskId: "task_exact_lookup",
        ids: [tail.id, "evidence_missing", tail.id],
      }).map((record) => record.id),
      [tail.id, tail.id],
    );
  } finally {
    store.close();
  }
});

test("evidence command keeps the files a real command writes as artifacts on its record", async (t) => {
  const fixture = evidenceFixture();
  let store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const image = encodePng({ width: 3, height: 2, data: new Uint8Array(3 * 2 * 4).fill(90) });
  try {
    const result = await tools(store, artifacts, t).invoke({
      type: "tool_call", callId: "outputs_real", name: "run_evidence_command",
      arguments: {
        label: "ui test",
        command: process.execPath,
        args: ["-e", "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/shot.png',Buffer.from(process.argv[1],'base64'));fs.writeFileSync('out/report.xml','<testsuite tests=\"1\"/>');process.exit(1)", image.toString("base64")],
        outputs: ["out/*.png", "out\\report.xml", "logs/*.log"],
      },
    }, workerContext(fixture.workspace));
    assert.equal(result.isError, false, JSON.stringify(result.error));
    const record = jsonValue(result) as { id: string; fact: CommandEvidenceFact };
    assert.equal(record.fact.exitCode, 1, "a failing command's files are still evidence");
    const outputs = record.fact.outputs!;
    assert.deepEqual(outputs.requested, ["out/*.png", "out/report.xml", "logs/*.log"]);
    assert.deepEqual(outputs.files.map((file) => [file.path, file.mediaType, file.byteLength]), [
      ["out/shot.png", "image/png", image.byteLength],
      ["out/report.xml", "application/xml", Buffer.byteLength("<testsuite tests=\"1\"/>")],
    ]);
    assert.deepEqual(outputs.missing, ["logs/*.log"]);
    assert.deepEqual(await artifacts.get(outputs.files[0]!.artifactHash), image);
    const texts = result.content.flatMap((block) => block.type === "text" ? [block.text] : []);
    assert.match(texts.at(-1) ?? "", /outputs: 2 files stored as artifacts \(1 image\); matched nothing: logs\/\*\.log\. This model cannot take image input/);
    store.close();

    // The record replays with its outputs, and their hashes are the record's artifacts.
    store = new SqliteEvidenceStore(fixture.database);
    const [stored] = store.list({ runId: "run_1", taskId: "task_a" });
    assert.ok(stored && stored.fact.kind === "command");
    assert.deepEqual(stored.fact.outputs, outputs);
    const hashes = evidenceFactArtifactHashes(stored.fact);
    for (const file of outputs.files) assert.ok(hashes.includes(file.artifactHash));
    assert.match(evidenceFactSummary(stored.fact), /exit 1; 2 output files \(1 image\), 1 missing$/);
    // A criterion may cite a screenshot as its evidence artifact.
    const criteria = [{ id: "c1", text: "the screen renders" }];
    const links = [{ criterionId: "c1", evidenceId: stored.id, artifactHashes: [outputs.files[0]!.artifactHash] }];
    assert.equal(validateCriterionEvidenceLinks(criteria, links, { evidenceRecords: [stored] }).valid, true);
    const stray = validateCriterionEvidenceLinks(criteria, [{ ...links[0]!, artifactHashes: ["f".repeat(64)] }], { evidenceRecords: [stored] });
    assert.equal(stray.valid, false);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("evidence command refuses output paths that leave the workspace before running anything", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const fake = fakeExecution();
    const registry = new ToolRegistry();
    for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fake.execution })) registry.register(tool);
    for (const [index, outputs] of [["../outside.txt"], [join(fixture.workspace, "abs.txt")], ["C:/x.txt"], ["a/../../b"], "shot.png", Array.from({ length: 17 }, (_, i) => `f${i}`)].entries()) {
      const result = await registry.invoke({
        type: "tool_call", callId: `refuse-${index}`, name: "run_evidence_command",
        arguments: { label: "refused", command: "fixture", args: [], outputs },
      }, { ...workerContext(fixture.workspace), executionGrant: {} as never });
      assert.equal(result.isError, true, JSON.stringify(outputs));
    }
    assert.equal(fake.requests.length, 0, "nothing ran");
    assert.deepEqual(store.list({ runId: "run_1", taskId: "task_a" }), []);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("output files are read after the command exits, from a fresh execution, and only once its tree is gone", async (t) => {
  for (const scenario of ["exited", "cleanup_pending", "reused", "no_outputs"] as const) {
    await t.test(scenario, async () => {
      const fixture = evidenceFixture();
      const store = new SqliteEvidenceStore(fixture.database);
      const artifacts = new ArtifactStore(fixture.artifacts);
      try {
        // The file exists before the call; the command rewrites it as its last act.
        writeFileSync(join(fixture.workspace, "report.txt"), "stale");
        const reuseSource = scenario === "reused"
          ? store.record({ runId: "run_1", taskId: "task_a", actor: { role: "worker", id: "worker_1" }, fact: commandFact(), createdAt: "2026-11-13T00:00:00.000Z", idempotencyKey: "earlier" })
          : undefined;
        const fake = fakeExecution({
          onExecute: () => writeFileSync(join(fixture.workspace, "report.txt"), "final"),
          ...(scenario === "cleanup_pending" ? { process: { cleanup: { state: "pending" } } } : {}),
          ...(reuseSource ? { reuseSource } : {}),
        });
        const registry = new ToolRegistry();
        for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fake.execution })) registry.register(tool);
        const result = await registry.invoke({
          type: "tool_call", callId: `order-${scenario}`, name: "run_evidence_command",
          arguments: { label: "report", command: "fixture", args: [], ...(scenario === "no_outputs" ? {} : { outputs: ["report.txt"] }) },
        }, { ...workerContext(fixture.workspace), executionGrant: {} as never });
        assert.equal(result.isError, false, JSON.stringify(result.error));
        assert.equal(fake.requests.length, 1);
        const outputs = (jsonValue(result) as { fact: CommandEvidenceFact }).fact.outputs;
        if (scenario === "no_outputs") {
          assert.equal(outputs, undefined, "a command without outputs keeps the old record shape");
          assert.equal(fake.requests[0]!.freshExecution, undefined, "evidence reuse stays available");
          return;
        }
        assert.equal(fake.requests[0]!.freshExecution, true, "a command with outputs is never answered from earlier evidence");
        if (scenario === "exited") {
          assert.deepEqual(outputs!.files.map((file) => file.path), ["report.txt"]);
          assert.equal((await artifacts.get(outputs!.files[0]!.artifactHash)).toString(), "final");
        } else {
          assert.deepEqual(outputs, {
            requested: ["report.txt"], files: [], missing: [],
            notCaptured: scenario === "reused" ? "reused_execution" : "process_not_proven_ended",
          });
        }
      } finally {
        store.close();
        fixture.cleanup();
      }
    });
  }
});

test("image outputs reach an image-capable model as image input and reach others as references only", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const image = encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(30) });
  try {
    const fake = fakeExecution({
      onExecute: () => {
        mkdirSync(join(fixture.workspace, "screens"), { recursive: true });
        writeFileSync(join(fixture.workspace, "screens", "main.png"), image);
        writeFileSync(join(fixture.workspace, "screens", "log.txt"), "rendered");
      },
    });
    const broker = new ToolBroker({ permissionProfile: "full", workspacePath: fixture.workspace, artifacts });
    for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fake.execution })) broker.register(tool);
    const run = (callId: string, imageInput: boolean) => broker.invoke({
      type: "tool_call", callId, name: "run_evidence_command",
      arguments: { label: "desktop ui test", command: "fixture", args: [], outputs: ["screens/*"] },
    }, { ...workerContext(fixture.workspace), imageInput });
    const visualBlocks = (result: Awaited<ReturnType<typeof run>>) =>
      result.content.filter((block) => block.type === "artifact" && block.visual !== undefined);

    const vision = await run("vision", true);
    assert.equal(vision.isError, false, JSON.stringify(vision.error));
    const shown = visualBlocks(vision);
    assert.equal(shown.length, 1, "only the PNG is offered as an image");
    assert.ok(shown[0]!.type === "artifact" && shown[0]!.mediaType === "image/png");
    assert.match(vision.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"), /Shown to you as image input: screens\/main\.png\./);
    const messages: AgentMessage[] = [
      { id: "a", role: "assistant", content: [{ type: "tool_call", callId: "vision", name: "run_evidence_command", arguments: {} }] },
      { id: "t", role: "tool", content: { callId: "vision", toolName: "run_evidence_command", isError: false, content: vision.content } as ToolResult },
    ];
    assert.equal(pendingVisualArtifacts(messages).length, 1, "the next request carries the screenshot");

    const textOnly = await run("text-only", false);
    assert.equal(textOnly.isError, false);
    assert.equal(visualBlocks(textOnly).length, 0, "a text-only model is never offered image input");
    const record = jsonValue(textOnly) as { id: string; fact: { outputs: CommandOutputCapture } };
    assert.deepEqual(record.fact.outputs.files.map((file) => file.path), ["screens/log.txt", "screens/main.png"]);

    // A reviewer inspecting the worker's record: images for a vision model, references for the rest.
    const inspect = (callId: string, imageInput: boolean) => broker.invoke({
      type: "tool_call", callId, name: "inspect_evidence", arguments: { taskId: "task_a", evidenceId: record.id },
    }, { runId: "run_1", sessionId: "reviewer_session", actor: { role: "verifier", id: "reviewer_1" }, workspacePath: fixture.workspace, imageInput });
    const reviewerVision = await inspect("inspect-vision", true);
    assert.equal(reviewerVision.isError, false, JSON.stringify(reviewerVision.error));
    assert.equal(visualBlocks(reviewerVision).length, 1);
    const reviewerText = await inspect("inspect-text", false);
    assert.equal(visualBlocks(reviewerText).length, 0);
    assert.equal(reviewerText.content.some((block) => block.type === "artifact"), false);
    const [inspected] = jsonValue(reviewerText) as Array<{ fact: { outputs: CommandOutputCapture } }>;
    assert.equal(inspected!.fact.outputs.files.find((file) => file.path === "screens/main.png")?.artifactHash, shown[0]!.type === "artifact" ? shown[0]!.hash : "");
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("CW6: only the Runner's re-run instance marks a record as a re-run of a CLI's claim, and each such run is fresh", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const invoke = async (factSource: typeof RUNNER_RERUN_OF_CLI_CLAIM | undefined, callId: string, extra: Record<string, unknown> = {}) => {
      const fake = fakeExecution();
      const registry = new ToolRegistry();
      for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", attempt: 1, execution: fake.execution, ...(factSource ? { factSource } : {}) })) {
        registry.register(tool);
      }
      const result = await registry.invoke({
        type: "tool_call", callId, name: "run_evidence_command",
        arguments: { label: "check", command: "fixture", args: [], ...extra },
      }, { ...workerContext(fixture.workspace), callId, executionGrant: {} as never });
      return { result, request: fake.requests[0] };
    };
    const rerun = await invoke(RUNNER_RERUN_OF_CLI_CLAIM, "rerun");
    assert.equal(rerun.result.isError, false);
    assert.equal(rerun.request?.freshExecution, true, "a re-run is never an earlier result");
    assert.equal((jsonValue(rerun.result) as { fact: CommandEvidenceFact }).fact.source, RUNNER_RERUN_OF_CLI_CLAIM);
    // The model-facing instance has no such field: a `source` argument is ignored or refused, never recorded.
    const own = await invoke(undefined, "own", { source: RUNNER_RERUN_OF_CLI_CLAIM });
    assert.equal(own.request?.freshExecution, undefined);
    assert.equal(own.result.isError ? undefined : (jsonValue(own.result) as { fact: CommandEvidenceFact }).fact.source, undefined);
    assert.deepEqual(store.list({ runId: "run_1", taskId: "task_a" }).filter((record) => (record.fact as CommandEvidenceFact).source).length, 1);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("inspect_evidence resolves unique prefixes across paired task and delivery:<task> scopes", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  try {
    const workerRec = store.record({
      runId: "run_1",
      taskId: "task_a",
      attempt: 1,
      createdAt: "2026-11-24T00:00:00.000Z",
      actor: { role: "worker", id: "worker_1" },
      idempotencyKey: "worker-ev-1",
      fact: commandFact(),
    });
    const deliveryRec = store.record({
      runId: "run_1",
      taskId: "delivery:task_a",
      attempt: 1,
      createdAt: "2026-11-24T00:00:01.000Z",
      actor: { role: "verifier", id: "reviewer_1" },
      idempotencyKey: "delivery-ev-1",
      fact: { ...commandFact(), label: "verifier depth check" },
    });
    const registry = new ToolRegistry();
    for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fakeExecution().execution })) {
      registry.register(tool);
    }
    const reviewerCtx = {
      runId: "run_1",
      sessionId: "reviewer_session",
      actor: { role: "verifier" as const, id: "reviewer_1" },
      workspacePath: fixture.workspace,
    };

    const byTaskPrefix = await registry.invoke({
      type: "tool_call",
      callId: "p1",
      name: "inspect_evidence",
      arguments: { taskId: "task_a", evidenceId: deliveryRec.id.slice(0, "evidence_".length + 8) },
    }, reviewerCtx);
    assert.equal(byTaskPrefix.isError, false, JSON.stringify(byTaskPrefix.error));
    assert.equal((jsonValue(byTaskPrefix) as Array<{ id: string; taskId: string }>)[0]!.id, deliveryRec.id);
    assert.equal((jsonValue(byTaskPrefix) as Array<{ id: string; taskId: string }>)[0]!.taskId, "delivery:task_a");

    const byDeliveryPrefix = await registry.invoke({
      type: "tool_call",
      callId: "p2",
      name: "inspect_evidence",
      arguments: { taskId: "delivery:task_a", evidenceId: workerRec.id.slice(0, "evidence_".length + 8) },
    }, reviewerCtx);
    assert.equal(byDeliveryPrefix.isError, false, JSON.stringify(byDeliveryPrefix.error));
    assert.equal((jsonValue(byDeliveryPrefix) as Array<{ id: string; taskId: string }>)[0]!.id, workerRec.id);
    assert.equal((jsonValue(byDeliveryPrefix) as Array<{ id: string; taskId: string }>)[0]!.taskId, "task_a");

    // When taskId is omitted and the ID belongs to another task, refusal still fails closed
    // without disclosing any foreign record while reminding the caller to pass taskId explicitly.
    const otherTaskRec = store.record({
      runId: "run_1",
      taskId: "task_other",
      attempt: 1,
      createdAt: "2026-11-24T00:00:02.000Z",
      actor: { role: "worker", id: "worker_2" },
      idempotencyKey: "other-ev-1",
      fact: { ...commandFact(), label: "other task secret" },
    });
    const omittedTaskMiss = await registry.invoke({
      type: "tool_call",
      callId: "p3",
      name: "inspect_evidence",
      arguments: { evidenceId: otherTaskRec.id },
    }, reviewerCtx);
    assert.equal(omittedTaskMiss.isError, true);
    assert.equal(omittedTaskMiss.error?.code, "evidence_not_found");
    assert.match(omittedTaskMiss.error?.message ?? "", /Pass taskId explicitly/);
    assert.equal((omittedTaskMiss.error?.message ?? "").includes("task_other"), false);
    assert.equal((omittedTaskMiss.error?.message ?? "").includes(otherTaskRec.id), false);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

test("ToolBroker aligns run_evidence_command ExecutionGrant TTL with timeoutMs > 120s", async () => {
  const fixture = evidenceFixture();
  const store = new SqliteEvidenceStore(fixture.database);
  const artifacts = new ArtifactStore(fixture.artifacts);
  const now = new Date("2026-11-26T00:00:00.000Z");
  const executionGrants = createExecutionGrantAuthority({ clock: () => now });
  let observedGrantTtlMs: number | undefined;
  try {
    const fake = fakeExecution({
      onExecute: () => {
        const active = executionGrants.activeSnapshots();
        assert.equal(active.length, 1);
        observedGrantTtlMs = Date.parse(active[0]!.expiresAt) - now.getTime();
      },
    });
    const broker = new ToolBroker({
      permissionProfile: "full",
      workspacePath: fixture.workspace,
      artifacts,
      executionGrants,
    });
    for (const tool of createEvidenceTools({ store, artifacts, taskId: "task_a", execution: fake.execution })) {
      broker.register(tool);
    }
    const result = await broker.invoke({
      type: "tool_call",
      callId: "long-evidence-1",
      name: "run_evidence_command",
      arguments: { label: "long check", command: "fixture", args: [], timeoutMs: 300_000 },
    }, workerContext(fixture.workspace));
    assert.equal(result.isError, false, JSON.stringify(result.error));
    // run_evidence_command timeoutMs(input) = 300_000 + 5 * 60_000 = 600_000 ms (not capped to 120_000 ms).
    assert.equal(observedGrantTtlMs, 600_000);
    assert.equal(executionGrants.activeSnapshots().length, 0);
  } finally {
    store.close();
    fixture.cleanup();
  }
});

function commandFact(): CommandEvidenceFact {
  return {
    kind: "command", label: "earlier", command: "fixture", args: [], cwd: ".",
    startedAt: "2026-11-13T00:00:00.000Z", finishedAt: "2026-11-13T00:00:01.000Z",
    exitCode: 0, signal: null, timedOut: false, cancelled: false, outputTruncated: false,
    stdoutArtifactHash: "a".repeat(64), stderrArtifactHash: "b".repeat(64),
  };
}

function fakeExecution(options: {
  onExecute?: () => void;
  process?: Partial<GenericProcessResult>;
  reuseSource?: Awaited<ReturnType<OneShotCommandExecutor["execute"]>>["reuseSource"];
} = {}): { execution: OneShotCommandExecutor; requests: OneShotCommandRequest[] } {
  const requests: OneShotCommandRequest[] = [];
  return {
    requests,
    execution: {
      execute: async (request) => {
        requests.push(request);
        options.onExecute?.();
        return {
          process: {
            logicalProcessId: "outputs-process",
            outcome: "exited",
            exitCode: 0,
            finishedAt: new Date().toISOString(),
            output: [
              { stream: "stdout", tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
              { stream: "stderr", tail: "", totalBytes: 0, truncated: false, spillBytes: 0, lossyBytes: 0 },
            ],
            cleanup: { state: "verified_empty", verifiedAt: new Date().toISOString() },
            ...options.process,
          } as GenericProcessResult,
          enforcement: "unconfined_explicit_full",
          disclosure: "unconfined_explicit_full",
          ...(options.reuseSource ? { reuseSource: options.reuseSource } : {}),
        };
      },
    },
  };
}

function tools(store: SqliteEvidenceStore, artifacts: ArtifactStore, t: TestContext) {
  const registry = new ToolRegistry();
  for (const tool of createEvidenceTools({
    store,
    artifacts,
      taskId: "task_a",
      maxOutputBytes: 1024 * 1024,
      attempt: 1,
      execution: createTestOneShotCommandExecutor(t, { artifacts }),
  })) registry.register(tool);
  return registry;
}

function workerContext(workspacePath: string) {
  return {
    runId: "run_1",
    sessionId: "worker_session",
    actor: { role: "worker" as const, id: "worker_1" },
    workspacePath,
  };
}

function jsonValue(result: Awaited<ReturnType<ToolRegistry["invoke"]>>): unknown {
  const block = result.content[0];
  assert.equal(block.type, "json");
  return block.type === "json" ? block.value : undefined;
}

function evidenceFixture() {
  const root = mkdtempSync(join(tmpdir(), "aiboard-evidence-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  return {
    workspace,
    database: join(root, "evidence.sqlite"),
    artifacts: join(root, "artifacts"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
