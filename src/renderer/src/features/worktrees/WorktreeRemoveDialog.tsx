/**
 * 安全移除 Git Worktree 确认弹窗组件：运行在 renderer。
 * 当目标 Worktree 存在未提交改动时展示醒目警示并要求显式勾选强制确认，防止误丢工作区更改。
 */
import { Checkbox, Modal } from 'antd'
import { useEffect, useState } from 'react'
import type { GitWorktreeEntry } from '../../../../shared/git-worktree.ts'
import styles from './Worktrees.module.css'

/** 移除 Worktree 确认弹窗属性。 */
export interface WorktreeRemoveDialogProps {
  readonly target: GitWorktreeEntry | null
  readonly busy: boolean
  readonly dirtyWarning: {
    readonly dirtyCount: number
    readonly message?: string | undefined
  } | null
  readonly error: string | null
  readonly onCancel: () => void
  readonly onConfirm: (force: boolean) => Promise<void>
}

/** 渲染 Worktree 安全移除弹窗（带未提交改动二次保护）。 */
export function WorktreeRemoveDialog({
  target,
  busy,
  dirtyWarning,
  error,
  onCancel,
  onConfirm,
}: WorktreeRemoveDialogProps) {
  const [confirmForce, setConfirmForce] = useState(false)

  useEffect(() => {
    setConfirmForce(false)
  }, [target, dirtyWarning])

  const effectiveDirtyCount = Math.max(target?.dirtyCount ?? 0, dirtyWarning?.dirtyCount ?? 0)
  const requiresForce = effectiveDirtyCount > 0 || dirtyWarning !== null
  let okText = '确认移除'
  if (busy) okText = '正在移除…'
  else if (requiresForce) okText = '强制移除 Worktree'

  return (
    <Modal
      title="移除 Git Worktree？"
      open={target !== null}
      centered
      width="min(460px, calc(100vw - 32px))"
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      cancelText="取消"
      okText={okText}
      okButtonProps={{
        danger: true,
        disabled: busy || (requiresForce && !confirmForce),
      }}
      cancelButtonProps={{ disabled: busy }}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onCancel()
      }}
      onOk={() => {
        void onConfirm(requiresForce)
      }}
    >
      {target !== null && (
        <div className={styles.dialogBody}>
          <p className={styles.dialogLead}>
            即将移除分支 <strong>{target.branch ?? target.head}</strong> 对应的 Worktree 目录：
          </p>
          <div className={styles.pathPreview}>{target.path}</div>
          <p className={styles.dialogHint}>
            仅删除该 Worktree 工作目录，Git
            提交记录和分支不会丢失；关联的历史对话会自动保留在当前主项目下。
          </p>
          {requiresForce && (
            <div className={styles.warningBox} role="alert">
              <div>
                {dirtyWarning?.message ??
                  `检测到该 Worktree 仍有 ${String(effectiveDirtyCount)} 项未提交改动。`}
              </div>
              <Checkbox
                checked={confirmForce}
                disabled={busy}
                onChange={event => setConfirmForce(event.target.checked)}
              >
                我已确认丢弃该 Worktree 中的未提交改动并强制移除
              </Checkbox>
            </div>
          )}
          {error !== null && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Modal>
  )
}
