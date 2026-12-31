// @vitest-environment jsdom
/**
 * 运行时插件清单 Hook 单元测试（运行在 Vitest jsdom 环境）：
 * 验证 `useRuntimePlugins` 的并发请求乱序保护与卸载后订阅清理语义。
 * 测试替身挂载于 `window.dshDesktop`，每次用例结束后由 `afterEach` 恢复。
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRuntimePlugins } from '../src/renderer/src/features/plugins/useRuntimePlugins.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'

interface DeferredPluginHarness {
  readonly bridge: DesktopBridge
  readonly unsubscribe: ReturnType<typeof vi.fn>
  triggerPluginChange: () => void
  resolveCall: (index: number, payload: unknown) => Promise<void>
}

function createDeferredPluginHarness(): DeferredPluginHarness {
  const resolvers: Array<(value: unknown) => void> = []
  let onChangedListener: (() => void) | undefined
  const unsubscribe = vi.fn()

  const bridge = {
    version: 11,
    host: {
      call: vi.fn(
        () =>
          new Promise(resolve => {
            resolvers.push(resolve)
          }),
      ),
    },
    onFrontendPluginsChanged: (listener: () => void) => {
      onChangedListener = listener
      return unsubscribe
    },
  } as unknown as DesktopBridge

  return {
    bridge,
    unsubscribe,
    triggerPluginChange: () => {
      onChangedListener?.()
    },
    resolveCall: async (index: number, payload: unknown) => {
      const resolve = resolvers[index]
      if (!resolve) {
        throw new Error(`未找到第 ${String(index)} 次插件查询对应的挂起请求`)
      }
      await act(async () => {
        resolve(payload)
      })
    },
  }
}

afterEach(() => {
  cleanup()
  delete window.dshDesktop
})

describe('运行时插件清单订阅', () => {
  it('忽略乱序到达的旧读取结果，并在卸载时注销监听且丢弃迟到响应', async () => {
    const harness = createDeferredPluginHarness()
    window.dshDesktop = harness.bridge

    const { result, unmount } = renderHook(useRuntimePlugins)

    await act(async () => {
      harness.triggerPluginChange()
    })

    // 先完成较晚发出的第 2 次读取，再释放较早发出的第 1 次读取，验证序号门禁阻止旧数据覆盖。
    await harness.resolveCall(1, [{ id: 'newer' }])
    await waitFor(() => {
      expect(result.current.plugins[0]?.id).toBe('newer')
    })

    await harness.resolveCall(0, [{ id: 'older' }])
    expect(result.current.plugins[0]?.id).toBe('newer')

    await act(async () => {
      harness.triggerPluginChange()
    })
    unmount()
    expect(harness.unsubscribe).toHaveBeenCalledOnce()

    await harness.resolveCall(2, [{ id: 'late' }])
    expect(result.current.plugins[0]?.id).toBe('newer')
  })
})
