import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, uuidv7 } from "@myelin/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { FastJudge } from "../src/judge.js";
import { buildSafeFtsQuery, searchMemoryIndex, syncMemoryIndex } from "../src/learning/memory-index.js";
import { Registry } from "../src/registry.js";
import { StaleError } from "../src/store.js";
import { Stores } from "../src/stores.js";

describe("PR 1A: durable post-rep turns, atomic transactions, learning_changes & FTS5 memory index", () => {
  let dir = "";
  let registry: Registry;
  let stores: Stores;

  afterEach(() => {
    stores?.close();
    registry?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function setup(fetchFn?: typeof fetch) {
    dir = mkdtempSync(join(tmpdir(), "myelin-pr1a-"));
    registry = new Registry(dir);
    stores = new Stores(dir);
    const user = registry.createUser("ben");
    const link = registry.issueLink(user.id);
    const app = createApp({
      registry,
      stores,
      judge: new FastJudge({ apiKey: "test-key", fetchFn }),
    });
    return { user, link, app, store: stores.get(user.id) };
  }

  it("preserves post_turns on upsertAttempt, enforces optimistic concurrency, and rolls back atomic transactions", () => {
    const { store } = setup();
    const now = Date.now();
    const attemptId = uuidv7(now);

    const rev1 = store.upsertAttempt({
      attempt_id: attemptId,
      unit_id: "u_welford",
      depth: "rebuild",
      prompt: "Derive Welford's online M2 update.",
      first_attempt: "delta * (x_k - mu_k)",
      turns: [{ user: "delta * (x_k - mu_k)", coach: "Spot on." }],
      status: "passed",
      assistance_count: 0,
      active_ms: 4200,
      probe_id: "p_1",
      grade: "good",
      result: { ok: true, grade: "good" },
      created_at: now,
      updated_at: now,
    });
    expect(rev1).toBe(1);

    const afterPost = store.appendAttemptPostTurn(
      attemptId,
      { user: "Why isn't it just (x_k - mu_k)^2?", coach: "Because the mean shifts for all k-1 prior points." },
      { expectedRevision: 1, now: now + 1000 },
    );
    expect(afterPost?.revision).toBe(2);
    expect(afterPost?.post_turns?.length).toBe(1);
    expect(afterPost?.post_turns?.[0]?.id).toBeTruthy();

    // Stale expectedRevision throws StaleError.
    expect(() =>
      store.appendAttemptPostTurn(
        attemptId,
        { user: "Another question", coach: "Answer" },
        { expectedRevision: 1 },
      ),
    ).toThrow(StaleError);

    // Subsequent upsertAttempt omitting post_turns MUST preserve existing post_turns_json!
    const rev3 = store.upsertAttempt({
      attempt_id: attemptId,
      unit_id: "u_welford",
      depth: "rebuild",
      prompt: "Derive Welford's online M2 update.",
      first_attempt: "delta * (x_k - mu_k)",
      turns: [{ user: "delta * (x_k - mu_k)", coach: "Spot on." }],
      status: "passed",
      assistance_count: 0,
      active_ms: 4200,
      probe_id: "p_1",
      grade: "good",
      result: { ok: true, grade: "good" },
      created_at: now,
      updated_at: now + 2000,
    });
    expect(rev3).toBe(3);
    const reloaded = store.getAttempt(attemptId)!;
    expect(reloaded.post_turns?.length).toBe(1);
    expect(reloaded.post_turns?.[0]?.user).toContain("mu_k");

    // Atomic transaction rollback: neither event nor attempt update persists on throw.
    const headBefore = store.head;
    expect(() =>
      store.runInTransaction(() => {
        store.append([
          makeEvent(
            "unit.found",
            { unit_id: "u_rollback", text: "Should never commit", kind: "move", rests_on: [], topic: "test", origin: "told", told: false, observe_only: false, message_id: null },
            { id: uuidv7(now + 3000), device_id: "test", ts: now + 3000 },
          ),
        ]);
        store.appendAttemptPostTurn(attemptId, { user: "Rolled back", coach: "No" });
        throw new Error("simulated crash");
      }),
    ).toThrow("simulated crash");

    expect(store.head).toBe(headBefore);
    expect(store.state.units["u_rollback"]).toBeUndefined();
    expect(store.getAttempt(attemptId)?.post_turns?.length).toBe(1);
  });

  it("backfills and incrementally syncs per-user FTS5 memory index while sanitizing queries and hiding active MCQ keys", () => {
    const { store } = setup();
    const now = Date.now();

    // Seed unit, exploration, active MCQ attempt (secret explanation), passed attempt with post_turn.
    const uId = uuidv7(now);
    store.append([
      makeEvent(
        "unit.found",
        { unit_id: uId, text: "Welford online variance avoids catastrophic cancellation", kind: "move", rests_on: [], topic: "numerical", origin: "told", told: false, observe_only: false, message_id: null },
        { id: uuidv7(now + 1), device_id: "test", ts: now + 1 },
      ),
    ]);
    store.saveExploration({
      id: "exp_1",
      title: "Numerical stability of RMSNorm",
      turns: [{ user: "Why subtract max in softmax?", coach: "Prevents exp overflow in float16." }],
      created_at: now + 2,
      updated_at: now + 2,
    });
    store.upsertAttempt({
      attempt_id: "att_active_mcq",
      unit_id: uId,
      depth: "recall",
      prompt: "Which online algorithm avoids two-pass catastrophic cancellation?",
      first_attempt: "",
      turns: [],
      status: "active",
      assistance_count: 0,
      active_ms: null,
      probe_id: null,
      grade: null,
      result: null,
      mcq: {
        item_id: "mcq_1",
        version: 1,
        role: "standalone",
        choices: [{ id: "a", source_id: "c0", text: "Welford" }],
        correct_id: "a",
        explanation: "SECRET_ANSWER_KEY_TOKEN_XYZ should stay hidden while active",
        why_wrong: {},
      },
      created_at: now + 3,
      updated_at: now + 3,
    });
    store.upsertAttempt({
      attempt_id: "att_passed",
      unit_id: uId,
      depth: "rebuild",
      prompt: "Derive Welford's cross-term collapse.",
      first_attempt: "sum(x_i - mu_{k-1}) = 0",
      turns: [{ user: "sum(x_i - mu_{k-1}) = 0", coach: "Exact cross-term cancellation." }],
      status: "passed",
      assistance_count: 0,
      active_ms: 3000,
      probe_id: "p_welford",
      grade: "good",
      result: { ok: true, grade: "good" },
      created_at: now + 4,
      updated_at: now + 4,
    });

    // Safe FTS query sanitizer strips raw operators/punctuation.
    expect(buildSafeFtsQuery('title:Welford OR (variance* "NOT")')).toBe('"title" AND "Welford" AND "OR" AND "variance" AND "NOT"');
    expect(buildSafeFtsQuery('   *** () ""  ')).toBeNull();

    // Initial backfill & search.
    const hits1 = searchMemoryIndex(store, { query: "Welford cancellation" });
    expect(hits1.items.length).toBeGreaterThanOrEqual(1);
    expect(hits1.items.some((h) => h.kind === "unit" && h.source_id === uId)).toBe(true);

    // Active MCQ explanation MUST NOT leak into search!
    const secretWhileActive = searchMemoryIndex(store, { query: "SECRET_ANSWER_KEY_TOKEN_XYZ" });
    expect(secretWhileActive.items.length).toBe(0);

    // Append post_turn incrementally -> FTS catches it via learning_changes without full backfill.
    store.appendAttemptPostTurn("att_passed", {
      user: "How does Bessel correction interact with M2?",
      coach: "Divide M2 by k-1 for unbiased sample variance.",
    });
    const postHit = searchMemoryIndex(store, { query: "Bessel unbiased", kinds: ["attempt"], unit_id: uId });
    expect(postHit.items.length).toBe(1);
    expect(postHit.items[0]?.source_id).toBe("att_passed");

    // Passing the MCQ attempt reveals its explanation to search incrementally.
    const activeMcq = store.getAttempt("att_active_mcq")!;
    store.upsertAttempt({ ...activeMcq, status: "passed", updated_at: now + 10 });
    const secretAfterPass = searchMemoryIndex(store, { query: "SECRET_ANSWER_KEY_TOKEN_XYZ" });
    expect(secretAfterPass.items.length).toBe(1);

    // Retiring a unit removes it from FTS index.
    store.append([
      makeEvent("unit.retired", { unit_id: uId, reason: "done" }, { id: uuidv7(now + 20), device_id: "test", ts: now + 20 }),
    ]);
    syncMemoryIndex(store);
    const retiredUnits = searchMemoryIndex(store, { query: "Welford cancellation", kinds: ["unit"] });
    expect(retiredUnits.items.length).toBe(0);

    // Untrusted FTS syntax never throws.
    expect(() => searchMemoryIndex(store, { query: '((title:foo OR "bar NEAR/2 baz") AND -qux)' })).not.toThrow();
  });

  it("persists post_rep turns, hydrates recent_attempts in queue, promotes idempotently, handles /api/drill/turn, and wakes Dream on post-rep", async () => {
    let dreamCalls = 0;
    let lastDreamPayloadText = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (bodyStr.includes("Sleep-Time Compiler")) {
        dreamCalls++;
        lastDreamPayloadText = bodyStr;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    memory: "## Background & Active Arcs\nStudying numerical stability.\n## Notation & Explanation Style\nPrefers step-by-step derivations.\n## Cross-Cutting Habits\nChecks limiting cases.",
                    summary: "Consolidated post-rep Welford discussion.",
                    promoted: ["Prefers step-by-step derivations"],
                    graduated: [],
                    merges: [],
                    retire_ids: [],
                    links: [],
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
                  message: "Because shifting the mean adjusts all k-1 previous squared deviations.",
                  check_context: "Given $M_{2,k} = M_{2,k-1} + (x_k - \\mu_{k-1})(x_k - \\mu_k)$:",
                  checks: [
                    {
                      difficulty: "easy",
                      prompt: "What is the sign of $(x_k - \\mu_{k-1})(x_k - \\mu_k)$?",
                      choices: [
                        { id: "a", text: "Always nonnegative", why: "Both factors share the same sign as $x_k - \\mu_{k-1}$." },
                        { id: "b", text: "Can be negative", why: "No — the new mean stays between $\\mu_{k-1}$ and $x_k$." },
                      ],
                      answer_id: "a",
                    },
                  ],
                  branches: [{ title: "3D covariance extension", detail: "Generalize Welford to online covariance matrices." }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const { link, app, store } = setup(mockFetch);
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authed = (headers: Record<string, string> = {}) => ({ cookie, ...headers });

    const unitRes = await app.request("/api/units", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ text: "Welford's M2 update uses delta * (x_k - mu_k)" }),
    });
    const { unit_id } = (await unitRes.json()) as { unit_id: string };

    // Seed a passed attempt for this unit.
    const now = Date.now();
    const attemptId = uuidv7(now);
    store.upsertAttempt({
      attempt_id: attemptId,
      unit_id,
      depth: "rebuild",
      prompt: "Derive Welford's online variance update.",
      first_attempt: "delta * (x_k - mu_k)",
      turns: [{ user: "delta * (x_k - mu_k)", coach: "Correct." }],
      status: "passed",
      assistance_count: 0,
      active_ms: 2500,
      probe_id: "p_1",
      grade: "good",
      result: { ok: true, grade: "good", attempt_id: attemptId, message: "Correct.", tier: "system2", probe_id: "p_1", latency_ms: 2500, prev_latency_ms: null, next_in_ms: 86400000, scheduler: "fsrs" },
      created_at: now,
      updated_at: now,
    });

    // Advance dream checkpoint & agent memory to current seq so only post-rep turns will wake Dream.
    store.saveAgentMemory({
      key: "learner",
      content: "Initial memory",
      last_dream_seq: store.head,
      last_dream_at: now - 1000,
      dream_count: 1,
      updated_at: now - 1000,
      updated_by: "dream",
    });
    store.setConsumerCheckpoint("dream", store.latestLearningChangeSeq(), now);

    // Send 2 post-rep turns via canonical POST /api/drill/turn (testing idempotency & revision check).
    const turnId1 = uuidv7(now + 10);
    const badRevRes = await app.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: turnId1,
        expected_revision: 99,
        intent: "post_rep",
        text: "Why isn't it (x_k - mu_k)^2?",
      }),
    });
    expect(badRevRes.status).toBe(409);

    const turn1Res = await app.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: turnId1,
        expected_revision: 1,
        intent: "post_rep",
        text: "Why isn't it (x_k - mu_k)^2?",
      }),
    });
    expect(turn1Res.status).toBe(200);
    const turn1Body = (await turn1Res.json()) as { revision: number; post_turn_id: string; message: string };
    expect(turn1Body.revision).toBe(2);
    expect(turn1Body.post_turn_id).toBeTruthy();

    // Exact replay with same turn_id returns cached receipt without adding a duplicate turn!
    const turn1Replay = await app.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: turnId1,
        intent: "post_rep",
        text: "Why isn't it (x_k - mu_k)^2?",
      }),
    });
    expect(turn1Replay.status).toBe(200);
    expect(store.getAttempt(attemptId)?.post_turns?.length).toBe(1);

    // Two concurrent distinct post-rep turns with the SAME expected_revision:
    // admission passes for both, and commit-time optimistic concurrency MUST reject one with 409!
    const [raceA, raceB] = await Promise.all([
      app.request("/api/drill/turn", {
        method: "POST",
        headers: authed({ "content-type": "application/json" }),
        body: JSON.stringify({
          attempt_id: attemptId,
          turn_id: uuidv7(),
          expected_revision: 2,
          intent: "post_rep",
          text: "Does this also guarantee M2 >= 0 in floating point?",
        }),
      }),
      app.request("/api/drill/turn", {
        method: "POST",
        headers: authed({ "content-type": "application/json" }),
        body: JSON.stringify({
          attempt_id: attemptId,
          turn_id: uuidv7(),
          expected_revision: 2,
          intent: "post_rep",
          text: "Concurrent stale revision floating point follow-up",
        }),
      }),
    ]);
    expect([raceA.status, raceB.status].sort()).toEqual([200, 409]);
    expect(store.getAttempt(attemptId)?.post_turns?.length).toBe(2);

    // Second app instance against the same DB MUST NOT steal an unexpired in_progress lease!
    let releaseSlowTurn!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowTurn = r;
    });
    const slowJudge = new FastJudge({
      apiKey: "test-key",
      fetchFn: async () => {
        await slowGate;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ message: "Slow single winner." }) } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const app1 = createApp({ registry, stores, judge: slowJudge, dataDir: dir });
    const app2 = createApp({ registry, stores, judge: slowJudge, dataDir: dir });
    const sharedTurnId = uuidv7();
    const firstInFlight = app1.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: sharedTurnId,
        intent: "post_rep",
        text: "Multi-instance single winner test",
      }),
    });
    // Wait a tick so app1 claims the SQLite lease.
    await new Promise((r) => setTimeout(r, 20));
    const secondAttempt = await app2.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: sharedTurnId,
        intent: "post_rep",
        text: "Multi-instance single winner test",
      }),
    });
    expect(secondAttempt.status).toBe(409);
    expect((await secondAttempt.json()) as { error?: string }).toMatchObject({ error: "turn already in progress" });
    // Regression: cancelling on instance 2 (which does not own the live worker) MUST NOT revoke instance 1's lease!
    const cancelOnOther = await app2.request(`/api/drill/attempts/${attemptId}/turns/${sharedTurnId}/cancel`, {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: "{}",
    });
    expect(cancelOnOther.status).toBe(200);
    expect((await cancelOnOther.json()) as { cancelled?: boolean }).toMatchObject({ cancelled: false });
    const replayAfterForeignCancel = await app2.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: sharedTurnId,
        intent: "post_rep",
        text: "Multi-instance single winner test",
      }),
    });
    expect(replayAfterForeignCancel.status).toBe(409);
    releaseSlowTurn();
    const firstDone = await firstInFlight;
    expect(firstDone.status).toBe(200);
    expect(store.getAttempt(attemptId)?.post_turns?.length).toBe(3);

    // Regression: HTTP 200 `{ failed: true }` must NOT mark the turn receipt completed — retrying the same turn_id recovers!
    let flakyCalls = 0;
    const flakyJudge = new FastJudge({
      apiKey: "test-key",
      fetchFn: async () => {
        flakyCalls++;
        if (flakyCalls === 1) {
          return new Response(JSON.stringify({ error: "upstream down" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ message: "Recovered on retry." }) } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const flakyApp = createApp({ registry, stores, judge: flakyJudge, dataDir: dir });
    const flakyTurnId = uuidv7();
    const firstFlaky = await flakyApp.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: flakyTurnId,
        intent: "post_rep",
        text: "Retryable judge failure",
      }),
    });
    expect(firstFlaky.status).toBe(200);
    expect(((await firstFlaky.json()) as { failed?: boolean }).failed).toBe(true);
    const secondFlaky = await flakyApp.request("/api/drill/turn", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        attempt_id: attemptId,
        turn_id: flakyTurnId,
        intent: "post_rep",
        text: "Retryable judge failure",
      }),
    });
    expect(secondFlaky.status).toBe(200);
    const secondFlakyBody = (await secondFlaky.json()) as { failed?: boolean; message?: string };
    expect(secondFlakyBody.failed).toBeFalsy();
    expect(secondFlakyBody.message).toBe("Recovered on retry.");
    expect(flakyCalls).toBe(2);
    expect(store.getAttempt(attemptId)?.post_turns?.length).toBe(4);

    // GET /api/drill/attempts/:id returns authoritative attempt with post_turns.
    const getAttRes = await app.request(`/api/drill/attempts/${attemptId}`, { headers: authed() });
    expect(getAttRes.status).toBe(200);
    const getAttBody = (await getAttRes.json()) as { attempt: { post_turns: unknown[]; revision: number } };
    expect(getAttBody.attempt.post_turns.length).toBe(4);
    expect(getAttBody.attempt.revision).toBe(5);

    // GET /api/drill/queue exposes recent_attempts with post_turns for cross-device hydration.
    const queueRes = await app.request("/api/drill/queue", { headers: authed() });
    expect(queueRes.status).toBe(200);
    const queueBody = (await queueRes.json()) as { recent_attempts: { attempt_id: string; post_turns: unknown[] }[] };
    const hydrated = queueBody.recent_attempts.find((a) => a.attempt_id === attemptId);
    expect(hydrated).toBeTruthy();
    expect(hydrated?.post_turns.length).toBe(4);

    // Idempotent promotion: calling /promote twice returns the exact same Exploration!
    const promo1 = await app.request(`/api/drill/attempts/${attemptId}/promote`, {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: "{}",
    });
    expect(promo1.status).toBe(200);
    const p1Body = (await promo1.json()) as {
      exploration: {
        id: string;
        turns: { check_context?: string; checks?: unknown[]; branches?: unknown[] }[];
      };
      already_promoted: boolean;
    };
    expect(p1Body.already_promoted).toBe(false);
    // Origin prompt + 1 drill turn + 4 post_turns = 6 turns!
    expect(p1Body.exploration.turns.length).toBe(6);
    // Regression: promotion preserves check_context, checks, and branches on promoted post-rep turns!
    const promotedPostTurn = p1Body.exploration.turns[2]!;
    expect(promotedPostTurn.check_context).toContain("M_{2,k}");
    expect(promotedPostTurn.checks?.length).toBe(1);
    expect(promotedPostTurn.branches?.length).toBe(1);

    const promo2 = await app.request(`/api/drill/attempts/${attemptId}/promote`, {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: "{}",
    });
    expect(promo2.status).toBe(200);
    const p2Body = (await promo2.json()) as { exploration: { id: string }; already_promoted: boolean };
    expect(p2Body.already_promoted).toBe(true);
    expect(p2Body.exploration.id).toBe(p1Body.exploration.id);

    // Dreaming wakes up on post-rep turns (even with force=false and 0 new events!), receives post-rep transcripts,
    // and ignores its own memory.dream write on the next call!
    const dream1 = await app.request("/api/memory/dream", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ force: false }),
    });
    expect(dream1.status).toBe(200);
    const d1Body = (await dream1.json()) as { skipped?: boolean };
    expect(d1Body.skipped).toBeFalsy();
    expect(dreamCalls).toBe(1);
    expect(lastDreamPayloadText).toContain("Post-rep follow-up");
    expect(lastDreamPayloadText).toContain("floating point");

    // Immediately running Dream again with force=false MUST skip (Dream's own memory.dream write must not re-trigger!).
    const dream2 = await app.request("/api/memory/dream", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ force: false }),
    });
    expect(dream2.status).toBe(200);
    const d2Body = (await dream2.json()) as { skipped?: boolean };
    expect(d2Body.skipped).toBe(true);
    expect(dreamCalls).toBe(1);
  });

  it("reclaims in-progress leases owned by a dead PID while protecting live-PID leases", () => {
    const { store } = setup(async () => new Response("{}", { status: 200 }));
    const now = Date.now();
    const attemptId = uuidv7(now);
    const turnId = uuidv7(now + 1);

    // Find a PID guaranteed not to exist (ESRCH)
    let deadPid = 999_999;
    while (deadPid > 100_000) {
      try {
        process.kill(deadPid, 0);
        deadPid--;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") break;
        deadPid--;
      }
    }

    // 1. Live PID lease cannot be stolen while unexpired
    const liveClaim = store.claimTurnRequest({
      attemptId,
      turnId,
      payloadHash: "hash-a",
      expectedRevision: 0,
      ownerPid: process.pid,
      leaseMs: 120_000,
      now,
    });
    expect(liveClaim.status).toBe("claimed");

    const blocked = store.claimTurnRequest({
      attemptId,
      turnId,
      payloadHash: "hash-a",
      expectedRevision: 0,
      leaseMs: 120_000,
      now: now + 5_000,
    });
    expect(blocked.status).toBe("in_progress");

    // 2. Dead PID lease (e.g. after server restart/crash) is reclaimed immediately
    const deadTurnId = uuidv7(now + 2);
    const deadClaim = store.claimTurnRequest({
      attemptId,
      turnId: deadTurnId,
      payloadHash: "hash-b",
      expectedRevision: 0,
      ownerPid: deadPid,
      leaseMs: 120_000,
      now,
    });
    expect(deadClaim.status).toBe("claimed");
    if (deadClaim.status !== "claimed") throw new Error("expected claimed");

    const reclaimed = store.claimTurnRequest({
      attemptId,
      turnId: deadTurnId,
      payloadHash: "hash-b",
      expectedRevision: 0,
      leaseMs: 120_000,
      now: now + 1_000,
    });
    expect(reclaimed.status).toBe("claimed");
    if (reclaimed.status !== "claimed") throw new Error("expected reclaimed");
    expect(reclaimed.leaseToken).not.toBe(deadClaim.leaseToken);
    expect(store.getTurnRequest(attemptId, deadTurnId)?.owner_pid).toBe(process.pid);

    // Old dead lease token is fenced out
    expect(store.completeTurnRequest(attemptId, deadTurnId, { ok: false }, deadClaim.leaseToken, now + 2_000)).toBe(false);
    expect(store.completeTurnRequest(attemptId, deadTurnId, { ok: true }, reclaimed.leaseToken, now + 2_000)).toBe(true);
  });

  it("promotes MCQ IDK into an unspoiled diagnostic Exploration with stepped easier MCQs", async () => {
    let seenSystemPrompt = "";
    let seenUserPrompt = "";
    const mockFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      seenSystemPrompt = parsed.messages?.find((m) => m.role === "system")?.content ?? "";
      seenUserPrompt = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  message: "Let's isolate which scaling step is missing using three quick checks.",
                  check_context: "Step by step for a width-n hidden layer under muP:",
                  checks: [
                    {
                      difficulty: "easy",
                      prompt: "Under Adam with eps << |g_ij|, what is the typical magnitude of each entry Delta W_ij?",
                      choices: [
                        { id: "a", text: "Theta(eta)", why: "Adam normalizes each gradient coordinate to O(1) before scaling by eta." },
                        { id: "b", text: "Theta(eta / n)", why: "Normalization cancels the 1/n gradient scale." },
                      ],
                      answer_id: "a",
                    },
                    {
                      difficulty: "easy",
                      prompt: "When n summands align in sign rather than cancelling independently, how does their sum scale?",
                      choices: [
                        { id: "a", text: "Theta(sqrt(n))", why: "That is independent zero-mean cancellation." },
                        { id: "b", text: "Theta(n)", why: "Correlated terms add coherently across all n coordinates." },
                      ],
                      answer_id: "b",
                    },
                  ],
                  branches: [{ title: "Walk through the step I missed", detail: "Break down the correlated sum carefully." }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const { link, app, store } = setup(mockFetch);
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authed = (headers: Record<string, string> = {}) => ({ cookie, ...headers });

    const prereqRes = await app.request("/api/units", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ text: "Adam normalizes each entry so |Delta W_ij| = Theta(eta)." }),
    });
    const { unit_id: prereqId } = (await prereqRes.json()) as { unit_id: string };

    const unitRes = await app.request("/api/units", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        text: "Under muP, Adam requires eta = Theta(1/n) while SGD requires eta = Theta(1).",
        rests_on: [prereqId],
      }),
    });
    const { unit_id } = (await unitRes.json()) as { unit_id: string };

    const now = Date.now();
    const attemptId = uuidv7(now);
    const secretExplanation = "SECRET_EXPLANATION_DO_NOT_LEAK_ON_DIAGNOSTIC_PROMOTE";
    store.upsertAttempt({
      attempt_id: attemptId,
      unit_id,
      depth: "recall",
      prompt: "How must eta scale with n for Adam vs SGD under muP?",
      first_attempt: "I don't know",
      turns: [{ user: "I don't know", coach: secretExplanation }],
      status: "passed",
      assistance_count: 0,
      active_ms: 4000,
      probe_id: null,
      grade: "again",
      result: null,
      mcq: {
        item_id: "mup-1",
        version: 1,
        role: "standalone",
        phase: "settled",
        outcome: "idk",
        selected_choice_id: null,
        choices: [
          { id: "c1", source_id: "c1", text: "Both Adam and SGD require eta = Theta(1)." },
          { id: "c2", source_id: "c2", text: "Adam requires eta = Theta(1/n), while SGD requires eta = Theta(1)." },
        ],
        correct_id: "c2",
        explanation: secretExplanation,
        why_wrong: { c1: "Wrong for Adam." },
      },
      created_at: now,
      updated_at: now,
    });

    // 1. Promote with diagnostic_idk: true MUST NOT leak the answer explanation.
    const promoRes = await app.request(`/api/drill/attempts/${attemptId}/promote`, {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ diagnostic_idk: true }),
    });
    expect(promoRes.status).toBe(200);
    const promoBody = (await promoRes.json()) as { exploration: { id: string; turns: { user: string; coach: string }[] } };
    expect(promoBody.exploration.turns.length).toBe(1);
    expect(promoBody.exploration.turns[0]!.coach).toContain("How must eta scale with n");
    expect(JSON.stringify(promoBody.exploration)).not.toContain(secretExplanation);

    // 2. Diagnostic explore turn sends DIAGNOSTIC GAP-FINDING MODE + prereqs and saves easier MCQ checks.
    const expRes = await app.request("/api/drill/explore", {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({
        mode: "explore",
        exploration_id: promoBody.exploration.id,
        initial: "How must eta scale with n for Adam vs SGD under muP?",
        turns: [{ role: "assistant", text: promoBody.exploration.turns[0]!.coach }],
        reply: "I don't know — help me pinpoint the gap.",
        diagnostic_idk: { attempt_id: attemptId, unit_id },
      }),
    });
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as { checks?: { prompt: string }[] };
    expect(expBody.checks?.length).toBe(2);
    expect(seenSystemPrompt).toContain("DIAGNOSTIC GAP-FINDING MODE");
    expect(seenUserPrompt).toContain("<diagnostic_target>");
    expect(seenUserPrompt).toContain("Adam normalizes each entry");

    const saved = store.getExploration(promoBody.exploration.id);
    expect(saved?.turns.length).toBe(2);
    expect(saved?.turns[1]?.checks?.length).toBe(2);
  });
});
