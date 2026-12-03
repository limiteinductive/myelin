// One learner's record: an append-only events table in its own SQLite file, plus the derived state
// kept in memory and rebuilt from the log on open.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  applyEvent,
  applyPageEdit,
  canonicalJson,
  emptyState,
  EventError,
  newPage,
  PageEditError,
  parseEvent,
  uuidv7,
  type Depth,
  type McqOutcome,
  type McqRole,
  type MyelinEvent,
  type PageState,
  type Scheduler,
  type State,
} from "@myelin/core";
import type { AttemptState, ExerciseV2, ExploreBranch, ExploreCheck } from "./learning/exercise-contract.js";

export type Appended = MyelinEvent & { seq: number };
export type Listener = (events: Appended[]) => void;

export type LearningChangeKind =
  | "unit"
  | "message"
  | "page"
  | "attempt"
  | "exploration"
  | "briefing"
  | "memory";

export interface LearningChangeRecord {
  seq: number;
  source_kind: LearningChangeKind;
  source_id: string;
  revision: number;
  reason: string;
  changed_at: number;
}

export interface AttemptTurnRequestRecord {
  attempt_id: string;
  turn_id: string;
  payload_hash: string;
  expected_revision: number;
  state: "in_progress" | "completed" | "failed";
  lease_until: number | null;
  owner_pid: number | null;
  response_json: string | null;
  updated_at: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // ESRCH means the kernel confirmed the PID no longer exists; EPERM means it is alive under another user.
    return code !== "ESRCH";
  }
}

export class ConflictError extends Error {}
/** A page edit or optimistic-concurrency update made against a revision that is no longer current. */
export class StaleError extends Error {}

export interface StoredInlineAnnotation {
  quote: string;
  note: string;
  kind: "slip" | "question" | "move";
}

export interface StoredRepFixApplied {
  changes: string[];
  grade?: string;
  next_in_ms?: number | null;
  reworded_unit?: string | null;
}

export interface StoredAttemptTurn {
  id?: string;
  revision?: number;
  user: string;
  coach: string;
  kind?: "clarify" | "starter";
  question?: string;
  sketch?: string | null;
  failed?: boolean;
  annotations?: StoredInlineAnnotation[];
  added?: { unit_id: string; text: string; kind: string; observe_only: boolean }[];
  rep_fix_applied?: StoredRepFixApplied;
  check?: ExploreCheck;
  check_context?: string;
  checks?: ExploreCheck[];
  branches?: (string | ExploreBranch)[];
}

export interface StoredMcqChoice {
  id: string;
  source_id: string;
  text: string;
}

export interface StoredMcqProduction {
  depth: Depth;
  prompt: string;
  modality: string;
  starter?: string | null;
  expected_crux?: string | null;
  exercise?: StoredDrillExercise | null;
}

export interface StoredMcqAttempt {
  item_id: string;
  version: number;
  role?: McqRole;
  premise?: string | null;
  question?: string | null;
  choice_kind?: "expression" | "verdict" | "statement" | null;
  choices: StoredMcqChoice[];
  correct_id: string;
  explanation: string;
  why_wrong: Record<string, string>;
  worked_step?: string | null;
  sitting_id?: string | null;
  assisted?: boolean;
  selected_choice_id?: string | null;
  outcome?: McqOutcome | null;
  /** Two-stage preliminary gate phase: "gate" -> "production" (on pass) or "settled" (on short-circuit). */
  phase?: "gate" | "production" | "settled";
  /** Original Stage 1 gate stem preserved when attempt transitions to Stage 2 production. */
  gate_prompt?: string | null;
  /** Paired production exercise held server-side for Stage 2 of a preliminary gate. */
  production?: StoredMcqProduction | null;
  gate_latency_ms?: number | null;
  gate_passed_at?: number | null;
  /** True when the learner missed/IDK'd a preliminary gate and opted into "Try the full problem anyway". */
  gate_continued?: boolean;
  /** Server-issued Stage 2 production attempt ID spawned by `continue_to_production` (idempotent retries return this same ID). */
  continued_attempt_id?: string | null;
}

export interface StoredDrillExercise {
  id?: string | null;
  prompt: string;
  expected_crux?: string | null;
  starter?: string | null;
  modality?: string | null;
  /** Server-frozen synthesis companion unit IDs bound when this card was issued. */
  bundled_unit_ids?: string[] | null;
  model?: string | null;
  policy_version?: string | null;
  /** Immutable ExerciseV2 contract bound when this card was served. */
  v2?: ExerciseV2 | null;
}

export interface DrillAttemptRecord {
  attempt_id: string;
  unit_id: string;
  depth: string;
  prompt: string;
  first_attempt: string;
  turns: StoredAttemptTurn[];
  /** Durable post-rep follow-up exchanges stored separately so they never corrupt practice assistance counts. */
  post_turns?: StoredAttemptTurn[];
  /** Monotonic optimistic-concurrency revision bumped on every committed attempt mutation. */
  revision?: number;
  /** Set when this attempt's discussion has been promoted into a standalone Exploration (idempotent). */
  promoted_exploration_id?: string | null;
  status: "active" | "passed" | "abandoned";
  assistance_count: number;
  active_ms: number | null;
  probe_id: string | null;
  grade: string | null;
  result: Record<string, unknown> | null;
  mcq?: StoredMcqAttempt | null;
  /** Immutable exercise snapshot (prompt + expected_crux + starter + modality + ExerciseV2) captured on first contact or at /next. */
  exercise?: StoredDrillExercise | null;
  /** Durable per-criterion attempt state (evidence, support, probe counts, lastQuestion). */
  attempt_state?: AttemptState | null;
  created_at: number;
  updated_at: number;
}

export interface StoredBriefingCrux {
  text: string;
  kind: string;
  question: string;
  source_ref?: string;
}

export interface StoredBriefingTurn {
  user: string;
  coach: string;
  question?: string;
  added?: { unit_id: string; text: string; kind: string; observe_only: boolean }[];
  check?: ExploreCheck;
  check_context?: string;
  checks?: ExploreCheck[];
  branches?: (string | ExploreBranch)[];
}

export interface ExplorationRecord {
  id: string;
  title: string;
  turns: StoredBriefingTurn[];
  archived?: boolean;
  total_turns?: number;
  crystallized_turn_count?: number;
  crystallized_units?: { unit_id: string; text: string; kind: string; observe_only: boolean }[];
  created_at: number;
  updated_at: number;
}

export interface AgentMemoryRecord {
  key: string;
  content: string;
  last_dream_seq: number;
  last_dream_at: number;
  dream_count: number;
  updated_at: number;
  updated_by: "dream" | "learner";
}

export interface DreamLogRecord {
  id: string;
  from_seq: number;
  to_seq: number;
  summary: string;
  promoted: string[];
  graduated: string[];
  created_at: number;
}

export type DiagnosticNoteKind = "slip" | "confusion_pair";

export interface DiagnosticNoteRecord {
  id: string;
  kind: DiagnosticNoteKind;
  unit_ids: string[];
  evidence_attempt_ids: string[];
  claim: string;
  pass_streak_to_clear: number;
  clean_pass_streak: number;
  status: "active" | "graduated";
  created_at: number;
  updated_at: number;
}

export type DreamProposalKind = "merge" | "split" | "reword" | "preference";

export interface DreamProposalRecord {
  id: string;
  kind: DreamProposalKind;
  payload: Record<string, unknown>;
  rationale: string;
  evidence_refs: string[];
  status: "pending" | "accepted" | "dismissed";
  created_at: number;
  resolved_at: number | null;
}

export interface BriefingRecord {
  id: string;
  title: string;
  source: string;
  body: string;
  skipped_known: string[];
  cruxes: StoredBriefingCrux[];
  demonstrated_cruxes: number[];
  turns: StoredBriefingTurn[];
  created_at: number;
  updated_at: number;
}

interface Row {
  seq: number;
  id: string;
  device_id: string;
  ts: number;
  type: string;
  v: number;
  payload: string;
}

const fromRow = (r: Row): Appended =>
  ({ id: r.id, device_id: r.device_id, ts: r.ts, type: r.type, v: r.v, payload: JSON.parse(r.payload), seq: r.seq }) as Appended;

export class EventStore {
  readonly db: DatabaseSync;
  readonly state: State;
  private listeners = new Set<Listener>();
  private dataVersion = 0;
  private txDepth = 0;
  private pendingPublish = false;

  constructor(
    readonly path: string,
    readonly scheduler: Scheduler,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        v INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TABLE IF NOT EXISTS drill_attempts (
        attempt_id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        depth TEXT NOT NULL,
        prompt TEXT NOT NULL,
        first_attempt TEXT NOT NULL,
        turns_json TEXT NOT NULL,
        post_turns_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 0,
        promoted_exploration_id TEXT,
        status TEXT NOT NULL,
        assistance_count INTEGER NOT NULL DEFAULT 0,
        active_ms INTEGER,
        probe_id TEXT,
        grade TEXT,
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS drill_attempts_unit_status ON drill_attempts(unit_id, status, updated_at);
      CREATE TABLE IF NOT EXISTS attempt_turn_requests (
        attempt_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        lease_until INTEGER,
        lease_token TEXT,
        owner_pid INTEGER,
        response_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(attempt_id, turn_id)
      );
      CREATE TABLE IF NOT EXISTS learning_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL,
        changed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS learning_changes_source_idx ON learning_changes(source_kind, source_id);
      CREATE TABLE IF NOT EXISTS consumer_checkpoints (
        consumer TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS briefings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source TEXT NOT NULL,
        body TEXT NOT NULL,
        skipped_known_json TEXT NOT NULL,
        cruxes_json TEXT NOT NULL,
        demonstrated_cruxes_json TEXT NOT NULL,
        turns_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS explorations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        turns_json TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_memory (
        key TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        last_dream_seq INTEGER NOT NULL DEFAULT 0,
        last_dream_at INTEGER NOT NULL DEFAULT 0,
        dream_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL DEFAULT 'dream'
      );
      CREATE TABLE IF NOT EXISTS dream_logs (
        id TEXT PRIMARY KEY,
        from_seq INTEGER NOT NULL,
        to_seq INTEGER NOT NULL,
        summary TEXT NOT NULL,
        promoted_json TEXT NOT NULL,
        graduated_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS unit_due_overrides (
        unit_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcq_issuances (
        attempt_id TEXT PRIMARY KEY,
        sitting_id TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'standalone',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcq_issuances_unit_idx ON mcq_issuances(unit_id);
      CREATE TABLE IF NOT EXISTS drill_exercises (
        exercise_id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        depth TEXT NOT NULL,
        modality TEXT NOT NULL,
        exercise_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS drill_exercises_unit_idx ON drill_exercises(unit_id, created_at);
    `);
    const mcqCols = this.db.prepare("PRAGMA table_info(mcq_issuances)").all() as unknown as { name?: string; pk?: number }[];
    if (!mcqCols.some((c) => c.name === "role") || mcqCols.find((c) => c.name === "attempt_id")?.pk !== 1) {
      this.db.exec(`
        CREATE TABLE mcq_issuances_v2 (
          attempt_id TEXT PRIMARY KEY,
          sitting_id TEXT NOT NULL,
          unit_id TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'standalone',
          created_at INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO mcq_issuances_v2 (attempt_id, sitting_id, unit_id, role, created_at)
        SELECT attempt_id, sitting_id, unit_id, 'standalone', created_at FROM mcq_issuances;
        DROP TABLE mcq_issuances;
        ALTER TABLE mcq_issuances_v2 RENAME TO mcq_issuances;
      `);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS mcq_issuances_unit_idx ON mcq_issuances(unit_id);
      CREATE INDEX IF NOT EXISTS mcq_issuances_sitting_role_idx ON mcq_issuances(sitting_id, role);
      CREATE UNIQUE INDEX IF NOT EXISTS mcq_issuances_sitting_unit_idx ON mcq_issuances(sitting_id, unit_id);
    `);
    const expCols = this.db.prepare("PRAGMA table_info(explorations)").all() as unknown as { name?: string }[];
    if (!expCols.some((c) => c.name === "archived")) {
      this.db.exec("ALTER TABLE explorations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
    }
    if (!expCols.some((c) => c.name === "crystallized_turn_count")) {
      this.db.exec("ALTER TABLE explorations ADD COLUMN crystallized_turn_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!expCols.some((c) => c.name === "crystallized_units_json")) {
      this.db.exec("ALTER TABLE explorations ADD COLUMN crystallized_units_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!expCols.some((c) => c.name === "total_turns")) {
      this.db.exec("ALTER TABLE explorations ADD COLUMN total_turns INTEGER NOT NULL DEFAULT 0");
    }
    const attemptCols = this.db.prepare("PRAGMA table_info(drill_attempts)").all() as unknown as { name?: string }[];
    if (!attemptCols.some((c) => c.name === "mcq_json")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN mcq_json TEXT");
    }
    if (!attemptCols.some((c) => c.name === "exercise_json")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN exercise_json TEXT");
    }
    if (!attemptCols.some((c) => c.name === "post_turns_json")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN post_turns_json TEXT NOT NULL DEFAULT '[]'");
    }
    const exerciseCols = this.db.prepare("PRAGMA table_info(drill_exercises)").all() as unknown as { name?: string }[];
    if (!exerciseCols.some((c) => c.name === "cache_key")) {
      this.db.exec("ALTER TABLE drill_exercises ADD COLUMN cache_key TEXT");
    }
    if (!exerciseCols.some((c) => c.name === "superseded_at")) {
      this.db.exec("ALTER TABLE drill_exercises ADD COLUMN superseded_at INTEGER");
    }
    if (!exerciseCols.some((c) => c.name === "payload_json")) {
      this.db.exec("ALTER TABLE drill_exercises ADD COLUMN payload_json TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS drill_exercises_cache_key_idx ON drill_exercises(cache_key, superseded_at, created_at)",
    );
    if (!attemptCols.some((c) => c.name === "revision")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!attemptCols.some((c) => c.name === "promoted_exploration_id")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN promoted_exploration_id TEXT");
    }
    if (!attemptCols.some((c) => c.name === "attempt_state_json")) {
      this.db.exec("ALTER TABLE drill_attempts ADD COLUMN attempt_state_json TEXT");
    }
    const turnReqCols = this.db.prepare("PRAGMA table_info(attempt_turn_requests)").all() as unknown as { name?: string }[];
    if (!turnReqCols.some((c) => c.name === "lease_token")) {
      this.db.exec("ALTER TABLE attempt_turn_requests ADD COLUMN lease_token TEXT");
    }
    if (!turnReqCols.some((c) => c.name === "owner_pid")) {
      this.db.exec("ALTER TABLE attempt_turn_requests ADD COLUMN owner_pid INTEGER");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS diagnostic_notes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        unit_ids_json TEXT NOT NULL,
        evidence_attempt_ids_json TEXT NOT NULL,
        claim TEXT NOT NULL,
        pass_streak_to_clear INTEGER NOT NULL DEFAULT 2,
        clean_pass_streak INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS diagnostic_notes_status_idx ON diagnostic_notes(status, updated_at);
      CREATE TABLE IF NOT EXISTS dream_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        rationale TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS dream_proposals_status_idx ON dream_proposals(status, created_at);
    `);
    this.state = emptyState(scheduler);
    this.catchUp();
  }

  /**
   * Executes `fn` inside a single immediate SQLite transaction, supporting nested re-entry.
   * Never hold this transaction open across async/network/LLM work.
   */
  runInTransaction<T>(fn: () => T): T {
    const isOutermost = this.txDepth === 0;
    if (isOutermost) {
      this.catchUp();
      this.db.exec("BEGIN IMMEDIATE");
    }
    this.txDepth++;
    let committed = false;
    try {
      const result = fn();
      this.txDepth--;
      if (isOutermost) {
        this.db.exec("COMMIT");
        committed = true;
      }
      if (isOutermost && this.pendingPublish) {
        this.pendingPublish = false;
        this.dataVersion = this.readDataVersion();
        this.publish(this.read(this.state.seq, -1));
      }
      return result;
    } catch (err) {
      if (!committed) {
        if (isOutermost) {
          this.txDepth = 0;
          this.pendingPublish = false;
          try {
            this.db.exec("ROLLBACK");
          } catch {
            /* ignore rollback error */
          }
        } else {
          this.txDepth = Math.max(0, this.txDepth - 1);
        }
      }
      throw err;
    }
  }

  recordLearningChange(entry: {
    source_kind: LearningChangeKind;
    source_id: string;
    revision?: number;
    reason: string;
    changed_at?: number;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO learning_changes (source_kind, source_id, revision, reason, changed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.source_kind,
        entry.source_id,
        Math.max(0, Math.round(entry.revision ?? 0)),
        entry.reason,
        Math.round(entry.changed_at ?? Date.now()),
      );
    return Number(res.lastInsertRowid);
  }

  listLearningChanges(afterSeq = 0, limit = 500): LearningChangeRecord[] {
    const rows = this.db
      .prepare("SELECT seq, source_kind, source_id, revision, reason, changed_at FROM learning_changes WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(Math.max(0, Math.round(afterSeq)), Math.max(1, limit)) as unknown as Record<string, unknown>[];
    return rows.map((r) => ({
      seq: Number(r.seq ?? 0),
      source_kind: String(r.source_kind) as LearningChangeKind,
      source_id: String(r.source_id),
      revision: Number(r.revision ?? 0),
      reason: String(r.reason),
      changed_at: Number(r.changed_at ?? 0),
    }));
  }

  latestLearningChangeSeq(): number {
    const r = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM learning_changes").get() as { seq?: number } | undefined;
    return Number(r?.seq ?? 0);
  }

  getConsumerCheckpoint(consumer: string): number | null {
    const r = this.db
      .prepare("SELECT last_seq FROM consumer_checkpoints WHERE consumer = ?")
      .get(consumer) as { last_seq?: number } | undefined;
    return r ? Number(r.last_seq ?? 0) : null;
  }

  setConsumerCheckpoint(consumer: string, lastSeq: number, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO consumer_checkpoints (consumer, last_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(consumer) DO UPDATE SET
          last_seq = excluded.last_seq,
          updated_at = excluded.updated_at`,
      )
      .run(consumer, Math.max(0, Math.round(lastSeq)), Math.round(now));
  }

  get head(): number {
    return this.state.seq;
  }

  close(): void {
    this.db.close();
  }

  /** Events with seq > after, in order. A negative limit means all of them. */
  read(after = 0, limit = 10_000): Appended[] {
    return (this.db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit) as unknown as Row[]).map(fromRow);
  }

  /** Events with ts >= sinceMs, in chronological seq order (used for daily active time & session stats). */
  readSinceTs(sinceMs: number): Appended[] {
    return (this.db.prepare("SELECT * FROM events WHERE ts >= ? ORDER BY seq ASC").all(sinceMs) as unknown as Row[]).map(fromRow);
  }

  /**
   * Appends a batch atomically. Each event is validated first; one bad event rejects the batch.
   * An id already in the log is a retry: it returns the existing seq if the content matches and
   * throws ConflictError if it does not. Supports running inside a shared outer `runInTransaction()`.
   */
  append(inputs: unknown[]): { id: string; seq: number; duplicate: boolean }[] {
    const events = inputs.map((i) => parseEvent(i));
    return this.runInTransaction(() => {
      const out: { id: string; seq: number; duplicate: boolean }[] = [];
      const find = this.db.prepare("SELECT * FROM events WHERE id = ?");
      const insert = this.db.prepare("INSERT INTO events (id, device_id, ts, type, v, payload) VALUES (?, ?, ?, ?, ?, ?)");
      // Page events are checked against scratch copies of the pages, so later edits in the batch see earlier ones.
      const scratch = new Map<string, PageState | null>();
      const page = (id: string) => {
        if (!scratch.has(id)) scratch.set(id, this.state.pages[id] ? structuredClone(this.state.pages[id]) : null);
        return scratch.get(id)!;
      };
      for (const e of events) {
        const existing = find.get(e.id) as unknown as Row | undefined;
        if (existing) {
          const same = canonicalJson({ ...fromRow(existing), seq: undefined }) === canonicalJson({ ...e, seq: undefined });
          if (!same) throw new ConflictError(`event ${e.id} already exists with different content`);
          out.push({ id: e.id, seq: existing.seq, duplicate: true });
          continue;
        }
        if (e.type === "page.created") {
          if (page(e.payload.page_id)) throw new EventError(`page ${e.payload.page_id} already exists`);
          scratch.set(e.payload.page_id, newPage(e.payload.page_id, e.payload.title, e.payload.starter, e.ts, e.payload.probe));
        } else if (e.type === "page.edited") {
          const p = page(e.payload.page_id);
          if (!p) throw new EventError(`no page ${e.payload.page_id}`);
          try {
            applyPageEdit(p, e.payload.base_rev, e.payload.steps, e.ts);
          } catch (err) {
            if (!(err instanceof PageEditError)) throw err;
            throw err.stale ? new StaleError(err.message) : new EventError(`event ${e.id}: ${err.message}`);
          }
        } else if (e.type === "page.ran") {
          if (!page(e.payload.page_id)) throw new EventError(`no page ${e.payload.page_id}`);
        }
        const r = insert.run(e.id, e.device_id, e.ts, e.type, e.v, JSON.stringify(e.payload));
        const seq = Number(r.lastInsertRowid);
        out.push({ id: e.id, seq, duplicate: false });
        this.pendingPublish = true;
        this.recordEventLearningChanges(e, seq);
      }
      return out;
    });
  }

  private recordEventLearningChanges(e: MyelinEvent, seq: number): void {
    switch (e.type) {
      case "unit.found":
      case "unit.reworded":
      case "unit.retired":
      case "unit.restored":
      case "unit.linked":
      case "unit.probed":
      case "unit.observed":
        this.recordLearningChange({
          source_kind: "unit",
          source_id: e.payload.unit_id,
          revision: seq,
          reason: e.type,
          changed_at: e.ts,
        });
        break;
      case "unit.split":
        this.recordLearningChange({
          source_kind: "unit",
          source_id: e.payload.unit_id,
          revision: seq,
          reason: e.type,
          changed_at: e.ts,
        });
        for (const part of e.payload.into) {
          this.recordLearningChange({
            source_kind: "unit",
            source_id: part.unit_id,
            revision: seq,
            reason: "unit.split.child",
            changed_at: e.ts,
          });
        }
        break;
      case "unit.merged":
        this.recordLearningChange({
          source_kind: "unit",
          source_id: e.payload.unit_id,
          revision: seq,
          reason: e.type,
          changed_at: e.ts,
        });
        for (const mid of e.payload.merged) {
          this.recordLearningChange({
            source_kind: "unit",
            source_id: mid,
            revision: seq,
            reason: "unit.merged.source",
            changed_at: e.ts,
          });
        }
        break;
      case "message.added":
        this.recordLearningChange({
          source_kind: "message",
          source_id: e.id,
          revision: seq,
          reason: e.type,
          changed_at: e.ts,
        });
        break;
      case "page.created":
      case "page.edited":
      case "page.ran":
        this.recordLearningChange({
          source_kind: "page",
          source_id: e.payload.page_id,
          revision: seq,
          reason: e.type,
          changed_at: e.ts,
        });
        break;
      default:
        break;
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Picks up events another process (the CLI) appended to the same file. */
  catchUp(): void {
    const v = this.readDataVersion();
    if (v === this.dataVersion && this.state.seq > 0) return;
    this.dataVersion = v;
    this.publish(this.read(this.state.seq, -1));
  }

  private readDataVersion(): number {
    return (this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  }

  private publish(fresh: Appended[]): void {
    if (fresh.length === 0) return;
    for (const e of fresh) applyEvent(this.state, e, this.scheduler);
    for (const fn of this.listeners) fn(fresh);
  }

  // --- Durable per-user Drill Attempts (idempotency, active telemetry, cross-device resume) ---

  private parseAttemptRow(r: Record<string, unknown>): DrillAttemptRecord {
    return {
      attempt_id: String(r.attempt_id),
      unit_id: String(r.unit_id),
      depth: String(r.depth),
      prompt: String(r.prompt),
      first_attempt: String(r.first_attempt),
      turns: JSON.parse(String(r.turns_json || "[]")) as StoredAttemptTurn[],
      post_turns: JSON.parse(String(r.post_turns_json || "[]")) as StoredAttemptTurn[],
      revision: Number(r.revision ?? 0),
      promoted_exploration_id: typeof r.promoted_exploration_id === "string" && r.promoted_exploration_id ? r.promoted_exploration_id : null,
      status: (r.status === "passed" || r.status === "abandoned" ? r.status : "active"),
      assistance_count: Number(r.assistance_count ?? 0),
      active_ms: typeof r.active_ms === "number" ? r.active_ms : null,
      probe_id: typeof r.probe_id === "string" ? r.probe_id : null,
      grade: typeof r.grade === "string" ? r.grade : null,
      result: typeof r.result_json === "string" && r.result_json ? (JSON.parse(r.result_json) as Record<string, unknown>) : null,
      mcq: typeof r.mcq_json === "string" && r.mcq_json ? (JSON.parse(r.mcq_json) as StoredMcqAttempt) : null,
      exercise: typeof r.exercise_json === "string" && r.exercise_json ? (JSON.parse(r.exercise_json) as StoredDrillExercise) : null,
      attempt_state:
        typeof r.attempt_state_json === "string" && r.attempt_state_json
          ? (JSON.parse(r.attempt_state_json) as AttemptState)
          : null,
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  /** Persists an immutable ExerciseV2 contract when served by `/api/drill/next` (insert-only, idempotent). */
  saveExercise(exercise: ExerciseV2, now = Date.now()): void {
    const primaryUnitId = exercise.unitIds[0] ?? "";
    if (!exercise.id || !primaryUnitId) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO drill_exercises (exercise_id, unit_id, depth, modality, exercise_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(exercise.id, primaryUnitId, exercise.depth, exercise.modality, JSON.stringify(exercise), now);
  }

  /** Loads an immutable ExerciseV2 contract by its served `exercise_id`. */
  getExercise(exerciseId: string): ExerciseV2 | null {
    if (!exerciseId) return null;
    const row = this.db
      .prepare("SELECT exercise_json FROM drill_exercises WHERE exercise_id = ?")
      .get(exerciseId) as { exercise_json?: string } | undefined;
    if (!row?.exercise_json) return null;
    try {
      return JSON.parse(row.exercise_json) as ExerciseV2;
    } catch {
      return null;
    }
  }

  /** Reads the newest non-superseded cached prompt/MCQ entry for `cacheKey` from per-user SQLite. */
  getCachedPromptPayload(cacheKey: string): { exercise: ExerciseV2 | null; payload: Record<string, unknown> } | null {
    if (!cacheKey) return null;
    const row = this.db
      .prepare(
        `SELECT exercise_json, payload_json
         FROM drill_exercises
         WHERE cache_key = ? AND superseded_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(cacheKey) as { exercise_json?: string | null; payload_json?: string | null } | undefined;
    if (!row?.payload_json) return null;
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const exercise = row.exercise_json ? (JSON.parse(row.exercise_json) as ExerciseV2) : null;
      return { exercise, payload };
    } catch {
      return null;
    }
  }

  /** Inserts an immutable cached prompt/MCQ row in per-user SQLite, superseding any older row for `cacheKey`. */
  saveCachedPromptPayload(args: {
    exerciseId: string;
    cacheKey: string;
    unitId: string;
    depth: string;
    modality: string;
    exercise?: ExerciseV2 | null;
    payload: Record<string, unknown>;
    now?: number;
  }): void {
    if (!args.cacheKey || !args.unitId) return;
    const now = args.now ?? Date.now();
    this.runInTransaction(() => {
      this.db
        .prepare("UPDATE drill_exercises SET superseded_at = ? WHERE cache_key = ? AND superseded_at IS NULL")
        .run(now, args.cacheKey);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO drill_exercises
           (exercise_id, unit_id, depth, modality, exercise_json, cache_key, superseded_at, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          args.exerciseId,
          args.unitId,
          args.depth,
          args.modality,
          args.exercise ? JSON.stringify(args.exercise) : "",
          args.cacheKey,
          JSON.stringify(args.payload),
          now,
        );
    });
  }

  /** Marks all cached exercises for a unit superseded (e.g. after `unit.reworded` or `adjust_rep`). */
  supersedeCachedPromptsForUnit(unitId: string, now = Date.now()): void {
    if (!unitId) return;
    this.db
      .prepare("UPDATE drill_exercises SET superseded_at = ? WHERE unit_id = ? AND cache_key IS NOT NULL AND superseded_at IS NULL")
      .run(now, unitId);
  }

  getAttempt(attemptId: string): DrillAttemptRecord | null {
    const r = this.db.prepare("SELECT * FROM drill_attempts WHERE attempt_id = ?").get(attemptId) as Record<string, unknown> | undefined;
    return r ? this.parseAttemptRow(r) : null;
  }

  /** Returns the most recent attempts for a specific unit (newest first), using drill_attempts_unit_status. */
  listUnitAttempts(unitId: string, limit = 3): DrillAttemptRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM drill_attempts WHERE unit_id = ? ORDER BY updated_at DESC LIMIT ?")
      .all(unitId, Math.max(1, limit)) as unknown as Record<string, unknown>[];
    return rows.map((r) => this.parseAttemptRow(r));
  }

  /** Returns recent drill attempts across all units since `sinceTs` (newest first) for sitting-trajectory & Dreaming. */
  listRecentAttempts(sinceTs = 0, limit = 20, excludeAttemptId?: string): DrillAttemptRecord[] {
    const rows = excludeAttemptId
      ? (this.db
          .prepare("SELECT * FROM drill_attempts WHERE updated_at >= ? AND attempt_id != ? ORDER BY updated_at DESC LIMIT ?")
          .all(sinceTs, excludeAttemptId, Math.max(1, limit)) as unknown as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM drill_attempts WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT ?")
          .all(sinceTs, Math.max(1, limit)) as unknown as Record<string, unknown>[]);
    return rows.map((r) => this.parseAttemptRow(r));
  }

  /**
   * Returns bounded recent completed attempts (at most one newest completed attempt per unit)
   * so `/api/drill/queue` can hydrate post-rep discussions and verdicts across reloads/devices.
   */
  listRecentCompletedAttempts(limit = 16, sinceTs = 0): DrillAttemptRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM drill_attempts
         WHERE status = 'passed' AND (updated_at >= ? OR post_turns_json != '[]')
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(sinceTs, Math.max(1, limit * 3)) as unknown as Record<string, unknown>[];
    const seen = new Set<string>();
    const out: DrillAttemptRecord[] = [];
    for (const r of rows) {
      const rec = this.parseAttemptRow(r);
      if (seen.has(rec.unit_id)) continue;
      seen.add(rec.unit_id);
      out.push(rec);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Finds the source Exploration (if any) that crystallized `unitId`, returning its title and
   * the learner's closing/origin turn excerpt so the coach sees unresolved confusion at birth.
   */
  findUnitOriginExploration(unitId: string): {
    exploration_id: string;
    title: string;
    user_excerpt: string | null;
    last_user_excerpt: string | null;
    turns_count: number;
    created_at: number;
  } | null {
    const rows = this.db
      .prepare(
        "SELECT id, title, turns_json, crystallized_units_json, created_at FROM explorations WHERE crystallized_units_json LIKE ? OR turns_json LIKE ? ORDER BY updated_at DESC LIMIT 3",
      )
      .all(`%${unitId}%`, `%${unitId}%`) as unknown as Record<string, unknown>[];
    for (const r of rows) {
      const turns = JSON.parse(String(r.turns_json || "[]")) as StoredBriefingTurn[];
      const cryst = JSON.parse(String(r.crystallized_units_json || "[]")) as { unit_id?: string }[];
      const inCryst = cryst.some((c) => c?.unit_id === unitId);
      const matchedTurnIdx = turns.findIndex((t) => Array.isArray(t.added) && t.added.some((a) => a?.unit_id === unitId));
      if (!inCryst && matchedTurnIdx < 0) continue;
      const matchedUser = matchedTurnIdx >= 0 ? (turns[matchedTurnIdx]?.user ?? "").replace(/\s+/g, " ").trim().slice(0, 180) : null;
      const lastTurn = turns.at(-1);
      const lastUser = lastTurn?.user ? lastTurn.user.replace(/\s+/g, " ").trim().slice(0, 180) : null;
      return {
        exploration_id: String(r.id),
        title: String(r.title || "Exploration"),
        user_excerpt: matchedUser || null,
        last_user_excerpt: lastUser && lastUser !== matchedUser ? lastUser : null,
        turns_count: turns.length,
        created_at: Number(r.created_at ?? 0),
      };
    }
    return null;
  }

  /** Returns the latest active (in-progress) attempt per unit for cross-device resume. */
  getActiveAttempts(): DrillAttemptRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM drill_attempts WHERE status = 'active' ORDER BY updated_at DESC")
      .all() as unknown as Record<string, unknown>[];
    const seen = new Set<string>();
    const out: DrillAttemptRecord[] = [];
    for (const r of rows) {
      const rec = this.parseAttemptRow(r);
      if (seen.has(rec.unit_id)) continue;
      seen.add(rec.unit_id);
      out.push(rec);
    }
    return out;
  }

  /**
   * Inserts or updates a drill attempt while preserving existing `post_turns_json` and
   * `promoted_exploration_id` when omitted, bumping `revision` atomically, and emitting a
   * `learning_changes` row. Returns the new committed `revision`.
   */
  upsertAttempt(rec: DrillAttemptRecord, opts?: { expectedRevision?: number }): number {
    return this.runInTransaction(() => {
      const existing = this.getAttempt(rec.attempt_id);
      const curRev = existing?.revision ?? 0;
      if (opts?.expectedRevision !== undefined && opts.expectedRevision !== curRev) {
        throw new StaleError(`attempt ${rec.attempt_id} revision mismatch (expected ${opts.expectedRevision}, current ${curRev})`);
      }
      const nextRevision = Math.max(curRev + 1, rec.revision ?? 0);
      const postTurnsJson =
        rec.post_turns !== undefined
          ? JSON.stringify(rec.post_turns)
          : JSON.stringify(existing?.post_turns ?? []);
      const promotedId =
        rec.promoted_exploration_id !== undefined
          ? rec.promoted_exploration_id
          : (existing?.promoted_exploration_id ?? null);
      const attemptState =
        rec.attempt_state !== undefined
          ? rec.attempt_state
          : (existing?.attempt_state ?? null);
      const stampedAttemptState = attemptState ? { ...attemptState, revision: nextRevision } : null;
      this.db
        .prepare(
          `INSERT INTO drill_attempts
            (attempt_id, unit_id, depth, prompt, first_attempt, turns_json, post_turns_json, revision, promoted_exploration_id, status, assistance_count, active_ms, probe_id, grade, result_json, mcq_json, exercise_json, attempt_state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(attempt_id) DO UPDATE SET
            depth = excluded.depth,
            prompt = excluded.prompt,
            first_attempt = excluded.first_attempt,
            turns_json = excluded.turns_json,
            post_turns_json = excluded.post_turns_json,
            revision = excluded.revision,
            promoted_exploration_id = excluded.promoted_exploration_id,
            status = excluded.status,
            assistance_count = excluded.assistance_count,
            active_ms = excluded.active_ms,
            probe_id = COALESCE(excluded.probe_id, drill_attempts.probe_id),
            grade = COALESCE(excluded.grade, drill_attempts.grade),
            result_json = COALESCE(excluded.result_json, drill_attempts.result_json),
            mcq_json = COALESCE(excluded.mcq_json, drill_attempts.mcq_json),
            exercise_json = COALESCE(drill_attempts.exercise_json, excluded.exercise_json),
            attempt_state_json = COALESCE(excluded.attempt_state_json, drill_attempts.attempt_state_json),
            updated_at = excluded.updated_at`,
        )
        .run(
          rec.attempt_id,
          rec.unit_id,
          rec.depth,
          rec.prompt,
          rec.first_attempt,
          JSON.stringify(rec.turns),
          postTurnsJson,
          nextRevision,
          promotedId,
          rec.status,
          rec.assistance_count,
          rec.active_ms,
          rec.probe_id,
          rec.grade,
          rec.result ? JSON.stringify(rec.result) : null,
          rec.mcq ? JSON.stringify(rec.mcq) : null,
          rec.exercise ? JSON.stringify(rec.exercise) : null,
          stampedAttemptState ? JSON.stringify(stampedAttemptState) : null,
          rec.created_at,
          rec.updated_at,
        );
      this.recordLearningChange({
        source_kind: "attempt",
        source_id: rec.attempt_id,
        revision: nextRevision,
        reason: rec.status === "abandoned" ? "attempt.abandoned" : "attempt.upserted",
        changed_at: rec.updated_at,
      });
      return nextRevision;
    });
  }

  /**
   * Appends a single post-rep follow-up exchange onto `drill_attempts.post_turns_json`,
   * incrementing `revision` and emitting a `learning_changes` entry so FTS5 and Dreaming see it.
   */
  appendAttemptPostTurn(
    attemptId: string,
    turn: StoredAttemptTurn,
    opts?: {
      expectedRevision?: number;
      now?: number;
      updatedResult?: Record<string, unknown> | null;
      updatedGrade?: string | null;
      turnId?: string | null;
      leaseToken?: string | null;
      receiptResponse?: (nextRevision: number, turnId: string) => Record<string, unknown>;
    },
  ): DrillAttemptRecord | null {
    return this.runInTransaction(() => {
      const existing = this.getAttempt(attemptId);
      if (!existing) return null;
      const curRev = existing.revision ?? 0;
      if (opts?.expectedRevision !== undefined && opts.expectedRevision !== curRev) {
        throw new StaleError(`attempt ${attemptId} revision mismatch (expected ${opts.expectedRevision}, current ${curRev})`);
      }
      const now = opts?.now ?? Date.now();
      const nextRevision = curRev + 1;
      const stamped: StoredAttemptTurn = {
        ...turn,
        id: turn.id || uuidv7(now),
        revision: nextRevision,
      };
      const nextPostTurns = [...(existing.post_turns ?? []), stamped].slice(-60);
      const nextResult = opts?.updatedResult !== undefined ? opts.updatedResult : existing.result;
      const nextGrade = opts?.updatedGrade !== undefined ? opts.updatedGrade : existing.grade;
      this.db
        .prepare(
          `UPDATE drill_attempts
           SET post_turns_json = ?, revision = ?, grade = ?, result_json = ?, updated_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          JSON.stringify(nextPostTurns),
          nextRevision,
          nextGrade,
          nextResult ? JSON.stringify(nextResult) : null,
          now,
          attemptId,
        );
      this.recordLearningChange({
        source_kind: "attempt",
        source_id: attemptId,
        revision: nextRevision,
        reason: "attempt.post_turn",
        changed_at: now,
      });
      if (opts?.turnId && opts.receiptResponse) {
        const completed =
          typeof opts.leaseToken === "string" && opts.leaseToken.length > 0
            ? this.completeTurnRequest(
                attemptId,
                opts.turnId,
                opts.receiptResponse(nextRevision, stamped.id!),
                opts.leaseToken,
                now,
              )
            : false;
        if (!completed) {
          throw new StaleError(`turn ${opts.turnId} lease lost before commit`);
        }
      }
      return this.getAttempt(attemptId);
    });
  }

  /** Records the promoted Exploration ID on an attempt atomically (idempotent promotion provenance). */
  setAttemptPromotedExploration(attemptId: string, explorationId: string, now = Date.now()): DrillAttemptRecord | null {
    return this.runInTransaction(() => {
      const existing = this.getAttempt(attemptId);
      if (!existing) return null;
      const nextRevision = (existing.revision ?? 0) + 1;
      this.db
        .prepare(
          `UPDATE drill_attempts
           SET promoted_exploration_id = ?, revision = ?, updated_at = ?
           WHERE attempt_id = ?`,
        )
        .run(explorationId, nextRevision, now, attemptId);
      this.recordLearningChange({
        source_kind: "attempt",
        source_id: attemptId,
        revision: nextRevision,
        reason: "attempt.promoted",
        changed_at: now,
      });
      return this.getAttempt(attemptId);
    });
  }

  // --- Idempotent Turn Receipts (`attempt_turn_requests`) ---

  getTurnRequest(attemptId: string, turnId: string): AttemptTurnRequestRecord | null {
    const r = this.db
      .prepare("SELECT * FROM attempt_turn_requests WHERE attempt_id = ? AND turn_id = ?")
      .get(attemptId, turnId) as Record<string, unknown> | undefined;
    if (!r) return null;
    const state = r.state === "completed" || r.state === "failed" ? r.state : "in_progress";
    return {
      attempt_id: String(r.attempt_id),
      turn_id: String(r.turn_id),
      payload_hash: String(r.payload_hash),
      expected_revision: Number(r.expected_revision ?? 0),
      state,
      lease_until: typeof r.lease_until === "number" ? r.lease_until : null,
      owner_pid: typeof r.owner_pid === "number" ? r.owner_pid : null,
      response_json: typeof r.response_json === "string" ? r.response_json : null,
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  claimTurnRequest(args: {
    attemptId: string;
    turnId: string;
    payloadHash: string;
    expectedRevision: number;
    enforceRevision?: boolean;
    leaseMs?: number;
    ownerPid?: number;
    now?: number;
  }):
    | { status: "claimed"; leaseToken: string }
    | { status: "completed"; response: unknown }
    | { status: "in_progress" }
    | { status: "conflict" }
    | { status: "stale"; revision: number } {
    return this.runInTransaction(() => {
      const now = args.now ?? Date.now();
      const leaseUntil = now + (args.leaseMs ?? 120_000);
      const leaseToken = uuidv7(now);
      const ownerPid = args.ownerPid ?? process.pid;
      const existing = this.getTurnRequest(args.attemptId, args.turnId);
      if (existing) {
        if (existing.payload_hash !== args.payloadHash) return { status: "conflict" };
        if (existing.state === "completed" && existing.response_json) {
          return { status: "completed", response: JSON.parse(existing.response_json) };
        }
        if (existing.state === "in_progress" && existing.lease_until && existing.lease_until > now) {
          // If the lease owner PID is confirmed dead (ESRCH, e.g. after server restart/crash),
          // reclaim immediately instead of locking out retries until lease expiry.
          const ownerAlive = existing.owner_pid == null || isProcessAlive(existing.owner_pid);
          if (ownerAlive) {
            return { status: "in_progress" };
          }
        }
      }
      if (args.enforceRevision) {
        const curRev = this.getAttempt(args.attemptId)?.revision ?? 0;
        if (args.expectedRevision !== curRev) {
          return { status: "stale", revision: curRev };
        }
      }
      if (existing) {
        this.db
          .prepare(
            `UPDATE attempt_turn_requests
             SET state = 'in_progress', expected_revision = ?, lease_until = ?, lease_token = ?, owner_pid = ?, updated_at = ?
             WHERE attempt_id = ? AND turn_id = ?`,
          )
          .run(args.expectedRevision, leaseUntil, leaseToken, ownerPid, now, args.attemptId, args.turnId);
        return { status: "claimed", leaseToken };
      }
      this.db
        .prepare(
          `INSERT INTO attempt_turn_requests (attempt_id, turn_id, payload_hash, expected_revision, state, lease_until, lease_token, owner_pid, response_json, updated_at)
           VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, NULL, ?)`,
        )
        .run(args.attemptId, args.turnId, args.payloadHash, args.expectedRevision, leaseUntil, leaseToken, ownerPid, now);
      return { status: "claimed", leaseToken };
    });
  }

  /** Atomically stores the final attempt result JSON and optionally marks a turn receipt completed in the same transaction. */
  setAttemptResult(
    attemptId: string,
    result: Record<string, unknown>,
    opts?: { turnId?: string | null; leaseToken?: string | null; now?: number },
  ): void {
    const now = opts?.now ?? Date.now();
    this.runInTransaction(() => {
      this.db
        .prepare("UPDATE drill_attempts SET result_json = ?, updated_at = ? WHERE attempt_id = ?")
        .run(JSON.stringify(result), now, attemptId);
      if (opts?.turnId && opts?.leaseToken) {
        this.completeTurnRequest(attemptId, opts.turnId, result, opts.leaseToken, now);
      }
    });
  }

  /** Abandons any untouched active attempts (`turns_json = '[]'`) for a unit (e.g. after prompt override or reword). */
  abandonUntouchedActiveAttempts(unitId: string, now = Date.now()): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          "UPDATE drill_attempts SET status = 'abandoned', updated_at = ? WHERE unit_id = ? AND status = 'active' AND turns_json = '[]'",
        )
        .run(now, unitId);
    });
  }

  renewTurnRequestLease(
    attemptId: string,
    turnId: string,
    leaseToken: string,
    leaseMs = 120_000,
    now = Date.now(),
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE attempt_turn_requests
         SET lease_until = ?, updated_at = ?
         WHERE attempt_id = ? AND turn_id = ? AND state = 'in_progress' AND lease_token = ?`,
      )
      .run(now + leaseMs, now, attemptId, turnId, leaseToken);
    return Number(res.changes ?? 0) > 0;
  }

  completeTurnRequest(
    attemptId: string,
    turnId: string,
    response: unknown,
    leaseToken: string,
    now = Date.now(),
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE attempt_turn_requests
         SET state = 'completed', lease_until = NULL, lease_token = NULL, response_json = ?, updated_at = ?
         WHERE attempt_id = ? AND turn_id = ? AND state = 'in_progress' AND lease_token = ?`,
      )
      .run(JSON.stringify(response), now, attemptId, turnId, leaseToken);
    return Number(res.changes ?? 0) > 0;
  }

  failTurnRequest(attemptId: string, turnId: string, leaseToken: string, now = Date.now()): boolean {
    const res = this.db
      .prepare(
        `UPDATE attempt_turn_requests
         SET state = 'failed', lease_until = NULL, lease_token = NULL, updated_at = ?
         WHERE attempt_id = ? AND turn_id = ? AND state != 'completed' AND lease_token = ?`,
      )
      .run(now, attemptId, turnId, leaseToken);
    return Number(res.changes ?? 0) > 0;
  }

  /** Counts MCQs issued in a sitting, optionally filtered by role. */
  countMcqIssuances(sittingId: string, role?: McqRole): number {
    const r = role
      ? (this.db.prepare("SELECT COUNT(*) as n FROM mcq_issuances WHERE sitting_id = ? AND role = ?").get(sittingId, role) as { n?: number } | undefined)
      : (this.db.prepare("SELECT COUNT(*) as n FROM mcq_issuances WHERE sitting_id = ?").get(sittingId) as { n?: number } | undefined);
    return Number(r?.n ?? 0);
  }

  /** True if this unit already received an MCQ in this sitting. */
  hasSittingUnitMcqIssuance(sittingId: string, unitId: string): boolean {
    const r = this.db
      .prepare("SELECT 1 FROM mcq_issuances WHERE sitting_id = ? AND unit_id = ? LIMIT 1")
      .get(sittingId, unitId);
    return Boolean(r);
  }

  /**
   * Atomically reserves an MCQ slot for (sittingId, unitId) respecting the per-role sitting budget
   * and at most one MCQ issuance per unit per sitting. Returns true iff reserved by this call.
   */
  reserveMcqIssuance(
    sittingId: string,
    unitId: string,
    attemptId: string,
    now = Date.now(),
    role: McqRole = "standalone",
    maxForRole = 1,
  ): boolean {
    if (maxForRole <= 0) return false;
    return this.runInTransaction(() => {
      const existingUnit = this.db
        .prepare("SELECT 1 FROM mcq_issuances WHERE sitting_id = ? AND unit_id = ? LIMIT 1")
        .get(sittingId, unitId);
      if (existingUnit) return false;
      const row = this.db
        .prepare("SELECT COUNT(*) as n FROM mcq_issuances WHERE sitting_id = ? AND role = ?")
        .get(sittingId, role) as { n?: number } | undefined;
      if (Number(row?.n ?? 0) >= maxForRole) return false;
      const res = this.db
        .prepare("INSERT OR IGNORE INTO mcq_issuances (attempt_id, sitting_id, unit_id, role, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(attemptId, sittingId, unitId, role, now);
      return Number(res.changes ?? 0) > 0;
    });
  }

  abandonActiveAttempts(unitId: string, exceptAttemptId?: string, now = Date.now()): void {
    this.runInTransaction(() => {
      const affected = (
        exceptAttemptId
          ? this.db
              .prepare("SELECT attempt_id, revision FROM drill_attempts WHERE unit_id = ? AND status = 'active' AND attempt_id != ?")
              .all(unitId, exceptAttemptId)
          : this.db
              .prepare("SELECT attempt_id, revision FROM drill_attempts WHERE unit_id = ? AND status = 'active'")
              .all(unitId)
      ) as unknown as { attempt_id: string; revision: number }[];
      if (affected.length === 0) return;
      if (exceptAttemptId) {
        this.db
          .prepare("UPDATE drill_attempts SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE unit_id = ? AND status = 'active' AND attempt_id != ?")
          .run(now, unitId, exceptAttemptId);
      } else {
        this.db
          .prepare("UPDATE drill_attempts SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE unit_id = ? AND status = 'active'")
          .run(now, unitId);
      }
      for (const row of affected) {
        this.recordLearningChange({
          source_kind: "attempt",
          source_id: String(row.attempt_id),
          revision: Number(row.revision ?? 0) + 1,
          reason: "attempt.abandoned",
          changed_at: now,
        });
      }
    });
  }

  // --- Durable per-user Briefings (atomic SQLite storage + cross-device discussion & crux progress) ---

  private parseBriefingRow(r: Record<string, unknown>): BriefingRecord {
    return {
      id: String(r.id),
      title: String(r.title),
      source: String(r.source),
      body: String(r.body),
      skipped_known: JSON.parse(String(r.skipped_known_json || "[]")) as string[],
      cruxes: JSON.parse(String(r.cruxes_json || "[]")) as StoredBriefingCrux[],
      demonstrated_cruxes: JSON.parse(String(r.demonstrated_cruxes_json || "[]")) as number[],
      turns: JSON.parse(String(r.turns_json || "[]")) as StoredBriefingTurn[],
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  listBriefings(): BriefingRecord[] {
    const rows = this.db.prepare("SELECT * FROM briefings ORDER BY created_at ASC").all() as unknown as Record<string, unknown>[];
    return rows.map((r) => this.parseBriefingRow(r));
  }

  getBriefing(id: string): BriefingRecord | null {
    const r = this.db.prepare("SELECT * FROM briefings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.parseBriefingRow(r) : null;
  }

  saveBriefing(b: BriefingRecord): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO briefings
            (id, title, source, body, skipped_known_json, cruxes_json, demonstrated_cruxes_json, turns_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            source = excluded.source,
            body = excluded.body,
            skipped_known_json = excluded.skipped_known_json,
            cruxes_json = excluded.cruxes_json,
            demonstrated_cruxes_json = excluded.demonstrated_cruxes_json,
            turns_json = excluded.turns_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          b.id,
          b.title,
          b.source,
          b.body,
          JSON.stringify(b.skipped_known),
          JSON.stringify(b.cruxes),
          JSON.stringify(b.demonstrated_cruxes),
          JSON.stringify(b.turns),
          b.created_at,
          b.updated_at,
        );
      this.recordLearningChange({
        source_kind: "briefing",
        source_id: b.id,
        revision: b.turns.length,
        reason: "briefing.saved",
        changed_at: b.updated_at,
      });
    });
  }

  updateBriefingProgress(id: string, turns: StoredBriefingTurn[], demonstratedCruxes: number[], now = Date.now()): void {
    this.runInTransaction(() => {
      this.db
        .prepare("UPDATE briefings SET turns_json = ?, demonstrated_cruxes_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(turns), JSON.stringify(demonstratedCruxes), now, id);
      this.recordLearningChange({
        source_kind: "briefing",
        source_id: id,
        revision: turns.length,
        reason: "briefing.progress",
        changed_at: now,
      });
    });
  }

  deleteBriefing(id: string): boolean {
    return this.runInTransaction(() => {
      const info = this.db.prepare("DELETE FROM briefings WHERE id = ?").run(id);
      const deleted = Number(info.changes ?? 0) > 0;
      if (deleted) {
        this.recordLearningChange({
          source_kind: "briefing",
          source_id: id,
          reason: "briefing.deleted",
        });
      }
      return deleted;
    });
  }

  // --- Durable per-user Explorations (atomic SQLite storage + sidebar + cross-device sync) ---

  private parseExplorationRow(r: Record<string, unknown>): ExplorationRecord {
    const turns = JSON.parse(String(r.turns_json || "[]")) as StoredBriefingTurn[];
    const crystallizedUnits = JSON.parse(String(r.crystallized_units_json || "[]")) as {
      unit_id: string;
      text: string;
      kind: string;
      observe_only: boolean;
    }[];
    const totalTurns = Math.max(Number(r.total_turns ?? 0), turns.length);
    return {
      id: String(r.id),
      title: String(r.title),
      turns,
      archived: Number(r.archived ?? 0) !== 0,
      total_turns: totalTurns,
      crystallized_turn_count: Number(r.crystallized_turn_count ?? 0),
      ...(crystallizedUnits.length > 0 ? { crystallized_units: crystallizedUnits } : {}),
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  listExplorations(includeArchived = false): ExplorationRecord[] {
    const sql = includeArchived
      ? "SELECT * FROM explorations ORDER BY updated_at DESC"
      : "SELECT * FROM explorations WHERE archived = 0 ORDER BY updated_at DESC";
    const rows = this.db.prepare(sql).all() as unknown as Record<string, unknown>[];
    return rows.map((r) => this.parseExplorationRow(r));
  }

  getExploration(id: string): ExplorationRecord | null {
    const r = this.db.prepare("SELECT * FROM explorations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.parseExplorationRow(r) : null;
  }

  saveExploration(e: ExplorationRecord): void {
    this.runInTransaction(() => {
      const existing = this.getExploration(e.id);
      const archivedFlag = e.archived !== undefined ? (e.archived ? 1 : 0) : existing?.archived ? 1 : 0;
      const totalTurns = Math.max(e.total_turns ?? 0, existing?.total_turns ?? 0, e.turns.length);
      const turnCount = e.crystallized_turn_count ?? existing?.crystallized_turn_count ?? 0;
      const crystallizedUnits = e.crystallized_units ?? existing?.crystallized_units ?? [];
      this.db
        .prepare(
          `INSERT INTO explorations (id, title, turns_json, archived, total_turns, crystallized_turn_count, crystallized_units_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            turns_json = excluded.turns_json,
            archived = excluded.archived,
            total_turns = excluded.total_turns,
            crystallized_turn_count = excluded.crystallized_turn_count,
            crystallized_units_json = excluded.crystallized_units_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          e.id,
          e.title,
          JSON.stringify(e.turns),
          archivedFlag,
          totalTurns,
          turnCount,
          JSON.stringify(crystallizedUnits),
          e.created_at,
          e.updated_at,
        );
      this.recordLearningChange({
        source_kind: "exploration",
        source_id: e.id,
        revision: totalTurns,
        reason: "exploration.saved",
        changed_at: e.updated_at,
      });
    });
  }

  updateExplorationCrystallization(
    id: string,
    turnCount: number,
    addedUnits: { unit_id: string; text: string; kind: string; observe_only: boolean }[],
    title?: string | null,
    now = Date.now(),
  ): ExplorationRecord | null {
    const existing = this.getExploration(id);
    if (!existing) return null;
    const prev = existing.crystallized_units ?? [];
    const seen = new Set(prev.map((u) => u.unit_id));
    const merged = [...prev, ...addedUnits.filter((u) => !seen.has(u.unit_id))];
    const next: ExplorationRecord = {
      ...existing,
      ...(title && title.trim() ? { title: title.trim() } : {}),
      crystallized_turn_count: Math.max(existing.crystallized_turn_count ?? 0, turnCount),
      crystallized_units: merged,
      updated_at: now,
    };
    this.saveExploration(next);
    return next;
  }

  archiveExploration(id: string, archived = true, now = Date.now()): boolean {
    return this.runInTransaction(() => {
      const info = this.db
        .prepare("UPDATE explorations SET archived = ?, updated_at = ? WHERE id = ?")
        .run(archived ? 1 : 0, now, id);
      const changed = Number(info.changes ?? 0) > 0;
      if (changed) {
        this.recordLearningChange({
          source_kind: "exploration",
          source_id: id,
          reason: archived ? "exploration.archived" : "exploration.unarchived",
          changed_at: now,
        });
      }
      return changed;
    });
  }

  deleteExploration(id: string): boolean {
    return this.runInTransaction(() => {
      const info = this.db.prepare("DELETE FROM explorations WHERE id = ?").run(id);
      const deleted = Number(info.changes ?? 0) > 0;
      if (deleted) {
        this.recordLearningChange({
          source_kind: "exploration",
          source_id: id,
          reason: "exploration.deleted",
        });
      }
      return deleted;
    });
  }

  // --- Lean Agent Memory (learner.md) & Offline Dreaming Consolidation Logs ---

  getAgentMemory(key = "learner"): AgentMemoryRecord | null {
    const r = this.db.prepare("SELECT * FROM agent_memory WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      key: String(r.key),
      content: String(r.content ?? ""),
      last_dream_seq: Number(r.last_dream_seq ?? 0),
      last_dream_at: Number(r.last_dream_at ?? 0),
      dream_count: Number(r.dream_count ?? 0),
      updated_at: Number(r.updated_at ?? 0),
      updated_by: r.updated_by === "learner" ? "learner" : "dream",
    };
  }

  saveAgentMemory(rec: AgentMemoryRecord): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO agent_memory (key, content, last_dream_seq, last_dream_at, dream_count, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
            content = excluded.content,
            last_dream_seq = excluded.last_dream_seq,
            last_dream_at = excluded.last_dream_at,
            dream_count = excluded.dream_count,
            updated_at = excluded.updated_at,
            updated_by = excluded.updated_by`,
        )
        .run(
          rec.key,
          rec.content,
          rec.last_dream_seq,
          rec.last_dream_at,
          rec.dream_count,
          rec.updated_at,
          rec.updated_by,
        );
      this.recordLearningChange({
        source_kind: "memory",
        source_id: rec.key,
        revision: rec.dream_count,
        reason: rec.updated_by === "dream" ? "memory.dream" : "memory.learner",
        changed_at: rec.updated_at,
      });
    });
  }

  addDreamLog(log: DreamLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO dream_logs (id, from_seq, to_seq, summary, promoted_json, graduated_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
        log.from_seq,
        log.to_seq,
        log.summary,
        JSON.stringify(log.promoted),
        JSON.stringify(log.graduated),
        log.created_at,
      );
  }

  listDreamLogs(limit = 8): DreamLogRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM dream_logs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      from_seq: Number(r.from_seq ?? 0),
      to_seq: Number(r.to_seq ?? 0),
      summary: String(r.summary ?? ""),
      promoted: JSON.parse(String(r.promoted_json || "[]")) as string[],
      graduated: JSON.parse(String(r.graduated_json || "[]")) as string[],
      created_at: Number(r.created_at ?? 0),
    }));
  }

  /** Stores a one-shot learner timing preference without mutating historical probe grades. */
  setUnitDueOverride(unitId: string, dueAt: number, createdAt = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO unit_due_overrides (unit_id, due_at, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(unit_id) DO UPDATE SET
          due_at = excluded.due_at,
          created_at = excluded.created_at`,
      )
      .run(unitId, Math.round(dueAt), Math.round(createdAt));
  }

  listUnitDueOverrides(): Map<string, { due_at: number; created_at: number }> {
    const rows = this.db.prepare("SELECT unit_id, due_at, created_at FROM unit_due_overrides").all() as unknown as Record<string, unknown>[];
    const out = new Map<string, { due_at: number; created_at: number }>();
    for (const r of rows) {
      out.set(String(r.unit_id), {
        due_at: Number(r.due_at ?? 0),
        created_at: Number(r.created_at ?? 0),
      });
    }
    return out;
  }

  // --- Dream v2 Typed Diagnostic Cards (auto-graduating, NEVER read by live CHECK judge) ---

  private parseDiagnosticRow(r: Record<string, unknown>): DiagnosticNoteRecord {
    return {
      id: String(r.id),
      kind: r.kind === "confusion_pair" ? "confusion_pair" : "slip",
      unit_ids: JSON.parse(String(r.unit_ids_json || "[]")) as string[],
      evidence_attempt_ids: JSON.parse(String(r.evidence_attempt_ids_json || "[]")) as string[],
      claim: String(r.claim ?? ""),
      pass_streak_to_clear: Math.max(1, Number(r.pass_streak_to_clear ?? 2)),
      clean_pass_streak: Math.max(0, Number(r.clean_pass_streak ?? 0)),
      status: r.status === "graduated" ? "graduated" : "active",
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  listDiagnosticNotes(status: "active" | "graduated" | "all" = "active", unitId?: string): DiagnosticNoteRecord[] {
    const rows =
      status === "all"
        ? (this.db.prepare("SELECT * FROM diagnostic_notes ORDER BY updated_at DESC LIMIT 64").all() as unknown as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM diagnostic_notes WHERE status = ? ORDER BY updated_at DESC LIMIT 64")
            .all(status) as unknown as Record<string, unknown>[]);
    const list = rows.map((r) => this.parseDiagnosticRow(r));
    return unitId ? list.filter((n) => n.unit_ids.includes(unitId)) : list;
  }

  upsertDiagnosticNote(args: {
    id?: string;
    kind: DiagnosticNoteKind;
    unit_ids: string[];
    evidence_attempt_ids: string[];
    claim: string;
    pass_streak_to_clear?: number;
    now?: number;
  }): DiagnosticNoteRecord | null {
    const unitIds = [...new Set(args.unit_ids.map((s) => s.trim()).filter(Boolean))].slice(0, 4);
    const evidenceIds = [...new Set(args.evidence_attempt_ids.map((s) => s.trim()).filter(Boolean))].slice(0, 6);
    const claim = args.claim.trim().slice(0, 280);
    if (unitIds.length === 0 || evidenceIds.length === 0 || claim.length < 8) return null;
    const now = args.now ?? Date.now();
    return this.runInTransaction(() => {
      // Deduplicate against active notes sharing the same kind and sorted unit_ids.
      const sig = `${args.kind}:${[...unitIds].sort().join(",")}`;
      const active = this.listDiagnosticNotes("active");
      const existing = active.find((n) => `${n.kind}:${[...n.unit_ids].sort().join(",")}` === sig);
      if (existing) {
        const mergedEvidence = [...new Set([...existing.evidence_attempt_ids, ...evidenceIds])].slice(-6);
        this.db
          .prepare(
            `UPDATE diagnostic_notes
             SET evidence_attempt_ids_json = ?, claim = ?, clean_pass_streak = 0, updated_at = ?
             WHERE id = ?`,
          )
          .run(JSON.stringify(mergedEvidence), claim, now, existing.id);
        return { ...existing, evidence_attempt_ids: mergedEvidence, claim, clean_pass_streak: 0, updated_at: now };
      }
      const id = args.id || uuidv7(now);
      const streakTarget = Math.max(1, Math.min(5, Math.floor(args.pass_streak_to_clear ?? 2)));
      this.db
        .prepare(
          `INSERT INTO diagnostic_notes
            (id, kind, unit_ids_json, evidence_attempt_ids_json, claim, pass_streak_to_clear, clean_pass_streak, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
        )
        .run(id, args.kind, JSON.stringify(unitIds), JSON.stringify(evidenceIds), claim, streakTarget, now, now);
      return {
        id,
        kind: args.kind,
        unit_ids: unitIds,
        evidence_attempt_ids: evidenceIds,
        claim,
        pass_streak_to_clear: streakTarget,
        clean_pass_streak: 0,
        status: "active",
        created_at: now,
        updated_at: now,
      };
    });
  }

  /** Deterministically advances clean pass streak on active diagnostic notes for `unitId` and graduates resolved notes. */
  recordCleanUnitPassForDiagnostics(unitId: string, now = Date.now()): string[] {
    return this.runInTransaction(() => {
      const notes = this.listDiagnosticNotes("active", unitId);
      const graduatedClaims: string[] = [];
      for (const n of notes) {
        const nextStreak = n.clean_pass_streak + 1;
        const done = nextStreak >= n.pass_streak_to_clear;
        this.db
          .prepare("UPDATE diagnostic_notes SET clean_pass_streak = ?, status = ?, updated_at = ? WHERE id = ?")
          .run(nextStreak, done ? "graduated" : "active", now, n.id);
        if (done) graduatedClaims.push(n.claim);
      }
      return graduatedClaims;
    });
  }

  /** Resets clean pass streak on active diagnostic notes for `unitId` after an `again` or `hard` probe. */
  resetDiagnosticStreakForUnit(unitId: string, now = Date.now()): void {
    this.runInTransaction(() => {
      const notes = this.listDiagnosticNotes("active", unitId);
      for (const n of notes) {
        if (n.clean_pass_streak > 0) {
          this.db
            .prepare("UPDATE diagnostic_notes SET clean_pass_streak = 0, updated_at = ? WHERE id = ?")
            .run(now, n.id);
        }
      }
    });
  }

  /** Manually graduates/dismisses a single diagnostic note (e.g. from the Active Reflexes rail). */
  dismissDiagnosticNote(id: string, now = Date.now()): boolean {
    const res = this.db
      .prepare("UPDATE diagnostic_notes SET status = 'graduated', updated_at = ? WHERE id = ? AND status = 'active'")
      .run(now, id);
    return Number(res.changes ?? 0) > 0;
  }

  // --- Dream v2 Proposal Inbox (merge / split / reword / preference — strictly human-approved) ---

  private parseProposalRow(r: Record<string, unknown>): DreamProposalRecord {
    const kind: DreamProposalKind =
      r.kind === "merge" || r.kind === "split" || r.kind === "reword" ? r.kind : "preference";
    const status = r.status === "accepted" || r.status === "dismissed" ? r.status : "pending";
    return {
      id: String(r.id),
      kind,
      payload: JSON.parse(String(r.payload_json || "{}")) as Record<string, unknown>,
      rationale: String(r.rationale ?? ""),
      evidence_refs: JSON.parse(String(r.evidence_refs_json || "[]")) as string[],
      status,
      created_at: Number(r.created_at ?? 0),
      resolved_at: typeof r.resolved_at === "number" ? r.resolved_at : null,
    };
  }

  getDreamProposal(id: string): DreamProposalRecord | null {
    const r = this.db.prepare("SELECT * FROM dream_proposals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.parseProposalRow(r) : null;
  }

  listDreamProposals(status: "pending" | "accepted" | "dismissed" | "all" = "pending"): DreamProposalRecord[] {
    const rows =
      status === "all"
        ? (this.db.prepare("SELECT * FROM dream_proposals ORDER BY created_at DESC LIMIT 50").all() as unknown as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM dream_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 50")
            .all(status) as unknown as Record<string, unknown>[]);
    return rows.map((r) => this.parseProposalRow(r));
  }

  addDreamProposal(args: {
    id?: string;
    kind: DreamProposalKind;
    payload: Record<string, unknown>;
    rationale: string;
    evidence_refs?: string[];
    now?: number;
  }): DreamProposalRecord | null {
    const rationale = args.rationale.trim().slice(0, 320);
    if (!rationale) return null;
    const now = args.now ?? Date.now();
    const canonPayload = canonicalJson(args.payload);
    return this.runInTransaction(() => {
      const pending = this.listDreamProposals("pending");
      if (pending.some((p) => p.kind === args.kind && canonicalJson(p.payload) === canonPayload)) {
        return null;
      }
      const id = args.id || uuidv7(now);
      const refs = [...new Set((args.evidence_refs ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 6);
      this.db
        .prepare(
          `INSERT INTO dream_proposals (id, kind, payload_json, rationale, evidence_refs_json, status, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        )
        .run(id, args.kind, JSON.stringify(args.payload), rationale, JSON.stringify(refs), now);
      return {
        id,
        kind: args.kind,
        payload: args.payload,
        rationale,
        evidence_refs: refs,
        status: "pending",
        created_at: now,
        resolved_at: null,
      };
    });
  }

  resolveDreamProposal(id: string, status: "accepted" | "dismissed", now = Date.now()): DreamProposalRecord | null {
    return this.runInTransaction(() => {
      const existing = this.getDreamProposal(id);
      if (!existing || existing.status !== "pending") return existing;
      this.db
        .prepare("UPDATE dream_proposals SET status = ?, resolved_at = ? WHERE id = ?")
        .run(status, now, id);
      return { ...existing, status, resolved_at: now };
    });
  }
}
