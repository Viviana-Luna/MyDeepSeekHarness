// @vitest-environment jsdom
/**
 * 设置中心主壳、分类导航、外观、只读门禁与快捷键单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖 Host 断连时本地外观修改、分类精简导航与模型/预设呈现、只读 Host 文档控件禁用、
 * 关闭与遮罩点击焦点归还、导航指示条与默认页头，以及关闭窗口行为与快捷键录制冲突处理。
 * 每次用例结束后通过 `teardownSettingsDomEnvironment` 清理 DOM 与全局桩。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import {
  READY_HOST_STATUS,
  StandalonePluginManagerFixture,
  UNAVAILABLE_HOST_STATUS,
  buildSettingsDesktopBridge,
  createStandardSettingsHostCall,
  mountAndOpenSettingsDialog,
  setupSettingsDomEnvironment,
  teardownSettingsDomEnvironment,
} from './renderer-settings-dialog-fixtures.tsx'

beforeEach(setupSettingsDomEnvironment)
afterEach(teardownSettingsDomEnvironment)

describe('设置中心主壳、外观与快捷键', () => {
  it('Host 未连接时仍可打开弹窗切换分类并修改本地界面字体与字号', async () => {
    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(UNAVAILABLE_HOST_STATUS))

    const dialog = screen.getByRole('dialog', { name: '设置' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: '内置插件' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: '通用设置' }).getAttribute('aria-current')).toBe(
      'page',
    )
    expect(screen.getByText('运行时设置暂不可用')).toBeTruthy()

    fireEvent.click(screen.getByRole('menuitem', { name: '外观' }))
    expect(await screen.findByRole('heading', { name: '外观' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '外观' }).getAttribute('aria-current')).toBe('page')

    // 确认已精简的旧外观滑块与背景控件不再出现。
    expect(screen.queryByRole('radiogroup', { name: '界面材质' })).toBeNull()
    expect(screen.queryByRole('slider', { name: '画布透明度' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: '画布配色' })).toBeNull()
    expect(screen.queryByRole('slider', { name: '内容浮岛透明度' })).toBeNull()
    expect(screen.queryByRole('slider', { name: '浮岛间隙' })).toBeNull()
    expect(dialog.querySelector('input[type="range"]')).toBeNull()

    const fontSelect = screen.getByRole<HTMLButtonElement>('combobox', { name: '界面字体' })
    expect(fontSelect.disabled).toBe(false)
    fontSelect.focus()
    fireEvent.keyDown(fontSelect, { key: 'ArrowDown', keyCode: 40 })

    const listbox = await screen.findByRole('listbox')
    const systemOption = within(listbox).getByRole('option', { name: '系统字体' })
    expect(systemOption.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(systemOption, { key: 'ArrowDown', keyCode: 40 })
    const humanistOption = within(listbox).getByRole('option', { name: '人文无衬线' })
    await waitFor(() => {
      expect(
        humanistOption === document.activeElement ||
          humanistOption.hasAttribute('data-highlighted'),
      ).toBe(true)
    })

    fireEvent.keyDown(humanistOption, { key: 'Escape', keyCode: 27 })
    await waitFor(() => {
      expect(fontSelect.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(fontSelect)
    })
    expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy()

    fireEvent.keyDown(fontSelect, { key: 'ArrowDown', keyCode: 40 })
    fireEvent.click(await screen.findByRole('option', { name: '等宽字体' }))
    await waitFor(() => {
      expect(fontSelect.closest('.settings-select')?.textContent).toContain('等宽字体')
      expect(document.documentElement.style.getPropertyValue('--font-ui')).toContain(
        'SFMono-Regular',
      )
    })

    const fontSizeInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: '界面字号' })
    expect(fontSizeInput.value).toBe('12')
    fireEvent.click(screen.getByRole('button', { name: '增大界面字号' }))
    await waitFor(() => {
      expect(fontSizeInput.value).toBe('13')
      expect(document.documentElement.style.getPropertyValue('--text-body')).toBe('13px')
    })

    expect(screen.queryByRole('switch', { name: '缩放胶囊常驻' })).toBeNull()
    expect(
      within(screen.getByRole('radiogroup', { name: '主题色' })).getAllByRole('radio'),
    ).toHaveLength(6)
    expect(screen.queryByRole('slider', { name: '对话内容宽度' })).toBeNull()
    expect(screen.queryByRole('slider', { name: '代码字号' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: '代码行高' })).toBeNull()
    expect(screen.queryByRole('switch', { name: '代码连字' })).toBeNull()
    expect(screen.queryByRole('button', { name: '选择图片' })).toBeNull()
    expect(screen.queryByRole('button', { name: /移除.*背景图片/u })).toBeNull()
  })

  it('呈现精简分类导航、模型与 Agent 预设，且不混入内置插件或订阅计费请求', async () => {
    const hostCall = vi.fn(createStandardSettingsHostCall(true))
    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall))

    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('describeSettings', {})
      expect(hostCall).toHaveBeenCalledWith('listHostModels', {})
      expect(hostCall).toHaveBeenCalledWith('listModelProviders', {})
      expect(hostCall).toHaveBeenCalledWith('listAgentPresets', {})
    })

    const navItems = screen.getAllByRole('menuitem').map(item => item.textContent?.trim() ?? '')
    expect(navItems).toEqual([
      '通用设置',
      '外观',
      '快捷键',
      '模型',
      'Agent 预设',
      '多 Agent 编排',
      'GitHub 协作',
      '项目管理',
      '已归档会话',
      '浏览器与桌面操控',
    ])
    expect(screen.queryByRole('menuitem', { name: '内置插件' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'ChatGPT 订阅' })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: '模型' }))
    expect(await screen.findByRole('heading', { name: '模型' })).toBeTruthy()
    expect(await screen.findByText('DeepSeek API')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '新会话默认模型' })).toBeTruthy()
    expect(
      screen.getByRole('button', { name: '编辑 DeepSeek API' }).getAttribute('aria-expanded'),
    ).toBe('false')
    expect(screen.queryByRole('button', { name: '添加插件' })).toBeNull()
    expect(screen.queryByRole('region', { name: '已安装插件' })).toBeNull()
    expect(hostCall.mock.calls.some(([op]) => op === 'listHostPlugins')).toBe(false)

    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent 预设' }))
    expect(await screen.findByRole('heading', { name: 'Agent 预设' })).toBeTruthy()
    expect(screen.getAllByText('标准模式').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: '订阅' })).toBeNull()
    expect(screen.queryByRole('heading', { name: '订阅' })).toBeNull()
    expect(hostCall.mock.calls.some(([op]) => /subscription|billing|account/iu.test(op))).toBe(
      false,
    )
  })

  it('Host 设置只读时禁用所有远端写控件与内置插件配置项，同时保留本地浅色主题切换', async () => {
    const bridge = buildSettingsDesktopBridge(
      READY_HOST_STATUS,
      createStandardSettingsHostCall(false),
    )
    await mountAndOpenSettingsDialog(bridge)

    expect(
      (await screen.findByRole<HTMLButtonElement>('combobox', { name: '默认权限' })).disabled,
    ).toBe(true)
    expect(
      screen.getByRole<HTMLButtonElement>('combobox', { name: '繁忙时 Enter 键行为' }).disabled,
    ).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('radio', { name: '浅色' }).disabled).toBe(false)

    fireEvent.click(screen.getByRole('menuitem', { name: '模型' }))
    expect(
      (await screen.findByRole<HTMLButtonElement>('combobox', { name: '新会话默认模型' })).disabled,
    ).toBe(true)

    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent 预设' }))
    expect(
      (await screen.findByRole<HTMLButtonElement>('button', { name: '当前使用: 标准模式' }))
        .disabled,
    ).toBe(true)

    cleanup()
    window.dshDesktop = bridge
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <StandalonePluginManagerFixture />
        </AppearanceSystem>
      </Provider>,
    )
    expect(screen.queryByRole('region', { name: '扩展配置' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '配置 终端' }))
    const numberInputs = await screen.findAllByRole<HTMLInputElement>('spinbutton')
    expect(numberInputs.length).toBeGreaterThan(0)
    expect(numberInputs.every(field => field.disabled)).toBe(true)
  })

  it('通过关闭按钮退出设置后将键盘焦点归还原触发控件', async () => {
    const opener = await mountAndOpenSettingsDialog(
      buildSettingsDesktopBridge(READY_HOST_STATUS, createStandardSettingsHostCall(true)),
    )

    await waitFor(() => {
      expect(screen.getByRole('menuitem', { name: '通用设置' })).toBe(document.activeElement)
    })
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
      expect(opener).toBe(document.activeElement)
    })
  })

  it('点击模态遮罩背景同样关闭设置并将焦点还给触发按钮', async () => {
    const opener = await mountAndOpenSettingsDialog(
      buildSettingsDesktopBridge(READY_HOST_STATUS, createStandardSettingsHostCall(true)),
    )
    const backdrop = screen.getByRole('dialog', { name: '设置' }).closest('.ant-modal-wrap')
    if (!backdrop) throw new Error('设置弹窗缺少模态遮罩容器')

    fireEvent.mouseDown(backdrop)
    fireEvent.click(backdrop)

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
      expect(opener).toBe(document.activeElement)
    })
  })

  it('首次打开设置即挂载弹性导航条并展示可见的通用设置标题与当前权限文案', async () => {
    await mountAndOpenSettingsDialog(
      buildSettingsDesktopBridge(READY_HOST_STATUS, createStandardSettingsHostCall(true)),
    )
    const dialog = screen.getByRole('dialog', { name: '设置' })
    expect(dialog.querySelector('.settings-nav__worm')).toBeTruthy()
    expect(
      screen.getByRole('heading', { name: '通用设置' }).classList.contains('visually-hidden'),
    ).toBe(false)

    const permissionSelect = await screen.findByRole<HTMLButtonElement>('combobox', {
      name: '默认权限',
    })
    expect(permissionSelect.closest('.settings-select')?.textContent).toContain('工作区内修改')
  })

  it('通用设置支持配置关闭窗口行为，快捷键页支持录键、冲突替换、退格清除与恢复默认', async () => {
    const previousPlatform = document.documentElement.dataset.platform
    document.documentElement.dataset.platform = 'darwin'
    const capturedUpdates: Array<Record<string, unknown>> = []
    const baseBridge = buildSettingsDesktopBridge(
      READY_HOST_STATUS,
      createStandardSettingsHostCall(true),
    )
    const baseUpdate = baseBridge.settings.update
    const setShortcutCapture = vi.fn(async () => undefined)
    const bridge: DesktopBridge = {
      ...baseBridge,
      settings: {
        ...baseBridge.settings,
        setShortcutCapture,
        update: async patch => {
          capturedUpdates.push(patch as Record<string, unknown>)
          return baseUpdate(patch)
        },
      },
    }

    try {
      await mountAndOpenSettingsDialog(bridge)
      const closeSelect = await screen.findByRole<HTMLButtonElement>('combobox', {
        name: '关闭窗口时',
      })
      closeSelect.focus()
      fireEvent.keyDown(closeSelect, { key: 'ArrowDown', keyCode: 40 })
      const closeOptions = await screen.findByRole('listbox')
      fireEvent.click(within(closeOptions).getByRole('option', { name: '最小化到系统托盘' }))
      await waitFor(() => {
        expect(capturedUpdates).toContainEqual({ closeBehavior: 'tray' })
      })

      fireEvent.click(screen.getByRole('menuitem', { name: '快捷键' }))
      expect(await screen.findByRole('heading', { name: '快捷键' })).toBeTruthy()
      expect(screen.getByText('停止桌面操控接管（急停）')).toBeTruthy()
      expect(screen.getByText('⌘⇧Esc')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: /设置“新建终端”快捷键/u }))
      await waitFor(() => {
        expect(setShortcutCapture).toHaveBeenCalledWith(true)
        expect(document.documentElement.dataset.recordingShortcut).toBe('true')
      })

      fireEvent.keyDown(window, { key: 't', code: 'KeyT', metaKey: true })
      const conflictAlert = await screen.findByRole('alert')
      expect(conflictAlert.textContent).toContain('新建聊天')
      fireEvent.click(within(conflictAlert).getByRole('button', { name: '替换绑定' }))
      await waitFor(() => {
        expect(capturedUpdates.at(-1)).toEqual({
          shortcuts: { newSession: null, newTerminal: 'CommandOrControl+T' },
        })
      })

      const reboundButton = await screen.findByRole('button', {
        name: /设置“新建终端”快捷键（当前：⌘T）/u,
      })
      fireEvent.click(reboundButton)
      fireEvent.keyDown(window, { key: 'Backspace', code: 'Backspace' })
      await waitFor(() => {
        expect(capturedUpdates.at(-1)).toEqual({ shortcuts: { newSession: null } })
      })

      fireEvent.click(screen.getByRole('button', { name: '全部恢复默认' }))
      await waitFor(() => {
        expect(capturedUpdates.at(-1)).toEqual({ shortcuts: {} })
      })
    } finally {
      delete document.documentElement.dataset.recordingShortcut
      if (previousPlatform === undefined) delete document.documentElement.dataset.platform
      else document.documentElement.dataset.platform = previousPlatform
    }
  })
})
