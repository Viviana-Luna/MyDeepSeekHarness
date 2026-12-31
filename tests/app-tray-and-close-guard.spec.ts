/**
 * 系统托盘控制器与窗口关闭/Alt+F4 确认协调器单元测试：
 * 验证 Windows / macOS 托盘装配与销毁、普通关闭隐藏至托盘、验收模式直通真实关闭，
 * 以及 Windows `Alt+F4` 退出确认弹窗与未保存文档保护的联动。
 */
import { EventEmitter } from 'node:events'
import {
  dialog,
  type BrowserWindow,
  type Event as ElectronEvent,
  type Input,
  type IpcMainInvokeEvent,
  type Menu,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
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
  dialog: {
    showMessageBox: vi.fn(),
  },
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => ({ template })),
  },
  Tray: vi.fn(),
}))

import { installAppTray, type TrayLike } from '../src/main/lifecycle/app-tray.ts'
import {
  installWindowCloseGuard,
  isWindowsAltF4Input,
  LIFECYCLE_CHANNELS,
  type AltF4ExitChoice,
} from '../src/main/lifecycle/window-close-guard.ts'

function createFakeTray() {
  const listeners = new Map<string, Array<() => void>>()
  let destroyed = false
  let contextMenu: unknown = null
  let toolTip = ''
  const tray: TrayLike & {
    emit(event: 'click' | 'double-click'): void
    getToolTip(): string
    getContextMenu(): unknown
  } = {
    setToolTip(value: string) {
      toolTip = value
    },
    setContextMenu(menu: Menu | null) {
      contextMenu = menu
    },
    on(event: 'click' | 'double-click', listener: () => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return tray
    },
    removeAllListeners() {
      listeners.clear()
      return tray
    },
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true
    }),
    emit(event: 'click' | 'double-click') {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    getToolTip: () => toolTip,
    getContextMenu: () => contextMenu,
  }
  return tray
}

function createFakeIcon() {
  const resize = vi.fn(
    (opts: { width: number; height: number; quality: string }) =>
      ({ resized: opts }) as unknown as NativeImage,
  )
  return { icon: { resize } as unknown as NativeImage, resize }
}

function createFakeWindow(url = 'file:///mydsh/renderer/index.html') {
  const state = { visible: true, minimized: false, destroyed: false, url }
  const mainFrame = { url }
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    getURL: () => state.url,
    isDestroyed: () => state.destroyed,
    send: vi.fn(),
  })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    hide: vi.fn(() => {
      state.visible = false
    }),
    show: vi.fn(() => {
      state.visible = true
    }),
    restore: vi.fn(() => {
      state.minimized = false
    }),
    focus: vi.fn(),
    close: vi.fn(() => {
      const closeEvent = { preventDefault: vi.fn() }
      win.emit('close', closeEvent)
      return closeEvent
    }),
  })
  const event = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
  return { win, webContents, state, event }
}

beforeEach(() => {
  mocked.handlers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('installAppTray', () => {
  it('验收模式禁用托盘时不创建系统托盘实例', () => {
    const { icon } = createFakeIcon()
    const createTray = vi.fn()
    const controller = installAppTray({
      icon,
      enabled: false,
      onShowWindow: vi.fn(),
      onNewChat: vi.fn(),
      onRequestQuit: vi.fn(),
      createTray,
    })
    expect(controller.active).toBe(false)
    expect(createTray).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('在 Windows 平台按 32px 渲染图标、支持单击唤窗与右键菜单，销毁后幂等清理', () => {
    const { icon, resize } = createFakeIcon()
    const tray = createFakeTray()
    const onShowWindow = vi.fn()
    const onNewChat = vi.fn()
    const onRequestQuit = vi.fn()
    let builtTemplate: MenuItemConstructorOptions[] = []
    const controller = installAppTray({
      icon,
      enabled: true,
      platform: 'win32',
      onShowWindow,
      onNewChat,
      onRequestQuit,
      createTray: () => tray,
      buildMenu: template => {
        builtTemplate = template
        return { template } as unknown as Menu
      },
    })

    expect(controller.active).toBe(true)
    expect(resize).toHaveBeenCalledWith({ width: 32, height: 32, quality: 'best' })
    expect(tray.getToolTip()).toBe('MyDSH')
    expect(builtTemplate.map(item => item.label ?? item.type)).toEqual([
      '显示 MyDSH',
      '新建聊天',
      'separator',
      '退出 MyDSH',
    ])

    tray.emit('click')
    expect(onShowWindow).toHaveBeenCalledTimes(1)
    builtTemplate[1]?.click?.(undefined as never, undefined as never, undefined as never)
    expect(onNewChat).toHaveBeenCalledTimes(1)
    builtTemplate[3]?.click?.(undefined as never, undefined as never, undefined as never)
    expect(onRequestQuit).toHaveBeenCalledTimes(1)

    controller.dispose()
    controller.dispose()
    expect(tray.destroy).toHaveBeenCalledTimes(1)
  })

  it('在 macOS 平台按 18px 渲染菜单栏图标且不覆盖点击展开菜单，初始化失败时安全降级', () => {
    const { icon, resize } = createFakeIcon()
    const tray = createFakeTray()
    const onShowWindow = vi.fn()
    const macController = installAppTray({
      icon,
      enabled: true,
      platform: 'darwin',
      onShowWindow,
      onNewChat: vi.fn(),
      onRequestQuit: vi.fn(),
      createTray: () => tray,
      buildMenu: template => ({ template }) as unknown as Menu,
    })
    expect(macController.active).toBe(true)
    expect(resize).toHaveBeenCalledWith({ width: 18, height: 18, quality: 'best' })
    tray.emit('click')
    expect(onShowWindow).not.toHaveBeenCalled()
    macController.dispose()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fallback = installAppTray({
      icon,
      enabled: true,
      platform: 'win32',
      onShowWindow: vi.fn(),
      onNewChat: vi.fn(),
      onRequestQuit: vi.fn(),
      createTray: () => {
        throw new Error('tray unavailable')
      },
    })
    expect(fallback.active).toBe(false)
    expect(warnSpy).toHaveBeenCalled()
  })
})

describe('installWindowCloseGuard', () => {
  it('准确识别 Windows Alt+F4 快捷键并忽略自动连发与 macOS', () => {
    const baseInput = {
      type: 'keyDown',
      key: 'F4',
      alt: true,
      control: false,
      meta: false,
      shift: false,
      isAutoRepeat: false,
    }
    expect(isWindowsAltF4Input(baseInput, 'win32')).toBe(true)
    expect(isWindowsAltF4Input({ ...baseInput, isAutoRepeat: true }, 'win32')).toBe(false)
    expect(isWindowsAltF4Input({ ...baseInput, control: true }, 'win32')).toBe(false)
    expect(isWindowsAltF4Input(baseInput, 'darwin')).toBe(false)
  })

  it('Windows 与 macOS 启用托盘时关闭窗口均隐藏至托盘，禁用托盘时直通未保存关闭保护', async () => {
    const verifyPlatform = async (platform: 'win32' | 'darwin') => {
      mocked.handlers.clear()
      const { win, webContents, event } = createFakeWindow()
      let keepInTray = true
      const guard = installWindowCloseGuard({
        window: win as unknown as BrowserWindow,
        assertSender: vi.fn(),
        isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
        isQuitting: () => false,
        keepInTray: () => keepInTray,
        platform,
        getCloseBehavior: () => 'tray',
        onDocumentEditedChanged: async () => undefined,
        onConfirmQuit: vi.fn(),
      })

      const closeEvent = win.close()
      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)

      // 关闭托盘（如离屏后台验收模式）后，存在未保存文档时走 renderer 确认握手且不得意外唤出隐藏窗口。
      keepInTray = false
      win.show.mockClear()
      win.focus.mockClear()
      const setEdited = mocked.handlers.get(LIFECYCLE_CHANNELS.documentEdited)!
      await setEdited(event, true)
      const verifyClose = win.close()
      expect(verifyClose.preventDefault).toHaveBeenCalledTimes(1)
      expect(webContents.send).toHaveBeenCalledWith(LIFECYCLE_CHANNELS.closeRequested)
      expect(win.show).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
      guard.dispose()
    }
    await verifyPlatform('win32')
    await verifyPlatform('darwin')
  })

  it('Windows Alt+F4 弹出确认框，支持最小化到托盘、取消与带未保存保护的退出应用', async () => {
    const { win, webContents, state, event } = createFakeWindow()
    let nextChoice: AltF4ExitChoice = 'tray'
    let resolveConfirm: ((choice: AltF4ExitChoice) => void) | null = null
    const confirmAltF4Exit = vi.fn(
      () =>
        new Promise<AltF4ExitChoice>(resolve => {
          resolveConfirm = resolve
        }),
    )
    const onConfirmQuit = vi.fn()
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'win32',
      confirmAltF4Exit,
      onDocumentEditedChanged: async () => undefined,
      onConfirmQuit,
    })

    const altF4Input = {
      type: 'keyDown',
      key: 'F4',
      alt: true,
      control: false,
      meta: false,
      shift: false,
      isAutoRepeat: false,
    } as Input

    // 首次按下 Alt+F4 并验证弹窗打开期间重复按下不重入。
    const ev1 = { preventDefault: vi.fn() } as unknown as ElectronEvent
    const ev2 = { preventDefault: vi.fn() } as unknown as ElectronEvent
    webContents.emit('before-input-event', ev1, altF4Input)
    webContents.emit('before-input-event', ev2, altF4Input)
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1)
    expect(confirmAltF4Exit).toHaveBeenCalledTimes(1)

    resolveConfirm!(nextChoice)
    await Promise.resolve()
    await Promise.resolve()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(onConfirmQuit).not.toHaveBeenCalled()

    // 托盘隐藏态有未保存更改时触发退出，应先唤回窗口再弹出未保存确认。
    await mocked.handlers.get(LIFECYCLE_CHANNELS.documentEdited)!(event, true)
    expect(state.visible).toBe(false)
    guard.requestQuit()
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(webContents.send).toHaveBeenCalledWith(LIFECYCLE_CHANNELS.closeRequested)

    // 用户取消未保存弹窗时不退出，重新通过 Alt+F4 选择退出并确认后触发退出回调。
    mocked.handlers.get(LIFECYCLE_CHANNELS.closeDecision)!(event, 'cancel')
    expect(onConfirmQuit).not.toHaveBeenCalled()

    nextChoice = 'quit'
    webContents.emit(
      'before-input-event',
      { preventDefault: vi.fn() } as unknown as ElectronEvent,
      altF4Input,
    )
    resolveConfirm!(nextChoice)
    await Promise.resolve()
    await Promise.resolve()
    expect(webContents.send).toHaveBeenCalledTimes(2)
    mocked.handlers.get(LIFECYCLE_CHANNELS.closeDecision)!(event, 'proceed')
    expect(onConfirmQuit).toHaveBeenCalledTimes(1)

    guard.dispose()
    expect(mocked.handlers.size).toBe(0)
  })

  it('未保存退出弹窗挂起期间藏入托盘可再次唤回，且页面重载与渲染进程崩溃自动复位不死锁', async () => {
    const { win, webContents, event } = createFakeWindow()
    const onConfirmQuit = vi.fn()
    const onDocumentEditedChanged = vi.fn(async () => undefined)
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'win32',
      getCloseBehavior: () => 'tray',
      onDocumentEditedChanged,
      onConfirmQuit,
    })

    await mocked.handlers.get(LIFECYCLE_CHANNELS.documentEdited)!(event, true)
    guard.requestQuit()
    expect(webContents.send).toHaveBeenCalledTimes(1)

    // 用户未回答确认框而直接关闭窗口隐藏至托盘，再次点托盘退出应立即重新唤出聚焦窗口。
    win.close()
    expect(win.hide).toHaveBeenCalledTimes(1)
    win.show.mockClear()
    win.focus.mockClear()
    guard.requestQuit()
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)

    // 页面重载后清空旧页面的编辑态与挂起锁，后续再次编辑退出可正常重发 closeRequested。
    webContents.emit('did-navigate')
    expect(guard.isDocumentEdited()).toBe(false)
    await mocked.handlers.get(LIFECYCLE_CHANNELS.documentEdited)!(event, true)
    guard.requestQuit()
    expect(webContents.send).toHaveBeenCalledTimes(2)

    // 待退出确认期间若渲染进程崩溃退出，立即放行退出回调避免应用卡死。
    webContents.emit('render-process-gone')
    expect(onConfirmQuit).toHaveBeenCalledTimes(1)
    guard.dispose()
  })

  it('外部系统退出或更新安装启用 setBypassTray(true) 后跳过托盘隐藏直接放行关闭', () => {
    const { win } = createFakeWindow()
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'win32',
      getCloseBehavior: () => 'tray',
      onDocumentEditedChanged: vi.fn(async () => undefined),
      onConfirmQuit: vi.fn(),
    })

    const hiddenClose = win.close()
    expect(hiddenClose.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.hide).toHaveBeenCalledTimes(1)

    guard.setBypassTray(true)
    const bypassClose = win.close()
    expect(bypassClose.preventDefault).not.toHaveBeenCalled()
    expect(win.hide).toHaveBeenCalledTimes(1)

    // 安装失败恢复后可重新启用托盘隐藏保护。
    guard.setBypassTray(false)
    const restoredClose = win.close()
    expect(restoredClose.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.hide).toHaveBeenCalledTimes(2)
    guard.dispose()
  })

  it('每次询问模式下支持渲染页确认弹窗、记住选择持久化、直接退出策略与原生弹窗兜底', async () => {
    let behavior: 'ask' | 'tray' | 'quit' = 'ask'
    const saveCloseBehavior = vi.fn((next: 'tray' | 'quit') => {
      behavior = next
    })
    let capturing = false
    const onConfirmQuit = vi.fn()
    const { win, webContents, event } = createFakeWindow()
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'win32',
      getCloseBehavior: () => behavior,
      saveCloseBehavior,
      isShortcutCapturing: () => capturing,
      onDocumentEditedChanged: async () => undefined,
      onConfirmQuit,
    })

    // 录键态下应屏蔽关闭快捷键，避免录入 Alt+F4 时触发窗口关闭确认。
    capturing = true
    const capturingInput = {
      type: 'keyDown',
      key: 'F4',
      alt: true,
      control: false,
      meta: false,
      shift: false,
      isAutoRepeat: false,
    } as Input
    const captureEvent = { preventDefault: vi.fn() } as unknown as ElectronEvent
    webContents.emit('before-input-event', captureEvent, capturingInput)
    expect(captureEvent.preventDefault).not.toHaveBeenCalled()
    capturing = false

    // 默认 ask 模式关闭窗口时向受信任渲染页发送确认框请求，取消则保持窗口打开。
    const askClose = win.close()
    expect(askClose.preventDefault).toHaveBeenCalledTimes(1)
    expect(webContents.send).toHaveBeenCalledWith(LIFECYCLE_CHANNELS.closePromptRequested)
    mocked.handlers.get(LIFECYCLE_CHANNELS.closePromptDecision)!(event, {
      action: 'cancel',
      remember: true,
    })
    expect(saveCloseBehavior).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
    expect(onConfirmQuit).not.toHaveBeenCalled()

    // 选择最小化到托盘并勾选记住后持久化 closeBehavior，后续直接藏入托盘不重复弹窗。
    win.close()
    mocked.handlers.get(LIFECYCLE_CHANNELS.closePromptDecision)!(event, {
      action: 'tray',
      remember: true,
    })
    expect(saveCloseBehavior).toHaveBeenCalledWith('tray')
    expect(win.hide).toHaveBeenCalledTimes(1)
    win.close()
    expect(win.hide).toHaveBeenCalledTimes(2)
    expect(webContents.send).toHaveBeenCalledTimes(2)

    // 改为 quit 策略后点击关闭窗口直接请求退出应用。
    behavior = 'quit'
    win.close()
    expect(onConfirmQuit).toHaveBeenCalledTimes(1)

    // 若在触发弹窗瞬间渲染页失效或切换为非工作台页，ask 兜底使用原生系统 dialog.showMessageBox。
    guard.dispose()
    const untrusted = createFakeWindow()
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 0,
      checkboxChecked: true,
    })
    let trustChecks = 0
    const untrustedGuard = installWindowCloseGuard({
      window: untrusted.win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: () => trustChecks++ === 0,
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'win32',
      getCloseBehavior: () => 'ask',
      saveCloseBehavior,
      onDocumentEditedChanged: async () => undefined,
      onConfirmQuit: vi.fn(),
    })
    untrustedGuard.promptAltF4Exit()
    await Promise.resolve()
    await Promise.resolve()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(saveCloseBehavior).toHaveBeenLastCalledWith('tray')
    expect(untrusted.win.hide).toHaveBeenCalledTimes(1)
    untrustedGuard.dispose()
  })

  it('macOS 末页 hideToTray 直接藏入托盘且不触发红灯 ask 弹窗，全屏态先退出全屏再隐藏，退出请求绝不被滞后弹窗劫持进托盘', () => {
    const { win, webContents, state, event } = createFakeWindow()
    let fullScreen = false
    Object.assign(win, {
      isFullScreen: () => fullScreen,
      setFullScreen: vi.fn((next: boolean) => {
        fullScreen = next
      }),
    })
    const onConfirmQuit = vi.fn()
    let keepInTray = true
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => keepInTray,
      platform: 'darwin',
      getCloseBehavior: () => 'ask',
      onDocumentEditedChanged: async () => undefined,
      onConfirmQuit,
    })

    // 1. 默认 ask 策略下，⌘W 触发 hideToTray 应直接隐藏到托盘，不得弹出红灯关闭确认框。
    guard.hideToTray()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(webContents.send).not.toHaveBeenCalledWith(LIFECYCLE_CHANNELS.closePromptRequested)

    // 已隐藏态再次调用 hideToTray 为安全空操作，不得误触发 win.close()。
    guard.hideToTray()
    expect(win.close).not.toHaveBeenCalled()

    // 2. macOS 全屏态隐藏到托盘前先退出全屏，收到 leave-full-screen 后再执行 hide()。
    state.visible = true
    fullScreen = true
    guard.hideToTray()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(
      (win as unknown as { setFullScreen: ReturnType<typeof vi.fn> }).setFullScreen,
    ).toHaveBeenCalledWith(false)
    win.emit('leave-full-screen')
    expect(win.hide).toHaveBeenCalledTimes(2)

    // 3. 点击左上角红灯仍走 ask 策略弹窗；弹窗打开期间若通过 ⌘Q 请求退出，应立即绕过托盘且忽略滞后的 tray 决定。
    state.visible = true
    win.close()
    expect(webContents.send).toHaveBeenCalledWith(LIFECYCLE_CHANNELS.closePromptRequested)
    guard.requestQuit()
    expect(onConfirmQuit).toHaveBeenCalledTimes(1)
    mocked.handlers.get(LIFECYCLE_CHANNELS.closePromptDecision)!(event, {
      action: 'tray',
      remember: false,
    })
    expect(win.hide).toHaveBeenCalledTimes(2)
    // 退出已置位 bypassTray，此时若系统触发 window.close() 必须直接放行，不得再藏入托盘。
    const quitCloseEvent = win.close()
    expect(quitCloseEvent.preventDefault).not.toHaveBeenCalled()
    expect(win.hide).toHaveBeenCalledTimes(2)

    // 4. 托盘未激活时 hideToTray 回退走真实 window.close()。
    guard.setBypassTray(false)
    keepInTray = false
    win.close.mockClear()
    guard.hideToTray()
    expect(win.close).toHaveBeenCalledTimes(1)
    guard.dispose()
  })

  it('handleBeforeQuit 无未保存更改时立即绕过托盘并放行退出，不让并发窗口关闭转入隐藏', () => {
    const { win } = createFakeWindow()
    const guard = installWindowCloseGuard({
      window: win as unknown as BrowserWindow,
      assertSender: vi.fn(),
      isTrustedRendererPage: url => url.endsWith('/renderer/index.html'),
      isQuitting: () => false,
      keepInTray: () => true,
      platform: 'darwin',
      getCloseBehavior: () => 'tray',
      onDocumentEditedChanged: async () => undefined,
      onConfirmQuit: vi.fn(),
    })

    const beforeQuitEvent = { preventDefault: vi.fn() } as unknown as ElectronEvent
    expect(guard.handleBeforeQuit(beforeQuitEvent)).toBe(false)
    expect(beforeQuitEvent.preventDefault).not.toHaveBeenCalled()

    const closeDuringQuit = win.close()
    expect(closeDuringQuit.preventDefault).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
    guard.dispose()
  })
})
