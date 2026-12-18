import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabaseLocation } from "./windows-path-limits.mjs";

import { RemoteAuditStore } from "./remote-audit-store.js";

/** The connector must verify these claims before passing them to this store. */
export interface VerifiedRemoteIdentity {
  readonly accountId: string;
  readonly clientId: string;
  readonly deviceId: string;
}

/** Reserved for L1f; local MCP identities are not remote account identities. */
export interface LocalMcpIdentity {
  readonly kind: "local_mcp";
  readonly localClientId: string;
}

export interface RemotePrincipal {
  readonly identity: VerifiedRemoteIdentity;
  readonly principalId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly revoked: boolean;
}

export type DesktopApprovalMode = "disabled" | "always_ask" | "session" | "always_allow";
const desktopApprovalModes: readonly DesktopApprovalMode[] = ["disabled", "always_ask", "session", "always_allow"];
export interface RemoteDevicePolicy {
  /** Missing preserves the legacy shell gate and per-operation approval. */
  readonly desktopApproval?: DesktopApprovalMode;
  readonly shell: boolean;
  readonly approvals: boolean;
  readonly readOnly: boolean;
  readonly onlyHere: boolean;
  readonly audit: boolean;
}

export const DEFAULT_REMOTE_DEVICE_POLICY: Readonly<RemoteDevicePolicy> = Object.freeze({
  shell: true, approvals: false, readOnly: false, onlyHere: false, audit: true,
});

export function desktopApprovalMode(policy: Readonly<RemoteDevicePolicy>): DesktopApprovalMode {
  return policy.desktopApproval ?? (policy.shell ? "always_ask" : "disabled");
}
function desktopModeRank(policy: Readonly<RemoteDevicePolicy>): number { return desktopApprovalModes.indexOf(desktopApprovalMode(policy)); }

type PolicyOrigin = "local" | "remote";
type PrincipalRow = {
  account_id: string; client_id: string; device_id: string; principal_id: string;
  run_id: string; session_id: string; revoked: number;
};
type PolicyRow = { shell: number; approvals: number; read_only: number; only_here: number; audit: number; desktop_approval?: DesktopApprovalMode | null };

/** Local durable identity and policy. Revocation leaves a tombstone, never a new owner. */
export class RemotePrincipalStore {
  private readonly database: DatabaseSync;
  private readonly policyTable: string;
  readonly auditStore: RemoteAuditStore;
  private readonly ownsAuditStore: boolean;

  constructor(path: string, auditStore?: RemoteAuditStore, devicePolicyPath?: string, private readonly clock: () => Date = () => new Date()) {
    if (!isAbsolute(path)) throw new Error("Remote principal state path must be absolute.");
    if (devicePolicyPath !== undefined && !isAbsolute(devicePolicyPath)) throw new Error("Remote device policy path must be absolute.");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.auditStore = auditStore ?? new RemoteAuditStore(join(dirname(path), "remote-audit.sqlite"));
    this.ownsAuditStore = auditStore === undefined;
    this.database = new DatabaseSync(sqliteDatabaseLocation(path));
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS remote_principals (
        account_id TEXT NOT NULL, client_id TEXT NOT NULL, device_id TEXT NOT NULL,
        principal_id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL UNIQUE, revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
        PRIMARY KEY (account_id, client_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS remote_device_policy (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL,
        shell INTEGER NOT NULL, approvals INTEGER NOT NULL, read_only INTEGER NOT NULL,
        only_here INTEGER NOT NULL, audit INTEGER NOT NULL, narrowed_at TEXT,
        PRIMARY KEY (account_id, device_id)
      );
    `);
    this.ensureNarrowingColumn("main");
    this.ensureDesktopColumn("main");
    this.policyTable = devicePolicyPath ? "remote_device.remote_device_policy" : "remote_device_policy";
    if (devicePolicyPath) {
      mkdirSync(dirname(devicePolicyPath), { recursive: true, mode: 0o700 });
      this.database.prepare("ATTACH DATABASE ? AS remote_device").run(sqliteDatabaseLocation(devicePolicyPath));
      this.database.exec(`CREATE TABLE IF NOT EXISTS remote_device.remote_device_policy (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, shell INTEGER NOT NULL, approvals INTEGER NOT NULL,
        read_only INTEGER NOT NULL, only_here INTEGER NOT NULL, audit INTEGER NOT NULL, narrowed_at TEXT,
        PRIMARY KEY (account_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS remote_policy_migrations (policy_path TEXT PRIMARY KEY);`);
      this.ensureNarrowingColumn("remote_device");
      this.ensureDesktopColumn("remote_device");
      this.migratePolicy(devicePolicyPath);
    }
  }

  getOrCreate(identity: VerifiedRemoteIdentity): RemotePrincipal {
    const verified = checkedIdentity(identity);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare(`INSERT OR IGNORE INTO remote_principals
        (account_id, client_id, device_id, principal_id, run_id, session_id)
        VALUES (?, ?, ?, ?, ?, ?)`).run(verified.accountId, verified.clientId, verified.deviceId,
        `remote-${randomUUID()}`, `remote-run-${randomUUID()}`, `remote-session-${randomUUID()}`);
      const result = this.find(verified);
      if (!result) throw new Error("Remote principal could not be created.");
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  find(identity: VerifiedRemoteIdentity): RemotePrincipal | undefined {
    const verified = checkedIdentity(identity);
    const row = this.database.prepare(`SELECT * FROM remote_principals
      WHERE account_id = ? AND client_id = ? AND device_id = ?`).get(
      verified.accountId, verified.clientId, verified.deviceId,
    ) as unknown as PrincipalRow | undefined;
    if (!row) return undefined;
    if (![0, 1].includes(row.revoked) || !/^remote-[a-f0-9-]+$/.test(row.principal_id) ||
      !/^remote-run-[a-f0-9-]+$/.test(row.run_id) || !/^remote-session-[a-f0-9-]+$/.test(row.session_id)) {
      throw new Error("Remote principal record is invalid.");
    }
    return Object.freeze({ identity: Object.freeze(verified), principalId: row.principal_id,
      runId: row.run_id, sessionId: row.session_id, revoked: row.revoked === 1 });
  }

  /**
   * The other callers of this account on this device: other conversations of the same app (the relay gives each its
   * own client id, "mcp-<app hash>-<session code>") and other apps. Revoked ones are left out.
   */
  peers(identity: VerifiedRemoteIdentity): RemotePrincipal[] {
    const verified = checkedIdentity(identity);
    const rows = this.database.prepare(`SELECT client_id FROM remote_principals WHERE account_id = ? AND device_id = ? AND client_id != ?
      AND revoked = 0 ORDER BY client_id`).all(verified.accountId, verified.deviceId, verified.clientId) as { client_id: string }[];
    return rows.map((row) => this.find({ accountId: verified.accountId, clientId: row.client_id, deviceId: verified.deviceId }))
      .filter((principal): principal is RemotePrincipal => principal !== undefined && !principal.revoked);
  }

  revoke(identity: VerifiedRemoteIdentity, origin: PolicyOrigin): void {
    if (origin !== "local") throw new Error("Only the local user can revoke a remote principal.");
    const verified = checkedIdentity(identity);
    this.database.prepare(`UPDATE remote_principals SET revoked = 1
      WHERE account_id = ? AND client_id = ? AND device_id = ?`).run(
      verified.accountId, verified.clientId, verified.deviceId,
    );
  }

  policy(identity: VerifiedRemoteIdentity): Readonly<RemoteDevicePolicy> {
    return this.policyStatus(identity).policy;
  }

  /** Broadening never clears the last narrowing, which applies to every client on this device. */
  latestPolicyNarrowing(identity: VerifiedRemoteIdentity): string | undefined {
    const verified = checkedIdentity(identity);
    const row = this.database.prepare(`SELECT narrowed_at FROM ${this.policyTable} WHERE account_id = ? AND device_id = ?`)
      .get(verified.accountId, verified.deviceId) as { narrowed_at: string | null } | undefined;
    if (!row || row.narrowed_at === null) return undefined;
    if (typeof row.narrowed_at !== "string" || !Number.isFinite(Date.parse(row.narrowed_at))) throw new Error("Remote policy narrowing timestamp is invalid.");
    return row.narrowed_at;
  }

  policyStatus(identity: VerifiedRemoteIdentity): { readonly policy: Readonly<RemoteDevicePolicy>; readonly fromDefaults: boolean } {
    const verified = checkedIdentity(identity);
    const row = this.database.prepare(`SELECT shell, approvals, read_only, only_here, audit, desktop_approval
      FROM ${this.policyTable} WHERE account_id = ? AND device_id = ?`).get(
      verified.accountId, verified.deviceId,
    ) as unknown as PolicyRow | undefined;
    return policyFromRow(row);
  }

  static readDevicePolicy(path: string, identity: VerifiedRemoteIdentity): { readonly policy: Readonly<RemoteDevicePolicy>; readonly fromDefaults: boolean } {
    if (!isAbsolute(path)) throw new Error("Remote device policy path must be absolute.");
    const verified = checkedIdentity(identity);
    const database = new DatabaseSync(sqliteDatabaseLocation(path), { readOnly: true });
    try {
      const columns = database.prepare("PRAGMA table_info(remote_device_policy)").all() as { name: string }[];
      const desktop = columns.some(column => column.name === "desktop_approval") ? ", desktop_approval" : "";
      const row = database.prepare(`SELECT shell, approvals, read_only, only_here, audit${desktop} FROM remote_device_policy
        WHERE account_id = ? AND device_id = ?`).get(verified.accountId, verified.deviceId) as unknown as PolicyRow | undefined;
      return policyFromRow(row);
    } finally { database.close(); }
  }

  updatePolicy(identity: VerifiedRemoteIdentity, patch: Partial<RemoteDevicePolicy>, origin: PolicyOrigin): Readonly<RemoteDevicePolicy> {
    const verified = checkedIdentity(identity);
    if (origin !== "local" && origin !== "remote") throw new Error("Remote policy origin is invalid.");
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.entries(patch).some(([key, value]) =>
      key === "desktopApproval" ? !desktopApprovalModes.includes(value as DesktopApprovalMode) :
      !Object.hasOwn(DEFAULT_REMOTE_DEVICE_POLICY, key) || typeof value !== "boolean")) throw new Error("Remote device policy update is invalid.");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const principal = this.find(verified);
      if (!principal || principal.revoked) throw new Error("Remote principal is unavailable or revoked.");
      const before = this.policy(verified);
      const next = { ...before, ...patch };
      if (origin !== "local" && Object.hasOwn(patch, "desktopApproval")) throw new Error("Only the local user can change desktop approval policy.");
      const previousNarrowing = this.latestPolicyNarrowing(verified);
      const narrowedAt = policyNarrowed(before, next) ? nextNarrowingTimestamp(previousNarrowing, this.clock().toISOString()) : previousNarrowing;
      if (origin !== "local" && ((!before.shell && next.shell) || (before.approvals && !next.approvals) ||
        (before.readOnly && !next.readOnly) || (before.onlyHere && !next.onlyHere) || (before.audit && !next.audit))) {
        throw new Error("Only the local user can broaden remote device policy.");
      }
      this.database.prepare(`INSERT INTO ${this.policyTable} (account_id, device_id, shell, approvals, read_only, only_here, audit, narrowed_at, desktop_approval)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, device_id) DO UPDATE SET
        shell=excluded.shell, approvals=excluded.approvals, read_only=excluded.read_only,
        only_here=excluded.only_here, audit=excluded.audit, narrowed_at=excluded.narrowed_at, desktop_approval=excluded.desktop_approval`).run(verified.accountId, verified.deviceId,
        Number(next.shell), Number(next.approvals), Number(next.readOnly), Number(next.onlyHere), Number(next.audit), narrowedAt ?? null, next.desktopApproval ?? null);
      // Record before committing: a failed audit write must never broaden policy silently.
      this.auditStore.recordPolicy(verified, origin, before, next);
      this.database.exec("COMMIT");
      return Object.freeze(next);
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.database.close(); if (this.ownsAuditStore) this.auditStore.close(); }

  private ensureNarrowingColumn(schema: "main" | "remote_device"): void {
    const columns = this.database.prepare(`PRAGMA ${schema}.table_info(remote_device_policy)`).all() as unknown as Array<{ name: string }>;
    if (columns.some((column) => column.name === "narrowed_at")) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.exec(`ALTER TABLE ${schema}.remote_device_policy ADD COLUMN narrowed_at TEXT`);
      // Earlier policy history cannot prove that a later broadening never occurred.
      this.database.prepare(`UPDATE ${schema}.remote_device_policy SET narrowed_at = ?`).run(this.clock().toISOString());
      this.database.exec("COMMIT");
    } catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }

  private ensureDesktopColumn(schema: "main" | "remote_device"): void {
    const columns = this.database.prepare(`PRAGMA ${schema}.table_info(remote_device_policy)`).all() as { name: string }[];
    if (!columns.some(column => column.name === "desktop_approval")) this.database.exec(`ALTER TABLE ${schema}.remote_device_policy ADD COLUMN desktop_approval TEXT`);
  }

  /** Migrate each project's earlier policy once, preserving the stricter choices. */
  private migratePolicy(path: string): void {
    if (this.database.prepare("SELECT 1 FROM remote_policy_migrations WHERE policy_path = ?").get(path)) return;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.database.prepare("SELECT * FROM remote_device_policy").all() as unknown as Array<PolicyRow & { account_id: string; device_id: string; narrowed_at: string | null }>;
      for (const row of rows) {
        const principal = this.database.prepare("SELECT client_id FROM remote_principals WHERE account_id = ? AND device_id = ? LIMIT 1").get(row.account_id, row.device_id) as { client_id: string } | undefined;
        if (!principal) throw new Error("Remote policy migration cannot identify its owner.");
        if ([row.shell, row.approvals, row.read_only, row.only_here, row.audit].some((value) => value !== 0 && value !== 1)) throw new Error("Remote device policy is invalid.");
        const identity = checkedIdentity({ accountId: row.account_id, clientId: principal.client_id, deviceId: row.device_id });
        const legacy = policyFromRow(row).policy;
        const current = this.policyStatus(identity);
        const next = current.fromDefaults ? legacy : { shell: current.policy.shell && legacy.shell,
          approvals: current.policy.approvals || legacy.approvals, readOnly: current.policy.readOnly || legacy.readOnly,
          onlyHere: current.policy.onlyHere || legacy.onlyHere, audit: current.policy.audit || legacy.audit,
          ...(current.policy.desktopApproval !== undefined || legacy.desktopApproval !== undefined ? { desktopApproval: desktopModeRank(current.policy) <= desktopModeRank(legacy) ? desktopApprovalMode(current.policy) : desktopApprovalMode(legacy) } : {}) };
        let narrowedAt = laterTimestamp(this.latestPolicyNarrowing(identity), row.narrowed_at ?? undefined);
        if (policyNarrowed(current.policy, next)) narrowedAt = nextNarrowingTimestamp(narrowedAt, this.clock().toISOString());
        this.database.prepare(`INSERT INTO ${this.policyTable} (account_id, device_id, shell, approvals, read_only, only_here, audit, narrowed_at, desktop_approval)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, device_id) DO UPDATE SET shell=excluded.shell,
          approvals=excluded.approvals, read_only=excluded.read_only, only_here=excluded.only_here, audit=excluded.audit, narrowed_at=excluded.narrowed_at, desktop_approval=excluded.desktop_approval`).run(
          identity.accountId, identity.deviceId, Number(next.shell), Number(next.approvals), Number(next.readOnly), Number(next.onlyHere), Number(next.audit), narrowedAt ?? null, next.desktopApproval ?? null);
        this.auditStore.recordPolicy(identity, "system", current.policy, next);
      }
      this.database.prepare("INSERT INTO remote_policy_migrations (policy_path) VALUES (?)").run(path);
      this.database.exec("COMMIT");
    } catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }
}

function policyNarrowed(before: Readonly<RemoteDevicePolicy>, next: Readonly<RemoteDevicePolicy>): boolean {
  return (before.shell && !next.shell) || (!before.approvals && next.approvals) ||
    (!before.readOnly && next.readOnly) || (!before.onlyHere && next.onlyHere) || desktopModeRank(next) < desktopModeRank(before);
}

function laterTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (a !== undefined && !Number.isFinite(Date.parse(a))) throw new Error("Remote policy narrowing timestamp is invalid.");
  if (b !== undefined && !Number.isFinite(Date.parse(b))) throw new Error("Remote policy narrowing timestamp is invalid.");
  return !a ? b : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b;
}

function nextNarrowingTimestamp(previous: string | undefined, now: string): string {
  const latest = laterTimestamp(previous, now)!;
  return previous && latest === previous ? new Date(Date.parse(previous) + 1).toISOString() : latest;
}

function policyFromRow(row: PolicyRow | undefined): { readonly policy: Readonly<RemoteDevicePolicy>; readonly fromDefaults: boolean } {
  if (!row) return { policy: DEFAULT_REMOTE_DEVICE_POLICY, fromDefaults: true };
  if ([row.shell, row.approvals, row.read_only, row.only_here, row.audit].some((value) => value !== 0 && value !== 1) ||
    (row.desktop_approval != null && !desktopApprovalModes.includes(row.desktop_approval))) throw new Error("Remote device policy is invalid.");
  return { policy: Object.freeze({ shell: row.shell === 1, approvals: row.approvals === 1,
    readOnly: row.read_only === 1, onlyHere: row.only_here === 1, audit: row.audit === 1,
    ...(row.desktop_approval != null ? { desktopApproval: row.desktop_approval } : {}) }), fromDefaults: false };
}

/** The session code the relay puts at the end of a conversation's client id ("mcp-<app hash>-<code>"), if there is one. */
export function remoteSessionCode(clientId: string): string | undefined {
  return /^mcp-[0-9a-f]{32}-([a-z2-9]{6})$/u.exec(clientId)?.[1];
}

function checkedIdentity(value: VerifiedRemoteIdentity): VerifiedRemoteIdentity {
  if (!value || typeof value !== "object" || [value.accountId, value.clientId, value.deviceId].some(
    (id) => typeof id !== "string" || id.length === 0 || id.length > 256 || id.includes("\0"),
  )) throw new Error("Verified remote identity is invalid.");
  return { accountId: value.accountId, clientId: value.clientId, deviceId: value.deviceId };
}
