/**
 * 模型选择器与输入区工作态控件单元测试（运行在 Vitest jsdom 环境）：
 * 校验单层模型菜单与内嵌星芒推理等级滑块、Tab/Shift+Tab 键盘焦点流转、后台刷新防抖动、
 * 异步目录到达焦点策略、读数条布局定位、运行态/新项目草稿态/Host 重连态与轨迹模式输入区折叠。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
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

import { Composer } from '../src/renderer/src/features/composer/Composer.tsx'
import { ModelSelector } from '../src/renderer/src/features/composer/ComposerControls.tsx'
import { ChatComposer } from '../src/renderer/src/pages/workspace/components/mainpanel/chat-mainpanel/index.tsx'

function ModelSelectorWithNeighbor() {
  return (
    <>
      <button type="button">其他操作</button>
      <ModelSelector />
    </>
  )
}

function CollapsibleChatComposer({ collapsible }: { readonly collapsible: boolean }) {
  const [collapsed, setCollapsed] = useState(false)
  return (
    <ChatComposer
      collapsible={collapsible}
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
    />
  )
}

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

describe('ModelSelector 单层列表与推理等级滑块交互', () => {
  it('直选模型保持菜单展开并联动底部推理滑块，点击外部或 Escape 关闭并归还焦点', async () => {
    const view = renderWithoutMotion(<ModelSelector />)
    const trigger = screen.getByRole('button', { name: /Flash · 高/u })
    fireEvent.click(trigger)

    const menu = screen.getByRole('menu', { name: '选择模型' })
    expect(menu.dataset.menuMorph).toBe('settled')
    expect(within(menu).getByRole('group', { name: '模型提供方' })).toBeTruthy()
    expect(within(menu).getByRole('menuitemradio', { name: 'Flash' }).textContent).toBe('Flash')
    const proRow = within(menu).getByRole('menuitemradio', { name: 'Pro' })
    expect(proRow.textContent).toBe('Pro')

    const slider = within(menu).getByRole('slider', { name: '推理等级' })
    expect(slider.getAttribute('aria-valuetext')).toBe('高')
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(fixture.store.selectSessionModel).toHaveBeenCalledWith(
        { provider: '提供方', model: 'flash', reasoningEffort: 'max' },
        '会话-1',
      )
    })
    expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy()

    fireEvent.click(proRow)
    await waitFor(() => {
      expect(fixture.store.selectSessionModel).toHaveBeenCalledWith(
        { provider: '提供方', model: 'pro', reasoningEffort: 'low' },
        '会话-1',
      )
    })
    expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy()

    fixture.snapshot.sessionModels = {
      ...fixture.snapshot.sessionModels!,
      current: {
        provider: '提供方',
        model: 'pro',
        reasoningEffort: 'low',
      },
    }
    view.rerender(<ModelSelector />)
    const proSlider = screen.getByRole('slider', { name: '推理等级' })
    expect(proSlider.getAttribute('aria-valuetext')).toBe('低')
    fireEvent.keyDown(proSlider, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(fixture.store.selectSessionModel).toHaveBeenCalledWith(
        { provider: '提供方', model: 'pro', reasoningEffort: 'max' },
        '会话-1',
      )
    })

    fireEvent.pointerDown(document.body)
    await waitFor(() => expect(screen.queryByRole('menu', { name: '选择模型' })).toBeNull())

    fixture.snapshot.sessionModels = {
      ...fixture.snapshot.sessionModels!,
      current: {
        provider: '提供方',
        model: 'flash',
        reasoningEffort: 'max',
      },
    }
    view.rerender(<ModelSelector />)
    fireEvent.click(trigger)
    const flashRow = screen.getByRole('menuitemradio', { name: 'Flash' })
    expect(screen.getByRole('slider', { name: '推理等级' }).getAttribute('aria-valuetext')).toBe(
      '最大',
    )
    fireEvent.keyDown(flashRow, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '选择模型' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('Tab/Shift+Tab 在列表与滑块间切换焦点，提交期间用 aria-disabled 防止焦点掉失', () => {
    const view = renderWithoutMotion(<ModelSelector />)
    fireEvent.click(screen.getByRole('button', { name: /Flash · 高/u }))

    const flash = screen.getByRole('menuitemradio', { name: 'Flash' })
    const pro = screen.getByRole<HTMLButtonElement>('menuitemradio', { name: 'Pro' })
    const slider = screen.getByRole('slider', { name: '推理等级' })
    flash.focus()

    fireEvent.keyDown(flash, { key: 'Tab' })
    expect(document.activeElement).toBe(slider)
    fireEvent.keyDown(slider, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(slider)
    expect(fixture.store.selectSessionModel).toHaveBeenCalledWith(
      { provider: '提供方', model: 'flash', reasoningEffort: 'max' },
      '会话-1',
    )

    fireEvent.keyDown(slider, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(flash)

    fixture.store.selectSessionModel.mockClear()
    pro.focus()
    fixture.snapshot.selectingSessionModel = true
    view.rerender(<ModelSelector />)
    expect(pro.getAttribute('aria-disabled')).toBe('true')
    expect(pro.disabled).toBe(false)
    expect(document.activeElement).toBe(pro)
    fireEvent.click(pro)
    expect(fixture.store.selectSessionModel).not.toHaveBeenCalled()
  })

  it('后台刷新不插入加载行且合成默认档不附冗余说明，切换失败时保留原勾选与告警', async () => {
    fixture.snapshot.sessionModels = {
      default: { provider: '提供方', model: 'flash' },
      routableProviders: ['提供方'],
      current: { provider: '提供方', model: 'flash' },
      routable: true,
      groups: [
        {
          id: '提供方',
          name: '模型提供方',
          models: [
            {
              id: 'flash',
              name: 'Flash',
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'xhigh', name: 'Xhigh' },
                ],
              },
            },
          ],
        },
      ],
      failures: [],
    }
    fixture.snapshot.loadingSessionModels = true
    const refreshView = renderWithoutMotion(<ModelSelector />)
    const trigger = screen.getByRole('button', { name: /Flash · 默认/u })
    expect(trigger.getAttribute('aria-busy')).toBe('false')
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: '选择模型' })
    expect(within(menu).queryByText('正在读取模型列表…')).toBeNull()
    expect(within(menu).queryByText('使用提供商的默认推理等级')).toBeNull()
    refreshView.unmount()

    fixture = createComposerControlsFixture()
    activeFixture.current = fixture
    fixture.store.selectSessionModel.mockResolvedValueOnce(false)
    const failView = renderWithoutMotion(<ModelSelector />)
    fireEvent.click(screen.getByRole('button', { name: /Flash · 高/u }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pro' }))
    await waitFor(() => expect(fixture.store.selectSessionModel).toHaveBeenCalled())

    fixture.snapshot.sessionModelsError = '模型切换失败，请重试'
    failView.rerender(<ModelSelector />)
    expect(screen.getByRole('alert').textContent).toBe('模型切换失败，请重试')
    expect(screen.getByRole('menuitemradio', { name: 'Flash' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    expect(screen.getByRole('menuitemradio', { name: 'Pro' })).toHaveProperty('disabled', false)
  })

  it.each([
    { retry: false, moveOutside: false },
    { retry: true, moveOutside: false },
    { retry: false, moveOutside: true },
  ])(
    '异步目录到达时依据焦点去向决定是否移入选项（重试 $retry，移出 $moveOutside）',
    async ({ retry, moveOutside }) => {
      const cachedDirectory = fixture.snapshot.sessionModels
      fixture.snapshot.sessionModels = null
      fixture.snapshot.loadingSessionModels = !retry
      fixture.snapshot.sessionModelsError = retry ? '读取模型失败' : null

      const view = renderWithoutMotion(<ModelSelectorWithNeighbor />)
      const trigger = screen.getByRole('button', { name: /^模型：/u })
      trigger.focus()
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu', { name: '选择模型' })

      if (retry) {
        const retryBtn = within(menu).getByRole('menuitem', { name: '重试' })
        await waitFor(() => expect(document.activeElement).toBe(retryBtn))
        fireEvent.click(retryBtn)
        expect(fixture.store.loadSessionModels).toHaveBeenCalledWith(true, '会话-1')
        fixture.snapshot.loadingSessionModels = true
        fixture.snapshot.sessionModelsError = null
        view.rerender(<ModelSelectorWithNeighbor />)
      }

      await waitFor(() => expect(document.activeElement).toBe(menu))
      const outsideBtn = screen.getByRole('button', { name: '其他操作' })
      if (moveOutside) outsideBtn.focus()

      fixture.snapshot.sessionModels = cachedDirectory
      fixture.snapshot.loadingSessionModels = false
      view.rerender(<ModelSelectorWithNeighbor />)

      const flashOption = within(menu).getByRole('menuitemradio', { name: 'Flash' })
      expect(document.activeElement).toBe(moveOutside ? outsideBtn : flashOption)
      if (!moveOutside) {
        fireEvent.keyDown(flashOption, { key: 'ArrowDown' })
        expect(document.activeElement).toBe(
          within(menu).getByRole('menuitemradio', { name: 'Pro' }),
        )
      }
    },
  )
})

describe('Composer 读数条位置、运行态、新建项目与重连态', () => {
  it('读数条作为输入卡片外侧兄弟节点挂在 dock 内，并响应 showReadings 与品牌图标/图片附件', () => {
    const view = renderWithoutMotion(<Composer />)
    const card = document.querySelector('.composer-card')
    const footer = card?.querySelector('footer')
    expect(card).not.toBeNull()
    expect(footer).not.toBeNull()
    expect(footer?.querySelector('[data-composer-readings="true"]')).toBeNull()
    expect(
      document.querySelector('.composer-card + [data-composer-readings="true"]'),
    ).not.toBeNull()
    expect(document.querySelectorAll('.composer-card')).toHaveLength(1)

    const modelBtn = screen.getByRole('button', { name: /模型：Flash/u })
    expect(modelBtn.querySelector('[data-brand]')).not.toBeNull()
    expect(modelBtn.querySelectorAll('span').length).toBeGreaterThan(1)

    fireEvent.click(screen.getByRole('button', { name: '添加内容或命令' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '附加图片' }))
    expect(fixture.store.chooseSessionAttachments).toHaveBeenCalledWith('会话-1')

    view.rerender(<Composer showReadings={false} />)
    expect(document.querySelector('[data-composer-readings="true"]')).toBeNull()
    view.rerender(<Composer showReadings />)
    expect(document.querySelector('[data-composer-readings="true"]')).not.toBeNull()
  })

  it('等待和回复期间切换停止按钮且保持模型/权限可操作，Host 重连期间统一禁用控件', () => {
    fixture.snapshot.awaitingResponseSessionIds = ['会话-1']
    const view = renderWithoutMotion(<Composer />)
    expect(screen.queryByText('等待 DSH')).toBeNull()
    expect(screen.getByRole('button', { name: '停止运行' })).toBeTruthy()
    expect(document.querySelector('.stop-button')).not.toBeNull()
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
    expect(screen.getByRole('button', { name: /Flash · 高/u })).toHaveProperty('disabled', false)
    expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })).toHaveProperty(
      'disabled',
      false,
    )

    fixture.snapshot.awaitingResponseSessionIds = []
    fixture.session.running = true
    view.rerender(<Composer />)
    expect(screen.queryByText('DSH 正在回复')).toBeNull()
    expect(screen.getByRole('button', { name: '停止运行' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加入队列' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Flash · 高/u }))
    expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pro' }))
    expect(fixture.store.selectSessionModel).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    expect(screen.getByRole('menu', { name: '选择访问模式' })).toBeTruthy()

    fixture.session.running = false
    view.rerender(<Composer />)
    expect(screen.queryByRole('button', { name: '停止运行' })).toBeNull()
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy()
    expect(document.querySelector('.stop-button')).toBeNull()

    fixture.snapshot.hostStatus = { kind: 'connecting', message: '正在重新连接' }
    view.rerender(<Composer />)
    expect(screen.getByRole<HTMLTextAreaElement>('combobox')).toHaveProperty('disabled', true)
    expect(screen.getByPlaceholderText('正在恢复运行核心…')).toBeTruthy()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '添加内容或命令' }),
    ).toHaveProperty('disabled', true)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '访问模式，当前：工作区内修改' }),
    ).toHaveProperty('disabled', true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Flash · 高/u })).toHaveProperty(
      'disabled',
      true,
    )

    fixture.snapshot.hostStatus = { kind: 'ready', ownership: 'external', identity: {} }
    view.rerender(<Composer />)
    expect(screen.getByRole<HTMLTextAreaElement>('combobox')).toHaveProperty('disabled', false)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '添加内容或命令' }),
    ).toHaveProperty('disabled', false)
  })

  it('无真实会话的新项目草稿态支持点选模型实体化会话并提交首条消息，轨迹模式支持收起且保待响应交互', async () => {
    fixture.store.selectedSession.mockReturnValue(undefined)
    fixture.snapshot.selectedSessionId = null
    fixture.snapshot.newSessionProjectId = 'project:新项目'
    fixture.snapshot.sessionModels = null

    const draftView = renderWithoutMotion(<Composer />)
    const input = screen.getByPlaceholderText<HTMLTextAreaElement>('输入第一条消息以创建会话…')
    expect(input.disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '添加内容或命令' }).disabled).toBe(
      true,
    )
    const modelTrigger = screen.getByRole<HTMLButtonElement>('button', { name: '模型：选择模型' })
    expect(modelTrigger.disabled).toBe(false)

    fixture.store.ensureComposerSession.mockResolvedValueOnce(null)
    fixture.snapshot.error = '创建新会话失败'
    fireEvent.click(modelTrigger)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '创建新会话失败重试')

    fixture.snapshot.error = null
    fixture.store.ensureComposerSession.mockResolvedValueOnce('新会话-1')
    fireEvent.click(screen.getByRole('menuitem', { name: '重试' }))
    await waitFor(() => {
      expect(fixture.store.ensureComposerSession).toHaveBeenCalledTimes(2)
      expect(fixture.store.loadSessionModels).toHaveBeenCalledWith(false, '新会话-1')
    })
    expect(screen.getByRole('menu', { name: '选择模型' })).toBeTruthy()

    fireEvent.change(input, { target: { value: '第一条消息' } })
    expect(fixture.store.setNewSessionDraft).toHaveBeenCalledWith('第一条消息')

    fixture.snapshot.newSessionDraft = '第一条消息'
    draftView.rerender(<Composer />)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(fixture.store.submitComposerInput).toHaveBeenCalledWith(
        '第一条消息',
        'queue',
        undefined,
        undefined,
      )
    })
    expect(fixture.store.clearSessionDraft).not.toHaveBeenCalled()
    draftView.unmount()

    fixture = createComposerControlsFixture()
    activeFixture.current = fixture
    const traceView = renderWithoutMotion(<CollapsibleChatComposer collapsible={false} />)
    expect(screen.queryByRole('button', { name: '收起输入框' })).toBeNull()

    traceView.rerender(<CollapsibleChatComposer collapsible />)
    const collapseBtn = screen.getByRole('button', { name: '收起输入框' })
    expect(collapseBtn.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(collapseBtn)

    const expandBtn = screen.getByRole('button', { name: '展开输入框' })
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.composer-card')).toBeNull()
    expect(document.querySelector('.composer-dock')?.getAttribute('data-composer-collapsed')).toBe(
      'true',
    )

    fixture.snapshot.pendingInteractions = [
      {
        kind: 'approval',
        key: 'approval:trace-1',
        approvalId: '审批-轨迹',
        toolName: 'Bash',
        reason: '需要确认命令',
      },
    ]
    traceView.rerender(<CollapsibleChatComposer collapsible />)
    expect(screen.getByText('需要确认命令')).toBeTruthy()

    fixture.snapshot.pendingInteractions = []
    traceView.rerender(<CollapsibleChatComposer collapsible />)
    fireEvent.click(screen.getByRole('button', { name: '展开输入框' }))
    expect(document.querySelector('.composer-card')).not.toBeNull()
    expect(screen.getByRole('button', { name: '收起输入框' })).toBeTruthy()
  })
})
