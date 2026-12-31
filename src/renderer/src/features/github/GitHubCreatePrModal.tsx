/**
 * 创建 GitHub Pull Request 弹窗组件：运行在 renderer。
 * 预填当前活动分支与常用基准分支，支持草稿模式并交由后台代理提交，绝不触碰 Token。
 */
import { Checkbox, Modal } from 'antd'
import { useEffect, useRef, useState } from 'react'
import type { GitHubCreatePrRequest } from '../../../../shared/github.ts'
import { SettingsInput, SettingsTextarea } from '../settings/SettingsPrimitives.tsx'
import styles from './GitHub.module.css'

/** 创建 PR 弹窗属性。 */
export interface GitHubCreatePrModalProps {
  readonly open: boolean
  readonly currentBranch: string | null
  readonly branches: readonly string[]
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onSubmit: (request: Omit<GitHubCreatePrRequest, 'projectId'>) => Promise<boolean>
}

/** 渲染创建 Pull Request 弹窗表单。 */
export function GitHubCreatePrModal({
  open,
  currentBranch,
  branches,
  busy,
  onCancel,
  onSubmit,
}: GitHubCreatePrModalProps) {
  const [title, setTitle] = useState('')
  const [head, setHead] = useState('')
  const [base, setBase] = useState('main')
  const [body, setBody] = useState('')
  const [draft, setDraft] = useState(false)
  const wasOpenRef = useRef(false)
  const branchesRef = useRef(branches)
  branchesRef.current = branches
  const currentBranchRef = useRef(currentBranch)
  currentBranchRef.current = currentBranch

  useEffect(() => {
    const opening = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!opening) return
    const nextBranches = branchesRef.current
    const nextCurrent = currentBranchRef.current
    setTitle('')
    setHead(nextCurrent ?? nextBranches[0] ?? '')
    setBase(nextBranches.includes('main') ? 'main' : (nextBranches[0] ?? 'main'))
    setBody('')
    setDraft(false)
  }, [open])

  const canSubmit = !busy && title.trim() !== '' && head.trim() !== '' && base.trim() !== ''

  return (
    <Modal
      title="创建 Pull Request"
      open={open}
      centered
      width="min(540px, calc(100vw - 32px))"
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      cancelText="取消"
      okText={busy ? '正在创建…' : '创建 PR'}
      okButtonProps={{ disabled: !canSubmit }}
      cancelButtonProps={{ disabled: busy }}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onCancel()
      }}
      onOk={() => {
        void onSubmit({
          title: title.trim(),
          head: head.trim(),
          base: base.trim(),
          body: body.trim(),
          draft,
        })
      }}
    >
      <div className={styles.modalForm}>
        <label className={styles.modalField}>
          <span>PR 标题</span>
          <SettingsInput
            aria-label="PR 标题"
            placeholder="简述本次改动"
            value={title}
            autoFocus
            disabled={busy}
            onValueChange={setTitle}
          />
        </label>
        <div className={styles.modalGrid}>
          <label className={styles.modalField}>
            <span>源分支 (head)</span>
            <SettingsInput
              aria-label="源分支"
              value={head}
              disabled={busy}
              onValueChange={setHead}
            />
          </label>
          <label className={styles.modalField}>
            <span>目标分支 (base)</span>
            <SettingsInput
              aria-label="目标分支"
              value={base}
              disabled={busy}
              onValueChange={setBase}
            />
          </label>
        </div>
        <label className={styles.modalField}>
          <span>变更说明</span>
          <SettingsTextarea
            aria-label="变更说明"
            placeholder="描述改动背景与验证步骤"
            value={body}
            disabled={busy}
            onValueChange={setBody}
          />
        </label>
        <Checkbox
          checked={draft}
          disabled={busy}
          onChange={event => setDraft(event.target.checked)}
        >
          创建为草稿（Draft PR）
        </Checkbox>
      </div>
    </Modal>
  )
}
