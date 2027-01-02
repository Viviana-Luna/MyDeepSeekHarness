/**
 * 主窗口系统权限最小白名单守卫：运行在 Electron 主进程，收敛 Session 级别的权限查询与申请。
 * 仅允许已确认的受信任顶层页面写入纯文本剪贴板，其余系统权限一律拒绝；
 * 持有安装到 Session 的两个权限回调，由返回的清理函数负责重置。
 */

import type { Session, WebContents } from 'electron'

const PERMITTED_CLIPBOARD_PERMISSION = 'clipboard-sanitized-write'

/** 单次权限检查或权限申请的标准化上下文。 */
export interface HostPermissionRequest {
  permission: string
  requestingUrl: string | undefined
  currentPageUrl: string | undefined
  isMainFrame: boolean
  trustedWebContents: boolean
}

function hasExactOriginWithoutCredentials(
  rawUrl: string | undefined,
  expectedOrigin: string,
): boolean {
  if (rawUrl === undefined) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.origin === expectedOrigin && parsed.username === '' && parsed.password === ''
  } catch {
    return false
  }
}

function isSameLocalFilePage(rawUrl: string | undefined, expectedUrl: URL): boolean {
  if (rawUrl === undefined) return false
  try {
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === 'file:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hostname === expectedUrl.hostname &&
      parsed.pathname === expectedUrl.pathname
    )
  } catch {
    return false
  }
}

function isAllowedFileRequestingUrl(rawUrl: string | undefined, expectedUrl: URL): boolean {
  if (rawUrl === undefined || rawUrl === '') return false
  // Electron 在部分权限检查路径中仅透传 file 协议源标记（file:// 或 file:///），
  // 此时由同一次判定内的 trustedWebContents、isMainFrame 与精确 currentPageUrl 共同收口。
  if (rawUrl === 'file://' || rawUrl === 'file:///') return true
  return isSameLocalFilePage(rawUrl, expectedUrl)
}

function readActivePageUrl(webContents: WebContents): string | undefined {
  if (webContents.isDestroyed()) return undefined
  try {
    return webContents.getURL()
  } catch {
    return undefined
  }
}

/**
 * 依据最小权限白名单判定本次权限请求是否放行：
 * 必须同时满足剪贴板纯文本写入权限、来自受信任 WebContents 顶层 frame，且请求来源与当前页同源无凭据
 * （对本地 `file:` 渲染页按精确文件路径核对，拒绝其他本地文件或不透明源）。
 */
export function isAllowedHostPermission(request: HostPermissionRequest, targetUrl: URL): boolean {
  if (request.permission !== PERMITTED_CLIPBOARD_PERMISSION) return false
  if (!request.trustedWebContents || !request.isMainFrame) return false
  if (targetUrl.protocol === 'file:') {
    return (
      isSameLocalFilePage(request.currentPageUrl, targetUrl) &&
      isAllowedFileRequestingUrl(request.requestingUrl, targetUrl)
    )
  }
  const expectedOrigin = targetUrl.origin
  if (expectedOrigin === 'null') return false
  return (
    hasExactOriginWithoutCredentials(request.requestingUrl, expectedOrigin) &&
    hasExactOriginWithoutCredentials(request.currentPageUrl, expectedOrigin)
  )
}

/**
 * 为当前桌面窗口所属 Session 安装统一权限白名单，并返回幂等清理函数。
 * 调用方应在窗口销毁或应用退出时执行返回的清理函数以解除 Session 级处理器绑定。
 */
export function installHostPermissionHandlers(
  session: Session,
  trustedWebContents: WebContents,
  targetUrl: URL,
): () => void {
  const evaluate = (
    sender: WebContents | null,
    permission: string,
    isMainFrame: boolean,
    requestingUrl: string | undefined,
  ): boolean =>
    isAllowedHostPermission(
      {
        permission,
        requestingUrl,
        currentPageUrl: readActivePageUrl(trustedWebContents),
        isMainFrame,
        trustedWebContents: sender === trustedWebContents,
      },
      targetUrl,
    )

  session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
    evaluate(
      webContents,
      permission,
      details.isMainFrame,
      details.requestingUrl || requestingOrigin,
    ),
  )

  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(evaluate(webContents, permission, details.isMainFrame, details.requestingUrl))
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    session.setPermissionCheckHandler(null)
    session.setPermissionRequestHandler(null)
  }
}
