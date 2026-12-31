/**
 * ACP 输入区附件 Hook：统一处理剪贴板粘贴截图/文件、拖拽文件/图片与选择器导入；
 * 支持 PNG/JPEG/WebP/GIF 图片走主进程魔数校验，其余任意本地文件经 `mydshAcp/uploadFile` 内容寻址上传，
 * 并在切换会话或发送后自动隔离在途异步结果。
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
import {
  formatAcpError,
  type AcpFileAttachment,
  type AcpFolderAttachment,
  type AcpImageAttachment,
} from './acp-types.ts'
import { useAcpFileAttachments } from './useAcpFileAttachments.ts'
import { useAcpFolderAttachments, validateRestoredAcpFolders } from './useAcpFolderAttachments.ts'

const SUPPORTED_EXT_PATTERN = /\.(?:gif|jpe?g|png|webp)$/iu

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/** 格式化附件的字节大小为易读的 KB / MB 文案。 */
export function formatAcpAttachmentSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isSupportedInlineImage(file: File): boolean {
  if (SUPPORTED_EXT_PATTERN.test(file.name)) return true
  return file.name.trim() === '' && Object.hasOwn(MIME_TO_EXT, file.type.toLowerCase())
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

async function readImageBytes(file: File): Promise<Uint8Array> {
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

function extractClipboardFiles(data: DataTransfer): File[] {
  const fromFiles = Array.from(data.files)
  if (fromFiles.length > 0) return fromFiles
  const fromItems: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) fromItems.push(file)
  }
  return fromItems
}

function shouldPreventPasteDefault(plainText: string, files: readonly File[]): boolean {
  if (plainText === '') return true
  const hasNonImage = files.some(file => !isSupportedInlineImage(file))
  if (!hasNonImage) return false
  const joinedNames = files
    .map(file => file.name.trim())
    .filter(Boolean)
    .join('\n')
  return joinedNames.length > 0 && plainText.trim() === joinedNames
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
  onDropFiles: (files: readonly File[]) => void,
  onError: (message: string) => void,
): void {
  if (!canAttach || event.dataTransfer === null) {
    onError('当前状态暂不可附加文件，请先选择项目并等待运行核心就绪')
    return
  }
  const dropped = Array.from(event.dataTransfer.files)
  if (dropped.length === 0) return
  onDropFiles(dropped)
}

async function buildDroppedImagePayloads(
  files: readonly File[],
  existingImages: readonly AcpImageAttachment[],
  existingFileCount: number,
): Promise<readonly DesktopDroppedImage[]> {
  if (files.length === 0) return []
  if (
    existingImages.length + existingFileCount + files.length >
    DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS
  ) {
    throw new Error(
      `每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 个文件或图片`,
    )
  }
  let totalBytes = existingImages.reduce((sum, item) => sum + item.bytes, 0)
  const descriptors: { readonly file: File; readonly name: string }[] = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!
    const name = normalizeImageFileName(file, existingImages.length + index)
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
    descriptors.map(async ({ file, name }) => ({ name, bytes: await readImageBytes(file) })),
  )
}

function validateAppendedAttachments(input: {
  readonly currentImages: readonly AcpImageAttachment[]
  readonly currentFileCount: number
  readonly addedImages: readonly AcpImageAttachment[]
  readonly addedFileCount: number
}): string | null {
  const totalCount =
    input.currentImages.length +
    input.currentFileCount +
    input.addedImages.length +
    input.addedFileCount
  if (totalCount > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    return `每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 个文件或图片`
  }
  const totalBytes =
    input.currentImages.reduce((sum, item) => sum + item.bytes, 0) +
    input.addedImages.reduce((sum, item) => sum + item.bytes, 0)
  if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
    return '每条消息的图片总大小不能超过 32 MB'
  }
  return null
}

function useAcpFileDrop(input: {
  readonly sessionKey: string
  readonly visible: boolean
  readonly canAttach: boolean
  readonly cardRef: RefObject<HTMLElement | null>
  readonly onDropFiles: (files: readonly File[]) => void
  readonly onError: (message: string) => void
}): boolean {
  const { sessionKey, visible, canAttach, cardRef, onDropFiles, onError } = input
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
      if (!canAttach) return
      if (!isEventInsideComposer(event, cardRef)) return
      event.preventDefault()
      dispatchDroppedFiles(event, canAttach, onDropFiles, onError)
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
  }, [canAttach, cardRef, onDropFiles, onError, visible])

  return dragging
}

async function runBridgeImageAction<T>(input: {
  readonly generationRef: { readonly current: number }
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly fallbackError: string
  readonly work: () => Promise<T>
}): Promise<T | undefined> {
  const { generationRef, setBusy, setError, fallbackError, work } = input
  const generation = generationRef.current
  setError(null)
  setBusy(true)
  try {
    const result = await work()
    return generation === generationRef.current ? result : undefined
  } catch (cause) {
    if (generation === generationRef.current) setError(formatAcpError(cause, fallbackError))
    return undefined
  } finally {
    if (generation === generationRef.current) setBusy(false)
  }
}

function requireAttachmentsBridge(message: string) {
  const api = getDesktopBridge().attachments
  if (!api) throw new Error(message)
  return api
}

function useAcpPasteHandler(input: {
  readonly canAttach: boolean
  readonly importMixedFiles: (files: readonly File[]) => Promise<void>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const { canAttach, importMixedFiles, setError } = input
  return useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const pastedFiles = extractClipboardFiles(event.clipboardData)
      if (pastedFiles.length === 0) return
      if (shouldPreventPasteDefault(event.clipboardData.getData('text/plain'), pastedFiles)) {
        event.preventDefault()
      }
      if (!canAttach) {
        setError('当前状态暂不可附加文件，请先选择项目并等待运行核心就绪')
        return
      }
      void importMixedFiles(pastedFiles)
    },
    [canAttach, importMixedFiles, setError],
  )
}

function useAcpAttachmentImporter(input: {
  readonly canAttach: boolean
  readonly busy: boolean
  readonly itemsRef: { readonly current: readonly AcpImageAttachment[] }
  readonly getFileCount: () => number
  readonly generationRef: { readonly current: number }
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly appendVerifiedImages: (added: readonly AcpImageAttachment[]) => void
  readonly addNonImageFiles: (files: readonly File[]) => Promise<void>
  readonly inspectAndAttachDropped: (files: readonly File[]) => Promise<readonly File[]>
}) {
  const {
    canAttach,
    busy,
    itemsRef,
    getFileCount,
    generationRef,
    setBusy,
    setError,
    appendVerifiedImages,
    addNonImageFiles,
    inspectAndAttachDropped,
  } = input

  const importImages = useCallback(
    async (files: readonly File[]) => {
      const imported = await runBridgeImageAction({
        generationRef,
        setBusy,
        setError,
        fallbackError: '无法附加图片',
        work: async () => {
          const payloads = await buildDroppedImagePayloads(files, itemsRef.current, getFileCount())
          if (payloads.length === 0) return []
          return requireAttachmentsBridge('当前桌面环境暂不支持导入图片附件').importImages(payloads)
        },
      })
      if (imported && imported.length > 0) appendVerifiedImages(imported)
    },
    [appendVerifiedImages, generationRef, getFileCount, itemsRef, setBusy, setError],
  )

  const importMixedFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0) return
      const total = itemsRef.current.length + getFileCount() + files.length
      if (total > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
        setError(`每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 个文件或图片`)
        return
      }
      const imageFiles = files.filter(isSupportedInlineImage)
      const otherFiles = files.filter(file => !isSupportedInlineImage(file))
      if (imageFiles.length > 0) await importImages(imageFiles)
      if (otherFiles.length > 0) await addNonImageFiles(otherFiles)
    },
    [addNonImageFiles, getFileCount, importImages, itemsRef, setError],
  )

  const importDroppedEntries = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0) return
      const regularFiles = await inspectAndAttachDropped(files)
      if (regularFiles.length > 0) await importMixedFiles(regularFiles)
    },
    [importMixedFiles, inspectAndAttachDropped],
  )

  const chooseImages = useCallback(async () => {
    if (!canAttach || busy) return
    const picked = await runBridgeImageAction({
      generationRef,
      setBusy,
      setError,
      fallbackError: '无法选择图片',
      work: () => requireAttachmentsBridge('当前桌面环境暂不支持选择图片附件').chooseImages(),
    })
    if (picked && picked.length > 0) appendVerifiedImages(picked)
  }, [appendVerifiedImages, busy, canAttach, generationRef, setBusy, setError])

  const onPaste = useAcpPasteHandler({ canAttach, importMixedFiles, setError })

  return { importMixedFiles, importDroppedEntries, chooseImages, onPaste }
}

function useAcpAttachmentRestore(input: {
  readonly itemsRef: { readonly current: readonly AcpImageAttachment[] }
  readonly foldersRef: { readonly current: readonly AcpFolderAttachment[] }
  readonly getFileCount: () => number
  readonly appendVerifiedImages: (added: readonly AcpImageAttachment[]) => void
  readonly restoreFiles: (restored: readonly AcpFileAttachment[]) => void
  readonly addFolders: (restored: readonly AcpFolderAttachment[]) => void
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const {
    itemsRef,
    foldersRef,
    getFileCount,
    appendVerifiedImages,
    restoreFiles,
    addFolders,
    setError,
  } = input
  const validateRestore = useCallback(
    (
      restoredImages: readonly AcpImageAttachment[],
      restoredFiles: readonly AcpFileAttachment[] = [],
      restoredFolders: readonly AcpFolderAttachment[] = [],
    ): string | null => {
      const folderError = validateRestoredAcpFolders(foldersRef.current, restoredFolders)
      if (folderError) return folderError
      if (restoredImages.length === 0 && restoredFiles.length === 0) return null
      return validateAppendedAttachments({
        currentImages: itemsRef.current,
        currentFileCount: getFileCount(),
        addedImages: restoredImages,
        addedFileCount: restoredFiles.length,
      })
    },
    [foldersRef, getFileCount, itemsRef],
  )
  const restore = useCallback(
    (
      restoredImages: readonly AcpImageAttachment[],
      restoredFiles: readonly AcpFileAttachment[] = [],
      restoredFolders: readonly AcpFolderAttachment[] = [],
    ): boolean => {
      if (
        restoredImages.length === 0 &&
        restoredFiles.length === 0 &&
        restoredFolders.length === 0
      ) {
        return true
      }
      const limitError = validateRestore(restoredImages, restoredFiles, restoredFolders)
      if (limitError) {
        setError(limitError)
        return false
      }
      setError(null)
      if (restoredImages.length > 0) appendVerifiedImages(restoredImages)
      if (restoredFiles.length > 0) restoreFiles(restoredFiles)
      if (restoredFolders.length > 0) addFolders(restoredFolders)
      return true
    },
    [addFolders, appendVerifiedImages, restoreFiles, setError, validateRestore],
  )
  return { validateRestore, restore }
}

function useAcpAttachmentMutators(input: {
  readonly itemsRef: { readonly current: readonly AcpImageAttachment[] }
  readonly fileState: ReturnType<typeof useAcpFileAttachments>
  readonly folderState: ReturnType<typeof useAcpFolderAttachments>
  readonly getFileCount: () => number
  readonly generationRef: { current: number }
  readonly setItems: Dispatch<SetStateAction<readonly AcpImageAttachment[]>>
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const {
    itemsRef,
    fileState,
    folderState,
    getFileCount,
    generationRef,
    setItems,
    setBusy,
    setError,
  } = input
  const appendVerifiedImages = useCallback(
    (added: readonly AcpImageAttachment[]) => {
      if (added.length === 0) return
      const limitError = validateAppendedAttachments({
        currentImages: itemsRef.current,
        currentFileCount: getFileCount(),
        addedImages: added,
        addedFileCount: 0,
      })
      if (limitError) return setError(limitError)
      setItems(current => {
        const recheck = validateAppendedAttachments({
          currentImages: current,
          currentFileCount: getFileCount(),
          addedImages: added,
          addedFileCount: 0,
        })
        if (recheck) {
          setError(recheck)
          return current
        }
        return [...current, ...added]
      })
    },
    [getFileCount, itemsRef, setError, setItems],
  )
  const { validateRestore, restore } = useAcpAttachmentRestore({
    itemsRef,
    foldersRef: folderState.foldersRef,
    getFileCount,
    appendVerifiedImages,
    restoreFiles: fileState.restoreFiles,
    addFolders: folderState.addFolders,
    setError,
  })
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
    folderState.clearFolders()
    fileState.clearFiles()
    setBusy(false)
    setError(null)
  }, [fileState, folderState, generationRef, setBusy, setError, setItems])
  const clearError = useCallback(() => setError(null), [setError])
  return { appendVerifiedImages, validateRestore, restore, removeAt, clear, clearError }
}

/** 管理单个 ACP 输入区待发送图片、普通文件与文件夹附件的粘贴、拖拽、选择与清理生命周期。 */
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

  const getImageCount = useCallback(() => itemsRef.current.length, [])
  const fileState = useAcpFileAttachments({ sessionKey, generationRef, getImageCount, setError })
  const folderState = useAcpFolderAttachments({
    sessionKey,
    canAttach,
    busy,
    generationRef,
    setBusy,
    setError,
  })
  const getFileCount = useCallback(() => fileState.filesRef.current.length, [fileState.filesRef])

  useEffect(() => {
    generationRef.current += 1
    setItems([])
    setBusy(false)
    setError(null)
  }, [sessionKey])

  const mutators = useAcpAttachmentMutators({
    itemsRef,
    fileState,
    folderState,
    getFileCount,
    generationRef,
    setItems,
    setBusy,
    setError,
  })
  const importer = useAcpAttachmentImporter({
    canAttach,
    busy,
    itemsRef,
    getFileCount,
    generationRef,
    setBusy,
    setError,
    appendVerifiedImages: mutators.appendVerifiedImages,
    addNonImageFiles: fileState.addFiles,
    inspectAndAttachDropped: folderState.inspectAndAttachDropped,
  })
  const dragging = useAcpFileDrop({
    sessionKey,
    visible,
    canAttach,
    cardRef,
    onDropFiles: files => void importer.importDroppedEntries(files),
    onError: setError,
  })

  return {
    items,
    files: fileState.files,
    folders: folderState.folders,
    readyFiles: fileState.readyFiles,
    filesPending: fileState.filesPending,
    busy,
    dragging,
    error,
    onPaste: importer.onPaste,
    chooseImages: importer.chooseImages,
    chooseFolders: folderState.chooseFolders,
    importMixedFiles: importer.importMixedFiles,
    removeFolder: folderState.removeFolder,
    retryFile: fileState.retryFile,
    removeFile: fileState.removeFile,
    ...mutators,
  }
}
