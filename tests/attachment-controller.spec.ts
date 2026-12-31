/**
 * 图片附件选择与拖入导入控制器单元测试（运行在 Vitest Node 进程）：
 * 验证主进程 `installAttachmentController` 的发送方复核、原生文件对话框配置、
 * 无本地路径元数据返回、文件头魔数与扩展名匹配校验、拖入字节导入以及释放清理；
 * 模拟 Electron API 并在 `finally` 中回收全部临时目录。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
  showOpenDialog: vi.fn(),
  createFromBuffer: vi.fn(() => ({ isEmpty: () => false })),
  assertSender: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  dialog: { showOpenDialog: electronMocks.showOpenDialog },
  ipcMain: { handle: electronMocks.handle, removeHandler: electronMocks.removeHandler },
  nativeImage: { createFromBuffer: electronMocks.createFromBuffer },
}))

import { installAttachmentController } from '../src/main/attachments/attachment-controller.ts'
import { DESKTOP_ATTACHMENT_CHANNELS } from '../src/shared/image-attachments.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII=',
  'base64',
)

type RegisteredHandler = (event: unknown, input?: unknown) => Promise<readonly unknown[]>

function mountController() {
  const registered = new Map<string, RegisteredHandler>()
  electronMocks.handle.mockImplementation((channel: string, handler: RegisteredHandler) => {
    registered.set(channel, handler)
  })
  const controller = installAttachmentController({
    window: {} as never,
    assertSender: electronMocks.assertSender,
  })
  return { controller, registered }
}

function withTempAttachmentDir(task: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-attachments-'))
  return task(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('图片附件主进程控制器', () => {
  it('选择合法图片时返回不含本地路径的附件元数据并在 dispose 时注销全部通道', async () => {
    await withTempAttachmentDir(async tempDir => {
      const samplePath = join(tempDir, 'sample.png')
      writeFileSync(samplePath, TINY_PNG)
      electronMocks.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [samplePath],
      })

      const { controller, registered } = mountController()
      const chooseHandler = registered.get(DESKTOP_ATTACHMENT_CHANNELS.chooseImages)
      expect(chooseHandler).toBeDefined()

      const ipcEvent = { sender: 'trusted' }
      const attachments = await chooseHandler!(ipcEvent)

      expect(electronMocks.assertSender).toHaveBeenCalledWith(ipcEvent)
      expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
        }),
      )
      expect(attachments).toEqual([
        {
          name: 'sample.png',
          mediaType: 'image/png',
          base64: TINY_PNG.toString('base64'),
          bytes: TINY_PNG.byteLength,
        },
      ])

      controller.dispose()
      expect(electronMocks.removeHandler).toHaveBeenCalledWith(
        DESKTOP_ATTACHMENT_CHANNELS.chooseImages,
      )
      expect(electronMocks.removeHandler).toHaveBeenCalledWith(
        DESKTOP_ATTACHMENT_CHANNELS.importImages,
      )
    })
  })

  it('拒绝文件内容与扩展名不匹配的伪造图片且保持磁盘原文件不变', async () => {
    await withTempAttachmentDir(async tempDir => {
      const spoofedPath = join(tempDir, 'fake.png')
      writeFileSync(spoofedPath, Buffer.from('不是图片'))
      electronMocks.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [spoofedPath],
      })

      const { registered } = mountController()
      const chooseHandler = registered.get(DESKTOP_ATTACHMENT_CHANNELS.chooseImages)
      const ipcEvent = { sender: 'trusted' }

      await expect(chooseHandler!(ipcEvent)).rejects.toThrow('文件内容与扩展名不匹配')
      expect(electronMocks.assertSender).toHaveBeenCalledWith(ipcEvent)
      expect(readFileSync(spoofedPath, 'utf8')).toBe('不是图片')
    })
  })

  it('将拖入字节流转换为无路径图片附件并拦截伪装扩展名的非图片字节', async () => {
    const { registered } = mountController()
    const importHandler = registered.get(DESKTOP_ATTACHMENT_CHANNELS.importImages)
    expect(importHandler).toBeDefined()

    const ipcEvent = { sender: 'trusted' }
    await expect(
      importHandler!(ipcEvent, [{ name: '拖入.png', bytes: new Uint8Array(TINY_PNG) }]),
    ).resolves.toEqual([
      {
        name: '拖入.png',
        mediaType: 'image/png',
        base64: TINY_PNG.toString('base64'),
        bytes: TINY_PNG.byteLength,
      },
    ])

    await expect(
      importHandler!(ipcEvent, [{ name: '伪装.png', bytes: new TextEncoder().encode('不是图片') }]),
    ).rejects.toThrow('文件内容与扩展名不匹配')
    expect(electronMocks.assertSender).toHaveBeenCalledWith(ipcEvent)
  })
})
