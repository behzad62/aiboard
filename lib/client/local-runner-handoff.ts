/**
 * Launcher (L1d) browser handoff: exchange a single-use pairing code from the
 * URL fragment for a Runner V2 session credential.
 *
 * The pairing code and the session token are secrets. The code is read once
 * from `location.hash`, the fragment is stripped with `history.replaceState`
 * before any network call, and neither value is logged or written to
 * persistent storage. The session token lives only in memory and in
 * `sessionStorage` (tab-scoped); only non-secret metadata (port, instanceId,
 * kind) may be used for UX elsewhere.
 *
 * Newly opened same-origin tabs can inherit the active in-memory session from
 * an already-connected tab over an ephemeral same-origin `BroadcastChannel`
 * (never persistent storage). Tabs that are already connected to another Runner
 * ignore cross-tab offers and broadcasts so multi-Runner tabs stay independent.
 */

export const LOCAL_RUNNER_SESSION_STORAGE_KEY = "aiboard:local-runner-session:v1";
export const LOCAL_RUNNER_SESSIONS_STORAGE_KEY = "aiboard:local-runner-sessions:v1";
export const LOCAL_RUNNER_SESSION_CHANNEL_NAME = "aiboard:local-runner-session:v1";
export type LocalRunnerKind = "runner" | "accounts" | "legacy" | "bench";
const LOCAL_RUNNER_KINDS: readonly LocalRunnerKind[] = ["runner", "accounts", "legacy", "bench"];

const PAIR_CODE = /^v1\.([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{43})$/;
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,256}$/;
const DECIMAL_PORT = /^(0|[1-9][0-9]*)$/;

export type LocalRunnerHandoffErrorKind =
  | "invalid_fragment"
  | "invalid_code"
  | "invalid_ports"
  | "exchange_refused"
  | "unreachable"
  | "mismatch"
  | "invalid_response";

export class LocalRunnerHandoffError extends Error {
  constructor(
    readonly kind: LocalRunnerHandoffErrorKind,
    message: string
  ) {
    super(message);
    this.name = "LocalRunnerHandoffError";
  }
}

export interface LocalRunnerMetadata {
  port: number;
  instanceId: string;
  kind: LocalRunnerKind;
}

export interface PeerExchangeFailure { kind: LocalRunnerKind; port: number; message: string }

export interface CombinedLauncherSession extends LauncherSession {
  peerSessions: LauncherSession[];
  failures: PeerExchangeFailure[];
}

export interface LauncherSession extends LocalRunnerMetadata {
  sessionToken: string;
}

export interface LauncherConnection {
  url: string;
  token: string;
  source: "launcher";
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type FetchLike = (
  input: string,
  init?: Record<string, unknown>
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike;

let memorySession: LauncherSession | null = null;
const memorySessions = new Map<LocalRunnerKind, LauncherSession>();
const sessionChangeListeners = new Set<() => void>();
let lastActiveAt = Date.now();
let tabIdCounter = 0;

function generateTabToken(prefix: string): string {
  try {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof cryptoObj?.randomUUID === "function") return `${prefix}_${cryptoObj.randomUUID()}`;
  } catch { /* fallback below */ }
  tabIdCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${tabIdCounter}_${Math.random().toString(36).slice(2, 10)}`;
}

const TAB_ID = generateTabToken("tab");

function markTabActive(): void {
  lastActiveAt = Math.max(lastActiveAt, Date.now());
}

function notifyLauncherSessionChange(): void {
  for (const listener of Array.from(sessionChangeListeners)) {
    try {
      listener();
    } catch { /* isolate subscriber failures */ }
  }
}

/** Subscribe to changes in this tab's launcher sessions (pair, cross-tab inherit, or disconnect). */
export function onLauncherSessionChange(listener: () => void): () => void {
  sessionChangeListeners.add(listener);
  return () => {
    sessionChangeListeners.delete(listener);
  };
}

const BROWSER_BROADCAST_CHANNEL_FACTORY: BroadcastChannelFactory = (name) =>
  new ((globalThis as unknown as { BroadcastChannel: new (name: string) => BroadcastChannelLike }).BroadcastChannel)(name);

function defaultBroadcastChannelFactory(): BroadcastChannelFactory | null {
  try {
    if (typeof window === "undefined" || typeof document === "undefined") return null;
    const Ctor = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    if (typeof Ctor !== "function") return null;
    return BROWSER_BROADCAST_CHANNEL_FACTORY;
  } catch {
    return null;
  }
}

function isOnConnectPage(): boolean {
  try {
    return typeof window !== "undefined" && window.location?.pathname === "/connect";
  } catch {
    return false;
  }
}

function defaultStorage(): StorageLike | null {
  try {
    const storage = (globalThis as { sessionStorage?: StorageLike }).sessionStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

function defaultFetch(): FetchLike {
  const fetchImpl = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fetchImpl !== "function") {
    throw new LocalRunnerHandoffError("unreachable", "This browser cannot reach the local Runner.");
  }
  // Bound to the global: a browser's fetch called on any other object (`input.fetchImpl(...)`) rejects with
  // "Illegal invocation", which the exchange would report as an unreachable Runner.
  return (fetchImpl as FetchLike).bind(globalThis);
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65_535;
}

export function parsePairCode(code: unknown): { code: string; instanceId: string } {
  if (typeof code !== "string" || code.length < 1 || code.length > 512) {
    throw new LocalRunnerHandoffError("invalid_code", "The pairing code is missing or malformed. Run `aiboard` again to get a new code.");
  }
  const match = PAIR_CODE.exec(code);
  if (!match) {
    throw new LocalRunnerHandoffError("invalid_code", "The pairing code is malformed. Run `aiboard` again to get a new code.");
  }
  return { code, instanceId: match[1]! };
}

/** Ports are decimal loopback ports only; hostnames and other forms are rejected. */
export function parseRunnerPorts(raw: unknown): number[] {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) {
    throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list is malformed. Run `aiboard` again.");
  }
  const parts = raw.split(",");
  if (parts.length < 1 || parts.length > 4) {
    throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list must name between 1 and 4 ports.");
  }
  const ports: number[] = [];
  for (const part of parts) {
    if (!DECIMAL_PORT.test(part)) {
      throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list contains a value that is not a decimal port.");
    }
    const port = Number(part);
    if (!isValidPort(port)) {
      throw new LocalRunnerHandoffError("invalid_ports", "Runner ports must be between 1024 and 65535.");
    }
    if (ports.includes(port)) {
      throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list contains a duplicate port.");
    }
    ports.push(port);
  }
  return ports;
}

function validatePorts(ports: readonly number[]): number[] {
  if (!Array.isArray(ports) || ports.length < 1 || ports.length > 4) {
    throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list must name between 1 and 4 ports.");
  }
  for (const port of ports) {
    if (!isValidPort(port)) {
      throw new LocalRunnerHandoffError("invalid_ports", "Runner ports must be between 1024 and 65535.");
    }
  }
  if (new Set(ports).size !== ports.length) {
    throw new LocalRunnerHandoffError("invalid_ports", "The Runner port list contains a duplicate port.");
  }
  return [...ports];
}

export function parseConnectFragment(hash: string): { code: string; instanceId: string; ports: number[] } {
  if (typeof hash !== "string" || !hash.startsWith("#") || hash.length < 2) {
    throw new LocalRunnerHandoffError("invalid_fragment", "This link is missing its pairing details. Run `aiboard` again.");
  }
  const params = new URLSearchParams(hash.slice(1));
  const keys = [...params.keys()];
  if (keys.length !== 2 || !params.has("pair") || !params.has("runners")) {
    throw new LocalRunnerHandoffError("invalid_fragment", "This link's pairing details are malformed. Run `aiboard` again.");
  }
  const { code, instanceId } = parsePairCode(params.get("pair"));
  const ports = parseRunnerPorts(params.get("runners"));
  return { code, instanceId, ports };
}

function validateSessionShape(value: unknown): LauncherSession | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || !(LOCAL_RUNNER_KINDS as readonly string[]).includes(record.kind)) return null;
  if (typeof record.instanceId !== "string" || !INSTANCE_ID.test(record.instanceId)) return null;
  if (typeof record.port !== "number" || !isValidPort(record.port)) return null;
  if (typeof record.sessionToken !== "string" || record.sessionToken.length < 1 || record.sessionToken.length > 512) return null;
  return { port: record.port, instanceId: record.instanceId, kind: record.kind as LocalRunnerKind, sessionToken: record.sessionToken };
}

function readStoredSessions(storage: StorageLike | null): Map<LocalRunnerKind, LauncherSession> {
  const sessions = new Map<LocalRunnerKind, LauncherSession>();
  try {
    const raw = storage?.getItem(LOCAL_RUNNER_SESSIONS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const value of Object.values(parsed as Record<string, unknown>)) {
          const session = validateSessionShape(value);
          if (session) sessions.set(session.kind, session);
        }
      }
    }
  } catch { /* tab memory still applies */ }
  for (const [kind, session] of memorySessions) sessions.set(kind, session);
  return sessions;
}

/** Every launcher session held by this tab, keyed by runner kind. */
export function readLauncherSessions(storage: StorageLike | null = defaultStorage()): Partial<Record<LocalRunnerKind, LauncherSession>> {
  const sessions = readStoredSessions(storage);
  const legacy = readLauncherSession(storage);
  if (legacy && !sessions.has(legacy.kind)) sessions.set(legacy.kind, legacy);
  return Object.fromEntries(sessions);
}

export function getLauncherSession(kind: LocalRunnerKind, storage: StorageLike | null = defaultStorage()): LauncherSession | null {
  return readStoredSessions(storage).get(kind) ?? (kind === "runner" ? readLauncherSession(storage) : null);
}

export function getPeerConnection(kind: LocalRunnerKind, storage: StorageLike | null = defaultStorage()): LauncherConnection | null {
  const session = getLauncherSession(kind, storage);
  return session ? { url: `http://127.0.0.1:${session.port}`, token: session.sessionToken, source: "launcher" } : null;
}

function writeLauncherSession(
  session: LauncherSession,
  storage: StorageLike | null,
  notify: boolean
): boolean {
  const valid = validateSessionShape(session);
  if (!valid) throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid session.");
  const previous = memorySessions.get(valid.kind) ?? (valid.kind === "runner" ? memorySession : null);
  const changed =
    !previous ||
    previous.port !== valid.port ||
    previous.instanceId !== valid.instanceId ||
    previous.sessionToken !== valid.sessionToken;
  memorySessions.set(valid.kind, valid);
  if (valid.kind === "runner") memorySession = valid;
  markTabActive();
  try {
    const sessions = readStoredSessions(storage);
    sessions.set(valid.kind, valid);
    storage?.setItem(LOCAL_RUNNER_SESSIONS_STORAGE_KEY, JSON.stringify(Object.fromEntries(sessions)));
  } catch {
    // Memory still holds the session for this tab even if storage is unavailable.
  }
  if (notify && changed) notifyLauncherSessionChange();
  return changed;
}

export function storeLauncherSession(session: LauncherSession, storage: StorageLike | null = defaultStorage()): void {
  writeLauncherSession(session, storage, true);
}

export function storePeerSession(session: LauncherSession, storage: StorageLike | null = defaultStorage()): void {
  storeLauncherSession(session, storage);
}

/** Tab-scoped only: memory first, then sessionStorage. Never persistent storage. */
export function readLauncherSession(storage: StorageLike | null = defaultStorage()): LauncherSession | null {
  if (memorySession) return memorySession;
  const combined = readStoredSessions(storage).get("runner");
  if (combined) { memorySession = combined; return combined; }
  try {
    const raw = storage?.getItem(LOCAL_RUNNER_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = validateSessionShape(JSON.parse(raw) as unknown);
    if (parsed) memorySession = parsed;
    return parsed;
  } catch {
    return null;
  }
}

function clearLauncherSessionInternal(storage: StorageLike | null, notify: boolean): boolean {
  const hadAny =
    memorySession !== null ||
    memorySessions.size > 0 ||
    (() => {
      try {
        return Boolean(
          storage?.getItem(LOCAL_RUNNER_SESSION_STORAGE_KEY) ||
          storage?.getItem(LOCAL_RUNNER_SESSIONS_STORAGE_KEY)
        );
      } catch {
        return false;
      }
    })();
  memorySession = null;
  memorySessions.clear();
  try {
    storage?.removeItem(LOCAL_RUNNER_SESSION_STORAGE_KEY);
    storage?.removeItem(LOCAL_RUNNER_SESSIONS_STORAGE_KEY);
  } catch {
    // Nothing else to clear; the in-memory copy is already gone.
  }
  if (notify && hadAny) notifyLauncherSessionChange();
  return hadAny;
}

export function clearLauncherSession(storage: StorageLike | null = defaultStorage()): void {
  clearLauncherSessionInternal(storage, true);
}

export function getLocalRunnerMetadata(storage: StorageLike | null = defaultStorage()): LocalRunnerMetadata | null {
  const session = readLauncherSession(storage);
  return session ? { port: session.port, instanceId: session.instanceId, kind: session.kind } : null;
}

export function getLauncherConnection(storage: StorageLike | null = defaultStorage()): LauncherConnection | null {
  const session = readLauncherSession(storage);
  return session
    ? { url: `http://127.0.0.1:${session.port}`, token: session.sessionToken, source: "launcher" }
    : null;
}

export function isLauncherSessionToken(token: string | null | undefined, storage: StorageLike | null = defaultStorage()): boolean {
  if (!token) return false;
  if (readLauncherSession(storage)?.sessionToken === token) return true;
  return [...readStoredSessions(storage).values()].some((session) => session.sessionToken === token);
}

export function normalizeRunnerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Resolve the connection for a runner URL: a matching launcher session wins,
 * then a legacy manually pasted token for that same URL.
 */
export function resolveRunnerConnection(
  input: { runnerUrl?: string | null; runnerToken?: string | null } | null | undefined,
  storage: StorageLike | null = defaultStorage()
): { url: string; token: string; source: "launcher" | "manual" } | null {
  const launcher = getLauncherConnection(storage);
  const runnerUrl = input?.runnerUrl?.trim() ? normalizeRunnerUrl(input.runnerUrl) : null;
  if (launcher && (!runnerUrl || launcher.url === runnerUrl)) {
    return launcher;
  }
  if (runnerUrl && input?.runnerToken) {
    return { url: runnerUrl, token: input.runnerToken, source: "manual" };
  }
  if (!runnerUrl && launcher) return launcher;
  return null;
}

/** A copy of a discussion with the launcher session filled in, in memory only. */
export function withResolvedRunnerToken<T extends { runnerUrl?: string | null; runnerToken?: string | null }>(
  discussion: T | null | undefined,
  storage: StorageLike | null = defaultStorage()
): T | null | undefined {
  if (!discussion) return discussion;
  const connection = resolveRunnerConnection(discussion, storage);
  if (!connection) return discussion;
  const resolvedUrl = discussion.runnerUrl?.trim() ? discussion.runnerUrl : connection.url;
  if (connection.token === discussion.runnerToken && resolvedUrl === discussion.runnerUrl) return discussion;
  return { ...discussion, runnerUrl: resolvedUrl, runnerToken: connection.token };
}

/** True when a persisted discussion names a Runner but no usable credential is available in this tab. */
export function discussionNeedsLauncherReconnect(
  discussion: { runnerUrl?: string | null; runnerToken?: string | null } | null | undefined,
  storage: StorageLike | null = defaultStorage()
): boolean {
  if (!discussion?.runnerUrl) return false;
  return resolveRunnerConnection(discussion, storage) === null;
}

/** Remove a launcher session token before a discussion record is persisted. */
export function sanitizeRunnerTokenForPersistence(
  runnerToken: string | null | undefined,
  storage: StorageLike | null = defaultStorage()
): string | null {
  if (!runnerToken) return null;
  return isLauncherSessionToken(runnerToken, storage) ? null : runnerToken;
}

interface PeerDescriptor { instanceId: string; kind: LocalRunnerKind; port: number; code: string }

function parsePeerDescriptors(
  value: unknown,
  anchorKind: LocalRunnerKind,
  anchorPort: number,
  ports: readonly number[],
  allowAnchorPeerPorts = false,
): PeerDescriptor[] {
  if (!Array.isArray(value) || value.length > 3) {
    throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
  }
  const peers: PeerDescriptor[] = [];
  for (const entry of value as Array<Record<string, unknown>>) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        typeof entry.instanceId !== "string" || !INSTANCE_ID.test(entry.instanceId) ||
        typeof entry.kind !== "string" || !(LOCAL_RUNNER_KINDS as readonly string[]).includes(entry.kind) ||
        entry.kind === anchorKind || peers.some((peer) => peer.kind === entry.kind) ||
        typeof entry.port !== "number" || !isValidPort(entry.port) || entry.port === anchorPort ||
        (!allowAnchorPeerPorts && !ports.includes(entry.port)) ||
        typeof entry.code !== "string") {
      throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
    }
    const parsed = parsePairCode(entry.code);
    if (parsed.instanceId !== entry.instanceId) {
      throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
    }
    peers.push({ instanceId: entry.instanceId, kind: entry.kind as LocalRunnerKind, port: entry.port, code: entry.code });
  }
  return peers;
}

async function exchangeAtPort(input: {
  code: string;
  expectedInstanceId: string;
  expectedKind?: LocalRunnerKind;
  port: number;
  ports: readonly number[];
  allowAnchorPeerPorts?: boolean;
  fetchImpl: FetchLike;
}): Promise<{ session: LauncherSession; peers: PeerDescriptor[] }> {
  let response: { ok: boolean; status: number; json(): Promise<unknown> };
  // Called as a plain function, never as `input.fetchImpl(...)`: a caller's unbound browser fetch needs no `this`.
  const fetchImpl = input.fetchImpl;
  try {
    response = await fetchImpl(`http://127.0.0.1:${input.port}/v1/local-pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AIBoard-Pair-Version": "1" },
      body: JSON.stringify({ version: 1, code: input.code }),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw new LocalRunnerHandoffError(
      "unreachable",
      "Could not reach the Runner on this computer. Make sure `aiboard` is still running. If your browser blocked local network access, allow it for this site (see the site information / permissions in the address bar, or your browser's local network settings), then run `aiboard` again."
    );
  }
  if (!response.ok) {
    // Generic by design: expired and consumed codes look the same, and the code is never retried.
    throw new LocalRunnerHandoffError(
      "exchange_refused",
      "This pairing code has expired or was already used. Run `aiboard` again to get a new code."
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an unreadable response. Run `aiboard` again.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
  }
  const record = body as Record<string, unknown>;
  if (record.version !== 1 ||
      typeof record.kind !== "string" || !(LOCAL_RUNNER_KINDS as readonly string[]).includes(record.kind) ||
      (input.expectedKind !== undefined && record.kind !== input.expectedKind) ||
      typeof record.sessionToken !== "string" || record.sessionToken.length < 1 || record.sessionToken.length > 512 ||
      !Array.isArray(record.peers) || record.peers.length > 3) {
    throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
  }
  if (record.instanceId !== input.expectedInstanceId || record.port !== input.port) {
    throw new LocalRunnerHandoffError(
      "mismatch",
      "The Runner that answered is not the one that opened this page. Close this tab and run `aiboard` again."
    );
  }
  const kind = record.kind as LocalRunnerKind;
  const peers = parsePeerDescriptors(record.peers, kind, input.port, input.ports, input.allowAnchorPeerPorts === true);
  if (input.expectedKind !== undefined && peers.length > 0) {
    // A peer must never hand out further runners.
    throw new LocalRunnerHandoffError("invalid_response", "The Runner returned an invalid response. Run `aiboard` again.");
  }
  return { session: { port: input.port, instanceId: input.expectedInstanceId, kind, sessionToken: record.sessionToken }, peers };
}

export async function exchangeLocalPairCode(input: {
  code: string;
  ports: readonly number[];
  allowAnchorPeerPorts?: boolean;
  fetchImpl?: FetchLike;
  storage?: StorageLike | null;
  channelFactory?: BroadcastChannelFactory | null;
}): Promise<CombinedLauncherSession> {
  const { code, instanceId } = parsePairCode(input.code);
  const ports = validatePorts(input.ports);
  const fetchImpl = input.fetchImpl ?? defaultFetch();
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  const channelFactory =
    input.channelFactory !== undefined
      ? input.channelFactory
      : input.storage === undefined
        ? defaultBroadcastChannelFactory()
        : null;
  const anchor = await exchangeAtPort({
    code,
    expectedInstanceId: instanceId,
    port: ports[0]!,
    ports,
    allowAnchorPeerPorts: input.allowAnchorPeerPorts === true,
    fetchImpl,
  });
  // A new anchor exchange replaces any sessions from an earlier Runner launch
  // so a failed or interrupted peer exchange never leaves a stale peer port in sessionStorage.
  clearLauncherSessionInternal(storage, false);
  writeLauncherSession(anchor.session, storage, false);
  const peerSessions: LauncherSession[] = [anchor.session];
  const failures: PeerExchangeFailure[] = [];
  for (const peer of anchor.peers) {
    try {
      const exchanged = await exchangeAtPort({
        code: peer.code,
        expectedInstanceId: peer.instanceId,
        expectedKind: peer.kind,
        port: peer.port,
        ports,
        fetchImpl,
      });
      writeLauncherSession(exchanged.session, storage, false);
      peerSessions.push(exchanged.session);
    } catch (error) {
      // Partial failure keeps the successful connections; a consumed peer
      // ticket is never retried.
      failures.push({
        kind: peer.kind,
        port: peer.port,
        message: error instanceof LocalRunnerHandoffError ? error.message : "Could not connect to this Runner. Run `aiboard` again.",
      });
    }
  }
  notifyLauncherSessionChange();
  broadcastLauncherMessage(
    {
      version: 1,
      type: "session-connected",
      senderId: TAB_ID,
      sessions: peerSessions,
      lastActiveAt,
    },
    channelFactory
  );
  return { ...anchor.session, peerSessions, failures };
}

/** Manual fallback: a pasted code plus the anchor port printed by the CLI. */
export async function connectManually(input: {
  code: string;
  port: string;
  fetchImpl?: FetchLike;
  storage?: StorageLike | null;
}): Promise<CombinedLauncherSession> {
  const ports = parseRunnerPorts(input.port.trim());
  if (ports.length !== 1) {
    throw new LocalRunnerHandoffError("invalid_ports", "Enter the single Runner port printed by `aiboard`.");
  }
  return exchangeLocalPairCode({
    code: input.code.trim(),
    ports,
    // Manual fallback asks only for the single anchor port; co-launched peers (such as the
    // ephemeral-port account runner) are returned by the authenticated anchor exchange.
    allowAnchorPeerPorts: true,
    fetchImpl: input.fetchImpl,
    storage: input.storage,
  });
}

export interface ConnectFragmentDeps {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState(data: unknown, unused: string, url?: string | URL | null): void };
  fetchImpl?: FetchLike;
  storage?: StorageLike | null;
}

export type ConnectFragmentResult =
  | { status: "manual" }
  | { status: "connected"; session: CombinedLauncherSession; sessions: LauncherSession[]; failures: PeerExchangeFailure[] }
  | { status: "error"; error: LocalRunnerHandoffError };

/**
 * Read the fragment once, strip it from history before any network call, then
 * exchange it exactly once. A consumed code is never replayed.
 */
export async function consumeConnectFragment(deps: ConnectFragmentDeps): Promise<ConnectFragmentResult> {
  const hash = deps.location.hash;
  if (!hash) return { status: "manual" };
  deps.history.replaceState(null, "", `${deps.location.pathname}${deps.location.search}`);
  try {
    const { code, ports } = parseConnectFragment(hash);
    const session = await exchangeLocalPairCode({ code, ports, fetchImpl: deps.fetchImpl, storage: deps.storage });
    return { status: "connected", session, sessions: session.peerSessions, failures: session.failures };
  } catch (error) {
    return {
      status: "error",
      error: error instanceof LocalRunnerHandoffError
        ? error
        : new LocalRunnerHandoffError("unreachable", "Could not reach the Runner on this computer. Run `aiboard` again."),
    };
  }
}

/** Revoke every launcher session this tab holds and always clear them locally. */
export async function revokeLauncherSession(input: {
  fetchImpl?: FetchLike;
  storage?: StorageLike | null;
  channelFactory?: BroadcastChannelFactory | null;
} = {}): Promise<boolean> {
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  const channelFactory =
    input.channelFactory !== undefined
      ? input.channelFactory
      : input.storage === undefined
        ? defaultBroadcastChannelFactory()
        : null;
  const sessions = new Map<string, LauncherSession>();
  for (const session of Object.values(readLauncherSessions(storage))) {
    if (session) sessions.set(`${session.port}:${session.sessionToken}`, session);
  }
  if (sessions.size === 0) return false;
  const revokedMetadata: LocalRunnerMetadata[] = [...sessions.values()].map((session) => ({
    port: session.port,
    instanceId: session.instanceId,
    kind: session.kind,
  }));
  let revoked = false;
  try {
    for (const session of sessions.values()) {
      try {
        const response = await (input.fetchImpl ?? defaultFetch())(`http://127.0.0.1:${session.port}/v1/local-pair/session`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${session.sessionToken}` },
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
        });
        revoked = revoked || response.ok;
      } catch { /* local state is still cleared below */ }
    }
  } finally {
    clearLauncherSession(storage);
    broadcastLauncherMessage(
      {
        version: 1,
        type: "session-revoked",
        senderId: TAB_ID,
        revoked: revokedMetadata,
      },
      channelFactory
    );
  }
  return revoked;
}

// ------------------------------------------------------------------ same-origin multi-tab handoff

type LauncherSyncMessage =
  | { version: 1; type: "request-session"; requestId: string; senderId: string }
  | { version: 1; type: "offer-session"; requestId: string; senderId: string; sessions: LauncherSession[]; lastActiveAt: number }
  | { version: 1; type: "session-connected"; senderId: string; sessions: LauncherSession[]; lastActiveAt: number }
  | { version: 1; type: "session-revoked"; senderId: string; revoked: LocalRunnerMetadata[] };

const DEFAULT_INHERIT_TIMEOUT_MS = 120;
const DEFAULT_INHERIT_SETTLE_MS = 25;

let defaultSyncHolders = 0;
let defaultSyncTeardown: (() => void) | null = null;
let defaultSyncChannel: BroadcastChannelLike | null = null;
let pendingInheritPromise: Promise<boolean> | null = null;

function validateSharedSessions(value: unknown): LauncherSession[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > LOCAL_RUNNER_KINDS.length) return [];
  const seenKinds = new Set<LocalRunnerKind>();
  const valid: LauncherSession[] = [];
  for (const item of value) {
    const parsed = validateSessionShape(item);
    if (!parsed || seenKinds.has(parsed.kind)) return [];
    seenKinds.add(parsed.kind);
    valid.push(parsed);
  }
  return valid;
}

function validateRevokedMetadata(value: unknown): LocalRunnerMetadata[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > LOCAL_RUNNER_KINDS.length) return [];
  const valid: LocalRunnerMetadata[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.kind !== "string" ||
      !(LOCAL_RUNNER_KINDS as readonly string[]).includes(record.kind) ||
      typeof record.instanceId !== "string" ||
      !INSTANCE_ID.test(record.instanceId) ||
      typeof record.port !== "number" ||
      !isValidPort(record.port)
    ) {
      return [];
    }
    valid.push({ port: record.port, instanceId: record.instanceId, kind: record.kind as LocalRunnerKind });
  }
  return valid;
}

function parseActiveTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function broadcastLauncherMessage(
  message: LauncherSyncMessage,
  channelFactory: BroadcastChannelFactory | null
): void {
  if (!channelFactory) return;
  try {
    if (defaultSyncChannel && channelFactory === defaultBroadcastChannelFactoryForActiveSync) {
      defaultSyncChannel.postMessage(message);
      return;
    }
    const channel = channelFactory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    try {
      channel.postMessage(message);
    } finally {
      channel.close();
    }
  } catch {
    // Same-origin BroadcastChannel sync is best-effort and never blocks pairing or revoke.
  }
}

let defaultBroadcastChannelFactoryForActiveSync: BroadcastChannelFactory | null = null;

/**
 * Adopt validated sessions offered by another same-origin tab.
 * Never overwrites a tab that is already connected to a different Runner.
 */
function adoptSharedSessions(
  incoming: readonly LauncherSession[],
  storage: StorageLike | null
): boolean {
  if (incoming.length === 0) return false;
  const existing = readLauncherSessions(storage);
  const existingList = Object.values(existing).filter((session): session is LauncherSession => Boolean(session));
  let changed = false;

  if (existingList.length === 0) {
    for (const session of incoming) {
      if (writeLauncherSession(session, storage, false)) changed = true;
    }
    if (changed) notifyLauncherSessionChange();
    return changed;
  }

  // If this tab already holds the same anchor Runner (same instanceId + port),
  // merge any additional peer kinds (such as `accounts`) it does not have yet.
  if (existing.runner) {
    const incomingRunner = incoming.find((session) => session.kind === "runner");
    if (
      incomingRunner &&
      incomingRunner.instanceId === existing.runner.instanceId &&
      incomingRunner.port === existing.runner.port
    ) {
      for (const session of incoming) {
        if (!existing[session.kind]) {
          if (writeLauncherSession(session, storage, false)) changed = true;
        }
      }
      if (changed) notifyLauncherSessionChange();
    }
  }
  return changed;
}

function removeRevokedSessions(
  revoked: readonly LocalRunnerMetadata[],
  storage: StorageLike | null
): boolean {
  if (revoked.length === 0) return false;
  const existing = readLauncherSessions(storage);
  const entries = Object.values(existing).filter((session): session is LauncherSession => Boolean(session));
  if (entries.length === 0) return false;

  const isRevoked = (session: LauncherSession): boolean =>
    revoked.some(
      (target) =>
        target.kind === session.kind &&
        target.port === session.port &&
        target.instanceId === session.instanceId
    );
  const remaining = entries.filter((session) => !isRevoked(session));
  if (remaining.length === entries.length) return false;

  clearLauncherSessionInternal(storage, false);
  for (const session of remaining) {
    writeLauncherSession(session, storage, false);
  }
  notifyLauncherSessionChange();
  return true;
}

function attachChannelSync(options: {
  storage: StorageLike | null;
  channelFactory: BroadcastChannelFactory;
  senderId: string;
  getLastActiveAt: () => number;
  allowOnConnectPage: boolean;
  trackBrowserActivity: boolean;
}): { channel: BroadcastChannelLike; stop: () => void } {
  const channel = options.channelFactory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
  const onMessage = (event: { data: unknown }) => {
    const raw = event?.data;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const msg = raw as Record<string, unknown>;
    if (msg.version !== 1 || typeof msg.senderId !== "string" || msg.senderId === options.senderId) return;

    if (msg.type === "request-session") {
      if (typeof msg.requestId !== "string" || msg.requestId.length < 1 || msg.requestId.length > 128) return;
      const current = Object.values(readLauncherSessions(options.storage)).filter(
        (session): session is LauncherSession => Boolean(session)
      );
      if (current.length === 0) return;
      try {
        channel.postMessage({
          version: 1,
          type: "offer-session",
          requestId: msg.requestId,
          senderId: options.senderId,
          sessions: current,
          lastActiveAt: options.getLastActiveAt(),
        } satisfies LauncherSyncMessage);
      } catch { /* ignore closed channel */ }
      return;
    }

    if (msg.type === "session-connected") {
      if (!options.allowOnConnectPage && isOnConnectPage()) return;
      const sessions = validateSharedSessions(msg.sessions);
      if (sessions.length === 0) return;
      adoptSharedSessions(sessions, options.storage);
      return;
    }

    if (msg.type === "session-revoked") {
      const revoked = validateRevokedMetadata(msg.revoked);
      if (revoked.length === 0) return;
      removeRevokedSessions(revoked, options.storage);
    }
  };
  channel.addEventListener("message", onMessage);

  const cleanupActivity: Array<() => void> = [];
  if (options.trackBrowserActivity && typeof window !== "undefined" && typeof document !== "undefined") {
    const onActive = () => markTabActive();
    const onVisibility = () => {
      if (document.visibilityState === "visible") markTabActive();
    };
    window.addEventListener("focus", onActive);
    window.addEventListener("pointerdown", onActive, { passive: true });
    window.addEventListener("keydown", onActive, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    cleanupActivity.push(() => {
      window.removeEventListener("focus", onActive);
      window.removeEventListener("pointerdown", onActive);
      window.removeEventListener("keydown", onActive);
      document.removeEventListener("visibilitychange", onVisibility);
    });
  }

  let closed = false;
  return {
    channel,
    stop: () => {
      if (closed) return;
      closed = true;
      for (const cleanup of cleanupActivity) cleanup();
      try {
        channel.removeEventListener("message", onMessage);
        channel.close();
      } catch { /* already closed */ }
    },
  };
}

/**
 * Keep this tab participating in ephemeral same-origin multi-tab Runner session
 * sync: answers newly opened tabs with its active session, adopts sessions when
 * an unpaired tab is open and another tab pairs, and clears revoked sessions.
 */
export function startLauncherSessionSync(options: {
  storage?: StorageLike | null;
  channelFactory?: BroadcastChannelFactory | null;
  senderId?: string;
  getLastActiveAt?: () => number;
  allowOnConnectPage?: boolean;
} = {}): () => void {
  const isCustom =
    options.storage !== undefined ||
    options.channelFactory !== undefined ||
    options.senderId !== undefined ||
    options.getLastActiveAt !== undefined ||
    options.allowOnConnectPage !== undefined;

  if (isCustom) {
    const factory = options.channelFactory === undefined ? defaultBroadcastChannelFactory() : options.channelFactory;
    if (!factory) return () => {};
    const storage = options.storage === undefined ? defaultStorage() : options.storage;
    const attached = attachChannelSync({
      storage,
      channelFactory: factory,
      senderId: options.senderId ?? TAB_ID,
      getLastActiveAt: options.getLastActiveAt ?? (() => lastActiveAt),
      allowOnConnectPage: options.allowOnConnectPage ?? false,
      trackBrowserActivity: false,
    });
    return attached.stop;
  }

  const factory = defaultBroadcastChannelFactory();
  if (!factory) return () => {};

  defaultSyncHolders += 1;
  if (!defaultSyncTeardown) {
    defaultBroadcastChannelFactoryForActiveSync = factory;
    const attached = attachChannelSync({
      storage: defaultStorage(),
      channelFactory: factory,
      senderId: TAB_ID,
      getLastActiveAt: () => lastActiveAt,
      allowOnConnectPage: false,
      trackBrowserActivity: true,
    });
    defaultSyncChannel = attached.channel;
    defaultSyncTeardown = () => {
      attached.stop();
      defaultSyncChannel = null;
      defaultSyncTeardown = null;
      defaultBroadcastChannelFactoryForActiveSync = null;
    };
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    defaultSyncHolders = Math.max(0, defaultSyncHolders - 1);
    if (defaultSyncHolders === 0 && defaultSyncTeardown) {
      defaultSyncTeardown();
    }
  };
}

/**
 * Ask already-open same-origin tabs for their active Runner session when this
 * tab starts unpaired. If multiple tabs are connected to different Runners,
 * the most recently active tab wins. Never overwrites an already-paired tab.
 */
export async function inheritLauncherSessionFromOpenTabs(options: {
  storage?: StorageLike | null;
  channelFactory?: BroadcastChannelFactory | null;
  senderId?: string;
  timeoutMs?: number;
  settleMs?: number;
  allowOnConnectPage?: boolean;
} = {}): Promise<boolean> {
  const isCustom =
    options.storage !== undefined ||
    options.channelFactory !== undefined ||
    options.senderId !== undefined ||
    options.timeoutMs !== undefined ||
    options.settleMs !== undefined ||
    options.allowOnConnectPage !== undefined;

  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  if (Object.keys(readLauncherSessions(storage)).length > 0) return false;
  if (!options.allowOnConnectPage && isOnConnectPage()) return false;

  const factory = options.channelFactory === undefined ? defaultBroadcastChannelFactory() : options.channelFactory;
  if (!factory) return false;

  if (!isCustom && pendingInheritPromise) return pendingInheritPromise;

  const run = new Promise<boolean>((resolve) => {
    const senderId = options.senderId ?? TAB_ID;
    const requestId = generateTabToken("req");
    const timeoutMs = Math.max(10, options.timeoutMs ?? DEFAULT_INHERIT_TIMEOUT_MS);
    const settleMs = Math.max(0, Math.min(timeoutMs, options.settleMs ?? DEFAULT_INHERIT_SETTLE_MS));

    let channel: BroadcastChannelLike;
    try {
      channel = factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    } catch {
      resolve(false);
      return;
    }

    let bestOffer: { sessions: LauncherSession[]; lastActiveAt: number } | null = null;
    let settled = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        channel.removeEventListener("message", onMessage);
        channel.close();
      } catch { /* ignore */ }
      if (!bestOffer) {
        resolve(false);
        return;
      }
      resolve(adoptSharedSessions(bestOffer.sessions, storage));
    };

    const onMessage = (event: { data: unknown }) => {
      if (settled) return;
      const raw = event?.data;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const msg = raw as Record<string, unknown>;
      if (
        msg.version !== 1 ||
        msg.type !== "offer-session" ||
        msg.requestId !== requestId ||
        typeof msg.senderId !== "string" ||
        msg.senderId === senderId
      ) {
        return;
      }
      const sessions = validateSharedSessions(msg.sessions);
      if (sessions.length === 0) return;
      const activeAt = parseActiveTimestamp(msg.lastActiveAt);
      if (!bestOffer || activeAt >= bestOffer.lastActiveAt) {
        bestOffer = { sessions, lastActiveAt: activeAt };
      }
      if (!settleTimer) {
        settleTimer = setTimeout(finish, settleMs);
      }
    };

    channel.addEventListener("message", onMessage);
    timeoutTimer = setTimeout(finish, timeoutMs);
    try {
      channel.postMessage({
        version: 1,
        type: "request-session",
        requestId,
        senderId,
      } satisfies LauncherSyncMessage);
    } catch {
      finish();
    }
  });

  if (!isCustom) {
    pendingInheritPromise = run.finally(() => {
      pendingInheritPromise = null;
    });
    return pendingInheritPromise;
  }
  return run;
}
