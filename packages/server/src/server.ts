import type { Server } from "node:http";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { AgentSessionManager } from "./agent/context.js";
import { MyelinToolRegistry } from "./agent/registry.js";
import { createApp } from "./app.js";
import { FastJudge } from "./judge.js";
import { InternalMcpServer } from "./mcp/server.js";
import { PerfLog } from "./perf.js";
import { Registry } from "./registry.js";
import { RwkvInstantEngine } from "./rwkv.js";
import { Stores } from "./stores.js";

export interface ServerOptions {
  port?: number;
  host?: string;
  dataDir: string;
  webRoot?: string | undefined;
  /** The registry for dataDir, if it is already open. The server closes it. */
  registry?: Registry | undefined;
}

export interface RunningServer {
  url: string;
  registry: Registry;
  stores: Stores;
  close(): Promise<void>;
}

export async function startServer({ port = 4317, host = "127.0.0.1", dataDir, webRoot, registry = new Registry(dataDir) }: ServerOptions): Promise<RunningServer> {
  const stores = new Stores(dataDir);
  stores.watch();
  const rwkv = RwkvInstantEngine.load();
  const perf = new PerfLog(join(dataDir, "perf.jsonl"));
  const toolRegistry = new MyelinToolRegistry(stores, rwkv);
  const agentSessions = new AgentSessionManager();
  const mcpServer = new InternalMcpServer(toolRegistry, agentSessions);
  await mcpServer.start();
  const judge = new FastJudge({ cachePath: join(dataDir, "prompts.json"), perf, mcpServer, toolRegistry });
  console.log(`[myelin] models: ${judge.formatModelRouting()}`);
  const app = createApp({ registry, stores, webRoot, rwkv, judge, perf, dataDir, toolRegistry });
  const { server, address } = await new Promise<{ server: Server; address: { port: number } }>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port, hostname: host }, (info) => resolve({ server: s as Server, address: info }));
    (s as Server).once("error", reject);
  });
  const shownHost = host === "0.0.0.0" || host === "::" ? "localhost" : host;
  return {
    url: `http://${shownHost}:${address.port}`,
    registry,
    stores,
    close: () =>
      new Promise<void>((resolve) => {
        judge.close();
        void mcpServer.close().catch(() => {});
        server.close(() => {
          stores.close();
          registry.close();
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
