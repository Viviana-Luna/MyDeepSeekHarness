/**
 * 主进程应用更新控制器单元测试：验证 IPC 鉴权、状态流转、启动静默检查、
 * Windows 安装前未保存保护与退出、macOS DMG 打开及销毁清理。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  openExternal: vi.fn<(_url: string) => Promise<void>>(async () => {}),
  openPath: vi.fn<(_path: string) => Promise<string>>(async () => ''),
  showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.0-preview.7' },
  dialog: { showMessageBox: mocked.showMessageBox },
  net: { fetch: vi.fn(), request: vi.fn() },
  shell: { openExternal: mocked.openExternal, openPath: mocked.openPath },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocked.handlers.delete(channel)
    },
  },
}))

import type { AvailableProjectUpdate } from '../src/main/updates/github-updates.ts'
import { installUpdateController } from '../src/main/updates/update-controller.ts'
import { PRODUCT_UPDATE_REPOSITORY } from '../src/shared/product.ts'
import { DESKTOP_UPDATES_CHANNELS } from '../src/shared/updates.ts'

const tempHomes: string[] = []

function makeTempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mydsh-update-ctrl-'))
  tempHomes.push(home)
  return home
}

function createWindow(trustedUrl = 'file:///mydsh/renderer/index.html') {
  const mainFrame = { url: trustedUrl }
  const sent: Array<{ channel: string; payload: unknown }> = []
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    getURL: () => mainFrame.url,
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload })
    }),
  })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  })
  return {
    win: win as unknown as BrowserWindow,
    sent,
    trustedEvent: { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent,
  }
}

function sampleUpdate(platform: 'win32' | 'darwin'): AvailableProjectUpdate {
  const version = '0.2.0'
  const assetName =
    platform === 'win32' ? `mydsh-Windows-x64-${version}.exe` : `mydsh-macOS-arm64-${version}.dmg`
  const baseUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/v${version}`
  return {
    version,
    releaseNotes: '新增应用内更新。',
    downloadUrl: `${baseUrl}/${assetName}`,
    assetName,
    assetSize: 1024,
    checksumUrl: `${baseUrl}/SHA256SUMS.txt`,
  }
}

async function invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]) {
  const handler = mocked.handlers.get(channel)
  if (handler === undefined) throw new Error(`未注册通道：${channel}`)
  return handler(event, ...args)
}

beforeEach(() => {
  mocked.handlers.clear()
  mocked.openExternal.mockClear()
  mocked.openPath.mockReset().mockResolvedValue('')
  mocked.showMessageBox.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('主进程更新控制器', () => {
  it('校验发送方与零参数约束，并在验收模式下拒绝手动联网检查', async () => {
    const { win, trustedEvent } = createWindow()
    const controller = installUpdateController({
      window: win,
      runtimeHome: makeTempHome(),
      isVerifyMode: true,
      isQuitting: () => false,
      isDocumentEdited: () => false,
      requestShutdown: async () => {},
      assertSender: event => {
        if (event !== trustedEvent) throw new Error('未受信任请求')
      },
      isTrustedRendererPage: () => true,
      platform: 'win32',
      arch: 'x64',
    })

    controller.scheduleStartupCheck()
    await expect(invoke(DESKTOP_UPDATES_CHANNELS.read, {} as IpcMainInvokeEvent)).rejects.toThrow(
      '未受信任请求',
    )
    await expect(
      invoke(DESKTOP_UPDATES_CHANNELS.check, trustedEvent, 'unexpected-arg'),
    ).rejects.toThrow('不能携带多余参数')
    await expect(invoke(DESKTOP_UPDATES_CHANNELS.check, trustedEvent)).rejects.toThrow(
      '验收模式不会连接公开更新服务',
    )
    controller.dispose()
    expect(mocked.handlers.size).toBe(0)
  })

  it('启动静默检查发现新版本后推送给前端，失败时不抛出异常', async () => {
    vi.useFakeTimers()
    const { win, sent, trustedEvent } = createWindow()
    const update = sampleUpdate('win32')
    const checkForUpdate = vi
      .fn()
      .mockRejectedValueOnce(new Error('network offline'))
      .mockResolvedValueOnce(update)

    const controller = installUpdateController({
      window: win,
      runtimeHome: makeTempHome(),
      isVerifyMode: false,
      isQuitting: () => false,
      isDocumentEdited: () => false,
      requestShutdown: async () => {},
      assertSender: () => {},
      isTrustedRendererPage: () => true,
      platform: 'win32',
      arch: 'x64',
      startupDelayMs: 50,
      checkForUpdate,
    })

    controller.scheduleStartupCheck()
    await vi.advanceTimersByTimeAsync(60)
    expect(checkForUpdate).toHaveBeenCalledOnce()
    expect(controller.read().status).toBe('idle')
    expect(controller.read().error).toBeNull()

    const checked = (await invoke(DESKTOP_UPDATES_CHANNELS.check, trustedEvent)) as {
      status: string
      available: AvailableProjectUpdate | null
    }
    expect(checked.status).toBe('available')
    expect(checked.available).toEqual(update)
    expect(sent.at(-1)?.channel).toBe(DESKTOP_UPDATES_CHANNELS.changed)
    controller.dispose()
  })

  it('Windows 下载校验后拦截未保存编辑态，保存后启动安装向导并请求安全退出', async () => {
    const home = makeTempHome()
    const { win, trustedEvent } = createWindow()
    const update = sampleUpdate('win32')
    let documentEdited = true
    const events: string[] = []
    const prepareBeforeInstall = vi.fn(async () => {
      events.push('prepare')
    })
    const requestShutdown = vi.fn(async () => {
      events.push('shutdown')
    })
    const spawnInstaller = vi.fn(async () => {
      events.push('spawn')
    })
    const installerPath = join(home, 'cache', 'updates', update.assetName)

    const controller = installUpdateController({
      window: win,
      runtimeHome: home,
      isVerifyMode: false,
      isQuitting: () => false,
      isDocumentEdited: () => documentEdited,
      prepareBeforeInstall,
      requestShutdown,
      assertSender: () => {},
      isTrustedRendererPage: () => true,
      platform: 'win32',
      arch: 'x64',
      checkForUpdate: async () => update,
      downloadUpdate: async ({ destinationDirectory, onPhase, onProgress }) => {
        onPhase?.('downloading')
        onProgress?.({ receivedBytes: 512, totalBytes: 1024 })
        onPhase?.('verifying')
        const { mkdirSync } = await import('node:fs')
        mkdirSync(destinationDirectory, { recursive: true })
        writeFileSync(installerPath, 'exe')
        return {
          filePath: installerPath,
          fileName: update.assetName,
          totalBytes: 1024,
          reusedCache: false,
        }
      },
      spawnInstaller,
    })

    await invoke(DESKTOP_UPDATES_CHANNELS.check, trustedEvent)
    const ready = (await invoke(DESKTOP_UPDATES_CHANNELS.download, trustedEvent)) as {
      status: string
      downloadedFileName: string | null
    }
    expect(ready.status).toBe('ready')
    expect(ready.downloadedFileName).toBe(update.assetName)

    await expect(invoke(DESKTOP_UPDATES_CHANNELS.install, trustedEvent)).rejects.toThrow(
      '存在未保存的文件更改',
    )
    expect(prepareBeforeInstall).not.toHaveBeenCalled()
    expect(spawnInstaller).not.toHaveBeenCalled()
    expect(requestShutdown).not.toHaveBeenCalled()

    documentEdited = false
    const installing = (await invoke(DESKTOP_UPDATES_CHANNELS.install, trustedEvent)) as {
      status: string
    }
    expect(installing.status).toBe('installing')
    expect(spawnInstaller).toHaveBeenCalledWith(installerPath)
    expect(events).toEqual(['prepare', 'spawn', 'shutdown'])
    controller.dispose()
  })

  it('Windows 启动安装程序失败时恢复核心、不退出应用并保留已下载版本', async () => {
    const home = makeTempHome()
    const { win, trustedEvent } = createWindow()
    const update = sampleUpdate('win32')
    const installerPath = join(home, 'cache', 'updates', update.assetName)
    const prepareBeforeInstall = vi.fn(async () => {})
    const recoverAfterInstallFailure = vi.fn(async () => {})
    const requestShutdown = vi.fn(async () => {})

    const controller = installUpdateController({
      window: win,
      runtimeHome: home,
      isVerifyMode: false,
      isQuitting: () => false,
      isDocumentEdited: () => false,
      prepareBeforeInstall,
      recoverAfterInstallFailure,
      requestShutdown,
      assertSender: () => {},
      isTrustedRendererPage: () => true,
      platform: 'win32',
      arch: 'x64',
      checkForUpdate: async () => update,
      downloadUpdate: async ({ destinationDirectory }) => {
        const { mkdirSync } = await import('node:fs')
        mkdirSync(destinationDirectory, { recursive: true })
        writeFileSync(installerPath, 'exe')
        return {
          filePath: installerPath,
          fileName: update.assetName,
          totalBytes: 1024,
          reusedCache: false,
        }
      },
      spawnInstaller: async () => {
        throw new Error('spawn EACCES')
      },
    })

    await invoke(DESKTOP_UPDATES_CHANNELS.check, trustedEvent)
    await invoke(DESKTOP_UPDATES_CHANNELS.download, trustedEvent)
    await expect(invoke(DESKTOP_UPDATES_CHANNELS.install, trustedEvent)).rejects.toThrow(
      'spawn EACCES',
    )
    expect(prepareBeforeInstall).toHaveBeenCalledOnce()
    expect(recoverAfterInstallFailure).toHaveBeenCalledOnce()
    expect(requestShutdown).not.toHaveBeenCalled()
    expect(controller.read().status).toBe('error')
    expect(controller.read().available).toEqual(update)
    controller.dispose()
  })

  it('macOS 安装打开 DMG 后标记 installerOpened 而不自动退出，并支持菜单与取消下载', async () => {
    const home = makeTempHome()
    const { win, trustedEvent } = createWindow()
    const update = sampleUpdate('darwin')
    const installerPath = join(home, 'cache', 'updates', update.assetName)
    const openPath = vi.fn(async () => '')
    const requestShutdown = vi.fn(async () => {})

    const controller = installUpdateController({
      window: win,
      runtimeHome: home,
      isVerifyMode: false,
      isQuitting: () => false,
      isDocumentEdited: () => false,
      requestShutdown,
      assertSender: () => {},
      isTrustedRendererPage: () => true,
      platform: 'darwin',
      arch: 'arm64',
      checkForUpdate: async () => update,
      downloadUpdate: async ({ destinationDirectory }) => {
        const { mkdirSync } = await import('node:fs')
        mkdirSync(destinationDirectory, { recursive: true })
        writeFileSync(installerPath, 'dmg')
        return {
          filePath: installerPath,
          fileName: update.assetName,
          totalBytes: 1024,
          reusedCache: false,
        }
      },
      openPath,
    })

    const checkingStates: boolean[] = []
    const unsubscribe = controller.subscribeChecking(checking => checkingStates.push(checking))
    await controller.check()
    expect(checkingStates).toEqual([false, true, false])
    unsubscribe()

    await invoke(DESKTOP_UPDATES_CHANNELS.download, trustedEvent)
    const afterInstall = (await invoke(DESKTOP_UPDATES_CHANNELS.install, trustedEvent)) as {
      status: string
      installerOpened: boolean
    }
    expect(openPath).toHaveBeenCalledWith(installerPath)
    expect(requestShutdown).not.toHaveBeenCalled()
    expect(afterInstall.status).toBe('ready')
    expect(afterInstall.installerOpened).toBe(true)

    await invoke(DESKTOP_UPDATES_CHANNELS.dismiss, trustedEvent)
    expect(controller.read().dismissedVersion).toBe('0.2.0')
    controller.checkFromMenu()
    expect(controller.read().dismissedVersion).toBeNull()
    expect(win.focus).toHaveBeenCalled()
    await invoke(DESKTOP_UPDATES_CHANNELS.openExternal, trustedEvent)
    expect(mocked.openExternal).toHaveBeenCalledWith(update.downloadUrl)
    controller.dispose()
  })
})
