#!/usr/bin/env node
/**
 * dsh-sendcomfy 安装助手。
 *
 *   npx sendcomfy            # 打印安装说明
 *   npx sendcomfy setup      # 同上（显式）
 *   npx sendcomfy --check    # 只做环境自检
 *
 * 插件本体由 DSH 的 plugin_manager 安装，这里只负责打印准确指令与环境检查。
 *
 * Windows：npm 会自动生成 sendcomfy.cmd / sendcomfy.ps1 shim，cmd / PowerShell
 * 里直接运行；老式 conhost 默认不开 VT 处理，此时自动退化为纯文本标记。
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
// bin/ 的上一级才是包根
const PACKAGE_DIR = path.resolve(HERE, '..')

const IS_WIN = process.platform === 'win32'

/**
 * ANSI 颜色是否可用：POSIX 下是 TTY 就行；Windows 老式 conhost（cmd.exe）
 * 默认不启用 ENABLE_VIRTUAL_TERMINAL_PROCESSING，转义序列会显示成 `←[32m`
 * 乱码 —— 只在确认终端支持时才上色（Windows Terminal / VS Code 集成终端 /
 * ConEmu / ansicon 都会留下这些环境变量）。
 */
function ansiSupported() {
  if (!process.stdout.isTTY) return false
  if (!IS_WIN) return true
  return Boolean(
    process.env.WT_SESSION
    || process.env.TERM_PROGRAM === 'vscode'
    || process.env.ConEmuANSI
    || process.env.ANSICON,
  )
}

const TINT = ansiSupported()

function tint(text, code) {
  return TINT ? `\u001b[${code}m${text}\u001b[0m` : text
}

// 老式 Windows 控制台的字形/代码页可能渲染不出 ✔/✖，退化为 ASCII 标记
const MARK = IS_WIN && !TINT ? { ok: '[ok]', bad: '[x]' } : { ok: '✔', bad: '✖' }

function pkg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))
  } catch {
    return { name: 'dsh-sendcomfy', version: '0.0.0' }
  }
}

function checkNode() {
  const major = Number(process.versions.node.split('.')[0])
  const ok = major >= 22
  console.log(`${ok ? tint(MARK.ok, 32) : tint(MARK.bad, 31)} Node ${process.versions.node}${ok ? '' : '（需要 ≥ 22）'}`)
  return ok
}

function checkPackageDir() {
  const dir = PACKAGE_DIR
  let ok = true
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml']) {
    const exists = fs.existsSync(path.join(dir, file))
    console.log(`${exists ? tint(MARK.ok, 32) : tint(MARK.bad, 31)} ${file}`)
    if (!exists) ok = false
  }
  return { ok, dir }
}

function main() {
  const meta = pkg()
  const args = process.argv.slice(2)
  console.log(`\n${tint(`${meta.name} v${meta.version}`, 1)} — ComfyUI ↔ DeepSeek Harness 插件\n`)

  const nodeOk = checkNode()
  const { ok, dir } = checkPackageDir()

  const home = (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim())
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  const dataDir = path.join(home, 'sendcomfy')
  console.log(`\n${tint(MARK.ok, 32)} 平台 ${process.platform} · 状态目录 ${dataDir}`)
  console.log('    state.json    配置 / 工作流库存 / 运行记录（原子写，Windows 文件占用自动重试）')
  console.log('    requests.log  面板请求诊断日志（超 1MB 轮转为 requests.log.1）')

  console.log('\n安装到 DSH（在你的 DSH 会话里执行）：\n')
  console.log(`  plugin_manager { action: "install_bundle", target: ${JSON.stringify(dir)} }\n`)
  console.log('装好后：DSH 侧边栏 → ComfyUI 桥接 →「连接」页填 ComfyUI 地址（如 127.0.0.1:8188）→ 保存并测试。')
  console.log('工作流不需要导入：面板和 AI 直接读 ComfyUI 服务器上的清单，运行时按需加载。\n')

  if (args.includes('--check')) {
    process.exitCode = nodeOk && ok ? 0 : 1
    return
  }
  if (!(nodeOk && ok)) {
    console.log(tint(`环境检查未通过：请先修复上面标 ${MARK.bad} 的项。`, 33))
    process.exitCode = 1
  }
}

main()
