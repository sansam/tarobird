import os from "node:os";
import path from "node:path";
import { executableCandidates, resolveEngineExecutable } from "./engine-process.js";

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
 * Resolve OpenCode's config directory, matching upstream XDG / OPENCODE_CONFIG_DIR behavior:
 * - `OPENCODE_CONFIG_DIR` if set
 * - `$XDG_CONFIG_HOME/opencode` if set
 * - `~/.config/opencode` otherwise
 */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, homeDir = os.homedir(), platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const explicit = lookupEnv(env, "OPENCODE_CONFIG_DIR", platform)?.trim();
  if (explicit) return p.resolve(explicit);
  const xdgConfig = lookupEnv(env, "XDG_CONFIG_HOME", platform)?.trim();
  if (xdgConfig) return p.join(xdgConfig, "opencode");
  return p.join(homeDir, ".config", "opencode");
}

/**
 * Resolve OpenCode's data directory (stores `auth.json` and `opencode.db`).
 */
export function opencodeDataDir(env: NodeJS.ProcessEnv, homeDir = os.homedir(), platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const xdgData = lookupEnv(env, "XDG_DATA_HOME", platform)?.trim();
  if (xdgData) return p.join(xdgData, "opencode");
  return p.join(homeDir, ".local", "share", "opencode");
}

/**
 * Resolve the file an `opencode` launch executes. A bare command name is resolved
 * strictly through absolute PATH directories (never relative to the workspace).
 * An explicit path with a separator is returned unchanged.
 */
export function resolveOpencodeLaunchCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): string | undefined {
  const windows = platform === "win32";
  const name = command.trim().replace(/^"(.*)"$/, "$1");
  if (!name) return undefined;
  if (windows ? /[\\/]/.test(name) : name.includes("/")) return name;
  const isAbs = (file: string) => windows
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(file)
    : path.posix.isAbsolute(file);
  for (const file of executableCandidates(name, env, platform)) {
    const found = isAbs(file) ? resolveEngineExecutable(file, env, platform) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * Shared by launch, Doctor, Host engine settings, and availability checks.
 * Covers OpenCode's official install paths: explicit OPENCODE_EXECUTABLE override,
 * PATH, ~/.opencode/bin (official installer), ~/.local/bin, bun global installs
 * ($BUN_INSTALL/bin, ~/.bun/bin), Homebrew (/opt/homebrew/bin, /usr/local/bin),
 * and Windows npm / LocalAppData paths.
 */
export function resolveOpencodeExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  const windows = platform === "win32";
  const p = windows ? path.win32 : path.posix;
  const explicit = lookupEnv(env, "OPENCODE_EXECUTABLE", platform);
  if (explicit !== undefined && explicit !== "") return explicit.trim().replace(/^"(.*)"$/, "$1");
  if (resolveEngineExecutable("opencode", env, platform)) return "opencode";
  const home = resolveAbsolute(lookupEnv(env, windows ? "USERPROFILE" : "HOME", platform), platform);
  const bunInstall = resolveAbsolute(lookupEnv(env, "BUN_INSTALL", platform), platform);
  const roaming = resolveAbsolute(lookupEnv(env, "APPDATA", platform), platform)
    ?? (home && p.join(home, "AppData", "Roaming"));
  const localAppData = resolveAbsolute(lookupEnv(env, "LOCALAPPDATA", platform), platform)
    ?? (home && p.join(home, "AppData", "Local"));
  const binNames = windows ? ["opencode.exe", "opencode.cmd", "opencode.ps1"] : ["opencode"];
  const dirs = [
    ...(home ? [p.join(home, ".opencode", "bin")] : []),
    ...(bunInstall ? [p.join(bunInstall, "bin")] : []),
    ...(home ? [p.join(home, ".bun", "bin"), p.join(home, ".local", "bin")] : []),
    ...(!windows ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    ...(windows && localAppData ? [p.join(localAppData, "opencode", "bin")] : []),
    ...(windows && roaming ? [p.join(roaming, "npm")] : []),
  ];
  for (const dir of dirs) {
    for (const bin of binNames) {
      const candidate = p.join(dir, bin);
      if (resolveEngineExecutable(candidate, env, platform)) return candidate;
    }
  }
  return "opencode";
}
