import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgyAcpClient, type AgyTurnTrace } from "../src/agy-acp.js";
import { AgentSessionManager } from "../src/agent/context.js";
import { MyelinToolRegistry } from "../src/agent/registry.js";
import { initAttemptState, synthesizeLegacyExerciseV2, type ExerciseV2 } from "../src/learning/exercise-contract.js";
import { FastJudge, resolveModelRouting } from "../src/judge.js";
import { InternalMcpServer } from "../src/mcp/server.js";
import type { PerfRecord } from "../src/perf.js";
import { Registry } from "../src/registry.js";
import { Stores } from "../src/stores.js";

function makeFakeAcpServer(dir: string): string {
  const bin = join(dir, "fake-agy-acp.mjs");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let seq = 0;
const sessions = new Map();
const activeTimers = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
  } else if (msg.method === "session/new") {
    const sid = "sess-" + (++seq);
    sessions.set(sid, { modelId: "default", systemAppend: msg.params?._meta?.antigravity?.systemPrompt?.append ?? "", turns: 0 });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: "default", availableModels: [] } } });
  } else if (msg.method === "session/set_model") {
    const s = sessions.get(msg.params?.sessionId);
    if (s) s.modelId = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/close") {
    sessions.delete(msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/cancel") {
    const t = activeTimers.get(msg.params?.sessionId);
    if (t) {
      clearTimeout(t.timer);
      activeTimers.delete(msg.params.sessionId);
      send({ jsonrpc: "2.0", id: t.id, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const s = sessions.get(sid) ?? { modelId: "unknown", turns: 0 };
    s.turns++;
    const blocks = msg.params?.prompt ?? [];
    const text = blocks.find((b) => b.type === "text")?.text ?? "";
    const hasImage = blocks.some((b) => b.type === "image");
    const delayMs = text.includes("SLOW_TURN") && s.modelId !== "gemini-4-hydrogen-low" ? 400 : 10;
    const timer = setTimeout(() => {
      activeTimers.delete(sid);
      const reply = JSON.stringify({
        ok: text.includes("PASS_ME"),
        grade: text.includes("PASS_ME") ? "good" : "again",
        message: "model=" + s.modelId + " sid=" + sid + " turn=" + s.turns + " chars=" + text.length + (hasImage ? " img=1" : "") + (text.includes("<exercise_contract") ? " full_contract" : "") + (text.includes('mode="POST_REP"') ? " post_rep" : ""),
        prompt: "Prompt model=" + s.modelId + " sid=" + sid + " turn=" + s.turns,
        expected_crux: "Expected crux for " + s.modelId,
        starter: null,
        help_level: "step",
        substantive_help: true,
        question: null,
        title: "Test Title",
        suggested_units: [],
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, 20) } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(20) } } } });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: s.turns === 1 ? 4200 : 65,
            cachedReadTokens: s.turns === 1 ? 0 : 4200,
            thoughtTokens: 42,
            outputTokens: 38,
          },
        },
      });
    }, delayMs);
    activeTimers.set(sid, { id: msg.id, timer });
  }
}
`,
    "utf8",
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("AgyAcpClient persistent daemon, stateful KV sessions, concurrency & cancellation", () => {
  it("reuses stateful KV-cached sessions, records token usage, sends native images, and runs independent sessions concurrently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myelin-acp-test-"));
    const bin = makeFakeAcpServer(dir);
    const client = new AgyAcpClient({ binary: bin });
    try {
      await client.warmUp();

      let t1Trace: AgyTurnTrace | undefined;
      const r1 = await client.ask("Turn 1 full context", {
        modelId: "gemini-4-hydrogen-low",
        sessionKey: "drill:att-1",
        systemPrompt: "sys-a",
        onTrace: (t) => {
          t1Trace = t;
        },
      });
      expect(r1).toContain("model=gemini-4-hydrogen-low");
      expect(r1).toContain("turn=1");
      expect(t1Trace?.session_reused).toBe(false);
      expect(t1Trace?.input_tokens).toBe(4200);
      expect(t1Trace?.cache_read_tokens).toBe(0);
      expect(t1Trace?.thinking_tokens).toBe(42);
      expect(client.isSessionWarm("drill:att-1", "gemini-4-hydrogen-low", "sys-a", 1)).toBe(true);

      let t2Trace: AgyTurnTrace | undefined;
      const r2 = await client.ask("short delta", {
        modelId: "gemini-4-hydrogen-low",
        sessionKey: "drill:att-1",
        systemPrompt: "sys-a",
        expectedPriorTurns: 1,
        sketchDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        onTrace: (t) => {
          t2Trace = t;
        },
      });
      expect(r2).toContain("turn=2");
      expect(r2).toContain("img=1");
      expect(t2Trace?.session_reused).toBe(true);
      expect(t2Trace?.input_tokens).toBe(65);
      expect(t2Trace?.cache_read_tokens).toBe(4200);

      // Concurrency: slow background session must NOT block fast foreground session!
      const tStart = Date.now();
      const slowP = client.ask("SLOW_TURN background dream", { modelId: "gemini-4-neon-high" });
      const fastR = await client.ask("fast foreground check", { modelId: "gemini-4-hydrogen-low" });
      const fastElapsed = Date.now() - tStart;
      expect(fastR).toContain("model=gemini-4-hydrogen-low");
      expect(fastElapsed).toBeLessThan(250);
      await slowP;
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels in-flight turns immediately on AbortSignal and recovers cleanly on the next turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myelin-acp-cancel-"));
    const bin = makeFakeAcpServer(dir);
    const client = new AgyAcpClient({ binary: bin });
    try {
      await client.warmUp();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 35);
      const t0 = Date.now();
      await expect(
        client.ask("SLOW_TURN cancel me", {
          modelId: "gemini-4-neon-low",
          sessionKey: "explore:exp-1",
          systemPrompt: "sys-exp",
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(Date.now() - t0).toBeLessThan(200);
      // Session was evicted cleanly on cancel; immediate retry opens a fresh session with 0 stall.
      expect(client.isSessionWarm("explore:exp-1", "gemini-4-neon-low", "sys-exp")).toBe(false);
      const recovered = await client.ask("fresh retry", {
        modelId: "gemini-4-neon-low",
        sessionKey: "explore:exp-1",
        systemPrompt: "sys-exp",
      });
      expect(recovered).toContain("turn=1");
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inherits configured model verbatim across all roles with zero silent downgrades, supports explicit overrides, reuses KV deltas, and prevents bg prompt overwrite", async () => {
    // 1. Pure routing invariant: every role inherits MYELIN_JUDGE_MODEL verbatim unless explicitly overridden.
    const inherited = resolveModelRouting({ llmModel: "agy/gemini-4-neon-low" }, {});
    expect(inherited.drill.model).toBe("agy/gemini-4-neon-low");
    expect(inherited.clarify.model).toBe("agy/gemini-4-neon-low");
    expect(inherited.explore.model).toBe("agy/gemini-4-neon-low");
    expect(inherited.prompt.model).toBe("agy/gemini-4-neon-low");
    expect(inherited.sidecar.model).toBe("agy/gemini-4-neon-low");
    expect(inherited.tidy.model).toBe("agy/gemini-4-neon-low");

    // Explicit cross-provider override resolves its own provider cleanly (not forced onto base provider).
    const mixed = resolveModelRouting(
      { llmModel: "agy/gemini-4-neon-low" },
      { MYELIN_TIDY_MODEL: "google/gemini-2.5-flash-lite", MYELIN_DRILL_MODEL: "agy/gemini-4-neon-medium" },
    );
    expect(mixed.tidy.provider).toBe("openrouter");
    expect(mixed.tidy.model).toBe("google/gemini-2.5-flash-lite");
    expect(mixed.tidy.slug).toBeUndefined();
    expect(mixed.drill.provider).toBe("agy");
    expect(mixed.drill.slug).toBe("gemini-4-neon-medium");

    const dir = mkdtempSync(join(tmpdir(), "myelin-acp-judge-"));
    const bin = makeFakeAcpServer(dir);
    const fetchCalls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      fetchCalls.push(String(url));
      throw new Error("should not call OpenRouter when on agy");
    };
    const judge = new FastJudge({
      apiKey: "openrouter-key-present-in-env",
      llmModel: "agy/gemini-4-neon-low",
      agyBinary: bin,
      fetchFn: mockFetch,
    });
    try {
      // Drill check -> stays on gemini-4-neon-low (zero silent downgrade to hydrogen!), 0 OpenRouter calls.
      const chk = await judge.check({
        sessionKey: "drill:a1",
        prompt: "Derive Poisson from Binomial",
        unitText: "Poisson is the n->inf, p=lambda/n limit of Binomial.",
        unitKind: "result",
        depth: "rebuild",
        attempt: "not sure",
        latencyMs: 5000,
        hintsUsed: 0,
      });
      expect(fetchCalls).toHaveLength(0);
      expect(chk.message).toContain("model=gemini-4-neon-low");
      expect(chk.message).toContain("turn=1");

      // Drill follow-up -> reuses same KV-cached ACP session with tiny delta prompt!
      const fu = await judge.continueRep({
        sessionKey: "drill:a1",
        prompt: "Derive Poisson from Binomial",
        unitText: "Poisson is the n->inf, p=lambda/n limit of Binomial.",
        unitKind: "result",
        depth: "rebuild",
        attempt: "not sure",
        feedback: chk.message,
        turns: [],
        reply: "PASS_ME p = lambda/n",
        latencyMs: 8000,
        hintsUsed: 1,
      });
      expect(fu.ok).toBe(true);
      expect(fu.message).toContain("model=gemini-4-neon-low");
      expect(fu.message).toContain("turn=2");
      const charsMatch = /chars=(\d+)/.exec(fu.message);
      expect(Number(charsMatch?.[1] ?? 9999)).toBeLessThan(350);

      // Clarify -> stays on gemini-4-neon-low AND reuses warm clarify session across turns!
      const cl1 = await judge.clarifyDrill({
        sessionKey: "clarify:a1",
        expectedPriorTurns: 0,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        question: "what is proj_grad?",
        turns: [],
      });
      expect(cl1.message).toContain("model=gemini-4-neon-low");
      expect(cl1.message).toContain("turn=1");

      const cl2 = await judge.clarifyDrill({
        sessionKey: "clarify:a1",
        expectedPriorTurns: 1,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        question: "show ds/dx_i",
        turns: [{ role: "user", text: "what is proj_grad?" }, { role: "assistant", text: cl1.message }],
      });
      expect(cl2.message).toContain("model=gemini-4-neon-low");
      expect(cl2.message).toContain("turn=2");
      const cl2Chars = /chars=(\d+)/.exec(cl2.message);
      expect(Number(cl2Chars?.[1] ?? 9999)).toBeLessThan(350);

      // Exploration -> stays on gemini-4-neon-low, Turn 2 reuses KV delta!
      const exp1 = await judge.explore({
        sessionKey: "explore:e1",
        initial: "Explain linear attention",
        turns: [],
        activeHabits: [],
      });
      expect(exp1.message).toContain("model=gemini-4-neon-low");
      expect(exp1.message).toContain("turn=1");

      const exp2 = await judge.explore({
        sessionKey: "explore:e1",
        initial: "Explain linear attention",
        turns: [{ role: "assistant", text: exp1.message }],
        reply: "oh wow ok",
        activeHabits: [],
      });
      expect(exp2.message).toContain("model=gemini-4-neon-low");
      expect(exp2.message).toContain("turn=2");
      const exp2Chars = /chars=(\d+)/.exec(exp2.message);
      expect(Number(exp2Chars?.[1] ?? 9999)).toBeLessThan(60);

      // Async sidecar inherits gemini-4-neon-low
      const title = await judge.generateExploreTitle({
        userText: "Explain linear attention",
        coachMessage: exp1.message,
      });
      expect(title).toBe("Test Title");

      // Tidy inherits gemini-4-neon-low on agy at $0 cost without hitting OpenRouter
      const tidied = await judge.tidyInput("def foo(x):\n ret x");
      expect(fetchCalls).toHaveLength(0);
      expect(tidied.text).toBeTruthy();

      // Both foreground and background promptFor use the exact same configured prompt model (gemini-4-neon-low).
      const fgPrompt = await judge.promptFor(
        { id: "u-fg", text: "unit text", kind: "result" },
        [],
        "recall",
        {},
        false,
      );
      expect(fgPrompt).toContain("model=gemini-4-neon-low");

      // Unified attempt session: Ask -> Submit (miss) -> Ask -> Submit (pass) -> Post-Rep follow-up
      // ALL share ONE ACP sessionKey & ONE system prompt with monotonic turns 1..5 and tiny delta prompts!
      const unifiedKey = "attempt:u1:att-unified";
      const bigContext = `Prefers explicit index notation. ${"x".repeat(400)}`;

      const u1 = await judge.clarifyDrill({
        sessionKey: unifiedKey,
        expectedPriorTurns: 0,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        question: "what is s?",
        turns: [],
        learnerMemory: bigContext,
      });
      const sidMatch = /sid=(sess-\d+)/.exec(u1.message);
      expect(sidMatch?.[1]).toBeTruthy();
      expect(u1.message).toContain("turn=1");
      expect(u1.message).toContain("full_contract");

      const u2 = await judge.check({
        sessionKey: unifiedKey,
        expectedPriorTurns: 1,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        unitKind: "concept",
        depth: "recall",
        attempt: "sum(g * x_hat)",
        learnerMemory: bigContext,
        latencyMs: 5000,
        hintsUsed: 0,
      });
      expect(u2.ok).toBe(false);
      expect(u2.message).toContain(`sid=${sidMatch![1]}`);
      expect(u2.message).toContain("turn=2");
      expect(Number(/chars=(\d+)/.exec(u2.message)?.[1] ?? 9999)).toBeLessThan(350);

      const u3 = await judge.clarifyDrill({
        sessionKey: unifiedKey,
        expectedPriorTurns: 2,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        question: "why divide by D?",
        turns: [],
        learnerMemory: bigContext,
      });
      expect(u3.message).toContain(`sid=${sidMatch![1]}`);
      expect(u3.message).toContain("turn=3");
      expect(Number(/chars=(\d+)/.exec(u3.message)?.[1] ?? 9999)).toBeLessThan(350);

      const u4 = await judge.continueRep({
        sessionKey: unifiedKey,
        expectedPriorTurns: 3,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        unitKind: "concept",
        depth: "recall",
        attempt: "sum(g * x_hat)",
        feedback: u2.message,
        turns: [],
        reply: "PASS_ME because ||x_hat||^2 = D so mean(-1)",
        learnerMemory: bigContext,
        latencyMs: 7000,
        hintsUsed: 1,
      });
      expect(u4.ok).toBe(true);
      expect(u4.message).toContain(`sid=${sidMatch![1]}`);
      expect(u4.message).toContain("turn=4");
      expect(Number(/chars=(\d+)/.exec(u4.message)?.[1] ?? 9999)).toBeLessThan(350);

      // Post-rep follow-up reuses the EXACT SAME warm session after pass (not closed on pass!)
      const u5 = await judge.postRepFollowUp({
        sessionKey: unifiedKey,
        expectedPriorTurns: 4,
        exercise: synthesizeLegacyExerciseV2({
          unitId: "u", unitText: "LayerNorm projection uses mean(-1)", unitKind: "concept",
          depth: "recall", modality: "direct", prompt: "Derive LayerNorm grad",
        }),
        learnerMemory: bigContext,
        reply: "How does this compare to RMSNorm?",
        grade: "hard",
      });
      expect(u5.message).toContain(`sid=${sidMatch![1]}`);
      expect(u5.message).toContain("turn=5");
      expect(u5.message).toContain("post_rep");
      expect(u5.message).not.toContain("full_contract");
      expect(Number(/chars=(\d+)/.exec(u5.message)?.[1] ?? 9999)).toBeLessThan(350);

      // Atomic ACP delta safety: if a cached session is closed/evicted before turn 2, ACP sends the full prompt (never an orphan delta).
      judge.closeSession("clarify:a1");
      const cl3 = await judge.clarifyDrill({
        sessionKey: "clarify:a1",
        expectedPriorTurns: 2,
        prompt: "Derive LayerNorm grad",
        unitText: "LayerNorm projection uses mean(-1)",
        question: "one more check",
        turns: [
          { role: "user", text: "what is proj_grad?" },
          { role: "assistant", text: cl1.message },
          { role: "user", text: "show ds/dx_i" },
          { role: "assistant", text: cl2.message },
        ],
      });
      expect(cl3.message).toContain("turn=1");
      const cl3Chars = /chars=(\d+)/.exec(cl3.message);
      expect(Number(cl3Chars?.[1] ?? 0)).toBeGreaterThan(150);
    } finally {
      judge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs validated single-pass on ACP (1-pass hit, warm-session mismatch rewrite preserving acknowledgedTurns, and clarify)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myelin-acp-singlepass-"));
    const bin = join(dir, "fake-acp-singlepass.mjs");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let seq = 0;
const sessions = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    const sid = "sp-" + (++seq);
    sessions.set(sid, { turns: 0 });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: "default", availableModels: [] } } });
  } else if (msg.method === "session/set_model" || msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const s = sessions.get(sid) ?? { turns: 0 };
    s.turns++;
    const text = (msg.params?.prompt ?? []).find((b) => b.type === "text")?.text ?? "";
    let reply = "";
    if (text.includes("<server_directive")) {
      reply = "Rewritten final explanation sid=" + sid + " turn=" + s.turns + " compact=" + (text.length < 700 ? "1" : "0");
    } else if (text.includes("HIT_CONFIRM")) {
      reply = JSON.stringify({
        speech_act: "attempt",
        observations: [{ criterion_id: "c1", judgment: "met", quote: "HIT_CONFIRM drops mean" }],
        proposed_directive: "confirm",
        quality: "solid",
        message: "Clean single-pass confirm sid=" + sid + " turn=" + s.turns,
      });
    } else if (text.includes("MISMATCH_PROBE_LIMIT")) {
      reply = JSON.stringify({
        speech_act: "attempt",
        observations: [{ criterion_id: "c1", judgment: "contradicted", quote: "MISMATCH_PROBE_LIMIT" }],
        proposed_directive: "ask_one",
        target_criterion_id: "c1",
        message: "LEAKED_WRONG_DIRECTIVE_DRAFT?",
      });
    } else if (text.includes("CLARIFY_NOTATION")) {
      reply = JSON.stringify({
        help_given: "none",
        proposed_directive: "clarify_keep_open",
        message: "Clarified notation sid=" + sid + " turn=" + s.turns,
      });
    } else if (text.includes("POST_REWRITE_FOLLOWUP")) {
      reply = JSON.stringify({
        speech_act: "attempt",
        observations: [{ criterion_id: "c1", judgment: "met", quote: "POST_REWRITE_FOLLOWUP" }],
        proposed_directive: "confirm",
        quality: "solid",
        message: "Still warm after rewrite sid=" + sid + " turn=" + s.turns,
      });
    } else {
      reply = JSON.stringify({
        speech_act: "attempt",
        observations: [{ criterion_id: "c1", judgment: "open" }],
        proposed_directive: "ask_one",
        target_criterion_id: "c1",
        message: "Try explaining why sid=" + sid + " turn=" + s.turns + "?",
      });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: s.turns === 1 ? 5000 : 120, cachedReadTokens: s.turns === 1 ? 0 : 5000, thoughtTokens: 100, outputTokens: 40 },
      },
    });
  }
}
`,
      "utf8",
    );
    chmodSync(bin, 0o755);

    const reg = new Registry(dir);
    const user = reg.createUser("sp_user");
    const stores = new Stores(dir);
    const registry = new MyelinToolRegistry(stores);
    const sessions = new AgentSessionManager();
    const mcp = new InternalMcpServer(registry, sessions);
    await mcp.start();

    const judge = new FastJudge({
      llmModel: "agy/gemini-4-neon-medium",
      agyBinary: bin,
      toolRegistry: registry,
      mcpServer: mcp,
    });
    const ex: ExerciseV2 = {
      version: 2,
      id: "ex_sp_1",
      depth: "explain",
      modality: "direct",
      unitIds: ["u_sp"],
      public: {
        setup: "RMSNorm vs LayerNorm.",
        requests: [{ id: "r1", text: "Why does RMSNorm skip mean subtraction?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [{ id: "c1", requestId: "r1", unitId: "u_sp", accepts: "Drops mean centering so only one reduction is needed." }],
    };

    try {
      // 1. Single-pass HIT: 1 ACP turn, validated prose emitted once, single_pass="hit".
      const hitDeltas: string[] = [];
      let hitPerf: PerfRecord | undefined;
      const hitRes = await judge.check(
        {
          sessionKey: `attempt:${user.id}:att_hit`,
          prompt: "Why does RMSNorm skip mean subtraction?",
          unitId: "u_sp",
          unitText: "RMSNorm drops mean centering.",
          unitKind: "mechanism",
          depth: "explain",
          attempt: "HIT_CONFIRM drops mean centering.",
          exercise: ex,
          attemptState: initAttemptState(ex, 0),
          latencyMs: 4000,
          hintsUsed: 0,
          agentContext: {
            userId: user.id,
            profile: "drill_coach",
            resource: { kind: "attempt", id: "att_hit" },
            mode: "CHECK",
            expectedRevision: 0,
          },
        },
        (d) => hitDeltas.push(d),
        (p) => {
          hitPerf = p;
        },
      );
      expect(hitRes.ok).toBe(true);
      expect(hitRes.grade).toBe("good");
      const hitSid = /sid=(sp-\d+)/.exec(hitRes.message)?.[1];
      expect(hitSid).toBeTruthy();
      expect(hitRes.message).toBe(`Clean single-pass confirm sid=${hitSid} turn=1`);
      expect(hitDeltas).toEqual([`Clean single-pass confirm sid=${hitSid} turn=1`]);
      expect(hitPerf?.single_pass).toBe("hit");

      // 2. Single-pass CLARIFY on same attempt session: reuses warm session (same sid, turn=2)!
      let clarPerf: PerfRecord | undefined;
      const clarRes = await judge.clarifyDrill(
        {
          sessionKey: `attempt:${user.id}:att_hit`,
          expectedPriorTurns: 1,
          prompt: "Why does RMSNorm skip mean subtraction?",
          unitId: "u_sp",
          unitText: "RMSNorm drops mean centering.",
          unitKind: "mechanism",
          depth: "explain",
          question: "CLARIFY_NOTATION what is d?",
          turns: [],
          exercise: ex,
          attemptState: initAttemptState(ex, 0),
          agentContext: {
            userId: user.id,
            profile: "drill_coach",
            resource: { kind: "attempt", id: "att_hit" },
            mode: "CLARIFY",
            expectedRevision: 0,
          },
        },
        undefined,
        (p) => {
          clarPerf = p;
        },
      );
      expect(clarRes.message).toBe(`Clarified notation sid=${hitSid} turn=2`);
      expect(clarRes.substantive_help).toBe(false);
      expect(clarPerf?.single_pass).toBe("hit");
      expect(clarPerf?.session_reused).toBe(true);

      // 3. Directive MISMATCH (probe_limit): Pass 1 draft MUST NOT leak; Pass 2 warm-session rewrite runs on SAME session
      //    with compact delta AND preserves acknowledgedTurns so a subsequent logical turn STILL reuses the warm session!
      const misDeltas: string[] = [];
      let misPerf: PerfRecord | undefined;
      const exhaustedState = { ...initAttemptState(ex, 0), probesIssued: 1 };
      const misRes = await judge.check(
        {
          sessionKey: `attempt:${user.id}:att_mis`,
          prompt: "Why does RMSNorm skip mean subtraction?",
          unitId: "u_sp",
          unitText: "RMSNorm drops mean centering.",
          unitKind: "mechanism",
          depth: "explain",
          attempt: "MISMATCH_PROBE_LIMIT wrong claim",
          exercise: ex,
          attemptState: exhaustedState,
          latencyMs: 5000,
          hintsUsed: 0,
          agentContext: {
            userId: user.id,
            profile: "drill_coach",
            resource: { kind: "attempt", id: "att_mis" },
            mode: "CHECK",
            expectedRevision: 0,
          },
        },
        (d) => misDeltas.push(d),
        (p) => {
          misPerf = p;
        },
      );
      expect(misRes.ok).toBe(true);
      expect(misRes.grade).toBe("again");
      expect(misRes.decision?.directive.kind).toBe("teach_then_close");
      expect(misDeltas.some((d) => d.includes("LEAKED_WRONG_DIRECTIVE_DRAFT"))).toBe(false);
      const misSid = /sid=(sp-\d+)/.exec(misRes.message)?.[1];
      expect(misSid).toBeTruthy();
      expect(misSid).not.toBe(hitSid);
      expect(misRes.message).toBe(`Rewritten final explanation sid=${misSid} turn=2 compact=1`);
      expect(misPerf?.single_pass).toBe("rewrite");

      // Verify acknowledgedTurns was NOT double-incremented by the internal Pass-2 rewrite:
      // logical turn 2 (expectedPriorTurns=1) MUST reuse misSid (turn=3), NOT cold-open a new session!
      let nextPerf: PerfRecord | undefined;
      const afterRewrite = await judge.continueRep(
        {
          sessionKey: `attempt:${user.id}:att_mis`,
          expectedPriorTurns: 1,
          prompt: "Why does RMSNorm skip mean subtraction?",
          unitId: "u_sp",
          unitText: "RMSNorm drops mean centering.",
          unitKind: "mechanism",
          depth: "explain",
          attempt: "MISMATCH_PROBE_LIMIT wrong claim",
          feedback: misRes.message,
          turns: [],
          reply: "POST_REWRITE_FOLLOWUP drops mean",
          exercise: ex,
          attemptState: initAttemptState(ex, 0),
          latencyMs: 4000,
          hintsUsed: 0,
          agentContext: {
            userId: user.id,
            profile: "drill_coach",
            resource: { kind: "attempt", id: "att_mis" },
            mode: "CHECK",
            expectedRevision: 0,
          },
        },
        undefined,
        (p) => {
          nextPerf = p;
        },
      );
      expect(afterRewrite.ok).toBe(true);
      expect(afterRewrite.message).toBe(`Still warm after rewrite sid=${misSid} turn=3`);
      expect(nextPerf?.session_reused).toBe(true);
      expect(nextPerf?.single_pass).toBe("hit");
    } finally {
      judge.close();
      await mcp.close();
      stores.close();
      reg.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
