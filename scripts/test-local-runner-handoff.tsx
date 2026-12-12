import assert from "node:assert/strict";

import {
  clearLauncherSession,
  connectManually,
  consumeConnectFragment,
  getPeerConnection,
  inheritLauncherSessionFromOpenTabs,
  LOCAL_RUNNER_SESSION_CHANNEL_NAME,
  onLauncherSessionChange,
  readLauncherSessions,
  discussionNeedsLauncherReconnect,
  exchangeLocalPairCode,
  getLauncherConnection,
  getLocalRunnerMetadata,
  LocalRunnerHandoffError,
  parseConnectFragment,
  parseRunnerPorts,
  readLauncherSession,
  resolveRunnerConnection,
  revokeLauncherSession,
  sanitizeRunnerTokenForPersistence,
  startLauncherSessionSync,
  storeLauncherSession,
  withResolvedRunnerToken,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
  type FetchLike,
  type StorageLike,
} from "../lib/client/local-runner-handoff";

const INSTANCE = "inst_abc-123";
const SECRET = "A".repeat(43);
const CODE = `v1.${INSTANCE}.${SECRET}`;
const SESSION_TOKEN = `session_${"B".repeat(43)}`;

function memoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

function okFetch(body: unknown, events?: string[]): FetchLike & { calls: Array<{ url: string; init?: Record<string, unknown> }> } {
  const calls: Array<{ url: string; init?: Record<string, unknown> }> = [];
  const impl = (async (url: string, init?: Record<string, unknown>) => {
    calls.push({ url, init });
    events?.push("fetch");
    return { ok: true, status: 200, json: async () => body };
  }) as FetchLike & { calls: typeof calls };
  impl.calls = calls;
  return impl;
}

async function expectHandoffError(promise: Promise<unknown>, kind: string): Promise<LocalRunnerHandoffError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LocalRunnerHandoffError, `expected LocalRunnerHandoffError, got ${String(error)}`);
    assert.equal(error.kind, kind);
    assert.ok(!error.message.includes(CODE), "error must not echo the pairing code");
    assert.ok(!error.message.includes(SESSION_TOKEN), "error must not echo the session token");
    return error;
  }
  assert.fail(`expected ${kind} error`);
}

async function main(): Promise<void> {
// --- Fragment parsing: decimal loopback ports only, 1..4, 1024..65535 ---
assert.deepEqual(parseRunnerPorts("8787"), [8787]);
assert.deepEqual(parseRunnerPorts("8787,8788"), [8787, 8788]);
for (const bad of [
  "example.com", "127.0.0.1:8787", "localhost:8787", "0x2233", "87 87", "",
  "80", "1023", "65536", "99999", "08787", "-8787", "8787,8787",
  "1,2,3,4,5", "8787,", ",8787", "8787,,8788",
]) {
  assert.throws(
    () => parseRunnerPorts(bad),
    (error: unknown) => error instanceof LocalRunnerHandoffError && error.kind === "invalid_ports",
    `port list ${JSON.stringify(bad)} must be rejected`
  );
}
assert.deepEqual(
  parseConnectFragment(`#pair=${CODE}&runners=8787,8788`),
  { code: CODE, instanceId: INSTANCE, ports: [8787, 8788] }
);
for (const badHash of [
  "", "#", `#pair=${CODE}`, "#runners=8787", `#pair=${CODE}&runners=8787&extra=1`,
  `#pair=${CODE}&pair=${CODE}&runners=8787`, `#pair=bad&runners=8787`,
  `#pair=${CODE}&runners=example.com`, `#pair=${CODE}&runners=99999`,
  `#pair=v1.${INSTANCE}.short&runners=8787`, `#pair=${CODE}x&runners=8787`,
]) {
  assert.throws(
    () => parseConnectFragment(badHash),
    (error: unknown) => error instanceof LocalRunnerHandoffError,
    `fragment ${JSON.stringify(badHash.slice(0, 40))} must be rejected`
  );
}

// --- Fragment stripped before any network call; no request for malformed input ---
{
  const storage = memoryStorage();
  const events: string[] = [];
  const fetchImpl = okFetch(
    { version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [] },
    events
  );
  let strippedUrl = "";
  const result = await consumeConnectFragment({
    location: { hash: `#pair=${CODE}&runners=8787`, pathname: "/connect", search: "" },
    history: { replaceState: (_data, _unused, url) => { events.push("replaceState"); strippedUrl = String(url); } },
    fetchImpl,
    storage,
  });
  assert.equal(result.status, "connected");
  assert.deepEqual(events, ["replaceState", "fetch"], "fragment must be stripped before the exchange");
  assert.ok(!strippedUrl.includes("pair") && !strippedUrl.includes(CODE), "stripped URL must not contain the code");
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0]!.url, "http://127.0.0.1:8787/v1/local-pair/exchange");
  const init = fetchImpl.calls[0]!.init as { headers: Record<string, string>; body: string; credentials?: string };
  assert.equal(init.headers["X-AIBoard-Pair-Version"], "1");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(JSON.parse(init.body), { version: 1, code: CODE });

  // Session lives in sessionStorage (tab-scoped) + memory only.
  assert.equal(readLauncherSession(storage)?.sessionToken, SESSION_TOKEN);
  assert.equal(storage.map.size, 1);
  assert.ok([...storage.map.values()].join("").includes(SESSION_TOKEN));
  assert.deepEqual(getLocalRunnerMetadata(storage), { port: 8787, instanceId: INSTANCE, kind: "runner" });
  assert.deepEqual(getLauncherConnection(storage), { url: "http://127.0.0.1:8787", token: SESSION_TOKEN, source: "launcher" });
  clearLauncherSession(storage);
  assert.equal(readLauncherSession(storage), null);
  assert.equal(storage.map.size, 0);
}

{
  // Malformed fragment: still stripped, but no network call at all.
  const events: string[] = [];
  const fetchImpl = okFetch({}, events);
  const result = await consumeConnectFragment({
    location: { hash: `#pair=${CODE}&runners=example.com`, pathname: "/connect", search: "" },
    history: { replaceState: () => { events.push("replaceState"); } },
    fetchImpl,
    storage: memoryStorage(),
  });
  assert.equal(result.status, "error");
  assert.deepEqual(events, ["replaceState"]);
  assert.equal(fetchImpl.calls.length, 0);
}

{
  // No fragment: manual mode, nothing stripped, no request.
  const fetchImpl = okFetch({});
  const result = await consumeConnectFragment({
    location: { hash: "", pathname: "/connect", search: "" },
    history: { replaceState: () => assert.fail("nothing to strip") },
    fetchImpl,
    storage: memoryStorage(),
  });
  assert.equal(result.status, "manual");
  assert.equal(fetchImpl.calls.length, 0);
}

// --- Instance / port mismatch is rejected and stores nothing ---
{
  const storage = memoryStorage();
  const fetchImpl = okFetch({ version: 1, instanceId: "other_inst", kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [] });
  await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787], fetchImpl, storage }),
    "mismatch"
  );
  assert.equal(readLauncherSession(storage), null);
}
{
  const storage = memoryStorage();
  const fetchImpl = okFetch({ version: 1, instanceId: INSTANCE, kind: "runner", port: 9999, sessionToken: SESSION_TOKEN, peers: [] });
  await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787], fetchImpl, storage }),
    "mismatch"
  );
  assert.equal(readLauncherSession(storage), null);
}
{
  // A peer port outside the original list is an invalid response.
  const storage = memoryStorage();
  const fetchImpl = okFetch({
    version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN,
    peers: [{ instanceId: "peer1", kind: "runner", port: 4242, code: "peer-code" }],
  });
  await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787], fetchImpl, storage }),
    "invalid_response"
  );
  assert.equal(readLauncherSession(storage), null);
}

// --- Consumed/expired code: one attempt, clear status, never retried ---
{
  const storage = memoryStorage();
  let attempts = 0;
  const fetchImpl = (async () => {
    attempts += 1;
    return { ok: false, status: 400, json: async () => ({ error: "Local pairing request refused.", code: "local_pair_refused" }) };
  }) as FetchLike;
  const error = await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787], fetchImpl, storage }),
    "exchange_refused"
  );
  assert.match(error.message, /expired or was already used/);
  assert.equal(attempts, 1, "a refused code must not be retried");
  assert.equal(readLauncherSession(storage), null);
}

// --- Runner unreachable / local-network access blocked ---
{
  const fetchImpl = (async () => { throw new TypeError("Failed to fetch"); }) as FetchLike;
  const error = await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787], fetchImpl, storage: memoryStorage() }),
    "unreachable"
  );
  assert.match(error.message, /local network access/);
  assert.match(error.message, /allow it/);
}

// --- Oversized code rejected before any request ---
{
  const fetchImpl = okFetch({});
  await expectHandoffError(
    exchangeLocalPairCode({ code: `v1.${INSTANCE}.${"A".repeat(600)}`, ports: [8787], fetchImpl, storage: memoryStorage() }),
    "invalid_code"
  );
  assert.equal(fetchImpl.calls.length, 0);
}

// --- Manual fallback: paste code + port ---
{
  const storage = memoryStorage();
  const fetchImpl = okFetch({ version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [] });
  const session = await connectManually({ code: CODE, port: "8787", fetchImpl, storage });
  assert.equal(session.sessionToken, SESSION_TOKEN);
  assert.equal(getLauncherConnection(storage)?.url, "http://127.0.0.1:8787");
  clearLauncherSession(storage);

  const badFetch = okFetch({});
  await expectHandoffError(
    connectManually({ code: CODE, port: "example.com:8787", fetchImpl: badFetch, storage: memoryStorage() }),
    "invalid_ports"
  );
  assert.equal(badFetch.calls.length, 0);

  // Manual fallback with a co-launched account peer on an ephemeral port succeeds and pairs both runners.
  const PEER_INSTANCE = "manual_accounts_peer";
  const PEER_CODE = `v1.${PEER_INSTANCE}.${"M".repeat(43)}`;
  const PEER_TOKEN = `session_${"N".repeat(43)}`;
  const peerStorage = memoryStorage();
  const peerFetch = (async (url: string) => {
    if (url.startsWith("http://127.0.0.1:8787/")) {
      return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [{ instanceId: PEER_INSTANCE, kind: "accounts", port: 65377, code: PEER_CODE }] }) };
    }
    assert.equal(url, "http://127.0.0.1:65377/v1/local-pair/exchange");
    return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: PEER_INSTANCE, kind: "accounts", port: 65377, sessionToken: PEER_TOKEN, peers: [] }) };
  }) as FetchLike;
  const manualCombined = await connectManually({ code: CODE, port: "8787", fetchImpl: peerFetch, storage: peerStorage });
  assert.equal(manualCombined.peerSessions.length, 2);
  assert.equal(manualCombined.failures.length, 0);
  assert.equal(getPeerConnection("accounts", peerStorage)?.url, "http://127.0.0.1:65377");
  clearLauncherSession(peerStorage);
}

// --- Consumers resolve the launcher session first, legacy token second ---
{
  const storage = memoryStorage();
  storeLauncherSession({ port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN }, storage);
  assert.deepEqual(
    resolveRunnerConnection({ runnerUrl: "http://127.0.0.1:8787", runnerToken: "manual-token" }, storage),
    { url: "http://127.0.0.1:8787", token: SESSION_TOKEN, source: "launcher" }
  );
  // A launcher for a different port must not hijack a different Runner's URL.
  assert.deepEqual(
    resolveRunnerConnection({ runnerUrl: "http://127.0.0.1:9999", runnerToken: "manual-token" }, storage),
    { url: "http://127.0.0.1:9999", token: "manual-token", source: "manual" }
  );
  assert.equal(resolveRunnerConnection({ runnerUrl: "http://127.0.0.1:9999", runnerToken: null }, storage), null);
  assert.equal(discussionNeedsLauncherReconnect({ runnerUrl: "http://127.0.0.1:9999", runnerToken: null }, storage), true);
  assert.equal(discussionNeedsLauncherReconnect({ runnerUrl: "http://127.0.0.1:8787", runnerToken: null }, storage), false);

  // In-memory fill-in for display/polling; the persisted record stays clean.
  const resolved = withResolvedRunnerToken({ runnerUrl: "http://127.0.0.1:8787", runnerToken: null }, storage);
  assert.equal(resolved?.runnerToken, SESSION_TOKEN);
  const resolvedWithoutUrl = withResolvedRunnerToken({ runnerUrl: null, runnerToken: null }, storage);
  assert.equal(resolvedWithoutUrl?.runnerUrl, "http://127.0.0.1:8787");
  assert.equal(resolvedWithoutUrl?.runnerToken, SESSION_TOKEN);

  // Persistence sanitizer: launcher token becomes null, manual token untouched.
  assert.equal(sanitizeRunnerTokenForPersistence(SESSION_TOKEN, storage), null);
  assert.equal(sanitizeRunnerTokenForPersistence("manual-token", storage), "manual-token");
  const persisted = { runnerUrl: "http://127.0.0.1:8787", runnerToken: sanitizeRunnerTokenForPersistence(SESSION_TOKEN, storage) };
  assert.ok(!JSON.stringify(persisted).includes(SESSION_TOKEN), "persisted Discussion must not contain the session token");

  clearLauncherSession(storage);
  // No session in this tab: legacy manual setup still works unchanged.
  assert.deepEqual(
    resolveRunnerConnection({ runnerUrl: "http://127.0.0.1:8787", runnerToken: "manual-token" }, storage),
    { url: "http://127.0.0.1:8787", token: "manual-token", source: "manual" }
  );
  assert.equal(resolveRunnerConnection({ runnerUrl: "http://127.0.0.1:8787", runnerToken: null }, storage), null);
  assert.equal(discussionNeedsLauncherReconnect({ runnerUrl: "http://127.0.0.1:8787", runnerToken: null }, storage), true);
}

// --- Revoke: DELETE with the session token, local state always cleared ---
{
  const storage = memoryStorage();
  storeLauncherSession({ port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN }, storage);
  const calls: Array<{ url: string; init?: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init?: Record<string, unknown>) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ version: 1 }) };
  }) as FetchLike;
  assert.equal(await revokeLauncherSession({ fetchImpl, storage }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:8787/v1/local-pair/session");
  assert.equal((calls[0]!.init as { method: string }).method, "DELETE");
  assert.equal((calls[0]!.init as { headers: Record<string, string> }).headers.Authorization, `Bearer ${SESSION_TOKEN}`);
  assert.equal(readLauncherSession(storage), null);
  assert.equal(storage.map.size, 0);
  // Revoking with no session is a no-op and makes no request.
  assert.equal(await revokeLauncherSession({ fetchImpl, storage }), false);
  assert.equal(calls.length, 1);
}

// --- Combined launch: anchor exchange pairs each peer with its own ticket ---
{
  const PEER_INSTANCE = "peer_inst-1";
  const PEER_SECRET = "C".repeat(43);
  const PEER_CODE = `v1.${PEER_INSTANCE}.${PEER_SECRET}`;
  const PEER_TOKEN = `session_${"D".repeat(43)}`;
  const storage = memoryStorage();
  const calls: Array<{ url: string; init?: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init?: Record<string, unknown>) => {
    calls.push({ url, init });
    if (url.startsWith("http://127.0.0.1:8787/")) {
      return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [{ instanceId: PEER_INSTANCE, kind: "accounts", port: 8788, code: PEER_CODE }] }) };
    }
    assert.equal(url, "http://127.0.0.1:8788/v1/local-pair/exchange");
    assert.deepEqual(JSON.parse((init as { body: string }).body), { version: 1, code: PEER_CODE });
    return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: PEER_INSTANCE, kind: "accounts", port: 8788, sessionToken: PEER_TOKEN, peers: [] }) };
  }) as FetchLike;
  const combined = await exchangeLocalPairCode({ code: CODE, ports: [8787, 8788], fetchImpl, storage });
  assert.equal(combined.sessionToken, SESSION_TOKEN);
  assert.equal(combined.failures.length, 0);
  assert.equal(combined.peerSessions.length, 2);
  assert.deepEqual(getPeerConnection("accounts", storage), { url: "http://127.0.0.1:8788", token: PEER_TOKEN, source: "launcher" });
  assert.equal(readLauncherSessions(storage).runner?.sessionToken, SESSION_TOKEN);
  // Session tokens of every kind are stripped before persistence.
  assert.equal(sanitizeRunnerTokenForPersistence(PEER_TOKEN, storage), null);
  clearLauncherSession(storage);
  assert.deepEqual(readLauncherSessions(storage), {});
  assert.equal(getPeerConnection("accounts", storage), null);
}

{
  // Partial failure: the peer refuses; the anchor connection is kept and the
  // consumed peer ticket is attempted exactly once.
  const PEER_INSTANCE = "peer_inst-2";
  const PEER_CODE = `v1.${PEER_INSTANCE}.${"E".repeat(43)}`;
  const storage = memoryStorage();
  let peerAttempts = 0;
  const fetchImpl = (async (url: string) => {
    if (url.startsWith("http://127.0.0.1:8787/")) {
      return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [{ instanceId: PEER_INSTANCE, kind: "legacy", port: 8789, code: PEER_CODE }] }) };
    }
    peerAttempts += 1;
    return { ok: false, status: 400, json: async () => ({ error: "Local pairing request refused.", code: "local_pair_refused" }) };
  }) as FetchLike;
  const combined = await exchangeLocalPairCode({ code: CODE, ports: [8787, 8789], fetchImpl, storage });
  assert.equal(combined.peerSessions.length, 1);
  assert.equal(combined.failures.length, 1);
  assert.equal(combined.failures[0]!.kind, "legacy");
  assert.equal(combined.failures[0]!.port, 8789);
  assert.equal(peerAttempts, 1, "a consumed peer ticket must not be retried");
  assert.equal(getLauncherConnection(storage)?.token, SESSION_TOKEN);
  assert.equal(getPeerConnection("legacy", storage), null);
  clearLauncherSession(storage);

  // A previously stored peer session from an older Runner launch must be cleared when a new anchor
  // exchange succeeds, even if the new peer exchange fails or is absent.
  storeLauncherSession({ port: 53028, instanceId: "old_accounts", kind: "accounts", sessionToken: `session_${"Z".repeat(43)}` }, storage);
  assert.equal(getPeerConnection("accounts", storage)?.url, "http://127.0.0.1:53028");
  await exchangeLocalPairCode({ code: CODE, ports: [8787, 8789], fetchImpl, storage });
  assert.equal(getPeerConnection("accounts", storage), null, "stale peer session from previous launch must be cleared");
  clearLauncherSession(storage);
}

{
  // A peer that returns further peers is rejected and stores nothing.
  const PEER_INSTANCE = "peer_inst-3";
  const PEER_CODE = `v1.${PEER_INSTANCE}.${"F".repeat(43)}`;
  const storage = memoryStorage();
  const fetchImpl = (async (url: string) => {
    if (url.startsWith("http://127.0.0.1:8787/")) {
      return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [{ instanceId: PEER_INSTANCE, kind: "bench", port: 8790, code: PEER_CODE }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ version: 1, instanceId: PEER_INSTANCE, kind: "bench", port: 8790, sessionToken: `session_${"G".repeat(43)}`, peers: [{ instanceId: "x", kind: "legacy", port: 8790, code: PEER_CODE }] }) };
  }) as FetchLike;
  const combined = await exchangeLocalPairCode({ code: CODE, ports: [8787, 8790], fetchImpl, storage });
  assert.equal(combined.failures.length, 1);
  assert.equal(combined.failures[0]!.kind, "bench");
  assert.equal(getPeerConnection("bench", storage), null);
  assert.equal(getLauncherConnection(storage)?.token, SESSION_TOKEN);
  clearLauncherSession(storage);
}

{
  // An unknown/extra peer kind from the anchor is an invalid response.
  const storage = memoryStorage();
  const fetchImpl = okFetch({
    version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN,
    peers: [{ instanceId: "peerx", kind: "runner", port: 8788, code: `v1.peerx.${"H".repeat(43)}` }],
  });
  await expectHandoffError(
    exchangeLocalPairCode({ code: CODE, ports: [8787, 8788], fetchImpl, storage }),
    "invalid_response"
  );
  assert.equal(readLauncherSession(storage), null);
}

{
  // A browser's fetch rejects with "Illegal invocation" when it is called on any object but the global
  // (`input.fetchImpl(...)`); Node's fetch does not, so every test above that injects its own fetch missed it.
  // This stub behaves like the browser's. Both the page's default fetch and a caller's unbound one must pair
  // the Runner and its account runner, and the default fetch must also revoke both sessions.
  const ACCOUNTS_INSTANCE = "accounts_inst-1";
  const ACCOUNTS_CODE = `v1.${ACCOUNTS_INSTANCE}.${"J".repeat(43)}`;
  const ACCOUNTS_TOKEN = `session_${"K".repeat(43)}`;
  const requests: string[] = [];
  function browserLikeFetch(this: unknown, url: string, init?: Record<string, unknown>) {
    if (this !== undefined && this !== globalThis) {
      return Promise.reject(new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation"));
    }
    requests.push(`${String(init?.method)} ${url}`);
    const body = url === "http://127.0.0.1:8787/v1/local-pair/exchange"
      ? { version: 1, instanceId: INSTANCE, kind: "runner", port: 8787, sessionToken: SESSION_TOKEN, peers: [{ instanceId: ACCOUNTS_INSTANCE, kind: "accounts", port: 8788, code: ACCOUNTS_CODE }] }
      : url === "http://127.0.0.1:8788/v1/local-pair/exchange"
        ? { version: 1, instanceId: ACCOUNTS_INSTANCE, kind: "accounts", port: 8788, sessionToken: ACCOUNTS_TOKEN, peers: [] }
        : { version: 1 };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  }
  const pairBothRunners = async (fetchImpl: FetchLike | undefined, storage: StorageLike) => {
    const result = await consumeConnectFragment({
      location: { hash: `#pair=${CODE}&runners=8787,8788`, pathname: "/connect", search: "" },
      history: { replaceState: () => {} },
      fetchImpl,
      storage,
    });
    assert.equal(result.status, "connected", result.status === "error" ? result.error.message : "not connected");
    assert.deepEqual(result.status === "connected" ? result.failures : null, []);
    assert.equal(getLauncherConnection(storage)?.token, SESSION_TOKEN);
    assert.equal(getPeerConnection("accounts", storage)?.token, ACCOUNTS_TOKEN);
  };

  const globals = globalThis as { fetch?: unknown };
  const nodeFetch = globals.fetch;
  globals.fetch = browserLikeFetch;
  try {
    const storage = memoryStorage();
    await pairBothRunners(undefined, storage);
    assert.equal(await revokeLauncherSession({ storage }), true);
    assert.deepEqual(requests, [
      "POST http://127.0.0.1:8787/v1/local-pair/exchange",
      "POST http://127.0.0.1:8788/v1/local-pair/exchange",
      "DELETE http://127.0.0.1:8787/v1/local-pair/session",
      "DELETE http://127.0.0.1:8788/v1/local-pair/session",
    ]);
    assert.equal(readLauncherSession(storage), null);
  } finally {
    globals.fetch = nodeFetch;
  }

  requests.length = 0;
  const storage = memoryStorage();
  await pairBothRunners(browserLikeFetch as FetchLike, storage);
  assert.deepEqual(requests, [
    "POST http://127.0.0.1:8787/v1/local-pair/exchange",
    "POST http://127.0.0.1:8788/v1/local-pair/exchange",
  ]);
  clearLauncherSession(storage);
}

// --- Same-origin multi-tab BroadcastChannel handoff (ephemeral, never persistent) ---
{
  // In-memory fake BroadcastChannel bus: delivers messages asynchronously to all other open endpoints on the same channel name.
  function createFakeBroadcastBus(): {
    factory: BroadcastChannelFactory;
    messages: Array<{ channel: string; data: unknown }>;
  } {
    type Endpoint = {
      name: string;
      closed: boolean;
      listeners: Set<(event: { data: unknown }) => void>;
    };
    const endpoints = new Set<Endpoint>();
    const messages: Array<{ channel: string; data: unknown }> = [];
    const factory: BroadcastChannelFactory = (name: string): BroadcastChannelLike => {
      const endpoint: Endpoint = { name, closed: false, listeners: new Set() };
      endpoints.add(endpoint);
      return {
        postMessage(data: unknown) {
          if (endpoint.closed) return;
          const cloned = structuredClone(data);
          messages.push({ channel: name, data: cloned });
          queueMicrotask(() => {
            for (const target of Array.from(endpoints)) {
              if (target === endpoint || target.closed || target.name !== name) continue;
              for (const listener of Array.from(target.listeners)) {
                listener({ data: structuredClone(cloned) });
              }
            }
          });
        },
        addEventListener(_type, listener) {
          endpoint.listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          endpoint.listeners.delete(listener);
        },
        close() {
          endpoint.closed = true;
          endpoint.listeners.clear();
          endpoints.delete(endpoint);
        },
      };
    };
    return { factory, messages };
  }

  // 1) A newly opened unpaired tab inherits runner + accounts from an already-connected tab.
  {
    const bus = createFakeBroadcastBus();
    const ACCOUNTS_TOKEN = `session_${"M".repeat(43)}`;
    const peerChannel = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    peerChannel.addEventListener("message", (event) => {
      const msg = event.data as { type?: string; requestId?: string };
      if (msg?.type === "request-session" && msg.requestId) {
        peerChannel.postMessage({
          version: 1,
          type: "offer-session",
          requestId: msg.requestId,
          senderId: "tab-connected-1",
          lastActiveAt: 1000,
          sessions: [
            { port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN },
            { port: 8788, instanceId: "acc_inst-1", kind: "accounts", sessionToken: ACCOUNTS_TOKEN },
          ],
        });
      }
    });

    const newTabStorage = memoryStorage();
    clearLauncherSession(newTabStorage);
    let changeNotifications = 0;
    const stopNotify = onLauncherSessionChange(() => { changeNotifications += 1; });
    try {
      const inherited = await inheritLauncherSessionFromOpenTabs({
        storage: newTabStorage,
        channelFactory: bus.factory,
        senderId: "tab-new-1",
        timeoutMs: 80,
        settleMs: 10,
        allowOnConnectPage: true,
      });
      assert.equal(inherited, true);
      assert.equal(getLauncherConnection(newTabStorage)?.url, "http://127.0.0.1:8787");
      assert.equal(getLauncherConnection(newTabStorage)?.token, SESSION_TOKEN);
      assert.equal(getPeerConnection("accounts", newTabStorage)?.url, "http://127.0.0.1:8788");
      assert.equal(getPeerConnection("accounts", newTabStorage)?.token, ACCOUNTS_TOKEN);
      assert.equal(changeNotifications, 1, "batched cross-tab adoption fires one change event");
    } finally {
      stopNotify();
      peerChannel.close();
      clearLauncherSession(newTabStorage);
    }
  }

  // 2) Multi-Runner tie-breaking: when two tabs are connected to different Runners, the most recently active tab wins.
  {
    const bus = createFakeBroadcastBus();
    const TOKEN_A = `session_${"1".repeat(43)}`;
    const TOKEN_B = `session_${"2".repeat(43)}`;
    const tabA = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    const tabB = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    tabA.addEventListener("message", (event) => {
      const msg = event.data as { type?: string; requestId?: string };
      if (msg?.type === "request-session" && msg.requestId) {
        tabA.postMessage({
          version: 1,
          type: "offer-session",
          requestId: msg.requestId,
          senderId: "tab-runner-a",
          lastActiveAt: 1000,
          sessions: [{ port: 9101, instanceId: "runner_a", kind: "runner", sessionToken: TOKEN_A }],
        });
      }
    });
    tabB.addEventListener("message", (event) => {
      const msg = event.data as { type?: string; requestId?: string };
      if (msg?.type === "request-session" && msg.requestId) {
        tabB.postMessage({
          version: 1,
          type: "offer-session",
          requestId: msg.requestId,
          senderId: "tab-runner-b",
          lastActiveAt: 5000,
          sessions: [{ port: 9202, instanceId: "runner_b", kind: "runner", sessionToken: TOKEN_B }],
        });
      }
    });

    const newTabStorage = memoryStorage();
    clearLauncherSession(newTabStorage);
    try {
      const inherited = await inheritLauncherSessionFromOpenTabs({
        storage: newTabStorage,
        channelFactory: bus.factory,
        senderId: "tab-new-2",
        timeoutMs: 80,
        settleMs: 15,
        allowOnConnectPage: true,
      });
      assert.equal(inherited, true);
      assert.equal(getLauncherConnection(newTabStorage)?.url, "http://127.0.0.1:9202");
      assert.equal(getLauncherConnection(newTabStorage)?.token, TOKEN_B);
    } finally {
      tabA.close();
      tabB.close();
      clearLauncherSession(newTabStorage);
    }
  }

  // 3) Per-tab isolation: a tab already connected to Runner B ignores session-connected broadcasts from Runner A.
  {
    const bus = createFakeBroadcastBus();
    const TOKEN_A = `session_${"3".repeat(43)}`;
    const TOKEN_B = `session_${"4".repeat(43)}`;
    const tabBStorage = memoryStorage();
    clearLauncherSession(tabBStorage);
    storeLauncherSession({ port: 9202, instanceId: "runner_b", kind: "runner", sessionToken: TOKEN_B }, tabBStorage);

    const stopSync = startLauncherSessionSync({
      storage: tabBStorage,
      channelFactory: bus.factory,
      senderId: "tab-b",
      allowOnConnectPage: true,
    });
    const tabAChannel = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    try {
      tabAChannel.postMessage({
        version: 1,
        type: "session-connected",
        senderId: "tab-a",
        lastActiveAt: 9999,
        sessions: [{ port: 9101, instanceId: "runner_a", kind: "runner", sessionToken: TOKEN_A }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getLauncherConnection(tabBStorage)?.url, "http://127.0.0.1:9202");
      assert.equal(getLauncherConnection(tabBStorage)?.token, TOKEN_B);

      // Also verify that inheritLauncherSessionFromOpenTabs is a no-op when already connected.
      const inherited = await inheritLauncherSessionFromOpenTabs({
        storage: tabBStorage,
        channelFactory: bus.factory,
        senderId: "tab-b",
        timeoutMs: 40,
        settleMs: 10,
        allowOnConnectPage: true,
      });
      assert.equal(inherited, false);
      assert.equal(getLauncherConnection(tabBStorage)?.token, TOKEN_B);
    } finally {
      stopSync();
      tabAChannel.close();
      clearLauncherSession(tabBStorage);
    }
  }

  // 4) Already-open unpaired tab adopts session-connected and responder answers request-session.
  {
    const bus = createFakeBroadcastBus();
    const ACCOUNTS_TOKEN = `session_${"5".repeat(43)}`;
    const storage = memoryStorage();
    clearLauncherSession(storage);
    const stopSync = startLauncherSessionSync({
      storage,
      channelFactory: bus.factory,
      senderId: "tab-idle",
      getLastActiveAt: () => 4321,
      allowOnConnectPage: true,
    });
    const peer = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    const receivedOffers: Array<{ requestId: string; sessions: unknown[]; lastActiveAt: number }> = [];
    peer.addEventListener("message", (event) => {
      const msg = event.data as { type?: string; requestId?: string; sessions?: unknown[]; lastActiveAt?: number };
      if (msg?.type === "offer-session" && msg.requestId && Array.isArray(msg.sessions)) {
        receivedOffers.push({ requestId: msg.requestId, sessions: msg.sessions, lastActiveAt: msg.lastActiveAt ?? 0 });
      }
    });
    try {
      peer.postMessage({
        version: 1,
        type: "session-connected",
        senderId: "tab-pairer",
        lastActiveAt: 1234,
        sessions: [
          { port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getLauncherConnection(storage)?.token, SESSION_TOKEN);
      assert.equal(getPeerConnection("accounts", storage), null);

      // Same-Runner peer merge adds missing peer kinds without disturbing runner.
      peer.postMessage({
        version: 1,
        type: "session-connected",
        senderId: "tab-pairer",
        lastActiveAt: 1235,
        sessions: [
          { port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN },
          { port: 8788, instanceId: "acc_inst-2", kind: "accounts", sessionToken: ACCOUNTS_TOKEN },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getPeerConnection("accounts", storage)?.token, ACCOUNTS_TOKEN);

      // Now this tab answers a future tab's request-session with both runner and accounts.
      peer.postMessage({
        version: 1,
        type: "request-session",
        requestId: "req_from_tab_c",
        senderId: "tab-c",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(receivedOffers.length, 1);
      assert.equal(receivedOffers[0]!.requestId, "req_from_tab_c");
      assert.equal(receivedOffers[0]!.lastActiveAt, 4321);
      assert.equal(receivedOffers[0]!.sessions.length, 2);
    } finally {
      stopSync();
      peer.close();
      clearLauncherSession(storage);
    }
  }

  // 5) exchangeLocalPairCode broadcasts session-connected, and revokeLauncherSession broadcasts non-secret session-revoked.
  {
    const bus = createFakeBroadcastBus();
    const storage = memoryStorage();
    clearLauncherSession(storage);
    const fetchImpl = okFetch({
      version: 1,
      instanceId: INSTANCE,
      kind: "runner",
      port: 8787,
      sessionToken: SESSION_TOKEN,
      peers: [],
    });
    await exchangeLocalPairCode({
      code: CODE,
      ports: [8787],
      fetchImpl,
      storage,
      channelFactory: bus.factory,
    });
    const connectedMsg = bus.messages.find((entry) => (entry.data as { type?: string }).type === "session-connected");
    assert.ok(connectedMsg, "exchangeLocalPairCode should broadcast session-connected");

    await revokeLauncherSession({ fetchImpl, storage, channelFactory: bus.factory });
    const revokedMsg = bus.messages.find((entry) => (entry.data as { type?: string }).type === "session-revoked");
    assert.ok(revokedMsg, "revokeLauncherSession should broadcast session-revoked");
    assert.ok(!JSON.stringify(revokedMsg!.data).includes(SESSION_TOKEN), "session-revoked must never include session tokens");

    // Verify a sibling tab holding that exact session clears it on session-revoked, while a different Runner stays connected.
    const siblingStorage = memoryStorage();
    storeLauncherSession({ port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN }, siblingStorage);
    const stopSibling = startLauncherSessionSync({
      storage: siblingStorage,
      channelFactory: bus.factory,
      senderId: "tab-sibling",
      allowOnConnectPage: true,
    });
    const sender = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    try {
      // Unrelated Runner revocation is ignored.
      sender.postMessage({
        version: 1,
        type: "session-revoked",
        senderId: "tab-other",
        revoked: [{ port: 9999, instanceId: "other_inst", kind: "runner" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getLauncherConnection(siblingStorage)?.token, SESSION_TOKEN);

      // Matching Runner revocation clears the sibling tab.
      sender.postMessage({
        version: 1,
        type: "session-revoked",
        senderId: "tab-other",
        revoked: [{ port: 8787, instanceId: INSTANCE, kind: "runner" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getLauncherConnection(siblingStorage), null);
    } finally {
      stopSibling();
      sender.close();
      clearLauncherSession(siblingStorage);
    }
  }

  // 6) Malformed BroadcastChannel payloads are rejected and store nothing.
  {
    const bus = createFakeBroadcastBus();
    const storage = memoryStorage();
    clearLauncherSession(storage);
    const stopSync = startLauncherSessionSync({
      storage,
      channelFactory: bus.factory,
      senderId: "tab-clean",
      allowOnConnectPage: true,
    });
    const attacker = bus.factory(LOCAL_RUNNER_SESSION_CHANNEL_NAME);
    try {
      for (const badPayload of [
        { version: 1, type: "session-connected", senderId: "evil", sessions: [{ port: 80, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN }] },
        { version: 1, type: "session-connected", senderId: "evil", sessions: [{ port: 8787, instanceId: "bad inst!", kind: "runner", sessionToken: SESSION_TOKEN }] },
        { version: 1, type: "session-connected", senderId: "evil", sessions: [{ port: 8787, instanceId: INSTANCE, kind: "unknown", sessionToken: SESSION_TOKEN }] },
        { version: 1, type: "session-connected", senderId: "evil", sessions: [{ port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: "" }] },
        { version: 2, type: "session-connected", senderId: "evil", sessions: [{ port: 8787, instanceId: INSTANCE, kind: "runner", sessionToken: SESSION_TOKEN }] },
      ]) {
        attacker.postMessage(badPayload);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(readLauncherSession(storage), null);
      assert.equal(storage.map.size, 0);
    } finally {
      stopSync();
      attacker.close();
      clearLauncherSession(storage);
    }
  }
}

console.log("PASS local runner handoff");
}

void main();
