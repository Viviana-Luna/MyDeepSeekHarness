/**
 * 文件自动保存调度 Hook：运行在 renderer。
 * 按文档独立管理防抖定时器，在编辑停顿后静默落盘，并在切出标签、切离文件视图或窗口失焦时立即 flush；
 * 拥有全部自动保存定时器与窗口失焦监听，切换项目或组件卸载时统一清理。
 */
import { useEffect, useRef, type RefObject } from 'react'
import { isDocumentDirty, type FileDocument } from './workspace-project.ts'

/** 编辑停顿后触发自动保存的默认防抖时长（毫秒）。 */
export const FILE_AUTO_SAVE_DELAY_MS = 1_000

/** 自动保存调度 Hook 输入参数。 */
export interface UseFileAutoSaveOptions {
  readonly enabled: boolean
  readonly hostReady: boolean
  readonly projectId: string | null
  readonly activeView: string
  readonly activePath: string | null
  readonly documents: Readonly<Record<string, FileDocument>>
  readonly documentsRef: RefObject<Readonly<Record<string, FileDocument>>>
  readonly saveFile: (
    overwriteRevision?: string,
    path?: string | null,
    options?: { readonly silent?: boolean },
  ) => Promise<boolean>
}

function isAutoSaveEligible(doc: FileDocument | undefined): boolean {
  if (doc === undefined || !isDocumentDirty(doc)) return false
  if (doc.fileSaving || doc.fileConflict !== null || doc.externalStatus === 'deleted') return false
  return doc.autoSavePausedDraft !== doc.fileDraft
}

function clearAutoSaveTimer(
  timers: Map<string, number>,
  scheduledDrafts: Map<string, string>,
  path: string,
): void {
  const timer = timers.get(path)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    timers.delete(path)
  }
  scheduledDrafts.delete(path)
}

function clearAllAutoSaveTimers(
  timers: Map<string, number>,
  scheduledDrafts: Map<string, string>,
): void {
  for (const timer of timers.values()) window.clearTimeout(timer)
  timers.clear()
  scheduledDrafts.clear()
}

/**
 * 为已打开的文本文档调度防抖自动保存与失焦/切标签兜底保存。
 * 遇到磁盘冲突、外部删除、运行时离线或同草稿上次保存失败时自动暂停，避免无效重试。
 */
export function useFileAutoSave(options: UseFileAutoSaveOptions): void {
  const { enabled, hostReady, projectId, activeView, activePath, documents } = options
  const optionsRef = useRef(options)
  optionsRef.current = options
  const timersRef = useRef(new Map<string, number>())
  const scheduledDraftRef = useRef(new Map<string, string>())
  const previousActiveRef = useRef<{ path: string | null; view: string }>({
    path: activePath,
    view: activeView,
  })

  const flushPath = (path: string) => {
    clearAutoSaveTimer(timersRef.current, scheduledDraftRef.current, path)
    const current = optionsRef.current
    if (!current.enabled || !current.hostReady || current.projectId === null) return
    if (!isAutoSaveEligible(current.documentsRef.current[path])) return
    void current.saveFile(undefined, path, { silent: true })
  }

  useEffect(() => {
    if (!enabled || !hostReady || projectId === null) {
      clearAllAutoSaveTimers(timersRef.current, scheduledDraftRef.current)
      return
    }
    for (const path of timersRef.current.keys()) {
      if (!isAutoSaveEligible(documents[path])) {
        clearAutoSaveTimer(timersRef.current, scheduledDraftRef.current, path)
      }
    }
    for (const [path, doc] of Object.entries(documents)) {
      if (!isAutoSaveEligible(doc)) continue
      const draft = doc.fileDraft
      if (draft === null || scheduledDraftRef.current.get(path) === draft) continue
      clearAutoSaveTimer(timersRef.current, scheduledDraftRef.current, path)
      scheduledDraftRef.current.set(path, draft)
      const timer = window.setTimeout(() => {
        timersRef.current.delete(path)
        scheduledDraftRef.current.delete(path)
        flushPath(path)
      }, FILE_AUTO_SAVE_DELAY_MS)
      timersRef.current.set(path, timer)
    }
  }, [documents, enabled, hostReady, projectId])

  useEffect(() => {
    const previous = previousActiveRef.current
    previousActiveRef.current = { path: activePath, view: activeView }
    if (!enabled || !hostReady || projectId === null || previous.path === null) return
    const leftActiveFile = previous.path !== activePath
    const leftFilesView = previous.view === 'files' && activeView !== 'files'
    if (leftActiveFile || leftFilesView) flushPath(previous.path)
  }, [activePath, activeView, enabled, hostReady, projectId])

  useEffect(() => {
    if (!enabled || projectId === null) return
    const flushAll = () => {
      const current = optionsRef.current
      if (!current.enabled || !current.hostReady || current.projectId === null) return
      for (const path of Object.keys(current.documentsRef.current)) flushPath(path)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushAll()
    }
    window.addEventListener('blur', flushAll)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('blur', flushAll)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [enabled, projectId])

  useEffect(() => {
    clearAllAutoSaveTimers(timersRef.current, scheduledDraftRef.current)
    return () => {
      clearAllAutoSaveTimers(timersRef.current, scheduledDraftRef.current)
    }
  }, [projectId])
}
