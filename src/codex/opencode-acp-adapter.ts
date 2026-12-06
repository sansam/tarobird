import { readFile, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import type { RunPlanItem } from "../client-protocol/run-plan.js";
import { unifiedPatchFromTexts } from "../core/recorded-diff.js";
import {
  SUPPORTED_ACP_PROTOCOL_VERSION,
  createUtf8LineDecoder,
  isValidAcpJsonRpcResponse,
} from "../runtime/custom-acp-agents.js";
import { spawnEngine } from "../runtime/engine-process.js";
import { detectImageMediaTypeFromFile } from "../runtime/image-media.js";
import { isLogicalSessionId } from "../runtime/logical-session.js";
import { resolveOpencodeLaunchCommand } from "../runtime/opencode-executable.js";
import { resolveApprovalModeForEngine, type ApprovalMode } from "../state/approval-mode.js";
import { readValidatedConfigFile, resolveEngineOverride } from "../state/instance-config.js";
import {
  EngineTurnCancelledError,
  withFailedTurnUsage,
  type AdapterUsage,
  type CodexAdapter,
  type CodexAdapterResponse,
  type CodexSessionHandle,
  type CodexUserMessageInput,
  type EngineApprovalDecision,
  type EngineApprovalRequest,
  type EngineContextUsage,
  type EngineSessionRestartOptions,
  type EngineSessionRestartResult,
  type EngineStreamEvent,
  type ExternalSessionInfo,
} from "./adapter.js";
import { ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS, ENGINE_DEFAULT_TURN_TIMEOUT_MS } from "./engine-timeouts.js";
import { killProcessTree } from "./process-tree.js";
import { prependPrivateTurnInstructions } from "./turn-instructions.js";

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const INITIALIZE_TIMEOUT_MS = 15_000;
const SESSION_RPC_TIMEOUT_MS = 15_000;
const CANCEL_GRACE_MS = 5_000;

type SpawnOptions = {
  stdio: ["pipe", "pipe", "pipe"];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  windowsHide?: boolean;
};

export type OpencodeChildProcess = Pick<ChildProcess, "pid" | "stdin" | "stdout" | "stderr" | "killed" | "exitCode" | "signalCode" | "kill"> & {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close" | "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export type SpawnOpencode = (command: string, args: string[], options: SpawnOptions) => OpencodeChildProcess;

export interface OpencodeAcpAdapterOptions {
  childEnv?: NodeJS.ProcessEnv;
  configPath?: string;
  workspacePath: string;
  spawnFn?: SpawnOpencode;
  killProcessTreeFn?: (pid: number | undefined, options?: { graceMs: number }) => Promise<void> | void;
  initializeTimeoutMs?: number;
  turnTimeoutMs?: number | null;
  inactivityTimeoutMs?: number | null;
}

type ConfigSelectOption = { value: string; name?: string };
type SessionConfigOption = {
  id: string;
  category?: string;
  currentValue?: string;
  options: ConfigSelectOption[];
};

type OpencodeCapabilities = {
  loadSession: boolean;
  listSessions: boolean;
  forkSession: boolean;
  deleteSession: boolean;
  imagePrompt: boolean;
  embeddedContext: boolean;
  agentName?: string;
  agentVersion?: string;
};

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
  toolNames: Map<string, string>;
  costUsd?: number;
  resetInactivity?: () => void;
};

export class OpencodeAcpRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;
  readonly isTimeout: boolean;

  constructor(message: string, options: { code?: number; data?: unknown; isTimeout?: boolean } = {}) {
    super(message);
    this.name = "OpencodeAcpRpcError";
    this.code = options.code;
    this.data = options.data;
    this.isTimeout = options.isTimeout === true;
  }
}

function isUnrecoverableMissingSessionError(error: unknown, sessionId: string): boolean {
  if (!(error instanceof OpencodeAcpRpcError)) return false;
  if (error.isTimeout) return false;
  if (
    error.code === -32700
    || error.code === -32600
    || error.code === -32601
    || error.code === -32602
    || error.code === -32603
    || error.code === -32000
    || error.code === -32800
  ) {
    return false;
  }
  const msg = error.message || "";
  if (/\b(cancel(?:led|ed)?|abort(?:ed)?|unauthori[sz]ed|unauthenticated|forbidden|auth|token|timeout|timed\s+out|unavailable|storage|database|busy|temporary|transient|rate\s*limit|internal\s+error|method\s+not\s+found|file\s+not\s+found|path\s+not\s+found|directory\s+not\s+found|enoent)\b/i.test(msg)) {
    return false;
  }
  if (error.data && typeof error.data === "object" && !Array.isArray(error.data)) {
    const rec = error.data as Record<string, unknown>;
    const dataSessionIds = [rec.sessionId, rec.session_id, rec.resourceId]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim());
    if (dataSessionIds.some((id) => id !== sessionId)) return false;
    if (typeof rec.uri === "string" && rec.uri.startsWith("session://") && rec.uri !== `session://${sessionId}`) {
      return false;
    }
    const hasNonSessionPath = ["path", "file", "filePath", "cwd", "dir", "directory"].some(
      (key) => typeof rec[key] === "string" && String(rec[key]).trim().length > 0,
    );
    if (hasNonSessionPath) return false;
    if (typeof rec.uri === "string" && (rec.uri.startsWith("file://") || rec.uri.startsWith("/"))) return false;
    if (typeof rec.resourceType === "string" && rec.resourceType.toLowerCase() !== "session") return false;
    if (typeof rec.resource === "string" && rec.resource.toLowerCase() !== "session" && rec.resource !== sessionId) {
      return false;
    }
    if (
      error.code === -32002
      && (
        rec.sessionId === sessionId
        || rec.session_id === sessionId
        || rec.resourceId === sessionId
        || rec.uri === sessionId
        || rec.uri === `session://${sessionId}`
        || (dataSessionIds.length === 0 && (rec.resourceType === "session" || rec.resource === "session"))
      )
    ) {
      return true;
    }
  }
  return /\b(session\s+not\s+found|unknown\s+session|no\s+such\s+session|session\s+does\s+not\s+exist|session\s+expired|missing\s+session)\b/i.test(msg);
}

function parseConfigOptions(raw: unknown): SessionConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const result: SessionConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options: ConfigSelectOption[] = [];
    for (const opt of rawOpts) {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue;
      const optRec = opt as Record<string, unknown>;
      if (typeof optRec.value === "string") {
        options.push({
          value: optRec.value,
          ...(typeof optRec.name === "string" ? { name: optRec.name } : {}),
        });
      }
    }
    result.push({
      id: rec.id.trim(),
      ...(typeof rec.category === "string" ? { category: rec.category } : {}),
      ...(typeof rec.currentValue === "string" ? { currentValue: rec.currentValue } : {}),
      options,
    });
  }
  return result;
}

function parseCapabilities(result: Record<string, unknown>): OpencodeCapabilities {
  const caps = (result.agentCapabilities && typeof result.agentCapabilities === "object"
    ? result.agentCapabilities
    : {}) as Record<string, unknown>;
  const promptCaps = (caps.promptCapabilities && typeof caps.promptCapabilities === "object"
    ? caps.promptCapabilities
    : {}) as Record<string, unknown>;
  const sessionCaps = (caps.sessionCapabilities && typeof caps.sessionCapabilities === "object"
    ? caps.sessionCapabilities
    : {}) as Record<string, unknown>;
  const info = (result.agentInfo && typeof result.agentInfo === "object"
    ? result.agentInfo
    : {}) as Record<string, unknown>;
  const hasCap = (value: unknown): boolean => value === true || (typeof value === "object" && value !== null);
  return {
    loadSession: caps.loadSession === true,
    listSessions: hasCap(sessionCaps.list),
    forkSession: hasCap(sessionCaps.fork),
    deleteSession: hasCap(sessionCaps.delete),
    imagePrompt: promptCaps.image === true,
    embeddedContext: promptCaps.embeddedContext === true,
    ...(typeof info.name === "string" && info.name.trim() ? { agentName: info.name.trim() } : {}),
    ...(typeof info.version === "string" && info.version.trim() ? { agentVersion: info.version.trim() } : {}),
  };
}

function extractTextFromUpdate(update: Record<string, unknown>): string {
  if (typeof update.text === "string") return update.text;
  const content = update.content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content && typeof rec.content === "object" && typeof (rec.content as Record<string, unknown>).text === "string") {
      return String((rec.content as Record<string, unknown>).text);
    }
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const rec = block as Record<string, unknown>;
      if (typeof rec.text === "string") {
        parts.push(rec.text);
      } else if (rec.type === "content" && rec.content && typeof rec.content === "object" && typeof (rec.content as Record<string, unknown>).text === "string") {
        parts.push(String((rec.content as Record<string, unknown>).text));
      }
    }
    return parts.join("");
  }
  return "";
}

function extractDiffChanges(update: Record<string, unknown>): Array<{ path: string; diff: string }> | undefined {
  if (!Array.isArray(update.content)) return undefined;
  const changes: Array<{ path: string; diff: string }> = [];
  for (const block of update.content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const rec = block as Record<string, unknown>;
    if (rec.type !== "diff" || typeof rec.path !== "string") continue;
    const oldText = typeof rec.oldText === "string" ? rec.oldText : "";
    const newText = typeof rec.newText === "string" ? rec.newText : "";
    const diff = unifiedPatchFromTexts(oldText, newText);
    if (diff) changes.push({ path: rec.path, diff });
  }
  return changes.length > 0 ? changes : undefined;
}

function extractToolMetadata(rawOutput: unknown): { exitCode?: number; truncated?: boolean; text?: string } {
  if (typeof rawOutput === "string") return { text: rawOutput };
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return {};
  const rec = rawOutput as Record<string, unknown>;
  const meta = (rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
    ? rec.metadata
    : rec) as Record<string, unknown>;
  const exitRaw = typeof meta.exit === "number" ? meta.exit : typeof meta.exitCode === "number" ? meta.exitCode : undefined;
  const truncated = typeof meta.truncated === "boolean" ? meta.truncated : undefined;
  const outputText = typeof rec.output === "string" ? rec.output : typeof rec.stdout === "string" ? rec.stdout : undefined;
  return {
    ...(exitRaw !== undefined && Number.isFinite(exitRaw) ? { exitCode: exitRaw } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(outputText !== undefined ? { text: outputText } : {}),
  };
}

function parsePlanEntries(raw: unknown): RunPlanItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: RunPlanItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!content) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : "pending";
    const status: RunPlanItem["status"] = rawStatus === "completed" || rawStatus === "done"
      ? "completed"
      : rawStatus === "in_progress" || rawStatus === "running"
        ? "in_progress"
        : "pending";
    items.push({ content, status });
  }
  return items.length > 0 ? items : undefined;
}

function parsePromptUsage(raw: unknown, costUsd?: number): AdapterUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return costUsd !== undefined && costUsd > 0 ? { inputTokens: 0, outputTokens: 0, costUsd } : undefined;
  }
  const rec = raw as Record<string, unknown>;
  const inputTokens = typeof rec.inputTokens === "number" && Number.isFinite(rec.inputTokens) ? rec.inputTokens : 0;
  const outputTokens = typeof rec.outputTokens === "number" && Number.isFinite(rec.outputTokens) ? rec.outputTokens : 0;
  const cachedTokens = typeof rec.cachedReadTokens === "number" && Number.isFinite(rec.cachedReadTokens)
    ? rec.cachedReadTokens
    : typeof rec.cachedTokens === "number" && Number.isFinite(rec.cachedTokens)
      ? rec.cachedTokens
      : undefined;
  if (inputTokens === 0 && outputTokens === 0 && !cachedTokens && !(costUsd && costUsd > 0)) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined && cachedTokens > 0 ? { cachedTokens } : {}),
    ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
  };
}

/**
 * Native OpenCode ACP adapter (`opencode acp`).
 * Speaks ACP JSON-RPC 2.0 NDJSON over stdio (`initialize`, `session/new`,
 * `session/load`, `session/list`, `session/set_config_option`,
 * `session/prompt`, `session/update`, `session/cancel`,
 * `session/request_permission`).
 */
export class OpencodeAcpAdapter implements CodexAdapter {
  readonly turnRuntimeLimitMs: number | null;
  private child: OpencodeChildProcess | null = null;
  private stdoutDecoder = createUtf8LineDecoder();
  private stderrDecoder = new StringDecoder("utf8");
  private stderrTail = "";
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private initialized: Promise<OpencodeCapabilities> | null = null;
  private capabilities: OpencodeCapabilities | null = null;
  private readonly liveSessions = new Map<string, string>();
  private readonly sessionConfigOptions = new Map<string, SessionConfigOption[]>();
  private readonly contextUsageBySession = new Map<string, EngineContextUsage>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private advertisedCommandList: Array<{ name: string; description: string }> = [];
  private receivedAdvertisedCommands = false;
  private restartPromise: Promise<void> | undefined;
  private destroyed = false;

  constructor(
    private readonly executable: string,
    private readonly options: OpencodeAcpAdapterOptions,
  ) {
    this.turnRuntimeLimitMs = options.turnTimeoutMs === undefined
      ? ENGINE_DEFAULT_TURN_TIMEOUT_MS
      : options.turnTimeoutMs;
  }

  async createSession(chatId: number): Promise<CodexSessionHandle> {
    return { sessionId: `tarobot-${chatId}` };
  }

  advertisedCommands(): Array<{ name: string; description: string }> {
    return this.advertisedCommandList.map((cmd) => ({ ...cmd }));
  }

  hasReceivedAdvertisedCommands(): boolean {
    return this.receivedAdvertisedCommands;
  }

  async getContextUsage(sessionId: string): Promise<EngineContextUsage | null> {
    const resolved = this.liveSessions.get(sessionId) ?? sessionId;
    const usage = this.contextUsageBySession.get(resolved);
    return usage ? { ...usage } : null;
  }

  sessionRestartPending(): Promise<void> | undefined {
    return this.restartPromise;
  }

  private resolveEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
    const base = this.options.childEnv ?? process.env;
    return extraEnv ? { ...base, ...extraEnv } : base;
  }

  private async loadTurnConfig(input: CodexUserMessageInput): Promise<{
    approvalMode: ApprovalMode;
    model?: string;
    effort?: string;
  }> {
    let approvalMode: ApprovalMode = "bypass";
    let model: string | undefined = input.committedConfig?.model;
    let effort: string | undefined = input.committedConfig?.effort;
    if (this.options.configPath) {
      const cfg = await readValidatedConfigFile(this.options.configPath, { forExecution: true });
      approvalMode = resolveApprovalModeForEngine("opencode", cfg.approvalMode);
      if (input.committedConfig === undefined) {
        model = cfg.model?.trim() || undefined;
        effort = cfg.effort;
      }
    }
    const effective = resolveEngineOverride("opencode", { model, effort }, input.engineOverride);
    input.onTurnConfigCaptured?.();
    return {
      approvalMode,
      model: effective.model?.trim() || undefined,
      effort: effective.effort?.trim() || undefined,
    };
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin || child.killed) {
      throw new Error("OpenCode ACP process is not running.");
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
          reject(new OpencodeAcpRpcError(`OpenCode ACP timed out on ${method}.`, { isTimeout: true }));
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
    this.capabilities = null;
    this.stdoutDecoder = createUtf8LineDecoder();
    this.stderrDecoder = new StringDecoder("utf8");
    this.liveSessions.clear();
    this.sessionConfigOptions.clear();
    this.activeTurns.clear();
  }

  private async terminateChild(child: OpencodeChildProcess): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    const exited = new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 3_000);
      timer.unref();
      child.once("close", () => finish(true));
      child.once("exit", () => finish(true));
    });
    if (this.options.killProcessTreeFn) {
      await Promise.resolve(this.options.killProcessTreeFn(child.pid, { graceMs: 250 })).catch(() => undefined);
    } else if (child.pid) {
      await killProcessTree(child.pid, { graceMs: 250 }).catch(() => undefined);
    } else {
      try { child.kill(); } catch {}
    }
    return exited;
  }

  private async ensureReady(
    cwd: string,
    hooks?: { assertBeforeChildSpawn?: () => void; extraEnv?: Record<string, string> },
  ): Promise<OpencodeCapabilities> {
    if (this.destroyed) throw new Error("OpenCode ACP adapter has been closed.");
    if (this.restartPromise) await this.restartPromise;
    if (this.initialized && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initialized;
    }

    hooks?.assertBeforeChildSpawn?.();
    const env = this.resolveEnv(hooks?.extraEnv);
    const spawnFn: SpawnOpencode = this.options.spawnFn
      ?? ((cmd, args, opts) => spawnEngine(cmd, args, opts) as OpencodeChildProcess);
    const launchCmd = this.options.spawnFn
      ? this.executable
      : resolveOpencodeLaunchCommand(this.executable, env) ?? this.executable;

    const child = spawnFn(launchCmd, ["acp"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env,
      cwd: cwd || this.options.workspacePath || process.cwd(),
      windowsHide: true,
    });
    this.child = child;
    this.stdoutDecoder = createUtf8LineDecoder();
    this.stderrDecoder = new StringDecoder("utf8");
    this.stderrTail = "";

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const decoded = typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + decoded).slice(-4096);
    });
    child.stderr?.on("end", () => {
      const tail = this.stderrDecoder.end();
      if (tail) this.stderrTail = (this.stderrTail + tail).slice(-4096);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.handleStdoutLines(this.stdoutDecoder.push(chunk));
    });
    child.stdout?.on("end", () => {
      this.handleStdoutLines(this.stdoutDecoder.flush());
    });
    child.once("error", (error) => {
      const err = new Error(`OpenCode ACP failed to start: ${error.message}`);
      this.failAllPending(err);
      if (this.child === child) this.resetProcess();
    });
    child.once("close", (code, signal) => {
      const tail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-240)})` : "";
      const err = new Error(`OpenCode ACP exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail}`);
      this.failAllPending(err);
      if (this.child === child) this.resetProcess();
    });

    const initTimeout = this.options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS;
    this.initialized = this.sendRpc("initialize", {
      protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tarobird", version: "1.8.0" },
    }, initTimeout).then((res) => {
      if (!res || typeof res !== "object" || Array.isArray(res)) {
        throw new Error("OpenCode ACP returned an invalid initialize response.");
      }
      const rec = res as Record<string, unknown>;
      if (rec.protocolVersion !== SUPPORTED_ACP_PROTOCOL_VERSION) {
        throw new Error(`OpenCode ACP returned unsupported protocolVersion ${String(rec.protocolVersion)}.`);
      }
      const caps = parseCapabilities(rec);
      this.capabilities = caps;
      return caps;
    }).catch((error) => {
      if (this.child === child) this.resetProcess();
      void this.terminateChild(child).catch(() => undefined);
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
          pending.reject(new OpencodeAcpRpcError("OpenCode ACP returned an invalid JSON-RPC 2.0 response envelope."));
          continue;
        }
        if ("error" in msg) {
          const errRec = msg.error as Record<string, unknown>;
          pending.reject(new OpencodeAcpRpcError(String(errRec.message), {
            code: errRec.code as number,
            data: errRec.data,
          }));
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

      if (typeof msg.method === "string") {
        this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = (params.update && typeof params.update === "object" && !Array.isArray(params.update)
      ? params.update
      : {}) as Record<string, unknown>;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "available_commands_update") {
      const raw = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      this.advertisedCommandList = raw
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .filter((item) => typeof item.name === "string" && item.name.trim().length > 0)
        .map((item) => ({
          name: String(item.name).trim(),
          description: typeof item.description === "string" ? item.description.trim() : "",
        }));
      this.receivedAdvertisedCommands = true;
      return;
    }

    if (kind === "config_option_update" && sessionId) {
      const updated = parseConfigOptions(update.configOptions);
      if (updated.length > 0) this.sessionConfigOptions.set(sessionId, updated);
      return;
    }

    if (kind === "usage_update" && sessionId) {
      const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : undefined;
      const size = typeof update.size === "number" && Number.isFinite(update.size) ? update.size : undefined;
      if (used !== undefined || size !== undefined) {
        this.contextUsageBySession.set(sessionId, {
          ...(used !== undefined ? { pressureTokens: used } : {}),
          ...(size !== undefined ? { contextWindow: size } : {}),
        });
      }
      const turn = this.activeTurns.get(sessionId);
      if (turn) {
        turn.resetInactivity?.();
        const cost = update.cost && typeof update.cost === "object" && !Array.isArray(update.cost)
          ? (update.cost as Record<string, unknown>)
          : undefined;
        if (cost && typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount > 0) {
          turn.costUsd = cost.amount;
        }
      }
      return;
    }

    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    turn.resetInactivity?.();

    if (kind === "agent_message_chunk") {
      const delta = extractTextFromUpdate(update);
      if (delta) {
        turn.text += delta;
        turn.onProgress?.(turn.text);
        void turn.onEngineEvent?.({ type: "assistant_text", text: delta, delta: true, sessionId });
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const thought = extractTextFromUpdate(update);
      if (thought) {
        void turn.onEngineEvent?.({ type: "thinking", text: thought, delta: true, sessionId });
      }
      return;
    }

    if (kind === "plan") {
      const todos = parsePlanEntries(update.entries ?? update.plan ?? update.todos);
      if (todos) {
        void turn.onEngineEvent?.({ type: "plan_update", todos, sessionId });
      }
      return;
    }

    if (kind === "tool_call") {
      const toolUseId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const toolName = (typeof update.title === "string" && update.title.trim())
        || (typeof update.name === "string" && update.name.trim())
        || toolUseId
        || "tool";
      if (toolUseId) turn.toolNames.set(toolUseId, toolName);
      void turn.onEngineEvent?.({
        type: "tool_use",
        toolName,
        toolInput: update.rawInput ?? update.locations ?? {},
        toolUseId,
        sessionId,
      });
      return;
    }

    if (kind === "tool_call_update") {
      const toolUseId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const status = typeof update.status === "string" ? update.status : "";
      const updatedTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : undefined;
      if (toolUseId && updatedTitle) {
        turn.toolNames.set(toolUseId, updatedTitle);
      }
      if (status === "completed" || status === "failed") {
        const toolName = updatedTitle
          ?? (toolUseId ? turn.toolNames.get(toolUseId) : undefined)
          ?? (typeof update.name === "string" && update.name.trim() ? update.name.trim() : "tool");
        const contentText = extractTextFromUpdate(update);
        const meta = extractToolMetadata(update.rawOutput);
        const changes = extractDiffChanges(update);
        const output = contentText || meta.text || (
          update.rawOutput !== undefined && typeof update.rawOutput !== "object"
            ? String(update.rawOutput)
            : status
        );
        void turn.onEngineEvent?.({
          type: "tool_result",
          toolName,
          toolUseId,
          output,
          isError: status === "failed",
          ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
          ...(meta.truncated !== undefined ? { truncated: meta.truncated } : {}),
          ...(changes ? { changes } : {}),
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
    turn?.resetInactivity?.();
    const options = Array.isArray(params.options)
      ? params.options.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      : [];

    const validKindOptions = (kind: string): Record<string, unknown>[] =>
      options.filter((opt) => opt.kind === kind && typeof opt.optionId === "string" && opt.optionId.length > 0);
    const allowOnceOptions = validKindOptions("allow_once");
    const allowAlwaysOptions = validKindOptions("allow_always");
    const rejectOnceOptions = validKindOptions("reject_once");
    const rejectAlwaysOptions = validKindOptions("reject_always");

    const allowOnceId = allowOnceOptions[0]?.optionId as string | undefined;
    const uniqueAllowAlways = allowAlwaysOptions.length === 1
      && typeof allowAlwaysOptions[0]?.name === "string"
      && String(allowAlwaysOptions[0].name).trim().length > 0
      ? allowAlwaysOptions[0]
      : undefined;
    const allowAlwaysId = uniqueAllowAlways?.optionId as string | undefined;
    const rejectOnceId = rejectOnceOptions[0]?.optionId as string | undefined;
    const rejectAlwaysId = rejectAlwaysOptions[0]?.optionId as string | undefined;

    const denyOutcome = (): Record<string, unknown> => {
      const rejectId = rejectOnceId ?? rejectAlwaysId;
      return rejectId ? { outcome: "selected", optionId: rejectId } : { outcome: "cancelled" };
    };

    let outcome: Record<string, unknown>;
    if (!turn) {
      outcome = denyOutcome();
    } else if (turn.approvalMode === "bypass") {
      const bypassId = allowOnceId ?? (allowAlwaysOptions[0]?.optionId as string | undefined);
      outcome = bypassId ? { outcome: "selected", optionId: bypassId } : { outcome: "cancelled" };
    } else if (turn.onApprovalRequest) {
      const approvalScopes: EngineApprovalRequest["approvalScopes"] = {
        ...(allowOnceId ? { once: "once" as const } : {}),
        ...(allowAlwaysId ? { session: "always" as const } : {}),
      };
      if (!allowOnceId && !allowAlwaysId) {
        outcome = denyOutcome();
      } else {
        const toolCall = (params.toolCall && typeof params.toolCall === "object"
          ? params.toolCall
          : {}) as Record<string, unknown>;
        const toolUseId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
        const toolName = (typeof toolCall.title === "string" && toolCall.title.trim())
          || (typeof toolCall.kind === "string" && toolCall.kind.trim())
          || "OpenCode";
        const baseInput = toolCall.rawInput ?? toolCall;
        const toolInput = uniqueAllowAlways
          ? {
              ...(baseInput && typeof baseInput === "object" && !Array.isArray(baseInput)
                ? (baseInput as Record<string, unknown>)
                : { input: baseInput }),
              acpPersistentPermission: {
                optionId: allowAlwaysId,
                name: String(uniqueAllowAlways.name).trim(),
                kind: "allow_always",
              },
            }
          : baseInput;
        void turn.onEngineEvent?.({
          type: "permission_request",
          toolName,
          toolInput,
          toolUseId,
          sessionId,
        });
        try {
          const decision = await turn.onApprovalRequest({
            engine: "opencode",
            toolName,
            toolInput,
            cwd: this.options.workspacePath,
            sessionId,
            abortSignal: turn.abortSignal,
            permissionSuggestions: options,
            approvalScopes,
          });
          if (decision.behavior === "allow") {
            const selectedAllowId = decision.scope === "session"
              ? (allowAlwaysId ?? allowOnceId)
              : allowOnceId;
            outcome = selectedAllowId ? { outcome: "selected", optionId: selectedAllowId } : denyOutcome();
          } else {
            outcome = denyOutcome();
          }
        } catch {
          outcome = { outcome: "cancelled" };
        }
      }
    } else {
      outcome = denyOutcome();
    }

    try {
      this.sendRaw({ jsonrpc: "2.0", id, result: { outcome } });
    } catch {}
  }

  private storeSessionConfig(acpSessionId: string, rawResult: unknown): void {
    if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) return;
    const opts = parseConfigOptions((rawResult as Record<string, unknown>).configOptions);
    if (opts.length > 0) this.sessionConfigOptions.set(acpSessionId, opts);
  }

  private async resolveAcpSession(sessionId: string, cwd: string, caps: OpencodeCapabilities): Promise<string> {
    const existing = this.liveSessions.get(sessionId);
    if (existing) return existing;

    const isPlaceholder = !sessionId || isLogicalSessionId(sessionId);
    if (!isPlaceholder && caps.loadSession) {
      try {
        const loaded = await this.sendRpc("session/load", { sessionId, cwd, mcpServers: [] }, SESSION_RPC_TIMEOUT_MS);
        this.storeSessionConfig(sessionId, loaded);
        this.liveSessions.set(sessionId, sessionId);
        return sessionId;
      } catch (error) {
        if (!isUnrecoverableMissingSessionError(error, sessionId)) {
          throw error;
        }
      }
    }

    const created = await this.sendRpc("session/new", { cwd, mcpServers: [] }, SESSION_RPC_TIMEOUT_MS) as Record<string, unknown> | undefined;
    const acpSessionId = created && typeof created.sessionId === "string" && created.sessionId.trim()
      ? created.sessionId.trim()
      : "";
    if (!acpSessionId) {
      throw new Error("OpenCode ACP did not return a sessionId from session/new.");
    }
    this.storeSessionConfig(acpSessionId, created);
    this.liveSessions.set(sessionId, acpSessionId);
    this.liveSessions.set(acpSessionId, acpSessionId);
    return acpSessionId;
  }

  private async applySessionConfig(
    acpSessionId: string,
    desired: { model?: string; effort?: string },
    strictEffort: boolean,
  ): Promise<void> {
    const getOption = (idOrCategory: string): SessionConfigOption | undefined => {
      const opts = this.sessionConfigOptions.get(acpSessionId) ?? [];
      return opts.find((o) => o.id === idOrCategory || o.category === idOrCategory);
    };

    if (desired.model) {
      const modelOpt = getOption("model");
      const configId = modelOpt?.id ?? "model";
      if (modelOpt?.currentValue !== desired.model) {
        const updated = await this.sendRpc("session/set_config_option", {
          sessionId: acpSessionId,
          configId,
          value: desired.model,
        }, SESSION_RPC_TIMEOUT_MS);
        this.storeSessionConfig(acpSessionId, updated);
      }
    }

    const effortOpt = getOption("effort") ?? getOption("thought_level");
    if (effortOpt) {
      const targetEffort = desired.effort
        ?? (effortOpt.options.some((o) => o.value === "default") ? "default" : undefined);
      if (targetEffort && effortOpt.currentValue !== targetEffort) {
        const supported = effortOpt.options.length === 0 || effortOpt.options.some((o) => o.value === targetEffort);
        if (!supported) {
          if (strictEffort) {
            const available = effortOpt.options.map((o) => o.value).join(", ");
            throw new Error(`Invalid model selection: OpenCode effort "${targetEffort}" is not supported (available: ${available})`);
          }
        } else {
          const updated = await this.sendRpc("session/set_config_option", {
            sessionId: acpSessionId,
            configId: effortOpt.id,
            value: targetEffort,
          }, SESSION_RPC_TIMEOUT_MS);
          this.storeSessionConfig(acpSessionId, updated);
        }
      }
    }
  }

  private async buildPromptBlocks(input: CodexUserMessageInput, caps: OpencodeCapabilities): Promise<Array<Record<string, unknown>>> {
    const parts: string[] = [];
    if (input.instructions) {
      parts.push(`[System Instructions]\n${input.instructions}\n[End Instructions]`);
    }
    parts.push(prependPrivateTurnInstructions(input.text, input.turnInstructions));

    const blocks: Array<Record<string, unknown>> = [];
    const imageBlocks: Array<Record<string, unknown>> = [];

    for (const file of input.files) {
      parts.push(`Attachment: ${file}`);
      if (!caps.imagePrompt) continue;
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_INLINE_IMAGE_BYTES) continue;
        const mimeType = await detectImageMediaTypeFromFile(file);
        if (!mimeType) continue;
        const data = (await readFile(file)).toString("base64");
        imageBlocks.push({ type: "image", mimeType, data });
      } catch {
        // Non-image or unreadable attachment; path text still included above.
      }
    }

    blocks.push({ type: "text", text: parts.join("\n") });
    blocks.push(...imageBlocks);
    return blocks;
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput): Promise<CodexAdapterResponse> {
    const cwd = input.workspaceOverride || this.options.workspacePath || process.cwd();
    const turnConfig = await this.loadTurnConfig(input);

    let caps: OpencodeCapabilities;
    let acpSessionId: string;
    try {
      caps = await this.ensureReady(cwd, {
        assertBeforeChildSpawn: input.assertBeforeChildSpawn,
        extraEnv: input.extraEnv,
      });
      acpSessionId = await this.resolveAcpSession(sessionId, cwd, caps);
      await this.applySessionConfig(
        acpSessionId,
        { model: turnConfig.model, effort: turnConfig.effort },
        Boolean(input.engineOverride?.effort),
      );
    } catch (error) {
      input.onPreInputStartupFailure?.(error);
      throw error;
    }

    await input.onEngineEvent?.({ type: "session", sessionId: acpSessionId });
    const promptBlocks = await this.buildPromptBlocks(input, caps);

    input.assertBeforeInputCommit?.();
    if (input.abortSignal?.aborted) {
      throw new EngineTurnCancelledError("Turn cancelled before prompt dispatch.");
    }

    const turn: ActiveTurn = {
      acpSessionId,
      text: "",
      onProgress: input.onProgress,
      onEngineEvent: input.onEngineEvent,
      onApprovalRequest: input.onApprovalRequest,
      approvalMode: turnConfig.approvalMode,
      abortSignal: input.abortSignal,
      toolNames: new Map(),
    };
    this.activeTurns.set(acpSessionId, turn);

    let aborted = false;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      aborted = true;
      try {
        this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
      } catch {}
      cancelTimer = setTimeout(() => {
        const child = this.child;
        if (child && this.activeTurns.get(acpSessionId) === turn) {
          this.failAllPending(new EngineTurnCancelledError("OpenCode turn cancelled."));
          this.resetProcess();
          void this.terminateChild(child).catch(() => undefined);
        }
      }, CANCEL_GRACE_MS);
      cancelTimer.unref();
    };
    input.abortSignal?.addEventListener("abort", onAbort, { once: true });

    const inactivityMs = input.disableRuntimeTimeout
      ? null
      : (this.options.inactivityTimeoutMs === undefined ? ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS : this.options.inactivityTimeoutMs);
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    const resetInactivity = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (inactivityMs === null || inactivityMs <= 0) return;
      inactivityTimer = setTimeout(() => {
        if (this.activeTurns.get(acpSessionId) !== turn) return;
        try {
          this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
        } catch {}
        this.failAllPending(new OpencodeAcpRpcError(`OpenCode ACP inactive for ${Math.round(inactivityMs / 1000)}s.`, { isTimeout: true }));
      }, inactivityMs);
      inactivityTimer.unref();
    };
    turn.resetInactivity = resetInactivity;
    resetInactivity();

    try {
      input.onEngineInputCommitted?.();
      const timeoutMs = input.disableRuntimeTimeout ? null : this.turnRuntimeLimitMs;
      const response = await this.sendRpc("session/prompt", {
        sessionId: acpSessionId,
        prompt: promptBlocks,
      }, timeoutMs) as Record<string, unknown> | undefined;

      const usage = parsePromptUsage(response?.usage, turn.costUsd);
      if (aborted || response?.stopReason === "cancelled") {
        throw withFailedTurnUsage(new EngineTurnCancelledError("OpenCode turn cancelled."), usage);
      }

      const fallbackText = response && typeof response.text === "string" ? response.text : "";
      const finalText = (turn.text || fallbackText).trim() || `Session ${acpSessionId} completed.`;
      return {
        text: finalText,
        sessionId: acpSessionId !== sessionId ? acpSessionId : undefined,
        ...(usage ? { usage } : {}),
      };
    } catch (error) {
      if (aborted && !(error instanceof EngineTurnCancelledError)) {
        throw withFailedTurnUsage(new EngineTurnCancelledError("OpenCode turn cancelled."), parsePromptUsage(undefined, turn.costUsd));
      }
      throw error;
    } finally {
      if (cancelTimer) clearTimeout(cancelTimer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
      input.abortSignal?.removeEventListener("abort", onAbort);
      if (this.activeTurns.get(acpSessionId) === turn) {
        this.activeTurns.delete(acpSessionId);
      }
    }
  }

  async listExternalSessions(input?: { cwd?: string; limit?: number }): Promise<ExternalSessionInfo[]> {
    const cwd = input?.cwd || this.options.workspacePath || process.cwd();
    const caps = await this.ensureReady(cwd);
    if (!caps.listSessions) return [];
    const response = await this.sendRpc("session/list", { cwd }, SESSION_RPC_TIMEOUT_MS) as Record<string, unknown> | undefined;
    const rawSessions = Array.isArray(response?.sessions) ? response.sessions : [];
    const limit = input?.limit && input.limit > 0 ? input.limit : 50;
    const sessions: ExternalSessionInfo[] = [];
    for (const item of rawSessions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const sid = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
      if (!sid) continue;
      sessions.push({
        sessionId: sid,
        cwd: typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : cwd,
        ...(typeof rec.title === "string" && rec.title.trim() ? { title: rec.title.trim() } : {}),
        ...(typeof rec.updatedAt === "string" && rec.updatedAt.trim() ? { updatedAt: rec.updatedAt.trim() } : {}),
      });
      if (sessions.length >= limit) break;
    }
    return sessions;
  }

  async validateExternalSession(
    sessionId: string,
    input?: { workspaceOverride?: string },
  ): Promise<ExternalSessionInfo | void> {
    const trimmed = sessionId.trim();
    if (!trimmed) throw new Error("OpenCode session ID is empty.");
    const cwd = input?.workspaceOverride || this.options.workspacePath || process.cwd();
    const caps = await this.ensureReady(cwd);
    if (caps.listSessions) {
      const sessions = await this.listExternalSessions({ cwd, limit: 200 });
      const found = sessions.find((s) => s.sessionId === trimmed);
      if (found) return found;
    }
    if (caps.loadSession) {
      const loaded = await this.sendRpc("session/load", { sessionId: trimmed, cwd, mcpServers: [] }, SESSION_RPC_TIMEOUT_MS);
      this.storeSessionConfig(trimmed, loaded);
      this.liveSessions.set(trimmed, trimmed);
      return { sessionId: trimmed, cwd };
    }
    throw new Error(`OpenCode session "${trimmed}" could not be validated.`);
  }

  async restartSession(
    _sessionId: string,
    options?: EngineSessionRestartOptions,
  ): Promise<EngineSessionRestartResult> {
    const child = this.child;
    if (!child) return { outcome: "not_running" };
    if (options?.beforeStop) await options.beforeStop();
    if (this.activeTurns.size > 0) return { outcome: "busy" };
    this.failAllPending(new Error("OpenCode ACP session restarted."));
    this.resetProcess();
    let confirmed = false;
    const wait = this.terminateChild(child).then((ok) => {
      confirmed = ok;
    });
    this.restartPromise = wait;
    try {
      await wait;
    } finally {
      if (this.restartPromise === wait) this.restartPromise = undefined;
    }
    return { outcome: confirmed ? "closed" : "exit_unconfirmed" };
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    const child = this.child;
    this.failAllPending(new Error("OpenCode ACP adapter destroyed."));
    this.resetProcess();
    if (child) {
      await this.terminateChild(child).catch(() => undefined);
    }
  }
}
