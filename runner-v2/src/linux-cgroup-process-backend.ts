import { NativeOwnedProcessBackend } from "./native-process-backend.js";
import type { NativeProcessOperations } from "./native-process-backend.js";
import { POSIX_REPLAY_CAPACITY_BYTES, POSIX_REPLAY_CAPACITY_CHUNKS } from "./posix-process-backend.js";
import type { ProcessHostSemanticFact } from "./process-host-semantic-probes.js";

export const LINUX_CGROUP_BACKEND_ID = "runner-linux-cgroup-v2-v1";

export interface LinuxCgroupProcessBackendOptions {
  readonly stateDirectory?: string;
  readonly pollIntervalMs?: number;
  readonly operations?: NativeProcessOperations;
  readonly replayCapacityChunks?: number;
  readonly replayCapacityBytes?: number;
  readonly systemdRunPath?: string;
  /** Trusted Runner host environment used only to resolve `systemd-run` and its user-bus connection variables. */
  readonly hostEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly linuxCgroupContainment: ProcessHostSemanticFact;
  /** Test seam forwarded to the portable owner for post-retirement cleanup faults. */
  readonly removeRetiredAuthority?: (directory: string) => void;
}

/**
 * Linux cgroup v2 contained-workload backend (`contained_workload`): runs each owned workload inside a transient
 * `systemd-run --user --scope` unit and verifies emptiness/termination directly against kernel cgroup v2 files
 * (`cgroup.events`, `cgroup.procs`, `cgroup.kill`, and directory inode identity).
 */
export class LinuxCgroupProcessBackend extends NativeOwnedProcessBackend {
  private readonly linuxCgroupContainment: ProcessHostSemanticFact;

  constructor(options: LinuxCgroupProcessBackendOptions) {
    super({
      ...options,
      replayCapacityChunks: options.replayCapacityChunks ?? POSIX_REPLAY_CAPACITY_CHUNKS,
      replayCapacityBytes: options.replayCapacityBytes ?? POSIX_REPLAY_CAPACITY_BYTES,
      platform: "posix",
      containment: "linux_cgroup_v2",
      backendId: LINUX_CGROUP_BACKEND_ID,
      lifecycleScope: "contained_workload",
      capabilities: {
        tree_termination: "enforced",
        crash_cleanup: "unavailable",
        verified_emptiness: "enforced",
        write_confinement: "unavailable",
      },
    });
    this.linuxCgroupContainment = options.linuxCgroupContainment;
  }

  override async probe(): Promise<unknown> {
    if (process.platform !== "linux" || this.linuxCgroupContainment !== "verified") {
      throw new Error("Linux cgroup v2 containment backend is unavailable on this host.");
    }
    return await super.probe();
  }
}

export function createLinuxCgroupProcessBackend(options: LinuxCgroupProcessBackendOptions): LinuxCgroupProcessBackend {
  return new LinuxCgroupProcessBackend(options);
}
