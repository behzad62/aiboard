export const CGROUP_ROOT: "/sys/fs/cgroup";
export const LINUX_CGROUP_UNIT_PATTERN: RegExp;

export interface LinuxWorkloadCgroupIdentity {
  readonly unit: string;
  readonly path: string;
  readonly ino: string;
}

export type LinuxProcessCgroupInspection =
  | { readonly state: "present"; readonly path: string }
  | { readonly state: "absent" | "unknown" };

export type LinuxCgroupInspection =
  | {
      readonly state: "present";
      readonly ino: string;
      readonly populated: boolean;
      readonly pids: readonly number[];
      readonly hasSubcgroups: boolean;
    }
  | { readonly state: "absent" | "identity_mismatch" | "unknown" };

export type LinuxCgroupSignalResult =
  | { readonly state: "signalled" | "empty" | "identity_mismatch" | "outcome_unknown" };

export interface LinuxCgroupCpuSample {
  readonly cpuTimeMs: number;
  readonly sampledAt: string;
}

export function parseLinuxProcCgroupPath(content: string): string | undefined;
export function readLinuxProcessCgroupPath(pid: number): LinuxProcessCgroupInspection;
export function resolveLinuxCgroupDirectory(cgroupPath: string): string | undefined;
export function assertCgroupMatchesUnit(cgroupPath: string, unitName: string): boolean;
export function inspectLinuxCgroup(cgroupPath: string, expectedIno?: string): LinuxCgroupInspection;
export function isLinuxCgroupEmpty(inspection: LinuxCgroupInspection): boolean;
export function listLinuxCgroupTreePids(cgroupPath: string, expectedIno?: string): number[] | undefined;
export function signalLinuxCgroup(
  cgroupPath: string,
  expectedIno: string,
  action: "interrupt" | "terminate" | "force_terminate",
  options?: { readonly excludePid?: number; readonly kill?: (pid: number, signal: NodeJS.Signals) => unknown },
): LinuxCgroupSignalResult;
export function readLinuxCgroupCpuMs(cgroupPath: string, expectedIno: string): number | undefined;
export function createLinuxCgroupCpuSampler(options: {
  readonly cgroupPath: string;
  readonly cgroupIno: string;
  readonly publish: (sample: LinuxCgroupCpuSample) => void;
  readonly read?: (cgroupPath: string, expectedIno: string) => number | undefined;
  readonly now?: () => number;
  readonly intervalMs?: number;
}): { tick(): void };
export function resolveSystemdRunExecutable(
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined;
export function systemdRunSpawnEnvironment(
  childEnv: Readonly<Record<string, string | undefined>>,
  hostEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined>;
export function probeLinuxCgroupContainment(options?: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}): Promise<"verified" | "unavailable">;
