/**
 * 通用文本编辑与右键路径辅助模块：
 * - 统一触发受信任桌面桥的原生编辑命令（cut / copy / paste / pasteAndMatchStyle / selectAll），并在无桥环境安全降级；
 * - 为全局输入框、可编辑区域与常规选中文本构造右键菜单条目；
 * - 提供跨平台项目绝对路径拼接与系统文件管理器文案。
 * 运行在 renderer；无持久状态或后台订阅。
 */
import type { DesktopEditAction } from '../../../../shared/window.ts'
import { writeClipboard } from '../../features/conversation/clipboard.ts'
import { getDesktopBridge } from '../../services/desktop.ts'

/** 轻量右键菜单条目描述（与图标解耦，供纯逻辑层构造并交由视图层渲染）。 */
export type TextContextMenuActionKind = 'cut' | 'copy' | 'paste' | 'paste-plain' | 'select-all'

/** 文本右键菜单项结构。 */
export interface TextContextMenuItem {
  readonly id: string
  readonly kind: TextContextMenuActionKind
  readonly label: string
  readonly disabled: boolean
  readonly onSelect: () => void | Promise<void>
}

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

/** 判断当前运行环境是否呈现 Windows 平台文件管理器文案。 */
export function isWindowsDesktopPlatform(): boolean {
  const explicit =
    typeof document === 'undefined' ? undefined : document.documentElement.dataset.platform
  if (explicit !== undefined) return explicit === 'win32'
  return typeof navigator !== 'undefined' && /win/iu.test(navigator.userAgent)
}

/** 返回与当前平台匹配的系统文件管理器展示文案。 */
export function revealInFileManagerLabel(): string {
  return isWindowsDesktopPlatform() ? '在资源管理器中显示' : '在 Finder 中显示'
}

/** 按项目根路径原有分隔符风格拼接相对路径，避免 Windows/POSIX 混用斜杠。 */
export function joinProjectAbsolutePath(projectCwd: string, relativePath: string): string {
  const trimmedRoot = projectCwd.trim().replace(/[\\/]+$/u, '')
  const trimmedRelative = relativePath.trim().replace(/^[\\/]+/u, '')
  if (trimmedRoot === '') return trimmedRelative
  if (trimmedRelative === '') return trimmedRoot
  const useBackslash = trimmedRoot.includes('\\') || /^[A-Za-z]:/u.test(trimmedRoot)
  const normalizedRelative = useBackslash
    ? trimmedRelative.replaceAll('/', '\\')
    : trimmedRelative.replaceAll('\\', '/')
  return `${trimmedRoot}${useBackslash ? '\\' : '/'}${normalizedRelative}`
}

function isEditableTextInput(node: Element): node is HTMLInputElement | HTMLTextAreaElement {
  if (node instanceof HTMLTextAreaElement) return true
  if (node instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((node.type || 'text').toLowerCase())
  }
  return false
}

function findEditableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Node)) return null
  const element = target instanceof Element ? target : target.parentElement
  if (element === null) return null
  const editable = element.closest(
    'input, textarea, [contenteditable="true"], [contenteditable=""]',
  )
  if (editable === null) return null
  if (editable instanceof HTMLElement && isEditableTextInput(editable)) return editable
  if (editable instanceof HTMLElement && editable.isContentEditable) return editable
  return null
}

function hasTextSelection(editable: HTMLElement | null): {
  readonly hasSelection: boolean
  readonly selectedText: string
} {
  if (editable !== null && isEditableTextInput(editable)) {
    const start = editable.selectionStart ?? 0
    const end = editable.selectionEnd ?? 0
    if (end > start) {
      return { hasSelection: true, selectedText: editable.value.slice(start, end) }
    }
    return { hasSelection: false, selectedText: '' }
  }
  const selectedText = window.getSelection()?.toString() ?? ''
  return { hasSelection: selectedText.length > 0, selectedText }
}

/** 执行受信任窗口原生编辑命令；脱离桌面桥时回退到浏览器剪贴板或选区 API。 */
export async function runDesktopEditAction(
  action: DesktopEditAction,
  target?: HTMLElement | null,
  fallbackCopyText?: string,
): Promise<void> {
  if (target instanceof HTMLElement && target.isConnected) {
    target.focus({ preventScroll: true })
  }
  const windowApi = getDesktopBridge()?.window
  if (typeof windowApi?.edit === 'function') {
    await windowApi.edit(action)
    return
  }
  if (action === 'selectAll') {
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      target.select()
      return
    }
    if (typeof document.execCommand === 'function') document.execCommand('selectAll')
    return
  }
  if (action === 'copy') {
    const text = fallbackCopyText ?? window.getSelection()?.toString() ?? ''
    if (text.length > 0) await writeClipboard(text)
    return
  }
  if (action === 'cut' && typeof document.execCommand === 'function') {
    document.execCommand('cut')
    return
  }
  if (
    (action === 'paste' || action === 'pasteAndMatchStyle') &&
    typeof document.execCommand === 'function'
  ) {
    document.execCommand('paste')
  }
}

/**
 * 为全局兜底右键事件生成菜单项：
 * - 命中可编辑输入框/文本域/富文本时返回剪切/复制/粘贴/纯文本粘贴/全选；
 * - 命中常规只读文本且存在选区时返回复制；
 * - 空白无关区域返回空数组，不打扰用户。
 */
export function buildGlobalTextContextMenu(target: EventTarget | null): {
  readonly label: string
  readonly restoreFocusTo: HTMLElement | null
  readonly items: readonly TextContextMenuItem[]
} | null {
  const editable = findEditableTarget(target)
  const { hasSelection, selectedText } = hasTextSelection(editable)

  if (editable !== null) {
    const readOnly = isEditableTextInput(editable) && (editable.readOnly || editable.disabled)
    const isPassword = editable instanceof HTMLInputElement && editable.type === 'password'
    return {
      label: '文本编辑菜单',
      restoreFocusTo: editable,
      items: [
        {
          id: 'edit-cut',
          kind: 'cut',
          label: '剪切',
          disabled: readOnly || !hasSelection || isPassword,
          onSelect: () => runDesktopEditAction('cut', editable),
        },
        {
          id: 'edit-copy',
          kind: 'copy',
          label: '复制',
          disabled: !hasSelection || isPassword,
          onSelect: () => runDesktopEditAction('copy', editable, selectedText),
        },
        {
          id: 'edit-paste',
          kind: 'paste',
          label: '粘贴',
          disabled: readOnly,
          onSelect: () => runDesktopEditAction('paste', editable),
        },
        {
          id: 'edit-paste-plain',
          kind: 'paste-plain',
          label: '纯文本粘贴',
          disabled: readOnly,
          onSelect: () => runDesktopEditAction('pasteAndMatchStyle', editable),
        },
        {
          id: 'edit-select-all',
          kind: 'select-all',
          label: '全选',
          disabled: false,
          onSelect: () => runDesktopEditAction('selectAll', editable),
        },
      ],
    }
  }

  if (hasSelection) {
    return {
      label: '文本选择菜单',
      restoreFocusTo: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      items: [
        {
          id: 'selection-copy',
          kind: 'copy',
          label: '复制',
          disabled: false,
          onSelect: () => runDesktopEditAction('copy', null, selectedText),
        },
      ],
    }
  }

  return null
}
