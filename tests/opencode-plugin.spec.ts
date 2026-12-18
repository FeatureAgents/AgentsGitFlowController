// OpenCode 插件逻辑单测: V2 (execute.before + shell) 与 V1 (tool.execute.before) 事件过滤 /
// 守卫定位链 / 零 [DEP0190] spawn 参数 / exit 语义(fail-open 与阻断)。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const { spawnMock, exits } = vi.hoisted(() => {
  const spawnMock = vi.fn()
  return { spawnMock, exits: vi.fn() }
})

vi.mock('node:child_process', () => ({ spawn: spawnMock }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: exits }
})

import defaultPlugin, {
  buildSpawnCommand,
  createOpenCodePlugin,
  gitflowGuardPlugin,
  type OpenCodeV2ToolBeforeEvent,
} from '../opencode/gitflow-guard'

/** 构造一个可手动触发 close/error/stderr 的假子进程对象(含 stdin 记录与 kill) */
function fakeChild() {
  const stderrHandlers: Array<(d: Buffer) => void> = []
  const handlers: Record<string, (arg?: unknown) => void> = {}
  const stdinChunks: string[] = []
  const child = {
    stdin: {
      on: (_ev: string, _cb: (e: Error) => void) => {},
      write: (d: string) => { stdinChunks.push(d) },
      end: (d?: string) => { if (d !== undefined) stdinChunks.push(d) },
    },
    stderr: { on: (ev: string, cb: (d: Buffer) => void) => { if (ev === 'data') stderrHandlers.push(cb) } },
    on: (ev: string, cb: (arg?: unknown) => void) => { handlers[ev] = cb },
    kill: vi.fn(),
  }
  return {
    child,
    stdinText: () => stdinChunks.join(''),
    emitStderr: (text: string) => stderrHandlers.forEach((cb) => cb(Buffer.from(text))),
    emitClose: (code: number | null) => handlers['close']?.(code),
    emitError: (e: Error) => handlers['error']?.(e),
  }
}

/** 挂载 V2 插件并捕获其注册的 execute.before 处理器 */
async function mountV2Handler(directory?: string): Promise<(event: OpenCodeV2ToolBeforeEvent) => Promise<void> | void> {
  let captured: ((event: OpenCodeV2ToolBeforeEvent) => Promise<void> | void) | undefined
  await defaultPlugin.setup({
    location: directory ? { directory } : undefined,
    tool: {
      hook: (event, handler) => {
        expect(event).toBe('execute.before')
        captured = handler
      },
    },
  })
  expect(captured).toEqual(expect.any(Function))
  return captured!
}

/** 项目级常态定位: <仓库根>/bin/gitflow-guard.mjs(测试运行于仓库根, 该文件真实存在) */
const localBin = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'bin', 'gitflow-guard.mjs')
const NATIVE_WIN32 = process.platform === 'win32'

/** 断言一次守卫 spawn 的参数形状、stdio 与 stdin payload(静态 argv 无命令文本, 杜绝 shell 注入与 [DEP0190]) */
function expectGuardSpawned(command: string) {
  const [bin, args, opts] = spawnMock.mock.calls[0]
  expect(bin).toBe('node')
  expect(args).toEqual([localBin, 'check', '--platform', 'opencode'])
  expect((opts as { shell?: boolean }).shell).toBe(false)
  expect((opts as { stdio?: unknown }).stdio).toEqual(['pipe', 'ignore', 'pipe'])
  expect(JSON.parse(childControl.stdinText())).toMatchObject({ tool_args: { command } })
}

let childControl: ReturnType<typeof fakeChild>

function beginSpawn() {
  childControl = fakeChild()
  spawnMock.mockReturnValue(childControl.child)
}

describe('opencode plugin (V2): 默认导出与 execute.before 事件过滤', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    beginSpawn()
    exits.mockReset()
    exits.mockImplementation((p: string) => p.endsWith(join('bin', 'gitflow-guard.mjs')))
  })

  it('默认导出为 V2 插件定义对象 { id: "gitflow-guard", setup }', () => {
    expect(typeof defaultPlugin).toBe('object')
    expect(defaultPlugin.id).toBe('gitflow-guard')
    expect(typeof defaultPlugin.setup).toBe('function')
  })

  it('非 shell/bash/powershell 工具(read/edit 等)不经过守卫, 不 spawn', async () => {
    const handler = await mountV2Handler()
    await expect(handler({ tool: 'read', input: { filePath: '/x' } })).resolves.toBeUndefined()
    await expect(handler({ tool: 'edit', input: { filePath: '/x' } })).resolves.toBeUndefined()
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('shell 但命令缺失/非字符串 → 放行, 不 spawn', async () => {
    const handler = await mountV2Handler()
    await expect(handler({ tool: 'shell' })).resolves.toBeUndefined()
    await expect(handler({ tool: 'shell', input: {} })).resolves.toBeUndefined()
    await expect(handler({ tool: 'shell', input: { command: 42 } })).resolves.toBeUndefined()
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('OpenCode 2.x 内置 shell 工具 → spawn 守卫(node 解释脚本 + 静态 argv + ignore stdout)', async () => {
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git push origin develop' } })
    childControl.emitClose(0)
    await p
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expectGuardSpawned('git push origin develop')
  })

  it('bash / powershell 工具同样送守卫', async () => {
    const handler = await mountV2Handler()
    const p1 = handler({ tool: 'bash', input: { command: 'git push origin develop' } })
    childControl.emitClose(0)
    await p1
    beginSpawn()
    const p2 = handler({ tool: 'powershell', input: { command: 'git push origin develop' } })
    childControl.emitClose(0)
    await p2
    expect(spawnMock).toHaveBeenCalledTimes(2)
  })

  it('特殊字符命令经 stdin JSON 透传(argv 仅静态常量, 不 shell 展开不注入)', async () => {
    const nasty = 'git commit -m "a b;$HOME" && echo "x > y < z" | cat; #comment'
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: nasty } })
    childControl.emitClose(0)
    await p
    const [, args] = spawnMock.mock.calls[0]
    expect(args).toEqual([localBin, 'check', '--platform', 'opencode'])
    expect(JSON.parse(childControl.stdinText())).toMatchObject({ tool_args: { command: nasty } })
  })
})

describe('opencode plugin: exit 语义(阻断 = 抛错, 其余 fail-open)', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    exits.mockReset()
    exits.mockImplementation((p: string) => p.endsWith(join('bin', 'gitflow-guard.mjs')))
  })

  it('check exit 2 → 抛错阻断, 错误消息含守卫 stderr 文案', async () => {
    const { child, emitStderr, emitClose } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git push origin develop' } })
    emitStderr('blocked: Protected branch "develop" forbids direct push\nNext: ...')
    emitClose(2)
    await expect(p).rejects.toThrow(/blocked: Protected branch "develop" forbids direct push/)
  })

  it('check exit 2 且 stderr 为空 → 抛错但带命令回显兜底文案', async () => {
    const { child, emitClose } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git rm -rf x' } })
    emitClose(2)
    await expect(p).rejects.toThrow(/git rm -rf x/)
  })

  it('check exit 0 → 放行', async () => {
    const { child, emitClose } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    emitClose(0)
    await expect(p).resolves.toBeUndefined()
  })

  it('check 意外退出(exit 1)→ 放行 + 告警含 stderr(fail-open)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { child, emitClose, emitStderr } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    emitStderr('guard exploded')
    emitClose(1)
    await expect(p).resolves.toBeUndefined()
    const call = errSpy.mock.calls[0][0] as string
    expect(call).toContain('check exited 1')
    expect(call).toContain('guard exploded')
    errSpy.mockRestore()
  })

  it('spawn 失败(守卫缺失等内部故障) → 放行 + 告警(fail-open)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { child, emitError } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    emitError(new Error('ENOENT'))
    await expect(p).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('cannot spawn guard'))
    errSpy.mockRestore()
  })

  it('close(无退出码, code=null) → 视为意外退出 fail-open', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { child, emitClose } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    emitClose(null)
    await expect(p).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('check exited -1'))
    errSpy.mockRestore()
  })

  it('error 后 close 双触发: settled 守卫只结算一次, 不抛不重复告警', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { child, emitError, emitClose } = fakeChild()
    spawnMock.mockReturnValue(child)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    emitError(new Error('ENOENT'))
    emitClose(-1)
    await expect(p).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalledTimes(1)
    errSpy.mockRestore()
  })

  it('并发调用: 多次 handler 并行, 各自 spawn 独立且互不干扰', async () => {
    const { child: c1, emitStderr: e1, emitClose: close1 } = fakeChild()
    const { child: c2, emitClose: close2 } = fakeChild()
    spawnMock.mockReturnValueOnce(c1).mockReturnValueOnce(c2)
    const handler = await mountV2Handler()
    const p1 = handler({ tool: 'shell', input: { command: 'git push origin develop' } })
    const p2 = handler({ tool: 'shell', input: { command: 'git status' } })
    e1('blocked: x')
    close1(2)
    close2(0)
    await expect(p1).rejects.toThrow(/blocked: x/)
    await expect(p2).resolves.toBeUndefined()
    expect(spawnMock).toHaveBeenCalledTimes(2)
  })

  it('V1 命名导出 gitflowGuardPlugin 保持兼容(tool.execute.before 支持 bash/shell 放行与 exit 2 阻断)', async () => {
    const a = await gitflowGuardPlugin()
    const b = await gitflowGuardPlugin()
    expect(a).not.toBe(b)

    // 放行路径(bash, exit 0): 必须真实 spawn 守卫并传入静态 argv + stdin JSON
    const c1 = fakeChild()
    spawnMock.mockReturnValueOnce(c1.child)
    const pAllow = a['tool.execute.before']({ tool: 'bash' }, { args: { command: 'git status' } })
    c1.emitClose(0)
    await expect(pAllow).resolves.toBeUndefined()
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0][0]).toBe('node')
    expect(spawnMock.mock.calls[0][1]).toEqual([localBin, 'check', '--platform', 'opencode'])
    expect(JSON.parse(c1.stdinText())).toMatchObject({ tool_args: { command: 'git status' } })

    // 阻断路径(shell, exit 2): 必须真实 spawn 守卫并抛错阻断
    const c2 = fakeChild()
    spawnMock.mockReturnValueOnce(c2.child)
    const pDeny = b['tool.execute.before']({ tool: 'shell' }, { args: { command: 'git push origin develop' } })
    c2.emitStderr('blocked: Protected branch "develop" forbids direct push')
    c2.emitClose(2)
    await expect(pDeny).rejects.toThrow(/blocked: Protected branch "develop" forbids direct push/)
    expect(spawnMock).toHaveBeenCalledTimes(2)
    expect(spawnMock.mock.calls[1][1]).toEqual([localBin, 'check', '--platform', 'opencode'])
    expect(JSON.parse(c2.stdinText())).toMatchObject({ tool_args: { command: 'git push origin develop' } })
  })

  it('createOpenCodePlugin 每次返回独立 V2 插件实例', () => {
    const a = createOpenCodePlugin()
    const b = createOpenCodePlugin()
    expect(a).not.toBe(b)
    expect(a.id).toBe('gitflow-guard')
  })
})

describe('opencode plugin: buildSpawnCommand 零 [DEP0190] 与 Windows 空格路径安全', () => {
  it('shell:false 目标直接返回原始 bin + 拼接 args, 不走 cmd.exe', () => {
    expect(
      buildSpawnCommand({ bin: 'node', args: ['/pkg/bin/gitflow-guard.mjs'], shell: false }),
    ).toEqual({
      bin: 'node',
      args: ['/pkg/bin/gitflow-guard.mjs', 'check', '--platform', 'opencode'],
      shell: false,
    })
  })

  it('shell:true 目标(Windows .cmd/空格路径)转为 ComSpec /d /s /c + shell:false + windowsVerbatimArguments', () => {
    expect(
      buildSpawnCommand(
        { bin: 'C:\\Program Files\\My Tools\\guard.cmd', args: [], shell: true },
        ['check', '--platform', 'opencode'],
        { env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } },
      ),
    ).toEqual({
      bin: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\My Tools\\guard.cmd" check --platform opencode"'],
      shell: false,
      windowsVerbatimArguments: true,
    })
  })

  it('shell:true 简单命令名(gitflow-guard.cmd)同样走 ComSpec /d /s /c 且 shell:false', () => {
    expect(
      buildSpawnCommand(
        { bin: 'gitflow-guard.cmd', args: [], shell: true },
        ['check', '--platform', 'opencode'],
        { env: { ComSpec: 'cmd.exe' } },
      ),
    ).toEqual({
      bin: 'cmd.exe',
      args: ['/d', '/s', '/c', '"gitflow-guard.cmd check --platform opencode"'],
      shell: false,
      windowsVerbatimArguments: true,
    })
  })
})

/** 断言守卫定位到指定脚本或命令(永不传 shell:true 避免 [DEP0190]) */
function expectTarget(binPath: string, command = 'git status', isScript = true) {
  const [bin, args, opts] = spawnMock.mock.calls[0]
  expect((opts as { shell?: boolean }).shell).toBe(false)
  expect((opts as { stdio?: unknown }).stdio).toEqual(['pipe', 'ignore', 'pipe'])
  if (isScript) {
    expect(bin).toBe('node')
    expect(args).toEqual([binPath, 'check', '--platform', 'opencode'])
  } else if (NATIVE_WIN32) {
    expect(bin.toLowerCase()).toMatch(/cmd\.exe$/)
    expect(args).toEqual(['/d', '/s', '/c', `"${binPath}.cmd check --platform opencode"`])
    expect((opts as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBe(true)
  } else {
    expect(bin).toBe(binPath)
    expect(args).toEqual(['check', '--platform', 'opencode'])
  }
  expect(JSON.parse(childControl.stdinText())).toMatchObject({ tool_args: { command } })
}

describe('opencode plugin: 守卫定位链', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    beginSpawn()
    exits.mockReset()
  })

  it('项目根 bin/ 存在(常态) → 优先用它, 不查环境变量', async () => {
    exits.mockImplementation((p: string) => p.endsWith(join('bin', 'gitflow-guard.mjs')))
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    childControl.emitClose(0)
    await p
    expectTarget(localBin)
  })

  it('项目根缺失 → 回退 $OPENCODE_PROJECT_DIR/bin/', async () => {
    const viaEnv = join('/fake-project', 'bin', 'gitflow-guard.mjs')
    process.env.OPENCODE_PROJECT_DIR = '/fake-project'
    exits.mockImplementation((p: string) => p === viaEnv)
    try {
      const handler = await mountV2Handler()
      const p = handler({ tool: 'shell', input: { command: 'git status' } })
      childControl.emitClose(0)
      await p
      expectTarget(viaEnv)
    } finally {
      delete process.env.OPENCODE_PROJECT_DIR
    }
  })

  it('项目根与 env 均缺 → 用 GITFLOW_GUARD_BIN', async () => {
    process.env.GITFLOW_GUARD_BIN = '/custom/guard.mjs'
    exits.mockReturnValue(false)
    try {
      const handler = await mountV2Handler()
      const p = handler({ tool: 'shell', input: { command: 'git status' } })
      childControl.emitClose(0)
      await p
      expectTarget('/custom/guard.mjs')
    } finally {
      delete process.env.GITFLOW_GUARD_BIN
    }
  })

  it('全部定位源缺失 → PATH 上的 gitflow-guard(.cmd via ComSpec on win32) 回退且 shell:false', async () => {
    exits.mockReturnValue(false)
    const handler = await mountV2Handler()
    const p = handler({ tool: 'shell', input: { command: 'git status' } })
    childControl.emitClose(0)
    await p
    expectTarget('gitflow-guard', 'git status', false)
    beginSpawn()
    const p2 = handler({ tool: 'shell', input: { command: 'git status' } })
    childControl.emitError(new Error('ENOENT'))
    await expect(p2).resolves.toBeUndefined()
  })
})
