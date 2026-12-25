// @vitest-environment jsdom

/**
 * 回归验证 ACP 工具卡片展开与底部向上滚动稳定性：
 * - 点击受控 `<details>` 工具卡片的 `<summary>` 时阻止浏览器默认二次翻转，确保编辑 Diff 正常展开与收起；
 * - 位于底部时向上滚轮首帧即使仍在 36px 底部阈值内也不重新吸底回拉，显式向下滚回底部后正常恢复吸底；
 * - 虚拟列表下连续事件行采用与 CSS `.eventRow + .eventRow` 一致的 5px 紧凑行距，避免上滚挂载时总高骤缩。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import type { AcpTimelineItem } from '../src/renderer/src/features/acp/acp-types.ts'

afterEach(() => {
  cleanup()
})

describe('ACP 工具卡片展开与防拉锯滚动回归', () => {
  it('点击编辑工具卡片 summary 阻止默认二次翻转并稳定展开与收起 Diff', () => {
    const items: AcpTimelineItem[] = [
      {
        kind: 'tool',
        id: 'tool-edit-1',
        toolCallId: 'tc-edit-1',
        toolName: 'edit_file',
        title: 'tests/renderer-acp-attachments.spec.tsx',
        toolKind: 'edit',
        status: 'completed',
        inputPreview: null,
        outputText: null,
        diffs: [
          {
            path: 'tests/renderer-acp-attachments.spec.tsx',
            oldText: 'const a = 1',
            newText: 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4',
          },
        ],
        updatedAt: 1,
      },
    ]

    render(
      <AcpMessageList
        sessionKey="s-edit"
        items={items}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )

    const details = document.querySelector<HTMLDetailsElement>('[data-tool-disclosure="true"]')
    const summary = details?.querySelector('summary')
    expect(details).toBeTruthy()
    expect(summary).toBeTruthy()
    expect(details!.open).toBe(false)

    // 必须调用 preventDefault()，避免真实 Chromium 在 React 设为 open=true 后又执行原生翻转把它关回去。
    const openClick = createEvent.click(summary!, { bubbles: true, cancelable: true })
    fireEvent(summary!, openClick)
    expect(openClick.defaultPrevented).toBe(true)
    expect(details!.open).toBe(true)
    expect(screen.getByText(/const d = 4/)).toBeTruthy()

    const closeClick = createEvent.click(summary!, { bubbles: true, cancelable: true })
    fireEvent(summary!, closeClick)
    expect(closeClick.defaultPrevented).toBe(true)
    expect(details!.open).toBe(false)
    expect(screen.queryByText(/const d = 4/)).toBeNull()
  })

  it('在底部轻度上滚（仍处 36px 阈值内）时保持离底且不回拉，显式滚回底部后再恢复吸底', () => {
    let scrollHeight = 2_000
    const clientHeight = 500
    const baseItems: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '测试滚动', createdAt: 1 },
      { kind: 'assistant', id: 'a1', text: '第一段输出', streaming: true, createdAt: 2 },
    ]

    const view = render(
      <AcpMessageList
        sessionKey="s-scroll"
        items={baseItems}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running
      />,
    )

    const scroller = screen.getByRole('log', { name: 'ACP 会话对话' })
    let backingScrollTop = 1_500
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: {
        configurable: true,
        get: () => backingScrollTop,
        set: (value: number) => {
          backingScrollTop = Math.max(0, Math.min(scrollHeight - clientHeight, value))
        },
      },
    })

    // 初始贴底
    expect(scroller.dataset.followingLatest).toBe('true')

    // 模拟 Windows 平滑滚轮向上滚动首帧：仅上移 12px（距底部 12px <= 36px 阈值）
    fireEvent.wheel(scroller, { deltaY: -100 })
    scroller.scrollTop = 1_488
    fireEvent.scroll(scroller)

    expect(scroller.dataset.followingLatest).toBe('false')
    expect(scroller.scrollTop).toBe(1_488)

    // 后续流式内容继续撑高页面时，绝不能把用户重新拉回底部
    scrollHeight = 2_120
    view.rerender(
      <AcpMessageList
        sessionKey="s-scroll"
        items={[
          baseItems[0]!,
          {
            kind: 'assistant',
            id: 'a1',
            text: '第一段输出\n追加更多内容',
            streaming: true,
            createdAt: 2,
          },
        ]}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running
      />,
    )
    expect(scroller.dataset.followingLatest).toBe('false')
    expect(scroller.scrollTop).toBe(1_488)

    // 用户显式向下滚回底部后，正常恢复吸底跟随
    fireEvent.wheel(scroller, { deltaY: 120 })
    scroller.scrollTop = 1_610
    fireEvent.scroll(scroller)
    expect(scroller.dataset.followingLatest).toBe('true')
  })

  it('虚拟列表启用时对连续事件行采用 5px 紧凑行距，避免与 CSS 负边距产生高度漂移', () => {
    const items: AcpTimelineItem[] = Array.from({ length: 64 }, (_, index) => ({
      kind: 'tool' as const,
      id: `tool-${String(index)}`,
      toolCallId: `tc-${String(index)}`,
      toolName: 'edit_file',
      title: `file-${String(index)}.ts`,
      toolKind: 'edit',
      status: 'completed',
      inputPreview: null,
      outputText: null,
      diffs: [],
      updatedAt: index + 1,
    }))

    render(
      <AcpMessageList
        sessionKey="s-virtual"
        items={items}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
        viewportHeightOverride={480}
      />,
    )

    const scroller = screen.getByRole('log', { name: 'ACP 会话对话' })
    const list = scroller.querySelector('ol')
    expect(scroller.dataset.virtualized).toBe('true')
    const paddingTop = Number.parseInt(list?.style.paddingTop || '0', 10)
    // 虚拟列表下连续事件行采用 5px 紧凑行距
    expect(paddingTop).toBeGreaterThan(0)
    expect(paddingTop).toBeLessThan(2_200)
  })

  it('布局收缩触发浏览器 scrollTop 钳位且仍在底部时，保持吸底并不误显「回到最新」', () => {
    let scrollHeight = 2_000
    const clientHeight = 500
    const items: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '测试布局收缩', createdAt: 1 },
      { kind: 'assistant', id: 'a1', text: '最终回答内容', streaming: false, createdAt: 2 },
    ]
    render(
      <AcpMessageList
        sessionKey="s-shrink"
        items={items}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )
    const scroller = screen.getByRole('log', { name: 'ACP 会话对话' })
    let backingScrollTop = 1_500
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: {
        configurable: true,
        get: () => backingScrollTop,
        set: (value: number) => {
          backingScrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), value))
        },
      },
    })
    fireEvent.scroll(scroller)
    expect(scroller.dataset.followingLatest).toBe('true')

    // 模拟收起工具卡或底栏收缩导致 scrollHeight 下降，Chromium 把 scrollTop 从 1500 钳位到 1300
    scrollHeight = 1_800
    backingScrollTop = 1_300
    fireEvent.scroll(scroller)

    expect(scroller.dataset.followingLatest).toBe('true')
    expect(screen.queryByRole('button', { name: /回到最新/u })).toBeNull()
  })

  it('在嵌套可滚动代码块内部上滚时不解除外层对话吸底', () => {
    const items: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '展示代码', createdAt: 1 },
      {
        kind: 'assistant',
        id: 'a1',
        text: '```ts\nconst x = 1\n```',
        streaming: false,
        createdAt: 2,
      },
    ]
    render(
      <AcpMessageList
        sessionKey="s-nested"
        items={items}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )
    const scroller = screen.getByRole('log', { name: 'ACP 会话对话' })
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2_000 },
      clientHeight: { configurable: true, value: 500 },
    })
    scroller.scrollTop = 1_500

    const nested = document.createElement('div')
    nested.style.overflowY = 'auto'
    Object.defineProperties(nested, {
      scrollHeight: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 120 },
      scrollTop: { configurable: true, value: 80, writable: true },
    })
    scroller.appendChild(nested)

    fireEvent.wheel(nested, { deltaY: -60 })
    expect(scroller.dataset.followingLatest).toBe('true')
    expect(screen.queryByRole('button', { name: /回到最新/u })).toBeNull()
  })

  it('已落定事件行与工具折叠卡禁用 content-visibility: auto 并隔离毛玻璃层，避免滚动闪出空白毛玻璃条', () => {
    const css = readFileSync(
      resolve('src/renderer/src/features/conversation/ConversationView.module.css'),
      'utf8',
    )
    expect(css).not.toContain('content-visibility: auto;')
    expect(css).toMatch(
      /\.thinking,\s*\.toolDisclosure,\s*\.contextDisclosure,\s*\.commandDisclosure\s*\{[^}]*isolation:\s*isolate;[^}]*overflow:\s*clip;[^}]*border:\s*1px solid var\(--canvas-pill-border\);/u,
    )
  })
})
