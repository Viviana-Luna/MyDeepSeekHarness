/**
 * 对话内联图片资产与文件夹附件的跨进程共享契约：定义受控读图、另存为、文件管理器定位、
 * 文件夹选择与拖放分类所需的通道名称、数据结构、目录上下文块格式化和纯校验函数。
 * 纯共享模块，不依赖 Electron、Node 或 UI 框架。
 */
import type { DesktopImageAttachmentMediaType } from './image-attachments.ts'

/** 对话资产读取、保存、定位与文件夹附加的桌面 IPC 通道名。 */
export const DESKTOP_CHAT_ASSET_CHANNELS = Object.freeze({
  readImage: 'dsh-desktop:chat-assets:read-image',
  saveImageAs: 'dsh-desktop:chat-assets:save-image-as',
  revealInFolder: 'dsh-desktop:chat-assets:reveal-in-folder',
  chooseFolders: 'dsh-desktop:attachments:choose-folders',
  inspectDroppedItems: 'dsh-desktop:attachments:inspect-dropped-items',
})

/** 单条消息允许附加的最大文件夹数量。 */
export const DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS = 8

/** 有界目录树摘要的最大扫描深度。 */
export const DESKTOP_FOLDER_TREE_MAX_DEPTH = 3

/** 有界目录树摘要的最大条目数量。 */
export const DESKTOP_FOLDER_TREE_MAX_ENTRIES = 200

/** 单个目录树摘要文本的最大字符数。 */
export const DESKTOP_FOLDER_TREE_MAX_CHARS = 24_000

const LIKELY_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/iu

/** ACP 内容寻址图片附件的轻量定位引用。 */
export interface DesktopAcpAssetRef {
  readonly attachmentId: string
  readonly name: string
}

/** 从主进程受控读取本地或 ACP 附件图片的请求参数。 */
export interface DesktopChatImageAssetRequest {
  readonly filePath?: string | undefined
  readonly acpAttachment?: DesktopAcpAssetRef | undefined
  readonly projectCwd?: string | undefined
}

/** 主进程校验并读取后的聊天内联图片结果。 */
export interface DesktopChatImageAssetResult {
  readonly name: string
  readonly mediaType: DesktopImageAttachmentMediaType
  readonly base64: string
  readonly bytes: number
  readonly localPath?: string | undefined
}

/** 将聊天图片另存为本机文件的请求参数。 */
export interface DesktopSaveChatImageRequest {
  readonly name: string
  readonly mediaType: DesktopImageAttachmentMediaType
  readonly base64: string
}

/** 将聊天图片另存为本机文件的执行结果。 */
export type DesktopSaveChatImageResult =
  { readonly status: 'cancelled' } | { readonly status: 'saved'; readonly fileName: string }

/** 在系统文件管理器中定位聊天资产文件的请求参数。 */
export interface DesktopRevealChatAssetRequest {
  readonly filePath?: string | undefined
  readonly acpAttachment?: DesktopAcpAssetRef | undefined
  readonly projectCwd?: string | undefined
}

/** 附加到聊天输入区的单个本机文件夹及其有界目录树摘要。 */
export interface DesktopFolderAttachment {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly fileUri: string
  readonly entryCount: number
  readonly truncated: boolean
  readonly treeSummary: string
}

/** 对拖入输入区的混合条目执行主进程权威分类后的结果。 */
export interface DesktopInspectDroppedItemsResult {
  readonly folders: readonly DesktopFolderAttachment[]
  readonly fileIndices: readonly number[]
  readonly rejected: readonly { readonly name: string; readonly reason: string }[]
}

/** 判断文件路径是否属于受支持的内联图片扩展名（PNG、JPEG、WebP、GIF）。 */
export function isLikelyImagePath(filePath: string): boolean {
  const clean = filePath.split('#', 1)[0]?.split('?', 1)[0] ?? ''
  return LIKELY_IMAGE_EXTENSION.test(clean.trim())
}

/** 转义 XML 风格属性中的特殊字符，防止目录名破坏结构化标签边界。 */
function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** 将单个附加文件夹构造成结构化 `<attached_folder>` 目录树上下文块，供原生与 ACP 双通道共用。 */
export function formatAttachedFolderContextBlock(folder: DesktopFolderAttachment): string {
  const truncatedAttr = folder.truncated ? ' truncated="true"' : ''
  const header = `<attached_folder name="${escapeAttr(folder.name)}" path="${escapeAttr(folder.path)}" entries="${String(folder.entryCount)}"${truncatedAttr}>`
  const body = folder.treeSummary.trim() || '（空目录）'
  return `${header}\n${body}\n</attached_folder>`
}

/** 从包含 `<attached_folder>` 块的文本中提取文件夹摘要与剩余正文，便于气泡折叠渲染。 */
export interface ParsedAttachedFolderBlock {
  readonly name: string
  readonly path: string
  readonly entryCount: number
  readonly truncated: boolean
}

const ATTACHED_FOLDER_BLOCK_RE =
  /<attached_folder\s+name="([^"]*)"\s+path="([^"]*)"\s+entries="(\d+)"(?:\s+truncated="(true)")?\s*>[\s\S]*?<\/attached_folder>/gu

function unescapeAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** 将用户消息文本中内联的 `<attached_folder>` 块拆分为芯片元数据与干净正文。 */
export function extractAttachedFolderBlocks(text: string): {
  readonly folders: readonly ParsedAttachedFolderBlock[]
  readonly cleanText: string
} {
  if (!text.includes('<attached_folder ')) return { folders: [], cleanText: text }
  const folders: ParsedAttachedFolderBlock[] = []
  for (const match of text.matchAll(ATTACHED_FOLDER_BLOCK_RE)) {
    const [, name = '', path = '', entries = '0', truncated] = match
    folders.push({
      name: unescapeAttr(name),
      path: unescapeAttr(path),
      entryCount: Number.parseInt(entries, 10) || 0,
      truncated: truncated === 'true',
    })
  }
  const cleanText = text
    .replace(ATTACHED_FOLDER_BLOCK_RE, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return { folders, cleanText }
}
