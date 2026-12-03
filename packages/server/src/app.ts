// The events API: sign-in with one-time links, append and read events, and a Server-Sent Events
// stream that keeps every open device in step.
import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  activeMs,
  addMark,
  consumeSseStream,
  currentRun,
  EventError,
  isIndependentProductionProbe,
  makeEvent,
  marksOf,
  reachesPrerequisite,
  replay,
  resolveUnit,
  runLeft,
  uuidv7,
  type Depth,
  type EvidenceClass,
  type Grade,
  type Mark,
  type McqOutcome,
  type McqRole,
  type State,
  type Unit,
} from "@myelin/core";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { FrontierStore, type Frontier } from "./frontiers.js";
import { FastJudge, PROMPT_POLICY_VERSION, validateMcqSpec, type ClarifyHelpLevel, type JudgeStreamCallbacks } from "./judge.js";
import {
  decideAttemptTurn,
  demonstratedCompanionUnitIds,
  initAttemptState,
  normalizeAttemptState,
  parseStoredExerciseV2,
  renderExercisePrompt,
  sanitizeExploreCheckResults,
  summarizeExerciseCrux,
  synthesizeLegacyExerciseV2,
  type AttemptState,
  type Deliverable,
  type ExerciseArcMeta,
  type ExerciseArtifact,
  type ExerciseV2,
  type ExploreBranch,
  type ExploreCheck,
  type ExploreCheckResult,
  type ServerTurnDecision,
} from "./learning/exercise-contract.js";
import {
  extractPlannedArcs,
  isSynthesisEligibleUnit,
  planPracticeSitting,
  rankDrillCandidates,
  selectSynthesisCompanion,
} from "./learning/sitting-planner.js";
import { MyelinToolRegistry } from "./agent/registry.js";
import { createExternalMcpAuthenticator } from "./mcp/auth.js";
import { handleMcpWebRequest } from "./mcp/server.js";
import { formatServerTiming, PerfLog, type PerfOp, type PerfRecord } from "./perf.js";
import { RegistryError, type Device, type Registry, type User } from "./registry.js";
import {
  computeCalibratedIntervals,
  decideMcqRole,
  getFillStepsEligibility,
  getSpotFlawEligibility,
  hasPendingMcqProductionCheck,
  isScoreDue,
  isScoreDueWithin,
  pickDrillDepth,
  pickRepModality,
  RwkvInstantEngine,
  unitExposureStats,
  type RepModality,
  type RwkvUnitScore,
} from "./rwkv.js";
import {
  ConflictError,
  StaleError,
  type AgentMemoryRecord,
  type Appended,
  type BriefingRecord,
  type DrillAttemptRecord,
  type DreamLogRecord,
  type ExplorationRecord,
  type StoredDrillExercise,
  type StoredMcqAttempt,
  type StoredMcqChoice,
} from "./store.js";
import type { Stores } from "./stores.js";

export const COOKIE = "myelin_device";
const COOKIE_MAX_AGE = 400 * 24 * 3600; // the longest browsers allow

const RELATED_STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "into", "over", "when", "what", "why",
  "how", "are", "was", "were", "has", "have", "had", "not", "but", "can", "will", "its", "their",
  "than", "then", "each", "both", "only", "same", "more", "most", "some", "such", "does", "use",
  "uses", "using", "used", "gives", "given", "makes", "make", "takes", "take", "rather", "instead",
  "because", "where", "which", "while", "since", "through", "between", "across", "along", "about",
]);

const SHORT_MATH_TOKENS = new Set([
  "ln", "kl", "ce", "l1", "l2", "l0", "qd", "qk", "kv", "nn", "sd", "lr", "wd", "bf", "fp", "pi", "mu", "nu", "xi",
]);

function domainTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  // Capture LaTeX commands (\nabla, \sigma, \partial, \operatorname{cov}, etc.)
  const latexMatches = lower.match(/\\([a-z]{2,})/g) ?? [];
  for (const m of latexMatches) {
    const cmd = m.slice(1);
    if (!RELATED_STOPWORDS.has(cmd) && cmd !== "text" && cmd !== "mathbf" && cmd !== "mathrm" && cmd !== "mathcal" && cmd !== "left" && cmd !== "right" && cmd !== "frac" && cmd !== "cdot" && cmd !== "operatorname") {
      out.add(cmd);
    }
  }
  // Capture standard >=3-char alphanumeric/snake_case tokens
  const matches = lower.match(/[a-z][a-z0-9_]{2,}/g) ?? [];
  for (const tok of matches) {
    if (!RELATED_STOPWORDS.has(tok)) out.add(tok);
  }
  // Capture domain-meaningful 2-char symbols/abbreviations (ln, kl, l2, qk, kv, etc.)
  const shortMatches = lower.match(/\b[a-z][a-z0-9]\b/g) ?? [];
  for (const tok of shortMatches) {
    if (SHORT_MATH_TOKENS.has(tok)) out.add(tok);
  }
  return out;
}

function fmtShortAge(ms: number): string {
  const m = Math.max(1, Math.round(Math.max(0, ms) / 60_000));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * Retrieves up to `limit` compact, evidence-grounded related concepts (prerequisites, lexically
 * related units, recent demonstrations, AND recent struggles within 48h) while strictly excluding
 * the target unit and answer-equivalent near-duplicates. Preserves honest provenance.
 */
export function buildRelatedEvidenceContext(
  state: State,
  target: Unit,
  now: number,
  limit = 5,
): string[] {
  // Score lexical/math overlap strictly on unit text (not topic) so stale Turn-1 Exploration titles never inflate overlap.
  const targetToks = domainTokens(target.text);
  const targetTopic = (target.topic ?? "").trim().toLowerCase();
  const restsSet = new Set(target.rests_on);
  const scored: { text: string; score: number; at: number }[] = [];

  for (const other of Object.values(state.units)) {
    if (other.id === target.id || other.status !== "active" || other.observe_only) continue;
    const otherToks = domainTokens(other.text);
    let overlap = 0;
    for (const t of targetToks) {
      if (otherToks.has(t)) overlap++;
    }
    // Skip near-duplicate rewrites of the exact same unit so we never leak an answer twin.
    const minSize = Math.min(targetToks.size, otherToks.size);
    if (minSize >= 4 && overlap / minSize >= 0.8) continue;

    const isPrereq = restsSet.has(other.id) || other.rests_on.includes(target.id);
    const otherTopic = (other.topic ?? "").trim().toLowerCase();
    // Cap sameTopic to +1 so stale Turn-1 Exploration titles never drown out real lexical/math overlap.
    const sameTopic = Boolean(targetTopic && targetTopic !== "general" && otherTopic === targetTopic);

    const allSeamProbes = other.evidence
      .map((id) => state.evidence[id])
      .filter(
        (ev): ev is NonNullable<typeof ev> =>
          Boolean(ev && ev.source === "probe" && ev.slot !== "in_context" && ev.grade),
      )
      .sort((a, b) => a.at - b.at || a.seq - b.seq);
    const latestProbe = allSeamProbes.at(-1) ?? null;

    if (!isPrereq && !latestProbe) continue;
    const isRecentStruggle = Boolean(
      latestProbe && latestProbe.grade === "again" && Math.max(0, now - latestProbe.at) <= 48 * 3_600_000,
    );
    if (!isPrereq && latestProbe && latestProbe.grade === "again" && !isRecentStruggle) continue;

    const relevance = (isPrereq ? 10 : 0) + (sameTopic ? 1 : 0) + overlap * 2.5;
    // Require genuine conceptual link (prereq or >=1 shared domain token) unless sameTopic + very recent.
    if (relevance <= 0) continue;
    if (!isPrereq && overlap === 0 && (!latestProbe || now - latestProbe.at > 3 * 3_600_000)) continue;

    let recency = 0;
    if (latestProbe) {
      const ageMs = Math.max(0, now - latestProbe.at);
      if (ageMs <= 3 * 3_600_000) recency = latestProbe.grade === "again" ? 4.5 : 5;
      else if (ageMs <= 48 * 3_600_000) recency = latestProbe.grade === "again" ? 2.5 : 3;
      else if (ageMs <= 7 * 86_400_000) recency = 1.5;
    }

    let tag: string;
    if (latestProbe) {
      const age = fmtShortAge(now - latestProbe.at);
      const hints = latestProbe.hints ?? 0;
      if (latestProbe.grade === "again") {
        tag =
          hints > 0
            ? `struggled ${age}: ${hints} ${hints === 1 ? "assist" : "assists"}, grade=again`
            : `struggled ${age}: grade=again`;
      } else {
        const how =
          latestProbe.modality === "mcq"
            ? "recognized via MCQ"
            : hints === 0
              ? `recalled unaided (${latestProbe.grade})`
              : `worked through with ${hints} ${hints === 1 ? "hint" : "hints"} (${latestProbe.grade})`;
        tag = `${how}, ${age}`;
      }
    } else {
      tag = "prerequisite";
    }
    const snippet = other.text.replace(/\s+/g, " ").trim().slice(0, 220);
    scored.push({ text: `[${tag}] ${snippet}`, score: relevance + recency, at: latestProbe?.at ?? other.found_at });
  }

  scored.sort((a, b) => b.score - a.score || b.at - a.at);
  return scored.slice(0, limit).map((s) => s.text);
}

/** Context for MCQ clarification. The reference target and answer key stay hidden. */
export function buildMcqClarifyContext(args: {
  state: State;
  store: ReturnType<Stores["get"]>;
  unit: Unit;
  now: number;
  prompt: string;
  learnerMemory?: string | null | undefined;
  excludeAttemptId?: string | null | undefined;
}): string {
  const { state, store, unit, now } = args;
  const sections: string[] = [];

  const mem = (args.learnerMemory ?? "").trim();
  const habits = Object.values(state.units)
    .filter((u) => u.status === "active" && u.observe_only)
    .slice(0, 5)
    .map((h) => `[habit:${h.id}] ${h.text}`);
  if (mem || habits.length > 0) {
    const profileLines: string[] = [];
    if (mem) profileLines.push(mem.length > 1400 ? `${mem.slice(0, 1400).trimEnd()}…` : mem);
    if (habits.length > 0) profileLines.push(`Active thinking moves: ${habits.join("; ")}`);
    sections.push(`<learner_profile>\n${profileLines.join("\n")}\n</learner_profile>`);
  }

  sections.push(
    `<active_exercise kind="${unit.kind}" depth="recall" modality="mcq" first_contact="no">\nPrompt: ${args.prompt}\n</active_exercise>`,
  );

  // Current sitting trajectory (last 3 hours across all units)
  const recentSitting = store
    .listRecentAttempts(now - 3 * 3_600_000, 6, args.excludeAttemptId ?? undefined)
    .filter((a) => a.unit_id !== unit.id)
    .slice(0, 5);
  if (recentSitting.length > 0) {
    const trajLines = recentSitting.map((a) => {
      const age = fmtShortAge(now - a.updated_at);
      const uRec = state.units[a.unit_id];
      const label = (uRec?.text ?? a.prompt).replace(/\s+/g, " ").trim().slice(0, 110);
      const outcome = a.grade ? `grade=${a.grade}` : a.status;
      const assist = a.assistance_count > 0 ? `, ${a.assistance_count}a` : "";
      const postNote = (a.post_turns?.length ?? 0) > 0 ? `, ${a.post_turns!.length} post-rep` : "";
      return `- [attempt:${a.attempt_id} unit:${a.unit_id}] ${age} [${outcome}${assist}${postNote}] ${label}`;
    });
    sections.push(`<sitting_trajectory window="last_3h">\n${trajLines.join("\n")}\n</sitting_trajectory>`);
  }

  const neighborhood = buildRelatedEvidenceContext(state, unit, now, 5);
  if (neighborhood.length > 0) {
    sections.push(`<conceptual_neighborhood>\n${neighborhood.map((x) => `- ${x}`).join("\n")}\n</conceptual_neighborhood>`);
  }

  return sections.join("\n\n");
}

function buildUnitPromptHistoryContext(
  state: State,
  store: ReturnType<Stores["get"]>,
  unit: Unit,
  now: number,
): string | undefined {
  const lines: string[] = [];
  const pastAttempts = store
    .listUnitAttempts(unit.id, 2)
    .filter((a) => a.first_attempt.trim() || a.turns.length > 0);
  if (pastAttempts.length > 0) {
    const a = pastAttempts[0]!;
    const age = fmtShortAge(now - a.updated_at);
    const snippet = (a.first_attempt || a.turns[0]?.user || "").replace(/\s+/g, " ").trim().slice(0, 140);
    lines.push(`Last attempt (${age}, ${a.grade ?? a.status}, ${a.assistance_count} assists): "${snippet}"`);
  }
  const origin = store.findUnitOriginExploration(unit.id);
  if (origin) {
    const excerpt = [origin.user_excerpt, origin.last_user_excerpt].filter(Boolean).join(" … ").slice(0, 220);
    lines.push(`Origin exploration "${origin.title}"${excerpt ? `: ${excerpt}` : ""}`);
  }
  const neighbors = buildRelatedEvidenceContext(state, unit, now, 2);
  if (neighbors.length > 0) {
    lines.push(`Related context: ${neighbors.join(" | ")}`);
  }
  const activeNotes = store.listDiagnosticNotes("active", unit.id).slice(0, 2);
  if (activeNotes.length > 0) {
    lines.push(
      `Known recurring slips/confusions to target with contrast/fix_bug (NEVER leak in setup): ${activeNotes.map((n) => `[${n.kind}] ${n.claim}`).join(" | ")}`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Converts a clarification's help_level into durable assistance units (solution = 2 -> guarantees grade="again" on close). */
export function assistanceIncrementForHelpLevel(level: ClarifyHelpLevel, substantiveHelp: boolean): number {
  if (level === "solution") return 2;
  if (level === "hint" || level === "step" || level === "unknown") return 1;
  return substantiveHelp ? 1 : 0;
}

/**
 * Single server-owned grade policy shared across both initial `/api/drill/check` and `/api/drill/followup`.
 * Ensures identical assistance histories always yield identical spaced-repetition grades.
 */
export function resolveEffectiveGrade(args: {
  rawGrade: Grade;
  showPivot: boolean;
  storedAssistance: number;
  clientHints: number;
  priorGradedMisses: number;
}): { finalGrade: Grade; effectiveHints: number } {
  const effectiveHints = Math.max(0, args.storedAssistance, args.clientHints, args.priorGradedMisses);
  if (args.showPivot) {
    return { finalGrade: "again", effectiveHints: Math.max(1, effectiveHints) };
  }
  if (effectiveHints >= 2 || args.priorGradedMisses >= 2) {
    return { finalGrade: "again", effectiveHints };
  }
  if ((effectiveHints >= 1 || args.priorGradedMisses >= 1) && (args.rawGrade === "good" || args.rawGrade === "easy")) {
    return { finalGrade: "hard", effectiveHints };
  }
  return { finalGrade: args.rawGrade, effectiveHints };
}

/** Stamps the actual committed coach question onto `decision.nextState.lastQuestion` atomically at turn commit. */
function finalizeCommittedAttemptState(
  decision: ServerTurnDecision | undefined,
  coachMessage: string,
  turnId: string,
): AttemptState | undefined {
  if (!decision) return undefined;
  if (decision.directive.kind === "ask_one") {
    return {
      ...decision.nextState,
      lastQuestion: {
        turnId,
        criterionId: decision.directive.criterionId,
        text: coachMessage.trim(),
      },
    };
  }
  return {
    ...decision.nextState,
    lastQuestion: decision.closed ? null : decision.nextState.lastQuestion,
  };
}
const HEARTBEAT_MS = 20_000;
const PAGE = 2_000;

export interface AppOptions {
  registry: Registry;
  stores: Stores;
  /** The built web app. Without it the server answers the API only. */
  webRoot?: string | undefined;
  /** Local RWKV-Instant memory engine (sm72e25). Falls back to FSRS when absent. */
  rwkv?: RwkvInstantEngine | null | undefined;
  /** Live LLM judge & coach for micro-production reps, explorations, and Dreaming. */
  judge?: FastJudge | undefined;
  /** Optional passive latency log (`perf.jsonl`). */
  perf?: PerfLog | undefined;
  /** Optional data directory for persisting chapter/source frontiers. */
  dataDir?: string | undefined;
  /** Optional canonical MyelinToolRegistry (shared by internal loopback MCP and external /mcp). */
  toolRegistry?: MyelinToolRegistry | undefined;
}

/** The device recorded on fast drill probes and learner-created units. */
export const DRILL_DEVICE = "server:drill";

type Session = { user: User; device: Device };
type Env = { Variables: { session: Session } };

/** Event types a device may append. Everything else is written by the server. */
export function clientMayWrite(e: { type?: unknown; payload?: unknown }): boolean {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  switch (e.type) {
    case "message.added":
      return p.author === "learner";
    case "unit.reworded":
      return p.by === "learner";
    case "page.created":
      return p.probe === undefined || p.probe === null;
    case "page.edited":
    case "activity.signal":
      return true;
    default:
      return false;
  }
}

const isHttps = (c: Context) => (c.req.header("x-forwarded-proto") ?? new URL(c.req.url).protocol.replace(":", "")) === "https";

function exercisePromptParts(
  exercise: { v2?: ExerciseV2 | null } | ExerciseV2 | null | undefined,
): {
  prompt_setup?: string;
  prompt_requests?: string[];
  deliverable?: Deliverable;
  artifact?: ExerciseArtifact;
  arc?: ExerciseArcMeta;
} {
  const v2 = exercise && "public" in exercise ? exercise : exercise?.v2;
  if (!v2?.public) return {};
  const setup = v2.public.setup.trim();
  const reqs = v2.public.requests.map((r) => r.text.trim()).filter(Boolean);
  const deliverable = v2.public.requests[0]?.deliverable;
  const artifact = v2.public.artifact;
  const arc = v2.public.arc;
  if (!setup && reqs.length === 0 && !artifact && !arc) return {};
  return {
    ...(setup ? { prompt_setup: setup } : {}),
    ...(reqs.length > 0 ? { prompt_requests: reqs } : {}),
    ...(deliverable ? { deliverable } : {}),
    ...(artifact ? { artifact } : {}),
    ...(arc ? { arc } : {}),
  };
}

function evidenceClassForExercise(
  ex: ExerciseV2 | null | undefined,
  depth: Depth,
  hints: number,
): EvidenceClass {
  const mod = ex?.modality;
  if (mod === "mcq") return "recognition";
  if (mod === "fill_steps" || mod === "faded_skeleton") return "scaffolded";
  if (mod === "spot_flaw") {
    return depth === "rebuild" || depth === "use" || hints > 0 ? "scaffolded" : "independent";
  }
  return "independent";
}

function parseAllowedPlannedFormat(raw: unknown): RepModality | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim();
  if (
    v === "direct" ||
    v === "contrast" ||
    v === "fill_steps" ||
    v === "spot_flaw" ||
    v === "faded_skeleton" ||
    v === "fix_bug"
  ) {
    return v;
  }
  return undefined;
}

function validateClientPlannedFormat(
  u: Unit,
  state: State,
  depth: Depth,
  requested: RepModality | undefined,
  fallback: RepModality,
): RepModality {
  if (!requested) return fallback;
  const pendingMcq = hasPendingMcqProductionCheck(u, state);
  if (requested === "fill_steps") {
    return !pendingMcq && getFillStepsEligibility(u, depth).eligible ? "fill_steps" : fallback;
  }
  if (requested === "spot_flaw") {
    const allowedDepth = !pendingMcq || depth === "explain" || depth === "recall";
    return allowedDepth && getSpotFlawEligibility(u, depth).eligible ? "spot_flaw" : fallback;
  }
  if (requested === "faded_skeleton") {
    return pendingMcq ? "direct" : "faded_skeleton";
  }
  return requested;
}

function parseArcFormatsParam(raw: unknown): Record<string, RepModality> | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed as Record<string, unknown>)
          .map(([k, v]) => [k.trim(), parseAllowedPlannedFormat(v)] as const)
          .filter((e): e is [string, RepModality] => Boolean(e[0] && e[1]));
        return entries.length > 0 ? Object.fromEntries(entries) : undefined;
      }
    } catch {
      const entries = trimmed
        .split(",")
        .map((pair) => {
          const [k, v] = pair.split(":");
          return [k?.trim() ?? "", parseAllowedPlannedFormat(v)] as const;
        })
        .filter((e): e is [string, RepModality] => Boolean(e[0] && e[1]));
      return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    }
    return undefined;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>)
      .map(([k, v]) => [k.trim(), parseAllowedPlannedFormat(v)] as const)
      .filter((e): e is [string, RepModality] => Boolean(e[0] && e[1]));
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  return undefined;
}

export function createApp({ registry, stores, webRoot, rwkv, judge = new FastJudge(), perf, dataDir, toolRegistry }: AppOptions): Hono<Env> {
  const app = new Hono<Env>();
  judge.setPromptCacheStore({
    get(userId, cacheKey) {
      const rec = stores.get(userId).getCachedPromptPayload(cacheKey);
      if (!rec) return null;
      const p = rec.payload;
      const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
      if (!prompt) return null;
      const modality =
        typeof p.modality === "string" &&
        ["direct", "fix_bug", "faded_skeleton", "fill_steps", "spot_flaw", "contrast", "synthesis", "mcq"].includes(
          p.modality,
        )
          ? (p.modality as RepModality)
          : undefined;
      if (modality === "mcq") {
        const validMcq = validateMcqSpec(p.mcq);
        if (!validMcq) return null;
        return { prompt, modality: "mcq", mcq: validMcq };
      }
      const exercise = parseStoredExerciseV2(rec.exercise ?? p.exercise) ?? undefined;
      if (!exercise && cacheKey.startsWith(`${PROMPT_POLICY_VERSION}:`)) return null;
      return {
        prompt,
        ...(typeof p.crux === "string" && p.crux.trim() ? { crux: p.crux.trim() } : {}),
        ...(typeof p.starter === "string" && p.starter.trim() ? { starter: p.starter.trim() } : {}),
        ...(modality ? { modality } : {}),
        ...(exercise ? { exercise } : {}),
      };
    },
    set(userId, cacheKey, meta, entry) {
      const exerciseId = entry.exercise?.id ?? uuidv7();
      stores.get(userId).saveCachedPromptPayload({
        exerciseId,
        cacheKey,
        unitId: meta.unitId,
        depth: meta.depth,
        modality: meta.modality,
        exercise: entry.exercise ?? null,
        payload: {
          prompt: entry.prompt,
          ...(entry.crux ? { crux: entry.crux } : {}),
          ...(entry.starter ? { starter: entry.starter } : {}),
          ...(entry.modality ? { modality: entry.modality } : {}),
          ...(entry.mcq ? { mcq: entry.mcq } : {}),
        },
      });
    },
    supersedeUnit(userId, unitId) {
      stores.get(userId).supersedeCachedPromptsForUnit(unitId);
    },
  });
  const mcpRegistry = toolRegistry ?? new MyelinToolRegistry(stores, rwkv);
  const externalMcpAuth = createExternalMcpAuthenticator(registry);
  const perfLog = perf ?? (dataDir ? new PerfLog(join(dataDir, "perf.jsonl")) : undefined);
  const frontiers = new FrontierStore(dataDir ? join(dataDir, "frontiers.json") : undefined);
  const dreamingUsers = new Set<string>();
  const idleDreamTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const AUTO_DREAM_IDLE_MS = 30 * 60_000;
  const AUTO_DREAM_MIN_PROBES = 8;

  const learnerMemoryOf = (store: ReturnType<Stores["get"]>): string | undefined => {
    const content = store.getAgentMemory("learner")?.content.trim();
    return content || undefined;
  };

  /** Appends cycle-safe `unit.linked` events staged via `link_prerequisite` inside an active transaction. */
  const appendStagedPrereqLinks = (
    store: ReturnType<Stores["get"]>,
    links: { unit_id: string; prerequisite_id: string }[] | undefined,
    baseNow: number,
  ): void => {
    if (!links || links.length === 0) return;
    let offset = 20;
    const eventsToAppend: unknown[] = [];
    for (const l of links) {
      const target = resolveUnit(store.state, l.unit_id);
      const prereq = resolveUnit(store.state, l.prerequisite_id);
      if (!target || target.status !== "active" || target.observe_only) continue;
      if (!prereq || prereq.status !== "active" || prereq.observe_only || prereq.id === target.id) continue;
      if (target.rests_on.includes(prereq.id)) continue;
      if (reachesPrerequisite(store.state, prereq.id, target.id)) continue;
      eventsToAppend.push(
        makeEvent(
          "unit.linked",
          { unit_id: target.id, rests_on: [...target.rests_on, prereq.id] },
          { id: uuidv7(baseNow + offset++), device_id: DRILL_DEVICE, ts: baseNow + offset },
        ),
      );
    }
    if (eventsToAppend.length > 0) store.append(eventsToAppend);
  };

  const countMeaningfulEventsSince = (store: ReturnType<Stores["get"]>, afterSeq: number): number => {
    const evs = store.read(afterSeq, 500);
    return evs.filter(
      (e) =>
        e.type === "unit.probed" ||
        e.type === "unit.found" ||
        e.type === "unit.reworded" ||
        e.type === "unit.observed",
    ).length;
  };

  async function runDreamForUser(
    userId: string,
    store: ReturnType<Stores["get"]>,
    opts: { force?: boolean } = {},
  ): Promise<{ memory: AgentMemoryRecord; log: DreamLogRecord | null; skipped?: boolean }> {
    store.catchUp();
    const existing = store.getAgentMemory("learner");
    const fromSeq = existing?.last_dream_seq ?? 0;
    const toSeq = store.head;
    const sinceAt = existing?.last_dream_at ?? 0;

    if (dreamingUsers.has(userId)) {
      return {
        memory: existing ?? {
          key: "learner",
          content: "",
          last_dream_seq: 0,
          last_dream_at: 0,
          dream_count: 0,
          updated_at: 0,
          updated_by: "dream",
        },
        log: null,
        skipped: true,
      };
    }

    const pendingProbes = store
      .read(fromSeq, 500)
      .filter((e) => e.type === "unit.probed").length;
    const dreamCheckpoint = store.getConsumerCheckpoint("dream") ?? 0;
    const dreamWatermark = store.latestLearningChangeSeq();
    const pendingChanges = store
      .listLearningChanges(dreamCheckpoint, 500)
      .filter((ch) => ch.reason !== "memory.dream" && ch.reason !== "attempt.abandoned");
    const postRepChangeCount = pendingChanges.filter((ch) => ch.reason === "attempt.post_turn").length;
    const newCrystallizedCount = pendingChanges.filter(
      (ch) => ch.reason === "exploration.saved" || ch.reason === "briefing.saved",
    ).length;
    const recentExplorations = store
      .listExplorations(true)
      .filter((e) => (opts.force ? true : e.updated_at > sinceAt))
      .slice(0, 6);
    if (
      !opts.force &&
      pendingProbes < AUTO_DREAM_MIN_PROBES &&
      postRepChangeCount < 2 &&
      newCrystallizedCount === 0 &&
      recentExplorations.length === 0
    ) {
      return {
        memory: existing ?? {
          key: "learner",
          content: "",
          last_dream_seq: fromSeq,
          last_dream_at: sinceAt,
          dream_count: 0,
          updated_at: 0,
          updated_by: "learner",
        },
        log: null,
        skipped: true,
      };
    }

    dreamingUsers.add(userId);
    try {
      const now = Date.now();
      const state = store.state;
      const { scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
      const activeUnits = Object.values(state.units).filter((u) => u.status === "active" && !u.observe_only);

      const directReviews = new Map<string, number>();
      for (const ev of Object.values(state.evidence)) {
        if (ev.source === "probe") {
          directReviews.set(ev.unit_id, (directReviews.get(ev.unit_id) ?? 0) + 1);
        }
      }

      const masteredUnits = activeUnits
        .map((u) => ({ u, s: scores.get(u.id), rev: directReviews.get(u.id) ?? 0 }))
        .filter(({ rev, s }) => rev >= 2 && (s?.p_imm ?? 0) >= 0.88)
        .sort((a, b) => (b.s?.p_imm ?? 0) - (a.s?.p_imm ?? 0))
        .slice(0, 25)
        .map(({ u, s, rev }) => ({ text: u.text, topic: u.topic, p_imm: s?.p_imm ?? 0, reviews: rev }));

      const shakyUnits = activeUnits
        .map((u) => ({ u, s: scores.get(u.id), rev: directReviews.get(u.id) ?? 0 }))
        .filter(({ rev, s }) => rev > 0 && (s?.p_imm ?? 0) < 0.78)
        .sort((a, b) => (a.s?.p_imm ?? 0) - (b.s?.p_imm ?? 0))
        .slice(0, 20)
        .map(({ u, s, rev }) => ({ text: u.text, topic: u.topic, p_imm: s?.p_imm ?? 0, reviews: rev }));

      const rawRecentAttempts = store.listRecentAttempts(opts.force ? 0 : sinceAt, 12);
      const validStruggleAttemptIds = new Set(
        rawRecentAttempts
          .filter((a) => a.grade === "again" || a.grade === "hard" || a.status === "abandoned")
          .map((a) => a.attempt_id),
      );
      const attempts = rawRecentAttempts.map((a) => ({
        attempt_id: a.attempt_id,
        unit_id: a.unit_id,
        prompt: a.prompt,
        unitText: state.units[a.unit_id]?.text ?? a.prompt,
        grade: a.grade,
        status: a.status,
        turns: a.turns.filter((t) => !t.failed).map((t) => ({ user: t.user, coach: t.coach })),
        ...(a.post_turns && a.post_turns.length > 0
          ? { postTurns: a.post_turns.filter((t) => !t.failed).map((t) => ({ user: t.user, coach: t.coach })) }
          : {}),
      }));

      const recentEvents = store.read(opts.force ? Math.max(0, toSeq - 400) : fromSeq, 400);
      const recentOverrides: { unitText: string; grade: string; note: string | null }[] = [];
      for (const ev of recentEvents) {
        if (ev.type === "unit.probed" && "corrects" in ev.payload) {
          recentOverrides.push({
            unitText: state.units[ev.payload.unit_id]?.text ?? ev.payload.unit_id,
            grade: ev.payload.grade,
            note: ev.payload.note ?? null,
          });
        }
      }

      // Pass direct unit probe count (`directReviews`) — never synthetic FIRe counts — and full untruncated text.
      const allUnitsCatalog = activeUnits.slice(0, 80).map((u) => {
        const s = scores.get(u.id);
        return {
          id: u.id,
          text: u.text,
          kind: u.kind,
          topic: u.topic,
          rests_on: u.rests_on,
          p_imm: s?.p_imm ?? 0,
          reviews: directReviews.get(u.id) ?? 0,
        };
      });

      const activeDiagnostics = store.listDiagnosticNotes("active").map((n) => ({
        id: n.id,
        kind: n.kind,
        unit_ids: n.unit_ids,
        claim: n.claim,
      }));

      const dreamed = await judge.dream({
        currentMemory: existing?.content ?? "",
        updatedBy: existing?.updated_by ?? "learner",
        masteredUnits,
        shakyUnits,
        allUnits: allUnitsCatalog,
        activeDiagnostics,
        recentAttempts: attempts,
        recentExplorations: recentExplorations.map((e) => ({
          title: e.title,
          turns: e.turns.map((t) => ({
            user: t.user,
            coach: t.coach,
            ...(t.added ? { added: t.added.map((u) => ({ text: u.text })) } : {}),
          })),
        })),
        recentOverrides,
      });

      // Dream v2 Sleep-Time Compiler split write authority:
      // 1. NEVER auto-retire mastered units.
      // 2. NEVER auto-execute destructive merges or splits.
      // 3. NEVER overwrite human-owned learner.md content.
      // 4. Auto-apply ONLY strictly additive, cycle-safe `unit.linked` edges on active units.
      let linkedCount = 0;
      let diagCount = 0;
      let proposalCount = 0;
      let evOffset = 1;

      for (const l of dreamed.links ?? []) {
        const liveState = store.state;
        const target = resolveUnit(liveState, l.unit_id);
        if (!target || target.status !== "active" || target.observe_only) continue;
        const nextRestsOn = new Set(target.rests_on);
        let addedAny = false;
        for (const pid of l.rests_on) {
          const p = resolveUnit(liveState, pid);
          if (!p || p.status !== "active" || p.observe_only || p.id === target.id) continue;
          if (nextRestsOn.has(p.id)) continue;
          if (reachesPrerequisite(liveState, p.id, target.id)) continue; // prevent DAG cycles
          nextRestsOn.add(p.id);
          addedAny = true;
        }
        if (!addedAny) continue;
        const ev = makeEvent(
          "unit.linked",
          { unit_id: target.id, rests_on: [...nextRestsOn] },
          { id: uuidv7(now + evOffset++), device_id: DRILL_DEVICE, ts: now + evOffset },
        );
        store.append([ev]);
        linkedCount++;
      }

      const promotedClaims: string[] = [];
      for (const d of dreamed.diagnostic_notes ?? []) {
        const validUnits = d.unit_ids.filter((uid) => {
          const u = resolveUnit(store.state, uid);
          return Boolean(u && u.status === "active" && !u.observe_only);
        });
        const validEvidence = d.evidence_attempt_ids.filter((aid) => validStruggleAttemptIds.has(aid));
        if (validUnits.length === 0 || validEvidence.length === 0) continue;
        const saved = store.upsertDiagnosticNote({
          kind: d.kind,
          unit_ids: validUnits,
          evidence_attempt_ids: validEvidence,
          claim: d.claim,
          now,
        });
        if (saved) {
          diagCount++;
          promotedClaims.push(saved.claim);
        }
      }

      for (const p of dreamed.proposals ?? []) {
        const saved = store.addDreamProposal({
          kind: p.kind,
          payload: p.payload,
          rationale: p.rationale,
          evidence_refs: p.evidence_refs,
          now,
        });
        if (saved) proposalCount++;
      }

      const compilerNotes: string[] = [];
      if (linkedCount > 0) compilerNotes.push(`linked ${linkedCount} prereq${linkedCount === 1 ? "" : "s"}`);
      if (diagCount > 0) compilerNotes.push(`recorded ${diagCount} diagnostic note${diagCount === 1 ? "" : "s"}`);
      if (proposalCount > 0) compilerNotes.push(`queued ${proposalCount} proposal${proposalCount === 1 ? "" : "s"}`);
      const finalSummary =
        compilerNotes.length > 0 ? `${dreamed.summary} (${compilerNotes.join(", ")}.)` : dreamed.summary;

      // Preserve human-owned learner.md content and authorship untouched!
      const updated: AgentMemoryRecord = {
        key: "learner",
        content: existing?.content ?? "",
        last_dream_seq: store.head,
        last_dream_at: now,
        dream_count: (existing?.dream_count ?? 0) + 1,
        updated_at: existing?.updated_at ?? now,
        updated_by: existing?.updated_by ?? "learner",
      };
      const log: DreamLogRecord = {
        id: uuidv7(now),
        from_seq: fromSeq,
        to_seq: store.head,
        summary: finalSummary,
        promoted: promotedClaims,
        graduated: dreamed.graduated,
        created_at: now,
      };
      store.runInTransaction(() => {
        store.saveAgentMemory(updated);
        store.addDreamLog(log);
        store.setConsumerCheckpoint("dream", dreamWatermark, now);
      });

      // Sleep-Time Compute: pre-warm personalized exercises for top upcoming due units (next 18h)
      // grounded in active diagnostic_notes (0ms hot-path latency, zero grading impact).
      if (judge.enabled) {
        const postState = store.state;
        const postScores = scoreAll(postState, store.scheduler, now + 50, store.listUnitDueOverrides()).scores;
        const postActive = Object.values(postState.units).filter((u) => u.status === "active" && !u.observe_only);
        const upcoming18h = rankDrillCandidates(
          postActive.filter((u) => isScoreDueWithin(postScores.get(u.id), 18 * 3_600_000)),
          postState,
          postScores,
        ).slice(0, 4);
        if (upcoming18h.length > 0) {
          const mem = learnerMemoryOf(store);
          judge.warmPrompts(
            upcoming18h.map((item) => {
              const d = pickDrillDepth(item, postState);
              const ro = item.rests_on.map((id) => postState.units[id]?.text ?? id);
              const st = unitExposureStats(postState, item.id, d, now + 50);
              const m = pickRepModality(item, postState, d);
              return {
                userId,
                unit: item,
                restsOn: ro,
                depth: d,
                variant: st.depthExposures,
                priorPrompts: st.priorPrompts,
                delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
                learnerMemory: mem,
                situationalContext: buildUnitPromptHistoryContext(postState, store, item, now + 50),
                modality: m,
              };
            }),
          );
        }
      }

      return { memory: updated, log };
    } finally {
      dreamingUsers.delete(userId);
    }
  }

  function scheduleIdleDream(userId: string, store: ReturnType<Stores["get"]>): void {
    if (process.env.VITEST || process.env.MYELIN_AUTO_DREAM === "0" || !judge.enabled) return;
    const prev = idleDreamTimers.get(userId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      idleDreamTimers.delete(userId);
      void runDreamForUser(userId, store, { force: false }).catch((err) => {
        console.error("[dream] idle consolidation failed:", err instanceof Error ? err.message : err);
      });
    }, AUTO_DREAM_IDLE_MS);
    t.unref?.();
    idleDreamTimers.set(userId, t);
  }

  app.use("*", async (c, next) => {
    await next();
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
  });

  // External HTTP MCP endpoint (Streamable HTTP over Bearer agent tokens — NEVER accepts browser cookies).
  app.all("/mcp", (c) =>
    handleMcpWebRequest(c.req.raw, {
      registry: mcpRegistry,
      authenticate: externalMcpAuth,
      requireLoopbackHost: false,
    }),
  );

  // Writes must come from this origin as JSON. With a SameSite=Strict cookie this rules out CSRF.
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET") {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== c.req.header("host")) return c.json({ error: "cross-origin request" }, 403);
      if (!c.req.header("content-type")?.startsWith("application/json")) return c.json({ error: "send JSON" }, 415);
    }
    await next();
  });
  app.use("/api/*", bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: "request too large" }, 413) }));

  app.post("/api/login", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const raw = typeof body?.token === "string" ? body.token.trim() : "";
    // Accept a pasted link as well as a bare token.
    const token = raw.match(/\/login\/([A-Za-z0-9_-]+)/)?.[1] ?? raw;
    try {
      const { user, device, deviceToken } = registry.redeemLink(token, c.req.header("user-agent") ?? null);
      setCookie(c, COOKIE, deviceToken, { httpOnly: true, sameSite: "Strict", secure: isHttps(c), path: "/", maxAge: COOKIE_MAX_AGE });
      return c.json({ user: { id: user.id, name: user.name }, device_id: device.id });
    } catch (e) {
      if (e instanceof RegistryError) return c.json({ error: "That link has already been used or is not valid." }, 401);
      throw e;
    }
  });

  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/login") return next();
    const token = getCookie(c, COOKIE);
    const session = token ? registry.authenticate(token) : null;
    if (!session) {
      if (token) deleteCookie(c, COOKIE, { path: "/" });
      return c.json({ error: "not signed in" }, 401);
    }
    c.set("session", session);
    await next();
  });

  app.get("/api/me", (c) => {
    const { user, device } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    return c.json({ user: { id: user.id, name: user.name }, device_id: device.id, head: store.head });
  });

  // External MCP agent credential management (scoped strictly to the signed-in learner).
  app.get("/api/agent-tokens", (c) => {
    const { user } = c.get("session");
    return c.json({ tokens: registry.listAgentTokens(user.id) });
  });

  app.post("/api/agent-tokens", async (c) => {
    const { user } = c.get("session");
    const body = (await c.req.json().catch(() => null)) as { label?: string; grants?: string[] } | null;
    const label = typeof body?.label === "string" && body.label.trim() ? body.label.trim() : "external-agent";
    const allowedGrants = new Set(["read:memory", "read:graph", "read:thread", "read:snapshot", "unit:upsert", "graph:link", "habit:note"]);
    const requestedGrants = Array.isArray(body?.grants)
      ? body.grants.filter((g): g is string => typeof g === "string" && allowedGrants.has(g))
      : undefined;
    const issued = registry.issueAgentToken(user.id, label, requestedGrants && requestedGrants.length > 0 ? requestedGrants : undefined);
    return c.json({ token: issued.token, record: issued.record });
  });

  app.delete("/api/agent-tokens/:id", (c) => {
    const { user } = c.get("session");
    const ok = registry.revokeAgentToken(c.req.param("id"), user.id);
    if (!ok) return c.json({ error: "token not found" }, 404);
    return c.json({ ok: true });
  });

  app.get("/api/events", (c) => {
    const { user } = c.get("session");
    const after = Math.max(0, Number(c.req.query("after") ?? 0) || 0);
    const limit = Math.min(PAGE, Math.max(1, Number(c.req.query("limit") ?? PAGE) || PAGE));
    const store = stores.get(user.id);
    store.catchUp();
    return c.json({ events: store.read(after, limit), head: store.head });
  });

  app.post("/api/events", async (c) => {
    const { user, device } = c.get("session");
    const body = (await c.req.json().catch(() => null)) as { events?: unknown } | null;
    const events = body?.events;
    if (!Array.isArray(events) || events.length === 0 || events.length > 500) return c.json({ error: "send {events: [...]}, 1 to 500" }, 400);
    for (const [i, e] of events.entries()) {
      if (typeof e !== "object" || e === null) return c.json({ error: `event ${i}: not an object` }, 400);
      const ev = e as { device_id?: unknown; type?: unknown };
      if (ev.device_id !== device.id) return c.json({ error: `event ${i}: device_id must be this device` }, 400);
      if (!clientMayWrite(ev)) return c.json({ error: `event ${i}: a device may not append ${String(ev.type)}` }, 403);
    }
    try {
      const results = stores.get(user.id).append(events);
      for (let i = 0; i < events.length; i++) {
        const ev = events[i] as { type?: unknown; payload?: { unit_id?: unknown } } | undefined;
        if (ev?.type === "unit.reworded" && typeof ev.payload?.unit_id === "string" && ev.payload.unit_id.trim()) {
          const uid = ev.payload.unit_id.trim();
          judge.invalidateUnitCache(uid, user.id);
          stores.get(user.id).abandonUntouchedActiveAttempts(uid);
        }
      }
      return c.json({ results });
    } catch (e) {
      if (e instanceof ConflictError) return c.json({ error: e.message }, 409);
      if (e instanceof StaleError) return c.json({ error: e.message, stale: true }, 409);
      if (e instanceof EventError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  // Every event after `after` (or Last-Event-ID), then each new one as it is appended.
  // The SSE id is the event's seq, so a reconnecting EventSource resumes where it stopped.
  app.get("/api/stream", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const after = Math.max(0, Number(c.req.header("last-event-id") ?? c.req.query("after") ?? 0) || 0);
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      const queue: Appended[] = [];
      let wake: (() => void) | null = null;
      const nudge = () => {
        wake?.();
        wake = null;
      };
      // Subscribe and read the backlog in the same tick, so nothing appended in between is missed.
      store.catchUp();
      const unsubscribe = store.subscribe((fresh) => {
        for (const e of fresh) queue.push(e);
        nudge();
      });
      stream.onAbort(() => {
        unsubscribe();
        nudge();
      });
      let last = after;
      let backlog = store.read(last, PAGE);
      while (backlog.length > 0 && !stream.aborted) {
        for (const e of backlog) {
          await stream.writeSSE({ id: String(e.seq), event: "event", data: JSON.stringify(e) });
          last = e.seq;
        }
        backlog = backlog.length === PAGE ? store.read(last, PAGE) : [];
      }
      await stream.writeSSE({ event: "ready", data: JSON.stringify({ head: last }) });
      try {
        while (!stream.aborted) {
          while (queue.length > 0 && !stream.aborted) {
            const e = queue.shift()!;
            if (e.seq <= last) continue;
            await stream.writeSSE({ id: String(e.seq), event: "event", data: JSON.stringify(e) });
            last = e.seq;
          }
          if (stream.aborted) break;
          const timedOut = await new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(true), HEARTBEAT_MS);
            wake = () => {
              clearTimeout(t);
              resolve(false);
            };
          });
          if (timedOut && !stream.aborted) await stream.write(": heartbeat\n\n");
        }
      } finally {
        unsubscribe();
      }
    });
  });

  // --- Fast Micro-Production Drill (RWKV-Instant + ExerciseV2 Coach) ---

  const schedulerName = (fallback: string) => rwkv ? `${rwkv.name}+fsrs85` : fallback;

  function scoreAll(
    state: State,
    scheduler: { name: string; recall(m: Unit["memory"], at: number): number },
    now: number,
    dueOverrides?: ReadonlyMap<string, { due_at: number; created_at: number }>,
  ): { scheduler: string; scores: Map<string, RwkvUnitScore> } {
    const calibrated = computeCalibratedIntervals(state, now, dueOverrides);
    const hasIndependentProdFor = (u: Unit | undefined) =>
      Boolean(u && u.evidence.some((id) => isIndependentProductionProbe(state.evidence[id])));
    if (rwkv) {
      const rwkvScores = rwkv.scoreUnits(state, now);
      for (const [id, s] of rwkvScores) {
        const cal = calibrated.get(id);
        if (cal) {
          // Keep RWKV's fine-grained p_imm for within-due priority ordering, while using
          // calibrated FSRS-6 (R=0.85, Build-gear-aware, >=4h floor) for due/next_in_ms spacing.
          // - When implicit DAG credit, standalone MCQ, or scaffolded rep refreshed an already-proven unit,
          //   reconcile p_imm with calibrated FSRS recall.
          // - When a brand-new unit only has a clean standalone MCQ or scaffolded pass (no independent pass yet),
          //   cap p_imm at 0.84 (< 0.85 so it stays weak for hasWeakPrereq and not solid, yet >= 0.78 when fresh
          //   so it does not falsely pollute shaky/atRisk counters or outrank genuine lapses).
          if (cal.refreshed_via_implicit_or_mcq && cal.next_in_ms > 0) {
            s.p_imm = Math.max(s.p_imm, cal.fsrs_recall);
          } else if (cal.reviews > 0 && !hasIndependentProdFor(state.units[id]) && cal.schedule_kind !== "lapse") {
            s.p_imm = Math.max(s.p_imm, Math.min(0.84, cal.fsrs_recall));
          }
          s.next_in_ms = cal.next_in_ms;
          s.reviews = cal.reviews;
          s.scheduled_interval_ms = cal.scheduled_interval_ms;
          s.schedule_kind = cal.schedule_kind;
        }
      }
      return { scheduler: schedulerName(scheduler.name), scores: rwkvScores };
    }
    const scores = new Map<string, RwkvUnitScore>();
    for (const u of Object.values(state.units)) {
      if (u.status === "split" || u.status === "merged" || u.observe_only) continue;
      const cal = calibrated.get(u.id);
      const hasIndependentProd = hasIndependentProdFor(u);
      const p =
        cal && cal.reviews > 0
          ? hasIndependentProd
            ? cal.fsrs_recall
            : cal.schedule_kind !== "lapse"
              ? Math.min(0.84, cal.fsrs_recall)
              : 0
          : u.memory_reviews > 0 && hasIndependentProd
            ? scheduler.recall(u.memory, now)
            : 0;
      const due = cal ? cal.next_in_ms : typeof u.memory.due === "number" ? Math.max(0, u.memory.due - now) : null;
      scores.set(u.id, {
        unit_id: u.id,
        p_imm: p,
        p_rating: [1 - p, 0, p, 0],
        next_in_ms: due,
        reviews: cal?.reviews ?? u.memory_reviews,
        scheduled_interval_ms: cal?.scheduled_interval_ms ?? null,
        schedule_kind: cal?.schedule_kind ?? "first",
      });
    }
    return { scheduler: scheduler.name, scores };
  }

  function latencyTrend(state: State, u: Unit): { prev_ms: number | null; first_ms: number | null } {
    const times = u.evidence
      .map((id) => state.evidence[id])
      .filter((ev) => isIndependentProductionProbe(ev) && ev.grade !== "again" && ev.latency_ms !== null)
      .map((ev) => ev!.latency_ms!);
    if (times.length === 0) return { prev_ms: null, first_ms: null };
    return { first_ms: times[0]!, prev_ms: times.at(-1)! };
  }

  /** Extracts server-frozen synthesis companion IDs; legacy v2 records without `bundled_unit_ids` require a mapped criterion. */
  function extractStoredBundledIds(ex: StoredDrillExercise | null | undefined, primaryUnitId: string): string[] | null {
    if (!ex) return null;
    if (Array.isArray(ex.bundled_unit_ids)) {
      return ex.bundled_unit_ids.filter((id) => typeof id === "string" && id && id !== primaryUnitId);
    }
    if (ex.v2) {
      return ex.v2.unitIds.filter(
        (id) => id !== primaryUnitId && ex.v2!.required.some((c) => c.unitId === id),
      );
    }
    return null;
  }

  function activeHabits(state: State): Unit[] {
    return Object.values(state.units).filter((u) => u.status === "active" && u.observe_only);
  }

  /**
   * Discriminative interleaving for due review items (`reviews >= 1`): greedily spaces out
   * adjacent units that share the same normalized topic (within a small lookahead window)
   * so siblings don't leak context back-to-back, while preserving topological order for new units.
   */
  function interleaveDueCandidates(
    ordered: Unit[],
    scores: Map<string, RwkvUnitScore>,
    dueIds: ReadonlySet<string>,
  ): Unit[] {
    const dueReview: Unit[] = [];
    const dueNew: Unit[] = [];
    const notDue: Unit[] = [];
    for (const u of ordered) {
      if (!dueIds.has(u.id)) {
        notDue.push(u);
      } else if ((scores.get(u.id)?.reviews ?? 0) === 0) {
        dueNew.push(u);
      } else {
        dueReview.push(u);
      }
    }
    if (dueReview.length <= 2) return ordered;
    const normTopic = (u: Unit) => (u.topic ?? "").trim().toLowerCase();
    const pool = [...dueReview];
    const interleaved: Unit[] = [];
    let prevTopic = "";
    while (pool.length > 0) {
      let pickIdx = 0;
      if (prevTopic && prevTopic !== "general") {
        const limit = Math.min(pool.length, 12);
        for (let i = 0; i < limit; i++) {
          const t = normTopic(pool[i]!);
          if (t !== prevTopic) {
            pickIdx = i;
            break;
          }
        }
      }
      const [chosen] = pool.splice(pickIdx, 1);
      interleaved.push(chosen!);
      prevTopic = normTopic(chosen!);
    }
    // Preserve relative placement of `dueNew` vs `dueReview` from `ordered` by refilling `dueReview` slots.
    let ri = 0;
    let ni = 0;
    const out: Unit[] = [];
    for (const u of ordered) {
      if (!dueIds.has(u.id)) {
        out.push(u);
      } else if ((scores.get(u.id)?.reviews ?? 0) === 0) {
        out.push(dueNew[ni++]!);
      } else {
        out.push(interleaved[ri++]!);
      }
    }
    return out;
  }

  const normUnitText = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();
  const unitTokens = (s: string) => new Set(normUnitText(s).split(" ").filter((w) => w.length > 2));
  const isNearDuplicate = (candidate: string, existingTexts: Iterable<string>): boolean => {
    const nc = normUnitText(candidate);
    if (!nc) return true;
    const tc = unitTokens(candidate);
    for (const ex of existingTexts) {
      const ne = normUnitText(ex);
      if (ne === nc) return true;
      if (tc.size >= 4) {
        const te = unitTokens(ex);
        if (te.size >= 4) {
          let inter = 0;
          for (const w of tc) if (te.has(w)) inter++;
          const union = tc.size + te.size - inter;
          if (union > 0 && inter / union >= 0.75) return true;
        }
      }
    }
    return false;
  };

  const migratedFrontierUsers = new Set<string>();
  function ensureBriefingsMigrated(userId: string, store: ReturnType<Stores["get"]>): void {
    if (migratedFrontierUsers.has(userId)) return;
    migratedFrontierUsers.add(userId);
    const legacy = frontiers.list(userId);
    if (legacy.length === 0) return;
    for (const f of legacy) {
      if (store.getBriefing(f.id)) continue;
      store.saveBriefing({
        id: f.id,
        title: f.title,
        source: f.source,
        body: f.body,
        skipped_known: f.skipped_known ?? [],
        cruxes: f.cruxes ?? [],
        demonstrated_cruxes: f.demonstrated_cruxes ?? [],
        turns: f.turns ?? [],
        created_at: f.created_at ?? Date.now(),
        updated_at: f.created_at ?? Date.now(),
      });
    }
  }

  function briefingToFrontier(b: BriefingRecord): Frontier {
    return {
      id: b.id,
      title: b.title,
      source: b.source,
      body: b.body,
      skipped_known: b.skipped_known,
      cruxes: b.cruxes,
      demonstrated_cruxes: b.demonstrated_cruxes,
      turns: b.turns,
      created_at: b.created_at,
    };
  }

  interface PendingExploreSidecar {
    exploration_id: string;
    turn_index: number;
    title?: string | undefined;
    added_units: { unit_id: string; text: string; kind: string; observe_only: boolean }[];
  }
  const pendingExploreSidecars = new Map<string, Promise<PendingExploreSidecar>>();

  interface CrystallizeResult {
    exploration_id: string;
    added_units: { unit_id: string; text: string; kind: string; observe_only: boolean }[];
    already_up_to_date?: boolean;
    failed?: boolean;
    exploration?: ExplorationRecord | null;
  }
  const inFlightCrystallizations = new Map<string, Promise<CrystallizeResult>>();
  const idleCrystallizeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const scopeExpKey = (userId: string, explorationId: string) => `${userId}:${explorationId}`;

  function decorateExplorationForClient(store: ReturnType<Stores["get"]>, exp: ExplorationRecord): ExplorationRecord {
    if (!exp.crystallized_units || exp.crystallized_units.length === 0) return exp;
    const activeUnits = store.state.units;
    const liveUnits = exp.crystallized_units.filter((u) => activeUnits[u.unit_id]?.status === "active");
    if (liveUnits.length === exp.crystallized_units.length) return exp;
    return {
      ...exp,
      crystallized_units: liveUnits,
    };
  }

  async function runExplorationCrystallize(
    userId: string,
    store: ReturnType<Stores["get"]>,
    explorationId: string,
  ): Promise<CrystallizeResult> {
    const cacheKey = scopeExpKey(userId, explorationId);
    const existingTimer = idleCrystallizeTimers.get(cacheKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
      idleCrystallizeTimers.delete(cacheKey);
    }

    store.catchUp();
    const initialExp = store.getExploration(explorationId);
    if (!initialExp || initialExp.turns.length === 0) {
      return { exploration_id: explorationId, added_units: [], already_up_to_date: true, exploration: initialExp };
    }
    const initialTotal = initialExp.total_turns ?? initialExp.turns.length;
    if (initialTotal <= (initialExp.crystallized_turn_count ?? 0)) {
      return {
        exploration_id: explorationId,
        added_units: [],
        already_up_to_date: true,
        exploration: decorateExplorationForClient(store, initialExp),
      };
    }

    const inflight = inFlightCrystallizations.get(cacheKey);
    if (inflight) return inflight;

    let work!: Promise<CrystallizeResult>;
    work = (async (): Promise<CrystallizeResult> => {
      try {
        store.catchUp();
        const exp = store.getExploration(explorationId);
        if (!exp || exp.turns.length === 0) {
          return { exploration_id: explorationId, added_units: [], already_up_to_date: true, exploration: exp };
        }
        const totalTurnsSnapshot = exp.total_turns ?? exp.turns.length;
        const crystallizedCount = exp.crystallized_turn_count ?? 0;
        if (totalTurnsSnapshot <= crystallizedCount) {
          return {
            exploration_id: explorationId,
            added_units: [],
            already_up_to_date: true,
            exploration: decorateExplorationForClient(store, exp),
          };
        }
        const state = store.state;
        const alreadyCrystallized = [
          ...(exp.crystallized_units ?? [])
            .filter((u) => state.units[u.unit_id]?.status === "active")
            .map((u) => u.text),
          ...exp.turns.flatMap((t) => (t.added ?? []).map((u) => u.text)),
        ];
        const habits = activeHabits(state).map((h) => h.text);
        const existingUnits = Object.values(state.units)
          .filter((u) => u.status === "active" && !u.observe_only)
          .sort((a, b) => b.found_at - a.found_at)
          .slice(0, 60)
          .map((u) => ({ id: u.id, text: u.text }));
        const meta = await judge.crystallizeExploration({
          title: exp.title,
          turns: exp.turns.map((t) => ({ user: t.user, coach: t.coach })),
          existingUnits,
          alreadyCrystallized,
          activeHabits: habits,
          learnerMemory: learnerMemoryOf(store),
        });
        if (meta.failed) {
          const liveOnFail = store.getExploration(explorationId);
          return {
            exploration_id: explorationId,
            added_units: [],
            failed: true,
            exploration: liveOnFail ? decorateExplorationForClient(store, liveOnFail) : null,
          };
        }

        // Recheck that the exploration still exists before writing any units or advancing the checkpoint.
        store.catchUp();
        const liveBeforeCommit = store.getExploration(explorationId);
        if (!liveBeforeCommit) {
          return { exploration_id: explorationId, added_units: [], exploration: null };
        }

        const now = Date.now();
        const currentActiveTexts = Object.values(store.state.units)
          .filter((u) => u.status === "active")
          .map((u) => u.text);
        const added_units: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];
        const warmQueue: {
          userId: string;
          unit: { id: string; text: string; kind: string; topic: string };
          restsOn: string[];
          depth: Depth;
          learnerMemory?: string;
        }[] = [];
        const warmMem = learnerMemoryOf(store);
        const updated = store.runInTransaction(() => {
          for (const [idx, u] of meta.suggested_units.entries()) {
            if (isNearDuplicate(u.text, currentActiveTexts)) continue;
            currentActiveTexts.push(u.text);
            const unit_id = uuidv7(now + idx);
            const validRestsOn = u.observe_only
              ? []
              : Array.from(
                  new Set(
                    (u.rests_on ?? []).filter((pid) => {
                      const target = store.state.units[pid];
                      return Boolean(target && target.status === "active" && !target.observe_only && pid !== unit_id);
                    }),
                  ),
                ).slice(0, 3);
            const unitTopic = meta.title || liveBeforeCommit.title;
            store.append([
              makeEvent(
                "unit.found",
                {
                  unit_id,
                  text: u.text,
                  kind: u.kind || (u.observe_only ? "thinking move" : "move"),
                  topic: unitTopic,
                  rests_on: validRestsOn,
                  origin: u.observe_only ? "observed" : "need",
                  told: Boolean(u.told),
                  observe_only: u.observe_only,
                  message_id: null,
                },
                { id: uuidv7(now + idx), device_id: DRILL_DEVICE, ts: now + idx },
              ),
            ]);
            added_units.push({ unit_id, text: u.text, kind: u.kind, observe_only: u.observe_only });
            if (!u.observe_only) {
              warmQueue.push({
                userId,
                unit: { id: unit_id, text: u.text, kind: u.kind, topic: unitTopic },
                restsOn: validRestsOn.map((pid) => store.state.units[pid]?.text ?? pid),
                depth: validRestsOn.length > 0 ? "rebuild" : "recall",
                learnerMemory: warmMem,
              });
            }
          }
          return store.updateExplorationCrystallization(
            explorationId,
            totalTurnsSnapshot,
            added_units,
            null,
            now,
          );
        });
        if (warmQueue.length > 0) {
          judge.warmPrompts(warmQueue);
        }
        // If newer turns arrived while crystallizing, re-arm idle settle so they are never skipped.
        const latestTotal = updated ? (updated.total_turns ?? updated.turns.length) : 0;
        if (updated && latestTotal > totalTurnsSnapshot) {
          scheduleIdleCrystallize(userId, store, explorationId);
        }
        return {
          exploration_id: explorationId,
          added_units,
          exploration: updated ? decorateExplorationForClient(store, updated) : null,
        };
      } catch (err) {
        console.error("[explore] crystallize failed:", err instanceof Error ? err.message : err);
        const liveOnErr = store.getExploration(explorationId);
        return {
          exploration_id: explorationId,
          added_units: [],
          failed: true,
          exploration: liveOnErr ? decorateExplorationForClient(store, liveOnErr) : null,
        };
      }
    })();

    inFlightCrystallizations.set(cacheKey, work);
    void work.finally(() => {
      if (inFlightCrystallizations.get(cacheKey) === work) {
        inFlightCrystallizations.delete(cacheKey);
      }
    });
    return work;
  }

  function scheduleIdleCrystallize(userId: string, store: ReturnType<Stores["get"]>, explorationId: string): void {
    const cacheKey = scopeExpKey(userId, explorationId);
    const prev = idleCrystallizeTimers.get(cacheKey);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      idleCrystallizeTimers.delete(cacheKey);
      void runExplorationCrystallize(userId, store, explorationId);
    }, 90_000);
    if (typeof timer.unref === "function") timer.unref();
    idleCrystallizeTimers.set(cacheKey, timer);
  }

  /**
   * Streams live coach prose over SSE when `?stream=1` is passed (emitting `delta` text updates
   * followed by one final `done` JSON payload), or returns regular JSON for non-streaming callers.
   * Wires real `AbortSignal` propagation so client cancel immediately aborts the LLM turn and skips
   * stale SQLite mutations, merges LLM + post-LLM timing into `perf.jsonl`, and sets `Server-Timing`.
   */
  function respondMaybeStream<T>(
    c: Context,
    work: (
      onText?: (partial: string) => void,
      onPerf?: (rec: PerfRecord) => void,
      signal?: AbortSignal,
      streamEvents?: JudgeStreamCallbacks,
    ) => Promise<T>,
    op?: PerfOp,
    opts?: { externalSignal?: AbortSignal; onCleanup?: () => void },
  ) {
    const reqStart = Date.now();
    let llmRec: PerfRecord | undefined;
    let abortedAtMs: number | undefined;
    const capturePerf = op ? (rec: PerfRecord) => { llmRec = rec; } : undefined;
    const finalizePerf = (ok: boolean, aborted: boolean, errMsg?: string): PerfRecord | undefined => {
      if (!op || !perfLog) return undefined;
      const totalMs = Math.max(0, Date.now() - reqStart);
      const base = llmRec;
      const llmSpan = base?.total_ms ?? base?.llm_ms;
      const postMs = llmSpan !== undefined ? Math.max(0, totalMs - llmSpan) : undefined;
      const merged: PerfRecord = {
        ...(base ?? { ts: reqStart, op, ok }),
        ts: base?.ts ?? reqStart,
        op,
        ok: ok && (base ? base.ok : true),
        ...(aborted ? { aborted: true, ...(abortedAtMs !== undefined ? { aborted_at_ms: abortedAtMs } : {}) } : {}),
        ...(postMs !== undefined ? { post_ms: postMs } : {}),
        total_ms: totalMs,
        ...(errMsg && !base?.error ? { error: errMsg } : {}),
      };
      perfLog.record(merged);
      return merged;
    };

    const honorRequestAbort = c.req.header("x-myelin-internal-abort") === "1";
    const externalSignal = opts?.externalSignal;

    if (c.req.query("stream") !== "1") {
      const ac = new AbortController();
      const triggerAbort = () => {
        if (abortedAtMs === undefined) abortedAtMs = Math.max(0, Date.now() - reqStart);
        if (!ac.signal.aborted) ac.abort();
      };
      if (honorRequestAbort && c.req.raw.signal) {
        if (c.req.raw.signal.aborted) triggerAbort();
        else c.req.raw.signal.addEventListener("abort", triggerAbort, { once: true });
      }
      if (externalSignal) {
        if (externalSignal.aborted) triggerAbort();
        else externalSignal.addEventListener("abort", triggerAbort, { once: true });
      }
      const workSignal = honorRequestAbort || externalSignal ? ac.signal : undefined;
      return work(undefined, capturePerf, workSignal)
        .then(
          (res) => {
            const rec = finalizePerf(true, false);
            if (rec) c.header("Server-Timing", formatServerTiming(rec));
            return c.json(res);
          },
          (err) => {
            const aborted = Boolean(workSignal?.aborted) || (err instanceof Error && err.name === "AbortError");
            finalizePerf(false, aborted, err instanceof Error ? err.message : String(err));
            if (err instanceof StaleError) {
              return c.json({ error: err.message, stale: true }, 409);
            }
            throw err;
          },
        )
        .finally(() => {
          opts?.onCleanup?.();
        });
    }
    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      let clientGone = false;
      const triggerAbort = () => {
        if (abortedAtMs === undefined) abortedAtMs = Math.max(0, Date.now() - reqStart);
        if (!ac.signal.aborted) ac.abort();
      };
      // Only abort server-side LLM work on explicit internal/user cancellation (never on passive mobile lock/reload).
      if (honorRequestAbort && c.req.raw.signal) {
        if (c.req.raw.signal.aborted) triggerAbort();
        else c.req.raw.signal.addEventListener("abort", triggerAbort, { once: true });
      }
      if (externalSignal) {
        if (externalSignal.aborted) triggerAbort();
        else externalSignal.addEventListener("abort", triggerAbort, { once: true });
      }
      stream.onAbort(() => {
        clientGone = true;
      });
      if (!honorRequestAbort && c.req.raw.signal) {
        if (c.req.raw.signal.aborted) clientGone = true;
        else c.req.raw.signal.addEventListener("abort", () => { clientGone = true; }, { once: true });
      }
      let lastSent = "";
      let sendChain: Promise<void> = Promise.resolve();
      const safeWrite = (payload: { event: string; data: string }) => {
        if (clientGone || stream.aborted || ac.signal.aborted) return;
        sendChain = sendChain.then(() =>
          clientGone || stream.aborted || ac.signal.aborted
            ? undefined
            : stream.writeSSE(payload).catch(() => {
                clientGone = true;
              }),
        );
      };
      const onText = (partial: string) => {
        if (clientGone || stream.aborted || ac.signal.aborted || !partial || partial === lastSent) return;
        lastSent = partial;
        safeWrite({ event: "delta", data: JSON.stringify({ text: partial }) });
      };
      const streamEvents: JudgeStreamCallbacks = {
        onStatus: (label) => {
          safeWrite({ event: "status", data: JSON.stringify({ text: label }) });
        },
        onTextReset: () => {
          lastSent = "";
          safeWrite({ event: "text_reset", data: "{}" });
        },
      };
      // Periodic keepalive prevents Cloudflare tunnels / mobile NATs from dropping idle connections during thinking.
      const keepalive = setInterval(() => {
        safeWrite({ event: "ping", data: "{}" });
      }, 12_000);
      if (typeof keepalive.unref === "function") keepalive.unref();
      try {
        const final = await work(onText, capturePerf, ac.signal, streamEvents);
        await sendChain;
        const wasAborted = ac.signal.aborted;
        finalizePerf(!wasAborted, wasAborted);
        if (!wasAborted && !clientGone && !stream.aborted) {
          await stream.writeSSE({ event: "done", data: JSON.stringify(final) }).catch(() => {});
        }
      } catch (err) {
        await sendChain;
        const wasAborted = ac.signal.aborted || (err instanceof Error && err.name === "AbortError");
        const msg = err instanceof Error ? err.message : "stream failed";
        finalizePerf(false, wasAborted, msg);
        if (!wasAborted && !clientGone && !stream.aborted) {
          await stream
            .writeSSE({
              event: "error",
              data: JSON.stringify({ error: msg }),
            })
            .catch(() => {});
        }
      } finally {
        clearInterval(keepalive);
        opts?.onCleanup?.();
      }
    });
  }

  function safeTimeZone(tz?: string | null): string {
    if (!tz || !tz.trim()) return "UTC";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() }).format(0);
      return tz.trim();
    } catch {
      return "UTC";
    }
  }

  /** Computes the epoch ms of local midnight (00:00:00) for the calendar day containing `ts` in `tz`. */
  function localDayStartMs(ts: number, tz: string): number {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const partsOf = (t: number) => {
      const m: Record<string, number> = {};
      for (const p of fmt.formatToParts(t)) {
        if (p.type !== "literal") m[p.type] = Number(p.value);
      }
      return m;
    };
    const p = partsOf(ts);
    const localElapsedMs = ((p.hour ?? 0) * 3600 + (p.minute ?? 0) * 60 + (p.second ?? 0)) * 1000 + (ts % 1000);
    let approx = ts - localElapsedMs;
    // Correct for any DST boundary crossed since midnight
    const check = partsOf(approx);
    const driftHours = check.hour === 23 ? 1 : check.hour === 1 ? -1 : 0;
    if (driftHours !== 0) approx += driftHours * 3_600_000;
    return approx;
  }

  function localWeekdayInitial(ts: number, tz: string): string {
    try {
      const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(ts);
      return wd.charAt(0).toUpperCase() || "·";
    } catch {
      return "·";
    }
  }

  function localWeekdayShort(ts: number, tz: string): string {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(ts) || "·";
    } catch {
      return "·";
    }
  }

  app.get("/api/progress", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const state = store.state;
    const now = Date.now();
    const tz = safeTimeZone(c.req.query("tz"));
    const focusUnitId = c.req.query("unit")?.trim() || null;
    const focusExpId = c.req.query("exploration")?.trim() || null;

    const dayStart = localDayStartMs(now, tz);
    // Build exact local day boundaries [day0, day1, ..., day7] (7 forecast buckets starting today).
    const dayBounds: number[] = [dayStart];
    for (let i = 1; i <= 7; i++) {
      dayBounds.push(localDayStartMs(dayBounds[i - 1]! + 26 * 3_600_000, tz));
    }
    const forecastDays: string[] = [];
    const forecastLabels: string[] = [];
    for (let i = 0; i < 7; i++) {
      const midday = dayBounds[i]! + 12 * 3_600_000;
      forecastDays.push(localWeekdayInitial(midday, tz));
      forecastLabels.push(localWeekdayShort(midday, tz));
    }

    // Build exact local day boundaries for the past 7 calendar days ending today:
    // pastBounds[0..6] = start of each day (6 days ago .. today), pastBounds[7] = tomorrow midnight.
    const pastBounds: number[] = new Array(8);
    pastBounds[6] = dayStart;
    pastBounds[7] = dayBounds[1]!;
    for (let i = 5; i >= 0; i--) {
      pastBounds[i] = localDayStartMs(pastBounds[i + 1]! - 12 * 3_600_000, tz);
    }
    const activity7d = Array.from({ length: 7 }, (_, i) => {
      const midday = pastBounds[i]! + 12 * 3_600_000;
      return {
        label: localWeekdayShort(midday, tz),
        initial: localWeekdayInitial(midday, tz),
        added: 0,
        practiced: 0,
        passed: 0,
      };
    });
    const pastDayIndex = (ts: number): number => {
      if (ts < pastBounds[0]! || ts >= pastBounds[7]!) return -1;
      for (let i = 6; i >= 0; i--) {
        if (ts >= pastBounds[i]!) return i;
      }
      return -1;
    };

    // Active time & session boundary (session = activity since last >30m inactivity gap).
    const SESSION_GAP_MS = 30 * 60_000;
    const recentEvents = store.readSinceTs(pastBounds[0]! - 6 * 3_600_000);
    const marks: Mark[] = [];
    for (const ev of recentEvents) {
      for (const m of marksOf(ev)) addMark(marks, m);
    }
    const todayActiveMs = activeMs(marks, dayStart, now);
    const activeMs7d = activeMs(marks, pastBounds[0]!, now);
    let sessionStart = now;
    if (marks.length > 0 && now - marks[marks.length - 1]!.at <= SESSION_GAP_MS) {
      let i = marks.length - 1;
      while (i > 0 && marks[i]!.at - marks[i - 1]!.at <= SESSION_GAP_MS) {
        i--;
      }
      sessionStart = marks[i]!.at;
    }
    const sessionActiveMs = sessionStart < now ? activeMs(marks, sessionStart, now) : 0;

    // Daily + 7-day probe counts, first-try / cleared counts, and 30-day median rep latency.
    const latencyWindowStart = now - 30 * 86_400_000;
    const probeLatencies: number[] = [];
    let practiced = 0;
    let firstTry = 0;
    let practiced7d = 0;
    let passed7d = 0;
    let firstTry7d = 0;
    const latestTodayGradeByUnit = new Map<string, { ts: number; grade: Grade | null }>();
    for (const ev of Object.values(state.evidence)) {
      if (ev.source !== "probe" || ev.slot === "in_context") continue;
      if (
        ev.at >= latencyWindowStart &&
        typeof ev.latency_ms === "number" &&
        ev.latency_ms >= 2_000 &&
        ev.latency_ms <= 900_000
      ) {
        probeLatencies.push(ev.latency_ms);
      }
      const isPass = Boolean(ev.grade && ev.grade !== "again");
      const isFirstTry = isPass && (ev.hints ?? 0) === 0;
      const dIdx = pastDayIndex(ev.at);
      if (dIdx >= 0) {
        practiced7d++;
        activity7d[dIdx]!.practiced++;
        if (isPass) {
          passed7d++;
          activity7d[dIdx]!.passed++;
        }
        if (isFirstTry) firstTry7d++;
      }
      if (ev.at < dayStart) continue;
      practiced++;
      if (isFirstTry) firstTry++;
      const prev = latestTodayGradeByUnit.get(ev.unit_id);
      if (!prev || ev.at >= prev.ts) {
        latestTodayGradeByUnit.set(ev.unit_id, { ts: ev.at, grade: ev.grade });
      }
    }
    let clearedToday = 0;
    for (const entry of latestTodayGradeByUnit.values()) {
      if (entry.grade && entry.grade !== "again") clearedToday++;
    }
    probeLatencies.sort((a, b) => a - b);
    const rawMedianMs =
      probeLatencies.length >= 5
        ? probeLatencies[Math.floor(probeLatencies.length / 2)]!
        : 60_000;
    const medianRepMs = Math.max(30_000, Math.min(150_000, Math.round(rawMedianMs)));

    const activeRun = currentRun(state.runs);
    const runInfo = activeRun
      ? {
          run_id: activeRun.id,
          duration_ms: activeRun.duration_ms,
          elapsed_ms: Math.max(0, activeRun.duration_ms - runLeft(activeRun, now)),
          paused: activeRun.paused_at !== null,
        }
      : null;

    // Backlog, 7-day forecast, 7-day intake, mastery & depth breakdown, and full topic list.
    const { scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const activeUnits = Object.values(state.units).filter((u) => u.status === "active" && !u.observe_only);

    let dueTotal = 0;
    let dueNew = 0;
    let dueReview = 0;
    let dueShaky = 0;
    let dueLaterToday = 0;
    let nextDueInMs: number | null = null;
    const forecast = [0, 0, 0, 0, 0, 0, 0];

    let solid = 0;
    let newTotal = 0;
    let atRisk = 0;
    let added7d = 0;
    let added24h = 0;
    const depthCounts: Record<Depth, number> = { recall: 0, rebuild: 0, explain: 0, use: 0 };
    const topicMap = new Map<
      string,
      {
        topic: string;
        units: number;
        due: number;
        shaky: number;
        solid: number;
        learning: number;
        new: number;
        due_later_today: number;
      }
    >();

    for (const u of activeUnits) {
      const s = scores.get(u.id);
      const reviews = s?.reviews ?? 0;
      const pImm = s?.p_imm ?? 0;
      const nextIn = s?.next_in_ms ?? null;
      const schedKind = s?.schedule_kind;
      const isDue = isScoreDue(s);
      const isNew = reviews === 0;
      const isSolid = !isNew && reviews >= 2 && pImm >= 0.88;
      const isShaky = !isNew && (pImm < 0.78 || schedKind === "relearn" || schedKind === "lapse");

      depthCounts[pickDrillDepth(u, state)]++;

      const addedIdx = pastDayIndex(u.found_at);
      if (addedIdx >= 0) {
        added7d++;
        activity7d[addedIdx]!.added++;
      }
      if (u.found_at >= now - 86_400_000) added24h++;

      if (isNew) newTotal++;
      else if (isSolid) solid++;
      if (isShaky) atRisk++;

      let isLaterToday = false;
      if (isDue) {
        dueTotal++;
        forecast[0]!++;
        if (isNew) dueNew++;
        else if (isShaky) dueShaky++;
        else dueReview++;
      } else if (nextIn !== null && nextIn > 0) {
        if (nextDueInMs === null || nextIn < nextDueInMs) nextDueInMs = nextIn;
        const dueAt = now + nextIn;
        if (dueAt < dayBounds[1]!) {
          dueLaterToday++;
          isLaterToday = true;
        }
        if (dueAt < dayBounds[7]!) {
          for (let d = 0; d < 7; d++) {
            if (dueAt < dayBounds[d + 1]!) {
              forecast[d]!++;
              break;
            }
          }
        }
      }

      const rawTopic = (u.topic ?? "").trim() || "General";
      const key = rawTopic.toLowerCase();
      const cur = topicMap.get(key) ?? {
        topic: rawTopic,
        units: 0,
        due: 0,
        shaky: 0,
        solid: 0,
        learning: 0,
        new: 0,
        due_later_today: 0,
      };
      cur.units++;
      if (isNew) cur.new++;
      else if (isSolid) cur.solid++;
      else cur.learning++;
      if (isDue) {
        cur.due++;
        if (isShaky) cur.shaky++;
      } else if (isLaterToday) {
        cur.due_later_today++;
      }
      topicMap.set(key, cur);
    }

    const learning = Math.max(0, activeUnits.length - solid - newTotal);
    const solidPct = activeUnits.length > 0 ? Math.round((solid / activeUnits.length) * 100) : 0;
    const topicsAll = [...topicMap.values()].sort(
      (a, b) => b.due - a.due || b.shaky - a.shaky || b.units - a.units || a.topic.localeCompare(b.topic),
    );
    const topics = topicsAll.slice(0, 50);

    const SITTING_SIZE = 8;
    const estimatedMinutes = dueTotal === 0 ? 0 : Math.max(1, Math.round((dueTotal * medianRepMs) / 60_000));
    const sittingsLeft = dueTotal === 0 ? 0 : Math.ceil(dueTotal / SITTING_SIZE);
    const balanceStatus: "practice" | "balanced" | "explore" =
      activeUnits.length === 0
        ? "explore"
        : dueTotal >= 16 || dueShaky >= 8 || dueNew >= 8 || estimatedMinutes >= 20
          ? "practice"
          : dueTotal <= 8 && dueShaky <= 2 && dueNew < 4 && dueTotal + dueLaterToday <= 12
            ? "explore"
            : "balanced";

    // Memory Horizon: strict partition of all active units across local-time buckets
    // (Now -> Today -> Week -> 7d+) plus durable interval holding counts and 7-day net deltas.
    const DAY_MS = 86_400_000;
    const WEEK_MS = 7 * DAY_MS;
    const horizonWeek = forecast.slice(1).reduce((a, b) => a + b, 0);
    const horizonLong = Math.max(0, activeUnits.length - dueTotal - dueLaterToday - horizonWeek);
    let holding7d = 0;
    let anchored1d = 0;
    for (const u of activeUnits) {
      const iv = scores.get(u.id)?.scheduled_interval_ms ?? 0;
      if (iv >= WEEK_MS) holding7d++;
      if (iv >= DAY_MS) anchored1d++;
    }
    const weekAgo = now - WEEK_MS;
    const pastUnits: Record<string, Unit> = {};
    for (const u of activeUnits) {
      if (u.found_at <= weekAgo) pastUnits[u.id] = u;
    }
    const pastEvidence: State["evidence"] = {};
    for (const [eid, ev] of Object.entries(state.evidence)) {
      if (ev.at <= weekAgo) pastEvidence[eid] = ev;
    }
    const pastCalibrated = computeCalibratedIntervals({ ...state, units: pastUnits, evidence: pastEvidence }, weekAgo);
    let holding7dWeekAgo = 0;
    let anchored1dWeekAgo = 0;
    for (const u of Object.values(pastUnits)) {
      const iv = pastCalibrated.get(u.id)?.scheduled_interval_ms ?? 0;
      if (iv >= WEEK_MS) holding7dWeekAgo++;
      if (iv >= DAY_MS) anchored1dWeekAgo++;
    }
    const horizon = {
      total: activeUnits.length,
      now: dueTotal,
      now_shaky: dueShaky,
      now_review: dueReview,
      now_new: dueNew,
      today: dueLaterToday,
      week: horizonWeek,
      long: horizonLong,
      holding_7d: holding7d,
      holding_7d_delta: holding7d - holding7dWeekAgo,
      anchored_1d: anchored1d,
      anchored_1d_delta: anchored1d - anchored1dWeekAgo,
      week_days: forecastLabels.slice(1).map((day, i) => ({ day, count: forecast[i + 1] ?? 0 })),
    };

    // Active Reflexes (Proposal 6): cross-topic habits (`observe_only` units) + active diagnostic slips/confusions.
    const cleanReflexSummary = (raw: string, maxLen = 112): string => {
      const clean = raw.replace(/\s+/g, " ").trim();
      if (clean.length <= maxLen) return clean;
      let cut = maxLen - 4;
      let inMath = false;
      for (let i = 0; i < Math.min(clean.length, maxLen); i++) {
        if (clean[i] === "$" && clean[i - 1] !== "\\") inMath = !inMath;
        if (!inMath && clean[i] === " " && i >= 48) cut = i;
      }
      if (inMath) {
        const close = clean.indexOf("$", cut);
        if (close > cut && close < maxLen + 28) cut = close + 1;
      }
      return `${clean.slice(0, cut).trimEnd()}…`;
    };
    const observeHabitUnits = Object.values(state.units)
      .filter((u) => u.status === "active" && u.observe_only)
      .map((u) => {
        const obsCount = Object.values(state.evidence).filter(
          (ev) => ev.unit_id === u.id && (ev.source === "observation" || ev.slot === "in_context") && ev.grade !== "again",
        ).length;
        return {
          id: u.id,
          source: "habit" as const,
          kind: "habit" as const,
          text: cleanReflexSummary(u.text),
          full_text: u.text.trim(),
          streak: Math.min(5, obsCount),
          target: 5,
          unit_ids: [u.id],
          updated_at: u.found_at,
        };
      });
    const diagnosticReflexes = store.listDiagnosticNotes("active").map((n) => ({
      id: n.id,
      source: "diagnostic" as const,
      kind: n.kind,
      text: cleanReflexSummary(n.claim),
      full_text: n.claim.trim(),
      streak: n.clean_pass_streak,
      target: n.pass_streak_to_clear,
      unit_ids: n.unit_ids,
      updated_at: n.updated_at,
    }));
    const reflexes = [...observeHabitUnits, ...diagnosticReflexes]
      .sort((a, b) => b.streak - a.streak || b.updated_at - a.updated_at)
      .slice(0, 12);

    // Helper to produce a clean, math-safe short node title for the Dependency Lens.
    const lensNodeTitle = (u: Unit): string => {
      const clean = u.text.replace(/\s+/g, " ").trim();
      const firstSentence = clean.split(/(?<=[.!?])\s+/)[0] ?? clean;
      if (firstSentence.length <= 76) return firstSentence;
      const clause = firstSentence.split(/[;:—–]/)[0]?.trim() ?? firstSentence;
      if (clause.length >= 18 && clause.length <= 76) return clause;
      // Truncate cleanly without splitting an inline $...$ expression.
      let cut = 72;
      let inMath = false;
      for (let i = 0; i < Math.min(firstSentence.length, 76); i++) {
        if (firstSentence[i] === "$" && firstSentence[i - 1] !== "\\") inMath = !inMath;
        if (!inMath && firstSentence[i] === " " && i >= 36) cut = i;
      }
      if (inMath) {
        const close = firstSentence.indexOf("$", cut);
        if (close > cut && close < 96) cut = close + 1;
      }
      return `${firstSentence.slice(0, cut).trimEnd()}…`;
    };

    const nodeStatus = (u: Unit): { status: "solid" | "shaky" | "new"; due: boolean } => {
      const s = scores.get(u.id);
      const reviews = s?.reviews ?? 0;
      const due = isScoreDue(s);
      if (reviews === 0) return { status: "new", due };
      const isSolid = !due && (s?.p_imm ?? 0) >= 0.85;
      return { status: isSolid ? "solid" : "shaky", due };
    };

    type LensNodeDto = {
      unit_id: string;
      title: string;
      axiom: string;
      status: "solid" | "shaky" | "new";
      due: boolean;
    };

    // Contextual focus: never expose target unit.text (which is the answer); foundations expose
    // their own upstream axiom so the learner can peek a prerequisite without spoiling the target.
    let focus:
      | {
          kind: "unit";
          unit_id: string;
          label: string;
          topic: string | null;
          depth: Depth;
          p_imm: number | null;
          reviews: number;
          first_latency_ms: number | null;
          last_latency_ms: number | null;
          interval_ms: number | null;
          next_in_ms: number | null;
          foundations: LensNodeDto[];
          unlocks: Omit<LensNodeDto, "axiom">[];
        }
      | {
          kind: "exploration";
          exploration_id: string;
          title: string;
          turns: number;
          saved_units: number;
          unsaved_turns: number;
          saving: boolean;
          foundations: LensNodeDto[];
          units: { unit_id: string; title: string }[];
        }
      | null = null;

    if (focusUnitId) {
      const u = resolveUnit(state, focusUnitId);
      if (u && u.status === "active") {
        const s = scores.get(u.id);
        const trend = latencyTrend(state, u);
        const foundations: LensNodeDto[] = [];
        const seenFound = new Set<string>();
        for (const pid of u.rests_on) {
          if (seenFound.has(pid) || pid === u.id) continue;
          const p = state.units[pid];
          if (!p || p.status !== "active" || p.observe_only) continue;
          seenFound.add(pid);
          const st = nodeStatus(p);
          foundations.push({
            unit_id: p.id,
            title: lensNodeTitle(p),
            axiom: p.text,
            status: st.status,
            due: st.due,
          });
        }
        const unlocks: Omit<LensNodeDto, "axiom">[] = [];
        for (const cand of activeUnits) {
          if (cand.id === u.id || !cand.rests_on.includes(u.id)) continue;
          const st = nodeStatus(cand);
          unlocks.push({
            unit_id: cand.id,
            title: lensNodeTitle(cand),
            status: st.status,
            due: st.due,
          });
          if (unlocks.length >= 6) break;
        }
        focus = {
          kind: "unit",
          unit_id: u.id,
          label: u.topic?.trim() || "Active concept",
          topic: u.topic,
          depth: pickDrillDepth(u, state),
          p_imm: s && s.reviews > 0 ? s.p_imm : null,
          reviews: s?.reviews ?? 0,
          first_latency_ms: trend.first_ms,
          last_latency_ms: trend.prev_ms,
          interval_ms: s?.scheduled_interval_ms ?? null,
          next_in_ms: s?.next_in_ms ?? null,
          foundations,
          unlocks,
        };
      }
    } else if (focusExpId) {
      const exp = store.getExploration(focusExpId);
      if (exp) {
        const decorated = decorateExplorationForClient(store, exp);
        const turns = decorated.total_turns ?? decorated.turns.length;
        const savedUnits = decorated.crystallized_units?.length ?? 0;
        const unsavedTurns = Math.max(0, turns - (decorated.crystallized_turn_count ?? 0));
        const expUnits: { unit_id: string; title: string }[] = [];
        const expFoundations: LensNodeDto[] = [];
        const seenExpFound = new Set<string>();
        const savedIds = new Set((decorated.crystallized_units ?? []).map((cu) => cu.unit_id));
        for (const cu of decorated.crystallized_units ?? []) {
          const u = state.units[cu.unit_id];
          if (!u || u.status !== "active" || u.observe_only) continue;
          expUnits.push({ unit_id: u.id, title: lensNodeTitle(u) });
          for (const pid of u.rests_on) {
            if (seenExpFound.has(pid) || savedIds.has(pid)) continue;
            const p = state.units[pid];
            if (!p || p.status !== "active" || p.observe_only) continue;
            seenExpFound.add(pid);
            const st = nodeStatus(p);
            expFoundations.push({
              unit_id: p.id,
              title: lensNodeTitle(p),
              axiom: p.text,
              status: st.status,
              due: st.due,
            });
          }
        }
        focus = {
          kind: "exploration",
          exploration_id: decorated.id,
          title: decorated.title,
          turns,
          saved_units: savedUnits,
          unsaved_turns: unsavedTurns,
          saving: inFlightCrystallizations.has(scopeExpKey(user.id, decorated.id)),
          foundations: expFoundations.slice(0, 5),
          units: expUnits.slice(0, 5),
        };
      }
    }

    return c.json({
      as_of: now,
      session: {
        started_at: sessionStart,
        active_ms: sessionActiveMs,
        today_active_ms: todayActiveMs,
        practiced,
        first_try: firstTry,
        run: runInfo,
      },
      backlog: {
        due: { total: dueTotal, new: dueNew, review: dueReview, shaky: dueShaky },
        due_later_today: dueLaterToday,
        estimated_minutes: estimatedMinutes,
        median_rep_ms: medianRepMs,
        sittings_left: sittingsLeft,
        cleared_today: clearedToday,
        next_due_in_ms: dueTotal === 0 ? nextDueInMs : null,
        forecast,
        forecast_days: forecastDays,
        forecast_upcoming: forecast.slice(1),
        forecast_upcoming_days: forecastLabels.slice(1),
      },
      balance: {
        status: balanceStatus,
        added_7d: added7d,
        added_24h: added24h,
        practiced_7d: practiced7d,
        passed_7d: passed7d,
        first_try_7d: firstTry7d,
        active_ms_7d: activeMs7d,
        activity_7d: activity7d,
      },
      mastery: {
        total: activeUnits.length,
        solid,
        solid_pct: solidPct,
        learning,
        new: newTotal,
        at_risk: atRisk,
        depth_counts: depthCounts,
        topics_total: topicMap.size,
        topics,
      },
      horizon,
      reflexes,
      focus,
    });
  });

  app.get("/api/drill/queue", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const state = store.state;
    const now = Date.now();
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const rankedRaw = rankDrillCandidates(
      Object.values(state.units).filter((u) => u.status === "active" && !u.observe_only),
      state,
      scores,
    );
    const includeParam = (c.req.query("include") ?? "").trim();
    const includeList = includeParam
      ? includeParam
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 32)
      : [];
    const includeIds = includeList.length > 0 ? new Set(includeList) : null;
    const recentParam = (c.req.query("recent_ids") ?? "").trim();
    const recentIds = new Set(
      recentParam
        ? recentParam
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 32)
        : [],
    );
    const isCompactQueue = c.req.query("compact") === "1";
    const capParam = Number.parseInt(c.req.query("cap") ?? "8", 10);
    const sittingCap = Number.isFinite(capParam) && capParam > 0 ? Math.min(12, capParam) : 8;

    let totalDue = 0;
    let earliestFutureMs: number | null = null;
    const dueIds = new Set<string>();
    for (const u of rankedRaw) {
      const s = scores.get(u.id);
      const nextIn = s?.next_in_ms ?? null;
      const isDue = isScoreDue(s);
      if (isDue) {
        totalDue++;
        dueIds.add(u.id);
      } else if (nextIn !== null && nextIn > 0 && (earliestFutureMs === null || nextIn < earliestFutureMs)) {
        earliestFutureMs = nextIn;
      }
    }
    const candidates = interleaveDueCandidates(rankedRaw, scores, dueIds);

    // Unified server sitting planner operates on the FULL eligible pool BEFORE the 100-item display slice.
    const freshPlan = planPracticeSitting(rankedRaw, state, scores, dueIds, {
      cap: sittingCap,
      compact: isCompactQueue,
      now,
      recentIds,
    });
    const activeWarmPlan =
      includeList.length > 0
        ? planPracticeSitting(rankedRaw, state, scores, dueIds, {
            cap: includeList.length,
            compact: isCompactQueue,
            now,
            lockedSittingIds: includeList,
          })
        : freshPlan;
    // Preserve client-frozen formats and planned arc on locked-sitting queue refreshes so reload/refresh
    // keeps warming the exact active sitting's structured cards and 2-beat arc.
    if (includeList.length > 0) {
      const clientFormats = parseArcFormatsParam(c.req.query("planned_formats"));
      const qArcId = (c.req.query("arc_id") ?? "").trim() || undefined;
      const qArcTitle = (c.req.query("arc_title") ?? "").trim() || undefined;
      const qArcUnits = (c.req.query("arc_units") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 2);
      if (clientFormats) {
        for (const slot of activeWarmPlan) {
          const u = state.units[slot.unit_id];
          const reqFmt = clientFormats[slot.unit_id];
          if (u && reqFmt) {
            slot.modality = validateClientPlannedFormat(u, state, slot.depth, reqFmt, slot.modality);
          }
        }
      }
      if (qArcId && qArcUnits.length === 2) {
        for (let bi = 0; bi < qArcUnits.length; bi++) {
          const slot = activeWarmPlan.find((s) => s.unit_id === qArcUnits[bi]);
          if (slot && slot.planned_role === "none") {
            slot.arc_id = qArcId;
            slot.arc_title = qArcTitle || "Connected practice";
            slot.arc_beat_index = bi;
            slot.arc_beat_count = 2;
          }
        }
      }
    }

    const page = candidates.slice(0, 100);
    const mustIncludeIds = new Set<string>([
      ...(includeIds ?? []),
      ...freshPlan.map((slot) => slot.unit_id),
    ]);
    if (mustIncludeIds.size > 0) {
      const inPage = new Set(page.map((u) => u.id));
      for (const u of candidates) {
        if (mustIncludeIds.has(u.id) && !inPage.has(u.id)) {
          page.push(u);
          inPage.add(u.id);
        }
      }
    }

    const queueLearnerMem = learnerMemoryOf(store);
    const activeSlotByUnit = new Map(activeWarmPlan.map((slot) => [slot.unit_id, slot]));
    const buildWarmItem = (u: Unit, explicitModality?: RepModality) => {
      const slot = activeSlotByUnit.get(u.id);
      const depth = slot?.depth ?? pickDrillDepth(u, state);
      const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
      const stats = unitExposureStats(state, u.id, depth, now);
      const modality = explicitModality ?? slot?.modality ?? pickRepModality(u, state, depth);
      return {
        userId: user.id,
        unit: u,
        restsOn,
        depth,
        variant: stats.depthExposures,
        priorPrompts: stats.priorPrompts,
        delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
        learnerMemory: queueLearnerMem,
        modality,
      };
    };

    const plannedArcs = extractPlannedArcs(activeWarmPlan);
    const arcBundleSigById = new Map<string, string>();
    const candById = new Map(candidates.map((u) => [u.id, u]));
    for (const arc of plannedArcs) {
      const sigBeats = arc.beats
        .map((b) => {
          const bu = candById.get(b.unit_id);
          if (!bu) return null;
          const bst = unitExposureStats(state, bu.id, b.depth, now);
          return { unit: bu, depth: b.depth, variant: bst.depthExposures, modality: b.modality };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (sigBeats.length >= 2) {
        arcBundleSigById.set(arc.arc_id, judge.arcBundleSignature(sigBeats));
      }
    }

    const items = page.map((u) => {
      const s = scores.get(u.id);
      const pImm = s?.p_imm ?? 0;
      const reviews = s?.reviews ?? 0;
      const nextIn = s?.next_in_ms ?? null;
      const slot = activeSlotByUnit.get(u.id);
      const depth = slot?.depth ?? pickDrillDepth(u, state);
      const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
      const stats = unitExposureStats(state, u.id, depth, now);
      const modality = slot?.modality ?? pickRepModality(u, state, depth);
      const arcPrompt = slot?.arc_id
        ? judge.peekArcBeat(
            slot.arc_id,
            u,
            depth,
            stats.depthExposures,
            modality,
            user.id,
            arcBundleSigById.get(slot.arc_id),
          )?.prompt
        : null;
      return {
        unit_id: u.id,
        text: u.text,
        prompt:
          arcPrompt ??
          judge.peekPrompt(u, depth, restsOn, stats.depthExposures, modality, [], user.id) ??
          judge.peekPrompt(u, depth, restsOn, stats.depthExposures, "direct", [], user.id),
        kind: u.kind,
        topic: u.topic,
        rests_on: u.rests_on,
        depth,
        p_imm: pImm,
        reviews,
        next_in_ms: nextIn,
        due: dueIds.has(u.id),
      };
    });

    // Role-aware warming order on global concurrency=1 warm queue:
    // 1. Opening standalone Snap MCQs FIRST (1-tap warm-ups open immediately)
    // 2. Planned Two-Beat Arc bundles SECOND (shared setup + 2 connected beats warmed atomically)
    // 3. Preliminary gate pairs THIRD (exact paired production + non-spoiling gate)
    // 4. Remaining production prompts FOURTH (using each slot's frozen target modality)
    const standaloneWarmItems: {
      userId: string;
      unit: Unit;
      restsOn: string[];
      variant: number;
      priorPrompts: string[];
      learnerMemory: string | null | undefined;
      role: "standalone";
    }[] = [];
    const preliminaryWarmUnits: Unit[] = [];
    const prodWarmOrdered: Unit[] = [];
    const prodWarmSeen = new Set<string>();
    const arcUnitSet = new Set(plannedArcs.flatMap((a) => a.unit_ids));

    for (const slot of activeWarmPlan) {
      const u = candById.get(slot.unit_id);
      if (!u || !dueIds.has(u.id)) continue;
      if (slot.planned_role === "standalone") {
        const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
        const st = unitExposureStats(state, u.id, slot.depth, now);
        standaloneWarmItems.push({
          userId: user.id,
          unit: u,
          restsOn: ro,
          variant: st.depthExposures,
          priorPrompts: st.priorPrompts,
          learnerMemory: queueLearnerMem,
          role: "standalone",
        });
      } else if (slot.planned_role === "preliminary") {
        preliminaryWarmUnits.push(u);
        prodWarmSeen.add(u.id);
      } else if (arcUnitSet.has(u.id)) {
        prodWarmSeen.add(u.id);
      } else if (!prodWarmSeen.has(u.id)) {
        prodWarmOrdered.push(u);
        prodWarmSeen.add(u.id);
      }
    }
    if (standaloneWarmItems.length > 0) {
      judge.warmMcqs(standaloneWarmItems);
    }
    for (const arc of plannedArcs) {
      const beats = arc.beats
        .map((b) => {
          const u = candById.get(b.unit_id);
          if (!u) return null;
          const st = unitExposureStats(state, u.id, b.depth, now);
          return {
            unit: u,
            restsOn: u.rests_on.map((id) => state.units[id]?.text ?? id),
            depth: b.depth,
            variant: st.depthExposures,
            modality: b.modality,
            priorPrompts: st.priorPrompts,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (beats.length >= 2) {
        judge.warmArcBundle({
          userId: user.id,
          arcId: arc.arc_id,
          title: arc.title,
          beats,
          learnerMemory: queueLearnerMem,
        });
      }
    }
    for (const u of preliminaryWarmUnits) {
      judge.warmPreliminaryPair(buildWarmItem(u));
    }
    for (const u of candidates) {
      if (prodWarmOrdered.length >= 10) break;
      if (dueIds.has(u.id) && !prodWarmSeen.has(u.id)) {
        prodWarmOrdered.push(u);
        prodWarmSeen.add(u.id);
      }
    }
    if (prodWarmOrdered.length === 0) {
      for (const u of candidates.slice(0, 6)) prodWarmOrdered.push(u);
    }
    if (prodWarmOrdered.length > 0) {
      judge.warmPrompts(prodWarmOrdered.slice(0, 10).map((u) => buildWarmItem(u)));
    }
    return c.json({
      scheduler,
      total_units: candidates.length,
      total_due: totalDue,
      earliest_next_in_ms: totalDue === 0 ? earliestFutureMs : null,
      planned_sitting: freshPlan,
      active_ids: candidates.map((u) => u.id),
      active_attempts: store.getActiveAttempts().map((a) => {
        const isStage2 = Boolean(a.mcq?.phase === "production" && a.mcq.production);
        const chosenChoice = a.mcq?.selected_choice_id
          ? a.mcq.choices.find((ch) => ch.id === a.mcq!.selected_choice_id)
          : undefined;
        const activeExercise = isStage2 ? a.mcq?.production?.exercise ?? a.exercise : a.exercise;
        const activeExerciseId = activeExercise?.id ?? null;
        const activeBundledIds = extractStoredBundledIds(activeExercise, a.unit_id) ?? [];
        const activeBundledUnits = activeBundledIds
          .map((id) => state.units[id])
          .filter((u): u is Unit => Boolean(u))
          .map((u) => ({ unit_id: u.id, text: u.text, kind: u.kind }));
        return {
          attempt_id: a.attempt_id,
          ...(activeExerciseId ? { exercise_id: activeExerciseId } : {}),
          unit_id: a.unit_id,
          depth: a.depth,
          prompt: a.prompt,
          ...exercisePromptParts(activeExercise),
          ...(activeBundledIds.length > 0
            ? { bundled_unit_ids: activeBundledIds, bundled_units: activeBundledUnits }
            : {}),
          ...(isStage2 && a.mcq?.production
            ? {
                modality: a.mcq.production.modality as RepModality,
                ...(a.mcq.production.starter ? { starter: a.mcq.production.starter } : {}),
                gate_summary: {
                  prompt: a.mcq.gate_prompt ?? "",
                  chosen_text: chosenChoice?.text ?? "",
                  outcome: a.mcq.outcome ?? "correct",
                  assisted: Boolean(a.mcq.assisted),
                  continued_after_miss: Boolean(a.mcq.gate_continued),
                },
              }
            : a.mcq
              ? {
                  modality: "mcq" as const,
                  mcq: {
                    role: a.mcq.role ?? "standalone",
                    ...(a.mcq.premise ? { premise: a.mcq.premise } : {}),
                    ...(a.mcq.question ? { question: a.mcq.question } : {}),
                    ...(a.mcq.choice_kind ? { choice_kind: a.mcq.choice_kind } : {}),
                    choices: a.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
                  },
                }
              : {
                  ...(a.exercise?.modality ? { modality: a.exercise.modality as RepModality } : {}),
                  ...(a.exercise?.starter ? { starter: a.exercise.starter } : {}),
                }),
          turns: a.turns,
          revision: a.revision ?? 0,
          assistance_count: a.assistance_count,
          active_ms: a.active_ms,
          updated_at: a.updated_at,
        };
      }),
      recent_attempts: store.listRecentCompletedAttempts(16, now - 7 * 86_400_000).map((a) => ({
        attempt_id: a.attempt_id,
        unit_id: a.unit_id,
        depth: a.depth,
        prompt: a.prompt,
        status: a.status,
        grade: a.grade,
        revision: a.revision ?? 0,
        turns: a.turns,
        post_turns: a.post_turns ?? [],
        result: a.result,
        promoted_exploration_id: a.promoted_exploration_id ?? null,
        updated_at: a.updated_at,
      })),
      items,
    });
  });

  /**
   * Detects when a first-turn Explore message is asking to unpack an unfamiliar paper, file,
   * chapter, codebase, or broad topic as a saved plain-English Briefing (zero mode toggle needed).
   */
  function shouldAutoBrief(raw: string): boolean {
    const t = raw.trim();
    if (!t) return false;
    // File paths, document extensions, or URLs/arXiv links
    if (/(^|\s)(~\/|\/Users\/|\/home\/|\.\/)\S+/i.test(t)) return true;
    if (/\b\S+\.(pdf|epub|tex|md|ipynb)\b/i.test(t)) return true;
    if (/https?:\/\/\S+/i.test(t)) return true;
    // Explicit briefing / paper / chapter / codebase walkthrough intent
    if (
      /\b(brief\s+me|briefing|walk\s+me\s+through|give\s+me\s+an?\s+overview|summarize\s+(this|the)|chapter\s+\d+|ch\.?\s*\d+|from\s+scratch\b.*\b(explain|overview|guide)|understand\s+(this|the)\s+(paper|chapter|book|codebase|repo))\b/i.test(
        t,
      )
    ) {
      return true;
    }
    return false;
  }

  function fallbackExplorationTitle(raw: string): string {
    const clean = raw
      .replace(/^>.*$/gm, "")
      .replace(/\s+/g, " ")
      .replace(/^(can\s+(we|you)\s+|help\s+me\s+|please\s+)/i, "")
      .replace(
        /^(i\s+(would\s+|'d\s+)?(really\s+)?(like|want)\s+to\s+(get\s+|build\s+|have\s+)?(a\s+)?(good\s+|solid\s+|working\s+|deep\s+)?(understand(ing)?|grasp|intuition|learn|explore|work\s+through)\s*)/i,
        "",
      )
      .replace(/^\([^)]{1,32}\)\s*/i, "")
      .replace(/^(of|about|on|for|how)\s+/i, "")
      .trim();
    if (!clean) return "Exploration";
    const firstClause = clean.split(/[,;.!?\n]/)[0]?.trim() || clean;
    const base = firstClause.length >= 8 ? firstClause : clean;
    const cut = base.length > 46 ? base.slice(0, 46).replace(/\s+\S*$/, "") : base;
    const trimmed = cut.replace(/[\s,;:–—-]+$/g, "").replace(/\s+\b(the|a|an|of|and|or|to|in|on|with|for)$/i, "").trim();
    if (!trimmed) return "Exploration";
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }

  app.get("/api/explorations", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const all = store.listExplorations(true).map((e) => decorateExplorationForClient(store, e));
    return c.json({
      explorations: all.filter((e) => !e.archived),
      archived: all.filter((e) => e.archived),
    });
  });

  app.post("/api/explorations", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const body = (await c.req.json().catch(() => null)) as {
      id?: string;
      title?: string;
      turns?: { user: string; coach: string; added?: { unit_id: string; text: string; kind: string; observe_only: boolean }[] }[];
    } | null;
    const turns = Array.isArray(body?.turns)
      ? body.turns
          .filter((t) => typeof t?.user === "string" && typeof t?.coach === "string")
          .slice(-60)
          .map((t) => ({
            user: t.user,
            coach: t.coach,
            ...(Array.isArray(t.added) && t.added.length > 0 ? { added: t.added } : {}),
          }))
      : [];
    if (turns.length === 0) return c.json({ error: "turns required" }, 400);
    const now = Date.now();
    const id = typeof body?.id === "string" && body.id.trim() ? body.id.trim() : uuidv7(now);
    const existing = store.getExploration(id);
    const title = (typeof body?.title === "string" && body.title.trim()) || existing?.title || fallbackExplorationTitle(turns[0]!.user);
    const rec: ExplorationRecord = {
      id,
      title,
      turns,
      total_turns: Math.max(existing?.total_turns ?? 0, turns.length),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    store.saveExploration(rec);
    scheduleIdleCrystallize(user.id, store, id);
    return c.json({ exploration: decorateExplorationForClient(store, rec) });
  });

  app.post("/api/explorations/:id/archive", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    store.archiveExploration(id, true);
    judge.closeSession(`explore:${scopeExpKey(user.id, id)}`);
    void runExplorationCrystallize(user.id, store, id);
    return c.json({ ok: true, id });
  });

  app.post("/api/explorations/:id/crystallize", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    const result = await runExplorationCrystallize(user.id, store, id);
    if (result.failed) {
      return c.json({ ...result, error: "Could not save practice units just now." }, 502);
    }
    return c.json(result);
  });

  app.post("/api/explorations/:id/unarchive", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    store.archiveExploration(id, false);
    return c.json({ ok: true, id });
  });

  app.delete("/api/explorations/:id", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    const cacheKey = scopeExpKey(user.id, id);
    const timer = idleCrystallizeTimers.get(cacheKey);
    if (timer) {
      clearTimeout(timer);
      idleCrystallizeTimers.delete(cacheKey);
    }
    store.deleteExploration(id);
    judge.closeSession(`explore:${cacheKey}`);
    pendingExploreSidecars.delete(cacheKey);
    return c.json({ ok: true, id });
  });

  app.get("/api/explorations/:id/sidecar", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    if (!store.getExploration(id)) return c.json({ exploration_id: id, added_units: [] });
    const pending = pendingExploreSidecars.get(scopeExpKey(user.id, id));
    if (!pending) return c.json({ exploration_id: id, added_units: [] });
    try {
      const res = await pending;
      return c.json(res);
    } catch {
      return c.json({ exploration_id: id, added_units: [] });
    }
  });

  app.post("/api/drill/tidy", async (c) => {
    const t0 = Date.now();
    const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
    const text = typeof body?.text === "string" ? body.text : "";
    if (!text.trim()) return c.json({ text, changed: false });
    if (text.length > 8000) return c.json({ error: "draft too long to tidy" }, 400);
    let rec: PerfRecord | undefined;
    try {
      const res = await judge.tidyInput(text, (r) => {
        rec = r;
      });
      const finalRec: PerfRecord = { ...(rec ?? { ts: t0, op: "tidy", ok: true }), total_ms: Date.now() - t0 };
      perfLog?.record(finalRec);
      c.header("Server-Timing", formatServerTiming(finalRec));
      return c.json(res);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not format draft.";
      perfLog?.record({ ts: t0, op: "tidy", ok: false, total_ms: Date.now() - t0, error: msg });
      return c.json({ error: msg }, 502);
    }
  });

  function pickExploreAffordances(src: {
    question?: string | undefined;
    check?: ExploreCheck | undefined;
    check_context?: string | undefined;
    checks?: ExploreCheck[] | undefined;
    branches?: (string | ExploreBranch)[] | undefined;
  }): {
    question?: string;
    check?: ExploreCheck;
    check_context?: string;
    checks?: ExploreCheck[];
    branches?: (string | ExploreBranch)[];
  } {
    return {
      ...(src.question ? { question: src.question } : {}),
      ...(src.check ? { check: src.check } : {}),
      ...(src.check_context ? { check_context: src.check_context } : {}),
      ...(src.checks && src.checks.length > 0 ? { checks: src.checks } : {}),
      ...(src.branches && src.branches.length > 0 ? { branches: src.branches } : {}),
    };
  }

  const activeExploreRuns = new Map<string, AbortController>();

  app.post("/api/drill/explore/cancel", async (c) => {
    const { user } = c.get("session");
    const body = (await c.req.json().catch(() => null)) as { client_req_id?: string } | null;
    const reqId = typeof body?.client_req_id === "string" ? body.client_req_id.trim() : "";
    if (reqId) {
      const key = `${user.id}:${reqId}`;
      const ac = activeExploreRuns.get(key);
      if (ac && !ac.signal.aborted) ac.abort();
    }
    return c.json({ ok: true });
  });

  app.post("/api/drill/explore", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      _turn_id?: string;
      _lease_token?: string;
      expected_revision?: number;
      client_req_id?: string;
      exploration_id?: string | null;
      mode?: "explore" | "post_rep";
      initial?: string;
      sketch_data_url?: string | null;
      turns?: { role: "user" | "assistant"; text: string }[];
      reply?: string;
      promote_on_unit?: boolean;
      origin_prompt?: string;
      prior_post_turns?: { user: string; coach: string; question?: string; added?: { unit_id: string; text: string; kind: string; observe_only: boolean }[] }[];
      rep_context?: { attempt_id?: string | null; unit_id?: string; depth?: Depth; prompt?: string; probe_id?: string | null; grade?: Grade } | null;
      diagnostic_idk?: { attempt_id?: string | null; unit_id?: string | null } | null;
      check_results?: ExploreCheckResult[];
    } | null;
    const initial = (body?.initial ?? "").trim();
    const sketch = typeof body?.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    if (!initial && !sketch) return c.json({ error: "write something or sketch first" }, 400);
    const state = store.state;
    const turns = Array.isArray(body?.turns)
      ? body.turns.filter((t): t is { role: "user" | "assistant"; text: string } => (t?.role === "user" || t?.role === "assistant") && typeof t?.text === "string").slice(-20)
      : [];
    const checkResults = sanitizeExploreCheckResults(body?.check_results);

    const clientReqId = typeof body?.client_req_id === "string" && body.client_req_id.trim() ? body.client_req_id.trim() : null;
    const exploreRunKey = clientReqId ? `${user.id}:${clientReqId}` : null;
    const exploreRunAc = exploreRunKey ? new AbortController() : undefined;
    if (exploreRunKey && exploreRunAc) {
      activeExploreRuns.set(exploreRunKey, exploreRunAc);
    }
    const exploreCleanup = exploreRunKey && exploreRunAc
      ? () => {
          if (activeExploreRuns.get(exploreRunKey) === exploreRunAc) activeExploreRuns.delete(exploreRunKey);
        }
      : undefined;

    // Auto-route opening paper/file/chapter/walkthrough requests straight into a saved Briefing.
    if (turns.length === 0 && !body?.reply?.trim() && !sketch && shouldAutoBrief(initial)) {
      ensureBriefingsMigrated(user.id, store);
      const now = Date.now();
      const { scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
      const existingWithStrength = Object.values(state.units)
        .filter((u) => u.status === "active" && !u.observe_only)
        .map((u) => {
          const s = scores.get(u.id);
          return { text: u.text, p_imm: s?.p_imm ?? 0, reviews: s?.reviews ?? 0 };
        });
      return respondMaybeStream(
        c,
        async (_onText, onPerf, signal) => {
          const planned = await judge.planFrontier(
            {
              request: initial,
              existingUnits: existingWithStrength,
              learnerMemory: learnerMemoryOf(store),
            },
            onPerf,
            signal,
          );
          if (signal?.aborted) return { message: "", added_units: [] };
          const record: BriefingRecord = {
            id: uuidv7(now),
            title: planned.title,
            source: initial,
            body: planned.body,
            skipped_known: planned.skipped_known,
            cruxes: planned.cruxes,
            demonstrated_cruxes: [],
            turns: [],
            created_at: now,
            updated_at: now,
          };
          store.saveBriefing(record);
          return { message: "", added_units: [], frontier: briefingToFrontier(record) };
        },
        "briefing-plan",
        { externalSignal: exploreRunAc?.signal, onCleanup: exploreCleanup },
      );
    }
    return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
      const repUnit = body?.rep_context?.unit_id ? resolveUnit(state, body.rep_context.unit_id) : null;
      const repDepth: Depth =
        body?.rep_context?.depth && ["recall", "rebuild", "explain", "use"].includes(body.rep_context.depth)
          ? body.rep_context.depth
          : repUnit
            ? pickDrillDepth(repUnit, state)
            : "recall";
      const repGrade: Grade =
        body?.rep_context?.grade && ["again", "hard", "good", "easy"].includes(body.rep_context.grade)
          ? body.rep_context.grade
          : "good";

      const isStandaloneExploration =
        body?.mode === "explore"
          ? true
          : body?.mode === "post_rep"
            ? false
            : !initial.startsWith("Completed practice on:");
      const preNow = Date.now();
      const standaloneExpId = isStandaloneExploration
        ? typeof body?.exploration_id === "string" && body.exploration_id.trim()
          ? body.exploration_id.trim()
          : uuidv7(preNow)
        : null;
      const decoupleMeta = isStandaloneExploration && !repUnit;

      const postAttemptId =
        !isStandaloneExploration && typeof body?.rep_context?.attempt_id === "string" && body.rep_context.attempt_id.trim()
          ? body.rep_context.attempt_id.trim()
          : null;
      const postAttempt = postAttemptId ? store.getAttempt(postAttemptId) : null;

      let res: Awaited<ReturnType<typeof judge.explore>>;
      if (!isStandaloneExploration && repUnit && postAttemptId) {
        const repPrompt = postAttempt?.exercise?.prompt || postAttempt?.prompt || (body?.rep_context?.prompt ?? "").trim();
        const storedAttemptTurns = (postAttempt?.turns ?? []).filter((t) => !t.failed);
        const storedPostTurns = (postAttempt?.post_turns ?? []).filter((t) => !t.failed);
        const priorPostSource =
          storedPostTurns.length > 0
            ? storedPostTurns
            : Array.isArray(body?.prior_post_turns)
              ? body.prior_post_turns
              : [];
        const postExerciseV2 =
          postAttempt?.exercise?.v2 ??
          synthesizeLegacyExerciseV2({
            id: postAttempt?.exercise?.id ?? undefined,
            unitId: repUnit.id,
            unitText: repUnit.text,
            unitKind: repUnit.kind,
            depth: repDepth,
            modality: (postAttempt?.exercise?.modality as RepModality | undefined) ?? "direct",
            prompt: repPrompt,
            expectedCrux: postAttempt?.exercise?.expected_crux ?? null,
            starter: postAttempt?.exercise?.starter ?? null,
          });
        const postRecentTurns: { user: string; coach: string; kind?: "clarify" | "starter" }[] = [
          ...storedAttemptTurns.map((t) => ({ user: t.user, coach: t.coach, ...(t.kind ? { kind: t.kind } : {}) })),
          ...priorPostSource
            .filter((pt) => typeof pt?.user === "string" || typeof pt?.coach === "string")
            .map((pt) => ({ user: String(pt.user ?? ""), coach: String(pt.coach ?? "") })),
        ];
        res = await judge.postRepFollowUp(
          {
            sessionKey: `attempt:${user.id}:${postAttemptId}`,
            expectedPriorTurns: storedAttemptTurns.length + storedPostTurns.length,
            agentContext: {
              userId: user.id,
              profile: "drill_coach",
              mode: "POST_REP",
              resource: { kind: "attempt", id: postAttemptId },
              expectedRevision: postAttempt?.revision ?? 0,
              exercise: postExerciseV2,
              attemptState: postAttempt?.attempt_state ?? undefined,
            },
            reply: body?.reply?.trim() || initial,
            grade: repGrade,
            sketchDataUrl: sketch,
            exercise: postExerciseV2,
            attemptState: postAttempt?.attempt_state ?? undefined,
            unitId: repUnit.id,
            unitText: repUnit.text,
            unitKind: repUnit.kind,
            learnerMemory: learnerMemoryOf(store),
            activeHabitItems: activeHabits(state).map((h) => ({ id: h.id, text: h.text })),
            recentTurns: postRecentTurns,
            ...(checkResults.length > 0 ? { checkResults } : {}),
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
      } else {
        let diagnosticMcq:
          | { prompt: string; choices: string[]; unitText: string; prereqs: string[] }
          | undefined;
        if (body?.diagnostic_idk) {
          const diagAttempt =
            typeof body.diagnostic_idk.attempt_id === "string" && body.diagnostic_idk.attempt_id.trim()
              ? store.getAttempt(body.diagnostic_idk.attempt_id.trim())
              : null;
          const diagUnitId =
            (typeof body.diagnostic_idk.unit_id === "string" && body.diagnostic_idk.unit_id.trim()) ||
            diagAttempt?.unit_id ||
            "";
          const diagUnit = diagUnitId ? resolveUnit(state, diagUnitId) : null;
          const diagPrereqs = (diagUnit?.rests_on ?? [])
            .map((pid) => state.units[pid])
            .filter((p): p is Unit => Boolean(p && p.status === "active" && !p.observe_only))
            .map((p) => p.text.trim());
          diagnosticMcq = {
            prompt: (diagAttempt?.prompt || initial).trim(),
            choices: (diagAttempt?.mcq?.choices ?? []).map((ch) => ch.text.trim()).filter(Boolean),
            unitText: diagUnit?.text?.trim() ?? "",
            prereqs: diagPrereqs,
          };
        }
        res = await judge.explore(
          {
            sessionKey: standaloneExpId ? `explore:${scopeExpKey(user.id, standaloneExpId)}` : undefined,
            agentContext: {
              userId: user.id,
              profile: "explore_coach",
              mode: "EXPLORE",
              resource: { kind: "exploration", id: standaloneExpId ?? "adhoc" },
            },
            initial,
            sketchDataUrl: sketch,
            turns,
            reply: body?.reply?.trim() || undefined,
            activeHabits: activeHabits(state).map((h) => h.text),
            learnerMemory: learnerMemoryOf(store),
            ...(checkResults.length > 0 ? { checkResults } : {}),
            ...(diagnosticMcq ? { diagnosticMcq } : {}),
            ...(repUnit
              ? {
                  repContext: {
                    unitText: repUnit.text,
                    depth: repDepth,
                    prompt: (body?.rep_context?.prompt ?? "").trim(),
                    grade: repGrade,
                  },
                }
              : {}),
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
      }

      if (signal?.aborted) {
        return { message: "", added_units: [] };
      }

      // Apply any self-healing rep fixes + durable post_turns persistence atomically.
      let rep_fix_applied:
        | { changes: string[]; grade?: Grade; next_in_ms?: number | null; reworded_unit?: string | null }
        | undefined;
      const now = Date.now();
      const userText = (body?.reply?.trim() || initial || "(sketch)").trim();
      let persistedAttemptRevision: number | undefined;
      let persistedPostTurnId: string | undefined;
      const fixNow = now;
      const originalUnitText = repUnit?.text ?? "";
      let effectiveText = originalUnitText;
      let appliedGrade: Grade | undefined;
      let nextInMs: number | null | undefined;
      const changes: string[] = [];

      const hasRepFix = Boolean(repUnit && res.rep_fix && !res.failed);
      const willReword = Boolean(
        hasRepFix && res.rep_fix?.reworded_unit && res.rep_fix.reworded_unit.toLowerCase() !== originalUnitText.toLowerCase(),
      );
      const willAdjustGrade = Boolean(
        hasRepFix && res.rep_fix?.recommended_grade && body?.rep_context?.probe_id && res.rep_fix.recommended_grade !== repGrade,
      );
      const willImprovePrompt = Boolean(hasRepFix && res.rep_fix?.improved_prompt);
      if (willReword && res.rep_fix?.reworded_unit) {
        effectiveText = res.rep_fix.reworded_unit;
        changes.push("Reworded unit on map");
      }
      if (willAdjustGrade && res.rep_fix?.recommended_grade) {
        appliedGrade = res.rep_fix.recommended_grade;
        changes.push(`Adjusted grade → ${res.rep_fix.recommended_grade}`);
      }
      if (willImprovePrompt) {
        changes.push("Updated prompt for next review");
      }

      const willPromotePostFollowUp =
        !isStandaloneExploration && Boolean(body?.promote_on_unit) && !res.failed && changes.length === 0;
      const expId = isStandaloneExploration
        ? standaloneExpId
        : willPromotePostFollowUp
          ? postAttempt?.promoted_exploration_id || uuidv7(now)
          : null;
      const existingExp = expId ? store.getExploration(expId) : null;
      const explorationTitle = isStandaloneExploration
        ? existingExp?.title || res.title || fallbackExplorationTitle(initial)
        : willPromotePostFollowUp
          ? existingExp?.title ||
            res.title ||
            fallbackExplorationTitle(
              res.suggested_units[0]?.text || repUnit?.text || body?.origin_prompt || body?.reply || initial,
            )
          : null;

      // Knowledge crystallization is deferred to thread settle / archive / manual trigger
      // rather than eagerly writing micro-units on every conversational turn.
      const added_units: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];
      let exploration: ExplorationRecord | undefined;
      let savedTurnIndex = 0;

      store.runInTransaction(() => {
        if (repUnit && willReword && res.rep_fix?.reworded_unit) {
          store.append([
            makeEvent(
              "unit.reworded",
              { unit_id: repUnit.id, text: res.rep_fix.reworded_unit, by: "tutor" },
              { id: uuidv7(fixNow), device_id: DRILL_DEVICE, ts: fixNow },
            ),
          ]);
          store.supersedeCachedPromptsForUnit(repUnit.id, fixNow);
        }
        if (repUnit && willAdjustGrade && res.rep_fix?.recommended_grade && body?.rep_context?.probe_id) {
          store.append([
            makeEvent(
              "unit.probed",
              {
                unit_id: repUnit.id,
                corrects: body.rep_context.probe_id,
                grade: res.rep_fix.recommended_grade,
                note: "Adjusted from learner follow-up feedback",
              },
              { id: uuidv7(fixNow + 2), device_id: DRILL_DEVICE, ts: fixNow + 2 },
            ),
          ]);
          // Replay uncommitted transaction events onto a cloned projection so live store.state is never mutated pre-commit.
          const projectedState = replay(store.read(store.state.seq, -1), store.scheduler, structuredClone(store.state));
          const after = scoreAll(projectedState, store.scheduler, fixNow + 3, store.listUnitDueOverrides());
          nextInMs = after.scores.get(repUnit.id)?.next_in_ms ?? null;
        }
        if (changes.length > 0) {
          rep_fix_applied = {
            changes,
            ...(appliedGrade ? { grade: appliedGrade } : {}),
            ...(nextInMs !== undefined ? { next_in_ms: nextInMs } : {}),
            ...(effectiveText !== originalUnitText ? { reworded_unit: effectiveText } : {}),
          };
        }
        if (!res.failed && res.prereq_links?.length) {
          appendStagedPrereqLinks(store, res.prereq_links, fixNow);
        }

        const exploreAffordances = pickExploreAffordances(res);
        const canonicalTurnId = typeof body?._turn_id === "string" && body._turn_id.trim() ? body._turn_id.trim() : null;
        const canonicalLeaseToken =
          typeof body?._lease_token === "string" && body._lease_token.trim() ? body._lease_token.trim() : null;
        const expectedPostRevision =
          typeof body?.expected_revision === "number" && Number.isFinite(body.expected_revision)
            ? body.expected_revision
            : undefined;

        // Persist post-rep follow-up durably onto `drill_attempts.post_turns_json` (never touching practice turns or assistance_count).
        // When invoked via a canonical idempotent turn (`_turn_id`), commit the turn, revision, and complete replayable receipt atomically,
        // fenced by `canonicalLeaseToken` so a late worker whose lease expired rolls back cleanly.
        if (!isStandaloneExploration && postAttemptId && !res.failed && store.getAttempt(postAttemptId)) {
          const postTurnId = canonicalTurnId || uuidv7(now + 1);
          const updatedAttempt = store.appendAttemptPostTurn(
            postAttemptId,
            {
              id: postTurnId,
              user: userText,
              coach: res.message,
              ...exploreAffordances,
              ...(rep_fix_applied ? { rep_fix_applied } : {}),
            },
            {
              now,
              ...(expectedPostRevision !== undefined ? { expectedRevision: expectedPostRevision } : {}),
              ...(appliedGrade ? { updatedGrade: appliedGrade } : {}),
              ...(canonicalTurnId
                ? {
                    turnId: canonicalTurnId,
                    leaseToken: canonicalLeaseToken,
                    receiptResponse: (nextRev, committedPostTurnId) => ({
                      message: res.message,
                      ...exploreAffordances,
                      added_units,
                      attempt_id: postAttemptId,
                      revision: nextRev,
                      post_turn_id: committedPostTurnId,
                      ...(rep_fix_applied ? { rep_fix_applied } : {}),
                    }),
                  }
                : {}),
            },
          );
          if (updatedAttempt) {
            persistedAttemptRevision = updatedAttempt.revision ?? 0;
            persistedPostTurnId = postTurnId;
          }
        }

        // Persist standalone explorations, or explicitly branched post-rep explorations.
        if (!res.failed && expId && explorationTitle && (isStandaloneExploration || willPromotePostFollowUp)) {
          let nextTurns: ExplorationRecord["turns"];
          if (isStandaloneExploration) {
            const prevTurns = existingExp?.turns ?? [];
            nextTurns = [
              ...prevTurns,
              {
                user: userText,
                coach: res.message,
                ...exploreAffordances,
              },
            ].slice(-60);
            savedTurnIndex = nextTurns.length - 1;
          } else {
            const priorPost = Array.isArray(body?.prior_post_turns)
              ? body.prior_post_turns
                  .filter(
                    (t) =>
                      typeof t?.user === "string" &&
                      typeof t?.coach === "string" &&
                      (t.user.trim().length > 0 || t.coach.trim().length > 0),
                  )
                  .map((t) => ({
                    user: t.user,
                    coach: t.coach,
                    ...(typeof t.question === "string" && t.question ? { question: t.question } : {}),
                    ...(Array.isArray(t.added) && t.added.length > 0 ? { added: t.added } : {}),
                  }))
              : [];
            const origin = typeof body?.origin_prompt === "string" ? body.origin_prompt.trim() : "";
            const rawTurns = [
              ...priorPost,
              {
                user: userText,
                coach: res.message,
                ...exploreAffordances,
              },
            ];
            if (priorPost.length === 0 && origin && rawTurns[0] && !rawTurns[0].user.startsWith("> ")) {
              rawTurns[0] = { ...rawTurns[0], user: `> ${origin.replace(/\n+/g, " ")}\n${rawTurns[0].user}` };
            }
            nextTurns = rawTurns.slice(-60);
            savedTurnIndex = nextTurns.length - 1;
          }
          const nextTotalTurns = isStandaloneExploration
            ? (existingExp?.total_turns ?? existingExp?.turns.length ?? 0) + 1
            : nextTurns.length;
          exploration = {
            id: expId,
            title: explorationTitle,
            turns: nextTurns,
            total_turns: nextTotalTurns,
            created_at: existingExp?.created_at ?? now,
            updated_at: now,
          };
          store.saveExploration(exploration);
          if (willPromotePostFollowUp && postAttemptId && store.getAttempt(postAttemptId)) {
            const promoted = store.setAttemptPromotedExploration(postAttemptId, expId, now);
            if (promoted) persistedAttemptRevision = promoted.revision ?? persistedAttemptRevision;
          }
        }
      });

      if (postAttemptId && persistedAttemptRevision !== undefined) {
        const latestPost = store.getAttempt(postAttemptId);
        if (latestPost) {
          judge.acknowledgeSession(`attempt:${user.id}:${postAttemptId}`, {
            turns: latestPost.turns.filter((t) => !t.failed).length + (latestPost.post_turns ?? []).filter((t) => !t.failed).length,
            revision: latestPost.revision ?? persistedAttemptRevision,
          });
        }
      }

      if (exploration && expId) {
        scheduleIdleCrystallize(user.id, store, expId);
      }

      if (repUnit && willReword && res.rep_fix?.reworded_unit) {
        judge.invalidateUnitCache(repUnit.id, user.id);
        store.abandonUntouchedActiveAttempts(repUnit.id, fixNow + 4);
      }
      if (repUnit && willImprovePrompt && res.rep_fix?.improved_prompt) {
        const refreshed = store.state.units[repUnit.id] ?? repUnit;
        const restsOn = refreshed.rests_on.map((id) => store.state.units[id]?.text ?? id);
        const nextDepth = pickDrillDepth(refreshed, store.state);
        const nextModality = pickRepModality(refreshed, store.state, nextDepth);
        const stats = unitExposureStats(store.state, repUnit.id, nextDepth, fixNow + 4);
        judge.overrideCachedPrompt(
          { id: repUnit.id, text: effectiveText, kind: refreshed.kind },
          nextDepth,
          restsOn,
          stats.depthExposures,
          res.rep_fix.improved_prompt,
          undefined,
          user.id,
          nextModality,
        );
        store.abandonUntouchedActiveAttempts(repUnit.id, fixNow + 4);
      }

      // Fire lightweight Turn-1 title sidecar only (never writes units per turn).
      let sidecarPending = false;
      if (decoupleMeta && !existingExp && !res.failed && expId && exploration) {
        sidecarPending = true;
        const sidecarKey = scopeExpKey(user.id, expId);
        const fallbackTitleUsed = exploration.title;
        let sidecarPromise!: Promise<PendingExploreSidecar>;
        sidecarPromise = (async () => {
          try {
            const title = await judge.generateExploreTitle({
              userText,
              coachMessage: res.message,
            });
            const sNow = Date.now();
            const liveExp = store.getExploration(expId);
            const finalTitle =
              title && liveExp && liveExp.title === fallbackTitleUsed ? title : liveExp?.title ?? fallbackTitleUsed;
            if (liveExp && finalTitle !== liveExp.title) {
              store.saveExploration({
                ...liveExp,
                title: finalTitle,
                updated_at: sNow,
              });
            }
            return {
              exploration_id: expId,
              turn_index: savedTurnIndex,
              ...(finalTitle !== fallbackTitleUsed ? { title: finalTitle } : {}),
              added_units: [],
            };
          } catch {
            return { exploration_id: expId, turn_index: savedTurnIndex, added_units: [] };
          }
        })();
        pendingExploreSidecars.set(sidecarKey, sidecarPromise);
        void sidecarPromise.finally(() => {
          const t = setTimeout(() => {
            if (pendingExploreSidecars.get(sidecarKey) === sidecarPromise) pendingExploreSidecars.delete(sidecarKey);
          }, 30_000);
          if (typeof t.unref === "function") t.unref();
        });
      }

      if (!res.failed) scheduleIdleDream(user.id, store);

      return {
        message: res.message,
        ...pickExploreAffordances(res),
        added_units,
        ...(postAttemptId ? { attempt_id: postAttemptId } : {}),
        ...(persistedAttemptRevision !== undefined ? { revision: persistedAttemptRevision } : {}),
        ...(persistedPostTurnId ? { post_turn_id: persistedPostTurnId } : {}),
        ...(exploration ? { exploration: { id: exploration.id, title: exploration.title } } : {}),
        ...(sidecarPending ? { sidecar_pending: true } : {}),
        ...(rep_fix_applied ? { rep_fix_applied } : {}),
        ...(res.failed ? { failed: true } : {}),
      };
    }, "explore", { externalSignal: exploreRunAc?.signal, onCleanup: exploreCleanup });
  });

  /**
   * Pins the first arc issuance decision per `(userId, sittingId, arcId)` so:
   * - If Beat 0 falls back (4.5s timeout or failed bundle), Beat 1 also serves standalone instead of entering an arc cold.
   * - If Beat 0 succeeds, Beat 1 receives the exact paired beat from the same bundle (never swapping `sharedSetup` on cache miss).
   */
  const issuedArcBundles = new Map<
    string,
    {
      beats: Map<string, Awaited<ReturnType<typeof judge.promptEntryFor>>>;
      fallenBack: boolean;
      createdAt: number;
    }
  >();
  function rememberArcDecision(
    key: string,
    record: {
      beats: Map<string, Awaited<ReturnType<typeof judge.promptEntryFor>>>;
      fallenBack: boolean;
      createdAt: number;
    },
  ): void {
    issuedArcBundles.set(key, record);
    if (issuedArcBundles.size > 200) {
      const cutoff = Date.now() - 4 * 3_600_000;
      for (const [k, v] of issuedArcBundles) {
        if (v.createdAt < cutoff || issuedArcBundles.size > 200) issuedArcBundles.delete(k);
      }
    }
  }

  interface DrillIssueParams {
    requestedId?: string | undefined;
    excludeId?: string | undefined;
    sittingId: string | null;
    sittingSize: number;
    isCompact: boolean;
    isManual: boolean;
    isRetry: boolean;
    nextIdsParam: string;
    plannedRole?: "standalone" | "preliminary" | "none" | undefined;
    plannedFormat?: RepModality | undefined;
    arcId?: string | undefined;
    arcTitle?: string | undefined;
    arcUnitIds?: string[] | undefined;
    arcFormats?: Record<string, RepModality> | undefined;
    excludeSynthesisIds?: string[] | undefined;
    allowSynthesis?: boolean | undefined;
  }

  async function issueDrillRep(c: Context, params: DrillIssueParams) {
    const t0 = Date.now();
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const state = store.state;
    const now = Date.now();
    const {
      requestedId,
      excludeId,
      sittingId,
      sittingSize,
      isCompact,
      isManual,
      isRetry,
      nextIdsParam,
      plannedRole,
      plannedFormat,
      arcId,
      arcTitle,
      arcUnitIds,
      arcFormats,
      excludeSynthesisIds,
      allowSynthesis,
    } = params;
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const habits = activeHabits(state).map((h) => ({ id: h.id, text: h.text }));

    const candidates = Object.values(state.units).filter((u) => u.status === "active" && !u.observe_only);
    if (candidates.length === 0) {
      return c.json({ rep: null, scheduler, total_units: 0, active_habits: habits, judge_enabled: judge.enabled });
    }

    let picked: Unit | undefined;
    if (requestedId) {
      picked = resolveUnit(state, requestedId);
    } else {
      const pool = candidates.filter((u) => u.id !== excludeId && (u.last_probed_at === null || now - u.last_probed_at > 30_000));
      const list = pool.length > 0 ? pool : candidates.filter((u) => u.id !== excludeId);
      const rankable = list.length > 0 ? list : candidates;
      // Rank foundations first (DAG-aware) and lowest RWKV recall probability first.
      const ranked = rankDrillCandidates(rankable, state, scores);
      picked = ranked[0];
    }

    if (!picked) {
      return c.json({ rep: null, scheduler, total_units: candidates.length, active_habits: habits, judge_enabled: judge.enabled });
    }

    const score = scores.get(picked.id);
    const dueIds = new Set(candidates.filter((u) => isScoreDue(scores.get(u.id))).map((u) => u.id));
    const depth = pickDrillDepth(picked, state);
    const restsOn = picked.rests_on.map((id) => state.units[id]?.text ?? id);
    // Honor the sitting's frozen `plannedFormat` ONLY when still eligible and permitted by server policy;
    // on cold tail retries always use unaided open production.
    const defaultModality = pickRepModality(picked, state, depth);
    const rawModality: RepModality =
      plannedFormat && !isManual
        ? validateClientPlannedFormat(picked, state, depth, plannedFormat, defaultModality)
        : defaultModality;
    const modality: RepModality =
      isRetry && (rawModality === "faded_skeleton" || rawModality === "fill_steps" || rawModality === "spot_flaw")
        ? "direct"
        : rawModality;
    const stats = unitExposureStats(state, picked.id, depth, now);

    const respondWithActiveAttempt = (active: DrillAttemptRecord) => {
      const trend = latencyTrend(state, picked!);
      if (active.mcq) {
        if (active.mcq.phase === "production" && active.mcq.production) {
          const prod = active.mcq.production;
          const prodExerciseId = active.exercise?.id ?? prod.exercise?.id ?? null;
          const chosenChoice = active.mcq.selected_choice_id
            ? active.mcq.choices.find((ch) => ch.id === active.mcq!.selected_choice_id)
            : undefined;
          return c.json({
            scheduler,
            total_units: candidates.length,
            active_habits: habits,
            judge_enabled: judge.enabled,
            rep: {
              attempt_id: active.attempt_id,
              revision: active.revision ?? 0,
              ...(prodExerciseId ? { exercise_id: prodExerciseId } : {}),
              unit_id: picked!.id,
              text: picked!.text,
              kind: picked!.kind,
              topic: picked!.topic,
              depth: prod.depth,
              prompt: prod.prompt,
              ...exercisePromptParts(prod.exercise ?? active.exercise),
              modality: prod.modality as RepModality,
              ...(prod.starter ? { starter: prod.starter } : {}),
              gate_summary: {
                prompt: active.mcq.gate_prompt ?? "",
                chosen_text: chosenChoice?.text ?? "",
                outcome: active.mcq.outcome ?? "correct",
                assisted: Boolean(active.mcq.assisted),
                continued_after_miss: Boolean(active.mcq.gate_continued),
              },
              rests_on: restsOn,
              p_imm: score?.p_imm ?? 0,
              reviews: score?.reviews ?? 0,
              prev_latency_ms: trend.prev_ms,
              first_latency_ms: trend.first_ms,
            },
          });
        }
        return c.json({
          scheduler,
          total_units: candidates.length,
          active_habits: habits,
          judge_enabled: judge.enabled,
          rep: {
            attempt_id: active.attempt_id,
            revision: active.revision ?? 0,
            unit_id: picked!.id,
            text: picked!.text,
            kind: picked!.kind,
            topic: picked!.topic,
            depth: active.mcq.role === "preliminary" ? depth : ("recall" as Depth),
            prompt: active.prompt,
            modality: "mcq" as RepModality,
            mcq: {
              role: active.mcq.role ?? "standalone",
              ...(active.mcq.premise ? { premise: active.mcq.premise } : {}),
              ...(active.mcq.question ? { question: active.mcq.question } : {}),
              ...(active.mcq.choice_kind ? { choice_kind: active.mcq.choice_kind } : {}),
              choices: active.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
            },
            rests_on: restsOn,
            p_imm: score?.p_imm ?? 0,
            reviews: score?.reviews ?? 0,
            prev_latency_ms: trend.prev_ms,
            first_latency_ms: trend.first_ms,
          },
        });
      }
      const resumedExerciseId = active.exercise?.id ?? null;
      const resumedDepth = (["recall", "rebuild", "explain", "use"].includes(active.depth)
        ? active.depth
        : depth) as Depth;
      const resumedModality = (active.exercise?.modality ?? modality) as RepModality;
      const resumedBundledIds = extractStoredBundledIds(active.exercise, picked!.id) ?? [];
      const resumedBundledUnits = resumedBundledIds
        .map((id) => state.units[id])
        .filter((u): u is Unit => Boolean(u))
        .map((u) => ({ unit_id: u.id, text: u.text, kind: u.kind }));
      judge.prewarmAttemptSession({
        userId: user.id,
        attemptId: active.attempt_id,
        expectedRevision: active.revision ?? 0,
      });
      return c.json({
        scheduler,
        total_units: candidates.length,
        active_habits: habits,
        judge_enabled: judge.enabled,
        rep: {
          attempt_id: active.attempt_id,
          revision: active.revision ?? 0,
          ...(resumedExerciseId ? { exercise_id: resumedExerciseId } : {}),
          unit_id: picked!.id,
          text: picked!.text,
          kind: picked!.kind,
          topic: picked!.topic,
          depth: resumedDepth,
          prompt: active.prompt,
          ...exercisePromptParts(active.exercise),
          modality: resumedModality,
          ...(active.exercise?.starter ? { starter: active.exercise.starter } : {}),
          ...(resumedBundledIds.length > 0
            ? { bundled_unit_ids: resumedBundledIds, bundled_units: resumedBundledUnits }
            : {}),
          rests_on: restsOn,
          p_imm: score?.p_imm ?? 0,
          reviews: score?.reviews ?? 0,
          prev_latency_ms: trend.prev_ms,
          first_latency_ms: trend.first_ms,
        },
      });
    };

    // Snapshot active attempt IDs at request start so concurrent requests that create a new attempt
    // while generation is in flight are always respected (never abandoned across sitting IDs, retries, or MCQ/prod races).
    const initialActiveAttempts = store.getActiveAttempts().filter((a) => a.unit_id === picked!.id);
    const initialActiveIds = new Set(initialActiveAttempts.map((a) => a.attempt_id));
    // A brand-new untouched production attempt (< 5s old) during `retry=1` is a concurrent duplicate retry
    // (e.g. GET /next + POST /issue arriving milliseconds apart) — return it instead of abandoning the winner.
    const concurrentFreshRetry = isRetry
      ? initialActiveAttempts.find((a) => !a.mcq && a.turns.length === 0 && now - a.created_at < 5_000)
      : undefined;
    if (concurrentFreshRetry) {
      return respondWithActiveAttempt(concurrentFreshRetry);
    }

    // 1. If this unit already has an active issued attempt:
    // - Always restore an active MCQ / Stage 2 attempt or any production attempt with learner turns.
    // - Defer untouched production attempts until after MCQ eligibility so manual/retry previews don't block sitting MCQs.
    const existingActive = !isRetry ? initialActiveAttempts[0] : undefined;
    const untouchedProdAttempt =
      existingActive && !existingActive.mcq && existingActive.turns.length === 0 ? existingActive : undefined;
    if (existingActive && !untouchedProdAttempt) {
      return respondWithActiveAttempt(existingActive);
    }

    // 2. v2 MCQ issuance policy: standalone competitive MCQs + two-stage preliminary triage gates.
    let preloadedProdEntry: Awaited<ReturnType<typeof judge.promptEntryFor>> | null = null;
    const canConsiderMcq =
      !isManual &&
      !isRetry &&
      plannedRole !== "none" &&
      dueIds.has(picked.id) &&
      Boolean(sittingId) &&
      !store.hasSittingUnitMcqIssuance(sittingId!, picked.id);

    if (canConsiderMcq && sittingId) {
      const standaloneUsed = store.countMcqIssuances(sittingId, "standalone");
      const preliminaryUsed = store.countMcqIssuances(sittingId, "preliminary");
      const decision = decideMcqRole(picked, state, depth, modality, {
        sittingSize: Math.max(1, sittingSize || 8),
        compact: isCompact,
        standaloneUsed: plannedRole === "preliminary" ? 99 : standaloneUsed,
        preliminaryUsed,
        now,
      });
      const roleAllowed =
        (decision.role === "standalone" || decision.role === "preliminary") &&
        (!plannedRole || decision.role === plannedRole);

      if (roleAllowed && (decision.role === "standalone" || decision.role === "preliminary")) {
        const mcqRole: McqRole = decision.role;
        const cachedProdEntry = judge.peekPromptEntry(picked, depth, restsOn, stats.depthExposures, modality, [], user.id);
        let pairedProduction: { prompt: string; depth: Depth; expectedCrux?: string | undefined } | undefined;
        let skipBlockingMcq = false;

        if (decision.role === "preliminary") {
          if (cachedProdEntry) {
            const peekedPrelim = judge.peekMcqEntry(picked, restsOn, {
              userId: user.id,
              variant: stats.depthExposures,
              role: "preliminary",
              pairedPrompt: cachedProdEntry.prompt,
            });
            preloadedProdEntry = cachedProdEntry;
            if (!peekedPrelim && plannedRole !== "preliminary") {
              // Fast path for un-planned slots: never stall 25s generating a cold MCQ when a warm production prompt is ready now.
              skipBlockingMcq = true;
              judge.warmMcqs([
                {
                  userId: user.id,
                  unit: picked,
                  restsOn,
                  variant: stats.depthExposures,
                  priorPrompts: stats.priorPrompts,
                  learnerMemory: learnerMemoryOf(store),
                  role: "preliminary",
                  pairedProduction: {
                    prompt: cachedProdEntry.prompt,
                    depth,
                    ...(cachedProdEntry.crux ? { expectedCrux: cachedProdEntry.crux } : {}),
                  },
                },
              ]);
            } else {
              pairedProduction = {
                prompt: cachedProdEntry.prompt,
                depth,
                expectedCrux: cachedProdEntry.crux,
              };
            }
          } else {
            preloadedProdEntry = await judge.promptEntryFor(picked, restsOn, depth, {
              userId: user.id,
              variant: stats.depthExposures,
              priorPrompts: stats.priorPrompts,
              delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
              learnerMemory: learnerMemoryOf(store),
              situationalContext: buildUnitPromptHistoryContext(state, store, picked, now),
              modality,
            });
            pairedProduction = {
              prompt: preloadedProdEntry.prompt,
              depth,
              expectedCrux: preloadedProdEntry.crux,
            };
          }
        } else {
          // Standalone MCQ: honor explicitly planned standalone warm-ups even if a production prompt is cached;
          // for un-planned slots, avoid blocking if production is already warm.
          const peekedStandalone = judge.peekMcqEntry(picked, restsOn, {
            userId: user.id,
            variant: stats.depthExposures,
            role: "standalone",
          });
          if (!peekedStandalone && cachedProdEntry && plannedRole !== "standalone") {
            preloadedProdEntry = cachedProdEntry;
            skipBlockingMcq = true;
            judge.warmMcqs([
              {
                userId: user.id,
                unit: picked,
                restsOn,
                variant: stats.depthExposures,
                priorPrompts: stats.priorPrompts,
                learnerMemory: learnerMemoryOf(store),
                role: "standalone",
              },
            ]);
          }
        }

        const mcqEntry = skipBlockingMcq
          ? null
          : await judge.generateMcqEntry(picked, restsOn, {
              userId: user.id,
              variant: stats.depthExposures,
              priorPrompts: stats.priorPrompts,
              learnerMemory: learnerMemoryOf(store),
              role: decision.role,
              ...(pairedProduction ? { pairedProduction } : {}),
            });

        if (mcqEntry?.mcq) {
          const shuffledSource = [...mcqEntry.mcq.choices];
          for (let i = shuffledSource.length - 1; i > 0; i--) {
            const j = randomInt(i + 1);
            [shuffledSource[i], shuffledSource[j]] = [shuffledSource[j]!, shuffledSource[i]!];
          }
          const opaqueChoices: StoredMcqChoice[] = shuffledSource.map((ch, idx) => ({
            id: `c${idx + 1}`,
            source_id: ch.id,
            text: ch.text,
          }));
          const sourceToOpaque = new Map(opaqueChoices.map((ch) => [ch.source_id, ch.id]));
          const opaqueCorrectId = sourceToOpaque.get(mcqEntry.mcq.correct_id);
          const opaqueWhyWrong: Record<string, string> = {};
          for (const [srcId, reason] of Object.entries(mcqEntry.mcq.why_wrong)) {
            const opId = sourceToOpaque.get(srcId);
            if (opId) opaqueWhyWrong[opId] = reason;
          }
          const mcqAttemptId = uuidv7(now);
          const mcqTx = opaqueCorrectId
            ? store.runInTransaction(() => {
                const concurrentNew = store
                  .getActiveAttempts()
                  .find((a) => a.unit_id === picked!.id && !initialActiveIds.has(a.attempt_id));
                if (concurrentNew) {
                  return { rev: null as number | null, winner: concurrentNew };
                }
                if (!store.reserveMcqIssuance(sittingId, picked!.id, mcqAttemptId, now, mcqRole, decision.budgetForRole)) {
                  const winner = store.getActiveAttempts().find((a) => a.unit_id === picked!.id);
                  return { rev: null as number | null, winner: winner ?? null };
                }
                let pairedProdExercise: StoredDrillExercise | null = null;
                if (mcqRole === "preliminary" && preloadedProdEntry) {
                  const prodModality = preloadedProdEntry.modality ?? modality;
                  const prodV2: ExerciseV2 =
                    preloadedProdEntry.exercise ??
                    synthesizeLegacyExerciseV2({
                      id: uuidv7(now + 1),
                      unitId: picked!.id,
                      unitText: picked!.text,
                      unitKind: picked!.kind,
                      depth,
                      modality: prodModality,
                      prompt: preloadedProdEntry.prompt,
                      expectedCrux: preloadedProdEntry.crux ?? null,
                      starter: preloadedProdEntry.starter ?? null,
                    });
                  store.saveExercise(prodV2, now);
                  pairedProdExercise = {
                    id: prodV2.id,
                    prompt: preloadedProdEntry.prompt,
                    expected_crux: preloadedProdEntry.crux ?? summarizeExerciseCrux(prodV2),
                    starter: preloadedProdEntry.starter ?? prodV2.public.starter ?? null,
                    modality: prodModality,
                    bundled_unit_ids: [],
                    model: judge.routing.prompt.model,
                    policy_version: PROMPT_POLICY_VERSION,
                    v2: prodV2,
                  };
                }
                const storedMcq: StoredMcqAttempt = {
                  item_id: mcqEntry.mcq!.item_id,
                  version: mcqEntry.mcq!.version,
                  role: mcqRole,
                  premise: mcqEntry.mcq!.premise ?? null,
                  question: mcqEntry.mcq!.question ?? null,
                  choice_kind: mcqEntry.mcq!.choice_kind ?? null,
                  choices: opaqueChoices,
                  correct_id: opaqueCorrectId,
                  explanation: mcqEntry.mcq!.explanation,
                  why_wrong: opaqueWhyWrong,
                  worked_step: mcqEntry.mcq!.worked_step ?? null,
                  sitting_id: sittingId,
                  assisted: false,
                  selected_choice_id: null,
                  outcome: null,
                  phase: "gate",
                  gate_prompt: mcqEntry.prompt,
                  production:
                    mcqRole === "preliminary" && preloadedProdEntry
                      ? {
                          depth,
                          prompt: preloadedProdEntry.prompt,
                          modality: preloadedProdEntry.modality ?? modality,
                          starter: preloadedProdEntry.starter ?? null,
                          expected_crux: preloadedProdEntry.crux ?? null,
                          exercise: pairedProdExercise,
                        }
                      : null,
                };
                store.abandonActiveAttempts(picked!.id, mcqAttemptId, now);
                const rev = store.upsertAttempt({
                  attempt_id: mcqAttemptId,
                  unit_id: picked!.id,
                  depth: mcqRole === "preliminary" ? depth : "recall",
                  prompt: mcqEntry.prompt,
                  first_attempt: "",
                  turns: [],
                  status: "active",
                  assistance_count: 0,
                  active_ms: null,
                  probe_id: null,
                  grade: null,
                  result: null,
                  mcq: storedMcq,
                  created_at: now,
                  updated_at: now,
                });
                return { rev, winner: null as DrillAttemptRecord | null };
              })
            : { rev: null as number | null, winner: null as DrillAttemptRecord | null };
          if (mcqTx.winner) {
            return respondWithActiveAttempt(mcqTx.winner);
          }
          if (mcqTx.rev !== null) {
            const trend = latencyTrend(state, picked);
            return c.json({
              scheduler,
              total_units: candidates.length,
              active_habits: habits,
              judge_enabled: judge.enabled,
              rep: {
                attempt_id: mcqAttemptId,
                revision: mcqTx.rev,
                unit_id: picked.id,
                text: picked.text,
                kind: picked.kind,
                topic: picked.topic,
                depth: decision.role === "preliminary" ? depth : ("recall" as Depth),
                prompt: mcqEntry.prompt,
                modality: "mcq" as RepModality,
                mcq: {
                  role: decision.role,
                  ...(mcqEntry.mcq!.premise ? { premise: mcqEntry.mcq!.premise } : {}),
                  ...(mcqEntry.mcq!.question ? { question: mcqEntry.mcq!.question } : {}),
                  ...(mcqEntry.mcq!.choice_kind ? { choice_kind: mcqEntry.mcq!.choice_kind } : {}),
                  choices: opaqueChoices.map((ch) => ({ id: ch.id, text: ch.text })),
                },
                rests_on: restsOn,
                p_imm: score?.p_imm ?? 0,
                reviews: score?.reviews ?? 0,
                prev_latency_ms: trend.prev_ms,
                first_latency_ms: trend.first_ms,
              },
            });
          }
        }
      }
    }

    if (untouchedProdAttempt) {
      return respondWithActiveAttempt(untouchedProdAttempt);
    }

    const requestedNextIds = nextIdsParam
      ? nextIdsParam
          .split(",")
          .map((s) => s.trim())
          .filter((id) => id && id !== picked.id)
          .slice(0, 6)
      : [];

    // Phase 4: Truthful server-frozen synthesis pairing — only when explicitly enabled, non-manual, non-retry,
    // non-arc, due, both primary and companion have prior unaided production passes and no active lapse / pending MCQ check.
    const arcExcludedIds = new Set<string>([picked.id, ...(arcUnitIds ?? []), ...(excludeSynthesisIds ?? [])]);
    let synthesisCompanion: Unit | null = null;
    if (allowSynthesis && sittingId && !isManual && !isRetry && !arcId && dueIds.has(picked.id) && !preloadedProdEntry) {
      synthesisCompanion = selectSynthesisCompanion(picked, candidates, state, scores, {
        sittingIds: requestedNextIds,
        excludeIds: arcExcludedIds,
      });
    }
    const targetBundledUnits = synthesisCompanion ? [synthesisCompanion] : [];
    const targetBundledIds = targetBundledUnits.map((b) => b.id);
    const effectiveModality: RepModality = targetBundledUnits.length > 0 ? "synthesis" : modality;

    // Phase 3: If this slot belongs to a planned 2-beat Mini-Arc, pin the exact bundle issued on Beat 0
    // so Beat 1 always shares Beat 0's `shared_setup` (and never enters an arc cold if Beat 0 fell back).
    let arcEntry: Awaited<ReturnType<typeof judge.promptEntryFor>> | null = null;
    if (arcId && !isRetry && !isManual && !preloadedProdEntry && targetBundledIds.length === 0 && arcUnitIds && arcUnitIds.length >= 2) {
      const arcSessionKey = `${user.id}:${sittingId ?? "*"}:${arcId}`;
      const isBeat0 = arcUnitIds[0] === picked.id;
      const isBeat1 = arcUnitIds[1] === picked.id;
      const priorDecision = issuedArcBundles.get(arcSessionKey);

      if (priorDecision?.fallenBack) {
        // Beat 0 already fell back to standalone; keep Beat 1 standalone too.
        arcEntry = null;
      } else if (priorDecision?.beats.has(picked.id)) {
        arcEntry = priorDecision.beats.get(picked.id) ?? null;
      } else {
        const arcBeats = arcUnitIds
          .slice(0, 2)
          .map((uid) => {
            const bu = resolveUnit(state, uid);
            if (!bu) return null;
            const bd = pickDrillDepth(bu, state);
            const bst = unitExposureStats(state, bu.id, bd, now);
            const fallbackMod = bu.id === picked!.id ? effectiveModality : pickRepModality(bu, state, bd);
            const reqMod = arcFormats?.[bu.id];
            const bm = validateClientPlannedFormat(bu, state, bd, reqMod, fallbackMod);
            return {
              unit: bu,
              restsOn: bu.rests_on.map((id) => state.units[id]?.text ?? id),
              depth: bd,
              variant: bst.depthExposures,
              modality: bm,
              priorPrompts: bst.priorPrompts,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        if (arcBeats.length >= 2) {
          const bundleSig = judge.arcBundleSignature(arcBeats);
          const peekedBeats = new Map<string, Awaited<ReturnType<typeof judge.promptEntryFor>>>();
          for (const b of arcBeats) {
            const hit = judge.peekArcBeat(arcId, b.unit, b.depth, b.variant, b.modality, user.id, bundleSig);
            if (hit) peekedBeats.set(b.unit.id, hit);
          }
          const beat0Hit = peekedBeats.get(arcBeats[0]!.unit.id);
          const beat1Hit = peekedBeats.get(arcBeats[1]!.unit.id);
          const hasMatchingCachedPair =
            Boolean(beat0Hit && beat1Hit) &&
            beat0Hit!.exercise?.public.arc?.sharedSetup === beat1Hit!.exercise?.public.arc?.sharedSetup;

          if (hasMatchingCachedPair) {
            rememberArcDecision(arcSessionKey, { beats: peekedBeats, fallenBack: false, createdAt: now });
            arcEntry = peekedBeats.get(picked.id) ?? null;
          } else if (isBeat0) {
            const arcPromise = judge.generateArcBundle({
              userId: user.id,
              arcId,
              title: arcTitle || picked.topic || "Connected practice",
              beats: arcBeats,
              learnerMemory: learnerMemoryOf(store),
            });
            let raceTimer: ReturnType<typeof setTimeout> | undefined;
            const bounded = await Promise.race([
              arcPromise,
              new Promise<null>((resolve) => {
                raceTimer = setTimeout(() => resolve(null), 4_500);
                raceTimer.unref?.();
              }),
            ]).finally(() => {
              if (raceTimer !== undefined) clearTimeout(raceTimer);
            });
            if (bounded && bounded.size >= 2 && bounded.has(picked.id)) {
              rememberArcDecision(arcSessionKey, { beats: bounded, fallenBack: false, createdAt: now });
              arcEntry = bounded.get(picked.id) ?? null;
            } else {
              rememberArcDecision(arcSessionKey, { beats: new Map(), fallenBack: true, createdAt: now });
              arcEntry = null;
            }
          } else if (isBeat1) {
            // Beat 1 reached without a pinned/cached Beat 0 bundle (e.g. server restarted after Beat 0
            // or Beat 0 ran standalone): never generate a brand-new `shared_setup` Beat 0 never saw.
            arcEntry = null;
          }
        }
      }
    }

    const cachedEntry =
      preloadedProdEntry ??
      arcEntry ??
      judge.peekPromptEntry(picked, depth, restsOn, stats.depthExposures, effectiveModality, targetBundledIds, user.id);
    const cacheHit = cachedEntry !== null;
    let promptEntry =
      cachedEntry ??
      (await judge.promptEntryFor(picked, restsOn, depth, {
        userId: user.id,
        variant: stats.depthExposures,
        priorPrompts: stats.priorPrompts,
        delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
        learnerMemory: learnerMemoryOf(store),
        situationalContext: buildUnitPromptHistoryContext(state, store, picked, now),
        modality: effectiveModality,
        ...(targetBundledUnits.length > 0
          ? { bundledUnits: targetBundledUnits.map((b) => ({ id: b.id, text: b.text, kind: b.kind })) }
          : {}),
      }));
    // If a strict structured format (`fill_steps` / `spot_flaw`) failed validation and returned an uncontracted fallback,
    // NEVER serve headless structured request text as `direct` — issue a genuine `direct` exercise instead.
    if ((effectiveModality === "fill_steps" || effectiveModality === "spot_flaw") && !promptEntry.exercise?.public.artifact) {
      const directCached = judge.peekPromptEntry(picked, depth, restsOn, stats.depthExposures, "direct", [], user.id);
      promptEntry =
        directCached ??
        (await judge.promptEntryFor(picked, restsOn, depth, {
          userId: user.id,
          variant: stats.depthExposures,
          priorPrompts: stats.priorPrompts,
          delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
          learnerMemory: learnerMemoryOf(store),
          situationalContext: buildUnitPromptHistoryContext(state, store, picked, now),
          modality: "direct",
        }));
    }
    const prompt = promptEntry.prompt;
    const trend = latencyTrend(state, picked);
    const nextRec: PerfRecord = {
      ts: t0,
      op: "next",
      worker: cacheHit ? "cache" : "prompt",
      cache_hit: cacheHit,
      ok: true,
      total_ms: Date.now() - t0,
    };
    perfLog?.record(nextRec);
    c.header("Server-Timing", formatServerTiming(nextRec));

    // Eagerly prefetch the learner's exact next sitting cards first, warming planned MCQs BEFORE production prompts.
    const candById = new Map(candidates.map((u) => [u.id, u]));
    const upcoming: Unit[] = [];
    const upcomingSeen = new Set<string>([picked.id, ...targetBundledIds]);
    for (const id of requestedNextIds) {
      const u = candById.get(id);
      if (u && !upcomingSeen.has(u.id)) {
        upcoming.push(u);
        upcomingSeen.add(u.id);
      }
    }
    if (upcoming.length < 4) {
      const rankedFallback = rankDrillCandidates(
        candidates.filter((u) => !upcomingSeen.has(u.id)),
        state,
        scores,
      );
      for (const u of rankedFallback) {
        if (upcoming.length >= 4) break;
        upcoming.push(u);
        upcomingSeen.add(u.id);
      }
    }
    if (upcoming.length > 0) {
      const nextLearnerMem = learnerMemoryOf(store);
      const mcqWarm: {
        userId: string;
        unit: Unit;
        restsOn: string[];
        variant: number;
        priorPrompts: string[];
        learnerMemory?: string | null | undefined;
        role: "standalone";
      }[] = [];
      const prelimWarm: Unit[] = [];
      const prodWarm: Unit[] = [];

      if (sittingId) {
        let sUsed = store.countMcqIssuances(sittingId, "standalone");
        let pUsed = store.countMcqIssuances(sittingId, "preliminary");
        for (const u of upcoming) {
          const d = pickDrillDepth(u, state);
          const m = pickRepModality(u, state, d);
          if (dueIds.has(u.id)) {
            const dec = decideMcqRole(u, state, d, m, {
              sittingSize: Math.max(1, sittingSize || 8),
              compact: isCompact,
              standaloneUsed: sUsed,
              preliminaryUsed: pUsed,
              now,
            });
            if (dec.role === "standalone" && mcqWarm.length < 3) {
              const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
              const st = unitExposureStats(state, u.id, d, now);
              mcqWarm.push({
                userId: user.id,
                unit: u,
                restsOn: ro,
                variant: st.depthExposures,
                priorPrompts: st.priorPrompts,
                learnerMemory: nextLearnerMem,
                role: "standalone",
              });
              sUsed++;
              continue;
            }
            if (dec.role === "preliminary" && prelimWarm.length < 1) {
              prelimWarm.push(u);
              pUsed++;
              continue;
            }
          }
          prodWarm.push(u);
        }
      } else {
        prodWarm.push(...upcoming);
      }

      if (mcqWarm.length > 0) judge.warmMcqs(mcqWarm);
      for (const u of prelimWarm) {
        const d = pickDrillDepth(u, state);
        const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
        const st = unitExposureStats(state, u.id, d, now);
        const m = pickRepModality(u, state, d);
        judge.warmPreliminaryPair({
          userId: user.id,
          unit: u,
          restsOn: ro,
          depth: d,
          variant: st.depthExposures,
          priorPrompts: st.priorPrompts,
          delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
          learnerMemory: nextLearnerMem,
          modality: m,
        });
      }
      if (prodWarm.length > 0) {
        judge.warmPrompts(
          prodWarm.map((u) => {
            const d = pickDrillDepth(u, state);
            const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
            const st = unitExposureStats(state, u.id, d, now);
            const m = pickRepModality(u, state, d);
            return {
              userId: user.id,
              unit: u,
              restsOn: ro,
              depth: d,
              variant: st.depthExposures,
              priorPrompts: st.priorPrompts,
              delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
              learnerMemory: nextLearnerMem,
              modality: m,
            };
          }),
        );
      }
    }

    // Only freeze bundled companions when the validated ExerciseV2 actually mapped criteria to them.
    const verifiedBundledIds = promptEntry.exercise
      ? targetBundledIds.filter(
          (cid) =>
            promptEntry.exercise!.unitIds.includes(cid) &&
            promptEntry.exercise!.required.some((c) => c.unitId === cid),
        )
      : [];
    const verifiedBundledUnits = verifiedBundledIds
      .map((id) => state.units[id])
      .filter((u): u is Unit => Boolean(u))
      .map((u) => ({ unit_id: u.id, text: u.text, kind: u.kind }));
    const servedModality: RepModality =
      verifiedBundledIds.length > 0 ? "synthesis" : promptEntry.modality === "synthesis" ? modality : promptEntry.modality ?? modality;
    const rawServedExercise: ExerciseV2 =
      promptEntry.exercise ??
      synthesizeLegacyExerciseV2({
        id: uuidv7(now),
        unitId: picked.id,
        unitText: picked.text,
        unitKind: picked.kind,
        depth,
        modality: servedModality,
        prompt,
        expectedCrux: promptEntry.crux ?? null,
        starter: promptEntry.starter ?? null,
      });
    // Normalize downgraded exercises so a rejected synthesis bundle can never be resurrected on resume/hydration.
    const servedExercise: ExerciseV2 =
      verifiedBundledIds.length > 0
        ? rawServedExercise
        : {
            ...rawServedExercise,
            modality: servedModality,
            unitIds: [picked.id],
            required: rawServedExercise.required.map((c) => ({ ...c, unitId: picked.id })),
          };
    const prodAttemptId = uuidv7(now);
    const prodTx = store.runInTransaction(() => {
      // Concurrency guard: if ANY concurrent request (same/different sitting, retry, or MCQ/production race)
      // created a brand-new active attempt for this unit while we were generating, return that winner instead of abandoning it.
      const concurrentNew = store
        .getActiveAttempts()
        .find((a) => a.unit_id === picked!.id && !initialActiveIds.has(a.attempt_id));
      if (concurrentNew) {
        return { rev: null as number | null, existing: concurrentNew };
      }
      if (!isRetry) {
        const concurrentActive = store.getActiveAttempts().find((a) => a.unit_id === picked!.id);
        if (concurrentActive) {
          return { rev: null as number | null, existing: concurrentActive };
        }
      }
      store.saveExercise(servedExercise, now);
      store.abandonActiveAttempts(picked!.id, prodAttemptId, now);
      const rev = store.upsertAttempt({
        attempt_id: prodAttemptId,
        unit_id: picked!.id,
        depth,
        prompt,
        first_attempt: "",
        turns: [],
        status: "active",
        assistance_count: 0,
        active_ms: null,
        probe_id: null,
        grade: null,
        result: null,
        exercise: {
          id: servedExercise.id,
          prompt,
          expected_crux: promptEntry.crux ?? summarizeExerciseCrux(servedExercise),
          starter: promptEntry.starter ?? servedExercise.public.starter ?? null,
          modality: servedModality,
          bundled_unit_ids: verifiedBundledIds,
          model: judge.routing.prompt.model,
          policy_version: PROMPT_POLICY_VERSION,
          v2: servedExercise,
        },
        attempt_state: initAttemptState(servedExercise, 0),
        created_at: now,
        updated_at: now,
      });
      return { rev, existing: null as DrillAttemptRecord | null };
    });
    if (prodTx.existing) {
      return respondWithActiveAttempt(prodTx.existing);
    }
    const issuedProdRev = prodTx.rev!;

    judge.prewarmAttemptSession({
      userId: user.id,
      attemptId: prodAttemptId,
      expectedRevision: issuedProdRev,
    });

    return c.json({
      scheduler,
      total_units: candidates.length,
      active_habits: habits,
      judge_enabled: judge.enabled,
      rep: {
        attempt_id: prodAttemptId,
        revision: issuedProdRev,
        unit_id: picked.id,
        exercise_id: servedExercise.id,
        text: picked.text,
        kind: picked.kind,
        topic: picked.topic,
        depth,
        prompt,
        ...exercisePromptParts(servedExercise),
        modality: servedModality,
        ...(promptEntry.starter ? { starter: promptEntry.starter } : {}),
        ...(verifiedBundledIds.length > 0
          ? { bundled_unit_ids: verifiedBundledIds, bundled_units: verifiedBundledUnits }
          : {}),
        rests_on: restsOn,
        p_imm: score?.p_imm ?? 0,
        reviews: score?.reviews ?? 0,
        prev_latency_ms: trend.prev_ms,
        first_latency_ms: trend.first_ms,
      },
    });
  }

  app.get("/api/drill/next", (c) => {
    const pr = (c.req.query("planned_role") ?? "").trim();
    const plannedRole = pr === "standalone" || pr === "preliminary" || pr === "none" ? pr : undefined;
    const plannedFormat = parseAllowedPlannedFormat(c.req.query("planned_format"));
    const arcId = (c.req.query("arc_id") ?? "").trim() || undefined;
    const arcTitle = (c.req.query("arc_title") ?? "").trim() || undefined;
    const rawArcUnits = (c.req.query("arc_units") ?? "").trim();
    const arcUnitIds = rawArcUnits
      ? rawArcUnits
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 3)
      : undefined;
    const arcFormats = parseArcFormatsParam(c.req.query("arc_formats"));
    const rawExcludeSynth = (c.req.query("exclude_synthesis_ids") ?? "").trim();
    const excludeSynthesisIds = rawExcludeSynth
      ? rawExcludeSynth
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 8)
      : undefined;
    return issueDrillRep(c, {
      requestedId: c.req.query("unit_id"),
      excludeId: c.req.query("exclude"),
      sittingId: (c.req.query("sitting_id") ?? "").trim() || null,
      sittingSize: Math.max(0, Number.parseInt(c.req.query("sitting_size") ?? "0", 10) || 0),
      isCompact: c.req.query("compact") === "1",
      isManual: c.req.query("manual") === "1",
      isRetry: c.req.query("retry") === "1",
      nextIdsParam: (c.req.query("next_ids") ?? "").trim(),
      plannedRole,
      plannedFormat,
      arcId,
      arcTitle,
      arcUnitIds,
      arcFormats,
      excludeSynthesisIds,
      allowSynthesis: c.req.query("allow_synthesis") === "1",
    });
  });

  app.post("/api/drill/issue", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      unit_id?: string;
      exclude?: string;
      sitting_id?: string;
      sitting_size?: number;
      compact?: boolean;
      manual?: boolean;
      retry?: boolean;
      next_ids?: string[] | string;
      planned_role?: "standalone" | "preliminary" | "none";
      planned_format?: string;
      arc_id?: string;
      arc_title?: string;
      arc_unit_ids?: string[];
      arc_formats?: Record<string, string>;
      exclude_synthesis_ids?: string[];
      allow_synthesis?: boolean;
    } | null;
    const nextIdsStr = Array.isArray(body?.next_ids)
      ? body.next_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).join(",")
      : typeof body?.next_ids === "string"
        ? body.next_ids.trim()
        : (c.req.query("next_ids") ?? "").trim();
    const rawPr = body?.planned_role ?? (c.req.query("planned_role") ?? "").trim();
    const plannedRole = rawPr === "standalone" || rawPr === "preliminary" || rawPr === "none" ? rawPr : undefined;
    const plannedFormat = parseAllowedPlannedFormat(body?.planned_format ?? c.req.query("planned_format"));
    const arcId = (typeof body?.arc_id === "string" ? body.arc_id.trim() : (c.req.query("arc_id") ?? "").trim()) || undefined;
    const arcTitle =
      (typeof body?.arc_title === "string" ? body.arc_title.trim() : (c.req.query("arc_title") ?? "").trim()) || undefined;
    const arcUnitIds = Array.isArray(body?.arc_unit_ids)
      ? body.arc_unit_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 3)
      : undefined;
    const arcFormats = parseArcFormatsParam(body?.arc_formats ?? c.req.query("arc_formats"));
    const excludeSynthesisIds = Array.isArray(body?.exclude_synthesis_ids)
      ? body.exclude_synthesis_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 8)
      : (c.req.query("exclude_synthesis_ids") ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 8) || undefined;
    return issueDrillRep(c, {
      requestedId: typeof body?.unit_id === "string" && body.unit_id.trim() ? body.unit_id.trim() : c.req.query("unit_id"),
      excludeId: typeof body?.exclude === "string" && body.exclude.trim() ? body.exclude.trim() : c.req.query("exclude"),
      sittingId:
        (typeof body?.sitting_id === "string" ? body.sitting_id.trim() : "") ||
        (c.req.query("sitting_id") ?? "").trim() ||
        null,
      sittingSize:
        typeof body?.sitting_size === "number" && Number.isFinite(body.sitting_size)
          ? Math.max(0, Math.floor(body.sitting_size))
          : Math.max(0, Number.parseInt(c.req.query("sitting_size") ?? "0", 10) || 0),
      isCompact: body?.compact === true || c.req.query("compact") === "1",
      isManual: body?.manual === true || c.req.query("manual") === "1",
      isRetry: body?.retry === true || c.req.query("retry") === "1",
      nextIdsParam: nextIdsStr,
      plannedRole,
      plannedFormat,
      arcId,
      arcTitle,
      arcUnitIds,
      arcFormats,
      excludeSynthesisIds: excludeSynthesisIds && excludeSynthesisIds.length > 0 ? excludeSynthesisIds : undefined,
      allowSynthesis: body?.allow_synthesis === true || c.req.query("allow_synthesis") === "1",
    });
  });

  app.post("/api/drill/check", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      attempt_id?: string;
      _turn_id?: string;
      _lease_token?: string;
      exercise_id?: string;
      expected_revision?: number;
      unit_id?: string;
      depth?: Depth;
      prompt?: string;
      attempt?: string;
      choice_id?: string;
      idk?: boolean;
      reveal?: boolean;
      continue_to_production?: boolean;
      sketch_data_url?: string | null;
      history?: { attempt: string; feedback: string }[];
      latency_ms?: number | null;
      hints_used?: number;
      hint_only?: boolean;
      show_pivot?: boolean;
      clarify?: boolean;
      submitted_starter?: boolean;
      hole_entries?: Record<string, string>;
      hole_note?: string;
      selected_step_id?: string;
      modality?: RepModality;
      bundled_unit_ids?: string[];
    } | null;

    // An old hint request can contain a partial answer. Never grade it as a submission.
    if (body?.hint_only) return c.json({ error: "Use clarify to ask for a hint." }, 410);

    // Resolve an issued attempt BEFORE trusting client modality, depth, prompt, or bundle fields.
    const reqAttemptId = typeof body?.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : null;
    const preAttempt = reqAttemptId ? store.getAttempt(reqAttemptId) : null;

    // Explicit "Try the full problem anyway" after a preliminary gate short-circuit (wrong/idk):
    // idempotently spawns ONE Stage 2 guided production attempt without mutating Stage 1's settled grade/result.
    if (body?.continue_to_production === true && preAttempt?.mcq?.role === "preliminary" && preAttempt.mcq.production) {
      const prod = preAttempt.mcq.production;
      const nowCont = Date.now();
      const chosenChoice = preAttempt.mcq.selected_choice_id
        ? preAttempt.mcq.choices.find((ch) => ch.id === preAttempt.mcq!.selected_choice_id)
        : undefined;
      const { contAttemptId, contRevision } = store.runInTransaction(() => {
        const latestStage1 = store.getAttempt(preAttempt.attempt_id);
        const prevContId = latestStage1?.mcq?.continued_attempt_id;
        if (prevContId) {
          const existingCont = store.getAttempt(prevContId);
          if (existingCont) {
            return { contAttemptId: existingCont.attempt_id, contRevision: existingCont.revision ?? 0 };
          }
        }
        const newAttemptId = uuidv7(nowCont);
        const continuedMcq: StoredMcqAttempt = {
          ...preAttempt.mcq!,
          phase: "production",
          assisted: true,
          gate_continued: true,
        };
        store.abandonActiveAttempts(preAttempt.unit_id, newAttemptId, nowCont);
        const rev = store.upsertAttempt({
          attempt_id: newAttemptId,
          unit_id: preAttempt.unit_id,
          depth: prod.depth,
          prompt: prod.prompt,
          first_attempt: "",
          turns: [],
          status: "active",
          assistance_count: 1,
          active_ms: null,
          probe_id: null,
          grade: null,
          result: null,
          exercise: prod.exercise ?? null,
          attempt_state: prod.exercise?.v2 ? initAttemptState(prod.exercise.v2, 0) : null,
          mcq: continuedMcq,
          created_at: nowCont,
          updated_at: nowCont,
        });
        // Persist continuation link on Stage 1 so retries always return this exact Stage 2 attempt_id.
        if (latestStage1?.mcq) {
          const updatedStage1Mcq: StoredMcqAttempt = { ...latestStage1.mcq, continued_attempt_id: newAttemptId };
          store.db
            .prepare("UPDATE drill_attempts SET mcq_json = ? WHERE attempt_id = ?")
            .run(JSON.stringify(updatedStage1Mcq), preAttempt.attempt_id);
        }
        return { contAttemptId: newAttemptId, contRevision: rev };
      });
      return c.json({
        ok: true,
        gate_passed: false,
        gate_transition: "production",
        attempt_id: contAttemptId,
        revision: contRevision,
        next_stage: {
          attempt_id: contAttemptId,
          revision: contRevision,
          ...(prod.exercise?.id ? { exercise_id: prod.exercise.id } : {}),
          depth: prod.depth,
          prompt: prod.prompt,
          ...exercisePromptParts(prod.exercise ?? preAttempt.exercise),
          modality: prod.modality as RepModality,
          starter: prod.starter ?? null,
          gate_summary: {
            prompt: preAttempt.mcq.gate_prompt ?? preAttempt.prompt,
            chosen_text: chosenChoice?.text ?? "",
            outcome: preAttempt.mcq.outcome ?? "idk",
            assisted: true,
            continued_after_miss: true,
          },
        },
      });
    }

    if (preAttempt?.status === "passed" && preAttempt.result) {
      if (preAttempt.mcq && preAttempt.mcq.phase !== "production") {
        const isIdk = Boolean(body?.idk);
        const isReveal = Boolean(body?.reveal || body?.show_pivot);
        const choiceId = typeof body?.choice_id === "string" ? body.choice_id.trim() : "";
        const storedOutcome = preAttempt.mcq.outcome;
        const matchesStored = isIdk
          ? storedOutcome === "idk" || storedOutcome === "revealed"
          : isReveal
            ? storedOutcome === "revealed" || storedOutcome === "idk"
            : Boolean(choiceId && storedOutcome !== "revealed" && storedOutcome !== "idk" && preAttempt.mcq.selected_choice_id === choiceId);
        if (!matchesStored) {
          return c.json({ error: "MCQ attempt already settled with a different answer" }, 409);
        }
      }
      return c.json(preAttempt.result);
    }

    // Idempotent retry of a preliminary gate pass when the attempt already advanced to Stage 2 production.
    if (
      preAttempt?.mcq?.role === "preliminary" &&
      preAttempt.mcq.phase === "production" &&
      preAttempt.mcq.production &&
      typeof body?.choice_id === "string" &&
      body.choice_id.trim() &&
      !body?.attempt
    ) {
      if (body.choice_id.trim() !== preAttempt.mcq.selected_choice_id) {
        return c.json({ error: "Preliminary gate already settled with a different answer" }, 409);
      }
      const prod = preAttempt.mcq.production;
      const prodExerciseId = preAttempt.exercise?.id ?? prod.exercise?.id ?? null;
      const chosenChoice = preAttempt.mcq.choices.find((ch) => ch.id === preAttempt.mcq!.selected_choice_id);
      return c.json({
        ok: true,
        gate_passed: true,
        gate_transition: "production",
        attempt_id: preAttempt.attempt_id,
        next_stage: {
          attempt_id: preAttempt.attempt_id,
          ...(prodExerciseId ? { exercise_id: prodExerciseId } : {}),
          depth: prod.depth,
          prompt: prod.prompt,
          ...exercisePromptParts(prod.exercise ?? preAttempt.exercise),
          modality: prod.modality as RepModality,
          starter: prod.starter ?? null,
          gate_summary: {
            prompt: preAttempt.mcq.gate_prompt ?? preAttempt.prompt,
            chosen_text: chosenChoice?.text ?? "",
            outcome: preAttempt.mcq.outcome ?? "correct",
            assisted: Boolean(preAttempt.mcq.assisted),
            continued_after_miss: Boolean(preAttempt.mcq.gate_continued),
          },
        },
      });
    }

    // Deterministic, zero-LLM grading for server-issued MCQ attempts (Stage 1 gate or standalone).
    if (preAttempt?.mcq && preAttempt.mcq.phase !== "production") {
      const mcq = preAttempt.mcq;
      const uMcq = resolveUnit(store.state, preAttempt.unit_id);
      if (!uMcq) return c.json({ error: "unknown unit" }, 404);
      const isIdk = Boolean(body?.idk);
      const isReveal = !isIdk && Boolean(body?.reveal || body?.show_pivot);
      const choiceId = typeof body?.choice_id === "string" ? body.choice_id.trim() : "";
      const chosen = !isIdk && !isReveal && choiceId ? mcq.choices.find((ch) => ch.id === choiceId) : undefined;
      if (!isIdk && !isReveal && !chosen) {
        return c.json({ error: "valid choice_id, idk, or reveal required" }, 400);
      }

      const now = Date.now();
      const { scheduler, scores } = scoreAll(store.state, store.scheduler, now, store.listUnitDueOverrides());
      const preScore = scores.get(uMcq.id);
      const latencyMs = typeof body?.latency_ms === "number" && body.latency_ms >= 0 ? Math.round(body.latency_ms) : null;
      const assisted = Boolean(mcq.assisted);
      let outcome: McqOutcome;
      let grade: Grade;
      let message: string;
      let whyWrongSelected: string | null = null;
      if (isIdk) {
        outcome = "idk";
        grade = "again";
        message = mcq.explanation;
      } else if (isReveal) {
        outcome = "revealed";
        grade = "again";
        message = mcq.explanation;
      } else if (chosen!.id === mcq.correct_id) {
        outcome = assisted ? "assisted_correct" : "correct";
        grade = "hard";
        message = mcq.explanation;
      } else {
        outcome = "wrong";
        grade = "again";
        whyWrongSelected = mcq.why_wrong[chosen!.id] ?? null;
        message = whyWrongSelected ? `${whyWrongSelected}\n\n${mcq.explanation}` : mcq.explanation;
      }

      // Two-stage Preliminary Gate PASS: advance atomically to Stage 2 production without emitting a separate probe yet!
      if (mcq.role === "preliminary" && (outcome === "correct" || outcome === "assisted_correct") && mcq.production) {
        const prod = mcq.production;
        const gatePrompt = mcq.gate_prompt ?? preAttempt.prompt;
        const nextMcq: StoredMcqAttempt = {
          ...mcq,
          phase: "production",
          gate_prompt: gatePrompt,
          selected_choice_id: chosen!.id,
          outcome,
          gate_latency_ms: latencyMs,
          gate_passed_at: now,
        };
        store.upsertAttempt({
          ...preAttempt,
          depth: prod.depth,
          prompt: prod.prompt,
          status: "active",
          assistance_count: assisted ? Math.max(1, preAttempt.assistance_count) : preAttempt.assistance_count,
          exercise: prod.exercise ?? preAttempt.exercise ?? null,
          mcq: nextMcq,
          updated_at: now,
        });
        return c.json({
          ok: true,
          gate_passed: true,
          gate_transition: "production",
          attempt_id: preAttempt.attempt_id,
          next_stage: {
            attempt_id: preAttempt.attempt_id,
            ...(prod.exercise?.id ? { exercise_id: prod.exercise.id } : {}),
            depth: prod.depth,
            prompt: prod.prompt,
            ...exercisePromptParts(prod.exercise ?? preAttempt.exercise),
            modality: prod.modality as RepModality,
            starter: prod.starter ?? null,
            gate_summary: {
              prompt: gatePrompt,
              chosen_text: chosen!.text,
              outcome,
              assisted,
              continued_after_miss: false,
            },
          },
        });
      }

      const ev = makeEvent(
        "unit.probed",
        {
          unit_id: uMcq.id,
          depth: "recall",
          slot: "seam",
          prompt: preAttempt.prompt.slice(0, 1000),
          answer_message_id: null,
          grade,
          corrected_grade: null,
          hints: assisted ? 1 : 0,
          latency_ms: latencyMs,
          scheduler,
          predicted_recall: preScore ? preScore.p_imm : null,
          modality: "mcq",
          ...(mcq.role ? { mcq_role: mcq.role } : {}),
          mcq_item_id: mcq.item_id,
          mcq_outcome: outcome,
          ...(chosen ? { mcq_choice_id: chosen.id } : {}),
        },
        { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
      );
      store.append([ev]);

      const after = scoreAll(store.state, store.scheduler, now + 2, store.listUnitDueOverrides());
      const afterScore = after.scores.get(uMcq.id);
      const nextInMs = afterScore?.next_in_ms ?? null;
      const scheduledIntervalMs = afterScore?.scheduled_interval_ms ?? null;
      const scheduleKind = afterScore?.schedule_kind;
      const refreshedMcqUnit = store.state.units[uMcq.id] ?? uMcq;
      const nextReviewMode: "relearn" | "production" | "any" =
        outcome === "wrong" || outcome === "idk" || outcome === "revealed" || outcome === "assisted_correct"
          ? "relearn"
          : !mcq.role || scheduleKind === "relearn"
            ? "production"
            : "any";

      const payload = {
        ok: true,
        grade,
        message,
        tier: "system1" as const,
        attempt_id: preAttempt.attempt_id,
        added_units: [] as { unit_id: string; text: string; kind: string; observe_only: boolean }[],
        probe_id: ev.id,
        latency_ms: latencyMs,
        prev_latency_ms: null,
        next_in_ms: nextInMs,
        prev_interval_ms: preScore?.scheduled_interval_ms ?? null,
        prev_schedule_kind: preScore?.schedule_kind ?? "first",
        scheduled_interval_ms: scheduledIntervalMs,
        ...(scheduleKind ? { schedule_kind: scheduleKind } : {}),
        next_depth: pickDrillDepth(refreshedMcqUnit, store.state),
        scheduler,
        mcq_result: {
          role: (mcq.role ?? "standalone") as McqRole,
          outcome,
          selected_choice_id: chosen?.id ?? null,
          correct_id: mcq.correct_id,
          explanation: mcq.explanation,
          why_wrong_selected: whyWrongSelected,
          worked_step: mcq.worked_step ?? null,
          can_continue_production: Boolean(mcq.role === "preliminary" && mcq.production),
          next_review_mode: nextReviewMode,
        },
      };

      store.upsertAttempt({
        ...preAttempt,
        first_attempt: chosen ? chosen.text : isIdk ? "I don't know · Show answer" : "Show answer",
        turns: [
          ...preAttempt.turns,
          { user: chosen ? chosen.text : isIdk ? "I don't know" : "Show answer", coach: message },
        ],
        status: "passed",
        active_ms: latencyMs,
        probe_id: ev.id,
        grade,
        result: payload,
        mcq: { ...mcq, phase: "settled", selected_choice_id: chosen?.id ?? null, outcome },
        updated_at: now,
      });

      return c.json(payload);
    }

    if (!body?.unit_id) return c.json({ error: "unit_id required" }, 400);
    const state = store.state;
    const u = resolveUnit(state, body.unit_id);
    if (!u) return c.json({ error: "unknown unit" }, 404);
    const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
    const depth: Depth = body.depth && ["recall", "rebuild", "explain", "use"].includes(body.depth) ? body.depth : pickDrillDepth(u, state);
    const preStats = unitExposureStats(state, u.id, depth, Date.now());
    const stage2Prod = preAttempt?.mcq?.phase === "production" ? preAttempt.mcq.production : null;
    const savedExercise = preAttempt?.exercise ?? stage2Prod?.exercise ?? null;
    const boundExercise =
      savedExercise?.v2 ??
      (typeof body.exercise_id === "string" && body.exercise_id.trim()
        ? store.getExercise(body.exercise_id.trim())
        : null);
    // Prefer server-frozen bundle from the issued exercise/attempt (including explicit empty array `[]`
    // on downgraded synthesis reps); legacy v2 records require a mapped criterion before inferring a companion.
    const frozenBundledIds =
      extractStoredBundledIds(savedExercise, u.id) ??
      (boundExercise
        ? boundExercise.unitIds.filter((id) => id !== u.id && boundExercise.required.some((c) => c.unitId === id))
        : null);
    const bundledIds =
      frozenBundledIds !== null
        ? frozenBundledIds.slice(0, 3)
        : Array.isArray(body.bundled_unit_ids)
          ? body.bundled_unit_ids.filter((id): id is string => typeof id === "string" && id !== u.id).slice(0, 3)
          : [];
    const bundledUnits = bundledIds
      .map((id) => resolveUnit(state, id))
      .filter((x): x is Unit => Boolean(x && x.status === "active" && !x.observe_only && x.id !== u.id));
    const reqModality: RepModality =
      body.modality &&
      ["direct", "fix_bug", "faded_skeleton", "fill_steps", "spot_flaw", "contrast", "synthesis"].includes(body.modality)
        ? body.modality
        : pickRepModality(u, state, depth, bundledUnits);
    const samePrompt = (a: string | null | undefined, b: string | null | undefined) =>
      Boolean(a && b && a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " "));
    const peekedEntry =
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, reqModality, bundledIds, user.id) ??
      (reqModality === "direct" && bundledIds.length === 0
        ? judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, "direct", [], user.id)
        : null);
    const requestedCheckPrompt = body.prompt?.trim() || stage2Prod?.prompt || "";
    const cachedPromptEntry =
      peekedEntry && (!requestedCheckPrompt || samePrompt(peekedEntry.prompt, requestedCheckPrompt))
        ? peekedEntry
        : null;
    const prompt =
      savedExercise?.prompt ||
      (boundExercise ? renderExercisePrompt(boundExercise) : "") ||
      requestedCheckPrompt ||
      cachedPromptEntry?.prompt ||
      (await judge.promptFor(u, restsOn, depth, { userId: user.id }));
    const checkExerciseV2: ExerciseV2 =
      boundExercise ??
      cachedPromptEntry?.exercise ??
      synthesizeLegacyExerciseV2({
        id: savedExercise?.id ?? (typeof body.exercise_id === "string" && body.exercise_id.trim() ? body.exercise_id.trim() : uuidv7()),
        unitId: u.id,
        unitText: u.text,
        unitKind: u.kind,
        depth,
        modality: reqModality,
        prompt,
        expectedCrux: savedExercise?.expected_crux || stage2Prod?.expected_crux || cachedPromptEntry?.crux || null,
        starter: savedExercise?.starter ?? stage2Prod?.starter ?? cachedPromptEntry?.starter ?? null,
        bundledUnitIds: bundledIds,
      });
    const expectedCrux =
      savedExercise?.expected_crux ||
      (boundExercise ? summarizeExerciseCrux(boundExercise) : "") ||
      stage2Prod?.expected_crux ||
      cachedPromptEntry?.crux ||
      summarizeExerciseCrux(checkExerciseV2);
    const activeStarter =
      savedExercise?.starter ?? boundExercise?.public.starter ?? stage2Prod?.starter ?? cachedPromptEntry?.starter ?? null;
    const exerciseSnapshot: StoredDrillExercise = savedExercise ?? {
      id: checkExerciseV2.id,
      prompt,
      expected_crux: expectedCrux ?? null,
      starter: activeStarter,
      modality: reqModality,
      model: judge.routing.prompt.model,
      policy_version: PROMPT_POLICY_VERSION,
      v2: checkExerciseV2,
    };
    const firstContact = u.told && preStats.passes === 0;
    const showPivot = Boolean(body.show_pivot);

    const rawHoleEntries =
      body.hole_entries && typeof body.hole_entries === "object" && !Array.isArray(body.hole_entries)
        ? Object.fromEntries(
            Object.entries(body.hole_entries)
              .filter(([k, v]) => typeof k === "string" && typeof v === "string")
              .map(([k, v]) => [k.trim(), v.trim()]),
          )
        : undefined;
    const rawHoleNote = typeof body.hole_note === "string" ? body.hole_note.trim() : "";
    const learnerOnlyEvidenceText = rawHoleEntries
      ? [...Object.values(rawHoleEntries).filter(Boolean), ...(rawHoleNote ? [rawHoleNote] : [])].join(" ").trim()
      : undefined;
    const selectedStepId = typeof body.selected_step_id === "string" && body.selected_step_id.trim() ? body.selected_step_id.trim() : undefined;
    const flawSpec = checkExerciseV2?.modality === "spot_flaw" ? checkExerciseV2.flaw : undefined;
    const flawSteps = checkExerciseV2?.public.artifact?.kind === "flawed_steps" ? checkExerciseV2.public.artifact.steps : undefined;

    const attempt = (body.attempt ?? "").trim();
    const sketch = typeof body.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    if (!attempt && !sketch && !showPivot && !selectedStepId) return c.json({ error: "write an attempt or sketch first" }, 400);

    const attemptId = typeof body.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : uuidv7();
    const existingAttempt = store.getAttempt(attemptId);
    if (existingAttempt?.status === "passed" && existingAttempt.result) {
      return c.json(existingAttempt.result);
    }

    // Explicit clarifying question on an open drill: never invoke the grader or close the rep.
    if (Boolean(body.clarify) && !showPivot) {
      const nowClarify = Date.now();
      const trendClarify = latencyTrend(state, u);
      const priorClarifyTurns: { role: "user" | "assistant"; text: string }[] = [];
      let totalCommittedTurns = 0;
      for (const t of existingAttempt?.turns ?? []) {
        if (t.failed) continue;
        totalCommittedTurns++;
        if (t.user.trim()) priorClarifyTurns.push({ role: "user", text: t.user });
        if (t.coach.trim()) priorClarifyTurns.push({ role: "assistant", text: t.coach });
      }
      return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
        const clarifyTurnId = (typeof body._turn_id === "string" && body._turn_id.trim()) || uuidv7(nowClarify + 1);
        const clarifyAttemptState = normalizeAttemptState(
          existingAttempt?.attempt_state,
          checkExerciseV2,
          existingAttempt?.revision ?? 0,
        );
        const clarified = await judge.clarifyDrill(
          {
            sessionKey: `attempt:${user.id}:${attemptId}`,
            expectedPriorTurns: totalCommittedTurns,
            agentContext: {
              userId: user.id,
              profile: "drill_coach",
              mode: "CLARIFY",
              resource: { kind: "attempt", id: attemptId },
              expectedRevision: existingAttempt?.revision ?? 0,
              exercise: checkExerciseV2,
              attemptState: clarifyAttemptState,
              turnId: clarifyTurnId,
            },
            prompt,
            starter: activeStarter,
            unitId: u.id,
            unitText: u.text,
            unitKind: u.kind,
            depth,
            exercise: checkExerciseV2,
            attemptState: clarifyAttemptState,
            activeHabitItems: activeHabits(state).map((h) => ({ id: h.id, text: h.text })),
            turnId: clarifyTurnId,
            question: attempt,
            turns: priorClarifyTurns,
            learnerMemory: learnerMemoryOf(store),
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
        if (signal?.aborted) {
          return {
            ok: false,
            grade: "again" as Grade,
            message: clarified.message,
            tier: "system2" as const,
            attempt_id: attemptId,
            added_units: [],
            probe_id: null,
            latency_ms: null,
            prev_latency_ms: trendClarify.prev_ms,
            next_in_ms: null,
            scheduler: schedulerName(store.scheduler.name),
          };
        }
        // Terminal-status guard: never let a late Ask reopen or overwrite an already-passed rep.
        const latestAttempt = store.getAttempt(attemptId);
        if (latestAttempt?.status !== "passed") {
          const deltaAssist = clarified.failed
            ? 0
            : assistanceIncrementForHelpLevel(clarified.help_level, clarified.substantive_help);
          const nextAssistance = (latestAttempt?.assistance_count ?? 0) + deltaAssist;
          const prevTurns = latestAttempt?.turns?.filter((t) => !t.failed) ?? [];
          store.abandonActiveAttempts(u.id, attemptId, nowClarify);
          store.upsertAttempt({
            attempt_id: attemptId,
            unit_id: u.id,
            depth,
            prompt,
            first_attempt: latestAttempt?.first_attempt || attempt,
            turns: [
              ...prevTurns,
              {
                id: clarifyTurnId,
                user: attempt,
                coach: clarified.message,
                kind: "clarify",
                ...(clarified.failed ? { failed: true } : {}),
              },
            ],
            status: "active",
            assistance_count: nextAssistance,
            active_ms: latestAttempt?.active_ms ?? null,
            probe_id: null,
            grade: null,
            result: null,
            exercise: latestAttempt?.exercise ?? exerciseSnapshot,
            attempt_state: clarified.decision?.nextState ?? latestAttempt?.attempt_state ?? clarifyAttemptState,
            created_at: latestAttempt?.created_at ?? nowClarify,
            updated_at: nowClarify,
          });
        }
        return {
          ok: false,
          grade: "again" as Grade,
          message: clarified.message,
          tier: "system2" as const,
          ...(clarified.failed ? { failed: true } : {}),
          attempt_id: attemptId,
          added_units: [],
          probe_id: null,
          latency_ms: null,
          prev_latency_ms: trendClarify.prev_ms,
          next_in_ms: null,
          scheduler: schedulerName(store.scheduler.name),
        };
      }, "follow-up");
    }

    const now = Date.now();
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const preScore = scores.get(u.id);
    const trend = latencyTrend(state, u);
    const habits = activeHabits(state);
    const latencyMs = typeof body.latency_ms === "number" && body.latency_ms >= 0 ? Math.round(body.latency_ms) : null;
    const storedCheckAssistance = Math.max(
      existingAttempt?.assistance_count ?? 0,
      preAttempt?.mcq?.phase === "production" ? preAttempt.assistance_count : 0,
    );
    const hintsUsed = Math.max(0, Math.round(body.hints_used ?? 0), storedCheckAssistance);

    const storedPriorTurns = (existingAttempt?.turns ?? []).filter((t) => !t.failed);
    const clientHistory = Array.isArray(body.history)
      ? body.history
          .filter((h): h is { attempt: string; feedback: string } => typeof h?.attempt === "string" && typeof h?.feedback === "string")
          .slice(-4)
      : [];
    const history =
      storedPriorTurns.length > 0
        ? storedPriorTurns.slice(-6).map((t) => ({ attempt: t.user, feedback: t.coach }))
        : clientHistory.length > 0
          ? clientHistory
          : undefined;


    const checkTurnId = (typeof body._turn_id === "string" && body._turn_id.trim()) || uuidv7(now + 1);
    const checkAttemptState = normalizeAttemptState(
      existingAttempt?.attempt_state,
      checkExerciseV2,
      existingAttempt?.revision ?? 0,
    );
    const activeHabitItems = habits.map((h) => ({ id: h.id, text: h.text }));

    return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
      // Deterministic Spot-the-Flaw boundary:
      // - Strip leading `"Step N: "` prefix before measuring explanation length or verifying learner quotes.
      // - Wrong line with trivial/empty explanation (<12 learner chars): record one honest miss + worked correction immediately (zero whack-a-mole).
      // - Right line, OR wrong line with substantive >=12-char diagnosis: evaluate via judge with `evidenceText: rawLearnerReason`
      //   so server-injected step context NEVER counts as learner text, verbatim evidence, or grade-length inflation.
      // - On a wrong line, accept a pass ONLY via affirmative learner-grounded `equivalent_proof`, preserve `clarify_keep_open`
      //   without spoiling, and otherwise close cleanly as one honest miss with `flawSpec.correction`.
      const isSpotFlawTurn = Boolean(flawSpec && flawSteps && selectedStepId && !showPivot);
      const pickedCorrectLine = Boolean(isSpotFlawTurn && selectedStepId === flawSpec!.stepId);
      const selectedStepIdx = isSpotFlawTurn ? flawSteps!.findIndex((s) => s.id === selectedStepId) : -1;
      const correctStepIdx = flawSpec && flawSteps ? flawSteps.findIndex((s) => s.id === flawSpec.stepId) : -1;
      const rawLearnerReason = isSpotFlawTurn
        ? attempt.replace(/^Step\s+\d+\s*:\s*/i, "").trim()
        : attempt;
      const wrongLineShortCircuit = Boolean(isSpotFlawTurn && !pickedCorrectLine && rawLearnerReason.length < 12);

      let verdict: Awaited<ReturnType<typeof judge.check>>;
      if (wrongLineShortCircuit && flawSpec) {
        const pickedLabel = selectedStepIdx >= 0 ? `Step ${selectedStepIdx + 1}` : "That step";
        const correctLabel = correctStepIdx >= 0 ? `Step ${correctStepIdx + 1}` : "the earlier step";
        const msg = `${pickedLabel} is valid — the first invalid transition is **${correctLabel}**. ${flawSpec.correction}`;
        onText?.(msg);
        const closedMissDecision = decideAttemptTurn({
          mode: "REVEAL",
          exercise: checkExerciseV2,
          prevState: checkAttemptState,
          turnId: checkTurnId,
          learnerText: rawLearnerReason,
          latencyMs,
          clientHints: Math.max(1, hintsUsed),
        });
        verdict = {
          ok: true,
          grade: "again",
          message: msg,
          tier: "system1",
          decision: closedMissDecision,
        };
      } else {
        const judgeAttemptText = isSpotFlawTurn && flawSpec
          ? `[Learner selected step ${selectedStepId}${selectedStepIdx >= 0 ? ` (Step ${selectedStepIdx + 1})` : ""}; server target first-flaw step is ${flawSpec.stepId}${correctStepIdx >= 0 ? ` (Step ${correctStepIdx + 1})` : ""}.${pickedCorrectLine ? " Selection matches target step." : " Selection differs from target step—credit met ONLY via equivalent_proof if learner explicitly diagnoses the exact root flaw in the target step."}]\n${rawLearnerReason || "(no explanation provided)"}`
          : attempt;
        const effectiveEvidenceText = isSpotFlawTurn ? rawLearnerReason : learnerOnlyEvidenceText;
        verdict = await judge.check(
          {
            sessionKey: `attempt:${user.id}:${attemptId}`,
            expectedPriorTurns: storedPriorTurns.length,
            agentContext: {
              userId: user.id,
              profile: "drill_coach",
              mode: showPivot ? "REVEAL" : "CHECK",
              resource: { kind: "attempt", id: attemptId },
              expectedRevision: existingAttempt?.revision ?? 0,
              exercise: checkExerciseV2,
              attemptState: checkAttemptState,
              turnId: checkTurnId,
              latencyMs,
              clientHints: showPivot ? Math.max(1, hintsUsed) : hintsUsed,
            },
            prompt,
            expectedCrux,
            firstContact,
            showPivot,
            unitId: u.id,
            unitText: u.text,
            unitKind: u.kind,
            depth,
            attempt: judgeAttemptText,
            ...(effectiveEvidenceText !== undefined ? { evidenceText: effectiveEvidenceText } : {}),
            sketchDataUrl: sketch,
            history,
            activeHabitItems,
            exercise: checkExerciseV2,
            attemptState: checkAttemptState,
            turnId: checkTurnId,
            learnerMemory: learnerMemoryOf(store),
            latencyMs,
            hintsUsed: showPivot ? Math.max(1, hintsUsed) : hintsUsed,
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
        // On a wrong-line pick (excluding clarifications, failed calls, and unscored turns):
        // require affirmative learner-grounded `equivalent_proof` to pass; otherwise close cleanly as
        // one honest miss with `flawSpec.correction` (prevents ordinary `met` on a wrong line from passing!).
        const isClarifyTurn = verdict.decision?.directive.kind === "clarify_keep_open";
        const earnedEquivalentProof = Boolean(
          verdict.ok &&
            verdict.decision?.hasEquivalentProof === true &&
            verdict.decision.nextState.criteria.some(
              (crit) =>
                crit.origin === "observed" &&
                crit.status === "met" &&
                crit.evidence.some((e) => Boolean(("quote" in e ? e.quote : e.observation).trim())),
            ),
        );
        if (
          isSpotFlawTurn &&
          flawSpec &&
          !pickedCorrectLine &&
          !verdict.failed &&
          !verdict.unscored &&
          !isClarifyTurn &&
          !earnedEquivalentProof
        ) {
          const correctLabel = correctStepIdx >= 0 ? `Step ${correctStepIdx + 1}` : "the flawed step";
          const suffix = `\n\n**${correctLabel}:** ${flawSpec.correction}`;
          const corrMsg = verdict.message?.trim()
            ? `${verdict.message.trim()}${suffix}`
            : `The first invalid transition is **${correctLabel}**. ${flawSpec.correction}`;
          if (verdict.message?.trim()) onText?.(suffix);
          else onText?.(corrMsg);
          const closedMissDecision = decideAttemptTurn({
            mode: "REVEAL",
            exercise: checkExerciseV2,
            prevState: checkAttemptState,
            turnId: checkTurnId,
            learnerText: rawLearnerReason,
            latencyMs,
            clientHints: Math.max(1, hintsUsed),
          });
          verdict = {
            ...verdict,
            ok: true,
            grade: "again",
            message: corrMsg,
            decision: closedMissDecision,
          };
        }
      }
      // Never leak the answer or correction if the check failed, returned unscored, clarified, or kept the attempt open.
      const flawSettled = Boolean(verdict.ok && !verdict.failed && !verdict.unscored);
      const isClarifyFlawTurn = verdict.decision?.directive.kind === "clarify_keep_open";
      const flawResult =
        flawSpec && !verdict.failed && !verdict.unscored && !isClarifyFlawTurn && (isSpotFlawTurn || (showPivot && flawSettled))
          ? {
              selected_step_id: selectedStepId ?? "",
              correct_line: isSpotFlawTurn ? pickedCorrectLine : false,
              ...(flawSettled ? { correct_step_id: flawSpec.stepId, correction: flawSpec.correction } : {}),
            }
          : undefined;

      if (signal?.aborted) {
        const { decision: _abortedDecision, ...publicAbortedVerdict } = verdict;
        return { ...publicAbortedVerdict, attempt_id: attemptId, added_units: [], probe_id: null, latency_ms: latencyMs, prev_latency_ms: trend.prev_ms, next_in_ms: null, scheduler };
      }

      const addedUnits: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];

      let probeId: string | null = null;
      let nextInMs: number | null = null;
      let scheduledIntervalMs: number | null = null;
      let scheduleKind: RwkvUnitScore["schedule_kind"] = undefined;
      let nextDepth: Depth | null = null;
      const prevIntervalMs = preScore?.scheduled_interval_ms ?? null;
      const prevScheduleKind = preScore?.schedule_kind ?? "first";
      const creditedUnitIds: string[] = [];
      const attemptedCompanionIds: string[] = [];
      let finalGradeCheck: Grade = verdict.grade;
      let storedAssistanceCheck = hintsUsed;
      let checkEvidenceClass: EvidenceClass = "independent";
      let committedRevision = 0;

      const commitOutcome = store.runInTransaction(() => {
        store.catchUp();
        const latestAtCheck = store.getAttempt(attemptId);
        if (verdict.ok && !verdict.failed && latestAtCheck?.status === "passed" && latestAtCheck.result) {
          return { alreadyPassed: latestAtCheck.result, txBeforeScores: null as Map<string, RwkvUnitScore> | null };
        }
        const txBeforeScores =
          verdict.ok && !verdict.failed && !verdict.unscored
            ? scoreAll(store.state, store.scheduler, now, store.listUnitDueOverrides()).scores
            : null;
        const eventsToAppend: unknown[] = [];
        if (verdict.ok && !verdict.failed && !verdict.unscored) {
          if (verdict.decision?.derivedGrade) {
            finalGradeCheck = verdict.decision.derivedGrade;
            storedAssistanceCheck = verdict.decision.effectiveHints;
          } else {
            const priorGradedMissesCheck = latestAtCheck?.turns
              ? latestAtCheck.turns.filter((t) => !t.failed && t.kind !== "clarify").length
              : 0;
            const resolved = resolveEffectiveGrade({
              rawGrade: verdict.grade,
              showPivot,
              storedAssistance: Math.max(latestAtCheck?.assistance_count ?? 0, storedCheckAssistance),
              clientHints: Math.max(0, Math.round(body.hints_used ?? 0)),
              priorGradedMisses: priorGradedMissesCheck,
            });
            finalGradeCheck = resolved.finalGrade;
            storedAssistanceCheck = resolved.effectiveHints;
          }

          checkEvidenceClass = evidenceClassForExercise(checkExerciseV2, depth, storedAssistanceCheck);
          const ev = makeEvent(
            "unit.probed",
            {
              unit_id: u.id,
              depth,
              slot: "seam",
              prompt: prompt.slice(0, 1000),
              answer_message_id: null,
              grade: finalGradeCheck,
              corrected_grade: null,
              hints: storedAssistanceCheck,
              latency_ms: latencyMs,
              scheduler,
              predicted_recall: preScore ? preScore.p_imm : null,
              ...(checkEvidenceClass !== "independent" ? { evidence_class: checkEvidenceClass } : {}),
            },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          );
          eventsToAppend.push(ev);
          probeId = ev.id;

          if (finalGradeCheck !== "again" && !showPivot && bundledUnits.length > 0 && verdict.decision?.nextState && checkExerciseV2) {
            const verifiedCompanions = new Set(
              demonstratedCompanionUnitIds(checkExerciseV2, u.id, verdict.decision.nextState),
            );
            let offset = 2;
            for (const companion of bundledUnits) {
              if (!verifiedCompanions.has(companion.id)) continue;
              const liveCompanion = store.state.units[companion.id];
              const cPre = txBeforeScores?.get(companion.id);
              if (!liveCompanion || !isSynthesisEligibleUnit(liveCompanion, store.state, cPre)) continue;
              eventsToAppend.push(
                makeEvent(
                  "unit.probed",
                  {
                    unit_id: companion.id,
                    depth: pickDrillDepth(liveCompanion, store.state),
                    slot: "in_context",
                    prompt: prompt.slice(0, 1000),
                    answer_message_id: null,
                    grade: "hard",
                    corrected_grade: null,
                    hints: 0,
                    latency_ms: latencyMs,
                    scheduler,
                    predicted_recall: cPre ? cPre.p_imm : null,
                    companion_credit: true,
                  },
                  { id: uuidv7(now + offset++), device_id: DRILL_DEVICE, ts: now + offset },
                ),
              );
              attemptedCompanionIds.push(companion.id);
            }
          }

          if (verdict.habit_observed) {
            const matched = habits.find((h) => h.text.toLowerCase() === verdict.habit_observed!.toLowerCase());
            if (matched) {
              eventsToAppend.push(
                makeEvent(
                  "unit.observed",
                  { unit_id: matched.id, present: true, note: `Appeared during drill on "${u.text.slice(0, 80)}"`, page_id: null, message_id: null, elapsed_ms: latencyMs },
                  { id: uuidv7(now + 10), device_id: DRILL_DEVICE, ts: now + 10 },
                ),
              );
            }
          }
          if (eventsToAppend.length > 0) store.append(eventsToAppend);
        }
        if (!verdict.failed && verdict.prereq_links?.length) {
          appendStagedPrereqLinks(store, verdict.prereq_links, now);
        }

        const prevCheckTurns = latestAtCheck?.turns?.filter((t) => !t.failed) ?? [];
        const nextAssistanceCheck =
          verdict.ok && !verdict.failed
            ? verdict.unscored
              ? latestAtCheck?.assistance_count ?? 0
              : storedAssistanceCheck
            : !verdict.failed
              ? verdict.decision
                ? Math.max(latestAtCheck?.assistance_count ?? 0, verdict.decision.effectiveHints)
                : Math.max(latestAtCheck?.assistance_count ?? 0, hintsUsed) + 1
              : Math.max(latestAtCheck?.assistance_count ?? 0, hintsUsed);
        store.abandonActiveAttempts(u.id, attemptId, now);
        const turnId = checkTurnId;
        const committedState = !verdict.failed
          ? finalizeCommittedAttemptState(verdict.decision, verdict.message, turnId)
          : latestAtCheck?.attempt_state ?? checkAttemptState;
        committedRevision = store.upsertAttempt(
          {
            attempt_id: attemptId,
            unit_id: u.id,
            depth,
            prompt,
            first_attempt: latestAtCheck?.first_attempt || attempt || "(sketch)",
            turns: [
              ...prevCheckTurns,
              {
                id: turnId,
                user: attempt,
                coach: verdict.message,
                ...(body.submitted_starter ? { kind: "starter" as const } : {}),
                ...(verdict.failed ? { failed: true } : {}),
                ...(verdict.annotations && verdict.annotations.length > 0 ? { annotations: verdict.annotations } : {}),
                ...(addedUnits.length > 0 ? { added: addedUnits } : {}),
              },
            ],
            status: verdict.ok && !verdict.failed ? "passed" : "active",
            assistance_count: nextAssistanceCheck,
            active_ms: latencyMs,
            probe_id: probeId,
            grade: verdict.ok && !verdict.failed && !verdict.unscored ? finalGradeCheck : null,
            result: null,
            exercise: latestAtCheck?.exercise ?? exerciseSnapshot,
            attempt_state: committedState ?? latestAtCheck?.attempt_state ?? checkAttemptState,
            created_at: latestAtCheck?.created_at ?? now,
            updated_at: now,
          },
          typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision)
            ? { expectedRevision: body.expected_revision }
            : undefined,
        );
        return { alreadyPassed: null, txBeforeScores };
      });

      if (commitOutcome.alreadyPassed) {
        return commitOutcome.alreadyPassed;
      }
      {
        const committed = store.getAttempt(attemptId);
        if (committed) {
          judge.acknowledgeSession(`attempt:${user.id}:${attemptId}`, {
            turns: committed.turns.filter((t) => !t.failed).length + (committed.post_turns ?? []).filter((t) => !t.failed).length,
            revision: committed.revision ?? committedRevision,
          });
        }
      }

      if (verdict.ok && !verdict.failed) {
        const after = scoreAll(store.state, store.scheduler, now + 12, store.listUnitDueOverrides());
        const afterScore = after.scores.get(u.id);
        nextInMs = afterScore?.next_in_ms ?? null;
        scheduledIntervalMs = afterScore?.scheduled_interval_ms ?? null;
        scheduleKind = afterScore?.schedule_kind;
        const baselineScores = commitOutcome.txBeforeScores ?? scores;
        // Include any due companion units or rests_on prerequisites whose due time actually moved out of due.
        for (const cid of [...attemptedCompanionIds, ...u.rests_on]) {
          const beforeScore = baselineScores.get(cid);
          const afterUnitScore = after.scores.get(cid);
          const wasDue = beforeScore ? isScoreDue(beforeScore) : false;
          const nowNotDue = afterUnitScore ? (afterUnitScore.next_in_ms ?? 0) > 0 : false;
          if (wasDue && nowNotDue && !creditedUnitIds.includes(cid)) creditedUnitIds.push(cid);
        }
        // Pre-warm top upcoming due cards FIRST (exact modality), then this unit's next variant.
        const postState = store.state;
        const refreshedU = postState.units[u.id] ?? u;
        nextDepth = pickDrillDepth(refreshedU, postState);
        const postActive = Object.values(postState.units).filter((x) => x.status === "active" && !x.observe_only);
        const postCandidates = rankDrillCandidates(
          postActive.filter((x) => x.id !== u.id),
          postState,
          after.scores,
        ).slice(0, 4);
        const warmTargets = [...postCandidates, refreshedU];
        const postLearnerMem = learnerMemoryOf(store);
        judge.warmPrompts(
          warmTargets.map((item) => {
            const d = pickDrillDepth(item, postState);
            const ro = item.rests_on.map((id) => postState.units[id]?.text ?? id);
            const st = unitExposureStats(postState, item.id, d, now + 2);
            const m = pickRepModality(item, postState, d);
            return {
              userId: user.id,
              unit: item,
              restsOn: ro,
              depth: d,
              variant: st.depthExposures,
              priorPrompts: st.priorPrompts,
              delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
              learnerMemory: postLearnerMem,
              modality: m,
            };
          }),
        );
        if (!verdict.unscored) {
          const cleanUnassisted =
            checkEvidenceClass === "independent" &&
            (finalGradeCheck === "good" || finalGradeCheck === "easy") &&
            (verdict.decision?.effectiveHints ?? 0) === 0;
          if (cleanUnassisted) store.recordCleanUnitPassForDiagnostics(u.id, now + 2);
          else if (finalGradeCheck === "again" || finalGradeCheck === "hard") store.resetDiagnosticStreakForUnit(u.id, now + 2);
        }
        scheduleIdleDream(user.id, store);
      }

      // Explicitly strip server-internal `decision` (which carries private `directive.accepts`) from HTTP payloads,
      // and gate `reference_steps` strictly on scored settlement (never on open, failed, or unscored turns).
      const { decision: _internalCheckDecision, ...publicCheckVerdict } = verdict;
      const scoredSettlementCheck = Boolean(verdict.ok && !verdict.failed && !verdict.unscored);
      const payload = {
        ...publicCheckVerdict,
        grade: finalGradeCheck,
        attempt_id: attemptId,
        revision: committedRevision,
        added_units: addedUnits,
        ...(creditedUnitIds.length > 0 ? { credited_unit_ids: creditedUnitIds } : {}),
        probe_id: probeId,
        latency_ms: latencyMs,
        prev_latency_ms: trend.prev_ms,
        next_in_ms: nextInMs,
        prev_interval_ms: prevIntervalMs,
        prev_schedule_kind: prevScheduleKind,
        scheduled_interval_ms: scheduledIntervalMs,
        ...(scheduleKind ? { schedule_kind: scheduleKind } : {}),
        ...(nextDepth ? { next_depth: nextDepth } : {}),
        ...(flawResult ? { flaw_result: flawResult } : {}),
        ...(scoredSettlementCheck && checkExerciseV2?.referenceSteps && checkExerciseV2.referenceSteps.length > 0
          ? { reference_steps: checkExerciseV2.referenceSteps }
          : {}),
        scheduler,
      };

      const reqTurnId = typeof body._turn_id === "string" && body._turn_id.trim() ? body._turn_id.trim() : null;
      const reqLeaseToken =
        typeof body._lease_token === "string" && body._lease_token.trim() ? body._lease_token.trim() : null;
      if (verdict.ok && !verdict.failed) {
        store.setAttemptResult(attemptId, payload, { turnId: reqTurnId, leaseToken: reqLeaseToken });
      } else if (reqTurnId && reqLeaseToken && !verdict.failed) {
        store.completeTurnRequest(attemptId, reqTurnId, payload, reqLeaseToken);
      }

      return payload;
    }, "check");
  });

  app.post("/api/drill/followup", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      attempt_id?: string;
      _turn_id?: string;
      _lease_token?: string;
      exercise_id?: string;
      expected_revision?: number;
      unit_id?: string;
      depth?: Depth;
      prompt?: string;
      attempt?: string;
      feedback?: string;
      turns?: { role: "user" | "assistant"; text: string }[];
      question?: string;
      revised_attempt?: boolean;
      show_pivot?: boolean;
      clarify?: boolean;
      submitted_starter?: boolean;
      hole_entries?: Record<string, string>;
      hole_note?: string;
      selected_step_id?: string;
      modality?: RepModality;
      bundled_unit_ids?: string[];
      sketch_data_url?: string | null;
      latency_ms?: number | null;
      hints_used?: number;
    } | null;
    const sketch = typeof body?.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    const showPivot = Boolean(body?.show_pivot);
    if (!body?.unit_id || (!body.question?.trim() && !sketch && !showPivot)) return c.json({ error: "unit_id and reply or sketch required" }, 400);
    const state = store.state;
    const u = resolveUnit(state, body.unit_id);
    if (!u) return c.json({ error: "unknown unit" }, 404);
    const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
    const depth: Depth = body.depth && ["recall", "rebuild", "explain", "use"].includes(body.depth) ? body.depth : pickDrillDepth(u, state);
    const preStats = unitExposureStats(state, u.id, depth, Date.now());
    const attemptId = typeof body.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : uuidv7();
    const existingAttempt = store.getAttempt(attemptId);
    if (existingAttempt?.status === "passed" && existingAttempt.result) {
      return c.json(existingAttempt.result);
    }
    const savedFollowupExercise = existingAttempt?.exercise ?? existingAttempt?.mcq?.production?.exercise ?? null;
    const boundFollowupExercise =
      savedFollowupExercise?.v2 ??
      (typeof body.exercise_id === "string" && body.exercise_id.trim()
        ? store.getExercise(body.exercise_id.trim())
        : null);
    const frozenFollowupBundledIds =
      extractStoredBundledIds(savedFollowupExercise, u.id) ??
      (boundFollowupExercise
        ? boundFollowupExercise.unitIds.filter((id) => id !== u.id && boundFollowupExercise.required.some((c) => c.unitId === id))
        : null);
    const bundledIds =
      frozenFollowupBundledIds !== null
        ? frozenFollowupBundledIds.slice(0, 3)
        : Array.isArray(body.bundled_unit_ids)
          ? body.bundled_unit_ids.filter((id): id is string => typeof id === "string" && id !== u.id).slice(0, 3)
          : [];
    const bundledUnits = bundledIds
      .map((id) => resolveUnit(state, id))
      .filter((x): x is Unit => Boolean(x && x.status === "active" && !x.observe_only && x.id !== u.id));
    const reqModality: RepModality =
      body.modality &&
      ["direct", "fix_bug", "faded_skeleton", "fill_steps", "spot_flaw", "contrast", "synthesis"].includes(body.modality)
        ? body.modality
        : pickRepModality(u, state, depth, bundledUnits);
    const sameFollowupPrompt = (a: string | null | undefined, b: string | null | undefined) =>
      Boolean(a && b && a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " "));
    const rawPeekedFollowupEntry =
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, reqModality, bundledIds, user.id) ??
      (reqModality === "direct" && bundledIds.length === 0
        ? judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, "direct", [], user.id)
        : null);
    const requestedFollowupPrompt = body.prompt || existingAttempt?.prompt || "";
    const peekedFollowupEntry =
      rawPeekedFollowupEntry &&
      (!requestedFollowupPrompt || sameFollowupPrompt(rawPeekedFollowupEntry.prompt, requestedFollowupPrompt))
        ? rawPeekedFollowupEntry
        : null;
    const followupPrompt =
      savedFollowupExercise?.prompt ||
      (boundFollowupExercise ? renderExercisePrompt(boundFollowupExercise) : "") ||
      requestedFollowupPrompt ||
      peekedFollowupEntry?.prompt ||
      "";
    const followupExerciseV2: ExerciseV2 =
      boundFollowupExercise ??
      peekedFollowupEntry?.exercise ??
      synthesizeLegacyExerciseV2({
        id: savedFollowupExercise?.id ?? (typeof body.exercise_id === "string" && body.exercise_id.trim() ? body.exercise_id.trim() : uuidv7()),
        unitId: u.id,
        unitText: u.text,
        unitKind: u.kind,
        depth,
        modality: reqModality,
        prompt: followupPrompt,
        expectedCrux: savedFollowupExercise?.expected_crux || peekedFollowupEntry?.crux || null,
        starter: savedFollowupExercise?.starter ?? peekedFollowupEntry?.starter ?? null,
        bundledUnitIds: bundledIds,
      });
    const expectedCrux =
      savedFollowupExercise?.expected_crux ||
      (boundFollowupExercise ? summarizeExerciseCrux(boundFollowupExercise) : "") ||
      peekedFollowupEntry?.crux ||
      summarizeExerciseCrux(followupExerciseV2);
    const followupStarter =
      savedFollowupExercise?.starter ?? boundFollowupExercise?.public.starter ?? peekedFollowupEntry?.starter ?? null;
    const followupExerciseSnapshot: StoredDrillExercise = savedFollowupExercise ?? {
      id: followupExerciseV2.id,
      prompt: followupPrompt,
      expected_crux: expectedCrux ?? null,
      starter: followupStarter,
      modality: reqModality,
      model: judge.routing.prompt.model,
      policy_version: PROMPT_POLICY_VERSION,
      v2: followupExerciseV2,
    };
    const firstContact = u.told && preStats.passes === 0;
    const clientTurns = Array.isArray(body.turns)
      ? body.turns.filter((t): t is { role: "user" | "assistant"; text: string } => (t?.role === "user" || t?.role === "assistant") && typeof t?.text === "string").slice(-20)
      : [];
    // Prefer durable server-committed turns so cold continuations and `/turn` never drop middle exchanges.
    const durableTurns = (existingAttempt?.turns ?? []).filter((t) => !t.failed);
    const turns: { role: "user" | "assistant"; text: string }[] =
      durableTurns.length > 0
        ? durableTurns.slice(1).flatMap((t) => {
            const arr: { role: "user" | "assistant"; text: string }[] = [];
            if (t.user.trim()) arr.push({ role: "user", text: t.user });
            if (t.coach.trim()) arr.push({ role: "assistant", text: t.coach });
            return arr;
          })
        : clientTurns;
    const effectiveFirstAttempt = durableTurns[0]?.user ?? existingAttempt?.first_attempt ?? (body.attempt ?? "");
    const effectiveFirstFeedback = durableTurns[0]?.coach ?? (body.feedback ?? "");

    // Active MCQ clarification (Stage 1 gate or standalone only; Stage 2 production uses normal drill clarification).
    if (existingAttempt?.mcq && existingAttempt.mcq.phase !== "production") {
      const mcq = existingAttempt.mcq;
      const questionTextMcq = (body.question ?? "").trim();
      const nowMcq = Date.now();
      const mcqSituational = buildMcqClarifyContext({
        state,
        store,
        unit: u,
        now: nowMcq,
        prompt: existingAttempt.prompt,
        learnerMemory: learnerMemoryOf(store),
        excludeAttemptId: existingAttempt.attempt_id,
      });
      const clarified = await judge.clarifyMcq({
        prompt: existingAttempt.prompt,
        choices: mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
        question: questionTextMcq,
        turns,
        situationalContext: mcqSituational,
      });
      const updatedMcq: StoredMcqAttempt = {
        ...mcq,
        assisted: Boolean(mcq.assisted || clarified.substantive_help),
      };
      const mcqClarifyTurnId = (typeof body._turn_id === "string" && body._turn_id.trim()) || uuidv7(nowMcq + 1);
      const nextTurns = [
        ...existingAttempt.turns,
        { id: mcqClarifyTurnId, user: questionTextMcq, coach: clarified.message },
      ];
      if (clarified.revealed_answer) {
        const { scheduler: schedMcq, scores: scoresMcq } = scoreAll(store.state, store.scheduler, nowMcq, store.listUnitDueOverrides());
        const preScoreMcq = scoresMcq.get(u.id);
        const ev = makeEvent(
          "unit.probed",
          {
            unit_id: u.id,
            depth: "recall",
            slot: "seam",
            prompt: existingAttempt.prompt.slice(0, 1000),
            answer_message_id: null,
            grade: "again",
            corrected_grade: null,
            hints: 1,
            latency_ms: null,
            scheduler: schedMcq,
            predicted_recall: preScoreMcq ? preScoreMcq.p_imm : null,
            modality: "mcq",
            ...(mcq.role ? { mcq_role: mcq.role } : {}),
            mcq_item_id: mcq.item_id,
            mcq_outcome: "revealed",
          },
          { id: uuidv7(nowMcq), device_id: DRILL_DEVICE, ts: nowMcq },
        );
        store.append([ev]);
        const afterMcq = scoreAll(store.state, store.scheduler, nowMcq + 2, store.listUnitDueOverrides());
        const afterScoreMcq = afterMcq.scores.get(u.id);
        const revealPayload = {
          ok: true,
          grade: "again" as Grade,
          message: clarified.message,
          tier: "system2" as const,
          attempt_id: existingAttempt.attempt_id,
          added_units: [],
          probe_id: ev.id,
          latency_ms: null,
          prev_latency_ms: null,
          next_in_ms: afterScoreMcq?.next_in_ms ?? null,
          prev_interval_ms: preScoreMcq?.scheduled_interval_ms ?? null,
          prev_schedule_kind: preScoreMcq?.schedule_kind ?? "first",
          scheduled_interval_ms: afterScoreMcq?.scheduled_interval_ms ?? null,
          ...(afterScoreMcq?.schedule_kind ? { schedule_kind: afterScoreMcq.schedule_kind } : {}),
          next_depth: pickDrillDepth(store.state.units[u.id] ?? u, store.state),
          scheduler: schedMcq,
          mcq_result: {
            role: (mcq.role ?? "standalone") as McqRole,
            outcome: "revealed" as const,
            selected_choice_id: null,
            correct_id: mcq.correct_id,
            explanation: mcq.explanation,
            why_wrong_selected: null,
            worked_step: mcq.worked_step ?? null,
            can_continue_production: Boolean(mcq.role === "preliminary" && mcq.production),
            next_review_mode: "relearn" as const,
          },
        };
        store.upsertAttempt({
          ...existingAttempt,
          turns: nextTurns,
          status: "passed",
          assistance_count: existingAttempt.assistance_count + 1,
          probe_id: ev.id,
          grade: "again",
          result: revealPayload,
          mcq: { ...updatedMcq, phase: "settled", outcome: "revealed" },
          updated_at: nowMcq,
        });
        return c.json(revealPayload);
      }

      store.upsertAttempt({
        ...existingAttempt,
        turns: nextTurns,
        assistance_count: existingAttempt.assistance_count + (clarified.substantive_help ? 1 : 0),
        mcq: updatedMcq,
        updated_at: nowMcq,
      });
      return c.json({
        ok: false,
        grade: "again" as Grade,
        message: clarified.message,
        tier: "system2" as const,
        attempt_id: existingAttempt.attempt_id,
        added_units: [],
        probe_id: null,
        latency_ms: null,
        prev_latency_ms: null,
        next_in_ms: null,
        scheduler: schedulerName(store.scheduler.name),
      });
    }

    const now = Date.now();
    const trend = latencyTrend(state, u);
    const habits = activeHabits(state);
    const latencyMs = typeof body.latency_ms === "number" && body.latency_ms >= 0 ? Math.round(body.latency_ms) : null;
    const questionText = (body.question ?? "").trim();

    // Explicit clarifying question on an open drill: answer directly without invoking the grader or closing the rep.
    if (Boolean(body.clarify) && !showPivot) {
      const scheduler = schedulerName(store.scheduler.name);
      const priorClarifyTurns: { role: "user" | "assistant"; text: string }[] = [];
      if (effectiveFirstAttempt.trim()) priorClarifyTurns.push({ role: "user", text: effectiveFirstAttempt.trim() });
      if (effectiveFirstFeedback.trim()) priorClarifyTurns.push({ role: "assistant", text: effectiveFirstFeedback.trim() });
      priorClarifyTurns.push(...turns);
      const totalCommittedTurns = (existingAttempt?.turns ?? []).filter((t) => !t.failed).length;
      return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
        const clarifyTurnId = (typeof body._turn_id === "string" && body._turn_id.trim()) || uuidv7(now + 1);
        const clarifyAttemptState = normalizeAttemptState(
          existingAttempt?.attempt_state,
          followupExerciseV2,
          existingAttempt?.revision ?? 0,
        );
        const clarified = await judge.clarifyDrill(
          {
            sessionKey: `attempt:${user.id}:${attemptId}`,
            expectedPriorTurns: totalCommittedTurns,
            agentContext: {
              userId: user.id,
              profile: "drill_coach",
              mode: "CLARIFY",
              resource: { kind: "attempt", id: attemptId },
              expectedRevision: existingAttempt?.revision ?? 0,
              exercise: followupExerciseV2,
              attemptState: clarifyAttemptState,
              turnId: clarifyTurnId,
            },
            prompt: followupPrompt,
            starter: followupStarter,
            unitId: u.id,
            unitText: u.text,
            unitKind: u.kind,
            depth,
            exercise: followupExerciseV2,
            attemptState: clarifyAttemptState,
            activeHabitItems: habits.map((h) => ({ id: h.id, text: h.text })),
            turnId: clarifyTurnId,
            question: questionText,
            turns: priorClarifyTurns,
            learnerMemory: learnerMemoryOf(store),
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
        if (signal?.aborted) {
          return {
            ok: false,
            grade: "again" as Grade,
            message: clarified.message,
            tier: "system2" as const,
            attempt_id: attemptId,
            added_units: [],
            probe_id: null,
            latency_ms: latencyMs,
            prev_latency_ms: trend.prev_ms,
            next_in_ms: null,
            scheduler,
          };
        }
        // Terminal-status guard: never let a late Ask reopen or overwrite an already-passed rep.
        const latestAttempt = store.getAttempt(attemptId);
        let clarifyRevision = latestAttempt?.revision ?? 0;
        if (latestAttempt?.status !== "passed") {
          const deltaAssist = clarified.failed
            ? 0
            : assistanceIncrementForHelpLevel(clarified.help_level, clarified.substantive_help);
          const nextAssistance = (latestAttempt?.assistance_count ?? 0) + deltaAssist;
          const prevStoredTurns =
            latestAttempt?.turns && latestAttempt.turns.length > 0
              ? latestAttempt.turns.filter((t) => !t.failed)
              : body.attempt || body.feedback
                ? [{ user: body.attempt ?? "", coach: body.feedback ?? "" }]
                : [];
          clarifyRevision = store.upsertAttempt(
            {
              attempt_id: attemptId,
              unit_id: u.id,
              depth,
              prompt: followupPrompt,
              first_attempt: latestAttempt?.first_attempt || (body.attempt ?? ""),
              turns: [
                ...prevStoredTurns,
                {
                  id: clarifyTurnId,
                  user: questionText,
                  coach: clarified.message,
                  kind: "clarify",
                  ...(clarified.failed ? { failed: true } : {}),
                },
              ],
              status: "active",
              assistance_count: nextAssistance,
              active_ms: latestAttempt?.active_ms ?? latencyMs,
              probe_id: null,
              grade: null,
              result: null,
              exercise: latestAttempt?.exercise ?? followupExerciseSnapshot,
              attempt_state: clarified.decision?.nextState ?? latestAttempt?.attempt_state ?? clarifyAttemptState,
              created_at: latestAttempt?.created_at ?? now,
              updated_at: now,
            },
            typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision)
              ? { expectedRevision: body.expected_revision }
              : undefined,
          );
        }
        return {
          ok: false,
          grade: "again" as Grade,
          message: clarified.message,
          tier: "system2" as const,
          ...(clarified.failed ? { failed: true } : {}),
          attempt_id: attemptId,
          revision: clarifyRevision,
          added_units: [],
          probe_id: null,
          latency_ms: latencyMs,
          prev_latency_ms: trend.prev_ms,
          next_in_ms: null,
          scheduler,
        };
      }, "follow-up");
    }

    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const preScore = scores.get(u.id);
    // Track assistance strictly from recorded substantive help / hints rather than raw clarification turn count.
    const assistanceCount = existingAttempt
      ? Math.max(existingAttempt.assistance_count, Math.max(0, Math.round(body.hints_used ?? 0)))
      : Math.max(0, Math.round(body.hints_used ?? 0));

    const totalCommittedFollowupTurns = existingAttempt?.turns
      ? existingAttempt.turns.filter((t) => !t.failed).length
      : undefined;

    const followupTurnId = (typeof body._turn_id === "string" && body._turn_id.trim()) || uuidv7(now + 1);
    const followupAttemptState = normalizeAttemptState(
      existingAttempt?.attempt_state,
      followupExerciseV2,
      existingAttempt?.revision ?? 0,
    );
    const followupHabitItems = habits.map((h) => ({ id: h.id, text: h.text }));

    const rawFollowupHoleEntries =
      body.hole_entries && typeof body.hole_entries === "object" && !Array.isArray(body.hole_entries)
        ? Object.fromEntries(
            Object.entries(body.hole_entries)
              .filter(([k, v]) => typeof k === "string" && typeof v === "string")
              .map(([k, v]) => [k.trim(), v.trim()]),
          )
        : undefined;
    const rawFollowupHoleNote = typeof body.hole_note === "string" ? body.hole_note.trim() : "";
    const followupLearnerOnlyEvidenceText = rawFollowupHoleEntries
      ? [...Object.values(rawFollowupHoleEntries).filter(Boolean), ...(rawFollowupHoleNote ? [rawFollowupHoleNote] : [])].join(" ").trim()
      : undefined;
    const followupSelectedStepId =
      typeof body.selected_step_id === "string" && body.selected_step_id.trim()
        ? body.selected_step_id.trim()
        : undefined;

    return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
      const verdict = await judge.continueRep(
        {
          sessionKey: `attempt:${user.id}:${attemptId}`,
          expectedPriorTurns: totalCommittedFollowupTurns,
          agentContext: {
            userId: user.id,
            profile: "drill_coach",
            mode: showPivot ? "REVEAL" : "CHECK",
            resource: { kind: "attempt", id: attemptId },
            expectedRevision: existingAttempt?.revision ?? 0,
            exercise: followupExerciseV2,
            attemptState: followupAttemptState,
            turnId: followupTurnId,
            latencyMs,
            clientHints: assistanceCount,
          },
          prompt: followupPrompt,
          expectedCrux,
          firstContact,
          showPivot,
          unitId: u.id,
          unitText: u.text,
          unitKind: u.kind,
          depth,
          activeHabitItems: followupHabitItems,
          exercise: followupExerciseV2,
          attemptState: followupAttemptState,
          turnId: followupTurnId,
          learnerMemory: learnerMemoryOf(store),
          attempt: effectiveFirstAttempt,
          feedback: effectiveFirstFeedback,
          turns,
          reply: questionText,
          ...(followupLearnerOnlyEvidenceText !== undefined ? { evidenceText: followupLearnerOnlyEvidenceText } : {}),
          revisedAttempt: Boolean(body.revised_attempt),
          sketchDataUrl: sketch,
          latencyMs,
          hintsUsed: assistanceCount,
        },
        onText,
        onPerf,
        signal,
        streamEvents,
      );

      if (signal?.aborted) {
        const { decision: _abortedFollowupDecision, ...publicAbortedFollowup } = verdict;
        return { ...publicAbortedFollowup, attempt_id: attemptId, added_units: [], probe_id: null, latency_ms: latencyMs, prev_latency_ms: trend.prev_ms, next_in_ms: null, scheduler };
      }

      const addedUnits: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];

      let probeId: string | null = null;
      let nextInMs: number | null = null;
      let scheduledIntervalMs: number | null = null;
      let scheduleKind: RwkvUnitScore["schedule_kind"] = undefined;
      let nextDepth: Depth | null = null;
      const prevIntervalMs = preScore?.scheduled_interval_ms ?? null;
      const prevScheduleKind = preScore?.schedule_kind ?? "first";
      const creditedUnitIds: string[] = [];
      const attemptedFollowupCompanions: string[] = [];
      let finalGrade: Grade = verdict.grade;
      let storedAssistanceForUpsert = assistanceCount;
      let followupEvidenceClass: EvidenceClass = "independent";
      let committedFollowupRevision = 0;

      const followupCommit = store.runInTransaction(() => {
        store.catchUp();
        const latestAtPass = store.getAttempt(attemptId);
        if (verdict.ok && !verdict.failed && latestAtPass?.status === "passed" && latestAtPass.result) {
          return { alreadyPassed: latestAtPass.result, txBeforeScores: null as Map<string, RwkvUnitScore> | null };
        }
        const txBeforeScores =
          verdict.ok && !verdict.failed && !verdict.unscored
            ? scoreAll(store.state, store.scheduler, now, store.listUnitDueOverrides()).scores
            : null;
        const eventsToAppend: unknown[] = [];
        if (verdict.ok && !verdict.failed && !verdict.unscored) {
          let storedHints: number;
          if (verdict.decision?.derivedGrade) {
            finalGrade = verdict.decision.derivedGrade;
            storedAssistanceForUpsert = verdict.decision.effectiveHints;
            storedHints = verdict.decision.effectiveHints;
          } else {
            const priorGradedMisses = latestAtPass?.turns
              ? latestAtPass.turns.filter((t) => !t.failed && t.kind !== "clarify").length
              : body.attempt?.trim() && body.feedback?.trim()
                ? 1 + Math.floor(turns.length / 2)
                : 0;
            const resolved = resolveEffectiveGrade({
              rawGrade: verdict.grade,
              showPivot,
              storedAssistance: Math.max(latestAtPass?.assistance_count ?? 0, assistanceCount),
              clientHints: Math.max(0, Math.round(body.hints_used ?? 0)),
              priorGradedMisses,
            });
            finalGrade = resolved.finalGrade;
            storedAssistanceForUpsert = resolved.effectiveHints;
            storedHints = resolved.effectiveHints;
          }
          followupEvidenceClass = evidenceClassForExercise(followupExerciseV2, depth, storedHints);
          const ev = makeEvent(
            "unit.probed",
            {
              unit_id: u.id,
              depth,
              slot: "seam",
              prompt: followupPrompt.slice(0, 1000),
              answer_message_id: null,
              grade: finalGrade,
              corrected_grade: null,
              hints: storedHints,
              latency_ms: latencyMs,
              scheduler,
              predicted_recall: preScore ? preScore.p_imm : null,
              ...(followupEvidenceClass !== "independent" ? { evidence_class: followupEvidenceClass } : {}),
            },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          );
          eventsToAppend.push(ev);
          probeId = ev.id;

          if (finalGrade !== "again" && !showPivot && bundledUnits.length > 0 && verdict.decision?.nextState && followupExerciseV2) {
            const verifiedCompanions = new Set(
              demonstratedCompanionUnitIds(followupExerciseV2, u.id, verdict.decision.nextState),
            );
            let offset = 2;
            for (const companion of bundledUnits) {
              if (!verifiedCompanions.has(companion.id)) continue;
              const liveCompanion = store.state.units[companion.id];
              const cPre = txBeforeScores?.get(companion.id);
              if (!liveCompanion || !isSynthesisEligibleUnit(liveCompanion, store.state, cPre)) continue;
              eventsToAppend.push(
                makeEvent(
                  "unit.probed",
                  {
                    unit_id: companion.id,
                    depth: pickDrillDepth(liveCompanion, store.state),
                    slot: "in_context",
                    prompt: followupPrompt.slice(0, 1000),
                    answer_message_id: null,
                    grade: "hard",
                    corrected_grade: null,
                    hints: 0,
                    latency_ms: latencyMs,
                    scheduler,
                    predicted_recall: cPre ? cPre.p_imm : null,
                    companion_credit: true,
                  },
                  { id: uuidv7(now + offset++), device_id: DRILL_DEVICE, ts: now + offset },
                ),
              );
              attemptedFollowupCompanions.push(companion.id);
            }
          }

          if (verdict.habit_observed) {
            const matched = habits.find((h) => h.text.toLowerCase() === verdict.habit_observed!.toLowerCase());
            if (matched) {
              eventsToAppend.push(
                makeEvent(
                  "unit.observed",
                  { unit_id: matched.id, present: true, note: `Appeared during drill on "${u.text.slice(0, 80)}"`, page_id: null, message_id: null, elapsed_ms: latencyMs },
                  { id: uuidv7(now + 10), device_id: DRILL_DEVICE, ts: now + 10 },
                ),
              );
            }
          }
          if (eventsToAppend.length > 0) store.append(eventsToAppend);
        }
        if (!verdict.failed && verdict.prereq_links?.length) {
          appendStagedPrereqLinks(store, verdict.prereq_links, now);
        }

        const prevStoredTurns =
          latestAtPass?.turns && latestAtPass.turns.length > 0
            ? latestAtPass.turns.filter((t) => !t.failed)
            : [{ user: body.attempt ?? "", coach: body.feedback ?? "" }];
        const nextAssistanceFollowup =
          verdict.ok && !verdict.failed
            ? verdict.unscored
              ? latestAtPass?.assistance_count ?? 0
              : storedAssistanceForUpsert
            : !verdict.failed
              ? verdict.decision
                ? Math.max(latestAtPass?.assistance_count ?? 0, verdict.decision.effectiveHints)
                : Math.max(latestAtPass?.assistance_count ?? 0, assistanceCount) + 1
              : Math.max(latestAtPass?.assistance_count ?? 0, assistanceCount);
        const committedFollowupState = !verdict.failed
          ? finalizeCommittedAttemptState(verdict.decision, verdict.message, followupTurnId)
          : latestAtPass?.attempt_state ?? followupAttemptState;

        committedFollowupRevision = store.upsertAttempt(
          {
            attempt_id: attemptId,
            unit_id: u.id,
            depth,
            prompt: followupPrompt,
            first_attempt: latestAtPass?.first_attempt || (body.attempt ?? ""),
            turns: [
              ...prevStoredTurns,
              {
                id: followupTurnId,
                user: questionText,
                coach: verdict.message,
                ...(body.submitted_starter ? { kind: "starter" as const } : {}),
                ...(verdict.failed ? { failed: true } : {}),
                ...(verdict.annotations && verdict.annotations.length > 0 ? { annotations: verdict.annotations } : {}),
                ...(addedUnits.length > 0 ? { added: addedUnits } : {}),
              },
            ],
            status: verdict.ok && !verdict.failed ? "passed" : "active",
            assistance_count: nextAssistanceFollowup,
            active_ms: latencyMs,
            probe_id: probeId,
            grade: verdict.ok && !verdict.failed && !verdict.unscored ? finalGrade : null,
            result: null,
            exercise: latestAtPass?.exercise ?? followupExerciseSnapshot,
            attempt_state: committedFollowupState ?? latestAtPass?.attempt_state ?? followupAttemptState,
            created_at: latestAtPass?.created_at ?? now,
            updated_at: now,
          },
          typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision)
            ? { expectedRevision: body.expected_revision }
            : undefined,
        );
        return { alreadyPassed: null, txBeforeScores };
      });

      if (followupCommit.alreadyPassed) {
        return followupCommit.alreadyPassed;
      }
      {
        const committed = store.getAttempt(attemptId);
        if (committed) {
          judge.acknowledgeSession(`attempt:${user.id}:${attemptId}`, {
            turns: committed.turns.filter((t) => !t.failed).length + (committed.post_turns ?? []).filter((t) => !t.failed).length,
            revision: committed.revision ?? committedFollowupRevision,
          });
        }
      }

      if (verdict.ok && !verdict.failed) {
        const after = scoreAll(store.state, store.scheduler, now + 12, store.listUnitDueOverrides());
        const afterScore = after.scores.get(u.id);
        nextInMs = afterScore?.next_in_ms ?? null;
        scheduledIntervalMs = afterScore?.scheduled_interval_ms ?? null;
        scheduleKind = afterScore?.schedule_kind;
        const baselineScores = followupCommit.txBeforeScores ?? scores;
        for (const cid of [...attemptedFollowupCompanions, ...u.rests_on]) {
          const beforeScore = baselineScores.get(cid);
          const afterUnitScore = after.scores.get(cid);
          const wasDue = beforeScore ? isScoreDue(beforeScore) : false;
          const nowNotDue = afterUnitScore ? (afterUnitScore.next_in_ms ?? 0) > 0 : false;
          if (wasDue && nowNotDue && !creditedUnitIds.includes(cid)) creditedUnitIds.push(cid);
        }
        // Pre-warm top upcoming due cards FIRST (exact modality), then this unit's next variant.
        const postState = store.state;
        const refreshedU = postState.units[u.id] ?? u;
        nextDepth = pickDrillDepth(refreshedU, postState);
        const postActive = Object.values(postState.units).filter((x) => x.status === "active" && !x.observe_only);
        const postCandidates = rankDrillCandidates(
          postActive.filter((x) => x.id !== u.id),
          postState,
          after.scores,
        ).slice(0, 4);
        const warmTargets = [...postCandidates, refreshedU];
        const postLearnerMem = learnerMemoryOf(store);
        judge.warmPrompts(
          warmTargets.map((item) => {
            const d = pickDrillDepth(item, postState);
            const ro = item.rests_on.map((id) => postState.units[id]?.text ?? id);
            const st = unitExposureStats(postState, item.id, d, now + 2);
            const m = pickRepModality(item, postState, d);
            return {
              userId: user.id,
              unit: item,
              restsOn: ro,
              depth: d,
              variant: st.depthExposures,
              priorPrompts: st.priorPrompts,
              delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
              learnerMemory: postLearnerMem,
              modality: m,
            };
          }),
        );
        if (!verdict.unscored) {
          const cleanUnassisted =
            followupEvidenceClass === "independent" &&
            (finalGrade === "good" || finalGrade === "easy") &&
            (verdict.decision?.effectiveHints ?? 0) === 0;
          if (cleanUnassisted) store.recordCleanUnitPassForDiagnostics(u.id, now + 2);
          else if (finalGrade === "again" || finalGrade === "hard") store.resetDiagnosticStreakForUnit(u.id, now + 2);
        }
        scheduleIdleDream(user.id, store);
      }

      const followupFlawSpec = followupExerciseV2?.modality === "spot_flaw" ? followupExerciseV2.flaw : undefined;
      const followupFlawSettled = Boolean(verdict.ok && !verdict.failed && !verdict.unscored);
      const followupFlawResult =
        followupFlawSpec && followupFlawSettled
          ? {
              selected_step_id: followupSelectedStepId ?? (showPivot ? "" : followupFlawSpec.stepId),
              correct_line: Boolean(
                !showPivot &&
                  (followupSelectedStepId
                    ? followupSelectedStepId === followupFlawSpec.stepId
                    : finalGrade !== "again"),
              ),
              correct_step_id: followupFlawSpec.stepId,
              correction: followupFlawSpec.correction,
            }
          : undefined;

      const { decision: _internalFollowupDecision, ...publicFollowupVerdict } = verdict;
      const payload = {
        ...publicFollowupVerdict,
        grade: finalGrade,
        attempt_id: attemptId,
        revision: committedFollowupRevision,
        added_units: addedUnits,
        ...(creditedUnitIds.length > 0 ? { credited_unit_ids: creditedUnitIds } : {}),
        probe_id: probeId,
        latency_ms: latencyMs,
        prev_latency_ms: trend.prev_ms,
        next_in_ms: nextInMs,
        prev_interval_ms: prevIntervalMs,
        prev_schedule_kind: prevScheduleKind,
        scheduled_interval_ms: scheduledIntervalMs,
        ...(scheduleKind ? { schedule_kind: scheduleKind } : {}),
        ...(nextDepth ? { next_depth: nextDepth } : {}),
        ...(followupFlawResult ? { flaw_result: followupFlawResult } : {}),
        ...(followupFlawSettled && followupExerciseV2?.referenceSteps && followupExerciseV2.referenceSteps.length > 0
          ? { reference_steps: followupExerciseV2.referenceSteps }
          : {}),
        scheduler,
      };

      const reqTurnId = typeof body._turn_id === "string" && body._turn_id.trim() ? body._turn_id.trim() : null;
      const reqLeaseToken =
        typeof body._lease_token === "string" && body._lease_token.trim() ? body._lease_token.trim() : null;
      if (verdict.ok && !verdict.failed) {
        store.setAttemptResult(attemptId, payload, { turnId: reqTurnId, leaseToken: reqLeaseToken });
      } else if (reqTurnId && reqLeaseToken && !verdict.failed) {
        store.completeTurnRequest(attemptId, reqTurnId, payload, reqLeaseToken);
      }

      return payload;
    }, "follow-up");
  });

  app.post("/api/drill/attempts/:id/abandon", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    const existing = store.getAttempt(id);
    if (existing && existing.status === "active") {
      store.upsertAttempt({ ...existing, status: "abandoned", updated_at: Date.now() });
    }
    judge.closeSession(`attempt:${user.id}:${id}`);
    return c.json({ ok: true, attempt_id: id });
  });

  function projectPublicAttempt(attempt: DrillAttemptRecord) {
    const isActive = attempt.status === "active";
    const safeMcq = attempt.mcq
      ? isActive
        ? {
            role: attempt.mcq.role ?? "standalone",
            phase: attempt.mcq.phase ?? "gate",
            ...(attempt.mcq.premise ? { premise: attempt.mcq.premise } : {}),
            ...(attempt.mcq.question ? { question: attempt.mcq.question } : {}),
            ...(attempt.mcq.choice_kind ? { choice_kind: attempt.mcq.choice_kind } : {}),
            choices: attempt.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
            assisted: Boolean(attempt.mcq.assisted),
          }
        : {
            role: attempt.mcq.role ?? "standalone",
            phase: attempt.mcq.phase ?? "settled",
            ...(attempt.mcq.premise ? { premise: attempt.mcq.premise } : {}),
            ...(attempt.mcq.question ? { question: attempt.mcq.question } : {}),
            ...(attempt.mcq.choice_kind ? { choice_kind: attempt.mcq.choice_kind } : {}),
            choices: attempt.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
            assisted: Boolean(attempt.mcq.assisted),
            selected_choice_id: attempt.mcq.selected_choice_id ?? null,
            outcome: attempt.mcq.outcome ?? null,
            correct_id: attempt.mcq.correct_id,
            explanation: attempt.mcq.explanation,
            why_wrong: attempt.mcq.why_wrong,
            worked_step: attempt.mcq.worked_step ?? null,
            gate_prompt: attempt.mcq.gate_prompt ?? null,
            gate_continued: Boolean(attempt.mcq.gate_continued),
            continued_attempt_id: attempt.mcq.continued_attempt_id ?? null,
          }
      : null;
    const safeExercise = attempt.exercise
      ? {
          ...(attempt.exercise.id ? { id: attempt.exercise.id } : {}),
          prompt: attempt.exercise.prompt,
          ...exercisePromptParts(attempt.exercise),
          starter: attempt.exercise.starter ?? null,
          modality: attempt.exercise.modality ?? null,
          ...(!isActive && attempt.exercise.expected_crux ? { expected_crux: attempt.exercise.expected_crux } : {}),
        }
      : null;
    return {
      attempt_id: attempt.attempt_id,
      unit_id: attempt.unit_id,
      depth: attempt.depth,
      prompt: attempt.prompt,
      first_attempt: attempt.first_attempt,
      turns: attempt.turns,
      post_turns: attempt.post_turns ?? [],
      revision: attempt.revision ?? 0,
      promoted_exploration_id: attempt.promoted_exploration_id ?? null,
      status: attempt.status,
      assistance_count: attempt.assistance_count,
      active_ms: attempt.active_ms,
      probe_id: attempt.probe_id,
      grade: attempt.grade,
      result: attempt.result,
      mcq: safeMcq,
      exercise: safeExercise,
      created_at: attempt.created_at,
      updated_at: attempt.updated_at,
    };
  }

  app.get("/api/drill/attempts/:id", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const id = c.req.param("id");
    const attempt = store.getAttempt(id);
    if (!attempt) return c.json({ error: "unknown attempt" }, 404);
    return c.json({ attempt: projectPublicAttempt(attempt) });
  });

  /** Idempotently promotes a drill attempt (plus its durable post-rep exchanges) into a saved Exploration. */
  app.post("/api/drill/attempts/:id/promote", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as { title?: string; diagnostic_idk?: boolean } | null;
    const isDiagnosticIdk = Boolean(body?.diagnostic_idk);
    const attempt = store.getAttempt(id);
    if (!attempt) return c.json({ error: "unknown attempt" }, 404);

    if (attempt.promoted_exploration_id) {
      const existingExp = store.getExploration(attempt.promoted_exploration_id);
      if (existingExp) {
        return c.json({
          exploration: existingExp,
          already_promoted: true,
          attempt_id: attempt.attempt_id,
          revision: attempt.revision ?? 0,
        });
      }
    }

    const now = Date.now();
    const unit = resolveUnit(store.state, attempt.unit_id);
    const promotedExV2 = attempt.exercise?.v2;
    const promotedParts: string[] = [];
    if (promotedExV2?.public.arc?.sharedSetup) {
      promotedParts.push(promotedExV2.public.arc.sharedSetup);
    }
    promotedParts.push(attempt.prompt);
    if (attempt.mcq && attempt.mcq.choices.length > 0) {
      promotedParts.push(attempt.mcq.choices.map((ch, idx) => `${idx + 1}. ${ch.text}`).join("\n"));
    } else if (promotedExV2?.public.artifact?.kind === "flawed_steps") {
      promotedParts.push(promotedExV2.public.artifact.steps.map((s, idx) => `${idx + 1}. ${s.text}`).join("\n"));
    } else if (promotedExV2?.public.artifact?.kind === "fill_steps") {
      const linesBlock = promotedExV2.public.artifact.lines.join("\n");
      promotedParts.push(promotedExV2.public.artifact.style === "code" ? `\`\`\`\n${linesBlock}\n\`\`\`` : linesBlock);
    }
    const originCoach = promotedParts.filter(Boolean).join("\n\n");

    const promotedTurns: ExplorationRecord["turns"] = [{ user: "", coach: originCoach }];
    for (const t of attempt.turns) {
      if (t.failed) continue;
      // In diagnostic IDK mode, keep only prior clarifying exchanges — never leak the settled MCQ explanation.
      if (isDiagnosticIdk && attempt.mcq && t.kind !== "clarify") continue;
      promotedTurns.push({
        user: t.user,
        coach: t.coach,
        ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
      });
    }
    if (!isDiagnosticIdk && attempt.mcq && attempt.status === "passed") {
      const pickedIdx = attempt.mcq.selected_choice_id
        ? attempt.mcq.choices.findIndex((ch) => ch.id === attempt.mcq!.selected_choice_id)
        : -1;
      const pickedText =
        pickedIdx >= 0
          ? `${pickedIdx + 1}. ${attempt.mcq.choices[pickedIdx]!.text}`
          : "I don't know";
      const whyWrong =
        attempt.mcq.selected_choice_id && attempt.mcq.outcome === "wrong"
          ? attempt.mcq.why_wrong[attempt.mcq.selected_choice_id] ?? ""
          : "";
      const coachParts = [whyWrong, attempt.mcq.explanation].filter(Boolean);
      if (coachParts.length > 0) {
        promotedTurns.push({ user: pickedText, coach: coachParts.join("\n\n") });
      }
    }
    for (const pt of attempt.post_turns ?? []) {
      if (pt.failed) continue;
      promotedTurns.push({
        user: pt.user,
        coach: pt.coach,
        ...pickExploreAffordances(pt),
        ...(pt.added && pt.added.length > 0 ? { added: pt.added } : {}),
      });
    }

    const rawTitle =
      (typeof body?.title === "string" && body.title.trim()) ||
      unit?.topic?.trim() ||
      unit?.text?.slice(0, 56).trim() ||
      fallbackExplorationTitle(attempt.prompt);
    const expId = uuidv7(now);
    const exploration: ExplorationRecord = {
      id: expId,
      title: rawTitle,
      turns: promotedTurns.slice(-60),
      total_turns: promotedTurns.length,
      created_at: now,
      updated_at: now,
    };

    const updatedAttempt = store.runInTransaction(() => {
      store.saveExploration(exploration);
      return store.setAttemptPromotedExploration(attempt.attempt_id, expId, now);
    });
    scheduleIdleCrystallize(user.id, store, expId);

    return c.json({
      exploration,
      already_promoted: false,
      attempt_id: attempt.attempt_id,
      revision: updatedAttempt?.revision ?? (attempt.revision ?? 0),
    });
  });

  interface ActiveTurnRun {
    ac: AbortController;
    payloadHash: string;
    leaseToken: string;
    promise: Promise<unknown>;
    listeners: Set<(ev: { event: string; data: string }) => void>;
    lastDelta: string;
    lastStatus: string | null;
  }
  class TurnHttpError extends Error {
    constructor(
      public readonly status: number,
      public readonly body: Record<string, unknown>,
    ) {
      super(typeof body.error === "string" ? body.error : `HTTP ${status}`);
    }
  }
  const activeTurnRuns = new Map<string, ActiveTurnRun>();

  function attachToTurnRun(c: Context, live: ActiveTurnRun, wantStream: boolean) {
    if (!wantStream) {
      return live.promise.then(
        (result) => c.json(result as Record<string, unknown>),
        (err) => {
          if (err instanceof TurnHttpError) {
            return c.json(err.body, err.status as 400 | 404 | 409 | 500 | 502);
          }
          throw err;
        },
      );
    }
    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveClosed: (() => void) | null = null;
      const closedPromise = new Promise<"closed">((resolve) => {
        resolveClosed = () => resolve("closed");
      });
      const markClosed = () => {
        if (closed) return;
        closed = true;
        resolveClosed?.();
      };
      stream.onAbort(markClosed);
      if (c.req.raw.signal) {
        if (c.req.raw.signal.aborted) markClosed();
        else c.req.raw.signal.addEventListener("abort", markClosed, { once: true });
      }
      // Coalesce cumulative delta snapshots so a slow subscriber never queues obsolete prose copies,
      // while preserving exact order for reset / status / ping / terminal events.
      let pendingDelta: string | null = null;
      const controlQueue: { event: string; data: string }[] = [];
      let flushing = false;
      let flushPromise: Promise<void> = Promise.resolve();
      const pumpWrites = () => {
        if (flushing || closed || stream.aborted) return;
        flushing = true;
        flushPromise = (async () => {
          try {
            while (!closed && !stream.aborted) {
              if (controlQueue.length > 0) {
                const next = controlQueue.shift()!;
                await stream.writeSSE(next).catch(() => {
                  markClosed();
                });
              } else if (pendingDelta !== null) {
                const data = pendingDelta;
                pendingDelta = null;
                await stream.writeSSE({ event: "delta", data }).catch(() => {
                  markClosed();
                });
              } else {
                break;
              }
            }
          } finally {
            flushing = false;
          }
        })();
      };
      const send = (ev: { event: string; data: string }) => {
        if (closed || stream.aborted) return;
        if (ev.event === "delta") {
          pendingDelta = ev.data;
        } else {
          if (ev.event === "text_reset") pendingDelta = null;
          controlQueue.push(ev);
        }
        pumpWrites();
      };
      if (live.lastDelta) send({ event: "delta", data: JSON.stringify({ text: live.lastDelta }) });
      if (live.lastStatus) send({ event: "status", data: JSON.stringify({ text: live.lastStatus }) });
      live.listeners.add(send);
      const keepalive = setInterval(() => {
        send({ event: "ping", data: "{}" });
      }, 12_000);
      if (typeof keepalive.unref === "function") keepalive.unref();
      try {
        const outcome = await Promise.race([
          live.promise.then(
            (value) => ({ kind: "ok" as const, value }),
            (err) => ({ kind: "err" as const, err }),
          ),
          closedPromise.then(() => ({ kind: "closed" as const })),
        ]);
        await flushPromise;
        if (closed || stream.aborted || outcome.kind === "closed") return;
        if (outcome.kind === "ok") {
          await stream.writeSSE({ event: "done", data: JSON.stringify(outcome.value) }).catch(() => {});
        } else {
          const msg = outcome.err instanceof Error ? outcome.err.message : "Turn failed";
          await stream.writeSSE({ event: "error", data: JSON.stringify({ error: msg }) }).catch(() => {});
        }
      } finally {
        live.listeners.delete(send);
        clearInterval(keepalive);
      }
    });
  }

  /**
   * Canonical drill turn handler supporting optimistic concurrency (`expected_revision`),
   * idempotent turn receipts (`turn_id` -> `attempt_turn_requests`), and disconnect-resilient
   * detached execution so locking a phone or reloading the page never aborts an in-flight turn
   * or leaves a stuck 409 lease.
   */
  async function handleCanonicalDrillTurn(c: Context, forcedAttemptId?: string) {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      attempt_id?: string;
      exercise_id?: string;
      turn_id?: string;
      expected_revision?: number;
      intent?: "clarify" | "check" | "hint" | "reveal" | "post_rep";
      unit_id?: string;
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
      modality?: RepModality;
      bundled_unit_ids?: string[];
      submitted_starter?: boolean;
      hole_entries?: Record<string, string>;
      hole_note?: string;
      selected_step_id?: string;
    } | null;

    if (!body?.intent || !["clarify", "check", "hint", "reveal", "post_rep"].includes(body.intent)) {
      return c.json({ error: "valid intent required (clarify|check|hint|reveal|post_rep)" }, 400);
    }

    const attemptId =
      forcedAttemptId?.trim() ||
      (typeof body.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : uuidv7());
    const existing = store.getAttempt(attemptId);
    if (forcedAttemptId && !existing && !body.unit_id) {
      return c.json({ error: "unknown attempt" }, 404);
    }
    const currentRevision = existing?.revision ?? 0;
    const hasExpectedRevision = typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision);

    const unitId = existing?.unit_id ?? body.unit_id;
    if (!unitId) return c.json({ error: "unit_id required" }, 400);

    const turnId = typeof body.turn_id === "string" && body.turn_id.trim() ? body.turn_id.trim() : null;
    const sketchHash =
      typeof body.sketch_data_url === "string" && body.sketch_data_url.length > 0
        ? createHash("sha256").update(body.sketch_data_url).digest("hex")
        : null;
    const payloadHash = createHash("sha256")
      .update(
        JSON.stringify({
          intent: body.intent,
          unit_id: unitId,
          text: body.text ?? "",
          ...(body.selected_step_id ? { selected_step_id: body.selected_step_id } : {}),
          ...(body.hole_entries ? { hole_entries: body.hole_entries } : {}),
          ...(body.hole_note ? { hole_note: body.hole_note } : {}),
          choice_id: body.choice_id ?? null,
          idk: Boolean(body.idk),
          reveal: Boolean(body.reveal),
          continue_to_production: Boolean(body.continue_to_production),
          revised_attempt: Boolean(body.revised_attempt),
          submitted_starter: Boolean(body.submitted_starter),
          sketch_sha256: sketchHash,
        }),
      )
      .digest("hex");

    const wantStream = c.req.query("stream") === "1";
    const runKey = turnId ? `${user.id}:${attemptId}:${turnId}` : null;
    let claimedLeaseToken: string | undefined;

    // Check live in-memory worker FIRST so a slow turn past 120s can never acquire a second worker.
    if (turnId && runKey) {
      const existingLive = activeTurnRuns.get(runKey);
      if (existingLive) {
        if (existingLive.payloadHash !== payloadHash) {
          return c.json({ error: "turn_id already used with different payload" }, 409);
        }
        return attachToTurnRun(c, existingLive, wantStream);
      }

      const claim = store.claimTurnRequest({
        attemptId,
        turnId,
        payloadHash,
        expectedRevision: hasExpectedRevision ? body.expected_revision! : currentRevision,
        enforceRevision: hasExpectedRevision,
      });
      if (claim.status === "conflict") {
        return c.json({ error: "turn_id already used with different payload" }, 409);
      }
      if (claim.status === "in_progress") {
        const live = activeTurnRuns.get(runKey);
        if (live) {
          if (live.payloadHash !== payloadHash) {
            return c.json({ error: "turn_id already used with different payload" }, 409);
          }
          return attachToTurnRun(c, live, wantStream);
        }
        // Never steal an unexpired lease belonging to another live app instance; wait for lease expiry or completion.
        return c.json({ error: "turn already in progress" }, 409);
      }
      if (claim.status === "completed") {
        return c.json(claim.response as Record<string, unknown>);
      }
      if (claim.status === "stale") {
        return c.json({ error: "attempt revision mismatch", attempt_id: attemptId, revision: claim.revision }, 409);
      }
      claimedLeaseToken = claim.leaseToken;
    } else if (hasExpectedRevision && body.expected_revision !== currentRevision) {
      return c.json({ error: "attempt revision mismatch", attempt_id: attemptId, revision: currentRevision }, 409);
    }

    const streamQuery = wantStream ? "?stream=1" : "";
    let targetPath: string;
    let targetBody: Record<string, unknown>;

    const committedExistingTurns = (existing?.turns ?? []).filter((t) => !t.failed);
    const durableMiddleTurns: { role: "user" | "assistant"; text: string }[] = committedExistingTurns
      .slice(1)
      .flatMap((t) => {
        const pair: { role: "user" | "assistant"; text: string }[] = [];
        if (t.user.trim()) pair.push({ role: "user", text: t.user });
        if (t.coach.trim()) pair.push({ role: "assistant", text: t.coach });
        return pair;
      });
    const expectedRevisionForward = hasExpectedRevision ? body.expected_revision : undefined;

    const isMcqGateReveal =
      Boolean(body.reveal) ||
      (body.intent === "reveal" && Boolean(existing?.mcq && existing.mcq.phase !== "production"));

    const forwardedExerciseId =
      existing?.exercise?.id ??
      existing?.mcq?.production?.exercise?.id ??
      (typeof body.exercise_id === "string" && body.exercise_id.trim() ? body.exercise_id.trim() : undefined);

    if (body.choice_id || body.idk || body.continue_to_production || isMcqGateReveal) {
      targetPath = "/api/drill/check";
      targetBody = {
        attempt_id: attemptId,
        ...(turnId ? { _turn_id: turnId } : {}),
        ...(claimedLeaseToken ? { _lease_token: claimedLeaseToken } : {}),
        unit_id: unitId,
        ...(body.choice_id ? { choice_id: body.choice_id } : {}),
        ...(body.idk ? { idk: true } : {}),
        ...(isMcqGateReveal ? { reveal: true } : {}),
        ...(body.continue_to_production ? { continue_to_production: true } : {}),
        latency_ms: body.latency_ms ?? null,
      };
    } else if (body.intent === "post_rep") {
      const unit = resolveUnit(store.state, unitId);
      const repPrompt = existing?.prompt ?? body.prompt ?? "";
      targetPath = `/api/drill/explore${streamQuery}`;
      targetBody = {
        ...(turnId ? { _turn_id: turnId } : {}),
        ...(claimedLeaseToken ? { _lease_token: claimedLeaseToken } : {}),
        ...(expectedRevisionForward !== undefined ? { expected_revision: expectedRevisionForward } : {}),
        mode: "post_rep",
        initial: `Completed practice on: ${repPrompt} (Unit: ${unit?.text ?? unitId})`,
        reply: body.text ?? "",
        promote_on_unit: false,
        origin_prompt: repPrompt,
        sketch_data_url: body.sketch_data_url ?? null,
        rep_context: {
          attempt_id: attemptId,
          unit_id: unitId,
          depth: (existing?.depth as Depth | undefined) ?? body.depth,
          prompt: repPrompt,
          probe_id: existing?.probe_id ?? null,
          grade: (existing?.grade as Grade | undefined) ?? "good",
        },
      };
    } else if (body.intent === "clarify" || body.intent === "hint") {
      targetPath = `/api/drill/followup${streamQuery}`;
      targetBody = {
        attempt_id: attemptId,
        ...(turnId ? { _turn_id: turnId } : {}),
        ...(claimedLeaseToken ? { _lease_token: claimedLeaseToken } : {}),
        ...(forwardedExerciseId ? { exercise_id: forwardedExerciseId } : {}),
        ...(expectedRevisionForward !== undefined ? { expected_revision: expectedRevisionForward } : {}),
        unit_id: unitId,
        depth: (existing?.depth as Depth | undefined) ?? body.depth,
        prompt: existing?.prompt ?? body.prompt ?? "",
        attempt: committedExistingTurns[0]?.user ?? existing?.first_attempt ?? "",
        feedback: committedExistingTurns[0]?.coach ?? "",
        turns: durableMiddleTurns,
        question: body.text ?? (body.intent === "hint" ? "Can I get a hint?" : ""),
        clarify: true,
        sketch_data_url: body.sketch_data_url ?? null,
        latency_ms: body.latency_ms ?? null,
        hints_used: body.hints_used ?? 0,
        modality: body.modality,
        bundled_unit_ids: body.bundled_unit_ids,
      };
    } else {
      // intent === "check" | "reveal"
      const hasPriorGradedTurns = committedExistingTurns.some((t) => t.kind !== "clarify");
      const isReveal = body.intent === "reveal";
      if (hasPriorGradedTurns) {
        targetPath = `/api/drill/followup${streamQuery}`;
        targetBody = {
          attempt_id: attemptId,
          ...(turnId ? { _turn_id: turnId } : {}),
          ...(claimedLeaseToken ? { _lease_token: claimedLeaseToken } : {}),
          ...(forwardedExerciseId ? { exercise_id: forwardedExerciseId } : {}),
          ...(expectedRevisionForward !== undefined ? { expected_revision: expectedRevisionForward } : {}),
          unit_id: unitId,
          depth: (existing?.depth as Depth | undefined) ?? body.depth,
          prompt: existing?.prompt ?? body.prompt ?? "",
          attempt: committedExistingTurns[0]?.user ?? existing?.first_attempt ?? "",
          feedback: committedExistingTurns[0]?.coach ?? "",
          turns: durableMiddleTurns,
          question: body.text ?? "",
          show_pivot: isReveal,
          revised_attempt: Boolean(body.revised_attempt),
          submitted_starter: Boolean(body.submitted_starter),
          ...(body.hole_entries ? { hole_entries: body.hole_entries } : {}),
          ...(body.hole_note ? { hole_note: body.hole_note } : {}),
          ...(body.selected_step_id ? { selected_step_id: body.selected_step_id } : {}),
          sketch_data_url: body.sketch_data_url ?? null,
          latency_ms: body.latency_ms ?? null,
          hints_used: body.hints_used ?? 0,
          modality: body.modality,
          bundled_unit_ids: body.bundled_unit_ids,
        };
      } else {
        targetPath = `/api/drill/check${streamQuery}`;
        targetBody = {
          attempt_id: attemptId,
          ...(turnId ? { _turn_id: turnId } : {}),
          ...(claimedLeaseToken ? { _lease_token: claimedLeaseToken } : {}),
          ...(forwardedExerciseId ? { exercise_id: forwardedExerciseId } : {}),
          ...(expectedRevisionForward !== undefined ? { expected_revision: expectedRevisionForward } : {}),
          unit_id: unitId,
          depth: (existing?.depth as Depth | undefined) ?? body.depth,
          prompt: existing?.prompt ?? body.prompt ?? "",
          attempt: body.text ?? "",
          show_pivot: isReveal,
          submitted_starter: Boolean(body.submitted_starter),
          ...(body.hole_entries ? { hole_entries: body.hole_entries } : {}),
          ...(body.hole_note ? { hole_note: body.hole_note } : {}),
          ...(body.selected_step_id ? { selected_step_id: body.selected_step_id } : {}),
          sketch_data_url: body.sketch_data_url ?? null,
          latency_ms: body.latency_ms ?? null,
          hints_used: body.hints_used ?? 0,
          modality: body.modality,
          bundled_unit_ids: body.bundled_unit_ids,
        };
      }
    }

    const url = new URL(targetPath, c.req.url);
    const headers = new Headers();
    headers.set("content-type", "application/json");
    const cookie = c.req.header("cookie");
    if (cookie) headers.set("cookie", cookie);
    const auth = c.req.header("authorization");
    if (auth) headers.set("authorization", auth);

    if (!turnId || !runKey) {
      const forwarded = new Request(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(targetBody),
      });
      return app.fetch(forwarded);
    }

    // Detached server-owned execution for canonical idempotent turns:
    // Passive mobile disconnects/reloads detach the outer SSE listener while this pump keeps
    // running to completion, commits to SQLite, and marks the turn receipt completed.
    headers.set("x-myelin-internal-abort", "1");
    const leaseToken = claimedLeaseToken!;
    const workAc = new AbortController();
    const listeners = new Set<(ev: { event: string; data: string }) => void>();
    const live: ActiveTurnRun = {
      ac: workAc,
      payloadHash,
      leaseToken,
      promise: Promise.resolve(),
      listeners,
      lastDelta: "",
      lastStatus: null,
    };

    const emit = (ev: { event: string; data: string }) => {
      for (const fn of listeners) fn(ev);
    };

    const leaseRenew = setInterval(() => {
      if (!workAc.signal.aborted) {
        store.renewTurnRequestLease(attemptId, turnId, leaseToken, 120_000, Date.now());
      }
    }, 30_000);
    if (typeof leaseRenew.unref === "function") leaseRenew.unref();

    const runPromise = (async (): Promise<unknown> => {
      try {
        const forwarded = new Request(url.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify(targetBody),
          signal: workAc.signal,
        });
        const res = await app.fetch(forwarded);
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (workAc.signal.aborted) {
          store.failTurnRequest(attemptId, turnId, leaseToken);
          throw new Error("Turn cancelled");
        }
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, unknown>;
          store.failTurnRequest(attemptId, turnId, leaseToken);
          throw new TurnHttpError(res.status, errBody);
        }
        const isFailedTurnPayload = (val: unknown): boolean =>
          Boolean(val && typeof val === "object" && (val as { failed?: unknown }).failed === true);

        if (ct.includes("application/json")) {
          const data = await res.json();
          if (workAc.signal.aborted) {
            store.failTurnRequest(attemptId, turnId, leaseToken);
            throw new Error("Turn cancelled");
          }
          if (isFailedTurnPayload(data)) {
            store.failTurnRequest(attemptId, turnId, leaseToken);
          } else {
            store.completeTurnRequest(attemptId, turnId, data, leaseToken);
          }
          return data;
        }
        if (ct.includes("text/event-stream") && res.body) {
          let capturedDone: unknown = undefined;
          let capturedError: string | null = null;
          await consumeSseStream(res.body, ({ event: evName, data: rawData }) => {
            if (evName === "delta") {
              try {
                const parsed = JSON.parse(rawData) as { text?: string };
                if (typeof parsed.text === "string") live.lastDelta = parsed.text;
              } catch {
                /* ignore */
              }
              emit({ event: "delta", data: rawData });
            } else if (evName === "text_reset") {
              live.lastDelta = "";
              emit({ event: "text_reset", data: rawData });
            } else if (evName === "status") {
              try {
                const parsed = JSON.parse(rawData) as { text?: string | null };
                live.lastStatus = typeof parsed.text === "string" ? parsed.text : null;
              } catch {
                /* ignore */
              }
              emit({ event: "status", data: rawData });
            } else if (evName === "done") {
              live.lastStatus = null;
              try {
                capturedDone = JSON.parse(rawData);
              } catch {
                /* ignore */
              }
            } else if (evName === "error") {
              live.lastStatus = null;
              try {
                const parsed = JSON.parse(rawData) as { error?: string };
                capturedError = typeof parsed.error === "string" && parsed.error ? parsed.error : "Turn failed";
              } catch {
                capturedError = "Turn failed";
              }
            }
          });
          if (capturedDone !== undefined) {
            if (workAc.signal.aborted) {
              store.failTurnRequest(attemptId, turnId, leaseToken);
              throw new Error("Turn cancelled");
            }
            if (isFailedTurnPayload(capturedDone)) {
              store.failTurnRequest(attemptId, turnId, leaseToken);
            } else {
              store.completeTurnRequest(attemptId, turnId, capturedDone, leaseToken);
            }
            return capturedDone;
          }
          store.failTurnRequest(attemptId, turnId, leaseToken);
          throw new Error(capturedError ?? (workAc.signal.aborted ? "Turn cancelled" : "Stream ended before completion"));
        }
        store.failTurnRequest(attemptId, turnId, leaseToken);
        throw new Error("Unexpected turn response content type");
      } catch (err) {
        store.failTurnRequest(attemptId, turnId, leaseToken);
        throw err;
      } finally {
        clearInterval(leaseRenew);
        if (activeTurnRuns.get(runKey) === live) {
          activeTurnRuns.delete(runKey);
        }
      }
    })();

    // Prevent unhandled rejection if the outer client disconnects before a detached run fails.
    runPromise.catch(() => {});
    live.promise = runPromise;
    activeTurnRuns.set(runKey, live);
    return attachToTurnRun(c, live, wantStream);
  }

  app.post("/api/drill/attempts/:id/turns", (c) => handleCanonicalDrillTurn(c, c.req.param("id")));
  app.post("/api/drill/attempts/:id/turns/:turnId/cancel", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const attemptId = c.req.param("id").trim();
    const turnId = c.req.param("turnId").trim();
    const runKey = `${user.id}:${attemptId}:${turnId}`;
    const live = activeTurnRuns.get(runKey);
    // Only fail the shared receipt when THIS instance owns and aborts the live worker (fenced by leaseToken);
    // never revoke an unexpired lease belonging to a still-running worker in another instance or a replacement worker.
    if (live) {
      if (!live.ac.signal.aborted) {
        live.ac.abort();
      }
      if (attemptId && turnId) {
        store.failTurnRequest(attemptId, turnId, live.leaseToken);
      }
      return c.json({ ok: true, cancelled: true });
    }
    return c.json({ ok: true, cancelled: false });
  });
  app.post("/api/drill/turn", (c) => handleCanonicalDrillTurn(c));

  app.post("/api/drill/override", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      unit_id?: string;
      probe_id?: string;
      grade?: Grade;
      delay_ms?: number;
      note?: string;
    } | null;
    if (!body?.unit_id) return c.json({ error: "unit_id required" }, 400);
    const now = Date.now();
    // Pure one-shot timing override: shifts due time without rewriting historical probe accuracy.
    if (typeof body.delay_ms === "number" && Number.isFinite(body.delay_ms)) {
      const clampedMs = Math.max(5 * 60_000, Math.min(180 * 86_400_000, Math.round(body.delay_ms)));
      store.setUnitDueOverride(body.unit_id, now + clampedMs, now);
      return c.json({ ok: true, next_in_ms: clampedMs });
    }
    if (!body.probe_id) return c.json({ error: "probe_id or delay_ms required" }, 400);
    const grade: Grade = body.grade && ["again", "hard", "good", "easy"].includes(body.grade) ? body.grade : "again";
    const ev = makeEvent(
      "unit.probed",
      { unit_id: body.unit_id, corrects: body.probe_id, grade, note: body.note ?? "Marked fragile by learner" },
      { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
    );
    store.append([ev]);
    const after = scoreAll(store.state, store.scheduler, now + 1, store.listUnitDueOverrides());
    scheduleIdleDream(user.id, store);
    return c.json({ ok: true, grade, next_in_ms: after.scores.get(body.unit_id)?.next_in_ms ?? null });
  });

  // --- Agent Memory (learner.md) & Offline Dreaming ---

  app.get("/api/memory", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const memory = store.getAgentMemory("learner") ?? {
      key: "learner",
      content: "",
      last_dream_seq: 0,
      last_dream_at: 0,
      dream_count: 0,
      updated_at: 0,
      updated_by: "dream" as const,
    };
    const logs = store.listDreamLogs(8);
    const diagnostic_notes = store.listDiagnosticNotes("active");
    const proposals = store.listDreamProposals("pending");
    const pending_events = countMeaningfulEventsSince(store, memory.last_dream_seq);
    return c.json({ memory, logs, diagnostic_notes, proposals, dreaming: dreamingUsers.has(user.id), pending_events });
  });

  app.get("/api/dream/proposals", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const statusParam = c.req.query("status");
    const status =
      statusParam === "accepted" || statusParam === "dismissed" || statusParam === "all" ? statusParam : "pending";
    return c.json({
      proposals: store.listDreamProposals(status),
      diagnostic_notes: store.listDiagnosticNotes("active"),
    });
  });

  app.post("/api/dream/proposals/:id/dismiss", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id");
    const resolved = store.resolveDreamProposal(id, "dismissed");
    if (!resolved) return c.json({ error: "unknown proposal" }, 404);
    return c.json({ ok: true, proposal: resolved });
  });

  app.post("/api/dream/proposals/:id/accept", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const id = c.req.param("id");
    const prop = store.getDreamProposal(id);
    if (!prop) return c.json({ error: "unknown proposal" }, 404);
    if (prop.status !== "pending") return c.json({ ok: true, proposal: prop, already_resolved: true });

    const now = Date.now();
    if (prop.kind === "merge") {
      const keepId = typeof prop.payload.keep_id === "string" ? prop.payload.keep_id.trim() : "";
      const mergeIdsRaw = Array.isArray(prop.payload.merge_ids) ? prop.payload.merge_ids : [];
      const keeper = resolveUnit(store.state, keepId);
      if (!keeper || keeper.status !== "active" || keeper.observe_only) {
        return c.json({ error: "merge target is no longer active" }, 409);
      }
      const validMerged = mergeIdsRaw
        .filter((x): x is string => typeof x === "string")
        .map((mid) => resolveUnit(store.state, mid))
        .filter((u): u is Unit => Boolean(u && u.status === "active" && !u.observe_only && u.id !== keeper.id))
        .map((u) => u.id);
      if (validMerged.length === 0) return c.json({ error: "no active units to merge" }, 409);
      const newText = typeof prop.payload.text === "string" && prop.payload.text.trim().length > 4 ? prop.payload.text.trim() : null;
      store.runInTransaction(() => {
        store.append([
          makeEvent(
            "unit.merged",
            { unit_id: keeper.id, merged: validMerged, text: newText },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          ),
        ]);
        store.resolveDreamProposal(id, "accepted", now);
      });
      judge.invalidateUnitCache(keeper.id, user.id);
      store.abandonUntouchedActiveAttempts(keeper.id, now);
      for (const mid of validMerged) {
        judge.invalidateUnitCache(mid, user.id);
        store.abandonUntouchedActiveAttempts(mid, now);
      }
      return c.json({ ok: true, proposal: store.getDreamProposal(id) });
    }

    if (prop.kind === "reword") {
      const unitId = typeof prop.payload.unit_id === "string" ? prop.payload.unit_id.trim() : "";
      const newText = typeof prop.payload.text === "string" ? prop.payload.text.trim() : "";
      const target = resolveUnit(store.state, unitId);
      if (!target || target.status !== "active" || newText.length <= 4) {
        return c.json({ error: "reword target is invalid or no longer active" }, 409);
      }
      store.runInTransaction(() => {
        store.append([
          makeEvent(
            "unit.reworded",
            { unit_id: target.id, text: newText, by: "learner" },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          ),
        ]);
        store.resolveDreamProposal(id, "accepted", now);
      });
      judge.invalidateUnitCache(target.id, user.id);
      store.abandonUntouchedActiveAttempts(target.id, now);
      return c.json({ ok: true, proposal: store.getDreamProposal(id) });
    }

    if (prop.kind === "split") {
      const unitId = typeof prop.payload.unit_id === "string" ? prop.payload.unit_id.trim() : "";
      const target = resolveUnit(store.state, unitId);
      if (!target || target.status !== "active" || target.observe_only) {
        return c.json({ error: "split target is no longer active" }, 409);
      }
      // Guard: refuse splitting a parent with an active in-progress attempt that already has learner turns.
      const openAttempt = store.getActiveAttempts().find((a) => a.unit_id === target.id && a.turns.length > 0);
      if (openAttempt) {
        return c.json({ error: "cannot split unit while an in-progress attempt is active" }, 409);
      }
      const rawInto = Array.isArray(prop.payload.into) ? prop.payload.into : [];
      const specs = rawInto
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string"))
        .slice(0, 2)
        .map((x, idx) => ({
          unit_id: uuidv7(now + idx + 1),
          text: String(x.text).trim(),
          kind: typeof x.kind === "string" && x.kind.trim() ? x.kind.trim() : target.kind,
          topic: target.topic,
          rests_on: Array.isArray(x.rests_on)
            ? x.rests_on.filter((pid): pid is string => typeof pid === "string" && Boolean(store.state.units[pid]?.status === "active"))
            : target.rests_on,
        }))
        .filter((s) => s.text.length > 4);
      if (specs.length < 2) return c.json({ error: "split proposal needs 2 valid children" }, 400);
      store.runInTransaction(() => {
        store.abandonUntouchedActiveAttempts(target.id, now);
        store.append([
          makeEvent(
            "unit.split",
            { unit_id: target.id, into: specs },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          ),
        ]);
        store.resolveDreamProposal(id, "accepted", now);
      });
      judge.invalidateUnitCache(target.id, user.id);
      return c.json({ ok: true, proposal: store.getDreamProposal(id), children: specs.map((s) => s.unit_id) });
    }

    if (prop.kind === "preference") {
      const rule = typeof prop.payload.rule === "string" ? prop.payload.rule.trim() : "";
      if (!rule) return c.json({ error: "preference proposal missing rule" }, 400);
      const section = prop.payload.section === "scope" ? "## Background & Active Arcs" : "## Notation & Explanation Style";
      const prev = store.getAgentMemory("learner");
      const base = prev?.content.trim() ?? "";
      const nextContent = base.includes(section)
        ? base.replace(section, `${section}\n- ${rule}`)
        : `${base ? `${base}\n\n` : ""}${section}\n- ${rule}`;
      store.runInTransaction(() => {
        store.saveAgentMemory({
          key: "learner",
          content: nextContent.slice(0, 4000),
          last_dream_seq: prev?.last_dream_seq ?? 0,
          last_dream_at: prev?.last_dream_at ?? 0,
          dream_count: prev?.dream_count ?? 0,
          updated_at: now,
          updated_by: "learner",
        });
        store.resolveDreamProposal(id, "accepted", now);
      });
      return c.json({ ok: true, proposal: store.getDreamProposal(id), memory: store.getAgentMemory("learner") });
    }

    return c.json({ error: "unsupported proposal kind" }, 400);
  });

  app.put("/api/memory", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as { content?: string } | null;
    if (typeof body?.content !== "string") return c.json({ error: "content required" }, 400);
    const content = body.content.trim().slice(0, 4000);
    const prev = store.getAgentMemory("learner");
    const now = Date.now();
    const rec: AgentMemoryRecord = {
      key: "learner",
      content,
      last_dream_seq: prev?.last_dream_seq ?? 0,
      last_dream_at: prev?.last_dream_at ?? 0,
      dream_count: prev?.dream_count ?? 0,
      updated_at: now,
      updated_by: "learner",
    };
    store.saveAgentMemory(rec);
    return c.json({ memory: rec });
  });

  app.post("/api/memory/dream", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const body = (await c.req.json().catch(() => null)) as { force?: boolean } | null;
    const force = body?.force !== false;
    try {
      const result = await runDreamForUser(user.id, store, { force });
      const logs = store.listDreamLogs(8);
      return c.json({ ...result, logs });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Could not run Dream consolidation." }, 502);
    }
  });

  app.post("/api/memory/diagnostics/:id/dismiss", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const id = c.req.param("id")?.trim();
    if (!id) return c.json({ error: "id required" }, 400);
    const dismissed = store.dismissDiagnosticNote(id);
    return c.json({ ok: true, id, dismissed });
  });

  app.post("/api/units", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      text?: string;
      kind?: string;
      topic?: string | null;
      rests_on?: string[];
      observe_only?: boolean;
      told?: boolean;
    } | null;
    const text = body?.text?.trim();
    if (!text) return c.json({ error: "text required" }, 400);
    const now = Date.now();
    const unit_id = uuidv7(now);
    const observe_only = Boolean(body?.observe_only);
    const kind = body?.kind?.trim() || (observe_only ? "thinking move" : "move");
    const topic = body?.topic?.trim() || null;
    const ev = makeEvent(
      "unit.found",
      {
        unit_id,
        text,
        kind,
        topic,
        rests_on: Array.isArray(body?.rests_on) ? body.rests_on : [],
        origin: observe_only ? "observed" : "need",
        told: Boolean(body?.told),
        observe_only,
        message_id: null,
      },
      { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
    );
    store.append([ev]);
    if (!observe_only) {
      judge.warmPrompts([{ userId: user.id, unit: { id: unit_id, text, kind, topic }, restsOn: [], depth: "recall" as Depth, learnerMemory: learnerMemoryOf(store) }]);
    }
    return c.json({ unit_id, text, observe_only });
  });

  app.post("/api/units/:id/remove", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const u = resolveUnit(store.state, c.req.param("id"));
    if (!u) return c.json({ error: "unknown unit" }, 404);
    if (u.status === "retired") return c.json({ ok: true, unit_id: u.id });
    const now = Date.now();
    const ev = makeEvent("unit.retired", { unit_id: u.id, reason: "Removed by learner" }, { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now });
    store.append([ev]);
    return c.json({ ok: true, unit_id: u.id });
  });

  // --- First-Contact Interactive Briefings (SQLite-backed per user, atomic & cross-device) ---

  app.get("/api/frontiers", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    ensureBriefingsMigrated(user.id, store);
    return c.json({ frontiers: store.listBriefings().map(briefingToFrontier) });
  });

  app.post("/api/frontiers", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    ensureBriefingsMigrated(user.id, store);
    const body = (await c.req.json().catch(() => null)) as { request?: string } | null;
    const request = (body?.request ?? "").trim();
    if (!request) return c.json({ error: "describe a file, paper, chapter, or topic first" }, 400);

    const state = store.state;
    const now = Date.now();
    const { scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const existingUnits = Object.values(state.units)
      .filter((u) => u.status === "active" && !u.observe_only)
      .map((u) => {
        const s = scores.get(u.id);
        return { text: u.text, p_imm: s?.p_imm ?? 0, reviews: s?.reviews ?? 0 };
      });

    const t0 = Date.now();
    let planRec: PerfRecord | undefined;
    try {
      const planned = await judge.planFrontier(
        {
          request,
          existingUnits,
          learnerMemory: learnerMemoryOf(store),
        },
        (r) => {
          planRec = r;
        },
        c.req.raw.signal,
      );
      const record: BriefingRecord = {
        id: uuidv7(now),
        title: planned.title,
        source: request,
        body: planned.body,
        skipped_known: planned.skipped_known,
        cruxes: planned.cruxes,
        demonstrated_cruxes: [],
        turns: [],
        created_at: now,
        updated_at: now,
      };
      store.saveBriefing(record);
      const finalRec: PerfRecord = { ...(planRec ?? { ts: t0, op: "briefing-plan", ok: true }), total_ms: Date.now() - t0 };
      perfLog?.record(finalRec);
      c.header("Server-Timing", formatServerTiming(finalRec));
      return c.json({ frontier: briefingToFrontier(record) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not generate briefing.";
      perfLog?.record({ ...(planRec ?? { ts: t0, op: "briefing-plan", ok: false }), ok: false, total_ms: Date.now() - t0, error: msg });
      return c.json({ error: msg }, 502);
    }
  });

  app.delete("/api/frontiers/:id", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    ensureBriefingsMigrated(user.id, store);
    const id = c.req.param("id");
    store.deleteBriefing(id);
    frontiers.remove(user.id, id);
    judge.closeSession(`briefing:${id}`);
    return c.json({ ok: true, id });
  });

  app.post("/api/frontiers/:id/respond", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    ensureBriefingsMigrated(user.id, store);
    const frontierId = c.req.param("id");
    const frontier = store.getBriefing(frontierId);
    if (!frontier) return c.json({ error: "unknown briefing" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      turns?: { role: "user" | "assistant"; text: string }[];
      reply?: string;
      test_me?: boolean;
      sketch_data_url?: string | null;
    } | null;
    const reply = (body?.reply ?? "").trim();
    const sketch = typeof body?.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    if (!reply && !sketch && !body?.test_me) return c.json({ error: "write a question or sketch first" }, 400);

    const turns = Array.isArray(body?.turns)
      ? body.turns.filter((t): t is { role: "user" | "assistant"; text: string } => (t?.role === "user" || t?.role === "assistant") && typeof t?.text === "string").slice(-20)
      : [];

    const state = store.state;
    const habits = activeHabits(state).map((h) => h.text);

    return respondMaybeStream(
      c,
      async (onText, onPerf, signal) => {
        const res = await judge.discussBriefing(
          {
            sessionKey: `briefing:${frontier.id}`,
            title: frontier.title,
            source: frontier.source,
            body: frontier.body,
            cruxes: frontier.cruxes,
            demonstratedCruxes: frontier.demonstrated_cruxes,
            turns,
            reply,
            testMe: Boolean(body?.test_me),
            sketchDataUrl: sketch,
            activeHabits: habits,
            learnerMemory: learnerMemoryOf(store),
          },
          onText,
          onPerf,
          signal,
        );

        if (signal?.aborted) {
          return { message: "", added_units: [], demonstrated_cruxes: frontier.demonstrated_cruxes };
        }

        const activeUnitTexts = Object.values(store.state.units)
          .filter((u) => u.status === "active")
          .map((u) => u.text);
        const added_units: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];
        const now = Date.now();
        const nextDemo = new Set(frontier.demonstrated_cruxes);
        if (typeof res.demonstrated_crux_index === "number") nextDemo.add(res.demonstrated_crux_index);
        store.runInTransaction(() => {
          for (const [idx, u] of res.suggested_units.entries()) {
            if (isNearDuplicate(u.text, activeUnitTexts)) continue;
            activeUnitTexts.push(u.text);
            const unit_id = uuidv7(now + idx);
            store.append([
              makeEvent(
                "unit.found",
                {
                  unit_id,
                  text: u.text,
                  kind: u.kind || (u.observe_only ? "thinking move" : "result"),
                  topic: frontier.title,
                  rests_on: [],
                  origin: u.observe_only ? "observed" : "need",
                  told: !Boolean(body?.test_me) && res.demonstrated_crux_index == null,
                  observe_only: u.observe_only,
                  message_id: null,
                },
                { id: uuidv7(now + idx), device_id: DRILL_DEVICE, ts: now + idx },
              ),
            ]);
            added_units.push({ unit_id, text: u.text, kind: u.kind, observe_only: u.observe_only });
          }
          const nextTurns = res.failed
            ? frontier.turns
            : [
                ...frontier.turns,
                {
                  user: body?.test_me ? "Test me" : reply,
                  coach: res.message,
                  ...(added_units.length > 0 ? { added: added_units } : {}),
                },
              ].slice(-40);
          store.updateBriefingProgress(frontier.id, nextTurns, [...nextDemo].sort((a, b) => a - b), now);
        });
        if (added_units.length > 0) {
          const briefingMem = learnerMemoryOf(store);
          judge.warmPrompts(
            added_units
              .filter((u) => !u.observe_only)
              .map((u) => ({ userId: user.id, unit: { id: u.unit_id, text: u.text, kind: u.kind, topic: frontier.title }, restsOn: [], depth: "recall" as Depth, learnerMemory: briefingMem })),
          );
        }

        return {
          message: res.message,
          added_units,
          demonstrated_cruxes: [...nextDemo].sort((a, b) => a - b),
          ...(res.failed ? { failed: true } : {}),
        };
      },
      "briefing",
    );
  });

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  if (webRoot && existsSync(join(webRoot, "index.html"))) {
    // Read on each request, so a rebuild is picked up without a restart.
    const index = join(webRoot, "index.html");
    app.get("/", (c) => {
      c.header("Cache-Control", "no-store");
      return c.html(readFileSync(index, "utf8"));
    });
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
    });
    app.use("*", serveStatic({ root: webRoot }));
    // Everything else is the app. /login/<token> lands here too: the page spends the token with a
    // POST, so a link preview that fetches the URL cannot use it up.
    app.get("*", (c) => {
      c.header("Cache-Control", "no-store");
      return c.html(readFileSync(index, "utf8"));
    });
  }

  return app;
}
