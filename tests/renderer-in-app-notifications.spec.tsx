// @vitest-environment jsdom
/**
 * 应用内液态玻璃通知栈（基于 my-liquid-glass-ui GlassToaster）回归测试：
 * - 验证顶部停靠定位（右上角 / 顶部居中 / 左上角）、安全偏移与明暗玻璃主题同步；
 * - 验证单条审批通知的就地「允许本次 / 拒绝」、点击直达与角落关闭按钮回调；
 * - 验证多条通知堆叠态点击展开列表（「收起 / 清空」）、收起回叠与一键清空；
 * - 验证通用设置切换通知停靠位置时的实时预览提示与陈旧审批自动回收。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GlassProvider } from 'my-liquid-glass-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dismissInAppToast,
  dismissStaleSessionToasts,
  inAppToaster,
  notifyInAppToast,
  pushSessionNotificationToast,
} from '../src/renderer/src/features/notifications/in-app-toast.ts'
import {
  InAppNotificationStack,
  type InAppNotificationItem,
} from '../src/renderer/src/features/notifications/InAppNotificationStack.tsx'
import { NotificationsSettingsSection } from '../src/renderer/src/features/settings/NotificationsSettingsSection.tsx'

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  // jsdom 未实现原生 Popover Top Layer，显式展开 [popover] 供无障碍角色查询命中。
  const style = document.createElement('style')
  style.dataset.testNotificationPopover = 'true'
  style.textContent = '[popover]{display:block!important;}'
  document.head.appendChild(style)
})

afterEach(() => {
  dismissInAppToast(undefined, inAppToaster)
  cleanup()
  document.head.querySelector('style[data-test-notification-popover="true"]')?.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('InAppNotificationStack 液态玻璃通知栈', () => {
  it('在右上角安全偏移处渲染审批通知，支持就地「允许本次 / 拒绝」、跳转与角落关闭', async () => {
    const onNavigate = vi.fn()
    const onDismiss = vi.fn()
    const onQuickApproval = vi.fn()
    const items: InAppNotificationItem[] = [
      {
        id: 'approval:s1:k1',
        tone: 'approval',
        title: '待提权审批：bash',
        body: '重构任务 · 执行脚本',
        spaceName: 'Alpha',
        target: { kind: 'session', sessionId: 's1', projectId: 'proj-alpha' },
        quickApproval: {
          kind: 'native',
          sessionId: 's1',
          interactionKey: 'k1',
          toolName: 'bash',
        },
        createdAt: 1000,
      },
    ]

    render(
      <GlassProvider theme="dark" syncDocumentRoot={false}>
        <InAppNotificationStack
          items={items}
          position="top-right"
          busyApprovalId={null}
          onNavigate={onNavigate}
          onDismiss={onDismiss}
          onQuickApproval={onQuickApproval}
        />
      </GlassProvider>,
    )

    expect(await screen.findByText('待提权审批：bash')).toBeTruthy()
    expect(screen.getByText('Alpha')).toBeTruthy()

    const region = document.body.querySelector<HTMLElement>(
      '[data-slot="toast-region"][data-position="top-right"]',
    )
    expect(region).not.toBeNull()
    expect(region?.style.top).toContain('48px')
    expect(region?.style.right).toContain('16px')

    fireEvent.click(screen.getByRole('button', { name: '允许本次' }))
    expect(onQuickApproval).toHaveBeenCalledWith(items[0], 'allow-once')

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    expect(onQuickApproval).toHaveBeenCalledWith(items[0], 'reject')

    fireEvent.click(screen.getByRole('button', { name: '前往查看' }))
    expect(onNavigate).toHaveBeenCalledWith(items[0]!.target, items[0]!.id)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onDismiss).toHaveBeenCalledWith(items[0]!.id)
  })

  it('多条通知堆叠态点击正文先展开列表并呈现「收起 / 清空」，支持切换顶部居中与左上角停靠', async () => {
    const onNavigate = vi.fn()
    const onDismiss = vi.fn()
    const items: InAppNotificationItem[] = [
      {
        id: 'complete:session:s2',
        tone: 'complete',
        title: '会话已完成回复',
        body: '第二条任务摘要',
        spaceName: 'Alpha',
        target: { kind: 'session', sessionId: 's2', projectId: 'proj-alpha' },
        createdAt: 2000,
      },
      {
        id: 'complete:session:s1',
        tone: 'error',
        title: '会话运行出错',
        body: '第一条任务摘要',
        spaceName: 'Work',
        target: { kind: 'session', sessionId: 's1', projectId: 'project:work' },
        createdAt: 1000,
      },
    ]

    const view = render(
      <GlassProvider theme="light" syncDocumentRoot={false}>
        <InAppNotificationStack
          items={items}
          position="top-center"
          busyApprovalId={null}
          onNavigate={onNavigate}
          onDismiss={onDismiss}
          onQuickApproval={vi.fn()}
        />
      </GlassProvider>,
    )

    const frontTitle = await screen.findByText('会话已完成回复')
    const centerRegion = document.body.querySelector<HTMLElement>(
      '[data-slot="toast-region"][data-position="top-center"]',
    )
    expect(centerRegion).not.toBeNull()
    expect(centerRegion?.dataset.align).toBe('center')
    expect(centerRegion?.style.left).toBe('50%')
    expect(centerRegion?.hasAttribute('data-listed')).toBe(false)

    // 堆叠收起态下点击正面正文展开为列表，不直接误触会话跳转。
    fireEvent.pointerDown(frontTitle, { clientX: 10, clientY: 10 })
    fireEvent.click(frontTitle, { clientX: 10, clientY: 10 })
    expect(onNavigate).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(centerRegion?.hasAttribute('data-listed')).toBe(true)
    })

    // 展开后顶部玻璃操作栏呈现「收起」与「清空」，且点击正文可直接跳转。
    const lessButton = screen.getByRole('button', { name: '收起' })
    const clearButton = screen.getByRole('button', { name: '清空' })
    expect(lessButton).toBeTruthy()
    expect(clearButton).toBeTruthy()

    fireEvent.click(frontTitle)
    expect(onNavigate).toHaveBeenCalledWith(items[0]!.target, items[0]!.id)

    fireEvent.click(lessButton)
    await waitFor(() => {
      expect(centerRegion?.hasAttribute('data-listed')).toBe(false)
    })

    // 切换为左上角时自动对齐左侧。
    view.rerender(
      <GlassProvider theme="light" syncDocumentRoot={false}>
        <InAppNotificationStack
          items={items}
          position="top-left"
          busyApprovalId={null}
          onNavigate={onNavigate}
          onDismiss={onDismiss}
          onQuickApproval={vi.fn()}
        />
      </GlassProvider>,
    )
    const leftRegion = document.body.querySelector<HTMLElement>(
      '[data-slot="toast-region"][data-position="top-left"]',
    )
    expect(leftRegion?.dataset.align).toBe('start')
    expect(leftRegion?.style.left).toContain('16px')
  })

  it('通用设置切换应用内通知位置时提交补丁并弹出实时预览，陈旧审批通知可按前缀自动回收', async () => {
    const onUpdate = vi.fn(async () => undefined)
    render(
      <GlassProvider theme="dark" syncDocumentRoot={false}>
        <NotificationsSettingsSection
          settings={{
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnComplete: true,
            osNotificationMode: 'background',
            toastPosition: 'top-right',
          }}
          onUpdate={onUpdate}
        />
        <InAppNotificationStack
          toaster={inAppToaster}
          position="top-center"
          busyApprovalId={null}
          onNavigate={vi.fn()}
          onDismiss={vi.fn()}
          onQuickApproval={vi.fn()}
        />
      </GlassProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: '顶部居中' }))
    expect(onUpdate).toHaveBeenCalledWith({ toastPosition: 'top-center' })
    expect(await screen.findByText('通知弹窗已切换至顶部居中')).toBeTruthy()

    // 推送两条审批通知后，仅保留仍在待处理集合中的那一条，已处理的自动回收。
    act(() => {
      notifyInAppToast('配置已同步', 'success')
      pushSessionNotificationToast({
        id: 'approval:s1:active',
        tone: 'approval',
        title: '待提权审批：git',
        body: '活跃审批',
        target: { kind: 'session', sessionId: 's1' },
        createdAt: 1000,
      })
      pushSessionNotificationToast({
        id: 'approval:s1:stale',
        tone: 'approval',
        title: '待提权审批：rm',
        body: '已处理审批',
        target: { kind: 'session', sessionId: 's1' },
        createdAt: 1100,
      })
    })
    expect(await screen.findByText('待提权审批：git')).toBeTruthy()
    expect(screen.getByText('待提权审批：rm')).toBeTruthy()

    act(() => {
      dismissStaleSessionToasts('approval:', new Set(['s1:active']), inAppToaster)
    })
    expect(inAppToaster.toasts().some(item => item.id === 'approval:s1:active')).toBe(true)
    expect(inAppToaster.toasts().some(item => item.id === 'approval:s1:stale')).toBe(false)
  })
})
