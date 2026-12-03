// Typed client for Myelin v2 Drill (RWKV-Instant + ExerciseV2 Coach) and Progress APIs.
import { consumeSseStream, type Depth, type Grade } from "@myelin/core";
import type { InlineAnnotation } from "./annotate.js";
import { SendError } from "./sync.js";

export type { InlineAnnotation };

export interface QueueUnit {
  unit_id: string;
  text: string;
  prompt?: string | null;
  kind: string;
  topic: string | null;
  rests_on?: string[];
  depth: Depth;
  p_imm: number;
  reviews: number;
  next_in_ms: number | null;
  due: boolean;
}

export type Deliverable = "causal_explanation" | "derivation" | "application" | "short_answer" | "code";

export interface FlawedStep {
  id: string;
  text: string;
}

export type ExerciseArtifact =
  | {
      kind: "flawed_steps";
      style: "derivation" | "code" | "argument";
      steps: FlawedStep[];
    }
  | {
      kind: "fill_steps";
      style: "derivation" | "code";
      lines: string[];
      holeIds: string[];
    };

export interface ExerciseArcMeta {
  arcId: string;
  title: string;
  beatIndex: number;
  beatCount: number;
  sharedSetup: string;
  twist?: string;
}

export interface FlawResult {
  selected_step_id: string;
  correct_line: boolean;
  correct_step_id?: string;
  correction?: string;
}

export interface PlannedSittingSlot {
  unit_id: string;
  bucket: "urgency" | "coverage" | "fresh" | "backfill" | "locked";
  cluster: string;
  planned_role: "standalone" | "preliminary" | "none";
  depth: Depth;
  modality: RepModality;
  arc_id?: string;
  arc_title?: string;
  arc_beat_index?: number;
  arc_beat_count?: number;
}

export interface BundledUnitSummary {
  unit_id: string;
  text: string;
  kind: string;
}

export interface McqChoice {
  id: string;
  text: string;
}

export type McqOutcome = "correct" | "assisted_correct" | "wrong" | "idk" | "revealed";
export type McqRole = "standalone" | "preliminary";

export interface McqResult {
  role?: McqRole;
  outcome: McqOutcome;
  selected_choice_id: string | null;
  correct_id: string;
  explanation: string;
  why_wrong_selected: string | null;
  worked_step?: string | null;
  can_continue_production?: boolean;
  next_review_mode?: "relearn" | "production" | "any";
}

export interface GateSummary {
  prompt: string;
  chosen_text: string;
  outcome: McqOutcome;
  assisted?: boolean;
  continued_after_miss?: boolean;
  choices?: McqChoice[];
  correct_id?: string | null;
  selected_choice_id?: string | null;
  explanation?: string | null;
  why_wrong_selected?: string | null;
  worked_step?: string | null;
}

export interface GateNextStage {
  attempt_id: string;
  revision?: number;
  exercise_id?: string | null;
  depth: Depth;
  prompt: string;
  prompt_setup?: string | null;
  prompt_requests?: string[] | null;
  deliverable?: Deliverable;
  artifact?: ExerciseArtifact;
  arc?: ExerciseArcMeta;
  modality: RepModality;
  starter?: string | null;
  gate_summary: GateSummary;
}

export type ExploreCheckDifficulty = "easy" | "medium" | "hard";

export interface ExploreCheckChoice {
  id: string;
  text: string;
  why: string;
}

export interface ExploreCheck {
  id?: string;
  difficulty?: ExploreCheckDifficulty;
  prompt: string;
  choices?: ExploreCheckChoice[];
  answer_id?: string;
}

export interface ExploreBranch {
  title: string;
  detail?: string;
}

export interface ExploreCheckResult {
  check_id?: string;
  difficulty?: ExploreCheckDifficulty;
  prompt: string;
  picked_id?: string;
  picked_text: string;
  correct?: boolean;
  answer_text?: string;
}

interface StoredTurnDto {
  id?: string;
  revision?: number;
  user: string;
  coach: string;
  kind?: "clarify" | "starter";
  question?: string;
  check?: ExploreCheck;
  check_context?: string;
  checks?: ExploreCheck[];
  branches?: (string | ExploreBranch)[];
  failed?: boolean;
  annotations?: InlineAnnotation[];
  added?: AddedUnit[];
  rep_fix_applied?: {
    changes: string[];
    grade?: Grade;
    next_in_ms?: number | null;
    reworded_unit?: string | null;
  };
}

interface ActiveAttempt {
  attempt_id: string;
  exercise_id?: string;
  unit_id: string;
  depth: Depth;
  prompt: string;
  prompt_setup?: string | null;
  prompt_requests?: string[] | null;
  deliverable?: Deliverable;
  artifact?: ExerciseArtifact;
  arc?: ExerciseArcMeta;
  modality?: RepModality;
  starter?: string | null;
  bundled_unit_ids?: string[];
  bundled_units?: BundledUnitSummary[];
  mcq?: {
    role?: McqRole;
    premise?: string | null;
    question?: string | null;
    choice_kind?: "expression" | "verdict" | "statement" | null;
    choices: McqChoice[];
  };
  gate_summary?: GateSummary | null;
  turns: StoredTurnDto[];
  revision?: number;
  assistance_count: number;
  active_ms: number | null;
  updated_at: number;
}

interface RecentAttempt {
  attempt_id: string;
  unit_id: string;
  depth: Depth;
  prompt: string;
  status: "passed" | "abandoned" | "active";
  grade: Grade | null;
  revision: number;
  turns: StoredTurnDto[];
  post_turns: StoredTurnDto[];
  result: CheckDrillResponse | null;
  promoted_exploration_id: string | null;
  updated_at: number;
}

export type ScheduleKind = "first" | "normal" | "relearn" | "lapse" | "override";

export interface DrillQueueResponse {
  scheduler: string;
  total_units: number;
  total_due?: number;
  earliest_next_in_ms?: number | null;
  planned_sitting?: PlannedSittingSlot[];
  active_ids?: string[];
  active_attempts?: ActiveAttempt[];
  recent_attempts?: RecentAttempt[];
  items: QueueUnit[];
}

export interface AddedUnit {
  unit_id: string;
  text: string;
  kind: string;
  observe_only: boolean;
}

export interface SavedExploration {
  id: string;
  title: string;
  turns: {
    user: string;
    coach: string;
    question?: string;
    check?: ExploreCheck;
    check_context?: string;
    checks?: ExploreCheck[];
    branches?: (string | ExploreBranch)[];
    added?: AddedUnit[];
  }[];
  total_turns?: number;
  crystallized_turn_count?: number;
  crystallized_units?: AddedUnit[];
  created_at: number;
  updated_at: number;
}

export interface ExploreResponse {
  message: string;
  question?: string;
  check?: ExploreCheck;
  check_context?: string;
  checks?: ExploreCheck[];
  branches?: (string | ExploreBranch)[];
  added_units: AddedUnit[];
  attempt_id?: string;
  revision?: number;
  post_turn_id?: string;
  demonstrated_cruxes?: number[];
  frontier?: Frontier;
  exploration?: { id: string; title: string };
  sidecar_pending?: boolean;
  rep_fix_applied?: {
    changes: string[];
    grade?: Grade;
    next_in_ms?: number | null;
    reworded_unit?: string | null;
  };
  failed?: boolean;
}

export type RepModality =
  | "direct"
  | "fix_bug"
  | "faded_skeleton"
  | "fill_steps"
  | "spot_flaw"
  | "contrast"
  | "synthesis"
  | "mcq";

export interface DrillRep {
  unit_id: string;
  /** Immutable ExerciseV2 contract ID bound at `/api/drill/next`. */
  exercise_id?: string;
  text: string;
  kind: string;
  topic: string | null;
  depth: Depth;
  prompt: string;
  prompt_setup?: string | null;
  prompt_requests?: string[] | null;
  deliverable?: Deliverable;
  artifact?: ExerciseArtifact;
  arc?: ExerciseArcMeta;
  modality?: RepModality;
  attempt_id?: string;
  revision?: number;
  mcq?: {
    role?: McqRole;
    premise?: string | null;
    question?: string | null;
    choice_kind?: "expression" | "verdict" | "statement" | null;
    choices: McqChoice[];
  };
  gate_summary?: GateSummary | null;
  starter?: string | null;
  bundled_unit_ids?: string[];
  bundled_units?: BundledUnitSummary[];
  rests_on: string[];
  p_imm: number;
  reviews: number;
  prev_latency_ms: number | null;
  first_latency_ms: number | null;
}

export interface NextDrillResponse {
  scheduler: string;
  total_units: number;
  active_habits: { id: string; text: string }[];
  judge_enabled: boolean;
  rep: DrillRep | null;
}

export interface CheckDrillResponse {
  ok: boolean;
  grade: Grade;
  message: string;
  tier: "system1" | "system2" | "fallback";
  failed?: boolean;
  attempt_id?: string;
  revision?: number;
  annotations?: InlineAnnotation[];
  habit_observed?: string | null;
  added_units?: AddedUnit[];
  credited_unit_ids?: string[];
  probe_id: string | null;
  latency_ms: number | null;
  prev_latency_ms: number | null;
  next_in_ms: number | null;
  prev_interval_ms?: number | null;
  prev_schedule_kind?: ScheduleKind;
  scheduled_interval_ms?: number | null;
  schedule_kind?: ScheduleKind;
  next_depth?: Depth;
  scheduler: string;
  mcq_result?: McqResult;
  flaw_result?: FlawResult;
  gate_passed?: boolean;
  gate_transition?: "production";
  next_stage?: GateNextStage;
  /** Optional concise step-by-step worked solution revealed only after the attempt closes. */
  reference_steps?: string[];
}

export interface BriefingCrux {
  text: string;
  kind: string;
  question: string;
  source_ref?: string;
}

export interface Frontier {
  id: string;
  title: string;
  source: string;
  body: string;
  skipped_known: string[];
  cruxes: BriefingCrux[];
  demonstrated_cruxes?: number[];
  turns?: { user: string; coach: string; added?: AddedUnit[] }[];
  created_at: number;
}

function isAbortError(err: unknown, signal?: AbortSignal | null): boolean {
  return Boolean(signal?.aborted) || (err instanceof DOMException && err.name === "AbortError");
}

function isTransientTransportError(err: unknown, signal?: AbortSignal | null): boolean {
  if (isAbortError(err, signal)) return false;
  if (err instanceof TypeError) return true; // Chrome "Failed to fetch", Safari "Load failed", Firefox "NetworkError"
  if (err instanceof SendError && (err.status === 502 || err.status === 503 || err.status === 504)) return true;
  return false;
}

function sleepOrAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitUntilActiveNetwork(signal?: AbortSignal | null, maxMs = 25_000): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  if (!hidden && !offline) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", check);
      if (typeof window !== "undefined") window.removeEventListener("online", check);
    };
    const check = () => {
      const nowHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      const nowOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      if (!nowHidden && !nowOffline) {
        cleanup();
        resolve();
      }
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, maxMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", check);
    if (typeof window !== "undefined") window.addEventListener("online", check);
  });
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const isGet = !init?.method || init.method.toUpperCase() === "GET";
  let r: Response;
  try {
    r = await fetch(url, { credentials: "same-origin", ...init });
  } catch (err) {
    // Mobile Chrome / Cloudflare quick tunnels often reject the first GET after sleep on a stale pooled socket.
    if (isGet && err instanceof TypeError && !init?.signal?.aborted) {
      await sleepOrAbort(500, init?.signal);
      r = await fetch(url, { credentials: "same-origin", ...init });
    } else {
      throw err;
    }
  }
  if (!r.ok) {
    const errBody = (await r.json().catch(() => ({}))) as { error?: string };
    throw new SendError(errBody.error ?? `HTTP ${r.status}`, r.status);
  }
  return (await r.json()) as T;
}

/**
 * Calls a streaming-capable endpoint with `?stream=1`, delivering partial coach prose via `onDelta`
 * while holding back the final structured payload until the SSE `done` event arrives.
 * Falls back cleanly to plain JSON when the server returns `application/json` (e.g. idempotent cache hit).
 * Automatically retries transient mobile/5G disconnects ONLY on server-enforced idempotent endpoints.
 */
async function reqStream<T>(
  url: string,
  init: RequestInit,
  onDelta?: (partialText: string) => void,
  onStatus?: (label: string | null) => void,
  opts?: { idempotent?: boolean },
): Promise<T> {
  if (!onDelta && !onStatus) {
    if (!opts?.idempotent) return req<T>(url, init);
    const backoffs = [700, 1800, 3500];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      try {
        return await req<T>(url, init);
      } catch (err) {
        lastErr = err;
        if (attempt >= backoffs.length || !isTransientTransportError(err, init.signal)) throw err;
        await waitUntilActiveNetwork(init.signal);
        await sleepOrAbort(backoffs[attempt]!, init.signal);
      }
    }
    throw lastErr;
  }

  const sep = url.includes("?") ? "&" : "?";
  const streamUrl = `${url}${sep}stream=1`;
  const idempotent = Boolean(opts?.idempotent);
  const backoffs = idempotent ? [700, 1800, 3500] : [];

  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      const r = await fetch(streamUrl, { credentials: "same-origin", ...init });
      if (!r.ok) {
        const body = (await r.json().catch(() => ({}))) as { error?: string };
        throw new SendError(body.error ?? `HTTP ${r.status}`, r.status);
      }
      if (attempt > 0) onStatus?.(null);
      const ct = (r.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("text/event-stream") || !r.body) {
        return (await r.json()) as T;
      }

      let donePayload: T | undefined;
      await consumeSseStream(r.body, ({ event: eventName, data: rawData }) => {
        if (eventName === "delta") {
          try {
            const parsed = JSON.parse(rawData) as { text?: string };
            if (typeof parsed.text === "string") onDelta?.(parsed.text);
          } catch {
            /* ignore malformed delta chunk */
          }
        } else if (eventName === "text_reset") {
          onDelta?.("");
        } else if (eventName === "status") {
          try {
            const parsed = JSON.parse(rawData) as { text?: string | null };
            onStatus?.(typeof parsed.text === "string" ? parsed.text : null);
          } catch {
            /* ignore malformed status chunk */
          }
        } else if (eventName === "done") {
          onStatus?.(null);
          donePayload = JSON.parse(rawData) as T;
        } else if (eventName === "error") {
          onStatus?.(null);
          let msg = "Stream failed";
          try {
            const parsed = JSON.parse(rawData) as { error?: string };
            if (typeof parsed.error === "string" && parsed.error) msg = parsed.error;
          } catch {
            /* ignore */
          }
          // Server-emitted error is terminal (not a transport drop): use 500 so reconnect loop doesn't retry it.
          throw new SendError(msg, 500);
        }
      });

      if (donePayload === undefined) {
        throw new SendError("Stream ended before response completed.", 502);
      }
      return donePayload;
    } catch (err) {
      const canRetry = idempotent && attempt < backoffs.length && isTransientTransportError(err, init.signal);
      if (!canRetry) throw err;
      onStatus?.("Reconnecting…");
      await waitUntilActiveNetwork(init.signal);
      await sleepOrAbort(backoffs[attempt]!, init.signal);
    }
  }
  throw new SendError("Stream ended before response completed.", 502);
}

export interface DependencyLensNode {
  unit_id: string;
  title: string;
  axiom?: string;
  status: "solid" | "shaky" | "new";
  due: boolean;
}

export interface ProgressFocusUnit {
  kind: "unit";
  unit_id: string;
  label?: string;
  topic: string | null;
  depth: Depth;
  p_imm: number | null;
  reviews: number;
  first_latency_ms: number | null;
  last_latency_ms: number | null;
  interval_ms: number | null;
  next_in_ms: number | null;
  foundations?: DependencyLensNode[];
  unlocks?: DependencyLensNode[];
}

export interface ProgressFocusExploration {
  kind: "exploration";
  exploration_id: string;
  title: string;
  turns: number;
  saved_units: number;
  unsaved_turns: number;
  saving: boolean;
  foundations?: DependencyLensNode[];
  units?: { unit_id: string; title: string }[];
}

export interface ProgressTopic {
  topic: string;
  units: number;
  due: number;
  shaky: number;
  solid: number;
  learning: number;
  new: number;
  due_later_today: number;
}

export interface ProgressActivityDay {
  label: string;
  initial: string;
  added: number;
  practiced: number;
  passed: number;
}

export type BalanceStatus = "practice" | "balanced" | "explore";

export interface ProgressHorizon {
  total: number;
  now: number;
  now_shaky: number;
  now_review: number;
  now_new: number;
  today: number;
  week: number;
  long: number;
  holding_7d: number;
  holding_7d_delta: number;
  anchored_1d: number;
  anchored_1d_delta: number;
  week_days: { day: string; count: number }[];
}

export interface ProgressReflex {
  id: string;
  source: "diagnostic" | "habit";
  kind: "slip" | "confusion_pair" | "habit";
  text: string;
  full_text: string;
  streak: number;
  target: number;
  unit_ids: string[];
  updated_at: number;
}

export interface ProgressResponse {
  as_of: number;
  session: {
    started_at: number;
    active_ms: number;
    today_active_ms: number;
    practiced: number;
    first_try: number;
    run: { run_id: string; duration_ms: number; elapsed_ms: number; paused: boolean } | null;
  };
  backlog: {
    due: { total: number; new: number; review: number; shaky: number };
    due_later_today: number;
    estimated_minutes: number;
    median_rep_ms: number;
    sittings_left: number;
    cleared_today: number;
    next_due_in_ms: number | null;
    forecast: number[];
    forecast_days: string[];
    forecast_upcoming: number[];
    forecast_upcoming_days: string[];
  };
  balance: {
    status: BalanceStatus;
    added_7d: number;
    added_24h: number;
    practiced_7d: number;
    passed_7d: number;
    first_try_7d: number;
    active_ms_7d: number;
    activity_7d: ProgressActivityDay[];
  };
  mastery: {
    total: number;
    solid: number;
    solid_pct: number;
    learning: number;
    new: number;
    at_risk: number;
    depth_counts: { recall: number; rebuild: number; explain: number; use: number };
    topics_total: number;
    topics: ProgressTopic[];
  };
  horizon?: ProgressHorizon;
  reflexes?: ProgressReflex[];
  focus: ProgressFocusUnit | ProgressFocusExploration | null;
}

export function dismissDiagnosticNote(id: string): Promise<{ ok: boolean; id: string; dismissed: boolean }> {
  return req<{ ok: boolean; id: string; dismissed: boolean }>(
    `/api/memory/diagnostics/${encodeURIComponent(id)}/dismiss`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  );
}

export function fetchProgress(
  opts: { tz?: string; unit?: string | null; exploration?: string | null } = {},
  signal?: AbortSignal,
): Promise<ProgressResponse> {
  const qs = new URLSearchParams();
  if (opts.tz) qs.set("tz", opts.tz);
  if (opts.unit) qs.set("unit", opts.unit);
  if (opts.exploration) qs.set("exploration", opts.exploration);
  const q = qs.toString();
  return req<ProgressResponse>(`/api/progress${q ? `?${q}` : ""}`, signal ? { signal } : undefined);
}

export function fetchDrillQueue(
  signal?: AbortSignal,
  includeIds?: readonly string[],
  opts?: {
    recentIds?: readonly string[];
    compact?: boolean;
    plannedFormats?: Record<string, RepModality>;
    arcId?: string | null;
    arcTitle?: string | null;
    arcUnitIds?: readonly string[];
  },
): Promise<DrillQueueResponse> {
  const qs = new URLSearchParams();
  const clean = includeIds?.filter(Boolean).slice(0, 32) ?? [];
  if (clean.length > 0) qs.set("include", clean.join(","));
  const recentClean = opts?.recentIds?.filter(Boolean).slice(0, 32) ?? [];
  if (recentClean.length > 0) qs.set("recent_ids", recentClean.join(","));
  if (opts?.compact) qs.set("compact", "1");
  if (opts?.plannedFormats && Object.keys(opts.plannedFormats).length > 0) {
    qs.set("planned_formats", JSON.stringify(opts.plannedFormats));
  }
  if (opts?.arcId) qs.set("arc_id", opts.arcId);
  if (opts?.arcTitle) qs.set("arc_title", opts.arcTitle);
  const arcUnitsClean = opts?.arcUnitIds?.filter(Boolean).slice(0, 2) ?? [];
  if (arcUnitsClean.length === 2) qs.set("arc_units", arcUnitsClean.join(","));
  const q = qs.toString();
  return req<DrillQueueResponse>(`/api/drill/queue${q ? `?${q}` : ""}`, signal ? { signal } : undefined);
}

export function tidyDraft(text: string, signal?: AbortSignal): Promise<{ text: string; changed: boolean }> {
  return req<{ text: string; changed: boolean }>("/api/drill/tidy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal,
  });
}

export function exploreDrill(
  payload: {
    client_req_id?: string;
    exploration_id?: string | null;
    mode?: "explore" | "post_rep";
    initial: string;
    sketch_data_url?: string | null;
    turns: { role: "user" | "assistant"; text: string }[];
    reply?: string;
    promote_on_unit?: boolean;
    origin_prompt?: string;
    prior_post_turns?: { user: string; coach: string; question?: string; added?: AddedUnit[] }[];
    rep_context?: {
      attempt_id?: string | null;
      unit_id: string;
      depth: Depth;
      prompt: string;
      probe_id?: string | null;
      grade: Grade;
    };
    diagnostic_idk?: { attempt_id?: string | null; unit_id?: string | null };
    check_results?: ExploreCheckResult[];
  },
  signal?: AbortSignal,
  onDelta?: (text: string) => void,
  onStatus?: (label: string | null) => void,
): Promise<ExploreResponse> {
  return reqStream<ExploreResponse>(
    "/api/drill/explore",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    onDelta,
    onStatus,
  );
}

/** Explicitly cancels an in-flight `/api/drill/explore` request on the server (distinct from passive mobile lock). */
export function cancelExploreRequest(clientReqId: string): void {
  void fetch("/api/drill/explore/cancel", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_req_id: clientReqId }),
    keepalive: true,
  }).catch(() => {});
}

export function fetchExplorations(
  signal?: AbortSignal,
): Promise<{ explorations: SavedExploration[]; archived?: SavedExploration[] }> {
  return req<{ explorations: SavedExploration[]; archived?: SavedExploration[] }>(
    "/api/explorations",
    signal ? { signal } : undefined,
  );
}

export function waitExplorationSidecar(
  id: string,
  signal?: AbortSignal,
): Promise<{ exploration_id: string; turn_index?: number; title?: string; added_units: AddedUnit[] }> {
  return req<{ exploration_id: string; turn_index?: number; title?: string; added_units: AddedUnit[] }>(
    `/api/explorations/${encodeURIComponent(id)}/sidecar`,
    signal ? { signal } : undefined,
  );
}

export function saveExploration(payload: {
  id?: string;
  title?: string;
  turns: { user: string; coach: string; question?: string; added?: AddedUnit[] }[];
}): Promise<{ exploration: SavedExploration }> {
  return req<{ exploration: SavedExploration }>("/api/explorations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function promoteDrillAttempt(
  attemptId: string,
  payload?: { title?: string; diagnostic_idk?: boolean },
): Promise<{ exploration: SavedExploration; already_promoted: boolean; attempt_id: string; revision: number }> {
  return req<{ exploration: SavedExploration; already_promoted: boolean; attempt_id: string; revision: number }>(
    `/api/drill/attempts/${encodeURIComponent(attemptId)}/promote`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload ?? {}),
    },
  );
}

export function archiveExploration(id: string): Promise<{ ok: boolean; id: string }> {
  return req<{ ok: boolean; id: string }>(`/api/explorations/${encodeURIComponent(id)}/archive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function crystallizeExploration(
  id: string,
): Promise<{
  exploration_id: string;
  added_units: AddedUnit[];
  already_up_to_date?: boolean;
  exploration?: SavedExploration | null;
}> {
  return req<{
    exploration_id: string;
    added_units: AddedUnit[];
    already_up_to_date?: boolean;
    exploration?: SavedExploration | null;
  }>(`/api/explorations/${encodeURIComponent(id)}/crystallize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function unarchiveExploration(id: string): Promise<{ ok: boolean; id: string }> {
  return req<{ ok: boolean; id: string }>(`/api/explorations/${encodeURIComponent(id)}/unarchive`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function fetchNextDrill(
  opts: {
    unitId?: string | null;
    exclude?: string | null;
    sittingId?: string | null;
    sittingSize?: number | null;
    compact?: boolean;
    manual?: boolean;
    retry?: boolean;
    nextIds?: readonly string[];
    plannedRole?: "standalone" | "preliminary" | "none" | null;
    plannedFormat?: RepModality | null;
    arcId?: string | null;
    arcTitle?: string | null;
    arcUnitIds?: readonly string[] | null;
    arcFormats?: Record<string, RepModality> | null;
    excludeSynthesisIds?: readonly string[] | null;
    allowSynthesis?: boolean;
  } = {},
  signal?: AbortSignal,
): Promise<NextDrillResponse> {
  const qs = new URLSearchParams();
  if (opts.unitId) qs.set("unit_id", opts.unitId);
  if (opts.exclude) qs.set("exclude", opts.exclude);
  if (opts.sittingId) qs.set("sitting_id", opts.sittingId);
  if (typeof opts.sittingSize === "number" && opts.sittingSize > 0) qs.set("sitting_size", String(opts.sittingSize));
  if (opts.compact) qs.set("compact", "1");
  if (opts.manual) qs.set("manual", "1");
  if (opts.retry) qs.set("retry", "1");
  if (opts.plannedRole) qs.set("planned_role", opts.plannedRole);
  if (opts.plannedFormat) qs.set("planned_format", opts.plannedFormat);
  if (opts.arcId) qs.set("arc_id", opts.arcId);
  if (opts.arcTitle) qs.set("arc_title", opts.arcTitle);
  const arcUnitsClean = opts.arcUnitIds?.filter(Boolean).slice(0, 3) ?? [];
  if (arcUnitsClean.length >= 2) qs.set("arc_units", arcUnitsClean.join(","));
  if (opts.arcFormats && Object.keys(opts.arcFormats).length > 0) {
    qs.set("arc_formats", JSON.stringify(opts.arcFormats));
  }
  const excludeSynthClean = opts.excludeSynthesisIds?.filter(Boolean).slice(0, 8) ?? [];
  if (excludeSynthClean.length > 0) qs.set("exclude_synthesis_ids", excludeSynthClean.join(","));
  if (opts.allowSynthesis) qs.set("allow_synthesis", "1");
  const nextClean = opts.nextIds?.filter(Boolean).slice(0, 6) ?? [];
  if (nextClean.length > 0) qs.set("next_ids", nextClean.join(","));
  const q = qs.toString();
  return req<NextDrillResponse>(`/api/drill/next${q ? `?${q}` : ""}`, signal ? { signal } : undefined);
}

export function submitAttemptTurn(
  attemptId: string,
  payload: {
    turn_id?: string;
    expected_revision?: number;
    exercise_id?: string;
    intent: "clarify" | "check" | "hint" | "reveal" | "post_rep";
    unit_id: string;
    depth?: Depth;
    prompt?: string;
    text?: string;
    choice_id?: string | null;
    idk?: boolean;
    reveal?: boolean;
    continue_to_production?: boolean;
    sketch_data_url?: string | null;
    latency_ms?: number | null;
    hints_used?: number;
    revised_attempt?: boolean;
    submitted_starter?: boolean;
    hole_entries?: Record<string, string>;
    hole_note?: string;
    selected_step_id?: string;
    modality?: RepModality;
    bundled_unit_ids?: string[];
  },
  signal?: AbortSignal,
  onDelta?: (text: string) => void,
  onStatus?: (label: string | null) => void,
): Promise<CheckDrillResponse> {
  return reqStream<CheckDrillResponse>(
    `/api/drill/attempts/${encodeURIComponent(attemptId)}/turns`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    onDelta,
    onStatus,
    { idempotent: Boolean(payload.turn_id?.trim()) },
  );
}

/** Explicitly cancels an in-flight canonical drill turn on the server (distinct from passive mobile lock/reload). */
export function cancelDrillTurn(attemptId: string, turnId: string): void {
  void fetch(`/api/drill/attempts/${encodeURIComponent(attemptId)}/turns/${encodeURIComponent(turnId)}/cancel`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: "{}",
    keepalive: true,
  }).catch(() => {});
}

export function submitMcqChoice(
  payload: {
    attempt_id: string;
    unit_id: string;
    choice_id?: string;
    idk?: boolean;
    reveal?: boolean;
    continue_to_production?: boolean;
    latency_ms: number | null;
  },
  signal?: AbortSignal,
): Promise<CheckDrillResponse> {
  return req<CheckDrillResponse>("/api/drill/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
}

export function askDrillFollowUp(
  payload: {
    attempt_id?: string;
    exercise_id?: string;
    unit_id: string;
    depth: Depth;
    prompt: string;
    attempt: string;
    feedback: string;
    turns: { role: "user" | "assistant"; text: string }[];
    question: string;
    revised_attempt?: boolean;
    show_pivot?: boolean;
    clarify?: boolean;
    submitted_starter?: boolean;
    modality?: RepModality;
    bundled_unit_ids?: string[];
    sketch_data_url?: string | null;
    latency_ms: number | null;
    hints_used: number;
  },
  signal?: AbortSignal,
  onDelta?: (text: string) => void,
  onStatus?: (label: string | null) => void,
): Promise<CheckDrillResponse> {
  return reqStream<CheckDrillResponse>(
    "/api/drill/followup",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    onDelta,
    onStatus,
  );
}

export function abandonDrillAttempt(attemptId: string): Promise<{ ok: boolean; attempt_id: string }> {
  return req<{ ok: boolean; attempt_id: string }>(`/api/drill/attempts/${encodeURIComponent(attemptId)}/abandon`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

/** Pure one-shot timing override: updates next due time without rewriting historical probe grades. */
export function rescheduleDrillUnit(payload: {
  unit_id: string;
  delay_ms: number;
}): Promise<{ ok: boolean; next_in_ms: number | null }> {
  return req<{ ok: boolean; next_in_ms: number | null }>("/api/drill/override", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function createQuickUnit(payload: {
  text: string;
  kind?: string;
  topic?: string | null;
  observe_only?: boolean;
  told?: boolean;
}): Promise<{ unit_id: string; text: string; observe_only: boolean }> {
  return req("/api/units", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function removeUnit(unitId: string): Promise<{ ok: boolean; unit_id: string }> {
  return req(`/api/units/${encodeURIComponent(unitId)}/remove`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function fetchFrontiers(signal?: AbortSignal): Promise<{ frontiers: Frontier[] }> {
  return req<{ frontiers: Frontier[] }>("/api/frontiers", signal ? { signal } : undefined);
}

export function deleteFrontier(id: string): Promise<{ ok: boolean; id: string }> {
  return req<{ ok: boolean; id: string }>(`/api/frontiers/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
  });
}

export function respondFrontier(
  frontierId: string,
  payload: {
    turns: { role: "user" | "assistant"; text: string }[];
    reply: string;
    test_me?: boolean;
    sketch_data_url?: string | null;
  },
  signal?: AbortSignal,
  onDelta?: (text: string) => void,
  onStatus?: (label: string | null) => void,
): Promise<ExploreResponse> {
  return reqStream<ExploreResponse>(
    `/api/frontiers/${encodeURIComponent(frontierId)}/respond`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    onDelta,
    onStatus,
  );
}
