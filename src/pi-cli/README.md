# Pi CLI

Run a Mage agent in its workspace with the Pi CLI installed on the gateway machine. Pi owns your login and refreshes OAuth credentials itself. Pi also loads its own settings, extensions, skills, MCP servers, and context files, with project-local resources governed by Pi's project trust policy.

1. Install Pi on the gateway machine and sign in with `pi auth login <provider>`. The runtime was verified with Pi 1.12.0. The Mage tools need Pi 1.0.4 or later.
2. Install **Pi CLI** from **Admin → Extensions** on a gateway reporting `0.30.0-0` or later, including `0.30.0-dev`.
3. Set `sdk: pi-cli` in the agent's `agent.yaml`.

```yaml
id: field-notes
name: Field notes
sdk: pi-cli
model:
  provider: openai
  model: gpt-4o-mini
reasoning: low
```

Set `model.model` to `default` to use Pi's configured default. A provider is optional for model IDs Pi can resolve on its own. Pi accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`, and clamps the level to the model's capabilities.

Set `extensions.pi-cli.path` in `mage.json` to select an executable. A nonblank setting in `agent.yaml` takes precedence for that agent. Without a configured path, Mage searches the gateway PATH, then the login-shell PATH.

```json
{
  "extensions": {
    "pi-cli": { "path": "/opt/homebrew/bin/pi" }
  }
}
```

## Mage tools

On a gateway with an MCP endpoint, Pi lists the Mage tools directly as `mcp__mage__<tool>`, such as `mcp__mage__send_file`. This needs Pi 1.0.4 or later, because the runtime uses a pattern in `--exclude-tools`.

The runtime turns off the Pi tools `subagent` and `subagent_*`, such as the tools of `pi-subagents`, so that the agent starts Mage workers. This also applies when Mage gives the agent no `subagent` tool. Your other Pi extensions, skills and MCP servers stay on, and Pi outside Mage does not change.

If you replaced or turned off the built-in MCP support of Pi, the turn continues without the Mage tools. The gateway logs a warning. A new Pi session also ends its reply with this note:

> _Note: Pi did not connect the Mage tools, because its built-in MCP support is off or replaced._

If your Pi `mcp.json` already has a server named `mage`, Pi uses that server.

## Runs and permissions

Pi CLI 1.8.0 accepts inline images on normal turns through RPC. Use a model with image support.

- Use a single-user gateway on macOS or Linux. Pi runs directly on the host with full tool permissions in the agent's workspace and inherits the gateway environment.
- Runs use Pi's `--mode rpc` and resume the same Pi session across gateway restarts. Pi stores sessions per workspace and shows them in `pi --resume`.
- Mid-turn steering requires a Pi version with RPC steering support. Pi 1.8.0 supports text and image steers.
- The runtime cancels interactive dialogs once Pi is reading RPC input. A dialog opened by a `session_start` extension handler can still block startup.
- Model routing and fallback models, codemode, managed skill selection, and web compaction require the built-in Pi SDK runtime.
- `listModels()` reports Pi's available model IDs as `<provider>/<model>`, labeled `<provider> / <model>` because several providers can serve the same model. A model chosen in the model picker is saved with `provider: pi-cli` and Pi's full `<provider>/<model>` ID.
