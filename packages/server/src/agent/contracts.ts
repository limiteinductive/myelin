// Canonical schemas, DTOs, capability profiles, and errors shared across
// Myelin's internal ACP coach, OpenRouter tool loop, and external MCP clients.
import { z } from "zod";
import type { AttemptState, ExerciseV2, ServerTurnDecision } from "../learning/exercise-contract.js";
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

export interface StagedAnnotation {
  quote: string;
  note: string;
  kind: "slip" | "question" | "move";
}

export interface StagedTurnAssessment {
  closed: boolean;
  demonstrated: boolean;
  help_given: "none" | "nudge" | "step" | "solution";
  quality: "fluent" | "solid" | "hesitant" | null;
  annotations: StagedAnnotation[];
}

export interface StagedRepAdjustment {
  reworded_unit?: string | null;
  improved_prompt?: string | null;
  recommended_grade?: "again" | "hard" | "good" | "easy" | null;
  reasons: string[];
}

export interface StagedUnitCandidate {
  text: string;
  kind: string;
  topic: string | null;
  rests_on: string[];
  observe_only: boolean;
  told: boolean;
  commit_mode: "candidate" | "direct";
}

export interface StagedPrereqLink {
  unit_id: string;
  prerequisite_id: string;
}

export interface StagedHabitNote {
  habit_id: string;
  habit_text: string;
  quote: string;
  note: string | null;
}

export interface StagedTurnPlan {
  assessment?: StagedTurnAssessment | undefined;
  /** Server-owned criterion-level turn decision computed inside `record_turn_assessment`. */
  decision?: ServerTurnDecision | undefined;
  repAdjustment?: StagedRepAdjustment | undefined;
  candidateUnits: StagedUnitCandidate[];
  prereqLinks: StagedPrereqLink[];
  habitsObserved: StagedHabitNote[];
}

export function emptyStagedTurnPlan(): StagedTurnPlan {
  return {
    candidateUnits: [],
    prereqLinks: [],
    habitsObserved: [],
  };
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
  /** Exact text of the learner's latest turn for verbatim quote/annotation verification. */
  learnerText?: string | undefined;
  /** Immutable ExerciseV2 contract for the active attempt (when present). */
  exercise?: ExerciseV2 | undefined;
  /** Current durable per-criterion AttemptState prior to this turn (when present). */
  attemptState?: AttemptState | undefined;
  latencyMs?: number | null | undefined;
  clientHints?: number | undefined;
  /** Turn-local staged action plan committed atomically only after turn completion & validation. */
  stagedPlan: StagedTurnPlan;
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

// --- Canonical 5 Staged Typed Action Tool Zod Schemas (Phase 3, strict) ---

export const CriterionObservationSchema = z
  .object({
    criterion_id: z.string().trim().min(1).max(64),
    judgment: z.enum(["met", "contradicted", "open"]),
    quote: z.string().trim().min(1).max(2000).optional(),
    observation: z.string().trim().min(1).max(600).optional(),
    equivalent_proof: z.boolean().optional(),
  })
  .strict();

export const RecordTurnAssessmentInputSchema = z
  .object({
    /** Classifies the learner's latest turn even if they pressed Cmd+Enter instead of Ask / Show answer. */
    speech_act: z.enum(["attempt", "clarification_question", "give_up"]).optional(),
    /** Criterion-level observations from the learner's latest input (preferred primary format). */
    observations: z.array(CriterionObservationSchema).max(6).optional(),
    /** Set only if the served exercise prompt itself is ambiguous/defective and prevents fair grading. */
    ambiguous_request: z.string().trim().min(4).max(600).optional(),
    /** Optional legacy compatibility fields (used when no ExerciseV2 contract is attached or in CLARIFY/HINT). */
    closed: z.boolean().optional(),
    demonstrated: z.boolean().optional(),
    help_given: z.enum(["none", "nudge", "step", "solution"]).optional(),
    quality: z.enum(["fluent", "solid", "hesitant"]).nullable().optional(),
    annotations: z
      .array(
        z
          .object({
            quote: z.string().trim().min(1).max(2000),
            note: z.string().trim().min(1).max(600),
            kind: z.enum(["slip", "question", "move"]),
          })
          .strict(),
      )
      .max(2)
      .optional(),
  })
  .strict();
export type RecordTurnAssessmentInput = z.infer<typeof RecordTurnAssessmentInputSchema>;

export const AdjustRepInputSchema = z
  .object({
    kind: z.enum(["future_prompt", "unit_wording", "outcome"]),
    improved_prompt: z.string().trim().min(4).max(600).optional(),
    reworded_unit: z.string().trim().min(4).max(400).optional(),
    recommended_grade: z.enum(["again", "hard", "good", "easy"]).optional(),
    reason: z.string().trim().min(2).max(240),
  })
  .strict();
export type AdjustRepInput = z.infer<typeof AdjustRepInputSchema>;

export const UpsertUnitInputSchema = z
  .object({
    text: z.string().trim().min(6).max(400),
    kind: z.string().trim().min(1).max(40).optional(),
    topic: z.string().trim().min(1).max(80).nullable().optional(),
    rests_on: z.array(z.string().trim().min(1).max(128)).max(6).optional(),
    observe_only: z.boolean().optional(),
    told: z.boolean().optional(),
    commit_mode: z.enum(["candidate", "direct"]).optional(),
  })
  .strict();
export type UpsertUnitInput = z.infer<typeof UpsertUnitInputSchema>;

export const LinkPrerequisiteInputSchema = z
  .object({
    unit_id: z.string().trim().min(1).max(128),
    prerequisite_id: z.string().trim().min(1).max(128),
  })
  .strict();
export type LinkPrerequisiteInput = z.infer<typeof LinkPrerequisiteInputSchema>;

export const NoteHabitInputSchema = z
  .object({
    habit_id: z.string().trim().min(1).max(128),
    quote: z.string().trim().min(1).max(2000),
    note: z.string().trim().min(1).max(600).optional(),
  })
  .strict();
export type NoteHabitInput = z.infer<typeof NoteHabitInputSchema>;

export const ACTION_TOOL_JSON_SCHEMAS = {
  record_turn_assessment: {
    type: "object",
    additionalProperties: false,
    properties: {
      observations: {
        type: "array",
        maxItems: 6,
        description:
          "Per-criterion observations from the learner's latest turn (CHECK mode). The server updates durable criterion state and returns the exact next directive (confirm, ask_one, teach_then_close, or settle_unscored).",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["criterion_id", "judgment"],
          properties: {
            criterion_id: { type: "string", minLength: 1, maxLength: 64, description: "Exact criterion id from <exercise_contract>." },
            judgment: {
              type: "string",
              enum: ["met", "contradicted", "open"],
              description: "Whether the learner's latest turn satisfies, contradicts, or leaves this criterion open.",
            },
            quote: {
              type: "string",
              minLength: 1,
              maxLength: 2000,
              description: "Short verbatim excerpt (roughly 5-12 words) from the learner's latest message supporting this judgment.",
            },
            observation: {
              type: "string",
              minLength: 1,
              maxLength: 600,
              description: "Short observation from an attached sketch when evidence is visual.",
            },
            equivalent_proof: {
              type: "boolean",
              description:
                "Set true ONLY if the learner gave a mathematically valid alternative proof or counterexample that legitimately settles the public request without using the planned phrasing.",
            },
          },
        },
      },
      speech_act: {
        type: "string",
        enum: ["attempt", "clarification_question", "give_up"],
        description:
          "Classify the learner's latest turn: 'attempt' (default, substantive answer), 'clarification_question' (meta/clarifying question like 'wasn't this my first argument?' — keeps rep open with zero probe/grade penalty), or 'give_up' (explicit 'idk'/'show me' — immediately teaches and closes).",
      },
      ambiguous_request: {
        type: "string",
        minLength: 4,
        maxLength: 600,
        description: "Set ONLY when the served prompt itself is ambiguous/defective so the server can settle unscored without penalizing the learner.",
      },
      help_given: {
        type: "string",
        enum: ["none", "nudge", "step", "solution"],
        description: "Required for CLARIFY/HINT modes to classify how much help your reply gives; server-derived in CHECK mode.",
      },
      quality: {
        type: ["string", "null"],
        enum: ["fluent", "solid", "hesitant", null],
        description: "Fluency of the learner's production when all criteria are met; null otherwise.",
      },
      annotations: {
        type: "array",
        maxItems: 2,
        description: "0-2 optional inline pins with a short verbatim excerpt (roughly 5-12 words) from the learner's latest message.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["quote", "note", "kind"],
          properties: {
            quote: { type: "string", minLength: 1, maxLength: 2000 },
            note: { type: "string", minLength: 1, maxLength: 600 },
            kind: { type: "string", enum: ["slip", "question", "move"] },
          },
        },
      },
    },
  },
  adjust_rep: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "reason"],
    properties: {
      kind: {
        type: "string",
        enum: ["future_prompt", "unit_wording", "outcome"],
        description: "Which aspect of the rep to adjust based on learner feedback.",
      },
      improved_prompt: { type: "string", minLength: 4, maxLength: 600, description: "Replacement prompt for next review (when kind='future_prompt')." },
      reworded_unit: { type: "string", minLength: 4, maxLength: 400, description: "Cleaner unit wording on the map (when kind='unit_wording')." },
      recommended_grade: {
        type: "string",
        enum: ["again", "hard", "good", "easy"],
        description: "Corrected grade (when kind='outcome', POST_REP only).",
      },
      reason: { type: "string", minLength: 2, maxLength: 240, description: "Short reason for the adjustment." },
    },
  },
  upsert_unit: {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: {
      text: { type: "string", minLength: 6, maxLength: 400, description: "Atomic, testable knowledge unit statement." },
      kind: { type: "string", minLength: 1, maxLength: 40, description: "Unit kind (e.g. 'move', 'fact', 'definition', 'result')." },
      topic: { type: ["string", "null"], minLength: 1, maxLength: 80 },
      rests_on: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 }, maxItems: 6 },
      observe_only: { type: "boolean", description: "True only for a thinking move / habit." },
      told: { type: "boolean" },
      commit_mode: {
        type: "string",
        enum: ["candidate", "direct"],
        description: "Defaults to 'candidate' (staged for settle/consolidation).",
      },
    },
  },
  link_prerequisite: {
    type: "object",
    additionalProperties: false,
    required: ["unit_id", "prerequisite_id"],
    properties: {
      unit_id: { type: "string", minLength: 1, maxLength: 128, description: "Dependent unit ID." },
      prerequisite_id: { type: "string", minLength: 1, maxLength: 128, description: "Prerequisite unit ID it rests on." },
    },
  },
  note_habit: {
    type: "object",
    additionalProperties: false,
    required: ["habit_id", "quote"],
    properties: {
      habit_id: { type: "string", minLength: 1, maxLength: 128, description: "Exact ID of an active observe-only thinking move." },
      quote: { type: "string", minLength: 1, maxLength: 240, description: "Verbatim substring from the learner's latest turn proving the move." },
      note: { type: "string", minLength: 1, maxLength: 220 },
    },
  },
} as const;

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
