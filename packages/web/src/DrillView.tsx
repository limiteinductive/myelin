// Progressive Solveit-style Practice, Briefing & Exploration stage:
// Always ONE single active pad at the bottom. Reads and writes directly into the account-scoped
// PracticeStore (zero duplicated session signals, zero module-level globals, zero flush races).
import { uuidv7, type Depth } from "@myelin/core";
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, snapshot, Switch, useContext } from "solid-js";
import {
  buildAnnotatedLines,
  buildEditHighlightSegments,
  isAnnotationEdited,
  isCoachMessageRedundant,
  locateAnnotation,
  type InlineAnnotation,
} from "./annotate.js";
import { assembleFilledStarter, countStarterBlanks, parseStarterBlanks } from "./blanks.js";
import { citationLabel, extractSelectionText, formatCitedMessage, type Citation } from "./cite.js";
import {
  askDrillFollowUp,
  cancelDrillTurn,
  checkDrill,
  createQuickUnit,
  exploreDrill,
  fetchNextDrill,
  promoteDrillAttempt,
  rescheduleDrillUnit,
  respondFrontier,
  saveExploration,
  submitAttemptTurn,
  submitMcqChoice,
  tidyDraft,
  waitExplorationSidecar,
  type AddedUnit,
  type CheckDrillResponse,
  type ExploreBranch,
  type ExploreCheck,
  type ExploreCheckChoice,
  type ExploreCheckDifficulty,
  type ExploreCheckResult,
  type Frontier,
  type McqOutcome,
} from "./drillApi.js";
import { PracticeContext, sessionHasWork, type Beat, type SittingSlot, type SittingSlotStatus } from "./practiceStore.js";
import { handlePadIndentKey } from "./padKeys.js";
import { formatStructuredPrompt } from "./promptFormat.js";
import { SendError } from "./sync.js";
import { Body, inline, learnerInline, mathOnly } from "./text.js";

function PromptDisplay(props: {
  prompt: string;
  setup?: string | null;
  requests?: readonly string[] | null;
  as?: "h1" | "p";
}) {
  const parts = createMemo(() => formatStructuredPrompt(props.prompt, props.setup, props.requests));
  return (
    <>
      <Show when={parts().setupParagraphs.length > 0}>
        <div class="v2-prompt-setup" data-citable="true">
          <For each={parts().setupParagraphs}>{(para) => <p>{inline(para)}</p>}</For>
        </div>
      </Show>
      <Show
        when={props.as === "p"}
        fallback={
          <h1
            class={{ "v2-prompt": true, "has-setup": parts().setupParagraphs.length > 0 }}
            data-citable="true"
          >
            {inline(parts().question)}
          </h1>
        }
      >
        <p
          class={{ "v2-prompt": true, "has-setup": parts().setupParagraphs.length > 0 }}
          data-citable="true"
        >
          {inline(parts().question)}
        </p>
      </Show>
    </>
  );
}

type CitePillState = { text: string; top: number; left: number };
type CiteEditorState =
  | { mode: "new"; text: string; top: number; left: number }
  | { mode: "edit"; id: string; text: string; top: number; left: number };

const RELEARN_STOPS_MS = [
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  2 * 3_600_000,
  4 * 3_600_000,
  8 * 3_600_000,
  16 * 3_600_000,
  24 * 3_600_000,
  2 * 24 * 3_600_000,
  4 * 24 * 3_600_000,
  7 * 24 * 3_600_000,
  14 * 24 * 3_600_000,
  30 * 24 * 3_600_000,
  60 * 24 * 3_600_000,
] as const;

function nearestStopIdx(ms: number | null | undefined): number {
  const target = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 20 * 60_000;
  let best = 0;
  let bestDist = Infinity;
  const logT = Math.log(target);
  for (let i = 0; i < RELEARN_STOPS_MS.length; i++) {
    const d = Math.abs(Math.log(RELEARN_STOPS_MS[i]!) - logT);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function starterAnchorLine(starter: string | null | undefined): string {
  if (!starter) return "";
  for (const line of starter.split("\n")) {
    const t = line.trim();
    if (t.length >= 6) return t;
  }
  return starter.trim();
}

function isTouchDevice(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

/** True when a starter contains TeX math or numbered prose blanks that should render with KaTeX rather than raw in a textarea. */
function isRenderedStarter(starter: string | null | undefined): boolean {
  if (!starter) return false;
  if (/\$[^$\n]+\$|\\(?:frac|sqrt|gamma|beta|alpha|sigma|delta|theta|lambda|mu|sum|prod|cdot|times|le|ge|approx|infty|mathbb|mathbf|mathrm|text|hat|bar|tilde|\|)/.test(starter)) {
    return true;
  }
  if (/^\s*1\.\s+[A-Z]/.test(starter) && /___/.test(starter)) return true;
  return false;
}

/** On touch devices, for prose/TeX starters, or for fillable `___` skeletons, never pre-fill raw text into the textarea. */
function shouldPinStarterAbovePad(starter: string | null | undefined): boolean {
  if (!starter) return false;
  return countStarterBlanks(starter) > 0 || isRenderedStarter(starter) || isTouchDevice();
}

function beatUserPayload(b: Beat): string {
  return formatCitedMessage(b.citations ?? [], b.user);
}

function isFailedBeat(b: Beat): boolean {
  return Boolean(
    b.failed ||
      (!b.pending &&
        (/^(Could not (check|reach) .+ just now|Something feels incomplete or skipped)/.test(b.coach))),
  );
}

function failedBeatMessage(b: Beat): string {
  if (b.coach.startsWith("Something feels incomplete or skipped")) {
    return "Could not reach the judge earlier — retry to check your answer.";
  }
  return b.coach;
}

function RetryIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.46-3.54L13 6" />
      <path d="M13 2.75V6H9.75" />
    </svg>
  );
}

function AnnoIcon(props: { kind: InlineAnnotation["kind"] }) {
  return (
    <Switch
      fallback={
        <svg class="v2-anno-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M6.4 6.3a1.7 1.7 0 0 1 3.2.6c0 1.1-1.6 1.4-1.6 2.3" />
          <path d="M8 11.6h.01" />
        </svg>
      }
    >
      <Match when={props.kind === "slip"}>
        <svg class="v2-anno-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M8 5.2v3.3M8 11h.01" />
        </svg>
      </Match>
      <Match when={props.kind === "move"}>
        <svg class="v2-anno-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-6.5" />
        </svg>
      </Match>
    </Switch>
  );
}

function AnnotatedUserWork(props: {
  text: string;
  annotations: readonly InlineAnnotation[];
  canEdit: boolean;
  onEdit: () => void;
}) {
  const [hovered, setHovered] = createSignal<number | null>(null);
  const parsed = createMemo(() => buildAnnotatedLines(props.text, props.annotations));

  return (
    <div
      class="v2-anno-doc"
      onDblClick={() => {
        if (props.canEdit) props.onEdit();
      }}
    >
      <For each={parsed().lines}>
        {(line) => (
          <div class="v2-anno-row">
            <div class="v2-anno-line">
              <For each={line.segments}>
                {(seg) =>
                  seg.annotationIndex !== undefined ? (
                    <mark
                      class={{
                        "v2-anno-mark": true,
                        [`is-${seg.kind ?? "question"}`]: true,
                        "is-hovered": hovered() === seg.annotationIndex,
                      }}
                      onMouseEnter={() => setHovered(seg.annotationIndex!)}
                      onMouseLeave={() => setHovered(null)}
                    >
                      {mathOnly(seg.text)}
                    </mark>
                  ) : (
                    <>{mathOnly(seg.text)}</>
                  )
                }
              </For>
              <Show when={line.segments.length === 1 && line.segments[0]!.text === ""}>{"\u200B"}</Show>
            </div>
            <Show when={line.pins.length > 0}>
              <div class="v2-anno-pins">
                <For each={line.pins}>
                  {(pin) => (
                    <div
                      class={{
                        "v2-anno-pin": true,
                        [`is-${pin.annotation.kind}`]: true,
                        "is-hovered": hovered() === pin.index,
                      }}
                      data-citable="true"
                      onMouseEnter={() => setHovered(pin.index)}
                      onMouseLeave={() => setHovered(null)}
                    >
                      <AnnoIcon kind={pin.annotation.kind} />
                      <div class="v2-anno-pin-body">
                        <Body text={pin.annotation.note} />
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}

function fmtDur(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

const DEPTH_LABEL: Record<Depth, string> = {
  recall: "recall",
  rebuild: "rebuild",
  explain: "explain",
  use: "apply",
};

/** Slot states that are finished for this sitting (a `retry` still owes its end-of-sitting attempt). */
const isSlotResolved = (status: SittingSlotStatus) =>
  status === "pass" || status === "missed" || status === "rescheduled" || status === "removed";

/**
 * The committed sitting as a fixed row of hairline ticks, one per slot in locked order.
 * Carries no unit names, prompts or topics: position and state only.
 */
function SittingHairline(props: { slots: readonly SittingSlot[]; receipt?: boolean }) {
  const label = () => {
    const total = props.slots.length;
    const resolved = props.slots.filter((s) => isSlotResolved(s.status)).length;
    const retry = props.slots.filter((s) => s.status === "retry").length;
    return `Sitting progress: ${resolved} of ${total} resolved${retry > 0 ? `, ${retry} to retry` : ""}`;
  };
  return (
    <div class={{ "v2-sitting-line": true, "is-receipt": Boolean(props.receipt) }} role="img" aria-label={label()}>
      <For each={props.slots} keyed={(s) => s.unitId}>
        {(s) => (
          <span
            class={{
              "v2-sitting-tick": true,
              "is-active": s().status === "active",
              "is-pass": s().status === "pass",
              "is-retry": s().status === "retry",
              "is-closed": s().status === "missed" || s().status === "rescheduled" || s().status === "removed",
            }}
          />
        )}
      </For>
    </div>
  );
}

function QuoteIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6.5 6.5H3.75a.75.75 0 0 1-.75-.75V4.25a.75.75 0 0 1 .75-.75H6a.75.75 0 0 1 .75.75v3.25c0 2.1-1 3.5-2.75 4.25" />
      <path d="M12.75 6.5H10a.75.75 0 0 1-.75-.75V4.25a.75.75 0 0 1 .75-.75h2.25a.75.75 0 0 1 .75.75v3.25c0 2.1-1 3.5-2.75 4.25" />
    </svg>
  );
}

function BeatCitations(props: { items?: readonly Citation[] | undefined }) {
  return (
    <Show when={props.items && props.items.length > 0}>
      <div class="v2-beat-cites">
        <For each={props.items ?? []} keyed={(c) => c.id}>
          {(c) => (
            <div class={{ "v2-beat-cite": true, "is-confused": c().kind === "confused" }}>
              <div class="v2-beat-cite-quote">
                <Show when={c().kind === "confused"}>
                  <span class="v2-cite-flag">Didn't follow</span>
                </Show>
                <span class="v2-beat-cite-text">{inline(c().text)}</span>
              </div>
              <Show when={c().comment.trim().length > 0}>
                <div class="v2-beat-cite-comment">{c().comment}</div>
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

function AddedUnitsList(props: {
  items?: readonly AddedUnit[] | undefined;
  removingId: string | null;
  onUndo: (u: AddedUnit) => void;
  foldable?: boolean | undefined;
}) {
  const practice = useContext(PracticeContext);
  const canFold = () => Boolean(props.foldable) && (props.items?.length ?? 0) >= 2;
  const [folded, setFolded] = createSignal(canFold());
  const [userToggled, setUserToggled] = createSignal(false);

  createEffect(
    () => canFold(),
    (nowFoldable) => {
      if (!nowFoldable) {
        setFolded(false);
        setUserToggled(false);
      } else if (!userToggled()) {
        setFolded(true);
      }
    },
  );

  const isFolded = () => canFold() && folded();
  const activeCount = () => {
    const items = props.items ?? [];
    return items.filter((u) => !practice.state.removedUnits[u.unit_id]).length;
  };
  const summaryLabel = () => {
    const total = props.items?.length ?? 0;
    const active = activeCount();
    if (active === 0) return `Removed ${total} from practice`;
    return `Added ${active} to practice`;
  };

  return (
    <Show when={props.items && props.items.length > 0}>
      <div class={{ "v2-added-list": true, "is-collapsed": isFolded() }}>
        <Show when={canFold()}>
          <button
            type="button"
            class="v2-added-fold"
            aria-expanded={isFolded() ? "false" : "true"}
            onClick={() => {
              setUserToggled(true);
              setFolded((v) => !v);
            }}
          >
            <FoldChevron />
            <span>{summaryLabel()}</span>
          </button>
        </Show>
        <Show when={!isFolded()}>
          <For each={props.items ?? []} keyed={(u) => u.unit_id}>
            {(u) => {
              const removed = () => Boolean(practice.state.removedUnits[u().unit_id]);
              return (
                <div class={{ "v2-added-row": true, "is-removed": removed() }}>
                  <div class="v2-added-head">
                    <span class="v2-added-tag">{removed() ? "Removed" : u().observe_only ? "Added move" : "Added to practice"}</span>
                    <Show when={!removed()}>
                      <button
                        type="button"
                        class="v2-added-undo"
                        disabled={props.removingId === u().unit_id}
                        onClick={() => props.onUndo(u())}
                      >
                        Remove
                      </button>
                    </Show>
                  </div>
                  <div class="v2-added-text">{inline(u().text)}</div>
                </div>
              );
            }}
          </For>
        </Show>
      </div>
    </Show>
  );
}

/** Sentinel `picked_id` for a check the learner settled with "I don't know" (no choice picked). */
const CHECK_IDK_ID = "__idk__";
const CHECK_IDK_TEXT = "I don't know";

/** Thin-stroke disclosure chevron (points right; CSS rotates it for the open / collapse states). */
function FoldChevron() {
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

function normalizeBeatChecks(checks?: readonly ExploreCheck[], legacyCheck?: ExploreCheck): ExploreCheck[] {
  const raw = checks && checks.length > 0 ? checks : legacyCheck ? [legacyCheck] : [];
  return raw.map((c, i) => (c.id ? c : { ...c, id: `c${i + 1}` }));
}

function normalizeExploreBranch(b: string | ExploreBranch): ExploreBranch {
  return typeof b === "string" ? { title: b } : b;
}

function beatCheckResultFor(
  checkResults: Record<string, ExploreCheckResult & { sent?: boolean }> | undefined,
  legacyResult: ExploreCheckResult | undefined,
  checkId: string,
  idx: number,
): (ExploreCheckResult & { sent?: boolean }) | undefined {
  if (checkResults && checkResults[checkId]) return checkResults[checkId];
  if (idx === 0 && legacyResult) return legacyResult;
  return undefined;
}

interface CapturedCheckResult {
  beatIdx: number;
  checkId: string | null; // null = legacy beat.checkResult
  result: ExploreCheckResult;
}

function collectUnsentCheckResults(beats: readonly Beat[]): CapturedCheckResult[] {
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
  return out;
}

function markCapturedCheckResultsSent(beats: Beat[], captured: readonly CapturedCheckResult[]): void {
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
function buildAskWhyPrompt(
  picked: ExploreCheckChoice | null,
  correctChoice: ExploreCheckChoice | null,
): string | null {
  if (picked && correctChoice) return `Why is "${correctChoice.text}" right rather than "${picked.text}"?`;
  if (correctChoice) return `Why is "${correctChoice.text}" right?`;
  if (picked) return `Can you explain why "${picked.text}" wasn't right?`;
  return null;
}

function parseAskWhy(user: string): { right?: string; picked?: string } | null {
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

function neutralWhy(why: string): string {
  const reason = why.trim().replace(WHY_VERDICT_LEAD_RE, "");
  if (!reason) return "This is the right answer.";
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

function LearnerSaid(props: { text: string; onDblClick?: (() => void) | undefined }) {
  const ask = createMemo(() => parseAskWhy(props.text));
  return (
    <Show
      when={ask()}
      fallback={
        <div class="v2-beat-said" onDblClick={props.onDblClick}>
          {learnerInline(props.text)}
        </div>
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

function WorkedSolutionCard(props: { steps?: readonly string[] | undefined; resetKey: string }) {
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

/**
 * Shared Exploration & Post-Rep turn affordances:
 * 1. The check deck (`checks[]`) inside `.v2-exp-check`: a flush-left stepper of pips switches between
 *    checks, only the active check is rendered so the card hugs its content, and every check with
 *    choices offers "I don't know" until it is settled.
 * 2. Full-width ruled branches list (`branches[]` with title + 1-line detail) on the latest settled beat.
 */
const CHECK_DIFFICULTY_LABEL: Record<ExploreCheckDifficulty, string> = {
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
};

function ExploreTurnAffordances(props: {
  check?: ExploreCheck | undefined;
  checkContext?: string | undefined;
  checks?: readonly ExploreCheck[] | undefined;
  checkResult?: ExploreCheckResult | undefined;
  checkResults?: Record<string, ExploreCheckResult & { sent?: boolean }> | undefined;
  branches?: readonly (string | ExploreBranch)[] | undefined;
  laterBeats?: readonly Beat[] | undefined;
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
  const laterBeatForPrompt = (promptText: string): Beat | undefined => {
    const want = promptText.trim();
    return (props.laterBeats ?? []).find((b) => !isFailedBeat(b) && b.user.trim() === want);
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
  let prevLaterCount = props.laterBeats?.length ?? 0;
  createEffect(
    () => props.laterBeats?.length ?? 0,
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

  const nextUnansweredIndex = (fromIdx: number): number | null => {
    const list = deck();
    const n = list.length;
    if (n <= 1) return null;
    for (let offset = 1; offset < n; offset++) {
      const idx = (fromIdx + offset) % n;
      const c = list[idx]!;
      if (!resultFor(c, idx)?.picked_id) return idx;
    }
    return null;
  };

  /** After a keyboard answer, park focus on that check's tab so the arrow keys move on to the next one. */
  const focusAfterKeyboardAnswer = (answeredIdx: number) => {
    requestAnimationFrame(() => {
      const tab = tabRefs[answeredIdx];
      if (tab?.isConnected) tab.focus();
    });
  };

  /** "I don't know" leaves the card once used, so focus always moves somewhere that stays inside it. */
  const settleDontKnow = (chk: ExploreCheck, idx: number) => {
    props.onDontKnow(chk, idx);
    requestAnimationFrame(() => {
      const tab = tabRefs[idx];
      if (tab?.isConnected) tab.focus();
      else cardEl?.querySelector<HTMLButtonElement>(".v2-exp-choice.is-correct")?.focus();
    });
  };

  const handleCardKeyDown = (e: KeyboardEvent) => {
    if (isFolded()) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.repeat) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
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
              class={{ "v2-exp-check": true, "is-deck": isDeck(), "is-collapsed": isFolded() }}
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

                <div id={deckBodyId} class="v2-exp-deck-body">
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
                        if (picked) return picked.why;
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
                                  class={{ "v2-exp-check-why": true, "is-right": isRight() }}
                                  data-citable="true"
                                >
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

export function DrillView() {
  const practice = useContext(PracticeContext);

  // Local transient UI state only (all persistent session state lives in PracticeStore).
  const [loading, setLoading] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [postBusy, setPostBusy] = createSignal(false);
  const [exiting, setExiting] = createSignal(false);
  const [removingId, setRemovingId] = createSignal<string | null>(null);
  const [overriding, setOverriding] = createSignal(false);
  const [bumpOpen, setBumpOpen] = createSignal(false);
  const [previewDelayMs, setPreviewDelayMs] = createSignal<number | null>(null);
  const [editingBeatIdx, setEditingBeatIdx] = createSignal<number | null>(null);
  const [editDraft, setEditDraft] = createSignal("");
  const [blankValues, setBlankValues] = createSignal<string[]>([]);
  const [tidying, setTidying] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [mcqSubmitting, setMcqSubmitting] = createSignal<string | null>(null);
  const [mcqError, setMcqError] = createSignal<string | null>(null);
  const [gateHoldingChoiceId, setGateHoldingChoiceId] = createSignal<string | null>(null);
  const [gatePeekOpen, setGatePeekOpen] = createSignal(false);
  const [gateContinuing, setGateContinuing] = createSignal(false);
  const [gateJustOpened, setGateJustOpened] = createSignal(false);
  const [gateAnnouncement, setGateAnnouncement] = createSignal("");
  let gateHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let mcqPointerDown: { x: number; y: number; hadSelection: boolean } | null = null;

  // Selection-based citations & quiet "+ Map" pin (T3 Code-style floating pill on text selection)
  const [citePill, setCitePill] = createSignal<CitePillState | null>(null);
  const [citeEditor, setCiteEditor] = createSignal<CiteEditorState | null>(null);
  const [citeComment, setCiteComment] = createSignal("");
  const [pinningMap, setPinningMap] = createSignal(false);
  const [pinnedMap, setPinnedMap] = createSignal(false);
  const [manualAddedIds, setManualAddedIds] = createSignal<string[]>([]);

  // Active stage accessors backed directly by PracticeStore (fine-grained, single source of truth).
  const isExplore = () => practice.state.stage.kind === "explore";
  const isSittingDone = () => practice.state.stage.kind === "sitting-done";
  const activeExploration = () => practice.currentExploration();
  const isExploreMode = () => isExplore() || Boolean(activeExploration());
  const activeFrontier = () => practice.currentFrontier();
  const isNonUnit = () => isExplore() || isSittingDone() || Boolean(activeExploration()) || Boolean(activeFrontier());
  const activeUnitId = () => (practice.state.stage.kind === "unit" ? practice.state.stage.unitId : null);
  const sessionKey = () => practice.stageKey();
  const unitSession = () => (isExplore() ? undefined : practice.state.sessions[sessionKey()]);

  const rep = () => (isNonUnit() ? null : (unitSession()?.rep ?? null));
  const beats = () => (isExplore() ? practice.state.explore.beats : (unitSession()?.beats ?? []));
  const postBeats = () => (isNonUnit() ? [] : (unitSession()?.postBeats ?? []));
  const draft = () => (isExplore() ? practice.state.explore.draft : (unitSession()?.draft ?? ""));
  const postInput = () => (isNonUnit() ? "" : (unitSession()?.postInput ?? ""));
  const citations = () => (isExplore() ? practice.state.explore.citations : (unitSession()?.citations ?? []));
  const passedVerdict = () => (isNonUnit() ? null : (unitSession()?.passedVerdict ?? null));
  const overridden = () => (isNonUnit() ? false : Boolean(unitSession()?.overridden));

  // Bounded multiple-choice rep (standalone or Stage 1 preliminary gate): one-tap submit + explicit IDK.
  const mcqChoices = () => (rep()?.modality === "mcq" ? (rep()?.mcq?.choices ?? []) : []);
  const isMcq = () => mcqChoices().length > 0;
  const isPreliminaryGate = () => isMcq() && rep()?.mcq?.role === "preliminary";
  const foldedGate = () => (!isMcq() ? (rep()?.gate_summary ?? null) : null);
  const mcqOpen = () => isMcq() && !passedVerdict()?.ok && gateHoldingChoiceId() === null;
  const mcqResult = () => (isMcq() ? (passedVerdict()?.mcq_result ?? null) : null);
  const mcqSelectedId = () =>
    gateHoldingChoiceId() ??
    mcqResult()?.selected_choice_id ??
    (mcqSubmitting() && mcqSubmitting() !== "__idk__" ? mcqSubmitting() : null) ??
    (mcqOpen() ? (unitSession()?.mcqSelectedChoiceId ?? null) : null);
  const exploreAddedIds = createMemo(() => {
    const ids = new Set<string>();
    if (!isExploreMode() && !activeFrontier()) return ids;
    const exp = activeExploration();
    if (exp?.crystallized_units) {
      for (const u of exp.crystallized_units) {
        if (!practice.state.removedUnits[u.unit_id]) ids.add(u.unit_id);
      }
    }
    for (const b of beats()) {
      if (!b.added) continue;
      for (const u of b.added) {
        if (!practice.state.removedUnits[u.unit_id]) ids.add(u.unit_id);
      }
    }
    for (const id of manualAddedIds()) {
      if (!practice.state.removedUnits[id]) ids.add(id);
    }
    return ids;
  });
  const dueFromExplore = createMemo(() => {
    const ids = exploreAddedIds();
    if (ids.size === 0) return [];
    return practice.state.queue.filter(
      (u) => u.due && !practice.state.sittingCompletedIds[u.unit_id] && ids.has(u.unit_id),
    );
  });

  // Mutators targeting the current stage (or an explicitly captured ownerKey for async requests).
  const setDraftFor = (key: string, value: string) => {
    if (key === "__explore__") practice.updateExplore((d) => { d.draft = value; });
    else practice.updateUnitSession(key, (d) => { d.draft = value; });
  };
  const setPostInputFor = (key: string, value: string) => {
    if (key === "__explore__") return;
    practice.updateUnitSession(key, (d) => { d.postInput = value; });
  };
  const updateCitationsFor = (key: string, fn: (list: Citation[]) => void) => {
    if (key === "__explore__") practice.updateExplore((d) => fn(d.citations));
    else practice.updateUnitSession(key, (d) => fn(d.citations));
  };

  // Request & active-effort timer ownership (measures typing effort, not reading or coach waits).
  const IDLE_CUTOFF_MS = 15_000;
  const [crystallizing, setCrystallizing] = createSignal(false);
  const [branchingExplore, setBranchingExplore] = createSignal(false);

  let activeMs = 0;
  let lastActivityAt = 0;
  let loadSeq = 0;
  let loadAbort: AbortController | null = null;
  let activeAbort: AbortController | null = null;
  let activeTurnRef: { attemptId: string; turnId: string } | null = null;
  let postAbort: AbortController | null = null;
  const autoResumedTurnKeys = new Set<string>();
  let deckInteractSeq = 0;
  const noteDeckInteract = () => {
    deckInteractSeq += 1;
  };
  const isInteractingWithDeckSince = (seqAtStart: number): boolean => {
    if (deckInteractSeq > seqAtStart) return true;
    const active = document.activeElement as HTMLElement | null;
    return Boolean(active?.closest(".v2-exp-check"));
  };
  let advanceTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  // Choosing an option involves no typing, so an MCQ rep is timed from when its card was shown.
  const MCQ_LATENCY_CAP_MS = 10 * 60_000;
  let mcqShownAt = 0;

  const recordActivity = () => {
    if (busy() || passedVerdict()?.ok) return;
    const now = Date.now();
    if (lastActivityAt > 0) {
      const delta = now - lastActivityAt;
      if (delta > 0 && delta <= IDLE_CUTOFF_MS) activeMs += delta;
      else if (delta > IDLE_CUTOFF_MS) activeMs += 1500;
    } else {
      activeMs += 1000;
    }
    lastActivityAt = now;
  };

  const pauseActivity = () => {
    lastActivityAt = 0;
  };

  const currentActiveLatencyMs = (): number | null => {
    if (activeMs <= 0) return null;
    return Math.max(500, Math.round(activeMs));
  };

  const ensureAttemptId = (ownerKey: string): string => {
    const existing = practice.state.sessions[ownerKey]?.attemptId;
    if (existing) return existing;
    const id = uuidv7();
    practice.updateUnitSession(ownerKey, (d) => {
      d.attemptId = id;
    });
    return id;
  };

  // DOM refs
  let stageEl!: HTMLDivElement;
  let textarea!: HTMLTextAreaElement;
  let editTextarea!: HTMLTextAreaElement;
  let postInputEl!: HTMLInputElement;
  let mcqClarifyEl: HTMLInputElement | undefined;
  let mcqStageEl: HTMLDivElement | undefined;
  let mcqVerdictEl: HTMLDivElement | undefined;
  let mcqOptionEls: (HTMLDivElement | undefined)[] = [];
  let blankEls: (HTMLSpanElement | undefined)[] = [];
  let citeTextarea!: HTMLTextAreaElement;
  let padEl!: HTMLDivElement;
  const autoGrow = () => {
    if (!textarea) return;
    const minH = beats().length > 0 ? 36 : isExploreMode() ? 72 : 120;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(360, Math.max(minH, textarea.scrollHeight))}px`;
  };

  const scrollPadIntoView = () => {
    requestAnimationFrame(() => {
      padEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      textarea?.focus();
    });
  };

  const clearAdvanceTimer = () => {
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    setExiting(false);
  };

  const focusComposer = () => {
    if (passedVerdict()?.ok) postInputEl?.focus();
    else if (isMcq()) mcqClarifyEl?.focus();
    else textarea?.focus();
  };

  const cancelPending = () => {
    // Explicitly cancel server-side canonical turn (passive phone lock/reload leaves it running to finish cleanly).
    if (activeTurnRef) {
      cancelDrillTurn(activeTurnRef.attemptId, activeTurnRef.turnId);
      activeTurnRef = null;
    }
    // Only abort — let `submitBeat`'s `finally` release `busy` cleanly when identity matches.
    activeAbort?.abort();
    if (!isMcq()) requestAnimationFrame(() => textarea?.focus());
  };

  const cancelPostPending = () => {
    // Only abort — never null `postAbort` here so `finally` always releases `postBusy`.
    postAbort?.abort();
  };

  const resetTransient = () => {
    loadAbort?.abort();
    loadAbort = null;
    loadSeq++;
    activeTurnRef = null;
    activeAbort?.abort();
    postAbort?.abort();
    clearAdvanceTimer();
    setBusy(false);
    setPostBusy(false);
    setEditingBeatIdx(null);
    setEditDraft("");
    setBlankValues([]);
    blankEls = [];
    setCitePill(null);
    setCiteEditor(null);
    setCiteComment("");
    setPinningMap(false);
    setPinnedMap(false);
    setBumpOpen(false);
    setPreviewDelayMs(null);
    setManualAddedIds([]);
    setError(null);
    setMcqSubmitting(null);
    setMcqError(null);
    if (gateHoldTimer) {
      clearTimeout(gateHoldTimer);
      gateHoldTimer = null;
    }
    setGateHoldingChoiceId(null);
    setGatePeekOpen(false);
    setGateContinuing(false);
    setGateJustOpened(false);
    setGateAnnouncement("");
    mcqPointerDown = null;
    mcqOptionEls = [];
  };

  const transitionToNext = () => {
    if (exiting()) return;
    const curId = rep()?.unit_id ?? activeUnitId();
    clearAdvanceTimer();
    setExiting(true);
    advanceTimer = setTimeout(() => {
      advanceTimer = null;
      if (disposed) return;
      setExiting(false);
      practice.advanceFromUnit(curId);
    }, 180);
  };

  const loadUnit = async (unitId: string) => {
    // Always invalidate any in-flight unit fetch BEFORE checking cache (fixes slow-A -> cached-B race).
    resetTransient();
    const seq = loadSeq;
    const existing = practice.state.sessions[unitId];
    activeMs = existing?.activeMs ?? 0;
    lastActivityAt = 0;
    if (existing?.rep && sessionHasWork(existing)) {
      practice.rememberPrompt(unitId, existing.rep.prompt);
      // Clean up any untouched raw-TeX or mobile starter previously pre-filled into the draft.
      if (
        existing.rep.starter &&
        shouldPinStarterAbovePad(existing.rep.starter) &&
        existing.beats.length === 0 &&
        !existing.passedVerdict &&
        existing.draft.trim() === existing.rep.starter.trim()
      ) {
        practice.updateUnitSession(unitId, (d) => {
          d.draft = "";
        });
      }
      setLoading(false);
      mcqShownAt = Date.now();
      // A choice card has no text field to land in: leave focus alone so 1-4 work straight away.
      if (!existing.passedVerdict?.ok && existing.rep.modality !== "mcq") {
        requestAnimationFrame(() => {
          autoGrow();
          if (!isTouchDevice()) textarea?.focus();
        });
      }
      return;
    }

    const ctrl = new AbortController();
    loadAbort = ctrl;
    setLoading(true);
    try {
      const upcomingIds = practice
        .dueQueue()
        .filter((u) => u.unit_id !== unitId)
        .slice(0, 4)
        .map((u) => u.unit_id);
      const isCompactViewport = typeof matchMedia === "function" && matchMedia("(max-width: 900px)").matches;
      const res = await fetchNextDrill(
        {
          unitId,
          sittingId: practice.state.sittingId,
          sittingSize: practice.state.sittingIds.length,
          compact: isCompactViewport,
          manual: practice.isManualPractice(unitId),
          retry: practice.isRetryUnit(unitId),
          nextIds: upcomingIds,
        },
        ctrl.signal,
      );
      if (disposed || seq !== loadSeq || ctrl.signal.aborted || practice.stageKey() !== unitId) return;
      const issuedMcq = res.rep?.modality === "mcq";
      if (res.rep) {
        practice.rememberPrompt(unitId, res.rep.prompt);
        practice.updateUnitSession(unitId, (d) => {
          d.scheduler = res.scheduler;
          d.rep = res.rep;
          if (res.rep?.attempt_id) d.attemptId = res.rep.attempt_id;
          if (typeof res.rep?.revision === "number") d.revision = res.rep.revision;
          if (issuedMcq && !res.rep?.mcq?.choices.some((c) => c.id === d.mcqSelectedChoiceId)) {
            d.mcqSelectedChoiceId = null;
          }
          if (
            !issuedMcq &&
            res.rep?.starter &&
            !shouldPinStarterAbovePad(res.rep.starter) &&
            !d.draft.trim() &&
            d.beats.length === 0 &&
            !d.passedVerdict
          ) {
            d.draft = res.rep.starter;
          }
        });
      }
      activeMs = practice.state.sessions[unitId]?.activeMs ?? 0;
      lastActivityAt = 0;
      mcqShownAt = Date.now();
      if (!issuedMcq) {
        requestAnimationFrame(() => {
          autoGrow();
          if (!isTouchDevice()) textarea?.focus();
        });
      }
    } catch (e) {
      if (disposed || seq !== loadSeq || ctrl.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Could not load prompt.");
    } finally {
      if (loadAbort === ctrl) loadAbort = null;
      if (!disposed && seq === loadSeq) setLoading(false);
    }
  };

  // Stage transition effect: tracks ONLY the stable discriminated stageKey + explicit reloadNonce.
  // Never fires on same-ID frontier refreshes or queue metric updates.
  createEffect(
    () => [practice.stageKey(), practice.reloadNonce()] as const,
    ([key]) => {
      if (key === "__explore__" || key.startsWith("briefing:") || key.startsWith("explore:")) {
        resetTransient();
        setLoading(false);
        activeMs = 0;
        lastActivityAt = 0;
        requestAnimationFrame(() => {
          autoGrow();
          textarea?.focus();
        });
        return;
      }
      void loadUnit(key);
    },
  );

  // Selection-based citation machinery
  const findCitable = (node: Node | null): Element | null => {
    let cur: Node | null = node;
    while (cur && cur !== stageEl) {
      if (cur.nodeType === 1 && (cur as Element).getAttribute("data-citable") === "true") {
        return cur as Element;
      }
      cur = cur.parentNode;
    }
    return null;
  };

  const clearSelectedMath = () => {
    if (!stageEl) return;
    stageEl.querySelectorAll(".myl-math.is-selected").forEach((el) => el.classList.remove("is-selected"));
  };

  const syncSelectedMath = () => {
    if (!stageEl) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      clearSelectedMath();
      return;
    }
    const range = sel.getRangeAt(0);
    for (const el of stageEl.querySelectorAll(".myl-math")) {
      const startIn =
        el.contains(range.startContainer) &&
        !(range.startContainer === el && range.startOffset === el.childNodes.length);
      const endIn =
        el.contains(range.endContainer) &&
        !(range.endContainer === el && range.endOffset === 0);
      let hit = startIn || endIn;
      if (!hit && range.intersectsNode(el)) {
        try {
          hit = range.comparePoint(el, 0) === 0 && range.comparePoint(el, el.childNodes.length) === 0;
        } catch {
          hit = false;
        }
      }
      el.classList.toggle("is-selected", hit);
    }
  };

  const updateSelectionPill = () => {
    syncSelectedMath();
    if (citeEditor() || !stageEl) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setCitePill(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!findCitable(range.startContainer) || !findCitable(range.endContainer)) {
      setCitePill(null);
      return;
    }
    const text = extractSelectionText(range);
    if (!text) {
      setCitePill(null);
      return;
    }
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 4);
    const rect = rects.at(-1) ?? range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setCitePill(null);
      return;
    }
    const left = Math.min(window.innerWidth - 116, Math.max(116, rect.left + rect.width / 2));
    const below = rect.bottom + 10;
    const top = below > window.innerHeight - 48 ? Math.max(12, rect.top - 38) : below;
    setPinnedMap(false);
    setCitePill({ text, top, left });
  };

  const addConfusedCite = () => {
    const pill = citePill();
    if (!pill) return;
    const key = sessionKey();
    updateCitationsFor(key, (list) => {
      list.push({ id: uuidv7(), kind: "confused", text: pill.text, comment: "" });
    });
    setCitePill(null);
    setCiteEditor(null);
    clearSelectedMath();
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(focusComposer);
  };

  const pinSelectionToMap = async () => {
    const pill = citePill();
    if (!pill || pinningMap() || pinnedMap()) return;
    setPinningMap(true);
    try {
      const topic = activeExploration()?.title ?? activeFrontier()?.title ?? null;
      const created = await createQuickUnit({ text: pill.text, topic, told: true });
      if (disposed) return;
      setManualAddedIds((prev) => (prev.includes(created.unit_id) ? prev : [...prev, created.unit_id]));
      setPinnedMap(true);
      void practice.refreshQueue({ preserveOrder: true });
      setTimeout(() => {
        if (disposed) return;
        setCitePill(null);
        setPinnedMap(false);
        clearSelectedMath();
        window.getSelection()?.removeAllRanges();
      }, 750);
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : "Could not add to map.");
    } finally {
      if (!disposed) setPinningMap(false);
    }
  };

  const openNewCiteEditor = () => {
    const pill = citePill();
    if (!pill) return;
    const popW = Math.min(380, window.innerWidth - 32);
    const left = Math.min(window.innerWidth - popW - 16, Math.max(16, pill.left - popW / 2));
    const top = pill.top + 175 > window.innerHeight ? Math.max(16, pill.top - 178) : pill.top + 4;
    setCiteComment("");
    setCitePill(null);
    setCiteEditor({ mode: "new", text: pill.text, top, left });
    requestAnimationFrame(() => citeTextarea?.focus());
  };

  const openEditCiteEditor = (c: Citation, anchorEl: HTMLElement) => {
    const r = anchorEl.getBoundingClientRect();
    const popW = Math.min(380, window.innerWidth - 32);
    const left = Math.min(window.innerWidth - popW - 16, Math.max(16, r.left));
    const above = r.top - 174;
    const top = above >= 16 ? above : Math.min(window.innerHeight - 176, r.bottom + 8);
    setCitePill(null);
    setCiteComment(c.comment);
    setCiteEditor({ mode: "edit", id: c.id, text: c.text, top, left });
    requestAnimationFrame(() => {
      if (!citeTextarea) return;
      citeTextarea.focus();
      const len = citeTextarea.value.length;
      citeTextarea.setSelectionRange(len, len);
    });
  };

  const saveCitation = () => {
    const ed = citeEditor();
    if (!ed) return;
    const comment = citeComment().trim();
    const key = sessionKey();
    if (ed.mode === "new") {
      updateCitationsFor(key, (list) => {
        list.push({ id: uuidv7(), text: ed.text, comment });
      });
    } else {
      updateCitationsFor(key, (list) => {
        const item = list.find((x) => x.id === ed.id);
        if (item) item.comment = comment;
      });
    }
    setCiteEditor(null);
    setCiteComment("");
    clearSelectedMath();
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(focusComposer);
  };

  const cancelCitation = () => {
    setCiteEditor(null);
    setCiteComment("");
    clearSelectedMath();
  };

  const removeCitation = (id: string) => {
    updateCitationsFor(sessionKey(), (list) => {
      const idx = list.findIndex((x) => x.id === id);
      if (idx >= 0) list.splice(idx, 1);
    });
    const ed = citeEditor();
    if (ed?.mode === "edit" && ed.id === id) setCiteEditor(null);
  };

  onSettled(() => {
    const onResize = () => {
      setCitePill(null);
    };
    const onScroll = () => {
      if (citePill()) setCitePill(null);
    };
    const onMouseUp = () => {
      requestAnimationFrame(updateSelectionPill);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
        requestAnimationFrame(updateSelectionPill);
      }
    };
    const onSelectionChange = () => {
      syncSelectedMath();
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setCitePill(null);
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".v2-cite-pill, .v2-cite-pop")) return;
      if (citePill()) setCitePill(null);
      if (citeEditor()) setCiteEditor(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (practice.state.stage.kind === "progress") return;
      if (citeEditor()) {
        if (e.key === "Escape") {
          e.preventDefault();
          cancelCitation();
        }
        return;
      }
      if (e.key === "Escape" && editingBeatIdx() !== null) {
        e.preventDefault();
        setEditingBeatIdx(null);
        setEditDraft("");
        return;
      }
      if (e.key === "Escape" && busy()) {
        e.preventDefault();
        cancelPending();
      } else if (e.key === "Escape" && postBusy()) {
        e.preventDefault();
        cancelPostPending();
      } else if (passedVerdict()?.ok && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (postInput().trim().length > 0 || citations().length > 0) void sendPostFollowUp();
        else transitionToNext();
      } else if (mcqOpen()) {
        handleMcqKey(e);
      }
    };
    const onWakeResume = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      // Allow a fresh re-attach attempt after a mobile background/network disconnect settles.
      const last = snapshot(beats()).at(-1);
      if (last?.failed && last.turnId) {
        autoResumedTurnKeys.delete(`${sessionKey()}:${last.turnId}`);
      }
      setTimeout(() => maybeResumeInterruptedTurn(), 200);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("visibilitychange", onWakeResume);
    window.addEventListener("online", onWakeResume);
    window.addEventListener("keydown", onKey);
    return () => {
      disposed = true;
      loadAbort?.abort();
      activeAbort?.abort();
      postAbort?.abort();
      clearAdvanceTimer();
      if (gateHoldTimer) {
        clearTimeout(gateHoldTimer);
        gateHoldTimer = null;
      }
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("visibilitychange", onWakeResume);
      window.removeEventListener("online", onWakeResume);
      window.removeEventListener("keydown", onKey);
    };
  });

  const canSubmit = () => {
    if (busy()) return false;
    if (!isNonUnit() && passedVerdict()?.ok) return false;
    return draft().trim().length > 0 || citations().length > 0;
  };

  const hasSubmittedBlanks = createMemo(() => {
    const starter = rep()?.starter;
    if (!starter) return false;
    const anchor = starterAnchorLine(starter);
    return beats().some((b) => {
      if (isFailedBeat(b)) return false;
      if (b.kind === "starter") return true;
      if (b.kind === "clarify") return false;
      const u = b.user.trim();
      if (!u) return false;
      if (u === "Show answer.") return true;
      return Boolean(anchor && u.includes(anchor));
    });
  });

  const activeBlanks = createMemo(() => {
    if (isNonUnit() || passedVerdict()?.ok || editingBeatIdx() !== null || hasSubmittedBlanks()) return null;
    const starter = rep()?.starter;
    if (!starter || countStarterBlanks(starter) === 0) return null;
    return {
      starter,
      parsed: parseStarterBlanks(starter),
      isProse: isRenderedStarter(starter),
    };
  });

  const setBlankValue = (index: number, value: string) => {
    setBlankValues((prev) => {
      const next = prev.slice();
      next[index] = value;
      return next;
    });
  };

  const filledBlankCount = () => blankValues().filter((v) => v && v.trim().length > 0).length;

  const canSubmitBlanks = () => {
    if (busy() || !activeBlanks()) return false;
    return filledBlankCount() > 0 || draft().trim().length > 0 || citations().length > 0;
  };

  const submitFillableBlanks = async () => {
    const b = activeBlanks();
    if (!b || !canSubmitBlanks()) return;
    if (filledBlankCount() > 0) {
      const note = draft().trim();
      const text = assembleFilledStarter(b.starter, blankValues(), note);
      if (note) setDraftFor(sessionKey(), "");
      await submitBeat(text, { submittedStarter: true });
      return;
    }
    // No blanks filled yet: send the learner's derivation/notes while keeping the blanks card open.
    await submitBeat();
  };

  const triggerComplete = (
    ownerKey: string,
    res: CheckDrillResponse,
    finalUser: string,
    finalCitations: Citation[],
    finalSketch: string | null,
    replaceIdx?: number,
    beatKind?: Beat["kind"],
  ) => {
    const passedBeat: Beat = {
      user: finalUser,
      ...(beatKind ? { kind: beatKind } : {}),
      ...(finalCitations.length > 0 ? { citations: finalCitations } : {}),
      sketch: finalSketch,
      coach: res.message,
      ...(res.annotations && res.annotations.length > 0 ? { annotations: res.annotations } : {}),
      ...(res.added_units && res.added_units.length > 0 ? { added: res.added_units } : {}),
    };
    practice.updateUnitSession(ownerKey, (d) => {
      if (typeof replaceIdx === "number" && replaceIdx >= 0 && replaceIdx < d.beats.length) {
        d.beats[replaceIdx] = passedBeat;
        // Drop any trailing failed beats after a retried pass so the pass is cleanly last
        if (replaceIdx < d.beats.length - 1) d.beats.splice(replaceIdx + 1);
      } else {
        d.beats.push(passedBeat);
      }
      d.draft = "";
      d.citations = [];
      d.passedVerdict = res;
      d.overridden = false;
    });
    practice.markUnitCompleted(ownerKey, res.credited_unit_ids);
  };

  const updateBeatsFor = (key: string, fn: (list: Beat[]) => void) => {
    if (key === "__explore__") practice.updateExplore((d) => fn(d.beats));
    else practice.updateUnitSession(key, (d) => fn(d.beats));
  };

  // ---- Bounded MCQ: select, then Check. A tap never submits. ----
  const mcqAttemptId = () => unitSession()?.attemptId ?? rep()?.attempt_id ?? null;

  const mcqLatencyMs = (): number | null => {
    if (mcqShownAt <= 0) return null;
    const total = Math.round(activeMs + (Date.now() - mcqShownAt));
    if (total > MCQ_LATENCY_CAP_MS) return null;
    return Math.max(500, total);
  };

  const mcqFailureMessage = (e: unknown): string => {
    if (e instanceof SendError) {
      if (e.status === 409) return "This question was already answered with a different choice.";
      if (e.status >= 400 && e.status < 500 && e.message) return e.message;
    }
    return "Couldn't check that just now. Your choice is kept. Try again.";
  };

  const isEditableTarget = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));

  const onMcqOptionPointerDown = (e: PointerEvent) => {
    const sel = window.getSelection();
    const hadSelection = Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
    mcqPointerDown = { x: e.clientX, y: e.clientY, hadSelection };
  };

  const onMcqOptionClick = (e: MouseEvent, choiceId: string) => {
    if (!mcqOpen() || busy()) return;
    // Pointer guard: dragging >6px to select text, or clicking to dismiss an existing selection, never submits.
    if (mcqPointerDown) {
      const dx = e.clientX - mcqPointerDown.x;
      const dy = e.clientY - mcqPointerDown.y;
      const hadSelection = mcqPointerDown.hadSelection;
      mcqPointerDown = null;
      if (hadSelection || Math.hypot(dx, dy) > 6) return;
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim() && e.currentTarget instanceof Node && sel.containsNode(e.currentTarget, true)) {
      return;
    }
    void submitMcq("choice", choiceId);
  };

  const onMcqOptionKey = (e: KeyboardEvent, index: number) => {
    if (!mcqOpen() || busy() || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const list = mcqChoices();
    if (e.key === "Enter" || e.key === " ") {
      const cur = list[index];
      if (!cur) return;
      e.preventDefault();
      void submitMcq("choice", cur.id);
      return;
    }
    let next = -1;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (index + 1) % list.length;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (index - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    if (next < 0 || !list[next]) return;
    e.preventDefault();
    mcqOptionEls[next]?.focus();
  };

  /** Transition a preliminary gate into its paired Stage 2 production prompt inside the same slot. */
  const applyGateToProduction = (
    ownerKey: string,
    nextStage: NonNullable<CheckDrillResponse["next_stage"]>,
    localGateMeta: {
      choices: { id: string; text: string }[];
      correct_id?: string | null;
      selected_choice_id?: string | null;
      explanation?: string | null;
      why_wrong_selected?: string | null;
      worked_step?: string | null;
    },
  ) => {
    practice.updateUnitSession(ownerKey, (d) => {
      const prevRep = d.rep;
      if (!prevRep) return;
      d.attemptId = nextStage.attempt_id;
      if (typeof nextStage.revision === "number") d.revision = nextStage.revision;
      d.passedVerdict = null;
      d.overridden = false;
      d.mcqSelectedChoiceId = null;
      d.beats = [];
      d.postBeats = [];
      d.draft =
        nextStage.starter && !shouldPinStarterAbovePad(nextStage.starter)
          ? nextStage.starter
          : "";
      d.rep = {
        ...prevRep,
        attempt_id: nextStage.attempt_id,
        ...(nextStage.exercise_id ? { exercise_id: nextStage.exercise_id } : {}),
        depth: nextStage.depth,
        prompt: nextStage.prompt,
        prompt_setup: nextStage.prompt_setup ?? null,
        prompt_requests: nextStage.prompt_requests ?? null,
        modality: nextStage.modality,
        starter: nextStage.starter ?? null,
        mcq: undefined,
        gate_summary: {
          ...nextStage.gate_summary,
          choices: localGateMeta.choices,
          correct_id: localGateMeta.correct_id ?? null,
          selected_choice_id: localGateMeta.selected_choice_id ?? null,
          explanation: localGateMeta.explanation ?? null,
          why_wrong_selected: localGateMeta.why_wrong_selected ?? null,
          worked_step: localGateMeta.worked_step ?? null,
        },
      };
    });
    activeMs = 0;
    lastActivityAt = 0;
    setGateHoldingChoiceId(null);
    setGatePeekOpen(false);
    setGateJustOpened(true);
    setGateAnnouncement("Quick check passed. Full problem below.");
    if (practice.stageKey() !== ownerKey) return;
    requestAnimationFrame(() => {
      autoGrow();
      if (!isTouchDevice()) {
        const target = activeBlanks() ? blankEls[0] : textarea;
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    });
  };

  /** Settle an issued MCQ from the server's verdict. The option card carries the verdict, so no beat is added. */
  const settleMcq = (ownerKey: string, res: CheckDrillResponse) => {
    practice.updateUnitSession(ownerKey, (d) => {
      d.passedVerdict = res;
      d.overridden = false;
      d.mcqSelectedChoiceId = res.mcq_result?.selected_choice_id ?? null;
      // An unsent clarifying question carries over to the follow-up line instead of being dropped.
      if (d.draft.trim() && !d.postInput.trim()) d.postInput = d.draft;
      d.draft = "";
    });
    setMcqError(null);
    setBumpOpen(false);
    setPreviewDelayMs(null);
    practice.markUnitCompleted(ownerKey, res.credited_unit_ids);
    if (practice.stageKey() !== ownerKey) return;
    requestAnimationFrame(() => {
      mcqVerdictEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      const active = document.activeElement;
      if (!isTouchDevice() && (!active || active === document.body || stageEl.contains(active))) {
        mcqVerdictEl?.focus({ preventScroll: true });
      }
    });
  };

  const submitMcq = async (mode: "choice" | "idk", explicitChoiceId?: string) => {
    const r = rep();
    const ownerKey = sessionKey();
    if (!r || !mcqOpen() || busy()) return;
    const choiceId = mode === "choice" ? (explicitChoiceId ?? null) : null;
    if (mode === "choice" && !choiceId) return;
    const attemptId = mcqAttemptId();
    if (!attemptId) {
      setMcqError("This question didn't load fully. Reload and try again.");
      return;
    }
    const latencyMs = mcqLatencyMs();
    const frozenChoices = mcqChoices().map((c) => ({ id: c.id, text: c.text }));

    // Acknowledge tap immediately on the chosen option row.
    if (choiceId) {
      practice.updateUnitSession(ownerKey, (d) => {
        d.mcqSelectedChoiceId = choiceId;
      });
    }

    const ctrl = new AbortController();
    activeAbort = ctrl;
    setCitePill(null);
    setCiteEditor(null);
    setBusy(true);
    setMcqSubmitting(choiceId ?? "__idk__");
    setMcqError(null);
    setError(null);
    try {
      const res = await submitMcqChoice(
        {
          attempt_id: attemptId,
          unit_id: r.unit_id,
          ...(choiceId ? { choice_id: choiceId } : { idk: true }),
          latency_ms: latencyMs,
        },
        ctrl.signal,
      );
      if (disposed || ctrl.signal.aborted) return;

      // Preliminary gate PASSED: hold confirmation beat 450ms (0ms reduced motion), then fold into Stage 2!
      if (res.gate_passed && res.next_stage && choiceId) {
        const nextStage = res.next_stage;
        const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
        setGateHoldingChoiceId(choiceId);
        const complete = () => {
          gateHoldTimer = null;
          if (disposed) return;
          applyGateToProduction(ownerKey, nextStage, {
            choices: frozenChoices,
            correct_id: choiceId,
            selected_choice_id: choiceId,
          });
        };
        if (reduced) {
          complete();
        } else {
          gateHoldTimer = setTimeout(complete, 450);
        }
        return;
      }

      settleMcq(ownerKey, res);
    } catch (e) {
      if (disposed || ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
      setMcqError("Couldn't check that just now. Tap an option to try again.");
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        if (!disposed) {
          setBusy(false);
          setMcqSubmitting(null);
        }
      }
    }
  };

  const continueGateToProduction = async () => {
    const r = rep();
    const ownerKey = sessionKey();
    const attemptId = mcqAttemptId();
    const prevResult = mcqResult();
    if (!r || !attemptId || gateContinuing() || busy()) return;
    const frozenChoices = mcqChoices().map((c) => ({ id: c.id, text: c.text }));
    setGateContinuing(true);
    setMcqError(null);
    try {
      const res = await submitMcqChoice({
        attempt_id: attemptId,
        unit_id: r.unit_id,
        continue_to_production: true,
        latency_ms: null,
      });
      if (disposed || !res.next_stage) return;
      applyGateToProduction(ownerKey, res.next_stage, {
        choices: frozenChoices,
        correct_id: prevResult?.correct_id ?? null,
        selected_choice_id: prevResult?.selected_choice_id ?? null,
        explanation: prevResult?.explanation ?? null,
        why_wrong_selected: prevResult?.why_wrong_selected ?? null,
        worked_step: prevResult?.worked_step ?? null,
      });
    } catch (e) {
      if (!disposed) setMcqError(mcqFailureMessage(e));
    } finally {
      if (!disposed) setGateContinuing(false);
    }
  };

  /** Ungraded clarifying question on an open MCQ. Passing `retryIdx` re-sends a parked failed question. */
  const sendMcqClarify = async (retryIdx?: number) => {
    const r = rep();
    const ownerKey = sessionKey();
    if (!r || !mcqOpen() || busy()) return;
    const attemptId = mcqAttemptId();
    if (!attemptId) {
      setMcqError("This question didn't load fully. Reload and try again.");
      return;
    }
    const isRetry = typeof retryIdx === "number";
    const all = snapshot(beats());
    const retryTarget = isRetry ? all[retryIdx] : undefined;
    if (isRetry && !retryTarget) return;
    const question = retryTarget ? retryTarget.user : draft().trim();
    const pendingCitations: Citation[] = retryTarget ? (retryTarget.citations ?? []) : snapshot(citations());
    const payloadText = formatCitedMessage(pendingCitations, question);
    if (!payloadText) return;

    const turns: { role: "user" | "assistant"; text: string }[] = [];
    for (const b of isRetry ? all.slice(0, retryIdx) : all) {
      if (b.pending || isFailedBeat(b)) continue;
      const u = beatUserPayload(b);
      if (u) turns.push({ role: "user", text: u });
      if (b.coach) turns.push({ role: "assistant", text: b.coach });
    }
    const latencyMs = mcqLatencyMs();

    const ctrl = new AbortController();
    activeAbort = ctrl;
    setCitePill(null);
    setCiteEditor(null);
    setBusy(true);
    setMcqError(null);
    setError(null);

    const pendingId = uuidv7();
    const asBeat = (coach: string, extra?: Partial<Beat>): Beat => ({
      user: question,
      ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
      sketch: null,
      coach,
      ...extra,
    });
    const replacePending = (next: Beat | null) => {
      practice.updateUnitSession(ownerKey, (d) => {
        const idx = d.beats.findIndex((b) => b.pending && b.pendingId === pendingId);
        if (idx < 0) {
          if (next) d.beats.push(next);
        } else if (next) d.beats[idx] = next;
        else d.beats.splice(idx, 1);
      });
    };
    practice.updateUnitSession(ownerKey, (d) => {
      if (latencyMs !== null) d.activeMs = latencyMs;
      const pendingBeat = asBeat("", { pending: true, pendingId });
      if (isRetry && retryIdx < d.beats.length) {
        d.beats[retryIdx] = pendingBeat;
      } else {
        d.beats.push(pendingBeat);
        d.draft = "";
        d.citations = [];
      }
    });
    const settleFocus = () => {
      if (disposed || practice.stageKey() !== ownerKey) return;
      requestAnimationFrame(() => {
        mcqClarifyEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        if (!isTouchDevice()) mcqClarifyEl?.focus({ preventScroll: true });
      });
    };
    requestAnimationFrame(() => mcqClarifyEl?.scrollIntoView({ block: "nearest", behavior: "smooth" }));

    const restoreUnsent = () => {
      if (isRetry && retryTarget) {
        replacePending(retryTarget);
        return;
      }
      replacePending(null);
      practice.updateUnitSession(ownerKey, (d) => {
        if (!d.draft) d.draft = question;
        if (d.citations.length === 0 && pendingCitations.length > 0) d.citations.push(...pendingCitations);
      });
    };

    try {
      const res = await askDrillFollowUp(
        {
          attempt_id: attemptId,
          unit_id: r.unit_id,
          depth: "recall",
          prompt: r.prompt,
          attempt: "",
          feedback: "",
          turns,
          question: payloadText,
          latency_ms: latencyMs,
          hints_used: 0,
        },
        ctrl.signal,
        (partial) => {
          if (disposed || ctrl.signal.aborted) return;
          practice.updateUnitSession(ownerKey, (d) => {
            const target = d.beats.find((b) => b.pending && b.pendingId === pendingId);
            if (target) target.coach = partial;
          });
        },
      );
      if (disposed) return;
      if (ctrl.signal.aborted) {
        restoreUnsent();
        return;
      }
      replacePending(
        asBeat(res.message, {
          ...(res.added_units && res.added_units.length > 0 ? { added: res.added_units } : {}),
          ...(res.failed && !res.ok ? { failed: true } : {}),
        }),
      );
      if (res.added_units && res.added_units.length > 0) void practice.refreshQueue({ preserveOrder: true });
      // The server closes the attempt as revealed when the clarification gave the answer away.
      if (res.ok) settleMcq(ownerKey, res);
      else settleFocus();
    } catch (e) {
      if (disposed) return;
      if (ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
        restoreUnsent();
        settleFocus();
        return;
      }
      // Park the question as a retryable failed beat. The card stays open and selectable.
      replacePending(asBeat(e instanceof Error && e.message ? e.message : "Could not reach the tutor just now.", { failed: true }));
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  const handleMcqKey = (e: KeyboardEvent) => {
    if (busy() || e.isComposing || e.repeat) return;
    const editable = isEditableTarget(e.target);
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      if (editable) {
        // Inside the clarifying line the chord sends the question; it never submits a choice from a field.
        if (e.target === mcqClarifyEl && (draft().trim().length > 0 || citations().length > 0)) {
          e.preventDefault();
          void sendMcqClarify();
        }
      }
      return;
    }
    if (editable || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    // Match the physical digit row too, so layouts that need Shift for digits (AZERTY) still work unshifted.
    const digit = /^[1-4]$/.test(e.key) ? Number(e.key) : Number(/^Digit([1-4])$/.exec(e.code)?.[1] ?? 0);
    const choice = digit > 0 ? mcqChoices()[digit - 1] : undefined;
    if (!choice) return;
    e.preventDefault();
    void submitMcq("choice", choice.id);
  };

  const executeBeatRequest = async (opts: {
    modeExplore: boolean;
    explorationId?: string | null;
    frontier: ReturnType<typeof activeFrontier>;
    unitRep: ReturnType<typeof rep>;
    attemptId?: string;
    turnId?: string;
    expectedRevision?: number;
    latencyMs: number | null;
    priorBeats: Beat[];
    checkResults?: ExploreCheckResult[];
    payloadText: string;
    sketch: string | null;
    testMe?: boolean;
    showPivot?: boolean;
    clarify?: boolean;
    submittedStarter?: boolean;
    signal: AbortSignal;
    onDelta?: (partialText: string) => void;
    onStatus?: (label: string | null) => void;
  }): Promise<
    | {
        kind: "explore";
        message: string;
        question?: string;
        check?: ExploreCheck;
        checkContext?: string;
        checks?: ExploreCheck[];
        branches?: (string | ExploreBranch)[];
        added: AddedUnit[];
        frontier?: Frontier;
        exploration?: { id: string; title: string };
        sidecarPending?: boolean;
        demonstratedCruxes?: number[];
        failed: boolean;
      }
    | { kind: "drill"; res: CheckDrillResponse }
    | null
  > => {
    const cleanPrior = opts.priorBeats.filter((b) => !b.pending && !isFailedBeat(b));

    if (opts.modeExplore) {
      const turns: { role: "user" | "assistant"; text: string }[] = [];
      for (const b of cleanPrior) {
        const u = beatUserPayload(b);
        if (u) turns.push({ role: "user", text: u });
        const bChecks = normalizeBeatChecks(b.checks, b.check);
        const coachParts = [
          b.coach,
          b.question ?? "",
          ...bChecks.map((c) => `Check: ${c.prompt}`),
        ].filter(Boolean);
        if (coachParts.length > 0) turns.push({ role: "assistant", text: coachParts.join("\n\n") });
        const answeredLines: string[] = [];
        if (b.checkResults) {
          for (const r of Object.values(b.checkResults)) {
            const outcome = r.correct === undefined ? "" : r.correct ? " (correct)" : " (wrong)";
            answeredLines.push(`[Check answer: ${r.picked_text}${outcome}]`);
          }
        } else if (b.checkResult) {
          const outcome = b.checkResult.correct === undefined ? "" : b.checkResult.correct ? " (correct)" : " (wrong)";
          answeredLines.push(`[Check answer: ${b.checkResult.picked_text}${outcome}]`);
        }
        if (answeredLines.length > 0) turns.push({ role: "user", text: answeredLines.join("\n") });
      }
      const firstUser = cleanPrior.length > 0 ? beatUserPayload(cleanPrior[0]!) : "";
      const initial =
        cleanPrior.length === 0
          ? opts.payloadText
          : firstUser || cleanPrior[0]!.coach || opts.payloadText;
      const priorAfterFirst = cleanPrior.length === 0 ? [] : turns.slice(1);
      const res = await exploreDrill(
        {
          exploration_id: opts.explorationId ?? null,
          mode: "explore",
          initial,
          sketch_data_url: opts.sketch,
          turns: priorAfterFirst,
          ...(cleanPrior.length > 0 ? { reply: opts.payloadText } : {}),
          ...(opts.checkResults && opts.checkResults.length > 0 ? { check_results: opts.checkResults } : {}),
        },
        opts.signal,
        opts.onDelta,
        opts.onStatus,
      );
      return {
        kind: "explore",
        message: res.message,
        ...(res.question ? { question: res.question } : {}),
        ...(res.check ? { check: res.check } : {}),
        ...(res.check_context ? { checkContext: res.check_context } : {}),
        ...(res.checks && res.checks.length > 0 ? { checks: res.checks } : {}),
        ...(res.branches && res.branches.length > 0 ? { branches: res.branches } : {}),
        added: res.added_units,
        frontier: res.frontier,
        exploration: res.exploration,
        ...(res.sidecar_pending ? { sidecarPending: true } : {}),
        failed: Boolean(res.failed),
      };
    }

    if (opts.frontier) {
      const priorTurns: { role: "user" | "assistant"; text: string }[] = [];
      for (const b of cleanPrior) {
        const u = beatUserPayload(b);
        if (u) priorTurns.push({ role: "user", text: u });
        if (b.coach) priorTurns.push({ role: "assistant", text: b.coach });
      }
      const res = await respondFrontier(
        opts.frontier.id,
        {
          turns: priorTurns,
          reply: opts.payloadText,
          ...(opts.testMe ? { test_me: true } : {}),
          sketch_data_url: opts.sketch,
        },
        opts.signal,
        opts.onDelta,
        opts.onStatus,
      );
      return {
        kind: "explore",
        message: res.message,
        added: res.added_units,
        demonstratedCruxes: res.demonstrated_cruxes,
        failed: Boolean(res.failed),
      };
    }

    const r = opts.unitRep;
    if (!r) return null;

    if (opts.attemptId) {
      const intent: "clarify" | "check" | "reveal" = opts.clarify
        ? "clarify"
        : opts.showPivot
          ? "reveal"
          : "check";
      const res = await submitAttemptTurn(
        opts.attemptId,
        {
          ...(opts.turnId ? { turn_id: opts.turnId } : {}),
          ...(typeof opts.expectedRevision === "number" ? { expected_revision: opts.expectedRevision } : {}),
          ...(r.exercise_id ? { exercise_id: r.exercise_id } : {}),
          intent,
          unit_id: r.unit_id,
          depth: r.depth,
          prompt: r.prompt,
          text: opts.payloadText,
          ...(opts.submittedStarter ? { submitted_starter: true } : {}),
          ...(r.modality ? { modality: r.modality } : {}),
          ...(r.bundled_unit_ids && r.bundled_unit_ids.length > 0 ? { bundled_unit_ids: r.bundled_unit_ids } : {}),
          sketch_data_url: opts.sketch,
          latency_ms: opts.latencyMs,
          hints_used: opts.showPivot ? 1 : 0,
        },
        opts.signal,
        opts.onDelta,
        opts.onStatus,
      );
      return { kind: "drill", res };
    }

    if (cleanPrior.length === 0) {
      const res = await checkDrill(
        {
          ...(opts.attemptId ? { attempt_id: opts.attemptId } : {}),
          ...(r.exercise_id ? { exercise_id: r.exercise_id } : {}),
          unit_id: r.unit_id,
          depth: r.depth,
          prompt: r.prompt,
          attempt: opts.payloadText,
          ...(opts.showPivot ? { show_pivot: true } : {}),
          ...(opts.clarify ? { clarify: true } : {}),
          ...(opts.submittedStarter ? { submitted_starter: true } : {}),
          ...(r.modality ? { modality: r.modality } : {}),
          ...(r.bundled_unit_ids && r.bundled_unit_ids.length > 0 ? { bundled_unit_ids: r.bundled_unit_ids } : {}),
          sketch_data_url: opts.sketch,
          latency_ms: opts.latencyMs,
          hints_used: opts.showPivot ? 1 : 0,
        },
        opts.signal,
        opts.onDelta,
        opts.onStatus,
      );
      return { kind: "drill", res };
    }

    const first = cleanPrior[0]!;
    const middleTurns: { role: "user" | "assistant"; text: string }[] = [];
    for (const b of cleanPrior.slice(1)) {
      const u = beatUserPayload(b);
      if (u) middleTurns.push({ role: "user", text: u });
      if (b.coach) middleTurns.push({ role: "assistant", text: b.coach });
    }
    const res = await askDrillFollowUp(
      {
        ...(opts.attemptId ? { attempt_id: opts.attemptId } : {}),
        ...(r.exercise_id ? { exercise_id: r.exercise_id } : {}),
        unit_id: r.unit_id,
        depth: r.depth,
        prompt: r.prompt,
        attempt: beatUserPayload(first),
        feedback: first.coach,
        turns: middleTurns,
        question: opts.payloadText,
        ...(r.modality ? { modality: r.modality } : {}),
        ...(r.bundled_unit_ids && r.bundled_unit_ids.length > 0 ? { bundled_unit_ids: r.bundled_unit_ids } : {}),
        ...(opts.showPivot ? { show_pivot: true } : {}),
        ...(opts.clarify ? { clarify: true } : {}),
        ...(opts.submittedStarter ? { submitted_starter: true } : {}),
        sketch_data_url: opts.sketch,
        latency_ms: opts.latencyMs,
        hints_used: opts.showPivot ? 1 : 0,
      },
      opts.signal,
      opts.onDelta,
      opts.onStatus,
    );
    return { kind: "drill", res };
  };

  const submitBeat = async (
    overrideText?: string,
    opts?: { showPivot?: boolean; clarify?: boolean; submittedStarter?: boolean; fromDeck?: boolean },
  ) => {
    const showPivot = Boolean(opts?.showPivot);
    const clarify = Boolean(opts?.clarify);
    const submittedStarter = Boolean(opts?.submittedStarter);
    const beatKind: Beat["kind"] = clarify ? "clarify" : submittedStarter ? "starter" : undefined;
    const hasOverride = typeof overrideText === "string" && overrideText.trim().length > 0;
    if (!hasOverride && !showPivot && !canSubmit()) return;
    if ((hasOverride || showPivot) && (busy() || (!isNonUnit() && passedVerdict()?.ok))) return;
    const ownerKey = sessionKey();
    const isFreshExplore = isExplore();
    const savedExp = activeExploration();
    const modeExplore = isExploreMode();
    const frontier = activeFrontier();
    const unitRep = rep();
    const prevDraft = draft().trim();
    const text = hasOverride
      ? overrideText.trim()
      : showPivot
        ? prevDraft || "Show answer."
        : prevDraft;
    const rawCitations = snapshot(citations());
    const pendingCitations: Citation[] = rawCitations;
    const payloadText = formatCitedMessage(pendingCitations, text);
    const priorBeats = snapshot(beats());
    const capturedChecks: CapturedCheckResult[] = modeExplore ? collectUnsentCheckResults(priorBeats) : [];
    const deckSeqAtStart = deckInteractSeq;
    const latencyMs = !modeExplore && !frontier ? currentActiveLatencyMs() : null;
    const attemptId = !modeExplore && !frontier && unitRep ? ensureAttemptId(ownerKey) : undefined;
    if (!clarify) pauseActivity();

    const ctrl = new AbortController();
    activeAbort = ctrl;
    setCitePill(null);
    setCiteEditor(null);
    setBusy(true);
    setError(null);

    const pendingId = uuidv7();
    const turnId = !modeExplore && !frontier ? uuidv7() : undefined;
    activeTurnRef = attemptId && turnId ? { attemptId, turnId } : null;
    const expectedRevision = !modeExplore && !frontier ? practice.state.sessions[ownerKey]?.revision : undefined;
    const pendingBeat: Beat = {
      user: text,
      ...(beatKind ? { kind: beatKind } : {}),
      ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
      coach: "",
      pending: true,
      pendingId,
      ...(turnId ? { turnId } : {}),
      ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
    };
    if (isFreshExplore) {
      practice.updateExplore((d) => {
        d.beats.push(pendingBeat);
        d.draft = "";
        d.citations = [];
      });
    } else {
      practice.updateUnitSession(ownerKey, (d) => {
        if (!clarify && latencyMs !== null) d.activeMs = latencyMs;
        d.beats.push(pendingBeat);
        if (!clarify) d.draft = "";
        d.citations = [];
      });
    }
    requestAnimationFrame(() => {
      autoGrow();
      if (!opts?.fromDeck) scrollPadIntoView();
    });

    const onDelta = (partial: string) => {
      if (disposed || ctrl.signal.aborted) return;
      updateBeatsFor(ownerKey, (list) => {
        const target = list.find((b) => b.pending && b.pendingId === pendingId);
        if (target) {
          target.coach = partial;
          if (partial.trim().length > 0) target.statusLabel = undefined;
        }
      });
    };
    const onStatus = (label: string | null) => {
      if (disposed || ctrl.signal.aborted) return;
      updateBeatsFor(ownerKey, (list) => {
        const target = list.find((b) => b.pending && b.pendingId === pendingId);
        if (target) target.statusLabel = label ?? undefined;
      });
    };

    try {
      const out = await executeBeatRequest({
        modeExplore,
        explorationId: savedExp?.id ?? null,
        frontier,
        unitRep,
        attemptId,
        turnId,
        expectedRevision,
        latencyMs,
        priorBeats,
        checkResults: capturedChecks.map((c) => c.result),
        payloadText,
        sketch: null,
        showPivot,
        clarify,
        submittedStarter,
        signal: ctrl.signal,
        onDelta,
        onStatus,
      });
      if (!out || disposed || ctrl.signal.aborted) {
        updateBeatsFor(ownerKey, (list) => {
          const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
          if (idx >= 0) list.splice(idx, 1);
        });
        if (!disposed) {
          setDraftFor(ownerKey, hasOverride ? prevDraft : text);
          if (rawCitations.length > 0) {
            updateCitationsFor(ownerKey, (list) => {
              if (list.length === 0) list.push(...rawCitations);
            });
          }
        }
        return;
      }

      if (out.kind === "explore" && out.frontier) {
        practice.resetExplore();
        practice.addFrontier(out.frontier);
        return;
      }

      if (out.kind === "drill" && typeof out.res.revision === "number") {
        practice.updateUnitSession(ownerKey, (d) => {
          d.revision = out.res.revision;
        });
      }
      if (out.kind === "drill" && out.res.ok) {
        const curBeats = snapshot(practice.state.sessions[ownerKey]?.beats ?? []);
        const idx = curBeats.findIndex((b) => b.pending && b.pendingId === pendingId);
        triggerComplete(ownerKey, out.res, text, pendingCitations, null, idx >= 0 ? idx : undefined, beatKind);
        return;
      }

      const message = out.kind === "drill" ? out.res.message : out.message;
      const question = out.kind === "explore" ? out.question : undefined;
      const check = out.kind === "explore" ? out.check : undefined;
      const checkContext = out.kind === "explore" ? out.checkContext : undefined;
      const checks = out.kind === "explore" ? out.checks : undefined;
      const branches = out.kind === "explore" ? out.branches : undefined;
      const annotations = out.kind === "drill" ? out.res.annotations : undefined;
      const added = out.kind === "drill" ? out.res.added_units : out.added;
      const failed = out.kind === "drill" ? Boolean(out.res.failed) : out.failed;

      const settled: Beat = {
        user: text,
        ...(beatKind ? { kind: beatKind } : {}),
        ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
        coach: message,
        ...(question ? { question } : {}),
        ...(check ? { check } : {}),
        ...(checkContext ? { checkContext } : {}),
        ...(checks && checks.length > 0 ? { checks } : {}),
        ...(branches && branches.length > 0 ? { branches } : {}),
        ...(annotations && annotations.length > 0 ? { annotations } : {}),
        ...(added && added.length > 0 ? { added } : {}),
        ...(failed ? { failed: true } : {}),
      };
      if (out.kind === "explore" && out.exploration && isFreshExplore && !failed) {
        practice.promoteExploreToSaved(out.exploration, settled);
      } else {
        updateBeatsFor(ownerKey, (list) => {
          if (!failed && capturedChecks.length > 0) {
            markCapturedCheckResultsSent(list, capturedChecks);
          }
          const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
          if (idx >= 0) list[idx] = settled;
          else list.push(settled);
        });
      }
      if (out.kind === "explore" && frontier && out.demonstratedCruxes) {
        practice.updateFrontierDemonstrated(frontier.id, out.demonstratedCruxes);
      }
      if (added && added.length > 0) void practice.refreshQueue({ preserveOrder: true });
      if (out.kind === "explore" && out.sidecarPending && !failed) {
        const expIdForSidecar = out.exploration?.id ?? savedExp?.id;
        if (expIdForSidecar) {
          void waitExplorationSidecar(expIdForSidecar)
            .then((meta) => {
              if (disposed) return;
              if (meta.title || meta.added_units.length > 0) {
                void practice.refreshExplorations();
                if (meta.added_units.length > 0) void practice.refreshQueue({ preserveOrder: true });
              }
            })
            .catch(() => {});
        }
      }
      requestAnimationFrame(() => {
        autoGrow();
        if (!isInteractingWithDeckSince(deckSeqAtStart)) scrollPadIntoView();
      });
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      if (aborted) {
        updateBeatsFor(ownerKey, (list) => {
          const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
          if (idx >= 0) list.splice(idx, 1);
        });
        if (!disposed) {
          setDraftFor(ownerKey, hasOverride ? prevDraft : text);
          if (rawCitations.length > 0) {
            updateCitationsFor(ownerKey, (list) => {
              if (list.length === 0) list.push(...rawCitations);
            });
          }
        }
        return;
      }
      // Park the submission as a retryable failed beat so the learner never loses or re-types their work.
      const failedBeat: Beat = {
        user: text,
        ...(beatKind ? { kind: beatKind } : {}),
        ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
        ...(turnId ? { turnId } : {}),
        ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
        coach: e instanceof Error ? e.message : "Could not check that reply just now.",
        failed: true,
      };
      updateBeatsFor(ownerKey, (list) => {
        const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
        if (idx >= 0) list[idx] = failedBeat;
        else list.push(failedBeat);
      });
      requestAnimationFrame(() => {
        autoGrow();
        if (!isInteractingWithDeckSince(deckSeqAtStart)) scrollPadIntoView();
      });
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  const retryBeat = async (beatIdx: number) => {
    if (busy()) return;
    const ownerKey = sessionKey();
    const modeExplore = isExploreMode();
    const savedExp = activeExploration();
    const frontier = activeFrontier();
    const unitRep = rep();
    const allBeats = snapshot(beats());
    const target = allBeats[beatIdx];
    if (!target || target.pending) return;

    const priorBeats = allBeats.slice(0, beatIdx);
    const pendingCitations = target.citations ?? [];
    const testMe = Boolean(frontier && target.user === "Test me" && pendingCitations.length === 0 && !target.sketch);
    const payloadText = testMe ? "Test me on the core ideas." : formatCitedMessage(pendingCitations, target.user);
    const prevMsg = target.coach || "Could not check that reply just now.";
    const latencyMs = !modeExplore && !frontier ? currentActiveLatencyMs() : null;
    const attemptId = !modeExplore && !frontier && unitRep ? ensureAttemptId(ownerKey) : undefined;
    pauseActivity();

    const pendingId = uuidv7();
    const retryTurnId = !modeExplore && !frontier ? target.turnId || uuidv7() : undefined;
    const retryExpectedRevision =
      !modeExplore && !frontier
        ? typeof target.expectedRevision === "number"
          ? target.expectedRevision
          : practice.state.sessions[ownerKey]?.revision
        : undefined;
    const ctrl = new AbortController();
    activeAbort = ctrl;
    activeTurnRef = attemptId && retryTurnId ? { attemptId, turnId: retryTurnId } : null;
    setBusy(true);
    setError(null);

    updateBeatsFor(ownerKey, (list) => {
      if (list[beatIdx]) {
        list[beatIdx] = {
          ...target,
          pending: true,
          pendingId,
          ...(retryTurnId ? { turnId: retryTurnId } : {}),
          ...(typeof retryExpectedRevision === "number" ? { expectedRevision: retryExpectedRevision } : {}),
          failed: false,
          coach: "",
        };
      }
    });

    const onDelta = (partial: string) => {
      if (disposed || ctrl.signal.aborted) return;
      updateBeatsFor(ownerKey, (list) => {
        const item = list[beatIdx];
        if (item?.pending && item.pendingId === pendingId) {
          item.coach = partial;
          if (partial.trim().length > 0) item.statusLabel = undefined;
        }
      });
    };
    const onStatus = (label: string | null) => {
      if (disposed || ctrl.signal.aborted) return;
      updateBeatsFor(ownerKey, (list) => {
        const item = list[beatIdx];
        if (item?.pending && item.pendingId === pendingId) item.statusLabel = label ?? undefined;
      });
    };

    try {
      const out = await executeBeatRequest({
        modeExplore,
        explorationId: savedExp?.id ?? null,
        frontier,
        unitRep,
        attemptId,
        turnId: retryTurnId,
        expectedRevision: retryExpectedRevision,
        latencyMs,
        priorBeats,
        payloadText,
        sketch: target.sketch ?? null,
        testMe,
        clarify: target.kind === "clarify",
        submittedStarter: target.kind === "starter",
        signal: ctrl.signal,
        onDelta,
        onStatus,
      });
      if (!out || disposed || ctrl.signal.aborted) {
        updateBeatsFor(ownerKey, (list) => {
          if (list[beatIdx]?.pending) list[beatIdx] = { ...target, pending: false, failed: true, coach: prevMsg };
        });
        return;
      }

      if (out.kind === "explore" && out.frontier) {
        practice.resetExplore();
        practice.addFrontier(out.frontier);
        return;
      }

      if (out.kind === "drill" && typeof out.res.revision === "number") {
        practice.updateUnitSession(ownerKey, (d) => {
          d.revision = out.res.revision;
        });
      }
      if (out.kind === "drill" && out.res.ok) {
        triggerComplete(ownerKey, out.res, target.user, pendingCitations, target.sketch ?? null, beatIdx, target.kind);
        return;
      }

      const message = out.kind === "drill" ? out.res.message : out.message;
      const question = out.kind === "explore" ? out.question : undefined;
      const check = out.kind === "explore" ? out.check : undefined;
      const checkContext = out.kind === "explore" ? out.checkContext : undefined;
      const checks = out.kind === "explore" ? out.checks : undefined;
      const branches = out.kind === "explore" ? out.branches : undefined;
      const annotations = out.kind === "drill" ? out.res.annotations : undefined;
      const added = out.kind === "drill" ? out.res.added_units : out.added;
      const failed = out.kind === "drill" ? Boolean(out.res.failed) : out.failed;

      updateBeatsFor(ownerKey, (list) => {
        if (list[beatIdx]) {
          list[beatIdx] = {
            user: target.user,
            ...(target.kind ? { kind: target.kind } : {}),
            ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
            ...(target.sketch ? { sketch: target.sketch } : {}),
            coach: message,
            ...(question ? { question } : {}),
            ...(check ? { check } : {}),
            ...(checkContext ? { checkContext } : {}),
            ...(checks && checks.length > 0 ? { checks } : {}),
            ...(branches && branches.length > 0 ? { branches } : {}),
            ...(annotations && annotations.length > 0 ? { annotations } : {}),
            ...(added && added.length > 0 ? { added } : {}),
            ...(failed ? { failed: true } : {}),
          };
        }
      });
      if (out.kind === "explore" && frontier && out.demonstratedCruxes) {
        practice.updateFrontierDemonstrated(frontier.id, out.demonstratedCruxes);
      }
      if (added && added.length > 0) void practice.refreshQueue({ preserveOrder: true });
      if (out.kind === "explore" && out.sidecarPending && !failed) {
        const expIdForSidecar = out.exploration?.id ?? savedExp?.id;
        if (expIdForSidecar) {
          void waitExplorationSidecar(expIdForSidecar)
            .then((meta) => {
              if (disposed) return;
              if (meta.title || meta.added_units.length > 0) {
                void practice.refreshExplorations();
                if (meta.added_units.length > 0) void practice.refreshQueue({ preserveOrder: true });
              }
            })
            .catch(() => {});
        }
      }
      requestAnimationFrame(() => {
        autoGrow();
        scrollPadIntoView();
      });
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      updateBeatsFor(ownerKey, (list) => {
        if (list[beatIdx]?.pending) {
          list[beatIdx] = {
            ...target,
            pending: false,
            failed: true,
            coach: aborted ? prevMsg : e instanceof Error ? e.message : "Could not check that reply just now.",
          };
        }
      });
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  // Auto-resume a canonical drill turn that was interrupted by locking the phone or reloading the page:
  // the server keeps running detached and either replays the completed receipt immediately or
  // seamlessly re-attaches to the still-running turn stream.
  const maybeResumeInterruptedTurn = () => {
    if (disposed || busy() || isNonUnit() || passedVerdict()?.ok) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const list = snapshot(beats());
    if (list.length === 0) return;
    const lastIdx = list.length - 1;
    const last = list[lastIdx];
    if (!last || last.pending || !last.failed || !last.turnId) return;
    const msg = last.coach || "";
    if (!/interrupted|stream ended|failed to fetch|load failed|network|turn already in progress|timed out/i.test(msg)) {
      return;
    }
    const resumeKey = `${sessionKey()}:${last.turnId}`;
    if (autoResumedTurnKeys.has(resumeKey)) return;
    autoResumedTurnKeys.add(resumeKey);
    void retryBeat(lastIdx);
  };

  createEffect(
    () => [practice.state.queueLoaded, sessionKey(), beats().length, busy()] as const,
    ([loaded]) => {
      if (!loaded) return;
      maybeResumeInterruptedTurn();
    },
  );

  const autoGrowEdit = () => {
    if (!editTextarea) return;
    editTextarea.style.height = "auto";
    editTextarea.style.height = `${Math.min(420, Math.max(88, editTextarea.scrollHeight))}px`;
  };

  /** Replaces textarea value via undoable browser edit command so ⌘Z restores the raw draft. */
  const replaceTextareaUndoably = (el: HTMLTextAreaElement | undefined, next: string, sync: (val: string) => void) => {
    if (el) {
      el.focus();
      el.select();
      const ok = typeof document.execCommand === "function" && document.execCommand("insertText", false, next);
      if (!ok) {
        el.value = next;
        el.setSelectionRange(next.length, next.length);
      }
    }
    sync(next);
  };

  const tidyPadText = async (mode: "main" | "edit") => {
    if (tidying() || busy()) return;
    const ownerKey = sessionKey();
    const raw = mode === "edit" ? editDraft() : draft();
    if (!raw.trim()) return;
    setTidying(true);
    setError(null);
    try {
      const res = await tidyDraft(raw);
      if (disposed) return;
      if (mode === "edit") {
        if (editingBeatIdx() === null || editDraft() !== raw) return;
        if (res.changed) {
          replaceTextareaUndoably(editTextarea, res.text, (v) => {
            setEditDraft(v);
            autoGrowEdit();
          });
        }
      } else {
        if (sessionKey() !== ownerKey || draft() !== raw) return;
        if (res.changed) {
          replaceTextareaUndoably(textarea, res.text, (v) => {
            setDraftFor(ownerKey, v);
            autoGrow();
          });
        }
      }
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : "Could not tidy draft.");
    } finally {
      if (!disposed) setTidying(false);
    }
  };

  let editBackdrop: HTMLDivElement | undefined;

  const syncEditBackdropScroll = () => {
    if (editBackdrop && editTextarea) {
      editBackdrop.scrollTop = editTextarea.scrollTop;
    }
  };

  const focusEditAnnotation = (quote: string) => {
    if (!editTextarea) return;
    const hit = locateAnnotation(editTextarea.value, quote);
    editTextarea.focus();
    if (hit) {
      editTextarea.setSelectionRange(hit.start, hit.end);
      syncEditBackdropScroll();
    }
  };

  const startEditingBeat = (beatIdx: number) => {
    if (busy() || isNonUnit() || passedVerdict()?.ok) return;
    const target = snapshot(beats())[beatIdx];
    if (!target || target.pending || isFailedBeat(target) || !target.user.trim()) return;
    setCitePill(null);
    setCiteEditor(null);
    setEditDraft(target.user);
    setEditingBeatIdx(beatIdx);
    const firstAction =
      target.annotations?.find((a) => a.kind === "slip") ??
      target.annotations?.find((a) => a.kind === "question");
    const initialHit = firstAction ? locateAnnotation(target.user, firstAction.quote) : null;
    requestAnimationFrame(() => {
      autoGrowEdit();
      if (editTextarea) {
        editTextarea.focus();
        if (initialHit) {
          editTextarea.setSelectionRange(initialHit.start, initialHit.end);
        } else {
          const len = editTextarea.value.length;
          editTextarea.setSelectionRange(len, len);
        }
        syncEditBackdropScroll();
      }
    });
  };

  const cancelEditingBeat = () => {
    setEditingBeatIdx(null);
    setEditDraft("");
  };

  const submitEditedBeat = async (beatIdx: number) => {
    if (busy()) return;
    const r = rep();
    const ownerKey = sessionKey();
    const edited = editDraft().trim();
    if (!r || !edited) return;

    const allBeats = snapshot(beats());
    const target = allBeats[beatIdx];
    if (!target) return;

    const cleanAll = allBeats.filter((b) => !b.pending && !isFailedBeat(b));
    const first = cleanAll[0] ?? target;
    const middleTurns: { role: "user" | "assistant"; text: string }[] = [];
    for (const b of cleanAll.slice(1)) {
      const u = beatUserPayload(b);
      if (u) middleTurns.push({ role: "user", text: u });
      if (b.coach) middleTurns.push({ role: "assistant", text: b.coach });
    }

    const latencyMs = currentActiveLatencyMs();
    const attemptId = ensureAttemptId(ownerKey);
    pauseActivity();

    const pendingId = uuidv7();
    const ctrl = new AbortController();
    activeAbort = ctrl;
    setEditingBeatIdx(null);
    setEditDraft("");
    setBusy(true);
    setError(null);

    practice.updateUnitSession(ownerKey, (d) => {
      if (latencyMs !== null) d.activeMs = latencyMs;
      if (d.beats[beatIdx]) {
        d.beats[beatIdx] = {
          user: edited,
          ...(target.citations && target.citations.length > 0 ? { citations: target.citations } : {}),
          ...(target.sketch ? { sketch: target.sketch } : {}),
          coach: "",
          pending: true,
          pendingId,
        };
      }
    });

    try {
      const res = await askDrillFollowUp(
        {
          attempt_id: attemptId,
          unit_id: r.unit_id,
          depth: r.depth,
          prompt: r.prompt,
          attempt: beatUserPayload(first),
          feedback: first.coach,
          turns: middleTurns,
          question: edited,
          revised_attempt: true,
          ...(r.modality ? { modality: r.modality } : {}),
          ...(r.bundled_unit_ids && r.bundled_unit_ids.length > 0 ? { bundled_unit_ids: r.bundled_unit_ids } : {}),
          sketch_data_url: target.sketch ?? null,
          latency_ms: latencyMs,
          hints_used: 0,
        },
        ctrl.signal,
        (partial) => {
          if (disposed || ctrl.signal.aborted) return;
          practice.updateUnitSession(ownerKey, (d) => {
            const item = d.beats[beatIdx];
            if (item?.pending && item.pendingId === pendingId) item.coach = partial;
          });
        },
      );

      if (disposed || ctrl.signal.aborted) {
        practice.updateUnitSession(ownerKey, (d) => {
          if (d.beats[beatIdx]?.pending) d.beats[beatIdx] = target;
        });
        if (!disposed) {
          setEditDraft(edited);
          setEditingBeatIdx(beatIdx);
        }
        return;
      }

      if (res.ok) {
        triggerComplete(ownerKey, res, edited, target.citations ?? [], target.sketch ?? null, beatIdx);
        return;
      }

      practice.updateUnitSession(ownerKey, (d) => {
        if (d.beats[beatIdx]) {
          d.beats[beatIdx] = {
            user: edited,
            ...(target.citations && target.citations.length > 0 ? { citations: target.citations } : {}),
            ...(target.sketch ? { sketch: target.sketch } : {}),
            coach: res.message,
            ...(res.annotations && res.annotations.length > 0 ? { annotations: res.annotations } : {}),
            ...(res.added_units && res.added_units.length > 0 ? { added: res.added_units } : {}),
            ...(res.failed ? { failed: true } : {}),
          };
        }
      });
      if (res.added_units && res.added_units.length > 0) void practice.refreshQueue({ preserveOrder: true });
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      practice.updateUnitSession(ownerKey, (d) => {
        if (d.beats[beatIdx]?.pending) {
          if (aborted) {
            d.beats[beatIdx] = target;
          } else {
            d.beats[beatIdx] = {
              user: edited,
              ...(target.citations && target.citations.length > 0 ? { citations: target.citations } : {}),
              ...(target.sketch ? { sketch: target.sketch } : {}),
              coach: e instanceof Error ? e.message : "Could not check that reply just now.",
              failed: true,
            };
          }
        }
      });
      if (aborted && !disposed) {
        setEditDraft(edited);
        setEditingBeatIdx(beatIdx);
      }
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  const startTestMe = async () => {
    const frontier = activeFrontier();
    if (!frontier || busy()) return;
    const ownerKey = sessionKey();
    const priorBeats = snapshot(beats()).filter((b) => !b.pending && !isFailedBeat(b));
    const priorTurns: { role: "user" | "assistant"; text: string }[] = [];
    for (const b of priorBeats) {
      const u = beatUserPayload(b);
      if (u) priorTurns.push({ role: "user", text: u });
      if (b.coach) priorTurns.push({ role: "assistant", text: b.coach });
    }
    const pendingId = uuidv7();
    const ctrl = new AbortController();
    activeAbort = ctrl;
    setCitePill(null);
    setCiteEditor(null);
    setBusy(true);
    setError(null);

    practice.updateUnitSession(ownerKey, (d) => {
      d.beats.push({ user: "Test me", coach: "", pending: true, pendingId });
    });
    requestAnimationFrame(() => scrollPadIntoView());

    try {
      const res = await respondFrontier(
        frontier.id,
        { turns: priorTurns, reply: "Test me on the core ideas.", test_me: true },
        ctrl.signal,
        (partial) => {
          if (disposed || ctrl.signal.aborted) return;
          practice.updateUnitSession(ownerKey, (d) => {
            const b = d.beats.find((x) => x.pending && x.pendingId === pendingId);
            if (b) b.coach = partial;
          });
        },
      );
      if (disposed || ctrl.signal.aborted) {
        practice.updateUnitSession(ownerKey, (d) => {
          const idx = d.beats.findIndex((x) => x.pending && x.pendingId === pendingId);
          if (idx >= 0) d.beats.splice(idx, 1);
        });
        return;
      }
      practice.updateUnitSession(ownerKey, (d) => {
        const idx = d.beats.findIndex((x) => x.pending && x.pendingId === pendingId);
        const settled: Beat = {
          user: "Test me",
          coach: res.message,
          added: res.added_units,
          ...(res.failed ? { failed: true } : {}),
        };
        if (idx >= 0) d.beats[idx] = settled;
        else d.beats.push(settled);
      });
      if (res.demonstrated_cruxes) {
        practice.updateFrontierDemonstrated(frontier.id, res.demonstrated_cruxes);
      }
      if (res.added_units.length > 0) void practice.refreshQueue({ preserveOrder: true });
      requestAnimationFrame(() => {
        autoGrow();
        scrollPadIntoView();
      });
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      practice.updateUnitSession(ownerKey, (d) => {
        const idx = d.beats.findIndex((x) => x.pending && x.pendingId === pendingId);
        if (aborted) {
          if (idx >= 0) d.beats.splice(idx, 1);
        } else {
          const failedBeat: Beat = {
            user: "Test me",
            coach: e instanceof Error ? e.message : "Could not start test right now.",
            failed: true,
          };
          if (idx >= 0) d.beats[idx] = failedBeat;
          else d.beats.push(failedBeat);
        }
      });
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  const selectBeatCheckChoice = (
    target: "beats" | "post",
    beatIdx: number,
    chk: ExploreCheck,
    checkIdx: number,
    choice: ExploreCheckChoice | null, // null = "I don't know"
  ) => {
    const ownerKey = sessionKey();
    const checkId = chk.id ?? `c${checkIdx + 1}`;
    const apply = (list: Beat[]) => {
      const b = list[beatIdx];
      if (!b) return;
      if (b.checkResults?.[checkId]?.picked_id) return;
      if (checkIdx === 0 && !b.checkResults && b.checkResult?.picked_id) return;
      const correctChoice = chk.choices?.find((c) => c.id === chk.answer_id);
      const entry: ExploreCheckResult & { sent?: boolean } = {
        check_id: checkId,
        ...(chk.difficulty ? { difficulty: chk.difficulty } : {}),
        prompt: chk.prompt,
        picked_id: choice ? choice.id : CHECK_IDK_ID,
        picked_text: choice ? choice.text : CHECK_IDK_TEXT,
        ...(choice ? (chk.answer_id ? { correct: choice.id === chk.answer_id } : {}) : { correct: false }),
        ...(correctChoice ? { answer_text: correctChoice.text } : {}),
        sent: false,
      };
      if (!b.checkResults) b.checkResults = {};
      b.checkResults[checkId] = entry;
    };
    if (target === "post") {
      practice.updateUnitSession(ownerKey, (d) => apply(d.postBeats));
    } else {
      updateBeatsFor(ownerKey, apply);
    }
  };

  const sendPostFollowUp = async (retryIdx?: number, overrideText?: string, opts?: { fromDeck?: boolean }) => {
    const r = rep();
    const ownerKey = sessionKey();
    if (!r || postBusy()) return;

    const allPost = snapshot(postBeats());
    const retryTarget = typeof retryIdx === "number" ? allPost[retryIdx] : undefined;
    const hasOverride = typeof overrideText === "string" && overrideText.trim().length > 0;
    const q = retryTarget ? retryTarget.user : hasOverride ? overrideText.trim() : postInput().trim();
    const pendingCitations = retryTarget ? (retryTarget.citations ?? []) : hasOverride ? [] : snapshot(citations());
    const payloadText = formatCitedMessage(pendingCitations, q);
    if (!payloadText) return;

    const priorPost = typeof retryIdx === "number" ? allPost.slice(0, retryIdx) : allPost;
    const capturedChecks: CapturedCheckResult[] = collectUnsentCheckResults(priorPost);
    const deckSeqAtStart = deckInteractSeq;
    const cleanDrillBeats = snapshot(beats())
      .filter((b) => !b.pending && !isFailedBeat(b))
      .map((b): Beat => ({
        user: b.user,
        ...(b.citations && b.citations.length > 0 ? { citations: b.citations } : {}),
        ...(b.sketch ? { sketch: b.sketch } : {}),
        coach: b.coach,
        ...(b.question ? { question: b.question } : {}),
        ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
      }));
    const vNow = passedVerdict();
    const mcqVerdictBeat: Beat | null = (() => {
      const m = vNow?.mcq_result;
      if (!isMcq() || !m) return null;
      const choices = mcqChoices();
      const pickedIdx = m.selected_choice_id ? choices.findIndex((c) => c.id === m.selected_choice_id) : -1;
      const pickedText = pickedIdx >= 0 ? `${pickedIdx + 1}. ${choices[pickedIdx]!.text}` : "I'm not sure · Show answer";
      const coachParts = [
        m.outcome === "wrong" && m.why_wrong_selected ? m.why_wrong_selected : "",
        m.explanation,
      ].filter(Boolean);
      return { user: pickedText, coach: coachParts.join("\n\n") };
    })();
    const originCoach = (() => {
      const choices = mcqChoices();
      if (choices.length > 0) {
        return `${r.prompt}\n\n${choices.map((c, i) => `${i + 1}. ${c.text}`).join("\n")}`;
      }
      return r.prompt;
    })();
    const cleanPriorPost = priorPost.filter((b) => !b.pending && !isFailedBeat(b));
    const promotedHistoryBeats: Beat[] = [
      { user: "", coach: originCoach },
      ...cleanDrillBeats,
      ...(mcqVerdictBeat ? [mcqVerdictBeat] : []),
      ...cleanPriorPost,
    ];

    const priorTurns: { role: "user" | "assistant"; text: string }[] = [];
    for (const b of [...cleanDrillBeats, ...(mcqVerdictBeat ? [mcqVerdictBeat] : []), ...cleanPriorPost]) {
      const u = beatUserPayload(b);
      if (u) priorTurns.push({ role: "user", text: u });
      const coachFull = b.question ? `${b.coach}\n\n${b.question}` : b.coach;
      if (coachFull) priorTurns.push({ role: "assistant", text: coachFull });
    }

    const pendingId = uuidv7();
    const ctrl = new AbortController();
    postAbort = ctrl;
    setCitePill(null);
    setCiteEditor(null);
    setPostBusy(true);
    setError(null);

    practice.updateUnitSession(ownerKey, (d) => {
      const pendingBeat: Beat = {
        user: q,
        ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
        coach: "",
        pending: true,
        pendingId,
      };
      if (typeof retryIdx === "number" && retryIdx >= 0 && retryIdx < d.postBeats.length) {
        d.postBeats[retryIdx] = pendingBeat;
      } else {
        d.postInput = "";
        d.citations = [];
        d.postBeats.push(pendingBeat);
      }
    });
    if (!opts?.fromDeck) {
      requestAnimationFrame(() => postInputEl?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    }

    try {
      const res = await exploreDrill(
        {
          mode: "post_rep",
          initial: `Completed practice on: ${r.prompt} (Unit: ${r.text})${mcqExploreContext()}`,
          turns: priorTurns,
          reply: payloadText,
          promote_on_unit: false,
          origin_prompt: r.prompt,
          prior_post_turns: promotedHistoryBeats.map((b) => ({
            user: beatUserPayload(b),
            coach: b.coach,
            ...(b.question ? { question: b.question } : {}),
            ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
          })),
          rep_context: {
            attempt_id: vNow?.attempt_id ?? unitSession()?.attemptId ?? r.attempt_id ?? null,
            unit_id: r.unit_id,
            depth: r.depth,
            prompt: r.prompt,
            probe_id: vNow?.probe_id ?? null,
            grade: vNow?.grade ?? "good",
          },
          ...(capturedChecks.length > 0 ? { check_results: capturedChecks.map((c) => c.result) } : {}),
        },
        ctrl.signal,
        (partial) => {
          if (disposed || ctrl.signal.aborted) return;
          practice.updateUnitSession(ownerKey, (d) => {
            const b = d.postBeats.find((x) => x.pending && x.pendingId === pendingId);
            if (b) {
              b.coach = partial;
              if (partial.trim().length > 0) b.statusLabel = undefined;
            }
          });
        },
        (label) => {
          if (disposed || ctrl.signal.aborted) return;
          practice.updateUnitSession(ownerKey, (d) => {
            const b = d.postBeats.find((x) => x.pending && x.pendingId === pendingId);
            if (b) b.statusLabel = label ?? undefined;
          });
        },
      );
      if (disposed || ctrl.signal.aborted) return;
      const fix = res.rep_fix_applied;
      const coachMessage =
        fix && fix.changes.length > 0
          ? `${res.message}\n\n**Applied:** ${fix.changes.join(" · ")}`
          : res.message;
      const resolved: Beat = {
        user: q,
        ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
        coach: coachMessage,
        ...(res.question ? { question: res.question } : {}),
        ...(res.check ? { check: res.check } : {}),
        ...(res.check_context ? { checkContext: res.check_context } : {}),
        ...(res.checks && res.checks.length > 0 ? { checks: res.checks } : {}),
        ...(res.branches && res.branches.length > 0 ? { branches: res.branches } : {}),
        ...(res.added_units.length > 0 ? { added: res.added_units } : {}),
        ...(res.failed ? { failed: true } : {}),
      };
      if (fix) {
        practice.updateUnitSession(ownerKey, (d) => {
          if (d.passedVerdict) {
            if (fix.grade) d.passedVerdict.grade = fix.grade;
            if (fix.next_in_ms !== undefined && fix.next_in_ms !== null) {
              d.passedVerdict.next_in_ms = fix.next_in_ms;
            }
          }
          if (fix.reworded_unit && d.rep) {
            d.rep.text = fix.reworded_unit;
          }
        });
      }
      if (res.exploration && !res.failed && !(fix && fix.changes.length > 0)) {
        // Auto-promote conceptual post-pass follow-ups into a saved Exploration carrying the full drill history.
        const promotedBeats: Beat[] = [...promotedHistoryBeats, resolved];
        practice.promotePostFollowUpToExploration(ownerKey, res.exploration, promotedBeats);
        void practice.refreshQueue({ preserveOrder: true });
        requestAnimationFrame(() => {
          autoGrow();
          scrollPadIntoView();
          textarea?.focus();
        });
        return;
      }
      practice.updateUnitSession(ownerKey, (d) => {
        if (typeof res.revision === "number") d.revision = res.revision;
        if (!res.failed && capturedChecks.length > 0) {
          markCapturedCheckResultsSent(d.postBeats, capturedChecks);
        }
        const idx = d.postBeats.findIndex((b) => b.pending && b.pendingId === pendingId);
        if (idx >= 0) d.postBeats[idx] = resolved;
        else d.postBeats.push(resolved);
      });
      if (res.added_units.length > 0 || (fix && fix.changes.length > 0)) {
        void practice.refreshQueue({ preserveOrder: true });
      }
      if (practice.stageKey() === ownerKey && !isInteractingWithDeckSince(deckSeqAtStart)) {
        requestAnimationFrame(() => {
          postInputEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          postInputEl?.focus();
        });
      }
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      practice.updateUnitSession(ownerKey, (d) => {
        const idx = d.postBeats.findIndex((b) => b.pending && b.pendingId === pendingId);
        if (aborted && typeof retryIdx !== "number") {
          if (idx >= 0) d.postBeats.splice(idx, 1);
          if (!d.postInput) d.postInput = q;
          if (d.citations.length === 0 && pendingCitations.length > 0) d.citations.push(...pendingCitations);
        } else if (idx >= 0) {
          d.postBeats[idx] = {
            user: q,
            ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
            coach: aborted ? (retryTarget?.coach || "Could not answer follow-up.") : e instanceof Error ? e.message : "Could not answer follow-up.",
            failed: true,
          };
        }
      });
      if (!disposed && practice.stageKey() === ownerKey && !isInteractingWithDeckSince(deckSeqAtStart)) {
        requestAnimationFrame(() => postInputEl?.focus());
      }
    } finally {
      if (postAbort === ctrl) {
        postAbort = null;
        if (!disposed) setPostBusy(false);
      }
    }
  };

  const submitPostFollowUp = (ev: SubmitEvent) => {
    ev.preventDefault();
    void sendPostFollowUp();
  };

  /** Explicitly branches a completed rep (plus any post-rep Q&A) into a standalone saved Exploration. */
  const branchRepToExploration = async () => {
    const r = rep();
    if (!r || branchingExplore() || postBusy()) return;
    const ownerKey = sessionKey();
    const cleanDrillBeats = snapshot(beats())
      .filter((b) => !b.pending && !isFailedBeat(b))
      .map((b): Beat => ({
        user: b.user,
        ...(b.citations && b.citations.length > 0 ? { citations: b.citations } : {}),
        ...(b.sketch ? { sketch: b.sketch } : {}),
        coach: b.coach,
        ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
      }));
    const vNow = passedVerdict();
    const mcqVerdictBeat: Beat | null = (() => {
      const m = vNow?.mcq_result;
      if (!isMcq() || !m) return null;
      const choices = mcqChoices();
      const pickedIdx = m.selected_choice_id ? choices.findIndex((c) => c.id === m.selected_choice_id) : -1;
      const pickedText = pickedIdx >= 0 ? `${pickedIdx + 1}. ${choices[pickedIdx]!.text}` : "I'm not sure · Show answer";
      const coachParts = [
        m.outcome === "wrong" && m.why_wrong_selected ? m.why_wrong_selected : "",
        m.explanation,
      ].filter(Boolean);
      return { user: pickedText, coach: coachParts.join("\n\n") };
    })();
    const originCoach = (() => {
      const choices = mcqChoices();
      if (choices.length > 0) {
        return `${r.prompt}\n\n${choices.map((c, i) => `${i + 1}. ${c.text}`).join("\n")}`;
      }
      return r.prompt;
    })();
    const cleanPost = snapshot(postBeats()).filter((b) => !b.pending && !isFailedBeat(b));
    const promotedBeats: Beat[] = [
      { user: "", coach: originCoach },
      ...cleanDrillBeats,
      ...(mcqVerdictBeat ? [mcqVerdictBeat] : []),
      ...cleanPost,
    ];
    setBranchingExplore(true);
    try {
      const title = (r.topic?.trim() || r.text.slice(0, 52)).trim();
      const activeAttemptId = vNow?.attempt_id ?? unitSession()?.attemptId ?? r.attempt_id ?? null;
      const { exploration } = activeAttemptId
        ? await promoteDrillAttempt(activeAttemptId, { title })
        : await saveExploration({
            title,
            turns: promotedBeats.map((b) => ({
              user: beatUserPayload(b),
              coach: b.coach,
              ...(b.added && b.added.length > 0 ? { added: b.added } : {}),
            })),
          });
      if (disposed) return;
      if (practice.stageKey() !== ownerKey) {
        void practice.refreshExplorations();
        return;
      }
      const hydratedBeats: Beat[] =
        exploration.turns && exploration.turns.length > 0
          ? exploration.turns.map((t) => ({
              user: t.user,
              coach: t.coach,
              ...(t.question ? { question: t.question } : {}),
              ...(t.check ? { check: t.check } : {}),
              ...(t.check_context ? { checkContext: t.check_context } : {}),
              ...(t.checks && t.checks.length > 0 ? { checks: t.checks } : {}),
              ...(t.branches && t.branches.length > 0 ? { branches: t.branches } : {}),
              ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
            }))
          : promotedBeats;
      practice.promotePostFollowUpToExploration(ownerKey, exploration, hydratedBeats);
      requestAnimationFrame(() => {
        autoGrow();
        scrollPadIntoView();
        textarea?.focus();
      });
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : "Could not open exploration.");
    } finally {
      if (!disposed) setBranchingExplore(false);
    }
  };

  const triggerManualCrystallize = async () => {
    const exp = activeExploration();
    if (!exp || crystallizing() || busy()) return;
    setCrystallizing(true);
    setError(null);
    try {
      await practice.crystallizeExplorationById(exp.id, { throwOnError: true });
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : "Could not save practice units just now.");
    } finally {
      if (!disposed) setCrystallizing(false);
    }
  };

  const handleUndoAddedUnit = async (u: AddedUnit) => {
    if (practice.state.removedUnits[u.unit_id] || removingId() === u.unit_id) return;
    setRemovingId(u.unit_id);
    try {
      await practice.undoAddedUnit(u.unit_id);
    } finally {
      if (!disposed) setRemovingId(null);
    }
  };

  const commitDelayOverride = async (delayMs: number) => {
    const r = rep();
    const v = passedVerdict();
    const ownerKey = sessionKey();
    if (!r || !v?.ok || overriding()) return;
    setOverriding(true);
    setError(null);
    try {
      const res = await rescheduleDrillUnit({
        unit_id: r.unit_id,
        delay_ms: delayMs,
      });
      if (disposed) return;
      const appliedMs = res.next_in_ms ?? delayMs;
      practice.updateUnitSession(ownerKey, (d) => {
        if (d.passedVerdict) {
          // Pure timing override: keep grade honest, only update next_in_ms.
          d.passedVerdict.next_in_ms = appliedMs;
        }
        d.overridden = true;
      });
      practice.syncDueOverride(r.unit_id, appliedMs);
      setPreviewDelayMs(null);
      void practice.refreshQueue({ preserveOrder: true });
    } catch (e) {
      if (!disposed) {
        setPreviewDelayMs(null);
        setError(e instanceof Error ? e.message : "Could not update schedule right now.");
      }
    } finally {
      if (!disposed) setOverriding(false);
    }
  };

  // One truthful scheduling line. Answer time is deliberately not shown or compared: the timer
  // measures typing activity, so it penalises thinking pauses and rewards shorter answers.
  const intervalLabel = () => {
    const v = passedVerdict();
    if (!v || !v.ok) return "";
    const lapse = v.grade === "again";
    const soon = (ms: number) =>
      lapse && ms < 4 * 3_600_000 ? `back soon (~${fmtDur(ms)})` : `next ~${fmtDur(ms)}`;
    const preview = previewDelayMs();
    if (preview !== null) return soon(preview);
    const next = v.next_in_ms !== null && v.next_in_ms > 0 ? v.next_in_ms : null;
    if (overridden()) return next !== null ? `next ~${fmtDur(next)}` : "scheduled";
    if (lapse && practice.state.sittingRetryIds[sessionKey()]) return "end of sitting";
    if (next === null) return lapse ? "back soon" : "";
    if (v.schedule_kind === "relearn") return `relearn · next ~${fmtDur(next)}`;
    const prev = v.prev_interval_ms;
    const planned = v.scheduled_interval_ms;
    if (
      v.schedule_kind === "normal" &&
      v.prev_schedule_kind !== "first" &&
      v.prev_schedule_kind !== "override" &&
      typeof prev === "number" &&
      prev > 0 &&
      typeof planned === "number" &&
      planned > 0 &&
      fmtDur(prev) !== fmtDur(planned) &&
      fmtDur(prev) !== fmtDur(next)
    ) {
      return `~${fmtDur(prev)} → ~${fmtDur(next)}`;
    }
    return soon(next);
  };

  // Honest dynamic schedule label matching the server's next assignment (standalone review vs cold recall vs gate miss).
  const mcqScheduleLabel = () => {
    const v = passedVerdict();
    const res = v?.mcq_result;
    const outcome = res?.outcome;
    if (!v || !v.ok) return "";
    const isGate = res?.role === "preliminary";
    const mode = res?.next_review_mode;
    const missed = outcome === "wrong" || outcome === "idk" || outcome === "revealed" || (!outcome && v.grade === "again");
    const formatDelay = (ms: number) => {
      if (isGate) return `Full problem returns in ${fmtDur(ms)}`;
      if (mode === "any" && !missed) return `Next review in ${fmtDur(ms)}`;
      return `Recall without choices in ${fmtDur(ms)}`;
    };
    const preview = previewDelayMs();
    if (preview !== null) return formatDelay(preview);
    const next = v.next_in_ms !== null && v.next_in_ms > 0 ? v.next_in_ms : null;
    if (overridden() && next !== null) return formatDelay(next);
    if (missed && practice.isRetryUnit(sessionKey())) {
      return isGate ? "Full problem at end of sitting" : "Recall without choices at end of sitting";
    }
    if (next !== null) return formatDelay(next);
    return "Scheduled";
  };

  /** The frozen options and what the learner did with them, for the post-verdict explore context. */
  const mcqExploreContext = (): string => {
    const choices = mcqChoices();
    if (choices.length === 0) return "";
    const res = mcqResult();
    const numberOf = (id: string | null | undefined) => {
      const i = id ? choices.findIndex((c) => c.id === id) : -1;
      return i >= 0 ? String(i + 1) : null;
    };
    const lines = choices.map((c, i) => `${i + 1}. ${c.text}`);
    const picked = numberOf(res?.selected_choice_id);
    const correct = numberOf(res?.correct_id);
    const answer = correct ? ` The correct answer is option ${correct}.` : "";
    const outcomes: Record<McqOutcome, string> = {
      correct: `The learner chose option ${picked ?? "?"}, which is correct.`,
      assisted_correct: `The learner chose option ${picked ?? "?"}, which is correct, after asking for clarifying help.`,
      wrong: `The learner chose option ${picked ?? "?"}, which is wrong.${answer}`,
      idk: `The learner selected "I don't know"; the answer was shown to them.${answer}`,
      revealed: `The learner did not choose an option; the answer was shown to them.${answer}`,
    };
    return `\n\nIt was asked as multiple choice with these options:\n${lines.join("\n")}${res ? `\n${outcomes[res.outcome]}` : ""}`;
  };

  // What the next rep will ask for, when it differs from this one. Stated as an assignment, not an award.
  const nextDepthNote = () => {
    const v = passedVerdict();
    const depth = rep()?.depth;
    if (!v || !v.ok || v.grade === "again" || !v.next_depth || !depth || v.next_depth === depth) return "";
    return `next time: ${DEPTH_LABEL[v.next_depth]}`;
  };

  const inSittingLine = () => {
    const id = activeUnitId();
    return !isNonUnit() && Boolean(id) && practice.sittingSlots().some((s) => s.unitId === id);
  };

  const receiptSummary = () => {
    const p = practice.sittingPracticedCount();
    const r = practice.sittingRescheduledCount();
    const rescheduled = (related: boolean) =>
      `${r} ${related ? "related " : ""}${r === 1 ? "review was" : "reviews were"} rescheduled.`;
    if (p === 0) return r > 0 ? rescheduled(false) : "";
    const practiced = `You practiced ${p} ${p === 1 ? "unit" : "units"}.`;
    return r > 0 ? `${practiced} ${rescheduled(true)}` : practiced;
  };

  /** Schedule line with the Bring back slider, plus Next (and optional secondary action). Shared by written & MCQ verdicts. */
  const VerdictFoot = (props: {
    label: () => string;
    note?: () => string;
    clean: () => boolean;
    extraClass?: string;
    secondary?: () => any;
  }) => {
    const note = () => props.note?.() ?? "";
    return (
      <>
        <div class={`v2-verdict-foot${props.extraClass ? ` ${props.extraClass}` : ""}`}>
          <span class="v2-verdict-trace">
            <Show when={props.label()}>
              <Show
                when={rep()?.unit_id}
                fallback={<span>{props.label()}</span>}
              >
                <button
                  type="button"
                  class={{ "v2-interval-btn": true, "is-open": bumpOpen() }}
                  disabled={overriding()}
                  data-tip="Adjust when this comes back"
                  aria-expanded={bumpOpen() ? "true" : "false"}
                  onClick={() => {
                    setBumpOpen((open) => {
                      if (open) setPreviewDelayMs(null);
                      return !open;
                    });
                  }}
                >
                  <span>{overriding() ? "updating…" : props.label()}</span>
                  <svg class="v2-interval-caret" width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M2.5 3.75 5 6.25l2.5-2.5" />
                  </svg>
                </button>
              </Show>
            </Show>
            <Show when={note()}>
              <span class="v2-verdict-note">
                <Show when={props.label()}>
                  <span aria-hidden="true"> · </span>
                </Show>
                {note()}
              </span>
            </Show>
          </span>
          <div class="v2-pass-actions">
            {props.secondary?.()}
            <button
              type="button"
              class={{ "v2-btn-primary": true, "is-passed": props.clean() }}
              onClick={transitionToNext}
            >
              <Show when={props.clean()}>
                <svg class="v2-check-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                </svg>
              </Show>
              Next <span class="v2-kbd">⌘↵</span>
            </button>
          </div>
        </div>
        <Show when={bumpOpen() && rep()?.unit_id}>
          {(() => {
            const effectiveMs = () =>
              previewDelayMs() ??
              (passedVerdict()?.next_in_ms && passedVerdict()!.next_in_ms! > 0
                ? passedVerdict()!.next_in_ms!
                : 20 * 60_000);
            const recommendedMs = () => {
              const v = passedVerdict();
              if (typeof v?.scheduled_interval_ms === "number" && v.scheduled_interval_ms > 0) {
                return v.scheduled_interval_ms;
              }
              if (typeof v?.next_in_ms === "number" && v.next_in_ms > 0) {
                return v.next_in_ms;
              }
              return 20 * 60_000;
            };
            const recIdx = () => nearestStopIdx(recommendedMs());
            const recFrac = () => recIdx() / (RELEARN_STOPS_MS.length - 1);
            const curIdx = () => nearestStopIdx(effectiveMs());
            const atRecommended = () => curIdx() === recIdx();
            return (
              <div class="v2-bump-row" role="group" aria-label="Adjust next review time">
                <span class="v2-bump-label">Bring back</span>
                <div class="v2-bump-track-wrap">
                  <span
                    class={{ "v2-bump-rec-tick": true, "is-active": atRecommended() }}
                    style={{ left: `calc(5.5px + (100% - 11px) * ${recFrac()})` }}
                    aria-hidden="true"
                  />
                  <input
                    type="range"
                    class="v2-bump-range"
                    min={0}
                    max={RELEARN_STOPS_MS.length - 1}
                    step={1}
                    value={curIdx()}
                    disabled={overriding()}
                    aria-label="Bring back interval"
                    aria-valuetext={fmtDur(effectiveMs())}
                    onInput={(e) => {
                      const ms = RELEARN_STOPS_MS[Number(e.currentTarget.value)];
                      if (ms !== undefined) setPreviewDelayMs(ms);
                    }}
                    onChange={(e) => {
                      const ms = RELEARN_STOPS_MS[Number(e.currentTarget.value)];
                      if (ms !== undefined) void commitDelayOverride(ms);
                    }}
                  />
                  <button
                    type="button"
                    class={{
                      "v2-bump-rec-label": true,
                      "is-start": recIdx() === 0,
                      "is-end": recIdx() === RELEARN_STOPS_MS.length - 1,
                      "is-active": atRecommended(),
                    }}
                    style={{ left: `calc(5.5px + (100% - 11px) * ${recFrac()})` }}
                    disabled={overriding() || atRecommended()}
                    data-tip={`Recommended (~${fmtDur(recommendedMs())})`}
                    onClick={() => void commitDelayOverride(recommendedMs())}
                  >
                    {fmtDur(recommendedMs())}
                  </button>
                </div>
                <span class="v2-bump-val">{fmtDur(effectiveMs())}</span>
              </div>
            );
          })()}
        </Show>
      </>
    );
  };

  const ComposerCitationChips = () => (
    <Show when={citations().length > 0}>
      <div class="v2-cite-chips">
        <For each={citations()} keyed={(c) => c.id}>
          {(c) => (
            <span
              class={{ "v2-cite-chip": true, "is-confused": c().kind === "confused" }}
              data-tip={c().kind === "confused" ? `I don't understand: ${c().text}` : c().text}
            >
              <button
                type="button"
                class="v2-cite-chip-main"
                onClick={(e) => openEditCiteEditor(c(), e.currentTarget)}
              >
                <Show when={c().kind === "confused"} fallback={<QuoteIcon />}>
                  <span class="v2-cite-qmark" aria-hidden="true">???</span>
                </Show>
                <span class="v2-cite-chip-label">{inline(citationLabel(c()))}</span>
                <svg class="v2-cite-chip-edit" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M11.5 2.5l2 2L5.5 12.5H3.5v-2l8-8z" />
                </svg>
              </button>
              <button
                type="button"
                class="v2-cite-chip-remove"
                aria-label="Remove citation"
                onClick={() => removeCitation(c().id)}
              >
                <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </span>
          )}
        </For>
      </div>
    </Show>
  );

  return (
    <div ref={stageEl} class={{ "v2-drill-stage": true, "is-exiting": exiting() }}>
      <Show when={!loading()} fallback={<div class="v2-loading-dots"><span /><span /><span /></div>}>
        <Show
          when={!isSittingDone()}
          fallback={
            <div class="v2-sitting-done">
              <Show when={practice.sittingSlots().length > 0}>
                <SittingHairline slots={practice.sittingSlots()} receipt />
              </Show>
              <h1 class="v2-prompt">Done for now.</h1>
              <Show when={receiptSummary()}>
                <p class="v2-sitting-done-sub">{receiptSummary()}</p>
              </Show>
              <Show when={practice.sittingReconstructed().length > 0}>
                <section class="v2-sitting-done-notes" aria-labelledby="v2-sitting-done-label">
                  <p id="v2-sitting-done-label" class="v2-sitting-done-label">
                    Reconstructed on the second try
                  </p>
                  <ul class="v2-sitting-done-list">
                    <For each={practice.sittingReconstructed().slice(0, 2)} keyed={(item) => item.unitId}>
                      {(item) => <li class="v2-sitting-done-unit">{inline(item().label)}</li>}
                    </For>
                    <Show when={practice.sittingReconstructed().length > 2}>
                      <li class="v2-sitting-done-more">
                        and {practice.sittingReconstructed().length - 2} more
                      </li>
                    </Show>
                  </ul>
                </section>
              </Show>
              <div class="v2-sitting-done-foot">
                <div class="v2-sitting-done-actions">
                  <button
                    type="button"
                    class="v2-btn-secondary"
                    onClick={() => practice.selectExplore()}
                  >
                    Explore something new
                  </button>
                  <Show when={practice.backlogDueCount() > 0}>
                    <button
                      type="button"
                      class="v2-ghost-btn"
                      onClick={() => practice.startNextSitting()}
                    >
                      Start another sitting ({Math.min(8, practice.backlogDueCount())})
                    </button>
                  </Show>
                </div>
                <Show when={practice.soonestNextMs()}>
                  {(ms) => <p class="v2-sitting-done-next">Next review in {fmtDur(ms() ?? 0)}</p>}
                </Show>
              </div>
            </div>
          }
        >
        <Show when={inSittingLine()}>
          <SittingHairline slots={practice.sittingSlots()} />
        </Show>
        <span class="v2-sr-only" role="status" aria-live="polite">
          {gateAnnouncement()}
        </span>

        {/* Stage 2 folded preliminary gate strip (sits above the paired production prompt like an eyebrow) */}
        <Show when={foldedGate()}>
          {(fg) => (
            <section
              class={{
                "v2-gate": true,
                "is-folded": true,
                "is-collapsed": !gatePeekOpen(),
              }}
              aria-label="Quick check"
            >
              <button
                type="button"
                class={{ "v2-gate-strip": true, "is-neutral": Boolean(fg().continued_after_miss) }}
                aria-expanded={gatePeekOpen() ? "true" : "false"}
                aria-controls="v2-gate-body"
                onClick={() => setGatePeekOpen((v) => !v)}
              >
                <span class="v2-gate-strip-mark" aria-hidden="true">
                  <Show
                    when={!fg().continued_after_miss}
                    fallback={
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
                        <circle cx="8" cy="8" r="5" />
                      </svg>
                    }
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                    </svg>
                  </Show>
                </span>
                <span class="v2-gate-strip-label">Quick check</span>
                <Show when={fg().chosen_text}>
                  <span class="v2-gate-strip-snippet">{fg().chosen_text}</span>
                </Show>
                <svg class="v2-gate-strip-caret" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 4.5 6 7.5l3-3" />
                </svg>
              </button>
              <div class="v2-gate-body" id="v2-gate-body">
                <div class="v2-gate-body-inner">
                  <Show when={fg().prompt}>
                    <div class="v2-prompt-wrap">
                      <PromptDisplay prompt={fg().prompt} as="p" />
                    </div>
                  </Show>
                  <Show when={(fg().choices?.length ?? 0) > 0}>
                    <div class="v2-mcq-stage">
                      <div class="v2-pad v2-textured v2-mcq is-settled">
                        <div class="v2-mcq-options" role="group" aria-label="Quick check choices">
                          <For each={fg().choices ?? []}>
                            {(ch, idx) => {
                              const isCorrect = () => fg().correct_id === ch.id;
                              const isPicked = () => fg().selected_choice_id === ch.id;
                              const isWrongPick = () => Boolean(fg().continued_after_miss) && isPicked() && !isCorrect();
                              return (
                                <div
                                  class={{
                                    "v2-mcq-option": true,
                                    "is-selected": isPicked(),
                                    "is-correct": isCorrect(),
                                    "is-wrong-pick": isWrongPick(),
                                    "is-locked": true,
                                  }}
                                  aria-disabled="true"
                                >
                                  <span class="v2-mcq-mark" aria-hidden="true">
                                    <Show when={isCorrect()} fallback={<span class="v2-mcq-num">{idx() + 1}</span>}>
                                      <svg class="v2-check-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                                        <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                                      </svg>
                                    </Show>
                                  </span>
                                  <span class="v2-mcq-text" data-citable="true">
                                    {inline(ch.text)}
                                  </span>
                                  <Show when={isCorrect() || isWrongPick()}>
                                    <span class="v2-mcq-badge">
                                      {isCorrect()
                                        ? fg().outcome === "idk" || fg().outcome === "revealed"
                                          ? "Answer"
                                          : "Correct"
                                        : "Your choice"}
                                    </span>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </div>
                      {/* Only show explanation inside peek when continued after a miss (never spoil a passed gate before production settles). */}
                      <Show when={fg().continued_after_miss && (fg().explanation || fg().why_wrong_selected)}>
                        <div class="v2-beat-coach v2-mcq-verdict is-revealed">
                          <div class="v2-verdict-body" data-citable="true">
                            <Show when={fg().explanation}>
                              <p class="v2-gate-principle">{inline(fg().explanation ?? "")}</p>
                            </Show>
                            <Show when={fg().why_wrong_selected}>
                              <p>{inline(fg().why_wrong_selected ?? "")}</p>
                            </Show>
                            <Show when={fg().worked_step}>
                              <div class="v2-gate-step">
                                <span class="v2-gate-step-label">One step</span>
                                <p>{inline(fg().worked_step ?? "")}</p>
                              </div>
                            </Show>
                          </div>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </div>
              </div>
            </section>
          )}
        </Show>

        {/* Prompt wrap (hidden when Stage 1 preliminary gate renders its own prompt inside .v2-gate) */}
        <Show when={!isPreliminaryGate()}>
          <div
            class={{ "v2-prompt-wrap": true, "v2-gate-enter": gateJustOpened() }}
            style={gateJustOpened() ? { "--v2-enter-i": "0" } : undefined}
          >
            <Switch fallback={<h1 class="v2-prompt v2-prompt--open">What do you want to work through?</h1>}>
              <Match when={activeExploration()}>
                {(e) => (
                  <h1 class="v2-prompt" data-citable="true">
                    {inline(e().title)}
                  </h1>
                )}
              </Match>
              <Match when={activeFrontier()}>
                {(f) => (
                  <div class="v2-briefing-head">
                    <h1 class="v2-prompt" data-citable="true">
                      {inline(f().title)}
                    </h1>
                    <Show when={f().skipped_known.length > 0}>
                      <div class="v2-briefing-skipped">
                        Skipping known: {f().skipped_known.join(" · ")}
                      </div>
                    </Show>
                    <div class="v2-briefing-body" data-citable="true">
                      <Body text={f().body} />
                    </div>
                    <div class="v2-briefing-bar">
                      <span class="v2-briefing-hint">Highlight any phrase or formula to cite &amp; unpack</span>
                      <Show when={f().cruxes.length > 0}>
                        <button
                          type="button"
                          class="v2-pill-btn"
                          disabled={busy()}
                          onClick={() => void startTestMe()}
                        >
                          Test me
                          <Show when={(f().demonstrated_cruxes?.length ?? 0) > 0}>
                            {" · "}
                            {f().demonstrated_cruxes!.length}/{f().cruxes.length}
                          </Show>
                        </button>
                      </Show>
                    </div>
                  </div>
                )}
              </Match>
              <Match when={rep()}>
                {(r) => {
                  const anchor = () => starterAnchorLine(r().starter);
                  const pinnedAbove = () => shouldPinStarterAbovePad(r().starter);
                  const rendered = () => isRenderedStarter(r().starter);
                  const hasStarterBeat = () =>
                    beats().some((b) => b.kind === "starter" || (Boolean(anchor()) && b.user.includes(anchor())));
                  const showStarterRef = () =>
                    Boolean(r().starter) &&
                    !activeBlanks() &&
                    !hasStarterBeat() &&
                    (pinnedAbove() || beats().length > 0);
                  return (
                    <>
                      <PromptDisplay
                        prompt={r().prompt}
                        setup={r().prompt_setup}
                        requests={r().prompt_requests}
                      />
                      <Show when={showStarterRef()}>
                        <Show
                          when={rendered()}
                          fallback={
                            <pre class="v2-prompt-starter" data-citable="true">
                              {mathOnly(r().starter!)}
                            </pre>
                          }
                        >
                          <div class="v2-prompt-starter is-prose" data-citable="true">
                            <Body text={r().starter!} />
                          </div>
                        </Show>
                      </Show>
                    </>
                  );
                }}
              </Match>
            </Switch>
          </div>
        </Show>

        {/* Bounded one-tap MCQ (standalone or Stage 1 preliminary gate) */}
        <Show when={isMcq()}>
          {(() => {
            const renderMcqStage = () => (
              <div ref={mcqStageEl} class="v2-mcq-stage">
                <div
                  class={{
                    "v2-pad": true,
                    "v2-textured": true,
                    "v2-mcq": true,
                    "is-submitting": mcqSubmitting() !== null && mcqSubmitting() !== "__idk__",
                    "is-settled": !mcqOpen(),
                  }}
                >
                  <div class="v2-mcq-options" role="group" aria-label="Answer choices">
                    <For each={mcqChoices()} keyed={(c) => c.id}>
                      {(choice, i) => {
                        const selected = () => mcqSelectedId() === choice().id;
                        const isPending = () => mcqSubmitting() === choice().id;
                        const isCorrect = () =>
                          gateHoldingChoiceId() === choice().id || mcqResult()?.correct_id === choice().id;
                        const isWrongPick = () => mcqResult()?.outcome === "wrong" && selected() && !isCorrect();
                        const isIdkOrRevealed = () =>
                          mcqResult()?.outcome === "idk" || mcqResult()?.outcome === "revealed";
                        return (
                          <div
                            ref={(el) => {
                              mcqOptionEls[i()] = el;
                            }}
                            class={{
                              "v2-mcq-option": true,
                              "is-selected": selected(),
                              "is-pending": isPending(),
                              "is-correct": isCorrect(),
                              "is-wrong-pick": isWrongPick(),
                              "is-locked": !mcqOpen(),
                            }}
                            role="button"
                            aria-keyshortcuts={String(i() + 1)}
                            aria-disabled={!mcqOpen() || busy() ? "true" : undefined}
                            tabindex={mcqOpen() && !busy() ? 0 : -1}
                            onPointerDown={onMcqOptionPointerDown}
                            onClick={(e) => onMcqOptionClick(e, choice().id)}
                            onKeyDown={(e) => onMcqOptionKey(e, i())}
                          >
                            <span class="v2-mcq-mark" aria-hidden="true">
                              <Show
                                when={isCorrect()}
                                fallback={
                                  <>
                                    <span class="v2-mcq-num">{i() + 1}</span>
                                    <Show when={isPending()}>
                                      <span class="v2-spinner v2-mcq-spin" />
                                    </Show>
                                  </>
                                }
                              >
                                <svg class="v2-check-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                                  <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                                </svg>
                              </Show>
                            </span>
                            <span class="v2-mcq-text" data-citable="true">
                              {inline(choice().text)}
                            </span>
                            <Show when={isCorrect() || isWrongPick()}>
                              <span class="v2-mcq-badge">
                                {isCorrect() ? (isIdkOrRevealed() ? "Answer" : "Correct") : "Your choice"}
                              </span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                  <Show when={mcqOpen()}>
                    <Show when={mcqError()}>
                      {(msg) => (
                        <p class="v2-error-line v2-mcq-error" role="alert">
                          {msg()}
                        </p>
                      )}
                    </Show>
                    <div class="v2-mcq-foot">
                      <button
                        type="button"
                        class={{ "v2-mcq-reveal": true, "is-pending": mcqSubmitting() === "__idk__" }}
                        data-tip="I don't know — show the answer and bring this card back soon"
                        disabled={busy()}
                        onClick={() => void submitMcq("idk")}
                      >
                        <Show when={mcqSubmitting() === "__idk__"} fallback="Show answer">
                          <span class="v2-spinner" aria-hidden="true" />
                          <span>Showing answer</span>
                        </Show>
                      </button>
                    </div>
                  </Show>
                </div>

                <Show when={passedVerdict()?.ok ? passedVerdict() : null}>
                  {(v) => {
                    const m = () => v()?.mcq_result ?? null;
                    const outcome = () => m()?.outcome ?? null;
                    const isGateVerdict = () => m()?.role === "preliminary";
                    const isPass = () => outcome() === "correct";
                    const isRevealedStyle = () => outcome() === "idk" || outcome() === "revealed";
                    const verdictTitle = () => {
                      const o = outcome();
                      if (o === "correct") return "Correct";
                      if (o === "assisted_correct") return "Correct with help";
                      if (o === "idk" || o === "revealed") return "Answer shown";
                      return "Not quite";
                    };
                    return (
                      <div
                        ref={mcqVerdictEl}
                        class={{
                          "v2-beat-coach": true,
                          "v2-mcq-verdict": true,
                          "v2-gate-verdict": isGateVerdict(),
                          "is-pass": isPass(),
                          "is-missed": !isPass() && !isRevealedStyle(),
                          "is-revealed": isRevealedStyle(),
                        }}
                        role="status"
                        tabindex={-1}
                      >
                        <p class="v2-mcq-verdict-title">{verdictTitle()}</p>
                        <Show when={m()}>
                          {(mr) => (
                            <div class="v2-verdict-body" data-citable="true">
                              <Show
                                when={isGateVerdict()}
                                fallback={
                                  <>
                                    <Show when={mr()?.outcome === "wrong" && mr()?.why_wrong_selected}>
                                      {(why) => <p>{inline(why() ?? "")}</p>}
                                    </Show>
                                    <p>{inline(mr()?.explanation ?? "")}</p>
                                  </>
                                }
                              >
                                <p class="v2-gate-principle">{inline(mr()?.explanation ?? "")}</p>
                                <Show when={mr()?.outcome === "wrong" && mr()?.why_wrong_selected}>
                                  {(why) => <p>{inline(why() ?? "")}</p>}
                                </Show>
                                <Show when={mr()?.worked_step}>
                                  {(step) => (
                                    <div class="v2-gate-step">
                                      <span class="v2-gate-step-label">One step</span>
                                      <p>{inline(step() ?? "")}</p>
                                    </div>
                                  )}
                                </Show>
                              </Show>
                            </div>
                          )}
                        </Show>
                        <VerdictFoot
                          label={mcqScheduleLabel}
                          clean={isPass}
                          extraClass={isGateVerdict() ? "v2-gate-foot" : undefined}
                          secondary={
                            isGateVerdict() && m()?.can_continue_production
                              ? () => (
                                  <button
                                    type="button"
                                    class="v2-gate-continue"
                                    disabled={gateContinuing()}
                                    onClick={() => void continueGateToProduction()}
                                  >
                                    {gateContinuing() ? "Opening…" : "Try the full problem anyway"}
                                  </button>
                                )
                              : undefined
                          }
                        />
                      </div>
                    );
                  }}
                </Show>
              </div>
            );

            return (
              <Show when={isPreliminaryGate()} fallback={renderMcqStage()}>
                <section class="v2-gate" aria-label="Quick check">
                  <p class="v2-gate-cue">
                    <span class="v2-gate-steps" aria-hidden="true">
                      <i class="is-on" />
                      <i />
                    </span>
                    Quick check
                    <Show when={mcqOpen()}>
                      {" "}
                      <span class="v2-gate-cue-rest">· before the full problem</span>
                    </Show>
                  </p>
                  <div class="v2-gate-body" id="v2-gate-body">
                    <div class="v2-gate-body-inner">
                      <Show when={rep()}>
                        {(r) => (
                          <div class="v2-prompt-wrap">
                            <PromptDisplay
                              prompt={r().prompt}
                              setup={r().prompt_setup}
                              requests={r().prompt_requests}
                            />
                          </div>
                        )}
                      </Show>
                      {renderMcqStage()}
                    </div>
                  </div>
                </section>
              </Show>
            );
          })()}
        </Show>

        {/* Progressive Solveit-style committed beats */}
        <Show when={beats().length > 0}>
          <div class="v2-beats">
            <For each={beats()}>
              {(beat, idx) => {
                // An MCQ's verdict lives on its option card; its beats are only clarification turns.
                const isFinalPass = () => !isMcq() && Boolean(passedVerdict()?.ok) && idx() === beats().length - 1;
                const isCleanPass = () => isFinalPass() && passedVerdict()?.grade !== "again";
                const isMissedClose = () => isFinalPass() && passedVerdict()?.grade === "again";
                const failed = () => isFailedBeat(beat);
                const isEditing = () => editingBeatIdx() === idx();
                const canEdit = () =>
                  !isNonUnit() &&
                  !isMcq() &&
                  !passedVerdict()?.ok &&
                  !beat.pending &&
                  !failed() &&
                  beat.kind !== "clarify" &&
                  beat.user.trim().length > 0;
                const annoSummary = createMemo(() => {
                  if (!beat.user || !beat.annotations || beat.annotations.length === 0) {
                    return { matchedCount: 0, hasActionPin: false };
                  }
                  const { matchedCount } = buildAnnotatedLines(beat.user, beat.annotations);
                  const hasActionPin = beat.annotations.some((a) => a.kind === "slip" || a.kind === "question");
                  return { matchedCount, hasActionPin };
                });
                const hideRedundantCoach = () =>
                  !isFinalPass() &&
                  !beat.pending &&
                  !failed() &&
                  annoSummary().matchedCount > 0 &&
                  (!beat.added || beat.added.length === 0) &&
                  isCoachMessageRedundant(beat.coach, beat.annotations ?? []);

                return (
                  <div class={{ "v2-beat": true, "is-passed": isFinalPass(), "is-editing": isEditing() }}>
                    <Show
                      when={!isEditing()}
                      fallback={
                        <div class="v2-inline-edit v2-textured">
                          <div class="v2-edit-area">
                            <Show when={beat.annotations && beat.annotations.some((a) => a.kind !== "move")}>
                              <div ref={editBackdrop} class="v2-edit-backdrop" aria-hidden="true">
                                <For each={buildEditHighlightSegments(editDraft(), beat.annotations ?? [])}>
                                  {(seg) =>
                                    seg.kind ? (
                                      <mark class={{ "v2-edit-mark": true, [`is-${seg.kind}`]: true }}>{seg.text}</mark>
                                    ) : (
                                      seg.text
                                    )
                                  }
                                </For>
                                {editDraft().endsWith("\n") ? " " : ""}
                              </div>
                            </Show>
                            <textarea
                              ref={editTextarea}
                              class="v2-pad-input v2-inline-edit-input"
                              spellcheck="false"
                              autocorrect="off"
                              autocapitalize="off"
                              value={editDraft()}
                              onScroll={syncEditBackdropScroll}
                              onInput={(e) => {
                                recordActivity();
                                setEditDraft(e.currentTarget.value);
                                autoGrowEdit();
                                syncEditBackdropScroll();
                              }}
                              onKeyDown={(e) => {
                                if (
                                  handlePadIndentKey(e, (next) => {
                                    recordActivity();
                                    setEditDraft(next);
                                    autoGrowEdit();
                                    syncEditBackdropScroll();
                                  })
                                ) {
                                  return;
                                }
                                if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
                                  e.preventDefault();
                                  void tidyPadText("edit");
                                  return;
                                }
                                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                                  e.preventDefault();
                                  void submitEditedBeat(idx());
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelEditingBeat();
                                }
                              }}
                            />
                          </div>
                          <Show when={beat.annotations && beat.annotations.some((a) => a.kind !== "move")}>
                            <div class="v2-edit-pins">
                              <For each={(beat.annotations ?? []).filter((a) => a.kind !== "move")}>
                                {(pin) => {
                                  const resolved = () => isAnnotationEdited(editDraft(), pin.quote);
                                  return (
                                    <div class={{ "v2-edit-pin": true, "is-resolved": resolved() }}>
                                      <div class="v2-edit-pin-head">
                                        <button
                                          type="button"
                                          class={{ "v2-edit-pin-quote": true, [`is-${pin.kind}`]: true }}
                                          disabled={resolved()}
                                          data-tip={resolved() ? "Edited" : "Jump to this span"}
                                          onClick={() => focusEditAnnotation(pin.quote)}
                                        >
                                          {pin.quote}
                                        </button>
                                        <Show when={resolved()}>
                                          <span class="v2-edit-pin-state">Edited</span>
                                        </Show>
                                      </div>
                                      <span class="v2-edit-pin-note">{inline(pin.note)}</span>
                                    </div>
                                  );
                                }}
                              </For>
                            </div>
                          </Show>
                          <div class="v2-inline-edit-foot">
                            <button type="button" class="v2-inline-edit-cancel" onClick={cancelEditingBeat}>
                              Cancel
                            </button>
                            <div class="v2-pad-actions">
                              <Show when={editDraft().trim().length >= 12}>
                                <button
                                  type="button"
                                  class="v2-btn-secondary"
                                  disabled={tidying() || busy()}
                                  data-tip="Format & typo tidy (⌘⇧F) · ⌘Z undoes"
                                  onClick={() => void tidyPadText("edit")}
                                >
                                  <Show
                                    when={tidying()}
                                    fallback={
                                      <>
                                        Tidy <span class="v2-kbd">⌘⇧F</span>
                                      </>
                                    }
                                  >
                                    <span class="v2-spinner" aria-hidden="true" />
                                    <span>Tidying</span>
                                  </Show>
                                </button>
                              </Show>
                              <button
                                type="button"
                                class="v2-btn-primary"
                                disabled={!editDraft().trim() || busy()}
                                onClick={() => void submitEditedBeat(idx())}
                              >
                                Re-check <span class="v2-kbd">⌘↵</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      }
                    >
                      <Show when={beat.user || beat.sketch || (beat.citations && beat.citations.length > 0)}>
                        {(() => {
                          const isProseBeat = () =>
                            isNonUnit() ||
                            isMcq() ||
                            (!beat.user.includes("\n") && !/[=<>]|torch\.|np\.|def\s/.test(beat.user));
                          const isWorkBeat = () => !isProseBeat() || annoSummary().matchedCount > 0 || Boolean(beat.sketch);
                          return (
                            <div
                              class={{
                                "v2-beat-user": true,
                                "has-pins": annoSummary().matchedCount > 0,
                                "is-work": isWorkBeat(),
                                "can-edit": canEdit(),
                              }}
                              data-citable="true"
                            >
                              <Show when={canEdit()}>
                                <button
                                  type="button"
                                  class={{ "v2-beat-edit-btn": true, "is-suggested": annoSummary().hasActionPin }}
                                  data-tip="Edit derivation in place"
                                  onClick={() => startEditingBeat(idx())}
                                >
                                  Edit
                                </button>
                              </Show>
                              <BeatCitations items={beat.citations} />
                              <Show when={beat.user}>
                                <Show
                                  when={annoSummary().matchedCount > 0}
                                  fallback={
                                    <Show
                                      when={isProseBeat()}
                                      fallback={
                                        <pre
                                          class="v2-beat-code"
                                          onDblClick={() => {
                                            if (canEdit()) startEditingBeat(idx());
                                          }}
                                        >
                                          {mathOnly(beat.user)}
                                        </pre>
                                      }
                                    >
                                      <LearnerSaid
                                        text={beat.user}
                                        onDblClick={() => {
                                          if (canEdit()) startEditingBeat(idx());
                                        }}
                                      />
                                    </Show>
                                  }
                                >
                                  <AnnotatedUserWork
                                    text={beat.user}
                                    annotations={beat.annotations!}
                                    canEdit={canEdit()}
                                    onEdit={() => startEditingBeat(idx())}
                                  />
                                </Show>
                              </Show>
                              <Show when={beat.sketch}>
                                {(img) => <img class="v2-beat-sketch" src={img()} alt="Sketch" />}
                              </Show>
                            </div>
                          );
                        })()}
                      </Show>
                    </Show>

                    <Show when={!isEditing() && !hideRedundantCoach()}>
                      <div
                        class={{
                          "v2-beat-coach": true,
                          "is-pass": isCleanPass(),
                          "is-missed": isMissedClose(),
                          "is-pending": Boolean(beat.pending),
                          "is-failed": failed(),
                        }}
                      >
                        <Switch
                          fallback={
                            <div class="v2-verdict-body" data-citable="true">
                              <Body text={beat.coach} />
                            </div>
                          }
                        >
                          <Match when={beat.pending}>
                            <Show when={beat.coach.trim().length > 0}>
                              <div class="v2-verdict-body" data-citable="true">
                                <Body text={beat.coach} />
                              </div>
                            </Show>
                            <div class={{ "v2-beat-pending": true, "v2-beat-streaming": beat.coach.trim().length > 0 }}>
                              <span class="v2-spinner" aria-hidden="true" />
                              <span>
                                {beat.statusLabel
                                  ? beat.statusLabel
                                  : beat.coach.trim().length > 0
                                    ? "Writing"
                                    : isNonUnit() || isMcq()
                                      ? "Thinking"
                                      : "Checking"}
                              </span>
                              <button type="button" class="v2-pending-cancel" onClick={cancelPending}>
                                Cancel
                              </button>
                            </div>
                          </Match>
                          <Match when={failed()}>
                            <div class="v2-beat-failed">
                              <span class="v2-beat-failed-msg">{failedBeatMessage(beat)}</span>
                              <Show when={!isMcq() || mcqOpen()}>
                                <button
                                  type="button"
                                  class="v2-retry-btn"
                                  disabled={busy()}
                                  onClick={() => void (isMcq() ? sendMcqClarify(idx()) : retryBeat(idx()))}
                                >
                                  <RetryIcon />
                                  Retry
                                </button>
                              </Show>
                            </div>
                          </Match>
                        </Switch>

                        <AddedUnitsList
                          items={beat.added}
                          removingId={removingId()}
                          onUndo={(u) => void handleUndoAddedUnit(u)}
                          foldable={idx() < beats().length - 1}
                        />

                        <Show
                          when={beat.question && !beat.pending && !failed()}
                        >
                          <div class="v2-beat-question-past" data-citable="true">
                            <Body text={beat.question!} />
                          </div>
                        </Show>

                        <Show when={isExploreMode() && !beat.pending && !failed()}>
                          <ExploreTurnAffordances
                            check={beat.check}
                            checkContext={beat.checkContext}
                            checks={beat.checks}
                            checkResult={beat.checkResult}
                            checkResults={beat.checkResults}
                            branches={beat.branches}
                            laterBeats={beats().slice(idx() + 1)}
                            isLatest={idx() === beats().length - 1}
                            busy={busy()}
                            onSelectChoice={(chk, cIdx, choice) => selectBeatCheckChoice("beats", idx(), chk, cIdx, choice)}
                            onDontKnow={(chk, cIdx) => selectBeatCheckChoice("beats", idx(), chk, cIdx, null)}
                            onAskWhy={(qText, hasMore) => void submitBeat(qText, { fromDeck: hasMore })}
                            onSelectBranch={(branchTitle) => void submitBeat(branchTitle)}
                            onDeckInteract={noteDeckInteract}
                          />
                        </Show>

                        <Show when={isFinalPass()}>
                          <VerdictFoot label={intervalLabel} note={nextDepthNote} clean={isCleanPass} />
                        </Show>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        {/* Ungraded clarifying line while an MCQ is open */}
        <Show when={mcqOpen()}>
          <div class="v2-post-follow-wrap v2-mcq-clarify">
            <ComposerCitationChips />
            <form
              class={{
                "v2-post-follow": true,
                "has-text": draft().trim().length > 0 || citations().length > 0,
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void sendMcqClarify();
              }}
            >
              <input
                ref={mcqClarifyEl}
                type="text"
                class="v2-post-input"
                placeholder="Or ask a clarifying question…"
                aria-label="Ask a clarifying question"
                enterkeyhint="send"
                spellcheck="false"
                value={draft()}
                disabled={busy()}
                onInput={(e) => setDraftFor(sessionKey(), e.currentTarget.value)}
              />
              <Show when={!busy() && (draft().trim().length > 0 || citations().length > 0)}>
                <button type="submit" class="v2-post-send" aria-label="Ask question">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M8 12.5V3.5M4 7.5L8 3.5l4 4" />
                  </svg>
                </button>
              </Show>
            </form>
          </div>
        </Show>

        {/* Quiet post-pass curiosity follow-up */}
        <Show when={passedVerdict()?.ok}>
          <WorkedSolutionCard steps={passedVerdict()?.reference_steps} resetKey={sessionKey()} />
          <Show when={postBeats().length > 0}>
            <div class="v2-beats v2-post-beats">
              <For each={postBeats()}>
                {(beat, idx) => {
                  const failed = () => isFailedBeat(beat);
                  return (
                    <div class="v2-beat">
                      <div class="v2-beat-user" data-citable="true">
                        <BeatCitations items={beat.citations} />
                        <Show when={beat.user}>
                          <LearnerSaid text={beat.user} />
                        </Show>
                      </div>
                      <div
                        class={{
                          "v2-beat-coach": true,
                          "is-pending": Boolean(beat.pending),
                          "is-failed": failed(),
                        }}
                      >
                        <Switch
                          fallback={
                            <div class="v2-verdict-body" data-citable="true">
                              <Body text={beat.coach} />
                            </div>
                          }
                        >
                          <Match when={beat.pending}>
                            <Show when={beat.coach.trim().length > 0}>
                              <div class="v2-verdict-body" data-citable="true">
                                <Body text={beat.coach} />
                              </div>
                            </Show>
                            <div class={{ "v2-beat-pending": true, "v2-beat-streaming": beat.coach.trim().length > 0 }}>
                              <span class="v2-spinner" aria-hidden="true" />
                              <span>{beat.statusLabel ? beat.statusLabel : beat.coach.trim().length > 0 ? "Writing" : "Thinking"}</span>
                              <button type="button" class="v2-pending-cancel" onClick={cancelPostPending}>
                                Cancel
                              </button>
                            </div>
                          </Match>
                          <Match when={failed()}>
                            <div class="v2-beat-failed">
                              <span class="v2-beat-failed-msg">{beat.coach}</span>
                              <button
                                type="button"
                                class="v2-retry-btn"
                                disabled={postBusy()}
                                onClick={() => void sendPostFollowUp(idx())}
                              >
                                <RetryIcon />
                                Retry
                              </button>
                            </div>
                          </Match>
                        </Switch>
                        <AddedUnitsList
                          items={beat.added}
                          removingId={removingId()}
                          onUndo={(u) => void handleUndoAddedUnit(u)}
                          foldable={idx() < postBeats().length - 1}
                        />
                        <Show when={beat.question && !beat.pending && !failed()}>
                          <div class="v2-beat-question-past" data-citable="true">
                            <Body text={beat.question!} />
                          </div>
                        </Show>
                        <Show when={!beat.pending && !failed()}>
                          <ExploreTurnAffordances
                            check={beat.check}
                            checkContext={beat.checkContext}
                            checks={beat.checks}
                            checkResult={beat.checkResult}
                            checkResults={beat.checkResults}
                            branches={beat.branches}
                            laterBeats={postBeats().slice(idx() + 1)}
                            isLatest={idx() === postBeats().length - 1}
                            busy={postBusy()}
                            onSelectChoice={(chk, cIdx, choice) => selectBeatCheckChoice("post", idx(), chk, cIdx, choice)}
                            onDontKnow={(chk, cIdx) => selectBeatCheckChoice("post", idx(), chk, cIdx, null)}
                            onAskWhy={(qText, hasMore) => void sendPostFollowUp(undefined, qText, { fromDeck: hasMore })}
                            onSelectBranch={(branchTitle) => void sendPostFollowUp(undefined, branchTitle)}
                            onDeckInteract={noteDeckInteract}
                          />
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>

          <div class="v2-post-follow-wrap">
            <ComposerCitationChips />
            <form
              class={{
                "v2-post-follow": true,
                "has-text": postInput().trim().length > 0 || citations().length > 0,
              }}
              onSubmit={submitPostFollowUp}
            >
              <input
                ref={postInputEl}
                type="text"
                class="v2-post-input"
                placeholder="Ask a follow-up…"
                spellcheck="false"
                value={postInput()}
                disabled={postBusy()}
                onInput={(e) => setPostInputFor(sessionKey(), e.currentTarget.value)}
              />
              <Show when={!postBusy() && (postInput().trim().length > 0 || citations().length > 0)}>
                <button type="submit" class="v2-post-send" aria-label="Send follow-up">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M8 12.5V3.5M4 7.5L8 3.5l4 4" />
                  </svg>
                </button>
              </Show>
              <Show when={!postBusy() && postInput().trim().length === 0 && citations().length === 0}>
                <button
                  type="button"
                  class="v2-post-branch"
                  disabled={branchingExplore()}
                  data-tip="Open this thread in Explore to go deeper"
                  onClick={() => void branchRepToExploration()}
                >
                  {branchingExplore() ? "Opening…" : "Explore this"}
                </button>
              </Show>
            </form>
          </div>
        </Show>

        {/* Thread-level crystallization summary & optional immediate settle for saved Explorations */}
        <Show when={activeExploration()}>
          {(exp) => {
            const crystallizedList = () => exp()?.crystallized_units ?? [];
            return (
              <Show when={crystallizedList().length > 0}>
                <div class="v2-explore-settle">
                  <div class="v2-explore-crystallized">
                    <AddedUnitsList
                      items={crystallizedList()}
                      removingId={removingId()}
                      onUndo={(u) => void handleUndoAddedUnit(u)}
                    />
                  </div>
                </div>
              </Show>
            );
          }}
        </Show>

        {/* The ONE active pad at the bottom (hidden once rep passes or while editing a derivation in place) */}
        <Show when={!passedVerdict()?.ok && editingBeatIdx() === null && !isMcq()}>
          <Show
            when={activeBlanks()}
            fallback={
              <div
                ref={padEl}
                class={{
                  "v2-pad": true,
                  "v2-textured": true,
                  "is-compact": beats().length > 0,
                  "is-explore": isExploreMode() || Boolean(activeFrontier()),
                  "is-checking": busy(),
                  "v2-gate-enter": gateJustOpened(),
                }}
                style={gateJustOpened() ? { "--v2-enter-i": "1" } : undefined}
              >
                <ComposerCitationChips />
                <div class="v2-pad-body">
                  <textarea
                    ref={textarea}
                    class="v2-pad-input"
                    placeholder={
                      beats().length > 0
                        ? "Continue, or ask…"
                        : isExploreMode()
                          ? "Drop a question, derivation, paper, file path, or topic to work through…"
                          : activeFrontier()
                            ? "Cite a line above, ask a question, or explain it back…"
                            : rep()?.starter && shouldPinStarterAbovePad(rep()?.starter)
                              ? "Write your answer for the points above…"
                              : "Write your attempt or ask anything…"
                    }
                    spellcheck="false"
                    autocorrect="off"
                    autocapitalize="off"
                    value={draft()}
                    onInput={(e) => {
                      recordActivity();
                      setDraftFor(sessionKey(), e.currentTarget.value);
                      autoGrow();
                    }}
                    onKeyDown={(e) => {
                      if (
                        handlePadIndentKey(e, (next) => {
                          recordActivity();
                          setDraftFor(sessionKey(), next);
                          autoGrow();
                        })
                      ) {
                        return;
                      }
                      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
                        e.preventDefault();
                        void tidyPadText("main");
                        return;
                      }
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        void submitBeat();
                      }
                    }}
                  />
                </div>

                <div class="v2-pad-foot">
                  <div class="v2-pad-tools">
                    <Show when={(isExploreMode() || activeFrontier()) && dueFromExplore().length > 0}>
                      <span class="v2-pad-map-count">{dueFromExplore().length} to practice</span>
                    </Show>
                  </div>

                  <div class="v2-pad-actions">
                    <Show when={!isNonUnit() && !busy()}>
                      <button
                        type="button"
                        class="v2-btn-secondary"
                        data-tip="Reveal the answer and bring this card back soon"
                        onClick={() => void submitBeat(undefined, { showPivot: true })}
                      >
                        Show answer
                      </button>
                      <Show when={canSubmit()}>
                        <button
                          type="button"
                          class="v2-btn-secondary"
                          data-tip="Ask a clarifying question without grading or closing this rep"
                          onClick={() => void submitBeat(undefined, { clarify: true })}
                        >
                          Ask
                        </button>
                      </Show>
                    </Show>
                    <Show when={draft().trim().length >= 12 && draft().trim() !== (rep()?.starter?.trim() ?? "")}>
                      <button
                        type="button"
                        class="v2-btn-secondary"
                        disabled={tidying() || busy()}
                        data-tip="Format & typo tidy (⌘⇧F) · ⌘Z undoes"
                        onClick={() => void tidyPadText("main")}
                      >
                        <Show
                          when={tidying()}
                          fallback={
                            <>
                              Tidy <span class="v2-kbd">⌘⇧F</span>
                            </>
                          }
                        >
                          <span class="v2-spinner" aria-hidden="true" />
                          <span>Tidying</span>
                        </Show>
                      </button>
                    </Show>
                    <button
                      type="button"
                      class={{ "v2-btn-primary": true, "is-busy": busy() }}
                      disabled={!busy() && !canSubmit()}
                      data-tip={busy() ? "Click or press Esc to cancel" : undefined}
                      onClick={() => (busy() ? cancelPending() : void submitBeat())}
                    >
                      <Show
                        when={busy()}
                        fallback={
                          <>
                            {isExploreMode()
                              ? beats().length > 0
                                ? "Send"
                                : "Explore"
                              : activeFrontier() || beats().length > 0
                                ? "Send"
                                : "Check"}{" "}
                            <span class="v2-kbd">⌘↵</span>
                          </>
                        }
                      >
                        <span class="v2-spinner" aria-hidden="true" />
                        <span class="v2-busy-label">
                          {isNonUnit() ? "Thinking" : "Checking"}
                        </span>
                        <span class="v2-busy-stop">Cancel</span>
                      </Show>
                    </button>
                  </div>
                </div>
              </div>
            }
          >
            {(blanks) => (
              <div class="v2-blank-stage">
                <div
                  ref={padEl}
                  class={{
                    "v2-pad": true,
                    "v2-textured": true,
                    "v2-blank-pad": true,
                    "is-checking": busy(),
                  }}
                >
                  <div
                    class={{
                      "v2-blank-lines": true,
                      "is-prose": Boolean(blanks()?.isProse),
                      "is-code": !blanks()?.isProse,
                    }}
                    data-citable="true"
                  >
                    <For each={blanks()?.parsed.lines ?? []}>
                      {(line) => (
                        <div class={{ "v2-blank-row": true, "has-marker": Boolean(line.marker) }}>
                          <Show when={line.marker}>
                            <span class="v2-blank-marker" aria-hidden="true">
                              {line.marker}
                            </span>
                          </Show>
                          <div class="v2-blank-content">
                            <For each={line.segments}>
                              {(seg) =>
                                seg.kind === "text" ? (
                                  blanks()?.isProse ? inline(seg.text) : mathOnly(seg.text)
                                ) : (
                                  <span
                                    ref={(el) => {
                                      blankEls[seg.index] = el;
                                      const saved = blankValues()[seg.index];
                                      if (saved && el.textContent !== saved) el.textContent = saved;
                                    }}
                                    class={{
                                      "v2-blank": true,
                                      "is-code": !blanks()?.isProse,
                                      "is-empty": !(blankValues()[seg.index]?.trim()),
                                    }}
                                    contenteditable={busy() ? "false" : "true"}
                                    role="textbox"
                                    aria-label={`Blank ${seg.index + 1} of ${blanks()?.parsed.blankCount ?? 0}`}
                                    spellcheck={false}
                                    autocorrect="off"
                                    autocapitalize="off"
                                    enterkeyhint={seg.index < (blanks()?.parsed.blankCount ?? 0) - 1 ? "next" : "send"}
                                    onBlur={(e) => {
                                      if (!e.currentTarget.innerText.trim()) e.currentTarget.textContent = "";
                                    }}
                                    onInput={(e) => {
                                      recordActivity();
                                      const val = (e.currentTarget.innerText || "").replace(/\r?\n/g, " ");
                                      setBlankValue(seg.index, val);
                                    }}
                                    onPaste={(e) => {
                                      e.preventDefault();
                                      const text =
                                        e.clipboardData?.getData("text/plain")?.replace(/\r?\n+/g, " ") ?? "";
                                      if (typeof document.execCommand === "function") {
                                        document.execCommand("insertText", false, text);
                                      }
                                    }}
                                    onKeyDown={(e) => {
                                      const count = blanks()?.parsed.blankCount ?? 0;
                                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                                        e.preventDefault();
                                        void submitFillableBlanks();
                                        return;
                                      }
                                      if (e.key === "Enter" && !e.shiftKey) {
                                        e.preventDefault();
                                        if (seg.index < count - 1) {
                                          blankEls[seg.index + 1]?.focus();
                                        } else {
                                          void submitFillableBlanks();
                                        }
                                        return;
                                      }
                                      if (e.key === "Tab") {
                                        e.preventDefault();
                                        const targetIdx = e.shiftKey ? seg.index - 1 : seg.index + 1;
                                        if (targetIdx >= 0 && targetIdx < count) {
                                          blankEls[targetIdx]?.focus();
                                        } else if (!e.shiftKey) {
                                          textarea?.focus();
                                        }
                                      }
                                    }}
                                  />
                                )
                              }
                            </For>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>

                  <div class="v2-blank-work-wrap">
                    <ComposerCitationChips />
                    <div class="v2-pad-body">
                      <textarea
                        ref={textarea}
                        class="v2-pad-input"
                        placeholder="Work out the derivation, add notes, or ask…"
                        spellcheck="false"
                        autocorrect="off"
                        autocapitalize="off"
                        value={draft()}
                        onInput={(e) => {
                          recordActivity();
                          setDraftFor(sessionKey(), e.currentTarget.value);
                          autoGrow();
                        }}
                        onKeyDown={(e) => {
                          if (
                            handlePadIndentKey(e, (next) => {
                              recordActivity();
                              setDraftFor(sessionKey(), next);
                              autoGrow();
                            })
                          ) {
                            return;
                          }
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            void submitFillableBlanks();
                          }
                        }}
                      />
                    </div>
                  </div>

                  <div class="v2-pad-foot">
                    <div class="v2-pad-tools">
                      <span class="v2-blank-count">
                        {filledBlankCount()}/{blanks()?.parsed.blankCount ?? 0} filled
                      </span>
                    </div>

                    <div class="v2-pad-actions">
                      <Show when={!busy()}>
                        <button
                          type="button"
                          class="v2-btn-secondary"
                          data-tip="Reveal the answer and bring this card back soon"
                          onClick={() => {
                            const cur = blanks();
                            void submitBeat(
                              cur && filledBlankCount() > 0
                                ? assembleFilledStarter(cur.starter, blankValues(), draft().trim())
                                : undefined,
                              { showPivot: true },
                            );
                          }}
                        >
                          Show answer
                        </button>
                        <Show when={draft().trim().length > 0 || citations().length > 0}>
                          <button
                            type="button"
                            class="v2-btn-secondary"
                            data-tip="Ask a clarifying question without grading or closing this rep"
                            onClick={() => void submitBeat(undefined, { clarify: true })}
                          >
                            Ask
                          </button>
                        </Show>
                      </Show>
                      <button
                        type="button"
                        class={{ "v2-btn-primary": true, "is-busy": busy() }}
                        disabled={!busy() && !canSubmitBlanks()}
                        data-tip={busy() ? "Click or press Esc to cancel" : undefined}
                        onClick={() => (busy() ? cancelPending() : void submitFillableBlanks())}
                      >
                        <Show
                          when={busy()}
                          fallback={
                            <>
                              {filledBlankCount() > 0 ? "Check" : "Send"} <span class="v2-kbd">⌘↵</span>
                            </>
                          }
                        >
                          <span class="v2-spinner" aria-hidden="true" />
                          <span class="v2-busy-label">Checking</span>
                          <span class="v2-busy-stop">Cancel</span>
                        </Show>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </Show>
        </Show>

        <Show when={error() || practice.state.error}>
          {(msg) => <p class="v2-error-line">{msg()}</p>}
        </Show>
        </Show>
      </Show>

      {/* Floating T3-style selection pill: Cite, ???, or pin to Map */}
      <Show when={citePill()}>
        {(pill) => (
          <div
            class="v2-cite-pill"
            style={{ top: `${pill()?.top ?? 0}px`, left: `${pill()?.left ?? 0}px` }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <button
              type="button"
              class="v2-cite-pill-btn"
              data-tip="Quote with a note"
              data-tip-side="bottom"
              onClick={openNewCiteEditor}
            >
              <QuoteIcon />
              <span>Cite</span>
            </button>
            <span class="v2-cite-pill-sep" aria-hidden="true" />
            <button
              type="button"
              class="v2-cite-pill-btn is-confused"
              data-tip="I don't understand this"
              data-tip-side="bottom"
              onClick={addConfusedCite}
            >
              <span class="v2-cite-pill-qmark">???</span>
            </button>
            <span class="v2-cite-pill-sep" aria-hidden="true" />
            <button
              type="button"
              class={{ "v2-cite-pill-btn": true, "is-done": pinnedMap() }}
              data-tip="Add to practice"
              data-tip-side="bottom"
              disabled={pinningMap()}
              onClick={() => void pinSelectionToMap()}
            >
              <Show when={!pinnedMap() && !pinningMap()}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true">
                  <path d="M6 2.25v7.5M2.25 6h7.5" />
                </svg>
              </Show>
              <span>{pinnedMap() ? "Added" : pinningMap() ? "…" : "Practice"}</span>
            </button>
          </div>
        )}
      </Show>

      {/* Floating T3-style citation comment popover */}
      <Show when={citeEditor()}>
        {(ed) => (
          <div
            class="v2-cite-pop"
            role="dialog"
            aria-label="Add citation"
            style={{ top: `${ed()?.top ?? 0}px`, left: `${ed()?.left ?? 0}px` }}
          >
            <div class="v2-cite-pop-quote">
              <span class="v2-cite-pop-quote-text">{inline(ed()?.text ?? "")}</span>
            </div>
            <textarea
              ref={citeTextarea}
              class="v2-cite-pop-input"
              rows={1}
              placeholder="Add a comment or question… (optional)"
              spellcheck="false"
              value={citeComment()}
              onInput={(e) => {
                setCiteComment(e.currentTarget.value);
                e.currentTarget.style.height = "auto";
                e.currentTarget.style.height = `${Math.min(120, e.currentTarget.scrollHeight)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelCitation();
                } else if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  e.stopPropagation();
                  saveCitation();
                }
              }}
            />
            <div class="v2-cite-pop-actions">
              <button type="button" class="v2-cite-btn-cancel" onClick={cancelCitation}>
                Cancel
              </button>
              <button type="button" class="v2-cite-btn-save" onClick={saveCitation}>
                Save <span class="v2-kbd">↵</span>
              </button>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
