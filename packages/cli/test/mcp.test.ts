import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { startServer } from "@myelin/server";
import { afterEach, describe, expect, it } from "vitest";
import { issueAgentTokenCommand, listAgentTokensCommand, revokeAgentTokenCommand } from "../src/commands.js";
import { runMcpStdioBridge } from "../src/mcp.js";

describe("PR 2: myelin token CLI & myelin mcp stdio bridge", () => {
  let dir = "";
  let closeSrv: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (closeSrv) {
      await closeSrv();
      closeSrv = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("bridges stdio MCP JSON-RPC cleanly to live /mcp using a 0600 token file with zero stray stdout", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-cli-mcp-"));
    const srv = await startServer({ port: 0, host: "127.0.0.1", dataDir: dir, sandbox: false });
    closeSrv = srv.close;

    const user = srv.registry.createUser("ben");
    srv.stores.get(user.id).saveAgentMemory({
      key: "learner",
      content: "BRIDGE_LIVE_TOKEN_9876",
      last_dream_seq: 0,
      last_dream_at: Date.now(),
      dream_count: 1,
      updated_at: Date.now(),
      updated_by: "learner",
    });

    const tokenFile = join(dir, "mcp.token");
    const issued = issueAgentTokenCommand({ data: dir, user: "ben", label: "t3-code", writeFile: tokenFile });
    expect(issued.writtenTo).toBe(tokenFile);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    const listed = listAgentTokensCommand({ data: dir, user: "ben" });
    expect(listed.tokens.length).toBe(1);
    expect(listed.tokens[0]?.label).toBe("t3-code");

    // Drive stdio bridge over PassThrough streams
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let stdoutBuf = "";
    stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
    });

    const bridgePromise = runMcpStdioBridge({
      url: srv.url,
      tokenFile,
      input: stdin,
      output: stdout,
      stderr,
    });

    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cli-test", version: "1" } },
      }) + "\n",
    );
    // Notification (no id) -> must produce NO extra stdout line!
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_learning_snapshot", arguments: {} },
      }) + "\n",
    );
    stdin.end();

    const code = await bridgePromise;
    expect(code).toBe(0);

    const lines = stdoutBuf.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
    // Exactly 3 responses (ids 1, 2, 3) — zero stray log lines or notification echoes!
    expect(lines.map((l) => l.id)).toEqual([1, 2, 3]);
    const toolNames = ((lines[1]?.result?.tools as { name: string }[]) ?? []).map((t) => t.name).sort();
    expect(toolNames).toEqual(["get_learning_snapshot", "get_unit_graph", "read_thread", "search_memory"]);
    const callContent = (lines[2]?.result?.content as { text: string }[])[0]!.text;
    expect(callContent).toContain("BRIDGE_LIVE_TOKEN_9876");

    expect(revokeAgentTokenCommand(issued.record.id, { data: dir })).toBe(true);
  });
});
