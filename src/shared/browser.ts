/**
 * 内置浏览器 IPC 通道、状态契约与安全地址/本地预览协议解析。
 *
 * 供主进程浏览器控制器、preload 桥接与 renderer 浏览器标签页共享，保持平台与框架无关。
 * 本模块仅包含静态规则与纯解析函数，不持有 WebContentsView 或协议处理器。
 */

/** 内置浏览器操作请求与状态变更广播 IPC 通道表。 */
export const BROWSER_CHANNELS = {
  request: 'mydsh:browser:request',
  changed: 'mydsh:browser:changed',
} as const

/** 受控本地项目文件预览所使用的自定义协议名。 */
export const BROWSER_PREVIEW_SCHEME_NAME = 'mydsh-preview'

/**
 * 支持在内置浏览器中打开预览的文件扩展名集合：
 * 包含需要浏览器引擎渲染的 HTML 页面，以及编辑器与图片查看器无法原生打开的 PDF 与多媒体格式。
 */
export const BROWSER_PREVIEWABLE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.pdf',
  '.avif',
  '.bmp',
  '.ico',
  '.mp4',
  '.webm',
  '.ogg',
  '.mp3',
  '.wav',
  '.m4a',
])

/** 点击项目文件时应直接转交内置浏览器打开、跳过文本/图片查看器的扩展名集合。 */
export const BROWSER_DIRECT_OPEN_EXTENSIONS = new Set([
  '.pdf',
  '.mp4',
  '.webm',
  '.ogg',
  '.mp3',
  '.wav',
  '.m4a',
  '.avif',
  '.bmp',
  '.ico',
])

/** 单个内置浏览器标签页的实时状态快照。 */
export interface BrowserState {
  tabId?: string
  focused?: boolean
  /** 标记此次状态更新源自 AI 自动化操作，前端据此自动登记并展示标签页。 */
  automated?: boolean
  /** 发起自动化操作的会话标识（原生会话 ID 或 `acp-bridge:<id>`），防止跨项目空间抢占。 */
  automatedSessionId?: string
  /** 标记该标签已被主进程主动关闭，前端应同步移除对应标签。 */
  closed?: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error: string | null
  previewPath?: string | null
}

/** 从受信任本地 renderer 发往主进程浏览器控制器的操作请求联合类型。 */
export type BrowserRequest = (
  | { action: 'read' | 'back' | 'forward' | 'reload' | 'stop' | 'close' | 'external' }
  | { action: 'navigate'; url: string }
  | { action: 'openFile'; projectId: string; relativePath: string }
  | {
      action: 'layout'
      visible: boolean
      bounds?: { x: number; y: number; width: number; height: number }
    }
) & { tabId?: string }

/** 新建浏览器标签时的默认空白状态模板。 */
export const EMPTY_BROWSER_STATE: BrowserState = {
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
  previewPath: null,
}

const PROJECT_ACCESS_ID_PATTERN = /^[a-f0-9]{24}$/u
const MAX_PREVIEW_PATH_LENGTH = 4_096
const MAX_BROWSER_URL_LENGTH = 8_192
const HTTP_SCHEME_PREFIX = /^https?:\/\//iu
const LOOPBACK_HOST_PREFIX = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu
const EXPLICIT_SCHEME_PREFIX = /^[a-z][a-z\d+.-]*:/iu

function extractFileExtension(relativePath: string): string {
  const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  const dotIndex = fileName.lastIndexOf('.')
  return dotIndex <= 0 ? '' : fileName.slice(dotIndex).toLowerCase()
}

function splitSafeRelativeSegments(relativePath: string): string[] | null {
  if (
    relativePath.length === 0 ||
    relativePath.length > MAX_PREVIEW_PATH_LENGTH ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/')
  ) {
    return null
  }
  const segments = relativePath.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  return segments
}

function decodePreviewSegment(encoded: string): string | null {
  if (encoded === '') return null
  let decoded: string
  try {
    decoded = decodeURIComponent(encoded)
  } catch {
    return null
  }
  if (
    decoded === '' ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0')
  ) {
    return null
  }
  return decoded
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < 32) return true
  }
  return false
}

function normalizeAddressCandidate(raw: string): string {
  if (HTTP_SCHEME_PREFIX.test(raw)) return raw
  if (LOOPBACK_HOST_PREFIX.test(raw)) return `http://${raw}`
  // 保留用户显式输入的非 HTTP 协议，交由后续协议白名单明确拒绝，而非补全成 HTTPS。
  if (EXPLICIT_SCHEME_PREFIX.test(raw)) return raw
  return `https://${raw}`
}

/** 判断项目相对路径是否属于内置浏览器支持的预览文件类型。 */
export function isBrowserPreviewablePath(relativePath: string): boolean {
  return BROWSER_PREVIEWABLE_EXTENSIONS.has(extractFileExtension(relativePath))
}

/** 判断项目相对路径是否应跳过代码/图片查看器、直接由内置浏览器打开。 */
export function isBrowserDirectOpenPath(relativePath: string): boolean {
  return BROWSER_DIRECT_OPEN_EXTENSIONS.has(extractFileExtension(relativePath))
}

/**
 * 为已授权项目内的相对路径构造受控 `mydsh-preview://` 预览 URL。
 * @throws 项目访问标识非 24 位十六进制或相对路径非法越界时抛出中文错误。
 */
export function previewUrlForProjectFile(projectAccessId: string, relativePath: string): string {
  if (!PROJECT_ACCESS_ID_PATTERN.test(projectAccessId)) {
    throw new Error('项目预览标识无效')
  }
  const segments = splitSafeRelativeSegments(relativePath)
  if (segments === null) {
    throw new Error('项目预览文件路径无效')
  }
  const encodedPath = segments.map(segment => encodeURIComponent(segment)).join('/')
  return `${BROWSER_PREVIEW_SCHEME_NAME}://${projectAccessId}/${encodedPath}`
}

/**
 * 解析并复核 `mydsh-preview://` 地址，还原项目访问标识与规范化相对路径；非法地址返回 null。
 */
export function parsePreviewUrl(
  input: string,
): { projectAccessId: string; relativePath: string } | null {
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return null
  }
  if (
    parsed.protocol !== `${BROWSER_PREVIEW_SCHEME_NAME}:` ||
    !PROJECT_ACCESS_ID_PATTERN.test(parsed.hostname) ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null
  }
  const rawSegments = parsed.pathname.split('/').slice(1)
  if (rawSegments.length === 0) return null

  const decodedSegments: string[] = []
  for (const segment of rawSegments) {
    const decoded = decodePreviewSegment(segment)
    if (decoded === null) return null
    decodedSegments.push(decoded)
  }
  const relativePath = decodedSegments.join('/')
  if (relativePath.length > MAX_PREVIEW_PATH_LENGTH) return null
  return { projectAccessId: parsed.hostname, relativePath }
}

/**
 * 校验并补全地址栏网页输入：仅放行不含内嵌凭据的 HTTP/HTTPS 网页，拒绝 file/javascript/自定义协议。
 * @throws 输入为空、含控制字符、格式无效或不属于安全 HTTP(S) 协议时抛出中文错误。
 */
export function browserUrl(input: string): string {
  const trimmed = input.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_BROWSER_URL_LENGTH ||
    hasControlCharacter(trimmed)
  ) {
    throw new Error('请输入有效的网址')
  }
  let parsed: URL
  try {
    parsed = new URL(normalizeAddressCandidate(trimmed))
  } catch {
    throw new Error('请输入有效的网址')
  }
  const isHttpScheme = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  if (!isHttpScheme || !parsed.hostname || parsed.username !== '' || parsed.password !== '') {
    throw new Error('内置浏览器只支持 HTTP 或 HTTPS 网页')
  }
  return parsed.href
}
