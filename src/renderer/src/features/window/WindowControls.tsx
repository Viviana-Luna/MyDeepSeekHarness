/**
 * 窗口状态共享订阅器与传统 Windows 三键窗口控件：
 * 维护窗口几何、圆角、合成材质与最大化/全屏状态的单例订阅，同步根元素样式与属性，
 * 并为独立启动画面或兼容入口提供传统三键窗口控制组件。
 * 运行在 renderer；仅在存在活跃订阅方时持有 `window.dshDesktop.window` 监听与 `resize` 监听，全部卸载后自动释放。
 */
import { useEffect, useState } from 'react'
import {
  windowClipStyle,
  type DesktopWindowAction,
  type DesktopWindowState,
} from '../../../../shared/window.ts'
import '../../styles/window-controls.css'

/** 共享窗口能力与几何状态快照，供顶栏控制胶囊与常驻状态同步组件订阅。 */
export interface SharedWindowSnapshot {
  readonly state: DesktopWindowState | null
  readonly readError: string
}

type SnapshotListener = (snapshot: SharedWindowSnapshot) => void

const EMPTY_SNAPSHOT: SharedWindowSnapshot = { state: null, readError: '' }

function syncRootCssProperty(propertyName: string, value: string): void {
  const rootStyle = document.documentElement.style
  if (rootStyle.getPropertyValue(propertyName) !== value) {
    rootStyle.setProperty(propertyName, value)
  }
}

function syncRootDatasetAttribute(attributeKey: string, value: string): void {
  const { dataset } = document.documentElement
  if (dataset[attributeKey] !== value) {
    dataset[attributeKey] = value
  }
}

function syncWindowGeometryToRoot(windowState: DesktopWindowState | null): void {
  if (windowState === null) return
  const bodyRect = document.body.getBoundingClientRect()
  const clipMetrics = windowClipStyle(windowState, {
    width: bodyRect.width,
    height: bodyRect.height,
    scale: window.devicePixelRatio,
  })
  for (const [metricName, pixels] of Object.entries(clipMetrics)) {
    syncRootCssProperty(`--window-clip-${metricName}`, `${String(pixels)}px`)
  }
  const outlineRadius =
    clipMetrics.radius > 0 ? clipMetrics.radius : Math.max(0, windowState.cornerRadius)
  syncRootCssProperty('--window-outline-radius', `${String(outlineRadius)}px`)
}

function syncWindowStateToRoot(windowState: DesktopWindowState): void {
  const isFullscreen = windowState.fullscreen === true
  const isSquareWindow = windowState.maximized || isFullscreen || windowState.cornerRadius <= 0
  syncRootDatasetAttribute('canvasComposition', windowState.canvasComposition)
  syncRootDatasetAttribute('windowMaximized', String(windowState.maximized))
  syncRootDatasetAttribute('windowFullscreen', String(isFullscreen))
  syncRootDatasetAttribute('windowSquare', String(isSquareWindow))
  syncWindowGeometryToRoot(windowState)
}

function createWindowSnapshotHub() {
  let currentSnapshot: SharedWindowSnapshot = EMPTY_SNAPSHOT
  const listeners = new Set<SnapshotListener>()
  let releaseSubscription: (() => void) | null = null

  const publish = (nextSnapshot: SharedWindowSnapshot): void => {
    currentSnapshot = nextSnapshot
    for (const listener of listeners) listener(nextSnapshot)
  }

  const start = (): void => {
    const windowBridge = window.dshDesktop?.window
    if (windowBridge === undefined || releaseSubscription !== null) return
    let mounted = true
    const handleViewportResize = () => {
      if (mounted) syncWindowGeometryToRoot(currentSnapshot.state)
    }
    const handleStateUpdate = (nextState: DesktopWindowState) => {
      if (!mounted) return
      syncWindowStateToRoot(nextState)
      publish({ state: nextState, readError: '' })
    }
    const stopBridgeListener = windowBridge.onChanged(handleStateUpdate)
    window.addEventListener('resize', handleViewportResize)
    void windowBridge.read().then(handleStateUpdate, () => {
      if (!mounted) return
      publish({ ...currentSnapshot, readError: '无法读取窗口状态' })
    })
    releaseSubscription = () => {
      mounted = false
      stopBridgeListener()
      window.removeEventListener('resize', handleViewportResize)
      releaseSubscription = null
    }
  }

  const subscribe = (listener: SnapshotListener): (() => void) => {
    const wasIdle = listeners.size === 0
    listeners.add(listener)
    if (wasIdle) start()
    listener(currentSnapshot)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) {
        releaseSubscription?.()
        currentSnapshot = EMPTY_SNAPSHOT
      }
    }
  }

  return {
    read: (): SharedWindowSnapshot => currentSnapshot,
    subscribe,
  }
}

const windowSnapshotHub = createWindowSnapshotHub()

/** 订阅窗口能力、最大化与全屏状态的共享 Hook；仅在存在活跃订阅方时持有 IPC 监听。 */
export function useSharedWindowState(): SharedWindowSnapshot {
  const [snapshot, setSnapshot] = useState<SharedWindowSnapshot>(() => windowSnapshotHub.read())
  useEffect(() => windowSnapshotHub.subscribe(setSnapshot), [])
  return snapshot
}

/** 常驻窗口状态同步器：挂载在工作台根部，持续同步窗口圆角、合成材质、最大化与全屏状态。 */
export function WindowStateSync(): null {
  useSharedWindowState()
  return null
}

function MaximizeToggleIcon({ maximized }: { readonly maximized: boolean }) {
  const pathData = maximized ? 'M3.5 3.5v-2h7v7h-2m-7-5h7v7h-7z' : 'M1.5 1.5h9v9h-9z'
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <path d={pathData} />
    </svg>
  )
}

/** Windows 传统三键窗口控制组：保留给独立启动小窗或兼容挂载使用；工作台主界面使用右上角液态玻璃胶囊。 */
export function WindowControls() {
  const { state, readError } = useSharedWindowState()
  const [actionError, setActionError] = useState('')
  if (document.documentElement.dataset.platform !== 'win32') return null

  const displayedError = actionError || readError
  const isMaximized = state?.maximized === true
  const maximizeTitle = isMaximized ? '还原窗口' : '最大化窗口'

  const triggerWindowAction = (action: DesktopWindowAction) => {
    setActionError('')
    void window.dshDesktop?.window?.act(action).catch(() => {
      setActionError('窗口操作失败，请重试')
    })
  }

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
            triggerWindowAction('minimize')
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M1 6.5h10" />
          </svg>
        </button>
        <button
          type="button"
          data-window-action="toggle-maximize"
          aria-label={maximizeTitle}
          title={maximizeTitle}
          disabled={state?.maximizable !== true}
          onClick={() => {
            triggerWindowAction('toggle-maximize')
          }}
        >
          <MaximizeToggleIcon maximized={isMaximized} />
        </button>
        <button
          type="button"
          data-window-action="close"
          aria-label="关闭窗口"
          title="关闭窗口"
          onClick={() => {
            triggerWindowAction('close')
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="m1.5 1.5 9 9m0-9-9 9" />
          </svg>
        </button>
      </div>
      {displayedError !== '' && (
        <span className="window-control-error" role="alert">
          {displayedError}
        </span>
      )}
    </div>
  )
}
