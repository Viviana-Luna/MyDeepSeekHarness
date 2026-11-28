/**
 * 应用更新渲染进程订阅 Hook：封装桌面更新状态同步、进度百分比计算与操作错误收敛。
 * 运行在 renderer；挂载时订阅主进程更新通道，卸载时自动释放监听，不直接发起网络请求。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DesktopUpdateDownloadProgress,
  DesktopUpdatesApi,
  DesktopUpdateState,
} from '../../platform/contracts.ts'

/** `useDesktopUpdates` 返回的状态快照与受控操作入口。 */
export interface DesktopUpdatesController {
  readonly state: DesktopUpdateState | null
  readonly actionError: string | null
  readonly clearActionError: () => void
  readonly check: () => Promise<void>
  readonly download: () => Promise<void>
  readonly cancelDownload: () => Promise<void>
  readonly install: () => Promise<void>
  readonly openExternal: () => Promise<void>
  readonly dismiss: () => Promise<void>
}

function readUpdatesBridge(): DesktopUpdatesApi | undefined {
  return window.dshDesktop?.updates
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const stripped = error.message.replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u,
    '',
  )
  return stripped.trim() === '' ? fallback : stripped
}

/** 将字节大小格式化为适合界面展示的 KB 或 MB 文本。 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const megabytes = bytes / (1024 * 1024)
  if (megabytes >= 1) return `${megabytes.toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 根据已接收字节与总字节数计算 0 到 100 之间的下载进度百分比。 */
export function computeDownloadPercent(progress: DesktopUpdateDownloadProgress | null): number {
  if (progress === null || progress.totalBytes <= 0) return 0
  return Math.max(
    0,
    Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100)),
  )
}

function useDesktopUpdatesSubscription() {
  const [state, setState] = useState<DesktopUpdateState | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const revisionRef = useRef(0)

  useEffect(() => {
    const api = readUpdatesBridge()
    if (api === undefined) return
    let active = true
    const startRevision = revisionRef.current
    const unsubscribe = api.onChanged(snapshot => {
      if (!active) return
      revisionRef.current += 1
      setState(snapshot)
      setActionError(null)
    })
    void api
      .read()
      .then(snapshot => {
        if (active && revisionRef.current === startRevision) setState(snapshot)
      })
      .catch(() => {})
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  return { state, setState, actionError, setActionError, revisionRef }
}

/**
 * 订阅桌面端应用更新状态并提供检查、下载、取消、安装与浏览器兜底动作。
 * 若当前桌面桥未提供 `updates` 能力（如早期测试桩），`state` 为 `null`。
 */
export function useDesktopUpdates(): DesktopUpdatesController {
  const { state, setState, actionError, setActionError, revisionRef } =
    useDesktopUpdatesSubscription()

  const runStateAction = useCallback(
    async (invoke: (api: DesktopUpdatesApi) => Promise<DesktopUpdateState>, fallback: string) => {
      const api = readUpdatesBridge()
      if (api === undefined) return
      const requestRevision = ++revisionRef.current
      setActionError(null)
      try {
        const next = await invoke(api)
        if (revisionRef.current === requestRevision) setState(next)
      } catch (error) {
        setActionError(extractErrorMessage(error, fallback))
      }
    },
    [revisionRef, setActionError, setState],
  )

  const clearActionError = useCallback(() => {
    setActionError(null)
  }, [setActionError])

  const openExternal = useCallback(async () => {
    const api = readUpdatesBridge()
    if (api === undefined) return
    setActionError(null)
    try {
      await api.openExternal()
    } catch (error) {
      setActionError(extractErrorMessage(error, '无法在浏览器中打开下载链接。'))
    }
  }, [setActionError])

  return {
    state,
    actionError,
    clearActionError,
    check: useCallback(
      () => runStateAction(api => api.check(), '检查更新失败，请稍后重试。'),
      [runStateAction],
    ),
    download: useCallback(
      () => runStateAction(api => api.download(), '下载更新失败，请稍后重试。'),
      [runStateAction],
    ),
    cancelDownload: useCallback(
      () => runStateAction(api => api.cancelDownload(), '取消下载失败。'),
      [runStateAction],
    ),
    install: useCallback(
      () => runStateAction(api => api.install(), '启动安装失败，请尝试手动打开安装包。'),
      [runStateAction],
    ),
    openExternal,
    dismiss: useCallback(
      () => runStateAction(api => api.dismiss(), '关闭更新提示失败。'),
      [runStateAction],
    ),
  }
}
