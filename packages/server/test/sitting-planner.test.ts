import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyState, fsrsScheduler, makeEvent, replay, uuidv7, type MyelinEvent } from "@myelin/core";
import { handleGetLearningSnapshot } from "../src/agent/reads.js";
import { createApp } from "../src/app.js";
import { FastJudge, validateMcqSpecDetailed } from "../src/judge.js";
import {
  decideAttemptTurn,
  demonstratedCompanionUnitIds,
  hasInlineMathRenderIssue,
  initAttemptState,
  measureVisibleText,
  normalizeFillStepLine,
  parseStoredExerciseV2,
  validateExerciseV2,
  validateExerciseV2Detailed,
  validateFillStepsArtifact,
  validateFlawedStepsArtifact,
  validateSinglePassCoachDraft,
  type ExerciseV2,
} from "../src/learning/exercise-contract.js";
import {
  deriveTopicClusters,
  extractPlannedArcs,
  isSynthesisEligibleUnit,
  planPracticeSitting,
  rankDrillCandidates,
  selectSynthesisCompanion,
} from "../src/learning/sitting-planner.js";
import { Registry } from "../src/registry.js";
import { computeCalibratedIntervals, hasPendingMcqProductionCheck, isScoreDue, pickDrillDepth, pickRepModality, type RwkvUnitScore } from "../src/rwkv.js";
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
      backlog: { due: { total: number }; due_later_today: number; next_due_in_ms: number | null };
    };
    const snapRes = handleGetLearningSnapshot(store, {});
    const snapDue = (snapRes.data as { counts: { due: number } }).counts.due;

    // All three consumers agree: 0 due now (scheduled ~20m from now) during the cooldown!
    expect(qData.total_due).toBe(0);
    expect(qData.items.find((i) => i.unit_id === uId)?.due).toBe(false);
    expect(pData.backlog.due.total).toBe(0);
    expect(pData.backlog.next_due_in_ms).toBeGreaterThan(18 * 60_000);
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
            choices: [{ message: { content: JSON.stringify({ chosen_id: "a", requires_scratch_algebra: false, leaks_production: false, reason: "Uniquely true." }) } }],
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

  it("enforces Snap MCQ v2 budgets, rejects causal-stuffed choices & scratch-algebra warm-ups, and uses visible-char balance", async () => {
    // 1. Causal-stuffed choices rejected unconditionally under enforceSnapBudget (even when short!)
    const causalRes = validateMcqSpecDetailed(
      {
        premise: "LayerNorm with $g_j = 0$ and $\\sum_k g_k = 0$.",
        question: "What can we say about $\\partial L / \\partial x_j$?",
        choice_kind: "statement",
        choices: [
          { id: "a", text: "Always $0$, because $g_j = 0$ cancels $\\mu$." },
          { id: "b", text: "Can be nonzero when $x_j \\neq \\mu$, because $\\sigma$ shifts." },
          { id: "c", text: "Equal for all coordinates, because variance broadcasts." },
        ],
        correct_id: "b",
        explanation: "Perturbing $x_j \\neq \\mu$ changes $\\sigma$ and rescales every $\\hat{x}_k$.",
        why_wrong: {
          a: "The variance path still contributes whenever $x_j \\neq \\mu$.",
          c: "The variance path scales proportionally to $\\hat{x}_j$.",
        },
      },
      { enforceSnapBudget: true },
    );
    expect(causalRes.ok).toBe(false);
    if (!causalRes.ok) expect(causalRes.reason).toBe("mcq_choice_causal_stuffing");

    // 2. Crisp symbolic choices pass even when raw LaTeX length differs sharply (visible chars are balanced!)
    const crispRes = validateMcqSpecDetailed(
      {
        premise: "Standard LayerNorm backward pass.",
        question: "Which factor multiplies $(g^\\top \\hat{x})\\hat{x}$ in the projection?",
        choice_kind: "expression",
        choices: [
          { id: "a", text: "$\\frac{1}{D}$" },
          { id: "b", text: "$\\frac{1}{D-1}$" },
          { id: "c", text: "$1$" },
        ],
        correct_id: "a",
        explanation: "Because $\\|\\hat{x}\\|_2^2 = D$ under population variance.",
        why_wrong: {
          b: "That holds only under unbiased variance.",
          c: "$\\hat{x}$ has squared norm $D$, not $1$.",
        },
      },
      { enforceSnapBudget: true },
    );
    expect(crispRes.ok).toBe(true);
    expect(measureVisibleText("$\\frac{1}{D}$").chars).toBeLessThan(12);

    // 3. Blind verifier rejecting `requires_scratch_algebra: true` on standalone warm-up
    const scratchFetch: typeof fetch = async (_u, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("blind verifier")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    chosen_id: "a",
                    requires_scratch_algebra: true,
                    reason: "Requires computing norm squared under Bessel correction.",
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
                  premise: "LayerNorm with unbiased $\\tilde{\\sigma}$.",
                  question: "Projection factor on $(g^\\top \\tilde{x})\\tilde{x}$?",
                  choice_kind: "expression",
                  expected_crux: "1/(D-1) since ||x_tilde||^2 = D-1.",
                  choices: [
                    { id: "a", text: "$\\frac{1}{D-1}$" },
                    { id: "b", text: "$\\frac{1}{D}$" },
                    { id: "c", text: "$1$" },
                  ],
                  correct_id: "a",
                  explanation: "Unbiased variance gives $\\|\\tilde{x}\\|_2^2 = D - 1$.",
                  why_wrong: { b: "Population variance gives $D$.", c: "Not unit norm." },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const judge = new FastJudge({ apiKey: "k", fetchFn: scratchFetch });
    const rejected = await judge.generateMcqEntry(
      { id: "u1", text: "LayerNorm projection norm", kind: "mechanism" },
      [],
      { role: "standalone" },
    );
    expect(rejected).toBeNull();
  });

  it("validates fill_steps math normalization, learner-only verbatim evidenceText, spot_flaw guards, and scaffolded evidence_class isolation", async () => {
    // 1. Auto-normalizes `$y = ___$` -> `$y =$ ___` and catches broken INLINE_MATH_PAT spaces/braces
    expect(normalizeFillStepLine("$\\nabla_x L = ___$", "derivation")).toBe("$\\nabla_x L =$ ___");
    expect(hasInlineMathRenderIssue("$\\nabla_x L = $")).toBe(true);
    expect(hasInlineMathRenderIssue("$\\frac{1}{d$")).toBe(true);
    expect(hasInlineMathRenderIssue("$\\nabla_x L =$")).toBe(false);

    const fillValid = validateFillStepsArtifact(
      {
        style: "derivation",
        lines: [
          "1. $\\hat{x} = (x - \\mu)/\\sigma$",
          "2. $\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} - ___ \\cdot \\hat{x})$",
        ],
      },
      ["\\frac{1}{d}\\sum_k g_k \\hat{x}_k"],
    );
    expect(fillValid.ok).toBe(true);

    // Rejects English prose mad-libs on derivation fill_steps
    const madlib = validateFillStepsArtifact({
      style: "derivation",
      lines: [
        "1. LayerNorm normalizes activations across features.",
        "2. The gradient drops the variance path because ___.",
      ],
    });
    expect(madlib.ok).toBe(false);

    // Learner-only evidenceText prevents printed scaffolding from masquerading as verbatim evidence!
    const fillEx = validateExerciseV2Detailed(
      {
        setup: null,
        requests: [{ id: "main", text: "Fill the projection coefficient.", deliverable: "short_answer" }],
        artifact: {
          kind: "fill_steps",
          style: "derivation",
          lines: [
            "1. $\\hat{x} = (x - \\mu)/\\sigma$",
            "2. $\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} - ___ \\cdot \\hat{x})$",
          ],
        },
        required: [{ id: "proj", requestId: "main", unitId: "u_ln", accepts: "Mean dot product of g and x_hat." }],
      },
      { depth: "rebuild", modality: "fill_steps", primaryUnitId: "u_ln", defaultDeliverable: "short_answer", enforceBudgets: true },
    );
    expect(fillEx.ok).toBe(true);
    if (!fillEx.ok) throw new Error("expected valid fill_steps");
    // Round-trip through parseStoredExerciseV2 preserves artifact faithfully!
    const restored = parseStoredExerciseV2(JSON.parse(JSON.stringify(fillEx.exercise)));
    expect(restored?.public.artifact?.kind).toBe("fill_steps");

    const draftCheck = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: fillEx.exercise,
      prevState: initAttemptState(fillEx.exercise, 0),
      turnId: "t1",
      learnerText: "1. $\\hat{x} = (x - \\mu)/\\sigma$\n2. $\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} - wrong \\cdot \\hat{x})$",
      evidenceText: "wrong",
      payload: {
        speech_act: "attempt",
        proposed_directive: "confirm",
        observations: [{ criterion_id: "proj", judgment: "met", quote: "(x - \\mu)/\\sigma" }],
        message: "Nice.",
      },
    });
    expect(draftCheck.ok).toBe(true);
    if (draftCheck.ok) {
      // Quote from printed scaffolding was DROPPED because it isn't in learner-only `evidenceText`!
      expect(draftCheck.droppedQuotes).toBe(1);
      expect(draftCheck.decision.nextState.criteria[0]!.evidence).toHaveLength(0);
    }

    // 2. Spot-the-Flaw guards: strips "Step 1:", rejects comments & giveaway adverbs, round-trips flaw
    const badGiveaway = validateFlawedStepsArtifact(
      {
        style: "argument",
        steps: [
          { id: "s1", text: "Step 1: Liver and neurons share the same DNA." },
          { id: "s2", text: "Step 2: Naively, ATAC-seq cuts naked DNA equally in both." },
          { id: "s3", text: "Step 3: Therefore the peak comes from sequencing depth." },
        ],
      },
      { stepId: "s2", correction: "ATAC-seq only cuts open chromatin, not identical DNA equally." },
    );
    expect(badGiveaway.ok).toBe(false);
    if (!badGiveaway.ok) expect(badGiveaway.reason).toBe("spot_flaw_giveaway_wording");

    const goodFlaw = validateFlawedStepsArtifact(
      {
        style: "argument",
        steps: [
          { id: "s1", text: "Step 1: Liver and neurons share identical DNA at the promoter." },
          { id: "s2", text: "Step 2: Therefore Tn5 transposase inserts at the same rate in both." },
          { id: "s3", text: "Step 3: So the taller peak must reflect higher library depth." },
        ],
      },
      { stepId: "s2", correction: "Tn5 insertion depends on chromatin accessibility, not just sequence." },
    );
    expect(goodFlaw.ok).toBe(true);
    if (goodFlaw.ok) {
      expect(goodFlaw.artifact.steps[0]!.text).toBe("Liver and neurons share identical DNA at the promoter.");
    }

    // 3. Evidence class honesty: scaffolded probe does NOT clear pending MCQ production check or unlock synthesis!
    const t0 = 1_790_000_000_000;
    const uId = uuidv7(t0);
    const sched = fsrsScheduler();
    const st = replay(
      [
        {
          id: uuidv7(t0),
          seq: 1,
          v: 1,
          ts: t0,
          device_id: "d",
          type: "unit.found",
          payload: {
            unit_id: uId,
            text: "LayerNorm backward pass projects out mean and scale components.",
            kind: "mechanism",
            topic: "LayerNorm",
            rests_on: [],
            origin: "need",
            told: false,
            observe_only: false,
            message_id: null,
          },
        },
        {
          id: uuidv7(t0 + 1000),
          seq: 2,
          v: 1,
          ts: t0 + 1000,
          device_id: "d",
          type: "unit.probed",
          payload: {
            unit_id: uId,
            depth: "recall",
            slot: "seam",
            prompt: "Snap MCQ",
            answer_message_id: null,
            grade: "hard",
            corrected_grade: null,
            hints: 0,
            latency_ms: 5000,
            scheduler: "rwkv",
            predicted_recall: 0.4,
            modality: "mcq",
            mcq_role: "standalone",
            mcq_outcome: "correct",
          },
        },
        {
          id: uuidv7(t0 + 2000),
          seq: 3,
          v: 1,
          ts: t0 + 2000,
          device_id: "d",
          type: "unit.probed",
          payload: {
            unit_id: uId,
            depth: "rebuild",
            slot: "seam",
            prompt: "Fill the projection blank",
            answer_message_id: null,
            grade: "good",
            corrected_grade: null,
            hints: 0,
            latency_ms: 9000,
            scheduler: "rwkv",
            predicted_recall: 0.5,
            evidence_class: "scaffolded",
          },
        },
      ],
      sched,
      emptyState(sched),
    );
    const u = st.units[uId]!;
    expect(u.rebuilt_once).toBe(false);
    expect(u.first_success_at).toBeNull();
    expect(hasPendingMcqProductionCheck(u, st)).toBe(true);
    expect(isSynthesisEligibleUnit(u, st, makeScore(uId, { next_in_ms: 0, reviews: 2 }))).toBe(false);
  });

  it("forms a contiguous 2-beat Mini-Arc on a canonical cluster with format rhythm and audits cross-beat non-spoiling", async () => {
    const t0 = 1_790_000_000_000;
    const events: MyelinEvent[] = [];
    let seq = 1;
    const addUnit = (text: string, kind: string, topic: string, restsOn: string[] = []): string => {
      const id = uuidv7(t0 + seq * 1000);
      events.push({
        id: uuidv7(t0 + seq * 1000),
        seq: seq++,
        v: 1,
        ts: t0 + seq * 1000,
        device_id: "d",
        type: "unit.found",
        payload: { unit_id: id, text, kind, topic, rests_on: restsOn, origin: "need", told: false, observe_only: false, message_id: null },
      });
      // Give each unit 1 prior independent production pass so it's reviewed & unblocked
      events.push({
        id: uuidv7(t0 + seq * 1000 + 500),
        seq: seq++,
        v: 1,
        ts: t0 + seq * 1000 + 500,
        device_id: "d",
        type: "unit.probed",
        payload: {
          unit_id: id,
          depth: "explain",
          slot: "seam",
          prompt: "Prior prompt",
          answer_message_id: null,
          grade: "good",
          corrected_grade: null,
          hints: 0,
          latency_ms: 15_000,
          scheduler: "rwkv",
          predicted_recall: 0.5,
        },
      });
      return id;
    };

    const ln1 = addUnit("LayerNorm variance gradient $\\frac{\\partial v}{\\partial \\mu} = 0$ cancels via centered sum.", "mechanism", "LayerNorm");
    const ln2 = addUnit("LayerNorm backward subtracts $\\frac{1}{d}(g^\\top \\hat{x})\\hat{x}$ projection from $g$.", "mechanism", "LayerNorm", [ln1]);
    const mup1 = addUnit("μP output layer weight init scales as $1/n$ with width $n$.", "mechanism", "μP");
    const mup2 = addUnit("μP hidden learning rate scales as $1/n$ to keep feature updates $O(1)$.", "mechanism", "μP");
    const bio1 = addUnit("ATAC-seq measures chromatin accessibility rather than raw DNA sequence.", "concept", "Genomics");
    const bio2 = addUnit("Promoter accessibility correlates with active transcription across cell types.", "concept", "Genomics");

    const schedArc = fsrsScheduler();
    const state = replay(events, schedArc, emptyState(schedArc));
    const candidates = Object.values(state.units);
    const scores = new Map<string, RwkvUnitScore>();
    const dueIds = new Set<string>();
    for (const u of candidates) {
      // Make ln1 strong enough not to block ln2, while still due for review!
      const pImm = u.id === ln1 ? 0.86 : 0.45;
      scores.set(u.id, makeScore(u.id, { p_imm: pImm, reviews: 1, next_in_ms: 0 }));
      dueIds.add(u.id);
    }

    const plan = planPracticeSitting(candidates, state, scores, dueIds, {
      cap: 6,
      now: t0 + 10 * 86_400_000,
    });
    const arcs = extractPlannedArcs(plan);
    expect(arcs.length).toBe(1);
    const arc = arcs[0]!;
    expect(arc.beats).toHaveLength(2);
    // Arc beats must be strictly adjacent in the final ordered sitting (never split by A->B->A->B)!
    const idx0 = plan.findIndex((s) => s.unit_id === arc.beats[0]!.unit_id);
    const idx1 = plan.findIndex((s) => s.unit_id === arc.beats[1]!.unit_id);
    expect(idx1).toBe(idx0 + 1);
    // Sitting format rhythm assigns at least one structured interactive format (`fill_steps` or `spot_flaw`).
    expect(plan.some((s) => s.modality === "fill_steps" || s.modality === "spot_flaw")).toBe(true);

    // Arc bundle generation rejects when audit flags `spoils_next: true` and publishes atomically when `spoils_next: false`!
    let spoilMode = true;
    const arcFetch: typeof fetch = async (_u, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("blind auditor")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    spoils_next: spoilMode,
                    beat1_flaw_step_id: null,
                    beat2_flaw_step_id: null,
                    reason: spoilMode ? "Beat 1 reference steps spoil Beat 2." : "Clean separation.",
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
                  shared_setup: "LayerNorm maps $x \\in \\mathbb{R}^d$ to $\\hat{x} = (x - \\mu)/\\sigma$ with upstream gradient $g$.",
                  beats: [
                    {
                      unit_id: ln1,
                      twist: null,
                      requests: [{ id: "main", text: "Why does the indirect $\\mu \\to v$ gradient path vanish?", deliverable: "causal_explanation" }],
                      required: [{ id: "c1", requestId: "main", unitId: ln1, accepts: "Sum of centered residuals equals zero." }],
                      reference_steps: ["Differentiate v wrt mu to get sum of (x_i - mu) = 0."],
                    },
                    {
                      unit_id: ln2,
                      twist: "Now consider the full backward pass with $\\varepsilon = 0$.",
                      requests: [{ id: "main", text: "What geometric component is subtracted from $g$?", deliverable: "short_answer" }],
                      required: [{ id: "c2", requestId: "main", unitId: ln2, accepts: "Orthogonal projection onto x_hat and the all-ones vector." }],
                      reference_steps: ["Subtract mean and projection along x_hat."],
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const judge = new FastJudge({ apiKey: "k", fetchFn: arcFetch });
    const arcSpec = {
      userId: "u_test",
      arcId: "arc:layernorm:test",
      title: "LayerNorm",
      beats: [
        { unit: state.units[ln1]!, restsOn: [], depth: "explain" as const, variant: 0, modality: "direct" as const, priorPrompts: [] },
        { unit: state.units[ln2]!, restsOn: [state.units[ln1]!.text], depth: "rebuild" as const, variant: 0, modality: "direct" as const, priorPrompts: [] },
      ],
    };
    // Rejected when spoils_next === true -> neither beat cached!
    const badArc = await judge.generateArcBundle(arcSpec);
    expect(badArc).toBeNull();
    expect(judge.peekArcBeat(arcSpec.arcId, state.units[ln1]!, "explain", 0, "direct", "u_test")).toBeNull();

    // Accepted when spoils_next === false -> both beats cached with pinned sharedSetup and empty per-beat setup!
    spoilMode = false;
    const goodArc = await judge.generateArcBundle(arcSpec);
    expect(goodArc?.size).toBe(2);
    const beat1 = goodArc!.get(ln1)!;
    const beat2 = goodArc!.get(ln2)!;
    expect(beat1.exercise?.public.setup).toBe("");
    expect(beat2.exercise?.public.setup).toBe("");
    expect(beat1.exercise?.public.arc?.sharedSetup).toContain("LayerNorm");
    expect(beat2.exercise?.public.arc?.twist).toContain("full backward pass");
  });

  it("keeps scaffolded passes out of pending-MCQ clearing, downward DAG credit, and failed spot_flaw correction leaks", async () => {
    const t0 = 1_800_000_000_000;
    const sched = fsrsScheduler();
    const uBase = uuidv7(t0);
    const uChild = uuidv7(t0 + 100);
    const st = replay(
      [
        {
          id: uuidv7(t0 + 1),
          seq: 1,
          v: 1,
          ts: t0 + 1,
          device_id: "d",
          type: "unit.found",
          payload: { unit_id: uBase, text: "Sum of centered residuals equals zero.", kind: "concept", topic: "LayerNorm", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        },
        {
          id: uuidv7(t0 + 2),
          seq: 2,
          v: 1,
          ts: t0 + 2,
          device_id: "d",
          type: "unit.found",
          payload: { unit_id: uChild, text: "The indirect mean-to-variance gradient path vanishes in LayerNorm.", kind: "mechanism", topic: "LayerNorm", rests_on: [uBase], origin: "need", told: false, observe_only: false, message_id: null },
        },
        // Prior independent pass on uBase 10 days ago so uBase is due again now.
        {
          id: uuidv7(t0 + 1000),
          seq: 3,
          v: 1,
          ts: t0 + 1000,
          device_id: "d",
          type: "unit.probed",
          payload: {
            unit_id: uBase,
            depth: "rebuild",
            slot: "seam",
            prompt: "Prove centered sum is zero.",
            answer_message_id: null,
            grade: "good",
            corrected_grade: null,
            hints: 0,
            latency_ms: 8000,
            scheduler: "rwkv",
            predicted_recall: 0.5,
          },
        },
        // Preliminary MCQ on uChild followed by a scaffolded pass on uChild:
        // Neither should clear uChild's pending MCQ check NOR credit uBase via FIRe downward DAG credit.
        {
          id: uuidv7(t0 + 10 * 86_400_000),
          seq: 4,
          v: 1,
          ts: t0 + 10 * 86_400_000,
          device_id: "d",
          type: "unit.probed",
          payload: {
            unit_id: uChild,
            depth: "recall",
            slot: "seam",
            prompt: "Gate question",
            answer_message_id: null,
            grade: "good",
            corrected_grade: null,
            hints: 0,
            latency_ms: 4000,
            scheduler: "rwkv",
            predicted_recall: 0.5,
            modality: "mcq",
            mcq_role: "preliminary",
            mcq_outcome: "correct",
          },
        },
        {
          id: uuidv7(t0 + 10 * 86_400_000 + 60_000),
          seq: 5,
          v: 1,
          ts: t0 + 10 * 86_400_000 + 60_000,
          device_id: "d",
          type: "unit.probed",
          payload: {
            unit_id: uChild,
            depth: "rebuild",
            slot: "seam",
            prompt: "Fill the missing step",
            answer_message_id: null,
            grade: "good",
            corrected_grade: null,
            hints: 0,
            latency_ms: 9000,
            scheduler: "rwkv",
            predicted_recall: 0.5,
            evidence_class: "scaffolded",
          },
        },
      ],
      sched,
      emptyState(sched),
    );
    const now = t0 + 10 * 86_400_000 + 120_000;
    const cal = computeCalibratedIntervals(st, now);
    // uChild must still have its 20m pending post-MCQ check active (not cleared by the scaffolded pass).
    expect(cal.get(uChild)!.schedule_kind).toBe("relearn");
    expect(cal.get(uChild)!.scheduled_interval_ms).toBeLessThanOrEqual(20 * 60_000);
    // uBase must NOT have received downward DAG credit from uChild's scaffolded pass.
    expect(cal.get(uBase)!.refreshed_via_implicit_or_mcq).toBe(false);
    expect(cal.get(uBase)!.next_in_ms).toBe(0);

    // Failed spot_flaw judge call on a wrong-line pick must keep attempt active and NOT leak flaw_result/correction.
    const dir = mkdtempSync(join(tmpdir(), "myelin-spotflaw-"));
    const registry = new Registry(join(dir, "registry.sqlite"));
    const stores = new Stores(join(dir, "users"));
    try {
      const user = registry.createUser("spotflaw");
      const link = registry.issueLink(user.id);
      const store = stores.get(user.id);
      const unitId = uuidv7(Date.now());
      store.append([
        makeEvent(
          "unit.found",
          {
            unit_id: unitId,
            text: "Divide by n for population variance in LayerNorm, not n - 1.",
            kind: "mechanism",
            topic: "LayerNorm",
            rests_on: [],
            origin: "need",
            told: false,
            observe_only: false,
            message_id: null,
          },
          { id: uuidv7(Date.now()), device_id: "test", ts: Date.now() },
        ),
      ]);
      const failingFetch: typeof fetch = async () => new Response("upstream failure", { status: 500 });
      const app = createApp({
        registry,
        stores,
        rwkv: null,
        judge: new FastJudge({ apiKey: "k", fetchFn: failingFetch }),
        dataDir: dir,
      });
      const loginRes = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: link }),
      });
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const exId = uuidv7(Date.now() + 10);
      const spotEx: ExerciseV2 = {
        version: 2,
        id: exId,
        unitIds: [unitId],
        depth: "explain",
        modality: "spot_flaw",
        public: {
          setup: "A student differentiates LayerNorm variance.",
          requests: [{ id: "main", text: "Tap the first invalid step and state the fix.", deliverable: "short_answer" }],
          starter: null,
          artifact: {
            kind: "flawed_steps",
            style: "derivation",
            steps: [
              { id: "s1", text: "$\\mu = \\frac{1}{d}\\sum_i x_i$" },
              { id: "s2", text: "$v = \\frac{1}{d-1}\\sum_i (x_i - \\mu)^2$" },
              { id: "s3", text: "$\\hat{x}_i = (x_i - \\mu)/\\sqrt{v + \\varepsilon}$" },
            ],
          },
        },
        flaw: { stepId: "s2", correction: "LayerNorm uses population variance $1/d$, not $1/(d-1)$." },
        required: [{ id: "c1", requestId: "main", unitId, accepts: "Step 2 divides by d-1 instead of d." }],
        referenceSteps: ["Step 2 must divide by d."],
      };
      const attemptId = uuidv7(Date.now() + 20);
      store.upsertAttempt({
        attempt_id: attemptId,
        unit_id: unitId,
        depth: "explain",
        prompt: "Tap the first invalid step and state the fix.",
        first_attempt: "",
        turns: [],
        status: "active",
        assistance_count: 0,
        active_ms: null,
        probe_id: null,
        grade: null,
        result: null,
        exercise: {
          id: exId,
          prompt: "Tap the first invalid step and state the fix.",
          expected_crux: "Step 2 divides by d-1 instead of d.",
          starter: null,
          modality: "spot_flaw",
          model: "test",
          policy_version: "v13",
          v2: spotEx,
        },
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      const res = await app.fetch(
        new Request("http://localhost/api/drill/check", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
          },
          body: JSON.stringify({
            attempt_id: attemptId,
            unit_id: unitId,
            depth: "explain",
            modality: "spot_flaw",
            selected_step_id: "s3",
            attempt: "Step 3 uses the wrong variance denominator from the previous line.",
          }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; failed?: boolean; flaw_result?: { correct_step_id?: string; correction?: string } };
      expect(body.failed).toBe(true);
      expect(body.ok).toBe(false);
      expect(body.flaw_result).toBeUndefined();
      expect(store.getAttempt(attemptId)?.status).toBe("active");
    } finally {
      stores.close();
      registry.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces review invariants: grounded learner evidence, wrong-line equiv-proof gating, public verdict projection, code-unit progression, 2x cap, and math/MCQ validators", async () => {
    // 1. Math & MCQ validator fixes: \left/\right split across ___, inline code `$PATH`, $$...$$ pairing, and `; ` inside `$...$` math.
    expect(hasInlineMathRenderIssue(normalizeFillStepLine("$\\nabla_x L = \\frac{1}{\\sigma}\\left(g - ___\\right)$", "derivation"))).toBe(true);
    expect(hasInlineMathRenderIssue("Use `$PATH` in bash and $\\hat{x}_i$ here.")).toBe(false);
    expect(measureVisibleText("$$a$$ and $$b$$").words).toBeGreaterThanOrEqual(2);
    const semiMathMcq = validateMcqSpecDetailed(
      {
        premise: "Score function of a parametric family.",
        question: "Which gradient is the score?",
        choice_kind: "expression",
        choices: [
          { id: "a", text: "$\\nabla_\\theta \\log p(x; \\theta)$" },
          { id: "b", text: "$\\nabla_x \\log p(x; \\theta)$" },
          { id: "c", text: "$\\nabla_\\theta p(x; \\theta)$" },
        ],
        correct_id: "a",
        explanation: "The score differentiates log-density with respect to parameters.",
        why_wrong: {
          b: "That differentiates with respect to the data x.",
          c: "That omits the logarithm.",
        },
      },
      { enforceSnapBudget: true },
    );
    expect(semiMathMcq.ok).toBe(true);

    // 2. Single-pass validator downgrades `met` when quote only matches printed scaffolding (never closes `good` with zero evidence!).
    const uFill = uuidv7(1_800_100_000_000);
    const fillEx: ExerciseV2 = {
      version: 2,
      id: "ex-fill-ground",
      unitIds: [uFill],
      depth: "rebuild",
      modality: "fill_steps",
      public: {
        setup: "LayerNorm forward & backward.",
        requests: [{ id: "main", text: "Complete the projection term.", deliverable: "derivation" }],
        starter: "$\\mu = \\frac{1}{d}\\sum x_i$\n$\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} -$ ___ $\\cdot \\hat{x})$",
        artifact: {
          kind: "fill_steps",
          style: "derivation",
          lines: ["$\\mu = \\frac{1}{d}\\sum x_i$", "$\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} -$ ___ $\\cdot \\hat{x})$"],
          holeIds: ["h1"],
        },
      },
      required: [{ id: "c1", requestId: "main", unitId: uFill, accepts: "Mean of g dot x_hat" }],
      referenceSteps: ["Project g along x_hat."],
    };
    const badDraft = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: fillEx,
      prevState: initAttemptState(fillEx, 0),
      turnId: "t1",
      learnerText: "$\\mu = \\frac{1}{d}\\sum x_i$\n$\\nabla_x L = \\frac{1}{\\sigma}(g - \\bar{g} -$ wrong $\\cdot \\hat{x})$",
      evidenceText: "wrong",
      payload: {
        speech_act: "attempt",
        proposed_directive: "confirm",
        observations: [{ criterion_id: "c1", judgment: "met", quote: "$\\mu = \\frac{1}{d}\\sum x_i$" }],
        annotations: [{ quote: "$\\mu = \\frac{1}{d}\\sum x_i$", note: "Nice setup", kind: "move" }],
        message: "Great!",
      },
    });
    expect(badDraft.ok).toBe(true);
    if (badDraft.ok) {
      expect(badDraft.decision.closed).toBe(false);
      expect(badDraft.decision.nextState.criteria[0]!.status).toBe("open");
      expect(badDraft.annotations).toHaveLength(0);
    }

    // 3. Code-unit scaffold progression: passing faded_skeleton steps up to `direct` (no infinite loop),
    //    and a 6-code-unit sitting guarantees >= 2 open `direct` slots.
    const t0 = 1_800_200_000_000;
    const sched = fsrsScheduler();
    const uCode = uuidv7(t0);
    const codeEvents: MyelinEvent[] = [
      {
        id: uuidv7(t0 + 1),
        seq: 1,
        v: 1,
        ts: t0 + 1,
        device_id: "d",
        type: "unit.found",
        payload: { unit_id: uCode, text: "def logsumexp(x): return torch.logsumexp(x, dim=-1, keepdim=True)", kind: "skill", topic: "PyTorch", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
      },
      {
        id: uuidv7(t0 + 2),
        seq: 2,
        v: 1,
        ts: t0 + 2,
        device_id: "d",
        type: "unit.probed",
        payload: {
          unit_id: uCode,
          depth: "recall",
          slot: "seam",
          prompt: "Fill the logsumexp blank",
          answer_message_id: null,
          grade: "good",
          corrected_grade: null,
          hints: 0,
          latency_ms: 8000,
          scheduler: "rwkv",
          predicted_recall: 0.4,
          evidence_class: "scaffolded",
        },
      },
    ];
    const stCode = replay(codeEvents, sched, emptyState(sched));
    expect(pickRepModality(stCode.units[uCode]!, stCode, "recall")).toBe("direct");

    // 6-code-unit sitting must NOT become 6 faded_skeletons
    const sixEvents: MyelinEvent[] = [];
    const sixIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = uuidv7(t0 + 10_000 + i * 100);
      sixIds.push(id);
      sixEvents.push({
        id: uuidv7(t0 + 10_000 + i * 100 + 1),
        seq: i + 1,
        v: 1,
        ts: t0 + 10_000 + i * 100 + 1,
        device_id: "d",
        type: "unit.found",
        payload: {
          unit_id: id,
          text: `def fn_${i}(x): return torch.sum(x, dim=-1, keepdim=True) + ${i}`,
          kind: "skill",
          topic: i % 2 === 0 ? "PyTorch" : "Triton",
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
      });
    }
    const stSix = replay(sixEvents, sched, emptyState(sched));
    const sixUnits = sixIds.map((id) => stSix.units[id]!);
    const sixScores = new Map(sixIds.map((id) => [id, makeScore(id, { next_in_ms: 0, reviews: 0 })]));
    const sixPlan = planPracticeSitting(sixUnits, stSix, sixScores, new Set(sixIds), { cap: 6, now: t0 + 50_000 });
    const sixOpenCount = sixPlan.filter((s) => s.planned_role !== "standalone" && s.modality === "direct").length;
    expect(sixOpenCount).toBeGreaterThanOrEqual(2);

    // 4. Late scaffolded pass cannot extend past the 2x maintenance cap via a 12h floor.
    const uCap = uuidv7(t0 + 100_000);
    const dayMs = 86_400_000;
    const stCap = replay(
      [
        {
          id: uuidv7(t0 + 100_001),
          seq: 1,
          v: 1,
          ts: t0 + 100_001,
          device_id: "d",
          type: "unit.found",
          payload: { unit_id: uCap, text: "Variance path scales by x_hat.", kind: "concept", topic: "LayerNorm", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        },
        {
          id: uuidv7(t0 + 100_002),
          seq: 2,
          v: 1,
          ts: t0 + 100_002,
          device_id: "d",
          type: "unit.probed",
          payload: { unit_id: uCap, depth: "recall", slot: "seam", prompt: "P1", answer_message_id: null, grade: "hard", corrected_grade: null, hints: 0, latency_ms: 9000, scheduler: "rwkv", predicted_recall: 0.5 },
        },
        {
          id: uuidv7(t0 + 100_002 + 6 * dayMs),
          seq: 3,
          v: 1,
          ts: t0 + 100_002 + 6 * dayMs,
          device_id: "d",
          type: "unit.probed",
          payload: { unit_id: uCap, depth: "recall", slot: "seam", prompt: "P2", answer_message_id: null, grade: "good", corrected_grade: null, hints: 0, latency_ms: 7000, scheduler: "rwkv", predicted_recall: 0.5, evidence_class: "scaffolded" },
        },
      ],
      sched,
      emptyState(sched),
    );
    const calCap = computeCalibratedIntervals(stCap, t0 + 100_002 + 6 * dayMs + 1000);
    expect(calCap.get(uCap)!.next_in_ms).toBe(0);

    // 5. HTTP checks: wrong-line ordinary `met` (no equivalent_proof) closes as honest `again` miss,
    //    open/unscored turns NEVER leak `decision` or `reference_steps`, and clarify_keep_open stays open!
    const dir = mkdtempSync(join(tmpdir(), "myelin-rev-invariants-"));
    const registry = new Registry(join(dir, "registry.sqlite"));
    const stores = new Stores(join(dir, "users"));
    try {
      const user = registry.createUser("reviewer");
      const link = registry.issueLink(user.id);
      const store = stores.get(user.id);
      const unitId = uuidv7(Date.now());
      store.append([
        makeEvent(
          "unit.found",
          {
            unit_id: unitId,
            text: "LayerNorm divides variance by d, not d - 1.",
            kind: "mechanism",
            topic: "LayerNorm",
            rests_on: [],
            origin: "need",
            told: false,
            observe_only: false,
            message_id: null,
          },
          { id: uuidv7(Date.now()), device_id: "test", ts: Date.now() },
        ),
      ]);
      let mockMode: "wrong_line_met" | "open_correct_line" | "clarify_wrong_line" | "unscored_ambiguous" = "wrong_line_met";
      const mockFetch: typeof fetch = async () => {
        if (mockMode === "wrong_line_met") {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      ok: true,
                      demonstrated: true,
                      grade: "good",
                      observations: [{ criterion_id: "c1", judgment: "met", quote: "I have no idea what broke" }],
                      message: "Looks good!",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mockMode === "open_correct_line") {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      ok: false,
                      demonstrated: false,
                      observations: [{ criterion_id: "c1", judgment: "open" }],
                      message: "Right line — now say why Step 2 fails in one line.",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mockMode === "clarify_wrong_line") {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      ok: false,
                      demonstrated: false,
                      speech_act: "clarification_question",
                      help_given: "none",
                      message: "Yes, d is the feature dimension.",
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
                    ok: true,
                    demonstrated: false,
                    ambiguous_request: "Unstated normalization convention.",
                    message: "This card was underspecified, so it won't count against you.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      const app = createApp({
        registry,
        stores,
        rwkv: null,
        judge: new FastJudge({ apiKey: "k", fetchFn: mockFetch }),
        dataDir: dir,
      });
      const loginRes = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: link }),
      });
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const makeSpotAttempt = (idSuffix: number) => {
        const exId = uuidv7(Date.now() + idSuffix);
        const attId = uuidv7(Date.now() + idSuffix + 100);
        const spotEx: ExerciseV2 = {
          version: 2,
          id: exId,
          unitIds: [unitId],
          depth: "explain",
          modality: "spot_flaw",
          public: {
            setup: "A student writes the LayerNorm variance.",
            requests: [{ id: "main", text: "Tap the first invalid step and explain the fix.", deliverable: "short_answer" }],
            starter: null,
            artifact: {
              kind: "flawed_steps",
              style: "derivation",
              steps: [
                { id: "s1", text: "$\\mu = \\frac{1}{d}\\sum_i x_i$" },
                { id: "s2", text: "$v = \\frac{1}{d-1}\\sum_i (x_i - \\mu)^2$" },
                { id: "s3", text: "$\\hat{x}_i = (x_i - \\mu)/\\sqrt{v + \\varepsilon}$" },
              ],
            },
          },
          flaw: { stepId: "s2", correction: "Use population variance $1/d$, not $1/(d-1)$." },
          required: [{ id: "c1", requestId: "main", unitId, accepts: "Step 2 divides by d-1 instead of d." }],
          referenceSteps: ["Step 2 must divide by d."],
        };
        store.upsertAttempt({
          attempt_id: attId,
          unit_id: unitId,
          depth: "explain",
          prompt: "Tap the first invalid step and explain the fix.",
          first_attempt: "",
          turns: [],
          status: "active",
          assistance_count: 0,
          active_ms: null,
          probe_id: null,
          grade: null,
          result: null,
          exercise: {
            id: exId,
            prompt: "Tap the first invalid step and explain the fix.",
            expected_crux: "Step 2 divides by d-1 instead of d.",
            starter: null,
            modality: "spot_flaw",
            model: "test",
            policy_version: "v13",
            v2: spotEx,
          },
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        return attId;
      };

      // (a) Wrong-line ordinary `met` (no equivalent_proof) -> forced honest `again` miss!
      mockMode = "wrong_line_met";
      const a1 = makeSpotAttempt(1);
      const r1 = await app.fetch(
        new Request("http://localhost/api/drill/check", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ attempt_id: a1, unit_id: unitId, depth: "explain", modality: "spot_flaw", selected_step_id: "s3", attempt: "Step 3: I have no idea what broke" }),
        }),
      );
      const b1 = (await r1.json()) as Record<string, unknown>;
      expect(b1.ok).toBe(true);
      expect(b1.grade).toBe("again");
      expect(b1.decision).toBeUndefined();
      expect((b1.flaw_result as { correct_line?: boolean })?.correct_line).toBe(false);

      // (b) Open correct-line pick -> NEVER leaks `decision` (`directive.accepts`) or `reference_steps` or `correction`!
      mockMode = "open_correct_line";
      const a2 = makeSpotAttempt(2);
      const r2 = await app.fetch(
        new Request("http://localhost/api/drill/check", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ attempt_id: a2, unit_id: unitId, depth: "explain", modality: "spot_flaw", selected_step_id: "s2", attempt: "Step 2" }),
        }),
      );
      const b2 = (await r2.json()) as Record<string, unknown>;
      expect(b2.ok).toBe(false);
      expect(b2.decision).toBeUndefined();
      expect(b2.reference_steps).toBeUndefined();
      expect((b2.flaw_result as { correction?: string })?.correction).toBeUndefined();

      // (c) Clarification question on wrong-line pick -> stays open without spoiling or grading!
      mockMode = "clarify_wrong_line";
      const a3 = makeSpotAttempt(3);
      const r3 = await app.fetch(
        new Request("http://localhost/api/drill/check", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ attempt_id: a3, unit_id: unitId, depth: "explain", modality: "spot_flaw", selected_step_id: "s3", attempt: "Step 3: Wait, is d the feature dimension?" }),
        }),
      );
      const b3 = (await r3.json()) as Record<string, unknown>;
      expect(b3.ok).toBe(false);
      expect(b3.flaw_result).toBeUndefined();
      expect(store.getAttempt(a3)?.status).toBe("active");

      // (d) Unscored/ambiguous turn -> NEVER returns `reference_steps` or `flaw_result` or `decision`!
      mockMode = "unscored_ambiguous";
      const a4 = makeSpotAttempt(4);
      const r4 = await app.fetch(
        new Request("http://localhost/api/drill/check", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ attempt_id: a4, unit_id: unitId, depth: "explain", modality: "spot_flaw", selected_step_id: "s2", attempt: "Step 2: Which normalization convention applies here?" }),
        }),
      );
      const b4 = (await r4.json()) as Record<string, unknown>;
      expect(b4.unscored).toBe(true);
      expect(b4.decision).toBeUndefined();
      expect(b4.reference_steps).toBeUndefined();
      expect(b4.flaw_result).toBeUndefined();
    } finally {
      stores.close();
      registry.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
