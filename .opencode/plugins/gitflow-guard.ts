// OpenCode 插件(随包发布; `wire --client opencode` 会复制本文件到 .opencode/plugins/ 并注入路径):
// 适配 OpenCode 2.x V2 插件协议(默认导出 { id, setup(ctx) }, 经 ctx.tool.hook('execute.before', ...) 拦截
// shell / bash / powershell 工具), 同时保留命名导出 gitflowGuardPlugin 兼容 V1 协议调用方。
// 经守卫 CLI 门禁(check --platform opencode), 拒绝(exit 2)或超时时抛错阻断工具执行; 其他故障 fail-open 放行。
//
// 背景: OpenCode 2.0+ 要求默认导出为含 id 与 setup/effect 的对象(实机 opencode v2.4.2 核验:
// 直接导出函数会报 PluginModule.LoadError: Expected object at ["default"]), 且内置命令执行工具名为 `shell`
// (输入字段 { command, workdir, timeout, background }; V1 为 bash / powershell)。
// 零外部依赖: Plugin.define 本质为类型恒等包装, 不 import @opencode/plugin 即可被 OpenCode 2.x 原生加载。
// 协议参考: .agents/hooks/references/opencode.md。
//
// 用法: 项目内执行 `gitflow-guard wire --client opencode --project --yes`, wire 会把本文件
// 复制到 <project>/.opencode/plugins/gitflow-guard.ts(全局落位到 ~/.config/opencode/plugins/) 并注入安装路径;
// 也可手工复制。

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件自身所在目录: 项目级 = <项目>/.opencode/plugins, 全局 = ~/.config/opencode/plugins */
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

// 由 `wire --client opencode` 在落位时注入的随包 runner 与 node 解释器绝对路径(源码与 dogfood 维持空串)
const WIRED_RUNNER_PATH = ''
const WIRED_NODE_PATH = ''

const DEFAULT_TIMEOUT_MS = 45_000
const CHECK_ARGS = ['check', '--platform', 'opencode']
/** 需拦截的命令执行工具名: OpenCode 2.x 为 shell, 1.x 为 bash / powershell */
const SHELL_TOOLS = new Set(['shell', 'bash', 'powershell'])

export interface GuardTarget {
  bin: string
  args: string[]
  shell: boolean
}

export interface SpawnCommandSpec {
  bin: string
  args: string[]
  shell: false
  windowsVerbatimArguments?: boolean
}

export interface ResolveGuardTargetOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
  wiredRunnerPath?: string
  wiredNodePath?: string
  pluginDir?: string
}

/** OpenCode V1 插件工厂上下文(兼容旧调用方) */
export interface OpenCodePluginContext {
  directory?: string
  worktree?: string
}

/** OpenCode V2 execute.before 事件载荷(对齐 @opencode/plugin ToolHooks['execute.before']) */
export interface OpenCodeV2ToolBeforeEvent {
  tool?: string
  input?: Record<string, unknown>
}

/** OpenCode V2 setup(ctx) 最小上下文面(零外部依赖, 与 @opencode/plugin Context 对齐) */
export interface OpenCodeV2Context {
  location?: {
    directory?: string
    project?: {
      directory?: string
      canonical?: string
    }
  }
  tool?: {
    hook: (
      event: 'execute.before',
      handler: (payload: OpenCodeV2ToolBeforeEvent) => Promise<void> | void,
    ) => Promise<unknown> | unknown
  }
}

export interface OpenCodeV2Plugin {
  readonly id: string
  setup(ctx: OpenCodeV2Context): Promise<void>
}

export interface OpenCodePluginOptions {
  timeoutMs?: number
}

function isScriptPath(p: string): boolean {
  return /\.(?:mjs|js|cjs)$/i.test(p)
}

function isExistingDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Windows cmd.exe /d /s /c 单参数引用: 含空格或 cmd 元字符时包双引号(路径不含用户输入, 仅用于可执行路径) */
function quoteCmdExecutable(bin: string): string {
  const escaped = bin.replace(/"/g, '""')
  return /[\s&()^%!;,=]/.test(bin) ? `"${escaped}"` : escaped
}

/** 定位守卫 CLI(按可用性取第一个):
 *  1. process.env.GITFLOW_GUARD_BIN 显式指定(脚本走 nodeBin, win32 .cmd/.bat 或裸命令标 shell:true 交 cmd.exe 执行);
 *  2. wire 注入的 WIRED_RUNNER_PATH(存在即用 nodeBin);
 *  3. 插件上两级(项目根)的 bin/gitflow-guard.mjs;
 *  4. $OPENCODE_PROJECT_DIR/bin/gitflow-guard.mjs;
 *  5. PATH 兜底(Unix: gitflow-guard, Windows: gitflow-guard.cmd; 绝不拼接 node gitflow-guard)。 */
export function resolveGuardTarget(opts: ResolveGuardTargetOptions = {}): GuardTarget {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const wiredRunner = opts.wiredRunnerPath ?? WIRED_RUNNER_PATH
  const wiredNode = opts.wiredNodePath ?? WIRED_NODE_PATH
  const pluginDir = opts.pluginDir ?? PLUGIN_DIR

  const nodeBin = wiredNode && exists(wiredNode) ? wiredNode : 'node'

  const envBin = env.GITFLOW_GUARD_BIN?.trim()
  if (envBin) {
    if (isScriptPath(envBin)) return { bin: nodeBin, args: [envBin], shell: false }
    const ext = extname(envBin).toLowerCase()
    const shell = platform === 'win32' && (ext === '.cmd' || ext === '.bat' || ext === '')
    return { bin: envBin, args: [], shell }
  }

  if (wiredRunner && exists(wiredRunner)) {
    return { bin: nodeBin, args: [wiredRunner], shell: false }
  }

  const projectRoot = resolve(dirname(dirname(pluginDir)))
  const local = join(projectRoot, 'bin', 'gitflow-guard.mjs')
  if (exists(local)) return { bin: nodeBin, args: [local], shell: false }

  const envProject = env.OPENCODE_PROJECT_DIR
  if (envProject) {
    const viaEnv = join(envProject, 'bin', 'gitflow-guard.mjs')
    if (exists(viaEnv)) return { bin: nodeBin, args: [viaEnv], shell: false }
  }

  return platform === 'win32'
    ? { bin: 'gitflow-guard.cmd', args: [], shell: true }
    : { bin: 'gitflow-guard', args: [], shell: false }
}

/** 构造零 [DEP0190] 警告且支持 Windows 空格路径的 spawn 规格:
 *  永不向 spawn 传入 { shell: true } + 分离 args; Windows .cmd/.bat/裸命令经 ComSpec /d /s /c + windowsVerbatimArguments 显式调用。 */
export function buildSpawnCommand(
  target: GuardTarget,
  checkArgs: readonly string[] = CHECK_ARGS,
  opts: { env?: NodeJS.ProcessEnv } = {},
): SpawnCommandSpec {
  const allArgs = [...target.args, ...checkArgs]
  if (!target.shell) {
    return { bin: target.bin, args: allArgs, shell: false }
  }
  const env = opts.env ?? process.env
  const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe'
  const cmdLine = `"${quoteCmdExecutable(target.bin)} ${allArgs.join(' ')}"`
  return {
    bin: comspec,
    args: ['/d', '/s', '/c', cmdLine],
    shell: false,
    windowsVerbatimArguments: true,
  }
}

/** 运行守卫 check(命令经 stdin JSON 透传, argv 仅静态常量): exit 2 或超时 = 阻断, 其余 fail-open */
async function runGuard(command: string, cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
  const spec = buildSpawnCommand(resolveGuardTarget(), CHECK_ARGS)
  const payload = JSON.stringify({ tool_args: { command }, cwd })
  let stderr = ''
  // 对象属性承载 spawn/超时状态: TS 对回调内赋值的局部变量不做跨闭包窄化(会推断为 never)
  const outcome: { spawnError?: Error; timedOut?: boolean } = {}
  const code = await new Promise<number>((resolvePromise) => {
    const child = spawn(spec.bin, spec.args, {
      cwd,
      stdio: ['pipe', 'ignore', 'pipe'],
      shell: false,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      outcome.timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // 忽略 kill 失败
      }
      resolvePromise(-1)
    }, timeoutMs)
    child.stdin?.on('error', () => {})
    child.stdin?.end(payload)
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()))
    child.on('error', (e) => {
      // spawn 失败等内部故障: fail-open, 不阻断工具管道; 告警统一在尾部输出(避免双打)
      if (settled) return
      settled = true
      clearTimeout(timer)
      outcome.spawnError = e
      resolvePromise(-1)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(code ?? -1)
    })
  })
  if (outcome.timedOut) {
    throw new Error('gitflow-guard timed out — blocking by default; retry once the repository is responsive')
  }
  if (code === 2) throw new Error(stderr.trim() || `[gitflow-guard] blocked: ${command}`)
  if (code !== 0) {
    const spawnMsg = outcome.spawnError?.message
    if (spawnMsg) console.error(`[gitflow-guard] cannot spawn guard: ${spawnMsg} — allowing tool call (fail-open)`)
    else console.error(`[gitflow-guard] check exited ${code} — allowing tool call (fail-open): ${stderr.trim()}`)
  }
}

/** 统一工具调用拦截内核(V2 execute.before 与 V1 tool.execute.before 共用) */
async function handleToolBefore(
  tool: string | undefined,
  args: Record<string, unknown> | undefined,
  baseCwd: string,
  timeoutMs?: number,
): Promise<void> {
  // 只拦截命令执行面(shell / bash / powershell); 其余工具(read / edit 等)不经过守卫
  if (!tool || !SHELL_TOOLS.has(tool)) return
  const command = typeof args?.command === 'string' ? args.command : ''
  if (!command) return
  const rawToolDir = [args?.workdir, args?.cwd].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  )
  const candidateDir = rawToolDir ? resolve(baseCwd, rawToolDir) : baseCwd
  // 不存在或非目录的 workdir/cwd 会触发 spawn ENOENT/ENOTDIR 导致 fail-open 绕过: 回退到有效目录 baseCwd 或 process.cwd()
  const effectiveCwd = isExistingDir(candidateDir) ? candidateDir : isExistingDir(baseCwd) ? baseCwd : process.cwd()
  await runGuard(command, effectiveCwd, timeoutMs)
}

/** OpenCode V2 插件构造器: 返回符合 @opencode/plugin Plugin.define 契约的 { id, setup(ctx) } 对象 */
export function createOpenCodePlugin(opts?: OpenCodePluginOptions): OpenCodeV2Plugin {
  return {
    id: 'gitflow-guard',
    async setup(ctx: OpenCodeV2Context): Promise<void> {
      const baseCwd =
        (typeof ctx?.location?.directory === 'string' && ctx.location.directory.trim() !== ''
          ? ctx.location.directory
          : undefined) ||
        (typeof ctx?.location?.project?.directory === 'string' && ctx.location.project.directory.trim() !== ''
          ? ctx.location.project.directory
          : undefined) ||
        process.cwd()
      await ctx?.tool?.hook('execute.before', async (event: OpenCodeV2ToolBeforeEvent) => {
        const input = event?.input && typeof event.input === 'object' ? event.input : undefined
        await handleToolBefore(event?.tool, input, baseCwd, opts?.timeoutMs)
      })
    },
  }
}

/** OpenCode V1 插件工厂(命名导出, 保留兼容 V1 宿主与旧调用方): 订阅 tool.execute.before */
export async function gitflowGuardPlugin(ctx?: OpenCodePluginContext, opts?: OpenCodePluginOptions) {
  const baseCwd =
    (typeof ctx?.directory === 'string' && ctx.directory.trim() !== '' ? ctx.directory : undefined) ||
    (typeof ctx?.worktree === 'string' && ctx.worktree.trim() !== '' ? ctx.worktree : undefined) ||
    process.cwd()
  return {
    'tool.execute.before': async (input: { tool?: string; args?: Record<string, unknown> }, output: { args?: Record<string, unknown> }) => {
      await handleToolBefore(input?.tool, output?.args, baseCwd, opts?.timeoutMs)
    },
  }
}

/** OpenCode 2.x 默认导出: 零依赖 V2 插件定义对象 */
export default createOpenCodePlugin()
