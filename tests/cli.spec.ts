import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest'
import { execFile } from 'node:child_process'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/cli'
import { stateDir } from '../src/index'
import { guardCommand, resolveRunnerPath } from '../src/wire'
import { MESSAGE_KEYS, makeT, registerLocale } from '../src/i18n'
import type { Dict } from '../src/i18n'
import type { Runner } from '../src/repo'

function tempRepo(extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'gfguard-cli-'))
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(
    join(dir, 'gitflow-guard.config.json'),
    JSON.stringify({
      enabled: true,
      featurePattern: 'feature/[\\w-]+',
      branches: { integration: ['develop'], preview: ['ita1'], archive: ['main'] },
      ...extra,
    }),
  )
  return dir
}

function scriptedRunner(): Runner {
  return {
    async run(args) {
      const key = args.join(' ')
      if (key === 'branch --show-current') return { code: 0, stdout: 'feature/dev-x-01\n', stderr: '' }
      if (args[0] === 'for-each-ref') return { code: 0, stdout: 'develop\nmain\nita1\nfeature/dev-x-01\n', stderr: '' }
      if (args[0] === 'rev-parse') return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

/** 捕获 console.log 文本(vitest 环境下 stdout 已被其接管) */
async function captureStdout(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => {
    chunks.push(args.map(String).join(' '))
  }
  try {
    const code = await run()
    return { code, text: chunks.join('\n') }
  } finally {
    console.log = orig
  }
}

/** 捕获 process.stderr.write(check 的 deny 理由走 stderr) */
async function captureStderr(run: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const chunks: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  const mockWrite = (chunk: unknown, ..._rest: unknown[]) => {
    chunks.push(String(chunk))
    return true
  }
  process.stderr.write = mockWrite as typeof process.stderr.write
  try {
    const code = await run()
    return { code, stderr: chunks.join('') }
  } finally {
    process.stderr.write = write
  }
}

/** 捕获 console.error(unknownCommand 等框架提示走 stderr 通道) */
async function captureConsoleError(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = []
  const orig = console.error
  console.error = (...args: unknown[]) => {
    chunks.push(args.map(String).join(' '))
  }
  try {
    const code = await run()
    return { code, text: chunks.join('\n') }
  } finally {
    console.error = orig
  }
}

describe('cli: status(只读状态一览)', () => {
  it('输出角色配置 / 当前分支 / 本地分支角色', async () => {
    const dir = tempRepo()
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      expect(text).toContain('Integration: develop')
      expect(text).toContain('Preview: ita1')
      expect(text).toContain('Archive: main')
      expect(text).toContain('Current branch: feature/dev-x-01')
      expect(text).toContain('develop → integration')
      expect(text).toContain('feature/dev-x-01 → feature')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('disabled 项目 → 输出未启用', async () => {
    const dir = tempRepo()
    writeFileSync(join(dir, 'gitflow-guard.config.json'), JSON.stringify({ enabled: false, branches: { integration: ['develop'] } }))
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      expect(text).toContain('Config: not enabled')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('本地分支角色按整串锚定: malicious/feature/dev-x → other(前缀伪装的代码分支不可被 featurePattern 命中)', async () => {
    const dir = tempRepo()
    const runner: Runner = {
      async run(args) {
        const key = args.join(' ')
        if (key === 'branch --show-current') return { code: 0, stdout: 'feature/dev-x-01\n', stderr: '' }
        if (args[0] === 'for-each-ref') return { code: 0, stdout: 'malicious/feature/dev-x\nfeature/dev-x-01\n', stderr: '' }
        if (args[0] === 'rev-parse') return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner }))
      expect(code).toBe(0)
      expect(text).toContain('malicious/feature/dev-x → other')
      expect(text).toContain('feature/dev-x-01 → feature')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('仓库根查询超时 → exit 1 + 超时文案(不抛栈)', async () => {
    const runner: Runner = {
      async run(args) {
        if (args[0] === 'rev-parse') return { code: 1, stdout: '', stderr: '', timedOut: true }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    // 不带 --repo: status 经注入 runner 查仓库根, 超时应在 status 内兜住并给出可读提示
    const { code, text } = await captureConsoleError(() => main(['status'], { runner }))
    expect(code).toBe(1)
    expect(text).toMatch(/cannot confirm branch\/worktree facts/i) // repoTimeout.why 文案本体
    expect(text).not.toContain('RunnerTimeoutError')
  })

  it('当前分支查询超时 → 不崩溃, 分支显示未知, 其余状态行正常', async () => {
    const dir = tempRepo()
    const runner: Runner = {
      async run(args) {
        const key = args.join(' ')
        if (key === 'branch --show-current') return { code: 1, stdout: '', stderr: '', timedOut: true }
        if (args[0] === 'for-each-ref') return { code: 0, stdout: 'develop\nfeature/dev-x-01\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    try {
      let stderrText = ''
      const { code, text } = await captureStdout(async () => {
        // vitest 接管 stdout/stderr 后 console.error 不走 process.stderr.write: 须拦 console.error
        const inner = await captureConsoleError(() => main(['status', '--repo', dir], { runner }))
        stderrText = inner.text
        return inner.code
      })
      expect(code).toBe(0)
      expect(text).toContain('Current branch: (unknown)')
      expect(text).toContain('Integration: develop')
      expect(text).toContain('develop → integration')
      expect(stderrText).toMatch(/timed out/i) // 超时在 stderr 提示, 不静默
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli: 其他', () => {
  it('--help 退出 0', async () => {
    expect(await main(['--help'])).toBe(0)
  })

  it('未知子命令退出 1', async () => {
    expect(await main(['whatever'])).toBe(1)
  })

  it('audit 输出审计记录(先产生一条 deny)', async () => {
    const dir = tempRepo()
    try {
      await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      const { code, text } = await captureStdout(() => main(['audit', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('deny')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(await stateDir(dir), { recursive: true, force: true }) // 清理用户级全局状态目录
    }
  })

  it('--lines 非数字不崩', async () => {
    const dir = tempRepo()
    try {
      expect(await main(['audit', '--lines', 'abc', '--repo', dir])).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('audit 接受并透传注入的 runner，不硬编码 gitRunner（bug 回归: cli.ts L172）', async () => {
    // 验证 audit() 使用注入的 runner 而非硬编码 gitRunner:
    // 当不传 --repo 时, 内部调用 resolveRepo(flags, runner) 来定位仓库根;
    // 若 audit 写死 gitRunner, 注入的 trackingRunner 不会被调用, calledCount 保持 0
    const dir = tempRepo()
    let calledCount = 0
    const trackingRunner: Runner = {
      async run(args) {
        calledCount++
        if (args[0] === 'rev-parse') return { code: 0, stdout: dir + '\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    try {
      // 不传 --repo, 强制 resolveRepo 通过 runner 查询
      await captureStdout(() => main(['audit'], { runner: trackingRunner }))
      // 注入的 runner 必须被调用(resolveRepo 内部调用 rev-parse)
      expect(calledCount).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli: check(agent hook 门禁)', () => {
  it('非 git 命令快路径 → exit 0(无需仓库)', async () => {
    expect(await main(['check', '--command', 'npm test'])).toBe(0)
    expect(await main(['check', '--command', 'ls -la'])).toBe(0)
  })

  it('推送到集成分支 → exit 2 + stderr 理由', async () => {
    const dir = tempRepo()
    try {
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
      expect(stderr).toContain('Protected branch')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('locale=zh → 拦截文案为中文', async () => {
    const dir = tempRepo()
    writeFileSync(
      join(dir, 'gitflow-guard.config.json'),
      JSON.stringify({ enabled: true, featurePattern: 'feature/[\\w-]+', locale: 'zh', branches: { integration: ['develop'] } }),
    )
    try {
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(2)
      expect(stderr).toContain('已拦截')
      expect(stderr).toContain('受保护分支')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('推 feature / 建分支 → exit 0', async () => {
    const dir = tempRepo()
    try {
      expect(await main(['check', '--command', 'git push origin feature/x', '--repo', dir])).toBe(0)
      expect(await main(['check', '--command', 'git checkout -b feature/x', '--repo', dir])).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('未启用项目 → exit 0(opt-in 放行)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-check-off-'))
    try {
      writeFileSync(join(dir, 'gitflow-guard.config.json'), JSON.stringify({ enabled: false, branches: { integration: ['develop'] } }))
      expect(await main(['check', '--command', 'git push origin develop', '--repo', dir])).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('配置损坏(B)→ 默认 stderr 一行告警 + exit 0(不破坏工具管道, 不再静默)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-check-broken-'))
    try {
      writeFileSync(join(dir, 'gitflow-guard.config.json'), '{"enabled":true,branches:[}')
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(0)
      expect(stderr).toContain('[gitflow-guard] guard disabled: invalid config:')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('校验错误(E, update 拼错)→ 同样告警且带原因', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-check-invalid-'))
    try {
      writeFileSync(
        join(dir, 'gitflow-guard.config.json'),
        JSON.stringify({ enabled: true, branches: { integration: { branches: ['develop'], update: 'prx' } } }),
      )
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(0)
      expect(stderr).toContain('[gitflow-guard] guard disabled: invalid config:')
      expect(stderr).toMatch(/update/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strict + 配置损坏 → fail-closed(exit 2 + blocked 文案)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-check-strict-'))
    try {
      writeFileSync(
        join(dir, 'gitflow-guard.config.json'),
        JSON.stringify({ enabled: true, strict: true, branches: { integration: { branches: ['develop'], update: 'prx' } } }),
      )
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
      expect(stderr).toMatch(/strict/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strict + JSON 整体损坏(parse 失败)→ 同样 fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-check-parsefail-'))
    try {
      writeFileSync(join(dir, 'gitflow-guard.config.json'), '{"enabled":true,"strict":true,branches:[}')
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--command + auto: 无 stdin payload 按 claude 协议回退编码(P2-5)', async () => {
    const dir = tempRepo()
    try {
      // detectPlatform('') 恒回退 claude → exit 2 + stderr; 若误判为 codex/antigravity 会变成 exit 0 + stdout JSON
      const { code, stderr } = await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('分支查询超时 → exit 2(claude 编码) + stderr 超时文案, 且落审计', async () => {
    const dir = tempRepo()
    const runner: Runner = {
      async run(args) {
        if (args[0] === 'branch') return { code: 1, stdout: '', stderr: '', timedOut: true }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    try {
      const { code, stderr } = await captureStderr(() =>
        main(['check', '--platform', 'claude', '--command', 'git push origin develop', '--repo', dir], { runner }),
      )
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
      expect(stderr).toMatch(/timed out/i)
      const auditFile = join(await stateDir(dir, runner), 'audit.jsonl')
      expect(existsSync(auditFile)).toBe(true)
      expect(readFileSync(auditFile, 'utf8')).toMatch(/timed out/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(await stateDir(dir, runner), { recursive: true, force: true })
    }
  })

  it('兜底 catch: 仓库根查询超时(不带 --repo) → exit 2 + 超时文案', async () => {
    const runner: Runner = {
      async run(args) {
        if (args[0] === 'rev-parse') return { code: 1, stdout: '', stderr: '', timedOut: true }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    // stdin-hook 真实形态不带 --repo: findRepoRoot 自身超时, 由 check 的兜底 catch 编码为拦截
    const { code, stderr } = await captureStderr(() =>
      main(['check', '--platform', 'claude', '--command', 'git push origin develop'], { runner }),
    )
    expect(code).toBe(2)
    expect(stderr).toMatch(/timed out/i)
  })

  it('未知 --platform(--command 与 stdin 模式)→ exit 1 + stderr 明确报错(不静默返回 0)', async () => {
    const dir = tempRepo()
    try {
      const cmdRes = await captureStderr(() =>
        main(['check', '--platform', 'codebuddy', '--command', 'git push origin develop', '--repo', dir]),
      )
      expect(cmdRes.code).toBe(1)
      expect(cmdRes.stderr).toMatch(/unknown platform/i)

      const stdinRes = await captureStderr(() => main(['check', '--platform', 'zcode']))
      expect(stdinRes.code).toBe(1)
      expect(stdinRes.stderr).toMatch(/unknown platform/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli: locale 一致性与扩展(P1-1 / P2-1 / P2-2 / P2-3)', () => {
  it('--help 在 zh 仓库输出中文框架文案(P1-1 A 方案)', async () => {
    const dir = tempRepo({ locale: 'zh' })
    try {
      const { code, text } = await captureStdout(() => main(['--help', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('用法')
      expect(text).toContain('流程守卫')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('未知子命令在 zh 仓库输出中文提示', async () => {
    const dir = tempRepo({ locale: 'zh' })
    try {
      const { code, text } = await captureConsoleError(() => main(['whatever', '--repo', dir]))
      expect(code).toBe(1)
      expect(text).toContain('未知子命令')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--locale zh 在 en 仓库也能输出中文拦截文案(P2-1)', async () => {
    const dir = tempRepo() // config 未设 locale = en
    try {
      const { code, stderr } = await captureStderr(() =>
        main(['check', '--command', 'git push origin develop', '--repo', dir, '--locale', 'zh']),
      )
      expect(code).toBe(2)
      expect(stderr).toContain('已拦截')
      expect(stderr).toContain('受保护分支')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--locale 非白名单值 → 回退英文不报错', async () => {
    const dir = tempRepo()
    try {
      const { code, stderr } = await captureStderr(() =>
        main(['check', '--command', 'git push origin develop', '--repo', dir, '--locale', 'xx']),
      )
      expect(code).toBe(2)
      expect(stderr).toContain('blocked:')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('未注册 locale: status 告警不报错且回退 en(P2-2)', async () => {
    const dir = tempRepo({ locale: 'fr' })
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      expect(text).toContain('config warning:')
      expect(text).toContain('"fr"')
      expect(text).toContain('Integration: develop') // 文案回退 en
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const dict: Dict = Object.fromEntries(MESSAGE_KEYS.map((k) => [k, () => '[TEST-LANG]']))
  registerLocale('test-lang', dict)

  it('registerLocale 注册的测试语言走 check 全链路输出(P2-2)', async () => {
    const dir = tempRepo()
    try {
      const { code, stderr } = await captureStderr(() =>
        main(['check', '--command', 'git push origin develop', '--repo', dir, '--locale', 'test-lang']),
      )
      expect(code).toBe(2)
      expect(stderr).toContain('[TEST-LANG]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('audit 时间戳渲染为 ISO 8601(P2-3)', async () => {
    const dir = tempRepo()
    try {
      await captureStderr(() => main(['check', '--command', 'git push origin develop', '--repo', dir]))
      const { code, text } = await captureStdout(() => main(['audit', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(await stateDir(dir), { recursive: true, force: true }) // 清理用户级全局状态目录
    }
  })
})
describe('cli: wire(客户端默认 hook 落位)', () => {
  it('claude --project 首次写入, 二次幂等 already wired, unwire 移除', async () => {
    const dir = tempRepo()
    const path = join(dir, '.claude', 'settings.json')
    try {
      const first = await captureStdout(() => main(['wire', '--client', 'claude', '--project', '--yes', '--repo', dir]))
      expect(first.code).toBe(0)
      expect(first.text).toContain('hook written')
      expect(first.text).toContain(path) // Windows 下分隔符为 \, 与 wire 输出同源
      expect(existsSync(path)).toBe(true)

      const second = await captureStdout(() => main(['wire', '--client', 'claude', '--project', '--yes', '--repo', dir]))
      expect(second.code).toBe(0)
      expect(second.text).toContain('already wired')

      const removed = await captureStdout(() => main(['wire', '--client', 'claude', '--project', '--yes', '--unwire', '--repo', dir]))
      expect(removed.code).toBe(0)
      expect(removed.text).toContain('hook removed')
      // hooks 清空后整键移除(settings.json 保留为合法空对象, 不残留任何 PreToolUse)
      expect(JSON.parse(readFileSync(path, 'utf8')).hooks).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--dry-run 只打印不写文件', async () => {
    const dir = tempRepo()
    const path = join(dir, '.codex', 'hooks.json')
    try {
      const { code, text } = await captureStdout(() => main(['wire', '--client', 'codex', '--project', '--dry-run', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('[dry-run]')
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('opencode --project 复制插件到 .opencode/plugins(OpenCode 1.18+ plugins 机制)', async () => {
    const dir = tempRepo()
    const path = join(dir, '.opencode', 'plugins', 'gitflow-guard.ts')
    try {
      const { code, text } = await captureStdout(() => main(['wire', '--client', 'opencode', '--project', '--yes', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('hook written')
      expect(readFileSync(path, 'utf8')).toContain('tool.execute.before')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('antigravity --project 落位执行包 runner 绝对路径命令(AGY-D2: agy hook 进程 cwd=配置目录)', async () => {
    const dir = tempRepo()
    const path = join(dir, '.agents', 'hooks.json')
    try {
      const { code, text } = await captureStdout(() => main(['wire', '--client', 'antigravity', '--project', '--yes', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('hook written')
      const obj = JSON.parse(readFileSync(path, 'utf8'))
      expect(obj['gitflow-guard'].PreToolUse[0].hooks[0].command).toBe(guardCommand(resolveRunnerPath(), 'antigravity'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('旧模板条目 → wire 输出 migrated(存量用户迁移路径)', async () => {
    const dir = tempRepo()
    const path = join(dir, '.claude', 'settings.json')
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(
      path,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ${CLAUDE_PROJECT_DIR}/bin/gitflow-guard.mjs check --platform claude' }] }] } }),
    )
    try {
      const { code, text } = await captureStdout(() => main(['wire', '--client', 'claude', '--project', '--yes', '--repo', dir]))
      expect(code).toBe(0)
      expect(text).toContain('migrated')
      expect(JSON.parse(readFileSync(path, 'utf8')).hooks.PreToolUse[0].hooks[0].command).toBe(guardCommand(resolveRunnerPath(), 'claude'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('dsh / pi 只打印引导, 不写任何文件', async () => {
    const dir = tempRepo()
    try {
      const dsh = await captureStdout(() => main(['wire', '--client', 'dsh', '--project', '--yes', '--repo', dir]))
      expect(dsh.code).toBe(0)
      expect(dsh.text).toContain('dsh plugin')
      const pi = await captureStdout(() => main(['wire', '--client', 'pi', '--project', '--yes', '--repo', dir]))
      expect(pi.code).toBe(0)
      expect(pi.text).toContain('pi/gitflow-guard.ts')
      // .pi / 任何 hook 文件都不应产生
      expect(existsSync(join(dir, '.pi'))).toBe(false)
      expect(existsSync(join(dir, '.claude'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('未知客户端 → exit 1', async () => {
    const dir = tempRepo()
    try {
      expect(await main(['wire', '--client', 'nope', '--project', '--repo', dir])).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--global 非交互不确认 → 拒绝并 exit 1; --yes 才写入', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gfguard-home-'))
    const dir = tempRepo()
    // os.homedir(): POSIX 读 HOME, Windows 读 USERPROFILE —— 双平台都要覆盖到临时目录
    const beforeHome = process.env.HOME
    const beforeProfile = process.env.USERPROFILE
    try {
      process.env.HOME = home
      if (process.platform === 'win32') process.env.USERPROFILE = home
      const refused = await captureConsoleError(() => main(['wire', '--client', 'claude', '--global', '--repo', dir]))
      expect(refused.code).toBe(1)
      expect(refused.text).toContain('Refusing')
      expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false)

      const ok = await captureStdout(() => main(['wire', '--client', 'claude', '--global', '--yes', '--repo', dir]))
      expect(ok.code).toBe(0)
      expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true)

      const removed = await captureStdout(() => main(['wire', '--client', 'claude', '--global', '--yes', '--unwire', '--repo', dir]))
      expect(removed.code).toBe(0)
      expect(removed.text).toContain('hook removed')
    } finally {
      if (beforeHome === undefined) delete process.env.HOME
      else process.env.HOME = beforeHome
      if (beforeProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = beforeProfile
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('cli: setup(交互向导)非 TTY 环境', () => {
  it('非交互终端 → exit 1 + 指路 wire', async () => {
    const dir = tempRepo()
    try {
      const { code, text } = await captureConsoleError(() => main(['setup', '--repo', dir]))
      expect(code).toBe(1)
      expect(text).toContain('setup needs an interactive terminal')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli: status 内置默认与接线提示', () => {
  it('无 config 仓库 → 显示内置默认 + main 保护提示 + 未接线客户端引导', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gfguard-status-defaults-'))
    mkdirSync(join(dir, '.git'), { recursive: true })
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      expect(text).toContain('built-in defaults')
      expect(text).toContain('main is protected by default')
      expect(text).toContain('Wiring:')
      expect(text).toContain('wire --client claude')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('已接线的仓库(canonical 命令) → 不打印接线提示', async () => {
    const dir = tempRepo()
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: guardCommand(resolveRunnerPath(), 'claude') }] }] } }),
    )
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      // claude 已接线 → 不再提示 claude(其余未接线客户端仍会提示)
      expect(text).not.toContain('wire --client claude')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('旧版接线形态(存量用户) → status 提示重新 wire 完成迁移', async () => {
    const dir = tempRepo()
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ${CLAUDE_PROJECT_DIR}/bin/gitflow-guard.mjs check --platform claude' }] }] } }),
    )
    try {
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      // 旧形态不算已接线: 给出迁移引导(重跑 wire 即归一为 runner 自锚定命令)
      expect(text).toContain('legacy wiring')
      expect(text).toContain('wire --client claude')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('opencode 插件文件已落位 → status 接线提示不含 opencode', async () => {
    const dir = tempRepo()
    try {
      await captureStdout(() => main(['wire', '--client', 'opencode', '--project', '--yes', '--repo', dir]))
      const { code, text } = await captureStdout(() => main(['status', '--repo', dir], { runner: scriptedRunner() }))
      expect(code).toBe(0)
      expect(text).not.toContain('wire --client opencode')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cli: demo(30 秒真实演示, 用户目录零残留)', () => {
  /** tmpdir 快照: 只比对 demo 专属前缀, 规避并行测试噪声 */
  function demoSandboxes(): string[] {
    return readdirSync(tmpdir()).filter((n) => n.startsWith('gfguard-demo-'))
  }

  it('真实 git 沙箱: 1 放行 + 2 拦截, 结束后沙箱目录已删除', async () => {
    const castDir = mkdtempSync(join(tmpdir(), 'gfguard-cli-cast-'))
    const castPath = join(castDir, 'demo.cast.jsonl')
    try {
      const { code, text } = await captureStdout(() => main(['demo', '--cast', castPath]))
      expect(code).toBe(0)
      // en 输出: 三个场景行 + 一次放行 + 两次拦截(拦截各带 why/next)
      expect(text).toContain('demo')
      expect(text).toContain('feature/demo-x')
      expect(text.match(/DENY/g)?.length).toBe(2)
      expect(text.match(/ALLOW/g)?.length).toBe(1)
      expect(text.match(/why:/g)?.length).toBe(2)
      expect(text.match(/next:/g)?.length).toBe(2)
      // 沙箱路径取自 cast 事件流(运行中才可知), 运行后必须已删除
      const lines = readFileSync(castPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { tag: string; dir?: string })
      const sandboxDir = lines.find((e) => e.tag === 'sandbox')?.dir
      expect(sandboxDir).toBeTruthy()
      expect(existsSync(sandboxDir!)).toBe(false)
    } finally {
      rmSync(castDir, { recursive: true, force: true })
    }
  })

  it('--cast 产物: JSONL 事件流, 3 场景 + 判定 + 收尾', async () => {
    const castDir = mkdtempSync(join(tmpdir(), 'gfguard-cli-cast-'))
    const castPath = join(castDir, 'demo.cast.jsonl')
    try {
      const { code } = await captureStdout(() => main(['demo', '--cast', castPath]))
      expect(code).toBe(0)
      const lines = readFileSync(castPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      // 每行都有时延与渲染文本, tag 属固定集合
      const tags = new Set(['title', 'sandbox', 'scene', 'allow', 'deny', 'why', 'next', 'cleanup', 'wire'])
      for (const e of lines) {
        expect(typeof e.t).toBe('number')
        expect(typeof e.text).toBe('string')
        expect((e.text as string).length).toBeGreaterThan(0)
        expect(tags.has(e.tag as string)).toBe(true)
      }
      expect(lines[0].tag).toBe('title')
      // 恰好 3 个场景: feature/demo-x / feature/demo-x / develop
      const scenes = lines.filter((e) => e.tag === 'scene')
      expect(scenes.map((s) => [s.n, s.total, s.branch])).toEqual([
        [1, 3, 'feature/demo-x'],
        [2, 3, 'feature/demo-x'],
        [3, 3, 'develop'],
      ])
      expect(scenes.every((s) => typeof s.cmd === 'string' && (s.cmd as string).startsWith('git '))).toBe(true)
      // 判定: 1 放行 + 2 拦截, 拦截行后紧跟 why/next
      expect(lines.filter((e) => e.tag === 'allow').length).toBe(1)
      expect(lines.filter((e) => e.tag === 'deny').length).toBe(2)
      for (const [i, e] of lines.entries()) {
        if (e.tag === 'deny') {
          expect(lines[i + 1].tag).toBe('why')
          expect(lines[i + 2].tag).toBe('next')
        }
      }
      expect(lines.at(-2)?.tag).toBe('cleanup')
      expect(lines.at(-1)?.tag).toBe('wire')
    } finally {
      rmSync(castDir, { recursive: true, force: true })
    }
  })

  it('审计状态根隔离: 运行后恢复原值且原根零新增', async () => {
    const stateX = mkdtempSync(join(tmpdir(), 'gfguard-cli-state-'))
    const castDir = mkdtempSync(join(tmpdir(), 'gfguard-cli-cast-'))
    const castPath = join(castDir, 'demo.cast.jsonl')
    const prev = process.env.GITFLOW_GUARD_STATE_ROOT
    process.env.GITFLOW_GUARD_STATE_ROOT = stateX
    try {
      const { code } = await captureStdout(() => main(['demo', '--cast', castPath]))
      expect(code).toBe(0)
      // demo 把状态根再指进沙箱内, 结束后必须恢复为调用方的值, 且 X 下零残留
      expect(process.env.GITFLOW_GUARD_STATE_ROOT).toBe(stateX)
      expect(readdirSync(stateX)).toEqual([])
    } finally {
      if (prev === undefined) delete process.env.GITFLOW_GUARD_STATE_ROOT
      else process.env.GITFLOW_GUARD_STATE_ROOT = prev
      rmSync(stateX, { recursive: true, force: true })
      rmSync(castDir, { recursive: true, force: true })
    }
  })

  it('git 不可用 → 返回 1, stderr 带诊断, 不留沙箱目录', async () => {
    const before = demoSandboxes()
    // 所有 git 调用一律失败: 模拟 git 缺失/损坏环境
    const broken: Runner = { async run() { return { code: 128, stdout: '', stderr: 'fatal: not a git repository' } } }
    const { code, text } = await captureConsoleError(() => main(['demo'], { runner: broken }))
    expect(code).toBe(1)
    expect(text).toContain('[gitflow-guard]')
    expect(demoSandboxes()).toEqual(before)
  })

  it('i18n: cli.demo.* 九个 key 在 en/zh 双语就位, 且 wire 引导使用真实 npm 包名 npx agents-gitflow-guard', () => {
    const keys = ['title', 'sandbox', 'scene', 'allow', 'deny', 'why', 'next', 'cleanup', 'wire'].map((k) => `cli.demo.${k}`)
    for (const k of keys) {
      expect(MESSAGE_KEYS).toContain(k)
      // 未知 key 防御性原样返回 → "不等于 key 本身"即证明 zh 字典已实现
      expect(makeT('zh')(k)).not.toBe(k)
    }
    for (const locale of ['en', 'zh'] as const) {
      const wireText = makeT(locale)('cli.demo.wire')
      expect(wireText).toContain('npx agents-gitflow-guard wire')
      expect(wireText).not.toMatch(/\bnpx\s+gitflow-guard\b/)
    }
  })
})

describe('cli: check 按命令实际运行目录判定(worktree / cd / git -C, 真实 git 集成)', () => {
  const execFileP = promisify(execFile)
  let base = ''
  let mainRepo = ''
  let wt = ''
  let auditDir = ''

  async function runCheckPayload(command: string, cwd: string, extraArgs: string[] = []) {
    const chunks: string[] = []
    const origWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    const prevCwd = process.cwd()
    process.chdir(cwd)
    try {
      const code = await main(['check', '--platform', 'claude', '--command', command, ...extraArgs])
      return { code, stderr: chunks.join('') }
    } finally {
      process.chdir(prevCwd)
      process.stderr.write = origWrite
    }
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'gfguard-cli-wt-'))
    const rawMain = join(base, 'main')
    const rawWt = join(base, 'wt')
    mkdirSync(rawMain, { recursive: true })
    const g = (args: string[], cwd: string) => execFileP('git', args, { cwd })
    await g(['init', '-b', 'main'], rawMain)
    await g(['config', 'user.email', 't@example.com'], rawMain)
    await g(['config', 'user.name', 'T'], rawMain)
    writeFileSync(join(rawMain, 'f.txt'), 'x')
    await g(['add', '.'], rawMain)
    await g(['commit', '-m', 'init'], rawMain)
    mainRepo = (await g(['rev-parse', '--show-toplevel'], rawMain)).stdout.trim()
    await g(['worktree', 'add', rawWt, '-b', 'feature/wt'], mainRepo)
    wt = (await g(['rev-parse', '--show-toplevel'], rawWt)).stdout.trim()
    auditDir = await stateDir(mainRepo)
  })

  afterEach(() => {
    if (auditDir) rmSync(auditDir, { recursive: true, force: true })
  })

  afterAll(() => {
    if (auditDir) rmSync(auditDir, { recursive: true, force: true })
    rmSync(base, { recursive: true, force: true })
  })

  it('正向: main 上经 cd <wt> && git merge develop 或 git -C <wt> merge develop → 放行', async () => {
    expect((await runCheckPayload(`cd "${wt}" && git merge develop`, mainRepo)).code).toBe(0)
    expect((await runCheckPayload(`git -C "${wt}" merge develop`, mainRepo)).code).toBe(0)
  })

  it('反向: feature worktree 上经 cd <main> / git -C <main> 合并 → exit 2 拦截(archive)', async () => {
    const r1 = await runCheckPayload(`cd "${mainRepo}" && git merge feature/wt`, wt)
    expect(r1.code).toBe(2)
    expect(r1.stderr).toMatch(/archive/i)

    const r2 = await runCheckPayload(`git -C "${mainRepo}" merge feature/wt`, wt)
    expect(r2.code).toBe(2)
    expect(r2.stderr).toMatch(/archive/i)
  })

  it('跨目录多段命令 → exit 2 拦截且写审计', async () => {
    const cmd = `git -C "${mainRepo}" merge develop && git push origin feature/wt`
    const res = await runCheckPayload(cmd, wt)
    expect(res.code).toBe(2)
    expect(res.stderr).toMatch(/different directories/i)
    const auditFile = join(auditDir, 'audit.jsonl')
    expect(existsSync(auditFile)).toBe(true)
    const lines = readFileSync(auditFile, 'utf8').trim().split('\n')
    const last = JSON.parse(lines[lines.length - 1]) as { event: string; command: string; reason: string }
    expect(last.event).toBe('deny')
    expect(last.command).toBe(cmd)
    expect(last.reason).toMatch(/different directories/i)
  })

  it('不可静态确定目录(cd $VAR && git merge develop) → exit 2 拦截', async () => {
    const res = await runCheckPayload('cd $VAR && git merge develop', wt)
    expect(res.code).toBe(2)
    expect(res.stderr).toMatch(/statically determine/i)
  })

  it('未启用仓库(enabled: false)不误拦目录异常命令', async () => {
    const offRaw = mkdtempSync(join(tmpdir(), 'gfguard-cli-off-'))
    try {
      await execFileP('git', ['init', '-b', 'main'], { cwd: offRaw })
      const off = (await execFileP('git', ['rev-parse', '--show-toplevel'], { cwd: offRaw })).stdout.trim()
      writeFileSync(join(off, 'gitflow-guard.config.json'), JSON.stringify({ enabled: false }))
      expect((await runCheckPayload('cd $VAR && git merge develop', off)).code).toBe(0)
      expect((await runCheckPayload('git -C a merge x && git -C b merge y', off)).code).toBe(0)
    } finally {
      rmSync(offRaw, { recursive: true, force: true })
    }
  })

  it('--locale zh 覆盖分目录拦截文案', async () => {
    const res = await runCheckPayload('cd $VAR && git merge develop', wt, ['--locale', 'zh'])
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('已拦截')
    expect(res.stderr).toContain('无法静态确定')
  })

  it('strict 配置损坏时分目录异常仍 fail-closed 拦截', async () => {
    const brokenRaw = mkdtempSync(join(tmpdir(), 'gfguard-cli-strict-cwd-'))
    try {
      await execFileP('git', ['init', '-b', 'main'], { cwd: brokenRaw })
      const broken = (await execFileP('git', ['rev-parse', '--show-toplevel'], { cwd: brokenRaw })).stdout.trim()
      writeFileSync(join(broken, 'gitflow-guard.config.json'), '{"enabled":true,"strict":true,branches:[}')
      const res = await runCheckPayload('cd $VAR && git merge develop', broken)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('blocked:')
      expect(res.stderr).toMatch(/strict/i)
    } finally {
      rmSync(brokenRaw, { recursive: true, force: true })
    }
  })

  it('--repo + git -C 组合: 正向放行 / 反向拦截 / 跨目录多段拦截 / 不存在目录回退拦截', async () => {
    // --repo <mainRepo> + git -C <featureWt> merge develop → 放行
    expect((await runCheckPayload(`git -C "${wt}" merge develop`, base, ['--repo', mainRepo])).code).toBe(0)

    // --repo <featureWt> + git -C <mainRepo> merge develop → 拦截(archive)
    const rev = await runCheckPayload(`git -C "${mainRepo}" merge develop`, base, ['--repo', wt])
    expect(rev.code).toBe(2)
    expect(rev.stderr).toMatch(/archive/i)

    // --repo <mainRepo> + 跨目录多段 → 拦截
    const multi = await runCheckPayload(
      `git -C "${wt}" merge develop && git push origin feature/wt`,
      base,
      ['--repo', mainRepo],
    )
    expect(multi.code).toBe(2)
    expect(multi.stderr).toMatch(/different directories/i)

    // --repo <mainRepo> + git -C <不存在目录> push origin main → 回退到 --repo 并拦截
    const missingDir = join(base, 'nonexistent-dir')
    const fallback = await runCheckPayload(`git -C "${missingDir}" push origin main`, base, ['--repo', mainRepo])
    expect(fallback.code).toBe(2)
    expect(fallback.stderr).toMatch(/Protected branch "main"/i)
  })

  it('check 忽略 PostToolUse / PostToolUseFailure / afterShellExecution 事件(不误拦也不写审计)', async () => {
    const events = [
      { platform: 'claude', payload: { hook_event_name: 'PostToolUse', tool_input: { command: 'git push origin main' }, cwd: mainRepo } },
      { platform: 'claude', payload: { hook_event_name: 'PostToolUseFailure', tool_input: { command: 'git push origin main' }, cwd: mainRepo } },
      { platform: 'cursor', payload: { hook_event_name: 'afterShellExecution', command: 'git push origin main', cwd: mainRepo } },
    ]
    for (const { platform, payload } of events) {
      const prevStdin = process.stdin
      const stream = Readable.from([JSON.stringify(payload)])
      Object.defineProperty(process, 'stdin', { value: stream, configurable: true })
      try {
        const code = await main(['check', '--platform', platform])
        expect(code, payload.hook_event_name).toBe(0)
      } finally {
        Object.defineProperty(process, 'stdin', { value: prevStdin, configurable: true })
      }
    }
    expect(existsSync(join(auditDir, 'audit.jsonl'))).toBe(false)
  })

  it('audit 使用注入的 runner 解析 stateDir(不硬编码全局 gitRunner)', async () => {
    const calls: string[][] = []
    const spyRunner: Runner = {
      async run(args) {
        calls.push(args)
        if (args.includes('--git-common-dir')) return { code: 0, stdout: `${join(mainRepo, '.git')}\n`, stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    const { code } = await captureStdout(() => main(['audit', '--repo', mainRepo], { runner: spyRunner }))
    expect(code).toBe(0)
    expect(calls.some((a) => a.includes('--git-common-dir'))).toBe(true)
  })
})
