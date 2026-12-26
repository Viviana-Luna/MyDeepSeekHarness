import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

const mocked = vi.hoisted(() => ({ load: vi.fn(), updateResize: vi.fn(), disposeResize: vi.fn() }))
vi.mock('node:module', () => ({ createRequire: () => mocked.load }))
import { installWindowResize } from '../src/main/window-resize.ts'

function windowFixture() {
  const state = { resizable: false, destroyed: false, fullScreen: false }
  const handle = Buffer.alloc(8)
  const win = {
    isDestroyed: () => state.destroyed,
    isResizable: () => state.resizable,
    isFullScreen: () => state.fullScreen,
    getNativeWindowHandle: vi.fn(() => handle),
  } as unknown as BrowserWindow
  return { win, handle, state }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocked.load.mockReturnValue({
    updateResize: mocked.updateResize,
    disposeResize: mocked.disposeResize,
  })
})

describe('原生窗口缩放生命周期', () => {
  it('启动小窗、最大化和全屏正确切换缩放与系统贴边状态，还原与跨缩放移动同步尺寸', () => {
    const { win, handle, state } = windowFixture()
    const resize = installWindowResize(win, 'win32', { readFullScreen: () => state.fullScreen })
    // 启动小窗禁用缩放与原生贴边。
    resize.update(18, 680)
    expect(mocked.updateResize).toHaveBeenLastCalledWith(handle, 18, 680, {
      resize: false,
      snap: false,
    })
    // 工作台普通态同时启用 8 向缩放与原生贴边。
    state.resizable = true
    resize.update(18, 1280)
    expect(mocked.updateResize).toHaveBeenLastCalledWith(handle, 18, 1280, {
      resize: true,
      snap: true,
    })
    // 最大化态关闭 8 向缩放热区，但保留原生贴边样式以支持顶栏下拉还原与 Win+方向键分屏。
    resize.update(0, 1920)
    expect(mocked.updateResize).toHaveBeenLastCalledWith(handle, 0, 1920, {
      resize: false,
      snap: true,
    })
    // 全屏态同时关闭 8 向缩放与原生贴边样式，避免遮挡或挤压整屏区域。
    state.fullScreen = true
    resize.update(0, 1920)
    expect(mocked.updateResize).toHaveBeenLastCalledWith(handle, 0, 1920, {
      resize: false,
      snap: false,
    })
    // 退出全屏还原后恢复 8 向缩放与原生贴边。
    state.fullScreen = false
    resize.update(18, 900)
    expect(mocked.updateResize).toHaveBeenLastCalledWith(handle, 18, 900, {
      resize: true,
      snap: true,
    })
    resize.dispose()
    resize.dispose()
    resize.update(18, 1000)
    expect(mocked.disposeResize).toHaveBeenCalledExactlyOnceWith(handle)
    expect(mocked.updateResize).toHaveBeenCalledTimes(5)
  })

  it('安装失败时释放部分资源，后续更新不重复尝试或阻塞关闭', () => {
    const { win, handle } = windowFixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocked.updateResize.mockImplementationOnce(() => {
      throw new Error('原生命中检测安装失败')
    })
    const resize = installWindowResize(win, 'win32')
    resize.update(18, 680)
    resize.update(18, 1280)
    expect(mocked.disposeResize).toHaveBeenCalledWith(handle)
    expect(mocked.updateResize).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith('Windows 自定义缩放命中检测不可用：', expect.any(Error))
    resize.dispose()
    warn.mockRestore()
  })

  it('模块加载失败、已销毁窗口和其他平台不读取窗口句柄', () => {
    const { win, state } = windowFixture()
    installWindowResize(win, 'darwin').update(18, 1280)
    state.destroyed = true
    installWindowResize(win, 'win32').update(18, 1280)
    expect(mocked.load).not.toHaveBeenCalled()
    state.destroyed = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocked.load.mockImplementationOnce(() => {
      throw new Error('模块不可用')
    })
    const resize = installWindowResize(win, 'win32')
    expect(() => resize.update(18, 1280)).not.toThrow()
    expect(() => resize.dispose()).not.toThrow()
    expect(win.getNativeWindowHandle).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('安装与首次清理同时失败时保留关闭清理机会', () => {
    const { win } = windowFixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocked.updateResize.mockImplementationOnce(() => {
      throw new Error('安装失败')
    })
    mocked.disposeResize.mockImplementationOnce(() => {
      throw new Error('首次清理失败')
    })
    const resize = installWindowResize(win, 'win32')
    expect(() => resize.update(18, 1280)).not.toThrow()
    expect(warn).toHaveBeenCalledWith('释放 Windows 缩放命中检测失败：', expect.any(Error))
    expect(() => resize.dispose()).not.toThrow()
    expect(mocked.disposeResize).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('原生缩放边窄于 8px 外缘留白，启用 Aero Snap 非客户区接管、回收 DWM 伪标题按钮与最大化顶边拖动', () => {
    const nativeSource = readFileSync(resolve('native/window-background.cc'), 'utf8')
    const edgeMatch = /double\s+edge\s*=\s*([0-9.]+)\s*\*\s*scale/.exec(nativeSource)
    expect(edgeMatch).not.toBeNull()
    expect(Number(edgeMatch?.[1])).toBeLessThan(5)
    expect(nativeSource).toContain('return HTCAPTION;')
    expect(nativeSource).toContain('if (hit == HTCAPTION) return HTTRANSPARENT;')
    expect(nativeSource).toContain('WS_THICKFRAME | WS_CAPTION | WS_SYSMENU')
    expect(nativeSource).toContain('if (message == WM_NCCALCSIZE)')
    expect(nativeSource).toContain('isPhantomNonClientCaptionHit')
    expect(nativeSource).toContain('HTMINBUTTON')
    expect(nativeSource).toContain('HTMAXBUTTON')
    expect(nativeSource).toContain('HTCLOSE')
    expect(nativeSource).toContain('HTSYSMENU')
    expect(nativeSource).toContain('isTopResizeHit(hit)')
    expect(nativeSource).toContain('DWMWA_COLOR_NONE')
    expect(nativeSource).toContain('if (LOWORD(lParam) == HTCAPTION)')
    // HTCAPTION 的 WM_NCMOUSEMOVE 必须放行给 DefSubclassProc，防止截断 Chromium 标题栏延迟拖拽状态机。
    expect(nativeSource).toContain('message != WM_NCMOUSEMOVE || wParam != HTCAPTION')
    expect(nativeSource).not.toContain('if (message == WM_NCMOUSEMOVE && wParam == HTCAPTION)')
    expect(nativeSource).toContain('SetCursor(LoadCursorW(nullptr, IDC_ARROW));')

    const topbarSource = readFileSync(
      resolve('src/renderer/src/pages/workspace/components/topbar/index.tsx'),
      'utf8',
    )
    expect(topbarSource).toContain('className="session-tabs-slot" data-window-drag-strip="true"')
    expect(topbarSource).toContain("'--session-tab-frame-slots'")
    expect(topbarSource).toContain('<WindowControlsCapsule />')

    const sessionTabsCss = readFileSync(
      resolve('src/renderer/src/pages/workspace/components/topbar/session-tabs.css'),
      'utf8',
    )
    expect(sessionTabsCss).toContain('padding-right: clamp(48px, 6vw, 96px);')
    expect(sessionTabsCss).toContain(
      'max-width: min(100%, calc(var(--session-tab-frame-slots, 99) * 260px + 8px));',
    )
    expect(sessionTabsCss).toContain('.session-tabs-frame {')
    expect(sessionTabsCss).toContain('-webkit-app-region: drag;')

    const layoutCss = readFileSync(resolve('src/renderer/src/styles/layout.css'), 'utf8')
    expect(layoutCss).toContain(":root[data-window-fullscreen='true'] .session-tabs-slot,")
    expect(layoutCss).toContain(":root[data-window-fullscreen='true'] .session-tabs-frame,")
    expect(layoutCss).toContain(":root[data-window-fullscreen='true'] .browser-toolbar,")
    expect(layoutCss).toContain('grid-template-rows: var(--session-chrome-height) minmax(0, 1fr);')

    const conversationCss = readFileSync(
      resolve('src/renderer/src/features/conversation/ConversationView.module.css'),
      'utf8',
    )
    expect(conversationCss).toContain('.topWindowDragStrip {')
    expect(conversationCss).toContain(
      ":global(:root[data-window-fullscreen='true']) .topWindowDragStrip",
    )
  })
})
