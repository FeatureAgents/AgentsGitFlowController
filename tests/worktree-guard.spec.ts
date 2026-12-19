import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decide } from '../src/gate'
import { evaluateCommand } from '../src/index'
import { getWorktreeStatus, getUpstreamDivergence, ghPrChecks, RunnerTimeoutError } from '../src/repo'
import { makeT } from '../src/i18n'
import type { GateFacts, GuardConfig, PrTargetResolution } from '../src/types'
import type { RunResult, Runner } from '../src/repo'

function fakeRunner(map: Record<string, Partial<RunResult>>): Runner {
  return {
    async run(args) {
      const key = args.join(' ')
      const match = Object.entries(map).find(([k]) => key.startsWith(k))
      if (match) return { code: 0, stdout: '', stderr: '', ...match[1] }
      if (key === 'branch --show-current') return { code: 0, stdout: 'feature/dev-x-01\n', stderr: '' }
      if (args[0] === 'rev-parse') return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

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

function facts(over: Partial<GateFacts> = {}): GateFacts {
  return { currentBranch: 'feature/dev-x-01', ...over }
}

function resolve(role: PrTargetResolution['role'], target: string, head?: string) {
  return () => ({ role, target, head: head ?? null }) satisfies PrTargetResolution
}

describe('worktree-guard: 1. 状态解析与采集层 (Repo Layer Facts Extraction)', () => {
  it('1.1 纯暂存区修改 (staged only: A/M/D/R/C)', async () => {
    const porcelain = ['A  new-file.ts', 'M  modified.ts', 'D  deleted.ts', 'R  old.ts -> new.ts'].join('\n')
    const runner = fakeRunner({ 'status --porcelain': { stdout: porcelain } })
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res!.staged).toBe(4)
    expect(res!.unstaged).toBe(0)
    expect(res!.untracked).toBe(0)
    expect(res!.isDirty).toBe(true)
  })

  it('1.2 纯工作区未暂存修改 (unstaged only: M/D)', async () => {
    const porcelain = [' M modified.ts', ' D deleted.ts'].join('\n')
    const runner = fakeRunner({ 'status --porcelain': { stdout: porcelain } })
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res!.staged).toBe(0)
    expect(res!.unstaged).toBe(2)
    expect(res!.untracked).toBe(0)
    expect(res!.isDirty).toBe(true)
  })

  it('1.3 暂存与未暂存同时存在 (staged & unstaged: MM/AD/MD)', async () => {
    const porcelain = ['MM both.ts', 'AM added-and-modified.ts'].join('\n')
    const runner = fakeRunner({ 'status --porcelain': { stdout: porcelain } })
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res!.staged).toBe(2)
    expect(res!.unstaged).toBe(2)
    expect(res!.isDirty).toBe(true)
  })

  it('1.4 纯未追踪文件 (untracked only: ??)', async () => {
    const porcelain = ['?? scratch.py', '?? notes.txt', '?? test-output/'].join('\n')
    const runner = fakeRunner({ 'status --porcelain': { stdout: porcelain } })
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res!.staged).toBe(0)
    expect(res!.unstaged).toBe(0)
    expect(res!.untracked).toBe(3)
    expect(res!.isDirty).toBe(false) // 未追踪文件不计为已追踪脏改动
  })

  it('1.5 完全干净工作区', async () => {
    const runner = fakeRunner({ 'status --porcelain': { stdout: '' } })
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res!.staged).toBe(0)
    expect(res!.unstaged).toBe(0)
    expect(res!.untracked).toBe(0)
    expect(res!.isDirty).toBe(false)
  })

  it('1.6 Git 状态查询异常时返回 null (遵循 fail-closed，不可误报干净)', async () => {
    const runner: Runner = {
      async run() {
        return { code: 128, stdout: '', stderr: 'fatal: not a git repo' }
      },
    }
    const res = await getWorktreeStatus(runner, '/fake')
    expect(res).toBeNull()
  })

  it('1.7 Upstream 偏离度解析 (ahead / behind)', async () => {
    const runner = fakeRunner({ 'rev-list --left-right': { stdout: '4\t2\n' } })
    const res = await getUpstreamDivergence(runner, '/fake')
    expect(res).toEqual({ ahead: 4, behind: 2 })
  })

  it('1.8 Upstream 不存在时解析为 null (fail-safe)', async () => {
    const runner: Runner = {
      async run() {
        return { code: 128, stdout: '', stderr: 'fatal: no upstream configured' }
      },
    }
    const res = await getUpstreamDivergence(runner, '/fake')
    expect(res).toBeNull()
  })
})

describe('worktree-guard: 2. 门禁决策层纯函数验证 (Gate Decision Rules)', () => {
  const fullWorktreeConfig = makeConfig({
    worktree: {
      requireCleanOnPr: true,
      requireCleanOnMerge: true,
      allowUntracked: true,
      requireUpstreamSynced: true,
    },
  })

  it('2.1 PR 创建: 工作区脏 → deny 并输出详细 staged/unstaged 数', () => {
    const f = facts({
      worktreeStatus: { staged: 2, unstaged: 1, untracked: 0, isDirty: true },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, f, fullWorktreeConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toContain('2 staged, 1 unstaged')
      expect(res.next).toMatch(/git commit|git stash/i)
    }
  })

  it('2.1b PR 创建与合并: 工作区状态未知 (null) 且要求干净 → deny (fail-closed)', () => {
    const f = facts({ worktreeStatus: null })
    const resPr = decide({ kind: 'pr-create', target: 'develop' }, f, fullWorktreeConfig)
    expect(resPr.kind).toBe('deny')
    if (resPr.kind === 'deny') {
      expect(resPr.reason).toMatch(/cannot determine worktree status/i)
    }

    const resMerge = decide({ kind: 'pr-merge', pr: '1' }, facts({ resolvePrTarget: resolve('integration', 'develop', 'feature/x'), worktreeStatus: null }), fullWorktreeConfig)
    expect(resMerge.kind).toBe('deny')
    if (resMerge.kind === 'deny') {
      expect(resMerge.reason).toMatch(/cannot determine worktree status/i)
    }
  })

  it('2.2 PR 创建: 存在未追踪文件且 allowUntracked=false → deny', () => {
    const strictConfig = makeConfig({
      worktree: {
        requireCleanOnPr: true,
        allowUntracked: false,
      },
    })
    const f = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 3, isDirty: false },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, f, strictConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toContain('3 untracked file(s)')
      expect(res.next).toMatch(/git add|\.gitignore/i)
    }
  })

  it('2.3 PR 创建: 存在未追踪文件但 allowUntracked=true (默认) → 放行', () => {
    const permissiveConfig = makeConfig({
      worktree: {
        requireCleanOnPr: true,
        allowUntracked: true,
      },
    })
    const f = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 5, isDirty: false },
    })
    expect(decide({ kind: 'pr-create', target: 'develop' }, f, permissiveConfig).kind).toBe('allow')
  })

  it('2.4 PR 创建: requireUpstreamSynced 且 behind > 0 → deny', () => {
    const f = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 0, isDirty: false },
      upstreamDivergence: { ahead: 1, behind: 4 },
    })
    const res = decide({ kind: 'pr-create', target: 'develop' }, f, fullWorktreeConfig)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect(res.reason).toContain('4 commit(s) behind upstream')
      expect(res.next).toMatch(/git fetch && git rebase/i)
    }
  })

  it('2.5 PR 创建: upstream synced (behind = 0, ahead >= 0) → allow', () => {
    const f = facts({
      worktreeStatus: { staged: 0, unstaged: 0, untracked: 0, isDirty: false },
      upstreamDivergence: { ahead: 3, behind: 0 },
    })
    expect(decide({ kind: 'pr-create', target: 'develop' }, f, fullWorktreeConfig).kind).toBe('allow')
  })

  it('2.6 本地合并: requireCleanOnMerge 且工作区脏 → deny', () => {
    const f = facts({
      currentBranch: 'feature/dev-x-01',
      worktreeStatus: { staged: 1, unstaged: 0, untracked: 0, isDirty: true },
    })
    const res = decide({ kind: 'local-merge', source: 'develop' }, f, fullWorktreeConfig)
    expect(res.kind).toBe('deny')
  })

  it('2.7 PR 合并: requireCleanOnMerge 且工作区脏 → deny', () => {
    const f = facts({
      resolvePrTarget: resolve('integration', 'develop', 'feature/dev-x-01'),
      worktreeStatus: { staged: 0, unstaged: 1, untracked: 0, isDirty: true },
    })
    const res = decide({ kind: 'pr-merge', pr: '100' }, f, fullWorktreeConfig)
    expect(res.kind).toBe('deny')
  })

  it('2.8 推送操作不受 worktree 阻断 (开发中允许分步 push)', () => {
    const f = facts({
      worktreeStatus: { staged: 1, unstaged: 2, untracked: 3, isDirty: true },
    })
    expect(decide({ kind: 'push', dst: 'feature/dev-x-01', force: false, delete: false }, f, fullWorktreeConfig).kind).toBe('allow')
  })
})

describe('worktree-guard: 3. 复合命令序列模拟 (Compound Pipeline Simulation)', () => {
  function tempRepoWithConfig(worktreeConfig: GuardConfig['worktree']): string {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-wt-eval-'))
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(
      join(dir, 'gitflow-guard.config.json'),
      JSON.stringify({
        enabled: true,
        branches: { integration: ['develop'] },
        worktree: worktreeConfig,
      }),
    )
    return dir
  }

  it('3.1 git add . && git commit && gh pr create → 识别前序 commit 并放行', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const runner = fakeRunner({
        'status --porcelain': { stdout: 'M  tracked.ts\n' },
      })
      const cmd = 'git add . && git commit -m "feat: complete" && gh pr create --base develop'
      const res = await evaluateCommand(cmd, {
        repoRoot: dir,
        runner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(res.outcome).toBe('allow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.2 git stash && gh pr create → 识别前序 stash 并放行', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const runner = fakeRunner({
        'status --porcelain': { stdout: ' M tracked.ts\n' },
      })
      const cmd = 'git stash && gh pr create --base develop'
      const res = await evaluateCommand(cmd, {
        repoRoot: dir,
        runner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(res.outcome).toBe('allow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.3 git reset --hard && gh pr create → 识别前序 reset --hard 并放行', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const runner = fakeRunner({
        'status --porcelain': { stdout: ' M tracked.ts\n' },
      })
      const cmd = 'git reset --hard HEAD && gh pr create --base develop'
      const res = await evaluateCommand(cmd, {
        repoRoot: dir,
        runner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(res.outcome).toBe('allow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.4 仅 git add . 未 commit 就发起 PR → 保持拦截', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const runner = fakeRunner({
        'status --porcelain': { stdout: 'M  staged-only.ts\n' },
      })
      const cmd = 'git add . && gh pr create --base develop'
      const res = await evaluateCommand(cmd, {
        repoRoot: dir,
        runner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(res.outcome).toBe('deny')
      expect(res.reason?.why).toMatch(/uncommitted changes/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.5 requireCleanOnMerge: local-merge 与 pr-merge 集成拦截脏工作区', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnMerge: true })
    try {
      const dirtyRunner = fakeRunner({
        'status --porcelain': { stdout: ' M dirty.ts\n' },
      })
      const localRes = await evaluateCommand('git merge develop', {
        repoRoot: dir,
        runner: dirtyRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(localRes.outcome).toBe('deny')
      expect(localRes.reason?.why).toMatch(/uncommitted changes/i)

      const prRunner = fakeRunner({
        'status --porcelain': { stdout: ' M dirty.ts\n' },
        'pr view 10 --json': { stdout: '{"baseRefName":"develop","headRefName":"feature/dev-x-01"}' },
      })
      const prRes = await evaluateCommand('gh pr merge 10', {
        repoRoot: dir,
        runner: prRunner,
        ghRunner: prRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(prRes.outcome).toBe('deny')
      expect(prRes.reason?.why).toMatch(/uncommitted changes/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.6 git stash list/show/drop && gh pr create 不绕过脏工作区门禁', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const runner = fakeRunner({
        'status --porcelain': { stdout: ' M dirty.ts\n' },
      })
      for (const cmd of [
        'git stash list && gh pr create --base develop',
        'git stash show && gh pr create --base develop',
        'git stash drop && gh pr create --base develop',
      ]) {
        const res = await evaluateCommand(cmd, {
          repoRoot: dir,
          runner,
          currentBranch: 'feature/dev-x-01',
        })
        expect(res.outcome, cmd).toBe('deny')
        expect(res.reason?.why, cmd).toMatch(/uncommitted changes/i)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.7 git commit 边界: 无 -a 且存在未暂存修改时仍拦截; -am 或先 git add . 后放行', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const unstagedRunner = fakeRunner({
        'status --porcelain': { stdout: ' M unstaged.ts\n' },
      })
      const blocked = await evaluateCommand('git commit -m "wip" && gh pr create --base develop', {
        repoRoot: dir,
        runner: unstagedRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(blocked.outcome).toBe('deny')
      expect(blocked.reason?.why).toMatch(/uncommitted changes/i)

      const allowedAm = await evaluateCommand('git commit -am "done" && gh pr create --base develop', {
        repoRoot: dir,
        runner: unstagedRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(allowedAm.outcome).toBe('allow')

      const allowedAdd = await evaluateCommand('git add . && git commit -m "done" && gh pr create --base develop', {
        repoRoot: dir,
        runner: unstagedRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(allowedAdd.outcome).toBe('allow')

      // 伪造绕过封堵: dry-run / 单文件 add / -ma / stash -- pathspec 均不能绕过脏工作区门禁
      for (const bypassCmd of [
        'git add --dry-run . && git commit --allow-empty -m x && gh pr create --base develop',
        'git add foo.ts && git commit -m "done" && gh pr create --base develop',
        'git commit -ma && gh pr create --base develop',
        'git stash push -- a.txt && gh pr create --base develop',
        'git commit --dry-run -a -m x && gh pr create --base develop',
        'git add . && git commit --dry-run -m x && gh pr create --base develop',
        'git commit --short -a && gh pr create --base develop',
      ]) {
        const res = await evaluateCommand(bypassCmd, {
          repoRoot: dir,
          runner: unstagedRunner,
          currentBranch: 'feature/dev-x-01',
        })
        expect(res.outcome, bypassCmd).toBe('deny')
      }

      // 纯暂存改动(无未暂存)下普通 git commit 命中 simulatedClean === 'staged' 应放行
      const stagedOnlyRunner = fakeRunner({
        'status --porcelain': { stdout: 'M  staged.ts\n' },
      })
      const allowedStagedCommit = await evaluateCommand('git commit -m "done" && gh pr create --base develop', {
        repoRoot: dir,
        runner: stagedOnlyRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(allowedStagedCommit.outcome).toBe('allow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.8 git restore 作用域校验: --staged 单文件/全量不绕过未暂存脏改动; restore . 仅清 unstaged; -SW . 全清', async () => {
    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const unstagedRunner = fakeRunner({ 'status --porcelain': { stdout: ' M unstaged.ts\n' } })
      const stagedRunner = fakeRunner({ 'status --porcelain': { stdout: 'M  staged.ts\n' } })
      const bothRunner = fakeRunner({ 'status --porcelain': { stdout: 'MM both.ts\n' } })

      // 单文件 / --staged / add . && restore --staged . 均不能绕过脏工作区
      for (const cmd of [
        'git restore --staged a.txt && gh pr create --base develop',
        'git restore --staged . && gh pr create --base develop',
        'git add . && git restore --staged . && gh pr create --base develop',
        'git add . && git restore --staged . && git commit -m "wip" && gh pr create --base develop',
        'git restore a.txt && gh pr create --base develop',
        'git restore -p . && gh pr create --base develop',
      ]) {
        const res = await evaluateCommand(cmd, { repoRoot: dir, runner: unstagedRunner, currentBranch: 'feature/dev-x-01' })
        expect(res.outcome, cmd).toBe('deny')
      }

      // 纯 staged 脏工作区上 git restore --staged . 只是退回工作区, 工作区依然脏 → 必须拦截
      expect(
        (await evaluateCommand('git restore --staged . && gh pr create --base develop', { repoRoot: dir, runner: stagedRunner, currentBranch: 'feature/dev-x-01' })).outcome,
      ).toBe('deny')

      // git restore . 清理 unstaged(纯 unstaged 放行, 但有 staged 改动时仍拦截)
      expect(
        (await evaluateCommand('git restore . && gh pr create --base develop', { repoRoot: dir, runner: unstagedRunner, currentBranch: 'feature/dev-x-01' })).outcome,
      ).toBe('allow')
      expect(
        (await evaluateCommand('git restore . && gh pr create --base develop', { repoRoot: dir, runner: stagedRunner, currentBranch: 'feature/dev-x-01' })).outcome,
      ).toBe('deny')

      // git restore -SW . / --staged --worktree . 全清
      expect(
        (await evaluateCommand('git restore -SW . && gh pr create --base develop', { repoRoot: dir, runner: bothRunner, currentBranch: 'feature/dev-x-01' })).outcome,
      ).toBe('allow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.9 getWorktreeStatus 超时抛 RunnerTimeoutError 且 evaluateCommand 按 repoTimeout 拒绝', async () => {
    const timedOutRunner: Runner = {
      async run(args) {
        if (args[0] === 'status') return { code: 1, stdout: '', stderr: '', timedOut: true }
        if (args[0] === 'branch') return { code: 0, stdout: 'feature/dev-x-01\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    await expect(getWorktreeStatus(timedOutRunner, '/fake')).rejects.toThrow(RunnerTimeoutError)

    const dir = tempRepoWithConfig({ requireCleanOnPr: true })
    try {
      const res = await evaluateCommand('gh pr create --base develop', {
        repoRoot: dir,
        runner: timedOutRunner,
        currentBranch: 'feature/dev-x-01',
      })
      expect(res.outcome).toBe('deny')
      expect(res.reason?.why).toMatch(/timed out/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('3.10 ghPrChecks 将 ERROR/TIMED_OUT/ACTION_REQUIRED/CANCELLED/STARTUP_FAILURE 归为 FAILURE', async () => {
    for (const state of ['ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE']) {
      const r: Runner = {
        async run() {
          return { code: 0, stdout: JSON.stringify([{ state: 'SUCCESS' }, { state }]), stderr: '' }
        },
      }
      expect(await ghPrChecks(r, '/fake', '12'), state).toBe('FAILURE')
    }
  })
})

describe('worktree-guard: 4. 中英双语与文案插值 (I18n Localization Tests)', () => {
  it('4.1 en 英文文案正确渲染数字插值', () => {
    const t = makeT('en')
    expect(t('denyDirtyWorktree.why', { staged: '3', unstaged: '2' })).toBe('Working tree has uncommitted changes (3 staged, 2 unstaged)')
    expect(t('denyUntrackedWorktree.why', { untracked: '4' })).toBe('Working tree has 4 untracked file(s)')
    expect(t('denyBehindUpstream.why', { behind: '5' })).toBe('Current branch is 5 commit(s) behind upstream baseline')
  })

  it('4.2 zh 中文文案正确渲染数字插值', () => {
    const t = makeT('zh')
    expect(t('denyDirtyWorktree.why', { staged: '3', unstaged: '2' })).toBe('工作区存在未提交改动(暂存区 3 项, 未暂存 2 项)')
    expect(t('denyUntrackedWorktree.why', { untracked: '4' })).toBe('工作区存在 4 个未追踪文件')
    expect(t('denyBehindUpstream.why', { behind: '5' })).toBe('当前分支落后上游基线 5 个提交')
  })
})
