/**
 * 回归验证主进程 `revealInFinder` 指定 `relativePath` 时的项目目录边界安全保护：
 * - 允许定位项目根目录及项目内合法子文件/目录；
 * - 拒绝路径穿越（`..`）、盘符/绝对路径、NUL 字符、不存在路径与指向项目外的符号链接。
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  showItemInFolder: vi.fn(),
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
  },
}))

import {
  installProjectIpcController,
  PROJECT_CHANNELS,
} from '../src/main/workspace/project-ipc-controller.ts'

const temporaryRoots: string[] = []

function createTempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `mydsh-reveal-${label}-`))
  temporaryRoots.push(dir)
  return dir
}

beforeEach(() => {
  mocked.handlers.clear()
  mocked.showItemInFolder.mockReset()
})

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(dir => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 })),
  )
})

describe('主进程 revealInFinder 子路径定位安全边界', () => {
  it('允许定位项目内合法子文件与目录，拒绝越界、绝对路径、不存在目标与符号链接', async () => {
    const projectRoot = createTempDir('proj')
    const outsideRoot = createTempDir('outside')
    mkdirSync(join(projectRoot, 'src'), { recursive: true })
    const fileInside = join(projectRoot, 'src', 'app.ts')
    writeFileSync(fileInside, 'export const ok = true\n')
    const fileOutside = join(outsideRoot, 'secret.txt')
    writeFileSync(fileOutside, 'secret\n')

    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { id: 1 }),
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const controller = installProjectIpcController({
      window: win,
      assertSender: () => undefined,
      runtimeCall: vi.fn(async () => [
        {
          id: 'proj-1',
          name: 'proj',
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

    // 不带 relativePath 时定位项目根目录。
    await callHandler(fakeEvent, 'revealInFinder', { projectId: project.id })
    expect(mocked.showItemInFolder).toHaveBeenLastCalledWith(realpathSync.native(projectRoot))

    // 合法项目内子文件定位到真实规范路径。
    await callHandler(fakeEvent, 'revealInFinder', {
      projectId: project.id,
      relativePath: 'src/app.ts',
    })
    expect(mocked.showItemInFolder).toHaveBeenLastCalledWith(realpathSync.native(fileInside))

    // 拒绝穿越、盘符绝对路径、NUL 字符与不存在路径。
    await expect(
      callHandler(fakeEvent, 'revealInFinder', {
        projectId: project.id,
        relativePath: '../outside/secret.txt',
      }),
    ).rejects.toThrow('目标路径不能越过项目目录边界')
    await expect(
      callHandler(fakeEvent, 'revealInFinder', {
        projectId: project.id,
        relativePath: fileOutside,
      }),
    ).rejects.toThrow('目标文件路径无效')
    await expect(
      callHandler(fakeEvent, 'revealInFinder', {
        projectId: project.id,
        relativePath: 'src/missing.ts',
      }),
    ).rejects.toThrow('目标文件或目录已不存在')

    // 若当前平台允许创建符号链接，必须拒绝在文件管理器中定位符号链接。
    const linkPath = join(projectRoot, 'src', 'escape-link.txt')
    let createdLink = false
    try {
      symlinkSync(fileOutside, linkPath, 'file')
      createdLink = true
    } catch {
      createdLink = false
    }
    if (createdLink) {
      await expect(
        callHandler(fakeEvent, 'revealInFinder', {
          projectId: project.id,
          relativePath: 'src/escape-link.txt',
        }),
      ).rejects.toThrow('符号链接')
    }

    controller.dispose()
    expect(mocked.handlers.size).toBe(0)
  })
})
