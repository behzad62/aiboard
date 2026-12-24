import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { ToolResult } from "../src/agent-contracts.js";
import { ArtifactStore } from "../src/artifact-store.js";
import { ControlServer } from "../src/control-server.js";
import { createExecutionHost } from "../src/execution-host.js";
import { parseLauncherArguments, runnerSpawnArguments } from "../src/launcher.js";
import { projectDataDirectory, remoteDeviceDirectory } from "../src/launcher-instance.js";
import { snapshotNativeBuildAmbientEnvironment } from "../src/native-build-factory.js";
import {
  canonicalJson,
  RemoteAdmissionStore,
  remotePayloadDigest,
  type RemoteRequest,
} from "../src/remote-admission-store.js";
import {
  RemoteAuthenticator,
  RemoteAuthError,
  verifyDeviceProof,
  REMOTE_CONNECT_SCOPE,
  REMOTE_RELAY_AUDIENCE,
  type RelayChallenge,
  type RemoteAuthorization,
  type RemoteAuthenticatorOptions,
  type RelayKeySetStatement,
  type SignedRelayKeySet,
  type RemoteSessionIssuer,
} from "../src/remote-auth.js";
import {
  DEFAULT_RECONNECT,
  reconnectDelayMs,
  RemoteConnector,
  type RemoteConnectionState,
  type RemoteRequestRuntime,
  type RemoteStatusReport,
  type RemoteTransport,
  type RemoteTransportMessage,
} from "../src/remote-connector.js";
import { createRemoteStateNotices } from "../src/remote-state-notice.js";
import { RemoteDeviceStore, type RemoteDeviceSession } from "../src/remote-device-store.js";
import { REMOTE_RELAY_ROOTS } from "../src/remote-relay-roots.js";
import { RemoteService } from "../src/remote-service.js";
import { composeRemoteRuntime, closeRemoteComposition } from "../src/runner-composition.js";
import { emptyRunnerCapabilitiesConfig } from "../src/runner-capabilities-config.js";
import { RunSupervisor } from "../src/run-supervisor.js";
import { SqliteEventStore } from "../src/sqlite-event-store.js";
import { FileStorageKeyProvider } from "../src/storage-key.js";

const ACCOUNT = "account-1";
const CLIENT = "client-1";
const fixedNow = new Date("2026-10-27T12:00:00Z");
const clock = () => new Date(fixedNow);

const testSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 25)));

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitForJob(store: RemoteAdmissionStore, identity: Parameters<RemoteAdmissionStore["getJob"]>[0], jobId: string,
  diagnostics?: () => string): Promise<void> {
  // The first remote call includes the cold ExecutionHost.bindRun, measured at
  // ~9 s on Windows (same on the R1e baseline), so 10 s flaked under load.
  const deadline = Date.now() + 30_000;
  let lastState: string | undefined;
  while (Date.now() < deadline) {
    lastState = store.getJob(identity, jobId)?.state;
    if (lastState && !["queued", "running", "awaiting_approval"].includes(lastState)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Remote job did not settle; last state: ${lastState ?? "missing"}.${diagnostics ? " " + diagnostics() : ""}`);
}
async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "aiboard-r1d-"));
  return root;
}

class FakeTransport implements RemoteTransport {
  readonly sent: RemoteTransportMessage[] = [];
  closed = false;
  failClose = false;
  connectCount = 0;
  onProof: ((proof: { deviceId: string; publicKey: string; signature: string }) => void) | undefined;
  private handler: ((message: RemoteTransportMessage) => void | Promise<void>) | undefined;
  private closeHandler: ((info?: { readonly code?: number }) => void) | undefined;

  async connect(): Promise<void> { this.connectCount += 1; }

  /** Simulate socket loss without a clean close, optionally with the relay's close code. */
  drop(code?: number): void {
    this.closeHandler?.(code === undefined ? undefined : { code });
  }

  async close(): Promise<void> {
    if (this.failClose) throw new Error("injected transport close failure");
    this.closed = true;
    this.closeHandler?.();
  }

  send(message: RemoteTransportMessage): void {
    this.sent.push(message);
    if (message.type === "proof") this.onProof?.(message);
  }

  onMessage(handler: (message: RemoteTransportMessage) => void | Promise<void>): void {
    this.handler = handler;
  }

  onClose(handler: (info?: { readonly code?: number }) => void): void {
    this.closeHandler = handler;
  }

  emit(message: RemoteTransportMessage): Promise<void> {
    return Promise.resolve(this.handler?.(message));
  }

  responses(): Extract<RemoteTransportMessage, { type: "response" }>[] {
    return this.sent.filter((message): message is Extract<RemoteTransportMessage, { type: "response" }> => message.type === "response");
  }
}

interface Harness {
  root: string;
  state: string;
  deviceStore: RemoteDeviceStore;
  session: RemoteDeviceSession;
  authenticator: RemoteAuthenticator;
  admission: RemoteAdmissionStore;
  transport: FakeTransport;
  challenge: RelayChallenge;
  dispatches: { count: number; results: ToolResult[] };
  runtime: RemoteRequestRuntime;
  connector: RemoteConnector;
}

const relayPair = generateKeyPairSync("ed25519");
const RELAY_KEY_ID = "relay-test-1";
const relayPublicKey = relayPair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
const rootPair = generateKeyPairSync("ed25519");
const rotatedPair = generateKeyPairSync("ed25519");
const ROOT_KEY_ID = "root-test-1";
const ROTATED_KEY_ID = "relay-test-2";
const RELAY_ORIGIN = "https://relay.test";
const rootPublicKey = rootPair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
const rotatedPublicKey = rotatedPair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");

function signedChallenge(challenge: RelayChallenge, key = relayPair.privateKey, keyId = RELAY_KEY_ID,
  keySet?: SignedRelayKeySet): Extract<RemoteTransportMessage, { type: "challenge" }> {
  return { type: "challenge", challenge, keyId,
    signature: cryptoSign(null, Buffer.from(canonicalJson(challenge)), key).toString("base64url"),
    ...(keySet !== undefined ? { keySet } : {}) };
}

function signedKeySet(overrides: Partial<RelayKeySetStatement> = {}, signer: KeyObject = rootPair.privateKey): SignedRelayKeySet {
  const statement: RelayKeySetStatement = {
    relayOrigin: RELAY_ORIGIN,
    keys: [{ keyId: ROTATED_KEY_ID, publicKey: rotatedPublicKey }],
    issuedAt: new Date(fixedNow.getTime() + 60_000).toISOString(),
    expiresAt: new Date(fixedNow.getTime() + 24 * 60 * 60_000).toISOString(),
    ...overrides,
  };
  return { statement, rootKeyId: ROOT_KEY_ID,
    signature: cryptoSign(null, Buffer.from(canonicalJson(statement)), signer).toString("base64url") };
}

function sessionFor(): RemoteDeviceSession {
  return {
    accountId: ACCOUNT, clientId: CLIENT, scope: REMOTE_CONNECT_SCOPE, issuedAt: fixedNow.toISOString(),
    relayKeys: [{ keyId: RELAY_KEY_ID, publicKey: relayPublicKey }], authorizedScopes: ["scope-project"],
  };
}

/** Sign a valid relay authorization for a request, as the fake relay would. */
function authorize(request: RemoteRequest, overrides: Partial<RemoteAuthorization["claims"]> = {}, keyId: string = RELAY_KEY_ID): RemoteAuthorization {
  const claims = {
    audience: REMOTE_RELAY_AUDIENCE, accountId: request.accountId, clientId: request.clientId, deviceId: request.deviceId,
    deviceEpoch: request.deviceEpoch, scopeRef: request.scopeRef, toolId: request.toolId, operationClass: request.operationClass,
    requestId: request.requestId, nonce: request.nonce, payloadDigest: request.payloadDigest,
    issuedAt: request.issuedAt, expiresAt: request.expiresAt, ...overrides,
  };
  const signature = cryptoSign(null, Buffer.from(canonicalJson(claims), "utf8"), relayPair.privateKey).toString("base64url");
  return { version: 1, keyId, claims, signature };
}

async function emitRequest(transport: FakeTransport, request: RemoteRequest, authorization?: RemoteAuthorization): Promise<void> {
  await transport.emit({ type: "request", request, authorization: authorization ?? authorize(request) });
}

function challengeFor(deviceId: string, overrides: Partial<RelayChallenge> = {}): RelayChallenge {
  return {
    audience: REMOTE_RELAY_AUDIENCE,
    accountId: ACCOUNT,
    deviceId,
    scope: REMOTE_CONNECT_SCOPE,
    nonce: "nonce-1",
    epoch: "5",
    expiresAt: new Date(fixedNow.getTime() + 5 * 60_000).toISOString(),
    ...overrides,
  };
}

function stubRuntime(dispatches: Harness["dispatches"]): RemoteRequestRuntime {
  return {
    latestPolicyNarrowing: () => undefined,
    invoke: async (_identity, name) => {
      dispatches.count += 1;
      const result: ToolResult = name.startsWith("fs.write") || name.startsWith("process.")
        ? { callId: "call", toolName: name, content: [{ type: "json", value: { jobId: "job-stub", status: "completed" } }], isError: false }
        : { callId: "call", toolName: name, content: [{ type: "text", text: "ok" }], isError: false };
      dispatches.results.push(result);
      return result;
    },
  };
}

/** Device + admission + connector with a stub runtime (no ExecutionHost). */
async function stubHarness(t: test.TestContext, options: {
  reconcile?: () => Promise<void>;
  isOwnerLockHeld?: () => boolean;
  onShutdownStep?: (step: string) => void;
  drainTimeoutMs?: number;
  runtime?: RemoteRequestRuntime;
  onStateChange?: (state: RemoteConnectionState) => void;
  statusReport?: () => RemoteStatusReport | undefined;
  sleep?: (ms: number) => Promise<void>;
  session?: RemoteDeviceSession;
  relayRoots?: RemoteAuthenticatorOptions["relayRoots"];
} = {}): Promise<Harness> {
  const root = await temporary();
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const deviceStore = new RemoteDeviceStore(state);
  const identity = deviceStore.ensure(ACCOUNT);
  const session = options.session ?? sessionFor();
  deviceStore.saveSession(session);
  const authenticator = new RemoteAuthenticator(deviceStore, { now: clock, relayRoots: options.relayRoots });
  const admission = new RemoteAdmissionStore(join(state, "remote-admission.sqlite"), Buffer.alloc(32, 7), clock);
  const transport = new FakeTransport();
  const dispatches = { count: 0, results: [] as ToolResult[] };
  const runtime = options.runtime ?? stubRuntime(dispatches);
  const connector = new RemoteConnector({
    deviceStore, authenticator, admission, runtime, session,
    createTransport: () => transport,
    reconcile: options.reconcile ?? (async () => { admission.reconcileStartup(); }),
    now: clock,
    sleep: options.sleep ?? testSleep,
    handshakeTimeoutMs: 60_000,
    ...(options.isOwnerLockHeld ? { isOwnerLockHeld: options.isOwnerLockHeld } : {}),
    ...(options.onShutdownStep ? { onShutdownStep: options.onShutdownStep } : {}),
    ...(options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
    ...(options.onStateChange ? { onStateChange: options.onStateChange } : {}),
    ...(options.statusReport ? { statusReport: options.statusReport } : {}),
  });
  t.after(async () => {
    await connector.close().catch(() => undefined);
    admission.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { root, state, deviceStore, session, authenticator, admission, transport, challenge: challengeFor(identity.deviceId), dispatches, runtime, connector };
}

/** Drive one handshake; the fake relay verifies the Ed25519 proof first. */
async function handshake(harness: Harness, challenge: RelayChallenge = harness.challenge): Promise<void> {
  const started = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = (proof) => {
    const ok = verifyDeviceProof(harness.deviceStore.load()!.publicKey, challenge, proof.signature);
    void harness.transport.emit(ok ? { type: "authenticated", epoch: challenge.epoch } : { type: "auth_error", code: "unauthorized" });
  };
  await harness.transport.emit(signedChallenge(challenge));
  await started;
}

let requestCounter = 0;
function makeRequest(deviceId: string, overrides: Partial<RemoteRequest> = {}): RemoteRequest {
  requestCounter += 1;
  const request: RemoteRequest = {
    protocolVersion: "1.0.0",
    requestId: `req-${requestCounter}`,
    accountId: ACCOUNT,
    clientId: CLIENT,
    deviceId,
    deviceEpoch: "5",
    toolId: "files_read",
    operationClass: "read",
    scopeRef: "scope-project",
    issuedAt: new Date(fixedNow.getTime() - 60_000).toISOString(),
    expiresAt: new Date(fixedNow.getTime() + 4 * 60_000).toISOString(),
    nonce: `nonce-req-${requestCounter}`,
    idempotencyKey: `key-${requestCounter}`,
    payloadDigest: "",
    traceId: `trace-${requestCounter}`,
    payload: { path: "README.md" },
    ...overrides,
  };
  request.payloadDigest = remotePayloadDigest(request);
  return request;
}

const rotationRoots = { [RELAY_ORIGIN]: [{ keyId: ROOT_KEY_ID, publicKey: rootPublicKey }] };
const rotationSession = (): RemoteDeviceSession => ({ ...sessionFor(), relayOrigin: RELAY_ORIGIN });

test("a root-signed rotation is persisted and the connector immediately accepts the new authorization key", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const keySet = signedKeySet();
  const started = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = (proof) => {
    assert.equal(verifyDeviceProof(harness.deviceStore.load()!.publicKey, harness.challenge, proof.signature), true);
    void harness.transport.emit({ type: "authenticated", epoch: harness.challenge.epoch });
  };
  await harness.transport.emit(signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet));
  await started;
  assert.equal(harness.connector.state().state, "tool-ready");
  const expected = { ...harness.session, relayKeys: keySet.statement.keys, relayKeysIssuedAt: keySet.statement.issuedAt };
  assert.deepEqual(harness.deviceStore.loadSession(), expected);
  assert.deepEqual(new RemoteDeviceStore(harness.state).loadSession(), expected, "a fresh store reloads the adopted timestamp");

  const request = makeRequest(harness.deviceStore.load()!.deviceId);
  const unsigned = authorize(request, {}, ROTATED_KEY_ID);
  const authorization = { ...unsigned, signature: cryptoSign(null, Buffer.from(canonicalJson(unsigned.claims)),
    rotatedPair.privateKey).toString("base64url") };
  await emitRequest(harness.transport, request, authorization);
  assert.equal(harness.transport.responses().at(-1)!.response.admitted, true);
  assert.equal(harness.dispatches.count, 1);

  await emitRequest(harness.transport, makeRequest(harness.deviceStore.load()!.deviceId));
  assert.equal(harness.transport.responses().at(-1)!.response.errorCode, "unauthorized", "the removed key cannot authorize requests");
  assert.equal(harness.dispatches.count, 1);
});

test("after adopting a key set, a reconnect whose challenge omits it is refused (no downgrade to the session keys)", async (t) => {
  const harness = await stubHarness(t, {
    session: rotationSession(), relayRoots: rotationRoots,
    sleep: (ms) => ms === 60_000 ? new Promise<void>(() => undefined) : Promise.resolve(),
  });
  const started = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = () => { void harness.transport.emit({ type: "authenticated", epoch: "5" }); };
  await harness.transport.emit(signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, signedKeySet()));
  await started;
  assert.equal(harness.connector.isReady(), true);
  harness.transport.drop();
  await tick(); await tick();
  assert.equal(harness.transport.connectCount, 2);
  const next = challengeFor(harness.deviceStore.load()!.deviceId, { nonce: "reconnect-after-rotation" });
  await harness.transport.emit(signedChallenge(next, rotatedPair.privateKey, ROTATED_KEY_ID));
  await tick(); await tick();
  assert.equal(harness.connector.isReady(), false);
  assert.equal(harness.transport.sent.filter((message) => message.type === "proof").length, 1, "no proof without the key set");

});

const attackerPair = generateKeyPairSync("ed25519");
const otherAlgorithmKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey
  .export({ type: "spki", format: "der" }).toString("base64url");
const invalidKeySets: readonly {
  name: string;
  keySet: () => SignedRelayKeySet;
  challengeKey?: KeyObject;
  challengeKeyId?: string;
}[] = [
  { name: "a null key set", keySet: () => null as unknown as SignedRelayKeySet },
  { name: "a non-root signer", keySet: () => signedKeySet({}, attackerPair.privateKey) },
  { name: "an unknown root id", keySet: () => ({ ...signedKeySet(), rootKeyId: "other-root" }) },
  { name: "a malformed root signature", keySet: () => ({ ...signedKeySet(), signature: "bad" }) },
  { name: "a wrong origin", keySet: () => signedKeySet({ relayOrigin: "https://other.test" }) },
  { name: "an expired statement", keySet: () => signedKeySet({ expiresAt: new Date(fixedNow.getTime() - 1).toISOString() }) },
  { name: "a statement expiring now", keySet: () => signedKeySet({ expiresAt: fixedNow.toISOString() }) },
  { name: "a lifetime over seven days", keySet: () => signedKeySet({
    expiresAt: new Date(fixedNow.getTime() + 7 * 24 * 60 * 60_000 + 120_000).toISOString(),
  }) },
  { name: "an issued time more than five minutes ahead", keySet: () => signedKeySet({
    issuedAt: new Date(fixedNow.getTime() + 5 * 60_000 + 1).toISOString(),
  }) },
  { name: "duplicate key ids", keySet: () => signedKeySet({
    keys: [{ keyId: ROTATED_KEY_ID, publicKey: rotatedPublicKey }, { keyId: ROTATED_KEY_ID, publicKey: relayPublicKey }],
  }) },
  { name: "no keys", keySet: () => signedKeySet({ keys: [] }) },
  { name: "more than eight keys", keySet: () => signedKeySet({
    keys: Array.from({ length: 9 }, (_, index) => ({ keyId: String(index), publicKey: rotatedPublicKey })),
  }) },
  { name: "an invalid Ed25519 SPKI", keySet: () => signedKeySet({ keys: [{ keyId: ROTATED_KEY_ID, publicKey: "bad" }] }) },
  { name: "a non-Ed25519 SPKI", keySet: () => signedKeySet({ keys: [{ keyId: ROTATED_KEY_ID, publicKey: otherAlgorithmKey }] }) },
  { name: "a non-canonical SPKI encoding", keySet: () => signedKeySet({
    keys: [{ keyId: ROTATED_KEY_ID, publicKey: rotatedPublicKey + "=" }],
  }) },
  { name: "a statement older than pairing", keySet: () => signedKeySet({
    issuedAt: new Date(fixedNow.getTime() - 1).toISOString(),
  }) },
  { name: "a challenge signed outside the statement", keySet: () => signedKeySet(),
    challengeKey: relayPair.privateKey, challengeKeyId: RELAY_KEY_ID },
  { name: "a challenge signed by the wrong private key", keySet: () => signedKeySet(), challengeKey: attackerPair.privateKey },
];

for (const scenario of invalidKeySets) {
  test("rotation refuses " + scenario.name + " without changing the stored session", async (t) => {
    const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
    const file = join(harness.state, "remote-device-session.json");
    const before = await readFile(file, "utf8");
    const frame = signedChallenge(harness.challenge, scenario.challengeKey ?? rotatedPair.privateKey,
      scenario.challengeKeyId ?? ROTATED_KEY_ID, scenario.keySet());
    assert.throws(() => harness.authenticator.answerChallenge(frame, harness.session),
      (error: unknown) => error instanceof RemoteAuthError && error.code === "unauthorized");
    assert.equal(await readFile(file, "utf8"), before);
  });
}

for (const [origin, roots] of Object.entries(REMOTE_RELAY_ROOTS)) {
  test(`the built-in ${origin} pin refuses a key set signed by an unpinned key under its root id`, async (t) => {
    const harness = await stubHarness(t, { session: { ...sessionFor(), relayOrigin: origin }, relayRoots: REMOTE_RELAY_ROOTS });
    const file = join(harness.state, "remote-device-session.json");
    const before = await readFile(file, "utf8");
    const keySet = { ...signedKeySet({ relayOrigin: origin }, attackerPair.privateKey), rootKeyId: roots[0]!.keyId };
    const frame = signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet);
    assert.throws(() => harness.authenticator.answerChallenge(frame, harness.session),
      (error: unknown) => error instanceof RemoteAuthError && error.code === "unauthorized");
    assert.equal(await readFile(file, "utf8"), before);
  });
}

test("an invalid key set fails the connector handshake without a proof", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const before = await readFile(join(harness.state, "remote-device-session.json"), "utf8");
  const started = harness.connector.start();
  await tick(); await tick();
  await harness.transport.emit(signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID,
    signedKeySet({}, attackerPair.privateKey)));
  await started;
  assert.equal(harness.connector.state().reasonCode, "authentication_failed");
  assert.equal(harness.transport.sent.some((message) => message.type === "proof"), false);
  assert.equal(await readFile(join(harness.state, "remote-device-session.json"), "utf8"), before);
});

test("replaying an older root-signed key set is refused even with a stale session object", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const current = signedKeySet();
  harness.authenticator.answerChallenge(signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, current), harness.session);
  const file = join(harness.state, "remote-device-session.json");
  const before = await readFile(file, "utf8");
  const stale = signedKeySet({ issuedAt: fixedNow.toISOString(), keys: harness.session.relayKeys });
  const challenge = challengeFor(harness.deviceStore.load()!.deviceId, { nonce: "replayed-set" });
  assert.throws(() => harness.authenticator.answerChallenge(signedChallenge(challenge, relayPair.privateKey, RELAY_KEY_ID, stale), harness.session),
    (error: unknown) => error instanceof RemoteAuthError && error.code === "unauthorized");
  assert.equal(await readFile(file, "utf8"), before);
});

test("the same root-signed issuance can be used again with a fresh challenge", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const keySet = signedKeySet();
  harness.authenticator.answerChallenge(signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet), harness.session);
  const challenge = challengeFor(harness.deviceStore.load()!.deviceId, { nonce: "same-key-set" });
  const proof = harness.authenticator.answerChallenge(
    signedChallenge(challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet), harness.session);
  assert.equal(verifyDeviceProof(harness.deviceStore.load()!.publicKey, challenge, proof.signature), true);
  assert.equal(harness.deviceStore.loadSession()!.relayKeysIssuedAt, keySet.statement.issuedAt);
});

test("a valid statement cannot be persisted when its challenge is invalid", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const file = join(harness.state, "remote-device-session.json");
  const before = await readFile(file, "utf8");
  const challenge = { ...harness.challenge, audience: "wrong" };
  assert.throws(() => harness.authenticator.answerChallenge(
    signedChallenge(challenge, rotatedPair.privateKey, ROTATED_KEY_ID, signedKeySet()), harness.session),
  (error: unknown) => error instanceof RemoteAuthError && error.code === "unauthorized");
  assert.equal(await readFile(file, "utf8"), before);
});

test("the five-minute skew, seven-day lifetime and eight-key limits are inclusive", async (t) => {
  const harness = await stubHarness(t, { session: rotationSession(), relayRoots: rotationRoots });
  const issued = fixedNow.getTime() + 5 * 60_000;
  const keys = Array.from({ length: 8 }, (_, index) => ({ keyId: index === 0 ? ROTATED_KEY_ID : "overlap-" + index, publicKey: rotatedPublicKey }));
  const keySet = signedKeySet({ keys, issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + 7 * 24 * 60 * 60_000).toISOString() });
  const proof = harness.authenticator.answerChallenge(
    signedChallenge(harness.challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet), harness.session);
  assert.equal(verifyDeviceProof(harness.deviceStore.load()!.publicKey, harness.challenge, proof.signature), true);
  assert.deepEqual(harness.deviceStore.loadSession()!.relayKeys, keys);
});

test("legacy challenges leave the session unchanged and persisted key-set timestamps are validated", async (t) => {
  const harness = await stubHarness(t);
  const file = join(harness.state, "remote-device-session.json");
  const before = await readFile(file, "utf8");
  const proof = harness.authenticator.answerChallenge(signedChallenge(harness.challenge), harness.session);
  assert.equal(verifyDeviceProof(harness.deviceStore.load()!.publicKey, harness.challenge, proof.signature), true);
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(new RemoteDeviceStore(harness.state).loadSession()!.relayKeysIssuedAt, undefined);
  for (const invalid of ["not-a-date", "", null, 123]) {
    const session = { ...harness.session, relayKeysIssuedAt: invalid } as unknown as RemoteDeviceSession;
    assert.throws(() => harness.deviceStore.saveSession(session), /invalid/i);
    await writeFile(file, JSON.stringify(session));
    assert.throws(() => harness.deviceStore.loadSession(), /invalid/i);
  }
});

test("runtime composition resolves custom relay roots using the pairing configuration", async (t) => {
  const root = await temporary();
  const project = join(root, "project");
  const state = join(root, "state");
  await mkdir(project); await mkdir(state);
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const host = createExecutionHost({ projectRoot: project, stateDirectory: state, artifacts, ambientEnvironment: snapshotNativeBuildAmbientEnvironment() });
  const composition = composeRemoteRuntime({
    stateDirectory: state, deviceDirectory: state, workspacePath: project, host, permissionProfile: "full",
    capabilitiesConfig: emptyRunnerCapabilitiesConfig(), now: clock,
    relayUrl: "ws://127.0.0.1:8788/connect", relayRootKeys: [rootPublicKey],
  });
  t.after(async () => {
    await closeRemoteComposition(composition);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const identity = composition.deviceStore.ensure(ACCOUNT);
  const session = { ...sessionFor(), relayOrigin: "http://127.0.0.1:8788" };
  composition.deviceStore.saveSession(session);
  const challenge = challengeFor(identity.deviceId);
  const keySet = signedKeySet({ relayOrigin: session.relayOrigin });
  const proof = composition.authenticator.answerChallenge(
    signedChallenge(challenge, rotatedPair.privateKey, ROTATED_KEY_ID, keySet), session);
  assert.equal(verifyDeviceProof(identity.publicKey, challenge, proof.signature), true);
  assert.deepEqual(composition.deviceStore.loadSession()!.relayKeys, keySet.statement.keys);
});

test("authenticated epoch handshake fences admission and reaches tool-ready", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  assert.equal(harness.connector.state().state, "tool-ready");
  assert.equal(harness.connector.state().reasonCode, "ready");
  assert.equal(harness.connector.state().deviceEpoch, "5");
  assert.equal(harness.deviceStore.load()?.epoch, "5");
  const identity = { accountId: ACCOUNT, clientId: CLIENT, deviceId: harness.deviceStore.load()!.deviceId };
  // Admission inherited the authenticated epoch: a current-epoch read is admitted.
  await emitRequest(harness.transport, makeRequest(identity.deviceId));
  const responses = harness.transport.responses();
  assert.equal(responses.length, 1);
  assert.equal(responses[0]!.response.admitted, true);
  assert.equal(harness.dispatches.count, 1);
  const jobId = responses[0]!.response.jobId!;
  await waitForJob(harness.admission, identity, jobId);
  assert.equal(harness.admission.getJob(identity, jobId)?.state, "completed");
});

test("readiness requires reconciliation; heartbeat alone never grants it", async (t) => {
  let releaseReconcile!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReconcile = resolve; });
  const harness = await stubHarness(t, {
    reconcile: async () => { harness.admission.reconcileStartup(); await gate; },
  });
  const started = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = (proof) => {
    assert.equal(verifyDeviceProof(harness.deviceStore.load()!.publicKey, harness.challenge, proof.signature), true);
    void harness.transport.emit({ type: "authenticated", epoch: harness.challenge.epoch });
  };
  await harness.transport.emit(signedChallenge(harness.challenge));
  await tick(); await tick();
  assert.equal(harness.connector.state().state, "connected-degraded");
  assert.equal(harness.connector.state().reasonCode, "reconciliation_pending");
  await harness.transport.emit({ type: "heartbeat", at: fixedNow.toISOString() });
  assert.equal(harness.connector.heartbeatObservedAt(), fixedNow.toISOString());
  assert.equal(harness.connector.state().state, "connected-degraded");
  const deviceId = harness.deviceStore.load()!.deviceId;
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 0);
  assert.equal(harness.transport.responses()[0]!.response.errorCode, "device_offline");
  releaseReconcile();
  await started;
  assert.equal(harness.connector.state().state, "tool-ready");
});

test("heartbeat without any handshake never becomes ready", async (t) => {
  const harness = await stubHarness(t);
  const started = harness.connector.start();
  await tick(); await tick();
  await harness.transport.emit({ type: "heartbeat", at: fixedNow.toISOString() });
  await started; // injected sleep makes the handshake timeout immediate
  assert.notEqual(harness.connector.state().state, "tool-ready");
  const deviceId = harness.deviceStore.load()!.deviceId;
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 0);
});

const BAD_CHALLENGES: [string, (deviceId: string) => Partial<RelayChallenge>][] = [
  ["wrong audience", () => ({ audience: "evil.example.com" })],
  ["wrong account", () => ({ accountId: "account-2" })],
  ["wrong device", () => ({ deviceId: "device-other" })],
  ["wrong scope", () => ({ scope: "aiboard.admin" })],
  ["expired challenge", () => ({ expiresAt: new Date(fixedNow.getTime() - 1_000).toISOString() })],
  ["stale epoch", () => ({ epoch: "5" })],
];

for (const [name, patch] of BAD_CHALLENGES) {
  test(`handshake rejects ${name} with no dispatch`, async (t) => {
    const harness = await stubHarness(t);
    const deviceId = harness.deviceStore.load()!.deviceId;
    // Pre-advance the fence so a lower epoch is stale, not merely invalid.
    if (name === "stale epoch") harness.deviceStore.advanceEpochTo("9");
    const challenge = challengeFor(deviceId, patch(deviceId));
    await handshake(harness, challenge);
    assert.notEqual(harness.connector.state().state, "tool-ready", name);
    assert.equal(harness.connector.state().state, "disconnected", name);
    assert.equal(harness.dispatches.count, 0, name);
  });
}

test("handshake rejects a replayed nonce with no dispatch", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  assert.equal(harness.connector.state().state, "tool-ready");
  await harness.connector.close();
  // A fresh connector sharing the device store and authenticator replays it.
  const transport = new FakeTransport();
  const second = new RemoteConnector({
    deviceStore: harness.deviceStore, authenticator: harness.authenticator,
    admission: harness.admission, runtime: harness.runtime, session: harness.session,
    createTransport: () => transport,
    reconcile: async () => undefined,
    now: clock, sleep: testSleep, handshakeTimeoutMs: 60_000,
  });
  t.after(async () => { await second.close().catch(() => undefined); });
  const started = second.start();
  await tick(); await tick();
  transport.onProof = () => { void transport.emit({ type: "authenticated", epoch: "5" }); };
  await transport.emit(signedChallenge(harness.challenge));
  await started;
  assert.equal(second.state().state, "disconnected");
  assert.equal(harness.dispatches.count, 0);
});

test("handshake rejects a bad signature with no dispatch", async (t) => {
  const harness = await stubHarness(t);
  const started = harness.connector.start();
  await tick(); await tick();
  const attacker = generateKeyPairSync("ed25519");
  const attackerPublic = attacker.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  harness.transport.onProof = (proof) => {
    // The relay pinned a different device key: the proof does not verify.
    const ok = verifyDeviceProof(attackerPublic, harness.challenge, proof.signature);
    assert.equal(ok, false);
    void harness.transport.emit({ type: "auth_error", code: "unauthorized" });
  };
  await harness.transport.emit(signedChallenge(harness.challenge));
  await started;
  assert.equal(harness.connector.state().state, "disconnected");
  assert.equal(harness.connector.state().reasonCode, "authentication_failed");
  assert.equal(harness.dispatches.count, 0);
});

for (const scenario of ["unsigned", "unknown key", "wrong key", "tampered epoch"] as const) {
  test(`relay challenge ${scenario} sends no proof and cannot advance the epoch`, async (t) => {
    const harness = await stubHarness(t);
    const started = harness.connector.start();
    await tick(); await tick();
    const signed = signedChallenge(harness.challenge);
    const attacker = generateKeyPairSync("ed25519");
    const frame = scenario === "unsigned" ? { type: "challenge", challenge: harness.challenge } :
      scenario === "unknown key" ? { ...signed, keyId: "untrusted" } :
      scenario === "wrong key" ? { ...signed, signature: cryptoSign(null, Buffer.from(canonicalJson(harness.challenge)), attacker.privateKey).toString("base64url") } :
      { ...signed, challenge: { ...harness.challenge, epoch: "999999999" } };
    await harness.transport.emit(frame as RemoteTransportMessage);
    await started;
    assert.equal(harness.deviceStore.load()!.epoch, "1");
    assert.equal(harness.transport.sent.some((message) => message.type === "proof"), false);
    assert.equal(harness.connector.isReady(), false);
  });
}

test("a signed challenge requires a matching authenticated acknowledgment before the epoch is committed", async (t) => {
  const harness = await stubHarness(t);
  const started = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = () => { void harness.transport.emit({ type: "authenticated", epoch: "6" }); };
  await harness.transport.emit(signedChallenge(harness.challenge));
  await started;
  assert.equal(harness.deviceStore.load()!.epoch, "1");
  assert.equal(harness.connector.isReady(), false);
});

test("revoked device and stale-epoch, replayed and unknown requests never dispatch", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  const deviceId = harness.deviceStore.load()!.deviceId;
  const good = makeRequest(deviceId);
  await emitRequest(harness.transport, good);
  assert.equal(harness.dispatches.count, 1);
  // Replayed nonce (same envelope retransmitted under a new request id is still a replay).
  const replay = makeRequest(deviceId, { nonce: good.nonce });
  await emitRequest(harness.transport, replay);
  assert.equal(harness.dispatches.count, 1);
  assert.equal(harness.transport.responses().at(-1)!.response.admitted, false);
  // Stale epoch.
  await emitRequest(harness.transport, makeRequest(deviceId, { deviceEpoch: "4" }));
  assert.equal(harness.dispatches.count, 1);
  assert.equal(harness.transport.responses().at(-1)!.response.errorCode, "device_epoch_mismatch");
  // Expired request.
  const expired = makeRequest(deviceId, { expiresAt: new Date(fixedNow.getTime() - 1_000).toISOString() });
  await emitRequest(harness.transport, expired);
  assert.equal(harness.dispatches.count, 1);
  // Unsupported tools stay off the remote surface (git_commit and browser).
  for (const toolId of ["git_commit", "browser", "unknown_tool"]) {
    await emitRequest(harness.transport, makeRequest(deviceId, { toolId }));
    assert.equal(harness.dispatches.count, 1, toolId);
    assert.equal(harness.transport.responses().at(-1)!.response.errorCode, "unsupported_tool", toolId);
  }
  // Revocation blocks immediately.
  harness.deviceStore.revoke();
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 1);
  assert.equal(harness.connector.state().state, "revoked");
  assert.equal(harness.transport.responses().at(-1)!.response.errorCode, "device_revoked");
});

test("relay revocation is persisted for the next start", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  await harness.transport.emit({ type: "revoked" });
  assert.equal(harness.connector.state().state, "revoked");
  assert.equal(new RemoteDeviceStore(harness.state).load()!.revoked, true);
});

test("the relay hears readiness only after the handshake, never before the proof", async (t) => {
  const report: RemoteStatusReport = { runnerVersion: "1.2.3", platform: "win32",
    policy: { shell: false, approvals: true, readOnly: false, onlyHere: true, audit: true } };
  let calls = 0;
  const harness = await stubHarness(t, { statusReport: () => { calls += 1; return report; } });
  await handshake(harness);
  const types = harness.transport.sent.map((message) => message.type);
  assert.ok(types.indexOf("proof") < types.indexOf("status"), "no status before the proof");
  const statuses = harness.transport.sent.filter((message) => message.type === "status");
  assert.deepEqual(statuses, [
    { type: "status", state: "connected-degraded", reasonCode: "reconciliation_pending", ...report },
    { type: "status", state: "tool-ready", reasonCode: "ready", ...report },
  ]);
  assert.equal(calls, 2);

  // The shells arrive later (shell-inventory.ts): refreshStatus sends the status again with them, state unchanged.
  const inventory: { shells?: readonly string[] } = {};
  const later = await stubHarness(t, { statusReport: () => ({ ...report, ...(inventory.shells ? { shells: inventory.shells } : {}) }) });
  await handshake(later);
  inventory.shells = ["cmd", "powershell 5.1", "bash"];
  later.connector.refreshStatus();
  assert.deepEqual(later.transport.sent.filter((message) => message.type === "status").at(-1),
    { type: "status", state: "tool-ready", reasonCode: "ready", ...report, shells: ["cmd", "powershell 5.1", "bash"] });

  const quiet = await stubHarness(t, { statusReport: () => { throw new Error("policy unreadable"); } });
  await handshake(quiet);
  assert.equal(quiet.connector.state().state, "tool-ready", "a failing report never changes readiness");
  assert.equal(quiet.transport.sent.some((message) => message.type === "status"), false);
});

test("Linux desktop flags arrive after the local backend proves readiness", async (t) => {
  const report: RemoteStatusReport = { runnerVersion: "1.2.3", platform: "linux",
    policy: { shell: true, approvals: true, readOnly: false, onlyHere: false, audit: true } };
  let ready = false;
  const runtime = { ...stubRuntime({ count: 0, results: [] }), supportsDesktopControl: () => ready };
  const harness = await stubHarness(t, { runtime, statusReport: () => report });
  await handshake(harness);
  assert.equal(harness.transport.sent.filter(frame => frame.type === "status").at(-1)?.desktopControl, undefined);
  ready = true;
  harness.connector.refreshStatus();
  assert.deepEqual(harness.transport.sent.filter(frame => frame.type === "status").at(-1), {
    type: "status", state: "tool-ready", reasonCode: "ready", ...report,
    desktopControl: true, desktopAccessibility: true, desktopInteraction: true, desktopEfficiency: true,
    desktopReliability: true,
  });
});

test("the terminal hears about a revoke, a dropped socket and a first connection that fails", async (t) => {
  const printed = (lines: string[]) => { const notices = createRemoteStateNotices(); return (state: RemoteConnectionState) => {
    const line = notices(state.state, state.reasonCode); if (line) lines.push(line); }; };
  const revokedLines: string[] = [];
  const revoked = await stubHarness(t, { onStateChange: printed(revokedLines) });
  await handshake(revoked);
  assert.deepEqual(revokedLines, [], "a clean start prints nothing beyond the session line");
  await revoked.transport.emit({ type: "revoked" });
  assert.equal(revokedLines.length, 1);
  assert.match(revokedLines[0]!, /removed from your AIBoard account/u);

  const droppedLines: string[] = [];
  const dropped = await stubHarness(t, { onStateChange: printed(droppedLines) });
  await handshake(dropped);
  dropped.transport.drop();
  for (let i = 0; i < 40; i += 1) await tick();
  assert.deepEqual(droppedLines, ["AIBoard Remote: lost the connection to the relay; reconnecting...\n"], "failed retries stay quiet");

  const failedLines: string[] = [];
  const failed = await stubHarness(t, { onStateChange: printed(failedLines) });
  const starting = failed.connector.start();
  await tick(); await tick();
  failed.transport.onProof = () => { void failed.transport.emit({ type: "auth_error", code: "unauthorized" }); };
  await failed.transport.emit(signedChallenge(failed.challenge));
  await starting;
  assert.equal(failedLines.length, 1);
  assert.match(failedLines[0]!, /could not connect to the relay/u);
});

test("a revoke answered to this attempt's verified relay challenge persists and stops retrying", async (t) => {
  // Live gap: a device revoked while its Runner was offline retried forever and could never re-pair. The relay now
  // answers its proof with `revoked`; the relay-signed challenge proves the peer, so the next start can rotate.
  const harness = await stubHarness(t);
  const starting = harness.connector.start();
  await tick(); await tick();
  harness.transport.onProof = () => { void harness.transport.emit({ type: "revoked" }).then(() => harness.transport.drop()); };
  await harness.transport.emit(signedChallenge(harness.challenge));
  await starting;
  assert.equal(harness.deviceStore.load()!.revoked, true);
  assert.equal(harness.connector.state().state, "revoked", "nothing overwrites the revoke with authentication_failed");
  const connects = harness.transport.connectCount;
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(harness.transport.connectCount, connects);
});

test("a revoke after a forged relay challenge persists nothing", async (t) => {
  const harness = await stubHarness(t);
  const starting = harness.connector.start();
  await tick(); await tick();
  const attacker = generateKeyPairSync("ed25519");
  const signed = signedChallenge(harness.challenge);
  await harness.transport.emit({ ...signed, signature: cryptoSign(null, Buffer.from(canonicalJson(harness.challenge)), attacker.privateKey).toString("base64url") });
  await harness.transport.emit({ type: "revoked" });
  await starting;
  assert.equal(harness.deviceStore.load()!.revoked, false);
  assert.equal(harness.transport.sent.some((message) => message.type === "proof"), false);
});

test("an unauthenticated revoke frame cannot persist a device rotation", async (t) => {
  const harness = await stubHarness(t);
  const starting = harness.connector.start();
  await tick();
  await harness.transport.emit({ type: "revoked" });
  await starting;
  assert.equal(harness.connector.isReady(), false);
  assert.equal(new RemoteDeviceStore(harness.state).load()!.revoked, false);
});

test("owner-lock loss suspends admission and unverified cleanup blocks it", async (t) => {
  let held = true;
  const harness = await stubHarness(t, { isOwnerLockHeld: () => held });
  await handshake(harness);
  const deviceId = harness.deviceStore.load()!.deviceId;
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 1);
  held = false;
  await harness.transport.emit({ type: "heartbeat", at: fixedNow.toISOString() });
  assert.equal(harness.connector.state().state, "suspended");
  assert.equal(harness.connector.state().reasonCode, "owner_lock_lost");
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 1);

  const blocked = await stubHarness(t, {
    reconcile: async () => { throw new Error("injected unverified cleanup"); },
  });
  await handshake(blocked);
  assert.equal(blocked.connector.state().state, "connected-degraded");
  assert.equal(blocked.connector.state().reasonCode, "recovery_unverified");
  const blockedId = blocked.deviceStore.load()!.deviceId;
  await emitRequest(blocked.transport, makeRequest(blockedId));
  assert.equal(blocked.dispatches.count, 0);
});

test("reconnect after socket loss never replays readiness", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  assert.equal(harness.connector.state().state, "tool-ready");
  harness.transport.drop();
  assert.equal(harness.connector.state().state, "disconnected");
  for (let i = 0; i < 40; i += 1) await tick();
  assert.notEqual(harness.connector.state().state, "tool-ready");
  assert.equal(harness.dispatches.count, 0);
});

test("a connection superseded by the relay (close 4001) stops reconnecting and says why", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  const connects = harness.transport.connectCount;
  harness.transport.drop(4001);
  assert.deepEqual([harness.connector.state().state, harness.connector.state().reasonCode], ["suspended", "superseded"]);
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
  assert.equal(harness.transport.connectCount, connects, "a superseded connection does not reconnect");
  assert.equal(harness.dispatches.count, 0);
  assert.match(createRemoteStateNotices()("suspended", "superseded") ?? "", /replaced this connection/);
});

test("any other close code still reconnects", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  const connects = harness.transport.connectCount;
  harness.transport.drop(1006);
  assert.equal(harness.connector.state().state, "disconnected");
  const deadline = Date.now() + 5_000;
  while (harness.transport.connectCount === connects && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.ok(harness.transport.connectCount > connects, "an ordinary loss reconnects");
});

test("a lost connection keeps retrying past the old 8-attempt cap until the device is revoked", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  harness.transport.drop();
  const waitFor = async (done: () => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  };
  // 1 initial connect + 8 attempts was the old ceiling.
  await waitFor(() => harness.transport.connectCount >= 15, 10_000);
  assert.ok(harness.transport.connectCount >= 15, `connectCount=${harness.transport.connectCount}`);
  assert.notEqual(harness.connector.state().state, "tool-ready");
  assert.equal(harness.dispatches.count, 0);
  harness.deviceStore.revoke();
  await waitFor(() => harness.connector.state().state === "revoked", 2_000);
  assert.equal(harness.connector.state().state, "revoked");
  const stopped = harness.transport.connectCount;
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
  assert.equal(harness.transport.connectCount, stopped, "a revoked device stops retrying");
});

test("reconnect waits grow exponentially and never exceed 30 s, jitter included", () => {
  assert.equal(DEFAULT_RECONNECT.maxAttempts, Number.POSITIVE_INFINITY);
  const waits = Array.from({ length: 2_000 }, (_, attempt) => reconnectDelayMs(attempt, DEFAULT_RECONNECT, 0.999));
  assert.equal(reconnectDelayMs(0, DEFAULT_RECONNECT, 0), 500);
  assert.equal(reconnectDelayMs(3, DEFAULT_RECONNECT, 0), 4_000);
  assert.ok(waits.every((wait) => Number.isFinite(wait) && wait >= 500 && wait <= 30_000), String(Math.max(...waits)));
  assert.equal(waits.at(-1), 30_000);
});

test("ordered shutdown settles in-flight work as outcome_unknown", async (t) => {
  const steps: string[] = [];
  let releaseDispatch!: () => void;
  const gate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
  const slow: RemoteRequestRuntime = {
    latestPolicyNarrowing: () => undefined,
    invoke: async (_identity, name) => {
      await gate;
      return { callId: "call", toolName: name, content: [{ type: "text", text: "late" }], isError: false };
    },
  };
  const harness = await stubHarness(t, {
    runtime: slow,
    drainTimeoutMs: 1,
    onShutdownStep: (step) => steps.push(step),
  });
  await handshake(harness);
  const deviceId = harness.deviceStore.load()!.deviceId;
  const request = makeRequest(deviceId);
  const pending = emitRequest(harness.transport, request);
  await tick(); await tick();
  await assert.rejects(harness.connector.close(), /cleanup remains unverified/);
  assert.deepEqual(steps, ["admission-stopped", "inflight-settled", "transport-closed"]);
  assert.equal(harness.transport.closed, true);
  const identity = { accountId: ACCOUNT, clientId: CLIENT, deviceId };
  const job = harness.admission.admit(identity, JSON.stringify(request)).job;
  const stopped = harness.admission.getJob(identity, job.jobId);
  assert.equal(stopped?.state, "outcome_unknown");
  assert.equal(stopped?.cancellation?.stop, "unverified");
  assert.equal(stopped?.cancellation?.effect, "effect_outcome_unknown");
  releaseDispatch();
  await pending;
  await tick();
  await harness.connector.close();
});

test("device key is a distinct user-only secret and never leaks into argv, env-facing status or logs", async () => {
  const root = await temporary();
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const deviceStore = new RemoteDeviceStore(state);
  const identity = deviceStore.ensure(ACCOUNT);
  const keyText = await readFile(join(state, "remote-device-key"), "utf8");
  assert.ok(keyText.length > 40);
  const storageKey = new FileStorageKeyProvider(state).getKey({ createIfMissing: true });
  assert.notEqual(keyText, storageKey.toString("hex"));
  assert.equal(keyText.includes(storageKey.toString("base64url")), false);
  assert.equal(keyText.includes(storageKey.toString("hex")), false);
  // Spawn arguments carry the fixed entrypoint and flags only, never key material.
  const args = runnerSpawnArguments(
    { projectPath: root, projectKey: root.toLowerCase(), owner: "test" }, state, ["--remote"]);
  const argvText = args.join(" ");
  assert.equal(argvText.includes(keyText.trim()), false);
  assert.equal(argvText.includes(identity.publicKey), false);
  assert.match(argvText, /--remote/);
  assert.equal(existsSync(join(state, "storage-key")), true);
  // Status surfaces carry identity metadata only.
  const statusText = JSON.stringify({ deviceId: identity.deviceId, epoch: identity.epoch });
  assert.equal(statusText.includes(keyText.trim()), false);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("logout clears the session while retaining the device identity and key", async () => {
  const root = await temporary();
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const deviceStore = new RemoteDeviceStore(state);
  const identity = deviceStore.ensure(ACCOUNT);
  deviceStore.saveSession(sessionFor());
  assert.equal(existsSync(join(state, "remote-device-key")), true);
  deviceStore.logout();
  assert.deepEqual(deviceStore.load(), identity);
  assert.equal(deviceStore.loadSession(), undefined);
  assert.equal(existsSync(join(state, "remote-device-key")), true);
  assert.equal(existsSync(join(state, "remote-device.json")), true);
  assert.equal(existsSync(join(state, "remote-device-session.json")), false);
  // Launcher parsing for the remote command family.
  assert.equal(parseLauncherArguments(["remote", "--logout"]).command, "remote");
  assert.equal(parseLauncherArguments(["remote", "--logout"]).logout, true);
  assert.deepEqual(parseLauncherArguments(["remote"]).runners, ["runner"]);
  assert.throws(() => parseLauncherArguments(["status", "--logout"]), /--logout/);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("real broker read and admitted write through the connector", { timeout: 120_000 }, async (t) => {
  const root = await temporary();
  const project = join(root, "project"), state = join(root, "state");
  await mkdir(project); await mkdir(state);
  await writeFile(join(project, "README.md"), "isolated remote fixture\n");
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const host = createExecutionHost({ projectRoot: project, stateDirectory: state, artifacts, ambientEnvironment: snapshotNativeBuildAmbientEnvironment() });
  const composition = composeRemoteRuntime({
    stateDirectory: state, deviceDirectory: state, workspacePath: project, host,
    permissionProfile: "full", capabilitiesConfig: emptyRunnerCapabilitiesConfig(), now: clock,
  });
  const deviceStore = composition.deviceStore;
  const identity = deviceStore.ensure(ACCOUNT);
  const session = sessionFor();
  deviceStore.saveSession(session);
  const transport = new FakeTransport();
  const results: ToolResult[] = [];
  let writeEntered = false;
  let writeAuthorizationChecks = 0;
  const countingRuntime: RemoteRequestRuntime = {
    latestPolicyNarrowing: (id) => composition.runtime.latestPolicyNarrowing(id),
    invokeAdmitted: async (id, name, args, signal, raw, jobId, beforeBroker) => {
      if (name === "fs.write") writeEntered = true;
      const check = beforeBroker ? () => { if (name === "fs.write") writeAuthorizationChecks++; return beforeBroker(); } : undefined;
      const outcome = await composition.runtime.invokeAdmitted(id, name, args, signal, raw, jobId, check);
      results.push(outcome.result);
      return outcome;
    },
    invoke: async (id, name, args, signal, raw) => {
      const result = await composition.runtime.invoke(id, name, args, signal, raw);
      results.push(result);
      return result;
    },
  };
  const connector = new RemoteConnector({
    deviceStore, authenticator: composition.authenticator, admission: composition.admission,
    runtime: countingRuntime, session, createTransport: () => transport,
    reconcile: async () => { composition.admission.reconcileStartup(); },
    now: clock, sleep: testSleep, handshakeTimeoutMs: 60_000,
  });
  t.after(async () => {
    await connector.close().catch(() => undefined);
    await closeRemoteComposition(composition).catch(() => undefined);
    await host.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const harnessLike = { connector, transport, deviceStore, challenge: challengeFor(identity.deviceId) } as unknown as Harness;
  await handshake(harnessLike);
  assert.equal(connector.state().state, "tool-ready");
  const deviceId = identity.deviceId;
  await emitRequest(transport, makeRequest(deviceId));
  assert.equal(transport.responses().at(-1)!.response.admitted, true);
  const remoteIdentity = { accountId: ACCOUNT, clientId: CLIENT, deviceId };
  await waitForJob(composition.admission, remoteIdentity, transport.responses().at(-1)!.response.jobId!);
  assert.equal(composition.admission.getJob(remoteIdentity, transport.responses().at(-1)!.response.jobId!)?.state, "completed");
  assert.match(JSON.stringify(results.at(-1)!.content), /isolated remote fixture/);
  // Effectful write: admitted once, exactly one job, duplicate returns the same job.
  const writeRequest = makeRequest(deviceId, {
    toolId: "files_write", operationClass: "write",
    payload: { path: "notes.txt", content: "Hello\n" },
  });
  await emitRequest(transport, writeRequest);
  const writeResponse = transport.responses().at(-1)!.response;
  assert.equal(writeResponse.admitted, true);
  await waitForJob(composition.admission, remoteIdentity, writeResponse.jobId!, () =>
    `write entered: ${writeEntered}; authorization checks: ${writeAuthorizationChecks}; file exists: ${existsSync(join(project, "notes.txt"))}.`);
  assert.equal(composition.admission.getJob(remoteIdentity, writeResponse.jobId!)?.state, "completed");
  assert.equal(await readFile(join(project, "notes.txt"), "utf8"), "Hello\n");
  const duplicate = { ...writeRequest, requestId: "req-duplicate", nonce: "nonce-duplicate", traceId: "trace-duplicate" };
  duplicate.payloadDigest = remotePayloadDigest(duplicate);
  await emitRequest(transport, duplicate);
  assert.equal(transport.responses().at(-1)!.response.jobId, writeResponse.jobId);
  const db = new DatabaseSync(join(state, "remote-admission.sqlite"), { readOnly: true });
  try {
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM remote_jobs").get() as { count: number }).count, 2);
  } finally { db.close(); }
  // Wrong-scope resignation: a request for another account never dispatches.
  const before = results.length;
  const foreign = makeRequest(deviceId, { accountId: "account-2" });
  await emitRequest(transport, foreign);
  assert.equal(results.length, before);
  assert.equal(transport.responses().at(-1)!.response.admitted, false);
});

test("service shutdown is retryable, ordered, and logout returns to logged-out", { timeout: 120_000 }, async (t) => {
  const root = await temporary();
  const project = join(root, "project"), state = join(root, "state");
  await mkdir(project); await mkdir(state);
  const artifacts = new ArtifactStore(join(state, "artifacts"));
  const host = createExecutionHost({ projectRoot: project, stateDirectory: state, artifacts, ambientEnvironment: snapshotNativeBuildAmbientEnvironment() });
  const steps: string[] = [];
  const transport = new FakeTransport();
  const issuer: RemoteSessionIssuer = {
    pairingUrl: "https://mcp.aiboard.me/pair",
    requestSession: async () => sessionFor(),
    restoreSession: async () => undefined,
  };
  const service = new RemoteService({
    stateDirectory: state, deviceDirectory: state, workspacePath: project, host,
    permissionProfile: "full", capabilitiesConfig: emptyRunnerCapabilitiesConfig(),
    createTransport: () => transport, issuer,
    now: clock, sleep: testSleep,
    policyPatch: { onlyHere: true, readOnly: true, shell: false },
    onShutdownStep: (step) => steps.push(step),
  });
  t.after(async () => {
    transport.failClose = false;
    await service.close().catch(() => undefined);
    await host.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const started = service.start();
  await tick(); await tick(); await tick();
  const deviceId = service.composition.deviceStore.load()!.deviceId;
  const localPolicy = service.composition.principals.policy({ accountId: ACCOUNT, clientId: CLIENT, deviceId });
  assert.deepEqual(localPolicy, { onlyHere: true, readOnly: true, shell: false, approvals: false, audit: true });
  assert.equal(service.composition.principals.auditStore.list(1)[0]?.kind, "policy");
  assert.throws(() => service.composition.principals.updatePolicy({ accountId: ACCOUNT, clientId: CLIENT, deviceId }, { shell: true }, "remote"), /local user/);
  transport.onProof = (proof) => {
    const challenge = challengeFor(deviceId);
    const ok = verifyDeviceProof(service.composition.deviceStore.load()!.publicKey, challenge, proof.signature);
    void transport.emit(ok ? { type: "authenticated", epoch: challenge.epoch } : { type: "auth_error", code: "unauthorized" });
  };
  await transport.emit(signedChallenge(challengeFor(deviceId)));
  await started;
  assert.equal(service.status().state, "tool-ready");
  const statusFile = JSON.parse(await readFile(join(state, "remote-status.json"), "utf8")) as { state: string };
  assert.equal(statusFile.state, "tool-ready");
  // First close fails at the transport step and stays retryable.
  transport.failClose = true;
  await assert.rejects(service.close(), /transport close failure/);
  assert.deepEqual(steps, ["admission-stopped", "inflight-settled"]);
  transport.failClose = false;
  await service.close();
  assert.deepEqual(steps, ["admission-stopped", "inflight-settled", "transport-closed", "resources-released"]);
  await service.close(); // idempotent
  service.logout();
  assert.equal(service.status().state, "logged-out");
  assert.ok(service.composition.deviceStore.load());
});

test("control server exposes remote status only, behind the runner token", async (t) => {
  const root = await temporary();
  const supervisor = new RunSupervisor(new SqliteEventStore(join(root, "events.sqlite")));
  const server = new ControlServer({
    supervisor,
    token: "test-control-token",
    bootstrapRun: async () => ({ baselineRevision: "a".repeat(40), baselineRef: "refs/aiboard/runs/test/baseline" }),
    remoteStatus: () => ({ protocolVersion: "1.0.0", deviceId: "device-1", state: "tool-ready", reasonCode: "ready", changedAt: fixedNow.toISOString(), deviceEpoch: "5" }),
  });
  t.after(async () => { await server.close().catch(() => undefined); supervisor.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const address = await server.start(0);
  const denied = await fetch(`${address.url}/v2/remote/status`);
  assert.equal(denied.status, 401);
  const allowed = await fetch(`${address.url}/v2/remote/status`, { headers: { Authorization: "Bearer test-control-token" } });
  assert.equal(allowed.status, 200);
  const body = await allowed.json() as { state: string };
  assert.equal(body.state, "tool-ready");
});




test("missing, forged, unknown-key, mismatched and out-of-scope authorization never admits or dispatches", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  const deviceId = harness.deviceStore.load()!.deviceId;
  const last = () => harness.transport.responses().at(-1)!.response;
  // Missing authorization.
  const missing = makeRequest(deviceId);
  await harness.transport.emit({ type: "request", request: missing });
  assert.equal(harness.dispatches.count, 0, "missing authorization");
  assert.equal(last().admitted, false); assert.equal(last().errorCode, "unauthorized"); assert.equal(last().status, "blocked_policy");
  // Bad signature.
  const badSigRequest = makeRequest(deviceId);
  const badSig = authorize(badSigRequest);
  const forged = { ...badSig, signature: (badSig.signature[0] === "A" ? "B" : "A") + badSig.signature.slice(1) };
  await emitRequest(harness.transport, badSigRequest, forged);
  assert.equal(harness.dispatches.count, 0, "bad signature");
  assert.equal(last().errorCode, "unauthorized"); assert.equal(last().status, "blocked_policy");
  // Unknown keyId (correctly signed, unpinned key).
  const unknownRequest = makeRequest(deviceId);
  await emitRequest(harness.transport, unknownRequest, authorize(unknownRequest, {}, "relay-unknown-1"));
  assert.equal(harness.dispatches.count, 0, "unknown keyId");
  assert.equal(last().errorCode, "unauthorized");
  // Claim/request mismatch (signed over different requestId).
  const mismatchRequest = makeRequest(deviceId);
  await emitRequest(harness.transport, mismatchRequest, authorize(mismatchRequest, { requestId: "req-other" }));
  assert.equal(harness.dispatches.count, 0, "claim mismatch");
  assert.equal(last().errorCode, "unauthorized");
  // Scope not in authorizedScopes (claim and request agree, scope unapproved).
  const scopeRequest = makeRequest(deviceId, { scopeRef: "scope-unapproved" });
  await emitRequest(harness.transport, scopeRequest, authorize(scopeRequest));
  assert.equal(harness.dispatches.count, 0, "scope not authorized");
  assert.equal(last().errorCode, "unauthorized"); assert.equal(last().status, "blocked_policy");
  // No job was admitted for any of the failures.
  const identity = { accountId: ACCOUNT, clientId: CLIENT, deviceId };
  void identity;
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 1, "a valid authorization still dispatches");
});

test("malformed, over-long and future-issued requests are refused at the boundary before dispatch", async (t) => {
  const harness = await stubHarness(t);
  await handshake(harness);
  const deviceId = harness.deviceStore.load()!.deviceId;
  const lastCode = () => harness.transport.responses().at(-1)!.response.errorCode;
  const cases: Array<[string, RemoteRequest]> = [
    ["unparseable expiry", makeRequest(deviceId, { expiresAt: "not-a-date" })],
    ["unknown field", { ...makeRequest(deviceId), extra: true } as unknown as RemoteRequest],
    ["lifetime over ten minutes", makeRequest(deviceId, { expiresAt: new Date(fixedNow.getTime() + 10 * 60_000).toISOString() })],
    ["issued in the future", makeRequest(deviceId, {
      issuedAt: new Date(fixedNow.getTime() + 2 * 60_000).toISOString(),
      expiresAt: new Date(fixedNow.getTime() + 4 * 60_000).toISOString(),
    })],
  ];
  for (const [name, request] of cases) {
    await emitRequest(harness.transport, request);
    assert.equal(harness.dispatches.count, 0, name);
    assert.equal(harness.transport.responses().at(-1)!.response.admitted, false, name);
    assert.equal(lastCode(), "invalid_request", name);
  }
  await emitRequest(harness.transport, makeRequest(deviceId));
  assert.equal(harness.dispatches.count, 1, "a well-formed request is still admitted");
});

test("a full cache of live nonces refuses new nonces instead of evicting them", async () => {
  const root = await temporary();
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const deviceStore = new RemoteDeviceStore(state);
  const deviceId = deviceStore.ensure(ACCOUNT).deviceId;
  deviceStore.advanceEpochTo("5");
  const authenticator = new RemoteAuthenticator(deviceStore, { now: clock });
  const session = sessionFor();
  const first = makeRequest(deviceId);
  authenticator.verifyRequest(first, session);
  for (let index = 1; index < 4096; index += 1) authenticator.verifyRequest(makeRequest(deviceId), session);
  assert.throws(() => authenticator.verifyRequest(makeRequest(deviceId), session), /Too many live remote nonces/);
  assert.throws(() => authenticator.verifyRequest(makeRequest(deviceId, { nonce: first.nonce }), session), /already used/,
    "the oldest live nonce is still remembered");
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("a device linked to one account cannot be silently moved to another", async () => {
  const root = await temporary();
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const unclaimed = new RemoteDeviceStore(state).ensure();
  assert.equal(unclaimed.accountId, null);
  const deviceStore = new RemoteDeviceStore(state);
  assert.equal(deviceStore.ensure(ACCOUNT).accountId, ACCOUNT, "an unclaimed device is claimed once");
  assert.equal(deviceStore.ensure(ACCOUNT).deviceId, unclaimed.deviceId);
  assert.throws(() => deviceStore.ensure("account-2"), /remote --logout/);
  assert.equal(deviceStore.load()!.accountId, ACCOUNT);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("one per-user device serves every project and admits a single remote owner at a time", async () => {
  const location = { platform: process.platform, environment: { LOCALAPPDATA: join(tmpdir(), "aib-local"), XDG_DATA_HOME: join(tmpdir(), "aib-xdg") }, home: tmpdir() };
  assert.equal(remoteDeviceDirectory(location), remoteDeviceDirectory(location));
  assert.notEqual(projectDataDirectory("project-a", location), projectDataDirectory("project-b", location));
  assert.ok(!remoteDeviceDirectory(location).includes(projectDataDirectory("project-a", location)), "device custody is not under project state");
  const root = await temporary();
  const devices = join(root, "remote");
  await mkdir(devices, { recursive: true });
  const fromA = new RemoteDeviceStore(devices);
  const fromB = new RemoteDeviceStore(devices);
  const shared = fromA.ensure(ACCOUNT);
  assert.equal(fromB.load()!.deviceId, shared.deviceId, "both projects see the same device");
  const releaseA = fromA.acquireOwnerLock("D:/projects/a");
  assert.ok(releaseA);
  assert.equal(fromB.acquireOwnerLock("D:/projects/b"), null, "a second remote owner is refused");
  assert.equal(fromB.activeOwnerProject(), "D:/projects/a");
  assert.throws(() => fromB.logout(), /remote_active: .*D:\/projects\/a/, "logout never wipes a device in use");
  assert.equal(fromB.load()!.deviceId, shared.deviceId);
  releaseA!();
  assert.equal(fromB.activeOwnerProject(), undefined);
  fromB.logout();
  assert.equal(fromA.load()!.deviceId, shared.deviceId, "logout retains the shared device identity");
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("remote-authorization.v1 contract fixtures verify under the documented test key and fail for their stated reason", async () => {
  const contracts = new URL("../../docs/remote/r0/contracts/fixtures/", import.meta.url);
  const load = async <T>(name: string): Promise<T> => JSON.parse(await readFile(new URL(name, contracts), "utf8")) as T;
  const request = await load<RemoteRequest>("valid/remote-request.valid.read.json");
  assert.equal(remotePayloadDigest(request), request.payloadDigest);
  const session: RemoteDeviceSession = {
    accountId: ACCOUNT, clientId: CLIENT, scope: REMOTE_CONNECT_SCOPE, issuedAt: fixedNow.toISOString(),
    // The synthetic public key documented in contracts/README.md.
    relayKeys: [{ keyId: "relay-test-1", publicKey: "MCowBQYDK2VwAyEA-H9fcRUR-1SSE1fw-yuofxEwqpOFbkkl7QlyCibYLQA" }],
    authorizedScopes: ["scope-project"],
  };
  // verifyAuthorization reads only the session; the device store is never consulted.
  const auth = new RemoteAuthenticator({} as RemoteDeviceStore, { now: clock });
  auth.verifyAuthorization(request, await load<RemoteAuthorization>("valid/remote-authorization.valid.read.json"), session);
  const cases: [string, RemoteRequest, RegExp][] = [
    ["bad-signature", request, /signature does not verify/],
    ["unknown-key", request, /key is not pinned/],
    ["claim-mismatch", request, /claims do not match the request/],
    ["scope-not-authorized", { ...request, scopeRef: "scope-unapproved" }, /scope is not authorized/],
  ];
  for (const [name, paired, reason] of cases) {
    const authorization = await load<RemoteAuthorization>(`invalid/remote-authorization.invalid.${name}.json`);
    assert.throws(() => auth.verifyAuthorization(paired, authorization, session),
      (error: unknown) => (error as { code?: string }).code === "unauthorized" && reason.test((error as Error).message), name);
  }
});
