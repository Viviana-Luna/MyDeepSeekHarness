/**
 * 跨进程共享的应用更新契约：声明主进程与 renderer 之间的 IPC 通道与只读状态快照类型。
 * 运行在共享契约层；不依赖 Node、Electron 或 React，不持有外部资源。
 */

/** 应用内更新检查、下载、安装与状态推送使用的受控 IPC 通道名。 */
export const DESKTOP_UPDATES_CHANNELS = Object.freeze({
  read: 'dsh-desktop:updates:read',
  check: 'dsh-desktop:updates:check',
  download: 'dsh-desktop:updates:download',
  cancelDownload: 'dsh-desktop:updates:cancel-download',
  install: 'dsh-desktop:updates:install',
  openExternal: 'dsh-desktop:updates:open-external',
  dismiss: 'dsh-desktop:updates:dismiss',
  changed: 'dsh-desktop:updates:changed',
})

/** 已验证的可用发行版信息，只包含受信任的 GitHub Release 安装包元数据。 */
export interface DesktopUpdateInfo {
  readonly version: string
  readonly releaseNotes: string
  readonly downloadUrl: string
  readonly assetName: string
  readonly assetSize: number
  readonly checksumUrl?: string
}

/** 安装包流式下载进度读数（单位：字节）。 */
export interface DesktopUpdateDownloadProgress {
  readonly receivedBytes: number
  readonly totalBytes: number
}

/** 应用内更新状态机所处的生命周期阶段。 */
export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

/** 推送给 renderer 的完整更新状态快照；不暴露本机绝对文件路径。 */
export interface DesktopUpdateState {
  readonly currentVersion: string
  readonly platform: NodeJS.Platform
  readonly supported: boolean
  readonly status: DesktopUpdateStatus
  readonly available: DesktopUpdateInfo | null
  readonly progress: DesktopUpdateDownloadProgress | null
  readonly downloadedFileName: string | null
  readonly installerOpened: boolean
  readonly dismissedVersion: string | null
  readonly error: string | null
  readonly checkedAt: number | null
}
