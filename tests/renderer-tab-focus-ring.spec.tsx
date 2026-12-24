// @vitest-environment jsdom
/**
 * 回归验证顶栏工作标签的鼠标点击与键盘聚焦模态隔离：
 * - 鼠标按下标签页不再编程触发 tab.focus()，防止从输入框切到标签时继承 :focus-visible 蓝框；
 * - 仅纯键盘导航（Tab 或标签栏内方向键/Home/End/Delete）会挂上 data-keyboard-focus="true"；
 * - 鼠标按下、修饰键或 Esc 不会误开键盘聚焦态，且卸载/隐藏时清理监听与标记。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionTabGlass } from '../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts'
import { useTabKeyboardFocus } from '../src/renderer/src/pages/workspace/components/topbar/useTabKeyboardFocus.ts'

vi.mock('liquid-glass-web-react', () => ({
  LiquidGlassEngine: class {
    setOptions() {}
    setPosition() {}
    destroy() {}
  },
}))

function TabFocusHarness({ visible = true }: { readonly visible?: boolean }) {
  const frameRef = useRef<HTMLDivElement>(null)
  useTabKeyboardFocus(frameRef, visible)
  const glass = useSessionTabGlass(visible, 'tab-1', 'tab-1:tab-2', vi.fn())
  return (
    <div>
      <textarea aria-label="对话输入框" />
      <div ref={frameRef} className="session-tabs-frame" data-testid="标签外框">
        <div className="session-tabs" ref={glass.stripRef}>
          <div className="session-tab-glass" ref={glass.rootRef}>
            <div className="session-tab-material" ref={glass.materialRef}>
              <div className="session-tab-track" />
            </div>
            <div className="session-tab-content">
              <div className="session-tab-items">
                <div className="session-tab-group" data-tab-group-id="g1">
                  <div className="session-tab-unit" data-tab-unit="tab-1">
                    <div className="session-tab-shell" data-selected="true">
                      <button
                        type="button"
                        role="tab"
                        aria-selected="true"
                        className="session-tab"
                        data-session-tab="tab-1"
                      >
                        <span>标签一</span>
                      </button>
                    </div>
                  </div>
                  <div className="session-tab-unit" data-tab-unit="tab-2">
                    <div className="session-tab-shell">
                      <button
                        type="button"
                        role="tab"
                        aria-selected="false"
                        className="session-tab"
                        data-session-tab="tab-2"
                      >
                        <span>标签二</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div className="session-glass-filter" ref={glass.defsRef} />
            <div className="session-tab-lens" ref={glass.lensRef} />
          </div>
        </div>
      </div>
    </div>
  )
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('顶栏标签鼠标点击与键盘聚焦隔离', () => {
  it('从输入框切到鼠标按下标签时，不编程调用 tab.focus() 且不启用键盘聚焦标记', () => {
    render(<TabFocusHarness />)
    const textarea = screen.getByRole('textbox', { name: '对话输入框' })
    const tabTwo = screen.getByRole('tab', { name: '标签二' })
    const frame = screen.getByTestId('标签外框')

    textarea.focus()
    expect(document.activeElement).toBe(textarea)

    const focusSpy = vi.spyOn(tabTwo, 'focus')
    fireEvent.pointerDown(tabTwo, { button: 0, isPrimary: true, pointerId: 1 })
    fireEvent.pointerUp(window, { button: 0, isPrimary: true, pointerId: 1 })

    expect(focusSpy).not.toHaveBeenCalled()
    expect(frame.dataset.keyboardFocus).toBeUndefined()
  })

  it('纯键盘导航启用 data-keyboard-focus，鼠标按下、修饰键与隐藏时自动收起', () => {
    const view = render(<TabFocusHarness visible />)
    const frame = screen.getByTestId('标签外框')
    const tabOne = screen.getByRole('tab', { name: '标签一' })
    const textarea = screen.getByRole('textbox', { name: '对话输入框' })

    // 单独按下修饰键、系统切窗组合（Alt/Ctrl/Meta+Tab）或 Esc 不应误触发标签栏键盘聚焦框
    fireEvent.keyDown(window, { key: 'Alt' })
    fireEvent.keyDown(window, { key: 'Control' })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Tab', altKey: true })
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Tab', metaKey: true })
    expect(frame.dataset.keyboardFocus).toBeUndefined()

    // 在输入框里按方向键不触发标签栏键盘聚焦
    fireEvent.keyDown(textarea, { key: 'ArrowRight' })
    expect(frame.dataset.keyboardFocus).toBeUndefined()

    // 按纯 Tab 导航进入标签栏时显示无障碍焦点提示
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(frame.dataset.keyboardFocus).toBe('true')

    // 窗口失焦切走时自动清除键盘聚焦标记，避免切回窗口残留蓝框
    fireEvent.blur(window)
    expect(frame.dataset.keyboardFocus).toBeUndefined()

    // 页面隐藏时同样清除键盘聚焦标记
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(frame.dataset.keyboardFocus).toBe('true')
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    fireEvent(document, new Event('visibilitychange'))
    expect(frame.dataset.keyboardFocus).toBeUndefined()
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })

    // 任意鼠标按下立刻清除键盘聚焦态
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(frame.dataset.keyboardFocus).toBe('true')
    fireEvent.pointerDown(tabOne, { button: 0, isPrimary: true, pointerId: 2 })
    fireEvent.pointerUp(window, { button: 0, isPrimary: true, pointerId: 2 })
    expect(frame.dataset.keyboardFocus).toBeUndefined()

    // 标签栏内使用方向键切换标签时重新启用无障碍焦点提示
    fireEvent.keyDown(tabOne, { key: 'ArrowRight' })
    expect(frame.dataset.keyboardFocus).toBe('true')

    // 顶栏隐藏时清理标记与监听
    view.rerender(<TabFocusHarness visible={false} />)
    expect(frame.dataset.keyboardFocus).toBeUndefined()
  })

  it('样式表在非键盘聚焦态收起标签及辅助按钮外框，同时保留键盘态 focus-visible 偏移', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/pages/workspace/components/topbar/session-tabs.css'),
      'utf8',
    )
    expect(css).toContain(".session-tabs-frame:not([data-keyboard-focus='true'])")
    expect(css).toContain('outline: none;')
    expect(css).toContain('.session-tab:focus-visible')
    expect(css).toContain('outline-offset: -3px;')
  })
})
