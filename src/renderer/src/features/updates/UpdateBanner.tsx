/**
 * 工作台应用更新提示浮条：当后台或手动检查发现新版时悬浮于右下角，展示下载进度与安装入口。
 * 运行在 renderer；无活跃更新或已稍后隐藏时返回 null，不占用工作台空间。
 */

import { Button } from 'antd'
import { Download, LoaderCircle, Sparkles, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { DesktopUpdateState } from '../../platform/contracts.ts'
import {
  computeDownloadPercent,
  formatByteSize,
  useDesktopUpdates,
  type DesktopUpdatesController,
} from './useDesktopUpdates.ts'
import './updates.css'

function shouldShowBanner(state: DesktopUpdateState | null, actionError: string | null): boolean {
  if (state === null) return false
  if (
    state.status === 'downloading' ||
    state.status === 'verifying' ||
    state.status === 'installing'
  ) {
    return true
  }
  if (state.available === null) return false
  if (state.dismissedVersion === state.available.version && actionError === null) return false
  return state.status === 'available' || state.status === 'ready' || state.status === 'error'
}

function resolveBannerCopy(
  state: DesktopUpdateState,
  actionError: string | null,
): { title: string; detail: string; isError: boolean } {
  const version = state.available?.version ?? ''
  const errorText = actionError ?? state.error
  if (errorText !== null && errorText !== '') {
    return {
      title: version === '' ? '更新未完成' : `更新到 v${version} 失败`,
      detail: errorText,
      isError: true,
    }
  }
  if (state.status === 'downloading') {
    return {
      title: `正在下载 v${version}`,
      detail: `当前版本为 ${state.currentVersion}。`,
      isError: false,
    }
  }
  if (state.status === 'verifying') {
    return {
      title: `正在校验 v${version}`,
      detail: '正在核对安装包完整性…',
      isError: false,
    }
  }
  if (state.status === 'installing') {
    return {
      title: '正在启动安装程序…',
      detail: '应用即将关闭并打开安装向导。',
      isError: false,
    }
  }
  if (state.status === 'ready') {
    if (state.platform === 'win32') {
      return {
        title: `新版本 v${version} 已就绪`,
        detail: '点击安装后将关闭 MyDSH 并启动安装向导（保留已有数据与配置）。',
        isError: false,
      }
    }
    return {
      title: state.installerOpened ? `已打开 v${version} 安装包` : `新版本 v${version} 已就绪`,
      detail: state.installerOpened
        ? '请退出 MyDSH，并将新版本拖入 Applications 替换旧版。'
        : '点击打开安装包后，退出 MyDSH 并拖入 Applications 替换。',
      isError: false,
    }
  }
  return {
    title: `发现新版本 v${version}`,
    detail: `当前版本 ${state.currentVersion}，可直接下载安装包。`,
    isError: false,
  }
}

function resolveReadyPrimaryLabel(state: DesktopUpdateState): string {
  if (state.platform === 'win32') return '立即安装'
  return state.installerOpened ? '再次打开' : '打开安装包'
}

function BannerActions({
  state,
  isError,
  controller,
}: {
  readonly state: DesktopUpdateState
  readonly isError: boolean
  readonly controller: DesktopUpdatesController
}) {
  if (state.status === 'downloading') {
    return (
      <Button
        size="small"
        onClick={() => {
          void controller.cancelDownload()
        }}
      >
        取消
      </Button>
    )
  }
  if (state.status === 'verifying' || state.status === 'installing') return null
  if (state.status === 'ready') {
    const primaryLabel = resolveReadyPrimaryLabel(state)
    const dismissLabel = state.installerOpened ? '关闭' : '稍后'
    return (
      <>
        <Button
          size="small"
          onClick={() => {
            void controller.dismiss()
          }}
        >
          {dismissLabel}
        </Button>
        <Button
          size="small"
          type="primary"
          onClick={() => {
            void controller.install()
          }}
        >
          {primaryLabel}
        </Button>
      </>
    )
  }
  if (isError || state.status === 'error') {
    return (
      <>
        <Button
          size="small"
          onClick={() => {
            void controller.dismiss()
          }}
        >
          关闭
        </Button>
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
          重试
        </Button>
      </>
    )
  }
  return (
    <>
      <Button
        size="small"
        onClick={() => {
          void controller.dismiss()
        }}
      >
        稍后
      </Button>
      <Button
        size="small"
        type="primary"
        icon={<Download size={13} aria-hidden="true" />}
        onClick={() => {
          void controller.download()
        }}
      >
        下载更新
      </Button>
    </>
  )
}

/** 渲染工作台右下角的应用内更新浮条；没有需要提示的更新状态时返回 null。 */
export function UpdateBanner() {
  const controller = useDesktopUpdates()
  const { state, actionError } = controller
  if (state === null || !shouldShowBanner(state, actionError)) return null

  const { title, detail, isError } = resolveBannerCopy(state, actionError)
  const percent = computeDownloadPercent(state.progress)
  const canDismiss =
    state.status !== 'downloading' && state.status !== 'verifying' && state.status !== 'installing'
  const isSpinning = state.status === 'verifying' || state.status === 'installing'

  const banner = (
    <aside className="update-banner" role="status" aria-live="polite" aria-label="应用更新">
      <div className="update-banner__header">
        <div className="update-banner__heading">
          {isSpinning ? (
            <LoaderCircle className="update-banner__icon spin" size={16} aria-hidden="true" />
          ) : (
            <Sparkles className="update-banner__icon" size={16} aria-hidden="true" />
          )}
          <h2 className="update-banner__title">{title}</h2>
        </div>
        {canDismiss && (
          <button
            type="button"
            className="update-banner__close"
            aria-label="关闭更新提示"
            onClick={() => {
              controller.clearActionError()
              void controller.dismiss()
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      <p
        className={
          isError ? 'update-banner__detail update-banner__detail--error' : 'update-banner__detail'
        }
      >
        {detail}
      </p>

      {state.status === 'downloading' && state.progress !== null && (
        <div className="update-banner__progress">
          <div
            className="update-progress-track"
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="更新下载进度"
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
      )}

      <div className="update-banner__actions">
        <BannerActions state={state} isError={isError} controller={controller} />
      </div>
    </aside>
  )

  return createPortal(banner, document.body)
}
