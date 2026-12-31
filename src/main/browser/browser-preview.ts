/**
 * 内置浏览器本地项目文件预览协议（运行在 Electron 主进程）：
 * 在浏览器独立分区上注册 `mydsh-preview:` 自定义协议，不监听任何本地网络端口；
 * 按活跃标签引用计数放行已授权项目文件，并强制执行路径边界、符号链接逃逸、敏感点文件、
 * 跨源请求拦截、字节范围传输与严格防外传 CSP。
 * 持有浏览器 Session 上的协议处理器与项目授权计数表，由返回控制器的 `dispose()` 统一注销释放。
 */
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { CustomScheme, Session } from 'electron'
import { BROWSER_PREVIEW_SCHEME_NAME, parsePreviewUrl } from '../../shared/browser.ts'

const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
const MAX_RELATIVE_PATH_CHARS = 4096
const PROJECT_ID_PATTERN = /^[a-f0-9]{24}$/u

const SENSITIVE_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.mydsh',
  '.dsh',
])

const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
])

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx'])

const DOCUMENT_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'application/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
}

/** 必须在 Electron `app` ready 前随插件协议一起声明的特权协议配置。 */
export const BROWSER_PREVIEW_SCHEME: CustomScheme = {
  scheme: BROWSER_PREVIEW_SCHEME_NAME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
}

/** 已通过项目边界、符号链接与敏感路径复核的本地预览文件描述。 */
export interface ResolvedPreviewFile {
  readonly realRoot: string
  readonly realPath: string
  readonly relativePath: string
  readonly size: number
}

/** 预览协议处理器控制器：按活跃浏览器标签维护已授权项目的引用计数并负责卸载清理。 */
export interface BrowserPreviewProtocolController {
  authorize(projectAccessId: string): void
  release(projectAccessId: string): void
  dispose(): void
}

type ByteRangeResult = { readonly start: number; readonly end: number } | 'invalid' | null

function hasSensitivePathComponent(segments: readonly string[]): boolean {
  const lastIndex = segments.length - 1
  for (let index = 0; index < segments.length; index += 1) {
    const normalized = segments[index]!.toLowerCase()
    if (SENSITIVE_DIR_NAMES.has(normalized)) return true
    if (index === lastIndex) {
      const blockedLeaf =
        SENSITIVE_FILE_NAMES.has(normalized) ||
        normalized.startsWith('.env.') ||
        SENSITIVE_EXTENSIONS.has(extname(normalized))
      if (blockedLeaf) return true
    }
  }
  return false
}

function splitAndValidatePreviewPath(relativePath: string): string[] {
  const malformed =
    relativePath.length === 0 ||
    relativePath.length > MAX_RELATIVE_PATH_CHARS ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/')
  if (malformed) throw new Error('项目预览文件路径无效')
  const segments = relativePath.split('/')
  if (segments.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error('项目预览文件路径越界')
  }
  if (hasSensitivePathComponent(segments)) {
    throw new Error('禁止在本地预览中读取敏感配置或凭据文件')
  }
  return segments
}

function isStrictDescendantPath(realRoot: string, realTarget: string): boolean {
  const diff = relative(realRoot, realTarget)
  if (diff === '' || isAbsolute(diff)) return false
  return diff !== '..' && !diff.startsWith(`..${sep}`)
}

function isMatchingPreviewOrigin(rawUrl: string, projectAccessId: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === `${BROWSER_PREVIEW_SCHEME_NAME}:` &&
      parsed.hostname === projectAccessId &&
      parsed.port === ''
    )
  } catch {
    return false
  }
}

function isOriginHeaderAllowed(request: Request, projectAccessId: string): boolean {
  if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return false
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== 'null' && !isMatchingPreviewOrigin(origin, projectAccessId)) {
    return false
  }
  const referer = request.headers.get('referer')
  if (referer !== null && referer !== '' && !isMatchingPreviewOrigin(referer, projectAccessId)) {
    return false
  }
  return true
}

function parseSingleByteRange(headerValue: string | null, totalSize: number): ByteRangeResult {
  if (headerValue === null || headerValue.trim() === '') return null
  const matched = /^bytes=(\d*)-(\d*)$/iu.exec(headerValue.trim())
  if (!matched) return 'invalid'
  const startRaw = matched[1] ?? ''
  const endRaw = matched[2] ?? ''
  if ((startRaw === '' && endRaw === '') || totalSize === 0) return 'invalid'
  if (startRaw === '') {
    const suffixLength = Number(endRaw)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid'
    return { start: Math.max(0, totalSize - suffixLength), end: totalSize - 1 }
  }
  const start = Number(startRaw)
  const requestedEnd = endRaw === '' ? totalSize - 1 : Number(endRaw)
  const outOfBounds =
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= totalSize
  if (outOfBounds) return 'invalid'
  const end = Math.min(totalSize - 1, requestedEnd)
  return end < start ? 'invalid' : { start, end }
}

function createPreviewHeaders(mimeType: string, extra: Record<string, string> = {}): Headers {
  const needsDocumentCsp =
    mimeType.startsWith('text/html') || mimeType.startsWith('application/xhtml+xml')
  return new Headers({
    'content-type': mimeType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'accept-ranges': 'bytes',
    ...(needsDocumentCsp ? { 'content-security-policy': DOCUMENT_CSP } : {}),
    ...extra,
  })
}

async function buildPreviewHttpResponse(
  request: Request,
  resolved: ResolvedPreviewFile,
): Promise<Response> {
  const mimeType = mimeTypeForPreviewPath(resolved.realPath)
  const byteRange = parseSingleByteRange(request.headers.get('range'), resolved.size)
  if (byteRange === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: {
        'content-range': `bytes */${String(resolved.size)}`,
        'cache-control': 'no-store',
      },
    })
  }
  if (byteRange !== null) {
    const sliceLength = byteRange.end - byteRange.start + 1
    const headers = createPreviewHeaders(mimeType, {
      'content-length': String(sliceLength),
      'content-range': `bytes ${String(byteRange.start)}-${String(byteRange.end)}/${String(resolved.size)}`,
    })
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers })
    const webStream = Readable.toWeb(
      createReadStream(resolved.realPath, { start: byteRange.start, end: byteRange.end }),
    ) as ReadableStream
    return new Response(webStream, { status: 206, headers })
  }
  const headers = createPreviewHeaders(mimeType, { 'content-length': String(resolved.size) })
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  const content = await readFile(resolved.realPath)
  return new Response(new Uint8Array(content), { status: 200, headers })
}

/** 根据文件扩展名返回浏览器本地预览对应的 MIME 类型，未知扩展名回落为二进制流。 */
export function mimeTypeForPreviewPath(filePath: string): string {
  return EXTENSION_MIME_MAP[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 在已授权项目目录内解析预览文件真实路径，拦截路径遍历、敏感点文件、符号链接逃逸与超限大文件。
 * @throws 项目标识或相对路径无效、文件不存在、越出项目边界、非普通文件或超过 64 MiB 时抛出。
 */
export async function resolvePreviewFile(
  resolveProjectDirectory: (projectId: unknown) => string,
  projectAccessId: unknown,
  relativePathInput: unknown,
): Promise<ResolvedPreviewFile> {
  if (typeof projectAccessId !== 'string' || !PROJECT_ID_PATTERN.test(projectAccessId)) {
    throw new Error('项目预览标识无效')
  }
  if (typeof relativePathInput !== 'string') {
    throw new Error('项目预览文件路径无效')
  }
  const segments = splitAndValidatePreviewPath(relativePathInput)
  const realRoot = await realpath(resolveProjectDirectory(projectAccessId))
  let realTarget: string
  try {
    realTarget = await realpath(join(realRoot, ...segments))
  } catch {
    throw new Error('要预览的项目文件不存在')
  }
  if (!isStrictDescendantPath(realRoot, realTarget)) {
    throw new Error('项目预览文件越出项目目录边界')
  }
  const fileStat = await stat(realTarget)
  if (!fileStat.isFile()) throw new Error('请求预览的路径不是普通文件')
  if (fileStat.size > MAX_PREVIEW_BYTES) {
    throw new Error('文件超过内置浏览器预览的 64 MiB 上限')
  }
  return {
    realRoot,
    realPath: realTarget,
    relativePath: segments.join('/'),
    size: fileStat.size,
  }
}

/**
 * 在浏览器独立分区上安装 `mydsh-preview:` 协议处理器，仅响应活跃标签已授权项目的同源 GET/HEAD 请求。
 * 调用方必须在窗口关闭或浏览器控制器销毁时调用返回对象的 `dispose()` 以清理引用计数与协议监听。
 */
export function installBrowserPreviewProtocol(options: {
  readonly browserSession: Session
  readonly resolveProjectDirectory?: (projectId: unknown) => string
}): BrowserPreviewProtocolController {
  const projectRefCounts = new Map<string, number>()
  const protocol = options.browserSession.protocol
  let disposed = false

  const handleRequest = async (request: Request): Promise<Response> => {
    if (disposed || !options.resolveProjectDirectory) return new Response(null, { status: 404 })
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405 })
    }
    const parsed = parsePreviewUrl(request.url)
    if (parsed === null || !isOriginHeaderAllowed(request, parsed.projectAccessId)) {
      return new Response(null, { status: 403 })
    }
    if ((projectRefCounts.get(parsed.projectAccessId) ?? 0) <= 0) {
      return new Response(null, { status: 403 })
    }
    try {
      const resolved = await resolvePreviewFile(
        options.resolveProjectDirectory,
        parsed.projectAccessId,
        parsed.relativePath,
      )
      return await buildPreviewHttpResponse(request, resolved)
    } catch {
      return new Response(null, { status: 404 })
    }
  }

  if (protocol && typeof protocol.handle === 'function') {
    protocol.handle(BROWSER_PREVIEW_SCHEME_NAME, handleRequest)
  }

  return {
    authorize(projectAccessId) {
      if (disposed || !PROJECT_ID_PATTERN.test(projectAccessId)) return
      projectRefCounts.set(projectAccessId, (projectRefCounts.get(projectAccessId) ?? 0) + 1)
    },
    release(projectAccessId) {
      const remaining = (projectRefCounts.get(projectAccessId) ?? 0) - 1
      if (remaining <= 0) projectRefCounts.delete(projectAccessId)
      else projectRefCounts.set(projectAccessId, remaining)
    },
    dispose() {
      if (disposed) return
      disposed = true
      projectRefCounts.clear()
      if (protocol && typeof protocol.unhandle === 'function') {
        protocol.unhandle(BROWSER_PREVIEW_SCHEME_NAME)
      }
    },
  }
}
