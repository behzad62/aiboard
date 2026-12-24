import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopExecutionError, desktopRequestSchema, desktopResultSchema,
  type DesktopBackend, type DesktopExecutionControl, type ParsedDesktopRequest } from "./desktop-contracts.js";
import { isDesktopRead } from "./desktop-tools.js";
import type { ExecutionHost } from "./execution-host.js";
import type { RunnerInternalOwnedProcess } from "./runner-internal-process-kernel.js";

const executable = "/usr/bin/python3";
const script = fileURLToPath(new URL("./desktop-linux.py", import.meta.url));
const desktopVariables = ["DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE", "XDG_SESSION_ID",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "AT_SPI_BUS_ADDRESS", "HOME"] as const;
const desktopTails = new WeakMap<ExecutionHost, Promise<void>>();
const unsettledHelpers = new WeakMap<ExecutionHost, RunnerInternalOwnedProcess>();
const closeOptions = { shutdownTimeoutMs: 5_000, terminationTimeoutMs: 15_000 };
const maxScreenshotBytes = Math.ceil(20 * 1024 * 1024 / 3) * 4 + 4096;

export function linuxDesktopConfigured(environment: Readonly<Record<string, string | undefined>>): boolean {
  return process.platform === "linux" && environment.XDG_SESSION_TYPE === "x11" &&
    !environment.WAYLAND_DISPLAY && /^:[0-9]+(?:\.0)?$/.test(environment.DISPLAY ?? "") &&
    /^unix:(?:path|abstract)=/.test(environment.DBUS_SESSION_BUS_ADDRESS ?? "") && existsSync(executable) && existsSync(script);
}

export function isLinuxWindowId(value: string): boolean {
  return /^x11:[1-9a-f][0-9a-f]{0,7}:[1-9][0-9]{0,19}$/.test(value);
}

const failures: Record<string, string> = {
  desktop_unavailable: "An unlocked, supported local X11 desktop is required.",
  desktop_target_stale: "The observed X11 window no longer matches the target.",
  desktop_focus_lost: "The target or focused control changed. Observe the desktop again.",
  desktop_capture_bounds: "The requested area is outside the bounded desktop capture area.",
  desktop_observation_stale: "The accessibility observation is missing, expired, or ambiguous. Inspect again.",
  desktop_input_rejected: "The X11 desktop refused this input or its destination could not be confirmed.",
  desktop_verification_failed: "The focused control could not verify insertion or safe submission.",
  desktop_clipboard_changed: "Clipboard content or ownership changed. Read it again.",
  desktop_clipboard_recovery: "The desktop clipboard manager did not confirm the replacement.",
  desktop_authorization_withdrawn: "Desktop authorization was withdrawn.",
};

function linuxFailure(code?: string): DesktopExecutionError {
  return code && Object.hasOwn(failures, code) ? new DesktopExecutionError(code, failures[code]!) :
    new DesktopExecutionError("desktop_execution_failed", "Linux desktop operation failed. Check the desktop session before retrying.");
}

/** Serializes access to one desktop while retaining any helper whose stop could not be proved. */
export async function runLinuxDesktopHelper<T extends { operation: string }>(
  host: ExecutionHost, input: T, control: DesktopExecutionControl,
  signal?: AbortSignal, mutating = false, fresh = () => true,
): Promise<unknown> {
  const previous = desktopTails.get(host) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => turn);
  desktopTails.set(host, tail);

  let cancel!: (reason: unknown) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { cancel = reject; });
  const abort = () => cancel(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    try {
      signal?.throwIfAborted();
      await Promise.race([previous, cancellation]);
      signal?.throwIfAborted();
      const unsettled = unsettledHelpers.get(host);
      if (unsettled) {
        await unsettled.closeVerified(closeOptions);
        unsettledHelpers.delete(host);
      }
    } catch (error) {
      control.stopped?.("no_effect");
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    return await runOwnedHelper(host, input, control, signal, mutating, fresh);
  } finally {
    release();
    void tail.then(() => { if (desktopTails.get(host) === tail) desktopTails.delete(host); });
  }
}

/** The fixed helper receives data on stdin only. It asks again at each input boundary. */
async function runOwnedHelper(
  host: ExecutionHost, input: { operation: string }, control: DesktopExecutionControl,
  signal: AbortSignal | undefined, mutating: boolean, fresh: () => boolean,
): Promise<unknown> {
  const ambient = host.filteredEnvironmentSource();
  const mayContinue = () => !signal?.aborted && fresh() && control.authorize();
  signal?.throwIfAborted();
  const configured = linuxDesktopConfigured(ambient);
  if (!configured || !mayContinue()) {
    control.stopped?.("no_effect");
    throw linuxFailure(!configured ? "desktop_unavailable" : "desktop_authorization_withdrawn");
  }
  const environment = Object.fromEntries(desktopVariables.flatMap(name =>
    ambient[name] === undefined ? [] : [[name, ambient[name]]]));
  Object.assign(environment, { GDK_BACKEND: "x11", GDK_SCALE: "1", GDK_DPI_SCALE: "1", NO_AT_BRIDGE: "1" });

  let child: RunnerInternalOwnedProcess | undefined;
  let closed = false, verified = false, permitted = false;
  let ready = false, invalid = false, outputBytes = 0;
  const fragments: Buffer[] = [], errors: Buffer[] = [];
  let answer: string | undefined;
  let pending: "ready" | "permit" | undefined;
  const limit = input.operation === "capture" ? maxScreenshotBytes : 1024 * 1024;
  const closeInput = async () => {
    if (!child || closed) return;
    closed = true;
    try { await child.closeInput(); } catch { /* closeVerified proves termination. */ }
  };
  try {
    child = await host.internalProcesses.launch({
      principalId: "desktop-" + randomUUID(), callId: "desktop-" + randomUUID(), runId: "runner-desktop",
      kind: "command", executable, arguments: ["-IB", script], workingDirectory: dirname(script), environment, access: [],
    });
    child.setOutputSink((metadata, chunk) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > limit) { invalid = true; return; }
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (metadata.stream === "stderr") { errors.push(Buffer.from(bytes)); return; }
      let start = 0;
      for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, start)) {
        const tail = bytes.subarray(start, newline);
        const line = fragments.length ? Buffer.concat([...fragments, tail]).toString("utf8") : tail.toString("utf8");
        fragments.length = 0;
        start = newline + 1;
        if (!pending && !ready && line === "AIBOARD_READY") pending = "ready";
        else if (!pending && ready && !answer && line === "AIBOARD_EFFECT") pending = "permit";
        else if (!pending && ready && !answer && line.startsWith("{")) answer = line;
        else invalid = true;
      }
      if (start < bytes.length) fragments.push(Buffer.from(bytes.subarray(start)));
    });
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline && !invalid && mayContinue()) {
      const next = pending;
      pending = undefined;
      if (next === "ready") {
        ready = true;
        await child.write(Buffer.from(JSON.stringify(input) + "\n"), 1_000);
      } else if (next === "permit") {
        permitted ||= mutating;
        await child.write(Buffer.from("ALLOW\n"), 1_000);
      }
      if ((await child.reconcile()).state === "exited") break;
      await delay(20);
    }
    await closeInput();
    const disposition = await child.closeVerified(closeOptions);
    verified = true;
    signal?.throwIfAborted();
    if (!fresh()) throw linuxFailure("desktop_observation_stale");
    if (!control.authorize()) throw linuxFailure("desktop_authorization_withdrawn");
    if (invalid || disposition.exitCode !== 0 || !answer || fragments.length) {
      throw linuxFailure(Buffer.concat(errors).toString("utf8").match(/^AIBOARD_DESKTOP: (desktop_[a-z_]+)$/m)?.[1]);
    }
    return JSON.parse(answer);
  } finally {
    if (child && !verified) {
      try {
        await closeInput();
        await child.closeVerified(closeOptions);
        verified = true;
      } catch { /* No stop evidence without verified cleanup. */ }
    }
    if (verified) control.stopped?.(permitted ? "effect_outcome_unknown" : "no_effect");
    else if (child) unsettledHelpers.set(host, child);
  }
}

export async function probeLinuxDesktop(host: ExecutionHost, signal?: AbortSignal): Promise<boolean> {
  if (!linuxDesktopConfigured(host.filteredEnvironmentSource())) return false;
  try {
    const result = await runLinuxDesktopHelper(host, { operation: "probe" }, { authorize: () => true }, signal);
    return (result as { available?: unknown }).available === true;
  } catch { return false; }
}

type Target = Extract<ParsedDesktopRequest, { target: object }>["target"];

export function createLinuxDesktopBackend(host: ExecutionHost, now = Date.now): DesktopBackend {
  type Observation = { fingerprint: string; target: Target; expiresAt: number };
  const observations = new Map<string, Observation>();
  // Keep one recent clipboard generation per conversation. The wire value never contains clipboard text.
  let clipboardVersion: { sequence: number; version: string } | undefined;
  let observationGeneration = 0;
  return {
    async execute(request, control, signal) {
      const input = desktopRequestSchema.parse(request);
      const refused = (code: string): never => {
        control.stopped?.("no_effect");
        throw linuxFailure(code);
      };
      if ("target" in input && !isLinuxWindowId(input.target.windowId)) refused("desktop_target_stale");

      const observedAt = now();
      let wire: ParsedDesktopRequest | (Extract<ParsedDesktopRequest, { operation: "clipboard_set" }> & { expectedVersion: string }) = input;
      let fresh = () => true;
      const inspect = input.operation === "inspect" || input.operation === "snapshot";
      const generation = inspect ? ++observationGeneration : observationGeneration;
      if (inspect) observations.clear();
      if ("elementId" in input && input.elementId !== undefined) {
        const observation = observations.get(input.elementId);
        observations.delete(input.elementId);
        if (!observation || observation.target.windowId !== input.target.windowId ||
          observation.target.processId !== input.target.processId || observation.expiresAt <= now()) {
          return refused("desktop_observation_stale");
        }
        fresh = () => observation.expiresAt > now() && generation === observationGeneration;
        wire = { ...input, elementId: observation.fingerprint };
      }
      if (input.operation === "clipboard_set") {
        if (!clipboardVersion || clipboardVersion.sequence !== input.expectedSequence) return refused("desktop_clipboard_changed");
        wire = { ...input, expectedVersion: clipboardVersion.version };
        clipboardVersion = undefined;
      }
      const result = await runLinuxDesktopHelper(host, wire, control, signal, !isDesktopRead(input.operation), fresh);
      if (input.operation === "clipboard_get" || input.operation === "clipboard_set") {
        const { version, ...data } = result as Record<string, unknown>;
        if (typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version)) throw linuxFailure();
        const sequence = randomBytes(4).readUInt32LE();
        const parsed = desktopResultSchema.parse({ ...data, sequence });
        if (parsed.operation !== input.operation) throw linuxFailure();
        clipboardVersion = { sequence, version };
        return parsed;
      }
      const parsed = desktopResultSchema.parse(result);
      if (parsed.operation !== input.operation) throw linuxFailure();
      if (inspect && (parsed.operation === "inspect" || parsed.operation === "snapshot")) {
        const counts = new Map<string, number>();
        for (const element of parsed.elements) {
          if (element.elementId) counts.set(element.elementId, (counts.get(element.elementId) ?? 0) + 1);
        }
        const expiresAt = observedAt + 120_000;
        return { ...parsed, elements: parsed.elements.map(element => {
          const fingerprint = element.elementId;
          if (!fingerprint || counts.get(fingerprint) !== 1 || generation !== observationGeneration || expiresAt <= now()) {
            return { ...element, elementId: null };
          }
          const ticket = fingerprint.split(":")[0] + ":" + randomBytes(32).toString("hex");
          observations.set(ticket, { fingerprint, target: input.target, expiresAt });
          return { ...element, elementId: ticket };
        }) };
      }
      return parsed;
    },
  };
}
