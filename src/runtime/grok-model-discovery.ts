import { readGrokModelConfig, type GrokModelChoice } from "../codex/grok-models.js";

export type GrokModelDiscovery = {
  models: GrokModelChoice[];
  defaultModel: string;
  status: "ready" | "no-models" | "unavailable";
};

/**
 * Grok's model catalog is host-local metadata: the CLI's own default plus any
 * custom `[model.*]` entries in `$GROK_HOME/config.toml`. Reading it never
 * starts the agent or authenticates, so Bot creation can stay offline.
 */
export async function discoverGrokModels(env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<GrokModelDiscovery> {
  try {
    const config = await readGrokModelConfig(env, cwd);
    return {
      models: config.models,
      defaultModel: config.defaultModel,
      status: config.models.length > 0 ? "ready" : "no-models",
    };
  } catch {
    return { models: [], defaultModel: "", status: "unavailable" };
  }
}
