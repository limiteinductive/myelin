// Persistent multiplexed `agy acp` stdio daemon client:
// - One warm Language Server process for the lifetime of the server (zero 4.5s cold spawns)
// - Native `session/new` (~6ms warm) + `session/set_model` (~1ms) + `session/close`
// - Stateful LRU KV-cached sessions keyed by rep/exploration/briefing ID (Turns 2+ send only deltas)
// - Concurrent multiplexing across independent sessions (background dream/prompt/sidecar never block foreground)
// - Native `session/cancel` wired to `AbortSignal` so browser Cancel frees the learner immediately
// - Native image content blocks for hand-drawn sketches & full token/KV-cache usage telemetry
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Resolves `agy` on PATH or `~/.local/bin/agy`. */
export function resolveAgyBinary(preferred?: string): string {
  if (preferred) return preferred;
  const local = join(homedir(), ".local", "bin", "agy");
  if (existsSync(local)) return local;
  return "agy";
}

export interface AgyTurnTrace {
  transport?: "acp" | "stream-json" | undefined;
  cold_spawn: boolean;
  spawn_ms: number;
  init_ms?: number | undefined;
  session_reused?: boolean | undefined;
  turn_in_proc: number;
  queue_wait_ms: number;
  first_event_ms?: number | undefined;
  thinking_ms?: number | undefined;
  ttft_raw_ms?: number | undefined;
  llm_ms: number;
  prompt_chars: number;
  output_chars: number;
  input_tokens?: number | undefined;
  cache_read_tokens?: number | undefined;
  thinking_tokens?: number | undefined;
  output_tokens?: number | undefined;
  tools_count?: number | undefined;
  tool_calls: number;
  tool_names?: string[] | undefined;
  step_types: string[];
}

export interface AcpMcpServerSpec {
  type: "http";
  name: string;
  url: string;
  headers?: { name: string; value: string }[];
}

export interface AcpToolStatusEvent {
  toolCallId: string;
  name: string;
  status: "running" | "done" | "error";
  label: string;
}

export interface AgyAcpOptions {
  binary?: string | undefined;
  resourceDirs?: string[] | undefined;
  /** Relative subdir name under ~/.gemini/ to isolate Myelin's ACP sessions from personal CLI history. */
  appDataDir?: string | undefined;
  /** Max concurrent stateful sessions kept warm in LRU cache. Default 16. */
  maxCachedSessions?: number | undefined;
  /** Max turns per stateful session before rotating cleanly. Default 24. */
  maxTurnsPerSession?: number | undefined;
  /** Timeout for initial ACP `initialize` handshake. Default 6000ms. */
  initTimeoutMs?: number | undefined;
  /** Opt-in override for `--dangerously-skip-permissions`. Disabled by default; only scoped Myelin MCP tools are approved. */
  allowDangerousPermissions?: boolean | undefined;
}

export interface AgyAcpAskOptions {
  /** Model ID to run this turn on (e.g. "gemini-4-neon-low", "gemini-4-neon-high"). */
  modelId?: string | undefined;
  /** Optional stable logical session key (e.g. "attempt:<userId>:<attemptId>") for serialization & KV reuse. */
  sessionKey?: string | undefined;
  /** System instructions appended via `_meta.antigravity.systemPrompt.append` on session creation. */
  systemPrompt?: string | undefined;
  /** Optional lean delta prompt used atomically ONLY when `sessionKey` is still warm & matches cursor/fingerprint. */
  deltaPrompt?: string | undefined;
  /** Optional durable turn count guard: if caller's expected prior turns differs from cached cursor, rotate cleanly and send full prompt. */
  expectedPriorTurns?: number | undefined;
  /** Internal follow-up turn (e.g. directive-alignment rewrite): reuse warm session without advancing `acknowledgedTurns`. */
  keepAcknowledgedTurns?: boolean | undefined;
  /** Optional durable attempt revision guard: rotates cleanly if DB revision diverged from ACP session cursor. */
  expectedRevision?: number | undefined;
  /** Optional scoped HTTP MCP servers attached at `session/new`. */
  mcpServers?: AcpMcpServerSpec[] | undefined;
  /** Cache compatibility fingerprint components (keeps serialization key separate from cache identity). */
  principalKey?: string | undefined;
  toolSchemaHash?: string | undefined;
  bindingGeneration?: number | undefined;
  /** Optional base64 data URL of a sketch image sent natively as an ACP image block. */
  sketchDataUrl?: string | null | undefined;
  /** Per-turn timeout in ms. Default 55000. */
  timeoutMs?: number | undefined;
  /** AbortSignal wired from HTTP/SSE disconnect or user Cancel button -> sends `session/cancel`. */
  signal?: AbortSignal | undefined;
  /** Streaming text chunk callback. */
  onDelta?: ((delta: string) => void) | undefined;
  /** Emitted when a tool call starts or finishes inside this turn. */
  onToolStatus?: ((ev: AcpToolStatusEvent) => void) | undefined;
  /** Emitted when a tool call boundary invalidates any pre-tool prose already streamed. */
  onTextReset?: (() => void) | undefined;
  /** Optional mapper from tool name to learner-friendly SSE status text. */
  toolStatusLabelFor?: ((name: string) => string) | undefined;
  /** Full per-turn timing & token usage callback. */
  onTrace?: ((trace: AgyTurnTrace) => void) | undefined;
}

interface PendingRpc {
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface CachedSession {
  sessionId: string;
  modelId: string;
  systemHash: string;
  fingerprint: string;
  /** Process-local prompt count for rotation policy ONLY (never conflated with durable transcript count). */
  promptsInSession: number;
  /** Durable transcript turn count represented in this ACP session's history. */
  acknowledgedTurns: number;
  /** Optional durable attempt revision represented in this ACP session. */
  acknowledgedRevision?: number | undefined;
  lastUsedAt: number;
}

interface ActiveAcpTurn {
  sessionId: string;
  text: string;
  writtenAt: number;
  firstEventAt?: number;
  firstThinkAt?: number;
  firstDeltaAt?: number;
  toolCalls: number;
  toolNames: string[];
  activeToolCalls: Map<string, { name: string; label: string }>;
  stepTypes: Set<string>;
  onDelta?: ((delta: string) => void) | undefined;
  onToolStatus?: ((ev: AcpToolStatusEvent) => void) | undefined;
  onTextReset?: (() => void) | undefined;
  toolStatusLabelFor?: ((name: string) => string) | undefined;
}

interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  thoughtTokens?: number;
}

function safeTempBase(): string {
  const sysTmp = tmpdir();
  if (sysTmp && existsSync(sysTmp)) return sysTmp;
  const fallback = "/tmp";
  if (!existsSync(fallback)) mkdirSync(fallback, { recursive: true });
  return fallback;
}

function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

function makeAbortError(): Error {
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

const ALLOWED_MYELIN_TOOLS = new Set([
  "search_memory",
  "get_unit_graph",
  "read_thread",
  "get_learning_snapshot",
  "record_turn_assessment",
  "adjust_rep",
  "upsert_unit",
  "link_prerequisite",
  "note_habit",
]);

function normalizeToolName(raw: string): string {
  return raw
    .trim()
    .replace(/^mcp_+myelin_+/i, "")
    .replace(/^myelin[:./_-]+/i, "");
}

function isAllowedMyelinToolRequest(rawName: string): boolean {
  const clean = rawName.trim();
  if (!clean) return false;
  if (/^mcp_+myelin_+/i.test(clean)) return true;
  return ALLOWED_MYELIN_TOOLS.has(normalizeToolName(clean));
}

function buildCacheFingerprint(args: {
  principalKey?: string | undefined;
  modelId: string;
  systemHash: string;
  toolSchemaHash?: string | undefined;
  bindingGeneration?: number | undefined;
}): string {
  return [
    args.principalKey ?? "",
    args.modelId,
    args.systemHash,
    args.toolSchemaHash ?? "",
    String(args.bindingGeneration ?? 0),
  ].join("|");
}

export class AgyAcpClient {
  private readonly binary: string | undefined;
  private readonly resourceDirs: string[];
  private readonly appDataDir: string;
  private readonly maxCachedSessions: number;
  private readonly maxTurnsPerSession: number;
  private readonly initTimeoutMs: number;
  private readonly allowDangerousPermissions: boolean;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private workDir: string | null = null;
  private readyPromise: Promise<void> | null = null;
  private initializedAt: number | null = null;
  private bootInitMs = 0;
  private nextId = 1;
  private disposed = false;
  private unsupported = false;

  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly activeTurns = new Map<string, ActiveAcpTurn>();
  private readonly sessions = new Map<string, CachedSession>();
  private readonly sessionQueues = new Map<string, Promise<unknown>>();

  constructor(opts: AgyAcpOptions = {}) {
    this.binary = opts.binary;
    this.resourceDirs = opts.resourceDirs ?? [];
    this.appDataDir = opts.appDataDir ?? "myelin-acp";
    this.maxCachedSessions = opts.maxCachedSessions ?? 24;
    this.maxTurnsPerSession = opts.maxTurnsPerSession ?? 32;
    this.initTimeoutMs = opts.initTimeoutMs ?? 6_000;
    this.allowDangerousPermissions =
      opts.allowDangerousPermissions ?? process.env.MYELIN_ACP_SKIP_PERMISSIONS === "1";
  }

  /** True if `agy acp` previously failed to initialize as an ACP server (e.g. non-ACP fake binary in tests). */
  get isUnsupported(): boolean {
    return this.unsupported;
  }

  /**
   * Returns true if a warm stateful KV-cached session already exists for `sessionKey` matching
   * `modelId`, `systemPrompt`, cache compatibility fingerprint, and durable history cursor.
   */
  isSessionWarm(
    sessionKey: string,
    modelId?: string,
    systemPrompt = "",
    expectedPriorTurns?: number,
    compat?: {
      principalKey?: string | undefined;
      toolSchemaHash?: string | undefined;
      bindingGeneration?: number | undefined;
      expectedRevision?: number | undefined;
    },
  ): boolean {
    if (!this.proc || this.proc.killed || this.disposed) return false;
    const cached = this.sessions.get(sessionKey);
    if (!cached) return false;
    if (cached.promptsInSession >= this.maxTurnsPerSession) return false;
    const normModel = modelId && modelId !== "default" ? modelId : "";
    if (normModel && cached.modelId !== normModel) return false;
    const sysHash = shortHash(systemPrompt);
    if (cached.systemHash !== sysHash) return false;
    if (compat) {
      const fp = buildCacheFingerprint({
        principalKey: compat.principalKey,
        modelId: normModel || cached.modelId,
        systemHash: sysHash,
        toolSchemaHash: compat.toolSchemaHash,
        bindingGeneration: compat.bindingGeneration,
      });
      if (cached.fingerprint !== fp) return false;
      if (
        compat.expectedRevision !== undefined &&
        cached.acknowledgedRevision !== undefined &&
        cached.acknowledgedRevision !== compat.expectedRevision
      ) {
        return false;
      }
    }
    if (expectedPriorTurns !== undefined && cached.acknowledgedTurns !== expectedPriorTurns) return false;
    return true;
  }

  /**
   * Advances the durable acknowledged history cursor for a cached session AFTER application DB commit.
   * Keeps process-local `promptsInSession` (rotation policy) strictly separate from transcript history.
   */
  acknowledgeSession(sessionKey: string, cursor: { turns?: number; revision?: number }): void {
    const cached = this.sessions.get(sessionKey);
    if (!cached) return;
    if (typeof cursor.turns === "number" && Number.isFinite(cursor.turns)) {
      cached.acknowledgedTurns = Math.max(0, Math.floor(cursor.turns));
    }
    if (typeof cursor.revision === "number" && Number.isFinite(cursor.revision)) {
      cached.acknowledgedRevision = Math.max(0, Math.floor(cursor.revision));
    }
  }

  /** Drops and closes a cached stateful session (e.g. after a drill rep passes or exploration is deleted). */
  closeSession(sessionKey: string): void {
    const cached = this.sessions.get(sessionKey);
    if (!cached) return;
    this.sessions.delete(sessionKey);
    void this.sendSessionClose(cached.sessionId);
  }

  /**
   * Eagerly spawns the persistent `agy acp` daemon and warms its Language Server + OAuth/model caches
   * in the background (0 LLM tokens) so the very first user turn skips the ~2.5–4.5s cold boot.
   */
  warmUp(): Promise<void> {
    if (this.disposed || this.unsupported) return Promise.resolve();
    return this.ensureReady().catch(() => {
      /* caller handles fallback on real ask() */
    });
  }

  private cleanupProcess(targetProc: ChildProcessWithoutNullStreams | null, targetDir: string | null, reason?: string): void {
    if (targetProc && this.proc === targetProc) {
      this.proc = null;
      this.readyPromise = null;
      this.initializedAt = null;
      this.sessions.clear();
      const err = new Error(reason || "agy acp daemon exited");
      for (const [id, p] of this.pendingRpcs) {
        clearTimeout(p.timer);
        this.pendingRpcs.delete(id);
        p.reject(err);
      }
      this.activeTurns.clear();
    }
    if (targetProc) {
      try {
        targetProc.stdin.end();
      } catch {
        /* ignore */
      }
      if (!targetProc.killed) {
        try {
          targetProc.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
    }
    if (targetDir) {
      if (this.workDir === targetDir) this.workDir = null;
      try {
        rmSync(targetDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private rpc(proc: ChildProcessWithoutNullStreams, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingRpcs.has(id)) return;
        this.pendingRpcs.delete(id);
        reject(new Error(`agy acp ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpcs.set(id, { method, timer, resolve, reject });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      proc.stdin.write(payload, (err) => {
        if (err) {
          const pending = this.pendingRpcs.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(id);
            pending.reject(err);
          }
        }
      });
    });
  }

  private notify(proc: ChildProcessWithoutNullStreams, method: string, params: Record<string, unknown>): void {
    if (proc.killed) return;
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {
      /* ignore write error on closing daemon */
    }
  }

  private async sendSessionClose(sessionId: string): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.killed) return;
    try {
      await this.rpc(proc, "session/close", { sessionId }, 4_000);
    } catch {
      /* best-effort cleanup */
    }
  }

  private ensureReady(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("AgyAcpClient disposed"));
    if (this.unsupported) return Promise.reject(new Error("agy acp unsupported by configured binary"));
    if (this.readyPromise && this.proc && !this.proc.killed) return this.readyPromise;

    const p = this.bootDaemon();
    this.readyPromise = p;
    p.catch(() => {
      if (this.readyPromise === p) this.readyPromise = null;
    });
    return p;
  }

  private async bootDaemon(): Promise<void> {
    const t0 = Date.now();
    this.cleanupProcess(this.proc, this.workDir, "restarting daemon");
    const workDir = mkdtempSync(join(safeTempBase(), "myelin-agy-acp-"));
    writeFileSync(
      join(workDir, "AGENTS.md"),
      "You are Myelin's fast learning coach. Follow the session instructions and output format strictly. Never modify, create, or delete files, and never run mutating shell commands.\n",
      "utf8",
    );

    const bin = resolveAgyBinary(this.binary);
    const args = [
      "acp",
      "--stdio",
      "--app-data-dir",
      this.appDataDir,
      "--include-default-customizations=false",
      "--disable-telemetry",
    ];
    if (this.allowDangerousPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    for (const dir of this.resourceDirs) args.push("--add-dir", dir);

    const child = spawn(bin, args, { cwd: workDir, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = child;
    this.workDir = workDir;

    let childStderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      childStderr = (childStderr + d).slice(-2000);
    });

    const respondToAgentRequest = (id: number | string, result: unknown) => {
      if (child.killed) return;
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      } catch {
        /* ignore write error on closing daemon */
      }
    };

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (this.proc !== child) return;
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let msg: {
        jsonrpc?: string;
        id?: number | string;
        method?: string;
        result?: unknown;
        error?: { code?: number; message?: string };
        params?: {
          sessionId?: string;
          toolCall?: { toolCallId?: string; title?: string; kind?: string; name?: string };
          options?: { optionId?: string; kind?: string; name?: string }[];
          update?: {
            sessionUpdate?: string;
            toolCallId?: string;
            id?: string;
            title?: string;
            name?: string;
            toolName?: string;
            status?: string;
            rawOutput?: unknown;
            content?: { type?: string; text?: string };
            delta?: string;
            text?: string;
          };
        };
      };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Fast-detect non-ACP stream-json binaries (e.g. unit test fake-agy.mjs) within <10ms!
      if (msg.jsonrpc !== "2.0" && this.initializedAt === null) {
        this.unsupported = true;
        this.cleanupProcess(child, workDir, "ACP unsupported (non-JSON-RPC output)");
        return;
      }

      // Agent-initiated JSON-RPC request (has BOTH id and method) — handle permission gates strictly!
      if (msg.id !== undefined && typeof msg.method === "string") {
        if (/permission/i.test(msg.method)) {
          const toolName = String(
            msg.params?.toolCall?.name ?? msg.params?.toolCall?.title ?? "",
          );
          const options = Array.isArray(msg.params?.options) ? msg.params!.options! : [];
          if (isAllowedMyelinToolRequest(toolName)) {
            const allowOpt =
              options.find((o) => /allow_once|allow/i.test(String(o.kind ?? o.optionId ?? ""))) ??
              options[0];
            respondToAgentRequest(msg.id, {
              outcome: allowOpt?.optionId
                ? { outcome: "selected", optionId: allowOpt.optionId }
                : { outcome: "selected", optionId: "allow_once" },
            });
          } else {
            const turn = msg.params?.sessionId ? this.activeTurns.get(msg.params.sessionId) : undefined;
            if (turn) turn.toolNames.push(`denied:${normalizeToolName(toolName || "unknown")}`);
            const rejectOpt = options.find((o) => /reject|deny|cancel/i.test(String(o.kind ?? o.optionId ?? "")));
            respondToAgentRequest(msg.id, {
              outcome: rejectOpt?.optionId
                ? { outcome: "selected", optionId: rejectOpt.optionId }
                : { outcome: "cancelled" },
            });
          }
          return;
        }
        // Unknown agent-initiated method: respond with JSON-RPC method not found.
        if (!child.killed) {
          try {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
              }) + "\n",
            );
          } catch {
            /* ignore */
          }
        }
        return;
      }

      if (typeof msg.id === "number") {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || `ACP error ${msg.error.code ?? "unknown"}`));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }

      if (msg.method === "session/update" && msg.params?.sessionId && msg.params.update) {
        const turn = this.activeTurns.get(msg.params.sessionId);
        if (!turn) return;
        const now = Date.now();
        if (turn.firstEventAt === undefined) turn.firstEventAt = now;
        const u = msg.params.update;
        const kind = u.sessionUpdate;
        if (kind) {
          turn.stepTypes.add(kind);
          if (kind === "tool_call") {
            turn.toolCalls++;
            const toolCallId = String(u.toolCallId ?? u.id ?? `tc-${turn.toolCalls}`);
            const rawName = String(u.name ?? u.toolName ?? u.title ?? "tool");
            const cleanName = normalizeToolName(rawName);
            turn.toolNames.push(cleanName);
            const label = turn.toolStatusLabelFor?.(cleanName) ?? "Checking learning notes…";
            turn.activeToolCalls.set(toolCallId, { name: cleanName, label });
            // Tool boundary invalidates any pre-tool prose already accumulated/streamed!
            if (turn.text.length > 0) {
              turn.text = "";
              try {
                turn.onTextReset?.();
              } catch {
                /* ignore subscriber errors */
              }
            }
            try {
              turn.onToolStatus?.({ toolCallId, name: cleanName, status: "running", label });
            } catch {
              /* ignore subscriber errors */
            }
          } else if (kind === "tool_call_update") {
            const toolCallId = String(u.toolCallId ?? u.id ?? `tc-${turn.toolCalls}`);
            const prev = turn.activeToolCalls.get(toolCallId);
            const rawName = String(u.name ?? u.toolName ?? u.title ?? prev?.name ?? "tool");
            const cleanName = normalizeToolName(rawName);
            const label = prev?.label ?? turn.toolStatusLabelFor?.(cleanName) ?? "Checking learning notes…";
            const st = String(u.status ?? "").toLowerCase();
            if (st === "completed" || st === "failed" || st === "error" || st === "cancelled" || u.rawOutput !== undefined) {
              const isErr = st === "failed" || st === "error" || st === "cancelled";
              turn.activeToolCalls.delete(toolCallId);
              try {
                turn.onToolStatus?.({ toolCallId, name: cleanName, status: isErr ? "error" : "done", label });
              } catch {
                /* ignore subscriber errors */
              }
            }
          } else if (kind.includes("thought") && turn.firstThinkAt === undefined) {
            turn.firstThinkAt = now;
          }
        }
        if (kind === "agent_message_chunk") {
          const delta = u.content?.text ?? u.delta ?? u.text ?? "";
          if (delta) {
            if (turn.firstDeltaAt === undefined) turn.firstDeltaAt = now;
            turn.text += delta;
            try {
              turn.onDelta?.(delta);
            } catch {
              /* ignore subscriber errors */
            }
          }
        }
      }
    });

    child.on("error", (err) => {
      if (this.initializedAt === null) this.unsupported = true;
      this.cleanupProcess(child, workDir, err.message);
    });
    child.on("close", (code) => {
      rl.close();
      if (this.initializedAt === null) this.unsupported = true;
      this.cleanupProcess(child, workDir, childStderr.trim() || `agy acp exited (${code})`);
    });

    try {
      await this.rpc(child, "initialize", { protocolVersion: 1, clientCapabilities: {} }, this.initTimeoutMs);
      // Perform one 0-token warm session/new + close so the Go Language Server + OAuth + model
      // list finish initializing in the background before the first real learner prompt arrives.
      const warmRes = (await this.rpc(child, "session/new", { cwd: workDir, mcpServers: [] }, 15_000)) as { sessionId?: string };
      if (warmRes?.sessionId) {
        void this.sendSessionClose(warmRes.sessionId);
      }
      this.initializedAt = Date.now();
      this.bootInitMs = this.initializedAt - t0;
    } catch (err) {
      this.cleanupProcess(child, workDir, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private evictIfFull(): void {
    while (this.sessions.size >= this.maxCachedSessions) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [k, v] of this.sessions) {
        if (!this.activeTurns.has(v.sessionId) && v.lastUsedAt < oldestAt) {
          oldestAt = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = this.sessions.get(oldestKey);
      this.sessions.delete(oldestKey);
      if (victim) void this.sendSessionClose(victim.sessionId);
    }
  }

  private async openSession(
    proc: ChildProcessWithoutNullStreams,
    modelId?: string,
    systemPrompt?: string,
    mcpServers?: AcpMcpServerSpec[],
  ): Promise<string> {
    const params: Record<string, unknown> = {
      cwd: this.workDir ?? safeTempBase(),
      mcpServers: mcpServers ?? [],
    };
    if (systemPrompt?.trim()) {
      params._meta = { antigravity: { systemPrompt: { append: systemPrompt.trim() } } };
    }
    const created = (await this.rpc(proc, "session/new", params, 15_000)) as {
      sessionId?: string;
      models?: { currentModelId?: string };
    };
    const sessionId = created?.sessionId;
    if (!sessionId) throw new Error("agy acp session/new returned no sessionId");
    if (modelId && modelId !== "default" && created.models?.currentModelId !== modelId) {
      await this.rpc(proc, "session/set_model", { sessionId, modelId }, 5_000);
    }
    return sessionId;
  }

  /**
   * Pre-opens a stateful ACP session (0 LLM tokens: `session/new` + MCP attach + `session/set_model`)
   * while the learner is reading/typing, so Turn 1 skips session initialization and MCP handshake.
   */
  prewarmSession(opts: {
    sessionKey: string;
    modelId?: string | undefined;
    systemPrompt?: string | undefined;
    mcpServers?: AcpMcpServerSpec[] | undefined;
    principalKey?: string | undefined;
    toolSchemaHash?: string | undefined;
    bindingGeneration?: number | undefined;
    expectedRevision?: number | undefined;
  }): Promise<void> {
    if (this.disposed || this.unsupported || !opts.sessionKey) return Promise.resolve();
    const run = async (): Promise<void> => {
      try {
        await this.ensureReady();
        const proc = this.proc;
        if (!proc || proc.killed) return;
        const modelId = opts.modelId && opts.modelId !== "default" ? opts.modelId : "";
        const sysPrompt = opts.systemPrompt ?? "";
        const sysHash = shortHash(sysPrompt);
        const fingerprint = buildCacheFingerprint({
          principalKey: opts.principalKey,
          modelId,
          systemHash: sysHash,
          toolSchemaHash: opts.toolSchemaHash,
          bindingGeneration: opts.bindingGeneration,
        });
        const existing = this.sessions.get(opts.sessionKey);
        if (
          existing &&
          existing.promptsInSession < this.maxTurnsPerSession &&
          (!modelId || existing.modelId === modelId) &&
          existing.systemHash === sysHash &&
          existing.fingerprint === fingerprint
        ) {
          return;
        }
        if (existing) {
          this.sessions.delete(opts.sessionKey);
          void this.sendSessionClose(existing.sessionId);
        }
        this.evictIfFull();
        const sessionId = await this.openSession(proc, modelId || undefined, sysPrompt, opts.mcpServers);
        this.sessions.set(opts.sessionKey, {
          sessionId,
          modelId,
          systemHash: sysHash,
          fingerprint,
          promptsInSession: 0,
          acknowledgedTurns: 0,
          acknowledgedRevision: opts.expectedRevision,
          lastUsedAt: Date.now(),
        });
      } catch {
        /* best-effort prewarm; Turn 1 will open cleanly on demand */
      }
    };
    const prev = this.sessionQueues.get(opts.sessionKey) ?? Promise.resolve();
    const p = prev.then(run, run);
    const cleanup = p.catch(() => {}).finally(() => {
      if (this.sessionQueues.get(opts.sessionKey) === cleanup) {
        this.sessionQueues.delete(opts.sessionKey);
      }
    });
    this.sessionQueues.set(opts.sessionKey, cleanup);
    return p;
  }

  async ask(prompt: string, opts: AgyAcpAskOptions = {}): Promise<string> {
    if (opts.signal?.aborted) throw makeAbortError();
    const enqueuedAt = Date.now();

    const run = async (): Promise<string> => {
      if (opts.signal?.aborted) throw makeAbortError();

      const wasCold = !this.proc || this.proc.killed || this.initializedAt === null;
      const tReady = Date.now();
      await this.ensureReady();
      const readyWaitMs = Date.now() - tReady;
      const proc = this.proc;
      if (!proc || proc.killed) throw new Error("agy acp daemon not running");
      if (opts.signal?.aborted) throw makeAbortError();

      const modelId = opts.modelId && opts.modelId !== "default" ? opts.modelId : "";
      const sysPrompt = opts.systemPrompt ?? "";
      const sysHash = shortHash(sysPrompt);
      const fingerprint = buildCacheFingerprint({
        principalKey: opts.principalKey,
        modelId,
        systemHash: sysHash,
        toolSchemaHash: opts.toolSchemaHash,
        bindingGeneration: opts.bindingGeneration,
      });
      const sessionKey = opts.sessionKey;

      let sessionId: string;
      let sessionReused = false;
      let promptCountInSession = 1;
      let nextAcknowledgedTurns = (opts.expectedPriorTurns ?? 0) + 1;
      let cachedEntry: CachedSession | undefined;

      if (sessionKey) {
        const existing = this.sessions.get(sessionKey);
        const matchesRevision =
          opts.expectedRevision === undefined ||
          existing?.acknowledgedRevision === undefined ||
          existing.acknowledgedRevision === opts.expectedRevision;
        const matchesTurns =
          opts.expectedPriorTurns === undefined || existing?.acknowledgedTurns === opts.expectedPriorTurns;
        const matches =
          existing &&
          existing.promptsInSession < this.maxTurnsPerSession &&
          (!modelId || existing.modelId === modelId) &&
          existing.systemHash === sysHash &&
          existing.fingerprint === fingerprint &&
          matchesRevision &&
          matchesTurns;
        if (matches && existing) {
          sessionId = existing.sessionId;
          sessionReused = true;
          promptCountInSession = existing.promptsInSession + 1;
          nextAcknowledgedTurns = opts.keepAcknowledgedTurns
            ? existing.acknowledgedTurns
            : existing.acknowledgedTurns + 1;
          cachedEntry = existing;
        } else {
          if (existing) {
            this.sessions.delete(sessionKey);
            void this.sendSessionClose(existing.sessionId);
          }
          this.evictIfFull();
          sessionId = await this.openSession(proc, modelId || undefined, sysPrompt, opts.mcpServers);
          cachedEntry = {
            sessionId,
            modelId,
            systemHash: sysHash,
            fingerprint,
            promptsInSession: 0,
            acknowledgedTurns: opts.expectedPriorTurns ?? 0,
            acknowledgedRevision: opts.expectedRevision,
            lastUsedAt: Date.now(),
          };
          this.sessions.set(sessionKey, cachedEntry);
        }
      } else {
        sessionId = await this.openSession(proc, modelId || undefined, sysPrompt, opts.mcpServers);
      }

      if (opts.signal?.aborted) {
        if (sessionKey) this.sessions.delete(sessionKey);
        void this.sendSessionClose(sessionId);
        throw makeAbortError();
      }

      // Atomic payload selection: send deltaPrompt ONLY when this queued turn reused a warm session
      // that has already processed at least 1 prompt (pre-opened 0-turn sessions still need the full Turn-1 contract).
      const hasWarmHistory = sessionReused && (cachedEntry?.promptsInSession ?? 0) > 0;
      const activePrompt = hasWarmHistory && opts.deltaPrompt ? opts.deltaPrompt : prompt;
      const contentBlocks: Record<string, unknown>[] = [{ type: "text", text: activePrompt }];
      if (opts.sketchDataUrl) {
        const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(opts.sketchDataUrl);
        if (m && m[1] && m[2]) {
          contentBlocks.push({
            type: "image",
            mimeType: `image/${m[1] === "jpg" ? "jpeg" : m[1]}`,
            data: m[2],
          });
        }
      }

      const writtenAt = Date.now();
      const queueWaitMs = Math.max(0, tReady - enqueuedAt);
      const turn: ActiveAcpTurn = {
        sessionId,
        text: "",
        writtenAt,
        toolCalls: 0,
        toolNames: [],
        activeToolCalls: new Map(),
        stepTypes: new Set<string>(),
        onDelta: opts.onDelta,
        onToolStatus: opts.onToolStatus,
        onTextReset: opts.onTextReset,
        toolStatusLabelFor: opts.toolStatusLabelFor,
      };
      this.activeTurns.set(sessionId, turn);

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        this.notify(proc, "session/cancel", { sessionId });
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const timeoutMs = opts.timeoutMs ?? 55_000;
        const rpcPromise = this.rpc(proc, "session/prompt", { sessionId, prompt: contentBlocks }, timeoutMs) as Promise<{
          stopReason?: string;
          usage?: AcpUsage;
        }>;
        const result = opts.signal
          ? await Promise.race([
              rpcPromise,
              new Promise<never>((_, reject) => {
                if (opts.signal!.aborted) reject(makeAbortError());
                else opts.signal!.addEventListener("abort", () => reject(makeAbortError()), { once: true });
              }),
            ])
          : await rpcPromise;

        // Suppress unhandled rejection on the raced rpcPromise if aborted earlier
        void rpcPromise.catch(() => {});

        const now = Date.now();
        if (cachedEntry) {
          cachedEntry.promptsInSession = promptCountInSession;
          cachedEntry.acknowledgedTurns = nextAcknowledgedTurns;
          cachedEntry.lastUsedAt = now;
        }

        const firstEventMs = turn.firstEventAt !== undefined ? Math.max(0, turn.firstEventAt - writtenAt) : undefined;
        const ttftRawMs = turn.firstDeltaAt !== undefined ? Math.max(0, turn.firstDeltaAt - writtenAt) : undefined;
        const thinkingMs =
          turn.firstDeltaAt !== undefined
            ? Math.max(0, turn.firstDeltaAt - (turn.firstThinkAt ?? writtenAt))
            : turn.firstThinkAt !== undefined
              ? Math.max(0, now - turn.firstThinkAt)
              : undefined;

        const usage = result?.usage;
        try {
          opts.onTrace?.({
            transport: "acp",
            cold_spawn: wasCold,
            spawn_ms: wasCold ? readyWaitMs : 0,
            init_ms: wasCold ? this.bootInitMs || readyWaitMs : undefined,
            session_reused: sessionReused,
            turn_in_proc: promptCountInSession,
            queue_wait_ms: queueWaitMs,
            first_event_ms: firstEventMs,
            thinking_ms: thinkingMs,
            ttft_raw_ms: ttftRawMs,
            llm_ms: Math.max(0, now - writtenAt),
            prompt_chars: activePrompt.length,
            output_chars: turn.text.length,
            input_tokens: usage?.inputTokens,
            cache_read_tokens: usage?.cachedReadTokens,
            thinking_tokens: usage?.thoughtTokens,
            output_tokens: usage?.outputTokens,
            tool_calls: turn.toolCalls,
            ...(turn.toolNames.length > 0 ? { tool_names: turn.toolNames } : {}),
            step_types: Array.from(turn.stepTypes),
          });
        } catch {
          /* ignore trace subscriber errors */
        }

        return turn.text.trim();
      } catch (err) {
        // Evict/close dirty or cancelled session so the next turn always starts clean with zero stall.
        if (sessionKey) this.sessions.delete(sessionKey);
        void this.sendSessionClose(sessionId);
        if (aborted || opts.signal?.aborted) throw makeAbortError();
        throw err;
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        this.activeTurns.delete(sessionId);
        if (!sessionKey) {
          void this.sendSessionClose(sessionId);
        }
      }
    };

    // Serialize ONLY calls targeting the exact same stateful sessionKey; independent sessions run in parallel!
    if (opts.sessionKey) {
      const prev = this.sessionQueues.get(opts.sessionKey) ?? Promise.resolve();
      const p = prev.then(run, run);
      const cleanup = p.catch(() => {}).finally(() => {
        if (this.sessionQueues.get(opts.sessionKey!) === cleanup) {
          this.sessionQueues.delete(opts.sessionKey!);
        }
      });
      this.sessionQueues.set(opts.sessionKey, cleanup);
      return p;
    }

    return run();
  }

  dispose(): void {
    this.disposed = true;
    this.cleanupProcess(this.proc, this.workDir, "disposed");
  }
}
