// Immutable Exercise Contract (ExerciseV2), durable per-criterion AttemptState,
// server-owned turn decision function (`decideAttemptTurn`), and canonical low-noise
// turn packet builder shared across CHECK, CLARIFY, HINT, REVEAL, and POST_REP.
import { randomInt } from "node:crypto";
import { uuidv7, type Depth, type Grade } from "@myelin/core";
import type { RepModality } from "../judge.js";

export type Deliverable =
  | "causal_explanation"
  | "derivation"
  | "application"
  | "short_answer"
  | "code";

export interface ExercisePublicRequest {
  id: string;
  text: string;
  deliverable: Deliverable;
}

export interface ExerciseCriterion {
  id: string;
  requestId: string;
  unitId: string;
  /** Semantic claim or behavior to satisfy (including mathematically equivalent arguments). */
  accepts: string;
}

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

export interface ExerciseFlaw {
  stepId: string;
  correction: string;
}

export interface ExerciseArcMeta {
  arcId: string;
  title: string;
  beatIndex: number;
  beatCount: number;
  sharedSetup: string;
  twist?: string | undefined;
}

export interface ExerciseV2 {
  version: 2;
  id: string;
  depth: Depth;
  modality: RepModality;
  unitIds: string[];
  public: {
    setup: string;
    requests: ExercisePublicRequest[];
    starter: string | null;
    artifact?: ExerciseArtifact | undefined;
    arc?: ExerciseArcMeta | undefined;
  };
  required: ExerciseCriterion[];
  /** Concise step-by-step worked solution generated at prompt birth; private until the attempt closes. */
  referenceSteps?: string[] | undefined;
  /** Private ground-truth flaw target for `spot_flaw`; NEVER sent to client before grading. */
  flaw?: ExerciseFlaw | undefined;
  /** Private canonical short fills for `fill_steps` validation/fast-path; NEVER sent to client before grading. */
  canonicalFills?: string[] | undefined;
}

export type CriterionEvidenceRef =
  | { turnId: string; quote: string }
  | { turnId: string; attachmentId: string; observation: string };

export type CriterionSupport = "none" | "nudge" | "step" | "solution";

export type CriterionOrigin = "observed" | "equivalent_proof" | "legacy";

export interface CriterionState {
  id: string;
  status: "open" | "met" | "contradicted";
  evidence: CriterionEvidenceRef[];
  support: CriterionSupport;
  probesWithoutProgress: number;
  /** Provenance of a `met` judgment: only direct `"observed"` evidence can credit synthesis companions. */
  origin?: CriterionOrigin | undefined;
}

export type AttemptPhase =
  | "active"
  | "demonstrated"
  | "assisted_completion"
  | "revealed"
  | "unscored";

export interface AttemptLastQuestion {
  turnId: string;
  criterionId: string;
  text: string;
}

export interface AttemptState {
  exerciseId: string;
  revision: number;
  phase: AttemptPhase;
  criteria: CriterionState[];
  lastQuestion: AttemptLastQuestion | null;
  /** Durable count of graded `ask_one` follow-up questions issued in this attempt (clarifications excluded). */
  probesIssued?: number;
}

export interface TurnCriterionObservation {
  criterion_id: string;
  judgment: "met" | "contradicted" | "open";
  quote?: string | undefined;
  observation?: string | undefined;
  /** True when the learner gave a valid alternative proof/counterexample that legitimately settles the public request. */
  equivalent_proof?: boolean | undefined;
}

export type CoachDirective =
  | { kind: "confirm" }
  | {
      kind: "ask_one";
      criterionId: string;
      accepts: string;
      requestText: string;
      probeNumber: number;
    }
  | {
      kind: "teach_then_close";
      criterionId: string;
      accepts: string;
      reason: "probe_limit" | "reveal";
    }
  | { kind: "settle_unscored"; reason: string }
  | { kind: "clarify_keep_open"; helpLevel: CriterionSupport };

export interface ServerTurnDecision {
  nextState: AttemptState;
  directive: CoachDirective;
  closed: boolean;
  demonstrated: boolean;
  unscored: boolean;
  derivedGrade: Grade | null;
  supportLevel: CriterionSupport;
  quality: "fluent" | "solid" | "hesitant" | null;
  effectiveHints: number;
  /** True when at least one criterion was affirmatively met via verified `equivalent_proof` on this turn. */
  hasEquivalentProof?: boolean;
}

const VALID_DELIVERABLES: ReadonlySet<string> = new Set<Deliverable>([
  "causal_explanation",
  "derivation",
  "application",
  "short_answer",
  "code",
]);

const SUPPORT_RANK: Record<CriterionSupport, number> = {
  none: 0,
  nudge: 1,
  step: 2,
  solution: 3,
};

export function maxSupport(a: CriterionSupport, b: CriterionSupport): CriterionSupport {
  return SUPPORT_RANK[a] >= SUPPORT_RANK[b] ? a : b;
}

/**
 * Picks the target deliverable from unit content, kind, scheduled depth, and modality
 * BEFORE applying variation/register cues, so `depth: rebuild` never silently demands
 * a full symbolic derivation for a conceptual dependency unit.
 */
export function chooseDeliverable(args: {
  unitText: string;
  unitKind: string;
  depth: Depth;
  modality: RepModality;
}): Deliverable {
  const kind = args.unitKind.trim().toLowerCase();
  const text = args.unitText;
  const looksCode =
    /\b(torch\.|np\.|einsum|def\s|lambda\b|tensor\.|nn\.|python|pytorch|numpy|code|kernel|triton|cuda|implement|snippet|function|broadcasting\s+a\s+tensor)\b/i.test(
      text,
    ) || /`[^`]+`/.test(text);
  const looksExplicitFormula =
    /\b(derive|derivation|formula|closed[- ]form|update\s+rule|recurrence|identity|equation|vjp|jacobian|gradient\s+expression)\b/i.test(
      text,
    ) || /\\frac|\\sum|=/.test(text);

  if ((args.modality === "faded_skeleton" || args.modality === "fill_steps" || args.modality === "fix_bug" || args.modality === "spot_flaw") && looksCode) {
    return "code";
  }
  if (args.modality === "fill_steps") {
    return "short_answer";
  }
  if (args.modality === "spot_flaw") {
    return "causal_explanation";
  }
  if (args.modality === "contrast") {
    return "causal_explanation";
  }
  if (kind === "definition" || kind === "fact") {
    return args.depth === "use" ? "application" : "short_answer";
  }
  if (args.depth === "explain") {
    return "causal_explanation";
  }
  if (args.depth === "use") {
    return looksCode ? "code" : "application";
  }
  if (args.depth === "rebuild") {
    if (looksCode && !looksExplicitFormula) return "code";
    if (looksExplicitFormula && kind !== "concept") return "derivation";
    return "causal_explanation";
  }
  // recall
  if (looksCode && kind === "move") return "code";
  return "short_answer";
}

/** Renders the concise, learner-facing prompt from an ExerciseV2's public section. */
export function renderExercisePrompt(ex: ExerciseV2): string {
  const setup = (ex.public.setup || ex.public.arc?.twist || "").trim();
  const reqs = ex.public.requests.map((r) => r.text.trim()).filter(Boolean);
  if (reqs.length === 0) return setup;
  if (!setup) {
    return reqs.length === 1 ? reqs[0]! : reqs.join(" ");
  }
  if (reqs.length === 1) {
    const r = reqs[0]!;
    if (setup.includes(r)) return setup;
    const sep = /[.?!:]$/.test(setup) ? " " : ". ";
    return `${setup}${sep}${r}`;
  }
  // Max 2 requests (synthesis only): join cleanly without exam-rubric clutter.
  const sep = /[.?!:]$/.test(setup) ? " " : ". ";
  return `${setup}${sep}${reqs.join(" ")}`;
}

/** Produces a concise text summary of required criteria for legacy logging/display surfaces. */
export function summarizeExerciseCrux(ex: ExerciseV2): string {
  return ex.required
    .map((c) => c.accepts.trim())
    .filter(Boolean)
    .join(" AND ");
}

/**
 * Returns companion unit IDs (`uid !== primaryUnitId`) whose mapped criteria on `ex`
 * were independently demonstrated (`status === "met"`, non-empty evidence, and no
 * `"step"`/`"solution"` assistance). Never credits a companion without explicit criteria.
 */
export function demonstratedCompanionUnitIds(
  ex: ExerciseV2,
  primaryUnitId: string,
  state: AttemptState | null | undefined,
): string[] {
  if (!state) return [];
  const stateByCrit = new Map(state.criteria.map((c) => [c.id, c]));
  const companionIds = ex.unitIds.filter((id) => id && id !== primaryUnitId);
  const credited: string[] = [];
  for (const cid of companionIds) {
    const mapped = ex.required.filter((c) => c.unitId === cid);
    if (mapped.length === 0) continue;
    const allDemonstrated = mapped.every((c) => {
      const st = stateByCrit.get(c.id);
      return Boolean(
        st &&
          st.status === "met" &&
          st.origin === "observed" &&
          st.evidence.length > 0 &&
          st.support !== "step" &&
          st.support !== "solution",
      );
    });
    if (allDemonstrated) credited.push(cid);
  }
  return credited;
}

const VALID_MODALITIES = new Set<string>([
  "direct",
  "fix_bug",
  "faded_skeleton",
  "fill_steps",
  "spot_flaw",
  "contrast",
  "synthesis",
  "mcq",
]);
const VALID_DEPTHS = new Set<string>(["recall", "rebuild", "explain", "use"]);

export interface VisibleTextMetrics {
  words: number;
  chars: number;
  mathTokens: number;
  hasDisplayMath: boolean;
}

const STRUCTURAL_TEX_CMD_RE =
  /\\(?:left|right|bigl|bigr|Bigl|Bigr|big|Big|mathrm|mathbf|mathbb|mathcal|text|operatorname|displaystyle|limits|nolimits|quad|qquad|,|;|!)\b/g;

/**
 * Measures human-readable text length and math complexity fairly across prose + KaTeX:
 * - Prose outside `$...$` and inside `\text{...}` counts at full word/char weight.
 * - Structural LaTeX commands (`\left`, `\mathrm`, `{`, `}`, `^`, `_`) are ignored.
 * - Content math macros (`\frac`, `\sum`, `\sigma`, etc.) count as 2 visible chars / 0.5 words and 1 mathToken.
 */
export function measureVisibleText(input: string): VisibleTextMetrics {
  const s = (input ?? "").trim();
  if (!s) return { words: 0, chars: 0, mathTokens: 0, hasDisplayMath: false };
  const hasDisplayMath = /(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$/.test(s);

  let words = 0;
  let chars = 0;
  let mathTokens = 0;

  const mathSpanRe = /(?<!\\)(\$\$?)([\s\S]*?)(?<!\\)\1/g;
  let last = 0;
  let match: RegExpExecArray | null;
  const countProse = (prose: string) => {
    const clean = prose.replace(/`([^`]*)`/g, "$1").replace(/\s+/g, " ").trim();
    if (!clean) return;
    chars += clean.length;
    words += clean.split(/\s+/).filter(Boolean).length;
  };

  while ((match = mathSpanRe.exec(s)) !== null) {
    if (match.index > last) countProse(s.slice(last, match.index));
    const inner = match[2] ?? "";
    // Count prose words inside \text{...}
    const withoutText = inner.replace(/\\text\{([^}]*)\}/g, (_m, txt: string) => {
      countProse(txt);
      return " ";
    });
    const stripped = withoutText.replace(STRUCTURAL_TEX_CMD_RE, " ");
    const cmds = stripped.match(/\\[a-zA-Z]+/g) ?? [];
    mathTokens += cmds.length;
    chars += cmds.length * 2;
    words += cmds.length * 0.5;
    const remainder = stripped
      .replace(/\\[a-zA-Z]+/g, " ")
      .replace(/[{}\^_\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (remainder) {
      const symParts = remainder.split(/\s+/).filter(Boolean);
      const compactLen = remainder.replace(/\s+/g, "").length;
      chars += compactLen;
      mathTokens += Math.ceil(compactLen / 3);
      words += Math.max(0.5, symParts.length * 0.5);
    }
    last = match.index + match[0].length;
  }
  if (last < s.length) countProse(s.slice(last));

  return {
    words: Math.ceil(words),
    chars: Math.ceil(chars),
    mathTokens,
    hasDisplayMath,
  };
}

/** Exact inline-math pattern matching packages/web/src/text.tsx so KaTeX never leaks raw `$`. */
const INLINE_MATH_PAT_GLOBAL = /(?<!\\)\$(?=[^\s$])(?:\\\$|[^$\n])*?(?:\\\$|[^\s$\\])\$(?!\d)/g;

/**
 * Returns true if `text` contains malformed math delimiters, unbalanced `{}` inside math,
 * inner whitespace next to `$` that breaks `INLINE_MATH_PAT`, or (when disallowed) `$$` display math.
 */
export function hasInlineMathRenderIssue(text: string, opts?: { allowDisplayMath?: boolean }): boolean {
  if (!text) return false;
  const allowDisplay = opts?.allowDisplayMath ?? false;
  // Strip inline code spans (`$PATH`, `/^x$/`) before scanning for unescaped `$` math delimiters.
  let working = text.replace(/`[^`\n]+`/g, " ");
  if (allowDisplay) {
    working = working.replace(/(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$/g, (block) => {
      const inner = block.slice(2, -2);
      return hasValidMathSpanSyntax(inner) ? " " : " $BROKEN_BRACE$ ";
    });
  } else if (/(?<!\\)\$\$/.test(working)) {
    return true;
  }
  if (working.includes("$BROKEN_BRACE$")) return true;

  let badMath = false;
  const stripped = working.replace(INLINE_MATH_PAT_GLOBAL, (m) => {
    const inner = m.slice(1, -1);
    if (!hasValidMathSpanSyntax(inner)) badMath = true;
    return " ";
  });
  if (badMath) return true;
  // Any remaining unescaped `$` (not followed by a digit currency amount like $5) means broken math!
  const remaining = stripped.replace(/\\\$/g, "").replace(/\$\d[\d,.]*/g, "");
  return remaining.includes("$");
}

function hasValidMathSpanSyntax(s: string): boolean {
  if (!hasBalancedBraces(s)) return false;
  const trimmed = s.trim();
  if (!trimmed) return false;
  // Reject split `\left` / `\right` delimiters (e.g. `\left( ... ___ ... \right)` split across a blank).
  const leftCount = (trimmed.match(/\\left(?![a-zA-Z])/g) ?? []).length;
  const rightCount = (trimmed.match(/\\right(?![a-zA-Z])/g) ?? []).length;
  if (leftCount !== rightCount) return false;
  // Reject split `\begin{...}` / `\end{...}` environments.
  const beginCount = (trimmed.match(/\\begin\{[^}]+\}/g) ?? []).length;
  const endCount = (trimmed.match(/\\end\{[^}]+\}/g) ?? []).length;
  if (beginCount !== endCount) return false;
  // Reject dangling trailing subscript/superscript or odd trailing backslash that KaTeX fails to parse.
  if (/(?<!\\)[_^]\s*$/.test(trimmed)) return false;
  const trailingSlashes = trimmed.match(/\\+$/)?.[0].length ?? 0;
  if (trailingSlashes % 2 === 1) return false;
  return true;
}

function hasBalancedBraces(s: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

const FILL_BLANK_RE = /(?<!\\)_{3,}/g;
const SYMBOLIC_RELATION_RE = /(=|\\approx|\\propto|\\le|\\ge|\\mapsto|\\to|->|\+|-|\*|\/|\\cdot|\\sum|\\frac)/;
const PROSE_MADLIB_LINE_RE = /^(?:\d+[.)]\s+|[-*]\s+)?[A-Z][a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}/;
const CODE_STARTER_LINE_RE =
  /(\bdef\s+\w|\bclass\s+\w|\breturn\b|\bfor\s+\w+\s+in\b|\bif\s+.*:|\bimport\b|\btorch\.|\bnp\.|\bjax\.|\blambda\b|[a-z_][a-z0-9_]*\s*(?:\[[^\]]*\])?\s*=(?!=)|[a-z_][a-z0-9_]*\s*\([^)]*\))/i;

/**
 * Normalizes a `fill_steps` derivation line so `$lhs = ___$` becomes `$lhs =$ ___`,
 * and trims accidental whitespace adjacent to `$` so `INLINE_MATH_PAT` always renders KaTeX cleanly.
 */
export function normalizeFillStepLine(line: string, style: "code" | "derivation"): string {
  const trimmed = line.replace(/\r/g, "").trimEnd();
  if (style === "code") return trimmed;
  // 1. Split `$... ___ ...$` spans cleanly into `$before$ ___ $after$` (only when `___` sits inside a single `$...$` span).
  // Walk `$` delimiters explicitly so we NEVER match across `___` between two already-closed `$...$` spans!
  let out = "";
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "$" && trimmed[i - 1] !== "\\") {
      // Find matching closing unescaped `$` on the same line
      let close = -1;
      for (let j = i + 1; j < trimmed.length; j++) {
        if (trimmed[j] === "$" && trimmed[j - 1] !== "\\") {
          close = j;
          break;
        }
      }
      if (close > i) {
        const inner = trimmed.slice(i + 1, close);
        if (/(?<!\\)_{3,}/.test(inner)) {
          const parts = inner.split(/(?<!\\)_{3,}/);
          const rebuilt: string[] = [];
          for (let p = 0; p < parts.length; p++) {
            const seg = parts[p]!.trim();
            if (seg) rebuilt.push(`$${seg}$`);
            if (p < parts.length - 1) rebuilt.push("___");
          }
          out += rebuilt.join(" ");
        } else {
          const cleaned = inner.trim();
          out += cleaned ? `$${cleaned}$` : "";
        }
        i = close + 1;
        continue;
      }
    }
    out += trimmed[i]!;
    i++;
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

export function validateFillStepsArtifact(
  raw: unknown,
  rawCanonicalFills?: unknown,
): { ok: true; artifact: Extract<ExerciseArtifact, { kind: "fill_steps" }>; canonicalFills?: string[] } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "fill_steps_missing_artifact" };
  }
  const o = raw as Record<string, unknown>;
  const style = o.style === "code" || o.style === "derivation" ? o.style : null;
  if (!style) return { ok: false, reason: "fill_steps_invalid_style" };
  const rawLines = Array.isArray(o.lines)
    ? o.lines.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    : typeof o.starter === "string"
      ? o.starter.split(/\r?\n/).filter((l) => l.trim().length > 0)
      : [];
  if (rawLines.length < 2 || rawLines.length > 6) {
    return { ok: false, reason: `fill_steps_line_count:${rawLines.length}` };
  }

  const lines = rawLines.map((l) => normalizeFillStepLine(l, style));
  let totalBlanks = 0;
  for (const line of lines) {
    const blanks = line.match(FILL_BLANK_RE)?.length ?? 0;
    totalBlanks += blanks;
    if (style === "code") {
      if (/\$[^$]+\$/.test(line)) return { ok: false, reason: "fill_steps_code_contains_tex" };
      if (!line.trimStart().startsWith("#") && PROSE_MADLIB_LINE_RE.test(line.trim())) {
        return { ok: false, reason: "fill_steps_code_prose_line" };
      }
    } else {
      if (PROSE_MADLIB_LINE_RE.test(line.trim()) && blanks > 0 && !/\$[^$]+\$/.test(line)) {
        return { ok: false, reason: "fill_steps_derivation_prose_madlib" };
      }
      if (blanks > 0 && !SYMBOLIC_RELATION_RE.test(line)) {
        return { ok: false, reason: "fill_steps_blank_line_not_symbolic" };
      }
      // Every non-blank segment around `___` MUST render cleanly in KaTeX without dangling `$` or braces!
      const segments = line.split(FILL_BLANK_RE);
      for (const seg of segments) {
        if (hasInlineMathRenderIssue(seg, { allowDisplayMath: false })) {
          return { ok: false, reason: "fill_steps_broken_katex_segment" };
        }
      }
    }
  }

  if (style === "code") {
    if (totalBlanks < 1 || totalBlanks > 2) {
      return { ok: false, reason: `fill_steps_code_blank_count:${totalBlanks}` };
    }
    if (!CODE_STARTER_LINE_RE.test(lines.join("\n"))) {
      return { ok: false, reason: "fill_steps_not_code" };
    }
  } else {
    // Derivation fill-the-crux starts strictly with 1 crisp hole (complete RHS or clean symbolic fragment).
    if (totalBlanks !== 1) {
      return { ok: false, reason: `fill_steps_derivation_blank_count:${totalBlanks}` };
    }
  }

  const holeIds = Array.from({ length: totalBlanks }, (_, i) => `h${i + 1}`);
  let canonicalFills: string[] | undefined;
  if (Array.isArray(rawCanonicalFills)) {
    const cleaned = rawCanonicalFills
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
    if (cleaned.length === totalBlanks) {
      if (cleaned.some((f) => measureVisibleText(f).chars > 48)) {
        return { ok: false, reason: "fill_steps_canonical_fill_too_long" };
      }
      canonicalFills = cleaned;
    }
  }

  return {
    ok: true,
    artifact: { kind: "fill_steps", style, lines, holeIds },
    ...(canonicalFills ? { canonicalFills } : {}),
  };
}

const FLAW_GIVEAWAY_RE =
  /\b(?:naively|erroneously|mistakenly|incorrectly|wrongly|buggy|flawed|forgetting\s+to|falsely|incorrect\s+step)\b/i;

export function validateFlawedStepsArtifact(
  rawArtifact: unknown,
  rawFlaw: unknown,
): { ok: true; artifact: Extract<ExerciseArtifact, { kind: "flawed_steps" }>; flaw: ExerciseFlaw } | { ok: false; reason: string } {
  if (!rawArtifact || typeof rawArtifact !== "object" || Array.isArray(rawArtifact)) {
    return { ok: false, reason: "spot_flaw_missing_artifact" };
  }
  const a = rawArtifact as Record<string, unknown>;
  const style = a.style === "derivation" || a.style === "code" || a.style === "argument" ? a.style : null;
  if (!style) return { ok: false, reason: "spot_flaw_invalid_style" };
  const rawSteps = Array.isArray(a.steps) ? a.steps : [];
  if (rawSteps.length < 3 || rawSteps.length > 5) {
    return { ok: false, reason: `spot_flaw_step_count:${rawSteps.length}` };
  }

  const steps: FlawedStep[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawSteps.length; i++) {
    const item = rawSteps[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, reason: "spot_flaw_malformed_step" };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 20) : `s${i + 1}`;
    const rawText = typeof rec.text === "string" ? rec.text.trim() : "";
    const text = rawText.replace(/^(?:step\s*\d+[:.)]\s*|\d+[.)]\s+|[-*•]\s+)/i, "").trim();
    if (!text || text.length < 3 || seenIds.has(id)) {
      return { ok: false, reason: "spot_flaw_invalid_step_text_or_id" };
    }
    const metrics = measureVisibleText(text);
    if (metrics.chars > 190 || metrics.hasDisplayMath) {
      return { ok: false, reason: `spot_flaw_step_too_long:${id}` };
    }
    if (style === "code") {
      // Allow Python floor division (`a // b`), while rejecting `#` comments and giveaway `//` comments.
      if (/(?:^|\s)#|\/\/\s*(?:bug|wrong|flaw|error|fix|missing|should\s+be|invalid|note|todo|here|mistake)/i.test(text)) {
        return { ok: false, reason: "spot_flaw_code_contains_comment" };
      }
    } else {
      if (FLAW_GIVEAWAY_RE.test(text)) {
        return { ok: false, reason: "spot_flaw_giveaway_wording" };
      }
      if (hasInlineMathRenderIssue(text, { allowDisplayMath: false })) {
        return { ok: false, reason: "spot_flaw_broken_katex" };
      }
    }
    seenIds.add(id);
    steps.push({ id, text });
  }

  if (!rawFlaw || typeof rawFlaw !== "object" || Array.isArray(rawFlaw)) {
    return { ok: false, reason: "spot_flaw_missing_flaw_target" };
  }
  const f = rawFlaw as Record<string, unknown>;
  const stepId = typeof f.stepId === "string" ? f.stepId.trim() : typeof f.step_id === "string" ? f.step_id.trim() : "";
  const correction = typeof f.correction === "string" ? f.correction.trim() : "";
  if (!stepId || !seenIds.has(stepId)) {
    return { ok: false, reason: "spot_flaw_target_not_in_steps" };
  }
  if (correction.length < 8) {
    return { ok: false, reason: "spot_flaw_missing_correction" };
  }

  // Length-outlier guard: prevent giveaway where the flawed step is vastly longer than valid steps.
  const flawedVisible = measureVisibleText(steps.find((s) => s.id === stepId)!.text).chars;
  const validLengths = steps
    .filter((s) => s.id !== stepId)
    .map((s) => measureVisibleText(s.text).chars)
    .sort((x, y) => x - y);
  const medianValid = validLengths[Math.floor(validLengths.length / 2)] ?? 20;
  if (flawedVisible > Math.max(55, medianValid * 2.2)) {
    return { ok: false, reason: "spot_flaw_target_length_outlier" };
  }

  return {
    ok: true,
    artifact: { kind: "flawed_steps", style, steps },
    flaw: { stepId, correction: correction.slice(0, 420) },
  };
}

/**
 * Detects clearly double-barreled requests that stack two independent question demands into one
 * single-criterion card (e.g. "Why does X peak at A, and what regulatory element does A represent?").
 * Strips LaTeX `$...$` and inline code `` `...` `` first so math/code never false-positives, and
 * intentionally allows legitimate single questions containing "and" (e.g. comparisons or formulas).
 */
export function hasCompoundQuestionDemand(text: string): boolean {
  const plain = text
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+\$/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const qMarks = (plain.match(/\?/g) ?? []).length;
  if (qMarks > 1) return true;
  if (/,\s+and\s+(?:what|why|how|which|where|when)\b/i.test(plain)) return true;
  if (/;\s*(?:and\s+)?(?:what|why|how|which|where|when)\b/i.test(plain)) return true;
  if (/,\s+and\s+(?:explain|identify|justify|derive|name|state|describe|prove|show)\s+(?:why|how|what|which|all|the)\b/i.test(plain)) {
    return true;
  }
  return false;
}

export interface UnitAtomicityInput {
  text?: unknown;
  kind?: unknown;
  observe_only?: unknown;
  told?: unknown;
  rests_on?: unknown;
  check_question?: unknown;
  check_accepts?: unknown;
}

export interface ValidatedAtomicUnit {
  text: string;
  kind: string;
  observe_only: boolean;
  told: boolean;
  rests_on?: string[] | undefined;
}

export interface UnitAtomicityResult {
  valid: boolean;
  unit?: ValidatedAtomicUnit | undefined;
  needsRewrite: boolean;
  reasons: string[];
}

/**
 * Validates the shape, prerequisite links, and atomicity signals of a candidate unit at birth.
 * Length/list/compound-check flags set `needsRewrite: true` so the generator can run a 1-shot
 * tightening rewrite rather than hard-rejecting legitimate formulas or contrasts.
 */
export function validateUnitAtomicity(
  raw: UnitAtomicityInput | null | undefined,
  opts?: { validPrereqIds?: ReadonlySet<string>; defaultKind?: string },
): UnitAtomicityResult {
  if (!raw || typeof raw.text !== "string") {
    return { valid: false, needsRewrite: false, reasons: ["missing text"] };
  }
  const text = raw.text.trim();
  if (text.length <= 4) {
    return { valid: false, needsRewrite: false, reasons: ["text too short"] };
  }

  const observe_only = Boolean(raw.observe_only);
  const defaultKind = opts?.defaultKind ?? "move";
  const kind =
    typeof raw.kind === "string" && raw.kind.trim()
      ? raw.kind.trim()
      : observe_only
        ? "thinking move"
        : defaultKind;
  const told = Boolean(raw.told);

  let rests_on: string[] | undefined;
  if (!observe_only && Array.isArray(raw.rests_on)) {
    const seen = new Set<string>();
    const filtered: string[] = [];
    for (const entry of raw.rests_on) {
      if (typeof entry !== "string") continue;
      const id = entry.trim();
      if (!id || seen.has(id)) continue;
      if (opts?.validPrereqIds && !opts.validPrereqIds.has(id)) continue;
      seen.add(id);
      filtered.push(id);
      if (filtered.length >= 3) break;
    }
    if (filtered.length > 0) rests_on = filtered;
  }

  const reasons: string[] = [];
  if (text.length > 260) {
    reasons.push(`text exceeds 260 chars (${text.length})`);
  }
  if (/^\s*(?:[-*•]|\d+[.)])\s+/m.test(text)) {
    reasons.push("text contains bullet/list items");
  }
  if (typeof raw.check_question === "string" && raw.check_question.trim() && hasCompoundQuestionDemand(raw.check_question)) {
    reasons.push("check_question asks multiple things");
  }
  if (typeof raw.check_accepts === "string" && /\s+AND\s+/.test(raw.check_accepts)) {
    reasons.push("check_accepts joins multiple criteria with AND");
  }

  return {
    valid: true,
    unit: {
      text,
      kind,
      observe_only,
      told,
      ...(rests_on ? { rests_on } : {}),
    },
    needsRewrite: reasons.length > 0,
    reasons,
  };
}

/**
 * Maximum request/criterion counts allowed by contract policy:
 * - Synthesis (multi-unit): up to 2 requests, 3 criteria
 * - Explicit derivation deliverable: 1 request, up to 2 criteria
 * - Ordinary single-unit cards (recall/explain/use/conceptual rebuild/code): 1 request, 1 criterion
 */
export function exerciseCardinalityLimits(opts: {
  isSynthesis: boolean;
  deliverable: Deliverable;
}): { maxRequests: number; maxCriteria: number } {
  if (opts.isSynthesis) return { maxRequests: 2, maxCriteria: 3 };
  if (opts.deliverable === "derivation") return { maxRequests: 1, maxCriteria: 2 };
  return { maxRequests: 1, maxCriteria: 1 };
}

/**
 * Validates and normalizes model-generated ExerciseV2 JSON.
 * Rejects (returns null) instead of silently truncating whenever:
 * - requests exceed maxRequests or criteria exceed maxCriteria
 * - any request/criterion is malformed or points at an unknown requestId
 * - a single-criterion card stacks two independent question demands or joins two criteria with " AND "
 */
function sanitizeReferenceSteps(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item
      .trim()
      .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
      .trim();
    if (cleaned.length < 3) continue;
    out.push(cleaned.length > 360 ? `${cleaned.slice(0, 357).trimEnd()}…` : cleaned);
    if (out.length >= 5) break;
  }
  return out.length > 0 ? out : undefined;
}

export interface ValidateExerciseV2Options {
  id?: string;
  depth: Depth;
  modality: RepModality;
  primaryUnitId: string;
  bundledUnitIds?: string[];
  defaultDeliverable: Deliverable;
  starterOverride?: string | null;
  /** Enforce depth-tiered visible word budgets on newly generated exercises (disabled for legacy hydration). */
  enforceBudgets?: boolean;
  /** Arc continuation beat metadata (enforces empty `setup` and concise `twist`). */
  arcMeta?: ExerciseArcMeta | undefined;
}

export type ExerciseV2ValidationResult =
  | { ok: true; exercise: ExerciseV2 }
  | { ok: false; reason: string };

export function validateExerciseV2Detailed(
  raw: unknown,
  opts: ValidateExerciseV2Options,
): ExerciseV2ValidationResult {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "invalid_json_object" };
  const obj = raw as Record<string, unknown>;
  const pub = (obj.public && typeof obj.public === "object" ? obj.public : obj) as Record<string, unknown>;
  const rawSetup = typeof pub.setup === "string" ? pub.setup.trim() : "";
  const setup = opts.arcMeta ? "" : rawSetup;

  const isSynthesis = opts.modality === "synthesis" || (opts.bundledUnitIds?.length ?? 0) > 0;
  const rawRequests = Array.isArray(pub.requests) ? pub.requests : [];
  const primaryDeliverable =
    rawRequests.length > 0 &&
    rawRequests[0] &&
    typeof rawRequests[0] === "object" &&
    typeof (rawRequests[0] as Record<string, unknown>).deliverable === "string" &&
    VALID_DELIVERABLES.has(String((rawRequests[0] as Record<string, unknown>).deliverable).trim())
      ? (String((rawRequests[0] as Record<string, unknown>).deliverable).trim() as Deliverable)
      : opts.defaultDeliverable;
  const { maxRequests, maxCriteria } = exerciseCardinalityLimits({
    isSynthesis,
    deliverable: opts.defaultDeliverable === "derivation" ? "derivation" : primaryDeliverable,
  });

  if (rawRequests.length > maxRequests) return { ok: false, reason: `too_many_requests:${rawRequests.length}>${maxRequests}` };

  const requests: ExercisePublicRequest[] = [];
  const seenReqIds = new Set<string>();
  for (const item of rawRequests) {
    if (!item || typeof item !== "object") return { ok: false, reason: "malformed_request" };
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim().slice(0, 40) : "";
    const text = typeof r.text === "string" ? r.text.trim() : "";
    const deliv =
      typeof r.deliverable === "string" && VALID_DELIVERABLES.has(r.deliverable.trim())
        ? (r.deliverable.trim() as Deliverable)
        : opts.defaultDeliverable;
    if (!id || text.length < 4 || seenReqIds.has(id)) return { ok: false, reason: "invalid_request_text_or_id" };
    seenReqIds.add(id);
    requests.push({ id, text, deliverable: deliv });
  }

  // Fallback if model returned legacy `prompt` alongside `required`
  if (requests.length === 0 && typeof obj.prompt === "string" && obj.prompt.trim().length > 6) {
    requests.push({
      id: "main",
      text: obj.prompt.trim(),
      deliverable: opts.defaultDeliverable,
    });
    seenReqIds.add("main");
  }
  if (requests.length === 0) return { ok: false, reason: "missing_requests" };

  const validUnitIds = [opts.primaryUnitId, ...(opts.bundledUnitIds ?? [])];
  const validUnitSet = new Set(validUnitIds);

  const rawRequired = Array.isArray(obj.required) ? obj.required : [];
  if (rawRequired.length === 0 || rawRequired.length > maxCriteria) {
    return { ok: false, reason: `invalid_criteria_count:${rawRequired.length}/${maxCriteria}` };
  }

  const required: ExerciseCriterion[] = [];
  const seenCritIds = new Set<string>();
  for (const item of rawRequired) {
    if (!item || typeof item !== "object") return { ok: false, reason: "malformed_criterion" };
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id.trim().slice(0, 48) : "";
    const reqId = typeof c.requestId === "string" ? c.requestId.trim() : requests[0]!.id;
    const accepts = typeof c.accepts === "string" ? c.accepts.trim() : "";
    const rawUnitId = typeof c.unitId === "string" ? c.unitId.trim() : opts.primaryUnitId;
    if (!id || accepts.length < 5 || seenCritIds.has(id)) return { ok: false, reason: "invalid_criterion_text_or_id" };
    if (!seenReqIds.has(reqId)) return { ok: false, reason: `unknown_request_ref:${reqId}` };
    seenCritIds.add(id);
    required.push({
      id,
      requestId: reqId,
      unitId: validUnitSet.has(rawUnitId) ? rawUnitId : opts.primaryUnitId,
      accepts,
    });
  }

  if (required.length === 0) return { ok: false, reason: "missing_criteria" };

  // For synthesis exercises with bundled companion units, every target (primary + each companion)
  // must own at least one explicit checkable criterion so companion credit is never unverified.
  if (opts.bundledUnitIds && opts.bundledUnitIds.length > 0) {
    const coveredUnits = new Set(required.map((c) => c.unitId));
    for (const uid of validUnitIds) {
      if (!coveredUnits.has(uid)) return { ok: false, reason: `missing_bundled_unit_criterion:${uid}` };
    }
  }

  if (maxCriteria === 1) {
    if (requests.some((r) => hasCompoundQuestionDemand(r.text))) {
      return { ok: false, reason: "compound_question_demand" };
    }
    if (required.some((c) => /\sAND\s/.test(c.accepts))) {
      return { ok: false, reason: "compound_criterion_and" };
    }
  }

  const rendered = setup ? `${setup} ${requests.map((r) => r.text).join(" ")}` : requests.map((r) => r.text).join(" ");
  if (rendered.trim().length < 8) return { ok: false, reason: "prompt_too_short" };

  // Depth-tiered whole-prompt visible word budgets (setup + request together so bloat can't hide in requests[0].text).
  if (opts.enforceBudgets) {
    const setupWords = measureVisibleText(setup).words;
    const combinedWords = measureVisibleText(rendered).words;
    if (opts.arcMeta) {
      const twistWords = measureVisibleText(opts.arcMeta.twist ?? "").words;
      if (twistWords > 22) return { ok: false, reason: `arc_twist_too_long:${twistWords}w` };
      if (twistWords + measureVisibleText(requests.map((r) => r.text).join(" ")).words > 55) {
        return { ok: false, reason: "arc_beat_prompt_too_long" };
      }
    } else {
      const maxSetup = opts.depth === "recall" ? 24 : opts.depth === "explain" ? 48 : 68;
      const maxCombined = opts.depth === "recall" ? 50 : opts.depth === "explain" ? 80 : 108;
      if (setupWords > maxSetup) {
        return { ok: false, reason: `setup_too_long:${setupWords}w>${maxSetup}w` };
      }
      if (combinedWords > maxCombined) {
        return { ok: false, reason: `prompt_too_long:${combinedWords}w>${maxCombined}w` };
      }
    }
  }

  // Validate structured interactive artifacts strictly when modality requires one.
  let artifact: ExerciseArtifact | undefined;
  let flaw: ExerciseFlaw | undefined;
  let canonicalFills: string[] | undefined;

  if (opts.modality === "fill_steps") {
    const rawArt = pub.artifact ?? obj.artifact;
    const res = validateFillStepsArtifact(rawArt, obj.canonical_fills ?? obj.canonicalFills);
    if (!res.ok) return { ok: false, reason: res.reason };
    artifact = res.artifact;
    canonicalFills = res.canonicalFills;
  } else if (opts.modality === "spot_flaw") {
    const rawArt = pub.artifact ?? obj.artifact;
    const rawFlaw = obj.flaw;
    const res = validateFlawedStepsArtifact(rawArt, rawFlaw);
    if (!res.ok) return { ok: false, reason: res.reason };
    artifact = res.artifact;
    flaw = res.flaw;
  }

  const starter =
    artifact?.kind === "fill_steps"
      ? artifact.lines.join("\n")
      : opts.starterOverride !== undefined
        ? opts.starterOverride
        : typeof pub.starter === "string" && pub.starter.trim().length >= 6
          ? pub.starter.trim()
          : null;
  const referenceSteps = sanitizeReferenceSteps(obj.reference_steps ?? obj.referenceSteps);

  return {
    ok: true,
    exercise: {
      version: 2,
      id: opts.id ?? uuidv7(),
      depth: opts.depth,
      modality: opts.modality,
      unitIds: validUnitIds,
      public: {
        setup,
        requests,
        starter,
        ...(artifact ? { artifact } : {}),
        ...(opts.arcMeta ? { arc: opts.arcMeta } : {}),
      },
      required,
      ...(referenceSteps ? { referenceSteps } : {}),
      ...(flaw ? { flaw } : {}),
      ...(canonicalFills ? { canonicalFills } : {}),
    },
  };
}

export function validateExerciseV2(
  raw: unknown,
  opts: ValidateExerciseV2Options,
): ExerciseV2 | null {
  const res = validateExerciseV2Detailed(raw, opts);
  return res.ok ? res.exercise : null;
}

function parseStoredArcMeta(raw: unknown): ExerciseArcMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const arcId = typeof o.arcId === "string" ? o.arcId.trim() : "";
  const title = typeof o.title === "string" ? o.title.trim() : "";
  const sharedSetup = typeof o.sharedSetup === "string" ? o.sharedSetup.trim() : "";
  const beatIndex = typeof o.beatIndex === "number" && Number.isInteger(o.beatIndex) && o.beatIndex >= 0 ? o.beatIndex : -1;
  const beatCount = typeof o.beatCount === "number" && Number.isInteger(o.beatCount) && o.beatCount >= 2 ? o.beatCount : -1;
  const twist = typeof o.twist === "string" && o.twist.trim() ? o.twist.trim() : undefined;
  if (!arcId || !title || !sharedSetup || beatIndex < 0 || beatCount < 2 || beatIndex >= beatCount) return undefined;
  return { arcId, title, beatIndex, beatCount, sharedSetup, ...(twist ? { twist } : {}) };
}

/**
 * Validates and restores a previously persisted ExerciseV2 object (e.g. from prompts.json or SQLite),
 * preserving its exact ID, requests, deliverables, starter, artifact, arc metadata, flaw, and required criteria.
 */
export function parseStoredExerciseV2(raw: unknown): ExerciseV2 | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 2) return null;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const depth = typeof obj.depth === "string" && VALID_DEPTHS.has(obj.depth) ? (obj.depth as Depth) : null;
  const modality =
    typeof obj.modality === "string" && VALID_MODALITIES.has(obj.modality) ? (obj.modality as RepModality) : null;
  const unitIds = Array.isArray(obj.unitIds)
    ? obj.unitIds.filter((u): u is string => typeof u === "string" && u.trim().length > 0).map((u) => u.trim())
    : [];
  if (!id || !depth || !modality || unitIds.length === 0) return null;
  const pub = obj.public;
  if (!pub || typeof pub !== "object") return null;
  const pubRec = pub as Record<string, unknown>;
  const setup = typeof pubRec.setup === "string" ? pubRec.setup.trim() : "";
  const starter =
    typeof pubRec.starter === "string" && pubRec.starter.trim().length > 0 ? pubRec.starter.trim() : null;
  const rawRequests = Array.isArray(pubRec.requests) ? pubRec.requests : [];
  if (rawRequests.length === 0) return null;
  const requests: ExercisePublicRequest[] = [];
  const seenReqIds = new Set<string>();
  for (const item of rawRequests) {
    if (!item || typeof item !== "object") return null;
    const r = item as Record<string, unknown>;
    const rId = typeof r.id === "string" ? r.id.trim() : "";
    const text = typeof r.text === "string" ? r.text.trim() : "";
    const deliv =
      typeof r.deliverable === "string" && VALID_DELIVERABLES.has(r.deliverable.trim())
        ? (r.deliverable.trim() as Deliverable)
        : null;
    if (!rId || text.length < 4 || !deliv || seenReqIds.has(rId)) return null;
    seenReqIds.add(rId);
    requests.push({ id: rId, text, deliverable: deliv });
  }
  const rawRequired = Array.isArray(obj.required) ? obj.required : [];
  if (rawRequired.length === 0) return null;
  const required: ExerciseCriterion[] = [];
  const seenCritIds = new Set<string>();
  for (const item of rawRequired) {
    if (!item || typeof item !== "object") return null;
    const c = item as Record<string, unknown>;
    const cId = typeof c.id === "string" ? c.id.trim() : "";
    const reqId = typeof c.requestId === "string" ? c.requestId.trim() : "";
    const unitId = typeof c.unitId === "string" ? c.unitId.trim() : "";
    const accepts = typeof c.accepts === "string" ? c.accepts.trim() : "";
    if (!cId || !reqId || !unitId || accepts.length < 5 || seenCritIds.has(cId) || !seenReqIds.has(reqId)) return null;
    seenCritIds.add(cId);
    required.push({ id: cId, requestId: reqId, unitId, accepts });
  }
  const referenceSteps = sanitizeReferenceSteps(obj.referenceSteps ?? obj.reference_steps);
  const arc = parseStoredArcMeta(pubRec.arc);

  let artifact: ExerciseArtifact | undefined;
  let flaw: ExerciseFlaw | undefined;
  let canonicalFills: string[] | undefined;

  if (pubRec.artifact && typeof pubRec.artifact === "object" && !Array.isArray(pubRec.artifact)) {
    const aKind = (pubRec.artifact as Record<string, unknown>).kind;
    if (aKind === "fill_steps") {
      const res = validateFillStepsArtifact(pubRec.artifact, obj.canonicalFills ?? obj.canonical_fills);
      if (res.ok) {
        artifact = res.artifact;
        canonicalFills = res.canonicalFills;
      }
    } else if (aKind === "flawed_steps") {
      const res = validateFlawedStepsArtifact(pubRec.artifact, obj.flaw);
      if (res.ok) {
        artifact = res.artifact;
        flaw = res.flaw;
      }
    }
  }
  if ((modality === "fill_steps" || modality === "spot_flaw") && !artifact) {
    return null;
  }

  return {
    version: 2,
    id,
    depth,
    modality,
    unitIds,
    public: {
      setup,
      requests,
      starter: artifact?.kind === "fill_steps" ? artifact.lines.join("\n") : starter,
      ...(artifact ? { artifact } : {}),
      ...(arc ? { arc } : {}),
    },
    required,
    ...(referenceSteps ? { referenceSteps } : {}),
    ...(flaw ? { flaw } : {}),
    ...(canonicalFills ? { canonicalFills } : {}),
  };
}

/**
 * Wraps a legacy `{ prompt, expected_crux, starter }` exercise snapshot into an immutable
 * single-criterion ExerciseV2 so legacy active attempts and fallback prompts run through
 * the exact same server decision engine.
 */
export function synthesizeLegacyExerciseV2(args: {
  id?: string;
  unitId: string;
  unitText: string;
  unitKind: string;
  depth: Depth;
  modality: RepModality;
  prompt: string;
  expectedCrux?: string | null;
  starter?: string | null;
  bundledUnitIds?: string[];
}): ExerciseV2 {
  const deliverable = chooseDeliverable({
    unitText: args.unitText,
    unitKind: args.unitKind,
    depth: args.depth,
    modality: args.modality,
  });
  const accepts =
    (args.expectedCrux ?? "").trim() ||
    `Demonstrate the core mechanism or claim asked by the prompt (${args.unitText.trim().slice(0, 220)}), accepting valid equivalent formulations.`;
  return {
    version: 2,
    id: args.id ?? `legacy:${args.unitId}:${args.depth}`,
    depth: args.depth,
    modality: args.modality,
    unitIds: [args.unitId, ...(args.bundledUnitIds ?? [])],
    public: {
      setup: "",
      requests: [{ id: "main", text: args.prompt.trim(), deliverable }],
      starter: args.starter ?? null,
    },
    required: [
      {
        id: "crux",
        requestId: "main",
        unitId: args.unitId,
        accepts,
      },
    ],
  };
}

/** Initializes durable per-criterion AttemptState for a new attempt on `exercise`. */
export function initAttemptState(exercise: ExerciseV2, revision = 0): AttemptState {
  return {
    exerciseId: exercise.id,
    revision,
    phase: "active",
    criteria: exercise.required.map((c) => ({
      id: c.id,
      status: "open",
      evidence: [],
      support: "none",
      probesWithoutProgress: 0,
    })),
    lastQuestion: null,
    probesIssued: 0,
  };
}

/** Ensures an existing AttemptState aligns with `exercise` (handles legacy hydration cleanly). */
export function normalizeAttemptState(
  existing: AttemptState | null | undefined,
  exercise: ExerciseV2,
  revision = 0,
): AttemptState {
  if (!existing || existing.exerciseId !== exercise.id || !Array.isArray(existing.criteria)) {
    return initAttemptState(exercise, revision);
  }
  const byId = new Map(existing.criteria.map((c) => [c.id, c]));
  const criteria: CriterionState[] = exercise.required.map((req) => {
    const prev = byId.get(req.id);
    if (!prev) {
      return {
        id: req.id,
        status: "open",
        evidence: [],
        support: "none",
        probesWithoutProgress: 0,
      };
    }
    return {
      id: req.id,
      status: prev.status,
      evidence: Array.isArray(prev.evidence) ? [...prev.evidence] : [],
      support: prev.support ?? "none",
      probesWithoutProgress: Math.max(0, prev.probesWithoutProgress ?? 0),
      ...(prev.origin ? { origin: prev.origin } : {}),
    };
  });
  return {
    exerciseId: exercise.id,
    revision: Math.max(revision, existing.revision ?? 0),
    phase: existing.phase ?? "active",
    criteria,
    lastQuestion: existing.lastQuestion ? { ...existing.lastQuestion } : null,
    probesIssued: Math.max(0, existing.probesIssued ?? 0),
  };
}

function inferIndependentGrade(
  quality: "fluent" | "solid" | "hesitant" | null,
  latencyMs: number | null | undefined,
  learnerText: string,
): Grade {
  if (quality === "hesitant") return "hard";
  if (quality === "fluent") {
    if (latencyMs !== null && latencyMs !== undefined && latencyMs > 45_000) return "good";
    return "easy";
  }
  if (quality === "solid") {
    if (latencyMs !== null && latencyMs !== undefined && latencyMs > 45_000) return "hard";
    return "good";
  }
  // quality unspecified
  if (latencyMs !== null && latencyMs !== undefined && latencyMs <= 12_000 && learnerText.trim().length >= 20) {
    return "easy";
  }
  if (latencyMs !== null && latencyMs !== undefined && latencyMs > 45_000) return "hard";
  return "good";
}

/**
 * Derives the scheduling grade strictly from durable per-criterion independent vs assisted
 * performance (never from blunt raw turn count).
 */
export function deriveSchedulingGrade(args: {
  phase: AttemptPhase;
  criteria: CriterionState[];
  quality: "fluent" | "solid" | "hesitant" | null;
  latencyMs?: number | null | undefined;
  learnerText?: string | undefined;
  clientHints?: number | undefined;
}): { grade: Grade | null; effectiveHints: number } {
  if (args.phase === "active" || args.phase === "unscored") {
    return { grade: null, effectiveHints: 0 };
  }
  if (args.phase === "revealed") {
    return { grade: "again", effectiveHints: Math.max(2, args.clientHints ?? 1) };
  }

  const total = Math.max(1, args.criteria.length);
  const independentCount = args.criteria.filter((c) => c.status === "met" && c.support === "none").length;
  const anySolution = args.criteria.some((c) => c.support === "solution");
  const anyNotMet = args.criteria.some((c) => c.status !== "met");
  const stepCount = args.criteria.filter((c) => c.support === "step").length;
  const nudgeCount = args.criteria.filter((c) => c.support === "nudge").length;
  const effectiveHints = Math.max(
    args.clientHints ?? 0,
    anySolution ? 2 : stepCount > 0 ? 1 + (stepCount === total ? 1 : 0) : nudgeCount > 0 ? 1 : 0,
  );

  if (anySolution || anyNotMet) {
    return { grade: "again", effectiveHints: Math.max(2, effectiveHints) };
  }
  if (independentCount === total && (args.clientHints ?? 0) === 0) {
    return {
      grade: inferIndependentGrade(args.quality, args.latencyMs, args.learnerText ?? ""),
      effectiveHints: 0,
    };
  }
  // If every single criterion required a substantive step or heavy hints, schedule as again;
  // if the learner got at least part independently or recovered with a nudge/single step, schedule as hard.
  if (stepCount === total && independentCount === 0) {
    return { grade: "again", effectiveHints: Math.max(2, effectiveHints) };
  }
  return { grade: "hard", effectiveHints: Math.max(1, effectiveHints) };
}

export type LearnerSpeechAct = "attempt" | "clarification_question" | "give_up";

export interface DecideTurnInput {
  mode: "CHECK" | "CLARIFY" | "HINT" | "REVEAL";
  exercise: ExerciseV2;
  prevState: AttemptState;
  turnId: string;
  learnerText: string;
  /** Optional learner speech-act classification (routes setup questions / give-ups cleanly even on Cmd+Enter). */
  speechAct?: LearnerSpeechAct | undefined;
  observations?: TurnCriterionObservation[] | undefined;
  ambiguousRequest?: string | undefined;
  /** Optional explicit help level for CLARIFY / HINT or legacy compatibility. */
  helpGiven?: CriterionSupport | undefined;
  /** Optional legacy closed/demonstrated fallback when observations are omitted. */
  legacyClosed?: boolean | undefined;
  legacyDemonstrated?: boolean | undefined;
  quality?: "fluent" | "solid" | "hesitant" | null | undefined;
  latencyMs?: number | null | undefined;
  clientHints?: number | undefined;
  /** Max follow-up probes without progress before teaching & closing (default 1 for recall/explain/contrast, 2 for rebuild/use). */
  maxProbesPerCriterion?: number | undefined;
  /** When true (e.g. structured fill_steps/spot_flaw with learner-only evidenceText), every `met` observation must carry a verified learner quote or sketch observation. */
  requireEvidenceRef?: boolean | undefined;
}

export function maxProbesForExercise(exercise: Pick<ExerciseV2, "depth" | "modality">): number {
  return exercise.depth === "recall" || exercise.depth === "explain" || exercise.modality === "contrast" ? 1 : 2;
}

/**
 * Single server-owned decision function shared across MCP tool assessment, JSON fallback,
 * CLARIFY, HINT, and REVEAL.
 *
 * The model interprets what the learner said (`observations` or `ambiguousRequest`).
 * The server decides which criteria remain, whether another question is warranted,
 * what directive the coach must follow, and what grade reaches the scheduler.
 */
export function decideAttemptTurn(input: DecideTurnInput): ServerTurnDecision {
  const defaultMaxProbes = maxProbesForExercise(input.exercise);
  const maxProbes = Math.max(1, input.maxProbesPerCriterion ?? defaultMaxProbes);
  const reqById = new Map(input.exercise.public.requests.map((r) => [r.id, r]));
  const critDefById = new Map(input.exercise.required.map((c) => [c.id, c]));

  const nextCriteria: CriterionState[] = input.prevState.criteria.map((c) => ({
    ...c,
    evidence: [...c.evidence],
  }));
  const critStateById = new Map(nextCriteria.map((c) => [c.id, c]));

  // 1. Ambiguous / broken card -> settle unscored with zero learner penalty.
  if (input.ambiguousRequest && input.ambiguousRequest.trim().length > 0 && input.mode === "CHECK") {
    const reason = input.ambiguousRequest.trim();
    const nextState: AttemptState = {
      exerciseId: input.exercise.id,
      revision: input.prevState.revision + 1,
      phase: "unscored",
      criteria: nextCriteria,
      lastQuestion: null,
    };
    return {
      nextState,
      directive: { kind: "settle_unscored", reason },
      closed: true,
      demonstrated: false,
      unscored: true,
      derivedGrade: null,
      supportLevel: "none",
      quality: null,
      effectiveHints: 0,
    };
  }

  // 2. REVEAL mode OR explicit give-up ("idk", "show me") -> mark remaining criteria solution-assisted and close immediately.
  if (input.mode === "REVEAL" || (input.mode === "CHECK" && input.speechAct === "give_up")) {
    const firstUnmet =
      nextCriteria.find((c) => c.status !== "met") ?? nextCriteria[0]!;
    for (const c of nextCriteria) {
      if (c.status !== "met") {
        c.support = "solution";
      }
    }
    const def = critDefById.get(firstUnmet.id) ?? input.exercise.required[0]!;
    const nextState: AttemptState = {
      exerciseId: input.exercise.id,
      revision: input.prevState.revision + 1,
      phase: "revealed",
      criteria: nextCriteria,
      lastQuestion: null,
      probesIssued: Math.max(0, input.prevState.probesIssued ?? 0),
    };
    return {
      nextState,
      directive: {
        kind: "teach_then_close",
        criterionId: def.id,
        accepts: def.accepts,
        reason: "reveal",
      },
      closed: true,
      demonstrated: false,
      unscored: false,
      derivedGrade: "again",
      supportLevel: "solution",
      quality: null,
      effectiveHints: Math.max(2, input.clientHints ?? 1),
    };
  }

  // 3. CLARIFY / HINT mode OR setup/clarification question submitted via Cmd+Enter -> keep open, zero probe increment.
  if (
    input.mode === "CLARIFY" ||
    input.mode === "HINT" ||
    (input.mode === "CHECK" && input.speechAct === "clarification_question")
  ) {
    const helpLevel: CriterionSupport =
      input.helpGiven ?? (input.mode === "HINT" ? "nudge" : "none");
    if (helpLevel !== "none") {
      const targetId =
        input.prevState.lastQuestion?.criterionId ??
        nextCriteria.find((c) => c.status !== "met")?.id;
      const target = targetId ? critStateById.get(targetId) : undefined;
      if (target && target.status !== "met") {
        target.support = maxSupport(target.support, helpLevel);
      }
    }
    const nextState: AttemptState = {
      exerciseId: input.exercise.id,
      revision: input.prevState.revision + 1,
      phase: "active",
      criteria: nextCriteria,
      lastQuestion: input.prevState.lastQuestion,
      probesIssued: Math.max(0, input.prevState.probesIssued ?? 0),
    };
    return {
      nextState,
      directive: { kind: "clarify_keep_open", helpLevel },
      closed: false,
      demonstrated: false,
      unscored: false,
      derivedGrade: null,
      supportLevel: helpLevel,
      quality: null,
      effectiveHints: helpLevel === "solution" ? 2 : helpLevel === "none" ? 0 : 1,
    };
  }

  // 4. CHECK mode -> merge criterion observations (or legacy fallback) onto durable state.
  const observations = input.observations ?? [];
  const newlyMetIds = new Set<string>();
  let hasEquivalentProof = false;

  if (observations.length > 0) {
    const learnerSource = input.learnerText.trim();
    for (const obs of observations) {
      const state = critStateById.get(obs.criterion_id);
      const def = critDefById.get(obs.criterion_id);
      if (!state || !def) continue;

      const rawQuote = obs.quote?.trim() ?? "";
      const quoteValid = rawQuote.length > 0 && learnerSource.length > 0 && isVerbatimQuote(rawQuote, learnerSource);
      const verifiedQuote = quoteValid ? clipVerbatimExcerpt(rawQuote, 240) : null;
      const obsNote = obs.observation?.trim() ? obs.observation.trim().slice(0, 240) : null;
      const ref: CriterionEvidenceRef | null = verifiedQuote
        ? { turnId: input.turnId, quote: verifiedQuote }
        : obsNote
          ? { turnId: input.turnId, attachmentId: "sketch", observation: obsNote }
          : null;

      if (obs.judgment === "met") {
        // Never award `met` from an unverified/nonverbatim quote (e.g. quoting printed scaffolding or server notes),
        // nor without a verified evidence ref when `requireEvidenceRef` is enforced.
        const rejectedQuote = rawQuote.length > 0 && !quoteValid;
        if ((rejectedQuote && !obsNote) || (input.requireEvidenceRef && !ref)) {
          continue;
        }
        if (state.status !== "met") newlyMetIds.add(state.id);
        state.status = "met";
        // Only mark `"observed"` when this affirmative judgment supplied a verified evidence ref
        // (prevents a dropped/nonverbatim quote from upgrading a previously propagated primary quote).
        if (ref) {
          state.origin = "observed";
          state.evidence.push(ref);
          if (obs.equivalent_proof) hasEquivalentProof = true;
        }

        // Equivalent proof (e.g., valid counterexample L = sum x_hat_j = 0) settles sibling
        // criteria tied to the same public request without forcing unasked rubric steps.
        // Propagated criteria carry `origin: "equivalent_proof"` so cross-unit synthesis
        // companions never earn credit without an affirmative companion-specific observation.
        if (obs.equivalent_proof) {
          for (const siblingDef of input.exercise.required) {
            if (siblingDef.requestId !== def.requestId || siblingDef.id === def.id) continue;
            const sib = critStateById.get(siblingDef.id);
            if (sib && sib.status !== "met") {
              newlyMetIds.add(sib.id);
              sib.status = "met";
              sib.origin = "equivalent_proof";
              if (ref) sib.evidence.push(ref);
            }
          }
        }
      } else if (obs.judgment === "contradicted") {
        // Never erase previously met criteria unless explicitly contradicted; record contradiction.
        if (state.status !== "met") {
          state.status = "contradicted";
          if (ref) state.evidence.push(ref);
        }
      }
      // "open" leaves existing status intact (never demotes an already-met criterion).
    }
  } else if (input.legacyDemonstrated && !input.requireEvidenceRef) {
    // Legacy compatibility: mark all remaining criteria as met with `origin: "legacy"` (never earns companion credit).
    for (const c of nextCriteria) {
      if (c.status !== "met") {
        newlyMetIds.add(c.id);
        c.status = "met";
        c.origin = "legacy";
        if (input.learnerText.trim()) {
          c.evidence.push({ turnId: input.turnId, quote: input.learnerText.trim().slice(0, 180) });
        }
      }
    }
  }

  // Criterion-local probe accounting: ONLY increment `probesWithoutProgress` on the criterion
  // that was actually targeted by `prevState.lastQuestion` if it did NOT become `met` on this turn.
  const prevProbedId = input.prevState.lastQuestion?.criterionId ?? null;
  if (prevProbedId && !newlyMetIds.has(prevProbedId)) {
    const probed = critStateById.get(prevProbedId);
    if (probed && probed.status !== "met") {
      probed.probesWithoutProgress += 1;
    }
  }

  // Check if all required criteria are now met!
  const remaining = nextCriteria.filter((c) => c.status !== "met");
  if (remaining.length === 0) {
    const allIndependent = nextCriteria.every((c) => c.support === "none") && (input.clientHints ?? 0) === 0;
    const phase: AttemptPhase = allIndependent ? "demonstrated" : "assisted_completion";
    const quality = input.quality ?? "solid";
    const { grade, effectiveHints } = deriveSchedulingGrade({
      phase,
      criteria: nextCriteria,
      quality,
      latencyMs: input.latencyMs,
      learnerText: input.learnerText,
      clientHints: input.clientHints,
    });
    const nextState: AttemptState = {
      exerciseId: input.exercise.id,
      revision: input.prevState.revision + 1,
      phase,
      criteria: nextCriteria,
      lastQuestion: null,
      probesIssued: Math.max(0, input.prevState.probesIssued ?? 0),
    };
    return {
      nextState,
      directive: { kind: "confirm" },
      closed: true,
      demonstrated: true,
      unscored: false,
      derivedGrade: grade,
      supportLevel: "none",
      quality,
      effectiveHints,
      ...(hasEquivalentProof ? { hasEquivalentProof: true } : {}),
    };
  }

  // Pick ONE criterion to address next:
  // 1) Stay on the previously probed criterion if it's still unmet (criterion-local focus)
  // 2) Otherwise prefer a contradicted criterion over an untouched open criterion
  // 3) Otherwise first open criterion in contract order.
  const target =
    (prevProbedId ? remaining.find((c) => c.id === prevProbedId) : undefined) ??
    remaining.find((c) => c.status === "contradicted") ??
    remaining[0]!;
  const targetDef = critDefById.get(target.id)!;
  const targetReq = reqById.get(targetDef.requestId) ?? input.exercise.public.requests[0]!;

  // Convergence guard: cap total `ask_one` follow-up questions issued across the attempt
  // (1 follow-up max on recall/explain/contrast; 2 global max on rebuild/use/synthesis).
  // Clarifications do not increment `probesIssued`, so they remain free.
  const prevProbesIssued = Math.max(0, input.prevState.probesIssued ?? 0);
  const totalProbesWithoutProgress = nextCriteria.reduce((sum, c) => sum + c.probesWithoutProgress, 0);
  if (
    prevProbesIssued >= maxProbes ||
    target.probesWithoutProgress >= maxProbes ||
    totalProbesWithoutProgress >= maxProbes ||
    (input.legacyClosed && !input.legacyDemonstrated)
  ) {
    target.support = "solution";
    const nextState: AttemptState = {
      exerciseId: input.exercise.id,
      revision: input.prevState.revision + 1,
      phase: "revealed",
      criteria: nextCriteria,
      lastQuestion: null,
      probesIssued: prevProbesIssued,
    };
    return {
      nextState,
      directive: {
        kind: "teach_then_close",
        criterionId: target.id,
        accepts: targetDef.accepts,
        reason: "probe_limit",
      },
      closed: true,
      demonstrated: false,
      unscored: false,
      derivedGrade: "again",
      supportLevel: "solution",
      quality: null,
      effectiveHints: Math.max(2, input.clientHints ?? 1),
    };
  }

  // Server-derived support escalation on the targeted criterion:
  // - First probe on an untouched open criterion -> "nudge"
  // - Contradiction or second probe on the same criterion -> "step"
  const probeNumber = target.probesWithoutProgress + 1;
  const assignedSupport: CriterionSupport =
    target.status === "contradicted" || probeNumber >= 2 ? "step" : "nudge";
  target.support = maxSupport(target.support, assignedSupport);

  const nextState: AttemptState = {
    exerciseId: input.exercise.id,
    revision: input.prevState.revision + 1,
    phase: "active",
    criteria: nextCriteria,
    // `lastQuestion` is stamped with the actual coach message once prose completes; placeholder preserves criterionId.
    lastQuestion: {
      turnId: input.turnId,
      criterionId: target.id,
      text: "",
    },
    probesIssued: prevProbesIssued + 1,
  };

  return {
    nextState,
    directive: {
      kind: "ask_one",
      criterionId: target.id,
      accepts: targetDef.accepts,
      requestText: targetReq.text,
      probeNumber,
    },
    closed: false,
    demonstrated: false,
    unscored: false,
    derivedGrade: null,
    supportLevel: assignedSupport,
    quality: null,
    effectiveHints: probeNumber,
  };
}

/**
 * Parses `learner.md` into heading-keyed sections (preserving full section text without mid-sentence truncation).
 */
export function parseLearnerMemorySections(learnerMemory: string | null | undefined): Record<string, string> {
  const raw = (learnerMemory ?? "").trim();
  if (!raw) return {};
  const sections: Record<string, string> = {};
  let currentHeading = "_preamble";
  const buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) sections[currentHeading] = text;
    buf.length = 0;
  };
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      flush();
      currentHeading = m[1]!.toLowerCase();
    } else {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * Extracts ONLY `## Notation & Explanation Style` (untruncated!) from `learner.md` for hot drill turns,
 * avoiding raw character slicing and keeping biographical arcs / habit watchouts out of the grading context.
 */
export function compactNotationPreferences(learnerMemory: string | null | undefined): string {
  const raw = (learnerMemory ?? "").trim();
  if (!raw) return "";
  const sections = parseLearnerMemorySections(raw);
  const styleKey = Object.keys(sections).find((k) => k.includes("notation") || k.includes("style"));
  if (styleKey && sections[styleKey]) {
    return `## Notation & Explanation Style\n${sections[styleKey]!}`;
  }
  // Fallback for unstructured custom learner notes (no `## ` headings): keep a generous untruncated cap.
  if (Object.keys(sections).length === 1 && sections._preamble) {
    return raw.length > 600 ? `${raw.slice(0, 600).trimEnd()}…` : raw;
  }
  return "";
}

/**
 * Extracts `## Background & Active Arcs` + `## Notation & Explanation Style` for prompt generation,
 * intentionally omitting `## Cross-Cutting Habits` so habit watchouts never bloat prompt rubrics.
 */
export function promptGenerationLearnerContext(learnerMemory: string | null | undefined): string {
  const raw = (learnerMemory ?? "").trim();
  if (!raw) return "";
  const sections = parseLearnerMemorySections(raw);
  const parts: string[] = [];
  const bgKey = Object.keys(sections).find(
    (k) => k.includes("background") || k.includes("baseline") || k.includes("horizon") || k.includes("arc"),
  );
  if (bgKey && sections[bgKey]) parts.push(`## Baseline & Background\n${sections[bgKey]!}`);
  const styleKey = Object.keys(sections).find((k) => k.includes("notation") || k.includes("style"));
  if (styleKey && sections[styleKey]) parts.push(`## Notation & Explanation Style\n${sections[styleKey]!}`);
  if (parts.length > 0) return parts.join("\n\n");
  if (Object.keys(sections).length === 1 && sections._preamble) {
    return raw.length > 800 ? `${raw.slice(0, 800).trimEnd()}…` : raw;
  }
  return "";
}

export interface CanonicalTurnPacket {
  /** Stable contract prefix sent on Turn 1 / cold start (omitted on warm ACP delta). */
  stablePrefix: string;
  /** Compact current-state + latest-input delta sent on EVERY turn (both warm and cold). */
  turnDelta: string;
  /** Full prompt for Turn 1 / cold start / stateless OpenRouter calls. */
  fullPrompt: string;
}

/**
 * Single canonical turn packet builder shared by CHECK, CLARIFY, HINT, REVEAL, and POST_REP.
 * Keeps the hot context strictly focused on the immutable exercise contract, current per-criterion
 * state, `lastQuestion`, and latest learner input. Broader history (sitting, origin, neighbors)
 * is retrieved on demand via Myelin MCP read tools.
 */
export function buildCanonicalTurnPacket(args: {
  exercise: ExerciseV2;
  attemptState: AttemptState;
  mode: "CHECK" | "CLARIFY" | "HINT" | "REVEAL" | "POST_REP";
  unitId: string;
  unitText: string;
  unitKind: string;
  firstContact?: boolean | undefined;
  learnerInput: string;
  revisedAttempt?: boolean | undefined;
  learnerMemory?: string | null | undefined;
  activeHabits?: { id: string; text: string }[] | undefined;
  /** Durable prior turns for cold-start pronoun/context resolution (capped to recent window). */
  recentTurns?: { user: string; coach: string; kind?: "clarify" | "starter" }[] | undefined;
  /** Optional post-rep settled grade & post-turns when mode === "POST_REP". */
  settledGrade?: string | null | undefined;
  /** Optional client-side micro-check results completed since the last turn (Explore / Post-Rep). */
  checkResults?: readonly ExploreCheckResult[] | undefined;
}): CanonicalTurnPacket {
  const prefixParts: string[] = [];

  const pref = compactNotationPreferences(args.learnerMemory);
  const habits = (args.activeHabits ?? []).slice(0, 5);
  if (pref || habits.length > 0) {
    const lines: string[] = [];
    if (pref) lines.push(`Defaults (adapt when context calls for it):\n${pref}`);
    if (habits.length > 0) {
      lines.push(
        `Observed habits (reference only when evidenced in this turn): ${habits.map((h) => `[habit:${h.id}] ${h.text}`).join("; ")}`,
      );
    }
    prefixParts.push(`<learner_preferences>\n${lines.join("\n")}\n</learner_preferences>`);
  }

  const reqLines = args.exercise.public.requests.map(
    (r) => `  <request id="${r.id}" deliverable="${r.deliverable}">${r.text}</request>`,
  );
  const critLines = args.exercise.required.map(
    (c) => `  <criterion id="${c.id}" request="${c.requestId}" unit="${c.unitId}">${c.accepts}</criterion>`,
  );
  const arcBlock = args.exercise.public.arc
    ? [
        `  <arc_context title="${args.exercise.public.arc.title.replace(/"/g, "'")}" beat="${args.exercise.public.arc.beatIndex + 1}/${args.exercise.public.arc.beatCount}">`,
        `    <shared_setup>${args.exercise.public.arc.sharedSetup}</shared_setup>`,
        args.exercise.public.arc.twist ? `    <beat_twist>${args.exercise.public.arc.twist}</beat_twist>` : "",
        `  </arc_context>`,
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const artifactBlock =
    args.exercise.public.artifact?.kind === "flawed_steps"
      ? [
          `  <flawed_steps style="${args.exercise.public.artifact.style}">`,
          ...args.exercise.public.artifact.steps.map((s, idx) => `    <step id="${s.id}" number="${idx + 1}">${s.text}</step>`),
          `  </flawed_steps>`,
        ].join("\n")
      : args.exercise.public.artifact?.kind === "fill_steps"
        ? `  <fill_steps style="${args.exercise.public.artifact.style}" holes="${args.exercise.public.artifact.holeIds.join(",")}">\n\`\`\`\n${args.exercise.public.artifact.lines.join("\n").slice(0, 800)}\n\`\`\`\n  </fill_steps>`
        : "";
  const flawPrivateBlock = args.exercise.flaw
    ? `  <private_flaw hidden_from_learner="true" step_id="${args.exercise.flaw.stepId}">${args.exercise.flaw.correction}</private_flaw>`
    : "";
  const contractLines = [
    `<exercise_contract id="${args.exercise.id}" unit_id="${args.unitId}" unit_kind="${args.unitKind}" depth="${args.exercise.depth}" modality="${args.exercise.modality}" first_contact="${args.firstContact ? "yes" : "no"}">`,
    arcBlock,
    args.exercise.public.setup ? `  <setup>${args.exercise.public.setup}</setup>` : "",
    ...reqLines,
    artifactBlock ||
      (args.exercise.public.starter
        ? `  <starter>\n\`\`\`\n${args.exercise.public.starter.slice(0, 800)}\n\`\`\`\n  </starter>`
        : ""),
    `  <private_criteria hidden_from_learner="true">`,
    ...critLines,
    `  </private_criteria>`,
    flawPrivateBlock,
    `</exercise_contract>`,
  ].filter(Boolean);
  prefixParts.push(contractLines.join("\n"));

  const stablePrefix = prefixParts.join("\n\n");

  const maxProbes = maxProbesForExercise(args.exercise);
  const probesRemaining = Math.max(0, maxProbes - (args.attemptState.probesIssued ?? 0));
  const critStateLines = args.attemptState.criteria.map((c) => {
    const lastEv = c.evidence.at(-1);
    const evStr = lastEv
      ? "quote" in lastEv
        ? ` evidence="${lastEv.quote.replace(/"/g, "'").slice(0, 140)}"`
        : ` observation="${lastEv.observation.replace(/"/g, "'").slice(0, 140)}"`
      : "";
    return `  <criterion_state id="${c.id}" status="${c.status}" support="${c.support}" probes="${c.probesWithoutProgress}/${maxProbes}"${evStr} />`;
  });

  const attrs = [
    `revision="${args.attemptState.revision}"`,
    `mode="${args.mode}"`,
    `phase="${args.attemptState.phase}"`,
    args.attemptState.phase === "active" ? `probes_remaining="${probesRemaining}"` : "",
    args.revisedAttempt ? `revised="true"` : "",
    args.settledGrade ? `settled_grade="${args.settledGrade}"` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const checkResultsBlock = formatCheckResultsXml(args.checkResults);
  const deltaLines = [
    `<attempt_state ${attrs}>`,
    ...critStateLines,
    args.attemptState.lastQuestion?.text
      ? `  <last_question criterion="${args.attemptState.lastQuestion.criterionId}">${args.attemptState.lastQuestion.text}</last_question>`
      : "",
    checkResultsBlock ? checkResultsBlock.split("\n").map((l) => `  ${l}`).join("\n") : "",
    `  <learner_input>${args.learnerInput}</learner_input>`,
    `</attempt_state>`,
  ].filter(Boolean);
  const turnDelta = deltaLines.join("\n");

  // On cold start, include recent committed exchanges (up to 6) so pronouns ("they", "it")
  // and multi-turn context never drop even if the ACP session was evicted.
  const turns = (args.recentTurns ?? []).slice(-6);
  const recentBlock =
    turns.length > 0
      ? `<recent_exchange>\n${turns
          .map((t) => {
            const tag = t.kind === "clarify" ? " (clarify)" : "";
            const parts: string[] = [];
            if (t.user.trim()) parts.push(`Learner${tag}: ${t.user.trim()}`);
            if (t.coach.trim()) parts.push(`Coach: ${t.coach.trim()}`);
            return parts.join("\n");
          })
          .filter(Boolean)
          .join("\n")}\n</recent_exchange>`
      : "";

  const fullPrompt = [stablePrefix, recentBlock, turnDelta].filter(Boolean).join("\n\n");
  return { stablePrefix, turnDelta, fullPrompt };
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

/** Clips a verified verbatim excerpt cleanly at a word boundary without rejecting longer quotes. */
export function clipVerbatimExcerpt(text: string, maxLen = 240): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace >= 40 ? slice.slice(0, lastSpace) : slice).trimEnd();
}

export interface ValidatedSinglePassAnnotation {
  quote: string;
  note: string;
  kind: "slip" | "question" | "move";
}

export interface SinglePassCoachDraftInput {
  mode: "CHECK" | "CLARIFY" | "HINT";
  exercise: ExerciseV2;
  prevState: AttemptState;
  turnId: string;
  learnerText: string;
  /** Optional learner-only text (e.g., filled blank entries without printed scaffolding) for verbatim quote checks. */
  evidenceText?: string | undefined;
  payload: Record<string, unknown> | null | undefined;
  latencyMs?: number | null | undefined;
  clientHints?: number | undefined;
}

export type SinglePassValidationResult =
  | {
      ok: false;
      reason: string;
    }
  | {
      ok: true;
      decision: ServerTurnDecision;
      annotations: ValidatedSinglePassAnnotation[];
      draftMessage: string;
      draftAligned: boolean;
      mismatchReasons: string[];
      droppedQuotes: number;
      droppedAnnotations: number;
    };

const VALID_SPEECH_ACTS = new Set<LearnerSpeechAct>(["attempt", "clarification_question", "give_up"]);
const VALID_SUPPORT_LEVELS = new Set<CriterionSupport>(["none", "nudge", "step", "solution"]);
const VALID_QUALITIES = new Set<"fluent" | "solid" | "hesitant">(["fluent", "solid", "hesitant"]);
const VALID_JUDGMENTS = new Set<"met" | "contradicted" | "open">(["met", "contradicted", "open"]);
const VALID_ANNOTATION_KINDS = new Set<"slip" | "question" | "move">(["slip", "question", "move"]);

/**
 * Pure server-side validator for single-pass coach turns:
 * 1. Validates criterion IDs, observations, verbatim quotes, and optional annotations.
 * 2. Computes the authoritative server-owned `ServerTurnDecision` via `decideAttemptTurn`.
 * 3. Checks whether the model's buffered draft `message` aligns with the authoritative directive
 *    so aligned turns ship in 1 pass and disagreements trigger 1 bounded warm-session rewrite.
 */
export function validateSinglePassCoachDraft(input: SinglePassCoachDraftInput): SinglePassValidationResult {
  const payload = input.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "invalid_payload" };
  }

  let speechAct: LearnerSpeechAct | undefined;
  if (payload.speech_act !== undefined && payload.speech_act !== null && payload.speech_act !== "") {
    if (typeof payload.speech_act !== "string" || !VALID_SPEECH_ACTS.has(payload.speech_act as LearnerSpeechAct)) {
      return { ok: false, reason: "invalid_speech_act" };
    }
    speechAct = payload.speech_act as LearnerSpeechAct;
  }

  let helpGiven: CriterionSupport | undefined;
  if (payload.help_given !== undefined && payload.help_given !== null && payload.help_given !== "") {
    if (typeof payload.help_given !== "string" || !VALID_SUPPORT_LEVELS.has(payload.help_given as CriterionSupport)) {
      return { ok: false, reason: "invalid_help_given" };
    }
    helpGiven = payload.help_given as CriterionSupport;
  }

  let quality: "fluent" | "solid" | "hesitant" | null = null;
  if (payload.quality !== undefined && payload.quality !== null && payload.quality !== "") {
    if (typeof payload.quality !== "string" || !VALID_QUALITIES.has(payload.quality as "fluent" | "solid" | "hesitant")) {
      return { ok: false, reason: "invalid_quality" };
    }
    quality = payload.quality as "fluent" | "solid" | "hesitant";
  }

  const ambiguousRequest =
    typeof payload.ambiguous_request === "string" && payload.ambiguous_request.trim().length > 0
      ? payload.ambiguous_request.trim().slice(0, 600)
      : undefined;

  const validCritIds = new Set(input.exercise.required.map((c) => c.id));
  const observations: TurnCriterionObservation[] = [];
  let droppedQuotes = 0;

  if (payload.observations !== undefined && payload.observations !== null) {
    if (!Array.isArray(payload.observations)) {
      return { ok: false, reason: "invalid_observations_type" };
    }
    for (const rawObs of payload.observations) {
      if (!rawObs || typeof rawObs !== "object" || Array.isArray(rawObs)) {
        return { ok: false, reason: "invalid_observation_entry" };
      }
      const o = rawObs as Record<string, unknown>;
      const cid = typeof o.criterion_id === "string" ? o.criterion_id.trim() : "";
      if (!cid || !validCritIds.has(cid)) {
        return { ok: false, reason: `unknown_criterion_id:${cid || "empty"}` };
      }
      const judgment = typeof o.judgment === "string" ? o.judgment.trim() : "";
      if (!VALID_JUDGMENTS.has(judgment as "met" | "contradicted" | "open")) {
        return { ok: false, reason: `invalid_judgment:${judgment || "empty"}` };
      }
      let verifiedQuote: string | undefined;
      let quoteRejected = false;
      const hasExplicitEvidenceSource = input.evidenceText !== undefined;
      const quoteSource = hasExplicitEvidenceSource ? input.evidenceText! : input.learnerText;
      if (typeof o.quote === "string" && o.quote.trim().length > 0) {
        if (quoteSource.trim().length > 0 && isVerbatimQuote(o.quote, quoteSource)) {
          verifiedQuote = clipVerbatimExcerpt(o.quote, 240);
        } else {
          droppedQuotes++;
          quoteRejected = true;
        }
      }
      const observationText =
        typeof o.observation === "string" && o.observation.trim().length > 0
          ? o.observation.trim().slice(0, 240)
          : undefined;
      // Never allow a rejected/nonverbatim quote (or missing quote under explicit learner-only evidenceText)
      // to silently close a criterion as `met` with zero learner-grounded evidence.
      const effectiveJudgment: "met" | "contradicted" | "open" =
        judgment === "met" && !observationText && (quoteRejected || (hasExplicitEvidenceSource && !verifiedQuote))
          ? "open"
          : (judgment as "met" | "contradicted" | "open");
      observations.push({
        criterion_id: cid,
        judgment: effectiveJudgment,
        ...(verifiedQuote ? { quote: verifiedQuote } : {}),
        ...(observationText ? { observation: observationText } : {}),
        ...(o.equivalent_proof === true && effectiveJudgment === "met" ? { equivalent_proof: true } : {}),
      });
    }
  }

  if (
    input.mode === "CHECK" &&
    observations.length === 0 &&
    !ambiguousRequest &&
    speechAct !== "clarification_question" &&
    speechAct !== "give_up"
  ) {
    return { ok: false, reason: "missing_check_observations" };
  }

  const annotationSource = input.evidenceText !== undefined ? input.evidenceText : input.learnerText;
  const annotations: ValidatedSinglePassAnnotation[] = [];
  let droppedAnnotations = 0;
  if (Array.isArray(payload.annotations)) {
    for (const rawAnn of payload.annotations) {
      if (!rawAnn || typeof rawAnn !== "object" || Array.isArray(rawAnn)) continue;
      const a = rawAnn as Record<string, unknown>;
      const quote = typeof a.quote === "string" ? a.quote.trim() : "";
      const note = typeof a.note === "string" ? a.note.trim() : "";
      const kind = typeof a.kind === "string" ? a.kind.trim() : "";
      if (!quote || !note || !VALID_ANNOTATION_KINDS.has(kind as "slip" | "question" | "move")) continue;
      if (!annotationSource.trim() || !isVerbatimQuote(quote, annotationSource)) {
        droppedAnnotations++;
        continue;
      }
      annotations.push({
        quote: clipVerbatimExcerpt(quote, 240),
        note: note.slice(0, 220),
        kind: kind as "slip" | "question" | "move",
      });
      if (annotations.length >= 2) break;
    }
  }

  const decision = decideAttemptTurn({
    mode: input.mode,
    exercise: input.exercise,
    prevState: input.prevState,
    turnId: input.turnId,
    learnerText: annotationSource,
    requireEvidenceRef: input.evidenceText !== undefined,
    speechAct,
    observations,
    ambiguousRequest,
    helpGiven,
    quality,
    latencyMs: input.latencyMs,
    clientHints: input.clientHints,
  });

  const draftMessage = typeof payload.message === "string" ? payload.message.trim() : "";
  const mismatchReasons: string[] = [];

  if (!draftMessage) {
    mismatchReasons.push("empty_message");
  } else if (draftMessage.startsWith("{") && draftMessage.endsWith("}")) {
    mismatchReasons.push("json_wrapped_message");
  }

  const proposedDirective =
    typeof payload.proposed_directive === "string" ? payload.proposed_directive.trim() : "";
  const actualDirective = decision.directive.kind;
  if (input.mode === "CHECK") {
    if (proposedDirective !== actualDirective) {
      mismatchReasons.push(
        `directive_mismatch:proposed=${proposedDirective || "none"},actual=${actualDirective}`,
      );
    }
  } else if (proposedDirective && proposedDirective !== actualDirective) {
    mismatchReasons.push(`directive_mismatch:proposed=${proposedDirective},actual=${actualDirective}`);
  }

  if (decision.directive.kind === "ask_one" || decision.directive.kind === "teach_then_close") {
    const proposedTarget =
      typeof payload.target_criterion_id === "string" ? payload.target_criterion_id.trim() : "";
    if (proposedTarget && proposedTarget !== decision.directive.criterionId) {
      mismatchReasons.push(
        `target_mismatch:proposed=${proposedTarget},actual=${decision.directive.criterionId}`,
      );
    } else if (!proposedTarget && input.exercise.required.length > 1) {
      mismatchReasons.push(`missing_target_criterion_id:actual=${decision.directive.criterionId}`);
    }
  }

  if (decision.directive.kind === "confirm" && draftMessage) {
    const strippedEnd = draftMessage.replace(/[\s"'`*_)\]]+$/, "");
    if (strippedEnd.endsWith("?")) {
      mismatchReasons.push("confirm_ends_with_question");
    }
  }

  return {
    ok: true,
    decision,
    annotations,
    draftMessage,
    draftAligned: mismatchReasons.length === 0,
    mismatchReasons,
    droppedQuotes,
    droppedAnnotations,
  };
}

export type ExploreCheckDifficulty = "easy" | "medium" | "hard";

export interface ExploreCheckChoice {
  id: string;
  text: string;
  /** Crisp 1-line instant feedback shown on tap explaining why this choice is right or wrong. */
  why: string;
}

export interface ExploreCheck {
  /** Stable per-turn check ID ("c1".."c5"), server-assigned if omitted by the model. */
  id?: string | undefined;
  difficulty?: ExploreCheckDifficulty | undefined;
  prompt: string;
  /** Optional 2-4 choices for instant 0ms client-side prediction feedback; omit for 1-line open check. */
  choices?: ExploreCheckChoice[] | undefined;
  /** Matches one choice `id` when `choices` is present. */
  answer_id?: string | undefined;
}

export interface ExploreBranch {
  title: string;
  detail?: string | undefined;
}

export interface ExploreCheckResult {
  check_id?: string | undefined;
  difficulty?: ExploreCheckDifficulty | undefined;
  prompt: string;
  picked_id?: string | undefined;
  picked_text: string;
  correct?: boolean | undefined;
  answer_text?: string | undefined;
}

const EXPLORE_BANNED_CHOICE_RE = /\b(all|none)\s+of\s+the\s+above\b/i;
const VALID_CHECK_DIFFICULTIES = new Set<ExploreCheckDifficulty>(["easy", "medium", "hard"]);
const DIFFICULTY_ORDER: Record<ExploreCheckDifficulty, number> = { easy: 0, medium: 1, hard: 2 };

function hasBalancedMathDollars(text: string): boolean {
  const unescaped = text.replace(/\\\$/g, "").match(/\$/g)?.length ?? 0;
  return unescaped % 2 === 0;
}

/** Validates an optional inline Exploration / Post-Rep micro-check emitted by the coach. */
export function validateExploreCheck(raw: unknown): ExploreCheck | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const prompt = typeof o.prompt === "string" ? o.prompt.trim() : "";
  if (prompt.length < 6 || prompt.length > 360 || !hasBalancedMathDollars(prompt)) return undefined;

  const rawId = typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 16) : undefined;
  const rawDiff = typeof o.difficulty === "string" ? o.difficulty.trim().toLowerCase() : "";
  const difficulty = VALID_CHECK_DIFFICULTIES.has(rawDiff as ExploreCheckDifficulty)
    ? (rawDiff as ExploreCheckDifficulty)
    : undefined;
  const base: ExploreCheck = {
    ...(rawId ? { id: rawId } : {}),
    ...(difficulty ? { difficulty } : {}),
    prompt,
  };

  if (!Array.isArray(o.choices) || o.choices.length === 0) {
    return base;
  }

  const rawChoices = o.choices.slice(0, 4);
  if (rawChoices.length < 2) return base;

  const choices: ExploreCheckChoice[] = [];
  const ids = new Set<string>();
  const norms = new Set<string>();
  const fallbackWhy = typeof o.feedback === "string" && o.feedback.trim() ? o.feedback.trim().slice(0, 220) : "";

  for (let i = 0; i < rawChoices.length; i++) {
    const item = rawChoices[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) return base;
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim().slice(0, 16) : String.fromCharCode(97 + i);
    const text = typeof c.text === "string" ? c.text.trim() : "";
    if (!text || text.length > 220 || !hasBalancedMathDollars(text) || EXPLORE_BANNED_CHOICE_RE.test(text)) {
      return base;
    }
    const norm = text.toLowerCase().replace(/\s+/g, " ").replace(/[.?!,:;]+$/g, "").trim();
    if (ids.has(id) || !norm || norms.has(norm)) return base;
    ids.add(id);
    norms.add(norm);
    const rawWhy = typeof c.why === "string" && c.why.trim() ? c.why.trim() : "";
    const candidateWhy = (rawWhy || fallbackWhy).slice(0, 240);
    choices.push({
      id,
      text,
      why: hasBalancedMathDollars(candidateWhy) ? candidateWhy : "",
    });
  }

  const answerId = typeof o.answer_id === "string" ? o.answer_id.trim() : "";
  if (!answerId || !ids.has(answerId)) {
    return base;
  }

  // Ensure every choice has non-empty 1-line feedback.
  for (const c of choices) {
    if (!c.why) {
      c.why = c.id === answerId ? "Right." : "Not quite — check the highlighted option.";
    }
  }

  return { ...base, choices, answer_id: answerId };
}

/**
 * Unbiased Fisher–Yates shuffle of an Exploration check's MCQ choices, eliminating LLM
 * position-1 bias at the server boundary and remapping choice IDs cleanly to "a".."d".
 */
export function shuffleExploreCheckChoices(
  check: ExploreCheck,
  randInt: (max: number) => number = randomInt,
): ExploreCheck {
  if (!check.choices || check.choices.length < 2 || !check.answer_id) return check;
  const shuffled = check.choices.map((c) => ({ ...c }));
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  let newAnswerId = check.answer_id;
  const remapped = shuffled.map((c, idx) => {
    const nextId = String.fromCharCode(97 + idx);
    if (c.id === check.answer_id) newAnswerId = nextId;
    return { ...c, id: nextId };
  });
  return { ...check, choices: remapped, answer_id: newAnswerId };
}

/**
 * Validates a switchable deck of 1-5 Exploration / Post-Rep micro-checks (accepting `checks` or legacy `check`).
 * - Open-ended checks (without choices) are kept only as a sole check; dropped from multi-check decks so every tick can settle.
 * - Stable-sorts by difficulty (`easy` -> `medium` -> `hard`), assigns unique IDs `c1`..`c5`, and shuffles each check's choices.
 */
export function validateExploreChecks(rawChecks: unknown, legacyRawCheck?: unknown): ExploreCheck[] {
  const candidates: unknown[] = Array.isArray(rawChecks)
    ? rawChecks.slice(0, 6)
    : legacyRawCheck !== undefined && legacyRawCheck !== null
      ? [legacyRawCheck]
      : [];
  const valid: ExploreCheck[] = [];
  const seenPrompts = new Set<string>();
  for (const item of candidates) {
    const chk = validateExploreCheck(item);
    if (!chk) continue;
    const key = chk.prompt.toLowerCase().replace(/\s+/g, " ");
    if (seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    valid.push(chk);
    if (valid.length >= 5) break;
  }
  if (valid.length === 0) return [];

  // Multi-check decks only contain choice-based MCQs so every tick can settle cleanly.
  const filtered = valid.length >= 2 ? valid.filter((c) => Array.isArray(c.choices) && c.choices.length >= 2) : valid;
  const list = filtered.length > 0 ? filtered : [valid[0]!];

  const sorted = list
    .map((chk, idx) => ({ chk, idx }))
    .sort((a, b) => {
      const da = a.chk.difficulty ? DIFFICULTY_ORDER[a.chk.difficulty] : 1;
      const db = b.chk.difficulty ? DIFFICULTY_ORDER[b.chk.difficulty] : 1;
      return da !== db ? da - db : a.idx - b.idx;
    })
    .map((entry) => entry.chk);

  const usedIds = new Set<string>();
  const assignedIds: (string | null)[] = sorted.map((chk) => {
    if (chk.id && !usedIds.has(chk.id)) {
      usedIds.add(chk.id);
      return chk.id;
    }
    return null;
  });
  let nextFallback = 1;
  return sorted.map((chk, i) => {
    let id = assignedIds[i];
    if (!id) {
      while (usedIds.has(`c${nextFallback}`)) nextFallback += 1;
      id = `c${nextFallback++}`;
      usedIds.add(id);
    }
    return shuffleExploreCheckChoices({ ...chk, id });
  });
}

/** Validates 0-3 parked follow-up branches (`{ title, detail? }` or legacy string). */
export function validateExploreBranches(raw: unknown): ExploreBranch[] {
  if (!Array.isArray(raw)) return [];
  const out: ExploreBranch[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let rawTitle = "";
    let rawDetail = "";
    if (typeof item === "string") {
      rawTitle = item;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      rawTitle = typeof o.title === "string" ? o.title : "";
      rawDetail = typeof o.detail === "string" ? o.detail : "";
    } else {
      continue;
    }
    const title = rawTitle.trim().replace(/^(?:[-•*→]\s*|\d+[.)]\s+)/, "").trim();
    if (title.length < 3 || title.length > 100 || !hasBalancedMathDollars(title)) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cleanDetail = rawDetail.trim().replace(/\s+/g, " ");
    const detail =
      cleanDetail.length >= 8 && cleanDetail.length <= 160 && hasBalancedMathDollars(cleanDetail)
        ? cleanDetail
        : undefined;
    out.push(detail ? { title, detail } : { title });
    if (out.length >= 3) break;
  }
  return out;
}

/** Sanitizes client-submitted inline micro-check results before injecting into LLM context. */
export function sanitizeExploreCheckResults(raw: unknown): ExploreCheckResult[] {
  if (!Array.isArray(raw)) return [];
  const out: ExploreCheckResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const prompt = typeof o.prompt === "string" ? o.prompt.trim().slice(0, 260) : "";
    const pickedText = typeof o.picked_text === "string" ? o.picked_text.trim().slice(0, 220) : "";
    if (!prompt || !pickedText) continue;
    const checkId = typeof o.check_id === "string" && o.check_id.trim() ? o.check_id.trim().slice(0, 16) : undefined;
    const rawDiff = typeof o.difficulty === "string" ? o.difficulty.trim().toLowerCase() : "";
    const difficulty = VALID_CHECK_DIFFICULTIES.has(rawDiff as ExploreCheckDifficulty)
      ? (rawDiff as ExploreCheckDifficulty)
      : undefined;
    const pickedId = typeof o.picked_id === "string" && o.picked_id.trim() ? o.picked_id.trim().slice(0, 16) : undefined;
    const correct = typeof o.correct === "boolean" ? o.correct : undefined;
    const answerText =
      typeof o.answer_text === "string" && o.answer_text.trim() ? o.answer_text.trim().slice(0, 220) : undefined;
    out.push({
      ...(checkId ? { check_id: checkId } : {}),
      ...(difficulty ? { difficulty } : {}),
      prompt,
      picked_text: pickedText,
      ...(pickedId ? { picked_id: pickedId } : {}),
      ...(correct !== undefined ? { correct } : {}),
      ...(answerText ? { answer_text: answerText } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

function escXmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "'").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s+/g, " ").trim();
}

/** Formats recent inline micro-check outcomes into a compact XML block for the coach's next turn. */
export function formatCheckResultsXml(results: readonly ExploreCheckResult[] | undefined): string {
  if (!results || results.length === 0) return "";
  const lines = results.slice(-8).map((r) => {
    const attrs = [
      r.check_id ? `id="${escXmlAttr(r.check_id)}"` : "",
      r.difficulty ? `difficulty="${r.difficulty}"` : "",
      `prompt="${escXmlAttr(r.prompt)}"`,
      `picked="${escXmlAttr(r.picked_text)}"`,
      r.correct !== undefined ? `outcome="${r.correct ? "correct" : "wrong"}"` : "",
      r.correct === false && r.answer_text ? `expected="${escXmlAttr(r.answer_text)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `  <check ${attrs} />`;
  });
  return `<check_results>\n${lines.join("\n")}\n</check_results>`;
}
