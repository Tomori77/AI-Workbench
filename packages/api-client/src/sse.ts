export interface SseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
  readonly retry?: number;
}

export interface SseParseErrorOptions {
  readonly cause?: unknown;
}

export class SseParseError extends Error {
  constructor(message: string, options: SseParseErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SseParseError";
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

export function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function abortReason(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private lineBuffer = "";
  private lastWasCR = false;
  private eventType = "";
  private dataLines: string[] = [];
  private hasData = false;
  private eventId: string | undefined;
  private retry: number | undefined;
  private finished = false;

  feed(chunk: Uint8Array): SseEvent[] {
    if (this.finished) {
      throw new SseParseError("SSE parser has already finished");
    }
    if (!(chunk instanceof Uint8Array)) {
      throw new SseParseError("SSE chunk must be a Uint8Array");
    }
    const events: SseEvent[] = [];
    const text = this.decoder.decode(chunk, { stream: true });
    this.processText(text, events);
    return events;
  }

  finish(): SseEvent[] {
    if (this.finished) {
      return [];
    }
    this.finished = true;
    const events: SseEvent[] = [];
    const text = this.decoder.decode();
    this.processText(text, events);
    if (this.lineBuffer.length > 0) {
      this.processLine(this.lineBuffer, events);
      this.lineBuffer = "";
    }
    this.dispatchEvent(events);
    return events;
  }

  private processText(text: string, events: SseEvent[]): void {
    for (const char of text) {
      if (this.lastWasCR) {
        this.lastWasCR = false;
        if (char === "\n") {
          continue;
        }
      }
      if (char === "\r") {
        this.processLine(this.lineBuffer, events);
        this.lineBuffer = "";
        this.lastWasCR = true;
      } else if (char === "\n") {
        this.processLine(this.lineBuffer, events);
        this.lineBuffer = "";
      } else {
        this.lineBuffer += char;
      }
    }
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line.length === 0) {
      this.dispatchEvent(events);
      return;
    }
    if (line.startsWith(":")) {
      return;
    }

    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    switch (field) {
      case "data":
        this.hasData = true;
        this.dataLines.push(value);
        break;
      case "event":
        this.eventType = value;
        break;
      case "id":
        if (!value.includes("\0")) {
          this.eventId = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          const parsed = Number(value);
          if (Number.isSafeInteger(parsed)) {
            this.retry = parsed;
          }
        }
        break;
      default:
        break;
    }
  }

  private dispatchEvent(events: SseEvent[]): void {
    if (this.hasData) {
      events.push({
        event: this.eventType.length > 0 ? this.eventType : "message",
        data: this.dataLines.join("\n"),
        ...(this.eventId !== undefined ? { id: this.eventId } : {}),
        ...(this.retry !== undefined ? { retry: this.retry } : {}),
      });
    }
    this.eventType = "";
    this.dataLines = [];
    this.hasData = false;
    this.eventId = undefined;
    this.retry = undefined;
  }
}

export function createSseParser(): SseParser {
  return new SseParser();
}

export interface SseParseStreamOptions {
  readonly signal?: AbortSignal;
}

function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<{ readonly done: boolean; readonly value?: Uint8Array }> {
  if (signal === undefined) {
    return reader.read();
  }
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      const reason = abortReason(signal);
      void reader.cancel(reason).catch(() => undefined);
      reject(reason);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  options: SseParseStreamOptions = {},
): AsyncGenerator<SseEvent, void, void> {
  const reader = stream.getReader();
  const parser = new SseParser();
  const signal = options.signal;
  let completed = false;

  try {
    while (true) {
      if (isSignalAborted(signal)) {
        throw abortReason(signal);
      }

      let result: { readonly done: boolean; readonly value?: Uint8Array };
      try {
        result = await readChunk(reader, signal);
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        if (isSignalAborted(signal)) {
          throw abortReason(signal);
        }
        throw new SseParseError("Failed to read SSE stream", { cause: error });
      }

      if (result.done) {
        completed = true;
        for (const event of parser.finish()) {
          if (isSignalAborted(signal)) {
            throw abortReason(signal);
          }
          yield event;
        }
        return;
      }
      if (result.value === undefined) {
        continue;
      }
      const events = parser.feed(result.value);
      for (const event of events) {
        if (isSignalAborted(signal)) {
          throw abortReason(signal);
        }
        yield event;
      }
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // Reader may already be closed or errored.
      }
    }
    reader.releaseLock();
  }
}
