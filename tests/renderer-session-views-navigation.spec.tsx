// @vitest-environment jsdom
/**
 * 对话视图滚动吸底、历史分页、轮次导航与安全文件链接单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖回到最新按钮定位与未读提示、近顶自动分页与并发去重、分页失败重试、
 * 轮次刻度预览/分页跳转/失败重放/会话切换取消，以及本轮产出文件简称按钮与越界/流式拦截。
 * 每次用例结束后回收 DOM 与 `vi.restoreAllMocks`。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import { parseDesktopSessionFrame } from '../src/shared/session-live.ts'
import { buildCompleteTurnEvents, buildSessionEvent } from './renderer-session-views-fixtures.ts'

function stubScrollMetrics(scrollport: HTMLElement, clientHeight: number, scrollHeight: number) {
  Object.defineProperties(scrollport, {
    clientHeight: { configurable: true, value: clientHeight },
    scrollHeight: { configurable: true, value: scrollHeight },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('对话视图滚动定位、历史分页与轮次刻度', () => {
  it('回到最新按钮位于滚动容器外，保留阅读位置并在新消息到达后显示未读吸底按钮', () => {
    const history = [
      buildSessionEvent('user/message', 1, 100, {
        content: [{ type: 'text', text: '已经读到的消息' }],
      }),
    ]
    const view = render(<ConversationView sessionId="定位验收" history={history} />)
    const scrollport = screen.getByRole('region', { name: '会话对话' })
    stubScrollMetrics(scrollport, 400, 1_200)

    scrollport.scrollTop = 240
    fireEvent.scroll(scrollport)
    const jumpButton = screen.getByRole('button', { name: '回到最新' })
    expect(scrollport.contains(jumpButton)).toBe(false)
    expect(jumpButton.parentElement).toBe(scrollport.parentElement)
    expect(jumpButton.nextElementSibling).toBe(scrollport)

    view.rerender(
      <ConversationView
        sessionId="定位验收"
        history={[
          ...history,
          buildSessionEvent('user/message', 2, 200, {
            content: [{ type: 'text', text: '新消息' }],
          }),
        ]}
      />,
    )
    expect(scrollport.scrollTop).toBe(240)

    fireEvent.click(screen.getByRole('button', { name: '有新内容，回到最新' }))
    expect(scrollport.scrollTop).toBe(800)
    expect(screen.queryByRole('button', { name: /回到最新/u })).toBeNull()
  })

  it('滚近顶部自动触发更早历史分页加载，且在请求飞行期间拦截重复调用', async () => {
    const loadGate = Promise.withResolvers<boolean>()
    const onLoadOlder = vi.fn(() => loadGate.promise)

    render(
      <ConversationView
        history={[
          buildSessionEvent('user/message', 1, 100, {
            content: [{ type: 'text', text: '当前已经读到的消息' }],
          }),
        ]}
        hasMore
        onLoadOlder={onLoadOlder}
      />,
    )

    const scrollport = screen.getByRole('region', { name: '会话对话' })
    stubScrollMetrics(scrollport, 400, 1_200)
    scrollport.scrollTop = 120
    fireEvent.scroll(scrollport)
    fireEvent.scroll(scrollport)

    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: '加载更早消息' })).toBeNull()
    loadGate.resolve(true)
    await Promise.resolve()
  })

  it('更早历史分页报错时保留已有对话并提供显式重试按钮', async () => {
    const onLoadOlder = vi.fn(async () => false)
    render(
      <ConversationView
        history={[
          buildSessionEvent('user/message', 1, 100, {
            content: [{ type: 'text', text: '当前已经读到的消息' }],
          }),
        ]}
        hasMore
        error="上一页暂时不可用"
        onLoadOlder={onLoadOlder}
      />,
    )

    expect(screen.getByText('当前已经读到的消息')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加载更早消息' })).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('上一页暂时不可用')

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }))
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledOnce())
  })

  it('轮次刻度聚焦预览问答摘要，点击未加载轮次后分页并滚至目标首条消息', async () => {
    const olderTurn = buildCompleteTurnEvents(1, 0)
    const recentTurn = buildCompleteTurnEvents(2, 4)
    const outline = [{ turn: 1, seq: 0, prompt: '历史提问摘要', response: '历史回答摘要' }]
    const loadGate = Promise.withResolvers<boolean>()
    const onLoadOlder = vi.fn(() => loadGate.promise)

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return { top: this.dataset.conversationSeq === '1' ? 220 : 0, bottom: 300 } as DOMRect
    })

    const view = render(
      <ConversationView
        sessionId="导航会话"
        history={recentTurn}
        turnOutline={outline}
        hasMore
        onLoadOlder={onLoadOlder}
      />,
    )

    const nav = screen.getByRole('navigation', { name: '对话轮次导航' })
    expect(within(nav).getAllByRole('button')).toHaveLength(2)

    const targetTick = within(nav).getByRole('button', { name: '跳转到第 1 轮：历史提问摘要' })
    fireEvent.focus(targetTick)
    expect(screen.getByRole('tooltip').textContent).toContain('历史回答摘要')

    fireEvent.click(targetTick)
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledOnce())

    await act(async () => {
      view.rerender(
        <ConversationView
          sessionId="导航会话"
          history={[...olderTurn, ...recentTurn]}
          turnOutline={outline}
        />,
      )
      loadGate.resolve(true)
    })

    await waitFor(() => {
      expect(
        within(nav)
          .getByRole('button', { name: '跳转到第 1 轮：第 1 次提问' })
          .getAttribute('aria-busy'),
      ).toBe('false')
    })
    expect(screen.getByRole('region', { name: '会话对话' }).scrollTop).toBe(192)
  })

  it('轮次分页失败后提示重试，切换会话自动作废正在进行的跳转定位', async () => {
    const history = [
      buildSessionEvent('turn/start', 10, 100, { turn: 2 }),
      buildSessionEvent('user/message', 11, 110, {
        turn: 2,
        content: [{ type: 'text', text: '当前消息' }],
      }),
    ]
    const outline = [{ turn: 1, seq: 0, prompt: '更早一轮', response: '' }]
    const onLoadOlder = vi.fn(async () => false)

    const view = render(
      <ConversationView
        sessionId="甲"
        history={history}
        turnOutline={outline}
        hasMore
        onLoadOlder={onLoadOlder}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '跳转到第 1 轮：更早一轮' }))
    await screen.findByText('未能加载这一轮，请重试。')
    expect(onLoadOlder).toHaveBeenCalledOnce()

    const retryGate = Promise.withResolvers<boolean>()
    onLoadOlder.mockImplementation(() => retryGate.promise)
    fireEvent.click(screen.getByRole('button', { name: '跳转到第 1 轮：更早一轮' }))
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2))

    view.rerender(
      <ConversationView sessionId="乙" history={history} hasMore onLoadOlder={onLoadOlder} />,
    )
    retryGate.resolve(true)
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '跳转到第 1 轮：更早一轮' })).toBeNull()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
  })
})

describe('对话消息中的安全文件链接与本轮产出简称', () => {
  it('解析显式文件链接、行号与右键主区打开，仅对本轮唯一产出/交付文件启用行内代码简称按钮', () => {
    const openFile = vi.fn(async () => {})
    const openFileInMain = vi.fn(async () => {})
    const events = [
      buildSessionEvent('tool/call', 1, 100, {
        turn: 1,
        callId: '写入',
        name: 'write',
        arguments: JSON.stringify({ file_path: 'apps/web/index.html', content: '页面' }),
      }),
      {
        ...buildSessionEvent('tool/result', 2, 110, {
          turn: 1,
          message: {
            source: { kind: 'tool', callId: '写入' },
            content: [{ type: 'tool-result', isError: false }],
          },
        }),
        surfaceOp: 'append',
      },
      buildSessionEvent('deliverables/presented', 3, 120, {
        turn: 1,
        callId: '交付',
        files: [{ path: 'output/report.docx' }],
      }),
      buildSessionEvent('assistant/message', 4, 130, {
        turn: 1,
        message: {
          content: [
            {
              type: 'text',
              text: [
                'apps/web/（index.html + src/main.ts）',
                '`index.html` 和 `report.docx`；`unknown.ts` 保持原样。',
                '| 文件 | 说明 |\n| --- | --- |\n| [`index.html`](apps/web/index.html#L2-L4) | 页面 |',
                '[源码](src/main.ts) [图片](assets/chart.png) [报告](output/report.pdf) [配置](Dockerfile)',
                '[中文文件](/project/docs/中文%20说明.txt#L3)',
                '[网站](https://example.com) [重复引用][source]\n\n[source]: apps/web/index.html',
                '```html\nindex.html\n```',
              ].join('\n\n'),
            },
          ],
        },
      }),
      buildSessionEvent('assistant/message', 5, 140, {
        turn: 2,
        message: { content: [{ type: 'text', text: '`index.html`' }] },
      }),
    ]

    const snapshot = parseDesktopSessionFrame({
      type: 'session/snapshot',
      sessionId: '文件会话',
      events,
      lastSeq: 5,
      hasMore: false,
    })

    const { container } = render(
      <ConversationView
        history={snapshot}
        projectCwd="/project"
        onOpenFile={openFile}
        onOpenFileInMain={openFileInMain}
      />,
    )

    const row = container.querySelector<HTMLElement>('[data-conversation-seq="4"]')!
    const indexButtons = within(row).getAllByRole('button', { name: 'index.html' })

    fireEvent.click(indexButtons[0]!)
    fireEvent.click(indexButtons[1]!)
    fireEvent.click(within(row).getByRole('button', { name: 'report.docx' }))
    fireEvent.click(within(row).getByRole('button', { name: '源码' }))
    fireEvent.click(within(row).getByRole('button', { name: '图片' }))
    fireEvent.click(within(row).getByRole('button', { name: '报告' }))
    fireEvent.click(within(row).getByRole('button', { name: '配置' }))
    fireEvent.click(within(row).getByRole('button', { name: '中文文件' }))

    fireEvent.contextMenu(indexButtons[0]!)
    fireEvent.click(screen.getByRole('menuitem', { name: '在文件模式中打开' }))

    expect(openFile.mock.calls).toEqual([
      ['apps/web/index.html'],
      ['apps/web/index.html', 2],
      ['output/report.docx'],
      ['src/main.ts'],
      ['assets/chart.png'],
      ['output/report.pdf'],
      ['Dockerfile'],
      ['docs/中文 说明.txt', 3],
    ])
    expect(openFileInMain).toHaveBeenCalledWith('apps/web/index.html')
    expect(indexButtons[0]!.querySelector('svg')).not.toBeNull()
    expect(indexButtons[1]!.getAttribute('title')).toBe('apps/web/index.html')

    const externalLink = within(row).getByRole('link', { name: '网站' })
    expect(externalLink.getAttribute('href')).toBe('https://example.com')
    expect(externalLink.getAttribute('target')).toBe('_blank')
    expect(externalLink.querySelector('svg')).not.toBeNull()

    expect(within(row).queryByRole('button', { name: 'unknown.ts' })).toBeNull()
    expect(row.querySelector('pre button, button button')).toBeNull()
    expect(container.querySelector('[data-conversation-seq="5"] code button')).toBeNull()
  })

  it('拦截歧义/失败/仅读取/后续交付与越界路径，并在流式定稿后才激活可点击文件链接', () => {
    const openFile = vi.fn(async () => {})
    const markdown =
      '`index.html` `failed.ts` `read.ts` `later.pdf`\n\n[外部](/project-other/a.ts) [越界](%2E%2E/a.ts) [协议](file:///project/a.ts) [错误行号](a.ts#L4-L2)'

    const history = [
      buildSessionEvent('tool/call', 1, 100, {
        turn: 1,
        callId: '失败',
        name: 'write',
        arguments: '{"file_path":"failed.ts","content":"内容"}',
      }),
      {
        ...buildSessionEvent('tool/result', 2, 110, {
          turn: 1,
          message: {
            source: { kind: 'tool', callId: '失败' },
            content: [{ type: 'tool-result', isError: true }],
          },
        }),
        surfaceOp: 'append',
      },
      buildSessionEvent('tool/call', 3, 120, {
        turn: 1,
        callId: '读取',
        name: 'read',
        arguments: '{"file_path":"read.ts"}',
      }),
      {
        ...buildSessionEvent('tool/result', 4, 130, {
          turn: 1,
          message: {
            source: { kind: 'tool', callId: '读取' },
            content: [{ type: 'tool-result', isError: false }],
          },
        }),
        surfaceOp: 'append',
      },
      buildSessionEvent('deliverables/presented', 5, 140, {
        turn: 1,
        callId: '交付',
        files: [{ path: 'a/index.html' }, { path: 'b/index.html' }],
      }),
      buildSessionEvent('assistant/message', 6, 150, {
        turn: 1,
        message: { content: [{ type: 'text', text: markdown }] },
      }),
      buildSessionEvent('deliverables/presented', 7, 160, {
        turn: 1,
        callId: '后续交付',
        files: [{ path: 'later.pdf' }],
      }),
      buildSessionEvent('turn/start', 8, 170, { turn: 2 }),
      buildSessionEvent('step/start', 9, 180, { turn: 2, step: 1 }),
      buildSessionEvent('assistant/chunk', 10, 190, {
        turn: 2,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '[源码](src/main.ts)' },
      }),
    ]

    const view = render(
      <ConversationView history={history} projectCwd="/project" onOpenFile={openFile} running />,
    )

    expect(view.container.querySelector('[data-conversation-seq="6"] code button')).toBeNull()
    expect(view.container.querySelector('[data-conversation-seq="6"] a')).toBeNull()
    expect(screen.queryByRole('button', { name: '外部' })).toBeNull()
    expect(screen.queryByRole('button', { name: '越界' })).toBeNull()
    expect(screen.queryByRole('button', { name: '错误行号' })).toBeNull()
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull()
    expect(openFile).not.toHaveBeenCalled()

    view.rerender(
      <ConversationView
        projectCwd="/project"
        onOpenFile={openFile}
        history={[
          ...history,
          buildSessionEvent('assistant/message', 11, 200, {
            turn: 2,
            step: 1,
            message: { content: [{ type: 'text', text: '[源码](src/main.ts)' }] },
          }),
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(openFile).toHaveBeenCalledWith('src/main.ts')
  })
})
