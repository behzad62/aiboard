export type ProviderFailureKind =
  | "usage_limit"
  | "rate_limit"
  | "authentication"
  | "provider_unavailable"
  | "transient"
  | "invalid_request"
  | "cancelled";

export interface ProviderFailure {
  kind: ProviderFailureKind;
  message: string;
  retryAfterMs?: number;
}

export interface ProviderErrorDetails {
  status?: number;
  code?: string;
  message?: string;
  retryAfterMs?: number;
  name?: string;
}

export interface ProviderHealthState {
  providerId: string;
  status: "healthy" | "cooldown";
  consecutiveFailures: number;
  updatedAt: number;
  failureKind?: ProviderFailureKind;
  failureMessage?: string;
  cooldownUntil?: number;
}

export interface ProviderHealthRegistryOptions {
  clock?: () => number;
  initial?: readonly ProviderHealthState[];
  transientFailureThreshold?: number;
}

const DEFAULT_COOLDOWN_MS: Partial<Record<ProviderFailureKind, number>> = {
  usage_limit: 60 * 60 * 1_000,
  rate_limit: 60 * 1_000,
  authentication: 24 * 60 * 60 * 1_000,
  provider_unavailable: 5 * 60 * 1_000,
  transient: 30 * 1_000,
};

// Progressive backoff for repeated provider_unavailable failures that did not carry an explicit
// Retry-After or permanent-model-refusal duration: recover quickly (5 min) from transient routing
// or capacity blips, while stepping back to 15 min / 30 min if the outage persists.
const PROVIDER_UNAVAILABLE_BACKOFF_MS = [
  5 * 60 * 1_000,
  15 * 60 * 1_000,
  30 * 60 * 1_000,
] as const;

export function classifyProviderFailure(error: unknown): ProviderFailure {
  const details = normalizeError(error);
  const code = details.code?.toLowerCase() ?? "";
  const message = details.message || "Provider request failed.";
  // Google Gemini wraps Tier 1 per-minute TPM/RPM 429s in a generic "You exceeded your current quota"
  // boilerplate. Keep short-window per-minute/per-second 429s as rate_limit (unless the error names
  // an explicit billing/usage-limit code, limit: 0, a daily/weekly/monthly quota, or exhausted funds).
  const hasExplicitUsageLimitCode = /usage[_ -]?limit|insufficient[_ -]?quota/.test(code);
  const isShortWindowRateLimit =
    details.status === 429 &&
    !hasExplicitUsageLimitCode &&
    /\b(?:per[-_ ]?(?:minute|second)|(?:tokens|requests)\s+per\s+(?:minute|second)|tpm|rpm)\b/i.test(
      message
    ) &&
    !/\b(?:limit\s*:\s*0|per[-_ ]?(?:day|week|month)|daily|weekly|monthly|no credits remaining|credits (?:are )?depleted|prepayment credits|insufficient (?:credits|balance|funds)|credits? balance|requires more credits|can only afford \d+)\b/i.test(
      message
    );
  let kind: ProviderFailureKind;
  if (details.name === "AbortError" || code === "aborted" || code === "cancelled") {
    kind = "cancelled";
  } else if (details.status === 401 || details.status === 403) {
    kind = "authentication";
  } else if (isShortWindowRateLimit) {
    kind = "rate_limit";
  } else if (
    /usage[_ -]?limit|insufficient[_ -]?quota|quota[_ -]?exceeded/.test(code) ||
    /usage limit(?: has been)? (?:reached|exceeded)|quota (?:has been )?(?:reached|exceeded)|(?:reached|exceeded|hit)\b[^.\n]{0,80}\b(?:usage|quota)\s+limit/i.test(
      message
    ) ||
    /no credits remaining|credits (?:are )?depleted|insufficient (?:credits|balance|funds)|credits? balance is too low/i.test(
      message
    ) ||
    // OpenRouter's key-limit refusal (HTTP 402): the key cannot cover the model's maximum output, so
    // the provider cools down and reviewer selection moves on instead of retrying into the same wall.
    details.status === 402 || /requires more credits|can only afford \d+/i.test(message) ||
    (details.status === 429 && /quota|insufficient/.test(code))
  ) {
    kind = "usage_limit";
  } else if (details.status === 429) {
    kind = "rate_limit";
  } else if (details.status !== undefined && details.status >= 500) {
    kind = "provider_unavailable";
  } else if (
    details.status !== undefined &&
    details.status >= 400 &&
    (
      /model[_ -]?not[_ -]?found|model[_ -]?unavailable|unsupported[_ -]?model/i.test(code) ||
      /no model endpoints available|no endpoints found|model (?:is )?(?:not available|not supported|not found|unavailable)|does not exist or you do not have access/i.test(
        message
      )
    )
  ) {
    // Provider-side model/endpoint unavailability (e.g. GitHub Copilot / OpenRouter returning 400/404
    // "no model endpoints available given user constraints"): cool down this provider and fail over
    // to another configured runtime instead of killing the worker attempt with invalid_request.
    kind = "provider_unavailable";
  } else if (details.status !== undefined && details.status >= 400) {
    kind = "invalid_request";
  } else {
    kind = "transient";
  }
  const messageRetryAfterMs =
    kind === "rate_limit" && details.retryAfterMs === undefined
      ? parseMessageRetryAfterMs(message)
      : undefined;
  // A key's monthly spend limit or depleted credit balance does not refill within the hour-long
  // usage-limit cooldown; every expiry re-tried the empty account and forced another failover.
  const depletedOrMonthlyLimit =
    kind === "usage_limit" &&
    details.retryAfterMs === undefined &&
    /monthly limit|requires more credits|can only afford \d+|credits (?:are )?depleted|no credits remaining|insufficient (?:credits|balance|funds)|credits? balance is too low/i.test(
      message
    );
  // Distinguish permanent/config-level model refusals (model not found / unsupported / no access ->
  // 1 hour cooldown) from transient routing/capacity blips like "no model endpoints available"
  // (falls through to provider_unavailable's 5m -> 15m -> 30m backoff so healthy models return fast).
  const permanentModelUnavailable =
    kind === "provider_unavailable" &&
    details.retryAfterMs === undefined &&
    details.status !== undefined &&
    details.status >= 400 &&
    details.status < 500 &&
    (
      /model[_ -]?not[_ -]?found|unsupported[_ -]?model/i.test(code) ||
      /model (?:is )?(?:not supported|not found)|does not exist or you do not have access/i.test(
        message
      )
    );
  return {
    kind,
    message,
    ...(details.retryAfterMs !== undefined
      ? { retryAfterMs: details.retryAfterMs }
      : messageRetryAfterMs !== undefined
        ? { retryAfterMs: messageRetryAfterMs }
        : depletedOrMonthlyLimit
          ? { retryAfterMs: 24 * 60 * 60 * 1_000 }
          : permanentModelUnavailable
            ? { retryAfterMs: 60 * 60 * 1_000 }
            : {}),
  };
}

const MAX_PARSED_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000;

function parseMessageRetryAfterMs(message: string): number | undefined {
  const match = /\b(?:please\s+)?retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)\b/i.exec(
    message
  );
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2]!.toLowerCase();
  const multiplier =
    unit.startsWith("ms") || unit.startsWith("millisecond")
      ? 1
      : unit.startsWith("m")
        ? 60_000
        : 1_000;
  const ms = Math.ceil(amount * multiplier);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_PARSED_RETRY_AFTER_MS) {
    return undefined;
  }
  return ms;
}

export class ProviderHealthRegistry {
  private readonly states = new Map<string, ProviderHealthState>();
  private readonly clock: () => number;
  private readonly transientFailureThreshold: number;

  constructor(options: ProviderHealthRegistryOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.transientFailureThreshold = options.transientFailureThreshold ?? 2;
    if (
      !Number.isSafeInteger(this.transientFailureThreshold) ||
      this.transientFailureThreshold < 1
    ) {
      throw new Error("transientFailureThreshold must be a positive integer.");
    }
    for (const state of options.initial ?? []) {
      if (!state.providerId) throw new Error("Provider health requires providerId.");
      this.states.set(state.providerId, cloneState(state));
    }
  }

  recordFailure(
    providerId: string,
    failure: ProviderFailure
  ): ProviderHealthState {
    if (!providerId) throw new Error("providerId is required.");
    if (!failure.message.trim()) throw new Error("Provider failure message is required.");
    if (
      failure.retryAfterMs !== undefined &&
      (!Number.isSafeInteger(failure.retryAfterMs) || failure.retryAfterMs < 0)
    ) {
      throw new Error("retryAfterMs must be a non-negative integer.");
    }
    const now = this.clock();
    const previous = this.states.get(providerId);
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    const confirmed =
      failure.kind !== "invalid_request" &&
      failure.kind !== "cancelled" &&
      (failure.kind !== "transient" ||
        consecutiveFailures >= this.transientFailureThreshold);
    const defaultCooldownMs =
      failure.kind === "provider_unavailable"
        ? PROVIDER_UNAVAILABLE_BACKOFF_MS[
            Math.min(consecutiveFailures - 1, PROVIDER_UNAVAILABLE_BACKOFF_MS.length - 1)
          ]
        : DEFAULT_COOLDOWN_MS[failure.kind] ?? 0;
    const cooldownMs = confirmed
      ? failure.retryAfterMs ?? defaultCooldownMs
      : 0;
    const state: ProviderHealthState = {
      providerId,
      status: cooldownMs > 0 ? "cooldown" : "healthy",
      consecutiveFailures,
      updatedAt: now,
      failureKind: failure.kind,
      failureMessage: failure.message,
      ...(cooldownMs > 0 ? { cooldownUntil: now + cooldownMs } : {}),
    };
    this.states.set(providerId, state);
    return cloneState(state);
  }

  recordSuccess(providerId: string): ProviderHealthState {
    if (!providerId) throw new Error("providerId is required.");
    const state: ProviderHealthState = {
      providerId,
      status: "healthy",
      consecutiveFailures: 0,
      updatedAt: this.clock(),
    };
    this.states.set(providerId, state);
    return cloneState(state);
  }

  isAvailable(providerId: string): boolean {
    const state = this.states.get(providerId);
    if (!state || state.status === "healthy") return true;
    return state.cooldownUntil !== undefined && this.clock() >= state.cooldownUntil;
  }

  get(providerId: string): ProviderHealthState {
    const state = this.states.get(providerId);
    return state
      ? cloneState(state)
      : {
          providerId,
          status: "healthy",
          consecutiveFailures: 0,
          updatedAt: this.clock(),
        };
  }

  snapshot(): ProviderHealthState[] {
    return [...this.states.values()]
      .map(cloneState)
      .sort((left, right) => left.providerId.localeCompare(right.providerId));
  }
}

function cloneState(state: ProviderHealthState): ProviderHealthState {
  return { ...state };
}

function normalizeError(error: unknown): ProviderErrorDetails {
  if (error instanceof Error) {
    const extended = error as Error & ProviderErrorDetails;
    return {
      name: error.name,
      message: error.message,
      ...(typeof extended.status === "number" ? { status: extended.status } : {}),
      ...(typeof extended.code === "string" ? { code: extended.code } : {}),
      ...(typeof extended.retryAfterMs === "number"
        ? { retryAfterMs: extended.retryAfterMs }
        : {}),
    };
  }
  if (typeof error === "object" && error !== null) {
    const value = error as Record<string, unknown>;
    return {
      ...(typeof value.status === "number" ? { status: value.status } : {}),
      ...(typeof value.code === "string" ? { code: value.code } : {}),
      ...(typeof value.message === "string" ? { message: value.message } : {}),
      ...(typeof value.retryAfterMs === "number"
        ? { retryAfterMs: value.retryAfterMs }
        : {}),
      ...(typeof value.name === "string" ? { name: value.name } : {}),
    };
  }
  return { message: String(error) };
}
