/**
 * Fail-closed post-test hang watchdog (P0-3).
 *
 * Watches live test-runner stdout/stderr for a recognized test-suite completion
 * summary (e.g., Node's `node --test` `ℹ duration_ms ...` / TAP `# duration_ms ...`,
 * Vitest/Jest/Mocha final summary), then arms a quiescence timer. Any further
 * output resets the timer so multi-file suites or trailing failure stacks finish
 * naturally. If zero new bytes arrive for `graceMs` while the process still has
 * not exited (e.g. a leaked timer, socket, lock, or child handle keeping Node's
 * event loop alive), it invokes `onHang` so the caller aborts through the
 * managed process host's standard fail-closed cancellation + cleanup proof path.
 *
 * NEVER converts a hung process into a passing exit.
 */

export interface PostTestHangDiagnosis {
  readonly detected: true;
  readonly kind: "post_summary" | "post_activity_idle";
  readonly marker: string;
  readonly graceMs: number;
  readonly elapsedAfterMarkerMs: number;
}

export const DEFAULT_POST_TEST_HANG_GRACE_MS = 15_000;
/**
 * Idle silence threshold after observing at least one individual test result line
 * (e.g. when a `node --test` child worker leaks a handle and never emits `ℹ duration_ms`).
 * Kept at 3 minutes by default so slow legitimate tests (~70s) never trip it while
 * 20-minute leaked-handle hangs fail closed rapidly.
 */
export const DEFAULT_POST_TEST_IDLE_HANG_MS = 180_000;

const TEST_RUNNER_ARG_PATTERNS = [
  /^--test$/,
  /^--test-concurrency/,
  /^--test-name-pattern/,
  /^test(?::|$)/,
  /^vitest$/,
  /^jest$/,
  /^mocha$/,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
];

/**
 * Conservatively detects whether an evidence command invokes a JS/TS test runner
 * where post-completion event-loop hangs can occur.
 */
export function isLikelyTestRunnerCommand(
  executable: string,
  args: readonly string[],
): boolean {
  const exe = executable.replace(/^.*[\\/]/, "").toLowerCase();
  if (exe === "vitest" || exe === "jest" || exe === "mocha") return true;
  if (
    exe === "node" ||
    exe === "node.exe" ||
    exe === "npx" ||
    exe === "npx.cmd" ||
    exe === "npm" ||
    exe === "npm.cmd" ||
    exe === "tsx" ||
    exe === "tsx.cmd"
  ) {
    return args.some((arg) => TEST_RUNNER_ARG_PATTERNS.some((re) => re.test(arg)));
  }
  return false;
}

const COMPLETION_MARKER_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp; readonly allowIndent?: boolean }> = [
  // Node.js `node --test` default spec reporter top-level final summary line (unindented)
  { label: "node:test spec duration_ms", re: /^[ℹi]\s+duration_ms\s+\d+(?:\.\d+)?$/ },
  // Node.js `node --test` TAP reporter top-level final summary line (unindented; ignores indented subtest `    # duration_ms`)
  { label: "node:test TAP duration_ms", re: /^#\s+duration_ms\s+\d+(?:\.\d+)?$/ },
  // Vitest final summary line (Vitest prints 1-2 leading spaces before `Duration`)
  { label: "vitest Duration summary", re: /^\s{0,4}Duration\s+\d+(?:\.\d+)?m?s\b/, allowIndent: true },
  // Jest final summary line (unindented)
  { label: "jest Ran all test suites", re: /^Ran all test suites(?:\s|\.)/ },
];

const TEST_ACTIVITY_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  // Node.js `node --test` spec reporter individual test line (`✔ name (12ms)` / `✖ name (12ms)`)
  { label: "node:test spec case", re: /^[✔✖✓×]\s+.+\(\d+(?:\.\d+)?m?s\)$/ },
  // TAP individual test case line (`ok 1 - ...` / `not ok 2 - ...`)
  { label: "TAP test case", re: /^(?:not\s+)?ok\s+\d+\b/ },
  // Vitest / Jest file result line
  { label: "test suite result", re: /^(?:PASS|FAIL)\s+\S+/ },
];

const MAX_LINE_BUFFER_CHARS = 4096;

export interface PostTestHangWatchdog {
  observe(chunk: string, stream?: "stdout" | "stderr"): void;
  dispose(): void;
  readonly triggered: boolean;
  diagnosis(): PostTestHangDiagnosis | undefined;
}

export function createPostTestHangWatchdog(input: {
  readonly graceMs: number;
  readonly idleGraceMs?: number;
  readonly onHang: (diagnosis: PostTestHangDiagnosis) => void;
  readonly now?: () => number;
}): PostTestHangWatchdog {
  const graceMs = Math.max(50, Math.floor(input.graceMs));
  const idleGraceMs =
    typeof input.idleGraceMs === "number" && Number.isFinite(input.idleGraceMs) && input.idleGraceMs > 0
      ? Math.max(50, Math.floor(input.idleGraceMs))
      : undefined;
  const now = input.now ?? (() => Date.now());
  const lineBuffers: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  const overflowedLines: Record<"stdout" | "stderr", boolean> = { stdout: false, stderr: false };
  let matchedSummaryMarker: string | undefined;
  let summaryMarkerAtMs: number | undefined;
  let lastActivityMarker: string | undefined;
  let lastOutputAtMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let triggeredDiagnosis: PostTestHangDiagnosis | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = () => {
    if (disposed || triggeredDiagnosis) return;
    clearTimer();
    const kind: PostTestHangDiagnosis["kind"] | undefined = matchedSummaryMarker
      ? "post_summary"
      : lastActivityMarker && idleGraceMs !== undefined
        ? "post_activity_idle"
        : undefined;
    if (!kind) return;
    const activeGraceMs = kind === "post_summary" ? graceMs : idleGraceMs!;
    const activeMarker = kind === "post_summary" ? matchedSummaryMarker! : lastActivityMarker!;
    const activeSinceMs = (kind === "post_summary" ? summaryMarkerAtMs : lastOutputAtMs) ?? now();
    timer = setTimeout(() => {
      if (disposed || triggeredDiagnosis) return;
      triggeredDiagnosis = Object.freeze({
        detected: true,
        kind,
        marker: activeMarker,
        graceMs: activeGraceMs,
        elapsedAfterMarkerMs: Math.max(activeGraceMs, now() - activeSinceMs),
      });
      input.onHang(triggeredDiagnosis);
    }, activeGraceMs);
    timer.unref?.();
  };

  const inspectLine = (rawLine: string) => {
    // Strip ANSI escape sequences and trailing whitespace ONLY so leading indentation stays visible.
    const cleanNoTrailing = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+$/u, "");
    if (!cleanNoTrailing.trim()) return;
    for (const candidate of COMPLETION_MARKER_PATTERNS) {
      const target = candidate.allowIndent ? cleanNoTrailing : cleanNoTrailing;
      if (candidate.re.test(target)) {
        matchedSummaryMarker = `${candidate.label} (${cleanNoTrailing.trim().slice(0, 80)})`;
        summaryMarkerAtMs = now();
        return;
      }
    }
    const trimmed = cleanNoTrailing.trim();
    for (const candidate of TEST_ACTIVITY_PATTERNS) {
      if (candidate.re.test(trimmed)) {
        lastActivityMarker = `${candidate.label} (${trimmed.slice(0, 80)})`;
        // Subsequent test execution proves an earlier summary line was from a sub-suite, not final exit.
        matchedSummaryMarker = undefined;
        summaryMarkerAtMs = undefined;
        return;
      }
    }
  };

  return {
    observe(chunk: string, stream: "stdout" | "stderr" = "stdout"): void {
      if (disposed || triggeredDiagnosis || !chunk) return;
      // Any new output resets the quiescence window.
      clearTimer();
      lastOutputAtMs = now();
      let start = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk.charCodeAt(i) === 10 /* \n */) {
          if (!overflowedLines[stream]) {
            const segment = chunk.slice(start, i);
            const fullLine = lineBuffers[stream] + segment;
            if (fullLine.length <= MAX_LINE_BUFFER_CHARS) {
              inspectLine(fullLine);
            }
          }
          lineBuffers[stream] = "";
          overflowedLines[stream] = false;
          start = i + 1;
        }
      }
      if (start < chunk.length && !overflowedLines[stream]) {
        const tail = chunk.slice(start);
        if (lineBuffers[stream].length + tail.length > MAX_LINE_BUFFER_CHARS) {
          lineBuffers[stream] = "";
          overflowedLines[stream] = true;
        } else {
          lineBuffers[stream] += tail;
          if (lineBuffers[stream].trim()) inspectLine(lineBuffers[stream]);
        }
      }
      armTimer();
    },
    dispose(): void {
      disposed = true;
      lineBuffers.stdout = "";
      lineBuffers.stderr = "";
      overflowedLines.stdout = false;
      overflowedLines.stderr = false;
      clearTimer();
    },
    get triggered(): boolean {
      return triggeredDiagnosis !== undefined;
    },
    diagnosis(): PostTestHangDiagnosis | undefined {
      return triggeredDiagnosis;
    },
  };
}
