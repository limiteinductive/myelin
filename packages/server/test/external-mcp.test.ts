import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { Registry } from "../src/registry.js";
import { Stores } from "../src/stores.js";

describe("PR 2: External /mcp endpoint & hashed agent tokens", () => {
  let dir = "";
  let registry: Registry;
  let stores: Stores;

  afterEach(() => {
    stores?.close();
    registry?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("issues/revokes hashed agent tokens, serves /mcp only via Bearer tokens (never cookies), and enforces tenant isolation", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-ext-mcp-"));
    registry = new Registry(dir);
    stores = new Stores(dir);
    const alice = registry.createUser("alice");
    const bob = registry.createUser("bob");
    const now = Date.now();

    stores.get(alice.id).append([
      makeEvent(
        "unit.found",
        { unit_id: uuidv7(now), text: "RMSNorm normalizes by root mean square without mean subtraction", kind: "fact", rests_on: [], topic: "dl", origin: "told", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now + 1), device_id: "test", ts: now + 1 },
      ),
    ]);
    stores.get(bob.id).append([
      makeEvent(
        "unit.found",
        { unit_id: uuidv7(now + 2), text: "BOB_ONLY_SECRET_CONCEPT_999", kind: "fact", rests_on: [], topic: "secret", origin: "told", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now + 3), device_id: "test", ts: now + 3 },
      ),
    ]);

    const app = createApp({ registry, stores });

    // Log in Alice via browser cookie
    const link = registry.issueLink(alice.id);
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    // Browser cookie MUST NEVER authenticate /mcp!
    const cookieMcp = await app.request("/mcp", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(cookieMcp.status).toBe(401);

    // Issue agent token via authenticated /api/agent-tokens
    const issueRes = await app.request("/api/agent-tokens", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ label: "claude-code" }),
    });
    expect(issueRes.status).toBe(200);
    const { token, record } = (await issueRes.json()) as { token: string; record: { id: string; label: string } };
    expect(token.startsWith("myl_agt_")).toBe(true);
    expect(record.label).toBe("claude-code");

    // Verify raw token is NOT stored in SQLite (only hash!)
    const dbRow = registry.db.prepare("SELECT token_hash FROM agent_tokens WHERE id = ?").get(record.id) as { token_hash: string };
    expect(dbRow.token_hash).not.toBe(token);
    expect(dbRow.token_hash.length).toBe(64);

    // Cross-origin request to /mcp is rejected with 403
    const badOrigin = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(badOrigin.status).toBe(403);

    // Valid Bearer call lists all 4 canonical read tools and searches Alice's memory (never Bob's)
    const listRes = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
    expect(listJson.result.tools.map((t) => t.name).sort()).toEqual([
      "get_learning_snapshot",
      "get_unit_graph",
      "read_thread",
      "search_memory",
    ]);

    const searchAlice = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_memory", arguments: { query: "RMSNorm" } } }),
    });
    expect(searchAlice.status).toBe(200);
    const aBody = (await searchAlice.json()) as { result: { content: { text: string }[] } };
    const aTool = JSON.parse(aBody.result.content[0]!.text) as { ok: boolean; data: { items: unknown[] } };
    expect(aTool.ok).toBe(true);
    expect(aTool.data.items.length).toBe(1);

    const searchBob = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_memory", arguments: { query: "BOB_ONLY_SECRET_CONCEPT_999" } } }),
    });
    const bBody = (await searchBob.json()) as { result: { content: { text: string }[] } };
    const bTool = JSON.parse(bBody.result.content[0]!.text) as { ok: boolean; data: { items: unknown[] } };
    expect(bTool.ok).toBe(true);
    expect(bTool.data.items.length).toBe(0);

    // Revoking token immediately blocks /mcp
    const revRes = await app.request(`/api/agent-tokens/${record.id}`, {
      method: "DELETE",
      headers: { cookie, "content-type": "application/json" },
    });
    expect(revRes.status).toBe(200);

    const afterRevoke = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(afterRevoke.status).toBe(401);
  });
});
