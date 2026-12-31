/**
 * 未保存更改确认对话框：运行在 renderer。
 * 当切换文件、关闭标签或退出应用遇到未保存文本修改时以原生模态 `<dialog>` 阻断操作，
 * 让用户选择取消、放弃更改或保存并继续；随 `unsavedChangesReason` 清空自动关闭。
 */
import { FileWarning, Save, Trash2, X } from 'lucide-react'
import { useEffect, useRef, type MouseEvent } from 'react'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'

const MAX_DISPLAYED_PATHS = 3

function summarizeUnsavedTargets(
  paths: readonly string[] | undefined,
  fallbackPath: string | undefined,
): string {
  if (paths === undefined || paths.length === 0) return fallbackPath ?? '当前文件'
  const head = paths.slice(0, MAX_DISPLAYED_PATHS).join('、')
  if (paths.length <= MAX_DISPLAYED_PATHS) return head
  return `${head} 等 ${String(paths.length)} 个文件`
}

function isClickOutsideDialogRect(event: MouseEvent<HTMLDialogElement>): boolean {
  if (event.target !== event.currentTarget) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

/** 渲染与文件工作区未保存保护联动的模态确认框，保存中禁用操作按钮防止重入。 */
export function UnsavedChangesDialog() {
  const workspace = useProjectWorkspace()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const reason = workspace.unsavedChangesReason

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (reason !== null && !dialog.open) {
      dialog.showModal()
      const frame = requestAnimationFrame(() => {
        dialog.querySelector<HTMLButtonElement>('.unsaved-dialog__save')?.focus()
      })
      return () => {
        cancelAnimationFrame(frame)
      }
    }
    if (reason === null && dialog.open) {
      dialog.close()
    }
    return undefined
  }, [reason])

  const handleCancel = () => {
    void workspace.resolveUnsavedChanges('cancel')
  }
  const targetSummary = summarizeUnsavedTargets(
    workspace.unsavedChangesPaths,
    workspace.selectedFile?.relativePath,
  )
  const actionLabel = reason ?? '当前操作'

  return (
    <dialog
      ref={dialogRef}
      className="unsaved-dialog"
      aria-labelledby="unsaved-dialog-title"
      aria-describedby="unsaved-dialog-description"
      onCancel={event => {
        event.preventDefault()
        handleCancel()
      }}
      onClick={event => {
        if (isClickOutsideDialogRect(event)) handleCancel()
      }}
    >
      <div className="unsaved-dialog__frame">
        <header>
          <span className="unsaved-dialog__icon" aria-hidden="true">
            <FileWarning size={19} />
          </span>
          <div>
            <h2 id="unsaved-dialog-title">保存对文件的更改？</h2>
            <p id="unsaved-dialog-description">
              {targetSummary} 尚未保存。继续{actionLabel}前，请选择如何处理这些更改。
            </p>
          </div>
          <button
            type="button"
            aria-label="取消离开文件"
            disabled={workspace.fileSaving}
            onClick={handleCancel}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <footer>
          <button type="button" disabled={workspace.fileSaving} onClick={handleCancel}>
            取消
          </button>
          <button
            className="unsaved-dialog__discard"
            type="button"
            disabled={workspace.fileSaving}
            onClick={() => {
              void workspace.resolveUnsavedChanges('discard')
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            放弃更改
          </button>
          <button
            className="unsaved-dialog__save"
            type="button"
            disabled={workspace.fileSaving}
            onClick={() => {
              void workspace.resolveUnsavedChanges('save')
            }}
          >
            <Save size={14} aria-hidden="true" />
            {workspace.fileSaving ? '保存中…' : '保存并继续'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}
