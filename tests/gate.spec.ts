import { describe, expect, it } from 'vitest'
import { decide, roleOfBranch } from '../src/gate'
import { makeT } from '../src/i18n'
import type { GateFacts, GuardConfig, PrTargetResolution } from '../src/types'

function makeConfig(over: Partial<GuardConfig> = {}): GuardConfig {
  return {
    enabled: true,
    featurePattern: 'feature/[\\w-]+',
    branches: {
      integration: { branches: ['develop'], update: 'pr' },
      preview: { branches: ['ita1'], update: 'pr' },
      production: { branches: ['prd'], update: 'pr', mergeBy: 'user' },
      archive: { branches: ['main'], update: 'pr', mergeBy: 'user' },
    },
    ci: { enabled: true },
    ...over,
  }
}

const config = makeConfig()
const flexibleIntegration = makeConfig({ branches: { ...config.branches, integration: { branches: ['develop'], update: 'flexible' } } })
const flexiblePreview = makeConfig({ branches: { ...config.branches, preview: { branches: ['ita1'], update: 'flexible' } } })

function facts(over: Partial<GateFacts> = {}): GateFacts {
  return { currentBranch: 'feature/dev-x-01', ...over }
}

function resolve(role: PrTargetResolution['role'], target: string, head?: string) {
  return () => ({ role, target, head: head ?? null }) satisfies PrTargetResolution
}

describe('roleOfBranch', () => {
  it('角色配置优先于 featurePattern', () => {
    expect(roleOfBranch('develop', config)).toBe('integration')
    expect(roleOfBranch('ita1', config)).toBe('preview')
    expect(roleOfBranch('prd', config)).toBe('production')
    expect(roleOfBranch('main', config)).toBe('archive')
    expect(roleOfBranch('feature/dev-x', config)).toBe('feature')
    expect(roleOfBranch('topic/abc', makeConfig({ featurePattern: 'topic/[\\w-]+' }))).toBe('feature')
    expect(roleOfBranch('malicious/feature/dev-x', config)).toBe('other')
    expect(roleOfBranch('feature/dev-x/extra', config)).toBe('other')
    expect(roleOfBranch('random', config)).toBe('other')
  })
})

describe('gate: 直推受保护分支', () => {
  it('推集成分支/预览/生产/归档 → deny', () => {
    expect(decide({ kind: 'push', dst: 'develop', force: false, delete: false }, facts(), config).kind).toBe('deny')
    expect(decide({ kind: 'push', dst: 'ita1', force: false, delete: false }, facts(), config).kind).toBe('deny')
    expect(decide({ kind: 'push', dst: 'prd', force: false, delete: false }, facts(), config).kind).toBe('deny')
    expect(decide({ kind: 'push', dst: 'main', force: false, delete: false }, facts(), config).kind).toBe('deny')
  })

  it('强推受保护分支 → deny', () => {
    const d = decide({ kind: 'push', dst: 'develop', force: true, delete: false }, facts(), config)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toContain('develop')
  })

  it('integration flexible 模式允许直推 feature(非删除)', () => {
    expect(decide({ kind: 'push', dst: 'develop', force: false, delete: false }, facts(), flexibleIntegration).kind).toBe('allow')
  })

  it('flexible 模式仍拒绝带删除语义的直推(突变回归 M2)', () => {
    expect(decide({ kind: 'push', dst: 'develop', force: false, delete: true }, facts(), flexibleIntegration).kind).toBe('deny')
    expect(decide({ kind: 'push', dst: null, force: false, delete: true }, facts({ currentBranch: 'develop' }), flexibleIntegration).kind).toBe('deny')
  })

  it('推 feature 分支 → allow', () => {
    expect(decide({ kind: 'push', dst: 'feature/dev-x-01', force: false, delete: false }, facts(), config).kind).toBe('allow')
  })

  it('推普通分支 → allow', () => {
    expect(decide({ kind: 'push', dst: 'random', force: false, delete: false }, facts(), config).kind).toBe('allow')
  })

  it('dst 为空 → 回退当前分支判定', () => {
    expect(decide({ kind: 'push', dst: null, force: false, delete: false }, facts({ currentBranch: 'develop' }), config).kind).toBe('deny')
  })

  it('--all 推送 → deny', () => {
    expect(decide({ kind: 'push', dst: null, force: false, delete: false, all: true }, facts(), config).kind).toBe('deny')
  })

  it('🟡-5 · --all 推送 + detached HEAD 仍走 all 短路 → deny(命中 pushAll 文案, 非 detached 文案)', () => {
    const d = decide({ kind: 'push', dst: null, force: false, delete: false, all: true }, facts({ currentBranch: null }), config)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/all\/--mirror push would include protected branches/i)
  })
})

describe('gate: 删除受保护分支', () => {
  it('删除受保护分支 → deny, 删除 feature → allow', () => {
    expect(decide({ kind: 'branch-delete', branch: 'develop', force: false }, facts(), config).kind).toBe('deny')
    expect(decide({ kind: 'branch-delete', branch: 'main', force: false }, facts(), config).kind).toBe('deny')
    expect(decide({ kind: 'branch-delete', branch: 'feature/dev-x-01', force: true }, facts(), config).kind).toBe('allow')
  })
})

describe('gate: 本地合入', () => {
  it('在归档/生产上合入 → deny(仅用户亲手)', () => {
    expect(decide({ kind: 'local-merge', source: 'feature/x' }, facts({ currentBranch: 'main' }), config).kind).toBe('deny')
    expect(decide({ kind: 'local-merge', source: 'feature/x' }, facts({ currentBranch: 'prd' }), config).kind).toBe('deny')
  })

  it('集成分支: feature 直接合入 → deny(须 PR), 无 source 同步 → allow, 受保护分支间同步 → allow', () => {
    expect(decide({ kind: 'local-merge', source: 'feature/dev-x-01' }, facts({ currentBranch: 'develop' }), config).kind).toBe('deny')
    expect(decide({ kind: 'local-merge', source: null }, facts({ currentBranch: 'develop' }), config).kind).toBe('allow')
    expect(decide({ kind: 'local-merge', source: 'main' }, facts({ currentBranch: 'develop' }), config).kind).toBe('allow')
  })

  it('集成 flexible: feature 本地合入 → allow', () => {
    expect(decide({ kind: 'local-merge', source: 'feature/dev-x-01' }, facts({ currentBranch: 'develop' }), flexibleIntegration).kind).toBe('allow')
  })

  it('🟡-6 · 预览 flexible: feature 本地合入 → allow(与 integration flexible 对称)', () => {
    expect(decide({ kind: 'local-merge', source: 'feature/dev-x-01' }, facts({ currentBranch: 'ita1' }), flexiblePreview).kind).toBe('allow')
  })

  it('预览分支: feature 本地合入 → deny(须 PR)', () => {
    expect(decide({ kind: 'local-merge', source: 'feature/dev-x-01' }, facts({ currentBranch: 'ita1' }), config).kind).toBe('deny')
    expect(decide({ kind: 'local-merge', source: null }, facts({ currentBranch: 'ita1' }), config).kind).toBe('allow')
  })

  it('在 feature 分支上合并(同步) → allow', () => {
    expect(decide({ kind: 'local-merge', source: 'develop' }, facts({ currentBranch: 'feature/dev-x-01' }), config).kind).toBe('allow')
    expect(decide({ kind: 'local-merge', source: 'ita1' }, facts({ currentBranch: 'feature/dev-x-01' }), config).kind).toBe('allow')
  })
})

describe('gate: 创建 PR/MR', () => {
  it('未指定目标 → deny(引导显式指定)', () => {
    expect(decide({ kind: 'pr-create', target: null }, facts(), config).kind).toBe('deny')
  })

  it('指向集成/预览/生产, 且 head 是 feature → allow', () => {
    expect(decide({ kind: 'pr-create', target: 'develop' }, facts(), config).kind).toBe('allow')
    expect(decide({ kind: 'pr-create', target: 'ita1' }, facts(), config).kind).toBe('allow')
    expect(decide({ kind: 'pr-create', target: 'prd' }, facts(), config).kind).toBe('allow')
  })

  it('指向受保护角色但 head 不是 feature → deny', () => {
    expect(decide({ kind: 'pr-create', target: 'develop' }, facts({ currentBranch: 'develop' }), config).kind).toBe('deny')
    expect(decide({ kind: 'pr-create', target: 'ita1' }, facts({ currentBranch: 'prd' }), config).kind).toBe('deny')
  })

  it('指向归档: 允许建 PR(起草归档 PR), 合并仍限用户', () => {
    expect(decide({ kind: 'pr-create', target: 'main' }, facts(), config).kind).toBe('allow')
    // 合并(decidePrMerge)对 archive 仍 deny
    expect(decide({ kind: 'pr-create', target: 'main' }, facts({ currentBranch: 'develop' }), config).kind).toBe('allow')
  })

  it('指向普通分支/feature 分支 → allow', () => {
    expect(decide({ kind: 'pr-create', target: 'random' }, facts(), config).kind).toBe('allow')
    expect(decide({ kind: 'pr-create', target: 'feature/other' }, facts(), config).kind).toBe('allow')
  })
})

describe('gate: 合并 PR/MR', () => {
  it('目标集成/预览 → allow', () => {
    expect(decide({ kind: 'pr-merge', pr: '1' }, facts({ resolvePrTarget: resolve('integration', 'develop', 'feature/x') }), config).kind).toBe('allow')
    expect(decide({ kind: 'pr-merge', pr: '2' }, facts({ resolvePrTarget: resolve('preview', 'ita1', 'feature/x') }), config).kind).toBe('allow')
  })

  it('目标集成 + mergeBy user → deny(只能用户亲手), reason 指明角色且 next 给出用户亲手操作指引', () => {
    const userIntegration = makeConfig({ branches: { ...config.branches, integration: { branches: ['develop'], update: 'pr', mergeBy: 'user' } } })
    const d = decide({ kind: 'pr-merge', pr: '1' }, facts({ resolvePrTarget: resolve('integration', 'develop', 'feature/x') }), userIntegration)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.reason).toMatch(/integration/i)
      expect(d.reason).toMatch(/only by you/i)
      expect(d.next).toBeTruthy()
    }
  })

  it('目标预览 + mergeBy user → deny(只能用户亲手), reason 指明角色且 next 给出用户亲手操作指引', () => {
    const userPreview = makeConfig({ branches: { ...config.branches, preview: { branches: ['ita1'], update: 'pr', mergeBy: 'user' } } })
    const d = decide({ kind: 'pr-merge', pr: '2' }, facts({ resolvePrTarget: resolve('preview', 'ita1', 'feature/x') }), userPreview)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.reason).toMatch(/preview/i)
      expect(d.reason).toMatch(/only by you/i)
      expect(d.next).toBeTruthy()
    }
  })

  it('目标生产 + mergeBy user → deny(只能用户亲手)', () => {
    expect(decide({ kind: 'pr-merge', pr: '3' }, facts({ resolvePrTarget: resolve('production', 'prd', 'feature/x') }), config).kind).toBe('deny')
  })

  it('目标生产 + mergeBy anyone → allow', () => {
    const relaxed = makeConfig({ branches: { ...config.branches, production: { branches: ['prd'], update: 'pr', mergeBy: 'anyone' } } })
    expect(decide({ kind: 'pr-merge', pr: '3' }, facts({ resolvePrTarget: resolve('production', 'prd', 'feature/x') }), relaxed).kind).toBe('allow')
  })

  it('目标归档 → deny', () => {
    expect(decide({ kind: 'pr-merge', pr: '4' }, facts({ resolvePrTarget: resolve('archive', 'main', 'feature/x') }), config).kind).toBe('deny')
  })

  it('目标归档 + mergeBy anyone → allow', () => {
    const relaxed = makeConfig({ branches: { ...config.branches, archive: { branches: ['main'], update: 'pr', mergeBy: 'anyone' } } })
    expect(decide({ kind: 'pr-merge', pr: '4' }, facts({ resolvePrTarget: resolve('archive', 'main', 'feature/x') }), relaxed).kind).toBe('allow')
  })

  it('目标其他 → allow', () => {
    expect(decide({ kind: 'pr-merge', pr: '5' }, facts({ resolvePrTarget: resolve('other', 'random', 'feature/x') }), config).kind).toBe('allow')
  })

  it('目标无法解析(gh/glab 查询失败)一律 deny —— head 是 feature 也不放行(PR 可能实际指向 production)', () => {
    const d = decide({ kind: 'pr-merge', pr: '6' }, facts({ currentBranch: 'feature/x' }), config)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toMatch(/cannot confirm the pr\/mr target/i)
    expect(decide({ kind: 'pr-merge', pr: '6' }, facts({ currentBranch: 'develop' }), config).kind).toBe('deny')
    expect(decide({ kind: 'pr-merge', pr: '6' }, facts({ currentBranch: null }), config).kind).toBe('deny')
  })
})

describe('gate: 其他', () => {
  it('checkout / guard-cli(status,other) 放行', () => {
    expect(decide({ kind: 'checkout', branch: 'develop' }, facts(), config).kind).toBe('allow')
    expect(decide({ kind: 'guard-cli', sub: 'status' }, facts(), config).kind).toBe('allow')
    expect(decide({ kind: 'guard-cli', sub: 'other' }, facts(), config).kind).toBe('allow')
  })

  it('ref-update 未知目标(update-ref --stdin, branch: null) → 保守 deny(支持中英文案)', () => {
    const dEn = decide({ kind: 'ref-update', branch: null, delete: false }, facts(), config)
    expect(dEn.kind).toBe('deny')
    if (dEn.kind === 'deny') {
      expect(dEn.reason).toMatch(/update-ref --stdin/i)
      expect(dEn.next).toBeTruthy()
    }
    const dZh = decide({ kind: 'ref-update', branch: null, delete: true }, facts(), config, makeT('zh'))
    expect(dZh.kind).toBe('deny')
    if (dZh.kind === 'deny') {
      expect(dZh.reason).toContain('update-ref --stdin')
      expect(dZh.next).toBeTruthy()
    }
  })

  it('pr-create 显式指定 head 时按 head 而非 currentBranch 校验角色', () => {
    // 当前在 feature 分支, 但 --head 指定了受保护分支 develop → deny
    expect(decide({ kind: 'pr-create', target: 'main', head: 'develop' }, facts({ currentBranch: 'feature/x' }), config).kind).toBe('allow')
    expect(decide({ kind: 'pr-create', target: 'ita1', head: 'develop' }, facts({ currentBranch: 'feature/x' }), config).kind).toBe('deny')
    // 当前在 develop, 但 --head 显式指定 feature/y → allow
    expect(decide({ kind: 'pr-create', target: 'develop', head: 'feature/y' }, facts({ currentBranch: 'develop' }), config).kind).toBe('allow')
  })
})

describe('gate: 仓库事实超时熔断 (repoTimeout)', () => {
  it('repoTimeout → 一律 deny(超时先行于分类判定), reason/next 命中超时文案', () => {
    // 本可放行的动作(push feature / checkout)在事实不可读时也必须保守拒绝
    const push = decide({ kind: 'push', dst: 'feature/dev-x-01', force: false, delete: false }, facts({ repoTimeout: true }), config)
    expect(push.kind).toBe('deny')
    if (push.kind === 'deny') {
      expect(push.reason).toMatch(/timed out/i)
      expect(push.next).toBeTruthy()
    }
    expect(decide({ kind: 'checkout', branch: 'develop' }, facts({ repoTimeout: true }), config).kind).toBe('deny')
  })

  it('repoTimeout 文案随 locale 一致(zh)', () => {
    const d = decide({ kind: 'push', dst: 'feature/dev-x-01', force: false, delete: false }, facts({ repoTimeout: true }), config, makeT('zh'))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.reason).toContain('超时')
      expect(d.next).toBeTruthy()
    }
  })
})

describe('gate: 工作区状态与上游偏离门禁 (worktree guard)', () => {
  const wtConfig = makeConfig({
    worktree: {
      requireCleanOnPr: true,
      requireCleanOnMerge: true,
      allowUntracked: true,
      requireUpstreamSynced: true,
    },
  })

  it('pr-create: 工作区脏 → deny', () => {
    const dirtyFacts = facts({
      worktreeStatus: { staged: 1, unstaged: 0, untracked: 0, isDirty: true },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, dirtyFacts, wtConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toMatch(/uncommitted changes/i)
    }
  })

  it('pr-create: allowUntracked=false 时存在未追踪文件 → deny', () => {
    const strictUntrackedConfig = makeConfig({
      worktree: {
        requireCleanOnPr: true,
        allowUntracked: false,
      },
    })
    const untrackedFacts = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 2, isDirty: false },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, untrackedFacts, strictUntrackedConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toMatch(/untracked/i)
    }
  })

  it('pr-create: requireUpstreamSynced 且落后 upstream → deny', () => {
    const behindFacts = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 0, isDirty: false },
      upstreamDivergence: { ahead: 1, behind: 2 },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, behindFacts, wtConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toMatch(/behind upstream/i)
    }
  })

  it('pr-create: 干净且已同步 → allow', () => {
    const cleanFacts = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 0, isDirty: false },
      upstreamDivergence: { ahead: 1, behind: 0 },
    })
    expect(decide({ kind: 'pr-create', target: 'develop' }, cleanFacts, wtConfig).kind).toBe('allow')
  })

  it('local-merge / pr-merge: requireCleanOnMerge 且工作区脏 → deny', () => {
    const dirtyFacts = facts({
      currentBranch: 'feature/dev-x-01',
      worktreeStatus: { staged: 0, unstaged: 1, untracked: 0, isDirty: true },
    })
    expect(decide({ kind: 'local-merge', source: 'develop' }, dirtyFacts, wtConfig).kind).toBe('deny')

    const prFacts = facts({
      resolvePrTarget: resolve('integration', 'develop', 'feature/dev-x-01'),
      worktreeStatus: { staged: 1, unstaged: 0, untracked: 0, isDirty: true },
    })
    expect(decide({ kind: 'pr-merge', pr: '10' }, prFacts, wtConfig).kind).toBe('deny')
  })
})

describe('gate: Wave 1 安全加固回归', () => {
  it('ref-move 显式目标分支(2 参 rebase <upstream> <branch>): 目标受保护即 deny(即使当前在 feature)', () => {
    expect(decide({ kind: 'ref-move', branch: 'develop' }, facts({ currentBranch: 'feature/x' }), config).kind).toBe('deny')
    expect(decide({ kind: 'ref-move', branch: 'main' }, facts({ currentBranch: 'feature/x' }), config).kind).toBe('deny')
    expect(decide({ kind: 'ref-move', branch: 'feature/y' }, facts({ currentBranch: 'feature/x' }), config).kind).toBe('allow')
  })

  it('local-merge 多分支章鱼合并(git merge main feature/x): 任一来源非受保护即 deny', () => {
    expect(
      decide({ kind: 'local-merge', source: 'main', sources: ['main', 'feature/x'] }, facts({ currentBranch: 'develop' }), config).kind,
    ).toBe('deny')
    expect(
      decide({ kind: 'local-merge', source: 'main', sources: ['main', 'ita1'] }, facts({ currentBranch: 'develop' }), config).kind,
    ).toBe('allow')
  })

  it('ref-update fromCurrentBranch=true: 优先取模拟后的 facts.currentBranch', () => {
    expect(
      decide(
        { kind: 'ref-update', branch: 'feature/x', delete: false, fromCurrentBranch: true },
        facts({ currentBranch: 'develop' }),
        config,
      ).kind,
    ).toBe('deny')
    expect(
      decide(
        { kind: 'ref-update', branch: 'develop', delete: false, fromCurrentBranch: true },
        facts({ currentBranch: 'feature/x' }),
        config,
      ).kind,
    ).toBe('allow')
    // detached HEAD 时 1 参改名无当前分支可改, 不误报 refUpdateUnknown
    expect(
      decide(
        { kind: 'ref-update', branch: null, delete: false, fromCurrentBranch: true },
        facts({ currentBranch: null }),
        config,
      ).kind,
    ).toBe('allow')
  })
})
