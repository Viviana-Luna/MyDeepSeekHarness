/**
 * ACP 输入区待发送文件夹附件管理 Hook：维护去重文件夹列表、系统目录多选框导入、
 * 拖入混合条目的主进程权威分类（分离文件夹与普通文件）以及队列撤回容量校验。
 * 运行在 renderer；仅维护前端会话内暂态列表，切会话时自动清空。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS } from '../../../../shared/chat-assets.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { formatAcpError, type AcpFolderAttachment } from './acp-types.ts'

/** 校验追加或回填文件夹列表是否超过单条消息文件夹上限。 */
export function validateRestoredAcpFolders(
  current: readonly AcpFolderAttachment[],
  incoming: readonly AcpFolderAttachment[],
): string | null {
  if (incoming.length === 0) return null
  const existing = new Set(current.map(item => item.path.toLowerCase()))
  const addedCount = incoming.filter(item => !existing.has(item.path.toLowerCase())).length
  if (current.length + addedCount > DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS) {
    return `每条消息最多附加 ${String(DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS)} 个文件夹`
  }
  return null
}

function useAcpFolderBridgeActions(input: {
  readonly canAttach: boolean
  readonly busy: boolean
  readonly generationRef: { readonly current: number }
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly addFolders: (added: readonly AcpFolderAttachment[]) => void
}) {
  const { canAttach, busy, generationRef, setBusy, setError, addFolders } = input
  const chooseFolders = useCallback(async () => {
    if (!canAttach || busy) return
    const generation = generationRef.current
    setError(null)
    setBusy(true)
    try {
      const api = getDesktopBridge().attachments
      if (typeof api?.chooseFolders !== 'function') {
        throw new Error('当前桌面环境暂不支持选择文件夹')
      }
      const picked = await api.chooseFolders()
      if (generation === generationRef.current && picked.length > 0) addFolders(picked)
    } catch (cause) {
      if (generation === generationRef.current) setError(formatAcpError(cause, '无法选择文件夹'))
    } finally {
      if (generation === generationRef.current) setBusy(false)
    }
  }, [addFolders, busy, canAttach, generationRef, setBusy, setError])

  const inspectAndAttachDropped = useCallback(
    async (files: readonly File[]): Promise<readonly File[]> => {
      const inspect = window.dshDesktop?.attachments?.inspectDroppedItems
      if (typeof inspect !== 'function') return files
      const generation = generationRef.current
      setError(null)
      setBusy(true)
      try {
        const classified = await inspect(files)
        if (generation !== generationRef.current) return []
        if (classified.folders.length > 0) addFolders(classified.folders)
        if (classified.rejected.length > 0) {
          setError(classified.rejected.map(item => `「${item.name}」${item.reason}`).join('；'))
        }
        return classified.fileIndices
          .map(idx => files[idx])
          .filter((file): file is File => file !== undefined)
      } catch (cause) {
        if (generation === generationRef.current) {
          setError(formatAcpError(cause, '无法解析拖入的文件夹或文件'))
        }
        return []
      } finally {
        if (generation === generationRef.current) setBusy(false)
      }
    },
    [addFolders, generationRef, setBusy, setError],
  )
  return { chooseFolders, inspectAndAttachDropped }
}

/** 管理单个 ACP 会话输入区的待发送文件夹附件列表与选择/拖拽分类动作。 */
export function useAcpFolderAttachments(input: {
  readonly sessionKey: string
  readonly canAttach: boolean
  readonly busy: boolean
  readonly generationRef: { readonly current: number }
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const { sessionKey, canAttach, busy, generationRef, setBusy, setError } = input
  const [folders, setFolders] = useState<readonly AcpFolderAttachment[]>([])
  const foldersRef = useRef<readonly AcpFolderAttachment[]>(folders)
  foldersRef.current = folders

  useEffect(() => {
    setFolders([])
  }, [sessionKey])

  const addFolders = useCallback(
    (added: readonly AcpFolderAttachment[]) => {
      if (added.length === 0) return
      setFolders(current => {
        const limitError = validateRestoredAcpFolders(current, added)
        if (limitError) {
          setError(limitError)
          return current
        }
        const existing = new Set(current.map(item => item.path.toLowerCase()))
        const fresh = added.filter(item => !existing.has(item.path.toLowerCase()))
        return fresh.length === 0 ? current : [...current, ...fresh]
      })
    },
    [setError],
  )

  const removeFolder = useCallback(
    (id: string) => {
      setFolders(current => current.filter(item => item.id !== id))
      setError(null)
    },
    [setError],
  )

  const clearFolders = useCallback(() => setFolders([]), [])
  const { chooseFolders, inspectAndAttachDropped } = useAcpFolderBridgeActions({
    canAttach,
    busy,
    generationRef,
    setBusy,
    setError,
    addFolders,
  })

  return {
    folders,
    foldersRef,
    addFolders,
    removeFolder,
    clearFolders,
    chooseFolders,
    inspectAndAttachDropped,
  }
}
