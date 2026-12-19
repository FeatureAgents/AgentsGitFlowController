# Registering the guard in OpenCode (plugins)

> OpenCode 1.18+ 已**移除 hooks.yaml 机制**(见 `docs/e2e/TestResult/opencode.md`), 官方扩展点为 **plugins**;
> **OpenCode 2.0+**(`opencode v2.4.2` 实机核验, `@opencode/plugin@2.6.4`)采用 **V2 插件协议**: 默认导出必须是含 `id` 与 `setup(ctx)` 的对象(直接导出 V1 异步函数会报 `PluginModule.LoadError: Expected object at ["default"]`), 通过 `ctx.tool.hook('execute.before', handler)` 订阅工具前置钩子, 且内置命令执行工具名为 **`shell`**(输入字段 `{ command, workdir, timeout, background }`)。官方文档: https://opencode.ai/docs/plugins/。

## Plugin directory

- 项目: `.opencode/plugins/`(单文件 `.opencode/plugins/gitflow-guard.ts` 与目录包 `.opencode/plugins/<name>/index.ts` 均被 OpenCode 2.x 自动发现, 已在 `opencode v2.4.2` 实机验证)
- 全局: `~/.config/opencode/plugins/`(Windows 同样为 `%USERPROFILE%\.config\opencode\plugins\`, 经 `opencode debug paths` 确认)

## Blocking semantics

- 在 `ctx.tool.hook('execute.before', async (event) => { ... })` 中**抛错**即阻断该工具调用(与 V1 `tool.execute.before` 同语义)。
- 不抛错 = 放行; handler 也可检查或改写 `event.input`。
- 守卫 CLI 返回 `exit 2`(阻断)或执行超过 45s 超时(`SIGKILL` 终止子进程)时一律抛错阻断; 其余 spawn/退出故障按 fail-open 打印 stderr 告警后放行。

## 与本插件对接

- 随包发布 `opencode/gitflow-guard.ts`(与仓库 dogfood `.opencode/plugins/gitflow-guard.ts` 保持字节一致):
  - **零外部依赖**: `Plugin.define` 本质为类型恒等包装, 插件默认导出纯对象 `{ id: 'gitflow-guard', async setup(ctx) { ... } }`, 不 import `@opencode/plugin` 即可被 OpenCode 2.x 原生加载; 同时保留命名导出 `gitflowGuardPlugin` 兼容 V1 宿主或编程调用。
  - **工具面**: 拦截 `shell`(OpenCode 2.x 内置命令工具)以及 `bash` / `powershell`(OpenCode 1.x / 兼容工具), 其余工具(`read` / `edit` / `write` 等)不经过守卫。
  - **进程间契约**: 以静态参数调用守卫 CLI(`check --platform opencode`), 命令经 stdin JSON `{ tool_args: { command }, cwd }` 透传, `stdio: ['pipe', 'ignore', 'pipe']`, 绝不将命令拼入 argv 杜绝 shell 注入。
  - **Windows 安全启动**: 永不向 `spawn` 传入 `{ shell: true }` + 分离参数(消除 Node 22+ `[DEP0190]` 警告与空格路径截断); Windows `.cmd`/`.bat`/裸命令统一经 `ComSpec /d /s /c` + `windowsVerbatimArguments: true` + 引号转义调用。
- 接线: `gitflow-guard wire --client opencode --project --yes` 会把插件复制到 `<项目>/.opencode/plugins/gitflow-guard.ts`(全局 `--global`: `~/.config/opencode/plugins/gitflow-guard.ts`), 并就地注入当前安装包的 `WIRED_RUNNER_PATH` 与 `WIRED_NODE_PATH` 绝对路径:
  - 幂等与迁移: 重跑 `wire` 时同内容返回 `exists`, 检测到旧版守卫插件(含历史 V1 单文件插件)就地升级并返回 `migrated`; 若目标路径为非本插件的自定义文件, 写入与 `--unwire` 均校验归属权并拒绝覆盖或删除。
  - `--unwire` 仅移除本插件文件(不影响用户其他插件)。也可手工复制。
- 守卫 CLI 5 级定位顺序(按可用性取第一个):
  1. `process.env.GITFLOW_GUARD_BIN` 显式覆盖(脚本走 `nodeBin`, Windows `.cmd`/`.bat` 或裸命令交 `cmd.exe /d /s /c` 零 `[DEP0190]` 执行);
  2. `wire` 注入的 `WIRED_RUNNER_PATH` + `WIRED_NODE_PATH`(存在即用);
  3. 插件上两级目录(项目根)的 `bin/gitflow-guard.mjs`;
  4. `$OPENCODE_PROJECT_DIR/bin/gitflow-guard.mjs`;
  5. PATH 兜底(Unix: `gitflow-guard`, Windows: `gitflow-guard.cmd` 经 `cmd.exe /d /s /c`);
  均不可用时 fail-open 放行。

## Example (等价于 wire 产物)

```ts
// .opencode/plugins/gitflow-guard.ts — 由 wire 复制 opencode/gitflow-guard.ts 并注入 WIRED_RUNNER_PATH / WIRED_NODE_PATH
// 默认导出 V2 插件对象 { id: 'gitflow-guard', async setup(ctx) { await ctx.tool.hook('execute.before', ...) } }
```

## Key points

- 目录与分目录解析: V2 插件从 `ctx.location.directory` / `ctx.location.project.directory`(兜底 `process.cwd()`)获取 `baseCwd`, 每次拦截优先读取 `event.input.workdir ?? event.input.cwd` 相对于 `baseCwd` 解析候选目录, 若候选目录非有效目录(不存在或为普通文件)则回退到有效目录 `baseCwd` 或 `process.cwd()` 作为 `effectiveCwd`(防止不存在或非目录路径触发 `spawn ENOENT/ENOTDIR` 导致 fail-open 绕过), 再经 stdin JSON 传给守卫 CLI 的 `resolveCommandRepo` 执行分目录(worktree / `cd` / `Set-Location` / `git -C` / `--git-dir`)判定与跨目录拦截。
- OpenCode 原生加载 TS/JS 插件, 无需 build 步骤。
