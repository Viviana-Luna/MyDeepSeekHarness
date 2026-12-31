/**
 * AI 提交隔离批次执行器：运行在后台 Runtime 进程。
 * 在独立的临时 Git 目录中构造并验证候选提交，持有真实 `index.lock` 与 `HEAD.lock` 后
 * 以引用事务发布分支并原子替换协调后的索引；全程保留未选索引条目与工作区文件，
 * 不跳过 hooks 或签名校验，所有锁与临时目录在 `finally` 中按发布状态精确清理。
 */
import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitAiPlanBatch } from '../../shared/git-ai.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import { GitAiError } from './git-ai-errors.ts'
import type { GitAiRunner } from './git-ai-process.ts'
import {
  gitAiConfigFingerprint,
  verifyGitAiSnapshot,
  type GitAiSnapshot,
  type GitAiSnapshotItem,
} from './git-ai-snapshot.ts'

class UncertainCommitError extends GitAiError {}

interface IsolatedCandidate {
  readonly hash: string
  readonly coordinatedIndex: Buffer
}

async function readUnselectedIndexEntries(options: {
  run: GitAiRunner
  root: string
  indexFile: string
  selectedPaths: ReadonlySet<string>
  signal: AbortSignal
}): Promise<string> {
  const { run, root, indexFile, selectedPaths, signal } = options
  const stageOutput = await run({
    cwd: root,
    args: ['ls-files', '--stage', '-z'],
    env: { GIT_INDEX_FILE: indexFile },
    signal,
  })
  return stageOutput
    .split('\0')
    .filter(record => !selectedPaths.has(record.slice(record.indexOf('\t') + 1)))
    .join('\0')
}

async function writeItemsIntoIndex(options: {
  run: GitAiRunner
  snapshot: GitAiSnapshot
  indexFile: string
  items: readonly GitAiSnapshotItem[]
  signal: AbortSignal
}): Promise<void> {
  const { run, snapshot, indexFile, items, signal } = options
  const selectedPaths = new Set(items.map(item => item.path))
  const unselectedBefore = await readUnselectedIndexEntries({
    run,
    root: snapshot.root,
    indexFile,
    selectedPaths,
    signal,
  })

  const indexLines: string[] = []
  const deletedObjectId = '0'.repeat(snapshot.head.length)
  for (const item of items) {
    if (item.content === null) {
      indexLines.push(`${item.fileMode} ${deletedObjectId}\t${item.path}\0`)
      continue
    }
    // 仅在用户确认执行后才写入对象库，且字节来源始终为后台快照而非不可信补丁。
    // oxlint-disable-next-line no-await-in-loop
    const rawHash = await run({
      cwd: snapshot.root,
      args: ['hash-object', '-w', '--stdin', '--no-filters'],
      input: item.content,
      signal,
    })
    indexLines.push(`${item.fileMode} ${rawHash.trim()}\t${item.path}\0`)
  }

  await run({
    cwd: snapshot.root,
    args: ['update-index', '-z', '--index-info'],
    input: indexLines.join(''),
    env: { GIT_INDEX_FILE: indexFile },
    signal,
  })

  // 新增目录子项与同名文件冲突时，Git 会隐式删除冲突条目，必须复核未选条目未被波及。
  const unselectedAfter = await readUnselectedIndexEntries({
    run,
    root: snapshot.root,
    indexFile,
    selectedPaths,
    signal,
  })
  if (unselectedAfter !== unselectedBefore) {
    throw new GitAiError('此次提交会影响本批之外的 Git 索引条目，请手动处理文件与目录冲突')
  }
}

async function buildIsolatedCandidate(options: {
  snapshot: GitAiSnapshot
  batch: GitAiPlanBatch
  scratchDir: string
  run: GitAiRunner
  signal: AbortSignal
}): Promise<IsolatedCandidate> {
  const { snapshot, batch, scratchDir, run, signal } = options
  const itemById = new Map(snapshot.items.map(item => [item.id, item]))
  const batchItems = batch.itemIds.map(id => {
    const found = itemById.get(id)
    if (found === undefined) throw new GitAiError('提交批次包含不存在的快照标识')
    return found
  })

  const candidateIndexPath = join(scratchDir, 'index')
  const isolatedEnv: NodeJS.ProcessEnv = {
    GIT_DIR: scratchDir,
    GIT_WORK_TREE: snapshot.root,
    GIT_INDEX_FILE: candidateIndexPath,
  }
  // 使用独立 HEAD 指向当前基线提交并共享 commondir，在不改动真实分支的前提下执行真实 hooks 与签名。
  await writeFile(join(scratchDir, 'commondir'), `${snapshot.commonDir}\n`)
  await writeFile(join(scratchDir, 'HEAD'), `${snapshot.head}\n`)

  const isolatedConfig = await gitAiConfigFingerprint(run, snapshot.root, {
    env: isolatedEnv,
    signal,
  })
  if (isolatedConfig !== snapshot.config) {
    throw new GitAiError('隔离提交会改变条件 Git 配置或签名设置，请手动提交')
  }

  await run({ cwd: snapshot.root, args: ['read-tree', snapshot.head], env: isolatedEnv, signal })
  await writeItemsIntoIndex({
    run,
    snapshot,
    indexFile: candidateIndexPath,
    items: batchItems,
    signal,
  })

  const coordinatedPath = join(scratchDir, 'coordinated-index')
  await writeFile(coordinatedPath, snapshot.index, { mode: 0o600 })
  await writeItemsIntoIndex({
    run,
    snapshot,
    indexFile: coordinatedPath,
    items: batchItems,
    signal,
  })
  const coordinatedIndex = await readFile(coordinatedPath)

  const expectedTree = (
    await run({ cwd: snapshot.root, args: ['write-tree'], env: isolatedEnv, signal })
  ).trim()

  try {
    await run({
      cwd: snapshot.root,
      args: ['commit', '--message', batch.message],
      env: isolatedEnv,
      signal,
    })
  } catch {
    signal.throwIfAborted()
    throw new GitAiError('Git 提交命令失败，请检查 Git hook、签名或仓库配置后重试')
  }

  const candidateHash = (
    await run({ cwd: snapshot.root, args: ['rev-parse', 'HEAD'], env: isolatedEnv, signal })
  ).trim()
  const actualTreeAndParent = (
    await run({
      cwd: snapshot.root,
      args: ['show', '-s', '--format=%T%n%P', candidateHash],
      signal,
    })
  ).trim()
  if (actualTreeAndParent !== `${expectedTree}\n${snapshot.head}`) {
    throw new GitAiError(
      `Git hook 改变了待提交内容，候选 ${candidateHash} 未更新到分支。请重新审阅后手动处理`,
    )
  }

  await verifyGitAiSnapshot(snapshot, run, signal)
  return { hash: candidateHash, coordinatedIndex }
}

async function publishBranchRef(options: {
  snapshot: GitAiSnapshot
  candidateHash: string
  scratchDir: string
  run: GitAiRunner
}): Promise<void> {
  const { snapshot, candidateHash, scratchDir, run } = options
  try {
    await run({
      cwd: snapshot.root,
      args: [
        'update-ref',
        '--no-deref',
        '-m',
        'MyDSH AI 本地提交',
        snapshot.branch,
        candidateHash,
        snapshot.head,
      ],
      env: { GIT_DIR: scratchDir, GIT_WORK_TREE: snapshot.root },
    })
  } catch {
    // 进程通信异常时引用事务可能已经落盘，必须复核分支实际指向再决定是否允许清理协调锁文件。
    const observedHash = await run({
      cwd: snapshot.root,
      args: ['rev-parse', snapshot.branch],
    }).then(
      value => value.trim(),
      () => null,
    )
    if (observedHash === candidateHash) return
    if (observedHash === snapshot.head) {
      throw new GitAiError('无法更新分支引用，请检查仓库状态后重试')
    }
    throw new UncertainCommitError(
      `提交结果无法确认（候选 ${candidateHash}）。已保留 ${snapshot.indexPath}.lock，请检查仓库后手动处理，不要重复提交`,
    )
  }
}

async function cleanupExecutionLocks(options: {
  headLock: FileHandle | undefined
  headLockPath: string
  indexLock: FileHandle
  indexLockPath: string
  scratchDir: string | undefined
  keepIndexLock: boolean
}): Promise<void> {
  const { headLock, headLockPath, indexLock, indexLockPath, scratchDir, keepIndexLock } = options
  if (headLock !== undefined) {
    await headLock.close().catch(() => undefined)
    await rm(headLockPath, { force: true })
  }
  await indexLock.close().catch(() => undefined)
  // 引用发布成功或结果不确定时不得删除 index.lock：成功时该路径已归属后续进程，不确定时须保留待人工恢复。
  if (!keepIndexLock) await rm(indexLockPath, { force: true })
  if (scratchDir !== undefined) await rm(scratchDir, { recursive: true, force: true })
}

/**
 * 在隔离环境中执行单个已确认的 AI 提交批次，并以引用事务与原子索引替换完成发布。
 * 成功后原地推进 `snapshot` 的基线（`head`、`index`、`items`、`status`），供后续批次衔接。
 * 引用发布后不再响应取消信号以保证索引协调完整落盘。
 * @throws 仓库基线漂移、锁冲突、hook 失败或索引协调异常时抛出 `GitAiError`。
 */
export async function executeGitAiBatch(
  snapshot: GitAiSnapshot,
  batch: GitAiPlanBatch,
  run: GitAiRunner,
  signal: AbortSignal,
): Promise<string> {
  await verifyGitAiSnapshot(snapshot, run, signal)
  const indexLockPath = `${snapshot.indexPath}.lock`
  const headLockPath = join(snapshot.gitDir, 'HEAD.lock')
  const indexLock = await open(indexLockPath, 'wx', 0o600).catch(() => {
    throw new GitAiError('Git 索引正被其他进程占用，请稍后重试')
  })

  let headLock: FileHandle | undefined
  let scratchDir: string | undefined
  let published = false
  let coordinated = false
  let uncertain = false

  try {
    // 持有 HEAD.lock 阻止并行切换分支；随后从隔离 GIT_DIR 显式更新目标分支引用，避免 Git 重复锁 HEAD。
    headLock = await open(headLockPath, 'wx', 0o600)
    await verifyGitAiSnapshot(snapshot, run, signal)
    scratchDir = await mkdtemp(join(snapshot.gitDir, 'mydsh-ai-'))
    const candidate = await buildIsolatedCandidate({ snapshot, batch, scratchDir, run, signal })

    await indexLock.writeFile(candidate.coordinatedIndex)
    await indexLock.sync()
    await verifyGitAiSnapshot(snapshot, run, signal)
    signal.throwIfAborted()

    await publishBranchRef({ snapshot, candidateHash: candidate.hash, scratchDir, run })
    published = true
    snapshot.head = candidate.hash

    await indexLock.close()
    await renameWithRetry(indexLockPath, snapshot.indexPath)
    coordinated = true

    const committedIds = new Set(batch.itemIds)
    snapshot.index = candidate.coordinatedIndex
    snapshot.items = snapshot.items.filter(item => !committedIds.has(item.id))
    snapshot.status = await run({
      cwd: snapshot.root,
      args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--renames'],
    })
    return candidate.hash
  } catch (error) {
    uncertain = error instanceof UncertainCommitError
    if (coordinated) {
      throw new GitAiError(
        `已创建提交 ${snapshot.head} 并更新索引，但无法刷新 Git 状态。请检查工作区后重新分析`,
      )
    }
    if (published) {
      throw new GitAiError(
        `已创建提交 ${snapshot.head}，后续索引协调未完成。请检查 ${indexLockPath}，不要重复提交`,
      )
    }
    throw error
  } finally {
    await cleanupExecutionLocks({
      headLock,
      headLockPath,
      indexLock,
      indexLockPath,
      scratchDir,
      keepIndexLock: uncertain || published,
    })
  }
}
