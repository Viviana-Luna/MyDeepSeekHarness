/**
 * Git 变更审阅服务单元测试（运行在 Vitest Node 进程）：
 * 在隔离 Git 仓库中验证轮次影子快照持久化、重启恢复、过期 reviewId 拦截、
 * 温热影子索引下的删除检测、分支共同祖先对比、参数校验以及非仓库与停止态降级；
 * 全部服务实例与临时目录在 `afterEach` 中释放。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GitReviewService } from '../src/runtime/workspace/git-review-service.ts'

const tempRoots: string[] = []
const createdServices: GitReviewService[] = []

afterEach(() => {
  for (const service of createdServices.splice(0)) {
    service.dispose()
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function createReviewFixture() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'mydsh-git-review-'))
  tempRoots.push(tempRoot)

  const projectDir = join(tempRoot, 'project')
  const cacheDir = join(tempRoot, 'cache')
  mkdirSync(projectDir)

  const runGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: projectDir, encoding: 'utf8', windowsHide: true }).trim()

  runGit('init', '-q', '-b', 'main')
  runGit('config', 'user.name', '验收')
  runGit('config', 'user.email', 'verify@example.invalid')
  writeFileSync(join(projectDir, 'file.txt'), '初始内容\n')
  writeFileSync(join(projectDir, '.gitignore'), 'ignored.txt\n')
  runGit('add', '.')
  runGit('commit', '-qm', '初始提交')

  const service = new GitReviewService(cacheDir)
  createdServices.push(service)

  return { tempRoot, projectDir, cacheDir, runGit, service }
}

describe('Git 变更审阅服务', () => {
  it('轮次快照保留既有脏改动、跨重启恢复、拒绝过期 reviewId 并正确记录后续轮次删改', async () => {
    const { projectDir, cacheDir, runGit, service } = createReviewFixture()
    writeFileSync(join(projectDir, 'file.txt'), '开始前的修改\n')
    runGit('add', 'file.txt')
    writeFileSync(join(projectDir, 'ignored.txt'), '不应进入快照')

    const originalIndex = readFileSync(join(projectDir, '.git', 'index'))
    await service.begin(projectDir, '会话', 3)
    writeFileSync(join(projectDir, 'file.txt'), '本轮的新修改\n')
    writeFileSync(join(projectDir, 'new.txt'), '新文件\n')
    // 同一轮次重复 begin 应保持幂等，不覆写轮次起始快照。
    await service.begin(projectDir, '会话', 3)
    await service.end(projectDir, '会话', 3)

    expect(readFileSync(join(projectDir, '.git', 'index')).equals(originalIndex)).toBe(true)

    const restoredService = new GitReviewService(cacheDir)
    createdServices.push(restoredService)

    const turn3Review = await restoredService.review(projectDir, {
      comparison: 'turn',
      sessionId: '会话',
    })
    expect(turn3Review.kind).toBe('git-review')
    if (turn3Review.kind !== 'git-review') {
      throw new Error('未返回审阅列表')
    }
    expect(turn3Review.files.map(file => file.relativePath)).toEqual(['file.txt', 'new.txt'])

    const fileDiff = await restoredService.review(projectDir, {
      comparison: 'turn',
      sessionId: '会话',
      reviewId: turn3Review.reviewId,
      relativePath: 'file.txt',
    })
    expect(fileDiff).toMatchObject({
      mode: 'review',
      patch: expect.stringContaining('-开始前的修改'),
    })
    expect(fileDiff).toMatchObject({
      patch: expect.stringContaining('+本轮的新修改'),
    })

    await expect(
      restoredService.review(projectDir, {
        comparison: 'turn',
        sessionId: '会话',
        reviewId: '过期',
        relativePath: 'file.txt',
      }),
    ).rejects.toThrow('比较范围已更新')

    // 复用已有影子索引开启下一轮，验证删除文件与二次修改同时被捕获。
    await restoredService.begin(projectDir, '会话', 4)
    rmSync(join(projectDir, 'new.txt'))
    writeFileSync(join(projectDir, 'file.txt'), '第四轮修改\n')
    await restoredService.end(projectDir, '会话', 4)

    const turn4Review = await restoredService.review(projectDir, {
      comparison: 'turn',
      sessionId: '会话',
    })
    expect(turn4Review.kind).toBe('git-review')
    if (turn4Review.kind !== 'git-review') {
      throw new Error('未返回第四轮审阅列表')
    }
    expect(turn4Review.files.map(file => [file.relativePath, file.status])).toEqual([
      ['file.txt', 'M'],
      ['new.txt', 'D'],
    ])
  }, 30_000)

  it('分支对比基于共同祖先仅包含已提交改动，同时拒绝恶意引用名与越界相对路径', async () => {
    const { projectDir, runGit, service } = createReviewFixture()
    runGit('checkout', '-qb', 'feature')
    writeFileSync(join(projectDir, 'file.txt'), '分支改动\n')
    runGit('commit', '-qam', '功能提交')
    writeFileSync(join(projectDir, 'file.txt'), '未提交的改动\n')

    const branchList = await service.branches(projectDir)
    expect(branchList.branches).toContain('main')

    const branchReview = await service.review(projectDir, {
      comparison: 'branch',
      baseRef: 'main',
    })
    if (branchReview.kind !== 'git-review') {
      throw new Error('未返回审阅列表')
    }

    const branchDiff = await service.review(projectDir, {
      comparison: 'branch',
      baseRef: 'main',
      reviewId: branchReview.reviewId,
      relativePath: 'file.txt',
    })
    expect(branchDiff).toMatchObject({ patch: expect.stringContaining('+分支改动') })
    expect(JSON.stringify(branchDiff)).not.toContain('+未提交的改动')

    await expect(
      service.review(projectDir, { comparison: 'branch', baseRef: '--output=bad' }),
    ).rejects.toThrow('有效的比较分支')
    await expect(
      service.review(projectDir, {
        comparison: 'branch',
        baseRef: 'main',
        reviewId: branchReview.reviewId,
        relativePath: '../secret',
      }),
    ).rejects.toThrow('路径无效')

    expect(
      await service.review(projectDir, { comparison: 'turn', sessionId: '旧会话' }),
    ).toMatchObject({
      available: false,
      files: [],
    })
  }, 30_000)

  it('非 Git 目录的轮次操作静默降级为不可用，服务停止后拒绝后续分支查询', async () => {
    const { tempRoot, projectDir, service } = createReviewFixture()
    const nonGitDir = join(tempRoot, '非仓库')
    mkdirSync(nonGitDir)

    await service.begin(nonGitDir, '会话', 1)
    await service.end(nonGitDir, '会话', 1)
    expect(
      await service.review(nonGitDir, { comparison: 'turn', sessionId: '会话' }),
    ).toMatchObject({
      available: false,
    })

    service.dispose()
    await expect(service.branches(projectDir)).rejects.toThrow('已停止')
  })
})
