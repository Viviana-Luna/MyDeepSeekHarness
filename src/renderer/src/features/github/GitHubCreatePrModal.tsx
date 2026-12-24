/**
 * 创建 GitHub Pull Request 弹窗组件：运行在 renderer。
 * 预填当前活动分支与常用基准分支，支持草稿模式并交由后台代理提交，绝不触碰 Token。
 */
import { Modal } from 'antd'
import { useEffect, useState } from 'react'
import type { GitHubCreatePrRequest } from '../../../../shared/github.ts'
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

  useEffect(() => {
    if (!open) return
    setTitle('')
    setHead(currentBranch ?? branches[0] ?? '')
    setBase(branches.includes('main') ? 'main' : (branches[0] ?? 'main'))
    setBody('')
    setDraft(false)
  }, [branches, currentBranch, open])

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
      onCancel={onCancel}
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>PR 标题</span>
          <input
            aria-label="PR 标题"
            className={styles.searchInput}
            style={{ height: 34 }}
            placeholder="简述本次改动"
            value={title}
            autoFocus
            onChange={event => setTitle(event.target.value)}
          />
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <span>源分支 (head)</span>
            <input
              aria-label="源分支"
              className={styles.searchInput}
              style={{ height: 34 }}
              value={head}
              onChange={event => setHead(event.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <span>目标分支 (base)</span>
            <input
              aria-label="目标分支"
              className={styles.searchInput}
              style={{ height: 34 }}
              value={base}
              onChange={event => setBase(event.target.value)}
            />
          </label>
        </div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>变更说明</span>
          <textarea
            aria-label="变更说明"
            className={styles.textarea}
            placeholder="描述改动背景与验证步骤"
            value={body}
            onChange={event => setBody(event.target.value)}
          />
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
          <input
            type="checkbox"
            checked={draft}
            onChange={event => setDraft(event.target.checked)}
          />
          <span>创建为草稿（Draft PR）</span>
        </label>
      </div>
    </Modal>
  )
}
