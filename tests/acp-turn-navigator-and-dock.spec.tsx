// @vitest-environment jsdom
/**
 * ACP 左侧轮次刻度导航与待发队列 + 执行计划联合玻璃停靠卡回归测试：
 * - 验证 `buildAcpTurnNavModel` 按用户提问切分轮次、清洗 Markdown 预览与行级轮次映射；
 * - 验证 `AcpMessageList` 挂载 `AcpConversationNavigator`，支持悬停预览、点击定位与键盘导航；
 * - 验证 `AcpPlanDock` 与 `QueueDock` 共存时采用计划在上、队列在下的联合等宽停靠卡样式契约。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { AcpPlanDock } from '../src/renderer/src/features/acp/AcpPlanDock.tsx'
import { flattenAcpEntries } from '../src/renderer/src/features/acp/AcpMessageRows.tsx'
import { buildAcpDisplayEntries } from '../src/renderer/src/features/acp/acp-turn-grouping.ts'
import { buildAcpTurnNavModel } from '../src/renderer/src/features/acp/acp-turn-nav.ts'
import type { AcpTimelineItem } from '../src/renderer/src/features/acp/acp-types.ts'
import { QueueDock } from '../src/renderer/src/features/conversation/QueueDock.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function buildSampleTimeline(): AcpTimelineItem[] {
  return [
    {
      id: 'u-1',
      kind: 'user',
      text: '关于 ACP 模式，如果没装 CLI 怎么办？',
      createdAt: 1000,
    },
    {
      id: 't-1',
      kind: 'tool',
      toolCallId: 'tc-1',
      title: '读取 README.md',
      toolName: 'read_file',
      toolKind: 'read',
      status: 'completed',
      inputPreview: null,
      outputText: null,
      diffs: [],
      updatedAt: 1200,
    },
    {
      id: 'a-1',
      kind: 'assistant',
      text: 'ACP 模式是可选的。**如果本机没安装 Antigravity CLI，不会影响原生模式。**',
      streaming: false,
      createdAt: 1300,
    },
    {
      id: 'u-2',
      kind: 'user',
      text: '',
      images: [
        {
          name: 'shot.png',
          mediaType: 'image/png',
          base64: 'AA==',
          bytes: 2048,
        },
      ],
      createdAt: 2000,
    },
  ]
}

describe('ACP 左侧轮次刻度导航与联合停靠卡', () => {
  it('buildAcpTurnNavModel 正确切分轮次、清洗 Markdown 回复摘要并映射展平行轮次', () => {
    const items = buildSampleTimeline()
    const display = buildAcpDisplayEntries(items, true)
    const flatRows = flattenAcpEntries(display, new Set(), new Set())
    const nav = buildAcpTurnNavModel(items, flatRows)

    expect(nav.marks).toHaveLength(2)
    expect(nav.marks[0]).toMatchObject({
      turn: 1,
      prompt: '关于 ACP 模式，如果没装 CLI 怎么办？',
      response: 'ACP 模式是可选的。如果本机没安装 Antigravity CLI，不会影响原生模式。',
    })
    expect(nav.marks[1]).toMatchObject({
      turn: 2,
      prompt: '[1 张图片]',
      response: '',
    })
    expect(nav.firstRowIndexByTurn.get(1)).toBe(0)
    expect(nav.firstRowIndexByTurn.get(2)).toBe(flatRows.length - 1)
    for (const row of flatRows) {
      expect(nav.rowTurns.get(row.key)).toBeGreaterThanOrEqual(1)
    }
  })

  it('AcpMessageList 渲染左侧轮次刻度导航，支持悬停预览、点击定位与运行中提示', () => {
    const items = buildSampleTimeline()
    render(<AcpMessageList sessionKey="acp-1" items={items} projectCwd="E:/Demo" running />)

    const nav = screen.getByRole('navigation', { name: '对话轮次导航' })
    const buttons = nav.querySelectorAll('button')
    expect(buttons).toHaveLength(2)

    fireEvent.mouseEnter(buttons[0]!)
    const tooltip1 = screen.getByRole('tooltip')
    expect(tooltip1.textContent).toContain('第 1 轮')
    expect(tooltip1.textContent).toContain('关于 ACP 模式，如果没装 CLI 怎么办？')
    expect(tooltip1.textContent).toContain('如果本机没安装 Antigravity CLI')
    expect(tooltip1.textContent).not.toContain('**')

    fireEvent.mouseEnter(buttons[1]!)
    const tooltip2 = screen.getByRole('tooltip')
    expect(tooltip2.textContent).toContain('第 2 轮')
    expect(tooltip2.textContent).toContain('[1 张图片]')
    expect(tooltip2.textContent).toContain('正在生成回复…')

    fireEvent.click(buttons[0]!)
    expect(buttons[0]!.getAttribute('aria-current')).toBe('step')

    fireEvent.keyDown(buttons[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(buttons[1])
    fireEvent.keyDown(buttons[1]!, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('执行计划与待发队列共存时保留联合等宽双层停靠卡标记与样式契约', () => {
    const { container } = render(
      <div className="composer-dock">
        <AcpPlanDock
          running
          plan={{
            id: 'plan-1',
            kind: 'plan',
            title: '执行计划',
            entries: [{ content: '检查弹窗渲染', status: 'in_progress', priority: null }],
            updatedAt: 1000,
          }}
        />
        <QueueDock
          running
          updatingIds={[]}
          queue={{
            items: [
              {
                id: 'q-1',
                placement: 'queued',
                preview: '稍后接着查样式',
                previewTruncated: false,
                edit: { kind: 'editable-text', text: '稍后接着查样式' },
              },
            ],
            totalCount: 1,
            omittedCount: 0,
            truncated: false,
          }}
          onUpdate={vi.fn(async () => true)}
        />
      </div>,
    )

    const planNode = container.querySelector('.todo-card')
    const queueNode = container.querySelector('[data-queue-dock="true"]')
    expect(planNode).not.toBeNull()
    expect(queueNode).not.toBeNull()
    // 执行计划位于待发队列上方，后者紧贴输入框。
    expect(
      (planNode!.compareDocumentPosition(queueNode!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true)

    const componentsCss = readFileSync(resolve('src/renderer/src/styles/components.css'), 'utf8')
    const queueCss = readFileSync(
      resolve('src/renderer/src/features/conversation/QueueDock.module.css'),
      'utf8',
    )
    expect(componentsCss).toContain(".composer-dock:has(> [data-queue-dock='true']) > .todo-card")
    expect(queueCss).toContain(':global(.composer-dock:has(> .todo-card)) .dock .panel')
  })
})
