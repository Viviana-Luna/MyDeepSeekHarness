/**
 * 主进程聊天资产与文件夹附件 IPC 控制器：承接受控聊天图片读取、原图另存为对话框、
 * 访达/资源管理器定位、文件夹多选器以及拖入条目的权威目录/文件分类。
 * 运行在 Electron 主进程；仅注册 5 个白名单通道并在 `dispose()` 时全部注销。
 */
import { open, stat, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'
import {
  dialog,
  ipcMain,
  nativeImage,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  DESKTOP_CHAT_ASSET_CHANNELS,
  DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS,
  type DesktopAcpAssetRef,
  type DesktopChatImageAssetResult,
  type DesktopFolderAttachment,
  type DesktopInspectDroppedItemsResult,
  type DesktopSaveChatImageResult,
} from '../../shared/chat-assets.ts'
import {
  DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES,
  DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES,
  desktopImageMediaTypeFromFileName,
  detectDesktopImageMediaType,
  type DesktopImageAttachmentMediaType,
} from '../../shared/image-attachments.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  assertSafeLeafName,
  buildBoundedFolderAttachment,
  isUncOrDevicePath,
  resolveAcpStoredAssetPath,
  resolveSafeLocalAssetPath,
} from './chat-asset-security.ts'

/** 聊天资产与文件夹附件 IPC 控制器句柄。 */
export interface DesktopChatAssetController {
  dispose(): void
}

/** 安装聊天资产与文件夹附件控制器所需的宿主依赖。 */
export interface DesktopChatAssetControllerOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly resolveMydshHome: () => string
  readonly resolveAcpDataRoot: () => string
  readonly resolveConnectionSecretsDir?: () => string | undefined
}

const MEDIA_TYPE_EXTENSION: Readonly<Record<DesktopImageAttachmentMediaType, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

const MAX_DROPPED_ITEMS_TO_INSPECT = 64
const MAX_BASE64_LENGTH = Math.ceil(DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES / 3) * 4 + 4
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

function assertAllowedFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) throw new Error(`${label}包含不支持的字段：${key}`)
  }
}

function parseAcpRef(raw: unknown): DesktopAcpAssetRef | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error('ACP 资产引用参数无效')
  assertAllowedFields(raw, ['attachmentId', 'name'], 'ACP 资产引用')
  if (typeof raw.attachmentId !== 'string' || typeof raw.name !== 'string') {
    throw new Error('ACP 资产引用参数无效')
  }
  return { attachmentId: raw.attachmentId, name: raw.name }
}

async function resolveAssetPath(input: {
  readonly rawRequest: unknown
  readonly mydshHome: string
  readonly acpDataRoot: string
  readonly blockPrivateFolders?: boolean
  readonly connectionSecretsDir?: string
}): Promise<string> {
  const { rawRequest, mydshHome, acpDataRoot, blockPrivateFolders, connectionSecretsDir } = input
  if (!isRecord(rawRequest)) throw new Error('聊天资产请求参数无效')
  assertAllowedFields(rawRequest, ['acpAttachment', 'filePath', 'projectCwd'], '聊天资产请求')
  const acpRef = parseAcpRef(rawRequest.acpAttachment)
  if (acpRef !== undefined) {
    return resolveAcpStoredAssetPath(acpDataRoot, acpRef)
  }
  if (typeof rawRequest.filePath !== 'string' || rawRequest.filePath.trim() === '') {
    throw new Error('聊天资产请求缺少有效路径或附件引用')
  }
  if (rawRequest.projectCwd !== undefined && typeof rawRequest.projectCwd !== 'string') {
    throw new Error('聊天资产请求的项目根目录无效')
  }
  return resolveSafeLocalAssetPath({
    filePath: rawRequest.filePath,
    projectCwd: rawRequest.projectCwd,
    mydshHome,
    acpDataRoot,
    ...(blockPrivateFolders ? { blockPrivateFolders: true } : {}),
    ...(connectionSecretsDir ? { connectionSecretsDir } : {}),
  })
}

async function readBoundedFileBytes(canonical: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(canonical, 'r').catch(() => {
    throw new Error('无法读取目标图片文件')
  })
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
      throw new Error('图片文件必须是 16 MB 以内的非空普通文件')
    }
    const probe = Buffer.allocUnsafe(Math.min(info.size + 1, maxBytes + 1))
    let totalRead = 0
    while (totalRead < probe.byteLength) {
      // oxlint-disable-next-line no-await-in-loop -- 按单个打开句柄分段读取，避免竞态扩容。
      const { bytesRead } = await handle.read(
        probe,
        totalRead,
        probe.byteLength - totalRead,
        totalRead,
      )
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    if (totalRead <= 0 || totalRead > maxBytes) {
      throw new Error('图片文件必须是 16 MB 以内的非空普通文件')
    }
    return probe.subarray(0, totalRead)
  } finally {
    await handle.close()
  }
}

async function readChatImageAsset(input: {
  readonly rawRequest: unknown
  readonly mydshHome: string
  readonly acpDataRoot: string
  readonly connectionSecretsDir?: string
}): Promise<DesktopChatImageAssetResult> {
  const canonical = await resolveAssetPath(input)
  const bytes = await readBoundedFileBytes(canonical, DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES)
  const detected = detectDesktopImageMediaType(bytes)
  if (detected === null) {
    throw new Error('目标文件不是受支持的 PNG、JPEG、WebP 或 GIF 图片')
  }
  const name = basename(canonical)
  // 兼容部分代理把 JPEG/WebP 保存成 .png 扩展名的真实产物：只要魔数和解码合法即按真实 MIME 渲染。
  const decoded = nativeImage.createFromBuffer(bytes)
  if (decoded.isEmpty()) {
    throw new Error('无法解码该图片文件')
  }
  return {
    name,
    mediaType: detected,
    base64: bytes.toString('base64'),
    bytes: bytes.byteLength,
    localPath: canonical,
  }
}

function parseSaveImagePayload(raw: unknown): {
  readonly defaultName: string
  readonly mediaType: DesktopImageAttachmentMediaType
  readonly bytes: Buffer
} {
  if (!isRecord(raw)) throw new Error('保存图片参数必须是对象')
  assertAllowedFields(raw, ['name', 'mediaType', 'base64'], '保存图片参数')
  const mediaType = raw.mediaType
  if (
    typeof mediaType !== 'string' ||
    !DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES.includes(mediaType as DesktopImageAttachmentMediaType)
  ) {
    throw new Error('图片媒体类型不受支持')
  }
  if (
    typeof raw.base64 !== 'string' ||
    raw.base64.length === 0 ||
    raw.base64.length > MAX_BASE64_LENGTH ||
    raw.base64.length % 4 !== 0 ||
    !BASE64_PATTERN.test(raw.base64)
  ) {
    throw new Error('图片 Base64 内容无效或超过 16 MB 上限')
  }
  const bytes = Buffer.from(raw.base64, 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES) {
    throw new Error('图片字节数无效或超过 16 MB 上限')
  }
  const detected = detectDesktopImageMediaType(bytes)
  if (detected === null) throw new Error('图片内容校验失败，无法保存')
  const rawName = typeof raw.name === 'string' && raw.name.trim() ? raw.name : 'image'
  const baseLeaf = basename(rawName) || 'image'
  const base = assertSafeLeafName(baseLeaf)
  const expectedExt = MEDIA_TYPE_EXTENSION[detected]
  const currentExt = extname(base).toLowerCase()
  const defaultName =
    desktopImageMediaTypeFromFileName(base) === detected
      ? base
      : `${currentExt ? base.slice(0, -currentExt.length) : base}${expectedExt}`
  return { defaultName, mediaType: detected, bytes }
}

async function saveChatImageAs(input: {
  readonly win: BrowserWindow
  readonly event: IpcMainInvokeEvent
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly rawRequest: unknown
}): Promise<DesktopSaveChatImageResult> {
  const { win, event, assertSender, rawRequest } = input
  const parsed = parseSaveImagePayload(rawRequest)
  const ext = MEDIA_TYPE_EXTENSION[parsed.mediaType].slice(1)
  const result = await dialog.showSaveDialog(win, {
    title: '图片另存为',
    defaultPath: parsed.defaultName,
    filters: [{ name: '图片', extensions: [ext, 'png', 'jpg', 'jpeg', 'webp', 'gif'] }],
  })
  assertSender(event)
  if (result.canceled || !result.filePath) return { status: 'cancelled' }
  await writeFile(result.filePath, parsed.bytes)
  return { status: 'saved', fileName: basename(result.filePath) }
}

async function chooseFolders(input: {
  readonly win: BrowserWindow
  readonly event: IpcMainInvokeEvent
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly mydshHome: string
  readonly connectionSecretsDir?: string
}): Promise<readonly DesktopFolderAttachment[]> {
  const { win, event, assertSender, mydshHome, connectionSecretsDir } = input
  const result = await dialog.showOpenDialog(win, {
    title: '选择要附加的文件夹',
    buttonLabel: '附加文件夹',
    properties: ['openDirectory', 'multiSelections'],
  })
  assertSender(event)
  if (result.canceled || result.filePaths.length === 0) return []
  const selected = result.filePaths.slice(0, DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS)
  const folders: DesktopFolderAttachment[] = []
  for (const dirPath of selected) {
    // oxlint-disable-next-line no-await-in-loop -- 按用户选择顺序扫描目录并控制最大数量。
    folders.push(await buildBoundedFolderAttachment(dirPath, mydshHome, connectionSecretsDir))
  }
  return folders
}

async function inspectDroppedItems(
  rawRequest: unknown,
  mydshHome: string,
  connectionSecretsDir?: string,
): Promise<DesktopInspectDroppedItemsResult> {
  if (!isRecord(rawRequest) || !Array.isArray(rawRequest.items)) {
    throw new Error('拖入条目分类请求无效')
  }
  assertAllowedFields(rawRequest, ['items'], '拖入条目分类请求')
  const items = rawRequest.items.slice(0, MAX_DROPPED_ITEMS_TO_INSPECT)
  const folders: DesktopFolderAttachment[] = []
  const seenPaths = new Set<string>()
  const fileIndices: number[] = []
  const rejected: { readonly name: string; readonly reason: string }[] = []

  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index]
    const pathValue = isRecord(entry) && typeof entry.path === 'string' ? entry.path.trim() : ''
    const displayName =
      isRecord(entry) && typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : basename(pathValue) || '未知条目'
    if (
      !pathValue ||
      pathValue.length > 4_096 ||
      pathValue.includes('\0') ||
      isUncOrDevicePath(pathValue) ||
      !isAbsolute(pathValue)
    ) {
      fileIndices.push(index)
      continue
    }
    // 跟随符号链接解析目标类型，避免指向合法目录的软链被误判为普通文件。
    // oxlint-disable-next-line no-await-in-loop -- 顺序分类并确保重复目录去重与上限一致。
    const meta = await stat(pathValue).catch(() => null)
    if (meta === null || !meta.isDirectory()) {
      fileIndices.push(index)
      continue
    }
    if (folders.length >= DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS) {
      rejected.push({
        name: displayName,
        reason: `单条消息最多附加 ${String(DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS)} 个文件夹`,
      })
      continue
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- 顺序执行敏感路径校验与有界目录扫描。
      const folder = await buildBoundedFolderAttachment(pathValue, mydshHome, connectionSecretsDir)
      const key =
        process.platform === 'win32' || process.platform === 'darwin'
          ? folder.path.toLowerCase()
          : folder.path
      if (!seenPaths.has(key)) {
        seenPaths.add(key)
        folders.push(folder)
      }
    } catch (error) {
      rejected.push({
        name: displayName,
        reason: error instanceof Error ? error.message : '无法附加该文件夹',
      })
    }
  }
  return { folders, fileIndices, rejected }
}

/** 安装聊天资产读图、保存、定位与文件夹附加 IPC 处理器。 */
export function installChatAssetController(
  options: DesktopChatAssetControllerOptions,
): DesktopChatAssetController {
  const {
    window: win,
    assertSender,
    resolveMydshHome,
    resolveAcpDataRoot,
    resolveConnectionSecretsDir,
  } = options
  let saveDialogOpen = false
  let folderDialogOpen = false

  ipcMain.handle(DESKTOP_CHAT_ASSET_CHANNELS.readImage, async (event, request) => {
    assertSender(event)
    const connectionSecretsDir = resolveConnectionSecretsDir?.()
    return readChatImageAsset({
      rawRequest: request,
      mydshHome: resolveMydshHome(),
      acpDataRoot: resolveAcpDataRoot(),
      ...(connectionSecretsDir ? { connectionSecretsDir } : {}),
    })
  })
  ipcMain.handle(DESKTOP_CHAT_ASSET_CHANNELS.saveImageAs, async (event, request) => {
    assertSender(event)
    if (saveDialogOpen) throw new Error('已有图片另存为对话框正在打开')
    saveDialogOpen = true
    try {
      return await saveChatImageAs({ win, event, assertSender, rawRequest: request })
    } finally {
      saveDialogOpen = false
    }
  })
  ipcMain.handle(DESKTOP_CHAT_ASSET_CHANNELS.revealInFolder, async (event, request) => {
    assertSender(event)
    const connectionSecretsDir = resolveConnectionSecretsDir?.()
    const canonical = await resolveAssetPath({
      rawRequest: request,
      mydshHome: resolveMydshHome(),
      acpDataRoot: resolveAcpDataRoot(),
      blockPrivateFolders: true,
      ...(connectionSecretsDir ? { connectionSecretsDir } : {}),
    })
    shell.showItemInFolder(canonical)
    return { revealed: true }
  })
  ipcMain.handle(DESKTOP_CHAT_ASSET_CHANNELS.chooseFolders, async event => {
    assertSender(event)
    if (folderDialogOpen) throw new Error('已有文件夹选择对话框正在打开')
    folderDialogOpen = true
    try {
      const connectionSecretsDir = resolveConnectionSecretsDir?.()
      return await chooseFolders({
        win,
        event,
        assertSender,
        mydshHome: resolveMydshHome(),
        ...(connectionSecretsDir ? { connectionSecretsDir } : {}),
      })
    } finally {
      folderDialogOpen = false
    }
  })
  ipcMain.handle(DESKTOP_CHAT_ASSET_CHANNELS.inspectDroppedItems, async (event, request) => {
    assertSender(event)
    return inspectDroppedItems(request, resolveMydshHome(), resolveConnectionSecretsDir?.())
  })

  return {
    dispose: () => {
      ipcMain.removeHandler(DESKTOP_CHAT_ASSET_CHANNELS.readImage)
      ipcMain.removeHandler(DESKTOP_CHAT_ASSET_CHANNELS.saveImageAs)
      ipcMain.removeHandler(DESKTOP_CHAT_ASSET_CHANNELS.revealInFolder)
      ipcMain.removeHandler(DESKTOP_CHAT_ASSET_CHANNELS.chooseFolders)
      ipcMain.removeHandler(DESKTOP_CHAT_ASSET_CHANNELS.inspectDroppedItems)
    },
  }
}
