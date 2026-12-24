/**
 * 新建 Git Worktree 弹窗组件：运行在 renderer。
 * 支持新建分支或检出已有分支，实时预览默认目录 `~/.mydsh/worktrees/<项目>/<分支>`，
 * 允许自定义本地目录，并支持勾选「创建后立即在此 Worktree 新建会话」。
 */
import { Checkbox, Modal } from 'antd'
import { useEffect, useRef, useState } from 'react'
import {
  slugifyWorktreeSegment,
  validateGitBranchName,
  type GitWorktreeCreateMode,
} from '../../../../shared/git-worktree.ts'
import {
  SettingsButton,
  SettingsInput,
  SettingsSelect,
  SettingsTabs,
} from '../settings/SettingsPrimitives.tsx'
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

const MODE_OPTIONS = [
  { value: 'new-branch', label: '新建分支' },
  { value: 'existing-branch', label: '已有分支' },
] as const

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
  busy,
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
  readonly busy: boolean
  readonly onBranchInputChange: (value: string) => void
  readonly onExistingBranchChange: (value: string) => void
  readonly onBaseRefChange: (value: string) => void
}) {
  if (mode === 'existing-branch') {
    const existingOptions =
      branches.length === 0
        ? [{ value: '', label: '暂无可用分支', disabled: true }]
        : branches.map(branch => ({ value: branch, label: branch }))
    return (
      <div className={styles.field}>
        <span className={styles.fieldLabel}>选择已有分支</span>
        <SettingsSelect
          label="选择已有分支"
          value={existingBranch}
          disabled={busy || branches.length === 0}
          placeholder="暂无可用分支"
          options={existingOptions}
          onChange={onExistingBranchChange}
        />
      </div>
    )
  }

  const baseOptions =
    branches.length === 0
      ? [{ value: currentBranch ?? 'HEAD', label: currentBranch ?? '当前 HEAD' }]
      : branches.map(branch => ({ value: branch, label: branch }))

  return (
    <>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>新分支名称</span>
        <SettingsInput
          aria-label="新分支名称"
          placeholder="例如 feat/worktree-ui"
          value={branchInput}
          autoFocus
          disabled={busy}
          onValueChange={onBranchInputChange}
        />
      </label>
      <div className={styles.field}>
        <span className={styles.fieldLabel}>基准分支</span>
        <SettingsSelect
          label="基准分支"
          value={baseRef}
          disabled={busy}
          options={baseOptions}
          onChange={onBaseRefChange}
        />
      </div>
    </>
  )
}

function WorktreePathField({
  useCustomPath,
  customPath,
  suggestedPath,
  previewSegment,
  busy,
  onToggleCustom,
  onCustomPathChange,
  onPickDirectory,
}: {
  readonly useCustomPath: boolean
  readonly customPath: string
  readonly suggestedPath: string
  readonly previewSegment: string
  readonly busy: boolean
  readonly onToggleCustom: (checked: boolean) => void
  readonly onCustomPathChange: (value: string) => void
  readonly onPickDirectory?: (() => Promise<string | null>) | undefined
}) {
  return (
    <div className={styles.field}>
      <Checkbox
        checked={useCustomPath}
        disabled={busy}
        onChange={event => onToggleCustom(event.target.checked)}
      >
        自定义 Worktree 存放路径
      </Checkbox>
      {useCustomPath ? (
        <div className={styles.pathRow}>
          <SettingsInput
            aria-label="自定义 Worktree 路径"
            placeholder={suggestedPath}
            value={customPath}
            disabled={busy}
            onValueChange={onCustomPathChange}
          />
          {onPickDirectory !== undefined && (
            <SettingsButton
              variant="subtle"
              disabled={busy}
              onClick={() => {
                void onPickDirectory()
                  .then(picked => {
                    if (picked !== null) onCustomPathChange(joinDisplayPath(picked, previewSegment))
                  })
                  .catch(() => {})
              }}
            >
              选择目录
            </SettingsButton>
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
  const wasOpenRef = useRef(false)
  const branchesRef = useRef(branches)
  branchesRef.current = branches
  const currentBranchRef = useRef(currentBranch)
  currentBranchRef.current = currentBranch
  const defaultOpenSessionRef = useRef(defaultOpenSession)
  defaultOpenSessionRef.current = defaultOpenSession

  useEffect(() => {
    const opening = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!opening) return
    const nextBranches = branchesRef.current
    const nextCurrent = currentBranchRef.current
    setMode('new-branch')
    setBranchInput('')
    setExistingBranch(nextBranches[0] ?? nextCurrent ?? '')
    setBaseRef(nextCurrent ?? nextBranches[0] ?? 'HEAD')
    setUseCustomPath(false)
    setCustomPath('')
    setOpenSession(defaultOpenSessionRef.current)
    setError(null)
  }, [open])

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
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onCancel()
      }}
      onOk={() => {
        void handleSubmit()
      }}
    >
      <div className={styles.dialogBody}>
        <SettingsTabs
          aria-label="分支来源"
          options={MODE_OPTIONS}
          value={mode}
          onValueChange={next => {
            setMode(next)
            setError(null)
          }}
        />
        <WorktreeBranchFields
          mode={mode}
          branchInput={branchInput}
          existingBranch={existingBranch}
          baseRef={baseRef}
          currentBranch={currentBranch}
          branches={branches}
          busy={busy}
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
          busy={busy}
          onToggleCustom={setUseCustomPath}
          onCustomPathChange={setCustomPath}
          onPickDirectory={onPickDirectory}
        />
        <Checkbox
          checked={openSession}
          disabled={busy}
          onChange={event => setOpenSession(event.target.checked)}
        >
          创建后立即在此 Worktree 新建会话
        </Checkbox>
        {error !== null && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}
