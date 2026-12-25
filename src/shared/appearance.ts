/**
 * 桌面外观共享契约：定义跨 Electron 主进程与 renderer 复用的纯值常量与联合类型。
 * 运行在主进程与 renderer；不依赖 UI 框架，也不持有任何运行时资源。
 */

/** 桌面界面配色模式列表。 */
export const DESKTOP_COLOR_SCHEMES = ['system', 'light', 'dark'] as const

/** 桌面界面配色模式类型。 */
export type DesktopColorScheme = (typeof DESKTOP_COLOR_SCHEMES)[number]

/** 历史画布配色选项列表，保留用于兼容读取旧版桌面设置文件。 */
export const DESKTOP_CANVAS_COLOR_SCHEMES = ['follow-interface', 'light', 'dark'] as const

/** 历史画布配色模式类型。 */
export type DesktopCanvasColorScheme = (typeof DESKTOP_CANVAS_COLOR_SCHEMES)[number]

/** 内置桌面画布背景预设列表：四款极细抽象肌理画布与一款纯净素底。 */
export const DESKTOP_CANVAS_PRESETS = ['contour', 'drafting', 'mist', 'linen', 'clean'] as const

/** 桌面画布背景预设标识类型。 */
export type DesktopCanvasPreset = (typeof DESKTOP_CANVAS_PRESETS)[number]

/** 默认桌面画布背景预设。 */
export const DEFAULT_DESKTOP_CANVAS_PRESET: DesktopCanvasPreset = 'contour'

/** 空会话引导区（标题说明与预设/ACP 选择器）在画布中的排布位置选项。 */
export const DESKTOP_EMPTY_CONVERSATION_POSITIONS = ['center', 'bottom'] as const

/** 空会话引导区位置类型：居中显示或贴近输入框上方以避免遮挡背景图片主体。 */
export type DesktopEmptyConversationPosition = (typeof DESKTOP_EMPTY_CONVERSATION_POSITIONS)[number]

/** 默认空会话引导区位置。 */
export const DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION: DesktopEmptyConversationPosition =
  'center'

/** 桌面界面字体预设列表。 */
export const DESKTOP_FONT_FAMILIES = ['system', 'humanist', 'monospace'] as const

/** 桌面界面字体预设类型。 */
export type DesktopFontFamily = (typeof DESKTOP_FONT_FAMILIES)[number]

/** 桌面界面字号的有效范围与默认值（单位：px）。 */
export const DESKTOP_FONT_SIZE_RANGE = Object.freeze({
  minimum: 11,
  maximum: 18,
  default: 12,
})

/** 历史代码编辑器字号范围，保留用于兼容读取旧版桌面设置文件。 */
export const DESKTOP_EDITOR_FONT_SIZE_RANGE = Object.freeze({
  minimum: 11,
  maximum: 18,
  default: 13,
})

/** 历史代码编辑器行高选项列表，保留用于兼容读取旧版桌面设置文件。 */
export const DESKTOP_EDITOR_LINE_HEIGHTS = ['compact', 'standard', 'relaxed'] as const

/** 历史代码编辑器行高选项类型。 */
export type DesktopEditorLineHeight = (typeof DESKTOP_EDITOR_LINE_HEIGHTS)[number]

/** 历史代码编辑器行高枚举到数值的映射表。 */
export const DESKTOP_EDITOR_LINE_HEIGHT_VALUES: Readonly<Record<DesktopEditorLineHeight, number>> =
  Object.freeze({
    compact: 1.4,
    standard: 1.55,
    relaxed: 1.7,
  })

/** Markdown 文档打开时的默认展示视图列表。 */
export const DESKTOP_MARKDOWN_DEFAULT_VIEWS = ['preview', 'source'] as const

/** Markdown 文档默认展示视图类型：预览视图或源码编辑视图。 */
export type DesktopMarkdownDefaultView = (typeof DESKTOP_MARKDOWN_DEFAULT_VIEWS)[number]

/** 关闭主窗口时的默认行为列表：每次询问、最小化到系统托盘或直接退出应用。 */
export const DESKTOP_CLOSE_BEHAVIORS = ['ask', 'tray', 'quit'] as const

/** 关闭主窗口时的行为配置类型。 */
export type DesktopCloseBehavior = (typeof DESKTOP_CLOSE_BEHAVIORS)[number]

/** 操作系统原生通知的触发策略列表：仅后台时、始终发送或关闭。 */
export const DESKTOP_OS_NOTIFICATION_MODES = ['background', 'always', 'off'] as const

/** 操作系统原生通知触发策略类型。 */
export type DesktopOsNotificationMode = (typeof DESKTOP_OS_NOTIFICATION_MODES)[number]

/** 应用内液态玻璃通知弹窗的可选停靠位置列表。 */
export const DESKTOP_TOAST_POSITIONS = ['top-left', 'top-center', 'top-right'] as const

/** 应用内通知弹窗停靠位置类型。 */
export type DesktopToastPosition = (typeof DESKTOP_TOAST_POSITIONS)[number]

/** 应用内通知弹窗的默认停靠位置（与顶部系统栏下方右上角对齐）。 */
export const DEFAULT_DESKTOP_TOAST_POSITION: DesktopToastPosition = 'top-right'

/** 关闭主窗口确认弹窗回传给主进程的决策载荷。 */
export interface DesktopClosePromptDecision {
  readonly action: 'tray' | 'quit' | 'cancel'
  readonly remember: boolean
}

/** 浮岛间隙的有效范围与官方默认值（单位：px），界面固定按默认值投影。 */
export const DESKTOP_ISLAND_GAP_RANGE = Object.freeze({
  minimum: 5,
  maximum: 20,
  default: 8,
})
