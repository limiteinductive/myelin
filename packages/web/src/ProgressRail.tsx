// Right rail: the Memory Horizon. One story, told top to bottom in one row grammar
// (mark, label, figure):
//   1. what to do now: the posture, its one action, and what the due pile costs;
//   2. where every unit sits in time: one line and a four-row ledger that adds up to the total;
//   3. the way into the full Overview.
import { createEffect, createMemo, createSignal, For, onSettled, Show, useContext } from "solid-js";
import { fetchProgress, type AddedUnit, type ProgressHorizon, type ProgressResponse } from "./drillApi.js";
import { PracticeContext } from "./practiceStore.js";
import { BALANCE_LABEL, caughtUpCaption, dueSplit, effortCaption, fmtMinutes } from "./progressCopy.js";
import { inline } from "./text.js";

const CheckIcon = () => (
  <svg
    class="rp-hz-check"
    width="10"
    height="10"
    viewBox="0 0 12 12"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 6.3 5 8.8 9.7 3.6" />
  </svg>
);

/** Leads the Overview label from the mark gutter; nothing sits on the row's far right edge. */
const ChevronIcon = () => (
  <svg
    class="rp-hz-chev"
    width="8"
    height="12"
    viewBox="0 0 8 12"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 2.75 5.75 6 2.5 9.25" />
  </svg>
);

/** Hangs in the mark gutter of an added unit and turns down when the row is open. */
const DiscloseIcon = () => (
  <svg
    class="rp-added-chev"
    width="8"
    height="12"
    viewBox="0 0 8 12"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 2.75 5.75 6 2.5 9.25" />
  </svg>
);

type Bucket = "now" | "today" | "week" | "long";

/** One ledger row: the bucket's key (the tone of its stretch of the line), when, and how many. */
function BucketRow(props: { bucket: Bucket; label: string; count: number; tip: string }) {
  return (
    <div
      class={{ "rp-hz-row": true, [`is-${props.bucket}`]: true, "is-zero": props.count === 0 }}
      data-tip={props.tip}
    >
      <dt>
        <i class="rp-hz-key" aria-hidden="true" />
        {props.label}
      </dt>
      <dd>{props.count}</dd>
    </div>
  );
}

export interface MobileProgressReadout {
  time?: string;
  due?: string;
  label: string;
}

export function formatMobileProgressReadout(args: {
  data: ProgressResponse | null;
  hasTimedRun: boolean;
  fallbackDueCount: number;
}): MobileProgressReadout {
  const { data, hasTimedRun, fallbackDueCount } = args;
  if (!data) {
    if (fallbackDueCount > 0) {
      return { due: `${fallbackDueCount} due`, label: `${fallbackDueCount} due, toggle progress` };
    }
    return { due: "Progress", label: "Toggle progress" };
  }
  const todayMs = Math.max(data.session?.today_active_ms ?? 0, data.session?.active_ms ?? 0);
  const time = !hasTimedRun && todayMs >= 60_000 ? fmtMinutes(todayMs) : undefined;
  const dueTotal = data.backlog?.due?.total ?? fallbackDueCount;
  const due = dueTotal > 0 ? `${dueTotal} due` : (data.mastery?.total ?? 0) > 0 ? "Caught up" : undefined;
  if (!time && !due) {
    return { due: "Progress", label: "Toggle progress" };
  }
  const parts = [time ? `${time} today` : null, due].filter(Boolean);
  return { time, due, label: `${parts.join(", ")}, toggle progress` };
}

function fallbackHorizon(d: ProgressResponse): ProgressHorizon {
  const now = d.backlog.due.total;
  const today = d.backlog.due_later_today;
  const week = d.backlog.forecast_upcoming.reduce((a, b) => a + b, 0);
  const total = d.mastery.total;
  const long = Math.max(0, total - now - today - week);
  return {
    total,
    now,
    now_shaky: d.backlog.due.shaky,
    now_review: d.backlog.due.review,
    now_new: d.backlog.due.new,
    today,
    week,
    long,
    holding_7d: d.mastery.solid,
    holding_7d_delta: 0,
    anchored_1d: d.mastery.solid + d.mastery.learning,
    anchored_1d_delta: 0,
    week_days: d.backlog.forecast_upcoming_days.map((day, i) => ({
      day,
      count: d.backlog.forecast_upcoming[i] ?? 0,
    })),
  };
}

export function ProgressRail(props: {
  userId: string;
  open: boolean;
  overlay: boolean;
  revision: number;
  keepFresh?: boolean;
  overviewOpen?: boolean;
  onOpenOverview?: () => void;
  onStartPractice?: () => void;
  onExplore?: () => void;
  onData?: (data: ProgressResponse | null) => void;
  onCloseOverlay: () => void;
}) {
  const practice = useContext(PracticeContext)!;
  const [data, setData] = createSignal<ProgressResponse | null>(null);
  const [retryTick, setRetryTick] = createSignal(0);
  let railEl: HTMLElement | undefined;

  const tz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();

  const focusParams = createMemo(() => {
    const st = practice.state.stage;
    if (st.kind === "unit") return { unit: st.unitId, exploration: null as string | null };
    if (st.kind === "exploration") return { unit: null as string | null, exploration: st.explorationId };
    return { unit: null as string | null, exploration: null as string | null };
  });

  const shouldFetch = () => props.open || Boolean(props.keepFresh);

  const refreshKey = createMemo(() => {
    const f = focusParams();
    const qLen = practice.state.queue.length;
    const completed = Object.keys(practice.state.sittingCompletedIds).length;
    const exp = f.exploration ? practice.state.explorations.find((e) => e.id === f.exploration) : null;
    const expSig = exp ? `${exp.turns.length}:${exp.crystallized_turn_count ?? 0}:${exp.crystallized_units?.length ?? 0}` : "";
    const sess = f.unit ? practice.state.sessions[f.unit] : null;
    const v = sess?.passedVerdict;
    const verdictSig = v ? `${v.ok ? 1 : 0}:${v.probe_id ?? ""}:${v.grade ?? ""}:${v.next_in_ms ?? ""}` : "";
    return `${props.userId}|${props.revision}|${f.unit ?? ""}|${f.exploration ?? ""}|${qLen}|${completed}|${expSig}|${verdictSig}`;
  });

  createEffect(
    () => [shouldFetch(), refreshKey(), retryTick()] as const,
    ([active]) => {
      if (!active) return;
      const f = focusParams();
      const ctrl = new AbortController();
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      void fetchProgress({ tz, unit: f.unit, exploration: f.exploration }, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted) return;
          setData(res);
          props.onData?.(res);
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          if (!data()) {
            retryTimer = setTimeout(() => setRetryTick((n) => n + 1), 1500);
          }
        });
      return () => {
        ctrl.abort();
        if (retryTimer) clearTimeout(retryTimer);
      };
    },
  );

  // Close overlay on Escape.
  onSettled(() => {
    if (!props.open || !props.overlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onCloseOverlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const stageKind = () => practice.state.stage.kind;
  const activeUnitId = createMemo(() => {
    const st = practice.state.stage;
    return st.kind === "unit" ? st.unitId : null;
  });
  const activeSession = createMemo(() => {
    const id = activeUnitId();
    return id ? (practice.state.sessions[id] ?? null) : null;
  });
  const activeVerdict = createMemo(() => activeSession()?.passedVerdict ?? null);
  const verdictClosed = createMemo(() => Boolean(activeVerdict()?.ok));
  const verdictIsAgain = createMemo(() => verdictClosed() && activeVerdict()?.grade === "again");
  const creditedCount = createMemo(() => activeVerdict()?.credited_unit_ids?.length ?? 0);

  // Quiet attention hygiene: softly dim the Horizon while the learner is actively drafting an answer.
  const isDraftingMidAttempt = createMemo(() => {
    if (stageKind() !== "unit" || verdictClosed()) return false;
    const draft = activeSession()?.draft ?? "";
    return draft.trim().length > 0;
  });

  const horizon = createMemo<ProgressHorizon | null>(() => {
    const d = data();
    if (!d) return null;
    return d.horizon ?? fallbackHorizon(d);
  });

  // Units added to practice from the currently open Exploration or Briefing thread.
  // Shown quietly below Memory Horizon so they never interrupt the conversation stream.
  const [removingUnitId, setRemovingUnitId] = createSignal<string | null>(null);
  const threadAddedUnits = createMemo<AddedUnit[]>(() => {
    const st = practice.state.stage;
    if (st.kind !== "exploration" && st.kind !== "explore" && st.kind !== "frontier") return [];
    const seen = new Set<string>();
    const out: AddedUnit[] = [];
    const push = (u: AddedUnit) => {
      if (!u.unit_id || seen.has(u.unit_id)) return;
      seen.add(u.unit_id);
      out.push(u);
    };
    if (st.kind === "exploration") {
      const exp =
        practice.state.explorations.find((e) => e.id === st.explorationId) ??
        practice.state.archivedExplorations.find((e) => e.id === st.explorationId);
      for (const u of exp?.crystallized_units ?? []) push(u);
      for (const b of practice.state.sessions[`explore:${st.explorationId}`]?.beats ?? []) {
        for (const u of b.added ?? []) push(u);
      }
    } else if (st.kind === "explore") {
      for (const b of practice.state.explore.beats) {
        for (const u of b.added ?? []) push(u);
      }
    } else if (st.kind === "frontier") {
      for (const b of practice.state.sessions[`briefing:${st.frontierId}`]?.beats ?? []) {
        for (const u of b.added ?? []) push(u);
      }
    }
    return out;
  });

  const activeThreadAddedCount = createMemo(
    () => threadAddedUnits().filter((u) => !practice.state.removedUnits[u.unit_id]).length,
  );

  const handleRemoveThreadUnit = async (unitId: string) => {
    if (practice.state.removedUnits[unitId] || removingUnitId() === unitId) return;
    setRemovingUnitId(unitId);
    try {
      await practice.undoAddedUnit(unitId);
      setRetryTick((n) => n + 1);
    } finally {
      setRemovingUnitId(null);
    }
  };

  const handleOpenOverview = () => {
    props.onOpenOverview?.();
    if (props.overlay) props.onCloseOverlay();
  };

  const handleStartPractice = () => {
    props.onStartPractice?.();
    if (props.overlay) props.onCloseOverlay();
  };

  const handleExplore = () => {
    props.onExplore?.();
    if (props.overlay) props.onCloseOverlay();
  };

  return (
    <Show when={props.open && !props.overviewOpen}>
      <Show when={props.overlay}>
        <div class="v2-rail-scrim" onClick={props.onCloseOverlay} />
      </Show>
      <aside
        ref={railEl}
        class={{ "v2-rail": true, "rp-rail": true, "is-overlay": props.overlay }}
        aria-label="Memory horizon"
      >
        <Show
          when={data() && horizon()}
          fallback={
            <section class="v2-rail-sec rp-horizon">
              <div class="rp-hz-head">
                <span class="rp-hz-stance is-loading">
                  <i class="rp-hz-dot" aria-hidden="true" />
                  Loading…
                </span>
              </div>
            </section>
          }
        >
          {(() => {
            const d = () => data()!;
            const h = () => horizon()!;
            const status = () => d().balance.status;
            const cleared = () => d().backlog.cleared_today;
            const isEmpty = () => h().total === 0;
            const isPracticeStage = () => stageKind() === "unit" || stageKind() === "sitting-done";

            // The head row ends in the one thing worth doing, or, mid-sitting, in what is done.
            const headEnd = (): "practice" | "explore" | "cleared" | null => {
              if (!isPracticeStage() && h().now > 0 && props.onStartPractice) return "practice";
              if (isPracticeStage() && status() === "explore" && h().now === 0 && props.onExplore) return "explore";
              return cleared() > 0 ? "cleared" : null;
            };

            // What the due pile costs, in the Overview's own words. Always two lines tall, so a
            // verdict swapping in moves nothing; its text never leaves the label axis.
            const caption = (): { lead: string; detail: string | null } => {
              if (isEmpty()) return { lead: "Units appear here after your first exploration.", detail: null };
              if (verdictClosed()) {
                if (verdictIsAgain()) return { lead: "Queued again for the end of this sitting", detail: null };
                const n = creditedCount();
                if (n > 0) {
                  return { lead: "Cleared", detail: `Also refreshed ${n} due ${n === 1 ? "foundation" : "foundations"}` };
                }
                return { lead: "Cleared", detail: "Its next review moved further out" };
              }
              if (h().now === 0) {
                return {
                  lead: caughtUpCaption(d().backlog, false),
                  detail: cleared() > 0 && headEnd() !== "cleared" ? `${cleared()} cleared today` : null,
                };
              }
              return {
                lead: effortCaption(d().backlog) || `${h().now} due now`,
                detail: dueSplit(d().backlog.due) || null,
              };
            };

            const units = (n: number) => `${n} ${n === 1 ? "unit" : "units"}`;
            const nowTip = () => {
              if (h().now === 0) return "Nothing due right now";
              const split = dueSplit(d().backlog.due);
              return split ? `${h().now} due now: ${split}` : `${h().now} due now`;
            };
            const todayTip = () =>
              h().today > 0 ? `${h().today} more due later today` : "Nothing else due today";
            const weekTip = () => {
              if (h().week === 0) return "Nothing due over the next 6 days";
              const days = h().week_days;
              if (days.length === 0) return `${h().week} due over the next 6 days`;
              return days.map((x) => `${x.day} ${x.count}`).join(" · ");
            };
            const longTip = () =>
              h().long > 0 ? `${units(h().long)} not due for a week or more` : "Nothing scheduled a week or more out";

            const hasSittingProgress = () => Object.keys(practice.state.sittingCompletedIds).length > 0;
            const practiceActionLabel = () =>
              status() === "practice" ? (hasSittingProgress() ? "Resume" : "Start") : "Practice";

            return (
              <section
                class={{
                  "v2-rail-sec": true,
                  "rp-horizon": true,
                  "is-dimmed": isDraftingMidAttempt(),
                }}
              >
                {/* 1. Now: the posture, and the one action it calls for */}
                <div class="rp-hz-head">
                  <span class={{ "rp-hz-stance": true, [`is-${status()}`]: true }}>
                    <i class="rp-hz-dot" aria-hidden="true" />
                    {BALANCE_LABEL[status()]}
                  </span>
                  <Show when={headEnd() === "practice"}>
                    <button type="button" class="rp-hz-act" onClick={handleStartPractice}>
                      {practiceActionLabel()}
                    </button>
                  </Show>
                  <Show when={headEnd() === "explore"}>
                    <button type="button" class="rp-hz-act" onClick={handleExplore}>
                      New
                    </button>
                  </Show>
                  <Show when={headEnd() === "cleared"}>
                    <span class="rp-hz-aside">{cleared()} cleared today</span>
                  </Show>
                </div>

                <div
                  class={{
                    "rp-hz-cap": true,
                    "is-verdict-pass": verdictClosed() && !verdictIsAgain(),
                    "is-verdict-again": verdictIsAgain(),
                  }}
                >
                  <div class="rp-hz-cap-lead">
                    <Show when={verdictClosed() && !verdictIsAgain()}>
                      <CheckIcon />
                    </Show>
                    {caption().lead}
                  </div>
                  <Show when={caption().detail}>
                    <div class="rp-hz-cap-detail">{caption().detail}</div>
                  </Show>
                </div>

                <Show when={!isEmpty()}>
                  {/* 2. Time: every unit, by when it next comes due. The line is the proportion,
                      the ledger under it is the same four buckets in figures, and they add up to
                      the total under the rule. */}
                  <div class="rp-hz-sched">
                    <div class="rp-hz-strip" aria-hidden="true">
                      <Show when={h().now > 0}>
                        <span class="rp-hz-seg is-now" style={{ flex: h().now }} data-tip={nowTip()} />
                      </Show>
                      <Show when={h().today > 0}>
                        <span class="rp-hz-seg is-today" style={{ flex: h().today }} data-tip={todayTip()} />
                      </Show>
                      <Show when={h().week > 0}>
                        <span class="rp-hz-seg is-week" style={{ flex: h().week }} data-tip={weekTip()} />
                      </Show>
                      <Show when={h().long > 0}>
                        <span class="rp-hz-seg is-long" style={{ flex: h().long }} data-tip={longTip()} />
                      </Show>
                    </div>
                    <dl class="rp-hz-ledger" aria-label="When your units are next due">
                      <BucketRow bucket="now" label="Due now" count={h().now} tip={nowTip()} />
                      <BucketRow bucket="today" label="Later today" count={h().today} tip={todayTip()} />
                      <BucketRow bucket="week" label="This week" count={h().week} tip={weekTip()} />
                      <BucketRow bucket="long" label="In a week or more" count={h().long} tip={longTip()} />
                    </dl>
                  </div>

                  {/* 3. The way into the full Overview. The rule above it is the ledger's sum line
                      and belongs to the wrapper, so the button stays a whole rounded hover surface. */}
                  <div class="rp-foot">
                    <button
                      type="button"
                      class="rp-hz-foot"
                      onClick={handleOpenOverview}
                      data-tip="Open the full progress overview"
                      data-tip-side="bottom"
                    >
                      <span class="rp-hz-foot-k">
                        <ChevronIcon />
                        Overview
                      </span>
                      <span class="rp-hz-foot-v">
                        <b>{h().total}</b> {h().total === 1 ? "unit" : "units"}
                      </span>
                    </button>
                  </div>
                </Show>
              </section>
            );
          })()}
        </Show>

        {/* Exploration / Briefing only: units added to practice from this thread */}
        <Show when={threadAddedUnits().length > 0}>
          <section class="v2-rail-sec rp-added-sec" aria-label="Added to practice from this thread">
            <div class="rp-added-head">
              <span class="rp-added-label">Added to practice</span>
              <span class="rp-added-count">{activeThreadAddedCount()}</span>
            </div>
            <ul class="rp-added-list">
              <For each={threadAddedUnits()} keyed={(u) => u.unit_id}>
                {(u) => {
                  const removed = () => Boolean(practice.state.removedUnits[u().unit_id]);
                  const removing = () => removingUnitId() === u().unit_id;
                  // Two lines at rest; the row opens to the full text and its one action.
                  const [open, setOpen] = createSignal(false);
                  return (
                    <li class={{ "rp-added-item": true, "is-open": open(), "is-removed": removed() }}>
                      <button
                        type="button"
                        class="rp-added-row"
                        aria-expanded={open() ? "true" : "false"}
                        onClick={() => setOpen((v) => !v)}
                      >
                        <DiscloseIcon />
                        <span class="rp-added-text">{inline(u().text)}</span>
                      </button>
                      <Show when={open()}>
                        <div class="rp-added-foot">
                          <Show
                            when={!removed()}
                            fallback={<span class="rp-added-removed">Removed</span>}
                          >
                            <button
                              type="button"
                              class="rp-added-remove"
                              disabled={removing()}
                              onClick={() => void handleRemoveThreadUnit(u().unit_id)}
                            >
                              {removing() ? "Removing…" : "Remove"}
                            </button>
                          </Show>
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </section>
        </Show>
      </aside>
    </Show>
  );
}
