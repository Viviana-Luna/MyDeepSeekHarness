/**
 * 左侧聊天导航弹窗集合：提供项目重命名/移除确认对话框与聊天会话重命名对话框。
 * 运行在 renderer；采用原生 `<dialog>` 并遵守 ESC 与遮罩外点关闭规范。
 */
import { LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ProjectSummary } from '../../../../../domain/project.ts'
import { sessionTitle, type SessionSummary } from '../../../../../domain/session.ts'
import { ElasticPress } from '../../../../../shared/ui/ElasticPress.tsx'

/** 项目操作弹窗类型。 */
export type ProjectDialogAction = 'rename' | 'remove'

function showModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function closeModal(dialog: HTMLDialogElement | null, onClose: () => void): void {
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

/** 项目重命名与移除确认弹窗。 */
export function ProjectActionDialog({
  action,
  project,
  onClose,
  onRename,
  onRemove,
}: {
  readonly action: ProjectDialogAction | null
  readonly project: ProjectSummary | undefined
  readonly onClose: () => void
  readonly onRename: (projectId: string, title: string) => Promise<boolean>
  readonly onRemove: (projectId: string) => Promise<boolean>
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const invocationRef = useRef(0)
  const projectNameRef = useRef(project?.name ?? '')
  projectNameRef.current = project?.name ?? ''
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)

  // 仅在切换弹窗动作或目标项目 ID 时作废在途提交，避免重命名成功回刷 project.name 误把当前提交判为过期。
  useEffect(() => {
    invocationRef.current += 1
    setTitle(projectNameRef.current)
    setSaving(false)
  }, [action, project?.id])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (action !== null && project !== undefined && !dialog.open) showModal(dialog)
    if ((action === null || project === undefined) && dialog.open) closeModal(dialog, onClose)
  }, [action, project, onClose])

  const close = () => {
    invocationRef.current += 1
    closeModal(dialogRef.current, onClose)
  }
  const submit = async () => {
    if (project === undefined || action === null || saving) return
    const token = invocationRef.current
    setSaving(true)
    try {
      const completed =
        action === 'rename' ? await onRename(project.id, title) : await onRemove(project.id)
      if (invocationRef.current !== token) return
      setSaving(false)
      if (completed) close()
    } catch {
      if (invocationRef.current === token) setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="project-action-dialog"
      aria-labelledby="project-action-dialog-title"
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
        )
          close()
      }}
    >
      <div className="project-action-dialog__frame">
        <header>
          <div>
            <h2 id="project-action-dialog-title">
              {action === 'remove' ? '移除项目' : '编辑项目'}
            </h2>
          </div>
          <ElasticPress>
            <button className="icon-button" type="button" aria-label="关闭项目弹窗" onClick={close}>
              <X size={17} aria-hidden="true" />
            </button>
          </ElasticPress>
        </header>
        {action === 'remove' ? (
          <div className="project-action-dialog__content">
            <strong>要从 MyDSH 中移除“{project?.name ?? ''}”吗？</strong>
            <p>只移除 Workspace 注册。源文件夹、Git 仓库和已有会话日志都会保留。</p>
          </div>
        ) : (
          <div className="project-action-dialog__content">
            <label>
              <span>项目名称</span>
              <input
                value={title}
                autoFocus
                onChange={event => {
                  setTitle(event.currentTarget.value)
                }}
              />
            </label>
            <label>
              <span>源文件夹</span>
              <input value={project?.displayPath ?? ''} readOnly />
            </label>
            <p>项目创建后不能直接更换目录；使用其他目录请新建项目。</p>
          </div>
        )}
        <footer>
          <button type="button" disabled={saving} onClick={close}>
            取消
          </button>
          <button
            className={
              action === 'remove'
                ? 'project-action-dialog__danger'
                : 'project-action-dialog__primary'
            }
            type="button"
            disabled={saving || (action === 'rename' && title.trim() === '')}
            onClick={() => {
              void submit()
            }}
          >
            {saving && <LoaderCircle className="spin" size={14} aria-hidden="true" />}
            {action === 'remove' ? '移除项目' : '保存'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}

/** 聊天会话重命名弹窗。 */
export function SessionRenameDialog({
  session,
  onClose,
  onRename,
}: {
  readonly session: SessionSummary | undefined
  readonly onClose: () => void
  readonly onRename: (sessionId: string, title: string) => Promise<boolean>
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const invocationRef = useRef(0)
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)

  const sessionId = session?.sessionId
  const currentTitle = session === undefined ? '' : sessionTitle(session)
  useEffect(() => {
    invocationRef.current += 1
    setTitle(currentTitle)
    setSaving(false)
  }, [sessionId])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (session !== undefined && !dialog.open) showModal(dialog)
    if (session === undefined && dialog.open) closeModal(dialog, onClose)
  }, [session, onClose])

  const close = () => {
    invocationRef.current += 1
    closeModal(dialogRef.current, onClose)
  }
  const submit = async () => {
    if (session === undefined || saving) return
    const token = invocationRef.current
    setSaving(true)
    try {
      const completed = await onRename(session.sessionId, title)
      if (invocationRef.current !== token) return
      setSaving(false)
      if (completed) close()
    } catch {
      if (invocationRef.current === token) setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="project-action-dialog"
      aria-labelledby="session-rename-dialog-title"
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
        )
          close()
      }}
    >
      <div className="project-action-dialog__frame">
        <header>
          <div>
            <h2 id="session-rename-dialog-title">重命名聊天</h2>
          </div>
          <ElasticPress>
            <button
              className="icon-button"
              type="button"
              aria-label="关闭聊天重命名弹窗"
              onClick={close}
            >
              <X size={17} aria-hidden="true" />
            </button>
          </ElasticPress>
        </header>
        <div className="project-action-dialog__content">
          <label>
            <span>聊天名称</span>
            <input
              value={title}
              autoFocus
              onChange={event => {
                setTitle(event.currentTarget.value)
              }}
            />
          </label>
          <p>保存后会固定当前名称，不再随会话内容自动变化。</p>
        </div>
        <footer>
          <button type="button" disabled={saving} onClick={close}>
            取消
          </button>
          <button
            className="project-action-dialog__primary"
            type="button"
            disabled={saving || title.trim() === ''}
            onClick={() => {
              void submit()
            }}
          >
            {saving && <LoaderCircle className="spin" size={14} aria-hidden="true" />}
            保存
          </button>
        </footer>
      </div>
    </dialog>
  )
}
