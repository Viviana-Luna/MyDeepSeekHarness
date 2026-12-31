/**
 * 确认删除单条 ACP 活动或历史会话的原生模态弹窗：运行在 renderer。
 * 从 `ChatLeftAcpItems.tsx` 拆出以保持各模块职责清晰与行数精炼。
 */
import { LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ElasticPress } from '../../../../../shared/ui/ElasticPress.tsx'

/** 待删除的 ACP 会话定位目标（覆盖活动会话与历史记录）。 */
export interface AcpDeleteTarget {
  readonly profileId: string
  readonly sessionId: string | null
  readonly remoteSessionId: string | null
  readonly title: string
}

function showDeleteDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function closeDeleteDialog(dialog: HTMLDialogElement | null, onClose: () => void): void {
  if (dialog?.open !== true) {
    onClose()
    return
  }
  if (typeof dialog.close === 'function') dialog.close()
  else {
    dialog.removeAttribute('open')
    onClose()
  }
}

/** 确认删除单条 ACP 活动或历史会话的原生模态弹窗。 */
export function AcpDeleteSessionDialog(props: {
  readonly target: AcpDeleteTarget | null
  readonly onClose: () => void
  readonly onConfirm: (target: AcpDeleteTarget) => Promise<boolean>
}) {
  const { target, onClose, onConfirm } = props
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    setDeleting(false)
  }, [target])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (target !== null && !dialog.open) showDeleteDialog(dialog)
    if (target === null && dialog.open) closeDeleteDialog(dialog, onClose)
  }, [onClose, target])

  const close = (): void => {
    if (deleting) return
    closeDeleteDialog(dialogRef.current, onClose)
  }

  const submit = async (): Promise<void> => {
    if (target === null || deleting) return
    setDeleting(true)
    const done = await onConfirm(target)
    setDeleting(false)
    if (done) closeDeleteDialog(dialogRef.current, onClose)
  }

  return (
    <dialog
      ref={dialogRef}
      className="project-action-dialog"
      aria-labelledby="acp-delete-session-dialog-title"
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onClose={onClose}
      onClick={event => {
        if (event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        ) {
          close()
        }
      }}
    >
      <div className="project-action-dialog__frame">
        <header>
          <div>
            <h2 id="acp-delete-session-dialog-title">删除 ACP 会话</h2>
          </div>
          <ElasticPress>
            <button
              className="icon-button"
              type="button"
              aria-label="关闭删除确认弹窗"
              disabled={deleting}
              onClick={close}
            >
              <X size={17} aria-hidden="true" />
            </button>
          </ElasticPress>
        </header>
        <div className="project-action-dialog__content">
          <strong>要删除“{target?.title ?? ''}”吗？</strong>
          <p>会从会话列表中移除，并清理对应的会话历史记录。</p>
        </div>
        <footer>
          <button type="button" disabled={deleting} onClick={close}>
            取消
          </button>
          <button
            className="project-action-dialog__danger"
            type="button"
            disabled={deleting}
            onClick={() => {
              void submit()
            }}
          >
            {deleting && <LoaderCircle className="spin" size={14} aria-hidden="true" />}
            删除会话
          </button>
        </footer>
      </div>
    </dialog>
  )
}
