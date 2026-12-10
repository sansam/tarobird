import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { createBotSchema } from "../src/client-protocol/bots.js";
import { quotaEngineSchema } from "../src/client-protocol/engine-quota.js";
import { hostEngineSchema } from "../src/client-protocol/engine-settings.js";
import { GrokAcpAdapter, type GrokChildProcess, type SpawnGrok } from "../src/codex/grok-acp-adapter.js";
import { readGrokModelConfig } from "../src/codex/grok-models.js";
import { resolveEngineRuntime, readInstanceRuntimeConfig } from "../src/core/engine-factory.js";
import { resolveGrokExecutable } from "../src/runtime/grok-executable.js";
import { modelCatalog } from "../src/runtime/model-catalog.js";
import { resolveApprovalModeForEngine } from "../src/state/approval-mode.js";
import { applyEngineSelection, getEngineEffortValidationError } from "../src/state/instance-config.js";
import { defaultPermission, permissionOptions } from "../src/state/permission-options.js";

class FakeGrokProcess extends EventEmitter {
  pid = 42424;
  killed = false;
  exitCode: number | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  readonly sent: Array<Record<string, unknown>> = [];
  private stdinBuf = "";

  constructor(
    private readonly onMessage: (msg: Record<string, unknown>, proc: FakeGrokProcess) => void,
    readonly authMethods: Array<{ id: string }> = [{ id: "xai.api_key" }, { id: "cached_token" }],
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinBuf += chunk.toString();
      let nl = this.stdinBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdinBuf.slice(0, nl).trim();
        this.stdinBuf = this.stdinBuf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>;
          this.sent.push(msg);
          this.onMessage(msg, this);
        }
        nl = this.stdinBuf.indexOf("\n");
      }
    });
  }

  emitJson(payload: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(payload) + "\n");
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", 0, "SIGTERM");
    this.emit("close", 0, "SIGTERM");
    return true;
  }
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tarobird-grok-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

function fakeSpawn(
  onMessage: (msg: Record<string, unknown>, proc: FakeGrokProcess) => void,
  authMethods?: Array<{ id: string }>,
  onSpawn?: (args: string[], env: NodeJS.ProcessEnv) => void,
): { spawnFn: SpawnGrok; getProc: () => FakeGrokProcess | undefined } {
  let proc: FakeGrokProcess | undefined;
  return {
    getProc: () => proc,
    spawnFn: (command, args, options) => {
      expect(command).toBe("grok");
      expect(args).toEqual(["--no-auto-update", "agent", "stdio"]);
      onSpawn?.(args, options.env ?? {});
      proc = new FakeGrokProcess(onMessage, authMethods);
      return proc as unknown as GrokChildProcess;
    },
  };
}

const initializeResult = (authMethods: Array<{ id: string }> = [{ id: "xai.api_key" }, { id: "cached_token" }]) => ({
  protocolVersion: 1,
  agentInfo: { name: "Grok", version: "1.0" },
  authMethods,
  agentCapabilities: {
    loadSession: true,
    modelSelection: true,
    models: [{ id: "grok-build", label: "Grok Build" }],
  },
});

describe("Grok engine wiring", () => {
  it("accepts grok across protocol schemas, config and permission surfaces", async () => {
    expect(hostEngineSchema.safeParse("grok").success).toBe(true);
    expect(quotaEngineSchema.safeParse("grok").success).toBe(true);
    expect(createBotSchema.safeParse({
      requestId: "req_grok_1", name: "Grok Bot", engine: "grok", model: "grok-build", effort: "",
      permission: "normal", workspace: "",
    }).success).toBe(true);
    expect(resolveEngineRuntime("grok", "normal")).toBe("acp");
    expect(defaultPermission("grok")).toBe("normal");
    expect(permissionOptions("grok").map(option => option.id)).toEqual(["normal", "bypass"]);
    expect(resolveApprovalModeForEngine("grok", "full-auto")).toBe("normal");
    expect(getEngineEffortValidationError("grok", "high")).toBeTruthy();

    const config: Record<string, unknown> = { engine: "codex", effort: "xhigh", approvalMode: "full-auto" };
    applyEngineSelection(config, "grok");
    expect(config.engine).toBe("grok");
    expect(config.effort).toBeUndefined();
    expect(config.approvalMode).toBe("normal");

    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "grok", approvalMode: "normal" }));
    expect((await readInstanceRuntimeConfig(configPath)).engine).toBe("grok");
  });

  it("resolves an explicit Grok executable without falling back to the workspace", () => {
    expect(resolveGrokExecutable({ GROK_EXECUTABLE: '"/opt/grok/bin/grok"' }, "linux")).toBe("/opt/grok/bin/grok");
    expect(resolveGrokExecutable({}, "linux")).toBeTruthy();
  });
});

describe("Grok model catalog", () => {
  it("reads declared models and honors hidden/disabled entries and the default", async () => {
    const home = await makeTempDir();
    await writeFile(path.join(home, "config.toml"), [
      "[models]",
      'default = "grok-4.7"',
      'hidden_models = ["grok-4.6"]',
      'disabled_models = ["grok-build"]',
      "",
      "[model.custom]",
      'name = "My Grok"',
      "",
    ].join("\n"));
    const config = await readGrokModelConfig({ GROK_HOME: home });
    expect(config.defaultModel).toBe("grok-4.7");
    expect(config.models.map(model => model.id)).toEqual(["grok-4.7", "custom"]);
    expect(config.models.find(model => model.id === "custom")?.label).toBe("My Grok");
    const catalog = await modelCatalog("grok", { GROK_HOME: home });
    expect(catalog[0]).toEqual({ id: "", efforts: [""] });
  });

  it("falls back to the built-in choices when config is absent and never leaks secrets", async () => {
    const home = await makeTempDir();
    const env = { GROK_HOME: home, XAI_API_KEY: "secret-should-not-appear" };
    const config = await readGrokModelConfig(env);
    expect(config.models.map(model => model.id)).toEqual(["grok-build", "grok-4.7", "grok-4.6"]);
    expect(JSON.stringify(config)).not.toContain("secret-should-not-appear");
  });
});

describe("Grok ACP adapter", () => {
  it("authenticates with XAI_API_KEY, selects a model and streams a turn", async () => {
    const dir = await makeTempDir();
    let authenticated: Record<string, unknown> | undefined;
    const { spawnFn, getProc } = fakeSpawn((msg, proc) => {
      if (msg.method === "initialize") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: initializeResult() });
      else if (msg.method === "authenticate") {
        authenticated = msg.params;
        proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/new") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_grok_1" } });
      else if (msg.method === "session/set_model") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/prompt") {
        proc.emitJson({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses_grok_1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Hello" } } } });
        proc.emitJson({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses_grok_1", update: { sessionUpdate: "agent_message_chunk", content: { text: " from Grok" } } } });
        proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }, undefined, (_args, env) => {
      expect(env.XAI_API_KEY).toBe("test-key");
      expect(env.GROK_DISABLE_AUTOUPDATER).toBe("1");
      expect(env.GROK_HOME).toBe(path.join(dir, ".grok"));
    });

    const adapter = new GrokAcpAdapter("grok", {
      workspacePath: dir,
      childEnv: { XAI_API_KEY: "test-key", HOME: dir },
      model: "grok-build",
      spawnFn,
      killProcessTreeFn: () => { getProc()?.kill(); },
    });
    const progress: string[] = [];
    const reply = await adapter.sendUserMessage("tarobot-7", {
      text: "hi", files: [], onProgress: text => progress.push(text),
    });
    expect(authenticated).toMatchObject({ methodId: "xai.api_key" });
    expect(getProc()?.sent.map(message => message.method)).toEqual([
      "initialize", "authenticate", "session/new", "session/set_model", "session/prompt",
    ]);
    expect(reply.text).toBe("Hello from Grok");
    expect(progress).toEqual(["Hello", "Hello from Grok"]);
    await adapter.destroy();
  });

  it("fails closed with sign-in guidance when Grok has no auth method available", async () => {
    const dir = await makeTempDir();
    const { spawnFn } = fakeSpawn((msg, proc) => {
      if (msg.method === "initialize") {
        proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: initializeResult([{ id: "xai.api_key" }]) });
      }
    });
    const adapter = new GrokAcpAdapter("grok", { workspacePath: dir, childEnv: { HOME: dir }, spawnFn });
    await expect(adapter.sendUserMessage("tarobot-8", { text: "hi", files: [] }))
      .rejects.toThrow(/grok login.*XAI_API_KEY/);
  });

  it("bridges Grok permission requests to the owner's approval card", async () => {
    const dir = await makeTempDir();
    let answered: Record<string, unknown> | undefined;
    const { spawnFn, getProc } = fakeSpawn((msg, proc) => {
      if (msg.method === "initialize") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: initializeResult() });
      else if (msg.method === "authenticate") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/new") proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_grok_approval" } });
      else if (msg.method === "session/prompt") {
        proc.emitJson({
          jsonrpc: "2.0", id: "perm-1", method: "session/request_permission",
          params: {
            sessionId: "ses_grok_approval",
            toolCall: { title: "Bash(ls)", rawInput: { command: "ls" } },
            options: [
              { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject-once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
        const timer = setTimeout(() => proc.emitJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", text: "done" } }), 20);
        void timer;
      }
    });
    const adapter = new GrokAcpAdapter("grok", {
      workspacePath: dir,
      childEnv: { XAI_API_KEY: "test-key", HOME: dir },
      spawnFn,
      killProcessTreeFn: () => { getProc()?.kill(); },
      configPath: path.join(dir, "config.json"),
    });
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "grok", approvalMode: "normal" }));
    const reply = await adapter.sendUserMessage("tarobot-9", {
      text: "run ls", files: [],
      onApprovalRequest: async (request) => {
        expect(request.engine).toBe("grok");
        expect(request.toolName).toBe("Bash(ls)");
        return { behavior: "allow", scope: "once" };
      },
    });
    answered = getProc()?.sent.find(message => "id" in message && message.id === "perm-1");
    expect(answered).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    expect(reply.text).toBe("done");
    await adapter.destroy();
  });
});
