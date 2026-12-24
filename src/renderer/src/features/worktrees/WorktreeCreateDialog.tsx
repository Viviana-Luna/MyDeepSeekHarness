/**
 * 新建 Git Worktree 弹窗组件：运行在 renderer。
 * 支持新建分支或检出已有分支，实时预览默认目录 `~/.mydsh/worktrees/<项目>/<分支>`，
 * 允许自定义本地目录，并支持勾选「创建后立即在此 Worktree 新建会话」。
 */
import { Modal } from 'antd'
import { useEffect, useState } from 'react'
import {
  slugifyWorktreeSegment,
  validateGitBranchName,
  type GitWorktreeCreateMode,
} from '../../../../shared/git-worktree.ts'
import styles from './Worktrees.module.css'

/** 新建 Worktree 弹窗提交的表单结果。 */
export interface WorktreeCreateFormSubmission {
  readonly mode: Exclude<GitWorktreeCreateMode, 'pr-ref'>
  readonly branch: string
  readonly baseRef?: string | undefined
  readonly customPath?: string | undefined
  readonly openSession: boolean
}

/** 新建 Git Worktree 弹窗属性。 */
export interface WorktreeCreateDialogProps {
  readonly open: boolean
  readonly projectName: string
  readonly currentBranch: string | null
  readonly defaultBaseDir: string
  readonly branches: readonly string[]
  readonly busy: boolean
  readonly defaultOpenSession: boolean
  readonly onPickDirectory?: (() => Promise<string | null>) | undefined
  readonly onCancel: () => void
  readonly onSubmit: (submission: WorktreeCreateFormSubmission) => Promise<void>
}

function joinDisplayPath(baseDir: string, segment: string): string {
  if (baseDir === '') return segment
  const separator = baseDir.includes('\\') ? '\\' : '/'
  return baseDir.endsWith(separator) ? `${baseDir}${segment}` : `${baseDir}${separator}${segment}`
}

function WorktreeBranchFields({
  mode,
  branchInput,
  existingBranch,
  baseRef,
  currentBranch,
  branches,
  onBranchInputChange,
  onExistingBranchChange,
  onBaseRefChange,
}: {
  readonly mode: 'new-branch' | 'existing-branch'
  readonly branchInput: string
  readonly existingBranch: string
  readonly baseRef: string
  readonly currentBranch: string | null
  readonly branches: readonly string[]
  readonly onBranchInputChange: (value: string) => void
  readonly onExistingBranchChange: (value: string) => void
  readonly onBaseRefChange: (value: string) => void
}) {
  if (mode === 'existing-branch') {
    return (
      <label className={styles.field}>
        <span className={styles.fieldLabel}>选择已有分支</span>
        <select
          className={styles.select}
          aria-label="选择已有分支"
          value={existingBranch}
          onChange={event => onExistingBranchChange(event.target.value)}
        >
          {branches.length === 0 && <option value="">暂无可用分支</option>}
          {branches.map(branch => (
            <option key={branch} value={branch}>
              {branch}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>新分支名称</span>
        <input
          className={styles.input}
          aria-label="新分支名称"
          placeholder="例如 feat/worktree-ui"
          value={branchInput}
          autoFocus
          onChange={event => onBranchInputChange(event.target.value)}
        />
      </label>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>基准分支</span>
        <select
          className={styles.select}
          aria-label="基准分支"
          value={baseRef}
          onChange={event => onBaseRefChange(event.target.value)}
        >
          {branches.length === 0 && (
            <option value={currentBranch ?? 'HEAD'}>{currentBranch ?? '当前 HEAD'}</option>
          )}
          {branches.map(branch => (
            <option key={branch} value={branch}>
              {branch}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

function WorktreePathField({
  useCustomPath,
  customPath,
  suggestedPath,
  previewSegment,
  onToggleCustom,
  onCustomPathChange,
  onPickDirectory,
}: {
  readonly useCustomPath: boolean
  readonly customPath: string
  readonly suggestedPath: string
  readonly previewSegment: string
  readonly onToggleCustom: (checked: boolean) => void
  readonly onCustomPathChange: (value: string) => void
  readonly onPickDirectory?: (() => Promise<string | null>) | undefined
}) {
  return (
    <div className={styles.field}>
      <label className={styles.checkbox}>
        <input
          type="checkbox"
          checked={useCustomPath}
          onChange={event => onToggleCustom(event.target.checked)}
        />
        <span>自定义 Worktree 存放路径</span>
      </label>
      {useCustomPath ? (
        <div className={styles.pathRow}>
          <input
            className={styles.input}
            aria-label="自定义 Worktree 路径"
            placeholder={suggestedPath}
            value={customPath}
            onChange={event => onCustomPathChange(event.target.value)}
          />
          {onPickDirectory !== undefined && (
            <button
              type="button"
              className={styles.pickButton}
              onClick={() => {
                void onPickDirectory().then(picked => {
                  if (picked !== null) onCustomPathChange(joinDisplayPath(picked, previewSegment))
                })
              }}
            >
              选择目录
            </button>
          )}
        </div>
      ) : (
        <div className={styles.pathPreview} title={suggestedPath}>
          默认路径：{suggestedPath}
        </div>
      )}
    </div>
  )
}

/** 渲染新建 Git Worktree 配置弹窗。 */
export function WorktreeCreateDialog({
  open,
  projectName,
  currentBranch,
  defaultBaseDir,
  branches,
  busy,
  defaultOpenSession,
  onPickDirectory,
  onCancel,
  onSubmit,
}: WorktreeCreateDialogProps) {
  const [mode, setMode] = useState<'new-branch' | 'existing-branch'>('new-branch')
  const [branchInput, setBranchInput] = useState('')
  const [existingBranch, setExistingBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [useCustomPath, setUseCustomPath] = useState(false)
  const [customPath, setCustomPath] = useState('')
  const [openSession, setOpenSession] = useState(defaultOpenSession)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setMode('new-branch')
    setBranchInput('')
    setExistingBranch(branches[0] ?? currentBranch ?? '')
    setBaseRef(currentBranch ?? branches[0] ?? '')
    setUseCustomPath(false)
    setCustomPath('')
    setOpenSession(defaultOpenSession)
    setError(null)
  }, [branches, currentBranch, defaultOpenSession, open])

  const activeBranch = mode === 'new-branch' ? branchInput.trim() : existingBranch.trim()
  const previewSegment = slugifyWorktreeSegment(activeBranch || 'feature-branch', 'worktree')
  const suggestedPath = joinDisplayPath(defaultBaseDir, previewSegment)

  const handleSubmit = async () => {
    setError(null)
    try {
      const validatedBranch = validateGitBranchName(activeBranch)
      const trimmedCustom = useCustomPath ? customPath.trim() : ''
      if (useCustomPath && trimmedCustom === '') {
        setError('请填写或选择自定义 Worktree 目录路径')
        return
      }
      await onSubmit({
        mode,
        branch: validatedBranch,
        ...(mode === 'new-branch' && baseRef.trim() !== '' ? { baseRef: baseRef.trim() } : {}),
        ...(useCustomPath ? { customPath: trimmedCustom } : {}),
        openSession,
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '创建 Worktree 失败')
    }
  }

  return (
    <Modal
      title={`新建 Worktree · ${projectName}`}
      open={open}
      centered
      width="min(520px, calc(100vw - 32px))"
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      cancelText="取消"
      okText={busy ? '正在创建…' : '创建 Worktree'}
      okButtonProps={{ disabled: busy || activeBranch === '' }}
      cancelButtonProps={{ disabled: busy }}
      onCancel={onCancel}
      onOk={() => {
        void handleSubmit()
      }}
    >
      <div className={styles.dialogBody}>
        <div className={styles.modeTabs} role="tablist" aria-label="分支来源">
          {(['new-branch', 'existing-branch'] as const).map(tab => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={mode === tab}
              className={`${styles.modeTab}${mode === tab ? ` ${styles.modeTabActive}` : ''}`}
              onClick={() => {
                setMode(tab)
                setError(null)
              }}
            >
              {tab === 'new-branch' ? '新建分支' : '已有分支'}
            </button>
          ))}
        </div>
        <WorktreeBranchFields
          mode={mode}
          branchInput={branchInput}
          existingBranch={existingBranch}
          baseRef={baseRef}
          currentBranch={currentBranch}
          branches={branches}
          onBranchInputChange={value => {
            setBranchInput(value)
            setError(null)
          }}
          onExistingBranchChange={value => {
            setExistingBranch(value)
            setError(null)
          }}
          onBaseRefChange={setBaseRef}
        />
        <WorktreePathField
          useCustomPath={useCustomPath}
          customPath={customPath}
          suggestedPath={suggestedPath}
          previewSegment={previewSegment}
          onToggleCustom={setUseCustomPath}
          onCustomPathChange={setCustomPath}
          onPickDirectory={onPickDirectory}
        />
        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={openSession}
            onChange={event => setOpenSession(event.target.checked)}
          />
          <span>创建后立即在此 Worktree 新建会话</span>
        </label>
        {error !== null && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}
