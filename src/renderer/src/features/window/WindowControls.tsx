/**
 * 工作台左上角应用菜单式窗口控制与窗口几何状态同步：
 * 提供常驻窗口状态订阅器、macOS 与 Windows 共用的左上角毛玻璃窗口菜单按钮，以及 Windows 启动画面沿用的传统三键组件。
 * 运行在 renderer；持有模块级受限 `window.dshDesktop.window` 监听，在所有订阅方卸载后自动释放。
 */
import {
  Copy,
  Globe,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Power,
  Settings,
  Square,
  TerminalSquare,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  formatShortcutDisplay,
  resolveBrowserPlatform,
  resolveShortcut,
  type DesktopShortcutOverrides,
  type ShortcutActionId,
} from '../../../../shared/shortcuts.ts'
import {
  windowClipStyle,
  type DesktopWindowAction,
  type DesktopWindowState,
} from '../../../../shared/window.ts'
import type {
  CreatableWorkTabItem,
  CreatableWorkTabKind,
} from '../workspace-tabs/useTabCreateActions.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import '../../styles/window-controls.css'

interface SharedWindowSnapshot {
  readonly state: DesktopWindowState | null
  readonly readError: string
}

let sharedSnapshot: SharedWindowSnapshot = { state: null, readError: '' }
const snapshotListeners = new Set<(snapshot: SharedWindowSnapshot) => void>()
let subscriberCount = 0
let stopSharedSubscription: (() => void) | null = null

function notifySnapshotListeners(): void {
  for (const listener of snapshotListeners) listener(sharedSnapshot)
}

function setRootStyleIfChanged(name: string, value: string): void {
  const root = document.documentElement
  if (root.style.getPropertyValue(name) !== value) {
    root.style.setProperty(name, value)
  }
}

function setRootDatasetIfChanged(key: string, value: string): void {
  const root = document.documentElement
  if (root.dataset[key] !== value) {
    root.dataset[key] = value
  }
}

function applyWindowClipToRoot(value: DesktopWindowState | null): void {
  if (value === null) return
  const bounds = document.body.getBoundingClientRect()
  const clip = windowClipStyle(value, {
    width: bounds.width,
    height: bounds.height,
    scale: window.devicePixelRatio,
  })
  for (const [key, pixel] of Object.entries(clip)) {
    setRootStyleIfChanged(`--window-clip-${key}`, `${String(pixel)}px`)
  }
  const outlineRadius = clip.radius > 0 ? clip.radius : Math.max(0, value.cornerRadius)
  setRootStyleIfChanged('--window-outline-radius', `${String(outlineRadius)}px`)
}

function startSharedWindowSubscription(): void {
  const api = window.dshDesktop?.window
  if (api === undefined || stopSharedSubscription !== null) return
  let active = true
  const refreshClip = () => {
    if (active) applyWindowClipToRoot(sharedSnapshot.state)
  }
  const update = (value: DesktopWindowState) => {
    if (!active) return
    sharedSnapshot = { state: value, readError: '' }
    setRootDatasetIfChanged('canvasComposition', value.canvasComposition)
    setRootDatasetIfChanged('windowMaximized', String(value.maximized))
    setRootDatasetIfChanged('windowFullscreen', String(value.fullscreen === true))
    setRootDatasetIfChanged(
      'windowSquare',
      String(value.maximized || value.fullscreen === true || value.cornerRadius <= 0),
    )
    applyWindowClipToRoot(value)
    notifySnapshotListeners()
  }
  const stopApi = api.onChanged(update)
  window.addEventListener('resize', refreshClip)
  void api.read().then(update, () => {
    if (!active) return
    sharedSnapshot = { ...sharedSnapshot, readError: '无法读取窗口状态' }
    notifySnapshotListeners()
  })
  stopSharedSubscription = () => {
    active = false
    stopApi()
    window.removeEventListener('resize', refreshClip)
    stopSharedSubscription = null
  }
}

function useSharedWindowState(): SharedWindowSnapshot {
  const [snapshot, setSnapshot] = useState<SharedWindowSnapshot>(sharedSnapshot)
  useEffect(() => {
    snapshotListeners.add(setSnapshot)
    subscriberCount += 1
    if (subscriberCount === 1) startSharedWindowSubscription()
    setSnapshot(sharedSnapshot)
    return () => {
      snapshotListeners.delete(setSnapshot)
      subscriberCount = Math.max(0, subscriberCount - 1)
      if (subscriberCount === 0) {
        stopSharedSubscription?.()
        sharedSnapshot = { state: null, readError: '' }
      }
    }
  }, [])
  return snapshot
}

/**
 * 常驻窗口状态同步器：挂载在工作台根部，保证窗口控制入口随侧栏展开/收起切换挂载位置时不中断状态同步。
 */
export function WindowStateSync(): null {
  useSharedWindowState()
  return null
}

/** 收口至左上角开关菜单的工作标签新建与平铺动作。 */
export interface WindowMenuTabActions {
  readonly items: readonly CreatableWorkTabItem[]
  readonly onCreateTab: (kind: CreatableWorkTabKind) => void
  readonly onOpenOverview?: (() => void) | undefined
  readonly overviewDisabled?: boolean | undefined
}

/** 左上角窗口菜单按钮参数。 */
export interface WindowMenuButtonProps {
  /** 附加样式类名，用于在收起后的窄模式栏中匹配按钮尺寸。 */
  readonly className?: string | undefined
  /** 从开关菜单直接创建新标签或打开标签平铺总览的动作集合。 */
  readonly tabActions?: WindowMenuTabActions | undefined
  /** 当前自定义快捷键覆写映射，用于在菜单项右侧渲染实时按键提示。 */
  readonly shortcuts?: DesktopShortcutOverrides | undefined
  /** 从窗口菜单快速打开应用设置的回调。 */
  readonly onOpenSettings?: (() => void) | undefined
}

function renderCreatableTabIcon(kind: CreatableWorkTabKind) {
  if (kind === 'terminal') return <TerminalSquare size={15} aria-hidden="true" />
  if (kind === 'browser') return <Globe size={15} aria-hidden="true" />
  return <MessageSquare size={15} aria-hidden="true" />
}

function shortcutLabel(
  actionId: ShortcutActionId,
  shortcuts: DesktopShortcutOverrides | undefined,
  platform: string,
): string {
  return formatShortcutDisplay(resolveShortcut(actionId, shortcuts, platform), platform)
}

function creatableTabShortcutId(kind: CreatableWorkTabKind): ShortcutActionId {
  if (kind === 'terminal') return 'newTerminal'
  if (kind === 'browser') return 'newBrowser'
  return 'newSession'
}

function WindowMenuTabSection({
  tabActions,
  platform,
  shortcuts,
  onDismiss,
}: {
  readonly tabActions: WindowMenuTabActions
  readonly platform: string
  readonly shortcuts: DesktopShortcutOverrides | undefined
  readonly onDismiss: () => void
}) {
  const overviewShortcut = shortcutLabel('tabOverview', shortcuts, platform)
  return (
    <>
      {tabActions.items.map(item => {
        const hint = shortcutLabel(creatableTabShortcutId(item.key), shortcuts, platform)
        return (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            data-window-tab-action={`new-${item.key}`}
            aria-label={item.label}
            disabled={item.disabled}
            onClick={() => {
              onDismiss()
              tabActions.onCreateTab(item.key)
            }}
          >
            {renderCreatableTabIcon(item.key)}
            <span>{item.label}</span>
            {hint !== '' && <kbd className="window-app-menu__shortcut">{hint}</kbd>}
          </button>
        )
      })}
      {tabActions.onOpenOverview !== undefined && (
        <button
          type="button"
          role="menuitem"
          data-window-tab-action="overview"
          aria-label="平铺选择标签"
          disabled={tabActions.overviewDisabled}
          onClick={() => {
            onDismiss()
            tabActions.onOpenOverview?.()
          }}
        >
          <LayoutGrid size={15} aria-hidden="true" />
          <span>平铺选择标签</span>
          {overviewShortcut !== '' && (
            <kbd className="window-app-menu__shortcut">{overviewShortcut}</kbd>
          )}
        </button>
      )}
      <hr />
    </>
  )
}

function WindowMenuSystemSection({
  state,
  platform,
  shortcuts,
  onRunAction,
  onOpenSettings,
  onDismiss,
}: {
  readonly state: DesktopWindowState | null
  readonly platform: string
  readonly shortcuts: DesktopShortcutOverrides | undefined
  readonly onRunAction: (action: DesktopWindowAction) => void
  readonly onOpenSettings?: (() => void) | undefined
  readonly onDismiss: () => void
}) {
  const isMaximized = state?.maximized === true
  const isFullscreen = state?.fullscreen === true
  const maximizeLabel = isMaximized ? '还原窗口' : '最大化窗口'
  const fullscreenLabel = isFullscreen ? '退出全屏' : '进入全屏'
  const fullscreenShortcut = shortcutLabel('toggleFullscreen', shortcuts, platform)
  const settingsShortcut = shortcutLabel('openSettings', shortcuts, platform)
  const closeShortcut = shortcutLabel('closeWindow', shortcuts, platform)
  return (
    <>
      <button
        type="button"
        role="menuitem"
        data-window-action="toggle-fullscreen"
        aria-label={fullscreenLabel}
        onClick={() => {
          onRunAction('toggle-fullscreen')
        }}
      >
        {isFullscreen ? (
          <Minimize2 size={15} aria-hidden="true" />
        ) : (
          <Maximize2 size={15} aria-hidden="true" />
        )}
        <span>{fullscreenLabel}</span>
        {fullscreenShortcut !== '' && (
          <kbd className="window-app-menu__shortcut">{fullscreenShortcut}</kbd>
        )}
      </button>
      <button
        type="button"
        role="menuitem"
        data-window-action="toggle-maximize"
        aria-label={maximizeLabel}
        disabled={state?.maximizable !== true}
        onClick={() => {
          onRunAction('toggle-maximize')
        }}
      >
        {isMaximized ? (
          <Copy size={14} aria-hidden="true" />
        ) : (
          <Square size={14} aria-hidden="true" />
        )}
        <span>{maximizeLabel}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        data-window-action="minimize"
        aria-label="最小化窗口"
        disabled={state?.minimizable !== true}
        onClick={() => {
          onRunAction('minimize')
        }}
      >
        <Minus size={15} aria-hidden="true" />
        <span>最小化窗口</span>
      </button>
      {onOpenSettings !== undefined && (
        <>
          <hr />
          <button
            type="button"
            role="menuitem"
            data-window-action="open-settings"
            aria-label="应用设置"
            onClick={() => {
              onDismiss()
              onOpenSettings()
            }}
          >
            <Settings size={15} aria-hidden="true" />
            <span>应用设置</span>
            {settingsShortcut !== '' && (
              <kbd className="window-app-menu__shortcut">{settingsShortcut}</kbd>
            )}
          </button>
        </>
      )}
      <hr />
      <button
        type="button"
        role="menuitem"
        data-window-action="close"
        aria-label="关闭窗口"
        className="window-app-menu__danger"
        onClick={() => {
          onRunAction('close')
        }}
      >
        <Power size={15} aria-hidden="true" />
        <span>关闭窗口</span>
        {closeShortcut !== '' && <kbd className="window-app-menu__shortcut">{closeShortcut}</kbd>}
      </button>
    </>
  )
}

const WINDOW_MENU_HOVER_OPEN_MS = 1_000
const WINDOW_MENU_HOVER_CLOSE_MS = 260

function useWindowMenuHover(params: {
  readonly open: boolean
  readonly onHoverOpen: () => void
  readonly onHoverClose: () => void
}) {
  const { open, onHoverOpen, onHoverClose } = params
  const openSourceRef = useRef<'hover' | 'click' | null>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
  }, [])

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const clearAllTimers = useCallback(() => {
    clearOpenTimer()
    clearCloseTimer()
  }, [clearCloseTimer, clearOpenTimer])

  const scheduleHoverClose = useCallback(() => {
    if (!open || openSourceRef.current !== 'hover') return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      openSourceRef.current = null
      onHoverClose()
    }, WINDOW_MENU_HOVER_CLOSE_MS)
  }, [clearCloseTimer, onHoverClose, open])

  const handleTriggerPointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === 'touch') return
      clearCloseTimer()
      if (open) return
      clearOpenTimer()
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null
        openSourceRef.current = 'hover'
        onHoverOpen()
      }, WINDOW_MENU_HOVER_OPEN_MS)
    },
    [clearCloseTimer, clearOpenTimer, onHoverOpen, open],
  )

  const handleTriggerPointerLeave = useCallback(() => {
    clearOpenTimer()
    scheduleHoverClose()
  }, [clearOpenTimer, scheduleHoverClose])

  const handleMenuPointerEnter = useCallback(() => {
    clearCloseTimer()
  }, [clearCloseTimer])

  const handleMenuPointerLeave = useCallback(() => {
    scheduleHoverClose()
  }, [scheduleHoverClose])

  const resetSource = useCallback(() => {
    clearAllTimers()
    openSourceRef.current = null
  }, [clearAllTimers])

  const markClickOpen = useCallback(() => {
    clearAllTimers()
    openSourceRef.current = 'click'
  }, [clearAllTimers])

  useEffect(() => clearAllTimers, [clearAllTimers])

  return {
    handleTriggerPointerEnter,
    handleTriggerPointerLeave,
    handleMenuPointerEnter,
    handleMenuPointerLeave,
    resetSource,
    markClickOpen,
  }
}

/**
 * macOS 与 Windows 共用的工作台左上角开关式应用与窗口控制入口：
 * 支持悬停 1 秒自动展开或点击立即切换圆角毛玻璃面板，集中提供新建工作标签、平铺选择标签、进入/退出全屏、最大化/还原、最小化、应用设置与关闭窗口。
 */
export function WindowMenuButton({
  className,
  tabActions,
  shortcuts,
  onOpenSettings,
}: WindowMenuButtonProps) {
  const { state, readError } = useSharedWindowState()
  const [open, setOpen] = useState(false)
  const [focusOnOpen, setFocusOnOpen] = useState(false)
  const [actionError, setActionError] = useState('')
  const anchorRef = useRef<HTMLButtonElement>(null)
  const openByHover = useCallback(() => {
    setFocusOnOpen(false)
    setOpen(true)
  }, [])
  const closeMenu = useCallback(() => {
    setOpen(false)
  }, [])
  const hover = useWindowMenuHover({
    open,
    onHoverOpen: openByHover,
    onHoverClose: closeMenu,
  })
  const { resetSource } = hover
  const dismiss = useCallback(() => {
    resetSource()
    setOpen(false)
  }, [resetSource])

  const platform = resolveBrowserPlatform()
  const error = actionError || readError
  const triggerClassName = className ? `window-menu-trigger ${className}` : 'window-menu-trigger'

  const runAction = (action: DesktopWindowAction) => {
    setActionError('')
    dismiss()
    void window.dshDesktop?.window?.act(action).catch(() => {
      setActionError('窗口操作失败，请重试')
    })
  }

  return (
    <>
      <ElasticPress>
        <button
          ref={anchorRef}
          type="button"
          data-window-menu-trigger="true"
          className={triggerClassName}
          aria-label="窗口菜单"
          title={open ? undefined : '窗口开关菜单'}
          aria-haspopup="menu"
          aria-expanded={open}
          onPointerEnter={hover.handleTriggerPointerEnter}
          onPointerLeave={hover.handleTriggerPointerLeave}
          onClick={event => {
            if (open) {
              dismiss()
              return
            }
            hover.markClickOpen()
            setFocusOnOpen(event.detail === 0)
            setOpen(true)
          }}
        >
          <Power
            size={14}
            strokeWidth={2.3}
            aria-hidden="true"
            className="window-menu-trigger__glyph"
          />
        </button>
      </ElasticPress>
      <AnchoredMenu
        open={open}
        anchorRef={anchorRef}
        align="start"
        side="bottom"
        motion="morph"
        focusOnOpen={focusOnOpen}
        className="window-app-menu"
        label="窗口菜单"
        onPointerEnter={hover.handleMenuPointerEnter}
        onPointerLeave={hover.handleMenuPointerLeave}
        onDismiss={dismiss}
      >
        {tabActions !== undefined && (
          <WindowMenuTabSection
            tabActions={tabActions}
            platform={platform}
            shortcuts={shortcuts}
            onDismiss={dismiss}
          />
        )}
        <WindowMenuSystemSection
          state={state}
          platform={platform}
          shortcuts={shortcuts}
          onRunAction={runAction}
          onOpenSettings={onOpenSettings}
          onDismiss={dismiss}
        />
      </AnchoredMenu>
      {error !== '' && (
        <span className="window-control-error" role="alert">
          {error}
        </span>
      )}
    </>
  )
}

/**
 * Windows 传统三键窗口控制组：保留给独立启动小窗或兼容挂载使用；工作台主界面统一采用 `WindowMenuButton`。
 */
export function WindowControls() {
  const { state, readError } = useSharedWindowState()
  const [actionError, setActionError] = useState('')
  if (document.documentElement.dataset.platform !== 'win32') return null
  const error = actionError || readError
  const act = (action: DesktopWindowAction) => {
    setActionError('')
    void window.dshDesktop?.window?.act(action).catch(() => {
      setActionError('窗口操作失败，请重试')
    })
  }
  const maximizeLabel = state?.maximized === true ? '还原窗口' : '最大化窗口'
  return (
    <div className="windows-chrome">
      <div className="window-controls" role="group" aria-label="窗口控制">
        <button
          type="button"
          data-window-action="minimize"
          aria-label="最小化窗口"
          title="最小化窗口"
          disabled={state?.minimizable !== true}
          onClick={() => {
            act('minimize')
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M1 6.5h10" />
          </svg>
        </button>
        <button
          type="button"
          data-window-action="toggle-maximize"
          aria-label={maximizeLabel}
          title={maximizeLabel}
          disabled={state?.maximizable !== true}
          onClick={() => {
            act('toggle-maximize')
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            {state?.maximized === true ? (
              <path d="M3.5 3.5v-2h7v7h-2m-7-5h7v7h-7z" />
            ) : (
              <path d="M1.5 1.5h9v9h-9z" />
            )}
          </svg>
        </button>
        <button
          type="button"
          data-window-action="close"
          aria-label="关闭窗口"
          title="关闭窗口"
          onClick={() => {
            act('close')
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="m1.5 1.5 9 9m0-9-9 9" />
          </svg>
        </button>
      </div>
      {error !== '' && (
        <span className="window-control-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
