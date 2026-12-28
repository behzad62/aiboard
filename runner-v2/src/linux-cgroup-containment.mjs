// RUNNER_RAW_PROCESS_BOUNDARY: Linux cgroup v2 scope launch and active containment probe via systemd-run.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { posix } from "node:path";

export const CGROUP_ROOT = "/sys/fs/cgroup";
export const LINUX_CGROUP_UNIT_PATTERN = /^aiboard-(?:workload|probe)-[a-f0-9]{16,32}$/;

const LINUX_CGROUP_CPU_SAMPLE_INTERVAL_MS = 250;
const LINUX_CGROUP_CPU_RETRY_INTERVAL_MS = 1_000;
const LINUX_CGROUP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const LINUX_CGROUP_PROBE_EMPTY_WAIT_MS = 2_000;
const LINUX_CGROUP_PROBE_MAX_OUTPUT_BYTES = 16 * 1024;
const LINUX_CGROUP_SYSTEMD_RUN_FIXED_PATHS = Object.freeze(["/usr/bin/systemd-run", "/bin/systemd-run"]);

/**
 * Strictly parses a unified cgroup v2 line (`0::<relPath>`) from `/proc/<pid>/cgroup`.
 * Returns undefined if missing, ambiguous, non-unified, relative, or containing unsafe segments.
 */
export function parseLinuxProcCgroupPath(content) {
  if (typeof content !== "string" || content.length === 0 || content.includes("\0")) return undefined;
  let found;
  for (const rawLine of content.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (!rawLine.startsWith("0::")) continue;
    if (found !== undefined) return undefined;
    const candidate = rawLine.slice(3);
    if (!resolveLinuxCgroupDirectory(candidate)) return undefined;
    found = candidate;
  }
  return found;
}

/** Reads `/proc/<pid>/cgroup` for a single process identity check. */
export function readLinuxProcessCgroupPath(pid) {
  if (!positivePid(pid)) return { state: "unknown" };
  try {
    const path = parseLinuxProcCgroupPath(readFileSync(`/proc/${pid}/cgroup`, "utf8"));
    return path ? { state: "present", path } : { state: "unknown" };
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ESRCH" ? { state: "absent" } : { state: "unknown" };
  }
}

/** Validates that a cgroup v2 path is safe and strictly under `/sys/fs/cgroup`. */
export function resolveLinuxCgroupDirectory(cgroupPath) {
  if (typeof cgroupPath !== "string" || !cgroupPath.startsWith("/") || cgroupPath.length < 2) return undefined;
  if (cgroupPath.includes("\0") || cgroupPath.includes("\\") || /\s/.test(cgroupPath)) return undefined;
  const segments = cgroupPath.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  const joined = posix.join(CGROUP_ROOT, cgroupPath);
  if (!joined.startsWith(`${CGROUP_ROOT}/`)) return undefined;
  return joined;
}

/** Validates that `unitName` is a Runner-built cgroup unit and matches the cgroup path's basename. */
export function assertCgroupMatchesUnit(cgroupPath, unitName) {
  if (typeof unitName !== "string" || !LINUX_CGROUP_UNIT_PATTERN.test(unitName)) return false;
  if (!resolveLinuxCgroupDirectory(cgroupPath)) return false;
  return posix.basename(cgroupPath) === `${unitName}.scope`;
}

/**
 * Inspects a Linux cgroup v2 directory directly from the kernel filesystem.
 * Verifies inode identity (`expectedIno`) when supplied so a recycled cgroup path is rejected.
 */
export function inspectLinuxCgroup(cgroupPath, expectedIno) {
  const dir = resolveLinuxCgroupDirectory(cgroupPath);
  if (!dir) return { state: "unknown" };
  let st;
  try {
    st = statSync(dir, { bigint: true });
  } catch (error) {
    return error?.code === "ENOENT" ? { state: "absent" } : { state: "unknown" };
  }
  if (!st.isDirectory()) return { state: "unknown" };
  const ino = String(st.ino);
  if (expectedIno !== undefined && ino !== String(expectedIno)) return { state: "identity_mismatch" };
  try {
    const eventsText = readFileSync(posix.join(dir, "cgroup.events"), "utf8");
    const populated = parseCgroupPopulated(eventsText);
    if (populated === undefined) return { state: "unknown" };
    const procsText = readFileSync(posix.join(dir, "cgroup.procs"), "utf8");
    const pids = parseCgroupProcs(procsText);
    if (pids === undefined) return { state: "unknown" };
    const entries = readdirSync(dir, { withFileTypes: true });
    const hasSubcgroups = entries.some((entry) => entry.isDirectory());
    return { state: "present", ino, populated, pids, hasSubcgroups };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENODEV") {
      return isCgroupDirectoryAbsent(dir) ? { state: "absent" } : { state: "unknown" };
    }
    return { state: "unknown" };
  }
}

/** True only when the cgroup is absent, or present with `populated 0`, no procs, and no sub-cgroups. */
export function isLinuxCgroupEmpty(inspection) {
  if (!inspection || typeof inspection !== "object") return false;
  if (inspection.state === "absent") return true;
  return (
    inspection.state === "present" &&
    inspection.populated === false &&
    Array.isArray(inspection.pids) &&
    inspection.pids.length === 0 &&
    inspection.hasSubcgroups === false
  );
}

/** Recursively collects PIDs in the cgroup and any child sub-cgroups after verifying `expectedIno`. */
export function listLinuxCgroupTreePids(cgroupPath, expectedIno) {
  const dir = resolveLinuxCgroupDirectory(cgroupPath);
  if (!dir) return undefined;
  let st;
  try {
    st = statSync(dir, { bigint: true });
  } catch {
    return undefined;
  }
  if (!st.isDirectory()) return undefined;
  if (expectedIno !== undefined && String(st.ino) !== String(expectedIno)) return undefined;
  const collected = new Set();
  const walk = (currentDir) => {
    const procsText = readFileSync(posix.join(currentDir, "cgroup.procs"), "utf8");
    const pids = parseCgroupProcs(procsText);
    if (pids === undefined) return false;
    for (const pid of pids) collected.add(pid);
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!walk(posix.join(currentDir, entry.name))) return false;
    }
    return true;
  };
  try {
    return walk(dir) ? [...collected] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Signals an owned Linux cgroup v2 workload after verifying its exact kernel inode identity.
 * - `force_terminate`: writes `"1"` to `cgroup.kill` for atomic in-kernel tree termination.
 * - `interrupt` / `terminate`: sends `SIGTERM` per PID only after re-verifying `/proc/<pid>/cgroup`.
 */
export function signalLinuxCgroup(cgroupPath, expectedIno, action, options = {}) {
  const dir = resolveLinuxCgroupDirectory(cgroupPath);
  if (!dir || typeof expectedIno !== "string" || !/^\d+$/.test(expectedIno)) {
    return { state: "outcome_unknown" };
  }
  const scopeName = posix.basename(dir);
  if (!scopeName.endsWith(".scope") || !LINUX_CGROUP_UNIT_PATTERN.test(scopeName.slice(0, -".scope".length))) {
    return { state: "identity_mismatch" };
  }
  if (!["interrupt", "terminate", "force_terminate"].includes(action)) {
    return { state: "outcome_unknown" };
  }
  const inspection = inspectLinuxCgroup(cgroupPath, expectedIno);
  if (inspection.state === "absent" || isLinuxCgroupEmpty(inspection)) return { state: "empty" };
  if (inspection.state === "identity_mismatch") return { state: "identity_mismatch" };
  if (inspection.state !== "present") return { state: "outcome_unknown" };

  if (action === "force_terminate") {
    try {
      const current = statSync(dir, { bigint: true });
      if (!current.isDirectory()) return { state: "outcome_unknown" };
      if (String(current.ino) !== expectedIno) return { state: "identity_mismatch" };
      writeFileSync(posix.join(dir, "cgroup.kill"), "1");
      return { state: "signalled" };
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENODEV") {
        const after = inspectLinuxCgroup(cgroupPath, expectedIno);
        if (after.state === "absent" || isLinuxCgroupEmpty(after)) return { state: "empty" };
      }
      return { state: "outcome_unknown" };
    }
  }

  const pids = listLinuxCgroupTreePids(cgroupPath, expectedIno);
  if (pids === undefined) {
    const after = inspectLinuxCgroup(cgroupPath, expectedIno);
    if (after.state === "absent" || isLinuxCgroupEmpty(after)) return { state: "empty" };
    if (after.state === "identity_mismatch") return { state: "identity_mismatch" };
    return { state: "outcome_unknown" };
  }
  const excludePid = options.excludePid;
  const killFn = options.kill ?? process.kill;
  let sawUnknown = false;
  for (const pid of pids) {
    if (pid === excludePid) continue;
    const live = readLinuxProcessCgroupPath(pid);
    if (live.state === "unknown") {
      sawUnknown = true;
      continue;
    }
    if (live.state !== "present") continue;
    if (live.path !== cgroupPath && !live.path.startsWith(`${cgroupPath}/`)) continue;
    try {
      killFn(pid, "SIGTERM");
    } catch (error) {
      if (error?.code !== "ESRCH") return { state: "outcome_unknown" };
    }
  }
  return sawUnknown ? { state: "outcome_unknown" } : { state: "signalled" };
}

/** Reads total cgroup CPU usage in milliseconds from `cpu.stat` after verifying `expectedIno`. */
export function readLinuxCgroupCpuMs(cgroupPath, expectedIno) {
  const dir = resolveLinuxCgroupDirectory(cgroupPath);
  if (!dir || typeof expectedIno !== "string" || !/^\d+$/.test(expectedIno)) return undefined;
  try {
    const st = statSync(dir, { bigint: true });
    if (!st.isDirectory() || String(st.ino) !== expectedIno) return undefined;
    const content = readFileSync(posix.join(dir, "cpu.stat"), "utf8");
    const match = /^usage_usec\s+(\d+)\s*$/m.exec(content);
    if (!match) return undefined;
    const usec = Number(match[1]);
    if (!Number.isSafeInteger(usec) || usec < 0) return undefined;
    return Math.floor(usec / 1_000);
  } catch {
    return undefined;
  }
}

/** Monotonic whole-cgroup CPU evidence sampler matching the `createPosixCpuSampler` contract. */
export function createLinuxCgroupCpuSampler({
  cgroupPath,
  cgroupIno,
  publish,
  read = readLinuxCgroupCpuMs,
  now = Date.now,
  intervalMs = LINUX_CGROUP_CPU_SAMPLE_INTERVAL_MS,
}) {
  let baselineMs;
  let totalMs = 0;
  let nextAt = 0;
  let stopped = false;
  return Object.freeze({
    tick() {
      if (stopped) return;
      const at = now();
      if (at < nextAt) return;
      let reading;
      try {
        reading = read(cgroupPath, cgroupIno);
      } catch {
        reading = undefined;
      }
      if (reading === undefined || !Number.isSafeInteger(reading) || reading < 0) {
        nextAt = at + LINUX_CGROUP_CPU_RETRY_INTERVAL_MS;
        return;
      }
      nextAt = at + intervalMs;
      if (baselineMs === undefined) baselineMs = reading;
      const delta = reading - baselineMs;
      if (delta > totalMs) totalMs = delta;
      try {
        publish({ cpuTimeMs: totalMs, sampledAt: new Date(at).toISOString() });
      } catch {
        stopped = true;
      }
    },
  });
}

/** Finds an executable `systemd-run` binary on fixed paths or absolute entries of `PATH`. */
export function resolveSystemdRunExecutable(env) {
  const candidates = [...LINUX_CGROUP_SYSTEMD_RUN_FIXED_PATHS];
  const pathValue = env ? (env.PATH ?? "") : (process.env.PATH ?? "");
  for (const entry of String(pathValue).split(":")) {
    if (!entry || !posix.isAbsolute(entry)) continue;
    candidates.push(posix.join(entry, "systemd-run"));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Builds the minimal systemd user-manager environment strictly for the `systemd-run` launcher process.
 * Never receives or forwards workload `config.environment` variables (the workload itself runs with
 * untouched `config.environment` from `portable-process-child.mjs`).
 */
export function systemdRunSpawnEnvironment(hostEnv) {
  const env = {};
  const xdg = hostEnv ? hostEnv.XDG_RUNTIME_DIR : process.env.XDG_RUNTIME_DIR;
  const dbus = hostEnv ? hostEnv.DBUS_SESSION_BUS_ADDRESS : process.env.DBUS_SESSION_BUS_ADDRESS;
  if (typeof xdg === "string" && xdg.length > 0) env.XDG_RUNTIME_DIR = xdg;
  if (typeof dbus === "string" && dbus.length > 0) env.DBUS_SESSION_BUS_ADDRESS = dbus;
  return env;
}

/**
 * Active fail-closed probe verifying this Linux host can:
 * 1. launch a transient user scope via `systemd-run --user --scope`,
 * 2. contain a detached (`setsid`) grandchild inside that exact scope,
 * 3. terminate the entire tree via `cgroup.kill`, and
 * 4. prove both the cgroup and both processes are gone.
 */
export async function probeLinuxCgroupContainment(options = {}) {
  if (process.platform !== "linux") return "unavailable";
  if (!existsSync(posix.join(CGROUP_ROOT, "cgroup.controllers"))) return "unavailable";
  const systemdRun = resolveSystemdRunExecutable(options.environment);
  if (!systemdRun) return "unavailable";
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : LINUX_CGROUP_PROBE_DEFAULT_TIMEOUT_MS;
  const probeDeadline = Date.now() + timeoutMs;
  const unit = `aiboard-probe-${randomBytes(8).toString("hex")}`;
  const probeScript = [
    "const { spawn } = require('node:child_process');",
    "const { readFileSync } = require('node:fs');",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });",
    "child.unref();",
    "const cgroup = readFileSync('/proc/self/cgroup', 'utf8');",
    "process.stdout.write(JSON.stringify({ pid: process.pid, childPid: child.pid, cgroup }) + '\\n');",
    "setTimeout(() => {}, 30000);",
  ].join("");
  let proc;
  let cgroupPath;
  let cgroupIno;
  let probePid;
  let grandchildPid;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc?.kill("SIGKILL"); } catch {}
  }, timeoutMs);
  timer.unref?.();
  try {
    proc = spawn(
      systemdRun,
      ["--user", "--scope", `--unit=${unit}`, "--collect", "--quiet", "--", process.execPath, "-e", probeScript],
      {
        detached: true,
        env: systemdRunSpawnEnvironment(options.environment),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const line = await readFirstLine(proc.stdout, timeoutMs);
    if (timedOut || !line) return "unavailable";
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return "unavailable";
    }
    if (!parsed || !positivePid(parsed.pid) || !positivePid(parsed.childPid)) return "unavailable";
    probePid = parsed.pid;
    grandchildPid = parsed.childPid;
    cgroupPath = parseLinuxProcCgroupPath(parsed.cgroup);
    if (!cgroupPath || !assertCgroupMatchesUnit(cgroupPath, unit)) return "unavailable";

    const before = inspectLinuxCgroup(cgroupPath);
    if (before.state !== "present" || before.populated !== true) return "unavailable";
    cgroupIno = before.ino;
    const allPids = listLinuxCgroupTreePids(cgroupPath, cgroupIno);
    if (!allPids || !allPids.includes(probePid) || !allPids.includes(grandchildPid)) return "unavailable";

    const killed = signalLinuxCgroup(cgroupPath, cgroupIno, "force_terminate");
    if (killed.state !== "signalled") return "unavailable";

    const emptyDeadline = Math.min(Date.now() + LINUX_CGROUP_PROBE_EMPTY_WAIT_MS, probeDeadline);
    while (!timedOut && Date.now() < emptyDeadline) {
      const after = inspectLinuxCgroup(cgroupPath, cgroupIno);
      if (isLinuxCgroupEmpty(after) && !isLinuxPidAliveNonZombie(probePid) && !isLinuxPidAliveNonZombie(grandchildPid)) {
        return "verified";
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return "unavailable";
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
    if (cgroupPath && cgroupIno) {
      try { signalLinuxCgroup(cgroupPath, cgroupIno, "force_terminate"); } catch {}
    }
    try { proc?.kill("SIGKILL"); } catch {}
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const done = setTimeout(resolve, 500);
        done.unref?.();
        proc.once("exit", () => { clearTimeout(done); resolve(); });
      });
    }
  }
}

function parseCgroupPopulated(text) {
  if (typeof text !== "string") return undefined;
  let value;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^populated\s+([01])$/.exec(line);
    if (match) {
      if (value !== undefined) return undefined;
      value = match[1] === "1";
    }
  }
  return value;
}

function parseCgroupProcs(text) {
  if (typeof text !== "string") return undefined;
  const pids = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!/^\d+$/.test(line)) return undefined;
    const pid = Number(line);
    if (!positivePid(pid)) return undefined;
    pids.push(pid);
  }
  return pids;
}

function isCgroupDirectoryAbsent(dir) {
  try {
    statSync(dir, { bigint: true });
    return false;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function isLinuxPidAliveNonZombie(pid) {
  if (!positivePid(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return true;
    const state = stat.slice(close + 1).trim().split(/\s+/)[0];
    return state !== "Z";
  } catch (error) {
    return error?.code !== "ENOENT" && error?.code !== "ESRCH";
  }
}

function readFirstLine(stream, timeoutMs) {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream?.off("data", onData);
      stream?.off("end", onEnd);
      stream?.off("error", onEnd);
      resolve(value);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) finish(buffer.slice(0, newline).trim());
      else if (buffer.length > LINUX_CGROUP_PROBE_MAX_OUTPUT_BYTES) finish(undefined);
    };
    const onEnd = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    if (!stream) {
      finish(undefined);
      return;
    }
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onEnd);
  });
}

function positivePid(value) {
  return Number.isSafeInteger(value) && value > 0;
}
