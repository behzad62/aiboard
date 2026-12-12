import { createReadStream } from "node:fs";
import { access, lstat, open, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabaseLocation } from "./windows-path-limits.mjs";

import {
  ArtifactNotFoundError,
  type ArtifactStore,
} from "./artifact-store.js";

const HASH_PATTERN = /[a-f0-9]{64}/g;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "binary");
const DEFAULT_MAX_FILES = 250_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// Project checkouts, Git stat-cache baselines, and raw child-process job logs hold no Runner
// artifact references. The verification checkouts were scanned too, and npm workspace links in
// their node_modules failed every startup cleanup (tunnel run).
const EXCLUDED_ROOTS = new Set([
  "artifacts",
  "dep-cache",
  "git-baselines",
  "integration",
  "managed-processes-job-host",
  "workspaces",
  "verification-workspaces",
  "verifier-workspaces",
]);
const NON_LIVE_SESSION_TABLES = new Set([
  "agent_artifact_cleanup",
  "agent_compacted_checkpoint_idempotency",
]);

export interface ArtifactReachabilityGuardOptions {
  maxFiles?: number;
  maxBytes?: number;
}

/**
 * Builds a conservative global artifact-reference index only while the Runner
 * manager has made all artifact-writing activity quiescent.
 */
export class ArtifactReachabilityGuard {
  private readonly stateDirectory: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private quiescent = false;
  private reachable: Set<string> | undefined;
  private scans = 0;
  private operationQueue = Promise.resolve();

  constructor(
    stateDirectory: string,
    private readonly artifacts: ArtifactStore,
    options: ArtifactReachabilityGuardOptions = {}
  ) {
    this.stateDirectory = resolve(stateDirectory);
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  get scanCount(): number {
    return this.scans;
  }

  async runQuiescent<T>(operation: () => Promise<T>): Promise<T> {
    return await this.serialized(async () => {
      if (this.quiescent) throw new Error("Artifact reachability scan is already quiescent.");
      this.quiescent = true;
      this.reachable = undefined;
      try {
        return await operation();
      } finally {
        this.reachable = undefined;
        this.quiescent = false;
      }
    });
  }

  async prepareReachabilityIndex(): Promise<void> {
    if (!this.quiescent) {
      throw new Error("Artifact reachability can be indexed only during quiescent compaction.");
    }
    this.scans += 1;
    try {
      this.reachable = await this.scanReachableArtifacts();
    } catch (error) {
      // An incomplete proof must retain every candidate. A later startup can retry.
      this.reachable = undefined;
      throw new Error("Artifact reachability scan failed; cleanup was retained for retry.", {
        cause: error,
      });
    }
  }

  async removeIfGloballyUnreachable(hash: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    if (!this.quiescent || !this.reachable || this.reachable.has(hash)) return false;
    await this.artifacts.remove(hash);
    return true;
  }

  private async scanReachableArtifacts(): Promise<Set<string>> {
    const roots = new Set<string>();
    const existing = typeof this.artifacts.listPayloadHashes === "function"
      ? await this.artifacts.listPayloadHashes()
      : undefined;
    const files = await this.durableFiles();
    let totalBytes = 0;
    const chargeBytes = (bytes: number): void => {
      totalBytes += bytes;
      if (totalBytes > this.maxBytes) throw new Error("Artifact scan byte limit exceeded.");
    };
    for (const path of files) {
      let details;
      try {
        details = await lstat(path);
      } catch (error) {
        // Recovering a hot journal (collectSqliteHashes) deletes the journal listed earlier.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && isCompanionSqliteFile(path)) continue;
        throw error;
      }
      if (
        isCompanionSqliteFile(path) &&
        await pathExists(sqliteMainPath(path))
      ) continue;
      if (await isSqliteDatabase(path)) {
        collectSqliteHashes(path, roots, existing, () => chargeBytes(details.size));
      } else {
        chargeBytes(details.size);
        await collectFileHashes(path, roots, existing);
      }
    }

    const reachable = new Set<string>();
    const queue = [...roots];
    let artifactBytes = 0;
    while (queue.length > 0) {
      const hash = queue.pop()!;
      if (reachable.has(hash)) continue;
      let bytes: Buffer;
      try {
        bytes = await this.artifacts.get(hash);
      } catch (error) {
        if (error instanceof ArtifactNotFoundError) continue;
        throw error;
      }
      reachable.add(hash);
      artifactBytes += bytes.byteLength;
      if (totalBytes + artifactBytes > this.maxBytes) {
        throw new Error("Artifact graph byte limit exceeded.");
      }
      for (const nested of hashesIn(bytes)) {
        if (!reachable.has(nested) && (!existing || existing.has(nested))) queue.push(nested);
      }
    }
    return reachable;
  }

  private async durableFiles(): Promise<string[]> {
    const files: string[] = [];
    const visit = async (directory: string, topLevel: boolean): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (topLevel && entry.isDirectory() && EXCLUDED_ROOTS.has(entry.name)) continue;
        const path = join(directory, entry.name);
        const details = await lstat(path);
        if (details.isSymbolicLink()) {
          throw new Error(`Artifact scan refuses symbolic link ${path}.`);
        }
        if (details.isDirectory()) {
          await visit(path, false);
          continue;
        }
        if (!details.isFile()) continue;
        // Lock files hold no references, and must not be opened: on Linux and macOS closing any descriptor of a lock
        // file ends every lock this process holds on it (owned-fence-lock.mjs), and a held lock can be anywhere here.
        if (isLockFile(entry.name)) continue;
        files.push(path);
        if (files.length > this.maxFiles) throw new Error("Artifact scan file limit exceeded.");
      }
    };
    await visit(this.stateDirectory, true);
    return files.sort();
  }

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationQueue;
    let release!: () => void;
    this.operationQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

async function isSqliteDatabase(path: string): Promise<boolean> {
  if (isCompanionSqliteFile(path)) return false;
  const handle = await open(path, "r");
  try {
    const bytes = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return bytesRead === bytes.length && bytes.equals(SQLITE_HEADER);
  } finally {
    await handle.close();
  }
}

/** The owned fence locks (`.fence.lock`, `<state>.lock`) and any other `*.lock` file. */
function isLockFile(name: string): boolean {
  return name.endsWith(".lock");
}

function isCompanionSqliteFile(path: string): boolean {
  const name = basename(path);
  return name.endsWith("-wal") || name.endsWith("-shm") || name.endsWith("-journal");
}

function sqliteMainPath(path: string): string {
  return path.replace(/-(?:wal|shm|journal)$/, "");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function collectSqliteHashes(
  path: string,
  hashes: Set<string>,
  existing: ReadonlySet<string> | undefined,
  chargeBytes: () => void,
): void {
  try {
    collectOpenSqliteHashes(
      new DatabaseSync(sqliteDatabaseLocation(path), { readOnly: true }),
      hashes,
      existing,
      chargeBytes,
    );
  } catch (error) {
    // A database a killed process left mid-transaction has a hot journal, and only a writable
    // connection may roll it back; read-only it fails with "attempt to write a readonly database",
    // and a job-host fence lock nobody reopens failed every startup cleanup (tunnel run). The scan
    // runs quiescent, so recovering here is what the next normal open would do anyway.
    if (!/readonly database/i.test(error instanceof Error ? error.message : String(error))) throw error;
    collectOpenSqliteHashes(
      new DatabaseSync(sqliteDatabaseLocation(path)),
      hashes,
      existing,
      chargeBytes,
    );
  }
}

function collectOpenSqliteHashes(
  database: DatabaseSync,
  hashes: Set<string>,
  existing: ReadonlySet<string> | undefined,
  chargeBytes: () => void,
): void {
  try {
    const tables = database.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`
    ).all() as Array<{ name: string }>;
    const tableNames = tables.map(({ name }) => name);
    // DurableSubprocessRecord stores process lifecycle/output tails and HMAC digests, never
    // ArtifactStore hashes; skipping a schema-verified subprocess store avoids scanning multi-GB
    // process history and blowing the scan byte cap on every startup.
    if (isRunnerSubprocessStore(database, tableNames)) return;
    chargeBytes();
    const runnerSessionStore = isRunnerSessionStore(database, tableNames);
    for (const name of tableNames) {
      if (runnerSessionStore && NON_LIVE_SESSION_TABLES.has(name)) continue;
      const statement = database.prepare(`SELECT * FROM ${quoteIdentifier(name)}`);
      for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
        for (const value of Object.values(row)) collectValueHashes(value, hashes, existing);
      }
    }
  } finally {
    database.close();
  }
}

function isRunnerSubprocessStore(database: DatabaseSync, tables: readonly string[]): boolean {
  if (tables.length !== 1 || tables[0] !== "durable_processes") return false;
  const required = ["invocation_id", "revision", "record_json", "integrity"];
  const columns = new Set(
    (database.prepare(`PRAGMA table_info("durable_processes")`).all() as Array<{ name: string }>)
      .map(({ name }) => name)
  );
  return columns.size === required.length && required.every((column) => columns.has(column));
}

function isRunnerSessionStore(database: DatabaseSync, tables: readonly string[]): boolean {
  const required = new Map<string, readonly string[]>([
    ["agent_session_events", [
      "sequence",
      "session_id",
      "event_type",
      "occurred_at",
      "idempotency_key",
      "payload_json",
      "artifact_hash",
    ]],
    ["agent_transcript_checkpoints", ["sequence", "run_id"]],
    ["agent_transcript_turns", [
      "id",
      "run_id",
      "session_id",
      "actor_json",
      "sequence",
      "ordinal",
      "occurred_at",
      "text",
    ]],
    ["agent_artifact_cleanup", ["hash"]],
    ["agent_compacted_checkpoint_idempotency", [
      "session_id",
      "idempotency_key",
      "occurred_at",
      "payload_json",
      "artifact_hash",
    ]],
  ]);
  const available = new Set(tables);
  for (const [table, requiredColumns] of required) {
    if (!available.has(table)) return false;
    const columns = new Set(
      (database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string }>)
        .map(({ name }) => name)
    );
    if (requiredColumns.some((column) => !columns.has(column))) return false;
  }
  return true;
}

function collectValueHashes(
  value: unknown,
  hashes: Set<string>,
  existing?: ReadonlySet<string>,
): void {
  if (typeof value === "string") {
    if (value.length < 64) return;
    for (const match of value.matchAll(HASH_PATTERN)) {
      if (!existing || existing.has(match[0])) hashes.add(match[0]);
    }
  } else if (value instanceof Uint8Array) {
    if (value.byteLength < 64) return;
    for (const hash of hashesIn(Buffer.from(value))) {
      if (!existing || existing.has(hash)) hashes.add(hash);
    }
  }
}

async function collectFileHashes(
  path: string,
  hashes: Set<string>,
  existing?: ReadonlySet<string>,
): Promise<void> {
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  let carry = Buffer.alloc(0);
  for await (const chunk of stream) {
    const bytes = Buffer.concat([carry, Buffer.from(chunk)]);
    for (const hash of hashesIn(bytes)) {
      if (!existing || existing.has(hash)) hashes.add(hash);
    }
    carry = bytes.subarray(Math.max(0, bytes.length - 63));
  }
}

function hashesIn(bytes: Buffer): string[] {
  return bytes.toString("latin1").match(HASH_PATTERN) ?? [];
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
