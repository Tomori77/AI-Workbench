import { describe, expect, it, vi } from "vitest";
import { SseParseError, createSseParser, parseSseStream, type SseEvent } from "../src/index.js";

const encoder = new TextEncoder();

function parseChunks(chunks: readonly (string | Uint8Array)[]): SseEvent[] {
  const parser = createSseParser();
  const events: SseEvent[] = [];
  for (const chunk of chunks) {
    events.push(...parser.feed(typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  }
  events.push(...parser.finish());
  return events;
}

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("SseParser", () => {
  it("parses a single complete event", () => {
    expect(parseChunks(['event: start\ndata: {"type":"start"}\n\n'])).toEqual([
      { event: "start", data: '{"type":"start"}' },
    ]);
  });

  it("parses multiple consecutive events in one chunk", () => {
    const parser = createSseParser();
    const events = parser.feed(
      encoder.encode(
        'event: start\ndata: {"type":"start"}\n\nevent: delta\ndata: {"text":"Hi"}\n\nevent: done\ndata: {"type":"done"}\n\n',
      ),
    );
    expect(events).toEqual([
      { event: "start", data: '{"type":"start"}' },
      { event: "delta", data: '{"text":"Hi"}' },
      { event: "done", data: '{"type":"done"}' },
    ]);
    expect(parser.finish()).toEqual([]);
  });

  it("produces the same result for every possible chunk split", () => {
    const payload =
      'event: start\r\ndata: 你好\r\nid: 7\r\nretry: 1500\r\n\r\nevent: delta\ndata: {"text":"世界"}\n\n';
    const bytes = encoder.encode(payload);
    const expected: SseEvent[] = [
      { event: "start", data: "你好", id: "7", retry: 1500 },
      { event: "delta", data: '{"text":"世界"}' },
    ];

    for (let split = 0; split <= bytes.length; split += 1) {
      expect(parseChunks([bytes.slice(0, split), bytes.slice(split)])).toEqual(expected);
    }

    const byteByByte: Uint8Array[] = [];
    for (let index = 0; index < bytes.length; index += 1) {
      byteByByte.push(bytes.slice(index, index + 1));
    }
    expect(parseChunks(byteByByte)).toEqual(expected);
  });

  it("handles CRLF and LF line endings, including CRLF split across chunks", () => {
    const parser = createSseParser();
    const first = parser.feed(encoder.encode("event: first\r"));
    const second = parser.feed(encoder.encode("\ndata: one\r\n\r\nevent: second\ndata: two\n\n"));
    expect([...first, ...second, ...parser.finish()]).toEqual([
      { event: "first", data: "one" },
      { event: "second", data: "two" },
    ]);
  });

  it("joins multi-line data with newlines and strips one leading space per line", () => {
    expect(parseChunks(["data: line one\ndata:line two\n\n"])).toEqual([
      { event: "message", data: "line one\nline two" },
    ]);
  });

  it("ignores comment lines and comment-only blocks", () => {
    expect(parseChunks([": keep-alive\n: another\n\ndata: value\n\n"])).toEqual([
      { event: "message", data: "value" },
    ]);
  });

  it("parses event, id, and retry fields", () => {
    expect(parseChunks(["event: custom\nid: 42\nretry: 2500\ndata: payload\n\n"])).toEqual([
      { event: "custom", data: "payload", id: "42", retry: 2500 },
    ]);
  });

  it("ignores invalid retry and id values, unknown fields, and malformed lines", () => {
    expect(
      parseChunks([
        ": comment\nunknown: ignored\nretry: nope\nretry: -1\nid: bad\0id\nevent: custom\ndata: payload\n\n",
      ]),
    ).toEqual([{ event: "custom", data: "payload" }]);

    expect(parseChunks(["event: ping\n\ndata\n\n"])).toEqual([{ event: "message", data: "" }]);
  });

  it("handles UTF-8 characters split across chunks and empty chunks", () => {
    const bytes = encoder.encode("data: 中文🙂\n\n");
    const parser = createSseParser();
    const events = [
      ...parser.feed(new Uint8Array()),
      ...parser.feed(bytes.slice(0, 7)),
      ...parser.feed(new Uint8Array()),
      ...parser.feed(bytes.slice(7, 8)),
      ...parser.feed(bytes.slice(8)),
      ...parser.finish(),
    ];
    expect(events).toEqual([{ event: "message", data: "中文🙂" }]);
  });

  it("dispatches an event with empty data and skips events without data", () => {
    expect(parseChunks(["data:\n\nevent: ping\n\n"])).toEqual([{ event: "message", data: "" }]);
  });

  it("flushes the last event on normal EOF even without a trailing blank line", () => {
    expect(parseChunks(["data: final"])).toEqual([{ event: "message", data: "final" }]);
    expect(parseChunks(["data: final\n"])).toEqual([{ event: "message", data: "final" }]);
  });

  it("rejects invalid chunks and feeds after finish", () => {
    const parser = createSseParser();
    expect(() => parser.feed("not-bytes" as unknown as Uint8Array)).toThrow(SseParseError);
    parser.finish();
    expect(() => parser.feed(encoder.encode("data: x\n\n"))).toThrow(SseParseError);
    expect(parser.finish()).toEqual([]);
  });
});

describe("parseSseStream", () => {
  it("parses events from a stream split across chunks and releases the reader", async () => {
    const stream = streamFromChunks([
      encoder.encode("event: start\ndata: 你"),
      encoder.encode("好\n\ndata: final"),
    ]);
    const events: SseEvent[] = [];
    for await (const event of parseSseStream(stream)) {
      events.push(event);
    }
    expect(events).toEqual([
      { event: "start", data: "你好" },
      { event: "message", data: "final" },
    ]);
    expect(stream.locked).toBe(false);
  });

  it("cancels the reader and releases the lock when the consumer breaks early", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: one\n\ndata: two\n\n"));
      },
      cancel,
    });

    const seen: string[] = [];
    for await (const event of parseSseStream(stream)) {
      seen.push(event.data);
      break;
    }

    expect(seen).toEqual(["one"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("throws SseParseError and releases the lock when the reader fails", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("boom"));
      },
    });

    const error = await parseSseStream(stream)
      .next()
      .then(() => undefined)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SseParseError);
    expect((error as SseParseError).cause).toBeInstanceOf(Error);
    expect(((error as SseParseError).cause as Error).message).toBe("boom");
    expect(stream.locked).toBe(false);
  });

  it("does not dispatch an unfinished event when the reader fails", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: partial"));
        controller.error(new Error("connection reset"));
      },
    });

    const events: SseEvent[] = [];
    const error = await (async () => {
      try {
        for await (const event of parseSseStream(stream)) {
          events.push(event);
        }
        return undefined;
      } catch (caught) {
        return caught;
      }
    })();

    expect(events).toEqual([]);
    expect(error).toBeInstanceOf(SseParseError);
  });
});
