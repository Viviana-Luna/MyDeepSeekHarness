/**
 * ACP 输入区普通文件附件上传 Hook：负责文件体积与总数量校验、分块 Base64 编码、
 * 串行调用 `mydshAcp/uploadFile` 落盘取得无路径回执，以及重试、移除与队列撤回恢复。
 * 运行在 renderer；仅持有当前草稿未上传/待重试的 `File` 内存引用，切换会话或发送后立即清空。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS } from '../../../../shared/image-attachments.ts'
import { uploadAcpFile } from './acp-client.ts'
import {
  formatAcpError,
  type AcpFileAttachment,
  type AcpPendingFileAttachment,
} from './acp-types.ts'

/** 单个 ACP 普通文件附件的最大字节数（47 MiB，与原生文件上传 IPC 上限对齐）。 */
export const ACP_FILE_ATTACHMENT_MAX_BYTES = 47 * 1024 * 1024

function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then(buffer => new Uint8Array(buffer))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener(
      'load',
      () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(new Uint8Array(reader.result))
        } else {
          reject(new Error('无法读取文件内容'))
        }
      },
      { once: true },
    )
    reader.addEventListener('error', () => reject(new Error('无法读取文件内容')), { once: true })
    reader.readAsArrayBuffer(file)
  })
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768))
  }
  return btoa(binary)
}

function isValidUploadedReceipt(value: unknown, expectedBytes: number): value is AcpFileAttachment {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.attachmentId === 'string' &&
    typeof record.name === 'string' &&
    typeof record.mimeType === 'string' &&
    record.bytes === expectedBytes
  )
}

function createPendingFileId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `acp-file-${String(Date.now())}-${String(Math.random()).slice(2, 10)}`
}

function useAcpFileUploader(input: {
  readonly filesRef: { current: readonly AcpPendingFileAttachment[] }
  readonly fileSourcesRef: { readonly current: Map<string, File> }
  readonly generationRef: { readonly current: number }
  readonly getImageCount: () => number
  readonly setFiles: Dispatch<SetStateAction<readonly AcpPendingFileAttachment[]>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const { filesRef, fileSourcesRef, generationRef, getImageCount, setFiles, setError } = input

  const patchFile = useCallback(
    (id: string, patch: Partial<AcpPendingFileAttachment>) => {
      setFiles(current => {
        const next = current.map(item => (item.id === id ? { ...item, ...patch } : item))
        filesRef.current = next
        return next
      })
    },
    [filesRef, setFiles],
  )

  const uploadSingle = useCallback(
    async (id: string, file: File, generation: number) => {
      patchFile(id, { status: 'uploading', error: undefined })
      try {
        const bytes = await readFileBytes(file)
        if (generation !== generationRef.current || !fileSourcesRef.current.has(id)) return
        const receipt = await uploadAcpFile({
          name: file.name || '文件',
          data: encodeBytesToBase64(bytes),
          ...(file.type ? { mimeType: file.type } : {}),
        })
        if (generation !== generationRef.current || !fileSourcesRef.current.has(id)) return
        if (!isValidUploadedReceipt(receipt, file.size)) {
          throw new Error('ACP 后台返回了无效的文件附件回执')
        }
        patchFile(id, {
          status: 'ready',
          name: receipt.name,
          bytes: receipt.bytes,
          attachment: receipt,
          error: undefined,
        })
      } catch (cause) {
        if (generation !== generationRef.current || !fileSourcesRef.current.has(id)) return
        patchFile(id, { status: 'error', error: formatAcpError(cause, '上传文件失败') })
      }
    },
    [fileSourcesRef, generationRef, patchFile],
  )

  const addFiles = useCallback(
    async (rawFiles: readonly File[]) => {
      if (rawFiles.length === 0) return
      const total = getImageCount() + filesRef.current.length + rawFiles.length
      if (total > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
        setError(`每条消息最多只能附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS)} 个文件或图片`)
        return
      }
      if (rawFiles.some(file => file.size > ACP_FILE_ATTACHMENT_MAX_BYTES)) {
        setError('单个文件不能超过 47 MiB')
        return
      }
      setError(null)
      const generation = generationRef.current
      const added = rawFiles.map(file => {
        const id = createPendingFileId()
        fileSourcesRef.current.set(id, file)
        return { id, name: file.name || '文件', bytes: file.size, status: 'uploading' as const }
      })
      setFiles(current => {
        const next = [...current, ...added]
        filesRef.current = next
        return next
      })
      for (let index = 0; index < added.length; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- 串行上传以平滑内存与 IPC 带宽占用。
        await uploadSingle(added[index]!.id, rawFiles[index]!, generation)
      }
    },
    [fileSourcesRef, filesRef, generationRef, getImageCount, setError, setFiles, uploadSingle],
  )

  return { uploadSingle, addFiles }
}

function toReadyPendingEntries(restored: readonly AcpFileAttachment[]): AcpPendingFileAttachment[] {
  return restored.map(attachment => ({
    id: createPendingFileId(),
    name: attachment.name,
    bytes: attachment.bytes,
    status: 'ready',
    attachment,
  }))
}

/** 管理单个 ACP 输入区待发送普通文件附件的上传、重试、移除与队列撤回恢复。 */
export function useAcpFileAttachments(input: {
  readonly sessionKey: string
  readonly generationRef: { readonly current: number }
  readonly getImageCount: () => number
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const { sessionKey, generationRef, getImageCount, setError } = input
  const [files, setFiles] = useState<readonly AcpPendingFileAttachment[]>([])
  const filesRef = useRef<readonly AcpPendingFileAttachment[]>(files)
  filesRef.current = files
  const fileSourcesRef = useRef(new Map<string, File>())

  useEffect(() => {
    fileSourcesRef.current.clear()
    filesRef.current = []
    setFiles([])
  }, [sessionKey])

  const { uploadSingle, addFiles } = useAcpFileUploader({
    filesRef,
    fileSourcesRef,
    generationRef,
    getImageCount,
    setFiles,
    setError,
  })

  const retryFile = useCallback(
    (id: string) => {
      const source = fileSourcesRef.current.get(id)
      if (!source) return
      setError(null)
      void uploadSingle(id, source, generationRef.current)
    },
    [generationRef, setError, uploadSingle],
  )

  const removeFile = useCallback(
    (id: string) => {
      fileSourcesRef.current.delete(id)
      setFiles(current => {
        const next = current.filter(item => item.id !== id)
        filesRef.current = next
        return next
      })
      setError(null)
    },
    [setError],
  )

  const restoreFiles = useCallback((restored: readonly AcpFileAttachment[]) => {
    if (restored.length === 0) return
    const entries = toReadyPendingEntries(restored)
    setFiles(current => {
      const next = [...current, ...entries]
      filesRef.current = next
      return next
    })
  }, [])

  const clearFiles = useCallback(() => {
    fileSourcesRef.current.clear()
    filesRef.current = []
    setFiles([])
  }, [])

  const filesPending = useMemo(() => files.some(item => item.status !== 'ready'), [files])
  const readyFiles = useMemo<readonly AcpFileAttachment[]>(
    () =>
      files.flatMap(item => (item.status === 'ready' && item.attachment ? [item.attachment] : [])),
    [files],
  )

  return {
    files,
    filesRef,
    filesPending,
    readyFiles,
    addFiles,
    retryFile,
    removeFile,
    restoreFiles,
    clearFiles,
  }
}
