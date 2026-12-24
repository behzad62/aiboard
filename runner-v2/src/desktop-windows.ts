import { existsSync, readdirSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionHost } from "./execution-host.js";
import { createBoundedGitCommandExecutor } from "./git-preflight.js";
import type { RunnerInternalOwnedProcess } from "./runner-internal-process-kernel.js";
import { DesktopExecutionError, desktopRequestSchema, desktopResultSchema, type DesktopBackend, type DesktopExecutionControl, type DesktopRequest } from "./desktop-contracts.js";

const script = fileURLToPath(new URL("./desktop-windows.ps1", import.meta.url));
type DesktopEnvironment = Readonly<Record<string, string | undefined>>;
function windowsVariable(environment: DesktopEnvironment, name: string): string | undefined {
  return Object.entries(environment).find(([key]) => key.toUpperCase() === name)?.[1];
}
export function windowsDesktopPowerShell(environment: DesktopEnvironment): string {
  return join(windowsVariable(environment, "SYSTEMROOT") ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
export function windowsDesktopAvailable(environment: DesktopEnvironment = {}): boolean {
  return process.platform === "win32" && existsSync(script) && existsSync(windowsDesktopPowerShell(environment));
}
/** Classify only the fixed, bounded native helper messages; never expose input text. */
export function desktopFailure(reason: string | undefined): DesktopExecutionError {
  const message = reason ?? "Windows desktop operation failed; dispatched effects or clipboard recovery may be unknown.";
  const code = reason === undefined ? "desktop_execution_failed" : /foreground|focus changed|focused control changed|window or focus changed/i.test(message) ? "desktop_focus_lost"
    : /snapshot bounds|bounded window fully inside|capturable visible area|snapshot exceeds|window bounds changed/i.test(message) ? "desktop_capture_bounds"
    : /target window no longer matches|observed identity/i.test(message) ? "desktop_target_stale"
    : /authorization was withdrawn/i.test(message) ? "desktop_authorization_withdrawn"
    : /clipboard changed|clipboard sequence/i.test(message) ? "desktop_clipboard_changed"
    : /clipboard.*restor|clipboard recovery/i.test(message) ? "desktop_clipboard_recovery"
    : /submission|editable control|insertion could not be verified/i.test(message) ? "desktop_verification_failed"
    : /locked|inaccessible|interactive Windows session/i.test(message) ? "desktop_unavailable"
    : /Windows refused|Windows did not accept/i.test(message) ? "desktop_input_rejected"
    : "desktop_execution_failed";
  return new DesktopExecutionError(code, message);
}
export function isWindowsWindowId(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 0x7fffffffffffffffn;
}

/** Owned two-way protocol: permits are issued after the helper takes its desktop mutex.
 * Closing stdin denies further effects and allows clipboard cleanup before forced termination.
 */
async function recoverClipboard(host: ExecutionHost): Promise<"restored" | "no_journal" | "changed_externally"> {
  // A new, independently owned process; no caller payload or cancellation token.
  // The helper restores only an encrypted journal matching its unique clipboard marker.
  const environment = host.filteredEnvironmentSource();
  const run = createBoundedGitCommandExecutor({
    executionDeadlineMs: 15_000, terminationDeadlineMs: 15_000,
    environment, processKernel: host.internalProcesses, maxOutputBytes: 4096,
  });
  const result = await run(windowsDesktopPowerShell(environment), ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA",
    "-ExecutionPolicy", "Bypass", "-File", script, "-RecoverClipboard"]);
  const outcome = result.stdout.trim();
  if (result.exitCode !== 0 || (outcome !== "restored" && outcome !== "no_journal" && outcome !== "changed_externally"))
    throw new Error("Clipboard recovery is unresolved; its protected recovery record has been retained when available.");
  return outcome;
}

/** On restart, reconcile a prior encrypted lease if one exists; never replay input. */
export async function recoverWindowsDesktopClipboardOnStartup(host: ExecutionHost): Promise<void> {
  if (process.platform !== "win32") return;
  const environment = host.filteredEnvironmentSource();
  if (!windowsDesktopAvailable(environment)) return;
  const local = windowsVariable(environment, "LOCALAPPDATA");
  if (!local) return;
  const directory = join(local, "AIBoard", "DesktopRecovery");
  if (!existsSync(directory) || !readdirSync(directory).some((name) => /^session-\d+\.bin$/.test(name))) return;
  await recoverClipboard(host);
}

/** One bounded observation generation per backend (a remote principal's bound broker).
 * Tickets are random, one-use, in memory only, and expire even while waiting for owner approval.
 * The helper receives a provider fingerprint, not the externally supplied observation ticket.
 */
export function createWindowsDesktopBackend(host: ExecutionHost, now = Date.now): DesktopBackend {
  const observations = new Map<string, { fingerprint: string; windowId: string; processId: number; expiresAt: number }>();
  const observationLifetimeMs = 120_000;
  return {
    async execute(request: DesktopRequest, control: DesktopExecutionControl, signal?: AbortSignal) {
      if (process.platform !== "win32") throw new Error("Windows desktop backend is unavailable on this platform.");
      const input = desktopRequestSchema.parse(request);
      if ("target" in input && !isWindowsWindowId(input.target.windowId)) throw new Error("Invalid Windows window identity.");
      signal?.throwIfAborted();
      if (!control.authorize()) throw new Error("Desktop operation was not authorized.");
      const environment = host.filteredEnvironmentSource();
      if (!windowsDesktopAvailable(environment)) throw new Error("Windows desktop backend is unavailable on this platform.");
      const observedAt = now();
      let observation: { fingerprint: string; windowId: string; processId: number; expiresAt: number } | undefined;
      if ((input.operation === "click" || input.operation === "move" || input.operation === "scroll") && input.elementId !== undefined) {
        observation = observations.get(input.elementId);
        if (!observation || observation.expiresAt <= now() || observation.windowId !== input.target.windowId ||
          observation.processId !== input.target.processId) {
          control.stopped?.("no_effect");
          throw new DesktopExecutionError("desktop_observation_stale", "Accessibility observation is missing, expired, or belongs to another target; inspect again.");
        }
        // No reuse, including failed or cancelled attempts.
        observations.delete(input.elementId);
      }
      if (input.operation === "inspect" || input.operation === "snapshot") observations.clear();
      const fresh = () => observation === undefined || observation.expiresAt > now();
      const wireInput = observation ? { ...input, elementId: observation.fingerprint, elementExpiresAt: observation.expiresAt } : input;
      const payload = Buffer.from(JSON.stringify(wireInput), "utf8").toString("base64");
      const mutating = input.operation !== "windows_list" && input.operation !== "inspect" && input.operation !== "wait_for" && input.operation !== "snapshot" && input.operation !== "clipboard_get";
      let owned: RunnerInternalOwnedProcess | undefined;
      let effectPermitted = false, verified = false, inputClosed = false, ready = false;
      let pasteRecoveryAttempted = false, clipboardConfirmed = false;
      const recoverPaste = async () => {
        if ((input.operation !== "paste_text" && input.operation !== "clipboard_set") || !effectPermitted || pasteRecoveryAttempted) return undefined;
        pasteRecoveryAttempted = true;
        const recovery = await recoverClipboard(host);
        clipboardConfirmed = true;
        return recovery;
      };
      let outputBytes = 0, pending = Buffer.alloc(0), stderr = Buffer.alloc(0);
      let protocolError = false, resultLine: string | undefined;
      const requests: ("ready" | "effect")[] = [];
      const closeInput = async () => {
        if (!inputClosed && owned) {
          // A successful helper may already have exited before the close request.
          // The kernel's closeVerified independently proves terminal disposition.
          try { await owned.closeInput(); } catch { /* closeVerified will retry/fence */ }
          inputClosed = true;
        }
      };
      try {
        owned = await host.internalProcesses.launch({
          principalId: "desktop-" + randomUUID(), callId: "desktop-" + randomUUID(), runId: "runner-desktop",
          kind: "command", executable: windowsDesktopPowerShell(environment),
          arguments: ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-Governed"],
          workingDirectory: process.cwd(), environment: Object.fromEntries(
            Object.entries(environment).filter((item): item is [string, string] => item[1] !== undefined)),
          access: [],
        });
        owned.setOutputSink((metadata, chunk) => {
          outputBytes += chunk.byteLength;
          if (outputBytes > 1024 * 1024) { protocolError = true; return; }
          if (metadata.stream === "stderr") { stderr = Buffer.concat([stderr, chunk]); return; }
          pending = Buffer.concat([pending, chunk]);
          for (;;) {
            const end = pending.indexOf(10);
            if (end < 0) break;
            const line = pending.subarray(0, end).toString("utf8").replace(/\r$/, "");
            pending = pending.subarray(end + 1);
            if (line === "AIBOARD_READY" && !ready && requests.length === 0) requests.push("ready");
            else if (line === "AIBOARD_EFFECT" && ready && !resultLine && requests.length === 0) requests.push("effect");
            else if (line.startsWith("{") && ready && !resultLine && requests.length === 0) resultLine = line;
            else protocolError = true;
          }
        });
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          if (signal?.aborted || protocolError || !fresh() || !control.authorize()) {
            await closeInput();
            break;
          }
          const next = requests.shift();
          if (next) {
            if (signal?.aborted || !fresh() || !control.authorize()) { await closeInput(); break; }
            if (next === "ready") {
              ready = true;
              await owned.write(Buffer.from(payload + "\n"), 1_000);
            } else {
              effectPermitted ||= mutating;
              await owned.write(Buffer.from("ALLOW\n"), 1_000);
            }
          }
          if ((await owned.reconcile()).state === "exited") break;
          await delay(20);
        }
        await closeInput();
        const disposition = await owned.closeVerified({ shutdownTimeoutMs: 5_000, terminationTimeoutMs: 15_000 });
        verified = true;
        if (signal?.aborted || protocolError || disposition.exitCode !== 0 || !resultLine) await recoverPaste();
        signal?.throwIfAborted();
        if (protocolError || disposition.exitCode !== 0 || !resultLine) {
          const reason = stderr.toString("utf8").match(/^AIBOARD_DESKTOP: ([^\r\n]{1,256})$/m)?.[1];
          throw desktopFailure(reason);
        }
        const parsed = desktopResultSchema.parse(JSON.parse(resultLine));
        if (parsed.operation !== input.operation) throw new Error("Unexpected desktop operation result.");
        if (parsed.operation === "paste_text" && parsed.clipboard === "restore_failed") {
          const recovered = await recoverPaste();
          if (recovered === "restored") return { ...parsed, clipboard: "restored" };
          throw new DesktopExecutionError("desktop_clipboard_recovery", "Paste was dispatched but clipboard restoration could not be confirmed.");
        }
        if (parsed.operation === "paste_text" || parsed.operation === "clipboard_set") clipboardConfirmed = true;
        if ((parsed.operation === "inspect" || parsed.operation === "snapshot") && (input.operation === "inspect" || input.operation === "snapshot")) {
          observations.clear();
          const expiresAt = observedAt + observationLifetimeMs;
          // Duplicate provider fingerprints are ambiguous, never publish a usable ticket.
          const counts = new Map<string, number>();
          for (const element of parsed.elements) if (element.elementId) {
            counts.set(element.elementId, (counts.get(element.elementId) ?? 0) + 1);
          }
          const elements = parsed.elements.map((element) => {
            const fingerprint = element.elementId;
            if (!fingerprint || counts.get(fingerprint) !== 1 || expiresAt <= now()) return { ...element, elementId: null };
            const ticket = fingerprint.split(":")[0] + ":" + randomBytes(32).toString("hex");
            observations.set(ticket, { fingerprint, windowId: input.target.windowId, processId: input.target.processId, expiresAt });
            return { ...element, elementId: ticket };
          });
          return { ...parsed, elements };
        }
        return parsed;
      } finally {
        if (owned && !verified) {
          try {
            await closeInput();
            await owned.closeVerified({ shutdownTimeoutMs: 5_000, terminationTimeoutMs: 15_000 });
            verified = true;
          } catch { /* No verified stop evidence on failed cleanup. */ }
        }
        if (verified) {
          if ((input.operation === "paste_text" || input.operation === "clipboard_set") && effectPermitted && !clipboardConfirmed && !pasteRecoveryAttempted) {
            await recoverPaste();
          }
          // A failed or unresolved recovery must not become verified cancellation evidence.
          if ((input.operation !== "paste_text" && input.operation !== "clipboard_set") || !effectPermitted || clipboardConfirmed) {
            control.stopped?.(effectPermitted ? "effect_outcome_unknown" : "no_effect");
          }
        }
      }
    },
  };
}
