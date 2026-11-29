import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCanonicalTurnPacket,
  chooseDeliverable,
  createApp,
  createExternalTurnLease,
  decideAttemptTurn,
  defaultGrantsForProfile,
  emptyStagedTurnPlan,
  FastJudge,
  initAttemptState,
  MyelinToolRegistry,
  Registry,
  renderExercisePrompt,
  Stores,
  validateExerciseV2,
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

    // Caps single-unit cards to 1 request and 2 criteria
    const valid = validateExerciseV2(
      {
        setup: "Setup text.",
        requests: [
          { id: "r1", text: "Explain why it fails.", deliverable: "causal_explanation" },
          { id: "r2", text: "Extra worksheet part (b).", deliverable: "derivation" },
        ],
        required: [
          { id: "c1", requestId: "r1", unitId: "u1", accepts: "First core claim." },
          { id: "c2", requestId: "r1", unitId: "u1", accepts: "Second core claim." },
          { id: "c3", requestId: "r1", unitId: "u1", accepts: "Third unasked clause." },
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
    expect(valid).not.toBeNull();
    expect(valid!.public.requests).toHaveLength(1);
    expect(valid!.required).toHaveLength(2);
    expect(renderExercisePrompt(valid!)).toBe("Setup text. Explain why it fails.");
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
      enableJev: false,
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
});
