/**
 * 主进程前端扩展协议、清单分发与插件目录选择器控制器。
 * 运行在 Electron 主进程；管理 `mydsh-plugin://` 受控本地资源协议和前端扩展列表 IPC 通道，
 * 由 `installPluginController()` 返回的释放函数在窗口关闭时统一注销协议与监听。
 */

import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { dialog, ipcMain, protocol, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { requirePluginId, type MydshPluginInfo } from '../../runtime/plugins/contracts.ts'
import { isRecord } from '../../shared/validation.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

const MAX_ARGUMENT_TEXT_LENGTH = 32_768
const PATH_OPERATIONS = new Set(['mydshPlugins.install', 'mydshPlugins.update'])
const PLUGIN_ASSET_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  js: 'text/javascript',
  css: 'text/css',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  woff: 'font/woff',
  json: 'application/json',
})

/** 主进程向受信任 renderer 返回已激活前端扩展清单的 IPC 通道名。 */
export const FRONTEND_PLUGIN_CHANNEL = 'mydsh:plugins:frontend'

/** 主进程向受信任 renderer 广播前端扩展状态变更的 IPC 事件名。 */
export const FRONTEND_PLUGIN_CHANGED = 'mydsh:plugins:changed'

/** 插件自定义特权协议声明，需与浏览器预览协议在 `app.whenReady()` 之前统一注册。 */
export const PLUGIN_CUSTOM_SCHEME = {
  scheme: 'mydsh-plugin',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}

interface ParsedPluginAssetRequest {
  readonly pluginId: string
  readonly version: string
  readonly relativeSegments: readonly string[]
}

function expectedArgumentField(operation: string): 'path' | 'id' | null {
  if (operation === 'mydshPlugins.list') return null
  if (PATH_OPERATIONS.has(operation)) return 'path'
  return 'id'
}

/**
 * 在主进程入口复核插件管理动作的载荷字段、标识规则与本地绝对路径，业务装卸交由后台 Runtime 处理。
 * @throws 载荷不是对象、包含未知字段或标识/路径不合法时抛出中文错误。
 */
export function pluginOperationPayload(operation: string, value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new Error('插件操作参数无效')
  const field = expectedArgumentField(operation)
  if (Object.keys(value).some(key => key !== field)) {
    throw new Error('插件操作包含不支持的字段')
  }
  if (field === null) return {}
  const raw = value[field]
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_ARGUMENT_TEXT_LENGTH ||
    raw.includes('\0')
  ) {
    throw new Error('插件操作缺少有效的标识或路径')
  }
  if (field === 'id') {
    requirePluginId(raw)
  } else if (!isAbsolute(raw)) {
    throw new Error('请选择插件文件夹的完整路径')
  }
  return { [field]: raw }
}

/**
 * 弹出绑定当前主窗口的系统目录选择器，仅返回所选路径而不触发加载或执行。
 * 窗口在弹窗期间销毁或用户取消时返回 `null`。
 * @throws 调用时窗口已经销毁则立即抛出中文错误。
 */
export async function choosePluginDirectory(win: BrowserWindow): Promise<string | null> {
  if (win.isDestroyed()) throw new Error('MyDSH 窗口已经关闭')
  const selection = await dialog.showOpenDialog(win, {
    title: '选择 MyDSH 插件文件夹',
    buttonLabel: '选择插件',
    properties: ['openDirectory', 'dontAddToRecent'],
  })
  if (win.isDestroyed() || selection.canceled) return null
  return selection.filePaths[0] ?? null
}

/**
 * 单独声明 `mydsh-plugin` 特权协议；必须在 `app.whenReady()` 之前调用，仅服务已启用插件的安装资源。
 */
export function registerPluginScheme(): void {
  protocol.registerSchemesAsPrivileged([PLUGIN_CUSTOM_SCHEME])
}

/**
 * 从已就绪的运行核心读取当前插件清单；核心未就绪时返回空数组。
 * @throws 运行核心返回失败结果或数据结构异常时抛出中文错误。
 */
export async function listRuntimePlugins(
  runtime: MydshRuntimeSupervisor,
): Promise<MydshPluginInfo[]> {
  if (runtime.getState().kind !== 'ready') return []
  const response = (await runtime.call('mydshPlugins/list', {})) as {
    ok: boolean
    value?: MydshPluginInfo[]
    error?: { message: string }
  }
  if (!response.ok || !Array.isArray(response.value)) {
    throw new Error(response.error?.message ?? '无法读取插件清单')
  }
  return response.value
}

function formatPluginResourceUrl(plugin: MydshPluginInfo, relativePath: string): string {
  const encodedVersion = encodeURIComponent(plugin.version)
  const encodedPath = relativePath.split('/').map(encodeURIComponent).join('/')
  return `mydsh-plugin://${plugin.id}/${encodedVersion}/${encodedPath}`
}

function isActiveUserPlugin(plugin: MydshPluginInfo): boolean {
  return plugin.source === 'user' && plugin.enabled && plugin.running
}

function toFrontendPluginEntry(plugin: MydshPluginInfo) {
  return {
    id: plugin.id,
    version: plugin.version,
    entryUrl: formatPluginResourceUrl(plugin, plugin.frontend!),
    ...(plugin.previousVersion ? { previousVersion: plugin.previousVersion } : {}),
    ...(plugin.styles && plugin.styles.length > 0
      ? { styleUrls: plugin.styles.map(path => formatPluginResourceUrl(plugin, path)) }
      : {}),
  }
}

function parsePluginAssetUrl(rawUrl: string): ParsedPluginAssetRequest | null {
  const parsed = new URL(rawUrl)
  const segments = parsed.pathname.split('/').slice(1).map(decodeURIComponent)
  const version = segments.shift()
  if (version === undefined || version.length === 0 || segments.length === 0) return null
  const hasUnsafeSegment = segments.some(
    part =>
      part.length === 0 ||
      part === '.' ||
      part === '..' ||
      part.includes('\\') ||
      part.includes('\0'),
  )
  if (hasUnsafeSegment) return null
  return { pluginId: parsed.hostname, version, relativeSegments: segments }
}

async function resolveSafePluginFile(
  pluginDirectory: string,
  segments: readonly string[],
): Promise<string | null> {
  const canonicalRoot = await realpath(pluginDirectory)
  const canonicalTarget = await realpath(join(canonicalRoot, ...segments))
  const rel = relative(canonicalRoot, canonicalTarget)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    return null
  }
  return canonicalTarget
}

async function servePluginAssetRequest(
  request: Request,
  runtime: MydshRuntimeSupervisor,
): Promise<Response> {
  try {
    const parsed = parsePluginAssetUrl(request.url)
    if (parsed === null) return new Response(null, { status: 403 })
    const plugins = await listRuntimePlugins(runtime)
    const matched = plugins.find(
      item =>
        item.id === parsed.pluginId && item.version === parsed.version && isActiveUserPlugin(item),
    )
    if (matched === undefined) return new Response(null, { status: 404 })

    const safeFilePath = await resolveSafePluginFile(matched.directory, parsed.relativeSegments)
    if (safeFilePath === null) return new Response(null, { status: 403 })

    const extension = safeFilePath.split('.').pop() ?? ''
    const contentType = Object.hasOwn(PLUGIN_ASSET_MIME_TYPES, extension)
      ? PLUGIN_ASSET_MIME_TYPES[extension]
      : undefined
    if (contentType === undefined) return new Response(null, { status: 403 })

    const bytes = await readFile(safeFilePath)
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}

/**
 * 安装主进程前端扩展清单 IPC 与 `mydsh-plugin://` 资源协议处理器。
 * 主进程按清单生成受控地址，renderer 无法请求任意本地路径；调用方必须在窗口关闭时调用返回函数清理。
 */
export function installPluginController(
  win: BrowserWindow,
  runtime: MydshRuntimeSupervisor,
  assertSender: (event: IpcMainInvokeEvent, window: BrowserWindow) => void,
): () => void {
  ipcMain.handle(FRONTEND_PLUGIN_CHANNEL, async event => {
    assertSender(event, win)
    const plugins = await listRuntimePlugins(runtime)
    return plugins
      .filter(plugin => isActiveUserPlugin(plugin) && Boolean(plugin.frontend))
      .map(toFrontendPluginEntry)
  })

  const notifyRenderer = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(FRONTEND_PLUGIN_CHANGED)
    }
  }
  const stopPluginsListener = runtime.onPluginsChanged(notifyRenderer)
  const stopStateListener = runtime.subscribe(state => {
    if (state.kind === 'ready') notifyRenderer()
  })

  protocol.handle('mydsh-plugin', request => servePluginAssetRequest(request, runtime))

  return () => {
    stopPluginsListener()
    stopStateListener()
    ipcMain.removeHandler(FRONTEND_PLUGIN_CHANNEL)
    protocol.unhandle('mydsh-plugin')
  }
}
