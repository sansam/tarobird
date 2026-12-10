# Grok engine (TaroBird `grok` Bot)

TaroBird runs the official **Grok Build CLI** as a first-class Bot engine. It
does not reimplement the agent: Grok owns the model loop, tools, sessions and
its own login. TaroBird owns the conversation, approvals, files, budget and
cross-Bot routing, exactly as it does for Codex, Claude, Kimi and OpenCode.

## Requirements and sign-in

- Install the Grok CLI (`curl -fsSL https://x.ai/cli/install.sh | bash`, or the
  official PowerShell installer on Windows) under the same OS account that
  runs the TaroBird Host.
- Sign in on that Host with `grok login`, or set `XAI_API_KEY` in the Host
  process environment. The ACP handshake selects `xai.api_key` when a key is
  present and `cached_token` otherwise; if neither is available, the turn
  fails with sign-in guidance instead of starting an unauthenticated session.
- `grok --version` should work in the Host's own terminal before creating the
  Bot. Detecting the executable does not prove login, quota or model access.

`GROK_EXECUTABLE` overrides the program path (the same override appears in
Settings → Engine programs, `tarobot engines status|set|reset` and `tarobot
doctor`). `GROK_HOME` overrides Grok's config/auth/session directory; the
default is `~/.grok`. TaroBird only reads model metadata from that directory.

## Transport and lifecycle

`GrokAcpAdapter` spawns:

```
grok --no-auto-update agent stdio
```

`--no-auto-update` keeps background Bot turns from triggering the CLI's
interactive self-updater; `GROK_DISABLE_AUTOUPDATER=1` is set for the child for
the same reason. The adapter speaks ACP JSON-RPC 2.0 over NDJSON stdio:

1. `initialize` (ACP v1) with client file/terminal capabilities.
2. `authenticate` with `xai.api_key` or `cached_token` (an agent that
   authenticates implicitly and rejects this method is tolerated).
3. `session/new` on first use, or `session/load` for an existing native
   session when Grok advertises it. A missing session is the only case that
   falls back to a new session; auth, transport, cancellation and timeout
   errors never silently rebind a Bot to a different session.
4. `session/set_model` when the Bot has an explicit model and Grok advertises
   model selection.
5. `session/prompt`, with `session/update` chunks streamed into TaroBird's
   reply, thinking and tool events, and `session/cancel` on turn abort.

`session/request_permission` is bridged to the owner's ordinary approval card:
`allow_once` becomes a one-time approval, and a uniquely named `allow_always`
option may be granted for the session. `normal` always asks the owner; `bypass`
auto-allows; every other ambiguous or missing option fails closed. Grok has no
TaroBird-managed OS sandbox — Bot processes are not OS sandboxes.

## Models and effort

The model catalog is host-local metadata, read without starting Grok or
authenticating: Grok's built-in model IDs plus `[model.<id>]` entries in
`$GROK_HOME/config.toml`, honoring `hidden_models` and `disabled_models` and
`GROK_DEFAULT_MODEL`. The empty choice follows the CLI's own default. A model
reject at runtime is not silently replaced by another model.

Grok does not receive a TaroBird effort override: its reasoning effort is
owned by the CLI/config (`[models].default_reasoning_effort` and per-model
settings). Changing an existing Bot to Grok clears an unrelated effort value
rather than pretending the adapter applies it.

## Capability boundaries

- Ordinary Bots and cross-host dispatch workers are supported.
- There is no native per-turn dollar/token usage report or account-quota
  reader in this adapter; quota surfaces report `unsupported` for Grok.
- No native session list/compact command is exposed in TaroBird's `/resume`
  cards; Grok's own session state stays inside `GROK_HOME`.
- Host-local skills and MCP declarations are discovered from
  `$GROK_HOME/config.toml`, `$GROK_HOME/skills`, `.grok/config.toml` and
  `.grok/skills` as metadata only. TaroBird never evaluates Grok config or
  expands its environment expressions.

## Verification

Focused source tests: `tests/grok-engine.test.ts` (ACP handshake, streaming,
auth failure, permission bridge, model config, executable resolution and
protocol/config wiring). Browser/Electron checks cannot prove a real Grok CLI
login, tool execution or session resumption on an owner's Host; those remain
separate installed-device acceptance.
