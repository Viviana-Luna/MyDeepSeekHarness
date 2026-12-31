// @vitest-environment jsdom
/**
 * macOS Command+W 末页收起至托盘与菜单关闭标签守卫单元测试：
 * 验证有活动标签时先关标签、无剩余标签落入空白「新会话」时再按 ⌘W 收起窗口到系统托盘、
 * 空白起草态存在其他标签时退回最近标签、弹窗打开时不误收起，以及隐藏态忽略后台菜单关标签动作。
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { name: 'MyDSH' },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  webContents: { getFocusedWebContents: vi.fn(() => null) },
}))

const mocks = vi.hoisted(() => ({
  view: 'conversation',
  openedSessionIds: [] as string[],
  selectedSessionId: null as string | null,
  selectSession: vi.fn(),
  closeSession: vi.fn(),
  saveFile: vi.fn(),
  createSession: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    openedSessionIds: mocks.openedSessionIds,
    selectedSessionId: mocks.selectedSessionId,
    activeView: mocks.view,
    navigationCollapsed: false,
    sessions: [
      { sessionId: 'chat-1', title: '唯一会话', cwd: '/project', running: false, blank: false },
      { sessionId: 'blank-1', title: '新会话', cwd: '/project', running: false, blank: true },
    ],
    projects: [
      { id: 'project', name: '项目', cwd: '/project', source: 'legacy', sessionIds: ['chat-1'] },
    ],
    unreadSessionIds: [],
    selectedProjectId: 'project',
    hostStatus: { kind: 'ready' },
  }),
  useWorkspaceStore: () => ({
    selectedProject: () => ({ id: 'project' }),
    moveSessionTab: vi.fn(),
    setView: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({
    openFiles: [],
    selectedFile: null,
    fileDirty: false,
    createSession: mocks.createSession,
    selectSessionTab: mocks.selectSession,
    closeSessionTab: mocks.closeSession,
    closeProjectTabs: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    saveFile: mocks.saveFile,
    pinFile: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/window/WindowControls.tsx', () => ({
  WindowControls: () => null,
  useSharedWindowState: () => ({ state: null, readError: '' }),
}))

vi.mock('../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts', () => ({
  useSessionTabGlass: () => ({
    stripRef: { current: null },
    rootRef: { current: null },
    materialRef: { current: null },
    defsRef: { current: null },
    lensRef: { current: null },
    overflow: false,
    canScrollLeft: false,
    canScrollRight: false,
    scrollByPage: vi.fn(),
  }),
}))

import { sendWorkspaceTabAction } from '../src/main/app-menu.ts'
import { Topbar } from '../src/renderer/src/pages/workspace/components/topbar/index.tsx'

type TabActionPayload = {
  action: 'close' | 'save' | 'new-session' | 'new-terminal' | 'new-browser'
  browserId?: string
}

function installDesktopBridge() {
  const previous = window.dshDesktop
  let listener: ((payload: TabActionPayload) => void) | null = null
  const windowAct = vi.fn(async () => undefined)
  window.dshDesktop = {
    onTabAction: vi.fn((cb: (payload: TabActionPayload) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
    window: {
      act: windowAct,
    },
  } as never
  return {
    windowAct,
    emit: (payload: TabActionPayload) => {
      act(() => {
        listener?.(payload)
      })
    },
    restore: () => {
      if (previous === undefined) delete window.dshDesktop
      else window.dshDesktop = previous
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.view = 'conversation'
  mocks.openedSessionIds = []
  mocks.selectedSessionId = null
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.platform
  vi.unstubAllGlobals()
})

describe('macOS Command+W 末页收起至系统托盘', () => {
  it('有最后一个标签时先关闭该标签；落入空白新会话后再按 ⌘W 直接收起窗口到托盘', () => {
    document.documentElement.dataset.platform = 'darwin'
    const bridge = installDesktopBridge()
    try {
      mocks.openedSessionIds = ['chat-1']
      mocks.selectedSessionId = 'chat-1'
      const view = render(<Topbar visible={false} />)

      // 第一下 ⌘W：先关闭最后一个真实标签，不直接藏窗。
      bridge.emit({ action: 'close' })
      expect(mocks.closeSession).toHaveBeenCalledWith('chat-1')
      expect(bridge.windowAct).not.toHaveBeenCalled()

      // 关闭后进入空白「新会话」（无剩余标签），第二下 ⌘W 收起窗口到系统托盘。
      mocks.openedSessionIds = ['blank-1']
      mocks.selectedSessionId = 'blank-1'
      view.rerender(<Topbar visible={false} />)

      bridge.emit({ action: 'close' })
      expect(bridge.windowAct).toHaveBeenCalledTimes(1)
      expect(bridge.windowAct).toHaveBeenLastCalledWith('hide-to-tray')

      // 直接经 DOM keydown 触发 ⌘W 同样收起窗口到托盘。
      fireEvent.keyDown(window, { key: 'w', code: 'KeyW', metaKey: true })
      expect(bridge.windowAct).toHaveBeenCalledTimes(2)
      expect(bridge.windowAct).toHaveBeenLastCalledWith('hide-to-tray')
    } finally {
      bridge.restore()
    }
  })

  it('空白新会话起草态但当前项目仍有其他标签时，⌘W 先退回最近标签而不是隐藏窗口', () => {
    document.documentElement.dataset.platform = 'darwin'
    const bridge = installDesktopBridge()
    try {
      mocks.openedSessionIds = ['chat-1', 'blank-1']
      mocks.selectedSessionId = 'blank-1'
      render(<Topbar visible />)

      bridge.emit({ action: 'close' })
      expect(mocks.selectSession).toHaveBeenCalledWith('chat-1')
      expect(bridge.windowAct).not.toHaveBeenCalled()
    } finally {
      bridge.restore()
    }
  })

  it('存在可见弹窗或非 macOS 平台时，无标签按关闭快捷键不触发 hide-to-tray', () => {
    document.documentElement.dataset.platform = 'darwin'
    const bridge = installDesktopBridge()
    try {
      mocks.openedSessionIds = []
      mocks.selectedSessionId = null
      render(
        <>
          <Topbar visible={false} />
          <div role="dialog" />
        </>,
      )
      const dialogEl = document.querySelector<HTMLElement>('[role="dialog"]')!
      dialogEl.checkVisibility = () => true

      bridge.emit({ action: 'close' })
      expect(bridge.windowAct).not.toHaveBeenCalled()

      dialogEl.checkVisibility = () => false
      document.documentElement.dataset.platform = 'win32'
      bridge.emit({ action: 'close' })
      expect(bridge.windowAct).not.toHaveBeenCalled()
    } finally {
      bridge.restore()
    }
  })

  it('sendWorkspaceTabAction 在窗口已藏入托盘时忽略 close 指令，可见或离屏态正常投递', () => {
    let visible = false
    let offscreen = false
    const send = vi.fn()
    const win = {
      isDestroyed: () => false,
      isVisible: () => visible,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        isOffscreen: () => offscreen,
        send,
      },
    } as unknown as BrowserWindow

    sendWorkspaceTabAction(win, 'close')
    expect(send).not.toHaveBeenCalled()

    visible = true
    sendWorkspaceTabAction(win, 'close')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenLastCalledWith('mydsh:workspace:tab-action', { action: 'close' })

    visible = false
    offscreen = true
    sendWorkspaceTabAction(win, 'close')
    expect(send).toHaveBeenCalledTimes(2)
  })
})
