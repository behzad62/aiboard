import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const WORKSPACE_DISCUSSION_FILE_PATHS = [
  "discussion.json",
  "messages.json",
  "final-result.json",
  "attachments.json",
  "build/files.json",
  "build/checkpoint.json",
  "build/context-blobs.json",
] as const;

export type WorkspaceDiscussionRelativePath = (typeof WORKSPACE_DISCUSSION_FILE_PATHS)[number];

const ALLOWED_DISCUSSION_PATHS = new Set<string>(WORKSPACE_DISCUSSION_FILE_PATHS);
const PROVIDER_ARTIFACT_REF_PREFIX = "provider-artifact:";
const TRANSIENT_WINDOWS_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_ENCODED_ID_LENGTH = 180;
const WINDOWS_RETRY_DEADLINE_MS = 2_000;
const LOCK_ACQUIRE_DEADLINE_MS = 2_500;
const STALE_LOCK_MS = 15_000;

export class WorkspaceStorageError extends Error {
  constructor(
    readonly code: "invalid_storage_key" | "unsafe_storage_path" | "storage_busy",
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "WorkspaceStorageError";
  }
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isInsideRoot(root: string, target: string): boolean {
  const normalizedRoot = process.platform === "win32" || process.platform === "darwin" ? root.toLowerCase() : root;
  const normalizedTarget = process.platform === "win32" || process.platform === "darwin" ? target.toLowerCase() : target;
  const rel = relative(normalizedRoot, normalizedTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function validateWorkspaceStorageId(raw: string, label: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid ${label}.`);
  }
  if (raw.trim() !== raw || raw === "." || raw === ".." || /^\.+$/.test(raw) || raw.endsWith(".")) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid ${label}.`);
  }
  if (/[\x00-\x1f\x7f/\\*]/.test(raw)) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid ${label}.`);
  }
  if (WINDOWS_RESERVED_NAME.test(raw)) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid ${label}.`);
  }
  const encoded = encodeURIComponent(raw);
  if (
    !encoded ||
    encoded.length > MAX_ENCODED_ID_LENGTH ||
    encoded === "." ||
    encoded === ".." ||
    encoded.endsWith(".") ||
    encoded.includes("/") ||
    encoded.includes("\\") ||
    encoded.includes("*") ||
    WINDOWS_RESERVED_NAME.test(encoded)
  ) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid ${label}.`);
  }
  return encoded;
}

export function validateWorkspaceDiscussionPath(raw: string): WorkspaceDiscussionRelativePath {
  if (typeof raw !== "string" || !ALLOWED_DISCUSSION_PATHS.has(raw)) {
    const preview = typeof raw === "string" ? raw.slice(0, 80) : String(raw).slice(0, 80);
    throw new WorkspaceStorageError("invalid_storage_key", 400, `Invalid discussion file path: ${preview}`);
  }
  return raw as WorkspaceDiscussionRelativePath;
}

function confinedJoin(root: string, ...segments: string[]): string {
  const normalizedRoot = resolve(root);
  const target = resolve(normalizedRoot, ...segments);
  if (!isInsideRoot(normalizedRoot, target)) {
    throw new WorkspaceStorageError("invalid_storage_key", 400, "Storage target escapes workspace store root.");
  }
  return target;
}

async function retryWindowsTransient<T>(op: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") return op();
  const deadline = Date.now() + WINDOWS_RETRY_DEADLINE_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      const code = errnoCode(error);
      if (code && TRANSIENT_WINDOWS_ERRORS.has(code) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, Math.min(25 * (attempt + 1), 150)));
        continue;
      }
      throw error;
    }
  }
}

async function assertNotSymlinkIfPresent(pathToCheck: string): Promise<boolean> {
  try {
    const info = await lstat(pathToCheck);
    if (info.isSymbolicLink()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage refuses symbolic links.");
    }
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function ensureSafeRootDirectory(rootDirectory: string, createIfMissing: boolean): Promise<string | null> {
  let exists = false;
  try {
    const info = await lstat(rootDirectory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage root must be a real directory.");
    }
    if (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage root must be owned by the current user and private.");
    }
    exists = true;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
  if (!exists) {
    if (!createIfMissing) return null;
    await mkdir(rootDirectory, { recursive: true, mode: 0o700 });
    const info = await lstat(rootDirectory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage root must be a real directory.");
    }
  }
  return realpath(rootDirectory);
}

async function assertConfinedExistingPath(
  rootDirectory: string,
  segments: readonly string[],
  options: { expectDirectory?: boolean; createParents?: boolean } = {}
): Promise<{ realRoot: string; target: string } | null> {
  const realRoot = await ensureSafeRootDirectory(rootDirectory, Boolean(options.createParents));
  if (!realRoot) return null;

  let current = realRoot;
  const parentSegments = segments.slice(0, -1);
  for (const segment of parentSegments) {
    const next = confinedJoin(current, segment);
    const exists = await assertNotSymlinkIfPresent(next);
    if (!exists) {
      if (!options.createParents) return null;
      await mkdir(next, { mode: 0o700 });
    }
    const info = await lstat(next);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage refuses non-directory or linked path segments.");
    }
    const realNext = await realpath(next);
    if (!isInsideRoot(realRoot, realNext)) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage path escapes canonical root.");
    }
    current = realNext;
  }

  const leaf = confinedJoin(current, segments[segments.length - 1]!);
  const leafExists = await assertNotSymlinkIfPresent(leaf);
  if (leafExists) {
    const info = await lstat(leaf);
    if (options.expectDirectory && !info.isDirectory()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage expected a directory.");
    }
    if (!options.expectDirectory && info.isDirectory()) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage expected a file.");
    }
    const realLeaf = await realpath(leaf);
    if (!isInsideRoot(realRoot, realLeaf)) {
      throw new WorkspaceStorageError("unsafe_storage_path", 400, "Workspace storage leaf escapes canonical root.");
    }
  }
  return { realRoot, target: leaf };
}

async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const parent = dirname(filePath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, content, { flag: "wx", mode: 0o600 });
    await retryWindowsTransient(() => rename(tempPath, filePath));
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function unlinkIfPresent(filePath: string): Promise<boolean> {
  try {
    await retryWindowsTransient(() => unlink(filePath));
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    const text = await readFile(filePath, "utf8");
    return text.trim() ? text : null;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function readBytesIfPresent(filePath: string): Promise<Uint8Array | null> {
  try {
    const buf = await readFile(filePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function benchmarkRunIdFromFileName(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  try {
    return decodeURIComponent(fileName.slice(0, -".json".length));
  } catch {
    return null;
  }
}

/**
 * Runner-owned per-user workspace store (`<userDataRoot>/workspace-store`,
 * falling back to `<stateDirectory>/workspace-store` when userDataRoot is
 * unavailable or inside the project). Holds browser chats/panels/debates,
 * benchmark history, global model stats, and provider artifacts in the same
 * layout as the legacy local-folder store, without browser File System Access
 * permission prompts.
 */
export class WorkspaceStorageStore {
  readonly rootDirectory: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(rootDirectory: string) {
    this.rootDirectory = resolve(rootDirectory);
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(
      () => this.withProcessLock(op),
      () => this.withProcessLock(op)
    );
    this.writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async withProcessLock<T>(op: () => Promise<T>): Promise<T> {
    const realRoot = await ensureSafeRootDirectory(this.rootDirectory, true);
    // An exclusive-create sentinel (wx), not a POSIX owned-fence record lock.
    const workspaceStoreSentinelPath = join(realRoot!, ".workspace-store.lock");
    const deadline = Date.now() + LOCK_ACQUIRE_DEADLINE_MS;
    for (;;) {
      try {
        await writeFile(workspaceStoreSentinelPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") throw error;
        try {
          const info = await stat(workspaceStoreSentinelPath);
          if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
            await unlink(workspaceStoreSentinelPath).catch(() => undefined);
            continue;
          }
        } catch (statError) {
          if (errnoCode(statError) === "ENOENT") continue;
        }
        if (Date.now() >= deadline) {
          throw new WorkspaceStorageError("storage_busy", 409, "Another AI Board Runner is saving workspace data; try again.");
        }
        await new Promise((done) => setTimeout(done, 25));
      }
    }
    try {
      return await op();
    } finally {
      await unlink(workspaceStoreSentinelPath).catch(() => undefined);
    }
  }

  info(): { root: string; available: true } {
    return { root: this.rootDirectory, available: true };
  }

  async loadStore(): Promise<string | null> {
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["store.json"]);
    if (!resolved) return null;
    return readTextIfPresent(resolved.target);
  }

  async saveStore(blob: string): Promise<void> {
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(this.rootDirectory, ["store.json"], { createParents: true });
      await atomicWriteFile(resolved!.target, blob);
    });
  }

  async listDiscussionIds(): Promise<string[]> {
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["discussions"], { expectDirectory: true });
    if (!resolved) return [];
    let entries;
    try {
      entries = await readdir(resolved.target, { withFileTypes: true });
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return [];
      throw error;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        ids.push(decodeURIComponent(entry.name));
      } catch {
        ids.push(entry.name);
      }
    }
    return ids.sort();
  }

  async loadDiscussionFile(discussionId: string, relativePath: string): Promise<string | null> {
    const encodedId = validateWorkspaceStorageId(discussionId, "discussionId");
    const safeRel = validateWorkspaceDiscussionPath(relativePath);
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["discussions", encodedId, ...safeRel.split("/")]);
    if (!resolved) return null;
    return readTextIfPresent(resolved.target);
  }

  async saveDiscussionFile(discussionId: string, relativePath: string, blob: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(discussionId, "discussionId");
    const safeRel = validateWorkspaceDiscussionPath(relativePath);
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(
        this.rootDirectory,
        ["discussions", encodedId, ...safeRel.split("/")],
        { createParents: true }
      );
      await atomicWriteFile(resolved!.target, blob);
      await this.writeDiscussionIndexUnlocked();
    });
  }

  async deleteDiscussionFile(discussionId: string, relativePath: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(discussionId, "discussionId");
    const safeRel = validateWorkspaceDiscussionPath(relativePath);
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(this.rootDirectory, ["discussions", encodedId, ...safeRel.split("/")]);
      if (!resolved) return;
      const removed = await unlinkIfPresent(resolved.target);
      if (removed) await this.writeDiscussionIndexUnlocked();
    });
  }

  async deleteDiscussion(discussionId: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(discussionId, "discussionId");
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(this.rootDirectory, ["discussions", encodedId], { expectDirectory: true });
      if (!resolved) return;
      const existed = await assertNotSymlinkIfPresent(resolved.target);
      if (!existed) return;
      await rm(resolved.target, {
        recursive: true,
        force: true,
        maxRetries: process.platform === "win32" ? 8 : 0,
        retryDelay: 50,
      });
      await this.writeDiscussionIndexUnlocked();
    });
  }

  async listBenchmarkRunIds(): Promise<string[]> {
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["benchmarks", "runs"], { expectDirectory: true });
    if (!resolved) return [];
    let entries;
    try {
      entries = await readdir(resolved.target, { withFileTypes: true });
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return [];
      throw error;
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const runId = benchmarkRunIdFromFileName(entry.name);
      if (runId) ids.push(runId);
    }
    return ids.sort();
  }

  async loadBenchmarkRun(runId: string): Promise<string | null> {
    const encodedId = validateWorkspaceStorageId(runId, "runId");
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["benchmarks", "runs", `${encodedId}.json`]);
    if (!resolved) return null;
    return readTextIfPresent(resolved.target);
  }

  async saveBenchmarkRun(runId: string, blob: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(runId, "runId");
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(
        this.rootDirectory,
        ["benchmarks", "runs", `${encodedId}.json`],
        { createParents: true }
      );
      await atomicWriteFile(resolved!.target, blob);
      await this.writeBenchmarkIndexUnlocked();
    });
  }

  async deleteBenchmarkRun(runId: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(runId, "runId");
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(this.rootDirectory, ["benchmarks", "runs", `${encodedId}.json`]);
      if (!resolved) return;
      const removed = await unlinkIfPresent(resolved.target);
      if (removed) await this.writeBenchmarkIndexUnlocked();
    });
  }

  async saveProviderArtifact(id: string, bytes: Uint8Array): Promise<string> {
    const encodedId = validateWorkspaceStorageId(id, "artifactId");
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(
        this.rootDirectory,
        ["provider-artifacts", `${encodedId}.bin`],
        { createParents: true }
      );
      await atomicWriteFile(resolved!.target, bytes);
    });
    return `${PROVIDER_ARTIFACT_REF_PREFIX}${encodedId}`;
  }

  async loadProviderArtifact(id: string): Promise<Uint8Array | null> {
    const encodedId = validateWorkspaceStorageId(id, "artifactId");
    const resolved = await assertConfinedExistingPath(this.rootDirectory, ["provider-artifacts", `${encodedId}.bin`]);
    if (!resolved) return null;
    return readBytesIfPresent(resolved.target);
  }

  async deleteProviderArtifact(id: string): Promise<void> {
    const encodedId = validateWorkspaceStorageId(id, "artifactId");
    await this.serialize(async () => {
      const resolved = await assertConfinedExistingPath(this.rootDirectory, ["provider-artifacts", `${encodedId}.bin`]);
      if (!resolved) return;
      await unlinkIfPresent(resolved.target);
    });
  }

  private async writeDiscussionIndexUnlocked(): Promise<void> {
    const discussionIds = await this.listDiscussionIds();
    const resolved = await assertConfinedExistingPath(
      this.rootDirectory,
      ["discussions", "index.json"],
      { createParents: true }
    );
    const payload = JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        discussions: discussionIds.map((id) => ({
          id,
          folder: encodeURIComponent(id),
        })),
      },
      null,
      2
    );
    await atomicWriteFile(resolved!.target, payload);
  }

  private async writeBenchmarkIndexUnlocked(): Promise<void> {
    const runIds = await this.listBenchmarkRunIds();
    const resolved = await assertConfinedExistingPath(
      this.rootDirectory,
      ["benchmarks", "index.json"],
      { createParents: true }
    );
    const payload = JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        runs: runIds.map((id) => ({
          id,
          file: `runs/${encodeURIComponent(id)}.json`,
        })),
      },
      null,
      2
    );
    await atomicWriteFile(resolved!.target, payload);
  }
}
