import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { CustomAgentCapabilities } from "../client-protocol/custom-agents.js";
import {
  SUPPORTED_ACP_PROTOCOL_VERSION,
  createUtf8LineDecoder,
  isValidAcpJsonRpcResponse,
  parseAcpInitializeCapabilities,
} from "../runtime/custom-acp-agents.js";
import { grokHome, resolveGrokExecutable } from "../runtime/grok-executable.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { resolveApprovalModeForEngine, type ApprovalMode } from "../state/approval-mode.js";
import { killProcessTree } from "./process-tree.js";
import { prependPrivateTurnInstructions } from "./turn-instructions.js";
import {
  EngineTurnCancelledError,
  type CodexAdapter,
  type CodexAdapterResponse,
  type CodexSessionHandle,
  type CodexUserMessageInput,
  type EngineApprovalDecision,
  type EngineApprovalRequest,
  type EngineStreamEvent,
} from "./adapter.js";
import { ENGINE_DEFAULT_TURN_TIMEOUT_MS } from "./engine-timeouts.js";

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type ActiveTurn = {
  acpSessionId: string;
  text: string;
  onProgress?: (partialText: string) => void;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  approvalMode: ApprovalMode;
  abortSignal?: AbortSignal;
};

export type GrokChildProcess = Pick<ChildProcess, "pid" | "stdin" | "stdout" | "stderr" | "killed" | "exitCode" | "kill"> & {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close" | "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export type SpawnGrok = (command: string, args: string[], options: SpawnOptions) => GrokChildProcess;

export class GrokAcpError extends Error {
  readonly code?: number;
  readonly isTimeout: boolean;

  constructor(message: string, options: { code?: number; isTimeout?: boolean } = {}) {
    super(message);
    this.name = "GrokAcpError";
    this.code = options.code;
    this.isTimeout = options.isTimeout === true;
  }
}

function isMissingAcpSession(error: unknown, sessionId: string): boolean {
  if (!(error instanceof GrokAcpError) || error.isTimeout) return false;
  // Auth, transport and cancellation failures must never rebind to a new Grok session.
  if ([
    -32700, -32600, -32601, -32602, -32603, -32000, -32800,
  ].includes(error.code ?? Number.NaN)) return false;
  if (/\b(auth|token|unauthori[sz]ed|unauthenticated|forbidden|cancel(?:led|ed)?|abort(?:ed)?|timeout|timed\s+out|unavailable|storage|database|busy|temporary|transient|rate\s*limit|internal\s+error|method\s+not\s+found)\b/i.test(error.message)) return false;
  if (error.code === -32002) return true;
  return /\b(session\s+not\s+found|unknown\s+session|no\s+such\s+session|session\s+does\s+not\s+exist|session\s+expired|missing\s+session)\b/i.test(error.message);
}

/**
 * First-class Grok Build engine. Speaks ACP JSON-RPC 2.0 NDJSON over stdio
 * (`grok --no-auto-update agent stdio`) with the same session, stream and
 * approval contracts as TaroBird's other ACP engines. Authentication is
 * delegated to Grok itself: `XAI_API_KEY` or a cached `grok login` token.
 */
export class GrokAcpAdapter implements CodexAdapter {
  private child: ChildProcess | null = null;
  private stdoutDecoder = createUtf8LineDecoder();
  private stderrDecoder = new StringDecoder("utf8");
  private stderrTail = "";
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private initialized: Promise<CustomAgentCapabilities> | null = null;
  private liveCapabilities: CustomAgentCapabilities | null = null;
  private readonly liveSessions = new Map<string, string>();
  private readonly appliedSessionModels = new Map<string, string>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private destroyed = false;

  constructor(
    private readonly executable: string,
    private readonly options: {
      childEnv?: NodeJS.ProcessEnv;
      configPath?: string;
      workspacePath?: string;
      turnTimeoutMs?: number;
      model?: string;
      spawnFn?: SpawnGrok;
      killProcessTreeFn?: (pid: number | undefined, options?: { graceMs: number }) => Promise<void> | void;
    } = {},
  ) {}

  async createSession(chatId: number): Promise<CodexSessionHandle> {
    return { sessionId: `tarobot-${chatId}` };
  }

  private resolveEnv(): NodeJS.ProcessEnv {
    return this.options.childEnv ?? process.env;
  }

  private async loadApprovalMode(): Promise<ApprovalMode> {
    if (!this.options.configPath) return "normal";
    try {
      const cfg = await readValidatedConfigFile(this.options.configPath, { forExecution: true });
      return resolveApprovalModeForEngine("grok", cfg.approvalMode);
    } catch {
      return "normal";
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin || child.killed) {
      throw new Error("Grok ACP agent is not running.");
    }
    child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingRpcs.delete(id);
          reject(new GrokAcpError(`Grok ACP agent timed out on ${method}.`, { isTimeout: true }));
        }, timeoutMs);
        timer.unref();
      }
      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private failAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRpcs.delete(id);
    }
  }

  private resetProcess(): void {
    this.child = null;
    this.initialized = null;
    this.liveCapabilities = null;
    this.stdoutDecoder = createUtf8LineDecoder();
    this.stderrDecoder = new StringDecoder("utf8");
    this.liveSessions.clear();
    this.appliedSessionModels.clear();
    this.activeTurns.clear();
  }

  private killTree(pid: number | undefined): Promise<void> | void {
    if (this.options.killProcessTreeFn) return this.options.killProcessTreeFn(pid, { graceMs: 150 });
    return pid ? killProcessTree(pid, { graceMs: 150 }) : undefined;
  }

  private async authenticate(env: NodeJS.ProcessEnv): Promise<void> {
    let methods: string[] = [];
    try {
      const init = this.initializeResult;
      if (init && Array.isArray(init.authMethods)) {
        methods = init.authMethods.flatMap(item => item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string"
          ? [String((item as Record<string, unknown>).id)] : []);
      }
    } catch {}
    const methodId = env.XAI_API_KEY?.trim() && methods.includes("xai.api_key")
      ? "xai.api_key"
      : methods.includes("cached_token") ? "cached_token" : undefined;
    if (!methodId) {
      throw new Error("Grok is not signed in. Run `grok login` as the Host owner, or set XAI_API_KEY for the Host process.");
    }
    try {
      await this.sendRpc("authenticate", { methodId, _meta: { headless: true } }, 15_000);
    } catch (error) {
      // An agent that authenticates implicitly does not implement this method.
      if (error instanceof GrokAcpError && error.code === -32601) return;
      throw error;
    }
  }

  private initializeResult: Record<string, unknown> | null = null;

  private async ensureReady(cwd: string): Promise<CustomAgentCapabilities> {
    if (this.destroyed) throw new Error("Grok ACP adapter has been closed.");
    if (this.initialized && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initialized;
    }

    const env = this.resolveEnv();
    const command = resolveGrokExecutable(env) === this.executable
      ? this.executable
      : resolveEngineExecutable(this.executable, env) ?? this.executable;
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (!childEnv.GROK_HOME) childEnv.GROK_HOME = grokHome(env);
    // Background turns must not trigger the CLI's interactive self-updater.
    childEnv.GROK_DISABLE_AUTOUPDATER = "1";
    const spawnCwd = this.options.workspacePath || cwd || process.cwd();
    const spawnFn = this.options.spawnFn
      ?? ((cmd: string, args: string[], opts: SpawnOptions) => spawn(cmd, args, opts) as ChildProcess);
    const child = spawnFn(command, ["--no-auto-update", "agent", "stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: childEnv,
      cwd: spawnCwd,
      windowsHide: true,
    }) as ChildProcess;
    this.child = child;
    this.stdoutDecoder = createUtf8LineDecoder();
    this.stderrDecoder = new StringDecoder("utf8");
    this.stderrTail = "";
    this.initializeResult = null;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const decoded = typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + decoded).slice(-2048);
    });
    child.stderr?.on("end", () => {
      const tail = this.stderrDecoder.end();
      if (tail) this.stderrTail = (this.stderrTail + tail).slice(-2048);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.handleStdoutLines(this.stdoutDecoder.push(chunk));
    });
    child.stdout?.on("end", () => {
      this.handleStdoutLines(this.stdoutDecoder.flush());
    });
    child.once("error", (error) => {
      this.failAllPending(new Error(`Grok ACP agent failed to start: ${error.message}`));
      if (this.child === child) this.resetProcess();
    });
    child.once("close", (code, signal) => {
      const tail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-240)})` : "";
      this.failAllPending(new Error(`Grok ACP agent exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail}`));
      if (this.child === child) this.resetProcess();
    });

    this.initialized = this.sendRpc("initialize", {
      protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tarobird", version: "1.7.0" },
    }, 15_000).then(async (res) => {
      if (!res || typeof res !== "object" || Array.isArray(res)) {
        throw new Error("Grok ACP agent returned an invalid initialize response.");
      }
      this.initializeResult = res as Record<string, unknown>;
      const caps = parseAcpInitializeCapabilities(res as Record<string, unknown>);
      if (!caps) {
        throw new Error(`Grok ACP agent returned an unsupported ACP protocolVersion (only ACP v${SUPPORTED_ACP_PROTOCOL_VERSION} is supported).`);
      }
      this.liveCapabilities = caps;
      await this.authenticate(childEnv);
      return caps;
    }).catch((error) => {
      if (this.child === child) this.resetProcess();
      if (child.pid) void Promise.resolve(this.killTree(child.pid)).catch(() => undefined);
      throw error;
    });

    return this.initialized;
  }

  private handleStdoutLines(lines: string[]): void {
    for (const line of lines) {
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        msg = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && !("method" in msg)) {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) continue;
        this.pendingRpcs.delete(msg.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (!isValidAcpJsonRpcResponse(msg)) {
          pending.reject(new GrokAcpError("Grok ACP agent returned an invalid JSON-RPC 2.0 response."));
          continue;
        }
        if ("error" in msg) {
          const errRec = msg.error as Record<string, unknown>;
          pending.reject(new GrokAcpError(String(errRec.message), { code: errRec.code as number | undefined }));
        } else {
          pending.resolve(msg.result);
        }
        continue;
      }
      if (msg.jsonrpc !== "2.0") continue;
      if ("id" in msg && typeof msg.method === "string") {
        void this.handleInboundRequest(msg.id as string | number, msg.method, (msg.params ?? {}) as Record<string, unknown>);
        continue;
      }
      if (typeof msg.method === "string") this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    const extractText = (): string => {
      if (typeof update.text === "string") return update.text;
      const content = update.content;
      if (content && typeof content === "object" && typeof (content as Record<string, unknown>).text === "string") {
        return String((content as Record<string, unknown>).text);
      }
      if (Array.isArray(content)) {
        return content.map((block) => block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string"
          ? String((block as Record<string, unknown>).text) : "").join("");
      }
      return "";
    };
    if (kind === "agent_message_chunk") {
      const delta = extractText();
      if (delta) {
        turn.text += delta;
        turn.onProgress?.(turn.text);
        void turn.onEngineEvent?.({ type: "assistant_text", text: delta, sessionId });
      }
    } else if (kind === "agent_thought_chunk") {
      const thought = extractText();
      if (thought) void turn.onEngineEvent?.({ type: "thinking", text: thought, sessionId });
    } else if (kind === "tool_call") {
      const toolName = typeof update.title === "string" && update.title.trim()
        ? update.title.trim()
        : typeof update.toolCallId === "string" ? update.toolCallId : "tool";
      void turn.onEngineEvent?.({
        type: "tool_use",
        toolName,
        toolInput: update.rawInput ?? update.locations ?? {},
        toolUseId: typeof update.toolCallId === "string" ? update.toolCallId : undefined,
        sessionId,
      });
    } else if (kind === "tool_call_update") {
      const status = typeof update.status === "string" ? update.status : "";
      if (status === "completed" || status === "failed") {
        const output = typeof update.rawOutput === "string"
          ? update.rawOutput
          : update.rawOutput !== undefined ? JSON.stringify(update.rawOutput) : extractText();
        void turn.onEngineEvent?.({
          type: "tool_result",
          toolName: typeof update.title === "string" ? update.title : "tool",
          toolUseId: typeof update.toolCallId === "string" ? update.toolCallId : undefined,
          output: output || status,
          isError: status === "failed",
          sessionId,
        });
      }
    }
  }

  private async handleInboundRequest(id: string | number, method: string, params: Record<string, unknown>): Promise<void> {
    if (method !== "session/request_permission") {
      try {
        this.sendRaw({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
      } catch {}
      return;
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const turn = this.activeTurns.get(sessionId);
    const options = Array.isArray(params.options)
      ? params.options.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      : [];
    const withId = (kind: string) => options.filter(option => option.kind === kind && typeof option.optionId === "string" && option.optionId.length > 0);
    const allowOnceId = withId("allow_once")[0]?.optionId as string | undefined;
    const allowAlways = withId("allow_always");
    const uniqueAllowAlways = allowAlways.length === 1 && typeof allowAlways[0]?.name === "string" && String(allowAlways[0].name).trim()
      ? allowAlways[0] : undefined;
    const allowAlwaysId = uniqueAllowAlways?.optionId as string | undefined;
    const rejectOnceId = withId("reject_once")[0]?.optionId as string | undefined;
    const rejectAlwaysId = withId("reject_always")[0]?.optionId as string | undefined;
    const denyOutcome = (): Record<string, unknown> => {
      const reject = rejectOnceId ?? rejectAlwaysId;
      return reject ? { outcome: "selected", optionId: reject } : { outcome: "cancelled" };
    };
    let outcome: Record<string, unknown>;
    if (!turn) {
      outcome = denyOutcome();
    } else if (turn.approvalMode === "bypass") {
      const id = allowOnceId ?? (allowAlways[0]?.optionId as string | undefined);
      outcome = id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" };
    } else if (turn.onApprovalRequest && (allowOnceId || allowAlwaysId)) {
      const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
      const toolName = typeof toolCall.title === "string" && toolCall.title.trim()
        ? toolCall.title.trim()
        : typeof toolCall.kind === "string" ? toolCall.kind : "Grok tool";
      const baseInput = toolCall.rawInput ?? toolCall;
      const toolInput = uniqueAllowAlways
        ? {
            ...(baseInput && typeof baseInput === "object" && !Array.isArray(baseInput)
              ? baseInput as Record<string, unknown>
              : { input: baseInput }),
            acpPersistentPermission: {
              optionId: allowAlwaysId,
              name: String(uniqueAllowAlways.name).trim(),
              kind: "allow_always",
            },
          }
        : baseInput;
      try {
        const decision = await turn.onApprovalRequest({
          engine: "grok",
          toolName,
          toolInput,
          sessionId,
          abortSignal: turn.abortSignal,
          permissionSuggestions: options,
          approvalScopes: {
            ...(allowOnceId ? { once: "once" as const } : {}),
            ...(allowAlwaysId ? { session: "always" as const } : {}),
          },
        });
        const selected = decision.behavior === "allow"
          ? (decision.scope === "session" ? (allowAlwaysId ?? allowOnceId) : allowOnceId)
          : undefined;
        outcome = selected ? { outcome: "selected", optionId: selected } : denyOutcome();
      } catch {
        outcome = { outcome: "cancelled" };
      }
    } else {
      outcome = denyOutcome();
    }
    try {
      this.sendRaw({ jsonrpc: "2.0", id, result: { outcome } });
    } catch {}
  }

  private async resolveAcpSession(sessionId: string, cwd: string, caps: CustomAgentCapabilities): Promise<string> {
    const existing = this.liveSessions.get(sessionId);
    if (existing) return existing;
    const isPlaceholder = !sessionId || sessionId.startsWith("tarobot-");
    if (!isPlaceholder && caps.loadSession) {
      try {
        await this.sendRpc("session/load", { sessionId, cwd, mcpServers: [] }, 15_000);
        this.liveSessions.set(sessionId, sessionId);
        return sessionId;
      } catch (error) {
        if (!isMissingAcpSession(error, sessionId)) throw error;
      }
    }
    const created = await this.sendRpc("session/new", { cwd, mcpServers: [] }, 15_000) as Record<string, unknown> | undefined;
    const acpSessionId = created && typeof created.sessionId === "string" && created.sessionId.trim() ? created.sessionId.trim() : "";
    if (!acpSessionId) throw new Error("Grok ACP agent did not return a sessionId from session/new.");
    this.liveSessions.set(sessionId, acpSessionId);
    this.liveSessions.set(acpSessionId, acpSessionId);
    return acpSessionId;
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput): Promise<CodexAdapterResponse> {
    const cwd = input.workspaceOverride || this.options.workspacePath || process.cwd();
    const caps = await this.ensureReady(cwd);
    const approvalMode = await this.loadApprovalMode();
    const acpSessionId = await this.resolveAcpSession(sessionId, cwd, caps);
    const desiredModel = (this.options.model ?? "").trim();
    if (desiredModel && caps.modelSelection && this.appliedSessionModels.get(acpSessionId) !== desiredModel) {
      await this.sendRpc("session/set_model", { sessionId: acpSessionId, modelId: desiredModel }, 15_000);
      this.appliedSessionModels.set(acpSessionId, desiredModel);
    }
    await input.onEngineEvent?.({ type: "session", sessionId: acpSessionId });

    const parts: string[] = [];
    if (input.instructions) parts.push(`[System Instructions]\n${input.instructions}\n[End Instructions]`);
    parts.push(prependPrivateTurnInstructions(input.text, input.turnInstructions));
    for (const file of input.files) parts.push(`Attachment: ${file}`);
    const turn: ActiveTurn = {
      acpSessionId,
      text: "",
      onProgress: input.onProgress,
      onEngineEvent: input.onEngineEvent,
      onApprovalRequest: input.onApprovalRequest,
      approvalMode,
      abortSignal: input.abortSignal,
    };
    this.activeTurns.set(acpSessionId, turn);

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
      } catch {}
    };
    if (input.abortSignal) {
      if (input.abortSignal.aborted) {
        this.activeTurns.delete(acpSessionId);
        throw new EngineTurnCancelledError("Turn cancelled before prompt dispatch.");
      }
      input.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const timeoutMs = input.disableRuntimeTimeout ? null : (this.options.turnTimeoutMs ?? ENGINE_DEFAULT_TURN_TIMEOUT_MS);
      const response = await this.sendRpc("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: parts.join("\n") }],
      }, timeoutMs) as Record<string, unknown> | undefined;
      if (aborted || response?.stopReason === "cancelled") throw new EngineTurnCancelledError("Grok turn cancelled.");
      const fallbackText = response && typeof response.text === "string" ? response.text : "";
      return {
        text: (turn.text || fallbackText).trim() || `Session ${acpSessionId} completed.`,
        sessionId: acpSessionId !== sessionId ? acpSessionId : undefined,
      };
    } finally {
      input.abortSignal?.removeEventListener("abort", onAbort);
      if (this.activeTurns.get(acpSessionId) === turn) this.activeTurns.delete(acpSessionId);
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    const child = this.child;
    this.failAllPending(new Error("Grok ACP adapter destroyed."));
    this.resetProcess();
    if (child?.pid) {
      await Promise.resolve(this.killTree(child.pid)).catch(() => undefined);
    } else {
      try { child?.kill(); } catch {}
    }
  }
}
