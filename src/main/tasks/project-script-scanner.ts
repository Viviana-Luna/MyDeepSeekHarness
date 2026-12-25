/**
 * 项目 `.mydsh/scripts/` 独立脚本文件扫描与跨平台运行器解析模块：运行在 Electron 主进程。
 * 负责递归校验真实路径边界、识别常见脚本扩展名并生成受信任的终端启动器规格。
 */
import { lstatSync, realpath as fsRealpath } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, delimiter, extname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import {
  DESKTOP_PROJECT_TASK_LIMITS,
  PROJECT_TASK_STORAGE_PATHS,
  type DesktopProjectTaskDefinition,
} from '../../shared/project-tasks.ts'
import {
  deterministicTaskId,
  isPathInsideRoot,
  resolveRealProjectRoot,
  resolveSafeExistingPath,
} from './project-task-storage.ts'

const realpath = promisify(fsRealpath.native)
const MAX_SCRIPT_SCAN_DEPTH = 2
const WINDOWS_BATCH_UNSAFE_CHARS = /[&|<>^%!"\r\n]/u
const SUPPORTED_SCRIPT_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.mjs',
  '.js',
  '.cjs',
  '.py',
])

const WINDOWS_POWERSHELL_SUFFIX = [
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
] as const

/** 独立脚本扫描得到的运行元数据（包含主进程校验过的真实脚本路径）。 */
export interface ScannedStandaloneScript {
  readonly definition: DesktopProjectTaskDefinition
  readonly realPath: string
  readonly relativeScriptPath: string
}

/** 独立脚本启动器解析规格。 */
export interface StandaloneScriptRunner {
  readonly executable: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly displayExecutable: string
  readonly displayArgs: readonly string[]
}

function fileRunnable(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() || info.isSymbolicLink()
  } catch {
    return false
  }
}

function splitPathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): readonly string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  return raw
    .split(sep)
    .map(entry => entry.trim().replace(/^"|"$/g, ''))
    .filter(entry => entry.length > 0)
}

function resolveWindowsPowerShell(
  env: NodeJS.ProcessEnv,
  runnable: (path: string) => boolean,
  bundleRoot?: string,
): string {
  const candidates = [
    ...(bundleRoot ? [win32.join(bundleRoot, 'tools', 'powershell', 'pwsh.exe')] : []),
    ...(env.MYDSH_PWSH_EXECUTABLE ? [env.MYDSH_PWSH_EXECUTABLE] : []),
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...splitPathEntries(env, 'win32').map(entry => win32.join(entry, 'pwsh.exe')),
    win32.join(env.SystemRoot ?? 'C:\\Windows', ...WINDOWS_POWERSHELL_SUFFIX),
  ]
  for (const candidate of candidates) {
    if (runnable(candidate)) return candidate
  }
  return 'pwsh'
}

function resolveWindowsBash(
  env: NodeJS.ProcessEnv,
  runnable: (path: string) => boolean,
  bundleRoot?: string,
): string {
  const candidates = [
    ...(bundleRoot
      ? [
          win32.join(bundleRoot, 'tools', 'git', 'bin', 'bash.exe'),
          win32.join(bundleRoot, 'tools', 'git', 'usr', 'bin', 'bash.exe'),
        ]
      : []),
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
    ...splitPathEntries(env, 'win32').map(entry => win32.join(entry, 'bash.exe')),
  ]
  for (const candidate of candidates) {
    if (runnable(candidate)) return candidate
  }
  return 'bash'
}

function resolveNodeExecutable(options: {
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly runnable: (path: string) => boolean
  readonly electronExecPath?: string
}): { readonly executable: string; readonly env: Readonly<Record<string, string>> } {
  const binaryName = options.platform === 'win32' ? 'node.exe' : 'node'
  const pathJoin = options.platform === 'win32' ? win32.join : join
  for (const entry of splitPathEntries(options.env, options.platform)) {
    const candidate = pathJoin(entry, binaryName)
    if (options.runnable(candidate)) return { executable: candidate, env: {} }
  }
  const fallback = options.electronExecPath ?? process.execPath
  if (fallback) {
    // 宿主未安装系统 Node 时复用应用内置 Electron Node 能力，满足离线零外部依赖边界。
    return { executable: fallback, env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return { executable: 'node', env: {} }
}

/** 校验 Windows `.bat`/`.cmd` 路径不含 `cmd.exe` 命令注入元字符。 */
export function assertSafeWindowsBatchPath(scriptPath: string): void {
  if (scriptPath.includes('\0') || WINDOWS_BATCH_UNSAFE_CHARS.test(scriptPath)) {
    throw new Error('Windows 批处理脚本路径不能包含 &、|、<、>、^、%、!、双引号或换行等特殊字符')
  }
}

function resolveBatchScriptRunner(params: {
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly runnable: (path: string) => boolean
  readonly bundleRoot?: string
  readonly relativeScriptPath: string
  readonly absoluteScriptPath: string
}): StandaloneScriptRunner {
  if (params.platform === 'win32') {
    // 通过环境变量向 PowerShell `&` 传递路径，避免经 node-pty -> cmd.exe /c 拼接引发空格括号断词与命令注入。
    const executable = resolveWindowsPowerShell(params.env, params.runnable, params.bundleRoot)
    return {
      executable,
      args: ['-NoLogo', '-NoProfile', '-Command', '& $env:MYDSH_SCRIPT_FILE; exit $LASTEXITCODE'],
      env: { MYDSH_SCRIPT_FILE: params.absoluteScriptPath },
      displayExecutable: 'cmd',
      displayArgs: ['/c', params.relativeScriptPath],
    }
  }
  return {
    executable: 'cmd.exe',
    args: ['/d', '/c', params.absoluteScriptPath],
    env: {},
    displayExecutable: 'cmd',
    displayArgs: ['/c', params.relativeScriptPath],
  }
}

function resolveShellScriptRunner(params: {
  readonly extension: string
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly runnable: (path: string) => boolean
  readonly bundleRoot?: string
  readonly relativeScriptPath: string
  readonly absoluteScriptPath: string
}): StandaloneScriptRunner {
  if (params.extension === '.py') {
    const executable = params.platform === 'win32' ? 'python' : 'python3'
    return {
      executable,
      args: [params.absoluteScriptPath],
      env: {},
      displayExecutable: executable,
      displayArgs: [params.relativeScriptPath],
    }
  }
  if (params.extension === '.zsh') {
    return {
      executable: params.platform === 'win32' ? 'zsh' : '/bin/zsh',
      args: [params.absoluteScriptPath],
      env: {},
      displayExecutable: 'zsh',
      displayArgs: [params.relativeScriptPath],
    }
  }
  const isBash = params.extension === '.bash'
  let executable = isBash ? '/bin/bash' : '/bin/sh'
  if (params.platform === 'win32') {
    executable = resolveWindowsBash(params.env, params.runnable, params.bundleRoot)
  }
  return {
    executable,
    args: [params.absoluteScriptPath],
    env: {},
    displayExecutable: params.platform === 'win32' || isBash ? 'bash' : 'sh',
    displayArgs: [params.relativeScriptPath],
  }
}

/** 按扩展名与当前平台解析独立脚本文件的终端启动器与展示命令。 */
export function resolveStandaloneScriptRunner(options: {
  readonly relativeScriptPath: string
  readonly absoluteScriptPath: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly bundleRoot?: string
  readonly electronExecPath?: string
  readonly runnable?: (path: string) => boolean
}): StandaloneScriptRunner {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const runnable = options.runnable ?? fileRunnable
  const extension = extname(options.relativeScriptPath).toLowerCase()
  const { relativeScriptPath, absoluteScriptPath, bundleRoot, electronExecPath } = options

  if (extension === '.ps1') {
    const executable =
      platform === 'win32' ? resolveWindowsPowerShell(env, runnable, bundleRoot) : 'pwsh'
    const args =
      platform === 'win32'
        ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', absoluteScriptPath]
        : ['-NoLogo', '-NoProfile', '-File', absoluteScriptPath]
    return {
      executable,
      args,
      env: {},
      displayExecutable: (platform === 'win32'
        ? win32.basename(executable)
        : basename(executable)
      ).replace(/\.exe$/iu, ''),
      displayArgs: ['-File', relativeScriptPath],
    }
  }
  if (extension === '.bat' || extension === '.cmd') {
    return resolveBatchScriptRunner({
      platform,
      env,
      runnable,
      ...(bundleRoot === undefined ? {} : { bundleRoot }),
      relativeScriptPath,
      absoluteScriptPath,
    })
  }
  if (extension === '.mjs' || extension === '.js' || extension === '.cjs') {
    const nodeRunner = resolveNodeExecutable({
      platform,
      env,
      runnable,
      ...(electronExecPath === undefined ? {} : { electronExecPath }),
    })
    return {
      executable: nodeRunner.executable,
      args: [absoluteScriptPath],
      env: nodeRunner.env,
      displayExecutable: 'node',
      displayArgs: [relativeScriptPath],
    }
  }
  return resolveShellScriptRunner({
    extension,
    platform,
    env,
    runnable,
    ...(bundleRoot === undefined ? {} : { bundleRoot }),
    relativeScriptPath,
    absoluteScriptPath,
  })
}

function canonicalDirKey(directoryPath: string): string {
  return process.platform === 'win32' ? directoryPath.toLowerCase() : directoryPath
}

async function collectScriptFiles(options: {
  readonly projectRoot: string
  readonly scriptsRoot: string
  readonly currentDirectory: string
  readonly relativePrefix: string
  readonly depth: number
  readonly visitedDirectories: Set<string>
  readonly results: Array<{ readonly relativeInsideScripts: string; readonly realPath: string }>
}): Promise<void> {
  if (
    options.depth > MAX_SCRIPT_SCAN_DEPTH ||
    options.results.length >= DESKTOP_PROJECT_TASK_LIMITS.maxScriptFilesPerProject
  ) {
    return
  }
  let entries
  try {
    entries = await readdir(options.currentDirectory, { withFileTypes: true })
  } catch {
    return
  }
  const sorted = entries.toSorted((left, right) => left.name.localeCompare(right.name))
  /* oxlint-disable no-await-in-loop -- 按字典序串行校验真实路径并遵守单项目扫描上限。 */
  for (const entry of sorted) {
    if (options.results.length >= DESKTOP_PROJECT_TASK_LIMITS.maxScriptFilesPerProject) break
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const candidatePath = join(options.currentDirectory, entry.name)
    let resolvedPath: string
    let info
    try {
      resolvedPath = await realpath(candidatePath)
      if (!isPathInsideRoot(options.projectRoot, resolvedPath)) continue
      if (!isPathInsideRoot(options.scriptsRoot, resolvedPath)) continue
      info = await stat(resolvedPath)
    } catch {
      continue
    }
    const relativeInsideScripts =
      options.relativePrefix === '' ? entry.name : `${options.relativePrefix}/${entry.name}`
    if (info.isDirectory()) {
      const key = canonicalDirKey(resolvedPath)
      if (options.visitedDirectories.has(key)) continue
      options.visitedDirectories.add(key)
      await collectScriptFiles({
        ...options,
        currentDirectory: resolvedPath,
        relativePrefix: relativeInsideScripts,
        depth: options.depth + 1,
      })
      continue
    }
    if (!info.isFile()) continue
    if (!SUPPORTED_SCRIPT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
    options.results.push({ relativeInsideScripts, realPath: resolvedPath })
  }
  /* oxlint-enable no-await-in-loop */
}

/** 扫描项目内 `.mydsh/scripts/` 独立脚本文件，缺失目录时直接返回空数组且不创建目录。 */
export async function scanStandaloneProjectScripts(options: {
  readonly projectDirectory: string
  readonly projectId: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly bundleRoot?: string
}): Promise<ScannedStandaloneScript[]> {
  const root = await resolveRealProjectRoot(options.projectDirectory)
  const scriptsDir = await resolveSafeExistingPath(
    root,
    join(root, PROJECT_TASK_STORAGE_PATHS.scriptsDirectory),
  )
  if (scriptsDir === null) return []
  const dirInfo = await stat(scriptsDir).catch(() => null)
  if (dirInfo === null || !dirInfo.isDirectory()) return []

  const collected: Array<{ readonly relativeInsideScripts: string; readonly realPath: string }> = []
  await collectScriptFiles({
    projectRoot: root,
    scriptsRoot: scriptsDir,
    currentDirectory: scriptsDir,
    relativePrefix: '',
    depth: 1,
    visitedDirectories: new Set([canonicalDirKey(scriptsDir)]),
    results: collected,
  })
  return collected.map(item => {
    const relativeScriptPath = `${PROJECT_TASK_STORAGE_PATHS.scriptsDirectory}/${item.relativeInsideScripts}`
    const runner = resolveStandaloneScriptRunner({
      relativeScriptPath,
      absoluteScriptPath: item.realPath,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.bundleRoot === undefined ? {} : { bundleRoot: options.bundleRoot }),
    })
    return {
      realPath: item.realPath,
      relativeScriptPath,
      definition: {
        id: deterministicTaskId(`mydsh-script-file:${relativeScriptPath}`),
        projectId: options.projectId,
        name: item.relativeInsideScripts.slice(0, DESKTOP_PROJECT_TASK_LIMITS.maxNameLength),
        executable: runner.displayExecutable,
        args: runner.displayArgs,
        cwd: '',
        env: {},
        allowConcurrent: false,
        source: 'file',
        scriptPath: relativeScriptPath,
      },
    }
  })
}
