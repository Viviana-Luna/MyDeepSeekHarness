/**
 * 文件模式后端增删改与跨文件符号定义检索测试：
 * - 验证 `createProjectFile`、`createProjectDirectory`、`renameProjectPath` 的正常路径、嵌套目录自动创建、重名拒绝、越界与 `.git` / 保留名保护；
 * - 验证 `ProjectService` 的 `findSymbolDefinitions` 借助内置 ripgrep 完成多语言定义检索并按同文件/同目录/export 排序；
 * - 验证主进程 `project-ipc-controller` 的 `trashPath` 校验项目边界、拒绝根目录与符号链接，并调用 `shell.trashItem`。
 */
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  showItemInFolder: vi.fn(),
  trashItem: vi.fn(async () => undefined),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocked.handlers.delete(channel)
    },
  },
  shell: {
    showItemInFolder: mocked.showItemInFolder,
    trashItem: mocked.trashItem,
  },
}))

import { rgPath } from '@vscode/ripgrep'
import {
  installProjectIpcController,
  PROJECT_CHANNELS,
} from '../src/main/workspace/project-ipc-controller.ts'
import {
  createProjectDirectory,
  createProjectFile,
  renameProjectPath,
} from '../src/runtime/workspace/project-file-mutations.ts'
import {
  callProjectService,
  ProjectAccessRegistry,
} from '../src/runtime/workspace/project-service.ts'
import { WorkspaceIndexService } from '../src/runtime/workspace/workspace-index-service.ts'

const temporaryRoots: string[] = []

function createTempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `mydsh-file-mut-${label}-`))
  temporaryRoots.push(dir)
  return dir
}

beforeEach(() => {
  mocked.handlers.clear()
  mocked.showItemInFolder.mockReset()
  mocked.trashItem.mockReset()
  mocked.trashItem.mockResolvedValue(undefined)
})

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(dir => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 })),
  )
})

describe('项目内文件与目录增改安全边界', () => {
  it('支持嵌套路径新建文件与目录，拒绝重名、路径穿越、.git 与保留名', async () => {
    const projectRoot = createTempDir('crud')

    const created = await createProjectFile(
      projectRoot,
      'src/utils/helper.ts',
      'export const a = 1\n',
    )
    expect(created).toEqual({ relativePath: 'src/utils/helper.ts', created: true })
    expect(readFileSync(join(projectRoot, 'src', 'utils', 'helper.ts'), 'utf8')).toBe(
      'export const a = 1\n',
    )

    // 原子 wx 写入，拒绝覆盖已有文件。
    await expect(createProjectFile(projectRoot, 'src/utils/helper.ts', '')).rejects.toThrow(
      '已存在同名文件或目录',
    )

    const dirResult = await createProjectDirectory(projectRoot, 'docs/guides/v1')
    expect(dirResult).toEqual({ relativePath: 'docs/guides/v1', created: true })
    expect(existsSync(join(projectRoot, 'docs', 'guides', 'v1'))).toBe(true)

    await expect(createProjectDirectory(projectRoot, 'docs/guides/v1')).rejects.toThrow(
      '已存在同名文件或目录',
    )

    // 安全边界校验。
    await expect(createProjectFile(projectRoot, '../escape.ts', '')).rejects.toThrow(
      '越过项目目录边界',
    )
    await expect(createProjectFile(projectRoot, '.git/config', '')).rejects.toThrow('.git')
    await expect(createProjectFile(projectRoot, 'src/CON.ts', '')).rejects.toThrow('保留名')
    await expect(createProjectFile(projectRoot, 'src/bad?.ts', '')).rejects.toThrow(
      '不受支持的字符',
    )
  })

  it('安全重命名文件与目录，并拒绝覆盖不同目标或移入自身子目录', async () => {
    const projectRoot = createTempDir('rename')
    await createProjectFile(projectRoot, 'src/old.ts', 'export const v = 1\n')
    await createProjectFile(projectRoot, 'src/other.ts', 'export const v = 2\n')

    const renamed = await renameProjectPath(projectRoot, 'src/old.ts', 'src/nested/new.ts')
    expect(renamed).toEqual({
      relativePath: 'src/old.ts',
      targetRelativePath: 'src/nested/new.ts',
      renamed: true,
    })
    expect(existsSync(join(projectRoot, 'src', 'old.ts'))).toBe(false)
    expect(readFileSync(join(projectRoot, 'src', 'nested', 'new.ts'), 'utf8')).toBe(
      'export const v = 1\n',
    )

    // 拒绝覆盖不同目标文件。
    await expect(
      renameProjectPath(projectRoot, 'src/nested/new.ts', 'src/other.ts'),
    ).rejects.toThrow('目标路径已存在')

    // 拒绝将目录移动到自身子目录。
    await expect(renameProjectPath(projectRoot, 'src/nested', 'src/nested/sub')).rejects.toThrow(
      '自身子目录',
    )
  })
})

describe('跨文件符号定义检索（ripgrep）', () => {
  it('能跨文件检索 TypeScript/Python 符号定义并优先排序当前目录与导出项', async () => {
    const projectRoot = createTempDir('symbols')
    mkdirSync(join(projectRoot, 'src', 'feature'), { recursive: true })
    mkdirSync(join(projectRoot, 'tests'), { recursive: true })
    writeFileSync(
      join(projectRoot, 'src', 'feature', 'useDemo.ts'),
      'import { renderBanner } from "./banner"\nrenderBanner()\n',
    )
    writeFileSync(
      join(projectRoot, 'src', 'feature', 'banner.ts'),
      'export function renderBanner(title: string) {\n  return title\n}\n',
    )
    writeFileSync(
      join(projectRoot, 'tests', 'banner.spec.ts'),
      'function renderBanner() { return "mock" }\n',
    )
    writeFileSync(
      join(projectRoot, 'src', 'script.py'),
      'def compute_score(items):\n    return len(items)\n',
    )

    const registry = new ProjectAccessRegistry()
    const workspaceIndex = new WorkspaceIndexService(rgPath)
    const projects = await registry.replaceFromSessionList({
      items: [{ cwd: projectRoot, updatedAt: 100 }],
    })
    const project = projects[0]!

    const tsResult = (await callProjectService(
      registry,
      'findSymbolDefinitions',
      {
        projectId: project.id,
        symbol: 'renderBanner',
        currentRelativePath: 'src/feature/useDemo.ts',
      },
      { workspaceIndex },
    )) as { items: { relativePath: string; line: number; preview: string }[]; hasMore: boolean }
    expect(tsResult.items.length).toBeGreaterThanOrEqual(2)
    expect(tsResult.items[0]?.relativePath).toBe('src/feature/banner.ts')
    expect(tsResult.items[0]?.line).toBe(1)

    const pyResult = (await callProjectService(
      registry,
      'findSymbolDefinitions',
      {
        projectId: project.id,
        symbol: 'compute_score',
      },
      { workspaceIndex },
    )) as { items: { relativePath: string; line: number }[] }
    expect(pyResult.items[0]?.relativePath).toBe('src/script.py')
    expect(pyResult.items[0]?.line).toBe(1)

    await expect(
      callProjectService(
        registry,
        'findSymbolDefinitions',
        {
          projectId: project.id,
          symbol: 'not a valid symbol!',
        },
        { workspaceIndex },
      ),
    ).rejects.toThrow('符号名称无效')

    workspaceIndex.clear()
  })
})

describe('主进程 trashPath 回收站安全边界', () => {
  it('允许将项目内合法文件移入系统回收站，并拒绝根目录、.git、越界路径与符号链接', async () => {
    const projectRoot = createTempDir('trash')
    const outsideRoot = createTempDir('trash-outside')
    mkdirSync(join(projectRoot, 'src'), { recursive: true })
    const fileInside = join(projectRoot, 'src', 'temp.ts')
    writeFileSync(fileInside, 'export const removeMe = true\n')
    const fileOutside = join(outsideRoot, 'keep.txt')
    writeFileSync(fileOutside, 'do not delete\n')

    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { id: 2 }),
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const controller = installProjectIpcController({
      window: win,
      assertSender: () => undefined,
      runtimeCall: vi.fn(async () => [
        {
          id: 'proj-trash',
          name: 'trash',
          cwd: projectRoot,
          displayPath: projectRoot,
          sessionCount: 1,
          lastActivity: 100,
        },
      ]),
    })
    await controller.syncFromSessionsList({
      items: [{ cwd: projectRoot, updatedAt: 100 }],
    })
    const project = controller.getProjects()[0]!
    const callHandler = mocked.handlers.get(PROJECT_CHANNELS.call)!
    const fakeEvent = {} as IpcMainInvokeEvent

    const trashed = await callHandler(fakeEvent, 'trashPath', {
      projectId: project.id,
      relativePath: 'src/temp.ts',
    })
    expect(trashed).toEqual({ relativePath: 'src/temp.ts', trashed: true })
    expect(mocked.trashItem).toHaveBeenCalledWith(realpathSync.native(fileInside))

    await expect(
      callHandler(fakeEvent, 'trashPath', { projectId: project.id, relativePath: '' }),
    ).rejects.toThrow('必须指定要移入回收站的项目内文件或目录')
    await expect(
      callHandler(fakeEvent, 'trashPath', { projectId: project.id, relativePath: '.git/HEAD' }),
    ).rejects.toThrow('.git')
    await expect(
      callHandler(fakeEvent, 'trashPath', {
        projectId: project.id,
        relativePath: '../trash-outside/keep.txt',
      }),
    ).rejects.toThrow('越过项目目录边界')

    const linkPath = join(projectRoot, 'src', 'bad-link.txt')
    let createdLink = false
    try {
      symlinkSync(fileOutside, linkPath, 'file')
      createdLink = true
    } catch {
      createdLink = false
    }
    if (createdLink) {
      await expect(
        callHandler(fakeEvent, 'trashPath', {
          projectId: project.id,
          relativePath: 'src/bad-link.txt',
        }),
      ).rejects.toThrow('符号链接')
    }

    controller.dispose()
  })
})
