import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const source = fileURLToPath(new URL("../src/", import.meta.url));
const mutationNames = new Set(["writeFile", "appendFile", "write", "writev", "rename", "unlink", "rm", "rmdir", "mkdir", "mkdtemp", "copyFile", "cp", "truncate", "ftruncate", "symlink", "link", "chmod", "fchmod", "chown", "fchown", "utimes", "futimes", "open"]);
// Closed audit list, NOT a sandbox. New native FS owners require review. These
// modules own Runner-private state/SQLite/artifacts/protocol files or existing
// run-owned verification/Git-worktree lifecycle, never native fs.* tool targets.
const privateOwners = new Set([
  // Reviewed 2026-11-12 (docs/runner-v2/filesystem-owner-review-2026-11-12-hm1.md): the AIBoard home store.
  // It creates <home> and the user data root when missing (0700), replaces <home>/config.json and
  // <home>/credentials.json through exclusive random temporaries and rename, and creates the home key
  // through FileStorageKeyProvider (unlinking it only in resetHomeCredentials when it is corrupt).
  // Targets are fixed names under AIBOARD_HOME or ~/.aiboard and the data root, never model-selected paths.
  "aiboard-home-store.ts",
  // Reviewed 2026-11-18 (docs/runner-v2/filesystem-owner-review-2026-11-18-cw3.md): CLI worker detection and the Test
  // button. It creates the empty lookup folder <state>/cli-workers/lookup and, per Test, <state>/cli-worker-tests/<16 hex>
  // with an empty work/ folder, writes the fixed result.schema.json beside work/, and removes that one Test folder after
  // a verified stop (kept after an unverified one). Every name is Runner-built; none is model- or caller-selected.
  "cli-worker-detection.ts",
  "artifact-store.ts", "bounded-output-spool.ts", "browser-tools.ts", "cli.ts", "command-evidence-identity.ts", // private GIT_INDEX_FILE snapshots + clean HEAD-tree stat-cache index under attested run root outside cwd; separate temp index per capture, never reads/writes owner index. CW6 (filesystem-owner-review-2026-11-18-cw6.md): the same private index for restoring a worktree to a captured tree after a CLI re-run; the worktree itself is written only by Git.
  "durable-process-store.ts",
  // Reviewed again 2026-11-17 (docs/runner-v2/filesystem-owner-review-2026-11-17-cw1.md): besides its envelope it now
  // replaces the fixed sibling cli-worker-configs.json (plain JSON, no secret) through the same exclusive 0600
  // temporary and rename, so a rolled-back Runner never meets a `cli` transport inside the envelope.
  "encrypted-provider-config-store.ts",
  // Reviewed again 2026-11-18 (docs/runner-v2/filesystem-owner-review-2026-11-18-cw3.md): a transient binding (CLI
  // worker checks and Tests) mkdirs <state>/transient-runs/<runId> for its run root, private record store, private
  // Job host and artifacts, and removes exactly that folder only after the binding's close proved every process stopped
  // (or after a construction that rolled back completely, which started nothing). It waits for the private Job host's
  // supervisors to exit first; a removal that still fails empties the folder's files (truncate) and names any it can't.
  "execution-host.ts", "execution-isolation-provider.ts",
  "final-verification-cleanup.ts", "final-verification-port-authority.ts", "final-verification-profile.ts",
  "git-baseline.ts", "git-bootstrap.ts", "git-preflight.ts",
  // Reviewed again 2026-12-03 (docs/runner-v2/filesystem-owner-review-2026-12-03-baseline-sync.md):
  // integration-manager.ts also writes its atomic baseline-sync journal under <state>/baseline-sync/<runSegment>.json
  // via exclusive temp + rename, and never touches the user project tree.
  "integration-manager.ts", "managed-process-record.ts",
  // Reviewed 2026-12-28 (docs/runner-v2/filesystem-owner-review-2026-12-28-linux-cgroup.md): writes only literal "1"
  // to /sys/fs/cgroup/.../aiboard-(workload|probe)-<hex>.scope/cgroup.kill after verifying unit name and kernel inode.
  "linux-cgroup-containment.mjs",
  "managed-process-supervisor.mjs", "managed-process.ts", "native-build-factory.ts", "native-process-backend.ts",
  "oci-execution-isolation-provider.ts", "owned-fence-lock.mjs", "permission-store.ts", "plugin-loader.ts",
  "portable-process-channel.ts", "portable-process-child.mjs", "portable-process-protocol.mjs", "portable-process-supervisor.mjs",
  "release-archive.ts", // fresh release bundle extraction under the managed install's versions staging directory.
  "runner-capability-contract.ts", "runner-internal-execution-context.ts", "runner-internal-process-kernel.ts",
  "sqlite-agent-session-store.ts", "sqlite-budget-ledger.ts", "sqlite-build-spec-store.ts", "sqlite-context-manifest-store.ts", "sqlite-event-store.ts",
  "sqlite-evidence-store.ts", "sqlite-project-memory.ts", "sqlite-scheduler-store.ts", "sqlite-tool-ledger.ts",
  // Reviewed again 2026-11-24 (docs/runner-v2/filesystem-owner-review-2026-11-24-dep-cache.md):
  // besides its verification/verifier worktree checkouts and metadata under state, verification-workspace.ts
  // now caches lockfile-keyed dependency trees at <state>/dep-cache/<sha256>/node_modules (rename + junction/symlink
  // into its own disposable checkout, and unlink of that link on cleanup). Never touches the user project tree.
  "streaming-session-store.ts", "verification-workspace.ts", "windows-process-semantic-probes.ts",
  // Reviewed again 2026-11-27 (docs/runner-v2/filesystem-owner-review-2026-11-27-worktree-reclamation.md):
  // besides its task worktree creation, workspace-owners ledger, and run-end cleanup under <state>/workspaces/<run>,
  // workspace-manager.ts now reclaims accepted/superseded task worktree directories mid-run (unlink/rm of top-level
  // node_modules and Windows junction fallback rm inside canonically verified non-symlink worktrees under workspaceRoot).
  // Never touches the user project tree.
  // Reviewed again 2026-12-03 (docs/runner-v2/filesystem-owner-review-2026-12-03-baseline-sync.md):
  // workspace-manager.ts also stages temporary migration/conflict-check patches under <state>/baseline-sync/
  // (exclusive wx, deleted in finally), writes audited CAS-verified conflict overrides to canonically verified
  // tracked non-symlink regular files inside newly allocated attempt worktrees, and copies verified non-symlink
  // untracked files into those Runner-owned attempt worktrees.
  "workspace-manager.ts",
  // Reviewed again 2026-11-18 (docs/runner-v2/filesystem-owner-review-2026-11-18-job-record-retention.md): besides its
  // records, folders and fence locks under the Job host's state directory, it now deletes a released record, its
  // folder and its leftover fence lock once the run's own stores recorded the release and its stop is re-proven.
  // Every target derives from a validated process id inside that directory; a link in place of a folder is refused.
  "windows-job-process-host.ts",
  // Reviewed 2026-11-16 (PR #221) and 2026-12-03 (docs/runner-v2/filesystem-owner-review-2026-12-03-baseline-sync.md):
  // renames a caller's own temporary over the caller's destination, retrying on Windows while another process holds the
  // destination open. Callers: windows-job-process-host.ts (Job host records) and integration-manager.ts (baseline-sync
  // journal under <state>/baseline-sync/). It creates, opens and removes nothing itself; never a tool target.
  "windows-file-replace.ts",
  // Reviewed 2026-10-31 (docs/runner-v2/filesystem-owner-review-2026-10-31.md). State and extension
  // home are refused at startup when they resolve into the project, lexically or through a link
  // (runner-start isInsideProject); remote-only nested state is deliberate and its owned roots are
  // protected from Remote tools. Ownership-hardening follow-ups are tracked in that review.
  "build-user-media.ts", // user-input media manifests/objects under state/user-input-media; verified-file and empty-folder retention cleanup there.
  "chat-agent-session.ts", // chat session records and exclusive temporary cleanup under state/chat-sessions.
  "copilot-runtime.ts", // pinned Copilot runtime: mkdir of its runtimes/copilot root, a random .staging-* folder renamed into the pin-named folder, and removal of only that staging folder.
  "credential-migration.ts", // credential journal, pointer and generations under state.
  "delivery-execution.ts", // removes only its own .aiboard-report-* residue in the run-owned verification workspace, canonically confined.
  "extension-management-service.ts", // upload staging under extension-home/uploads.
  "extension-mcp-launcher.ts", // MCP runtime launcher and exclusive per-server secret publication/sweep under extension home.
  "extension-mcp.ts", // MCP runtimes, OAuth/policy JSON under extension home; discovery run under state/builds.
  "extension-package-store.ts", // digest-addressed packages, staging and GC under extension home.
  "extension-registry.ts", // extension registry, generations and lock under extension home.
  "extension-run-bindings.ts", // per-run extension bindings and exclusive temporary cleanup under state/extension-bindings.
  "extension-sources.ts", // random Git scratch directory under extension-home/scratch.
  "launcher-instance.ts", // launcher identity, instance and control-key files under launcher state.
  "launcher.ts", // peer records and peer control keys under launcher state.
  "proven-snapshot-links.ts", // appends proof records to the Build run root under state.
  "remote-admission-store.ts", // parent directory of state/remote-admission.sqlite.
  "remote-audit-store.ts", // parent directory of state/remote-audit.sqlite.
  "remote-device-store.ts", // Remote device identity, session, owner record and keys under device state.
  "remote-principal.ts", // parent directories of principal and device-policy databases under state/device state.
  "remote-service.ts", // state/remote-status.json.
  "runner-start.ts", // creates the configured state directory and state/artifacts after the overlap check.
  "self-update.ts", // managed install (versions, bin, staging, lock); on uninstall removes only its own marked profile block and fish file.
  "storage-key.ts", // state/storage-key via exclusive temp plus hard link.
  "toolbench-session.ts", // ToolBench session snapshots/manifests/transcripts and exclusive temporary cleanup under state/toolbench.
  // Reviewed 2026-11-13 (docs/runner-v2/filesystem-owner-review-2026-11-13-vf7b.md): the Playwright CLI shims under
  // state/pw/bin and the owner state folders state/pw/r-<hex>/t-<hex> (plus a POSIX <tmp>/aib-<hex> socket folder),
  // all derived from Runner ids, never model-selected.
  "playwright-cli.ts",
  // Reviewed 2026-11-18 (docs/runner-v2/filesystem-owner-review-2026-11-18-cw5.md): a CLI worker session's folder
  // state/cli-workers/<run>/<session> from Runner ids, holding the result schema, Codex's -o file (removed before each
  // launch) and the Runner's exclusive (wx) digested result record of each CLI run. CW6 (…-2026-11-18-cw6.md): plus
  // fix-round.json (the attempt's pending fix round) and reruns-pending.json (the tree the CLI left, while its re-runs
  // run), in the same folder.
  "cli-worker-runtime.ts",
  // Reviewed 2026-11-20 (PR #254, docs/runner-v2/codex-windows-job-escape-2026-11-18.md §7): the per-owner process marks
  // of one run, only under <run>/process-marks/ (Windows only). Each mark file <32 hex of sha256(session)>.json is written
  // to an exclusive (wx) temporary and renamed into place; each sweep's report is appended to the fixed sweeps.jsonl in
  // that folder. Every name is Runner-built; it never writes the project tree and is never a tool target.
  "process-escape-marks.ts",
  // Reviewed 2026-11-25 (docs/runner-v2/filesystem-owner-review-2026-11-25-workspace-storage.md): the per-user workspace
  // store under <userDataRoot>/workspace-store (or <stateDirectory>/workspace-store fallback, only when verified outside
  // the user project via prepareUserDirectory / assertExternalState; disabled when nested). Holds chats, benchmark history,
  // model stats, provider artifacts, and an exclusive .workspace-store.lock. Every write uses an exclusive (wx, 0600)
  // temporary + rename with canonical realpath confinement, symlink refusal, closed-allowlist discussion file names, and
  // validated single-segment IDs (rejecting Windows reserved names, wildcards, trailing dots, and oversized encoded names).
  "workspace-storage-store.ts",
]);
// Read-handle-only owners: exact reviewed mutation-capable import per module.
// Async open owners keep ["open"]; the sync report reader keeps ["openSync"].
// test-report-readers.ts reads confined verification reports through one
// openSync(canonicalFile, "r") descriptor with canonical parent/leaf checks
// before open and descriptor-bound bounded revalidation after; the checkout
// root is already the read boundary, never a mutation target. No generic
// privateOwner entry: any other import or write/mkdir/rm/rename API fails.
const readHandleOwners = new Map<string, readonly string[]>([
  ["artifact-reachability.ts", ["open"]],
  ["mcp-executable-digest.ts", ["open"]],
  ["remote-artifact-transfer.ts", ["open"]], // opens the artifact source with "r" for streaming.
  ["remote-connector.ts", ["open"]], // opens the artifact index with "r" for reading.
  ["repository-intelligence.ts", ["open"]],
  ["test-report-readers.ts", ["openSync"]],
  ["windows-birth-inspection.mjs", ["openSync"]],
  ["windows-birth/session.mjs", ["openSync"]],
]);
function assertReadOnlyOpenSync(ast: ts.SourceFile, name: string): void {
  const openCalls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (mutationNames.has(callee.replace(/Sync$/, ""))) {
        assert.equal(callee, "openSync", `${name} must not invoke mutation API ${callee}`);
        openCalls.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(openCalls.length, 1, `${name} must invoke openSync exactly once`);
  const flag = openCalls[0]!.arguments[1];
  assert.ok(flag !== undefined && ts.isStringLiteral(flag) && flag.text === "r", `${name} must open with literal "r"`);
}
function sourceFiles(directory: string, prefix = ""): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sourceFiles(join(directory, entry.name), name);
    return entry.isFile() && /\.(ts|mjs|js)$/.test(entry.name) ? [name] : [];
  });
}
test("native filesystem mutation-capable imports have a closed reviewed ownership boundary", () => {
  const found: string[] = [];
  for (const name of sourceFiles(source)) {
    const text = fs.readFileSync(join(source, name), "utf8");
    const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    for (const node of ast.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !/^node:fs(?:\/promises)?$/.test(node.moduleSpecifier.text)) continue;
      const clause = node.importClause; const bindings = clause?.namedBindings;
      const imports = clause?.name ? ["*"] : [];
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) imports.push("*");
        else for (const item of bindings.elements) { const api = (item.propertyName ?? item.name).text;
          if (mutationNames.has(api.replace(/Sync$/, ""))) imports.push(api); }
      }
      if (imports.length === 0) continue;
      found.push(name);
      if (readHandleOwners.has(name)) {
        assert.deepEqual(imports, [...readHandleOwners.get(name)!], `${name} is inspected only for read handles`);
        if (name === "test-report-readers.ts" || name === "windows-birth-inspection.mjs" || name === "windows-birth/session.mjs") assertReadOnlyOpenSync(ast, name);
      }
      else assert.ok(name === "filesystem-mutation-fence.ts" || privateOwners.has(name), `Unreviewed native filesystem owner: ${name} (${imports})`);
    }
  }
  assert.ok(found.includes("filesystem-mutation-fence.ts"));
  assert.equal(found.includes("filesystem-tools.ts"), false, "Model-selected mutations may not regain raw fs APIs");
});

test("all four native mutations and bootstrap content route through the trusted seam", () => {
  const tools = fs.readFileSync(join(source, "filesystem-tools.ts"), "utf8");
  for (const operation of ["fencedWrite", "fencedPatch", "fencedMove", "fencedDelete"]) assert.match(tools, new RegExp(`${operation}\\(context,`));
  const baseline = fs.readFileSync(join(source, "git-baseline.ts"), "utf8");
  assert.match(baseline, /fencedWrite\(/); assert.doesNotMatch(baseline, /\b(?:appendFile|writeFile)\s*\(/);
});
