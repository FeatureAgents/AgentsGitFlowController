// 共享类型: 分支角色 / 项目配置 / 命令分类 / 门禁决策

/** 角色更新方式: pr = 只能 PR/MR 合入; flexible = 允许 feature 直推/本地合入 */
export type UpdateMode = 'pr' | 'flexible'

/** 合并权限: user = 只能用户亲手点合并; anyone = 放行 agent 走 PR 合并 */
export type MergeBy = 'user' | 'anyone'

/** 单个角色的分支集合与规则(分支条目支持精确名或正则, 由 config 层规范化) */
export interface BranchRole {
  branches: string[]
  update?: UpdateMode
  mergeBy?: MergeBy
}

/** 分支角色: integration 必填(缺省由内置默认提供); 其余(preview/production/archive)可选, 配了才启用对应保护 */
export interface BranchRoles {
  integration: BranchRole
  preview?: BranchRole
  production?: BranchRole
  archive?: BranchRole
}

/** CI 适配器开关(可选增强, 仅日志参考) */
export interface CiConfig {
  enabled: boolean
}

/** 工作区与偏离度门禁配置(可选增强) */
export interface WorktreeConfig {
  /** 发起 PR (pr-create) 时是否要求暂存区与工作区干净 (默认 false) */
  requireCleanOnPr?: boolean
  /** 执行合并 (local-merge / pr-merge) 时是否要求暂存区与工作区干净 (默认 false) */
  requireCleanOnMerge?: boolean
  /** 是否允许存在未追踪文件 (??)。为 false 时存在未追踪文件即视为脏 (默认 true) */
  allowUntracked?: boolean
  /** 发起 PR 时是否要求已同步上游基线 (behind upstream == 0) (默认 false) */
  requireUpstreamSynced?: boolean
}

/** 文案语言: 默认 en; 'zh' 切中文; 可经 registerLocale 运行时扩展(保留字面量提示的宽字符串) */
export type Locale = 'en' | 'zh' | (string & {})

/** 项目配置(来自 gitflow-guard.config.json, opt-in 启用) */
export interface GuardConfig {
  enabled: boolean
  /** 自由开发的 feature/发布分支识别正则 */
  featurePattern: string
  branches: BranchRoles
  ci: CiConfig
  /** 工作区与偏离度门禁 */
  worktree?: WorktreeConfig
  /** 用户可见文案语言(默认 'en'; 缺失时按 'en' 处理) */
  locale?: Locale
  /** fail-closed 策略位: true 时配置异常/内部异常改为拦截(默认 fail-open 放行) */
  strict?: boolean
}

/** 分支角色名(门禁判定对象) */
export type BranchRoleName = 'feature' | 'integration' | 'preview' | 'production' | 'archive' | 'other'

/** 命令分类结果 */
export interface PushClassified {
  kind: 'push'
  /** 目标分支(未指定时为 null, 由门禁回退到当前分支) */
  dst: string | null
  force: boolean
  delete: boolean
  /** --all / --mirror 推送所有分支(门禁一律拒绝) */
  all?: boolean
}

export interface LocalMergeClassified {
  kind: 'local-merge'
  /** 被合并的分支名(首个来源, 兼容旧消费者) */
  source: string | null
  /** 多分支章鱼合并时的全部来源分支 */
  sources?: string[]
}

export interface PrCreateClassified {
  kind: 'pr-create'
  /** --base 值(未指定为 null) */
  target: string | null
  /** --head / -H / --source-branch 值(未指定时省略或为 null) */
  head?: string | null
}

export interface PrMergeClassified {
  kind: 'pr-merge'
  /** PR/MR 号(未指定为 null) */
  pr: string | null
}

export interface BranchDeleteClassified {
  kind: 'branch-delete'
  branch: string | null
  force: boolean
}

/** 分支切换(checkout/switch): 门禁放行, 但 evaluateCommand 用它模拟后续段的分支状态 */
export interface CheckoutClassified {
  kind: 'checkout'
  /** 目标分支(null = 文件模式/未知, 不改变分支) */
  branch: string | null
}

export interface GuardCliClassified {
  kind: 'guard-cli'
  sub: 'status' | 'other'
}

/** git update-ref 直改 refs(plumbing): 受保护分支一律拒绝 */
export interface RefUpdateClassified {
  kind: 'ref-update'
  /** 目标分支(剥离 refs/heads/ 前缀后, 供角色比对) */
  branch: string | null
  delete: boolean
  /** 目标来自执行时的当前分支(如 1 参 `git branch -m <new>`), 门禁优先按模拟后的 facts.currentBranch 判定 */
  fromCurrentBranch?: boolean
}

/** 本地改写当前分支 tip 的命令(reset / rebase / commit --amend / filter-branch): 门禁按目标分支或(模拟)当前分支角色判定 */
export interface RefMoveClassified {
  kind: 'ref-move'
  /** 显式目标分支(如 2 参 `git rebase <upstream> <branch>`); 未指定时按 facts.currentBranch 判定 */
  branch?: string | null
  /** 是否重置/清理工作区 (如 reset --hard / commit --amend) */
  cleanWorktree?: boolean
  /** 清理范围: all = 暂存区与未暂存(默认); staged = 仅暂存区(无 -a 的 commit); unstaged = 仅未暂存(如 git restore .) */
  cleanScope?: 'all' | 'staged' | 'unstaged'
}

export interface OtherClassified {
  kind: 'other'
  /** 是否清理或提交工作区 (如 commit / stash / restore) */
  cleanWorktree?: boolean
  /** 清理范围: all = 暂存区与未暂存(默认); staged = 仅暂存区(无 -a 的 commit); unstaged = 仅未暂存(如 git restore .) */
  cleanScope?: 'all' | 'staged' | 'unstaged'
  /** 是否全量暂存(如 git add . / -A / -u), 供后续 commit 合并推演 */
  stagesAll?: boolean
}

/**
 * 带外别名定义通道(--config-env=alias.* / GIT_CONFIG_KEY_n=alias.*): 别名值来自环境变量,
 * 守卫看不到其内容因而无法展开判定; 正常开发不会用这些通道定义别名, 一律拒绝。
 */
export interface AliasSmuggleClassified {
  kind: 'alias-smuggle'
}

export type Classified =
  | PushClassified
  | LocalMergeClassified
  | PrCreateClassified
  | PrMergeClassified
  | BranchDeleteClassified
  | CheckoutClassified
  | GuardCliClassified
  | RefUpdateClassified
  | RefMoveClassified
  | AliasSmuggleClassified
  | OtherClassified

/** 分类所需上下文(解析 HEAD / 无 refspec 等歧义) */
export interface ClassifyContext {
  currentBranch?: string | null
}

/** 工作区与暂存区状态事实 */
export interface WorktreeStatusFact {
  staged: number
  unstaged: number
  untracked: number
  isDirty: boolean
}

/** 分支与上游基线偏离度事实 */
export interface DivergenceFact {
  ahead: number
  behind: number
}

/** 门禁所需的 git 事实(由插件/CLI 从本地 git 只读查询获得) */
export interface GateFacts {
  currentBranch: string | null
  /** PR/MR 目标解析(平台适配器); 解析失败返回 null */
  resolvePrTarget?: (pr: string | null) => PrTargetResolution | null
  /** 本地暂存区/工作区状态 */
  worktreeStatus?: WorktreeStatusFact | null
  /** 相对 upstream 的偏离事实 */
  upstreamDivergence?: DivergenceFact | null
  /** git 只读查询超时熔断: 无法确认仓库事实时保守拒绝, 不得折算成"不受保护" */
  repoTimeout?: boolean
}

/** PR 解析结果: 目标角色 + head 分支 + 目标分支名(来自 gh/glab view) */
export interface PrTargetResolution {
  role: BranchRoleName | null
  target: string | null
  head?: string | null
}

/** 门禁决策 */
export type GateDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; next: string }

/** wire 目标客户端枚举(dsh/pi 为进程内接入, 无 hook 文件, 仅输出接入引导) */
export type ClientId = 'dsh' | 'claude' | 'codex' | 'opencode' | 'antigravity' | 'pi' | 'cursor'
