import { describe, expect, it } from "vitest";
import { consumeSseStream, createSseParser, parseSseFrame, type SseFrame } from "../src/sse.js";

describe("sse frame parser", () => {
  it("parses single-line, multi-line, CRLF, and comment-only frames", () => {
    expect(parseSseFrame(": keepalive\n")).toBeNull();
    expect(parseSseFrame("event: ping\n")).toBeNull();
    expect(parseSseFrame('event: delta\ndata: {"text":"hi"}')).toEqual({
      event: "delta",
      data: '{"text":"hi"}',
    });
    expect(parseSseFrame("data: line 1\r\ndata:  indented\r\ndata:line 3")).toEqual({
      event: "message",
      data: "line 1\n indented\nline 3",
    });
  });

  it("handles chunk boundaries splitting CRLF delimiters and multibyte UTF-8 characters", async () => {
    const frames: SseFrame[] = [];
    const encoder = new TextEncoder();
    const full = encoder.encode(
      'event: delta\r\ndata: {"text":"α → β"}\r\n\r\nevent: status\ndata: {"text":"Thinking"}\n\nevent: done\ndata: {"ok":true}',
    );
    // Feed 3 bytes at a time to split both UTF-8 code points and \r\n\r\n delimiters.
    let offset = 0;
    const stream = {
      getReader() {
        let locked = true;
        return {
          async read() {
            if (offset >= full.length) return { done: true, value: undefined };
            const slice = full.subarray(offset, Math.min(full.length, offset + 3));
            offset += slice.length;
            return { done: false, value: slice };
          },
          releaseLock() {
            locked = false;
          },
          get locked() {
            return locked;
          },
        };
      },
    };
    await consumeSseStream(stream, (f) => frames.push(f));
    expect(frames).toEqual([
      { event: "delta", data: '{"text":"α → β"}' },
      { event: "status", data: '{"text":"Thinking"}' },
      { event: "done", data: '{"ok":true}' },
    ]);
  });

  it("propagates handler errors and releases the reader lock", async () => {
    let released = false;
    const bytes = new TextEncoder().encode('event: error\ndata: {"error":"boom"}\n\n');
    let sent = false;
    const stream = {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          releaseLock() {
            released = true;
          },
        };
      },
    };
    await expect(
      consumeSseStream(stream, (f) => {
        if (f.event === "error") throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(released).toBe(true);
  });

  it("flushes trailing frames without a final blank line", () => {
    const out: SseFrame[] = [];
    const parser = createSseParser((f) => out.push(f));
    parser.push('event: done\ndata: {"ok":true}');
    expect(out).toHaveLength(0);
    parser.flush();
    expect(out).toEqual([{ event: "done", data: '{"ok":true}' }]);
  });

  it("handles CR-only open streams immediately and CRLF split across chunks", () => {
    const out: SseFrame[] = [];
    const parser = createSseParser((f) => out.push(f));
    // Complete CR-only event MUST dispatch immediately without waiting for another byte or flush!
    parser.push('event: delta\rdata: live\r\r');
    expect(out).toEqual([{ event: "delta", data: "live" }]);

    // Trailing CR followed by LF in the next chunk completes CRLF without dispatching an extra blank line.
    parser.push('event: done\r');
    parser.push('\ndata: {"ok":true}\r\n\r\n');
    expect(out).toEqual([
      { event: "delta", data: "live" },
      { event: "done", data: '{"ok":true}' },
    ]);
  });
});
