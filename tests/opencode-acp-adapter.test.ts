import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EngineTurnCancelledError,
  failedTurnUsage,
  type EngineApprovalRequest,
  type EngineStreamEvent,
} from "../src/codex/adapter.js";
import { OpencodeAcpAdapter, type OpencodeChildProcess, type SpawnOpencode } from "../src/codex/opencode-acp-adapter.js";
import { createBotSchema } from "../src/client-protocol/bots.js";
import { hostEngineSchema } from "../src/client-protocol/engine-settings.js";
import { quotaEngineSchema } from "../src/client-protocol/engine-quota.js";
import { readInstanceRuntimeConfig, resolveEngineRuntime } from "../src/core/engine-factory.js";
import { readEngineCapabilities } from "../src/runtime/bot-capabilities.js";
import { opencodeConfigDir, opencodeDataDir, resolveOpencodeExecutable } from "../src/runtime/opencode-executable.js";
import { parseOpencodeModelsOutput } from "../src/runtime/opencode-model-discovery.js";
import { resolveApprovalModeForEngine } from "../src/state/approval-mode.js";
import { applyEngineSelection, getEngineEffortValidationError, readValidatedConfigFile } from "../src/state/instance-config.js";
import { currentPermission, defaultPermission, permissionOptions } from "../src/state/permission-options.js";

class FakeOpencodeProcess extends EventEmitter {
  pid = 42424;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  readonly sent: Array<Record<string, unknown>> = [];
  private stdinBuf = "";

  constructor(private readonly onMessage: (msg: Record<string, unknown>, proc: FakeOpencodeProcess) => void) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinBuf += chunk.toString();
      let nl = this.stdinBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdinBuf.slice(0, nl).trim();
        this.stdinBuf = this.stdinBuf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          this.sent.push(parsed);
          this.onMessage(parsed, this);
        }
        nl = this.stdinBuf.indexOf("\n");
      }
    });
  }

  emitJson(payload: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(payload) + "\n");
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    this.signalCode = signal;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", 0, signal);
    this.emit("close", 0, signal);
    return true;
  }
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tarobird-opencode-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("OpenCode executable and model parsing", () => {
  it("resolves explicit OPENCODE_EXECUTABLE and XDG config/data directories", () => {
    expect(resolveOpencodeExecutable({ OPENCODE_EXECUTABLE: '"/custom/bin/opencode"' }, "linux")).toBe("/custom/bin/opencode");
    expect(opencodeConfigDir({ OPENCODE_CONFIG_DIR: "/etc/opencode-custom" }, "/home/example", "linux")).toBe("/etc/opencode-custom");
    expect(opencodeConfigDir({ XDG_CONFIG_HOME: "/home/example/.xdg" }, "/home/example", "linux")).toBe("/home/example/.xdg/opencode");
    expect(opencodeConfigDir({}, "/home/example", "linux")).toBe("/home/example/.config/opencode");
    expect(opencodeDataDir({ XDG_DATA_HOME: "/home/example/.data" }, "/home/example", "linux")).toBe("/home/example/.data/opencode");
    expect(opencodeDataDir({}, "/home/example", "linux")).toBe("/home/example/.local/share/opencode");
  });

  it("parses opencode models output into provider/model choices", () => {
    const output = [
      "\x1b[32mopencode/big-pickle\x1b[0m",
      "anthropic/claude-sonnet-4-5",
      "openrouter/openai/gpt-5.4",
      "opencode/big-pickle",
      "not-a-model-line",
      "",
    ].join("\n");
    const parsed = parseOpencodeModelsOutput(output);
    expect(parsed.map((m) => m.id)).toEqual([
      "opencode/big-pickle",
      "anthropic/claude-sonnet-4-5",
      "openrouter/openai/gpt-5.4",
    ]);
    expect(parsed[0]).toMatchObject({
      id: "opencode/big-pickle",
      provider: "opencode",
      modelId: "big-pickle",
      label: "big-pickle · opencode",
    });
    expect(parsed[0]!.efforts).toEqual(["", "low", "medium", "high", "xhigh", "max"]);
    expect(parsed[2]).toMatchObject({
      provider: "openrouter",
      modelId: "openai/gpt-5.4",
    });
  });
});

describe("OpenCode config, permissions, protocol and capabilities", () => {
  it("accepts opencode across protocol schemas and rejects dispatcher role", () => {
    expect(hostEngineSchema.safeParse("opencode").success).toBe(true);
    expect(quotaEngineSchema.safeParse("opencode").success).toBe(true);
    expect(createBotSchema.safeParse({
      requestId: "req_opencode_1",
      name: "OpenCode Bot",
      engine: "opencode",
      model: "anthropic/claude-sonnet-4-5",
      effort: "high",
      permission: "bypass",
      workspace: "",
    }).success).toBe(true);
    expect(createBotSchema.safeParse({
      requestId: "req_opencode_2",
      name: "OpenCode Dispatcher",
      engine: "opencode",
      model: "",
      effort: "",
      role: "dispatcher",
    }).success).toBe(false);
  });

  it("handles approval modes, permissions, effort validation, and runtime resolution", async () => {
    expect(defaultPermission("opencode")).toBe("bypass");
    expect(permissionOptions("opencode").map((o) => o.id)).toEqual(["bypass", "normal"]);
    expect(resolveApprovalModeForEngine("opencode", "full-auto")).toBe("normal");
    expect(resolveApprovalModeForEngine("opencode", "bypass")).toBe("bypass");
    expect(currentPermission("opencode", { approvalMode: "normal" })).toBe("normal");
    expect(getEngineEffortValidationError("opencode", "high")).toBeUndefined();
    expect(getEngineEffortValidationError("opencode", "ultra")).toBeTruthy();
    expect(resolveEngineRuntime("opencode", "bypass")).toBe("acp");

    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.json");
    const cfg: Record<string, unknown> = { engine: "codex", effort: "xhigh", approvalMode: "full-auto" };
    applyEngineSelection(cfg, "opencode");
    expect(cfg.engine).toBe("opencode");
    expect(cfg.effort).toBeUndefined();
    expect(cfg.approvalMode).toBe("normal");
    await writeFile(configPath, JSON.stringify(cfg));
    const parsed = await readValidatedConfigFile(configPath, { forExecution: true });
    expect(parsed.engine).toBe("opencode");
    const runtimeCfg = await readInstanceRuntimeConfig(configPath);
    expect(runtimeCfg.engine).toBe("opencode");
    expect(runtimeCfg.approvalMode).toBe("normal");
  });

  it("scans OpenCode MCP and skills metadata via readEngineCapabilities", async () => {
    const home = await makeTempDir();
    const configDir = path.join(home, ".config", "opencode");
    await mkdir(path.join(configDir, "skills", "demo-skill"), { recursive: true });
    await writeFile(path.join(configDir, "opencode.json"), JSON.stringify({
      mcp: {
        docs: { type: "http", url: "https://example.invalid/mcp" },
      },
    }));
    await writeFile(
      path.join(configDir, "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo OpenCode skill\n---\nBody\n",
    );
    const caps = await readEngineCapabilities("opencode", { env: { HOME: home } });
    expect(caps.engine).toBe("opencode");
    expect(caps.entries.some((e) => e.kind === "mcp" && e.name === "docs")).toBe(true);
    expect(caps.entries.some((e) => e.kind === "skill" && e.name === "demo-skill")).toBe(true);
  });
});

describe("OpencodeAcpAdapter", () => {
  it("streams text, thinking, tools, diffs, plan, usage, commands, and applies model/effort config", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({
      engine: "opencode",
      approvalMode: "bypass",
      model: "opencode/big-pickle",
      effort: "high",
    }));

    let fakeProc: FakeOpencodeProcess | undefined;
    const spawnFn: SpawnOpencode = (_cmd, args) => {
      expect(args).toEqual(["acp"]);
      fakeProc = new FakeOpencodeProcess((msg, proc) => {
        if (msg.method === "initialize") {
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, embeddedContext: true },
                sessionCapabilities: { list: {}, fork: {}, delete: {} },
              },
              agentInfo: { name: "OpenCode", version: "2.4.4" },
            },
          });
        } else if (msg.method === "session/new") {
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "ses_live_1",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "opencode-go/default",
                  options: [{ value: "opencode/big-pickle", name: "Big Pickle" }],
                },
                {
                  id: "effort",
                  category: "thought_level",
                  currentValue: "default",
                  options: [{ value: "default" }, { value: "low" }, { value: "high" }, { value: "max" }],
                },
              ],
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "review", description: "Review changes" }],
              },
            },
          });
        } else if (msg.method === "session/set_config_option") {
          const p = msg.params as { configId: string; value: string };
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: p.configId === "model" ? p.value : "opencode/big-pickle",
                  options: [{ value: "opencode/big-pickle" }],
                },
                {
                  id: "effort",
                  category: "thought_level",
                  currentValue: p.configId === "effort" ? p.value : "default",
                  options: [{ value: "default" }, { value: "low" }, { value: "high" }, { value: "max" }],
                },
              ],
            },
          });
        } else if (msg.method === "session/prompt") {
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning..." } },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: {
                sessionUpdate: "plan",
                entries: [{ content: "Inspect code", status: "completed" }, { content: "Write fix", status: "in_progress" }],
              },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call_1",
                name: "shell",
                title: "shell",
                rawInput: { command: "echo ok" },
              },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_1",
                status: "completed",
                title: "echo ok",
                content: [
                  { type: "content", content: { type: "text", text: "ok\n" } },
                  { type: "diff", path: "a.txt", oldText: "old\n", newText: "new\n" },
                ],
                rawOutput: { metadata: { exit: 0, truncated: false } },
              },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world!" } },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "ses_live_1",
              update: { sessionUpdate: "usage_update", used: 4200, size: 200000, cost: { amount: 0.012, currency: "USD" } },
            },
          });
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 1000, outputTokens: 25, cachedReadTokens: 400 },
            },
          });
        }
      });
      return fakeProc as unknown as OpencodeChildProcess;
    };

    const adapter = new OpencodeAcpAdapter("opencode", {
      workspacePath: dir,
      configPath,
      spawnFn,
      killProcessTreeFn: () => { fakeProc?.kill(); },
    });

    const events: EngineStreamEvent[] = [];
    const progress: string[] = [];
    const handle = await adapter.createSession(123);
    const response = await adapter.sendUserMessage(handle.sessionId, {
      text: "Say hello",
      files: [],
      onProgress: (p) => progress.push(p),
      onEngineEvent: (ev) => { events.push(ev); },
    });

    expect(response.text).toBe("Hello world!");
    expect(response.sessionId).toBe("ses_live_1");
    expect(response.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 25,
      cachedTokens: 400,
      costUsd: 0.012,
    });
    expect(progress).toEqual(["Hello ", "Hello world!"]);
    expect(adapter.hasReceivedAdvertisedCommands()).toBe(true);
    expect(adapter.advertisedCommands()).toEqual([{ name: "review", description: "Review changes" }]);
    expect(await adapter.getContextUsage("ses_live_1")).toEqual({
      pressureTokens: 4200,
      contextWindow: 200000,
    });

    const configCalls = fakeProc!.sent.filter((m) => m.method === "session/set_config_option");
    expect(configCalls.map((m) => m.params)).toEqual([
      { sessionId: "ses_live_1", configId: "model", value: "opencode/big-pickle" },
      { sessionId: "ses_live_1", configId: "effort", value: "high" },
    ]);

    const toolResult = events.find((e) => e.type === "tool_result");
    expect(toolResult).toMatchObject({
      type: "tool_result",
      toolName: "echo ok",
      toolUseId: "call_1",
      output: "ok\n",
      exitCode: 0,
      truncated: false,
      isError: false,
    });
    expect(toolResult && "changes" in toolResult ? toolResult.changes?.[0]?.path : undefined).toBe("a.txt");
    expect(events.some((e) => e.type === "thinking" && e.text === "Planning..." && e.delta === true)).toBe(true);
    expect(events.some((e) => e.type === "plan_update")).toBe(true);

    await adapter.destroy();
  });

  it("handles normal-mode permission requests and strictly maps allow_once vs allow_always vs reject", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "opencode", approvalMode: "normal" }));

    let fakeProc: FakeOpencodeProcess | undefined;
    const permissionReplies: Array<Record<string, unknown>> = [];
    const spawnFn: SpawnOpencode = () => {
      fakeProc = new FakeOpencodeProcess((msg, proc) => {
        if (msg.method === "initialize") {
          proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_perm" } });
        } else if (msg.method === "session/prompt") {
          proc.emitJson({
            jsonrpc: "2.0",
            id: "perm-1",
            method: "session/request_permission",
            params: {
              sessionId: "ses_perm",
              toolCall: { toolCallId: "tc_1", title: "shell", rawInput: { command: "rm -rf /tmp/x" } },
              options: [
                { optionId: "once", kind: "allow_once", name: "Allow once" },
                { optionId: "always", kind: "allow_always", name: "Always allow shell" },
                { optionId: "reject", kind: "reject_once", name: "Reject" },
              ],
            },
          });
          setTimeout(() => {
            proc.emitJson({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: "ses_perm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } },
            });
            proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }, 20);
        } else if (msg.id === "perm-1") {
          permissionReplies.push(msg);
        }
      });
      return fakeProc as unknown as OpencodeChildProcess;
    };

    const adapter = new OpencodeAcpAdapter("opencode", {
      workspacePath: dir,
      configPath,
      spawnFn,
      killProcessTreeFn: () => { fakeProc?.kill(); },
    });

    const seenRequests: EngineApprovalRequest[] = [];
    const res = await adapter.sendUserMessage("tarobot-1", {
      text: "Run command",
      files: [],
      onApprovalRequest: async (req) => {
        seenRequests.push(req);
        return { behavior: "allow", scope: "once" };
      },
    });

    expect(res.text).toBe("Done");
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.engine).toBe("opencode");
    expect(seenRequests[0]!.approvalScopes).toEqual({ once: "once", session: "always" });
    expect(permissionReplies[0]).toEqual({
      jsonrpc: "2.0",
      id: "perm-1",
      result: { outcome: { outcome: "selected", optionId: "once" } },
    });

    await adapter.destroy();
  });

  it("cancels active turn via session/cancel and preserves failed turn usage", async () => {
    const dir = await makeTempDir();
    let fakeProc: FakeOpencodeProcess | undefined;
    let promptId: number | undefined;
    const spawnFn: SpawnOpencode = () => {
      fakeProc = new FakeOpencodeProcess((msg, proc) => {
        if (msg.method === "initialize") {
          proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_cancel" } });
        } else if (msg.method === "session/prompt") {
          promptId = msg.id as number;
        } else if (msg.method === "session/cancel" && promptId !== undefined) {
          proc.emitJson({
            jsonrpc: "2.0",
            id: promptId,
            result: { stopReason: "cancelled", usage: { inputTokens: 320, outputTokens: 12 } },
          });
        }
      });
      return fakeProc as unknown as OpencodeChildProcess;
    };

    const adapter = new OpencodeAcpAdapter("opencode", {
      workspacePath: dir,
      spawnFn,
      killProcessTreeFn: () => { fakeProc?.kill(); },
    });

    const controller = new AbortController();
    const promise = adapter.sendUserMessage("tarobot-cancel", {
      text: "Long task",
      files: [],
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);

    const err = await promise.catch((e) => e);
    expect(err).toBeInstanceOf(EngineTurnCancelledError);
    expect(failedTurnUsage(err)).toEqual({ inputTokens: 320, outputTokens: 12 });
    expect(fakeProc!.sent.some((m) => m.method === "session/cancel")).toBe(true);

    await adapter.destroy();
  });

  it("lists external sessions, validates sessions, and restarts cleanly", async () => {
    const dir = await makeTempDir();
    let fakeProc: FakeOpencodeProcess | undefined;
    const spawnFn: SpawnOpencode = () => {
      fakeProc = new FakeOpencodeProcess((msg, proc) => {
        if (msg.method === "initialize") {
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            },
          });
        } else if (msg.method === "session/list") {
          proc.emitJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessions: [
                { sessionId: "ses_ext_1", cwd: dir, title: "Refactor API", updatedAt: "2026-12-06T00:00:00Z" },
              ],
            },
          });
        }
      });
      return fakeProc as unknown as OpencodeChildProcess;
    };

    const adapter = new OpencodeAcpAdapter("opencode", {
      workspacePath: dir,
      spawnFn,
      killProcessTreeFn: vi.fn(() => { fakeProc?.kill(); }),
    });

    const listed = await adapter.listExternalSessions({ cwd: dir, limit: 10 });
    expect(listed).toEqual([
      { sessionId: "ses_ext_1", cwd: dir, title: "Refactor API", updatedAt: "2026-12-06T00:00:00Z" },
    ]);
    const validated = await adapter.validateExternalSession("ses_ext_1", { workspaceOverride: dir });
    expect(validated?.sessionId).toBe("ses_ext_1");

    const restart = await adapter.restartSession("ses_ext_1");
    expect(restart).toEqual({ outcome: "closed" });
    expect(await adapter.restartSession("ses_ext_1")).toEqual({ outcome: "not_running" });

    await adapter.destroy();
  });
});
