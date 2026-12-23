/**
 * ACP 输入区图片附件 Hook：统一处理剪贴板粘贴截图、拖拽图片文件与原生文件选择器导入，
 * 通过主进程 `attachments` 桥完成魔数与尺寸校验，并在切换会话或发送后自动隔离在途异步结果。
 * 运行在 renderer；仅在 `visible` 为真时挂载文档拖拽监听并在卸载时完整移除。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import {
  DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES,
  DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS,
  DESKTOP_IMAGE_ATTACHMENT_MAX_NAME_LENGTH,
  DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  type DesktopDroppedImage,
} from '../../../../shared/image-attachments.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { isPureDirectoryDrop } from '../projects/folder-drop.ts'
import { formatAcpError, type AcpImageAttachment } from './acp-types.ts'

const SUPPORTED_EXT_PATTERN = /\.(?:gif|jpe?g|png|webp)$/iu

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/** 格式化图片附件的字节大小为易读的 KB / MB 文案。 */
export function formatAcpAttachmentSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isImageCandidate(file: File): boolean {
  return file.type.startsWith('image/') || SUPPORTED_EXT_PATTERN.test(file.name)
}

function normalizeImageFileName(file: File, index: number): string | null {
  const cleaned = file.name.replaceAll('/', '').replaceAll('\\', '').replaceAll('\0', '').trim()
  if (cleaned && SUPPORTED_EXT_PATTERN.test(cleaned)) {
    return cleaned.slice(0, DESKTOP_IMAGE_ATTACHMENT_MAX_NAME_LENGTH)
  }
  const ext = MIME_TO_EXT[file.type.toLowerCase()]
  if (!ext) return null
  return `pasted-image-${String(index + 1)}${ext}`
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer())
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener(
      'load',
      () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(new Uint8Array(reader.result))
        } else {
          reject(new Error('无法读取图片文件内容'))
        }
      },
      { once: true },
    )
    reader.addEventListener('error', () => reject(new Error('无法读取图片文件内容')), {
      once: true,
    })
    reader.readAsArrayBuffer(file)
  })
}

function extractClipboardImages(data: DataTransfer): File[] {
  const fromFiles = Array.from(data.files).filter(isImageCandidate)
  if (fromFiles.length > 0) return fromFiles
  const fromItems: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) fromItems.push(file)
  }
  return fromItems
}

function containsDraggedFiles(event: DragEvent): boolean {
  return event.dataTransfer !== null && Array.from(event.dataTransfer.types).includes('Files')
}

function isEventInsideComposer(event: DragEvent, cardRef: RefObject<HTMLElement | null>): boolean {
  const card = cardRef.current
  if (!card) return false
  const scope =
    card.closest<HTMLElement>('.acp-pane, [data-conversation-frame="true"], .conversation-frame') ??
    card
  return event.target instanceof Node && scope.contains(event.target)
}

function dispatchDroppedFiles(
  event: DragEvent,
  canAttach: boolean,
  onDropImages: (files: readonly File[]) => void,
  onError: (message: string) => void,
): void {
  if (!canAttach || event.dataTransfer === null) {
    onError('当前状态暂不可附加图片，请先选择项目并等待运行核心就绪')
    return
  }
  const dropped = Array.from(event.dataTransfer.files)
  if (dropped.length === 0) return
  const imageFiles = dropped.filter(isImageCandidate)
  if (imageFiles.length === 0) {
    onError('ACP 模式目前仅支持附加 PNG、JPEG、WebP 或 GIF 图片')
    return
  }
  onDropImages(imageFiles)
}

async function buildDroppedImagePayloads(
  files: readonly File[],
  existing: readonly AcpImageAttachment[],
): Promise<readonly DesktopDroppedImage[]> {
  if (files.length === 0) return []
  if (existing.length + files.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    throw new Error(`每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 张图片`)
  }
  let totalBytes = existing.reduce((sum, item) => sum + item.bytes, 0)
  const descriptors: { readonly file: File; readonly name: string }[] = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!
    const name = normalizeImageFileName(file, existing.length + index)
    if (!name) throw new Error('目前只支持 PNG、JPEG、WebP 或 GIF 图片附件')
    if (file.size === 0 || file.size > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES) {
      throw new Error('图片必须是 16 MB 以内的非空文件')
    }
    totalBytes += file.size
    if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
      throw new Error('每条消息的图片总大小不能超过 32 MB')
    }
    descriptors.push({ file, name })
  }
  return Promise.all(
    descriptors.map(async ({ file, name }) => ({ name, bytes: await readFileBytes(file) })),
  )
}

function validateAppendedAttachments(
  current: readonly AcpImageAttachment[],
  added: readonly AcpImageAttachment[],
): string | null {
  if (current.length + added.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    return `每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 张图片`
  }
  const totalBytes =
    current.reduce((sum, item) => sum + item.bytes, 0) +
    added.reduce((sum, item) => sum + item.bytes, 0)
  if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
    return '每条消息的图片总大小不能超过 32 MB'
  }
  return null
}

function useAcpImageDrop(input: {
  readonly sessionKey: string
  readonly visible: boolean
  readonly canAttach: boolean
  readonly cardRef: RefObject<HTMLElement | null>
  readonly onDropImages: (files: readonly File[]) => void
  readonly onError: (message: string) => void
}): boolean {
  const { sessionKey, visible, canAttach, cardRef, onDropImages, onError } = input
  const [dragging, setDragging] = useState(false)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    dragDepthRef.current = 0
    setDragging(false)
  }, [sessionKey])

  useEffect(() => {
    if (!visible) {
      dragDepthRef.current = 0
      setDragging(false)
      return
    }
    const resetDrag = () => {
      dragDepthRef.current = 0
      setDragging(false)
    }
    const onDragEnter = (event: DragEvent) => {
      if (!canAttach || !containsDraggedFiles(event) || !isEventInsideComposer(event, cardRef)) {
        return
      }
      event.preventDefault()
      dragDepthRef.current += 1
      setDragging(true)
    }
    const onDragOver = (event: DragEvent) => {
      if (!containsDraggedFiles(event)) return
      if (!canAttach || !isEventInsideComposer(event, cardRef)) {
        if (dragDepthRef.current > 0) resetDrag()
        return
      }
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (event: DragEvent) => {
      if (!containsDraggedFiles(event) || !isEventInsideComposer(event, cardRef)) return
      event.preventDefault()
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDragging(false)
    }
    const onDrop = (event: DragEvent) => {
      if (!containsDraggedFiles(event)) return
      resetDrag()
      if (!canAttach || isPureDirectoryDrop(event.dataTransfer)) return
      if (!isEventInsideComposer(event, cardRef)) return
      event.preventDefault()
      dispatchDroppedFiles(event, canAttach, onDropImages, onError)
    }
    document.addEventListener('dragenter', onDragEnter)
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('dragleave', onDragLeave)
    document.addEventListener('drop', onDrop)
    window.addEventListener('blur', resetDrag)
    return () => {
      document.removeEventListener('dragenter', onDragEnter)
      document.removeEventListener('dragover', onDragOver)
      document.removeEventListener('dragleave', onDragLeave)
      document.removeEventListener('drop', onDrop)
      window.removeEventListener('blur', resetDrag)
    }
  }, [canAttach, cardRef, onDropImages, onError, visible])

  return dragging
}

function useAcpImageImporter(input: {
  readonly canAttach: boolean
  readonly busy: boolean
  readonly itemsRef: { readonly current: readonly AcpImageAttachment[] }
  readonly generationRef: { readonly current: number }
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly appendVerified: (added: readonly AcpImageAttachment[]) => void
}) {
  const { canAttach, busy, itemsRef, generationRef, setBusy, setError, appendVerified } = input

  const importFiles = useCallback(
    async (files: readonly File[]) => {
      const generation = generationRef.current
      setError(null)
      setBusy(true)
      try {
        const payloads = await buildDroppedImagePayloads(files, itemsRef.current)
        if (payloads.length === 0 || generation !== generationRef.current) return
        const attachmentsApi = getDesktopBridge().attachments
        if (!attachmentsApi) throw new Error('当前桌面环境暂不支持导入图片附件')
        const imported = await attachmentsApi.importImages(payloads)
        if (generation !== generationRef.current) return
        appendVerified(imported)
      } catch (cause) {
        if (generation === generationRef.current) setError(formatAcpError(cause, '无法附加图片'))
      } finally {
        if (generation === generationRef.current) setBusy(false)
      }
    },
    [appendVerified, generationRef, itemsRef, setBusy, setError],
  )

  const chooseImages = useCallback(async () => {
    if (!canAttach || busy) return
    const generation = generationRef.current
    setError(null)
    setBusy(true)
    try {
      const attachmentsApi = getDesktopBridge().attachments
      if (!attachmentsApi) throw new Error('当前桌面环境暂不支持选择图片附件')
      const picked = await attachmentsApi.chooseImages()
      if (generation !== generationRef.current) return
      appendVerified(picked)
    } catch (cause) {
      if (generation === generationRef.current) setError(formatAcpError(cause, '无法选择图片'))
    } finally {
      if (generation === generationRef.current) setBusy(false)
    }
  }, [appendVerified, busy, canAttach, generationRef, setBusy, setError])

  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const images = extractClipboardImages(event.clipboardData)
      if (images.length === 0) return
      if (event.clipboardData.getData('text/plain') === '') event.preventDefault()
      if (!canAttach) {
        setError('当前状态暂不可附加图片，请先选择项目并等待运行核心就绪')
        return
      }
      void importFiles(images)
    },
    [canAttach, importFiles, setError],
  )

  return { importFiles, chooseImages, onPaste }
}

function useAcpAttachmentMutators(input: {
  readonly itemsRef: { readonly current: readonly AcpImageAttachment[] }
  readonly generationRef: { current: number }
  readonly setItems: Dispatch<SetStateAction<readonly AcpImageAttachment[]>>
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const { itemsRef, generationRef, setItems, setBusy, setError } = input
  const appendVerified = useCallback(
    (added: readonly AcpImageAttachment[]) => {
      if (added.length === 0) return
      const limitError = validateAppendedAttachments(itemsRef.current, added)
      if (limitError) {
        setError(limitError)
        return
      }
      setItems(current => {
        const recheck = validateAppendedAttachments(current, added)
        if (recheck) {
          setError(recheck)
          return current
        }
        return [...current, ...added]
      })
    },
    [itemsRef, setError, setItems],
  )
  const validateRestore = useCallback(
    (restored: readonly AcpImageAttachment[]): string | null => {
      if (restored.length === 0) return null
      return validateAppendedAttachments(itemsRef.current, restored)
    },
    [itemsRef],
  )
  const restore = useCallback(
    (restored: readonly AcpImageAttachment[]): boolean => {
      if (restored.length === 0) return true
      const limitError = validateAppendedAttachments(itemsRef.current, restored)
      if (limitError) {
        setError(limitError)
        return false
      }
      setError(null)
      appendVerified(restored)
      return true
    },
    [appendVerified, itemsRef, setError],
  )
  const removeAt = useCallback(
    (index: number) => {
      setItems(current => current.filter((_, itemIndex) => itemIndex !== index))
      setError(null)
    },
    [setError, setItems],
  )
  const clear = useCallback(() => {
    generationRef.current += 1
    setItems([])
    setBusy(false)
    setError(null)
  }, [generationRef, setBusy, setError, setItems])
  const clearError = useCallback(() => setError(null), [setError])
  return { appendVerified, validateRestore, restore, removeAt, clear, clearError }
}

/** 管理单个 ACP 输入区待发送图片附件的粘贴、拖拽、文件选择与清理生命周期。 */
export function useAcpComposerAttachments(input: {
  readonly sessionKey: string
  readonly canAttach: boolean
  readonly visible: boolean
  readonly cardRef: RefObject<HTMLElement | null>
}) {
  const { sessionKey, canAttach, visible, cardRef } = input
  const [items, setItems] = useState<readonly AcpImageAttachment[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const itemsRef = useRef<readonly AcpImageAttachment[]>(items)
  itemsRef.current = items
  const generationRef = useRef(0)

  useEffect(() => {
    generationRef.current += 1
    setItems([])
    setBusy(false)
    setError(null)
  }, [sessionKey])

  const mutators = useAcpAttachmentMutators({
    itemsRef,
    generationRef,
    setItems,
    setBusy,
    setError,
  })
  const { importFiles, chooseImages, onPaste } = useAcpImageImporter({
    canAttach,
    busy,
    itemsRef,
    generationRef,
    setBusy,
    setError,
    appendVerified: mutators.appendVerified,
  })
  const dragging = useAcpImageDrop({
    sessionKey,
    visible,
    canAttach,
    cardRef,
    onDropImages: files => {
      void importFiles(files)
    },
    onError: setError,
  })

  return {
    items,
    busy,
    dragging,
    error,
    onPaste,
    chooseImages,
    validateRestore: mutators.validateRestore,
    restore: mutators.restore,
    removeAt: mutators.removeAt,
    clear: mutators.clear,
    clearError: mutators.clearError,
  }
}
