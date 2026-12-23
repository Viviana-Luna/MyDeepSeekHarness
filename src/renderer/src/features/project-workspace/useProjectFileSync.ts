/**
 * 渲染进程文件与目录外部变更同步 Hook：汇集后台 files-changed 事件流与窗口重新聚焦信号，
 * 对干净文档静默热更新、对脏文档即时上报磁盘冲突、对外部删除文件温和标记并同步刷新已展开目录树。
 * 拥有事件订阅与窗口聚焦监听，切换项目或卸载时统一释放。
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react'
import { parseDesktopProjectEvent } from '../../../../shared/project-events.ts'
import {
  parseDirectoryListing,
  parseProjectFile,
  type DirectoryListing,
  type ProjectFile,
  type ProjectFileWriteResult,
} from './project-types.ts'
import {
  directoryAncestors,
  isDocumentDirty,
  isMissingFileError,
  parentDirectory,
  type FileDocument,
} from './workspace-project.ts'

const FOCUS_SYNC_THROTTLE_MS = 1_000

/** 外部文件同步 Hook 的输入参数。 */
export interface UseProjectFileSyncOptions {
  readonly projectId: string | null
  readonly projectAccessId: string | null
  readonly hostReady: boolean
  readonly documentsRef: RefObject<Readonly<Record<string, FileDocument>>>
  readonly directoriesRef: RefObject<Readonly<Record<string, DirectoryListing>>>
  readonly expandedDirectoriesRef: RefObject<ReadonlySet<string>>
  readonly callProject: (
    operation: 'readFile' | 'listDirectory',
    payload?: Record<string, unknown>,
  ) => Promise<unknown>
  readonly onDocumentUpdated: (path: string, file: ProjectFile) => void
  readonly onDocumentConflict: (
    path: string,
    conflict: Extract<ProjectFileWriteResult, { status: 'conflict' }>,
  ) => void
  readonly onDocumentDeleted: (path: string) => void
  readonly onDirectoriesUpdated: (
    updates: Readonly<Record<string, DirectoryListing>>,
    removed: readonly string[],
  ) => void
}

/** 外部文件同步 Hook 暴露的按需同步入口。 */
export interface ProjectFileSyncHandle {
  syncDocument(relativePath: string): Promise<void>
  syncAllDocuments(): Promise<void>
  syncDirectories(changedPaths?: readonly string[] | null): Promise<void>
}

function sameDirectoryListing(
  previous: DirectoryListing | undefined,
  next: DirectoryListing,
): boolean {
  if (previous === undefined) return false
  if (previous.truncated !== next.truncated || previous.entries.length !== next.entries.length) {
    return false
  }
  return previous.entries.every((entry, index) => {
    const candidate = next.entries[index]
    return (
      candidate !== undefined &&
      candidate.name === entry.name &&
      candidate.relativePath === entry.relativePath &&
      candidate.kind === entry.kind &&
      candidate.size === entry.size &&
      Boolean(candidate.gitIgnored) === Boolean(entry.gitIgnored)
    )
  })
}

function affectedExpandedDirectories(
  expanded: ReadonlySet<string>,
  changedPaths: readonly string[] | null | undefined,
): string[] {
  const list = [...expanded]
  if (
    changedPaths === undefined ||
    changedPaths === null ||
    changedPaths.length === 0 ||
    changedPaths.some(path => path === '.gitignore' || path.endsWith('/.gitignore'))
  ) {
    return list
  }
  const targets = new Set<string>([''])
  for (const path of changedPaths) {
    targets.add(parentDirectory(path))
    for (const ancestor of directoryAncestors(parentDirectory(path))) targets.add(ancestor)
  }
  return list.filter(
    dir =>
      targets.has(dir) || changedPaths.some(path => dir === path || dir.startsWith(`${path}/`)),
  )
}

function reconcileSyncedDocument(
  path: string,
  latest: FileDocument,
  diskFile: ProjectFile,
  callbacks: Pick<UseProjectFileSyncOptions, 'onDocumentUpdated' | 'onDocumentConflict'>,
): void {
  if (latest.selectedFile.kind === 'text' && diskFile.kind === 'text') {
    const unchangedOnDisk =
      diskFile.revision === latest.selectedFile.revision &&
      diskFile.content === latest.selectedFile.content
    if (unchangedOnDisk) {
      if (latest.externalStatus === 'deleted') callbacks.onDocumentUpdated(path, diskFile)
      return
    }
    if (!isDocumentDirty(latest) || latest.fileDraft === diskFile.content) {
      callbacks.onDocumentUpdated(path, diskFile)
      return
    }
    callbacks.onDocumentConflict(path, {
      status: 'conflict',
      relativePath: path,
      currentRevision: diskFile.revision,
      currentByteLength: diskFile.byteLength,
    })
    return
  }
  if (latest.selectedFile.kind === 'image' && diskFile.kind === 'image') {
    const changed =
      latest.externalStatus === 'deleted' ||
      latest.selectedFile.base64 !== diskFile.base64 ||
      latest.selectedFile.mediaType !== diskFile.mediaType
    if (changed) callbacks.onDocumentUpdated(path, diskFile)
    return
  }
  if (!isDocumentDirty(latest)) callbacks.onDocumentUpdated(path, diskFile)
}

async function performDocumentSync(
  optionsRef: RefObject<UseProjectFileSyncOptions>,
  inFlight: Set<string>,
  queued: Set<string>,
  relativePath: string,
): Promise<void> {
  const current = optionsRef.current
  const requestProjectId = current.projectId
  if (!current.hostReady || requestProjectId === null) return
  const existing = current.documentsRef.current[relativePath]
  if (existing === undefined || existing.fileSaving) return
  if (inFlight.has(relativePath)) {
    queued.add(relativePath)
    return
  }
  inFlight.add(relativePath)
  try {
    const diskFile = parseProjectFile(
      await current.callProject('readFile', { relativePath, trackRecent: false }),
    )
    const latestOptions = optionsRef.current
    if (latestOptions.projectId !== requestProjectId) return
    const latestDoc = latestOptions.documentsRef.current[relativePath]
    if (latestDoc === undefined || latestDoc.fileSaving) return
    reconcileSyncedDocument(relativePath, latestDoc, diskFile, latestOptions)
  } catch (caught) {
    const latestOptions = optionsRef.current
    if (latestOptions.projectId !== requestProjectId) return
    if (isMissingFileError(caught) && latestOptions.documentsRef.current[relativePath]) {
      latestOptions.onDocumentDeleted(relativePath)
    }
  } finally {
    inFlight.delete(relativePath)
    if (queued.has(relativePath) && optionsRef.current.projectId === requestProjectId) {
      queued.delete(relativePath)
      void performDocumentSync(optionsRef, inFlight, queued, relativePath)
    }
  }
}

async function performDirectorySync(
  optionsRef: RefObject<UseProjectFileSyncOptions>,
  changedPaths?: readonly string[] | null,
): Promise<void> {
  const current = optionsRef.current
  const requestProjectId = current.projectId
  if (!current.hostReady || requestProjectId === null) return
  const targets = affectedExpandedDirectories(current.expandedDirectoriesRef.current, changedPaths)
  if (targets.length === 0) return
  const updates: Record<string, DirectoryListing> = {}
  const removed: string[] = []
  await Promise.all(
    targets.map(async dir => {
      try {
        const listing = parseDirectoryListing(
          await current.callProject('listDirectory', { relativePath: dir }),
        )
        if (optionsRef.current.projectId !== requestProjectId) return
        if (!sameDirectoryListing(optionsRef.current.directoriesRef.current[dir], listing)) {
          updates[dir] = listing
        }
      } catch (caught) {
        if (
          optionsRef.current.projectId === requestProjectId &&
          dir !== '' &&
          isMissingFileError(caught)
        ) {
          removed.push(dir)
        }
      }
    }),
  )
  if (optionsRef.current.projectId !== requestProjectId) return
  if (Object.keys(updates).length > 0 || removed.length > 0) {
    optionsRef.current.onDirectoriesUpdated(updates, removed)
  }
}

/**
 * 订阅当前项目的外部文件变更事件与窗口重新聚焦事件，保持已打开文档与目录树实时同步。
 */
export function useProjectFileSync(options: UseProjectFileSyncOptions): ProjectFileSyncHandle {
  const { projectId, projectAccessId, hostReady } = options
  const optionsRef = useRef(options)
  optionsRef.current = options
  const inFlightDocumentsRef = useRef(new Set<string>())
  const queuedDocumentsRef = useRef(new Set<string>())
  const lastFocusSyncAtRef = useRef(0)

  const syncDocument = useCallback(
    (relativePath: string) =>
      performDocumentSync(
        optionsRef,
        inFlightDocumentsRef.current,
        queuedDocumentsRef.current,
        relativePath,
      ),
    [],
  )
  const syncAllDocuments = useCallback(async () => {
    const paths = Object.keys(optionsRef.current.documentsRef.current)
    await Promise.all(paths.map(path => syncDocument(path)))
  }, [syncDocument])
  const syncDirectories = useCallback(
    (changedPaths?: readonly string[] | null) => performDirectorySync(optionsRef, changedPaths),
    [],
  )

  useEffect(() => {
    inFlightDocumentsRef.current.clear()
    queuedDocumentsRef.current.clear()
  }, [projectAccessId, projectId])

  useEffect(() => {
    if (projectAccessId === null || !hostReady) return
    const listen = window.dshDesktop?.projects?.onEvent
    if (typeof listen !== 'function') return
    return listen(raw => {
      const event = parseDesktopProjectEvent(raw)
      if (event === null || event.type !== 'files-changed' || event.projectId !== projectAccessId) {
        return
      }
      if (event.overflow || event.paths.length === 0) {
        void syncAllDocuments()
        void syncDirectories(null)
        return
      }
      const opened = optionsRef.current.documentsRef.current
      for (const path of event.paths) {
        if (opened[path] !== undefined) void syncDocument(path)
      }
      void syncDirectories(event.paths)
    })
  }, [hostReady, projectAccessId, syncAllDocuments, syncDirectories, syncDocument])

  useEffect(() => {
    if (projectAccessId === null || !hostReady) return
    const triggerFocusSync = () => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastFocusSyncAtRef.current < FOCUS_SYNC_THROTTLE_MS) return
      lastFocusSyncAtRef.current = now
      void syncAllDocuments()
      void syncDirectories(null)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') triggerFocusSync()
    }
    window.addEventListener('focus', triggerFocusSync)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', triggerFocusSync)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [hostReady, projectAccessId, syncAllDocuments, syncDirectories])

  return useMemo(
    () => ({ syncDocument, syncAllDocuments, syncDirectories }),
    [syncAllDocuments, syncDirectories, syncDocument],
  )
}
