/**
 * 插件目录选择器与参数校验单元测试（运行在 Vitest Node 进程）：
 * 校验主进程对插件操作载荷的白名单约束，以及原生目录对话框在取消、窗口销毁和系统异常时的行为；
 * 通过 `vi.mock('electron')` 拦截对话框调用，不打开系统界面。
 */
import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
}))

vi.mock('electron', () => ({
  dialog: { showOpenDialog: electronMocks.showOpenDialog },
  ipcMain: {},
  protocol: {},
}))

import {
  choosePluginDirectory,
  pluginOperationPayload,
} from '../src/main/runtime/plugin-controller.ts'

function createMockWindow(isDestroyed: () => boolean): BrowserWindow {
  return { isDestroyed } as unknown as BrowserWindow
}

beforeEach(() => {
  electronMocks.showOpenDialog.mockReset()
})

describe('插件操作载荷校验与目录选择', () => {
  it('仅放行白名单字段并拦截相对路径、核心保留标识及非法入参', () => {
    expect(pluginOperationPayload('mydshPlugins.list', {})).toEqual({})
    expect(pluginOperationPayload('mydshPlugins.enable', { id: 'sample' })).toEqual({
      id: 'sample',
    })

    const rejectedPayloads = [
      {
        method: 'mydshPlugins.install' as const,
        input: { path: '../outside' },
        message: '完整路径',
      },
      {
        method: 'mydshPlugins.enable' as const,
        input: { id: 'mydsh.core' },
        message: '保留标识',
      },
      {
        method: 'mydshPlugins.uninstall' as const,
        input: { id: 'sample', force: true },
        message: '不支持的字段',
      },
      {
        method: 'mydshPlugins.install' as const,
        input: null,
        message: '参数无效',
      },
    ]

    for (const item of rejectedPayloads) {
      expect(() => pluginOperationPayload(item.method, item.input)).toThrow(item.message)
    }
  })

  it('用户取消选择或对话框返回期间窗口已销毁时丢弃结果，且拒绝已关闭窗口的后续请求', async () => {
    let destroyed = false
    const hostWindow = createMockWindow(() => destroyed)

    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await choosePluginDirectory(hostWindow)).toBeNull()

    electronMocks.showOpenDialog.mockImplementationOnce(async () => {
      destroyed = true
      return { canceled: false, filePaths: ['C:/fixture'] }
    })
    expect(await choosePluginDirectory(hostWindow)).toBeNull()

    await expect(choosePluginDirectory(hostWindow)).rejects.toThrow('窗口已经关闭')
  })

  it('以仅选目录且不写入最近记录的方式拉起对话框，并原样透传系统异常', async () => {
    const hostWindow = createMockWindow(() => false)

    electronMocks.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['C:/fixture'],
    })
    expect(await choosePluginDirectory(hostWindow)).toBe('C:/fixture')
    expect(electronMocks.showOpenDialog).toHaveBeenLastCalledWith(
      hostWindow,
      expect.objectContaining({ properties: ['openDirectory', 'dontAddToRecent'] }),
    )

    electronMocks.showOpenDialog.mockRejectedValueOnce(new Error('无法打开系统对话框'))
    await expect(choosePluginDirectory(hostWindow)).rejects.toThrow('无法打开系统对话框')
  })
})
