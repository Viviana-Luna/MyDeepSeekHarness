/**
 * 聊天图片附件控制器：运行在 Electron 主进程，提供原生图片文件选择与拖放字节校验导入。
 * 严格核验扩展名、魔数头、单文件及总字节上限，仅向 renderer 返回无本机路径的 Base64 附件；
 * 拥有两个主进程 IPC 处理器，由 `dispose()` 统一卸载。
 */

import { lstatSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { BrowserWindow, dialog, ipcMain, nativeImage, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_ATTACHMENT_CHANNELS,
  DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES,
  DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS,
  DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  desktopImageMediaTypeFromFileName,
  detectDesktopImageMediaType,
  parseDesktopDroppedImages,
  parseDesktopImageAttachments,
  type DesktopDroppedImage,
  type DesktopImageAttachment,
} from '../../shared/image-attachments.ts'

const SUPPORTED_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif']

/** 聊天图片附件控制器的生命周期释放句柄。 */
export interface DesktopAttachmentController {
  dispose(): void
}

/** 安装图片附件控制器所需的窗口与调用方复核依赖。 */
export interface AttachmentControllerOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
}

function failAttachment(detail: string): never {
  throw new Error(`图片附件${detail}`)
}

function encodeVerifiedImage(fileName: string, bytes: Buffer): DesktopImageAttachment {
  const expectedMediaType = desktopImageMediaTypeFromFileName(fileName)
  if (expectedMediaType === null) {
    failAttachment('文件扩展名必须是 png、jpg、jpeg、webp 或 gif')
  }
  const detectedMediaType = detectDesktopImageMediaType(bytes)
  if (detectedMediaType === null || detectedMediaType !== expectedMediaType) {
    failAttachment('文件内容与扩展名不匹配')
  }
  const decoded = nativeImage.createFromBuffer(bytes)
  if (decoded.isEmpty()) failAttachment('无法解码所选图片')
  return {
    name: fileName,
    mediaType: detectedMediaType,
    base64: bytes.toString('base64'),
    bytes: bytes.byteLength,
  }
}

function loadAttachmentFromDisk(filePath: string): DesktopImageAttachment {
  let stats
  try {
    // 使用 lstat 拒绝符号链接，避免借链接读取用户预期之外的本机文件。
    stats = lstatSync(filePath)
  } catch {
    failAttachment('无法读取所选文件')
  }
  if (!stats.isFile() || stats.size === 0 || stats.size > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES) {
    failAttachment('文件必须是 16 MB 以内的非空普通图片文件')
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(filePath)
  } catch {
    failAttachment('无法读取所选图片文件')
  }
  if (bytes.byteLength !== stats.size) failAttachment('无法读取所选图片文件')
  return encodeVerifiedImage(basename(filePath), bytes)
}

function collectAttachmentsWithinBudget<T>(
  items: readonly T[],
  buildAttachment: (item: T) => DesktopImageAttachment,
): readonly DesktopImageAttachment[] {
  let totalBytes = 0
  const collected: DesktopImageAttachment[] = []
  for (const item of items) {
    const attachment = buildAttachment(item)
    totalBytes += attachment.bytes
    if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
      failAttachment('总大小必须在 32 MB 以内')
    }
    collected.push(attachment)
  }
  return parseDesktopImageAttachments(collected)
}

function importDroppedImages(input: unknown): readonly DesktopImageAttachment[] {
  const dropped = parseDesktopDroppedImages(input)
  return collectAttachmentsWithinBudget(dropped, (item: DesktopDroppedImage) => {
    const bytes = Buffer.from(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength)
    return encodeVerifiedImage(item.name, bytes)
  })
}

async function selectImagesFromDialog(
  win: BrowserWindow,
  event: IpcMainInvokeEvent,
  assertSender: (event: IpcMainInvokeEvent) => void,
): Promise<readonly DesktopImageAttachment[]> {
  const dialogResult = await dialog.showOpenDialog(win, {
    title: '选择图片附件',
    buttonLabel: '附加所选图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: SUPPORTED_IMAGE_EXTENSIONS }],
  })
  // 原生文件面板停留期间渲染页可能导航或失效，返回后再次复核发送方。
  assertSender(event)
  if (dialogResult.canceled || dialogResult.filePaths.length === 0) return []
  if (dialogResult.filePaths.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    failAttachment('一次最多只能选择 16 张图片')
  }
  return collectAttachmentsWithinBudget(dialogResult.filePaths, loadAttachmentFromDisk)
}

/**
 * 安装聊天图片附件选择与拖放导入 IPC 处理器，并返回用于卸载通道的清理句柄。
 */
export function installAttachmentController(
  options: AttachmentControllerOptions,
): DesktopAttachmentController {
  const { window: win, assertSender } = options

  ipcMain.handle(DESKTOP_ATTACHMENT_CHANNELS.chooseImages, async event => {
    assertSender(event)
    return selectImagesFromDialog(win, event, assertSender)
  })

  ipcMain.handle(DESKTOP_ATTACHMENT_CHANNELS.importImages, async (event, input: unknown) => {
    assertSender(event)
    return importDroppedImages(input)
  })

  return {
    dispose() {
      ipcMain.removeHandler(DESKTOP_ATTACHMENT_CHANNELS.chooseImages)
      ipcMain.removeHandler(DESKTOP_ATTACHMENT_CHANNELS.importImages)
    },
  }
}
