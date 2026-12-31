/**
 * AI 提交仓库快照采集与一致性复核：运行在后台 Runtime 进程。
 * 只读取真实 Git 索引、提交对象与工作区文件，不修改用户仓库；合成统一差异时使用的
 * 临时目录均在 `finally` 中删除。
 */
import { createHash } from 'node:crypto'
import { access, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { GitAiExcludedChange, GitAiItem, GitAiScope } from '../../shared/git-ai.ts'
import { GitAiError } from './git-ai-errors.ts'
import type { GitAiRunner } from './git-ai-process.ts'

// 快照需持有完整目标文本以支持提交写入，因此设置独立于 256 KiB 模型差异预算的 16 MiB 内存上限。
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024
const MAX_INDEX_FILE_BYTES = 16 * 1024 * 1024
const MAX_SCANNED_CHANGES = 200
const UNSUPPORTED_GIT_OPERATIONS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
] as const
const REGULAR_FILE_MODES = new Set(['100644', '100755'])

/** 后台可信快照中的单条变更记录，包含目标文件全文与工作区内容指纹，不可从前端反序列化。 */
export interface GitAiSnapshotItem extends GitAiItem {
  path: string
  patch: string
  content: string | null
  fileMode: string
  fingerprint: string
}

/** 具有完整一致性基线的仓库快照，用于验证在审阅或执行期间仓库未发生外部变化。 */
export interface GitAiSnapshot {
  root: string
  project: string
  gitDir: string
  commonDir: string
  head: string
  branch: string
  indexPath: string
  index: Buffer
  status: string
  config: string
  items: GitAiSnapshotItem[]
  excluded: GitAiExcludedChange[]
}

interface PorcelainEntry {
  readonly path: string
  readonly original?: string
  readonly index: string
  readonly working: string
}

interface WorkingFileState {
  readonly text: string | null
  readonly mode: string
  readonly fingerprint: string
}

interface GitBlobState {
  readonly content: string | null
  readonly mode: string
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function toPosixRelative(base: string, target: string): string {
  return relative(base, target).split(sep).join('/')
}

function parsePorcelainStatus(rawStatus: string): PorcelainEntry[] {
  const tokens = rawStatus.split('\0')
  const entries: PorcelainEntry[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token) continue
    const indexStatus = token[0] ?? ' '
    const workingStatus = token[1] ?? ' '
    const path = token.slice(3)
    const isRenameOrCopy = /[RC]/u.test(`${indexStatus}${workingStatus}`)
    const original = isRenameOrCopy ? (tokens[++index] ?? '') : undefined
    entries.push({
      path,
      index: indexStatus,
      working: workingStatus,
      ...(original === undefined ? {} : { original }),
    })
  }
  return entries
}

function isAddedEntry(entry: PorcelainEntry): boolean {
  return entry.index === 'A' || entry.index === '?'
}

function isDeletedEntry(entry: PorcelainEntry): boolean {
  return entry.index === 'D' || entry.working === 'D'
}

function assertUnambiguousEntry(snapshot: GitAiSnapshot, entry: PorcelainEntry): void {
  const allEntries = parsePorcelainStatus(snapshot.status)
  if (allEntries.filter(item => item.path === entry.path).length > 1) {
    throw new GitAiError('同路径存在删除与重新创建的混合状态，请手动处理')
  }
  // 相似度不足时跨项目移动会被 Git 拆成“项目外删除 + 项目内新增”（或相反），不能仅靠 R 状态判断。
  const hasCrossBoundaryPair = allEntries.some(other => {
    if (isWithinDirectory(snapshot.project, resolve(snapshot.root, other.path))) return false
    return (
      (isAddedEntry(entry) && isDeletedEntry(other)) ||
      (isDeletedEntry(entry) && isAddedEntry(other))
    )
  })
  if (hasCrossBoundaryPair) {
    throw new GitAiError('项目边界两侧同时存在新增与删除，可能是跨项目移动，请手动处理')
  }
}

async function assertRealAncestorDirectories(root: string, targetPath: string): Promise<void> {
  let cursor = dirname(targetPath)
  while (cursor !== root) {
    // 必须沿父目录逐层核验真实路径，防止嵌套符号链接将写入重定向到仓库外部。
    // oxlint-disable-next-line no-await-in-loop
    const dirStat = await lstat(cursor)
    // oxlint-disable-next-line no-await-in-loop
    const realCursor = await realpath(cursor)
    if (!dirStat.isDirectory() || realCursor !== cursor) {
      throw new GitAiError('符号链接路径需要手动处理')
    }
    cursor = dirname(cursor)
  }
}

async function readWorkingFileState(root: string, repoPath: string): Promise<WorkingFileState> {
  const fullPath = resolve(root, repoPath)
  if (
    !isWithinDirectory(root, fullPath) ||
    /[\r\n\t\\]/u.test(repoPath) ||
    repoPath.includes('\0')
  ) {
    throw new GitAiError('路径需要手动处理')
  }
  await assertRealAncestorDirectories(root, fullPath)
  let fileStat
  try {
    fileStat = await lstat(fullPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { text: null, mode: '0', fingerprint: 'deleted' }
    }
    throw error
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new GitAiError('符号链接或子模块需要手动处理')
  }
  if (fileStat.size > MAX_SINGLE_FILE_BYTES) {
    throw new GitAiError('文件过大，需要手动处理')
  }
  const rawBytes = await readFile(fullPath)
  const decoded = rawBytes.toString('utf8')
  if (rawBytes.includes(0) || !Buffer.from(decoded).equals(rawBytes)) {
    throw new GitAiError('二进制或非 UTF-8 文件需要手动处理')
  }
  const mode = fileStat.mode & 0o111 ? '100755' : '100644'
  const fingerprint = createHash('sha256').update(mode).update(rawBytes).digest('hex')
  return { text: decoded, mode, fingerprint }
}

async function readHeadBlob(options: {
  run: GitAiRunner
  root: string
  revision: string
  path: string
  signal: AbortSignal
}): Promise<GitBlobState> {
  const { run, root, revision, path, signal } = options
  const treeEntry = await run({ cwd: root, args: ['ls-tree', '-z', revision, '--', path], signal })
  if (treeEntry === '') return { content: null, mode: '0' }
  const match = /^(\d+) blob ([a-f0-9]+)\t/u.exec(treeEntry)
  if (!match || !REGULAR_FILE_MODES.has(match[1] ?? '')) {
    throw new GitAiError('子模块或符号链接需要手动处理')
  }
  const content = await run({ cwd: root, args: ['cat-file', 'blob', match[2]!], signal })
  if (content.includes('\0') || content.includes('\uFFFD')) {
    throw new GitAiError('二进制或非 UTF-8 文件需要手动处理')
  }
  return { content, mode: match[1]! }
}

async function readStagedBlob(options: {
  run: GitAiRunner
  root: string
  path: string
  signal: AbortSignal
}): Promise<GitBlobState> {
  const { run, root, path, signal } = options
  const stageEntry = await run({
    cwd: root,
    args: ['ls-files', '--stage', '-z', '--', path],
    signal,
  })
  const match = /^(100644|100755) ([a-f0-9]+) 0\t/u.exec(stageEntry)
  if (stageEntry !== '' && match === null) throw new GitAiError('索引条目需要手动处理')
  if (match === null) return { content: null, mode: '0' }
  const content = await run({ cwd: root, args: ['cat-file', 'blob', match[2]!], signal })
  return { content, mode: match[1]! }
}

async function assertNoContentFilters(options: {
  run: GitAiRunner
  root: string
  path: string
  signal: AbortSignal
}): Promise<void> {
  const { run, root, path, signal } = options
  const output = await run({
    cwd: root,
    args: ['check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', '--', path],
    signal,
  })
  const attrValues = output.split('\0').filter((_, index) => index % 3 === 2)
  if (attrValues.some(value => value !== 'unspecified' && value !== 'unset')) {
    throw new GitAiError('文件使用 Git 内容转换，请手动暂存后仅分析暂存区')
  }
}

async function synthesizeUnifiedPatch(options: {
  run: GitAiRunner
  relativePath: string
  before: GitBlobState
  after: GitBlobState
  signal: AbortSignal
}): Promise<string> {
  const { run, relativePath, before, after, signal } = options
  const scratchDir = await mkdtemp(join(tmpdir(), 'mydsh-git-diff-'))
  try {
    await writeFile(join(scratchDir, 'before'), before.content ?? '', { mode: 0o600 })
    await writeFile(join(scratchDir, 'after'), after.content ?? '', { mode: 0o600 })
    const rawDiff = await run({
      cwd: scratchDir,
      args: [
        'diff',
        '--no-index',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--unified=8',
        '--',
        'before',
        'after',
      ],
      accepted: [0, 1],
      signal,
    })
    if (rawDiff === '') return ''
    const hunkBody = rawDiff.slice(rawDiff.indexOf('@@'))
    const headerLines = [`diff --git a/${relativePath} b/${relativePath}`]
    if (before.content === null) headerLines.push(`new file mode ${after.mode}`)
    if (after.content === null) headerLines.push(`deleted file mode ${before.mode}`)
    headerLines.push(
      before.content === null ? '--- /dev/null' : `--- a/${relativePath}`,
      after.content === null ? '+++ /dev/null' : `+++ b/${relativePath}`,
    )
    return `${headerLines.join('\n')}\n${hunkBody}`
  } finally {
    await rm(scratchDir, { recursive: true, force: true })
  }
}

function assertSupportedEntryKind(
  entry: PorcelainEntry,
  scope: GitAiScope,
): {
  readonly isStaged: boolean
  readonly isWorking: boolean
  readonly useWorkingTree: boolean
} {
  if (entry.original !== undefined || /[RC]/u.test(`${entry.index}${entry.working}`)) {
    throw new GitAiError('重命名（含跨项目移动）需要手动处理')
  }
  const combined = `${entry.index}${entry.working}`
  if (entry.index === 'U' || entry.working === 'U' || combined === 'AA' || combined === 'DD') {
    throw new GitAiError('存在未解决的冲突')
  }
  const isStaged = entry.index !== ' ' && entry.index !== '?'
  const isWorking = entry.working !== ' '
  if (isStaged && isWorking && !scope.staged && scope.working) {
    throw new GitAiError('同文件已有暂存内容，请同时选择暂存范围或手动处理')
  }
  const useWorkingTree = entry.index === '?' || (scope.working && isWorking)
  return { isStaged, isWorking, useWorkingTree }
}

async function resolveTargetVersion(options: {
  run: GitAiRunner
  root: string
  path: string
  useWorkingTree: boolean
  workingState: WorkingFileState
  signal: AbortSignal
}): Promise<GitBlobState> {
  const { run, root, path, useWorkingTree, workingState, signal } = options
  if (!useWorkingTree) {
    return readStagedBlob({ run, root, path, signal })
  }
  await assertNoContentFilters({ run, root, path, signal })
  if (workingState.text?.includes('\r')) {
    throw new GitAiError('文件包含 CR 换行，请手动暂存后仅分析暂存区')
  }
  return { content: workingState.text, mode: workingState.mode }
}

async function captureSingleItem(options: {
  run: GitAiRunner
  snapshot: GitAiSnapshot
  entry: PorcelainEntry
  scope: GitAiScope
  signal: AbortSignal
}): Promise<GitAiSnapshotItem> {
  const { run, snapshot, entry, scope, signal } = options
  assertUnambiguousEntry(snapshot, entry)
  const { isStaged, isWorking, useWorkingTree } = assertSupportedEntryKind(entry, scope)
  const workingState = await readWorkingFileState(snapshot.root, entry.path)
  const before = await readHeadBlob({
    run,
    root: snapshot.root,
    revision: snapshot.head,
    path: entry.path,
    signal,
  })
  const after = await resolveTargetVersion({
    run,
    root: snapshot.root,
    path: entry.path,
    useWorkingTree,
    workingState,
    signal,
  })
  if (after.content?.includes('\0') || after.content?.includes('\uFFFD')) {
    throw new GitAiError('二进制或非 UTF-8 文件需要手动处理')
  }
  const relativePath = toPosixRelative(snapshot.project, join(snapshot.root, entry.path))
  const patch = await synthesizeUnifiedPatch({ run, relativePath, before, after, signal })
  const hasModeOnlyFlip = before.mode !== after.mode && before.mode !== '0' && after.mode !== '0'
  if (patch === '' || hasModeOnlyFlip) {
    throw new GitAiError('空文件或权限变化需要手动处理')
  }
  const mode = useWorkingTree ? 'working' : 'staged'
  const id = createHash('sha256')
    .update(JSON.stringify([entry.path, mode, after.mode, after.content]))
    .digest('hex')
  return {
    id,
    relativePath,
    mode,
    requiresWholeFile: isStaged && isWorking && useWorkingTree,
    path: entry.path,
    patch,
    content: after.content,
    fileMode: after.mode,
    fingerprint: workingState.fingerprint,
  }
}

async function assertOrdinaryRepository(gitDir: string): Promise<void> {
  const activeMarkers = await Promise.all(
    UNSUPPORTED_GIT_OPERATIONS.map(marker =>
      access(join(gitDir, marker)).then(
        () => true,
        () => false,
      ),
    ),
  )
  if (activeMarkers.some(Boolean)) {
    throw new GitAiError('仓库正在合并、变基或拣选，请先完成当前 Git 操作')
  }
  const indexStat = await lstat(join(gitDir, 'index'))
  if (!indexStat.isFile() || indexStat.isSymbolicLink() || indexStat.size > MAX_INDEX_FILE_BYTES) {
    throw new GitAiError('索引类型或大小需要手动处理')
  }
}

/**
 * 计算有效 Git 配置（含条件 include）的 SHA-256 摘要，用于在隔离提交前检测配置漂移。
 */
export async function gitAiConfigFingerprint(
  run: GitAiRunner,
  root: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<string> {
  const rawConfig = await run({
    cwd: root,
    args: ['config', '--null', '--list', '--includes'],
    ...options,
  })
  return createHash('sha256').update(rawConfig).digest('hex')
}

/**
 * 复核仓库的 HEAD、分支引用、完整真实索引字节、状态输出、有效配置及全部涉事文件指纹。
 * 任一项发生变化即拒绝继续使用旧方案。
 * @throws 仓库状态或文件内容已变更时抛出 `GitAiError`。
 */
export async function verifyGitAiSnapshot(
  snapshot: GitAiSnapshot,
  run: GitAiRunner,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  await assertOrdinaryRepository(snapshot.gitDir)
  const head = (await run({ cwd: snapshot.root, args: ['rev-parse', 'HEAD'], signal })).trim()
  const branch = (await run({ cwd: snapshot.root, args: ['symbolic-ref', 'HEAD'], signal })).trim()
  const currentIndex = await readFile(snapshot.indexPath)
  const currentConfig = await gitAiConfigFingerprint(run, snapshot.root, { signal })
  const currentStatus = await run({
    cwd: snapshot.root,
    args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--renames'],
    signal,
  })
  if (
    head !== snapshot.head ||
    branch !== snapshot.branch ||
    !currentIndex.equals(snapshot.index) ||
    currentStatus !== snapshot.status ||
    currentConfig !== snapshot.config
  ) {
    throw new GitAiError('工作区、HEAD 或暂存区已变化，请重新分析并审阅')
  }
  for (const item of snapshot.items) {
    // 串行读取内容摘要，避免大批量文件同时打开描述符；不依赖不可靠的 mtime。
    // oxlint-disable-next-line no-await-in-loop
    const state = await readWorkingFileState(snapshot.root, item.path)
    if (state.fingerprint !== item.fingerprint) {
      throw new GitAiError('工作区内容已更新，请重新分析并审阅')
    }
  }
}

async function initializeBaselineSnapshot(
  canonicalProject: string,
  run: GitAiRunner,
  signal: AbortSignal,
): Promise<GitAiSnapshot> {
  const topLevel = (
    await run({ cwd: canonicalProject, args: ['rev-parse', '--show-toplevel'], signal })
  ).trim()
  const root = await realpath(topLevel)
  const gitDir = (
    await run({ cwd: root, args: ['rev-parse', '--absolute-git-dir'], signal })
  ).trim()
  const rawCommonDir = (
    await run({ cwd: root, args: ['rev-parse', '--git-common-dir'], signal })
  ).trim()
  const commonDir = resolve(root, rawCommonDir)
  const indexPath = join(gitDir, 'index')
  await assertOrdinaryRepository(gitDir)

  const head = (await run({ cwd: root, args: ['rev-parse', '--verify', 'HEAD'], signal })).trim()
  const branch = (await run({ cwd: root, args: ['symbolic-ref', 'HEAD'], signal })).trim()
  const index = await readFile(indexPath)
  const status = await run({
    cwd: root,
    args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--renames'],
    signal,
  })
  const config = await gitAiConfigFingerprint(run, root, { signal })

  const indexFlags = await run({ cwd: root, args: ['ls-files', '-v', '-z'], signal })
  const sharedIndex = await run({ cwd: root, args: ['rev-parse', '--shared-index-path'], signal })
  const hasSpecialFlags = indexFlags.split('\0').some(line => line !== '' && !line.startsWith('H '))
  if (sharedIndex.trim() !== '' || hasSpecialFlags) {
    throw new GitAiError('特殊索引、冲突或稀疏工作区需要手动处理')
  }

  return {
    root,
    project: canonicalProject,
    gitDir,
    commonDir,
    head,
    branch,
    indexPath,
    index,
    status,
    config,
    items: [],
    excluded: [],
  }
}

function isEntrySelectedByScope(entry: PorcelainEntry, scope: GitAiScope): boolean {
  if (entry.index === '?') return scope.untracked
  return (scope.staged && entry.index !== ' ') || (scope.working && entry.working !== ' ')
}

function buildExcludedChange(
  snapshot: GitAiSnapshot,
  entry: PorcelainEntry,
  error: unknown,
): GitAiExcludedChange {
  const isTargetInside = isWithinDirectory(snapshot.project, resolve(snapshot.root, entry.path))
  const repoPath = isTargetInside ? entry.path : (entry.original ?? entry.path)
  return {
    relativePath: toPosixRelative(snapshot.project, resolve(snapshot.root, repoPath)),
    mode: entry.index === ' ' || entry.index === '?' ? 'working' : 'staged',
    reason:
      error instanceof GitAiError
        ? error.message
        : '无法读取此文件的 Git 差异，请检查访问权限与 Git 配置后手动处理',
  }
}

/**
 * 采集已授权项目范围内的 Git 变更快照并完成一致性复核。
 * 项目外暂存变更仅保留在索引基线中用于一致性校验，不会被纳入 `items` 或发送给模型。
 * @throws 仓库处于异常状态、变更超过上限或快照总大小超过 16 MiB 时抛出 `GitAiError`。
 */
export async function captureGitAiSnapshot(
  project: string,
  scope: GitAiScope,
  run: GitAiRunner,
  signal: AbortSignal,
): Promise<GitAiSnapshot> {
  signal.throwIfAborted()
  const canonicalProject = await realpath(project)
  const snapshot = await initializeBaselineSnapshot(canonicalProject, run, signal)

  const scopedEntries = parsePorcelainStatus(snapshot.status).filter(
    entry =>
      isWithinDirectory(canonicalProject, resolve(snapshot.root, entry.path)) ||
      (entry.original !== undefined &&
        isWithinDirectory(canonicalProject, resolve(snapshot.root, entry.original))),
  )
  if (scopedEntries.length > MAX_SCANNED_CHANGES) {
    throw new GitAiError('待分析的变更超过 200 项，请缩小项目范围')
  }

  let totalBytes = 0
  for (const entry of scopedEntries) {
    if (!isEntrySelectedByScope(entry, scope)) continue
    signal.throwIfAborted()
    try {
      // 串行采集以在每次迭代后立即执行 16 MiB 内存熔断，避免超限后仍继续派生 git diff。
      // oxlint-disable-next-line no-await-in-loop
      const item = await captureSingleItem({ run, snapshot, entry, scope, signal })
      totalBytes += Buffer.byteLength(JSON.stringify(item), 'utf8')
      snapshot.items.push(item)
    } catch (error) {
      signal.throwIfAborted()
      const excluded = buildExcludedChange(snapshot, entry, error)
      if (!snapshot.excluded.some(existing => existing.relativePath === excluded.relativePath)) {
        snapshot.excluded.push(excluded)
      }
    }
    if (totalBytes > MAX_SNAPSHOT_BYTES) {
      throw new GitAiError('本地提交快照超过 16 MiB，请缩小分析范围；本次未向模型发送内容')
    }
  }

  await verifyGitAiSnapshot(snapshot, run, signal)
  return snapshot
}
