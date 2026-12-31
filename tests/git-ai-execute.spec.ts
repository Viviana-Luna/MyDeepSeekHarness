/**
 * AI 提交隔离执行引擎单元测试（运行在 Vitest Node 进程）：
 * 在临时 Git 仓库中验证候选提交构造、部分暂存保留、同名路径冲突防护、hook 与签名失败回滚、
 * 并发修改检测、引用发布回包丢失协调以及索引锁所有权保护；全部临时目录在 `afterEach` 中清理。
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeGitAiBatch } from '../src/runtime/workspace/git-ai-execute.ts'
import type { GitAiRunner } from '../src/runtime/workspace/git-ai-process.ts'
import {
  captureGitAiSnapshot,
  verifyGitAiSnapshot,
} from '../src/runtime/workspace/git-ai-snapshot.ts'
import { runGitAiTest } from './git-ai-fixture.ts'

const FULL_SCOPE = { staged: true, working: true, untracked: true }
const tempRepoRoots: string[] = []

afterEach(() => {
  for (const root of tempRepoRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function createSubprojectRepo() {
  const repoRoot = mkdtempSync(join(tmpdir(), 'mydsh-ai-execute-'))
  tempRepoRoots.push(repoRoot)

  const runGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  const writeRepoFile = (relativePath: string, content: string) =>
    writeFileSync(join(repoRoot, relativePath), content)
  const installHook = (hookName: string, scriptBody: string) => {
    const hookPath = join(repoRoot, '.git/hooks', hookName)
    writeFileSync(hookPath, `#!/bin/sh\n${scriptBody}\n`)
    chmodSync(hookPath, 0o755)
  }

  runGit('init', '-qb', 'main')
  runGit('config', 'user.name', '测试')
  runGit('config', 'user.email', 'test@example.invalid')
  mkdirSync(join(repoRoot, 'sub'))
  writeRepoFile('sub/a.txt', '基线\n')
  writeRepoFile('sub/b.txt', '另一基线\n')
  writeRepoFile('outside.txt', '外部基线\n')
  writeRepoFile('.gitignore', 'ignored.txt\n')
  runGit('add', '.')
  runGit('commit', '-qm', '初始提交')

  const captureSubSnapshot = (scope = FULL_SCOPE) =>
    captureGitAiSnapshot(join(repoRoot, 'sub'), scope, runGitAiTest, new AbortController().signal)

  return { repoRoot, runGit, writeRepoFile, installHook, captureSubSnapshot }
}

const runnerWithDroppedUpdateRefAck: GitAiRunner = async command => {
  const output = await runGitAiTest(command)
  if (command.args[0] === 'update-ref') {
    throw new Error('模拟事务回包失败')
  }
  return output
}

describe('AI 提交隔离执行', () => {
  it('仅提交勾选的暂存版本，保持同文件未暂存内容与项目外暂存完好无损', async () => {
    const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '暂存版本\n')
    writeRepoFile('outside.txt', '外部暂存\n')
    runGit('add', 'sub/a.txt', 'outside.txt')
    writeRepoFile('sub/a.txt', '工作区版本\n')

    const indexSnapshotBefore = runGit('ls-files', '--stage')
    const snapshot = await captureSubSnapshot({ staged: true, working: false, untracked: false })
    const target = snapshot.items[0]
    expect(target?.patch).toContain('+暂存版本')
    expect(target?.patch).not.toContain('工作区版本')

    await executeGitAiBatch(
      snapshot,
      { message: '提交暂存版本', itemIds: [target!.id] },
      runGitAiTest,
      new AbortController().signal,
    )

    expect(runGit('show', 'HEAD:sub/a.txt')).toBe('暂存版本\n')
    expect(runGit('show', 'HEAD:outside.txt')).toBe('外部基线\n')
    expect(runGit('ls-files', '--stage')).toBe(indexSnapshotBefore)
    expect(runGit('diff', '--', 'sub/a.txt')).toContain('+工作区版本')
    expect(readFileSync(join(repoRoot, 'sub/a.txt'), 'utf8')).toBe('工作区版本\n')
    expect(existsSync(join(repoRoot, '.git/index.lock'))).toBe(false)
  })

  it('按批提交整文件与可执行未跟踪文件，保留未选暂存且保留文件权限位', async () => {
    const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '部分暂存\n')
    writeRepoFile('sub/b.txt', '暂不提交\n')
    runGit('add', 'sub')
    writeRepoFile('sub/a.txt', '最终版本\n')
    writeRepoFile('sub/new.txt', '新文件无尾换行')
    chmodSync(join(repoRoot, 'sub/new.txt'), 0o755)
    writeRepoFile('sub/ignored.txt', '不应采样')

    const snapshot = await captureSubSnapshot()
    expect(snapshot.items.some(item => item.relativePath === 'ignored.txt')).toBe(false)

    const aItem = snapshot.items.find(item => item.relativePath === 'a.txt')
    const newItem = snapshot.items.find(item => item.relativePath === 'new.txt')
    const expectedFileMode = process.platform === 'win32' ? '100644' : '100755'
    expect(newItem?.patch).toContain(`new file mode ${expectedFileMode}`)
    expect(aItem?.requiresWholeFile).toBe(true)

    await executeGitAiBatch(
      snapshot,
      { message: `更新 ${aItem!.relativePath}`, itemIds: [aItem!.id] },
      runGitAiTest,
      new AbortController().signal,
    )
    await executeGitAiBatch(
      snapshot,
      { message: `更新 ${newItem!.relativePath}`, itemIds: [newItem!.id] },
      runGitAiTest,
      new AbortController().signal,
    )

    expect(runGit('diff', '--cached', '--name-only').trim()).toBe('sub/b.txt')
    expect(runGit('diff', '--name-only')).toBe('')
    expect(runGit('show', 'HEAD:sub/new.txt')).toBe('新文件无尾换行')
    expect(runGit('ls-tree', 'HEAD', 'sub/new.txt').startsWith(`${expectedFileMode} `)).toBe(true)
  })

  it.each(['a.txt', 'added.txt'])(
    '在同名暂存文件 %s 被目录替换后新增子文件时拒绝覆盖本批外索引条目',
    async conflictingName => {
      const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
      const stagedPath = `sub/${conflictingName}`
      const nestedFilePath = `${stagedPath}/new.txt`
      writeRepoFile(stagedPath, '必须保留的暂存版本\n')
      runGit('add', stagedPath)
      rmSync(join(repoRoot, stagedPath))
      mkdirSync(join(repoRoot, stagedPath))
      writeRepoFile(nestedFilePath, '待提交的新文件\n')

      const snapshot = await captureSubSnapshot({ staged: false, working: false, untracked: true })
      expect(snapshot.items.map(item => item.path)).toEqual([nestedFilePath])

      const headBefore = runGit('rev-parse', 'HEAD')
      const indexBefore = readFileSync(snapshot.indexPath)

      await expect(
        executeGitAiBatch(
          snapshot,
          { message: '提交新增文件', itemIds: [snapshot.items[0]!.id] },
          runGitAiTest,
          new AbortController().signal,
        ),
      ).rejects.toThrow('影响本批之外的 Git 索引条目')

      expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
      expect(readFileSync(snapshot.indexPath)).toEqual(indexBefore)
      expect(runGit('show', `:${stagedPath}`)).toBe('必须保留的暂存版本\n')
      expect(readFileSync(join(repoRoot, nestedFilePath), 'utf8')).toBe('待提交的新文件\n')
      expect(readdirSync(snapshot.gitDir).filter(name => name.startsWith('mydsh-ai-'))).toEqual([])
      expect(existsSync(`${snapshot.indexPath}.lock`)).toBe(false)
      expect(existsSync(join(snapshot.gitDir, 'HEAD.lock'))).toBe(false)
    },
  )

  it('在关闭重命名检测时仍允许普通暂存新增，同时拦截跨项目重命名与工作区混合态', async () => {
    const { runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    runGit('config', 'status.renames', 'false')
    writeRepoFile('sub/new.txt', '新增\n')
    runGit('add', 'sub/new.txt')
    runGit('mv', 'outside.txt', 'sub/moved.txt')
    writeRepoFile('sub/a.txt', '暂存\n')
    runGit('add', 'sub/a.txt')
    writeRepoFile('sub/a.txt', '工作区\n')

    const fullSnapshot = await captureSubSnapshot()
    expect(fullSnapshot.items.map(item => item.relativePath)).toContain('new.txt')
    expect(fullSnapshot.excluded.some(item => item.relativePath === 'moved.txt')).toBe(true)

    const workingOnlySnapshot = await captureSubSnapshot({
      staged: false,
      working: true,
      untracked: true,
    })
    expect(workingOnlySnapshot.excluded.some(item => item.relativePath === 'a.txt')).toBe(true)
  })

  it('commit-msg hook 拒绝时不改动 HEAD 与索引，移除 hook 后可续跑剩余批次', async () => {
    const { repoRoot, runGit, writeRepoFile, installHook, captureSubSnapshot } =
      createSubprojectRepo()
    writeRepoFile('sub/a.txt', '第一批\n')
    writeRepoFile('sub/b.txt', '第二批\n')

    const snapshot = await captureSubSnapshot()
    const [firstItem, secondItem] = snapshot.items
    const firstCommitHash = await executeGitAiBatch(
      snapshot,
      { message: '第一批', itemIds: [firstItem!.id] },
      runGitAiTest,
      new AbortController().signal,
    )

    const indexAfterFirst = readFileSync(join(repoRoot, '.git/index'))
    installHook('commit-msg', 'echo "测试拒绝提交" >&2; exit 1')

    await expect(
      executeGitAiBatch(
        snapshot,
        { message: '第二批', itemIds: [secondItem!.id] },
        runGitAiTest,
        new AbortController().signal,
      ),
    ).rejects.toThrow('请检查 Git hook、签名或仓库配置')

    expect(runGit('rev-parse', 'HEAD').trim()).toBe(firstCommitHash)
    expect(readFileSync(join(repoRoot, '.git/index')).equals(indexAfterFirst)).toBe(true)
    expect(
      readdirSync(join(repoRoot, '.git')).some(
        name => name.startsWith('mydsh-ai-') || name === 'index.lock',
      ),
    ).toBe(false)

    rmSync(join(repoRoot, '.git/hooks/commit-msg'))
    await verifyGitAiSnapshot(snapshot, runGitAiTest, new AbortController().signal)
    await executeGitAiBatch(
      snapshot,
      { message: '第二批', itemIds: [secondItem!.id] },
      runGitAiTest,
      new AbortController().signal,
    )
    expect(runGit('status', '--porcelain')).toBe('')
  })

  it('低相似度跨项目移动和同路径删除后重建都归入排除项留给手动处理', async () => {
    const { runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    runGit('mv', 'outside.txt', 'sub/moved.txt')
    writeRepoFile('sub/moved.txt', '移动后完全不同的内容\n')
    runGit('add', 'sub/moved.txt')
    runGit('rm', 'sub/a.txt')
    writeRepoFile('sub/a.txt', '重新创建\n')

    const snapshot = await captureSubSnapshot()
    expect(snapshot.items).toHaveLength(0)
    expect(snapshot.excluded).toHaveLength(2)
    expect(snapshot.excluded.find(item => item.relativePath === 'moved.txt')?.reason).toContain(
      '跨项目移动',
    )
    expect(snapshot.excluded.find(item => item.relativePath === 'a.txt')?.reason).toContain(
      '删除与重新创建',
    )
  })

  it('pre-commit hook 篡改未审阅文件时中止发布且不污染真实分支与暂存区', async () => {
    const { runGit, writeRepoFile, installHook, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '已审阅\n')
    writeRepoFile('outside.txt', '未审阅\n')

    const snapshot = await captureSubSnapshot()
    const headBefore = runGit('rev-parse', 'HEAD')
    installHook('pre-commit', 'git add outside.txt')

    await expect(
      executeGitAiBatch(
        snapshot,
        { message: '更新', itemIds: [snapshot.items[0]!.id] },
        runGitAiTest,
        new AbortController().signal,
      ),
    ).rejects.toThrow('hook 改变')

    expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
    expect(runGit('diff', '--cached')).toBe('')
  })

  it('文件变更、索引漂移、提前中止以及外部索引锁均能阻断写入并保留现场', async () => {
    const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '审阅版本\n')

    const snapshot = await captureSubSnapshot()
    const batch = { message: '更新', itemIds: [snapshot.items[0]!.id] }
    const headBefore = runGit('rev-parse', 'HEAD')

    writeRepoFile('sub/a.txt', '另一个版本\n')
    await expect(
      executeGitAiBatch(snapshot, batch, runGitAiTest, new AbortController().signal),
    ).rejects.toThrow('更新')

    writeRepoFile('sub/a.txt', '审阅版本\n')
    runGit('add', 'sub/a.txt')
    await expect(
      executeGitAiBatch(snapshot, batch, runGitAiTest, new AbortController().signal),
    ).rejects.toThrow('变化')

    const refreshed = await captureSubSnapshot()
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      executeGitAiBatch(refreshed, batch, runGitAiTest, aborted.signal),
    ).rejects.toThrow()

    writeRepoFile('.git/index.lock', '其他进程')
    await expect(
      executeGitAiBatch(refreshed, batch, runGitAiTest, new AbortController().signal),
    ).rejects.toThrow('占用')

    expect(readFileSync(join(repoRoot, '.git/index.lock'), 'utf8')).toBe('其他进程')
    expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
  })

  it('update-ref 已生效但回包丢失时完成幂等协调而不重复提交或残留锁', async () => {
    const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '已审阅\n')

    const snapshot = await captureSubSnapshot()
    const commitHash = await executeGitAiBatch(
      snapshot,
      { message: '更新文件', itemIds: [snapshot.items[0]!.id] },
      runnerWithDroppedUpdateRefAck,
      new AbortController().signal,
    )

    expect(runGit('rev-parse', 'HEAD').trim()).toBe(commitHash)
    expect(runGit('status', '--porcelain')).toBe('')
    expect(runGit('rev-list', '--count', 'HEAD').trim()).toBe('2')
    expect(existsSync(join(repoRoot, '.git/index.lock'))).toBe(false)
  })

  it.each([false, true])(
    '安装新索引后绝不误删后续外部进程持有的 index.lock（状态刷新失败=%s）',
    async shouldFailRefresh => {
      const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
      writeRepoFile('sub/a.txt', '已审阅\n')

      const snapshot = await captureSubSnapshot()
      const lockFile = join(repoRoot, '.git/index.lock')
      const instrumentedRunner: GitAiRunner = async command => {
        // 索引替换后触发的状态刷新不携带取消信号，以此切入点模拟新进程随后占锁。
        if (command.args[0] === 'status' && command.signal === undefined) {
          writeFileSync(lockFile, '其他进程的索引', { flag: 'wx' })
          if (shouldFailRefresh) {
            throw new Error('不可信的刷新诊断')
          }
        }
        return runGitAiTest(command)
      }

      const execution = executeGitAiBatch(
        snapshot,
        { message: '更新文件', itemIds: [snapshot.items[0]!.id] },
        instrumentedRunner,
        new AbortController().signal,
      )

      if (shouldFailRefresh) {
        await expect(execution).rejects.toThrow(
          /^已创建提交 [0-9a-f]+ 并更新索引，但无法刷新 Git 状态。请检查工作区后重新分析$/u,
        )
      } else {
        expect(await execution).toBe(runGit('rev-parse', 'HEAD').trim())
      }

      expect(runGit('show', 'HEAD:sub/a.txt')).toBe('已审阅\n')
      expect(runGit('show', ':sub/a.txt')).toBe('已审阅\n')
      expect(readFileSync(lockFile, 'utf8')).toBe('其他进程的索引')
    },
  )

  it('GPG 签名失败保持原索引完整，条件签名配置在隔离环境中失配时拒绝提交', async () => {
    const { repoRoot, runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '需要签名\n')
    runGit('config', 'commit.gpgsign', 'true')
    runGit('config', 'gpg.program', 'mydsh-test-nonexistent-gpg')

    const headBefore = runGit('rev-parse', 'HEAD')
    const indexBefore = readFileSync(join(repoRoot, '.git/index'))
    const signedSnapshot = await captureSubSnapshot()

    await expect(
      executeGitAiBatch(
        signedSnapshot,
        { message: '更新文件', itemIds: [signedSnapshot.items[0]!.id] },
        runGitAiTest,
        new AbortController().signal,
      ),
    ).rejects.toThrow()
    expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
    expect(readFileSync(join(repoRoot, '.git/index')).equals(indexBefore)).toBe(true)

    runGit('config', 'commit.gpgsign', 'false')
    writeRepoFile('.git/conditional', '[commit]\n gpgsign = true\n')
    runGit('config', 'includeIf.onbranch:main.path', join(repoRoot, '.git/conditional'))
    const conditionalSnapshot = await captureSubSnapshot()

    await expect(
      executeGitAiBatch(
        conditionalSnapshot,
        { message: '更新文件', itemIds: [conditionalSnapshot.items[0]!.id] },
        runGitAiTest,
        new AbortController().signal,
      ),
    ).rejects.toThrow('签名设置')
    expect(runGit('rev-parse', 'HEAD')).toBe(headBefore)
  })

  it('外部前进 HEAD 或进入合并态时要求重新审阅', async () => {
    const { runGit, writeRepoFile, captureSubSnapshot } = createSubprojectRepo()
    writeRepoFile('sub/a.txt', '工作区版本\n')
    const snapshot = await captureSubSnapshot()

    runGit('commit', '--allow-empty', '-qm', '外部提交')
    await expect(
      verifyGitAiSnapshot(snapshot, runGitAiTest, new AbortController().signal),
    ).rejects.toThrow('HEAD')

    writeRepoFile('.git/MERGE_HEAD', runGit('rev-parse', 'HEAD'))
    await expect(captureSubSnapshot()).rejects.toThrow('合并')
  })
})
