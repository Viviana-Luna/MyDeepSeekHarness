/**
 * 工作台窗口几何状态同步与传统三键控件：
 * 提供常驻窗口状态订阅器（驱动圆角、最大化、全屏与 Windows 矢量裁剪变量同步），
 * 以及 Windows 启动画面沿用的传统三键组件。
 * 运行在 renderer；持有模块级受限 `window.dshDesktop.window` 监听，在所有订阅方卸载后自动释放。
 */
import { useEffect, useState } from 'react'
import {
  windowClipStyle,
  type DesktopWindowAction,
  type DesktopWindowState,
} from '../../../../shared/window.ts'
import '../../styles/window-controls.css'

/** 共享窗口能力与几何状态快照；供顶栏三键胶囊与根状态同步订阅。 */
export interface SharedWindowSnapshot {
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

/** 订阅窗口能力、最大化与全屏状态的共享 Hook；仅在存在订阅方时持有 IPC 监听。 */
export function useSharedWindowState(): SharedWindowSnapshot {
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
 * 常驻窗口状态同步器：挂载在工作台根部，持续同步窗口圆角、合成材质、最大化与全屏状态。
 */
export function WindowStateSync(): null {
  useSharedWindowState()
  return null
}

/**
 * Windows 传统三键窗口控制组：保留给独立启动小窗或兼容挂载使用；工作台主界面使用右上角液态玻璃胶囊。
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
