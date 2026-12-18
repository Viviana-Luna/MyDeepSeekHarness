// @vitest-environment jsdom

/**
 * 验证统一语义工具卡片、结构化 Diff 渲染、ACP 轮次过程折叠与探索聚合、
 * Markdown 块级拆分、动态虚拟列表、工作台状态切片及原生投影引用稳定化。
 */
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAcpDisplayEntries } from '../src/renderer/src/features/acp/acp-turn-grouping.ts'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import type { AcpTimelineItem } from '../src/renderer/src/features/acp/acp-types.ts'
import { splitMarkdownBlocks } from '../src/renderer/src/features/conversation/markdown-blocks.ts'
import { ConversationFrame } from '../src/renderer/src/features/conversation/ConversationFrame.tsx'
import { ToolCardBody } from '../src/renderer/src/features/conversation/tool-card/ToolCardBody.tsx'
import {
  buildAcpToolViewModel,
  buildNativeToolViewModel,
} from '../src/renderer/src/features/conversation/tool-card/tool-view-model.ts'
import { useStableConversationProjection } from '../src/renderer/src/features/conversation/useStableConversationProjection.ts'
import {
  shallowEqual,
  useWorkspaceSelector,
} from '../src/renderer/src/hooks/useWorkspaceSelector.ts'
import type { ConversationProjectionItem } from '../src/shared/session-projection.ts'
import type { WorkspaceSnapshot } from '../src/renderer/src/models/workspace/store.ts'

const storeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let snapshot = {
    activeView: 'conversation',
    conversationWidth: 800,
    liveEvents: [] as unknown[],
  } as unknown as WorkspaceSnapshot
  return {
    listeners,
    getSnapshot: () => snapshot,
    setSnapshot(next: Partial<WorkspaceSnapshot>) {
      snapshot = { ...snapshot, ...next } as WorkspaceSnapshot
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => ({
    subscribe: storeHarness.subscribe,
    getSnapshot: storeHarness.getSnapshot,
    sessionSnapshot: storeHarness.getSnapshot,
  }),
  useWorkspaceSnapshot: () => storeHarness.getSnapshot(),
}))

afterEach(() => {
  cleanup()
})

describe('统一语义工具卡片与结构化 Diff', () => {
  it('规范化 ACP 编辑工具路径、隐藏空输出噪声并支持一键切换原始 JSON 视图', () => {
    const onOpenFile = vi.fn()
    const toolItem: Extract<AcpTimelineItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tool-edit-1',
      toolCallId: 'tc-1',
      title: 'File /E:/Projects/MyDeepSeekHarness/src/demo.ts',
      toolKind: 'edit',
      status: 'completed',
      inputPreview: JSON.stringify({
        Path: 'E:\\Projects\\MyDeepSeekHarness\\src\\demo.ts',
        Target: 'const a = 1\nconst b = 2',
        Replacement: 'const a = 1\nconst b = 3\nconst c = 4',
      }),
      outputText: '{}',
      diffs: [
        {
          path: '/E:/Projects/MyDeepSeekHarness/src/demo.ts',
          oldText: 'const a = 1\nconst b = 2',
          newText: 'const a = 1\nconst b = 3\nconst c = 4',
          patch: [
            '@@ -10,2 +10,3 @@',
            ' const a = 1',
            '-const b = 2',
            '+const b = 3',
            '+const c = 4',
          ].join('\n'),
          additions: 2,
          deletions: 1,
        },
      ],
      updatedAt: 1_000,
    }

    const model = buildAcpToolViewModel(toolItem, 'E:\\Projects\\MyDeepSeekHarness')
    expect(model.category).toBe('edit')
    expect(model.summary).toBe('src/demo.ts（1 处变更）')
    expect(model.targetRelativePath).toBe('src/demo.ts')
    expect(model.outputText).toBeNull()
    expect(model.badges.map(badge => badge.text)).toEqual(['+2', '-1'])

    const { container } = render(<ToolCardBody model={model} onOpenFile={onOpenFile} />)
    expect(container.textContent).toContain('const b = 3')
    expect(screen.getByText('const c = 4')).toBeTruthy()
    expect(screen.queryByText('{}')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /src\/demo\.ts/u }))
    expect(onOpenFile).toHaveBeenCalledWith('src/demo.ts', 11)

    fireEvent.click(screen.getByRole('button', { name: '原始 JSON' }))
    expect(screen.getByText('输入')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '返回可读视图' }))
    expect(screen.getByText('const c = 4')).toBeTruthy()
  })

  it('终端工具提取命令与退出码，通用工具还原转义换行而非原始单行 JSON', () => {
    const terminalModel = buildNativeToolViewModel(
      {
        type: 'tool',
        seq: 1,
        latestSeq: 2,
        time: 100,
        endTime: 200,
        turn: 1,
        callId: 'call-term',
        name: 'run_command',
        summary: 'pnpm test',
        argumentsText: JSON.stringify({ CommandLine: 'pnpm run typecheck' }),
        resultText: 'Command exited with code 1\nType error found',
        status: 'error',
        isError: true,
      },
      'E:\\Projects\\MyDeepSeekHarness',
    )
    expect(terminalModel.category).toBe('terminal')
    expect(terminalModel.command).toBe('pnpm run typecheck')
    expect(terminalModel.badges.some(badge => badge.text === 'exit 1')).toBe(true)

    const genericModel = buildNativeToolViewModel({
      type: 'tool',
      seq: 3,
      latestSeq: 4,
      time: 300,
      endTime: 400,
      turn: 1,
      callId: 'call-generic',
      name: 'custom_tool',
      summary: '自定义调用',
      argumentsText: JSON.stringify({ script: 'line1\nline2', count: 2 }),
      resultText: '{}',
      status: 'settled',
      isError: false,
    })
    expect(genericModel.outputText).toBeNull()
    expect(genericModel.fields.find(field => field.key === 'script')?.multiline).toBe(true)
    expect(genericModel.fields.find(field => field.key === 'script')?.value).toBe('line1\nline2')
  })

  it('带纯 search 参数的搜索工具不误判为删除 Diff，且优先尊重显式 toolKind 与折叠按需解析', () => {
    const searchModel = buildNativeToolViewModel({
      type: 'tool',
      seq: 5,
      latestSeq: 6,
      time: 500,
      endTime: 600,
      turn: 1,
      callId: 'call-search',
      name: 'grep_search',
      summary: '搜索关键字',
      argumentsText: JSON.stringify({ path: 'src/app.ts', search: 'foo' }),
      resultText: 'src/app.ts:1:foo',
      status: 'settled',
      isError: false,
    })
    expect(searchModel.category).toBe('search')
    expect(searchModel.diffs).toHaveLength(0)

    const acpReadModel = buildAcpToolViewModel(
      {
        kind: 'tool',
        id: 'tool-read-bash-file',
        toolCallId: 'tc-read-bash',
        title: 'src/bash-helper.ts',
        toolKind: 'read',
        status: 'completed',
        inputPreview: JSON.stringify({ path: 'src/bash-helper.ts', limit: 20 }),
        outputText: 'line 1',
        diffs: [],
        updatedAt: 700,
      },
      undefined,
      { includeDetails: false },
    )
    expect(acpReadModel.category).toBe('read')
    expect(acpReadModel.fields).toHaveLength(0)
  })
})

describe('ACP 轮次折叠、探索聚合与动态虚拟列表', () => {
  it('将已完成轮次的中间过程折叠，并把连续只读探索聚合为单条摘要', () => {
    const items: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '排查一下卡顿', createdAt: 1 },
      { kind: 'thought', id: 'th1', text: '先查看相关文件', streaming: false, createdAt: 2 },
      {
        kind: 'tool',
        id: 't1',
        toolCallId: 'c1',
        title: 'src/a.ts',
        toolKind: 'read',
        status: 'completed',
        inputPreview: null,
        outputText: null,
        diffs: [],
        updatedAt: 3,
      },
      {
        kind: 'tool',
        id: 't2',
        toolCallId: 'c2',
        title: 'src/b.ts',
        toolKind: 'read',
        status: 'completed',
        inputPreview: null,
        outputText: null,
        diffs: [],
        updatedAt: 4,
      },
      { kind: 'assistant', id: 'a1', text: '已经定位完成。', streaming: false, createdAt: 5 },
    ]
    const entries = buildAcpDisplayEntries(items, false)
    expect(entries.map(entry => entry.kind)).toEqual(['item', 'turn-process', 'item'])
    const turnEntry = entries[1]
    expect(turnEntry?.kind).toBe('turn-process')
    if (turnEntry?.kind === 'turn-process') {
      expect(turnEntry.label).toContain('2 次工具调用')
      expect(turnEntry.entries.some(child => child.kind === 'explore-group')).toBe(true)
    }

    render(
      <AcpMessageList items={items} projectCwd="E:\\Projects\\MyDeepSeekHarness" running={false} />,
    )
    expect(screen.getByText('已经定位完成。')).toBeTruthy()
    expect(screen.queryByText('src/a.ts')).toBeNull()

    const processBtn = screen.getByRole('button', { name: /2 次工具调用/u })
    fireEvent.click(processBtn)
    const exploreBtn = screen.getByRole('button', { name: /读取 2 个文件/u })
    fireEvent.click(exploreBtn)
    expect(screen.getByText('src/a.ts')).toBeTruthy()
  })

  it('超长会话启用动态虚拟列表，只挂载视口附近的有限 DOM 节点', () => {
    const items: AcpTimelineItem[] = Array.from({ length: 120 }, (_, index) =>
      index % 2 === 0
        ? {
            kind: 'user' as const,
            id: `msg-${String(index)}`,
            text: `第 ${String(index + 1)} 条消息正文内容`,
            createdAt: index + 1,
          }
        : {
            kind: 'assistant' as const,
            id: `msg-${String(index)}`,
            text: `第 ${String(index + 1)} 条消息正文内容`,
            streaming: false,
            createdAt: index + 1,
          },
    )

    const { container } = render(
      <AcpMessageList
        sessionKey="long-session"
        items={items}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
        viewportHeightOverride={600}
      />,
    )
    const log = container.querySelector('[role="log"]')
    expect(log?.getAttribute('data-virtualized')).toBe('true')
    const renderedRows = container.querySelectorAll('ol > li')
    expect(renderedRows.length).toBeGreaterThan(0)
    expect(renderedRows.length).toBeLessThan(60)
  })

  it('长会话挂载切换至虚拟列表且 paddingTop 增大时，吸底态同步重定位到底部不落入空白区', () => {
    const items: AcpTimelineItem[] = Array.from({ length: 120 }, (_, index) =>
      index % 2 === 0
        ? {
            kind: 'user' as const,
            id: `v-msg-${String(index)}`,
            text: `第 ${String(index + 1)} 条长会话消息`,
            createdAt: index + 1,
          }
        : {
            kind: 'assistant' as const,
            id: `v-msg-${String(index)}`,
            text: `第 ${String(index + 1)} 条助手答复`,
            streaming: false,
            createdAt: index + 1,
          },
    )

    // 模拟真实 Chromium：首次测量出 clientHeight 后启用虚拟化，paddingTop 令 scrollHeight 显著大于未虚拟化高度。
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('role') === 'log' ? 600 : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.getAttribute('role') !== 'log') return 0
        const ol = this.querySelector('ol')
        const padTop = ol ? Number.parseFloat(ol.style.paddingTop || '0') : 0
        const rowCount = ol ? ol.children.length : 0
        return padTop + rowCount * 60
      },
    })

    try {
      const { container } = render(
        <AcpMessageList
          sessionKey="long-pin-session"
          items={items}
          projectCwd="E:\\Projects\\MyDeepSeekHarness"
          running={false}
        />,
      )
      const log = container.querySelector<HTMLElement>('[role="log"]')
      const ol = container.querySelector<HTMLElement>('ol')
      expect(log?.getAttribute('data-virtualized')).toBe('true')
      const padTop = Number.parseFloat(ol?.style.paddingTop || '0')
      expect(padTop).toBeGreaterThan(1_000)
      expect(log!.scrollTop).toBeGreaterThanOrEqual(padTop)
      expect(log!.scrollHeight - log!.scrollTop - log!.clientHeight).toBeLessThanOrEqual(36)
      expect(container.textContent).toContain('第 120 条助手答复')
    } finally {
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
      }
      if (origScrollHeight) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
      }
    }
  })
})

describe('Markdown 块拆分、状态切片与投影引用稳定化', () => {
  it('正确拆分段落与围栏代码块，同时保护松散有序列表与引用式链接不破损', () => {
    const doc = [
      '第一段说明。',
      '',
      '```ts',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      '1. 第一项',
      '',
      '2. 第二项',
      '',
      '结尾段落。',
    ].join('\n')
    const blocks = splitMarkdownBlocks(doc)
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toBe('第一段说明。')
    expect(blocks[1]).toContain('const a = 1\n\nconst b = 2')
    expect(blocks[2]).toBe('1. 第一项\n\n2. 第二项')
    expect(blocks[3]).toBe('结尾段落。')

    const withRefLinks = '查看 [文档][ref]。\n\n[ref]: https://example.com'
    expect(splitMarkdownBlocks(withRefLinks)).toEqual([withRefLinks])
  })

  it('useWorkspaceSelector 仅在选中切片变化时触发重渲染，忽略无关 liveEvents 变更', () => {
    let renders = 0
    const { result } = renderHook(() => {
      renders += 1
      return useWorkspaceSelector(
        state => ({ activeView: state.activeView, width: state.conversationWidth }),
        shallowEqual,
      )
    })
    expect(result.current).toEqual({ activeView: 'conversation', width: 800 })
    expect(renders).toBe(1)

    act(() => {
      storeHarness.setSnapshot({ liveEvents: [{ seq: 1 }] as never })
    })
    expect(renders).toBe(1)

    act(() => {
      storeHarness.setSnapshot({ conversationWidth: 920 })
    })
    expect(renders).toBe(2)
    expect(result.current.width).toBe(920)
  })

  it('useStableConversationProjection 在尾部分片更新时保持历史条目原对象引用', () => {
    const initial: ConversationProjectionItem[] = [
      { type: 'user', seq: 1, time: 10, turn: 1, step: null, text: '你好', status: 'settled' },
      {
        type: 'assistant',
        seq: 2,
        latestSeq: 2,
        time: 20,
        turn: 1,
        step: 1,
        text: '正在',
        status: 'streaming',
      },
    ]
    const { result, rerender } = renderHook(({ items }) => useStableConversationProjection(items), {
      initialProps: { items: initial },
    })
    const firstUserRef = result.current[0]
    const firstAssistantRef = result.current[1]

    const next: ConversationProjectionItem[] = [
      { type: 'user', seq: 1, time: 10, turn: 1, step: null, text: '你好', status: 'settled' },
      {
        type: 'assistant',
        seq: 2,
        latestSeq: 3,
        time: 20,
        turn: 1,
        step: 1,
        text: '正在输出',
        status: 'streaming',
      },
    ]
    rerender({ items: next })
    expect(result.current[0]).toBe(firstUserRef)
    expect(result.current[1]).not.toBe(firstAssistantRef)
  })

  it('流式引用块与列表不会嵌套多层 delta-fade，中断轮次的轨迹保留流式文本，深蓝主题对比色为纯白', async () => {
    const [{ MessageMarkdown }, { projectTrace }, { accentContrastColor }] = await Promise.all([
      import('../src/renderer/src/features/conversation/MessageMarkdown.tsx'),
      import('../src/renderer/src/features/trajectory/trajectory-model.ts'),
      import('../src/renderer/src/features/appearance/appearance-system.tsx'),
    ])

    const { container } = render(
      <MessageMarkdown
        text={'> 引用第一行\n>\n> - 列表项一\n\n- 松散列表段一\n\n- 松散列表段二'}
        streaming
      />,
    )
    const nestedFades = container.querySelectorAll(
      '[data-delta-fade="true"] [data-delta-fade="true"]',
    )
    expect(nestedFades.length).toBe(0)

    const trace = projectTrace(
      [
        { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } },
        { type: 'step/start', seq: 2, time: 110, data: { turn: 1, step: 1 } },
        {
          type: 'assistant/chunk',
          seq: 3,
          time: 120,
          data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '半截流式内容' } },
        },
        { type: 'turn/end', seq: 4, time: 130, data: { turn: 1, reason: { kind: 'cancelled' } } },
      ],
      false,
    )
    expect(trace[0]?.records[0]?.status).toBe('interrupted')
    expect(trace[0]?.records[0]?.output).toBe('半截流式内容')
    expect(accentContrastColor('#0000ff')).toBe('#ffffff')
  })

  it('工具卡片内容默认锁定内部滚动，仅在点击内容后开启并在移出、外部点击或按 Escape 时收回', () => {
    const onOpenFile = vi.fn()
    const model = buildNativeToolViewModel({
      type: 'tool',
      seq: 1,
      latestSeq: 2,
      time: 100,
      endTime: 200,
      turn: 1,
      callId: 'call-scroll-lock',
      name: 'bash',
      summary: 'cat long.log',
      argumentsText: JSON.stringify({ command: 'cat long.log' }),
      resultText: Array.from({ length: 40 }, (_, index) => `line ${String(index + 1)}`).join('\n'),
      status: 'settled',
      isError: false,
    })

    const { container } = render(
      <ToolCardBody model={model} onOpenFile={onOpenFile} headerActionsInSummary />,
    )
    const cardBody = container.firstElementChild as HTMLElement
    const viewport = container.querySelector<HTMLElement>('[data-tool-scroll-viewport="true"]')!
    expect(cardBody.dataset.toolScrollActive).toBe('false')

    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 520 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 180 })
    fireEvent.pointerEnter(cardBody)
    expect(cardBody.dataset.hasOverflow).toBe('true')
    expect(container.textContent).toContain('点击后可滚动')

    const toolModelWithButton = buildAcpToolViewModel(
      {
        kind: 'tool',
        id: 'tool-edit-scroll',
        toolCallId: 'tc-scroll',
        title: 'File /repo/src/demo.ts',
        toolKind: 'edit',
        status: 'completed',
        inputPreview: null,
        outputText: null,
        diffs: [
          {
            path: '/repo/src/demo.ts',
            oldText: 'const a = 1',
            newText: 'const a = 2',
            patch: ['@@ -1,1 +1,1 @@', '-const a = 1', '+const a = 2'].join('\n'),
            additions: 1,
            deletions: 1,
          },
        ],
        updatedAt: 1_000,
      },
      '/repo',
    )
    const editView = render(<ToolCardBody model={toolModelWithButton} onOpenFile={onOpenFile} />)
    const editBody = editView.container.firstElementChild as HTMLElement
    const openFileBtn = editView.getByRole('button', { name: /src\/demo\.ts/u })
    fireEvent.pointerDown(openFileBtn, { button: 0 })
    fireEvent.focus(openFileBtn)
    fireEvent.click(openFileBtn)
    expect(onOpenFile).toHaveBeenCalledWith('src/demo.ts', 1)
    expect(editBody.dataset.toolScrollActive).toBe('false')

    fireEvent.pointerDown(viewport, { button: 0 })
    expect(cardBody.dataset.toolScrollActive).toBe('true')
    expect(container.textContent).not.toContain('点击后可滚动')

    fireEvent.mouseLeave(cardBody, { buttons: 1 })
    expect(cardBody.dataset.toolScrollActive).toBe('true')

    fireEvent.mouseLeave(cardBody, { buttons: 0 })
    expect(cardBody.dataset.toolScrollActive).toBe('false')

    fireEvent.pointerDown(viewport, { button: 0 })
    expect(cardBody.dataset.toolScrollActive).toBe('true')
    fireEvent.pointerDown(document.body, { button: 0 })
    expect(cardBody.dataset.toolScrollActive).toBe('false')

    fireEvent.pointerDown(viewport, { button: 0 })
    expect(cardBody.dataset.toolScrollActive).toBe('true')
    fireEvent.keyDown(cardBody, { key: 'Escape' })
    expect(cardBody.dataset.toolScrollActive).toBe('false')
  })

  it('对话内容宽度拖拽条在非拖拽状态下可将滚轮滚动透传给对话视图', () => {
    const { container } = render(
      <ConversationFrame width={760} onWidthChange={() => undefined}>
        <div className="workspace-view" style={{ height: '300px' }}>
          对话正文内容
        </div>
      </ConversationFrame>,
    )
    const scrollView = container.querySelector<HTMLElement>('.workspace-view')!
    let currentScrollTop = 40
    Object.defineProperty(scrollView, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(scrollView, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scrollView, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value
      },
    })

    const handle = screen.getByRole('separator', { name: '调整对话内容宽度（右侧）' })
    fireEvent.wheel(handle, { deltaY: 120, deltaMode: 0 })
    expect(scrollView.scrollTop).toBe(160)
  })
})
