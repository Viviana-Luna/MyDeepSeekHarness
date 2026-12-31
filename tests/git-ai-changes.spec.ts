/**
 * AI 提交变更采样单元测试（运行在 Vitest Node 进程）：
 * 在隔离临时 Git 仓库中校验差异采样范围、二进制与跨边界重命名排除、大小与内存预算上限，
 * 以及只读不污染真实 `.git/index` 与错误脱敏；全部临时目录在 `afterEach` 中清理。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureGitAiChanges } from '../src/runtime/workspace/git-ai-changes.ts'
import { captureGitAiSnapshot } from '../src/runtime/workspace/git-ai-snapshot.ts'
import { ProjectAccessRegistry } from '../src/runtime/workspace/project-service.ts'
import { runGitAiTest } from './git-ai-fixture.ts'

const FULL_SCOPE = { staged: true, working: true, untracked: true }
const tempRepoRoots: string[] = []

afterEach(() => {
  for (const root of tempRepoRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function createSampleRepo() {
  const repoDir = mkdtempSync(join(tmpdir(), 'mydsh-git-ai-'))
  tempRepoRoots.push(repoDir)

  const runGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true })

  runGit('init', '-q', '-b', 'main')
  runGit('config', 'user.name', '测试用户')
  runGit('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repoDir, 'tracked.txt'), '初始\n')
  writeFileSync(join(repoDir, '.gitignore'), 'ignored.txt\n')
  runGit('add', '.')
  runGit('commit', '-qm', '初始提交')

  const registry = new ProjectAccessRegistry()
  const [project] = await registry.replaceFromSessionList({ items: [{ cwd: repoDir }] })
  if (!project) {
    throw new Error('测试项目未能成功注册')
  }

  return { repoDir, runGit, registry, project }
}

async function sampleChanges(
  registry: ProjectAccessRegistry,
  projectId: string,
  scope = FULL_SCOPE,
) {
  const snapshot = await captureGitAiSnapshot(
    registry.resolveProjectDirectory(projectId),
    scope,
    runGitAiTest,
    new AbortController().signal,
  )
  return captureGitAiChanges(snapshot)
}

describe('AI 提交变更采样', () => {
  it('合并采样部分暂存、工作区修改与未跟踪文件，保持真实索引只读并跳过忽略文件', async () => {
    const { repoDir, runGit, registry, project } = await createSampleRepo()
    writeFileSync(join(repoDir, 'tracked.txt'), '已暂存\n')
    runGit('add', 'tracked.txt')
    writeFileSync(join(repoDir, 'tracked.txt'), '未暂存\n')
    writeFileSync(join(repoDir, 'new.txt'), '新文件\n')
    writeFileSync(join(repoDir, 'ignored.txt'), '不应发送\n')

    const originalIndex = readFileSync(join(repoDir, '.git', 'index'))
    const sampled = await sampleChanges(registry, project.id, FULL_SCOPE)

    expect(sampled.items.map(item => [item.relativePath, item.mode])).toEqual([
      ['tracked.txt', 'working'],
      ['new.txt', 'working'],
    ])
    expect(sampled.items[0]?.patch).toContain('+未暂存')
    expect(sampled.items[0]?.requiresWholeFile).toBe(true)
    expect(sampled.items[1]?.patch).toContain('+新文件')
    expect(new Set(sampled.items.map(item => item.id)).size).toBe(2)
    expect(JSON.stringify(sampled)).not.toContain('不应发送')
    expect(sampled.excluded).toEqual([])
    expect(readFileSync(join(repoDir, '.git', 'index')).equals(originalIndex)).toBe(true)
  })

  it('严格遵循勾选范围并将无法解析的二进制文件记入排除列表', async () => {
    const { repoDir, runGit, registry, project } = await createSampleRepo()
    writeFileSync(join(repoDir, 'tracked.txt'), '暂存内容\n')
    runGit('add', 'tracked.txt')
    writeFileSync(join(repoDir, 'new.bin'), Buffer.from([0, 1, 2, 3]))

    const sampled = await sampleChanges(registry, project.id, {
      staged: false,
      working: false,
      untracked: true,
    })

    expect(sampled.items).toEqual([])
    expect(sampled.excluded).toEqual([
      expect.objectContaining({ relativePath: 'new.bin', mode: 'working' }),
    ])
  })

  it('子目录项目仅采集自身边界内改动，并显式排除跨项目重命名文件', async () => {
    const { repoDir, runGit, registry } = await createSampleRepo()
    mkdirSync(join(repoDir, 'sub'))
    runGit('mv', 'tracked.txt', 'sub/renamed.txt')
    writeFileSync(join(repoDir, 'outside.txt'), '项目外内容\n')
    writeFileSync(join(repoDir, 'sub', 'inside.txt'), '项目内内容\n')

    const [subProject] = await registry.replaceFromSessionList({
      items: [{ cwd: join(repoDir, 'sub') }],
    })
    if (!subProject) {
      throw new Error('测试子项目未能成功注册')
    }

    const sampled = await sampleChanges(registry, subProject.id, FULL_SCOPE)

    expect(sampled.items.map(item => item.relativePath)).toEqual(['inside.txt'])
    expect(sampled.excluded).toEqual([
      expect.objectContaining({
        relativePath: 'renamed.txt',
        reason: '重命名（含跨项目移动）需要手动处理',
      }),
    ])
    expect(JSON.stringify(sampled)).not.toContain('项目外内容')
  })

  it('拦截超出 256 KiB 模型预算的补丁以及未授权项目标识', async () => {
    const { repoDir, registry, project } = await createSampleRepo()
    writeFileSync(join(repoDir, 'large.txt'), 'a'.repeat(280 * 1024))

    await expect(sampleChanges(registry, project.id, FULL_SCOPE)).rejects.toThrow(
      '超过大小上限 256 KiB',
    )
    await expect(sampleChanges(registry, '不属于项目的标识', FULL_SCOPE)).rejects.toThrow(
      '项目不在当前 MyDSH 工作区范围内',
    )
  })

  it('大文件小幅修改的写入快照不挤占模型差异预算，且真实索引保持不变', async () => {
    const { repoDir, runGit, registry, project } = await createSampleRepo()
    const baselineText = '保留的原始行\n'.repeat(30_000)
    writeFileSync(join(repoDir, 'tracked.txt'), baselineText)
    runGit('add', 'tracked.txt')
    runGit('commit', '-qm', '较大的基线文件')
    writeFileSync(join(repoDir, 'tracked.txt'), `${baselineText}新增一行\n`)

    const originalIndex = readFileSync(join(repoDir, '.git', 'index'))
    const sampled = await sampleChanges(registry, project.id)

    expect(sampled.items).toHaveLength(1)
    expect(Buffer.byteLength(JSON.stringify(sampled.items))).toBeLessThan(4096)
    expect(sampled.items[0]?.patch).toContain('+新增一行')
    expect(readFileSync(join(repoDir, '.git', 'index')).equals(originalIndex)).toBe(true)
  })

  it('允许超过 128 KiB 但未触及上限的正常补丁完整保留而不被截断', async () => {
    const { repoDir, registry, project } = await createSampleRepo()
    const largeText = `${'a'.repeat(160 * 1024)}末尾标记\n`
    writeFileSync(join(repoDir, 'new.txt'), largeText)

    const sampled = await sampleChanges(registry, project.id)

    expect(sampled.items).toHaveLength(1)
    expect(sampled.items[0]?.patch).toContain(`+${largeText}`)
    expect(sampled.excluded).toEqual([])
  })

  it('快照总内存达到 16 MiB 上限时立即中断后续文件的 diff 采集', async () => {
    const { repoDir } = await createSampleRepo()
    for (let index = 0; index < 9; index += 1) {
      writeFileSync(join(repoDir, `large-${String(index)}.txt`), 'a'.repeat(1024 * 1024))
    }

    let diffInvocations = 0
    await expect(
      captureGitAiSnapshot(
        repoDir,
        FULL_SCOPE,
        async command => {
          if (command.args[0] === 'diff') {
            diffInvocations += 1
          }
          return runGitAiTest(command)
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('本地提交快照超过 16 MiB')

    expect(diffInvocations).toBeLessThan(9)
  })

  it('单文件 diff 子进程异常时落入排除项并屏蔽原始错误信息', async () => {
    const { repoDir } = await createSampleRepo()
    writeFileSync(join(repoDir, 'tracked.txt'), '已修改\n')

    const snapshot = await captureGitAiSnapshot(
      repoDir,
      FULL_SCOPE,
      async command => {
        if (command.args[0] === 'diff') {
          throw new Error('原始异常带有私有配置')
        }
        return runGitAiTest(command)
      },
      new AbortController().signal,
    )

    expect(snapshot.items).toHaveLength(0)
    expect(snapshot.excluded[0]?.reason).toBe(
      '无法读取此文件的 Git 差异，请检查访问权限与 Git 配置后手动处理',
    )
  })
})
