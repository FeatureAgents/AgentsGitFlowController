# Registering hooks in Codex

> Official docs: [OpenAI Codex Hooks](https://developers.openai.com/codex/hooks) (`openai/codex`).

## Config file locations

- System: `/etc/codex/hooks.json` (macOS/Linux) or `%ProgramData%\OpenAI\Codex\hooks.json` (Windows)
- Global: `$CODEX_HOME/hooks.json` (defaults to `~/.codex/hooks.json`) or `~/.codex/config.toml`
- Project: `.codex/hooks.json` or `.codex/config.toml`

Hooks from multiple sources **all run**; they don't replace each other.

## Supported events

SessionStart / SessionEnd / SubagentStart / SubagentStop / PreToolUse / PermissionRequest / PostToolUse / PreCompact / PostCompact / UserPromptSubmit / Stop

## Example config (.codex/hooks.json)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          { "type": "command", "command": "node <npm-global>/agents-gitflow-guard/bin/gitflow-guard.mjs check --platform codex" }
        ]
      }
    ]
  }
}
```

> `<npm-global>/agents-gitflow-guard/bin/...` is a placeholder — `gitflow-guard wire` resolves it to the absolute path of the **installed package's own runner** at wire time (quoted when containing spaces or shell metacharacters). The written command is fully self-anchored: no client variable expansion, no hook-cwd assumption (the previous relative `node bin/...` form broke whenever the hook process cwd was not the repo root), no PATH dependency, and nothing needs to be deployed into the target repo. Re-running `wire` migrates legacy entries in place.

## Key points

- **Blocking protocol**: print **exactly** `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}` on stdout and **always exit 0** — Codex rejects unknown extra fields, and on Windows PowerShell wrappers can translate `exit 2` to `exit 1` (causing fail-open), so `exit 0` + structured JSON is the reliable cross-platform deny channel.
- **Trust & feature prerequisites**: Project-scoped `.codex/hooks.json` files only fire after the project is explicitly reviewed/trusted in Codex (and hooks feature enabled, e.g. `[features].hooks = true` in `config.toml` on versions gating hooks behind a feature flag).
- **Payload discriminator**: a non-empty `turn_id` field marks a Codex payload (`tool_input.command` + `cwd` carry the command; `src/platform.ts` `detectPlatform` relies on `turn_id`).
- `matcher` uses a regex against the tool name (e.g. `^Bash$`).
- Hook commands run in the session working directory.
