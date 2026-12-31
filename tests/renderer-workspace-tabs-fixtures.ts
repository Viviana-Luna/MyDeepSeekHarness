/**
 * 统一工作标签顶栏测试辅助夹具（供 Vitest jsdom 用例复用）：
 * 提供 `WorkTab` 工厂、合成 `DOMRect`、`window.dshDesktop.onTabAction` 事件桥接器与临时平台切换器。
 * 桥接器需在 `finally` 中调用 `restore()` 以免污染后续测试。
 */
import { act } from '@testing-library/react'
import { vi } from 'vitest'
import type { WorkTab } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'

/** 桌面菜单向顶栏派发的标签动作事件载荷。 */
export interface TabActionPayload {
  readonly action: 'close' | 'save' | 'new-session' | 'new-terminal' | 'new-browser'
}

/** 构造带默认 spy 回调的 `WorkTab` 测试条目。 */
export function createWorkTab(
  patch: Partial<WorkTab> & Pick<WorkTab, 'id' | 'kind' | 'projectId'>,
): WorkTab {
  return {
    title: patch.id,
    description: patch.id,
    active: false,
    select: vi.fn(),
    close: vi.fn(),
    ...patch,
  }
}

/** 构造用于顶栏标签宽度锁定与拖拽快照断言的合成 `DOMRect`。 */
export function createMockTabRect(width: number, height: number, top = 0): DOMRect {
  return {
    x: 0,
    y: top,
    left: 0,
    top,
    right: width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  }
}

/** 挂载临时 `window.dshDesktop.onTabAction` 替身并返回事件发射器与还原句柄。 */
export function installTabActionBridge() {
  const previousDesktop = window.dshDesktop
  let listener: ((event: TabActionPayload) => void) | null = null
  window.dshDesktop = {
    onTabAction: vi.fn((callback: (event: TabActionPayload) => void) => {
      listener = callback
      return () => {
        listener = null
      }
    }),
  } as never

  return {
    emit: (event: TabActionPayload) => {
      act(() => {
        listener?.(event)
      })
    },
    restore: () => {
      if (previousDesktop === undefined) delete window.dshDesktop
      else window.dshDesktop = previousDesktop
    },
  }
}

/** 在给定 `data-platform` 标识下同步执行回调，退出时恢复原平台标记。 */
export function runWithPlatform(platform: string, action: () => void) {
  const previous = document.documentElement.dataset.platform
  document.documentElement.dataset.platform = platform
  try {
    action()
  } finally {
    if (previous === undefined) delete document.documentElement.dataset.platform
    else document.documentElement.dataset.platform = previous
  }
}
