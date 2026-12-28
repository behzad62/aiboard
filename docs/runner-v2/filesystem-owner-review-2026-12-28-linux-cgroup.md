# Filesystem Owner Review: `linux-cgroup-containment.mjs` (2026-12-28)

## Module

`runner-v2/src/linux-cgroup-containment.mjs`

## Mutation-capable `node:fs` imports

- `writeFileSync`

## Targets and call sites

- `signalLinuxCgroup()` writes the literal string `"1"` to `<cgroupDir>/cgroup.kill`.
- `<cgroupDir>` is derived from `resolveLinuxCgroupDirectory(cgroupPath)`, which requires:
  - absolute path strictly under `/sys/fs/cgroup/` with no NUL, backslash, whitespace, `.` or `..` segments;
  - `assertCgroupMatchesUnit(cgroupPath, unitName)` restricts managed units to `/^aiboard-(?:workload|probe)-[a-f0-9]{16,32}$/` and basename `<unitName>.scope`.
- Immediately before writing `"1"`, `statSync(dir, { bigint: true })` re-verifies that `<cgroupDir>` is a directory and its kernel inode (`ino`) matches `expectedIno` so a recycled cgroup path is rejected fail-closed.
- No files, directories, or symlinks are created, renamed, chmod'd, or deleted. No project or model-selected paths are ever touched.

## Evidence

- Verified by `runner-v2/test/filesystem-mutation-routing.test.ts` and `runner-v2/test/linux-cgroup-process-backend.test.ts`.
