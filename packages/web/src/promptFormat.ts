export interface FormattedPrompt {
  /** Calm prose paragraphs presenting premises/givens before the question. */
  setupParagraphs: string[];
  /** The crisp foreground question(s) the learner is asked to answer. */
  question: string;
}

const ABBREV_RE = /(?:^|[\s(])(?:e\.g|i\.e|i\.i\.d|vs|etc|cf|fig|eq|sec|no|approx|dr|prof|mr|ms|st|al)\.$/i;

const QUESTION_START_RE =
  /^(?:Explain|Derive|Compute|Calculate|Show|Prove|Find|State|Compare|Contrast|Identify|Predict|Determine|Write|Fix|Implement|Complete|Give|Sketch|Trace|Evaluate|Verify|Justify|Why|How|What|Which|When|Where|Suppose you|If you)\b/i;

/**
 * Splits prose into sentences without ever splitting inside LaTeX ($...$, $$...$$),
 * inline code (`...`), parentheses, decimals, or common abbreviations (e.g. "i.i.d.").
 */
export function splitSentencesSafe(raw: string): string[] {
  const text = raw.trim();
  if (!text) return [];
  const sentences: string[] = [];
  let start = 0;
  let inInlineMath = false;
  let inDisplayMath = false;
  let inCode = false;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const prev = i > 0 ? text[i - 1]! : "";
    const next = i + 1 < text.length ? text[i + 1]! : "";

    if (ch === "`" && !inInlineMath && !inDisplayMath) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;

    if (ch === "$" && prev !== "\\") {
      if (next === "$") {
        inDisplayMath = !inDisplayMath;
        i++;
      } else if (!inDisplayMath) {
        inInlineMath = !inInlineMath;
      }
      continue;
    }
    if (inInlineMath || inDisplayMath) continue;

    if (ch === "(" || ch === "[") {
      parenDepth++;
      continue;
    }
    if ((ch === ")" || ch === "]") && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === "." || ch === "?" || ch === "!") {
      // Skip decimals like 0.85 or ellipses ...
      if (ch === "." && /\d/.test(prev) && /\d/.test(next)) continue;
      if (ch === "." && (next === "." || prev === ".")) continue;

      // Consume optional closing quote/bracket after punctuation
      let end = i + 1;
      while (end < text.length && /["')\]”]/.test(text[end]!)) end++;

      // Must be followed by whitespace and a plausible sentence starter
      let ws = end;
      while (ws < text.length && /\s/.test(text[ws]!)) ws++;
      if (ws === end || ws >= text.length) continue;

      const candidate = text.slice(start, end).trim();
      if (ch === "." && ABBREV_RE.test(candidate)) continue;

      const starter = text[ws]!;
      if (!/[A-Z0-9$`(\["“\\]/.test(starter)) continue;

      sentences.push(candidate);
      start = ws;
      i = ws - 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

/**
 * Breaks a long multi-sentence setup into calm, scannable 1–2 sentence paragraphs
 * while leaving short setups untouched as a single paragraph.
 */
export function groupSetupParagraphs(rawSetup: string): string[] {
  const trimmed = rawSetup.trim();
  if (!trimmed) return [];

  // Respect explicit paragraph breaks if already present.
  if (/\n\s*\n/.test(trimmed)) {
    return trimmed
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
  }

  const sentences = splitSentencesSafe(trimmed);
  if (sentences.length <= 2 || trimmed.length <= 210) {
    return [trimmed];
  }

  const paragraphs: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;

  for (const s of sentences) {
    const wouldLen = buf.length === 0 ? s.length : bufLen + 1 + s.length;
    if (buf.length > 0 && (buf.length >= 2 || wouldLen > 225)) {
      paragraphs.push(buf.join(" "));
      buf = [s];
      bufLen = s.length;
    } else {
      buf.push(s);
      bufLen = wouldLen;
    }
  }
  if (buf.length > 0) paragraphs.push(buf.join(" "));
  return paragraphs;
}

/**
 * Separates a drill prompt into calm setup paragraphs + foreground question,
 * using structured ExerciseV2 fields (`promptSetup` / `promptRequests`) when present
 * and falling back to safe sentence splitting for long legacy/MCQ prompts.
 */
export function formatStructuredPrompt(
  prompt: string,
  promptSetup?: string | null,
  promptRequests?: readonly string[] | null,
): FormattedPrompt {
  const cleanPrompt = prompt.trim();
  const setup = (promptSetup ?? "").trim();
  const reqs = (promptRequests ?? []).map((r) => r.trim()).filter(Boolean);

  if (setup && reqs.length > 0) {
    const question = reqs.join(" ");
    if (!setup.includes(question)) {
      return {
        setupParagraphs: groupSetupParagraphs(setup),
        question,
      };
    }
  }

  // Fallback for long flat prompts (legacy cards / MCQs): peel off trailing question sentence.
  if (cleanPrompt.length >= 160) {
    const sentences = splitSentencesSafe(cleanPrompt);
    if (sentences.length >= 2) {
      const last = sentences[sentences.length - 1]!;
      const looksLikeQuestion = last.endsWith("?") || QUESTION_START_RE.test(last);
      if (looksLikeQuestion) {
        const leading = sentences.slice(0, -1).join(" ");
        return {
          setupParagraphs: groupSetupParagraphs(leading),
          question: last,
        };
      }
    }
  }

  return {
    setupParagraphs: [],
    question: cleanPrompt,
  };
}
