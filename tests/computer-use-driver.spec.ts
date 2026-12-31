/**
 * 系统级 Computer Use 驱动单元测试（运行在 Vitest Node 进程）：
 * 模拟 Electron 屏幕/剪贴板与原生插件，覆盖 ScreenCaptureKit/PrintWindow 截帧、
 * `@uN` 无障碍直达、窗口平移坐标补偿、剪贴板安全回退、全屏 Z 序防自锁、
 * 异步原生接口优先级、拖拽终点越界拦截及释放后拒绝调用。
 * 每个用例结束前显式调用 driver.dispose() 释放光标层与状态缓存。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ComputerUseNativeAddon } from '../src/main/automation/computer-use-native.ts'
import type { ComputerUseWindowInfo } from '../src/main/automation/computer-use-policy.ts'
import type {
  VirtualCursorActionEvent,
  VirtualCursorOverlayController,
} from '../src/main/automation/virtual-cursor-overlay.ts'
import {
  createDefaultAutomationSettings,
  type AutomationSettings,
} from '../src/shared/automation.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const electronStub = vi.hoisted(() => ({
  getSources: vi.fn(),
  clipboardContent: '用户原剪贴板内容',
  writeClipboard: vi.fn(),
}))

vi.mock('electron', () => ({
  clipboard: {
    readText: () => electronStub.clipboardContent,
    writeText: electronStub.writeClipboard,
  },
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      label: '主屏',
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 2,
    }),
    getAllDisplays: () => [
      {
        id: 1,
        label: '主屏',
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        scaleFactor: 2,
      },
    ],
  },
  desktopCapturer: { getSources: electronStub.getSources },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({ toPNG: () => ONE_PIXEL_PNG, toJPEG: () => ONE_PIXEL_PNG }),
      toPNG: () => ONE_PIXEL_PNG,
      toJPEG: () => ONE_PIXEL_PNG,
    }),
  },
  shell: { openExternal: vi.fn() },
}))

import { createComputerUseDriver } from '../src/main/automation/computer-use-driver.ts'

const EXPECTED_CAPTURE_METHOD =
  process.platform === 'win32' ? 'win32-printwindow' : 'screencapturekit'

function createThumbnailStub(width: number, height: number) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    crop: () => createThumbnailStub(width, height),
    resize: (next: { width: number; height: number }) =>
      createThumbnailStub(next.width, next.height),
    toPNG: () => ONE_PIXEL_PNG,
    toJPEG: () => ONE_PIXEL_PNG,
  }
}

function createDriverHarness(windowsState: { items: ComputerUseWindowInfo[] }) {
  let pointer = { x: 100, y: 100 }
  const addon: ComputerUseNativeAddon = {
    checkPermissions: () => ({ accessibility: true, screenRecording: true }),
    requestPermissions: () => ({ accessibility: true, screenRecording: true }),
    listWindows: () => windowsState.items,
    focusWindow: vi.fn(() => true),
    captureWindowPng: vi.fn((windowId: number) => {
      const matched = windowsState.items.find(win => win.windowId === windowId)
      return matched ? { png: ONE_PIXEL_PNG, bounds: matched.bounds } : null
    }),
    getUiTree: vi.fn(() => [
      {
        role: 'AXButton',
        title: '点赞',
        value: '',
        editable: false,
        pressable: true,
        bounds: { x: 260, y: 220, width: 80, height: 40 },
      },
      {
        role: 'AXTextField',
        title: '搜索框',
        value: '',
        editable: true,
        pressable: false,
        bounds: { x: 200, y: 140, width: 200, height: 32 },
      },
    ]),
    axPressAt: vi.fn(() => true),
    axSetTextAt: vi.fn(() => true),
    // 跟随注入动作同步更新坐标，避免连续点击在非后台平台上被误判为用户抢夺鼠标。
    getCursorPosition: vi.fn(() => ({ ...pointer })),
    mouseMove: vi.fn((x: number, y: number) => {
      pointer = { x, y }
      return true
    }),
    mouseClick: vi.fn((x: number, y: number) => {
      pointer = { x, y }
      return true
    }),
    mouseDrag: vi.fn((_fx: number, _fy: number, tx: number, ty: number) => {
      pointer = { x: tx, y: ty }
      return true
    }),
    mouseScroll: vi.fn(() => true),
    keyTap: vi.fn(() => true),
    typeText: vi.fn(() => true),
    releaseAllModifiers: vi.fn(() => true),
  }

  const emittedCursorEvents: VirtualCursorActionEvent[] = []
  const hiddenTransitions: boolean[] = []
  const overlay: VirtualCursorOverlayController = {
    showAction: vi.fn(async event => {
      emittedCursorEvents.push(event)
    }),
    setCaptureHidden: vi.fn(hidden => {
      hiddenTransitions.push(hidden)
    }),
    hide: vi.fn(),
    dispose: vi.fn(),
  }

  const baseSettings = createDefaultAutomationSettings()
  const settings: AutomationSettings = {
    ...baseSettings,
    computerUse: { ...baseSettings.computerUse, enabled: true, scope: 'display' },
  }

  const driver = createComputerUseDriver({
    addon,
    selfPid: 9999,
    headless: false,
    cursorOverlay: overlay,
  })

  return { addon, overlay, emittedCursorEvents, hiddenTransitions, settings, driver }
}

describe('Computer Use 驱动截帧、AX 直达与防自锁保护', () => {
  it('优先去阴影截帧并返回 @uN 索引，支持后台 AX 交互、窗口位移补偿与剪贴板恢复', async () => {
    const windowsState = {
      items: [
        {
          windowId: 1,
          pid: 9999,
          appName: 'MyDSH',
          bundleId: 'com.mydsh.desktop',
          title: 'MyDSH',
          bounds: { x: 0, y: 0, width: 700, height: 800 },
          layer: 0,
          isFrontmost: true,
        },
        {
          windowId: 42,
          pid: 2026,
          appName: 'Notes',
          bundleId: 'com.apple.Notes',
          title: '备忘录',
          bounds: { x: 100, y: 100, width: 800, height: 600 },
          layer: 0,
          isFrontmost: false,
        },
      ],
    }

    const { addon, overlay, emittedCursorEvents, hiddenTransitions, settings, driver } =
      createDriverHarness(windowsState)
    const signal = AbortSignal.timeout(5_000)

    const shot = (await driver.call('screenshot', { windowId: 42 }, signal, settings)) as {
      captureId: string
      captureMethod: string
      elementsCount: number
      elementsSummary: string
    }
    expect(shot.captureMethod).toBe(EXPECTED_CAPTURE_METHOD)
    expect(shot.elementsCount).toBe(2)
    expect(shot.elementsSummary).toContain('@u1 [button] "点赞"')
    expect(shot.elementsSummary).toContain('@u2 [textfield] "搜索框"')
    expect(hiddenTransitions).toEqual([true, false])

    const directClick = (await driver.call(
      'click',
      { captureId: shot.captureId, ref: '@u1' },
      signal,
      settings,
    )) as { ok: boolean; deliveryMethod: string; systemX: number; systemY: number }
    expect(directClick.ok).toBe(true)
    expect(directClick.systemX).toBe(300)
    expect(directClick.systemY).toBe(240)
    if (process.platform === 'darwin') {
      expect(directClick.deliveryMethod).toBe('ax-background')
      expect(addon.axPressAt).toHaveBeenCalledWith(2026, 300, 240)
      expect(addon.mouseClick).not.toHaveBeenCalled()
    }
    expect(emittedCursorEvents.at(-1)).toMatchObject({
      kind: 'click',
      x: 300,
      y: 240,
      label: 'AI · 点击',
    })

    windowsState.items = [
      windowsState.items[0]!,
      { ...windowsState.items[1]!, bounds: { x: 150, y: 130, width: 800, height: 600 } },
    ]
    ;(addon.axPressAt as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
    const shiftedClick = (await driver.call(
      'click',
      { captureId: shot.captureId, ref: '@u1' },
      signal,
      settings,
    )) as { ok: boolean; deliveryMethod: string; systemX: number; systemY: number }
    expect(shiftedClick.systemX).toBe(350)
    expect(shiftedClick.systemY).toBe(270)
    if (process.platform === 'darwin') {
      expect(shiftedClick.deliveryMethod).toBe('hid-micro-activate')
      expect(addon.mouseClick).toHaveBeenCalledWith(350, 270, 0, 1, 0, 2026, 42, true)
    }

    electronStub.writeClipboard.mockClear()
    const axInput = (await driver.call(
      'type',
      { captureId: shot.captureId, ref: '@u2', text: '极客湾测试', clear: true },
      signal,
      settings,
    )) as { ok: boolean; deliveryMethod: string }
    expect(axInput.ok).toBe(true)
    if (process.platform === 'darwin') {
      expect(axInput.deliveryMethod).toBe('ax-background')
      expect(addon.axSetTextAt).toHaveBeenCalledWith(2026, 350, 186, '极客湾测试')
      expect(electronStub.writeClipboard).not.toHaveBeenCalled()
    }

    ;(addon.axSetTextAt as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
    const pasteInput = (await driver.call(
      'type',
      { captureId: shot.captureId, ref: '@u2', text: '回退粘贴', submit: true },
      signal,
      settings,
    )) as { ok: boolean }
    expect(pasteInput.ok).toBe(true)
    expect(electronStub.writeClipboard).toHaveBeenCalledWith('回退粘贴')
    expect(electronStub.writeClipboard).toHaveBeenLastCalledWith('用户原剪贴板内容')

    driver.releaseInputs()
    expect(overlay.hide).toHaveBeenCalledOnce()
    await driver.dispose()
    expect(overlay.dispose).toHaveBeenCalledOnce()
  })

  it('全屏模式下按坐标 Z 序阻断自身窗口点击并放行旁侧应用', async () => {
    const windowsState = {
      items: [
        {
          windowId: 1,
          pid: 9999,
          appName: 'MyDSH',
          bundleId: 'com.mydsh.desktop',
          title: 'MyDSH',
          bounds: { x: 0, y: 0, width: 700, height: 800 },
          layer: 0,
          isFrontmost: true,
        },
        {
          windowId: 88,
          pid: 3000,
          appName: 'Google Chrome',
          bundleId: 'com.google.Chrome',
          title: 'Bilibili',
          bounds: { x: 720, y: 0, width: 720, height: 800 },
          layer: 0,
          isFrontmost: false,
        },
      ],
    }
    electronStub.getSources.mockResolvedValue([
      { id: 'screen:1:0', display_id: '1', thumbnail: createThumbnailStub(1440, 900) },
    ])

    const { addon, settings, driver } = createDriverHarness(windowsState)
    const signal = AbortSignal.timeout(5_000)
    try {
      const fullShot = (await driver.call('screenshot', {}, signal, settings)) as {
        captureId: string
      }

      await expect(
        driver.call('click', { captureId: fullShot.captureId, x: 100, y: 100 }, signal, settings),
      ).rejects.toThrow('防自锁保护')

      ;(addon.axPressAt as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
      const chromeClick = (await driver.call(
        'click',
        { captureId: fullShot.captureId, x: 960, y: 200 },
        signal,
        settings,
      )) as { ok: boolean }
      expect(chromeClick.ok).toBe(true)
      expect(addon.mouseClick).toHaveBeenCalled()
    } finally {
      await driver.dispose()
    }
  })

  it('优先调用原生异步接口，且原生门禁返回 false 时统一抛出 SELF_LOCK_GUARD', async () => {
    const windowsState = {
      items: [
        {
          windowId: 77,
          pid: 4040,
          appName: 'Safari',
          bundleId: 'com.apple.Safari',
          title: 'Safari',
          bounds: { x: 100, y: 80, width: 800, height: 600 },
          layer: 0,
          isFrontmost: false,
        },
      ],
    }
    const { addon, settings, driver } = createDriverHarness(windowsState)
    addon.captureWindowPngAsync = vi.fn(async () => ({
      png: ONE_PIXEL_PNG,
      bounds: windowsState.items[0]!.bounds,
    }))
    addon.getUiTreeAsync = vi.fn(async () => [
      {
        role: 'AXButton',
        title: '提交',
        value: '',
        editable: false,
        pressable: true,
        bounds: { x: 200, y: 180, width: 80, height: 32 },
      },
    ])
    addon.axPressAtAsync = vi.fn(async () => false)
    addon.mouseClickAsync = vi.fn(async () => false)
    addon.keyTapAsync = vi.fn(async () => false)

    const signal = AbortSignal.timeout(5_000)
    try {
      const shot = (await driver.call('screenshot', { windowId: 77 }, signal, settings)) as {
        captureId: string
        captureMethod: string
        elementsCount: number
      }
      expect(shot.captureMethod).toBe(EXPECTED_CAPTURE_METHOD)
      expect(shot.elementsCount).toBe(1)
      expect(addon.captureWindowPngAsync).toHaveBeenCalledOnce()
      expect(addon.getUiTreeAsync).toHaveBeenCalledOnce()
      expect(addon.captureWindowPng).not.toHaveBeenCalled()
      expect(addon.getUiTree).not.toHaveBeenCalled()

      await expect(
        driver.call('click', { captureId: shot.captureId, ref: '@u1' }, signal, settings),
      ).rejects.toThrow('SELF_LOCK_GUARD')
      await expect(driver.call('key', { key: 'Enter' }, signal, settings)).rejects.toThrow(
        'SELF_LOCK_GUARD',
      )
      await expect(driver.call('type', { text: 'hello' }, signal, settings)).rejects.toThrow(
        'SELF_LOCK_GUARD',
      )
    } finally {
      await driver.dispose()
    }
  })

  it('拦截至自身窗口的拖拽终点、单窗口模式下未指定目标的按键及释放后的请求', async () => {
    const windowsState = {
      items: [
        {
          windowId: 1,
          pid: 9999,
          appName: 'MyDSH',
          bundleId: 'com.mydsh.desktop',
          title: 'MyDSH',
          bounds: { x: 0, y: 0, width: 600, height: 800 },
          layer: 0,
          isFrontmost: true,
        },
        {
          windowId: 88,
          pid: 3000,
          appName: 'Google Chrome',
          bundleId: 'com.google.Chrome',
          title: 'Chrome',
          bounds: { x: 640, y: 0, width: 800, height: 800 },
          layer: 0,
          isFrontmost: false,
        },
      ],
    }
    electronStub.getSources.mockResolvedValue([
      { id: 'screen:1:0', display_id: '1', thumbnail: createThumbnailStub(1440, 900) },
    ])

    const { settings, driver } = createDriverHarness(windowsState)
    const signal = AbortSignal.timeout(5_000)
    const shot = (await driver.call('screenshot', {}, signal, settings)) as { captureId: string }

    await expect(
      driver.call(
        'drag',
        { captureId: shot.captureId, fromX: 960, fromY: 200, toX: 160, toY: 200 },
        signal,
        settings,
      ),
    ).rejects.toThrow('防自锁保护')

    const singleWindowSettings: AutomationSettings = {
      ...settings,
      computerUse: { ...settings.computerUse, scope: 'window' },
    }
    await expect(
      driver.call('key', { key: 'Enter' }, signal, singleWindowSettings),
    ).rejects.toThrow('仅单窗口')

    await driver.dispose()
    await expect(driver.call('status', {}, signal, settings)).rejects.toThrow('已释放')
  })
})
