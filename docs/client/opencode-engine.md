# OpenCode (`opencode`) Engine Integration

TaroBird integrates OpenCode (`opencode`) as a built-in ordinary Bot engine using OpenCode's native Agent Client Protocol server (`opencode acp`) over stdio JSON-RPC 2.0 NDJSON.

## Architecture & Entrypoints

- **Adapter**: `src/codex/opencode-acp-adapter.ts` (`OpencodeAcpAdapter` implementing `CodexAdapter`)
- **Executable discovery**: `src/runtime/opencode-executable.ts` (`resolveOpencodeExecutable`, `opencodeConfigDir`, `opencodeDataDir`)
- **Model catalog discovery**: `src/runtime/opencode-model-discovery.ts` (`discoverOpencodeModels`, `parseOpencodeModelsOutput`)
- **Factory & runtime**: `src/core/engine-factory.ts` (`engine === "opencode"`, runtime `"acp"`)
- **Backward compatibility**: `/api/bots/catalog`, `/api/settings/engines`, and `/api/engine-quotas` gate `"opencode"` behind `includeOpencode=1` so older clients with closed engine enums keep working unchanged.

## Capabilities

| TaroBird Capability | OpenCode Mapping |
| --- | --- |
| Streaming text & thinking | `session/update` (`agent_message_chunk`, `agent_thought_chunk`) with delta streaming |
| Tool execution & diffs | `tool_call` / `tool_call_update` (nested ACP `content`, `diff`, and `rawOutput.metadata` exit code / truncation) |
| Task plans | `session/update` (`plan`) -> `plan_update` |
| Model & effort selection | `opencode models` discovery (`provider/model`) + ACP `session/set_config_option` (`model`, `effort`: `low`, `medium`, `high`, `xhigh`, `max`) |
| Image & file attachments | Native ACP base64 `image` blocks when `promptCapabilities.image` is advertised, plus attachment paths |
| Permissions | `bypass` (auto-approve ACP `session/request_permission`) and `normal` (per-request owner confirmation in chat; no OS sandbox) |
| Sessions & resume | `session/new`, `session/load`, `session/list` (`listExternalSessions`, `validateExternalSession`), and `/restart` process recycle |
| Usage & context | `session/prompt` response `usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`) and `usage_update` (`used`, `size`, `cost.amount`) |
| Slash commands | `available_commands_update` -> `advertisedCommands()` |
| Capabilities scan | `opencode.json` (`mcp`), `~/.config/opencode/skills`, `workspace/.opencode/skills`, `.agents/skills` |
| Superagent dispatcher | Not supported (`opencode` is an ordinary Bot engine) |

## Executable Discovery

`resolveOpencodeExecutable` probes in order:
1. `OPENCODE_EXECUTABLE` (or Host Engine Settings path override)
2. `opencode` on `PATH`
3. Official installer location (`~/.opencode/bin/opencode`)
4. Bun / local installs (`$BUN_INSTALL/bin`, `~/.bun/bin`, `~/.local/bin`)
5. Homebrew (`/opt/homebrew/bin`, `/usr/local/bin`) and Windows `%LOCALAPPDATA%\opencode\bin` / `%APPDATA%\npm`
