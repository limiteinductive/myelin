// Account-scoped Solid 2.0 Practice Store & Context.
// Single source of truth for the queue, briefings, active stage, per-unit sessions,
// live RWKV recall evolution, and debounced per-account persistence.
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onSettled,
  reconcile,
  snapshot,
  type Store,
} from "solid-js";
import { uuidv7 } from "@myelin/core";
import type { InlineAnnotation } from "./annotate.js";
import type { Citation } from "./cite.js";
import {
  abandonDrillAttempt,
  archiveExploration,
  crystallizeExploration,
  deleteFrontier,
  fetchDrillQueue,
  fetchExplorations,
  fetchFrontiers,
  removeUnit,
  saveExploration,
  unarchiveExploration,
  type AddedUnit,
  type CheckDrillResponse,
  type DrillRep,
  type ExploreBranch,
  type ExploreCheck,
  type ExploreCheckResult,
  type Frontier,
  type PlannedSittingSlot,
  type QueueUnit,
  type RepModality,
  type SavedExploration,
} from "./drillApi.js";

export interface SittingArcSlotMeta {
  arc_id: string;
  title: string;
  unit_ids: string[];
  beat_index: number;
  beat_count: number;
}

export interface Beat {
  user: string;
  kind?: "clarify" | "starter";
  citations?: Citation[];
  sketch?: string | null;
  coach: string;
  /** Optional explicit forward-moving question from Explore mode (rendered in its own band). */
  question?: string;
  /** Optional legacy single ungraded micro-check. */
  check?: ExploreCheck;
  /** Optional shared setup/stem pinned visibly above all checks in the deck. */
  checkContext?: string;
  /** Optional switchable deck of 1-5 ungraded inline micro-checks (easy -> medium -> hard). */
  checks?: ExploreCheck[];
  /** Legacy single client-side micro-check result. */
  checkResult?: ExploreCheckResult;
  /** Legacy flag indicating `checkResult` was sent. */
  checkResultSent?: boolean;
  /** Per-check client-side responses keyed by check ID, passed to the LLM on the next turn. */
  checkResults?: Record<string, ExploreCheckResult & { sent?: boolean }>;
  /** Optional 0-3 parked follow-up branches kept out of prose until pulled by the learner. */
  branches?: (string | ExploreBranch)[];
  annotations?: InlineAnnotation[];
  added?: AddedUnit[];
  pending?: boolean;
  pendingId?: string;
  /** Durable idempotency receipt key persisted before sending so retries replay cleanly. */
  turnId?: string;
  /** Durable server-assigned turn ID (e.g. post_turn_id / stored turn id) for exact reconciliation. */
  serverTurnId?: string;
  /** Optimistic-concurrency attempt revision captured before sending this turn. */
  expectedRevision?: number;
  /** Preserves reveal/show-answer intent across retries so retry never turns a reveal into a graded check. */
  showPivot?: boolean;
  /** Preserves structured `fill_steps` / `spot_flaw` submission payloads verbatim across retries/reconnects. */
  holeEntries?: Record<string, string>;
  holeNote?: string;
  selectedStepId?: string;
  /** True when the turn failed due to a reload or transient transport drop (eligible for auto-resume). */
  interrupted?: boolean;
  /** Transient tool-activity status shown while pending (e.g. "Searching past notes…"). */
  statusLabel?: string;
  failed?: boolean;
}

export interface UnitSession {
  scheduler: string;
  attemptId?: string;
  /** Attempt ID already accounted for in sitting completion (prevents double-counting on concurrent refresh + response). */
  completedAttemptId?: string;
  revision?: number;
  promotedExplorationId?: string | null;
  activeMs?: number;
  rep: DrillRep | null;
  beats: Beat[];
  postBeats: Beat[];
  draft: string;
  /** Unsent `fill_steps` blank entries persisted across unit switches & page reloads. */
  blankDrafts?: string[];
  /** Confirmed `spot_flaw` step ID persisted across unit switches & reloads while explaining why it fails. */
  flawConfirmedStepId?: string | null;
  postInput: string;
  citations: Citation[];
  passedVerdict: CheckDrillResponse | null;
  overridden: boolean;
  /** Selected (unsubmitted) MCQ option ID, preserved across brief navigation/reload. */
  mcqSelectedChoiceId?: string | null;
}

export interface ExploreSession {
  beats: Beat[];
  draft: string;
  citations: Citation[];
}

export const SITTING_LIMIT = 8;
export const COMPACT_VIEWPORT_QUERY = "(max-width: 900px)";

export type SittingSlotStatus =
  | "pending"
  | "active"
  | "retry"
  | "pass"
  | "missed"
  | "rescheduled"
  | "removed";

export type SittingSlotOutcome = Exclude<SittingSlotStatus, "pending" | "active">;

export interface SittingSlot {
  unitId: string;
  status: SittingSlotStatus;
}

export interface ReconstructedItem {
  unitId: string;
  label: string;
}

export type Stage =
  | { kind: "unit"; unitId: string }
  | { kind: "frontier"; frontierId: string }
  | { kind: "exploration"; explorationId: string }
  | { kind: "sitting-done" }
  | { kind: "progress" }
  | { kind: "explore" };

export interface PracticeState {
  queue: QueueUnit[];
  frontiers: Frontier[];
  explorations: SavedExploration[];
  archivedExplorations: SavedExploration[];
  promptMap: Record<string, string>;
  sessions: Record<string, UnitSession>;
  explore: ExploreSession;
  removedUnits: Record<string, true>;
  /** Stable UUIDv7 for the current committed sitting (null for legacy pre-MCQ sittings). */
  sittingId: string | null;
  /** Fixed ordered slot IDs locked when the current sitting started (positions never shift). */
  sittingIds: string[];
  /** Active work queue order for the current sitting (retries move to the tail here). */
  sittingOrder: string[];
  /** Per-slot status for the fixed sitting hairline & truthful receipt accounting. */
  sittingOutcomes: Record<string, SittingSlotOutcome>;
  /** Distinct committed sitting IDs directly attempted by the learner (retries count once). */
  sittingPracticedIds: Record<string, true>;
  /** Count of direct production completions finished in this sitting (gates MCQ position and tail-retry spacing). */
  sittingDirectCompletions: number;
  /** Minimum sittingDirectCompletions required before presenting an MCQ miss/reveal tail retry. */
  sittingRetryMinCompletions: Record<string, number>;
  /** Committed sitting IDs resolved indirectly via synthesis/prerequisite rescheduling. */
  sittingRescheduledIds: Record<string, true>;
  /** Units missed directly then reconstructed cleanly on that sitting's tail retry. */
  sittingReconstructed: ReconstructedItem[];
  /** Units completed during this sitting — never boomerang back into the active sitting. */
  sittingCompletedIds: Record<string, true>;
  /** Units that have already used their 1 bounded intra-sitting retry. */
  sittingRetriedIds: Record<string, true>;
  /** Units currently queued at the tail of this sitting for their 1 bounded cold retry. */
  sittingRetryIds: Record<string, true>;
  /** Server-planned MCQ role per slot for the current sitting (`standalone` / `preliminary` / `none`). */
  sittingPlannedRoles: Record<string, "standalone" | "preliminary" | "none">;
  /** Server-planned frozen production format per slot for the current sitting. */
  sittingPlannedFormats: Record<string, RepModality>;
  /** Server-planned connected mini-arc metadata per slot for the current sitting. */
  sittingPlannedArcs: Record<string, SittingArcSlotMeta>;
  /** Latest fresh sitting plan returned by the unified server planner (`GET /api/drill/queue`). */
  serverPlannedSitting: PlannedSittingSlot[];
  /** Rolling history of recently practiced sitting unit IDs (last ~2 sittings) sent as soft anti-repeat context. */
  recentSittingUnitIds: string[];
  /** Unit explicitly opened via "Practice again" (manual practice never issues MCQ). */
  manualPracticeUnitId: string | null;
  /** Global due count across all eligible units reported by GET /api/drill/queue. */
  serverTotalDue: number | null;
  /** Global earliest future due time, non-null ONLY when serverTotalDue === 0. */
  serverEarliestNextMs: number | null;
  stage: Stage;
  /** Keeps the unit currently showing its verdict card in the active sitting until the learner moves on. */
  justCompletedId: string | null;
  celebratingId: string | null;
  doneOpen: boolean;
  archivedOpen: boolean;
  queueLoaded: boolean;
  error: string | null;
}

export function emptyUnitSession(rep: DrillRep | null = null, scheduler = "rwkv"): UnitSession {
  return {
    scheduler,
    rep,
    beats: [],
    postBeats: [],
    draft: "",
    postInput: "",
    citations: [],
    passedVerdict: null,
    overridden: false,
    mcqSelectedChoiceId: null,
  };
}

export function emptyExploreSession(): ExploreSession {
  return { beats: [], draft: "", citations: [] };
}

export function sessionKeyForStage(stage: Stage): string {
  if (stage.kind === "explore" || stage.kind === "sitting-done") return "__explore__";
  if (stage.kind === "progress") return "__progress__";
  if (stage.kind === "frontier") return `briefing:${stage.frontierId}`;
  if (stage.kind === "exploration") return `explore:${stage.explorationId}`;
  return stage.unitId;
}

export function sessionHasWork(s: UnitSession | undefined): boolean {
  if (!s) return false;
  return (
    s.beats.length > 0 ||
    s.postBeats.length > 0 ||
    s.draft.trim().length > 0 ||
    s.citations.length > 0 ||
    Boolean(s.passedVerdict) ||
    Boolean(s.rep?.modality === "mcq" && s.attemptId) ||
    Boolean(s.rep?.gate_summary && s.attemptId)
  );
}

export function exploreHasWork(s: ExploreSession): boolean {
  return s.beats.length > 0 || s.draft.trim().length > 0 || s.citations.length > 0;
}

interface PersistedPractice {
  version: 2;
  migratedLegacy?: boolean;
  stage: Stage;
  doneOpen: boolean;
  sessions: Record<string, UnitSession>;
  explore: ExploreSession;
  removedUnits: string[];
  sittingId?: string | null;
  sittingIds?: string[];
  sittingOrder?: string[];
  sittingOutcomes?: Record<string, SittingSlotOutcome>;
  sittingPracticedIds?: string[];
  sittingDirectCompletions?: number;
  sittingRetryMinCompletions?: Record<string, number>;
  sittingRescheduledIds?: string[];
  sittingReconstructed?: ReconstructedItem[];
  sittingCompletedIds?: string[];
  sittingRetriedIds?: string[];
  sittingRetryIds?: string[];
  sittingPlannedRoles?: Record<string, "standalone" | "preliminary" | "none">;
  sittingPlannedFormats?: Record<string, RepModality>;
  sittingPlannedArcs?: Record<string, SittingArcSlotMeta>;
  recentSittingUnitIds?: string[];
}

const STORAGE_PREFIX = "myelin:v2:state:";
const LEGACY_SESSIONS_KEY = "myelin:v2:sessions:v1";
const LEGACY_SITTING_KEY = "myelin:v2:sitting:v1";
const PERSIST_DEBOUNCE_MS = 400;

function checkDeckSignature(turn: {
  checks?: readonly ExploreCheck[] | undefined;
  check?: ExploreCheck | undefined;
}): string {
  const list = turn.checks && turn.checks.length > 0 ? turn.checks : turn.check ? [turn.check] : [];
  if (list.length === 0) return "";
  return JSON.stringify(
    list.map((c) => [c.id ?? "", c.prompt, c.answer_id ?? "", (c.choices ?? []).map((ch) => [ch.id, ch.text])]),
  );
}

function cleanBeats(beats: Beat[], dropSketches: boolean): Beat[] {
  // Never drop an in-flight user message on refresh/unload: persist pending turns as retryable failed beats.
  const persisted = beats.map((b): Beat => {
    if (b.pending) {
      const { pending: _p, pendingId: _id, statusLabel: _sl, ...rest } = b;
      return {
        ...rest,
        coach: b.coach.trim() ? b.coach : "Interrupted before response finished — retry?",
        failed: true,
        interrupted: true,
      };
    }
    if (b.pendingId) {
      const { pendingId: _id, ...rest } = b;
      return rest;
    }
    return b;
  });
  return dropSketches ? persisted.map(({ sketch: _drop, ...rest }) => rest) : persisted;
}

function normalizeSession(s: Partial<UnitSession> | null | undefined): UnitSession | null {
  if (!s || typeof s !== "object") return null;
  return {
    scheduler: typeof s.scheduler === "string" ? s.scheduler : "rwkv",
    ...(typeof s.attemptId === "string" && s.attemptId ? { attemptId: s.attemptId } : {}),
    ...(typeof s.completedAttemptId === "string" && s.completedAttemptId
      ? { completedAttemptId: s.completedAttemptId }
      : {}),
    ...(typeof s.revision === "number" && s.revision >= 0 ? { revision: s.revision } : {}),
    ...(typeof s.promotedExplorationId === "string" && s.promotedExplorationId
      ? { promotedExplorationId: s.promotedExplorationId }
      : {}),
    ...(typeof s.activeMs === "number" && s.activeMs >= 0 ? { activeMs: s.activeMs } : {}),
    rep: s.rep && typeof s.rep.unit_id === "string" ? s.rep : null,
    beats: Array.isArray(s.beats) ? cleanBeats(s.beats, false) : [],
    postBeats: Array.isArray(s.postBeats) ? cleanBeats(s.postBeats, false) : [],
    draft: typeof s.draft === "string" ? s.draft : "",
    ...(Array.isArray(s.blankDrafts)
      ? { blankDrafts: s.blankDrafts.map((v) => (typeof v === "string" ? v : "")) }
      : {}),
    ...(typeof s.flawConfirmedStepId === "string" && s.flawConfirmedStepId
      ? { flawConfirmedStepId: s.flawConfirmedStepId }
      : {}),
    postInput: typeof s.postInput === "string" ? s.postInput : "",
    citations: Array.isArray(s.citations) ? s.citations : [],
    passedVerdict: s.passedVerdict ?? null,
    overridden: Boolean(s.overridden),
    mcqSelectedChoiceId: typeof s.mcqSelectedChoiceId === "string" && s.mcqSelectedChoiceId ? s.mcqSelectedChoiceId : null,
  };
}

function readLegacyPractice(): {
  sessions: Record<string, UnitSession>;
  explore: ExploreSession | null;
  removedUnits: string[];
  stage: Stage | null;
  doneOpen: boolean;
} | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const rawSessions = localStorage.getItem(LEGACY_SESSIONS_KEY);
    const rawSitting = localStorage.getItem(LEGACY_SITTING_KEY);
    if (!rawSessions && !rawSitting) return null;

    const sessions: Record<string, UnitSession> = {};
    let explore: ExploreSession | null = null;
    let removedUnits: string[] = [];

    if (rawSessions) {
      const parsed = JSON.parse(rawSessions) as {
        units?: Record<string, Partial<UnitSession>>;
        explore?: Partial<ExploreSession> | null;
        removed?: string[];
      };
      if (parsed.units && typeof parsed.units === "object") {
        for (const [id, raw] of Object.entries(parsed.units)) {
          const norm = normalizeSession(raw);
          if (norm) sessions[id] = norm;
        }
      }
      if (parsed.explore && typeof parsed.explore === "object") {
        explore = {
          beats: Array.isArray(parsed.explore.beats) ? parsed.explore.beats.filter((b) => !b.pending) : [],
          draft: typeof parsed.explore.draft === "string" ? parsed.explore.draft : "",
          citations: Array.isArray(parsed.explore.citations) ? parsed.explore.citations : [],
        };
      }
      if (Array.isArray(parsed.removed)) {
        removedUnits = parsed.removed.filter((x): x is string => typeof x === "string");
      }
    }

    let stage: Stage | null = null;
    let doneOpen = false;
    if (rawSitting) {
      const sit = JSON.parse(rawSitting) as {
        activeUnitId?: string | null;
        activeFrontierId?: string | null;
        exploreMode?: boolean;
        doneOpen?: boolean;
      };
      doneOpen = Boolean(sit.doneOpen);
      if (typeof sit.activeFrontierId === "string" && sit.activeFrontierId) {
        stage = { kind: "frontier", frontierId: sit.activeFrontierId };
      } else if (typeof sit.activeUnitId === "string" && sit.activeUnitId) {
        stage = { kind: "unit", unitId: sit.activeUnitId };
      } else if (sit.exploreMode) {
        stage = { kind: "explore" };
      }
    }

    return { sessions, explore, removedUnits, stage, doneOpen };
  } catch {
    return null;
  }
}

function hydratePractice(userId: string): Partial<PersistedPractice> | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${userId}`);
    const parsed = raw ? (JSON.parse(raw) as Partial<PersistedPractice>) : null;

    const sessions: Record<string, UnitSession> = {};
    if (parsed?.sessions && typeof parsed.sessions === "object") {
      for (const [id, s] of Object.entries(parsed.sessions)) {
        const norm = normalizeSession(s);
        if (norm) sessions[id] = norm;
      }
    }

    let explore: ExploreSession =
      parsed?.explore && typeof parsed.explore === "object"
        ? {
            beats: Array.isArray(parsed.explore.beats) ? parsed.explore.beats.filter((b) => !b.pending) : [],
            draft: typeof parsed.explore.draft === "string" ? parsed.explore.draft : "",
            citations: Array.isArray(parsed.explore.citations) ? parsed.explore.citations : [],
          }
        : emptyExploreSession();

    let stage: Stage = { kind: "explore" };
    if (parsed?.stage && typeof parsed.stage === "object") {
      if (parsed.stage.kind === "unit" && typeof parsed.stage.unitId === "string") {
        stage = { kind: "unit", unitId: parsed.stage.unitId };
      } else if (parsed.stage.kind === "frontier" && typeof parsed.stage.frontierId === "string") {
        stage = { kind: "frontier", frontierId: parsed.stage.frontierId };
      } else if (parsed.stage.kind === "exploration" && typeof parsed.stage.explorationId === "string") {
        stage = { kind: "exploration", explorationId: parsed.stage.explorationId };
      } else if (parsed.stage.kind === "sitting-done") {
        stage = { kind: "sitting-done" };
      } else if (parsed.stage.kind === "progress") {
        stage = { kind: "progress" };
      }
    }

    const removedSet = new Set<string>(
      Array.isArray(parsed?.removedUnits)
        ? parsed.removedUnits.filter((x): x is string => typeof x === "string")
        : [],
    );
    let doneOpen = Boolean(parsed?.doneOpen);

    // One-time migration from pre-refactor localStorage keys so ongoing attempts are never lost on upgrade.
    if (!parsed?.migratedLegacy) {
      const legacy = readLegacyPractice();
      if (legacy) {
        let recoveredOngoingUnit: string | null = null;
        for (const [id, ls] of Object.entries(legacy.sessions)) {
          const cur = sessions[id];
          if (!cur || (!sessionHasWork(cur) && sessionHasWork(ls))) {
            sessions[id] = ls;
            if (!ls.passedVerdict?.ok && ls.beats.length > 0 && !id.startsWith("briefing:")) {
              recoveredOngoingUnit = id;
            }
          }
        }
        if (!exploreHasWork(explore) && legacy.explore && exploreHasWork(legacy.explore)) {
          explore = legacy.explore;
        }
        for (const r of legacy.removedUnits) removedSet.add(r);
        if (!parsed) {
          doneOpen = legacy.doneOpen;
          if (legacy.stage) stage = legacy.stage;
        } else if (recoveredOngoingUnit) {
          // If the user already booted once onto the new key without migrating, jump back to their recovered ongoing attempt.
          const currentWork = stage.kind === "unit" && sessionHasWork(sessions[stage.unitId]);
          if (!currentWork) stage = { kind: "unit", unitId: recoveredOngoingUnit };
        }
      }
    }

    if (!parsed && Object.keys(sessions).length === 0 && !exploreHasWork(explore) && removedSet.size === 0) {
      return null;
    }

    const cleanIdList = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];

    const validOutcomes = new Set<SittingSlotOutcome>(["retry", "pass", "missed", "rescheduled", "removed"]);
    const cleanOutcomes: Record<string, SittingSlotOutcome> = {};
    if (parsed?.sittingOutcomes && typeof parsed.sittingOutcomes === "object") {
      for (const [id, val] of Object.entries(parsed.sittingOutcomes)) {
        if (validOutcomes.has(val as SittingSlotOutcome)) cleanOutcomes[id] = val as SittingSlotOutcome;
      }
    }

    const cleanReconstructed: ReconstructedItem[] = Array.isArray(parsed?.sittingReconstructed)
      ? parsed.sittingReconstructed.filter(
          (r): r is ReconstructedItem =>
            Boolean(r && typeof r.unitId === "string" && typeof r.label === "string" && r.unitId && r.label),
        )
      : [];

    const savedSittingIds = cleanIdList(parsed?.sittingIds);
    const savedSittingOrder = cleanIdList(parsed?.sittingOrder);
    const savedSittingId =
      typeof parsed?.sittingId === "string" && parsed.sittingId.trim() ? parsed.sittingId.trim() : null;
    const savedDirectCompletions =
      typeof parsed?.sittingDirectCompletions === "number" && Number.isFinite(parsed.sittingDirectCompletions)
        ? Math.max(0, Math.floor(parsed.sittingDirectCompletions))
        : 0;
    const cleanRetryMin: Record<string, number> = {};
    if (parsed?.sittingRetryMinCompletions && typeof parsed.sittingRetryMinCompletions === "object") {
      for (const [id, val] of Object.entries(parsed.sittingRetryMinCompletions)) {
        if (typeof val === "number" && Number.isFinite(val) && val > 0) cleanRetryMin[id] = Math.floor(val);
      }
    }

    const cleanPlannedRoles: Record<string, "standalone" | "preliminary" | "none"> = {};
    if (parsed?.sittingPlannedRoles && typeof parsed.sittingPlannedRoles === "object") {
      for (const [id, role] of Object.entries(parsed.sittingPlannedRoles)) {
        if (role === "standalone" || role === "preliminary" || role === "none") {
          cleanPlannedRoles[id] = role;
        }
      }
    }

    const cleanPlannedFormats: Record<string, RepModality> = {};
    const validFormats = new Set<string>(["direct", "fix_bug", "faded_skeleton", "fill_steps", "spot_flaw", "contrast", "synthesis", "mcq"]);
    if (parsed?.sittingPlannedFormats && typeof parsed.sittingPlannedFormats === "object") {
      for (const [id, fmt] of Object.entries(parsed.sittingPlannedFormats)) {
        if (typeof fmt === "string" && validFormats.has(fmt)) {
          cleanPlannedFormats[id] = fmt as RepModality;
        }
      }
    }

    const cleanPlannedArcs: Record<string, SittingArcSlotMeta> = {};
    if (parsed?.sittingPlannedArcs && typeof parsed.sittingPlannedArcs === "object") {
      for (const [id, meta] of Object.entries(parsed.sittingPlannedArcs)) {
        if (
          meta &&
          typeof meta === "object" &&
          typeof meta.arc_id === "string" &&
          typeof meta.title === "string" &&
          Array.isArray(meta.unit_ids) &&
          meta.unit_ids.length >= 2 &&
          typeof meta.beat_index === "number" &&
          typeof meta.beat_count === "number"
        ) {
          cleanPlannedArcs[id] = {
            arc_id: meta.arc_id,
            title: meta.title,
            unit_ids: meta.unit_ids.filter((x): x is string => typeof x === "string" && Boolean(x)),
            beat_index: meta.beat_index,
            beat_count: meta.beat_count,
          };
        }
      }
    }

    return {
      version: 2,
      migratedLegacy: true,
      stage,
      doneOpen,
      sessions,
      explore,
      removedUnits: [...removedSet],
      sittingId: savedSittingId,
      sittingIds: savedSittingIds,
      sittingOrder: savedSittingOrder.length > 0 ? savedSittingOrder : savedSittingIds,
      sittingOutcomes: cleanOutcomes,
      sittingPracticedIds: cleanIdList(parsed?.sittingPracticedIds),
      sittingDirectCompletions: savedDirectCompletions,
      sittingRetryMinCompletions: cleanRetryMin,
      sittingRescheduledIds: cleanIdList(parsed?.sittingRescheduledIds),
      sittingReconstructed: cleanReconstructed,
      sittingCompletedIds: cleanIdList(parsed?.sittingCompletedIds),
      sittingRetriedIds: cleanIdList(parsed?.sittingRetriedIds),
      sittingRetryIds: cleanIdList(parsed?.sittingRetryIds),
      sittingPlannedRoles: cleanPlannedRoles,
      sittingPlannedFormats: cleanPlannedFormats,
      sittingPlannedArcs: cleanPlannedArcs,
      recentSittingUnitIds: cleanIdList(parsed?.recentSittingUnitIds).slice(0, 16),
    };
  } catch {
    return null;
  }
}

function extractArcMapFromSlots(slots: readonly PlannedSittingSlot[]): Record<string, SittingArcSlotMeta> {
  const byArc = new Map<string, PlannedSittingSlot[]>();
  for (const slot of slots) {
    if (!slot.arc_id) continue;
    const arr = byArc.get(slot.arc_id) ?? [];
    arr.push(slot);
    byArc.set(slot.arc_id, arr);
  }
  const out: Record<string, SittingArcSlotMeta> = {};
  for (const [arcId, group] of byArc) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => (a.arc_beat_index ?? 0) - (b.arc_beat_index ?? 0));
    const unitIds = sorted.map((g) => g.unit_id);
    const title = sorted[0]!.arc_title ?? sorted[0]!.cluster;
    for (let i = 0; i < sorted.length; i++) {
      out[sorted[i]!.unit_id] = {
        arc_id: arcId,
        title,
        unit_ids: unitIds,
        beat_index: i,
        beat_count: sorted.length,
      };
    }
  }
  return out;
}

export interface PracticeStore {
  readonly state: Store<PracticeState>;
  readonly dueQueue: () => QueueUnit[];
  readonly doneQueue: () => QueueUnit[];
  readonly remainingCount: () => number;
  readonly backlogDueCount: () => number;
  readonly sittingDoneCount: () => number;
  readonly sittingSlots: () => SittingSlot[];
  readonly sittingFinished: () => boolean;
  readonly sittingPracticedCount: () => number;
  readonly sittingRescheduledCount: () => number;
  readonly sittingReconstructed: () => ReconstructedItem[];
  readonly warmupDeckUnitIds: () => string[];
  readonly soonestNextMs: () => number | null;
  readonly currentFrontier: () => Frontier | null;
  readonly currentExploration: () => SavedExploration | null;
  readonly stageKey: () => string;
  readonly reloadNonce: () => number;

  isManualPractice(unitId: string): boolean;
  isRetryUnit(unitId: string): boolean;
  plannedRoleForUnit(unitId: string): "standalone" | "preliminary" | "none" | null;
  plannedFormatForUnit(unitId: string): RepModality | null;
  plannedArcForUnit(unitId: string): SittingArcSlotMeta | null;
  allSittingArcUnitIds(): string[];
  allowSynthesisForUnit(unitId: string): boolean;
  sidebarLabel(u: QueueUnit): string;
  rememberPrompt(unitId: string, prompt: string): void;
  setDoneOpen(open: boolean | ((prev: boolean) => boolean)): void;
  setArchivedOpen(open: boolean | ((prev: boolean) => boolean)): void;

  selectUnit(unitId: string): void;
  selectFrontier(frontierId: string): void;
  selectExploration(explorationId: string): void;
  selectExplore(): void;
  selectProgress(): void;
  showSittingDone(): void;
  startExplorationFrom(exp: SavedExploration): void;
  addFrontier(frontier: Frontier): void;
  promoteExploreToSaved(exp: { id: string; title: string }, settledBeat: Beat): void;
  promotePostFollowUpToExploration(unitKey: string, exp: { id: string; title: string }, promotedBeats: Beat[]): void;
  updateFrontierDemonstrated(frontierId: string, demonstrated: number[]): void;
  removeFrontierById(id: string): Promise<void>;
  archiveExplorationById(id: string): Promise<void>;
  unarchiveExplorationById(id: string): Promise<void>;

  markUnitCompleted(unitId: string, extraCreditedIds?: string[]): void;
  syncDueOverride(unitId: string, delayMs: number): void;
  advanceFromUnit(fromUnitId: string | null): void;
  startNextSitting(limit?: number): void;
  startTopicSitting(topic: string, limit?: number): void;
  undoAddedUnit(unitId: string): Promise<void>;

  updateUnitSession(key: string, fn: (draft: UnitSession) => void): void;
  updateExplore(fn: (draft: ExploreSession) => void): void;
  resetExplore(): void;

  refreshQueue(opts?: { selectInitial?: boolean; preserveOrder?: boolean }): Promise<void>;
  refreshExplorations(): Promise<void>;
}

export const PracticeContext = createContext<PracticeStore>();

export function createPracticeStore(userId: string, opts: { autoLoad?: boolean } = {}): PracticeStore {
  const autoLoad = opts.autoLoad ?? true;
  const saved = hydratePractice(userId);
  const initialRemoved: Record<string, true> = {};
  for (const id of saved?.removedUnits ?? []) initialRemoved[id] = true;
  const initialCompleted: Record<string, true> = {};
  for (const id of saved?.sittingCompletedIds ?? []) initialCompleted[id] = true;
  const initialRetried: Record<string, true> = {};
  for (const id of saved?.sittingRetriedIds ?? []) initialRetried[id] = true;
  const initialRetry: Record<string, true> = {};
  for (const id of saved?.sittingRetryIds ?? []) initialRetry[id] = true;
  const initialPracticed: Record<string, true> = {};
  for (const id of saved?.sittingPracticedIds ?? []) initialPracticed[id] = true;
  const initialRescheduled: Record<string, true> = {};
  for (const id of saved?.sittingRescheduledIds ?? []) initialRescheduled[id] = true;

  const [state, setState] = createStore<PracticeState>({
    queue: [],
    frontiers: [],
    explorations: [],
    archivedExplorations: [],
    promptMap: {},
    sessions: saved?.sessions ?? {},
    explore: saved?.explore ?? emptyExploreSession(),
    removedUnits: initialRemoved,
    sittingId: saved?.sittingId ?? null,
    sittingIds: saved?.sittingIds ?? [],
    sittingOrder: saved?.sittingOrder ?? saved?.sittingIds ?? [],
    sittingOutcomes: saved?.sittingOutcomes ?? {},
    sittingPracticedIds: initialPracticed,
    sittingDirectCompletions: saved?.sittingDirectCompletions ?? 0,
    sittingRetryMinCompletions: saved?.sittingRetryMinCompletions ?? {},
    sittingRescheduledIds: initialRescheduled,
    sittingReconstructed: saved?.sittingReconstructed ?? [],
    sittingCompletedIds: initialCompleted,
    sittingRetriedIds: initialRetried,
    sittingRetryIds: initialRetry,
    sittingPlannedRoles: saved?.sittingPlannedRoles ?? {},
    sittingPlannedFormats: saved?.sittingPlannedFormats ?? {},
    sittingPlannedArcs: saved?.sittingPlannedArcs ?? {},
    serverPlannedSitting: [],
    recentSittingUnitIds: saved?.recentSittingUnitIds ?? [],
    manualPracticeUnitId: null,
    serverTotalDue: null,
    serverEarliestNextMs: null,
    stage: saved?.stage ?? { kind: "explore" },
    justCompletedId: null,
    celebratingId: null,
    doneOpen: saved?.doneOpen ?? false,
    archivedOpen: false,
    queueLoaded: false,
    error: null,
  });

  // Bumped whenever the learner explicitly hits "Practice again" on the currently selected unit.
  const [reloadNonce, setReloadNonce] = createSignal(0);
  // Dirty counter for debounced localStorage writes (never runs JSON.stringify synchronously on keystrokes).
  const [persistTick, setPersistTick] = createSignal(0);
  const markDirty = () => setPersistTick((n) => n + 1);

  let disposed = false;
  let queueSeq = 0;
  let queueAbort: AbortController | null = null;
  let pendingSelectInitial = false;
  let frontierSeq = 0;
  let frontierAbort: AbortController | null = null;
  let explorationSeq = 0;
  let explorationAbort: AbortController | null = null;
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  let warmRetries = 0;
  let celebrateTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  // Derived views (memoized once per change).
  // Frozen Committed Sitting: locks up to SITTING_LIMIT due cards in sittingIds (fixed tick positions)
  // and tracks active work order in sittingOrder (retries move to the tail without moving their tick).
  const dueQueue = createMemo(() => {
    if (state.sittingIds.length > 0) {
      const byId = new Map(state.queue.map((u) => [u.unit_id, u]));
      const order = state.sittingOrder.length > 0 ? state.sittingOrder : state.sittingIds;
      const out: QueueUnit[] = [];
      for (const id of order) {
        const u = byId.get(id);
        if (!u) continue;
        if (
          id === state.justCompletedId ||
          (!state.sittingCompletedIds[id] && (u.due || Boolean(state.sittingRetryIds[id])))
        ) {
          out.push(u);
        }
      }
      if (state.justCompletedId && !out.some((u) => u.unit_id === state.justCompletedId)) {
        const cur = byId.get(state.justCompletedId);
        if (cur) out.unshift(cur);
      }
      return out;
    }
    return state.queue.filter((u) => {
      if (u.unit_id === state.justCompletedId) return true;
      if (!u.due) return false;
      if (state.sittingCompletedIds[u.unit_id]) return false;
      return true;
    });
  });
  const doneQueue = createMemo(() => {
    const activeIds = new Set(dueQueue().map((u) => u.unit_id));
    return state.queue.filter((u) => !activeIds.has(u.unit_id));
  });
  const remainingCount = createMemo(() =>
    dueQueue().filter((u) => u.unit_id !== state.justCompletedId).length,
  );
  const sittingSlots = createMemo<SittingSlot[]>(() => {
    const activeUnitId = state.stage.kind === "unit" ? state.stage.unitId : null;
    return state.sittingIds.map((id) => {
      const outcome = state.sittingOutcomes[id];
      if (activeUnitId === id) {
        if (id === state.justCompletedId && outcome) {
          return { unitId: id, status: outcome };
        }
        return { unitId: id, status: "active" };
      }
      if (outcome) return { unitId: id, status: outcome };
      if (state.sittingRetryIds[id]) return { unitId: id, status: "retry" };
      if (state.sittingCompletedIds[id]) return { unitId: id, status: "pass" };
      return { unitId: id, status: "pending" };
    });
  });
  const sittingFinished = createMemo(
    () => state.sittingIds.length > 0 && remainingCount() === 0 && !state.justCompletedId,
  );
  const backlogDueCount = createMemo(() => {
    if (state.serverTotalDue !== null) {
      const byId = new Map(state.queue.map((u) => [u.unit_id, u]));
      let inSittingServerDue = 0;
      for (const id of state.sittingIds) {
        if (state.sittingCompletedIds[id]) continue;
        if (byId.get(id)?.due) inSittingServerDue++;
      }
      return Math.max(0, state.serverTotalDue - inSittingServerDue);
    }
    const activeIds = new Set(dueQueue().map((u) => u.unit_id));
    return state.queue.filter((u) => u.due && !activeIds.has(u.unit_id) && !state.sittingCompletedIds[u.unit_id]).length;
  });
  const sittingPracticedCount = createMemo(() => {
    const direct = Object.keys(state.sittingPracticedIds).length;
    if (direct > 0 || Object.keys(state.sittingRescheduledIds).length > 0) return direct;
    return Object.keys(state.sittingCompletedIds).length;
  });
  const sittingRescheduledCount = createMemo(() => Object.keys(state.sittingRescheduledIds).length);
  const sittingReconstructed = createMemo(() => state.sittingReconstructed);
  const sittingDoneCount = createMemo(() => sittingPracticedCount() + sittingRescheduledCount());
  const warmupDeckUnitIds = createMemo(() => {
    const ids = state.sittingIds;
    if (ids.length < 2) return [];
    const run: string[] = [];
    for (const id of ids) {
      // Never swallow an arc beat into the standalone warm-up deck.
      if (state.sittingPlannedArcs[id]) break;
      const planned = state.sittingPlannedRoles[id];
      const sess = state.sessions[id];
      const rep = sess?.rep;
      // Never pull a preliminary gate or production card into the standalone warm-up deck.
      if (rep && (rep.modality !== "mcq" || rep.mcq?.role === "preliminary" || rep.gate_summary)) {
        break;
      }
      if (planned === "standalone" || (rep?.modality === "mcq" && rep.mcq?.role !== "preliminary")) {
        run.push(id);
      } else {
        break;
      }
    }
    return run.length >= 2 ? run : [];
  });
  const soonestNextMs = createMemo(() => {
    if (state.serverTotalDue !== null) {
      return state.serverTotalDue === 0 ? state.serverEarliestNextMs : null;
    }
    let best: number | null = null;
    for (const u of doneQueue()) {
      if (u.next_in_ms !== null && u.next_in_ms > 0 && (best === null || u.next_in_ms < best)) {
        best = u.next_in_ms;
      }
    }
    return best;
  });
  const currentFrontier = createMemo<Frontier | null>(() => {
    if (state.stage.kind !== "frontier") return null;
    const fid = state.stage.frontierId;
    return state.frontiers.find((f) => f.id === fid) ?? null;
  });
  const currentExploration = createMemo<SavedExploration | null>(() => {
    if (state.stage.kind !== "exploration") return null;
    const eid = state.stage.explorationId;
    return state.explorations.find((e) => e.id === eid) ?? null;
  });
  const stageKey = createMemo(() => sessionKeyForStage(state.stage));

  // Snapshot persistence helper (non-tracking via Solid 2.0 `snapshot`).
  const flushPersist = () => {
    if (typeof localStorage === "undefined") return;
    const snap = snapshot(state);
    const buildPayload = (dropSketches: boolean): string => {
      const cleanSessions: Record<string, UnitSession> = {};
      for (const [id, s] of Object.entries(snap.sessions)) {
        cleanSessions[id] = {
          ...s,
          beats: cleanBeats(s.beats, dropSketches),
          postBeats: cleanBeats(s.postBeats, dropSketches),
        };
      }
      const payload: PersistedPractice = {
        version: 2,
        migratedLegacy: true,
        stage: snap.stage,
        doneOpen: snap.doneOpen,
        sessions: cleanSessions,
        explore: {
          ...snap.explore,
          beats: cleanBeats(snap.explore.beats, dropSketches),
        },
        removedUnits: Object.keys(snap.removedUnits),
        sittingId: snap.sittingId,
        sittingIds: snap.sittingIds,
        sittingOrder: snap.sittingOrder,
        sittingOutcomes: snap.sittingOutcomes,
        sittingPracticedIds: Object.keys(snap.sittingPracticedIds),
        sittingDirectCompletions: snap.sittingDirectCompletions,
        sittingRetryMinCompletions: snap.sittingRetryMinCompletions,
        sittingRescheduledIds: Object.keys(snap.sittingRescheduledIds),
        sittingReconstructed: snap.sittingReconstructed,
        sittingCompletedIds: Object.keys(snap.sittingCompletedIds),
        sittingRetriedIds: Object.keys(snap.sittingRetriedIds),
        sittingRetryIds: Object.keys(snap.sittingRetryIds),
        sittingPlannedRoles: snap.sittingPlannedRoles,
        sittingPlannedFormats: snap.sittingPlannedFormats,
        sittingPlannedArcs: snap.sittingPlannedArcs,
        recentSittingUnitIds: snap.recentSittingUnitIds.slice(0, 16),
      };
      return JSON.stringify(payload);
    };
    const key = `${STORAGE_PREFIX}${userId}`;
    try {
      localStorage.setItem(key, buildPayload(false));
    } catch {
      try {
        localStorage.setItem(key, buildPayload(true));
      } catch {
        /* ignore quota / private mode errors */
      }
    }
  };

  // Debounced persistence effect (coalesces rapid typing into a single write every 400ms).
  createEffect(
    () => persistTick(),
    () => {
      const t = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
      return () => clearTimeout(t);
    },
    { defer: true },
  );

  const isManualPractice = (unitId: string): boolean => state.manualPracticeUnitId === unitId;
  const isRetryUnit = (unitId: string): boolean => Boolean(state.sittingRetryIds[unitId]);
  const plannedRoleForUnit = (unitId: string): "standalone" | "preliminary" | "none" | null =>
    state.sittingPlannedRoles[unitId] ?? null;
  const plannedFormatForUnit = (unitId: string): RepModality | null =>
    state.sittingPlannedFormats[unitId] ?? null;
  const plannedArcForUnit = (unitId: string): SittingArcSlotMeta | null =>
    state.sittingPlannedArcs[unitId] ?? null;
  const allSittingArcUnitIds = (): string[] => Object.keys(state.sittingPlannedArcs);
  const allowSynthesisForUnit = (unitId: string): boolean => {
    if (!state.sittingId || !state.sittingIds.includes(unitId)) return false;
    if (isManualPractice(unitId) || isRetryUnit(unitId)) return false;
    if (state.sittingPlannedRoles[unitId] === "standalone") return false;
    if (state.sittingPlannedArcs[unitId]) return false;
    if (warmupDeckUnitIds().includes(unitId)) return false;
    // Cap synthesis combos at <= 2 per sitting so individual retrieval remains primary.
    let synthCount = 0;
    for (const id of state.sittingIds) {
      if (id === unitId) continue;
      const rep = state.sessions[id]?.rep;
      if (rep?.modality === "synthesis" || (rep?.bundled_unit_ids?.length ?? 0) > 0) synthCount++;
    }
    return synthCount < 2;
  };

  /**
   * Drops any MCQ miss/reveal tail retry whose required 2-card separation can no longer be met
   * because other sitting cards were rescheduled or removed, falling back cleanly to the 20m timed retry.
   */
  const pruneUnseparatedRetries = (s: PracticeState) => {
    const gatedRetryIds = Object.keys(s.sittingRetryMinCompletions).filter((id) => Boolean(s.sittingRetryIds[id]));
    if (gatedRetryIds.length === 0) return;
    const byId = new Map(s.queue.map((u) => [u.unit_id, u]));
    const order = s.sittingOrder.length > 0 ? s.sittingOrder : s.sittingIds;
    const otherActiveCount = order.filter((id) => {
      if (s.sittingCompletedIds[id] || s.sittingRetryMinCompletions[id] !== undefined) return false;
      const q = byId.get(id);
      return Boolean(q && (q.due || s.sittingRetryIds[id]));
    }).length;
    for (const id of gatedRetryIds) {
      const needed = s.sittingRetryMinCompletions[id] ?? 0;
      const remainingGap = needed - s.sittingDirectCompletions;
      if (remainingGap > otherActiveCount) {
        delete s.sittingRetryIds[id];
        delete s.sittingRetryMinCompletions[id];
        s.sittingCompletedIds[id] = true;
        if (s.sittingOutcomes[id] === "retry") s.sittingOutcomes[id] = "missed";
      }
    }
  };

  const sidebarLabel = (u: QueueUnit): string => {
    const p = state.promptMap[u.unit_id] || u.prompt;
    if (p && p.trim()) return p;
    return [u.topic || u.kind, u.depth].filter(Boolean).join(" · ");
  };

  const rememberPrompt = (unitId: string, prompt: string) => {
    if (!prompt || state.promptMap[unitId] === prompt) return;
    setState((s) => {
      s.promptMap[unitId] = prompt;
    });
  };

  const crystallizingIds = new Set<string>();

  const crystallizeExplorationById = async (id: string): Promise<AddedUnit[]> => {
    if (!id || crystallizingIds.has(id)) return [];
    crystallizingIds.add(id);
    try {
      const res = await crystallizeExploration(id);
      if (disposed) return [];
      if (res.exploration) {
        const updated = res.exploration;
        setState((s) => {
          const idx = s.explorations.findIndex((e) => e.id === updated.id);
          if (idx >= 0) s.explorations[idx] = updated;
          const aIdx = s.archivedExplorations.findIndex((e) => e.id === updated.id);
          if (aIdx >= 0) s.archivedExplorations[aIdx] = updated;
        });
      }
      if (res.added_units.length > 0) {
        void refreshQueue({ preserveOrder: true });
      }
      return res.added_units;
    } catch {
      return [];
    } finally {
      crystallizingIds.delete(id);
    }
  };

  /** Automatically settles uncrystallized exploration turns in the background when leaving a thread. */
  const settleActiveExploration = (nextExplorationId?: string | null) => {
    const st = state.stage;
    if (st.kind !== "exploration") return;
    if (nextExplorationId && st.explorationId === nextExplorationId) return;
    const exp = state.explorations.find((e) => e.id === st.explorationId);
    if (!exp) return;
    const sessBeats = state.sessions[`explore:${exp.id}`]?.beats?.filter((b) => !b.pending && !b.failed).length ?? 0;
    const turnCount = Math.max(exp.total_turns ?? exp.turns.length, sessBeats);
    if (turnCount > (exp.crystallized_turn_count ?? 0)) {
      void crystallizeExplorationById(exp.id);
    }
  };

  const setDoneOpen = (open: boolean | ((prev: boolean) => boolean)) => {
    setState((s) => {
      s.doneOpen = typeof open === "function" ? open(s.doneOpen) : open;
    });
    markDirty();
  };

  const setArchivedOpen = (open: boolean | ((prev: boolean) => boolean)) => {
    setState((s) => {
      s.archivedOpen = typeof open === "function" ? open(s.archivedOpen) : open;
    });
  };

  const selectUnit = (unitId: string) => {
    settleActiveExploration();
    setState((s) => {
      if (s.justCompletedId && s.justCompletedId !== unitId) {
        s.justCompletedId = null;
      }
      if (s.manualPracticeUnitId && s.manualPracticeUnitId !== unitId) {
        s.manualPracticeUnitId = null;
      }
      // When entering a unit whose cold tail retry is now eligible, clear its settled miss session
      // so `loadUnit` issues a fresh cold production attempt instead of reopening the old verdict.
      const minComp = s.sittingRetryMinCompletions[unitId];
      const retryEligible =
        Boolean(s.sittingRetryIds[unitId]) && (minComp === undefined || s.sittingDirectCompletions >= minComp);
      if (retryEligible && s.sessions[unitId]?.passedVerdict?.ok && s.justCompletedId !== unitId) {
        delete s.sessions[unitId];
        delete s.promptMap[unitId];
      }
      s.stage = { kind: "unit", unitId };
    });
    markDirty();
  };

  const selectFrontier = (frontierId: string) => {
    settleActiveExploration();
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = { kind: "frontier", frontierId };
    });
    markDirty();
  };

  const selectExploration = (explorationId: string) => {
    settleActiveExploration(explorationId);
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = { kind: "exploration", explorationId };
    });
    markDirty();
  };

  const selectExplore = () => {
    settleActiveExploration();
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = { kind: "explore" };
    });
    markDirty();
  };

  const selectProgress = () => {
    settleActiveExploration();
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = { kind: "progress" };
    });
    markDirty();
  };

  const showSittingDone = () => {
    settleActiveExploration();
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = { kind: "sitting-done" };
    });
    markDirty();
  };

  /** Opens a fresh exploration seeded with a context citation from a prior/archived exploration. */
  const startExplorationFrom = (exp: SavedExploration) => {
    const coveredUnits = [
      ...(exp.crystallized_units ?? []).map((u) => u.text),
      ...exp.turns.flatMap((t) => t.added ?? []).map((u) => u.text),
    ].slice(-6);
    const lastTurn = exp.turns.at(-1);
    const summaryParts = [
      `Continuing from prior exploration "${exp.title}" (${exp.turns.length} turns).`,
      coveredUnits.length > 0 ? `Already covered:\n- ${coveredUnits.join("\n- ")}` : "",
      lastTurn?.coach ? `Where we left off: ${lastTurn.coach.slice(0, 320)}` : "",
    ].filter(Boolean);
    setState((s) => {
      s.explore = {
        beats: [],
        draft: "",
        citations: [
          {
            id: `from:${exp.id}:${Date.now()}`,
            text: summaryParts.join("\n"),
            comment: `Continue from ${exp.title}`,
          },
        ],
      };
      s.justCompletedId = null;
      s.stage = { kind: "explore" };
    });
    markDirty();
  };

  const addFrontier = (frontier: Frontier) => {
    setState((s) => {
      s.frontiers.push(frontier);
      s.justCompletedId = null;
      s.stage = { kind: "frontier", frontierId: frontier.id };
    });
    markDirty();
  };

  const promoteExploreToSaved = (exp: { id: string; title: string }, settledBeat: Beat) => {
    const now = Date.now();
    setState((s) => {
      const priorSettled = s.explore.beats.filter((b) => !b.pending);
      const beats = [...priorSettled, settledBeat];
      const key = `explore:${exp.id}`;
      const sess = emptyUnitSession();
      sess.beats = beats;
      // Preserve any parked composer draft/citations (e.g. when promotion was triggered by a deck branch click).
      sess.draft = s.explore.draft;
      sess.citations = [...s.explore.citations];
      s.sessions[key] = sess;
      s.explore = emptyExploreSession();
      const idx = s.explorations.findIndex((x) => x.id === exp.id);
      const record: SavedExploration = {
        id: exp.id,
        title: exp.title,
        turns: beats.map((b) => ({
          user: b.user,
          coach: b.coach,
          ...(b.question ? { question: b.question } : {}),
          ...(b.check ? { check: b.check } : {}),
          ...(b.checkContext ? { check_context: b.checkContext } : {}),
          ...(b.checks && b.checks.length > 0 ? { checks: b.checks } : {}),
          ...(b.branches && b.branches.length > 0 ? { branches: b.branches } : {}),
          ...(b.added ? { added: b.added } : {}),
        })),
        created_at: now,
        updated_at: now,
      };
      if (idx >= 0) s.explorations[idx] = record;
      else s.explorations.unshift(record);
      s.justCompletedId = null;
      s.stage = { kind: "exploration", explorationId: exp.id };
    });
    queueMicrotask(() => {
      if (!disposed) flushPersist();
    });
    markDirty();
  };

  /** Promotes a completed drill's post-pass follow-up thread into a full saved Exploration. */
  const promotePostFollowUpToExploration = (
    unitKey: string,
    exp: { id: string; title: string },
    promotedBeats: Beat[],
  ) => {
    const now = Date.now();
    setState((s) => {
      const key = `explore:${exp.id}`;
      const sess = emptyUnitSession();
      sess.beats = promotedBeats;
      s.sessions[key] = sess;
      const unitSess = s.sessions[unitKey];
      if (unitSess) {
        unitSess.postBeats = [];
        unitSess.postInput = "";
        unitSess.citations = [];
      }
      const record: SavedExploration = {
        id: exp.id,
        title: exp.title,
        turns: promotedBeats.map((b) => ({
          user: b.user,
          coach: b.coach,
          ...(b.question ? { question: b.question } : {}),
          ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
        })),
        created_at: now,
        updated_at: now,
      };
      const idx = s.explorations.findIndex((x) => x.id === exp.id);
      if (idx >= 0) s.explorations[idx] = record;
      else s.explorations.unshift(record);
      s.justCompletedId = null;
      s.stage = { kind: "exploration", explorationId: exp.id };
    });
    queueMicrotask(() => {
      if (!disposed) flushPersist();
    });
    markDirty();
  };

  const updateFrontierDemonstrated = (frontierId: string, demonstrated: number[]) => {
    setState((s) => {
      const f = s.frontiers.find((x) => x.id === frontierId);
      if (f) f.demonstrated_cruxes = demonstrated;
    });
  };

  const removeFrontierById = async (id: string) => {
    const prevFrontiers = snapshot(state.frontiers);
    const prevStage = snapshot(state.stage);
    const wasActive = prevStage.kind === "frontier" && prevStage.frontierId === id;

    setState((s) => {
      const idx = s.frontiers.findIndex((f) => f.id === id);
      if (idx >= 0) s.frontiers.splice(idx, 1);
      delete s.sessions[`briefing:${id}`];
      s.error = null;
      if (wasActive) {
        const nextDue = s.queue.find((u) => u.due);
        s.stage = nextDue ? { kind: "unit", unitId: nextDue.unit_id } : { kind: "explore" };
      }
    });
    markDirty();

    try {
      await deleteFrontier(id);
    } catch (e) {
      if (disposed) return;
      // Roll back on server failure so UI never silently diverges.
      setState((s) => {
        reconcile(prevFrontiers, "id")(s.frontiers);
        if (wasActive) s.stage = prevStage;
        s.error = e instanceof Error ? e.message : "Could not remove briefing.";
      });
      markDirty();
    }
  };

  const archiveExplorationById = async (id: string) => {
    const prevExplorations = snapshot(state.explorations);
    const prevArchived = snapshot(state.archivedExplorations);
    const prevStage = snapshot(state.stage);
    const wasActive = prevStage.kind === "exploration" && prevStage.explorationId === id;

    setState((s) => {
      const idx = s.explorations.findIndex((e) => e.id === id);
      if (idx >= 0) {
        const [moved] = s.explorations.splice(idx, 1);
        if (moved && !s.archivedExplorations.some((a) => a.id === moved.id)) {
          s.archivedExplorations.unshift(moved);
        }
      }
      s.error = null;
      if (wasActive) {
        const nextDue = s.queue.find((u) => u.due);
        s.stage = nextDue ? { kind: "unit", unitId: nextDue.unit_id } : { kind: "explore" };
      }
    });
    markDirty();

    try {
      await archiveExploration(id);
    } catch (e) {
      if (disposed) return;
      setState((s) => {
        reconcile(prevExplorations, "id")(s.explorations);
        reconcile(prevArchived, "id")(s.archivedExplorations);
        if (wasActive) s.stage = prevStage;
        s.error = e instanceof Error ? e.message : "Could not archive exploration.";
      });
      markDirty();
    }
  };

  const unarchiveExplorationById = async (id: string) => {
    const prevExplorations = snapshot(state.explorations);
    const prevArchived = snapshot(state.archivedExplorations);

    setState((s) => {
      const idx = s.archivedExplorations.findIndex((e) => e.id === id);
      if (idx >= 0) {
        const [restored] = s.archivedExplorations.splice(idx, 1);
        if (restored) {
          if (!s.explorations.some((e) => e.id === restored.id)) s.explorations.unshift(restored);
          const eKey = `explore:${restored.id}`;
          if (!sessionHasWork(s.sessions[eKey]) && restored.turns.length > 0) {
            const sess = emptyUnitSession();
            sess.beats = restored.turns.map((t) => ({
              user: t.user,
              coach: t.coach,
              ...(t.question ? { question: t.question } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }));
            s.sessions[eKey] = sess;
          }
        }
      }
      s.justCompletedId = null;
      s.stage = { kind: "exploration", explorationId: id };
      s.error = null;
    });
    markDirty();

    try {
      await unarchiveExploration(id);
    } catch (e) {
      if (disposed) return;
      setState((s) => {
        reconcile(prevExplorations, "id")(s.explorations);
        reconcile(prevArchived, "id")(s.archivedExplorations);
        s.error = e instanceof Error ? e.message : "Could not restore exploration.";
      });
      markDirty();
    }
  };

  const applySittingCompletion = (
    s: PracticeState,
    unitId: string,
    extraCreditedIds?: string[],
    attemptId?: string | null,
  ) => {
    const sess = s.sessions[unitId];
    const resolvedAttemptId = attemptId || sess?.attemptId || sess?.passedVerdict?.attempt_id || undefined;
    // Strictly once per attempt so a concurrent refreshQueue recovery and live HTTP response never double-count.
    if (resolvedAttemptId && sess?.completedAttemptId === resolvedAttemptId) {
      return;
    }
    if (sess && resolvedAttemptId) {
      sess.completedAttemptId = resolvedAttemptId;
    }
    s.justCompletedId = unitId;
    if (s.manualPracticeUnitId === unitId) s.manualPracticeUnitId = null;
    const verdict = s.sessions[unitId]?.passedVerdict ?? null;
    const grade = verdict?.grade ?? "good";
    const nextIn = verdict?.next_in_ms ?? null;
    const mcqOutcome = verdict?.mcq_result?.outcome ?? null;
    const isMcq = Boolean(mcqOutcome || s.sessions[unitId]?.rep?.modality === "mcq");
    const byId = new Map(s.queue.map((u) => [u.unit_id, u]));
    const inSitting = s.sittingIds.includes(unitId);
    const wasRetry = Boolean(s.sittingRetryIds[unitId]);
    const order = s.sittingOrder.length > 0 ? s.sittingOrder : s.sittingIds;
    const otherRemaining = order.filter((id) => {
      if (id === unitId || s.sittingCompletedIds[id]) return false;
      const q = byId.get(id);
      return Boolean(q && (q.due || s.sittingRetryIds[id]));
    }).length;

    if (inSitting) {
      s.sittingPracticedIds[unitId] = true;
      delete s.sittingRescheduledIds[unitId];
      if (!isMcq) {
        s.sittingDirectCompletions += 1;
      }
    }

    // Two-stage relearning: on a miss/reveal with >=2 other sitting cards left, queue AT MOST 1
    // cold retry at the tail of sittingOrder while keeping the unit's fixed tick slot in sittingIds.
    // For MCQ miss/reveal, also require 2 intervening direct completions before presenting the tail retry.
    if (grade === "again" && inSitting && !s.sittingRetriedIds[unitId] && otherRemaining >= 2) {
      s.sittingRetriedIds[unitId] = true;
      s.sittingRetryIds[unitId] = true;
      if (isMcq) {
        s.sittingRetryMinCompletions[unitId] = s.sittingDirectCompletions + 2;
      }
      delete s.sittingCompletedIds[unitId];
      s.sittingOutcomes[unitId] = "retry";
      s.sittingOrder = [...order.filter((id) => id !== unitId), unitId];
    } else {
      delete s.sittingRetryIds[unitId];
      delete s.sittingRetryMinCompletions[unitId];
      s.sittingCompletedIds[unitId] = true;
      if (inSitting) {
        const isAssistedMcq = mcqOutcome === "assisted_correct";
        s.sittingOutcomes[unitId] = grade === "again" || isAssistedMcq ? "missed" : "pass";
        if (wasRetry && grade !== "again" && !isMcq && !s.sittingReconstructed.some((r) => r.unitId === unitId)) {
          const label = byId.get(unitId)?.text || s.sessions[unitId]?.rep?.text || unitId;
          s.sittingReconstructed.push({ unitId, label });
        }
      }
    }

    const item = s.queue.find((u) => u.unit_id === unitId);
    if (item && (nextIn === null || nextIn > 0)) {
      item.due = false;
      if (nextIn !== null) item.next_in_ms = nextIn;
    }
    if (extraCreditedIds && extraCreditedIds.length > 0) {
      const creditedSet = new Set(extraCreditedIds);
      for (const cid of extraCreditedIds) {
        if (!cid || cid === unitId) continue;
        const extra = s.queue.find((u) => u.unit_id === cid);
        if (extra) extra.due = false;
        // Protect unstarted 2-beat arcs from being torn in half by downward DAG credit:
        // do not silently skip Beat 0 while its Beat 1 partner remains uncredited and unplayed.
        const cidArc = s.sittingPlannedArcs[cid];
        if (
          cidArc &&
          cidArc.beat_index === 0 &&
          cidArc.unit_ids.some((aid) => aid !== cid && !creditedSet.has(aid) && !s.sittingCompletedIds[aid])
        ) {
          continue;
        }
        // Only mark committed sitting slots that were actually rescheduled indirectly (never inflate count).
        if (s.sittingIds.includes(cid) && !s.sittingCompletedIds[cid] && !s.sittingPracticedIds[cid]) {
          delete s.sittingRetryIds[cid];
          delete s.sittingRetryMinCompletions[cid];
          s.sittingCompletedIds[cid] = true;
          s.sittingOutcomes[cid] = "rescheduled";
          s.sittingRescheduledIds[cid] = true;
        }
      }
    }
    // Bounded mid-sitting adaptation (order only; `sittingIds` membership and hairline ticks stay frozen):
    // After a miss, if an unstarted pending slot in `sittingOrder` is a direct `rests_on` prerequisite
    // of the missed unit, pull it forward to the front of remaining unstarted slots (keeping any
    // unstarted planned arc contiguous rather than tearing Beat 0 out of Beat 1).
    if (grade === "again" && inSitting) {
      const missedPrereqs = new Set(byId.get(unitId)?.rests_on ?? []);
      if (missedPrereqs.size > 0) {
        const curOrder = s.sittingOrder.length > 0 ? s.sittingOrder : s.sittingIds;
        const isPendingUnstarted = (id: string) =>
          id !== unitId &&
          !s.sittingCompletedIds[id] &&
          !s.sittingPracticedIds[id] &&
          !s.sittingRetryIds[id];
        const pullIds: string[] = [];
        const pullSet = new Set<string>();
        for (const id of curOrder) {
          if (pullSet.has(id) || !missedPrereqs.has(id) || !isPendingUnstarted(id)) continue;
          const arcMeta = s.sittingPlannedArcs[id];
          if (arcMeta && arcMeta.unit_ids.every((aid) => isPendingUnstarted(aid) && curOrder.includes(aid))) {
            for (const aid of arcMeta.unit_ids) {
              if (!pullSet.has(aid)) {
                pullSet.add(aid);
                pullIds.push(aid);
              }
            }
          } else {
            pullSet.add(id);
            pullIds.push(id);
          }
        }
        if (pullIds.length > 0) {
          s.sittingOrder = [...pullIds, ...curOrder.filter((id) => !pullSet.has(id))];
        }
      }
    }

    // Track recently practiced sitting units across sittings so the server coverage planner rotates fairly.
    if (inSitting) {
      s.recentSittingUnitIds = [unitId, ...s.recentSittingUnitIds.filter((id) => id !== unitId)].slice(0, 16);
    }

    pruneUnseparatedRetries(s);
  };

  const markUnitCompleted = (unitId: string, extraCreditedIds?: string[]) => {
    if (celebrateTimer) clearTimeout(celebrateTimer);
    setState((s) => {
      s.celebratingId = unitId;
      applySittingCompletion(s, unitId, extraCreditedIds);
    });
    markDirty();
    celebrateTimer = setTimeout(() => {
      celebrateTimer = null;
      if (disposed) return;
      setState((s) => {
        if (s.celebratingId === unitId) s.celebratingId = null;
      });
    }, 650);
    // Refresh recall stats in-place via reconcile without shuffling order.
    void refreshQueue({ preserveOrder: true });
  };

  /** Applies a pure learner timing preference and supersedes any automatic end-of-sitting retry. */
  const syncDueOverride = (unitId: string, delayMs: number) => {
    setState((s) => {
      delete s.sittingRetryIds[unitId];
      delete s.sittingRetryMinCompletions[unitId];
      s.sittingCompletedIds[unitId] = true;
      if (s.sittingIds.includes(unitId) && s.sittingOutcomes[unitId] === "retry") {
        s.sittingOutcomes[unitId] = "missed";
      }
      const item = s.queue.find((u) => u.unit_id === unitId);
      if (item) {
        item.next_in_ms = delayMs;
        item.due = delayMs <= 0;
      }
      pruneUnseparatedRetries(s);
    });
    markDirty();
  };

  const practiceUnitAgain = (unitId: string) => {
    const prev = state.sessions[unitId];
    if (prev?.attemptId && !prev.passedVerdict?.ok) {
      void abandonDrillAttempt(prev.attemptId).catch(() => {});
    }
    setState((s) => {
      if (s.justCompletedId === unitId) s.justCompletedId = null;
      // Manual practice of a Done card never enlarges or mutates a committed sitting and never issues MCQ.
      if (!s.sittingIds.includes(unitId)) {
        delete s.sittingCompletedIds[unitId];
        delete s.sittingRetryIds[unitId];
        delete s.sittingRetryMinCompletions[unitId];
      }
      delete s.sessions[unitId];
      s.manualPracticeUnitId = unitId;
      s.stage = { kind: "unit", unitId };
    });
    setReloadNonce((n) => n + 1);
    markDirty();
  };

  const advanceFromUnit = (fromUnitId: string | null) => {
    const snap = snapshot(state);
    const byId = new Map(snap.queue.map((u) => [u.unit_id, u]));
    const order = snap.sittingOrder.length > 0 ? snap.sittingOrder : snap.sittingIds;
    let nextDue: QueueUnit | undefined;
    if (order.length > 0) {
      for (const id of order) {
        if (id === fromUnitId || snap.sittingCompletedIds[id]) continue;
        const minComp = snap.sittingRetryMinCompletions[id];
        if (minComp !== undefined && snap.sittingDirectCompletions < minComp) continue;
        const u = byId.get(id);
        if (u && (u.due || snap.sittingRetryIds[id])) {
          nextDue = u;
          break;
        }
      }
    } else {
      nextDue = snap.queue.find(
        (u) => u.due && u.unit_id !== fromUnitId && !snap.sittingCompletedIds[u.unit_id],
      );
    }
    const hadSittingProgress =
      Object.keys(snap.sittingCompletedIds).length > 0 || Object.keys(snap.sittingRetryIds).length > 0;
    setState((s) => {
      if (fromUnitId) {
        const curItem = s.queue.find((u) => u.unit_id === fromUnitId);
        // Clear session + cached prompt on exit when scheduled for a fresh end-of-sitting retry
        // or when a card's cooldown already elapsed while lingering.
        if (s.sittingRetryIds[fromUnitId] || (curItem?.due && s.sessions[fromUnitId]?.passedVerdict?.ok)) {
          delete s.sessions[fromUnitId];
          if (s.sittingRetryIds[fromUnitId]) delete s.promptMap[fromUnitId];
        }
      }
      if (nextDue && s.sittingRetryIds[nextDue.unit_id] && s.sessions[nextDue.unit_id]?.passedVerdict?.ok) {
        // Ensure a tail retry always opens fresh even if the learner left its first attempt via a warm-up tab switch.
        delete s.sessions[nextDue.unit_id];
        delete s.promptMap[nextDue.unit_id];
      }
      pruneUnseparatedRetries(s);
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.stage = nextDue
        ? { kind: "unit", unitId: nextDue.unit_id }
        : hadSittingProgress
          ? { kind: "sitting-done" }
          : { kind: "explore" };
    });
    markDirty();
  };

  const pickInterleavedBatch = (dueQueue: QueueUnit[], cap: number): string[] => {
    const pool = [...dueQueue];
    const picked: QueueUnit[] = [];
    let prevTopic = "";
    const normTopic = (u: QueueUnit) => (u.topic ?? "").trim().toLowerCase();
    while (picked.length < cap && pool.length > 0) {
      let idx = 0;
      if (prevTopic && prevTopic !== "general") {
        const limit = Math.min(pool.length, 10);
        for (let i = 0; i < limit; i++) {
          const cand = pool[i]!;
          if (cand.reviews > 0 && normTopic(cand) !== prevTopic) {
            idx = i;
            break;
          }
        }
      }
      const [chosen] = pool.splice(idx, 1);
      picked.push(chosen!);
      prevTopic = normTopic(chosen!);
    }
    return picked.map((u) => u.unit_id);
  };

  const startNextSitting = (limit = SITTING_LIMIT) => {
    const cap = Math.max(1, Math.min(SITTING_LIMIT, Math.round(limit)));
    const snap = snapshot(state);
    const dueById = new Map(snap.queue.filter((u) => u.due).map((u) => [u.unit_id, u]));
    // Prefer the unified server sitting plan when its slots are due and not already finished in the just-ended sitting;
    // backfill from remaining uncompleted due queue up to `cap` so a partially stale cached plan never locks a short sitting.
    const plannedFresh = snap.serverPlannedSitting
      .filter((slot) => dueById.has(slot.unit_id) && !snap.sittingCompletedIds[slot.unit_id])
      .slice(0, cap);
    let fallbackBatch: string[];
    const nextPlannedRoles: Record<string, "standalone" | "preliminary" | "none"> = {};
    const nextPlannedFormats: Record<string, RepModality> = {};
    let nextPlannedArcs: Record<string, SittingArcSlotMeta> = {};
    if (plannedFresh.length > 0) {
      fallbackBatch = plannedFresh.map((slot) => slot.unit_id);
      for (const slot of plannedFresh) {
        nextPlannedRoles[slot.unit_id] = slot.planned_role;
        nextPlannedFormats[slot.unit_id] = slot.modality;
      }
      nextPlannedArcs = extractArcMapFromSlots(plannedFresh);
      if (fallbackBatch.length < cap) {
        const already = new Set(fallbackBatch);
        const remainingDue = snap.queue.filter(
          (u) => u.due && !snap.sittingCompletedIds[u.unit_id] && !already.has(u.unit_id),
        );
        const extra = pickInterleavedBatch(remainingDue, cap - fallbackBatch.length);
        for (const id of extra) {
          nextPlannedRoles[id] = "none";
          nextPlannedFormats[id] = "direct";
        }
        fallbackBatch = [...fallbackBatch, ...extra];
      }
    } else {
      const dueRemaining = snap.queue.filter((u) => u.due && !snap.sittingCompletedIds[u.unit_id]);
      const nextBatch = pickInterleavedBatch(dueRemaining, cap);
      fallbackBatch =
        nextBatch.length > 0 ? nextBatch : pickInterleavedBatch(snap.queue.filter((u) => u.due), cap);
    }
    setState((s) => {
      s.justCompletedId = null;
      s.manualPracticeUnitId = null;
      s.sittingId = fallbackBatch.length > 0 ? uuidv7() : null;
      s.sittingCompletedIds = {};
      s.sittingRetriedIds = {};
      s.sittingRetryIds = {};
      s.sittingRetryMinCompletions = {};
      s.sittingDirectCompletions = 0;
      s.sittingOutcomes = {};
      s.sittingPracticedIds = {};
      s.sittingRescheduledIds = {};
      s.sittingReconstructed = [];
      s.sittingPlannedRoles = nextPlannedRoles;
      s.sittingPlannedFormats = nextPlannedFormats;
      s.sittingPlannedArcs = nextPlannedArcs;
      s.sittingIds = fallbackBatch;
      s.sittingOrder = [...fallbackBatch];
      s.stage = fallbackBatch[0] ? { kind: "unit", unitId: fallbackBatch[0] } : { kind: "explore" };
    });
    markDirty();
    if (fallbackBatch.length > 0) {
      void refreshQueue({ preserveOrder: true });
    }
  };

  const startTopicSitting = (topic: string, limit = SITTING_LIMIT) => {
    const cleanTopic = topic.trim().toLowerCase();
    if (!cleanTopic) return;
    settleActiveExploration();
    const cap = Math.max(1, Math.min(SITTING_LIMIT, Math.round(limit)));
    const snap = snapshot(state);
    const matchesTopic = (u: QueueUnit) => {
      const normalized = (u.topic ?? "").trim().toLowerCase();
      return cleanTopic === "general" ? normalized === "" || normalized === "general" : normalized === cleanTopic;
    };
    const dueTopic = snap.queue.filter((u) => matchesTopic(u) && u.due).slice(0, cap);
    if (dueTopic.length > 0) {
      const batch = dueTopic.map((u) => u.unit_id);
      setState((s) => {
        s.justCompletedId = null;
        s.manualPracticeUnitId = null;
        s.sittingId = uuidv7();
        s.sittingCompletedIds = {};
        s.sittingRetriedIds = {};
        s.sittingRetryIds = {};
        s.sittingRetryMinCompletions = {};
        s.sittingDirectCompletions = 0;
        s.sittingOutcomes = {};
        s.sittingPracticedIds = {};
        s.sittingRescheduledIds = {};
        s.sittingReconstructed = [];
        s.sittingPlannedRoles = {};
        s.sittingPlannedFormats = {};
        s.sittingPlannedArcs = {};
        s.sittingIds = batch;
        s.sittingOrder = [...batch];
        s.stage = { kind: "unit", unitId: batch[0]! };
      });
      markDirty();
      return;
    }
    const anyTopic = snap.queue.find(matchesTopic);
    if (anyTopic) {
      practiceUnitAgain(anyTopic.unit_id);
    }
  };

  const undoAddedUnit = async (unitId: string) => {
    if (state.removedUnits[unitId]) return;
    setState((s) => {
      s.removedUnits[unitId] = true;
      s.error = null;
    });
    markDirty();
    try {
      await removeUnit(unitId);
      if (disposed) return;
      void refreshQueue({ preserveOrder: true });
    } catch (e) {
      if (disposed) return;
      setState((s) => {
        delete s.removedUnits[unitId];
        s.error = e instanceof Error ? e.message : "Could not remove unit.";
      });
      markDirty();
    }
  };

  const updateUnitSession = (key: string, fn: (draft: UnitSession) => void) => {
    const prevBeats = state.sessions[key]?.beats.length ?? 0;
    const prevPost = state.sessions[key]?.postBeats.length ?? 0;
    setState((s) => {
      if (!s.sessions[key]) s.sessions[key] = emptyUnitSession();
      fn(s.sessions[key]!);
    });
    // Flush immediately on beat commits (rare, high-value); debounce rapid draft typing.
    queueMicrotask(() => {
      if (disposed) return;
      const cur = state.sessions[key];
      if (!cur || cur.beats.length !== prevBeats || cur.postBeats.length !== prevPost || cur.passedVerdict) {
        flushPersist();
      }
    });
    markDirty();
  };

  const updateExplore = (fn: (draft: ExploreSession) => void) => {
    const prevBeats = state.explore.beats.length;
    setState((s) => {
      fn(s.explore);
    });
    queueMicrotask(() => {
      if (disposed) return;
      if (state.explore.beats.length !== prevBeats) flushPersist();
    });
    markDirty();
  };

  const resetExplore = () => {
    setState((s) => {
      s.explore = emptyExploreSession();
    });
    markDirty();
  };

  const refreshQueue = async (opts: { selectInitial?: boolean; preserveOrder?: boolean } = {}) => {
    if (opts.selectInitial) pendingSelectInitial = true;
    queueAbort?.abort();
    const ctrl = new AbortController();
    queueAbort = ctrl;
    const seq = ++queueSeq;

    try {
      const snapNow = snapshot(state);
      const committedIds = snapNow.sittingIds;
      const isCompactViewport =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia(COMPACT_VIEWPORT_QUERY).matches;
      const firstArc = Object.values(snapNow.sittingPlannedArcs)[0];
      const res = await fetchDrillQueue(ctrl.signal, committedIds, {
        recentIds: snapNow.recentSittingUnitIds,
        compact: isCompactViewport,
        ...(committedIds.length > 0 && Object.keys(snapNow.sittingPlannedFormats).length > 0
          ? { plannedFormats: snapNow.sittingPlannedFormats }
          : {}),
        ...(committedIds.length > 0 && firstArc
          ? { arcId: firstArc.arc_id, arcTitle: firstArc.title, arcUnitIds: firstArc.unit_ids }
          : {}),
      });
      if (disposed || seq !== queueSeq || ctrl.signal.aborted) return;
      const shouldSelectInitial = Boolean(opts.selectInitial) || pendingSelectInitial;
      pendingSelectInitial = false;

      const curSnap = snapshot(state);
      const hasCompleteIds = Array.isArray(res.active_ids) || res.total_units <= res.items.length;
      const validIds = new Set(res.active_ids ?? res.items.map((u) => u.unit_id));

      // Keep the sitting order stable when requested, while still updating every item's live RWKV fields.
      let orderedItems: QueueUnit[];
      if (opts.preserveOrder && curSnap.queue.length > 0) {
        const freshById = new Map(res.items.map((u) => [u.unit_id, u]));
        const existing = curSnap.queue
          .filter((old) => freshById.has(old.unit_id))
          .map((old) => freshById.get(old.unit_id)!);
        const existingIds = new Set(existing.map((u) => u.unit_id));
        const added = res.items.filter((u) => !existingIds.has(u.unit_id));
        orderedItems = [...existing, ...added];
      } else {
        orderedItems = res.items;
      }

      let missingPrompts = false;
      for (const u of orderedItems) {
        if (!u.prompt && !curSnap.promptMap[u.unit_id]) missingPrompts = true;
      }

      const itemsById = new Map(orderedItems.map((u) => [u.unit_id, u]));
      let clearedStale = false;
      setState((s) => {
        reconcile(orderedItems, "unit_id")(s.queue);
        s.queueLoaded = true;
        if (typeof res.total_due === "number") {
          s.serverTotalDue = res.total_due;
          s.serverEarliestNextMs =
            res.total_due === 0 && typeof res.earliest_next_in_ms === "number" && res.earliest_next_in_ms > 0
              ? res.earliest_next_in_ms
              : null;
        }

        if (Array.isArray(res.planned_sitting)) {
          s.serverPlannedSitting = res.planned_sitting;
        }

        // Freeze committed sitting membership: lock ONCE when no sitting is active; NEVER top up an
        // existing sitting on refresh/discovery. Deleted/merged members close their original slot neutrally.
        if (s.sittingIds.length === 0) {
          const initialSitting: string[] = [];
          const plannedRoles: Record<string, "standalone" | "preliminary" | "none"> = {};
          const plannedFormats: Record<string, RepModality> = {};
          const plannedSlotsUsed: PlannedSittingSlot[] = [];
          const serverPlan = Array.isArray(res.planned_sitting) ? res.planned_sitting : [];
          if (serverPlan.length > 0) {
            for (const slot of serverPlan) {
              if (initialSitting.length >= SITTING_LIMIT) break;
              const qItem = itemsById.get(slot.unit_id);
              if (qItem?.due && !s.sittingCompletedIds[slot.unit_id]) {
                initialSitting.push(slot.unit_id);
                plannedRoles[slot.unit_id] = slot.planned_role;
                plannedFormats[slot.unit_id] = slot.modality;
                plannedSlotsUsed.push(slot);
              }
            }
          }
          if (initialSitting.length === 0) {
            for (const u of orderedItems) {
              if (initialSitting.length >= SITTING_LIMIT) break;
              if (u.due && !s.sittingCompletedIds[u.unit_id]) {
                initialSitting.push(u.unit_id);
              }
            }
          }
          if (initialSitting.length > 0) {
            const plannedArcs = extractArcMapFromSlots(plannedSlotsUsed);
            s.sittingId = uuidv7();
            s.sittingIds = initialSitting;
            s.sittingOrder = [...initialSitting];
            s.sittingPlannedRoles = plannedRoles;
            s.sittingPlannedFormats = plannedFormats;
            s.sittingPlannedArcs = plannedArcs;
            s.sittingDirectCompletions = 0;
            s.sittingRetryMinCompletions = {};
            clearedStale = true;
          }
        } else {
          if (s.sittingOrder.length === 0) {
            s.sittingOrder = [...s.sittingIds];
          }
          if (hasCompleteIds) {
            for (const id of s.sittingIds) {
              if (!validIds.has(id) && !s.sittingCompletedIds[id]) {
                delete s.sittingRetryIds[id];
                delete s.sittingRetryMinCompletions[id];
                s.sittingCompletedIds[id] = true;
                if (!s.sittingOutcomes[id]) s.sittingOutcomes[id] = "removed";
                clearedStale = true;
              }
            }
            pruneUnseparatedRetries(s);
          }
        }

        // Sync newly warmed prompts into the per-unit keyed promptMap.
        for (const u of orderedItems) {
          if (u.prompt && !s.promptMap[u.unit_id]) {
            s.promptMap[u.unit_id] = u.prompt;
          }
          // When RWKV says a unit is due again (and not completed in the current sitting),
          // clear any stale passedVerdict from an earlier sitting — even if it had post-rep
          // chat (which is safely persisted server-side) — unless the learner has a pending
          // post-rep request or unsent draft right now.
          const isViewingUnit = s.stage.kind === "unit" && s.stage.unitId === u.unit_id;
          const existingSess = s.sessions[u.unit_id];
          const hasActivePostWork = Boolean(
            existingSess &&
              (existingSess.postBeats.some((b) => b.pending) || existingSess.postInput.trim().length > 0),
          );
          const inCurrentSittingUnfinished =
            s.sittingIds.includes(u.unit_id) && !s.sittingCompletedIds[u.unit_id];
          if (
            u.due &&
            u.unit_id !== s.justCompletedId &&
            existingSess?.passedVerdict?.ok &&
            !hasActivePostWork &&
            (!isViewingUnit || inCurrentSittingUnfinished)
          ) {
            delete s.sessions[u.unit_id];
            clearedStale = true;
          }
        }

        // Cross-device resume: hydrate unfinished server attempts (including untouched server-issued production, MCQ, and Stage 2 attempts) into empty local unit sessions.
        for (const a of res.active_attempts ?? []) {
          if (!sessionHasWork(s.sessions[a.unit_id])) {
            const q = itemsById.get(a.unit_id);
            const restored = emptyUnitSession(
              {
                unit_id: a.unit_id,
                ...(a.exercise_id ? { exercise_id: a.exercise_id } : {}),
                text: q?.text ?? a.prompt,
                kind: q?.kind ?? "move",
                topic: q?.topic ?? null,
                depth: a.depth,
                prompt: a.prompt,
                ...(a.prompt_setup ? { prompt_setup: a.prompt_setup } : {}),
                ...(a.prompt_requests ? { prompt_requests: a.prompt_requests } : {}),
                ...(a.deliverable ? { deliverable: a.deliverable } : {}),
                ...(a.artifact ? { artifact: a.artifact } : {}),
                ...(a.arc ? { arc: a.arc } : {}),
                ...(a.modality ? { modality: a.modality } : {}),
                ...(a.starter ? { starter: a.starter } : {}),
                ...(a.bundled_unit_ids && a.bundled_unit_ids.length > 0 ? { bundled_unit_ids: a.bundled_unit_ids } : {}),
                ...(a.bundled_units && a.bundled_units.length > 0 ? { bundled_units: a.bundled_units } : {}),
                attempt_id: a.attempt_id,
                ...(typeof a.revision === "number" ? { revision: a.revision } : {}),
                ...(a.mcq ? { mcq: a.mcq } : {}),
                ...(a.gate_summary ? { gate_summary: a.gate_summary } : {}),
                rests_on: [],
                p_imm: q?.p_imm ?? 0,
                reviews: q?.reviews ?? 0,
                prev_latency_ms: null,
                first_latency_ms: null,
              },
              res.scheduler,
            );
            restored.attemptId = a.attempt_id;
            if (typeof a.revision === "number") restored.revision = a.revision;
            if (typeof a.active_ms === "number" && a.active_ms > 0) restored.activeMs = a.active_ms;
            restored.beats = a.turns.map((t) => ({
              user: t.user,
              ...(t.kind ? { kind: t.kind } : {}),
              coach: t.coach,
              ...(t.failed ? { failed: true } : {}),
              ...(t.annotations && t.annotations.length > 0 ? { annotations: t.annotations } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }));
            s.sessions[a.unit_id] = restored;
            if (a.prompt && !s.promptMap[a.unit_id]) s.promptMap[a.unit_id] = a.prompt;
            clearedStale = true;
          } else {
            const localSess = s.sessions[a.unit_id];
            if (localSess && localSess.attemptId === a.attempt_id && !localSess.beats.some((b) => b.pending)) {
              const settledLocalCount = localSess.beats.filter((b) => !b.pending && !b.failed).length;
              const settledServerCount = a.turns.filter((t) => !t.failed).length;
              const serverRev = typeof a.revision === "number" ? a.revision : 0;
              const serverHasMore = settledServerCount > settledLocalCount;
              const serverNewer = serverRev > (localSess.revision ?? 0) && settledServerCount >= settledLocalCount;
              if (serverHasMore || serverNewer) {
                // Keep any trailing local retryable beat (unsent / failed with turnId) that wasn't committed on the server.
                const trailingFailed: Beat[] = [];
                for (let k = localSess.beats.length - 1; k >= 0; k--) {
                  const lb = localSess.beats[k]!;
                  if (!lb.failed) break;
                  if (lb.turnId) trailingFailed.unshift(lb);
                }
                const serverBeats: Beat[] = a.turns.map((t) => ({
                  ...(t.id ? { serverTurnId: t.id } : {}),
                  user: t.user,
                  ...(t.kind ? { kind: t.kind } : {}),
                  coach: t.coach,
                  ...(t.failed ? { failed: true } : {}),
                  ...(t.annotations && t.annotations.length > 0 ? { annotations: t.annotations } : {}),
                  ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
                }));
                // Only drop a local failed retry if its exact turnId was committed on the server (never by bare text!).
                const committedServerTurnIds = new Set(a.turns.map((t) => t.id).filter((id): id is string => Boolean(id)));
                const keptTrailing = trailingFailed.filter((lb) => !lb.turnId || !committedServerTurnIds.has(lb.turnId));
                localSess.beats = [...serverBeats, ...keptTrailing];
                if (typeof a.revision === "number") localSess.revision = a.revision;
                if (typeof a.active_ms === "number" && a.active_ms > (localSess.activeMs ?? 0)) localSess.activeMs = a.active_ms;
                clearedStale = true;
              }
            }
          }
        }

        // Cross-device post-rep sync: reconcile recent completed attempts by exact attempt_id
        // (never overwriting a newer active attempt on the same unit or any pending local beat).
        for (const ra of res.recent_attempts ?? []) {
          if (ra.status !== "passed") continue;
          const q = itemsById.get(ra.unit_id);
          const localSess = s.sessions[ra.unit_id];
          const prevPostPool = localSess ? snapshot(localSess.postBeats) : [];
          const usedPostIndices = new Set<number>();
          const findMatchingLocalPost = (t: (typeof ra.post_turns)[number], coachText: string, idx?: number): Beat | undefined => {
            if (prevPostPool.length === 0) return undefined;
            const srvSig = checkDeckSignature(t);
            const deckCompatible = (b: Beat): boolean => {
              const bSig = checkDeckSignature(b);
              return bSig === srvSig || (bSig === "" && !b.checkResult && !b.checkResults);
            };
            if (t.id) {
              const byId = prevPostPool.findIndex((b, bi) => !usedPostIndices.has(bi) && b.serverTurnId === t.id);
              if (byId >= 0) {
                usedPostIndices.add(byId);
                const candidate = prevPostPool[byId]!;
                return deckCompatible(candidate) ? candidate : undefined;
              }
            }
            const matches = (b: Beat | undefined): boolean => {
              if (!b || b.user !== t.user || b.coach !== coachText) return false;
              if (t.id && b.serverTurnId && b.serverTurnId !== t.id) return false;
              return deckCompatible(b);
            };
            if (typeof idx === "number" && !usedPostIndices.has(idx) && matches(prevPostPool[idx])) {
              usedPostIndices.add(idx);
              return prevPostPool[idx];
            }
            const byContent = prevPostPool.findIndex((b, bi) => !usedPostIndices.has(bi) && matches(b));
            if (byContent >= 0) {
              usedPostIndices.add(byContent);
              return prevPostPool[byContent];
            }
            return undefined;
          };
          const toPostBeat = (t: (typeof ra.post_turns)[number], idx?: number): Beat => {
            const fix = t.rep_fix_applied;
            const coachText =
              fix && fix.changes.length > 0
                ? `${t.coach}\n\n**Applied:** ${fix.changes.join(" · ")}`
                : t.coach;
            const prevLocal = findMatchingLocalPost(t, coachText, idx);
            return {
              ...(t.id ? { serverTurnId: t.id } : {}),
              user: t.user,
              coach: coachText,
              ...(t.question ? { question: t.question } : {}),
              ...(t.check ? { check: t.check } : {}),
              ...(t.check_context ? { checkContext: t.check_context } : {}),
              ...(t.checks && t.checks.length > 0 ? { checks: t.checks } : {}),
              ...(t.branches && t.branches.length > 0 ? { branches: t.branches } : {}),
              ...(prevLocal?.checkResult ? { checkResult: prevLocal.checkResult, checkResultSent: prevLocal.checkResultSent } : {}),
              ...(prevLocal?.checkResults ? { checkResults: prevLocal.checkResults } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
              ...(t.failed ? { failed: true } : {}),
            };
          };

          if (localSess && localSess.attemptId === ra.attempt_id) {
            const hasPendingPost = localSess.postBeats.some((b) => b.pending);
            const settledLocalPostCount = localSess.postBeats.filter((b) => !b.pending && !b.failed).length;
            const serverHasMorePost = ra.post_turns.length > settledLocalPostCount;
            const serverNewerRev = ra.revision > (localSess.revision ?? 0);
            if (!hasPendingPost && (serverHasMorePost || (serverNewerRev && ra.post_turns.length >= settledLocalPostCount))) {
              if (ra.post_turns.length > 0) {
                // Merge in-place ONLY when serverTurnId, prose, and check deck signature all match so Solid <For>
                // keeps Beat identity without ever retaining stale check prompts/selections from a different turn.
                for (let i = 0; i < ra.post_turns.length; i++) {
                  const next = toPostBeat(ra.post_turns[i]!, i);
                  const cur = localSess.postBeats[i];
                  const curSig = cur ? checkDeckSignature(cur) : "";
                  const nextSig = checkDeckSignature(next);
                  const sameServerId = !next.serverTurnId || !cur?.serverTurnId || cur.serverTurnId === next.serverTurnId;
                  const sameChecks = curSig === nextSig || (curSig === "" && !cur?.checkResult && !cur?.checkResults);
                  if (cur && !cur.pending && sameServerId && cur.user === next.user && cur.coach === next.coach && sameChecks) {
                    if (next.serverTurnId && !cur.serverTurnId) cur.serverTurnId = next.serverTurnId;
                    if (next.question && !cur.question) cur.question = next.question;
                    if (next.check && !cur.check) cur.check = next.check;
                    if (next.checkContext && !cur.checkContext) cur.checkContext = next.checkContext;
                    if (next.checks && next.checks.length > 0 && !(cur.checks && cur.checks.length > 0)) cur.checks = next.checks;
                    if (next.branches && next.branches.length > 0 && !(cur.branches && cur.branches.length > 0)) cur.branches = next.branches;
                    if (next.added && next.added.length > (cur.added?.length ?? 0)) cur.added = next.added;
                    if (next.failed && !cur.failed) cur.failed = true;
                  } else if (i < localSess.postBeats.length) {
                    localSess.postBeats[i] = next;
                  } else {
                    localSess.postBeats.push(next);
                  }
                }
                if (localSess.postBeats.length > ra.post_turns.length) {
                  localSess.postBeats.splice(ra.post_turns.length);
                }
              }
              localSess.revision = ra.revision;
              if (ra.promoted_exploration_id) localSess.promotedExplorationId = ra.promoted_exploration_id;
              if (!localSess.passedVerdict && ra.result) {
                if (!localSess.beats.some((b) => b.pending) && ra.turns.length > 0) {
                  localSess.beats = ra.turns.map((t) => ({
                    user: t.user,
                    ...(t.kind ? { kind: t.kind } : {}),
                    coach: t.coach,
                    ...(t.failed ? { failed: true } : {}),
                    ...(t.annotations && t.annotations.length > 0 ? { annotations: t.annotations } : {}),
                    ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
                  }));
                }
                localSess.passedVerdict = ra.result;
                applySittingCompletion(s, ra.unit_id, ra.result.credited_unit_ids, ra.attempt_id);
              }
              clearedStale = true;
            }
          } else if (
            !sessionHasWork(localSess) &&
            ra.post_turns.length > 0 &&
            q &&
            !q.due &&
            !(s.sittingIds.includes(ra.unit_id) && !s.sittingCompletedIds[ra.unit_id]) &&
            Date.now() - ra.updated_at < 2 * 3_600_000
          ) {
            const restored = emptyUnitSession(
              {
                unit_id: ra.unit_id,
                text: q?.text ?? ra.prompt,
                kind: q?.kind ?? "move",
                topic: q?.topic ?? null,
                depth: ra.depth,
                prompt: ra.prompt,
                attempt_id: ra.attempt_id,
                rests_on: [],
                p_imm: q?.p_imm ?? 0,
                reviews: q?.reviews ?? 0,
                prev_latency_ms: null,
                first_latency_ms: null,
              },
              res.scheduler,
            );
            restored.attemptId = ra.attempt_id;
            restored.revision = ra.revision;
            restored.promotedExplorationId = ra.promoted_exploration_id;
            restored.passedVerdict = ra.result;
            restored.beats = ra.turns.map((t) => ({
              user: t.user,
              ...(t.kind ? { kind: t.kind } : {}),
              coach: t.coach,
              ...(t.failed ? { failed: true } : {}),
              ...(t.annotations && t.annotations.length > 0 ? { annotations: t.annotations } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }));
            restored.postBeats = ra.post_turns.map(toPostBeat);
            s.sessions[ra.unit_id] = restored;
            if (ra.prompt && !s.promptMap[ra.unit_id]) s.promptMap[ra.unit_id] = ra.prompt;
            clearedStale = true;
          }
        }

        // Prune sessions ONLY for truly retired/deleted units (keep briefing:* and explore:* sessions).
        if (hasCompleteIds) {
          for (const key of Object.keys(s.sessions)) {
            if (!key.startsWith("briefing:") && !key.startsWith("explore:") && !validIds.has(key)) {
              delete s.sessions[key];
              clearedStale = true;
            }
          }
        }

        if (hasCompleteIds && s.justCompletedId && !validIds.has(s.justCompletedId)) {
          s.justCompletedId = null;
        }

        // Initial landing selection on boot:
        if (shouldSelectInitial) {
          const st = s.stage;
          const activeOrder = s.sittingOrder.length > 0 ? s.sittingOrder : s.sittingIds;
          const firstSittingDue = activeOrder
            .filter((id) => !s.sittingCompletedIds[id])
            .map((id) => itemsById.get(id))
            .find((u): u is QueueUnit => Boolean(u && (u.due || s.sittingRetryIds[u.unit_id])));
          const firstDue = firstSittingDue ?? orderedItems.find((u) => u.due && !s.sittingCompletedIds[u.unit_id]);
          if (st.kind === "frontier" || st.kind === "exploration" || st.kind === "sitting-done") {
            // Stay on briefing, saved exploration, or persisted Done-for-now receipt across reload.
          } else if (st.kind === "unit" && validIds.has(st.unitId)) {
            const curUnit = itemsById.get(st.unitId);
            // If the saved unit is no longer due and has no active work, jump to the first due recall if any.
            if (curUnit && !curUnit.due && !s.sittingRetryIds[st.unitId] && !sessionHasWork(s.sessions[st.unitId]) && firstDue) {
              s.stage = { kind: "unit", unitId: firstDue.unit_id };
              clearedStale = true;
            }
          } else if (firstDue && !(st.kind === "explore" && exploreHasWork(s.explore))) {
            s.stage = { kind: "unit", unitId: firstDue.unit_id };
            clearedStale = true;
          } else {
            s.stage = { kind: "explore" };
          }
        }
      });

      if (clearedStale) markDirty();

      if (missingPrompts && !warmTimer && warmRetries < 3) {
        warmRetries += 1;
        warmTimer = setTimeout(() => {
          warmTimer = null;
          if (!disposed) void refreshQueue({ preserveOrder: true });
        }, 2500);
      } else if (!missingPrompts) {
        warmRetries = 0;
      }
    } catch {
      /* ignore abort / transient fetch errors */
    }
  };

  const refreshFrontiers = async () => {
    frontierAbort?.abort();
    const ctrl = new AbortController();
    frontierAbort = ctrl;
    const seq = ++frontierSeq;

    try {
      const res = await fetchFrontiers(ctrl.signal);
      if (disposed || seq !== frontierSeq || ctrl.signal.aborted) return;

      let stageChanged = false;
      setState((s) => {
        reconcile(res.frontiers, "id")(s.frontiers);
        // Cross-device resume for briefing turns stored in SQLite.
        for (const f of res.frontiers) {
          const bKey = `briefing:${f.id}`;
          if (f.turns && f.turns.length > 0 && !sessionHasWork(s.sessions[bKey])) {
            const restored = emptyUnitSession();
            restored.beats = f.turns.map((t) => ({
              user: t.user,
              coach: t.coach,
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }));
            s.sessions[bKey] = restored;
            stageChanged = true;
          }
        }
        if (s.stage.kind === "frontier") {
          const fid = s.stage.frontierId;
          if (!res.frontiers.some((f) => f.id === fid)) {
            const nextDue = s.queue.find((u) => u.due);
            s.stage = nextDue ? { kind: "unit", unitId: nextDue.unit_id } : { kind: "explore" };
            stageChanged = true;
          }
        }
      });
      if (stageChanged) markDirty();
    } catch {
      /* ignore abort / transient fetch errors */
    }
  };

  const refreshExplorations = async () => {
    explorationAbort?.abort();
    const ctrl = new AbortController();
    explorationAbort = ctrl;
    const seq = ++explorationSeq;

    try {
      const res = await fetchExplorations(ctrl.signal);
      if (disposed || seq !== explorationSeq || ctrl.signal.aborted) return;

      let stageChanged = false;
      setState((s) => {
        reconcile(res.explorations, "id")(s.explorations);
        reconcile(res.archived ?? [], "id")(s.archivedExplorations);
        for (const e of res.explorations) {
          const eKey = `explore:${e.id}`;
          if (!e.turns || e.turns.length === 0) continue;
          const existing = s.sessions[eKey];
          if (!sessionHasWork(existing)) {
            const restored = emptyUnitSession();
            restored.beats = e.turns.map((t) => ({
              user: t.user,
              coach: t.coach,
              ...(t.question ? { question: t.question } : {}),
              ...(t.check ? { check: t.check } : {}),
              ...(t.check_context ? { checkContext: t.check_context } : {}),
              ...(t.checks && t.checks.length > 0 ? { checks: t.checks } : {}),
              ...(t.branches && t.branches.length > 0 ? { branches: t.branches } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }));
            s.sessions[eKey] = restored;
            stageChanged = true;
          } else if (existing && !existing.beats.some((b) => b.pending)) {
            // Merge server-persisted turns or added-unit badges in-place so Solid <For> keeps Beat
            // object identity (avoiding check-deck remounts) and never clobbers unsent local drafts.
            const prevLocalSnapshot = snapshot(existing.beats);
            const usedLocalIndices = new Set<number>();
            for (let i = 0; i < e.turns.length; i++) {
              const srvTurn = e.turns[i]!;
              const srvId = (srvTurn as { id?: string }).id;
              const srvSig = checkDeckSignature(srvTurn);
              const localBeat = existing.beats[i];
              const localSig = localBeat ? checkDeckSignature(localBeat) : "";
              const sameServerId = !srvId || !localBeat?.serverTurnId || localBeat.serverTurnId === srvId;
              const sameChecks = localSig === srvSig || (localSig === "" && !localBeat?.checkResult && !localBeat?.checkResults);
              if (localBeat && sameServerId && localBeat.user === srvTurn.user && localBeat.coach === srvTurn.coach && sameChecks) {
                usedLocalIndices.add(i);
                if (srvId && !localBeat.serverTurnId) localBeat.serverTurnId = srvId;
                const srvAdded = srvTurn.added;
                if (srvAdded && srvAdded.length > (localBeat.added?.length ?? 0)) {
                  localBeat.added = srvAdded;
                  stageChanged = true;
                }
                if (srvTurn.question && !localBeat.question) {
                  localBeat.question = srvTurn.question;
                  stageChanged = true;
                }
                if (srvTurn.check && !localBeat.check) {
                  localBeat.check = srvTurn.check;
                  stageChanged = true;
                }
                if (srvTurn.check_context && !localBeat.checkContext) {
                  localBeat.checkContext = srvTurn.check_context;
                  stageChanged = true;
                }
                if (srvTurn.checks && srvTurn.checks.length > 0 && !(localBeat.checks && localBeat.checks.length > 0)) {
                  localBeat.checks = srvTurn.checks;
                  stageChanged = true;
                }
                if (srvTurn.branches && srvTurn.branches.length > 0 && !(localBeat.branches && localBeat.branches.length > 0)) {
                  localBeat.branches = srvTurn.branches;
                  stageChanged = true;
                }
              } else {
                // Only preserve client-side check selections/citations when an unused prior beat matches
                // serverTurnId (when present), user prose, coach prose, AND full structured check deck signature.
                const matchIdx = prevLocalSnapshot.findIndex((b, bi) => {
                  if (usedLocalIndices.has(bi)) return false;
                  if (srvId && b.serverTurnId && b.serverTurnId !== srvId) return false;
                  if (b.user !== srvTurn.user || b.coach !== srvTurn.coach) return false;
                  const bSig = checkDeckSignature(b);
                  return bSig === srvSig || (bSig === "" && !b.checkResult && !b.checkResults);
                });
                const matchedLocal = matchIdx >= 0 ? prevLocalSnapshot[matchIdx] : undefined;
                if (matchIdx >= 0) usedLocalIndices.add(matchIdx);
                const nextBeat: Beat = {
                  ...(srvId ? { serverTurnId: srvId } : {}),
                  ...(matchedLocal?.citations ? { citations: matchedLocal.citations } : {}),
                  ...(matchedLocal?.sketch ? { sketch: matchedLocal.sketch } : {}),
                  ...(matchedLocal?.checkResult
                    ? { checkResult: matchedLocal.checkResult, checkResultSent: matchedLocal.checkResultSent }
                    : {}),
                  ...(matchedLocal?.checkResults ? { checkResults: matchedLocal.checkResults } : {}),
                  user: srvTurn.user,
                  coach: srvTurn.coach,
                  ...(srvTurn.question ? { question: srvTurn.question } : {}),
                  ...(srvTurn.check ? { check: srvTurn.check } : {}),
                  ...(srvTurn.check_context ? { checkContext: srvTurn.check_context } : {}),
                  ...(srvTurn.checks && srvTurn.checks.length > 0 ? { checks: srvTurn.checks } : {}),
                  ...(srvTurn.branches && srvTurn.branches.length > 0 ? { branches: srvTurn.branches } : {}),
                  ...(srvTurn.added && srvTurn.added.length > 0 ? { added: srvTurn.added } : {}),
                };
                if (i < existing.beats.length) existing.beats[i] = nextBeat;
                else existing.beats.push(nextBeat);
                stageChanged = true;
              }
            }
          }
        }
        if (s.stage.kind === "exploration") {
          const eid = s.stage.explorationId;
          if (!res.explorations.some((e) => e.id === eid)) {
            const nextDue = s.queue.find((u) => u.due);
            s.stage = nextDue ? { kind: "unit", unitId: nextDue.unit_id } : { kind: "explore" };
            stageChanged = true;
          }
        }
      });

      // Lossless one-time migration of an existing localStorage Explore thread into SQLite + sidebar!
      const localExplore = snapshot(state.explore);
      const settledLocal = localExplore.beats.filter((b) => !b.pending && b.user.trim());
      if (settledLocal.length > 0 && !disposed) {
        try {
          const savedRes = await saveExploration({
            turns: settledLocal.map((b) => ({
              user: b.user,
              coach: b.coach,
              ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
            })),
          });
          if (!disposed) {
            const exp = savedRes.exploration;
            setState((s) => {
              const eKey = `explore:${exp.id}`;
              const sess = emptyUnitSession();
              sess.beats = localExplore.beats.filter((b) => !b.pending);
              sess.draft = localExplore.draft;
              sess.citations = localExplore.citations;
              s.sessions[eKey] = sess;
              s.explore = emptyExploreSession();
              if (!s.explorations.some((x) => x.id === exp.id)) {
                s.explorations.unshift(exp);
              }
              if (s.stage.kind === "explore") {
                s.stage = { kind: "exploration", explorationId: exp.id };
              }
            });
            flushPersist();
            stageChanged = true;
          }
        } catch {
          /* keep local explore intact if server save transiently fails */
        }
      }

      if (stageChanged) markDirty();
    } catch {
      /* ignore abort / transient fetch errors */
    }
  };

  // Real-time RWKV recall ticker: schedules a quiet reconciled refresh right when the soonest
  // unit is due to cross 0 (e.g. ~1m for an "again" lapse), or every 60s so recall strength evolves live.
  const [liveTick, setLiveTick] = createSignal(0);
  const liveDelayMs = createMemo(() => {
    if (!state.queueLoaded || state.queue.length === 0) return null;
    const soonest = soonestNextMs();
    if (soonest !== null) {
      return Math.min(60_000, Math.max(5_000, soonest + 1_000));
    }
    return 60_000;
  });

  createEffect(
    () => [liveDelayMs(), liveTick()] as const,
    ([delay]) => {
      if (delay === null) return;
      const t = setTimeout(() => {
        if (disposed) return;
        setLiveTick((n) => n + 1);
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        void refreshQueue({ preserveOrder: true });
      }, delay);
      return () => clearTimeout(t);
    },
  );

  // Initial fetch + visibility wakeup + pagehide flush + full disposal cleanup.
  onSettled(() => {
    if (autoLoad) {
      void refreshFrontiers();
      void refreshExplorations();
      void refreshQueue({ selectInitial: true });
    }

    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (wakeTimer) clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        void refreshQueue({ preserveOrder: true });
        void refreshExplorations();
      }, 250);
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) onWake();
    };
    const onPageHide = () => flushPersist();

    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onWake);
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("online", onWake);
      window.addEventListener("pagehide", onPageHide);
      window.addEventListener("beforeunload", onPageHide);
    }

    return () => {
      disposed = true;
      flushPersist();
      queueAbort?.abort();
      frontierAbort?.abort();
      explorationAbort?.abort();
      if (warmTimer) clearTimeout(warmTimer);
      if (celebrateTimer) clearTimeout(celebrateTimer);
      if (wakeTimer) clearTimeout(wakeTimer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onWake);
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("online", onWake);
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("beforeunload", onPageHide);
      }
    };
  });

  return {
    state,
    dueQueue,
    doneQueue,
    remainingCount,
    backlogDueCount,
    sittingDoneCount,
    sittingSlots,
    sittingFinished,
    sittingPracticedCount,
    sittingRescheduledCount,
    sittingReconstructed,
    warmupDeckUnitIds,
    soonestNextMs,
    currentFrontier,
    currentExploration,
    stageKey,
    reloadNonce,
    isManualPractice,
    isRetryUnit,
    plannedRoleForUnit,
    plannedFormatForUnit,
    plannedArcForUnit,
    allSittingArcUnitIds,
    allowSynthesisForUnit,
    sidebarLabel,
    rememberPrompt,
    setDoneOpen,
    setArchivedOpen,
    selectUnit,
    selectFrontier,
    selectExploration,
    selectExplore,
    selectProgress,
    showSittingDone,
    startExplorationFrom,
    addFrontier,
    promoteExploreToSaved,
    promotePostFollowUpToExploration,
    updateFrontierDemonstrated,
    removeFrontierById,
    archiveExplorationById,
    unarchiveExplorationById,
    markUnitCompleted,
    syncDueOverride,
    advanceFromUnit,
    startNextSitting,
    startTopicSitting,
    undoAddedUnit,
    updateUnitSession,
    updateExplore,
    resetExplore,
    refreshQueue,
    refreshExplorations,
  };
}
