/**
 * 命令面板解析工具与 Portal 组件单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖首词斜杠命令提取、关键字过滤排序、跳过禁用项的键盘导航、焦点保持、视口夹紧定位与加载/错误/空态展示；
 * 测试结束后清理临时锚点与 DOM 节点。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CommandPalette,
  type CommandPaletteItem,
} from '../src/renderer/src/features/composer/CommandPalette.tsx'
import {
  filterCommandPaletteItems,
  getCommandPaletteKeyAction,
  parseLeadingSlashCommand,
} from '../src/renderer/src/features/composer/command-palette.ts'

const SAMPLE_ITEMS: readonly CommandPaletteItem[] = [
  {
    id: '审阅',
    label: '审阅变更',
    description: '检查当前工作区的变更',
    group: '工作区',
    shortcut: '↵',
  },
  { id: '总结', label: '总结对话', description: '提炼当前会话的重点', group: '会话' },
  { id: '不可用', label: '暂不可用', group: '会话', disabled: true },
]

const mountedNodes: HTMLElement[] = []

function mountAnchor(readRect: () => DOMRect): HTMLElement {
  const host = document.createElement('section')
  Object.defineProperty(host, 'getBoundingClientRect', { configurable: true, value: readRect })
  document.body.append(host)
  mountedNodes.push(host)
  return host
}

afterEach(() => {
  cleanup()
  for (const node of mountedNodes.splice(0)) {
    node.remove()
  }
})

describe('命令面板纯逻辑辅助函数', () => {
  it('仅在输入起始且光标位于首个斜杠词内部时解析命令片段', () => {
    expect(parseLeadingSlashCommand('/审阅', 2)).toEqual({ query: '审', start: 0, end: 3 })
    expect(parseLeadingSlashCommand('/审阅 这次变更', 3)).toEqual({
      query: '审阅',
      start: 0,
      end: 3,
    })
    expect(parseLeadingSlashCommand('/审阅 这次变更', 5)).toBeNull()
    expect(parseLeadingSlashCommand('请 /审阅', 5)).toBeNull()
  })

  it('按标题、关键字与描述排序过滤，并让键盘导航跳过禁用项', () => {
    const filteredLabels = filterCommandPaletteItems(
      [
        { label: '解释', keywords: ['说明'] },
        { label: '审阅变更', description: '检查差异' },
        { label: '查看状态', description: '审阅运行状态' },
      ],
      '审',
    ).map(entry => entry.label)
    expect(filteredLabels).toEqual(['审阅变更', '查看状态'])

    expect(getCommandPaletteKeyAction('ArrowDown', SAMPLE_ITEMS, 1)).toEqual({
      kind: 'active',
      index: 0,
    })
    expect(getCommandPaletteKeyAction('ArrowUp', SAMPLE_ITEMS, 0)).toEqual({
      kind: 'active',
      index: 1,
    })
    expect(getCommandPaletteKeyAction('Home', SAMPLE_ITEMS, 1)).toEqual({
      kind: 'active',
      index: 0,
    })
    expect(getCommandPaletteKeyAction('End', SAMPLE_ITEMS, 0)).toEqual({
      kind: 'active',
      index: 1,
    })

    const twelveEnabled = Array.from({ length: 12 }, () => ({ disabled: false }))
    expect(getCommandPaletteKeyAction('PageDown', twelveEnabled, 1)).toEqual({
      kind: 'active',
      index: 6,
    })
    expect(getCommandPaletteKeyAction('PageUp', twelveEnabled, 8)).toEqual({
      kind: 'active',
      index: 3,
    })
    expect(getCommandPaletteKeyAction('Tab', SAMPLE_ITEMS, 2)).toEqual({
      kind: 'select',
      index: 0,
    })
    expect(getCommandPaletteKeyAction('Enter', SAMPLE_ITEMS, 2)).toEqual({
      kind: 'select',
      index: 0,
    })
    expect(getCommandPaletteKeyAction('Escape', SAMPLE_ITEMS, 0)).toEqual({ kind: 'dismiss' })
  })
})

describe('CommandPalette 组件交互与定位', () => {
  it('呈现分组 listbox、响应键盘事件并在鼠标按下候选项时不抢夺输入焦点', () => {
    const onSelect = vi.fn()
    const onActiveIndexChange = vi.fn()
    const onDismiss = vi.fn()
    const anchor = mountAnchor(() => new DOMRect(40, 620, 420, 80))

    render(
      <>
        <textarea aria-label="消息输入" autoFocus />
        <CommandPalette
          anchor={anchor}
          items={SAMPLE_ITEMS}
          query="审"
          activeIndex={0}
          onSelect={onSelect}
          onActiveIndexChange={onActiveIndexChange}
          onDismiss={onDismiss}
        />
      </>,
    )

    const input = screen.getByRole('textbox', { name: '消息输入' })
    const listbox = screen.getByRole('listbox', { name: '命令候选' })
    expect(document.activeElement).toBe(input)
    expect(screen.getByRole('group', { name: '工作区' })).toBeTruthy()
    expect(screen.getByRole('option', { name: /审阅变更/u }).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(screen.getByRole('option', { name: /暂不可用/u }).getAttribute('aria-disabled')).toBe(
      'true',
    )

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(onActiveIndexChange).toHaveBeenCalledWith(1)
    fireEvent.keyDown(listbox, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_ITEMS[0])
    fireEvent.keyDown(listbox, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledOnce()

    fireEvent.mouseDown(screen.getByRole('option', { name: /总结对话/u }))
    expect(document.activeElement).toBe(input)
  })

  it('通过 Portal 挂载至 body，并在窗口缩放与滚动后按视口边界夹紧位置与高度', () => {
    let anchorRect = new DOMRect(760, 680, 420, 80)
    const anchor = mountAnchor(() => anchorRect)

    render(
      <CommandPalette
        anchor={anchor}
        items={SAMPLE_ITEMS}
        query="审"
        activeIndex={0}
        onSelect={vi.fn()}
        onActiveIndexChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: '命令与 Skill' })
    expect(dialog.parentElement).toBe(document.body)
    expect(dialog.style.left).toBe('592px')
    expect(dialog.style.bottom).toBe('96px')
    expect(dialog.style.width).toBe('420px')
    expect(dialog.style.maxHeight).toBe('360px')

    anchorRect = new DOMRect(44, 540, 420, 80)
    fireEvent.resize(window)
    expect(dialog.style.left).toBe('44px')
    expect(dialog.style.bottom).toBe('236px')

    anchorRect = new DOMRect(44, 260, 420, 80)
    const scroller = document.createElement('div')
    document.body.append(scroller)
    mountedNodes.push(scroller)
    fireEvent.scroll(scroller)
    expect(dialog.style.bottom).toBe('516px')
    expect(dialog.style.maxHeight).toBe('240px')

    const originalWidth = window.innerWidth
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 })
      anchorRect = new DOMRect(300, 500, 420, 80)
      fireEvent.resize(window)
      expect(dialog.style.left).toBe('12px')
      expect(dialog.style.width).toBe('336px')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
    }
  })

  it('在加载中、报错与无匹配候选时分别输出状态提示、告警与空态文案', () => {
    const callbacks = {
      onSelect: vi.fn(),
      onActiveIndexChange: vi.fn(),
      onDismiss: vi.fn(),
    }
    const anchor = mountAnchor(() => new DOMRect(40, 620, 420, 80))

    const view = render(
      <CommandPalette
        anchor={anchor}
        items={[]}
        query=""
        activeIndex={-1}
        loading
        {...callbacks}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('正在加载命令')

    view.rerender(
      <CommandPalette
        anchor={anchor}
        items={[]}
        query=""
        activeIndex={-1}
        error="连接已断开"
        {...callbacks}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('连接已断开')

    view.rerender(
      <CommandPalette anchor={anchor} items={[]} query="不存在" activeIndex={-1} {...callbacks} />,
    )
    expect(screen.getByText('没有匹配的命令')).toBeTruthy()
  })
})
