/**
 * 文件查看与编辑视图：运行在 renderer。
 * 统一承载代码编辑器、Markdown 预览/分屏/源码切换与图片查看；路径栏位于底栏左端，
 * 文件历史前后跳转响应鼠标侧键，HTML 文件在底栏提供「浏览器打开」入口。
 */
import {
  ArrowLeft,
  ArrowRight,
  Code2,
  Columns2,
  Eye,
  FileCode2,
  Globe,
  ListTree,
  RotateCcw,
  Save,
} from 'lucide-react'
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { isBrowserPreviewablePath } from '../../../../shared/browser.ts'
import { isMarkdownDocument } from '../../../../shared/file-language.ts'
import {
  formatShortcutDisplay,
  isShortcutRecordingActive,
  matchKeyboardEvent,
  resolveBrowserPlatform,
  resolveShortcut,
} from '../../../../shared/shortcuts.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalDesktopShortcuts } from '../../hooks/useWorkspaceSelector.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type { ProjectFile } from '../project-workspace/project-types.ts'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import { FileBreadcrumb } from './FileBreadcrumb.tsx'
import { FileSymbolDialog } from './FileSymbolDialog.tsx'
import {
  ImageFileCanvas,
  ImageZoomControls,
  useImageZoomController,
  type ImageZoomController,
} from './ImageFileCanvas.tsx'
import { MarkdownFilePreview } from './MarkdownFilePreview.tsx'
import { useFileCodeNavigation } from './useFileCodeNavigation.ts'
import './files.css'

type MarkdownViewMode = 'preview' | 'split' | 'source'

const loadCodeEditor = () => import('./CodeEditor.tsx')
const CodeEditor = lazy(loadCodeEditor)

function preventSideButtonAuxClick(event: MouseEvent<HTMLElement>): void {
  if (event.button === 3 || event.button === 4) event.preventDefault()
}

function FileStatusBanners({ file }: { readonly file: ProjectFile }) {
  const workspace = useProjectWorkspace()
  return (
    <>
      {workspace.externalStatus === 'deleted' && (
        <div className="file-conflict-panel file-deleted-panel">
          <AppAlert tone="warning" title="文件已从磁盘删除">
            {workspace.fileDirty
              ? '原文件已被外部删除；当前未保存草稿仍保留在编辑器中，可先复制内容再关闭标签。'
              : '原文件已被外部删除，当前显示的是删除前的最后内容。'}
          </AppAlert>
          <div className="file-conflict-panel__actions">
            <button
              type="button"
              onClick={() => {
                workspace.closeFileTab(file.relativePath)
              }}
            >
              关闭标签
            </button>
          </div>
        </div>
      )}
      {file.kind === 'text' && workspace.fileConflict !== null && (
        <div className="file-conflict-panel">
          <AppAlert
            tone="warning"
            title="文件已在磁盘上发生变化"
            onClose={workspace.dismissFileConflict}
          >
            为避免覆盖外部修改，当前保存已经停止。可以重新载入磁盘内容，或确认覆盖刚刚检测到的版本。
          </AppAlert>
          <div className="file-conflict-panel__actions">
            <button
              type="button"
              disabled={workspace.fileSaving}
              onClick={() => {
                workspace.dismissFileConflict()
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={workspace.fileSaving}
              onClick={() => {
                void workspace.reloadSelectedFile()
              }}
            >
              重新载入
            </button>
            <button
              className="file-conflict-panel__overwrite"
              type="button"
              disabled={workspace.fileSaving}
              onClick={() => {
                void workspace.saveFile(workspace.fileConflict?.currentRevision)
              }}
            >
              仍然覆盖
            </button>
          </div>
        </div>
      )}
    </>
  )
}

function FileStatusBar({
  file,
  cursor,
  isMarkdown,
  markdownView,
  markdownShortcutHint,
  canPreviewInBrowser,
  navigationNotice,
  imageZoom,
  onChangeMarkdownView,
  onOpenInBrowser,
  onOpenSymbols,
}: {
  readonly file: ProjectFile
  readonly cursor: { readonly line: number; readonly column: number }
  readonly isMarkdown: boolean
  readonly markdownView: MarkdownViewMode
  readonly markdownShortcutHint: string
  readonly canPreviewInBrowser: boolean
  readonly navigationNotice: string | null
  readonly imageZoom: ImageZoomController
  onChangeMarkdownView(mode: MarkdownViewMode): void
  onOpenInBrowser(): void
  onOpenSymbols(): void
}) {
  const workspace = useProjectWorkspace()
  const showEditorCursor = file.kind === 'text' && (!isMarkdown || markdownView !== 'preview')
  const showSaveActions =
    file.kind === 'text' && (!isMarkdown || markdownView !== 'preview' || workspace.fileDirty)

  return (
    <footer className="view-statusbar file-statusbar" aria-label="文件状态与操作">
      <div className="file-history-nav" role="group" aria-label="文件导航历史">
        <button
          type="button"
          className="view-tool-button file-history-nav__button"
          aria-label="后退到上一个位置"
          title="后退（Alt+←）"
          disabled={!workspace.canNavigateBack}
          onClick={() => {
            workspace.navigateFileHistory(-1)
          }}
        >
          <ArrowLeft size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="view-tool-button file-history-nav__button"
          aria-label="前进到下一个位置"
          title="前进（Alt+→）"
          disabled={!workspace.canNavigateForward}
          onClick={() => {
            workspace.navigateFileHistory(1)
          }}
        >
          <ArrowRight size={13} aria-hidden="true" />
        </button>
      </div>
      <FileBreadcrumb path={file.relativePath} />
      {navigationNotice !== null && (
        <span className="file-nav-notice" role="status">
          {navigationNotice}
        </span>
      )}
      <div className="file-statusbar__details">
        {file.kind === 'text' ? (
          <>
            {showEditorCursor && (
              <button
                type="button"
                className="view-tool-button file-symbol-trigger"
                aria-label="跳转到当前文件符号"
                title="跳转到文件内符号（Ctrl/Cmd+Shift+O）"
                onClick={onOpenSymbols}
              >
                <ListTree size={13} aria-hidden="true" />
                <span>符号</span>
              </button>
            )}
            {showEditorCursor && (
              <span>
                行 {cursor.line}，列 {cursor.column}
              </span>
            )}
            <span className="file-statusbar__encoding">UTF-8</span>
            <span>{file.language}</span>
          </>
        ) : (
          <span className="file-statusbar__image-meta">
            {imageZoom.naturalSize !== null
              ? `${String(imageZoom.naturalSize.width)} × ${String(imageZoom.naturalSize.height)} · `
              : ''}
            {file.mediaType} · {file.byteLength.toLocaleString()} bytes
          </span>
        )}
      </div>
      {(isMarkdown || file.kind === 'image' || canPreviewInBrowser || showSaveActions) && (
        <div className="file-statusbar__actions">
          {file.kind === 'image' && <ImageZoomControls controller={imageZoom} />}
          {isMarkdown && (
            <div className="file-markdown-modes" role="group" aria-label="Markdown 视图模式">
              <button
                type="button"
                className="view-tool-button file-markdown-mode-button"
                data-markdown-view="preview"
                aria-label="预览模式"
                aria-pressed={markdownView === 'preview'}
                title={markdownShortcutHint === '' ? '预览' : `预览（${markdownShortcutHint}）`}
                onClick={() => {
                  onChangeMarkdownView('preview')
                }}
              >
                <Eye size={14} aria-hidden="true" />
                <span>预览</span>
              </button>
              <button
                type="button"
                className="view-tool-button file-markdown-mode-button"
                data-markdown-view="split"
                aria-label="分屏模式"
                aria-pressed={markdownView === 'split'}
                title="源码与预览分屏"
                onClick={() => {
                  onChangeMarkdownView('split')
                }}
              >
                <Columns2 size={14} aria-hidden="true" />
                <span>分屏</span>
              </button>
              <button
                type="button"
                className="view-tool-button file-markdown-mode-button"
                data-markdown-view="source"
                aria-label="源码模式"
                aria-pressed={markdownView === 'source'}
                title={markdownShortcutHint === '' ? '源码' : `源码（${markdownShortcutHint}）`}
                onClick={() => {
                  onChangeMarkdownView('source')
                }}
              >
                <Code2 size={14} aria-hidden="true" />
                <span>源码</span>
              </button>
            </div>
          )}
          {canPreviewInBrowser && (
            <button
              type="button"
              className="view-tool-button file-preview-browser-button"
              aria-label="在内置浏览器中打开"
              title="在内置浏览器中打开"
              onClick={onOpenInBrowser}
            >
              <Globe size={14} aria-hidden="true" />
              <span>浏览器打开</span>
            </button>
          )}
          {showSaveActions && (
            <>
              {workspace.fileDirty && <span className="file-dirty-status">未保存</span>}
              <button
                className="view-tool-button"
                type="button"
                aria-label="放弃文件更改"
                title="放弃更改"
                disabled={!workspace.fileDirty || workspace.fileSaving}
                onClick={() => {
                  workspace.discardFileChanges()
                }}
              >
                <RotateCcw size={14} />
              </button>
              <button
                type="button"
                className="view-tool-button file-save-button"
                disabled={!workspace.fileDirty || workspace.fileSaving}
                onClick={() => {
                  void workspace.saveFile()
                }}
              >
                <Save size={14} />
                {workspace.fileSaving ? '保存中' : '保存'}
              </button>
            </>
          )}
        </div>
      )}
    </footer>
  )
}

/** 渲染当前选中文件的主查看区（源码、Markdown 预览/分屏或图片）与底部状态栏。 */
export function FileViewer(_props: Partial<IslandPresentationProps> = {}) {
  const workspace = useProjectWorkspace()
  const store = useWorkspaceStore()
  const shortcuts = useOptionalDesktopShortcuts()
  const tabs = useWorkspaceTabs()
  const platform = resolveBrowserPlatform()
  const toggleMarkdownShortcut = resolveShortcut('toggleMarkdownView', shortcuts, platform)
  const markdownShortcutHint = formatShortcutDisplay(toggleMarkdownShortcut, platform)
  const [cursor, setCursor] = useState({ line: 1, column: 1 })
  const [markdownModes, setMarkdownModes] = useState<Record<string, MarkdownViewMode>>({})
  const lastNavigationTokenRef = useRef<number | null>(null)
  const file = workspace.selectedFile
  const imageZoom = useImageZoomController(
    file?.kind === 'image' ? `${file.relativePath}:${String(file.byteLength)}` : null,
  )
  const project = store.selectedProject()
  const defaultMarkdownView: MarkdownViewMode = workspace.markdownDefaultView ?? 'preview'
  const isMarkdown =
    file !== null && file.kind === 'text' && isMarkdownDocument(file.relativePath, file.language)
  const markdownView: MarkdownViewMode =
    file !== null && isMarkdown
      ? (markdownModes[file.relativePath] ?? defaultMarkdownView)
      : 'source'
  const navigationToken = workspace.navigationTarget?.token ?? null
  const canPreviewInBrowser =
    file !== null &&
    isBrowserPreviewablePath(file.relativePath) &&
    project?.projectAccessId !== undefined &&
    window.dshDesktop?.browser !== undefined &&
    tabs !== null

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadCodeEditor()
    }, 500)
    return () => {
      window.clearTimeout(timer)
    }
  }, [])

  const textContent =
    file !== null && file.kind === 'text' ? (workspace.fileDraft ?? file.content) : ''
  const codeNavigation = useFileCodeNavigation({
    file,
    textContent,
    workspace,
  })

  // 搜索命中、大纲或对话带行号跳转打开 Markdown 时，自动切到源码视图以定位目标行。
  useEffect(() => {
    if (file === null || !isMarkdown || navigationToken === null) return
    if (lastNavigationTokenRef.current === navigationToken) return
    lastNavigationTokenRef.current = navigationToken
    setMarkdownModes(current => {
      const activeMode = current[file.relativePath] ?? defaultMarkdownView
      return activeMode === 'preview' ? { ...current, [file.relativePath]: 'source' } : current
    })
  }, [defaultMarkdownView, file, isMarkdown, navigationToken])

  if (file === null) {
    return (
      <section className="workspace-view viewer-state" aria-label="文件查看器">
        <FileCode2 size={24} />
        <strong>从左侧文件树选择文件</strong>
        <span>UTF-8 文本可在这里编辑并保存；文件与聊天共用顶部标签。</span>
      </section>
    )
  }

  const updateMarkdownView = (mode: MarkdownViewMode) => {
    setMarkdownModes(current => ({ ...current, [file.relativePath]: mode }))
  }

  const handleMouseHistory = (event: MouseEvent<HTMLElement>) => {
    if (event.button === 3) {
      event.preventDefault()
      if (workspace.canNavigateBack) workspace.navigateFileHistory(-1)
    } else if (event.button === 4) {
      event.preventDefault()
      if (workspace.canNavigateForward) workspace.navigateFileHistory(1)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isShortcutRecordingActive()) return
    const modPressed =
      platform === 'macos' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (modPressed && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
      if (file.kind === 'text') {
        event.preventDefault()
        codeNavigation.openOutlineDialog()
      }
      return
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft' && workspace.canNavigateBack) {
        event.preventDefault()
        workspace.navigateFileHistory(-1)
        return
      }
      if (event.key === 'ArrowRight' && workspace.canNavigateForward) {
        event.preventDefault()
        workspace.navigateFileHistory(1)
        return
      }
    }
    if (file.kind === 'image' && imageZoom.handleKeyDown(event)) {
      return
    }
    if (!isMarkdown || !matchKeyboardEvent(event.nativeEvent, toggleMarkdownShortcut, platform)) {
      return
    }
    event.preventDefault()
    updateMarkdownView(markdownView === 'preview' ? 'source' : 'preview')
  }

  const openInBrowser = () => {
    if (project?.projectAccessId === undefined || tabs === null) return
    void tabs
      .openBrowserFile({
        projectId: project.id,
        projectAccessId: project.projectAccessId,
        relativePath: file.relativePath,
      })
      .then(opened => {
        if (opened) store.setView('browser')
      })
  }

  const editorElement =
    file.kind === 'text' ? (
      <Suspense
        fallback={
          <div className="code-editor code-editor--loading" role="status">
            正在加载代码编辑器…
          </div>
        }
      >
        <CodeEditor
          file={file}
          content={textContent}
          selectedLine={null}
          navigationTarget={workspace.navigationTarget ?? null}
          externalSyncToken={workspace.externalSyncToken ?? 0}
          saving={workspace.fileSaving}
          onChange={workspace.updateFileDraft}
          onSave={() => {
            void workspace.saveFile()
          }}
          onOutlineChange={workspace.updateOutline}
          onActiveLineChange={workspace.updateActiveFileLine}
          onCursorChange={setCursor}
          onGoToDefinition={target => {
            void codeNavigation.handleGoToDefinition(target)
          }}
        />
      </Suspense>
    ) : null

  const renderBody = () => {
    if (file.kind === 'image') {
      return <ImageFileCanvas file={file} controller={imageZoom} />
    }
    if (isMarkdown && markdownView === 'preview') {
      return (
        <MarkdownFilePreview
          filePath={file.relativePath}
          content={textContent}
          onOpenFile={workspace.openFile}
        />
      )
    }
    if (isMarkdown && markdownView === 'split') {
      return (
        <div className="markdown-split">
          <div className="markdown-split__pane markdown-split__pane--editor">{editorElement}</div>
          <div className="markdown-split__pane markdown-split__pane--preview">
            <MarkdownFilePreview
              filePath={file.relativePath}
              content={textContent}
              onOpenFile={workspace.openFile}
            />
          </div>
        </div>
      )
    }
    return editorElement
  }

  return (
    <section
      className={`workspace-view ${file.kind === 'image' ? 'image-viewer' : 'code-viewer'}`}
      aria-label="文件查看器"
      data-file-path={file.relativePath}
      data-markdown-view={isMarkdown ? markdownView : undefined}
      onMouseUp={handleMouseHistory}
      onAuxClick={preventSideButtonAuxClick}
      onKeyDown={handleKeyDown}
    >
      <FileStatusBanners file={file} />
      {renderBody()}
      <FileStatusBar
        file={file}
        cursor={cursor}
        isMarkdown={isMarkdown}
        markdownView={markdownView}
        markdownShortcutHint={markdownShortcutHint}
        canPreviewInBrowser={canPreviewInBrowser}
        navigationNotice={codeNavigation.navigationNotice}
        imageZoom={imageZoom}
        onChangeMarkdownView={updateMarkdownView}
        onOpenInBrowser={openInBrowser}
        onOpenSymbols={codeNavigation.openOutlineDialog}
      />
      <FileSymbolDialog
        mode={codeNavigation.symbolDialogMode}
        symbolName={codeNavigation.symbolDialogName}
        activeFilePath={file.relativePath}
        outlineItems={workspace.outlineItems ?? []}
        definitions={codeNavigation.definitionCandidates}
        onSelectOutline={line => {
          workspace.revealOutlineLine(line)
        }}
        onSelectDefinition={match => {
          void workspace.openFile(match.relativePath, match.line)
        }}
        onClose={codeNavigation.closeSymbolDialog}
      />
    </section>
  )
}
