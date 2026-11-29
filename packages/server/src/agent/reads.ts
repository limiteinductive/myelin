// Transport-independent implementations of Myelin's 4 canonical read tools:
// 1. search_memory
// 2. get_unit_graph
// 3. read_thread
// 4. get_learning_snapshot
import { resolveUnit, type Unit } from "@myelin/core";
import { searchMemoryIndex } from "../learning/memory-index.js";
import type { RwkvInstantEngine } from "../rwkv.js";
import type { EventStore } from "../store.js";
import type {
  GetLearningSnapshotInput,
  GetUnitGraphInput,
  ReadThreadInput,
  SearchMemoryInput,
  ToolResult,
} from "./contracts.js";

const MAX_PART_CHARS = 1_200;
const MAX_THREAD_TOTAL_CHARS = 6_000;

function stripDataUrls(text: string): string {
  return text.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[image]");
}

function clampText(text: string, maxChars = MAX_PART_CHARS): { text: string; truncated: boolean } {
  const clean = stripDataUrls(text).trim();
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  return { text: `${clean.slice(0, maxChars).trimEnd()}…`, truncated: true };
}

function extractProseMirrorText(node: unknown, out: string[] = []): string {
  if (!node || typeof node !== "object") return out.join("\n");
  const rec = node as { text?: unknown; content?: unknown };
  if (typeof rec.text === "string" && rec.text) out.push(rec.text);
  if (Array.isArray(rec.content)) {
    for (const child of rec.content) extractProseMirrorText(child, out);
  }
  return out.join("\n");
}

function asOf(store: EventStore): { event_seq: number; change_seq: number } {
  return {
    event_seq: store.head,
    change_seq: store.latestLearningChangeSeq(),
  };
}

function decodeOffsetCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as { offset?: number };
    return typeof parsed.offset === "number" && parsed.offset >= 0 ? Math.floor(parsed.offset) : 0;
  } catch {
    return 0;
  }
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

/** 1. `search_memory` — lexical discovery across a learner's private FTS5 index. */
export function handleSearchMemory(store: EventStore, input: SearchMemoryInput): ToolResult {
  store.catchUp();
  const res = searchMemoryIndex(store, {
    query: input.query,
    kinds: input.kinds,
    unit_id: input.unit_id,
    since_ms: input.since_ms,
    limit: input.limit ?? 6,
    cursor: input.cursor,
  });
  return {
    ok: true,
    as_of: res.as_of,
    truncated: res.truncated,
    data: {
      items: res.items,
      next_cursor: res.next_cursor,
    },
  };
}

/** 2. `get_unit_graph` — explicit DAG neighborhood (`rests_on` + dependents) with recall state & ≤3 recent evidence items per node. */
export function handleGetUnitGraph(
  store: EventStore,
  input: GetUnitGraphInput,
  rwkv?: RwkvInstantEngine | null,
): ToolResult {
  store.catchUp();
  const state = store.state;
  const root = resolveUnit(state, input.unit_id);
  if (!root) {
    return {
      ok: false,
      as_of: asOf(store),
      error: { code: "NOT_FOUND", message: `Unknown unit: ${input.unit_id}` },
    };
  }

  const direction = input.direction ?? "both";
  const radius = input.radius ?? 1;
  const maxNodes = Math.max(1, Math.min(30, input.max_nodes ?? 16));
  const now = Date.now();
  const rwkvScores = rwkv?.scoreUnits(state, now);

  // Build reverse dependency index for active units.
  const dependentsById = new Map<string, string[]>();
  for (const u of Object.values(state.units)) {
    if (u.status !== "active") continue;
    for (const pid of u.rests_on) {
      const resolvedP = resolveUnit(state, pid);
      if (!resolvedP || resolvedP.status !== "active") continue;
      const list = dependentsById.get(resolvedP.id) ?? [];
      list.push(u.id);
      dependentsById.set(resolvedP.id, list);
    }
  }

  const visited = new Map<string, number>();
  const queue: { id: string; hop: number }[] = [{ id: root.id, hop: 0 }];
  visited.set(root.id, 0);
  let truncated = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.hop >= radius) continue;
    const u = state.units[cur.id];
    if (!u) continue;

    const neighbors: string[] = [];
    if (direction === "prerequisites" || direction === "both") {
      for (const pid of u.rests_on) {
        const resolved = resolveUnit(state, pid);
        if (resolved && resolved.status === "active") neighbors.push(resolved.id);
      }
    }
    if (direction === "dependents" || direction === "both") {
      for (const did of dependentsById.get(u.id) ?? []) {
        neighbors.push(did);
      }
    }

    for (const nid of neighbors) {
      if (visited.has(nid)) continue;
      if (visited.size >= maxNodes) {
        truncated = true;
        break;
      }
      visited.set(nid, cur.hop + 1);
      queue.push({ id: nid, hop: cur.hop + 1 });
    }
    if (truncated) break;
  }

  const formatNode = (u: Unit, hop: number) => {
    const probes = u.evidence
      .map((id) => state.evidence[id])
      .filter((ev): ev is NonNullable<typeof ev> => Boolean(ev && ev.source === "probe"))
      .sort((a, b) => b.at - a.at || b.seq - a.seq);
    const rwkvScore = rwkvScores?.get(u.id);
    const fsrsDue = typeof u.memory?.due === "number" ? u.memory.due : null;
    const pImm = rwkvScore ? rwkvScore.p_imm : u.memory ? store.scheduler.recall(u.memory, now) : 0;
    const nextInMs = rwkvScore
      ? rwkvScore.next_in_ms
      : fsrsDue !== null
        ? fsrsDue - now
        : null;

    return {
      unit_id: u.id,
      hop,
      text: u.text,
      kind: u.kind,
      topic: u.topic,
      status: u.status,
      observe_only: u.observe_only,
      told: u.told,
      rebuilt_once: u.rebuilt_once,
      rests_on: u.rests_on.filter((pid) => visited.has(pid) || state.units[pid]?.status === "active"),
      dependents: (dependentsById.get(u.id) ?? []).slice(0, 12),
      recall: {
        p_imm: Number(pImm.toFixed(3)),
        reviews: rwkvScore?.reviews ?? probes.length,
        next_in_ms: nextInMs,
        last_grade: probes[0]?.grade ?? null,
        last_probed_at: u.last_probed_at,
      },
      recent_evidence: probes.slice(0, 3).map((p) => ({
        at: p.at,
        depth: p.depth,
        grade: p.grade,
        hints: p.hints ?? 0,
        modality: p.modality ?? "direct",
        ...(p.note ? { note: clampText(p.note, 180).text } : {}),
      })),
    };
  };

  const nodes = [...visited.entries()]
    .map(([id, hop]) => {
      const u = state.units[id];
      return u ? formatNode(u, hop) : null;
    })
    .filter((n): n is NonNullable<typeof n> => Boolean(n));

  const edges: { from: string; to: string; relation: "rests_on" }[] = [];
  for (const n of nodes) {
    for (const pid of n.rests_on) {
      if (visited.has(pid)) edges.push({ from: n.unit_id, to: pid, relation: "rests_on" });
    }
  }

  return {
    ok: true,
    as_of: asOf(store),
    truncated,
    data: {
      root_unit_id: root.id,
      direction,
      radius,
      nodes,
      edges,
    },
  };
}

interface ThreadPart {
  index: number;
  section: string;
  role?: string;
  text: string;
  meta?: Record<string, unknown>;
}

/** 3. `read_thread` — authoritative paginated slice of an attempt, exploration, briefing, page, or messages. */
export function handleReadThread(store: EventStore, input: ReadThreadInput): ToolResult {
  store.catchUp();
  const limit = Math.max(1, Math.min(12, input.limit ?? 6));
  const { kind, id } = input.thread;

  let header: Record<string, unknown> = {};
  const parts: ThreadPart[] = [];

  if (kind === "attempt") {
    if (!id) return { ok: false, as_of: asOf(store), error: { code: "BAD_INPUT", message: "thread.id required for attempt" } };
    const a = store.getAttempt(id);
    if (!a) return { ok: false, as_of: asOf(store), error: { code: "NOT_FOUND", message: `Unknown attempt: ${id}` } };
    const isActive = a.status === "active";
    header = {
      kind: "attempt",
      id: a.attempt_id,
      unit_id: a.unit_id,
      depth: a.depth,
      status: a.status,
      grade: a.grade,
      revision: a.revision ?? 0,
      assistance_count: a.assistance_count,
      promoted_exploration_id: a.promoted_exploration_id ?? null,
      prompt: clampText(a.prompt, 800).text,
      updated_at: a.updated_at,
    };
    let idx = 0;
    for (const t of a.turns) {
      if (t.failed) continue;
      parts.push({
        index: idx++,
        section: "practice",
        text: `Learner: ${clampText(t.user, 600).text}\nCoach: ${clampText(t.coach, 700).text}`,
        meta: { ...(t.id ? { turn_id: t.id } : {}), ...(t.kind ? { kind: t.kind } : {}) },
      });
    }
    // Never leak MCQ answer keys/explanations on active attempts!
    if (!isActive && a.mcq?.explanation) {
      parts.push({
        index: idx++,
        section: "mcq_verdict",
        text: clampText(a.mcq.explanation, 800).text,
        meta: { outcome: a.mcq.outcome ?? null },
      });
    }
    for (const pt of a.post_turns ?? []) {
      if (pt.failed) continue;
      parts.push({
        index: idx++,
        section: "post_rep",
        text: `Learner: ${clampText(pt.user, 600).text}\nCoach: ${clampText(pt.coach, 700).text}`,
        meta: { ...(pt.id ? { turn_id: pt.id } : {}), ...(pt.revision !== undefined ? { revision: pt.revision } : {}) },
      });
    }
  } else if (kind === "exploration") {
    if (!id) return { ok: false, as_of: asOf(store), error: { code: "BAD_INPUT", message: "thread.id required for exploration" } };
    const exp = store.getExploration(id);
    if (!exp) return { ok: false, as_of: asOf(store), error: { code: "NOT_FOUND", message: `Unknown exploration: ${id}` } };
    header = {
      kind: "exploration",
      id: exp.id,
      title: exp.title,
      archived: Boolean(exp.archived),
      total_turns: exp.total_turns ?? exp.turns.length,
      crystallized_units: (exp.crystallized_units ?? []).map((u) => ({ unit_id: u.unit_id, text: u.text })),
      updated_at: exp.updated_at,
    };
    exp.turns.forEach((t, idx) => {
      parts.push({
        index: idx,
        section: "turn",
        text: `Learner: ${clampText(t.user, 600).text}\nCoach: ${clampText(t.coach, 700).text}${t.question ? `\nQuestion: ${clampText(t.question, 240).text}` : ""}`,
      });
    });
  } else if (kind === "briefing") {
    if (!id) return { ok: false, as_of: asOf(store), error: { code: "BAD_INPUT", message: "thread.id required for briefing" } };
    const b = store.getBriefing(id);
    if (!b) return { ok: false, as_of: asOf(store), error: { code: "NOT_FOUND", message: `Unknown briefing: ${id}` } };
    header = {
      kind: "briefing",
      id: b.id,
      title: b.title,
      source: clampText(b.source, 300).text,
      crux_count: b.cruxes.length,
      demonstrated_cruxes: b.demonstrated_cruxes,
      updated_at: b.updated_at,
    };
    let idx = 0;
    if (b.body.trim()) {
      parts.push({ index: idx++, section: "body", text: clampText(b.body, 1200).text });
    }
    b.turns.forEach((t) => {
      parts.push({
        index: idx++,
        section: "turn",
        text: `Learner: ${clampText(t.user, 600).text}\nCoach: ${clampText(t.coach, 700).text}`,
      });
    });
  } else if (kind === "page") {
    if (!id) return { ok: false, as_of: asOf(store), error: { code: "BAD_INPUT", message: "thread.id required for page" } };
    const page = store.state.pages[id];
    if (!page) return { ok: false, as_of: asOf(store), error: { code: "NOT_FOUND", message: `Unknown page: ${id}` } };
    header = {
      kind: "page",
      id: page.id,
      title: page.title,
      rev: page.rev,
      probe: page.probe,
      edited_at: page.edited_at,
    };
    const full = extractProseMirrorText(page.doc);
    const chunks = full.split(/\n{2,}/).filter((s) => s.trim().length > 0);
    chunks.forEach((chunk, idx) => {
      parts.push({ index: idx, section: "block", text: clampText(chunk, 1000).text });
    });
  } else if (kind === "messages") {
    const rows = store.db
      .prepare("SELECT id, ts, payload FROM events WHERE type = 'message.added' ORDER BY seq DESC LIMIT 120")
      .all() as unknown as { id: string; ts: number; payload: string }[];
    rows.reverse();
    header = { kind: "messages", total_available: rows.length };
    rows.forEach((r, idx) => {
      try {
        const p = JSON.parse(r.payload) as { author?: string; text?: string };
        parts.push({
          index: idx,
          section: "message",
          role: p.author ?? "learner",
          text: clampText(p.text ?? "", 900).text,
          meta: { message_id: r.id, ts: r.ts },
        });
      } catch {
        /* ignore malformed */
      }
    });
  }

  let start = decodeOffsetCursor(input.cursor);
  if (input.cursor === undefined && typeof input.around_part === "number") {
    start = Math.max(0, Math.min(Math.max(0, parts.length - 1), input.around_part - Math.floor(limit / 2)));
  }

  const sliced: ThreadPart[] = [];
  let charBudget = MAX_THREAD_TOTAL_CHARS;
  let truncatedByBudget = false;
  for (let i = start; i < parts.length && sliced.length < limit; i++) {
    const part = parts[i]!;
    if (part.text.length > charBudget && sliced.length > 0) {
      truncatedByBudget = true;
      break;
    }
    const clamped = part.text.length > charBudget ? clampText(part.text, Math.max(120, charBudget)).text : part.text;
    sliced.push({ ...part, text: clamped });
    charBudget -= clamped.length;
  }

  const nextIndex = start + sliced.length;
  const hasMore = nextIndex < parts.length;
  return {
    ok: true,
    as_of: asOf(store),
    truncated: hasMore || truncatedByBudget,
    data: {
      header,
      total_parts: parts.length,
      start_index: start,
      parts: sliced,
      next_cursor: hasMore ? encodeOffsetCursor(nextIndex) : null,
    },
  };
}

/** 4. `get_learning_snapshot` — current learner profile, goals, preferences, habits, due counts, and recent activity. */
export function handleGetLearningSnapshot(
  store: EventStore,
  input: GetLearningSnapshotInput,
  rwkv?: RwkvInstantEngine | null,
): ToolResult {
  store.catchUp();
  const state = store.state;
  const now = Date.now();
  const rwkvScores = rwkv?.scoreUnits(state, now);
  const topicFilter = input.topic?.trim().toLowerCase() ?? "";
  const sinceMs = input.since_ms ?? 0;
  const activityLimit = Math.max(1, Math.min(10, input.activity_limit ?? 5));

  const allActive = Object.values(state.units).filter((u) => u.status === "active");
  const habits = allActive.filter((u) => u.observe_only);
  const practiceUnits = allActive.filter((u) => !u.observe_only);
  const filteredUnits = topicFilter
    ? practiceUnits.filter((u) => (u.topic ?? "").toLowerCase().includes(topicFilter) || u.text.toLowerCase().includes(topicFilter))
    : practiceUnits;

  let dueCount = 0;
  let solidCount = 0;
  let learningCount = 0;
  let newCount = 0;
  for (const u of filteredUnits) {
    const rs = rwkvScores?.get(u.id);
    const reviews = rs?.reviews ?? u.evidence.filter((id) => state.evidence[id]?.source === "probe").length;
    const pImm = rs?.p_imm ?? (u.memory ? store.scheduler.recall(u.memory, now) : 0);
    const fsrsDue = typeof u.memory?.due === "number" ? u.memory.due : null;
    const nextIn = rs ? rs.next_in_ms : fsrsDue !== null ? fsrsDue - now : null;
    const isDue = reviews === 0 || (nextIn !== null ? nextIn <= 0 : pImm < 0.85);
    if (isDue) dueCount++;
    if (reviews === 0) newCount++;
    else if (reviews >= 2 && pImm >= 0.85) solidCount++;
    else learningCount++;
  }

  const memory = store.getAgentMemory("learner");
  const activeGoals = Object.values(state.goals)
    .filter((g) => g.active)
    .slice(0, 8)
    .map((g) => ({ id: g.id, text: g.text, topic: g.topic, due: g.due }));

  const preferences = Object.entries(state.preferences)
    .slice(0, 12)
    .map(([key, pref]) => ({ key, value: pref.value, lasting: pref.lasting }));

  const recentAttempts = store
    .listRecentAttempts(sinceMs, activityLimit * 2)
    .filter((a) => {
      if (!topicFilter) return true;
      const u = state.units[a.unit_id];
      return Boolean(
        (u?.topic ?? "").toLowerCase().includes(topicFilter) ||
          (u?.text ?? "").toLowerCase().includes(topicFilter) ||
          a.prompt.toLowerCase().includes(topicFilter),
      );
    })
    .slice(0, activityLimit)
    .map((a) => ({
      ref: `attempt:${a.attempt_id}`,
      attempt_id: a.attempt_id,
      unit_id: a.unit_id,
      unit_text: (state.units[a.unit_id]?.text ?? a.prompt).slice(0, 140),
      depth: a.depth,
      status: a.status,
      grade: a.grade,
      post_turns_count: a.post_turns?.length ?? 0,
      updated_at: a.updated_at,
    }));

  const recentExplorations = store
    .listExplorations(false)
    .filter((e) => e.updated_at >= sinceMs && (!topicFilter || e.title.toLowerCase().includes(topicFilter)))
    .slice(0, activityLimit)
    .map((e) => ({
      ref: `exploration:${e.id}`,
      exploration_id: e.id,
      title: e.title,
      turns_count: e.total_turns ?? e.turns.length,
      updated_at: e.updated_at,
    }));

  return {
    ok: true,
    as_of: asOf(store),
    truncated: false,
    data: {
      learner_memory: memory?.content ? clampText(memory.content, 2000).text : "",
      memory_updated_by: memory?.updated_by ?? null,
      goals: activeGoals,
      preferences,
      active_habits: habits.slice(0, 12).map((h) => ({ unit_id: h.id, text: h.text, topic: h.topic })),
      counts: {
        total_units: filteredUnits.length,
        due: dueCount,
        solid: solidCount,
        learning: learningCount,
        new: newCount,
        ...(topicFilter ? { filtered_by_topic: topicFilter } : {}),
      },
      recent_attempts: recentAttempts,
      recent_explorations: recentExplorations,
    },
  };
}
