// Canonical transport-independent tool registry for MyelinMcp & OpenRouter tool loops.
// Compiles one authoritative schema/description/handler table so internal ACP, OpenRouter,
// and external MCP clients all share identical contracts, authorization, and budgets.
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { RwkvInstantEngine } from "../rwkv.js";
import type { EventStore } from "../store.js";
import type { Stores } from "../stores.js";
import {
  ACTION_TOOL_JSON_SCHEMAS,
  AdjustRepInputSchema,
  GetLearningSnapshotInputSchema,
  GetUnitGraphInputSchema,
  LinkPrerequisiteInputSchema,
  NoteHabitInputSchema,
  READ_TOOL_JSON_SCHEMAS,
  ReadThreadInputSchema,
  RecordTurnAssessmentInputSchema,
  SearchMemoryInputSchema,
  TOOL_STATUS_LABELS,
  UpsertUnitInputSchema,
  type AgentPrincipal,
  type AgentProfile,
  type ToolResult,
  type TurnLease,
} from "./contracts.js";
import {
  handleAdjustRep,
  handleLinkPrerequisite,
  handleNoteHabit,
  handleRecordTurnAssessment,
  handleUpsertUnit,
} from "./actions.js";
import {
  handleGetLearningSnapshot,
  handleGetUnitGraph,
  handleReadThread,
  handleSearchMemory,
} from "./reads.js";

export interface ToolDispatchContext {
  principal: AgentPrincipal;
  lease: TurnLease;
  store: EventStore;
  rwkv?: RwkvInstantEngine | null | undefined;
}

export interface RegisteredTool<TInput = unknown> {
  name: string;
  description: string;
  profiles: readonly AgentProfile[];
  requiredGrant: string;
  isWrite: boolean;
  statusLabel: string;
  inputSchema: Record<string, unknown>;
  schema: z.ZodType<TInput>;
  handler: (ctx: ToolDispatchContext, input: TInput) => ToolResult | Promise<ToolResult>;
}

export interface OpenRouterToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const ALL_PROFILES: readonly AgentProfile[] = ["read", "drill_coach", "explore_coach", "external_agent"];

export class MyelinToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(
    private readonly stores: Stores,
    private readonly rwkv?: RwkvInstantEngine | null,
  ) {
    this.registerReadTools();
    this.registerActionTools();
  }

  private registerActionTools(): void {
    this.register({
      name: "record_turn_assessment",
      description:
        "Stage the structured grading & assistance assessment for this active practice turn (CLARIFY, CHECK, HINT, or REVEAL). Required once per practice turn before or alongside your Markdown response.",
      profiles: ["drill_coach"],
      requiredGrant: "drill:assess",
      isWrite: true,
      statusLabel: TOOL_STATUS_LABELS.record_turn_assessment!,
      inputSchema: ACTION_TOOL_JSON_SCHEMAS.record_turn_assessment,
      schema: RecordTurnAssessmentInputSchema,
      handler: (ctx, input) => handleRecordTurnAssessment(ctx, input),
    });

    this.register({
      name: "adjust_rep",
      description:
        "Stage a typed self-healing adjustment when the learner identifies a flawed prompt, awkward unit wording, or unfair post-rep grade.",
      profiles: ["drill_coach"],
      requiredGrant: "drill:adjust",
      isWrite: true,
      statusLabel: TOOL_STATUS_LABELS.adjust_rep!,
      inputSchema: ACTION_TOOL_JSON_SCHEMAS.adjust_rep,
      schema: AdjustRepInputSchema,
      handler: (ctx, input) => handleAdjustRep(ctx, input),
    });

    this.register({
      name: "upsert_unit",
      description:
        "Stage a candidate atomic knowledge unit discovered during exploration (defaults to candidate consolidation).",
      profiles: ["explore_coach", "external_agent"],
      requiredGrant: "unit:upsert",
      isWrite: true,
      statusLabel: TOOL_STATUS_LABELS.upsert_unit!,
      inputSchema: ACTION_TOOL_JSON_SCHEMAS.upsert_unit,
      schema: UpsertUnitInputSchema,
      handler: (ctx, input) => handleUpsertUnit(ctx, input),
    });

    this.register({
      name: "link_prerequisite",
      description:
        "Stage a validated prerequisite edge (unit_id rests_on prerequisite_id) after verifying both active units and transitive cycle safety.",
      profiles: ["drill_coach", "explore_coach", "external_agent"],
      requiredGrant: "graph:link",
      isWrite: true,
      statusLabel: TOOL_STATUS_LABELS.link_prerequisite!,
      inputSchema: ACTION_TOOL_JSON_SCHEMAS.link_prerequisite,
      schema: LinkPrerequisiteInputSchema,
      handler: (ctx, input) => handleLinkPrerequisite(ctx, input),
    });

    this.register({
      name: "note_habit",
      description:
        "Stage an observation of an active observe-only thinking move (habit) proven by a verbatim quote from the learner's latest message.",
      profiles: ["drill_coach", "explore_coach", "external_agent"],
      requiredGrant: "habit:note",
      isWrite: true,
      statusLabel: TOOL_STATUS_LABELS.note_habit!,
      inputSchema: ACTION_TOOL_JSON_SCHEMAS.note_habit,
      schema: NoteHabitInputSchema,
      handler: (ctx, input) => handleNoteHabit(ctx, input),
    });
  }

  private registerReadTools(): void {
    this.register({
      name: "search_memory",
      description:
        "Search the learner's private Myelin history (units, practice attempts, post-rep follow-ups, explorations, briefings, learner memory, pages) by literal keywords. Use when you need prior context not already in the prompt.",
      profiles: ALL_PROFILES,
      requiredGrant: "read:memory",
      isWrite: false,
      statusLabel: TOOL_STATUS_LABELS.search_memory!,
      inputSchema: READ_TOOL_JSON_SCHEMAS.search_memory,
      schema: SearchMemoryInputSchema,
      handler: (ctx, input) => handleSearchMemory(ctx.store, input),
    });

    this.register({
      name: "get_unit_graph",
      description:
        "Inspect the explicit prerequisite/dependent concept graph around a unit ID, including current recall state and up to 3 recent probe evidence items per node.",
      profiles: ALL_PROFILES,
      requiredGrant: "read:graph",
      isWrite: false,
      statusLabel: TOOL_STATUS_LABELS.get_unit_graph!,
      inputSchema: READ_TOOL_JSON_SCHEMAS.get_unit_graph,
      schema: GetUnitGraphInputSchema,
      handler: (ctx, input) => handleGetUnitGraph(ctx.store, input, ctx.rwkv),
    });

    this.register({
      name: "read_thread",
      description:
        "Read an authoritative paginated slice of a past attempt (including post-rep discussion), exploration, briefing, code page, or message stream. Use source IDs returned by search_memory or situational context.",
      profiles: ALL_PROFILES,
      requiredGrant: "read:thread",
      isWrite: false,
      statusLabel: TOOL_STATUS_LABELS.read_thread!,
      inputSchema: READ_TOOL_JSON_SCHEMAS.read_thread,
      schema: ReadThreadInputSchema,
      handler: (ctx, input) => handleReadThread(ctx.store, input),
    });

    this.register({
      name: "get_learning_snapshot",
      description:
        "Get the learner's current profile (learner.md), active goals, preferences, thinking moves, mastery/due counts, and recent activity without needing a search keyword.",
      profiles: ALL_PROFILES,
      requiredGrant: "read:snapshot",
      isWrite: false,
      statusLabel: TOOL_STATUS_LABELS.get_learning_snapshot!,
      inputSchema: READ_TOOL_JSON_SCHEMAS.get_learning_snapshot,
      schema: GetLearningSnapshotInputSchema,
      handler: (ctx, input) => handleGetLearningSnapshot(ctx.store, input, ctx.rwkv),
    });
  }

  register<TInput>(tool: RegisteredTool<TInput>): void {
    this.tools.set(tool.name, tool as RegisteredTool);
  }

  getTool(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  statusLabelFor(name: string): string {
    return this.tools.get(name)?.statusLabel ?? TOOL_STATUS_LABELS[name] ?? "Checking learning notes…";
  }

  /**
   * Lists tools visible to a principal's profile & grants.
   * Note: for internal `drill_coach`, keep the advertised set stable across CLARIFY -> CHECK -> POST_REP
   * so ACP KV-cache prefixes never invalidate!
   */
  listToolsForPrincipal(principal: Pick<AgentPrincipal, "profile" | "grants">): RegisteredTool[] {
    const grantSet = new Set(principal.grants);
    const out: RegisteredTool[] = [];
    for (const tool of this.tools.values()) {
      if (!tool.profiles.includes(principal.profile)) continue;
      if (grantSet.size > 0 && !grantSet.has(tool.requiredGrant) && !grantSet.has("*")) continue;
      out.push(tool);
    }
    return out;
  }

  mcpToolsForPrincipal(principal: Pick<AgentPrincipal, "profile" | "grants">): McpToolSpec[] {
    return this.listToolsForPrincipal(principal).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  openRouterToolsForPrincipal(principal: Pick<AgentPrincipal, "profile" | "grants">): OpenRouterToolSpec[] {
    return this.listToolsForPrincipal(principal).map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  /** Stable hash of the advertised tool surface for ACP cache compatibility fingerprinting. */
  toolSchemaHash(principal: Pick<AgentPrincipal, "profile" | "grants">): string {
    const specs = this.mcpToolsForPrincipal(principal);
    return createHash("sha256").update(JSON.stringify(specs)).digest("hex").slice(0, 16);
  }

  async dispatch(args: {
    name: string;
    rawInput: unknown;
    principal: AgentPrincipal;
    lease: TurnLease;
  }): Promise<ToolResult> {
    const store = this.stores.get(args.principal.userId);
    const asOf = () => ({ event_seq: store.head, change_seq: store.latestLearningChangeSeq() });

    if (args.lease.signal?.aborted) {
      return { ok: false, as_of: asOf(), error: { code: "ABORTED", message: "Turn was aborted." } };
    }
    if (Date.now() > args.lease.deadline) {
      return { ok: false, as_of: asOf(), error: { code: "BUDGET_EXCEEDED", message: "Turn deadline exceeded." } };
    }

    const tool = this.tools.get(args.name);
    if (!tool) {
      return { ok: false, as_of: asOf(), error: { code: "NOT_FOUND", message: `Unknown tool: ${args.name}` } };
    }
    if (!tool.profiles.includes(args.principal.profile)) {
      return {
        ok: false,
        as_of: asOf(),
        error: { code: "FORBIDDEN", message: `Tool ${tool.name} is not enabled for profile ${args.principal.profile}` },
      };
    }
    const grants = new Set(args.principal.grants);
    if (grants.size > 0 && !grants.has(tool.requiredGrant) && !grants.has("*")) {
      return {
        ok: false,
        as_of: asOf(),
        error: { code: "FORBIDDEN", message: `Missing grant ${tool.requiredGrant} for tool ${tool.name}` },
      };
    }

    // Enforce hard per-turn call budgets before executing.
    if (tool.isWrite) {
      if (args.lease.remainingWriteCalls <= 0) {
        return {
          ok: false,
          as_of: asOf(),
          error: { code: "BUDGET_EXCEEDED", message: "Per-turn write call budget exceeded." },
        };
      }
      args.lease.remainingWriteCalls--;
    } else {
      if (args.lease.remainingReadCalls <= 0) {
        return {
          ok: false,
          as_of: asOf(),
          error: { code: "BUDGET_EXCEEDED", message: "Per-turn read tool call budget exceeded (max 3)." },
        };
      }
      args.lease.remainingReadCalls--;
    }

    const parsed = tool.schema.safeParse(args.rawInput ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        as_of: asOf(),
        error: {
          code: "BAD_INPUT",
          message: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
        },
      };
    }

    try {
      const result = await tool.handler(
        {
          principal: args.principal,
          lease: args.lease,
          store,
          rwkv: this.rwkv,
        },
        parsed.data,
      );

      // Enforce per-turn serialized byte budget (≤12 KiB internal) cleanly.
      const serialized = JSON.stringify(result);
      const byteLen = Buffer.byteLength(serialized, "utf8");
      if (byteLen > args.lease.remainingOutputBytes && args.lease.remainingOutputBytes <= 0) {
        return {
          ok: false,
          as_of: asOf(),
          error: { code: "BUDGET_EXCEEDED", message: "Per-turn tool output byte budget exceeded." },
        };
      }
      args.lease.remainingOutputBytes = Math.max(0, args.lease.remainingOutputBytes - byteLen);
      return result;
    } catch (err) {
      return {
        ok: false,
        as_of: asOf(),
        error: {
          code: "INTERNAL",
          message: err instanceof Error ? err.message : "Tool execution failed.",
        },
      };
    }
  }
}
