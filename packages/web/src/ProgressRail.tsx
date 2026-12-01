// Single-thing Right Rail: Proposal 1 — The Dependency Lens (Rests on -> This -> Unlocks).
// All macro stats & timers live in ProgressView (reachable from the sidebar Overview link);
// this rail stays completely quiet and focused on the active concept's local DAG neighborhood.
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, useContext } from "solid-js";
import { fetchProgress, type DependencyLensNode, type ProgressResponse } from "./drillApi.js";
import { PracticeContext } from "./practiceStore.js";
import { fmtMinutes } from "./progressCopy.js";
import { plainSidebarText } from "./sidebar.js";
import { inline } from "./text.js";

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

const JumpIcon = () => (
  <svg
    class="rp-jump"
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
    <path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4" />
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

export function ProgressRail(props: {
  userId: string;
  open: boolean;
  overlay: boolean;
  revision: number;
  keepFresh?: boolean;
  overviewOpen?: boolean;
  onOpenOverview?: () => void;
  onData?: (data: ProgressResponse | null) => void;
  onCloseOverlay: () => void;
}) {
  const practice = useContext(PracticeContext)!;
  const [data, setData] = createSignal<ProgressResponse | null>(null);
  const [peeked, setPeeked] = createSignal<Record<string, boolean>>({});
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

  // Reset peeked axioms whenever the learner moves to a different unit or thread.
  createEffect(
    () => {
      const f = focusParams();
      return `${f.unit ?? ""}|${f.exploration ?? ""}`;
    },
    () => {
      setPeeked({});
    },
  );

  const shouldFetch = () => props.open || Boolean(props.keepFresh);

  const refreshKey = createMemo(() => {
    const f = focusParams();
    const qLen = practice.state.queue.length;
    const completed = Object.keys(practice.state.sittingCompletedIds).length;
    const exp = f.exploration ? practice.state.explorations.find((e) => e.id === f.exploration) : null;
    const expSig = exp ? `${exp.turns.length}:${exp.crystallized_turn_count ?? 0}:${exp.crystallized_units?.length ?? 0}` : "";
    const sess = f.unit ? practice.state.sessions[f.unit] : null;
    const verdictSig = sess?.passedVerdict?.ok ? (sess.passedVerdict.probe_id ?? "ok") : "";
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
          // One quiet retry if the initial fetch raced server startup or a transient hiccup.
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

  const activeUnitId = createMemo(() => {
    const st = practice.state.stage;
    return st.kind === "unit" ? st.unitId : null;
  });

  const activeSession = createMemo(() => {
    const id = activeUnitId();
    return id ? practice.state.sessions[id] ?? null : null;
  });

  const verdictPassed = createMemo(() => Boolean(activeSession()?.passedVerdict?.ok));
  const creditedIds = createMemo(() => new Set(activeSession()?.passedVerdict?.credited_unit_ids ?? []));

  const isPeeked = (id: string) => Boolean(peeked()[id]);
  const togglePeek = (id: string) => setPeeked((p) => ({ ...p, [id]: !p[id] }));

  const jumpToUnit = (unitId: string) => {
    practice.selectUnit(unitId);
    if (props.overlay) props.onCloseOverlay();
  };

  const renderFoundationRow = (
    f: DependencyLensNode,
    idx: number,
    opts: { showVerdictState: boolean; isLastOverall: boolean },
  ) => {
    const refreshed = () => opts.showVerdictState && creditedIds().has(f.unit_id);
    const effectiveStatus = () => (refreshed() ? "solid" : f.status);
    const isShaky = () => effectiveStatus() !== "solid";
    const statusLabel = () => (effectiveStatus() === "solid" ? "solid" : effectiveStatus() === "new" ? "new" : "shaky");
    const open = () => isPeeked(f.unit_id);

    return (
      <div
        class={{
          "rp-lens-row": true,
          "is-node": true,
          "is-first": idx === 0,
          "is-last": opts.isLastOverall,
          "is-solid": opts.showVerdictState && !isShaky(),
          "is-shaky": opts.showVerdictState && isShaky(),
        }}
      >
        <span class="rp-node-dot" aria-hidden="true" />
        <div class="rp-node-body">
          <Show
            when={opts.showVerdictState}
            fallback={<div class="rp-node-title">{inline(f.title)}</div>}
          >
            <Show
              when={isShaky()}
              fallback={
                <div class="rp-node-line">
                  <span class="rp-node-title">{inline(f.title)}</span>
                  <span class="rp-node-status">{statusLabel()}</span>
                </div>
              }
            >
              <button
                type="button"
                class="rp-node-line rp-node-jump"
                data-tip={`Practice ${plainSidebarText(f.title)}`}
                aria-label={`${plainSidebarText(f.title)}, ${statusLabel()}. Open this unit`}
                onClick={() => jumpToUnit(f.unit_id)}
              >
                <span class="rp-node-title">{inline(f.title)}</span>
                <span class="rp-node-status">
                  {statusLabel()}
                  <JumpIcon />
                </span>
              </button>
            </Show>
            <Show when={refreshed()}>
              <div class="rp-node-note">Was due · refreshed by this rep</div>
            </Show>
          </Show>

          <Show when={f.axiom && f.axiom.trim().length > 0}>
            <button
              type="button"
              class={{ "rp-quiet-btn": true, "rp-peek": true, "is-open": open() }}
              aria-expanded={open() ? "true" : "false"}
              onClick={() => togglePeek(f.unit_id)}
            >
              <ChevronIcon />
              {open() ? "Hide axiom" : "Peek axiom"}
            </button>
            <Show when={open()}>
              <div class="rp-axiom">{inline(f.axiom!)}</div>
            </Show>
          </Show>
        </div>
      </div>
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
        aria-label="Dependency lens"
      >
        <Switch
          fallback={
            <section class="v2-rail-sec">
              <div class="v2-rail-head">
                <span class="v2-rail-label">Dependency lens</span>
              </div>
              <div class="rp-empty-note">
                {focusParams().unit || focusParams().exploration
                  ? "Loading dependencies…"
                  : "Open a practice card to see what it rests on and unlocks."}
              </div>
            </section>
          }
        >
          <Match
            when={(() => {
              const f = data()?.focus;
              return f?.kind === "unit" ? f : null;
            })()}
          >
            {(u) => {
              const unit = () => u()!;
              const foundations = () => unit().foundations ?? [];
              const unlocks = () => unit().unlocks ?? [];
              const refreshedCount = () => foundations().filter((f) => creditedIds().has(f.unit_id)).length;
              const hasFoundations = () => foundations().length > 0;
              const hasUnlocks = () => unlocks().length > 0;
              const unitLabel = () => {
                const raw = unit().label?.trim() || unit().topic?.trim();
                return raw ? plainSidebarText(raw) : "Active concept";
              };

              return (
                <>
                  <Show when={verdictPassed()}>
                    <section class="v2-rail-sec rp-lens-credit">
                      <div class="rp-credit-line">
                        <span class="rp-credit-mark">
                          <CheckIcon />
                        </span>
                        <span class="v2-rail-lead">Cleared</span>
                      </div>
                      <Show when={refreshedCount() > 0}>
                        <div class="v2-rail-cap">
                          Also refreshed {refreshedCount()} due foundation{refreshedCount() === 1 ? "" : "s"}
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <section class="v2-rail-sec">
                    <div class="rp-lens">
                      <Show when={hasFoundations()}>
                        <div class="rp-lens-row is-eyebrow is-top">
                          <span class="v2-rail-label">Rests on</span>
                          <span class="rp-count">{foundations().length}</span>
                        </div>
                        <For each={foundations()}>
                          {(f, i) =>
                            renderFoundationRow(f, i(), {
                              showVerdictState: verdictPassed(),
                              isLastOverall: false,
                            })
                          }
                        </For>
                      </Show>

                      <div class={{ "rp-lens-row": true, "is-eyebrow": true, "is-top": !hasFoundations() }}>
                        <span class="v2-rail-label">This unit · {unit().depth}</span>
                      </div>
                      <div
                        class={{
                          "rp-lens-row": true,
                          "is-node": true,
                          "is-this": true,
                          "is-cleared": verdictPassed(),
                          "is-first": !hasFoundations(),
                          "is-last": !hasUnlocks(),
                          "is-only": !hasFoundations() && !hasUnlocks(),
                        }}
                      >
                        <span class="rp-node-dot" aria-hidden="true" />
                        <div class="rp-node-body">
                          <div class="rp-node-title">{unitLabel()}</div>
                          <Show when={!hasFoundations() && !hasUnlocks()}>
                            <div class="rp-node-note">Standalone concept · no linked neighbors yet</div>
                          </Show>
                        </div>
                      </div>

                      <Show when={hasUnlocks()}>
                        <div class="rp-lens-row is-eyebrow">
                          <span class="v2-rail-label">Unlocks</span>
                          <span class="rp-count">{unlocks().length}</span>
                        </div>
                        <For each={unlocks()}>
                          {(next, i) => (
                            <div
                              class={{
                                "rp-lens-row": true,
                                "is-node": true,
                                "is-unlock": true,
                                "is-ready": verdictPassed(),
                                "is-last": i() === unlocks().length - 1,
                              }}
                            >
                              <span class="rp-node-dot" aria-hidden="true" />
                              <div class="rp-node-body">
                                <Show
                                  when={verdictPassed()}
                                  fallback={<div class="rp-node-title">{inline(next.title)}</div>}
                                >
                                  <button
                                    type="button"
                                    class="rp-node-line rp-node-jump"
                                    data-tip={`Practice ${plainSidebarText(next.title)}`}
                                    onClick={() => jumpToUnit(next.unit_id)}
                                  >
                                    <span class="rp-node-title">{inline(next.title)}</span>
                                    <span class="rp-node-status">
                                      <JumpIcon />
                                    </span>
                                  </button>
                                  <div class="rp-node-note">Now reachable</div>
                                </Show>
                              </div>
                            </div>
                          )}
                        </For>
                      </Show>
                    </div>
                  </section>
                </>
              );
            }}
          </Match>

          <Match
            when={(() => {
              const f = data()?.focus;
              return f?.kind === "exploration" ? f : null;
            })()}
          >
            {(e) => {
              const exp = () => e()!;
              const foundations = () => exp().foundations ?? [];
              const units = () => exp().units ?? [];
              return (
                <section class="v2-rail-sec">
                  <div class="rp-lens">
                    <Show when={foundations().length > 0}>
                      <div class="rp-lens-row is-eyebrow is-top">
                        <span class="v2-rail-label">Rests on</span>
                        <span class="rp-count">{foundations().length}</span>
                      </div>
                      <For each={foundations()}>
                        {(f, i) =>
                          renderFoundationRow(f, i(), {
                            showVerdictState: false,
                            isLastOverall: units().length === 0 && i() === foundations().length - 1,
                          })
                        }
                      </For>
                    </Show>

                    <div class={{ "rp-lens-row": true, "is-eyebrow": true, "is-top": foundations().length === 0 }}>
                      <span class="v2-rail-label">From this thread</span>
                      <Show when={units().length > 0}>
                        <span class="rp-count">{units().length}</span>
                      </Show>
                    </div>
                    <Show
                      when={units().length > 0}
                      fallback={
                        <div class="rp-empty-note">
                          {exp().saving
                            ? "Distilling new concepts into your graph…"
                            : "No linked concepts from this thread yet."}
                        </div>
                      }
                    >
                      <For each={units()}>
                        {(u, i) => (
                          <div
                            class={{
                              "rp-lens-row": true,
                              "is-node": true,
                              "is-this": true,
                              "is-first": foundations().length === 0 && i() === 0,
                              "is-last": i() === units().length - 1,
                              "is-only": foundations().length === 0 && units().length === 1,
                            }}
                          >
                            <span class="rp-node-dot" aria-hidden="true" />
                            <div class="rp-node-body">
                              <button
                                type="button"
                                class="rp-node-line rp-node-jump"
                                onClick={() => jumpToUnit(u.unit_id)}
                              >
                                <span class="rp-node-title">{inline(u.title)}</span>
                                <span class="rp-node-status">
                                  <JumpIcon />
                                </span>
                              </button>
                            </div>
                          </div>
                        )}
                      </For>
                    </Show>
                  </div>
                </section>
              );
            }}
          </Match>
        </Switch>
      </aside>
    </Show>
  );
}
