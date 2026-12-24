/**
 * Git Worktree 后台领域服务：运行在内置 Runtime 进程。
 * 负责列出主仓库与全部 Worktree 实时状态、按 `~/.mydsh/worktrees/<项目>/<分支>` 规则创建 Worktree、
 * 保护未提交改动的安全移除、清理失效引用（prune），以及为系统文件管理器核验合法 Worktree 目录。
 */
/* oxlint-disable no-await-in-loop -- Git Worktree 状态采集与写操作按序串行，避免并发锁冲突与竞态。 */
import { execFile } from 'node:child_process'
import { realpath as fsRealpath } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  parseGitWorktreePorcelain,
  slugifyWorktreeSegment,
  validateGitBranchName,
  type GitWorktreeCreateRequest,
  type GitWorktreeEntry,
  type GitWorktreeListResult,
  type GitWorktreePruneResult,
  type ParsedGitWorktreePorcelainEntry,
} from '../../shared/git-worktree.ts'

const execFileAsync = promisify(execFile)
const realpath = promisify(fsRealpath.native)
const GIT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

function normalizePathKey(rawPath: string): string {
  const resolved = resolve(rawPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function tryRealpath(rawPath: string): Promise<string> {
  try {
    return await realpath(rawPath)
  } catch {
    return resolve(rawPath)
  }
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  }
  for (const key of [
    'GIT_INDEX_FILE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
  ]) {
    delete env[key]
  }
  return env
}

function formatGitError(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr
    if (typeof stderr === 'string' && stderr.trim() !== '') {
      return stderr.trim().split(/\r?\n/u)[0] ?? fallback
    }
  }
  return error instanceof Error && error.message.trim() !== '' ? error.message : fallback
}

/** 构造 Git Worktree 后台服务的可选参数。 */
export interface GitWorktreeServiceOptions {
  readonly worktreesRoot?: string | undefined
}

/** 列出 Worktree 时的附加展示与归属选项。 */
export interface GitWorktreeListOptions {
  readonly projectName?: string | undefined
  readonly attachedPathKeys?: ReadonlySet<string> | undefined
}

/** 封装基于本机 Git 的 Worktree 查询、创建、安全移除与清理能力。 */
export class GitWorktreeService {
  readonly worktreesRoot: string
  private readonly abort = new AbortController()

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.worktreesRoot =
      options.worktreesRoot ??
      join(process.env.MYDSH_HOME ?? join(homedir(), '.mydsh'), 'worktrees')
  }

  /** 释放正在进行中的 Git 子进程。 */
  dispose(): void {
    this.abort.abort()
  }

  private async runGit(
    cwd: string,
    args: readonly string[],
  ): Promise<{ stdout: string; stderr: string }> {
    const result = await execFileAsync(process.env.MYDSH_GIT_EXECUTABLE ?? 'git', [...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      signal: this.abort.signal,
      env: sanitizedGitEnv(),
    })
    return { stdout: result.stdout, stderr: result.stderr }
  }

  private async resolveRepoTopLevel(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await this.runGit(cwd, ['rev-parse', '--show-toplevel'])
      const trimmed = stdout.trim()
      return trimmed === '' ? null : await tryRealpath(trimmed)
    } catch {
      return null
    }
  }

  private async readPorcelainEntries(repoRoot: string): Promise<ParsedGitWorktreePorcelainEntry[]> {
    const { stdout } = await this.runGit(repoRoot, ['worktree', 'list', '--porcelain'])
    return parseGitWorktreePorcelain(stdout).filter(entry => !entry.bare)
  }

  private async readBranches(repoRoot: string): Promise<{
    readonly currentBranch: string | null
    readonly branches: readonly string[]
  }> {
    const [headResult, refsResult] = await Promise.all([
      this.runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ({ stdout: '' })),
      this.runGit(repoRoot, [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname:short)',
        'refs/heads',
        'refs/remotes',
      ]).catch(() => ({ stdout: '' })),
    ])
    const currentRaw = headResult.stdout.trim()
    const currentBranch = currentRaw === '' || currentRaw === 'HEAD' ? null : currentRaw
    const seen = new Set<string>()
    const branches: string[] = []
    for (const raw of refsResult.stdout.split(/\r?\n/u)) {
      const name = raw.trim()
      if (name === '' || name.endsWith('/HEAD') || seen.has(name)) continue
      seen.add(name)
      branches.push(name)
    }
    return { currentBranch, branches }
  }

  private async readDirtyCount(worktreePath: string, prunable: boolean): Promise<number> {
    if (prunable) return 0
    try {
      const info = await stat(worktreePath)
      if (!info.isDirectory()) return 0
      const { stdout } = await this.runGit(worktreePath, ['status', '--porcelain=v1'])
      return stdout
        .split(/\r?\n/u)
        .map(line => line.trimEnd())
        .filter(Boolean).length
    } catch {
      return 0
    }
  }

  private resolveDefaultBaseDir(mainRoot: string, projectName?: string): string {
    const projectSlug = slugifyWorktreeSegment(projectName?.trim() || basename(mainRoot), 'project')
    return join(this.worktreesRoot, projectSlug)
  }

  /** 计算指定项目与分支对应的默认 Worktree 路径。 */
  async suggestPath(repoCwd: string, branch: string, projectName?: string): Promise<string> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    const entries = repoRoot === null ? [] : await this.readPorcelainEntries(repoRoot)
    const mainRoot = entries[0]?.path ?? repoRoot ?? repoCwd
    const baseDir = this.resolveDefaultBaseDir(mainRoot, projectName)
    const branchSlug = slugifyWorktreeSegment(branch || 'feature', 'worktree')
    return join(baseDir, branchSlug)
  }

  /** 列出当前仓库的主目录与全部 Worktree 实时状态。 */
  async list(
    repoCwd: string,
    options: GitWorktreeListOptions = {},
  ): Promise<GitWorktreeListResult> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    if (repoRoot === null) {
      return {
        available: false,
        message: '当前目录不是 Git 仓库。',
        repoRoot: null,
        currentBranch: null,
        defaultBaseDir: this.resolveDefaultBaseDir(repoCwd, options.projectName),
        branches: [],
        worktrees: [],
      }
    }
    const [rawEntries, branchInfo] = await Promise.all([
      this.readPorcelainEntries(repoRoot),
      this.readBranches(repoRoot),
    ])
    const mainRoot = rawEntries[0] ? await tryRealpath(rawEntries[0].path) : repoRoot
    const defaultBaseDir = this.resolveDefaultBaseDir(mainRoot, options.projectName)
    const attached = options.attachedPathKeys ?? new Set<string>()
    const worktrees: GitWorktreeEntry[] = []
    for (let index = 0; index < rawEntries.length; index += 1) {
      const raw = rawEntries[index]!
      const resolvedPath = await tryRealpath(raw.path)
      const dirtyCount = await this.readDirtyCount(resolvedPath, raw.prunable)
      const pathKey = normalizePathKey(resolvedPath)
      worktrees.push({
        path: resolvedPath,
        branch: raw.branch,
        head: raw.head.slice(0, 8),
        isMain: index === 0,
        dirty: dirtyCount > 0,
        dirtyCount,
        locked: raw.locked,
        ...(raw.lockReason ? { lockReason: raw.lockReason } : {}),
        prunable: raw.prunable,
        ...(raw.pruneReason ? { pruneReason: raw.pruneReason } : {}),
        attachedToProject: attached.has(pathKey),
      })
    }
    return {
      available: true,
      repoRoot: mainRoot,
      currentBranch: branchInfo.currentBranch,
      defaultBaseDir,
      branches: branchInfo.branches,
      worktrees,
    }
  }

  private async resolveCanonicalTargetPath(targetPath: string): Promise<string> {
    const resolvedTarget = resolve(targetPath)
    const missingTail: string[] = []
    let cursor = resolvedTarget
    while (true) {
      try {
        const real = await realpath(cursor)
        return missingTail.length === 0 ? real : join(real, ...missingTail.toReversed())
      } catch {
        const parent = dirname(cursor)
        if (parent === cursor) return resolvedTarget
        missingTail.push(basename(cursor))
        cursor = parent
      }
    }
  }

  private async validateTargetPath(targetPath: string, mainRoot: string): Promise<string> {
    if (!isAbsolute(targetPath)) throw new Error('Worktree 路径必须是绝对路径')
    const resolvedTarget = await this.resolveCanonicalTargetPath(targetPath)
    const targetKey = normalizePathKey(resolvedTarget)
    const gitMetaKey = normalizePathKey(join(mainRoot, '.git'))
    const segments = resolvedTarget.split(/[\\/]/u).map(segment => segment.toLowerCase())
    if (targetKey === normalizePathKey(mainRoot)) {
      throw new Error('Worktree 路径不能与主仓库根目录相同')
    }
    if (
      segments.includes('.git') ||
      targetKey === gitMetaKey ||
      targetKey.startsWith(`${gitMetaKey}${process.platform === 'win32' ? '\\' : '/'}`)
    ) {
      throw new Error('Worktree 路径不能位于 .git 元数据目录内部')
    }
    const existing = await stat(resolvedTarget).catch(() => null)
    if (existing !== null) {
      if (!existing.isDirectory()) throw new Error('目标路径已被同名文件占用')
      const children = await readdir(resolvedTarget)
      if (children.length > 0) throw new Error('目标目录已存在且非空，请更换其他路径')
    }
    return resolvedTarget
  }

  /** 在当前仓库下创建新 Worktree（支持新建分支、已有分支或 PR 引用）。 */
  async create(
    repoCwd: string,
    request: GitWorktreeCreateRequest,
    projectName?: string,
  ): Promise<GitWorktreeEntry> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    if (repoRoot === null) throw new Error('当前目录不是 Git 仓库，无法创建 Worktree')
    const existing = await this.readPorcelainEntries(repoRoot)
    const mainRoot = existing[0] ? await tryRealpath(existing[0].path) : repoRoot
    const branch = validateGitBranchName(request.branch)
    const rawTarget =
      request.customPath !== undefined
        ? request.customPath
        : await this.suggestPath(mainRoot, branch, projectName)
    const targetPath = await this.validateTargetPath(rawTarget, mainRoot)
    await mkdir(dirname(targetPath), { recursive: true })
    await this.executeWorktreeAdd({ mainRoot, targetPath, request, branch, existing })
    const canonicalTarget = await tryRealpath(targetPath)
    const refreshed = await this.list(mainRoot, { projectName })
    const created = refreshed.worktrees.find(
      item => normalizePathKey(item.path) === normalizePathKey(canonicalTarget),
    )
    if (created === undefined) throw new Error('Worktree 已创建，但未能读取新目录状态')
    return created
  }

  private async executeWorktreeAdd(input: {
    readonly mainRoot: string
    readonly targetPath: string
    readonly request: GitWorktreeCreateRequest
    readonly branch: string
    readonly existing: readonly ParsedGitWorktreePorcelainEntry[]
  }): Promise<void> {
    const { mainRoot, targetPath, request, branch, existing } = input
    const alreadyCheckedOut = existing.find(item => item.branch === branch)
    if (alreadyCheckedOut !== undefined) {
      throw new Error(`分支「${branch}」已在 Worktree（${alreadyCheckedOut.path}）中检出`)
    }
    try {
      if (request.mode === 'new-branch') {
        const args = ['worktree', 'add', '-b', branch, '--', targetPath]
        if (request.baseRef !== undefined)
          args.push(validateGitBranchName(request.baseRef, '基准分支'))
        await this.runGit(mainRoot, args)
        return
      }
      if (request.mode === 'existing-branch') {
        await this.runGit(mainRoot, ['worktree', 'add', '--', targetPath, branch])
        return
      }
      const remote = request.remote ? validateGitBranchName(request.remote, '远端名称') : 'origin'
      const prNumber = request.prNumber
      if (prNumber === undefined || !Number.isInteger(prNumber) || prNumber <= 0) {
        throw new Error('拉取 PR 到 Worktree 时必须提供有效的 PR 编号')
      }
      await this.runGit(mainRoot, [
        'fetch',
        remote,
        `+refs/pull/${String(prNumber)}/head:refs/heads/${branch}`,
      ])
      await this.runGit(mainRoot, ['worktree', 'add', '--', targetPath, branch])
    } catch (error) {
      throw new Error(`创建 Worktree 失败：${formatGitError(error, 'Git 命令执行出错')}`, {
        cause: error,
      })
    }
  }

  /** 校验某路径是否属于当前仓库的受管 Worktree（含主仓库），返回真实规范路径。 */
  async resolveVerifiedWorktreePath(
    repoCwd: string,
    worktreePath: string,
  ): Promise<{
    readonly path: string
    readonly isMain: boolean
    readonly prunable: boolean
  }> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    if (repoRoot === null) throw new Error('当前目录不是 Git 仓库')
    const entries = await this.readPorcelainEntries(repoRoot)
    const wantedKey = normalizePathKey(await tryRealpath(worktreePath))
    const rawWantedKey = normalizePathKey(worktreePath)
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!
      const resolvedEntry = await tryRealpath(entry.path)
      const entryKey = normalizePathKey(resolvedEntry)
      if (entryKey === wantedKey || normalizePathKey(entry.path) === rawWantedKey) {
        return { path: resolvedEntry, isMain: index === 0, prunable: entry.prunable }
      }
    }
    throw new Error('目标路径不属于当前仓库的 Git Worktree')
  }

  /** 安全移除指定非主 Worktree；默认在存在未提交改动时拦截并要求二次确认。 */
  async remove(
    repoCwd: string,
    worktreePath: string,
    force = false,
  ): Promise<{
    readonly removed: boolean
    readonly requiresForce?: boolean | undefined
    readonly dirtyCount?: number | undefined
    readonly message?: string | undefined
    readonly resolvedPath: string
  }> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    if (repoRoot === null) throw new Error('当前目录不是 Git 仓库')
    const verified = await this.resolveVerifiedWorktreePath(repoRoot, worktreePath)
    if (verified.isMain) throw new Error('不能移除主仓库工作区，请直接管理项目或移除子 Worktree')
    const dirtyCount = await this.readDirtyCount(verified.path, verified.prunable)
    if (dirtyCount > 0 && !force) {
      return {
        removed: false,
        requiresForce: true,
        dirtyCount,
        message: `该 Worktree 存在 ${String(dirtyCount)} 项未提交更改，请先提交或确认强制移除。`,
        resolvedPath: verified.path,
      }
    }
    try {
      const args = force
        ? ['worktree', 'remove', '--force', '--', verified.path]
        : ['worktree', 'remove', '--', verified.path]
      await this.runGit(repoRoot, args)
      return { removed: true, resolvedPath: verified.path }
    } catch (error) {
      throw new Error(`移除 Worktree 失败：${formatGitError(error, 'Git 命令执行出错')}`, {
        cause: error,
      })
    }
  }

  /** 清理已被外部手动删除目录的失效 Worktree 管理记录。 */
  async prune(repoCwd: string): Promise<GitWorktreePruneResult> {
    const repoRoot = await this.resolveRepoTopLevel(repoCwd)
    if (repoRoot === null) throw new Error('当前目录不是 Git 仓库')
    try {
      const { stdout, stderr } = await this.runGit(repoRoot, ['worktree', 'prune', '-v'])
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n')
      const lines = combined
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean)
      return { prunedCount: lines.length, output: combined }
    } catch (error) {
      throw new Error(`清理失效 Worktree 失败：${formatGitError(error, 'Git 命令执行出错')}`, {
        cause: error,
      })
    }
  }
}
