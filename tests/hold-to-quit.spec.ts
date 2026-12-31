/**
 * macOS 长按 Command+Q 退出状态机单元测试：验证短按提示取消、长按达标退出、
 * 禁用态放行、菜单栏点击立即退出及回退模式二次按键确认行为。
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  screen: { getDisplayMatching: vi.fn(), getPrimaryDisplay: vi.fn() },
}))

vi.mock('../src/main/window-controls.ts', () => ({
  installCommandQMonitor: vi.fn(() => null),
}))

import {
  createHoldToQuitStateMachine,
  FALLBACK_DOUBLE_PRESS_WINDOW_MS,
  HOLD_TO_QUIT_DURATION_MS,
  HOLD_TO_QUIT_HINT_LINGER_MS,
  type HoldToQuitHudState,
} from '../src/main/lifecycle/hold-to-quit.ts'

describe('macOS 长按 ⌘Q 退出状态机', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('短按 ⌘Q 松手后不退出，展示提示并在停留期结束后隐藏', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(true)
    expect(states.at(-1)).toEqual({ phase: 'holding', durationMs: HOLD_TO_QUIT_DURATION_MS })

    vi.advanceTimersByTime(300)
    expect(onTriggerQuit).not.toHaveBeenCalled()

    expect(machine.handleNativeEvent('up')).toBe(true)
    expect(states.at(-1)).toEqual({ phase: 'hint', durationMs: 0 })

    vi.advanceTimersByTime(HOLD_TO_QUIT_DURATION_MS)
    expect(onTriggerQuit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(HOLD_TO_QUIT_HINT_LINGER_MS - HOLD_TO_QUIT_DURATION_MS)
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })
    machine.dispose()
  })

  it('按住过程中松开 ⌘ 触发 cancel 后立即取消退出并停留提示', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(true)
    vi.advanceTimersByTime(400)
    expect(machine.handleNativeEvent('cancel')).toBe(true)
    expect(states.at(-1)).toEqual({ phase: 'hint', durationMs: 0 })

    vi.advanceTimersByTime(HOLD_TO_QUIT_HINT_LINGER_MS)
    expect(onTriggerQuit).not.toHaveBeenCalled()
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })
    machine.dispose()
  })

  it('持续按住 ⌘Q 达到阈值后隐藏浮层并触发退出', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(true)
    vi.advanceTimersByTime(300)
    expect(machine.handleNativeEvent('repeat')).toBe(true)
    vi.advanceTimersByTime(300)
    expect(machine.handleNativeEvent('repeat')).toBe(true)
    expect(onTriggerQuit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(HOLD_TO_QUIT_DURATION_MS - 600)
    expect(onTriggerQuit).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })
    machine.dispose()
  })

  it('录制快捷键或禁用态下不拦截按键且不弹出提示', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => false,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(false)
    expect(states).toHaveLength(0)
    expect(onTriggerQuit).not.toHaveBeenCalled()
    machine.dispose()
  })

  it('通过鼠标点击应用菜单退出时不经过长按延迟并立即退出', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    machine.handleMenuQuitClick(false)
    expect(onTriggerQuit).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })
    machine.dispose()
  })

  it('无原生监听回退模式下按两次 ⌘Q 确认退出并在超时后重置', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    machine.handleMenuQuitClick(true)
    expect(onTriggerQuit).not.toHaveBeenCalled()
    expect(states.at(-1)).toEqual({ phase: 'hint', durationMs: 0 })

    vi.advanceTimersByTime(FALLBACK_DOUBLE_PRESS_WINDOW_MS)
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })

    machine.handleMenuQuitClick(true)
    expect(onTriggerQuit).not.toHaveBeenCalled()
    machine.handleMenuQuitClick(true)
    expect(onTriggerQuit).toHaveBeenCalledTimes(1)
    machine.dispose()
  })

  it('长按计时期间若状态切为禁用（如进入快捷键录制），到期后仅隐藏 HUD 不触发退出', () => {
    let enabled = true
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => enabled,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(true)
    enabled = false
    vi.advanceTimersByTime(HOLD_TO_QUIT_DURATION_MS)
    expect(onTriggerQuit).not.toHaveBeenCalled()
    expect(states.at(-1)).toEqual({ phase: 'hidden', durationMs: 0 })
    machine.dispose()
  })

  it('触发退出后若退出被弹窗阻塞，持续按住期间 repeat 保持锁存不重复弹 HUD，松手后也不显示短按提示', () => {
    const states: HoldToQuitHudState[] = []
    const onTriggerQuit = vi.fn()
    const machine = createHoldToQuitStateMachine({
      isEnabled: () => true,
      onStateChange: state => states.push(state),
      onTriggerQuit,
    })

    expect(machine.handleNativeEvent('down')).toBe(true)
    vi.advanceTimersByTime(HOLD_TO_QUIT_DURATION_MS)
    expect(onTriggerQuit).toHaveBeenCalledTimes(1)
    const countAfterTrigger = states.length

    // 持续按住产生的 repeat 必须被锁存吞掉，不得重新进入 holding 或再次触发退出。
    expect(machine.handleNativeEvent('repeat')).toBe(true)
    expect(machine.handleNativeEvent('repeat')).toBe(true)
    vi.advanceTimersByTime(HOLD_TO_QUIT_DURATION_MS * 2)
    expect(onTriggerQuit).toHaveBeenCalledTimes(1)
    expect(states).toHaveLength(countAfterTrigger)

    // 松手清除锁存但不应弹出短按 hint，随后再次按下可重新开始完整长按周期。
    expect(machine.handleNativeEvent('up')).toBe(true)
    expect(states).toHaveLength(countAfterTrigger)
    expect(machine.handleNativeEvent('down')).toBe(true)
    expect(states.at(-1)).toEqual({ phase: 'holding', durationMs: HOLD_TO_QUIT_DURATION_MS })
    machine.dispose()
  })

  it('macOS 全部悬浮辅助窗启用全屏置顶时必须传 skipTransformProcessType: true，防止主应用被降级为 Accessory 脱离 Dock 与切换器', () => {
    const overlayFiles = [
      '../src/main/lifecycle/hold-to-quit.ts',
      '../src/main/automation/takeover-overlay.ts',
      '../src/main/automation/virtual-cursor-overlay.ts',
    ]
    for (const relPath of overlayFiles) {
      const source = readFileSync(new URL(relPath, import.meta.url), 'utf8')
      const matches = [
        ...source.matchAll(/setVisibleOnAllWorkspaces\(\s*true\s*,\s*\{([\s\S]*?)\}\s*\)/gu),
      ]
      expect(matches.length, `${relPath} 应保留 setVisibleOnAllWorkspaces 配置`).toBeGreaterThan(0)
      for (const match of matches) {
        expect(match[1], `${relPath} 必须设置 skipTransformProcessType: true`).toMatch(
          /skipTransformProcessType\s*:\s*true/u,
        )
      }
    }
  })
})
