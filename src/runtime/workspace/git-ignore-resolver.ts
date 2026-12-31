/**
 * 项目目录 Git 忽略状态查询器：运行在后台 Runtime 进程。
 * 对单层目录列表批量调用一次 `git check-ignore --stdin -z` 识别被 `.gitignore`、
 * `.git/info/exclude` 或全局排除规则忽略的文件与目录；拥有短生命周期 `git` 子进程、
 * 并发限流与非 Git 仓库短时负缓存，在退出、超限或超时时立即终止并安全降级为空集合。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const GIT_CHECK_IGNORE_TIMEOUT_MS = 5_000
const MAX_CHECK_IGNORE_OUTPUT_BYTES = 2 * 1024 * 1024
const NON_GIT_CACHE_TTL_MS = 10_000
const MAX_CONCURRENT_CHECKS = 4

const nonGitRoots = new Map<string, number>()
let activeChecks = 0
const waitQueue: Array<() => void> = []

/** 待检测 Git 忽略状态的目录条目最小字段。 */
export interface GitIgnoreCandidate {
  readonly relativePath: string
  readonly kind: 'directory' | 'file' | 'symlink'
}

function hasAncestorGitMarker(cwd: string): boolean {
  let current = cwd
  while (true) {
    if (existsSync(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function isRecentlyNonGit(cwd: string): boolean {
  const expiresAt = nonGitRoots.get(cwd)
  if (expiresAt === undefined) return false
  if (Date.now() < expiresAt) return true
  nonGitRoots.delete(cwd)
  return false
}

function withConcurrencyLimit<T>(work: () => Promise<T>): Promise<T> {
  if (activeChecks < MAX_CONCURRENT_CHECKS) {
    activeChecks += 1
    return work().finally(releaseSlot)
  }
  return new Promise<T>((resolve, reject) => {
    waitQueue.push(() => {
      activeChecks += 1
      work().finally(releaseSlot).then(resolve, reject)
    })
  })
}

function releaseSlot(): void {
  activeChecks = Math.max(0, activeChecks - 1)
  const next = waitQueue.shift()
  next?.()
}

function terminateChildProcess(child: ReturnType<typeof spawn>): void {
  child.stdin?.destroy()
  child.stdout?.destroy()
  try {
    child.kill()
  } catch {
    /* 子进程已退出时忽略终止异常。 */
  }
  if (process.platform !== 'win32') {
    const forceKill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* 子进程已退出时忽略强制终止异常。 */
        }
      }
    }, 300)
    forceKill.unref?.()
  }
}

function buildCheckIgnoreInput(entries: readonly GitIgnoreCandidate[]): {
  readonly input: Buffer
  readonly normalizedToOriginal: Map<string, string>
} {
  // 统一加 `./` 前缀规避 Git 把 `:` 开头的文件名当 pathspec 魔术前缀解析并导致整批退出码 128。
  const normalizedToOriginal = new Map<string, string>()
  const stdinEntries: string[] = []
  for (const entry of entries) {
    const slashPath = entry.relativePath.replaceAll('\\', '/').replace(/^\.\//u, '')
    const canonical = slashPath.normalize('NFC')
    normalizedToOriginal.set(canonical, entry.relativePath)
    stdinEntries.push(entry.kind === 'directory' ? `./${slashPath}/` : `./${slashPath}`)
  }
  return {
    input: Buffer.from(`${stdinEntries.join('\0')}\0`, 'utf8'),
    normalizedToOriginal,
  }
}

function parseCheckIgnoreOutput(
  chunks: readonly Buffer[],
  normalizedToOriginal: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const stdout = Buffer.concat(chunks).toString('utf8')
  const ignored = new Set<string>()
  for (const raw of stdout.split('\0')) {
    if (raw === '') continue
    const cleaned = raw.replace(/^\.\//u, '').replace(/\/$/u, '').normalize('NFC')
    ignored.add(normalizedToOriginal.get(cleaned) ?? cleaned)
  }
  return ignored
}

function runGitCheckIgnore(
  cwd: string,
  entries: readonly GitIgnoreCandidate[],
): Promise<ReadonlySet<string>> {
  const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
  const { input, normalizedToOriginal } = buildCheckIgnoreInput(entries)

  return new Promise(resolve => {
    let settled = false
    const finish = (result: ReadonlySet<string>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        executable,
        [
          '-c',
          'core.quotepath=false',
          '-c',
          'core.precomposeunicode=false',
          'check-ignore',
          '--stdin',
          '-z',
        ],
        {
          cwd,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            LC_ALL: 'C',
            GIT_OPTIONAL_LOCKS: '0',
          },
        },
      )
    } catch {
      resolve(new Set())
      return
    }

    const chunks: Buffer[] = []
    let outputBytes = 0
    const timer = setTimeout(() => {
      terminateChildProcess(child)
      finish(new Set())
    }, GIT_CHECK_IGNORE_TIMEOUT_MS)
    timer.unref?.()

    // 非 Git 仓库时 git 会以 128 立刻退出，此时向 stdin 写入可能触发 EPIPE，需吞掉该瞬态错误。
    child.stdin?.on('error', () => undefined)
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength
      if (outputBytes > MAX_CHECK_IGNORE_OUTPUT_BYTES) {
        terminateChildProcess(child)
        finish(new Set())
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => {
      finish(new Set())
    })
    child.on('close', code => {
      if (code !== 0 || outputBytes > MAX_CHECK_IGNORE_OUTPUT_BYTES) {
        if (code === 128 && !hasAncestorGitMarker(cwd)) {
          nonGitRoots.set(cwd, Date.now() + NON_GIT_CACHE_TTL_MS)
        }
        finish(new Set())
        return
      }
      finish(parseCheckIgnoreOutput(chunks, normalizedToOriginal))
    })
    child.stdin?.end(input)
  })
}

/**
 * 批量判断给定项目内条目哪些被 Git 忽略。
 * - 非 Git 仓库、缺少 `git` 可执行文件或查询超时时静默返回空集合；
 * - 已被 Git 跟踪（加入索引）的文件不会被误标为忽略。
 */
export function resolveGitIgnoredPaths(
  cwd: string,
  entries: readonly GitIgnoreCandidate[],
): Promise<ReadonlySet<string>> {
  if (entries.length === 0) return Promise.resolve(new Set())
  if (!hasAncestorGitMarker(cwd)) {
    nonGitRoots.set(cwd, Date.now() + NON_GIT_CACHE_TTL_MS)
    return Promise.resolve(new Set())
  }
  if (isRecentlyNonGit(cwd)) return Promise.resolve(new Set())
  return withConcurrencyLimit(() => runGitCheckIgnore(cwd, entries))
}
