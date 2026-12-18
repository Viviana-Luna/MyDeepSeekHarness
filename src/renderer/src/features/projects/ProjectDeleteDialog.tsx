/**
 * 删除受管项目确认弹窗：运行在 renderer，供侧栏项目菜单与「项目管理」设置页共用。
 * 删除前强制让用户选择「归入 Work」或「同时删除项目内全部会话」（覆盖活跃与已归档会话），
 * 并明确提示不会删除磁盘上的本地源码目录。
 */
import { Modal } from 'antd'
import { Briefcase, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { DesktopProjectDeleteSessionAction } from '../../../../shared/projects.ts'
import { projectPathsOf, type ProjectSummary } from '../../domain/project.ts'
import { CapabilityNotice } from '../settings/SettingsPrimitives.tsx'
import './projects.css'

/** 项目删除确认对话框：支持将项目内会话迁移至 Work 或一并永久删除。 */
export function ProjectDeleteDialog({
  project,
  activeSessionCount,
  archivedSessionCount,
  onCancel,
  onConfirm,
}: {
  readonly project: ProjectSummary | null
  readonly activeSessionCount: number
  readonly archivedSessionCount: number
  readonly onCancel: () => void
  readonly onConfirm: (
    projectId: string,
    sessionAction: DesktopProjectDeleteSessionAction,
  ) => Promise<void>
}) {
  const [sessionAction, setSessionAction] =
    useState<DesktopProjectDeleteSessionAction>('move-to-work')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setSessionAction('move-to-work')
    setSubmitting(false)
    setError(null)
  }, [project?.id])

  const pathCount = project === null ? 0 : projectPathsOf(project).length
  const totalSessions = activeSessionCount + archivedSessionCount
  const isDeletingSessions = sessionAction === 'delete-sessions'

  const handleConfirm = async () => {
    if (project === null || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onConfirm(project.id, sessionAction)
      onCancel()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除项目失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      title={project === null ? '删除项目' : `删除项目「${project.name}」？`}
      open={project !== null}
      centered
      destroyOnHidden
      width={480}
      okText={isDeletingSessions ? '删除项目并永久删除会话' : '删除项目并迁入 Work'}
      cancelText="取消"
      okButtonProps={{ danger: isDeletingSessions }}
      confirmLoading={submitting}
      mask={{ closable: !submitting }}
      keyboard={!submitting}
      onCancel={() => {
        if (!submitting) onCancel()
      }}
      onOk={() => {
        void handleConfirm()
      }}
    >
      <div className="project-delete-modal">
        <p className="project-delete-modal__summary">
          该项目包含 <strong>{String(pathCount)}</strong> 个本地路径、
          <strong>{String(activeSessionCount)}</strong> 个活跃会话与{' '}
          <strong>{String(archivedSessionCount)}</strong> 个已归档会话。
          删除项目不会影响磁盘上的本地文件夹与 Git 仓库。
        </p>

        <div
          className="project-delete-modal__choices"
          role="radiogroup"
          aria-label="项目内会话处理方式"
        >
          <label
            className="project-delete-choice"
            data-selected={sessionAction === 'move-to-work' || undefined}
          >
            <input
              type="radio"
              name="project-delete-session-action"
              value="move-to-work"
              checked={sessionAction === 'move-to-work'}
              disabled={submitting}
              onChange={() => {
                setSessionAction('move-to-work')
              }}
            />
            <span className="project-delete-choice__icon" aria-hidden="true">
              <Briefcase size={16} />
            </span>
            <span className="project-delete-choice__body">
              <strong>
                归入 Work（推荐）
                {totalSessions > 0 ? ` · 迁移 ${String(totalSessions)} 个会话` : ''}
              </strong>
              <small>
                将该项目下的全部活跃与已归档会话迁移到
                Work（~/.mydsh/work），已归档会话会保留归档状态并归入 Work 分组。
              </small>
            </span>
          </label>

          <label
            className="project-delete-choice project-delete-choice--danger"
            data-selected={sessionAction === 'delete-sessions' || undefined}
          >
            <input
              type="radio"
              name="project-delete-session-action"
              value="delete-sessions"
              checked={sessionAction === 'delete-sessions'}
              disabled={submitting}
              onChange={() => {
                setSessionAction('delete-sessions')
              }}
            />
            <span className="project-delete-choice__icon" aria-hidden="true">
              <Trash2 size={16} />
            </span>
            <span className="project-delete-choice__body">
              <strong>
                同时删除项目内全部会话
                {totalSessions > 0 ? ` · 共 ${String(totalSessions)} 个` : ''}
              </strong>
              <small>
                永久删除该项目下的全部活跃与已归档会话日志，操作不可恢复；仍在运行中的对话任务会先停止。
              </small>
            </span>
          </label>
        </div>

        {error !== null && (
          <CapabilityNotice title="删除项目失败" tone="error">
            {error}
          </CapabilityNotice>
        )}
      </div>
    </Modal>
  )
}
