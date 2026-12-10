import os from "node:os";
import path from "node:path";
import { resolveEngineExecutable } from "./engine-process.js";

function lookupEnv(env: NodeJS.ProcessEnv, key: string, platform = process.platform): string | undefined {
  if (env[key] !== undefined) return env[key];
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

function resolveAbsolute(candidate: string | undefined, platform = process.platform): string | undefined {
  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate)) return undefined;
  const windows = platform === "win32";
  const isAbs = windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(candidate) : path.posix.isAbsolute(candidate);
  return isAbs ? candidate : undefined;
}

/**
 * Grok Build keeps config, auth, sessions, skills and plugins under `GROK_HOME`
 * (`~/.grok` by default). Never write to this directory from TaroBird; the
 * adapter only reads model/selection metadata from it.
 */
export function grokHome(env: NodeJS.ProcessEnv, homeDir = os.homedir(), platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const explicit = lookupEnv(env, "GROK_HOME", platform)?.trim();
  if (explicit) return p.resolve(explicit);
  const fromEnv = resolveAbsolute(lookupEnv(env, platform === "win32" ? "USERPROFILE" : "HOME", platform), platform);
  return p.join(fromEnv ?? homeDir, ".grok");
}

/**
 * Resolve the Grok Build CLI used by the `grok` engine. Explicit
 * `GROK_EXECUTABLE` wins, then PATH, then the official installer locations.
 * A bare command name is never resolved relative to a Bot workspace.
 */
export function resolveGrokExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  const windows = platform === "win32";
  const p = windows ? path.win32 : path.posix;
  const explicit = lookupEnv(env, "GROK_EXECUTABLE", platform);
  if (explicit !== undefined && explicit !== "") return explicit.trim().replace(/^"(.*)"$/, "$1");
  if (resolveEngineExecutable("grok", env, platform)) return "grok";

  const home = resolveAbsolute(lookupEnv(env, windows ? "USERPROFILE" : "HOME", platform), platform);
  const localAppData = resolveAbsolute(lookupEnv(env, "LOCALAPPDATA", platform), platform)
    ?? (home && p.join(home, "AppData", "Local"));
  const roaming = resolveAbsolute(lookupEnv(env, "APPDATA", platform), platform)
    ?? (home && p.join(home, "AppData", "Roaming"));
  const binNames = windows ? ["grok.exe", "grok.cmd", "grok.ps1"] : ["grok"];
  const dirs = [
    ...(home ? [p.join(grokHome(env, home, platform), "bin")] : []),
    ...(home ? [p.join(home, ".local", "bin")] : []),
    ...(!windows ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    ...(windows && localAppData ? [p.join(localAppData, "Grok", "bin")] : []),
    ...(windows && roaming ? [p.join(roaming, "npm")] : []),
  ];
  for (const dir of dirs) {
    for (const bin of binNames) {
      const candidate = p.join(dir, bin);
      if (resolveEngineExecutable(candidate, env, platform)) return candidate;
    }
  }
  return "grok";
}
