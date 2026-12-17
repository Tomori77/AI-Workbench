export class AttemptGuardAbortError extends Error {
  constructor() {
    super("AI attempt aborted");
    this.name = "AttemptGuardAbortError";
  }
}

export interface AttemptGuardOptions {
  readonly signals: readonly (AbortSignal | undefined)[];
  readonly firstTimeoutMs: number;
  readonly idleTimeoutMs: number;
}

export interface AttemptGuard {
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
  armFirst(): void;
  armIdle(): void;
  clearTimer(): void;
  race<T>(promise: Promise<T>): Promise<T>;
  abort(): void;
  dispose(): void;
}

interface ParentBinding {
  readonly signal: AbortSignal;
  readonly listener: () => void;
}

export function createAttemptGuard(options: AttemptGuardOptions): AttemptGuard {
  const controller = new AbortController();
  const bindings: ParentBinding[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  for (const signal of options.signals) {
    if (signal === undefined) {
      continue;
    }
    if (signal.aborted) {
      controller.abort();
      break;
    }
    const listener = (): void => {
      controller.abort();
    };
    signal.addEventListener("abort", listener, { once: true });
    bindings.push({ signal, listener });
  }

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const arm = (ms: number): void => {
    clearTimer();
    if (controller.signal.aborted) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      timedOut = true;
      controller.abort();
    }, ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
  };

  return {
    get signal(): AbortSignal {
      return controller.signal;
    },
    get timedOut(): boolean {
      return timedOut;
    },
    armFirst: () => arm(options.firstTimeoutMs),
    armIdle: () => arm(options.idleTimeoutMs),
    clearTimer,
    race<T>(promise: Promise<T>): Promise<T> {
      if (controller.signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(new AttemptGuardAbortError());
      }

      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          promise.catch(() => undefined);
          reject(new AttemptGuardAbortError());
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => {
            if (settled) {
              return;
            }
            settled = true;
            controller.signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error: unknown) => {
            if (settled) {
              return;
            }
            settled = true;
            controller.signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    },
    abort(): void {
      clearTimer();
      controller.abort();
    },
    dispose(): void {
      clearTimer();
      for (const binding of bindings) {
        binding.signal.removeEventListener("abort", binding.listener);
      }
      bindings.length = 0;
    },
  };
}
