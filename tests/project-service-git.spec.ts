/**
 * 项目服务 Git 读取与写操作单元测试（运行在 Vitest Node 进程）：
 * 在隔离临时 Git 仓库中校验工作区摘要、文件与提交 Diff、暂存/取消暂存、提交创建、
 * 合并冲突下批量取消暂存的 revision 复核与锁保护、子目录项目路径边界、重命名/删除/二进制降级，
 * 以及非 Git 目录降级；全部临时目录在 `afterEach` 中异步清理。
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ProjectAccessRegistry,
  callProjectService,
  type GitCommitDetail,
  type GitGraphCommit,
  type GitProjectSummary,
} from '../src/runtime/workspace/project-service.ts'
import {
  TempDirectoryPool,
  initTestGitRepo,
  registerSingleProject,
  runProjectGit,
} from './helpers/project-service-fixture.ts'

const tempPool = new TempDirectoryPool()

afterEach(async () => {
  await tempPool.cleanupAll()
})

describe('项目服务 Git 摘要、暂存、提交图与边界防护', () => {
  it('支持完整工作区摘要、暂存/取消暂存、Diff、提交图详情以及创建新提交', async () => {
    const root = tempPool.create('git')
    const projectDir = join(root, 'workspace')
    const srcDir = join(projectDir, 'src')
    mkdirSync(srcDir, { recursive: true })
    await initTestGitRepo(projectDir)

    writeFileSync(join(srcDir, 'main.ts'), 'const value = 1\nconst obsolete = true\n')
    await runProjectGit(projectDir, ['add', 'src/main.ts'])
    await runProjectGit(projectDir, ['commit', '-m', '初始提交'])

    writeFileSync(join(srcDir, 'main.ts'), 'const value = 2\nconst added = true\n')
    writeFileSync(join(projectDir, 'notes.txt'), '未跟踪说明\n')
    mkdirSync(join(projectDir, 'performance'))
    writeFileSync(join(projectDir, 'performance', 'report.txt'), '性能说明\n')

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    const initialSummary = (await callProjectService(registry, 'gitSummary', {
      projectId: project.id,
    })) as GitProjectSummary
    expect(initialSummary).toMatchObject({
      available: true,
      branch: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
      additions: 2,
      deletions: 2,
    })
    expect(initialSummary.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'src/main.ts',
          workingTreeStatus: 'M',
          additions: 2,
          deletions: 2,
        }),
        expect.objectContaining({
          relativePath: 'notes.txt',
          workingTreeStatus: '?',
          staged: false,
        }),
        expect.objectContaining({
          relativePath: 'performance/report.txt',
          workingTreeStatus: '?',
        }),
      ]),
    )
    expect(initialSummary.files.some(file => file.relativePath === 'performance/')).toBe(false)

    const workingDiff = (await callProjectService(registry, 'gitDiff', {
      projectId: project.id,
      relativePath: 'src/main.ts',
      mode: 'working',
    })) as { relativePath: string; mode: string; patch: string; truncated: boolean }
    expect(workingDiff).toMatchObject({
      relativePath: 'src/main.ts',
      mode: 'working',
      truncated: false,
    })
    expect(workingDiff.patch).toContain('diff --git a/src/main.ts b/src/main.ts')
    expect(workingDiff.patch).toContain('-const value = 1')
    expect(workingDiff.patch).toContain('+const value = 2')

    await callProjectService(registry, 'gitStage', {
      projectId: project.id,
      relativePaths: ['src/main.ts'],
    })
    writeFileSync(
      join(srcDir, 'main.ts'),
      'const value = 2\nconst added = true\nconst later = true\n',
    )

    const mixedSummary = (await callProjectService(registry, 'gitSummary', {
      projectId: project.id,
    })) as GitProjectSummary
    expect(mixedSummary.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'src/main.ts',
          indexStatus: 'M',
          workingTreeStatus: 'M',
          stagedAdditions: 2,
          stagedDeletions: 2,
          workingAdditions: 1,
          workingDeletions: 0,
        }),
        expect.objectContaining({ relativePath: 'notes.txt', workingTreeStatus: '?' }),
      ]),
    )

    await expect(
      callProjectService(registry, 'gitDiff', {
        projectId: project.id,
        relativePath: 'src/main.ts',
        mode: 'staged',
      }),
    ).resolves.toMatchObject({
      relativePath: 'src/main.ts',
      mode: 'staged',
      patch: expect.stringContaining('+const value = 2'),
    })

    const unstagedOne = (await callProjectService(registry, 'gitUnstage', {
      projectId: project.id,
      relativePaths: ['src/main.ts'],
    })) as GitProjectSummary
    expect(unstagedOne.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'src/main.ts',
          indexStatus: '.',
          workingTreeStatus: 'M',
        }),
      ]),
    )
    expect(readFileSync(join(srcDir, 'main.ts'), 'utf8')).toContain('const value = 2')

    const stagedAll = (await callProjectService(registry, 'gitStage', {
      projectId: project.id,
      all: true,
    })) as GitProjectSummary
    expect(
      stagedAll.files.every(file => file.indexStatus !== '.' && file.indexStatus !== '?'),
    ).toBe(true)

    const unstagedAll = (await callProjectService(registry, 'gitUnstage', {
      projectId: project.id,
      all: true,
    })) as GitProjectSummary
    expect(unstagedAll.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'src/main.ts',
          indexStatus: '.',
          workingTreeStatus: 'M',
        }),
        expect.objectContaining({
          relativePath: 'notes.txt',
          indexStatus: '?',
          workingTreeStatus: '?',
        }),
      ]),
    )

    const graph = (await callProjectService(registry, 'gitGraph', {
      projectId: project.id,
    })) as GitGraphCommit[]
    expect(graph).toHaveLength(1)
    expect(graph[0]).toMatchObject({ subject: '初始提交', author: '测试用户', parents: [] })
    expect(graph[0]?.hash).toMatch(/^[a-f0-9]{40}$/u)
    expect(graph[0]?.shortHash).toMatch(/^[a-f0-9]+$/u)
    expect(graph[0]?.time).toEqual(expect.any(Number))

    const detail = (await callProjectService(registry, 'gitCommit', {
      projectId: project.id,
      commitHash: graph[0]?.hash,
    })) as GitCommitDetail
    expect(detail).toMatchObject({ hash: graph[0]?.hash, subject: '初始提交' })
    expect(detail.files).toEqual([
      expect.objectContaining({
        relativePath: 'src/main.ts',
        status: 'A',
        additions: 2,
        deletions: 0,
      }),
    ])

    await expect(
      callProjectService(registry, 'gitCommitFileDiff', {
        projectId: project.id,
        commitHash: graph[0]?.hash,
        relativePath: 'src/main.ts',
      }),
    ).resolves.toMatchObject({
      commitHash: graph[0]?.hash,
      relativePath: 'src/main.ts',
      mode: 'commit',
      patch: expect.stringContaining('diff --git a/src/main.ts b/src/main.ts'),
    })

    await callProjectService(registry, 'gitStage', {
      projectId: project.id,
      relativePaths: ['src/main.ts'],
    })
    const created = (await callProjectService(registry, 'gitCreateCommit', {
      projectId: project.id,
      message: '更新主逻辑',
    })) as { commitHash: string; summary: GitProjectSummary; graph: GitGraphCommit[] }
    expect(created.commitHash).toMatch(/^[a-f0-9]{40}$/u)
    expect(created.graph[0]).toMatchObject({ hash: created.commitHash, subject: '更新主逻辑' })
    expect(created.summary.files.map(file => file.relativePath)).toEqual([
      'notes.txt',
      'performance/report.txt',
    ])
    expect(await runProjectGit(projectDir, ['show', '-s', '--format=%s', 'HEAD'])).toBe(
      '更新主逻辑\n',
    )
  })

  it('批量取消暂存校验 statusRevision 与索引锁，并完整保留未解决合并冲突与重命名工作区内容', async () => {
    const repoRoot = tempPool.create('git-unstage-conflict')
    const conflictPath = join(repoRoot, 'conflict.txt')
    await initTestGitRepo(repoRoot)

    writeFileSync(conflictPath, '共同内容\n')
    writeFileSync(join(repoRoot, 'old.txt'), '用于测试重命名的内容\n')
    await runProjectGit(repoRoot, ['add', '.'])
    await runProjectGit(repoRoot, ['commit', '-m', '初始提交'])

    await runProjectGit(repoRoot, ['switch', '-c', 'side'])
    writeFileSync(conflictPath, '另一侧内容\n')
    await runProjectGit(repoRoot, ['commit', '-am', '另一侧修改'])

    await runProjectGit(repoRoot, ['switch', 'main'])
    writeFileSync(conflictPath, '当前内容\n')
    await runProjectGit(repoRoot, ['commit', '-am', '当前侧修改'])
    await expect(runProjectGit(repoRoot, ['merge', 'side'])).rejects.toMatchObject({ code: 1 })

    const unmergedBefore = await runProjectGit(repoRoot, ['ls-files', '-u', '-z'])
    const conflictTextBefore = readFileSync(conflictPath, 'utf8')
    expect(unmergedBefore).not.toBe('')
    await runProjectGit(repoRoot, ['mv', 'old.txt', 'new.txt'])

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, repoRoot)
    const basePayload = { projectId: project.id }
    const readSummary = () =>
      callProjectService(registry, 'gitSummary', basePayload) as Promise<GitProjectSummary>

    const staleSummary = await readSummary()
    writeFileSync(join(repoRoot, 'later.txt'), '确认后才暂存\n')
    await runProjectGit(repoRoot, ['add', 'later.txt'])

    const indexPath = join(repoRoot, '.git', 'index')
    const indexBytesBefore = readFileSync(indexPath)

    await expect(
      callProjectService(registry, 'gitUnstage', {
        ...basePayload,
        all: true,
        expectedStatusRevision: staleSummary.statusRevision,
      }),
    ).rejects.toThrow('Git 状态已变化')
    await expect(
      callProjectService(registry, 'gitUnstage', {
        ...basePayload,
        relativePaths: ['conflict.txt'],
      }),
    ).rejects.toThrow('未解决的 Git 冲突')
    expect(readFileSync(indexPath)).toEqual(indexBytesBefore)

    const currentSummary = await readSummary()
    const lockPath = `${indexPath}.lock`
    writeFileSync(lockPath, '其他进程持有的索引锁')
    await expect(
      callProjectService(registry, 'gitUnstage', {
        ...basePayload,
        all: true,
        expectedStatusRevision: currentSummary.statusRevision,
      }),
    ).rejects.toThrow('Git 索引正被其他进程占用')
    expect(readFileSync(lockPath, 'utf8')).toBe('其他进程持有的索引锁')
    rmSync(lockPath)

    const afterUnstage = (await callProjectService(registry, 'gitUnstage', {
      ...basePayload,
      all: true,
      expectedStatusRevision: currentSummary.statusRevision,
    })) as GitProjectSummary

    expect(afterUnstage.files.filter(file => file.staged && !file.conflict)).toEqual([])
    expect(afterUnstage.files.find(file => file.relativePath === 'conflict.txt')?.conflict).toBe(
      true,
    )
    expect(await runProjectGit(repoRoot, ['ls-files', '-u', '-z'])).toBe(unmergedBefore)
    expect(readFileSync(conflictPath, 'utf8')).toBe(conflictTextBefore)
    expect(readFileSync(join(repoRoot, 'new.txt'), 'utf8')).toBe('用于测试重命名的内容\n')
    expect(readFileSync(join(repoRoot, 'later.txt'), 'utf8')).toBe('确认后才暂存\n')
    expect(
      readdirSync(join(repoRoot, '.git')).filter(name =>
        /^mydsh-unstage-|^index\.lock$/u.test(name),
      ),
    ).toEqual([])
  })

  it('子目录项目严格限定相对路径与暂存范围，阻断 pathspec 逃逸到父目录', async () => {
    const repoRoot = tempPool.create('git-subdirectory')
    const subDir = join(repoRoot, 'sub')
    mkdirSync(subDir)
    await initTestGitRepo(repoRoot)

    writeFileSync(join(repoRoot, 'outside.txt'), '原内容\n')
    writeFileSync(join(subDir, 'inside.txt'), '原内容\n')
    await runProjectGit(repoRoot, ['add', '.'])
    await runProjectGit(repoRoot, ['commit', '-m', '初始提交'])

    writeFileSync(join(repoRoot, 'outside.txt'), '项目外内容\n')
    writeFileSync(join(subDir, 'inside.txt'), '项目内内容\n')

    const registry = new ProjectAccessRegistry()
    const subProject = await registerSingleProject(registry, subDir)
    const basePayload = { projectId: subProject.id }

    const summary = (await callProjectService(
      registry,
      'gitSummary',
      basePayload,
    )) as GitProjectSummary
    expect(summary.files.map(file => file.relativePath)).toEqual(['inside.txt'])
    expect(summary).toMatchObject({ additions: 1, deletions: 1 })

    await expect(
      callProjectService(registry, 'gitDiff', {
        ...basePayload,
        relativePath: 'inside.txt',
        mode: 'working',
      }),
    ).resolves.toMatchObject({ patch: expect.stringContaining('+项目内内容') })

    await expect(
      callProjectService(registry, 'gitDiff', {
        ...basePayload,
        relativePath: ':(top)outside.txt',
        mode: 'working',
      }),
    ).resolves.toMatchObject({ patch: expect.not.stringContaining('项目外内容') })

    await callProjectService(registry, 'gitStage', {
      ...basePayload,
      relativePaths: ['inside.txt'],
    })
    expect(await runProjectGit(repoRoot, ['diff', '--cached', '--name-only'])).toBe(
      'sub/inside.txt\n',
    )

    const headHash = (await runProjectGit(repoRoot, ['rev-parse', 'HEAD'])).trim()
    const detail = (await callProjectService(registry, 'gitCommit', {
      ...basePayload,
      commitHash: headHash,
    })) as GitCommitDetail
    expect(detail.files.map(file => file.relativePath)).toEqual(['inside.txt'])

    await expect(
      callProjectService(registry, 'gitCommitFileDiff', {
        ...basePayload,
        commitHash: headHash,
        relativePath: 'inside.txt',
      }),
    ).resolves.toMatchObject({
      patch: expect.stringContaining('diff --git a/inside.txt b/inside.txt'),
    })
  })

  it('拦截越界暂存路径、空白提交消息和空暂存区提交', async () => {
    const root = tempPool.create('git-write-boundary')
    const projectDir = join(root, 'workspace')
    mkdirSync(projectDir)
    await initTestGitRepo(projectDir)
    writeFileSync(join(projectDir, 'README.md'), '初始内容\n')
    await runProjectGit(projectDir, ['add', 'README.md'])
    await runProjectGit(projectDir, ['commit', '-m', '初始提交'])

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    await expect(
      callProjectService(registry, 'gitStage', {
        projectId: project.id,
        relativePaths: ['../outside.txt'],
      }),
    ).rejects.toThrow('项目相对路径必须位于项目目录内')
    await expect(
      callProjectService(registry, 'gitCreateCommit', { projectId: project.id, message: '   ' }),
    ).rejects.toThrow('请输入 Git 提交消息')
    await expect(
      callProjectService(registry, 'gitCreateCommit', {
        projectId: project.id,
        message: '不应创建',
      }),
    ).rejects.toThrow('暂存区没有可提交的变更')
    expect(await runProjectGit(projectDir, ['rev-list', '--count', 'HEAD'])).toBe('1\n')
  })

  it('准确标注重命名、删除与二进制文件 Diff 降级，并对非 Git 目录返回不可用状态', async () => {
    const root = tempPool.create('git-edge-files')
    const projectDir = join(root, 'workspace')
    mkdirSync(projectDir)
    await initTestGitRepo(projectDir)

    writeFileSync(join(projectDir, '旧名称.txt'), '重命名内容\n')
    writeFileSync(join(projectDir, '待删除.txt'), '删除内容\n')
    writeFileSync(join(projectDir, '图像.bin'), Buffer.from([0, 1, 2, 3]))
    await runProjectGit(projectDir, ['add', '.'])
    await runProjectGit(projectDir, ['commit', '-m', '准备边界文件'])

    await runProjectGit(projectDir, ['mv', '旧名称.txt', '新名称.txt'])
    rmSync(join(projectDir, '待删除.txt'))
    writeFileSync(join(projectDir, '图像.bin'), Buffer.from([0, 1, 2, 4]))
    writeFileSync(join(projectDir, '未跟踪.bin'), Buffer.from([0, 8, 9]))

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    const summary = (await callProjectService(registry, 'gitSummary', {
      projectId: project.id,
    })) as GitProjectSummary
    expect(summary.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: '新名称.txt',
          originalPath: '旧名称.txt',
          indexStatus: 'R',
          binary: false,
        }),
        expect.objectContaining({
          relativePath: '待删除.txt',
          workingTreeStatus: 'D',
          binary: false,
        }),
        expect.objectContaining({ relativePath: '图像.bin', workingTreeStatus: 'M', binary: true }),
      ]),
    )

    await expect(
      callProjectService(registry, 'gitDiff', {
        projectId: project.id,
        relativePath: '待删除.txt',
        mode: 'working',
      }),
    ).resolves.toMatchObject({
      presentation: 'text',
      patch: expect.stringContaining('deleted file mode'),
    })
    await expect(
      callProjectService(registry, 'gitDiff', {
        projectId: project.id,
        relativePath: '图像.bin',
        mode: 'working',
      }),
    ).resolves.toMatchObject({
      presentation: 'binary',
      patch: '',
      message: '这是二进制文件，桌面端不生成文本 Diff。',
    })
    await expect(
      callProjectService(registry, 'gitDiff', {
        projectId: project.id,
        relativePath: '未跟踪.bin',
        mode: 'working',
      }),
    ).resolves.toMatchObject({
      presentation: 'binary',
      patch: '',
      message: '这是二进制或非 UTF-8 文件，桌面端不生成文本 Diff。',
    })

    const nonGitRoot = tempPool.create('not-git')
    const nonGitDir = join(nonGitRoot, 'workspace')
    mkdirSync(nonGitDir)
    const nonGitRegistry = new ProjectAccessRegistry()
    const nonGitProject = await registerSingleProject(nonGitRegistry, nonGitDir)

    await expect(
      callProjectService(nonGitRegistry, 'gitSummary', { projectId: nonGitProject.id }),
    ).resolves.toEqual({
      available: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
      additions: 0,
      deletions: 0,
      message: '当前项目不是可读取的 Git 工作区',
    })
    await expect(
      callProjectService(nonGitRegistry, 'gitGraph', { projectId: nonGitProject.id }),
    ).resolves.toEqual([])
  })
})
