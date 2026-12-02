// The whole app: the sign-in screen, or the Myelin v2 practice shell backed by one account-scoped PracticeStore.
import { applyRunEvent, clockText, currentRun, runLeft, type Run } from "@myelin/core";
import { createEffect, createMemo, createSignal, Errored, For, Match, onSettled, Show, Switch } from "solid-js";
import { watchActivity } from "./activity.js";
import { extractSelectionText, selectionHasMath } from "./cite.js";
import { DrillView } from "./DrillView.js";
import { formatMobileProgressReadout, ProgressRail } from "./ProgressRail.js";
import { ProgressView } from "./ProgressView.js";
import { createPracticeStore, PracticeContext, sessionHasWork, sessionKeyForStage, type Stage } from "./practiceStore.js";
import { login, SignInError, Sync, type Me } from "./sync.js";
import { formatSidebarDrillLabel, plainSidebarText, sidebarLayout } from "./sidebar.js";
import { installSidebarRoll, trackSidebarOverflow } from "./sidebarRoll.js";
import { readScrollPosition, restoreScrollWhenReady, writeScrollPosition } from "./scrollRestore.js";
import { installStyledTooltips } from "./tooltip.js";
import type { ProgressResponse, QueueUnit } from "./drillApi.js";

export type Screen = { kind: "loading" } | { kind: "signin"; error?: string } | { kind: "thread"; session: Me };

const SEND_ICON = "M9 14V4M4.5 8.5 9 4l4.5 4.5";

function media(query: string): () => boolean {
  const m = typeof matchMedia === "function" ? matchMedia(query) : null;
  const [get, set] = createSignal(m?.matches ?? false);
  onSettled(() => {
    if (!m) return;
    const onChange = (e: MediaQueryListEvent) => set(e.matches);
    set(m.matches);
    m.addEventListener("change", onChange);
    return () => m.removeEventListener("change", onChange);
  });
  return get;
}

// Sidebar density: how many exploration rows show before folding the rest behind a quiet toggle.
const EXPLORATION_LIMIT = 8;
const EXPLORATION_SHOWN = 7;

const ICON_STROKE = {
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.5",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
  "aria-hidden": "true",
} as const;

const PlusIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" {...ICON_STROKE}>
    <path d="M6 2v8M2 6h8" />
  </svg>
);
const CloseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" {...ICON_STROKE}>
    <path d="M3 3l6 6M9 3l-6 6" />
  </svg>
);
const ArchiveIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" {...ICON_STROKE} stroke-width="1.2">
    <rect x="2.25" y="2.25" width="7.5" height="2.5" rx=".75" />
    <path d="M3 4.75v3.9a1.1 1.1 0 0 0 1.1 1.1h3.8A1.1 1.1 0 0 0 9 8.65v-3.9" />
    <path d="M5 7h2" />
  </svg>
);
const ChevronIcon = () => (
  <svg class="v2-sb-chev" width="12" height="12" viewBox="0 0 12 12" {...ICON_STROKE}>
    <path d="M4.5 2.75 7.75 6 4.5 9.25" />
  </svg>
);
const BranchIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" {...ICON_STROKE}>
    <path d="M3 9l6-6M4.5 3H9v4.5" />
  </svg>
);
const SidebarToggleIcon = () => (
  <svg width="15" height="15" viewBox="0 0 18 18" {...ICON_STROKE}>
    <rect x="2.5" y="3" width="13" height="12" rx="2.5" />
    <path d="M6.75 3v12" />
  </svg>
);
const BackIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" {...ICON_STROKE}>
    <path d="M12.5 8H3.5M7.5 4 3.5 8l4 4" />
  </svg>
);
const ForwardIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" {...ICON_STROKE}>
    <path d="M3.5 8h9M8.5 4l4 4-4 4" />
  </svg>
);

/** A single-line sidebar title: fades only where clipped, and rolls on a sustained hover. */
const RollingSidebarText = (props: { text: string }) => (
  <span class="v2-sb-text" ref={trackSidebarOverflow}>
    <span class="v2-sb-roll">{props.text}</span>
  </span>
);

function fmtWait(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function App(props: { screen: Screen; go: (s: Screen) => void }) {
  // Follow device light/dark preference + install styled global tooltips with clean teardown.
  onSettled(() => {
    const cleanupTips = installStyledTooltips();
    if (typeof matchMedia !== "function") return cleanupTips;
    const dark = matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const t = dark.matches ? "dark" : "light";
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t;
    };
    applyTheme();
    dark.addEventListener("change", applyTheme);
    return () => {
      dark.removeEventListener("change", applyTheme);
      cleanupTips();
    };
  });

  const signin = () => (props.screen.kind === "signin" ? props.screen : null);
  const session = () => (props.screen.kind === "thread" ? props.screen.session : null);
  return (
    <Switch>
      <Match when={signin()}>{(s) => <SignIn error={s().error} go={props.go} />}</Match>
      <Match when={session()} keyed>
        {(me) => (
          <Errored
            fallback={(_err, reset) => (
              <main class="myl-signin">
                <h1 class="v2-prompt">Something interrupted the workspace.</h1>
                <button type="button" class="v2-btn-primary" onClick={reset}>
                  Reload workspace
                </button>
              </main>
            )}
          >
            <Workspace session={me} go={props.go} />
          </Errored>
        )}
      </Match>
    </Switch>
  );
}

function SignIn(props: { error?: string | undefined; go: (s: Screen) => void }) {
  const [empty, setEmpty] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let field!: HTMLInputElement;
  const shownError = () => error() ?? props.error ?? null;

  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!field.value.trim()) return;
    setBusy(true);
    try {
      props.go({ kind: "thread", session: await login(field.value) });
    } catch (e) {
      setError(e instanceof SignInError ? e.message : "Could not reach the server.");
      setBusy(false);
    }
  };

  return (
    <main class="myl-signin">
      <span class="myl-logo" style={{ "font-size": "40px" }}>
        <svg class="myl-logo__mark" viewBox="0 0 96 96" aria-hidden="true">
          <path d="M12 88V56a18 18 0 0 1 36 0M48 88V32a18 18 0 0 1 36 0V88" fill="none" stroke="currentColor" stroke-width="12" stroke-linejoin="round" />
        </svg>
        Myelin
      </span>
      <form class="myl-composer" onSubmit={submit}>
        <div class="myl-composer__row">
          <input
            ref={field}
            class="myl-composer__field"
            type="text"
            aria-label="Invite link"
            placeholder="Paste your invite link"
            autocomplete="off"
            onInput={(e) => setEmpty(e.currentTarget.value.trim() === "")}
          />
          <button type="submit" class="myl-send" aria-label="Sign in" disabled={empty() || busy()}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
              <path d={SEND_ICON} />
            </svg>
          </button>
        </div>
      </form>
      <p class={{ "myl-trace": true, "app-warning": Boolean(shownError()) }} role="status">
        {shownError() ?? "Whoever runs this server can make you a link."}
      </p>
    </main>
  );
}

function Workspace(props: { session: Me; go: (s: Screen) => void }) {
  // Consistent 900px breakpoint matching v2.css @media (max-width: 900px)
  const narrow = media("(max-width: 900px)");
  const [sidebarOpen, setSidebarOpen] = createSignal(typeof matchMedia === "function" ? !matchMedia("(max-width: 900px)").matches : true);

  // Right Progress rail: always open while the main column has room for it beside the thread, with
  // no toggle. Below that width it is an overlay card, opened from the readout pill in the top bar.
  const [railOverlayOpen, setRailOverlayOpen] = createSignal(false);
  const [mainWidth, setMainWidth] = createSignal(typeof window !== "undefined" ? window.innerWidth : 1440);
  const railOverlay = () => mainWidth() < 980;
  const railOpen = () => (railOverlay() ? railOverlayOpen() : true);
  const toggleSidebar = () => {
    setSidebarOpen((v) => {
      const next = !v;
      if (next && railOverlay()) setRailOverlayOpen(false);
      return next;
    });
  };
  const toggleRail = () => {
    if (!railOverlay()) return;
    setRailOverlayOpen((v) => {
      const next = !v;
      if (next && narrow()) setSidebarOpen(false);
      return next;
    });
  };

  let mainEl: HTMLDivElement | undefined;
  let bodyEl: HTMLDivElement | undefined;
  let sidebarListEl: HTMLDivElement | undefined;
  const [progressRev, setProgressRev] = createSignal(0);
  const [progressData, setProgressData] = createSignal<ProgressResponse | null>(null);

  onSettled(() => {
    if (!mainEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number" && w > 0) setMainWidth(w);
    });
    ro.observe(mainEl);
    setMainWidth(mainEl.getBoundingClientRect().width || window.innerWidth);
    return () => ro.disconnect();
  });

  // Single account-scoped reactive store owned by this authenticated session.
  const practice = createPracticeStore(props.session.user.id);

  // Preserve scroll position for the active stage (`.v2-body`) and sidebar list across refreshes.
  const activeScrollKey = createMemo(() =>
    practice.state.queueLoaded ? sessionKeyForStage(practice.state.stage) : null,
  );
  let currentScrollKey: string | null = null;
  let restoringBodyScroll = false;
  let restoringSidebarScroll = false;

  onSettled(() => {
    const uid = props.session.user.id;
    let bodyRaf = 0;
    let sidebarRaf = 0;

    const flushBody = () => {
      if (!bodyEl || restoringBodyScroll || !currentScrollKey) return;
      writeScrollPosition(uid, currentScrollKey, bodyEl.scrollTop);
    };
    const flushSidebar = () => {
      if (!sidebarListEl || restoringSidebarScroll) return;
      writeScrollPosition(uid, "__sidebar", sidebarListEl.scrollTop);
    };
    const onBodyScroll = () => {
      if (restoringBodyScroll || !currentScrollKey || bodyRaf) return;
      bodyRaf = requestAnimationFrame(() => {
        bodyRaf = 0;
        flushBody();
      });
    };
    const onSidebarScroll = () => {
      if (restoringSidebarScroll || sidebarRaf) return;
      sidebarRaf = requestAnimationFrame(() => {
        sidebarRaf = 0;
        flushSidebar();
      });
    };
    const flushAll = () => {
      flushBody();
      flushSidebar();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushAll();
    };

    bodyEl?.addEventListener("scroll", onBodyScroll, { passive: true });
    sidebarListEl?.addEventListener("scroll", onSidebarScroll, { passive: true });
    window.addEventListener("pagehide", flushAll);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      if (bodyRaf) cancelAnimationFrame(bodyRaf);
      if (sidebarRaf) cancelAnimationFrame(sidebarRaf);
      bodyEl?.removeEventListener("scroll", onBodyScroll);
      sidebarListEl?.removeEventListener("scroll", onSidebarScroll);
      window.removeEventListener("pagehide", flushAll);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });

  createEffect(
    () => activeScrollKey(),
    (key) => {
      if (!key || !bodyEl) return;
      const uid = props.session.user.id;
      if (currentScrollKey && currentScrollKey !== key && !restoringBodyScroll) {
        writeScrollPosition(uid, currentScrollKey, bodyEl.scrollTop);
      }
      currentScrollKey = key;
      const saved = readScrollPosition(uid, key);
      if (saved !== null && saved > 0) {
        restoringBodyScroll = true;
        const cancel = restoreScrollWhenReady(bodyEl, saved, {
          onDone: () => {
            restoringBodyScroll = false;
          },
        });
        return () => {
          cancel();
          restoringBodyScroll = false;
        };
      }
      restoringBodyScroll = false;
      bodyEl.scrollTop = 0;
    },
  );

  createEffect(
    () => practice.state.queueLoaded,
    (loaded) => {
      if (!loaded || !sidebarListEl) return;
      const saved = readScrollPosition(props.session.user.id, "__sidebar");
      if (saved === null || saved <= 0) return;
      restoringSidebarScroll = true;
      const cancel = restoreScrollWhenReady(sidebarListEl, saved, {
        onDone: () => {
          restoringSidebarScroll = false;
        },
      });
      return () => {
        cancel();
        restoringSidebarScroll = false;
      };
    },
  );

  // Minimal Sync consumer: tracks timed runs (<Clock />), sign-out detection, and learner activity.
  const [run, setRun] = createSignal<Run | null>(null);
  const runTicking = createMemo(() => {
    const r = run();
    return r !== null && r.paused_at === null;
  });
  const [clockNow, setClockNow] = createSignal(Date.now());

  createEffect(
    () => runTicking(),
    (running) => {
      setClockNow(Date.now());
      if (!running) return;
      const t = setInterval(() => setClockNow(Date.now()), 250);
      return () => clearInterval(t);
    },
  );

  onSettled(() => {
    const s = new Sync(props.session);
    const runMap: Record<string, Run> = {};
    let folded = 0;
    let initialBacklogApplied = false;

    const pull = () => {
      if (s.signedOut) {
        s.stop();
        props.go({ kind: "signin" });
        return;
      }
      if (!s.ready) return;
      if (s.events.length > folded) {
        let hasSubstantiveEvent = false;
        for (; folded < s.events.length; folded++) {
          const ev = s.events[folded]!;
          applyRunEvent(runMap, ev);
          if (ev.type !== "activity.signal") hasSubstantiveEvent = true;
        }
        const cur = currentRun(runMap);
        setRun(cur ? { ...cur } : null);
        // Only bump progressRev on live post-ready events; initial mount already fetches fresh /api/progress.
        if (initialBacklogApplied && hasSubstantiveEvent) {
          setProgressRev((n) => n + 1);
        }
      }
      initialBacklogApplied = true;
    };

    const off = s.subscribe(pull);
    s.start();
    const unwatch = watchActivity(s);

    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          goBack();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          goForward();
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (e.key === "[" || e.key === "]") {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
        e.preventDefault();
        if (e.key === "[") goBack();
        else goForward();
      }
    };
    const onCopy = (e: ClipboardEvent) => {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!selectionHasMath(range)) return;
      const clean = extractSelectionText(range);
      if (!clean || !e.clipboardData) return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", clean);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("copy", onCopy);

    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("copy", onCopy);
      unwatch();
      off();
      s.stop();
    };
  });

  const closeSidebarOnNarrow = () => {
    if (narrow()) setSidebarOpen(false);
  };

  // ----- In-app Back / Forward navigation history -----
  type NavEntry = { stage: Stage };
  const navKey = (e: NavEntry) => sessionKeyForStage(e.stage);
  const [navStack, setNavStack] = createSignal<NavEntry[]>([]);
  const [navIdx, setNavIdx] = createSignal(-1);
  let replayingNav = false;

  const currentNavEntry = createMemo<NavEntry>(() => {
    const s = practice.state.stage;
    const stage: Stage =
      s.kind === "unit"
        ? { kind: "unit", unitId: s.unitId }
        : s.kind === "frontier"
          ? { kind: "frontier", frontierId: s.frontierId }
          : s.kind === "exploration"
            ? { kind: "exploration", explorationId: s.explorationId }
            : s.kind === "progress"
              ? { kind: "progress" }
              : { kind: "explore" };
    return { stage };
  });

  createEffect(
    () => (practice.state.queueLoaded ? currentNavEntry() : null),
    (entry) => {
      if (!entry) return;
      if (replayingNav) {
        replayingNav = false;
        return;
      }
      const stack = navStack();
      const idx = navIdx();
      const cur = idx >= 0 ? stack[idx] : undefined;
      if (cur && navKey(cur) === navKey(entry)) return;
      const next = [...stack.slice(0, idx + 1), entry].slice(-50);
      setNavStack(next);
      setNavIdx(next.length - 1);
    },
  );

  const canGoBack = () => navIdx() > 0;
  const canGoForward = () => navIdx() >= 0 && navIdx() < navStack().length - 1;

  const applyNavEntry = (entry: NavEntry) => {
    replayingNav = true;
    const s = entry.stage;
    if (s.kind === "unit") practice.selectUnit(s.unitId);
    else if (s.kind === "exploration") practice.selectExploration(s.explorationId);
    else if (s.kind === "frontier") practice.selectFrontier(s.frontierId);
    else if (s.kind === "progress") practice.selectProgress();
    else practice.selectExplore();
  };

  const goBack = () => {
    const idx = navIdx();
    if (idx <= 0) return;
    const target = navStack()[idx - 1];
    if (!target) return;
    setNavIdx(idx - 1);
    applyNavEntry(target);
  };

  const goForward = () => {
    const idx = navIdx();
    const stack = navStack();
    if (idx < 0 || idx >= stack.length - 1) return;
    const target = stack[idx + 1];
    if (!target) return;
    setNavIdx(idx + 1);
    applyNavEntry(target);
  };

  const NavChrome = () => (
    <div class="v2-nav-chrome">
      <button
        type="button"
        class="v2-icon-toggle"
        aria-label={sidebarOpen() ? "Hide sidebar" : "Show sidebar"}
        aria-pressed={sidebarOpen() ? "true" : "false"}
        data-tip="Toggle sidebar (⌘\)"
        data-tip-side="bottom"
        onClick={toggleSidebar}
      >
        <SidebarToggleIcon />
      </button>
      <button
        type="button"
        class="v2-icon-toggle"
        aria-label="Back"
        disabled={!canGoBack()}
        data-tip={canGoBack() ? "Back (⌘[)" : undefined}
        data-tip-side="bottom"
        onClick={goBack}
      >
        <BackIcon />
      </button>
      <button
        type="button"
        class="v2-icon-toggle"
        aria-label="Forward"
        disabled={!canGoForward()}
        data-tip={canGoForward() ? "Forward (⌘])" : undefined}
        data-tip-side="bottom"
        onClick={goForward}
      >
        <ForwardIcon />
      </button>
    </div>
  );

  // ----- Sidebar view state (session-only; the record lives in the practice store) -----
  const stageUnitId = () => (practice.state.stage.kind === "unit" ? practice.state.stage.unitId : null);
  const isUnitActive = (id: string) => stageUnitId() === id;

  const [explorationsExpanded, setExplorationsExpanded] = createSignal(false);
  const visibleExplorations = createMemo(() => {
    const all = practice.state.explorations;
    if (explorationsExpanded() || all.length <= EXPLORATION_LIMIT) return all;
    const head = all.slice(0, EXPLORATION_SHOWN);
    const stage = practice.state.stage;
    const activeId = stage.kind === "exploration" ? stage.explorationId : null;
    const active = activeId ? all.find((e) => e.id === activeId) : undefined;
    return active && !head.includes(active) ? [...head, active] : head;
  });
  const hiddenExplorations = () => practice.state.explorations.length - visibleExplorations().length;

  const drillRow = (u: QueueUnit, done = false) => {
    const isActive = () => isUnitActive(u.unit_id);
    const isDone = () => done || practice.state.justCompletedId === u.unit_id;
    return (
      <button
        type="button"
        class={{ "v2-sb-item": true, "is-active": isActive(), "is-done": isDone() }}
        aria-current={isActive() ? "true" : undefined}
        onClick={() => {
          practice.selectUnit(u.unit_id);
          closeSidebarOnNarrow();
        }}
      >
        <RollingSidebarText
          text={formatSidebarDrillLabel(
            practice.sidebarLabel(u),
            [u.topic || u.kind, u.depth].filter(Boolean).join(" · "),
          )}
        />
      </button>
    );
  };

  const layout = () =>
    sidebarLayout({
      due: practice.dueQueue().length,
      backlog: practice.backlogDueCount(),
      done: practice.doneQueue().length,
      archived: practice.state.archivedExplorations.length,
      briefings: practice.state.frontiers.length,
    });

  const isPracticeActive = () => {
    const s = practice.state.stage;
    if (s.kind === "sitting-done") return true;
    if (s.kind !== "unit") return false;
    return practice.dueQueue().some((u) => u.unit_id === s.unitId);
  };

  /** Size of the sitting the Practice button would start, when it would start one. */
  const nextSittingSize = () =>
    !practice.sittingFinished() && practice.dueQueue().length === 0
      ? Math.min(8, practice.backlogDueCount())
      : 0;

  // Right rail of the Practice button. A finished sitting reads "Done" and stays that way: the
  // backlog never rebounds into the rail, it is only offered from the "Done for now" receipt.
  const practiceRail = (): string | null => {
    if (practice.sittingFinished()) return "Done";
    const left = practice.remainingCount();
    if (left > 0) return String(left);
    const slots = practice.sittingSlots();
    if (slots.length > 0) {
      // Last card of a committed sitting, verdict on screen: count what is still owed (a queued
      // retry), otherwise the sitting is already done. Never the backlog.
      const owed = slots.filter((s) => s.status === "active" || s.status === "pending" || s.status === "retry").length;
      return owed > 0 ? String(owed) : "Done";
    }
    if (practice.backlogDueCount() > 0) return String(Math.min(8, practice.backlogDueCount()));
    const soonest = practice.soonestNextMs();
    return soonest ? `in ${fmtWait(soonest)}` : null;
  };

  const canOpenPractice = () =>
    practice.sittingFinished() || practice.dueQueue().length > 0 || practice.backlogDueCount() > 0;

  const openPractice = () => {
    if (practice.sittingFinished()) {
      // Reopen the receipt; starting another sitting is an explicit choice made there.
      practice.showSittingDone();
      closeSidebarOnNarrow();
      return;
    }
    const due = practice.dueQueue();
    if (due.length > 0) {
      const curId = stageUnitId();
      if (curId && due.some((u) => u.unit_id === curId)) {
        closeSidebarOnNarrow();
        return;
      }
      // Resume an in-progress due card first; otherwise take the scheduler's next due card.
      const inProgress = due.find((u) => {
        const sess = practice.state.sessions[u.unit_id];
        return Boolean(sess && sessionHasWork(sess) && !sess.passedVerdict?.ok);
      });
      const next = inProgress ?? due.find((u) => u.unit_id !== practice.state.justCompletedId) ?? due[0]!;
      practice.selectUnit(next.unit_id);
      closeSidebarOnNarrow();
      return;
    }
    if (practice.backlogDueCount() > 0) {
      practice.startNextSitting();
      closeSidebarOnNarrow();
    }
  };

  const isProgress = () => practice.state.stage.kind === "progress";

  const progressPracticeLabel = (): string | null => {
    if (!practice.sittingFinished() && practice.dueQueue().length > 0) return "Continue sitting";
    if (practice.backlogDueCount() > 0) return "Start sitting";
    return null;
  };

  const openPracticeFromProgress = () => {
    if (practice.sittingFinished() && practice.backlogDueCount() > 0) {
      practice.startNextSitting();
      closeSidebarOnNarrow();
      return;
    }
    openPractice();
  };

  const closeProgress = () => {
    if (canGoBack()) {
      goBack();
      return;
    }
    if (canOpenPractice()) openPractice();
    else practice.selectExplore();
  };

  const mobileReadout = createMemo(() =>
    formatMobileProgressReadout({
      data: progressData(),
      hasTimedRun: run() !== null,
      fallbackDueCount: practice.remainingCount() + practice.backlogDueCount(),
    }),
  );

  // A quiet sub-fold that closes its parent section: Done under Practice, Archived under Explorations.
  const subFold = (title: string, listId: string, count: () => number, open: () => boolean, toggle: () => void) => (
    <button
      type="button"
      class={{ "v2-sb-fold": true, "is-sub": true, "is-open": open() }}
      aria-expanded={open() ? "true" : "false"}
      aria-controls={listId}
      onClick={toggle}
    >
      <span class="v2-sb-fold-title">{title}</span>
      <span class="v2-sb-slot">
        <ChevronIcon />
      </span>
      <span class="v2-sidebar-count">{count()}</span>
    </button>
  );

  return (
    <PracticeContext value={practice}>
      <div class={{ "v2-workspace": true, "has-sidebar": sidebarOpen() }}>
        <aside class="v2-sidebar" aria-label="Explorations and practice" aria-hidden={sidebarOpen() ? "false" : "true"}>
          <div class="v2-sb-chrome">
            <NavChrome />
          </div>
          <div
            class="v2-sidebar-list"
            ref={(el) => {
              sidebarListEl = el;
              installSidebarRoll(el);
            }}
          >
            <Show when={layout().practice}>
              <section class="v2-sb-section">
                <div class="v2-sb-block">
                  <button
                    type="button"
                    class={{
                      "v2-sb-practice-btn": true,
                      "is-active": isPracticeActive(),
                    }}
                    disabled={!canOpenPractice()}
                    aria-current={isPracticeActive() ? "true" : undefined}
                    data-tip={nextSittingSize() > 0 ? `Start a sitting (${nextSittingSize()})` : undefined}
                    onClick={openPractice}
                  >
                    <span class="v2-sidebar-title">Practice</span>
                    <Show when={practiceRail()}>
                      {(rail) => <span class="v2-sidebar-count">{rail()}</span>}
                    </Show>
                  </button>
                  <Show when={layout().done}>
                    {subFold(
                      "Done",
                      "v2-sb-done-list",
                      () => practice.doneQueue().length,
                      () => practice.state.doneOpen,
                      () => practice.setDoneOpen((v) => !v),
                    )}
                    <Show when={practice.state.doneOpen}>
                      <div class="v2-sb-fold-list" id="v2-sb-done-list">
                        <For each={practice.doneQueue()}>{(u) => drillRow(u, true)}</For>
                      </div>
                    </Show>
                  </Show>
                </div>
              </section>
            </Show>

            <section class="v2-sb-section">
              <div class="v2-sb-block">
                <div class="v2-sb-section-head">
                  <span class="v2-sidebar-title">Explorations</span>
                  <button
                    type="button"
                    class={{
                      "v2-sb-head-add": true,
                      "is-active": practice.state.stage.kind === "explore",
                    }}
                    aria-label="New exploration"
                    data-tip="New exploration"
                    onClick={() => {
                      practice.selectExplore();
                      closeSidebarOnNarrow();
                    }}
                  >
                    <PlusIcon />
                  </button>
                </div>
                <Show when={practice.state.explorations.length > 0}>
                  <For each={visibleExplorations()}>
                    {(e) => {
                      const isActive = () =>
                        practice.state.stage.kind === "exploration" &&
                        practice.state.stage.explorationId === e.id;
                      return (
                        <div class="v2-sb-row">
                          <button
                            type="button"
                            class={{ "v2-sb-item": true, "is-active": isActive() }}
                            aria-current={isActive() ? "true" : undefined}
                            onClick={() => {
                              practice.selectExploration(e.id);
                              closeSidebarOnNarrow();
                            }}
                          >
                            <RollingSidebarText text={plainSidebarText(e.title)} />
                          </button>
                          <button
                            type="button"
                            class="v2-sb-act"
                            aria-label={`Archive ${plainSidebarText(e.title)}`}
                            data-tip="Archive exploration"
                            onClick={() => void practice.archiveExplorationById(e.id)}
                          >
                            <ArchiveIcon />
                          </button>
                        </div>
                      );
                    }}
                  </For>
                  <Show when={practice.state.explorations.length > EXPLORATION_LIMIT}>
                    <button
                      type="button"
                      class="v2-sb-more"
                      aria-expanded={explorationsExpanded() ? "true" : "false"}
                      onClick={() => setExplorationsExpanded((v) => !v)}
                    >
                      {explorationsExpanded() ? "Show less" : `${hiddenExplorations()} more`}
                    </button>
                  </Show>
                </Show>
                <Show when={layout().archived}>
                  {subFold(
                    "Archived",
                    "v2-sb-archived-list",
                    () => practice.state.archivedExplorations.length,
                    () => practice.state.archivedOpen,
                    () => practice.setArchivedOpen((v) => !v),
                  )}
                  <Show when={practice.state.archivedOpen}>
                    <div class="v2-sb-fold-list" id="v2-sb-archived-list">
                      <For each={practice.state.archivedExplorations}>
                        {(e) => (
                          <div class="v2-sb-row">
                            <button
                              type="button"
                              class="v2-sb-item is-done"
                              onClick={() => {
                                void practice.unarchiveExplorationById(e.id);
                                closeSidebarOnNarrow();
                              }}
                            >
                              <RollingSidebarText text={plainSidebarText(e.title)} />
                            </button>
                            <button
                              type="button"
                              class="v2-sb-act"
                              aria-label={`Start new exploration from ${plainSidebarText(e.title)}`}
                              data-tip="Start new exploration with this context"
                              onClick={() => {
                                practice.startExplorationFrom(e);
                                closeSidebarOnNarrow();
                              }}
                            >
                              <BranchIcon />
                            </button>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </Show>
              </div>
            </section>

            <Show when={layout().briefings}>
              <section class="v2-sb-section">
                <div class="v2-sb-block">
                  <div class="v2-sb-section-head">
                    <span class="v2-sidebar-title">Briefings</span>
                  </div>
                  <For each={practice.state.frontiers}>
                    {(f) => {
                      const isActive = () =>
                        practice.state.stage.kind === "frontier" && practice.state.stage.frontierId === f.id;
                      return (
                        <div class="v2-sb-row">
                          <button
                            type="button"
                            class={{ "v2-sb-item": true, "is-active": isActive() }}
                            aria-current={isActive() ? "true" : undefined}
                            onClick={() => {
                              practice.selectFrontier(f.id);
                              closeSidebarOnNarrow();
                            }}
                          >
                            <RollingSidebarText text={plainSidebarText(f.title)} />
                          </button>
                          <button
                            type="button"
                            class="v2-sb-act"
                            aria-label={`Remove ${plainSidebarText(f.title)}`}
                            data-tip="Remove briefing"
                            onClick={() => void practice.removeFrontierById(f.id)}
                          >
                            <CloseIcon />
                          </button>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </section>
            </Show>

            <div class="v2-sb-foot">
              <button
                type="button"
                class={{ "v2-sb-item": true, "v2-sb-foot-btn": true, "is-active": isProgress() }}
                aria-current={isProgress() ? "true" : undefined}
                onClick={() => {
                  practice.selectProgress();
                  closeSidebarOnNarrow();
                }}
              >
                <span>Overview</span>
              </button>
            </div>
          </div>
        </aside>

        <Show when={sidebarOpen() && narrow()}>
          <div class="v2-sidebar-scrim" onClick={() => setSidebarOpen(false)} />
        </Show>

        <div
          ref={mainEl}
          class={{
            "v2-main": true,
            "has-rail": railOpen(),
            "rail-overlay": railOverlay(),
          }}
        >
          <header class="v2-topbar">
            <div class="v2-topbar-left">
              <Show when={!sidebarOpen() || narrow()}>
                <NavChrome />
              </Show>
            </div>

            <div class="v2-topbar-right">
              {/* The rail shows no clock, so a timed run's countdown always lives here. */}
              <Show when={run()}>{(r) => <RunClock run={r()} now={clockNow()} />}</Show>
              <Show when={railOverlay()}>
                <button
                  type="button"
                  class={{ "v2-rail-pill": true, "is-open": railOpen() }}
                  data-rail-toggle="true"
                  aria-label={mobileReadout().label}
                  aria-expanded={railOpen() ? "true" : "false"}
                  onClick={toggleRail}
                >
                  <Show when={mobileReadout().time}>{(t) => <span class="v2-rail-pill-val">{t()}</span>}</Show>
                  <Show when={mobileReadout().time && mobileReadout().due}>
                    <span class="v2-rail-pill-sep" aria-hidden="true">
                      ·
                    </span>
                  </Show>
                  <Show when={mobileReadout().due}>{(d) => <span class="v2-rail-pill-val">{d()}</span>}</Show>
                </button>
              </Show>
            </div>
          </header>

          <div class="v2-body" ref={bodyEl}>
            <div class={{ "v2-stage-hidden": isProgress() }}>
              <Errored
                fallback={(_err, reset) => (
                  <div class="v2-drill-stage">
                    <h1 class="v2-prompt">Something interrupted this card.</h1>
                    <button type="button" class="v2-btn-primary" onClick={reset}>
                      Reload view
                    </button>
                  </div>
                )}
              >
                <DrillView />
              </Errored>
            </div>
            <Show when={isProgress()}>
              <Errored fallback={(_err, reset) => <button type="button" class="v2-btn-secondary" onClick={reset}>Reload progress</button>}>
                <ProgressView
                  data={progressData()}
                  practiceLabel={progressPracticeLabel()}
                  onPractice={openPracticeFromProgress}
                  onExplore={practice.selectExplore}
                  onClose={closeProgress}
                />
              </Errored>
            </Show>
          </div>

          <Errored fallback={() => null}>
            <ProgressRail
              userId={props.session.user.id}
              open={railOpen()}
              overlay={railOverlay()}
              revision={progressRev()}
              keepFresh={railOverlay() || isProgress()}
              overviewOpen={isProgress()}
              onOpenOverview={practice.selectProgress}
              onStartPractice={openPracticeFromProgress}
              onExplore={practice.selectExplore}
              onData={setProgressData}
              onCloseOverlay={() => setRailOverlayOpen(false)}
            />
          </Errored>
        </div>
      </div>
    </PracticeContext>
  );
}

/** A countdown reads whole seconds rounded up, so it shows 0:00 only at zero; padded like 05:30. */
const countdown = (ms: number) => {
  const t = clockText(Math.ceil(Math.max(0, ms) / 1000) * 1000);
  return t.length === 4 ? `0${t}` : t;
};

/** The run clock: the time left in a timed run. */
function RunClock(props: { run: Run; now: number }) {
  const paused = () => props.run.paused_at !== null;
  const left = () => runLeft(props.run, props.now);
  const last = () => !paused() && left() <= 60_000;
  return (
    <div
      class={{ "myl-clock": true, "myl-clock--last": last(), "myl-clock--paused": paused() }}
      role="timer"
      aria-label={paused() ? "Paused" : last() ? "Time left, last minute" : "Time left"}
    >
      <span class="myl-clock__time">{countdown(left())}</span>
      <span class="myl-clock__of">{paused() ? "paused" : `left of ${countdown(props.run.duration_ms)}`}</span>
    </div>
  );
}
