/**
 * 自定义桌面窗口控制器单元测试（运行在 Vitest Node 进程）：
 * 验证分数缩放像素裁切、全屏/最大化状态机互切（含 Windows thickFrame: false 行为与 F11）、
 * 信任来源与动作/编辑白名单、Acrylic 合成与无障碍实色降级及容错重探、以及关闭/销毁全量解绑；
 * 仅使用内存窗口与 `nativeTheme` 桩，无真实窗口副作用。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const controllerMocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  themeListeners: new Set<() => void>(),
  setBackgroundEnabled: vi.fn(),
  disposeBackground: vi.fn(),
  onBackgroundFailure: undefined as ((error: unknown) => void) | undefined,
  cornerRadius: 26,
  nativeThemeState: {
    prefersReducedTransparency: false,
    shouldUseHighContrastColors: false,
    inForcedColorsMode: false,
    shouldUseDarkColors: true,
  },
}))

vi.mock('../src/main/window-background.ts', () => ({
  installWindowBackground: (
    _window: unknown,
    _platform: string,
    onFailure: (error: unknown) => void,
  ) => {
    controllerMocks.onBackgroundFailure = onFailure
    return {
      setEnabled: controllerMocks.setBackgroundEnabled,
      dispose: controllerMocks.disposeBackground,
      readCornerRadius: () => controllerMocks.cornerRadius,
      readClip: () => undefined,
    }
  },
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      controllerMocks.ipcHandlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      controllerMocks.ipcHandlers.delete(channel)
    },
  },
  nativeTheme: Object.assign(controllerMocks.nativeThemeState, {
    on: (_event: string, listener: () => void) => {
      controllerMocks.themeListeners.add(listener)
    },
    removeListener: (_event: string, listener: () => void) => {
      controllerMocks.themeListeners.delete(listener)
    },
  }),
}))

import { installWindowController, supportsWindowsBackdrop } from '../src/main/window-controller.ts'
import { DESKTOP_WINDOW_CHANNELS, windowClipStyle } from '../src/shared/window.ts'

function notifyThemeChanged() {
  for (const listener of controllerMocks.themeListeners) {
    listener()
  }
}

function createWindowHarness() {
  const flags = { maximized: false, fullscreen: false, resizable: true, destroyed: false }
  const mainFrame = { url: 'file:///mydsh/renderer/index.html' }
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    send: vi.fn(),
    getURL: () => mainFrame.url,
    isDestroyed: () => flags.destroyed,
    cut: vi.fn(),
    copy: vi.fn(),
    paste: vi.fn(),
    pasteAndMatchStyle: vi.fn(),
    selectAll: vi.fn(),
  })

  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => flags.destroyed,
    isMaximized: () => flags.maximized,
    isMinimized: () => false,
    isFullScreen: () => flags.fullscreen,
    isFullScreenable: () => true,
    setFullScreen: vi.fn((next: boolean) => {
      flags.fullscreen = next
      win.emit(next ? 'enter-full-screen' : 'leave-full-screen')
    }),
    getSize: () => [1280, 800],
    setShape: vi.fn(),
    isResizable: () => flags.resizable,
    isMaximizable: () => true,
    isMinimizable: () => true,
    setBackgroundMaterial: vi.fn(),
    setBackgroundColor: vi.fn(),
    minimize: vi.fn(() => {
      win.emit('minimize')
    }),
    maximize: vi.fn(() => {
      flags.maximized = true
      win.emit('maximize')
    }),
    unmaximize: vi.fn(() => {
      flags.maximized = false
      win.emit('unmaximize')
    }),
    close: vi.fn(() => {
      win.emit('close')
    }),
  })

  const ipcEvent = {
    sender: webContents,
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent

  const mount = (osRelease = '10.0.22621') =>
    installWindowController({
      window: win as unknown as BrowserWindow,
      platform: 'win32',
      osRelease,
      isTrustedPage: url =>
        ['file:///mydsh/renderer/index.html', 'file:///mydsh/startup.html'].includes(url),
    })

  return { win, flags, mainFrame, ipcEvent, mount }
}

beforeEach(() => {
  controllerMocks.setBackgroundEnabled.mockReset()
  controllerMocks.disposeBackground.mockReset()
  controllerMocks.onBackgroundFailure = undefined
  controllerMocks.cornerRadius = 26
  Object.assign(controllerMocks.nativeThemeState, {
    prefersReducedTransparency: false,
    shouldUseHighContrastColors: false,
    inForcedColorsMode: false,
    shouldUseDarkColors: true,
  })
})

afterEach(() => {
  controllerMocks.ipcHandlers.clear()
  controllerMocks.themeListeners.clear()
  vi.restoreAllMocks()
})

describe('自定义窗口控制与材质降级', () => {
  it('分数缩放下按原生像素补偿裁切余量，大差值安全归零，非 acrylic 合成置零圆角', () => {
    const baseState = {
      platform: 'win32',
      maximized: false,
      maximizable: true,
      minimizable: true,
      canvasComposition: 'acrylic' as const,
      cornerRadius: 26,
      canvasClip: { width: 542, height: 360, radius: 39 },
    }
    const viewport = { width: 362, height: 240, scale: 1.5 }

    const clip = windowClipStyle(baseState, viewport)
    expect(clip.radius).toBe(26)
    expect(clip.right).toBeCloseTo(2 / 3)
    expect(clip.bottom).toBe(0)

    // 异步缩放或跨 DPI 导致视口差值超过 2 DIP 时归零裁切，防止误裁窗口内容。
    expect(windowClipStyle(baseState, { width: 500, height: 360, scale: 1.5 })).toEqual({
      radius: 26,
      right: 0,
      bottom: 0,
    })
    expect(
      windowClipStyle(
        { ...baseState, canvasClip: { ...baseState.canvasClip, radius: 0 } },
        viewport,
      ).radius,
    ).toBe(0)
    expect(windowClipStyle({ ...baseState, canvasComposition: 'mica' }, viewport)).toEqual({
      radius: 0,
      right: 0,
      bottom: 0,
    })
    expect(windowClipStyle({ ...baseState, canvasComposition: 'opaque' }, viewport)).toEqual({
      radius: 0,
      right: 0,
      bottom: 0,
    })
  })

  it('全屏切换向渲染层同步圆角半径，并校验受信任来源、动作与原生编辑命令白名单', () => {
    const { win, ipcEvent, mount } = createWindowHarness()
    const controller = mount()

    controllerMocks.cornerRadius = 0
    win.emit('enter-full-screen')
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      DESKTOP_WINDOW_CHANNELS.changed,
      expect.objectContaining({ cornerRadius: 0 }),
    )
    controllerMocks.cornerRadius = 26
    win.emit('leave-full-screen')
    expect(controller.read().cornerRadius).toBe(26)

    const readHandler = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.read)!
    const actHandler = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.act)!
    const editHandler = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.edit)!

    for (const untrustedEvent of [
      { ...ipcEvent, sender: {} },
      { ...ipcEvent, senderFrame: null },
      { ...ipcEvent, senderFrame: { url: ipcEvent.senderFrame!.url } },
    ]) {
      expect(() => actHandler(untrustedEvent, 'close')).toThrow('受信任')
    }

    win.webContents.mainFrame.url = 'https://example.com/'
    expect(() => readHandler(ipcEvent)).toThrow('受信任')
    win.webContents.mainFrame.url = 'file:///mydsh/startup.html'
    expect(() => readHandler(ipcEvent)).not.toThrow()
    expect(() => readHandler(ipcEvent, {})).toThrow('参数')

    for (const invalidArgs of [[], ['quit'], [null], [{ action: 'close' }], ['close', {}]]) {
      expect(() => actHandler(ipcEvent, ...invalidArgs)).toThrow('动作无效')
    }
    expect(win.close).not.toHaveBeenCalled()

    for (const command of ['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll'] as const) {
      editHandler(ipcEvent, command)
      expect(win.webContents[command]).toHaveBeenCalledOnce()
    }
    expect(() => editHandler(ipcEvent, 'executeJavaScript')).toThrow('窗口编辑动作无效')
    expect(() => editHandler(ipcEvent, 'copy', 'extra')).toThrow('窗口编辑动作无效')
    expect(() =>
      editHandler(
        { sender: win.webContents, senderFrame: { url: 'https://evil.example/' } },
        'copy',
      ),
    ).toThrow('窗口请求不是来自受信任的本地主页面')

    controller.dispose()
    expect(win.listenerCount('enter-full-screen')).toBe(0)
    expect(win.listenerCount('leave-full-screen')).toBe(0)
    expect(controllerMocks.ipcHandlers.has(DESKTOP_WINDOW_CHANNELS.edit)).toBe(false)
  })

  it('响应最大化、全屏、最小化、关闭保护事件与隐藏到托盘，并拒绝不可缩放窗口最大化', () => {
    const { win, flags, ipcEvent, mount } = createWindowHarness()
    const controller = mount()
    const act = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.act)!

    flags.resizable = false
    expect(controller.read().maximizable).toBe(false)
    expect(() => act(ipcEvent, 'toggle-maximize')).toThrow('不能最大化')

    flags.resizable = true
    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().maximized).toBe(true)
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      DESKTOP_WINDOW_CHANNELS.changed,
      expect.objectContaining({ maximized: true }),
    )
    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().maximized).toBe(false)

    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(true)
    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(false)

    act(ipcEvent, 'minimize')
    expect(win.minimize).toHaveBeenCalledOnce()

    const closeGuard = vi.fn()
    win.on('close', closeGuard)
    act(ipcEvent, 'close')
    expect(closeGuard).toHaveBeenCalledOnce()
    act(ipcEvent, 'hide-to-tray')
    expect(closeGuard).toHaveBeenCalledTimes(2)
    controller.dispose()

    const onHideToTray = vi.fn()
    const macController = installWindowController({
      window: win as unknown as BrowserWindow,
      platform: 'darwin',
      isTrustedPage: url => url === 'file:///mydsh/renderer/index.html',
      onHideToTray,
    })
    controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.act)!(ipcEvent, 'hide-to-tray')
    expect(onHideToTray).toHaveBeenCalledOnce()
    expect(closeGuard).toHaveBeenCalledTimes(2)
    macController.dispose()
  })

  it('Windows thickFrame: false 下 isFullScreen 恒为 false 时仍精确恢复全屏、最大化边界与 F11', () => {
    const { win, flags, ipcEvent, mount } = createWindowHarness()
    let currentBounds = { x: 100, y: 80, width: 1280, height: 800 }
    let restoredFromMax = { ...currentBounds }

    // 模拟 Windows 无厚边框窗口特性：isFullScreen() 恒 false，且最大化态需先还原才能全屏。
    win.isFullScreen = () => false
    Object.assign(win, {
      getBounds: vi.fn(() => ({ ...currentBounds })),
      setBounds: vi.fn((next: typeof currentBounds) => {
        currentBounds = { ...next }
      }),
    })
    win.maximize.mockImplementation(() => {
      restoredFromMax = { ...currentBounds }
      flags.maximized = true
      currentBounds = { x: -8, y: -8, width: 2576, height: 1408 }
      win.emit('maximize')
    })
    win.unmaximize.mockImplementation(() => {
      flags.maximized = false
      currentBounds = { ...restoredFromMax }
      win.emit('unmaximize')
    })
    win.setFullScreen.mockImplementation((enter: boolean) => {
      if (enter) {
        if (!flags.maximized) currentBounds = { x: 0, y: 0, width: 2560, height: 1440 }
        win.emit('enter-full-screen')
      } else {
        win.emit('leave-full-screen')
      }
    })

    const controller = mount()
    const act = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.act)!

    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(true)
    expect(currentBounds).toEqual({ x: 0, y: 0, width: 2560, height: 1440 })
    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(false)
    expect(currentBounds).toEqual({ x: 100, y: 80, width: 1280, height: 800 })

    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().maximized).toBe(true)
    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(true)
    expect(controller.read().maximized).toBe(false)
    expect(currentBounds).toEqual({ x: 0, y: 0, width: 2560, height: 1440 })
    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(false)
    expect(controller.read().maximized).toBe(true)
    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().maximized).toBe(false)
    expect(currentBounds).toEqual({ x: 100, y: 80, width: 1280, height: 800 })

    act(ipcEvent, 'toggle-fullscreen')
    expect(controller.read().fullscreen).toBe(true)
    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().fullscreen).toBe(false)
    expect(controller.read().maximized).toBe(true)
    act(ipcEvent, 'toggle-maximize')
    expect(controller.read().maximized).toBe(false)
    expect(currentBounds).toEqual({ x: 100, y: 80, width: 1280, height: 800 })

    const preventDefault = vi.fn()
    win.webContents.emit(
      'before-input-event',
      { preventDefault },
      {
        type: 'keyDown',
        key: 'F11',
        isAutoRepeat: false,
        alt: false,
        control: false,
        meta: false,
        shift: false,
      },
    )
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(controller.read().fullscreen).toBe(true)

    controller.dispose()
    expect(win.webContents.listenerCount('before-input-event')).toBe(0)
  })

  it('窗口销毁时彻底注销所有 IPC、主题与事件监听并拒绝迟到的窗口动作', () => {
    const { win, flags, ipcEvent, mount } = createWindowHarness()
    const controller = mount()
    const act = controllerMocks.ipcHandlers.get(DESKTOP_WINDOW_CHANNELS.act)!
    const rawContents = win.webContents

    Object.defineProperty(win, 'webContents', {
      get: () => {
        if (flags.destroyed) throw new Error('窗口已销毁，不能重新读取 WebContents')
        return rawContents
      },
    })

    flags.destroyed = true
    win.emit('closed')

    expect(controllerMocks.ipcHandlers.size).toBe(0)
    expect(controllerMocks.themeListeners.size).toBe(0)
    expect(win.listenerCount('resize')).toBe(0)
    expect(rawContents.listenerCount('did-finish-load')).toBe(0)
    expect(() => act(ipcEvent, 'close')).toThrow('受信任')

    controller.dispose()
    expect(controllerMocks.disposeBackground).toHaveBeenCalledOnce()
  })

  it('Windows 11 新版启用 acrylic 并在旧版系统、无障碍开关及原生背景异常时降级为实色与支持恢复', () => {
    expect(supportsWindowsBackdrop('win32', '10.0.22000')).toBe(false)
    expect(supportsWindowsBackdrop('darwin', '24.0.0')).toBe(false)

    const legacyHarness = createWindowHarness()
    const legacyController = legacyHarness.mount('10.0.22000')
    expect(legacyController.read().canvasComposition).toBe('opaque')
    expect(legacyHarness.win.setBackgroundMaterial).not.toHaveBeenCalled()
    legacyController.dispose()

    const modernHarness = createWindowHarness()
    const modernController = modernHarness.mount()
    expect(modernController.read().canvasComposition).toBe('acrylic')
    expect(modernHarness.win.setBackgroundMaterial).toHaveBeenLastCalledWith('acrylic')
    expect(controllerMocks.setBackgroundEnabled).toHaveBeenLastCalledWith(true)
    expect(modernHarness.win.setBackgroundColor).toHaveBeenLastCalledWith('#00000000')

    const accessibilityFlags = [
      'prefersReducedTransparency',
      'shouldUseHighContrastColors',
      'inForcedColorsMode',
    ] as const
    for (const flag of accessibilityFlags) {
      controllerMocks.nativeThemeState[flag] = true
      notifyThemeChanged()
      expect(modernController.read().canvasComposition).toBe('opaque')
      expect(modernHarness.win.setBackgroundMaterial).toHaveBeenLastCalledWith('none')
      expect(controllerMocks.setBackgroundEnabled).toHaveBeenLastCalledWith(false)

      controllerMocks.nativeThemeState[flag] = false
      notifyThemeChanged()
      expect(modernController.read().canvasComposition).toBe('acrylic')
    }
    modernController.dispose()

    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // setBackgroundMaterial 抛错时永久降级并跟随明暗主题切换实底色。
    const materialFail = createWindowHarness()
    materialFail.win.setBackgroundMaterial.mockImplementationOnce(() => {
      throw new Error('原生合成不可用')
    })
    const materialFailCtrl = materialFail.mount()
    expect(materialFailCtrl.read().canvasComposition).toBe('opaque')
    expect(materialFail.win.setBackgroundColor).toHaveBeenLastCalledWith('#101113')
    controllerMocks.nativeThemeState.shouldUseDarkColors = false
    notifyThemeChanged()
    expect(materialFail.win.setBackgroundMaterial).toHaveBeenLastCalledWith('none')
    expect(materialFail.win.setBackgroundColor).toHaveBeenLastCalledWith('#f3f4f6')
    materialFailCtrl.dispose()

    // 原生视觉启用或运行中尺寸回调失败时关停整窗背景；dispose 异常不阻碍监听注销。
    const initFail = createWindowHarness()
    controllerMocks.setBackgroundEnabled.mockImplementationOnce(() => {
      throw new Error('视觉创建失败')
    })
    const initFailCtrl = initFail.mount()
    expect(initFailCtrl.read().canvasComposition).toBe('opaque')
    expect(initFail.win.setBackgroundMaterial).toHaveBeenLastCalledWith('none')
    expect(controllerMocks.setBackgroundEnabled).toHaveBeenLastCalledWith(false)
    initFailCtrl.dispose()

    const runtimeFail = createWindowHarness()
    const runtimeFailCtrl = runtimeFail.mount()
    expect(runtimeFailCtrl.read().canvasComposition).toBe('acrylic')
    controllerMocks.onBackgroundFailure?.(new Error('视觉尺寸更新失败'))
    expect(runtimeFailCtrl.read().canvasComposition).toBe('opaque')
    expect(runtimeFail.win.setBackgroundMaterial).toHaveBeenLastCalledWith('none')
    controllerMocks.disposeBackground.mockImplementationOnce(() => {
      throw new Error('视觉释放失败')
    })
    runtimeFailCtrl.dispose()
    expect(controllerMocks.ipcHandlers.size).toBe(0)
    expect(controllerMocks.themeListeners.size).toBe(0)
    expect(runtimeFail.win.eventNames()).toEqual([])
    expect(runtimeFail.win.webContents.eventNames()).toEqual([])

    // 瞬态失败后切换无障碍透明开关，允许重新探测并恢复 acrylic。
    const recoverHarness = createWindowHarness()
    controllerMocks.setBackgroundEnabled.mockImplementationOnce(() => {
      throw new Error('首次瞬态失败')
    })
    const recoverCtrl = recoverHarness.mount()
    expect(recoverCtrl.read().canvasComposition).toBe('opaque')
    controllerMocks.nativeThemeState.prefersReducedTransparency = true
    notifyThemeChanged()
    controllerMocks.nativeThemeState.prefersReducedTransparency = false
    notifyThemeChanged()
    expect(recoverCtrl.read().canvasComposition).toBe('acrylic')
    recoverCtrl.dispose()
  })
})
