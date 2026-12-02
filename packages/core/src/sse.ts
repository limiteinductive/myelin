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
 * Strict O(n) single-pass line scanner supporting LF, CRLF, and CR-only line endings
 * (including CRLF split across chunk boundaries and immediate dispatch on CR-only open streams).
 */
export function createSseParser(onFrame: (frame: SseFrame) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let lineBuf = "";
  let skipLeadingLf = false;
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

  return {
    push(chunk: string) {
      if (!chunk) return;
      let i = 0;
      const len = chunk.length;
      if (skipLeadingLf) {
        skipLeadingLf = false;
        if (chunk.charCodeAt(0) === 10 /* \n */) {
          i = 1;
        }
      }
      let segStart = i;
      while (i < len) {
        const ch = chunk.charCodeAt(i);
        if (ch === 13 /* \r */ || ch === 10 /* \n */) {
          const piece = chunk.slice(segStart, i);
          const line = lineBuf ? lineBuf + piece : piece;
          lineBuf = "";
          processLine(line);
          if (ch === 13) {
            if (i + 1 < len) {
              if (chunk.charCodeAt(i + 1) === 10) i += 2;
              else i += 1;
            } else {
              skipLeadingLf = true;
              i += 1;
            }
          } else {
            i += 1;
          }
          segStart = i;
        } else {
          i += 1;
        }
      }
      if (segStart < len) {
        lineBuf += chunk.slice(segStart);
      }
    },
    flush() {
      skipLeadingLf = false;
      if (lineBuf.length > 0) {
        processLine(lineBuf);
        lineBuf = "";
      }
      dispatch();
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
