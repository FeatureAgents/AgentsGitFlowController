# DSH plugin protocol (in-process, not a stdin hook)

DSH and Pi are the two **in-process** clients that do **not** go through the external stdin-hook protocol used by Claude Code / Codex / Antigravity / Cursor (OpenCode also loads an in-process plugin that internally invokes the guard CLI). DSH loads this package directly as a Cordis plugin; there is no hook registration file and no stdin JSON.

## Mounting

- Declared in `package.json` via the `"dsh": { "bundle": { "patch": "./patch.yml" } }` key.
- Compatible with `@deepseek-ai/dsh-tools` `0.1.x`–`0.3.x` (`peerDependencies` widened across `^0.1.0-rc.5 || ^0.2.0-rc.0 || ^0.3.0-rc.0`, verified against DSH `0.3.0-rc.4` + Cordis `4.2.1`).
- After `dsh plugin --profile web add agents-gitflow-guard`, the rows in `patch.yml` are applied into the profile layer (id `gitflow-guard`, name `agents-gitflow-guard`).
- `patch.yml` config: `toolNames: ['pwsh', 'bash']` — which tool names the guard listens to (overridable per-id in the profile's `cordis.patch.yml`, also exposed as the plugin's `toolNames` plugin-config option).

## Interception (`apply()` in `src/index.ts`)

- `apply(ctx)` registers a listener on the `tools/pre-execute` event waterfall (arguments are frozen; DSH does not mutate `exec.arguments` here).
- The command text is read from `exec.arguments.command`; non-matching tool names and non-gated commands fall through to `next()` via the classify fast path (no git queries for unrelated commands).
- Repository and per-segment working directory resolution shares `resolveCommandRepo()` (`src/index.ts`) and `resolveSegmentCwds()` (`src/classify.ts`) with CLI `check`:
  - Starts from the tool call's `workdir` (or `cwd`) argument relative to the session directory (`exec.agent.session.header.cwd`), falling back to the session directory.
  - Tracks leading directory changes across POSIX and Windows shells: `cd` (including Windows `cd /d`), `pushd`, PowerShell `Set-Location` / `sl` / `Push-Location` / `Pop-Location` (with `-Path` / `-LiteralPath`), attached `-C<dir>` / `-c<k=v>`, `--git-dir` parent worktree inference (isolated from subsequent `-C` overrides and rejecting bare/worktree gitdirs), prefix wrappers (`env` / `sudo` / `command` / `nohup` / `xargs` / `exec` / `time` / `timeout` / `nice` / `eval`), and isolated recursive subshell (`sh` / `bash` / `powershell` / `pwsh` / `cmd`) and `{ ...; }` command-group tracking.
  - When any candidate repository has the guard enabled, the command is **denied** (audited in the repository's configured locale) if gated segments resolve to different directories or if any gated segment's directory cannot be determined statically (`$VAR`, command substitution, `~`, `cd -`, `popd`, globs, `cd` followed by `||` / `|` / `&`, dynamic `-C`, `GIT_DIR` redirection). An undeterminable step with no subsequent gated segment (`git merge develop && cd $VAR`) is harmless.
  - When all gated segments share one directory they are judged there; a resolved directory outside any repository falls back to the session directory's repository.
- Deny is expressed **via the return value**: `{ kind: 'deny', reason: '<formatted two-line message>' }` — no exit code, no stdout JSON.
- Allow is expressed by calling `next()` (pipeline continuation).

## Degradation & strict mode

- By default, broken config and internal errors log an English warning (`gitflow-guard: gate internal error, allowed through: …`) and allow the command through (fail-open), matching CLI `check`.
- `"strict": true` in `gitflow-guard.config.json` **does apply** to the DSH in-process path (`src/index.ts`, aligned since `v0.1.9`): broken config and internal errors return `{ kind: 'deny', reason }` (fail-closed).
- Git query timeouts (`RunnerTimeoutError`) always fail closed (`{ kind: 'deny', reason }`) regardless of `strict`.

## Reference chain

- `patch.yml` (mount rows) · `package.json` (`dsh.bundle.patch`) · `src/index.ts` (`apply()`, `resolveCommandRepo()`, `formatDeny()`) — the three must stay consistent with this document.
