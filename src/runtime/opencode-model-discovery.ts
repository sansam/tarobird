import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { EffortLevel } from "../state/config-file-schema.js";
import { modelDiscoveryEnabled } from "./cli-model-discovery.js";
import { spawnEngine } from "./engine-process.js";
import { ModelDiscoveryCache } from "./model-discovery-cache.js";
import { opencodeConfigDir, resolveOpencodeExecutable } from "./opencode-executable.js";

const runExecFile = promisify(execFile);

export const OPENCODE_MODELS_TIMEOUT_MS = 10_000;
export const OPENCODE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly EffortLevel[];

export type OpencodeModelChoice = {
  id: string;
  label?: string;
  provider?: string;
  modelId?: string;
  efforts: ("" | EffortLevel)[];
};

export type OpencodeModelCatalog = {
  status: "ready" | "no-models" | "unavailable";
  models: OpencodeModelChoice[];
  defaultModel?: string;
};

const MODEL_LINE_PATTERN = /^([^\s/]+)\/(\S+)$/;

/** Parse `opencode models` stdout lines (`provider/model`). */
export function parseOpencodeModelsOutput(output: string): OpencodeModelChoice[] {
  const seen = new Set<string>();
  const models: OpencodeModelChoice[] = [];
  const cleaned = output.replace(/\x1b\[[0-9;]*m/g, "");
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length > 512 || /[\x00-\x1f\x7f]/.test(line)) continue;
    const match = line.match(MODEL_LINE_PATTERN);
    if (!match) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    const provider = match[1]!;
    const modelId = match[2]!;
    models.push({
      id: line,
      label: `${modelId} · ${provider}`,
      provider,
      modelId,
      efforts: ["", ...OPENCODE_EFFORT_LEVELS],
    });
  }
  return models;
}

/** Read OpenCode's configured default model from `opencode.json` (project or user config). */
async function readConfiguredDefaultModel(env: NodeJS.ProcessEnv, cwd?: string): Promise<string | undefined> {
  const home = (process.platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE) || os.homedir();
  const candidates: string[] = [];
  if (env.OPENCODE_CONFIG?.trim()) candidates.push(env.OPENCODE_CONFIG.trim());
  if (cwd) candidates.push(path.join(cwd, "opencode.json"));
  candidates.push(path.join(opencodeConfigDir(env, home), "opencode.json"));
  for (const file of candidates) {
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as { model?: unknown };
      if (typeof parsed.model === "string" && MODEL_LINE_PATTERN.test(parsed.model.trim())) {
        return parsed.model.trim();
      }
    } catch {
      // Missing or JSONC/unreadable config; continue to next candidate.
    }
  }
  return undefined;
}

const unavailable = (): OpencodeModelCatalog => ({ status: "unavailable", models: [] });
const cache = new ModelDiscoveryCache<OpencodeModelCatalog>();

export function discoverOpencodeModels(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  reread = false,
): Promise<OpencodeModelCatalog> {
  if (!modelDiscoveryEnabled(env)) return Promise.resolve(unavailable());
  const executable = resolveOpencodeExecutable(env);
  const key = createHash("sha256").update(JSON.stringify([executable, env, cwd])).digest("hex");
  return cache.get(key, reread, () => readOpencodeCatalog(executable, env, cwd).catch(unavailable));
}

async function readOpencodeCatalog(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<OpencodeModelCatalog> {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.TELEGRAM_BOT_TOKEN;
  delete childEnv.CCTB_SEND_TOKEN;
  const runCwd = cwd || os.tmpdir();
  let stdout: string;
  if (process.platform === "win32") {
    stdout = await new Promise<string>((resolve, reject) => {
      const child = spawnEngine(executable, ["models"], {
        env: childEnv,
        cwd: runCwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: OPENCODE_MODELS_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      let output = "";
      let length = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 512 * 1024) {
          child.kill();
          reject(new Error("opencode_models_output_limit"));
          return;
        }
        output += chunk.toString("utf8");
      });
      child.stderr?.resume();
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(output);
        else reject(new Error(`opencode_models_exit_${code ?? "null"}`));
      });
    });
  } else {
    let command = executable;
    let args = ["models"];
    if (/\.(cmd|bat)$/i.test(command)) {
      args = ["/d", "/s", "/c", command, ...args];
      command = env.ComSpec || "cmd.exe";
    } else if (/\.ps1$/i.test(command)) {
      args = ["-NoProfile", "-File", command, ...args];
      command = "pwsh";
    }
    const result = await runExecFile(command, args, {
      env: childEnv,
      cwd: runCwd,
      encoding: "utf8",
      timeout: OPENCODE_MODELS_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    stdout = result.stdout;
  }

  const models = parseOpencodeModelsOutput(stdout);
  const defaultModel = await readConfiguredDefaultModel(env, cwd);
  return {
    status: models.length > 0 ? "ready" : "no-models",
    models,
    ...(defaultModel && models.some((m) => m.id === defaultModel) ? { defaultModel } : {}),
  };
}

export function resetOpencodeModelDiscoveryForTest(): void {
  cache.clear();
}
