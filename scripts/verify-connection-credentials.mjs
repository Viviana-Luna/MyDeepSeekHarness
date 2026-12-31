/**
 * 连接凭据系统钥匙串验收入口：使用两个独立 Electron 进程验证密文封装与跨进程恢复，
 * 并管理随机名称测试钥匙串条目的独占检查与事后清理，不接触用户真实凭据。
 */
import { transform } from 'esbuild'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runRuntimeVerification } from './runtime-verification.mjs'

const TEST_KEYCHAIN_NAME_PATTERN = /^mydsh-credentials-verify-[0-9a-f]{32}$/
const RESULT_PREFIX = 'MYDSH_CREDENTIALS_RESULT '
const HELP_TEXT = [
  '用法：node scripts/verify-connection-credentials.mjs',
  '使用两个真实 Electron 进程验证加密和恢复；创建并清理随机名称的测试钥匙串条目。',
  '可能出现系统访问提示；不锁定钥匙串，不使用已有 MyDSH/Electron 条目，不读取实际凭据。',
].join('\n')

function runSecurityCommand(args) {
  // 禁止传入读取密文的选项并静默输出，避免任何钥匙串内容进入日志。
  const outcome = spawnSync('/usr/bin/security', args, {
    stdio: 'ignore',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  })
  if (outcome.error || outcome.signal || outcome.status === null) {
    throw new Error('无法确认测试钥匙串条目状态。')
  }
  return outcome.status
}

function buildKeychainItemArgs(name) {
  if (!TEST_KEYCHAIN_NAME_PATTERN.test(name)) {
    throw new Error('测试钥匙串名称无效。')
  }
  // 随包 Electron 的通用密码账号带有 Key 后缀，查询与删除必须严格匹配同一条目。
  return ['-s', `${name} Safe Storage`, '-a', `${name} Key`]
}

/**
 * 检查指定随机测试名称对应的 macOS 钥匙串条目是否存在。
 * @param {string} name 满足 `mydsh-credentials-verify-<32位十六进制>` 的测试名称。
 * @param {(args: string[]) => number} [run] 可替换的 `security` 命令执行器，用于单元测试。
 * @throws 名称不符合测试约束或无法确定钥匙串状态时抛出。
 */
export function testKeychainItemExists(name, run = runSecurityCommand) {
  const status = run(['find-generic-password', ...buildKeychainItemArgs(name)])
  if (status === 0) return true
  if (status === 44) return false
  throw new Error('无法确认测试钥匙串条目状态。')
}

/**
 * 删除本次测试独占创建的 macOS 钥匙串条目，并二次复核无残留。
 * 调用方必须先通过事前检查确认 `owner.absentBefore === true`，否则拒绝删除。
 * @param {{ name: string, absentBefore: boolean }} owner 本次验收的钥匙串所有权记录。
 * @param {(args: string[]) => number} [run] 可替换的 `security` 命令执行器，用于单元测试。
 * @throws 缺少独占依据、删除失败或删除后仍存在时抛出。
 */
export function removeTestKeychainItem(owner, run = runSecurityCommand) {
  if (owner.absentBefore !== true) {
    throw new Error('没有测试条目独占依据，拒绝删除。')
  }
  if (!testKeychainItemExists(owner.name, run)) return
  const deleteStatus = run(['delete-generic-password', ...buildKeychainItemArgs(owner.name)])
  if (deleteStatus !== 0 || testKeychainItemExists(owner.name, run)) {
    throw new Error('本次测试钥匙串条目未能清理。')
  }
}

function assertMacSandboxCapable() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('本次凭据验收仅支持 macOS Apple Silicon。')
  }
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], {
      stdio: 'ignore',
      timeout: 5_000,
    })
  } catch {
    throw new Error(
      '当前进程不能应用 macOS 沙箱，请在系统终端运行本命令；不能用关闭 sandbox 替代验收。',
    )
  }
}

async function stageVerificationApp(home, appName) {
  const sourceDir = join(import.meta.dirname, 'connection-credentials-verification')
  copyFileSync(join(sourceDir, 'electron.cjs'), join(home, 'electron.cjs'))
  const envelopeSource = readFileSync(
    new URL('../src/main/connections/credential-envelope.ts', import.meta.url),
    'utf8',
  )
  const compiled = await transform(envelopeSource, {
    loader: 'ts',
    format: 'esm',
    target: 'es2024',
  })
  writeFileSync(join(home, 'envelope.mjs'), compiled.code)
  const appManifest = {
    name: appName,
    productName: appName,
    version: '0.0.0',
    private: true,
    main: 'electron.cjs',
  }
  writeFileSync(join(home, 'package.json'), `${JSON.stringify(appManifest)}\n`, { mode: 0o600 })
}

async function executeCredentialsPhase({ electron, home, ownerName, phase, signal }) {
  const isSeal = phase === 'seal'
  const result = await runRuntimeVerification({
    command: electron,
    args: [home, phase, ownerName, home],
    cwd: home,
    label: isSeal ? '凭据加密' : '凭据重启恢复',
    timeoutMs: 60_000,
    useSystemKeychain: true,
    signal,
  })
  const matchedLines = result.stdout.split('\n').filter(line => line.startsWith(RESULT_PREFIX))
  if (matchedLines.length !== 1) {
    throw new Error('凭据验收未返回唯一结果。')
  }
  const report = JSON.parse(matchedLines[0].slice(RESULT_PREFIX.length))
  if (
    report.success !== true ||
    report.phase !== phase ||
    report.records !== 4 ||
    !report.electron
  ) {
    throw new Error('凭据验收结果不符合要求。')
  }
  if (!testKeychainItemExists(ownerName)) {
    throw new Error('未发现独立测试钥匙串条目，不能确认系统密钥隔离。')
  }
  const summary = isSeal ? '系统密钥保护与密文快照' : '独立 Electron 恢复、身份绑定与篡改拒绝'
  console.log(`通过：${summary}。`)
}

/**
 * 在 macOS Apple Silicon 上运行两阶段真实 Electron 凭据验收。
 * 会在系统钥匙串创建随机名称测试条目并在结束时强制清理；不读取真实用户凭据。
 * @throws 环境不支持、验收失败或测试钥匙串条目未能清理时抛出。
 */
export async function verifyConnectionCredentials() {
  assertMacSandboxCapable()
  const electron = createRequire(import.meta.url)('electron')
  const owner = {
    name: `mydsh-credentials-verify-${randomBytes(16).toString('hex')}`,
    absentBefore: false,
  }
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mydsh-credentials-verify-')))
  const controller = new AbortController()
  const cancel = () => controller.abort()
  let failure
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    if (testKeychainItemExists(owner.name)) {
      throw new Error('测试名称已有钥匙串条目，拒绝复用。')
    }
    owner.absentBefore = true
    console.log(`测试应用身份：${owner.name}；系统可能询问钥匙串访问权限。`)
    console.log('仅验证加密封装和跨进程恢复，不使用真实凭据，不代表产品连接管理已接入。')
    await stageVerificationApp(home, owner.name)
    // 两个阶段分别启动独立 Electron 进程，仅共享密文快照文件与测试应用名称。
    /* oxlint-disable no-await-in-loop -- 重启恢复阶段必须等待加密阶段进程完全退出。 */
    for (const phase of ['seal', 'restore']) {
      await executeCredentialsPhase({
        electron,
        home,
        ownerName: owner.name,
        phase,
        signal: controller.signal,
      })
    }
    /* oxlint-enable no-await-in-loop */
  } catch (error) {
    failure = error
  } finally {
    try {
      if (owner.absentBefore) removeTestKeychainItem(owner)
    } catch (error) {
      console.error(
        `清理未完成；仅检查测试条目 ${owner.name} Safe Storage，账号 ${owner.name} Key。`,
      )
      failure ??= error
    } finally {
      process.removeListener('SIGINT', cancel)
      process.removeListener('SIGTERM', cancel)
      rmSync(home, { recursive: true, force: true })
    }
  }
  if (failure) throw failure
  console.log('已清理本次测试钥匙串条目、临时密文与隔离应用目录。')
}

async function runCliEntry() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log(HELP_TEXT)
    return
  }
  try {
    if (args.length > 0) throw new Error('参数无效，请使用 --help 查看用法。')
    await verifyConnectionCredentials()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCliEntry()
}
