/**
 * Git Worktree 共享校验与真 Git 仓库生命周期单测：
 * 覆盖路径段规范化、分支名注入拦截、porcelain 解析、默认路径创建、未提交改动保护与失效记录 prune。
 */
import { execFile } from 'node:child_process'
import { realpath as fsRealpath } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { GitWorktreeService } from '../src/runtime/workspace/git-worktree-service.ts'
import {
  parseGitWorktreePorcelain,
  parseWorktreeCreateRequest,
  slugifyWorktreeSegment,
  validateGitBranchName,
} from '../src/shared/git-worktree.ts'

const execFileAsync = promisify(execFile)
const realpath = promisify(fsRealpath.native)
const tempDirs: string[] = []

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], { cwd, windowsHide: true })
}

async function createTempGitRepo(): Promise<{
  readonly repoDir: string
  readonly worktreesRoot: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'mydsh-worktree-test-'))
  tempDirs.push(root)
  const repoDir = join(root, 'demo-repo')
  const worktreesRoot = join(root, 'worktrees')
  await runGit(root, ['init', '-b', 'main', repoDir])
  await runGit(repoDir, ['config', 'user.email', 'test@mydsh.local'])
  await runGit(repoDir, ['config', 'user.name', 'MyDSH Test'])
  await writeFile(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  await runGit(repoDir, ['add', 'README.md'])
  await runGit(repoDir, ['commit', '-m', 'init'])
  return { repoDir, worktreesRoot }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Git Worktree 共享契约校验与解析', () => {
  it('能规范化路径段并拦截危险分支名与 Windows 保留名', () => {
    expect(slugifyWorktreeSegment('feat/auth/login')).toBe('feat-auth-login')
    expect(slugifyWorktreeSegment('CON')).toBe('CON-wt')
    expect(validateGitBranchName('feat/worktree-15')).toBe('feat/worktree-15')
    expect(() => validateGitBranchName('-bad-flag')).toThrow(/命名规范/u)
    expect(() => validateGitBranchName('a..b')).toThrow(/命名规范/u)
    expect(() =>
      parseWorktreeCreateRequest({
        projectId: 'p1',
        mode: 'pr-ref',
        branch: '',
        prNumber: -1,
      }),
    ).toThrow(/PR 编号/u)
  })

  it('能解析 porcelain 输出中的分支、锁定与失效标记', () => {
    const output = [
      'worktree /repo/main',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/wt-feature',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/feat/ui',
      'locked manual lock',
      '',
      'worktree /repo/wt-gone',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
    ].join('\n')
    const parsed = parseGitWorktreePorcelain(output)
    expect(parsed).toHaveLength(3)
    expect(parsed[0]?.branch).toBe('main')
    expect(parsed[1]?.locked).toBe(true)
    expect(parsed[1]?.lockReason).toBe('manual lock')
    expect(parsed[2]?.branch).toBeNull()
    expect(parsed[2]?.prunable).toBe(true)
  })
})

describe('GitWorktreeService 真 Git 仓库全流程', () => {
  it('在非 Git 目录安静降级，并在 Git 仓库完成创建、脏改动拦截、强制移除与 prune', async () => {
    const plainDir = await mkdtemp(join(tmpdir(), 'mydsh-plain-dir-'))
    tempDirs.push(plainDir)
    const { repoDir, worktreesRoot } = await createTempGitRepo()
    const service = new GitWorktreeService({ worktreesRoot })

    try {
      const nonGit = await service.list(plainDir, { projectName: 'Plain' })
      expect(nonGit.available).toBe(false)

      const initial = await service.list(repoDir, { projectName: 'DemoApp' })
      expect(initial.available).toBe(true)
      expect(initial.currentBranch).toBe('main')
      expect(initial.worktrees).toHaveLength(1)
      expect(initial.worktrees[0]?.isMain).toBe(true)

      const created = await service.create(
        repoDir,
        {
          projectId: 'p1',
          mode: 'new-branch',
          branch: 'feat/worktree-panel',
          baseRef: 'main',
        },
        'DemoApp',
      )
      expect(created.branch).toBe('feat/worktree-panel')
      expect(created.isMain).toBe(false)
      expect(resolve(created.path).toLowerCase()).toBe(
        resolve(
          join(await realpath(worktreesRoot), 'DemoApp', 'feat-worktree-panel'),
        ).toLowerCase(),
      )

      // 不能移除主仓库，也不能把 .git 内部作为目标目录
      await expect(service.remove(repoDir, initial.worktrees[0]!.path, true)).rejects.toThrow(
        /主仓库/u,
      )
      await expect(
        service.create(repoDir, {
          projectId: 'p1',
          mode: 'new-branch',
          branch: 'feat/bad-path',
          customPath: join(repoDir, '.git', 'oops'),
        }),
      ).rejects.toThrow(/\.git/u)

      // 写入未提交改动后，默认移除必须拦截并返回 requiresForce
      await writeFile(join(created.path, 'dirty.txt'), 'unsaved change\n', 'utf8')
      const blocked = await service.remove(repoDir, created.path, false)
      expect(blocked.removed).toBe(false)
      expect(blocked.requiresForce).toBe(true)
      expect(blocked.dirtyCount).toBeGreaterThan(0)

      // 显式确认强制移除后成功清理
      const forced = await service.remove(repoDir, created.path, true)
      expect(forced.removed).toBe(true)

      // 再创建一个 Worktree 后手动删目录，验证 prune 能回收失效记录
      const stale = await service.create(
        repoDir,
        {
          projectId: 'p1',
          mode: 'new-branch',
          branch: 'feat/stale-prune',
        },
        'DemoApp',
      )
      await rm(stale.path, { recursive: true, force: true })
      const pruned = await service.prune(repoDir)
      expect(pruned.prunedCount).toBeGreaterThanOrEqual(1)
    } finally {
      service.dispose()
    }
  })
})
