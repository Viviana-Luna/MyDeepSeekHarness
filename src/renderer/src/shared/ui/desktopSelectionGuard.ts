/**
 * 桌面客户端全局选择与全选作用域守卫：
 * 配合 `base.css` 的默认禁选基线，阻止从非文本 UI 外壳发起拖选，并约束 `Ctrl/Cmd+A`
 * 仅在可编辑输入控件、代码编辑器或终端内生效，避免整窗 UI 或未聚焦占位符被误选。
 * 运行在 Electron renderer；由根入口安装，返回释放函数以便卸载或测试清理。
 */

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

const EDITOR_OR_TERMINAL_SELECTOR = '.cm-editor, .monaco-editor, .xterm'

/** 判断节点是否属于允许原生编辑与全选的文本输入控件或可编辑区域。 */
export function isEditableSelectionTarget(node: EventTarget | Node | null): boolean {
  if (!(node instanceof Node)) return false
  const element = node instanceof Element ? node : node.parentElement
  if (element === null) return false
  if (element instanceof HTMLTextAreaElement) return true
  if (element instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(element.type.toLowerCase())
  }
  if (element instanceof HTMLElement && element.isContentEditable) return true
  return (
    element.closest(
      '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    ) !== null
  )
}

function resolveElement(node: EventTarget | Node | null): Element | null {
  if (node instanceof Element) return node
  if (node instanceof Node) return node.parentElement
  return null
}

function readComputedUserSelect(element: Element): string {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return ''
  const style = window.getComputedStyle(element)
  const standard = style.userSelect?.trim()
  if (standard) return standard
  return style.getPropertyValue('-webkit-user-select').trim()
}

function isEditorOrTerminalFocus(node: EventTarget | Node | null): boolean {
  const element = resolveElement(node)
  return element !== null && element.closest(EDITOR_OR_TERMINAL_SELECTOR) !== null
}

function readActiveElementDeep(): Element | null {
  let active: Element | null = document.activeElement
  while (active instanceof HTMLElement && active.shadowRoot?.activeElement instanceof Element) {
    active = active.shadowRoot.activeElement
  }
  return active
}

function hasEditableOrEditorInEvent(event: KeyboardEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
  return path.some(node => isEditableSelectionTarget(node) || isEditorOrTerminalFocus(node))
}

function selectionContainsAllowedText(selection: Selection): boolean {
  if (typeof selection.rangeCount !== 'number' || selection.rangeCount === 0) return false
  if (typeof selection.toString === 'function' && selection.toString().length === 0) return false
  const range = selection.getRangeAt(0)
  const root = resolveElement(range.commonAncestorContainer)
  if (root === null) return false
  if (readComputedUserSelect(root) !== 'none') return true
  for (const candidate of root.querySelectorAll('*')) {
    if (
      readComputedUserSelect(candidate) !== 'none' &&
      (typeof range.intersectsNode !== 'function' || range.intersectsNode(candidate))
    ) {
      return true
    }
  }
  return false
}

/** 安装桌面端文本选择与 `Ctrl/Cmd+A` 作用域守卫，返回卸载清理函数。 */
export function installDesktopSelectionGuard(): () => void {
  const handleSelectStart = (event: Event): void => {
    const element = resolveElement(event.target)
    if (element === null || isEditableSelectionTarget(element)) return
    if (readComputedUserSelect(element) === 'none') {
      event.preventDefault()
    }
  }

  const handleKeyDown = (event: KeyboardEvent): void => {
    const isMac = document.documentElement.dataset.platform === 'darwin'
    const selectAllModifier = isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey
    if (!selectAllModifier || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') {
      return
    }
    const active = readActiveElementDeep()
    if (
      active instanceof HTMLIFrameElement ||
      isEditableSelectionTarget(active) ||
      isEditorOrTerminalFocus(active) ||
      hasEditableOrEditorInEvent(event)
    ) {
      return
    }
    event.preventDefault()
  }

  const handleSelectionChange = (): void => {
    const active = readActiveElementDeep()
    if (
      active instanceof HTMLIFrameElement ||
      isEditableSelectionTarget(active) ||
      isEditorOrTerminalFocus(active)
    ) {
      return
    }
    const selection = window.getSelection()
    if (selection === null || selection.isCollapsed) return
    const anchor = resolveElement(selection.anchorNode)
    if (anchor === null || isEditableSelectionTarget(anchor)) return
    const focus = resolveElement(selection.focusNode)
    if (focus !== null && readComputedUserSelect(focus) !== 'none') return
    if (readComputedUserSelect(anchor) === 'none' && !selectionContainsAllowedText(selection)) {
      selection.removeAllRanges()
    }
  }

  document.addEventListener('selectstart', handleSelectStart, true)
  document.addEventListener('keydown', handleKeyDown, true)
  document.addEventListener('selectionchange', handleSelectionChange)
  return () => {
    document.removeEventListener('selectstart', handleSelectStart, true)
    document.removeEventListener('keydown', handleKeyDown, true)
    document.removeEventListener('selectionchange', handleSelectionChange)
  }
}
