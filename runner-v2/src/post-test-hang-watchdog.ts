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
 * Optional opt-in idle silence threshold (never enabled by default in evidence-tools.ts).
 * Callers must explicitly pass `postTestIdleHangMs` only for trusted commands where prolonged
 * post-activity silence is provably a hang; ordinary silent tests within their declared timeout
 * run without activity-only termination.
 */
export const DEFAULT_POST_TEST_IDLE_HANG_MS = 180_000;

/**
 * Conservatively detects direct single-invocation JS/TS test runner commands where a
 * top-level completion summary definitively proves test execution finished before exit.
 * Deliberately excludes `npm run ...` / `npm test` and shell wrappers because they may
 * chain multiple sequential test suites where an earlier suite's summary is not final exit.
 */
export function isLikelyTestRunnerCommand(
  executable: string,
  args: readonly string[],
): boolean {
  const exe = executable.replace(/^.*[\\/]/, "").toLowerCase();
  const isWatch = args.some((a) => a === "--watch" || a === "-w");
  if (isWatch) return false;
  if (exe === "vitest" || exe === "vitest.cmd" || exe === "jest" || exe === "jest.cmd" || exe === "mocha" || exe === "mocha.cmd") {
    return true;
  }
  if (exe === "node" || exe === "node.exe") {
    if (args.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) return false;
    return args.includes("--test");
  }
  if (exe === "tsx" || exe === "tsx.cmd") {
    return args.includes("--test");
  }
  if (exe === "npx" || exe === "npx.cmd") {
    // Skip leading npx flags (--no, -y, --yes, --) to inspect the actual invoked tool.
    let idx = 0;
    while (idx < args.length && (args[idx] === "--no" || args[idx] === "-y" || args[idx] === "--yes" || args[idx] === "--")) {
      idx += 1;
    }
    const sub = (args[idx] ?? "").toLowerCase();
    const rest = args.slice(idx + 1);
    if (sub === "tsx") return rest.includes("--test");
    if (sub === "vitest" || sub === "jest" || sub === "mocha") return true;
    return false;
  }
  return false;
}

const SPEC_TESTS_HEADER_RE = /^[ℹi]\s+tests\s+\d+$/;
const TAP_TESTS_HEADER_RE = /^#\s+tests\s+\d+$/;
const VITEST_TESTS_HEADER_RE = /^\s{0,4}(?:Test Files|Tests)\s+\d+/;
const SPEC_SUMMARY_CONTINUATION_RE = /^(?:[ℹi#]\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|[✖×]\s+|test at\s+|\s+)/;

const COMPLETION_MARKER_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly re: RegExp;
  readonly requires?: "spec_tests" | "tap_tests" | "vitest_tests";
}> = [
  // Node.js `node --test` default spec reporter top-level final summary line (unindented, requires preceding `ℹ tests N`)
  { label: "node:test spec duration_ms", re: /^[ℹi]\s+duration_ms\s+\d+(?:\.\d+)?$/, requires: "spec_tests" },
  // Node.js `node --test` TAP reporter top-level final summary line (unindented, requires preceding `# tests N`)
  { label: "node:test TAP duration_ms", re: /^#\s+duration_ms\s+\d+(?:\.\d+)?$/, requires: "tap_tests" },
  // Vitest final summary line (requires preceding Vitest `Test Files` / `Tests` summary header)
  { label: "vitest Duration summary", re: /^\s{0,4}Duration\s+\d+(?:\.\d+)?m?s\b/, requires: "vitest_tests" },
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
  let sawTopLevelSpecTests = false;
  let sawTopLevelTapTests = false;
  let sawVitestTestsHeader = false;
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
    if (SPEC_TESTS_HEADER_RE.test(cleanNoTrailing)) {
      sawTopLevelSpecTests = true;
      return;
    }
    if (TAP_TESTS_HEADER_RE.test(cleanNoTrailing)) {
      sawTopLevelTapTests = true;
      return;
    }
    if (VITEST_TESTS_HEADER_RE.test(cleanNoTrailing)) {
      sawVitestTestsHeader = true;
      return;
    }
    for (const candidate of COMPLETION_MARKER_PATTERNS) {
      if (candidate.requires === "spec_tests" && !sawTopLevelSpecTests) continue;
      if (candidate.requires === "tap_tests" && !sawTopLevelTapTests) continue;
      if (candidate.requires === "vitest_tests" && !sawVitestTestsHeader) continue;
      if (candidate.re.test(cleanNoTrailing)) {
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
        sawTopLevelSpecTests = false;
        sawTopLevelTapTests = false;
        sawVitestTestsHeader = false;
        return;
      }
    }
    // Finding 3: any subsequent top-level non-summary / non-failure-detail output after a
    // completion marker proves the process moved on to another phase/suite, so unlatch immediately.
    if (matchedSummaryMarker && !SPEC_SUMMARY_CONTINUATION_RE.test(cleanNoTrailing)) {
      matchedSummaryMarker = undefined;
      summaryMarkerAtMs = undefined;
      sawTopLevelSpecTests = false;
      sawTopLevelTapTests = false;
      sawVitestTestsHeader = false;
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
