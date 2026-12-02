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
 * (such as comments or empty keepalives). Supports LF, CRLF, and CR line endings per WHATWG SSE,
 * stripping at most one leading space after `data:`.
 */
export function parseSseFrame(frame: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of frame.split(/\r\n|\r|\n/)) {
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
 * Stateful incremental WHATWG SSE parser for streaming UTF-8 text chunks.
 * Supports LF, CRLF, and CR-only line endings (including CRLF split across chunk boundaries)
 * and delivers each complete `{ event, data }` frame via `onFrame`.
 */
export function createSseParser(onFrame: (frame: SseFrame) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buf = "";
  let event = "message";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length > 0) {
      const frame: SseFrame = { event, data: dataLines.join("\n") };
      event = "message";
      dataLines = [];
      onFrame(frame);
    } else {
      event = "message";
    }
  };

  const processLine = (line: string) => {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith("event:")) {
      const name = line.slice(6).trim();
      if (name) event = name;
    } else if (line.startsWith("data:")) {
      dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5));
    }
  };

  const drain = (flush: boolean) => {
    let i = 0;
    let lineStart = 0;
    const len = buf.length;
    while (i < len) {
      const ch = buf.charCodeAt(i);
      if (ch === 13 /* \r */) {
        if (i + 1 === len && !flush) {
          // Hold trailing CR until next chunk so CRLF across chunk boundary is never split into CR + LF.
          break;
        }
        processLine(buf.slice(lineStart, i));
        i += i + 1 < len && buf.charCodeAt(i + 1) === 10 /* \n */ ? 2 : 1;
        lineStart = i;
      } else if (ch === 10 /* \n */) {
        processLine(buf.slice(lineStart, i));
        i += 1;
        lineStart = i;
      } else {
        i += 1;
      }
    }
    buf = buf.slice(lineStart);
    if (flush) {
      if (buf.length > 0) {
        processLine(buf);
        buf = "";
      }
      dispatch();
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
