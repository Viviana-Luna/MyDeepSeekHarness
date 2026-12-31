/**
 * 应用单实例唤醒单元测试（运行在 Vitest Node 进程）：
 * 校验 `focusPrimaryWindow` 在窗口最小化、隐藏、已可见、缺失与已销毁五类状态下的调度分支；
 * 仅使用内存桩对象，不创建真实 Electron 窗口。
 */
import { describe, expect, it, vi } from 'vitest'
import { focusPrimaryWindow, type PrimaryWindow } from '../src/main/lifecycle/app-lifecycle.ts'

interface WindowStubOptions {
  destroyed?: boolean
  minimized?: boolean
  visible?: boolean
}

function createWindowStub(options: WindowStubOptions = {}): PrimaryWindow {
  const { destroyed = false, minimized = false, visible = true } = options
  return {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => visible,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  }
}

describe('桌面应用单实例唤醒', () => {
  it('窗口处于最小化且隐藏状态时依次执行恢复、显示与聚焦', () => {
    const windowStub = createWindowStub({ minimized: true, visible: false })

    expect(focusPrimaryWindow(windowStub)).toBe(true)
    expect(windowStub.restore).toHaveBeenCalledOnce()
    expect(windowStub.show).toHaveBeenCalledOnce()
    expect(windowStub.focus).toHaveBeenCalledOnce()
  })

  it('窗口已处于可见且非最小化状态时仅触发聚焦', () => {
    const windowStub = createWindowStub({ minimized: false, visible: true })

    expect(focusPrimaryWindow(windowStub)).toBe(true)
    expect(windowStub.restore).not.toHaveBeenCalled()
    expect(windowStub.show).not.toHaveBeenCalled()
    expect(windowStub.focus).toHaveBeenCalledOnce()
  })

  it('主窗口尚未创建或已销毁时静默返回 false', () => {
    const destroyedWindow = createWindowStub({ destroyed: true })

    expect(focusPrimaryWindow(undefined)).toBe(false)
    expect(focusPrimaryWindow(destroyedWindow)).toBe(false)
    expect(destroyedWindow.restore).not.toHaveBeenCalled()
    expect(destroyedWindow.show).not.toHaveBeenCalled()
    expect(destroyedWindow.focus).not.toHaveBeenCalled()
  })
})
