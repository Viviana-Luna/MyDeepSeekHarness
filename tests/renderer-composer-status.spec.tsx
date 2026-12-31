/**
 * 会话读数组与右栏统计投影单元测试（运行在 Vitest jsdom 环境）：
 * 校验 Token 计费桶解析与校验、缓存命中率、上下文超窗与原生压缩等待态、解码速度/耗时统计、
 * 待办清单折叠交互、悬浮读数面板锚定与焦点归还，以及 ChatRightPanel 同源投影呈现。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  formatHubDuration,
  formatHubExactTokens,
  formatHubSpeed,
  formatHubTokens,
  hubCacheHitPercent,
  hubHasUsage,
  hubTodoProgress,
  hubTotalTokens,
  parseHubContext,
  parseHubContextBreakdown,
  parseHubStats,
  parseHubTokenUsage,
  parseHubTodos,
} from '../src/renderer/src/domain/session-hub.ts'
import { ComposerStatus } from '../src/renderer/src/features/composer/ComposerStatus.tsx'
import { ComposerTodos } from '../src/renderer/src/features/composer/ComposerTodos.tsx'
import {
  ChatRightPanel,
  readChatContext,
} from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/index.tsx'

const mockModelRef = vi.hoisted(() => ({ provider: 'deepseek-official' }))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    hostStatus: { kind: 'ready' },
    selectedSessionId: '会话-1',
    pluginRevision: 0,
    sessionModels: { current: mockModelRef },
  }),
  useWorkspaceStore: () => ({
    selectedSession: () => ({ sessionId: '会话-1', blank: false, agentPreset: 'standard' }),
    callHost: async () => ({ presets: [], authorable: false, hasDocument: false }),
    selectAgentPreset: async () => true,
  }),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({ openFileFromConversation: async () => undefined }),
}))

vi.mock('../src/renderer/src/features/source-control/SourceControlProvider.tsx', () => ({
  useSourceControl: () => ({ gitSummary: null }),
}))

const SAMPLE_USAGE = {
  uncachedInput: 1_200,
  cacheRead: 40_000,
  cacheWrite: 800,
  output: 9_000,
}

const SAMPLE_STATS = {
  turns: 3,
  steps: 7,
  llmMs: 18_000,
  toolMs: 4_000,
  ttftSteps: 3,
  ttftMs: 1_800,
  speed: { tokensPerSecond: 42.5, outputTokens: 9_000, decodeMs: 211_765 },
}

function mountComposerStatus(patch: Partial<Parameters<typeof ComposerStatus>[0]> = {}) {
  return render(
    <ComposerStatus
      usage={SAMPLE_USAGE}
      context={{ projectedTokens: 42_000, window: 128_000, percent: 33 }}
      breakdown={{ systemTokens: 3_700, toolsTokens: 3_900, messageTokens: 101_000 }}
      stats={SAMPLE_STATS}
      running={false}
      onRestoreFocus={() => undefined}
      {...patch}
    />,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  mockModelRef.provider = 'deepseek-official'
})

describe('session-hub 投影解析与读数格式化', () => {
  it('正确解析四个互不重叠的 Token 计费桶，缺桶或非法数值整份判空', () => {
    expect(
      parseHubTokenUsage({
        uncachedInputTokens: 1_200,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 800,
        outputTokens: 9_000,
      }),
    ).toEqual(SAMPLE_USAGE)

    const invalidInputs = [
      { uncachedInputTokens: 1, outputTokens: 2 },
      { inputTokens: 1, outputTokens: 2 },
      null,
      { uncachedInputTokens: -1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      { uncachedInputTokens: 1.5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1e16 },
    ]
    for (const bad of invalidInputs) {
      expect(parseHubTokenUsage(bad)).toBeNull()
    }
  })

  it('合计统计输入三桶与输出，缓存命中率仅基于提示词侧三桶求值', () => {
    expect(hubTotalTokens(SAMPLE_USAGE)).toBe(51_000)
    expect(hubHasUsage(SAMPLE_USAGE)).toBe(true)
    expect(hubHasUsage({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(false)

    expect(hubCacheHitPercent(SAMPLE_USAGE)).toBe(95)
    expect(
      hubCacheHitPercent({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 10 }),
    ).toBeNull()
    expect(
      hubCacheHitPercent({ uncachedInput: 10, cacheRead: 90, cacheWrite: 10, output: 0 }),
    ).toBe(82)
    expect(hubCacheHitPercent({ uncachedInput: 0, cacheRead: 90, cacheWrite: 0, output: 0 })).toBe(
      100,
    )
  })

  it('上下文占用在缺侧读数时省略百分比，超窗数值不封顶且原生压缩等待期隐藏旧值', () => {
    expect(parseHubContext({ projectedTokens: 42_000, contextWindow: 128_000 })).toEqual({
      projectedTokens: 42_000,
      window: 128_000,
      percent: 33,
    })
    expect(parseHubContext({ contextWindow: 128_000 }).percent).toBeNull()
    expect(parseHubContext({ projectedTokens: 42_000 }).percent).toBeNull()
    expect(parseHubContext({ projectedTokens: 200, contextWindow: 100 }).percent).toBe(200)
    expect(parseHubContext({ contextWindow: 0 })).toEqual({
      projectedTokens: null,
      window: null,
      percent: null,
    })

    const overWindow = parseHubContext({ projectedTokens: 395_000, contextWindow: 272_000 })
    expect(overWindow.percent).toBe(145)
    const overView = mountComposerStatus({ context: overWindow, breakdown: null })
    fireEvent.click(screen.getByRole('button', { name: '上下文占用 145%' }))
    expect(screen.getByText('超过标称窗口')).toBeTruthy()
    expect(screen.getByRole('dialog').querySelector('i')?.style.width).toBe('100%')
    overView.unmount()

    const awaiting = parseHubContext({
      projectedTokens: 395_000,
      contextWindow: 272_000,
      awaitingUsage: true,
      nativeCompaction: true,
    })
    expect(awaiting.projectedTokens).toBeNull()
    mountComposerStatus({ context: awaiting })
    fireEvent.click(screen.getByRole('button', { name: '请求占用等待更新' }))
    expect(screen.getByText('请求占用：等待更新')).toBeTruthy()
    expect(screen.getByText('本地保留历史与配置（估算，非请求占用）')).toBeTruthy()
    expect(screen.queryByText(/395K/u)).toBeNull()
  })

  it('耗时统计严格校验必需字段，且仅在解码时长与输出量同时为正时计算速度', () => {
    const parsed = parseHubStats({
      turns: 3,
      steps: 7,
      llmMs: 18_000.4,
      toolMs: 4_000,
      ttftMs: 1_800,
      ttftSteps: 3,
      decodeMs: 2_000,
      decodeTokens: 100,
    })
    expect(parsed?.llmMs).toBe(18_000)
    expect(parsed?.speed).toEqual({ tokensPerSecond: 50, outputTokens: 100, decodeMs: 2_000 })

    const baseStats = { turns: 1, steps: 1, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0 }
    expect(parseHubStats({ ...baseStats, decodeMs: 2_000, decodeTokens: 0 })?.speed).toBeNull()
    expect(parseHubStats({ ...baseStats, decodeMs: 0, decodeTokens: 0 })?.speed).toBeNull()
    expect(parseHubStats({ turns: 1, steps: 2 })).toBeNull()
    expect(parseHubStats('stats')).toBeNull()
  })

  it('待办清单保留有效三态条目，格式化函数输出规范单位与进度文案', () => {
    expect(
      parseHubTodos([
        { content: '写测试', status: 'in_progress' },
        { content: '旧字段', text: '不能读' },
        { content: '状态未知', status: 'blocked' },
        { content: '', status: 'pending' },
        { content: '收尾', status: 'completed' },
      ]),
    ).toEqual([
      { content: '写测试', status: 'in_progress' },
      { content: '收尾', status: 'completed' },
    ])
    expect(parseHubTodos(null)).toEqual([])

    expect(formatHubTokens(517)).toBe('517')
    expect(formatHubTokens(12_200)).toBe('12.2K')
    expect(formatHubTokens(1_240_000)).toBe('1.2M')
    expect(formatHubExactTokens(51_000)).toContain('51')
    expect(formatHubSpeed(null)).toBe('—')
    expect(formatHubSpeed(9.64)).toBe('9.6 tok/s')
    expect(formatHubSpeed(42.4)).toBe('42 tok/s')
    expect(formatHubDuration(45_200)).toBe('45.2s')
    expect(formatHubDuration(162_000)).toBe('2m42s')
    expect(
      hubTodoProgress([
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'in_progress' },
        { content: 'c', status: 'pending' },
      ]),
    ).toBe('已完成 1 · 进行中 1 · 待处理 1')
  })
})

describe('ComposerStatus、ComposerTodos 与 ChatRightPanel 交互呈现', () => {
  it('ChatGPT 订阅会话隐藏额度入口，同时保留 Token 用量、上下文占用与输出速度按钮', () => {
    mockModelRef.provider = 'chatgpt-subscription'
    mountComposerStatus()

    expect(screen.queryByRole('button', { name: /ChatGPT 订阅额度/u })).toBeNull()
    expect(screen.queryByText('额度 —')).toBeNull()
    expect(screen.queryByRole('link', { name: '在 ChatGPT 查看额度' })).toBeNull()
    expect(screen.getByRole('button', { name: '上下文占用 33%' }).textContent).toContain('33%')
    expect(screen.getByRole('button', { name: '输出速度 43 tok/s' }).textContent).toContain(
      '43 tok/s',
    )
    expect(screen.getByRole('button', { name: /Token 用量/u }).textContent).toContain('51K tok')
  })

  it('用量、上下文构成与耗时三个弹窗各自展示独立口径，互不混用指标', () => {
    mountComposerStatus()

    fireEvent.click(screen.getByRole('button', { name: /Token 用量/u }))
    const usageDialog = screen.getByRole('dialog', { name: 'Token 用量' })
    expect(usageDialog.dataset.menuMorph).toBe('settled')
    expect(usageDialog.textContent).toContain('缓存读取')
    expect(usageDialog.textContent).toContain('缓存写入')
    expect(usageDialog.textContent).toContain('缓存命中')
    expect(usageDialog.textContent).not.toContain('上下文已用')

    fireEvent.click(screen.getByRole('button', { name: '上下文占用 33%' }))
    const contextDialog = screen.getByRole('dialog', { name: '上下文占用' })
    expect(contextDialog.textContent).toContain('上下文已用 33%')
    expect(contextDialog.textContent).toContain('~42K / 128K')
    expect(contextDialog.textContent).toContain('系统提示词~3.7K')
    expect(contextDialog.textContent).toContain('工具定义~3.9K')
    expect(contextDialog.textContent).toContain('对话消息~101K')
    expect(contextDialog.textContent).not.toContain('缓存读取')
    expect(
      parseHubContextBreakdown({ systemTokens: 1, toolsTokens: -1, messageTokens: 2 }),
    ).toBeNull()
    expect(parseHubContextBreakdown({ systemTokens: 1, messageTokens: 2 })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '输出速度 43 tok/s' }))
    const statsDialog = screen.getByRole('dialog', { name: '会话统计' })
    expect(statsDialog.textContent).toContain('43 tok/s')
    expect(statsDialog.textContent).toContain('18s')
    expect(statsDialog.textContent).toContain('4s')
    expect(statsDialog.textContent).toContain('0.6s')
  })

  it('ComposerTodos 支持展开、状态刷新与空列表时完全卸载区域', () => {
    const view = render(
      <ComposerTodos
        todos={[
          { content: '接入投影', status: 'in_progress' },
          { content: '补测试', status: 'pending' },
        ]}
      />,
    )

    const toggleBtn = screen.getByRole('button', { name: /本轮待办/u, expanded: false })
    expect(screen.queryByRole('list')).toBeNull()

    fireEvent.click(toggleBtn)
    expect(screen.getByRole('list', { name: '任务清单' }).textContent).toContain('进行中：接入投影')

    view.rerender(<ComposerTodos todos={[{ content: '接入投影', status: 'completed' }]} />)
    expect(screen.getByRole('list').textContent).toContain('已完成：接入投影')
    expect(toggleBtn.textContent).toContain('已完成 1')

    view.rerender(<ComposerTodos todos={[]} />)
    expect(screen.queryByRole('region', { name: '本轮待办' })).toBeNull()
  })

  it('读数弹窗随按钮切换与窗口缩放更新定位，并在 Escape/重击/点外关闭并归还焦点', () => {
    let horizontalShift = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute('role') === 'dialog') {
        return new DOMRect(0, 0, 320, 200)
      }
      const isTokenTrigger = this.getAttribute('aria-label')?.startsWith('Token 用量')
      const baseLeft = isTokenTrigger ? 650 : 400
      return new DOMRect(baseLeft + horizontalShift, 500, 70, 24)
    })

    const textbox = render(<textarea aria-label="验收输入框" />).getByRole('textbox')
    textbox.focus()
    mountComposerStatus({ onRestoreFocus: () => textbox.focus() })

    const contextBtn = screen.getByRole('button', { name: '上下文占用 33%' })
    const tokenBtn = screen.getByRole('button', { name: /Token 用量/u })

    fireEvent.click(contextBtn)
    expect(screen.getByRole('dialog', { name: '上下文占用' }).style.left).toBe('150px')

    fireEvent.click(tokenBtn)
    const tokenDialog = screen.getByRole('dialog', { name: 'Token 用量' })
    expect(tokenDialog.style.position).toBe('fixed')
    expect(tokenDialog.style.left).toBe('400px')
    expect(contextBtn.getAttribute('aria-expanded')).toBe('false')
    expect(tokenBtn.getAttribute('aria-expanded')).toBe('true')

    horizontalShift = 25
    fireEvent.resize(window)
    expect(tokenDialog.style.left).toBe('425px')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Token 用量' })).toBeNull()
    expect(document.activeElement).toBe(textbox)

    fireEvent.click(tokenBtn)
    fireEvent.click(tokenBtn)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(tokenBtn)
    fireEvent.pointerDown(textbox)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('在缺失全部读数、运行中无统计、仅单读数以及无速度耗时统计等边界态正确显隐', () => {
    const runningView = mountComposerStatus({
      usage: null,
      stats: null,
      context: { projectedTokens: null, window: null, percent: null },
      running: true,
    })
    expect(screen.queryByRole('button', { name: /Token 用量/u })).toBeNull()
    expect(screen.queryByRole('button', { name: /本轮待办/u })).toBeNull()
    expect(screen.getByText('统计中…')).toBeTruthy()
    expect(screen.getByRole('button', { name: '上下文占用未知' })).toBeTruthy()
    runningView.unmount()

    mockModelRef.provider = 'chatgpt-subscription'
    const blankView = mountComposerStatus({
      usage: null,
      stats: null,
      context: { projectedTokens: null, window: null, percent: null },
      breakdown: null,
      running: false,
    })
    expect(document.querySelector('[data-composer-readings="true"]')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    blankView.unmount()

    const partialView = mountComposerStatus({
      usage: null,
      stats: null,
      breakdown: null,
      running: false,
    })
    expect(document.querySelector('[data-composer-readings="true"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: '上下文占用 33%' })).toBeTruthy()
    partialView.unmount()

    mountComposerStatus({
      stats: { turns: 1, steps: 1, llmMs: 900, toolMs: 0, ttftSteps: 0, ttftMs: 0, speed: null },
      running: false,
    })
    expect(screen.getByRole('button', { name: '耗时统计' }).textContent).toContain('耗时统计')
  })

  it('ChatRightPanel 复用同源投影：按需显示缓存写入并在空投影时保留占位符', () => {
    const projectedValues = {
      tokenUsage: {
        uncachedInputTokens: 1_200,
        cacheReadTokens: 40_000,
        cacheWriteTokens: 800,
        outputTokens: 9_000,
      },
      contextPressure: { projectedTokens: 42_000, contextWindow: 128_000 },
      sessionStats: {
        turns: 3,
        steps: 7,
        llmMs: 18_000,
        toolMs: 4_000,
        ttftSteps: 3,
        ttftMs: 1_800,
        decodeMs: 200_000,
        decodeTokens: 9_000,
      },
      todos: [
        { content: '读取需求', status: 'completed' },
        { content: '接入投影', status: 'in_progress' },
        { content: '验证界面', status: 'pending' },
      ],
    }

    const view = render(
      <ChatRightPanel
        values={projectedValues}
        context={readChatContext(projectedValues)}
        projectScopeKey="项目"
      />,
    )
    expect(screen.queryByText('当前任务')).toBeNull()
    expect(screen.queryByRole('heading', { name: '会话信息' })).toBeNull()
    expect(screen.queryByRole('region', { name: '本轮待办' })).toBeNull()
    expect(screen.getByRole('button', { name: /耗时与速度/u }).textContent).toContain('45 tok/s')

    fireEvent.click(screen.getByRole('button', { name: /Token 用量/u }))
    expect(view.container.textContent).toContain('缓存读取')
    expect(view.container.textContent).toContain('缓存写入')
    expect(view.container.textContent).toContain('缓存命中')

    view.rerender(
      <ChatRightPanel
        values={{
          ...projectedValues,
          tokenUsage: { ...projectedValues.tokenUsage, cacheWriteTokens: 0 },
        }}
        context={readChatContext(projectedValues)}
        projectScopeKey="项目"
      />,
    )
    expect(screen.queryByText('缓存写入')).toBeNull()
    view.unmount()

    const emptyView = render(
      <ChatRightPanel values={{}} context={readChatContext({})} projectScopeKey="项目" />,
    )
    expect(document.querySelector('[data-context-percent="true"]')?.textContent).toBe('—')
    fireEvent.click(screen.getByRole('button', { name: /Token 用量/u }))
    expect(emptyView.container.querySelector('dl')?.textContent).toContain('—')
    expect(document.querySelector('.todo-card')).toBeNull()
  })
})
