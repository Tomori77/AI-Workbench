export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;
export const DEFAULT_RETRY_JITTER_MS = 100;

export interface RetryDelayOptions {
  readonly retryAfterMs?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterMs?: number;
}

export function computeRetryDelayMs(
  failedAttempt: number,
  options: RetryDelayOptions = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const jitterMs = options.jitterMs ?? DEFAULT_RETRY_JITTER_MS;

  if (
    options.retryAfterMs !== undefined &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
  ) {
    return Math.min(Math.ceil(options.retryAfterMs), maxDelayMs);
  }

  const exponent = Math.max(0, failedAttempt - 1);
  const exponential = Math.min(baseDelayMs * 2 ** exponent, maxDelayMs);
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
  return Math.min(exponential + jitter, maxDelayMs);
}

export interface Delay {
  readonly promise: Promise<"elapsed">;
  cancel(): void;
}

export function createDelay(ms: number): Delay {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise: (() => void) | undefined;

  const promise = new Promise<"elapsed">((resolve) => {
    resolvePromise = () => resolve("elapsed");
    timer = setTimeout(
      () => {
        timer = undefined;
        resolvePromise?.();
      },
      Math.max(0, ms),
    );
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
  });

  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
