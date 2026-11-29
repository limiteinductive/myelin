// Canonical schemas, DTOs, capability profiles, and errors shared across
// Myelin's internal ACP coach, OpenRouter tool loop, and external MCP clients.
import { z } from "zod";
import { ALL_MEMORY_DOC_KINDS, type MemoryDocKind } from "../learning/memory-index.js";

export type AgentProfile = "read" | "drill_coach" | "explore_coach" | "external_agent";

export type AgentTurnMode =
  | "CLARIFY"
  | "CHECK"
  | "HINT"
  | "REVEAL"
  | "POST_REP"
  | "EXPLORE"
  | "EXTERNAL";

export type ToolErrorCode =
  | "BAD_INPUT"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "BUDGET_EXCEEDED"
  | "INDEX_UNAVAILABLE"
  | "STALE_REVISION"
  | "ABORTED"
  | "INTERNAL";

export interface AgentPrincipal {
  userId: string;
  clientId: string;
  profile: AgentProfile;
  grants: string[];
}

export interface SessionResource {
  kind: "attempt" | "exploration" | "briefing" | "global";
  id: string;
}

export interface SessionBinding {
  bindingId: string;
  token: string;
  principal: AgentPrincipal;
  logicalSessionKey: string;
  resource: SessionResource;
  generation: number;
  createdAt: number;
  expiresAt: number;
}

export interface TurnLease {
  turnId: string;
  bindingId: string;
  expectedRevision: number;
  mode: AgentTurnMode;
  deadline: number;
  remainingReadCalls: number;
  remainingWriteCalls: number;
  remainingOutputBytes: number;
  signal?: AbortSignal | undefined;
}

export interface ToolResult<T = unknown> {
  ok: boolean;
  as_of: { event_seq: number; change_seq: number };
  data?: T | undefined;
  truncated?: boolean | undefined;
  error?: { code: ToolErrorCode; message: string } | undefined;
}

// --- Canonical 4 Read Tool Zod Schemas (strict, additionalProperties: false) ---

const MemoryKindEnum = z.enum(ALL_MEMORY_DOC_KINDS as [MemoryDocKind, ...MemoryDocKind[]]);

export const SearchMemoryInputSchema = z
  .object({
    query: z.string().trim().min(1).max(300),
    kinds: z.array(MemoryKindEnum).min(1).max(7).optional(),
    unit_id: z.string().trim().min(1).max(128).optional(),
    since_ms: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(12).optional(),
    cursor: z.string().max(256).optional(),
  })
  .strict();
export type SearchMemoryInput = z.infer<typeof SearchMemoryInputSchema>;

export const GetUnitGraphInputSchema = z
  .object({
    unit_id: z.string().trim().min(1).max(128),
    direction: z.enum(["prerequisites", "dependents", "both"]).optional(),
    radius: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    max_nodes: z.number().int().min(1).max(30).optional(),
  })
  .strict();
export type GetUnitGraphInput = z.infer<typeof GetUnitGraphInputSchema>;

export const ReadThreadInputSchema = z
  .object({
    thread: z
      .object({
        kind: z.enum(["attempt", "exploration", "briefing", "page", "messages"]),
        id: z.string().trim().min(1).max(128).optional(),
      })
      .strict(),
    around_part: z.number().int().nonnegative().optional(),
    cursor: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(12).optional(),
  })
  .strict();
export type ReadThreadInput = z.infer<typeof ReadThreadInputSchema>;

export const GetLearningSnapshotInputSchema = z
  .object({
    topic: z.string().trim().min(1).max(120).optional(),
    since_ms: z.number().int().nonnegative().optional(),
    activity_limit: z.number().int().min(1).max(10).optional(),
  })
  .strict();
export type GetLearningSnapshotInput = z.infer<typeof GetLearningSnapshotInputSchema>;

// Strict JSON Schemas (additionalProperties: false) shared verbatim by MCP & OpenRouter.
export const READ_TOOL_JSON_SCHEMAS = {
  search_memory: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string", minLength: 1, maxLength: 300, description: "Literal search terms (not raw FTS syntax)." },
      kinds: {
        type: "array",
        items: { type: "string", enum: [...ALL_MEMORY_DOC_KINDS] },
        minItems: 1,
        maxItems: 7,
        description: "Optional filter by document kind.",
      },
      unit_id: { type: "string", minLength: 1, maxLength: 128, description: "Optional filter to memories tied to one unit ID." },
      since_ms: { type: "integer", minimum: 0, description: "Optional Unix epoch ms lower bound." },
      limit: { type: "integer", minimum: 1, maximum: 12, description: "Max hits to return (default 6, max 12)." },
      cursor: { type: "string", maxLength: 256, description: "Pagination cursor from a previous call." },
    },
  },
  get_unit_graph: {
    type: "object",
    additionalProperties: false,
    required: ["unit_id"],
    properties: {
      unit_id: { type: "string", minLength: 1, maxLength: 128, description: "Target unit ID (merged IDs auto-resolve)." },
      direction: {
        type: "string",
        enum: ["prerequisites", "dependents", "both"],
        description: "Traversal direction along rests_on edges (default 'both').",
      },
      radius: {
        type: "integer",
        enum: [0, 1, 2],
        description: "Graph hop radius from target unit (default 1, max 2).",
      },
      max_nodes: {
        type: "integer",
        minimum: 1,
        maximum: 30,
        description: "Max nodes returned (default 16, max 30).",
      },
    },
  },
  read_thread: {
    type: "object",
    additionalProperties: false,
    required: ["thread"],
    properties: {
      thread: {
        type: "object",
        additionalProperties: false,
        required: ["kind"],
        properties: {
          kind: {
            type: "string",
            enum: ["attempt", "exploration", "briefing", "page", "messages"],
            description: "Thread kind to inspect.",
          },
          id: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Resource ID (required for attempt, exploration, briefing, page; optional for messages).",
          },
        },
      },
      around_part: { type: "integer", minimum: 0, description: "Optional 0-based turn/part index to center the slice on." },
      cursor: { type: "string", maxLength: 256, description: "Pagination cursor from a previous call." },
      limit: { type: "integer", minimum: 1, maximum: 12, description: "Max parts returned (default 6, max 12)." },
    },
  },
  get_learning_snapshot: {
    type: "object",
    additionalProperties: false,
    properties: {
      topic: { type: "string", minLength: 1, maxLength: 120, description: "Optional topic substring filter." },
      since_ms: { type: "integer", minimum: 0, description: "Optional Unix epoch ms lower bound for recent activity." },
      activity_limit: { type: "integer", minimum: 1, maximum: 10, description: "Max recent attempts/explorations (default 5, max 10)." },
    },
  },
} as const;

export const TOOL_STATUS_LABELS: Record<string, string> = {
  search_memory: "Searching past notes…",
  get_unit_graph: "Checking concept map…",
  read_thread: "Reading earlier conversation…",
  get_learning_snapshot: "Checking learning history…",
  record_turn_assessment: "Recording assessment…",
  adjust_rep: "Updating practice card…",
  upsert_unit: "Capturing concept…",
  link_prerequisite: "Linking prerequisite…",
  note_habit: "Noting thinking move…",
};
