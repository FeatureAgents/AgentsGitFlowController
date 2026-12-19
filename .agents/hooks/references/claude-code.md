# Registering hooks in Claude Code

> Official docs: [Claude Code Hooks Reference](https://code.claude.com/docs/en/hooks) (legacy `docs.anthropic.com` paths redirect here).

Registered in the project-root `.claude/settings.json` (project) or `~/.claude/settings.json` (global):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node <npm-global>/agents-gitflow-guard/bin/gitflow-guard.mjs check --platform claude" }
        ]
      }
    ]
  }
}
```

> `<npm-global>/agents-gitflow-guard/bin/...` is a placeholder — `gitflow-guard wire` resolves it to the absolute path of the **installed package's own runner** at wire time (automatically quoted when paths contain spaces or shell metacharacters). The written command is fully self-anchored: no client variable expansion, no hook-cwd assumption, no PATH dependency, and nothing needs to be deployed into the target repo. Re-running `wire` migrates legacy `${CLAUDE_PROJECT_DIR}`-style entries in place.

## Payload shape (stdin JSON)

- `tool_input.command` — the shell command text.
- `cwd` — the working directory the tool runs in.
- `tool_use_id` — identifier of this tool invocation (echoed through as-is).
- `hook_event_name` — `PreToolUse` / `PostToolUse` / `PostToolUseFailure`.

## Blocking & exit-code semantics

- **exit 2** = hard block; the text on **stderr** is shown to Claude as the denial reason. This is the protocol this guard uses (`encodeDeny('claude', reason)`), and remains officially supported for `PreToolUse` (`Bash`).
- **exit 0 + structured JSON** (`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}`) is also supported by modern Claude Code and is preferred for complex subagent/wrapper contexts; this guard keeps `exit 2 + stderr` for simplicity and backward compatibility.
- exit 0 with empty stdout = allowed. Other non-zero exit codes (e.g. `exit 1`) are treated as hook errors (fail-open).

## Environment & misc

- `${CLAUDE_PROJECT_DIR}` expands to the project root inside hook commands — if writing a repo-local command manually (such as this repository's dogfood `.claude/settings.json`), quote it (`node "${CLAUDE_PROJECT_DIR}/bin/gitflow-guard.mjs" ...`) so paths with spaces do not split; `gitflow-guard wire` avoids the variable altogether by anchoring to the installed package's absolute runner path.
- `matcher`: rule restricting which tool the hook applies to (`Bash`).
- Event and key names are mandated by the format and cannot be changed.
