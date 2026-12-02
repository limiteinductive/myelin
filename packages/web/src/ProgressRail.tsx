// Right rail: the Memory Horizon. One story, top to bottom:
//   1. the bar: the one thing to do now (Start practice, New exploration), or, mid-sitting, a
//      quiet band saying where the sitting stands;
//   2. the split line under it (shaky, review, new), which a card's verdict replaces in place;
//   3. the scale: one mark per unit, grouped by when it next comes due, stepping down from now
//      to later, with a one-line readout of whatever the pointer is on;
//   4. the way into the full Overview;
//   5. in an Exploration or Briefing, the units this thread added to practice.
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, useContext } from "solid-js";
import { fetchProgress, type AddedUnit, type ProgressHorizon, type ProgressResponse } from "./drillApi.js";
import { PracticeContext } from "./practiceStore.js";
import { caughtUpCaption, dueSplit, fmtMinutes } from "./progressCopy.js";
import { inline } from "./text.js";

export type HorizonZone = "now" | "today" | "week" | "long";
export type DueKind = "shaky" | "review" | "new";

export interface ScaleRun {
  zone: HorizonZone;
  kind: DueKind | null;
  /** Units in this run. */
  count: number;
  /** Marks drawn for it: equal to count unless the scale is compressed. */
  marks: number;
}

export interface FittedScale {
  runs: ScaleRun[];
  /** Mark width and the gap between marks, in px. */
  markW: number;
  markGap: number;
  /** Units per mark: 1 unless there are too many units for one mark each. */
  perMark: number;
}

const ZONE_GAP = 8;
const PITCHES = [
  { w: 2, g: 1 },
  { w: 1.5, g: 1 },
  { w: 1, g: 1 },
];

/**
 * Lay the horizon out as runs of marks that fit `width`. One mark per unit at the widest pitch
 * that fits; past the narrowest pitch, each mark stands for `perMark` units and every non-empty
 * run keeps at least one mark. "Later today" at zero is a 1px hairline between now and the week,
 * drawn only when something is due now.
 */
export function fitHorizonScale(h: ProgressHorizon, width: number): FittedScale {
  const runs: ScaleRun[] = [];
  const add = (zone: HorizonZone, kind: DueKind | null, count: number) => {
    if (count > 0) runs.push({ zone, kind, count, marks: count });
  };
  add("now", "shaky", h.now_shaky);
  add("now", "review", h.now_review);
  add("now", "new", h.now_new);
  // The kinds can lag the total; whatever they do not account for is drawn as new.
  add("now", "new", Math.max(0, h.now - h.now_shaky - h.now_review - h.now_new));
  const hasNow = h.now > 0;
  if (h.today > 0) add("today", null, h.today);
  else if (hasNow && (h.week > 0 || h.long > 0)) runs.push({ zone: "today", kind: null, count: 0, marks: 0 });
  add("week", null, h.week);
  add("long", null, h.long);

  const zones = new Set(runs.map((r) => r.zone)).size;
  const hairlines = runs.filter((r) => r.count === 0).length;
  const fixed = Math.max(0, zones - 1) * ZONE_GAP + hairlines;
  const span = (marks: number[], w: number, g: number) => {
    // Within a zone, runs sit one mark-gap apart, so a zone is one continuous comb.
    const byZone = new Map<HorizonZone, number>();
    runs.forEach((r, i) => byZone.set(r.zone, (byZone.get(r.zone) ?? 0) + marks[i]!));
    let total = fixed;
    for (const [, n] of byZone) if (n > 0) total += n * (w + g) - g;
    return total;
  };
  const counts = runs.map((r) => r.marks);
  for (const p of PITCHES) {
    if (span(counts, p.w, p.g) <= width) return { runs, markW: p.w, markGap: p.g, perMark: 1 };
  }
  const { w, g } = PITCHES[PITCHES.length - 1]!;
  const units = counts.reduce((a, b) => a + b, 0);
  let perMark = Math.max(2, Math.ceil(units / Math.max(1, Math.floor((width - fixed) / (w + g)))));
  let marks = counts;
  for (; perMark < units + 2; perMark++) {
    marks = runs.map((r) => (r.count > 0 ? Math.max(1, Math.round(r.count / perMark)) : 0));
    if (span(marks, w, g) <= width) break;
  }
  return { runs: runs.map((r, i) => ({ ...r, marks: marks[i]! })), markW: w, markGap: g, perMark };
}

/** "45 min · 6 sittings": what the due pile costs, as the bar's right side says it. */
export function barEffort(b: ProgressResponse["backlog"]): string {
  const parts: string[] = [];
  const m = b.estimated_minutes;
  if (m > 0) parts.push(m < 60 ? `${m} min` : fmtMinutes(m * 60_000));
  if (b.sittings_left > 0) parts.push(`${b.sittings_left} ${b.sittings_left === 1 ? "sitting" : "sittings"}`);
  return parts.join(" · ");
}

const capitalize = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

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

  // What the pointer is on, in the scale or in the split line: a zone, or one kind of what is due now.
  const [focus, setFocus] = createSignal<{ zone: HorizonZone; kind: DueKind | null } | null>(null);
  // The scale lays its marks out for the width it actually has (wide rail or narrow overlay).
  const [scaleWidth, setScaleWidth] = createSignal(256);
  const observeScale = (el: HTMLElement) => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number" && w > 0) setScaleWidth(Math.floor(w));
    });
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  };
  const onScalePointer = (e: PointerEvent) => {
    const t = e.target instanceof Element ? e.target : null;
    const zone = t?.closest("[data-zone]")?.getAttribute("data-zone") as HorizonZone | null | undefined;
    if (!zone) return;
    const kind = (t?.closest("[data-kind]")?.getAttribute("data-kind") as DueKind | null | undefined) ?? null;
    const f = focus();
    if (f?.zone !== zone || f?.kind !== kind) setFocus({ zone, kind });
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
              <div class="rp-bar is-status">
                <span class="rp-bar-k">Loading…</span>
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
            const hasSittingProgress = () => Object.keys(practice.state.sittingCompletedIds).length > 0;
            const clearedText = () => (cleared() > 0 ? `${cleared()} cleared today` : "");
            // "Next due in 3h" or "2 more later today"; empty when nothing is scheduled soon.
            const nextDue = () => {
              const c = caughtUpCaption(d().backlog, false);
              return c === "All caught up" ? "" : c;
            };

            // 1. The bar: the one action worth taking, or, when there is none, a quiet band.
            const bar = (): { kind: "start" | "explore" | "status"; label: string; aside: string } => {
              const effort = barEffort(d().backlog);
              if (!isPracticeStage()) {
                if (h().now > 0 && props.onStartPractice) {
                  return { kind: "start", label: hasSittingProgress() ? "Resume practice" : "Start practice", aside: effort };
                }
                if (h().now > 0) return { kind: "status", label: `${h().now} due now`, aside: effort };
                return { kind: "status", label: "Caught up", aside: nextDue() };
              }
              if (h().now === 0 && status() === "explore" && props.onExplore) {
                return { kind: "explore", label: "New exploration", aside: nextDue() || "Caught up" };
              }
              return {
                kind: "status",
                label: stageKind() === "sitting-done" ? "Sitting done" : "In sitting",
                aside: clearedText() || effort || "Caught up",
              };
            };

            // 2. The line under the bar: the due split, or a card's verdict in its place.
            const verdictLine = (): { text: string; tone: "pass" | "again" } | null => {
              if (!verdictClosed()) return null;
              if (verdictIsAgain()) return { text: "Queued again for the end of this sitting", tone: "again" };
              const n = creditedCount();
              return {
                text: n > 0 ? `Cleared · refreshed ${n} due ${n === 1 ? "foundation" : "foundations"}` : "Cleared · next review moved out",
                tone: "pass",
              };
            };
            const kinds = () =>
              (
                [
                  { kind: "shaky", n: h().now_shaky },
                  { kind: "review", n: h().now_review },
                  { kind: "new", n: h().now_new },
                ] as { kind: DueKind; n: number }[]
              ).filter((k) => k.n > 0);

            // 3. The scale: one mark per unit, grouped by when it next comes due.
            const fit = createMemo(() => fitHorizonScale(h(), scaleWidth()));
            const zones = createMemo(() => {
              const out: { zone: HorizonZone; count: number; runs: ScaleRun[] }[] = [];
              for (const r of fit().runs) {
                const last = out[out.length - 1];
                if (last && last.zone === r.zone) {
                  last.count += r.count;
                  last.runs.push(r);
                } else out.push({ zone: r.zone, count: r.count, runs: [r] });
              }
              return out;
            });
            const pitch = () => fit().markW + fit().markGap;
            const runLit = (r: ScaleRun) => {
              const f = focus();
              if (!f) return false;
              return f.kind ? r.kind === f.kind : r.zone === f.zone;
            };
            const units = (n: number) => `${n} ${n === 1 ? "unit" : "units"}`;
            const zoneSay: Record<HorizonZone, () => string> = {
              now: () => {
                const effort = barEffort(d().backlog);
                return effort ? `${h().now} due now · ${effort}` : `${h().now} due now`;
              },
              today: () => (h().today > 0 ? `${h().today} more due later today` : "Nothing else due today"),
              week: () => {
                const days = h().week_days.filter((x) => x.count > 0);
                if (days.length === 0) return `${h().week} due over the next 6 days`;
                return days.map((x) => `${x.day} ${x.count}`).join(" · ");
              },
              long: () => `${units(h().long)} not due for a week or more`,
            };
            const kindSay: Record<DueKind, () => string> = {
              shaky: () => `${h().now_shaky} shaky, due now`,
              review: () => `${h().now_review} to review, due now`,
              new: () => `${h().now_new} new, due now`,
            };
            const readout = () => {
              const f = focus();
              if (f?.kind) return kindSay[f.kind]();
              if (f) return zoneSay[f.zone]();
              return fit().perMark > 1 ? `One mark per ${fit().perMark} units` : "One mark per unit, from now to later";
            };
            const scaleLabel = () =>
              `${h().now} due now${dueSplit(d().backlog.due) ? ` (${dueSplit(d().backlog.due)})` : ""}, ` +
              `${h().today} later today, ${h().week} this week, ${h().long} in a week or more`;

            return (
              <section
                class={{
                  "v2-rail-sec": true,
                  "rp-horizon": true,
                  "is-dimmed": isDraftingMidAttempt(),
                }}
              >
                <Show
                  when={!isEmpty()}
                  fallback={<p class="rp-empty">Units appear here after your first exploration.</p>}
                >
                  <Show
                    when={bar().kind !== "status"}
                    fallback={
                      <div class="rp-bar is-status">
                        <span class="rp-bar-k">{bar().label}</span>
                        <span class="rp-bar-v">{bar().aside}</span>
                      </div>
                    }
                  >
                    <button
                      type="button"
                      class="rp-bar is-action"
                      onClick={bar().kind === "start" ? handleStartPractice : handleExplore}
                    >
                      <span class="rp-bar-k">{bar().label}</span>
                      <span class="rp-bar-v">{bar().aside}</span>
                    </button>
                  </Show>

                  {/* One line, always: a verdict swaps in where the split was, so nothing moves. */}
                  <div
                    class={{
                      "rp-line": true,
                      "is-pass": verdictLine()?.tone === "pass",
                      "is-again": verdictLine()?.tone === "again",
                    }}
                    aria-live="polite"
                  >
                    <Show
                      when={verdictLine()}
                      fallback={
                        <Show when={h().now > 0} fallback={<span>{clearedText() || "Nothing due right now"}</span>}>
                          <For each={kinds()}>
                            {(k) => (
                              <span
                                class={{ "rp-kind": true, "is-hot": focus()?.kind === k.kind }}
                                onPointerEnter={() => setFocus({ zone: "now", kind: k.kind })}
                                onPointerLeave={() => setFocus(null)}
                              >
                                <b>{k.n}</b> {k.kind}
                              </span>
                            )}
                          </For>
                        </Show>
                      }
                    >
                      {verdictLine()?.text}
                    </Show>
                  </div>

                  <div
                    ref={observeScale}
                    class={{ "rp-scale": true, "has-focus": focus() !== null }}
                    role="img"
                    aria-label={scaleLabel()}
                    style={{ "--rp-mark-w": `${fit().markW}px`, "--rp-mark-gap": `${fit().markGap}px` }}
                    onPointerOver={onScalePointer}
                    onPointerLeave={() => setFocus(null)}
                  >
                    <div class="rp-scale-runs">
                      <For each={zones()}>
                        {(z) => (
                          <div
                            class={{
                              "rp-zone": true,
                              [`is-${z.zone}`]: true,
                              "is-zero": z.count === 0,
                              "is-hot": focus()?.zone === z.zone,
                            }}
                            data-zone={z.zone}
                          >
                            <Show when={z.count > 0}>
                              <span class="rp-zone-fig">{z.count}</span>
                            </Show>
                            <span class="rp-zone-marks">
                              <For each={z.runs}>
                                {(r) => (
                                  <span
                                    class={{
                                      "rp-run": true,
                                      [`is-${r.kind ?? "plain"}`]: true,
                                      "is-lit": runLit(r),
                                    }}
                                    data-kind={r.kind ?? undefined}
                                    style={{ width: `${Math.max(1, r.marks * pitch() - fit().markGap)}px` }}
                                  />
                                )}
                              </For>
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                    <div class="rp-scale-base" />
                    <div class="rp-scale-ends" aria-hidden="true">
                      <span>Now</span>
                      <span>Later</span>
                    </div>
                    <div class="rp-read" aria-hidden="true">
                      {readout()}
                    </div>
                  </div>

                  <button
                    type="button"
                    class="rp-total"
                    onClick={handleOpenOverview}
                    data-tip="Open the full progress overview"
                    data-tip-side="bottom"
                  >
                    <b>{h().total}</b> {h().total === 1 ? "unit" : "units"} in practice
                  </button>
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
                  // One line at rest, fading out at the edge; open, the full text, its kind and Remove.
                  const [open, setOpen] = createSignal(false);
                  return (
                    <li class={{ "rp-added-item": true, "is-open": open(), "is-removed": removed() }}>
                      <button
                        type="button"
                        class="rp-added-row"
                        aria-expanded={open() ? "true" : "false"}
                        onClick={() => setOpen((v) => !v)}
                      >
                        <span class="rp-added-text">{inline(u().text)}</span>
                      </button>
                      <Show when={open()}>
                        <div class="rp-added-foot">
                          <span class="rp-added-kind">{capitalize(u().kind)}</span>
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
