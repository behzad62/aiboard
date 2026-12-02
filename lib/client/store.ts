/**
 * Client-side store. Loads a single JSON blob once (async) from a StorageAdapter,
 * keeps it in memory for synchronous reads, and persists mutations async
 * (debounced). Mirrors the server `lib/db` API so call sites change minimally at
 * cutover. Browser-only.
 */

import type {
  BuildCheckpoint,
  BuildFileRecord,
  BuildMemoryRecord,
  BuildMemoryStatus,
  ContextBlob,
  CustomModel,
  Discussion,
  FinalResult,
  Message,
  ModelBuildStat,
  ProviderKey,
  UserSettings,
} from "@/lib/db/schema";
import type {
  BenchmarkArtifact,
  BenchmarkAttempt,
  BenchmarkAttemptV2,
  BenchmarkCase,
  BenchmarkCaseV2,
  BenchmarkFailure,
  BenchmarkMetricValue,
  BenchmarkModelCallTrace,
  BenchmarkRunEvent,
  BenchmarkRun,
  BenchmarkSuite,
  BenchmarkTeamComposition,
  BenchmarkToolCallTrace,
  BenchmarkVerifierResult,
  BenchmarkReportBundleV2,
  BenchmarkResultSet,
  HarnessCertificationResult,
} from "@/lib/benchmark/types";
import type { AttachmentRecord } from "@/lib/attachments/types";
import {
  getLauncherConnection,
  isLauncherSessionToken,
  normalizeRunnerUrl,
} from "./local-runner-handoff";
import {
  DISCUSSION_FILE_PATHS,
  RunnerStorageAdapter,
  createAdapter,
  getStorageConfig,
  probeRunnerStorage,
  setStorageConfig,
  type StorageAdapter,
  type StorageConfig,
  type StorageKind,
} from "./storage-adapter";
import {
  isUnlocked,
  lock as lockCrypto,
  parseEnvelope,
  setPassphrase as setCryptoPassphrase,
  unlock as unlockCrypto,
  unwrap,
  wrap,
} from "./crypto-box";
import {
  isActiveBuildMemory,
  mergeBuildMemoryRecord,
  rekeyBuildMemoryRecord,
} from "@/lib/build-context/memory-store";
import {
  mergeModelStatsRecord,
  normalizeModelStat,
  type ModelStatDelta,
} from "@/lib/client/model-stats";
import { migrateClientStoreModelSelections } from "@/lib/client/model-selection-migration";

export interface ClientStore {
  userSettings: UserSettings;
  providerKeys: ProviderKey[];
  customModels: CustomModel[];
  discussions: Discussion[];
  messages: Message[];
  finalResults: FinalResult[];
  attachments: AttachmentRecord[];
  buildFiles: BuildFileRecord[];
  buildCheckpoints: BuildCheckpoint[];
  contextBlobs: ContextBlob[];
  buildMemories: BuildMemoryRecord[];
  benchmarkSuites: BenchmarkSuite[];
  benchmarkRuns: BenchmarkRun[];
  benchmarkResultSets: BenchmarkResultSet[];
  benchmarkCases: BenchmarkCase[];
  benchmarkCaseV2: BenchmarkCaseV2[];
  benchmarkAttempts: BenchmarkAttempt[];
  benchmarkAttemptsV2: BenchmarkAttemptV2[];
  benchmarkMetricValues: BenchmarkMetricValue[];
  benchmarkArtifacts: BenchmarkArtifact[];
  benchmarkFailures: BenchmarkFailure[];
  benchmarkTraces: BenchmarkModelCallTrace[];
  benchmarkRunEvents: BenchmarkRunEvent[];
  benchmarkToolCallTraces: BenchmarkToolCallTrace[];
  benchmarkVerifierResults: BenchmarkVerifierResult[];
  benchmarkTeamCompositions: BenchmarkTeamComposition[];
  benchmarkHarnessCertifications: HarnessCertificationResult[];
  /** Global per-model Build performance, accumulated across all builds. */
  modelStats: ModelBuildStat[];
}

type DiscussionOwnedKey =
  | "messages"
  | "finalResults"
  | "attachments"
  | "buildFiles"
  | "buildCheckpoints"
  | "contextBlobs";

type PersistedMainStore = Omit<ClientStore, DiscussionOwnedKey> & {
  storageSchemaVersion: 2;
  discussionStorage: {
    version: 1;
    migratedAt?: string;
  };
  messages: [];
  finalResults: [];
  attachments: AttachmentRecord[];
  buildFiles: [];
  buildCheckpoints: [];
  contextBlobs: [];
};

interface DiscussionStorageBundle {
  version: 1;
  discussionId: string;
  discussion: Discussion;
  messages: Message[];
  finalResult: FinalResult | null;
  attachments: AttachmentRecord[];
  buildFiles: BuildFileRecord[];
  buildCheckpoint: BuildCheckpoint | null;
  contextBlobs: ContextBlob[];
  updatedAt: string;
}

const DEFAULT_STORE: ClientStore = {
  userSettings: {
    id: "default",
    defaultEffort: "medium",
    defaultMode: "chat",
    chatDefaultApplied: true,
    judgeModelId: null,
    defaultVerbosity: "balanced",
    defaultStyleNote: "",
    defaultReasoningEffort: "default",
    defaultBuildRunPolicy: "finish",
    defaultBuildSkillMode: "balanced",
    defaultBuildBudgetUsd: 0,
    defaultBuildTimeLimitMinutes: 120,
    defaultBuildAlwaysRequireIndependentVerifier: false,
    modelContextOverrides: {},
  },
  providerKeys: [],
  customModels: [],
  discussions: [],
  messages: [],
  finalResults: [],
  attachments: [],
  buildFiles: [],
  buildCheckpoints: [],
  contextBlobs: [],
  buildMemories: [],
  benchmarkSuites: [],
  benchmarkRuns: [],
  benchmarkResultSets: [],
  benchmarkCases: [],
  benchmarkCaseV2: [],
  benchmarkAttempts: [],
  benchmarkAttemptsV2: [],
  benchmarkMetricValues: [],
  benchmarkArtifacts: [],
  benchmarkFailures: [],
  benchmarkTraces: [],
  benchmarkRunEvents: [],
  benchmarkToolCallTraces: [],
  benchmarkVerifierResults: [],
  benchmarkTeamCompositions: [],
  benchmarkHarnessCertifications: [],
  modelStats: [],
};

const BENCHMARK_STORE_KEYS = [
  "benchmarkSuites",
  "benchmarkRuns",
  "benchmarkResultSets",
  "benchmarkCases",
  "benchmarkCaseV2",
  "benchmarkAttempts",
  "benchmarkAttemptsV2",
  "benchmarkMetricValues",
  "benchmarkArtifacts",
  "benchmarkFailures",
  "benchmarkTraces",
  "benchmarkRunEvents",
  "benchmarkToolCallTraces",
  "benchmarkVerifierResults",
  "benchmarkTeamCompositions",
  "benchmarkHarnessCertifications",
] as const;

type BenchmarkStoreKey = (typeof BENCHMARK_STORE_KEYS)[number];
type BenchmarkStoreFields = Pick<ClientStore, BenchmarkStoreKey>;

// Fields from the retired Games section. They are dropped on load so the next
// persist no longer carries them.
const RETIRED_STORE_FIELDS = [
  "gameSessions",
  "gameMatchRecords",
  "gameStatsLegacyImportAttempted",
] as const;

/**
 * A launcher session's Runner connection (`aiboard` via /connect) is tab-scoped and its token must never be written
 * to the store: IndexedDB or a cloud-synced store.json would keep it. Older versions saved one from the Tools tab.
 */
export function isLauncherRunnerSettings(runner: unknown): boolean {
  if (!runner || typeof runner !== "object") return false;
  const value = runner as { source?: unknown; token?: unknown };
  return value.source === "launcher" || (typeof value.token === "string" && isLauncherSessionToken(value.token));
}

/** Whether a persisted store holds a launcher session's connection, which loading drops. */
function persistedHasLauncherRunner(data: Partial<ClientStore>): boolean {
  return isLauncherRunnerSettings(data.userSettings?.toolRuntime?.runner);
}

function hydrateStore(data: Partial<ClientStore> = {}): ClientStore {
  const hydrated: ClientStore & Record<string, unknown> = {
    ...structuredClone(DEFAULT_STORE),
    ...data,
  };
  for (const field of RETIRED_STORE_FIELDS) delete hydrated[field];
  const runtime = hydrated.userSettings?.toolRuntime;
  if (runtime && isLauncherRunnerSettings(runtime.runner)) {
    hydrated.userSettings = { ...hydrated.userSettings, toolRuntime: { ...runtime, runner: null } };
  }
  // Single-model chat became the default mode in 2026-10. Stores saved before
  // then carry the old implicit "panel" default; move them over exactly once.
  const settings = hydrated.userSettings;
  if (settings && !settings.chatDefaultApplied) {
    hydrated.userSettings = {
      ...settings,
      defaultMode: settings.defaultMode === "panel" ? "chat" : settings.defaultMode,
      chatDefaultApplied: true,
    };
  }
  return hydrated;
}

function emptyBenchmarkStoreFields(): BenchmarkStoreFields {
  return {
    benchmarkSuites: [],
    benchmarkRuns: [],
    benchmarkResultSets: [],
    benchmarkCases: [],
    benchmarkCaseV2: [],
    benchmarkAttempts: [],
    benchmarkAttemptsV2: [],
    benchmarkMetricValues: [],
    benchmarkArtifacts: [],
    benchmarkFailures: [],
    benchmarkTraces: [],
    benchmarkRunEvents: [],
    benchmarkToolCallTraces: [],
    benchmarkVerifierResults: [],
    benchmarkTeamCompositions: [],
    benchmarkHarnessCertifications: [],
  };
}

function stripBenchmarkStoreFields(data: Partial<ClientStore>): Partial<ClientStore> {
  const stripped = { ...data };
  for (const key of BENCHMARK_STORE_KEYS) delete stripped[key];
  return stripped;
}

const DISCUSSION_OWNED_STORE_KEYS = [
  "messages",
  "finalResults",
  "attachments",
  "buildFiles",
  "buildCheckpoints",
  "contextBlobs",
] as const;

function hasDiscussionOwnedStoreFields(data: Partial<ClientStore>): boolean {
  return DISCUSSION_OWNED_STORE_KEYS.some((key) => {
    const value = data[key];
    return Array.isArray(value) && value.length > 0;
  });
}

function referencedAttachmentIds(data: ClientStore): Set<string> {
  const ids = new Set<string>();
  for (const discussion of data.discussions) {
    for (const id of parseJsonStringArray(discussion.attachmentIds)) {
      ids.add(id);
    }
  }
  return ids;
}

/** The store as this browser saves it: the home mirror replaced by the browser's own copy. */
function withoutHomeMirror(data: ClientStore): ClientStore {
  if (!homeMirror || !browserHomeFields) return data;
  return {
    ...data,
    providerKeys: browserHomeFields.providerKeys,
    customModels: browserHomeFields.customModels,
    userSettings: withHomeOwnedSettings(data.userSettings, browserHomeFields.settings),
  };
}

function clientStoreForMainPersistence(live: ClientStore): PersistedMainStore {
  const data = withoutHomeMirror(live);
  const referencedIds = referencedAttachmentIds(data);
  const mainStore: PersistedMainStore = {
    ...structuredClone(data),
    ...emptyBenchmarkStoreFields(),
    storageSchemaVersion: 2 as const,
    discussionStorage: {
      version: 1 as const,
    },
    messages: [],
    finalResults: [],
    attachments: data.attachments.filter((attachment) => !referencedIds.has(attachment.id)),
    buildFiles: [],
    buildCheckpoints: [],
    contextBlobs: [],
  };
  return mainStore;
}

function parseJsonStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function discussionBundleForPersistence(
  data: ClientStore,
  discussion: Discussion
): DiscussionStorageBundle {
  const attachmentIds = new Set(parseJsonStringArray(discussion.attachmentIds));
  return {
    version: 1,
    discussionId: discussion.id,
    discussion: structuredClone(discussion),
    messages: data.messages.filter((message) => message.discussionId === discussion.id),
    finalResult:
      data.finalResults.find((result) => result.discussionId === discussion.id) ?? null,
    attachments: data.attachments.filter((attachment) => attachmentIds.has(attachment.id)),
    buildFiles: data.buildFiles.filter((file) => file.discussionId === discussion.id),
    buildCheckpoint:
      (data.buildCheckpoints ?? []).find(
        (checkpoint) => checkpoint.discussionId === discussion.id
      ) ?? null,
    contextBlobs: (data.contextBlobs ?? []).filter(
      (blob) => blob.discussionId === discussion.id
    ),
    updatedAt: new Date().toISOString(),
  };
}

function hasBenchmarkStoreFields(data: Partial<ClientStore>): boolean {
  return BENCHMARK_STORE_KEYS.some((key) => {
    const value = data[key];
    return Array.isArray(value) && value.length > 0;
  });
}

function mergeBenchmarkStoreFields(
  target: ClientStore,
  source: Partial<BenchmarkStoreFields>
): ClientStore {
  return {
    ...target,
    benchmarkSuites: mergeById(target.benchmarkSuites, source.benchmarkSuites ?? []),
    benchmarkRuns: mergeById(target.benchmarkRuns, source.benchmarkRuns ?? []),
    benchmarkResultSets: mergeById(
      target.benchmarkResultSets,
      source.benchmarkResultSets ?? []
    ),
    benchmarkCases: mergeById(target.benchmarkCases, source.benchmarkCases ?? []),
    benchmarkCaseV2: mergeById(target.benchmarkCaseV2, source.benchmarkCaseV2 ?? []),
    benchmarkAttempts: mergeById(
      target.benchmarkAttempts,
      source.benchmarkAttempts ?? []
    ),
    benchmarkAttemptsV2: mergeById(
      target.benchmarkAttemptsV2,
      source.benchmarkAttemptsV2 ?? []
    ),
    benchmarkMetricValues: mergeById(
      target.benchmarkMetricValues,
      source.benchmarkMetricValues ?? []
    ),
    benchmarkArtifacts: mergeById(
      target.benchmarkArtifacts,
      source.benchmarkArtifacts ?? []
    ),
    benchmarkFailures: mergeById(
      target.benchmarkFailures,
      source.benchmarkFailures ?? []
    ),
    benchmarkTraces: mergeById(target.benchmarkTraces, source.benchmarkTraces ?? []),
    benchmarkRunEvents: mergeById(
      target.benchmarkRunEvents,
      source.benchmarkRunEvents ?? []
    ),
    benchmarkToolCallTraces: mergeById(
      target.benchmarkToolCallTraces,
      source.benchmarkToolCallTraces ?? []
    ),
    benchmarkVerifierResults: mergeById(
      target.benchmarkVerifierResults,
      source.benchmarkVerifierResults ?? []
    ),
    benchmarkTeamCompositions: mergeById(
      target.benchmarkTeamCompositions,
      source.benchmarkTeamCompositions ?? []
    ),
    benchmarkHarnessCertifications: mergeById(
      target.benchmarkHarnessCertifications,
      source.benchmarkHarnessCertifications ?? []
    ),
  };
}

function mergeById<T extends { id: string }>(left: T[], right: T[]): T[] {
  const records = new Map(left.map((item) => [item.id, item]));
  for (const item of right) records.set(item.id, item);
  return Array.from(records.values());
}

let memory: ClientStore | null = null;
let adapter: StorageAdapter | null = null;
let config: StorageConfig = { kind: "indexeddb", encryptionEnabled: false };
let initPromise: Promise<{ needsPassphrase: boolean }> | null = null;
let initGeneration = 0;
const readyListeners = new Set<() => void>();
let benchmarkRunBlobStorageForTests: Map<string, string> | null = null;
const pendingDeletedDiscussionIds = new Set<string>();

/**
 * Run-file ids already merged into `memory`. Populated during init and by
 * rescanBenchmarkRunFiles(); lets a rescan skip files it has already folded in
 * so a double rescan does not re-merge (and attempt counts stay stable).
 */
const mergedBenchmarkRunIds = new Set<string>();
/** Corrupt run-file ids already warned about, so we warn at most once per id per session. */
const corruptBenchmarkRunIds = new Set<string>();

export function isInitialized(): boolean {
  return memory !== null;
}

export function getConfig(): StorageConfig {
  return config;
}

/** Load config + adapter + store. Returns needsPassphrase=true if encrypted and locked. */
export async function initStore(): Promise<{ needsPassphrase: boolean }> {
  if (memory && adapter) return flushDirtyStoreIfReady();
  if (initPromise) return initPromise;

  const generation = initGeneration;
  initPromise = (memory ? initializeAdapterForMemory() : loadStore(generation)).finally(() => {
    initPromise = null;
  });
  return initPromise;
}

async function initializeAdapterForMemory(): Promise<{ needsPassphrase: boolean }> {
  config = await getStorageConfig();
  adapter = await createAdapter(config);
  return flushDirtyStoreIfReady();
}

async function flushDirtyStoreIfReady(): Promise<{ needsPassphrase: boolean }> {
  if (!persistDirty) return { needsPassphrase: false };
  if (config.encryptionEnabled && !isUnlocked()) return { needsPassphrase: true };
  await flush();
  return { needsPassphrase: false };
}

async function loadStore(generation: number): Promise<{ needsPassphrase: boolean }> {
  config = await getStorageConfig();
  adapter = await createAdapter(config);
  schedulePendingPersistIfReady();
  const raw = await adapter.load();

  if (raw === null) {
    const benchmarkData = await loadBenchmarkStoreFields();
    const loaded = await loadDiscussionStoreFields(hydrateStore());
    await commitLoadedStore(
      generation,
      mergeBenchmarkStoreFields(loaded, benchmarkData)
    );
    return { needsPassphrase: false };
  }

  const env = parseEnvelope(raw);
  if (!env) {
    const persisted = JSON.parse(raw) as Partial<ClientStore>;
    const hadLegacyBenchmarkData = hasBenchmarkStoreFields(persisted);
    const hadLegacyDiscussionData = hasDiscussionOwnedStoreFields(persisted);
    const hadLauncherRunner = persistedHasLauncherRunner(persisted);
    const benchmarkData = await loadBenchmarkStoreFields();
    const loaded = await loadDiscussionStoreFields(
      hydrateStore(stripBenchmarkStoreFields(persisted))
    );
    await commitLoadedStore(
      generation,
      mergeBenchmarkStoreFields(loaded, benchmarkData)
    );
    if (hadLegacyBenchmarkData || hadLegacyDiscussionData || hadLauncherRunner) schedulePersist();
    return { needsPassphrase: false };
  }
  if (env.encrypted && !isUnlocked()) {
    return { needsPassphrase: true };
  }
  const json = await unwrap(env);
  const persisted = JSON.parse(json) as Partial<ClientStore>;
  const hadLegacyBenchmarkData = hasBenchmarkStoreFields(persisted);
  const hadLegacyDiscussionData = hasDiscussionOwnedStoreFields(persisted);
  const hadLauncherRunner = persistedHasLauncherRunner(persisted);
  const benchmarkData = await loadBenchmarkStoreFields();
  const loaded = await loadDiscussionStoreFields(
    hydrateStore(stripBenchmarkStoreFields(persisted))
  );
  await commitLoadedStore(
    generation,
    mergeBenchmarkStoreFields(loaded, benchmarkData)
  );
  if (hadLegacyBenchmarkData || hadLegacyDiscussionData || hadLauncherRunner) schedulePersist();
  return { needsPassphrase: false };
}

async function commitLoadedStore(
  generation: number,
  loaded: ClientStore
): Promise<void> {
  if (generation !== initGeneration || memory) return;
  const migration = migrateClientStoreModelSelections(loaded);
  memory = migration.store;
  adoptLoadedStoreUnderMirror(memory, true);
  await runBenchmarkResultSetDeletionRecovery();
  notifyReady();
  notifyEncryptedStoreChange();
  if (migration.changed) schedulePersist();
}

async function loadDiscussionStoreFields(base: ClientStore): Promise<ClientStore> {
  if (!adapter) return base;
  const loaded = structuredClone(base);
  const ids = new Set(base.discussions.map((discussion) => discussion.id));
  for (const id of await adapter.listDiscussionIds()) ids.add(id);

  for (const id of ids) {
    const bundle = await loadDiscussionBundle(id);
    if (!bundle) continue;
    mergeDiscussionBundle(loaded, bundle);
  }
  return loaded;
}

async function loadDiscussionBundle(
  discussionId: string
): Promise<DiscussionStorageBundle | null> {
  if (!adapter) return null;
  const currentAdapter = adapter;
  try {
    const [
      discussionRaw,
      messagesRaw,
      finalRaw,
      attachmentsRaw,
      buildFilesRaw,
      checkpointRaw,
      contextBlobsRaw,
    ] = await Promise.all(
      DISCUSSION_FILE_PATHS.map((relativePath) =>
        currentAdapter.loadDiscussionFile(discussionId, relativePath)
      )
    );
    if (
      !discussionRaw &&
      !messagesRaw &&
      !finalRaw &&
      !attachmentsRaw &&
      !buildFilesRaw &&
      !checkpointRaw &&
      !contextBlobsRaw
    ) {
      return null;
    }
    const discussionRecord = discussionRaw
      ? (JSON.parse(discussionRaw) as { discussion?: Discussion } | Discussion)
      : null;
    const discussion =
      discussionRecord && "discussion" in discussionRecord
        ? discussionRecord.discussion
        : (discussionRecord as Discussion | null);
    if (!discussion) {
      console.warn(`Discussion "${discussionId}" has storage files but no discussion.json.`);
      return null;
    }
    return {
      version: 1,
      discussionId,
      discussion,
      messages: messagesRaw ? (JSON.parse(messagesRaw) as Message[]) : [],
      finalResult: finalRaw ? (JSON.parse(finalRaw) as FinalResult | null) : null,
      attachments: attachmentsRaw
        ? (JSON.parse(attachmentsRaw) as AttachmentRecord[])
        : [],
      buildFiles: buildFilesRaw ? (JSON.parse(buildFilesRaw) as BuildFileRecord[]) : [],
      buildCheckpoint: checkpointRaw
        ? (JSON.parse(checkpointRaw) as BuildCheckpoint | null)
        : null,
      contextBlobs: contextBlobsRaw
        ? (JSON.parse(contextBlobsRaw) as ContextBlob[])
        : [],
      updatedAt:
        "updatedAt" in (discussionRecord ?? {})
          ? String((discussionRecord as { updatedAt?: string }).updatedAt)
          : new Date().toISOString(),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Discussion "${discussionId}" could not be read: ${reason}`);
    return null;
  }
}

function mergeDiscussionBundle(target: ClientStore, bundle: DiscussionStorageBundle): void {
  upsertArrayByKey(target.discussions, bundle.discussion, (item) => item.id);
  target.messages = mergeById(target.messages, bundle.messages);
  target.finalResults = [
    ...target.finalResults.filter((item) => item.discussionId !== bundle.discussionId),
    ...(bundle.finalResult ? [bundle.finalResult] : []),
  ];
  target.attachments = mergeById(target.attachments, bundle.attachments);
  target.buildFiles = mergeBuildFiles(target.buildFiles, bundle.buildFiles);
  target.buildCheckpoints = [
    ...(target.buildCheckpoints ?? []).filter(
      (item) => item.discussionId !== bundle.discussionId
    ),
    ...(bundle.buildCheckpoint ? [bundle.buildCheckpoint] : []),
  ];
  target.contextBlobs = mergeById(target.contextBlobs ?? [], bundle.contextBlobs);
}

function upsertArrayByKey<T>(
  records: T[],
  record: T,
  keyFor: (record: T) => string
): void {
  const key = keyFor(record);
  const existing = records.findIndex((item) => keyFor(item) === key);
  if (existing >= 0) records[existing] = record;
  else records.push(record);
}

function mergeBuildFiles(
  left: BuildFileRecord[],
  right: BuildFileRecord[]
): BuildFileRecord[] {
  const records = new Map(
    left.map((item) => [`${item.discussionId}:${item.path}`, item])
  );
  for (const item of right) records.set(`${item.discussionId}:${item.path}`, item);
  return Array.from(records.values());
}

function buildCheckpointRecency(checkpoint: BuildCheckpoint): {
  timestamp: number;
  wave: number;
} {
  const parsedTimestamp = Date.parse(checkpoint.updatedAt);
  return {
    timestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0,
    wave: Number.isFinite(checkpoint.wave) ? checkpoint.wave : 0,
  };
}

function newerBuildCheckpoint(
  local: BuildCheckpoint | null,
  persisted: BuildCheckpoint | null
): BuildCheckpoint | null {
  if (!local) return persisted;
  if (!persisted) return local;
  const localRecency = buildCheckpointRecency(local);
  const persistedRecency = buildCheckpointRecency(persisted);
  if (localRecency.timestamp !== persistedRecency.timestamp) {
    return localRecency.timestamp > persistedRecency.timestamp ? local : persisted;
  }
  if (localRecency.wave !== persistedRecency.wave) {
    return localRecency.wave > persistedRecency.wave ? local : persisted;
  }
  // Equal revisions are not permission for a stale tab to rewrite another
  // writer's checkpoint. Keep the durable copy until this tab advances the
  // checkpoint's updatedAt or wave.
  return persisted;
}

async function loadBenchmarkStoreFields(): Promise<BenchmarkStoreFields> {
  const fields = emptyBenchmarkStoreFields();
  mergedBenchmarkRunIds.clear();
  corruptBenchmarkRunIds.clear();
  const runIds = await listBenchmarkRunFileIds();
  for (const runId of runIds) {
    const bundle = await loadBenchmarkRunBundle(runId);
    if (bundle === CORRUPT_BENCHMARK_RUN) {
      // A corrupt benchmark run file must not block app startup; it is counted
      // and surfaced instead of silently swallowed.
      continue;
    }
    if (bundle === null) continue;
    mergeBenchmarkBundleIntoFields(fields, bundle);
    mergedBenchmarkRunIds.add(runId);
  }
  return fields;
}

/** Sentinel distinguishing a corrupt/unreadable run blob from a genuinely empty one. */
const CORRUPT_BENCHMARK_RUN = Symbol("corrupt-benchmark-run");

/** Lists run-file ids from the active source (test map or storage adapter). */
async function listBenchmarkRunFileIds(): Promise<string[]> {
  if (benchmarkRunBlobStorageForTests) {
    return Array.from(benchmarkRunBlobStorageForTests.keys());
  }
  if (!adapter) return [];
  return adapter.listBenchmarkRunIds();
}

/**
 * Loads and parses one run blob. Returns the parsed bundle, `null` when the
 * blob is absent, or the CORRUPT sentinel when it cannot be read/parsed (which
 * is warned about once per id per session).
 */
async function loadBenchmarkRunBundle(
  runId: string
): Promise<Partial<BenchmarkReportBundleV2> | null | typeof CORRUPT_BENCHMARK_RUN> {
  try {
    const raw = benchmarkRunBlobStorageForTests
      ? benchmarkRunBlobStorageForTests.get(runId) ?? null
      : adapter
        ? await adapter.loadBenchmarkRun(runId)
        : null;
    if (!raw) return null;
    const plaintext = await unwrapBenchmarkBlob(raw);
    return JSON.parse(plaintext) as Partial<BenchmarkReportBundleV2>;
  } catch (error) {
    warnCorruptBenchmarkRun(runId, error);
    return CORRUPT_BENCHMARK_RUN;
  }
}

function warnCorruptBenchmarkRun(runId: string, error: unknown): void {
  if (corruptBenchmarkRunIds.has(runId)) return;
  corruptBenchmarkRunIds.add(runId);
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`Benchmark run file "${runId}" could not be read: ${reason}`);
}

async function unwrapBenchmarkBlob(raw: string): Promise<string> {
  const env = parseEnvelope(raw);
  return env ? await unwrap(env) : raw;
}

export interface BenchmarkRunRescanResult {
  /** Run files newly merged into memory by this rescan. */
  merged: number;
  /** Run files present but unreadable/corrupt (skipped). */
  corrupt: number;
}

/**
 * Re-lists benchmark run files and merges any that appeared AFTER init (another
 * tab, a cloud-synced folder, or an external writer) into the in-memory store.
 *
 * Scope: new-ids-only. Files already merged (tracked in `mergedBenchmarkRunIds`)
 * are skipped, so a double rescan does not re-merge and record counts stay
 * stable. A run file whose contents changed in place after being merged is NOT
 * re-read here — in-app writers merge their own edits into memory directly, and
 * detecting external in-place edits would require per-file hashing on every
 * refresh. `corrupt` counts files that could not be read this session.
 */
export async function rescanBenchmarkRunFiles(): Promise<BenchmarkRunRescanResult> {
  if (!memory) return { merged: 0, corrupt: corruptBenchmarkRunIds.size };
  const runIds = await listBenchmarkRunFileIds();
  let merged = 0;
  for (const runId of runIds) {
    if (mergedBenchmarkRunIds.has(runId)) continue;
    const bundle = await loadBenchmarkRunBundle(runId);
    if (bundle === CORRUPT_BENCHMARK_RUN || bundle === null) continue;
    const fields = emptyBenchmarkStoreFields();
    mergeBenchmarkBundleIntoFields(fields, bundle);
    memory = mergeBenchmarkStoreFields(memory, fields);
    mergedBenchmarkRunIds.add(runId);
    merged += 1;
  }
  return { merged, corrupt: corruptBenchmarkRunIds.size };
}

/**
 * Count of benchmark run files that could not be read this session. The
 * dashboard surfaces this so silently unreadable evidence is visible.
 */
export function getCorruptBenchmarkRunCount(): number {
  return corruptBenchmarkRunIds.size;
}

function mergeBenchmarkBundleIntoFields(
  fields: BenchmarkStoreFields,
  bundle: Partial<BenchmarkReportBundleV2>
): void {
  fields.benchmarkSuites = mergeById(fields.benchmarkSuites, bundle.suites ?? []);
  fields.benchmarkRuns = mergeById(fields.benchmarkRuns, bundle.runs ?? []);
  fields.benchmarkResultSets = mergeById(
    fields.benchmarkResultSets,
    bundle.resultSets ?? []
  );
  fields.benchmarkCases = mergeById(fields.benchmarkCases, bundle.cases ?? []);
  fields.benchmarkAttempts = mergeById(
    fields.benchmarkAttempts,
    bundle.attempts ?? []
  );
  fields.benchmarkMetricValues = mergeById(
    fields.benchmarkMetricValues,
    bundle.metricValues ?? []
  );
  fields.benchmarkArtifacts = mergeById(
    fields.benchmarkArtifacts,
    bundle.artifacts ?? []
  );
  fields.benchmarkFailures = mergeById(
    fields.benchmarkFailures,
    bundle.failures ?? []
  );
  fields.benchmarkTraces = mergeById(fields.benchmarkTraces, bundle.traces ?? []);
  fields.benchmarkCaseV2 = mergeById(fields.benchmarkCaseV2, bundle.caseV2 ?? []);
  fields.benchmarkAttemptsV2 = mergeById(
    fields.benchmarkAttemptsV2,
    bundle.attemptsV2 ?? []
  );
  fields.benchmarkVerifierResults = mergeById(
    fields.benchmarkVerifierResults,
    bundle.verifierResults ?? []
  );
  fields.benchmarkRunEvents = mergeById(
    fields.benchmarkRunEvents,
    bundle.runEvents ?? []
  );
  fields.benchmarkToolCallTraces = mergeById(
    fields.benchmarkToolCallTraces,
    bundle.toolCallTraces ?? []
  );
  fields.benchmarkTeamCompositions = mergeById(
    fields.benchmarkTeamCompositions,
    bundle.teamCompositions ?? []
  );
  fields.benchmarkHarnessCertifications = mergeById(
    fields.benchmarkHarnessCertifications,
    bundle.harnessCertifications ?? []
  );
}

function notifyReadyListener(listener: () => void): void {
  try {
    listener();
  } catch {
    // Readiness listeners must not break store initialization.
  }
}

function notifyReady(): void {
  for (const listener of Array.from(readyListeners)) {
    notifyReadyListener(listener);
  }
}

export function onStoreReady(listener: () => void): () => void {
  readyListeners.add(listener);
  if (memory) {
    queueMicrotask(() => {
      if (readyListeners.has(listener) && memory) notifyReadyListener(listener);
    });
  }
  return () => {
    readyListeners.delete(listener);
  };
}

function store(): ClientStore {
  if (!memory) throw new Error("Client store not initialized");
  return memory;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let benchmarkResultSetDeletionResumer: (() => Promise<unknown>) | null = null;
let benchmarkResultSetRecoveryQueue: Promise<unknown> = Promise.resolve();

export async function setBenchmarkResultSetDeletionResumer(
  resumer: (() => Promise<unknown>) | null
): Promise<void> {
  benchmarkResultSetDeletionResumer = resumer;
  if (memory && resumer) await runBenchmarkResultSetDeletionRecovery();
}

function runBenchmarkResultSetDeletionRecovery(): Promise<void> {
  if (!benchmarkResultSetDeletionResumer) return Promise.resolve();
  const recovery = benchmarkResultSetRecoveryQueue.then(() =>
    benchmarkResultSetDeletionResumer?.()
  );
  benchmarkResultSetRecoveryQueue = recovery.then(
    () => undefined,
    () => undefined
  );
  return recovery.then(() => undefined);
}
let persistDirty = false;

// File System Access createWritable() is not safe for overlapping writes to the
// same file: a second write that starts before the first closes throws
// InvalidStateError ("...state had changed since it was read from disk"). The
// certified benchmark records traces/events concurrently (scenario-level
// parallelism), so two record saves can reach flush()/saveBenchmarkRun at once.
// Serialize every adapter write through one queue — concurrent callers are
// ordered, never overlapped. IndexedDB serializes via its own transactions, so
// this only matters for the folder adapter, but the queue is harmless there.
let adapterWriteQueue: Promise<unknown> = Promise.resolve();
function serializeAdapterWrite<T>(op: () => Promise<T>): Promise<T> {
  const result = adapterWriteQueue.then(op, op);
  // Keep the chain alive past individual failures; the caller still receives
  // this op's own rejection via `result`.
  adapterWriteQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function schedulePersist(): void {
  const wasDirty = persistDirty;
  persistDirty = true;
  if (!wasDirty && config.encryptionEnabled) notifyEncryptedStoreChange();
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => void flush(), 150);
}

function schedulePendingPersistIfReady(): void {
  if (memory && adapter && persistDirty) schedulePersist();
}

export async function flush(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!memory) {
    persistDirty = false;
    return;
  }
  if (!adapter) return;
  const currentAdapter = adapter;
  // Passphrase encryption is removed (OD-27). A store that is still encrypted is
  // opened once with its passphrase and written again only after the user
  // confirms saving it without encryption (OD-28); until then nothing is
  // written, so a declined picked folder stays untouched.
  if (config.encryptionEnabled) {
    persistDirty = true;
    return;
  }
  // Compute the envelope from the current memory snapshot BEFORE queueing the
  // write, so each serialized save persists the latest state (last-write-wins).
  const deletedDiscussionIds = Array.from(pendingDeletedDiscussionIds);
  pendingDeletedDiscussionIds.clear();
  for (const discussionId of deletedDiscussionIds) {
    await serializeAdapterWrite(() => currentAdapter.deleteDiscussion(discussionId));
  }
  for (const discussion of memory.discussions) {
    const bundle = discussionBundleForPersistence(memory, discussion);
    await persistDiscussionBundle(currentAdapter, bundle);
  }
  const env = await wrap(
    JSON.stringify(clientStoreForMainPersistence(memory)),
    config.encryptionEnabled
  );
  await serializeAdapterWrite(() => currentAdapter.save(JSON.stringify(env)));
  persistDirty = false;
}

async function persistDiscussionBundle(
  currentAdapter: StorageAdapter,
  bundle: DiscussionStorageBundle
): Promise<void> {
  await serializeAdapterWrite(() =>
    currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "discussion.json",
      JSON.stringify(
        {
          version: bundle.version,
          discussionId: bundle.discussionId,
          discussion: bundle.discussion,
          updatedAt: bundle.updatedAt,
        },
        null,
        2
      )
    )
  );
  await serializeAdapterWrite(() =>
    currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "messages.json",
      JSON.stringify(bundle.messages, null, 2)
    )
  );
  if (bundle.finalResult) {
    await serializeAdapterWrite(() =>
      currentAdapter.saveDiscussionFile(
        bundle.discussionId,
        "final-result.json",
        JSON.stringify(bundle.finalResult, null, 2)
      )
    );
  } else {
    await serializeAdapterWrite(() =>
      currentAdapter.deleteDiscussionFile(bundle.discussionId, "final-result.json")
    );
  }
  await serializeAdapterWrite(() =>
    currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "attachments.json",
      JSON.stringify(bundle.attachments, null, 2)
    )
  );
  await serializeAdapterWrite(() =>
    currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "build/files.json",
      JSON.stringify(bundle.buildFiles, null, 2)
    )
  );
  let checkpointToPersist = bundle.buildCheckpoint;
  await serializeAdapterWrite(async () => {
    const persistedRaw = await currentAdapter.loadDiscussionFile(
      bundle.discussionId,
      "build/checkpoint.json"
    );
    let persistedCheckpoint: BuildCheckpoint | null = null;
    if (persistedRaw) {
      try {
        const parsed = JSON.parse(persistedRaw) as BuildCheckpoint;
        if (parsed.discussionId === bundle.discussionId) {
          persistedCheckpoint = parsed;
        }
      } catch {
        // A malformed checkpoint is replaced by the valid in-memory copy.
      }
    }
    checkpointToPersist = newerBuildCheckpoint(
      bundle.buildCheckpoint,
      persistedCheckpoint
    );
    await currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "build/checkpoint.json",
      JSON.stringify(checkpointToPersist, null, 2)
    );
  });
  if (
    memory &&
    checkpointToPersist &&
    checkpointToPersist !== bundle.buildCheckpoint
  ) {
    memory.buildCheckpoints = [
      ...(memory.buildCheckpoints ?? []).filter(
        (checkpoint) => checkpoint.discussionId !== bundle.discussionId
      ),
      checkpointToPersist,
    ];
  }
  await serializeAdapterWrite(() =>
    currentAdapter.saveDiscussionFile(
      bundle.discussionId,
      "build/context-blobs.json",
      JSON.stringify(bundle.contextBlobs, null, 2)
    )
  );
}

// ── Reads (synchronous against memory) ────────────────────────────────────────

export function getUserSettings(): UserSettings {
  return store().userSettings;
}
export function getProviderKeys(): ProviderKey[] {
  return store().providerKeys;
}
export function getProviderKey(providerId: string): ProviderKey | undefined {
  return store().providerKeys.find((k) => k.providerId === providerId);
}
export function getCustomModels(): CustomModel[] {
  return store().customModels;
}
export function getCustomModelById(id: string): CustomModel | undefined {
  return store().customModels.find((m) => m.id === id);
}
export function listDiscussions(limit = 50): Discussion[] {
  return store().discussions.slice(0, limit);
}
export function getDiscussionById(id: string): Discussion | undefined {
  return store().discussions.find((d) => d.id === id);
}
export function getMessagesForDiscussion(id: string): Message[] {
  return store()
    .messages.filter((m) => m.discussionId === id)
    .sort((a, b) => a.round - b.round || a.createdAt.localeCompare(b.createdAt));
}
export function getFinalResult(id: string): FinalResult | undefined {
  return store().finalResults.find((r) => r.discussionId === id);
}
export function getAttachments(ids: string[]): AttachmentRecord[] {
  const s = store();
  return ids
    .map((id) => s.attachments.find((a) => a.id === id))
    .filter((a): a is AttachmentRecord => !!a);
}
export function getAttachment(id: string): AttachmentRecord | undefined {
  return store().attachments.find((a) => a.id === id);
}
export function getBuildFiles(discussionId: string): BuildFileRecord[] {
  return store().buildFiles.filter((f) => f.discussionId === discussionId);
}
export function getBuildCheckpoint(discussionId: string): BuildCheckpoint | undefined {
  return store().buildCheckpoints?.find((c) => c.discussionId === discussionId);
}
export function getBuildCheckpoints(): BuildCheckpoint[] {
  const s = store();
  s.buildCheckpoints ??= [];
  return s.buildCheckpoints;
}
export function getContextBlob(id: string): ContextBlob | undefined {
  return (store().contextBlobs ?? []).find((blob) => blob.id === id);
}
export function getContextBlobsForDiscussion(discussionId: string): ContextBlob[] {
  return (store().contextBlobs ?? []).filter(
    (blob) => blob.discussionId === discussionId
  );
}
export function getBuildMemory(id: string): BuildMemoryRecord | undefined {
  return (store().buildMemories ?? []).find((memory) => memory.id === id);
}
export function listBuildMemories(projectKey: string): BuildMemoryRecord[] {
  return (store().buildMemories ?? [])
    .filter((memory) => memory.projectKey === projectKey)
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}
export function listActiveBuildMemories(projectKey: string): BuildMemoryRecord[] {
  return listBuildMemories(projectKey).filter(isActiveBuildMemory);
}
export function getBenchmarkSuites(): BenchmarkSuite[] {
  const s = store();
  s.benchmarkSuites ??= [];
  return s.benchmarkSuites;
}
export function getBenchmarkRuns(): BenchmarkRun[] {
  const s = store();
  s.benchmarkRuns ??= [];
  return s.benchmarkRuns;
}
export function getBenchmarkResultSets(): BenchmarkResultSet[] {
  const s = store();
  s.benchmarkResultSets ??= [];
  return s.benchmarkResultSets;
}
export function getBenchmarkCases(): BenchmarkCase[] {
  const s = store();
  s.benchmarkCases ??= [];
  return s.benchmarkCases;
}
export function getBenchmarkCaseV2(): BenchmarkCaseV2[] {
  const s = store();
  s.benchmarkCaseV2 ??= [];
  return s.benchmarkCaseV2;
}
export function getBenchmarkAttempts(): BenchmarkAttempt[] {
  const s = store();
  s.benchmarkAttempts ??= [];
  return s.benchmarkAttempts;
}
export function getBenchmarkAttemptsV2(): BenchmarkAttemptV2[] {
  const s = store();
  s.benchmarkAttemptsV2 ??= [];
  return s.benchmarkAttemptsV2;
}
export function getBenchmarkMetricValues(): BenchmarkMetricValue[] {
  const s = store();
  s.benchmarkMetricValues ??= [];
  return s.benchmarkMetricValues;
}
export function getBenchmarkArtifacts(): BenchmarkArtifact[] {
  const s = store();
  s.benchmarkArtifacts ??= [];
  return s.benchmarkArtifacts;
}
export function getBenchmarkFailures(): BenchmarkFailure[] {
  const s = store();
  s.benchmarkFailures ??= [];
  return s.benchmarkFailures;
}
export function getBenchmarkTraces(): BenchmarkModelCallTrace[] {
  const s = store();
  s.benchmarkTraces ??= [];
  return s.benchmarkTraces;
}
export function getBenchmarkRunEvents(): BenchmarkRunEvent[] {
  const s = store();
  s.benchmarkRunEvents ??= [];
  return s.benchmarkRunEvents;
}
export function getBenchmarkToolCallTraces(): BenchmarkToolCallTrace[] {
  const s = store();
  s.benchmarkToolCallTraces ??= [];
  return s.benchmarkToolCallTraces;
}
export function getBenchmarkVerifierResults(): BenchmarkVerifierResult[] {
  const s = store();
  s.benchmarkVerifierResults ??= [];
  return s.benchmarkVerifierResults;
}
export function getBenchmarkTeamCompositions(): BenchmarkTeamComposition[] {
  const s = store();
  s.benchmarkTeamCompositions ??= [];
  return s.benchmarkTeamCompositions;
}
export function getBenchmarkHarnessCertifications(): HarnessCertificationResult[] {
  const s = store();
  s.benchmarkHarnessCertifications ??= [];
  return s.benchmarkHarnessCertifications;
}
export function getModelStats(): ModelBuildStat[] {
  return (store().modelStats ?? []).map(normalizeModelStat);
}
export function resetModelStats(modelId?: string): void {
  const s = store();
  s.modelStats = modelId
    ? (s.modelStats ?? []).filter((m) => m.modelId !== modelId)
    : [];
  schedulePersist();
}

// ── Writes (mutate memory, schedule persist) ──────────────────────────────────

export function insertDiscussion(d: Discussion): void {
  store().discussions.unshift(d);
  schedulePersist();
}
export function updateDiscussion(id: string, patch: Partial<Discussion>): void {
  const s = store();
  const i = s.discussions.findIndex((d) => d.id === id);
  if (i >= 0) {
    s.discussions[i] = { ...s.discussions[i], ...patch };
    schedulePersist();
  }
}
export function deleteDiscussion(id: string): void {
  const s = store();
  const discussion = s.discussions.find((d) => d.id === id);
  const removedAttachmentIds = new Set(parseJsonStringArray(discussion?.attachmentIds));
  s.discussions = s.discussions.filter((d) => d.id !== id);
  s.messages = s.messages.filter((m) => m.discussionId !== id);
  s.finalResults = s.finalResults.filter((r) => r.discussionId !== id);
  s.buildFiles = s.buildFiles.filter((f) => f.discussionId !== id);
  s.buildCheckpoints = (s.buildCheckpoints ?? []).filter(
    (c) => c.discussionId !== id
  );
  s.contextBlobs = (s.contextBlobs ?? []).filter(
    (blob) => blob.discussionId !== id
  );
  s.buildMemories = (s.buildMemories ?? []).filter(
    (memory) => memory.discussionId !== id
  );
  const stillReferencedAttachmentIds = referencedAttachmentIds(s);
  s.attachments = s.attachments.filter(
    (attachment) =>
      !removedAttachmentIds.has(attachment.id) ||
      stillReferencedAttachmentIds.has(attachment.id)
  );
  pendingDeletedDiscussionIds.add(id);
  schedulePersist();
}
/**
 * Fold one build's per-worker results into the global per-model stats. The
 * per-record arithmetic (including legacy-field normalization and token-total
 * summing) lives in {@link mergeModelStatsRecord} so it stays testable without
 * the store; this wrapper only handles find/insert and persistence.
 */
export function accumulateModelStats(input: {
  judgeModelId: string;
  workers: ModelStatDelta[];
}): void {
  const s = store();
  if (!s.modelStats) s.modelStats = []; // stores persisted before this field existed
  const now = new Date().toISOString();
  for (const d of input.workers) {
    if (d.attempts <= 0) continue;
    const prev = s.modelStats.find((m) => m.modelId === d.modelId);
    const merged = mergeModelStatsRecord(prev, d, input.judgeModelId, now);
    if (prev) s.modelStats[s.modelStats.indexOf(prev)] = merged;
    else s.modelStats.push(merged);
  }
  schedulePersist();
}

export function upsertBuildFile(rec: BuildFileRecord): void {
  const s = store();
  const i = s.buildFiles.findIndex(
    (f) => f.discussionId === rec.discussionId && f.path === rec.path
  );
  if (i >= 0) s.buildFiles[i] = rec;
  else s.buildFiles.push(rec);
  schedulePersist();
}
export function upsertBuildCheckpoint(checkpoint: BuildCheckpoint): void {
  const s = store();
  if (!s.buildCheckpoints) s.buildCheckpoints = [];
  const i = s.buildCheckpoints.findIndex(
    (c) => c.discussionId === checkpoint.discussionId
  );
  if (i >= 0) s.buildCheckpoints[i] = checkpoint;
  else s.buildCheckpoints.push(checkpoint);
  schedulePersist();
}
export function upsertContextBlob(blob: ContextBlob): void {
  const s = store();
  if (!s.contextBlobs) s.contextBlobs = [];
  const existing = s.contextBlobs.findIndex((item) => item.id === blob.id);
  if (existing >= 0) s.contextBlobs[existing] = blob;
  else s.contextBlobs.push(blob);
  schedulePersist();
}
export function upsertBuildMemory(record: BuildMemoryRecord): void {
  if (record.evidence.length === 0) return;
  const s = store();
  if (!s.buildMemories) s.buildMemories = [];
  const existing = s.buildMemories.findIndex((item) => item.id === record.id);
  if (existing >= 0) {
    s.buildMemories[existing] = mergeBuildMemoryRecord(
      s.buildMemories[existing],
      record
    );
  } else {
    s.buildMemories.push(record);
  }
  enforceBuildMemoryCap(s);
  schedulePersist();
}

function enforceBuildMemoryCap(s: ClientStore): void {
  if ((s.buildMemories ?? []).length > 500) {
    s.buildMemories = s.buildMemories
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, 500);
  }
}
export function updateBuildMemoryStatus(
  id: string,
  status: BuildMemoryStatus
): void {
  const s = store();
  if (!s.buildMemories) s.buildMemories = [];
  const existing = s.buildMemories.findIndex((item) => item.id === id);
  if (existing < 0) return;
  s.buildMemories[existing] = {
    ...s.buildMemories[existing],
    status,
    updatedAt: new Date().toISOString(),
  };
  schedulePersist();
}
export function migrateBuildMemoriesProjectKey(
  oldProjectKey: string,
  newProjectKey: string
): void {
  if (!oldProjectKey || !newProjectKey || oldProjectKey === newProjectKey) return;
  const s = store();
  if (!s.buildMemories) s.buildMemories = [];
  const moving = s.buildMemories.filter(
    (memory) => memory.projectKey === oldProjectKey
  );
  if (moving.length === 0) return;
  s.buildMemories = s.buildMemories.filter(
    (memory) => memory.projectKey !== oldProjectKey
  );
  for (const memory of moving) {
    const rekeyed = rekeyBuildMemoryRecord(memory, newProjectKey);
    const existing = s.buildMemories.findIndex((item) => item.id === rekeyed.id);
    if (existing >= 0) {
      s.buildMemories[existing] = mergeBuildMemoryRecord(
        s.buildMemories[existing],
        rekeyed
      );
    } else {
      s.buildMemories.push(rekeyed);
    }
  }
  enforceBuildMemoryCap(s);
  schedulePersist();
}
export function deleteBuildCheckpoint(discussionId: string): void {
  const s = store();
  s.buildCheckpoints = (s.buildCheckpoints ?? []).filter(
    (c) => c.discussionId !== discussionId
  );
  schedulePersist();
}
function upsertById<T extends { id: string }>(records: T[], record: T): void {
  const i = records.findIndex((item) => item.id === record.id);
  if (i >= 0) records[i] = record;
  else records.push(record);
}

function removeWhere<T>(records: T[], predicate: (record: T) => boolean): number {
  let removed = 0;
  for (let index = records.length - 1; index >= 0; index--) {
    if (predicate(records[index])) {
      records.splice(index, 1);
      removed++;
    }
  }
  if (removed > 0) schedulePersist();
  return removed;
}

export function upsertBenchmarkSuite(record: BenchmarkSuite): void {
  upsertById(getBenchmarkSuites(), record);
  schedulePersist();
}
export function upsertBenchmarkRun(record: BenchmarkRun): void {
  upsertById(getBenchmarkRuns(), record);
  schedulePersist();
}
export function upsertBenchmarkResultSet(record: BenchmarkResultSet): void {
  upsertById(getBenchmarkResultSets(), record);
  schedulePersist();
}
export function deleteBenchmarkResultSetById(resultSetId: string): number {
  return removeWhere(getBenchmarkResultSets(), (record) => record.id === resultSetId);
}
export function upsertBenchmarkCase(record: BenchmarkCase): void {
  upsertById(getBenchmarkCases(), record);
  schedulePersist();
}
export function upsertBenchmarkCaseV2(record: BenchmarkCaseV2): void {
  upsertById(getBenchmarkCaseV2(), record);
  schedulePersist();
}
export function upsertBenchmarkAttempt(record: BenchmarkAttempt): void {
  upsertById(getBenchmarkAttempts(), record);
  schedulePersist();
}
export function upsertBenchmarkAttemptV2(record: BenchmarkAttemptV2): void {
  upsertById(getBenchmarkAttemptsV2(), record);
  schedulePersist();
}
export function upsertBenchmarkMetricValue(record: BenchmarkMetricValue): void {
  upsertById(getBenchmarkMetricValues(), record);
  schedulePersist();
}
export function upsertBenchmarkArtifact(record: BenchmarkArtifact): void {
  upsertById(getBenchmarkArtifacts(), record);
  schedulePersist();
}
export function upsertBenchmarkFailure(record: BenchmarkFailure): void {
  upsertById(getBenchmarkFailures(), record);
  schedulePersist();
}
export function upsertBenchmarkTrace(record: BenchmarkModelCallTrace): void {
  upsertById(getBenchmarkTraces(), record);
  schedulePersist();
}
export function upsertBenchmarkRunEvent(record: BenchmarkRunEvent): void {
  upsertById(getBenchmarkRunEvents(), record);
  schedulePersist();
}
export function upsertBenchmarkToolCallTrace(record: BenchmarkToolCallTrace): void {
  upsertById(getBenchmarkToolCallTraces(), record);
  schedulePersist();
}
export function upsertBenchmarkVerifierResult(
  record: BenchmarkVerifierResult
): void {
  upsertById(getBenchmarkVerifierResults(), record);
  schedulePersist();
}
export function upsertBenchmarkTeamComposition(
  record: BenchmarkTeamComposition
): void {
  upsertById(getBenchmarkTeamCompositions(), record);
  schedulePersist();
}
export function upsertBenchmarkHarnessCertification(
  record: HarnessCertificationResult
): void {
  upsertById(getBenchmarkHarnessCertifications(), record);
  schedulePersist();
}
export function deleteBenchmarkRunById(runId: string): number {
  return removeWhere(getBenchmarkRuns(), (record) => record.id === runId);
}
export function deleteBenchmarkAttemptV2ById(attemptId: string): number {
  return removeWhere(getBenchmarkAttemptsV2(), (record) => record.id === attemptId);
}
export function deleteBenchmarkAttemptsV2ByRunId(runId: string): number {
  return removeWhere(getBenchmarkAttemptsV2(), (record) => record.runId === runId);
}
export function deleteBenchmarkArtifactsByIds(artifactIds: Iterable<string>): number {
  const ids = new Set(Array.from(artifactIds).filter(Boolean));
  if (ids.size === 0) return 0;
  return removeWhere(getBenchmarkArtifacts(), (record) => ids.has(record.id));
}
export function deleteBenchmarkArtifactsByAttemptId(attemptId: string): number {
  return removeWhere(
    getBenchmarkArtifacts(),
    (record) => record.attemptId === attemptId
  );
}
export function deleteBenchmarkArtifactsByRunId(runId: string): number {
  return removeWhere(getBenchmarkArtifacts(), (record) => record.runId === runId);
}
export function deleteBenchmarkVerifierResultsByAttemptId(
  attemptId: string
): number {
  return removeWhere(
    getBenchmarkVerifierResults(),
    (record) => record.attemptId === attemptId
  );
}
export function deleteBenchmarkFailuresByAttemptId(attemptId: string): number {
  return removeWhere(
    getBenchmarkFailures(),
    (record) => record.attemptId === attemptId
  );
}
export function deleteBenchmarkFailuresByRunId(runId: string): number {
  return removeWhere(getBenchmarkFailures(), (record) => record.runId === runId);
}
export function deleteBenchmarkTracesByAttemptId(attemptId: string): number {
  return removeWhere(getBenchmarkTraces(), (record) => record.attemptId === attemptId);
}
export function deleteBenchmarkTracesByRunId(runId: string): number {
  return removeWhere(getBenchmarkTraces(), (record) => record.runId === runId);
}
export function deleteBenchmarkRunEventsByAttemptId(attemptId: string): number {
  return removeWhere(
    getBenchmarkRunEvents(),
    (record) => record.attemptId === attemptId
  );
}
export function deleteBenchmarkToolCallTracesByAttemptId(
  attemptId: string
): number {
  return removeWhere(
    getBenchmarkToolCallTraces(),
    (record) => record.attemptId === attemptId
  );
}
/**
 * Wipe a discussion's run output (model messages, final result, persisted
 * build files) for a from-scratch restart. User notes are kept — the next run
 * still has to honor them. Files already written to disk are untouched.
 */
export function clearDiscussionRun(id: string): void {
  const s = store();
  s.messages = s.messages.filter(
    (m) => m.discussionId !== id || m.role === "user"
  );
  s.finalResults = s.finalResults.filter((r) => r.discussionId !== id);
  s.buildFiles = s.buildFiles.filter((f) => f.discussionId !== id);
  s.buildCheckpoints = (s.buildCheckpoints ?? []).filter(
    (c) => c.discussionId !== id
  );
  s.contextBlobs = (s.contextBlobs ?? []).filter(
    (blob) => blob.discussionId !== id
  );
  schedulePersist();
}

export function clearFinalResult(id: string): void {
  const s = store();
  s.finalResults = s.finalResults.filter((r) => r.discussionId !== id);
  schedulePersist();
}

export function insertMessage(m: Message): void {
  store().messages.push(m);
  schedulePersist();
}
export function insertFinalResult(r: FinalResult): void {
  const s = store();
  const i = s.finalResults.findIndex((x) => x.discussionId === r.discussionId);
  if (i >= 0) s.finalResults[i] = r;
  else s.finalResults.push(r);
  schedulePersist();
}
export function upsertProviderKey(k: ProviderKey): void {
  const s = store();
  const i = s.providerKeys.findIndex((x) => x.providerId === k.providerId);
  if (i >= 0) s.providerKeys[i] = k;
  else s.providerKeys.push(k);
  schedulePersist();
}
export function updateProviderKey(
  providerId: string,
  patch: Partial<ProviderKey>
): void {
  const s = store();
  const i = s.providerKeys.findIndex((x) => x.providerId === providerId);
  if (i >= 0) {
    s.providerKeys[i] = { ...s.providerKeys[i], ...patch };
    schedulePersist();
  }
}
export function updateUserSettings(patch: Partial<UserSettings>): void {
  const s = store();
  s.userSettings = { ...s.userSettings, ...patch };
  schedulePersist();
}
export function addCustomModel(m: CustomModel): void {
  store().customModels.push(m);
  schedulePersist();
}
export function updateCustomModel(id: string, patch: Partial<CustomModel>): void {
  const s = store();
  const i = s.customModels.findIndex((x) => x.id === id);
  if (i >= 0) {
    s.customModels[i] = { ...s.customModels[i], ...patch };
    schedulePersist();
  }
}
export function deleteCustomModel(id: string): void {
  const s = store();
  s.customModels = s.customModels.filter((m) => m.id !== id);
  schedulePersist();
}

// ── The AIBoard home mirror (HM4b, plan §6.1 and §9 "Old Runners") ───────────
//
// Settings and keys live in the AIBoard home, read through the connected
// Runner. Once the page has read it, the store's provider rows, custom models
// and home-owned settings fields show the home (the mirror), so the
// synchronous readers keep working. The mirror is never persisted: the store
// keeps saving what this browser had (`browserHomeFields`), from which the old
// secrets are removed after the first home read. Only lib/client/home-client.ts
// changes the mirror (scripts/test-settings-home.mts).

/** UserSettings fields the AIBoard home owns (§5.8); `toolRuntime` only for its remoteMcpServer and openaiFileSearch. */
export const HOME_OWNED_USER_SETTINGS_FIELDS = [
  "defaultEffort", "defaultMode", "judgeModelId", "defaultVerbosity", "defaultStyleNote",
  "defaultReasoningEffort", "defaultBuildRunPolicy", "defaultBuildSkillMode", "defaultBuildBudgetUsd",
  "defaultBuildTimeLimitMinutes", "defaultBuildAlwaysRequireIndependentVerifier",
  "modelPricingOverrides", "modelContextOverrides", "discoveredModelMetadata", "providerToolCapabilityEvidence",
  "modelCapabilityProfiles", "openAIConnectionMode", "toolRuntime",
] as const;
/** UserSettings fields that stay in each browser: they name a browser or a Runner, not a user. */
export const BROWSER_OWNED_USER_SETTINGS_FIELDS = ["id", "chatDefaultApplied", "benchmarkRunner"] as const;

/** What the home holds, in the store's shapes. Secrets are never part of it. */
export interface HomeMirror {
  providerKeys: ProviderKey[];
  customModels: CustomModel[];
  /** Home-owned UserSettings fields; `toolRuntime` holds only remoteMcpServer and openaiFileSearch. */
  settings: Partial<UserSettings>;
}

interface BrowserHomeFields {
  providerKeys: ProviderKey[];
  customModels: CustomModel[];
  settings: Partial<UserSettings>;
}

let homeMirror: HomeMirror | null = null;
let browserHomeFields: BrowserHomeFields | null = null;
const homeMirrorListeners = new Set<() => void>();

function pickHomeOwnedSettings(settings: UserSettings): Partial<UserSettings> {
  const picked: Record<string, unknown> = {};
  for (const field of HOME_OWNED_USER_SETTINGS_FIELDS) {
    const value = (settings as unknown as Record<string, unknown>)[field];
    if (value !== undefined) picked[field] = structuredClone(value);
  }
  return picked as Partial<UserSettings>;
}

/** The browser's own fields of `base` with the home-owned fields of `home`. */
function withHomeOwnedSettings(base: UserSettings, home: Partial<UserSettings>): UserSettings {
  const next: Record<string, unknown> = { ...base };
  const source = home as Record<string, unknown>;
  // A field the home has not set takes the app's default, never this browser's old value (OD-26: start fresh).
  const defaults = DEFAULT_STORE.userSettings as unknown as Record<string, unknown>;
  for (const field of HOME_OWNED_USER_SETTINGS_FIELDS) {
    if (field === "toolRuntime") continue;
    const value = source[field] !== undefined ? source[field] : defaults[field];
    if (value === undefined) delete next[field];
    else next[field] = structuredClone(value);
  }
  const runner = base.toolRuntime?.runner;
  const runtime = { ...(home.toolRuntime ?? {}) };
  delete runtime.runner;
  next.toolRuntime = { ...runtime, ...(runner !== undefined ? { runner } : {}) };
  return next as unknown as UserSettings;
}

function overlayHomeMirror(target: ClientStore): void {
  if (!homeMirror) return;
  target.providerKeys = structuredClone(homeMirror.providerKeys);
  target.customModels = structuredClone(homeMirror.customModels);
  target.userSettings = withHomeOwnedSettings(target.userSettings, homeMirror.settings);
}

/** A store just loaded or replaced keeps showing the mirror; a loaded one's fields become this browser's own copy. */
function adoptLoadedStoreUnderMirror(target: ClientStore, adoptBrowserFields: boolean): void {
  if (!homeMirror) return;
  if (adoptBrowserFields || !browserHomeFields) {
    browserHomeFields = {
      providerKeys: structuredClone(target.providerKeys),
      customModels: structuredClone(target.customModels),
      settings: pickHomeOwnedSettings(target.userSettings),
    };
  }
  overlayHomeMirror(target);
}

function notifyHomeMirror(): void {
  for (const listener of Array.from(homeMirrorListeners)) {
    try {
      listener();
    } catch {
      // A listener must not break the mirror.
    }
  }
}

/**
 * Shows the AIBoard home in the store (home client only). The first call keeps
 * what this browser had for those fields as its own, persisted copy.
 */
export function applyHomeMirror(mirror: HomeMirror): void {
  const s = store();
  if (!browserHomeFields) {
    browserHomeFields = {
      providerKeys: structuredClone(s.providerKeys),
      customModels: structuredClone(s.customModels),
      settings: pickHomeOwnedSettings(s.userSettings),
    };
  }
  homeMirror = structuredClone(mirror);
  overlayHomeMirror(s);
  notifyHomeMirror();
}

export function isHomeMirrorActive(): boolean {
  return homeMirror !== null;
}

/** Called when the home mirror changes, so views re-read the store. */
export function onHomeMirrorChange(listener: () => void): () => void {
  homeMirrorListeners.add(listener);
  return () => {
    homeMirrorListeners.delete(listener);
  };
}

/**
 * Removes the old secrets from this browser's own copy (§9 "Old Runners"): every
 * provider row (keys and manual account-peer connections), every custom model's
 * key, and the remote MCP server's token. The Runner connections
 * (`toolRuntime.runner`, `benchmarkRunner`) stay. It runs only after the first
 * home read, so it does nothing before the mirror is shown. Returns whether
 * anything changed.
 */
export function removeOldBrowserSecrets(): boolean {
  const target = browserHomeFields;
  if (!target) return false;
  let changed = target.providerKeys.length > 0;
  target.providerKeys = [];
  target.customModels = target.customModels.map((model) => {
    if (model.apiKey === undefined && !model.encryptedKey && !model.iv && !model.authTag && !model.hasKey) return model;
    changed = true;
    const rest: Record<string, unknown> = { ...model };
    for (const field of ["apiKey", "encryptedKey", "iv", "authTag"]) delete rest[field];
    return { ...(rest as unknown as CustomModel), hasKey: false };
  });
  const remote = target.settings.toolRuntime?.remoteMcpServer;
  if (remote && remote.authorizationToken !== undefined) {
    const rest: Record<string, unknown> = { ...remote };
    delete rest.authorizationToken;
    target.settings = {
      ...target.settings,
      toolRuntime: { ...target.settings.toolRuntime, remoteMcpServer: rest as unknown as typeof remote },
    };
    changed = true;
  }
  if (changed) schedulePersist();
  return changed;
}

/** The browser-owned settings (never in the home): this browser's Benchmark Runner connection. */
export function updateBrowserSettings(patch: Pick<Partial<UserSettings>, "benchmarkRunner">): void {
  const s = store();
  s.userSettings = { ...s.userSettings, ...patch };
  schedulePersist();
}

/** The Tools tab's Runner connection: it names a Runner, not a user, so it stays in this browser. */
export function updateBrowserToolRuntimeRunner(runner: NonNullable<UserSettings["toolRuntime"]>["runner"]): void {
  // A launcher session's connection is never stored (its token is tab-scoped).
  if (isLauncherRunnerSettings(runner)) return;
  const s = store();
  s.userSettings = { ...s.userSettings, toolRuntime: { ...(s.userSettings.toolRuntime ?? {}), runner } };
  schedulePersist();
}
export function addAttachment(a: AttachmentRecord): void {
  store().attachments.push(a);
  schedulePersist();
}
export function deleteAttachmentRecord(id: string): void {
  const s = store();
  s.attachments = s.attachments.filter((a) => a.id !== id);
  schedulePersist();
}

// ── Import / export / config ──────────────────────────────────────────────────

/** Replace the whole store (used by the one-time import from the server). */
export function replaceStore(data: Partial<ClientStore>): void {
  initGeneration++;
  memory = migrateClientStoreModelSelections(hydrateStore(data)).store;
  // Under the home mirror the replaced store keeps showing the home, and this
  // browser's own copy of the home-owned fields stays as it was.
  adoptLoadedStoreUnderMirror(memory, false);
  notifyReady();
  schedulePersist();
}

export function exportStore(): ClientStore {
  return store();
}

/** A copy of `data` without any secret: provider keys and runner tokens, custom-model keys, the remote MCP token (§6.1 "Import and export"). */
export function withoutSecrets<T extends Partial<ClientStore>>(data: T): T {
  const next = structuredClone(data) as T & Partial<ClientStore>;
  if (next.providerKeys) {
    next.providerKeys = next.providerKeys.map((key) => {
      const rest: Record<string, unknown> = { ...key };
      for (const field of ["apiKey", "runnerToken", "encryptedKey", "iv", "authTag"]) delete rest[field];
      return { ...(rest as unknown as ProviderKey), runnerToken: null, runnerTokenHint: null };
    });
  }
  if (next.customModels) {
    next.customModels = next.customModels.map((model) => {
      const rest: Record<string, unknown> = { ...model };
      for (const field of ["apiKey", "encryptedKey", "iv", "authTag"]) delete rest[field];
      return { ...(rest as unknown as CustomModel), hasKey: false };
    });
  }
  const remote = next.userSettings?.toolRuntime?.remoteMcpServer;
  if (next.userSettings && remote && remote.authorizationToken !== undefined) {
    const rest: Record<string, unknown> = { ...remote };
    delete rest.authorizationToken;
    next.userSettings = {
      ...next.userSettings,
      toolRuntime: { ...next.userSettings.toolRuntime, remoteMcpServer: rest as unknown as typeof remote },
    };
  }
  return next;
}

export async function saveBenchmarkRunBlob(
  runId: string,
  plaintextJson: string
): Promise<void> {
  // An in-app write already merged this run's records into memory, so mark it
  // merged: a later rescan must not re-count it as a newly discovered file.
  mergedBenchmarkRunIds.add(runId);
  corruptBenchmarkRunIds.delete(runId);
  if (benchmarkRunBlobStorageForTests) {
    benchmarkRunBlobStorageForTests.set(runId, plaintextJson);
    return;
  }
  if (!adapter) return;
  const currentAdapter = adapter;
  if (config.encryptionEnabled && !isUnlocked()) {
    throw new Error("Unlock storage before saving benchmark data.");
  }
  const blob = config.encryptionEnabled
    ? JSON.stringify(await wrap(plaintextJson, true))
    : plaintextJson;
  await serializeAdapterWrite(() => currentAdapter.saveBenchmarkRun(runId, blob));
}

export interface BenchmarkRunBlobSnapshot {
  runId: string;
  raw: string | null;
  merged: boolean;
  corrupt: boolean;
}

/**
 * Captures the exact durable bytes and tracking state for a bounded set of
 * benchmark run blobs. Import uses this before its first write so a later
 * failure can compensate every earlier overwrite or creation.
 */
export async function snapshotBenchmarkRunBlobs(
  runIds: Iterable<string>
): Promise<BenchmarkRunBlobSnapshot[]> {
  const uniqueRunIds = Array.from(
    new Set(Array.from(runIds).filter(Boolean))
  );
  return Promise.all(
    uniqueRunIds.map(async (runId) => ({
      runId,
      raw: benchmarkRunBlobStorageForTests
        ? benchmarkRunBlobStorageForTests.get(runId) ?? null
        : adapter
          ? await adapter.loadBenchmarkRun(runId)
          : null,
      merged: mergedBenchmarkRunIds.has(runId),
      corrupt: corruptBenchmarkRunIds.has(runId),
    }))
  );
}

/**
 * Restores an exact snapshot captured by snapshotBenchmarkRunBlobs. All
 * entries are attempted so one rollback error does not strand unrelated
 * earlier writes without a restoration attempt.
 */
export async function restoreBenchmarkRunBlobs(
  snapshots: readonly BenchmarkRunBlobSnapshot[]
): Promise<void> {
  const errors: unknown[] = [];
  for (const snapshot of snapshots) {
    try {
      if (benchmarkRunBlobStorageForTests) {
        if (snapshot.raw === null) {
          benchmarkRunBlobStorageForTests.delete(snapshot.runId);
        } else {
          benchmarkRunBlobStorageForTests.set(snapshot.runId, snapshot.raw);
        }
      } else if (adapter) {
        const currentAdapter = adapter;
        await serializeAdapterWrite(() =>
          snapshot.raw === null
            ? currentAdapter.deleteBenchmarkRun(snapshot.runId)
            : currentAdapter.saveBenchmarkRun(snapshot.runId, snapshot.raw)
        );
      }
      if (snapshot.merged) mergedBenchmarkRunIds.add(snapshot.runId);
      else mergedBenchmarkRunIds.delete(snapshot.runId);
      if (snapshot.corrupt) corruptBenchmarkRunIds.add(snapshot.runId);
      else corruptBenchmarkRunIds.delete(snapshot.runId);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      "Failed to restore benchmark run blobs after an interrupted import."
    );
  }
}

export async function deleteBenchmarkRunBlob(runId: string): Promise<void> {
  mergedBenchmarkRunIds.delete(runId);
  corruptBenchmarkRunIds.delete(runId);
  if (benchmarkRunBlobStorageForTests) {
    benchmarkRunBlobStorageForTests.delete(runId);
    return;
  }
  if (!adapter) return;
  const currentAdapter = adapter;
  await serializeAdapterWrite(() => currentAdapter.deleteBenchmarkRun(runId));
}

export interface ClearAllBenchmarkDataResult {
  /** Per-run benchmark blob files deleted via the storage adapter. */
  runFiles: number;
  /** In-memory benchmark records (v1 + v2) removed across every array. */
  records: number;
}

/**
 * Wipe every benchmark record: all per-run blob files, the merged-run/corrupt
 * tracking, and every in-memory benchmark array (v1 lab records + v2 certified
 * records). Persists afterwards so a subsequent rescan resurrects nothing.
 *
 * Scope: benchmark evidence ONLY. Game sessions/match records, build
 * checkpoints/files/memories, model (Build Lab) stats, discussions/messages,
 * provider settings, and attachments are untouched.
 */
export async function clearAllBenchmarkData(): Promise<ClearAllBenchmarkDataResult> {
  const s = store();

  const records = BENCHMARK_STORE_KEYS.reduce(
    (sum, key) => sum + (s[key]?.length ?? 0),
    0
  );

  // Delete every run blob the adapter knows about (idb keys / FS run files).
  // Use the file ids straight from the source so orphaned blobs whose records
  // never merged (e.g. a corrupt file) are cleaned up too.
  const runFileIds = await listBenchmarkRunFileIds();
  let runFiles = 0;
  for (const runId of runFileIds) {
    await deleteBenchmarkRunBlob(runId);
    runFiles += 1;
  }

  // Empty every in-memory benchmark array in place so live references (the
  // `getBenchmark*` getters return the array itself) observe the clear.
  for (const key of BENCHMARK_STORE_KEYS) {
    (s[key] as unknown[]).length = 0;
  }

  // Belt and suspenders: drop any tracking for ids that were never files.
  mergedBenchmarkRunIds.clear();
  corruptBenchmarkRunIds.clear();

  schedulePersist();
  await flush();

  return { runFiles, records };
}

export function __enableBenchmarkRunBlobStorageForTests(): void {
  benchmarkRunBlobStorageForTests = new Map();
  mergedBenchmarkRunIds.clear();
  corruptBenchmarkRunIds.clear();
}

/** Test helper: inject (or clear) the storage adapter so tests can exercise the
 * real adapter-write path (e.g. write serialization) without a browser. */
export function __setAdapterForTests(next: StorageAdapter | null): void {
  adapter = next;
}

/** Test helper: writes a raw run blob directly, bypassing the in-app save path
 * (simulates a file that appeared after init, e.g. another tab / synced folder). */
export function __setBenchmarkRunBlobRawForTests(runId: string, raw: string): void {
  if (!benchmarkRunBlobStorageForTests) {
    benchmarkRunBlobStorageForTests = new Map();
  }
  benchmarkRunBlobStorageForTests.set(runId, raw);
}

export function __getBenchmarkRunBlobsForTests(): Record<string, string> {
  return Object.fromEntries(benchmarkRunBlobStorageForTests ?? []);
}

export function __exportClientStoreForPersistenceForTests(): ClientStore {
  return clientStoreForMainPersistence(store());
}

export function __resetClientStoreForTests(data: Partial<ClientStore> = {}): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  initGeneration++;
  memory = migrateClientStoreModelSelections(hydrateStore(data)).store;
  adapter = null;
  initPromise = null;
  runnerSyncPromise = null;
  config = { kind: "indexeddb", encryptionEnabled: false };
  pendingDeletedDiscussionIds.clear();
  mergedBenchmarkRunIds.clear();
  corruptBenchmarkRunIds.clear();
  homeMirror = null;
  browserHomeFields = null;
  notifyReady();
}

export function __clearClientStoreForTests(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  initGeneration++;
  memory = null;
  adapter = null;
  initPromise = null;
  runnerSyncPromise = null;
  config = { kind: "indexeddb", encryptionEnabled: false };
  benchmarkRunBlobStorageForTests = null;
  homeMirror = null;
  browserHomeFields = null;
  pendingDeletedDiscussionIds.clear();
  mergedBenchmarkRunIds.clear();
  corruptBenchmarkRunIds.clear();
}

export async function __loadClientStoreFromAdapterForTests(
  next: StorageAdapter
): Promise<{ needsPassphrase: boolean }> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  initGeneration++;
  memory = null;
  adapter = next;
  initPromise = null;
  config = { kind: next.kind, encryptionEnabled: false };
  pendingDeletedDiscussionIds.clear();
  const raw = await next.load();
  const envelope = raw ? parseEnvelope(raw) : null;
  // As loadStore: an encrypted envelope keeps the store encrypted until the user decides (OD-28).
  if (envelope?.encrypted) config = { kind: next.kind, encryptionEnabled: true, salt: envelope.salt };
  const persisted = raw
    ? envelope
      ? JSON.parse(await unwrap(envelope))
      : JSON.parse(raw)
    : {};
  const benchmarkData = await loadBenchmarkStoreFields();
  const loaded = await loadDiscussionStoreFields(
    hydrateStore(stripBenchmarkStoreFields(persisted))
  );
  const migration = migrateClientStoreModelSelections(
    mergeBenchmarkStoreFields(loaded, benchmarkData)
  );
  memory = migration.store;
  await runBenchmarkResultSetDeletionRecovery();
  notifyReady();
  notifyEncryptedStoreChange();
  if (migration.changed || persistedHasLauncherRunner(persisted)) schedulePersist();
  return { needsPassphrase: false };
}

export async function __switchClientStoreAdapterForTests(
  next: StorageAdapter
): Promise<StorageSwitchResult> {
  return switchClientStoreAdapter(
    next,
    { kind: next.kind, encryptionEnabled: false },
    false
  );
}

export async function __setClientStorePassphraseForTests(
  passphrase: string
): Promise<string> {
  return setCryptoPassphrase(passphrase);
}

export async function __unlockClientStoreForTests(
  passphrase: string,
  saltB64: string
): Promise<void> {
  await unlockCrypto(passphrase, saltB64);
}

export function __lockClientStoreForTests(): void {
  lockCrypto();
}

/** Switch storage location / encryption and rewrite the current data there. */
export async function applyStorageConfig(next: StorageConfig): Promise<void> {
  config = next;
  await setStorageConfig(next);
  adapter = await createAdapter(next);
  await flush();
}

/** True while an encrypted store is open and not yet saved without encryption (OD-28). */
export function isEncryptedStorePendingPlainSave(): boolean {
  return config.encryptionEnabled && isUnlocked() && memory !== null;
}

/**
 * True when that open encrypted store holds changes nothing has written: they are
 * lost when the tab closes unless the user saves the store without encryption.
 */
export function hasUnsavedEncryptedStoreChanges(): boolean {
  return isEncryptedStorePendingPlainSave() && persistDirty;
}

const encryptedStoreListeners = new Set<() => void>();

function notifyEncryptedStoreChange(): void {
  for (const listener of [...encryptedStoreListeners]) {
    try {
      listener();
    } catch {
      // A listener's failure never blocks the store.
    }
  }
}

/** Called when the open encrypted store's pending or unsaved state may have changed. */
export function onEncryptedStoreChange(listener: () => void): () => void {
  encryptedStoreListeners.add(listener);
  return () => encryptedStoreListeners.delete(listener);
}

/**
 * The user confirmed: the unlocked store is saved without encryption, in the
 * same place (this browser or the picked folder), so its history survives (OD-28).
 */
export async function saveStoreWithoutEncryption(): Promise<void> {
  if (!config.encryptionEnabled) return;
  if (!isUnlocked() || !memory) throw new Error("Unlock the store with its passphrase first.");
  const next: StorageConfig = { ...config, encryptionEnabled: false, salt: undefined };
  config = next;
  await setStorageConfig(next);
  // The same place (this browser or the picked folder), now written plain.
  persistDirty = true;
  await flush();
  lockCrypto();
  notifyEncryptedStoreChange();
}

/**
 * The user declined. A picked folder is left untouched and the page starts a new
 * IndexedDB store; an encrypted IndexedDB store stays encrypted and locked.
 */
export async function declineEncryptedStore(): Promise<{ startedNewBrowserStore: boolean }> {
  if (!config.encryptionEnabled) return { startedNewBrowserStore: false };
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  lockCrypto();
  if (config.kind !== "filesystem") {
    initGeneration++;
    memory = null;
    notifyEncryptedStoreChange();
    return { startedNewBrowserStore: false };
  }
  memory = hydrateStore();
  const next: StorageConfig = { kind: "indexeddb", encryptionEnabled: false };
  const nextAdapter = await createAdapter(next);
  await switchClientStoreAdapter(nextAdapter, next, true);
  notifyEncryptedStoreChange();
  return { startedNewBrowserStore: true };
}

export interface StorageSwitchResult {
  loadedExisting: boolean;
  needsPassphrase: boolean;
}

/**
 * Switch storage locations without destroying an existing destination.
 * Existing data is authoritative and gets loaded; an empty destination receives
 * the current in-memory store.
 */
export async function switchStorageLocation(
  next: StorageConfig
): Promise<StorageSwitchResult> {
  await flush();
  const nextAdapter = await createAdapter(next);
  if (nextAdapter.kind !== next.kind) {
    throw new Error("The selected folder is not accessible with read/write permission. Your storage location has not changed.");
  }
  return switchClientStoreAdapter(nextAdapter, next, true);
}

interface AdapterProbeSnapshot {
  raw: string | null;
  discussionIds: string[];
  benchmarkRunIds: string[];
}

async function switchClientStoreAdapter(
  nextAdapter: StorageAdapter,
  requestedConfig: StorageConfig,
  persistConfig: boolean,
  preRead?: AdapterProbeSnapshot
): Promise<StorageSwitchResult> {
  const { raw, discussionIds, benchmarkRunIds } = preRead ?? (await (async () => {
    const [loadedRaw, loadedDiscussionIds, loadedBenchmarkRunIds] = await Promise.all([
      nextAdapter.load(),
      nextAdapter.listDiscussionIds(),
      nextAdapter.listBenchmarkRunIds(),
    ]);
    return {
      raw: loadedRaw,
      discussionIds: loadedDiscussionIds,
      benchmarkRunIds: loadedBenchmarkRunIds,
    };
  })());
  const loadedExisting =
    raw !== null || discussionIds.length > 0 || benchmarkRunIds.length > 0;

  const env = raw ? parseEnvelope(raw) : null;
  const resolvedConfig: StorageConfig = raw
    ? {
        ...requestedConfig,
        encryptionEnabled: env?.encrypted ?? false,
        salt: env?.encrypted ? env.salt : undefined,
      }
    : requestedConfig;

  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  initGeneration++;
  initPromise = null;
  pendingDeletedDiscussionIds.clear();
  adapter = nextAdapter;
  config = resolvedConfig;
  if (persistConfig) await setStorageConfig(resolvedConfig);

  if (!loadedExisting) {
    schedulePersist();
    await flush();
    return { loadedExisting: false, needsPassphrase: false };
  }

  if (env?.encrypted && !isUnlocked()) {
    memory = null;
    return { loadedExisting: true, needsPassphrase: true };
  }

  let persisted: Partial<ClientStore> = {};
  if (raw) {
    try {
      const json = env ? await unwrap(env) : raw;
      persisted = JSON.parse(json) as Partial<ClientStore>;
    } catch (error) {
      if (env?.encrypted) {
        memory = null;
        return { loadedExisting: true, needsPassphrase: true };
      }
      throw error;
    }
  }

  const hadLegacyBenchmarkData = hasBenchmarkStoreFields(persisted);
  const hadLegacyDiscussionData = hasDiscussionOwnedStoreFields(persisted);
  const benchmarkData = await loadBenchmarkStoreFields();
  const loaded = await loadDiscussionStoreFields(
    hydrateStore(stripBenchmarkStoreFields(persisted))
  );
  const migration = migrateClientStoreModelSelections(
    mergeBenchmarkStoreFields(loaded, benchmarkData)
  );
  memory = migration.store;
  adoptLoadedStoreUnderMirror(memory, true);
  await runBenchmarkResultSetDeletionRecovery();
  notifyReady();
  notifyEncryptedStoreChange();
  if (
    migration.changed ||
    hadLegacyBenchmarkData ||
    hadLegacyDiscussionData ||
    persistedHasLauncherRunner(persisted) ||
    raw === null
  ) {
    schedulePersist();
  }
  return { loadedExisting: true, needsPassphrase: false };
}

// ── Runner V2 workspace storage synchronization ───────────────────────────────

export interface ActiveStorageInfo {
  kind: StorageKind;
  label: string;
  rootPath: string | null;
}

export interface RunnerStorageSyncResult {
  connected: boolean;
  switched: boolean;
  loadedExisting: boolean;
  migratedLocal: boolean;
  rootPath: string | null;
}

let runnerSyncPromise: Promise<RunnerStorageSyncResult> | null = null;

/** Reflects the currently active live storage adapter without persisting runner state into IndexedDB. */
export function getActiveStorageInfo(): ActiveStorageInfo {
  if (adapter instanceof RunnerStorageAdapter) {
    return {
      kind: "runner",
      label: adapter.label(),
      rootPath: adapter.rootPath,
    };
  }
  if (adapter) {
    return {
      kind: adapter.kind,
      label: adapter.label(),
      rootPath: null,
    };
  }
  return {
    kind: config.kind === "runner" ? "indexeddb" : config.kind,
    label: config.kind === "filesystem" ? "Local folder" : "This browser (IndexedDB)",
    rootPath: null,
  };
}

function hasNonEmptyWorkData(data: ClientStore | null): boolean {
  if (!data) return false;
  return (
    data.discussions.length > 0 ||
    (data.benchmarkRuns?.length ?? 0) > 0 ||
    (data.benchmarkSuites?.length ?? 0) > 0 ||
    (data.modelStats?.length ?? 0) > 0 ||
    (data.buildMemories?.length ?? 0) > 0
  );
}

function buildMigrationBenchmarkBundle(
  data: ClientStore,
  runId: string
): Partial<BenchmarkReportBundleV2> {
  const runs = (data.benchmarkRuns ?? []).filter((run) => run.id === runId);
  const attempts = (data.benchmarkAttempts ?? []).filter((attempt) => attempt.runId === runId);
  const attemptsV2 = (data.benchmarkAttemptsV2 ?? []).filter((attempt) => attempt.runId === runId);
  const attemptIds = new Set([
    ...attempts.map((attempt) => attempt.id),
    ...attemptsV2.map((attempt) => attempt.id),
  ]);
  const caseIds = new Set([
    ...runs.flatMap((run) => run.caseIds ?? []),
    ...attempts.map((attempt) => attempt.caseId).filter((id): id is string => Boolean(id)),
    ...attemptsV2.map((attempt) => attempt.caseId),
  ]);
  const metricValueIds = new Set(runs.flatMap((run) => run.metricValueIds ?? []));
  const verifierResults = (data.benchmarkVerifierResults ?? []).filter((verifier) =>
    attemptIds.has(verifier.attemptId)
  );
  const artifactIds = new Set([
    ...runs.flatMap((run) => run.artifactIds ?? []),
    ...attempts.flatMap((attempt) => attempt.artifactIds ?? []),
    ...attemptsV2.flatMap((attempt) => attempt.artifactIds ?? []),
    ...verifierResults.flatMap((verifier) => verifier.artifactIds ?? []),
  ]);
  const failures = (data.benchmarkFailures ?? []).filter(
    (failure) =>
      failure.runId === runId ||
      (failure.attemptId ? attemptIds.has(failure.attemptId) : false)
  );
  for (const failure of failures) {
    if (failure.caseId) caseIds.add(failure.caseId);
  }
  const traces = (data.benchmarkTraces ?? []).filter(
    (trace) =>
      trace.runId === runId ||
      (trace.attemptId ? attemptIds.has(trace.attemptId) : false)
  );
  const runEvents = (data.benchmarkRunEvents ?? []).filter((event) =>
    attemptIds.has(event.attemptId)
  );
  const toolCallTraces = (data.benchmarkToolCallTraces ?? []).filter((trace) =>
    attemptIds.has(trace.attemptId)
  );
  const artifacts = (data.benchmarkArtifacts ?? []).filter(
    (artifact) =>
      artifact.runId === runId ||
      artifactIds.has(artifact.id) ||
      (artifact.attemptId ? attemptIds.has(artifact.attemptId) : false)
  );
  const metricValues = (data.benchmarkMetricValues ?? []).filter(
    (metric) =>
      metric.runId === runId ||
      metricValueIds.has(metric.id) ||
      (metric.attemptId ? attemptIds.has(metric.attemptId) : false)
  );
  const suiteIds = new Set(
    runs.map((run) => run.suiteId).filter((id): id is string => Boolean(id))
  );
  const teamIds = new Set(attemptsV2.map((attempt) => attempt.teamCompositionId));
  const harnessProfiles = new Set(attemptsV2.map((attempt) => attempt.harnessProfile));

  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    suites: (data.benchmarkSuites ?? []).filter((suite) => suiteIds.has(suite.id)),
    runs,
    cases: (data.benchmarkCases ?? []).filter((c) => caseIds.has(c.id)),
    attempts,
    metricValues,
    artifacts,
    failures,
    traces,
    caseV2: (data.benchmarkCaseV2 ?? []).filter((c) => caseIds.has(c.id)),
    attemptsV2,
    verifierResults,
    runEvents,
    toolCallTraces,
    teamCompositions: (data.benchmarkTeamCompositions ?? []).filter((team) =>
      teamIds.has(team.id)
    ),
    harnessCertifications: (data.benchmarkHarnessCertifications ?? []).filter((cert) =>
      harnessProfiles.has(cert.harnessProfile)
    ),
    resultSets: (data.benchmarkResultSets ?? []).filter(
      (resultSet) => resultSet.anchorRunId === runId
    ),
  };
}

async function migrateBenchmarkDataToAdapter(
  previousAdapter: StorageAdapter | null,
  nextAdapter: StorageAdapter,
  data: ClientStore
): Promise<void> {
  const migratedRunIds = new Set<string>();
  if (previousAdapter && previousAdapter !== nextAdapter) {
    try {
      const prevRunIds = await previousAdapter.listBenchmarkRunIds();
      for (const runId of prevRunIds) {
        const rawBlob = await previousAdapter.loadBenchmarkRun(runId);
        if (rawBlob === null) continue;
        const plaintext = await unwrapBenchmarkBlob(rawBlob);
        await serializeAdapterWrite(() => nextAdapter.saveBenchmarkRun(runId, plaintext));
        mergedBenchmarkRunIds.add(runId);
        migratedRunIds.add(runId);
      }
    } catch {
      // Previous adapter may be unavailable in test environments without IndexedDB;
      // fall back to in-memory benchmark records below.
    }
  }

  for (const run of data.benchmarkRuns ?? []) {
    if (!run.id || migratedRunIds.has(run.id)) continue;
    const bundle = buildMigrationBenchmarkBundle(data, run.id);
    await serializeAdapterWrite(() =>
      nextAdapter.saveBenchmarkRun(run.id, JSON.stringify(bundle, null, 2))
    );
    mergedBenchmarkRunIds.add(run.id);
    migratedRunIds.add(run.id);
  }

  // Preserve standalone benchmark suites that have no associated run yet.
  const remainingSuites = (data.benchmarkSuites ?? []).filter(
    (suite) => !(data.benchmarkRuns ?? []).some((run) => run.suiteId === suite.id)
  );
  if (remainingSuites.length > 0 && migratedRunIds.size === 0) {
    const suiteBundle: Partial<BenchmarkReportBundleV2> = {
      version: 2,
      exportedAt: new Date().toISOString(),
      suites: remainingSuites,
      runs: [],
      cases: data.benchmarkCases ?? [],
      caseV2: data.benchmarkCaseV2 ?? [],
      attempts: [],
      attemptsV2: [],
      metricValues: [],
      artifacts: [],
      failures: [],
      traces: [],
      verifierResults: [],
      runEvents: [],
      toolCallTraces: [],
      teamCompositions: [],
      harnessCertifications: [],
      resultSets: [],
    };
    const suiteBlobId = "migrated-suites";
    await serializeAdapterWrite(() =>
      nextAdapter.saveBenchmarkRun(suiteBlobId, JSON.stringify(suiteBundle, null, 2))
    );
    mergedBenchmarkRunIds.add(suiteBlobId);
  }
}

async function runSyncRunnerStorageAdapter(
  fetchImpl: typeof fetch
): Promise<RunnerStorageSyncResult> {
  const conn = getLauncherConnection();
  if (!conn) {
    return {
      connected: false,
      switched: false,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: null,
    };
  }

  const info = await probeRunnerStorage(conn, fetchImpl);
  if (!info) {
    return {
      connected: false,
      switched: false,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: null,
    };
  }

  // Leave an encrypted legacy store untouched until the user unlocks and decides.
  if (config.encryptionEnabled) {
    return {
      connected: false,
      switched: false,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: null,
    };
  }

  const normalizedUrl = normalizeRunnerUrl(conn.url);
  if (
    adapter instanceof RunnerStorageAdapter &&
    adapter.connection.url === normalizedUrl &&
    adapter.connection.token === conn.token &&
    adapter.rootPath === info.root
  ) {
    return {
      connected: true,
      switched: false,
      loadedExisting: false,
      migratedLocal: false,
      rootPath: info.root,
    };
  }

  const previousAdapter = adapter;
  const nextAdapter = new RunnerStorageAdapter(conn, info.root, fetchImpl);
  const [raw, discussionIds, benchmarkRunIds] = await Promise.all([
    nextAdapter.load(),
    nextAdapter.listDiscussionIds(),
    nextAdapter.listBenchmarkRunIds(),
  ]);
  const runnerHasData =
    raw !== null || discussionIds.length > 0 || benchmarkRunIds.length > 0;

  if (runnerHasData) {
    await switchClientStoreAdapter(
      nextAdapter,
      { kind: "runner", encryptionEnabled: false },
      false,
      { raw, discussionIds, benchmarkRunIds }
    );
    return {
      connected: true,
      switched: true,
      loadedExisting: true,
      migratedLocal: false,
      rootPath: info.root,
    };
  }

  // Runner workspace store is empty. Switch adapter cleanly without persisting
  // kind:"runner" to IndexedDB so disconnected boot still uses IndexedDB.
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  pendingDeletedDiscussionIds.clear();
  adapter = nextAdapter;
  config = { kind: "runner", encryptionEnabled: false };

  if (hasNonEmptyWorkData(memory)) {
    await migrateBenchmarkDataToAdapter(previousAdapter, nextAdapter, memory!);
    persistDirty = true;
    await flush();
    notifyReady();
    return {
      connected: true,
      switched: true,
      loadedExisting: false,
      migratedLocal: true,
      rootPath: info.root,
    };
  }

  return {
    connected: true,
    switched: true,
    loadedExisting: false,
    migratedLocal: false,
    rootPath: info.root,
  };
}

/**
 * Synchronizes the active client store adapter with the connected Runner's
 * per-user workspace store (`/v2/storage/*`) when available.
 *
 * - Authoritative Runner data is loaded without overwriting it.
 * - An empty Runner folder receives one-time migration of non-empty browser data.
 * - When both are empty, switches silently without writing junk.
 * - Never persists `kind: "runner"` into IndexedDB config so disconnected boot
 *   continues to work via IndexedDB.
 */
export async function syncRunnerStorageAdapter(
  fetchImpl: typeof fetch = fetch
): Promise<RunnerStorageSyncResult> {
  if (runnerSyncPromise && fetchImpl === fetch) {
    return runnerSyncPromise;
  }
  const run = runSyncRunnerStorageAdapter(fetchImpl).finally(() => {
    if (runnerSyncPromise === run) runnerSyncPromise = null;
  });
  if (fetchImpl === fetch) {
    runnerSyncPromise = run;
  }
  return run;
}
