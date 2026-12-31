/**
 * 项目 Git 命令执行与读写业务操作模块：运行在后台 Runtime 进程。
 * 实现仓库摘要、工作区/暂存区/提交 Diff、提交图、暂存、安全锁保护的取消暂存与创建提交；
 * 所有短生命周期 Git 子进程、临时索引目录与 `.lock` 文件均在 `finally` 中释放。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { copyFile, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { isRecord, type UnknownRecord } from '../../shared/validation.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import type { ProjectCommitResult, ProjectGitDiff } from './contracts.ts'
import {
  resolveBoundedProjectPath,
  validateGitCommitHash,
  validateGitCommitMessage,
  validateGitPathSelection,
  validateProjectRelativePath,
  validateSha256Revision,
  type ProjectRecord,
} from './project-access.ts'
import { ProjectFileContentError, readProjectFile } from './project-files.ts'
import {
  buildUntrackedTextPatch,
  formatGitMutationError,
  GIT_COMMIT_PRETTY_FORMAT,
  isBinaryPatchOutput,
  parseCommitChangedFiles,
  parseCommitLogRecords,
  parseNumstatRecords,
  scopeStatusToProjectPrefix,
  truncateDiffPatch,
  type GitCommitDetail,
  type GitCommitFileDiff,
  type GitGraphCommit,
  type GitProjectSummary,
} from './project-git-parsers.ts'

const execFileAsync = promisify(execFile)
const realpathNative = promisify(fsRealpath.native)
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024
const GIT_COMMAND_TIMEOUT_MS = 15_000
const DEFAULT_ACCEPTED_CODES = [0] as const

interface ProjectGitCommandOptions {
  readonly cwd: string
  readonly args: readonly string[]
  readonly acceptedExitCodes?: readonly number[]
  readonly indexFile?: string | undefined
}

async function runProjectGit(options: ProjectGitCommandOptions): Promise<string> {
  const { cwd, args, acceptedExitCodes = DEFAULT_ACCEPTED_CODES, indexFile } = options
  const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
  try {
    const result = await execFileAsync(executable, [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      timeout: GIT_COMMAND_TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...process.env,
        ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
        GIT_EDITOR: 'true',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    })
    return result.stdout
  } catch (error) {
    if (
      isRecord(error) &&
      typeof error.code === 'number' &&
      acceptedExitCodes.includes(error.code)
    ) {
      return typeof error.stdout === 'string' ? error.stdout : ''
    }
    throw error
  }
}

function readPorcelainStatus(cwd: string, indexFile?: string): Promise<string> {
  return runProjectGit({
    cwd,
    args: ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z', '--', '.'],
    indexFile,
  })
}

function computeStatusRevision(projectId: string, rawStatusOutput: string): string {
  return `sha256:${createHash('sha256').update(projectId).update(rawStatusOutput).digest('hex')}`
}

/** 读取项目工作区的 Git 分支状态、变更清单与增删行统计；非 Git 目录返回降级对象。 */
export async function readProjectGitSummary(project: ProjectRecord): Promise<GitProjectSummary> {
  try {
    const [statusOutput, workingOutput, stagedOutput, prefixOutput] = await Promise.all([
      readPorcelainStatus(project.realCwd),
      runProjectGit({
        cwd: project.realCwd,
        args: ['diff', '--relative', '--no-ext-diff', '--numstat', '-z', '--', '.'],
      }),
      runProjectGit({
        cwd: project.realCwd,
        args: ['diff', '--relative', '--cached', '--no-ext-diff', '--numstat', '-z', '--', '.'],
      }),
      runProjectGit({ cwd: project.realCwd, args: ['rev-parse', '--show-prefix'] }),
    ])

    const status = scopeStatusToProjectPrefix(statusOutput, prefixOutput)
    const workingStats = parseNumstatRecords(workingOutput)
    const stagedStats = parseNumstatRecords(stagedOutput)
    for (const file of status.files) {
      const working = workingStats.get(file.relativePath)
      const staged = stagedStats.get(file.relativePath)
      file.workingAdditions = working?.additions ?? 0
      file.workingDeletions = working?.deletions ?? 0
      file.workingBinary = working?.binary ?? false
      file.stagedAdditions = staged?.additions ?? 0
      file.stagedDeletions = staged?.deletions ?? 0
      file.stagedBinary = staged?.binary ?? false
      file.additions = file.workingAdditions + file.stagedAdditions
      file.deletions = file.workingDeletions + file.stagedDeletions
      file.binary = file.workingBinary || file.stagedBinary
    }

    return {
      available: true,
      branch: status.branch,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      files: status.files,
      statusRevision: computeStatusRevision(project.id, statusOutput),
      additions: status.files.reduce((sum, file) => sum + file.additions, 0),
      deletions: status.files.reduce((sum, file) => sum + file.deletions, 0),
    }
  } catch {
    return {
      available: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
      additions: 0,
      deletions: 0,
      message: '当前项目不是可读取的 Git 工作区',
    }
  }
}

function parseDiffMode(value: unknown): 'working' | 'staged' {
  if (value === undefined || value === 'working') return 'working'
  if (value === 'staged') return 'staged'
  throw new Error('不支持的 Git Diff 模式')
}

async function resolveUntrackedWorkingDiff(
  project: ProjectRecord,
  relativePath: string,
): Promise<ProjectGitDiff | string> {
  const summary = await readProjectGitSummary(project)
  const targetEntry = summary.files.find(file => file.relativePath === relativePath)
  if (targetEntry?.workingTreeStatus !== '?') return ''

  let fileData
  try {
    fileData = await readProjectFile(project, relativePath)
  } catch (error) {
    if (!(error instanceof ProjectFileContentError)) throw error
    const isTooLarge = error.reason === 'too-large'
    return {
      relativePath,
      mode: 'working',
      patch: '',
      truncated: false,
      presentation: isTooLarge ? 'unavailable' : 'binary',
      message: isTooLarge
        ? '未跟踪文件超过 2 MiB，桌面端不生成内存中的文本 Diff。'
        : '这是二进制或非 UTF-8 文件，桌面端不生成文本 Diff。',
    }
  }
  if (fileData.kind === 'image') {
    return {
      relativePath,
      mode: 'working',
      patch: '',
      truncated: false,
      presentation: 'binary',
      message: '这是图片文件，桌面端不生成文本 Diff。',
    }
  }
  return buildUntrackedTextPatch(relativePath, fileData.content)
}

/** 读取指定项目文件的工作区或暂存区 Diff，并对二进制、图片及未跟踪大文件返回友好降级。 */
export async function readProjectGitDiff(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<ProjectGitDiff> {
  const target = await resolveBoundedProjectPath(project, payload.relativePath)
  const mode = parseDiffMode(payload.mode)
  const args = [
    '--literal-pathspecs',
    'diff',
    '--relative',
    '--no-ext-diff',
    '--no-color',
    '--unified=8',
    ...(mode === 'staged' ? ['--cached'] : []),
    '--',
    target.relativePath,
  ]
  let rawPatch = await runProjectGit({ cwd: project.realCwd, args })
  if (isBinaryPatchOutput(rawPatch)) {
    return {
      relativePath: target.relativePath,
      mode,
      patch: '',
      truncated: false,
      presentation: 'binary',
      message: '这是二进制文件，桌面端不生成文本 Diff。',
    }
  }
  if (rawPatch === '' && mode === 'working') {
    const untracked = await resolveUntrackedWorkingDiff(project, target.relativePath)
    if (typeof untracked !== 'string') return untracked
    rawPatch = untracked
  }
  const bounded = truncateDiffPatch(rawPatch)
  return {
    relativePath: target.relativePath,
    mode,
    patch: bounded.patch,
    truncated: bounded.truncated,
    presentation: 'text',
  }
}

/** 读取项目全部分支最近 80 条拓扑序提交节点；非 Git 目录或空仓返回空数组。 */
export async function readProjectGitGraph(
  project: ProjectRecord,
): Promise<readonly GitGraphCommit[]> {
  try {
    const output = await runProjectGit({
      cwd: project.realCwd,
      args: [
        'log',
        '--all',
        '--max-count=80',
        '--topo-order',
        '--decorate=full',
        `--pretty=format:${GIT_COMMIT_PRETTY_FORMAT}`,
      ],
    })
    return parseCommitLogRecords(output)
  } catch {
    return []
  }
}

/** 读取指定提交哈希的元数据及其涉及的项目内文件变更清单。 */
export async function readProjectGitCommit(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<GitCommitDetail> {
  const hash = validateGitCommitHash(payload.commitHash)
  const [metadataOutput, statusOutput, numstatOutput] = await Promise.all([
    runProjectGit({
      cwd: project.realCwd,
      args: ['show', '-s', `--format=${GIT_COMMIT_PRETTY_FORMAT}`, hash],
    }),
    runProjectGit({
      cwd: project.realCwd,
      args: [
        'diff-tree',
        '--relative',
        '--root',
        '--no-commit-id',
        '--name-status',
        '-r',
        '-z',
        '-M',
        hash,
        '--',
        '.',
      ],
    }),
    runProjectGit({
      cwd: project.realCwd,
      args: ['show', '--relative', '--format=', '--numstat', '-z', '-M', hash, '--', '.'],
    }),
  ])
  const commit = parseCommitLogRecords(metadataOutput)[0]
  if (commit === undefined || commit.hash !== hash) throw new Error('找不到指定的 Git 提交')
  return {
    ...commit,
    files: parseCommitChangedFiles(statusOutput, parseNumstatRecords(numstatOutput)),
  }
}

/** 读取历史提交中单个项目文件的 Diff，识别二进制文件并限制最大行数。 */
export async function readProjectGitCommitFileDiff(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<GitCommitFileDiff> {
  const hash = validateGitCommitHash(payload.commitHash)
  const relativePath = validateProjectRelativePath(payload.relativePath)
  const rawPatch = await runProjectGit({
    cwd: project.realCwd,
    args: [
      '--literal-pathspecs',
      'show',
      '--relative',
      '--format=',
      '--no-ext-diff',
      '--no-color',
      '--find-renames',
      '--unified=8',
      hash,
      '--',
      relativePath,
    ],
  })
  if (isBinaryPatchOutput(rawPatch)) {
    return {
      relativePath,
      commitHash: hash,
      mode: 'commit',
      patch: '',
      truncated: false,
      presentation: 'binary',
      message: '这是二进制文件，桌面端不生成文本 Diff。',
    }
  }
  const bounded = truncateDiffPatch(rawPatch)
  return {
    relativePath,
    commitHash: hash,
    mode: 'commit',
    patch: bounded.patch,
    truncated: bounded.truncated,
    presentation: 'text',
  }
}

/** 暂存全部或指定项目内相对路径的变更，并返回刷新后的 Git 摘要。 */
export async function stageProjectGitChanges(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<GitProjectSummary> {
  const selection = validateGitPathSelection(payload)
  const pathspecs = selection.all ? ['.'] : selection.paths
  try {
    await runProjectGit({
      cwd: project.realCwd,
      args: ['--literal-pathspecs', 'add', '--all', '--', ...pathspecs],
    })
  } catch (error) {
    throw formatGitMutationError('暂存 Git 变更', error)
  }
  return readProjectGitSummary(project)
}

async function resolveLockedIndexPath(cwd: string): Promise<string> {
  const configured = (
    await runProjectGit({
      cwd,
      args: ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
    })
  ).replace(/\r?\n$/u, '')
  return realpathNative(configured).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return configured
    throw error
  })
}

async function mutateGitIndexUnderLock(
  cwd: string,
  mutator: (candidateIndexPath: string) => Promise<boolean>,
): Promise<void> {
  const indexPath = await resolveLockedIndexPath(cwd)
  const lockPath = `${indexPath}.lock`
  const lockHandle = await open(lockPath, 'wx').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('取消暂存 Git 变更失败：Git 索引正被其他进程占用')
    throw error
  })

  let scratchDir: string | undefined
  let published = false
  try {
    // 整个读取、校验与发布阶段持续持有真实 index.lock，防止覆盖其他 Git 进程并发写入的冲突条目。
    scratchDir = await mkdtemp(join(dirname(indexPath), 'mydsh-unstage-'))
    const candidatePath = join(scratchDir, 'index')
    await copyFile(indexPath, candidatePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!(await mutator(candidatePath))) return
    await lockHandle.writeFile(await readFile(candidatePath))
    if (process.platform !== 'win32') {
      const sourceStat = await stat(indexPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return stat(candidatePath)
        throw error
      })
      await lockHandle.chmod(sourceStat.mode & 0o777)
    }
    await lockHandle.sync()
    await lockHandle.close()
    await renameWithRetry(lockPath, indexPath)
    published = true
  } finally {
    await lockHandle.close().catch(() => undefined)
    if (!published) await rm(lockPath, { force: true })
    if (scratchDir !== undefined) await rm(scratchDir, { recursive: true, force: true })
  }
}

async function collectBulkUnstagePaths(
  project: ProjectRecord,
  indexFile: string,
  expectedStatusRevision: string | undefined,
): Promise<string[]> {
  const [statusOutput, prefixOutput] = await Promise.all([
    readPorcelainStatus(project.realCwd, indexFile),
    runProjectGit({ cwd: project.realCwd, args: ['rev-parse', '--show-prefix'] }),
  ])
  if (
    expectedStatusRevision !== undefined &&
    computeStatusRevision(project.id, statusOutput) !== expectedStatusRevision
  ) {
    throw new Error('Git 状态已变化，请刷新后重新确认取消暂存')
  }
  const stagedNonConflict = scopeStatusToProjectPrefix(statusOutput, prefixOutput).files.filter(
    file => file.staged && !file.conflict,
  )
  return stagedNonConflict.flatMap(file =>
    file.indexStatus === 'R' && file.originalPath !== undefined
      ? [file.originalPath, file.relativePath]
      : [file.relativePath],
  )
}

async function applyUnstageToCandidateIndex(
  cwd: string,
  indexFile: string,
  paths: readonly string[],
): Promise<void> {
  const readUnmerged = () =>
    runProjectGit({ cwd, args: ['ls-files', '--unmerged', '-z'], indexFile })
  const unmergedBefore = await readUnmerged()
  const pathListFile = join(dirname(indexFile), 'paths')
  // 使用 NUL 分隔的 pathspec 文件保留字面路径并规避 Windows 命令行长度上限。
  await writeFile(pathListFile, `${paths.join('\0')}\0`, { mode: 0o600 })
  try {
    const head = (
      await runProjectGit({
        cwd,
        args: ['rev-parse', '--verify', 'HEAD'],
        acceptedExitCodes: [0, 128],
      })
    ).trim()
    const restoreArgs =
      head !== ''
        ? ['restore', '--staged', `--source=${head}`]
        : ['rm', '--cached', '--force', '--ignore-unmatch', '-r']
    await runProjectGit({
      cwd,
      indexFile,
      args: [
        '--literal-pathspecs',
        ...restoreArgs,
        `--pathspec-from-file=${pathListFile}`,
        '--pathspec-file-nul',
      ],
    })
  } catch (error) {
    throw formatGitMutationError('取消暂存 Git 变更', error)
  }
  // 文件与目录同名时字面路径可能波及冲突子项，发布前必须复核未合并条目完全未变。
  if ((await readUnmerged()) !== unmergedBefore) {
    throw new Error('取消暂存会影响未解决的 Git 冲突，请先处理冲突')
  }
}

/** 在真实索引锁保护下取消暂存指定路径或全部非冲突已暂存路径，并返回刷新后的摘要。 */
export async function unstageProjectGitChanges(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<GitProjectSummary> {
  const selection = validateGitPathSelection(payload)
  const expectedStatusRevision =
    payload.expectedStatusRevision === undefined
      ? undefined
      : validateSha256Revision(payload.expectedStatusRevision, 'Git 状态版本')
  await mutateGitIndexUnderLock(project.realCwd, async candidateIndex => {
    const paths = selection.all
      ? await collectBulkUnstagePaths(project, candidateIndex, expectedStatusRevision)
      : selection.paths
    if (paths.length === 0) return false
    await applyUnstageToCandidateIndex(project.realCwd, candidateIndex, paths)
    return true
  })
  return readProjectGitSummary(project)
}

/** 校验暂存区状态后创建新的 Git 提交，并返回新提交哈希、最新摘要与提交图。 */
export async function createProjectGitCommit(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<ProjectCommitResult> {
  const message = validateGitCommitMessage(payload.message)
  const summaryBefore = await readProjectGitSummary(project)
  if (!summaryBefore.available) throw new Error('当前项目不是可提交的 Git 工作区')
  if (summaryBefore.files.some(file => file.conflict)) {
    throw new Error('存在未解决的 Git 冲突，暂时不能提交')
  }
  const hasStaged = summaryBefore.files.some(
    file => file.indexStatus !== '.' && file.indexStatus !== '?',
  )
  if (!hasStaged) throw new Error('暂存区没有可提交的变更')

  try {
    await runProjectGit({ cwd: project.realCwd, args: ['commit', '--message', message] })
  } catch (error) {
    throw formatGitMutationError('创建 Git 提交', error)
  }
  const commitHash = validateGitCommitHash(
    (await runProjectGit({ cwd: project.realCwd, args: ['rev-parse', 'HEAD'] })).trim(),
  )
  const [summary, graph] = await Promise.all([
    readProjectGitSummary(project),
    readProjectGitGraph(project),
  ])
  return { commitHash, summary, graph }
}
