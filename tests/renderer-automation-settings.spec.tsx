/**
 * 浏览器与桌面操控设置页单元测试（运行在 Vitest jsdom 环境）：
 * 校验页头文案与配置回退告警、调试端口草稿缓冲校验、内外站点白黑名单规范化去重增删、
 * 托管浏览器路径与连通性测试、急停横幅 IPC 错误剥离以及系统权限跳转反馈。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createDefaultAutomationSettings,
  type AutomationRuntimeStatus,
  type AutomationSettings,
  type AutomationSettingsPatch,
} from '../src/shared/automation.ts'
import { AutomationSettings as AutomationSettingsPage } from '../src/renderer/src/features/settings/AutomationSettings.tsx'

function buildAutomationStatus(
  overrides: Partial<AutomationRuntimeStatus> = {},
): AutomationRuntimeStatus {
  return {
    settings: createDefaultAutomationSettings(),
    takeover: {
      active: false,
      kind: null,
      sessionId: null,
      targetLabel: null,
      stepCount: 0,
      killSwitchShortcut: 'Command+Shift+Escape',
      lastStoppedReason: null,
    },
    permissions: {
      platform: 'darwin',
      supported: true,
      nativeLoaded: true,
      accessibility: false,
      screenRecording: true,
    },
    externalConnected: false,
    externalTargetLabel: null,
    ...overrides,
  }
}

function mountAutomationBridge(initial: AutomationRuntimeStatus) {
  let latestSettings: AutomationSettings = structuredClone(initial.settings)
  const readStatus = vi.fn(async () => ({ ...initial, settings: latestSettings }))
  const updateSettings = vi.fn(async (patch: AutomationSettingsPatch) => {
    latestSettings = {
      ...latestSettings,
      embeddedBrowser: { ...latestSettings.embeddedBrowser, ...patch.embeddedBrowser },
      externalBrowser: { ...latestSettings.externalBrowser, ...patch.externalBrowser },
      computerUse: { ...latestSettings.computerUse, ...patch.computerUse },
    }
    return latestSettings
  })
  const stopTakeover = vi.fn(async () => {})
  const openPermissionSettings = vi.fn(async () => false)
  const detectBrowsers = vi.fn(async () => [
    {
      id: 'chrome',
      name: 'Google Chrome',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    },
  ])
  const testExternalBrowser = vi.fn(async () => ({
    ok: true,
    browser: 'Chrome/130',
    targetCount: 2,
    mode: 'managed' as const,
  }))

  Object.defineProperty(window, 'dshDesktop', {
    configurable: true,
    value: {
      automation: {
        status: readStatus,
        readSettings: vi.fn(async () => latestSettings),
        updateSettings,
        stopTakeover,
        checkPermissions: vi.fn(async () => initial.permissions),
        openPermissionSettings,
        detectBrowsers,
        testExternalBrowser,
        onStateChanged: vi.fn(() => () => {}),
        onSettingsChanged: vi.fn(() => () => {}),
      },
    },
  })

  return {
    readStatus,
    updateSettings,
    stopTakeover,
    openPermissionSettings,
    detectBrowsers,
    testExternalBrowser,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  }
})

afterEach(() => {
  cleanup()
})

describe('AutomationSettings 浏览器与桌面操控设置页', () => {
  it('展示页头、安全回退警告，并对调试端口执行草稿缓冲与范围校验', async () => {
    const initial = buildAutomationStatus({
      externalConnected: true,
      externalTargetLabel: 'Chrome/130',
    })
    initial.settings.warning = '检测到旧配置已安全回退'
    initial.settings.embeddedBrowser.enabled = true
    initial.settings.externalBrowser.enabled = true
    initial.settings.externalBrowser.mode = 'attached'
    initial.settings.externalBrowser.attachPort = 9222
    const bridge = mountAutomationBridge(initial)

    render(<AutomationSettingsPage />)
    await screen.findByText('部分自动化设置已安全回退')
    expect(screen.getByRole('heading', { name: '浏览器与桌面操控' })).toBeTruthy()
    expect(
      screen.getByText('管理 Agent 使用内置浏览器、外置浏览器与系统桌面操控的授权和安全边界。'),
    ).toBeTruthy()
    expect(screen.getByText('已连接 · Chrome/130')).toBeTruthy()

    const savePortBtn = screen.getByRole<HTMLButtonElement>('button', { name: '保存端口' })
    const portInput = screen.getByLabelText<HTMLInputElement>('外置浏览器调试端口')
    expect(savePortBtn.disabled).toBe(true)

    fireEvent.change(portInput, { target: { value: '9333' } })
    expect(bridge.updateSettings).not.toHaveBeenCalled()
    expect(savePortBtn.disabled).toBe(false)

    fireEvent.blur(portInput)
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        externalBrowser: { attachPort: 9333 },
      })
    })
    await waitFor(() => expect(portInput.disabled).toBe(false))

    bridge.updateSettings.mockClear()
    fireEvent.change(portInput, { target: { value: '80' } })
    expect(savePortBtn.disabled).toBe(true)
    await screen.findByText('端口号需为 1024 至 65535 之间的整数')
    fireEvent.blur(portInput)
    expect(bridge.updateSettings).not.toHaveBeenCalled()
  })

  it('校验并规范化白黑名单来源，支持多行粘贴、逗号批量添加与单项移除', async () => {
    const initial = buildAutomationStatus()
    initial.settings.embeddedBrowser.enabled = true
    initial.settings.embeddedBrowser.allowedOrigins = ['https://docs.example.com']
    const bridge = mountAutomationBridge(initial)

    render(<AutomationSettingsPage />)
    await screen.findByText('https://docs.example.com')

    const allowInput = screen.getByLabelText('内置浏览器信任网站地址')
    fireEvent.change(allowInput, { target: { value: 'not-a-valid-origin' } })
    fireEvent.click(screen.getByRole('button', { name: '添加到内置浏览器信任白名单' }))
    await screen.findByText(/请包含 http:\/\/ 或 https:\/\/ 协议头/u)
    expect(bridge.updateSettings).not.toHaveBeenCalled()

    fireEvent.change(allowInput, { target: { value: '' } })
    fireEvent.paste(allowInput, {
      clipboardData: {
        getData: () =>
          'HTTPS://API.Example.com/v1\nhttps://docs.example.com\nhttps://app.example.com/home',
      },
    })
    fireEvent.keyDown(allowInput, { key: 'Enter', code: 'Enter' })
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        embeddedBrowser: {
          allowedOrigins: [
            'https://docs.example.com',
            'https://api.example.com',
            'https://app.example.com',
          ],
        },
      })
    })

    bridge.updateSettings.mockClear()
    fireEvent.change(allowInput, {
      target: { value: 'https://api.example.com, https://portal.example.com/dashboard' },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加到内置浏览器信任白名单' }))
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        embeddedBrowser: {
          allowedOrigins: [
            'https://docs.example.com',
            'https://api.example.com',
            'https://app.example.com',
            'https://portal.example.com',
          ],
        },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '移除 https://docs.example.com' }))
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        embeddedBrowser: {
          allowedOrigins: [
            'https://api.example.com',
            'https://app.example.com',
            'https://portal.example.com',
          ],
        },
      })
    })

    const blockInput = screen.getByLabelText('禁止访问网站地址')
    fireEvent.change(blockInput, { target: { value: 'https://bank.example.com/login' } })
    fireEvent.click(screen.getByRole('button', { name: '添加到禁止访问黑名单' }))
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        embeddedBrowser: {
          blockedOrigins: ['https://bank.example.com'],
        },
      })
    })
    await screen.findByText('https://bank.example.com')
  })

  it('托管外置浏览器支持保存自定义路径并执行连接测试', async () => {
    const initial = buildAutomationStatus()
    initial.settings.externalBrowser.enabled = true
    initial.settings.externalBrowser.mode = 'managed'
    const bridge = mountAutomationBridge(initial)

    render(<AutomationSettingsPage />)
    const applyBtn = await screen.findByRole<HTMLButtonElement>('button', { name: '应用路径' })
    expect(applyBtn.disabled).toBe(true)

    const pathInput = screen.getByLabelText('自定义浏览器可执行路径')
    fireEvent.change(pathInput, { target: { value: '/opt/chrome/chrome' } })
    expect(applyBtn.disabled).toBe(false)

    fireEvent.keyDown(pathInput, { key: 'Enter', code: 'Enter' })
    await waitFor(() => {
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        externalBrowser: { executablePath: '/opt/chrome/chrome' },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText(/已连接外置浏览器：Chrome\/130/u)
    expect(bridge.testExternalBrowser).toHaveBeenCalledTimes(1)
  })

  it('接管运行中展示急停横幅、剥离 IPC 前缀错误并反馈系统权限跳转失败', async () => {
    const initial = buildAutomationStatus({
      takeover: {
        active: true,
        kind: 'computer-use',
        sessionId: 's-1',
        targetLabel: 'Notes',
        stepCount: 2,
        killSwitchShortcut: 'Control+Shift+F12',
        lastStoppedReason: null,
      },
    })
    const bridge = mountAutomationBridge(initial)
    bridge.stopTakeover.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'dsh-desktop:automation:stop-takeover': Error: 急停超时",
      ),
    )

    render(<AutomationSettingsPage />)
    await screen.findByText('Agent 正在接管：Notes')
    expect(screen.getByText('已执行 2 步')).toBeTruthy()
    expect(screen.getByText('Ctrl+Shift+F12').tagName.toLowerCase()).toBe('kbd')

    fireEvent.click(screen.getByRole('button', { name: '立即停止' }))
    await screen.findByText('急停超时')
    expect(screen.queryByText(/Error invoking remote method/u)).toBeNull()

    expect(screen.getByText('原生驱动')).toBeTruthy()
    expect(screen.getByText('屏幕录制')).toBeTruthy()
    expect(screen.getByText('辅助功能')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '打开辅助功能系统设置' }))
    await screen.findByText(/未能自动打开系统设置/u)
    expect(bridge.openPermissionSettings).toHaveBeenCalledWith('accessibility')
  })
})
