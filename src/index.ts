// 插件入口: 挂载 tools/pre-execute 做分支角色硬拦截; 核心逻辑在 evaluateCommand(可独立测试)

import { appendFile, mkdir } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { classify, resolveSegmentCwds } from './classify'
import { loadConfig } from './config'
import type { ConfigLoadResult } from './config'
import { decide } from './gate'
import { makeT, resolveLocale } from './i18n'
import type { Locale } from './i18n'
import { commonGitDir, currentBranch as queryCurrentBranch, findRepoRoot, getUpstreamDivergence, getWorktreeStatus, ghPrChecks, ghPrInfo, ghRunner, gitRunner, glabMrInfo, glabRunner, resolvePrTarget, RunnerTimeoutError } from './repo'
import type { Classified, GateFacts, GuardConfig, PrTargetResolution } from './types'
import type { Runner } from './repo'

// 运行时语言扩展点(包根再导出): 下游经 registerLocale 注册自定义 locale 后, 即可在项目配置引用该 locale 名;
// MESSAGE_KEYS 导出必需键清单(自定义字典须覆盖的键集合), 下游不必翻源码数键
export { MESSAGE_KEYS, registerLocale } from './i18n'
export type { Dict } from './i18n'

// Pi 进程内扩展适配层(与 DSH 同为 stdin-hook 例外, 见 AGENTS.md 第 8 节与 .agents/hooks/references/pi.md)
export { createPiExtension, resolvePiBin } from './pi'
export type { PiExtensionAPI, PiExtensionContext, PiExtensionOptions, PiToolCallEvent, PiToolCallResult } from './pi'

// 接线层再导出: resolveRunnerPath/guardCommand 供外部复算 wire 写出的 canonical 钩子命令(测试/矩阵/集成方)
export { applyWire, guardCommand, isWireClient, isWired, resolveRunnerPath, wiringState, WIRE_CLIENTS } from './wire'
export type { WireClientSpec, WiringState, WireResult, WireScope } from './wire'

export const name = 'gitflow-guard'

export interface PluginConfig {
  /** 拦截哪些工具的命令文本(默认 pwsh / bash) */
  toolNames?: string[]
  /** 命令执行器(测试注入; 默认真实 git) */
  runner?: Runner
}

export interface EvaluateOptions {
  repoRoot: string
  runner?: Runner
  /** GitHub gh 适配器执行器(测试注入; 默认真实 gh) */
  ghRunner?: Runner
  /** GitLab glab 适配器执行器(测试注入; 默认真实 glab) */
  glabRunner?: Runner
  /** 当前分支(缺省时内部查询) */
  currentBranch?: string | null
  /** 覆盖文案 locale(CLI --locale 旗标用, P2-1); 缺省按项目 config.locale 解析 */
  locale?: Locale
}

export interface EvaluateResult {
  outcome: 'allow' | 'deny' | 'skipped'
  reason?: { why: string; next: string }
  segmentCount: number
  /** 本次评估使用的文案语言(供 formatDeny/审计一致) */
  locale: Locale
}

export interface AuditEntry {
  time: number
  event: 'deny' | 'ci'
  command?: string
  role?: string
  reason?: string
}

/**
 * 用户级运行时状态根目录(仓库外): macOS/Linux 走 XDG state, Windows 走 %LOCALAPPDATA%。
 * GITFLOW_GUARD_STATE_ROOT 显式覆盖所有平台默认值(测试/特殊部署用)。
 */
export function userStateRoot(): string {
  const override = process.env.GITFLOW_GUARD_STATE_ROOT?.trim()
  if (override) return override
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
    return join(local, 'gitflow-guard')
  }
  const xdg = process.env.XDG_STATE_HOME?.trim()
  return join(xdg || join(homedir(), '.local', 'state'), 'gitflow-guard')
}

/** fs 兜底规范化(仅当 git 查询不可用时使用; Windows 8.3 短名等以 git 输出为准) */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * 仓库运行时状态目录(审计流水等), 键为「仓库名-真实路径哈希」。
 * 键由 git 权威解析(rev-parse --git-common-dir): linked worktree 与主仓库共用
 * 同一状态目录(≤0.0.13 共享语义), 且天然规避 Windows 8.3 短名/大小写差异;
 * git 查询不可用时回退 fs realpath。刻意放在仓库外、且在 agent 文件沙箱
 * (workspace-write)可写区之外 —— 凡 agent 可写之处的状态都可能被伪造而自我授权。
 */
export async function stateDir(repoRoot: string, runner: Runner = gitRunner): Promise<string> {
  let key = safeRealpath(repoRoot)
  try {
    const common = await commonGitDir(runner, repoRoot)
    if (common) {
      // <root>/.git → 主仓库根; 无 .git 后缀(如子模块 modules 目录)时用原值
      key = common.replace(/[/\\]\.git[/\\]?$/, '') || common
    }
  } catch {
    // git 不可用: 保持 fs 兜底键(可能按工作树隔离, 可接受降级)
  }
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12)
  const name = basename(key).replace(/[^\w.-]+/g, '-') || 'repo'
  return join(userStateRoot(), 'repos', `${name}-${hash}`)
}

/** 审计留痕; 失败不阻断门禁 */
export async function appendAudit(repoRoot: string, entry: AuditEntry, runner: Runner = gitRunner): Promise<void> {
  try {
    const dir = await stateDir(repoRoot, runner)
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'audit.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // 审计写失败不阻断流程
  }
}

interface Env {
  repoRoot: string
  config: NonNullable<Awaited<ReturnType<typeof loadConfig>>['config']>
  branch: string | null
  runner: Runner
  gh: Runner
  glab: Runner
  simulatedClean?: 'none' | 'staged' | 'unstaged' | 'all'
}

/** 解析一条命令: 分类 → git 事实 → 门禁 → allow/deny */
export async function evaluateCommand(command: string, opts: EvaluateOptions): Promise<EvaluateResult> {
  const runner = opts.runner ?? gitRunner
  const gh = opts.ghRunner ?? ghRunner
  const glab = opts.glabRunner ?? glabRunner
  const { config } = await loadConfig(opts.repoRoot)
  if (!config?.enabled) return { outcome: 'skipped', segmentCount: 0, locale: 'en' }
  const locale = opts.locale != null ? resolveLocale(opts.locale) : resolveLocale(config.locale)
  const t = makeT(locale)

  let branch: string | null
  if (opts.currentBranch != null) {
    branch = opts.currentBranch
  } else {
    try {
      branch = await queryCurrentBranch(runner, opts.repoRoot)
    } catch (e) {
      if (!(e instanceof RunnerTimeoutError)) throw e
      // git 超时熔断: 连当前分支都无法确认时不进入判定, 直接保守拒绝
      const reason = t('repoTimeout.why')
      await appendAudit(opts.repoRoot, { time: Date.now(), event: 'deny', command, reason }, runner)
      return { outcome: 'deny', reason: { why: reason, next: t('repoTimeout.next') }, segmentCount: 1, locale }
    }
  }
  const env: Env = { repoRoot: opts.repoRoot, config, branch, runner, gh, glab }

  const segments = classify(command, { currentBranch: branch })
  // 模拟分支状态: checkout/switch 段会改变后续段的当前分支; commit/stash/reset --hard 会模拟工作区干净状态
  let simulatedBranch = branch
  let simulatedClean: 'none' | 'staged' | 'unstaged' | 'all' = 'none'
  let simulatedStagedAll = false
  for (const seg of segments) {
    const { facts } = await factsFor(seg, { ...env, branch: simulatedBranch, simulatedClean })
    const decision = decide(seg, facts, config, t)
    if (decision.kind === 'deny') {
      await appendAudit(env.repoRoot, { time: Date.now(), event: 'deny', command, reason: decision.reason }, env.runner)
      return { outcome: 'deny', reason: { why: decision.reason, next: decision.next }, segmentCount: segments.length, locale }
    }
    await logCiReference(seg, env)
    if (seg.kind === 'checkout' && seg.branch != null) simulatedBranch = seg.branch
    if ('stagesAll' in seg) {
      if (seg.stagesAll === true) simulatedStagedAll = true
      else if (seg.stagesAll === false) simulatedStagedAll = false
    }
    if (seg.kind === 'ref-move' && !seg.cleanWorktree) simulatedStagedAll = false
    if ('cleanWorktree' in seg && seg.cleanWorktree) {
      const scope = ('cleanScope' in seg ? seg.cleanScope : undefined) ?? 'all'
      if (scope === 'all') {
        simulatedClean = 'all'
      } else if (scope === 'staged') {
        if (simulatedStagedAll || simulatedClean === 'unstaged') simulatedClean = 'all'
        else if (simulatedClean !== 'all') simulatedClean = 'staged'
      } else if (scope === 'unstaged') {
        if (simulatedClean === 'staged') simulatedClean = 'all'
        else if (simulatedClean !== 'all') simulatedClean = 'unstaged'
      }
    }
  }
  return { outcome: 'allow', segmentCount: segments.length, locale }
}

/** CI 参考(可选适配器): gh pr checks 状态记入审计日志, 查不到自动跳过 */
async function logCiReference(seg: Classified, env: Env): Promise<void> {
  if (!env.config.ci.enabled) return
  if (seg.kind !== 'pr-merge') return
  const state = await ghPrChecks(env.gh, env.repoRoot, seg.pr)
  if (state == null) return
  await appendAudit(env.repoRoot, { time: Date.now(), event: 'ci', command: seg.pr ?? undefined, role: state }, env.runner)
}

/** 按段预取 git 事实(异步 I/O 全部前置, 门禁保持纯函数) */
async function factsFor(seg: Classified, env: Env): Promise<{ facts: GateFacts; head: string | null }> {
  const { config, repoRoot, branch, runner, simulatedClean } = env
  let head: string | null = null
  let prRes: PrTargetResolution | null = null
  let worktreeStatusFact: GateFacts['worktreeStatus'] = null
  let upstreamDivFact: GateFacts['upstreamDivergence'] = null
  let repoTimeout = false

  if (seg.kind === 'pr-merge') {
    // 先试 GitHub gh, 再试 GitLab glab
    const ghInfo = await ghPrInfo(env.gh, repoRoot, seg.pr)
    prRes = resolvePrTarget(ghInfo, config)
    if (!prRes) {
      const glabInfo = await glabMrInfo(env.glab, repoRoot, seg.pr)
      prRes = resolvePrTarget(glabInfo, config)
    }
    head = prRes?.head ?? branch
  }

  const wt = config.worktree
  if (wt) {
    const needWorktreeCheck =
      (seg.kind === 'pr-create' && !!wt.requireCleanOnPr) ||
      ((seg.kind === 'local-merge' || seg.kind === 'pr-merge') && !!wt.requireCleanOnMerge)

    if (needWorktreeCheck) {
      try {
        const realStatus = await getWorktreeStatus(runner, repoRoot)
        if (simulatedClean === 'all') {
          worktreeStatusFact = realStatus ? { staged: 0, unstaged: 0, untracked: realStatus.untracked, isDirty: false } : null
        } else if (simulatedClean === 'staged') {
          worktreeStatusFact = realStatus
            ? { staged: 0, unstaged: realStatus.unstaged, untracked: realStatus.untracked, isDirty: realStatus.unstaged > 0 }
            : null
        } else if (simulatedClean === 'unstaged') {
          worktreeStatusFact = realStatus
            ? { staged: realStatus.staged, unstaged: 0, untracked: realStatus.untracked, isDirty: realStatus.staged > 0 }
            : null
        } else {
          worktreeStatusFact = realStatus
        }
      } catch (e) {
        if (!(e instanceof RunnerTimeoutError)) throw e
        repoTimeout = true
      }
    }

    if (seg.kind === 'pr-create' && wt.requireUpstreamSynced) {
      try {
        upstreamDivFact = await getUpstreamDivergence(runner, repoRoot)
      } catch (e) {
        if (!(e instanceof RunnerTimeoutError)) throw e
        repoTimeout = true
      }
    }
  }

  return {
    head,
    facts: {
      currentBranch: branch,
      ...(prRes ? { resolvePrTarget: () => prRes } : {}),
      ...(worktreeStatusFact ? { worktreeStatus: worktreeStatusFact } : {}),
      ...(upstreamDivFact ? { upstreamDivergence: upstreamDivFact } : {}),
      ...(repoTimeout ? { repoTimeout: true } : {}),
    },
  }
}

function commandText(exec: ToolExecution): string {
  const args = exec.arguments as { command?: unknown } | undefined
  return typeof args?.command === 'string' ? args.command : ''
}

/** 工具调用自带的工作目录参数(DSH bash / pwsh 的 workdir, 兼容 cwd); 相对路径按会话目录解析, 缺省即会话目录 */
function toolWorkdir(exec: ToolExecution, sessionCwd: string): string {
  const args = exec.arguments as { workdir?: unknown; cwd?: unknown } | undefined
  const wd = [args?.workdir, args?.cwd].find((v): v is string => typeof v === 'string' && v.trim() !== '')
  return wd == null ? sessionCwd : resolve(sessionCwd, wd)
}

export type CommandRepoResolution =
  | { kind: 'no-gated' }
  | { kind: 'unmanaged' }
  | { kind: 'config-broken'; repoRoot: string; loaded: ConfigLoadResult }
  | { kind: 'deny-cwd'; reasonKey: 'segmentCwdUnknown' | 'segmentCwdMismatch'; repoRoot: string; config: GuardConfig }
  | { kind: 'resolved'; repoRoot: string; loaded: ConfigLoadResult & { config: GuardConfig } }

export interface ResolveCommandRepoOptions {
  startDir: string
  fallbackDir?: string
  explicitRepoRoot?: string
  runner?: Runner
}

function repoKey(repoRoot: string): string {
  const r = resolve(repoRoot)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** 两个目录是否为同一目录(已规范化; Windows 盘符与路径大小写不敏感) */
function sameDir(a: string, b: string): boolean {
  return repoKey(a) === repoKey(b)
}

/** 统一解析命令所属仓库与分目录合规性(DSH apply 与 CLI check 共用) */
export async function resolveCommandRepo(
  command: string,
  opts: ResolveCommandRepoOptions,
): Promise<CommandRepoResolution> {
  const runner = opts.runner ?? gitRunner
  const { startDir, fallbackDir, explicitRepoRoot } = opts
  const entries = resolveSegmentCwds(command, startDir)
  if (entries.length === 0) return { kind: 'no-gated' }

  const unknownDir = entries.some((e) => e.cwd == null)
  const known = entries.map((e) => e.cwd).filter((d): d is string => d != null)

  if (unknownDir || known.some((d) => !sameDir(d, known[0]))) {
    const candidates: string[] = []
    const seenDirs = new Set<string>()
    for (const d of fallbackDir ? [...known, fallbackDir] : known) {
      const k = repoKey(d)
      if (seenDirs.has(k)) continue
      seenDirs.add(k)
      candidates.push(d)
    }

    const seenRepos = new Set<string>()
    const broken: {
      first?: { repoRoot: string; loaded: ConfigLoadResult }
      strict?: { repoRoot: string; loaded: ConfigLoadResult }
    } = {}

    const inspectRepo = async (repoRoot: string): Promise<CommandRepoResolution | null> => {
      const k = repoKey(repoRoot)
      if (seenRepos.has(k)) return null
      seenRepos.add(k)
      const loaded = await loadConfig(repoRoot)
      if (loaded.config?.enabled) {
        return {
          kind: 'deny-cwd',
          reasonKey: unknownDir ? 'segmentCwdUnknown' : 'segmentCwdMismatch',
          repoRoot,
          config: loaded.config,
        }
      }
      if (loaded.errors.length > 0) {
        if (!broken.first) broken.first = { repoRoot, loaded }
        if (!broken.strict && (loaded.strict === true || loaded.config?.strict === true)) {
          broken.strict = { repoRoot, loaded }
        }
      }
      return null
    }

    for (const d of candidates) {
      const repoRoot =
        explicitRepoRoot && sameDir(d, startDir) ? explicitRepoRoot : await findRepoRoot(runner, d)
      if (!repoRoot) continue
      const hit = await inspectRepo(repoRoot)
      if (hit) return hit
    }

    if (explicitRepoRoot) {
      const hit = await inspectRepo(explicitRepoRoot)
      if (hit) return hit
    }

    const pickedBroken = broken.strict ?? broken.first
    if (pickedBroken) return { kind: 'config-broken', repoRoot: pickedBroken.repoRoot, loaded: pickedBroken.loaded }
    return { kind: 'unmanaged' }
  }

  const dir = known[0]
  const repoRoot =
    explicitRepoRoot && sameDir(dir, startDir)
      ? explicitRepoRoot
      : (await findRepoRoot(runner, dir)) ??
        (fallbackDir && !sameDir(dir, fallbackDir) ? await findRepoRoot(runner, fallbackDir) : null) ??
        explicitRepoRoot ??
        null
  if (!repoRoot) return { kind: 'unmanaged' }

  const loaded = await loadConfig(repoRoot)
  if (loaded.errors.length > 0 || !loaded.config) {
    return { kind: 'config-broken', repoRoot, loaded }
  }
  if (!loaded.config.enabled) {
    return { kind: 'unmanaged' }
  }
  return { kind: 'resolved', repoRoot, loaded: loaded as ConfigLoadResult & { config: GuardConfig } }
}

export function formatDeny(locale: Locale, why: string, next: string): string {
  const t = makeT(locale)
  return `${t('deny.header', { why })}\n${t('deny.next', { next })}`
}

export function apply(ctx: Context, pluginConfig: PluginConfig = {}): void {
  const toolNames = new Set(pluginConfig.toolNames ?? ['pwsh', 'bash'])
  const runner = pluginConfig.runner ?? gitRunner

  ctx.on('tools/pre-execute', async (exec, next) => {
    let strict = false
    try {
      const command = commandText(exec)
      if (!command || !toolNames.has(exec.name)) return next()
      // 按命令实际运行的目录判定(workdir 参数 → 前导 cd → git -C), 而非会话目录: 二者可能是不同的 worktree / 仓库。
      // 无受门禁段直接放行(快路径, 不触发任何 git 查询); 任一受门禁段目录无法静态确定或段间目录不一致则直接拒绝;
      // 推演出的目录不在任何仓库内(目录不存在、cd 失败后 ; 续跑等)时回落到会话目录的仓库, 不因目录推演而放行
      const sessionCwd = exec.agent?.session.header.cwd ?? process.cwd()
      const res = await resolveCommandRepo(command, {
        startDir: toolWorkdir(exec, sessionCwd),
        fallbackDir: sessionCwd,
        runner,
      })
      if (res.kind === 'no-gated' || res.kind === 'unmanaged') return next()
      if (res.kind === 'config-broken') {
        if (res.loaded.strict === true || res.loaded.config?.strict === true) {
          const t = makeT('en')
          return { kind: 'deny', reason: formatDeny('en', t('guardStrictConfigBroken.why'), t('guardStrictConfigBroken.next')) }
        }
        return next()
      }
      if (res.kind === 'deny-cwd') {
        strict = res.config.strict === true
        const locale = resolveLocale(res.config.locale)
        const t = makeT(locale)
        const reason = t(`${res.reasonKey}.why`)
        await appendAudit(res.repoRoot, { time: Date.now(), event: 'deny', command, reason }, runner)
        return { kind: 'deny', reason: formatDeny(locale, reason, t(`${res.reasonKey}.next`)) }
      }

      strict = res.loaded.strict === true || res.loaded.config?.strict === true
      const result = await evaluateCommand(command, { repoRoot: res.repoRoot, runner })
      if (result.outcome === 'deny' && result.reason) {
        return { kind: 'deny', reason: formatDeny(result.locale, result.reason.why, result.reason.next) }
      }
      return next()
    } catch (e) {
      if (e instanceof RunnerTimeoutError) {
        // 超时熔断不走 fail-open: 仓库事实不可读时保守拒绝。
        // 命中此分支即 findRepoRoot 自身超时 —— 没有仓库键可供审计落盘(仓库根已知的超时拒绝由 evaluateCommand 内部记账)
        const t = makeT('en')
        return { kind: 'deny', reason: formatDeny('en', t('repoTimeout.why'), t('repoTimeout.next')) }
      }
      if (strict) {
        // strict: 内部异常也 fail-closed
        const t = makeT('en')
        return { kind: 'deny', reason: formatDeny('en', t('guardStrictInternalError.why', { msg: (e as Error).message }), t('guardStrictInternalError.next')) }
      }
      // 门禁内部故障降级放行, 不阻断工具管道
      ctx.logger?.warn?.(`gitflow-guard: gate internal error, allowed through: ${(e as Error).message}`)
      return next()
    }
  })
}
