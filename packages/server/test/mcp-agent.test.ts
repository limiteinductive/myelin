import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import { AgyAcpClient } from "../src/agy-acp.js";
import { AgentSessionManager, defaultGrantsForProfile } from "../src/agent/context.js";
import { MyelinToolRegistry } from "../src/agent/registry.js";
import { FastJudge } from "../src/judge.js";
import { InternalMcpServer } from "../src/mcp/server.js";
import { Registry } from "../src/registry.js";
import { Stores } from "../src/stores.js";

function makeToolBoundaryFakeAcp(dir: string): string {
  const bin = join(dir, "fake-acp-tools.mjs");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let seq = 0;
let reqSeq = 1000;
const sessions = new Map();
const pendingPerm = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  // Response to our agent-initiated permission request
  if (msg.id !== undefined && !msg.method && pendingPerm.has(msg.id)) {
    const fn = pendingPerm.get(msg.id);
    pendingPerm.delete(msg.id);
    fn(msg.result);
    continue;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    const sid = "tsess-" + (++seq);
    sessions.set(sid, { mcpServers: msg.params?.mcpServers ?? [], turns: 0 });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: "default", availableModels: [] } } });
  } else if (msg.method === "session/set_model" || msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const s = sessions.get(sid);
    s.turns++;
    // 1. Test permission gate: request bash (must be denied!) AND mcp__myelin__search_memory (must be allowed!)
    const bashReqId = ++reqSeq;
    const mcpReqId = ++reqSeq;
    let bashOutcome = null;
    let mcpOutcome = null;
    const finish = () => {
      if (!bashOutcome || !mcpOutcome) return;
      // 2. Emit pre-tool prose with an unclosed brace (would break naive JSON concatenation if not reset!)
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me search {your notes..." } } } });
      // 3. Emit tool_call + tool_call_update
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "mcp__myelin__search_memory" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "{}" } } });
      // 4. Emit clean final JSON
      const reply = JSON.stringify({
        ok: true,
        grade: "good",
        message: "mcp_count=" + s.mcpServers.length + " bash=" + bashOutcome.outcome + " mcp=" + mcpOutcome.outcome,
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    };
    pendingPerm.set(bashReqId, (res) => { bashOutcome = res?.outcome ?? {}; finish(); });
    pendingPerm.set(mcpReqId, (res) => { mcpOutcome = res?.outcome ?? {}; finish(); });
    send({ jsonrpc: "2.0", id: bashReqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { name: "bash", title: "Run shell" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });
    send({ jsonrpc: "2.0", id: mcpReqId, method: "session/request_permission", params: { sessionId: sid, toolCall: { name: "mcp__myelin__search_memory", title: "Search memory" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });
  }
}
`,
    "utf8",
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("PR 1B: Canonical 4-tool MyelinMcp, tenant isolation, ACP tool-boundary resets & OpenRouter parity", () => {
  let dir = "";
  let registry: Registry;
  let stores: Stores;
  let mcpServer: InternalMcpServer | null = null;
  let acp: AgyAcpClient | null = null;

  afterEach(async () => {
    acp?.dispose();
    acp = null;
    if (mcpServer) {
      await mcpServer.close();
      mcpServer = null;
    }
    stores?.close();
    registry?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("serves all 4 canonical read tools over loopback Streamable HTTP MCP with strict auth, tenant isolation, server/discover & budget caps", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-mcp-"));
    registry = new Registry(dir);
    stores = new Stores(dir);
    const alice = registry.createUser("alice");
    const bob = registry.createUser("bob");
    const now = Date.now();

    // Seed Alice's graph: u1 -> u2, plus an attempt with post_turns and memory.
    const aStore = stores.get(alice.id);
    const u1 = uuidv7(now);
    const u2 = uuidv7(now + 1);
    aStore.append([
      makeEvent("unit.found", { unit_id: u1, text: "Mean minimizes sum of squared deviations", kind: "fact", rests_on: [], topic: "stats", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 2), device_id: "test", ts: now + 2 }),
      makeEvent("unit.found", { unit_id: u2, text: "Welford online M2 update avoids cancellation", kind: "move", rests_on: [u1], topic: "stats", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 3), device_id: "test", ts: now + 3 }),
    ]);
    aStore.upsertAttempt({
      attempt_id: "att_alice",
      unit_id: u2,
      depth: "rebuild",
      prompt: "Derive Welford's online M2 step.",
      first_attempt: "delta * (x_k - mu_k)",
      turns: [{ user: "delta * (x_k - mu_k)", coach: "Exact." }],
      status: "passed",
      assistance_count: 0,
      active_ms: 2100,
      probe_id: "p1",
      grade: "good",
      result: { ok: true, grade: "good" },
      created_at: now + 4,
      updated_at: now + 4,
    });
    aStore.appendAttemptPostTurn("att_alice", { user: "Why cross product?", coach: "Because the prior mean shifts." });
    aStore.saveAgentMemory({ key: "learner", content: "## Notation\nUses delta_k for increments.", last_dream_seq: 0, last_dream_at: now, dream_count: 1, updated_at: now, updated_by: "dream" });

    // Seed Bob's private unit (must NEVER be visible to Alice!).
    const bStore = stores.get(bob.id);
    bStore.append([
      makeEvent("unit.found", { unit_id: uuidv7(now + 5), text: "BOB_PRIVATE_SECRET_QUANTUM_UNIT", kind: "fact", rests_on: [], topic: "secret", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 6), device_id: "test", ts: now + 6 }),
    ]);

    const toolReg = new MyelinToolRegistry(stores);
    const sessions = new AgentSessionManager();
    mcpServer = new InternalMcpServer(toolReg, sessions);
    const url = await mcpServer.start();
    const originUrl = new URL(url).origin;

    const binding = sessions.getOrCreateBinding({
      logicalSessionKey: `attempt:${alice.id}:att_alice`,
      principal: { userId: alice.id, clientId: "test", profile: "drill_coach", grants: defaultGrantsForProfile("drill_coach") },
      resource: { kind: "attempt", id: "att_alice" },
    });

    // 1. Auth & origin & well-known checks
    const unauth = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(unauth.status).toBe(401);

    const badOrigin = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${binding.token}`, origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);

    const wellKnown = await fetch(`${originUrl}/.well-known/oauth-protected-resource`);
    expect(wellKnown.status).toBe(404);

    // 2. agy acp custom server/discover probe
    const mcpCall = async (body: unknown) =>
      fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${binding.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
      });

    const discRes = await mcpCall({ jsonrpc: "2.0", id: 0, method: "server/discover", params: {} });
    expect(discRes.status).toBe(200);
    expect(await discRes.json()).toEqual({ jsonrpc: "2.0", id: 0, result: {} });

    // 3. Standard MCP initialize + tools/list
    const initRes = await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(initRes.status).toBe(200);
    const listRes = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { tools: { name: string }[] } };
    expect(listBody.result.tools.map((t) => t.name).sort()).toEqual([
      "adjust_rep",
      "get_learning_snapshot",
      "get_unit_graph",
      "link_prerequisite",
      "note_habit",
      "read_thread",
      "record_turn_assessment",
      "search_memory",
    ]);

    // 4. Begin turn lease (budget: max 3 read calls) & test all 4 tools + tenant isolation + budget cap.
    const lease = sessions.beginTurnLease(binding.bindingId, { mode: "POST_REP", maxReadCalls: 3 });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const r = await mcpCall({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      expect(r.status).toBe(200);
      const j = (await r.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      return JSON.parse(j.result.content[0]!.text) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
    };

    // Call 1: search_memory finds Alice's Welford unit, NOT Bob's secret!
    const s1 = await callTool(3, "search_memory", { query: "Welford" });
    expect(s1.ok).toBe(true);
    expect((s1.data?.items as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Call 2: get_unit_graph returns u2 + prerequisite u1
    const g1 = await callTool(4, "get_unit_graph", { unit_id: u2, direction: "prerequisites", radius: 1 });
    expect(g1.ok).toBe(true);
    const nodeIds = (g1.data?.nodes as { unit_id: string }[]).map((n) => n.unit_id);
    expect(nodeIds).toContain(u2);
    expect(nodeIds).toContain(u1);

    // Call 3: read_thread returns attempt turns + post_rep turn
    const t1 = await callTool(5, "read_thread", { thread: { kind: "attempt", id: "att_alice" } });
    expect(t1.ok).toBe(true);
    expect((t1.data?.parts as { section: string }[]).some((p) => p.section === "post_rep")).toBe(true);

    // Call 4: exceeds maxReadCalls=3 -> BUDGET_EXCEEDED!
    const over = await callTool(6, "get_learning_snapshot", {});
    expect(over.ok).toBe(false);
    expect(over.error?.code).toBe("BUDGET_EXCEEDED");
    sessions.endTurnLease(binding.bindingId, lease.turnId);

    // Fresh lease: verify Alice CANNOT search Bob's private data and snapshot returns Alice's memory.
    const lease2 = sessions.beginTurnLease(binding.bindingId, { mode: "POST_REP", maxReadCalls: 3 });
    const crossTenant = await callTool(7, "search_memory", { query: "BOB_PRIVATE_SECRET_QUANTUM_UNIT" });
    expect(crossTenant.ok).toBe(true);
    expect((crossTenant.data?.items as unknown[]).length).toBe(0);

    const snap = await callTool(8, "get_learning_snapshot", {});
    expect(snap.ok).toBe(true);
    expect(String(snap.data?.learner_memory)).toContain("delta_k");

    // Revoking binding invalidates token immediately.
    sessions.endTurnLease(binding.bindingId, lease2.turnId);
    sessions.revokeBinding(binding.bindingId);
    const afterRevoke = await mcpCall({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
    expect(afterRevoke.status).toBe(401);
  });

  it("handles ACP permission gates, tool-boundary text resets, and OpenRouter tool-loop parity", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-acp-tools-"));
    registry = new Registry(dir);
    stores = new Stores(dir);
    const user = registry.createUser("ben");
    const store = stores.get(user.id);
    const now = Date.now();
    store.saveAgentMemory({ key: "learner", content: "Prefers explicit index notation.", last_dream_seq: 0, last_dream_at: now, dream_count: 1, updated_at: now, updated_by: "learner" });

    // 1. Test ACP permission filtering + tool_call text reset + status events
    const fakeBin = makeToolBoundaryFakeAcp(dir);
    acp = new AgyAcpClient({ binary: fakeBin });
    const statuses: string[] = [];
    let resets = 0;
    const raw = await acp.ask("test prompt", {
      sessionKey: `attempt:${user.id}:a1`,
      mcpServers: [{ type: "http", name: "myelin", url: "http://127.0.0.1:9999/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
      toolStatusLabelFor: (n) => (n === "search_memory" ? "Searching past notes…" : "Working…"),
      onToolStatus: (ev) => statuses.push(`${ev.status}:${ev.label}`),
      onTextReset: () => {
        resets++;
      },
    });
    // Pre-tool `{your notes...` was cleanly cleared at tool_call boundary so final output is pure valid JSON!
    const parsed = JSON.parse(raw) as { ok: boolean; message: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.message).toContain("mcp_count=1");
    expect(parsed.message).toContain("bash=cancelled");
    expect(parsed.message).toContain("mcp=selected");
    expect(resets).toBe(1);
    expect(statuses).toEqual(["running:Searching past notes…", "done:Searching past notes…"]);

    // Durable cursor ack keeps warm check aligned after DB commit.
    acp.acknowledgeSession(`attempt:${user.id}:a1`, { turns: 5, revision: 7 });
    expect(acp.isSessionWarm(`attempt:${user.id}:a1`, "", "", 5, { expectedRevision: 7 })).toBe(true);
    expect(acp.isSessionWarm(`attempt:${user.id}:a1`, "", "", 5, { expectedRevision: 8 })).toBe(false);

    // 2. Test OpenRouter tool-loop parity using the exact same MyelinToolRegistry!
    const toolReg = new MyelinToolRegistry(stores);
    let orRound = 0;
    let sawToolResultInRound2 = false;
    const mockFetch: typeof fetch = async (_u, init) => {
      orRound++;
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        tools?: { function: { name: string } }[];
        messages: { role: string; content?: string }[];
      };
      if (orRound === 1) {
        expect(reqBody.tools?.map((t) => t.function.name)).toContain("get_learning_snapshot");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [{ id: "call_1", type: "function", function: { name: "get_learning_snapshot", arguments: "{}" } }],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const toolMsg = reqBody.messages.find((m) => m.role === "tool");
      sawToolResultInRound2 = Boolean(toolMsg?.content?.includes("explicit index notation"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ message: "Using explicit indices as you prefer." }) } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judge = new FastJudge({ apiKey: "or-key", fetchFn: mockFetch, toolRegistry: toolReg });
    const orStatuses: (string | null)[] = [];
    const expRes = await judge.explore(
      {
        initial: "Remind me of my notation preference",
        turns: [],
        existingUnits: [],
        activeHabits: [],
        agentContext: {
          userId: user.id,
          profile: "explore_coach",
          mode: "EXPLORE",
          resource: { kind: "exploration", id: "e1" },
        },
      },
      undefined,
      undefined,
      undefined,
      { onStatus: (s) => orStatuses.push(s) },
    );
    expect(orRound).toBe(2);
    expect(sawToolResultInRound2).toBe(true);
    expect(expRes.message).toContain("explicit indices");
    expect(orStatuses).toEqual(["Checking learning history…", null]);
  });
});
