// @vitest-environment jsdom
/**
 * 流式字符显现与动态摘要单元测试（运行在 Vitest jsdom 环境）：
 * 验证 `useStreamingReveal` 的逐帧追赶、字素簇完整性、无障碍降级与卸载清理，
 * 以及 `AnimatedSummary` 的历史直出与实时增量字符节点复用。
 * 全局 `requestAnimationFrame` 与 `matchMedia` 替身在每次用例后通过 `vi.unstubAllGlobals` 还原。
 */
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnimatedSummary } from '../src/renderer/src/features/conversation/AnimatedSummary.tsx'
import { useStreamingReveal } from '../src/renderer/src/features/conversation/useStreamingReveal.ts'

interface AnimationHarness {
  readonly pendingCount: () => number
  readonly hasMediaListener: () => boolean
  setReducedMotion: (enabled: boolean, notify?: boolean) => void
  advanceFrames: (count?: number) => void
}

let harness: AnimationHarness

function installAnimationHarness(): AnimationHarness {
  const frameQueue = new Map<number, FrameRequestCallback>()
  let sequence = 0
  let clockMs = 0
  let reducedMotion = false
  let mediaChangeListener: (() => void) | undefined

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++sequence
    frameQueue.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frameQueue.delete(id)
  })
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return reducedMotion
    },
    addEventListener: (_event: string, listener: () => void) => {
      mediaChangeListener = listener
    },
    removeEventListener: () => {
      mediaChangeListener = undefined
    },
  }))

  return {
    pendingCount: () => frameQueue.size,
    hasMediaListener: () => mediaChangeListener !== undefined,
    setReducedMotion: (enabled: boolean, notify = false) => {
      reducedMotion = enabled
      if (notify) {
        act(() => {
          mediaChangeListener?.()
        })
      }
    },
    advanceFrames: (count = 1) => {
      for (let step = 0; step < count; step += 1) {
        const snapshot = [...frameQueue.values()]
        frameQueue.clear()
        clockMs += 16
        act(() => {
          for (const cb of snapshot) {
            cb(clockMs)
          }
        })
      }
    },
  }
}

beforeEach(() => {
  harness = installAnimationHarness()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('对话流式显现与动态摘要', () => {
  it('按帧推进显现时不拆裂组合 emoji，并在流式结束时立即补全且清空帧队列', () => {
    const initialText = '👩‍💻正在读取真实文件并整理结果'
    const hook = renderHook(({ value, streaming }) => useStreamingReveal(value, streaming), {
      initialProps: { value: initialText, streaming: true },
    })

    expect(hook.result.current).toBe('')
    harness.advanceFrames(1)
    expect(hook.result.current.startsWith('👩‍💻')).toBe(true)
    expect(hook.result.current.length).toBeLessThan(initialText.length)

    const extendedText = `${initialText}，继续处理`
    hook.rerender({ value: extendedText, streaming: true })
    harness.advanceFrames(16)
    expect(hook.result.current).toBe(extendedText)

    hook.rerender({ value: '最终回答', streaming: false })
    expect(hook.result.current).toBe('最终回答')
    expect(harness.pendingCount()).toBe(0)
  })

  it('文本被非前缀替换、运行中切换减少动态或卸载时及时取消帧与媒体监听', () => {
    const hook = renderHook(({ value }) => useStreamingReveal(value, true), {
      initialProps: { value: '第一份内容正在输出' },
    })

    harness.advanceFrames(1)
    hook.rerender({ value: '新的回答' })
    expect(hook.result.current).toBe('新的回答')

    hook.rerender({ value: '新的回答继续增长' })
    harness.setReducedMotion(true, true)
    expect(hook.result.current).toBe('新的回答继续增长')
    expect(harness.pendingCount()).toBe(0)

    hook.unmount()
    expect(harness.hasMediaListener()).toBe(false)
  })

  it('初始已启用减少动态时跳过动画直接展示全文，普通模式卸载会取消挂起帧', () => {
    harness.setReducedMotion(true)
    const staticHook = renderHook(() => useStreamingReveal('完整内容', true))
    expect(staticHook.result.current).toBe('完整内容')
    expect(harness.pendingCount()).toBe(0)
    staticHook.unmount()

    harness.setReducedMotion(false)
    const liveHook = renderHook(() => useStreamingReveal('尚未显示的较长内容', true))
    expect(harness.pendingCount()).toBe(1)
    liveHook.unmount()
    expect(harness.pendingCount()).toBe(0)
  })

  it('静态摘要无隐藏层，活跃摘要复用已有字符 DOM 节点并同步无障碍全文', () => {
    const staticView = render(<AnimatedSummary text="旧摘要" active={false} />)
    expect(staticView.container.textContent).toBe('旧摘要')
    expect(staticView.container.querySelector('[aria-hidden="true"]')).toBeNull()
    staticView.unmount()

    const activeView = render(<AnimatedSummary text="读取" active />)
    const firstCharNode = activeView.container.querySelector('[aria-hidden="true"] span')
    activeView.rerender(<AnimatedSummary text="读取文件" active />)

    const charNodes = activeView.container.querySelectorAll('[aria-hidden="true"] span')
    expect(charNodes).toHaveLength(4)
    expect(charNodes[0]).toBe(firstCharNode)
    expect(activeView.container.querySelector('.visually-hidden')?.textContent).toBe('读取文件')
  })
})
