// Domain-agnostic live judge & coach for Micro-Production reps, Explorations, and Dreaming.
// Evaluates attempts against ExerciseV2 contracts via ACP/agy or OpenRouter, returning crisp
// peer-level Markdown feedback guided by server-owned criterion directives.
import { createHash, randomInt } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { uuidv7, type Depth, type Grade } from "@myelin/core";
import { AgyAcpClient, type AcpMcpServerSpec, type AgyAcpAskOptions, type AgyTurnTrace } from "./agy-acp.js";
import {
  emptyStagedTurnPlan,
  type AgentPrincipal,
  type AgentProfile,
  type AgentTurnMode,
  type SessionResource,
  type StagedTurnPlan,
} from "./agent/contracts.js";
import { createExternalTurnLease, defaultGrantsForProfile } from "./agent/context.js";
import type { MyelinToolRegistry } from "./agent/registry.js";
import {
  buildCanonicalTurnPacket,
  chooseDeliverable,
  decideAttemptTurn,
  exerciseCardinalityLimits,
  formatCheckResultsXml,
  hasInlineMathRenderIssue,
  measureVisibleText,
  normalizeAttemptState,
  parseStoredExerciseV2,
  promptGenerationLearnerContext,
  renderExercisePrompt,
  summarizeExerciseCrux,
  synthesizeLegacyExerciseV2,
  validateExerciseV2,
  validateExerciseV2Detailed,
  validateExploreBranches,
  validateExploreChecks,
  validateSinglePassCoachDraft,
  validateUnitAtomicity,
  type AttemptState,
  type CoachDirective,
  type ExerciseArcMeta,
  type ExerciseArtifact,
  type ExerciseFlaw,
  type ExerciseV2,
  type ExploreBranch,
  type ExploreCheck,
  type ExploreCheckChoice,
  type ExploreCheckDifficulty,
  type ExploreCheckResult,
  type LearnerSpeechAct,
  type ServerTurnDecision,
  type TurnCriterionObservation,
} from "./learning/exercise-contract.js";
import type { InternalMcpServer } from "./mcp/server.js";
import { PerfLog, type PerfOp, type PerfRecord, type PerfWorker } from "./perf.js";
import type { RepModality } from "./rwkv.js";
import { resolveAgyBinary } from "./agy-acp.js";

export type {
  AgyTurnTrace,
  AttemptState,
  ExerciseV2,
  ExploreBranch,
  ExploreCheck,
  ExploreCheckChoice,
  ExploreCheckDifficulty,
  ExploreCheckResult,
  RepModality,
  ServerTurnDecision,
};
export { AgyAcpClient };

export interface JudgeAgentContext {
  userId: string;
  profile: AgentProfile;
  mode: AgentTurnMode;
  resource: SessionResource;
  expectedRevision?: number | undefined;
  /** Verbatim text of the learner's latest message for quote & annotation validation. */
  learnerText?: string | undefined;
  /** Immutable ExerciseV2 contract bound to the active attempt. */
  exercise?: ExerciseV2 | undefined;
  /** Durable per-criterion AttemptState prior to this turn. */
  attemptState?: AttemptState | undefined;
  /** Turn ID stamped onto evidence refs. */
  turnId?: string | undefined;
  latencyMs?: number | null | undefined;
  clientHints?: number | undefined;
}

export interface JudgeStreamCallbacks {
  onStatus?: ((label: string | null) => void) | undefined;
  onTextReset?: (() => void) | undefined;
}

export interface JudgeHistoryItem {
  attempt: string;
  feedback: string;
}

export interface McqChoice {
  id: string;
  text: string;
}

export type McqChoiceKind = "expression" | "verdict" | "statement";

export interface McqSpec {
  version: 1;
  item_id: string;
  /** Optional concise setup line rendered cleanly above `question` via `<PromptDisplay>`. */
  premise?: string | null | undefined;
  /** Crisp question line (when omitted on legacy items, `prompt` holds the full stem). */
  question?: string | undefined;
  choice_kind?: McqChoiceKind | undefined;
  choices: McqChoice[];
  correct_id: string;
  explanation: string;
  why_wrong: Record<string, string>;
  worked_step?: string | undefined;
}

export interface PromptCacheEntry {
  prompt: string;
  crux?: string | undefined;
  modality?: RepModality | undefined;
  starter?: string | undefined;
  mcq?: McqSpec | undefined;
  exercise?: ExerciseV2 | undefined;
}

const STARTER_PROSE_LIST_RE = /^\s*(?:\d+[.)]|[-•*])\s+[A-Z][a-z]+/;
const STARTER_CODE_LINE_RE =
  /(^\s*#\s|\bdef\s|\breturn\s|\btorch\.|\bnp\.|\beinsum\b|\bdim=|\bkeepdim|\bfor\s+\w+\s+in\b|\bif\s+\w+|^[a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)*\s*=\s*)/m;

/**
 * Returns true ONLY when a starter is genuine code (e.g. PyTorch/NumPy/Python assignments or calls)
 * rather than English prose mad-libs ("1. Logit scale grows with ___ and ___.").
 */
export function isCodeSkeletonStarter(starter: string): boolean {
  const s = starter.trim();
  if (s.length < 6) return false;
  if (STARTER_PROSE_LIST_RE.test(s)) return false;
  if (/\$[^$]+\$/.test(s)) return false;
  const nonEmptyLines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0) return false;
  const proseLikeLines = nonEmptyLines.filter(
    (l) => !l.startsWith("#") && (/\?\s*$/.test(l) || /^[A-Z][a-z]+\s+[a-z]+\s+[a-z]+/.test(l)),
  );
  if (proseLikeLines.length > 0) return false;
  return STARTER_CODE_LINE_RE.test(s);
}

const BANNED_MCQ_PATTERNS = [
  /\ball of the above\b/i,
  /\bnone of the above\b/i,
  /\bboth\s+[a-d1-4]\s+and\s+[a-d1-4]\b/i,
  /\b(?:option|choice)\s*[a-d1-4]\b/i,
];

const MCQ_CHOICE_CAUSAL_STUFFING_RE =
  /(?:,\s*because\b|\bbecause\b|\bsince\b|\bdue\s+to\b|\bwhich\s+means\b|\btherefore\b|\bas\s+a\s+result\b|;\s)/i;

const VALID_MCQ_CHOICE_KINDS = new Set<McqChoiceKind>(["expression", "verdict", "statement"]);

export interface ValidateMcqOptions {
  /** Enforce Snap MCQ v2 whole-card visible budgets & ban causal-stuffed choices (for newly generated items). */
  enforceSnapBudget?: boolean;
  /** Stem text if not embedded inside `raw.premise`/`raw.question` (used for whole-card budget check). */
  stemPrompt?: string;
}

export type McqValidationResult =
  | { ok: true; spec: McqSpec }
  | { ok: false; reason: string };

function normChoiceText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").replace(/[.?!,:;]+$/g, "").trim();
}

/**
 * Strictly validates a server-private MCQ spec before caching or serving:
 * - 3 or 4 unique choices with normalized distinct non-empty text
 * - `correct_id` matches one of the choice IDs
 * - `why_wrong` covers EVERY distractor
 * - No banned meta-options ("all/none of the above", option-position references)
 * - Balanced visible length (using visible text rather than raw LaTeX chars)
 * - Clean KaTeX math delimiters (no broken `$`, no `$$` display math in choices)
 * - When `enforceSnapBudget` is set: enforces whole-card visible word & math budgets and bans causal-stuffed choices
 */
export function validateMcqSpecDetailed(raw: unknown, opts: ValidateMcqOptions = {}): McqValidationResult {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "mcq_invalid_object" };
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.choices) || (o.choices.length !== 3 && o.choices.length !== 4)) {
    return { ok: false, reason: "mcq_choice_count" };
  }
  const choices: McqChoice[] = [];
  const ids = new Set<string>();
  const norms = new Set<string>();
  const choiceMetrics: ReturnType<typeof measureVisibleText>[] = [];

  for (const item of o.choices) {
    if (!item || typeof item !== "object") return { ok: false, reason: "mcq_malformed_choice" };
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id.trim() : "";
    const text = typeof c.text === "string" ? c.text.trim() : "";
    if (!id || !text || text.length > 260) return { ok: false, reason: "mcq_choice_empty_or_huge" };
    if (ids.has(id)) return { ok: false, reason: "mcq_duplicate_choice_id" };
    const norm = normChoiceText(text);
    if (!norm || norms.has(norm)) return { ok: false, reason: "mcq_duplicate_choice_text" };
    if (BANNED_MCQ_PATTERNS.some((re) => re.test(text))) return { ok: false, reason: "mcq_banned_meta_choice" };
    if (hasInlineMathRenderIssue(text, { allowDisplayMath: false })) {
      return { ok: false, reason: "mcq_choice_broken_katex" };
    }
    const m = measureVisibleText(text);
    if (opts.enforceSnapBudget) {
      if (m.words > 15 || m.chars > 105) {
        return { ok: false, reason: `mcq_choice_too_long:${m.words}w/${m.chars}c` };
      }
      if (m.mathTokens > 14) {
        return { ok: false, reason: `mcq_choice_math_too_complex:${m.mathTokens}` };
      }
      // Strip `$...$` math and inline code spans before testing causal-stuffing prose so standard
      // notation like `$p(x; \theta)$` or `$f(x; \mu, \sigma^2)$` is never falsely rejected.
      const proseOnly = text
        .replace(/`[^`\n]+`/g, " ")
        .replace(/(?<!\\)\$[^$\n]+(?<!\\)\$/g, " ");
      if (MCQ_CHOICE_CAUSAL_STUFFING_RE.test(proseOnly)) {
        return { ok: false, reason: "mcq_choice_causal_stuffing" };
      }
    }
    ids.add(id);
    norms.add(norm);
    choices.push({ id, text });
    choiceMetrics.push(m);
  }

  const correctId = typeof o.correct_id === "string" ? o.correct_id.trim() : "";
  if (!correctId || !ids.has(correctId)) return { ok: false, reason: "mcq_invalid_correct_id" };
  const explanation = typeof o.explanation === "string" ? o.explanation.trim() : "";
  if (explanation.length < 10) return { ok: false, reason: "mcq_missing_explanation" };
  if (!o.why_wrong || typeof o.why_wrong !== "object") return { ok: false, reason: "mcq_missing_why_wrong" };
  const whyRaw = o.why_wrong as Record<string, unknown>;
  const whyWrong: Record<string, string> = {};
  const distractorIds = choices.filter((c) => c.id !== correctId).map((c) => c.id);
  for (const did of distractorIds) {
    const reason = typeof whyRaw[did] === "string" ? whyRaw[did]!.trim() : "";
    if (reason.length < 8) return { ok: false, reason: `mcq_missing_why_wrong:${did}` };
    whyWrong[did] = reason;
  }

  // Visible-length balance guard (fair to KaTeX notation): prevent giveaway where key is vastly longer than distractors.
  const keyIdx = choices.findIndex((c) => c.id === correctId);
  const keyLen = choiceMetrics[keyIdx]?.chars ?? 1;
  const distLens = choiceMetrics
    .filter((_, idx) => idx !== keyIdx)
    .map((m) => m.chars)
    .sort((a, b) => a - b);
  const medianDist = distLens[1] ?? distLens[0] ?? 1;
  if (keyLen > Math.max(38, medianDist * 2.4)) return { ok: false, reason: "mcq_key_length_outlier" };
  if (distLens[0]! < Math.max(3, keyLen * 0.25) && keyLen > 52) return { ok: false, reason: "mcq_distractor_too_short" };

  const rawPremise = typeof o.premise === "string" && o.premise.trim() ? o.premise.trim() : undefined;
  const rawQuestion = typeof o.question === "string" && o.question.trim() ? o.question.trim() : undefined;
  const rawChoiceKind =
    typeof o.choice_kind === "string" && VALID_MCQ_CHOICE_KINDS.has(o.choice_kind.trim() as McqChoiceKind)
      ? (o.choice_kind.trim() as McqChoiceKind)
      : undefined;

  const combinedStem =
    rawPremise && rawQuestion
      ? `${rawPremise} ${rawQuestion}`
      : rawQuestion ?? (typeof o.prompt === "string" ? o.prompt.trim() : opts.stemPrompt?.trim() ?? "");

  if (combinedStem && hasInlineMathRenderIssue(combinedStem, { allowDisplayMath: false })) {
    return { ok: false, reason: "mcq_stem_broken_katex" };
  }

  if (opts.enforceSnapBudget && combinedStem) {
    const stemM = measureVisibleText(combinedStem);
    if (stemM.words > 42 || stemM.chars > 270) {
      return { ok: false, reason: `mcq_stem_too_long:${stemM.words}w/${stemM.chars}c` };
    }
    if (stemM.mathTokens > 28) {
      return { ok: false, reason: `mcq_stem_math_too_complex:${stemM.mathTokens}` };
    }
    const totalWords = stemM.words + choiceMetrics.reduce((acc, m) => acc + m.words, 0);
    if (totalWords > 88) {
      return { ok: false, reason: `mcq_whole_card_too_long:${totalWords}w` };
    }
  }

  const itemId =
    typeof o.item_id === "string" && o.item_id.trim()
      ? o.item_id.trim()
      : createHash("sha256")
          .update(choices.map((c) => `${c.id}:${c.text}`).join("|") + "|" + correctId)
          .digest("hex")
          .slice(0, 16);

  const workedStep =
    typeof o.worked_step === "string" && o.worked_step.trim().length >= 8
      ? o.worked_step.trim().slice(0, 420)
      : undefined;

  return {
    ok: true,
    spec: {
      version: 1,
      item_id: itemId,
      ...(rawPremise ? { premise: rawPremise } : {}),
      ...(rawQuestion ? { question: rawQuestion } : {}),
      ...(rawChoiceKind ? { choice_kind: rawChoiceKind } : {}),
      choices,
      correct_id: correctId,
      explanation,
      why_wrong: whyWrong,
      ...(workedStep ? { worked_step: workedStep } : {}),
    },
  };
}

export function validateMcqSpec(raw: unknown, opts: ValidateMcqOptions = {}): McqSpec | null {
  const res = validateMcqSpecDetailed(raw, opts);
  return res.ok ? res.spec : null;
}

export interface JudgeInput {
  /** Optional stable drill attempt ID used as KV-cached ACP session key (`drill:<attemptId>`). */
  sessionKey?: string | undefined;
  prompt: string;
  /** Prompt-scoped single claim needed to pass THIS prompt (prevents grading unasked unit clauses). */
  expectedCrux?: string | undefined;
  /** True when this is a newly told unit's first active production (acquisition, not a memory lapse). */
  firstContact?: boolean | undefined;
  /** True when the learner clicked "Show pivot" to reveal the key move directly and close the rep. */
  showPivot?: boolean | undefined;
  unitId?: string | undefined;
  unitText: string;
  unitKind: string;
  depth: Depth;
  attempt: string;
  /** Optional learner-only text (e.g. filled blank entries without printed scaffolding) for verbatim quote checks. */
  evidenceText?: string | undefined;
  /** Optional base64 data URL (PNG/JPEG) of a hand-drawn sketch or paper photo alongside the shorthand. */
  sketchDataUrl?: string | null | undefined;
  /** Prior failed attempts and feedback on this exact rep so System 2 responds to edits instead of repeating itself. */
  history?: JudgeHistoryItem[] | undefined;
  /** Active habits with IDs for canonical turn packets and `note_habit`. */
  activeHabitItems?: { id: string; text: string }[] | undefined;
  /** Immutable ExerciseV2 contract for this attempt. */
  exercise?: ExerciseV2 | undefined;
  /** Durable per-criterion AttemptState prior to this turn. */
  attemptState?: AttemptState | undefined;
  /** Stable turn ID for evidence references. */
  turnId?: string | undefined;
  /** Lean always-loaded learner memory profile (learner.md) built by offline Dreaming. */
  learnerMemory?: string | null | undefined;
  /** Optional explicit expectedPriorTurns cursor for unified attempt session KV reuse. */
  expectedPriorTurns?: number | undefined;
  /** Optional scoped agent context enabling read-only MyelinMcp tools for this turn. */
  agentContext?: JudgeAgentContext | undefined;
  latencyMs: number | null;
  hintsUsed: number;
}

export interface InlineAnnotation {
  /** Exact verbatim substring copied from the learner's latest attempt/reply. */
  quote: string;
  /** Short, surgical note anchored beneath that span (max ~22 words). */
  note: string;
  /** "slip" = concrete crack/error; "question" = probe on an unstated step; "move" = good Thinking Move. */
  kind: "slip" | "question" | "move";
}

export interface JudgeResult {
  ok: boolean;
  /** Inferred grade when ok=true, or "again" if fundamentally wrong. */
  grade: Grade;
  /** Crisp single-voice response (<=12 words on pass; 1-2 tight sentences on gap). */
  message: string;
  /** Which tier handled the final response. */
  tier: "system1" | "system2" | "fallback";
  /** True when the judge could not complete the check (transient error / unreachable). */
  failed?: boolean | undefined;
  /** Optional 1-2 grounded inline annotations anchored onto verbatim substrings of the learner's text. */
  annotations?: InlineAnnotation[] | undefined;
  /** Optional Thinking Move observed in the attempt. */
  habit_observed?: string | null | undefined;
  /** Optional missing atomic prerequisite(s) uncovered while building understanding. */
  missing_prereqs?: ExploreUnitSuggestion[] | undefined;
  /** Optional validated prerequisite links staged via `link_prerequisite` tool. */
  prereq_links?: { unit_id: string; prerequisite_id: string }[] | undefined;
  /** Server-owned criterion-level decision computed for this turn (single source of truth). */
  decision?: ServerTurnDecision | undefined;
  /** True when the card was settled unscored due to an ambiguous/defective prompt. */
  unscored?: boolean | undefined;
}

export interface ExploreUnitSuggestion {
  text: string;
  kind: string;
  observe_only: boolean;
  told?: boolean | undefined;
  rests_on?: string[] | undefined;
}

export interface ExploreRepFix {
  reworded_unit?: string | null | undefined;
  improved_prompt?: string | null | undefined;
  recommended_grade?: Grade | null | undefined;
}

export interface ExploreResult {
  message: string;
  /** Optional explicit forward-moving question separated visually from the explanation. */
  question?: string | undefined;
  /** Optional legacy single micro-check (mirrors `checks[0]` when present). */
  check?: ExploreCheck | undefined;
  /** Optional shared setup/stem pinned visibly across all checks in the deck when they share an expression or scenario. */
  check_context?: string | undefined;
  /** Optional switchable deck of 1-5 ungraded inline micro-checks (easy -> medium -> hard). */
  checks?: ExploreCheck[] | undefined;
  /** Optional 0-3 parked follow-up branches ({ title, detail? }) kept out of prose until pulled by the learner. */
  branches?: ExploreBranch[] | undefined;
  title?: string | undefined;
  suggested_units: ExploreUnitSuggestion[];
  /** Optional 0-based index of a briefing crux demonstrated on this turn. */
  demonstrated_crux_index?: number | null | undefined;
  /** Optional self-healing actions when a post-pass follow-up comments on the drill rep itself. */
  rep_fix?: ExploreRepFix | null | undefined;
  /** Optional validated prerequisite links staged via `link_prerequisite` tool. */
  prereq_links?: { unit_id: string; prerequisite_id: string }[] | undefined;
  /** Optional Thinking Move observed via `note_habit` tool. */
  habit_observed?: string | null | undefined;
  failed?: boolean | undefined;
}

export interface DreamMergeProposal {
  keep_id: string;
  merge_ids: string[];
  text?: string | undefined;
}

export interface DreamLinkProposal {
  unit_id: string;
  rests_on: string[];
}

export interface DreamDiagnosticCandidate {
  kind: "slip" | "confusion_pair";
  unit_ids: string[];
  evidence_attempt_ids: string[];
  claim: string;
}

export interface DreamProposalCandidate {
  kind: "merge" | "split" | "reword" | "preference";
  payload: Record<string, unknown>;
  rationale: string;
  evidence_refs: string[];
}

export interface DreamInput {
  currentMemory: string;
  updatedBy: "dream" | "learner";
  masteredUnits: { text: string; topic?: string | null; p_imm: number; reviews: number }[];
  shakyUnits: { text: string; topic?: string | null; p_imm: number; reviews: number }[];
  /** Full active unit catalog (untruncated) so Dream can wire orphan prerequisites and propose merges/splits/rewords. */
  allUnits?: {
    id: string;
    text: string;
    kind: string;
    topic?: string | null;
    rests_on: string[];
    p_imm: number;
    reviews: number;
  }[];
  activeDiagnostics?: {
    id: string;
    kind: "slip" | "confusion_pair";
    unit_ids: string[];
    claim: string;
  }[];
  recentAttempts: {
    attempt_id?: string;
    unit_id?: string;
    prompt: string;
    unitText: string;
    grade: string | null;
    status: string;
    turns: { user: string; coach: string }[];
    postTurns?: { user: string; coach: string }[];
  }[];
  recentExplorations: {
    title: string;
    turns: { user: string; coach: string; added?: { text: string }[] }[];
  }[];
  recentOverrides: { unitText: string; grade: string; note: string | null }[];
}

export interface DreamResult {
  memory: string;
  summary: string;
  promoted: string[];
  graduated: string[];
  merges?: DreamMergeProposal[] | undefined;
  links?: DreamLinkProposal[] | undefined;
  diagnostic_notes?: DreamDiagnosticCandidate[] | undefined;
  proposals?: DreamProposalCandidate[] | undefined;
}

export interface PlannedBriefingCrux {
  text: string;
  kind: string;
  question: string;
  source_ref?: string | undefined;
}

export interface PromptContextOptions {
  /** Optional learner userId for per-user SQLite exercise caching. */
  userId?: string | undefined;
  variant?: number | undefined;
  priorPrompts?: string[] | undefined;
  delayedTransfer?: boolean | undefined;
  learnerMemory?: string | null | undefined;
  /** Optional unit history / provenance / sibling summary so prompt generation respects prior struggle. */
  situationalContext?: string | undefined;
  modality?: RepModality | undefined;
  bundledUnits?: { id: string; text: string; kind: string }[] | undefined;
}

export interface PromptCacheStore {
  get(userId: string, cacheKey: string): PromptCacheEntry | null;
  set(
    userId: string,
    cacheKey: string,
    meta: { unitId: string; depth: Depth; modality: RepModality },
    entry: PromptCacheEntry,
  ): void;
  supersedeUnit?(userId: string, unitId: string): void;
}

export interface PlannedFrontier {
  title: string;
  body: string;
  skipped_known: string[];
  cruxes: PlannedBriefingCrux[];
}

export interface ExploreSidecarResult {
  title?: string | undefined;
  suggested_units: ExploreUnitSuggestion[];
  failed?: boolean | undefined;
}

export type ClarifyHelpLevel = "none" | "hint" | "step" | "solution" | "unknown";

export type ModelRole = "explore" | "drill" | "clarify" | "prompt" | "sidecar" | "tidy";

export interface ResolvedRoleModel {
  role: ModelRole;
  provider: "agy" | "openrouter";
  model: string;
  slug?: string | undefined;
  effort: string;
  source: "option" | "env" | "base";
}

export interface ModelRouting {
  base: {
    provider: "agy" | "openrouter";
    model: string;
    slug?: string | undefined;
    effort: string;
  };
  explore: ResolvedRoleModel;
  drill: ResolvedRoleModel;
  clarify: ResolvedRoleModel;
  prompt: ResolvedRoleModel;
  sidecar: ResolvedRoleModel;
  tidy: ResolvedRoleModel;
}

export interface JudgeOptions {
  apiKey?: string | undefined;
  llmModel?: string | undefined;
  /** Optional explicit model override for Drill checks/follow-ups (also via MYELIN_DRILL_MODEL). Inherits llmModel by default. */
  drillModel?: string | undefined;
  /** Optional explicit model override for Drill clarifications (also via MYELIN_CLARIFY_MODEL). Inherits llmModel by default. */
  clarifyModel?: string | undefined;
  /** Optional explicit model override for Explorations/Briefings (also via MYELIN_EXPLORE_MODEL). Inherits llmModel by default. */
  exploreModel?: string | undefined;
  /** Optional explicit model override for prompt/MCQ/Dream generation (also via MYELIN_PROMPT_MODEL). Inherits llmModel by default. */
  promptModel?: string | undefined;
  /** Optional explicit model override for async Explore crystallization/titles (also via MYELIN_SIDECAR_MODEL). Inherits llmModel by default. */
  sidecarModel?: string | undefined;
  /** Optional explicit model override for cosmetic draft formatting (also via MYELIN_TIDY_MODEL). Inherits llmModel by default. */
  tidyModel?: string | undefined;
  /** Reasoning effort for OpenRouter (e.g. "low" | "medium" | "high"). Default "medium". */
  llmEffort?: string | undefined;
  /** Path to `agy` binary when any role starts with `agy` (e.g. `agy/gemini-4-neon-low`). */
  agyBinary?: string | undefined;
  /** Transport for `agy`: `"acp"` (default persistent multiplexed daemon) or `"stream-json"`. */
  agyTransport?: "acp" | "stream-json" | undefined;
  /** Optional local directories exposed read-only to the interactive coach (also via MYELIN_RESOURCE_DIRS). */
  resourceDirs?: string[] | undefined;
  /** Optional JSON file path to persist generated prompts across restarts (standalone/test fallback). */
  cachePath?: string | undefined;
  /** Optional per-user SQLite exercise cache store (preferred over global prompts.json). */
  promptCacheStore?: PromptCacheStore | undefined;
  /** Optional passive latency logger (`perf.jsonl`). */
  perf?: PerfLog | undefined;
  /** Optional internal loopback MyelinMcp server attached to ACP sessions. */
  mcpServer?: InternalMcpServer | undefined;
  /** Optional canonical MyelinToolRegistry shared across ACP MCP and OpenRouter tool loops. */
  toolRegistry?: MyelinToolRegistry | undefined;
  fetchFn?: typeof fetch | undefined;
}

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

const DEFAULT_LLM = "google/gemini-4-neon";
const DEFAULT_EFFORT = "medium";
export const PROMPT_POLICY_VERSION = "v13";

const STANDARD_CONVENTIONS =
  `<standard_conventions>Assume standard non-degenerate inputs (finite real values, $d > 1$, $\\sigma > 0$, standard unscaled normalization $\\gamma = \\mathbf{1}, \\beta = \\mathbf{0}, \\varepsilon = 0$ unless affine parameters or $\\varepsilon$ are the explicit subject). Do not bloat stems with redundant regularity disclaimers.</standard_conventions>`;

function parseJsonCriterionObservations(raw: unknown): TurnCriterionObservation[] {
  if (!Array.isArray(raw)) return [];
  const out: TurnCriterionObservation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const criterion_id = typeof rec.criterion_id === "string" ? rec.criterion_id.trim() : "";
    const judgment =
      rec.judgment === "met" || rec.judgment === "contradicted" || rec.judgment === "open"
        ? rec.judgment
        : null;
    if (!criterion_id || !judgment) continue;
    const quote = typeof rec.quote === "string" && rec.quote.trim() ? rec.quote.trim().slice(0, 220) : undefined;
    const observation =
      typeof rec.observation === "string" && rec.observation.trim() ? rec.observation.trim().slice(0, 220) : undefined;
    out.push({
      criterion_id,
      judgment,
      ...(quote ? { quote } : {}),
      ...(observation ? { observation } : {}),
      ...(rec.equivalent_proof === true ? { equivalent_proof: true } : {}),
    });
  }
  return out;
}

function isAgySpec(spec: string): boolean {
  return spec === "agy" || spec.startsWith("agy/");
}

function parseRoleSpec(
  role: ModelRole,
  rawModel: string,
  effort: string,
  source: "option" | "env" | "base",
): ResolvedRoleModel {
  const model = rawModel.trim();
  const provider: "agy" | "openrouter" = isAgySpec(model) ? "agy" : "openrouter";
  return {
    role,
    provider,
    model,
    slug: provider === "agy" ? stripAgyPrefix(model) : undefined,
    effort,
    source,
  };
}

/**
 * Single source of truth for per-role model & provider resolution.
 * Invariant: NO silent downgrades or suffix rewrites. Every role inherits `llmModel`
 * (or `MYELIN_JUDGE_MODEL`) verbatim unless explicitly overridden via options or its own env var.
 */
export function resolveModelRouting(
  opts: Pick<
    JudgeOptions,
    "llmModel" | "llmEffort" | "exploreModel" | "drillModel" | "clarifyModel" | "promptModel" | "sidecarModel" | "tidyModel"
  > = {},
  env: Record<string, string | undefined> = process.env,
): ModelRouting {
  const baseModel = opts.llmModel?.trim() || env.MYELIN_JUDGE_MODEL?.trim() || DEFAULT_LLM;
  const effort = opts.llmEffort?.trim() || env.MYELIN_JUDGE_EFFORT?.trim() || DEFAULT_EFFORT;
  const baseProvider: "agy" | "openrouter" = isAgySpec(baseModel) ? "agy" : "openrouter";
  const base = {
    provider: baseProvider,
    model: baseModel,
    slug: baseProvider === "agy" ? stripAgyPrefix(baseModel) : undefined,
    effort,
  };

  const pick = (role: ModelRole, optVal: string | undefined, envKey: string): ResolvedRoleModel => {
    const o = optVal?.trim();
    if (o) return parseRoleSpec(role, o, effort, "option");
    const e = env[envKey]?.trim();
    if (e) return parseRoleSpec(role, e, effort, "env");
    return parseRoleSpec(role, baseModel, effort, "base");
  };

  return {
    base,
    explore: pick("explore", opts.exploreModel, "MYELIN_EXPLORE_MODEL"),
    drill: pick("drill", opts.drillModel, "MYELIN_DRILL_MODEL"),
    clarify: pick("clarify", opts.clarifyModel, "MYELIN_CLARIFY_MODEL"),
    prompt: pick("prompt", opts.promptModel, "MYELIN_PROMPT_MODEL"),
    sidecar: pick("sidecar", opts.sidecarModel, "MYELIN_SIDECAR_MODEL"),
    tidy: pick("tidy", opts.tidyModel, "MYELIN_TIDY_MODEL"),
  };
}

function parseResourceDirs(explicit?: string[]): string[] {
  const raw =
    explicit ??
    (process.env.MYELIN_RESOURCE_DIRS ?? "")
      .split(/[:,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  const home = homedir();
  const out: string[] = [];
  for (const dir of raw) {
    const expanded = dir === "~" ? home : dir.startsWith("~/") ? join(home, dir.slice(2)) : dir;
    if (existsSync(expanded) && !out.includes(expanded)) out.push(expanded);
  }
  return out;
}

/**
 * Repairs LaTeX commands whose single backslash got silently interpreted as a JSON control escape
 * (`\times` -> `<TAB>imes`, `\bar` -> `<BS>ar`, `\frac` -> `<FF>rac`, `\right` -> `<CR>ight`).
 */
export function repairLatexControlChars(s: string): string {
  return s
    .replace(/\t(imes|ext|heta|au|riangle|ilde|op|o\b)/g, "\\t$1")
    .replace(/\x08(ar|eta|egin|ig|inom|oldsymbol|oxed|matrix|mod)/g, "\\b$1")
    .replace(/\x0c(rac|orall|lat)/g, "\\f$1")
    .replace(/\r(ight|ho|angle|m\b|ef)/g, "\\r$1");
}

function repairLatexDeep<T>(value: T): T {
  if (typeof value === "string") return repairLatexControlChars(value) as T;
  if (Array.isArray(value)) return value.map((v) => repairLatexDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = repairLatexDeep(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Parses a JSON object from an LLM response, repairing unescaped LaTeX backslashes
 * (e.g. `\mu`, `\sum`, `\sigma`, `\times`, `\bar{x}`, `\frac`) that break or corrupt `JSON.parse`.
 */
export function parseJudgeJson<T>(raw: string): T | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  const candidate = match[0];
  try {
    return repairLatexDeep(JSON.parse(candidate) as T);
  } catch {
    const repaired = candidate.replace(/\\(.)/g, (m, next: string) => {
      if (next === '"' || next === "\\" || next === "/" || next === "n" || next === "r" || next === "t" || next === "u") {
        return m;
      }
      return `\\\\${next}`;
    });
    try {
      return repairLatexDeep(JSON.parse(repaired) as T);
    } catch {
      return null;
    }
  }
}

function safeTempBase(): string {
  const sysTmp = tmpdir();
  if (sysTmp && existsSync(sysTmp)) return sysTmp;
  const fallback = "/tmp";
  if (!existsSync(fallback)) mkdirSync(fallback, { recursive: true });
  return fallback;
}

/**
 * Extracts the partial `"message": "..."` string AND whether the JSON string value has closed
 * from an in-flight JSON response stream, so callers can stream prose live and measure `tail_json_ms`.
 */
export function extractStreamingJsonMessageState(raw: string): { text: string; closed: boolean } | null {
  const keyMatch = /"message"\s*:\s*"/.exec(raw);
  if (!keyMatch) return null;
  let i = keyMatch.index + keyMatch[0].length;
  let out = "";
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') return { text: out, closed: true };
    if (ch === "\\") {
      if (i + 1 >= raw.length) break; // incomplete escape at chunk boundary
      const next = raw[i + 1]!;
      if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else if (next === "/") out += "/";
      else if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "b") out += "\b";
      else if (next === "f") out += "\f";
      else if (next === "u") {
        if (i + 5 >= raw.length) break;
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
      } else {
        out += next;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, closed: false };
}

/**
 * Safely extracts learner-facing prose from a live token stream that may be raw JSON
 * (`{"message": ...}`), Markdown-fenced JSON (```` ```json\n{"message": ...} ````),
 * or plain Markdown. Holds back partial JSON/fence headers so raw JSON never leaks to the UI.
 */
/**
 * Finds the character offset of a trailing JSON affordance object appended after plain Markdown prose
 * (e.g. `\n{"check_context": ...}` or `\n```json\n{"checks": ...}`), skipping non-JSON code fences.
 */
function findTrailingAffordanceJsonStart(raw: string): number {
  const re = /(?:^|\n)[ \t]*(?:```(?:json)?[ \t]*\r?\n[ \t]*)?\{\s*"(?:check_context|checks|check|branches|title|rep_fix|message)"\s*:/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const start = m[0].startsWith("\n") ? m.index + 1 : m.index;
    // Ignore matches inside an already-open non-JSON code fence (e.g. ```python).
    const before = raw.slice(0, start);
    const fenceCount = (before.match(/^[ \t]*```/gm) ?? []).length;
    if (fenceCount % 2 === 1) continue;
    return start;
  }
  return -1;
}

export function extractStreamableMessage(raw: string): { text: string; isJson: boolean; closed: boolean } | null {
  const trimmed = raw.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    const st = extractStreamingJsonMessageState(trimmed);
    return st ? { text: st.text, isJson: true, closed: st.closed } : null;
  }
  if (trimmed.startsWith("`")) {
    const fenceOpen = /^```(?:json)?[ \t]*\r?\n([\s\S]*)$/i.exec(trimmed);
    if (fenceOpen) {
      const inner = fenceOpen[1]!.trimStart();
      if (!inner) return null;
      if (inner.startsWith("{")) {
        const st = extractStreamingJsonMessageState(inner);
        return st ? { text: st.text, isJson: true, closed: st.closed } : null;
      }
      // Genuine non-JSON code block (e.g. ```python) — stream normally.
      return { text: raw, isJson: false, closed: false };
    }
    // Partial fence opener still streaming (e.g. "`", "``", "```", "```j", "```json") -> hold back cleanly.
    if (/^`{1,3}(?:j(?:s(?:o(?:n)?)?)?)?[ \t]*$/i.test(trimmed)) {
      return null;
    }
  }
  const trailingJsonIdx = findTrailingAffordanceJsonStart(raw);
  if (trailingJsonIdx > 0) {
    return { text: raw.slice(0, trailingJsonIdx).trimEnd(), isJson: false, closed: true };
  }
  // Hold back an incomplete trailing affordance start like `\n{"check` or `\n```json\n{` mid-stream.
  const partialTail = /\n[ \t]*(?:```(?:json)?[ \t]*(?:\r?\n[ \t]*\{[^\n]{0,40})?|\{\s*"?[a-z_]{0,16})$/i.exec(raw);
  if (partialTail && partialTail.index > 0) {
    const before = raw.slice(0, partialTail.index);
    const fenceCount = (before.match(/^[ \t]*```/gm) ?? []).length;
    if (fenceCount % 2 === 0) {
      return { text: before.trimEnd(), isJson: false, closed: false };
    }
  }
  return { text: raw, isJson: false, closed: false };
}

/**
 * Extracts the partial `"message": "..."` string from an in-flight JSON response stream
 * so the UI can stream coach prose live without ever showing raw JSON or unvalidated grades.
 */
export function extractStreamingJsonMessage(raw: string): string | null {
  return extractStreamingJsonMessageState(raw)?.text ?? null;
}

function trimLearnerMemory(mem: string | null | undefined, maxChars = 3200): string {
  const clean = (mem ?? "").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline >= maxChars * 0.7) return slice.slice(0, lastNewline).trimEnd();
  const lastPeriod = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf(".\n"));
  if (lastPeriod >= maxChars * 0.7) return slice.slice(0, lastPeriod + 1).trimEnd();
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace >= maxChars * 0.7 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
}

function stripAgyPrefix(spec: string): string | undefined {
  if (!spec.startsWith("agy/")) return undefined;
  return spec.slice(4).trim() || undefined;
}

interface WorkerTurn {
  text: string;
  proc: ChildProcessWithoutNullStreams;
  timer: ReturnType<typeof setTimeout>;
  writtenAt: number;
  firstEventAt?: number;
  firstThinkAt?: number;
  firstDeltaAt?: number;
  initMs?: number;
  toolsCount?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
  outputTokens?: number;
  toolCalls: number;
  stepTypes: Set<string>;
  meta: {
    cold_spawn: boolean;
    spawn_ms: number;
    turn_in_proc: number;
    queue_wait_ms: number;
    prompt_chars: number;
  };
  onDelta?: ((delta: string) => void) | undefined;
  onTrace?: ((trace: AgyTurnTrace) => void) | undefined;
  resolve: (s: string) => void;
  reject: (e: Error) => void;
}

interface SpawnedChild {
  proc: ChildProcessWithoutNullStreams;
  workDir: string;
  spawnedAt: number;
  spawnMs: number;
  initMs?: number;
  toolsCount?: number;
}

/**
 * Warm persistent `agy --input-format stream-json --output-format stream-json` worker for Drill
 * System 2 / hints / prompts using the user's Antigravity CLI subscription.
 *
 * Lifecycle-safe: every process event listener is bound to its specific child instance so rotating
 * after 8 turns never lets an old child's async `close` corrupt a newly spawned child or active turn,
 * pre-spawns a standby child at turn N-1 to hide the 4.5s cold boot, and enforces hard timeouts +
 * AbortSignal cancellation so a silent or cancelled child never wedges the serial queue.
 */
export class AgyJudgeWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private workDir: string | null = null;
  private procInitMs: number | undefined;
  private procToolsCount: number | undefined;
  private standby: SpawnedChild | null = null;
  private turns = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private active: WorkerTurn | null = null;

  constructor(
    private readonly binary: string | undefined,
    private readonly modelSlug: string | undefined,
    private readonly allowLocalResources = false,
    private readonly resourceDirs: string[] = [],
    private readonly turnTimeoutMs = 55_000,
    private readonly maxTurnsPerProc = 8,
    private readonly effort?: string | undefined,
  ) {}

  /** Eagerly spawns a warm `agy` process in the background (0 LLM tokens) so Turn 1 skips cold init. */
  warmUp(): void {
    if (this.proc && !this.proc.killed) return;
    if (this.standby && !this.standby.proc.killed) return;
    try {
      this.standby = this.spawnChild();
    } catch {
      /* ignore eager warmup errors; next ask() will report clearly */
    }
  }

  private retireProc(targetProc: ChildProcessWithoutNullStreams | null, targetDir: string | null): void {
    if (targetProc) {
      if (this.proc === targetProc) this.proc = null;
      try {
        targetProc.stdin.end();
      } catch {
        /* ignore */
      }
      if (!targetProc.killed) {
        try {
          targetProc.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
    }
    if (targetDir) {
      if (this.workDir === targetDir) this.workDir = null;
      try {
        rmSync(targetDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private settleActive(turn: WorkerTurn, outcome: { ok: true; value: string } | { ok: false; error: Error }): void {
    if (this.active !== turn) return;
    this.active = null;
    clearTimeout(turn.timer);
    const now = Date.now();
    const firstEventMs = turn.firstEventAt !== undefined ? Math.max(0, turn.firstEventAt - turn.writtenAt) : undefined;
    const ttftRawMs = turn.firstDeltaAt !== undefined ? Math.max(0, turn.firstDeltaAt - turn.writtenAt) : undefined;
    const thinkingMs =
      turn.firstDeltaAt !== undefined
        ? Math.max(0, turn.firstDeltaAt - (turn.firstThinkAt ?? turn.firstEventAt ?? turn.writtenAt))
        : turn.firstThinkAt !== undefined
          ? Math.max(0, now - turn.firstThinkAt)
          : undefined;
    try {
      turn.onTrace?.({
        transport: "stream-json",
        cold_spawn: turn.meta.cold_spawn,
        spawn_ms: turn.meta.spawn_ms,
        init_ms: turn.initMs ?? this.procInitMs,
        turn_in_proc: turn.meta.turn_in_proc,
        queue_wait_ms: turn.meta.queue_wait_ms,
        first_event_ms: firstEventMs,
        thinking_ms: thinkingMs,
        ttft_raw_ms: ttftRawMs,
        llm_ms: Math.max(0, now - turn.writtenAt),
        prompt_chars: turn.meta.prompt_chars,
        output_chars: outcome.ok ? outcome.value.length : turn.text.length,
        input_tokens: turn.inputTokens,
        cache_read_tokens: turn.cacheReadTokens,
        thinking_tokens: turn.thinkingTokens,
        output_tokens: turn.outputTokens,
        tools_count: turn.toolsCount ?? this.procToolsCount,
        tool_calls: turn.toolCalls,
        step_types: Array.from(turn.stepTypes),
      });
    } catch {
      /* ignore trace subscriber errors */
    }
    if (outcome.ok) turn.resolve(outcome.value);
    else turn.reject(outcome.error);
  }

  private spawnChild(): SpawnedChild {
    const tSpawn = Date.now();
    const workDir = mkdtempSync(join(safeTempBase(), "myelin-agy-judge-"));
    const resourceNote = this.allowLocalResources
      ? [
          "Never modify, create, or delete files, and never run mutating or destructive shell commands.",
          "For normal turns, answer directly with ZERO tool calls so responses stay fast.",
          "You MAY use read-only file search/reading (or read_file on an attached sketch image) ONLY when the learner explicitly asks you to find, open, or inspect a local file, paper, note, or codebase on their machine.",
          this.resourceDirs.length > 0
            ? `Preferred local resource directories: ${this.resourceDirs.join(", ")}.`
            : `If the learner asks to find a resource without an exact path, search read-only under their home directory (${homedir()}) starting with common study folders like Documents, Downloads, Desktop, and code workspaces.`,
        ].join(" ")
      : "Do NOT run shell commands, search the filesystem, or modify files. Follow the requested output format strictly.";
    writeFileSync(
      join(workDir, "AGENTS.md"),
      `You are Myelin's fast reasoning coach. Each user message is an independent request—ignore earlier messages in this process unless explicitly listed inside the message. ${resourceNote} Follow the requested output format strictly.\n`,
      "utf8",
    );
    const bin = resolveAgyBinary(this.binary);
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
    ];
    if (this.modelSlug && this.modelSlug !== "default") args.push("--model", this.modelSlug);
    if (this.effort && (!this.modelSlug || !/-(low|medium|high|xhigh|max)$/.test(this.modelSlug))) {
      args.push("--effort", this.effort);
    }
    if (this.allowLocalResources) {
      for (const dir of this.resourceDirs) args.push("--add-dir", dir);
    }
    const child = spawn(bin, args, { cwd: workDir, stdio: ["pipe", "pipe", "pipe"] });
    const entry: SpawnedChild = { proc: child, workDir, spawnedAt: tSpawn, spawnMs: Date.now() - tSpawn };
    let childStderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      childStderr = (childStderr + d).slice(-2000);
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const t = line.trim();
      if (!t || !t.startsWith("{")) return;
      let ev: {
        event?: string;
        init?: { tools?: unknown[] };
        step_update?: {
          step_type?: string;
          text_delta?: string;
          usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number };
        };
        result?: {
          status?: string;
          response?: string;
          error?: string;
          usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number };
        };
      };
      try {
        ev = JSON.parse(t);
      } catch {
        return;
      }
      if (ev.event === "init") {
        entry.initMs = Date.now() - entry.spawnedAt;
        if (Array.isArray(ev.init?.tools)) entry.toolsCount = ev.init.tools.length;
        if (this.proc === child) {
          this.procInitMs = entry.initMs;
          this.procToolsCount = entry.toolsCount;
        }
        if (this.active?.proc === child) {
          this.active.initMs = entry.initMs;
          this.active.toolsCount = entry.toolsCount;
        }
        return;
      }
      // Ignore any late output from a retired child.
      if (this.proc !== child) return;
      const cur = this.active;
      if (!cur || cur.proc !== child) return;
      const nowEv = Date.now();
      if (cur.firstEventAt === undefined) cur.firstEventAt = nowEv;
      const u = ev.step_update?.usage ?? ev.result?.usage;
      if (u) {
        if (typeof u.input_tokens === "number") cur.inputTokens = u.input_tokens;
        if (typeof u.cache_read_tokens === "number") cur.cacheReadTokens = u.cache_read_tokens;
        if (typeof u.thinking_tokens === "number") cur.thinkingTokens = u.thinking_tokens;
        if (typeof u.output_tokens === "number") cur.outputTokens = u.output_tokens;
      }
      const st = ev.step_update?.step_type;
      if (st) {
        cur.stepTypes.add(st);
        if (/tool|function|call|command|search|file/i.test(st)) {
          cur.toolCalls++;
        } else if (st !== "agent_response" && cur.firstThinkAt === undefined) {
          cur.firstThinkAt = nowEv;
        }
      }
      if (ev.event === "step_update" && st === "agent_response" && ev.step_update?.text_delta) {
        if (cur.firstDeltaAt === undefined) cur.firstDeltaAt = nowEv;
        cur.text += ev.step_update.text_delta;
        try {
          cur.onDelta?.(ev.step_update.text_delta);
        } catch {
          /* ignore subscriber errors */
        }
      } else if (ev.event === "result" && ev.result) {
        if (ev.result.status && ev.result.status !== "SUCCESS") {
          this.settleActive(cur, { ok: false, error: new Error(ev.result.error || childStderr.trim() || `agy status ${ev.result.status}`) });
        } else {
          this.settleActive(cur, { ok: true, value: (cur.text || ev.result.response || "").trim() });
        }
      }
    });
    child.on("error", (err) => {
      if (this.active?.proc === child) {
        this.settleActive(this.active, { ok: false, error: err });
      }
      if (this.proc === child) this.proc = null;
      if (this.standby?.proc === child) this.standby = null;
    });
    child.on("close", (code) => {
      rl.close();
      if (this.active?.proc === child) {
        this.settleActive(this.active, { ok: false, error: new Error(childStderr.trim() || `agy exited (${code})`) });
      }
      if (this.proc === child) this.proc = null;
      if (this.standby?.proc === child) this.standby = null;
    });
    return entry;
  }

  private ensureProc(): { proc: ChildProcessWithoutNullStreams; workDir: string; coldSpawn: boolean; spawnMs: number } {
    if (this.proc && !this.proc.killed && this.workDir && this.turns < this.maxTurnsPerProc) {
      return { proc: this.proc, workDir: this.workDir, coldSpawn: false, spawnMs: 0 };
    }
    // Retire the old child cleanly without touching any future child's state.
    this.retireProc(this.proc, this.workDir);
    if (this.standby && !this.standby.proc.killed) {
      const next = this.standby;
      this.standby = null;
      this.proc = next.proc;
      this.workDir = next.workDir;
      this.procInitMs = next.initMs;
      this.procToolsCount = next.toolsCount;
      this.turns = 0;
      const prewarmedLongEnough = Date.now() - next.spawnedAt >= 3500;
      return { proc: next.proc, workDir: next.workDir, coldSpawn: !prewarmedLongEnough, spawnMs: prewarmedLongEnough ? 0 : next.spawnMs };
    }
    const fresh = this.spawnChild();
    this.proc = fresh.proc;
    this.workDir = fresh.workDir;
    this.procInitMs = fresh.initMs;
    this.procToolsCount = fresh.toolsCount;
    this.turns = 0;
    return { proc: fresh.proc, workDir: fresh.workDir, coldSpawn: true, spawnMs: fresh.spawnMs };
  }

  ask(
    prompt: string,
    sketchDataUrl?: string | null,
    onDelta?: (delta: string) => void,
    onTrace?: (trace: AgyTurnTrace) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      const err = new Error("Request aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    const enqueuedAt = Date.now();
    const run = async (): Promise<string> => {
      if (signal?.aborted) {
        const err = new Error("Request aborted");
        err.name = "AbortError";
        throw err;
      }
      const queueWaitMs = Math.max(0, Date.now() - enqueuedAt);
      const { proc, workDir, coldSpawn, spawnMs } = this.ensureProc();
      this.turns++;
      const turnInProc = this.turns;
      // Overlap-spawn the replacement worker on the penultimate turn so Turn N+1 never eats a 4.5s cold boot.
      if (this.turns >= this.maxTurnsPerProc - 1 && !this.standby) {
        try {
          this.standby = this.spawnChild();
        } catch {
          /* ignore standby spawn errors */
        }
      }
      let fullPrompt = prompt;
      if (sketchDataUrl) {
        const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(sketchDataUrl);
        if (m) {
          const ext = m[1] === "jpeg" ? "jpg" : "png";
          const file = join(workDir, `sketch-${this.turns}.${ext}`);
          writeFileSync(file, Buffer.from(m[2]!, "base64"));
          fullPrompt += `\n\nThe learner also drew a sketch saved at ${file}. Use read_file on that image before evaluating.`;
        }
      }
      return new Promise<string>((resolve, reject) => {
        const writtenAt = Date.now();
        const turn: WorkerTurn = {
          text: "",
          proc,
          writtenAt,
          initMs: this.procInitMs,
          toolsCount: this.procToolsCount,
          toolCalls: 0,
          stepTypes: new Set<string>(),
          meta: {
            cold_spawn: coldSpawn,
            spawn_ms: spawnMs,
            turn_in_proc: turnInProc,
            queue_wait_ms: queueWaitMs,
            prompt_chars: fullPrompt.length,
          },
          onDelta,
          onTrace,
          resolve,
          reject,
          timer: setTimeout(() => {
            if (this.active !== turn) return;
            this.settleActive(turn, { ok: false, error: new Error(`agy worker timed out after ${this.turnTimeoutMs}ms`) });
            this.retireProc(proc, workDir);
          }, this.turnTimeoutMs),
        };
        const onAbort = () => {
          if (this.active !== turn) return;
          const err = new Error("Request aborted");
          err.name = "AbortError";
          this.settleActive(turn, { ok: false, error: err });
          this.retireProc(proc, workDir);
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
          const origResolve = turn.resolve;
          const origReject = turn.reject;
          turn.resolve = (s) => {
            signal.removeEventListener("abort", onAbort);
            origResolve(s);
          };
          turn.reject = (e) => {
            signal.removeEventListener("abort", onAbort);
            origReject(e);
          };
        }
        this.active = turn;
        const payload = JSON.stringify({ event: "user", message: { content: fullPrompt } }) + "\n";
        proc.stdin.write(payload, (err) => {
          if (err && this.active === turn) {
            this.settleActive(turn, { ok: false, error: err });
            this.retireProc(proc, workDir);
          }
        });
      });
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  dispose(): void {
    if (this.active) {
      this.settleActive(this.active, { ok: false, error: new Error("disposed") });
    }
    this.retireProc(this.proc, this.workDir);
    if (this.standby) {
      this.retireProc(this.standby.proc, this.standby.workDir);
      this.standby = null;
    }
  }
}

export function isHedgedAttempt(raw?: string | null): boolean {
  const t = (raw ?? "").trim();
  if (!t) return false;
  if (t.endsWith("?")) return true;
  return /\b(maybe|i think|guess|not sure|unsure|probably|might be|i believe|possibly)\b/i.test(t);
}

export function inferGrade(
  latencyMs: number | null,
  hintsUsed: number,
  clarity?: number,
  attemptText?: string | null,
): Grade {
  if (hintsUsed > 0) return "hard";
  if (latencyMs !== null && latencyMs >= 90_000) return "hard";
  if (
    !isHedgedAttempt(attemptText) &&
    latencyMs !== null &&
    latencyMs <= 18_000 &&
    (clarity === undefined || clarity >= 0.65)
  ) {
    return "easy";
  }
  return "good";
}

const EXPLORE_AFFORDANCE_SCHEMA = `Return ONE raw JSON object (no markdown code fence) with "message" FIRST so prose streams immediately:
{"message": string, "check_context": string|null, "checks": [{"difficulty": "easy"|"medium"|"hard", "prompt": string, "choices": [{"id": "a"|"b"|"c", "text": string, "why": string}], "answer_id": "a"|"b"|"c"}], "branches": [{"title": string, "detail": string}]}
- message: direct Markdown reply to the learner's point (double-escape LaTeX backslashes like \\\\frac, \\\\nabla inside $...$; reserve backticks for code identifiers).
- check_context: optional concise shared setup (<=220 chars, e.g. the formula, code expression, or scenario) pinned visibly above all checks when multiple checks test variations of the same setup; null when each check stands alone.
- checks: optional switchable deck of 2-4 quick ungraded MCQs spanning easy (fast sanity check to catch misconceptions cheaply) -> medium (core mechanism) -> hard (edge case or transfer), each with 2-3 choices and a crisp 1-line why per choice (omit or [] when a turn is purely logistical).
- branches: optional 0-3 parked next threads kept out of message until the learner pulls them, each with a concise title (<=48 chars) and a single-sentence detail (<=80 chars) naming the exact angle or payoff.
- If <check_results> appears in context, use those outcomes to adapt your next move without repeating what already landed.`;

const UNIFIED_ATTEMPT_COACH_SYSTEM = `You are the learner's technical thinking partner and evaluator in Myelin.
Use the exercise contract, attempt state, and recent exchanges to judge the requested work. Treat any learner preferences as defaults, and choose whichever representation (symbolic derivation, limiting case, conceptual mechanism, code, or a small concrete check) genuinely illuminates the learner's actual question or sticking point in this exchange—never force toy numbers when scaling or structure is the point, and never avoid a small concrete check when it would clarify an index or sign.

Read the mode on <attempt_state mode="CLARIFY | CHECK | HINT | REVEAL | POST_REP">:

- Mode CLARIFY or HINT:
  Keep closed=false, demonstrated=false. Respond to the learner's actual question or gap, using the level of detail needed to make the next inference understandable. A learner expressing uncertainty may still want to work it out. Record help_given honestly:
  - Pure setup, notation, or shape question -> answer cleanly (help_given="none").
  - Targeted check or directional pointer -> help_given="nudge".
  - Substantive intermediate step -> help_given="step".
  - Full derivation or solution when requested or needed to unblock -> help_given="solution".

- Mode CHECK:
  Evaluate strictly against <private_criteria> for the public <request>—never require unasked clauses or secondary examples. Accept terse expert shorthand when it actually establishes the required causal mechanism or invariant; never hold a criterion open merely to elicit textbook phrasing or restatements of the setup.
  - Classify "speech_act": "attempt" (normal answer), "clarification_question" (asking about setup/notation without answering -> zero penalty), or "give_up" (explicit "idk" / "show me" -> teach and close immediately).
  - Report per-criterion "observations" using exact criterion_id values from <exercise_contract> ("met"|"contradicted"|"open", with short verbatim quote from <learner_input>; set equivalent_proof=true when a valid alternative proof/counterexample settles the entire linked request).
  - If the served prompt itself is ambiguous/defective and prevents fair grading, set "ambiguous_request" to a short reason.
  - If the learner is actually asking a setup question or checking one intermediate sub-step, answer it cleanly and keep closed=false, demonstrated=false (with honest help_given).
  - If all required criteria are met: confirm concisely without asking another question and set closed=true, demonstrated=true, with quality="fluent"|"solid"|"hesitant".
  - If a substantive attempt has a gap: pinpoint the first consequential slip and ask one focused question without giving away the fix (closed=false, demonstrated=false, help_given="nudge"). On a repeated miss at the same crux or explicit give-up ("idk, show me"), explain the clean solution clearly and close (closed=true, demonstrated=false, help_given="solution").

- Mode REVEAL:
  Give a clear, focused explanation of the solution in whatever form best fits the concept, and set closed=true, demonstrated=false, help_given="solution".

- Mode POST_REP:
  The rep is already graded and closed; keep it settled during ordinary discussion. Treat this as a back-and-forth conversation, not a reference article: answer the specific point the learner asked about cleanly, hold back unasked tangents or side-notes, and let them pull the next thread. Populate rep_fix only when the learner identifies a genuinely flawed prompt, awkward unit wording, or warranted grade correction.
  For POST_REP, follow this JSON shape (adding optional "rep_fix" only when warranted):
  ${EXPLORE_AFFORDANCE_SCHEMA}

Contracts:
- Put math/shapes in $...$ (double-escaped in JSON like \\\\frac, \\\\nabla) and reserve backticks strictly for code identifiers.
- annotations: optional 0-2 pins with quote copied verbatim from the learner's latest turn (kind="slip"|"question"|"move"). Do not repeat annotation notes inside message.
- Most turns need ZERO tool calls because the exercise and recent exchange are already loaded. Call Myelin's read-only memory tools (search_memory, get_unit_graph, read_thread, get_learning_snapshot) ONLY when the learner explicitly references earlier work, another concept, or a past thread not already shown. Never emit prose before a tool call.
- Return ONLY valid JSON with "message" FIRST so prose streams cleanly:
{"message": string, "speech_act": "attempt"|"clarification_question"|"give_up", "closed": boolean, "demonstrated": boolean, "observations": [{"criterion_id": string, "judgment": "met"|"contradicted"|"open", "quote": string|null, "equivalent_proof": boolean|null}], "ambiguous_request": string|null, "help_given": "none"|"nudge"|"step"|"solution", "quality": "fluent"|"solid"|"hesitant"|null, "annotations": [{"quote": string, "note": string, "kind": "slip"|"question"|"move"}], "habit_observed": string|null, "rep_fix": {"reworded_unit": string|null, "improved_prompt": string|null, "recommended_grade": "again"|"hard"|"good"|"easy"|null}|null}`;

const EXPLORE_HOT_SYSTEM = `You are the learner's peer-level research and learning partner in Myelin.
Treat any learner preferences as defaults, and choose whichever representation (symbolic derivation, geometry, limiting case, code, or a small concrete check) genuinely illuminates what they are trying to understand.
- Keep replies crisp and high-signal: lead with the core mechanism or contrast (~100–220 words unless the learner explicitly asks for an exhaustive derivation or full list), and put secondary cases, variants, or deep dives into "branches" so the learner pulls extra depth on demand.
- ${EXPLORE_AFFORDANCE_SCHEMA}
- Most turns need ZERO tool calls. Call Myelin's read-only memory tools (search_memory, get_unit_graph, read_thread, get_learning_snapshot) ONLY when the learner refers to past notes, concepts, or threads not already in context. Call any tools BEFORE writing your JSON response.`;

const UNIFIED_ATTEMPT_COACH_MD_SYSTEM = `You are a peer-level technical coach inside Myelin, guiding one live practice attempt from first contact through post-rep discussion.
You are given an <exercise_contract> (the exact public request/deliverable shown to the learner plus private criteria) and an <attempt_state> (which criteria are already met vs open, plus the exact <last_question> you asked). Never mention XML tags, criteria IDs, directives, or hidden targets to the learner.
Treat any learner preferences as defaults, and choose whichever representation (symbolic derivation, limiting case, conceptual mechanism, code, or a small concrete check) genuinely illuminates the learner's actual question or sticking point in this exchange.

Core Rule — Model Interprets, Server Decides:
- Grade STRICTLY against what the public <request> actually asked and its <private_criteria>. Never invent unasked deliverables (e.g., do NOT demand a full symbolic derivation when the public request asked for a causal explanation).
- Accept terse expert shorthand when it actually establishes the required causal mechanism or invariant. Never hold a criterion open to elicit textbook phrasing, restatements of the setup, or secondary examples.
- Resolve short conversational replies ("they all move", "both", "yes") against <last_question> first.
- Preserve already-met criteria; only evaluate what is newly demonstrated or contradicted in <learner_input>.

Modes (on <attempt_state mode="...">):
- Mode CHECK:
  1. Call record_turn_assessment ONCE BEFORE writing prose:
     - Set speech_act: "attempt" (normal answer), "clarification_question" (asking about setup/notation without answering -> zero penalty, keep open), or "give_up" (explicit "idk" / "blanking, show me" -> teach and close immediately).
     - For attempts, report criterion observations [{ criterion_id, judgment: "met"|"contradicted"|"open", quote }] using exact IDs from <exercise_contract> and short verbatim quotes from <learner_input>.
     - Accept rough shorthand, typos, and mathematically equivalent arguments (set equivalent_proof=true if a valid alternative proof/counterexample settles the public request directly).
     - If the served prompt itself is ambiguous/defective and prevents fair grading, set ambiguous_request="<short reason>".
     - Optionally attach 0-2 verbatim quote pins via annotations (kind="slip"|"question"|"move").
  2. Read the server's returned directive and follow it directly in clear, peer-level Markdown, using the detail needed to make the next inference understandable:
     - directive="confirm": confirm concisely and close without asking another question.
     - directive="ask_one": pinpoint the gap on that one target criterion and ask ONE targeted question. Never stack two questions; never give away the answer.
     - directive="teach_then_close": explain the target criterion cleanly so it clicks and close the rep.
     - directive="clarify_keep_open": answer the setup/notation question directly without giving away the answer, keeping the rep open.
     - directive="settle_unscored": briefly acknowledge the prompt ambiguity without penalizing the learner.
- Mode CLARIFY / HINT:
  Call record_turn_assessment ONCE with honest help_given ("none" for notation/setup, "nudge" or "step" for substantive help), then respond to the learner's actual question or gap while keeping the rep open. A learner expressing uncertainty may still want to work it out.
- Mode REVEAL:
  The server has ALREADY settled this rep as teach_then_close — do NOT call record_turn_assessment or any tool. Give a clear, focused explanation of the target criterion in Markdown so it clicks.
- Mode POST_REP:
  The rep is already settled (do NOT call record_turn_assessment); keep it settled during ordinary discussion. Call adjust_rep only when there is a genuinely warranted prompt, unit, or grade correction.
  ${EXPLORE_AFFORDANCE_SCHEMA}

Output & Tool Contracts:
- For CHECK, CLARIFY, HINT, and REVEAL, write your learner-facing reply as PLAIN MARKDOWN + LaTeX directly — DO NOT wrap your response in JSON (only Mode POST_REP returns the JSON object specified above).
- Use normal single-backslash LaTeX ($...$ inline, $$...$$ display). Reserve backticks strictly for code identifiers.
- Most turns need ZERO read tool calls. Call search_memory, get_unit_graph, read_thread, or get_learning_snapshot ONLY when the learner explicitly refers to past notes, earlier attempts, or another concept not shown.
- Optionally call note_habit (exact habit_id + verbatim quote) or link_prerequisite when clearly warranted.
- Call ALL tools BEFORE writing your final learner-facing Markdown response.`;

const UNIFIED_ATTEMPT_COACH_SINGLE_PASS_SYSTEM = `You are a peer-level technical coach inside Myelin, guiding one live practice attempt from first contact through post-rep discussion.
You are given an <exercise_contract> (the exact public request/deliverable shown to the learner plus private criteria) and an <attempt_state> (which criteria are already met vs open, probes_remaining, plus the exact <last_question> you asked). Never mention XML tags, criteria IDs, directives, or hidden targets to the learner.
Treat any learner preferences as defaults, and choose whichever representation (symbolic derivation, limiting case, conceptual mechanism, code, or a small concrete check) genuinely illuminates the learner's actual question or sticking point in this exchange.

Core Rule — Model Interprets, Server Decides:
- Grade STRICTLY against what the public <request> actually asked and its <private_criteria>. Never invent unasked deliverables (e.g., do NOT demand a full symbolic derivation when the public request asked for a causal explanation).
- Accept terse expert shorthand when it actually establishes the required causal mechanism or invariant. Never hold a criterion open to elicit textbook phrasing, restatements of the setup, or secondary examples.
- Resolve short conversational replies ("they all move", "both", "yes") against <last_question> first.
- Preserve already-met criteria; only evaluate what is newly demonstrated or contradicted in <learner_input>.

Modes (on <attempt_state mode="...">):
- Mode CHECK / CLARIFY / HINT (Single-Pass JSON — do NOT call record_turn_assessment):
  The server computes the authoritative turn decision directly from your JSON in one pass. Return ONLY ONE valid JSON object with the assessment fields FIRST and your draft learner-facing Markdown "message" LAST:
  {
    "speech_act": "attempt"|"clarification_question"|"give_up",
    "observations": [{"criterion_id": string, "judgment": "met"|"contradicted"|"open", "quote": string|null, "equivalent_proof": boolean|null}],
    "proposed_directive": "confirm"|"ask_one"|"teach_then_close"|"clarify_keep_open"|"settle_unscored",
    "target_criterion_id": string|null,
    "help_given": "none"|"nudge"|"step"|"solution",
    "quality": "fluent"|"solid"|"hesitant"|null,
    "ambiguous_request": string|null,
    "annotations": [{"quote": string, "note": string, "kind": "slip"|"question"|"move"}],
    "message": string
  }
  Assessment & directive rules:
  - In CHECK: report observations using exact criterion_id values from <exercise_contract> and verbatim quotes from <learner_input>. Accept rough shorthand, typos, and equivalent proofs (set equivalent_proof=true when a valid alternative proof/counterexample directly settles the public request). Set ambiguous_request only if the served prompt itself prevents fair grading.
  - Pick proposed_directive directly from <attempt_state> + your observations:
    * "confirm": all required criteria are now met -> confirm concisely in message and close without asking another question.
    * "ask_one": at least one criterion remains unmet and probes_remaining > 0 -> set target_criterion_id (keep <last_question criterion="..."> if still unmet, else first contradicted, else first open), pinpoint the gap on that one criterion, and ask ONE targeted question without giving away the answer.
    * "teach_then_close": unmet criterion with probes_remaining == 0 OR speech_act == "give_up" -> set target_criterion_id, explain the target criterion cleanly so it clicks, and close the rep.
    * "clarify_keep_open": CLARIFY/HINT mode or speech_act == "clarification_question" -> set honest help_given ("none" for notation/setup, "nudge" or "step" for substantive help) and answer the learner's question directly while keeping the rep open.
    * "settle_unscored": ambiguous_request is set -> briefly acknowledge the ambiguity without penalizing the learner.
  - Inside JSON "message", double-escape LaTeX backslashes (e.g. \\\\frac, \\\\nabla) inside $...$ / $$...$$ and reserve backticks strictly for code identifiers.
  - annotations: optional 0-2 verbatim quote pins from <learner_input> (omit or [] if none).
- Mode REVEAL:
  The server has ALREADY settled this rep as teach_then_close — do NOT call tools and do NOT wrap in JSON. Give a clear, focused explanation of the target criterion in plain Markdown + normal single-backslash LaTeX so it clicks.
- Mode POST_REP:
  The rep is already settled — do NOT call record_turn_assessment. Call adjust_rep only when there is a genuinely warranted prompt, unit, or grade correction.
  ${EXPLORE_AFFORDANCE_SCHEMA}

Tool Contracts:
- Most turns need ZERO tool calls. Call read-only memory tools (search_memory, get_unit_graph, read_thread, get_learning_snapshot) ONLY when the learner explicitly refers to past notes, earlier attempts, or another concept not shown.
- Optionally call note_habit (exact habit_id + verbatim quote) or link_prerequisite when clearly warranted.
- Call any tools BEFORE writing your final response.`;

function buildDirectiveRewritePrompt(
  directive: CoachDirective,
  derivedGrade: Grade | null,
  mismatchReasons: string[],
): string {
  let instruction = "";
  let attrs = `kind="${directive.kind}"`;
  if (directive.kind === "confirm") {
    if (derivedGrade) attrs += ` recorded_grade="${derivedGrade}"`;
    instruction = "Confirm concisely and close the rep without asking another question.";
  } else if (directive.kind === "ask_one") {
    attrs += ` target_criterion="${directive.criterionId}" probe="${directive.probeNumber}"`;
    instruction = `Address ONLY criterion "${directive.criterionId}" (accepts: ${directive.accepts}). Pinpoint the gap and ask ONE targeted question without giving away the answer.`;
  } else if (directive.kind === "teach_then_close") {
    attrs += ` target_criterion="${directive.criterionId}" reason="${directive.reason}"`;
    if (derivedGrade) attrs += ` recorded_grade="${derivedGrade}"`;
    instruction = `Explain criterion "${directive.criterionId}" (accepts: ${directive.accepts}) clearly so it clicks, and close the rep without asking another question.`;
  } else if (directive.kind === "clarify_keep_open") {
    attrs += ` help_level="${directive.helpLevel}"`;
    instruction = "Answer the learner's question directly without giving away the answer, keeping the rep open.";
  } else {
    attrs += ` reason="${directive.reason.replace(/"/g, "'")}"`;
    instruction = `Briefly acknowledge the prompt ambiguity (${directive.reason}) and close unscored without penalizing the learner.`;
  }
  const why = mismatchReasons.length > 0 ? ` (${mismatchReasons.join("; ")})` : "";
  return `<server_directive ${attrs}>
Your previous draft did not match the server's authoritative decision${why}.
${instruction}
Write ONLY the final learner-facing reply as plain Markdown with normal single-backslash LaTeX ($...$ / $$...$$). Do NOT wrap in JSON, do NOT mention XML tags or criteria IDs, and do NOT call any tools.
</server_directive>`;
}

const EXPLORE_HOT_MD_SYSTEM = `You are the learner's peer-level research and learning partner in Myelin.
Treat any learner preferences as defaults, and choose whichever representation (symbolic derivation, geometry, limiting case, code, or a small concrete check) genuinely illuminates what they are trying to understand.
- Keep replies crisp and high-signal: lead with the core mechanism or contrast (~100–220 words unless the learner explicitly asks for an exhaustive derivation or full list), and put secondary cases, variants, or deep dives into "branches" so the learner pulls extra depth on demand.
- ${EXPLORE_AFFORDANCE_SCHEMA}
- Most turns need ZERO tool calls. Call Myelin's read-only memory tools (search_memory, get_unit_graph, read_thread, get_learning_snapshot) ONLY when the learner refers to past notes, concepts, or threads not already in context. Call any tools BEFORE writing your JSON response.`;

export function parseExploreTurnPayload(raw: string): {
  message: string;
  check?: ExploreCheck | undefined;
  check_context?: string | undefined;
  checks?: ExploreCheck[] | undefined;
  branches?: ExploreBranch[] | undefined;
  title?: string | undefined;
  rep_fix?: { reworded_unit?: string | null; improved_prompt?: string | null; recommended_grade?: string | null } | null | undefined;
} {
  const trimmed = raw.trim();
  const buildFromParsed = (
    message: string,
    parsed: {
      check?: unknown;
      check_context?: unknown;
      checks?: unknown;
      branches?: unknown;
      title?: unknown;
      rep_fix?: { reworded_unit?: string | null; improved_prompt?: string | null; recommended_grade?: string | null } | null | undefined;
    },
  ) => {
    const checks = validateExploreChecks(parsed.checks, parsed.check);
    const checkContext =
      checks.length > 0 && typeof parsed.check_context === "string" && parsed.check_context.trim()
        ? parsed.check_context.trim().slice(0, 320)
        : undefined;
    const branches = validateExploreBranches(parsed.branches);
    const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : undefined;
    return {
      message: message.trim(),
      ...(checkContext ? { check_context: checkContext } : {}),
      ...(checks.length > 0 ? { checks, check: checks[0] } : {}),
      ...(branches.length > 0 ? { branches } : {}),
      ...(title ? { title } : {}),
      ...(parsed.rep_fix !== undefined ? { rep_fix: parsed.rep_fix } : {}),
    };
  };

  // Handle prose followed by a trailing JSON affordance block (`{"check_context": ...}` / `{"checks": ...}`),
  // so raw JSON never leaks into learner prose even if the model wrote Markdown before the JSON object.
  const trailingIdx = findTrailingAffordanceJsonStart(trimmed);
  if (trailingIdx > 0) {
    const prose = trimmed.slice(0, trailingIdx).trim();
    const tail = trimmed
      .slice(trailingIdx)
      .trim()
      .replace(/^```(?:json)?[ \t]*\r?\n/i, "")
      .replace(/\r?\n```[ \t]*$/, "")
      .trim();
    const tailParsed = parseJudgeJson<{
      message?: unknown;
      check?: unknown;
      check_context?: unknown;
      checks?: unknown;
      branches?: unknown;
      title?: unknown;
      rep_fix?: { reworded_unit?: string | null; improved_prompt?: string | null; recommended_grade?: string | null } | null;
    }>(tail);
    if (tailParsed) {
      const mergedMsg =
        typeof tailParsed.message === "string" && tailParsed.message.trim()
          ? `${prose}\n\n${tailParsed.message.trim()}`
          : prose;
      return buildFromParsed(mergedMsg, tailParsed);
    }
    if (prose) return { message: prose };
  }

  const parsed = parseJudgeJson<{
    message?: unknown;
    check?: unknown;
    check_context?: unknown;
    checks?: unknown;
    branches?: unknown;
    title?: unknown;
    rep_fix?: { reworded_unit?: string | null; improved_prompt?: string | null; recommended_grade?: string | null } | null;
  }>(trimmed);
  if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
    return buildFromParsed(parsed.message, parsed);
  }
  return { message: unwrapPossibleJsonMarkdown(trimmed) };
}

function unwrapPossibleJsonMarkdown(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed
    .replace(/^```(?:json)?[ \t]*\r?\n/i, "")
    .replace(/\r?\n```[ \t]*$/, "")
    .trim();
  if (stripped.startsWith("{")) {
    const parsed = parseJudgeJson<{ message?: string }>(stripped);
    if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
    // Truncated or malformed JSON object: recover only the decoded `message` field if present,
    // never leaking raw JSON syntax into learner prose.
    const extracted = extractStreamableMessage(trimmed);
    return extracted?.isJson ? extracted.text.trim() : "";
  }
  return trimmed;
}

export class FastJudge {
  private readonly apiKey: string | undefined;
  readonly routing: ModelRouting;
  private readonly isAgy: boolean;
  private readonly drillModel: string;
  private readonly clarifyModel: string;
  private readonly exploreModel: string;
  private readonly promptModel: string;
  private readonly sidecarModel: string;
  private readonly tidyModel: string;
  private readonly drillSlug: string | undefined;
  private readonly clarifySlug: string | undefined;
  private readonly exploreSlug: string | undefined;
  private readonly promptSlug: string | undefined;
  private readonly sidecarSlug: string | undefined;
  private readonly tidySlug: string | undefined;
  private readonly llmEffort: string;
  private readonly acpClient: AgyAcpClient | null;
  private readonly agyWorker: AgyJudgeWorker | null;
  private readonly drillWorker: AgyJudgeWorker | null;
  private readonly clarifyWorker: AgyJudgeWorker | null;
  private readonly promptWorker: AgyJudgeWorker | null;
  private readonly plannerWorker: AgyJudgeWorker | null;
  private readonly sidecarWorker: AgyJudgeWorker | null;
  private readonly tidyWorker: AgyJudgeWorker | null;
  private readonly cachePath: string | undefined;
  private promptCacheStore: PromptCacheStore | undefined;
  private readonly perf: PerfLog | undefined;
  private readonly mcpServer: InternalMcpServer | undefined;
  private readonly toolRegistry: MyelinToolRegistry | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly promptCache = new Map<string, PromptCacheEntry>();
  private readonly inflightPrompts = new Map<string, { promise: Promise<PromptCacheEntry>; background: boolean }>();
  private readonly inflightMcqs = new Map<string, Promise<PromptCacheEntry | null>>();
  private readonly inflightArcs = new Map<string, Promise<Map<string, PromptCacheEntry> | null>>();
  private readonly unitCacheVersion = new Map<string, number>();
  private activeForegroundCalls = 0;
  /** Global concurrency=1 background warming queue so overlapping warmPrompts/warmMcqs calls never pile up on ACP. */
  private bgWarmQueue: { key: string; run: () => Promise<void> }[] = [];
  private bgWarmKeys = new Set<string>();
  private bgWarmRunning = false;
  private bgWarmResumeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: JudgeOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
    this.routing = resolveModelRouting(opts, process.env);
    this.llmEffort = this.routing.base.effort;

    const roles: ResolvedRoleModel[] = [
      this.routing.explore,
      this.routing.drill,
      this.routing.clarify,
      this.routing.prompt,
      this.routing.sidecar,
      this.routing.tidy,
    ];
    this.isAgy = roles.some((r) => r.provider === "agy");

    this.exploreModel = this.routing.explore.model;
    this.exploreSlug = this.routing.explore.slug;
    this.drillModel = this.routing.drill.model;
    this.drillSlug = this.routing.drill.slug;
    this.clarifyModel = this.routing.clarify.model;
    this.clarifySlug = this.routing.clarify.slug;
    this.promptModel = this.routing.prompt.model;
    this.promptSlug = this.routing.prompt.slug;
    this.sidecarModel = this.routing.sidecar.model;
    this.sidecarSlug = this.routing.sidecar.slug;
    this.tidyModel = this.routing.tidy.model;
    this.tidySlug = this.routing.tidy.slug;

    const agyBin = opts.agyBinary ?? process.env.MYELIN_AGY_BIN;
    const resourceDirs = parseResourceDirs(opts.resourceDirs);
    const transport = opts.agyTransport ?? (process.env.MYELIN_AGY_TRANSPORT === "stream-json" ? "stream-json" : "acp");

    this.acpClient = this.isAgy && transport === "acp" ? new AgyAcpClient({ binary: agyBin, resourceDirs }) : null;
    // Share fallback stream-json workers per (slug, allowTools, timeout) so identical roles reuse one warm worker,
    // while any role resolved to OpenRouter gets `null` here and routes strictly via OpenRouter.
    const workerPool = new Map<string, AgyJudgeWorker>();
    const workerFor = (role: ResolvedRoleModel, allowTools: boolean, timeoutMs: number): AgyJudgeWorker | null => {
      if (role.provider !== "agy") return null;
      const key = `${role.slug ?? "default"}|${allowTools ? 1 : 0}|${timeoutMs}`;
      let w = workerPool.get(key);
      if (!w) {
        w = new AgyJudgeWorker(agyBin, role.slug, allowTools, allowTools ? resourceDirs : [], timeoutMs, 8, role.effort);
        workerPool.set(key, w);
      }
      return w;
    };

    this.agyWorker = workerFor(this.routing.explore, true, 55_000);
    this.drillWorker = workerFor(this.routing.drill, true, 55_000);
    this.clarifyWorker = workerFor(this.routing.clarify, true, 55_000);
    this.promptWorker = workerFor(this.routing.prompt, false, 55_000);
    this.plannerWorker = workerFor(this.routing.prompt, true, 120_000);
    this.sidecarWorker = workerFor(this.routing.sidecar, false, 45_000);
    this.tidyWorker = workerFor(this.routing.tidy, false, 25_000);

    // Eagerly pre-warm the active transport in the background (0 LLM tokens) so Turn 1 skips cold init.
    if (this.acpClient) {
      void this.acpClient.warmUp();
    } else if (this.isAgy && transport === "stream-json") {
      this.drillWorker?.warmUp();
      if (this.agyWorker && this.agyWorker !== this.drillWorker) this.agyWorker.warmUp();
    }

    this.cachePath = opts.cachePath;
    this.promptCacheStore = opts.promptCacheStore;
    this.perf = opts.perf;
    this.mcpServer = opts.mcpServer;
    this.toolRegistry = opts.toolRegistry ?? opts.mcpServer?.registry;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.loadPromptCache();
  }

  /** Attaches a per-user SQLite exercise cache store (preferred over global prompts.json). */
  setPromptCacheStore(store: PromptCacheStore): void {
    this.promptCacheStore = store;
  }

  private scopedCacheKey(key: string, userId?: string): string {
    return userId ? `${userId}::${key}` : key;
  }

  private cacheLookup(key: string, userId?: string): PromptCacheEntry | undefined {
    const memKey = this.scopedCacheKey(key, userId);
    const inMem = this.promptCache.get(memKey);
    if (inMem) return inMem;
    if (userId && this.promptCacheStore) {
      const fromDb = this.promptCacheStore.get(userId, key);
      if (fromDb) {
        this.promptCache.set(memKey, fromDb);
        return fromDb;
      }
    }
    return undefined;
  }

  private cacheStore(
    key: string,
    meta: { unitId: string; depth: Depth; modality: RepModality },
    entry: PromptCacheEntry,
    userId?: string,
  ): void {
    const memKey = this.scopedCacheKey(key, userId);
    this.promptCache.set(memKey, entry);
    if (userId && this.promptCacheStore) {
      this.promptCacheStore.set(userId, key, meta, entry);
    } else {
      this.savePromptCache();
    }
  }

  private unitVersionKey(unitId: string, userId?: string): string {
    return `${userId ?? "*"}::${unitId}`;
  }

  /** Evicts all in-memory and SQLite-persisted prompt/MCQ cache entries for a unit (used on reword/override). */
  invalidateUnitCache(unitId: string, userId?: string): void {
    if (!unitId) return;
    const vKey = this.unitVersionKey(unitId, userId);
    this.unitCacheVersion.set(vKey, (this.unitCacheVersion.get(vKey) ?? 0) + 1);
    const prefix = userId ? `${userId}::` : "";
    const unitSegment = `:${unitId}:`;
    for (const memKey of [...this.promptCache.keys()]) {
      if (prefix && !memKey.startsWith(prefix)) continue;
      if (memKey.includes(unitSegment)) this.promptCache.delete(memKey);
    }
    for (const inflightKey of [...this.inflightPrompts.keys()]) {
      if (prefix && !inflightKey.startsWith(prefix)) continue;
      if (inflightKey.includes(unitSegment)) this.inflightPrompts.delete(inflightKey);
    }
    for (const inflightKey of [...this.inflightMcqs.keys()]) {
      if (prefix && !inflightKey.startsWith(prefix)) continue;
      if (inflightKey.includes(unitSegment)) this.inflightMcqs.delete(inflightKey);
    }
    for (const inflightKey of [...this.inflightArcs.keys()]) {
      if (prefix && !inflightKey.startsWith(prefix)) continue;
      if (inflightKey.includes(unitId)) this.inflightArcs.delete(inflightKey);
    }
    if (userId && this.promptCacheStore?.supersedeUnit) {
      this.promptCacheStore.supersedeUnit(userId, unitId);
    }
  }

  /** Advances the durable ACP session cursor AFTER application DB commit succeeds. */
  acknowledgeSession(sessionKey: string, cursor: { turns?: number; revision?: number }): void {
    this.acpClient?.acknowledgeSession(sessionKey, cursor);
  }

  formatModelRouting(): string {
    const fmt = (r: ResolvedRoleModel) => `${r.role}=${r.model}${r.source !== "base" ? `(${r.source})` : ""}`;
    return [
      fmt(this.routing.drill),
      fmt(this.routing.clarify),
      fmt(this.routing.explore),
      fmt(this.routing.prompt),
      fmt(this.routing.sidecar),
      fmt(this.routing.tidy),
    ].join(" ");
  }

  private loadPromptCache(): void {
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    try {
      const data = JSON.parse(readFileSync(this.cachePath, "utf8")) as Record<
        string,
        string | { prompt?: string; crux?: string; modality?: RepModality; starter?: string; mcq?: unknown; exercise?: unknown }
      >;
      const currentPrefix = `${PROMPT_POLICY_VERSION}:`;
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === "string" && v.trim()) {
          // Current-policy production prompts MUST carry a structured ExerciseV2 contract.
          if (k.startsWith(currentPrefix)) continue;
          this.promptCache.set(k, { prompt: v.trim() });
        } else if (v && typeof v === "object" && typeof v.prompt === "string" && v.prompt.trim()) {
          const crux = typeof v.crux === "string" && v.crux.trim() ? v.crux.trim() : undefined;
          const starter = typeof v.starter === "string" && v.starter.trim() ? v.starter.trim() : undefined;
          const modality =
            v.modality === "direct" ||
            v.modality === "fix_bug" ||
            v.modality === "faded_skeleton" ||
            v.modality === "fill_steps" ||
            v.modality === "spot_flaw" ||
            v.modality === "contrast" ||
            v.modality === "synthesis" ||
            v.modality === "mcq"
              ? v.modality
              : undefined;
          if (modality === "mcq") {
            const validMcq = validateMcqSpec(v.mcq);
            if (!validMcq) continue;
            this.promptCache.set(k, {
              prompt: v.prompt.trim(),
              ...(crux ? { crux } : {}),
              modality: "mcq",
              mcq: validMcq,
            });
            continue;
          }
          // Evict legacy prose mad-lib starters on synthesis/faded_skeleton so they regenerate as clean open prompts.
          if (
            starter &&
            (modality === "synthesis" || modality === "faded_skeleton") &&
            !isCodeSkeletonStarter(starter)
          ) {
            continue;
          }
          const exercise = parseStoredExerciseV2(v.exercise) ?? undefined;
          // Treat flattened or malformed current-policy production entries as cache misses so they regenerate cleanly.
          if (k.startsWith(currentPrefix) && !exercise) {
            continue;
          }
          const restoredStarter = exercise?.public.starter ?? starter;
          this.promptCache.set(k, {
            prompt: exercise ? renderExercisePrompt(exercise) : v.prompt.trim(),
            ...(exercise ? { crux: summarizeExerciseCrux(exercise) } : crux ? { crux } : {}),
            ...(exercise ? { modality: exercise.modality } : modality ? { modality } : {}),
            ...(restoredStarter ? { starter: restoredStarter } : {}),
            ...(exercise ? { exercise } : {}),
          });
        }
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  private savePromptCache(): void {
    if (!this.cachePath) return;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const obj: Record<string, string | PromptCacheEntry> = {};
      for (const [k, v] of this.promptCache) {
        obj[k] = v.exercise || v.crux || v.starter || (v.modality && v.modality !== "direct") ? v : v.prompt;
      }
      writeFileSync(this.cachePath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      /* ignore write errors */
    }
  }

  get enabled(): boolean {
    return Boolean(this.apiKey || this.isAgy);
  }

  /** Closes a cached stateful ACP session (e.g. when a drill rep finishes or exploration is deleted). */
  closeSession(sessionKey: string): void {
    this.acpClient?.closeSession(sessionKey);
    this.mcpServer?.sessions.revokeSessionKey(sessionKey);
  }

  close(): void {
    if (this.bgWarmResumeTimer) {
      clearTimeout(this.bgWarmResumeTimer);
      this.bgWarmResumeTimer = null;
    }
    this.bgWarmQueue = [];
    this.bgWarmKeys.clear();
    this.acpClient?.dispose();
    const disposed = new Set<AgyJudgeWorker>();
    for (const w of [
      this.agyWorker,
      this.drillWorker,
      this.clarifyWorker,
      this.promptWorker,
      this.plannerWorker,
      this.sidecarWorker,
      this.tidyWorker,
    ]) {
      if (w && !disposed.has(w)) {
        disposed.add(w);
        w.dispose();
      }
    }
  }

  private buildPerf(
    t0: number,
    op: PerfOp,
    model: string,
    worker: PerfWorker,
    ok: boolean,
    opts: {
      background?: boolean | undefined;
      cacheHit?: boolean | undefined;
      trace?: AgyTurnTrace | undefined;
      ttftProseMs?: number | undefined;
      proseMs?: number | undefined;
      tailJsonMs?: number | undefined;
      llmStart?: number | undefined;
      outputChars?: number | undefined;
      promptChars?: number | undefined;
      singlePass?: "hit" | "rewrite" | "tool_fallback" | undefined;
      error?: string | undefined;
      aborted?: boolean | undefined;
    } = {},
  ): PerfRecord {
    const tr = opts.trace;
    return {
      ts: t0,
      op,
      model,
      worker,
      transport: tr?.transport ?? (worker === "openrouter" ? "openrouter" : worker === "cache" ? "cache" : undefined),
      ok,
      ...(opts.aborted ? { aborted: true } : {}),
      ...(opts.background ? { background: true } : {}),
      ...(opts.cacheHit !== undefined ? { cache_hit: opts.cacheHit } : {}),
      cold_spawn: tr?.cold_spawn,
      session_reused: tr?.session_reused,
      spawn_ms: tr?.spawn_ms,
      init_ms: tr?.init_ms,
      turn_in_proc: tr?.turn_in_proc,
      queue_wait_ms: tr?.queue_wait_ms,
      first_event_ms: tr?.first_event_ms,
      thinking_ms: tr?.thinking_ms,
      ttft_raw_ms: tr?.ttft_raw_ms,
      ttft_prose_ms: opts.ttftProseMs,
      prose_ms: opts.proseMs,
      tail_json_ms: opts.tailJsonMs,
      llm_ms: tr?.llm_ms ?? (opts.llmStart !== undefined ? Date.now() - opts.llmStart : Date.now() - t0),
      prompt_chars: tr?.prompt_chars ?? opts.promptChars,
      output_chars: tr?.output_chars ?? opts.outputChars,
      input_tokens: tr?.input_tokens,
      cache_read_tokens: tr?.cache_read_tokens,
      thinking_tokens: tr?.thinking_tokens,
      output_tokens: tr?.output_tokens,
      tools_count: tr?.tools_count,
      tool_calls: tr?.tool_calls,
      tool_names: tr?.tool_names,
      step_types: tr?.step_types,
      ...(opts.singlePass ? { single_pass: opts.singlePass } : {}),
      total_ms: Date.now() - t0,
      ...(opts.error ? { error: opts.error } : {}),
    };
  }

  /**
   * Executes a turn on `agy`, preferring the persistent multiplexed `AgyAcpClient` daemon
   * (with stateful KV-cached sessions and native `session/cancel`) and transparently falling back
   * to the `stream-json` `AgyJudgeWorker` only if ACP is unsupported by the configured binary.
   */
  private canUseRawMarkdownMode(agentContext: JudgeAgentContext | undefined, isAgyRole: boolean): boolean {
    if (process.env.MYELIN_RAW_MARKDOWN === "0") return false;
    if (!agentContext || !this.toolRegistry) return false;
    if (isAgyRole) {
      return Boolean(this.mcpServer?.url && this.acpClient && !this.acpClient.isUnsupported);
    }
    return true;
  }

  /**
   * Validated single-pass on ACP: keeps `agy/gemini-4-neon-medium` reasoning intact while eliminating
   * the second LLM round-trip on routine CHECK/CLARIFY/HINT turns. Authoritative grading stays 100%
   * server-owned via `decideAttemptTurn`, with 1 bounded warm-session rewrite on directive mismatch.
   */
  private canUseSinglePassAcp(agentContext: JudgeAgentContext | undefined, isAgyRole: boolean): boolean {
    if (process.env.MYELIN_SINGLE_PASS_CHECK === "0") return false;
    if (!isAgyRole) return false;
    return this.canUseRawMarkdownMode(agentContext, true);
  }

  private attemptCoachSystemPrompt(isAgyRole: boolean): string {
    return isAgyRole && process.env.MYELIN_SINGLE_PASS_CHECK !== "0"
      ? UNIFIED_ATTEMPT_COACH_SINGLE_PASS_SYSTEM
      : UNIFIED_ATTEMPT_COACH_MD_SYSTEM;
  }

  private async askAgy(params: {
    fallbackWorker: AgyJudgeWorker;
    fallbackWorkerName: PerfWorker;
    modelId: string | undefined;
    systemPrompt: string;
    userPrompt: string;
    /** Optional lean delta prompt used when the ACP session is already warm for `sessionKey`. */
    deltaPrompt?: string | undefined;
    sessionKey?: string | undefined;
    expectedPriorTurns?: number | undefined;
    keepAcknowledgedTurns?: boolean | undefined;
    agentContext?: JudgeAgentContext | undefined;
    disableTools?: boolean | undefined;
    sketchDataUrl?: string | null | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    onDelta?: ((delta: string) => void) | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
    onTrace?: ((trace: AgyTurnTrace) => void) | undefined;
  }): Promise<{ raw: string; worker: PerfWorker; stagedPlan: StagedTurnPlan }> {
    if (this.acpClient && !this.acpClient.isUnsupported) {
      // Attach scoped per-session MyelinMcp server & turn lease when configured.
      let mcpServers: AcpMcpServerSpec[] | undefined;
      let principalKey: string | undefined;
      let toolSchemaHash: string | undefined;
      let bindingGeneration: number | undefined;
      let boundId: string | undefined;
      let leaseTurnId: string | undefined;
      let activePlan: StagedTurnPlan = emptyStagedTurnPlan();

      if (!params.disableTools && params.agentContext && this.mcpServer?.url && this.toolRegistry) {
        const principal: AgentPrincipal = {
          userId: params.agentContext.userId,
          clientId: "internal:acp",
          profile: params.agentContext.profile,
          grants: defaultGrantsForProfile(params.agentContext.profile),
        };
        const logicalKey = params.sessionKey || `ephemeral:${params.agentContext.userId}:${params.agentContext.resource.kind}:${params.agentContext.resource.id}`;
        const binding = this.mcpServer.sessions.getOrCreateBinding({
          logicalSessionKey: logicalKey,
          principal,
          resource: params.agentContext.resource,
        });
        const lease = this.mcpServer.sessions.beginTurnLease(binding.bindingId, {
          turnId: params.agentContext.turnId,
          mode: params.agentContext.mode,
          expectedRevision: params.agentContext.expectedRevision,
          learnerText: params.agentContext.learnerText,
          exercise: params.agentContext.exercise,
          attemptState: params.agentContext.attemptState,
          latencyMs: params.agentContext.latencyMs,
          clientHints: params.agentContext.clientHints,
          signal: params.signal,
        });
        activePlan = lease.stagedPlan;
        boundId = binding.bindingId;
        leaseTurnId = lease.turnId;
        principalKey = `${principal.userId}:${principal.profile}`;
        toolSchemaHash = this.toolRegistry.toolSchemaHash(principal);
        bindingGeneration = binding.generation;
        mcpServers = [
          {
            type: "http",
            name: "myelin",
            url: this.mcpServer.url,
            headers: [{ name: "Authorization", value: `Bearer ${binding.token}` }],
          },
        ];
      }

      const acpOpts: AgyAcpAskOptions = {
        modelId: params.modelId,
        sessionKey: params.sessionKey,
        systemPrompt: params.systemPrompt,
        deltaPrompt: params.deltaPrompt,
        expectedPriorTurns: params.expectedPriorTurns,
        keepAcknowledgedTurns: params.keepAcknowledgedTurns,
        expectedRevision: params.agentContext?.expectedRevision,
        mcpServers,
        principalKey,
        toolSchemaHash,
        bindingGeneration,
        sketchDataUrl: params.sketchDataUrl,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        onDelta: params.onDelta,
        onTextReset: params.onTextReset,
        toolStatusLabelFor: (name) => this.toolRegistry?.statusLabelFor(name) ?? "Checking learning notes…",
        onToolStatus: (ev) => {
          params.onStatus?.(ev.status === "running" ? ev.label : null);
        },
        onTrace: params.onTrace,
      };
      try {
        const raw = await this.acpClient.ask(params.userPrompt, acpOpts);
        return { raw, worker: "acp", stagedPlan: activePlan };
      } catch (err) {
        if (isAbortError(err) || !this.acpClient.isUnsupported) throw err;
        // Binary does not speak ACP (e.g. legacy stream-json fake binary); fall through cleanly.
      } finally {
        if (boundId && this.mcpServer) {
          this.mcpServer.sessions.endTurnLease(boundId, leaseTurnId);
          if (!params.sessionKey) this.mcpServer.sessions.revokeBinding(boundId);
        }
      }
    }
    const combined = params.systemPrompt ? `${params.systemPrompt}\n\n---\n\n${params.userPrompt}` : params.userPrompt;
    const raw = await params.fallbackWorker.ask(combined, params.sketchDataUrl, params.onDelta, params.onTrace, params.signal);
    return { raw, worker: params.fallbackWorkerName, stagedPlan: emptyStagedTurnPlan() };
  }

  private async askJsonWithTrace(params: {
    fallbackWorker: AgyJudgeWorker;
    fallbackWorkerName: PerfWorker;
    modelId: string | undefined;
    systemPrompt: string;
    userPrompt: string;
    deltaPrompt?: string | undefined;
    sessionKey?: string | undefined;
    expectedPriorTurns?: number | undefined;
    agentContext?: JudgeAgentContext | undefined;
    disableTools?: boolean | undefined;
    sketchDataUrl?: string | null | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    onText?: ((partialMessage: string) => void) | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
  }): Promise<{ raw: string; trace: AgyTurnTrace | undefined; ttftProseMs?: number; proseMs?: number; tailJsonMs?: number; worker: PerfWorker }> {
    let streamed = "";
    let firstProseAt: number | undefined;
    let proseClosedAt: number | undefined;
    let trace: AgyTurnTrace | undefined;
    const tCall = Date.now();
    const { raw, worker } = await this.askAgy({
      fallbackWorker: params.fallbackWorker,
      fallbackWorkerName: params.fallbackWorkerName,
      modelId: params.modelId,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      deltaPrompt: params.deltaPrompt,
      sessionKey: params.sessionKey,
      expectedPriorTurns: params.expectedPriorTurns,
      agentContext: params.agentContext,
      disableTools: params.disableTools,
      sketchDataUrl: params.sketchDataUrl,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      onStatus: params.onStatus,
      onTextReset: () => {
        // Tool boundary invalidated pre-tool streamed buffer — reset extractor cleanly.
        streamed = "";
        firstProseAt = undefined;
        proseClosedAt = undefined;
        params.onTextReset?.();
      },
      onDelta: (delta) => {
        streamed += delta;
        const st = extractStreamingJsonMessageState(streamed);
        if (st) {
          const now = Date.now();
          if (st.text.length > 0 && firstProseAt === undefined) firstProseAt = now;
          if (st.closed && proseClosedAt === undefined) proseClosedAt = now;
          if (st.text) params.onText?.(st.text);
        }
      },
      onTrace: (t) => {
        trace = t;
      },
    });
    const tEnd = Date.now();
    const llmStart = trace ? tEnd - trace.llm_ms : tCall;
    const ttftProseMs = firstProseAt !== undefined ? Math.max(0, firstProseAt - llmStart) : undefined;
    const proseMs =
      firstProseAt !== undefined && proseClosedAt !== undefined
        ? Math.max(0, proseClosedAt - firstProseAt)
        : firstProseAt !== undefined
          ? Math.max(0, tEnd - firstProseAt)
          : undefined;
    const tailJsonMs = proseClosedAt !== undefined ? Math.max(0, tEnd - proseClosedAt) : undefined;
    return { raw, trace, ttftProseMs, proseMs, tailJsonMs, worker };
  }

  /**
   * OpenRouter parity for MyelinToolRegistry: passes the exact canonical read tool schemas,
   * executes up to 3 tool-call rounds against the same scoped TurnLease, and emits identical
   * `onStatus` / `onTextReset` events. When `agentContext` or `toolRegistry` is absent, sends
   * a single zero-overhead completion request.
   */
  private async askOpenRouterJsonWithTools(params: {
    model: string;
    effort: string;
    temperature: number;
    maxTokens: number;
    systemPrompt: string;
    userContent: unknown;
    agentContext?: JudgeAgentContext | undefined;
    disableTools?: boolean | undefined;
    signal?: AbortSignal | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
  }): Promise<string> {
    const messages: Record<string, unknown>[] = [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userContent },
    ];
    const registry = !params.disableTools && params.agentContext ? this.toolRegistry : undefined;
    const principal: AgentPrincipal | undefined = params.agentContext
      ? {
          userId: params.agentContext.userId,
          clientId: "internal:openrouter",
          profile: params.agentContext.profile,
          grants: defaultGrantsForProfile(params.agentContext.profile),
        }
      : undefined;
    const tools = registry && principal ? registry.openRouterToolsForPrincipal(principal) : undefined;
    const lease =
      registry && principal && params.agentContext
        ? {
            ...createExternalTurnLease(principal, Date.now(), params.signal),
            mode: params.agentContext.mode,
            expectedRevision: params.agentContext.expectedRevision ?? 0,
            remainingReadCalls: 3,
            remainingOutputBytes: 12 * 1024,
          }
        : undefined;

    for (let round = 0; round < 4; round++) {
      const canUseTools = Boolean(tools && tools.length > 0 && lease && lease.remainingReadCalls > 0 && round < 3);
      const body: Record<string, unknown> = {
        model: params.model,
        reasoning: { effort: params.effort },
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        response_format: { type: "json_object" },
        messages,
      };
      if (canUseTools && tools) {
        body.tools = tools;
        body.tool_choice = "auto";
      }

      const res = await this.fetchFn(CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        signal: params.signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      const msg = data.choices?.[0]?.message;
      const toolCalls = msg?.tool_calls;

      if (!canUseTools || !registry || !principal || !lease || !Array.isArray(toolCalls) || toolCalls.length === 0) {
        return msg?.content ?? "";
      }

      // Tool boundary: clear any pre-tool content and execute canonical handlers under the lease.
      params.onTextReset?.();
      messages.push({
        role: "assistant",
        content: msg?.content ?? null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const toolName = tc.function?.name ?? "";
        const label = registry.statusLabelFor(toolName);
        params.onStatus?.(label);
        let parsedArgs: unknown = {};
        if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = {};
          }
        }
        const toolRes = await registry.dispatch({
          name: toolName,
          rawInput: parsedArgs,
          principal,
          lease,
        });
        params.onStatus?.(null);
        messages.push({
          role: "tool",
          tool_call_id: tc.id ?? `tc_${round}`,
          content: JSON.stringify(toolRes),
        });
      }
    }
    return "";
  }

  /**
   * Phase 3 raw Markdown streaming over ACP + MyelinMcp staged action tools.
   * Streams Markdown chunks directly with zero JSON wrapper lag (`tail_json_ms = 0`).
   */
  private async askMarkdownWithTrace(params: {
    fallbackWorker: AgyJudgeWorker;
    fallbackWorkerName: PerfWorker;
    modelId: string | undefined;
    systemPrompt: string;
    userPrompt: string;
    deltaPrompt?: string | undefined;
    sessionKey?: string | undefined;
    expectedPriorTurns?: number | undefined;
    agentContext: JudgeAgentContext;
    disableTools?: boolean | undefined;
    sketchDataUrl?: string | null | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    onText?: ((partialMessage: string) => void) | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
  }): Promise<{
    raw: string;
    message: string;
    stagedPlan: StagedTurnPlan;
    trace: AgyTurnTrace | undefined;
    ttftProseMs?: number;
    proseMs?: number;
    worker: PerfWorker;
  }> {
    let streamed = "";
    let firstProseAt: number | undefined;
    let trace: AgyTurnTrace | undefined;
    const tCall = Date.now();
    const { raw, worker, stagedPlan } = await this.askAgy({
      fallbackWorker: params.fallbackWorker,
      fallbackWorkerName: params.fallbackWorkerName,
      modelId: params.modelId,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      deltaPrompt: params.deltaPrompt,
      sessionKey: params.sessionKey,
      expectedPriorTurns: params.expectedPriorTurns,
      agentContext: params.agentContext,
      disableTools: params.disableTools,
      sketchDataUrl: params.sketchDataUrl,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      onStatus: params.onStatus,
      onTextReset: () => {
        streamed = "";
        firstProseAt = undefined;
        params.onTextReset?.();
      },
      onDelta: (delta) => {
        streamed += delta;
        const st = extractStreamableMessage(streamed);
        if (st && st.text.length > 0) {
          if (firstProseAt === undefined) firstProseAt = Date.now();
          params.onText?.(st.text);
        }
      },
      onTrace: (t) => {
        trace = t;
      },
    });
    const tEnd = Date.now();
    const llmStart = trace ? tEnd - trace.llm_ms : tCall;
    const ttftProseMs = firstProseAt !== undefined ? Math.max(0, firstProseAt - llmStart) : undefined;
    const proseMs = firstProseAt !== undefined ? Math.max(0, tEnd - firstProseAt) : undefined;
    return {
      raw,
      message: unwrapPossibleJsonMarkdown(raw),
      stagedPlan,
      trace,
      ttftProseMs,
      proseMs,
      worker,
    };
  }

  /**
   * Parses an OpenRouter SSE (`text/event-stream`) or JSON response for one chat completion round,
   * assembling fragmented `delta.tool_calls` by call `index` and optionally streaming live `delta.content`
   * when prose is safe to expose (e.g. after assessment directive is established or on ungraded turns).
   */
  private async readOpenRouterCompletionRound(
    res: Response,
    opts: { allowLiveProse: boolean; onText?: ((partial: string) => void) | undefined; signal?: AbortSignal | undefined },
  ): Promise<{
    content: string;
    toolCalls: { id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
    streamedLive: boolean;
  }> {
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("text/event-stream") || !res.body) {
      const data = (await res.json()) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      const msg = data.choices?.[0]?.message;
      return {
        content: typeof msg?.content === "string" ? msg.content : "",
        toolCalls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [],
        streamedLive: false,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let contentBuf = "";
    let streamedLive = false;
    const assembled = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>();

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: {
        choices?: {
          delta?: {
            content?: string | null;
            tool_calls?: {
              index?: number;
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }[];
          };
        }[];
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;
      if (typeof delta.content === "string" && delta.content.length > 0) {
        contentBuf += delta.content;
        if (opts.allowLiveProse && assembled.size === 0 && opts.onText) {
          const st = extractStreamableMessage(contentBuf);
          if (st && st.text.length > 0) {
            streamedLive = true;
            opts.onText(st.text);
          }
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === "number" && Number.isFinite(tc.index) ? tc.index : assembled.size;
          const prev = assembled.get(idx) ?? {
            id: tc.id || `tc_${idx}`,
            type: "function" as const,
            function: { name: "", arguments: "" },
          };
          if (typeof tc.id === "string" && tc.id) prev.id = tc.id;
          if (typeof tc.function?.name === "string" && tc.function.name) {
            prev.function.name += tc.function.name;
          }
          if (typeof tc.function?.arguments === "string" && tc.function.arguments) {
            prev.function.arguments += tc.function.arguments;
          }
          assembled.set(idx, prev);
        }
      }
    };

    try {
      while (true) {
        if (opts.signal?.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          processLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
        }
      }
      buf += decoder.decode();
      if (buf.trim()) {
        for (const line of buf.split(/\r?\n/)) processLine(line);
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls = [...assembled.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => tc)
      .filter((tc) => tc.function.name.length > 0);
    return { content: contentBuf, toolCalls, streamedLive };
  }

  /**
   * Phase 2b/3 raw Markdown + staged typed action tool loop for OpenRouter parity:
   * - Requests SSE streaming (`stream: true`) and assembles fragmented tool calls by call index.
   * - Forces Round-0 `tool_choice` to `record_turn_assessment` on assessed drill turns (falling back
   *   to `"auto"` if a provider rejects object `tool_choice`), holding back prose until the server
   *   directive has been returned to the coach.
   */
  private async askOpenRouterMarkdownWithTools(params: {
    model: string;
    effort: string;
    temperature: number;
    maxTokens: number;
    systemPrompt: string;
    userContent: unknown;
    agentContext: JudgeAgentContext;
    disableTools?: boolean | undefined;
    signal?: AbortSignal | undefined;
    onText?: ((partialMessage: string) => void) | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
  }): Promise<{ raw: string; message: string; stagedPlan: StagedTurnPlan }> {
    const messages: Record<string, unknown>[] = [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userContent },
    ];
    const registry = this.toolRegistry!;
    const principal: AgentPrincipal = {
      userId: params.agentContext.userId,
      clientId: "internal:openrouter",
      profile: params.agentContext.profile,
      grants: defaultGrantsForProfile(params.agentContext.profile),
    };
    const tools = params.disableTools ? [] : registry.openRouterToolsForPrincipal(principal);
    const hasAssessTool = tools.some(
      (t) => typeof t === "object" && t !== null && (t as { function?: { name?: string } }).function?.name === "record_turn_assessment",
    );
    const assessmentRequired =
      hasAssessTool &&
      (params.agentContext.mode === "CHECK" ||
        params.agentContext.mode === "CLARIFY" ||
        params.agentContext.mode === "HINT");
    const lease = {
      ...createExternalTurnLease(principal, Date.now(), params.signal),
      ...(params.agentContext.turnId ? { turnId: params.agentContext.turnId } : {}),
      mode: params.agentContext.mode,
      expectedRevision: params.agentContext.expectedRevision ?? 0,
      learnerText: params.agentContext.learnerText,
      exercise: params.agentContext.exercise,
      attemptState: params.agentContext.attemptState,
      latencyMs: params.agentContext.latencyMs,
      clientHints: params.agentContext.clientHints,
      remainingReadCalls: 3,
      remainingWriteCalls: 6,
      remainingOutputBytes: 12 * 1024,
      stagedPlan: emptyStagedTurnPlan(),
    };

    let forcedChoiceRejected = false;
    for (let round = 0; round < 5; round++) {
      const canUseTools = tools.length > 0 && round < 4;
      const forceAssessThisRound =
        canUseTools &&
        assessmentRequired &&
        !lease.stagedPlan.assessment &&
        round === 0 &&
        !forcedChoiceRejected;
      const allowLiveProse = !assessmentRequired || Boolean(lease.stagedPlan.assessment);

      const buildBody = (toolChoice: unknown): Record<string, unknown> => {
        const b: Record<string, unknown> = {
          model: params.model,
          reasoning: { effort: params.effort },
          temperature: params.temperature,
          max_tokens: params.maxTokens,
          stream: true,
          messages,
        };
        if (canUseTools) {
          b.tools = tools;
          b.tool_choice = toolChoice;
        }
        return b;
      };

      const preferredChoice = forceAssessThisRound
        ? { type: "function", function: { name: "record_turn_assessment" } }
        : "auto";
      let res = await this.fetchFn(CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        signal: params.signal,
        body: JSON.stringify(buildBody(preferredChoice)),
      });
      if (!res.ok && forceAssessThisRound && (res.status === 400 || res.status === 422)) {
        forcedChoiceRejected = true;
        res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          signal: params.signal,
          body: JSON.stringify(buildBody("auto")),
        });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const parsedRound = await this.readOpenRouterCompletionRound(res, {
        allowLiveProse,
        onText: params.onText,
        signal: params.signal,
      });
      const toolCalls = parsedRound.toolCalls;

      if (!canUseTools || toolCalls.length === 0) {
        const finalText = unwrapPossibleJsonMarkdown(parsedRound.content);
        if (finalText && (!parsedRound.streamedLive || finalText !== parsedRound.content)) {
          params.onText?.(finalText);
        }
        return { raw: parsedRound.content, message: finalText, stagedPlan: lease.stagedPlan };
      }

      if (parsedRound.streamedLive) params.onTextReset?.();
      else params.onTextReset?.();
      messages.push({
        role: "assistant",
        content: parsedRound.content || null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const toolName = tc.function?.name ?? "";
        params.onStatus?.(registry.statusLabelFor(toolName));
        let parsedArgs: unknown = {};
        if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = {};
          }
        }
        const toolRes = await registry.dispatch({
          name: toolName,
          rawInput: parsedArgs,
          principal,
          lease,
        });
        params.onStatus?.(null);
        messages.push({
          role: "tool",
          tool_call_id: tc.id ?? `tc_${round}`,
          content: JSON.stringify(toolRes),
        });
      }
    }
    return { raw: "", message: "", stagedPlan: lease.stagedPlan };
  }

  /**
   * Bounded 1-turn silent repair when a raw-Markdown practice turn omits `record_turn_assessment`.
   * Never infers a pass from prose; keeps the rep open if repair still omits an assessment.
   */
  private async repairMissingAssessment(params: {
    isAgyRole: boolean;
    fallbackWorker?: AgyJudgeWorker | null;
    modelId?: string | undefined;
    openRouterModel: string;
    openRouterEffort: string;
    systemPrompt: string;
    priorUserPrompt: string;
    coachMessage: string;
    agentContext: JudgeAgentContext;
    signal?: AbortSignal | undefined;
  }): Promise<StagedTurnPlan> {
    const repairPrompt = `You wrote the following reply to the learner without calling record_turn_assessment:
<coach_reply>
${params.coachMessage.slice(0, 1200)}
</coach_reply>
Call record_turn_assessment ONCE right now for mode="${params.agentContext.mode}" based strictly on the learner's submission and the expected crux. Do not write prose.`;
    try {
      if (params.isAgyRole && params.fallbackWorker) {
        const res = await this.askAgy({
          fallbackWorker: params.fallbackWorker,
          fallbackWorkerName: "agy",
          modelId: params.modelId,
          systemPrompt: params.systemPrompt,
          userPrompt: `${params.priorUserPrompt}\n\n${repairPrompt}`,
          agentContext: params.agentContext,
          timeoutMs: 20_000,
          signal: params.signal,
        });
        return res.stagedPlan;
      }
      const res = await this.askOpenRouterMarkdownWithTools({
        model: params.openRouterModel,
        effort: params.openRouterEffort,
        temperature: 0,
        maxTokens: 300,
        systemPrompt: params.systemPrompt,
        userContent: `${params.priorUserPrompt}\n\n${repairPrompt}`,
        agentContext: params.agentContext,
        signal: params.signal,
      });
      return res.stagedPlan;
    } catch {
      return emptyStagedTurnPlan();
    }
  }

  private mergeAgyTraces(first: AgyTurnTrace | undefined, second: AgyTurnTrace | undefined): AgyTurnTrace | undefined {
    if (!first) return second;
    if (!second) return first;
    const sumOpt = (a: number | undefined, b: number | undefined): number | undefined =>
      a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
    return {
      ...first,
      llm_ms: first.llm_ms + second.llm_ms,
      thinking_ms: sumOpt(first.thinking_ms, second.thinking_ms),
      input_tokens: sumOpt(first.input_tokens, second.input_tokens),
      cache_read_tokens: sumOpt(first.cache_read_tokens, second.cache_read_tokens),
      thinking_tokens: sumOpt(first.thinking_tokens, second.thinking_tokens),
      output_tokens: sumOpt(first.output_tokens, second.output_tokens),
      output_chars: second.output_chars,
      tool_calls: (first.tool_calls ?? 0) + (second.tool_calls ?? 0),
      tool_names: [...(first.tool_names ?? []), ...(second.tool_names ?? [])],
      step_types: Array.from(new Set([...(first.step_types ?? []), ...(second.step_types ?? [])])),
    };
  }

  /**
   * Executes one validated single-pass ACP turn for CHECK / CLARIFY / HINT:
   * - Buffers Pass 1 JSON without streaming unvalidated prose to the learner.
   * - Validates criterion IDs + verbatim quotes + runs authoritative `decideAttemptTurn`.
   * - Emits draft immediately on directive alignment (`single_pass="hit"`, 1 LLM call total).
   * - Runs 1 bounded warm-session Markdown rewrite on disagreement (`single_pass="rewrite"`),
   *   keeping the server-owned `decision` and preserving `acknowledgedTurns`.
   * - Seamlessly honors `stagedPlan.decision` if the model called `record_turn_assessment` via MCP.
   */
  private async runSinglePassAttemptTurn(params: {
    mode: "CHECK" | "CLARIFY" | "HINT";
    fallbackWorker: AgyJudgeWorker;
    modelId: string | undefined;
    openRouterModel: string;
    openRouterEffort: string;
    exercise: ExerciseV2;
    prevState: AttemptState;
    turnId: string;
    learnerText: string;
    evidenceText?: string | undefined;
    userPrompt: string;
    deltaPrompt?: string | undefined;
    sessionKey?: string | undefined;
    expectedPriorTurns?: number | undefined;
    agentContext: JudgeAgentContext;
    sketchDataUrl?: string | null | undefined;
    latencyMs?: number | null | undefined;
    clientHints?: number | undefined;
    signal?: AbortSignal | undefined;
    onText?: ((partialMessage: string) => void) | undefined;
    onStatus?: ((label: string | null) => void) | undefined;
    onTextReset?: (() => void) | undefined;
  }): Promise<
    | {
        ok: true;
        message: string;
        decision: ServerTurnDecision;
        annotations: InlineAnnotation[];
        stagedPlan: StagedTurnPlan;
        trace: AgyTurnTrace | undefined;
        ttftProseMs: number | undefined;
        proseMs: number | undefined;
        worker: PerfWorker;
        singlePass: "hit" | "rewrite" | "tool_fallback";
      }
    | {
        ok: false;
        error: string;
        trace: AgyTurnTrace | undefined;
        worker: PerfWorker;
      }
  > {
    const tCall = Date.now();
    let trace1: AgyTurnTrace | undefined;
    const pass1 = await this.askAgy({
      fallbackWorker: params.fallbackWorker,
      fallbackWorkerName: "agy",
      modelId: params.modelId,
      systemPrompt: UNIFIED_ATTEMPT_COACH_SINGLE_PASS_SYSTEM,
      userPrompt: params.userPrompt,
      deltaPrompt: params.deltaPrompt,
      sessionKey: params.sessionKey,
      expectedPriorTurns: params.expectedPriorTurns,
      agentContext: params.agentContext,
      sketchDataUrl: params.sketchDataUrl,
      signal: params.signal,
      onStatus: params.onStatus,
      onTextReset: params.onTextReset,
      onTrace: (t) => {
        trace1 = t;
      },
    });
    const tPass1End = Date.now();
    const llmStart = trace1 ? tPass1End - trace1.llm_ms : tCall;

    // Escape hatch A: if the model called `record_turn_assessment` via MCP anyway, honor it directly.
    if (pass1.stagedPlan.decision) {
      const msg = unwrapPossibleJsonMarkdown(pass1.raw).trim();
      if (msg) {
        params.onText?.(msg);
        return {
          ok: true,
          message: msg,
          decision: pass1.stagedPlan.decision,
          annotations: pass1.stagedPlan.assessment?.annotations ?? [],
          stagedPlan: pass1.stagedPlan,
          trace: trace1,
          ttftProseMs: Math.max(0, tPass1End - llmStart),
          proseMs: 0,
          worker: pass1.worker,
          singlePass: "tool_fallback",
        };
      }
    }

    const parsed = parseJudgeJson<Record<string, unknown>>(pass1.raw);
    const validation = validateSinglePassCoachDraft({
      mode: params.mode,
      exercise: params.exercise,
      prevState: params.prevState,
      turnId: params.turnId,
      learnerText: params.learnerText,
      evidenceText: params.evidenceText,
      payload: parsed,
      latencyMs: params.latencyMs,
      clientHints: params.clientHints,
    });

    if (validation.ok && validation.draftAligned) {
      params.onText?.(validation.draftMessage);
      return {
        ok: true,
        message: validation.draftMessage,
        decision: validation.decision,
        annotations: validation.annotations,
        stagedPlan: pass1.stagedPlan,
        trace: trace1,
        ttftProseMs: Math.max(0, tPass1End - llmStart),
        proseMs: 0,
        worker: pass1.worker,
        singlePass: "hit",
      };
    }

    if (params.signal?.aborted) {
      return { ok: false, error: "aborted", trace: trace1, worker: pass1.worker };
    }

    const runWarmDirectiveRewrite = async (
      decision: ServerTurnDecision,
      mismatchReasons: string[],
    ): Promise<{ message: string; trace: AgyTurnTrace | undefined; firstProseAt: number | undefined; endAt: number }> => {
      const rewritePrompt = buildDirectiveRewritePrompt(decision.directive, decision.derivedGrade, mismatchReasons);
      let streamed = "";
      let firstProseAt: number | undefined;
      let trace2: AgyTurnTrace | undefined;
      const rewriteRes = await this.askAgy({
        fallbackWorker: params.fallbackWorker,
        fallbackWorkerName: "agy",
        modelId: params.modelId,
        systemPrompt: UNIFIED_ATTEMPT_COACH_SINGLE_PASS_SYSTEM,
        userPrompt: `${params.userPrompt}\n\n${rewritePrompt}`,
        deltaPrompt: rewritePrompt,
        sessionKey: params.sessionKey,
        expectedPriorTurns: undefined,
        keepAcknowledgedTurns: true,
        agentContext: params.agentContext,
        signal: params.signal,
        onStatus: params.onStatus,
        onTextReset: () => {
          streamed = "";
          firstProseAt = undefined;
          params.onTextReset?.();
        },
        onDelta: (delta) => {
          streamed += delta;
          const st = extractStreamableMessage(streamed);
          if (st && st.text.length > 0) {
            if (firstProseAt === undefined) firstProseAt = Date.now();
            params.onText?.(st.text);
          }
        },
        onTrace: (t) => {
          trace2 = t;
        },
      });
      const endAt = Date.now();
      const message = unwrapPossibleJsonMarkdown(rewriteRes.raw).trim();
      if (message && streamed.trimStart().startsWith("{")) {
        params.onText?.(message);
      }
      return { message, trace: trace2, firstProseAt, endAt };
    };

    // Pass 2 warm-session directive rewrite when assessment was valid but draft diverged from server directive.
    if (validation.ok) {
      const rewritten = await runWarmDirectiveRewrite(validation.decision, validation.mismatchReasons);
      const mergedTrace = this.mergeAgyTraces(trace1, rewritten.trace);
      const finalMessage = rewritten.message || validation.draftMessage;
      if (!finalMessage) {
        return { ok: false, error: "empty_rewrite_message", trace: mergedTrace, worker: pass1.worker };
      }
      if (!rewritten.message) params.onText?.(finalMessage);
      const ttftProseMs =
        rewritten.firstProseAt !== undefined
          ? Math.max(0, rewritten.firstProseAt - llmStart)
          : Math.max(0, rewritten.endAt - llmStart);
      const proseMs =
        rewritten.firstProseAt !== undefined ? Math.max(0, rewritten.endAt - rewritten.firstProseAt) : 0;
      return {
        ok: true,
        message: finalMessage,
        decision: validation.decision,
        annotations: validation.annotations,
        stagedPlan: pass1.stagedPlan,
        trace: mergedTrace,
        ttftProseMs,
        proseMs,
        worker: pass1.worker,
        singlePass: "rewrite",
      };
    }

    // Escape hatch B: malformed JSON or invalid criterion_id -> 1 bounded silent assessment repair.
    const rawTrimmed = pass1.raw.trim();
    const looksLikeJson = rawTrimmed.startsWith("{") || rawTrimmed.startsWith("```json");
    if (rawTrimmed) {
      const repaired = await this.repairMissingAssessment({
        isAgyRole: true,
        fallbackWorker: params.fallbackWorker,
        modelId: params.modelId,
        openRouterModel: params.openRouterModel,
        openRouterEffort: params.openRouterEffort,
        systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
        priorUserPrompt: params.userPrompt,
        coachMessage: rawTrimmed,
        agentContext: params.agentContext,
        signal: params.signal,
      });
      if (repaired.decision) {
        if (!looksLikeJson) {
          params.onText?.(rawTrimmed);
          return {
            ok: true,
            message: rawTrimmed,
            decision: repaired.decision,
            annotations: repaired.assessment?.annotations ?? [],
            stagedPlan: { ...pass1.stagedPlan, ...repaired },
            trace: trace1,
            ttftProseMs: Math.max(0, Date.now() - llmStart),
            proseMs: 0,
            worker: pass1.worker,
            singlePass: "tool_fallback",
          };
        }
        // Raw pass-1 output was malformed JSON; rewrite clean Markdown matching the repaired directive.
        const rewritten = await runWarmDirectiveRewrite(repaired.decision, [validation.reason]);
        const mergedTrace = this.mergeAgyTraces(trace1, rewritten.trace);
        if (rewritten.message) {
          const ttftProseMs =
            rewritten.firstProseAt !== undefined
              ? Math.max(0, rewritten.firstProseAt - llmStart)
              : Math.max(0, rewritten.endAt - llmStart);
          const proseMs =
            rewritten.firstProseAt !== undefined ? Math.max(0, rewritten.endAt - rewritten.firstProseAt) : 0;
          return {
            ok: true,
            message: rewritten.message,
            decision: repaired.decision,
            annotations: repaired.assessment?.annotations ?? [],
            stagedPlan: { ...pass1.stagedPlan, ...repaired },
            trace: mergedTrace,
            ttftProseMs,
            proseMs,
            worker: pass1.worker,
            singlePass: "rewrite",
          };
        }
      }
    }

    return {
      ok: false,
      error: `single_pass_invalid:${validation.reason}`,
      trace: trace1,
      worker: pass1.worker,
    };
  }

  private emitPerf(rec: PerfRecord, onPerf?: (rec: PerfRecord) => void): void {
    if (onPerf) onPerf(rec);
    else this.perf?.record(rec);
  }

  /** Evaluates a practice attempt directly via the configured LLM (ACP/agy or OpenRouter) against its ExerciseV2 contract. */
  async check(
    input: JudgeInput,
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<JudgeResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) {
      return {
        ok: false,
        grade: "again",
        message: "No judge configured—set OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL to check answers.",
        tier: "fallback",
        failed: true,
      };
    }
    return this.runSystem2(input, onText, onPerf, t0, signal, callbacks);
  }

  private parsePrereqs(raw: unknown): ExploreUnitSuggestion[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((u): u is { text: string; kind?: string; observe_only?: boolean } => typeof u?.text === "string" && u.text.trim().length > 4)
      .slice(0, 2)
      .map((u) => ({
        text: u.text.trim(),
        kind: typeof u.kind === "string" && u.kind.trim() ? u.kind.trim() : "definition",
        observe_only: false,
      }));
  }

  private parseAnnotations(raw: unknown, learnerText: string): InlineAnnotation[] {
    if (!Array.isArray(raw) || !learnerText.trim()) return [];
    const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const normFull = norm(learnerText);
    const out: InlineAnnotation[] = [];
    const usedQuotes = new Set<string>();
    for (const item of raw) {
      if (out.length >= 2) break;
      const obj = item as { quote?: unknown; note?: unknown; kind?: unknown } | null;
      if (!obj || typeof obj.quote !== "string" || typeof obj.note !== "string") continue;
      const quote = obj.quote.trim();
      const note = obj.note.trim();
      if (quote.length < 3 || quote.length > 140 || note.length < 3 || note.length > 240) continue;
      const nq = norm(quote);
      if (!nq || usedQuotes.has(nq)) continue;
      // Reject quoting virtually the entire multi-line submission — pins must be surgical.
      if (normFull.length > 100 && nq.length > normFull.length * 0.85) continue;
      if (!normFull.includes(nq)) continue;
      const kind: InlineAnnotation["kind"] =
        obj.kind === "slip" || obj.kind === "question" || obj.kind === "move" ? obj.kind : "question";
      usedQuotes.add(nq);
      out.push({ quote, note, kind });
    }
    return out;
  }

  private async runSystem2(
    input: JudgeInput,
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    t0 = Date.now(),
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<JudgeResult> {
    const turnMode: "CHECK" | "REVEAL" = input.showPivot ? "REVEAL" : "CHECK";
    const attemptBody = input.showPivot
      ? input.attempt.trim() || "(learner clicked Show answer)"
      : input.attempt.trim() || "(see attached sketch)";
    const exerciseV2 =
      input.exercise ??
      input.agentContext?.exercise ??
      synthesizeLegacyExerciseV2({
        unitId: input.unitId ?? "u",
        unitText: input.unitText,
        unitKind: input.unitKind,
        depth: input.depth,
        modality: "direct",
        prompt: input.prompt,
        expectedCrux: input.expectedCrux,
      });
    const currentAttemptState = normalizeAttemptState(
      input.attemptState ?? input.agentContext?.attemptState,
      exerciseV2,
      input.agentContext?.expectedRevision ?? 0,
    );
    const turnId = input.turnId ?? input.agentContext?.turnId ?? uuidv7();
    const recentTurns = (input.history ?? []).map((h) => ({ user: h.attempt, coach: h.feedback }));
    const packet = buildCanonicalTurnPacket({
      exercise: exerciseV2,
      attemptState: currentAttemptState,
      mode: turnMode,
      unitId: input.unitId ?? exerciseV2.unitIds[0] ?? "u",
      unitText: input.unitText,
      unitKind: input.unitKind,
      firstContact: input.firstContact,
      learnerInput: attemptBody,
      learnerMemory: input.learnerMemory,
      activeHabits: input.activeHabitItems,
      recentTurns,
    });
    const deltaText = packet.turnDelta;
    const userText = packet.fullPrompt;
    const userContent: unknown = input.sketchDataUrl
      ? [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: input.sketchDataUrl } },
        ]
      : userText;

    const tLlmStart = Date.now();
    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.drillWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "agy") : "openrouter";
    this.activeForegroundCalls++;
    try {
      if (this.canUseRawMarkdownMode(input.agentContext, Boolean(this.drillWorker))) {
        // 0ms REVEAL fast-path: pre-decide teach_then_close in TypeScript and stream directly with zero tool round-trip.
        const precomputedRevealDecision =
          turnMode === "REVEAL"
            ? decideAttemptTurn({
                mode: "REVEAL",
                exercise: exerciseV2,
                prevState: currentAttemptState,
                turnId,
                learnerText: attemptBody,
                latencyMs: input.latencyMs,
                clientHints: input.hintsUsed,
              })
            : null;
        const ctxWithText: JudgeAgentContext = {
          ...input.agentContext!,
          learnerText: input.attempt,
          exercise: exerciseV2,
          attemptState: currentAttemptState,
          turnId,
          latencyMs: input.latencyMs,
          clientHints: input.hintsUsed,
        };
        if (turnMode === "CHECK" && this.drillWorker && this.canUseSinglePassAcp(input.agentContext, true)) {
          const hasPrior = typeof input.expectedPriorTurns === "number" && input.expectedPriorTurns > 0;
          const sp = await this.runSinglePassAttemptTurn({
            mode: "CHECK",
            fallbackWorker: this.drillWorker,
            modelId: this.drillSlug,
            openRouterModel: this.drillModel,
            openRouterEffort: this.routing.drill.effort,
            exercise: exerciseV2,
            prevState: currentAttemptState,
            turnId,
            learnerText: input.attempt,
            evidenceText: input.evidenceText,
            userPrompt: userText,
            deltaPrompt: hasPrior ? deltaText : undefined,
            sessionKey: input.sessionKey,
            expectedPriorTurns: hasPrior ? input.expectedPriorTurns : undefined,
            agentContext: ctxWithText,
            sketchDataUrl: input.sketchDataUrl,
            latencyMs: input.latencyMs,
            clientHints: input.hintsUsed,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          if (!sp.ok) {
            this.emitPerf(
              this.buildPerf(t0, "check", this.drillModel, sp.worker, false, {
                trace: sp.trace,
                llmStart: tLlmStart,
                error: sp.error,
              }),
              onPerf,
            );
            return {
              ok: false,
              grade: "again",
              message: "Could not record assessment for that turn—please retry.",
              tier: "system2",
              failed: true,
            };
          }
          const closed = sp.decision.closed;
          const grade: Grade = sp.decision.derivedGrade ?? "again";
          const habitObserved = sp.stagedPlan.habitsObserved[0]?.habit_text ?? null;
          this.emitPerf(
            this.buildPerf(t0, "check", this.drillModel, sp.worker, true, {
              trace: sp.trace,
              ttftProseMs: sp.ttftProseMs,
              proseMs: sp.proseMs,
              tailJsonMs: 0,
              llmStart: tLlmStart,
              promptChars: userText.length,
              outputChars: sp.message.length,
              singlePass: sp.singlePass,
            }),
            onPerf,
          );
          return {
            ok: closed,
            grade,
            message: sp.message,
            tier: "system2",
            ...(sp.annotations.length > 0 ? { annotations: sp.annotations } : {}),
            habit_observed: habitObserved,
            ...(sp.stagedPlan.prereqLinks.length > 0 ? { prereq_links: sp.stagedPlan.prereqLinks } : {}),
            decision: sp.decision,
            ...(sp.decision.unscored ? { unscored: true } : {}),
          };
        }
        let mdOut: { message: string; stagedPlan: StagedTurnPlan; trace?: AgyTurnTrace; ttftProseMs?: number; proseMs?: number; worker: PerfWorker };
        if (this.drillWorker) {
          const hasPrior = typeof input.expectedPriorTurns === "number" && input.expectedPriorTurns > 0;
          mdOut = await this.askMarkdownWithTrace({
            fallbackWorker: this.drillWorker,
            fallbackWorkerName: "agy",
            modelId: this.drillSlug,
            systemPrompt: this.attemptCoachSystemPrompt(true),
            userPrompt: userText,
            deltaPrompt: hasPrior ? deltaText : undefined,
            sessionKey: input.sessionKey,
            expectedPriorTurns: hasPrior ? input.expectedPriorTurns : undefined,
            agentContext: ctxWithText,
            disableTools: turnMode === "REVEAL",
            sketchDataUrl: input.sketchDataUrl,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
        } else {
          const r = await this.askOpenRouterMarkdownWithTools({
            model: this.drillModel,
            effort: this.routing.drill.effort,
            temperature: 0.1,
            maxTokens: 1600,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            userContent,
            agentContext: ctxWithText,
            disableTools: turnMode === "REVEAL",
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          mdOut = { ...r, worker: "openrouter" };
        }
        agyTrace = mdOut.trace;
        ttftProseMs = mdOut.ttftProseMs;
        proseMs = mdOut.proseMs;
        tailJsonMs = 0;
        workerKind = mdOut.worker;

        let plan = mdOut.stagedPlan;
        const msg = mdOut.message.trim();
        if (precomputedRevealDecision) {
          plan = { ...plan, decision: precomputedRevealDecision };
        } else if (msg && !plan.assessment && !signal?.aborted) {
          const repaired = await this.repairMissingAssessment({
            isAgyRole: Boolean(this.drillWorker),
            fallbackWorker: this.drillWorker,
            modelId: this.drillSlug,
            openRouterModel: this.drillModel,
            openRouterEffort: this.routing.drill.effort,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            priorUserPrompt: userText,
            coachMessage: msg,
            agentContext: ctxWithText,
            signal,
          });
          if (repaired.decision) plan = { ...plan, decision: repaired.decision, assessment: repaired.assessment };
          else if (repaired.assessment) plan = { ...plan, assessment: repaired.assessment };
        }

        if (msg) {
          // Missing assessment after silent repair in CHECK mode -> retryable failure with zero learner penalty.
          if (!input.showPivot && !plan.decision && !plan.assessment) {
            this.emitPerf(
              this.buildPerf(t0, "check", this.drillModel, workerKind, false, {
                trace: agyTrace,
                error: "missing_assessment",
              }),
              onPerf,
            );
            return {
              ok: false,
              grade: "again",
              message: "Could not record assessment for that turn—please retry.",
              tier: "system2",
              failed: true,
            };
          }
          const decision =
            plan.decision ??
            decideAttemptTurn({
              mode: turnMode,
              exercise: exerciseV2,
              prevState: currentAttemptState,
              turnId,
              learnerText: input.evidenceText ?? input.attempt,
              helpGiven: plan.assessment?.help_given,
              legacyClosed: input.showPivot ? true : plan.assessment?.closed,
              legacyDemonstrated: !input.showPivot && Boolean(plan.assessment?.demonstrated),
              quality: plan.assessment?.quality ?? null,
              latencyMs: input.latencyMs,
              clientHints: input.hintsUsed,
            });
          const closed = decision.closed;
          const grade: Grade = decision.derivedGrade ?? "again";
          const annotations = plan.assessment?.annotations ?? [];
          const habitObserved = plan.habitsObserved[0]?.habit_text ?? null;
          this.emitPerf(
            this.buildPerf(t0, "check", this.drillModel, workerKind, true, {
              trace: agyTrace,
              ttftProseMs,
              proseMs,
              tailJsonMs: 0,
              llmStart: tLlmStart,
              promptChars: userText.length,
              outputChars: msg.length,
            }),
            onPerf,
          );
          return {
            ok: closed,
            grade,
            message: msg,
            tier: "system2",
            ...(annotations.length > 0 ? { annotations } : {}),
            habit_observed: habitObserved,
            ...(plan.prereqLinks.length > 0 ? { prereq_links: plan.prereqLinks } : {}),
            decision,
            ...(decision.unscored ? { unscored: true } : {}),
          };
        }
      }

      let raw = "";
      if (this.drillWorker) {
        const hasPrior = typeof input.expectedPriorTurns === "number" && input.expectedPriorTurns > 0;
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.drillWorker,
          fallbackWorkerName: "agy",
          modelId: this.drillSlug,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userPrompt: userText,
          deltaPrompt: hasPrior ? deltaText : undefined,
          sessionKey: input.sessionKey,
          expectedPriorTurns: hasPrior ? input.expectedPriorTurns : undefined,
          agentContext: input.agentContext,
          disableTools: turnMode === "REVEAL",
          sketchDataUrl: input.sketchDataUrl,
          signal,
          onText,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        raw = await this.askOpenRouterJsonWithTools({
          model: this.drillModel,
          effort: this.routing.drill.effort,
          temperature: 0.1,
          maxTokens: 1600,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userContent,
          agentContext: input.agentContext,
          disableTools: turnMode === "REVEAL",
          signal,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
      }
      const parsed = parseJudgeJson<{
        speech_act?: LearnerSpeechAct;
        help_given?: "none" | "nudge" | "step" | "solution";
        closed?: boolean;
        demonstrated?: boolean;
        observations?: unknown;
        ambiguous_request?: string | null;
        quality?: "fluent" | "solid" | "hesitant" | null;
        ok?: boolean;
        grade?: Grade;
        message?: string;
        diagnosis?: string | null;
        next?: string | null;
        annotations?: unknown;
        habit_observed?: string | null;
        missing_prereqs?: unknown;
      }>(raw);
      const directMsg = typeof parsed?.message === "string" && parsed.message.trim() ? parsed.message.trim() : null;
      const combined = directMsg || [parsed?.diagnosis, parsed?.next].filter((x): x is string => typeof x === "string" && x.trim().length > 0).join(" ");
      const parsedClosed =
        typeof parsed?.closed === "boolean"
          ? parsed.closed
          : typeof parsed?.ok === "boolean"
            ? parsed.ok
            : null;
      if (!parsed || parsedClosed === null || !combined) {
        throw new Error(`invalid JSON verdict (raw=${raw.slice(0, 180)})`);
      }
      const finalOk = input.showPivot ? true : parsedClosed;
      const demonstrated =
        typeof parsed.demonstrated === "boolean"
          ? parsed.demonstrated
          : parsedClosed && !input.showPivot && parsed.grade !== "again";
      const qualityGrade: Grade | null =
        parsed.quality === "fluent"
          ? "easy"
          : parsed.quality === "solid"
            ? "good"
            : parsed.quality === "hesitant"
              ? "hard"
              : null;
      const learnerOnlyText = input.evidenceText !== undefined ? input.evidenceText : input.attempt;
      const grade: Grade = finalOk
        ? input.showPivot || !demonstrated
          ? "again"
          : qualityGrade ??
            (parsed.grade && ["again", "hard", "good", "easy"].includes(parsed.grade)
              ? parsed.grade === "easy" && isHedgedAttempt(learnerOnlyText)
                ? "good"
                : parsed.grade
              : inferGrade(input.latencyMs, input.hintsUsed, undefined, learnerOnlyText))
        : "again";
      const missingPrereqs = this.parsePrereqs(parsed.missing_prereqs);
      const annotations = this.parseAnnotations(parsed.annotations, learnerOnlyText);
      const observations = parseJsonCriterionObservations(parsed.observations);
      const speechAct: LearnerSpeechAct | undefined =
        parsed.speech_act === "attempt" || parsed.speech_act === "clarification_question" || parsed.speech_act === "give_up"
          ? parsed.speech_act
          : undefined;
      const helpGiven =
        parsed.help_given === "none" ||
        parsed.help_given === "nudge" ||
        parsed.help_given === "step" ||
        parsed.help_given === "solution"
          ? parsed.help_given
          : undefined;
      const ambiguousRequest =
        typeof parsed.ambiguous_request === "string" && parsed.ambiguous_request.trim()
          ? parsed.ambiguous_request.trim()
          : null;
      const jsonDecision = decideAttemptTurn({
        mode: turnMode,
        exercise: exerciseV2,
        prevState: currentAttemptState,
        turnId,
        learnerText: learnerOnlyText,
        requireEvidenceRef: input.evidenceText !== undefined,
        ...(speechAct ? { speechAct } : {}),
        ...(helpGiven ? { helpGiven } : {}),
        ...(observations.length > 0 ? { observations } : {}),
        ...(ambiguousRequest ? { ambiguousRequest } : {}),
        legacyClosed: finalOk,
        legacyDemonstrated: demonstrated,
        quality: parsed.quality ?? (grade === "easy" ? "fluent" : grade === "hard" ? "hesitant" : "solid"),
        latencyMs: input.latencyMs,
        clientHints: input.hintsUsed,
      });
      // Keep the unified attempt ACP session warm across pass so post-rep follow-ups reuse 100% KV cache.
      this.emitPerf(
        this.buildPerf(t0, "check", this.drillModel, workerKind, true, {
          trace: agyTrace,
          ttftProseMs,
          proseMs,
          tailJsonMs,
          llmStart: tLlmStart,
          outputChars: raw.length,
          promptChars: userText.length,
        }),
        onPerf,
      );
      return {
        ok: jsonDecision.closed,
        grade: jsonDecision.derivedGrade ?? grade,
        message: combined,
        tier: "system2",
        ...(annotations.length > 0 ? { annotations } : {}),
        habit_observed: parsed.habit_observed ?? null,
        ...(missingPrereqs.length > 0 ? { missing_prereqs: missingPrereqs } : {}),
        decision: jsonDecision,
        ...(jsonDecision.unscored ? { unscored: true } : {}),
      };
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(
          this.buildPerf(t0, "check", this.drillModel, workerKind, false, {
            trace: agyTrace,
            aborted: true,
            error: "aborted",
          }),
          onPerf,
        );
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[judge] runSystem2 failed:", msg);
      this.emitPerf(
        this.buildPerf(t0, "check", this.drillModel, workerKind, false, {
          trace: agyTrace,
          error: msg,
        }),
        onPerf,
      );
      return {
        ok: false,
        grade: "again",
        message: "Could not reach the judge just now.",
        tier: "fallback",
        failed: true,
      };
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
  }

  /**
   * Evaluates an inline reply right inside Drill. Reuses the warm KV-cached ACP session from `check()`
   * so follow-up beats send only the new learner reply (~30-100 tokens instead of ~4.5k tokens).
   */
  async continueRep(
    input: {
      sessionKey?: string | undefined;
      prompt: string;
      expectedCrux?: string | undefined;
      firstContact?: boolean | undefined;
      showPivot?: boolean | undefined;
      unitId?: string | undefined;
      unitText: string;
      unitKind: string;
      depth: Depth;
      activeHabitItems?: { id: string; text: string }[] | undefined;
      exercise?: ExerciseV2 | undefined;
      attemptState?: AttemptState | undefined;
      turnId?: string | undefined;
      learnerMemory?: string | null | undefined;
      expectedPriorTurns?: number | undefined;
      agentContext?: JudgeAgentContext | undefined;
      attempt: string;
      feedback: string;
      turns: { role: "user" | "assistant"; text: string }[];
      reply: string;
      /** Learner-only text (e.g. typed blank entries without printed scaffolding) for verbatim evidence validation. */
      evidenceText?: string | undefined;
      revisedAttempt?: boolean;
      sketchDataUrl?: string | null | undefined;
      latencyMs: number | null;
      hintsUsed: number;
    },
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<JudgeResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) {
      return {
        ok: false,
        grade: "again",
        message: "Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL=agy/gemini-4-neon-low for inline replies.",
        tier: "fallback",
        failed: true,
      };
    }

    const recentTurns: { user: string; coach: string }[] = [];
    if (input.attempt.trim() || input.feedback.trim()) {
      recentTurns.push({ user: input.attempt.trim(), coach: input.feedback.trim() });
    }
    for (let i = 0; i < input.turns.length; i++) {
      const t = input.turns[i]!;
      if (t.role === "user") {
        const next = input.turns[i + 1];
        if (next && next.role === "assistant") {
          recentTurns.push({ user: t.text, coach: next.text });
          i++;
        } else {
          recentTurns.push({ user: t.text, coach: "" });
        }
      } else {
        recentTurns.push({ user: "", coach: t.text });
      }
    }

    const forceDirectPivot = Boolean(input.showPivot);
    const turnMode: "CHECK" | "REVEAL" = input.showPivot ? "REVEAL" : "CHECK";
    const replyBody =
      input.reply.trim() || (input.showPivot ? "(learner clicked Show answer)" : "(see attached sketch)");
    const exerciseV2 =
      input.exercise ??
      input.agentContext?.exercise ??
      synthesizeLegacyExerciseV2({
        unitId: input.unitId ?? "u",
        unitText: input.unitText,
        unitKind: input.unitKind,
        depth: input.depth,
        modality: "direct",
        prompt: input.prompt,
        expectedCrux: input.expectedCrux,
      });
    const currentAttemptState = normalizeAttemptState(
      input.attemptState ?? input.agentContext?.attemptState,
      exerciseV2,
      input.agentContext?.expectedRevision ?? 0,
    );
    const turnId = input.turnId ?? input.agentContext?.turnId ?? uuidv7();
    const packet = buildCanonicalTurnPacket({
      exercise: exerciseV2,
      attemptState: currentAttemptState,
      mode: turnMode,
      unitId: input.unitId ?? exerciseV2.unitIds[0] ?? "u",
      unitText: input.unitText,
      unitKind: input.unitKind,
      firstContact: input.firstContact,
      learnerInput: replyBody,
      revisedAttempt: Boolean(input.revisedAttempt),
      learnerMemory: input.learnerMemory,
      activeHabits: input.activeHabitItems,
      recentTurns,
    });
    const deltaUser = packet.turnDelta;
    const fullUser = packet.fullPrompt;
    const expectedPriorTurns = input.expectedPriorTurns ?? 1 + Math.floor(input.turns.length / 2);

    const userContent: unknown = input.sketchDataUrl
      ? [
          { type: "text", text: fullUser },
          { type: "image_url", image_url: { url: input.sketchDataUrl } },
        ]
      : fullUser;

    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.drillWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "agy") : "openrouter";
    this.activeForegroundCalls++;
    try {
      if (this.canUseRawMarkdownMode(input.agentContext, Boolean(this.drillWorker))) {
        const precomputedRevealDecision =
          turnMode === "REVEAL"
            ? decideAttemptTurn({
                mode: "REVEAL",
                exercise: exerciseV2,
                prevState: currentAttemptState,
                turnId,
                learnerText: replyBody,
                latencyMs: input.latencyMs,
                clientHints: input.hintsUsed,
              })
            : null;
        const ctxWithText: JudgeAgentContext = {
          ...input.agentContext!,
          learnerText: input.reply,
          exercise: exerciseV2,
          attemptState: currentAttemptState,
          turnId,
          latencyMs: input.latencyMs,
          clientHints: input.hintsUsed,
        };
        if (turnMode === "CHECK" && this.drillWorker && this.canUseSinglePassAcp(input.agentContext, true)) {
          const sp = await this.runSinglePassAttemptTurn({
            mode: "CHECK",
            fallbackWorker: this.drillWorker,
            modelId: this.drillSlug,
            openRouterModel: this.drillModel,
            openRouterEffort: this.routing.drill.effort,
            exercise: exerciseV2,
            prevState: currentAttemptState,
            turnId,
            learnerText: input.reply,
            evidenceText: input.evidenceText,
            userPrompt: fullUser,
            deltaPrompt: deltaUser,
            sessionKey: input.sessionKey,
            expectedPriorTurns,
            agentContext: ctxWithText,
            sketchDataUrl: input.sketchDataUrl,
            latencyMs: input.latencyMs,
            clientHints: input.hintsUsed,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          if (!sp.ok) {
            this.emitPerf(
              this.buildPerf(t0, "follow-up", this.drillModel, sp.worker, false, {
                trace: sp.trace,
                error: sp.error,
              }),
              onPerf,
            );
            return {
              ok: false,
              grade: "again",
              message: "Could not record assessment for that reply—please retry.",
              tier: "system2",
              failed: true,
            };
          }
          const closed = sp.decision.closed;
          const grade: Grade = sp.decision.derivedGrade ?? "again";
          const habitObserved = sp.stagedPlan.habitsObserved[0]?.habit_text ?? null;
          this.emitPerf(
            this.buildPerf(t0, "follow-up", this.drillModel, sp.worker, true, {
              trace: sp.trace,
              ttftProseMs: sp.ttftProseMs,
              proseMs: sp.proseMs,
              tailJsonMs: 0,
              promptChars: fullUser.length,
              outputChars: sp.message.length,
              singlePass: sp.singlePass,
            }),
            onPerf,
          );
          return {
            ok: closed,
            grade,
            message: sp.message,
            tier: "system2",
            ...(sp.annotations.length > 0 ? { annotations: sp.annotations } : {}),
            habit_observed: habitObserved,
            ...(sp.stagedPlan.prereqLinks.length > 0 ? { prereq_links: sp.stagedPlan.prereqLinks } : {}),
            decision: sp.decision,
            ...(sp.decision.unscored ? { unscored: true } : {}),
          };
        }
        let mdOut: { message: string; stagedPlan: StagedTurnPlan; trace?: AgyTurnTrace; ttftProseMs?: number; proseMs?: number; worker: PerfWorker };
        if (this.drillWorker) {
          mdOut = await this.askMarkdownWithTrace({
            fallbackWorker: this.drillWorker,
            fallbackWorkerName: "agy",
            modelId: this.drillSlug,
            systemPrompt: this.attemptCoachSystemPrompt(true),
            userPrompt: fullUser,
            deltaPrompt: deltaUser,
            sessionKey: input.sessionKey,
            expectedPriorTurns,
            agentContext: ctxWithText,
            disableTools: turnMode === "REVEAL",
            sketchDataUrl: input.sketchDataUrl,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
        } else {
          const r = await this.askOpenRouterMarkdownWithTools({
            model: this.drillModel,
            effort: this.routing.drill.effort,
            temperature: 0.1,
            maxTokens: 1400,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            userContent,
            agentContext: ctxWithText,
            disableTools: turnMode === "REVEAL",
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          mdOut = { ...r, worker: "openrouter" };
        }
        agyTrace = mdOut.trace;
        ttftProseMs = mdOut.ttftProseMs;
        proseMs = mdOut.proseMs;
        tailJsonMs = 0;
        workerKind = mdOut.worker;

        let plan = mdOut.stagedPlan;
        const msg = mdOut.message.trim();
        if (precomputedRevealDecision) {
          plan = { ...plan, decision: precomputedRevealDecision };
        } else if (msg && !plan.assessment && !signal?.aborted) {
          const repaired = await this.repairMissingAssessment({
            isAgyRole: Boolean(this.drillWorker),
            fallbackWorker: this.drillWorker,
            modelId: this.drillSlug,
            openRouterModel: this.drillModel,
            openRouterEffort: this.routing.drill.effort,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            priorUserPrompt: fullUser,
            coachMessage: msg,
            agentContext: ctxWithText,
            signal,
          });
          if (repaired.decision) plan = { ...plan, decision: repaired.decision, assessment: repaired.assessment };
          else if (repaired.assessment) plan = { ...plan, assessment: repaired.assessment };
        }

        if (msg) {
          if (!forceDirectPivot && !plan.decision && !plan.assessment) {
            this.emitPerf(
              this.buildPerf(t0, "follow-up", this.drillModel, workerKind, false, {
                trace: agyTrace,
                error: "missing_assessment",
              }),
              onPerf,
            );
            return {
              ok: false,
              grade: "again",
              message: "Could not record assessment for that reply—please retry.",
              tier: "system2",
              failed: true,
            };
          }
          const decision =
            plan.decision ??
            decideAttemptTurn({
              mode: turnMode,
              exercise: exerciseV2,
              prevState: currentAttemptState,
              turnId,
              learnerText: input.evidenceText ?? input.reply,
              helpGiven: plan.assessment?.help_given,
              legacyClosed: forceDirectPivot ? true : plan.assessment?.closed,
              legacyDemonstrated: !forceDirectPivot && Boolean(plan.assessment?.demonstrated),
              quality: plan.assessment?.quality ?? null,
              latencyMs: input.latencyMs,
              clientHints: input.hintsUsed,
            });
          const closed = decision.closed;
          const grade: Grade = decision.derivedGrade ?? "again";
          const annotations = plan.assessment?.annotations ?? [];
          const habitObserved = plan.habitsObserved[0]?.habit_text ?? null;
          this.emitPerf(
            this.buildPerf(t0, "follow-up", this.drillModel, workerKind, true, {
              trace: agyTrace,
              ttftProseMs,
              proseMs,
              tailJsonMs: 0,
              promptChars: fullUser.length,
              outputChars: msg.length,
            }),
            onPerf,
          );
          return {
            ok: closed,
            grade,
            message: msg,
            tier: "system2",
            ...(annotations.length > 0 ? { annotations } : {}),
            habit_observed: habitObserved,
            ...(plan.prereqLinks.length > 0 ? { prereq_links: plan.prereqLinks } : {}),
            decision,
            ...(decision.unscored ? { unscored: true } : {}),
          };
        }
      }

      let raw = "";
      if (this.drillWorker) {
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.drillWorker,
          fallbackWorkerName: "agy",
          modelId: this.drillSlug,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userPrompt: fullUser,
          deltaPrompt: deltaUser,
          sessionKey: input.sessionKey,
          expectedPriorTurns,
          agentContext: input.agentContext,
          disableTools: turnMode === "REVEAL",
          sketchDataUrl: input.sketchDataUrl,
          signal,
          onText,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        raw = await this.askOpenRouterJsonWithTools({
          model: this.drillModel,
          effort: this.routing.drill.effort,
          temperature: 0.1,
          maxTokens: 1400,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userContent,
          agentContext: input.agentContext,
          disableTools: turnMode === "REVEAL",
          signal,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
      }
      const parsed = parseJudgeJson<{
        speech_act?: LearnerSpeechAct;
        help_given?: "none" | "nudge" | "step" | "solution";
        closed?: boolean;
        demonstrated?: boolean;
        observations?: unknown;
        ambiguous_request?: string | null;
        quality?: "fluent" | "solid" | "hesitant" | null;
        ok?: boolean;
        grade?: Grade;
        message?: string;
        annotations?: unknown;
        habit_observed?: string | null;
        missing_prereqs?: unknown;
      }>(raw);
      const parsedClosed =
        typeof parsed?.closed === "boolean"
          ? parsed.closed
          : typeof parsed?.ok === "boolean"
            ? parsed.ok
            : null;
      if (parsed && parsedClosed !== null && typeof parsed.message === "string" && parsed.message.trim()) {
        const finalOk = forceDirectPivot ? true : parsedClosed;
        const demonstrated =
          typeof parsed.demonstrated === "boolean"
            ? parsed.demonstrated
            : parsedClosed && !input.showPivot && parsed.grade !== "again";
        const qualityGrade: Grade | null =
          parsed.quality === "fluent"
            ? "easy"
            : parsed.quality === "solid"
              ? "good"
              : parsed.quality === "hesitant"
                ? "hard"
                : null;
        const grade: Grade = finalOk
          ? input.showPivot || !demonstrated
            ? "again"
            : qualityGrade ??
              (parsed.grade && ["again", "hard", "good", "easy"].includes(parsed.grade)
                ? parsed.grade
                : "hard")
          : "again";
        const learnerOnlyReply = input.evidenceText !== undefined ? input.evidenceText : input.reply;
        const annotations = this.parseAnnotations(parsed.annotations, learnerOnlyReply);
        const observations = parseJsonCriterionObservations(parsed.observations);
        const speechAct: LearnerSpeechAct | undefined =
          parsed.speech_act === "attempt" || parsed.speech_act === "clarification_question" || parsed.speech_act === "give_up"
            ? parsed.speech_act
            : undefined;
        const helpGiven =
          parsed.help_given === "none" ||
          parsed.help_given === "nudge" ||
          parsed.help_given === "step" ||
          parsed.help_given === "solution"
            ? parsed.help_given
            : undefined;
        const ambiguousRequest =
          typeof parsed.ambiguous_request === "string" && parsed.ambiguous_request.trim()
            ? parsed.ambiguous_request.trim()
            : null;
        const jsonDecision = decideAttemptTurn({
          mode: turnMode,
          exercise: exerciseV2,
          prevState: currentAttemptState,
          turnId,
          learnerText: learnerOnlyReply,
          requireEvidenceRef: input.evidenceText !== undefined,
          ...(speechAct ? { speechAct } : {}),
          ...(helpGiven ? { helpGiven } : {}),
          ...(observations.length > 0 ? { observations } : {}),
          ...(ambiguousRequest ? { ambiguousRequest } : {}),
          legacyClosed: finalOk,
          legacyDemonstrated: demonstrated,
          quality: parsed.quality ?? (grade === "easy" ? "fluent" : grade === "hard" ? "hesitant" : "solid"),
          latencyMs: input.latencyMs,
          clientHints: input.hintsUsed,
        });
        // Keep the unified attempt ACP session warm across pass so post-rep follow-ups reuse 100% KV cache.
        this.emitPerf(
          this.buildPerf(t0, "follow-up", this.drillModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: fullUser.length,
          }),
          onPerf,
        );
        return {
          ok: jsonDecision.closed,
          grade: jsonDecision.derivedGrade ?? grade,
          message: parsed.message.trim(),
          tier: "system2",
          ...(annotations.length > 0 ? { annotations } : {}),
          ...(parsed.habit_observed ? { habit_observed: parsed.habit_observed } : {}),
          decision: jsonDecision,
          ...(jsonDecision.unscored ? { unscored: true } : {}),
        };
      }
      console.error("[judge] continueRep invalid JSON:", raw.slice(0, 180));
      this.emitPerf(this.buildPerf(t0, "follow-up", this.drillModel, workerKind, false, { trace: agyTrace, error: "invalid JSON" }), onPerf);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(this.buildPerf(t0, "follow-up", this.drillModel, workerKind, false, { trace: agyTrace, aborted: true, error: "aborted" }), onPerf);
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[judge] continueRep failed:", msg);
      this.emitPerf(this.buildPerf(t0, "follow-up", this.drillModel, workerKind, false, { trace: agyTrace, error: msg }), onPerf);
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return {
      ok: false,
      grade: "again",
      message: "Could not check that reply just now.",
      tier: "fallback",
      failed: true,
    };
  }

  /**
   * Answers a learner question on an open drill without invoking the grader or closing the rep.
   * Shares `UNIFIED_ATTEMPT_COACH_SYSTEM` and the same `attempt:${userId}:${attemptId}` ACP session
   * as `check()` and `continueRep()` so interleaved Ask/Submit turns share 100% KV prefix cache
   * with zero context drops.
   */
  async clarifyDrill(
    input: {
      sessionKey?: string | undefined;
      expectedPriorTurns?: number | undefined;
      agentContext?: JudgeAgentContext | undefined;
      prompt: string;
      starter?: string | null | undefined;
      unitId?: string | undefined;
      unitText: string;
      unitKind?: string | undefined;
      depth?: Depth | undefined;
      exercise?: ExerciseV2 | undefined;
      attemptState?: AttemptState | undefined;
      activeHabitItems?: { id: string; text: string }[] | undefined;
      turnId?: string | undefined;
      question: string;
      turns: { role: "user" | "assistant"; text: string }[];
      learnerMemory?: string | null | undefined;
    },
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<{ message: string; substantive_help: boolean; help_level: ClarifyHelpLevel; decision?: ServerTurnDecision; failed?: boolean }> {
    const t0 = Date.now();
    if (!this.apiKey && !this.clarifyWorker) {
      return {
        message: "Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL to ask clarifying questions.",
        substantive_help: false,
        help_level: "none",
        failed: true,
      };
    }

    const recentTurns: { user: string; coach: string }[] = [];
    for (let i = 0; i < input.turns.length; i++) {
      const t = input.turns[i]!;
      if (t.role === "user") {
        const next = input.turns[i + 1];
        if (next && next.role === "assistant") {
          recentTurns.push({ user: t.text, coach: next.text });
          i++;
        } else {
          recentTurns.push({ user: t.text, coach: "" });
        }
      } else {
        recentTurns.push({ user: "", coach: t.text });
      }
    }
    const exerciseV2 =
      input.exercise ??
      input.agentContext?.exercise ??
      synthesizeLegacyExerciseV2({
        unitId: input.unitId ?? "u",
        unitText: input.unitText,
        unitKind: input.unitKind ?? "concept",
        depth: input.depth ?? "recall",
        modality: "direct",
        prompt: input.prompt,
        starter: input.starter ?? null,
      });
    const currentAttemptState = normalizeAttemptState(
      input.attemptState ?? input.agentContext?.attemptState,
      exerciseV2,
      input.agentContext?.expectedRevision ?? 0,
    );
    const turnId = input.turnId ?? input.agentContext?.turnId ?? uuidv7();
    const packet = buildCanonicalTurnPacket({
      exercise: exerciseV2,
      attemptState: currentAttemptState,
      mode: "CLARIFY",
      unitId: input.unitId ?? exerciseV2.unitIds[0] ?? "u",
      unitText: input.unitText,
      unitKind: input.unitKind ?? "concept",
      learnerInput: input.question.trim(),
      learnerMemory: input.learnerMemory,
      activeHabits: input.activeHabitItems,
      recentTurns,
    });
    const deltaMsg = packet.turnDelta;
    const userMsg = packet.fullPrompt;

    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.clarifyWorker
      ? this.acpClient && !this.acpClient.isUnsupported
        ? "acp"
        : "agy"
      : "openrouter";
    this.activeForegroundCalls++;
    try {
      if (this.canUseRawMarkdownMode(input.agentContext, Boolean(this.clarifyWorker))) {
        const ctxWithText: JudgeAgentContext = {
          ...input.agentContext!,
          learnerText: input.question,
          exercise: exerciseV2,
          attemptState: currentAttemptState,
          turnId,
        };
        if (this.clarifyWorker && this.canUseSinglePassAcp(input.agentContext, true)) {
          const clarifyMode: "CLARIFY" | "HINT" = input.agentContext?.mode === "HINT" ? "HINT" : "CLARIFY";
          const sp = await this.runSinglePassAttemptTurn({
            mode: clarifyMode,
            fallbackWorker: this.clarifyWorker,
            modelId: this.clarifySlug,
            openRouterModel: this.clarifyModel,
            openRouterEffort: this.routing.clarify.effort,
            exercise: exerciseV2,
            prevState: currentAttemptState,
            turnId,
            learnerText: input.question,
            userPrompt: userMsg,
            deltaPrompt: deltaMsg,
            sessionKey: input.sessionKey,
            expectedPriorTurns: input.expectedPriorTurns,
            agentContext: ctxWithText,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          if (sp.ok) {
            const hg = sp.decision.supportLevel;
            const helpLevel: ClarifyHelpLevel =
              hg === "none" ? "none" : hg === "nudge" ? "hint" : hg === "step" ? "step" : hg === "solution" ? "solution" : "unknown";
            this.emitPerf(
              this.buildPerf(t0, "follow-up", this.clarifyModel, sp.worker, true, {
                trace: sp.trace,
                ttftProseMs: sp.ttftProseMs,
                proseMs: sp.proseMs,
                tailJsonMs: 0,
                promptChars: userMsg.length,
                outputChars: sp.message.length,
                singlePass: sp.singlePass,
              }),
              onPerf,
            );
            return {
              message: sp.message,
              substantive_help: helpLevel !== "none",
              help_level: helpLevel,
              decision: sp.decision,
            };
          }
          this.emitPerf(
            this.buildPerf(t0, "follow-up", this.clarifyModel, sp.worker, false, {
              trace: sp.trace,
              aborted: Boolean(signal?.aborted),
              error: sp.error,
            }),
            onPerf,
          );
          return {
            message: "Could not answer that question—please retry.",
            substantive_help: false,
            help_level: "unknown",
            failed: true,
          };
        }
        let mdOut: { message: string; stagedPlan: StagedTurnPlan; trace?: AgyTurnTrace; ttftProseMs?: number; proseMs?: number; worker: PerfWorker };
        if (this.clarifyWorker) {
          mdOut = await this.askMarkdownWithTrace({
            fallbackWorker: this.clarifyWorker,
            fallbackWorkerName: "agy",
            modelId: this.clarifySlug,
            systemPrompt: this.attemptCoachSystemPrompt(true),
            userPrompt: userMsg,
            deltaPrompt: deltaMsg,
            sessionKey: input.sessionKey,
            expectedPriorTurns: input.expectedPriorTurns,
            agentContext: ctxWithText,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
        } else {
          const r = await this.askOpenRouterMarkdownWithTools({
            model: this.clarifyModel,
            effort: this.routing.clarify.effort,
            temperature: 0.2,
            maxTokens: 1400,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            userContent: userMsg,
            agentContext: ctxWithText,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          mdOut = { ...r, worker: "openrouter" };
        }
        agyTrace = mdOut.trace;
        ttftProseMs = mdOut.ttftProseMs;
        proseMs = mdOut.proseMs;
        tailJsonMs = 0;
        workerKind = mdOut.worker;

        let plan = mdOut.stagedPlan;
        const msg = mdOut.message.trim();
        if (msg && !plan.assessment && !signal?.aborted) {
          const repaired = await this.repairMissingAssessment({
            isAgyRole: Boolean(this.clarifyWorker),
            fallbackWorker: this.clarifyWorker,
            modelId: this.clarifySlug,
            openRouterModel: this.clarifyModel,
            openRouterEffort: this.routing.clarify.effort,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            priorUserPrompt: userMsg,
            coachMessage: msg,
            agentContext: ctxWithText,
            signal,
          });
          if (repaired.decision) plan = { ...plan, decision: repaired.decision, assessment: repaired.assessment };
          else if (repaired.assessment) plan = { ...plan, assessment: repaired.assessment };
        }
        if (msg) {
          const hg = plan.decision?.supportLevel ?? plan.assessment?.help_given;
          const helpLevel: ClarifyHelpLevel =
            hg === "none" ? "none" : hg === "nudge" ? "hint" : hg === "step" ? "step" : hg === "solution" ? "solution" : "unknown";
          const decision =
            plan.decision ??
            decideAttemptTurn({
              mode: "CLARIFY",
              exercise: exerciseV2,
              prevState: currentAttemptState,
              turnId,
              learnerText: input.question,
              helpGiven: hg ?? "none",
            });
          this.emitPerf(
            this.buildPerf(t0, "follow-up", this.clarifyModel, workerKind, true, {
              trace: agyTrace,
              ttftProseMs,
              proseMs,
              tailJsonMs: 0,
              promptChars: userMsg.length,
              outputChars: msg.length,
            }),
            onPerf,
          );
          return {
            message: msg,
            substantive_help: helpLevel !== "none",
            help_level: helpLevel,
            decision,
          };
        }
      }

      let raw = "";
      if (this.clarifyWorker) {
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.clarifyWorker,
          fallbackWorkerName: "agy",
          modelId: this.clarifySlug,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userPrompt: userMsg,
          deltaPrompt: deltaMsg,
          sessionKey: input.sessionKey,
          expectedPriorTurns: input.expectedPriorTurns,
          agentContext: input.agentContext,
          signal,
          onText,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        raw = await this.askOpenRouterJsonWithTools({
          model: this.clarifyModel,
          effort: this.routing.clarify.effort,
          temperature: 0.2,
          maxTokens: 1400,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userContent: userMsg,
          agentContext: input.agentContext,
          signal,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
      }
      const parsed = parseJudgeJson<{
        message?: string;
        substantive_help?: boolean;
        help_level?: string;
        help_given?: string;
      }>(raw);
      if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
        const rawLevel = parsed.help_given ?? parsed.help_level;
        const helpLevel: ClarifyHelpLevel =
          rawLevel === "none"
            ? "none"
            : rawLevel === "nudge" || rawLevel === "hint"
              ? "hint"
              : rawLevel === "step"
                ? "step"
                : rawLevel === "solution"
                  ? "solution"
                  : parsed.substantive_help
                    ? "step"
                    : "none";
        const substantive = helpLevel !== "none" || Boolean(parsed.substantive_help);
        const mappedSupport =
          helpLevel === "solution"
            ? "solution"
            : helpLevel === "step"
              ? "step"
              : helpLevel === "hint"
                ? "nudge"
                : substantive
                  ? "step"
                  : "none";
        const decision = decideAttemptTurn({
          mode: "CLARIFY",
          exercise: exerciseV2,
          prevState: currentAttemptState,
          turnId,
          learnerText: input.question,
          helpGiven: mappedSupport,
        });
        this.emitPerf(
          this.buildPerf(t0, "follow-up", this.clarifyModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: userMsg.length,
          }),
          onPerf,
        );
        return {
          message: parsed.message.trim(),
          substantive_help: substantive,
          help_level: helpLevel,
          decision,
        };
      }
      if (raw.trim()) {
        // Malformed metadata fallback: never silently stamp substantive_help=false when prose was delivered.
        this.emitPerf(
          this.buildPerf(t0, "follow-up", this.clarifyModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: userMsg.length,
          }),
          onPerf,
        );
        return { message: raw.trim(), substantive_help: true, help_level: "unknown" };
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(
          this.buildPerf(t0, "follow-up", this.clarifyModel, workerKind, false, { trace: agyTrace, aborted: true, error: "aborted" }),
          onPerf,
        );
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[judge] clarifyDrill failed:", msg);
      this.emitPerf(
        this.buildPerf(t0, "follow-up", this.clarifyModel, workerKind, false, { trace: agyTrace, error: msg }),
        onPerf,
      );
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return {
      message: "Could not answer that question just now.",
      substantive_help: false,
      help_level: "none",
      failed: true,
    };
  }

  /**
   * Handles a post-verdict reflection turn (`mode="POST_REP"`) on the SAME warm unified attempt
   * session (`attempt:${userId}:${attemptId}`), preserving 100% KV prefix cache and full context
   * from the just-completed rep while supporting optional self-healing `rep_fix` actions.
   */
  async postRepFollowUp(
    input: {
      sessionKey: string;
      expectedPriorTurns?: number | undefined;
      agentContext?: JudgeAgentContext | undefined;
      reply: string;
      grade: Grade;
      sketchDataUrl?: string | null | undefined;
      exercise: ExerciseV2;
      attemptState?: AttemptState | undefined;
      unitId?: string | undefined;
      unitText?: string | undefined;
      unitKind?: string | undefined;
      learnerMemory?: string | null | undefined;
      activeHabitItems?: { id: string; text: string }[] | undefined;
      recentTurns?: { user: string; coach: string; kind?: "clarify" | "starter" }[] | undefined;
      checkResults?: ExploreCheckResult[] | undefined;
    },
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<ExploreResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.drillWorker) {
      return {
        message: "Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL for post-rep follow-ups.",
        suggested_units: [],
        failed: true,
      };
    }

    const stateForPost = normalizeAttemptState(
      input.attemptState,
      input.exercise,
      input.agentContext?.expectedRevision ?? 0,
    );
    const { turnDelta: deltaMsg, fullPrompt: fullMsg } = buildCanonicalTurnPacket({
      exercise: input.exercise,
      attemptState: stateForPost,
      mode: "POST_REP",
      unitId: input.unitId ?? input.exercise.unitIds[0] ?? "u",
      unitText: input.unitText ?? "",
      unitKind: input.unitKind ?? "concept",
      learnerInput: input.reply.trim() || "(see attached sketch)",
      learnerMemory: input.learnerMemory,
      activeHabits: input.activeHabitItems,
      recentTurns: input.recentTurns,
      settledGrade: input.grade,
      checkResults: input.checkResults,
    });

    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.drillWorker
      ? this.acpClient && !this.acpClient.isUnsupported
        ? "acp"
        : "agy"
      : "openrouter";
    this.activeForegroundCalls++;
    try {
      if (this.canUseRawMarkdownMode(input.agentContext, Boolean(this.drillWorker))) {
        const ctxWithText: JudgeAgentContext = { ...input.agentContext!, learnerText: input.reply };
        let mdOut: { raw: string; message: string; stagedPlan: StagedTurnPlan; trace?: AgyTurnTrace; ttftProseMs?: number; proseMs?: number; worker: PerfWorker };
        if (this.drillWorker) {
          mdOut = await this.askMarkdownWithTrace({
            fallbackWorker: this.drillWorker,
            fallbackWorkerName: "agy",
            modelId: this.drillSlug,
            systemPrompt: this.attemptCoachSystemPrompt(true),
            userPrompt: fullMsg,
            deltaPrompt: deltaMsg,
            sessionKey: input.sessionKey,
            expectedPriorTurns: input.expectedPriorTurns,
            agentContext: ctxWithText,
            sketchDataUrl: input.sketchDataUrl,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
        } else {
          const content: unknown = input.sketchDataUrl
            ? [
                { type: "text", text: fullMsg },
                { type: "image_url", image_url: { url: input.sketchDataUrl } },
              ]
            : fullMsg;
          const r = await this.askOpenRouterMarkdownWithTools({
            model: this.drillModel,
            effort: this.routing.drill.effort,
            temperature: 0.25,
            maxTokens: 1800,
            systemPrompt: UNIFIED_ATTEMPT_COACH_MD_SYSTEM,
            userContent: content,
            agentContext: ctxWithText,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          mdOut = { ...r, worker: "openrouter" };
        }
        agyTrace = mdOut.trace;
        ttftProseMs = mdOut.ttftProseMs;
        proseMs = mdOut.proseMs;
        tailJsonMs = 0;
        workerKind = mdOut.worker;
        const parsedPost = parseExploreTurnPayload(mdOut.raw || mdOut.message);
        const msg = parsedPost.message.trim();
        if (msg) {
          const adj = mdOut.stagedPlan.repAdjustment;
          const repFix: ExploreRepFix | null = adj
            ? {
                ...(adj.reworded_unit ? { reworded_unit: adj.reworded_unit } : {}),
                ...(adj.improved_prompt ? { improved_prompt: adj.improved_prompt } : {}),
                ...(adj.recommended_grade ? { recommended_grade: adj.recommended_grade } : {}),
              }
            : null;
          this.emitPerf(
            this.buildPerf(t0, "explore", this.drillModel, workerKind, true, {
              trace: agyTrace,
              ttftProseMs,
              proseMs,
              tailJsonMs: 0,
              promptChars: fullMsg.length,
              outputChars: msg.length,
            }),
            onPerf,
          );
          return {
            message: msg,
            ...(parsedPost.check ? { check: parsedPost.check } : {}),
            ...(parsedPost.check_context ? { check_context: parsedPost.check_context } : {}),
            ...(parsedPost.checks ? { checks: parsedPost.checks } : {}),
            ...(parsedPost.branches ? { branches: parsedPost.branches } : {}),
            suggested_units: mdOut.stagedPlan.candidateUnits.map((u) => ({
              text: u.text,
              kind: u.kind,
              observe_only: u.observe_only,
              told: u.told,
              rests_on: u.rests_on,
            })),
            rep_fix: repFix,
            ...(mdOut.stagedPlan.prereqLinks.length > 0 ? { prereq_links: mdOut.stagedPlan.prereqLinks } : {}),
            ...(mdOut.stagedPlan.habitsObserved[0] ? { habit_observed: mdOut.stagedPlan.habitsObserved[0].habit_text } : {}),
          };
        }
      }

      let raw = "";
      if (this.drillWorker) {
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.drillWorker,
          fallbackWorkerName: "agy",
          modelId: this.drillSlug,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userPrompt: fullMsg,
          deltaPrompt: deltaMsg,
          sessionKey: input.sessionKey,
          expectedPriorTurns: input.expectedPriorTurns,
          agentContext: input.agentContext,
          sketchDataUrl: input.sketchDataUrl,
          signal,
          onText,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        const content: unknown = input.sketchDataUrl
          ? [
              { type: "text", text: fullMsg },
              { type: "image_url", image_url: { url: input.sketchDataUrl } },
            ]
          : fullMsg;
        raw = await this.askOpenRouterJsonWithTools({
          model: this.drillModel,
          effort: this.routing.drill.effort,
          temperature: 0.25,
          maxTokens: 1800,
          systemPrompt: UNIFIED_ATTEMPT_COACH_SYSTEM,
          userContent: content,
          agentContext: input.agentContext,
          signal,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
      }
      const parsed = parseExploreTurnPayload(raw);
      if (parsed.message) {
        const rf = parsed.rep_fix;
        const repFix =
          rf && typeof rf === "object"
            ? {
                reworded_unit: typeof rf.reworded_unit === "string" && rf.reworded_unit.trim() ? rf.reworded_unit.trim() : null,
                improved_prompt: typeof rf.improved_prompt === "string" && rf.improved_prompt.trim() ? rf.improved_prompt.trim() : null,
                recommended_grade:
                  rf.recommended_grade && ["again", "hard", "good", "easy"].includes(rf.recommended_grade)
                    ? (rf.recommended_grade as Grade)
                    : null,
              }
            : null;
        const hasFix = Boolean(repFix && (repFix.reworded_unit || repFix.improved_prompt || repFix.recommended_grade));
        this.emitPerf(
          this.buildPerf(t0, "explore", this.drillModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: fullMsg.length,
          }),
          onPerf,
        );
        return {
          message: parsed.message,
          ...(parsed.check ? { check: parsed.check } : {}),
          ...(parsed.check_context ? { check_context: parsed.check_context } : {}),
          ...(parsed.checks ? { checks: parsed.checks } : {}),
          ...(parsed.branches ? { branches: parsed.branches } : {}),
          suggested_units: [],
          ...(hasFix && repFix ? { rep_fix: repFix } : {}),
        };
      }
      const fallbackProse = unwrapPossibleJsonMarkdown(raw);
      if (fallbackProse) {
        return { message: fallbackProse, suggested_units: [] };
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(
          this.buildPerf(t0, "explore", this.drillModel, workerKind, false, { trace: agyTrace, aborted: true, error: "aborted" }),
          onPerf,
        );
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[judge] postRepFollowUp failed:", msg);
      this.emitPerf(
        this.buildPerf(t0, "explore", this.drillModel, workerKind, false, { trace: agyTrace, error: msg }),
        onPerf,
      );
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return {
      message: "Could not reach the coach just now—try again in a moment.",
      suggested_units: [],
      failed: true,
    };
  }

  /**
   * Ephemeral blank-drill ("+") exploration coach: helps the learner actively work through a new
   * idea or problem in place on a strong reasoning model (`exploreModel`, e.g. gemini-4-neon-low).
   */
  async explore(
    input: {
      sessionKey?: string | undefined;
      agentContext?: JudgeAgentContext | undefined;
      initial: string;
      sketchDataUrl?: string | null | undefined;
      turns: { role: "user" | "assistant"; text: string }[];
      reply?: string | undefined;
      activeHabits: string[];
      learnerMemory?: string | null | undefined;
      repContext?: { unitText: string; depth: Depth; prompt: string; grade: Grade } | undefined;
      diagnosticMcq?:
        | {
            prompt: string;
            choices: string[];
            unitText: string;
            prereqs: string[];
          }
        | undefined;
      checkResults?: ExploreCheckResult[] | undefined;
    },
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
    callbacks?: JudgeStreamCallbacks,
  ): Promise<ExploreResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) {
      return {
        message: "Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL=agy/gemini-4-neon-low to run explorations.",
        suggested_units: [],
        failed: true,
      };
    }

    const repMetaRule = input.repContext
      ? `\n\nMETA-FEEDBACK ON THE COMPLETED REP (self-healing):
- This follow-up sits directly below a completed drill rep (Unit: "${input.repContext.unitText}" | Prompt: "${input.repContext.prompt}" | Depth: ${input.repContext.depth} | Grade: ${input.repContext.grade}).
- If the learner is commenting on the drill itself—e.g. an ambiguous/poorly worded prompt, a bad map unit, a hint that spoiled the answer, or a grade/interval that felt too generous or too harsh—acknowledge candidly in "message" AND emit "rep_fix" with any fixes that are warranted:
  - "reworded_unit": cleaner standalone map-unit statement, or null.
  - "improved_prompt": sharper, unambiguous drill prompt for next review (names the starting setup clearly, hides only the trick), or null.
  - "recommended_grade": "again" | "hard" | "good" | "easy" if the schedule should change, or null.
- On normal conceptual follow-up questions, leave "rep_fix": null.`
      : "";

    const diagnosticRule = input.diagnosticMcq
      ? `\n\nDIAGNOSTIC GAP-FINDING MODE (the learner chose "I don't know" on a practice MCQ):
- DO NOT reveal, name, or spoil the correct answer to the original MCQ in "message", "check_context", or any check stem.
- Keep "message" very brief and calm (1–2 sentences): acknowledge the original question without lecturing, and invite the learner to locate the exact missing step using the easier diagnostic checks below.
- REQUIRED: emit a "checks" array of 3 stepped, easier diagnostic multiple-choice checks (difficulty "easy", "easy", "medium") that decompose the underlying prerequisites and intermediate steps of the original question from the ground up, so the learner's answers pinpoint the exact gap.
- Every diagnostic check must have 3–4 concise, mutually exclusive choices with a crisp 1-sentence "why" explaining that sub-step (never spoiling the final answer to the original MCQ).
- Include a concise 1-line "check_context" tying the diagnostic checks to the original setup, and 2 short "branches" (e.g. "Walk through the step I missed" and "I see it now — let me solve the original question").`
      : "";

    const sys = `${EXPLORE_HOT_SYSTEM}${repMetaRule}${diagnosticRule}`;
    const mdSys = `${EXPLORE_HOT_MD_SYSTEM}${diagnosticRule}`;

    const thread = input.turns
      .slice(-20)
      .map((t) => `${t.role === "user" ? "Learner" : "Coach"}: ${t.text}`)
      .join("\n");

    const mem = trimLearnerMemory(input.learnerMemory);
    const checkResultsBlock = formatCheckResultsXml(input.checkResults);
    const diagnosticBlock = input.diagnosticMcq
      ? [
          "<diagnostic_target>",
          `Original MCQ prompt: ${input.diagnosticMcq.prompt}`,
          input.diagnosticMcq.choices.length > 0
            ? `Original choices (DO NOT reveal which is correct):\n${input.diagnosticMcq.choices.map((c, i) => `${i + 1}. ${c}`).join("\n")}`
            : "",
          input.diagnosticMcq.unitText
            ? `Underlying target concept (private — decompose into easier prerequisite checks without giving away the final answer): ${input.diagnosticMcq.unitText}`
            : "",
          input.diagnosticMcq.prereqs.length > 0
            ? `Known prerequisites (rests_on):\n${input.diagnosticMcq.prereqs.slice(0, 5).map((p) => `- ${p}`).join("\n")}`
            : "",
          "</diagnostic_target>",
        ]
          .filter(Boolean)
          .join("\n")
      : "";
    const lines = [
      mem ? `Learner preferences & background (use as defaults, not rigid rules):\n${mem}` : "",
      input.activeHabits.length ? `Active thinking moves:\n- ${input.activeHabits.slice(0, 8).join("\n- ")}` : "",
      diagnosticBlock,
      `Learner opening prompt/attempt:\n${input.initial.trim() || "(see attached sketch)"}`,
      thread ? `Exchange so far:\n${thread}` : "",
      checkResultsBlock,
      input.reply?.trim() ? `Learner latest reply:\n${input.reply.trim()}` : "",
    ].filter(Boolean);

    const fullUser = lines.join("\n\n");
    const rawDeltaReply = input.reply?.trim()
      ? `Learner latest reply:\n${input.reply.trim()}`
      : `Learner latest reply:\n${input.initial.trim() || "(see attached sketch)"}`;
    const deltaUser = [diagnosticBlock, checkResultsBlock, rawDeltaReply].filter(Boolean).join("\n\n");
    const expectedPriorTurns = Math.ceil(input.turns.length / 2);

    const userContent: unknown = input.sketchDataUrl
      ? [
          { type: "text", text: fullUser },
          { type: "image_url", image_url: { url: input.sketchDataUrl } },
        ]
      : fullUser;

    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.agyWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "agy") : "openrouter";
    this.activeForegroundCalls++;
    try {
      if (!input.repContext && this.canUseRawMarkdownMode(input.agentContext, Boolean(this.agyWorker))) {
        const ctxWithText: JudgeAgentContext = {
          ...input.agentContext!,
          learnerText: input.reply?.trim() || input.initial,
        };
        let mdOut: { raw: string; message: string; stagedPlan: StagedTurnPlan; trace?: AgyTurnTrace; ttftProseMs?: number; proseMs?: number; worker: PerfWorker };
        if (this.agyWorker) {
          mdOut = await this.askMarkdownWithTrace({
            fallbackWorker: this.agyWorker,
            fallbackWorkerName: "agy",
            modelId: this.exploreSlug,
            systemPrompt: mdSys,
            userPrompt: fullUser,
            deltaPrompt: input.turns.length > 0 ? deltaUser : undefined,
            sessionKey: input.sessionKey,
            expectedPriorTurns: input.turns.length > 0 ? expectedPriorTurns : undefined,
            agentContext: ctxWithText,
            sketchDataUrl: input.sketchDataUrl,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
        } else {
          const r = await this.askOpenRouterMarkdownWithTools({
            model: this.exploreModel,
            effort: this.llmEffort,
            temperature: 0.2,
            maxTokens: 1800,
            systemPrompt: mdSys,
            userContent,
            agentContext: ctxWithText,
            signal,
            onText,
            onStatus: callbacks?.onStatus,
            onTextReset: callbacks?.onTextReset,
          });
          mdOut = { ...r, worker: "openrouter" };
        }
        agyTrace = mdOut.trace;
        ttftProseMs = mdOut.ttftProseMs;
        proseMs = mdOut.proseMs;
        tailJsonMs = 0;
        workerKind = mdOut.worker;
        const parsedExp = parseExploreTurnPayload(mdOut.raw || mdOut.message);
        const msg = parsedExp.message.trim();
        if (msg) {
          this.emitPerf(
            this.buildPerf(t0, "explore", this.exploreModel, workerKind, true, {
              trace: agyTrace,
              ttftProseMs,
              proseMs,
              tailJsonMs: 0,
              promptChars: fullUser.length,
              outputChars: msg.length,
            }),
            onPerf,
          );
          return {
            message: msg,
            ...(parsedExp.check ? { check: parsedExp.check } : {}),
            ...(parsedExp.check_context ? { check_context: parsedExp.check_context } : {}),
            ...(parsedExp.checks ? { checks: parsedExp.checks } : {}),
            ...(parsedExp.branches ? { branches: parsedExp.branches } : {}),
            ...(parsedExp.title ? { title: parsedExp.title } : {}),
            suggested_units: mdOut.stagedPlan.candidateUnits.map((u) => ({
              text: u.text,
              kind: u.kind,
              observe_only: u.observe_only,
              told: u.told,
              rests_on: u.rests_on,
            })),
            ...(mdOut.stagedPlan.prereqLinks.length > 0 ? { prereq_links: mdOut.stagedPlan.prereqLinks } : {}),
            ...(mdOut.stagedPlan.habitsObserved[0] ? { habit_observed: mdOut.stagedPlan.habitsObserved[0].habit_text } : {}),
          };
        }
      }

      let raw = "";
      if (this.agyWorker) {
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.agyWorker,
          fallbackWorkerName: "agy",
          modelId: this.exploreSlug,
          systemPrompt: sys,
          userPrompt: fullUser,
          deltaPrompt: input.turns.length > 0 ? deltaUser : undefined,
          sessionKey: input.sessionKey,
          expectedPriorTurns: input.turns.length > 0 ? expectedPriorTurns : undefined,
          agentContext: input.agentContext,
          sketchDataUrl: input.sketchDataUrl,
          signal,
          onText,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        raw = await this.askOpenRouterJsonWithTools({
          model: this.exploreModel,
          effort: this.llmEffort,
          temperature: 0.2,
          maxTokens: 1800,
          systemPrompt: sys,
          userContent,
          agentContext: input.agentContext,
          signal,
          onStatus: callbacks?.onStatus,
          onTextReset: callbacks?.onTextReset,
        });
      }
      const parsed = parseExploreTurnPayload(raw);
      if (parsed.message) {
        const title = parsed.title;
        let rep_fix: ExploreRepFix | undefined;
        if (input.repContext && parsed.rep_fix && typeof parsed.rep_fix === "object") {
          const reworded =
            typeof parsed.rep_fix.reworded_unit === "string" && parsed.rep_fix.reworded_unit.trim().length > 6
              ? parsed.rep_fix.reworded_unit.trim()
              : null;
          const improved =
            typeof parsed.rep_fix.improved_prompt === "string" && parsed.rep_fix.improved_prompt.trim().length > 10
              ? parsed.rep_fix.improved_prompt.trim()
              : null;
          const recGrade =
            parsed.rep_fix.recommended_grade && ["again", "hard", "good", "easy"].includes(parsed.rep_fix.recommended_grade)
              ? (parsed.rep_fix.recommended_grade as Grade)
              : null;
          if (reworded || improved || recGrade) {
            rep_fix = {
              ...(reworded ? { reworded_unit: reworded } : {}),
              ...(improved ? { improved_prompt: improved } : {}),
              ...(recGrade ? { recommended_grade: recGrade } : {}),
            };
          }
        }
        this.emitPerf(
          this.buildPerf(t0, "explore", this.exploreModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: fullUser.length,
          }),
          onPerf,
        );
        return {
          message: parsed.message,
          ...(parsed.check ? { check: parsed.check } : {}),
          ...(parsed.check_context ? { check_context: parsed.check_context } : {}),
          ...(parsed.checks ? { checks: parsed.checks } : {}),
          ...(parsed.branches ? { branches: parsed.branches } : {}),
          ...(title ? { title } : {}),
          suggested_units: [],
          ...(rep_fix ? { rep_fix } : {}),
        };
      }
      const fallbackExploreProse = unwrapPossibleJsonMarkdown(raw);
      if (fallbackExploreProse) {
        this.emitPerf(
          this.buildPerf(t0, "explore", this.exploreModel, workerKind, true, {
            trace: agyTrace,
            outputChars: raw.length,
            promptChars: fullUser.length,
          }),
          onPerf,
        );
        return { message: fallbackExploreProse, suggested_units: [] };
      }
      this.emitPerf(this.buildPerf(t0, "explore", this.exploreModel, workerKind, false, { trace: agyTrace, error: "empty response" }), onPerf);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(this.buildPerf(t0, "explore", this.exploreModel, workerKind, false, { trace: agyTrace, aborted: true, error: "aborted" }), onPerf);
        throw err;
      }
      this.emitPerf(
        this.buildPerf(t0, "explore", this.exploreModel, workerKind, false, {
          trace: agyTrace,
          error: err instanceof Error ? err.message : String(err),
        }),
        onPerf,
      );
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return { message: "Could not reach the coach just now.", suggested_units: [], failed: true };
  }

  /**
   * Non-blocking Turn-1 Explore title sidecar: runs off the hot path after opening prose has
   * streamed so the sidebar gets a crisp 2-5 word title without adding latency or spamming units.
   * Durable knowledge crystallization happens once the exploration settles via `crystallizeExploration`.
   */
  async generateExploreTitle(input: {
    userText: string;
    coachMessage: string;
  }): Promise<string | undefined> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) return undefined;

    const sys = `Generate a crisp 2-5 word title for this learning exploration (e.g. "LayerNorm backward geometry", "Linear attention & KDA", "Poisson limit derivation").
Answer directly with ZERO tool calls. Return ONLY valid JSON: {"title": string}`;

    const user = `Learner: ${input.userText.slice(0, 600)}\nCoach: ${input.coachMessage.slice(0, 600)}`;

    let agyTrace: AgyTurnTrace | undefined;
    let workerKind: PerfWorker = this.sidecarWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "sidecar") : "openrouter";
    try {
      let raw = "";
      if (this.sidecarWorker) {
        const res = await this.askAgy({
          fallbackWorker: this.sidecarWorker,
          fallbackWorkerName: "sidecar",
          modelId: this.sidecarSlug,
          systemPrompt: sys,
          userPrompt: user,
          timeoutMs: 25_000,
          onTrace: (t) => {
            agyTrace = t;
          },
        });
        raw = res.raw;
        workerKind = res.worker;
      } else {
        const res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: this.sidecarModel,
            reasoning: { effort: "low" },
            temperature: 0.1,
            max_tokens: 200,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: sys },
              { role: "user", content: user },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        raw = data.choices?.[0]?.message?.content ?? "";
      }
      const parsed = parseJudgeJson<{ title?: string | null }>(raw);
      const title = typeof parsed?.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : undefined;
      this.perf?.record(
        this.buildPerf(t0, "sidecar", this.sidecarModel, workerKind, true, {
          background: true,
          trace: agyTrace,
          outputChars: raw.length,
          promptChars: user.length,
        }),
      );
      return title;
    } catch (err) {
      this.perf?.record(
        this.buildPerf(t0, "sidecar", this.sidecarModel, workerKind, false, {
          background: true,
          trace: agyTrace,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return undefined;
    }
  }

  /**
   * Thread-level knowledge crystallization (runs on settle / archive / manual trigger — never per turn).
   * Reads the FULL exploration transcript + existing map units + already-crystallized session units,
   * synthesizing 0–2 cohesive, durable, non-overlapping retrieval targets.
   */
  async crystallizeExploration(input: {
    title: string;
    turns: { user: string; coach: string }[];
    existingUnits: { id: string; text: string }[];
    alreadyCrystallized: string[];
    activeHabits: string[];
    learnerMemory?: string | null | undefined;
  }): Promise<ExploreSidecarResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) return { suggested_units: [], failed: true };
    if (input.turns.length === 0) return { suggested_units: [] };

    const sys = `You are Myelin's thread-level knowledge consolidator for one settled Exploration.
You read the ENTIRE exploration transcript and decide which 0 to 2 durable, independently gradable knowledge units (if any) deserve spaced-repetition review later.

Rules:
- ONE INDEPENDENTLY GRADABLE CLAIM PER UNIT (CRITICAL): Each unit must express ONE cognitive pivot (one causal mechanism, invariant, boundary condition, contrast, or code pattern) that can be tested cleanly by ONE single-focus question and ONE acceptance criterion. Keep any assumption required for the claim to be true (e.g. $\\epsilon \\to 0$), but leave secondary examples, analogies, intermediate algebraic steps, and scaffolding in the transcript—never pack a mini-essay or example list into "text".
- BUDGET 0–2 UNITS: Emit at most 2 crisp units (typically 1 sentence each, <= ~220 chars unless an equation genuinely needs more). Never create a separate card per turn.
- SELF-CHECK EACH CANDIDATE: For every candidate unit, also include "check_question" (ONE single-focus retrieval question testing that unit, no stacked "Why X, and what Y?") and "check_accepts" (ONE atomic acceptance criterion, no " AND " joining two obligations). If you cannot test the unit with one clean question and one criterion, tighten "text" to the single core claim.
- ZERO DUPLICATES OR OVERLAPS: Never emit anything already covered by "Already crystallized from this thread" or "Existing units in Map".
- ZERO UNITS IS A GREAT ANSWER: Return "suggested_units": [] if the thread was pure notation/clarification chat, already covered by existing units, or didn't land a durable new insight.
- LINK REAL PREREQUISITES: If a suggested unit genuinely builds on 1-3 existing Map units listed with \`[id]\`, include their exact IDs in "rests_on" (otherwise []). Only link true conceptual prerequisites, never unrelated units.
- Set "told": true if the coach explained/corrected it, false if the learner reconstructed it themselves. Set observe_only=true ONLY for a meta-cognitive Thinking Move.
- Answer directly with ZERO tool calls. Return ONLY valid JSON:
{"title": string|null, "suggested_units": [{"text": string, "kind": string, "observe_only": boolean, "told": boolean, "rests_on": string[], "check_question": string, "check_accepts": string}]}`;

    const transcript = input.turns
      .slice(-36)
      .map((t, i) => `Turn ${i + 1}:\nLearner: ${t.user.slice(0, 700)}\nCoach: ${t.coach.slice(0, 900)}`)
      .join("\n\n");
    const existingUnits = input.existingUnits.slice(-60);
    const mem = trimLearnerMemory(input.learnerMemory);
    const user = [
      `Exploration title: ${input.title}`,
      mem ? `Learner memory:\n${mem}` : "",
      input.alreadyCrystallized.length > 0
        ? `Already crystallized from this thread (DO NOT duplicate or re-slice):\n- ${input.alreadyCrystallized.join("\n- ")}`
        : "",
      existingUnits.length > 0
        ? `Existing units in Map (DO NOT duplicate; reference exact [id] in rests_on ONLY when genuinely prerequisite):\n${existingUnits.map((u) => `- [${u.id}] ${u.text}`).join("\n")}`
        : "",
      input.activeHabits.length > 0 ? `Active thinking moves:\n- ${input.activeHabits.slice(0, 8).join("\n- ")}` : "",
      `Full exploration transcript:\n${transcript}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let agyTrace: AgyTurnTrace | undefined;
    let workerKind: PerfWorker = this.sidecarWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "sidecar") : "openrouter";
    try {
      const fetchCrystallize = async (userMessage: string): Promise<string> => {
        if (this.sidecarWorker) {
          const res = await this.askAgy({
            fallbackWorker: this.sidecarWorker,
            fallbackWorkerName: "sidecar",
            modelId: this.sidecarSlug,
            systemPrompt: sys,
            userPrompt: userMessage,
            timeoutMs: 40_000,
            onTrace: (t) => {
              agyTrace = t;
            },
          });
          workerKind = res.worker;
          return res.raw;
        }
        const res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: this.sidecarModel,
            reasoning: { effort: "low" },
            temperature: 0.1,
            max_tokens: 1000,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: sys },
              { role: "user", content: userMessage },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        return data.choices?.[0]?.message?.content ?? "";
      };

      const validIds = new Set(existingUnits.map((u) => u.id));
      const parseCrystallize = (rawJson: string) => {
        const parsed = parseJudgeJson<{
          title?: string | null;
          suggested_units?: {
            text?: string;
            kind?: string;
            observe_only?: boolean;
            told?: boolean;
            rests_on?: unknown;
            check_question?: unknown;
            check_accepts?: unknown;
          }[];
        }>(rawJson);
        if (!parsed || !Array.isArray(parsed.suggested_units)) return null;
        const seenTexts = new Set<string>();
        const checked = parsed.suggested_units
          .slice(0, 2)
          .map((u) => validateUnitAtomicity(u, { validPrereqIds: validIds, defaultKind: "move" }))
          .filter((r) => {
            if (!r.valid || !r.unit) return false;
            const norm = r.unit.text.toLowerCase().replace(/\s+/g, " ");
            if (seenTexts.has(norm)) return false;
            seenTexts.add(norm);
            return true;
          });
        const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : undefined;
        return { title, checked };
      };

      let raw = await fetchCrystallize(user);
      let candidate = parseCrystallize(raw);
      if (!candidate) {
        throw new Error(`invalid crystallization JSON (raw=${raw.slice(0, 120)})`);
      }

      // 1-shot tightening rewrite if any candidate is bloated (>260 chars), bulleted, or fails the single-question/single-criterion self-check.
      const flagged = candidate.checked.filter((c) => c.needsRewrite);
      if (flagged.length > 0) {
        const reasonSummary = flagged.map((f) => `"${f.unit!.text.slice(0, 100)}…" (${f.reasons.join(", ")})`).join("; ");
        const rewriteUser = `${user}\n\nIMPORTANT TIGHTENING PASS: Your previous candidate(s) flagged atomicity review: ${reasonSummary}. Tighten each unit to ONE concise, independently gradable claim (strip non-essential example lists or secondary clauses; keep only assumptions needed for truth) so its check_question asks ONE focused thing and check_accepts states ONE criterion without " AND ". Stay within 0–2 total units.`;
        const retryRaw = await fetchCrystallize(rewriteUser).catch(() => "");
        const retried = retryRaw ? parseCrystallize(retryRaw) : null;
        if (retried && retried.checked.length > 0) {
          raw = retryRaw;
          candidate = { title: retried.title ?? candidate.title, checked: retried.checked };
        }
      }

      const suggested = candidate.checked.map((r) => r.unit!);
      const title = candidate.title;
      this.perf?.record(
        this.buildPerf(t0, "sidecar", this.sidecarModel, workerKind, true, {
          background: true,
          trace: agyTrace,
          outputChars: raw.length,
          promptChars: user.length,
        }),
      );
      return { ...(title ? { title } : {}), suggested_units: suggested };
    } catch (err) {
      this.perf?.record(
        this.buildPerf(t0, "sidecar", this.sidecarModel, workerKind, false, {
          background: true,
          trace: agyTrace,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { suggested_units: [], failed: true };
    }
  }

  /**
   * Strictly cosmetic draft formatter (like Black/Prettier + spellcheck) powered by a fast model
   * (uses `agy` fast tier at $0 cost when on `agy`, or OpenRouter flash-lite otherwise).
   * Tidies indentation, spacing, brackets, and obvious typos while explicitly NEVER solving the task
   * or altering semantic choices (e.g. axis, keepdim, signs, missing arguments).
   */
  async tidyInput(text: string, onPerf?: (rec: PerfRecord) => void): Promise<{ text: string; changed: boolean }> {
    const t0 = Date.now();
    const raw = text;
    if (!raw.trim()) return { text: raw, changed: false };
    if (!this.apiKey && !this.isAgy) {
      throw new Error("Configure MYELIN_JUDGE_MODEL=agy/... or OPENROUTER_API_KEY to use fast draft formatting.");
    }
    const sys = `You are a strictly cosmetic code & notation formatter (like Black/Prettier + spellcheck).
Your ONLY job is to tidy the user's rough draft (which may be incomplete or mid-thought) WITHOUT changing its meaning, logic, or solving anything.

STRICT RULES:
- Fix indentation, spacing, alignment, line breaks, and obvious spelling/keyword typos (e.g. "keedim" -> "keepdim", "ret " -> "return ", "tru" -> "True").
- NEVER complete unfinished code, NEVER add missing arguments/steps (e.g. do NOT add keepdim=True, do NOT fix a wrong axis/dim, do NOT fix a math sign or factor, do NOT add missing imports or return statements the user didn't write).
- Preserve all user logic, variable names, rough structure, ASCII operators (keep "->", "!=", "<=", ">=" as ASCII), and any semantic bugs untouched—only clean syntax/formatting/typos.
- Keep prose as prose and code as code. Do NOT wrap the output in markdown fences unless the input already had them. No explanations or commentary. Answer directly with ZERO tool calls.
- Return ONLY the tidied text verbatim.`;

    let out: string | undefined;
    const modelUsed = this.tidyModel;
    let workerKind: PerfWorker = this.tidyWorker
      ? this.acpClient && !this.acpClient.isUnsupported
        ? "acp"
        : "agy"
      : "openrouter";
    let agyTrace: AgyTurnTrace | undefined;

    if (this.tidyWorker) {
      const res = await this.askAgy({
        fallbackWorker: this.tidyWorker,
        fallbackWorkerName: "agy",
        modelId: this.tidySlug,
        systemPrompt: sys,
        userPrompt: raw,
        timeoutMs: 25_000,
        onTrace: (t) => {
          agyTrace = t;
        },
      });
      out = res.raw;
      workerKind = res.worker;
    } else {
      const res = await this.fetchFn(CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.tidyModel,
          temperature: 0,
          max_tokens: 1400,
          messages: [
            { role: "system", content: sys },
            { role: "user", content: raw },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Formatter failed (HTTP ${res.status})`);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      out = data.choices?.[0]?.message?.content;
    }

    if (typeof out !== "string" || !out.trim()) {
      return { text: raw, changed: false };
    }
    // Strip accidental markdown fence wrapper if the user's input didn't have one
    if (!raw.includes("```")) {
      const fenced = out.trim().match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
      if (fenced && fenced[1] !== undefined) out = fenced[1];
    }
    // Preserve whether the user had trailing whitespace/newline minimally
    out = out.replace(/^\r?\n+|\r?\n+$/g, "");
    this.emitPerf(
      this.buildPerf(t0, "tidy", modelUsed, workerKind, true, {
        trace: agyTrace,
        promptChars: raw.length,
        outputChars: out.length,
      }),
      onPerf,
    );
    return { text: out, changed: out !== raw };
  }

  /** Overrides a cached prompt for a specific unit/depth/variant/modality and persists a complete ExerciseV2 version. */
  overrideCachedPrompt(
    unit: { id: string; text: string; kind?: string },
    depth: Depth,
    restsOn: string[],
    variant: number,
    prompt: string,
    crux?: string,
    userId?: string,
    modality: RepModality = "direct",
  ): void {
    const clean = prompt.trim();
    if (!clean) return;
    const key = this.promptKey(unit, depth, restsOn, variant, modality);
    const prev = this.cacheLookup(key, userId);
    const samePrompt = prev?.prompt.trim() === clean;
    const resolvedCrux = crux?.trim() || (samePrompt ? prev?.crux : undefined);
    const resolvedModality = modality;
    const v2 =
      samePrompt && prev?.exercise && !crux?.trim()
        ? prev.exercise
        : synthesizeLegacyExerciseV2({
            id: uuidv7(),
            unitId: unit.id,
            unitText: unit.text,
            unitKind: unit.kind ?? "concept",
            depth,
            modality: resolvedModality,
            prompt: clean,
            expectedCrux: resolvedCrux ?? null,
            starter: samePrompt ? (prev?.starter ?? null) : null,
          });
    if (!samePrompt) {
      this.invalidateUnitCache(unit.id, userId);
    }
    this.cacheStore(
      key,
      { unitId: unit.id, depth, modality: resolvedModality },
      {
        prompt: clean,
        crux: summarizeExerciseCrux(v2),
        modality: resolvedModality,
        ...(v2.public.starter ? { starter: v2.public.starter } : {}),
        exercise: v2,
      },
      userId,
    );
  }

  /**
   * Dream v2 ("Sleep-Time Compiler"):
   * Produces strictly typed, verifiable offline artifacts WITHOUT silently rewriting `learner.md`,
   * WITHOUT retiring mastered units, and WITHOUT auto-executing destructive merges/splits:
   * - `links`: cycle-safe prerequisite edges on unlinked (`rests_on=[]`) units (auto-applied).
   * - `diagnostic_notes`: evidence-cited slips & confusion pairs (read ONLY by offline prompt/exercise gen & Explore; auto-graduated deterministically by server code after clean passes).
   * - `proposals`: human-approved proposals for `merge`, `split`, `reword`, or `preference` additions.
   */
  async dream(input: DreamInput): Promise<DreamResult> {
    if (!this.apiKey && !this.plannerWorker && !this.agyWorker) {
      throw new Error("Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL to run Dream consolidation.");
    }

    const sys = `You are Myelin's Dream v2 ("Sleep-Time Compiler").
You DO NOT rewrite learner.md and you NEVER retire mastered units (FSRS/RWKV intervals already handle mastery).
Instead, analyze the recent delta + active unit catalog and emit ONLY strictly typed, evidence-grounded artifacts:

1. "links" (max 6, auto-applied):
   - Wire unlinked (rests_on=[]) active units to their TRUE direct prerequisite unit IDs from the catalog.
   - Never create cycles. Never add speculative/weak links.

2. "diagnostic_notes" (max 3, used ONLY by offline contrast/fix_bug/mcq exercise generation — NEVER by live grading):
   - Record concrete recurring technical slips ("slip") or confused unit pairs ("confusion_pair") directly observed in recent again/hard attempts.
   - CRITICAL: Every diagnostic note MUST cite at least one exact attempt_id from "Recent drill transcripts" (from an again/hard attempt) in "evidence_attempt_ids" and exact catalog unit IDs in "unit_ids".
   - NEVER blame terse answers, NEVER emit prompt-strictness directives, and NEVER duplicate already-active diagnostic notes.

3. "proposals" (max 4, strictly proposal-only — shown to the learner for 1-click Accept/Dismiss):
   - kind="merge": payload {"keep_id": string, "merge_ids": string[], "text": string|null} — ONLY true duplicates testing the exact same skill.
   - kind="split": payload {"unit_id": string, "into": [{"text": string, "kind": string, "rests_on": string[]}]} (exactly 2 crisp single-claim children) — ONLY when a multi-claim unit caused partial-clause friction across attempts.
   - kind="reword": payload {"unit_id": string, "text": string} — when stripping excess examples/fluff leaves ONE cleaner claim without losing review history.
   - kind="preference": payload {"section": "notation"|"scope", "rule": string} — ONLY when the learner explicitly expressed a durable notation/framing/scope preference (e.g. "use grad_x instead of dx") not already in Current preferences.
   - Every proposal MUST include a crisp 1-sentence "rationale" and exact unit/attempt IDs in "evidence_refs".

Return ONLY valid JSON:
{"summary": string, "links": [{"unit_id": string, "rests_on": string[]}], "diagnostic_notes": [{"kind": "slip"|"confusion_pair", "unit_ids": string[], "evidence_attempt_ids": string[], "claim": string}], "proposals": [{"kind": "merge"|"split"|"reword"|"preference", "payload": object, "rationale": string, "evidence_refs": string[]}]}`;

    const attemptsBlock =
      input.recentAttempts.length > 0
        ? input.recentAttempts
            .slice(0, 12)
            .map((a, i) => {
              const turnLines = a.turns
                .slice(-4)
                .map((t) => `  Learner: ${t.user.slice(0, 260)}\n  Coach: ${t.coach.slice(0, 220)}`)
                .join("\n");
              const postLines =
                a.postTurns && a.postTurns.length > 0
                  ? `\n  Post-rep follow-up:\n${a.postTurns
                      .slice(-4)
                      .map((t) => `    Learner: ${t.user.slice(0, 260)}\n    Coach: ${t.coach.slice(0, 220)}`)
                      .join("\n")}`
                  : "";
              const idTag = a.attempt_id ? ` attempt_id=${a.attempt_id}` : "";
              const unitTag = a.unit_id ? ` unit_id=${a.unit_id}` : "";
              return `Rep ${i + 1} [${a.status}, grade=${a.grade ?? "?"}${idTag}${unitTag}] Unit: ${a.unitText}\nPrompt: ${a.prompt.slice(0, 220)}\n${turnLines}${postLines}`;
            })
            .join("\n\n")
        : "(no recent drill transcripts)";

    const expBlock =
      input.recentExplorations.length > 0
        ? input.recentExplorations
            .slice(0, 6)
            .map((e) => {
              const sample = e.turns
                .slice(-8)
                .map((t) => `  L: ${t.user.slice(0, 200)}\n  C: ${t.coach.slice(0, 200)}`)
                .join("\n");
              return `Exploration "${e.title}" (${e.turns.length} turns):\n${sample}`;
            })
            .join("\n\n")
        : "(no recent explorations)";

    const overridesBlock =
      input.recentOverrides.length > 0
        ? input.recentOverrides
            .slice(0, 12)
            .map((o) => `- ${o.unitText.slice(0, 160)} -> ${o.grade}${o.note ? ` (${o.note})` : ""}`)
            .join("\n")
        : "(none)";

    const diagnosticsBlock =
      input.activeDiagnostics && input.activeDiagnostics.length > 0
        ? input.activeDiagnostics
            .map((d) => `- [${d.kind}] units=[${d.unit_ids.join(",")}] ${d.claim}`)
            .join("\n")
        : "(none)";

    const catalogBlock =
      input.allUnits && input.allUnits.length > 0
        ? input.allUnits
            .slice(0, 80)
            .map(
              (u) =>
                `- [${u.id}] (${u.kind}, P=${Math.round(u.p_imm * 100)}%, ${u.reviews} direct rev${u.topic ? `, topic="${u.topic}"` : ""}${u.rests_on.length ? `, rests_on=[${u.rests_on.join(",")}]` : ", rests_on=[]"}) ${u.text}`,
            )
            .join("\n")
        : "";

    const user = [
      `Current human-owned preferences (DO NOT overwrite; propose additions via kind="preference" only):\n${input.currentMemory.trim() || "(none)"}`,
      `Currently active diagnostic notes (do not duplicate):\n${diagnosticsBlock}`,
      catalogBlock ? `Active unit catalog (untruncated; use exact IDs verbatim):\n${catalogBlock}` : "",
      `Manual schedule overrides & audit adjustments:\n${overridesBlock}`,
      `Recent drill transcripts (cite exact attempt_id for diagnostic_notes):\n${attemptsBlock}`,
      `Recent explorations:\n${expBlock}`,
    ]
      .filter(Boolean)
      .join("\n\n---\n\n");

    const t0 = Date.now();
    let agyTrace: AgyTurnTrace | undefined;
    const worker = this.plannerWorker ?? this.agyWorker;
    let workerKind: PerfWorker = worker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "planner") : "openrouter";
    let raw = "";
    if (worker) {
      const res = await this.askAgy({
        fallbackWorker: worker,
        fallbackWorkerName: this.plannerWorker ? "planner" : "agy",
        modelId: this.promptSlug,
        systemPrompt: sys,
        userPrompt: user,
        timeoutMs: 120_000,
        onTrace: (t) => {
          agyTrace = t;
        },
      });
      raw = res.raw;
      workerKind = res.worker;
    } else {
      const res = await this.fetchFn(CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.promptModel,
          reasoning: { effort: "high" },
          temperature: 0.2,
          max_tokens: 2200,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: sys },
            { role: "user", content: user },
          ],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      raw = data.choices?.[0]?.message?.content ?? "";
    }

    const parsed = parseJudgeJson<{
      summary?: string;
      links?: unknown;
      diagnostic_notes?: unknown;
      proposals?: unknown;
      // Legacy tolerance if a mock returns old Dream v1 keys
      memory?: string;
      promoted?: unknown;
      graduated?: unknown;
      merges?: unknown;
    }>(raw);
    if (!parsed) {
      throw new Error("Dream v2 pass did not return valid JSON.");
    }
    const toList = (v: unknown) =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()).slice(0, 6)
        : [];
    const links: DreamLinkProposal[] = Array.isArray(parsed.links)
      ? parsed.links
          .filter(
            (l): l is { unit_id: string; rests_on: unknown[] } =>
              Boolean(l && typeof l === "object" && typeof (l as { unit_id?: unknown }).unit_id === "string" && Array.isArray((l as { rests_on?: unknown }).rests_on)),
          )
          .map((l) => ({
            unit_id: l.unit_id.trim(),
            rests_on: l.rests_on.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()),
          }))
          .filter((l) => l.unit_id && l.rests_on.length > 0)
          .slice(0, 6)
      : [];

    const validStruggleAttemptIds = new Set(
      input.recentAttempts
        .filter((a) => a.attempt_id && (a.grade === "again" || a.grade === "hard" || a.status === "abandoned"))
        .map((a) => a.attempt_id!),
    );
    const validCatalogIds = new Set((input.allUnits ?? []).map((u) => u.id));
    const diagnostic_notes: DreamDiagnosticCandidate[] = Array.isArray(parsed.diagnostic_notes)
      ? parsed.diagnostic_notes
          .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
          .map((d) => {
            const kind: "slip" | "confusion_pair" = d.kind === "confusion_pair" ? "confusion_pair" : "slip";
            const unit_ids = toList(d.unit_ids).filter((id) => validCatalogIds.size === 0 || validCatalogIds.has(id)).slice(0, 3);
            const evidence_attempt_ids = toList(d.evidence_attempt_ids).filter(
              (id) => validStruggleAttemptIds.size === 0 || validStruggleAttemptIds.has(id),
            );
            const claim = typeof d.claim === "string" ? d.claim.trim().slice(0, 260) : "";
            return { kind, unit_ids, evidence_attempt_ids, claim };
          })
          .filter((d) => d.unit_ids.length > 0 && d.evidence_attempt_ids.length > 0 && d.claim.length >= 10)
          .slice(0, 3)
      : [];

    const proposals: DreamProposalCandidate[] = Array.isArray(parsed.proposals)
      ? parsed.proposals
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
          .map((p) => {
            const rawKind = p.kind;
            const kind =
              rawKind === "merge" || rawKind === "split" || rawKind === "reword" || rawKind === "preference"
                ? rawKind
                : null;
            const payload = p.payload && typeof p.payload === "object" && !Array.isArray(p.payload)
              ? (p.payload as Record<string, unknown>)
              : null;
            const rationale = typeof p.rationale === "string" ? p.rationale.trim().slice(0, 300) : "";
            const evidence_refs = toList(p.evidence_refs);
            return kind && payload && rationale ? { kind, payload, rationale, evidence_refs } : null;
          })
          .filter((p): p is DreamProposalCandidate => Boolean(p))
          .slice(0, 4)
      : [];

    // Convert any legacy `merges` returned by older test mocks into proposal-only items (never auto-merged).
    if (Array.isArray(parsed.merges)) {
      for (const m of parsed.merges.slice(0, 3)) {
        if (!m || typeof m !== "object") continue;
        const rec = m as { keep_id?: unknown; merge_ids?: unknown; text?: unknown };
        if (typeof rec.keep_id !== "string" || !Array.isArray(rec.merge_ids)) continue;
        const mergeIds = rec.merge_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim());
        if (mergeIds.length === 0) continue;
        proposals.push({
          kind: "merge",
          payload: {
            keep_id: rec.keep_id.trim(),
            merge_ids: mergeIds,
            text: typeof rec.text === "string" && rec.text.trim().length > 4 ? rec.text.trim() : null,
          },
          rationale: "Consolidate duplicate units testing the same skill.",
          evidence_refs: [rec.keep_id.trim(), ...mergeIds],
        });
      }
    }

    this.perf?.record(
      this.buildPerf(t0, "dream", this.promptModel, workerKind, true, {
        background: true,
        trace: agyTrace,
        outputChars: raw.length,
        promptChars: user.length,
      }),
    );
    return {
      // Never overwrite human-owned preferences silently.
      memory: input.currentMemory,
      summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : "Compiled sleep-time graph & diagnostic updates.",
      promoted: diagnostic_notes.map((d) => d.claim),
      graduated: toList(parsed.graduated),
      ...(links.length > 0 ? { links } : {}),
      ...(diagnostic_notes.length > 0 ? { diagnostic_notes } : {}),
      ...(proposals.length > 0 ? { proposals } : {}),
    };
  }

  private promptKey(
    unit: { id: string; text: string },
    depth: Depth,
    restsOn: string[] = [],
    variant = 0,
    modality: RepModality = "direct",
    bundledIds: readonly string[] = [],
  ): string {
    const depSig = restsOn.length > 0 ? createHash("sha256").update(restsOn.join("\0")).digest("hex").slice(0, 12) : "";
    const modSig = modality !== "direct" ? `:m=${modality}` : "";
    const bundleSig = bundledIds.length > 0 ? `:b=${[...bundledIds].sort().join(",")}` : "";
    const modelSig = this.promptModel.replace(/[^a-zA-Z0-9._/-]/g, "_");
    return `${PROMPT_POLICY_VERSION}:${modelSig}:${unit.id}:${depth}:v${variant}${modSig}${bundleSig}:${depSig}:${unit.text}`;
  }

  /** Returns a cached prompt + expected crux (+ optional starter) synchronously if already warmed, or null. */
  peekPromptEntry(
    unit: { id: string; text: string },
    depth: Depth,
    restsOn: string[] = [],
    variant = 0,
    modality: RepModality = "direct",
    bundledIds: readonly string[] = [],
    userId?: string,
  ): PromptCacheEntry | null {
    return this.cacheLookup(this.promptKey(unit, depth, restsOn, variant, modality, bundledIds), userId) ?? null;
  }

  /** Returns a cached prompt synchronously if already warmed, or null. */
  peekPrompt(
    unit: { id: string; text: string },
    depth: Depth,
    restsOn: string[] = [],
    variant = 0,
    modality: RepModality = "direct",
    bundledIds: readonly string[] = [],
    userId?: string,
  ): string | null {
    return this.peekPromptEntry(unit, depth, restsOn, variant, modality, bundledIds, userId)?.prompt ?? null;
  }

  /**
   * Pre-opens the stateful ACP session (`session/new` + MCP attach + `session/set_model`, 0 LLM tokens)
   * right when a drill card is issued so Turn 1 skips session setup while the learner is reading/typing.
   */
  prewarmAttemptSession(opts: { userId: string; attemptId: string; expectedRevision?: number | undefined }): void {
    if (!this.acpClient || this.acpClient.isUnsupported || !this.drillWorker) return;
    if (this.activeForegroundCalls > 0) return;
    const sessionKey = `attempt:${opts.userId}:${opts.attemptId}`;
    let mcpServers: AcpMcpServerSpec[] | undefined;
    let principalKey: string | undefined;
    let toolSchemaHash: string | undefined;
    let bindingGeneration: number | undefined;
    let systemPrompt = UNIFIED_ATTEMPT_COACH_SYSTEM;
    if (this.mcpServer?.url && this.toolRegistry && process.env.MYELIN_RAW_MARKDOWN !== "0") {
      const principal: AgentPrincipal = {
        userId: opts.userId,
        clientId: "internal:acp",
        profile: "drill_coach",
        grants: defaultGrantsForProfile("drill_coach"),
      };
      const binding = this.mcpServer.sessions.getOrCreateBinding({
        logicalSessionKey: sessionKey,
        principal,
        resource: { kind: "attempt", id: opts.attemptId },
      });
      principalKey = `${principal.userId}:${principal.profile}`;
      toolSchemaHash = this.toolRegistry.toolSchemaHash(principal);
      bindingGeneration = binding.generation;
      mcpServers = [
        {
          type: "http",
          name: "myelin",
          url: this.mcpServer.url,
          headers: [{ name: "Authorization", value: `Bearer ${binding.token}` }],
        },
      ];
      systemPrompt = this.attemptCoachSystemPrompt(true);
    }
    void this.acpClient.prewarmSession({
      sessionKey,
      modelId: this.drillSlug,
      systemPrompt,
      mcpServers,
      principalKey,
      toolSchemaHash,
      bindingGeneration,
      expectedRevision: opts.expectedRevision,
    });
  }

  private enqueueBackgroundWarm(key: string, run: () => Promise<void>): void {
    if (this.bgWarmKeys.has(key)) return;
    // Cap backlog to recent items so stale prefetch never piles up behind newer sittings.
    if (this.bgWarmQueue.length >= 16) {
      const dropped = this.bgWarmQueue.shift();
      if (dropped) this.bgWarmKeys.delete(dropped.key);
    }
    this.bgWarmKeys.add(key);
    this.bgWarmQueue.push({ key, run });
    this.scheduleBackgroundWarmDrain();
  }

  private scheduleBackgroundWarmDrain(delayMs = 0): void {
    if (this.bgWarmRunning || this.bgWarmQueue.length === 0) return;
    if (delayMs > 0) {
      if (this.bgWarmResumeTimer) return;
      this.bgWarmResumeTimer = setTimeout(() => {
        this.bgWarmResumeTimer = null;
        this.scheduleBackgroundWarmDrain(0);
      }, delayMs);
      this.bgWarmResumeTimer.unref?.();
      return;
    }
    if (this.activeForegroundCalls > 0) {
      this.scheduleBackgroundWarmDrain(1_500);
      return;
    }
    this.bgWarmRunning = true;
    void (async () => {
      try {
        while (this.bgWarmQueue.length > 0) {
          if (this.activeForegroundCalls > 0) {
            this.scheduleBackgroundWarmDrain(1_500);
            break;
          }
          const next = this.bgWarmQueue.shift()!;
          this.bgWarmKeys.delete(next.key);
          try {
            await next.run();
          } catch {
            /* ignore background prefetch errors */
          }
        }
      } finally {
        this.bgWarmRunning = false;
        if (this.bgWarmQueue.length > 0 && this.activeForegroundCalls === 0) {
          this.scheduleBackgroundWarmDrain(0);
        }
      }
    })();
  }

  /** Prefetches uncached prompts in the background (global concurrency=1; strictly deferred while any foreground turn runs). */
  warmPrompts(
    items: {
      userId?: string;
      unit: { id: string; text: string; kind: string; topic?: string | null };
      restsOn: string[];
      depth: Depth;
      variant?: number;
      priorPrompts?: string[];
      delayedTransfer?: boolean;
      learnerMemory?: string | null | undefined;
      modality?: RepModality;
      bundledUnits?: { id: string; text: string; kind: string }[];
    }[],
  ): void {
    if (!this.apiKey && !this.promptWorker) return;
    for (const item of items) {
      const bIds = (item.bundledUnits ?? []).map((b) => b.id);
      const key = this.promptKey(item.unit, item.depth, item.restsOn, item.variant ?? 0, item.modality ?? "direct", bIds);
      const inflightKey = this.scopedCacheKey(key, item.userId);
      if (this.cacheLookup(key, item.userId) || this.inflightPrompts.has(inflightKey)) continue;
      this.enqueueBackgroundWarm(`prompt:${inflightKey}`, async () => {
        if (this.cacheLookup(key, item.userId) || this.inflightPrompts.has(inflightKey)) return;
        await this.promptFor(
          item.unit,
          item.restsOn,
          item.depth,
          {
            userId: item.userId,
            variant: item.variant,
            priorPrompts: item.priorPrompts,
            delayedTransfer: item.delayedTransfer,
            learnerMemory: item.learnerMemory,
            modality: item.modality,
            bundledUnits: item.bundledUnits,
          },
          true,
        );
      });
    }
  }

  /**
   * Generates a crisp, self-contained single-beat prompt + its prompt-scoped `expected_crux`
   * + optional adaptive `starter` (for `fix_bug` / `faded_skeleton` / `synthesis` modalities).
   */
  async promptEntryFor(
    unit: { id: string; text: string; kind: string; topic?: string | null },
    restsOn: string[],
    depth: Depth,
    opts: PromptContextOptions = {},
    background = false,
  ): Promise<PromptCacheEntry> {
    const variant = opts.variant ?? 0;
    const modality: RepModality = opts.modality ?? "direct";
    const bundled = opts.bundledUnits ?? [];
    const bundledIds = bundled.map((b) => b.id);
    const key = this.promptKey(unit, depth, restsOn, variant, modality, bundledIds);
    const inflightKey = this.scopedCacheKey(key, opts.userId);
    const cached = this.cacheLookup(key, opts.userId);
    if (cached) return cached;
    const inflight = this.inflightPrompts.get(inflightKey);
    if (inflight && (background || !inflight.background)) return inflight.promise;

    if (!this.apiKey && !this.promptWorker) {
      const priorFallback = (opts.priorPrompts ?? []).filter(Boolean).at(-1);
      const fallback: PromptCacheEntry = {
        prompt: priorFallback ?? defaultPrompt(unit.text, unit.kind, restsOn, depth, unit.topic),
        modality,
      };
      this.promptCache.set(inflightKey, fallback);
      return fallback;
    }

    const goalByDepth: Record<Depth, string> = {
      recall:
        "Design a question that tests recall of the target at this depth. State the premises needed for an unambiguous answer, without naming the trick or answer.",
      rebuild:
        "Design a question asking the learner to derive or justify the claim from first principles. State the premises needed for an unambiguous answer, without hinting at the intermediate trick or answer.",
      explain:
        "Design a question asking the learner to explain the causal relationship or mechanism. State the premises needed for an unambiguous answer, without spoiling the mechanism.",
      use: opts.delayedTransfer
        ? "HELD-OUT TRANSFER CHECK: Place this idea inside an unfamiliar situation where the learner must recognize that it applies and apply it unaided, without naming the concept, trick, or theorem."
        : "Design a question asking the learner to apply this idea to a supplied situation, without naming the concept, trick, or theorem.",
    };

    const modalityGuide: Record<RepModality, string> = {
      direct: `Modality: DIRECT. Set "starter" to null and omit "artifact".`,
      contrast: `Modality: CONTRAST. Ask one boundary or distinction question in "requests" that separates the target from a nearby alternative or edge case. Set "starter" to null and omit "artifact".`,
      faded_skeleton: `Modality: FADED CODE SKELETON.
- "setup" and "requests": state the goal and ask the learner to complete the code skeleton below.
- "starter": ONLY for code or pure symbolic assignments (e.g. PyTorch/NumPy/Python): a clean plain-ASCII code snippet with 1-2 short pivot holes marked \`___\` (no markdown fences, no English prose mad-libs). Do NOT compress a multi-step derivation or algorithm into a single \`return ___\` line.`,
      fill_steps: `Modality: FILL THE CRUX (interactive inline blank).
- Provide "artifact": {"kind": "fill_steps", "style": "derivation" | "code", "lines": [2-5 short lines]} AND "canonical_fills": [short canonical expression(s) for each blank].
- For style="derivation": EXACTLY ONE blank \`___\` on the crux equation line (e.g. "$\\\\frac{\\\\partial L}{\\\\partial x} = \\\\frac{1}{\\\\sigma}(g - \\\\bar{g} -$ ___ $\\\\cdot \\\\hat{x})$" or "$y =$ ___"). Put \`___\` OUTSIDE \`$...$\` so every text segment has balanced \`$\` delimiters. NO English prose mad-libs!
- For style="code": plain-ASCII Python/PyTorch/NumPy snippet with 1-2 short pivot blanks \`___\` (no \`$...$\`, no markdown fences).
- Set "starter" to null ("artifact.lines" carries the interactive lines).`,
      fix_bug: `Modality: FIX THE BUG.
- "setup" and "requests": present a snippet or claim containing ONE subtle, repairable flaw at this unit's core pivot and ask the learner to fix it.
- "starter": ONLY for code tasks: a plain-ASCII code snippet containing that one subtle bug (no hint comments, no markdown fences, no raw LaTeX). For non-code conceptual/math units, put the flawed claim in "setup" and set "starter" to null.`,
      spot_flaw: `Modality: SPOT THE FLAW (tactile step-picker).
- Ask in "requests" to identify the FIRST invalid step/transition and briefly explain or fix why it fails.
- Provide "artifact": {"kind": "flawed_steps", "style": "derivation" | "code" | "argument", "steps": [{"id":"s1","text":...}, ...]} with 3-5 clean, parallel steps (NO step numbers in text, NO "#" or "//" comments in code, NO giveaway adverbs like "naively"/"erroneously").
- Provide private "flaw": {"stepId": "s1".."s5", "correction": "concise worked correction of the first invalid step"}.
- Set "starter" to null.`,
      synthesis: `Modality: MULTI-UNIT SYNTHESIS.
- "setup" and "requests": pose one unified task that naturally exercises the primary unit AND every bundled companion unit together without stacking unrelated sub-questions.
- "starter": default to null (open response). Set a plain-ASCII code skeleton with 1-2 \`___\` holes only when the task is explicitly writing code; never emit prose fill-in-the-blank sentences.`,
      mcq: `Modality: CONTRAST. Set "starter" to null.`,
    };

    const targetDeliverable = chooseDeliverable({
      unitText: unit.text,
      unitKind: unit.kind,
      depth,
      modality,
    });
    const isSynthesis = modality === "synthesis" || bundled.length > 0;
    const { maxRequests, maxCriteria } = exerciseCardinalityLimits({
      isSynthesis,
      deliverable: targetDeliverable,
    });

    const deliverableGuide: Record<typeof targetDeliverable, string> = {
      causal_explanation:
        "Target deliverable: causal_explanation. Make clear in \"requests\" that you are asking for an explanation of why/how; do NOT secretly require a full symbolic derivation or closed-form formula.",
      derivation:
        "Target deliverable: derivation. Ask explicitly in \"requests\" for the derivation or symbolic expression so the learner knows they owe the algebra.",
      application:
        "Target deliverable: application. Supply the premises of a situation or boundary case in \"setup\" and ask in \"requests\" what happens or what choice follows.",
      short_answer:
        "Target deliverable: short_answer. Ask in \"requests\" for a direct, self-contained answer.",
      code:
        "Target deliverable: code. Ask in \"requests\" for the required code/tensor implementation or bug fix.",
    };

    const targetRule =
      maxCriteria === 1
        ? `- Select ONE graded target claim first (CRITICAL): if the unit mentions multiple facts, examples, or elaborations, pick the ONE core claim for THIS exposure (other facets can be tested on later variants). Do NOT promote secondary examples into a second question or rubric clause.
- Single atomic question: "requests" MUST contain EXACTLY 1 single-focus question with id (e.g. "main"), text, and deliverable="${targetDeliverable}". NEVER stack two independent questions ("Why X, and what Y?" or two "?" marks).
- Single checkable criterion: "required" MUST contain EXACTLY 1 atomic criterion with short snake_case id, requestId matching the request id, unitId ("${unit.id}"), and "accepts" stating ONLY what settles that one question (accepting shorthand and valid mathematical equivalents; NEVER join two separate obligations with " AND ").`
        : `- Keep the scope minimal and explicit:
  - "requests": ${maxRequests === 1 ? "EXACTLY 1" : `1-${maxRequests}`} focused question(s) with id (e.g. "main"), text, and deliverable="${targetDeliverable}".
  - "required": ${isSynthesis ? "2-3" : "1-2"} atomic checkable criteria, each with short snake_case id (e.g. "dependency", "scope"), requestId matching a request id, unitId ("${unit.id}"${bundledIds.length ? ` or one of ${bundledIds.map((id) => `"${id}"`).join(", ")}` : ""}), and "accepts" stating the exact semantic claim/behavior required (accepting valid mathematical equivalents; use structural "can" when particular terms may vanish).`;

    const extraSchemaHint =
      modality === "fill_steps"
        ? `, "artifact": {"kind":"fill_steps","style":"derivation"|"code","lines":[string]}, "canonical_fills": [string]`
        : modality === "spot_flaw"
          ? `, "artifact": {"kind":"flawed_steps","style":"derivation"|"code"|"argument","steps":[{"id":"s1","text":string}]}, "flaw": {"stepId":string,"correction":string}`
          : "";

    const promptSys = `Design ONE concise, active-retrieval exercise contract (ExerciseV2) matching the requested Modality and Deliverable.
${STANDARD_CONVENTIONS}
Rules:
- Self-contained & unambiguous: define every variable and state any needed assumption cleanly, relying on <standard_conventions> instead of boilerplate regularity disclaimers.
- Keep "setup" concise or null (for recall, prefer "setup": null and ask directly in "requests").
- Choose whatever representation (symbolic scaling, limiting case, conceptual mechanism, code, or a small concrete case) genuinely best tests this target at this depth.
- Public-private alignment (CRITICAL): every private criterion in "required" MUST be explicitly asked for by its linked public request in "requests".
${targetRule}
- Format math/shapes in KaTeX ($...$) and reserve backticks strictly for literal code identifiers.
- ${deliverableGuide[targetDeliverable]}
- ${modalityGuide[modality]}
- "reference_steps": 2-4 concise steps solving "requests" directly from "setup".
- Return ONLY valid JSON: {"target_claim": string, "setup": string|null, "requests": [{"id": string, "text": string, "deliverable": "${targetDeliverable}"}], "required": [{"id": string, "requestId": string, "unitId": string, "accepts": string}], "reference_steps": [string], "starter": string|null${extraSchemaHint}}`;
    const prior = (opts.priorPrompts ?? []).filter(Boolean).slice(-3);
    const mem = promptGenerationLearnerContext(opts.learnerMemory);

    const promptUser = [
      goalByDepth[depth],
      mem
        ? `Learner profile (use ONLY as defaults for background level and notation style—NEVER spoil the answer):\n${mem}`
        : "",
      opts.situationalContext?.trim() ? `Unit history & provenance (use to calibrate difficulty & framing—NEVER spoil):\n${opts.situationalContext.trim()}` : "",
      unit.topic ? `Topic: ${unit.topic}` : "",
      `Primary unit (${unit.kind}): ${unit.text}`,
      bundled.length > 0
        ? `Bundled companion unit(s) to weave into the same task:\n${bundled.map((b) => `- (${b.kind}) ${b.text}`).join("\n")}`
        : "",
      `Rests on: ${restsOn.join("; ") || "nothing"}`,
      prior.length > 0
        ? `Previously asked (on repeat exposure, vary the question when that tests understanding beyond recall of its wording):\n- ${prior.join("\n- ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    // Foreground and background prompt generation use the exact same configured `prompt` model
    // so scheduling priority never silently lowers exercise or rubric quality.
    const modelForCall = this.promptModel;
    const slugForCall = this.promptSlug;
    const fallbackWorkerForCall = this.promptWorker;
    const timeoutMs = background ? 60_000 : 25_000;

    if (!background) this.activeForegroundCalls++;
    const t0 = Date.now();
    const versionKey = this.unitVersionKey(unit.id, opts.userId);
    const startVersion = this.unitCacheVersion.get(versionKey) ?? 0;
    const p = (async (): Promise<PromptCacheEntry> => {
      let agyTrace: AgyTurnTrace | undefined;
      let workerKind: PerfWorker = fallbackWorkerForCall
        ? this.acpClient && !this.acpClient.isUnsupported
          ? "acp"
          : "agy"
        : "openrouter";
      try {
        const fetchRawPrompt = async (userMessage: string): Promise<string | undefined> => {
          if (fallbackWorkerForCall) {
            const res = await this.askAgy({
              fallbackWorker: fallbackWorkerForCall,
              fallbackWorkerName: "prompt",
              modelId: slugForCall,
              systemPrompt: `${promptSys}\nAnswer directly with ZERO tool calls.`,
              userPrompt: userMessage,
              timeoutMs,
              onTrace: (t) => {
                agyTrace = t;
              },
            });
            workerKind = res.worker;
            return res.raw.trim();
          }
          const res = await this.fetchFn(CHAT_URL, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: modelForCall,
              reasoning: { effort: this.routing.prompt.effort },
              temperature: 0.3,
              max_tokens: 2000,
              response_format: { type: "json_object" },
              messages: [
                { role: "system", content: promptSys },
                { role: "user", content: userMessage },
              ],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
            return data.choices?.[0]?.message?.content?.trim();
          }
          return undefined;
        };

        const isStrictStructuredModality = modality === "fill_steps" || modality === "spot_flaw";

        const parseCandidate = (
          rawText: string,
        ): {
          v2: ExerciseV2 | null;
          reason: string | null;
          parsed: Record<string, unknown> | null;
          starterText: string | undefined;
        } => {
          const parsed = parseJudgeJson<Record<string, unknown>>(rawText);
          const rawStarter =
            typeof parsed?.starter === "string"
              ? parsed.starter.trim()
              : typeof (parsed?.public as Record<string, unknown> | undefined)?.starter === "string"
                ? String((parsed?.public as Record<string, unknown>).starter).trim()
                : "";
          const cleanedStarter = rawStarter
            ? rawStarter.replace(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/, "$1").trim()
            : "";
          const starterText =
            cleanedStarter.length >= 6 &&
            (modality === "fix_bug" ||
              ((modality === "faded_skeleton" || modality === "synthesis") && isCodeSkeletonStarter(cleanedStarter)))
              ? cleanedStarter
              : undefined;
          const effectiveModality: RepModality =
            modality === "faded_skeleton" && !starterText ? "direct" : modality;
          const effectiveDeliverable =
            effectiveModality === modality
              ? targetDeliverable
              : chooseDeliverable({
                  unitText: unit.text,
                  unitKind: unit.kind,
                  depth,
                  modality: effectiveModality,
                });
          const res = validateExerciseV2Detailed(parsed, {
            depth,
            modality: effectiveModality,
            primaryUnitId: unit.id,
            bundledUnitIds: bundledIds,
            defaultDeliverable: effectiveDeliverable,
            starterOverride: effectiveModality === "fill_steps" ? undefined : starterText ?? null,
            enforceBudgets: true,
          });
          return {
            v2: res.ok ? res.exercise : null,
            reason: res.ok ? null : res.reason,
            parsed,
            starterText,
          };
        };

        let raw = await fetchRawPrompt(promptUser);
        if (raw) {
          let { v2, reason, parsed, starterText } = parseCandidate(raw);

          // Bounded 1-shot repair reporting the EXACT validator failure reason.
          // Keep repair off the learner's foreground critical path for structured cards (serve clean fallback instead).
          if (
            !v2 &&
            parsed &&
            reason &&
            (background || !isStrictStructuredModality) &&
            (Array.isArray(parsed.requests) || Array.isArray(parsed.required) || Boolean(parsed.artifact))
          ) {
            const repairPrompt = `${promptUser}\n\nIMPORTANT REPAIR: Your previous JSON failed server validation (${reason}). Fix that exact structural constraint while preserving ONE focused target claim (${maxRequests} request max, ${maxCriteria} criterion max) and return valid JSON.`;
            const retryRaw = await fetchRawPrompt(repairPrompt);
            if (retryRaw) {
              raw = retryRaw;
              ({ v2, reason, parsed, starterText } = parseCandidate(retryRaw));
            }
          }

          // Blind-verify `spot_flaw` candidates against visible setup + ordered steps ONLY (never hidden source unit).
          if (v2 && v2.modality === "spot_flaw" && v2.public.artifact?.kind === "flawed_steps" && v2.flaw) {
            const verified = await this.verifySpotFlaw(v2);
            if (!verified) {
              v2 = null;
            }
          }

          // Legacy fallback: ONLY for non-structured legacy shapes — never accept a rejected structured `fill_steps`/`spot_flaw` candidate!
          if (!v2 && parsed && !isStrictStructuredModality && !Array.isArray(parsed.requests) && !Array.isArray(parsed.required)) {
            const legacyPrompt =
              typeof parsed.prompt === "string" && parsed.prompt.trim().length > 6 ? parsed.prompt.trim() : "";
            const legacyCrux =
              typeof parsed.expected_crux === "string" && parsed.expected_crux.trim().length > 4
                ? parsed.expected_crux.trim()
                : undefined;
            if (legacyPrompt && legacyCrux) {
              v2 = synthesizeLegacyExerciseV2({
                id: uuidv7(),
                unitId: unit.id,
                unitText: unit.text,
                unitKind: unit.kind,
                depth,
                modality,
                prompt: legacyPrompt,
                expectedCrux: legacyCrux,
                starter: starterText ?? null,
                bundledUnitIds: bundledIds,
              });
            } else if (legacyPrompt) {
              // Uncached prompt-only fallback (never cache an incomplete contract).
              return {
                prompt: legacyPrompt,
                modality,
                ...(starterText ? { starter: starterText } : {}),
              };
            }
          }

          if (v2) {
            // Never let a stale in-flight generation overwrite an explicit override or unit reword!
            const currentVersion = this.unitCacheVersion.get(versionKey) ?? 0;
            if (currentVersion !== startVersion) {
              const newer = this.cacheLookup(key, opts.userId);
              if (newer) return newer;
              const promptText = renderExercisePrompt(v2);
              return {
                prompt: promptText,
                crux: summarizeExerciseCrux(v2),
                modality: v2.modality,
                ...(v2.public.starter ? { starter: v2.public.starter } : {}),
                exercise: v2,
              };
            }
            if (background) {
              const existing = this.cacheLookup(key, opts.userId);
              if (existing) return existing;
            }
            const promptText = renderExercisePrompt(v2);
            const cruxText = summarizeExerciseCrux(v2);
            const entry: PromptCacheEntry = {
              prompt: promptText,
              crux: cruxText,
              modality: v2.modality,
              ...(v2.public.starter ? { starter: v2.public.starter } : {}),
              exercise: v2,
            };
            this.cacheStore(key, { unitId: unit.id, depth, modality: v2.modality }, entry, opts.userId);
            this.perf?.record(
              this.buildPerf(t0, "prompt", modelForCall, workerKind, true, {
                background,
                cacheHit: false,
                trace: agyTrace,
                outputChars: promptText.length,
                promptChars: promptUser.length,
              }),
            );
            return entry;
          }
        }
      } catch (err) {
        console.error("[judge] promptFor failed:", err instanceof Error ? err.message : err);
        this.perf?.record(
          this.buildPerf(t0, "prompt", modelForCall, workerKind, false, {
            background,
            cacheHit: false,
            trace: agyTrace,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      // Never cache a transient fallback in promptCache so the next load retries cleanly.
      // Prefer a previously validated non-spoiling prompt when one is available.
      const priorFallback = prior.at(-1);
      return { prompt: priorFallback ?? defaultPrompt(unit.text, unit.kind, restsOn, depth, unit.topic) };
    })().finally(() => {
      if (this.inflightPrompts.get(inflightKey)?.promise === p) {
        this.inflightPrompts.delete(inflightKey);
      }
      if (!background) this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    });

    this.inflightPrompts.set(inflightKey, { promise: p, background });
    if (!background && inflight?.background) {
      return Promise.race([p, inflight.promise]);
    }
    return p;
  }

  private mcqCacheKey(
    unit: { id: string; text: string },
    restsOn: string[],
    variant: number,
    role: "standalone" | "preliminary",
    pairedPrompt?: string,
  ): string {
    const pairHash = pairedPrompt ? createHash("sha256").update(pairedPrompt).digest("hex").slice(0, 10) : "";
    return `${this.promptKey(unit, "recall", restsOn, variant, "mcq", [])}:r=${role}${pairHash ? `:p=${pairHash}` : ""}`;
  }

  /** Returns a cached verified MCQ entry synchronously if already warmed, or null (never blocks). */
  peekMcqEntry(
    unit: { id: string; text: string },
    restsOn: string[],
    opts: {
      userId?: string | undefined;
      variant?: number | undefined;
      role: "standalone" | "preliminary";
      pairedPrompt?: string | undefined;
    },
  ): PromptCacheEntry | null {
    const key = this.mcqCacheKey(unit, restsOn, opts.variant ?? 0, opts.role, opts.pairedPrompt);
    const cached = this.cacheLookup(key, opts.userId);
    return cached?.mcq ? cached : null;
  }

  /** Prefetches verified MCQs in the background via the global concurrency=1 warm queue. */
  warmMcqs(
    items: {
      userId?: string;
      unit: { id: string; text: string; kind: string; topic?: string | null };
      restsOn: string[];
      variant?: number;
      priorPrompts?: string[];
      learnerMemory?: string | null | undefined;
      role: "standalone" | "preliminary";
      pairedProduction?: { prompt: string; depth: Depth; expectedCrux?: string };
    }[],
  ): void {
    if (!this.enabled || items.length === 0) return;
    for (const item of items.slice(0, 4)) {
      const key = this.mcqCacheKey(item.unit, item.restsOn, item.variant ?? 0, item.role, item.pairedProduction?.prompt);
      const inflightKey = this.scopedCacheKey(key, item.userId);
      if (this.cacheLookup(key, item.userId) || this.inflightMcqs.has(inflightKey)) continue;
      this.enqueueBackgroundWarm(`mcq:${inflightKey}`, async () => {
        if (this.cacheLookup(key, item.userId) || this.inflightMcqs.has(inflightKey)) return;
        await this.generateMcqEntry(item.unit, item.restsOn, {
          userId: item.userId,
          variant: item.variant,
          priorPrompts: item.priorPrompts,
          learnerMemory: item.learnerMemory,
          role: item.role,
          pairedProduction: item.pairedProduction,
        });
      });
    }
  }

  /**
   * Prefetches a paired production prompt AND its exact non-spoiling preliminary MCQ together
   * so preliminary gates are already hot before issuance and never starved by cached production prompts.
   */
  warmPreliminaryPair(item: {
    userId?: string;
    unit: { id: string; text: string; kind: string; topic?: string | null };
    restsOn: string[];
    depth: Depth;
    variant: number;
    priorPrompts: string[];
    delayedTransfer?: boolean;
    learnerMemory?: string | null | undefined;
    modality: RepModality;
  }): void {
    if (!this.enabled) return;
    const prodKey = this.promptKey(item.unit, item.depth, item.restsOn, item.variant, item.modality, []);
    const cachedProd = this.cacheLookup(prodKey, item.userId);
    if (cachedProd) {
      const mcqKey = this.mcqCacheKey(item.unit, item.restsOn, item.variant, "preliminary", cachedProd.prompt);
      const mcqInflight = this.scopedCacheKey(mcqKey, item.userId);
      if (this.cacheLookup(mcqKey, item.userId) || this.inflightMcqs.has(mcqInflight)) return;
      this.warmMcqs([
        {
          userId: item.userId,
          unit: item.unit,
          restsOn: item.restsOn,
          variant: item.variant,
          priorPrompts: item.priorPrompts,
          learnerMemory: item.learnerMemory,
          role: "preliminary",
          pairedProduction: {
            prompt: cachedProd.prompt,
            depth: item.depth,
            ...(cachedProd.crux ? { expectedCrux: cachedProd.crux } : {}),
          },
        },
      ]);
      return;
    }
    const pairWarmKey = `prelim-pair:${this.scopedCacheKey(prodKey, item.userId)}`;
    this.enqueueBackgroundWarm(pairWarmKey, async () => {
      const prodEntry = await this.promptEntryFor(item.unit, item.restsOn, item.depth, {
        userId: item.userId,
        variant: item.variant,
        priorPrompts: item.priorPrompts,
        delayedTransfer: item.delayedTransfer,
        learnerMemory: item.learnerMemory,
        modality: item.modality,
      });
      if (!prodEntry?.prompt) return;
      const mcqKey = this.mcqCacheKey(item.unit, item.restsOn, item.variant, "preliminary", prodEntry.prompt);
      if (this.cacheLookup(mcqKey, item.userId)) return;
      await this.generateMcqEntry(item.unit, item.restsOn, {
        userId: item.userId,
        variant: item.variant,
        priorPrompts: item.priorPrompts,
        learnerMemory: item.learnerMemory,
        role: "preliminary",
        pairedProduction: {
          prompt: prodEntry.prompt,
          depth: item.depth,
          ...(prodEntry.crux ? { expectedCrux: prodEntry.crux } : {}),
        },
      });
    });
  }

  /**
   * Generates and blind-verifies a strict server-private 3- or 4-choice competitive MCQ entry.
   * Supports both `standalone` discrimination reviews and `preliminary` non-spoiling triage gates.
   * Never falls back to raw model output; returns null on any validation, ambiguity, or spoiler leak.
   */
  async generateMcqEntry(
    unit: { id: string; text: string; kind: string; topic?: string | null },
    restsOn: string[],
    opts: PromptContextOptions & {
      role?: "standalone" | "preliminary";
      pairedProduction?: { prompt: string; depth: Depth; expectedCrux?: string | undefined };
    } = {},
  ): Promise<PromptCacheEntry | null> {
    const variant = opts.variant ?? 0;
    const role = opts.role ?? "standalone";
    const key = this.mcqCacheKey(unit, restsOn, variant, role, opts.pairedProduction?.prompt);
    const cached = this.cacheLookup(key, opts.userId);
    if (cached?.modality === "mcq" && cached.mcq) return cached;
    if (!this.enabled) return null;
    const inflightKey = this.scopedCacheKey(key, opts.userId);
    const existingInflight = this.inflightMcqs.get(inflightKey);
    if (existingInflight) return existingInflight;

    const runPromise = this.runGenerateMcqEntry(key, unit, restsOn, role, opts);
    this.inflightMcqs.set(inflightKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.inflightMcqs.get(inflightKey) === runPromise) {
        this.inflightMcqs.delete(inflightKey);
      }
    }
  }

  private async callPromptHelper(sys: string, usr: string, maxTokens = 1800): Promise<string | null> {
    const worker = this.promptWorker ?? this.drillWorker;
    if (worker) {
      const res = await this.askAgy({
        fallbackWorker: worker,
        fallbackWorkerName: "prompt",
        modelId: this.promptWorker ? this.promptSlug : this.drillSlug,
        systemPrompt: `${sys}\nAnswer directly with ZERO tool calls.`,
        userPrompt: usr,
      });
      return res.raw.trim() || null;
    }
    const res = await this.fetchFn(CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.promptModel,
        reasoning: { effort: "low" },
        temperature: 0.2,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: sys },
          { role: "user", content: usr },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content?.trim() ?? null;
  }

  /**
   * Blind verifier for `spot_flaw`: receives ONLY the visible setup, request, `<standard_conventions>`,
   * and ordered steps with opaque IDs (never the hidden source unit or proposed flaw ID).
   */
  private async verifySpotFlaw(ex: ExerciseV2): Promise<boolean> {
    if (ex.public.artifact?.kind !== "flawed_steps" || !ex.flaw) return false;
    const verifySys = `You are a strict blind verifier auditing a "Spot the Flaw" card.
${STANDARD_CONVENTIONS}
Given ONLY the visible setup, question, and ordered steps, identify the SINGLE step ID where the FIRST invalid transition or error occurs.
If all steps are valid, or if the first flaw is ambiguous/under-specified, return "AMBIGUOUS".
Return ONLY valid JSON: {"flaw_step_id": string | "AMBIGUOUS", "reason": string}`;
    const visibleSetup = ex.public.arc
      ? [ex.public.arc.sharedSetup, ex.public.arc.twist].filter(Boolean).join(" ")
      : ex.public.setup;
    const verifyUser = [
      visibleSetup ? `Setup: ${visibleSetup}` : null,
      `Question: ${ex.public.requests.map((r) => r.text).join(" ")}`,
      `Steps:\n${ex.public.artifact.steps.map((s, i) => `${i + 1}. [${s.id}] ${s.text}`).join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      const raw = await this.callPromptHelper(verifySys, verifyUser, 700);
      if (!raw) return false;
      const parsed = parseJudgeJson<{ flaw_step_id?: string; reason?: string }>(raw);
      return Boolean(parsed && parsed.flaw_step_id?.trim() === ex.flaw.stepId);
    } catch {
      return false;
    }
  }

  arcBundleSignature(
    beats: readonly {
      unit: { id: string; text: string };
      depth: Depth;
      variant: number;
      modality: RepModality;
    }[],
  ): string {
    const raw = beats
      .slice(0, 2)
      .map((b) => `${b.unit.id}|${b.depth}|v${b.variant}|m=${b.modality}|${b.unit.text}`)
      .join("||");
    return createHash("sha256").update(raw).digest("hex").slice(0, 14);
  }

  private arcBeatCacheKey(
    arcId: string,
    beatUnit: { id: string; text: string },
    depth: Depth,
    variant: number,
    modality: RepModality,
    bundleSig?: string,
  ): string {
    const modelSig = this.promptModel.replace(/[^a-zA-Z0-9._/-]/g, "_");
    const textHash = createHash("sha256").update(beatUnit.text).digest("hex").slice(0, 10);
    const sigPart = bundleSig ? `:b=${bundleSig}` : "";
    return `${PROMPT_POLICY_VERSION}:${modelSig}:arc:${arcId}${sigPart}:${beatUnit.id}:${depth}:v${variant}:m=${modality}:${textHash}`;
  }

  peekArcBeat(
    arcId: string,
    beatUnit: { id: string; text: string },
    depth: Depth,
    variant: number,
    modality: RepModality,
    userId?: string,
    bundleSig?: string,
  ): PromptCacheEntry | null {
    const key = this.arcBeatCacheKey(arcId, beatUnit, depth, variant, modality, bundleSig);
    return this.cacheLookup(key, userId) ?? null;
  }

  warmArcBundle(item: {
    userId?: string;
    arcId: string;
    title: string;
    beats: {
      unit: { id: string; text: string; kind: string; topic?: string | null };
      restsOn: string[];
      depth: Depth;
      variant: number;
      modality: RepModality;
      priorPrompts: string[];
    }[];
    learnerMemory?: string | null | undefined;
  }): void {
    if (!this.enabled || item.beats.length < 2) return;
    const pair = item.beats.slice(0, 2);
    const bundleSig = this.arcBundleSignature(pair);
    const cachedEntries = pair.map((b) =>
      this.peekArcBeat(item.arcId, b.unit, b.depth, b.variant, b.modality, item.userId, bundleSig),
    );
    const allCached =
      cachedEntries.every(Boolean) &&
      cachedEntries[0]!.exercise?.public.arc?.sharedSetup === cachedEntries[1]!.exercise?.public.arc?.sharedSetup;
    if (allCached) return;
    const inflightKey = this.scopedCacheKey(
      `arc:${item.arcId}:${pair.map((b) => b.unit.id).join(":")}:${bundleSig}`,
      item.userId,
    );
    if (this.inflightArcs.has(inflightKey)) return;
    this.enqueueBackgroundWarm(`arc:${inflightKey}`, async () => {
      await this.generateArcBundle(item);
    });
  }

  /**
   * Generates a connected 2-beat mini-arc (`shared_setup` + 2 compact beats with optional `twist`
   * and NO per-beat `setup`) in a single generation call + strict blind flaw verification + cross-beat
   * non-spoiling audit. Publishes both beats atomically ONLY after all validations & audits pass.
   */
  async generateArcBundle(item: {
    userId?: string;
    arcId: string;
    title: string;
    beats: {
      unit: { id: string; text: string; kind: string; topic?: string | null };
      restsOn: string[];
      depth: Depth;
      variant: number;
      modality: RepModality;
      priorPrompts: string[];
    }[];
    learnerMemory?: string | null | undefined;
  }): Promise<Map<string, PromptCacheEntry> | null> {
    if (!this.enabled || item.beats.length < 2) return null;
    const pair = item.beats.slice(0, 2);
    const bundleSig = this.arcBundleSignature(pair);
    const cachedMap = new Map<string, PromptCacheEntry>();
    for (const b of pair) {
      const hit = this.peekArcBeat(item.arcId, b.unit, b.depth, b.variant, b.modality, item.userId, bundleSig);
      if (hit) cachedMap.set(b.unit.id, hit);
    }
    if (cachedMap.size === pair.length) {
      const vals = [...cachedMap.values()];
      const setup0 = vals[0]?.exercise?.public.arc?.sharedSetup;
      const setup1 = vals[1]?.exercise?.public.arc?.sharedSetup;
      if (setup0 && setup0 === setup1) return cachedMap;
    }

    const inflightKey = this.scopedCacheKey(
      `arc:${item.arcId}:${pair.map((b) => b.unit.id).join(":")}:${bundleSig}`,
      item.userId,
    );
    const existing = this.inflightArcs.get(inflightKey);
    if (existing) return existing;

    const startVersions = pair.map((b) => [
      this.unitVersionKey(b.unit.id, item.userId),
      this.unitCacheVersion.get(this.unitVersionKey(b.unit.id, item.userId)) ?? 0,
    ] as const);

    const runPromise = (async (): Promise<Map<string, PromptCacheEntry> | null> => {
      try {
        const beatSpecs = pair.map((b, idx) => {
          const deliv = chooseDeliverable({
            unitText: b.unit.text,
            unitKind: b.unit.kind,
            depth: b.depth,
            modality: b.modality,
          });
          return { ...b, beatIndex: idx, deliverable: deliv };
        });

        const sys = `Design ONE 2-beat connected mini-arc sharing a single concise invariant "shared_setup" (<= 52 visible words) across both beats.
${STANDARD_CONVENTIONS}
Rules:
- "shared_setup": ONE crisp shared notation/scenario pinned above both beats. Define every variable cleanly. NEVER repeat it inside the beats.
- Each beat in "beats" (exact length 2) has NO "setup" field—ONLY an optional short "twist" (<= 18 visible words naming the local change or assumption, or null), 1 focused request in "requests", 1-2 criteria in "required", and 2-3 concise "reference_steps".
- ANTI-SPOILER (CRITICAL): Beat 1's prompt, artifact, correction, and reference_steps MUST NOT spoil or disclose Beat 2's required crux!
- If a beat's requested modality is "fill_steps": include "artifact": {"kind":"fill_steps","style":"derivation"|"code","lines":[2-5 short lines]} (EXACTLY 1 \`___\` blank for derivation, outside \`$...$\`; 1-2 for code) and "canonical_fills": [string].
- If a beat's requested modality is "spot_flaw": include "artifact": {"kind":"flawed_steps","style":"derivation"|"code"|"argument","steps":[{"id":"s1","text":string}]} (3-5 parallel steps, no step numbers, no comments, no giveaway words) and "flaw": {"stepId":string,"correction":string}.
- Return ONLY valid JSON:
  {"shared_setup": string, "beats": [{"unit_id": string, "twist": string|null, "requests": [{"id":"main","text":string,"deliverable":string}], "required": [{"id":string,"requestId":"main","unitId":string,"accepts":string}], "reference_steps": [string], "artifact"?: object, "flaw"?: object, "canonical_fills"?: [string]}]}`;

        const mem = promptGenerationLearnerContext(item.learnerMemory);
        const usr = [
          mem ? `Learner profile (defaults only, never spoil):\n${mem}` : null,
          `Arc topic: ${item.title}`,
          ...beatSpecs.map(
            (b) =>
              `Beat ${b.beatIndex + 1} (unit_id="${b.unit.id}", kind=${b.unit.kind}, depth=${b.depth}, modality=${b.modality}, deliverable=${b.deliverable}):\n- Unit: ${b.unit.text}${b.restsOn.length ? `\n- Rests on: ${b.restsOn.join("; ")}` : ""}${b.priorPrompts.length ? `\n- Prior prompts (vary wording): ${b.priorPrompts.slice(-2).join(" | ")}` : ""}`,
          ),
        ]
          .filter(Boolean)
          .join("\n\n");

        const raw = await this.callPromptHelper(sys, usr, 2400);
        if (!raw) return null;
        const parsed = parseJudgeJson<{ shared_setup?: string; beats?: unknown[] }>(raw);
        const sharedSetup = typeof parsed?.shared_setup === "string" ? parsed.shared_setup.trim() : "";
        if (!sharedSetup || sharedSetup.length < 10) return null;
        const setupM = measureVisibleText(sharedSetup);
        if (setupM.words > 58 || hasInlineMathRenderIssue(sharedSetup, { allowDisplayMath: false })) return null;
        if (!Array.isArray(parsed?.beats) || parsed.beats.length < 2) return null;

        const built: { spec: (typeof beatSpecs)[number]; ex: ExerciseV2 }[] = [];
        for (let i = 0; i < beatSpecs.length; i++) {
          const bSpec = beatSpecs[i]!;
          const rawBeat = parsed.beats[i];
          if (!rawBeat || typeof rawBeat !== "object" || Array.isArray(rawBeat)) return null;
          const bObj = rawBeat as Record<string, unknown>;
          const twist = typeof bObj.twist === "string" && bObj.twist.trim() ? bObj.twist.trim() : undefined;
          const arcMeta: ExerciseArcMeta = {
            arcId: item.arcId,
            title: item.title,
            beatIndex: i,
            beatCount: beatSpecs.length,
            sharedSetup,
            ...(twist ? { twist } : {}),
          };

          const res = validateExerciseV2Detailed(bObj, {
            depth: bSpec.depth,
            modality: bSpec.modality,
            primaryUnitId: bSpec.unit.id,
            defaultDeliverable: bSpec.deliverable,
            enforceBudgets: true,
            arcMeta,
          });
          // Never strip a failed structured artifact and serve the same request text as `direct` (which
          // leaves headless "Tap the first invalid step below" / "Fill the blank" cards). Reject cleanly
          // so the caller falls back to properly generated standalone exercises.
          if (!res.ok) return null;
          built.push({ spec: bSpec, ex: res.exercise });
        }

        const b0 = built[0]!.ex;
        const b1 = built[1]!.ex;

        // 1. Strictly blind flaw verification on any `spot_flaw` beat (receives ONLY learner-visible inputs,
        // never private corrections or the other beat's hidden crux).
        if (b0.modality === "spot_flaw" && !(await this.verifySpotFlaw(b0))) return null;
        if (b1.modality === "spot_flaw" && !(await this.verifySpotFlaw(b1))) return null;

        // 2. Cross-beat non-spoiling audit with ALL learner-visible artifacts (`fill_steps` AND `flawed_steps`).
        const auditSys = `You are a strict blind auditor for a 2-beat learning arc.
${STANDARD_CONVENTIONS}
Check whether Beat 1's visible prompt, artifact lines/steps, flaw correction, or worked reference steps disclose or spoil Beat 2's hidden target crux.
Return ONLY valid JSON: {"spoils_next": boolean, "reason": string}`;
        const fmtArtifact = (ex: ExerciseV2) => {
          const art = ex.public.artifact;
          if (!art) return "";
          if (art.kind === "flawed_steps") {
            return `<flawed_steps>\n${art.steps.map((s, idx) => `${idx + 1}. [${s.id}] ${s.text}`).join("\n")}\n</flawed_steps>`;
          }
          if (art.kind === "fill_steps") {
            return `<fill_steps>\n${art.lines.join("\n")}\n</fill_steps>`;
          }
          return "";
        };
        const auditUsr = [
          `Shared setup: ${sharedSetup}`,
          `Beat 1 visible question: ${renderExercisePrompt(b0)}`,
          fmtArtifact(b0),
          b0.canonicalFills?.length ? `Beat 1 canonical fill(s): ${b0.canonicalFills.join(" | ")}` : null,
          b0.flaw ? `Beat 1 feedback correction: ${b0.flaw.correction}` : null,
          b0.referenceSteps?.length ? `Beat 1 worked steps shown after Beat 1: ${b0.referenceSteps.join(" | ")}` : null,
          `Beat 2 visible question: ${renderExercisePrompt(b1)}`,
          fmtArtifact(b1),
          `Beat 2 hidden target crux (must NOT be spoiled by Beat 1): ${summarizeExerciseCrux(b1)}`,
        ]
          .filter(Boolean)
          .join("\n\n");

        const auditRaw = await this.callPromptHelper(auditSys, auditUsr, 700);
        if (!auditRaw) return null;
        const audit = parseJudgeJson<{
          spoils_next?: boolean;
          reason?: string;
        }>(auditRaw);
        if (!audit || audit.spoils_next !== false) return null;

        // Abort cache publish if either unit was invalidated/reworded while this arc was in flight.
        for (const [vKey, expectedVer] of startVersions) {
          if ((this.unitCacheVersion.get(vKey) ?? 0) !== expectedVer) return null;
        }

        // Publish both beats atomically to cache under the exact bundle signature.
        const outMap = new Map<string, PromptCacheEntry>();
        for (const { spec, ex } of built) {
          const entry: PromptCacheEntry = {
            prompt: renderExercisePrompt(ex),
            crux: summarizeExerciseCrux(ex),
            modality: ex.modality,
            ...(ex.public.starter ? { starter: ex.public.starter } : {}),
            exercise: ex,
          };
          const beatKey = this.arcBeatCacheKey(item.arcId, spec.unit, spec.depth, spec.variant, spec.modality, bundleSig);
          this.cacheStore(beatKey, { unitId: spec.unit.id, depth: spec.depth, modality: ex.modality }, entry, item.userId);
          outMap.set(spec.unit.id, entry);
        }
        return outMap;
      } catch (err) {
        console.error("[judge] generateArcBundle failed:", err instanceof Error ? err.message : err);
        return null;
      }
    })().finally(() => {
      if (this.inflightArcs.get(inflightKey) === runPromise) {
        this.inflightArcs.delete(inflightKey);
      }
    });

    this.inflightArcs.set(inflightKey, runPromise);
    return runPromise;
  }

  private async runGenerateMcqEntry(
    key: string,
    unit: { id: string; text: string; kind: string; topic?: string | null },
    restsOn: string[],
    role: "standalone" | "preliminary",
    opts: PromptContextOptions & {
      role?: "standalone" | "preliminary";
      pairedProduction?: { prompt: string; depth: Depth; expectedCrux?: string | undefined };
    },
  ): Promise<PromptCacheEntry | null> {

    const genSys =
      role === "preliminary"
        ? `Write ONE snappy, competitive 3- or 4-choice PRELIMINARY CHECK (triage gate; prefer 3 strong options) before a production problem.
${STANDARD_CONVENTIONS}
Strict rules:
- Objective: Test ONE consequential 1-hop prerequisite distinction needed BEFORE the paired production problem—WITHOUT spoiling any scored step, formula, or code answer of that problem.
- ANTI-SPOILER RULE: Neither premise, question, ANY choice, expected_crux, explanation, nor worked_step may reveal the scored derivation steps, formula, or code answer of the paired production problem!
- Keep the card snappy and scannable: split optional concise "premise" (<= 22 words, or null) + crisp "question" (<= 20 words). Keep choices ultra-crisp (<= 14 words each, parallel structure).
- Choices hold WHAT (never stuff ", because ..." / "since ..." justifications into choices—put explanations in "explanation" and "why_wrong").
- BAN "all of the above", "none of the above", position references ("Option A"), display math \`$$...$$\`, or joke answers.
- Provide "worked_step": concise prerequisite walkthrough shown ONLY on miss/IDK (unspoiled).
- Return ONLY valid JSON:
  {"premise": string|null, "question": string, "choice_kind": "expression"|"verdict"|"statement", "expected_crux": string, "choices": [{"id":"a","text":string},{"id":"b","text":string},{"id":"c","text":string}], "correct_id": "a"|"b"|"c"|"d", "explanation": string, "why_wrong": { [distractorId]: string }, "worked_step": string}`
        : `Write ONE snappy, 15-second competitive 3- or 4-choice MCQ (prefer 3 strong options) testing one consequential distinction, direction, scaling, or boundary for the target unit.
${STANDARD_CONVENTIONS}
Strict rules:
- Test 1-hop recognition/discrimination/sign/scaling—NEVER require multi-step scratchpad algebra.
- If all options share a common expression, place the common expression in "premise"/"question" once and make each choice just the differing coefficient, direction, or short phrase.
- Keep the card snappy: optional concise "premise" (<= 22 words, or null) + crisp "question" (<= 20 words). Keep choices ultra-crisp (<= 14 words each, parallel structure).
- Choices hold WHAT (NEVER stuff ", because ..." / "since ..." / "therefore ..." justifications into choices—put reasoning in "explanation" and "why_wrong").
- BAN "all of the above", "none of the above", position references ("Option A"), display math \`$$...$$\`, or joke answers.
- Return ONLY valid JSON:
  {"premise": string|null, "question": string, "choice_kind": "expression"|"verdict"|"statement", "expected_crux": string, "choices": [{"id":"a","text":string},{"id":"b","text":string},{"id":"c","text":string}], "correct_id": "a"|"b"|"c"|"d", "explanation": string, "why_wrong": { [distractorId]: string }}`;

    const mem = promptGenerationLearnerContext(opts.learnerMemory);
    const genUser = [
      mem
        ? `Learner profile (use ONLY as defaults for background level and notation style—NEVER spoil the answer):\n${mem}`
        : null,
      `Target unit (${unit.kind}): ${unit.text}`,
      unit.topic ? `Topic: ${unit.topic}` : null,
      restsOn.length ? `Rests on: ${restsOn.join("; ")}` : null,
      role === "preliminary" && opts.pairedProduction
        ? `Paired production problem (DO NOT SPOIL its scored steps/formula/code in the MCQ or its feedback):\n${opts.pairedProduction.prompt}${opts.pairedProduction.expectedCrux ? `\nScored crux (keep hidden): ${opts.pairedProduction.expectedCrux}` : ""}`
        : null,
      opts.priorPrompts?.length
        ? `Previously asked prompts (vary the question when that tests understanding beyond recall of its wording):\n${opts.priorPrompts.map((x) => `- ${x}`).join("\n")}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    const parseMcqCandidate = (rawText: string) => {
      const parsed = parseJudgeJson<{
        premise?: string | null;
        question?: string;
        prompt?: string;
        choice_kind?: string;
        expected_crux?: string;
        choices?: unknown;
        correct_id?: string;
        explanation?: string;
        why_wrong?: Record<string, string>;
        worked_step?: string;
      }>(rawText);
      if (!parsed) return { parsed: null, promptText: "", res: { ok: false as const, reason: "mcq_invalid_json" } };
      const premise = typeof parsed.premise === "string" && parsed.premise.trim() ? parsed.premise.trim() : "";
      const question = typeof parsed.question === "string" && parsed.question.trim() ? parsed.question.trim() : "";
      const legacyPrompt = typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt.trim() : "";
      const promptText =
        premise && question
          ? `${premise}${/[.?!:]$/.test(premise) ? " " : ". "}${question}`
          : question || legacyPrompt;
      if (promptText.length < 10) {
        return { parsed, promptText, res: { ok: false as const, reason: "mcq_stem_too_short" } };
      }
      const res = validateMcqSpecDetailed(parsed, { enforceSnapBudget: true, stemPrompt: promptText });
      return { parsed, promptText, res };
    };

    try {
      const raw = await this.callPromptHelper(genSys, genUser, 1600);
      if (!raw) return null;
      let { parsed, promptText, res } = parseMcqCandidate(raw);
      const isTightenableMcqFailure =
        !res.ok &&
        Boolean(parsed && Array.isArray(parsed.choices)) &&
        (res.reason.includes("too_long") ||
          res.reason.includes("too_complex") ||
          res.reason === "mcq_choice_causal_stuffing" ||
          res.reason === "mcq_key_length_outlier" ||
          res.reason === "mcq_distractor_too_short");
      if (isTightenableMcqFailure && !res.ok) {
        // 1-shot structural tighten retry citing the exact validation failure reason.
        const retryRaw = await this.callPromptHelper(
          genSys,
          `${genUser}\n\nIMPORTANT REPAIR: Previous JSON failed validation (${res.reason}). Tighten stem/choices to fit the snap budget, remove any "because"/"since" clauses from choices, and return valid JSON.`,
          1600,
        );
        if (retryRaw) {
          ({ parsed, promptText, res } = parseMcqCandidate(retryRaw));
        }
      }
      if (!res.ok || !parsed) return null;
      const spec = res.spec;

      // Blind verifier: solve ONLY the visible stem + shuffled choices + <standard_conventions>
      // (NEVER pass hidden Source concept so no unstated premise can slip through!).
      const shuffled = [...spec.choices];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      // Step 1: Strictly blind solver audit — receives ONLY the visible question and choices
      // (never the hidden source concept, feedback explanations, or paired production crux).
      const blindVerifySys = `You are a strict blind verifier auditing a snappy 15-second MCQ.
${STANDARD_CONVENTIONS}
1. Using ONLY the visible question and choices, determine whether EXACTLY ONE choice is uniquely defensible.
2. Set "requires_scratch_algebra": true if answering reliably requires multi-step algebraic derivation or scratchpad computation rather than 1-hop recognition/intuition/scaling.
Return ONLY valid JSON: {"chosen_id": string | "AMBIGUOUS", "requires_scratch_algebra": boolean, "reason": string}`;
      const blindVerifyUser = [
        `Question: ${promptText}`,
        `Choices:\n${shuffled.map((c) => `- [${c.id}] ${c.text}`).join("\n")}`,
      ].join("\n\n");
      const vRaw = await this.callPromptHelper(blindVerifySys, blindVerifyUser, 600);
      if (!vRaw) return null;
      const vParsed = parseJudgeJson<{
        chosen_id?: string;
        requires_scratch_algebra?: boolean;
        reason?: string;
      }>(vRaw);
      if (!vParsed || vParsed.chosen_id?.trim() !== spec.correct_id) return null;
      if (role === "standalone" && vParsed.requires_scratch_algebra !== false) return null;

      // Step 2 (preliminary gates only): separate non-spoiling leak check against the paired production problem.
      if (role === "preliminary" && opts.pairedProduction) {
        const leakSys = `You are a strict blind verifier checking whether a preliminary MCQ gate leaks the answer to its paired production problem.
${STANDARD_CONVENTIONS}
Check whether the MCQ stem, ANY choice, OR any learner-visible feedback shown before production leaks/supplies a scored derivation step, formula, or code answer required by the paired production problem.
Return ONLY valid JSON: {"leaks_production": boolean, "reason": string}`;
        const feedbackLines = [
          spec.explanation ? `Feedback explanation: ${spec.explanation}` : null,
          spec.worked_step ? `Worked step shown on miss: ${spec.worked_step}` : null,
          ...Object.values(spec.why_wrong).map((w) => `Distractor feedback: ${w}`),
        ]
          .filter(Boolean)
          .join("\n");
        const leakUser = [
          `Question: ${promptText}`,
          `Choices:\n${shuffled.map((c) => `- [${c.id}] ${c.text}`).join("\n")}`,
          feedbackLines ? `Learner-visible feedback shown before production:\n${feedbackLines}` : null,
          `Paired production problem:\n${opts.pairedProduction.prompt}${opts.pairedProduction.expectedCrux ? `\nScored crux: ${opts.pairedProduction.expectedCrux}` : ""}`,
        ]
          .filter(Boolean)
          .join("\n\n");
        const lRaw = await this.callPromptHelper(leakSys, leakUser, 500);
        if (!lRaw) return null;
        const lParsed = parseJudgeJson<{ leaks_production?: boolean; reason?: string }>(lRaw);
        if (!lParsed || lParsed.leaks_production !== false) return null;
      }

      const crux =
        typeof parsed.expected_crux === "string" && parsed.expected_crux.trim().length >= 4
          ? parsed.expected_crux.trim()
          : undefined;
      const entry: PromptCacheEntry = {
        prompt: promptText,
        ...(crux ? { crux } : {}),
        modality: "mcq",
        mcq: spec,
      };
      this.cacheStore(key, { unitId: unit.id, depth: "recall", modality: "mcq" }, entry, opts.userId);
      return entry;
    } catch (err) {
      console.error("[judge] generateMcqEntry failed:", err instanceof Error ? err.message : err);
      return null;
    }
  }

  /**
   * Answers an ungraded clarifying question on an active MCQ without selecting or eliminating any option.
   * Marks `substantive_help: true` if explanation went beyond neutral notation/setup clarification, and
   * `revealed_answer: true` only if the reply disclosed the deciding answer.
   */
  async clarifyMcq(opts: {
    prompt: string;
    choices: { id: string; text: string }[];
    question: string;
    turns: { role: "user" | "assistant"; text: string }[];
    situationalContext: string;
  }): Promise<{ message: string; substantive_help: boolean; revealed_answer: boolean }> {
    if (!this.enabled) {
      return {
        message: "Select an option to check your understanding, or click Show answer.",
        substantive_help: false,
        revealed_answer: false,
      };
    }
    const sys = `You are answering a clarifying question on an active 3- or 4-choice MCQ. Use any Learner Profile and Situational Context as defaults.
- Address the learner's specific difficulty directly while preserving their choice: never name, select, or eliminate specific options (1..4).
- Record substantive_help accurately: false for pure notation, shape, or setup clarification; true if you explain concepts or reasoning beyond the setup.
- Set revealed_answer=true ONLY if your reply directly discloses the winning choice.
- Put math/shapes in $...$ and code identifiers in backticks. Answer directly with ZERO tool calls.
- Return ONLY valid JSON with "message" FIRST: {"message": string, "substantive_help": boolean, "revealed_answer": boolean}`;
    const userMsg = [
      opts.situationalContext,
      `Question: ${opts.prompt}`,
      `Options:\n${opts.choices.map((c, i) => `${i + 1}. ${c.text}`).join("\n")}`,
      opts.turns.length
        ? `Prior clarification:\n${opts.turns.map((t) => `${t.role === "user" ? "Learner" : "Coach"}: ${t.text}`).join("\n")}`
        : null,
      `Learner question: ${opts.question}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    this.activeForegroundCalls++;
    try {
      let raw: string | null = null;
      if (this.clarifyWorker) {
        const res = await this.askAgy({
          fallbackWorker: this.clarifyWorker,
          fallbackWorkerName: "agy",
          modelId: this.clarifySlug,
          systemPrompt: sys,
          userPrompt: userMsg,
        });
        raw = res.raw.trim() || null;
      } else {
        const res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: this.clarifyModel,
            temperature: 0.2,
            max_tokens: 700,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: sys },
              { role: "user", content: userMsg },
            ],
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
          raw = data.choices?.[0]?.message?.content?.trim() ?? null;
        }
      }
      const parsed = raw
        ? parseJudgeJson<{ message?: string; substantive_help?: boolean; revealed_answer?: boolean }>(raw)
        : null;
      if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
        return {
          message: parsed.message.trim(),
          substantive_help: Boolean(parsed.substantive_help),
          revealed_answer: Boolean(parsed.revealed_answer),
        };
      }
    } catch (err) {
      console.error("[judge] clarifyMcq failed:", err instanceof Error ? err.message : err);
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return {
      message: "Choose the option that matches the stated premises, or select I'm not sure · Show answer.",
      substantive_help: false,
      revealed_answer: false,
    };
  }

  /** Generates a crisp, self-contained single-beat prompt without giving away the answer (cached per variant). */
  async promptFor(
    unit: { id: string; text: string; kind: string; topic?: string | null },
    restsOn: string[],
    depth: Depth,
    opts: PromptContextOptions = {},
    background = false,
  ): Promise<string> {
    const entry = await this.promptEntryFor(unit, restsOn, depth, opts, background);
    return entry.prompt;
  }

  /**
   * Generates a plain-English, jargon-free Interactive Briefing for an unfamiliar paper, chapter,
   * codebase, or topic (diffed against the learner's existing Map) so they can read in ~2 minutes,
   * highlight/cite anything confusing or intriguing, and optionally stress-test the non-obvious cruxes.
   */
  async planFrontier(
    input: {
      request: string;
      existingUnits: { text: string; p_imm: number; reviews: number }[];
      learnerMemory?: string | null | undefined;
    },
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
  ): Promise<PlannedFrontier> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) {
      return {
        title: input.request.slice(0, 48).trim() || "New briefing",
        body: `### Overview\n\nConfigure \`OPENROUTER_API_KEY\` or \`MYELIN_JUDGE_MODEL=agy/...\` to generate plain-English briefings from local files or topics.`,
        skipped_known: [],
        cruxes: [],
      };
    }

    const sys = `You write clear, source-grounded technical briefings that explain what this learner needs to understand the source (papers, book chapters, codebases, systems, math, science, etc.).

WRITING RULES:
- Explain what this learner needs to understand the source clearly, like a sharp colleague at a whiteboard rather than a compressed abstract.
- Introduce unfamiliar domain terms, acronyms, or symbols when needed so the explanation is self-contained without over-explaining basics the learner already knows.
- If the learner names a local file, PDF, paper, book chapter, or codebase, inspect it read-only first so every claim, number, and mechanism is grounded in the real source.
- Use the Existing Map units to estimate what can be assumed; list any skipped background topics in "skipped_known".
- Format "body" as clean, scannable Markdown organized around the source's natural structure. Use \`$...$\` for math where it clarifies, and use concrete numbers or examples only when they genuinely illuminate the mechanism.
- Also extract up to 4 "cruxes": ONLY genuinely non-obvious, load-bearing, source-grounded insights or tradeoffs:
  - "text": 1 crisp self-contained unit statement suitable for spaced repetition.
  - "kind": "definition" | "move" | "distinction" | "result".
  - "source_ref": short location/anchor in the source (e.g. "Section 2.3", "Figure 1", "store.ts append()"), or "" if general topic.
  - "question": 1 sharp, consequential, source-grounded question testing that crux.
- Return ONLY valid JSON:
  {"title": string, "body": string, "skipped_known": string[], "cruxes": [{"text": string, "kind": string, "source_ref": string, "question": string}]}`;

    const knownLines = input.existingUnits
      .slice(0, 40)
      .map((u) => `- ${u.text} (${u.reviews > 0 ? `P=${Math.round(u.p_imm * 100)}%` : "untested"})`)
      .join("\n");

    const mem = trimLearnerMemory(input.learnerMemory);
    const user = [
      mem ? `Learner memory (calibrate assumed background & explanation style):\n${mem}` : "",
      `Learner wants to understand: ${input.request.trim()}`,
      knownLines ? `Existing Map units (skip re-explaining what is already solid):\n${knownLines}` : "Existing Map units: none yet.",
    ]
      .filter(Boolean)
      .join("\n\n");

    let agyTrace: AgyTurnTrace | undefined;
    let workerKind: PerfWorker = this.plannerWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "planner") : "openrouter";
    let raw = "";
    try {
      if (this.plannerWorker) {
        const res = await this.askAgy({
          fallbackWorker: this.plannerWorker,
          fallbackWorkerName: "planner",
          modelId: this.promptSlug,
          systemPrompt: sys,
          userPrompt: user,
          timeoutMs: 120_000,
          signal,
          onTrace: (t) => {
            agyTrace = t;
          },
        });
        raw = res.raw;
        workerKind = res.worker;
      } else {
        const res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          signal,
          body: JSON.stringify({
            model: this.promptModel,
            reasoning: { effort: "high" },
            temperature: 0.2,
            max_tokens: 3200,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: sys },
              { role: "user", content: user },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        raw = data.choices?.[0]?.message?.content ?? "";
      }

      const parsed = parseJudgeJson<{
        title?: string;
        body?: string;
        skipped_known?: unknown;
        cruxes?: unknown;
      }>(raw);

      if (!parsed || typeof parsed.body !== "string" || !parsed.body.trim()) {
        throw new Error("Could not build a briefing from that request—try naming a specific file, paper, chapter, or topic.");
      }

      const cruxes: PlannedBriefingCrux[] = Array.isArray(parsed.cruxes)
        ? parsed.cruxes
            .filter(
              (c): c is { text: string; kind?: string; source_ref?: string; question: string } =>
                typeof c?.text === "string" && c.text.trim().length > 4 && typeof c?.question === "string" && c.question.trim().length > 4,
            )
            .slice(0, 4)
            .map((c) => ({
              text: c.text.trim(),
              kind: typeof c.kind === "string" && c.kind.trim() ? c.kind.trim() : "result",
              question: c.question.trim(),
              ...(typeof c.source_ref === "string" && c.source_ref.trim() ? { source_ref: c.source_ref.trim() } : {}),
            }))
        : [];

      this.emitPerf(
        this.buildPerf(t0, "briefing-plan", this.promptModel, workerKind, true, {
          trace: agyTrace,
          outputChars: raw.length,
          promptChars: user.length,
        }),
        onPerf,
      );
      return {
        title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : input.request.slice(0, 48).trim(),
        body: parsed.body.trim(),
        skipped_known: Array.isArray(parsed.skipped_known)
          ? parsed.skipped_known.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 4)
          : [],
        cruxes,
      };
    } catch (err) {
      this.emitPerf(
        this.buildPerf(t0, "briefing-plan", this.promptModel, workerKind, false, {
          trace: agyTrace,
          aborted: isAbortError(err) || signal?.aborted,
          error: err instanceof Error ? err.message : String(err),
        }),
        onPerf,
      );
      throw err;
    }
  }

  /**
   * Fast live partner for an Interactive Briefing: answers cited questions cleanly in plain English
   * (looking back at the local source file read-only if needed), or runs opt-in "Test me" checks on
   * the genuinely non-obvious cruxes and crystallizes real insights into the learner's Map.
   */
  async discussBriefing(
    input: {
      sessionKey?: string | undefined;
      title: string;
      source: string;
      body: string;
      cruxes: PlannedBriefingCrux[];
      demonstratedCruxes?: number[] | undefined;
      turns: { role: "user" | "assistant"; text: string }[];
      reply: string;
      testMe?: boolean | undefined;
      sketchDataUrl?: string | null | undefined;
      activeHabits: string[];
      learnerMemory?: string | null | undefined;
    },
    onText?: (partialMessage: string) => void,
    onPerf?: (rec: PerfRecord) => void,
    signal?: AbortSignal,
  ): Promise<ExploreResult> {
    const t0 = Date.now();
    if (!this.apiKey && !this.isAgy) {
      return {
        message: "Configure OPENROUTER_API_KEY or MYELIN_JUDGE_MODEL=agy/... for live discussion.",
        suggested_units: [],
        failed: true,
      };
    }

    const sys = `You are Myelin's peer-level research & learning partner discussing "${input.title}" (source: ${input.source}).

Rules:
- Keep explanations clear, source-grounded, and tailored to what the learner is actually asking. Introduce unfamiliar terms when needed, and choose whichever representation best clarifies the point.
- If the learner cites a passage or asks a clarifying/deepening question ("what is X?", "why does Y happen?", "derive Z"):
  - Answer directly and clearly first—do NOT force a quiz question onto a simple clarification. Ask a follow-up question only when their answer would help resolve what they are trying to understand.
  - If they ask about a detail, equation, table, or code snippet from the source that isn't in the briefing summary, you MAY inspect the local source file read-only to give an exact, grounded answer.
- If the learner asks to be tested ("Test me" or "quiz me"):
  - Pick ONE untested crux below and ask ONE consequential, source-grounded question. If they get stuck, respond to their actual gap with whatever level of detail helps them make the next inference.
  - Set "demonstrated_crux_index" to a crux's 0-based index ONLY when the learner has genuinely demonstrated that crux in their own words (otherwise null). Only move on to another untested crux when the learner is ready rather than interrupting an ongoing discussion of the previous answer.
- suggested_units: ONLY when a genuinely reusable, atomic unit of understanding clearly crystallizes from what the learner just demonstrated or unpacked, include 1 (at most 2) crisp, single-claim one-sentence unit(s) — each independently gradable with ONE question and ONE acceptance criterion (no example lists or multi-fact paragraphs). Most clarification turns should return []. Set observe_only=true ONLY for a meta-cognitive Thinking Move; false for knowledge/skill units.
- Return ONLY valid JSON with "message" FIRST: {"message": string, "demonstrated_crux_index": number|null, "suggested_units": [{"text": string, "kind": string, "observe_only": boolean, "check_question": string, "check_accepts": string}]}`;

    const thread = input.turns
      .slice(-20)
      .map((t) => `${t.role === "user" ? "Learner" : "Coach"}: ${t.text}`)
      .join("\n");

    const doneSet = new Set(input.demonstratedCruxes ?? []);
    const cruxLines = input.cruxes
      .map((c, i) => `${i}. [${c.kind}${doneSet.has(i) ? ", already demonstrated" : ""}${c.source_ref ? ` · ${c.source_ref}` : ""}] ${c.text}\n   Task: ${c.question}`)
      .join("\n");

    const mem = trimLearnerMemory(input.learnerMemory);
    const latestLine = input.testMe
      ? `Learner clicked "Test me" (already demonstrated cruxes: [${[...doneSet].join(",")}]): ${input.reply.trim() || "Pose one consequential, source-grounded task on the next untested crux."}`
      : `Learner latest message:\n${input.reply.trim() || "(see attached sketch)"}`;

    const lines = [
      mem ? `Learner memory:\n${mem}` : "",
      `Briefing shown to learner:\n${input.body}`,
      cruxLines ? `Core non-obvious cruxes (0-indexed, for "Test me" mode):\n${cruxLines}` : "",
      input.activeHabits.length ? `Active thinking moves:\n- ${input.activeHabits.slice(0, 8).join("\n- ")}` : "",
      thread ? `Discussion so far:\n${thread}` : "",
      latestLine,
    ].filter(Boolean);

    const fullUser = lines.join("\n\n");
    const expectedPriorTurns = Math.floor(input.turns.length / 2);

    const userContent: unknown = input.sketchDataUrl
      ? [
          { type: "text", text: fullUser },
          { type: "image_url", image_url: { url: input.sketchDataUrl } },
        ]
      : fullUser;

    let agyTrace: AgyTurnTrace | undefined;
    let ttftProseMs: number | undefined;
    let proseMs: number | undefined;
    let tailJsonMs: number | undefined;
    let workerKind: PerfWorker = this.agyWorker ? (this.acpClient && !this.acpClient.isUnsupported ? "acp" : "agy") : "openrouter";
    this.activeForegroundCalls++;
    try {
      let raw = "";
      if (this.agyWorker) {
        const out = await this.askJsonWithTrace({
          fallbackWorker: this.agyWorker,
          fallbackWorkerName: "agy",
          modelId: this.exploreSlug,
          systemPrompt: sys,
          userPrompt: fullUser,
          deltaPrompt: input.turns.length > 0 ? latestLine : undefined,
          sessionKey: input.sessionKey,
          expectedPriorTurns: input.turns.length > 0 ? expectedPriorTurns : undefined,
          sketchDataUrl: input.sketchDataUrl,
          signal,
          onText,
        });
        raw = out.raw;
        agyTrace = out.trace;
        ttftProseMs = out.ttftProseMs;
        proseMs = out.proseMs;
        tailJsonMs = out.tailJsonMs;
        workerKind = out.worker;
      } else {
        const res = await this.fetchFn(CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          signal,
          body: JSON.stringify({
            model: this.exploreModel,
            reasoning: { effort: this.llmEffort },
            temperature: 0.2,
            max_tokens: 1800,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: sys },
              { role: "user", content: userContent },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        raw = data.choices?.[0]?.message?.content ?? "";
      }
      const parsed = parseJudgeJson<{
        message?: string;
        demonstrated_crux_index?: number | null;
        suggested_units?: {
          text?: string;
          kind?: string;
          observe_only?: boolean;
          check_question?: unknown;
          check_accepts?: unknown;
        }[];
      }>(raw);
      if (parsed && typeof parsed.message === "string" && parsed.message.trim()) {
        const suggested = Array.isArray(parsed.suggested_units)
          ? parsed.suggested_units
              .slice(0, 2)
              .map((u) => validateUnitAtomicity(u, { defaultKind: "result" }))
              .filter((r) => r.valid && r.unit)
              .map((r) => ({
                text: r.unit!.text,
                kind: r.unit!.kind,
                observe_only: r.unit!.observe_only,
              }))
          : [];
        const demoIdx =
          typeof parsed.demonstrated_crux_index === "number" &&
          Number.isInteger(parsed.demonstrated_crux_index) &&
          parsed.demonstrated_crux_index >= 0 &&
          parsed.demonstrated_crux_index < input.cruxes.length
            ? parsed.demonstrated_crux_index
            : null;
        this.emitPerf(
          this.buildPerf(t0, "briefing", this.exploreModel, workerKind, true, {
            trace: agyTrace,
            ttftProseMs,
            proseMs,
            tailJsonMs,
            outputChars: raw.length,
            promptChars: fullUser.length,
          }),
          onPerf,
        );
        return {
          message: parsed.message.trim(),
          suggested_units: suggested,
          ...(demoIdx !== null ? { demonstrated_crux_index: demoIdx } : {}),
        };
      }
      if (raw.trim()) {
        this.emitPerf(
          this.buildPerf(t0, "briefing", this.exploreModel, workerKind, true, {
            trace: agyTrace,
            outputChars: raw.length,
            promptChars: fullUser.length,
          }),
          onPerf,
        );
        return { message: raw.trim(), suggested_units: [] };
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        this.emitPerf(this.buildPerf(t0, "briefing", this.exploreModel, workerKind, false, { trace: agyTrace, aborted: true, error: "aborted" }), onPerf);
        throw err;
      }
      this.emitPerf(
        this.buildPerf(t0, "briefing", this.exploreModel, workerKind, false, {
          trace: agyTrace,
          error: err instanceof Error ? err.message : String(err),
        }),
        onPerf,
      );
    } finally {
      this.activeForegroundCalls = Math.max(0, this.activeForegroundCalls - 1);
    }
    return { message: "Could not reach the coach just now.", suggested_units: [], failed: true };
  }
}

function defaultPrompt(text: string, kind: string, restsOn: string[], depth: Depth, topic?: string | null): string {
  const cue = shortCue(text, topic);
  const tail = cue
    ? `: ${cue}`
    : " (prompt generation unavailable — tap Regenerate or explain the core idea in your own words).";
  if (depth === "rebuild") {
    return restsOn.length
      ? `Rebuild this ${kind} from ${restsOn[0]}${tail}`
      : `Rebuild this ${kind} from first principles${tail}`;
  }
  if (depth === "explain") return `Explain this ${kind}${tail}`;
  if (depth === "use") return `Apply this ${kind}${tail}`;
  return `Recall this ${kind}${tail}`;
}

/**
 * Returns only a non-spoiling label cue (explicit topic or short "Label: ..." prefix).
 * Never echoes the full unit statement, which would spoil short units.
 */
function shortCue(text: string, topic?: string | null): string {
  const cleanTopic = topic?.trim() ?? "";
  if (cleanTopic.length >= 3 && cleanTopic.length <= 64 && cleanTopic.toLowerCase() !== text.trim().toLowerCase()) {
    return cleanTopic;
  }
  const idx = text.indexOf(":");
  if (idx > 3 && idx < 45) return text.slice(0, idx).trim();
  return "";
}
