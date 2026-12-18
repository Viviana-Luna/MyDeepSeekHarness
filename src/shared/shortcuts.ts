/**
 * 桌面应用快捷键共享注册表与跨平台解析工具。
 * 运行在主进程与 renderer；不依赖 UI 框架或 Electron 运行时，统一驱动原生菜单、全局按键匹配与设置页录制。
 */

import { isRecord } from './validation.ts'

/** 快捷键分组标识。 */
export type ShortcutGroupId = 'workspace' | 'navigation' | 'editor' | 'window'

/** 快捷键分组的展示名称与顺序。 */
export const SHORTCUT_GROUPS: readonly {
  readonly id: ShortcutGroupId
  readonly label: string
}[] = Object.freeze([
  { id: 'workspace', label: '工作区与标签' },
  { id: 'navigation', label: '导航与搜索' },
  { id: 'editor', label: '文件与编辑' },
  { id: 'window', label: '窗口与应用' },
])

/** 支持用户自定义的桌面快捷键命令定义。 */
export interface ShortcutDefinition {
  readonly id: ShortcutActionId
  readonly label: string
  readonly description: string
  readonly group: ShortcutGroupId
  readonly defaultDarwin: string | null
  readonly defaultWin32: string | null
  readonly defaultOther: string | null
}

/** 全部可自定义快捷键命令标识列表。 */
export const SHORTCUT_ACTION_IDS = [
  'newSession',
  'newTerminal',
  'newBrowser',
  'closeTab',
  'tabOverview',
  'openWorkMode',
  'sessionSearch',
  'saveFile',
  'quickOpen',
  'projectSearch',
  'toggleMarkdownView',
  'openSettings',
  'toggleFullscreen',
  'closeWindow',
] as const

/** 可自定义快捷键命令标识联合类型。 */
export type ShortcutActionId = (typeof SHORTCUT_ACTION_IDS)[number]

/** 用户持久化的快捷键覆写映射：键为命令标识，值为规范 Accelerator 字符串或 `null`（显式禁用）。 */
export type DesktopShortcutOverrides = Partial<Record<ShortcutActionId, string | null>>

/** 快捷键命令的权威注册表，按分组与操作频次排列。 */
export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = Object.freeze([
  {
    id: 'newSession',
    label: '新建聊天',
    description: '在当前工作区或 Work 空间中新建一段对话',
    group: 'workspace',
    defaultDarwin: 'CommandOrControl+T',
    defaultWin32: 'CommandOrControl+T',
    defaultOther: 'CommandOrControl+T',
  },
  {
    id: 'newTerminal',
    label: '新建终端',
    description: '为当前项目工作区打开新的集成终端标签',
    group: 'workspace',
    defaultDarwin: null,
    defaultWin32: null,
    defaultOther: null,
  },
  {
    id: 'newBrowser',
    label: '新建浏览器',
    description: '打开一个新的内置浏览器标签',
    group: 'workspace',
    defaultDarwin: null,
    defaultWin32: null,
    defaultOther: null,
  },
  {
    id: 'closeTab',
    label: '关闭当前标签',
    description: '关闭当前焦点工作标签（含未保存文件保护）',
    group: 'workspace',
    defaultDarwin: 'CommandOrControl+W',
    defaultWin32: 'CommandOrControl+W',
    defaultOther: 'CommandOrControl+W',
  },
  {
    id: 'tabOverview',
    label: '平铺选择标签',
    description: '展开或收起已打开标签的平铺总览面板',
    group: 'workspace',
    defaultDarwin: 'CommandOrControl+Shift+O',
    defaultWin32: 'CommandOrControl+Shift+O',
    defaultOther: 'CommandOrControl+Shift+O',
  },
  {
    id: 'openWorkMode',
    label: '切换到 Work 对话',
    description: '在对话中直接切换到无项目工作空间，用于日常文档、调研与跨工具协作',
    group: 'navigation',
    defaultDarwin: 'CommandOrControl+Shift+J',
    defaultWin32: 'CommandOrControl+Shift+J',
    defaultOther: 'CommandOrControl+Shift+J',
  },
  {
    id: 'sessionSearch',
    label: '搜索会话',
    description: '打开全局会话内容搜索面板',
    group: 'navigation',
    defaultDarwin: 'CommandOrControl+K',
    defaultWin32: 'CommandOrControl+K',
    defaultOther: 'CommandOrControl+K',
  },
  {
    id: 'saveFile',
    label: '保存文件',
    description: '保存内置编辑器中当前聚焦的文件修改',
    group: 'editor',
    defaultDarwin: 'CommandOrControl+S',
    defaultWin32: 'CommandOrControl+S',
    defaultOther: 'CommandOrControl+S',
  },
  {
    id: 'quickOpen',
    label: '快速打开文件',
    description: '按路径模糊检索并打开当前项目中的文件',
    group: 'editor',
    defaultDarwin: 'CommandOrControl+P',
    defaultWin32: 'CommandOrControl+P',
    defaultOther: 'CommandOrControl+P',
  },
  {
    id: 'projectSearch',
    label: '搜索项目内容',
    description: '在当前项目目录内执行全文搜索',
    group: 'editor',
    defaultDarwin: 'CommandOrControl+Shift+F',
    defaultWin32: 'CommandOrControl+Shift+F',
    defaultOther: 'CommandOrControl+Shift+F',
  },
  {
    id: 'toggleMarkdownView',
    label: '切换 Markdown 视图',
    description: '在当前 Markdown 文档的预览、分屏与源码模式之间切换',
    group: 'editor',
    defaultDarwin: 'CommandOrControl+Shift+V',
    defaultWin32: 'CommandOrControl+Shift+V',
    defaultOther: 'CommandOrControl+Shift+V',
  },
  {
    id: 'openSettings',
    label: '打开设置',
    description: '打开或聚焦 MyDSH 设置中心窗口',
    group: 'window',
    defaultDarwin: 'CommandOrControl+,',
    defaultWin32: 'CommandOrControl+,',
    defaultOther: 'CommandOrControl+,',
  },
  {
    id: 'toggleFullscreen',
    label: '切换全屏',
    description: '进入或退出主窗口全屏模式',
    group: 'window',
    defaultDarwin: 'Control+Command+F',
    defaultWin32: 'F11',
    defaultOther: 'F11',
  },
  {
    id: 'closeWindow',
    label: '关闭窗口',
    description: '按关闭偏好隐藏到系统托盘、退出应用或弹出确认框',
    group: 'window',
    defaultDarwin: 'CommandOrControl+Shift+W',
    defaultWin32: 'Alt+F4',
    defaultOther: 'CommandOrControl+Shift+W',
  },
])

const DEFINITION_MAP: ReadonlyMap<ShortcutActionId, ShortcutDefinition> = new Map(
  SHORTCUT_DEFINITIONS.map(definition => [definition.id, definition]),
)

const ALLOWED_ACTION_SET = new Set<string>(SHORTCUT_ACTION_IDS)

type ModifierToken = 'CommandOrControl' | 'Control' | 'Command' | 'Alt' | 'Shift'

const MODIFIER_ORDER: readonly ModifierToken[] = [
  'CommandOrControl',
  'Control',
  'Alt',
  'Shift',
  'Command',
]

const MODIFIER_ALIASES: Readonly<Record<string, ModifierToken>> = Object.freeze({
  cmdorctrl: 'CommandOrControl',
  commandorcontrol: 'CommandOrControl',
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Command',
  command: 'Command',
  meta: 'Command',
  super: 'Command',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
})

const FUNCTION_KEY_PATTERN = /^F(?:[1-9]|1[0-2])$/u
const SINGLE_KEY_PATTERN = /^[A-Z0-9,./;'[\]\\=`-]$/u

const SPECIAL_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  space: 'Space',
  ' ': 'Space',
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  plus: 'Plus',
  '+': 'Plus',
})

const CODE_KEY_FALLBACK: Readonly<Record<string, string>> = Object.freeze({
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
})

const MAC_KEY_SYMBOLS: Readonly<Record<string, string>> = Object.freeze({
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Enter: '↩',
  Tab: '⇥',
  Space: 'Space',
  Backspace: '⌫',
  Delete: '⌦',
  Plus: '+',
})

interface ParsedAccelerator {
  readonly modifiers: readonly ModifierToken[]
  readonly key: string
}

function normalizeMainKey(token: string): string | null {
  const trimmed = token.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  const special = SPECIAL_KEY_ALIASES[lower]
  if (special !== undefined) return special
  const upper = trimmed.toUpperCase()
  if (FUNCTION_KEY_PATTERN.test(upper)) return upper
  if (SINGLE_KEY_PATTERN.test(upper)) return upper
  return null
}

function parseAcceleratorTokens(raw: string): ParsedAccelerator | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 64) return null
  // 兼容末尾为 `+` 的写法，例如 `CommandOrControl++`。
  const normalizedRaw = trimmed.endsWith('++') ? `${trimmed.slice(0, -1)}Plus` : trimmed
  const parts = normalizedRaw.split('+').map(part => part.trim())
  if (parts.some(part => part === '')) return null

  const modifiers = new Set<ModifierToken>()
  let mainKey: string | null = null
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()]
    if (modifier !== undefined) {
      modifiers.add(modifier)
      continue
    }
    if (mainKey !== null) return null
    mainKey = normalizeMainKey(part)
    if (mainKey === null) return null
  }
  if (mainKey === null) return null
  const isFunctionKey = FUNCTION_KEY_PATTERN.test(mainKey)
  // 普通字符键必须带 Ctrl/Cmd/Alt 修饰符（单独 Shift+字母会干扰正常输入）。
  const hasPrimaryModifier =
    modifiers.has('CommandOrControl') ||
    modifiers.has('Control') ||
    modifiers.has('Command') ||
    modifiers.has('Alt')
  if (!isFunctionKey && !hasPrimaryModifier) return null

  const orderedModifiers = MODIFIER_ORDER.filter(item => modifiers.has(item))
  return { modifiers: orderedModifiers, key: mainKey }
}

/**
 * 校验并规范化单条快捷键字符串；传入 `null` 表示禁用，不合法时返回 `undefined`。
 */
export function normalizeShortcutAccelerator(raw: unknown): string | null | undefined {
  if (raw === null) return null
  if (typeof raw !== 'string') return undefined
  const parsed = parseAcceleratorTokens(raw)
  if (parsed === null) return undefined
  return [...parsed.modifiers, parsed.key].join('+')
}

/**
 * 校验桌面设置中的快捷键覆写映射，拒绝未知命令标识与非法按键组合。
 * @throws 当输入不是普通对象、包含未知命令或非法组合键时抛出中文错误。
 */
export function parseShortcutOverrides(value: unknown): DesktopShortcutOverrides {
  if (!isRecord(value)) throw new Error('快捷键设置必须是键值对象')
  const result: DesktopShortcutOverrides = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!ALLOWED_ACTION_SET.has(key)) {
      throw new Error(`快捷键设置不支持命令：${key}`)
    }
    if (raw === undefined) continue
    const normalized = normalizeShortcutAccelerator(raw)
    if (normalized === undefined) {
      throw new Error(`命令“${key}”的快捷键组合无效，请使用包含修饰键或功能键的组合`)
    }
    result[key as ShortcutActionId] = normalized
  }
  return result
}

/** 判断两份快捷键覆写映射是否语义相等。 */
export function sameShortcutOverrides(
  left: DesktopShortcutOverrides | undefined,
  right: DesktopShortcutOverrides | undefined,
): boolean {
  const a = left ?? {}
  const b = right ?? {}
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every(
    key => a[key as ShortcutActionId] === b[key as ShortcutActionId] && Object.hasOwn(b, key),
  )
}

/** 返回指定命令在目标平台上的默认快捷键。 */
export function defaultShortcutFor(
  id: ShortcutActionId,
  platform: string = 'darwin',
): string | null {
  const definition = DEFINITION_MAP.get(id)
  if (definition === undefined) return null
  if (platform === 'darwin') return definition.defaultDarwin
  if (platform === 'win32') return definition.defaultWin32
  return definition.defaultOther
}

/** 结合用户覆写与平台默认值，解析指定命令当前生效的快捷键。 */
export function resolveShortcut(
  id: ShortcutActionId,
  overrides: DesktopShortcutOverrides | undefined,
  platform: string = 'darwin',
): string | null {
  if (overrides !== undefined && Object.hasOwn(overrides, id)) {
    const value = overrides[id]
    if (value === null) return null
    if (typeof value === 'string') return normalizeShortcutAccelerator(value) ?? null
  }
  return defaultShortcutFor(id, platform)
}

function platformModifierFlags(
  modifiers: readonly ModifierToken[],
  platform: string,
): {
  readonly ctrl: boolean
  readonly meta: boolean
  readonly alt: boolean
  readonly shift: boolean
} {
  const isMac = platform === 'darwin'
  let ctrl = false
  let meta = false
  let alt = false
  let shift = false
  for (const modifier of modifiers) {
    if (modifier === 'CommandOrControl') {
      if (isMac) meta = true
      else ctrl = true
    } else if (modifier === 'Control') {
      ctrl = true
    } else if (modifier === 'Command') {
      meta = true
    } else if (modifier === 'Alt') {
      alt = true
    } else if (modifier === 'Shift') {
      shift = true
    }
  }
  return { ctrl, meta, alt, shift }
}

/** 计算给定 Accelerator 在目标平台下的唯一等价签名，用于跨别名冲突检测。 */
export function shortcutPlatformSignature(
  accelerator: string | null,
  platform: string = 'darwin',
): string | null {
  if (accelerator === null) return null
  const parsed = parseAcceleratorTokens(accelerator)
  if (parsed === null) return null
  const flags = platformModifierFlags(parsed.modifiers, platform)
  return `${flags.ctrl ? 'C' : ''}${flags.alt ? 'A' : ''}${flags.shift ? 'S' : ''}${flags.meta ? 'M' : ''}:${parsed.key}`
}

/** 查找与指定候选快捷键发生冲突的其他命令定义；无冲突返回 `undefined`。 */
export function findShortcutConflict(
  actionId: ShortcutActionId,
  candidate: string | null,
  overrides: DesktopShortcutOverrides | undefined,
  platform: string = 'darwin',
): ShortcutDefinition | undefined {
  const signature = shortcutPlatformSignature(candidate, platform)
  if (signature === null) return undefined
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (definition.id === actionId) continue
    const effective = resolveShortcut(definition.id, overrides, platform)
    if (shortcutPlatformSignature(effective, platform) === signature) {
      return definition
    }
  }
  return undefined
}

/** 将规范 Accelerator 格式化为面向当前平台的界面按键标签。 */
export function formatShortcutDisplay(
  accelerator: string | null,
  platform: string = 'darwin',
): string {
  if (accelerator === null) return ''
  const parsed = parseAcceleratorTokens(accelerator)
  if (parsed === null) return accelerator
  const flags = platformModifierFlags(parsed.modifiers, platform)
  if (platform === 'darwin') {
    const prefix = [
      flags.ctrl ? '⌃' : '',
      flags.alt ? '⌥' : '',
      flags.shift ? '⇧' : '',
      flags.meta ? '⌘' : '',
    ].join('')
    const key = MAC_KEY_SYMBOLS[parsed.key] ?? parsed.key
    return `${prefix}${key}`
  }
  const parts: string[] = []
  if (flags.ctrl) parts.push('Ctrl')
  if (flags.alt) parts.push('Alt')
  if (flags.shift) parts.push('Shift')
  if (flags.meta) parts.push('Win')
  parts.push(parsed.key === 'Plus' ? '+' : parsed.key)
  return parts.join('+')
}

function keyFromKeyboardEvent(event: {
  readonly key: string
  readonly code?: string
}): string | null {
  const fromKey = normalizeMainKey(event.key)
  if (fromKey !== null) return fromKey
  if (typeof event.code === 'string') {
    if (event.code.startsWith('Key') && event.code.length === 4) {
      return event.code.slice(3).toUpperCase()
    }
    if (event.code.startsWith('Digit') && event.code.length === 6) {
      return event.code.slice(5)
    }
    if (FUNCTION_KEY_PATTERN.test(event.code)) return event.code
    const mappedCode = CODE_KEY_FALLBACK[event.code]
    if (mappedCode !== undefined) return mappedCode
  }
  return null
}

function matchesShortcutMainKey(
  event: { readonly key: string; readonly code?: string },
  expectedKey: string,
): boolean {
  const primary = keyFromKeyboardEvent(event)
  if (primary === expectedKey) return true
  // US 等键盘按 Shift+= 会产出 key='+' 且 code='Equal'，兼容 Control+Shift+= 绑定同时保持其他布局逻辑键优先。
  return expectedKey === '=' && event.code === 'Equal' && primary === 'Plus'
}

/** 判断浏览器 `KeyboardEvent` 是否命中指定的快捷键 Accelerator。 */
export function matchKeyboardEvent(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'> & {
    readonly isComposing?: boolean
  },
  accelerator: string | null,
  platform: string = 'darwin',
): boolean {
  if (accelerator === null || event.isComposing === true) return false
  const parsed = parseAcceleratorTokens(accelerator)
  if (parsed === null) return false
  const expected = platformModifierFlags(parsed.modifiers, platform)
  if (
    event.ctrlKey !== expected.ctrl ||
    event.metaKey !== expected.meta ||
    event.altKey !== expected.alt ||
    event.shiftKey !== expected.shift
  ) {
    return false
  }
  return matchesShortcutMainKey(event, parsed.key)
}

/** 判断 Electron 主进程 `before-input-event` 输入事件是否命中指定的快捷键 Accelerator。 */
export function matchElectronInput(
  input: {
    readonly type: string
    readonly key: string
    readonly code?: string
    readonly control: boolean
    readonly meta: boolean
    readonly alt: boolean
    readonly shift: boolean
    readonly isAutoRepeat: boolean
  },
  accelerator: string | null,
  platform: string = process.platform,
): boolean {
  if (accelerator === null || input.type !== 'keyDown' || input.isAutoRepeat) return false
  const parsed = parseAcceleratorTokens(accelerator)
  if (parsed === null) return false
  const expected = platformModifierFlags(parsed.modifiers, platform)
  if (
    input.control !== expected.ctrl ||
    input.meta !== expected.meta ||
    input.alt !== expected.alt ||
    input.shift !== expected.shift
  ) {
    return false
  }
  return matchesShortcutMainKey(input, parsed.key)
}

const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph'])

/** 将用户在设置页录制时按下的 `KeyboardEvent` 转换为规范 Accelerator；仅按修饰键或无效键返回 `null`。 */
export function keyboardEventToAccelerator(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  platform: string = 'darwin',
): string | null {
  if (MODIFIER_ONLY_KEYS.has(event.key)) return null
  const mainKey = keyFromKeyboardEvent(event)
  if (mainKey === null) return null
  const modifiers: ModifierToken[] = []
  const isMac = platform === 'darwin'
  if (isMac) {
    if (event.metaKey && !event.ctrlKey) modifiers.push('CommandOrControl')
    else {
      if (event.ctrlKey) modifiers.push('Control')
      if (event.metaKey) modifiers.push('Command')
    }
  } else {
    if (event.ctrlKey && !event.metaKey) modifiers.push('CommandOrControl')
    else {
      if (event.ctrlKey) modifiers.push('Control')
      if (event.metaKey) modifiers.push('Command')
    }
  }
  if (event.altKey) modifiers.push('Alt')
  if (event.shiftKey) modifiers.push('Shift')
  return normalizeShortcutAccelerator([...modifiers, mainKey].join('+')) ?? null
}

/** 解析当前浏览器宿主平台标识（优先读取根元素 `dataset.platform`，其次回退 `navigator`）。 */
export function resolveBrowserPlatform(): string {
  if (typeof document !== 'undefined') {
    const explicit = document.documentElement.dataset.platform
    if (explicit !== undefined && explicit !== '') return explicit
  }
  if (typeof navigator !== 'undefined') {
    const source = `${navigator.userAgent} ${navigator.platform ?? ''}`
    if (/mac/iu.test(source)) return 'darwin'
    if (/win/iu.test(source)) return 'win32'
  }
  return 'linux'
}

/** 判断前端当前是否处于设置页快捷键录制态，用于暂停其他全局热键响应。 */
export function isShortcutRecordingActive(): boolean {
  return (
    typeof document !== 'undefined' && document.documentElement.dataset.recordingShortcut === 'true'
  )
}
