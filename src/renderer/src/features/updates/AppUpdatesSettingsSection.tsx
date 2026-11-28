/**
 * 通用设置中的「应用更新」分组：展示当前版本号、在线检测状态、下载进度、版本说明与操作按钮。
 * 运行在 renderer；复用 `useDesktopUpdates` 同步主进程状态，不新增独立设置侧栏分类。
 */

import { Button } from 'antd'
import type { DesktopUpdateState } from '../../platform/contracts.ts'
import { SettingRow, SettingsSection } from '../settings/SettingsPrimitives.tsx'
import {
  computeDownloadPercent,
  formatByteSize,
  useDesktopUpdates,
  type DesktopUpdatesController,
} from './useDesktopUpdates.ts'
import './updates.css'

function describeUpdateStatus(state: DesktopUpdateState): string {
  if (!state.supported) return `当前平台暂无在线安装包（当前版本 ${state.currentVersion}）。`
  if (state.status === 'checking') return '正在检查新版本…'
  if (state.status === 'up-to-date') return `当前已是最新版本（${state.currentVersion}）。`
  if (state.status === 'downloading') return `正在下载 v${state.available?.version ?? ''}…`
  if (state.status === 'verifying') return '正在校验安装包完整性…'
  if (state.status === 'installing') return '正在启动安装程序…'
  if (state.status === 'ready') {
    if (state.platform === 'win32') {
      return `v${state.available?.version ?? ''} 已下载并校验通过，点击立即安装即可覆盖升级。`
    }
    return state.installerOpened
      ? `已打开 v${state.available?.version ?? ''} 安装包，请退出 MyDSH 后拖入 Applications 替换。`
      : `v${state.available?.version ?? ''} 已下载并校验通过，请打开安装包完成替换。`
  }
  if (state.available !== null) {
    return `发现新版本 v${state.available.version}（${formatByteSize(state.available.assetSize)}）。`
  }
  return `当前版本 ${state.currentVersion}。`
}

function resolveReadyInstallLabel(state: DesktopUpdateState): string {
  if (state.platform === 'win32') return '立即安装'
  return state.installerOpened ? '再次打开安装包' : '打开安装包'
}

function UpdateSettingsActions({
  state,
  controller,
}: {
  readonly state: DesktopUpdateState
  readonly controller: DesktopUpdatesController
}) {
  if (!state.supported) return null
  if (state.status === 'checking') {
    return (
      <Button size="small" loading disabled>
        正在检查…
      </Button>
    )
  }
  if (state.status === 'downloading') {
    return (
      <Button
        size="small"
        onClick={() => {
          void controller.cancelDownload()
        }}
      >
        取消下载
      </Button>
    )
  }
  if (state.status === 'verifying' || state.status === 'installing') {
    return (
      <Button size="small" loading disabled>
        {state.status === 'verifying' ? '正在校验…' : '正在安装…'}
      </Button>
    )
  }
  if (state.status === 'ready') {
    const installLabel = resolveReadyInstallLabel(state)
    return (
      <div className="update-settings-actions">
        <Button
          size="small"
          onClick={() => {
            void controller.openExternal()
          }}
        >
          浏览器下载
        </Button>
        <Button
          size="small"
          type="primary"
          onClick={() => {
            void controller.install()
          }}
        >
          {installLabel}
        </Button>
      </div>
    )
  }
  if (state.available !== null) {
    return (
      <div className="update-settings-actions">
        <Button
          size="small"
          onClick={() => {
            void controller.openExternal()
          }}
        >
          浏览器下载
        </Button>
        <Button
          size="small"
          type="primary"
          onClick={() => {
            void controller.download()
          }}
        >
          {state.status === 'error' ? '重试下载' : '下载更新'}
        </Button>
      </div>
    )
  }
  return (
    <Button
      size="small"
      onClick={() => {
        void controller.check()
      }}
    >
      检查更新
    </Button>
  )
}

/** 渲染「通用设置」底部的应用版本检查、下载进度与安装操作区域。 */
export function AppUpdatesSettingsSection() {
  const controller = useDesktopUpdates()
  const { state, actionError } = controller
  if (state === null) return null

  const errorMessage = actionError ?? state.error
  const percent = computeDownloadPercent(state.progress)

  return (
    <SettingsSection
      title="应用更新"
      description="检查 GitHub Releases 公开版本并在应用内下载校验。"
    >
      <SettingRow
        title={`当前版本 ${state.currentVersion}`}
        description={describeUpdateStatus(state)}
      >
        <UpdateSettingsActions state={state} controller={controller} />
      </SettingRow>

      {state.status === 'downloading' && state.progress !== null && (
        <SettingRow title="下载进度" layout="vertical">
          <div className="update-settings-progress">
            <div
              className="update-progress-track"
              role="progressbar"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="设置页更新下载进度"
            >
              <div className="update-progress-fill" style={{ width: `${String(percent)}%` }} />
            </div>
            <div className="update-progress-meta">
              <span>
                {formatByteSize(state.progress.receivedBytes)} /{' '}
                {formatByteSize(state.progress.totalBytes)}
              </span>
              <span>{percent}%</span>
            </div>
          </div>
        </SettingRow>
      )}

      {errorMessage !== null && errorMessage !== '' && (
        <SettingRow title="更新异常" warning layout="vertical">
          <p className="update-settings-error" role="alert">
            {errorMessage}
          </p>
        </SettingRow>
      )}

      {state.available !== null && state.available.releaseNotes !== '' && (
        <SettingRow title={`v${state.available.version} 版本说明`} layout="vertical">
          <pre className="update-settings-notes">{state.available.releaseNotes}</pre>
        </SettingRow>
      )}
    </SettingsSection>
  )
}
