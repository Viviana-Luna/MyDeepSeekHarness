/**
 * 项目服务 Ripgrep 文件名索引与内容搜索单元测试（运行在 Vitest Node 进程）：
 * 验证文件名检索、最近打开排序、忽略目录过滤、大小写敏感搜索、上限部分索引、
 * 空与全忽略目录、失效重建 `markStale` 以及缺失二进制或权限异常时的降级提示；
 * 使用独立临时目录池，全部目录在 `afterEach` 中异步清理。
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rgPath } from '@vscode/ripgrep'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProjectAccessRegistry,
  callProjectService,
} from '../src/runtime/workspace/project-service.ts'
import { WorkspaceIndexService } from '../src/runtime/workspace/workspace-index-service.ts'
import { TempDirectoryPool, registerSingleProject } from './helpers/project-service-fixture.ts'

const tempPool = new TempDirectoryPool()

afterEach(async () => {
  await tempPool.cleanupAll()
})

describe('Ripgrep 工作区索引与内容检索', () => {
  it('建立文件名索引、优先排序最近打开文件、过滤忽略项并支持大小写敏感全文搜索', async () => {
    const root = tempPool.create('file-index')
    const projectDir = join(root, 'workspace')
    mkdirSync(join(projectDir, 'src', 'feature'), { recursive: true })
    mkdirSync(join(projectDir, 'node_modules', 'ignored-package'), { recursive: true })
    writeFileSync(join(projectDir, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(projectDir, 'ignored.txt'), '不进入索引')
    writeFileSync(join(projectDir, 'src', 'main.ts'), 'export const main = true\n')
    writeFileSync(
      join(projectDir, 'src', 'feature', 'MainPanel.tsx'),
      'export function MainPanel() {}\n',
    )
    writeFileSync(join(projectDir, 'README.md'), '# 项目\n')
    writeFileSync(join(projectDir, 'node_modules', 'ignored-package', 'index.js'), 'ignored')

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)
    const workspaceIndex = new WorkspaceIndexService(rgPath)

    try {
      expect(
        await callProjectService(
          registry,
          'buildFileIndex',
          { projectId: project.id, force: true },
          { workspaceIndex },
        ),
      ).toMatchObject({ phase: 'ready', fileCount: 4 })

      const queryMatches = (await callProjectService(
        registry,
        'queryFiles',
        { projectId: project.id, query: 'main' },
        { workspaceIndex },
      )) as { items: Array<{ relativePath: string }> }
      expect(queryMatches.items.map(item => item.relativePath)).toEqual([
        'src/main.ts',
        'src/feature/MainPanel.tsx',
      ])

      await callProjectService(
        registry,
        'readFile',
        { projectId: project.id, relativePath: 'README.md', trackRecent: true },
        { workspaceIndex },
      )
      const recentMatches = (await callProjectService(
        registry,
        'queryFiles',
        { projectId: project.id, query: '' },
        { workspaceIndex },
      )) as { items: Array<{ relativePath: string }> }
      expect(recentMatches.items[0]?.relativePath).toBe('README.md')
      expect(recentMatches.items.some(item => item.relativePath.includes('node_modules'))).toBe(
        false,
      )
      expect(recentMatches.items.some(item => item.relativePath === 'ignored.txt')).toBe(false)

      const insensitiveSearch = (await callProjectService(
        registry,
        'searchContent',
        { projectId: project.id, query: 'MAINPANEL', caseSensitive: false },
        { workspaceIndex },
      )) as { items: Array<{ relativePath: string; line: number; preview: string }> }
      expect(insensitiveSearch.items).toEqual([
        expect.objectContaining({
          relativePath: 'src/feature/MainPanel.tsx',
          line: 1,
          preview: 'export function MainPanel() {}',
        }),
      ])

      const sensitiveSearch = (await callProjectService(
        registry,
        'searchContent',
        { projectId: project.id, query: 'MAINPANEL', caseSensitive: true },
        { workspaceIndex },
      )) as { items: unknown[] }
      expect(sensitiveSearch.items).toEqual([])
    } finally {
      workspaceIndex.clear()
    }
  })

  it('正确处理上限部分索引、空与全忽略目录、markStale 失效重建及异常权限降级', async () => {
    const partialRoot = tempPool.create('partial-index')
    writeFileSync(join(partialRoot, 'a.txt'), 'a')
    writeFileSync(join(partialRoot, 'b.txt'), 'b')
    writeFileSync(join(partialRoot, 'c.txt'), 'c')
    const partialRegistry = new ProjectAccessRegistry()
    const partialProject = await registerSingleProject(partialRegistry, partialRoot)
    const cappedIndex = new WorkspaceIndexService(rgPath, { maxFiles: 2 })
    try {
      await expect(
        callProjectService(
          partialRegistry,
          'buildFileIndex',
          { projectId: partialProject.id },
          { workspaceIndex: cappedIndex },
        ),
      ).resolves.toMatchObject({
        phase: 'partial',
        fileCount: 2,
        message: expect.stringContaining('2 条上限'),
      })
    } finally {
      cappedIndex.clear()
    }

    const emptyRoot = tempPool.create('empty-index')
    const emptyDir = join(emptyRoot, 'empty')
    const ignoredOnlyDir = join(emptyRoot, 'only-ignored')
    mkdirSync(emptyDir)
    mkdirSync(join(ignoredOnlyDir, 'sub'), { recursive: true })
    mkdirSync(join(ignoredOnlyDir, '.git'), { recursive: true })
    mkdirSync(join(ignoredOnlyDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(ignoredOnlyDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(ignoredOnlyDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    const emptyRegistry = new ProjectAccessRegistry()
    const registered = await emptyRegistry.replaceFromSessionList({
      items: [
        { sessionId: '空项目', cwd: emptyDir, updatedAt: 100 },
        { sessionId: '忽略目录项目', cwd: ignoredOnlyDir, updatedAt: 200 },
      ],
    })
    const emptyProject = registered.find(item => item.name === 'empty')!
    const ignoredProject = registered.find(item => item.name === 'only-ignored')!
    const emptyIndex = new WorkspaceIndexService(rgPath)
    try {
      await expect(
        callProjectService(
          emptyRegistry,
          'buildFileIndex',
          { projectId: emptyProject.id },
          { workspaceIndex: emptyIndex },
        ),
      ).resolves.toEqual({ phase: 'ready', fileCount: 0 })
      await expect(
        callProjectService(
          emptyRegistry,
          'queryFiles',
          { projectId: emptyProject.id, query: '' },
          { workspaceIndex: emptyIndex },
        ),
      ).resolves.toEqual({ items: [], hasMore: false })
      await expect(
        callProjectService(
          emptyRegistry,
          'buildFileIndex',
          { projectId: ignoredProject.id },
          { workspaceIndex: emptyIndex },
        ),
      ).resolves.toEqual({ phase: 'ready', fileCount: 0 })
    } finally {
      emptyIndex.clear()
    }

    const staleRoot = tempPool.create('index-stale')
    writeFileSync(join(staleRoot, 'alpha.ts'), 'export const a = 1\n')
    const staleIndex = new WorkspaceIndexService(rgPath)
    try {
      await staleIndex.build('proj-1', staleRoot)
      expect((await staleIndex.query('proj-1', staleRoot, 'beta')).items).toHaveLength(0)

      writeFileSync(join(staleRoot, 'beta.ts'), 'export const b = 2\n')
      rmSync(join(staleRoot, 'alpha.ts'))
      staleIndex.markStale('proj-1')

      expect(
        (await staleIndex.query('proj-1', staleRoot, 'beta')).items.map(item => item.relativePath),
      ).toEqual(['beta.ts'])
      expect((await staleIndex.query('proj-1', staleRoot, 'alpha')).items).toHaveLength(0)
    } finally {
      staleIndex.clear()
    }

    const errorRoot = tempPool.create('error-index')
    const errorProjectDir = join(errorRoot, 'workspace')
    mkdirSync(errorProjectDir)
    const errorRegistry = new ProjectAccessRegistry()
    const errorProject = await registerSingleProject(errorRegistry, errorProjectDir)
    const missingBinaryIndex = new WorkspaceIndexService(join(errorRoot, 'missing-rg'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(
        callProjectService(
          errorRegistry,
          'buildFileIndex',
          { projectId: errorProject.id },
          { workspaceIndex: missingBinaryIndex },
        ),
      ).resolves.toEqual({
        phase: 'error',
        fileCount: 0,
        message: '无法建立项目文件索引，请检查项目目录权限后重试。',
      })

      if (
        process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        process.getuid() !== 0
      ) {
        const forbiddenDir = join(errorProjectDir, 'secret')
        mkdirSync(forbiddenDir)
        chmodSync(forbiddenDir, 0o000)
        const permIndex = new WorkspaceIndexService(rgPath)
        try {
          await expect(
            callProjectService(
              errorRegistry,
              'buildFileIndex',
              { projectId: errorProject.id },
              { workspaceIndex: permIndex },
            ),
          ).resolves.toEqual({
            phase: 'error',
            fileCount: 0,
            message: '无法建立项目文件索引，请检查项目目录权限后重试。',
          })
        } finally {
          chmodSync(forbiddenDir, 0o700)
          permIndex.clear()
        }
      }
    } finally {
      warnSpy.mockRestore()
      missingBinaryIndex.clear()
    }
  })
})
