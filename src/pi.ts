// Pi 扩展适配层: 进程内拦截(与 DSH 同为 stdin-hook 例外, 见 AGENTS.md 第 8 节):
// Pi 没有 stdin payload / exit code 协议 —— 拦截经项目扩展(.pi/settings.json → extensions)监听
// tool_call 事件, 以返回值 { block: true, reason } 表达拒绝。
// 协议依据: earendil-works/pi-mono 官方扩展文档(pi.dev/docs/extensions), 记载见 .agents/hooks/references/pi.md。
// 本模块不依赖 Pi SDK: 仅以最小结构化类型描述 API 面(与官方 ExtensionAPI 对齐, 类型级即可),
// 运行时由 Pi 的 jiti 注入实例, 不 import 任何 Pi 包。

import { execFile } from 'node:child_process'
import { resolveRunnerPath } from './wire'

/** Pi 官方 tool_call 事件(只读提取, 与官方 ExtensionAPI 的 ToolCallEvent 对齐) */
export interface PiToolCallEvent {
  toolName: string
  input?: { command?: unknown }
}

/** Pi 扩展上下文最小面(官方 ExtensionContext 的 cwd/hasUI 子集) */
export interface PiExtensionContext {
  cwd: string
  hasUI?: boolean
}

/** tool_call 拦截返回值: { block: true, reason } 即拒绝(官方 tool_call 协议) */
export interface PiBlock {
  block: true
  reason: string
}

export type PiToolCallResult = PiBlock | undefined

export type PiToolCallHandler = (event: PiToolCallEvent, ctx: PiExtensionContext) => Promise<PiToolCallResult> | PiToolCallResult

export interface PiExtensionAPI {
  on(event: 'tool_call', handler: PiToolCallHandler): void
}

/** 命令执行结果(适配器与守卫 CLI 的进程间契约: 借用 claude 编码 exit 2 + stderr) */
export interface PiRunResult {
  code: number
  stdout: string
  stderr: string
  /** 子进程因超时被杀(区别于 spawn 失败): 必须按阻断处理, 不得 fail-open */
  timedOut?: boolean
}

export interface PiExtensionOptions {
  /** 拦截哪些工具的命令文本(默认 bash / powershell, 与 DSH 插件 toolNames 同口径) */
  toolNames?: string[]
  /** 守卫 CLI 可执行(默认见 resolvePiBin: node + 随包 runner; 可为 [node, path] 形式) */
  bin?: string | string[]
  /** 命令执行器(测试注入; 默认真实 execFile) */
  run?: (argv: string[], cwd: string) => Promise<PiRunResult>
}

/** 默认执行器: `node <随包 runner 绝对路径>` —— 不经 PATH、不依赖 npm shim。
 *  原因(Windows 实证 2026-10-06): PATH 上的 `gitflow-guard` 是无扩展名 shim 或 `.cmd`,
 *  不带 shell 的 `execFile` 启动不了 → spawn 失败被降级路径吞掉 → 守卫静默失效。
 *  `GITFLOW_GUARD_BIN` 仍可覆盖(指向自定义可执行)。 */
export function resolvePiBin(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.GITFLOW_GUARD_BIN
  if (override) return [override]
  return [process.execPath, resolveRunnerPath()]
}

// 快路径: 无 git 系关键词不 spawn; 权威判定仍在守卫内核(CLI check 的 classify 快路径)。
// 大小写不敏感(/i)并先剥离引号/反斜杠/反引号再匹配, 防止 GIT / g\it / g"i"t / g'i't / g`it 绕过快路径。
const GITISH = /\b(?:git|gh|glab)\b|gitflow-guard/i

function maybeGitCommand(command: string): boolean {
  if (GITISH.test(command)) return true
  return GITISH.test(command.replace(/['"`\\]/g, ''))
}

function isScriptFile(p: string): boolean {
  return /\.(?:mjs|js|cjs)$/i.test(p)
}

function isWindowsBatchFile(p: string): boolean {
  return /\.(?:cmd|bat)$/i.test(p)
}

function execFileResult(cmd: string, args: string[], cwd: string): Promise<PiRunResult> {
  return new Promise((resolve) => {
    // 外层超时必须高于守卫内核的最坏预算(branch + status + rev-list ≈ 30s): 否则外层会抢在内层熔断产出 deny 之前杀进程
    // killSignal 用 SIGKILL: 忽略 SIGTERM 的子进程不能拖垮超时熔断
    let execBin = cmd
    let execArgs = args
    let stdinPayload: string | null = null
    let windowsVerbatimArguments = false

    // GITFLOW_GUARD_BIN 指向 .mjs/.js/.cjs 脚本时直接由当前 node 进程执行(Windows 无法 execFile 直接启动脚本)
    if (isScriptFile(cmd)) {
      execBin = process.execPath
      execArgs = [cmd, ...args]
    } else if (process.platform === 'win32' && isWindowsBatchFile(cmd)) {
      // Windows .cmd/.bat 不能走 execFile(EINVAL) 也不应走 shell:true+args(触发 Node 22+ DEP0190):
      // 改为直连 cmd.exe /d /s /c + windowsVerbatimArguments; check --command 形态转经 stdin JSON 传递, 杜绝 cmd 元字符注入
      execBin = process.env.ComSpec || 'cmd.exe'
      windowsVerbatimArguments = true
      const cmdIdx = args.indexOf('--command')
      if (args[0] === 'check' && cmdIdx >= 0 && args[cmdIdx + 1] != null) {
        const command = args[cmdIdx + 1]
        const cleanArgs = args.filter((_, i) => i !== cmdIdx && i !== cmdIdx + 1)
        execArgs = ['/d', '/s', '/c', `"${['"' + cmd.replace(/"/g, '""') + '"', ...cleanArgs].join(' ')}"`]
        stdinPayload = JSON.stringify({ tool_input: { command }, cwd })
      } else {
        const quoted = [cmd, ...args].map((a) => `"${a.replace(/"/g, '""')}"`).join(' ')
        execArgs = ['/d', '/s', '/c', `"${quoted}"`]
      }
    }

    const child = execFile(
      execBin,
      execArgs,
      { cwd, timeout: 45_000, killSignal: 'SIGKILL', ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null
        // 非零退出码为数字; spawn 失败(如 ENOENT)是字符串, 归为 -1
        const code = e && typeof e.code === 'number' ? e.code : e ? -1 : 0
        const timedOut = !!e && e.killed === true && typeof e.code !== 'number'
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(timedOut ? { timedOut: true } : {}) })
      },
    )
    if (stdinPayload != null) {
      child.stdin?.on('error', () => {})
      child.stdin?.end(stdinPayload)
    }
  })
}

/**
 * 创建 Pi 扩展入口: 返回函数形态与官方扩展默认导出一致(default export (pi) => void)。
 * 监听 tool_call → 提取 bash/powershell 的 command → 守卫 CLI 门禁 → deny 映射为 { block, reason }。
 */
export function createPiExtension(opts: PiExtensionOptions = {}): (pi: PiExtensionAPI) => void {
  const toolNames = new Set(opts.toolNames ?? ['bash', 'powershell'])
  const bin = Array.isArray(opts.bin) ? opts.bin : opts.bin != null ? [opts.bin] : resolvePiBin()
  const run = opts.run ?? ((argv, cwd) => execFileResult(bin[0] ?? '', [...bin.slice(1), ...argv], cwd))

  return (pi: PiExtensionAPI): void => {
    pi.on('tool_call', async (event, ctx) => {
      try {
        if (!toolNames.has(event.toolName)) return undefined
        const command = typeof event.input?.command === 'string' ? event.input.command : ''
        if (!command || !maybeGitCommand(command)) return undefined
        const res = await run(['check', '--platform', 'claude', '--command', command], ctx.cwd)
        // 守卫 CLI 经 claude 编码回答: exit 2 = 拒绝, stderr 即原因与下一步。
        // --platform claude 仅是守卫内部进程间契约的 deny 编码选择, 不是 Pi 的协议。
        if (res.timedOut) {
          // 超时熔断: 子进程被超时终结时按阻断处理(与 DSH/CLI 的超时拒绝口径一致)
          return { block: true, reason: 'gitflow-guard timed out — blocking by default; retry once the repository is responsive' }
        }
        if (res.code === 2) {
          const reason = res.stderr.trim() || 'blocked by gitflow-guard'
          return { block: true, reason }
        }
        return undefined
      } catch {
        // 门禁内部故障降级放行(fail-open), 不阻断工具管道; 超时熔断已在上面按阻断处理
        return undefined
      }
    })
  }
}

export default createPiExtension
