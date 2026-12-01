// Transport-independent implementations of Myelin's 5 staged typed action tools (Phase 3):
// 1. record_turn_assessment
// 2. adjust_rep
// 3. upsert_unit
// 4. link_prerequisite
// 5. note_habit
//
// Internal calls return `{ state: "staged", ... }` and record into `lease.stagedPlan`,
// committing atomically ONLY after the model turn completes and passes server validation.
import { reachesPrerequisite, resolveUnit } from "@myelin/core";
import {
  decideAttemptTurn,
  initAttemptState,
  maxProbesForExercise,
  type TurnCriterionObservation,
} from "../learning/exercise-contract.js";
import type { EventStore } from "../store.js";
import type {
  AdjustRepInput,
  LinkPrerequisiteInput,
  NoteHabitInput,
  RecordTurnAssessmentInput,
  StagedAnnotation,
  ToolResult,
  UpsertUnitInput,
} from "./contracts.js";
import type { ToolDispatchContext } from "./registry.js";

function asOf(store: EventStore): { event_seq: number; change_seq: number } {
  return {
    event_seq: store.head,
    change_seq: store.latestLearningChangeSeq(),
  };
}

/** Verifies that `quote` appears verbatim (or with normalized whitespace) inside `sourceText`. */
export function isVerbatimQuote(quote: string, sourceText: string): boolean {
  const q = quote.trim();
  if (!q || !sourceText) return false;
  if (sourceText.includes(q)) return true;
  const normQ = q.replace(/\s+/g, " ");
  const normSrc = sourceText.replace(/\s+/g, " ");
  return normSrc.includes(normQ);
}

/** 1. `record_turn_assessment` — stages criterion observations, computes the server-owned turn directive, and returns it to the coach. */
function clipVerbatimExcerpt(text: string, maxLen = 240): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace >= 40 ? slice.slice(0, lastSpace) : slice).trimEnd();
}

export function handleRecordTurnAssessment(
  ctx: ToolDispatchContext,
  input: RecordTurnAssessmentInput,
): ToolResult {
  const mode = ctx.lease.mode;
  if (mode !== "CHECK" && mode !== "CLARIFY" && mode !== "HINT" && mode !== "REVEAL") {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "FORBIDDEN",
        message: `record_turn_assessment is only valid during active practice modes (CLARIFY|CHECK|HINT|REVEAL), not ${mode}.`,
      },
    };
  }

  const rawAnnotations = input.annotations ?? [];
  const learnerText = ctx.lease.learnerText ?? "";
  const validAnnotations: StagedAnnotation[] = [];
  let droppedAnnotations = 0;
  for (const a of rawAnnotations) {
    if (learnerText && !isVerbatimQuote(a.quote, learnerText)) {
      droppedAnnotations++;
      continue;
    }
    validAnnotations.push({
      quote: clipVerbatimExcerpt(a.quote, 240),
      note: a.note.trim().slice(0, 220),
      kind: a.kind,
    });
  }

  const exercise = ctx.lease.exercise;
  if (exercise) {
    const validCritIds = new Set(exercise.required.map((c) => c.id));
    const observations: TurnCriterionObservation[] = [];
    let droppedQuotes = 0;
    for (const obs of input.observations ?? []) {
      if (!validCritIds.has(obs.criterion_id)) {
        return {
          ok: false,
          as_of: asOf(ctx.store),
          error: {
            code: "BAD_INPUT",
            message: `Unknown criterion_id "${obs.criterion_id}". Valid criterion IDs for this exercise: ${[...validCritIds].join(", ")}.`,
          },
        };
      }
      let verifiedQuote: string | undefined;
      if (obs.quote) {
        if (!learnerText || isVerbatimQuote(obs.quote, learnerText)) {
          verifiedQuote = clipVerbatimExcerpt(obs.quote, 240);
        } else {
          droppedQuotes++;
        }
      }
      observations.push({
        criterion_id: obs.criterion_id,
        judgment: obs.judgment,
        ...(verifiedQuote ? { quote: verifiedQuote } : {}),
        ...(obs.observation ? { observation: obs.observation.trim().slice(0, 240) } : {}),
        ...(obs.equivalent_proof ? { equivalent_proof: true } : {}),
      });
    }

    if (
      mode === "CHECK" &&
      observations.length === 0 &&
      !input.ambiguous_request &&
      input.speech_act !== "clarification_question" &&
      input.speech_act !== "give_up" &&
      input.closed === undefined &&
      input.demonstrated === undefined
    ) {
      return {
        ok: false,
        as_of: asOf(ctx.store),
        error: {
          code: "BAD_INPUT",
          message: `CHECK mode requires criterion observations (valid IDs: ${[...validCritIds].join(", ")}), speech_act, or ambiguous_request.`,
        },
      };
    }

    // Reject explicit impossible legacy combinations even when an exercise is bound.
    if (input.demonstrated && input.closed === false) {
      return {
        ok: false,
        as_of: asOf(ctx.store),
        error: { code: "BAD_INPUT", message: "Invalid assessment: demonstrated=true requires closed=true." },
      };
    }
    if (input.demonstrated && input.help_given === "solution") {
      return {
        ok: false,
        as_of: asOf(ctx.store),
        error: {
          code: "BAD_INPUT",
          message: "Invalid assessment: demonstrated=true is incompatible with help_given='solution'.",
        },
      };
    }

    const prevState = ctx.lease.attemptState ?? initAttemptState(exercise, ctx.lease.expectedRevision);
    const decision = decideAttemptTurn({
      mode,
      exercise,
      prevState,
      turnId: ctx.lease.turnId,
      learnerText,
      speechAct: input.speech_act,
      observations,
      ambiguousRequest: input.ambiguous_request,
      helpGiven: input.help_given,
      legacyClosed: input.closed,
      legacyDemonstrated: input.demonstrated,
      quality: input.quality ?? null,
      latencyMs: ctx.lease.latencyMs,
      clientHints: ctx.lease.clientHints,
    });

    ctx.lease.stagedPlan.decision = decision;
    ctx.lease.stagedPlan.assessment = {
      closed: decision.closed,
      demonstrated: decision.demonstrated,
      help_given: decision.supportLevel,
      quality: decision.demonstrated ? (decision.quality ?? "solid") : null,
      annotations: validAnnotations.slice(0, 2),
    };

    const maxProbes = maxProbesForExercise(exercise);
    const probesRemaining = Math.max(0, maxProbes - (decision.nextState.probesIssued ?? 0));
    return {
      ok: true,
      as_of: asOf(ctx.store),
      data: {
        state: "staged",
        directive: decision.directive,
        next_phase: decision.nextState.phase,
        closed: decision.closed,
        demonstrated: decision.demonstrated,
        recorded_grade: decision.derivedGrade,
        probes_remaining: probesRemaining,
        unscored: decision.unscored,
        criteria: decision.nextState.criteria.map((c) => ({
          id: c.id,
          status: c.status,
          support: c.support,
          probes_without_progress: c.probesWithoutProgress,
        })),
        ...(droppedQuotes > 0 ? { dropped_nonverbatim_quotes: droppedQuotes } : {}),
        ...(droppedAnnotations > 0 ? { dropped_nonverbatim_annotations: droppedAnnotations } : {}),
      },
    };
  }

  // Legacy path (no ExerciseV2 contract bound on lease, e.g. standalone unit tests).
  const closed = Boolean(input.closed);
  const demonstrated = Boolean(input.demonstrated);
  const helpGiven = input.help_given ?? "none";

  // Reject impossible combinations so the model can never corrupt grading semantics.
  if (demonstrated && !closed) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "BAD_INPUT", message: "Invalid assessment: demonstrated=true requires closed=true." },
    };
  }
  if (demonstrated && helpGiven === "solution") {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "BAD_INPUT",
        message: "Invalid assessment: demonstrated=true is incompatible with help_given='solution'.",
      },
    };
  }
  if (mode === "REVEAL" && demonstrated) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "BAD_INPUT", message: "Invalid assessment: REVEAL mode cannot set demonstrated=true." },
    };
  }
  if ((mode === "CLARIFY" || mode === "HINT") && (closed || demonstrated)) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "BAD_INPUT", message: `Invalid assessment: ${mode} mode must keep closed=false and demonstrated=false.` },
    };
  }

  ctx.lease.stagedPlan.assessment = {
    closed,
    demonstrated,
    help_given: helpGiven,
    quality: demonstrated ? (input.quality ?? "solid") : null,
    annotations: validAnnotations.slice(0, 2),
  };

  return {
    ok: true,
    as_of: asOf(ctx.store),
    data: {
      state: "staged",
      assessment: ctx.lease.stagedPlan.assessment,
      ...(droppedAnnotations > 0 ? { dropped_nonverbatim_annotations: droppedAnnotations } : {}),
    },
  };
}

/** 2. `adjust_rep` — stages typed self-healing rep adjustments (`future_prompt`, `unit_wording`, or `outcome`). */
export function handleAdjustRep(ctx: ToolDispatchContext, input: AdjustRepInput): ToolResult {
  const mode = ctx.lease.mode;
  if (mode !== "POST_REP" && mode !== "CHECK") {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "FORBIDDEN", message: `adjust_rep is not allowed in ${mode} mode.` },
    };
  }

  if (input.kind === "future_prompt" && !input.improved_prompt?.trim()) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "BAD_INPUT", message: "improved_prompt is required when kind='future_prompt'." },
    };
  }
  if (input.kind === "unit_wording" && !input.reworded_unit?.trim()) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: { code: "BAD_INPUT", message: "reworded_unit is required when kind='unit_wording'." },
    };
  }
  if (input.kind === "outcome") {
    if (mode !== "POST_REP") {
      return {
        ok: false,
        as_of: asOf(ctx.store),
        error: { code: "FORBIDDEN", message: "outcome adjustment is only allowed in POST_REP mode." },
      };
    }
    if (!input.recommended_grade) {
      return {
        ok: false,
        as_of: asOf(ctx.store),
        error: { code: "BAD_INPUT", message: "recommended_grade is required when kind='outcome'." },
      };
    }
  }

  const prev = ctx.lease.stagedPlan.repAdjustment ?? { reasons: [] };
  const next = {
    ...prev,
    ...(input.kind === "future_prompt" ? { improved_prompt: input.improved_prompt!.trim() } : {}),
    ...(input.kind === "unit_wording" ? { reworded_unit: input.reworded_unit!.trim() } : {}),
    ...(input.kind === "outcome" ? { recommended_grade: input.recommended_grade! } : {}),
    reasons: [...prev.reasons, input.reason.trim()],
  };
  ctx.lease.stagedPlan.repAdjustment = next;

  return {
    ok: true,
    as_of: asOf(ctx.store),
    data: {
      state: "staged",
      kind: input.kind,
      rep_adjustment: next,
    },
  };
}

/** 3. `upsert_unit` — stages a candidate knowledge unit (default `candidate`; direct commit requires explicit grant). */
export function handleUpsertUnit(ctx: ToolDispatchContext, input: UpsertUnitInput): ToolResult {
  const mode = input.commit_mode ?? "candidate";
  const grants = new Set(ctx.principal.grants);
  if (mode === "direct" && !grants.has("unit:commit_direct") && !grants.has("*")) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "FORBIDDEN",
        message: "Direct unit commit requires explicit 'unit:commit_direct' grant; use commit_mode='candidate'.",
      },
    };
  }

  const state = ctx.store.state;
  const resolvedRestsOn: string[] = [];
  for (const pid of input.rests_on ?? []) {
    const u = resolveUnit(state, pid);
    if (u && u.status === "active" && !u.observe_only && !resolvedRestsOn.includes(u.id)) {
      resolvedRestsOn.push(u.id);
    }
  }

  const candidate = {
    text: input.text.trim(),
    kind: input.kind?.trim() || "move",
    topic: input.topic?.trim() || null,
    rests_on: resolvedRestsOn,
    observe_only: Boolean(input.observe_only),
    told: input.told ?? true,
    commit_mode: mode,
  };
  ctx.lease.stagedPlan.candidateUnits.push(candidate);

  return {
    ok: true,
    as_of: asOf(ctx.store),
    data: {
      state: "staged",
      candidate,
      total_staged_candidates: ctx.lease.stagedPlan.candidateUnits.length,
    },
  };
}

/** 4. `link_prerequisite` — resolves aliases, checks transitive DAG cycles, and stages a `unit.linked` edge. */
export function handleLinkPrerequisite(ctx: ToolDispatchContext, input: LinkPrerequisiteInput): ToolResult {
  ctx.store.catchUp();
  const state = ctx.store.state;
  const target = resolveUnit(state, input.unit_id);
  const prereq = resolveUnit(state, input.prerequisite_id);
  if (!target || target.status !== "active") {
    return { ok: false, as_of: asOf(ctx.store), error: { code: "NOT_FOUND", message: `Unknown active unit: ${input.unit_id}` } };
  }
  if (!prereq || prereq.status !== "active") {
    return { ok: false, as_of: asOf(ctx.store), error: { code: "NOT_FOUND", message: `Unknown active prerequisite: ${input.prerequisite_id}` } };
  }
  if (target.id === prereq.id) {
    return { ok: false, as_of: asOf(ctx.store), error: { code: "BAD_INPUT", message: "A unit cannot rest on itself." } };
  }
  if (reachesPrerequisite(state, prereq.id, target.id)) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "BAD_INPUT",
        message: `Cycle rejected: ${prereq.id} already transitively rests on ${target.id}.`,
      },
    };
  }

  const alreadyStaged = ctx.lease.stagedPlan.prereqLinks.some(
    (l) => l.unit_id === target.id && l.prerequisite_id === prereq.id,
  );
  if (!alreadyStaged) {
    ctx.lease.stagedPlan.prereqLinks.push({ unit_id: target.id, prerequisite_id: prereq.id });
  }

  return {
    ok: true,
    as_of: asOf(ctx.store),
    data: {
      state: "staged",
      unit_id: target.id,
      prerequisite_id: prereq.id,
    },
  };
}

/** 5. `note_habit` — requires an exact active observe-only `habit_id` AND a verbatim quote from the learner's turn. */
export function handleNoteHabit(ctx: ToolDispatchContext, input: NoteHabitInput): ToolResult {
  ctx.store.catchUp();
  const state = ctx.store.state;
  const habit = resolveUnit(state, input.habit_id);
  if (!habit || habit.status !== "active" || !habit.observe_only) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "NOT_FOUND",
        message: `Unknown active observe-only thinking move (habit_id): ${input.habit_id}`,
      },
    };
  }
  if (ctx.lease.learnerText && !isVerbatimQuote(input.quote, ctx.lease.learnerText)) {
    return {
      ok: false,
      as_of: asOf(ctx.store),
      error: {
        code: "BAD_INPUT",
        message: "quote must be copied verbatim from the learner's latest turn.",
      },
    };
  }

  const entry = {
    habit_id: habit.id,
    habit_text: habit.text,
    quote: input.quote.trim(),
    note: input.note?.trim() || null,
  };
  ctx.lease.stagedPlan.habitsObserved.push(entry);

  return {
    ok: true,
    as_of: asOf(ctx.store),
    data: {
      state: "staged",
      habit: entry,
    },
  };
}
