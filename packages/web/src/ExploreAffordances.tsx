// Exploration & Post-Rep turn affordances: check decks, branch threads, Ask-why rendering,
// collapsed worked solutions, and pure check-result collection helpers.
import { uuidv7 } from "@myelin/core";
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type {
  ExploreBranch,
  ExploreCheck,
  ExploreCheckChoice,
  ExploreCheckDifficulty,
  ExploreCheckResult,
} from "./drillApi.js";
import type { Beat } from "./practiceStore.js";
import { inline, learnerInline } from "./text.js";

/** Sentinel `picked_id` for a check the learner settled with "I don't know" (no choice picked). */
export const CHECK_IDK_ID = "__idk__";
export const CHECK_IDK_TEXT = "I don't know";

export function isFailedBeat(b: Beat): boolean {
  return Boolean(
    b.failed ||
      (!b.pending &&
        /^(Could not (check|reach) .+ just now|Something feels incomplete or skipped)/.test(b.coach)),
  );
}

/** Normalizes a beat's check list (or legacy single `check`), ensuring every item has a unique `id`. */
export function normalizeBeatChecks(checks?: readonly ExploreCheck[], legacyCheck?: ExploreCheck): ExploreCheck[] {
  const raw = checks && checks.length > 0 ? checks : legacyCheck ? [legacyCheck] : [];
  // Keep the first occurrence of each explicit ID; deduplicate any repeated or missing IDs with unused c1..cN.
  const reserved = new Set<string>();
  const keepExplicitAt = new Set<number>();
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i]?.id?.trim();
    if (id && !reserved.has(id)) {
      reserved.add(id);
      keepExplicitAt.add(i);
    }
  }
  let nextNum = 1;
  return raw.map((c, i) => {
    if (keepExplicitAt.has(i)) return c;
    while (reserved.has(`c${nextNum}`)) nextNum += 1;
    const id = `c${nextNum}`;
    reserved.add(id);
    nextNum += 1;
    return { ...c, id };
  });
}

export function normalizeExploreBranch(b: string | ExploreBranch): ExploreBranch {
  return typeof b === "string" ? { title: b } : b;
}

export function beatCheckResultFor(
  checkResults: Record<string, ExploreCheckResult & { sent?: boolean }> | undefined,
  legacyResult: ExploreCheckResult | undefined,
  checkId: string,
  idx: number,
): (ExploreCheckResult & { sent?: boolean }) | undefined {
  if (checkResults && checkResults[checkId]) return checkResults[checkId];
  if (idx === 0 && legacyResult) return legacyResult;
  return undefined;
}

export interface CapturedCheckResult {
  beatIdx: number;
  checkId: string | null; // null = legacy beat.checkResult
  result: ExploreCheckResult;
}

export function collectUnsentCheckResults(beats: readonly Beat[]): CapturedCheckResult[] {
  const out: CapturedCheckResult[] = [];
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i]!;
    if (b.pending || isFailedBeat(b)) continue;
    if (b.checkResults) {
      for (const [checkId, entry] of Object.entries(b.checkResults)) {
        if (entry && !entry.sent) {
          const { sent: _sent, ...clean } = entry;
          out.push({ beatIdx: i, checkId, result: clean });
        }
      }
    } else if (b.checkResult && !b.checkResultSent) {
      out.push({ beatIdx: i, checkId: null, result: b.checkResult });
    }
  }
  // Match server's 8-item sanitizer cap so unsent results beyond 8 are not prematurely marked sent.
  return out.slice(-8);
}

export function markCapturedCheckResultsSent(beats: Beat[], captured: readonly CapturedCheckResult[]): void {
  for (const c of captured) {
    const b = beats[c.beatIdx];
    if (!b) continue;
    if (c.checkId !== null) {
      const entry = b.checkResults?.[c.checkId];
      if (entry) entry.sent = true;
    } else if (b.checkResult) {
      b.checkResultSent = true;
    }
  }
}

const ASK_WHY_PAIR_RE = /^Why is "([\s\S]+)" right rather than "([\s\S]+)"\?$/;
const ASK_WHY_RIGHT_RE = /^Why is "([\s\S]+)" right\?$/;
const ASK_WHY_SINGLE_RE = /^Can you explain why "([\s\S]+)" wasn't right\?$/;

/** `picked` is null when the learner chose "I don't know": the question is then only about the right answer. */
export function buildAskWhyPrompt(
  picked: ExploreCheckChoice | null,
  correctChoice: ExploreCheckChoice | null,
): string | null {
  if (picked && correctChoice) return `Why is "${correctChoice.text}" right rather than "${picked.text}"?`;
  if (correctChoice) return `Why is "${correctChoice.text}" right?`;
  if (picked) return `Can you explain why "${picked.text}" wasn't right?`;
  return null;
}

export function parseAskWhy(user: string): { right?: string; picked?: string } | null {
  const trimmed = user.trim();
  const pair = ASK_WHY_PAIR_RE.exec(trimmed);
  if (pair && pair[1] && pair[2]) return { right: pair[1], picked: pair[2] };
  const right = ASK_WHY_RIGHT_RE.exec(trimmed);
  if (right && right[1]) return { right: right[1] };
  const single = ASK_WHY_SINGLE_RE.exec(trimmed);
  if (single && single[1]) return { picked: single[1] };
  return null;
}

/**
 * The right choice's `why` is written as praise for picking it ("Correct — ..."). After "I don't know"
 * nobody picked it, so the verdict word is dropped and only the reason is shown.
 */
const WHY_VERDICT_LEAD_RE = /^(?:correct|right|yes|exactly)(?:\s*[—–]\s*|\s+-\s+|[:,.!]+\s+|[.!]*$)/i;

export function neutralWhy(why: string): string {
  const reason = why.trim().replace(WHY_VERDICT_LEAD_RE, "");
  if (!reason) return "This is the right answer.";
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

/** Thin-stroke disclosure chevron (points right; CSS rotates it for the open / collapse states). */
export function FoldChevron() {
  return (
    <svg
      class="v2-exp-fold-chev"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 2.75 7.75 6 4.5 9.25" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3.4 8.5l3 3 6.2-6.8" />
    </svg>
  );
}

function CrossGlyph() {
  return (
    <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2" />
    </svg>
  );
}

/**
 * One step in the check switcher: its number while open, a check when right, a cross when missed.
 * The active step is the solid one. `compact` is the smaller, numberless form in the folded bar.
 */
function CheckPip(props: { index: number; correct: boolean | undefined; active?: boolean; compact?: boolean }) {
  return (
    <span
      class={{
        "v2-exp-pip": true,
        "is-active": Boolean(props.active),
        "is-correct": props.correct === true,
        "is-wrong": props.correct === false,
      }}
      aria-hidden="true"
    >
      <Switch fallback={<Show when={!props.compact}>{props.index + 1}</Show>}>
        <Match when={props.correct === true}>
          <CheckGlyph />
        </Match>
        <Match when={props.correct === false}>
          <CrossGlyph />
        </Match>
      </Switch>
    </span>
  );
}

export interface LearnerSegment {
  kind: "quote" | "text";
  text: string;
}

const QUOTE_LINE_RE = /^>(?: (.*)|\s*)$/;

/**
 * Splits a learner message into runs of `> ` quoted lines (cited tutor text, see `formatCitedMessage`)
 * and the learner's own words, in order. Blank edges of each run are trimmed and empty runs dropped.
 */
export function splitLearnerQuotes(text: string): LearnerSegment[] {
  const runs: LearnerSegment[] = [];
  for (const raw of text.split("\n")) {
    const m = QUOTE_LINE_RE.exec(raw);
    const kind = m ? "quote" : "text";
    const line = m ? (m[1] ?? "") : raw;
    const last = runs[runs.length - 1];
    if (last && last.kind === kind) last.text += `\n${line}`;
    else runs.push({ kind, text: line });
  }
  return runs
    .map((r) => ({
      kind: r.kind,
      text: r.text.replace(/^\s*\n/, "").trimEnd(),
    }))
    .filter((r) => r.text.trim().length > 0);
}

/**
 * One line of the learner's own words for a folded beat row: quoted lines are dropped when the
 * learner wrote anything after them, and whitespace is collapsed. Empty when there are no words.
 */
export function learnerOwnWords(text: string): string {
  const segs = splitLearnerQuotes(text);
  const own = segs.filter((s) => s.kind === "text");
  const picked = own.length > 0 ? own : segs;
  return picked
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function balanced(s: string): boolean {
  const count = (re: RegExp) => (s.match(re) ?? []).length;
  return count(/(?<!\\)\$/g) % 2 === 0 && count(/\*\*/g) % 2 === 0 && count(/`/g) % 2 === 0;
}

/**
 * The opening sentence of a tutor reply, for an opening turn's folded row. Cuts at the first sentence
 * end only where no `$`, `**` or backtick span is left open, so the row never shows raw markers.
 */
export function openingSentence(coach: string): string {
  const paras = coach
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("```") && !p.startsWith("$$") && !p.startsWith("|"));
  // Prefer prose over a bare section heading; fall back to the heading text.
  const prose = paras.map((p) => p.replace(/^#{1,6}\s+.*(?:\n|$)/gm, "").trim()).find(Boolean);
  const para = prose ?? (paras[0] ?? "").replace(/^#{1,6}\s+/, "");
  const flat = para
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const ends = /[.?!](?=\s)/g;
  for (let m = ends.exec(flat); m; m = ends.exec(flat)) {
    const head = flat.slice(0, m.index + 1);
    if (head.length >= 12 && balanced(head)) return head;
  }
  return flat;
}

/** Compact ringed pips summarising a beat's checks (a check when right, a cross when missed). */
export function BeatCheckPips(props: { beat: Beat }) {
  const deck = () => normalizeBeatChecks(props.beat.checks, props.beat.check);
  return (
    <Show when={deck().length > 0}>
      <span class="v2-exp-pips" aria-hidden="true">
        <For each={deck()}>
          {(chk, i) => (
            <CheckPip
              index={i()}
              correct={
                beatCheckResultFor(props.beat.checkResults, props.beat.checkResult, chk.id ?? `c${i() + 1}`, i())
                  ?.correct
              }
              compact
            />
          )}
        </For>
      </span>
    </Show>
  );
}

function LearnerQuoted(props: { segments: LearnerSegment[]; onDblClick?: (() => void) | undefined }) {
  return (
    <div class="v2-beat-said-stack" onDblClick={props.onDblClick}>
      <For each={props.segments}>
        {(seg) =>
          seg.kind === "quote" ? (
            <div class="v2-beat-said-quote">{inline(seg.text)}</div>
          ) : (
            <div class="v2-beat-said">{learnerInline(seg.text)}</div>
          )
        }
      </For>
    </div>
  );
}

export function LearnerSaid(props: { text: string; onDblClick?: (() => void) | undefined }) {
  const ask = createMemo(() => parseAskWhy(props.text));
  const segments = createMemo(() => splitLearnerQuotes(props.text));
  return (
    <Show
      when={ask()}
      fallback={
        <Show
          when={segments().some((s) => s.kind === "quote")}
          fallback={
            <div class="v2-beat-said" onDblClick={props.onDblClick}>
              {learnerInline(props.text)}
            </div>
          }
        >
          <LearnerQuoted segments={segments()} onDblClick={props.onDblClick} />
        </Show>
      }
    >
      {(parsed) => (
        <div class="v2-beat-ask" onDblClick={props.onDblClick}>
          <div class="v2-beat-ask-title">{parsed().right ? "Why is this right?" : "Why wasn't this right?"}</div>
          <Show when={parsed().right}>
            {(rightText) => (
              <div class="v2-beat-ask-row is-right">
                <span class="v2-beat-ask-mark" aria-hidden="true">✓</span>
                <span class="v2-beat-ask-text">{inline(rightText())}</span>
              </div>
            )}
          </Show>
          <Show when={parsed().picked}>
            {(pickedText) => (
              <div class="v2-beat-ask-row is-picked">
                <span class="v2-beat-ask-mark" aria-hidden="true">×</span>
                <span class="v2-beat-ask-text">{inline(pickedText())}</span>
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

export function WorkedSolutionCard(props: { steps?: readonly string[] | undefined; resetKey: string }) {
  const [open, setOpen] = createSignal(false);
  createEffect(
    () => props.resetKey,
    () => {
      setOpen(false);
    },
  );
  const bodyId = `v2-ref-${uuidv7()}`;
  return (
    <Show when={props.steps && props.steps.length > 0}>
      <div class={{ "v2-ref-solution": true, "is-open": open() }}>
        <button
          type="button"
          class="v2-ref-solution-toggle"
          aria-expanded={open() ? "true" : "false"}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
        >
          <FoldChevron />
          <span>Worked solution</span>
        </button>
        <Show when={open()}>
          <ol id={bodyId} class="v2-ref-solution-steps" data-citable="true">
            <For each={props.steps ?? []}>
              {(step, i) => (
                <li class="v2-ref-solution-step">
                  <span class="v2-ref-solution-num" aria-hidden="true">{i() + 1}</span>
                  <span class="v2-ref-solution-text">{inline(step)}</span>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </div>
    </Show>
  );
}

/** The first unanswered check after `fromIdx`, wrapping around the deck; null for a single check or a finished deck. */
export function nextUnansweredCheck(answered: readonly boolean[], fromIdx: number): number | null {
  const n = answered.length;
  if (n <= 1) return null;
  for (let offset = 1; offset < n; offset++) {
    const idx = (fromIdx + offset) % n;
    if (!answered[idx]) return idx;
  }
  return null;
}

/**
 * A check prompt flattened to one line for the next-question row: display math becomes inline math and
 * line breaks become spaces, so the row can truncate with an ellipsis and still render its math.
 */
export function checkPreviewText(prompt: string): string {
  return prompt
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => "$" + tex.trim() + "$")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

/** The settled footer of a finished deck. A single check has no footer; its verdict already says it all. */
export function deckDoneLabel(total: number, right: number): string | null {
  if (total <= 1) return null;
  return `All ${total} answered · ${right} right`;
}

const CHECK_DIFFICULTY_LABEL: Record<ExploreCheckDifficulty, string> = {
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
};

/**
 * Shared Exploration & Post-Rep turn affordances:
 * 1. The check deck (`checks[]`) inside `.v2-exp-check`: a flush-left stepper of pips switches between
 *    checks, only the active check is rendered so the card hugs its content, and every check with
 *    choices offers "I don't know" until it is settled.
 * 2. Full-width ruled branches list (`branches[]` with title + 1-line detail) on the latest settled beat.
 */
export function ExploreTurnAffordances(props: {
  check?: ExploreCheck | undefined;
  checkContext?: string | undefined;
  checks?: readonly ExploreCheck[] | undefined;
  checkResult?: ExploreCheckResult | undefined;
  checkResults?: Record<string, ExploreCheckResult & { sent?: boolean }> | undefined;
  branches?: readonly (string | ExploreBranch)[] | undefined;
  allBeats?: readonly Beat[] | undefined;
  beatIdx?: number | undefined;
  isLatest: boolean;
  busy: boolean;
  onSelectChoice: (check: ExploreCheck, checkIdx: number, choice: ExploreCheckChoice) => void;
  onDontKnow: (check: ExploreCheck, checkIdx: number) => void;
  onAskWhy: (promptText: string, hasMoreChecks: boolean) => void;
  onSelectBranch: (branchTitle: string) => void;
  onDeckInteract?: (() => void) | undefined;
}) {
  const deck = createMemo(() => normalizeBeatChecks(props.checks, props.check));
  const branchRows = createMemo(() => (props.branches ?? []).map(normalizeExploreBranch));
  const laterCount = () => Math.max(0, (props.allBeats?.length ?? 0) - ((props.beatIdx ?? 0) + 1));
  const laterBeatForPrompt = (promptText: string): Beat | undefined => {
    const list = props.allBeats;
    if (!list) return undefined;
    const want = promptText.trim();
    const start = (props.beatIdx ?? 0) + 1;
    for (let i = start; i < list.length; i++) {
      const b = list[i]!;
      if (!isFailedBeat(b) && b.user.trim() === want) return b;
    }
    return undefined;
  };

  const resultFor = (chk: ExploreCheck, idx: number) =>
    beatCheckResultFor(props.checkResults, props.checkResult, chk.id ?? `c${idx + 1}`, idx);

  const allAnswered = createMemo(() => {
    const list = deck();
    return list.length > 0 && list.every((c, i) => Boolean(resultFor(c, i)?.picked_id));
  });
  const answeredCount = createMemo(() => {
    const list = deck();
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (resultFor(list[i]!, i)?.picked_id) count += 1;
    }
    return count;
  });
  const correctCount = createMemo(() => {
    const list = deck();
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (resultFor(list[i]!, i)?.correct === true) count += 1;
    }
    return count;
  });

  const [folded, setFolded] = createSignal(!props.isLatest && allAnswered());
  const [userToggledFold, setUserToggledFold] = createSignal(false);
  let prevLaterCount = laterCount();
  createEffect(
    () => laterCount(),
    (len) => {
      const grew = len > prevLaterCount;
      prevLaterCount = len;
      if (grew && !userToggledFold() && allAnswered()) {
        setFolded(true);
      }
    },
  );
  const isFolded = () => !props.isLatest && folded();

  const initialIdx = () => {
    const list = deck();
    const firstOpen = list.findIndex((c, i) => !resultFor(c, i)?.picked_id);
    return firstOpen >= 0 ? firstOpen : 0;
  };
  const [activeIdx, setActiveIdx] = createSignal(initialIdx());

  const safeActiveIdx = () => {
    const len = deck().length;
    if (len === 0) return 0;
    const i = activeIdx();
    return i >= 0 && i < len ? i : 0;
  };

  let cardEl: HTMLDivElement | undefined;
  let foldBtnEl: HTMLButtonElement | undefined;
  const tabRefs: (HTMLButtonElement | undefined)[] = [];
  const deckBodyId = `v2-deck-${uuidv7()}`;
  const tabId = (idx: number) => `${deckBodyId}-tab-${idx}`;

  /** Switches the shown check. Only this user-driven swap fades in; answering never re-animates the panel. */
  const switchTo = (idx: number) => {
    if (idx === safeActiveIdx()) return;
    setActiveIdx(idx);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    requestAnimationFrame(() => {
      cardEl
        ?.querySelector<HTMLElement>(".v2-exp-deck-panel")
        ?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    });
  };

  const toggleFold = (nextFolded: boolean) => {
    setUserToggledFold(true);
    setFolded(nextFolded);
    requestAnimationFrame(() => {
      if (nextFolded) {
        foldBtnEl?.focus();
      } else {
        const tab = tabRefs[safeActiveIdx()];
        if (tab?.isConnected) {
          tab.focus();
        } else {
          cardEl?.querySelector<HTMLButtonElement>(".v2-exp-choice, .v2-exp-deck-collapse")?.focus();
        }
      }
    });
  };

  const nextUnansweredIndex = (fromIdx: number): number | null =>
    nextUnansweredCheck(
      deck().map((c, i) => Boolean(resultFor(c, i)?.picked_id)),
      fromIdx,
    );

  /** Moves from a settled check to the next unanswered one. From the keyboard, focus follows to its tab. */
  const advanceFrom = (fromIdx: number, viaKeyboard: boolean) => {
    const next = nextUnansweredIndex(fromIdx);
    if (next === null) return;
    switchTo(next);
    if (viaKeyboard) requestAnimationFrame(() => tabRefs[next]?.focus());
  };

  /**
   * After a keyboard answer, park focus on the next-question row so Enter moves on; on the last check,
   * on that check's tab so the arrow keys still move around the deck.
   */
  const focusAfterKeyboardAnswer = (answeredIdx: number) => {
    requestAnimationFrame(() => {
      const nextRow = cardEl?.querySelector<HTMLButtonElement>(".v2-exp-next");
      if (nextRow) {
        nextRow.focus();
        return;
      }
      const tab = tabRefs[answeredIdx];
      if (tab?.isConnected) tab.focus();
      else cardEl?.querySelector<HTMLButtonElement>(".v2-exp-choice.is-correct")?.focus();
    });
  };

  /** "I don't know" leaves the card once used, so focus always moves somewhere that stays inside it. */
  const settleDontKnow = (chk: ExploreCheck, idx: number) => {
    props.onDontKnow(chk, idx);
    focusAfterKeyboardAnswer(idx);
  };

  const handleCardKeyDown = (e: KeyboardEvent) => {
    if (isFolded()) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.repeat) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      // A live button (a tab, "Ask why", the next row itself) keeps its own Enter. Anywhere else in a
      // settled check, including the answered choices, Enter moves on to the next unanswered check.
      if (target?.closest('button:not([aria-disabled="true"]):not(:disabled)')) return;
      const idx = safeActiveIdx();
      const chk = deck()[idx];
      if (!chk || !resultFor(chk, idx)?.picked_id) return;
      if (nextUnansweredIndex(idx) === null) return;
      e.preventDefault();
      e.stopPropagation();
      advanceFrom(idx, true);
      return;
    }
    const digit = /^[1-4]$/.test(e.key) ? Number(e.key) : Number(/^Digit([1-4])$/.exec(e.code)?.[1] ?? 0);
    const dontKnow = digit <= 0 && (e.key === "?" || e.key === "0" || e.code === "Digit0");
    if (digit <= 0 && !dontKnow) return;
    const idx = safeActiveIdx();
    const chk = deck()[idx];
    if (!chk || !chk.choices || chk.choices.length < 2) return;
    if (resultFor(chk, idx)?.picked_id) return;
    if (dontKnow) {
      e.preventDefault();
      e.stopPropagation();
      settleDontKnow(chk, idx);
      return;
    }
    const choice = chk.choices[digit - 1];
    if (!choice) return;
    e.preventDefault();
    e.stopPropagation();
    props.onSelectChoice(chk, idx, choice);
    focusAfterKeyboardAnswer(idx);
  };

  const handleTickKeyDown = (e: KeyboardEvent, idx: number) => {
    const n = deck().length;
    if (n <= 1) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (idx + 1) % n;
    else if (e.key === "ArrowLeft") next = (idx - 1 + n) % n;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    switchTo(next);
    requestAnimationFrame(() => tabRefs[next]?.focus());
  };

  return (
    <>
      <Show when={deck().length > 0}>
        {(() => {
          const isDeck = () => deck().length > 1;
          const activeDifficulty = () => deck()[safeActiveIdx()]?.difficulty;
          const showHead = () => isDeck() || !props.isLatest;
          const foldScoreText = () => {
            const list = deck();
            if (list.length === 1) {
              const r = resultFor(list[0]!, 0);
              if (!r?.picked_id) return "Open";
              return r.correct === true ? "Right" : "Missed";
            }
            if (allAnswered()) return `${correctCount()} of ${list.length} right`;
            return `${answeredCount()} of ${list.length} answered`;
          };
          return (
            <div
              ref={cardEl}
              class={{ "v2-exp-check": true, "is-collapsed": isFolded() }}
              onPointerDown={() => props.onDeckInteract?.()}
              onKeyDown={(e) => {
                props.onDeckInteract?.();
                handleCardKeyDown(e);
              }}
            >
              <Show
                when={!isFolded()}
                fallback={
                  <button
                    ref={foldBtnEl}
                    type="button"
                    class="v2-exp-fold"
                    aria-expanded="false"
                    aria-controls={deckBodyId}
                    onClick={() => toggleFold(false)}
                  >
                    <FoldChevron />
                    <span class="v2-exp-fold-label">{deck().length === 1 ? "Check" : "Checks"}</span>
                    <span class="v2-exp-pips" aria-hidden="true">
                      <For each={deck()}>
                        {(chk, i) => <CheckPip index={i()} correct={resultFor(chk, i())?.correct} compact />}
                      </For>
                    </span>
                    <span class="v2-exp-fold-score">{foldScoreText()}</span>
                  </button>
                }
              >
                <Show when={showHead()}>
                  <div class="v2-exp-deck-head">
                    <Show when={isDeck()} fallback={<span class="v2-exp-deck-single-label">Check</span>}>
                      <div class="v2-exp-deck-tabs" role="tablist" aria-label="Quick checks">
                        <For each={deck()}>
                          {(chk, i) => {
                            const res = () => resultFor(chk, i());
                            const isActive = () => safeActiveIdx() === i();
                            const label = () => {
                              const state =
                                res()?.correct === true
                                  ? "answered correctly"
                                  : res()?.correct === false
                                    ? "missed"
                                    : "unanswered";
                              return `Check ${i() + 1} of ${deck().length}, ${state}`;
                            };
                            return (
                              <button
                                ref={(el) => {
                                  tabRefs[i()] = el;
                                }}
                                id={tabId(i())}
                                type="button"
                                role="tab"
                                aria-selected={isActive() ? "true" : "false"}
                                aria-controls={deckBodyId}
                                aria-label={label()}
                                tabindex={isActive() ? 0 : -1}
                                class="v2-exp-deck-tab"
                                onClick={() => switchTo(i())}
                                onKeyDown={(e) => handleTickKeyDown(e, i())}
                              >
                                <CheckPip index={i()} correct={res()?.correct} active={isActive()} />
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                    <Show when={activeDifficulty()}>
                      {(diff) => <span class="v2-exp-deck-level">{CHECK_DIFFICULTY_LABEL[diff()]}</span>}
                    </Show>
                    <Show when={!props.isLatest}>
                      <button
                        type="button"
                        class="v2-exp-deck-collapse"
                        aria-expanded="true"
                        aria-controls={deckBodyId}
                        aria-label="Collapse checks"
                        data-tip="Collapse"
                        onClick={() => toggleFold(true)}
                      >
                        <FoldChevron />
                      </button>
                    </Show>
                  </div>
                </Show>

                <Show when={props.checkContext}>
                  {(ctx) => (
                    <div class="v2-exp-check-context" data-citable="true">
                      {inline(ctx())}
                    </div>
                  )}
                </Show>

                <div id={deckBodyId}>
                  <For each={deck()}>
                    {(chk, i) => {
                      const isActive = () => safeActiveIdx() === i();
                      const choices = () => chk.choices ?? [];
                      const hasChoices = () => choices().length >= 2;
                      const res = () => resultFor(chk, i());
                      const pickedId = () => res()?.picked_id ?? null;
                      const settled = () => Boolean(pickedId());
                      const selectedChoice = () => choices().find((c) => c.id === pickedId()) ?? null;
                      const correctChoice = () => choices().find((c) => c.id === chk.answer_id) ?? null;
                      const isRight = () => Boolean(selectedChoice()) && pickedId() === chk.answer_id;
                      const whyText = () => {
                        const picked = selectedChoice();
                        // The lead above the text already says "Correct", so a right pick shows only the reason.
                        if (picked) return isRight() && picked.why?.trim() ? neutralWhy(picked.why) : picked.why;
                        const right = correctChoice();
                        return right ? neutralWhy(right.why) : "";
                      };
                      const askPrompt = () => (isRight() ? null : buildAskWhyPrompt(selectedChoice(), correctChoice()));
                      const askedBeat = () => {
                        const prompt = askPrompt();
                        return prompt ? laterBeatForPrompt(prompt) : undefined;
                      };
                      const isAskingThis = () => Boolean(askedBeat()?.pending);
                      const alreadyAnswered = () => Boolean(askedBeat() && !askedBeat()?.pending);
                      const showAskBtn = () =>
                        askPrompt() !== null && !alreadyAnswered() && (!props.busy || isAskingThis());
                      const nextCheck = () => {
                        const idx = nextUnansweredIndex(i());
                        const check = idx === null ? undefined : deck()[idx];
                        return idx === null || !check ? null : { idx, check };
                      };

                      return (
                        <Show when={isActive()}>
                          <div
                            class={{ "v2-exp-deck-panel": true, "is-settled": settled() }}
                            role={isDeck() ? "tabpanel" : undefined}
                            aria-labelledby={isDeck() ? tabId(i()) : undefined}
                          >
                            <div class="v2-exp-check-prompt" data-citable="true">
                              {inline(chk.prompt)}
                            </div>
                            <Show when={hasChoices()}>
                              <div class="v2-exp-choices" role="group" aria-label="Quick check choices">
                                <For each={choices()}>
                                  {(ch, cIdx) => {
                                    const isPicked = () => pickedId() === ch.id;
                                    const isCorrect = () => chk.answer_id === ch.id;
                                    const isWrongPick = () => settled() && isPicked() && !isCorrect();
                                    const showCorrect = () => settled() && isCorrect();
                                    return (
                                      <button
                                        type="button"
                                        class={{
                                          "v2-exp-choice": true,
                                          "is-selected": isPicked(),
                                          "is-correct": showCorrect(),
                                          "is-wrong": isWrongPick(),
                                        }}
                                        aria-disabled={settled() ? "true" : undefined}
                                        onClick={(e) => {
                                          if (settled()) return;
                                          props.onSelectChoice(chk, i(), ch);
                                          if (e.detail === 0) focusAfterKeyboardAnswer(i());
                                        }}
                                      >
                                        <span class="v2-exp-choice-mark" aria-hidden="true">
                                          <Switch fallback={cIdx() + 1}>
                                            <Match when={showCorrect()}>
                                              <CheckGlyph />
                                            </Match>
                                            <Match when={isWrongPick()}>
                                              <CrossGlyph />
                                            </Match>
                                          </Switch>
                                        </span>
                                        <span class="v2-exp-choice-text" data-citable="true">
                                          {inline(ch.text)}
                                        </span>
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                              <Show when={!settled()}>
                                <button type="button" class="v2-exp-idk" onClick={() => settleDontKnow(chk, i())}>
                                  <span class="v2-exp-choice-mark" aria-hidden="true">?</span>
                                  <span>{CHECK_IDK_TEXT}</span>
                                </button>
                              </Show>
                              <Show when={settled() && (whyText() || showAskBtn())}>
                                <div
                                  class={{
                                    "v2-exp-check-why": true,
                                    "is-right": isRight(),
                                    "is-wrong": !isRight() && Boolean(selectedChoice()),
                                    "is-idk": !selectedChoice(),
                                  }}
                                  data-citable="true"
                                >
                                  <span class="v2-exp-check-why-lead">
                                    {isRight() ? "Correct" : selectedChoice() ? "Not quite" : "Answer"}
                                  </span>
                                  <Show when={whyText()}>
                                    <p class="v2-exp-check-why-text">{inline(whyText())}</p>
                                  </Show>
                                  <Show when={showAskBtn()}>
                                    <button
                                      type="button"
                                      class="v2-exp-check-ask"
                                      disabled={isAskingThis()}
                                      onClick={() => {
                                        const prompt = askPrompt();
                                        if (props.busy || !prompt) return;
                                        props.onAskWhy(prompt, nextUnansweredIndex(i()) !== null);
                                      }}
                                    >
                                      {isAskingThis() ? "Asking…" : "Ask why"}
                                    </button>
                                  </Show>
                                </div>
                              </Show>
                              <Show when={settled() && nextCheck()}>
                                {(next) => (
                                  <button
                                    type="button"
                                    class="v2-exp-next"
                                    aria-controls={deckBodyId}
                                    onClick={(e) => advanceFrom(i(), e.detail === 0)}
                                  >
                                    <span class="v2-exp-next-meta">
                                      {next().check.difficulty
                                        ? `Next · ${CHECK_DIFFICULTY_LABEL[next().check.difficulty!]}`
                                        : `Next · Check ${next().idx + 1}`}
                                    </span>
                                    <span class="v2-exp-next-prompt">
                                      {inline(checkPreviewText(next().check.prompt))}
                                    </span>
                                  </button>
                                )}
                              </Show>
                              <Show when={settled() && allAnswered() && deckDoneLabel(deck().length, correctCount())}>
                                {(label) => <div class="v2-exp-deck-done">{label()}</div>}
                              </Show>
                            </Show>
                          </div>
                        </Show>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          );
        })()}
      </Show>
      <Show when={props.isLatest && !props.busy && branchRows().length > 0}>
        <div class="v2-exp-branches" role="group" aria-label="Next threads">
          <For each={branchRows()}>
            {(branch) => (
              <button
                type="button"
                class="v2-exp-branch"
                onClick={() => props.onSelectBranch(branch.title)}
              >
                <span class="v2-exp-branch-text">
                  <span class="v2-exp-branch-title">{inline(branch.title)}</span>
                  <Show when={branch.detail}>
                    {(detail) => <span class="v2-exp-branch-detail">{inline(detail())}</span>}
                  </Show>
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </>
  );
}
