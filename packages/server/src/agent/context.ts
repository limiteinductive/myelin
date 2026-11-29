// Per-session immutable capability bindings and per-turn execution leases.
// Guarantees strict tenant isolation: tool callers never supply userId.
import { randomBytes } from "node:crypto";
import { uuidv7 } from "@myelin/core";
import type { AttemptState, ExerciseV2 } from "../learning/exercise-contract.js";
import {
  emptyStagedTurnPlan,
  type AgentPrincipal,
  type AgentProfile,
  type AgentTurnMode,
  type SessionBinding,
  type SessionResource,
  type TurnLease,
} from "./contracts.js";

export const DEFAULT_BINDING_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_READ_CALLS = 3;
export const DEFAULT_MAX_WRITE_CALLS = 6;
export const DEFAULT_MAX_OUTPUT_BYTES = 12 * 1024;
export const DEFAULT_TURN_DEADLINE_MS = 60_000;

export interface LeaseBudgetOptions {
  turnId?: string | undefined;
  expectedRevision?: number | undefined;
  mode: AgentTurnMode;
  deadlineMs?: number | undefined;
  maxReadCalls?: number | undefined;
  maxWriteCalls?: number | undefined;
  maxOutputBytes?: number | undefined;
  learnerText?: string | undefined;
  exercise?: ExerciseV2 | undefined;
  attemptState?: AttemptState | undefined;
  latencyMs?: number | null | undefined;
  clientHints?: number | undefined;
  signal?: AbortSignal | undefined;
}

export class AgentSessionManager {
  private readonly bindingsByToken = new Map<string, SessionBinding>();
  private readonly bindingsByLogicalKey = new Map<string, SessionBinding>();
  private readonly leasesByBindingId = new Map<string, TurnLease>();
  private generationCounter = 1;

  /**
   * Issues or reuses an immutable per-session capability binding for `logicalSessionKey`.
   * Rotates to a fresh generation if principal/profile/resource changes or the previous binding expired.
   */
  getOrCreateBinding(args: {
    logicalSessionKey: string;
    principal: AgentPrincipal;
    resource: SessionResource;
    ttlMs?: number;
    now?: number;
  }): SessionBinding {
    const now = args.now ?? Date.now();
    const existing = this.bindingsByLogicalKey.get(args.logicalSessionKey);
    if (
      existing &&
      existing.expiresAt > now + 30_000 &&
      existing.principal.userId === args.principal.userId &&
      existing.principal.profile === args.principal.profile &&
      existing.resource.kind === args.resource.kind &&
      existing.resource.id === args.resource.id
    ) {
      return existing;
    }
    if (existing) this.revokeBinding(existing.bindingId);

    const token = randomBytes(32).toString("base64url");
    const binding: SessionBinding = {
      bindingId: `bnd_${uuidv7(now)}`,
      token,
      principal: { ...args.principal, grants: [...args.principal.grants] },
      logicalSessionKey: args.logicalSessionKey,
      resource: { ...args.resource },
      generation: this.generationCounter++,
      createdAt: now,
      expiresAt: now + (args.ttlMs ?? DEFAULT_BINDING_TTL_MS),
    };
    this.bindingsByToken.set(token, binding);
    this.bindingsByLogicalKey.set(args.logicalSessionKey, binding);
    return binding;
  }

  /** Resolves a bearer token into its active binding (returns null if unknown, revoked, or expired). */
  resolveToken(token: string, now = Date.now()): SessionBinding | null {
    const b = this.bindingsByToken.get(token);
    if (!b) return null;
    if (b.expiresAt <= now) {
      this.revokeBinding(b.bindingId);
      return null;
    }
    return b;
  }

  /** Opens a turn-local lease attached to `bindingId`, enforcing per-turn read/write/byte budgets. */
  beginTurnLease(bindingId: string, opts: LeaseBudgetOptions, now = Date.now()): TurnLease {
    const lease: TurnLease = {
      turnId: opts.turnId || `trn_${uuidv7(now)}`,
      bindingId,
      expectedRevision: opts.expectedRevision ?? 0,
      mode: opts.mode,
      deadline: now + (opts.deadlineMs ?? DEFAULT_TURN_DEADLINE_MS),
      remainingReadCalls: opts.maxReadCalls ?? DEFAULT_MAX_READ_CALLS,
      remainingWriteCalls: opts.maxWriteCalls ?? DEFAULT_MAX_WRITE_CALLS,
      remainingOutputBytes: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      learnerText: opts.learnerText,
      exercise: opts.exercise,
      attemptState: opts.attemptState,
      latencyMs: opts.latencyMs,
      clientHints: opts.clientHints,
      stagedPlan: emptyStagedTurnPlan(),
      signal: opts.signal,
    };
    this.leasesByBindingId.set(bindingId, lease);
    return lease;
  }

  getActiveLease(bindingId: string): TurnLease | null {
    return this.leasesByBindingId.get(bindingId) ?? null;
  }

  endTurnLease(bindingId: string, turnId?: string): void {
    const cur = this.leasesByBindingId.get(bindingId);
    if (!cur) return;
    if (turnId && cur.turnId !== turnId) return;
    this.leasesByBindingId.delete(bindingId);
  }

  revokeBinding(bindingId: string): void {
    this.leasesByBindingId.delete(bindingId);
    for (const [tok, b] of this.bindingsByToken) {
      if (b.bindingId === bindingId) {
        this.bindingsByToken.delete(tok);
        if (this.bindingsByLogicalKey.get(b.logicalSessionKey)?.bindingId === bindingId) {
          this.bindingsByLogicalKey.delete(b.logicalSessionKey);
        }
        break;
      }
    }
  }

  revokeSessionKey(logicalSessionKey: string): void {
    const b = this.bindingsByLogicalKey.get(logicalSessionKey);
    if (b) this.revokeBinding(b.bindingId);
  }

  revokeUser(userId: string): void {
    const toRevoke: string[] = [];
    for (const b of this.bindingsByToken.values()) {
      if (b.principal.userId === userId) toRevoke.push(b.bindingId);
    }
    for (const id of toRevoke) this.revokeBinding(id);
  }

  clear(): void {
    this.bindingsByToken.clear();
    this.bindingsByLogicalKey.clear();
    this.leasesByBindingId.clear();
  }
}

/** Creates an ad-hoc ephemeral lease for stateless external requests (where there is no long-lived turn). */
export function createExternalTurnLease(
  principal: AgentPrincipal,
  now = Date.now(),
  signal?: AbortSignal,
): TurnLease {
  return {
    turnId: `ext_${uuidv7(now)}`,
    bindingId: `ext_bnd_${principal.clientId}`,
    expectedRevision: 0,
    mode: "EXTERNAL",
    deadline: now + DEFAULT_TURN_DEADLINE_MS,
    remainingReadCalls: 12,
    remainingWriteCalls: 6,
    remainingOutputBytes: 32 * 1024,
    stagedPlan: emptyStagedTurnPlan(),
    signal,
  };
}

export function defaultGrantsForProfile(profile: AgentProfile): string[] {
  switch (profile) {
    case "read":
      return ["read:memory", "read:graph", "read:thread", "read:snapshot"];
    case "drill_coach":
      return [
        "read:memory",
        "read:graph",
        "read:thread",
        "read:snapshot",
        "drill:assess",
        "drill:adjust",
        "graph:link",
        "habit:note",
      ];
    case "explore_coach":
      return [
        "read:memory",
        "read:graph",
        "read:thread",
        "read:snapshot",
        "unit:upsert",
        "graph:link",
        "habit:note",
      ];
    case "external_agent":
      return ["read:memory", "read:graph", "read:thread", "read:snapshot"];
  }
}
