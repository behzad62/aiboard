# Filesystem Owner Review: `workspace-storage-store.ts` (2026-11-25)

## Scope

- **Module:** `runner-v2/src/workspace-storage-store.ts`
- **Owner category:** `privateOwners` in `runner-v2/test/filesystem-mutation-routing.test.ts`
- **Purpose:** Persist per-user browser workspace state (chat/panel/debate discussions, benchmark runs, global model stats, and provider artifacts) inside the Runner's per-user data root (`<userDataRoot>/workspace-store`, or `<stateDirectory>/workspace-store` fallback when `<userDataRoot>` is unavailable or inside the project), replacing the browser File System Access local-folder picker.

## Mutation-capable APIs imported

From `node:fs/promises`:
- `mkdir` — creates parent directories (`0o700`) under the verified canonical `rootDirectory` only.
- `writeFile` — writes exclusive random temporary files (`flag: "wx"`, `mode: 0o600`) adjacent to the confined destination, plus `.workspace-store.lock` (`flag: "wx"`, `mode: 0o600`) for cross-process serialization.
- `rename` — atomically replaces the confined target file (with Windows-only transient `EPERM`/`EBUSY`/`EACCES` retry up to 2 s).
- `unlink` — removes temporary files, `.workspace-store.lock`, and deletes a specific confined discussion file, benchmark run file, or provider artifact file (with Windows-only transient retry).
- `rm` — recursively deletes one confined `discussions/<encodedId>` directory when the user deletes a discussion (verified non-symlink, with Windows `maxRetries`).

## Target confinement & validation

1. **Root location & external-to-project check (`runner-start.ts`):**
   - Primary root: `workspaceStorageDirectory(location)` (`<userDataRoot>/workspace-store`, e.g. `%LOCALAPPDATA%\AIBoard\workspace-store` on Windows), prepared via `prepareUserDirectory(options.projectPath, candidate, undefined, { allowNestedRunnerState: false })` (enforcing `assertWindowsStatePath`, `canonicalFuturePath`, `assertExternalState`, `0o700` privacy, and uid ownership).
   - Fallback root: `<stateDirectory>/workspace-store` only when `!remoteOnly` and `!isInsideProject(options.projectPath, options.stateDirectory)`, verified via `canonicalFuturePath` + `assertExternalState`.
   - If neither location is strictly outside `options.projectPath` (e.g., `remoteOnly` nested state), `workspaceStorage` is left `undefined` (fail-closed; `/v2/storage/*` returns 404).
   - Both `<userDataRoot>` (`aiboard_data`) and `<stateDirectory>` (`runner_state`) are protected by `resolveProtectedLocations` from Remote and local-MCP tools.
2. **Canonical confinement & symlink refusal (`workspace-storage-store.ts`):**
   - `ensureSafeRootDirectory` and `assertConfinedExistingPath` check `lstat` on `rootDirectory`, every intermediate directory, and every target leaf (refusing symbolic links / junctions with `400 unsafe_storage_path`) and verify `realpath` stays strictly inside `realpath(rootDirectory)`.
3. **Caller-supplied identifiers:**
   - `discussionId`, `runId`, `artifactId`: validated by `validateWorkspaceStorageId` (non-empty, ≤200 chars, no leading/trailing whitespace, no `.`/`..`/dot-only/trailing-dot, no control chars, path separators, or `*`, no Windows reserved device names `CON`/`PRN`/`AUX`/`NUL`/`COM1`–`COM9`/`LPT1`–`LPT9`/`CONIN$`/`CONOUT$`, and `encodeURIComponent(id).length <= 180`).
   - `relativePath` (discussion files): restricted to the exact 7-entry closed allowlist `WORKSPACE_DISCUSSION_FILE_PATHS`.
4. **Never a model tool target:** Only reachable via authenticated `/v2/storage/...` control-server endpoints with the Runner bearer/session token.

## Verification

- `npx tsx --test --test-concurrency=1 runner-v2/test/workspace-storage-store.test.ts`
- `npx tsx --test --test-concurrency=1 runner-v2/test/filesystem-mutation-routing.test.ts`
- `npm run typecheck:runner-v2`
- Independent security review completed on 2026-11-25; all High, Medium, and Low findings addressed.
