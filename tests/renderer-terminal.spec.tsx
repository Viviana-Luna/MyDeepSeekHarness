// @vitest-environment jsdom
/**
 * 用户终端视图单元测试（运行在 Vitest jsdom 环境）：
 * 校验局部标签与统一工作标签下的工具条图标与剪贴板/清屏/重启/新建行为、PTY 生命周期与输入输出流、
 * 任务去重/退出重启/并发策略，以及启动与剪贴板失败时的浮层告警。
 * 全局 `window.dshDesktop`、Xterm 实例记录与浏览器 Observer 替身在 `afterEach` 中清理。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeXtermInstance {
  readonly write: ReturnType<typeof vi.fn>
  readonly focus: ReturnType<typeof vi.fn>
  readonly clear: ReturnType<typeof vi.fn>
  hasSelection: () => boolean
  emitInput: (chunk: string) => void
}

const xtermRegistry = vi.hoisted(() => ({
  instances: [] as FakeXtermInstance[],
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
  },
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    write = vi.fn()
    focus = vi.fn()
    clear = vi.fn()
    dispose = vi.fn()
    loadAddon = vi.fn()
    open = vi.fn()
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = () => false
    getSelection = () => ''
    onData = vi.fn<(listener: (chunk: string) => void) => { dispose(): void }>(() => ({
      dispose: vi.fn(),
    }))
    onResize = vi.fn(() => ({ dispose: vi.fn() }))

    constructor() {
      xtermRegistry.instances.push(this)
    }

    emitInput(chunk: string) {
      const listener = this.onData.mock.calls[0]?.[0] as ((value: string) => void) | undefined
      listener?.(chunk)
    }
  },
}))

import { TerminalView } from '../src/renderer/src/features/terminal/TerminalView.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import type { DesktopBridge, DesktopTerminalApi } from '../src/renderer/src/platform/contracts.ts'
import type { DesktopTerminalEvent } from '../src/shared/terminal.ts'

class NoopResizeObserver {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}

const noopUnsubscribe = () => () => undefined

function buildTerminalBridgeHarness(options: { readonly createError?: Error } = {}) {
  let seq = 0
  const eventSubscribers = new Set<(event: DesktopTerminalEvent) => void>()

  const terminalApi: DesktopTerminalApi = {
    create: vi.fn(async request => {
      if (options.createError) throw options.createError
      seq += 1
      const id = `终端-${String(seq)}`
      const pid = 100 + seq
      if (request.taskId !== undefined) {
        return { id, pid, kind: 'task' as const, title: '启动开发服务', taskId: request.taskId }
      }
      return { id, pid, kind: 'shell' as const, title: 'zsh' }
    }),
    ready: vi.fn(async () => undefined),
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    clipboard: vi.fn(async () => undefined),
    onEvent: listener => {
      eventSubscribers.add(listener)
      return () => {
        eventSubscribers.delete(listener)
      }
    },
  }

  const bridge: DesktopBridge = {
    version: 19,
    terminal: terminalApi,
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopUnsubscribe,
    settings: {
      read: vi.fn(),
      update: vi.fn(),
      chooseBackground: vi.fn(),
      applyBackground: vi.fn(),
      cancelBackground: vi.fn(),
      clearBackground: vi.fn(),
      onChanged: noopUnsubscribe,
      onOpenRequested: noopUnsubscribe,
    },
    host: {
      status: vi.fn(),
      call: vi.fn(),
      onStatusChanged: noopUnsubscribe,
    },
  }

  return {
    bridge,
    terminal: terminalApi,
    publishEvent: (event: DesktopTerminalEvent) => {
      for (const listener of eventSubscribers) {
        listener(event)
      }
    },
  }
}

function SharedTabsHarness({ visible }: { readonly visible: boolean }) {
  const tabs = useWorkspaceTabs()
  return (
    <div aria-label="统一标签测试入口">
      {tabs?.terminalGroups.flatMap(group =>
        group.tabs.map(tab => (
          <div key={`${group.projectAccessId}:${tab.key}`}>
            <button onClick={() => group.close(tab.key)}>关闭共享 {tab.title}</button>
            <div hidden={!visible}>
              {group.render?.(tab.key, visible && group.activeKey === tab.key)}
            </div>
          </div>
        )),
      )}
    </div>
  )
}

function renderSharedTerminal(visible: boolean) {
  return (
    <WorkspaceTabsProvider>
      <SharedTabsHarness visible={visible} />
      <TerminalView projectId="项目-1" visible={visible} />
    </WorkspaceTabsProvider>
  )
}

beforeEach(() => {
  xtermRegistry.instances.length = 0
  vi.stubGlobal('ResizeObserver', NoopResizeObserver)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  vi.unstubAllGlobals()
})

describe('用户终端视图', () => {
  it.each([
    { label: '局部标签终端', shared: false },
    { label: '统一工作标签终端', shared: true },
  ])('$label 提供紧凑图标工具条，复制、粘贴、清屏、重启与新建行为一致', async ({ shared }) => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge

    const view = render(shared ? renderSharedTerminal(true) : <TerminalView projectId="项目-1" />)
    await waitFor(() => {
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })

    const toolbar = within(view.container).getByRole('group', { name: '终端操作' })
    const buttons = within(toolbar).getAllByRole('button')
    expect(buttons.map(btn => btn.getAttribute('aria-label'))).toEqual([
      '新建终端',
      '复制所选内容',
      '粘贴剪贴板内容',
      '清除终端显示',
      '重启当前终端',
    ])
    for (const button of buttons) {
      const icon = button.querySelector('svg')
      expect(icon?.getAttribute('width')).toBe('16')
      expect(icon?.getAttribute('height')).toBe('16')
      expect(icon?.getAttribute('aria-hidden')).toBe('true')
      expect(button.getAttribute('title')).toBeTruthy()
      expect(button.textContent).toBe('')
    }
    expect(buttons[0]?.querySelector('.lucide-message-square-plus')).toBeTruthy()
    expect(buttons[3]?.querySelector('.lucide-scan-line')).toBeTruthy()

    const term = xtermRegistry.instances[0]!
    vi.spyOn(term, 'hasSelection').mockReturnValue(true)

    fireEvent.click(within(toolbar).getByRole('button', { name: '复制所选内容' }))
    fireEvent.click(within(toolbar).getByRole('button', { name: '粘贴剪贴板内容' }))
    await waitFor(() => {
      expect(harness.terminal.clipboard).toHaveBeenCalledWith('copy')
      expect(harness.terminal.clipboard).toHaveBeenCalledWith('paste')
    })

    fireEvent.click(within(toolbar).getByRole('button', { name: '清除终端显示' }))
    expect(term.clear).toHaveBeenCalledOnce()
    expect(harness.terminal.close).not.toHaveBeenCalled()
    expect(harness.terminal.create).toHaveBeenCalledTimes(1)

    fireEvent.click(within(toolbar).getByRole('button', { name: '重启当前终端' }))
    await waitFor(() => {
      expect(harness.terminal.close).toHaveBeenCalledWith('终端-1')
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-2')
    })

    fireEvent.click(within(toolbar).getByRole('button', { name: '新建终端' }))
    await waitFor(() => {
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-3')
    })

    view.unmount()
    await waitFor(() => {
      expect(harness.terminal.close).toHaveBeenCalledWith('终端-2')
      expect(harness.terminal.close).toHaveBeenCalledWith('终端-3')
    })
  })

  it('统一顶栏接管后隐藏局部标签，隐藏视图不关闭 PTY，共享标签关闭失败可重试', async () => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge

    const view = render(renderSharedTerminal(true))
    await waitFor(() => {
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })
    expect(screen.queryByRole('tab')).toBeNull()

    view.rerender(renderSharedTerminal(false))
    expect(harness.terminal.close).not.toHaveBeenCalled()

    vi.mocked(harness.terminal.close).mockRejectedValueOnce(new Error('终端关闭失败'))
    fireEvent.click(screen.getByRole('button', { name: '关闭共享 终端 1' }))
    expect((await screen.findByRole('alert')).textContent).toContain('终端关闭失败')
    expect(screen.getByRole('button', { name: '关闭共享 终端 1' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '关闭共享 终端 1' }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '关闭共享 终端 1' })).toBeNull()
    })
    expect(harness.terminal.close).toHaveBeenCalledTimes(2)
    expect(harness.terminal.create).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('关闭共享终端标签时立即从界面移除而不阻塞等待后台关闭完成，且不重复调用 close', async () => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge
    const closeGate = Promise.withResolvers<void>()
    vi.mocked(harness.terminal.close).mockImplementationOnce(() => closeGate.promise)

    const view = render(renderSharedTerminal(true))
    await waitFor(() => {
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭共享 终端 1' }))
    expect(screen.queryByRole('button', { name: '关闭共享 终端 1' })).toBeNull()
    expect(harness.terminal.close).toHaveBeenCalledTimes(1)
    expect(harness.terminal.close).toHaveBeenCalledWith('终端-1')

    await act(async () => {
      closeGate.resolve()
      await Promise.resolve()
    })
    expect(harness.terminal.close).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('创建 PTY 后双向透传输出与输入，支持多标签并在卸载时全部关闭', async () => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge
    const view = render(<TerminalView projectId="项目-1" projectName="演示项目" />)

    await waitFor(() => {
      expect(harness.terminal.create).toHaveBeenCalledWith({
        projectId: '项目-1',
        columns: 80,
        rows: 24,
      })
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })

    act(() => {
      harness.publishEvent({ type: 'data', terminalId: '终端-1', data: '\u001b[32m完成\u001b[0m' })
    })
    expect(xtermRegistry.instances[0]?.write).toHaveBeenCalledWith('\u001b[32m完成\u001b[0m')

    act(() => {
      xtermRegistry.instances[0]?.emitInput('pwd\r')
    })
    await waitFor(() => {
      expect(harness.terminal.write).toHaveBeenCalledWith('终端-1', 'pwd\r')
    })

    fireEvent.click(screen.getByRole('button', { name: '新建终端' }))
    await waitFor(() => {
      expect(harness.terminal.create).toHaveBeenCalledTimes(2)
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-2')
    })
    expect(screen.getByRole('tab', { name: /终端 2/u }).getAttribute('aria-selected')).toBe('true')

    view.unmount()
    await waitFor(() => {
      expect(harness.terminal.close).toHaveBeenCalledWith('终端-1')
      expect(harness.terminal.close).toHaveBeenCalledWith('终端-2')
    })
  })

  it('任务请求复用唯一任务标签，运行中聚焦、退出后原地重启、允许并发时新建第二个标签', async () => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge
    const onConsume = vi.fn()
    const taskId = '00000000-0000-0000-0000-000000000001'
    const baseRequest = {
      key: 1,
      projectId: '项目-1',
      projectName: '演示项目',
      taskId,
      name: '启动开发服务',
      allowConcurrent: false,
    }

    const view = render(
      <TerminalView
        projectId="项目-1"
        projectName="演示项目"
        launchRequest={baseRequest}
        onConsumeLaunchRequest={onConsume}
      />,
    )

    await waitFor(() => {
      expect(harness.terminal.create).toHaveBeenCalledWith({
        projectId: '项目-1',
        taskId,
        columns: 80,
        rows: 24,
      })
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: /启动开发服务/u })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: /终端 1/u })).toBeNull()

    view.rerender(
      <TerminalView
        projectId="项目-1"
        projectName="演示项目"
        launchRequest={{ ...baseRequest, key: 2 }}
        onConsumeLaunchRequest={onConsume}
      />,
    )
    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledWith(2)
    })
    expect(harness.terminal.create).toHaveBeenCalledTimes(1)

    act(() => {
      harness.publishEvent({ type: 'exit', terminalId: '终端-1', exitCode: 0 })
    })
    expect(await screen.findByText('已退出 0')).toBeTruthy()

    view.rerender(
      <TerminalView
        projectId="项目-1"
        projectName="演示项目"
        launchRequest={{ ...baseRequest, key: 3 }}
        onConsumeLaunchRequest={onConsume}
      />,
    )
    await waitFor(() => {
      expect(harness.terminal.create).toHaveBeenCalledTimes(2)
    })
    expect(screen.getAllByRole('tab')).toHaveLength(1)

    view.rerender(
      <TerminalView
        projectId="项目-1"
        projectName="演示项目"
        launchRequest={{ ...baseRequest, key: 4, allowConcurrent: true }}
        onConsumeLaunchRequest={onConsume}
      />,
    )
    await waitFor(() => {
      expect(harness.terminal.create).toHaveBeenCalledTimes(3)
    })
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    expect(harness.terminal.create).toHaveBeenNthCalledWith(3, {
      projectId: '项目-1',
      taskId,
      columns: 80,
      rows: 24,
    })
  })

  it('创建 PTY 失败时展示可关闭的统一浮层错误提示', async () => {
    const harness = buildTerminalBridgeHarness({ createError: new Error('无法启动登录 Shell') })
    window.dshDesktop = harness.bridge

    render(<TerminalView projectId="项目-1" projectName="演示项目" />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('终端操作失败')
    expect(alert.textContent).toContain('无法启动登录 Shell')
    expect(alert.className).toContain('app-alert--floating')

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('剪贴板粘贴异常仅弹出中文告警浮层，不中断正在运行的终端会话', async () => {
    const harness = buildTerminalBridgeHarness()
    window.dshDesktop = harness.bridge
    vi.mocked(harness.terminal.clipboard).mockRejectedValueOnce(new Error('终端窗口已关闭'))

    const view = render(<TerminalView projectId="项目-1" projectName="演示项目" />)
    const scoped = within(view.container)

    await waitFor(() => {
      expect(harness.terminal.ready).toHaveBeenCalledWith('终端-1')
    })
    fireEvent.click(scoped.getByRole('button', { name: '粘贴剪贴板内容' }))

    const alert = await screen.findByRole('alert')
    expect(alert.className).toContain('app-alert--floating')
    expect(harness.terminal.clipboard).toHaveBeenCalledWith('paste')
    expect(alert.textContent).toContain('终端窗口已关闭')
    expect(scoped.getByText('zsh')).toBeTruthy()
    expect(scoped.queryByText('启动失败')).toBeNull()
  })
})
