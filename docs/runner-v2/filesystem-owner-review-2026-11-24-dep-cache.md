# Filesystem Owner Review — Verifier Dependency Cache (`verification-workspace.ts`)

Date: 2026-11-24

## Module Reviewed
- `runner-v2/src/verification-workspace.ts` (already listed in `privateOwners` in `runner-v2/test/filesystem-mutation-routing.test.ts`)

## Added Mutation-Capable `node:fs/promises` APIs
- `symlink` — links `<stateDirectory>/dep-cache/<64-hex>/node_modules` into `<workspacePath>/node_modules` (`"junction"` on Windows, `"dir"` on POSIX).
- `unlink` — removes only the `<workspacePath>/node_modules` symlink/junction before `git worktree remove --force` in `cleanup()`.
- Existing `mkdir` / `rename` / `rm` — creates `<stateDirectory>/dep-cache/<64-hex>`, moves a newly provisioned `<workspacePath>/node_modules` into `<stateDirectory>/dep-cache/<64-hex>/node_modules` (and rolls back on link failure).

## Targets & Confinement
- Cache root: `<stateDirectory>/dep-cache/<sha256>/node_modules`, where `<stateDirectory>` is the Runner-private state directory (refused at startup if inside the user's project) and `<sha256>` is a validated 64-hex SHA-256 of `(manager, nodeVersion, platform, arch, package.json, lockfile)`.
- Workspace link target: `<workspacePath>/node_modules`, strictly inside the Runner-owned disposable verification/verifier worktree (`verification-workspaces` / `verifier-workspaces`).
- Never model-selected, never caller-chosen arbitrary paths, never touches the user's project tree.
- Projects declaring `workspaces` or relative `file:`/`link:`/`portal:`/`workspace:` dependencies skip caching automatically.
- `<stateDirectory>/dep-cache` is excluded from artifact GC scanning in `runner-v2/src/artifact-reachability.ts`.

## Verification Evidence
- `npx tsx --test --test-concurrency=1 runner-v2/test/verification-workspace.test.ts runner-v2/test/filesystem-mutation-routing.test.ts`
- `npm run typecheck:runner-v2`
- `npx tsx scripts/release/test-bundle-closure.mts`
