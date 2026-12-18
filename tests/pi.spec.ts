import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPiExtension, resolvePiBin } from '../src/pi'
import type { PiExtensionAPI, PiExtensionOptions, PiRunResult, PiToolCallHandler } from '../src/pi'

/** 挂载扩展并取回注册的 tool_call handler; run 注入为 spy */
function mount(opts: PiExtensionOptions & { run: (argv: string[], cwd: string) => Promise<PiRunResult> }): {
  handler: PiToolCallHandler
  calls: { argv: string[]; cwd: string }[]
} {
  let handler: PiToolCallHandler | undefined
  const api: PiExtensionAPI = { on: (_event, h) => (handler = h) }
  const calls: { argv: string[]; cwd: string }[] = []
  const run = async (argv: string[], cwd: string) => {
    calls.push({ argv, cwd })
    return opts.run(argv, cwd)
  }
  createPiExtension({ ...opts, run })(api)
  if (!handler) throw new Error('handler not registered')
  return { handler, calls }
}

const evt = (toolName: string, command?: string) => ({ toolName, input: command == null ? undefined : { command } })
const ctx = (cwd = '/repo') => ({ cwd })
const ok = (): Promise<PiRunResult> => Promise.resolve({ code: 0, stdout: '', stderr: '' })

describe('pi: createPiExtension', () => {
  it('注册 tool_call 监听(默认拦截 bash/powershell)', () => {
    const m = mount({ run: ok })
    expect(typeof m.handler).toBe('function')
  })

  it('非 bash/powershell 工具直接放行, 不触发守卫', async () => {
    const m = mount({ run: ok })
    for (const toolName of ['read', 'write', 'grep', 'edit']) {
      expect(await m.handler(evt(toolName, 'git push origin develop'), ctx())).toBeUndefined()
    }
    expect(m.calls).toHaveLength(0)
  })

  it('快路径: 无 git 系关键词不 spawn', async () => {
    const m = mount({ run: ok })
    expect(await m.handler(evt('bash', 'npm test'), ctx())).toBeUndefined()
    expect(await m.handler(evt('powershell', 'echo hi'), ctx())).toBeUndefined()
    expect(m.calls).toHaveLength(0)
  })

  it('快路径命中 git 系关键词(git/gh/glab/gitflow-guard)才进入守卫', async () => {
    const m = mount({ run: ok })
    await m.handler(evt('bash', 'git status'), ctx('/r1'))
    await m.handler(evt('bash', 'gh pr create'), ctx('/r2'))
    await m.handler(evt('bash', 'glab mr list'), ctx('/r3'))
    await m.handler(evt('bash', 'gitflow-guard status'), ctx('/r4'))
    expect(m.calls).toHaveLength(4)
    expect(m.calls[0]!.argv).toEqual(['check', '--platform', 'claude', '--command', 'git status'])
    expect(m.calls[0]!.cwd).toBe('/r1')
  })

  it('快路径抗绕过: 大小写 / 反斜杠 / 引号 / PowerShell 反引号均进入守卫', async () => {
    const m = mount({ run: () => Promise.resolve({ code: 2, stdout: '', stderr: 'blocked: Protected branch' }) })
    const bypassSamples = [
      'GIT push origin develop',
      'Git push origin main',
      'GH pr merge 1',
      'g\\it push origin develop',
      'g"i"t push origin develop',
      "g'i't push origin develop",
      'g`it push origin develop',
    ]
    for (const cmd of bypassSamples) {
      const res = await m.handler(evt('bash', cmd), ctx('/repo'))
      expect(res, cmd).toEqual({ block: true, reason: 'blocked: Protected branch' })
    }
    expect(m.calls).toHaveLength(bypassSamples.length)
  })

  it('守卫放行(exit 0)→ undefined, cwd 透传会话目录', async () => {
    const m = mount({ run: ok })
    expect(await m.handler(evt('bash', 'git push origin feature/x'), ctx('/repo'))).toBeUndefined()
    expect(m.calls).toEqual([{ argv: ['check', '--platform', 'claude', '--command', 'git push origin feature/x'], cwd: '/repo' }])
  })

  it('守卫拒绝(exit 2 + stderr 原因)→ { block: true, reason }', async () => {
    const m = mount({ run: () => Promise.resolve({ code: 2, stdout: '', stderr: 'blocked: Protected branch\n' }) })
    expect(await m.handler(evt('bash', 'git push origin develop'), ctx())).toEqual({ block: true, reason: 'blocked: Protected branch' })
  })

  it('拒绝但 stderr 空白 → 兜底原因', async () => {
    const m = mount({ run: () => Promise.resolve({ code: 2, stdout: '', stderr: '  \n' }) })
    expect(await m.handler(evt('bash', 'git push origin develop'), ctx())).toEqual({ block: true, reason: 'blocked by gitflow-guard' })
  })

  it('守卫其他非零退出(内部错误)→ fail-open 放行', async () => {
    const m = mount({ run: () => Promise.resolve({ code: 1, stdout: '', stderr: 'oops' }) })
    expect(await m.handler(evt('bash', 'git push origin develop'), ctx())).toBeUndefined()
  })

  it('守卫子进程被超时终结 → { block: true }(超时熔断, 不 fail-open)', async () => {
    const m = mount({ run: () => Promise.resolve({ code: -1, stdout: '', stderr: '', timedOut: true }) })
    const res = await m.handler(evt('bash', 'git push origin develop'), ctx())
    expect(res).toEqual({ block: true, reason: expect.stringMatching(/timed out/) })
  })

  it('超时判定优先于 exit 2: timedOut 为真即按超时阻断', async () => {
    const m = mount({ run: () => Promise.resolve({ code: 2, stdout: '', stderr: 'blocked: x', timedOut: true }) })
    const res = await m.handler(evt('bash', 'git push origin develop'), ctx())
    expect(res).toEqual({ block: true, reason: expect.stringMatching(/timed out/) })
  })

  it('run 抛异常(如 CLI 缺失)→ fail-open 放行', async () => {
    const m = mount({ run: () => Promise.reject(new Error('ENOENT')) })
    expect(await m.handler(evt('bash', 'git push origin develop'), ctx())).toBeUndefined()
  })

  it('缺 command 字段 → 放行且不 spawn', async () => {
    const m = mount({ run: ok })
    expect(await m.handler(evt('bash'), ctx())).toBeUndefined()
    expect(await m.handler({ toolName: 'bash', input: {} }, ctx())).toBeUndefined()
    expect(m.calls).toHaveLength(0)
  })

  it('toolNames 覆盖: 只拦 bash', async () => {
    const m = mount({ toolNames: ['bash'], run: ok })
    await m.handler(evt('bash', 'git status'), ctx())
    await m.handler(evt('powershell', 'git status'), ctx())
    expect(m.calls).toHaveLength(1)
  })
})

describe('pi: 默认执行器(Windows 可用性回归)', () => {
  it('默认 bin = [process.execPath, 随包 runner 绝对路径]', () => {
    const bin = resolvePiBin({})
    expect(bin[0]).toBe(process.execPath)
    expect(bin[1]?.replace(/\\/g, '/')).toMatch(/\/bin\/gitflow-guard\.mjs$/)
    expect(existsSync(bin[1]!)).toBe(true)
  })

  it('默认不用 PATH 上的 gitflow-guard(Windows shim / .cmd 无法被 execFile 直接启动)', () => {
    const bin = resolvePiBin({})
    expect(bin[0]).not.toBe('gitflow-guard')
    expect(bin).toHaveLength(2)
  })

  it('GITFLOW_GUARD_BIN 仍可覆盖默认(单值形态)', () => {
    expect(resolvePiBin({ GITFLOW_GUARD_BIN: '/custom/guard.mjs' })).toEqual(['/custom/guard.mjs'])
  })

  /** 在临时目录内生成零依赖自包含 stub .mjs(不依赖未构建的 lib/, 同时兼容 --command 与 stdin JSON) */
  function writeStubGuard(dir: string): string {
    const stubPath = join(dir, 'stub-guard.mjs')
    writeFileSync(
      stubPath,
      [
        "import { readFileSync } from 'node:fs'",
        'const args = process.argv.slice(2)',
        "const idx = args.indexOf('--command')",
        "let cmd = idx >= 0 ? (args[idx + 1] ?? '') : ''",
        'if (!cmd) {',
        "  const raw = readFileSync(0, 'utf8').trim()",
        '  if (raw) {',
        '    const j = JSON.parse(raw)',
        "    cmd = j?.tool_input?.command ?? j?.tool_args?.command ?? ''",
        '  }',
        '}',
        "if (cmd.includes('develop')) {",
        "  process.stderr.write('Protected branch: develop\\n')",
        '  process.exit(2)',
        '}',
        'process.exit(0)',
      ].join('\n'),
      'utf8',
    )
    return stubPath
  }

  it('单值 .mjs 脚本路径(模拟 GITFLOW_GUARD_BIN 指向 .mjs): 经 process.execPath 真实拦截与放行(零 lib/ 依赖)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gfguard-pi-mjs-'))
    const stubMjs = writeStubGuard(base)
    try {
      let handler: PiToolCallHandler | undefined
      createPiExtension({ bin: stubMjs })({ on: (_e, h) => (handler = h) })
      const denied = await handler!(evt('bash', 'git push origin develop'), ctx(base))
      expect(denied).toEqual({ block: true, reason: expect.stringMatching(/Protected branch/) })
      const allowed = await handler!(evt('bash', 'git push origin feature/x'), ctx(base))
      expect(allowed).toBeUndefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('Windows .cmd shim(含空格路径): 经 ComSpec + stdin JSON 拦截与放行且不触发 DEP0190(零 lib/ 依赖)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gfguard pi cmd '))
    const stubMjs = writeStubGuard(base)
    const shim = join(base, 'guard shim.cmd')
    try {
      writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${stubMjs}" %*\r\n`, 'utf8')
      const warnings: Error[] = []
      const onWarning = (w: Error) => warnings.push(w)
      process.on('warning', onWarning)
      try {
        let handler: PiToolCallHandler | undefined
        createPiExtension({ bin: shim })({ on: (_e, h) => (handler = h) })
        const denied = await handler!(evt('bash', 'git push origin develop'), ctx(base))
        expect(denied).toEqual({ block: true, reason: expect.stringMatching(/Protected branch/) })
        const allowed = await handler!(evt('bash', 'git push origin feature/x'), ctx(base))
        expect(allowed).toBeUndefined()
      } finally {
        process.off('warning', onWarning)
      }
      expect(warnings.some((w) => String((w as { code?: string }).code) === 'DEP0190')).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
