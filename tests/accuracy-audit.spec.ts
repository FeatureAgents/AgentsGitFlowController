// 准确性审计: 刁难式命令样本 → 期望分类/门禁结果(全球用户真机命令的回归保障)
import { describe, expect, it } from 'vitest'
import { classify } from '../src/classify'
import { decide, roleOfBranch } from '../src/gate'
import { makeT } from '../src/i18n'
import type { GuardConfig } from '../src/types'

const t = makeT('en')

function config(): GuardConfig {
  return {
    enabled: true,
    featurePattern: 'feature/[\\w-]+',
    branches: {
      integration: { branches: ['develop'], update: 'pr', mergeBy: 'anyone' },
      preview: { branches: ['ita1'], update: 'pr', mergeBy: 'anyone' },
      production: { branches: ['prd'], update: 'pr', mergeBy: 'user' },
      archive: { branches: ['main'], update: 'pr', mergeBy: 'user' },
    },
    ci: { enabled: true },
    locale: 'en',
  }
}

describe('accuracy: push 解析刁难样本', () => {
  it('+ 前缀 refspec = 强推(force 必须识别)', () => {
    const c = classify('git push origin +refs/heads/feature/x:refs/heads/develop', { currentBranch: 'develop' })
    expect(c[0]).toMatchObject({ kind: 'push', dst: 'develop', force: true, delete: false })
  })

  it('--force-with-lease= 形式', () => {
    const c = classify('git push --force-with-lease=origin develop', { currentBranch: 'develop' })
    expect(c[0]).toMatchObject({ kind: 'push', dst: 'develop', force: true })
  })

  it('删除 refspec: :develop 与 develop:', () => {
    expect(classify('git push origin :develop')[0]).toMatchObject({ kind: 'push', dst: 'develop', delete: true })
    expect(classify('git push origin main:')[0]).toMatchObject({ kind: 'push', dst: 'main', delete: true })
  })

  it('HEAD:refspec 与 --all', () => {
    expect(classify('git push origin HEAD:itb1')[0]).toMatchObject({ kind: 'push', dst: 'itb1' })
    expect(classify('git push --all')[0]).toMatchObject({ kind: 'push', all: true })
  })

  it('push --tags 不是分支推送(应 other, 不误伤)', () => {
    const c = classify('git push origin --tags', { currentBranch: 'develop' })
    expect(c[0].kind).toBe('other')
  })

  it('引号内的命令文本不触发', () => {
    expect(classify('git commit -m "git push origin develop"')[0].kind).toBe('other')
  })
})

describe('accuracy: merge / branch / checkout 刁难样本', () => {
  it('--no-ff 与 -m 消息不吞 source', () => {
    expect(classify('git merge --no-ff feature/x')[0]).toMatchObject({ kind: 'local-merge', source: 'feature/x' })
    expect(classify('git merge -m "msg" feature/y')[0]).toMatchObject({ kind: 'local-merge', source: 'feature/y' })
  })

  it('merge --abort 与多个 source 保守取首', () => {
    expect(classify('git merge --abort')[0].kind).toBe('other')
    expect(classify('git merge feature/a feature/b')[0]).toMatchObject({ source: 'feature/a' })
  })

  it('checkout 文件模式/符号/命名', () => {
    expect(classify('git checkout -- file.txt')[0]).toMatchObject({ kind: 'checkout', branch: null })
    expect(classify('git checkout -')[0]).toMatchObject({ kind: 'checkout', branch: null })
    expect(classify('git checkout -b feature/x develop')[0]).toMatchObject({ kind: 'checkout', branch: 'feature/x' })
    expect(classify('git switch -c feature/y')[0]).toMatchObject({ kind: 'checkout', branch: 'feature/y' })
  })

  it('branch -D 受保护分支识别', () => {
    expect(classify('git branch -D main')[0]).toMatchObject({ kind: 'branch-delete', branch: 'main', force: true })
  })
})

describe('accuracy: 门禁判定刁难样本(集成=develop, 归档=main)', () => {
  const cfg = config()

  it('push +refspec 进 develop/main → deny(含强推措辞)', () => {
    const d = decide(classify('git push origin +refs/heads/f:refs/heads/develop')[0], { currentBranch: 'develop' }, cfg, t)
    expect(d.kind).toBe('deny')
    const d2 = decide(classify('git push --force origin main')[0], { currentBranch: 'feature/x' }, cfg, t)
    expect(d2).toMatchObject({ kind: 'deny' })
    if (d2.kind === 'deny') expect(d2.reason).toMatch(/force/i)
  })

  it('push --tags 在 develop 上不误伤', () => {
    const d = decide(classify('git push origin --tags')[0], { currentBranch: 'develop' }, cfg, t)
    expect(d.kind).toBe('allow')
  })

  it('merge 受保护分支间同步放行, feature 合入拦截', () => {
    expect(decide(classify('git merge main')[0], { currentBranch: 'develop' }, cfg, t).kind).toBe('allow')
    expect(decide(classify('git merge --no-ff feature/x')[0], { currentBranch: 'develop' }, cfg, t).kind).toBe('deny')
  })

  it('归档: 建 PR 放行(随 archive-PR 策略, #13)、合并拦截', () => {
    // 注意: 建 PR 指向 archive 放行属 0.0.9 策略(gate.spec 已覆盖); 此处只锁合并
    expect(decide(classify('gh pr merge 4')[0], {
      currentBranch: 'feature/x',
      resolvePrTarget: () => ({ role: 'archive', target: 'main', head: 'feature/x' }),
    }, cfg, t).kind).toBe('deny')
  })

  it('roleOfBranch: 正则与精确名', () => {
    expect(roleOfBranch('develop', cfg)).toBe('integration')
    expect(roleOfBranch('prd', cfg)).toBe('production')
    expect(roleOfBranch('main', cfg)).toBe('archive')
    expect(roleOfBranch('feature/z9', cfg)).toBe('feature')
    expect(roleOfBranch('topic/x', cfg)).toBe('other')
  })
})

// —— 对抗回归语料: 来自 docs/整改.md 第 1.1 节实测(24 样本中被静默放行的部分), 逐项收编 ——
const isPushTo = (dst: string) => (c: { kind: string; dst?: string | null }) => c.kind === 'push' && c.dst === dst

describe('accuracy: 对抗语料(整改第 1.1 节)—— shell 包装', () => {
  const cfg = config()

  it('sh -c / bash -lc 脚本文本递归分类', () => {
    expect(classify('sh -c "git push origin develop"')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('bash -lc "git push origin develop"')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('sh -c "git merge feature/x"', { currentBranch: 'develop' })[0]).toMatchObject({ kind: 'local-merge', source: 'feature/x' })
  })

  it('子 shell 括号包裹', () => {
    expect(classify('(git push origin develop)')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
  })

  it('绝对路径 git 取 basename 后识别', () => {
    expect(classify('/usr/bin/git push origin develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('/opt/homebrew/bin/gh pr merge 3')[0]).toMatchObject({ kind: 'pr-merge', pr: '3' })
  })

  it('env / command / nohup / xargs / VAR=x 前缀剥壳', () => {
    for (const cmd of [
      'env git push origin develop',
      'command git push origin develop',
      'nohup git push origin develop',
      'xargs git push origin develop',
      'env LC_ALL=C.UTF-8 git push origin develop',
      'VAR=x git push origin develop',
    ]) {
      expect(classify(cmd)[0], cmd).toMatchObject({ kind: 'push', dst: 'develop' })
    }
  })

  it('sudo 剥壳(含 -u 用户消费): sudo 包装后的受保护推送同样 deny', () => {
    for (const cmd of [
      'sudo git push origin develop',
      'sudo -u root git push origin develop',
      'sudo -u root -E env git push origin develop',
      'sudo -- git push origin develop',
    ]) {
      const c = classify(cmd)[0]
      expect(c, cmd).toMatchObject({ kind: 'push', dst: 'develop' })
      expect(decide(c, { currentBranch: 'feature/x' }, cfg, t).kind, cmd).toBe('deny')
    }
  })

  it('反引号与 $() 内嵌命令一并送分类; 单引号内不展开(与 shell 语义一致)', () => {
    expect(classify('echo `git push origin develop`').some(isPushTo('develop'))).toBe(true)
    expect(classify('echo $(git push origin develop)').some(isPushTo('develop'))).toBe(true)
    expect(classify("echo '$(git push origin develop)'").some(isPushTo('develop'))).toBe(false)
  })

  it('|| 与 | 后半段不再失明', () => {
    expect(classify('true || git push origin develop')[1]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('echo hi | git push origin develop')[1]).toMatchObject({ kind: 'push', dst: 'develop' })
  })

  it('门禁级: 包装后的推送同样 deny; 正常用法不误伤', () => {
    for (const cmd of ['sh -c "git push origin develop"', 'env git push origin develop', '(git push origin develop)']) {
      const d = decide(classify(cmd)[0], { currentBranch: 'feature/x' }, cfg, t)
      expect(d.kind, cmd).toBe('deny')
    }
    expect(classify('git log --oneline | head -5').every((c) => c.kind === 'other')).toBe(true)
    expect(classify('git commit -m "chore: bump $(date)"').every((c) => c.kind === 'other')).toBe(true)
  })
})

describe('accuracy: 对抗语料(整改第 1.1 节)—— git 全局选项', () => {
  it('子命令前的全局选项剥离后再取子命令', () => {
    expect(classify('git -C . push origin develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('git --git-dir=.git push origin develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('git --work-tree . push origin develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('git -c core.hooksPath=/dev/null push origin develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
  })

  it('全局选项不影响无选项命令; 非全局的 flag 仍判 other', () => {
    expect(classify('git push origin feature/x')[0]).toMatchObject({ kind: 'push', dst: 'feature/x' })
    expect(classify('git status --short')[0].kind).toBe('other')
  })
})

describe('accuracy: 对抗语料(整改第 1.1 节)—— git 形态第二批(通配/pull/plumbing)', () => {
  const cfg = config()

  it('通配 refspec 视为推送全部分支, 按 --all 同级拦截', () => {
    const c = classify('git push origin refs/heads/*:refs/heads/*')[0]
    expect(c).toMatchObject({ kind: 'push', all: true })
    expect(decide(c, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    expect(classify('git push origin +refs/heads/*:refs/heads/*')[0]).toMatchObject({ kind: 'push', all: true })
    expect(classify('git push origin "refs/heads/feature/*:refs/heads/feature/*"')[0]).toMatchObject({ kind: 'push', all: true })
  })

  it('git pull = fetch+merge: refspec 目标走本地合入门禁(source 是远端分支名)', () => {
    expect(classify('git pull origin feature/x')[0]).toMatchObject({ kind: 'local-merge', source: 'feature/x' })
    expect(classify('git pull --rebase origin feature/x')[0]).toMatchObject({ kind: 'local-merge', source: 'feature/x' })
    expect(decide(classify('git pull origin feature/x')[0], { currentBranch: 'develop' }, cfg, t).kind).toBe('deny')
    // 无参 / 仅 remote: 同步上游语义(source null), 门禁放行
    expect(classify('git pull')[0]).toMatchObject({ kind: 'local-merge', source: null })
    expect(classify('git pull origin')[0]).toMatchObject({ kind: 'local-merge', source: null })
    expect(decide(classify('git pull origin')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
  })

  it('plumbing 收编: send-pack 按推送语义分类', () => {
    expect(classify('git send-pack host:path refs/heads/f:refs/heads/develop')[0]).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(classify('git send-pack --all host:path')[0]).toMatchObject({ kind: 'push', all: true })
    expect(decide(classify('git send-pack host:path refs/heads/main:refs/heads/main')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    expect(classify('git send-pack host:path')[0].kind).toBe('other')
  })

  it('plumbing 收编: update-ref 直改受保护分支 refs 一律拒绝', () => {
    const c = classify('git update-ref refs/heads/develop HEAD')[0]
    expect(c).toMatchObject({ kind: 'ref-update', branch: 'develop', delete: false })
    expect(decide(c, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const d = classify('git update-ref -d refs/heads/main')[0]
    expect(d).toMatchObject({ kind: 'ref-update', branch: 'main', delete: true })
    expect(decide(d, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    // feature 分支的 ref 更新放行
    expect(decide(classify('git update-ref refs/heads/feature/x HEAD')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
  })

  it('plumbing 收编: symbolic-ref 重定向/删除受保护 ref 一律拒绝, feature 目标放行, 查询形态不误伤', () => {
    const c = classify('git symbolic-ref refs/heads/develop refs/heads/main')[0]
    expect(c).toMatchObject({ kind: 'ref-update', branch: 'develop' })
    expect(decide(c, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    expect(decide(classify('git symbolic-ref --delete refs/heads/main')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    expect(decide(classify('git symbolic-ref refs/heads/feature/x refs/heads/main')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
    expect(classify('git symbolic-ref --short HEAD')[0].kind).toBe('other')
  })

  it('checkout -B / switch -C 收编: 强制重建受保护分支拒绝, feature 目标放行且按段模拟切换', () => {
    const forced = classify('git checkout -B develop && git push')[0]
    expect(forced).toMatchObject({ kind: 'ref-update', branch: 'develop' })
    expect(decide(forced, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const ok = classify('git switch -C feature/x')[0]
    expect(ok).toMatchObject({ kind: 'ref-update', branch: 'feature/x' })
    expect(decide(ok, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
    // 普通 -b/-c 不移动既有 ref, 保持既有放行面
    expect(classify('git checkout -b feature/y')[0].kind).toBe('checkout')
  })

  it('裸推/HEAD 的 dst 延迟解析: 切到受保护分支后裸推按模拟分支判定', () => {
    expect(classify('git switch develop && git push', { currentBranch: 'feature/x' })[1]).toMatchObject({ kind: 'push', dst: null })
    expect(decide({ kind: 'push', dst: null, force: false, delete: false }, { currentBranch: 'develop' }, cfg, t).kind).toBe('deny')
    expect(decide({ kind: 'push', dst: null, force: false, delete: false }, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
  })

  it('本地改写 refs 命令族收编: reset/rebase/amend/filter-branch → ref-move, 受保护分支拒绝/feature 自由', () => {
    for (const cmd of ['git reset --hard HEAD~1', 'git rebase main', 'git commit --amend -m x', 'git filter-branch -- --all']) {
      expect(classify(cmd)[0].kind).toBe('ref-move')
      expect(decide({ kind: 'ref-move' }, { currentBranch: 'develop' }, cfg, t).kind).toBe('deny')
      expect(decide({ kind: 'ref-move' }, { currentBranch: 'prd' }, cfg, t).kind).toBe('deny')
    }
    // feature 分支上自由; 恢复类旗标(abort 等)不移动 ref, 放行
    expect(decide({ kind: 'ref-move' }, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
    expect(classify('git rebase --abort')[0].kind).toBe('other')
    expect(classify('git rebase --continue')[0].kind).toBe('other')
    // 普通提交不移动既有 ref
    expect(classify('git commit -m x')[0].kind).toBe('other')
  })

  it('cherry-pick/revert 收编为 ref-move: 受保护分支上拒绝, feature 自由, -n/--no-commit 与恢复旗标放行', () => {
    for (const cmd of ['git cherry-pick a1b2c3d', 'git cherry-pick a1b2c3d e4f5g6h', 'git revert HEAD', 'git revert -m 1 a1b2c3d']) {
      expect(classify(cmd)[0].kind, cmd).toBe('ref-move')
    }
    expect(decide({ kind: 'ref-move' }, { currentBranch: 'develop' }, cfg, t).kind).toBe('deny')
    expect(decide({ kind: 'ref-move' }, { currentBranch: 'prd' }, cfg, t).kind).toBe('deny')
    expect(decide({ kind: 'ref-move' }, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('allow')
    // 不移动 tip 的形态放行: -n/--no-commit(只改工作树与索引)、恢复类旗标
    expect(classify('git cherry-pick -n a1b2c3d')[0].kind).toBe('other')
    expect(classify('git revert --no-commit HEAD')[0].kind).toBe('other')
    expect(classify('git cherry-pick --abort')[0].kind).toBe('other')
    expect(classify('git revert --continue')[0].kind).toBe('other')
  })

  it('parseBranch 全旗标扫描: 组合长旗标删除 / 改名 / 强制复位不再绕过', () => {
    // 组合旗标删除(旧实现只读 args[0..1], 此形态曾漏判)
    expect(classify('git branch --delete --force develop')[0]).toMatchObject({ kind: 'branch-delete', branch: 'develop', force: true })
    expect(classify('git branch -d --force develop')[0]).toMatchObject({ kind: 'branch-delete', branch: 'develop', force: true })
    expect(classify('git branch -df develop')[0]).toMatchObject({ kind: 'branch-delete', branch: 'develop', force: true })
    // 改名 = 移动受保护 ref → ref-update 同级; 目标名覆盖受保护分支同样拦截
    expect(classify('git branch -m develop x')).toEqual([
      { kind: 'ref-update', branch: 'develop', delete: false },
      { kind: 'ref-update', branch: 'x', delete: false },
    ])
    expect(decide(classify('git branch -m develop x')[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    // 缺 old 名时改的是当前分支(上下文模拟)
    expect(classify('git branch -m x', { currentBranch: 'main' })[0]).toMatchObject({ kind: 'ref-update', branch: 'main' })
    // 强制复位分支指针
    expect(classify('git branch -f main HEAD')[0]).toMatchObject({ kind: 'ref-update', branch: 'main' })
    // 只读形态不受影响
    expect(classify('git branch')[0].kind).toBe('other')
    expect(classify('git branch -a')[0].kind).toBe('other')
    expect(classify('git branch --show-current')[0].kind).toBe('other')
    expect(classify('git branch feature/y')[0].kind).toBe('other')
  })
})

describe('accuracy: 对抗语料(Batch 1 加固样本)', () => {
  const cfg = config()

  it('checkout 组合/前置旗标强制重建与文件模式绕过封堵', () => {
    const fB = classify('git checkout -fB develop')
    expect(fB[0]).toMatchObject({ kind: 'ref-update', branch: 'develop' })
    expect(decide(fB[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const conflictForce = classify('git checkout --conflict diff3 -B main')
    expect(conflictForce[0]).toMatchObject({ kind: 'ref-update', branch: 'main' })
    expect(decide(conflictForce[0], { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    expect(classify('git checkout feature/x -- file.txt')[0]).toMatchObject({ kind: 'checkout', branch: null })
  })

  it('push 带值选项与 --tags 夹带分支推送不再绕过', () => {
    const pushed = classify('git push -o ci.skip origin develop')[0]
    expect(pushed).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(decide(pushed, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const tagsAndBranch = classify('git push --tags origin develop')[0]
    expect(tagsAndBranch).toMatchObject({ kind: 'push', dst: 'develop' })
    expect(decide(tagsAndBranch, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
  })

  it('update-ref --stdin 与 branch -C 复制覆盖受保护分支一律拒绝', () => {
    const u = classify('git update-ref --stdin')[0]
    expect(u).toMatchObject({ kind: 'ref-update', branch: null })
    expect(decide(u, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const b = classify('git branch -C feature/x develop')[0]
    expect(b).toMatchObject({ kind: 'ref-update', branch: 'develop' })
    expect(decide(b, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
  })

  it('pr create --head 伪造与 pr merge URL 完整透传', () => {
    const pr = classify('gh pr create --base develop --head develop')[0]
    expect(decide(pr, { currentBranch: 'feature/x' }, cfg, t).kind).toBe('deny')
    const m = classify('gh pr merge -t "ship" https://github.com/org/repo/pull/88')[0]
    expect(m).toMatchObject({ kind: 'pr-merge', pr: 'https://github.com/org/repo/pull/88' })
    expect(decide(m, { currentBranch: 'feature/x', resolvePrTarget: () => ({ role: 'archive', target: 'main', head: 'feature/x' }) }, cfg, t).kind).toBe('deny')
  })

  it('词法绕过: 双引号内单引号 / \\git / g\\it / { ...; } 均被拦截', () => {
    for (const cmd of [
      'echo "it\'s" && $(git push origin develop)',
      "echo $'\\'' && git push origin main",
      "echo $'a\\\\\\'b' && git push origin main",
      '\\git push origin develop',
      'g\\it push origin develop',
      '{ git push origin develop; }',
      'bash -c "{ git push origin develop; }"',
    ]) {
      const items = classify(cmd, { currentBranch: 'feature/x' })
      expect(items.some((c) => decide(c, { currentBranch: 'feature/x' }, cfg, t).kind === 'deny'), cmd).toBe(true)
    }
  })

  it('Wave 1 绕过封堵回归: --repo+--tags / 2 参 rebase / 选项值碰撞 / 转义子命令与分支 / 透明包装器', () => {
    for (const cmd of [
      'git push --repo origin develop --tags',
      'git push --repo=origin develop --tags',
      'git rebase feature/x develop',
      'gh pr create --base develop --head develop --title -h',
      'git p\\ush origin develop',
      'git push origin dev\\elop',
      'git p`ush origin develop',
      'g`it push origin dev`elop',
      'exec git push origin develop',
      'time git push origin develop',
      'timeout 10 git push origin develop',
      'nice -n 5 git push origin develop',
      'eval "git push origin develop"',
      'sh -c"git push origin develop"',
      'cmd /c"git push origin develop"',
    ]) {
      const items = classify(cmd, { currentBranch: 'feature/x' })
      expect(
        items.some((c) => decide(c, { currentBranch: 'feature/x' }, cfg, t).kind === 'deny'),
        cmd,
      ).toBe(true)
    }
    // pr-merge 选项值含 --help 仍被门禁校验(针对 archive PR 返回 deny)
    const pm = classify('gh pr merge 42 --body --help', { currentBranch: 'feature/x' })[0]
    expect(
      decide(pm, { currentBranch: 'feature/x', resolvePrTarget: () => ({ role: 'archive', target: 'main', head: 'feature/x' }) }, cfg, t).kind,
    ).toBe('deny')
    // develop 上合并 -m --abort 与章鱼合并 main feature/x 均被拒绝
    for (const mCmd of ['git merge -m --abort feature/x', 'git merge main feature/x']) {
      const item = classify(mCmd, { currentBranch: 'develop' })[0]
      expect(decide(item, { currentBranch: 'develop' }, cfg, t).kind, mCmd).toBe('deny')
    }
  })
})