// The client's link to the record: sign-in, the event stream, and appending events. It holds no
// state beyond what the server sent, and has no outbox: a send that cannot reach the server fails,
// and the caller keeps the draft. Framework-neutral; the UI subscribes to changes.
import { makeEvent, uuidv7, type EventOf, type EventType, type MyelinEvent } from "@myelin/core";

export type Ev = MyelinEvent & { seq: number };
export interface Me {
  user: { id: string; name: string };
  device_id: string;
}

export class SignInError extends Error {}
export class SendError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

async function json<T>(r: Response): Promise<T> {
  const body = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new SendError(body.error ?? `HTTP ${r.status}`, r.status);
  return body;
}

export async function me(): Promise<Me | null> {
  const r = await fetch("/api/me", { credentials: "same-origin" });
  if (r.status === 401) return null;
  return json<Me>(r);
}

/** Spends a login link (or its token). The server sets this device's cookie. */
export async function login(link: string): Promise<Me> {
  const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: link }) });
  if (r.status === 401) throw new SignInError(((await r.json()) as { error: string }).error);
  return json<Me>(r);
}

type Listener = () => void;

export class Sync {
  readonly events: Ev[] = [];
  signedOut = false;
  /** True once the initial SSE backlog replay finishes (server sent `event: ready`). */
  ready = false;
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private listeners = new Set<Listener>();
  private ids = new Set<string>();

  constructor(readonly session: Me) {}

  get head(): number {
    return this.events.at(-1)?.seq ?? 0;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  start(): void {
    this.stopped = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.source) return;
    // EventSource reconnects by itself and sends Last-Event-ID, so the server resumes after the last seq.
    const catchingUp = this.head === 0;
    this.ready = !catchingUp;
    const es = new EventSource(`/api/stream?after=${this.head}`);
    this.source = es;
    es.addEventListener("event", (m) => {
      const e = JSON.parse((m as MessageEvent<string>).data) as Ev;
      if (e.seq <= this.head || this.ids.has(e.id)) return;
      this.ids.add(e.id);
      this.events.push(e);
      // Wait for the server's `ready` marker before notifying listeners during initial backlog replay
      // so thousands of historical events don't trigger thousands of redundant UI/network updates.
      if (this.ready) this.changed();
    });
    es.addEventListener("ready", () => {
      if (!this.ready) {
        this.ready = true;
        this.changed();
      }
    });
    es.addEventListener("error", () => {
      // A closed source will not retry: the cookie is gone, or the server refused the stream.
      if (es.readyState === EventSource.CLOSED) void this.recover();
    });
  }

  private async recover(): Promise<void> {
    this.source = null;
    if (this.stopped) return;
    try {
      if ((await me()) === null) {
        if (this.stopped) return;
        this.signedOut = true;
        this.changed();
        return;
      }
    } catch {
      /* server unreachable: try again shortly */
    }
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.start();
    }, 2000);
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.source?.close();
    this.source = null;
  }

  /**
   * Appends one event. The id is made here (or by the caller), so a retry after a dropped response
   * cannot duplicate it. Resolves once the server has stored it; the event itself arrives over the stream.
   */
  async append<T extends EventType>(type: T, payload: Parameters<typeof makeEvent<T>>[1], opts: { id?: string; ts?: number; attempts?: number; keepalive?: boolean } = {}): Promise<EventOf<T>> {
    const attempts = opts.attempts ?? 3;
    const event = makeEvent(type, payload, { id: opts.id ?? uuidv7(), device_id: this.session.device_id, ts: opts.ts ?? Date.now() });
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const r = await fetch("/api/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ events: [event] }), keepalive: opts.keepalive ?? false });
        await json(r);
        return event;
      } catch (e) {
        if (e instanceof SendError) throw e; // the server answered: retrying will not help
        lastError = e;
        await new Promise((r) => setTimeout(r, 300 * 2 ** i));
      }
    }
    throw new SendError(`not sent: ${String(lastError)}`);
  }
}
