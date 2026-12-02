import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_TOOL_JSON_SCHEMAS,
  buildCanonicalTurnPacket,
  chooseDeliverable,
  compactNotationPreferences,
  createApp,
  createExternalTurnLease,
  decideAttemptTurn,
  defaultGrantsForProfile,
  emptyStagedTurnPlan,
  extractStreamableMessage,
  FastJudge,
  hasCompoundQuestionDemand,
  initAttemptState,
  MyelinToolRegistry,
  parseLearnerMemorySections,
  parseStoredExerciseV2,
  promptGenerationLearnerContext,
  Registry,
  renderExercisePrompt,
  Stores,
  validateExerciseV2,
  validateExploreBranches,
  validateExploreCheck,
  validateExploreChecks,
  validateSinglePassCoachDraft,
  validateUnitAtomicity,
  formatCheckResultsXml,
  sanitizeExploreCheckResults,
  type AgentPrincipal,
  type ExerciseV2,
} from "../src/index.js";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "myelin-exv2-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeLayerNormExercise(unitId: string): ExerciseV2 {
  return {
    version: 2,
    id: `ex_layernorm_${unitId}`,
    depth: "rebuild",
    modality: "direct",
    unitIds: [unitId],
    public: {
      setup:
        "Let $\\hat{x} = (x - \\mu)/\\sigma$ with shared scalar feature statistics $\\mu, \\sigma > 0$ and scalar loss $L(\\hat{x})$.",
      requests: [
        {
          id: "why",
          text: "Explain in words why treating $\\mu$ and $\\sigma$ as constants can give the wrong gradient for $x_i$, and which normalized outputs can contribute.",
          deliverable: "causal_explanation",
        },
      ],
      starter: null,
    },
    required: [
      {
        id: "dependency",
        requestId: "why",
        unitId,
        accepts:
          "Recognizes that changing x_i can change the shared mean mu and scale sigma, adding indirect chain-rule paths.",
      },
      {
        id: "scope",
        requestId: "why",
        unitId,
        accepts:
          "Recognizes that because mu and sigma enter every normalized coordinate x_hat_j, loss gradients from other coordinates can also reach x_i.",
      },
    ],
  };
}

describe("ExerciseV2 contract & server-owned turn decision engine (Slices 1-3)", () => {
  it("picks causal_explanation for conceptual rebuild units and validates public-private links", () => {
    const deliverable = chooseDeliverable({
      unitText:
        "In LayerNorm's backward pass, because both the mean $\\mu$ and standard deviation $\\sigma$ depend on all features, perturbing $x_i$ affects $\\hat{x}$ through three paths.",
      unitKind: "concept",
      depth: "rebuild",
      modality: "direct",
    });
    expect(deliverable).toBe("causal_explanation");

    // Rejects criterion pointing at nonexistent requestId
    const broken = validateExerciseV2(
      {
        setup: "Setup text.",
        requests: [{ id: "why", text: "Explain why it fails.", deliverable: "causal_explanation" }],
        required: [{ id: "c1", requestId: "missing_req", unitId: "u1", accepts: "Something valid." }],
        starter: null,
      },
      {
        depth: "rebuild",
        modality: "direct",
        primaryUnitId: "u1",
        defaultDeliverable: "causal_explanation",
      },
    );
    expect(broken).toBeNull();

    // Rejects (never silently truncates!) oversized single-unit requests or criteria
    const oversized = validateExerciseV2(
      {
        setup: "Setup text.",
        requests: [
          { id: "r1", text: "Explain why it fails.", deliverable: "causal_explanation" },
          { id: "r2", text: "Extra worksheet part (b).", deliverable: "derivation" },
        ],
        required: [
          { id: "c1", requestId: "r1", unitId: "u1", accepts: "First core claim." },
          { id: "c2", requestId: "r1", unitId: "u1", accepts: "Second core claim." },
        ],
        starter: null,
      },
      {
        depth: "rebuild",
        modality: "direct",
        primaryUnitId: "u1",
        defaultDeliverable: "causal_explanation",
      },
    );
    expect(oversized).toBeNull();

    // Rejects double-barreled ATAC-seq prompt on single-criterion causal_explanation
    expect(
      hasCompoundQuestionDemand(
        "Why does ATAC-seq peak at Region A but stay flat at B, and what regulatory element does Region A typically represent?",
      ),
    ).toBe(true);
    const compoundAtac = validateExerciseV2(
      {
        setup: "Region A and Region B have equal DNA copy number.",
        requests: [
          {
            id: "main",
            text: "Why does ATAC-seq peak at Region A but stay flat at B, and what regulatory element does Region A typically represent?",
            deliverable: "causal_explanation",
          },
        ],
        required: [
          {
            id: "crux",
            requestId: "main",
            unitId: "u_atac",
            accepts: "Explains accessibility. AND Identifies promoters or enhancers.",
          },
        ],
        starter: null,
      },
      {
        depth: "explain",
        modality: "direct",
        primaryUnitId: "u_atac",
        defaultDeliverable: "causal_explanation",
      },
    );
    expect(compoundAtac).toBeNull();

    // Allows legitimate single questions containing "and" (comparisons / formulas) and 2-criterion derivations
    expect(hasCompoundQuestionDemand("Why does ATAC-seq peak at Region A and stay flat at Region B?")).toBe(false);
    expect(hasCompoundQuestionDemand("Write one einsum for Q and K with shapes (B, H, T, D) and (B, H, S, D).")).toBe(false);
    const validSingle = validateExerciseV2(
      {
        setup: "Region A and Region B have equal DNA copy number.",
        requests: [
          {
            id: "main",
            text: "Why does ATAC-seq peak at Region A and stay flat at Region B?",
            deliverable: "causal_explanation",
          },
        ],
        required: [
          {
            id: "accessibility",
            requestId: "main",
            unitId: "u_atac",
            accepts: "ATAC-seq reads out chromatin accessibility (open vs tightly packed DNA).",
          },
        ],
        starter: null,
      },
      {
        depth: "explain",
        modality: "direct",
        primaryUnitId: "u_atac",
        defaultDeliverable: "causal_explanation",
      },
    );
    expect(validSingle).not.toBeNull();
    expect(validSingle!.public.requests).toHaveLength(1);
    expect(validSingle!.required).toHaveLength(1);
    expect(renderExercisePrompt(validSingle!)).toBe(
      "Region A and Region B have equal DNA copy number. Why does ATAC-seq peak at Region A and stay flat at Region B?",
    );

    // Explicit derivation deliverable permits up to 2 criteria
    const validDeriv = validateExerciseV2(
      {
        setup: "Let x_hat = (x - mu) / sigma.",
        requests: [{ id: "derive", text: "Derive dL/dx_i in terms of dL/dx_hat.", deliverable: "derivation" }],
        required: [
          { id: "direct", requestId: "derive", unitId: "u_ln", accepts: "Includes the direct (1/sigma) * dL/dx_hat_i term." },
          { id: "indirect", requestId: "derive", unitId: "u_ln", accepts: "Includes both broadcast mean and std indirect terms." },
        ],
        starter: null,
      },
      {
        depth: "rebuild",
        modality: "direct",
        primaryUnitId: "u_ln",
        defaultDeliverable: "derivation",
      },
    );
    expect(validDeriv).not.toBeNull();
    expect(validDeriv!.required).toHaveLength(2);
    expect(parseStoredExerciseV2(validDeriv)).toEqual(validDeriv);
  });

  it("replays the 3-turn LayerNorm exchange cleanly with criterion-level state, equivalent proof, and unscored ambiguity", () => {
    const ex = makeLayerNormExercise("u_ln");
    const s0 = initAttemptState(ex, 0);

    // Turn 1: learner nails `dependency`, leaves `scope` open -> server retains credit & asks ONE question on `scope`
    const d1 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s0,
      turnId: "t1",
      learnerText: "because mu and sigma are also themselves function of x so multivariate chain rule tells you you have to sum these 3 controbutions",
      observations: [
        { criterion_id: "dependency", judgment: "met", quote: "mu and sigma are also themselves function of x" },
        { criterion_id: "scope", judgment: "open" },
      ],
    });
    expect(d1.closed).toBe(false);
    expect(d1.directive.kind).toBe("ask_one");
    if (d1.directive.kind === "ask_one") {
      expect(d1.directive.criterionId).toBe("scope");
      expect(d1.directive.probeNumber).toBe(1);
    }
    expect(d1.nextState.criteria.find((c) => c.id === "dependency")?.status).toBe("met");
    expect(d1.nextState.criteria.find((c) => c.id === "dependency")?.support).toBe("none");
    expect(d1.nextState.criteria.find((c) => c.id === "scope")?.support).toBe("nudge");

    const s1 = {
      ...d1.nextState,
      lastQuestion: { turnId: "t1", criterionId: "scope", text: "When x_i shifts mu and sigma, which normalized coordinates x_hat_j move?" },
    };

    // Turn 2: learner says "xi" -> contradiction recorded ONLY on `scope`; `dependency` remains met & unaided!
    const d2 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s1,
      turnId: "t2",
      learnerText: "xi",
      observations: [{ criterion_id: "scope", judgment: "contradicted", quote: "xi" }],
    });
    expect(d2.closed).toBe(false);
    expect(d2.directive.kind).toBe("ask_one");
    if (d2.directive.kind === "ask_one") {
      expect(d2.directive.criterionId).toBe("scope");
      expect(d2.directive.probeNumber).toBe(2);
    }
    expect(d2.nextState.criteria.find((c) => c.id === "dependency")?.status).toBe("met");
    expect(d2.nextState.criteria.find((c) => c.id === "dependency")?.support).toBe("none");
    expect(d2.nextState.criteria.find((c) => c.id === "scope")?.probesWithoutProgress).toBe(1);
    expect(d2.nextState.criteria.find((c) => c.id === "scope")?.support).toBe("step");

    const s2 = {
      ...d2.nextState,
      lastQuestion: { turnId: "t2", criterionId: "scope", text: "Not just x_hat_i—every x_hat_j uses the same scalar mu and sigma. Which x_hat_j move?" },
    };

    // Turn 3: learner says "they all move then" -> resolves `scope`, closes as assisted_completion ("hard"), NO unasked derivation!
    const d3 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s2,
      turnId: "t3",
      learnerText: "they all move then",
      observations: [{ criterion_id: "scope", judgment: "met", quote: "they all move then" }],
    });
    expect(d3.closed).toBe(true);
    expect(d3.demonstrated).toBe(true);
    expect(d3.directive.kind).toBe("confirm");
    expect(d3.nextState.phase).toBe("assisted_completion");
    expect(d3.derivedGrade).toBe("hard"); // NOT forced "again"!
    expect(d3.nextState.lastQuestion).toBeNull();

    // Alternative: Astra's counterexample L = sum(x_hat_j) = 0 with equivalent_proof=true settles all criteria on that request immediately
    const dEquiv = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s0,
      turnId: "t_eq",
      learnerText: "Take L = sum_j x_hat_j, which is identically 0 for nonconstant x so dL/dx_i = 0 != 1/sigma.",
      observations: [
        {
          criterion_id: "dependency",
          judgment: "met",
          quote: "L = sum_j x_hat_j, which is identically 0",
          equivalent_proof: true,
        },
      ],
      quality: "fluent",
    });
    expect(dEquiv.closed).toBe(true);
    expect(dEquiv.directive.kind).toBe("confirm");
    expect(dEquiv.derivedGrade).toBe("easy");

    // Criterion-local probe limit: if Turn 3 ALSO missed `scope`, server issues `teach_then_close`
    const dLimit = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s2,
      turnId: "t3_miss",
      learnerText: "still just x_i",
      observations: [{ criterion_id: "scope", judgment: "contradicted", quote: "still just x_i" }],
    });
    expect(dLimit.closed).toBe(true);
    expect(dLimit.demonstrated).toBe(false);
    expect(dLimit.directive.kind).toBe("teach_then_close");
    expect(dLimit.derivedGrade).toBe("again");

    // Ambiguous card -> settle unscored with zero penalty
    const dAmb = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex,
      prevState: s0,
      turnId: "t_amb",
      learnerText: "this question is underspecified",
      ambiguousRequest: "Prompt asks why != without specifying whether statistics are detached.",
    });
    expect(dAmb.closed).toBe(true);
    expect(dAmb.unscored).toBe(true);
    expect(dAmb.derivedGrade).toBeNull();
    expect(dAmb.directive.kind).toBe("settle_unscored");
  });

  it("tool handler validates criterion IDs, returns server directive, and canonical packet includes criteria + lastQuestion", async () => {
    const dir = tempDir();
    const reg = new Registry(dir);
    const stores = new Stores(dir);
    const user = reg.createUser("alice");
    const toolReg = new MyelinToolRegistry(stores, null);
    const ex = makeLayerNormExercise("u_ln");
    const s0 = initAttemptState(ex, 0);

    const principal: AgentPrincipal = {
      userId: user.id,
      clientId: "internal",
      profile: "drill_coach",
      grants: defaultGrantsForProfile("drill_coach"),
    };
    const lease = {
      ...createExternalTurnLease(principal),
      mode: "CHECK" as const,
      learnerText: "because mu and sigma depend on x",
      exercise: ex,
      attemptState: s0,
      stagedPlan: emptyStagedTurnPlan(),
    };

    // Unknown criterion_id rejected with valid IDs listed
    const bad = await toolReg.dispatch({
      name: "record_turn_assessment",
      rawInput: { observations: [{ criterion_id: "invented_id", judgment: "met" }] },
      principal,
      lease,
    });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe("BAD_INPUT");
    expect(bad.error?.message).toContain("dependency");

    // Valid criterion observation returns server directive directly in tool response!
    const ok = await toolReg.dispatch({
      name: "record_turn_assessment",
      rawInput: {
        observations: [
          { criterion_id: "dependency", judgment: "met", quote: "mu and sigma depend on x" },
          { criterion_id: "scope", judgment: "open" },
        ],
      },
      principal,
      lease,
    });
    expect(ok.ok).toBe(true);
    expect((ok.data as { directive: { kind: string; criterionId?: string } }).directive).toMatchObject({
      kind: "ask_one",
      criterionId: "scope",
    });

    // Canonical packet carries exercise contract, criteria states, and lastQuestion cleanly (without sitting noise)
    const packet = buildCanonicalTurnPacket({
      exercise: ex,
      attemptState: {
        ...lease.stagedPlan.decision!.nextState,
        lastQuestion: { turnId: "t1", criterionId: "scope", text: "Which x_hat_j move?" },
      },
      mode: "CHECK",
      unitId: "u_ln",
      unitText: "LayerNorm backward pass",
      unitKind: "concept",
      learnerInput: "they all move then",
      recentTurns: [
        { user: "mu and sigma depend on x", coach: "Which x_hat_j move?" },
      ],
    });
    expect(packet.stablePrefix).toContain("<exercise_contract");
    expect(packet.stablePrefix).toContain('deliverable="causal_explanation"');
    expect(packet.turnDelta).toContain('id="dependency" status="met"');
    expect(packet.turnDelta).toContain('<last_question criterion="scope">Which x_hat_j move?</last_question>');
    expect(packet.turnDelta).not.toContain("sitting");

    stores.close();
    reg.close();
  });

  it("end-to-end replay across web routes (/check + /followup) and canonical /turn preserves middle turns, exercise binding, attempt_state, and SSE receipts", async () => {
    const dir = tempDir();
    const reg = new Registry(dir);
    const stores = new Stores(dir);
    const user = reg.createUser("ben");
    const store = stores.get(user.id);
    const now = Date.now();
    const uId = uuidv7(now);
    store.append([
      makeEvent(
        "unit.found",
        {
          unit_id: uId,
          text: "In LayerNorm's backward pass, perturbing x_i shifts mu and sigma for all features.",
          kind: "concept",
          topic: "LayerNorm",
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now), device_id: "test", ts: now },
      ),
    ]);

    const ex = makeLayerNormExercise(uId);
    store.saveExercise(ex, now);

    // Scripted OpenRouter mock verifying the exact canonical packets received on all 3 turns
    // and simulating tool-calling `record_turn_assessment` + plain Markdown prose.
    const seenUserPayloads: string[] = [];
    let callStep = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: { role: string; content: string; tool_call_id?: string }[];
      };
      const lastMsg = body.messages.at(-1);
      if (lastMsg?.role === "user") {
        const contentStr = String(lastMsg.content);
        if (!contentStr.includes("<attempt_state")) {
          // Background prompt warming call after pass -> return simple ExerciseV2 JSON cleanly
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      setup: "Warmup setup.",
                      requests: [{ id: "main", text: "Explain the next step.", deliverable: "causal_explanation" }],
                      required: [{ id: "c1", requestId: "main", unitId: uId, accepts: "Core claim." }],
                      starter: null,
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        seenUserPayloads.push(contentStr);
        callStep++;
        const turnIdx = ((callStep - 1) % 3) + 1;
        if (turnIdx === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "record_turn_assessment",
                          arguments: JSON.stringify({
                            observations: [
                              { criterion_id: "dependency", judgment: "met", quote: "mu and sigma are also themselves function of x" },
                              { criterion_id: "scope", judgment: "open" },
                            ],
                          }),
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
        if (turnIdx === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_2",
                        type: "function",
                        function: {
                          name: "record_turn_assessment",
                          arguments: JSON.stringify({
                            observations: [{ criterion_id: "scope", judgment: "contradicted", quote: "xi" }],
                          }),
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
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_3",
                      type: "function",
                      function: {
                        name: "record_turn_assessment",
                        arguments: JSON.stringify({
                          observations: [{ criterion_id: "scope", judgment: "met", quote: "they all move then" }],
                        }),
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

      // Tool result received -> return crisp prose obeying the server directive!
      const toolResult = JSON.parse(String(lastMsg?.content ?? "{}")) as {
        data?: { directive?: { kind: string; probeNumber?: number } };
      };
      const dirKind = toolResult.data?.directive?.kind;
      const prose =
        dirKind === "confirm"
          ? "Right—because the shared statistics enter every normalized coordinate, loss gradients from all coordinates can reach $x_i$."
          : toolResult.data?.directive?.probeNumber === 2
            ? "Not just $\\hat{x}_i$—every $\\hat{x}_j$ shares the same scalar $\\mu$ and $\\sigma$. Which $\\hat{x}_j$ move?"
            : "Good start on the indirect paths. When $x_i$ shifts $\\mu$ and $\\sigma$, which normalized outputs $\\hat{x}_j$ are affected?";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: prose } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const toolRegistry = new MyelinToolRegistry(stores, null);
    const judge = new FastJudge({
      apiKey: "test-key",
      fetchFn: mockFetch,
      toolRegistry,
    });
    const app = createApp({ registry: reg, stores, judge, toolRegistry });

    // Sign in as `ben`
    const tok = reg.issueLink(user.id);
    const loginRes = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const reqJson = (path: string, body: Record<string, unknown>) =>
      app.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        }),
      );

    // --- Replay A: Web routes (/api/drill/check -> /api/drill/followup -> /api/drill/followup) ---
    const attA = uuidv7(now + 10);
    const a1 = await (
      await reqJson("/api/drill/check", {
        attempt_id: attA,
        exercise_id: ex.id,
        unit_id: uId,
        depth: "rebuild",
        attempt: "because mu and sigma are also themselves function of x so multivariate chain rule tells you you have to sum these 3 controbutions",
        latency_ms: 8000,
        hints_used: 0,
      })
    ).json() as { ok: boolean };
    expect(a1.ok).toBe(false);

    const a2 = await (
      await reqJson("/api/drill/followup", {
        attempt_id: attA,
        exercise_id: ex.id,
        unit_id: uId,
        depth: "rebuild",
        question: "xi",
        latency_ms: 4000,
        hints_used: 0,
      })
    ).json() as { ok: boolean };
    expect(a2.ok).toBe(false);

    const a3 = await (
      await reqJson("/api/drill/followup", {
        attempt_id: attA,
        exercise_id: ex.id,
        unit_id: uId,
        depth: "rebuild",
        question: "they all move then",
        latency_ms: 5000,
        hints_used: 0,
      })
    ).json() as { ok: boolean; grade: string };
    expect(a3.ok).toBe(true);
    expect(a3.grade).toBe("hard");

    const savedA = store.getAttempt(attA)!;
    expect(savedA.status).toBe("passed");
    expect(savedA.attempt_state?.phase).toBe("assisted_completion");
    expect(savedA.attempt_state?.criteria.find((c) => c.id === "dependency")?.support).toBe("none");
    expect(savedA.attempt_state?.criteria.find((c) => c.id === "scope")?.status).toBe("met");

    // --- Replay B: Canonical /api/drill/turn (including exercise_id binding + SSE receipt retention on Turn 3!) ---
    const attB = uuidv7(now + 20);
    const b1 = await (
      await reqJson("/api/drill/turn", {
        attempt_id: attB,
        exercise_id: ex.id,
        turn_id: "turn_b1",
        intent: "check",
        unit_id: uId,
        depth: "rebuild",
        text: "because mu and sigma are also themselves function of x so multivariate chain rule tells you you have to sum these 3 controbutions",
      })
    ).json() as { ok: boolean };
    expect(b1.ok).toBe(false);

    // Turn 2 via /turn
    const b2 = await (
      await reqJson("/api/drill/turn", {
        attempt_id: attB,
        turn_id: "turn_b2",
        intent: "check",
        unit_id: uId,
        text: "xi",
      })
    ).json() as { ok: boolean };
    expect(b2.ok).toBe(false);

    // Turn 3 via /turn?stream=1 — verify BOTH middle turn ("xi") in prompt AND SSE receipt retention!
    const b3Stream = await reqJson("/api/drill/turn?stream=1", {
      attempt_id: attB,
      turn_id: "turn_b3",
      intent: "check",
      unit_id: uId,
      text: "they all move then",
    });
    expect(b3Stream.status).toBe(200);
    const sseText = await b3Stream.text();
    expect(sseText).toContain("event: done");
    // Prompt sent to model on Turn 3 via /turn MUST contain Turn 2's middle exchange & last_question!
    const lastSeenPayload = seenUserPayloads.at(-1)!;
    expect(lastSeenPayload).toContain("xi");
    expect(lastSeenPayload).toContain('<last_question criterion="scope">');
    expect(lastSeenPayload).toContain('id="dependency" status="met"');

    // Replaying exact same `turn_id` ("turn_b3") returns cached completed JSON receipt instead of re-running LLM!
    const countBeforeReplay = seenUserPayloads.length;
    const replayRes = await reqJson("/api/drill/turn", {
      attempt_id: attB,
      turn_id: "turn_b3",
      intent: "check",
      unit_id: uId,
      text: "they all move then",
    });
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { ok: boolean; grade: string };
    expect(replayJson.ok).toBe(true);
    expect(replayJson.grade).toBe("hard");
    expect(seenUserPayloads.length).toBe(countBeforeReplay);

    stores.close();
    reg.close();
  });

  it("passes atomic ATAC-seq & LayerNorm density answers on turn 1, probes real gaps (3-path & variance misconception), and excludes raw unit text from <private_criteria>", () => {
    // 1. ATAC-seq accessibility-only contract: "physical openness" closes immediately on turn 1 with zero assistance
    const atacEx: ExerciseV2 = {
      version: 2,
      id: "ex_atac_1",
      depth: "explain",
      modality: "direct",
      unitIds: ["u_atac"],
      public: {
        setup: "In one cell type, Region A and Region B have equal DNA copy number, yet ATAC-seq peaks at A and is flat at B.",
        requests: [{ id: "main", text: "Why does ATAC-seq peak at Region A and stay flat at Region B?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [
        {
          id: "accessibility",
          requestId: "main",
          unitId: "u_atac",
          accepts: "ATAC-seq measures physical chromatin accessibility (open vs tightly packed DNA).",
        },
      ],
    };
    const atacPacket = buildCanonicalTurnPacket({
      exercise: atacEx,
      attemptState: initAttemptState(atacEx, 0),
      mode: "CHECK",
      unitId: "u_atac",
      unitText: "ATAC-seq measures chromatin accessibility; open peaks are typically active promoters or enhancers.",
      unitKind: "mechanism",
      learnerInput: "physical openness",
    });
    // Raw multi-fact unit prose (including secondary examples like "promoters or enhancers") MUST NOT leak into <private_criteria>
    expect(atacPacket.stablePrefix).not.toContain("promoters or enhancers");
    expect(atacPacket.stablePrefix).not.toContain("<target_unit");
    expect(atacPacket.stablePrefix).toContain('id="accessibility"');

    const atacDec = decideAttemptTurn({
      mode: "CHECK",
      exercise: atacEx,
      prevState: initAttemptState(atacEx, 0),
      turnId: "t_atac_1",
      learnerText: "physical openness",
      observations: [{ criterion_id: "accessibility", judgment: "met", quote: "physical openness" }],
      quality: "solid",
      latencyMs: 6000,
    });
    expect(atacDec.closed).toBe(true);
    expect(atacDec.directive.kind).toBe("confirm");
    expect(atacDec.derivedGrade).toBe("good");
    expect(atacDec.effectiveHints).toBe(0);

    // 2. LayerNorm contrast: density-only card confirms immediately vs explicit 3-path derivation card probes the direct path
    const lnDensityOnly: ExerciseV2 = {
      version: 2,
      id: "ex_ln_density",
      depth: "explain",
      modality: "direct",
      unitIds: ["u_ln"],
      public: {
        setup: "LayerNorm broadcasts mean mu and std sigma across all d features.",
        requests: [{ id: "main", text: "Why is the Jacobian dx_hat/dx dense rather than diagonal?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [
        {
          id: "shared_stats",
          requestId: "main",
          unitId: "u_ln",
          accepts: "Perturbing x_i changes shared mu and sigma, which enter every normalized coordinate x_hat_j.",
        },
      ],
    };
    const lnDensityDec = decideAttemptTurn({
      mode: "CHECK",
      exercise: lnDensityOnly,
      prevState: initAttemptState(lnDensityOnly, 0),
      turnId: "t_ln_d1",
      learnerText: "because sigma and mu depend on all features and rescale every x_hat_j",
      observations: [{ criterion_id: "shared_stats", judgment: "met", quote: "sigma and mu depend on all features" }],
      quality: "solid",
    });
    expect(lnDensityDec.closed).toBe(true);
    expect(lnDensityDec.directive.kind).toBe("confirm");

    const lnThreePaths: ExerciseV2 = {
      version: 2,
      id: "ex_ln_3path",
      depth: "rebuild",
      modality: "direct",
      unitIds: ["u_ln"],
      public: {
        setup: "LayerNorm computes x_hat = (x - mu) / sigma.",
        requests: [{ id: "derive", text: "Derive all pathways through which perturbing x_i affects x_hat.", deliverable: "derivation" }],
        starter: null,
      },
      required: [
        { id: "indirect", requestId: "derive", unitId: "u_ln", accepts: "Indirect paths via broadcast mu and sigma." },
        { id: "direct", requestId: "derive", unitId: "u_ln", accepts: "Direct path via x_i in x_i - mu affecting x_hat_i." },
      ],
    };
    const lnThreeDec = decideAttemptTurn({
      mode: "CHECK",
      exercise: lnThreePaths,
      prevState: initAttemptState(lnThreePaths, 0),
      turnId: "t_ln_3p1",
      learnerText: "because sigma and mu depend on all features",
      observations: [
        { criterion_id: "indirect", judgment: "met", quote: "sigma and mu depend on all features" },
        { criterion_id: "direct", judgment: "open" },
      ],
    });
    expect(lnThreeDec.closed).toBe(false);
    expect(lnThreeDec.directive.kind).toBe("ask_one");
    if (lnThreeDec.directive.kind === "ask_one") {
      expect(lnThreeDec.directive.criterionId).toBe("direct");
    }

    // 3. Negative control: variance floating-point misconception MUST probe (never pass a wrong mechanism)
    const varEx: ExerciseV2 = {
      version: 2,
      id: "ex_var",
      depth: "explain",
      modality: "direct",
      unitIds: ["u_var"],
      public: {
        setup: "A kernel computes variance in float32 via mean(x^2) - mu^2 when |mu| >> sigma.",
        requests: [{ id: "main", text: "Why does this one-pass variance formula fail in floating point?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [
        {
          id: "cancellation",
          requestId: "main",
          unitId: "u_var",
          accepts: "Catastrophic cancellation when subtracting two nearly equal large numbers mean(x^2) and mu^2.",
        },
      ],
    };
    const varDec = decideAttemptTurn({
      mode: "CHECK",
      exercise: varEx,
      prevState: initAttemptState(varEx, 0),
      turnId: "t_var_1",
      learnerText: "use Welford online updates because squaring overflows int32",
      observations: [{ criterion_id: "cancellation", judgment: "contradicted", quote: "squaring overflows int32" }],
    });
    expect(varDec.closed).toBe(false);
    expect(varDec.directive.kind).toBe("ask_one");
  });

  it("persists and reloads full ExerciseV2 across server restart, regenerates rejected double-barreled v10 prompts, forwards exercise_id on first clarify, and supports JSON observations", async () => {
    const dir = tempDir();
    const cachePath = join(dir, "prompts.json");
    const unit = {
      id: "u_atac",
      text: "ATAC-seq measures chromatin accessibility; peaks are typically active promoters or enhancers.",
      kind: "mechanism",
      topic: "Genomics",
    };

    // 1. First generation returns a double-barreled question -> rejected -> regenerated cleanly as atomic v10 contract!
    let genCalls = 0;
    const promptFetch: typeof fetch = async () => {
      genCalls++;
      const payload =
        genCalls === 1
          ? {
              setup: "Region A and B have equal copy number.",
              requests: [
                {
                  id: "main",
                  text: "Why does ATAC-seq peak at A, and what regulatory element does A represent?",
                  deliverable: "causal_explanation",
                },
              ],
              required: [
                { id: "acc", requestId: "main", unitId: "u_atac", accepts: "Chromatin accessibility." },
                { id: "reg", requestId: "main", unitId: "u_atac", accepts: "Promoters or enhancers." },
              ],
              starter: null,
            }
          : {
              target_claim: "ATAC-seq measures physical chromatin accessibility",
              setup: "In one cell type, Region A and Region B have equal DNA copy number.",
              requests: [
                {
                  id: "main",
                  text: "Why does ATAC-seq show a tall peak at Region A and flat signal at Region B?",
                  deliverable: "causal_explanation",
                },
              ],
              required: [
                {
                  id: "accessibility",
                  requestId: "main",
                  unitId: "u_atac",
                  accepts: "ATAC-seq measures physical chromatin accessibility (open vs packed DNA).",
                },
              ],
              starter: null,
            };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const judge1 = new FastJudge({ apiKey: "test-key", cachePath, fetchFn: promptFetch });
    const generated = await judge1.promptEntryFor(unit, [], "explain", { variant: 0, modality: "direct" });
    expect(genCalls).toBe(2); // rejected oversized first output, regenerated clean atomic contract
    expect(generated.exercise).toBeTruthy();
    expect(generated.exercise!.required).toHaveLength(1);
    expect(generated.exercise!.required[0]!.id).toBe("accessibility");

    // 2. Simulate server restart: new FastJudge reloads cache from disk with ZERO LLM calls and preserves exact ExerciseV2!
    let restartCalls = 0;
    const judge2 = new FastJudge({
      apiKey: "test-key",
      cachePath,
      fetchFn: async () => {
        restartCalls++;
        // OpenRouter JSON fallback returns per-criterion observations!
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    message: "Spot on—ATAC-seq reads out physical chromatin accessibility.",
                    closed: true,
                    demonstrated: true,
                    observations: [{ criterion_id: "accessibility", judgment: "met", quote: "physical openness" }],
                    quality: "solid",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const reloaded = judge2.peekPromptEntry(unit, "explain", [], 0, "direct");
    expect(reloaded?.exercise).toEqual(generated.exercise);
    expect(restartCalls).toBe(0);

    // 3. First-turn clarify via /api/drill/turn carries exercise_id and binds the authoritative ExerciseV2!
    const reg = new Registry(dir);
    const stores = new Stores(dir);
    const user = reg.createUser("ben");
    const store = stores.get(user.id);
    const now = Date.now();
    store.append([
      makeEvent(
        "unit.found",
        {
          unit_id: unit.id,
          text: unit.text,
          kind: "mechanism",
          topic: "Genomics",
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now), device_id: "test", ts: now },
      ),
    ]);
    store.saveExercise(reloaded!.exercise!, now);

    const app = createApp({ registry: reg, stores, judge: judge2 });
    const tok = reg.issueLink(user.id);
    const loginRes = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const attId = uuidv7(now + 10);

    const clarifyRes = await app.fetch(
      new Request("http://localhost/api/drill/turn", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          attempt_id: attId,
          exercise_id: reloaded!.exercise!.id,
          turn_id: "t_clar_1",
          intent: "clarify",
          unit_id: unit.id,
          depth: "explain",
          text: "what does 1D peak mean here?",
        }),
      }),
    );
    expect(clarifyRes.status).toBe(200);
    const afterClarify = store.getAttempt(attId)!;
    expect(afterClarify.exercise?.id).toBe(reloaded!.exercise!.id);
    expect(afterClarify.exercise?.v2?.required[0]?.id).toBe("accessibility");

    // 4. Subsequent check via OpenRouter JSON observations confirms cleanly on turn 1!
    const checkRes = await app.fetch(
      new Request("http://localhost/api/drill/turn", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          attempt_id: attId,
          turn_id: "t_chk_1",
          intent: "check",
          unit_id: unit.id,
          text: "physical openness",
        }),
      }),
    );
    expect(checkRes.status).toBe(200);
    const checkJson = (await checkRes.json()) as { ok: boolean; grade: string };
    expect(checkJson.ok).toBe(true);
    expect(checkJson.grade).toBe("good");
    expect(store.getAttempt(attId)?.attempt_state?.criteria[0]?.id).toBe("accessibility");
    expect(store.getAttempt(attId)?.attempt_state?.criteria[0]?.status).toBe("met");

    stores.close();
    reg.close();
  });

  it("enforces Carbon Phase 1 probe caps, speechAct routing, section-aware learner memory, 0ms REVEAL, and SQLite prompt cache", async () => {
    // 1. Tighter probe cap: explain/recall cap at 1 follow-up; rebuild caps globally at 2 probes without progress
    const explainEx: ExerciseV2 = {
      version: 2,
      id: "ex_explain_cap",
      depth: "explain",
      modality: "direct",
      unitIds: ["u_cap"],
      public: {
        setup: "ATAC-seq shows a tall peak at Region A.",
        requests: [{ id: "main", text: "What physical property does ATAC-seq measure?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [{ id: "acc", requestId: "main", unitId: "u_cap", accepts: "Chromatin accessibility (open DNA)." }],
    };
    const e0 = initAttemptState(explainEx, 0);
    const e1 = decideAttemptTurn({
      mode: "CHECK",
      exercise: explainEx,
      prevState: e0,
      turnId: "et1",
      learnerText: "gene expression",
      observations: [{ criterion_id: "acc", judgment: "contradicted" }],
    });
    expect(e1.closed).toBe(false);
    expect(e1.directive.kind).toBe("ask_one");
    const e2 = decideAttemptTurn({
      mode: "CHECK",
      exercise: explainEx,
      prevState: { ...e1.nextState, lastQuestion: { turnId: "et1", criterionId: "acc", text: "What physical DNA state lets Tn5 cut?" } },
      turnId: "et2",
      learnerText: "methylation",
      observations: [{ criterion_id: "acc", judgment: "contradicted" }],
    });
    expect(e2.closed).toBe(true);
    expect(e2.directive.kind).toBe("teach_then_close");
    expect(e2.derivedGrade).toBe("again");
    const packetAfter1 = buildCanonicalTurnPacket({
      exercise: explainEx,
      attemptState: e1.nextState,
      mode: "CHECK",
      unitId: "u_cap",
      unitText: "ATAC-seq measures chromatin accessibility.",
      unitKind: "concept",
      firstContact: false,
      learnerInput: "methylation",
    });
    expect(packetAfter1.turnDelta).toContain('probes_remaining="0"');
    expect(packetAfter1.turnDelta).toContain('probes="0/1"');

    // 2. Semantic speechAct routing: tool schema exposes speech_act; clarification_question keeps open without incrementing probe count; give_up closes immediately
    expect(ACTION_TOOL_JSON_SCHEMAS.record_turn_assessment.properties.speech_act.enum).toEqual([
      "attempt",
      "clarification_question",
      "give_up",
    ]);
    const eClar = decideAttemptTurn({
      mode: "CHECK",
      exercise: explainEx,
      prevState: e0,
      turnId: "et_clar",
      learnerText: "wasn't this my first argument?",
      speechAct: "clarification_question",
      observations: [],
    });
    expect(eClar.closed).toBe(false);
    expect(eClar.directive.kind).toBe("clarify_keep_open");
    expect(eClar.nextState.criteria[0]?.probesWithoutProgress).toBe(0);
    expect(eClar.nextState.criteria[0]?.support).toBe("none");

    const eGiveUp = decideAttemptTurn({
      mode: "CHECK",
      exercise: explainEx,
      prevState: e0,
      turnId: "et_giveup",
      learnerText: "idk just show me",
      speechAct: "give_up",
      observations: [],
    });
    expect(eGiveUp.closed).toBe(true);
    expect(eGiveUp.directive.kind).toBe("teach_then_close");
    expect(eGiveUp.derivedGrade).toBe("again");

    // Global probe cap on 2-criterion rebuild exercise
    const rebuildEx = makeLayerNormExercise("u_ln_cap");
    const r0 = initAttemptState(rebuildEx, 0);
    const r1 = decideAttemptTurn({
      mode: "CHECK",
      exercise: rebuildEx,
      prevState: r0,
      turnId: "rt1",
      learnerText: "guess 1",
      observations: [{ criterion_id: "dependency", judgment: "open" }, { criterion_id: "scope", judgment: "open" }],
    });
    expect(r1.closed).toBe(false);
    const r2 = decideAttemptTurn({
      mode: "CHECK",
      exercise: rebuildEx,
      prevState: { ...r1.nextState, lastQuestion: { turnId: "rt1", criterionId: "dependency", text: "Q1?" } },
      turnId: "rt2",
      learnerText: "guess 2",
      observations: [{ criterion_id: "dependency", judgment: "contradicted" }],
    });
    expect(r2.closed).toBe(false);
    const r3 = decideAttemptTurn({
      mode: "CHECK",
      exercise: rebuildEx,
      prevState: { ...r2.nextState, lastQuestion: { turnId: "rt2", criterionId: "dependency", text: "Q2?" } },
      turnId: "rt3",
      learnerText: "still guessing",
      observations: [{ criterion_id: "scope", judgment: "contradicted" }],
    });
    expect(r3.closed).toBe(true);
    expect(r3.directive.kind).toBe("teach_then_close");

    // 3. Section-aware learner.md parsing preserves full Notation past 520 chars & omits Cross-Cutting Habits from prompt generation
    const longBg = "B".repeat(600);
    const learnerMd = [
      "## Background & Pace",
      longBg,
      "",
      "## Cross-Cutting Habits",
      "- Terse first passes: always prompt upfront for complete expressions.",
      "",
      "## Notation & Explanation Style",
      "- Uses PyTorch tensor notation with einops.",
      "- Prefers compact index-free derivations.",
    ].join("\n");
    const sections = parseLearnerMemorySections(learnerMd);
    expect(sections["background & pace"]).toContain("BBBB");
    expect(sections["cross-cutting habits"]).toContain("Terse first passes");
    expect(sections["notation & explanation style"]).toContain("einops");
    expect(compactNotationPreferences(learnerMd)).toContain("einops");
    expect(compactNotationPreferences(learnerMd)).not.toContain("Terse first passes");
    const promptCtx = promptGenerationLearnerContext(learnerMd);
    expect(promptCtx).toContain("einops");
    expect(promptCtx).not.toContain("Terse first passes");

    // 4. 0ms REVEAL fast-path: skips tools completely on OpenRouter and closes immediately as again
    const revealBodies: Record<string, unknown>[] = [];
    const revealJudge = new FastJudge({
      apiKey: "test-key",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        revealBodies.push(body);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ok: false,
                    message: "ATAC-seq measures chromatin accessibility—open DNA where Tn5 transposase can insert.",
                    grade: "again",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const revealVerdict = await revealJudge.check({
      prompt: renderExercisePrompt(explainEx),
      exercise: explainEx,
      attemptState: e0,
      turnId: "t_rev",
      unitId: "u_cap",
      unitText: "ATAC-seq measures chromatin accessibility.",
      unitKind: "mechanism",
      depth: "explain",
      attempt: "Show answer.",
      latencyMs: null,
      hintsUsed: 0,
      showPivot: true,
    });
    expect(revealVerdict.ok).toBe(true);
    expect(revealVerdict.grade).toBe("again");
    expect(revealVerdict.decision?.directive.kind).toBe("teach_then_close");
    expect(revealBodies).toHaveLength(1);
    expect(revealBodies[0]?.tools).toBeUndefined();

    // 5. Per-user SQLite drill_exercises cache persists across FastJudge restart & invalidates on supersede
    const dir = tempDir();
    const reg = new Registry(dir);
    const stores = new Stores(dir);
    const userA = reg.createUser("alice");
    const userB = reg.createUser("bob");
    const unit = {
      id: "u_sql_cache",
      text: "LayerNorm normalizes across the feature dimension per token.",
      kind: "mechanism",
      topic: "Transformers",
    };

    let genCalls = 0;
    const judge1 = new FastJudge({
      apiKey: "test-key",
      fetchFn: async () => {
        genCalls += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    setup: "A transformer block receives activations $x \\in \\mathbb{R}^{B \\times T \\times D}$.",
                    requests: [
                      {
                        id: "main",
                        text: "Why does LayerNorm avoid batch-size dependence on these activations?",
                        deliverable: "causal_explanation",
                      },
                    ],
                    required: [
                      {
                        id: "feature_axis",
                        requestId: "main",
                        unitId: unit.id,
                        accepts: "Normalizes over the feature dimension D independently per token so statistics do not depend on batch size.",
                      },
                    ],
                    starter: null,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    // Wire SQLite cache via createApp (no prompts.json!)
    createApp({ registry: reg, stores, judge: judge1 });
    const generated = await judge1.promptEntryFor(unit, [], "explain", { userId: userA.id });
    expect(genCalls).toBe(1);
    expect(generated.exercise?.required[0]?.id).toBe("feature_axis");

    // Restart with a fresh FastJudge + createApp -> SQLite cache hit for userA, miss for userB
    let restartCalls = 0;
    const judge2 = new FastJudge({
      apiKey: "test-key",
      fetchFn: async () => {
        restartCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
    });
    createApp({ registry: reg, stores, judge: judge2 });
    const reloadedA = judge2.peekPromptEntry(unit, "explain", [], 0, "direct", [], userA.id);
    const reloadedB = judge2.peekPromptEntry(unit, "explain", [], 0, "direct", [], userB.id);
    expect(reloadedA?.exercise).toEqual(generated.exercise);
    expect(reloadedB).toBeNull();
    expect(restartCalls).toBe(0);

    // Superseding cached prompts invalidates BOTH the live in-memory FastJudge AND SQLite on restart
    judge2.invalidateUnitCache(unit.id, userA.id);
    expect(judge2.peekPromptEntry(unit, "explain", [], 0, "direct", [], userA.id)).toBeNull();
    const judge3 = new FastJudge({ apiKey: "test-key" });
    createApp({ registry: reg, stores, judge: judge3 });
    expect(judge3.peekPromptEntry(unit, "explain", [], 0, "direct", [], userA.id)).toBeNull();

    stores.close();
    reg.close();
  });

  it("covers all Astra audit fixes: probesIssued cap, JSON unscored/help_given, REVEAL tool suppression with registry, override modality & in-flight race, /api/events reword invalidation, and warmPrompts learnerMemory", async () => {
    // 1. Two-criterion rebuild: resolving criterion 1 then missing criterion 2 still caps at 2 ask_one questions (not 3), while clarification stays free
    const ex2 = makeLayerNormExercise("u_ln_probes");
    const s0 = initAttemptState(ex2, 0);
    const t1 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex2,
      prevState: s0,
      turnId: "p1",
      learnerText: "mu and sigma depend on x_i",
      observations: [{ criterion_id: "dependency", judgment: "met", quote: "mu and sigma depend on x_i" }, { criterion_id: "scope", judgment: "open" }],
    });
    expect(t1.directive.kind).toBe("ask_one");
    expect(t1.nextState.probesIssued).toBe(1);

    // Clarification turn does NOT consume probesIssued
    const tClar = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex2,
      prevState: { ...t1.nextState, lastQuestion: { turnId: "p1", criterionId: "scope", text: "Which outputs move?" } },
      turnId: "p_clar",
      learnerText: "do you mean outputs j != i?",
      speechAct: "clarification_question",
      observations: [],
    });
    expect(tClar.directive.kind).toBe("clarify_keep_open");
    expect(tClar.nextState.probesIssued).toBe(1);

    const t2 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex2,
      prevState: tClar.nextState,
      turnId: "p2",
      learnerText: "only x_i",
      observations: [{ criterion_id: "scope", judgment: "contradicted" }],
    });
    expect(t2.directive.kind).toBe("ask_one");
    expect(t2.nextState.probesIssued).toBe(2);

    const t3 = decideAttemptTurn({
      mode: "CHECK",
      exercise: ex2,
      prevState: { ...t2.nextState, lastQuestion: { turnId: "p2", criterionId: "scope", text: "Every x_hat_j shares mu and sigma — which move?" } },
      turnId: "p3",
      learnerText: "still unsure",
      observations: [{ criterion_id: "scope", judgment: "contradicted" }],
    });
    expect(t3.closed).toBe(true);
    expect(t3.directive.kind).toBe("teach_then_close");

    // 2. OpenRouter JSON fallback forwards unscored=true & help_given, and REVEAL suppresses tools even when toolRegistry + agentContext are attached
    const dir = tempDir();
    const reg = new Registry(dir);
    const stores = new Stores(dir);
    const user = reg.createUser("ben");
    const store = stores.get(user.id);
    const registry = new MyelinToolRegistry(stores);

    const jsonFallbackJudge = new FastJudge({
      apiKey: "test-key",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ok: false,
                    message: "Fair catch — the prompt wording was ambiguous, settling unscored.",
                    ambiguous_request: "Prompt omitted whether eps=0.",
                    observations: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const ambVerdict = await jsonFallbackJudge.check({
      prompt: renderExercisePrompt(ex2),
      exercise: ex2,
      attemptState: s0,
      turnId: "t_amb",
      unitId: "u_ln_probes",
      unitText: "LayerNorm couples features through mu and sigma.",
      unitKind: "mechanism",
      depth: "rebuild",
      attempt: "is eps zero?",
      latencyMs: 3000,
      hintsUsed: 0,
    });
    expect(ambVerdict.unscored).toBe(true);
    expect(ambVerdict.decision?.unscored).toBe(true);

    const revealBodies: Record<string, unknown>[] = [];
    const revealWithToolsJudge = new FastJudge({
      apiKey: "test-key",
      toolRegistry: registry,
      fetchFn: async (_url, init) => {
        revealBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Here is the core pivot directly.",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const revVerdict = await revealWithToolsJudge.check({
      prompt: renderExercisePrompt(ex2),
      exercise: ex2,
      attemptState: s0,
      turnId: "t_rev2",
      unitId: "u_ln_probes",
      unitText: "LayerNorm couples features through mu and sigma.",
      unitKind: "mechanism",
      depth: "rebuild",
      attempt: "Show answer.",
      latencyMs: null,
      hintsUsed: 0,
      showPivot: true,
      agentContext: {
        userId: user.id,
        profile: "drill_coach" as const,
        mode: "REVEAL" as const,
        resource: { kind: "attempt" as const, id: "att_audit_1" },
        turnId: "t_rev2",
        expectedRevision: 0,
        learnerText: "Show answer.",
        exercise: ex2,
        attemptState: s0,
      },
    });
    expect(revVerdict.ok).toBe(true);
    expect(revVerdict.grade).toBe("again");
    expect(revealBodies).toHaveLength(1);
    expect(revealBodies[0]?.tools).toBeUndefined();

    // 3. Override modality + in-flight foreground generation race cannot overwrite a newer override;
    //    AND /api/events unit.reworded invalidates live cache; AND warmPrompts forwards learnerMemory.
    let resolveDeferred!: (v: Response) => void;
    const deferredResp = new Promise<Response>((res) => {
      resolveDeferred = res;
    });
    const warmBodies: string[] = [];
    const raceJudge = new FastJudge({
      apiKey: "test-key",
      fetchFn: async (_url, init) => {
        const bodyStr = String(init?.body ?? "");
        if (bodyStr.includes("u_warm_mem")) {
          warmBodies.push(bodyStr);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      setup: "Given tensors $Q, K$.",
                      requests: [{ id: "main", text: "Why scale dot products by $1/\\sqrt{d_k}$?", deliverable: "causal_explanation" }],
                      required: [{ id: "var", requestId: "main", unitId: "u_warm_mem", accepts: "Keeps logit variance O(1)." }],
                      starter: null,
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return deferredResp;
      },
    });
    const app = createApp({ registry: reg, stores, judge: raceJudge });
    const raceUnit = { id: "u_race", text: "Softmax temperature controls entropy.", kind: "definition", topic: "ML" };
    const now = Date.now();
    store.append([
      makeEvent(
        "unit.found",
        {
          unit_id: raceUnit.id,
          text: raceUnit.text,
          kind: raceUnit.kind,
          topic: raceUnit.topic,
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now), device_id: "test", ts: now },
      ),
    ]);

    // Start slow foreground generation for `contrast` modality
    const slowGen = raceJudge.promptEntryFor(raceUnit, [], "recall", { userId: user.id, modality: "contrast" });
    // Before slowGen resolves, override the prompt for `contrast` modality!
    raceJudge.overrideCachedPrompt(raceUnit, "recall", [], 0, "Corrected contrast prompt?", "Explicit contrast crux.", user.id, "contrast");
    // Now slowGen completes with stale output -> MUST NOT clobber the override!
    resolveDeferred(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  setup: "Stale setup.",
                  requests: [{ id: "main", text: "Stale prompt that must not win?", deliverable: "short_answer" }],
                  required: [{ id: "stale", requestId: "main", unitId: raceUnit.id, accepts: "Stale accepts." }],
                  starter: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await slowGen;
    expect(raceJudge.peekPromptEntry(raceUnit, "recall", [], 0, "contrast", [], user.id)?.prompt).toBe("Corrected contrast prompt?");

    // Learner-originated unit.reworded via /api/events immediately invalidates the live cache!
    const tok = reg.issueLink(user.id);
    const loginRes = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const devId = ((await loginRes.json()) as { device_id: string }).device_id;
    const rewordEv = makeEvent(
      "unit.reworded",
      { unit_id: raceUnit.id, text: raceUnit.text, kind: "mechanism", by: "learner" },
      { id: uuidv7(now + 50), device_id: devId, ts: now + 50 },
    );
    const evRes = await app.fetch(
      new Request("http://localhost/api/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ events: [rewordEv] }),
      }),
    );
    expect(evRes.status).toBe(200);
    expect(raceJudge.peekPromptEntry(raceUnit, "recall", [], 0, "contrast", [], user.id)).toBeNull();

    // warmPrompts forwards learnerMemory into prompt generation!
    raceJudge.warmPrompts([
      {
        userId: user.id,
        unit: { id: "u_warm_mem", text: "Attention scaling keeps variance O(1).", kind: "mechanism", topic: "ML" },
        restsOn: [],
        depth: "explain",
        learnerMemory: "## Notation & Explanation Style\n- Prefers einops notation with explicit shapes.",
      },
    ]);
    await new Promise((r) => setTimeout(r, 40));
    expect(warmBodies.length).toBe(1);
    expect(warmBodies[0]).toContain("Prefers einops notation");

    stores.close();
    reg.close();
  });

  it("validates unit atomicity signals and triggers a 1-shot tightening rewrite in crystallizeExploration", async () => {
    const validIds = new Set(["u_1", "u_2", "u_3", "u_4"]);

    // 1. Clean atomic claim with rests_on filtering, dedupe, and 3-item cap
    const ok = validateUnitAtomicity(
      {
        text: "Under $\\epsilon \\to 0$, RMSNorm($\\gamma=1$) projects $x$ onto the $\\sqrt{d}$-sphere, so its Jacobian is orthogonal to $\\hat{x}$.",
        kind: "result",
        observe_only: false,
        told: false,
        rests_on: ["u_1", "u_missing", "u_1", "u_2", "u_3", "u_4"],
        check_question: "Why is the RMSNorm Jacobian orthogonal to the normalized output?",
        check_accepts: "RMSNorm projects onto a constant-norm sphere, so perturbations along the output ray vanish.",
      },
      { validPrereqIds: validIds },
    );
    expect(ok.valid).toBe(true);
    expect(ok.needsRewrite).toBe(false);
    expect(ok.reasons).toEqual([]);
    expect(ok.unit?.rests_on).toEqual(["u_1", "u_2", "u_3"]);

    // 2. Rejects empty/short text and strips rests_on on observe_only thinking moves
    expect(validateUnitAtomicity({ text: "tiny" }).valid).toBe(false);
    const habit = validateUnitAtomicity(
      { text: "Test tensor shape identities on a D=2 toy example before simplifying.", observe_only: true, rests_on: ["u_1"] },
      { validPrereqIds: validIds },
    );
    expect(habit.valid).toBe(true);
    expect(habit.unit?.kind).toBe("thinking move");
    expect(habit.unit?.rests_on).toBeUndefined();

    // 3. Flags length > 260, bullet lists, compound check_question, and AND in check_accepts
    const bloated = validateUnitAtomicity({
      text: "A".repeat(265),
      check_question: "Why does ATAC-seq peak at A, and what regulatory element does A represent?",
      check_accepts: "Mentions chromatin openness AND identifies active promoters or enhancers.",
    });
    expect(bloated.valid).toBe(true);
    expect(bloated.needsRewrite).toBe(true);
    expect(bloated.reasons.length).toBe(3);

    const bulleted = validateUnitAtomicity({
      text: "LayerNorm facts:\n- subtracts mean\n- divides by std",
    });
    expect(bulleted.valid).toBe(true);
    expect(bulleted.needsRewrite).toBe(true);
    expect(bulleted.reasons).toContain("text contains bullet/list items");

    // 4. crystallizeExploration runs exactly one tightening pass when flagged and dedupes batch duplicates
    const seenPrompts: string[] = [];
    let call = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      call++;
      seenPrompts.push(String(init?.body ?? ""));
      const payload =
        call === 1
          ? {
              title: "ATAC-seq accessibility",
              suggested_units: [
                {
                  text: "ATAC-seq peaks indicate open chromatin; open regions are often active promoters, enhancers, or insulators across cell types, whereas closed heterochromatin blocks Tn5 transposase insertion and produces flat tracks even with identical copy number and sequencing depth.",
                  kind: "mechanism",
                  observe_only: false,
                  told: true,
                  rests_on: ["u_1"],
                  check_question: "Why does ATAC-seq peak at A, and what regulatory element is A?",
                  check_accepts: "Explains chromatin accessibility AND names promoters or enhancers.",
                },
              ],
            }
          : {
              title: "ATAC-seq accessibility",
              suggested_units: [
                {
                  text: "ATAC-seq peaks where chromatin is physically open to Tn5 insertion, independent of DNA copy number.",
                  kind: "mechanism",
                  observe_only: false,
                  told: true,
                  rests_on: ["u_1", "u_invalid"],
                  check_question: "Why can two equal-copy-number loci produce a peak vs a flat ATAC-seq track?",
                  check_accepts: "Tn5 only inserts into physically open, accessible chromatin.",
                },
                {
                  // Duplicate of unit 1 -> deduped cleanly
                  text: "ATAC-seq peaks where chromatin is physically open to Tn5 insertion, independent of DNA copy number.",
                  kind: "mechanism",
                  observe_only: false,
                  told: true,
                  rests_on: [],
                },
              ],
            };
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judge = new FastJudge({ apiKey: "test-key", fetchFn: mockFetch });
    const res = await judge.crystallizeExploration({
      title: "ATAC-seq",
      turns: [{ user: "Why does ATAC-seq peak?", coach: "Because Tn5 cuts physically accessible chromatin." }],
      existingUnits: [{ id: "u_1", text: "DNA wraps around nucleosomes in chromatin." }],
      alreadyCrystallized: [],
      activeHabits: [],
    });
    expect(call).toBe(2);
    expect(seenPrompts[1]).toContain("IMPORTANT TIGHTENING PASS");
    expect(res.suggested_units).toHaveLength(1);
    expect(res.suggested_units[0]!.text).toBe(
      "ATAC-seq peaks where chromatin is physically open to Tn5 insertion, independent of DNA copy number.",
    );
    expect(res.suggested_units[0]!.rests_on).toEqual(["u_1"]);
  });

  it("enforces Phase 2 attempt lifecycle: server-issued production attempts, receipt-before-revision replay, sketch hashing, idempotent gate continuation, and no production leak on settled gates", async () => {
    const dir = tempDir();
    const reg = new Registry(join(dir, "registry.sqlite"));
    const stores = new Stores(join(dir, "users"));
    const user = reg.createUser("phase2");
    const store = stores.get(user.id);
    const now = Date.now();
    const unitId = uuidv7(now - 5000);
    store.append([
      makeEvent(
        "unit.found",
        {
          unit_id: unitId,
          text: "RMSNorm omits mean centering so it needs one reduction instead of two.",
          kind: "mechanism",
          topic: "Normalization",
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now - 5000), device_id: "test", ts: now - 5000 },
      ),
    ]);

    let judgeTurnCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("required") && bodyStr.includes("requests")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    setup: "Comparing RMSNorm and LayerNorm kernels.",
                    requests: [{ id: "main", text: "Why does RMSNorm need fewer reductions than LayerNorm?", deliverable: "causal_explanation" }],
                    required: [{ id: "no_mean", requestId: "main", unitId, accepts: "RMSNorm drops mean subtraction so it avoids the mean reduction." }],
                    starter: null,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      judgeTurnCalls++;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ok: true,
                  grade: "good",
                  message: "Exactly right—dropping mean subtraction removes the first reduction.",
                  observations: [{ criterion_id: "no_mean", judgment: "met", quote: "drops mean subtraction" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judge = new FastJudge({ apiKey: "test-key", fetchFn: mockFetch });
    const app = createApp({ registry: reg, stores, judge });
    const tok = reg.issueLink(user.id);
    const loginRes = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    // 1. POST /api/drill/issue mints a server-issued attempt_id + revision + exercise_id and freezes it on repeat issue
    const issue1 = (await (
      await app.fetch(
        new Request("http://localhost/api/drill/issue", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ unit_id: unitId }),
        }),
      )
    ).json()) as { rep: { attempt_id: string; revision: number; exercise_id: string; prompt: string } };
    expect(issue1.rep.attempt_id).toBeTruthy();
    expect(issue1.rep.revision).toBe(1);
    expect(issue1.rep.exercise_id).toBeTruthy();

    const issue2 = (await (
      await app.fetch(
        new Request("http://localhost/api/drill/issue", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ unit_id: unitId }),
        }),
      )
    ).json()) as { rep: { attempt_id: string; revision: number; exercise_id: string } };
    expect(issue2.rep.attempt_id).toBe(issue1.rep.attempt_id);
    expect(issue2.rep.revision).toBe(issue1.rep.revision);
    expect(issue2.rep.exercise_id).toBe(issue1.rep.exercise_id);

    // 2. Submit turn via canonical POST /api/drill/attempts/:id/turns with turn_id + expected_revision + sketch
    const turnId = uuidv7();
    const sketchA = "data:image/png;base64,AAAA";
    const sketchB = "data:image/png;base64,BBBB";
    const turn1Res = await app.fetch(
      new Request(`http://localhost/api/drill/attempts/${issue1.rep.attempt_id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          turn_id: turnId,
          expected_revision: issue1.rep.revision,
          intent: "check",
          text: "RMSNorm drops mean subtraction so it only does one reduction.",
          sketch_data_url: sketchA,
        }),
      }),
    );
    expect(turn1Res.status).toBe(200);
    const turn1Body = (await turn1Res.json()) as { ok: boolean; revision: number; probe_id: string };
    expect(turn1Body.ok).toBe(true);
    expect(turn1Body.revision).toBeGreaterThan(issue1.rep.revision);
    expect(judgeTurnCalls).toBe(1);

    // 3. Receipt-before-revision: retrying exact same turn_id with OLD expected_revision=1 replays 200 (NOT 409!)
    const replayRes = await app.fetch(
      new Request(`http://localhost/api/drill/attempts/${issue1.rep.attempt_id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          turn_id: turnId,
          expected_revision: issue1.rep.revision,
          intent: "check",
          text: "RMSNorm drops mean subtraction so it only does one reduction.",
          sketch_data_url: sketchA,
        }),
      }),
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { probe_id: string; revision: number };
    expect(replayBody.probe_id).toBe(turn1Body.probe_id);
    expect(judgeTurnCalls).toBe(1);

    // 4. Full action hash includes sketch attachment identity: same turn_id with different sketch -> 409 conflict
    const conflictRes = await app.fetch(
      new Request(`http://localhost/api/drill/attempts/${issue1.rep.attempt_id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          turn_id: turnId,
          expected_revision: issue1.rep.revision,
          intent: "check",
          text: "RMSNorm drops mean subtraction so it only does one reduction.",
          sketch_data_url: sketchB,
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    // 5. Brand-new turn_id with stale expected_revision -> 409 revision mismatch
    const staleRes = await app.fetch(
      new Request(`http://localhost/api/drill/attempts/${issue1.rep.attempt_id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          turn_id: uuidv7(),
          expected_revision: issue1.rep.revision,
          intent: "check",
          text: "stale retry",
        }),
      }),
    );
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as { revision: number };
    expect(staleBody.revision).toBe(turn1Body.revision);

    // 6. Settled preliminary gate detail MUST NOT leak private mcq.production, and continue_to_production is idempotent
    const gateAttemptId = uuidv7(now + 100);
    store.upsertAttempt({
      attempt_id: gateAttemptId,
      unit_id: unitId,
      depth: "rebuild",
      prompt: "Gate question?",
      first_attempt: "",
      turns: [],
      status: "passed",
      assistance_count: 1,
      active_ms: 2000,
      probe_id: uuidv7(now + 101),
      grade: "again",
      result: { ok: true, grade: "again" },
      mcq: {
        item_id: "mcq_1",
        version: 1,
        role: "preliminary",
        choices: [
          { id: "c1", source_id: "a", text: "Choice A" },
          { id: "c2", source_id: "b", text: "Choice B" },
        ],
        correct_id: "c1",
        explanation: "Because A.",
        why_wrong: { c2: "B is wrong." },
        selected_choice_id: "c2",
        outcome: "wrong",
        phase: "settled",
        gate_prompt: "Gate question?",
        production: {
          depth: "rebuild",
          prompt: "Secret paired production prompt?",
          modality: "direct",
          expected_crux: "SUPER_SECRET_CRUX",
          exercise: {
            id: "ex_secret",
            prompt: "Secret paired production prompt?",
            expected_crux: "SUPER_SECRET_CRUX",
          },
        },
      },
      created_at: now + 100,
      updated_at: now + 100,
    });

    const detailRes = await app.fetch(
      new Request(`http://localhost/api/drill/attempts/${gateAttemptId}`, { headers: { cookie } }),
    );
    expect(detailRes.status).toBe(200);
    const detailText = await detailRes.text();
    expect(detailText).not.toContain("SUPER_SECRET_CRUX");
    expect(detailText).not.toContain("Secret paired production prompt");

    // Idempotent continue_to_production: two calls produce the exact same Stage 2 attempt_id
    const cont1 = (await (
      await app.fetch(
        new Request(`http://localhost/api/drill/attempts/${gateAttemptId}/turns`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ intent: "check", continue_to_production: true }),
        }),
      )
    ).json()) as { attempt_id: string; revision: number };
    const cont2 = (await (
      await app.fetch(
        new Request(`http://localhost/api/drill/attempts/${gateAttemptId}/turns`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ intent: "check", continue_to_production: true }),
        }),
      )
    ).json()) as { attempt_id: string; revision: number };
    expect(cont1.attempt_id).toBeTruthy();
    expect(cont2.attempt_id).toBe(cont1.attempt_id);
    expect(cont2.revision).toBe(cont1.revision);

    stores.close();
    reg.close();
  });

  it("runs Dream v2 Sleep-Time Compiler safely: preserves human learner.md, never auto-retires/auto-merges, auto-links orphans, validates diagnostic notes with deterministic graduation, and applies accepted proposals", async () => {
    const dir = tempDir();
    const reg = new Registry(join(dir, "registry.sqlite"));
    const stores = new Stores(join(dir, "users"));
    const user = reg.createUser("dreamv2");
    const store = stores.get(user.id);
    const now = Date.now();

    const uBase = uuidv7(now - 9000);
    const uOrphan = uuidv7(now - 8000);
    const uRetired = uuidv7(now - 7000);
    store.append([
      makeEvent(
        "unit.found",
        { unit_id: uBase, text: "Causal linear attention maintains S_t = S_{t-1} + k_t v_t^T.", kind: "concept", topic: "Linear Attention", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now - 9000), device_id: "test", ts: now - 9000 },
      ),
      makeEvent(
        "unit.found",
        { unit_id: uOrphan, text: "DeltaNet erases along k_t before writing v_t.", kind: "mechanism", topic: "Linear Attention", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now - 8000), device_id: "test", ts: now - 8000 },
      ),
      makeEvent(
        "unit.found",
        { unit_id: uRetired, text: "Linearity of expectation holds even for dependent variables.", kind: "result", topic: "Probability", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now - 7000), device_id: "test", ts: now - 7000 },
      ),
      makeEvent(
        "unit.retired",
        { unit_id: uRetired, reason: "Retired by Dream compaction (mastered baseline)" },
        { id: uuidv7(now - 6000), device_id: "test", ts: now - 6000 },
      ),
    ]);
    // Verify unit.restored restores a retired unit cleanly
    store.append([
      makeEvent(
        "unit.restored",
        { unit_id: uRetired, reason: "Restored from Dream v1 auto-retirement" },
        { id: uuidv7(now - 5000), device_id: "test", ts: now - 5000 },
      ),
    ]);
    expect(store.state.units[uRetired]?.status).toBe("active");

    // Human-owned learner.md must NEVER be overwritten by Dream v2
    const humanPref = "## Notation & Explanation Style\n- Always use grad_x instead of dx.";
    store.saveAgentMemory({
      key: "learner",
      content: humanPref,
      last_dream_seq: 0,
      last_dream_at: 0,
      dream_count: 0,
      updated_at: now - 4000,
      updated_by: "learner",
    });

    // Record a real struggled attempt so diagnostic_notes can cite it
    const badAttemptId = uuidv7(now - 3000);
    store.upsertAttempt({
      attempt_id: badAttemptId,
      unit_id: uOrphan,
      depth: "rebuild",
      prompt: "Derive DeltaNet update.",
      first_attempt: "S_t = S_{t-1} + k_t v_t^T",
      turns: [{ user: "S_t = S_{t-1} + k_t v_t^T", coach: "Forgot the erase term." }],
      status: "passed",
      assistance_count: 1,
      active_ms: 4000,
      probe_id: uuidv7(now - 2900),
      grade: "again",
      result: { ok: true, grade: "again" },
      created_at: now - 3000,
      updated_at: now - 3000,
    });

    const mockFetch: typeof fetch = async (_url, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("Sleep-Time Compiler")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Linked DeltaNet to linear attention and recorded erase-term slip.",
                    links: [{ unit_id: uOrphan, rests_on: [uBase] }],
                    retire_ids: [uBase], // Must be ignored even if a model hallucinates it
                    merges: [{ keep_id: uBase, merge_ids: [uOrphan], text: null }], // Must become proposal-only, NEVER auto-merged
                    diagnostic_notes: [
                      {
                        kind: "slip",
                        unit_ids: [uOrphan],
                        evidence_attempt_ids: [badAttemptId],
                        claim: "Omits the beta_t k_t k_t^T S_{t-1} erase term when writing DeltaNet updates.",
                      },
                      {
                        kind: "slip",
                        unit_ids: [uBase],
                        evidence_attempt_ids: ["fake-nonexistent-attempt"], // Must be rejected!
                        claim: "Hallucinated slip without valid attempt evidence.",
                      },
                    ],
                    proposals: [
                      {
                        kind: "preference",
                        payload: { section: "notation", rule: "Show tensor shapes as (B, T, D)." },
                        rationale: "Learner repeatedly annotated shapes in (B, T, D).",
                        evidence_refs: [badAttemptId],
                      },
                    ],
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
                  setup: "DeltaNet update check.",
                  requests: [{ id: "main", text: "Write the DeltaNet state update.", deliverable: "derivation" }],
                  required: [{ id: "erase", requestId: "main", unitId: uOrphan, accepts: "Includes erase term." }],
                  starter: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const judge = new FastJudge({ apiKey: "test-key", fetchFn: mockFetch });
    const app = createApp({ registry: reg, stores, judge });
    const tok = reg.issueLink(user.id);
    const loginRes = await app.fetch(
      new Request("http://localhost/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tok }),
      }),
    );
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const dreamRes = await app.fetch(
      new Request("http://localhost/api/memory/dream", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ force: true }),
      }),
    );
    expect(dreamRes.status).toBe(200);

    // 1. Human learner.md preserved verbatim; no auto-retire; no auto-merge; orphan auto-linked!
    expect(store.getAgentMemory("learner")?.content).toBe(humanPref);
    expect(store.getAgentMemory("learner")?.updated_by).toBe("learner");
    expect(store.state.units[uBase]?.status).toBe("active");
    expect(store.state.units[uOrphan]?.status).toBe("active");
    expect(store.state.units[uOrphan]?.rests_on).toEqual([uBase]);

    // 2. Only evidence-cited diagnostic note persisted; uncited hallucination dropped
    const notes = store.listDiagnosticNotes("active");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.claim).toContain("erase term");

    // 3. Deterministic graduation after 2 clean passes (with streak reset on miss)
    expect(store.recordCleanUnitPassForDiagnostics(uOrphan, now + 10)).toEqual([]);
    store.resetDiagnosticStreakForUnit(uOrphan, now + 20);
    expect(store.recordCleanUnitPassForDiagnostics(uOrphan, now + 30)).toEqual([]);
    expect(store.recordCleanUnitPassForDiagnostics(uOrphan, now + 40)).toHaveLength(1);
    expect(store.listDiagnosticNotes("active")).toHaveLength(0);

    // 4. Proposals queued (preference + legacy merge converted to proposal) & accepting preference appends to learner.md
    const proposals = store.listDreamProposals("pending");
    const prefProp = proposals.find((p) => p.kind === "preference")!;
    expect(prefProp).toBeTruthy();
    expect(proposals.some((p) => p.kind === "merge")).toBe(true);

    const accRes = await app.fetch(
      new Request(`http://localhost/api/dream/proposals/${prefProp.id}/accept`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
      }),
    );
    expect(accRes.status).toBe(200);
    expect(store.getAgentMemory("learner")?.content).toContain("Show tensor shapes as (B, T, D).");
    expect(store.getAgentMemory("learner")?.content).toContain("Always use grad_x instead of dx.");

    stores.close();
    reg.close();
  });

  it("streams OpenRouter SSE with Round-0 forced tool_choice, assembles fragmented tool_calls by index, holds back pre-assessment prose, and streams directive-obeying Markdown", async () => {
    const dir = tempDir();
    const reg = new Registry(join(dir, "registry.sqlite"));
    const stores = new Stores(join(dir, "users"));
    const user = reg.createUser("sse-or");
    const store = stores.get(user.id);
    const toolReg = new MyelinToolRegistry(stores);
    const now = Date.now();
    const uId = uuidv7(now);
    store.append([
      makeEvent(
        "unit.found",
        { unit_id: uId, text: "RMSNorm avoids mean subtraction.", kind: "mechanism", topic: "Norm", rests_on: [], origin: "need", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now), device_id: "test", ts: now },
      ),
    ]);

    const ex: ExerciseV2 = {
      version: 2,
      id: "ex_sse_1",
      depth: "explain",
      modality: "direct",
      unitIds: [uId],
      public: {
        setup: "Comparing RMSNorm and LayerNorm.",
        requests: [{ id: "main", text: "Why does RMSNorm use one reduction instead of two?", deliverable: "causal_explanation" }],
        starter: null,
      },
      required: [{ id: "no_mean", requestId: "main", unitId: uId, accepts: "RMSNorm drops mean subtraction." }],
    };

    const sseBody = (frames: unknown[]) =>
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          for (const f of frames) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
          ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
          ctrl.close();
        },
      });

    const sentBodies: Record<string, unknown>[] = [];
    let callNum = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      callNum++;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentBodies.push(parsed);

      if (callNum === 1) {
        // Round 0: emits unwanted tentative prose BEFORE tool_calls + fragmented tool_calls across 3 SSE chunks!
        return new Response(
          sseBody([
            { choices: [{ delta: { content: "LEAKED_PRE_ASSESSMENT_PROSE" } }] },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_assess_1",
                        type: "function",
                        function: { name: "record_turn_", arguments: '{"closed":true,"demonstrated":true,' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: {
                          name: "assessment",
                          arguments: '"help_given":"none","quality":"solid","observations":[{"criterion_id":"no_mean","judgment":"met","quote":"drops mean"}]}',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      // Round 1: streams directive-obeying Markdown token by token!
      return new Response(
        sseBody([
          { choices: [{ delta: { content: "Spot on — " } }] },
          { choices: [{ delta: { content: "dropping the mean removes the first reduction." } }] },
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const judge = new FastJudge({ apiKey: "test-key", fetchFn: mockFetch, toolRegistry: toolReg });
    const deltas: string[] = [];
    const verdict = await judge.check(
      {
        unitId: uId,
        unitText: "RMSNorm avoids mean subtraction.",
        unitKind: "mechanism",
        depth: "explain",
        prompt: "Why does RMSNorm use one reduction instead of two?",
        attempt: "Because it drops mean subtraction.",
        latencyMs: 5000,
        hintsUsed: 0,
        exercise: ex,
        attemptState: initAttemptState(ex, 0),
        agentContext: {
          userId: user.id,
          profile: "drill_coach",
          resource: { kind: "attempt", id: "att_sse_1" },
          mode: "CHECK",
          exercise: ex,
          attemptState: initAttemptState(ex, 0),
          learnerText: "Because it drops mean subtraction.",
          latencyMs: 5000,
          clientHints: 0,
        },
      },
      (partial) => deltas.push(partial),
    );

    expect(callNum).toBe(2);
    expect(sentBodies[0]?.stream).toBe(true);
    expect(sentBodies[0]?.tool_choice).toEqual({
      type: "function",
      function: { name: "record_turn_assessment" },
    });
    // Pre-assessment prose MUST NEVER be exposed to onText!
    expect(deltas.some((d) => d.includes("LEAKED_PRE_ASSESSMENT_PROSE"))).toBe(false);
    // Live streaming deltas arrived incrementally on Round 1!
    expect(deltas).toEqual(["Spot on — ", "Spot on — dropping the mean removes the first reduction."]);
    expect(verdict.ok).toBe(true);
    expect(verdict.grade).toBe("good");
    expect(verdict.message).toBe("Spot on — dropping the mean removes the first reduction.");

    stores.close();
    reg.close();
  });

  it("validateSinglePassCoachDraft validates observations, clips long verbatim quotes, enforces server directives, and flags mismatches", () => {
    const ex = makeLayerNormExercise("u_ln");
    const longQuote =
      "Every scalar x_i changes the shared mean mu and scale sigma across all feature dimensions, so by the multivariable chain rule every normalized output x_hat_j contributes indirect paths back to x_i rather than only the single direct j=i entry.";
    expect(longQuote.length).toBeGreaterThan(240);

    // 1. Happy path: aligned confirm with >240-char verbatim quote clipped cleanly + non-verbatim annotation dropped.
    const res1 = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t1",
      learnerText: longQuote,
      payload: {
        speech_act: "attempt",
        observations: [
          { criterion_id: "dependency", judgment: "met", quote: longQuote },
          { criterion_id: "scope", judgment: "met", quote: "every normalized output x_hat_j contributes" },
        ],
        proposed_directive: "confirm",
        quality: "solid",
        annotations: [
          { quote: "multivariable chain rule", note: "Good anchor", kind: "move" },
          { quote: "not actually in learner text", note: "Should be dropped", kind: "slip" },
        ],
        message: "Right — indirect paths through $\\mu$ and $\\sigma$ couple all $\\hat{x}_j$.",
      },
      latencyMs: 6000,
      clientHints: 0,
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) throw new Error("expected ok");
    expect(res1.draftAligned).toBe(true);
    expect(res1.decision.directive.kind).toBe("confirm");
    expect(res1.decision.closed).toBe(true);
    expect(res1.decision.derivedGrade).toBe("good");
    expect(res1.annotations).toHaveLength(1);
    expect(res1.droppedAnnotations).toBe(1);
    const ev = res1.decision.nextState.criteria[0]!.evidence[0]!;
    expect("quote" in ev && ev.quote.length <= 240).toBe(true);

    // 2. Confirm draft ending with a dangling question mark -> flagged misaligned while keeping server decision.
    const res2 = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t2",
      learnerText: "Changing x_i shifts mu and sigma so every x_hat_j contributes.",
      payload: {
        speech_act: "attempt",
        observations: [
          { criterion_id: "dependency", judgment: "met", quote: "shifts mu and sigma" },
          { criterion_id: "scope", judgment: "met", quote: "every x_hat_j contributes" },
        ],
        proposed_directive: "confirm",
        message: "Exact! Want to try extending this to RMSNorm?",
      },
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) throw new Error("expected ok");
    expect(res2.decision.directive.kind).toBe("confirm");
    expect(res2.draftAligned).toBe(false);
    expect(res2.mismatchReasons).toContain("confirm_ends_with_question");

    // 3. Multi-criterion target mismatch: dependency is met, scope is open -> server targets "scope", model targets "dependency".
    const resTarget = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t2b",
      learnerText: "Changing x_i shifts mu and sigma.",
      payload: {
        speech_act: "attempt",
        observations: [
          { criterion_id: "dependency", judgment: "met", quote: "shifts mu and sigma" },
          { criterion_id: "scope", judgment: "open" },
        ],
        proposed_directive: "ask_one",
        target_criterion_id: "dependency",
        message: "Which normalized outputs contribute?",
      },
    });
    expect(resTarget.ok).toBe(true);
    if (!resTarget.ok) throw new Error("expected ok");
    expect(resTarget.decision.directive.kind).toBe("ask_one");
    expect(resTarget.draftAligned).toBe(false);
    expect(resTarget.mismatchReasons).toContain("target_mismatch:proposed=dependency,actual=scope");

    // 4. Probe-limit disagreement: model proposes ask_one when probesIssued already hit cap (2 for rebuild) -> server decides teach_then_close and flags mismatch.
    const exhaustedState = { ...initAttemptState(ex, 2), probesIssued: 2 };
    const res3 = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: exhaustedState,
      turnId: "t3",
      learnerText: "I think only x_hat_i contributes?",
      payload: {
        speech_act: "attempt",
        observations: [{ criterion_id: "scope", judgment: "contradicted", quote: "only x_hat_i contributes" }],
        proposed_directive: "ask_one",
        target_criterion_id: "scope",
        message: "Close — what about the other coordinates?",
      },
    });
    expect(res3.ok).toBe(true);
    if (!res3.ok) throw new Error("expected ok");
    expect(res3.decision.directive.kind).toBe("teach_then_close");
    expect(res3.decision.closed).toBe(true);
    expect(res3.decision.derivedGrade).toBe("again");
    expect(res3.draftAligned).toBe(false);
    expect(res3.mismatchReasons.some((r) => r.includes("directive_mismatch:proposed=ask_one,actual=teach_then_close"))).toBe(true);

    // 5. CLARIFY mode does not require observations and aligns with clarify_keep_open.
    const res4 = validateSinglePassCoachDraft({
      mode: "CLARIFY",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t4",
      learnerText: "What does x_hat denote here?",
      payload: {
        help_given: "none",
        proposed_directive: "clarify_keep_open",
        message: "$\\hat{x}_j = (x_j - \\mu)/\\sigma$ is the $j$-th normalized output.",
      },
    });
    expect(res4.ok).toBe(true);
    if (!res4.ok) throw new Error("expected ok");
    expect(res4.draftAligned).toBe(true);
    expect(res4.decision.directive.kind).toBe("clarify_keep_open");
    expect(res4.decision.supportLevel).toBe("none");

    // 6. Unknown criterion_id and missing CHECK observations are hard-rejected.
    const badCrit = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t5",
      learnerText: "test",
      payload: {
        speech_act: "attempt",
        observations: [{ criterion_id: "nonexistent", judgment: "met" }],
        proposed_directive: "confirm",
        message: "ok",
      },
    });
    expect(badCrit.ok).toBe(false);

    const missingObs = validateSinglePassCoachDraft({
      mode: "CHECK",
      exercise: ex,
      prevState: initAttemptState(ex, 0),
      turnId: "t6",
      learnerText: "test",
      payload: {
        speech_act: "attempt",
        proposed_directive: "confirm",
        message: "ok",
      },
    });
    expect(missingObs.ok).toBe(false);
  });

  it("validates Exploration/Post-Rep inline micro-checks, parked branches, and <check_results> XML context", () => {
    const chk = validateExploreCheck({
      prompt: "If $g_{ij} = x_i (\\partial L / \\partial h_j)$, what survives in $-\\eta g_{ij}/|g_{ij}|$?",
      choices: [
        { id: "a", text: "Only the sign of $x_i$ and $\\partial L / \\partial h_j$, scaled by $\\eta$", why: "Right — magnitudes cancel." },
        { id: "b", text: "Magnitude $|x_i|$ times the sign of $\\partial L / \\partial h_j$", why: "No — $|x_i|$ also cancels in $|g_{ij}|$." },
      ],
      answer_id: "a",
    });
    expect(chk).toBeDefined();
    expect(chk?.choices).toHaveLength(2);
    expect(chk?.answer_id).toBe("a");

    // Invalid answer_id degrades gracefully to open micro-check rather than crashing.
    const openFallback = validateExploreCheck({
      prompt: "What happens if $\\epsilon \\gg |g_{ij}|$?",
      choices: [
        { id: "a", text: "Behaves like SGD", why: "Yes" },
        { id: "b", text: "Explodes", why: "No" },
      ],
      answer_id: "z",
    });
    expect(openFallback).toEqual({ prompt: "What happens if $\\epsilon \\gg |g_{ij}|$?" });

    const branches = validateExploreBranches([
      { title: "How μP changes under SGD", detail: "Why hidden-layer learning rates stay $\\Theta(1)$ instead of $\\Theta(d^{-1})$." },
      "When $\\epsilon$ breaks normalization",
      "how μp changes under sgd",
      { title: "Why Adam-atan2 avoids $\\epsilon$", detail: "Replaces the additive floor with a smooth scale-invariant angle." },
      { title: "Extra fourth branch clipped", detail: "Should be dropped by max-3 cap." },
    ]);
    expect(branches).toEqual([
      { title: "How μP changes under SGD", detail: "Why hidden-layer learning rates stay $\\Theta(1)$ instead of $\\Theta(d^{-1})$." },
      { title: "When $\\epsilon$ breaks normalization" },
      { title: "Why Adam-atan2 avoids $\\epsilon$", detail: "Replaces the additive floor with a smooth scale-invariant angle." },
    ]);

    // Multi-check deck: stable-sorts easy -> medium -> hard, assigns c1..cN, drops open-ended checks from multi-decks.
    const deck = validateExploreChecks([
      {
        difficulty: "hard",
        prompt: "What breaks when $\\epsilon \\gg |g_{ij}|$?",
        choices: [
          { id: "a", text: "Adam turns into SGD with lr $\\eta/\\epsilon$", why: "Right — denominator freezes at $\\epsilon$." },
          { id: "b", text: "Updates stay unit-sized", why: "No — magnitude no longer cancels." },
        ],
        answer_id: "a",
      },
      {
        difficulty: "easy",
        prompt: "At step 1 with $\\epsilon=0$, what is $\\hat{m}/\\sqrt{\\hat{v}}$?",
        choices: [
          { id: "a", text: "$\\operatorname{sign}(g)$", why: "Right — $g/|g| = \\operatorname{sign}(g)$." },
          { id: "b", text: "$g^2$", why: "No — we divide by $|g|$." },
        ],
        answer_id: "a",
      },
      {
        difficulty: "medium",
        prompt: "Open check without choices should be dropped from a multi-check deck.",
      },
    ]);
    expect(deck).toHaveLength(2);
    expect(deck.map((c) => [c.id, c.difficulty])).toEqual([
      ["c1", "easy"],
      ["c2", "hard"],
    ]);

    const clean = sanitizeExploreCheckResults([
      {
        check_id: "c1",
        difficulty: "easy",
        prompt: "What survives in step 1?",
        picked_id: "b",
        picked_text: "Magnitude |x_i|",
        correct: false,
        answer_text: "Only the sign",
      },
    ]);
    expect(clean).toHaveLength(1);
    const xml = formatCheckResultsXml(clean);
    expect(xml).toContain("<check_results>");
    expect(xml).toContain('id="c1"');
    expect(xml).toContain('difficulty="easy"');
    expect(xml).toContain('outcome="wrong"');
    expect(xml).toContain('expected="Only the sign"');

    // Streamable message extraction never leaks raw JSON or ```json code fences.
    expect(extractStreamableMessage("`")).toBeNull();
    expect(extractStreamableMessage("```json\n")).toBeNull();
    expect(extractStreamableMessage('```json\n{"message": "Hello $x$')).toEqual({
      text: "Hello $x$",
      isJson: true,
      closed: false,
    });
    expect(
      extractStreamableMessage('```json\n{"message": "Hello", "check": {"prompt": "secret"}, "branches": ["x"]}'),
    ).toEqual({
      text: "Hello",
      isJson: true,
      closed: true,
    });
    expect(extractStreamableMessage('{"message": "Line 1\\nLine 2')).toEqual({
      text: "Line 1\nLine 2",
      isJson: true,
      closed: false,
    });
    expect(extractStreamableMessage('{"message": "Line 1\\nLine 2"')).toEqual({
      text: "Line 1\nLine 2",
      isJson: true,
      closed: true,
    });
    expect(extractStreamableMessage("```python\nx = 1")).toEqual({
      text: "```python\nx = 1",
      isJson: false,
      closed: false,
    });

    // Regression: validateExploreChecks never emits duplicate IDs when some checks supply explicit IDs (e.g. ["c2", undefined])
    const uniqueDeck = validateExploreChecks([
      {
        id: "c2",
        difficulty: "easy",
        prompt: "First check with explicit c2",
        choices: [
          { id: "a", text: "A", why: "Right" },
          { id: "b", text: "B", why: "Wrong" },
        ],
        answer_id: "a",
      },
      {
        difficulty: "hard",
        prompt: "Second check without explicit id",
        choices: [
          { id: "a", text: "A", why: "Right" },
          { id: "b", text: "B", why: "Wrong" },
        ],
        answer_id: "a",
      },
    ]);
    expect(uniqueDeck.map((c) => c.id)).toEqual(["c2", "c1"]);

    // Regression: validateExploreBranches preserves titles starting with digits like "3D rotations" while stripping list markers.
    const digitBranches = validateExploreBranches([
      { title: "3D rotations", detail: "Compare SO(3) with unit quaternions." },
      { title: "1. Jacobian determinant", detail: "Why volume scales by |det J|." },
      "- Limiting case",
    ]);
    expect(digitBranches).toEqual([
      { title: "3D rotations", detail: "Compare SO(3) with unit quaternions." },
      { title: "Jacobian determinant", detail: "Why volume scales by |det J|." },
      { title: "Limiting case" },
    ]);

    // Regression: formatCheckResultsXml preserves all 8 sanitized results (matching sanitizeExploreCheckResults cap).
    const eightClean = sanitizeExploreCheckResults(
      Array.from({ length: 10 }, (_, i) => ({
        check_id: `c${i + 1}`,
        difficulty: "easy" as const,
        prompt: `Check ${i + 1}`,
        picked_id: "a",
        picked_text: `Choice ${i + 1}`,
        correct: true,
      })),
    );
    expect(eightClean).toHaveLength(8);
    const eightXml = formatCheckResultsXml(eightClean);
    expect((eightXml.match(/<check /g) ?? []).length).toBe(8);
  });

  it("randomizes Exploration check-deck MCQ choice order and keeps answer_id paired with the correct choice", () => {
    const raw = [
      {
        difficulty: "easy",
        prompt: "Why does Muon divide by Frobenius norm before Newton–Schulz?",
        choices: [
          { id: "a", text: "So singular values start in [0, 1]", why: "Keeps the polynomial stable." },
          { id: "b", text: "To make U and V orthogonal", why: "They are already orthogonal." },
          { id: "c", text: "To equalize all singular values immediately", why: "Scaling preserves ratios." },
        ],
        answer_id: "a",
      },
    ];
    const counts = [0, 0, 0];
    for (let run = 0; run < 300; run++) {
      const [chk] = validateExploreChecks(raw);
      expect(chk?.choices).toHaveLength(3);
      expect(chk?.choices?.map((c) => c.id)).toEqual(["a", "b", "c"]);
      const idx = chk!.choices!.findIndex((c) => c.id === chk!.answer_id);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(chk!.choices![idx]!.text).toBe("So singular values start in [0, 1]");
      expect(chk!.choices![idx]!.why).toBe("Keeps the polynomial stable.");
      counts[idx]! += 1;
    }
    // Uniform across 3 positions (~100 each): eliminates LLM position-1 bias.
    for (const c of counts) {
      expect(c).toBeGreaterThan(55);
      expect(c).toBeLessThan(145);
    }
  });
});
