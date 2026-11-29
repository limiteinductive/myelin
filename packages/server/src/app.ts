// The events API: sign-in with one-time links, append and read events, and a Server-Sent Events
// stream that keeps every open device in step.
import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  activeMs,
  addMark,
  codeBlocks,
  currentRun,
  EventError,
  makeEvent,
  marksOf,
  PhotoCard,
  reachesPrerequisite,
  resolveUnit,
  runLeft,
  uuidv7,
  type Depth,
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
import { FileError, type Files } from "./files.js";
import { FrontierStore, type Frontier } from "./frontiers.js";
import { FastJudge, PROMPT_POLICY_VERSION, type ClarifyHelpLevel, type JudgeStreamCallbacks } from "./judge.js";
import {
  normalizeAttemptState,
  renderExercisePrompt,
  summarizeExerciseCrux,
  synthesizeLegacyExerciseV2,
  type AttemptState,
  type ExerciseV2,
  type ServerTurnDecision,
} from "./learning/exercise-contract.js";
import { MyelinToolRegistry } from "./agent/registry.js";
import { createExternalMcpAuthenticator } from "./mcp/auth.js";
import { handleMcpWebRequest } from "./mcp/server.js";
import { formatServerTiming, PerfLog, type PerfOp, type PerfRecord } from "./perf.js";
import { RegistryError, type Device, type Registry, type User } from "./registry.js";
import {
  computeCalibratedIntervals,
  decideMcqRole,
  hasPendingMcqProductionCheck,
  pickDrillDepth,
  pickRepModality,
  pickSynthesisCluster,
  RwkvInstantEngine,
  unitExposureStats,
  type RepModality,
  type RwkvUnitScore,
} from "./rwkv.js";
import type { Sandbox } from "./sandbox.js";
import {
  ConflictError,
  StaleError,
  type AgentMemoryRecord,
  type Appended,
  type BriefingRecord,
  type DreamLogRecord,
  type DrillAttemptRecord,
  type ExplorationRecord,
  type StoredAttemptTurn,
  type StoredDrillExercise,
  type StoredMcqAttempt,
  type StoredMcqChoice,
} from "./store.js";
import type { Stores } from "./stores.js";
import { KeyRejected, type ModelKeys } from "./tutor/keys.js";
import type { Draft, Tutors } from "./tutor/tutor.js";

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

/**
 * Compact `<1ms` Situational Context Packet injected once at Turn 1 of every unified attempt session
 * (and into prompt generation / MCQ clarify). Gives the model the full longitudinal, provenance,
 * sitting-trajectory, and conceptual-neighborhood picture without redundant prompt lectures.
 */
export function buildSituationalContextPacket(args: {
  state: State;
  store: ReturnType<Stores["get"]>;
  unit: Unit;
  now: number;
  depth: Depth;
  prompt: string;
  expectedCrux?: string | null | undefined;
  starter?: string | null | undefined;
  modality?: string | undefined;
  firstContact?: boolean | undefined;
  bundledUnits?: string[] | undefined;
  restsOn?: string[] | undefined;
  activeHabits?: string[] | undefined;
  learnerMemory?: string | null | undefined;
  excludeAttemptId?: string | null | undefined;
  includeReferenceTarget?: boolean | undefined;
}): string {
  const { state, store, unit, now } = args;
  const sections: string[] = [];

  const mem = (args.learnerMemory ?? "").trim();
  const stateHabits = Object.values(state.units)
    .filter((u) => u.status === "active" && u.observe_only)
    .slice(0, 5)
    .map((h) => `[habit:${h.id}] ${h.text}`);
  const habits =
    stateHabits.length > 0
      ? stateHabits
      : (args.activeHabits ?? []).filter(Boolean).slice(0, 5);
  if (mem || habits.length > 0) {
    const profileLines: string[] = [];
    if (mem) profileLines.push(mem.length > 1400 ? `${mem.slice(0, 1400).trimEnd()}…` : mem);
    if (habits.length > 0) profileLines.push(`Active thinking moves: ${habits.join("; ")}`);
    sections.push(`<learner_profile>\n${profileLines.join("\n")}\n</learner_profile>`);
  }

  const exLines = [`Prompt: ${args.prompt}`];
  if (args.starter?.trim()) {
    exLines.push(`Starter code:\n\`\`\`\n${args.starter.trim().slice(0, 800)}\n\`\`\``);
  }
  sections.push(
    `<active_exercise kind="${unit.kind}" depth="${args.depth}"${args.modality ? ` modality="${args.modality}"` : ""} first_contact="${args.firstContact ? "yes" : "no"}">\n${exLines.join("\n")}\n</active_exercise>`,
  );

  if (args.includeReferenceTarget !== false) {
    const refLines: string[] = [`Target unit (unit:${unit.id}): ${unit.text}`];
    if (args.expectedCrux?.trim()) {
      refLines.push(`Expected crux (grade strictly against this): ${args.expectedCrux.trim()}`);
    }
    if (args.bundledUnits?.length) {
      refLines.push(`Also covered in this synthesis rep: ${args.bundledUnits.join(" | ")}`);
    }
    if (args.restsOn?.length) {
      refLines.push(`Rests on: ${args.restsOn.join("; ")}`);
    }

    // Target unit longitudinal dossier (probes + past attempts + origin exploration)
    const probes = unit.evidence
      .map((id) => state.evidence[id])
      .filter((ev): ev is NonNullable<typeof ev> => Boolean(ev && ev.source === "probe" && ev.slot !== "in_context"))
      .sort((a, b) => a.at - b.at || a.seq - b.seq);
    if (probes.length > 0) {
      const recentProbes = probes.slice(-4).map((p) => {
        const age = fmtShortAge(now - p.at);
        const mod = p.modality === "mcq" ? "mcq" : p.depth;
        const assists = p.hints ? `, ${p.hints}a` : "";
        return `${age} ${mod}→${p.grade ?? "?"}${assists}`;
      });
      refLines.push(`Prior probes on this unit (${probes.length} total): ${recentProbes.join(" | ")}`);
    }

    const pastAttempts = store
      .listUnitAttempts(unit.id, 4)
      .filter((a) => a.attempt_id !== args.excludeAttemptId && (a.first_attempt.trim() || a.turns.length > 0 || (a.post_turns?.length ?? 0) > 0))
      .slice(0, 2);
    if (pastAttempts.length > 0) {
      const attLines = pastAttempts.map((a) => {
        const age = fmtShortAge(now - a.updated_at);
        const snippet = (a.first_attempt || a.turns[0]?.user || "").replace(/\s+/g, " ").trim().slice(0, 140);
        const lastCoach = a.turns.filter((t) => !t.failed && t.coach.trim()).at(-1)?.coach.replace(/\s+/g, " ").trim().slice(0, 140);
        const lastPost = (a.post_turns ?? []).filter((t) => !t.failed && t.user.trim()).at(-1);
        const postSnippet = lastPost
          ? ` | post-rep="${lastPost.user.replace(/\s+/g, " ").trim().slice(0, 120)}"`
          : "";
        return `  - [attempt:${a.attempt_id}] ${age} (${a.grade ?? a.status}, ${a.assistance_count} assists): learner="${snippet}"${lastCoach ? ` → coach="${lastCoach}"` : ""}${postSnippet}`;
      });
      refLines.push(`Recent attempts on this unit:\n${attLines.join("\n")}`);
    }

    const origin = store.findUnitOriginExploration(unit.id);
    if (origin) {
      const age = fmtShortAge(now - origin.created_at);
      const excerpt = [origin.user_excerpt, origin.last_user_excerpt].filter(Boolean).join(" … ").slice(0, 280);
      refLines.push(`Source exploration "${origin.title}" [exploration:${origin.exploration_id}] (${age}, ${origin.turns_count} turns)${excerpt ? `: ${excerpt}` : ""}`);
    }

    sections.push(`<reference_target hidden_from_learner="true">\n${refLines.join("\n")}\n</reference_target>`);
  }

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
  /** The tutor. Without it the thread is the learner's alone. */
  tutors?: Tutors | undefined;
  /** Runs the code on pages. Without it Run page is refused. */
  sandbox?: Sandbox | undefined;
  /** Whose model key each tutor uses. With it a friend is asked for their own key. */
  keys?: ModelKeys | undefined;
  /** Where photos are kept. Without it a photo is refused. */
  files?: Files | undefined;
  /** Local RWKV-Instant memory engine (sm72e25). Falls back to FSRS when absent. */
  rwkv?: RwkvInstantEngine | null | undefined;
  /** Fast System 1 (Jev) -> System 2 (LLM) cascade judge for live micro-production reps. */
  judge?: FastJudge | undefined;
  /** Optional passive latency log (`perf.jsonl`). */
  perf?: PerfLog | undefined;
  /** Optional data directory for persisting chapter/source frontiers. */
  dataDir?: string | undefined;
  /** Optional canonical MyelinToolRegistry (shared by internal loopback MCP and external /mcp). */
  toolRegistry?: MyelinToolRegistry | undefined;
}

/** The device recorded on a page.ran event: the server ran the code. */
export const SANDBOX_DEVICE = "server:sandbox";
/** The device recorded on fast drill probes and learner-created units. */
export const DRILL_DEVICE = "server:drill";

type Session = { user: User; device: Device };
type Env = { Variables: { session: Session } };

/** Event types a device may append. Everything else is written by the server's tutor. */
export function clientMayWrite(e: { type?: unknown; payload?: unknown }): boolean {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  switch (e.type) {
    case "message.added":
      return p.author === "learner";
    case "unit.reworded":
      return p.by === "learner";
    case "page.created":
      // Only the tutor opens a page for a probe.
      return p.probe === undefined || p.probe === null;
    case "page.edited":
    case "activity.signal":
      return true;
    default:
      return false;
  }
}

/** Why a learner's message names a photo the server cannot show, or null if every photo is kept. */
export function missingPhoto(e: { type?: unknown; payload?: unknown }, kept: (id: string, mime: PhotoCard["mime"]) => boolean): string | null {
  if (e.type !== "message.added") return null;
  const cards = (e.payload as { cards?: unknown } | null)?.cards;
  if (!Array.isArray(cards)) return null;
  for (const card of cards) {
    if ((card as { kind?: unknown } | null)?.kind !== "photo") continue;
    const p = PhotoCard.safeParse(card);
    // A malformed card is refused by the event schema with its own reason.
    if (p.success && !kept(p.data.file, p.data.mime)) return "send the photo before the message that shows it";
  }
  return null;
}

const isHttps = (c: Context) => (c.req.header("x-forwarded-proto") ?? new URL(c.req.url).protocol.replace(":", "")) === "https";

export function createApp({ registry, stores, webRoot, tutors, sandbox, keys, files, rwkv, judge = new FastJudge(), perf, dataDir, toolRegistry }: AppOptions): Hono<Env> {
  const app = new Hono<Env>();
  const mcpRegistry = toolRegistry ?? new MyelinToolRegistry(stores, rwkv);
  const externalMcpAuth = createExternalMcpAuthenticator(registry);
  const perfLog = perf ?? (dataDir ? new PerfLog(join(dataDir, "perf.jsonl")) : undefined);
  const frontiers = new FrontierStore(dataDir ? join(dataDir, "frontiers.json") : undefined);
  const dreamingUsers = new Set<string>();
  const idleDreamTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const AUTO_DREAM_IDLE_MS = 10 * 60_000;
  const AUTO_DREAM_MIN_EVENTS = 3;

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

    const pendingCount = countMeaningfulEventsSince(store, fromSeq);
    const dreamCheckpoint = store.getConsumerCheckpoint("dream") ?? 0;
    const dreamWatermark = store.latestLearningChangeSeq();
    const pendingChanges = store
      .listLearningChanges(dreamCheckpoint, 500)
      .filter((ch) => ch.reason !== "memory.dream" && ch.reason !== "attempt.abandoned");
    const postRepChangeCount = pendingChanges.filter((ch) => ch.reason === "attempt.post_turn").length;
    const meaningfulChangeCount = pendingChanges.filter(
      (ch) =>
        ch.reason === "attempt.post_turn" ||
        ch.reason === "exploration.saved" ||
        ch.reason === "unit.probed" ||
        ch.reason === "unit.found" ||
        ch.reason === "unit.reworded" ||
        ch.reason === "unit.observed" ||
        ch.reason === "memory.learner",
    ).length;
    const recentExplorations = store
      .listExplorations(true)
      .filter((e) => (opts.force ? true : e.updated_at > sinceAt))
      .slice(0, 6);
    if (
      !opts.force &&
      pendingCount < AUTO_DREAM_MIN_EVENTS &&
      meaningfulChangeCount < AUTO_DREAM_MIN_EVENTS &&
      postRepChangeCount < 2 &&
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
          updated_by: "dream",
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

      const masteredUnits = activeUnits
        .map((u) => ({ u, s: scores.get(u.id) }))
        .filter(({ s }) => (s?.reviews ?? 0) >= 2 && (s?.p_imm ?? 0) >= 0.88)
        .sort((a, b) => (b.s?.p_imm ?? 0) - (a.s?.p_imm ?? 0))
        .slice(0, 25)
        .map(({ u, s }) => ({ text: u.text, topic: u.topic, p_imm: s?.p_imm ?? 0, reviews: s?.reviews ?? 0 }));

      const shakyUnits = activeUnits
        .map((u) => ({ u, s: scores.get(u.id) }))
        .filter(({ s }) => (s?.reviews ?? 0) > 0 && (s?.p_imm ?? 0) < 0.78)
        .sort((a, b) => (a.s?.p_imm ?? 0) - (b.s?.p_imm ?? 0))
        .slice(0, 20)
        .map(({ u, s }) => ({ text: u.text, topic: u.topic, p_imm: s?.p_imm ?? 0, reviews: s?.reviews ?? 0 }));

      const attempts = store.listRecentAttempts(opts.force ? 0 : sinceAt, 12).map((a) => ({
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

      const allUnitsCatalog = activeUnits.slice(0, 80).map((u) => {
        const s = scores.get(u.id);
        return {
          id: u.id,
          text: u.text,
          kind: u.kind,
          topic: u.topic,
          rests_on: u.rests_on,
          p_imm: s?.p_imm ?? 0,
          reviews: s?.reviews ?? 0,
        };
      });

      const dreamed = await judge.dream({
        currentMemory: existing?.content ?? "",
        updatedBy: existing?.updated_by ?? "dream",
        masteredUnits,
        shakyUnits,
        allUnits: allUnitsCatalog,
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

      // Conservative offline Map Compaction: apply validated merges, baseline retires, and missing DAG links.
      let mergedCount = 0;
      let retiredCount = 0;
      let linkedCount = 0;
      let evOffset = 1;
      const compactedIds = new Set<string>();

      for (const m of dreamed.merges ?? []) {
        const liveState = store.state;
        const keeper = resolveUnit(liveState, m.keep_id);
        if (!keeper || keeper.status !== "active" || keeper.observe_only || compactedIds.has(keeper.id)) continue;
        const validMerged = m.merge_ids
          .map((id) => resolveUnit(liveState, id))
          .filter((u): u is Unit => Boolean(u && u.status === "active" && !u.observe_only && u.id !== keeper.id && !compactedIds.has(u.id)))
          .map((u) => u.id);
        if (validMerged.length === 0) continue;
        const ev = makeEvent(
          "unit.merged",
          { unit_id: keeper.id, merged: validMerged, text: m.text?.trim() || null },
          { id: uuidv7(now + evOffset++), device_id: DRILL_DEVICE, ts: now + evOffset },
        );
        store.append([ev]);
        for (const id of validMerged) compactedIds.add(id);
        mergedCount += validMerged.length;
      }

      for (const rid of dreamed.retire_ids ?? []) {
        const liveState = store.state;
        const target = resolveUnit(liveState, rid);
        const s = target ? scores.get(target.id) : undefined;
        if (!target || target.status !== "active" || target.observe_only || compactedIds.has(target.id)) continue;
        // Safety rail: only auto-retire genuinely mastered baseline units.
        if ((s?.reviews ?? 0) < 3 || (s?.p_imm ?? 0) < 0.9) continue;
        const ev = makeEvent(
          "unit.retired",
          { unit_id: target.id, reason: "Retired by Dream compaction (mastered baseline)" },
          { id: uuidv7(now + evOffset++), device_id: DRILL_DEVICE, ts: now + evOffset },
        );
        store.append([ev]);
        compactedIds.add(target.id);
        retiredCount++;
      }

      const reaches = (st: State, fromId: string, targetId: string, seen = new Set<string>()): boolean => {
        if (fromId === targetId) return true;
        if (seen.has(fromId)) return false;
        seen.add(fromId);
        const cur = st.units[fromId];
        if (!cur) return false;
        return cur.rests_on.some((pid) => reaches(st, pid, targetId, seen));
      };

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
          if (reaches(liveState, p.id, target.id)) continue; // prevent DAG cycles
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

      const compactNotes: string[] = [];
      if (mergedCount > 0) compactNotes.push(`merged ${mergedCount} duplicate${mergedCount === 1 ? "" : "s"}`);
      if (retiredCount > 0) compactNotes.push(`retired ${retiredCount} mastered`);
      if (linkedCount > 0) compactNotes.push(`linked ${linkedCount} prereq${linkedCount === 1 ? "" : "s"}`);
      const finalSummary =
        compactNotes.length > 0 ? `${dreamed.summary} (Compaction: ${compactNotes.join(", ")}.)` : dreamed.summary;

      const updated: AgentMemoryRecord = {
        key: "learner",
        content: dreamed.memory,
        last_dream_seq: store.head,
        last_dream_at: now,
        dream_count: (existing?.dream_count ?? 0) + 1,
        updated_at: now,
        updated_by: "dream",
      };
      const log: DreamLogRecord = {
        id: uuidv7(now),
        from_seq: fromSeq,
        to_seq: store.head,
        summary: finalSummary,
        promoted: dreamed.promoted,
        graduated: dreamed.graduated,
        created_at: now,
      };
      store.runInTransaction(() => {
        store.saveAgentMemory(updated);
        store.addDreamLog(log);
        store.setConsumerCheckpoint("dream", dreamWatermark, now);
      });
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
  // The provider whose key the learner must paste before the tutor answers, or null.
  const needsKey = (userId: string) => (tutors && keys ? keys.needed(userId) : null);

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
      return c.json({ user: { id: user.id, name: user.name }, device_id: device.id, needs_key: needsKey(user.id) });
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
    return c.json({ user: { id: user.id, name: user.name }, device_id: device.id, head: store.head, needs_key: needsKey(user.id) });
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

  // A friend's own model key, pasted once. It is checked with the provider, kept on the server and
  // never sent back.
  app.post("/api/key", async (c) => {
    const { user } = c.get("session");
    if (!tutors || !keys) return c.json({ error: "this server has no tutor" }, 404);
    const body = (await c.req.json().catch(() => null)) as { key?: unknown } | null;
    if (typeof body?.key !== "string") return c.json({ error: "send {key: \"...\"}" }, 400);
    try {
      await keys.set(user.id, body.key);
    } catch (e) {
      if (e instanceof KeyRejected) return c.json({ error: e.message }, 400);
      throw e;
    }
    tutors.get(user.id).opened();
    return c.json({ needs_key: null });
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
      const missing = missingPhoto(e as { type?: unknown; payload?: unknown }, (id, mime) => files?.has(user.id, id, mime) ?? false);
      if (missing) return c.json({ error: `event ${i}: ${missing}` }, 400);
    }
    try {
      return c.json({ results: stores.get(user.id).append(events) });
    } catch (e) {
      if (e instanceof ConflictError) return c.json({ error: e.message }, 409);
      if (e instanceof StaleError) return c.json({ error: e.message, stale: true }, 409);
      if (e instanceof EventError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  // A photo of the learner's work. It is kept first, then named by hash in the message that sends it.
  app.post("/api/files", async (c) => {
    if (!files) return c.json({ error: "Photos are not kept on this server." }, 501);
    const { user } = c.get("session");
    const body = (await c.req.json().catch(() => null)) as { mime?: unknown; data?: unknown } | null;
    if (typeof body?.mime !== "string" || typeof body.data !== "string") return c.json({ error: 'send {mime: "image/jpeg", data: "<base64>"}' }, 400);
    try {
      return c.json(files.put(user.id, Buffer.from(body.data, "base64"), body.mime));
    } catch (e) {
      if (e instanceof FileError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  // Only the learner who sent a file can fetch it. Its bytes never change, so it is cached for good.
  app.get("/api/files/:id", (c) => {
    const { user } = c.get("session");
    const f = files?.get(user.id, c.req.param("id"));
    if (!f) return c.json({ error: "no such file" }, 404);
    return c.body(new Uint8Array(f.bytes), 200, {
      "content-type": f.mime,
      "cache-control": "private, max-age=31536000, immutable",
      "content-security-policy": "default-src 'none'",
      "x-content-type-options": "nosniff",
    });
  });

  // Run page: every code block on the page as it is now, top to bottom, in a fresh interpreter. The
  // result is a page.ran event, so every open device shows the output.
  const running = new Map<string, Promise<{ seq: number }>>();
  app.post("/api/pages/:id/run", async (c) => {
    if (!sandbox) return c.json({ error: "Code does not run on this server." }, 501);
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const page = store.state.pages[c.req.param("id")];
    if (!page) return c.json({ error: "no such page" }, 404);
    const key = `${user.id}:${page.id}`;
    // Pressing Run page again while a run is in flight waits for that run.
    let run = running.get(key);
    if (!run) {
      const rev = page.rev;
      const blocks = codeBlocks(page);
      run = sandbox
        .run(blocks)
        .then((r) => {
          const ts = Date.now();
          const e = makeEvent("page.ran", { page_id: page.id, rev, blocks: r.blocks, timed_out: r.timed_out, duration_ms: r.duration_ms }, { id: uuidv7(ts), device_id: SANDBOX_DEVICE, ts });
          return { seq: store.append([e])[0]!.seq };
        })
        .finally(() => running.delete(key));
      running.set(key, run);
    }
    return c.json(await run);
  });

  // Every event after `after` (or Last-Event-ID), then each new one as it is appended.
  // The SSE id is the event's seq, so a reconnecting EventSource resumes where it stopped.
  app.get("/api/stream", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    const after = Math.max(0, Number(c.req.header("last-event-id") ?? c.req.query("after") ?? 0) || 0);
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    const tutor = tutors?.get(user.id);
    return streamSSE(c, async (stream) => {
      // Stored events, and the tutor's reply while it is being written. A draft is never stored;
      // the finished reply arrives as an ordinary message.added with the draft's id.
      type Item = { kind: "event"; e: Appended } | { kind: "draft"; d: Draft };
      const queue: Item[] = [];
      let wake: (() => void) | null = null;
      const nudge = () => {
        wake?.();
        wake = null;
      };
      // Subscribe and read the backlog in the same tick, so nothing appended in between is missed.
      store.catchUp();
      const unsubscribe = store.subscribe((fresh) => {
        for (const e of fresh) queue.push({ kind: "event", e });
        nudge();
      });
      let undraft = () => {};
      stream.onAbort(() => {
        unsubscribe();
        undraft();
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
      if (tutor && !stream.aborted) {
        const pushDraft = (d: Draft) => {
          // A slow reader gets the latest text, not every delta.
          const prev = queue.at(-1);
          if (prev?.kind === "draft" && prev.d.id === d.id && !prev.d.done) queue[queue.length - 1] = { kind: "draft", d };
          else queue.push({ kind: "draft", d });
          nudge();
        };
        undraft = tutor.onDraft(pushDraft);
        if (tutor.draft) pushDraft({ ...tutor.draft });
        // The tutor's first words wait for the learner's key; passive v2 clock connections never auto-greet.
        if (!needsKey(user.id) && c.req.query("passive") !== "1") tutor.opened();
      }
      try {
        while (!stream.aborted) {
          while (queue.length > 0 && !stream.aborted) {
            const item = queue.shift()!;
            if (item.kind === "draft") {
              await stream.writeSSE({ event: "tutor", data: JSON.stringify(item.d) });
              continue;
            }
            const e = item.e;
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
        undraft();
      }
    });
  });

  // --- Fast Micro-Production Drill (RWKV-Instant + Jev System 1 -> System 2 cascade) & Map ---

  function scoreAll(
    state: State,
    scheduler: { name: string; recall(m: Unit["memory"], at: number): number },
    now: number,
    dueOverrides?: ReadonlyMap<string, { due_at: number; created_at: number }>,
  ): { scheduler: string; scores: Map<string, RwkvUnitScore> } {
    const calibrated = computeCalibratedIntervals(state, now, dueOverrides);
    if (rwkv) {
      const rwkvScores = rwkv.scoreUnits(state, now);
      for (const [id, s] of rwkvScores) {
        const cal = calibrated.get(id);
        if (cal) {
          // Keep RWKV's fine-grained p_imm for within-due priority ordering, while using
          // calibrated FSRS-6 (R=0.85, Build-gear-aware, >=4h floor) for due/next_in_ms spacing.
          // When implicit DAG credit or standalone MCQ refreshed a unit more recently than its last
          // direct production probe, reconcile p_imm with calibrated FSRS recall so refreshed
          // foundations don't trigger phantom `shaky` badges or false `hasWeakPrereq` blocks.
          if (cal.refreshed_via_implicit_or_mcq && cal.next_in_ms > 0) {
            s.p_imm = Math.max(s.p_imm, cal.fsrs_recall);
          }
          s.next_in_ms = cal.next_in_ms;
          s.reviews = cal.reviews;
          s.scheduled_interval_ms = cal.scheduled_interval_ms;
          s.schedule_kind = cal.schedule_kind;
        }
      }
      return { scheduler: `${rwkv.name}+fsrs85`, scores: rwkvScores };
    }
    const scores = new Map<string, RwkvUnitScore>();
    for (const u of Object.values(state.units)) {
      if (u.status === "split" || u.status === "merged" || u.observe_only) continue;
      const cal = calibrated.get(u.id);
      const p = cal && cal.reviews > 0 ? cal.fsrs_recall : u.memory_reviews > 0 ? scheduler.recall(u.memory, now) : 0;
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
      .filter((ev) => ev?.source === "probe" && ev.modality !== "mcq" && ev.grade !== null && ev.grade !== "again" && ev.latency_ms !== null)
      .map((ev) => ev!.latency_ms!);
    if (times.length === 0) return { prev_ms: null, first_ms: null };
    return { first_ms: times[0]!, prev_ms: times.at(-1)! };
  }

  function activeHabits(state: State): Unit[] {
    return Object.values(state.units).filter((u) => u.status === "active" && u.observe_only);
  }

  /**
   * DAG-aware ranker layered on top of RWKV-Instant recall probabilities:
   * - Unblocked foundations always sort before compound units with weak prerequisites.
   * - Among unblocked due units with review history, adds a FIRe-style compression tie-breaker
   *   favoring units whose clean pass refreshes currently-due `rests_on` ancestors.
   */
  function rankDrillCandidates(candidates: Unit[], state: State, scores: Map<string, RwkvUnitScore>): Unit[] {
    const isWeak = (u: Unit): boolean => {
      const s = scores.get(u.id);
      return !s || s.reviews === 0 || s.p_imm < 0.85;
    };
    const isDueUnit = (u: Unit): boolean => {
      const s = scores.get(u.id);
      if (!s) return true;
      return s.reviews === 0 || (s.next_in_ms !== null ? s.next_in_ms <= 0 : s.p_imm < 0.85);
    };
    const hasWeakPrereq = (u: Unit, seen = new Set<string>()): boolean => {
      if (seen.has(u.id)) return false;
      seen.add(u.id);
      for (const pid of u.rests_on) {
        const p = state.units[pid];
        if (!p || p.status !== "active" || p.observe_only) continue;
        if (isWeak(p) || hasWeakPrereq(p, seen)) return true;
      }
      return false;
    };
    const dueAncestorCredit = (u: Unit): number => {
      let count = 0;
      for (const pid of u.rests_on) {
        const p = state.units[pid];
        if (!p || p.status !== "active" || p.observe_only) continue;
        const ps = scores.get(p.id);
        if (ps && ps.reviews > 0 && isDueUnit(p)) count++;
      }
      return count;
    };
    const blocked = new Map<string, number>();
    const compression = new Map<string, number>();
    for (const u of candidates) {
      const isBlocked = hasWeakPrereq(u) ? 1 : 0;
      blocked.set(u.id, isBlocked);
      compression.set(u.id, isBlocked === 0 ? dueAncestorCredit(u) : 0);
    }
    return [...candidates].sort((a, b) => {
      const ba = blocked.get(a.id) ?? 0;
      const bb = blocked.get(b.id) ?? 0;
      if (ba !== bb) return ba - bb;
      // Slightly prefer units that compress due ancestors when recall urgency is comparable (within 0.08).
      const sa = scores.get(a.id)?.p_imm ?? 0;
      const sb = scores.get(b.id)?.p_imm ?? 0;
      const ca = compression.get(a.id) ?? 0;
      const cb = compression.get(b.id) ?? 0;
      const effA = sa - Math.min(2, ca) * 0.04;
      const effB = sb - Math.min(2, cb) * 0.04;
      if (effA !== effB) return effA - effB;
      return a.found_at - b.found_at;
    });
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

  function autoAddPrereqs(
    store: ReturnType<Stores["get"]>,
    targetUnit: Unit,
    prereqs: { text: string; kind: string; observe_only: boolean }[] | undefined,
    now: number,
  ): { unit_id: string; text: string; kind: string; observe_only: boolean }[] {
    if (!prereqs || prereqs.length === 0) return [];
    const state = store.state;
    const byNorm = new Map<string, Unit>();
    const activeTexts: string[] = [];
    for (const u of Object.values(state.units)) {
      if (u.status === "active") {
        byNorm.set(normUnitText(u.text), u);
        activeTexts.push(u.text);
      }
    }
    const added: { unit_id: string; text: string; kind: string; observe_only: boolean }[] = [];
    const nextRestsOn = new Set(targetUnit.rests_on);
    let linkedChanged = false;
    for (const [idx, p] of prereqs.entries()) {
      const key = normUnitText(p.text);
      if (!key || key === normUnitText(targetUnit.text)) continue;
      const existing = byNorm.get(key);
      if (existing) {
        if (existing.id !== targetUnit.id && !existing.observe_only && !nextRestsOn.has(existing.id)) {
          nextRestsOn.add(existing.id);
          linkedChanged = true;
        }
        continue;
      }
      if (isNearDuplicate(p.text, activeTexts)) continue;
      const unit_id = uuidv7(now + 10 + idx);
      const ev = makeEvent(
        "unit.found",
        {
          unit_id,
          text: p.text,
          kind: p.kind || "definition",
          topic: targetUnit.topic,
          rests_on: [],
          origin: "need",
          told: false,
          observe_only: false,
          message_id: null,
        },
        { id: uuidv7(now + 10 + idx), device_id: DRILL_DEVICE, ts: now + 10 + idx },
      );
      store.append([ev]);
      const created = store.state.units[unit_id];
      if (created) byNorm.set(key, created);
      activeTexts.push(p.text);
      nextRestsOn.add(unit_id);
      linkedChanged = true;
      added.push({ unit_id, text: p.text, kind: p.kind || "definition", observe_only: false });
    }
    if (linkedChanged) {
      store.append([
        makeEvent(
          "unit.linked",
          { unit_id: targetUnit.id, rests_on: [...nextRestsOn] },
          { id: uuidv7(now + 20), device_id: DRILL_DEVICE, ts: now + 20 },
        ),
      ]);
    }
    if (added.length > 0) {
      judge.warmPrompts(added.map((u) => ({ unit: { id: u.unit_id, text: u.text, kind: u.kind }, restsOn: [], depth: "recall" as Depth })));
    }
    return added;
  }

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
        const existingUnits = Object.values(state.units)
          .filter((u) => u.status === "active" && !u.observe_only)
          .map((u) => u.text);
        const alreadyCrystallized = [
          ...(exp.crystallized_units ?? [])
            .filter((u) => state.units[u.unit_id]?.status === "active")
            .map((u) => u.text),
          ...exp.turns.flatMap((t) => (t.added ?? []).map((u) => u.text)),
        ];
        const habits = activeHabits(state).map((h) => h.text);
        const existingUnitsWithIds = Object.values(state.units)
          .filter((u) => u.status === "active" && !u.observe_only)
          .sort((a, b) => b.found_at - a.found_at)
          .slice(0, 60)
          .map((u) => ({ id: u.id, text: u.text }));
        const meta = await judge.crystallizeExploration({
          title: exp.title,
          turns: exp.turns.map((t) => ({ user: t.user, coach: t.coach })),
          existingUnits,
          existingUnitsWithIds,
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
        const warmQueue: { unit: { id: string; text: string; kind: string; topic: string }; restsOn: string[]; depth: Depth }[] = [];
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
              unit: { id: unit_id, text: u.text, kind: u.kind, topic: unitTopic },
              restsOn: validRestsOn.map((pid) => store.state.units[pid]?.text ?? pid),
              depth: validRestsOn.length > 0 ? "rebuild" : "recall",
            });
          }
        }
        if (warmQueue.length > 0) {
          judge.warmPrompts(warmQueue);
        }
        const updated = store.updateExplorationCrystallization(
          explorationId,
          totalTurnsSnapshot,
          added_units,
          null,
          now,
        );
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

    if (c.req.query("stream") !== "1") {
      return work(undefined, capturePerf, c.req.raw.signal).then(
        (res) => {
          const rec = finalizePerf(true, false);
          if (rec) c.header("Server-Timing", formatServerTiming(rec));
          return c.json(res);
        },
        (err) => {
          const aborted = Boolean(c.req.raw.signal?.aborted) || (err instanceof Error && err.name === "AbortError");
          finalizePerf(false, aborted, err instanceof Error ? err.message : String(err));
          throw err;
        },
      );
    }
    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      const triggerAbort = () => {
        if (abortedAtMs === undefined) abortedAtMs = Math.max(0, Date.now() - reqStart);
        if (!ac.signal.aborted) ac.abort();
      };
      stream.onAbort(triggerAbort);
      if (c.req.raw.signal) {
        if (c.req.raw.signal.aborted) triggerAbort();
        else c.req.raw.signal.addEventListener("abort", triggerAbort, { once: true });
      }
      let lastSent = "";
      let sendChain: Promise<void> = Promise.resolve();
      const onText = (partial: string) => {
        if (stream.aborted || ac.signal.aborted || !partial || partial === lastSent) return;
        lastSent = partial;
        sendChain = sendChain.then(() =>
          stream.aborted || ac.signal.aborted ? undefined : stream.writeSSE({ event: "delta", data: JSON.stringify({ text: partial }) }),
        );
      };
      const streamEvents: JudgeStreamCallbacks = {
        onStatus: (label) => {
          if (stream.aborted || ac.signal.aborted) return;
          sendChain = sendChain.then(() =>
            stream.aborted || ac.signal.aborted
              ? undefined
              : stream.writeSSE({ event: "status", data: JSON.stringify({ text: label }) }),
          );
        },
        onTextReset: () => {
          if (stream.aborted || ac.signal.aborted) return;
          lastSent = "";
          sendChain = sendChain.then(() =>
            stream.aborted || ac.signal.aborted ? undefined : stream.writeSSE({ event: "text_reset", data: "{}" }),
          );
        },
      };
      try {
        const final = await work(onText, capturePerf, ac.signal, streamEvents);
        await sendChain;
        const wasAborted = stream.aborted || ac.signal.aborted;
        finalizePerf(!wasAborted, wasAborted);
        if (!wasAborted) {
          await stream.writeSSE({ event: "done", data: JSON.stringify(final) });
        }
      } catch (err) {
        await sendChain;
        const wasAborted = stream.aborted || ac.signal.aborted || (err instanceof Error && err.name === "AbortError");
        const msg = err instanceof Error ? err.message : "stream failed";
        finalizePerf(false, wasAborted, msg);
        if (!wasAborted) {
          await stream.writeSSE({
            event: "error",
            data: JSON.stringify({ error: msg }),
          });
        }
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
      const isDue = reviews === 0 || (nextIn !== null ? nextIn <= 0 : pImm < 0.85);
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
        : dueTotal >= 16 || dueShaky >= 8 || estimatedMinutes >= 20
          ? "practice"
          : dueTotal <= 8 && dueShaky <= 2 && dueTotal + dueLaterToday <= 12
            ? "explore"
            : "balanced";

    // Contextual focus: never expose unit.text (which is the answer).
    let focus:
      | {
          kind: "unit";
          unit_id: string;
          topic: string | null;
          depth: Depth;
          p_imm: number | null;
          reviews: number;
          first_latency_ms: number | null;
          last_latency_ms: number | null;
          interval_ms: number | null;
          next_in_ms: number | null;
        }
      | {
          kind: "exploration";
          exploration_id: string;
          title: string;
          turns: number;
          saved_units: number;
          unsaved_turns: number;
          saving: boolean;
        }
      | null = null;

    if (focusUnitId) {
      const u = resolveUnit(state, focusUnitId);
      if (u && u.status === "active") {
        const s = scores.get(u.id);
        const trend = latencyTrend(state, u);
        focus = {
          kind: "unit",
          unit_id: u.id,
          topic: u.topic,
          depth: pickDrillDepth(u, state),
          p_imm: s && s.reviews > 0 ? s.p_imm : null,
          reviews: s?.reviews ?? 0,
          first_latency_ms: trend.first_ms,
          last_latency_ms: trend.prev_ms,
          interval_ms: s?.scheduled_interval_ms ?? null,
          next_in_ms: s?.next_in_ms ?? null,
        };
      }
    } else if (focusExpId) {
      const exp = store.getExploration(focusExpId);
      if (exp) {
        const decorated = decorateExplorationForClient(store, exp);
        const turns = decorated.total_turns ?? decorated.turns.length;
        const savedUnits = decorated.crystallized_units?.length ?? 0;
        const unsavedTurns = Math.max(0, turns - (decorated.crystallized_turn_count ?? 0));
        focus = {
          kind: "exploration",
          exploration_id: decorated.id,
          title: decorated.title,
          turns,
          saved_units: savedUnits,
          unsaved_turns: unsavedTurns,
          saving: inFlightCrystallizations.has(scopeExpKey(user.id, decorated.id)),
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

    let totalDue = 0;
    let earliestFutureMs: number | null = null;
    const dueIds = new Set<string>();
    for (const u of rankedRaw) {
      const s = scores.get(u.id);
      const reviews = s?.reviews ?? 0;
      const nextIn = s?.next_in_ms ?? null;
      const isDue = reviews === 0 || (nextIn !== null ? nextIn <= 0 : (s?.p_imm ?? 0) < 0.85);
      if (isDue) {
        totalDue++;
        dueIds.add(u.id);
      } else if (nextIn !== null && nextIn > 0 && (earliestFutureMs === null || nextIn < earliestFutureMs)) {
        earliestFutureMs = nextIn;
      }
    }
    const candidates = interleaveDueCandidates(rankedRaw, scores, dueIds);

    const page = candidates.slice(0, 100);
    if (includeIds && includeIds.size > 0) {
      const inPage = new Set(page.map((u) => u.id));
      for (const u of candidates) {
        if (includeIds.has(u.id) && !inPage.has(u.id)) {
          page.push(u);
          inPage.add(u.id);
        }
      }
    }

    const buildWarmItem = (u: Unit) => {
      const depth = pickDrillDepth(u, state);
      const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
      const stats = unitExposureStats(state, u.id, depth, now);
      const bundled: Unit[] = [];
      const modality = pickRepModality(u, state, depth, bundled);
      return {
        unit: u,
        restsOn,
        depth,
        variant: stats.depthExposures,
        priorPrompts: stats.priorPrompts,
        delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
        modality,
        bundledUnits: [],
      };
    };

    const items = page.map((u) => {
      const s = scores.get(u.id);
      const pImm = s?.p_imm ?? 0;
      const reviews = s?.reviews ?? 0;
      const nextIn = s?.next_in_ms ?? null;
      const depth = pickDrillDepth(u, state);
      const restsOn = u.rests_on.map((id) => state.units[id]?.text ?? id);
      const stats = unitExposureStats(state, u.id, depth, now);
      const bundled: Unit[] = [];
      const modality = pickRepModality(u, state, depth, bundled);
      const bundledIds: string[] = [];
      return {
        unit_id: u.id,
        text: u.text,
        prompt:
          judge.peekPrompt(u, depth, restsOn, stats.depthExposures, modality, bundledIds) ??
          judge.peekPrompt(u, depth, restsOn, stats.depthExposures),
        kind: u.kind,
        topic: u.topic,
        depth,
        p_imm: pImm,
        reviews,
        next_in_ms: nextIn,
        due: dueIds.has(u.id),
      };
    });
    // Warm the locked sitting cards FIRST in exact sitting order, then remaining due cards,
    // using the exact modality + synthesis bundle cache key that /api/drill/next will request.
    const candById = new Map(candidates.map((u) => [u.id, u]));
    const warmOrdered: Unit[] = [];
    const warmSeen = new Set<string>();
    for (const id of includeList) {
      const u = candById.get(id);
      if (u && dueIds.has(u.id) && !warmSeen.has(u.id)) {
        warmOrdered.push(u);
        warmSeen.add(u.id);
      }
    }
    for (const u of candidates) {
      if (warmOrdered.length >= 12) break;
      if (dueIds.has(u.id) && !warmSeen.has(u.id)) {
        warmOrdered.push(u);
        warmSeen.add(u.id);
      }
    }
    if (warmOrdered.length === 0) {
      for (const u of candidates.slice(0, 6)) warmOrdered.push(u);
    }
    judge.warmPrompts(warmOrdered.slice(0, 12).map(buildWarmItem));
    // Prewarm up to 2 verified standalone MCQs for due conceptual units so 1-tap MCQs open immediately.
    const mcqWarmItems = warmOrdered
      .filter((u) => {
        const s = scores.get(u.id);
        const isDue = (s?.reviews ?? 0) === 0 || (s?.next_in_ms != null ? s.next_in_ms <= 0 : (s?.p_imm ?? 0) < 0.85);
        if (!isDue) return false;
        const d = pickDrillDepth(u, state);
        const m = pickRepModality(u, state, d, []);
        return decideMcqRole(u, state, d, m, { sittingSize: 8, standaloneUsed: 0, preliminaryUsed: 1, now }).role === "standalone";
      })
      .slice(0, 2)
      .map((u) => {
        const d = pickDrillDepth(u, state);
        const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
        const st = unitExposureStats(state, u.id, d, now);
        return { unit: u, restsOn: ro, variant: st.depthExposures, priorPrompts: st.priorPrompts, role: "standalone" as const };
      });
    if (mcqWarmItems.length > 0) judge.warmMcqs(mcqWarmItems);
    return c.json({
      scheduler,
      total_units: candidates.length,
      total_due: totalDue,
      earliest_next_in_ms: totalDue === 0 ? earliestFutureMs : null,
      active_ids: candidates.map((u) => u.id),
      active_attempts: store.getActiveAttempts().map((a) => {
        const isStage2 = Boolean(a.mcq?.phase === "production" && a.mcq.production);
        const chosenChoice = a.mcq?.selected_choice_id
          ? a.mcq.choices.find((ch) => ch.id === a.mcq!.selected_choice_id)
          : undefined;
        return {
          attempt_id: a.attempt_id,
          unit_id: a.unit_id,
          depth: a.depth,
          prompt: a.prompt,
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
                    choices: a.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
                  },
                }
              : {}),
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

  app.post("/api/drill/explore", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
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
    } | null;
    const initial = (body?.initial ?? "").trim();
    const sketch = typeof body?.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    if (!initial && !sketch) return c.json({ error: "write something or sketch first" }, 400);
    const state = store.state;
    const existingUnits = Object.values(state.units)
      .filter((u) => u.status === "active" && !u.observe_only)
      .map((u) => u.text);
    const habits = activeHabits(state).map((h) => h.text);
    const turns = Array.isArray(body?.turns)
      ? body.turns.filter((t): t is { role: "user" | "assistant"; text: string } => (t?.role === "user" || t?.role === "assistant") && typeof t?.text === "string").slice(-20)
      : [];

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
        const repRestsOn = repUnit.rests_on.map((id) => state.units[id]?.text ?? id);
        const postSituational = buildSituationalContextPacket({
          state,
          store,
          unit: repUnit,
          now: preNow,
          depth: repDepth,
          prompt: repPrompt,
          expectedCrux: postAttempt?.exercise?.expected_crux ?? null,
          starter: postAttempt?.exercise?.starter ?? null,
          modality: postAttempt?.exercise?.modality ?? undefined,
          restsOn: repRestsOn,
          activeHabits: habits,
          learnerMemory: learnerMemoryOf(store),
          excludeAttemptId: postAttemptId,
        });
        const storedAttemptTurns = (postAttempt?.turns ?? []).filter((t) => !t.failed);
        const storedPostTurns = (postAttempt?.post_turns ?? []).filter((t) => !t.failed);
        const priorPostSource =
          storedPostTurns.length > 0
            ? storedPostTurns
            : Array.isArray(body?.prior_post_turns)
              ? body.prior_post_turns
              : [];
        const priorLines: string[] = [];
        for (const t of storedAttemptTurns) {
          if (t.user.trim()) priorLines.push(`Learner: ${t.user.trim()}`);
          if (t.coach.trim()) priorLines.push(`Coach: ${t.coach.trim()}`);
        }
        for (const pt of priorPostSource) {
          if (typeof pt?.user === "string" && pt.user.trim()) priorLines.push(`Learner: ${pt.user.trim()}`);
          if (typeof pt?.coach === "string" && pt.coach.trim()) priorLines.push(`Coach: ${pt.coach.trim()}`);
        }
        if (priorLines.length === 0 && turns.length > 0) {
          for (const t of turns) priorLines.push(`${t.role === "user" ? "Learner" : "Coach"}: ${t.text}`);
        }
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
            situationalContext: postSituational,
            priorExchange: priorLines.join("\n"),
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
          },
          onText,
          onPerf,
          signal,
          streamEvents,
        );
      } else {
        res = await judge.explore(
          {
            sessionKey: standaloneExpId ? `explore:${scopeExpKey(user.id, standaloneExpId)}` : undefined,
            agentContext: {
              userId: user.id,
              profile: "explore_coach",
              mode: "EXPLORE",
              resource: { kind: "exploration", id: standaloneExpId ?? "adhoc" },
            },
            decoupleMeta,
            initial,
            sketchDataUrl: sketch,
            turns,
            reply: body?.reply?.trim() || undefined,
            existingUnits,
            activeHabits: habits,
            learnerMemory: learnerMemoryOf(store),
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

      const fixPreview =
        changes.length > 0
          ? {
              changes,
              ...(appliedGrade ? { grade: appliedGrade } : {}),
              ...(effectiveText !== originalUnitText ? { reworded_unit: effectiveText } : {}),
            }
          : undefined;

      store.runInTransaction(() => {
        if (repUnit && willReword && res.rep_fix?.reworded_unit) {
          store.append([
            makeEvent(
              "unit.reworded",
              { unit_id: repUnit.id, text: res.rep_fix.reworded_unit, by: "tutor" },
              { id: uuidv7(fixNow), device_id: DRILL_DEVICE, ts: fixNow },
            ),
          ]);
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
        }
        if (!res.failed && res.prereq_links?.length) {
          appendStagedPrereqLinks(store, res.prereq_links, fixNow);
        }

        // Persist post-rep follow-up durably onto `drill_attempts.post_turns_json` (never touching practice turns or assistance_count).
        if (!isStandaloneExploration && postAttemptId && !res.failed && store.getAttempt(postAttemptId)) {
          const postTurnId = uuidv7(now + 1);
          const updatedAttempt = store.appendAttemptPostTurn(
            postAttemptId,
            {
              id: postTurnId,
              user: userText,
              coach: res.message,
              ...(res.question ? { question: res.question } : {}),
              ...(fixPreview ? { rep_fix_applied: fixPreview } : {}),
            },
            {
              now,
              ...(appliedGrade ? { updatedGrade: appliedGrade } : {}),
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

      if (repUnit && willAdjustGrade) {
        const after = scoreAll(store.state, store.scheduler, fixNow + 3, store.listUnitDueOverrides());
        nextInMs = after.scores.get(repUnit.id)?.next_in_ms ?? null;
      }
      if (repUnit && willImprovePrompt && res.rep_fix?.improved_prompt) {
        const refreshed = store.state.units[repUnit.id] ?? repUnit;
        const restsOn = refreshed.rests_on.map((id) => store.state.units[id]?.text ?? id);
        const nextDepth = pickDrillDepth(refreshed, store.state);
        const stats = unitExposureStats(store.state, repUnit.id, nextDepth, fixNow + 4);
        judge.overrideCachedPrompt(
          { id: repUnit.id, text: effectiveText },
          nextDepth,
          restsOn,
          stats.depthExposures,
          res.rep_fix.improved_prompt,
        );
      }
      if (changes.length > 0) {
        rep_fix_applied = {
          changes,
          ...(appliedGrade ? { grade: appliedGrade } : {}),
          ...(nextInMs !== undefined ? { next_in_ms: nextInMs } : {}),
          ...(effectiveText !== originalUnitText ? { reworded_unit: effectiveText } : {}),
        };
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
            const meta = await judge.extractExploreMeta({
              userText,
              coachMessage: res.message,
              priorTurns: turns,
              existingUnits,
              activeHabits: habits,
              needsTitle: true,
            });
            const sNow = Date.now();
            const liveExp = store.getExploration(expId);
            const finalTitle =
              meta.title && liveExp && liveExp.title === fallbackTitleUsed ? meta.title : liveExp?.title ?? fallbackTitleUsed;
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
        ...(res.question ? { question: res.question } : {}),
        added_units,
        ...(postAttemptId ? { attempt_id: postAttemptId } : {}),
        ...(persistedAttemptRevision !== undefined ? { revision: persistedAttemptRevision } : {}),
        ...(persistedPostTurnId ? { post_turn_id: persistedPostTurnId } : {}),
        ...(exploration ? { exploration: { id: exploration.id, title: exploration.title } } : {}),
        ...(sidecarPending ? { sidecar_pending: true } : {}),
        ...(rep_fix_applied ? { rep_fix_applied } : {}),
        ...(res.failed ? { failed: true } : {}),
      };
    }, "explore");
  });

  app.get("/api/drill/next", async (c) => {
    const t0 = Date.now();
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const state = store.state;
    const now = Date.now();
    const requestedId = c.req.query("unit_id");
    const excludeId = c.req.query("exclude");
    const sittingId = (c.req.query("sitting_id") ?? "").trim() || null;
    const sittingSize = Math.max(0, Number.parseInt(c.req.query("sitting_size") ?? "0", 10) || 0);
    const isCompact = c.req.query("compact") === "1";
    const isManual = c.req.query("manual") === "1";
    const isRetry = c.req.query("retry") === "1";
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
    const dueIds = new Set(
      candidates
        .filter((u) => {
          const s = scores.get(u.id);
          const reviews = s?.reviews ?? 0;
          const nextIn = s?.next_in_ms ?? null;
          return reviews === 0 || (nextIn !== null ? nextIn <= 0 : (s?.p_imm ?? 0) < 0.85);
        })
        .map((u) => u.id),
    );
    const depth = pickDrillDepth(picked, state);
    const restsOn = picked.rests_on.map((id) => state.units[id]?.text ?? id);
    // Default to single-target drills so each rep measures one clear retrieval target.
    const bundledUnits: Unit[] = [];
    const bundledIds: string[] = [];
    const rawModality = pickRepModality(picked, state, depth, bundledUnits);
    // On cold tail retries, always test unaided retrieval instead of re-serving a faded skeleton.
    const modality: RepModality = isRetry && rawModality === "faded_skeleton" ? "direct" : rawModality;
    const stats = unitExposureStats(state, picked.id, depth, now);

    // 1. If this unit already has an active issued MCQ (or Stage 2 gate->production) attempt, restore its exact phase.
    const existingActiveMcq = !isRetry
      ? store.getActiveAttempts().find((a) => a.unit_id === picked!.id && Boolean(a.mcq))
      : undefined;
    if (existingActiveMcq?.mcq) {
      const trend = latencyTrend(state, picked);
      if (existingActiveMcq.mcq.phase === "production" && existingActiveMcq.mcq.production) {
        const prod = existingActiveMcq.mcq.production;
        const chosenChoice = existingActiveMcq.mcq.selected_choice_id
          ? existingActiveMcq.mcq.choices.find((ch) => ch.id === existingActiveMcq.mcq!.selected_choice_id)
          : undefined;
        return c.json({
          scheduler,
          total_units: candidates.length,
          active_habits: habits,
          judge_enabled: judge.enabled,
          rep: {
            attempt_id: existingActiveMcq.attempt_id,
            unit_id: picked.id,
            text: picked.text,
            kind: picked.kind,
            topic: picked.topic,
            depth: prod.depth,
            prompt: prod.prompt,
            modality: prod.modality as RepModality,
            ...(prod.starter ? { starter: prod.starter } : {}),
            gate_summary: {
              prompt: existingActiveMcq.mcq.gate_prompt ?? "",
              chosen_text: chosenChoice?.text ?? "",
              outcome: existingActiveMcq.mcq.outcome ?? "correct",
              assisted: Boolean(existingActiveMcq.mcq.assisted),
              continued_after_miss: Boolean(existingActiveMcq.mcq.gate_continued),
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
          attempt_id: existingActiveMcq.attempt_id,
          unit_id: picked.id,
          text: picked.text,
          kind: picked.kind,
          topic: picked.topic,
          depth: "recall" as Depth,
          prompt: existingActiveMcq.prompt,
          modality: "mcq" as RepModality,
          mcq: {
            role: existingActiveMcq.mcq.role ?? "standalone",
            choices: existingActiveMcq.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
          },
          rests_on: restsOn,
          p_imm: score?.p_imm ?? 0,
          reviews: score?.reviews ?? 0,
          prev_latency_ms: trend.prev_ms,
          first_latency_ms: trend.first_ms,
        },
      });
    }

    // 2. v2 MCQ issuance policy: standalone competitive MCQs + two-stage preliminary triage gates.
    let preloadedProdEntry: Awaited<ReturnType<typeof judge.promptEntryFor>> | null = null;
    const canConsiderMcq =
      !isManual &&
      !isRetry &&
      dueIds.has(picked.id) &&
      bundledUnits.length === 0 &&
      Boolean(sittingId) &&
      !store.hasSittingUnitMcqIssuance(sittingId!, picked.id);

    if (canConsiderMcq && sittingId) {
      const standaloneUsed = store.countMcqIssuances(sittingId, "standalone");
      const preliminaryUsed = store.countMcqIssuances(sittingId, "preliminary");
      const decision = decideMcqRole(picked, state, depth, modality, {
        sittingSize: Math.max(1, sittingSize || 8),
        compact: isCompact,
        standaloneUsed,
        preliminaryUsed,
        now,
      });

      if (decision.role === "standalone" || decision.role === "preliminary") {
        const cachedProdEntry = judge.peekPromptEntry(picked, depth, restsOn, stats.depthExposures, modality, bundledIds);
        const unitHistoryCtx = buildUnitPromptHistoryContext(state, store, picked, now);
        let pairedProduction: { prompt: string; depth: Depth; expectedCrux?: string | undefined } | undefined;
        let skipBlockingMcq = false;

        if (decision.role === "preliminary") {
          if (cachedProdEntry) {
            const peekedPrelim = judge.peekMcqEntry(picked, restsOn, {
              variant: stats.depthExposures,
              role: "preliminary",
              pairedPrompt: cachedProdEntry.prompt,
            });
            preloadedProdEntry = cachedProdEntry;
            if (!peekedPrelim) {
              // Fast path: never stall 25s generating a cold MCQ when a warm production prompt is ready now.
              skipBlockingMcq = true;
              judge.warmMcqs([
                {
                  unit: picked,
                  restsOn,
                  variant: stats.depthExposures,
                  priorPrompts: stats.priorPrompts,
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
              variant: stats.depthExposures,
              priorPrompts: stats.priorPrompts,
              delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
              learnerMemory: learnerMemoryOf(store),
              situationalContext: unitHistoryCtx,
              modality,
              bundledUnits: [],
            });
            pairedProduction = {
              prompt: preloadedProdEntry.prompt,
              depth,
              expectedCrux: preloadedProdEntry.crux,
            };
          }
        } else {
          // Standalone MCQ: if cold AND production prompt is already cached, serve production now and warm MCQ async.
          const peekedStandalone = judge.peekMcqEntry(picked, restsOn, {
            variant: stats.depthExposures,
            role: "standalone",
          });
          if (!peekedStandalone && cachedProdEntry) {
            preloadedProdEntry = cachedProdEntry;
            skipBlockingMcq = true;
            judge.warmMcqs([
              {
                unit: picked,
                restsOn,
                variant: stats.depthExposures,
                priorPrompts: stats.priorPrompts,
                role: "standalone",
              },
            ]);
          }
        }

        const mcqEntry = skipBlockingMcq
          ? null
          : await judge.generateMcqEntry(picked, restsOn, {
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
          if (
            opaqueCorrectId &&
            store.reserveMcqIssuance(sittingId, picked.id, mcqAttemptId, now, decision.role, decision.budgetForRole)
          ) {
            const storedMcq: StoredMcqAttempt = {
              item_id: mcqEntry.mcq.item_id,
              version: mcqEntry.mcq.version,
              role: decision.role,
              choices: opaqueChoices,
              correct_id: opaqueCorrectId,
              explanation: mcqEntry.mcq.explanation,
              why_wrong: opaqueWhyWrong,
              worked_step: mcqEntry.mcq.worked_step ?? null,
              sitting_id: sittingId,
              assisted: false,
              selected_choice_id: null,
              outcome: null,
              phase: "gate",
              gate_prompt: mcqEntry.prompt,
              production:
                decision.role === "preliminary" && preloadedProdEntry
                  ? {
                      depth,
                      prompt: preloadedProdEntry.prompt,
                      modality: preloadedProdEntry.modality ?? modality,
                      starter: preloadedProdEntry.starter ?? null,
                      expected_crux: preloadedProdEntry.crux ?? null,
                    }
                  : null,
            };
            store.abandonActiveAttempts(picked.id, mcqAttemptId, now);
            store.upsertAttempt({
              attempt_id: mcqAttemptId,
              unit_id: picked.id,
              depth: decision.role === "preliminary" ? depth : "recall",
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
            const trend = latencyTrend(state, picked);
            return c.json({
              scheduler,
              total_units: candidates.length,
              active_habits: habits,
              judge_enabled: judge.enabled,
              rep: {
                attempt_id: mcqAttemptId,
                unit_id: picked.id,
                text: picked.text,
                kind: picked.kind,
                topic: picked.topic,
                depth: decision.role === "preliminary" ? depth : ("recall" as Depth),
                prompt: mcqEntry.prompt,
                modality: "mcq" as RepModality,
                mcq: {
                  role: decision.role,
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

    const cacheHit = preloadedProdEntry !== null || judge.peekPromptEntry(picked, depth, restsOn, stats.depthExposures, modality, bundledIds) !== null;
    const promptEntry =
      preloadedProdEntry ??
      (await judge.promptEntryFor(picked, restsOn, depth, {
        variant: stats.depthExposures,
        priorPrompts: stats.priorPrompts,
        delayedTransfer: stats.passes >= 1 && stats.daysSinceLastExposure >= 5,
        learnerMemory: learnerMemoryOf(store),
        situationalContext: buildUnitPromptHistoryContext(state, store, picked, now),
        modality,
        bundledUnits: bundledUnits.map((b) => ({ id: b.id, text: b.text, kind: b.kind })),
      }));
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

    // Eagerly prefetch the learner's exact next sitting cards first, then fallback ranked cards.
    const nextIdsParam = (c.req.query("next_ids") ?? "").trim();
    const requestedNextIds = nextIdsParam
      ? nextIdsParam
          .split(",")
          .map((s) => s.trim())
          .filter((id) => id && id !== picked.id && !bundledIds.includes(id))
          .slice(0, 6)
      : [];
    const candById = new Map(candidates.map((u) => [u.id, u]));
    const upcoming: Unit[] = [];
    const upcomingSeen = new Set<string>([picked.id, ...bundledIds]);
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
      judge.warmPrompts(
        upcoming.map((u) => {
          const d = pickDrillDepth(u, state);
          const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
          const st = unitExposureStats(state, u.id, d, now);
          const b: Unit[] = [];
          const m = pickRepModality(u, state, d, b);
          return {
            unit: u,
            restsOn: ro,
            depth: d,
            variant: st.depthExposures,
            priorPrompts: st.priorPrompts,
            delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
            modality: m,
            bundledUnits: [],
          };
        }),
      );
      if (sittingId) {
        const sUsed = store.countMcqIssuances(sittingId, "standalone");
        const pUsed = store.countMcqIssuances(sittingId, "preliminary");
        const mcqWarm: { unit: Unit; restsOn: string[]; variant: number; priorPrompts: string[]; role: "standalone" | "preliminary" }[] = [];
        for (const u of upcoming) {
          if (mcqWarm.length >= 2 || !dueIds.has(u.id)) continue;
          const d = pickDrillDepth(u, state);
          const m = pickRepModality(u, state, d, []);
          const dec = decideMcqRole(u, state, d, m, {
            sittingSize: Math.max(1, sittingSize || 8),
            compact: isCompact,
            standaloneUsed: sUsed + mcqWarm.length,
            preliminaryUsed: pUsed,
            now,
          });
          if (dec.role === "standalone") {
            const ro = u.rests_on.map((id) => state.units[id]?.text ?? id);
            const st = unitExposureStats(state, u.id, d, now);
            mcqWarm.push({ unit: u, restsOn: ro, variant: st.depthExposures, priorPrompts: st.priorPrompts, role: "standalone" });
          }
        }
        if (mcqWarm.length > 0) judge.warmMcqs(mcqWarm);
      }
    }

    const servedExercise: ExerciseV2 =
      promptEntry.exercise ??
      synthesizeLegacyExerciseV2({
        id: uuidv7(now),
        unitId: picked.id,
        unitText: picked.text,
        unitKind: picked.kind,
        depth,
        modality: promptEntry.modality ?? modality,
        prompt,
        expectedCrux: promptEntry.crux ?? null,
        starter: promptEntry.starter ?? null,
        bundledUnitIds: bundledIds,
      });
    store.saveExercise(servedExercise, now);

    return c.json({
      scheduler,
      total_units: candidates.length,
      active_habits: habits,
      judge_enabled: judge.enabled,
      rep: {
        unit_id: picked.id,
        exercise_id: servedExercise.id,
        text: picked.text,
        kind: picked.kind,
        topic: picked.topic,
        depth,
        prompt,
        modality: promptEntry.modality ?? modality,
        ...(promptEntry.starter ? { starter: promptEntry.starter } : {}),
        ...(bundledIds.length > 0 ? { bundled_unit_ids: bundledIds } : {}),
        rests_on: restsOn,
        p_imm: score?.p_imm ?? 0,
        reviews: score?.reviews ?? 0,
        prev_latency_ms: trend.prev_ms,
        first_latency_ms: trend.first_ms,
      },
    });
  });

  app.post("/api/drill/check", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      attempt_id?: string;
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
      modality?: RepModality;
      bundled_unit_ids?: string[];
      rung?: number;
    } | null;

    // Resolve an issued attempt BEFORE trusting client modality, depth, prompt, or bundle fields.
    const reqAttemptId = typeof body?.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : null;
    const preAttempt = reqAttemptId ? store.getAttempt(reqAttemptId) : null;

    // Explicit "Try the full problem anyway" after a preliminary gate short-circuit (wrong/idk):
    // spawns a fresh Stage 2 guided production attempt without mutating the settled Stage 1 record.
    if (body?.continue_to_production === true && preAttempt?.mcq?.role === "preliminary" && preAttempt.mcq.production) {
      const prod = preAttempt.mcq.production;
      const nowCont = Date.now();
      const newAttemptId = uuidv7(nowCont);
      const chosenChoice = preAttempt.mcq.selected_choice_id
        ? preAttempt.mcq.choices.find((ch) => ch.id === preAttempt.mcq!.selected_choice_id)
        : undefined;
      const continuedMcq: StoredMcqAttempt = {
        ...preAttempt.mcq,
        phase: "production",
        assisted: true,
        gate_continued: true,
      };
      store.abandonActiveAttempts(preAttempt.unit_id, newAttemptId, nowCont);
      store.upsertAttempt({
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
        mcq: continuedMcq,
        created_at: nowCont,
        updated_at: nowCont,
      });
      return c.json({
        ok: true,
        gate_passed: false,
        gate_transition: "production",
        attempt_id: newAttemptId,
        next_stage: {
          attempt_id: newAttemptId,
          depth: prod.depth,
          prompt: prod.prompt,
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
      const chosenChoice = preAttempt.mcq.choices.find((ch) => ch.id === preAttempt.mcq!.selected_choice_id);
      return c.json({
        ok: true,
        gate_passed: true,
        gate_transition: "production",
        attempt_id: preAttempt.attempt_id,
        next_stage: {
          attempt_id: preAttempt.attempt_id,
          depth: prod.depth,
          prompt: prod.prompt,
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
            depth: prod.depth,
            prompt: prod.prompt,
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
    const bundledIds = Array.isArray(body.bundled_unit_ids)
      ? body.bundled_unit_ids.filter((id): id is string => typeof id === "string" && id !== u.id).slice(0, 3)
      : [];
    const bundledUnits = bundledIds
      .map((id) => resolveUnit(state, id))
      .filter((x): x is Unit => Boolean(x && x.status === "active" && !x.observe_only && x.id !== u.id));
    const reqModality: RepModality =
      body.modality && ["direct", "fix_bug", "faded_skeleton", "contrast", "synthesis"].includes(body.modality)
        ? body.modality
        : pickRepModality(u, state, depth, bundledUnits);
    const stage2Prod = preAttempt?.mcq?.phase === "production" ? preAttempt.mcq.production : null;
    const savedExercise = preAttempt?.exercise ?? null;
    const boundExercise =
      savedExercise?.v2 ??
      (typeof body.exercise_id === "string" && body.exercise_id.trim()
        ? store.getExercise(body.exercise_id.trim())
        : null);
    const cachedPromptEntry =
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, reqModality, bundledIds) ??
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures);
    const prompt =
      savedExercise?.prompt ||
      (boundExercise ? renderExercisePrompt(boundExercise) : "") ||
      body.prompt?.trim() ||
      stage2Prod?.prompt ||
      cachedPromptEntry?.prompt ||
      (await judge.promptFor(u, restsOn, depth));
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
        starter: savedExercise?.starter ?? cachedPromptEntry?.starter ?? null,
        bundledUnitIds: bundledIds,
      });
    const expectedCrux =
      savedExercise?.expected_crux ||
      (boundExercise ? summarizeExerciseCrux(boundExercise) : "") ||
      stage2Prod?.expected_crux ||
      cachedPromptEntry?.crux ||
      summarizeExerciseCrux(checkExerciseV2);
    const activeStarter = savedExercise?.starter ?? boundExercise?.public.starter ?? cachedPromptEntry?.starter ?? null;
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

    if (body.hint_only) {
      const t0 = Date.now();
      let hintRec: PerfRecord | undefined;
      const h = await judge.hint(
        {
          prompt,
          unitText: u.text,
          restsOn,
          attempt: body.attempt ?? "",
          rung: body.rung ?? 1,
        },
        (r) => {
          hintRec = r;
        },
      );
      const finalRec: PerfRecord = { ...(hintRec ?? { ts: t0, op: "hint", ok: true }), total_ms: Date.now() - t0 };
      perfLog?.record(finalRec);
      c.header("Server-Timing", formatServerTiming(finalRec));
      return c.json(h);
    }

    const attempt = (body.attempt ?? "").trim();
    const sketch = typeof body.sketch_data_url === "string" && body.sketch_data_url.startsWith("data:image/") ? body.sketch_data_url : null;
    if (!attempt && !sketch && !showPivot) return c.json({ error: "write an attempt or sketch first" }, 400);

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
      let priorClarifyCount = 0;
      let totalCommittedTurns = 0;
      for (const t of existingAttempt?.turns ?? []) {
        if (t.failed) continue;
        totalCommittedTurns++;
        if (t.kind === "clarify") priorClarifyCount++;
        if (t.user.trim()) priorClarifyTurns.push({ role: "user", text: t.user });
        if (t.coach.trim()) priorClarifyTurns.push({ role: "assistant", text: t.coach });
      }
      const relatedEvidence = buildRelatedEvidenceContext(state, u, nowClarify);
      const clarifySituational = buildSituationalContextPacket({
        state,
        store,
        unit: u,
        now: nowClarify,
        depth,
        prompt,
        expectedCrux,
        starter: activeStarter,
        modality: reqModality,
        firstContact,
        bundledUnits: bundledUnits.map((b) => b.text),
        restsOn,
        activeHabits: activeHabits(state).map((h) => h.text),
        learnerMemory: learnerMemoryOf(store),
        excludeAttemptId: attemptId,
      });
      return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
        const clarifyTurnId = uuidv7(nowClarify + 1);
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
            priorClarifyCount,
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
            relatedEvidence,
            situationalContext: clarifySituational,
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
            scheduler: store.scheduler.name,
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
          scheduler: store.scheduler.name,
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

    const existingUnits = Object.values(state.units)
      .filter((u2) => u2.status === "active" && !u2.observe_only)
      .map((u2) => u2.text);
    const relatedEvidence = buildRelatedEvidenceContext(state, u, now);
    const checkSituational = buildSituationalContextPacket({
      state,
      store,
      unit: u,
      now,
      depth,
      prompt,
      expectedCrux,
      starter: activeStarter,
      modality: reqModality,
      firstContact,
      bundledUnits: bundledUnits.map((b) => b.text),
      restsOn,
      activeHabits: habits.map((h) => h.text),
      learnerMemory: learnerMemoryOf(store),
      excludeAttemptId: attemptId,
    });

    const checkTurnId = uuidv7(now + 1);
    const checkAttemptState = normalizeAttemptState(
      existingAttempt?.attempt_state,
      checkExerciseV2,
      existingAttempt?.revision ?? 0,
    );
    const activeHabitItems = habits.map((h) => ({ id: h.id, text: h.text }));

    return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
      const verdict = await judge.check(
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
          ...(bundledUnits.length > 0 ? { bundledUnits: bundledUnits.map((b) => b.text) } : {}),
          unitId: u.id,
          unitText: u.text,
          unitKind: u.kind,
          depth,
          restsOn,
          existingUnits,
          attempt,
          sketchDataUrl: sketch,
          history,
          activeHabits: habits.map((h) => h.text),
          activeHabitItems,
          exercise: checkExerciseV2,
          attemptState: checkAttemptState,
          turnId: checkTurnId,
          learnerMemory: learnerMemoryOf(store),
          relatedEvidence,
          situationalContext: checkSituational,
          latencyMs,
          hintsUsed: showPivot ? Math.max(1, hintsUsed) : hintsUsed,
        },
        onText,
        onPerf,
        signal,
        streamEvents,
      );

      if (signal?.aborted) {
        return { ...verdict, attempt_id: attemptId, added_units: [], probe_id: null, latency_ms: latencyMs, prev_latency_ms: trend.prev_ms, next_in_ms: null, scheduler };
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
      let finalGradeCheck: Grade = verdict.grade;
      let storedAssistanceCheck = hintsUsed;
      let committedRevision = 0;

      const commitOutcome = store.runInTransaction(() => {
        const latestAtCheck = store.getAttempt(attemptId);
        if (verdict.ok && !verdict.failed && latestAtCheck?.status === "passed" && latestAtCheck.result) {
          return { alreadyPassed: latestAtCheck.result };
        }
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
            },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          );
          eventsToAppend.push(ev);
          probeId = ev.id;

          if (finalGradeCheck !== "again" && !showPivot && bundledUnits.length > 0) {
            let offset = 2;
            for (const companion of bundledUnits) {
              const cPre = scores.get(companion.id);
              eventsToAppend.push(
                makeEvent(
                  "unit.probed",
                  {
                    unit_id: companion.id,
                    depth: pickDrillDepth(companion, store.state),
                    slot: "in_context",
                    prompt: prompt.slice(0, 1000),
                    answer_message_id: null,
                    grade: "good",
                    corrected_grade: null,
                    hints: 0,
                    latency_ms: latencyMs,
                    scheduler,
                    predicted_recall: cPre ? cPre.p_imm : null,
                  },
                  { id: uuidv7(now + offset++), device_id: DRILL_DEVICE, ts: now + offset },
                ),
              );
              creditedUnitIds.push(companion.id);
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
        return { alreadyPassed: null };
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
        // Include any due rests_on prerequisites that became non-due via downward DAG credit.
        for (const pid of u.rests_on) {
          const beforeScore = scores.get(pid);
          const afterScore = after.scores.get(pid);
          const wasDue = beforeScore ? beforeScore.reviews === 0 || (beforeScore.next_in_ms ?? 0) <= 0 : false;
          const nowNotDue = afterScore ? (afterScore.next_in_ms ?? 0) > 0 : false;
          if (wasDue && nowNotDue && !creditedUnitIds.includes(pid)) creditedUnitIds.push(pid);
        }
        // Pre-warm top upcoming due cards FIRST (exact modality + bundle key), then this unit's next variant.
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
        judge.warmPrompts(
          warmTargets.map((item) => {
            const d = pickDrillDepth(item, postState);
            const ro = item.rests_on.map((id) => postState.units[id]?.text ?? id);
            const st = unitExposureStats(postState, item.id, d, now + 2);
            const b: Unit[] = [];
            const m = pickRepModality(item, postState, d, b);
            return {
              unit: item,
              restsOn: ro,
              depth: d,
              variant: st.depthExposures,
              priorPrompts: st.priorPrompts,
              delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
              modality: m,
              bundledUnits: [],
            };
          }),
        );
        scheduleIdleDream(user.id, store);
      }

      const payload = {
        ...verdict,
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
        scheduler,
      };

      if (verdict.ok && !verdict.failed) {
        store.db
          .prepare("UPDATE drill_attempts SET result_json = ? WHERE attempt_id = ?")
          .run(JSON.stringify(payload), attemptId);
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
    const bundledIds = Array.isArray(body.bundled_unit_ids)
      ? body.bundled_unit_ids.filter((id): id is string => typeof id === "string" && id !== u.id).slice(0, 3)
      : [];
    const bundledUnits = bundledIds
      .map((id) => resolveUnit(state, id))
      .filter((x): x is Unit => Boolean(x && x.status === "active" && !x.observe_only && x.id !== u.id));
    const reqModality: RepModality =
      body.modality && ["direct", "fix_bug", "faded_skeleton", "contrast", "synthesis"].includes(body.modality)
        ? body.modality
        : pickRepModality(u, state, depth, bundledUnits);
    const attemptId = typeof body.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : uuidv7();
    const existingAttempt = store.getAttempt(attemptId);
    if (existingAttempt?.status === "passed" && existingAttempt.result) {
      return c.json(existingAttempt.result);
    }
    const savedFollowupExercise = existingAttempt?.exercise ?? null;
    const boundFollowupExercise =
      savedFollowupExercise?.v2 ??
      (typeof body.exercise_id === "string" && body.exercise_id.trim()
        ? store.getExercise(body.exercise_id.trim())
        : null);
    const peekedFollowupEntry =
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures, reqModality, bundledIds) ??
      judge.peekPromptEntry(u, depth, restsOn, preStats.depthExposures);
    const followupPrompt =
      savedFollowupExercise?.prompt ||
      (boundFollowupExercise ? renderExercisePrompt(boundFollowupExercise) : "") ||
      body.prompt ||
      existingAttempt?.prompt ||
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
      const mcqSituational = buildSituationalContextPacket({
        state,
        store,
        unit: u,
        now: nowMcq,
        depth: "recall",
        prompt: existingAttempt.prompt,
        modality: "mcq",
        restsOn,
        learnerMemory: learnerMemoryOf(store),
        excludeAttemptId: existingAttempt.attempt_id,
        includeReferenceTarget: false,
      });
      const clarified = await judge.clarifyMcq({
        prompt: existingAttempt.prompt,
        choices: mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
        unitText: u.text,
        question: questionTextMcq,
        turns,
        learnerMemory: learnerMemoryOf(store),
        situationalContext: mcqSituational,
      });
      const updatedMcq: StoredMcqAttempt = {
        ...mcq,
        assisted: Boolean(mcq.assisted || clarified.substantive_help),
      };
      const nextTurns = [
        ...existingAttempt.turns,
        { user: questionTextMcq, coach: clarified.message },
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
        scheduler: store.scheduler.name,
      });
    }

    const now = Date.now();
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const preScore = scores.get(u.id);
    const trend = latencyTrend(state, u);
    const habits = activeHabits(state);
    const latencyMs = typeof body.latency_ms === "number" && body.latency_ms >= 0 ? Math.round(body.latency_ms) : null;
    const questionText = (body.question ?? "").trim();

    // Explicit clarifying question on an open drill: answer directly without invoking the grader or closing the rep.
    if (Boolean(body.clarify) && !showPivot) {
      const priorClarifyTurns: { role: "user" | "assistant"; text: string }[] = [];
      if (effectiveFirstAttempt.trim()) priorClarifyTurns.push({ role: "user", text: effectiveFirstAttempt.trim() });
      if (effectiveFirstFeedback.trim()) priorClarifyTurns.push({ role: "assistant", text: effectiveFirstFeedback.trim() });
      priorClarifyTurns.push(...turns);
      const priorClarifyCount = (existingAttempt?.turns ?? []).filter((t) => !t.failed && t.kind === "clarify").length;
      const totalCommittedTurns = (existingAttempt?.turns ?? []).filter((t) => !t.failed).length;
      const relatedEvidence = buildRelatedEvidenceContext(state, u, now);
      const clarifySituational = buildSituationalContextPacket({
        state,
        store,
        unit: u,
        now,
        depth,
        prompt: followupPrompt,
        expectedCrux,
        starter: followupStarter,
        modality: reqModality,
        firstContact,
        bundledUnits: bundledUnits.map((b) => b.text),
        restsOn,
        activeHabits: habits.map((h) => h.text),
        learnerMemory: learnerMemoryOf(store),
        excludeAttemptId: attemptId,
      });
      return respondMaybeStream(c, async (onText, onPerf, signal, streamEvents) => {
        const clarifyTurnId = uuidv7(now + 1);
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
            priorClarifyCount,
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
            relatedEvidence,
            situationalContext: clarifySituational,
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

    // Track assistance strictly from recorded substantive help / hints rather than raw clarification turn count.
    const assistanceCount = existingAttempt
      ? Math.max(existingAttempt.assistance_count, Math.max(0, Math.round(body.hints_used ?? 0)))
      : Math.max(0, Math.round(body.hints_used ?? 0));

    const existingUnits = Object.values(state.units)
      .filter((u2) => u2.status === "active" && !u2.observe_only)
      .map((u2) => u2.text);
    const relatedEvidence = buildRelatedEvidenceContext(state, u, now);
    const totalCommittedFollowupTurns = existingAttempt?.turns
      ? existingAttempt.turns.filter((t) => !t.failed).length
      : undefined;
    const followupSituational = buildSituationalContextPacket({
      state,
      store,
      unit: u,
      now,
      depth,
      prompt: followupPrompt,
      expectedCrux,
      starter: followupStarter,
      modality: reqModality,
      firstContact,
      bundledUnits: bundledUnits.map((b) => b.text),
      restsOn,
      activeHabits: habits.map((h) => h.text),
      learnerMemory: learnerMemoryOf(store),
      excludeAttemptId: attemptId,
    });

    const followupTurnId = uuidv7(now + 1);
    const followupAttemptState = normalizeAttemptState(
      existingAttempt?.attempt_state,
      followupExerciseV2,
      existingAttempt?.revision ?? 0,
    );
    const followupHabitItems = habits.map((h) => ({ id: h.id, text: h.text }));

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
          ...(bundledUnits.length > 0 ? { bundledUnits: bundledUnits.map((b) => b.text) } : {}),
          unitId: u.id,
          unitText: u.text,
          unitKind: u.kind,
          depth,
          restsOn,
          existingUnits,
          activeHabits: habits.map((h) => h.text),
          activeHabitItems: followupHabitItems,
          exercise: followupExerciseV2,
          attemptState: followupAttemptState,
          turnId: followupTurnId,
          learnerMemory: learnerMemoryOf(store),
          relatedEvidence,
          situationalContext: followupSituational,
          attempt: effectiveFirstAttempt,
          feedback: effectiveFirstFeedback,
          turns,
          reply: questionText,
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
        return { ...verdict, attempt_id: attemptId, added_units: [], probe_id: null, latency_ms: latencyMs, prev_latency_ms: trend.prev_ms, next_in_ms: null, scheduler };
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
      let finalGrade: Grade = verdict.grade;
      let storedAssistanceForUpsert = assistanceCount;
      let committedFollowupRevision = 0;

      const followupCommit = store.runInTransaction(() => {
        const latestAtPass = store.getAttempt(attemptId);
        if (verdict.ok && !verdict.failed && latestAtPass?.status === "passed" && latestAtPass.result) {
          return { alreadyPassed: latestAtPass.result };
        }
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
            },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          );
          eventsToAppend.push(ev);
          probeId = ev.id;

          if (finalGrade !== "again" && !showPivot && bundledUnits.length > 0) {
            let offset = 2;
            for (const companion of bundledUnits) {
              const cPre = scores.get(companion.id);
              eventsToAppend.push(
                makeEvent(
                  "unit.probed",
                  {
                    unit_id: companion.id,
                    depth: pickDrillDepth(companion, store.state),
                    slot: "in_context",
                    prompt: (body.prompt ?? "").slice(0, 1000),
                    answer_message_id: null,
                    grade: "good",
                    corrected_grade: null,
                    hints: 0,
                    latency_ms: latencyMs,
                    scheduler,
                    predicted_recall: cPre ? cPre.p_imm : null,
                  },
                  { id: uuidv7(now + offset++), device_id: DRILL_DEVICE, ts: now + offset },
                ),
              );
              creditedUnitIds.push(companion.id);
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
        return { alreadyPassed: null };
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
        for (const pid of u.rests_on) {
          const beforeScore = scores.get(pid);
          const afterScore = after.scores.get(pid);
          const wasDue = beforeScore ? beforeScore.reviews === 0 || (beforeScore.next_in_ms ?? 0) <= 0 : false;
          const nowNotDue = afterScore ? (afterScore.next_in_ms ?? 0) > 0 : false;
          if (wasDue && nowNotDue && !creditedUnitIds.includes(pid)) creditedUnitIds.push(pid);
        }
        // Pre-warm top upcoming due cards FIRST (exact modality + bundle key), then this unit's next variant.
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
        judge.warmPrompts(
          warmTargets.map((item) => {
            const d = pickDrillDepth(item, postState);
            const ro = item.rests_on.map((id) => postState.units[id]?.text ?? id);
            const st = unitExposureStats(postState, item.id, d, now + 2);
            const b: Unit[] = [];
            const m = pickRepModality(item, postState, d, b);
            return {
              unit: item,
              restsOn: ro,
              depth: d,
              variant: st.depthExposures,
              priorPrompts: st.priorPrompts,
              delayedTransfer: st.passes >= 1 && st.daysSinceLastExposure >= 5,
              modality: m,
              bundledUnits: [],
            };
          }),
        );
        scheduleIdleDream(user.id, store);
      }

      const payload = {
        ...verdict,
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
        scheduler,
      };

      if (verdict.ok && !verdict.failed) {
        store.db
          .prepare("UPDATE drill_attempts SET result_json = ? WHERE attempt_id = ?")
          .run(JSON.stringify(payload), attemptId);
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
    judge.closeSession(`drill:${user.id}:${id}`);
    judge.closeSession(`clarify:${user.id}:${id}`);
    return c.json({ ok: true, attempt_id: id });
  });

  app.get("/api/drill/attempts/:id", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const id = c.req.param("id");
    const attempt = store.getAttempt(id);
    if (!attempt) return c.json({ error: "unknown attempt" }, 404);
    const isActive = attempt.status === "active";
    const safeMcq = attempt.mcq
      ? isActive
        ? {
            role: attempt.mcq.role ?? "standalone",
            phase: attempt.mcq.phase ?? "gate",
            choices: attempt.mcq.choices.map((ch) => ({ id: ch.id, text: ch.text })),
            assisted: Boolean(attempt.mcq.assisted),
          }
        : attempt.mcq
      : null;
    const safeExercise = attempt.exercise
      ? {
          prompt: attempt.exercise.prompt,
          starter: attempt.exercise.starter ?? null,
          modality: attempt.exercise.modality ?? null,
          ...(!isActive && attempt.exercise.expected_crux ? { expected_crux: attempt.exercise.expected_crux } : {}),
        }
      : null;
    return c.json({
      attempt: {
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
      },
    });
  });

  /** Idempotently promotes a drill attempt (plus its durable post-rep exchanges) into a saved Exploration. */
  app.post("/api/drill/attempts/:id/promote", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as { title?: string } | null;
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
    const originCoach =
      attempt.mcq && attempt.mcq.choices.length > 0
        ? `${attempt.prompt}\n\n${attempt.mcq.choices.map((ch, idx) => `${idx + 1}. ${ch.text}`).join("\n")}`
        : attempt.prompt;

    const promotedTurns: ExplorationRecord["turns"] = [{ user: "", coach: originCoach }];
    for (const t of attempt.turns) {
      if (t.failed) continue;
      promotedTurns.push({
        user: t.user,
        coach: t.coach,
        ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
      });
    }
    if (attempt.mcq && attempt.status === "passed") {
      const pickedIdx = attempt.mcq.selected_choice_id
        ? attempt.mcq.choices.findIndex((ch) => ch.id === attempt.mcq!.selected_choice_id)
        : -1;
      const pickedText =
        pickedIdx >= 0
          ? `${pickedIdx + 1}. ${attempt.mcq.choices[pickedIdx]!.text}`
          : "I'm not sure · Show answer";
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
        ...(pt.question ? { question: pt.question } : {}),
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

  /**
   * Canonical drill turn endpoint supporting optimistic concurrency (`expected_revision`)
   * and idempotent turn receipts (`turn_id` -> `attempt_turn_requests`).
   */
  app.post("/api/drill/turn", async (c) => {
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
      continue_to_production?: boolean;
      sketch_data_url?: string | null;
      latency_ms?: number | null;
      hints_used?: number;
      revised_attempt?: boolean;
      modality?: RepModality;
      bundled_unit_ids?: string[];
      submitted_starter?: boolean;
    } | null;

    if (!body?.intent || !["clarify", "check", "hint", "reveal", "post_rep"].includes(body.intent)) {
      return c.json({ error: "valid intent required (clarify|check|hint|reveal|post_rep)" }, 400);
    }

    const attemptId = typeof body.attempt_id === "string" && body.attempt_id.trim() ? body.attempt_id.trim() : uuidv7();
    const existing = store.getAttempt(attemptId);
    const currentRevision = existing?.revision ?? 0;

    if (typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision)) {
      if (body.expected_revision !== currentRevision) {
        return c.json({ error: "attempt revision mismatch", attempt_id: attemptId, revision: currentRevision }, 409);
      }
    }

    const unitId = existing?.unit_id ?? body.unit_id;
    if (!unitId) return c.json({ error: "unit_id required" }, 400);

    const turnId = typeof body.turn_id === "string" && body.turn_id.trim() ? body.turn_id.trim() : null;
    const payloadHash = createHash("sha256")
      .update(
        JSON.stringify({
          intent: body.intent,
          unit_id: unitId,
          text: body.text ?? "",
          choice_id: body.choice_id ?? null,
          idk: Boolean(body.idk),
          continue_to_production: Boolean(body.continue_to_production),
        }),
      )
      .digest("hex");

    if (turnId) {
      const claim = store.claimTurnRequest({
        attemptId,
        turnId,
        payloadHash,
        expectedRevision: body.expected_revision ?? currentRevision,
      });
      if (claim.status === "conflict") {
        return c.json({ error: "turn_id already used with different payload" }, 409);
      }
      if (claim.status === "in_progress") {
        return c.json({ error: "turn already in progress" }, 409);
      }
      if (claim.status === "completed") {
        return c.json(claim.response as Record<string, unknown>);
      }
    }

    const streamQuery = c.req.query("stream") === "1" ? "?stream=1" : "";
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
    const expectedRevisionForward =
      typeof body.expected_revision === "number" && Number.isFinite(body.expected_revision)
        ? body.expected_revision
        : undefined;

    if (body.choice_id || body.idk || body.continue_to_production) {
      targetPath = "/api/drill/mcq/submit";
      targetBody = {
        attempt_id: attemptId,
        unit_id: unitId,
        ...(body.choice_id ? { choice_id: body.choice_id } : {}),
        ...(body.idk ? { idk: true } : {}),
        ...(body.continue_to_production ? { continue_to_production: true } : {}),
        latency_ms: body.latency_ms ?? null,
      };
    } else if (body.intent === "post_rep") {
      const unit = resolveUnit(store.state, unitId);
      const repPrompt = existing?.prompt ?? body.prompt ?? "";
      targetPath = `/api/drill/explore${streamQuery}`;
      targetBody = {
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
        ...(existing?.exercise?.id ? { exercise_id: existing.exercise.id } : {}),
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
          ...(existing?.exercise?.id ? { exercise_id: existing.exercise.id } : {}),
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
          ...(existing?.exercise?.id
            ? { exercise_id: existing.exercise.id }
            : typeof body.exercise_id === "string" && body.exercise_id.trim()
              ? { exercise_id: body.exercise_id.trim() }
              : {}),
          ...(expectedRevisionForward !== undefined ? { expected_revision: expectedRevisionForward } : {}),
          unit_id: unitId,
          depth: (existing?.depth as Depth | undefined) ?? body.depth,
          prompt: existing?.prompt ?? body.prompt ?? "",
          attempt: body.text ?? "",
          show_pivot: isReveal,
          submitted_starter: Boolean(body.submitted_starter),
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

    try {
      const forwarded = new Request(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(targetBody),
        signal: c.req.raw.signal,
      });
      const res = await app.fetch(forwarded);
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (turnId && res.ok && ct.includes("application/json")) {
        const cloned = await res.clone().json().catch(() => null);
        if (cloned) store.completeTurnRequest(attemptId, turnId, cloned);
      } else if (turnId && !res.ok) {
        store.failTurnRequest(attemptId, turnId);
      } else if (turnId && ct.includes("text/event-stream") && res.body) {
        // Tap the SSE stream to capture the final `event: done` payload for durable idempotency
        // without delaying any chunk to the client.
        const decoder = new TextDecoder();
        let sseBuf = "";
        let capturedDone: unknown = undefined;
        const parseFrames = (chunkText: string, flush = false) => {
          sseBuf += chunkText;
          let idx = sseBuf.search(/\r?\n\r?\n/);
          while (idx !== -1) {
            const frame = sseBuf.slice(0, idx);
            const delim = sseBuf.slice(idx).match(/^\r?\n\r?\n/)?.[0].length ?? 2;
            sseBuf = sseBuf.slice(idx + delim);
            let evName = "message";
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (evName === "done" && dataLines.length > 0) {
              try {
                capturedDone = JSON.parse(dataLines.join("\n"));
              } catch {
                /* ignore malformed frame */
              }
            }
            idx = sseBuf.search(/\r?\n\r?\n/);
          }
          if (flush && sseBuf.trim()) {
            const frame = sseBuf;
            sseBuf = "";
            let evName = "message";
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (evName === "done" && dataLines.length > 0) {
              try {
                capturedDone = JSON.parse(dataLines.join("\n"));
              } catch {
                /* ignore */
              }
            }
          }
        };
        const tap = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            parseFrames(decoder.decode(chunk, { stream: true }));
            controller.enqueue(chunk);
          },
          flush() {
            parseFrames(decoder.decode(), true);
            if (capturedDone !== undefined) {
              store.completeTurnRequest(attemptId, turnId, capturedDone);
            } else {
              store.failTurnRequest(attemptId, turnId);
            }
          },
        });
        const outHeaders = new Headers(res.headers);
        return new Response(res.body.pipeThrough(tap), { status: res.status, headers: outHeaders });
      }
      return res;
    } catch (err) {
      if (turnId) store.failTurnRequest(attemptId, turnId);
      throw err;
    }
  });

  app.post("/api/drill/miss", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      unit_id?: string;
      depth?: Depth;
      prompt?: string;
      latency_ms?: number | null;
      hints_used?: number;
    } | null;
    if (!body?.unit_id) return c.json({ error: "unit_id required" }, 400);
    const state = store.state;
    const u = resolveUnit(state, body.unit_id);
    if (!u) return c.json({ error: "unknown unit" }, 404);
    const now = Date.now();
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());
    const preScore = scores.get(u.id);
    const depth: Depth = body.depth && ["recall", "rebuild", "explain", "use"].includes(body.depth) ? body.depth : pickDrillDepth(u, state);
    const ev = makeEvent(
      "unit.probed",
      {
        unit_id: u.id,
        depth,
        slot: "seam",
        prompt: (body.prompt ?? "").slice(0, 1000),
        answer_message_id: null,
        grade: "again",
        corrected_grade: null,
        hints: Math.max(0, Math.round(body.hints_used ?? 0)),
        latency_ms: typeof body.latency_ms === "number" && body.latency_ms >= 0 ? Math.round(body.latency_ms) : null,
        scheduler,
        predicted_recall: preScore ? preScore.p_imm : null,
      },
      { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
    );
    store.append([ev]);
    const after = scoreAll(store.state, store.scheduler, now + 1, store.listUnitDueOverrides());
    return c.json({ ok: true, probe_id: ev.id, next_in_ms: after.scores.get(u.id)?.next_in_ms ?? null });
  });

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

  app.post("/api/drill/audit", async (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const body = (await c.req.json().catch(() => null)) as {
      unit_id?: string;
      depth?: Depth;
      prompt?: string;
      probe_id?: string | null;
      grade?: Grade;
      beats?: { user: string; coach: string }[];
    } | null;
    if (!body?.unit_id) return c.json({ error: "unit_id required" }, 400);
    const state = store.state;
    const u = resolveUnit(state, body.unit_id);
    if (!u) return c.json({ error: "unknown unit" }, 404);
    const depth: Depth = body.depth && ["recall", "rebuild", "explain", "use"].includes(body.depth) ? body.depth : pickDrillDepth(u, state);
    const grade: Grade = body.grade && ["again", "hard", "good", "easy"].includes(body.grade) ? body.grade : "good";
    const beats = Array.isArray(body.beats)
      ? body.beats.filter((b): b is { user: string; coach: string } => typeof b?.user === "string" && typeof b?.coach === "string").slice(-12)
      : [];
    const existingUnits = Object.values(state.units)
      .filter((x) => x.status === "active" && !x.observe_only)
      .map((x) => x.text);

    const t0 = Date.now();
    let auditRec: PerfRecord | undefined;
    try {
      const audit = await judge.auditRep(
        {
          unitText: u.text,
          unitKind: u.kind,
          depth,
          prompt: (body.prompt ?? "").trim(),
          grade,
          beats,
          existingUnits,
          learnerMemory: learnerMemoryOf(store),
        },
        (r) => {
          auditRec = r;
        },
      );

      const now = Date.now();
      const changes: string[] = [];
      let effectiveText = u.text;
      let appliedGrade: Grade = grade;

      if (audit.reworded_unit && audit.reworded_unit.toLowerCase() !== u.text.toLowerCase()) {
        store.append([
          makeEvent(
            "unit.reworded",
            { unit_id: u.id, text: audit.reworded_unit, by: "tutor" },
            { id: uuidv7(now), device_id: DRILL_DEVICE, ts: now },
          ),
        ]);
        effectiveText = audit.reworded_unit;
        changes.push("Reworded unit on map");
      }

      const addedUnits = autoAddPrereqs(store, store.state.units[u.id] ?? u, audit.missing_prereqs, now + 2);
      if (addedUnits.length > 0) {
        changes.push(`Added ${addedUnits.length} prerequisite${addedUnits.length === 1 ? "" : "s"} to map`);
      }

      if (audit.recommended_grade && body.probe_id && audit.recommended_grade !== grade) {
        store.append([
          makeEvent(
            "unit.probed",
            { unit_id: u.id, corrects: body.probe_id, grade: audit.recommended_grade, note: "Adjusted by rep audit" },
            { id: uuidv7(now + 4), device_id: DRILL_DEVICE, ts: now + 4 },
          ),
        ]);
        appliedGrade = audit.recommended_grade;
        changes.push(`Adjusted grade → ${audit.recommended_grade}`);
      }

      if (audit.improved_prompt) {
        const refreshedUnit = store.state.units[u.id] ?? u;
        const restsOn = refreshedUnit.rests_on.map((id) => store.state.units[id]?.text ?? id);
        const nextDepth = pickDrillDepth(refreshedUnit, store.state);
        const stats = unitExposureStats(store.state, u.id, nextDepth, now + 5);
        judge.overrideCachedPrompt(
          { id: u.id, text: effectiveText },
          nextDepth,
          restsOn,
          stats.depthExposures,
          audit.improved_prompt,
        );
        changes.push("Updated prompt for next review");
      }

      const after = scoreAll(store.state, store.scheduler, now + 6, store.listUnitDueOverrides());
      const nextInMs = after.scores.get(u.id)?.next_in_ms ?? null;
      scheduleIdleDream(user.id, store);

      const finalRec: PerfRecord = { ...(auditRec ?? { ts: t0, op: "audit", ok: true }), total_ms: Date.now() - t0 };
      perfLog?.record(finalRec);
      c.header("Server-Timing", formatServerTiming(finalRec));

      return c.json({
        analysis: audit.analysis,
        changes,
        added_units: addedUnits,
        grade: appliedGrade,
        next_in_ms: nextInMs,
        ...(audit.reworded_unit ? { reworded_unit: effectiveText } : {}),
        ...(audit.improved_prompt ? { improved_prompt: audit.improved_prompt } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not audit this rep.";
      perfLog?.record({ ...(auditRec ?? { ts: t0, op: "audit", ok: false }), ok: false, total_ms: Date.now() - t0, error: msg });
      return c.json({ error: msg }, 502);
    }
  });

  app.get("/api/map", (c) => {
    const { user } = c.get("session");
    const store = stores.get(user.id);
    store.catchUp();
    const state = store.state;
    const now = Date.now();
    const { scheduler, scores } = scoreAll(state, store.scheduler, now, store.listUnitDueOverrides());

    const units = Object.values(state.units)
      .filter((u) => u.status === "active" && !u.observe_only)
      .map((u) => {
        const s = scores.get(u.id);
        const trend = latencyTrend(state, u);
        return {
          id: u.id,
          text: u.text,
          kind: u.kind,
          topic: u.topic,
          status: u.status,
          rests_on: u.rests_on,
          told: u.told,
          rebuilt_once: u.rebuilt_once,
          p_imm: s?.p_imm ?? 0,
          reviews: s?.reviews ?? 0,
          next_in_ms: s?.next_in_ms ?? null,
          first_latency_ms: trend.first_ms,
          last_latency_ms: trend.prev_ms,
          found_at: u.found_at,
        };
      });

    const habits = activeHabits(state).map((h) => ({
      id: h.id,
      text: h.text,
      kind: h.kind,
      topic: h.topic,
      present: h.observations.present,
      missing: h.observations.missing,
      found_at: h.found_at,
    }));

    const pages = Object.values(state.pages)
      .map((p) => ({ id: p.id, title: p.title, created_at: p.created_at, edited_at: p.edited_at, rev: p.rev }))
      .sort((a, b) => b.edited_at - a.edited_at);

    const goals = Object.values(state.goals).filter((g) => g.active);

    return c.json({ scheduler, units, habits, pages, goals });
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
    const pending_events = countMeaningfulEventsSince(store, memory.last_dream_seq);
    return c.json({ memory, logs, dreaming: dreamingUsers.has(user.id), pending_events });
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
      judge.warmPrompts([{ unit: { id: unit_id, text, kind, topic }, restsOn: [], depth: "recall" as Depth }]);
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
    const existingUnits = Object.values(state.units)
      .filter((u) => u.status === "active" && !u.observe_only)
      .map((u) => u.text);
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
            existingUnits,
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
        if (added_units.length > 0) {
          judge.warmPrompts(
            added_units
              .filter((u) => !u.observe_only)
              .map((u) => ({ unit: { id: u.unit_id, text: u.text, kind: u.kind, topic: frontier.title }, restsOn: [], depth: "recall" as Depth })),
          );
        }

        const nextDemo = new Set(frontier.demonstrated_cruxes);
        if (typeof res.demonstrated_crux_index === "number") nextDemo.add(res.demonstrated_crux_index);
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
