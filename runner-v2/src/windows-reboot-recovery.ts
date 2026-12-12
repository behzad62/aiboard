// RUNNER_RAW_PROCESS_BOUNDARY: one bounded, read-only query to Windows for kernel boot records.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { durableRecoveryIdentity, type DurableSubprocessRecord, type WindowsFullRebootProof } from "./durable-process-store.js";
import { isPidAliveFailClosed } from "./owner-process-recovery-contracts.js";
import { windowsJobRecordOfBinding } from "./windows-process-backend.js";

// Fixed script. Neither the project nor any saved process value is interpolated into PowerShell.
const BOOT_QUERY = `
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance -ClassName Win32_OperatingSystem
$boots = @(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-General';Id=12} -MaxEvents 32)
$type = Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-Boot';Id=27} -MaxEvents 1
$timeQuery = '*[System[Provider[@Name="Microsoft-Windows-Kernel-General"] and EventID=1]]'
try { $changes = @(Get-WinEvent -LogName System -FilterXPath $timeQuery -MaxEvents 257 -ErrorAction Stop) }
catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*') { $changes = @() } else { throw } }
function Field($entry,$name) { ([xml]$entry.ToXml()).Event.EventData.Data | Where-Object Name -EQ $name | ForEach-Object { $_.'#text' } }
[pscustomobject]@{
  machine = $os.CSName
  osBoot = $os.LastBootUpTime.ToUniversalTime().ToString('o')
  starts = @($boots | ForEach-Object { @{id=$_.RecordId; machine=$_.MachineName; at=(Field $_ 'StartTime'); logged=$_.TimeCreated.ToUniversalTime().ToString('o')} })
  type = @{id=$type.RecordId; machine=$type.MachineName; at=$type.TimeCreated.ToUniversalTime().ToString('o'); value=(Field $type 'BootType')}
  adjustments = @($changes | ForEach-Object { @{id=$_.RecordId; old=(Field $_ 'OldTime'); new=(Field $_ 'NewTime')} })
} | ConvertTo-Json -Depth 5 -Compress
`;

interface BootStart { id: number; machine: string; at: string; logged: string }
interface BootRecords {
  machine: string;
  osBoot: string;
  starts: BootStart[];
  type: { id: number; machine: string; at: string; value: string };
  adjustments: { id: number; old: string; new: string }[];
}

function timestamp(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(value) ? Date.parse(value) : NaN;
}

export function verifyFullWindowsBoot(value: unknown, commandStartedAt: string, now: string): Pick<WindowsFullRebootProof,
  "originalBootStartedAt" | "originalBootRecordId" | "bootStartedAt" | "bootRecordId" | "bootTypeRecordId"> {
  const records = value as Partial<BootRecords> | undefined;
  if (!records || typeof records.machine !== "string" || !records.machine || !Array.isArray(records.starts) ||
      records.starts.length < 2 || records.starts.length > 32 || !records.type || !Array.isArray(records.adjustments) || records.adjustments.length > 257) {
    throw new Error("Windows boot evidence is missing or incomplete.");
  }
  const validId = (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  const sameMachine = (machine: unknown) => typeof machine === "string" && machine.toUpperCase() === records.machine!.toUpperCase();
  const start = timestamp(commandStartedAt);
  if (!Number.isFinite(start) || !records.starts.every((entry, index) => entry && validId(entry.id) && sameMachine(entry.machine) &&
      Math.abs(timestamp(entry.logged) - timestamp(entry.at)) < 30_000 && (index === 0 ||
        (records.starts![index - 1]!.id > entry.id && timestamp(records.starts![index - 1]!.at) > timestamp(entry.at))))) {
    throw new Error("Windows kernel start records are invalid.");
  }
  const current = records.starts[0]!;
  const boot = timestamp(current.at);
  const type = records.type;
  const original = records.starts.find((entry) => timestamp(entry.at) < start);
  if (!original || original.id >= current.id || !(start < boot && boot <= timestamp(now)) ||
      timestamp(records.osBoot) !== boot || type.value !== "0" || !validId(type.id) || !sameMachine(type.machine) ||
      !(current.id < type.id && type.id - current.id <= 128) || Math.abs(timestamp(type.at) - timestamp(current.logged)) >= 30_000 ||
      !Number.isFinite(timestamp(type.at))) {
    throw new Error("A full Windows boot after the interrupted command could not be verified.");
  }
  const changes = records.adjustments;
  if (changes.some((change) => !change || !validId(change.id) || !Number.isFinite(timestamp(change.old)) || !Number.isFinite(timestamp(change.new))) ||
      (changes.length === 257 && changes.every((change) => change.id > original.id))) {
    throw new Error("A Windows clock change leaves the Job and reboot timing unverified.");
  }
  const clockAdjustments = changes.filter((change) => change.id > original.id)
    .reduce((total, change) => total + Math.abs(timestamp(change.new) - timestamp(change.old)), 0);
  if (clockAdjustments >= Math.min(start - timestamp(original.at), boot - start, 60_000)) {
    throw new Error("A Windows clock change leaves the Job and reboot timing unverified.");
  }
  return {
    originalBootStartedAt: new Date(timestamp(original.at)).toISOString(),
    originalBootRecordId: original.id,
    bootStartedAt: new Date(boot).toISOString(),
    bootRecordId: current.id,
    bootTypeRecordId: type.id,
  };
}

async function readBootRecords(): Promise<unknown> {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !isAbsolute(root)) throw new Error("Windows reboot evidence requires the local Windows installation.");
  const executable = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = Buffer.from(BOOT_QUERY, "utf16le").toString("base64");
  return await new Promise((resolveValue, reject) => {
    execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
      { windowsHide: true, timeout: 15_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
        if (error) { reject(new Error("Windows kernel boot records could not be read.")); return; }
        try { resolveValue(JSON.parse(stdout)); } catch { reject(new Error("Windows returned malformed reboot evidence.")); }
      });
  });
}

export async function attestWindowsObservationReboot(input: {
  readonly stateDirectory: string;
  readonly record: DurableSubprocessRecord;
  readonly sameInstallationConfirmed: true;
}): Promise<WindowsFullRebootProof> {
  const { record } = input;
  const binding = record.backendBinding;
  const job = binding && windowsJobRecordOfBinding(binding);
  const effect = record.pendingEffects[0];
  if (input.sameInstallationConfirmed !== true || !binding?.rootPid || !job || record.state !== "running" ||
      !/^process_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(job.processId) ||
      job.runId !== record.runId || job.sessionId !== record.sessionId || job.startedAt !== binding.startedAt ||
      record.pendingEffects.length !== 1 || effect?.family !== "backend_observe" || effect.phase !== "started") {
    throw new Error("No exact interrupted Windows Job observation matches the selected invocation.");
  }
  const logPath = join(input.stateDirectory, "managed-processes-job-host", job.processId, "supervisor.jsonl");
  const metadata = await lstat(logPath);
  if (!metadata.isFile() || metadata.size <= 0 || metadata.size > 2 * 1024 * 1024 ||
      (await realpath(logPath)).toLowerCase() !== resolve(logPath).toLowerCase() ||
      Math.abs(metadata.birthtimeMs - timestamp(job.startedAt)) >= 5_000) {
    throw new Error("The Windows Job supervisor journal does not match its original local birth.");
  }
  const log = await readFile(logPath);
  const afterRead = await lstat(logPath);
  if (afterRead.ino !== metadata.ino || afterRead.dev !== metadata.dev || afterRead.size !== metadata.size ||
      afterRead.mtimeMs !== metadata.mtimeMs || !afterRead.isFile() ||
      (await realpath(logPath)).toLowerCase() !== resolve(logPath).toLowerCase()) {
    throw new Error("The Windows Job supervisor journal changed while it was being checked.");
  }
  const statuses = new TextDecoder("utf-8", { fatal: true }).decode(log).trimEnd().split(/\r?\n/).map((line) => JSON.parse(line));
  const supervisorPid: unknown = statuses[0]?.supervisorPid;
  if (typeof supervisorPid !== "number" || !Number.isSafeInteger(supervisorPid) || supervisorPid <= 0 ||
      statuses.some((status) => status?.protocol !== "aiboard-managed-process/v1" || status.processId !== job.processId ||
        status.supervisorPid !== supervisorPid || (status.childPid !== 0 && status.childPid !== null && status.childPid !== binding.rootPid) ||
        !Number.isFinite(timestamp(status.updatedAt))) ||
      !statuses.some((status) => status.childPid === binding.rootPid)) {
    throw new Error("The supervisor journal does not corroborate the exact Windows Job and process.");
  }
  const proof = verifyFullWindowsBoot(await readBootRecords(), job.startedAt, new Date().toISOString());
  if (isPidAliveFailClosed(supervisorPid) || isPidAliveFailClosed(binding.rootPid) ||
      statuses.some((status) => timestamp(status.updatedAt) >= timestamp(proof.bootStartedAt)) || metadata.mtimeMs >= timestamp(proof.bootStartedAt)) {
    throw new Error("The Windows Job supervisor or child could not be proven absent after the full reboot.");
  }
  return {
    ...proof,
    supervisorLogHash: createHash("sha256").update(log).digest("hex"),
    bindingFingerprint: durableRecoveryIdentity(binding),
    interruptedEffectId: effect.effectId,
    sameInstallationConfirmed: true,
  };
}
