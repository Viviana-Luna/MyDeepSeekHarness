/**
 * 桌面外观与交互偏好共享契约。
 *
 * 在主进程配置校验与 renderer 外观系统之间复用纯值常量、枚举范围与联合类型。
 * 本模块不依赖任何 UI 框架，也不持有需要释放的资源。
 */

/** 桌面界面主题配色模式清单。 */
export const DESKTOP_COLOR_SCHEMES = ['system', 'light', 'dark'] as const

/** 桌面界面主题配色模式类型。 */
export type DesktopColorScheme = (typeof DESKTOP_COLOR_SCHEMES)[number]

/** 历史画布配色选项清单，保留用于兼容解析旧版桌面配置。 */
export const DESKTOP_CANVAS_COLOR_SCHEMES = ['follow-interface', 'light', 'dark'] as const

/** 历史画布配色模式类型。 */
export type DesktopCanvasColorScheme = (typeof DESKTOP_CANVAS_COLOR_SCHEMES)[number]

/** 内置桌面画布预设清单：精简为高密度涂鸦暗纹（深海极光）与纯净纯色两项。 */
export const DESKTOP_CANVAS_PRESETS = ['aurora', 'clean'] as const

/** 内置桌面画布预设标识类型。 */
export type DesktopCanvasPreset = (typeof DESKTOP_CANVAS_PRESETS)[number]

/** 桌面默认选用的内置画布预设。 */
export const DEFAULT_DESKTOP_CANVAS_PRESET: DesktopCanvasPreset = 'aurora'

/** 空会话引导区在对话画布中的可选对齐位置。 */
export const DESKTOP_EMPTY_CONVERSATION_POSITIONS = ['center', 'bottom'] as const

/** 空会话引导区位置类型：居中排布或贴近底部输入区以避免遮挡壁纸主体。 */
export type DesktopEmptyConversationPosition = (typeof DESKTOP_EMPTY_CONVERSATION_POSITIONS)[number]

/** 空会话引导区默认对齐位置。 */
export const DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION: DesktopEmptyConversationPosition =
  'center'

/** 桌面界面可选字体族预设清单。 */
export const DESKTOP_FONT_FAMILIES = ['system', 'humanist', 'monospace'] as const

/** 桌面界面字体族预设类型。 */
export type DesktopFontFamily = (typeof DESKTOP_FONT_FAMILIES)[number]

/** 桌面界面正文字号的合法上下限与默认值（单位：px）。 */
export const DESKTOP_FONT_SIZE_RANGE = Object.freeze({
  minimum: 11,
  maximum: 18,
  default: 12,
})

/** 历史代码编辑器字号范围，保留以兼容旧配置读取。 */
export const DESKTOP_EDITOR_FONT_SIZE_RANGE = Object.freeze({
  minimum: 11,
  maximum: 18,
  default: 13,
})

/** 历史代码编辑器行高档位清单，保留以兼容旧配置读取。 */
export const DESKTOP_EDITOR_LINE_HEIGHTS = ['compact', 'standard', 'relaxed'] as const

/** 历史代码编辑器行高档位类型。 */
export type DesktopEditorLineHeight = (typeof DESKTOP_EDITOR_LINE_HEIGHTS)[number]

/** 历史代码编辑器行高档位对应的数值倍距映射。 */
export const DESKTOP_EDITOR_LINE_HEIGHT_VALUES: Readonly<Record<DesktopEditorLineHeight, number>> =
  Object.freeze({
    compact: 1.4,
    standard: 1.55,
    relaxed: 1.7,
  })

/** 浮岛间距有效范围与标准默认值（单位：px）。 */
export const DESKTOP_ISLAND_GAP_RANGE = Object.freeze({
  minimum: 5,
  maximum: 20,
  default: 8,
})

/** Markdown 文件打开时的默认视图模式清单。 */
export const DESKTOP_MARKDOWN_DEFAULT_VIEWS = ['preview', 'source'] as const

/** Markdown 文件默认展示视图类型。 */
export type DesktopMarkdownDefaultView = (typeof DESKTOP_MARKDOWN_DEFAULT_VIEWS)[number]

/** 点击主窗口关闭按钮时的处理策略清单。 */
export const DESKTOP_CLOSE_BEHAVIORS = ['ask', 'tray', 'quit'] as const

/** 主窗口关闭处理策略类型。 */
export type DesktopCloseBehavior = (typeof DESKTOP_CLOSE_BEHAVIORS)[number]

/** 系统原生通知发送策略清单。 */
export const DESKTOP_OS_NOTIFICATION_MODES = ['background', 'always', 'off'] as const

/** 系统原生通知发送策略类型。 */
export type DesktopOsNotificationMode = (typeof DESKTOP_OS_NOTIFICATION_MODES)[number]

/** 应用内通知浮层的可选停靠位置清单。 */
export const DESKTOP_TOAST_POSITIONS = ['top-left', 'top-center', 'top-right'] as const

/** 应用内通知浮层停靠位置类型。 */
export type DesktopToastPosition = (typeof DESKTOP_TOAST_POSITIONS)[number]

/** 应用内通知浮层默认停靠位置。 */
export const DEFAULT_DESKTOP_TOAST_POSITION: DesktopToastPosition = 'top-right'

/** 用户在关闭主窗口确认弹窗中作出的选择结果。 */
export interface DesktopClosePromptDecision {
  readonly action: 'tray' | 'quit' | 'cancel'
  readonly remember: boolean
}
