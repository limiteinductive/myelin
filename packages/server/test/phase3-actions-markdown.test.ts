import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, reachesPrerequisite, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import { createExternalTurnLease, defaultGrantsForProfile } from "../src/agent/context.js";
import { emptyStagedTurnPlan, type AgentPrincipal } from "../src/agent/contracts.js";
import { MyelinToolRegistry } from "../src/agent/registry.js";
import { FastJudge } from "../src/judge.js";
import { Registry } from "../src/registry.js";
import { Stores } from "../src/stores.js";

describe("PR 3: 5 staged typed action tools, transitive cycle checks & raw Markdown streaming", () => {
  let dir = "";
  let registry: Registry;
  let stores: Stores;

  afterEach(() => {
    stores?.close();
    registry?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function seedGraph() {
    dir = mkdtempSync(join(tmpdir(), "myelin-pr3-"));
    registry = new Registry(dir);
    stores = new Stores(dir);
    const user = registry.createUser("ben");
    const store = stores.get(user.id);
    const now = Date.now();
    const uA = uuidv7(now);
    const uB = uuidv7(now + 1);
    const uC = uuidv7(now + 2);
    const h1 = uuidv7(now + 3);
    store.append([
      makeEvent("unit.found", { unit_id: uA, text: "Unit A base", kind: "fact", rests_on: [], topic: "math", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 4), device_id: "test", ts: now + 4 }),
      makeEvent("unit.found", { unit_id: uB, text: "Unit B rests on A", kind: "move", rests_on: [uA], topic: "math", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 5), device_id: "test", ts: now + 5 }),
      makeEvent("unit.found", { unit_id: uC, text: "Unit C rests on B", kind: "move", rests_on: [uB], topic: "math", origin: "told", told: false, observe_only: false, message_id: null }, { id: uuidv7(now + 6), device_id: "test", ts: now + 6 }),
      makeEvent("unit.found", { unit_id: h1, text: "Check limiting case k=1", kind: "habit", rests_on: [], topic: null, origin: "observed", told: false, observe_only: true, message_id: null }, { id: uuidv7(now + 7), device_id: "test", ts: now + 7 }),
    ]);
    return { user, store, uA, uB, uC, h1, now };
  }

  it("enforces server guardrails across all 5 staged action tools and rejects transitive DAG cycles", async () => {
    const { user, store, uA, uB, uC, h1, now } = seedGraph();
    const toolReg = new MyelinToolRegistry(stores);

    // Core replay cleanLinks also rejects transitive cycle A -> C (since C -> B -> A already exists).
    expect(reachesPrerequisite(store.state, uC, uA)).toBe(true);
    store.append([
      makeEvent("unit.linked", { unit_id: uA, rests_on: [uC] }, { id: uuidv7(now + 20), device_id: "test", ts: now + 20 }),
    ]);
    expect(store.state.units[uA]?.rests_on).toEqual([]);

    // External agent by default ONLY sees the 4 read tools.
    const extPrincipal: AgentPrincipal = {
      userId: user.id,
      clientId: "ext-1",
      profile: "external_agent",
      grants: defaultGrantsForProfile("external_agent"),
    };
    expect(toolReg.mcpToolsForPrincipal(extPrincipal).map((t) => t.name).sort()).toEqual([
      "get_learning_snapshot",
      "get_unit_graph",
      "read_thread",
      "search_memory",
    ]);

    // Drill coach principal with active CHECK lease.
    const drillPrincipal: AgentPrincipal = {
      userId: user.id,
      clientId: "internal",
      profile: "drill_coach",
      grants: defaultGrantsForProfile("drill_coach"),
    };
    const checkLease = {
      ...createExternalTurnLease(drillPrincipal, now),
      remainingWriteCalls: 20,
      mode: "CHECK" as const,
      learnerText: "At k=1 the term vanishes so M2 = delta * (x_k - mu_k).",
      stagedPlan: emptyStagedTurnPlan(),
    };

    // 1. Impossible states rejected by record_turn_assessment
    const bad1 = await toolReg.dispatch({
      name: "record_turn_assessment",
      rawInput: { closed: true, demonstrated: true, help_given: "solution" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(bad1.ok).toBe(false);
    expect(bad1.error?.code).toBe("BAD_INPUT");

    const bad2 = await toolReg.dispatch({
      name: "record_turn_assessment",
      rawInput: { closed: false, demonstrated: true, help_given: "none" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(bad2.ok).toBe(false);

    // Valid assessment drops non-verbatim annotation while keeping verbatim quote!
    const okAssess = await toolReg.dispatch({
      name: "record_turn_assessment",
      rawInput: {
        closed: true,
        demonstrated: true,
        help_given: "none",
        quality: "fluent",
        annotations: [
          { quote: "At k=1 the term vanishes", note: "Sharp boundary check.", kind: "move" },
          { quote: "hallucinated quote not in learner text", note: "Should be dropped", kind: "slip" },
        ],
      },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(okAssess.ok).toBe(true);
    expect(checkLease.stagedPlan.assessment?.annotations).toHaveLength(1);
    expect(checkLease.stagedPlan.assessment?.annotations[0]?.quote).toBe("At k=1 the term vanishes");

    // 2. link_prerequisite rejects transitive cycle uA rests_on uC, accepts valid edge uC rests_on uA
    const cycleRes = await toolReg.dispatch({
      name: "link_prerequisite",
      rawInput: { unit_id: uA, prerequisite_id: uC },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(cycleRes.ok).toBe(false);
    expect(cycleRes.error?.code).toBe("BAD_INPUT");

    const validLink = await toolReg.dispatch({
      name: "link_prerequisite",
      rawInput: { unit_id: uC, prerequisite_id: uA },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(validLink.ok).toBe(true);
    expect(checkLease.stagedPlan.prereqLinks).toEqual([{ unit_id: uC, prerequisite_id: uA }]);

    // 3. note_habit requires exact observe_only habit_id + verbatim quote
    const badHabitNonObserve = await toolReg.dispatch({
      name: "note_habit",
      rawInput: { habit_id: uA, quote: "At k=1" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(badHabitNonObserve.ok).toBe(false);

    const badHabitQuote = await toolReg.dispatch({
      name: "note_habit",
      rawInput: { habit_id: h1, quote: "not in learner message" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(badHabitQuote.ok).toBe(false);

    const goodHabit = await toolReg.dispatch({
      name: "note_habit",
      rawInput: { habit_id: h1, quote: "At k=1 the term vanishes" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(goodHabit.ok).toBe(true);
    expect(checkLease.stagedPlan.habitsObserved[0]?.habit_id).toBe(h1);

    // 4. adjust_rep forbids outcome adjustment during CHECK, allows in POST_REP
    const badAdj = await toolReg.dispatch({
      name: "adjust_rep",
      rawInput: { kind: "outcome", recommended_grade: "easy", reason: "self-upgrade" },
      principal: drillPrincipal,
      lease: checkLease,
    });
    expect(badAdj.ok).toBe(false);
    expect(badAdj.error?.code).toBe("FORBIDDEN");

    // 5. upsert_unit defaults to candidate and forbids direct commit without unit:commit_direct grant
    const explorePrincipal: AgentPrincipal = {
      userId: user.id,
      clientId: "internal",
      profile: "explore_coach",
      grants: defaultGrantsForProfile("explore_coach"),
    };
    const exploreLease = { ...createExternalTurnLease(explorePrincipal, now), mode: "EXPLORE" as const, stagedPlan: emptyStagedTurnPlan() };
    const badDirect = await toolReg.dispatch({
      name: "upsert_unit",
      rawInput: { text: "Direct write attempt", commit_mode: "direct" },
      principal: explorePrincipal,
      lease: exploreLease,
    });
    expect(badDirect.ok).toBe(false);
    expect(badDirect.error?.code).toBe("FORBIDDEN");

    const okCandidate = await toolReg.dispatch({
      name: "upsert_unit",
      rawInput: { text: "Welford M2 is always nonnegative in floating point" },
      principal: explorePrincipal,
      lease: exploreLease,
    });
    expect(okCandidate.ok).toBe(true);
    expect(exploreLease.stagedPlan.candidateUnits).toHaveLength(1);
    expect(exploreLease.stagedPlan.candidateUnits[0]?.commit_mode).toBe("candidate");
  });

  it("streams raw Markdown prose (single-backslash LaTeX) with staged tools and runs 1 bounded silent repair if record_turn_assessment is omitted", async () => {
    const { user, uA, uC, h1 } = seedGraph();
    const toolReg = new MyelinToolRegistry(stores);

    // Scenario A: Raw Markdown + record_turn_assessment + note_habit + link_prerequisite
    let round = 0;
    const mockFetchPass: typeof fetch = async (_u, init) => {
      round++;
      const req = JSON.parse(String(init?.body ?? "{}")) as { response_format?: unknown };
      // Verify NO response_format json_object in raw Markdown mode!
      expect(req.response_format).toBeUndefined();
      if (round === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "record_turn_assessment",
                        arguments: JSON.stringify({
                          closed: true,
                          demonstrated: true,
                          help_given: "none",
                          quality: "fluent",
                          annotations: [{ quote: "At k=1", note: "Clean sanity check.", kind: "move" }],
                        }),
                      },
                    },
                    {
                      id: "c2",
                      type: "function",
                      function: {
                        name: "note_habit",
                        arguments: JSON.stringify({ habit_id: h1, quote: "At k=1" }),
                      },
                    },
                    {
                      id: "c3",
                      type: "function",
                      function: {
                        name: "link_prerequisite",
                        arguments: JSON.stringify({ unit_id: uC, prerequisite_id: uA }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Round 2: Raw Markdown with single-backslash LaTeX — no JSON wrapper!
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "Clean derivation! You used $\\frac{1}{k}\\sum_{i=1}^k x_i$ and checked $k=1$.",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judgePass = new FastJudge({ apiKey: "or-key", enableJev: false, fetchFn: mockFetchPass, toolRegistry: toolReg });
    const streamed: string[] = [];
    const resPass = await judgePass.check(
      {
        prompt: "Derive Welford's update",
        unitText: "Welford M2 update",
        unitKind: "move",
        depth: "rebuild",
        restsOn: [],
        attempt: "At k=1 M2=0, and in general delta*(x_k - mu_k).",
        latencyMs: 5000,
        hintsUsed: 0,
        agentContext: {
          userId: user.id,
          profile: "drill_coach",
          mode: "CHECK",
          resource: { kind: "attempt", id: "a_md_1" },
        },
      },
      (txt) => streamed.push(txt),
    );
    expect(resPass.ok).toBe(true);
    expect(resPass.grade).toBe("easy");
    expect(resPass.message).toBe("Clean derivation! You used $\\frac{1}{k}\\sum_{i=1}^k x_i$ and checked $k=1$.");
    expect(streamed.at(-1)).toContain("\\frac{1}{k}");
    expect(resPass.habit_observed).toBe("Check limiting case k=1");
    expect(resPass.annotations?.[0]?.quote).toBe("At k=1");
    expect(resPass.prereq_links).toEqual([{ unit_id: uC, prerequisite_id: uA }]);

    // Scenario B: Model writes prose claiming pass WITHOUT calling record_turn_assessment,
    // AND silent repair ALSO omits it -> NEVER infer a pass from prose; keep rep open!
    let omitCalls = 0;
    const mockFetchOmit: typeof fetch = async () => {
      omitCalls++;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Great job, you nailed it!" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const judgeOmit = new FastJudge({ apiKey: "or-key", enableJev: false, fetchFn: mockFetchOmit, toolRegistry: toolReg });
    const resOmit = await judgeOmit.check({
      prompt: "Derive Welford's update",
      unitText: "Welford M2 update",
      unitKind: "move",
      depth: "rebuild",
      restsOn: [],
      attempt: "Some answer",
      latencyMs: 5000,
      hintsUsed: 0,
      agentContext: {
        userId: user.id,
        profile: "drill_coach",
        mode: "CHECK",
        resource: { kind: "attempt", id: "a_md_2" },
      },
    });
    // 1 initial turn + 1 bounded silent repair turn = 2 total calls, and rep stays OPEN (never inferred pass)!
    expect(omitCalls).toBe(2);
    expect(resOmit.ok).toBe(false);
    expect(resOmit.grade).toBe("again");
  });
});
