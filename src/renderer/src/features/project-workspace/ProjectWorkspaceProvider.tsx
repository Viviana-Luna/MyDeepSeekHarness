import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { normalizeProjectPath } from '../../domain/project.ts'
import {
  parseDirectoryListing,
  parseContentSearchResult,
  parseFileIndexQueryResult,
  parseFileIndexStatus,
  parseFileWorkspaceState,
  parseProjectFile,
  parseProjectFileWriteResult,
  type DirectoryListing,
  type ContentSearchResult,
  type FileIndexQueryResult,
  type FileIndexStatus,
  type FileWorkspaceTab,
  type ProjectFile,
  type ProjectFileWriteResult,
  type OutlineItem,
} from './project-types.ts'
import { DESKTOP_FILE_WORKSPACE_LIMITS } from '../../../../shared/file-workspace-state.ts'
import type { DesktopMarkdownDefaultView } from '../../../../shared/appearance.ts'
import {
  createFileDocument,
  directoryAncestors,
  isDocumentDirty,
  isMissingFileError,
  parentDirectory,
  resolveSessionProjectId,
  resolveWorkspaceProject,
  type FileDocument,
  type FileNavigationTarget,
} from './workspace-project.ts'
import {
  isSameOrDescendantPath,
  pushFileHistoryEntry,
  remapDocumentsOnRename,
  remapExpandedDirectoriesOnRename,
  remapOpenTabsOnRename,
  remapPathWithPrefix,
  removeDocumentsUnderPath,
  type FileHistoryEntry,
} from './workspace-file-mutations.ts'
import { candidateImportPaths } from '../files/code-navigation.ts'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import { useFileAutoSave } from './useFileAutoSave.ts'
import { useProjectFileSync } from './useProjectFileSync.ts'

interface ProjectWorkspaceState {
  projectCwd?: string | null
  revealPath?(relativePath?: string): Promise<void>
  documents: Readonly<Record<string, FileDocument>>
  closeProjectTabs(sessionIds: readonly string[], closeOthers: () => void): void
  directories: Readonly<Record<string, DirectoryListing>>
  expandedDirectories: ReadonlySet<string>
  selectedFile: ProjectFile | null
  fileDraft: string | null
  fileDirty: boolean
  fileSaving: boolean
  fileConflict: Extract<ProjectFileWriteResult, { status: 'conflict' }> | null
  externalStatus: 'ok' | 'deleted'
  externalSyncToken: number
  navigationTarget: FileNavigationTarget | null
  autoSaveEnabled: boolean
  markdownDefaultView: DesktopMarkdownDefaultView
  outlineItems: readonly OutlineItem[]
  unsavedChangesReason: string | null
  unsavedChangesPaths: readonly string[]
  selectedLine: number | null
  openFiles: readonly FileWorkspaceTab[]
  canNavigateBack: boolean
  canNavigateForward: boolean
  treeScrollLeft: number
  treeScrollTop: number
  /** 仅在切换项目或从磁盘恢复状态时递增，用于通知文件树单向回放保存的滚动位置。 */
  treeScrollRestoreRevision?: number
  /** 同步读取当前文件树最新的滚动偏移，避免高频滚动触发 Provider 全树重渲染。 */
  readTreeScroll?(): { readonly left: number; readonly top: number }
  fileIndexStatus: FileIndexStatus
  loading: boolean
  error: string | null
  quickOpenOpen: boolean
  projectSearchOpen: boolean
  openQuickOpen(): void
  closeQuickOpen(): void
  openProjectSearch(): void
  closeProjectSearch(): void
  clearError(): void
  refresh(): Promise<void>
  toggleDirectory(relativePath: string): Promise<void>
  openFile(
    relativePath: string,
    line?: number,
    options?: { readonly projectId?: string },
  ): Promise<void>
  openFileFromConversation(relativePath: string, line?: number): Promise<boolean>
  openPinnedFile(relativePath: string): Promise<void>
  ensureFileLoaded(relativePath: string): Promise<void>
  selectFileTab(relativePath: string): void
  pinFile(relativePath: string): void
  closeFileTab(relativePath: string): void
  navigateFileHistory(direction: -1 | 1): void
  revealDirectory(relativePath: string): Promise<void>
  updateTreeScroll(left: number, top: number): void
  updateFileDraft(content: string, path?: string): void
  saveFile(
    overwriteRevision?: string,
    path?: string | null,
    options?: { readonly silent?: boolean },
  ): Promise<boolean>
  reloadSelectedFile(path?: string): Promise<void>
  discardFileChanges(path?: string): void
  dismissFileConflict(path?: string): void
  updateOutline(items: readonly OutlineItem[], path?: string): void
  updateActiveFileLine(line: number, path?: string): void
  revealOutlineLine(line: number): void
  resolveUnsavedChanges(choice: 'save' | 'discard' | 'cancel'): Promise<void>
  selectProject(projectId: string | null): void
  openWorkInFilesMode(): void
  selectProjectPath(projectId: string, cwd: string): void
  navigateProjectTab(projectId: string, action: () => void): void
  selectSession(sessionId: string, showAllProjects?: boolean): void
  selectSessionTab(sessionId: string): void
  closeSessionTab(sessionId: string): void
  createSession(projectId?: string, agentPreset?: string): void
  switchDraftWorkspace(
    projectId: string,
    options?: {
      readonly sessionId?: string | null
      readonly onSwitched?: (targetSessionId: string) => void
    },
  ): void
  createWorkspace(): void
  openDroppedDirectories(directories: readonly string[]): void
  buildFileIndex(force?: boolean): Promise<void>
  queryFiles(query: string): Promise<FileIndexQueryResult>
  searchContent(query: string, caseSensitive: boolean): Promise<ContentSearchResult>
  cancelContentSearch(): void
  createFile?(relativePath: string, content?: string): Promise<string>
  createDirectory?(relativePath: string): Promise<string>
  renamePath?(relativePath: string, targetRelativePath: string): Promise<string>
  trashPath?(relativePath: string): Promise<void>
  findSymbolDefinitions?(symbol: string, currentRelativePath?: string): Promise<ContentSearchResult>
  resolveImportTarget?(fromRelativePath: string, specifier: string): Promise<string | null>
}

interface PendingUnsavedAction {
  readonly kind: 'navigation' | 'close'
  readonly reason: string
  readonly paths?: readonly string[]
  readonly run: () => unknown | Promise<unknown>
  readonly cancel?: () => unknown | Promise<unknown>
}

interface OpenFileOptions {
  pin?: boolean
  preserveTabs?: boolean
  historyIndex?: number
  skipHistory?: boolean
  silent?: boolean
  activateView?: boolean
  reload?: boolean
  keepActivePath?: boolean
}

const ProjectWorkspaceContext = createContext<ProjectWorkspaceState | null>(null)

const EMPTY_FILE_INDEX_STATUS: FileIndexStatus = Object.freeze({
  phase: 'idle',
  fileCount: 0,
})

const MAX_FILE_HISTORY = 100

function message(error: unknown): string {
  const raw = error instanceof Error ? error.message : '项目操作失败'
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

export function ProjectWorkspaceProvider({ children }: { children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const workspaceProject = resolveWorkspaceProject(snapshot)
  const workspaceProjectRef = useRef(workspaceProject)
  workspaceProjectRef.current = workspaceProject
  const callWorkspaceProject = useCallback(
    (operation: Parameters<typeof store.callProject>[0], payload: Record<string, unknown> = {}) =>
      store.callProject(operation, payload, workspaceProjectRef.current),
    [store],
  )
  const projectId = workspaceProject?.id ?? null
  const projectCwd = workspaceProject?.cwd ?? null
  const projectAccessId = workspaceProject?.projectAccessId ?? null
  const hostReady = snapshot.hostStatus === null || snapshot.hostStatus.kind === 'ready'
  const autoSaveEnabled = snapshot.settings?.editorAutoSave ?? true
  const markdownDefaultView: DesktopMarkdownDefaultView =
    snapshot.settings?.editorMarkdownDefaultView ?? 'preview'
  const fileWorkspaceApi = window.dshDesktop?.fileWorkspace
  const generation = useRef(0)
  const fileIndexRequestGeneration = useRef(0)
  const fileRequestGeneration = useRef(0)
  const contentSearchRequestGeneration = useRef(0)
  const deferredIndexTimerRef = useRef<number | null>(null)
  const buildFileIndexRef = useRef<(force?: boolean) => Promise<void>>(async () => undefined)
  const clearDeferredIndexTimer = useCallback(() => {
    if (deferredIndexTimerRef.current !== null) {
      window.clearTimeout(deferredIndexTimerRef.current)
      deferredIndexTimerRef.current = null
    }
  }, [])
  const navigationTokenRef = useRef(0)
  const pendingProjectOpenRef = useRef<{
    readonly projectId: string
    readonly relativePath: string
    readonly line?: number
  } | null>(null)
  const savingPathsRef = useRef(new Map<string, Promise<boolean>>())
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const projectAccessIdRef = useRef(projectAccessId)
  projectAccessIdRef.current = projectAccessId
  const [directories, setDirectories] = useState<Record<string, DirectoryListing>>({})
  const [expandedDirectories, setExpandedDirectories] = useState<Set<string>>(new Set(['']))
  const expandedDirectoriesRef = useRef(expandedDirectories)
  expandedDirectoriesRef.current = expandedDirectories
  const [documents, setDocuments] = useState<Record<string, FileDocument>>({})
  const documentsRef = useRef(documents)
  documentsRef.current = documents
  const [activePath, setActivePath] = useState<string | null>(null)
  const activePathRef = useRef(activePath)
  activePathRef.current = activePath
  const [quickOpenOpen, setQuickOpenOpen] = useState(false)
  const [projectSearchOpen, setProjectSearchOpen] = useState(false)
  const openQuickOpen = useCallback(() => {
    setProjectSearchOpen(false)
    setQuickOpenOpen(true)
    if (deferredIndexTimerRef.current !== null) {
      clearDeferredIndexTimer()
      void buildFileIndexRef.current(true)
    }
  }, [clearDeferredIndexTimer])
  const closeQuickOpen = useCallback(() => {
    setQuickOpenOpen(false)
  }, [])
  const openProjectSearch = useCallback(() => {
    setQuickOpenOpen(false)
    setProjectSearchOpen(true)
    if (deferredIndexTimerRef.current !== null) {
      clearDeferredIndexTimer()
      void buildFileIndexRef.current(true)
    }
  }, [clearDeferredIndexTimer])
  const closeProjectSearch = useCallback(() => {
    setProjectSearchOpen(false)
  }, [])
  const currentDocument = activePath === null ? undefined : documents[activePath]
  const selectedFile = currentDocument?.selectedFile ?? null
  const fileDraft = currentDocument?.fileDraft ?? null
  const fileSaving = currentDocument?.fileSaving ?? false
  const fileConflict = currentDocument?.fileConflict ?? null
  const externalStatus = currentDocument?.externalStatus ?? 'ok'
  const externalSyncToken = currentDocument?.externalSyncToken ?? 0
  const navigationTarget = currentDocument?.navigationTarget ?? null
  const outlineItems = currentDocument?.outlineItems ?? []
  const selectedLine = currentDocument?.cursorLine ?? null
  const createNavigationTarget = useCallback((line?: number): FileNavigationTarget | null => {
    if (!Number.isSafeInteger(line) || Number(line) <= 0) return null
    navigationTokenRef.current += 1
    return { line: Number(line), token: navigationTokenRef.current }
  }, [])
  const setSelectedFile = useCallback((file: ProjectFile | null) => {
    activePathRef.current = file?.relativePath ?? null
    setActivePath(file?.relativePath ?? null)
    if (file) {
      setDocuments(current => {
        const existing = current[file.relativePath]
        return {
          ...current,
          [file.relativePath]: existing
            ? { ...existing, selectedFile: file, externalStatus: 'ok' }
            : createFileDocument(file, null),
        }
      })
    }
  }, [])
  const updateDocument = useCallback(
    <K extends keyof FileDocument>(
      key: K,
      value: SetStateAction<FileDocument[K]>,
      path = activePathRef.current,
    ) => {
      if (path === null) return
      setDocuments(current => {
        const doc = current[path]
        if (!doc) return current
        const next =
          typeof value === 'function'
            ? (value as (previous: FileDocument[K]) => FileDocument[K])(doc[key])
            : value
        return { ...current, [path]: { ...doc, [key]: next } }
      })
    },
    [],
  )
  const setFileDraft = useCallback(
    (value: SetStateAction<string | null>) => {
      updateDocument('fileDraft', value)
    },
    [updateDocument],
  )
  const setFileConflict = useCallback(
    (value: FileDocument['fileConflict']) => {
      updateDocument('fileConflict', value)
    },
    [updateDocument],
  )
  const setOutlineItems = useCallback(
    (value: readonly OutlineItem[]) => {
      updateDocument('outlineItems', value)
    },
    [updateDocument],
  )
  const setCursorLine = useCallback(
    (value: SetStateAction<number | null>, path = activePathRef.current) => {
      updateDocument('cursorLine', value, path)
    },
    [updateDocument],
  )
  const [unsavedChangesReason, setUnsavedChangesReason] = useState<string | null>(null)
  const pendingUnsavedAction = useRef<PendingUnsavedAction | null>(null)
  const [openFiles, setOpenFiles] = useState<FileWorkspaceTab[]>([])
  const [fileHistory, setFileHistory] = useState<FileHistoryEntry[]>([])
  useEffect(() => {
    const opened = new Set(openFiles.map(file => file.relativePath))
    setDocuments(current =>
      Object.keys(current).some(path => !opened.has(path))
        ? Object.fromEntries(Object.entries(current).filter(([path]) => opened.has(path)))
        : current,
    )
  }, [openFiles])
  const [fileHistoryIndex, setFileHistoryIndex] = useState(-1)
  const [recentFiles, setRecentFiles] = useState<string[]>([])
  const [treeScrollLeft, setTreeScrollLeft] = useState(0)
  const [treeScrollTop, setTreeScrollTop] = useState(0)
  const [treeScrollRestoreRevision, setTreeScrollRestoreRevision] = useState(0)
  const [treeScrollSaveTick, setTreeScrollSaveTick] = useState(0)
  const treeScrollRef = useRef({ left: 0, top: 0 })
  const treeScrollSaveTimerRef = useRef<number | null>(null)
  const [workspaceRestored, setWorkspaceRestored] = useState(false)
  const [fileIndexStatus, setFileIndexStatus] = useState<FileIndexStatus>(EMPTY_FILE_INDEX_STATUS)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const directoriesRef = useRef(directories)
  directoriesRef.current = directories
  const openFilesRef = useRef(openFiles)
  openFilesRef.current = openFiles
  const fileHistoryRef = useRef(fileHistory)
  fileHistoryRef.current = fileHistory
  const fileHistoryIndexRef = useRef(fileHistoryIndex)
  fileHistoryIndexRef.current = fileHistoryIndex
  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const hasDirtyDocuments = Object.values(documents).some(isDocumentDirty)
  const fileDirty = isDocumentDirty(currentDocument)

  const handleSyncedDocumentUpdated = useCallback((path: string, file: ProjectFile) => {
    setDocuments(current => {
      const doc = current[path]
      if (doc === undefined) return current
      return {
        ...current,
        [path]: {
          ...doc,
          selectedFile: file,
          fileDraft: file.kind === 'text' ? file.content : null,
          fileConflict: null,
          externalStatus: 'ok',
          externalSyncToken: doc.externalSyncToken + 1,
          autoSavePausedDraft: null,
        },
      }
    })
  }, [])

  const handleSyncedDocumentConflict = useCallback(
    (path: string, conflict: Extract<ProjectFileWriteResult, { status: 'conflict' }>) => {
      setDocuments(current => {
        const doc = current[path]
        if (doc === undefined) return current
        if (doc.fileConflict?.currentRevision === conflict.currentRevision) return current
        return {
          ...current,
          [path]: {
            ...doc,
            fileConflict: conflict,
            externalStatus: 'ok',
          },
        }
      })
    },
    [],
  )

  const handleSyncedDocumentDeleted = useCallback((path: string) => {
    setDocuments(current => {
      const doc = current[path]
      if (doc === undefined || doc.externalStatus === 'deleted') return current
      return {
        ...current,
        [path]: {
          ...doc,
          externalStatus: 'deleted',
        },
      }
    })
  }, [])

  const handleSyncedDirectoriesUpdated = useCallback(
    (updates: Readonly<Record<string, DirectoryListing>>, removed: readonly string[]) => {
      setDirectories(current => {
        const next = { ...current, ...updates }
        for (const dir of removed) delete next[dir]
        return next
      })
      if (removed.length > 0) {
        setExpandedDirectories(current => {
          const next = new Set(current)
          for (const dir of removed) next.delete(dir)
          return next
        })
      }
    },
    [],
  )

  const { syncDocument, syncAllDocuments } = useProjectFileSync({
    projectId,
    projectAccessId,
    hostReady,
    documentsRef,
    directoriesRef,
    expandedDirectoriesRef,
    callProject: callWorkspaceProject,
    onDocumentUpdated: handleSyncedDocumentUpdated,
    onDocumentConflict: handleSyncedDocumentConflict,
    onDocumentDeleted: handleSyncedDocumentDeleted,
    onDirectoriesUpdated: handleSyncedDirectoriesUpdated,
  })

  /** 刷新文件索引和目录；用户配置的项目任务由独立任务服务管理。 */
  const performRefresh = useCallback(
    async (options?: { readonly deferIndex?: boolean }): Promise<DirectoryListing | null> => {
      clearDeferredIndexTimer()
      const currentGeneration = ++generation.current
      const currentIndexGeneration = ++fileIndexRequestGeneration.current
      fileRequestGeneration.current += 1
      contentSearchRequestGeneration.current += 1
      const project = workspaceProjectRef.current
      setSelectedFile(null)
      setFileDraft(null)
      setFileConflict(null)
      setOutlineItems([])
      setCursorLine(null)
      setFileIndexStatus(EMPTY_FILE_INDEX_STATUS)
      setError(null)
      if (project?.cwd === undefined || project.projectAccessId === undefined) {
        setDirectories({})
        setFileIndexStatus(EMPTY_FILE_INDEX_STATUS)
        setLoading(false)
        return null
      }
      setLoading(true)
      const runIndexBuild = () => {
        setFileIndexStatus({ phase: 'building', fileCount: 0 })
        void callWorkspaceProject('buildFileIndex', { force: true })
          .then(value => {
            if (
              fileIndexRequestGeneration.current !== currentIndexGeneration ||
              projectIdRef.current !== projectId
            )
              return
            setFileIndexStatus(parseFileIndexStatus(value))
          })
          .catch((caught: unknown) => {
            if (
              fileIndexRequestGeneration.current !== currentIndexGeneration ||
              projectIdRef.current !== projectId
            )
              return
            setFileIndexStatus({
              phase: 'error',
              fileCount: 0,
              message: message(caught),
            })
          })
      }
      if (options?.deferIndex !== true) runIndexBuild()
      let loadedRoot: DirectoryListing | null = null
      try {
        const directoryValue = await callWorkspaceProject('listDirectory', { relativePath: '' })
        if (generation.current !== currentGeneration) return null
        const root = parseDirectoryListing(directoryValue)
        loadedRoot = root
        setDirectories({ '': root })
        setExpandedDirectories(new Set(['']))
      } catch (caught) {
        if (generation.current === currentGeneration) setError(message(caught))
      } finally {
        if (generation.current === currentGeneration) {
          setLoading(false)
        }
      }
      if (
        options?.deferIndex === true &&
        loadedRoot !== null &&
        generation.current === currentGeneration &&
        projectIdRef.current === projectId
      ) {
        // 首次切入工作区时等目录树与首屏动效安定后再启动 ripgrep 全量索引。
        deferredIndexTimerRef.current = window.setTimeout(() => {
          deferredIndexTimerRef.current = null
          if (
            fileIndexRequestGeneration.current !== currentIndexGeneration ||
            projectIdRef.current !== projectId
          )
            return
          runIndexBuild()
        }, 300)
      }
      return loadedRoot
    },
    [
      callWorkspaceProject,
      clearDeferredIndexTimer,
      projectId,
      setCursorLine,
      setFileConflict,
      setFileDraft,
      setOutlineItems,
      setSelectedFile,
    ],
  )

  const toggleDirectory = useCallback(
    async (relativePath: string) => {
      if (expandedDirectories.has(relativePath)) {
        setExpandedDirectories(current => {
          const next = new Set(current)
          next.delete(relativePath)
          return next
        })
        return
      }
      try {
        let listing = directories[relativePath]
        if (listing === undefined) {
          const loadedListing = parseDirectoryListing(
            await callWorkspaceProject('listDirectory', { relativePath }),
          )
          listing = loadedListing
          setDirectories(current => ({ ...current, [relativePath]: loadedListing }))
        }
        setExpandedDirectories(current => new Set(current).add(relativePath))
        setError(null)
      } catch (caught) {
        setError(message(caught))
      }
    },
    [callWorkspaceProject, directories, expandedDirectories],
  )

  const revealDirectory = useCallback(
    async (relativePath: string) => {
      const ancestors = directoryAncestors(relativePath)
      try {
        const missing = ancestors.filter(path => directoriesRef.current[path] === undefined)
        const loaded = await Promise.all(
          missing.map(
            async path =>
              [
                path,
                parseDirectoryListing(
                  await callWorkspaceProject('listDirectory', { relativePath: path }),
                ),
              ] as const,
          ),
        )
        if (loaded.length > 0) {
          setDirectories(current => ({ ...current, ...Object.fromEntries(loaded) }))
        }
        const available = new Set([
          ...Object.keys(directoriesRef.current),
          ...loaded.map(([path]) => path),
        ])
        setExpandedDirectories(
          current => new Set([...current, ...ancestors.filter(path => available.has(path))]),
        )
        setError(null)
      } catch (caught) {
        setError(message(caught))
      }
    },
    [callWorkspaceProject],
  )

  const readTreeScroll = useCallback(() => treeScrollRef.current, [])

  const updateTreeScroll = useCallback((left: number, top: number) => {
    if (!Number.isFinite(left) || !Number.isFinite(top)) return
    const nextLeft = Math.max(0, Math.round(left))
    const nextTop = Math.max(0, Math.round(top))
    if (treeScrollRef.current.left === nextLeft && treeScrollRef.current.top === nextTop) return
    treeScrollRef.current = { left: nextLeft, top: nextTop }
    // 滚动停顿后再触发工作区状态落盘，避免每次 scroll 事件引发整棵 Provider 子树重渲染。
    if (treeScrollSaveTimerRef.current !== null) {
      window.clearTimeout(treeScrollSaveTimerRef.current)
    }
    treeScrollSaveTimerRef.current = window.setTimeout(() => {
      treeScrollSaveTimerRef.current = null
      setTreeScrollSaveTick(current => current + 1)
    }, 120)
  }, [])

  const pinFile = useCallback((relativePath: string) => {
    const tab = openFilesRef.current.find(candidate => candidate.relativePath === relativePath)
    if (tab === undefined || tab.pinned) return
    if (
      openFilesRef.current.filter(candidate => candidate.pinned).length >=
      DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles
    ) {
      setError(`最多只能固定 ${String(DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles)} 个文件标签`)
      return
    }
    setOpenFiles(current => {
      return current.map(candidate =>
        candidate.relativePath === relativePath ? { ...candidate, pinned: true } : candidate,
      )
    })
  }, [])

  const queueUnsavedAction = useCallback((action: PendingUnsavedAction) => {
    const paths =
      action.paths ??
      Object.keys(documentsRef.current).filter(path => {
        const doc = documentsRef.current[path]!
        return doc.selectedFile.kind === 'text' && doc.fileDraft !== doc.selectedFile.content
      })
    if (paths.length === 0) {
      void action.run()
      return
    }
    if (pendingUnsavedAction.current !== null && action.kind !== 'close') return
    pendingUnsavedAction.current = { ...action, paths }
    setUnsavedChangesReason(action.reason)
  }, [])

  const loadFile = useCallback(
    async (
      relativePath: string,
      line?: number,
      options: OpenFileOptions = {},
    ): Promise<boolean> => {
      const existingTab = openFilesRef.current.find(tab => tab.relativePath === relativePath)
      if (
        options.pin === true &&
        existingTab?.pinned !== true &&
        openFilesRef.current.filter(tab => tab.pinned).length >=
          DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles
      ) {
        if (options.silent !== true) {
          setError(
            `最多只能固定 ${String(DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles)} 个文件标签`,
          )
        }
        return false
      }
      const requestGeneration =
        options.keepActivePath === true
          ? fileRequestGeneration.current
          : ++fileRequestGeneration.current
      const requestProjectId = projectId
      if (options.keepActivePath !== true) setLoading(true)
      if (options.silent !== true) setError(null)
      try {
        const cached = options.reload ? undefined : documentsRef.current[relativePath]
        const file =
          cached?.selectedFile ??
          parseProjectFile(
            await callWorkspaceProject('readFile', { relativePath, trackRecent: true }),
          )
        if (
          (options.keepActivePath !== true &&
            fileRequestGeneration.current !== requestGeneration) ||
          projectIdRef.current !== requestProjectId
        )
          return false
        const target = createNavigationTarget(line)
        const previousPath = activePathRef.current
        const previousLine =
          previousPath === null
            ? undefined
            : (documentsRef.current[previousPath]?.cursorLine ?? undefined)
        if (options.keepActivePath !== true) {
          activePathRef.current = file.relativePath
          setActivePath(file.relativePath)
        }
        setDocuments(current => {
          const previous = current[file.relativePath]
          if (cached !== undefined && previous !== undefined) {
            return target === null
              ? current
              : {
                  ...current,
                  [file.relativePath]: {
                    ...previous,
                    cursorLine: target.line,
                    navigationTarget: target,
                  },
                }
          }
          const created = createFileDocument(file, target)
          return {
            ...current,
            [file.relativePath]:
              previous === undefined
                ? created
                : {
                    ...created,
                    externalSyncToken: previous.externalSyncToken + 1,
                  },
          }
        })
        if (cached !== undefined && !isDocumentDirty(cached) && !cached.fileSaving) {
          void syncDocument(relativePath)
        }
        if (options.preserveTabs !== true) {
          setOpenFiles(current => {
            const existing = current.find(tab => tab.relativePath === relativePath)
            if (existing !== undefined) {
              return options.pin === true && !existing.pinned
                ? current.map(tab =>
                    tab.relativePath === relativePath ? { ...tab, pinned: true } : tab,
                  )
                : current
            }
            if (options.pin === true) return [...current, { relativePath, pinned: true }]
            return [...current.filter(tab => tab.pinned), { relativePath, pinned: false }]
          })
        }
        setRecentFiles(current =>
          [relativePath, ...current.filter(path => path !== relativePath)].slice(0, 100),
        )
        if (options.historyIndex !== undefined) {
          setFileHistoryIndex(options.historyIndex)
        } else if (options.skipHistory !== true) {
          const nextHistory = pushFileHistoryEntry({
            history: fileHistoryRef.current,
            index: fileHistoryIndexRef.current,
            currentLocation:
              previousPath === null
                ? null
                : {
                    relativePath: previousPath,
                    ...(previousLine === undefined ? {} : { line: previousLine }),
                  },
            nextEntry: {
              relativePath,
              ...(target === null ? {} : { line: target.line }),
            },
            maxSize: MAX_FILE_HISTORY,
          })
          setFileHistory(nextHistory.history)
          setFileHistoryIndex(nextHistory.index)
        }
        setError(null)
        if (options.activateView !== false) store.setView('files')
        return true
      } catch (caught) {
        if (
          (options.keepActivePath === true ||
            fileRequestGeneration.current === requestGeneration) &&
          projectIdRef.current === requestProjectId &&
          options.silent !== true
        )
          setError(message(caught))
        return false
      } finally {
        if (
          options.keepActivePath !== true &&
          fileRequestGeneration.current === requestGeneration &&
          projectIdRef.current === requestProjectId
        )
          setLoading(false)
      }
    },
    [callWorkspaceProject, createNavigationTarget, projectId, store, syncDocument],
  )

  const performOpenFile = useCallback(
    async (relativePath: string, line?: number, options: OpenFileOptions = {}) => {
      const preview = openFilesRef.current.find(tab => !tab.pinned)
      const document =
        preview === undefined ? undefined : documentsRef.current[preview.relativePath]
      const replacesPreview =
        options.pin !== true &&
        options.preserveTabs !== true &&
        !openFilesRef.current.some(tab => tab.relativePath === relativePath)
      if (replacesPreview && preview && isDocumentDirty(document)) {
        queueUnsavedAction({
          kind: 'navigation',
          paths: [preview.relativePath],
          reason: `打开 ${relativePath}`,
          run: () => loadFile(relativePath, line, options),
        })
        return false
      }
      return loadFile(relativePath, line, options)
    },
    [loadFile, queueUnsavedAction],
  )

  const ensureFileLoaded = useCallback(
    async (relativePath: string) => {
      if (documentsRef.current[relativePath] !== undefined) return
      await loadFile(relativePath, undefined, {
        preserveTabs: true,
        skipHistory: true,
        silent: true,
        activateView: false,
        keepActivePath: true,
      })
    },
    [loadFile],
  )

  useEffect(() => {
    let active = true
    setWorkspaceRestored(false)
    setQuickOpenOpen(false)
    setProjectSearchOpen(false)
    savingPathsRef.current.clear()
    setDocuments({})
    setOpenFiles([])
    setFileHistory([])
    setFileHistoryIndex(-1)
    setRecentFiles([])
    if (treeScrollSaveTimerRef.current !== null) {
      window.clearTimeout(treeScrollSaveTimerRef.current)
      treeScrollSaveTimerRef.current = null
    }
    treeScrollRef.current = { left: 0, top: 0 }
    setTreeScrollLeft(0)
    setTreeScrollTop(0)
    setTreeScrollRestoreRevision(current => current + 1)
    void (async () => {
      const root = await performRefresh({ deferIndex: true })
      if (!active || projectAccessId === null || root === null) {
        if (active && projectAccessId === null) setWorkspaceRestored(true)
        return
      }
      const consumePendingOpen = async (): Promise<boolean> => {
        const pending = pendingProjectOpenRef.current
        if (!active || pending === null || pending.projectId !== projectId) return false
        pendingProjectOpenRef.current = null
        await performOpenFile(pending.relativePath, pending.line, { activateView: true })
        return true
      }
      if (fileWorkspaceApi === undefined) {
        await consumePendingOpen()
        if (active) setWorkspaceRestored(true)
        return
      }
      const restored = parseFileWorkspaceState(await fileWorkspaceApi.read(projectAccessId))
      if (!active || restored === null || restored.projectId !== projectAccessId) {
        await consumePendingOpen()
        if (active) setWorkspaceRestored(true)
        return
      }
      const candidateFiles = [
        ...restored.pinnedFiles,
        ...(restored.previewFile === undefined ? [] : [restored.previewFile]),
      ]
      const directoryPaths = new Set([
        ...restored.expandedDirectories,
        ...candidateFiles.map(parentDirectory),
      ])
      directoryPaths.delete('')
      const loadedEntries = await Promise.all(
        [...directoryPaths].map(async relativePath => {
          try {
            return [
              relativePath,
              parseDirectoryListing(await callWorkspaceProject('listDirectory', { relativePath })),
            ] as const
          } catch {
            return null
          }
        }),
      )
      if (!active || projectIdRef.current !== projectId) return
      const loadedDirectories: Record<string, DirectoryListing> = { '': root }
      for (const entry of loadedEntries) {
        if (entry !== null) loadedDirectories[entry[0]] = entry[1]
      }
      const validFile = (relativePath: string): boolean =>
        loadedDirectories[parentDirectory(relativePath)]?.entries.some(
          entry => entry.kind === 'file' && entry.relativePath === relativePath,
        ) === true
      const pinnedFiles = restored.pinnedFiles
        .filter(validFile)
        .slice(0, DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles)
      const previewFile =
        restored.previewFile !== undefined &&
        !pinnedFiles.includes(restored.previewFile) &&
        validFile(restored.previewFile)
          ? restored.previewFile
          : undefined
      const tabs: FileWorkspaceTab[] = [
        ...pinnedFiles.map(relativePath => ({ relativePath, pinned: true })),
        ...(previewFile === undefined ? [] : [{ relativePath: previewFile, pinned: false }]),
      ]
      const activeFile =
        restored.activeFile !== undefined &&
        tabs.some(tab => tab.relativePath === restored.activeFile)
          ? restored.activeFile
          : tabs[0]?.relativePath
      setDirectories(loadedDirectories)
      setExpandedDirectories(
        new Set(
          restored.expandedDirectories
            .filter(path => path === '' || loadedDirectories[path] !== undefined)
            .concat(''),
        ),
      )
      setOpenFiles(tabs)
      setRecentFiles(restored.recentFiles.filter(validFile).slice(0, 100))
      treeScrollRef.current = { left: restored.treeScrollLeft, top: restored.treeScrollTop }
      setTreeScrollLeft(restored.treeScrollLeft)
      setTreeScrollTop(restored.treeScrollTop)
      setTreeScrollRestoreRevision(current => current + 1)
      const openedPending = await consumePendingOpen()
      if (!openedPending && activeFile !== undefined) {
        const opened = await performOpenFile(activeFile, restored.activeLine, {
          preserveTabs: true,
          skipHistory: true,
          silent: true,
          activateView: false,
        })
        if (active && opened) {
          setFileHistory([
            {
              relativePath: activeFile,
              ...(restored.activeLine === undefined ? {} : { line: restored.activeLine }),
            },
          ])
          setFileHistoryIndex(0)
        } else if (active) {
          setOpenFiles(current => current.filter(tab => tab.relativePath !== activeFile))
        }
      }
      if (active) setWorkspaceRestored(true)
    })().catch((caught: unknown) => {
      if (!active) return
      setError(`无法恢复文件工作区：${message(caught)}`)
    })
    return () => {
      active = false
      clearDeferredIndexTimer()
      if (treeScrollSaveTimerRef.current !== null) {
        window.clearTimeout(treeScrollSaveTimerRef.current)
        treeScrollSaveTimerRef.current = null
      }
      generation.current += 1
      fileIndexRequestGeneration.current += 1
      fileRequestGeneration.current += 1
      contentSearchRequestGeneration.current += 1
      void callWorkspaceProject('cancelContentSearch').catch(() => undefined)
    }
  }, [
    callWorkspaceProject,
    clearDeferredIndexTimer,
    fileWorkspaceApi,
    performOpenFile,
    performRefresh,
    projectAccessId,
    projectId,
  ])

  useEffect(() => {
    if (!workspaceRestored || projectAccessId === null || fileWorkspaceApi === undefined) return
    const timer = window.setTimeout(() => {
      const previewFile = openFiles.find(tab => !tab.pinned)?.relativePath
      const activeCursorLine =
        selectedFile === null
          ? null
          : (documentsRef.current[selectedFile.relativePath]?.cursorLine ?? null)
      void fileWorkspaceApi
        .save({
          projectId: projectAccessId,
          pinnedFiles: openFiles
            .filter(tab => tab.pinned)
            .map(tab => tab.relativePath)
            .slice(0, DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles),
          ...(previewFile === undefined ? {} : { previewFile }),
          ...(selectedFile === null ? {} : { activeFile: selectedFile.relativePath }),
          ...(activeCursorLine === null ? {} : { activeLine: activeCursorLine }),
          expandedDirectories: [
            '',
            ...[...expandedDirectories]
              .filter(path => path !== '')
              .slice(-(DESKTOP_FILE_WORKSPACE_LIMITS.maxExpandedDirectories - 1)),
          ],
          recentFiles: recentFiles.slice(0, DESKTOP_FILE_WORKSPACE_LIMITS.maxRecentFiles),
          treeScrollLeft: treeScrollRef.current.left,
          treeScrollTop: treeScrollRef.current.top,
        })
        .catch((caught: unknown) => {
          if (projectAccessIdRef.current === projectAccessId) {
            setError(`无法保存文件工作区：${message(caught)}`)
          }
        })
    }, 300)
    return () => {
      window.clearTimeout(timer)
    }
  }, [
    expandedDirectories,
    fileWorkspaceApi,
    openFiles,
    projectAccessId,
    recentFiles,
    selectedFile,
    treeScrollLeft,
    treeScrollSaveTick,
    treeScrollTop,
    workspaceRestored,
  ])

  const updateFileDraft = useCallback((content: string, path = activePathRef.current) => {
    if (path === null) return
    const targetFile = documentsRef.current[path]?.selectedFile
    if (targetFile?.kind !== 'text') return
    setDocuments(current => {
      const doc = current[path]
      if (doc === undefined) return current
      return {
        ...current,
        [path]: {
          ...doc,
          fileDraft: content,
          fileConflict: null,
          autoSavePausedDraft: null,
        },
      }
    })
    setOpenFiles(current => {
      const pinnedCount = current.filter(tab => tab.pinned).length
      if (pinnedCount >= DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles) return current
      return current.map(tab =>
        tab.relativePath === targetFile.relativePath && !tab.pinned
          ? { ...tab, pinned: true }
          : tab,
      )
    })
  }, [])

  const executeSaveFile = useCallback(
    async (
      overwriteRevision: string | undefined,
      requestPath: string,
      options?: { readonly silent?: boolean },
    ): Promise<boolean> => {
      const document = documentsRef.current[requestPath]
      const targetFile = document?.selectedFile
      const draft = document?.fileDraft ?? null
      if (targetFile?.kind !== 'text' || draft === null) return false
      const dirty = draft !== targetFile.content
      if (!dirty && overwriteRevision === undefined) return true
      const requestGeneration = generation.current
      const requestProjectId = projectIdRef.current
      const savedContent = draft
      updateDocument('fileSaving', true, requestPath)
      if (options?.silent !== true) setError(null)
      try {
        const result = parseProjectFileWriteResult(
          await callWorkspaceProject('writeFile', {
            relativePath: requestPath,
            content: savedContent,
            expectedRevision: targetFile.revision,
            ...(overwriteRevision === undefined ? {} : { overwriteRevision }),
          }),
        )
        if (
          generation.current !== requestGeneration ||
          projectIdRef.current !== requestProjectId ||
          documentsRef.current[requestPath] === undefined
        )
          return false
        if (result.status === 'conflict') {
          updateDocument('fileConflict', result, requestPath)
          return false
        }
        setDocuments(current => {
          const existing = current[requestPath]
          if (existing === undefined) return current
          // 保存期间用户继续输入时保留最新草稿，只更新磁盘 revision 供下轮保存续接。
          const nextDraft =
            existing.fileDraft === savedContent ? result.file.content : existing.fileDraft
          return {
            ...current,
            [requestPath]: {
              ...existing,
              selectedFile: result.file,
              fileDraft: nextDraft,
              fileConflict: null,
              externalStatus: 'ok',
              autoSavePausedDraft: null,
            },
          }
        })
        store.touchProjectActivity(requestProjectId)
        return true
      } catch (caught) {
        if (
          generation.current === requestGeneration &&
          projectIdRef.current === requestProjectId &&
          documentsRef.current[requestPath] !== undefined
        ) {
          if (isMissingFileError(caught)) {
            updateDocument('externalStatus', 'deleted', requestPath)
          }
          updateDocument('autoSavePausedDraft', savedContent, requestPath)
          setError(message(caught))
        }
        return false
      } finally {
        if (
          generation.current === requestGeneration &&
          projectIdRef.current === requestProjectId &&
          documentsRef.current[requestPath] !== undefined
        )
          updateDocument('fileSaving', false, requestPath)
      }
    },
    [callWorkspaceProject, store, updateDocument],
  )

  const saveFile = useCallback(
    async (
      overwriteRevision?: string,
      path = activePathRef.current,
      options?: { readonly silent?: boolean },
    ): Promise<boolean> => {
      if (path === null) return false
      const existingFlight = savingPathsRef.current.get(path)
      if (existingFlight !== undefined) {
        const previousOk = await existingFlight
        if (!previousOk && overwriteRevision === undefined) return false
        const latest = documentsRef.current[path]
        if (latest === undefined || (!isDocumentDirty(latest) && overwriteRevision === undefined)) {
          return previousOk
        }
      }
      const task = executeSaveFile(overwriteRevision, path, options).finally(() => {
        if (savingPathsRef.current.get(path) === task) savingPathsRef.current.delete(path)
      })
      savingPathsRef.current.set(path, task)
      return task
    },
    [executeSaveFile],
  )

  useFileAutoSave({
    enabled: autoSaveEnabled,
    hostReady,
    projectId,
    activeView: snapshot.activeView,
    activePath,
    documents,
    documentsRef,
    saveFile,
  })

  const reloadSelectedFile = useCallback(
    async (path = activePathRef.current) => {
      const targetFile = path === null ? undefined : documentsRef.current[path]?.selectedFile
      if (targetFile?.kind !== 'text') return
      const requestProjectId = projectIdRef.current
      const requestPath = targetFile.relativePath
      const ownsDocument = () =>
        projectIdRef.current === requestProjectId &&
        documentsRef.current[requestPath]?.selectedFile === targetFile
      updateDocument('fileSaving', true, requestPath)
      setError(null)
      try {
        const file = parseProjectFile(
          await callWorkspaceProject('readFile', {
            relativePath: requestPath,
            trackRecent: true,
          }),
        )
        if (!ownsDocument()) return
        setDocuments(current => {
          const doc = current[requestPath]
          if (doc === undefined) return current
          return {
            ...current,
            [requestPath]: {
              ...doc,
              selectedFile: file,
              fileDraft: file.kind === 'text' ? file.content : null,
              fileConflict: null,
              externalStatus: 'ok',
              externalSyncToken: doc.externalSyncToken + 1,
              autoSavePausedDraft: null,
            },
          }
        })
      } catch (caught) {
        if (ownsDocument()) {
          if (isMissingFileError(caught)) updateDocument('externalStatus', 'deleted', requestPath)
          setError(message(caught))
        }
      } finally {
        if (ownsDocument()) updateDocument('fileSaving', false, requestPath)
      }
    },
    [callWorkspaceProject, store, updateDocument],
  )

  const discardFileChanges = useCallback((path = activePathRef.current) => {
    if (path === null) return
    setDocuments(current => {
      const doc = current[path]
      if (doc === undefined) return current
      return {
        ...current,
        [path]: {
          ...doc,
          fileDraft: doc.selectedFile.kind === 'text' ? doc.selectedFile.content : null,
          fileConflict: null,
          externalSyncToken: doc.externalSyncToken + 1,
          autoSavePausedDraft: null,
        },
      }
    })
    setError(null)
  }, [])
  const dismissFileConflict = useCallback(
    (path = activePathRef.current) => {
      updateDocument('fileConflict', null, path)
    },
    [updateDocument],
  )
  const updateOutline = useCallback(
    (items: readonly OutlineItem[], path = activePathRef.current) => {
      updateDocument('outlineItems', items, path)
    },
    [updateDocument],
  )
  const updateActiveFileLine = useCallback(
    (line: number, path = activePathRef.current) => {
      if (!Number.isSafeInteger(line) || line <= 0) return
      setCursorLine(line, path)
    },
    [setCursorLine],
  )
  const revealOutlineLine = useCallback(
    (line: number) => {
      const target = createNavigationTarget(line)
      const currentPath = activePathRef.current
      if (target === null || currentPath === null) return
      const previousLine = documentsRef.current[currentPath]?.cursorLine ?? undefined
      const nextHistory = pushFileHistoryEntry({
        history: fileHistoryRef.current,
        index: fileHistoryIndexRef.current,
        currentLocation: {
          relativePath: currentPath,
          ...(previousLine === undefined ? {} : { line: previousLine }),
        },
        nextEntry: { relativePath: currentPath, line: target.line },
        maxSize: MAX_FILE_HISTORY,
      })
      setFileHistory(nextHistory.history)
      setFileHistoryIndex(nextHistory.index)
      updateDocument('cursorLine', target.line)
      updateDocument('navigationTarget', target)
    },
    [createNavigationTarget, updateDocument],
  )

  const resolveUnsavedChanges = useCallback(
    async (choice: 'save' | 'discard' | 'cancel') => {
      const action = pendingUnsavedAction.current
      if (action === null) return
      if (choice === 'cancel') {
        pendingUnsavedAction.current = null
        setUnsavedChangesReason(null)
        await action.cancel?.()
        return
      }
      // 文件保存按顺序执行；若遇冲突或失败立即关闭顶层模态并切换到对应文件，避免冲突条被遮挡。
      /* oxlint-disable no-await-in-loop */
      for (const path of action.paths ?? []) {
        if (choice === 'save') {
          if (!(await saveFile(undefined, path))) {
            pendingUnsavedAction.current = null
            setUnsavedChangesReason(null)
            await action.cancel?.()
            if (documentsRef.current[path] !== undefined) {
              activePathRef.current = path
              setActivePath(path)
              store.setView('files')
            }
            return
          }
        } else discardFileChanges(path)
      }
      /* oxlint-enable no-await-in-loop */
      pendingUnsavedAction.current = null
      setUnsavedChangesReason(null)
      await action.run()
    },
    [discardFileChanges, saveFile, store],
  )

  const performWorkspaceRefresh = useCallback(async () => {
    const rememberedPath = selectedFile?.relativePath
    const activeLine = selectedLine
    const expanded = [...expandedDirectories]
    await performRefresh()
    await Promise.all(expanded.filter(path => path !== '').map(path => revealDirectory(path)))
    if (rememberedPath !== undefined) {
      const opened = await performOpenFile(rememberedPath, activeLine ?? undefined, {
        preserveTabs: true,
        skipHistory: true,
        reload: true,
      })
      if (!opened)
        setOpenFiles(current => current.filter(tab => tab.relativePath !== rememberedPath))
    }
    await syncAllDocuments()
  }, [
    expandedDirectories,
    performOpenFile,
    performRefresh,
    revealDirectory,
    selectedFile?.relativePath,
    selectedLine,
    syncAllDocuments,
  ])

  const refresh = useCallback(async () => {
    if (!hasDirtyDocuments) {
      await performWorkspaceRefresh()
      return
    }
    queueUnsavedAction({
      kind: 'navigation',
      reason: '刷新文件工作台',
      run: performWorkspaceRefresh,
    })
  }, [hasDirtyDocuments, performWorkspaceRefresh, queueUnsavedAction])

  const openFile = useCallback(
    async (relativePath: string, line?: number, options?: { readonly projectId?: string }) => {
      const targetProjectId = options?.projectId
      const currentSnapshot = store.getSnapshot()
      if (
        targetProjectId &&
        currentSnapshot.projects.some(project => project.id === targetProjectId)
      ) {
        if (targetProjectId !== projectIdRef.current) {
          // 跨项目打开文件先登记待办并完成项目切换，等目标项目工作区就绪后再加载文件，避免被世代切换取消。
          const switchAndQueueOpen = () => {
            pendingProjectOpenRef.current = {
              projectId: targetProjectId,
              relativePath,
              ...(line === undefined ? {} : { line }),
            }
            store.selectProject(targetProjectId)
          }
          if (!hasDirtyDocuments) {
            switchAndQueueOpen()
            return
          }
          queueUnsavedAction({
            kind: 'navigation',
            reason: '切换到其他项目并打开文件',
            run: switchAndQueueOpen,
          })
          return
        }
        if (currentSnapshot.selectedProjectId === null) {
          // 全部项目模式下从 ACP 视图直接打开同归属项目文件时，先将筛选固定到目标项目，
          // 避免切换到 files 视图后项目归属回落到原原生会话所在项目。
          store.selectProject(targetProjectId)
        }
      }
      if (selectedFile?.relativePath === relativePath) {
        const target = createNavigationTarget(line)
        if (target !== null) {
          const previousLine = documentsRef.current[relativePath]?.cursorLine ?? undefined
          const nextHistory = pushFileHistoryEntry({
            history: fileHistoryRef.current,
            index: fileHistoryIndexRef.current,
            currentLocation: {
              relativePath,
              ...(previousLine === undefined ? {} : { line: previousLine }),
            },
            nextEntry: { relativePath, line: target.line },
            maxSize: MAX_FILE_HISTORY,
          })
          setFileHistory(nextHistory.history)
          setFileHistoryIndex(nextHistory.index)
          updateDocument('cursorLine', target.line, relativePath)
          updateDocument('navigationTarget', target, relativePath)
        }
        const doc = documentsRef.current[relativePath]
        if (doc !== undefined && !isDocumentDirty(doc) && !doc.fileSaving) {
          void syncDocument(relativePath)
        }
        store.setView('files')
        return
      }
      await performOpenFile(relativePath, line)
    },
    [
      createNavigationTarget,
      hasDirtyDocuments,
      performOpenFile,
      queueUnsavedAction,
      selectedFile?.relativePath,
      store,
      syncDocument,
      updateDocument,
    ],
  )

  const openFileFromConversation = useCallback(
    async (relativePath: string, line: number | undefined): Promise<boolean> => {
      const intent = store.captureIslandCollaborationIntent()
      if (intent === null) return false
      let opened = true
      if (selectedFile?.relativePath === relativePath) {
        const target = createNavigationTarget(line)
        if (target !== null) {
          updateDocument('cursorLine', target.line, relativePath)
          updateDocument('navigationTarget', target, relativePath)
        }
        const doc = documentsRef.current[relativePath]
        if (doc !== undefined && !isDocumentDirty(doc) && !doc.fileSaving) {
          void syncDocument(relativePath)
        }
      } else {
        opened = await performOpenFile(relativePath, line, { activateView: false })
      }
      return opened && store.presentIslandCollaboration(intent, 'files', 'main')
    },
    [
      createNavigationTarget,
      performOpenFile,
      selectedFile?.relativePath,
      store,
      syncDocument,
      updateDocument,
    ],
  )

  const openPinnedFile = useCallback(
    async (relativePath: string) => {
      if (selectedFile?.relativePath === relativePath) {
        pinFile(relativePath)
        store.setView('files')
        return
      }
      await performOpenFile(relativePath, undefined, { pin: true })
    },
    [performOpenFile, pinFile, selectedFile?.relativePath, store],
  )

  const selectFileTab = useCallback(
    (relativePath: string) => {
      if (!openFilesRef.current.some(tab => tab.relativePath === relativePath)) return
      void openFile(relativePath)
    },
    [openFile],
  )

  const performCloseFileTab = useCallback(
    async (relativePath: string) => {
      const current = openFilesRef.current
      const index = current.findIndex(tab => tab.relativePath === relativePath)
      if (index < 0) return
      const remaining = current.filter(tab => tab.relativePath !== relativePath)
      setOpenFiles(remaining)
      setDocuments(docs => {
        const next = { ...docs }
        delete next[relativePath]
        return next
      })
      if (selectedFile?.relativePath !== relativePath) return
      setSelectedFile(null)
      setFileDraft(null)
      setFileConflict(null)
      setOutlineItems([])
      setCursorLine(null)
      const replacement = resolveAdjacentItemAfterClose(current, index)
      if (replacement === undefined) {
        return
      }
      const beforeGeneration = fileRequestGeneration.current
      // 关闭文件后的同域回退不抢占主视图，既避免后台关闭文件打断其他页面，也避免异步读盘覆盖跨类型邻近标签切换。
      const opened = await performOpenFile(replacement.relativePath, undefined, {
        preserveTabs: true,
        skipHistory: true,
        activateView: false,
      })
      if (!opened && fileRequestGeneration.current === beforeGeneration + 1)
        setOpenFiles(currentTabs =>
          currentTabs.filter(tab => tab.relativePath !== replacement.relativePath),
        )
    },
    [
      performOpenFile,
      selectedFile?.relativePath,
      setCursorLine,
      setFileConflict,
      setFileDraft,
      setOutlineItems,
      setSelectedFile,
    ],
  )

  const closeFileTab = useCallback(
    (relativePath: string) => {
      const doc = documentsRef.current[relativePath]
      if (isDocumentDirty(doc)) {
        queueUnsavedAction({
          kind: 'navigation',
          paths: [relativePath],
          reason: `关闭 ${relativePath}`,
          run: () => performCloseFileTab(relativePath),
        })
        return
      }
      void performCloseFileTab(relativePath)
    },
    [performCloseFileTab, queueUnsavedAction],
  )

  const navigateFileHistory = useCallback(
    (direction: -1 | 1) => {
      const currentIndex = fileHistoryIndexRef.current
      const targetIndex = currentIndex + direction
      const target = fileHistoryRef.current[targetIndex]
      if (target === undefined) return
      const currentPath = activePathRef.current
      const currentLine =
        currentPath === null
          ? undefined
          : (documentsRef.current[currentPath]?.cursorLine ?? undefined)
      if (
        currentPath !== null &&
        currentLine !== undefined &&
        fileHistoryRef.current[currentIndex]?.relativePath === currentPath
      ) {
        setFileHistory(current =>
          current.map((entry, idx) =>
            idx === currentIndex ? { relativePath: currentPath, line: currentLine } : entry,
          ),
        )
      }
      if (currentPath === target.relativePath) {
        setFileHistoryIndex(targetIndex)
        const navTarget = createNavigationTarget(target.line)
        if (navTarget !== null) {
          updateDocument('cursorLine', navTarget.line, currentPath)
          updateDocument('navigationTarget', navTarget, currentPath)
        }
        store.setView('files')
        return
      }
      void performOpenFile(target.relativePath, target.line, { historyIndex: targetIndex })
    },
    [createNavigationTarget, performOpenFile, store, updateDocument],
  )

  const openWorkInFilesMode = useCallback(() => {
    if (
      snapshot.selectedProjectId === 'project:work' &&
      snapshot.fileModeWorkExplicit &&
      snapshot.activeView === 'files'
    ) {
      return
    }
    queueUnsavedAction({
      kind: 'navigation',
      reason: '切换到 Work 目录',
      run: () => {
        store.openWorkInFilesMode()
      },
    })
  }, [
    queueUnsavedAction,
    snapshot.activeView,
    snapshot.fileModeWorkExplicit,
    snapshot.selectedProjectId,
    store,
  ])

  const selectProject = useCallback(
    (nextProjectId: string | null) => {
      if (nextProjectId === snapshot.selectedProjectId && snapshot.activeView === 'conversation') {
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '切换项目',
        run: () => {
          store.selectProject(nextProjectId)
        },
      })
    },
    [queueUnsavedAction, snapshot.activeView, snapshot.selectedProjectId, store],
  )

  const selectProjectPath = useCallback(
    (targetProjectId: string, cwd: string) => {
      const currentCwd = workspaceProject?.cwd
      const samePath =
        targetProjectId === projectId &&
        currentCwd !== undefined &&
        normalizeProjectPath(currentCwd) === normalizeProjectPath(cwd)
      if (!hasDirtyDocuments || targetProjectId !== projectId || samePath) {
        store.selectProjectPath(targetProjectId, cwd)
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '切换项目路径',
        run: () => {
          store.selectProjectPath(targetProjectId, cwd)
        },
      })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, store, workspaceProject?.cwd],
  )

  const navigateProjectTab = useCallback(
    (targetProjectId: string, action: () => void) => {
      const run = () => {
        if (snapshot.selectedProjectId !== null && targetProjectId !== projectId) {
          store.selectProject(targetProjectId)
        }
        action()
      }
      if (targetProjectId === projectId || !hasDirtyDocuments) {
        run()
        return
      }
      queueUnsavedAction({ kind: 'navigation', reason: '切换到其他项目的工作标签', run })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, snapshot.selectedProjectId, store],
  )

  const sessionProjectId = useCallback(
    (sessionId: string): string | null => resolveSessionProjectId(snapshot, sessionId),
    [snapshot.projects, snapshot.workProject, snapshot.sessions],
  )

  const selectSession = useCallback(
    (sessionId: string) => {
      const targetProjectId = sessionProjectId(sessionId)
      const action = () => {
        store.selectSession(sessionId)
      }
      if (!hasDirtyDocuments || targetProjectId === projectId) {
        action()
        return
      }
      queueUnsavedAction({ kind: 'navigation', reason: '切换到其他项目的会话', run: action })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, sessionProjectId, store],
  )

  const selectSessionTab = useCallback(
    (sessionId: string) => {
      const action = () => {
        store.selectSessionTab(sessionId)
      }
      if (!hasDirtyDocuments || sessionProjectId(sessionId) === projectId) {
        action()
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '切换到其他项目的会话标签',
        run: action,
      })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, sessionProjectId, store],
  )

  const closeSessionTab = useCallback(
    (sessionId: string) => {
      // 关闭会话标签只在当前项目内回退，不再跨项目跳转，因此不会打断当前项目的未保存文件。
      store.closeSessionTab(sessionId)
    },
    [store],
  )

  const createSession = useCallback(
    (targetProjectId?: string, agentPreset?: string) => {
      if (!hasDirtyDocuments || targetProjectId === undefined || targetProjectId === projectId) {
        void store.createSession(targetProjectId, agentPreset)
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '在其他项目中新建会话',
        run: () => store.createSession(targetProjectId, agentPreset),
      })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, store],
  )

  const switchDraftWorkspace = useCallback(
    (
      targetProjectId: string,
      options?: {
        readonly sessionId?: string | null
        readonly onSwitched?: (targetSessionId: string) => void
      },
    ) => {
      const execute = async () => {
        const switched = await store.switchDraftWorkspace(targetProjectId, options?.sessionId)
        const nextSessionId = store.getSnapshot().selectedSessionId
        if (switched && nextSessionId !== null) options?.onSwitched?.(nextSessionId)
      }
      if (!hasDirtyDocuments || targetProjectId === projectId) {
        void execute()
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '切换当前空会话的工作区',
        run: execute,
      })
    },
    [hasDirtyDocuments, projectId, queueUnsavedAction, store],
  )

  const createWorkspace = useCallback(() => {
    const run = async () => {
      setError(null)
      try {
        await store.createWorkspace()
      } catch (caught) {
        setError(message(caught))
      }
    }
    queueUnsavedAction({
      kind: 'navigation',
      reason: '创建并切换到新项目',
      run,
    })
  }, [queueUnsavedAction, store])

  const openDroppedDirectories = useCallback(
    (droppedDirs: readonly string[]) => {
      const run = async () => {
        setError(null)
        try {
          await store.openDroppedDirectories(droppedDirs)
        } catch (caught) {
          setError(message(caught))
        }
      }
      const sameSinglePath =
        droppedDirs.length === 1 &&
        workspaceProject?.cwd !== undefined &&
        normalizeProjectPath(workspaceProject.cwd) === normalizeProjectPath(droppedDirs[0])
      if (!hasDirtyDocuments || sameSinglePath) {
        void run()
        return
      }
      queueUnsavedAction({
        kind: 'navigation',
        reason: '拖入文件夹并打开项目',
        run,
      })
    },
    [hasDirtyDocuments, queueUnsavedAction, store, workspaceProject?.cwd],
  )

  useEffect(() => {
    const lifecycle = window.dshDesktop?.lifecycle
    if (lifecycle === undefined) return
    void lifecycle.setDocumentEdited(hasDirtyDocuments).catch((caught: unknown) => {
      setError(message(caught))
    })
  }, [hasDirtyDocuments])

  useEffect(() => {
    const lifecycle = window.dshDesktop?.lifecycle
    if (lifecycle === undefined) return
    return lifecycle.onCloseRequested(() => {
      const dirtyPaths = Object.keys(documentsRef.current).filter(path =>
        isDocumentDirty(documentsRef.current[path]),
      )
      if (dirtyPaths.length === 0) {
        void lifecycle.resolveClose('proceed')
        return
      }
      queueUnsavedAction({
        kind: 'close',
        paths: dirtyPaths,
        reason: '关闭 MyDSH',
        run: () => lifecycle.resolveClose('proceed'),
        cancel: () => lifecycle.resolveClose('cancel'),
      })
    })
  }, [queueUnsavedAction])

  const buildFileIndex = useCallback(
    async (force = false) => {
      clearDeferredIndexTimer()
      const requestGeneration = ++fileIndexRequestGeneration.current
      const requestProjectId = projectId
      setFileIndexStatus(current => ({
        phase: 'building',
        fileCount: current.fileCount,
      }))
      try {
        const status = parseFileIndexStatus(await callWorkspaceProject('buildFileIndex', { force }))
        if (
          fileIndexRequestGeneration.current === requestGeneration &&
          projectIdRef.current === requestProjectId
        )
          setFileIndexStatus(status)
      } catch (caught) {
        if (
          fileIndexRequestGeneration.current !== requestGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return
        setFileIndexStatus({
          phase: 'error',
          fileCount: 0,
          message: message(caught),
        })
      }
    },
    [callWorkspaceProject, clearDeferredIndexTimer, projectId],
  )
  buildFileIndexRef.current = buildFileIndex

  const queryFiles = useCallback(
    async (query: string) => {
      const requestProjectId = projectId
      const result = parseFileIndexQueryResult(await callWorkspaceProject('queryFiles', { query }))
      if (projectIdRef.current !== requestProjectId) throw new Error('项目已切换，请重新搜索文件')
      return result
    },
    [callWorkspaceProject, projectId],
  )

  const searchContent = useCallback(
    async (query: string, caseSensitive: boolean) => {
      const requestGeneration = ++contentSearchRequestGeneration.current
      const requestProjectId = projectId
      const result = parseContentSearchResult(
        await callWorkspaceProject('searchContent', {
          query,
          caseSensitive,
        }),
      )
      if (
        contentSearchRequestGeneration.current !== requestGeneration ||
        projectIdRef.current !== requestProjectId
      )
        throw new Error('项目内容搜索已取消')
      return result
    },
    [callWorkspaceProject, projectId],
  )

  const cancelContentSearch = useCallback(() => {
    contentSearchRequestGeneration.current += 1
    void callWorkspaceProject('cancelContentSearch').catch(() => undefined)
  }, [callWorkspaceProject])

  const reloadDirectories = useCallback(
    async (paths: readonly string[]) => {
      const unique = [...new Set(paths)]
      const results = await Promise.all(
        unique.map(async relativePath => {
          try {
            const listing = parseDirectoryListing(
              await callWorkspaceProject('listDirectory', { relativePath }),
            )
            return [relativePath, listing] as const
          } catch {
            return null
          }
        }),
      )
      setDirectories(current => {
        const next = { ...current }
        for (const item of results) {
          if (item !== null) next[item[0]] = item[1]
        }
        return next
      })
    },
    [callWorkspaceProject],
  )

  const createFile = useCallback(
    async (relativePath: string, content = ''): Promise<string> => {
      const raw = await callWorkspaceProject('createFile', { relativePath, content })
      const createdPath =
        typeof raw === 'object' &&
        raw !== null &&
        'relativePath' in raw &&
        typeof (raw as { relativePath?: unknown }).relativePath === 'string'
          ? (raw as { relativePath: string }).relativePath
          : relativePath
      const ancestors = directoryAncestors(parentDirectory(createdPath))
      await reloadDirectories(ancestors)
      setExpandedDirectories(current => new Set([...current, ...ancestors]))
      await performOpenFile(createdPath, undefined, { pin: true, reload: true })
      void buildFileIndexRef.current(true)
      return createdPath
    },
    [callWorkspaceProject, performOpenFile, reloadDirectories],
  )

  const createDirectory = useCallback(
    async (relativePath: string): Promise<string> => {
      const raw = await callWorkspaceProject('createDirectory', { relativePath })
      const createdPath =
        typeof raw === 'object' &&
        raw !== null &&
        'relativePath' in raw &&
        typeof (raw as { relativePath?: unknown }).relativePath === 'string'
          ? (raw as { relativePath: string }).relativePath
          : relativePath
      const ancestors = directoryAncestors(createdPath)
      await reloadDirectories(ancestors)
      setExpandedDirectories(current => new Set([...current, ...ancestors]))
      return createdPath
    },
    [callWorkspaceProject, reloadDirectories],
  )

  const renamePath = useCallback(
    async (relativePath: string, targetRelativePath: string): Promise<string> => {
      const raw = await callWorkspaceProject('renamePath', { relativePath, targetRelativePath })
      const nextPath =
        typeof raw === 'object' &&
        raw !== null &&
        'targetRelativePath' in raw &&
        typeof (raw as { targetRelativePath?: unknown }).targetRelativePath === 'string'
          ? (raw as { targetRelativePath: string }).targetRelativePath
          : targetRelativePath
      setDocuments(current => remapDocumentsOnRename(current, relativePath, nextPath))
      setOpenFiles(current => remapOpenTabsOnRename(current, relativePath, nextPath))
      setRecentFiles(current =>
        current.map(path => remapPathWithPrefix(path, relativePath, nextPath)),
      )
      setFileHistory(current =>
        current.map(entry => ({
          ...entry,
          relativePath: remapPathWithPrefix(entry.relativePath, relativePath, nextPath),
        })),
      )
      if (activePathRef.current !== null) {
        const mappedActive = remapPathWithPrefix(activePathRef.current, relativePath, nextPath)
        activePathRef.current = mappedActive
        setActivePath(mappedActive)
      }
      const nextExpanded = remapExpandedDirectoriesOnRename(
        expandedDirectoriesRef.current,
        relativePath,
        nextPath,
      )
      const refreshDirs = [
        ...directoryAncestors(parentDirectory(relativePath)),
        ...directoryAncestors(parentDirectory(nextPath)),
        ...[...nextExpanded].filter(dir => isSameOrDescendantPath(dir, nextPath)),
      ]
      setDirectories(current => {
        const next: Record<string, DirectoryListing> = {}
        for (const [dir, listing] of Object.entries(current)) {
          if (!isSameOrDescendantPath(dir, relativePath)) next[dir] = listing
        }
        return next
      })
      await reloadDirectories(refreshDirs)
      setExpandedDirectories(
        new Set([...nextExpanded, ...directoryAncestors(parentDirectory(nextPath))]),
      )
      void buildFileIndexRef.current(true)
      return nextPath
    },
    [callWorkspaceProject, reloadDirectories],
  )

  const trashPath = useCallback(
    async (relativePath: string): Promise<void> => {
      await callWorkspaceProject('trashPath', { relativePath })
      const affectedActive =
        activePathRef.current !== null &&
        isSameOrDescendantPath(activePathRef.current, relativePath)
      const remainingTabs = openFilesRef.current.filter(
        tab => !isSameOrDescendantPath(tab.relativePath, relativePath),
      )
      setOpenFiles(remainingTabs)
      setDocuments(current => removeDocumentsUnderPath(current, relativePath))
      setRecentFiles(current => current.filter(path => !isSameOrDescendantPath(path, relativePath)))
      const filteredHistory = fileHistoryRef.current.filter(
        entry => !isSameOrDescendantPath(entry.relativePath, relativePath),
      )
      setFileHistory(filteredHistory)
      setFileHistoryIndex(prev => Math.min(prev, filteredHistory.length - 1))
      setDirectories(current => {
        const next: Record<string, DirectoryListing> = {}
        for (const [dir, listing] of Object.entries(current)) {
          if (!isSameOrDescendantPath(dir, relativePath)) next[dir] = listing
        }
        return next
      })
      setExpandedDirectories(current => {
        const next = new Set<string>()
        for (const dir of current) {
          if (!isSameOrDescendantPath(dir, relativePath)) next.add(dir)
        }
        return next
      })
      await reloadDirectories([parentDirectory(relativePath)])
      if (affectedActive) {
        setSelectedFile(null)
        const replacement = remainingTabs[0]
        if (replacement !== undefined) {
          await performOpenFile(replacement.relativePath, undefined, {
            preserveTabs: true,
            skipHistory: true,
          })
        }
      }
      void buildFileIndexRef.current(true)
    },
    [callWorkspaceProject, performOpenFile, reloadDirectories, setSelectedFile],
  )

  const findSymbolDefinitions = useCallback(
    async (symbol: string, currentRelativePath?: string): Promise<ContentSearchResult> => {
      const requestProjectId = projectId
      const result = parseContentSearchResult(
        await callWorkspaceProject('findSymbolDefinitions', {
          symbol,
          ...(currentRelativePath === undefined ? {} : { currentRelativePath }),
        }),
      )
      if (projectIdRef.current !== requestProjectId) {
        throw new Error('项目已切换，请重新跳转定义')
      }
      return result
    },
    [callWorkspaceProject, projectId],
  )

  const resolveImportTarget = useCallback(
    async (fromRelativePath: string, specifier: string): Promise<string | null> => {
      const candidates = candidateImportPaths(fromRelativePath, specifier)
      if (candidates.length === 0) return null
      const listings = new Map<string, DirectoryListing | null>()
      const loadListing = async (dir: string): Promise<DirectoryListing | null> => {
        if (listings.has(dir)) return listings.get(dir) ?? null
        const cached = directoriesRef.current[dir]
        if (cached !== undefined) {
          listings.set(dir, cached)
          return cached
        }
        try {
          const fetched = parseDirectoryListing(
            await callWorkspaceProject('listDirectory', { relativePath: dir }),
          )
          listings.set(dir, fetched)
          return fetched
        } catch {
          listings.set(dir, null)
          return null
        }
      }
      /* oxlint-disable no-await-in-loop */
      for (const candidate of candidates) {
        const listing = await loadListing(parentDirectory(candidate))
        if (listing === null) continue
        const found = listing.entries.find(
          entry => entry.kind === 'file' && entry.relativePath === candidate,
        )
        if (found !== undefined) return found.relativePath
      }
      /* oxlint-enable no-await-in-loop */
      return null
    },
    [callWorkspaceProject],
  )

  const revealPath = useCallback(
    async (relativePath?: string) => {
      try {
        await callWorkspaceProject(
          'revealInFinder',
          relativePath !== undefined && relativePath !== '' ? { relativePath } : {},
        )
      } catch (caught) {
        setError(message(caught))
      }
    },
    [callWorkspaceProject],
  )

  const closeProjectTabs = useCallback(
    (sessionIds: readonly string[], closeOthers: () => void) => {
      queueUnsavedAction({
        kind: 'navigation',
        reason: '关闭项目的全部标签',
        run: () => {
          fileRequestGeneration.current += 1
          setOpenFiles([])
          setDocuments({})
          setSelectedFile(null)
          closeOthers()
          for (const id of sessionIds.filter(
            candidate => candidate !== store.getSnapshot().selectedSessionId,
          ))
            store.closeSessionTab(id)
          const active = store.getSnapshot().selectedSessionId
          if (active && sessionIds.includes(active)) store.closeSessionTab(active, true)
        },
      })
    },
    [queueUnsavedAction, setSelectedFile, store],
  )

  const value = useMemo<ProjectWorkspaceState>(
    () => ({
      projectCwd,
      revealPath,
      documents,
      closeProjectTabs,
      directories,
      expandedDirectories,
      selectedFile,
      fileDraft,
      fileDirty,
      fileSaving,
      fileConflict,
      externalStatus,
      externalSyncToken,
      navigationTarget,
      autoSaveEnabled,
      markdownDefaultView,
      outlineItems,
      unsavedChangesReason,
      unsavedChangesPaths: pendingUnsavedAction.current?.paths ?? [],
      selectedLine,
      openFiles,
      canNavigateBack: fileHistoryIndex > 0,
      canNavigateForward: fileHistoryIndex >= 0 && fileHistoryIndex < fileHistory.length - 1,
      treeScrollLeft,
      treeScrollTop,
      treeScrollRestoreRevision,
      readTreeScroll,
      fileIndexStatus,
      loading,
      error,
      quickOpenOpen,
      projectSearchOpen,
      openQuickOpen,
      closeQuickOpen,
      openProjectSearch,
      closeProjectSearch,
      clearError,
      refresh,
      toggleDirectory,
      openFile,
      openFileFromConversation,
      openPinnedFile,
      ensureFileLoaded,
      selectFileTab,
      pinFile,
      closeFileTab,
      navigateFileHistory,
      revealDirectory,
      updateTreeScroll,
      updateFileDraft,
      saveFile,
      reloadSelectedFile,
      discardFileChanges,
      dismissFileConflict,
      updateOutline,
      updateActiveFileLine,
      revealOutlineLine,
      resolveUnsavedChanges,
      selectProject,
      openWorkInFilesMode,
      selectProjectPath,
      navigateProjectTab,
      selectSession,
      selectSessionTab,
      closeSessionTab,
      createSession,
      switchDraftWorkspace,
      createWorkspace,
      openDroppedDirectories,
      buildFileIndex,
      queryFiles,
      searchContent,
      cancelContentSearch,
      createFile,
      createDirectory,
      renamePath,
      trashPath,
      findSymbolDefinitions,
      resolveImportTarget,
    }),
    [
      projectCwd,
      revealPath,
      documents,
      closeProjectTabs,
      directories,
      expandedDirectories,
      selectedFile,
      fileDraft,
      fileDirty,
      fileSaving,
      fileConflict,
      externalStatus,
      externalSyncToken,
      navigationTarget,
      autoSaveEnabled,
      markdownDefaultView,
      outlineItems,
      unsavedChangesReason,
      selectedLine,
      openFiles,
      fileHistory,
      fileHistoryIndex,
      treeScrollLeft,
      treeScrollTop,
      treeScrollRestoreRevision,
      readTreeScroll,
      fileIndexStatus,
      loading,
      error,
      quickOpenOpen,
      projectSearchOpen,
      openQuickOpen,
      closeQuickOpen,
      openProjectSearch,
      closeProjectSearch,
      clearError,
      refresh,
      toggleDirectory,
      openFile,
      openFileFromConversation,
      openPinnedFile,
      ensureFileLoaded,
      selectFileTab,
      pinFile,
      closeFileTab,
      navigateFileHistory,
      revealDirectory,
      updateTreeScroll,
      updateFileDraft,
      saveFile,
      reloadSelectedFile,
      discardFileChanges,
      dismissFileConflict,
      updateOutline,
      updateActiveFileLine,
      revealOutlineLine,
      resolveUnsavedChanges,
      selectProject,
      openWorkInFilesMode,
      selectProjectPath,
      navigateProjectTab,
      selectSession,
      selectSessionTab,
      closeSessionTab,
      createSession,
      switchDraftWorkspace,
      createWorkspace,
      openDroppedDirectories,
      buildFileIndex,
      queryFiles,
      searchContent,
      cancelContentSearch,
      createFile,
      createDirectory,
      renamePath,
      trashPath,
      findSymbolDefinitions,
      resolveImportTarget,
    ],
  )
  return (
    <ProjectWorkspaceContext.Provider value={value}>{children}</ProjectWorkspaceContext.Provider>
  )
}

export function useProjectWorkspace(): ProjectWorkspaceState {
  const value = useContext(ProjectWorkspaceContext)
  if (value === null) throw new Error('ProjectWorkspaceProvider 尚未挂载')
  return value
}

/** 可选读取文件工作区上下文；在脱离工作区 Provider 的单元测试中安全返回 null。 */
export function useOptionalProjectWorkspace(): ProjectWorkspaceState | null {
  return useContext(ProjectWorkspaceContext)
}

function FileDocumentLoader({
  path,
  ensureFileLoaded,
}: {
  readonly path: string
  readonly ensureFileLoaded: (relativePath: string) => Promise<void>
}) {
  useEffect(() => {
    void ensureFileLoaded(path)
  }, [ensureFileLoaded, path])
  return (
    <section className="workspace-view viewer-state" role="status" aria-label="文件查看器">
      <span>正在加载 {path}…</span>
    </section>
  )
}

/** 两个文件视图读取各自文档，动作继续由同一个文件工作区拥有。 */
export function FileDocumentScope({ path, children }: { path: string; children: ReactNode }) {
  const workspace = useProjectWorkspace()
  const doc = workspace.documents[path]
  if (!doc) return <FileDocumentLoader path={path} ensureFileLoaded={workspace.ensureFileLoaded} />
  return (
    <ProjectWorkspaceContext.Provider
      value={{
        ...workspace,
        ...doc,
        selectedLine: doc.cursorLine,
        updateFileDraft: content => {
          workspace.updateFileDraft(content, path)
        },
        saveFile: (revision, _path, options) => workspace.saveFile(revision, path, options),
        reloadSelectedFile: () => workspace.reloadSelectedFile(path),
        discardFileChanges: () => {
          workspace.discardFileChanges(path)
        },
        dismissFileConflict: () => {
          workspace.dismissFileConflict(path)
        },
        updateOutline: items => {
          workspace.updateOutline(items, path)
        },
        updateActiveFileLine: line => {
          workspace.updateActiveFileLine(line, path)
        },
        fileDirty: isDocumentDirty(doc),
      }}
    >
      {children}
    </ProjectWorkspaceContext.Provider>
  )
}
