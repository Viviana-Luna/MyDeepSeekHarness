/**
 * 项目访问注册表、工作区基线与文件读写单元测试（运行在 Vitest Node 进程）：
 * 校验目录规范化聚合、工作区基线同步与撤销保护、文件浏览/读取/原子 revision 保存/冲突覆盖、
 * 符号链接越界拦截以及大文件保存；使用独立临时目录池，全部在 `afterEach` 中异步清理。
 */
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { rgPath } from '@vscode/ripgrep'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MydshWorkspace } from '../src/runtime/workspace/index.ts'
import {
  ProjectAccessRegistry,
  callProjectService,
  type ProjectDirectoryEntry,
  type ProjectFile,
  type ProjectFileWriteResult,
} from '../src/runtime/workspace/project-service.ts'
import { TempDirectoryPool, registerSingleProject } from './helpers/project-service-fixture.ts'

const tempPool = new TempDirectoryPool()

afterEach(async () => {
  await tempPool.cleanupAll()
})

describe('项目访问注册表与工作区基线', () => {
  it('按规范路径聚合真实会话目录、过滤无效条目并支持大批量会话计数', async () => {
    const root = tempPool.create('registry')
    const realProjectDir = join(root, '真实项目')
    const aliasDir = join(root, '项目别名')
    const plainFile = join(root, '不是目录.txt')
    mkdirSync(realProjectDir)
    // Windows 非特权账户以 junction 模拟目录别名，lstat 仍识别为符号链接。
    symlinkSync(realProjectDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(plainFile, '普通文件')

    const registry = new ProjectAccessRegistry()
    const projects = await registry.replaceFromSessionList({
      items: [
        { sessionId: '一', cwd: realProjectDir, updatedAt: 20 },
        { sessionId: '二', cwd: aliasDir, updatedAt: 80 },
        { sessionId: '相对路径', cwd: 'relative/project', updatedAt: 100 },
        { sessionId: '不存在', cwd: join(root, 'missing'), updatedAt: 100 },
        { sessionId: '普通文件', cwd: plainFile, updatedAt: 100 },
        { sessionId: '无目录字段', updatedAt: 100 },
        null,
      ],
    })

    expect(projects).toHaveLength(1)
    expect(projects[0]).toMatchObject({
      cwd: realpathSync.native(realProjectDir),
      name: '真实项目',
      sessionCount: 2,
      lastActivity: 80,
    })
    expect(projects[0]?.id).toMatch(/^[a-f0-9]{24}$/u)
    expect(registry.list()).toEqual(projects)
    expect(() => registry.require('renderer-自报项目')).toThrow('项目不在当前 MyDSH 工作区范围内')

    const secondDir = join(root, '第二个项目')
    mkdirSync(secondDir)
    const expanded = await registry.replaceFromSessionList({
      items: [
        ...Array.from({ length: 256 }, (_, idx) => ({
          sessionId: String(idx),
          cwd: realProjectDir,
        })),
        { sessionId: '第二个项目会话', cwd: secondDir },
      ],
    })
    expect(expanded).toHaveLength(2)
    expect(expanded.find(item => item.name === '真实项目')?.sessionCount).toBe(256)
  })

  it('MydshWorkspace 合并已授权目录与会话、支持大文本保存与删除报错，清空后立即撤销授权', async () => {
    const root = tempPool.create('runtime-workspace')
    const readmePath = join(root, 'README.md')
    const largePath = join(root, 'large.ts')
    writeFileSync(readmePath, '运行时项目\n')
    writeFileSync(largePath, 'export const a = 1\n')

    const workspace = new MydshWorkspace(rgPath)
    try {
      const [project] = await workspace.sync({ items: [] }, [root])
      expect(project?.sessionCount).toBe(0)

      await expect(
        workspace.call(project!.id, 'readFile', { relativePath: 'README.md' }),
      ).resolves.toMatchObject({ kind: 'text', content: '运行时项目\n' })

      const syncedWithSession = await workspace.sync({ items: [{ cwd: root, updatedAt: 10 }] }, [
        root,
      ])
      expect(syncedWithSession).toMatchObject([
        { id: project!.id, sessionCount: 1, lastActivity: 10 },
      ])

      await expect(workspace.resolveDroppedFiles(project!.id, [readmePath])).resolves.toEqual([
        { path: 'README.md', kind: 'file' },
      ])

      const initialLarge = (await workspace.call(project!.id, 'readFile', {
        relativePath: 'large.ts',
      })) as ProjectFile
      if (initialLarge.kind !== 'text') throw new Error('大文本被误判为图片')

      const largeBody = `// ${'x'.repeat(200 * 1024)}\n`
      const savedLarge = (await workspace.call(project!.id, 'writeFile', {
        relativePath: 'large.ts',
        content: largeBody,
        expectedRevision: initialLarge.revision,
      })) as ProjectFileWriteResult
      expect(savedLarge.status).toBe('saved')
      expect(readFileSync(largePath, 'utf8')).toBe(largeBody)

      rmSync(largePath)
      const latestRevision =
        savedLarge.status === 'saved' ? savedLarge.file.revision : initialLarge.revision
      await expect(
        workspace.call(project!.id, 'writeFile', {
          relativePath: 'large.ts',
          content: 'after-delete\n',
          expectedRevision: latestRevision,
        }),
      ).rejects.toThrow('目标文件已从磁盘删除，无法直接保存')

      workspace.clear()
      await expect(
        workspace.call(project!.id, 'readFile', { relativePath: 'README.md' }),
      ).rejects.toThrow('项目不在当前 MyDSH 工作区范围内')
    } finally {
      workspace.dispose()
    }
  })

  it('清空工作区时中止在途目录扫描，防止旧同步重新授予已撤销权限', async () => {
    const root = tempPool.create('runtime-workspace-cancel')
    const workspace = new MydshWorkspace(rgPath)
    const pendingSync = workspace.sync({ items: [{ cwd: root }] })
    workspace.clear()

    await expect(pendingSync).rejects.toThrow('项目基线已失效')
    expect(workspace.registry.list()).toEqual([])
  })
})

describe('项目目录浏览、文本/图片读取与原子保存', () => {
  it('列出项目目录并跳过 .git，读取语言元数据、支持拖放解析与文件管理器定位', async () => {
    const root = tempPool.create('files')
    const projectDir = join(root, 'workspace')
    const srcDir = join(projectDir, 'src')
    const outsideDir = join(root, 'outside')
    const outsideFile = join(outsideDir, 'outside.txt')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(join(projectDir, '.git'))
    mkdirSync(outsideDir)

    writeFileSync(join(projectDir, 'README.md'), '第一行\n第二行\n')
    writeFileSync(join(srcDir, 'main.ts'), 'export const answer = 42\n')
    writeFileSync(join(srcDir, 'AuditService.kt'), 'class AuditService\n')
    writeFileSync(outsideFile, '项目外文件')

    if (process.platform === 'win32') {
      symlinkSync(outsideDir, join(projectDir, '外部链接.txt'), 'junction')
    } else {
      symlinkSync(outsideFile, join(projectDir, '外部链接.txt'))
    }

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    const listing = (await callProjectService(registry, 'listDirectory', {
      projectId: project.id,
      relativePath: '',
    })) as { relativePath: string; entries: ProjectDirectoryEntry[]; truncated: boolean }
    expect(listing).toEqual({
      relativePath: '',
      truncated: false,
      entries: [
        { name: 'src', relativePath: 'src', kind: 'directory' },
        expect.objectContaining({ name: 'README.md', relativePath: 'README.md', kind: 'file' }),
        { name: '外部链接.txt', relativePath: '外部链接.txt', kind: 'symlink' },
      ],
    })
    expect(listing.entries.map(entry => entry.name)).not.toContain('.git')

    const tsFile = (await callProjectService(registry, 'readFile', {
      projectId: project.id,
      relativePath: 'src/main.ts',
    })) as ProjectFile
    expect(tsFile).toEqual({
      kind: 'text',
      relativePath: 'src/main.ts',
      content: 'export const answer = 42\n',
      revision: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      byteLength: Buffer.byteLength('export const answer = 42\n'),
      lineCount: 2,
      language: 'typescript',
    })

    const ktFile = (await callProjectService(registry, 'readFile', {
      projectId: project.id,
      relativePath: 'src/AuditService.kt',
    })) as ProjectFile
    if (ktFile.kind !== 'text') throw new Error('Kotlin 文件被错误识别为图片')
    expect(ktFile.language).toBe('kotlin')

    await expect(
      registry.resolveDroppedFiles(project.id, [
        join(srcDir, 'main.ts'),
        join(projectDir, 'README.md'),
      ]),
    ).resolves.toEqual([
      { path: 'src/main.ts', kind: 'file' },
      { path: 'README.md', kind: 'file' },
    ])

    const revealInFileManager = vi.fn()
    await expect(
      callProjectService(
        registry,
        'revealInFinder',
        { projectId: project.id },
        { revealInFileManager },
      ),
    ).resolves.toEqual({ revealed: true })
    expect(revealInFileManager).toHaveBeenCalledWith(realpathSync.native(projectDir))
  })

  it('放行大于 2 MiB 的合法图片查看，同时对超大文本强制 2 MiB 限制', async () => {
    const root = tempPool.create('large-image')
    const projectDir = join(root, 'workspace')
    mkdirSync(projectDir)

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII=',
      'base64',
    )
    const oversizedPng = Buffer.concat([tinyPng, Buffer.alloc(2 * 1024 * 1024)])
    writeFileSync(join(projectDir, '大图.png'), oversizedPng)
    writeFileSync(join(projectDir, '大文本.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    await expect(
      callProjectService(registry, 'readFile', { projectId: project.id, relativePath: '大图.png' }),
    ).resolves.toEqual({
      kind: 'image',
      relativePath: '大图.png',
      mediaType: 'image/png',
      base64: oversizedPng.toString('base64'),
      byteLength: oversizedPng.byteLength,
    })
    await expect(
      callProjectService(registry, 'readFile', {
        projectId: project.id,
        relativePath: '大文本.txt',
      }),
    ).rejects.toThrow('文件超过内置查看器的 2 MiB 上限')
  })

  it('基于 revision 原子写回文本并保留权限位，外部变更时返回冲突且允许显式覆盖', async () => {
    const root = tempPool.create('file-write')
    const projectDir = join(root, 'workspace')
    mkdirSync(projectDir)
    const targetPath = join(projectDir, 'notes.txt')
    writeFileSync(targetPath, '初始内容\n', { mode: 0o640 })

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)
    const initial = (await callProjectService(registry, 'readFile', {
      projectId: project.id,
      relativePath: 'notes.txt',
    })) as ProjectFile
    if (initial.kind !== 'text') throw new Error('文本文件被错误识别为图片')

    const saved = (await callProjectService(registry, 'writeFile', {
      projectId: project.id,
      relativePath: 'notes.txt',
      content: '桌面保存\n',
      expectedRevision: initial.revision,
    })) as ProjectFileWriteResult
    if (saved.status !== 'saved') throw new Error('正常保存被错误识别为冲突')
    expect(saved.file.content).toBe('桌面保存\n')
    expect(saved.file.revision).not.toBe(initial.revision)
    expect(readFileSync(targetPath, 'utf8')).toBe('桌面保存\n')
    if (process.platform !== 'win32') {
      expect(statSync(targetPath).mode & 0o777).toBe(0o640)
    }
    expect(readdirSync(projectDir).some(name => name.includes('.mydsh-'))).toBe(false)

    writeFileSync(targetPath, '外部修改\n', { mode: 0o640 })
    const conflict = (await callProjectService(registry, 'writeFile', {
      projectId: project.id,
      relativePath: 'notes.txt',
      content: '本地草稿\n',
      expectedRevision: saved.file.revision,
    })) as ProjectFileWriteResult
    expect(conflict).toMatchObject({ status: 'conflict', relativePath: 'notes.txt' })
    expect(readFileSync(targetPath, 'utf8')).toBe('外部修改\n')
    if (conflict.status !== 'conflict') throw new Error('外部修改没有形成冲突')

    const forced = (await callProjectService(registry, 'writeFile', {
      projectId: project.id,
      relativePath: 'notes.txt',
      content: '本地草稿\n',
      expectedRevision: saved.file.revision,
      overwriteRevision: conflict.currentRevision,
    })) as ProjectFileWriteResult
    expect(forced.status).toBe('saved')
    expect(readFileSync(targetPath, 'utf8')).toBe('本地草稿\n')
  })

  it('拦截父目录穿越、绝对路径、越界符号链接以及项目外拖放文件', async () => {
    const root = tempPool.create('boundary')
    const projectDir = join(root, 'workspace')
    const outsideDir = join(root, 'outside')
    const outsideSecret = join(outsideDir, 'secret.txt')
    mkdirSync(projectDir)
    mkdirSync(outsideDir)
    writeFileSync(outsideSecret, '不得读取')

    const escapeLink = join(projectDir, 'escape.txt')
    if (process.platform === 'win32') {
      symlinkSync(outsideDir, escapeLink, 'junction')
    } else {
      symlinkSync(outsideSecret, escapeLink)
    }

    const registry = new ProjectAccessRegistry()
    const project = await registerSingleProject(registry, projectDir)

    await expect(
      callProjectService(registry, 'readFile', {
        projectId: project.id,
        relativePath: '../secret.txt',
      }),
    ).rejects.toThrow('项目相对路径必须位于项目目录内')
    await expect(
      callProjectService(registry, 'readFile', {
        projectId: project.id,
        relativePath: outsideSecret,
      }),
    ).rejects.toThrow('项目相对路径必须位于项目目录内')
    await expect(
      callProjectService(registry, 'readFile', {
        projectId: project.id,
        relativePath: process.platform === 'win32' ? 'escape.txt/secret.txt' : 'escape.txt',
      }),
    ).rejects.toThrow('项目路径的符号链接越过了项目边界')
    await expect(registry.resolveDroppedFiles(project.id, [outsideSecret])).rejects.toThrow(
      '只支持当前项目内的文件',
    )
  })
})
