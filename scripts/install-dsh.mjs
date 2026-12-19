#!/usr/bin/env node
// 构建并安装插件进 DSH profile:
//   node scripts/install-dsh.mjs [profile 名, 默认 web]
// 安装后重启 DSH 即生效; 项目内启用见 README(放 gitflow-guard.config.json)

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const profile = process.argv[2] ?? 'web'

// 限制 profile 仅含安全字符(且不以 - 开头), 防止参数注入或命令注入
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) {
  console.error(`[install] invalid profile name: ${JSON.stringify(profile)}`)
  process.exit(1)
}

/** 为 Windows cmd.exe /d /s /c 构造安全参数片段(绕开 DEP0190 与路径空格截断) */
function quoteCmdArg(arg) {
  if (/["\r\n\0]/.test(arg)) {
    throw new Error(`Unsupported character in command argument: ${JSON.stringify(arg)}`)
  }
  // 纯安全单词(尤其是裸命令名 npm / dsh)不加引号, 避免 cmd.exe 解析 .cmd 的 %~dp0 时退化到当前目录
  if (/^[A-Za-z0-9._-]+$/.test(arg)) return arg
  // 将 % 拆出引号并以 ^% 转义, 防止 cmd.exe 展开环境变量
  const escaped = arg.replace(/%/g, '"^%"')
  return `"${escaped}"`
}

/** 无 shell 注入地执行外部 CLI; Windows 上对 .cmd/.bat 包装器安全回退到 cmd.exe /d /s /c */
function runCli(cmd, args, opts = {}) {
  const direct = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (!direct.error) return direct.status ?? 1
  const code = /** @type {NodeJS.ErrnoException} */ (direct.error).code
  if (process.platform === 'win32' && (code === 'ENOENT' || code === 'EINVAL')) {
    const cmdLine = `"${[cmd, ...args].map(quoteCmdArg).join(' ')}"`
    const viaCmd = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
      stdio: 'inherit',
      windowsVerbatimArguments: true,
      ...opts,
    })
    if (viaCmd.error) return 1
    return viaCmd.status ?? 1
  }
  return 1
}

if (!existsSync(join(root, 'lib', 'index.mjs'))) {
  console.log('[install] 先构建 lib/ ...')
  const buildStatus = runCli('npm', ['run', 'build'], { cwd: root })
  if (buildStatus !== 0) {
    console.error('[install] npm run build failed')
    process.exit(buildStatus)
  }
}

console.log(`[install] dsh plugin --profile ${profile} add file:${root} ...`)
const installStatus = runCli('dsh', ['plugin', '--profile', profile, 'add', `file:${root}`])
if (installStatus !== 0) {
  console.error('[install] dsh plugin 执行失败: 请确认 dsh CLI 已安装并在 PATH 中')
  process.exit(installStatus)
}

console.log(`\n[install] 完成。${profile} profile 的 bundles 已包含 agents-gitflow-guard。`)
console.log('接下来:')
console.log('  1. (如需覆盖默认插件配置) 在 profile 的 cordis.patch.yml 中按 id "gitflow-guard" 覆盖 config')
console.log('  2. 重启 DSH(插件在进程启动时加载, 改插件代码后需重启)')
console.log('  3. 在目标项目根目录放 gitflow-guard.config.json(enabled: true) 启用, 见 README')
