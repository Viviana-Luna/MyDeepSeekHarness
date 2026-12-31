/**
 * 输入区附件校验与拖放粘贴 Hook：负责图片尺寸与格式校验、剪贴板图片粘贴、
 * 文件选择器导入以及文档级拖放（自动区分文件夹与普通文件）。
 * 运行在 renderer；`useComposerAttachmentHandlers` 注册全局拖放事件监听，卸载时移除。
 */
import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react'
import {
  DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES,
  DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS,
  DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  type DesktopDroppedImage,
} from '../../../../shared/image-attachments.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { getDesktopBridge } from '../../services/desktop.ts'

const SUPPORTED_IMAGE_EXT_PATTERN = /\.(?:gif|jpe?g|png|webp)$/iu
const NON_COMPOSER_CHROME_SELECTOR = '.navigation-island, .window-topbar, .info-island'

/** `useComposerAttachmentHandlers` 的入参约束。 */
export interface UseComposerAttachmentHandlersOptions {
  readonly sessionId: string | undefined
  readonly newSessionProjectId: string | null
  readonly canAttach: boolean
  readonly composerFocused: boolean
  readonly onDropError: (message: string | null) => void
}

/** `useComposerAttachmentHandlers` 的返回值。 */
export interface ComposerAttachmentHandlers {
  readonly draggingFiles: boolean
  readonly importFiles: (
    files: readonly File[],
    options?: { readonly clearDropError?: boolean },
  ) => Promise<void>
  readonly handlePaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void
}

/** 将字节数格式化为紧凑的 KB / MB 字符串，供附件胶囊与图片预览使用。 */
export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 按文件名扩展名判断是否为桌面端支持的图片附件格式（PNG/JPEG/WebP/GIF）。 */
export function isSupportedImageFile(file: File): boolean {
  return SUPPORTED_IMAGE_EXT_PATTERN.test(file.name)
}

/**
 * 校验并读取待导入的图片二进制内容；超过张数、单张或总大小上限时抛出中文错误提示。
 * @throws 当图片数量、扩展名或体积不符合约束时抛出。
 */
export async function buildDroppedImagePayloads(
  files: readonly File[],
): Promise<readonly DesktopDroppedImage[]> {
  if (files.length === 0 || files.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    throw new Error(`一次最多只能添加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 张图片`)
  }
  let totalBytes = 0
  for (const file of files) {
    if (!isSupportedImageFile(file)) {
      throw new Error('目前只支持 PNG、JPEG、WebP 或 GIF 图片附件')
    }
    if (file.size === 0 || file.size > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES) {
      throw new Error('图片必须是 16 MB 以内的非空文件')
    }
    totalBytes += file.size
    if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
      throw new Error('每条消息的图片总大小不能超过 32 MB')
    }
  }
  return Promise.all(
    files.map(async file => ({
      name: file.name,
      bytes: new Uint8Array(await file.arrayBuffer()),
    })),
  )
}

function hasDraggedFiles(event: DragEvent): boolean {
  return event.dataTransfer !== null && Array.from(event.dataTransfer.types).includes('Files')
}

function isTargetInThisComposer(
  event: DragEvent,
  sessionId: string | undefined,
  composerFocused: boolean,
): boolean {
  if (
    event.target instanceof Element &&
    event.target.closest(NON_COMPOSER_CHROME_SELECTOR) !== null
  ) {
    return false
  }
  const panel =
    event.target instanceof Element ? event.target.closest<HTMLElement>('[data-work-panel]') : null
  return panel !== null ? panel.dataset.workPanel === sessionId : composerFocused
}

function useDocumentFileDrop(options: {
  readonly sessionId: string | undefined
  readonly newSessionProjectId: string | null
  readonly canAttach: boolean
  readonly composerFocused: boolean
  readonly onDropError: (message: string | null) => void
  readonly onDropFiles: (files: readonly File[]) => Promise<void>
}): boolean {
  const { sessionId, newSessionProjectId, canAttach, composerFocused, onDropError, onDropFiles } =
    options
  const [draggingFiles, setDraggingFiles] = useState(false)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    setDraggingFiles(false)
    dragDepthRef.current = 0
  }, [newSessionProjectId, sessionId])

  useEffect(() => {
    const resetDrag = () => {
      dragDepthRef.current = 0
      setDraggingFiles(false)
    }
    const onDragEnter = (event: DragEvent) => {
      if (!canAttach || !hasDraggedFiles(event)) return
      if (!isTargetInThisComposer(event, sessionId, composerFocused)) return
      event.preventDefault()
      dragDepthRef.current += 1
      setDraggingFiles(true)
    }
    const onDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      if (!canAttach || !isTargetInThisComposer(event, sessionId, composerFocused)) {
        if (dragDepthRef.current > 0) resetDrag()
        return
      }
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (event: DragEvent) => {
      if (!hasDraggedFiles(event) || !isTargetInThisComposer(event, sessionId, composerFocused)) {
        return
      }
      event.preventDefault()
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDraggingFiles(false)
    }
    const onDrop = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      resetDrag()
      if (!canAttach || !isTargetInThisComposer(event, sessionId, composerFocused)) return
      event.preventDefault()
      if (sessionId === undefined || event.dataTransfer === null) {
        onDropError('当前不能附加文件，请先选择会话并等待运行核心就绪')
        return
      }
      void onDropFiles(Array.from(event.dataTransfer.files))
    }

    document.addEventListener('dragenter', onDragEnter)
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('dragleave', onDragLeave)
    document.addEventListener('drop', onDrop)
    window.addEventListener('dragend', resetDrag)
    window.addEventListener('blur', resetDrag)
    return () => {
      document.removeEventListener('dragenter', onDragEnter)
      document.removeEventListener('dragover', onDragOver)
      document.removeEventListener('dragleave', onDragLeave)
      document.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', resetDrag)
      window.removeEventListener('blur', resetDrag)
    }
  }, [canAttach, composerFocused, onDropError, onDropFiles, sessionId])

  return draggingFiles
}

function useFileImportCallbacks(
  sessionId: string | undefined,
  onDropError: (message: string | null) => void,
) {
  const store = useWorkspaceStore()

  const importFiles = useCallback(
    async (files: readonly File[], options?: { readonly clearDropError?: boolean }) => {
      if (files.length === 0 || sessionId === undefined) return
      if (options?.clearDropError !== false) onDropError(null)
      store.clearError()
      try {
        const imageFiles = files.filter(isSupportedImageFile)
        const regularFiles = files.filter(file => !isSupportedImageFile(file))
        const payloads = imageFiles.length === 0 ? [] : await buildDroppedImagePayloads(imageFiles)
        if (payloads.length > 0) {
          const imported = await store.importSessionImages(payloads, sessionId)
          if (!imported) return
        }
        if (regularFiles.length > 0) await store.addSessionFiles(sessionId, regularFiles)
      } catch (error) {
        onDropError(error instanceof Error ? error.message : '无法处理所选文件')
      }
    },
    [onDropError, sessionId, store],
  )

  const importDroppedEntries = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || sessionId === undefined) return
      onDropError(null)
      store.clearError()
      const inspect = getDesktopBridge().attachments?.inspectDroppedItems
      let remainingFiles = files
      let hadRejected = false
      if (typeof inspect === 'function') {
        try {
          const classified = await inspect(files)
          if (classified.folders.length > 0) store.addSessionFolders(sessionId, classified.folders)
          if (classified.rejected.length > 0) {
            hadRejected = true
            onDropError(
              classified.rejected.map(item => `「${item.name}」${item.reason}`).join('；'),
            )
          }
          remainingFiles = classified.fileIndices
            .map(idx => files[idx])
            .filter((file): file is File => file !== undefined)
        } catch (error) {
          onDropError(error instanceof Error ? error.message : '无法解析拖入的文件夹或文件')
          return
        }
      }
      if (remainingFiles.length > 0) {
        await importFiles(remainingFiles, { clearDropError: !hadRejected })
      }
    },
    [importFiles, onDropError, sessionId, store],
  )

  return { importFiles, importDroppedEntries }
}

/** 管理输入区的文件导入、剪贴板图片粘贴与全局拖放状态，卸载时自动解绑文档监听。 */
export function useComposerAttachmentHandlers({
  sessionId,
  newSessionProjectId,
  canAttach,
  composerFocused,
  onDropError,
}: UseComposerAttachmentHandlersOptions): ComposerAttachmentHandlers {
  const store = useWorkspaceStore()
  const { importFiles, importDroppedEntries } = useFileImportCallbacks(sessionId, onDropError)

  const draggingFiles = useDocumentFileDrop({
    sessionId,
    newSessionProjectId,
    canAttach,
    composerFocused,
    onDropError,
    onDropFiles: importDroppedEntries,
  })

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const pastedImages = Array.from(event.clipboardData.files).filter(file =>
        file.type.startsWith('image/'),
      )
      if (pastedImages.length === 0) return
      if (event.clipboardData.getData('text/plain') === '') event.preventDefault()
      if (!canAttach || sessionId === undefined) {
        onDropError('当前不能附加图片，请先选择会话并等待运行核心就绪')
        return
      }
      onDropError(null)
      void buildDroppedImagePayloads(pastedImages)
        .then(payloads => store.importSessionImages(payloads, sessionId))
        .catch(error => {
          onDropError(error instanceof Error ? error.message : '无法粘贴图片')
        })
    },
    [canAttach, onDropError, sessionId, store],
  )

  return { draggingFiles, importFiles, handlePaste }
}
