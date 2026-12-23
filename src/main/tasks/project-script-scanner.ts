/**
 * 项目 `.mydsh/scripts/` 独立脚本文件扫描与跨平台运行器解析模块：运行在 Electron 主进程。
 * 负责递归校验真实路径边界、识别常见脚本扩展名并生成受信任的终端启动器规格。
 */
import { lstatSync } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, win32 } from 'node:path'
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

const MAX_SCRIPT_SCAN_DEPTH = 2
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
  readonly displayExecutable: string
  readonly displayArgs: readonly string[]
}

function windowsRunnable(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() || info.isSymbolicLink()
  } catch {
    return false
  }
}

function resolveWindowsPowerShell(
  env: NodeJS.ProcessEnv,
  runnable: (path: string) => boolean,
): string {
  if (env.MYDSH_PWSH_EXECUTABLE && runnable(env.MYDSH_PWSH_EXECUTABLE)) {
    return env.MYDSH_PWSH_EXECUTABLE
  }
  const candidates = [
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...(env.PATH ?? '')
      .split(';')
      .map(entry => entry.trim().replace(/^"|"$/g, ''))
      .filter(entry => entry.length > 0)
      .map(entry => win32.join(entry, 'pwsh.exe')),
    win32.join(env.SystemRoot ?? 'C:\\Windows', ...WINDOWS_POWERSHELL_SUFFIX),
  ]
  for (const candidate of candidates) {
    if (runnable(candidate)) return candidate
  }
  return 'pwsh'
}

function resolveWindowsBash(env: NodeJS.ProcessEnv, runnable: (path: string) => boolean): string {
  const candidates = [
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
    ...(env.PATH ?? '')
      .split(';')
      .map(entry => entry.trim().replace(/^"|"$/g, ''))
      .filter(entry => entry.length > 0)
      .map(entry => win32.join(entry, 'bash.exe')),
  ]
  for (const candidate of candidates) {
    if (runnable(candidate)) return candidate
  }
  return 'bash'
}

/** 按扩展名与当前平台解析独立脚本文件的终端启动器与展示命令。 */
export function resolveStandaloneScriptRunner(options: {
  readonly relativeScriptPath: string
  readonly absoluteScriptPath: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly runnable?: (path: string) => boolean
}): StandaloneScriptRunner {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const runnable = options.runnable ?? windowsRunnable
  const extension = extname(options.relativeScriptPath).toLowerCase()
  const { relativeScriptPath, absoluteScriptPath } = options

  if (extension === '.ps1') {
    const executable = platform === 'win32' ? resolveWindowsPowerShell(env, runnable) : 'pwsh'
    const args =
      platform === 'win32'
        ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', absoluteScriptPath]
        : ['-NoLogo', '-NoProfile', '-File', absoluteScriptPath]
    return {
      executable,
      args,
      displayExecutable: basename(executable).replace(/\.exe$/iu, ''),
      displayArgs: ['-File', relativeScriptPath],
    }
  }
  if (extension === '.bat' || extension === '.cmd') {
    const executable = platform === 'win32' ? env.ComSpec || 'cmd.exe' : 'cmd.exe'
    return {
      executable,
      args: ['/d', '/c', absoluteScriptPath],
      displayExecutable: 'cmd',
      displayArgs: ['/c', relativeScriptPath],
    }
  }
  if (extension === '.mjs' || extension === '.js' || extension === '.cjs') {
    return {
      executable: 'node',
      args: [absoluteScriptPath],
      displayExecutable: 'node',
      displayArgs: [relativeScriptPath],
    }
  }
  if (extension === '.py') {
    const executable = platform === 'win32' ? 'python' : 'python3'
    return {
      executable,
      args: [absoluteScriptPath],
      displayExecutable: executable,
      displayArgs: [relativeScriptPath],
    }
  }
  if (extension === '.zsh') {
    const executable = platform === 'win32' ? 'zsh' : '/bin/zsh'
    return {
      executable,
      args: [absoluteScriptPath],
      displayExecutable: 'zsh',
      displayArgs: [relativeScriptPath],
    }
  }
  if (extension === '.bash') {
    const executable = platform === 'win32' ? resolveWindowsBash(env, runnable) : '/bin/bash'
    return {
      executable,
      args: [absoluteScriptPath],
      displayExecutable: 'bash',
      displayArgs: [relativeScriptPath],
    }
  }
  const executable = platform === 'win32' ? resolveWindowsBash(env, runnable) : '/bin/sh'
  return {
    executable,
    args: [absoluteScriptPath],
    displayExecutable: platform === 'win32' ? 'bash' : 'sh',
    displayArgs: [relativeScriptPath],
  }
}

async function collectScriptFiles(options: {
  readonly projectRoot: string
  readonly scriptsRoot: string
  readonly currentDirectory: string
  readonly relativePrefix: string
  readonly depth: number
  readonly results: Array<{ readonly relativeInsideScripts: string; readonly realPath: string }>
}): Promise<void> {
  if (
    options.depth > MAX_SCRIPT_SCAN_DEPTH ||
    options.results.length >= DESKTOP_PROJECT_TASK_LIMITS.maxScriptFilesPerProject
  ) {
    return
  }
  const entries = await readdir(options.currentDirectory, { withFileTypes: true })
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
    results: collected,
  })
  return collected.map(item => {
    const relativeScriptPath = `${PROJECT_TASK_STORAGE_PATHS.scriptsDirectory}/${item.relativeInsideScripts}`
    const runner = resolveStandaloneScriptRunner({
      relativeScriptPath,
      absoluteScriptPath: item.realPath,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.env === undefined ? {} : { env: options.env }),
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
