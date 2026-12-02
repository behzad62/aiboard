# Filesystem Owner Review — Mid-Run Task Worktree Reclamation (`workspace-manager.ts`)

Date: 2026-11-27

## Module Reviewed
- `runner-v2/src/workspace-manager.ts` (already listed in `privateOwners` in `runner-v2/test/filesystem-mutation-routing.test.ts`)

## Added Mutation-Capable `node:fs/promises` APIs
- `unlink` — removes only a symlink/junction at `<workspacePath>/node_modules` inside a canonically verified owned task worktree before `git worktree remove --force`. Never follows symlinks or junctions.
- `rm` — removes:
  1. A canonically verified non-symlink `<workspacePath>/node_modules` directory inside an already-verified owned task worktree (preventing large dependency trees from hitting Git's 30 s subprocess timeout or Windows junction `Directory not empty` errors).
  2. The canonically verified non-symlink `<workspacePath>` directory only when `git worktree remove --force` fails with `failed to delete.*directory not empty` (matching `verification-workspace.ts` Windows junction-tree fallback), followed by `git worktree prune --expire now`.

## Targets & Confinement
- Root: `<stateDirectory>/workspaces/<runSegment>/<workspaceSegment>`, where `<stateDirectory>` is the Runner-private state directory (refused at startup if inside the user's project) and `<workspaceSegment>` matches `/^[a-z0-9-]+-[0-9a-f]{10}$/` derived from `refs/heads/aiboard/<runSegment>/tasks/<workspaceSegment>`.
- Pre-removal guards (`assertCanonicalOwnedWorktreePath` + `assertOwnedWorkspace` + `classifyOwnedWorktreeAssociations === "exact"` + `merge-base --is-ancestor` + `workspaceOwners` run/task ownership):
  - Rejects symlinks/junctions in place of `<workspacePath>`.
  - Confirms `realpath(dirname(workspacePath)) === realpath(workspaceRoot)` and `realpath(workspacePath) === resolve(realpath(workspaceRoot), workspaceSegment)`.
  - Confirms `<workspacePath>/node_modules` resolves canonically inside `<workspacePath>` before recursive `rm`.
  - Never touches paths in `retainPaths`, tasks in `protectedTaskIds` (unproven worker stops, live assignment claims, running/assigned tasks), or the user's project tree.
  - Preserves every task branch ref (`refs/heads/aiboard/<runSegment>/tasks/<segment>`) and T4 exclusive ownership record (`active: false`) until run-end `cleanup()`.

## Verification Evidence
- `npx tsx --test --test-concurrency=1 runner-v2/test/workspace-manager.test.ts runner-v2/test/filesystem-mutation-routing.test.ts`
- `npm run typecheck:runner-v2`
- `npx tsx scripts/release/test-bundle-closure.mts`
