// @vitest-environment jsdom
/**
 * 桌面客户端文本选择边界与 `Ctrl/Cmd+A` 作用域守卫单元测试：
 * 验证默认禁选外壳拦截拖选与整窗全选、白名单内容与可编辑控件保持原生选择、卸载后彻底释放监听。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installDesktopSelectionGuard,
  isEditableSelectionTarget,
} from '../src/renderer/src/shared/ui/desktopSelectionGuard.ts'

afterEach(() => {
  document.body.innerHTML = ''
  document.body.style.userSelect = ''
  vi.restoreAllMocks()
})

describe('桌面客户端默认禁选基线与全选作用域守卫', () => {
  it('base.css 声明根级默认禁选、箭头指针、禁止媒体幽灵拖拽与占位符禁选', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/base.css'), 'utf8')
    expect(css).toMatch(/html,\s*body,\s*#root\s*\{[^}]*user-select:\s*none;/u)
    expect(css).toMatch(/html,\s*body,\s*#root\s*\{[^}]*cursor:\s*default;/u)
    expect(css).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*user-select:\s*none;/u,
    )
    expect(css).toMatch(/-webkit-user-drag:\s*none;/u)
    expect(css).toMatch(/::selection\s*\{/u)
  })

  it('拦截外壳元素上的 selectstart，同时放行文本白名单与可编辑输入控件', () => {
    const dispose = installDesktopSelectionGuard()
    try {
      document.body.style.userSelect = 'none'
      const chromeTitle = document.createElement('h1')
      chromeTitle.textContent = '这个对话还没有消息'
      chromeTitle.style.userSelect = 'none'

      const message = document.createElement('p')
      message.textContent = '这是一段可以复制的正文回答'
      message.style.userSelect = 'text'

      const input = document.createElement('textarea')
      document.body.append(chromeTitle, message, input)

      const chromeEvent = new Event('selectstart', { bubbles: true, cancelable: true })
      chromeTitle.firstChild!.dispatchEvent(chromeEvent)
      expect(chromeEvent.defaultPrevented).toBe(true)

      const messageEvent = new Event('selectstart', { bubbles: true, cancelable: true })
      message.firstChild!.dispatchEvent(messageEvent)
      expect(messageEvent.defaultPrevented).toBe(false)

      const inputEvent = new Event('selectstart', { bubbles: true, cancelable: true })
      input.dispatchEvent(inputEvent)
      expect(inputEvent.defaultPrevented).toBe(false)
    } finally {
      dispose()
    }
  })

  it('Ctrl/Cmd+A 在外壳按钮或空白处被拦截，在输入框、CodeMirror 与终端内正常放行', () => {
    const dispose = installDesktopSelectionGuard()
    try {
      const button = document.createElement('button')
      button.textContent = 'MyDeepSeekHarness'
      const textarea = document.createElement('textarea')
      const range = document.createElement('input')
      range.type = 'range'
      const editor = document.createElement('div')
      editor.className = 'cm-editor'
      const cmContent = document.createElement('div')
      cmContent.tabIndex = 0
      editor.append(cmContent)
      const terminal = document.createElement('div')
      terminal.className = 'xterm'
      terminal.tabIndex = 0
      document.body.append(button, textarea, range, editor, terminal)

      expect(isEditableSelectionTarget(textarea)).toBe(true)
      expect(isEditableSelectionTarget(range)).toBe(false)

      button.focus()
      const onButton = new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      button.dispatchEvent(onButton)
      expect(onButton.defaultPrevented).toBe(true)

      textarea.focus()
      const onTextarea = new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      textarea.dispatchEvent(onTextarea)
      expect(onTextarea.defaultPrevented).toBe(false)

      cmContent.focus()
      const onEditor = new KeyboardEvent('keydown', {
        key: 'a',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      })
      cmContent.dispatchEvent(onEditor)
      expect(onEditor.defaultPrevented).toBe(false)

      terminal.focus()
      const onTerminal = new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      terminal.dispatchEvent(onTerminal)
      expect(onTerminal.defaultPrevented).toBe(false)
    } finally {
      dispose()
    }
  })

  it('selectionchange 自动清除锚定在禁选外壳上的残留选区，并保留正文选区；卸载后不再拦截', () => {
    const dispose = installDesktopSelectionGuard()
    const chrome = document.createElement('div')
    chrome.textContent = '会话'
    chrome.style.userSelect = 'none'
    const message = document.createElement('p')
    message.textContent = '正文'
    message.style.userSelect = 'text'
    document.body.append(chrome, message)

    const removeAllRanges = vi.fn()
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: chrome.firstChild,
      removeAllRanges,
    } as unknown as Selection)
    document.dispatchEvent(new Event('selectionchange'))
    expect(removeAllRanges).toHaveBeenCalledTimes(1)

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: message.firstChild,
      removeAllRanges,
    } as unknown as Selection)
    document.dispatchEvent(new Event('selectionchange'))
    expect(removeAllRanges).toHaveBeenCalledTimes(1)

    dispose()
    const afterDispose = new Event('selectstart', { bubbles: true, cancelable: true })
    chrome.firstChild!.dispatchEvent(afterDispose)
    expect(afterDispose.defaultPrevented).toBe(false)
  })

  it('Markdown 预览正文开放文本选择，且保留三击差异行时端点落在禁选父容器上的合法代码选区', () => {
    const filesCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/features/files/files.css'),
      'utf8',
    )
    expect(filesCss).toMatch(/\.markdown-preview__article\s*\{[^}]*user-select:\s*text;/u)

    const dispose = installDesktopSelectionGuard()
    try {
      const diffRow = document.createElement('div')
      diffRow.style.userSelect = 'none'
      const codeCell = document.createElement('code')
      codeCell.style.userSelect = 'text'
      codeCell.textContent = 'const answer = 42'
      diffRow.append(codeCell)
      document.body.append(diffRow)

      const range = document.createRange()
      range.selectNodeContents(diffRow)
      const removeAllRanges = vi.fn()
      vi.spyOn(window, 'getSelection').mockReturnValue({
        isCollapsed: false,
        anchorNode: diffRow,
        focusNode: diffRow,
        rangeCount: 1,
        toString: () => 'const answer = 42',
        getRangeAt: () => range,
        removeAllRanges,
      } as unknown as Selection)

      document.dispatchEvent(new Event('selectionchange'))
      expect(removeAllRanges).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })
})
