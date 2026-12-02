// Shared Server-Sent Events (SSE) frame parser for both server turn relays and web streaming clients.

export interface SseFrame {
  event: string;
  data: string;
}

export interface ByteStreamLike {
  getReader(): {
    read(): Promise<{ value?: Uint8Array | undefined; done: boolean }>;
    releaseLock(): void;
  };
}

/**
 * Parses one raw SSE frame block into `{ event, data }`, or `null` if it carries no `data:` lines
 * (such as comments or empty keepalives). Follows the WHATWG SSE rule of stripping at most one
 * leading space after `data:`.
 */
export function parseSseFrame(frame: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      const name = line.slice(6).trim();
      if (name) event = name;
    } else if (line.startsWith("data:")) {
      dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5));
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

/**
 * Stateful incremental SSE frame parser for streaming UTF-8 text chunks.
 * Splits on CRLF or LF double-newlines and delivers each complete `{ event, data }` frame via `onFrame`.
 */
export function createSseParser(onFrame: (frame: SseFrame) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buf = "";
  const drain = (flush: boolean) => {
    let idx = buf.search(/\r?\n\r?\n/);
    while (idx !== -1) {
      const raw = buf.slice(0, idx);
      const delimLen = buf.slice(idx).match(/^\r?\n\r?\n/)?.[0].length ?? 2;
      buf = buf.slice(idx + delimLen);
      if (raw.trim()) {
        const parsed = parseSseFrame(raw);
        if (parsed) onFrame(parsed);
      }
      idx = buf.search(/\r?\n\r?\n/);
    }
    if (flush && buf.trim()) {
      const parsed = parseSseFrame(buf);
      buf = "";
      if (parsed) onFrame(parsed);
    }
  };
  return {
    push(chunk: string) {
      if (!chunk) return;
      buf += chunk;
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

/**
 * Reads an HTTP SSE response body stream to completion, decoding UTF-8 incrementally and
 * invoking `onFrame` for each parsed SSE event. Always releases the reader lock on exit.
 */
export async function consumeSseStream(
  body: ByteStreamLike,
  onFrame: (frame: SseFrame) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser(onFrame);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.flush();
  } finally {
    reader.releaseLock();
  }
}
