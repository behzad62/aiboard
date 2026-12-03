# Filesystem Owner Review — Sync Build with Main (`2026-12-03`)

## Scope
Owner-authorized paused-run baseline reconciliation (`Sync Build with Main`):
- `runner-v2/src/baseline-sync.ts`: **zero `node:fs` / `node:fs/promises` / `node:child_process` imports** (delegates all filesystem and Git mutations strictly to audited private owners `integration-manager.ts` and `workspace-manager.ts`).
- `runner-v2/src/integration-manager.ts` (existing `privateOwners` member):
  - **APIs used:** `mkdir`, `writeFile` (`flag: "wx"`), `readFile`, `rm`, plus `replaceFileWhenFree` (`windows-file-replace.ts`) for Windows-safe atomic replacement.
  - **New target:** `<state>/baseline-sync/<runSegment>.json` (and exclusive sibling `<runSegment>.json.<uuid>.tmp`), confined via `isStrictlyInside(syncRoot, target, false)` (rejects `..`, cross-drive absolute `relative()` results on Windows, and root equality).
  - **Git mutations:** strictly confined to the run's integration worktree under `<state>/integration/<runSegment>` (`merge --ff-only` after clean-tree + HEAD CAS + 3 ancestry proofs; `reset --hard` only during verified crash rollback back to a proven ancestor). Never writes to the user's project working tree.
- `runner-v2/src/workspace-manager.ts` (existing `privateOwners` member):
  - **APIs used:** `lstat`, `mkdir`, `readFile`, `realpath`, `rm`, `writeFile` (`flag: "wx"`) (all already imported).
  - **New targets:**
    1. Temporary migration / conflict-check patch files `<state>/baseline-sync/(migrate|conflict-check)-<safeWorkspaceId>-<uuid>.patch` created exclusively (`flag: "wx"`), confined via `isStrictlyInside(patchDir, patchFile, false)`, and unlinked in `finally`.
    2. Owner-supplied conflict resolution overrides (`resolvedFileOverrides`) written strictly to tracked, canonically verified non-symlink regular files inside the newly allocated staged attempt worktree (`destRoot`) **only** after verifying: repo-relative POSIX path safety (no `..`, no `.git`, no symlinks along any prefix), exact source-blob SHA-256 CAS, exact target-blob SHA-256 CAS, exact resolved-content SHA-256, absence of Git conflict markers, and proof that single-file `git apply --3way` actually conflicts on that path (anti-bypass); post-write SHA-256 and final post-migration SHA-256 are re-verified.
    3. Pure untracked files copied read-only from an existing task worktree into a newly allocated Runner-owned attempt worktree under `<state>/workspaces/<runSegment>/...` (refusing any pre-existing directory or branch), with symlink refusal, segment-by-segment canonical `realpath` prefix verification inside `destRoot` **before** any `mkdir`, collision refusal (`flag: "wx"`), and post-write SHA-256 verification.
    4. `rollbackStagedMigrationWorkspace` verifies `isStrictlyInside(this.workspaceRoot, targetPath, false)` (refusing `workspaceRoot` itself and cross-drive escapes), verifies canonical `realpath(this.workspaceRoot)` and `realpath(dirname(targetPath))`, refuses symlinks, and deletes `input.branch` only when it matches `refs/heads/aiboard/${this.runSegment}/tasks/...` and its tip still equals `expectedBaselineRevision`.
  - Never mutates the original source task worktree or the user's project working tree.

## Evidence
- `runner-v2/test/filesystem-mutation-routing.test.ts` passes with `baseline-sync.ts` excluded from `privateOwners`.
- `runner-v2/test/baseline-sync.test.ts` proves happy-path migration, CAS/conflict/symlink/handoff/HTTP-409/quarantine/pump refusals, crash recovery across `preparing`/`prepared`/`git_advancing`/`scheduler_committing` phases, and rollback-failure journal retention.
