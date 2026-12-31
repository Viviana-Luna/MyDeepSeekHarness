/**
 * 待响应交互面板、权限预设选择器与浮动错误提示单元测试（运行在 Vitest jsdom 环境）：
 * 校验计划审阅摘要与全文联动、结构化问答与单次审批、高风险权限二次确认弹窗及会话切换失效清理、
 * 目录错误重试、Portal 视口锚定以及 AppAlert 悬停/聚焦暂停倒计时；模型与输入布局测试见 sibling spec。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildPlanReviewInteraction,
  createComposerControlsFixture,
  renderWithoutMotion,
  type ComposerControlsFixture,
} from './helpers/composer-controls-fixture.tsx'

const activeFixture = vi.hoisted(() => ({ current: null as ComposerControlsFixture | null }))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => {
    const fixture = activeFixture.current!
    const currentSession = fixture.store.selectedSession()
    return {
      ...fixture.snapshot,
      sessions: currentSession ? [currentSession] : [],
    }
  },
  useWorkspaceStore: () => activeFixture.current!.store,
}))

import { PermissionSelector } from '../src/renderer/src/features/composer/ComposerControls.tsx'
import { PendingInteractionPanel } from '../src/renderer/src/features/composer/PendingInteractionPanel.tsx'
import { AppAlert } from '../src/renderer/src/shared/ui/AppAlert.tsx'

let fixture!: ComposerControlsFixture

beforeEach(() => {
  vi.clearAllMocks()
  fixture = createComposerControlsFixture()
  activeFixture.current = fixture
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PendingInteractionPanel 审阅、问答与提权交互', () => {
  it('计划审阅自动打开右侧全文预览且只呈现独立操作，点击同意执行提交原始批准选项', async () => {
    const planInteraction = buildPlanReviewInteraction()
    renderWithoutMotion(<PendingInteractionPanel interaction={planInteraction} />)

    expect(screen.getByRole('region', { name: '计划待审' })).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText(planInteraction.questions[0]!.detail)).toBeNull()
    expect(fixture.store.openPlanPreview).toHaveBeenCalledWith(
      '会话-1',
      'plan-call-1',
      planInteraction.questions[0]!.detail,
      'question:plan-1',
    )

    fireEvent.click(screen.getByRole('button', { name: '查看全文' }))
    expect(fixture.store.respondPendingInteraction).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '同意执行' }))
    await waitFor(() => {
      expect(fixture.store.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: '会话-1',
        key: 'question:plan-1',
        answers: [{ id: 'plan-review', selected: ['Approve'] }],
      })
    })
  })

  it('计划审阅支持要求修改取消并关闭预览，提交失败时显示状态提示并恢复按钮', async () => {
    const planInteraction = buildPlanReviewInteraction()
    const cancelView = renderWithoutMotion(
      <PendingInteractionPanel interaction={planInteraction} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '要求修改' }))
    await waitFor(() => {
      expect(fixture.store.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question-cancel',
        sessionId: '会话-1',
        key: 'question:plan-1',
      })
    })
    expect(fixture.store.closePlanPreview).toHaveBeenCalledOnce()
    cancelView.unmount()

    fixture.store.respondPendingInteraction.mockRejectedValueOnce(new Error('连接暂时不可用'))
    renderWithoutMotion(<PendingInteractionPanel interaction={planInteraction} />)
    fireEvent.click(screen.getByRole('button', { name: '同意执行' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('连接暂时不可用'))
    expect(screen.getByRole('button', { name: '同意执行' })).toHaveProperty('disabled', false)
  })

  it('ask_user_question 合并单选与自由文本回答，提权审批仅允许单次放行或拒绝', async () => {
    const questionView = renderWithoutMotion(
      <PendingInteractionPanel
        interaction={{
          kind: 'question',
          key: 'question:rpc-1',
          questions: [
            {
              id: 'school',
              header: '学校归属',
              question: '请选择学校',
              options: [{ label: '红明小学 (Recommended)', description: '使用新学校代码' }],
            },
            { id: 'note', question: '还需要补充什么？' },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: /红明小学/u }))
    fireEvent.change(screen.getByPlaceholderText('输入你的回答'), {
      target: { value: '保留老师账号清单' },
    })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    await waitFor(() => {
      expect(fixture.store.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: '会话-1',
        key: 'question:rpc-1',
        answers: [
          { id: 'school', selected: ['红明小学 (Recommended)'] },
          { id: 'note', selected: [], custom: '保留老师账号清单' },
        ],
      })
    })
    questionView.unmount()

    renderWithoutMotion(
      <PendingInteractionPanel
        interaction={{
          kind: 'approval',
          key: 'approval:rpc-2',
          approvalId: '审批-2',
          toolName: 'Bash',
          reason: '把两个交付文件复制到 Downloads',
        }}
      />,
    )
    expect(screen.getByText('把两个交付文件复制到 Downloads')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /永久/u })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '允许一次' }))
    await waitFor(() => {
      expect(fixture.store.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'approval',
        sessionId: '会话-1',
        key: 'approval:rpc-2',
        outcome: 'allowed-once',
      })
    })
  })

  it('原生 ask_user_question 支持收起与展开并保留草稿，折叠态可直接取消', async () => {
    const view = renderWithoutMotion(
      <PendingInteractionPanel
        interaction={{
          kind: 'question',
          key: 'question:collapse-1',
          questions: [
            {
              id: 'scope',
              header: '作用范围',
              question: '需要更新哪一层实现？',
              options: [{ label: '两层一起做 (Recommended)' }, { label: '仅改交互层' }],
            },
            { id: 'detail', question: '补充备注' },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: /两层一起做/u }))
    fireEvent.change(screen.getByPlaceholderText('输入你的回答'), {
      target: { value: '保留旧接口兼容' },
    })

    fireEvent.click(screen.getByRole('button', { name: '收起问题面板' }))
    expect(fixture.store.respondPendingInteraction).not.toHaveBeenCalled()
    const outerCard = view.container.querySelector('.pending-interaction-card')
    expect(outerCard?.getAttribute('data-collapsed')).toBe('true')
    expect(screen.queryByText('智能体正在等待回答')).toBeNull()
    expect(screen.queryByRole('button', { name: '提交回答' })).toBeNull()
    expect(screen.getByText('第 2 / 2 题')).toBeTruthy()
    expect(screen.getByText('已填草稿')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '展开问题面板' }))
    expect(outerCard?.getAttribute('data-collapsed')).toBeNull()
    expect(screen.getByText('智能体正在等待回答')).toBeTruthy()
    expect((screen.getByPlaceholderText('输入你的回答') as HTMLTextAreaElement).value).toBe(
      '保留旧接口兼容',
    )

    // 再次收起并在折叠态直接点击取消。
    fireEvent.click(screen.getByRole('button', { name: '收起问题面板' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭问题' }))
    await waitFor(() => {
      expect(fixture.store.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question-cancel',
        sessionId: '会话-1',
        key: 'question:collapse-1',
      })
    })
  })
})

describe('PermissionSelector 权限菜单、风险确认弹窗与锚定定位', () => {
  it('选择完全权限关闭菜单并弹出模态确认窗，须勾选风险声明后才能提交', async () => {
    const view = renderWithoutMotion(<PermissionSelector />)
    const trigger = screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })
    fireEvent.click(trigger)

    const menu = screen.getByRole('menu', { name: '选择访问模式' })
    expect(within(menu).queryByText('访问模式')).toBeNull()
    expect(within(menu).queryByText('同时控制文件范围与审批策略')).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: '仅可查看' })).toBeTruthy()
    expect(
      screen.getByRole('menuitemradio', { name: '工作区内修改' }).getAttribute('aria-checked'),
    ).toBe('true')

    fireEvent.click(screen.getByRole('menuitemradio', { name: '完全权限' }))
    const dialog = screen.getByRole('dialog', { name: '启用完全权限？' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(view.container.contains(dialog)).toBe(false)
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(within(dialog).getByText(/当前会话/u)).toBeTruthy()
    expect(screen.getByRole('button', { name: '启用完全权限' })).toHaveProperty('disabled', true)
    expect(fixture.store.selectPermissionPreset).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('checkbox', { name: /我已了解风险/u }))
    fireEvent.click(screen.getByRole('button', { name: '启用完全权限' }))
    await waitFor(() => {
      expect(fixture.store.selectPermissionPreset).toHaveBeenCalledWith(
        'danger-full-access',
        '会话-1',
      )
    })
  })

  it('取消确认保持原权限且重开清空勾选', async () => {
    renderWithoutMotion(<PermissionSelector />)
    const trigger = screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: '完全权限' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /我已了解风险/u }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fixture.store.selectPermissionPreset).not.toHaveBeenCalled()
    expect(trigger.getAttribute('aria-label')).toBe('访问模式，当前：工作区内修改')

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: '完全权限' }))
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false)
    expect(screen.getByRole('button', { name: '启用完全权限' })).toHaveProperty('disabled', true)
  })

  it.each(['切换会话', '撤销选项'] as const)(
    '%s 后自动关闭风险确认弹窗，避免提交过期权限',
    async reason => {
      const guardView = renderWithoutMotion(<PermissionSelector />)
      fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: '完全权限' }))
      fireEvent.click(screen.getByRole('checkbox'))

      if (reason === '切换会话') {
        fixture.snapshot.selectedSessionId = '会话-2'
      } else {
        fixture.snapshot.sessionPermission = {
          ...fixture.snapshot.permissionSelection,
          options: fixture.snapshot.permissionSelection.options.filter(
            opt => opt.value !== 'danger-full-access',
          ),
        }
      }
      guardView.rerender(<PermissionSelector />)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(fixture.store.selectPermissionPreset).not.toHaveBeenCalled()
    },
  )

  it('Auto review 与自动审核提权均走风险确认弹窗，提交失败保留原权限', async () => {
    fixture.snapshot.sessionPermission = {
      ...fixture.snapshot.permissionSelection,
      options: [
        ...fixture.snapshot.permissionSelection.options,
        { value: 'auto', name: 'Auto review', selectable: true },
        { value: 'auto-review', name: 'auto-review', selectable: true },
      ],
    }
    fixture.store.selectPermissionPreset.mockResolvedValueOnce(false)
    renderWithoutMotion(<PermissionSelector />)

    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Auto review' }))
    expect(screen.getByRole('dialog', { name: '启用 Auto review？' })).toBeTruthy()
    expect(screen.getByText(/可能误放行或误拒绝/u)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '启用 Auto review' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })).toBeTruthy()
    })
    expect(fixture.store.selectPermissionPreset).toHaveBeenCalledWith('auto', '会话-1')

    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '自动审核提权' }))
    expect(screen.getByRole('dialog', { name: '启用自动审核提权？' })).toBeTruthy()
    expect(screen.getByText(/保留工作区沙箱，使用当前会话模型/u)).toBeTruthy()
    expect(screen.getByRole('button', { name: '启用自动审核提权' })).toHaveProperty(
      'disabled',
      true,
    )
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '启用自动审核提权' }))
    await waitFor(() => {
      expect(fixture.store.selectPermissionPreset).toHaveBeenCalledWith('auto-review', '会话-1')
    })
  })

  it('权限目录缺省时不渲染按钮，加载报错可重试，Portal 菜单在窄视口顶部自动夹紧', async () => {
    fixture.snapshot.sessionPermission = null
    const emptyView = renderWithoutMotion(<PermissionSelector />)
    expect(screen.queryByText('权限不可用')).toBeNull()
    emptyView.unmount()

    fixture.snapshot.permissionCatalogError = '运行核心返回了无效的权限预设目录'
    const errorView = renderWithoutMotion(<PermissionSelector />)
    const errorTrigger = screen.getByRole('button', { name: /权限不可用/u })
    expect(errorTrigger.getAttribute('title')).toBe('运行核心返回了无效的权限预设目录')
    fireEvent.click(errorTrigger)
    const errorMenu = screen.getByRole('menu', { name: '选择访问模式' })
    expect(within(errorMenu).queryByText('访问模式')).toBeNull()
    expect(within(errorMenu).queryByText('同时控制文件范围与审批策略')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('运行核心返回了无效的权限预设目录')
    fireEvent.click(screen.getByRole('menuitem', { name: /重试/u }))
    expect(fixture.store.loadPermissionCatalog).toHaveBeenCalledWith(true)
    errorView.unmount()

    fixture = createComposerControlsFixture()
    activeFixture.current = fixture
    const originalHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 })
    try {
      renderWithoutMotion(<PermissionSelector />)
      const trigger = screen.getByRole<HTMLButtonElement>('button', {
        name: '访问模式，当前：工作区内修改',
      })
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        x: 12,
        y: 10,
        width: 160,
        height: 32,
        top: 10,
        right: 172,
        bottom: 42,
        left: 12,
        toJSON: () => ({}),
      })

      fireEvent.click(trigger)
      const menu = await screen.findByRole('menu', { name: '选择访问模式' })
      expect(menu.parentElement).toBe(document.body)
      expect(menu.dataset.anchoredMenu).toBe('true')
      expect(menu.dataset.menuMorph).toBe('settled')
      expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8)
      expect(menu.style.visibility).toBe('visible')
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight })
    }
  })
})

describe('AppAlert 自动关闭倒计时控制', () => {
  it('在鼠标悬停与关闭按钮聚焦期间暂停剩余计时，离开并失焦后按余量关闭', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const onClose = vi.fn()
      renderWithoutMotion(
        <AppAlert tone="error" title="操作未完成" floating dismissAfterMs={1000} onClose={onClose}>
          文件上传失败
        </AppAlert>,
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
      })
      fireEvent.mouseEnter(screen.getByRole('alert'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(onClose).not.toHaveBeenCalled()

      fireEvent.focus(screen.getByRole('button', { name: '关闭提示' }))
      fireEvent.mouseLeave(screen.getByRole('alert'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(onClose).not.toHaveBeenCalled()

      fireEvent.blur(screen.getByRole('button', { name: '关闭提示' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
