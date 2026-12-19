# Registering hooks in Antigravity

> Google 的编码 agent 产品线已把 **Gemini CLI 并入 Antigravity**(Antigravity 2.0, 参见官方 [Hooks 文档](https://antigravity.google/docs/ide/hooks))。一律按 **antigravity** 命名; 旧 Gemini `~/.gemini/settings.json` 的 hook 格式已过期, 不要沿用。

## Config file locations

- 项目: `.agents/hooks.json`
- 全局: `~/.gemini/config/hooks.json`(customization 目录 `~/.gemini/config/`)

## Format (hook 名 → 事件 → handlers)

```json
{
  "gitflow-guard": {
    "PreToolUse": [
      { "matcher": "run_command", "hooks": [ { "type": "command", "command": "node <npm-global>/agents-gitflow-guard/bin/gitflow-guard.mjs check --platform antigravity" } ] }
    ]
  }
}
```

> `<npm-global>/agents-gitflow-guard/bin/...` 仅为占位 — `gitflow-guard wire` 在项目级与全局落位时均解析为**本机安装包自身** runner 的绝对路径(含空格或 shell 元字符时自动加双引号)。写出的命令完全自锚定: 不依赖变量展开、不依赖 hook 进程 cwd(AGY-D2)、不依赖 PATH, 目标仓库无需部署任何文件。重新执行 `wire` 可把旧形态条目(仓库根绝对路径 / 相对路径 / PATH shim)原位迁移为当前形态。

## Supported events (与守卫相关)

| Event | 说明 |
|---|---|
| PreToolUse / PostToolUse | 可配 matcher(工具名或正则, 如 `run_command`) |
| PreInvocation / PostInvocation / Stop | matcher 忽略 |

## Key points

- **stdin**: `toolCall` 对象 —— `toolCall.name`(如 `run_command`)、`toolCall.args`(shell 命令在 `toolCall.args.CommandLine`、**cwd 在 `toolCall.args.Cwd`**, 顶层无 cwd 字段 —— `agy 1.1.22` 实机核验, `TestResult/antigravity.md` AGY-D3), 另有 `conversationId` / `workspacePaths` / `stepIdx` 等。
- **stdout 判决**: 顶层 JSON `{ "decision": "allow" | "deny" | "ask" | "force_ask", "reason": "..." }`。
- **必须 exit 0**(即使拒绝): 用户/工作区级 `PreToolUse` hook 在非零退出、超时或非法 JSON 时默认 **fail-open**。**不要**包 `hookSpecificOutput`。`decision` 没有 `"block"` 值, 拦截用 `"deny"`。
- **hook 命令必须绝对路径**: 实测 hook 进程 cwd = hook 配置文件所在目录(项目级 `.agents/`), 相对 `bin/...` 解析为 `.agents/bin/...` → `MODULE_NOT_FOUND`(AGY-D2)。`wire` 在项目级与全局落位时均写入本机安装包 runner 的绝对路径(不依赖 PATH)。
- **权限绕过注记**: 官方文档注明以 `--dangerously-skip-permissions` 启动的会话会跳过用户/工作区级 hook。

## 与本插件对接

- 插件 CLI: `gitflow-guard check --platform antigravity`(读 stdin 的 `toolCall.args.CommandLine` 与 `toolCall.args.Cwd`, 返回 exit 0 + `{"decision":"deny","reason":...}`)。
- 真机核验闭环(`agy 1.1.22`): 拦截 / 放行 / wire 形状 / 阻断语义全 PASS(AGY-A/B/D 组), 已摘除「实验支持」标注。
