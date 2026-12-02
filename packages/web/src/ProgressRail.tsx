// Right Rail: Two global instruments —
// 1. The Memory Horizon (Carbon's global temporal view: stance, Now/Today/Week/7d+ distribution,
//    honest effort / verdict caption, and durable Holding 7d+ progress linking to Overview).
// 2. Active Reflexes (Fable Proposal 6: cross-topic habits & active diagnostic slips with
//    dot-track graduation progress, spoiler-masked mid-card whenever linked to the active unit).
import { createEffect, createMemo, createSignal, For, onSettled, Show, useContext } from "solid-js";
import {
  dismissDiagnosticNote,
  fetchProgress,
  type ProgressHorizon,
  type ProgressReflex,
  type ProgressResponse,
} from "./drillApi.js";
import { PracticeContext } from "./practiceStore.js";
import { BALANCE_LABEL, caughtUpCaption, dueSplit, fmtMinutes } from "./progressCopy.js";
import { inline } from "./text.js";

const DEFAULT_VISIBLE_REFLEXES = 3;

const CheckIcon = () => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 6.3 5 8.8 9.7 3.6" />
  </svg>
);

const ChevronIcon = () => (
  <svg
    class="rp-chev"
    width="11"
    height="11"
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

function fmtSignedDelta(n: number): string {
  if (n > 0) return `+${n}/wk`;
  if (n < 0) return `${n}/wk`;
  return "";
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
  const [expandedReflexId, setExpandedReflexId] = createSignal<string | null>(null);
  const [showAllReflexes, setShowAllReflexes] = createSignal(false);
  const [dismissedIds, setDismissedIds] = createSignal<Record<string, boolean>>({});
  const [dismissingId, setDismissingId] = createSignal<string | null>(null);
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

  const allReflexes = createMemo<ProgressReflex[]>(() => {
    const dismissed = dismissedIds();
    return (data()?.reflexes ?? []).filter((r) => !dismissed[r.id]);
  });

  // Spoiler guard: during an open mid-attempt drill card, mask any diagnostic reflex tied to this unit.
  const maskedForCurrentUnit = createMemo<ProgressReflex[]>(() => {
    const uid = activeUnitId();
    if (!uid || verdictClosed()) return [];
    return allReflexes().filter((r) => r.source === "diagnostic" && r.unit_ids.includes(uid));
  });

  const unmaskedReflexes = createMemo<ProgressReflex[]>(() => {
    const maskedSet = new Set(maskedForCurrentUnit().map((r) => r.id));
    return allReflexes().filter((r) => !maskedSet.has(r.id));
  });

  const visibleReflexes = createMemo<ProgressReflex[]>(() => {
    const list = unmaskedReflexes();
    return showAllReflexes() ? list : list.slice(0, DEFAULT_VISIBLE_REFLEXES);
  });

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

  const handleJumpToUnit = (unitId: string) => {
    practice.selectUnit(unitId);
    if (props.overlay) props.onCloseOverlay();
  };

  const handleDismissReflex = async (reflex: ProgressReflex) => {
    if (reflex.source !== "diagnostic" || dismissingId()) return;
    setDismissingId(reflex.id);
    try {
      await dismissDiagnosticNote(reflex.id);
      setDismissedIds((prev) => ({ ...prev, [reflex.id]: true }));
      if (expandedReflexId() === reflex.id) setExpandedReflexId(null);
      setRetryTick((n) => n + 1);
    } catch {
      /* ignore transient error */
    } finally {
      setDismissingId(null);
    }
  };

  const renderReflexDots = (streak: number, target: number) => {
    const count = Math.max(1, Math.min(5, target));
    const filled = Math.max(0, Math.min(count, streak));
    return (
      <span class="rp-reflex-dots" aria-hidden="true">
        <For each={Array.from({ length: count }, (_, i) => i)}>
          {(i) => (
            <i
              class={{
                "is-done": i < filled,
                "is-next": i === filled && filled < count,
              }}
            />
          )}
        </For>
      </span>
    );
  };

  return (
    <Show when={props.open && !props.overviewOpen}>
      <Show when={props.overlay}>
        <div class="v2-rail-scrim" onClick={props.onCloseOverlay} />
      </Show>
      <aside
        ref={railEl}
        class={{ "v2-rail": true, "rp-rail": true, "is-overlay": props.overlay }}
        aria-label="Progress and active reflexes"
      >
        {/* 1. THE MEMORY HORIZON (Global · Temporal) */}
        <Show
          when={data() && horizon()}
          fallback={
            <section class="v2-rail-sec rp-horizon">
              <div class="v2-rail-head">
                <span class="v2-rail-label">Memory horizon</span>
              </div>
              <div class="rp-empty-note">Loading schedule…</div>
            </section>
          }
        >
          {(() => {
            const d = () => data()!;
            const h = () => horizon()!;
            const status = () => d().balance.status;
            const isEmpty = () => h().total === 0;
            const isPracticeStage = () => stageKind() === "unit" || stageKind() === "sitting-done";
            const sittingRemaining = () => {
              const q = practice.state.queue.length;
              return q > 0 ? q : h().now;
            };

            const nowTip = () => {
              if (h().now === 0) return "Nothing due right now";
              return dueSplit(d().backlog.due);
            };
            const todayTip = () =>
              h().today > 0 ? `${h().today} more due later today` : "Nothing else due today";
            const weekTip = () => {
              const days = h().week_days;
              if (days.length === 0) return `${h().week} due over the next 6 days`;
              return days.map((x) => `${x.day} ${x.count}`).join(" · ");
            };
            const longTip = () => `${h().long} ${h().long === 1 ? "unit" : "units"} scheduled 7+ days out`;

            const useAnchored = () => h().holding_7d < 5 && h().anchored_1d > h().holding_7d;
            const durableLabel = () => (useAnchored() ? "Anchored 1d+" : "Holding 7d+");
            const durableCount = () => (useAnchored() ? h().anchored_1d : h().holding_7d);
            const durableDelta = () => fmtSignedDelta(useAnchored() ? h().anchored_1d_delta : h().holding_7d_delta);

            const effortLine = () => {
              if (isEmpty()) return "Units enter here after your first exploration.";
              if (verdictClosed()) {
                if (verdictIsAgain()) return "Queued for end of sitting";
                const n = creditedCount();
                if (n > 0) {
                  return `Cleared · refreshed ${n} due ${n === 1 ? "foundation" : "foundations"}`;
                }
                const cleared = d().backlog.cleared_today;
                return cleared > 0 ? `Cleared · ${cleared} today` : "Cleared · moved rightward";
              }
              if (h().now === 0) {
                const nextCap = caughtUpCaption(d().backlog, false);
                const cleared = d().backlog.cleared_today;
                return cleared > 0 ? `${nextCap} · ${cleared} cleared today` : nextCap;
              }
              const est = fmtMinutes(d().backlog.estimated_minutes * 60_000);
              const split = dueSplit(d().backlog.due);
              return split ? `~${est} · ${split}` : `~${est}`;
            };

            return (
              <section
                class={{
                  "v2-rail-sec": true,
                  "rp-horizon": true,
                  "is-dimmed": isDraftingMidAttempt(),
                }}
              >
                <div class="rp-hz-head">
                  <span class={{ "rp-hz-stance": true, [`is-${status()}`]: true }}>
                    <i class="rp-hz-dot" aria-hidden="true" />
                    {BALANCE_LABEL[status()]}
                  </span>

                  <Show
                    when={!isPracticeStage() && h().now > 0 && props.onStartPractice}
                    fallback={
                      <Show
                        when={isPracticeStage() && status() === "explore" && h().now === 0 && props.onExplore}
                        fallback={
                          <span class={{ "rp-hz-meta": true, "is-quiet": d().backlog.cleared_today === 0 }}>
                            {d().backlog.cleared_today > 0 ? `${d().backlog.cleared_today} cleared today` : "0 today"}
                          </span>
                        }
                      >
                        <button type="button" class="rp-quiet-btn rp-hz-act" onClick={handleExplore}>
                          Explore
                        </button>
                      </Show>
                    }
                  >
                    <button type="button" class="rp-quiet-btn rp-hz-act" onClick={handleStartPractice}>
                      Practice ({sittingRemaining()})
                    </button>
                  </Show>
                </div>

                <Show when={!isEmpty()}>
                  {/* 6px proportional horizon strip strictly partitioning 100% of active units */}
                  <div
                    class="rp-hz-strip"
                    role="img"
                    aria-label={`Memory horizon across ${h().total} active units: ${h().now} due now, ${h().today} later today, ${h().week} this week, ${h().long} scheduled 7+ days out`}
                  >
                    <Show when={h().now > 0}>
                      <span class="rp-hz-seg is-now" style={{ flex: h().now }} data-tip={nowTip()}>
                        <Show when={h().now_shaky > 0}>
                          <i class="is-shaky" style={{ flex: h().now_shaky }} />
                        </Show>
                        <Show when={h().now_review > 0}>
                          <i class="is-review" style={{ flex: h().now_review }} />
                        </Show>
                        <Show when={h().now_new > 0}>
                          <i class="is-new" style={{ flex: h().now_new }} />
                        </Show>
                      </span>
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

                  {/* 4-column tabular horizon buckets */}
                  <div class="rp-hz-buckets">
                    <div class="rp-hz-col" data-tip={nowTip()}>
                      <span class="rp-hz-k">Now</span>
                      <span class={{ "rp-hz-v": true, "is-warn": h().now_shaky > 0, "is-quiet": h().now === 0 }}>
                        {h().now}
                      </span>
                    </div>
                    <div class="rp-hz-col" data-tip={todayTip()}>
                      <span class="rp-hz-k">Today</span>
                      <span class={{ "rp-hz-v": true, "is-quiet": h().today === 0 }}>
                        {h().today > 0 ? `+${h().today}` : "0"}
                      </span>
                    </div>
                    <div class="rp-hz-col" data-tip={weekTip()}>
                      <span class="rp-hz-k">Week</span>
                      <span class={{ "rp-hz-v": true, "is-quiet": h().week === 0 }}>{h().week}</span>
                    </div>
                    <div class="rp-hz-col" data-tip={longTip()}>
                      <span class="rp-hz-k">7d+</span>
                      <span class={{ "rp-hz-v": true, "is-long": h().long > 0, "is-quiet": h().long === 0 }}>
                        {h().long}
                      </span>
                    </div>
                  </div>
                </Show>

                {/* Honest 1-line effort / verdict caption (swaps in-place with 0px shift) */}
                <div
                  class={{
                    "rp-hz-cap": true,
                    "is-verdict-pass": verdictClosed() && !verdictIsAgain(),
                    "is-verdict-again": verdictIsAgain(),
                  }}
                >
                  <Show when={verdictClosed() && !verdictIsAgain()}>
                    <span class="rp-hz-check" aria-hidden="true">
                      <CheckIcon />
                    </span>
                  </Show>
                  <span>{effortLine()}</span>
                </div>

                {/* Durable progress footer -> opens full ProgressView Overview */}
                {/* The hairline lives on the wrapper so the button stays a whole rounded hover surface.
                    The chevron trails the label (as on the sidebar's Done row), not the right edge,
                    and the tip opens downward so it never covers the caption above. */}
                <Show when={!isEmpty()}>
                  <div class="rp-foot">
                    <button
                      type="button"
                      class="rp-hz-foot"
                      onClick={handleOpenOverview}
                      data-tip="Open full progress overview"
                      data-tip-side="bottom"
                    >
                      <span class="rp-hz-foot-k">
                        {durableLabel()}
                        <ChevronIcon />
                      </span>
                      <span class="rp-hz-foot-v">
                        <b>
                          {durableCount()}/{h().total}
                        </b>
                        <Show when={durableDelta()}>
                          <span class="rp-hz-delta">{durableDelta()}</span>
                        </Show>
                      </span>
                    </button>
                  </div>
                </Show>
              </section>
            );
          })()}
        </Show>

        {/* 2. ACTIVE REFLEXES (Fable Proposal 6 — Global / Cross-topic Habits & Slips) */}
        <section class="v2-rail-sec rp-reflex-sec">
          <div class="v2-rail-head">
            <span class="v2-rail-label">Active reflexes</span>
            <Show when={allReflexes().length > 0}>
              <span class="rp-count">{allReflexes().length}</span>
            </Show>
          </div>

          <Show when={maskedForCurrentUnit().length > 0}>
            <div class="rp-reflex-masked">
              {maskedForCurrentUnit().length === 1
                ? "1 reflex on this unit · reveals after check"
                : `${maskedForCurrentUnit().length} reflexes on this unit · reveal after check`}
            </div>
          </Show>

          <Show
            when={visibleReflexes().length > 0}
            fallback={
              <Show when={maskedForCurrentUnit().length === 0}>
                <div class="rp-empty-note">
                  No active slips or reflexes right now. Recurring patterns caught across sittings appear here.
                </div>
              </Show>
            }
          >
            <div class="rp-reflex-list">
              <For each={visibleReflexes()}>
                {(r) => {
                  const isExpanded = () => expandedReflexId() === r.id;
                  const matchesActivePostVerdict = () => {
                    const uid = activeUnitId();
                    return Boolean(uid && verdictClosed() && r.unit_ids.includes(uid));
                  };
                  const jumpUnitId = () => r.unit_ids.find((id) => id !== activeUnitId()) ?? null;
                  return (
                    <div
                      class={{
                        "rp-reflex-item": true,
                        "is-open": isExpanded(),
                        "is-hit-pass": matchesActivePostVerdict() && !verdictIsAgain(),
                        "is-hit-again": matchesActivePostVerdict() && verdictIsAgain(),
                      }}
                    >
                      <button
                        type="button"
                        class="rp-reflex-trigger"
                        aria-expanded={isExpanded() ? "true" : "false"}
                        onClick={() => setExpandedReflexId((cur) => (cur === r.id ? null : r.id))}
                      >
                        <div class={{ "rp-reflex-text": true, "is-clamped": !isExpanded() }}>
                          {inline(isExpanded() ? r.full_text : r.text)}
                        </div>
                        <div class="rp-reflex-track">
                          {renderReflexDots(r.streak, r.target)}
                          <span class="rp-reflex-ratio">
                            <Show when={matchesActivePostVerdict()}>
                              <span class="rp-reflex-tag">
                                {verdictIsAgain() ? "reset" : r.streak > 0 ? "clean" : "checked"}
                              </span>
                            </Show>
                            {r.streak} / {r.target}
                          </span>
                        </div>
                      </button>

                      <Show when={isExpanded()}>
                        <div class="rp-reflex-actions">
                          <Show when={jumpUnitId()}>
                            {(uid) => (
                              <button
                                type="button"
                                class="rp-quiet-btn"
                                onClick={() => handleJumpToUnit(uid()!)}
                              >
                                Practice unit
                              </button>
                            )}
                          </Show>
                          <Show when={r.source === "diagnostic"}>
                            <button
                              type="button"
                              class="rp-quiet-btn"
                              disabled={dismissingId() === r.id}
                              onClick={() => void handleDismissReflex(r)}
                            >
                              {dismissingId() === r.id ? "Clearing…" : "Clear"}
                            </button>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={allReflexes().length > 0}>
            <div class="rp-foot rp-reflex-foot">
              <span class="rp-reflex-rule">
                {allReflexes().every((r) => r.target === 2)
                  ? "Graduates at 2/2 clean"
                  : allReflexes().every((r) => r.target === 5)
                    ? "Graduates at 5/5"
                    : "Auto-graduates on clean reps"}
              </span>
              <Show when={unmaskedReflexes().length > DEFAULT_VISIBLE_REFLEXES}>
                <button
                  type="button"
                  class="rp-quiet-btn rp-reflex-more"
                  onClick={() => setShowAllReflexes((v) => !v)}
                >
                  {showAllReflexes() ? "Show fewer" : `All ${unmaskedReflexes().length}`}
                </button>
              </Show>
            </div>
          </Show>
        </section>
      </aside>
    </Show>
  );
}
