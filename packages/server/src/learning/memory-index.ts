// Per-user SQLite FTS5 memory index synchronized incrementally via `learning_changes`.
// Physically isolated inside each user's EventStore SQLite DB; never shared across users.
import type { EventStore, LearningChangeKind } from "../store.js";

export type MemoryDocKind =
  | "unit"
  | "attempt"
  | "exploration"
  | "briefing"
  | "memory"
  | "page"
  | "message";

export const ALL_MEMORY_DOC_KINDS: readonly MemoryDocKind[] = [
  "unit",
  "attempt",
  "exploration",
  "briefing",
  "memory",
  "page",
  "message",
] as const;

export interface SearchMemoryParams {
  query: string;
  kinds?: MemoryDocKind[] | undefined;
  unit_id?: string | undefined;
  since_ms?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface SearchMemoryHit {
  doc_id: string;
  kind: MemoryDocKind;
  source_id: string;
  title: string;
  snippet: string;
  updated_at: number;
  unit_ids: string[];
  score: number;
}

export interface SearchMemoryResult {
  items: SearchMemoryHit[];
  next_cursor: string | null;
  truncated: boolean;
  as_of: { event_seq: number; change_seq: number };
}

const FTS_CONSUMER = "fts";
const FTS_EVENT_CONSUMER = "fts_event_seq";
const MAX_DOC_BODY_CHARS = 12_000;
const MAX_SNIPPET_CHARS = 320;
const BACKFILL_BATCH_SIZE = 250;

/**
 * Ensures the per-user FTS5 schema & synchronization triggers exist on `store.db`.
 * Safe to call repeatedly.
 */
export function ensureMemoryIndexSchema(store: EventStore): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS memory_documents (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_documents_kind_updated ON memory_documents(kind, updated_at DESC);
    CREATE TABLE IF NOT EXISTS memory_document_units (
      doc_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      PRIMARY KEY(doc_id, unit_id)
    );
    CREATE INDEX IF NOT EXISTS memory_document_units_unit ON memory_document_units(unit_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      title,
      body,
      content='memory_documents',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS memory_documents_ai AFTER INSERT ON memory_documents BEGIN
      INSERT INTO memory_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_documents_ad AFTER DELETE ON memory_documents BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_documents_au AFTER UPDATE ON memory_documents BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
      INSERT INTO memory_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
  `);
}

/**
 * Sanitizes any user or model query string into a literal FTS5 MATCH expression.
 * Strips all FTS5 operator syntax (AND/OR/NOT/NEAR, quotes, column filters, parentheses, wildcards)
 * so untrusted strings can never raise a syntax error or inject FTS operators.
 */
export function buildSafeFtsQuery(rawQuery: string, mode: "exact" | "prefix" = "exact"): string | null {
  const tokens = (rawQuery ?? "").match(/[\p{L}\p{N}_]+/gu) ?? [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const tok = raw.trim();
    if (!tok) continue;
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const escaped = tok.replace(/"/g, "");
    if (!escaped) continue;
    cleaned.push(mode === "prefix" && escaped.length >= 2 ? `"${escaped}"*` : `"${escaped}"`);
    if (cleaned.length >= 12) break;
  }
  if (cleaned.length === 0) return null;
  return cleaned.join(" AND ");
}

function stripDataUrls(text: string): string {
  return text.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[image]");
}

function clampBody(text: string): string {
  const clean = stripDataUrls(text).replace(/\r\n/g, "\n").trim();
  return clean.length > MAX_DOC_BODY_CHARS ? clean.slice(0, MAX_DOC_BODY_CHARS) : clean;
}

export function extractProseMirrorText(node: unknown, out: string[] = []): string {
  if (!node || typeof node !== "object") return out.join("\n");
  const rec = node as { text?: unknown; content?: unknown };
  if (typeof rec.text === "string" && rec.text) {
    out.push(rec.text);
  }
  if (Array.isArray(rec.content)) {
    for (const child of rec.content) {
      extractProseMirrorText(child, out);
    }
  }
  return out.join("\n");
}

function upsertMemoryDoc(
  store: EventStore,
  doc: {
    doc_id: string;
    kind: MemoryDocKind;
    source_id: string;
    title: string;
    body: string;
    updated_at: number;
    unit_ids: string[];
  },
): void {
  const title = stripDataUrls(doc.title).replace(/\s+/g, " ").trim().slice(0, 240);
  const body = clampBody(doc.body);
  if (!title && !body) {
    deleteMemoryDoc(store, doc.doc_id);
    return;
  }
  store.db
    .prepare(
      `INSERT INTO memory_documents (doc_id, kind, source_id, title, body, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_id) DO UPDATE SET
        kind = excluded.kind,
        source_id = excluded.source_id,
        title = excluded.title,
        body = excluded.body,
        updated_at = excluded.updated_at`,
    )
    .run(doc.doc_id, doc.kind, doc.source_id, title, body, Math.round(doc.updated_at));

  store.db.prepare("DELETE FROM memory_document_units WHERE doc_id = ?").run(doc.doc_id);
  const uniqueUnits = [...new Set(doc.unit_ids.filter(Boolean))];
  if (uniqueUnits.length > 0) {
    const ins = store.db.prepare("INSERT OR IGNORE INTO memory_document_units (doc_id, unit_id) VALUES (?, ?)");
    for (const uid of uniqueUnits) {
      ins.run(doc.doc_id, uid);
    }
  }
}

function deleteMemoryDoc(store: EventStore, docId: string): void {
  store.db.prepare("DELETE FROM memory_document_units WHERE doc_id = ?").run(docId);
  store.db.prepare("DELETE FROM memory_documents WHERE doc_id = ?").run(docId);
}

function indexUnit(store: EventStore, unitId: string): void {
  const docId = `unit:${unitId}`;
  const u = store.state.units[unitId];
  if (!u || u.status !== "active") {
    deleteMemoryDoc(store, docId);
    return;
  }
  const notes: string[] = [];
  for (const evId of u.evidence.slice(-8)) {
    const ev = store.state.evidence[evId];
    if (ev?.note?.trim()) notes.push(ev.note.trim());
  }
  const bodyParts = [
    u.text,
    u.topic ? `Topic: ${u.topic}` : "",
    u.observe_only ? "Kind: thinking move (habit)" : `Kind: ${u.kind}`,
    notes.length > 0 ? `Notes: ${notes.join(" | ")}` : "",
  ].filter(Boolean);
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "unit",
    source_id: u.id,
    title: u.topic ? `${u.topic}: ${u.text.slice(0, 120)}` : u.text.slice(0, 140),
    body: bodyParts.join("\n"),
    updated_at: u.last_probed_at ?? u.found_at,
    unit_ids: [u.id, ...u.rests_on],
  });
}

function indexAttempt(store: EventStore, attemptId: string): void {
  const docId = `attempt:${attemptId}`;
  const a = store.getAttempt(attemptId);
  if (!a) {
    deleteMemoryDoc(store, docId);
    return;
  }
  const lines: string[] = [`Prompt: ${a.prompt}`];
  // Never index private answer keys (`expected_crux`, `mcq.correct_id`, `mcq.explanation`) while active.
  for (const t of a.turns) {
    if (t.failed) continue;
    if (t.user.trim()) lines.push(`Learner: ${t.user.trim()}`);
    if (t.coach.trim()) lines.push(`Coach: ${t.coach.trim()}`);
  }
  if (a.status === "passed" && a.mcq?.explanation?.trim()) {
    lines.push(`Explanation: ${a.mcq.explanation.trim()}`);
  }
  for (const pt of a.post_turns ?? []) {
    if (pt.failed) continue;
    if (pt.user.trim()) lines.push(`Follow-up learner: ${pt.user.trim()}`);
    if (pt.coach.trim()) lines.push(`Follow-up coach: ${pt.coach.trim()}`);
  }
  const unit = store.state.units[a.unit_id];
  const title = unit ? `${unit.topic ? `${unit.topic} · ` : ""}${a.prompt.slice(0, 140)}` : a.prompt.slice(0, 140);
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "attempt",
    source_id: a.attempt_id,
    title,
    body: lines.join("\n"),
    updated_at: a.updated_at || a.created_at,
    unit_ids: [a.unit_id],
  });
}

function indexExploration(store: EventStore, expId: string): void {
  const docId = `exploration:${expId}`;
  const exp = store.getExploration(expId);
  if (!exp) {
    deleteMemoryDoc(store, docId);
    return;
  }
  const lines: string[] = [];
  const unitIds: string[] = [];
  for (const u of exp.crystallized_units ?? []) {
    if (u.unit_id) unitIds.push(u.unit_id);
  }
  for (const t of exp.turns) {
    if (t.user.trim()) lines.push(`Learner: ${t.user.trim()}`);
    if (t.coach.trim()) lines.push(`Coach: ${t.coach.trim()}`);
    if (t.question?.trim()) lines.push(`Question: ${t.question.trim()}`);
    for (const u of t.added ?? []) {
      if (u.unit_id) unitIds.push(u.unit_id);
    }
  }
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "exploration",
    source_id: exp.id,
    title: exp.title || "Exploration",
    body: lines.join("\n"),
    updated_at: exp.updated_at || exp.created_at,
    unit_ids: unitIds,
  });
}

function indexBriefing(store: EventStore, briefingId: string): void {
  const docId = `briefing:${briefingId}`;
  const b = store.getBriefing(briefingId);
  if (!b) {
    deleteMemoryDoc(store, docId);
    return;
  }
  const lines: string[] = [b.source, b.body];
  for (const cr of b.cruxes) {
    if (cr.text) lines.push(cr.text);
    if (cr.question) lines.push(cr.question);
  }
  const unitIds: string[] = [];
  for (const t of b.turns) {
    if (t.user.trim()) lines.push(`Learner: ${t.user.trim()}`);
    if (t.coach.trim()) lines.push(`Coach: ${t.coach.trim()}`);
    for (const u of t.added ?? []) {
      if (u.unit_id) unitIds.push(u.unit_id);
    }
  }
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "briefing",
    source_id: b.id,
    title: b.title || "Briefing",
    body: lines.join("\n"),
    updated_at: b.updated_at || b.created_at,
    unit_ids: unitIds,
  });
}

function indexMemory(store: EventStore, key: string): void {
  const docId = `memory:${key}`;
  const rec = store.getAgentMemory(key);
  if (!rec || !rec.content.trim()) {
    deleteMemoryDoc(store, docId);
    return;
  }
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "memory",
    source_id: rec.key,
    title: `Learner memory (${rec.key})`,
    body: rec.content,
    updated_at: rec.updated_at,
    unit_ids: [],
  });
}

function indexPage(store: EventStore, pageId: string): void {
  const docId = `page:${pageId}`;
  const page = store.state.pages[pageId];
  if (!page) {
    deleteMemoryDoc(store, docId);
    return;
  }
  const text = extractProseMirrorText(page.doc);
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "page",
    source_id: page.id,
    title: page.title || "Page",
    body: text,
    updated_at: page.edited_at || page.created_at,
    unit_ids: page.probe?.unit_id ? [page.probe.unit_id] : [],
  });
}

function indexMessage(store: EventStore, messageId: string): void {
  const docId = `message:${messageId}`;
  const row = store.db
    .prepare("SELECT id, ts, payload FROM events WHERE type = 'message.added' AND id = ? LIMIT 1")
    .get(messageId) as { id?: string; ts?: number; payload?: string } | undefined;
  if (!row?.payload) {
    deleteMemoryDoc(store, docId);
    return;
  }
  const payload = JSON.parse(row.payload) as { author?: string; text?: string };
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) {
    deleteMemoryDoc(store, docId);
    return;
  }
  upsertMemoryDoc(store, {
    doc_id: docId,
    kind: "message",
    source_id: messageId,
    title: `${payload.author === "tutor" ? "Tutor" : "Learner"} message`,
    body: text,
    updated_at: Number(row.ts ?? 0),
    unit_ids: [],
  });
}

function indexSource(store: EventStore, kind: LearningChangeKind, sourceId: string): void {
  switch (kind) {
    case "unit":
      indexUnit(store, sourceId);
      break;
    case "attempt":
      indexAttempt(store, sourceId);
      break;
    case "exploration":
      indexExploration(store, sourceId);
      break;
    case "briefing":
      indexBriefing(store, sourceId);
      break;
    case "memory":
      indexMemory(store, sourceId);
      break;
    case "page":
      indexPage(store, sourceId);
      break;
    case "message":
      indexMessage(store, sourceId);
      break;
  }
}

function backfillAll(store: EventStore): void {
  store.runInTransaction(() => {
    const unitIds = Object.keys(store.state.units);
    for (const uid of unitIds) indexUnit(store, uid);

    const pageIds = Object.keys(store.state.pages);
    for (const pid of pageIds) indexPage(store, pid);

    const attemptRows = store.db
      .prepare("SELECT attempt_id FROM drill_attempts ORDER BY updated_at DESC LIMIT ?")
      .all(BACKFILL_BATCH_SIZE * 4) as unknown as { attempt_id: string }[];
    for (const r of attemptRows) indexAttempt(store, String(r.attempt_id));

    const expRows = store.db
      .prepare("SELECT id FROM explorations ORDER BY updated_at DESC LIMIT ?")
      .all(BACKFILL_BATCH_SIZE * 2) as unknown as { id: string }[];
    for (const r of expRows) indexExploration(store, String(r.id));

    const briefRows = store.db
      .prepare("SELECT id FROM briefings ORDER BY updated_at DESC LIMIT ?")
      .all(BACKFILL_BATCH_SIZE) as unknown as { id: string }[];
    for (const r of briefRows) indexBriefing(store, String(r.id));

    const memRows = store.db
      .prepare("SELECT key FROM agent_memory")
      .all() as unknown as { key: string }[];
    for (const r of memRows) indexMemory(store, String(r.key));

    const msgRows = store.db
      .prepare("SELECT id, ts, payload FROM events WHERE type = 'message.added' ORDER BY seq DESC LIMIT ?")
      .all(BACKFILL_BATCH_SIZE * 2) as unknown as { id: string; ts: number; payload: string }[];
    for (const r of msgRows) {
      try {
        const p = JSON.parse(r.payload) as { author?: string; text?: string };
        if (r.id && p.text?.trim()) {
          upsertMemoryDoc(store, {
            doc_id: `message:${r.id}`,
            kind: "message",
            source_id: String(r.id),
            title: `${p.author === "tutor" ? "Tutor" : "Learner"} message`,
            body: p.text.trim(),
            updated_at: Number(r.ts ?? 0),
            unit_ids: [],
          });
        }
      } catch {
        /* ignore malformed historical event */
      }
    }

    const now = Date.now();
    store.setConsumerCheckpoint(FTS_CONSUMER, store.latestLearningChangeSeq(), now);
    store.setConsumerCheckpoint(FTS_EVENT_CONSUMER, store.head, now);
  });
}

/**
 * Synchronizes the per-user FTS5 index incrementally up to the latest `learning_changes`
 * (and `events`) watermark. Runs a bounded backfill on first open.
 */
export function syncMemoryIndex(store: EventStore): { event_seq: number; change_seq: number } {
  store.catchUp();
  ensureMemoryIndexSchema(store);

  const checkpoint = store.getConsumerCheckpoint(FTS_CONSUMER);
  if (checkpoint === null) {
    backfillAll(store);
    return { event_seq: store.head, change_seq: store.latestLearningChangeSeq() };
  }

  let curSeq = checkpoint;
  for (let guard = 0; guard < 20; guard++) {
    const batch = store.listLearningChanges(curSeq, BACKFILL_BATCH_SIZE);
    if (batch.length === 0) break;
    const dedup = new Map<string, { kind: LearningChangeKind; id: string }>();
    for (const ch of batch) {
      dedup.set(`${ch.source_kind}:${ch.source_id}`, { kind: ch.source_kind, id: ch.source_id });
      curSeq = ch.seq;
    }
    store.runInTransaction(() => {
      for (const item of dedup.values()) {
        indexSource(store, item.kind, item.id);
      }
      store.setConsumerCheckpoint(FTS_CONSUMER, curSeq, Date.now());
    });
    if (batch.length < BACKFILL_BATCH_SIZE) break;
  }

  // Catch up any events appended externally without learning_changes rows (e.g. older CLI binary).
  const eventCkpt = store.getConsumerCheckpoint(FTS_EVENT_CONSUMER) ?? 0;
  if (store.head > eventCkpt) {
    const missed = store.read(eventCkpt, BACKFILL_BATCH_SIZE * 2);
    if (missed.length > 0) {
      const units = new Set<string>();
      const pages = new Set<string>();
      const msgs = new Set<string>();
      let lastEvSeq = eventCkpt;
      for (const e of missed) {
        lastEvSeq = e.seq;
        if (
          e.type === "unit.found" ||
          e.type === "unit.reworded" ||
          e.type === "unit.retired" ||
          e.type === "unit.restored" ||
          e.type === "unit.linked" ||
          e.type === "unit.probed" ||
          e.type === "unit.observed"
        ) {
          units.add(e.payload.unit_id);
        } else if (e.type === "unit.split") {
          units.add(e.payload.unit_id);
          for (const part of e.payload.into) units.add(part.unit_id);
        } else if (e.type === "unit.merged") {
          units.add(e.payload.unit_id);
          for (const mid of e.payload.merged) units.add(mid);
        } else if (e.type === "page.created" || e.type === "page.edited" || e.type === "page.ran") {
          pages.add(e.payload.page_id);
        } else if (e.type === "message.added") {
          msgs.add(e.id);
        }
      }
      store.runInTransaction(() => {
        for (const uid of units) indexUnit(store, uid);
        for (const pid of pages) indexPage(store, pid);
        for (const mid of msgs) indexMessage(store, mid);
        store.setConsumerCheckpoint(FTS_EVENT_CONSUMER, lastEvSeq, Date.now());
      });
    }
  }

  return { event_seq: store.head, change_seq: store.latestLearningChangeSeq() };
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as { offset?: number };
    return typeof parsed.offset === "number" && parsed.offset >= 0 ? Math.floor(parsed.offset) : 0;
  } catch {
    return 0;
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function runFtsQuery(
  store: EventStore,
  ftsExpr: string,
  params: { kinds?: MemoryDocKind[]; unit_id?: string; since_ms?: number; limit: number; offset: number },
): SearchMemoryHit[] {
  const where: string[] = ["memory_fts MATCH ?"];
  const args: (string | number)[] = [ftsExpr];

  if (params.kinds && params.kinds.length > 0) {
    where.push(`d.kind IN (${params.kinds.map(() => "?").join(", ")})`);
    for (const k of params.kinds) args.push(k);
  }
  if (params.unit_id) {
    where.push("EXISTS (SELECT 1 FROM memory_document_units mdu WHERE mdu.doc_id = d.doc_id AND mdu.unit_id = ?)");
    args.push(params.unit_id);
  }
  if (typeof params.since_ms === "number" && Number.isFinite(params.since_ms) && params.since_ms > 0) {
    where.push("d.updated_at >= ?");
    args.push(Math.round(params.since_ms));
  }

  const sql = `
    SELECT
      d.doc_id,
      d.kind,
      d.source_id,
      d.title,
      snippet(memory_fts, 1, '', '', '…', 24) AS snip,
      d.body,
      d.updated_at,
      bm25(memory_fts, 2.0, 1.0) AS rank_score
    FROM memory_fts
    JOIN memory_documents d ON d.rowid = memory_fts.rowid
    WHERE ${where.join(" AND ")}
    ORDER BY rank_score ASC, d.updated_at DESC, d.doc_id ASC
    LIMIT ? OFFSET ?
  `;
  args.push(params.limit + 1, params.offset);

  const rows = store.db.prepare(sql).all(...args) as unknown as Record<string, unknown>[];
  const unitStmt = store.db.prepare("SELECT unit_id FROM memory_document_units WHERE doc_id = ? LIMIT 8");

  return rows.map((r) => {
    const docId = String(r.doc_id);
    const unitRows = unitStmt.all(docId) as unknown as { unit_id: string }[];
    const rawSnip = typeof r.snip === "string" && r.snip.trim() ? r.snip.trim() : String(r.body ?? "").slice(0, MAX_SNIPPET_CHARS);
    const snippet = rawSnip.length > MAX_SNIPPET_CHARS ? `${rawSnip.slice(0, MAX_SNIPPET_CHARS).trimEnd()}…` : rawSnip;
    return {
      doc_id: docId,
      kind: String(r.kind) as MemoryDocKind,
      source_id: String(r.source_id),
      title: String(r.title ?? ""),
      snippet,
      updated_at: Number(r.updated_at ?? 0),
      unit_ids: unitRows.map((u) => String(u.unit_id)),
      score: Number(r.rank_score ?? 0),
    };
  });
}

/**
 * Searches a learner's private FTS5 memory index using safe literal query tokenization.
 */
export function searchMemoryIndex(store: EventStore, params: SearchMemoryParams): SearchMemoryResult {
  const asOf = syncMemoryIndex(store);
  const limit = Math.max(1, Math.min(12, Math.round(params.limit ?? 6)));
  const offset = decodeCursor(params.cursor);
  const validKinds = params.kinds?.filter((k): k is MemoryDocKind =>
    (ALL_MEMORY_DOC_KINDS as readonly string[]).includes(k),
  );

  const exactExpr = buildSafeFtsQuery(params.query, "exact");
  if (!exactExpr) {
    return { items: [], next_cursor: null, truncated: false, as_of: asOf };
  }

  let rows = runFtsQuery(store, exactExpr, {
    kinds: validKinds,
    unit_id: params.unit_id,
    since_ms: params.since_ms,
    limit,
    offset,
  });

  if (rows.length === 0 && offset === 0) {
    const prefixExpr = buildSafeFtsQuery(params.query, "prefix");
    if (prefixExpr && prefixExpr !== exactExpr) {
      rows = runFtsQuery(store, prefixExpr, {
        kinds: validKinds,
        unit_id: params.unit_id,
        since_ms: params.since_ms,
        limit,
        offset,
      });
    }
  }

  const truncated = rows.length > limit;
  const items = truncated ? rows.slice(0, limit) : rows;
  return {
    items,
    next_cursor: truncated ? encodeCursor(offset + items.length) : null,
    truncated,
    as_of: asOf,
  };
}
