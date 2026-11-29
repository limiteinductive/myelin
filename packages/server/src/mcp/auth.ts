// Bearer authentication & origin/host validation for internal loopback MCP and external /mcp.
import type { AgentPrincipal, SessionBinding, TurnLease } from "../agent/contracts.js";
import { createExternalTurnLease, type AgentSessionManager } from "../agent/context.js";
import type { Registry } from "../registry.js";

export interface McpAuthContext {
  principal: AgentPrincipal;
  lease: TurnLease;
  binding?: SessionBinding | undefined;
}

export type McpAuthenticator = (bearerToken: string, signal?: AbortSignal) => McpAuthContext | null;

/** Extracts a bearer token from an Authorization header. Never accepts browser cookies. */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const m = /^\s*Bearer\s+([^\s]+)\s*$/i.exec(authHeader);
  return m?.[1] ?? null;
}

/**
 * Validates Origin/Host headers on HTTP MCP endpoints to prevent DNS rebinding and
 * cross-origin browser requests from invoking local MCP servers.
 */
export function isAllowedMcpOrigin(origin: string | null | undefined): boolean {
  if (!origin) return true; // Non-browser MCP clients omit Origin
  try {
    const u = new URL(origin);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function isLoopbackHostHeader(host: string | null | undefined): boolean {
  if (!host) return true;
  const clean = host.trim().toLowerCase();
  return (
    clean === "127.0.0.1" ||
    clean.startsWith("127.0.0.1:") ||
    clean === "localhost" ||
    clean.startsWith("localhost:") ||
    clean === "[::1]" ||
    clean.startsWith("[::1]:")
  );
}

/** Authenticates internal loopback ACP sessions via per-session random capability tokens. */
export function createInternalMcpAuthenticator(sessions: AgentSessionManager): McpAuthenticator {
  return (token: string, signal?: AbortSignal): McpAuthContext | null => {
    const binding = sessions.resolveToken(token);
    if (!binding) return null;
    const activeLease = sessions.getActiveLease(binding.bindingId);
    const lease = activeLease ?? createExternalTurnLease(binding.principal, Date.now(), signal);
    return {
      principal: binding.principal,
      lease,
      binding,
    };
  };
}

/**
 * Authenticates external HTTP `/mcp` clients (Claude Code, Codex, T3 Code, `myelin mcp`)
 * exclusively via dedicated hashed agent bearer tokens in `Registry` (never browser cookies).
 */
export function createExternalMcpAuthenticator(registry: Registry): McpAuthenticator {
  return (token: string, signal?: AbortSignal): McpAuthContext | null => {
    const auth = registry.authenticateAgentToken(token);
    if (!auth) return null;
    const principal: AgentPrincipal = {
      userId: auth.user.id,
      clientId: auth.record.id,
      profile: "external_agent",
      grants: auth.record.grants,
    };
    return {
      principal,
      lease: createExternalTurnLease(principal, Date.now(), signal),
    };
  };
}
