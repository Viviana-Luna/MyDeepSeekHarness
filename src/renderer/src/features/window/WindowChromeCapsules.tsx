/**
 * 顶栏两端常驻的平台窗口控制胶囊：
 * - Windows：窗口右上角液态玻璃三键胶囊（最小化、最大化/还原/退出全屏、关闭）；
 * - macOS：左侧栏收起或超窄视口时在顶行最左端渲染与标签栏同源的红绿灯液态玻璃底托胶囊（原生红绿灯浮于其上）。
 * 运行在 renderer；复用 `WindowControls.tsx` 的共享窗口状态订阅，不持有额外 IPC 监听。
 */
import { useState } from 'react'
import { resolveBrowserPlatform } from '../../../../shared/shortcuts.ts'
import type { DesktopWindowAction } from '../../../../shared/window.ts'
import { useSharedWindowState } from './WindowControls.tsx'
import '../../styles/window-controls.css'

function resolveWindowPlatform(statePlatform: string | undefined): string {
  if (statePlatform === 'darwin' || statePlatform === 'win32') return statePlatform
  if (typeof document !== 'undefined') {
    const datasetPlatform = document.documentElement.dataset.platform
    if (datasetPlatform === 'darwin' || datasetPlatform === 'win32') return datasetPlatform
  }
  return resolveBrowserPlatform()
}

/**
 * Windows 窗口右上角液态玻璃三键胶囊：常驻于工作台顶行右端，单标签收起标签页时仍保留可见与可交互。
 */
export function WindowControlsCapsule() {
  const { state, readError } = useSharedWindowState()
  const [actionError, setActionError] = useState('')
  if (resolveWindowPlatform(state?.platform) !== 'win32') return null

  const error = actionError || readError
  const isFullscreen = state?.fullscreen === true
  const isMaximized = state?.maximized === true
  const middleAction: DesktopWindowAction = isFullscreen ? 'toggle-fullscreen' : 'toggle-maximize'
  let middleLabel = '最大化窗口'
  if (isFullscreen) middleLabel = '退出全屏'
  else if (isMaximized) middleLabel = '还原窗口'

  const act = (action: DesktopWindowAction) => {
    setActionError('')
    void window.dshDesktop?.window?.act(action).catch(() => {
      setActionError('窗口操作失败，请重试')
    })
  }

  return (
    <div
      className="window-controls-capsule"
      data-window-controls-capsule="true"
      role="group"
      aria-label="窗口控制"
    >
      <button
        type="button"
        className="window-controls-capsule__button"
        data-window-action="minimize"
        aria-label="最小化窗口"
        title="最小化窗口"
        disabled={state?.minimizable !== true}
        onClick={() => {
          act('minimize')
        }}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2 6.5h8" />
        </svg>
      </button>
      <button
        type="button"
        className="window-controls-capsule__button"
        data-window-action={middleAction}
        aria-label={middleLabel}
        title={middleLabel}
        disabled={!isFullscreen && state?.maximizable !== true}
        onClick={() => {
          act(middleAction)
        }}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          {isMaximized || isFullscreen ? (
            <path d="M3.75 3.75v-1.75h6.25v6.25h-1.75m-6.25-4.5h6.25v6.25h-6.25z" />
          ) : (
            <path d="M2 2h8v8h-8z" />
          )}
        </svg>
      </button>
      <button
        type="button"
        className="window-controls-capsule__button"
        data-window-action="close"
        aria-label="关闭窗口"
        title="关闭窗口"
        onClick={() => {
          act('close')
        }}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="m2.25 2.25 7.5 7.5m0-7.5-7.5 7.5" />
        </svg>
      </button>
      {error !== '' && (
        <span className="window-control-error window-control-error--capsule" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}

/**
 * macOS 顶行左上角原生红绿灯液态玻璃底托胶囊：
 * 仅在侧栏收起或超窄视口（且非全屏）时显示，为浮于其上的原生红绿灯提供与标签栏一致的 Safari 胶囊视觉锚点与避让占位。
 */
export function MacTrafficLightCapsule({
  navigationCollapsed,
}: {
  /** 当前左侧栏是否处于收起态；展开态时红绿灯直接落在侧栏顶行左端。 */
  readonly navigationCollapsed: boolean
}) {
  const { state } = useSharedWindowState()
  if (resolveWindowPlatform(state?.platform) !== 'darwin') return null
  if (state?.fullscreen === true) return null
  return (
    <div
      className="mac-traffic-light-capsule"
      data-mac-traffic-light-capsule="true"
      data-navigation-collapsed={navigationCollapsed ? 'true' : undefined}
      aria-hidden="true"
    />
  )
}
