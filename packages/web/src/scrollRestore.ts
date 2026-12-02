// Persists and restores scroll positions across page refreshes and stage switches.
// Because `.v2-body` and `.v2-sidebar-list` are inner overflow containers whose content loads
// asynchronously (API data + KaTeX + fonts), browsers cannot natively restore their scrollTop.

const STORAGE_PREFIX = "myelin:scroll:v1:";
const MAX_KEYS = 50;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function readScrollMap(userId: string, storage: StorageLike | null = defaultStorage()): Record<string, number> {
  if (!userId || !storage) return {};
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        out[k] = Math.round(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readScrollPosition(
  userId: string,
  key: string,
  storage: StorageLike | null = defaultStorage(),
): number | null {
  if (!key) return null;
  const map = readScrollMap(userId, storage);
  return typeof map[key] === "number" ? map[key]! : null;
}

export function writeScrollPosition(
  userId: string,
  key: string,
  scrollTop: number,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!userId || !key || !storage) return;
  if (!Number.isFinite(scrollTop)) return;
  const y = Math.max(0, Math.round(scrollTop));
  const map = readScrollMap(userId, storage);
  if (map[key] === y) return;
  // Re-insert so the key moves to the end (LRU order).
  delete map[key];
  map[key] = y;
  const entries = Object.entries(map);
  const trimmed = entries.length > MAX_KEYS ? Object.fromEntries(entries.slice(-MAX_KEYS)) : map;
  try {
    storage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify(trimmed));
  } catch {
    // Ignore quota / private-browsing errors.
  }
}

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export interface RestoreScrollOptions {
  /** Hold briefly after reaching targetY in case late KaTeX/font layout shifts height. */
  settleMs?: number;
  /** Maximum total time to wait for async content to grow tall enough. */
  maxWaitMs?: number;
  /** Called once restoration completes or is cancelled by user interaction. */
  onDone?: () => void;
}

/**
 * Restores `el.scrollTop` to `targetY` as async content populates `el`, cancelling immediately
 * on any user scroll/pointer/keyboard interaction so we never fight the user.
 */
export function restoreScrollWhenReady(
  el: HTMLElement,
  targetY: number,
  opts: RestoreScrollOptions = {},
): () => void {
  const goal = Math.max(0, Math.round(targetY));
  const settleMs = opts.settleMs ?? 280;
  const maxWaitMs = opts.maxWaitMs ?? 3500;
  let active = true;
  let rafId = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let ro: ResizeObserver | undefined;
  let mo: MutationObserver | undefined;

  const finish = () => {
    if (!active) return;
    active = false;
    if (rafId) cancelAnimationFrame(rafId);
    if (settleTimer) clearTimeout(settleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    ro?.disconnect();
    mo?.disconnect();
    el.removeEventListener("wheel", finish);
    el.removeEventListener("touchstart", finish);
    el.removeEventListener("pointerdown", finish);
    window.removeEventListener("keydown", onKeyDown);
    opts.onDone?.();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!SCROLL_KEYS.has(e.key)) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    finish();
  };

  const apply = () => {
    if (!active) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const next = Math.min(goal, maxScroll);
    if (Math.abs(el.scrollTop - next) > 1) {
      el.scrollTop = next;
    }
    if (maxScroll >= goal && Math.abs(el.scrollTop - goal) <= 2) {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, settleMs);
    }
  };

  const scheduleApply = () => {
    if (!active || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      apply();
    });
  };

  const observeChildren = () => {
    if (!ro) return;
    ro.observe(el);
    for (const child of Array.from(el.children)) {
      ro.observe(child);
    }
  };

  if (goal === 0) {
    el.scrollTop = 0;
    active = false;
    opts.onDone?.();
    return () => {};
  }

  el.addEventListener("wheel", finish, { passive: true });
  el.addEventListener("touchstart", finish, { passive: true });
  el.addEventListener("pointerdown", finish, { passive: true });
  window.addEventListener("keydown", onKeyDown, { passive: true });

  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(scheduleApply);
    observeChildren();
  }
  if (typeof MutationObserver !== "undefined") {
    mo = new MutationObserver(() => {
      observeChildren();
      scheduleApply();
    });
    mo.observe(el, { childList: true, subtree: true });
  }
  void document.fonts?.ready?.then(() => scheduleApply());

  maxTimer = setTimeout(() => {
    apply();
    finish();
  }, maxWaitMs);

  apply();
  scheduleApply();
  return finish;
}
