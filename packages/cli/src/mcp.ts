// Thin stdio-to-HTTP MCP bridge for T3 Code, Claude Code, Codex, and other stdio MCP hosts.
// Contract: stdout carries ONLY newline-delimited MCP JSON-RPC responses; diagnostics go to stderr.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface McpStdioBridgeOptions {
  url?: string | undefined;
  tokenFile?: string | undefined;
  token?: string | undefined;
  input?: Readable | undefined;
  output?: Writable | undefined;
  stderr?: Writable | undefined;
  fetchFn?: typeof fetch | undefined;
}

export function normalizeMcpUrl(rawUrl?: string): string {
  const base = (rawUrl || process.env.MYELIN_MCP_URL || "http://127.0.0.1:4317/mcp").trim();
  const parsed = new URL(base);
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/mcp";
  }
  return parsed.toString();
}

export function resolveMcpToken(opts: { token?: string | undefined; tokenFile?: string | undefined }): string {
  if (opts.token?.trim()) return opts.token.trim();
  const filePath = opts.tokenFile || process.env.MYELIN_MCP_TOKEN_FILE;
  if (filePath) {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) throw new Error(`MCP token file is empty: ${filePath}`);
    return raw;
  }
  const envTok = process.env.MYELIN_MCP_TOKEN?.trim();
  if (envTok) return envTok;
  throw new Error(
    "Missing MCP token. Pass --token-file <path> or set MYELIN_MCP_TOKEN_FILE / MYELIN_MCP_TOKEN (generate one with `myelin token issue <user> --write-file ~/.myelin/mcp.token`).",
  );
}

function extractJsonFromSse(bodyText: string): string | null {
  const dataLines: string[] = [];
  for (const line of bodyText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  const joined = dataLines.join("\n").trim();
  return joined || null;
}

/**
 * Runs the stdio-to-HTTP MCP bridge until `input` closes.
 * Never writes logs to `output`; only clean single-line JSON-RPC responses.
 */
export async function runMcpStdioBridge(opts: McpStdioBridgeOptions = {}): Promise<number> {
  const url = normalizeMcpUrl(opts.url);
  const token = resolveMcpToken(opts);
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const fetchFn = opts.fetchFn ?? fetch;

  const writeLine = (obj: unknown) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  const rl = createInterface({ input, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        writeLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } });
        continue;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: line,
      });

      const bodyText = await res.text();
      if (!hasId) {
        if (!res.ok) {
          stderr.write(`[myelin mcp] notification HTTP ${res.status}: ${bodyText.slice(0, 200)}\n`);
        }
        continue;
      }

      if (!res.ok) {
        let errMessage = `HTTP ${res.status}`;
        try {
          const parsedErr = JSON.parse(bodyText) as { error?: string | { message?: string } };
          if (typeof parsedErr.error === "string") errMessage = parsedErr.error;
          else if (parsedErr.error && typeof parsedErr.error.message === "string") errMessage = parsedErr.error.message;
        } catch {
          if (bodyText.trim()) errMessage = `${errMessage}: ${bodyText.trim().slice(0, 200)}`;
        }
        writeLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: res.status === 401 ? -32001 : -32000, message: errMessage },
        });
        continue;
      }

      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const jsonText = ct.includes("text/event-stream") ? extractJsonFromSse(bodyText) : bodyText.trim();
      if (!jsonText) continue;

      try {
        writeLine(JSON.parse(jsonText));
      } catch {
        writeLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "Malformed JSON returned by Myelin MCP server" },
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      stderr.write(`[myelin mcp] transport error: ${errMsg}\n`);
      if (hasId) {
        writeLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32002, message: `MCP bridge error: ${errMsg}` },
        });
      }
    }
  }

  return 0;
}
