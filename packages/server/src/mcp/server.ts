// Canonical MyelinMcp HTTP server built on @modelcontextprotocol/sdk.
// Exposes ONE transport handler (`handleMcpWebRequest`) shared by:
//   1. Internal loopback HTTP listener (`InternalMcpServer`) for `agy acp` sessions
//   2. External `/mcp` endpoint on the main Hono server (PR 2)
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server as McpSdkServer } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentSessionManager } from "../agent/context.js";
import type { MyelinToolRegistry } from "../agent/registry.js";
import {
  createInternalMcpAuthenticator,
  extractBearerToken,
  isAllowedMcpOrigin,
  isLoopbackHostHeader,
  type McpAuthContext,
  type McpAuthenticator,
} from "./auth.js";

const MAX_MCP_BODY_BYTES = 256 * 1024;
const SERVER_INFO = { name: "myelin", version: "0.1.0" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createScopedSdkServer(registry: MyelinToolRegistry, auth: McpAuthContext): McpSdkServer {
  const server = new McpSdkServer(SERVER_INFO, {
    capabilities: { tools: {} },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = registry.mcpToolsForPrincipal(auth.principal);
    return {
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: "object"; properties?: Record<string, object>; required?: string[] },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const result = await registry.dispatch({
      name,
      rawInput: rawArgs ?? {},
      principal: auth.principal,
      lease: auth.lease,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      isError: !result.ok,
    };
  });

  return server;
}

export interface HandleMcpRequestOptions {
  registry: MyelinToolRegistry;
  authenticate: McpAuthenticator;
  requireLoopbackHost?: boolean | undefined;
}

/**
 * Handles one Web-standard HTTP Request for `/mcp` (usable from both Hono and Node `http.Server`).
 * - Enforces Bearer authentication (never cookies)
 * - Validates Origin (and loopback Host when internal)
 * - Enforces 256 KiB payload ceiling
 * - Handles `agy acp`'s custom pre-initialize `server/discover` JSON-RPC method cleanly
 * - Delegates standard MCP JSON-RPC to `@modelcontextprotocol/sdk` `WebStandardStreamableHTTPServerTransport`
 */
export async function handleMcpWebRequest(req: Request, opts: HandleMcpRequestOptions): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/.well-known/")) {
    return new Response("Not Found", { status: 404 });
  }

  if (!isAllowedMcpOrigin(req.headers.get("origin"))) {
    return jsonResponse(403, { error: "Forbidden Origin" });
  }
  if (opts.requireLoopbackHost && !isLoopbackHostHeader(req.headers.get("host"))) {
    return jsonResponse(403, { error: "Forbidden Host" });
  }

  const token = extractBearerToken(req.headers.get("authorization"));
  if (!token) {
    return jsonResponse(401, { error: "Missing Bearer token" });
  }
  const auth = opts.authenticate(token, req.signal);
  if (!auth) {
    return jsonResponse(401, { error: "Invalid or expired Bearer token" });
  }

  if (req.method === "GET" || req.method === "DELETE") {
    // Stateless JSON-response mode: no persistent server-side SSE channel needed.
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  const contentLen = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLen) && contentLen > MAX_MCP_BODY_BYTES) {
    return jsonResponse(413, { error: "MCP request payload too large" });
  }

  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return jsonResponse(400, { error: "Failed to read request body" });
  }
  if (Buffer.byteLength(rawBody, "utf8") > MAX_MCP_BODY_BYTES) {
    return jsonResponse(413, { error: "MCP request payload too large" });
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  }

  // Compatibility with `agy acp`, which sends a custom `server/discover` probe before `initialize`.
  if (
    parsedBody &&
    typeof parsedBody === "object" &&
    !Array.isArray(parsedBody) &&
    (parsedBody as { method?: unknown }).method === "server/discover"
  ) {
    const id = (parsedBody as { id?: unknown }).id ?? null;
    return jsonResponse(200, { jsonrpc: "2.0", id, result: {} });
  }

  // Normalize Accept header so clients sending `Accept: application/json` or `*/*` (such as `agy acp`)
  // satisfy MCP SDK's strict Streamable HTTP content-negotiation check cleanly.
  const headers = new Headers(req.headers);
  const accept = (headers.get("accept") ?? "").toLowerCase();
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    headers.set("accept", "application/json, text/event-stream");
  }
  const normalizedReq = new Request(req.url, {
    method: "POST",
    headers,
    body: rawBody,
    signal: req.signal,
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const sdkServer = createScopedSdkServer(opts.registry, auth);
  await sdkServer.connect(transport);
  try {
    return await transport.handleRequest(normalizedReq, { parsedBody });
  } finally {
    await transport.close().catch(() => {});
    await sdkServer.close().catch(() => {});
  }
}

async function readNodeRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload Too Large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function nodeToWebRequest(req: IncomingMessage, baseUrl: string): Promise<Request> {
  const url = new URL(req.url ?? "/", baseUrl).toString();
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) headers.set(k, v.join(", "));
    else if (typeof v === "string") headers.set(k, v);
  }
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const buf = await readNodeRequestBody(req, MAX_MCP_BODY_BYTES + 1024);
  return new Request(url, { method, headers, body: new Uint8Array(buf) });
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  const outHeaders: Record<string, string> = {};
  webRes.headers.forEach((v, k) => {
    outHeaders[k] = v;
  });
  res.writeHead(webRes.status, outHeaders);
  const bodyBuf = Buffer.from(await webRes.arrayBuffer());
  res.end(bodyBuf);
}

/**
 * Internal loopback HTTP MCP server (127.0.0.1, ephemeral port) bound inside `startServer()`
 * and attached to `agy acp` sessions via per-session random bearer tokens.
 */
export class InternalMcpServer {
  private server: HttpServer | null = null;
  private boundUrl: string | null = null;
  private readonly authenticate: McpAuthenticator;

  constructor(
    readonly registry: MyelinToolRegistry,
    readonly sessions: AgentSessionManager,
  ) {
    this.authenticate = createInternalMcpAuthenticator(sessions);
  }

  get url(): string | null {
    return this.boundUrl;
  }

  async start(): Promise<string> {
    if (this.boundUrl && this.server) return this.boundUrl;
    const srv = createServer(async (req, res) => {
      try {
        const base = this.boundUrl ? new URL(this.boundUrl).origin : "http://127.0.0.1";
        const path = new URL(req.url ?? "/", base).pathname;
        if (path !== "/mcp" && !path.startsWith("/.well-known/")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Not Found" }));
          return;
        }
        const webReq = await nodeToWebRequest(req, base);
        const webRes = await handleMcpWebRequest(webReq, {
          registry: this.registry,
          authenticate: this.authenticate,
          requireLoopbackHost: true,
        });
        await writeWebResponse(res, webRes);
      } catch (err) {
        const status = (err as { status?: number })?.status === 413 ? 413 : 500;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: status === 413 ? "Payload Too Large" : "Internal MCP error" }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = srv.address() as AddressInfo;
    this.server = srv;
    this.boundUrl = `http://127.0.0.1:${addr.port}/mcp`;
    return this.boundUrl;
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundUrl = null;
    this.sessions.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
}
