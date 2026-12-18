/**
 * 工作台全局文件夹拖放监听与悬浮引导层：运行在 renderer。
 * 允许用户从系统文件管理器直接将一个或多个文件夹拖入窗口，自动创建项目并立即打开（已存在则直接切换）；
 * 普通文件/图片拖入对话区仍由输入区处理，二者互不冲突，退出时完整移除全部窗口监听。
 */
import { FolderPlus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import {
  containsDraggedFiles,
  hasBlockingModalOpen,
  isEventOverAttachableComposer,
  isPureDirectoryDrop,
} from './folder-drop.ts'
import './projects.css'

/** 挂载在工作台根部的无界面监听组件：拖入文件夹时呈现浮层并自动创建或切换到对应项目。 */
export function ProjectFolderDropZone() {
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const [draggingOverlay, setDraggingOverlay] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const dragDepthRef = useRef(0)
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

    const resetDrag = () => {
      dragDepthRef.current = 0
      setDraggingOverlay(false)
    }

    const handleDroppedDirectories = async (
      files: readonly File[],
      droppedOverComposer: boolean,
    ) => {
      if (inFlightRef.current || files.length === 0) return
      inFlightRef.current = true
      try {
        const result = await store.resolveDroppedDirectories(files)
        if (result === null) return
        if (result.directories.length > 0) {
          workspaceRef.current.openDroppedDirectories(result.directories)
          return
        }
        if (!droppedOverComposer) {
          showNotice('请拖入文件夹以创建或打开项目；如需附加文件请拖入对话输入区')
        }
      } catch (caught) {
        showNotice(caught instanceof Error ? caught.message : '无法解析拖入的文件夹')
      } finally {
        inFlightRef.current = false
      }
    }

    const onDragEnter = (event: DragEvent) => {
      if (!containsDraggedFiles(event) || hasBlockingModalOpen()) return
      dragDepthRef.current += 1
      const overComposer = isEventOverAttachableComposer(event.target)
      if (!overComposer) {
        event.preventDefault()
        setDraggingOverlay(true)
      } else {
        setDraggingOverlay(false)
      }
    }

    const onDragOver = (event: DragEvent) => {
      if (!containsDraggedFiles(event) || hasBlockingModalOpen()) return
      const overComposer = isEventOverAttachableComposer(event.target)
      if (!overComposer) {
        event.preventDefault()
        if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
        setDraggingOverlay(true)
      } else {
        setDraggingOverlay(false)
      }
    }

    const onDragLeave = (event: DragEvent) => {
      if (!containsDraggedFiles(event)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDraggingOverlay(false)
    }

    const onDrop = (event: DragEvent) => {
      if (!containsDraggedFiles(event)) return
      resetDrag()
      if (hasBlockingModalOpen()) return
      const overComposer = isEventOverAttachableComposer(event.target)
      const pureDirectoryDrop = isPureDirectoryDrop(event.dataTransfer)
      if (overComposer && !pureDirectoryDrop) return
      event.preventDefault()
      const files = event.dataTransfer === null ? [] : Array.from(event.dataTransfer.files)
      void handleDroppedDirectories(files, overComposer)
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('blur', resetDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('blur', resetDrag)
    }
  }, [store])

  if (!draggingOverlay && notice === null) return null

  return createPortal(
    <>
      {draggingOverlay && (
        <div className="project-drop-overlay" role="status" aria-live="polite">
          <div className="project-drop-overlay__card">
            <FolderPlus size={24} aria-hidden="true" />
            <strong>松开以创建并打开项目</strong>
            <span>支持单个或多个本地文件夹；若已存在则直接切换</span>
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
