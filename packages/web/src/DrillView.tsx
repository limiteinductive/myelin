// Progressive Solveit-style Practice, Briefing & Exploration stage:
// Always ONE single active pad at the bottom. Reads and writes directly into the account-scoped
// PracticeStore (zero duplicated session signals, zero module-level globals, zero flush races).
import { uuidv7, type Depth } from "@myelin/core";
import { createEffect, createMemo, createSignal, For, Match, onCleanup, onSettled, Show, snapshot, Switch, useContext } from "solid-js";
import {
  buildAnnotatedLines,
  buildEditHighlightSegments,
  isAnnotationEdited,
  isCoachMessageRedundant,
  locateAnnotation,
  type InlineAnnotation,
} from "./annotate.js";
import { assembleFilledStarter, countStarterBlanks, extractHoleEntries, isMathFillExpression, parseStarterBlanks } from "./blanks.js";
import { citationLabel, extractSelectionText, formatCitedMessage, type Citation } from "./cite.js";
import {
  askDrillFollowUp,
  cancelDrillTurn,
  cancelExploreRequest,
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
  type ExploreCheckResult,
  type FlawResult,
  type Frontier,
  type McqOutcome,
} from "./drillApi.js";
import {
  CHECK_IDK_ID,
  CHECK_IDK_TEXT,
  collectUnsentCheckResults,
  BeatCheckPips,
  ExploreTurnAffordances,
  FoldChevron,
  isFailedBeat,
  LearnerSaid,
  learnerOwnWords,
  markCapturedCheckResultsSent,
  normalizeBeatChecks,
  openingSentence,
  WorkedSolutionCard,
  type CapturedCheckResult,
} from "./ExploreAffordances.js";
import { COMPACT_VIEWPORT_QUERY, PracticeContext, sessionHasWork, type Beat, type SittingSlot, type SittingSlotStatus } from "./practiceStore.js";
import { handlePadIndentKey } from "./padKeys.js";
import { formatStructuredPrompt } from "./promptFormat.js";
import { SendError } from "./sync.js";
import { tryMathHtml } from "./math.js";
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

/** Estimates visible characters of an MCQ option (ignoring LaTeX syntax overhead) to decide 2x2/3-up chip layout. */
function visibleChoiceLen(text: string): number {
  const s = text.trim();
  if (!s) return 0;
  return s
    .replace(/\\(?:left|right|mathrm|mathbf|mathbb|text|operatorname|displaystyle)\b/g, "")
    .replace(/\\[a-zA-Z]+/g, "xx")
    .replace(/[${}\^_]/g, "")
    .replace(/\s+/g, " ")
    .trim().length;
}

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

function isResumableTurnError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof SendError) {
    if (err.status === 502 || err.status === 503 || err.status === 504) return true;
    if (err.status === 409 && /in progress/i.test(err.message)) return true;
  }
  return false;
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

/** Clicks that land on these never fold or unfold a beat. */
const FOLD_SKIP =
  "a, button, input, textarea, select, summary, [role='button'], [role='tab'], .v2-msg-sec-head, .v2-exp-check";

function hasTextSelection(): boolean {
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

/**
 * Pointer and key handlers that turn a plain click on a card or reply into a fold toggle while leaving
 * text selection (drags, existing selections) and interactive children alone.
 */
function createFoldGuard(onToggle: (host: HTMLElement) => void) {
  let down: { x: number; y: number; hadSelection: boolean } | null = null;
  return {
    onPointerDown: (e: PointerEvent) => {
      down = { x: e.clientX, y: e.clientY, hadSelection: hasTextSelection() };
    },
    onClick: (e: MouseEvent) => {
      const host = e.currentTarget as HTMLElement;
      const start = down;
      down = null;
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const hit = (e.target as HTMLElement | null)?.closest(FOLD_SKIP);
      if (hit && hit !== host && host.contains(hit)) return;
      if (start && (start.hadSelection || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4)) return;
      if (hasTextSelection()) return;
      onToggle(host);
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      onToggle(e.currentTarget as HTMLElement);
    },
  };
}

type FoldGuard = ReturnType<typeof createFoldGuard>;

/**
 * Fold state for one older settled turn. A beat folds once it becomes eligible (a newer turn arrives),
 * unless the learner already toggled it; it is always open while ineligible.
 */
function createBeatFold(eligible: () => boolean) {
  const [folded, setFolded] = createSignal(eligible());
  let userToggled = false;
  let wasEligible = eligible();
  createEffect(
    () => eligible(),
    (now) => {
      if (now && !wasEligible && !userToggled) setFolded(true);
      else if (!now) setFolded(false);
      wasEligible = now;
    },
  );
  const isFolded = () => eligible() && folded();
  const setAndKeepInView = (next: boolean, host: HTMLElement) => {
    userToggled = true;
    const beatEl = host.closest(".v2-beat");
    setFolded(next);
    // Folding a long open reply from below can leave the row above the viewport; bring it back.
    if (next && beatEl) {
      requestAnimationFrame(() => {
        if (beatEl.getBoundingClientRect().top < 0) beatEl.scrollIntoView({ block: "start" });
      });
    }
  };
  return {
    isFolded,
    /** Top card and folded row: toggles. */
    head: createFoldGuard((host) => setAndKeepInView(!folded(), host)),
    /** Open reply: only folds. */
    body: createFoldGuard((host) => setAndKeepInView(true, host)),
  };
}

/**
 * A folded older turn: one full-width row with the learner's own words (or, for an opening turn with no
 * learner message, "Opening" and the reply's first sentence) and the turn's check pips.
 */
function BeatFoldRow(props: { beat: Beat; guard: FoldGuard }) {
  const words = () => {
    const own = learnerOwnWords(props.beat.user);
    if (own) return own;
    const cite = props.beat.citations?.find((c) => c.comment.trim() || c.text.trim());
    return cite ? (cite.comment.trim() || cite.text).replace(/\s+/g, " ").trim() : "";
  };
  return (
    <div
      class="v2-beat-user v2-beat-row is-fold-head"
      role="button"
      tabindex={0}
      aria-expanded="false"
      onPointerDown={props.guard.onPointerDown}
      onClick={props.guard.onClick}
      onKeyDown={props.guard.onKeyDown}
    >
      <FoldChevron />
      <span class="v2-beat-row-text">
        <Show
          when={words()}
          fallback={
            <Show when={!props.beat.sketch} fallback={<span class="v2-beat-row-lead">Sketch</span>}>
              <span class="v2-beat-row-lead">Opening · </span>
              {inline(openingSentence(props.beat.coach))}
            </Show>
          }
        >
          {(w) => learnerInline(w())}
        </Show>
      </span>
      <BeatCheckPips beat={props.beat} />
    </div>
  );
}

/** The quiet header an open opening turn (no learner message) gets, so it still folds from the top. */
function BeatOpeningHead(props: { guard: FoldGuard }) {
  return (
    <div
      class="v2-beat-user v2-beat-opening is-fold-head"
      role="button"
      tabindex={0}
      aria-expanded="true"
      onPointerDown={props.guard.onPointerDown}
      onClick={props.guard.onClick}
      onKeyDown={props.guard.onKeyDown}
    >
      <FoldChevron />
      <span>Opening</span>
    </div>
  );
}

/**
 * A settled coach reply with click-to-collapse headings. On an open older turn, a plain click anywhere
 * in the prose folds the turn back.
 */
function CoachBody(props: { text: string; fold?: FoldGuard | undefined }) {
  return (
    <div
      class={{ "v2-verdict-body": true, "is-collapsible": Boolean(props.fold) }}
      data-citable="true"
      onPointerDown={(e) => props.fold?.onPointerDown(e)}
      onClick={(e) => props.fold?.onClick(e)}
    >
      <Body text={props.text} collapsibleHeadings />
    </div>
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
  const [activeBlankIdx, setActiveBlankIdx] = createSignal<number | null>(null);
  const [lastValidMathPreviewHtml, setLastValidMathPreviewHtml] = createSignal<string | null>(null);
  const [shortAnswerExpanded, setShortAnswerExpanded] = createSignal(false);
  const [flawSelectedStepId, setFlawSelectedStepId] = createSignal<string | null>(null);
  const [flawDraft, setFlawDraft] = createSignal("");
  const [arcSetupCollapsed, setArcSetupCollapsed] = createSignal(false);
  const [arcPeekBeatUnitId, setArcPeekBeatUnitId] = createSignal<string | null>(null);
  const [tidying, setTidying] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [mcqSubmitting, setMcqSubmitting] = createSignal<string | null>(null);
  const [mcqError, setMcqError] = createSignal<string | null>(null);
  const [gateHoldingChoiceId, setGateHoldingChoiceId] = createSignal<string | null>(null);
  const [gatePeekOpen, setGatePeekOpen] = createSignal(false);
  const [gateContinuing, setGateContinuing] = createSignal(false);
  const [diagOpening, setDiagOpening] = createSignal(false);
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
  const [branchingExplore, setBranchingExplore] = createSignal(false);

  let activeMs = 0;
  let lastActivityAt = 0;
  let loadSeq = 0;
  let loadAbort: AbortController | null = null;
  let activeAbort: AbortController | null = null;
  let activeTurnRef: { attemptId: string; turnId: string } | null = null;
  let activeExploreReqId: string | null = null;
  let postAbort: AbortController | null = null;
  let postExploreReqId: string | null = null;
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
  let mcqNextBtnEl: HTMLButtonElement | undefined;
  let mcqOptionEls: (HTMLElement | undefined)[] = [];
  let warmupTabEls: (HTMLButtonElement | undefined)[] = [];
  let pendingWarmupFocusIdx: number | null = null;
  let blankEls: (HTMLSpanElement | undefined)[] = [];
  let flawInputEl: HTMLInputElement | undefined;
  let citeTextarea!: HTMLTextAreaElement;
  let padEl!: HTMLDivElement;
  const autoGrow = () => {
    if (!textarea) return;
    const minH =
      beats().length > 0 || isCompactShortAnswer() || activeFlawPickerOpen()
        ? 36
        : isExploreMode()
          ? 72
          : 120;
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

  const cancelPending = () => {
    // Explicitly cancel server-side work (passive phone lock/reload leaves it running to finish cleanly).
    if (activeTurnRef) {
      cancelDrillTurn(activeTurnRef.attemptId, activeTurnRef.turnId);
      activeTurnRef = null;
    }
    if (activeExploreReqId) {
      cancelExploreRequest(activeExploreReqId);
      activeExploreReqId = null;
    }
    // Only abort — let `submitBeat`'s `finally` release `busy` cleanly when identity matches.
    activeAbort?.abort();
    if (!isMcq()) requestAnimationFrame(() => textarea?.focus());
  };

  const cancelPostPending = () => {
    if (postExploreReqId) {
      cancelExploreRequest(postExploreReqId);
      postExploreReqId = null;
    }
    // Only abort — never null `postAbort` here so `finally` always releases `postBusy`.
    postAbort?.abort();
  };

  const resetTransient = () => {
    loadAbort?.abort();
    loadAbort = null;
    loadSeq++;
    activeTurnRef = null;
    activeExploreReqId = null;
    postExploreReqId = null;
    activeAbort?.abort();
    postAbort?.abort();
    clearAdvanceTimer();
    setBusy(false);
    setPostBusy(false);
    setEditingBeatIdx(null);
    setEditDraft("");
    setBlankValues([]);
    setActiveBlankIdx(null);
    setLastValidMathPreviewHtml(null);
    setShortAnswerExpanded(false);
    setFlawSelectedStepId(null);
    setFlawDraft("");
    setArcSetupCollapsed(false);
    setArcPeekBeatUnitId(null);
    setCitePill(null);
    setCiteEditor(null);
    setCiteComment("");
    setPinningMap(false);
    setPinnedMap(false);
    setBumpOpen(false);
    setPreviewDelayMs(null);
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

  const warmupIds = () => practice.warmupDeckUnitIds();
  const inWarmupDeck = () => {
    const ids = warmupIds();
    return !isPreliminaryGate() && ids.length >= 2 && ids.includes(sessionKey());
  };
  const nextWarmupTarget = () => {
    const ids = warmupIds();
    if (ids.length < 2) return null;
    const cur = sessionKey();
    const curIdx = ids.indexOf(cur);
    if (curIdx < 0) return null;
    for (let offset = 1; offset < ids.length; offset++) {
      const idx = (curIdx + offset) % ids.length;
      const uid = ids[idx]!;
      const sess = practice.state.sessions[uid];
      if (!sess?.passedVerdict?.ok && !practice.state.sittingCompletedIds[uid]) {
        return { unitId: uid, idx, total: ids.length };
      }
    }
    return null;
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

  const flushMcqReadingTime = () => {
    if (!mcqOpen() || mcqShownAt <= 0) return;
    const ownerKey = sessionKey();
    const elapsed = Math.max(0, Date.now() - mcqShownAt);
    mcqShownAt = 0;
    if (elapsed > 0) {
      activeMs += elapsed;
      practice.updateUnitSession(ownerKey, (d) => {
        d.activeMs = Math.min(MCQ_LATENCY_CAP_MS, Math.round(activeMs));
      });
    }
  };

  const switchWarmupTab = (uid: string, focusTabIdx?: number) => {
    if (busy() || uid === sessionKey()) return;
    flushMcqReadingTime();
    pendingWarmupFocusIdx = typeof focusTabIdx === "number" ? focusTabIdx : null;
    practice.selectUnit(uid);
    if (typeof focusTabIdx === "number") {
      requestAnimationFrame(() => {
        const el = warmupTabEls[focusTabIdx];
        if (el && document.contains(el)) {
          el.focus();
          pendingWarmupFocusIdx = null;
        }
      });
    }
  };

  const advanceFromMcq = () => {
    const nextWarmup = inWarmupDeck() ? nextWarmupTarget() : null;
    if (nextWarmup) {
      flushMcqReadingTime();
      practice.selectUnit(nextWarmup.unitId);
      return;
    }
    transitionToNext();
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
          if (!isTouchDevice()) {
            const target = activeBlanks() ? blankEls[0] : textarea;
            target?.focus();
          }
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
      const isCompactViewport = typeof matchMedia === "function" && matchMedia(COMPACT_VIEWPORT_QUERY).matches;
      const isRetrySlot = practice.isRetryUnit(unitId);
      const plannedArc = !isRetrySlot && !practice.isManualPractice(unitId) ? practice.plannedArcForUnit(unitId) : null;
      const arcFormatsMap = plannedArc
        ? Object.fromEntries(
            plannedArc.unit_ids
              .map((uid) => [uid, practice.plannedFormatForUnit(uid)] as const)
              .filter((e): e is [string, NonNullable<(typeof e)[1]>] => Boolean(e[1])),
          )
        : null;
      const sittingArcIds = practice.allSittingArcUnitIds();
      const res = await fetchNextDrill(
        {
          unitId,
          sittingId: practice.state.sittingId,
          sittingSize: practice.state.sittingIds.length,
          compact: isCompactViewport,
          manual: practice.isManualPractice(unitId),
          retry: isRetrySlot,
          plannedRole: practice.plannedRoleForUnit(unitId),
          plannedFormat: isRetrySlot ? null : practice.plannedFormatForUnit(unitId),
          arcId: plannedArc?.arc_id ?? null,
          arcTitle: plannedArc?.title ?? null,
          arcUnitIds: plannedArc?.unit_ids ?? null,
          arcFormats: arcFormatsMap && Object.keys(arcFormatsMap).length > 0 ? arcFormatsMap : null,
          excludeSynthesisIds: sittingArcIds.length > 0 ? sittingArcIds : null,
          allowSynthesis: practice.allowSynthesisForUnit(unitId),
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
        pendingWarmupFocusIdx = null;
        requestAnimationFrame(() => {
          autoGrow();
          if (!isTouchDevice()) {
            const target = activeBlanks() ? blankEls[0] : textarea;
            target?.focus();
          }
        });
      } else if (pendingWarmupFocusIdx !== null) {
        const focusIdx = pendingWarmupFocusIdx;
        pendingWarmupFocusIdx = null;
        requestAnimationFrame(() => {
          warmupTabEls[focusIdx]?.focus();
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
  };

  const pinSelectionToMap = async () => {
    const pill = citePill();
    if (!pill || pinningMap() || pinnedMap()) return;
    setPinningMap(true);
    try {
      const topic = activeExploration()?.title ?? activeFrontier()?.title ?? null;
      const created = await createQuickUnit({ text: pill.text, topic, told: true });
      if (disposed) return;
      if (isExploreMode() || activeFrontier()) {
        const key = sessionKey();
        updateBeatsFor(key, (list) => {
          const target = list[list.length - 1];
          if (!target) return;
          const addedUnit: AddedUnit = {
            unit_id: created.unit_id,
            text: created.text,
            kind: "concept",
            observe_only: created.observe_only,
          };
          if (!target.added) target.added = [addedUnit];
          else if (!target.added.some((x) => x.unit_id === created.unit_id)) target.added.push(addedUnit);
        });
      }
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
    requestAnimationFrame(() => citeTextarea?.focus({ preventScroll: true }));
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
      citeTextarea.focus({ preventScroll: true });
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
        else if (isMcq()) advanceFromMcq();
        else transitionToNext();
      } else if (mcqOpen()) {
        handleMcqKey(e);
      } else if (activeFlawPickerOpen() && !busy() && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as HTMLElement | null;
        const inEditable = Boolean(t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable));
        if (!inEditable && /^[1-5]$/.test(e.key)) {
          const steps = flawArtifact()?.steps ?? [];
          const picked = steps[Number(e.key) - 1];
          if (picked) {
            e.preventDefault();
            setFlawSelectedStepId(picked.id);
            requestAnimationFrame(() => flawInputEl?.focus());
          }
        }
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
    const r = rep();
    if (!r) return null;
    const fillArt = r.artifact?.kind === "fill_steps" ? r.artifact : null;
    const starter = fillArt ? fillArt.lines.join("\n") : r.starter;
    if (!starter || countStarterBlanks(starter) === 0) return null;
    const isMathDerivation = Boolean(fillArt && fillArt.style === "derivation");
    const isProse = isMathDerivation || (!fillArt && isRenderedStarter(starter));
    return {
      starter,
      parsed: parseStarterBlanks(starter),
      isProse,
      isMathDerivation,
      holeIds: fillArt?.holeIds ?? Array.from({ length: countStarterBlanks(starter) }, (_, i) => `h${i + 1}`),
    };
  });

  // Persisted confirmed flaw step ID (survives unit switching and page reload).
  const flawConfirmedStepId = createMemo(() => unitSession()?.flawConfirmedStepId ?? null);

  // Restore persisted blank drafts into both reactive state and mounted contenteditable DOM spans.
  createEffect(
    () => ({
      ownerKey: sessionKey(),
      attemptKey: unitSession()?.attemptId || rep()?.attempt_id || "",
      hasBlanks: Boolean(activeBlanks()),
      saved: unitSession()?.blankDrafts,
    }),
    ({ attemptKey, hasBlanks, saved }) => {
      if (!attemptKey || !hasBlanks || !saved || saved.length === 0) return;
      if (blankValues().every((v) => !v)) {
        setBlankValues(saved.slice());
      }
      const syncDom = () => {
        for (let i = 0; i < saved.length; i++) {
          const el = blankEls[i];
          const val = saved[i] ?? "";
          if (el && el.textContent !== val) el.textContent = val;
        }
      };
      syncDom();
      requestAnimationFrame(syncDom);
    },
  );

  // Live KaTeX preview for active math derivation blank (holds last valid render; never flashes #cc0000 errors).
  const activeBlankMathRaw = createMemo(() => {
    const b = activeBlanks();
    const idx = activeBlankIdx();
    if (!b?.isMathDerivation || idx === null) return "";
    return (blankValues()[idx] ?? "").trim();
  });
  createEffect(
    () => activeBlankMathRaw(),
    (raw) => {
      if (!raw || !isMathFillExpression(raw)) {
        setLastValidMathPreviewHtml(null);
        return;
      }
      const html = tryMathHtml(raw);
      if (html !== null) setLastValidMathPreviewHtml(html);
    },
  );

  const flawArtifact = createMemo(() => {
    if (isNonUnit()) return null;
    const art = rep()?.artifact;
    return art?.kind === "flawed_steps" ? art : null;
  });

  const activeFlawPickerOpen = createMemo(() => {
    const art = flawArtifact();
    if (!art || passedVerdict()?.ok || editingBeatIdx() !== null) return false;
    // Once a step is confirmed right and we entered follow-up (`flawConfirmedStepId`), lock the step list
    // and let the learner refine their explanation in the standard follow-up pad.
    if (flawConfirmedStepId()) return false;
    const hasGradedBeat = beats().some((b) => !isFailedBeat(b) && b.kind !== "clarify");
    return !hasGradedBeat;
  });

  const isCompactShortAnswer = createMemo(() => {
    if (isNonUnit() || isMcq() || passedVerdict()?.ok || editingBeatIdx() !== null) return false;
    if (shortAnswerExpanded() || beats().length > 0) return false;
    const r = rep();
    if (!r || r.starter || r.artifact) return false;
    return r.deliverable === "short_answer";
  });

  const setBlankValue = (index: number, value: string) => {
    const ownerKey = sessionKey();
    setBlankValues((prev) => {
      const next = prev.slice();
      next[index] = value;
      if (!isNonUnit() && ownerKey) {
        practice.updateUnitSession(ownerKey, (d) => {
          d.blankDrafts = next.slice();
        });
      }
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
      const text = assembleFilledStarter(b.starter, blankValues(), note, { wrapMathFills: b.isMathDerivation });
      const holeEntries = extractHoleEntries(b.holeIds, blankValues());
      await submitBeat(text, { submittedStarter: true, holeEntries, holeNote: note || undefined });
      return;
    }
    // No blanks filled yet: send the learner's derivation/notes while keeping the blanks card open.
    await submitBeat();
  };

  const submitSpotFlaw = async () => {
    const art = flawArtifact();
    const sel = flawSelectedStepId();
    if (!art || !sel || busy()) return;
    const stepIdx = art.steps.findIndex((s) => s.id === sel);
    const reason = flawDraft().trim();
    const displayText = reason
      ? `Step ${stepIdx + 1}: ${reason}`
      : `Step ${stepIdx + 1}`;
    await submitBeat(displayText, { selectedStepId: sel });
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
    const total = list.length + 1; // choices + "I don't know"
    if (e.key === "Enter" || e.key === " ") {
      if (index === list.length) {
        e.preventDefault();
        void submitMcq("idk");
        return;
      }
      const cur = list[index];
      if (!cur) return;
      e.preventDefault();
      void submitMcq("choice", cur.id);
      return;
    }
    let next = -1;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (index + 1) % total;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (index - 1 + total) % total;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = total - 1;
    if (next < 0 || next >= total) return;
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
      d.blankDrafts = undefined;
      d.flawConfirmedStepId = null;
      d.rep = {
        ...prevRep,
        attempt_id: nextStage.attempt_id,
        ...(nextStage.exercise_id ? { exercise_id: nextStage.exercise_id } : {}),
        depth: nextStage.depth,
        prompt: nextStage.prompt,
        prompt_setup: nextStage.prompt_setup ?? null,
        prompt_requests: nextStage.prompt_requests ?? null,
        deliverable: nextStage.deliverable,
        artifact: nextStage.artifact,
        arc: nextStage.arc,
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
  const settleMcq = (ownerKey: string, res: CheckDrillResponse, expectedAttemptId?: string) => {
    if (expectedAttemptId) {
      const currentAttemptId = practice.state.sessions[ownerKey]?.attemptId ?? practice.state.sessions[ownerKey]?.rep?.attempt_id;
      if (currentAttemptId && currentAttemptId !== expectedAttemptId) return;
    }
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
      const target = mcqNextBtnEl ?? mcqVerdictEl;
      target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      const active = document.activeElement;
      if (!isTouchDevice() && (!active || active === document.body || stageEl.contains(active))) {
        target?.focus({ preventScroll: true });
      }
    });
  };

  /** Explicitly promotes a settled standalone MCQ miss/"I don't know" into diagnostic Exploration on demand. */
  const openDiagnosticExploreFromMcq = async () => {
    const r = rep();
    const ownerKey = sessionKey();
    const attemptId = mcqAttemptId();
    if (!r || !attemptId || diagOpening() || busy()) return;
    const ctrl = new AbortController();
    activeAbort = ctrl;
    setDiagOpening(true);
    setBusy(true);
    setError(null);
    try {
      const promoted = await promoteDrillAttempt(attemptId, { diagnostic_idk: true });
      if (disposed || ctrl.signal.aborted) return;
      const exp = promoted.exploration;
      const expKey = `explore:${exp.id}`;
      const diagUserText = "I don't know — help me pinpoint the gap.";
      const pendingId = uuidv7();
      const priorTurnsForApi: { role: "user" | "assistant"; text: string }[] = [];
      const seededBeats: Beat[] = [];
      for (const t of exp.turns) {
        if (t.user.trim()) priorTurnsForApi.push({ role: "user", text: t.user });
        if (t.coach.trim()) priorTurnsForApi.push({ role: "assistant", text: t.coach });
        seededBeats.push({
          user: t.user,
          coach: t.coach,
          ...(t.question ? { question: t.question } : {}),
          ...(t.check ? { check: t.check } : {}),
          ...(t.check_context ? { checkContext: t.check_context } : {}),
          ...(t.checks && t.checks.length > 0 ? { checks: t.checks } : {}),
          ...(t.branches && t.branches.length > 0 ? { branches: t.branches } : {}),
          ...(t.added && t.added.length > 0 ? { added: t.added } : {}),
        });
      }
      seededBeats.push({
        user: diagUserText,
        coach: "",
        pending: true,
        pendingId,
        statusLabel: "Narrowing down the gap…",
      });

      if (activeAbort === ctrl) activeAbort = null;
      setBusy(false);
      setDiagOpening(false);
      practice.promotePostFollowUpToExploration(ownerKey, { id: exp.id, title: exp.title }, seededBeats);

      queueMicrotask(() => {
        if (disposed || practice.stageKey() !== expKey) return;
        const diagCtrl = new AbortController();
        const diagReqId = uuidv7();
        activeAbort = diagCtrl;
        activeExploreReqId = diagReqId;
        setBusy(true);
        setError(null);
        void exploreDrill(
          {
            client_req_id: diagReqId,
            mode: "explore",
            exploration_id: exp.id,
            initial: r.prompt,
            turns: priorTurnsForApi,
            reply: diagUserText,
            diagnostic_idk: { attempt_id: attemptId, unit_id: r.unit_id },
          },
          diagCtrl.signal,
          (partial) => {
            if (disposed || diagCtrl.signal.aborted) return;
            updateBeatsFor(expKey, (list) => {
              const p = list.find((b) => b.pending && b.pendingId === pendingId);
              if (p) {
                p.coach = partial;
                if (partial.trim()) p.statusLabel = undefined;
              }
            });
          },
          (label) => {
            if (disposed || diagCtrl.signal.aborted) return;
            updateBeatsFor(expKey, (list) => {
              const p = list.find((b) => b.pending && b.pendingId === pendingId);
              if (p) p.statusLabel = label ?? undefined;
            });
          },
        )
          .then((diagRes) => {
            if (disposed || diagCtrl.signal.aborted) return;
            const settled: Beat = {
              user: diagUserText,
              coach: diagRes.message,
              ...(diagRes.question ? { question: diagRes.question } : {}),
              ...(diagRes.check ? { check: diagRes.check } : {}),
              ...(diagRes.check_context ? { checkContext: diagRes.check_context } : {}),
              ...(diagRes.checks && diagRes.checks.length > 0 ? { checks: diagRes.checks } : {}),
              ...(diagRes.branches && diagRes.branches.length > 0 ? { branches: diagRes.branches } : {}),
              ...(diagRes.added_units && diagRes.added_units.length > 0 ? { added: diagRes.added_units } : {}),
              ...(diagRes.failed ? { failed: true } : {}),
            };
            updateBeatsFor(expKey, (list) => {
              const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
              if (idx >= 0) list[idx] = settled;
              else list.push(settled);
            });
            void practice.refreshExplorations();
            requestAnimationFrame(() => {
              autoGrow();
              scrollPadIntoView();
            });
          })
          .catch((err) => {
            const aborted = diagCtrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError");
            if (aborted) {
              updateBeatsFor(expKey, (list) => {
                const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
                if (idx >= 0) list.splice(idx, 1);
              });
              return;
            }
            if (disposed) return;
            updateBeatsFor(expKey, (list) => {
              const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
              const failedBeat: Beat = {
                user: diagUserText,
                coach: err instanceof Error ? err.message : "Could not generate diagnostic checks.",
                failed: true,
              };
              if (idx >= 0) list[idx] = failedBeat;
              else list.push(failedBeat);
            });
          })
          .finally(() => {
            if (activeExploreReqId === diagReqId) activeExploreReqId = null;
            if (activeAbort === diagCtrl) {
              activeAbort = null;
              if (!disposed) setBusy(false);
            }
          });
      });
    } catch (e) {
      if (!disposed) setMcqError(e instanceof Error ? e.message : "Couldn't open diagnostic exploration just now.");
    } finally {
      if (activeAbort === ctrl) activeAbort = null;
      if (!disposed) {
        setDiagOpening(false);
        setBusy(false);
      }
    }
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

      // Settle in-place (including "I don't know"): preserves sitting/warm-up deck position while
      // exposing an explicit "Explore why" action beside the bottom Next row.
      settleMcq(ownerKey, res, attemptId);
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
    if (editable || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "?") {
      e.preventDefault();
      void submitMcq("idk");
      return;
    }
    if (e.shiftKey) return;
    // Match the physical digit row too, so layouts that need Shift for digits (AZERTY) still work unshifted.
    const digit = /^[1-9]$/.test(e.key) ? Number(e.key) : Number(/^Digit([1-9])$/.exec(e.code)?.[1] ?? 0);
    const list = mcqChoices();
    if (digit === list.length + 1) {
      e.preventDefault();
      void submitMcq("idk");
      return;
    }
    const choice = digit > 0 ? list[digit - 1] : undefined;
    if (!choice) return;
    e.preventDefault();
    void submitMcq("choice", choice.id);
  };

  const executeBeatRequest = async (opts: {
    modeExplore: boolean;
    explorationId?: string | null;
    clientReqId?: string;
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
    holeEntries?: Record<string, string>;
    holeNote?: string;
    selectedStepId?: string;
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
          ...(opts.clientReqId ? { client_req_id: opts.clientReqId } : {}),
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
    if (!r || !opts.attemptId) return null;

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
        ...(opts.holeEntries ? { hole_entries: opts.holeEntries } : {}),
        ...(opts.holeNote ? { hole_note: opts.holeNote } : {}),
        ...(opts.selectedStepId ? { selected_step_id: opts.selectedStepId } : {}),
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
  };

  const submitBeat = async (
    overrideText?: string,
    opts?: {
      showPivot?: boolean;
      clarify?: boolean;
      submittedStarter?: boolean;
      holeEntries?: Record<string, string>;
      holeNote?: string;
      selectedStepId?: string;
      fromDeck?: boolean;
      preserveComposer?: boolean;
    },
  ) => {
    const showPivot = Boolean(opts?.showPivot);
    const clarify = Boolean(opts?.clarify);
    const submittedStarter = Boolean(opts?.submittedStarter);
    const preserveComposer = Boolean(opts?.preserveComposer);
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
    const rawCitations = preserveComposer ? [] : snapshot(citations());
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
    const exploreReqId = modeExplore ? uuidv7() : undefined;
    activeTurnRef = attemptId && turnId ? { attemptId, turnId } : null;
    activeExploreReqId = exploreReqId ?? null;
    const expectedRevision = !modeExplore && !frontier ? practice.state.sessions[ownerKey]?.revision : undefined;
    const pendingBeat: Beat = {
      user: text,
      ...(beatKind ? { kind: beatKind } : {}),
      showPivot,
      ...(opts?.holeEntries ? { holeEntries: opts.holeEntries } : {}),
      ...(opts?.holeNote ? { holeNote: opts.holeNote } : {}),
      ...(opts?.selectedStepId ? { selectedStepId: opts.selectedStepId } : {}),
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
        if (!preserveComposer) {
          d.draft = "";
          d.citations = [];
        }
      });
    } else {
      practice.updateUnitSession(ownerKey, (d) => {
        if (!clarify && latencyMs !== null) d.activeMs = latencyMs;
        d.beats.push(pendingBeat);
        if (!preserveComposer) {
          if (!clarify) d.draft = "";
          d.citations = [];
        }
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
        clientReqId: exploreReqId,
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
        holeEntries: opts?.holeEntries,
        holeNote: opts?.holeNote,
        selectedStepId: opts?.selectedStepId,
        signal: ctrl.signal,
        onDelta,
        onStatus,
      });
      if (!out || disposed || ctrl.signal.aborted) {
        updateBeatsFor(ownerKey, (list) => {
          const idx = list.findIndex((b) => b.pending && b.pendingId === pendingId);
          if (idx >= 0) list.splice(idx, 1);
        });
        if (!disposed && !preserveComposer) {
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
      if (out.kind === "drill" && out.res.flaw_result?.correct_line && !out.res.ok) {
        const confirmedId = out.res.flaw_result.selected_step_id;
        practice.updateUnitSession(ownerKey, (d) => {
          d.flawConfirmedStepId = confirmedId;
        });
      }
      if (out.kind === "drill" && out.res.ok) {
        practice.updateUnitSession(ownerKey, (d) => {
          d.blankDrafts = undefined;
          d.flawConfirmedStepId = null;
        });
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

      const failedExpectedRevision =
        out.kind === "drill" && typeof out.res.revision === "number" ? out.res.revision : expectedRevision;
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
        ...(failed
          ? {
              failed: true,
              showPivot,
              ...(turnId ? { turnId } : {}),
              ...(typeof failedExpectedRevision === "number" ? { expectedRevision: failedExpectedRevision } : {}),
            }
          : {}),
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
        if (!disposed && !preserveComposer) {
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
        showPivot,
        ...(pendingCitations.length > 0 ? { citations: pendingCitations } : {}),
        ...(turnId ? { turnId } : {}),
        ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
        ...(isResumableTurnError(e) ? { interrupted: true } : {}),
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
        activeExploreReqId = null;
        if (!disposed) setBusy(false);
      }
    }
  };

  const retryBeat = async (beatIdx: number) => {
    if (busy()) return;
    const ownerKey = sessionKey();
    const isFreshExplore = isExplore();
    const modeExplore = isExploreMode();
    const savedExp = activeExploration();
    const frontier = activeFrontier();
    const unitRep = rep();
    const allBeats = snapshot(beats());
    const target = allBeats[beatIdx];
    if (!target || target.pending) return;

    const priorBeats = allBeats.slice(0, beatIdx);
    const capturedChecks: CapturedCheckResult[] = modeExplore ? collectUnsentCheckResults(priorBeats) : [];
    const pendingCitations = target.citations ?? [];
    const testMe = Boolean(frontier && target.user === "Test me" && pendingCitations.length === 0 && !target.sketch);
    const payloadText = testMe ? "Test me on the core ideas." : formatCitedMessage(pendingCitations, target.user);
    const prevMsg = target.coach || "Could not check that reply just now.";
    const latencyMs = !modeExplore && !frontier ? currentActiveLatencyMs() : null;
    const attemptId = !modeExplore && !frontier && unitRep ? ensureAttemptId(ownerKey) : undefined;
    pauseActivity();

    const pendingId = uuidv7();
    const retryTurnId = !modeExplore && !frontier ? target.turnId || uuidv7() : undefined;
    const exploreReqId = modeExplore ? uuidv7() : undefined;
    const retryExpectedRevision =
      !modeExplore && !frontier
        ? typeof target.expectedRevision === "number"
          ? target.expectedRevision
          : practice.state.sessions[ownerKey]?.revision
        : undefined;
    const ctrl = new AbortController();
    activeAbort = ctrl;
    activeTurnRef = attemptId && retryTurnId ? { attemptId, turnId: retryTurnId } : null;
    activeExploreReqId = exploreReqId ?? null;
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
          interrupted: undefined,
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
      const retryShowPivot = Boolean(
        target.showPivot || (target.showPivot === undefined && target.user.trim() === "Show answer."),
      );
      const out = await executeBeatRequest({
        modeExplore,
        explorationId: savedExp?.id ?? null,
        clientReqId: exploreReqId,
        frontier,
        unitRep,
        attemptId,
        turnId: retryTurnId,
        expectedRevision: retryExpectedRevision,
        latencyMs,
        priorBeats,
        checkResults: capturedChecks.map((c) => c.result),
        payloadText,
        sketch: target.sketch ?? null,
        testMe,
        showPivot: retryShowPivot,
        clarify: target.kind === "clarify",
        submittedStarter: target.kind === "starter",
        holeEntries: target.holeEntries,
        holeNote: target.holeNote,
        selectedStepId: target.selectedStepId,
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
      if (out.kind === "drill" && out.res.flaw_result?.correct_line && !out.res.ok) {
        const confirmedId = out.res.flaw_result.selected_step_id;
        practice.updateUnitSession(ownerKey, (d) => {
          d.flawConfirmedStepId = confirmedId;
        });
      }
      if (out.kind === "drill" && out.res.ok) {
        practice.updateUnitSession(ownerKey, (d) => {
          d.blankDrafts = undefined;
          d.flawConfirmedStepId = null;
        });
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

      const failedRetryRevision =
        out.kind === "drill" && typeof out.res.revision === "number" ? out.res.revision : retryExpectedRevision;
      const settled: Beat = {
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
        ...(failed
          ? {
              failed: true,
              showPivot: retryShowPivot,
              ...(retryTurnId ? { turnId: retryTurnId } : {}),
              ...(typeof failedRetryRevision === "number" ? { expectedRevision: failedRetryRevision } : {}),
            }
          : {}),
      };
      if (out.kind === "explore" && out.exploration && isFreshExplore && !failed) {
        practice.promoteExploreToSaved(out.exploration, settled);
      } else {
        updateBeatsFor(ownerKey, (list) => {
          if (!failed && capturedChecks.length > 0) {
            markCapturedCheckResultsSent(list, capturedChecks);
          }
          if (list[beatIdx]) {
            list[beatIdx] = settled;
          }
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
            ...(aborted ? {} : isResumableTurnError(e) ? { interrupted: true } : { interrupted: undefined }),
            coach: aborted ? prevMsg : e instanceof Error ? e.message : "Could not check that reply just now.",
          };
        }
      });
    } finally {
      if (activeAbort === ctrl) {
        activeAbort = null;
        activeTurnRef = null;
        activeExploreReqId = null;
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
    const isResumable =
      last.interrupted === true ||
      (last.interrupted === undefined &&
        /interrupted|stream ended|failed to fetch|load failed|network|turn already in progress|timed out/i.test(
          last.coach || "",
        ));
    if (!isResumable) return;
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
    const postReqId = uuidv7();
    const ctrl = new AbortController();
    postAbort = ctrl;
    postExploreReqId = postReqId;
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
        if (!hasOverride) {
          d.postInput = "";
          d.citations = [];
        }
        d.postBeats.push(pendingBeat);
      }
    });
    if (!opts?.fromDeck) {
      requestAnimationFrame(() => postInputEl?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    }

    try {
      const res = await exploreDrill(
        {
          client_req_id: postReqId,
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
        ...(res.post_turn_id ? { serverTurnId: res.post_turn_id } : {}),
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
          if (!hasOverride) {
            if (!d.postInput) d.postInput = q;
            if (d.citations.length === 0 && pendingCitations.length > 0) d.citations.push(...pendingCitations);
          }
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
        postExploreReqId = null;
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

  // What the next rep will ask for, when it differs from this one, plus truthful synthesis companion refresh note.
  const nextDepthNote = () => {
    const v = passedVerdict();
    const r = rep();
    if (!v || !v.ok || v.grade === "again") return "";
    const parts: string[] = [];
    if (v.next_depth && r?.depth && v.next_depth !== r.depth) {
      parts.push(`next time: ${DEPTH_LABEL[v.next_depth]}`);
    }
    const credited = (v.credited_unit_ids ?? []).filter((id) => id && id !== r?.unit_id);
    if (credited.length > 0) {
      const bundledMatch = (r?.bundled_units ?? []).find((b) => credited.includes(b.unit_id));
      if (bundledMatch) {
        const shortText =
          bundledMatch.text.length > 52 ? `${bundledMatch.text.slice(0, 49).trimEnd()}…` : bundledMatch.text;
        parts.push(`also refreshed: ${shortText}`);
      } else {
        parts.push(`also refreshed ${credited.length} related`);
      }
    }
    return parts.join(" · ");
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
    hideNext?: boolean;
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
          <Show when={!props.hideNext || props.secondary}>
            <div class="v2-pass-actions">
              {props.secondary?.()}
              <Show when={!props.hideNext}>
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
              </Show>
            </div>
          </Show>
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

        {/* Prompt wrap (hidden for MCQ cards, which render their prompt inside the Open-ledger / gate card) */}
        <Show when={!isMcq()}>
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
                  const activeArc = () => (!practice.isRetryUnit(sessionKey()) ? (r().arc ?? null) : null);
                  const arcSlotMeta = () => practice.plannedArcForUnit(sessionKey());
                  const arcUnitIds = () => arcSlotMeta()?.unit_ids ?? [];
                  const peekedUnitId = () => arcPeekBeatUnitId();
                  const peekedSession = () => (peekedUnitId() ? practice.state.sessions[peekedUnitId()!] : undefined);
                  const flawArt = () => {
                    const art = r().artifact;
                    return art && art.kind === "flawed_steps" ? art : null;
                  };
                  const settledFlaw = () => passedVerdict()?.flaw_result ?? null;
                  return (
                    <>
                      <Show when={activeArc()}>
                        {(arc) => (
                          <div class="v2-arc-header">
                            <div class="v2-arc-head-bar">
                              <button
                                type="button"
                                class="v2-arc-toggle"
                                aria-expanded={!arcSetupCollapsed() ? "true" : "false"}
                                onClick={() => setArcSetupCollapsed((v) => !v)}
                              >
                                <FoldChevron />
                                <span class="v2-arc-title">{arc().title}</span>
                              </button>
                              <div class="v2-exp-deck-tabs v2-arc-pips">
                                <For each={Array.from({ length: arc().beatCount }, (_, i) => i)}>
                                  {(idx) => {
                                    const isCur = () => idx === arc().beatIndex;
                                    const beatUid = () => arcUnitIds()[idx];
                                    const beatOutcome = () => (beatUid() ? practice.state.sittingOutcomes[beatUid()!] : undefined);
                                    const canPeek = () =>
                                      Boolean(
                                        beatUid() &&
                                          !isCur() &&
                                          idx < arc().beatIndex &&
                                          practice.state.sessions[beatUid()!]?.passedVerdict?.ok,
                                      );
                                    const isPeeking = () => Boolean(beatUid() && peekedUnitId() === beatUid());
                                    return (
                                      <button
                                        type="button"
                                        class="v2-exp-deck-tab"
                                        disabled={!canPeek() && !isCur()}
                                        aria-label={`Beat ${idx + 1} of ${arc().beatCount}${canPeek() ? ", peek previous answer" : ""}`}
                                        aria-pressed={isPeeking() ? "true" : undefined}
                                        onClick={() => {
                                          const uid = beatUid();
                                          if (!uid || !canPeek()) return;
                                          setArcPeekBeatUnitId((cur) => (cur === uid ? null : uid));
                                        }}
                                      >
                                        <span
                                          class={{
                                            "v2-exp-pip": true,
                                            "is-active": isCur() || isPeeking(),
                                            "is-correct": beatOutcome() === "pass",
                                            "is-wrong": beatOutcome() === "missed" || beatOutcome() === "retry",
                                          }}
                                        >
                                          {idx + 1}
                                        </span>
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                            </div>
                            <Show when={!arcSetupCollapsed()}>
                              <div class="v2-arc-setup" data-citable="true">
                                <Body text={arc().sharedSetup} />
                              </div>
                            </Show>
                            <Show when={peekedSession()?.rep}>
                              {(ps) => {
                                const gradedBeat = () =>
                                  peekedSession()?.beats.filter((b) => !isFailedBeat(b) && b.kind !== "clarify").at(-1);
                                return (
                                  <div class="v2-arc-peek" data-citable="true">
                                    <div class="v2-arc-peek-q">{inline(ps().prompt)}</div>
                                    <Show when={gradedBeat()?.user}>
                                      <div class="v2-arc-peek-a">{learnerInline(gradedBeat()!.user)}</div>
                                    </Show>
                                    <Show when={peekedSession()?.passedVerdict?.message}>
                                      <div class="v2-arc-peek-v">
                                        <Body text={peekedSession()!.passedVerdict!.message} />
                                      </div>
                                    </Show>
                                  </div>
                                );
                              }}
                            </Show>
                          </div>
                        )}
                      </Show>

                      <PromptDisplay
                        prompt={r().prompt}
                        setup={activeArc()?.twist ?? r().prompt_setup}
                        requests={r().prompt_requests}
                      />

                      <Show when={flawArt()}>
                        {(art) => (
                          <div
                            class={{
                              "v2-flaw-ledger": true,
                              "is-code": art().style === "code",
                              "is-settled": !activeFlawPickerOpen(),
                            }}
                          >
                            <div class="v2-flaw-list" role="list" aria-label="Steps to inspect">
                              <For each={art().steps}>
                                {(step, idx) => {
                                  const isSelected = () => flawSelectedStepId() === step.id;
                                  const isConfirmed = () =>
                                    flawConfirmedStepId() === step.id ||
                                    (settledFlaw()?.correct_step_id === step.id) ||
                                    (settledFlaw()?.correct_line && settledFlaw()?.selected_step_id === step.id);
                                  const isWrongPick = () =>
                                    Boolean(
                                      settledFlaw() &&
                                        !settledFlaw()!.correct_line &&
                                        settledFlaw()!.selected_step_id === step.id,
                                    );
                                  return (
                                    <div class="v2-flaw-item" role="listitem">
                                      <button
                                        type="button"
                                        class={{
                                          "v2-flaw-step": true,
                                          "is-selected": isSelected() && activeFlawPickerOpen(),
                                          "is-confirmed": isConfirmed(),
                                          "is-wrong": isWrongPick(),
                                          "is-locked": !activeFlawPickerOpen() || busy(),
                                        }}
                                        disabled={!activeFlawPickerOpen() || busy()}
                                        aria-pressed={isSelected() ? "true" : "false"}
                                        onClick={() => {
                                          if (!activeFlawPickerOpen() || busy()) return;
                                          setFlawSelectedStepId(step.id);
                                          requestAnimationFrame(() => flawInputEl?.focus());
                                        }}
                                      >
                                        <span class="v2-flaw-num" aria-hidden="true">
                                          {idx() + 1}
                                        </span>
                                        <span class="v2-flaw-text" data-citable="true">
                                          {art().style === "code" ? <code>{step.text}</code> : inline(step.text)}
                                        </span>
                                      </button>
                                      <Show when={isSelected() && activeFlawPickerOpen()}>
                                        <form
                                          class="v2-flaw-drawer"
                                          onSubmit={(e) => {
                                            e.preventDefault();
                                            void submitSpotFlaw();
                                          }}
                                        >
                                          <input
                                            ref={(el) => {
                                              flawInputEl = el;
                                            }}
                                            type="text"
                                            class="v2-flaw-input"
                                            placeholder="Why does this step fail, or what should it be?"
                                            spellcheck="false"
                                            autocorrect="off"
                                            autocapitalize="off"
                                            disabled={busy()}
                                            value={flawDraft()}
                                            onInput={(e) => {
                                              recordActivity();
                                              setFlawDraft(e.currentTarget.value);
                                            }}
                                          />
                                          <button
                                            type="submit"
                                            class="v2-btn-primary v2-flaw-submit"
                                            disabled={busy()}
                                          >
                                            {busy() ? "Checking…" : "Check"}
                                          </button>
                                        </form>
                                      </Show>
                                    </div>
                                  );
                                }}
                              </For>
                            </div>
                          </div>
                        )}
                      </Show>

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

        {/* Bounded one-tap Open-ledger MCQ (standalone, chained Warm-Up Deck, or Stage 1 preliminary gate) */}
        <Show when={isMcq()}>
          {(() => {
            const warmupTabStatus = (uid: string): "open" | "pass" | "miss" => {
              const outcome = practice.state.sittingOutcomes[uid];
              if (outcome === "pass") return "pass";
              if (outcome === "missed" || outcome === "retry") return "miss";
              const sessVerdict = practice.state.sessions[uid]?.passedVerdict;
              if (sessVerdict?.ok) {
                const mo = sessVerdict.mcq_result?.outcome;
                return mo === "correct" ? "pass" : "miss";
              }
              return "open";
            };
            const onWarmupTabKey = (e: KeyboardEvent, idx: number) => {
              if (busy()) return;
              const ids = warmupIds();
              if (ids.length < 2) return;
              if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Home" || e.key === "End") {
                e.preventDefault();
                const nextIdx =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? ids.length - 1
                      : (idx + (e.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length;
                const nextId = ids[nextIdx];
                if (nextId) switchWarmupTab(nextId, nextIdx);
              }
            };
            const nextRowInfo = () => {
              const nw = inWarmupDeck() ? nextWarmupTarget() : null;
              if (nw) {
                const q = practice.state.queue.find((u) => u.unit_id === nw.unitId);
                const rawPreview = practice.state.promptMap[nw.unitId] || q?.prompt || q?.topic || q?.text || "";
                return {
                  meta: `Next · Warm-up ${nw.idx + 1} of ${nw.total}`,
                  preview: rawPreview || "Next warm-up question",
                };
              }
              const curId = sessionKey();
              const nextDue = practice.dueQueue().find((u) => u.unit_id !== curId);
              if (nextDue) {
                const rawPreview = practice.state.promptMap[nextDue.unit_id] || nextDue.prompt || nextDue.topic || nextDue.text || "";
                return {
                  meta: inWarmupDeck() ? "Next · Practice" : "Next",
                  preview: rawPreview || "Continue sitting",
                };
              }
              return {
                meta: "Finish sitting",
                preview: "View sitting summary",
              };
            };

            const renderMcqStage = (embedPrompt: boolean) => (
              <div ref={mcqStageEl} class="v2-mcq-stage">
                <div
                  class={{
                    "v2-mcq-ledger": true,
                    "v2-mcq": true,
                    "is-submitting": mcqSubmitting() !== null && mcqSubmitting() !== "__idk__",
                    "is-settled": !mcqOpen(),
                  }}
                >
                  <Show when={embedPrompt && inWarmupDeck()}>
                    <div class="v2-mcq-ledger-head">
                      <span class="v2-mcq-ledger-label">Warm-up</span>
                      <div class="v2-exp-deck-tabs" role="tablist" aria-label="Warm-up questions">
                        <For each={warmupIds()}>
                          {(uid, idx) => {
                            const active = () => uid === sessionKey();
                            const status = () => warmupTabStatus(uid);
                            const tabLabel = () => {
                              const st = status();
                              const suffix = st === "pass" ? ", correct" : st === "miss" ? ", missed" : "";
                              return `Warm-up ${idx() + 1} of ${warmupIds().length}${suffix}`;
                            };
                            return (
                              <button
                                ref={(el) => {
                                  warmupTabEls[idx()] = el;
                                }}
                                type="button"
                                role="tab"
                                class="v2-exp-deck-tab"
                                aria-label={tabLabel()}
                                aria-selected={active() ? "true" : "false"}
                                tabindex={active() ? 0 : -1}
                                onClick={() => switchWarmupTab(uid)}
                                onKeyDown={(e) => onWarmupTabKey(e, idx())}
                              >
                                <span
                                  class={{
                                    "v2-exp-pip": true,
                                    "is-active": active(),
                                    "is-correct": status() === "pass",
                                    "is-wrong": status() === "miss",
                                  }}
                                >
                                  <Switch fallback={idx() + 1}>
                                    <Match when={status() === "pass"}>
                                      <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                        <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                                      </svg>
                                    </Match>
                                    <Match when={status() === "miss"}>
                                      <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true">
                                        <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
                                      </svg>
                                    </Match>
                                  </Switch>
                                </span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <Show when={embedPrompt && rep()}>
                    {(r) => (
                      <div class="v2-mcq-ledger-prompt" data-citable="true">
                        <PromptDisplay
                          prompt={r().prompt}
                          setup={r().mcq?.premise}
                          requests={r().mcq?.question ? [r().mcq!.question!] : undefined}
                          as="p"
                        />
                      </div>
                    )}
                  </Show>

                  <div
                    class={{
                      "v2-exp-choices": true,
                      "v2-mcq-options": true,
                      "is-settled": !mcqOpen(),
                      "is-chip-grid":
                        mcqChoices().length >= 2 &&
                        mcqChoices().length <= 4 &&
                        mcqChoices().every((c) => visibleChoiceLen(c.text) <= 28),
                    }}
                    role="group"
                    aria-label="Answer choices"
                  >
                    <For each={mcqChoices()} keyed={(c) => c.id}>
                      {(choice, i) => {
                        const selected = () => mcqSelectedId() === choice().id;
                        const isPending = () => mcqSubmitting() === choice().id;
                        const isCorrect = () =>
                          gateHoldingChoiceId() === choice().id || mcqResult()?.correct_id === choice().id;
                        const isWrongPick = () => mcqResult()?.outcome === "wrong" && selected() && !isCorrect();
                        return (
                          <div
                            ref={(el) => {
                              mcqOptionEls[i()] = el;
                            }}
                            class={{
                              "v2-exp-choice": true,
                              "v2-mcq-option": true,
                              "is-selected": selected(),
                              "is-pending": isPending(),
                              "is-correct": isCorrect(),
                              "is-wrong": isWrongPick(),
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
                            <span class="v2-exp-choice-mark v2-mcq-mark" aria-hidden="true">
                              <Switch
                                fallback={
                                  <>
                                    <span class="v2-mcq-num">{i() + 1}</span>
                                    <Show when={isPending()}>
                                      <span class="v2-spinner v2-mcq-spin" />
                                    </Show>
                                  </>
                                }
                              >
                                <Match when={isCorrect()}>
                                  <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M3.2 8.4l3.2 3.2 6.4-7" />
                                  </svg>
                                </Match>
                                <Match when={isWrongPick()}>
                                  <svg class="v2-exp-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round">
                                    <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
                                  </svg>
                                </Match>
                              </Switch>
                            </span>
                            <span class="v2-exp-choice-text v2-mcq-text" data-citable="true">
                              {inline(choice().text)}
                            </span>
                            <Show when={isCorrect() || isWrongPick()}>
                              <span class="v2-sr-only">
                                {isCorrect()
                                  ? mcqResult()?.outcome === "idk" || mcqResult()?.outcome === "revealed"
                                    ? " (Answer)"
                                    : " (Correct)"
                                  : " (Your choice)"}
                              </span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>

                  <Show when={mcqOpen()}>
                    {(() => {
                      const idkIdx = () => mcqChoices().length;
                      const isPendingIdk = () => mcqSubmitting() === "__idk__";
                      return (
                        <button
                          ref={(el) => {
                            mcqOptionEls[idkIdx()] = el;
                          }}
                          type="button"
                          class={{
                            "v2-exp-idk": true,
                            "is-pending": isPendingIdk(),
                          }}
                          aria-keyshortcuts={`? ${idkIdx() + 1}`}
                          disabled={!mcqOpen() || busy()}
                          onPointerDown={onMcqOptionPointerDown}
                          onClick={() => {
                            if (!mcqOpen() || busy()) return;
                            void submitMcq("idk");
                          }}
                          onKeyDown={(e) => onMcqOptionKey(e, idkIdx())}
                        >
                          <span class="v2-exp-choice-mark" aria-hidden="true">
                            <Show when={isPendingIdk()} fallback="?">
                              <span class="v2-spinner v2-mcq-spin" />
                            </Show>
                          </span>
                          <span>{isPendingIdk() ? "Checking…" : "I don't know"}</span>
                        </button>
                      );
                    })()}
                  </Show>

                  <Show when={mcqError()}>
                    {(msg) => (
                      <p class="v2-error-line v2-mcq-error" role="alert">
                        {msg()}
                      </p>
                    )}
                  </Show>

                  <Show when={passedVerdict()?.ok ? passedVerdict() : null}>
                    {(v) => {
                      const m = () => v()?.mcq_result ?? null;
                      const outcome = () => m()?.outcome ?? null;
                      const isGateVerdict = () => m()?.role === "preliminary";
                      const isPass = () => outcome() === "correct";
                      const isRevealedStyle = () => outcome() === "idk" || outcome() === "revealed";
                      const canExploreMiss = () =>
                        !isGateVerdict() && (outcome() === "wrong" || outcome() === "idk" || outcome() === "revealed");
                      const verdictTitle = () => {
                        const o = outcome();
                        if (o === "correct") return "Correct";
                        if (o === "assisted_correct") return "Correct with help";
                        if (o === "idk" || o === "revealed") return "Answer";
                        return "Not quite";
                      };
                      return (
                        <>
                          <div
                            ref={mcqVerdictEl}
                            class={{
                              "v2-exp-check-why": true,
                              "v2-mcq-verdict": true,
                              "is-right": isPass(),
                              "is-wrong": !isPass() && !isRevealedStyle(),
                              "is-idk": isRevealedStyle(),
                              "is-pass": isPass(),
                            }}
                            role="status"
                            tabindex={-1}
                          >
                            <span class="v2-exp-check-why-lead">{verdictTitle()}</span>
                            <Show when={m()}>
                              {(mr) => (
                                <div class="v2-exp-check-why-text v2-verdict-body" data-citable="true">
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
                              hideNext={true}
                              extraClass={`v2-mcq-ledger-foot${isGateVerdict() ? " v2-gate-foot" : ""}`}
                              secondary={
                                isGateVerdict() && m()?.can_continue_production
                                  ? () => (
                                      <button
                                        type="button"
                                        class="v2-exp-check-ask"
                                        disabled={gateContinuing()}
                                        onClick={() => void continueGateToProduction()}
                                      >
                                        {gateContinuing() ? "Opening…" : "Try the full problem anyway"}
                                      </button>
                                    )
                                  : canExploreMiss()
                                    ? () => (
                                        <button
                                          type="button"
                                          class="v2-exp-check-ask"
                                          disabled={diagOpening() || busy()}
                                          onClick={() => void openDiagnosticExploreFromMcq()}
                                        >
                                          {diagOpening() ? "Opening…" : "Explore why"}
                                        </button>
                                      )
                                    : undefined
                              }
                            />
                          </div>
                          <button
                            ref={mcqNextBtnEl}
                            type="button"
                            class="v2-exp-next v2-mcq-next"
                            onClick={advanceFromMcq}
                          >
                            <span class="v2-exp-next-meta">{nextRowInfo().meta}</span>
                            <span class="v2-exp-next-prompt">{inline(nextRowInfo().preview)}</span>
                          </button>
                        </>
                      );
                    }}
                  </Show>
                </div>
              </div>
            );

            return (
              <Show when={isPreliminaryGate()} fallback={renderMcqStage(true)}>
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
                              setup={r().mcq?.premise ?? r().prompt_setup}
                              requests={r().mcq?.question ? [r().mcq!.question!] : r().prompt_requests}
                            />
                          </div>
                        )}
                      </Show>
                      {renderMcqStage(false)}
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
                // Older settled Exploration turns fold to one question row; work beats never do.
                const foldEligible = () =>
                  isExploreMode() &&
                  idx() < beats().length - 1 &&
                  !beat.pending &&
                  !failed() &&
                  !isEditing() &&
                  !isFinalPass() &&
                  !canEdit() &&
                  annoSummary().matchedCount === 0;
                const fold = createBeatFold(foldEligible);

                return (
                  <div class={{ "v2-beat": true, "is-passed": isFinalPass(), "is-folded": fold.isFolded() }}>
                    <Show when={!fold.isFolded()} fallback={<BeatFoldRow beat={beat} guard={fold.head} />}>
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
                                "is-work": isWorkBeat(),
                                "can-edit": canEdit(),
                                "is-fold-head": foldEligible(),
                              }}
                              data-citable="true"
                              role={foldEligible() ? "button" : undefined}
                              tabindex={foldEligible() ? 0 : undefined}
                              aria-expanded={foldEligible() ? "true" : undefined}
                              onPointerDown={(e) => {
                                if (foldEligible()) fold.head.onPointerDown(e);
                              }}
                              onClick={(e) => {
                                if (foldEligible()) fold.head.onClick(e);
                              }}
                              onKeyDown={(e) => {
                                if (foldEligible()) fold.head.onKeyDown(e);
                              }}
                            >
                              <Show when={foldEligible()}>
                                <FoldChevron />
                              </Show>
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
                    <Show when={foldEligible() && !(beat.user || beat.sketch || (beat.citations && beat.citations.length > 0))}>
                      <BeatOpeningHead guard={fold.head} />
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
                            <CoachBody text={beat.coach} fold={foldEligible() ? fold.body : undefined} />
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

                        <Show when={!isExploreMode() && !activeFrontier()}>
                          <AddedUnitsList
                            items={beat.added}
                            removingId={removingId()}
                            onUndo={(u) => void handleUndoAddedUnit(u)}
                            foldable={idx() < beats().length - 1}
                          />
                        </Show>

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
                            allBeats={beats()}
                            beatIdx={idx()}
                            isLatest={idx() === beats().length - 1}
                            busy={busy()}
                            onSelectChoice={(chk, cIdx, choice) => selectBeatCheckChoice("beats", idx(), chk, cIdx, choice)}
                            onDontKnow={(chk, cIdx) => selectBeatCheckChoice("beats", idx(), chk, cIdx, null)}
                            onAskWhy={(qText, hasMore) => void submitBeat(qText, { fromDeck: hasMore, preserveComposer: true })}
                            onSelectBranch={(branchTitle) => void submitBeat(branchTitle, { preserveComposer: true })}
                            onDeckInteract={noteDeckInteract}
                          />
                        </Show>

                        <Show when={isFinalPass()}>
                          <VerdictFoot label={intervalLabel} note={nextDepthNote} clean={isCleanPass} />
                        </Show>
                      </div>
                    </Show>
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
                  const foldEligible = () => idx() < postBeats().length - 1 && !beat.pending && !failed();
                  const fold = createBeatFold(foldEligible);
                  const hasHead = () => Boolean(beat.user || (beat.citations && beat.citations.length > 0));
                  return (
                    <div class={{ "v2-beat": true, "is-folded": fold.isFolded() }}>
                      <Show when={!fold.isFolded()} fallback={<BeatFoldRow beat={beat} guard={fold.head} />}>
                      <Show when={hasHead() || !foldEligible()} fallback={<BeatOpeningHead guard={fold.head} />}>
                        <div
                          class={{ "v2-beat-user": true, "is-fold-head": foldEligible() }}
                          data-citable="true"
                          role={foldEligible() ? "button" : undefined}
                          tabindex={foldEligible() ? 0 : undefined}
                          aria-expanded={foldEligible() ? "true" : undefined}
                          onPointerDown={(e) => {
                            if (foldEligible()) fold.head.onPointerDown(e);
                          }}
                          onClick={(e) => {
                            if (foldEligible()) fold.head.onClick(e);
                          }}
                          onKeyDown={(e) => {
                            if (foldEligible()) fold.head.onKeyDown(e);
                          }}
                        >
                          <Show when={foldEligible()}>
                            <FoldChevron />
                          </Show>
                          <BeatCitations items={beat.citations} />
                          <Show when={beat.user}>
                            <LearnerSaid text={beat.user} />
                          </Show>
                        </div>
                      </Show>
                      <div
                        class={{
                          "v2-beat-coach": true,
                          "is-pending": Boolean(beat.pending),
                          "is-failed": failed(),
                        }}
                      >
                        <Switch
                          fallback={
                            <CoachBody text={beat.coach} fold={foldEligible() ? fold.body : undefined} />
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
                            allBeats={postBeats()}
                            beatIdx={idx()}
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
                      </Show>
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

        {/* The ONE active pad at the bottom (hidden once rep passes, during MCQ, or while editing in place;
            during Spot-the-Flaw line picking, stays compact for clarifying questions & Show answer) */}
        <Show when={!passedVerdict()?.ok && editingBeatIdx() === null && !isMcq()}>
          <Show
            when={activeBlanks()}
            fallback={
              <div
                ref={padEl}
                class={{
                  "v2-pad": true,
                  "v2-textured": true,
                  "is-compact": beats().length > 0 || activeFlawPickerOpen(),
                  "is-short-answer": isCompactShortAnswer(),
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
                    rows={isCompactShortAnswer() || activeFlawPickerOpen() ? 1 : undefined}
                    placeholder={
                      activeFlawPickerOpen()
                        ? "Ask a clarifying question about the steps above…"
                        : beats().length > 0
                          ? "Continue, or ask…"
                          : isCompactShortAnswer()
                            ? "Short answer… (Enter to check, Shift+Enter for more lines)"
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
                      if (activeFlawPickerOpen() && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                        e.preventDefault();
                        void submitBeat(undefined, { clarify: true });
                        return;
                      }
                      if (isCompactShortAnswer() && e.key === "Enter" && e.shiftKey) {
                        setShortAnswerExpanded(true);
                        return;
                      }
                      if (
                        isCompactShortAnswer() &&
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !e.metaKey &&
                        !e.ctrlKey &&
                        !e.isComposing
                      ) {
                        e.preventDefault();
                        void submitBeat();
                        return;
                      }
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault();
                        void submitBeat(undefined, activeFlawPickerOpen() ? { clarify: true } : undefined);
                      }
                    }}
                  />
                </div>

                <div class="v2-pad-foot">
                  <div class="v2-pad-tools" />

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
                      <Show when={canSubmit() && !activeFlawPickerOpen()}>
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
                      onClick={() =>
                        busy()
                          ? cancelPending()
                          : void submitBeat(undefined, activeFlawPickerOpen() ? { clarify: true } : undefined)
                      }
                    >
                      <Show
                        when={busy()}
                        fallback={
                          <>
                            {activeFlawPickerOpen()
                              ? "Ask"
                              : isExploreMode()
                                ? beats().length > 0
                                  ? "Send"
                                  : "Explore"
                                : activeFrontier() || beats().length > 0
                                  ? "Send"
                                  : "Check"}{" "}
                            <span class="v2-kbd">{isCompactShortAnswer() || activeFlawPickerOpen() ? "↵" : "⌘↵"}</span>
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
                        <div class="v2-blank-row">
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
                                      const saved = blankValues()[seg.index] ?? unitSession()?.blankDrafts?.[seg.index];
                                      if (saved && el.textContent !== saved) el.textContent = saved;
                                      onCleanup(() => {
                                        if (blankEls[seg.index] === el) blankEls[seg.index] = undefined;
                                      });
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
                                    onFocus={() => setActiveBlankIdx(seg.index)}
                                    onBlur={(e) => {
                                      if (!e.currentTarget.innerText.trim()) e.currentTarget.textContent = "";
                                      setActiveBlankIdx((cur) => (cur === seg.index ? null : cur));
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
                                      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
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

                  <Show when={lastValidMathPreviewHtml()}>
                    {(html) => (
                      <div class="v2-blank-math-preview" innerHTML={html()} />
                    )}
                  </Show>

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
