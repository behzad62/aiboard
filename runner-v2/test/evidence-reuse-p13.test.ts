import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { RUNNER_PROCESS_MARK_NAME } from "../src/child-environment.js";
import { fingerprintChildEnvironment } from "../src/command-evidence-identity.js";
import { commandReuseKey } from "../src/command-evidence-reuse.js";

test("P1-3: per-invocation AIBOARD_PROCESS_MARK stays out of environmentDigest and colocated node/npm/npx resolve deterministically", async () => {
  const root = mkdtempSync(join(tmpdir(), "aiboard-p13-reuse-"));
  const nodeDir = dirname(process.execPath);
  const tree = { status: "known" as const, treeId: "a".repeat(40) };
  const execContext = {
    requiredLifecycleScope: "process_group",
    implementationDigest: "b".repeat(64),
    configDigest: "c".repeat(64),
  };
  try {
    const envA = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionA:inv1" },
      executable: "node",
      cwd: root,
    });
    const envB = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionB:inv2" },
      executable: "node",
      cwd: root,
    });
    assert.equal(envA.status, "known");
    assert.equal(envA.runtime?.versionSource, "runner_node_same_executable");
    assert.deepEqual(envA, envB, "different AIBOARD_PROCESS_MARK values must produce identical environment identity");

    const keyA = commandReuseKey(
      { executable: "node", arguments: ["--version"], workingDirectory: root, timeoutMs: 60_000 },
      tree,
      envA,
      execContext,
    );
    const keyB = commandReuseKey(
      { executable: "node", arguments: ["--version"], workingDirectory: root, timeoutMs: 60_000 },
      tree,
      envB,
      execContext,
    );
    assert.ok(keyA);
    assert.equal(keyA, keyB);

    // Colocated npm/npx resolve against the Runner's exact Node directory and produce a known reuse key.
    const npmEnv = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir, [RUNNER_PROCESS_MARK_NAME]: "aiboard:run1:sessionA:inv3" },
      executable: "npm",
      cwd: root,
    });
    assert.equal(npmEnv.status, "known");
    assert.equal(npmEnv.runtime?.versionSource, "runner_node_colocated_npm");
    const npmKey = commandReuseKey(
      { executable: "npm", arguments: ["run", "typecheck:runner-v2"], workingDirectory: root, timeoutMs: 120_000 },
      tree,
      npmEnv,
      execContext,
    );
    assert.ok(npmKey, "colocated npm must produce a valid deterministic reuse key");

    // Non-colocated / arbitrary binaries still fail closed to status: "unknown" and undefined key.
    const pyEnv = await fingerprintChildEnvironment({
      environment: { PATH: nodeDir },
      executable: "python",
      cwd: root,
    });
    assert.equal(pyEnv.status, "unknown");
    assert.equal(
      commandReuseKey(
        { executable: "python", arguments: ["-m", "pytest"], workingDirectory: root, timeoutMs: 60_000 },
        tree,
        pyEnv,
        execContext,
      ),
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
