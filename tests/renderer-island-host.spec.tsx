/**
 * 动态浮岛宿主 MainPanel 单元测试（运行在 Vitest jsdom 环境）：
 * 校验上下文临时浮岛不抢占默认栏目或工具栏、右侧贡献崩溃隔离与卸载/复用回退，
 * 以及窄屏折叠下 inert/hidden 状态切换不销毁已有内容；测试后释放 UiRuntime 并还原全局桩。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { UiRuntimeContext } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime } from '../src/renderer/src/plugins/registry.ts'

const workspaceMock = vi.hoisted(() => ({
  snapshot: {
    activeView: 'fixture.mode',
    activeRightIslandId: 'fixture.dynamic',
    rightIslandsInitialized: true,
    selectedSessionId: '会话-1',
    selectedProjectId: '项目-1',
    informationCollapsed: false,
  },
  initializeRightIsland: vi.fn(),
  selectRightIsland: vi.fn(),
  toggleInformation: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => workspaceMock.snapshot,
  useWorkspaceStore: () => ({
    initializeRightIsland: workspaceMock.initializeRightIsland,
    selectRightIsland: workspaceMock.selectRightIsland,
    toggleInformation: workspaceMock.toggleInformation,
  }),
}))

vi.mock('../src/renderer/src/features/workspace-tabs/useWorkTabs.ts', () => ({
  useWorkTabs: () => [],
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkTabPanels.tsx', () => ({
  WorkTabPanels: () => null,
}))

import { MainPanel } from '../src/renderer/src/pages/workspace/components/mainpanel/index.tsx'

const StubIcon = () => null

function createControllableMediaQuery() {
  let changeListener: (() => void) | undefined
  const mql = {
    matches: false,
    addEventListener: (_event: string, listener: () => void) => {
      changeListener = listener
    },
    removeEventListener: vi.fn(),
  }
  return {
    mql,
    setMatches(next: boolean) {
      act(() => {
        mql.matches = next
        changeListener?.()
      })
    },
  }
}

function renderHost(runtime: UiRuntime) {
  return render(
    <UiRuntimeContext.Provider value={runtime}>
      <MainPanel />
    </UiRuntimeContext.Provider>,
  )
}

function rerenderHost(view: ReturnType<typeof render>, runtime: UiRuntime) {
  view.rerender(
    <UiRuntimeContext.Provider value={runtime}>
      <MainPanel />
    </UiRuntimeContext.Provider>,
  )
}

afterEach(() => {
  cleanup()
  workspaceMock.snapshot.activeRightIslandId = 'fixture.dynamic'
  workspaceMock.snapshot.informationCollapsed = false
  workspaceMock.initializeRightIsland.mockReset()
  workspaceMock.selectRightIsland.mockReset()
  workspaceMock.toggleInformation.mockReset()
  vi.unstubAllGlobals()
})

describe('MainPanel 动态浮岛宿主契约', () => {
  it('上下文临时浮岛不会成为默认栏目或工具栏页签，仅显式激活时隐藏栏目栏呈现', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))

    const runtime = new UiRuntime()
    await runtime.install('fixture.contextual', {
      apply(ctx) {
        ctx.mydshSlots.registerIsland({
          id: 'fixture.main',
          label: '对话',
          icon: StubIcon,
          component: () => <p>当前对话</p>,
          placements: ['main'],
          scope: 'session',
        })
        ctx.mydshSlots.registerIsland({
          id: 'fixture.fallback',
          label: '会话信息',
          icon: StubIcon,
          component: () => <p>原来的会话信息</p>,
          placements: ['right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerIsland({
          id: 'fixture.plan',
          label: '计划全文',
          icon: StubIcon,
          contextual: true,
          order: -1,
          component: () => <p>当前计划正文</p>,
          placements: ['right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerMode({
          id: 'fixture.mode',
          label: '对话',
          icon: StubIcon,
          mainIslandId: 'fixture.main',
          defaultRightIslandId: 'fixture.plan',
        })
      },
    })

    const view = renderHost(runtime)
    try {
      expect(screen.getByText('原来的会话信息')).toBeTruthy()
      expect(screen.queryByText('当前计划正文')).toBeNull()
      expect(
        document.querySelector('[data-tab-id="fixture.plan"], [data-island-id="fixture.plan"]'),
      ).toBeNull()

      workspaceMock.snapshot.activeRightIslandId = 'fixture.plan'
      rerenderHost(view, runtime)
      expect(screen.getByText('当前计划正文')).toBeTruthy()
      expect(screen.queryByRole('tablist', { name: '右侧栏目' })).toBeNull()

      workspaceMock.snapshot.activeRightIslandId = 'fixture.fallback'
      rerenderHost(view, runtime)
      expect(screen.getByText('原来的会话信息')).toBeTruthy()
      expect(screen.getByRole('tablist', { name: '右侧栏目' })).toBeTruthy()
    } finally {
      view.unmount()
      await runtime.dispose()
    }
  })

  it('隔离故障右侧浮岛，支持卸载回退、忽略同名非右侧注册并在窄屏折叠时保留挂载实例', async () => {
    const media = createControllableMediaQuery()
    vi.stubGlobal('matchMedia', () => media.mql)
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const runtime = new UiRuntime()
    await runtime.install('fixture.shell', {
      apply(ctx) {
        ctx.mydshSlots.registerIsland({
          id: 'fixture.main',
          label: '固定中央',
          icon: StubIcon,
          component: () => <p>中央仍可使用</p>,
          placements: ['main', 'right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerIsland({
          id: 'fixture.fallback',
          label: '备用右侧',
          icon: StubIcon,
          component: () => <p>备用内容</p>,
          placements: ['right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerMode({
          id: 'fixture.mode',
          label: '测试模式',
          icon: StubIcon,
          mainIslandId: 'fixture.main',
          defaultRightIslandId: 'fixture.fallback',
        })
      },
    })

    await runtime.install('fixture.extension', {
      apply(ctx) {
        ctx.mydshSlots.registerIsland({
          id: 'fixture.dynamic',
          label: '动态浮岛',
          icon: StubIcon,
          component: () => {
            throw new Error('扩展视图损坏')
          },
          placements: ['right'],
          scope: 'session',
        })
      },
    })

    const view = renderHost(runtime)
    try {
      expect(screen.getByText('中央仍可使用')).toBeTruthy()
      expect(screen.getByRole('alert').textContent).toContain('动态浮岛暂时不可用')
      expect(screen.getAllByRole('tablist', { name: '右侧栏目' })).toHaveLength(1)
      expect(screen.queryByRole('tab', { name: '固定中央' })).toBeNull()

      const dynamicTab = screen.getByRole('tab', { name: '动态浮岛' })
      expect(dynamicTab.getAttribute('aria-selected')).toBe('true')
      expect(dynamicTab.textContent).toBe('')
      expect(screen.queryByRole('tab', { name: '备用右侧' })).toBeNull()

      fireEvent.click(dynamicTab)
      expect(workspaceMock.toggleInformation).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: '收起右侧栏目' })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: '更多右侧栏目' }))
      expect(screen.queryByRole('menuitem', { name: '固定中央' })).toBeNull()
      fireEvent.click(screen.getByRole('menuitem', { name: '备用右侧' }))
      expect(workspaceMock.selectRightIsland).toHaveBeenCalledWith('fixture.fallback')
      expect(screen.queryByRole('menu')).toBeNull()

      await act(async () => {
        await runtime.uninstall('fixture.extension')
      })
      await waitFor(() => {
        expect(screen.getByText('备用内容')).toBeTruthy()
      })
      expect(screen.getAllByRole('tablist', { name: '右侧栏目' })).toHaveLength(1)

      await act(async () => {
        await runtime.install('fixture.reused-id', {
          apply(ctx) {
            ctx.mydshSlots.registerIsland({
              id: 'fixture.dynamic',
              label: '同名主区浮岛',
              icon: StubIcon,
              component: () => <p>不应出现在右侧</p>,
              placements: ['main'],
              scope: 'session',
            })
          },
        })
      })
      await waitFor(() => {
        expect(screen.getByText('备用内容')).toBeTruthy()
      })
      expect(screen.queryByText('不应出现在右侧')).toBeNull()
      expect(screen.getByText('中央仍可使用')).toBeTruthy()

      const fallbackParagraph = screen.getByText('备用内容')
      workspaceMock.snapshot.informationCollapsed = true
      rerenderHost(view, runtime)
      expect(document.querySelector('.info-island')?.hasAttribute('inert')).toBe(true)

      media.setMatches(true)
      expect(document.querySelector('.info-island')?.hasAttribute('inert')).toBe(true)
      expect(document.querySelector('.info-island')?.hasAttribute('hidden')).toBe(true)

      workspaceMock.snapshot.informationCollapsed = false
      rerenderHost(view, runtime)
      expect(document.querySelector('.info-island')?.hasAttribute('hidden')).toBe(true)

      media.setMatches(false)
      expect(document.querySelector('.info-island')?.hasAttribute('hidden')).toBe(false)
      expect(document.querySelector('.info-island')?.hasAttribute('inert')).toBe(false)
      expect(screen.getByText('备用内容')).toBe(fallbackParagraph)
    } finally {
      view.unmount()
      expect(media.mql.removeEventListener).toHaveBeenCalled()
      consoleErrorSpy.mockRestore()
      await runtime.dispose()
    }
  })
})
