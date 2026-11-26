# Filesystem Owner Review — `command-evidence-identity.ts` Private Stat-Cache Index (2026-11-22)

## Module
- `runner-v2/src/command-evidence-identity.ts` (already in `privateOwners` in `runner-v2/test/filesystem-mutation-routing.test.ts`)

## Added Mutation-Capable `node:fs/promises` APIs
- `copyFile`
- `rename`
- `utimes`
(alongside existing `mkdtemp`, `mkdir`, `rm`; plus read-only `lstat`, `readFile`, `realpath`)

## Targets & Confinement Evidence
- All writes remain strictly inside the caller-supplied attested private `indexRoot` verified outside `realpath(cwd)` via `relative(realCwd, root)` containment checks (`lines 36-41`).
- Never reads or writes the owner's `.git/index` or any path inside the user's project checkout.
- `cachedIndexPath` is derived strictly under `root` as `stat-cache-<sha256(realCwd\0headTree)[0..24]>.index`.
- Cache files are written only when `treeId === headTree` (cryptographically guaranteed to match `git read-tree HEAD` with zero untracked files), staged inside the capture's `mkdtemp` directory, timestamp-floored via `lstat(..., { bigint: true })` + whole-second `utimes` (so `copied.mtime <= original.mtime`, keeping Git's native racy-git check intact across sub-millisecond rounding), and atomically moved into `root` via `rename`.
- On any warm-cache failure, `tempIndexPath` is unlinked before falling back to cold `git read-tree HEAD`.
