# Registering hooks in Cursor

> Source: official docs [Cursor Hooks Reference](https://cursor.com/docs/reference/hooks) (v0.45.0+).
> Client status: **supported** — `HookPlatform` member, wire spec (`.cursor/hooks.json`), and matrix cases implemented.

Registered in the project-root `.cursor/hooks.json` (project) or `~/.cursor/hooks.json` (user/global):

```json
{
  "version": 1,
  "hooks": {
    "beforeShellExecution": [
      {
        "command": "node <npm-global>/agents-gitflow-guard/bin/gitflow-guard.mjs check --platform cursor"
      }
    ]
  }
}
```

> `<npm-global>/agents-gitflow-guard/bin/...` is a placeholder — `gitflow-guard wire` resolves it to the absolute path of the **installed package's own runner** at wire time (quoted when containing spaces or shell metacharacters). The written command is fully self-anchored: no client variable expansion, no hook-cwd assumption (the previous relative `node bin/...` form broke whenever the hook process cwd was not the repo root), no PATH dependency, and nothing needs to be deployed into the target repo. Re-running `wire` migrates legacy entries in place.

## Payload shape (stdin JSON)

- `command` — the shell command string to be executed (`beforeShellExecution`); `tool_input.command` is also extracted when wired under `preToolUse`.
- `cwd` — current working directory (`workspace_roots[0]` fallback when `cwd` is absent).
- `cursor_version` — version of the Cursor IDE (primary discriminator in `detectPlatform`, alongside `workspace_roots`, `conversation_id`, `generation_id`, `beforeShellExecution`/`afterShellExecution`, and top-level `command` without `tool_input`).
- `workspace_roots` — array of absolute workspace root paths.
- `hook_event_name` — lifecycle event name (`beforeShellExecution`, `afterShellExecution`, `preToolUse`, etc.).
- `conversation_id` / `generation_id` — conversation and turn identifiers.

## Blocking protocol (stdout JSON)

Cursor hooks intercept actions by evaluating stdout JSON and exit codes:

- **exit 0** + stdout JSON (used by this guard — preserves rich `user_message` and `agent_message`):
  ```json
  {
    "permission": "deny",
    "user_message": "Blocked reason shown to user",
    "agent_message": "Blocked reason fed back to AI model"
  }
  ```
- **exit 2**: also supported by Cursor as a shorthand equivalent to `{"permission": "deny"}` (this guard emits `exit 0` + structured JSON so both UI and agent receive the full `why` / `next` guidance).
- `permission`: `"allow"` | `"deny"` | `"ask"`.
- `user_message`: explanation presented in the UI to the user.
- `agent_message`: contextual guidance sent to the AI agent to correct its action.
- **Fail-closed**: Cursor hooks fail open by default on crashes, timeouts, or invalid JSON (matching this guard's default fail-open posture, so `wire` omits `"failClosed"`). Add `"failClosed": true` manually on the hook entry for high-risk repos where strict enforcement is required.

## Environment & misc

- Hook commands execute with the workspace root as the working directory.
- Hooks run synchronously with the agent decision loop.
