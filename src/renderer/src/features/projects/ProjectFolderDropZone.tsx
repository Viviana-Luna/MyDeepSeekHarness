/**
 * 工作台项目文件夹拖放监听与局部半透明高亮层：运行在 renderer。
 * 严格按区域（左侧项目栏、无项目空主区、侧栏收起时的顶栏）与内容（仅操作系统文件夹）触发，
 * 普通文件/图片拖入对话区完全留给输入区附件处理，且高亮层仅覆盖目标浮岛，不遮挡整窗。
 */
import { FolderPlus } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import {
  containsDraggedFiles,
  hasBlockingModalOpen,
  hasKnownNonDirectoryFile,
  inspectDroppedEntries,
  isInsideConversationArea,
  isPureDirectoryDrop,
  resolveProjectDropZone,
  type ProjectDropZoneTarget,
} from './folder-drop.ts'
import './projects.css'

interface DropOverlayState {
  readonly kind: ProjectDropZoneTarget['kind']
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
}

function measureZoneOverlay(zone: ProjectDropZoneTarget): DropOverlayState {
  const rect = zone.element.getBoundingClientRect()
  return {
    kind: zone.kind,
    top: Math.round(rect.top),
    left: Math.round(rect.left),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

function sameOverlay(left: DropOverlayState | null, right: DropOverlayState | null): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  return (
    left.kind === right.kind &&
    left.top === right.top &&
    left.left === right.left &&
    left.width === right.width &&
    left.height === right.height
  )
}

function overlayStyle(overlay: DropOverlayState): CSSProperties {
  if (overlay.width <= 0 || overlay.height <= 0) return { inset: 10 }
  return {
    top: `${String(overlay.top)}px`,
    left: `${String(overlay.left)}px`,
    width: `${String(overlay.width)}px`,
    height: `${String(overlay.height)}px`,
  }
}

function resolveOverlayCopy(kind: ProjectDropZoneTarget['kind']): {
  readonly title: string
  readonly subtitle: string | null
} {
  if (kind === 'sidebar') {
    return { title: '松开以添加并打开项目', subtitle: '支持单个或多个文件夹' }
  }
  if (kind === 'topbar') {
    return { title: '松开以添加并打开项目', subtitle: null }
  }
  return {
    title: '松开以创建并打开项目',
    subtitle: '支持单个或多个本地文件夹；若已存在则直接切换',
  }
}

function useProjectFolderDrop(): {
  readonly overlay: DropOverlayState | null
  readonly notice: string | null
} {
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const [overlay, setOverlay] = useState<DropOverlayState | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const activeOverlayRef = useRef<DropOverlayState | null>(null)
  const inFlightRef = useRef(false)
  const noticeTimerRef = useRef<number | null>(null)
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = null
      }
    },
    [],
  )

  useEffect(() => {
    const showNotice = (message: string) => {
      setNotice(message)
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null
        setNotice(null)
      }, 4_500)
    }

    const updateOverlay = (next: DropOverlayState | null) => {
      if (sameOverlay(activeOverlayRef.current, next)) return
      activeOverlayRef.current = next
      setOverlay(next)
    }

    const clearOverlay = () => {
      updateOverlay(null)
    }

    const resolveZoneForTarget = (target: EventTarget | null) => {
      const snapshot = store.getSnapshot()
      return resolveProjectDropZone(target, {
        hasOpenProjectOrSession:
          Boolean(snapshot.selectedProjectId) ||
          Boolean(snapshot.selectedSessionId) ||
          Boolean(snapshot.newSessionProjectId),
        navigationCollapsed: snapshot.navigationCollapsed === true,
      })
    }

    const handleDroppedDirectories = async (files: readonly File[]) => {
      if (inFlightRef.current || files.length === 0) return
      inFlightRef.current = true
      try {
        const result = await store.resolveDroppedDirectories(files)
        if (result === null) return
        if (result.directories.length > 0) {
          workspaceRef.current.openDroppedDirectories(result.directories)
          return
        }
        showNotice('仅支持拖入文件夹以创建或打开项目；如需附加文件请拖入对话输入区')
      } catch (caught) {
        showNotice(caught instanceof Error ? caught.message : '无法解析拖入的文件夹')
      } finally {
        inFlightRef.current = false
      }
    }

    const handleDragMove = (event: DragEvent) => {
      if (!containsDraggedFiles(event) || hasBlockingModalOpen()) {
        clearOverlay()
        return
      }
      if (hasKnownNonDirectoryFile(event.dataTransfer)) {
        clearOverlay()
        return
      }
      const zone = resolveZoneForTarget(event.target)
      if (zone === null) {
        clearOverlay()
        return
      }
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
      updateOverlay(measureZoneOverlay(zone))
    }

    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) clearOverlay()
    }

    const onDrop = (event: DragEvent) => {
      clearOverlay()
      if (!containsDraggedFiles(event) || hasBlockingModalOpen()) return
      if (hasKnownNonDirectoryFile(event.dataTransfer)) return
      const zone = resolveZoneForTarget(event.target)
      if (zone === null) {
        if (isInsideConversationArea(event.target) && isPureDirectoryDrop(event.dataTransfer)) {
          event.preventDefault()
          showNotice('对话区仅支持附加文件或图片；如需创建或打开项目，请将文件夹拖到左侧项目栏')
        }
        return
      }
      event.preventDefault()
      const entries = inspectDroppedEntries(event.dataTransfer)
      if (entries.entryCount > 0 && !entries.hasDirectory) {
        showNotice('仅支持拖入文件夹以创建或打开项目；如需附加文件请拖入对话输入区')
        return
      }
      const files = event.dataTransfer === null ? [] : Array.from(event.dataTransfer.files)
      void handleDroppedDirectories(files)
    }

    window.addEventListener('dragenter', handleDragMove)
    window.addEventListener('dragover', handleDragMove)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', clearOverlay)
    window.addEventListener('blur', clearOverlay)
    return () => {
      window.removeEventListener('dragenter', handleDragMove)
      window.removeEventListener('dragover', handleDragMove)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', clearOverlay)
      window.removeEventListener('blur', clearOverlay)
    }
  }, [store])

  return { overlay, notice }
}

/** 挂载在工作台根部的无界面监听组件：在项目区域拖入文件夹时呈现局部半透明引导并自动打开项目。 */
export function ProjectFolderDropZone() {
  const { overlay, notice } = useProjectFolderDrop()
  if (overlay === null && notice === null) return null
  const copy = overlay === null ? null : resolveOverlayCopy(overlay.kind)

  return createPortal(
    <>
      {overlay !== null && copy !== null && (
        <div
          className="project-drop-overlay"
          data-drop-zone={overlay.kind}
          style={overlayStyle(overlay)}
          role="status"
          aria-live="polite"
        >
          <div className="project-drop-overlay__card">
            <FolderPlus size={overlay.kind === 'topbar' ? 16 : 22} aria-hidden="true" />
            <strong>{copy.title}</strong>
            {copy.subtitle !== null && <span>{copy.subtitle}</span>}
          </div>
        </div>
      )}
      {notice !== null && (
        <div className="project-drop-notice" role="status" aria-live="polite">
          {notice}
        </div>
      )}
    </>,
    document.body,
  )
}
