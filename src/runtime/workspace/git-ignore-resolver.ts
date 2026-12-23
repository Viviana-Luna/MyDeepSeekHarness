/**
 * 项目目录 Git 忽略状态查询器：运行在后台 Runtime 进程。
 * 对单层目录列表批量调用一次 `git check-ignore --stdin -z` 识别被 `.gitignore`、
 * `.git/info/exclude` 或全局排除规则忽略的文件与目录；拥有短生命周期 `git` 子进程与超时定时器，
 * 在退出、异常或超时时立即终止并安全降级为空集合，不阻断非 Git 目录的浏览。
 */
import { spawn } from 'node:child_process'

const GIT_CHECK_IGNORE_TIMEOUT_MS = 5_000
const MAX_CHECK_IGNORE_OUTPUT_BYTES = 2 * 1024 * 1024

/** 待检测 Git 忽略状态的目录条目最小字段。 */
export interface GitIgnoreCandidate {
  readonly relativePath: string
  readonly kind: 'directory' | 'file' | 'symlink'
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
  const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
  const input = Buffer.from(
    entries
      .map(entry => (entry.kind === 'directory' ? `${entry.relativePath}/` : entry.relativePath))
      .join('\0') + '\0',
    'utf8',
  )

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
      child = spawn(executable, ['-c', 'core.quotepath=false', 'check-ignore', '--stdin', '-z'], {
        cwd,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
          GIT_OPTIONAL_LOCKS: '0',
        },
      })
    } catch {
      resolve(new Set())
      return
    }

    const chunks: Buffer[] = []
    let outputBytes = 0
    const timer = setTimeout(() => {
      child.kill()
      finish(new Set())
    }, GIT_CHECK_IGNORE_TIMEOUT_MS)

    // 非 Git 仓库时 git 会以 128 立刻退出，此时向 stdin 写入可能触发 EPIPE，需吞掉该瞬态错误。
    child.stdin?.on('error', () => undefined)
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength
      if (outputBytes <= MAX_CHECK_IGNORE_OUTPUT_BYTES) {
        chunks.push(chunk)
      }
    })
    child.on('error', () => {
      finish(new Set())
    })
    child.on('close', code => {
      if (code !== 0 || outputBytes > MAX_CHECK_IGNORE_OUTPUT_BYTES) {
        finish(new Set())
        return
      }
      const stdout = Buffer.concat(chunks).toString('utf8')
      const ignored = new Set<string>()
      for (const raw of stdout.split('\0')) {
        if (raw === '') continue
        ignored.add(raw.endsWith('/') ? raw.slice(0, -1) : raw)
      }
      finish(ignored)
    })
    child.stdin?.end(input)
  })
}
