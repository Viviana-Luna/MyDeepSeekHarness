/**
 * 二级 CLI 临时工作区与平台启动垫片管理：在系统临时目录建立 `0700` 隔离根目录、
 * 写入平台对应的 `mydsh` 可执行入口并前置到当前进程 `PATH`。
 * 运行在后台 Runtime；拥有临时目录、`PATH` 变更与进程退出钩子，在 `dispose()` 或进程退出时双重回收。
 */
import { rmSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

/** 已就绪的 CLI 运行期工作区路径与资源释放句柄。 */
export interface CliWorkspaceHandle {
  readonly rootDir: string
  readonly binDir: string
  readonly capturesDir: string
  readonly cliBinaryPath: string
  readonly ipcEndpoint: string
  dispose(): Promise<void>
}

function quotePosixLiteral(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function buildPosixShim(nodeExecutable: string, cliEntryPath: string): string {
  const node = quotePosixLiteral(nodeExecutable)
  const entry = quotePosixLiteral(cliEntryPath)
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${node} ${entry} "$@"\n`
}

function buildWindowsCmdShim(nodeExecutable: string, cliEntryPath: string): string {
  const escapedNode = nodeExecutable.replaceAll('%', '%%').replaceAll('"', '""')
  const escapedEntry = cliEntryPath.replaceAll('%', '%%').replaceAll('"', '""')
  return `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${escapedNode}" "${escapedEntry}" %*\r\nexit /b %ERRORLEVEL%\r\n`
}

function buildWindowsPs1Shim(nodeExecutable: string, cliEntryPath: string): string {
  const node = quotePowerShellLiteral(nodeExecutable)
  const entry = quotePowerShellLiteral(cliEntryPath)
  // 带 UTF-8 BOM 确保 Windows PowerShell 5.1 正确读取含中文的路径；
  // 显式判断 ExpectingInput 以向子进程转发管道标准输入，并在 finally 中恢复环境变量。
  return [
    `\uFEFF$__mydshPrevRunAsNode = $env:ELECTRON_RUN_AS_NODE`,
    `$env:ELECTRON_RUN_AS_NODE = '1'`,
    `$__mydshExit = 0`,
    `try {`,
    `  if ($MyInvocation.ExpectingInput) {`,
    `    $input | & ${node} ${entry} @args`,
    `  } else {`,
    `    & ${node} ${entry} @args`,
    `  }`,
    `  $__mydshExit = $LASTEXITCODE`,
    `} finally {`,
    `  if ($null -eq $__mydshPrevRunAsNode) {`,
    `    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue`,
    `  } else {`,
    `    $env:ELECTRON_RUN_AS_NODE = $__mydshPrevRunAsNode`,
    `  }`,
    `}`,
    `exit $__mydshExit`,
    '',
  ].join('\r\n')
}

function resolvePathEnvKey(): string {
  if (process.platform !== 'win32') return 'PATH'
  return Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'Path'
}

function installProcessPathEntry(binDir: string): () => void {
  const envKey = resolvePathEnvKey()
  const existing = (process.env[envKey] ?? '').split(delimiter).filter(Boolean)
  if (!existing.includes(binDir)) {
    process.env[envKey] = [binDir, ...existing].join(delimiter)
  }
  return () => {
    const current = (process.env[envKey] ?? '').split(delimiter).filter(Boolean)
    process.env[envKey] = current.filter(item => item !== binDir).join(delimiter)
  }
}

async function writePlatformShims(input: {
  readonly binDir: string
  readonly nodeExecutable: string
  readonly cliEntryPath: string
}): Promise<string> {
  if (process.platform === 'win32') {
    // PowerShell 优先解析 .ps1 并用 @args 原样传递参数，避开 cmd.exe 的特殊字符转义风险；
    // 同时保留 .cmd 垫片兼容 cmd 或直接可执行文件查找。
    const cmdPath = join(input.binDir, 'mydsh.cmd')
    const ps1Path = join(input.binDir, 'mydsh.ps1')
    await writeFile(cmdPath, buildWindowsCmdShim(input.nodeExecutable, input.cliEntryPath), 'utf8')
    await writeFile(ps1Path, buildWindowsPs1Shim(input.nodeExecutable, input.cliEntryPath), 'utf8')
    return cmdPath
  }
  const posixPath = join(input.binDir, 'mydsh')
  await writeFile(posixPath, buildPosixShim(input.nodeExecutable, input.cliEntryPath), {
    mode: 0o755,
  })
  await chmod(posixPath, 0o755)
  return posixPath
}

function buildIpcEndpoint(rootDir: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\mydsh-cli-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  }
  return join(rootDir, 's.sock')
}

/**
 * 创建隔离的 CLI 临时运行目录、生成平台对应的 `mydsh` 启动垫片并将 `binDir` 加入进程 `PATH`。
 * 调用方必须在停用时调用返回句柄的 `dispose()` 恢复环境变量并清理磁盘文件。
 */
export async function createCliWorkspace(options: {
  readonly nodeExecutable: string
  readonly cliEntryPath: string
}): Promise<CliWorkspaceHandle> {
  // macOS 上 Unix Domain Socket 路径上限为 104 字节，因此使用紧凑临时前缀与短文件名。
  const rootDir = await mkdtemp(join(tmpdir(), 'mydsh-c-'))
  await chmod(rootDir, 0o700).catch(() => undefined)
  const binDir = join(rootDir, 'bin')
  const capturesDir = join(rootDir, 'captures')
  await mkdir(binDir, { mode: 0o700 })
  await mkdir(capturesDir, { mode: 0o700 })

  const cliBinaryPath = await writePlatformShims({
    binDir,
    nodeExecutable: options.nodeExecutable,
    cliEntryPath: options.cliEntryPath,
  })
  const ipcEndpoint = buildIpcEndpoint(rootDir)
  const restorePath = installProcessPathEntry(binDir)

  let isDisposed = false
  const handleProcessExit = (): void => {
    if (isDisposed) return
    isDisposed = true
    try {
      rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // 同步退出兜底清理失败不再抛错，避免覆盖宿主正常退出码。
    }
  }
  process.prependListener('exit', handleProcessExit)

  return {
    rootDir,
    binDir,
    capturesDir,
    cliBinaryPath,
    ipcEndpoint,
    async dispose() {
      restorePath()
      process.off('exit', handleProcessExit)
      if (isDisposed) return
      isDisposed = true
      await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
        () => undefined,
      )
    },
  }
}
