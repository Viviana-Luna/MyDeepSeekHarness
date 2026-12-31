/**
 * 工作台面板布局领域规则：运行于 renderer，负责左右边栏、输入区与对话阅读宽度的
 * 数值范围约束及本机存储读写。纯数据与存储封装，不持有订阅或 DOM 资源。
 */

/** 支持宽度调节与折叠的左右侧栏标识。 */
export type PanelName = 'navigation' | 'information'

interface PanelWidthRange {
  readonly minimum: number
  readonly maximum: number | null
  readonly defaultValue: number
}

/** 工作台持久化的面板尺寸与折叠偏好快照。 */
export interface PanelLayoutState {
  navigationWidth: number
  informationWidth: number
  composerHeight: number
  conversationWidth: number | null
  panelCapsulesPersistent: boolean
  navigationCollapsed: boolean
  informationCollapsed: boolean
}

/** 面板布局持久化所需的最小键值存储接口，便于单测注入内存实现。 */
export interface PanelLayoutStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 左右边栏的最小宽度、上限与默认宽度；右栏上限随窗口剩余空间动态决定。 */
export const PANEL_WIDTH_RANGES = {
  navigation: {
    minimum: 190,
    maximum: 340,
    defaultValue: 260,
  },
  information: {
    minimum: 260,
    maximum: null,
    defaultValue: 260,
  },
} as const satisfies Record<PanelName, PanelWidthRange>

/** 底部输入区的高度边界与默认高度（单位：px）。 */
export const COMPOSER_HEIGHT_RANGE = {
  minimum: 104,
  maximum: 360,
  defaultValue: 112,
} as const

/** 手动拖拽对话正文阅读宽度的允许范围（单位：px）；null 表示自适应。 */
export const CONVERSATION_WIDTH_RANGE = {
  minimum: 640,
  maximum: 1600,
} as const

/** 面板布局各偏好项在本地存储中的稳定键名。 */
export const PANEL_LAYOUT_STORAGE_KEYS = {
  navigationWidth: 'mydsh:panel-layout:navigation-width',
  informationWidth: 'mydsh:panel-layout:information-width',
  composerHeight: 'mydsh:panel-layout:composer-height',
  conversationWidth: 'mydsh:panel-layout:conversation-width',
  panelCapsulesPersistent: 'mydsh:panel-layout:capsules-persistent',
  navigationCollapsed: 'mydsh:panel-layout:navigation-collapsed',
  informationCollapsed: 'mydsh:panel-layout:information-collapsed',
} as const

const PANEL_KEY_MAP: Readonly<Record<PanelName, { width: string; collapsed: string }>> = {
  navigation: {
    width: PANEL_LAYOUT_STORAGE_KEYS.navigationWidth,
    collapsed: PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed,
  },
  information: {
    width: PANEL_LAYOUT_STORAGE_KEYS.informationWidth,
    collapsed: PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed,
  },
}

function clampBetween(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

function safeReadItem(storage: PanelLayoutStorage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeWriteItem(storage: PanelLayoutStorage, key: string, value: string): void {
  try {
    storage.setItem(key, value)
  } catch {
    // 隐私模式或配额受限时忽略持久化失败，保留当前窗口内存态布局。
  }
}

function parseStoredNumber(storage: PanelLayoutStorage, key: string): number | null {
  const raw = safeReadItem(storage, key)
  if (raw === null || raw.trim() === '') return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/** 将对话正文阅读宽度约束到允许像素区间并取整；null 或非有限数值回退为自适应（null）。 */
export function clampConversationWidth(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null
  const clamped = clampBetween(
    value,
    CONVERSATION_WIDTH_RANGE.minimum,
    CONVERSATION_WIDTH_RANGE.maximum,
  )
  return Math.round(clamped)
}

/** 将指定侧栏宽度约束在合法范围内；非有限值回退到该侧栏默认宽度。 */
export function clampPanelWidth(panel: PanelName, value: number): number {
  const range = PANEL_WIDTH_RANGES[panel]
  if (!Number.isFinite(value)) return range.defaultValue
  return clampBetween(value, range.minimum, range.maximum ?? Number.POSITIVE_INFINITY)
}

/** 返回指定侧栏的默认宽度（单位：px）。 */
export function defaultPanelWidth(panel: PanelName): number {
  return PANEL_WIDTH_RANGES[panel].defaultValue
}

/** 将输入区高度约束到合法范围；非有限值回退到默认高度。 */
export function clampComposerHeight(value: number): number {
  if (!Number.isFinite(value)) return COMPOSER_HEIGHT_RANGE.defaultValue
  return clampBetween(value, COMPOSER_HEIGHT_RANGE.minimum, COMPOSER_HEIGHT_RANGE.maximum)
}

/** 从本地存储读取并归一化完整的面板布局偏好；缺失或损坏字段回退至安全默认值。 */
export function readPanelLayout(storage: PanelLayoutStorage): PanelLayoutState {
  const storedNavigation = parseStoredNumber(storage, PANEL_KEY_MAP.navigation.width)
  const storedInformation = parseStoredNumber(storage, PANEL_KEY_MAP.information.width)
  const storedComposer = parseStoredNumber(storage, PANEL_LAYOUT_STORAGE_KEYS.composerHeight)
  const storedConversation = parseStoredNumber(storage, PANEL_LAYOUT_STORAGE_KEYS.conversationWidth)

  return {
    navigationWidth:
      storedNavigation === null
        ? defaultPanelWidth('navigation')
        : clampPanelWidth('navigation', storedNavigation),
    informationWidth:
      storedInformation === null
        ? defaultPanelWidth('information')
        : clampPanelWidth('information', storedInformation),
    composerHeight:
      storedComposer !== null && storedComposer > 0
        ? clampComposerHeight(storedComposer)
        : COMPOSER_HEIGHT_RANGE.defaultValue,
    conversationWidth: clampConversationWidth(storedConversation),
    // 分隔胶囊常驻开关已下线，读取时始终关闭并忽略旧键，避免常驻遮挡画布间隙。
    panelCapsulesPersistent: false,
    navigationCollapsed: safeReadItem(storage, PANEL_KEY_MAP.navigation.collapsed) === 'true',
    informationCollapsed: safeReadItem(storage, PANEL_KEY_MAP.information.collapsed) === 'true',
  }
}

/** 持久化对话正文阅读宽度；传 null 或非法值时写入空串以恢复自适应模式。 */
export function persistConversationWidth(storage: PanelLayoutStorage, width: number | null): void {
  const normalized = clampConversationWidth(width)
  safeWriteItem(
    storage,
    PANEL_LAYOUT_STORAGE_KEYS.conversationWidth,
    normalized === null ? '' : String(normalized),
  )
}

/** 兼容保留的胶囊常驻持久化入口：始终落盘为关闭状态。 */
export function persistPanelCapsulesPersistent(
  storage: PanelLayoutStorage,
  _persistent: boolean,
): void {
  safeWriteItem(storage, PANEL_LAYOUT_STORAGE_KEYS.panelCapsulesPersistent, 'false')
}

/** 持久化底部输入区高度（写入前自动约束到合法区间）。 */
export function persistComposerHeight(storage: PanelLayoutStorage, height: number): void {
  safeWriteItem(
    storage,
    PANEL_LAYOUT_STORAGE_KEYS.composerHeight,
    String(clampComposerHeight(height)),
  )
}

/** 持久化指定侧栏宽度（写入前自动约束到该侧栏合法区间）。 */
export function persistPanelWidth(
  storage: PanelLayoutStorage,
  panel: PanelName,
  width: number,
): void {
  safeWriteItem(storage, PANEL_KEY_MAP[panel].width, String(clampPanelWidth(panel, width)))
}

/** 持久化指定侧栏的折叠开关状态。 */
export function persistPanelCollapsed(
  storage: PanelLayoutStorage,
  panel: PanelName,
  collapsed: boolean,
): void {
  safeWriteItem(storage, PANEL_KEY_MAP[panel].collapsed, String(collapsed))
}
