/**
 * 对话消息与代码块右键菜单构造器：根据鼠标落点智能提供「复制选中内容」、
 * 「复制代码」、「复制整条消息 (Markdown)」与「引用到输入框」。
 * 运行在 renderer；纯无状态构造模块，供原生对话视图与 ACP 对话视图共用。
 */
import { Code2, Copy, FileText, Quote } from 'lucide-react'
import { writeClipboard } from './clipboard.ts'
import type { ContextMenuEntry } from '../../shared/ui/AppContextMenu.tsx'

/** 将文本整理为适合插入输入框的 Markdown 引用块。 */
export function formatQuotedReply(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const lines = trimmed.split(/\r?\n/u).map(line => (line === '' ? '>' : `> ${line}`))
  return `${lines.join('\n')}\n\n`
}

function readSelectedMessageText(container: HTMLElement): string {
  const selection = window.getSelection()
  if (selection === null || selection.isCollapsed) return ''
  const text = selection.toString()
  if (text.trim() === '') return ''
  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  if (
    (anchorNode !== null && container.contains(anchorNode)) ||
    (focusNode !== null && container.contains(focusNode))
  ) {
    return text
  }
  return ''
}

function readCodeBlockText(target: EventTarget | null): string | null {
  if (!(target instanceof Node)) return null
  const element = target instanceof Element ? target : target.parentElement
  const codeBlock = element?.closest<HTMLElement>('[data-code-block="true"]')
  if (!codeBlock) return null
  const pre = codeBlock.querySelector('pre')
  const raw = pre?.textContent
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/\n$/u, '')
  return cleaned.length > 0 ? cleaned : null
}

/** 按落点与选区生成对话消息上下文菜单条目列表。 */
export function buildConversationContextMenuItems(options: {
  readonly container: HTMLElement
  readonly target: EventTarget | null
  readonly messageMarkdown: string
  readonly onQuote?: ((quoted: string) => void) | undefined
}): readonly ContextMenuEntry[] {
  const { container, target, messageMarkdown, onQuote } = options
  const selectedText = readSelectedMessageText(container)
  const codeText = readCodeBlockText(target)
  const trimmedMarkdown = messageMarkdown.trim()
  const items: ContextMenuEntry[] = []

  if (selectedText.length > 0) {
    items.push({
      kind: 'item',
      id: 'msg-copy-selection',
      label: '复制选中内容',
      icon: <Copy size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(selectedText)
      },
    })
  }
  if (codeText !== null) {
    items.push({
      kind: 'item',
      id: 'msg-copy-code',
      label: '复制代码',
      icon: <Code2 size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(codeText)
      },
    })
  }
  if (trimmedMarkdown.length > 0) {
    items.push({
      kind: 'item',
      id: 'msg-copy-markdown',
      label: '复制整条消息 (Markdown)',
      icon: <FileText size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(messageMarkdown)
      },
    })
  }
  const quoteSource = selectedText.trim() || trimmedMarkdown
  if (onQuote !== undefined && quoteSource.length > 0) {
    if (items.length > 0) items.push({ kind: 'separator', id: 'msg-sep-quote' })
    items.push({
      kind: 'item',
      id: 'msg-quote-to-composer',
      label: '引用到输入框',
      icon: <Quote size={14} aria-hidden="true" />,
      onSelect: () => {
        onQuote(formatQuotedReply(quoteSource))
      },
    })
  }
  return items
}
