/**
 * 源码态真实 Electron 运行时验收入口：通过 `runRuntimeVerification` 在隔离目录启动本地 Electron 应用，
 * 支持完整验收、`--suite=<名称>` 分套件快速验收，以及 `--workbench`、`--directory-picker`、
 * `--foreground`、`--cold-install`（或环境变量 `MYDSH_VERIFY_COLD_INSTALL=1`）选项。
 * 运行在验收 Node 进程；子进程与临时隔离目录由 `runRuntimeVerification` 统一回收。
 */
import electronExecutable from 'electron'
import { resolve } from 'node:path'
import { runRuntimeVerification } from './runtime-verification.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function parseSourceVerifyOptions(argv, env) {
  const suiteFlag = argv.find(arg => arg.startsWith('--suite='))
  const rawSuite = suiteFlag === undefined ? '' : suiteFlag.slice('--suite='.length).trim()
  return {
    suiteName: rawSuite === '' ? undefined : rawSuite,
    workbench: argv.includes('--workbench'),
    directoryPicker: argv.includes('--directory-picker'),
    foreground: argv.includes('--foreground'),
    coldInstall: argv.includes('--cold-install') || env.MYDSH_VERIFY_COLD_INSTALL === '1',
  }
}

function buildElectronArgs(options) {
  const args = ['.', '--verify']
  if (options.suiteName !== undefined) {
    args.push(`--verify-suite=${options.suiteName}`)
  }
  if (options.workbench) args.push('--verify-workbench')
  if (options.directoryPicker) args.push('--verify-directory-picker')
  if (options.foreground) args.push('--verify-foreground')
  return args
}

async function runSourceRuntimeVerification() {
  const options = parseSourceVerifyOptions(process.argv, process.env)
  const label =
    options.suiteName === undefined ? '源码运行时验收' : `源码运行时验收[${options.suiteName}]`
  const result = await runRuntimeVerification({
    command: electronExecutable,
    args: buildElectronArgs(options),
    cwd: REPO_ROOT,
    label,
    requireRuntime: true,
    coldInstall: options.coldInstall,
  })
  if (!result.stdout.includes('desktop-shell-verify:')) {
    throw new Error('源码运行时没有输出验收报告。')
  }
}

await runSourceRuntimeVerification()
