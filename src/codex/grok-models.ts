import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { grokHome } from "../runtime/grok-executable.js";

/** Built-in Grok model IDs. An empty ID follows the CLI's own default. */
export const GROK_MODEL_CHOICES = ["grok-build", "grok-4.7", "grok-4.6"] as const;
export const DEFAULT_GROK_MODEL = "";

export type GrokModelChoice = { id: string; label?: string; efforts: ("")[] };
export type GrokModelConfig = { defaultModel: string; models: GrokModelChoice[] };

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const asStringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap(item => { const v = asString(item); return v ? [v] : []; }) : [];

/**
 * Read Grok's declared model catalog. Grok stores the user catalog in
 * `$GROK_HOME/config.toml`; the project file only contributes MCP/plugins, so
 * it is read only for a locally declared model block. Nothing is executed and
 * no credentials or URLs leave this reader.
 */
export async function readGrokModelConfig(env: NodeJS.ProcessEnv, cwd?: string): Promise<GrokModelConfig> {
  const p = path;
  const files = [p.join(grokHome(env), "config.toml")];
  if (cwd && p.isAbsolute(cwd)) files.push(p.join(cwd, ".grok", "config.toml"));

  const declared = new Map<string, GrokModelChoice>();
  let configuredDefault = "";
  let hidden: string[] = [];
  let disabled: string[] = [];
  for (const file of files) {
    let data: Record<string, unknown> = {};
    try {
      const parsed = parseToml(await readFile(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const models = data.models && typeof data.models === "object" && !Array.isArray(data.models)
      ? data.models as Record<string, unknown>
      : {};
    configuredDefault = asString(models.default) ?? configuredDefault;
    hidden = [...hidden, ...asStringList(models.hidden_models)];
    disabled = [...disabled, ...asStringList(models.disabled_models)];
    // TOML `[model.<id>]` is a top-level `model` table, not a child of `[models]`.
    const custom = data.model && typeof data.model === "object" && !Array.isArray(data.model)
      ? data.model as Record<string, unknown>
      : {};
    for (const [id, value] of Object.entries(custom)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const row = value as Record<string, unknown>;
      declared.set(id, {
        id,
        ...(asString(row.name) ? { label: asString(row.name) } : {}),
        efforts: [],
      });
    }
  }

  const excluded = new Set([...hidden, ...disabled]);
  const models: GrokModelChoice[] = [];
  const seen = new Set<string>();
  for (const id of [...GROK_MODEL_CHOICES, ...declared.keys()]) {
    if (!id || seen.has(id) || excluded.has(id)) continue;
    seen.add(id);
    models.push(declared.get(id) ?? { id, efforts: [] });
  }
  const envDefault = asString(env.GROK_DEFAULT_MODEL);
  const defaultModel = envDefault ?? configuredDefault ?? DEFAULT_GROK_MODEL;
  return { defaultModel, models };
}
