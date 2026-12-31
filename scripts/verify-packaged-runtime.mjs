/**
 * 打包产物真实 Electron 运行时验收入口：启动打包后的 MyDSH 可执行文件（或 `--executable` 指定的目标）
 * 运行离线端到端验收，并在 Windows 上额外覆盖 150% 分数缩放；验证输出的 `desktop-shell-verify:` 报告中
 * 产品名称、版本号与单实例锁均与当前版本一致。
 * 运行在验收 Node 进程；隔离临时目录与子进程由 `runRuntimeVerification` 统一回收。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { PRODUCT_NAME } from '../lib/shared/product.js'
import { runRuntimeVerification } from './runtime-verification.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function resolvePackagedExecutable({ explicitPath, arch }) {
  if (explicitPath) {
    return resolve(explicitPath)
  }
  if (process.platform === 'win32') {
    return join(REPO_ROOT, 'out', `${PRODUCT_NAME}-win32-${arch}`, `${PRODUCT_NAME}.exe`)
  }
  return join(
    REPO_ROOT,
    'out',
    `${PRODUCT_NAME}-darwin-${arch}`,
    `${PRODUCT_NAME}.app`,
    'Contents',
    'MacOS',
    PRODUCT_NAME,
  )
}

function parseDesktopVerifyReport(stdout) {
  if (!stdout.includes('desktop-shell-verify:')) {
    throw new Error('打包运行时没有输出验收报告。')
  }
  const reportLine = stdout.split('\n').find(line => line.startsWith('desktop-shell-verify:'))
  if (reportLine === undefined) {
    throw new Error('无法读取打包运行时验收报告。')
  }
  return JSON.parse(reportLine.slice('desktop-shell-verify:'.length).trim())
}

async function runPackagedRuntimeVerification() {
  const arch = process.env.MYDSH_ARCH ?? process.arch
  const { values } = parseArgs({
    options: {
      executable: { type: 'string' },
      foreground: { type: 'boolean' },
    },
  })
  const executablePath = resolvePackagedExecutable({
    explicitPath: values.executable,
    arch,
  })
  if (!existsSync(executablePath)) {
    throw new Error('找不到打包后的 MyDSH，请先运行对应平台的 package 脚本。')
  }

  // 源码验收保留系统默认缩放；Windows 打包制品额外固定 150% 覆盖分数 DPI 场景。
  const verifyArgs = ['--verify']
  if (process.platform === 'win32') {
    verifyArgs.push('--force-device-scale-factor=1.5')
  }
  if (values.foreground) {
    verifyArgs.push('--verify-foreground')
  }

  const result = await runRuntimeVerification({
    command: executablePath,
    args: verifyArgs,
    cwd: REPO_ROOT,
    label: '打包运行时验收',
    requireRuntime: true,
  })
  const report = parseDesktopVerifyReport(result.stdout)
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  if (
    report.productName !== PRODUCT_NAME ||
    report.productVersion !== manifest.version ||
    report.singleInstanceLock !== true
  ) {
    throw new Error('打包运行时的产品身份或单实例锁不正确。')
  }
  console.log(`verify-packaged-runtime: ${PRODUCT_NAME} ${manifest.version} 真实运行验收通过。`)
}

await runPackagedRuntimeVerification()
