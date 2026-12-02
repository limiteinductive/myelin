import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyState, fsrsScheduler, makeEvent, replay, uuidv7, type MyelinEvent } from "@myelin/core";
import { handleGetLearningSnapshot } from "../src/agent/reads.js";
import { createApp } from "../src/app.js";
import { FastJudge } from "../src/judge.js";
import {
  decideAttemptTurn,
  demonstratedCompanionUnitIds,
  initAttemptState,
  validateExerciseV2,
  type ExerciseV2,
} from "../src/learning/exercise-contract.js";
import {
  deriveTopicClusters,
  isSynthesisEligibleUnit,
  planPracticeSitting,
  rankDrillCandidates,
  selectSynthesisCompanion,
} from "../src/learning/sitting-planner.js";
import { Registry } from "../src/registry.js";
import { computeCalibratedIntervals, hasPendingMcqProductionCheck, isScoreDue, pickDrillDepth, type RwkvUnitScore } from "../src/rwkv.js";
import { Stores } from "../src/stores.js";

function makeScore(
  unit_id: string,
  overrides: Partial<RwkvUnitScore> = {},
): RwkvUnitScore {
  return {
    unit_id,
    p_imm: overrides.p_imm ?? 0.5,
    p_rating: overrides.p_rating ?? [0.1, 0.2, 0.5, 0.2],
    next_in_ms: overrides.next_in_ms ?? 0,
    reviews: overrides.reviews ?? 0,
    ...(overrides.scheduled_interval_ms !== undefined ? { scheduled_interval_ms: overrides.scheduled_interval_ms } : {}),
    ...(overrides.schedule_kind !== undefined ? { schedule_kind: overrides.schedule_kind } : {}),
  };
}

describe("Practice sitting planner, due eligibility, concurrency, and truthful synthesis credit", () => {
  let dir = "";
  let registry: Registry | null = null;
  let stores: Stores | null = null;

  afterEach(() => {
    stores?.close();
    registry?.close();
    stores = null;
    registry = null;
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  it("gives calibrated next_in_ms precedence across Practice queue, /api/progress, and agent snapshot during a first-contact preliminary miss cooldown", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-due-parity-"));
    registry = new Registry(join(dir, "registry.sqlite"));
    stores = new Stores(join(dir, "users"));
    const user = registry.createUser("learner");
    const link = registry.issueLink(user.id);
    const store = stores.get(user.id);

    const now = Date.now();
    const uId = uuidv7(now - 5_000);
    store.append([
      makeEvent(
        "unit.found",
        {
          unit_id: uId,
          text: "Implement stable row-wise log-softmax in PyTorch.",
          kind: "move",
          topic: "Numerical",
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now - 5_000), device_id: "server:drill", ts: now - 5_000 },
      ),
      makeEvent(
        "unit.probed",
        {
          unit_id: uId,
          depth: "recall",
          slot: "seam",
          prompt: "Gate question",
          answer_message_id: null,
          grade: "again",
          corrected_grade: null,
          hints: 0,
          latency_ms: 4_000,
          scheduler: "rwkv",
          predicted_recall: 0,
          modality: "mcq",
          mcq_role: "preliminary",
          mcq_outcome: "wrong",
          mcq_item_id: "gate-1",
          mcq_choice_id: "c2",
        },
        { id: uuidv7(now - 1_000), device_id: "server:drill", ts: now - 1_000 },
      ),
    ]);
    store.catchUp();

    const cal = computeCalibratedIntervals(store.state, now).get(uId)!;
    expect(cal.reviews).toBe(0);
    expect(cal.next_in_ms).toBeGreaterThan(18 * 60_000);
    expect(isScoreDue(makeScore(uId, { reviews: cal.reviews, next_in_ms: cal.next_in_ms, p_imm: 0 }))).toBe(false);

    const app = createApp({ registry, stores, judge: new FastJudge({}), dataDir: dir });
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authed = { cookie };

    const qData = (await (await app.request("/api/drill/queue", { headers: authed })).json()) as {
      total_due: number;
      items: { unit_id: string; due: boolean }[];
    };
    const pData = (await (await app.request("/api/progress", { headers: authed })).json()) as {
      backlog: { due: { total: number }; due_later_today: number };
    };
    const snapRes = handleGetLearningSnapshot(store, {});
    const snapDue = (snapRes.data as { counts: { due: number } }).counts.due;

    // All three consumers agree: 0 due now (1 due later today) during the 20m cooldown!
    expect(qData.total_due).toBe(0);
    expect(qData.items.find((i) => i.unit_id === uId)?.due).toBe(false);
    expect(pData.backlog.due.total).toBe(0);
    expect(pData.backlog.due_later_today).toBe(1);
    expect(snapDue).toBe(0);
  });

  it("derives topic clusters cleanly without mutating unit.topic, mixes 5/2/1 slots with warm-up MCQs first, and preserves compression tie-breaker", () => {
    const t0 = 1_790_000_000_000;
    const events: MyelinEvent[] = [];
    let seq = 1;
    const unitIds: string[] = [];

    for (let i = 0; i < 7; i++) {
      const id = uuidv7(t0 + i * 1000);
      unitIds.push(id);
      const isStale = i >= 5;
      const topic =
        i % 2 === 0
          ? "RMSNorm vs LayerNorm"
          : i === 1
            ? "RMSNorm vs LayerNorm & Welford's variance"
            : "QK-Norm & logit bounds";
      events.push(
        makeEvent(
          "unit.found",
          {
            unit_id: id,
            text: `Reviewed concept ${i} on normalization geometry.`,
            kind: i < 2 ? "distinction" : "move",
            topic,
            rests_on: [],
            origin: "need",
            told: false,
            observe_only: false,
            message_id: null,
          },
          { id: uuidv7(t0 + i * 1000), device_id: "server:drill", ts: t0 + i * 1000, seq: seq++ },
        ),
        makeEvent(
          "unit.probed",
          {
            unit_id: id,
            depth: "recall",
            slot: "seam",
            prompt: `Prompt ${i}`,
            answer_message_id: null,
            grade: isStale ? "good" : "again",
            corrected_grade: null,
            hints: 0,
            latency_ms: 5000,
            scheduler: "rwkv",
            predicted_recall: 0.4,
          },
          {
            id: uuidv7(isStale ? t0 + 20_000 + i : t0 + 500_000 + i),
            device_id: "server:drill",
            ts: isStale ? t0 + 20_000 + i : t0 + 500_000 + i,
            seq: seq++,
          },
        ),
      );
    }

    const uFreshId = uuidv7(t0 + 9_000);
    const noisyTopic = "Because RMSNorm ($\\gamma = 1$) projects $x$ onto a sphere of radius $\\sqrt{d}$";
    events.push(
      makeEvent(
        "unit.found",
        {
          unit_id: uFreshId,
          text: "In μP, Adam's hidden weight updates scale as 1/fan_in.",
          kind: "concept",
          topic: noisyTopic,
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(t0 + 9_000), device_id: "server:drill", ts: t0 + 9_000, seq: seq++ },
      ),
    );

    const state = replay(events, fsrsScheduler(), emptyState(fsrsScheduler()));
    const units = Object.values(state.units);
    const scores = new Map<string, RwkvUnitScore>();
    const dueIds = new Set<string>();
    for (let i = 0; i < unitIds.length; i++) {
      const id = unitIds[i]!;
      const isStale = i >= 5;
      scores.set(id, makeScore(id, { p_imm: isStale ? 0.65 : 0.1 + i * 0.05, next_in_ms: 0, reviews: 1 }));
      dueIds.add(id);
    }
    scores.set(uFreshId, makeScore(uFreshId, { p_imm: 0, next_in_ms: 0, reviews: 0 }));
    dueIds.add(uFreshId);

    const clusters = deriveTopicClusters(units);
    expect(state.units[uFreshId]!.topic).toBe(noisyTopic);
    expect(clusters.get(unitIds[0]!)).toBe(clusters.get(unitIds[1]!));

    const plan = planPracticeSitting(units, state, scores, dueIds, { cap: 8, now: t0 + 1_000_000 });
    expect(plan).toHaveLength(8);
    expect(plan.filter((s) => s.bucket === "urgency")).toHaveLength(5);
    expect(plan.filter((s) => s.bucket === "coverage")).toHaveLength(2);
    expect(plan.filter((s) => s.bucket === "fresh")).toHaveLength(1);
    expect(plan.some((s) => s.unit_id === uFreshId)).toBe(true);

    const firstNonStandaloneIdx = plan.findIndex((s) => s.planned_role !== "standalone");
    expect(firstNonStandaloneIdx).toBeGreaterThanOrEqual(2);
    for (let i = firstNonStandaloneIdx; i < plan.length; i++) {
      expect(plan[i]!.planned_role).not.toBe("standalone");
    }

    // Verify compression tie-breaker in rankDrillCandidates: a due, well-recalled prerequisite (p_imm >= 0.85)
    // does NOT block its dependent, allowing the dependent to win the tie-breaker over an equally urgent peer.
    const uAnc = uuidv7(t0 + 20_000);
    const uComp = uuidv7(t0 + 21_000);
    const uPeer = uuidv7(t0 + 22_000);
    const compEvents = [
      makeEvent("unit.found", { unit_id: uAnc, text: "Ancestor foundation", kind: "concept", topic: "Math", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0 + 20_000), device_id: "server:drill", ts: t0 + 20_000, seq: 1 }),
      makeEvent("unit.found", { unit_id: uComp, text: "Compound using ancestor", kind: "move", topic: "Math", rests_on: [uAnc], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0 + 21_000), device_id: "server:drill", ts: t0 + 21_000, seq: 2 }),
      makeEvent("unit.found", { unit_id: uPeer, text: "Standalone peer", kind: "move", topic: "Math", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0 + 22_000), device_id: "server:drill", ts: t0 + 22_000, seq: 3 }),
    ];
    const compState = replay(compEvents, fsrsScheduler(), emptyState(fsrsScheduler()));
    const compScores = new Map<string, RwkvUnitScore>([
      [uAnc, makeScore(uAnc, { p_imm: 0.88, next_in_ms: 0, reviews: 2 })],
      [uComp, makeScore(uComp, { p_imm: 0.52, next_in_ms: 0, reviews: 2 })],
      [uPeer, makeScore(uPeer, { p_imm: 0.50, next_in_ms: 0, reviews: 2 })],
    ]);
    const ranked = rankDrillCandidates(Object.values(compState.units), compState, compScores);
    expect(ranked[0]!.id).toBe(uComp);
  });

  it("blocks companion credit on equivalent_proof / legacy propagation, requires affirmative companion observation, and preserves historical in_context probes", () => {
    const t0 = 1_790_000_000_000;
    const uA = uuidv7(t0);
    const uB = uuidv7(t0 + 1);
    const uUntested = uuidv7(t0 + 2);
    const uHistoricalInContext = uuidv7(t0 + 3);

    const validSynth = validateExerciseV2(
      {
        public: {
          setup: "Consider broadcasting a bias vector $b$ across batch dimension $B$.",
          requests: [{ id: "r1", text: "Explain which axis is reduced and why.", deliverable: "causal_explanation" }],
        },
        required: [
          { id: "c1", requestId: "r1", unitId: uA, accepts: "Identify the broadcasted axis where input was replicated." },
          { id: "c2", requestId: "r1", unitId: uB, accepts: "Sum upstream gradients over the replicated axis by multivariable chain rule." },
        ],
      },
      {
        depth: "explain",
        modality: "synthesis",
        primaryUnitId: uA,
        bundledUnitIds: [uB],
        defaultDeliverable: "causal_explanation",
      },
    ) as ExerciseV2;
    expect(validSynth).not.toBeNull();

    // 1. Primary-only `equivalent_proof` (even followed by a quoteless companion `met` judgment!) must NOT award companion credit!
    const eqDecision = decideAttemptTurn({
      exercise: validSynth,
      prevState: initAttemptState(validSynth, 0),
      mode: "CHECK",
      turnId: "t1",
      learnerText: "Batch axis is replicated by counterexample.",
      observations: [
        { criterion_id: "c1", judgment: "met", quote: "Batch axis is replicated", equivalent_proof: true },
        { criterion_id: "c2", judgment: "met" }, // dropped/nonverbatim quote cannot upgrade propagated origin to "observed"
      ],
      clientHints: 0,
    });
    expect(demonstratedCompanionUnitIds(validSynth, uA, eqDecision.nextState)).toEqual([]);

    // 2. `legacyDemonstrated` fallback must NOT award companion credit!
    const legacyDecision = decideAttemptTurn({
      exercise: validSynth,
      prevState: initAttemptState(validSynth, 0),
      mode: "CHECK",
      turnId: "t1",
      learnerText: "Sum over batch.",
      observations: [],
      legacyDemonstrated: true,
      clientHints: 0,
    });
    expect(demonstratedCompanionUnitIds(validSynth, uA, legacyDecision.nextState)).toEqual([]);

    // 3. Affirmative observations on BOTH criteria DO earn companion credit!
    const bothDecision = decideAttemptTurn({
      exercise: validSynth,
      prevState: initAttemptState(validSynth, 0),
      mode: "CHECK",
      turnId: "t1",
      learnerText: "Batch axis is replicated; chain rule sums gradients over that axis.",
      observations: [
        { criterion_id: "c1", judgment: "met", quote: "Batch axis is replicated" },
        { criterion_id: "c2", judgment: "met", quote: "chain rule sums gradients over that axis" },
      ],
      clientHints: 0,
    });
    expect(demonstratedCompanionUnitIds(validSynth, uA, bothDecision.nextState)).toEqual([uB]);

    // 4. `companion_credit: true` on an untouched unit does NOT advance FSRS or promote depth,
    //    whereas a genuine historical direct `slot: "in_context"` probe DOES retain direct review semantics!
    const evMix = [
      makeEvent("unit.found", { unit_id: uUntested, text: "Untested companion", kind: "concept", topic: "Broadcasting", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0), device_id: "server:drill", ts: t0, seq: 1 }),
      makeEvent("unit.probed", { unit_id: uUntested, depth: "recall", slot: "in_context", prompt: "combo", answer_message_id: null, grade: "hard", corrected_grade: null, hints: 0, latency_ms: 5000, scheduler: "rwkv", predicted_recall: 0, companion_credit: true }, { id: uuidv7(t0 + 5000), device_id: "server:drill", ts: t0 + 5000, seq: 2 }),
      makeEvent("unit.found", { unit_id: uHistoricalInContext, text: "Historical direct in-context unit", kind: "concept", topic: "Math", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0 + 6000), device_id: "server:drill", ts: t0 + 6000, seq: 3 }),
      makeEvent("unit.probed", { unit_id: uHistoricalInContext, depth: "recall", slot: "in_context", prompt: "tutor direct ask", answer_message_id: null, grade: "good", corrected_grade: null, hints: 0, latency_ms: 5000, scheduler: "fsrs-6", predicted_recall: 0 }, { id: uuidv7(t0 + 7000), device_id: "server:drill", ts: t0 + 7000, seq: 4 }),
    ];
    const stMix = replay(evMix, fsrsScheduler(), emptyState(fsrsScheduler()));
    expect(stMix.units[uUntested]!.memory_reviews).toBe(0);
    expect(pickDrillDepth(stMix.units[uUntested]!, stMix)).toBe("recall");
    expect(computeCalibratedIntervals(stMix, t0 + 8000).get(uUntested)!.reviews).toBe(0);
    // Genuine historical direct `in_context` probe preserved (and clears pending MCQ check)!
    expect(stMix.units[uHistoricalInContext]!.memory_reviews).toBe(1);
    expect(stMix.units[uHistoricalInContext]!.first_success_at).toBe(t0 + 7000);
    expect(pickDrillDepth(stMix.units[uHistoricalInContext]!, stMix)).toBe("explain");
    expect(hasPendingMcqProductionCheck(stMix.units[uHistoricalInContext]!, stMix)).toBe(false);

    // 5. Companion selection picks mature due companion in same cluster.
    const evMature = [
      makeEvent("unit.found", { unit_id: uA, text: "Broadcasting replicates size-1 axes.", kind: "concept", topic: "Broadcasting", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0), device_id: "server:drill", ts: t0, seq: 1 }),
      makeEvent("unit.found", { unit_id: uB, text: "Backward through broadcast sums gradients.", kind: "concept", topic: "Broadcasting", rests_on: [uA], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(t0 + 1), device_id: "server:drill", ts: t0 + 1, seq: 2 }),
      makeEvent("unit.probed", { unit_id: uA, depth: "recall", slot: "seam", prompt: "pA", answer_message_id: null, grade: "good", corrected_grade: null, hints: 0, latency_ms: 5000, scheduler: "rwkv", predicted_recall: 0.5 }, { id: uuidv7(t0 + 1000), device_id: "server:drill", ts: t0 + 1000, seq: 3 }),
      makeEvent("unit.probed", { unit_id: uB, depth: "recall", slot: "seam", prompt: "pB", answer_message_id: null, grade: "good", corrected_grade: null, hints: 0, latency_ms: 5000, scheduler: "rwkv", predicted_recall: 0.5 }, { id: uuidv7(t0 + 2000), device_id: "server:drill", ts: t0 + 2000, seq: 4 }),
    ];
    const stMature = replay(evMature, fsrsScheduler(), emptyState(fsrsScheduler()));
    const scoreMap = new Map<string, RwkvUnitScore>([
      [uA, makeScore(uA, { p_imm: 0.6, next_in_ms: 0, reviews: 1 })],
      [uB, makeScore(uB, { p_imm: 0.65, next_in_ms: 0, reviews: 1 })],
    ]);
    expect(isSynthesisEligibleUnit(stMature.units[uA]!, stMature, scoreMap.get(uA))).toBe(true);
    expect(
      selectSynthesisCompanion(stMature.units[uA]!, Object.values(stMature.units), stMature, scoreMap, {
        sittingIds: [uA, uB],
      })?.id,
    ).toBe(uB);
  });

  it("coalesces concurrent MCQ generation, returns the single active attempt under simultaneous /next & /issue, and honors planned_role=none", async () => {
    dir = mkdtempSync(join(tmpdir(), "myelin-planner-race-"));
    registry = new Registry(join(dir, "registry.sqlite"));
    stores = new Stores(join(dir, "users"));
    const user = registry.createUser("learner");
    const link = registry.issueLink(user.id);

    let mcqGenCalls = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.includes("blind verifier")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ chosen_id: "a", reason: "Uniquely true." }) } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (bodyStr.includes("competitive 3- or 4-choice MCQ")) {
        mcqGenCalls++;
        await new Promise((r) => setTimeout(r, 35));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    prompt: "Does zero covariance imply statistical independence?",
                    expected_crux: "No, nonlinear dependence can still have zero covariance.",
                    choices: [
                      { id: "a", text: "No — zero covariance only rules out linear association." },
                      { id: "b", text: "Yes — for every pair of finite-variance variables." },
                      { id: "c", text: "Only when both variables have positive mean." },
                    ],
                    correct_id: "a",
                    explanation: "Symmetric nonlinear relationships like $Y=X^2$ have zero covariance yet are dependent.",
                    why_wrong: {
                      b: "Nonlinear dependence can still yield $\\operatorname{Cov}(X,Y)=0$.",
                      c: "Mean shifts do not change covariance or independence.",
                    },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  public: {
                    setup: "Suppose $X$ and $Y$ have zero covariance.",
                    requests: [{ id: "r1", text: "Must they be independent?", deliverable: "causal_explanation" }],
                  },
                  required: [{ id: "c1", requestId: "r1", unitId: "placeholder", accepts: "No, nonlinear dependence can have zero covariance." }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judge = new FastJudge({ apiKey: "test-key", fetchFn: mockFetch });
    const app = createApp({ registry, stores, judge, dataDir: dir });
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authed = (headers: Record<string, string> = {}) => ({ cookie, ...headers });

    const store = stores.get(user.id);
    const now = Date.now();
    const u1 = uuidv7(now - 5000);
    const u2 = uuidv7(now - 4000);
    store.append([
      makeEvent("unit.found", { unit_id: u1, text: "Zero covariance does not imply statistical independence.", kind: "distinction", topic: "Probability", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(now - 5000), device_id: "server:drill", ts: now - 5000 }),
      makeEvent("unit.found", { unit_id: u2, text: "Orthogonality differs from uncorrelatedness for nonzero means.", kind: "concept", topic: "Linear Algebra", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(now - 4000), device_id: "server:drill", ts: now - 4000 }),
    ]);
    store.catchUp();

    // Even if production prompt is already cached, planned_role=standalone serves the MCQ AND concurrent requests
    // coalesce to 1 MCQ generation + 1 winning active attempt (zero abandoned winners!).
    await judge.promptEntryFor(store.state.units[u1]!, [], "recall", { userId: user.id, variant: 0, modality: "contrast" });

    const sittingId = uuidv7();
    const [r1, r2] = await Promise.all([
      app.request(`/api/drill/next?unit_id=${u1}&sitting_id=${sittingId}&sitting_size=8&planned_role=standalone`, { headers: authed() }),
      app.request("/api/drill/issue", {
        method: "POST",
        headers: authed({ "content-type": "application/json" }),
        body: JSON.stringify({ unit_id: u1, sitting_id: sittingId, sitting_size: 8, planned_role: "standalone" }),
      }),
    ]);
    const d1 = (await r1.json()) as { rep: { attempt_id: string; modality: string; mcq?: { role: string } } };
    const d2 = (await r2.json()) as { rep: { attempt_id: string; modality: string; mcq?: { role: string } } };

    expect(mcqGenCalls).toBe(1);
    expect(d1.rep.modality).toBe("mcq");
    expect(d2.rep.modality).toBe("mcq");
    expect(d1.rep.attempt_id).toBe(d2.rep.attempt_id);
    expect(store.getAttempt(d1.rep.attempt_id)?.status).toBe("active");

    // Opening a `planned_role=none` slot never steals another slot's MCQ budget!
    const noneRes = await app.request(
      `/api/drill/next?unit_id=${u2}&sitting_id=${sittingId}&sitting_size=8&planned_role=none`,
      { headers: authed() },
    );
    const noneData = (await noneRes.json()) as { rep: { attempt_id: string; modality: string; mcq?: unknown } };
    expect(noneData.rep.modality).not.toBe("mcq");
    expect(noneData.rep.mcq).toBeUndefined();

    // Concurrent cold retries (`retry=1`) on u2 return ONE winning active attempt (never abandoning each other)!
    const [retry1, retry2] = await Promise.all([
      app.request(`/api/drill/next?unit_id=${u2}&sitting_id=${sittingId}&sitting_size=8&retry=1`, { headers: authed() }),
      app.request("/api/drill/issue", {
        method: "POST",
        headers: authed({ "content-type": "application/json" }),
        body: JSON.stringify({ unit_id: u2, sitting_id: sittingId, sitting_size: 8, retry: true }),
      }),
    ]);
    const rd1 = (await retry1.json()) as { rep: { attempt_id: string } };
    const rd2 = (await retry2.json()) as { rep: { attempt_id: string } };
    expect(rd1.rep.attempt_id).toBe(rd2.rep.attempt_id);
    expect(store.getAttempt(rd1.rep.attempt_id)?.status).toBe("active");

    // Production (`planned_role=none`) racing a standalone MCQ across different sitting IDs returns ONE active attempt!
    const u3 = uuidv7(now - 3000);
    store.append([
      makeEvent("unit.found", { unit_id: u3, text: "RMSNorm omits mean centering compared to LayerNorm.", kind: "distinction", topic: "Normalization", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null }, { id: uuidv7(now - 3000), device_id: "server:drill", ts: now - 3000 }),
    ]);
    store.catchUp();
    const sittingA = uuidv7();
    const sittingB = uuidv7();
    const [raceA, raceB] = await Promise.all([
      app.request(`/api/drill/next?unit_id=${u3}&sitting_id=${sittingA}&sitting_size=8&planned_role=standalone`, { headers: authed() }),
      app.request(`/api/drill/next?unit_id=${u3}&sitting_id=${sittingB}&sitting_size=8&planned_role=none`, { headers: authed() }),
    ]);
    const ra = (await raceA.json()) as { rep: { attempt_id: string } };
    const rb = (await raceB.json()) as { rep: { attempt_id: string } };
    expect(ra.rep.attempt_id).toBe(rb.rep.attempt_id);
    expect(store.getAttempt(ra.rep.attempt_id)?.status).toBe("active");
  });
});
