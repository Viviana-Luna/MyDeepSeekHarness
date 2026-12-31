/**
 * 源代码管理左侧变更面板与提交表单：运行在 renderer。
 * 展示工作区与暂存区文件分组、单文件/批量暂存与取消暂存、本地手动提交表单以及原位 AI 提交入口；
 * 仅持有组件局部折叠、草稿与确认弹窗状态，不持有外部资源。
 */
import { Modal, Tooltip } from 'antd'
import { Check, ChevronRight, Minus, Plus, Sparkles } from 'lucide-react'
import { useId, useState, type FormEvent, type KeyboardEvent } from 'react'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { ProjectPathSwitcher } from '../../shared/ui/ProjectPathSwitcher.tsx'
import { GitAiPrepare } from './GitAiPrepare.tsx'
import { GitAiReview } from './GitAiReview.tsx'
import { useSourceControl } from './SourceControlProvider.tsx'
import { SourceControlSections } from './SourceControlSections.tsx'
import type { ChangedFile, GitSummary } from './source-control-types.ts'
import './source-control.css'
import './git-ai.css'

type ChangeMode = 'working' | 'staged'

interface FileModeCounts {
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

function splitFilePath(relativePath: string): { name: string; directory: string } {
  const segments = relativePath.split('/')
  return {
    name: segments.at(-1) ?? relativePath,
    directory: segments.slice(0, -1).join('/'),
  }
}

function describeFilePath(file: ChangedFile): string {
  if (file.originalPath === undefined) return file.relativePath
  return `${file.originalPath} → ${file.relativePath}`
}

function resolveMutationPaths(file: ChangedFile): string[] {
  if (file.originalPath === undefined) return [file.relativePath]
  return [file.originalPath, file.relativePath]
}

function resolveModeCounts(file: ChangedFile, mode: ChangeMode): FileModeCounts {
  if (mode === 'staged') {
    return {
      additions: file.stagedAdditions,
      deletions: file.stagedDeletions,
      binary: file.stagedBinary,
    }
  }
  return {
    additions: file.workingAdditions,
    deletions: file.workingDeletions,
    binary: file.workingBinary,
  }
}

function resolveStatusLabel(file: ChangedFile, mode: ChangeMode): string {
  if (file.conflict) return '冲突'
  const raw = mode === 'staged' ? file.indexStatus : file.workingTreeStatus
  if (raw === '?') return 'U'
  if (raw === '.') return 'M'
  return raw
}

function resolveStatusToneClass(file: ChangedFile, mode: ChangeMode): string {
  if (file.conflict) return 'change-file-status status-conflict'
  const raw = mode === 'staged' ? file.indexStatus : file.workingTreeStatus
  if (raw === 'A' || raw === '?' || file.indexStatus === '?') {
    return 'change-file-status status-added'
  }
  if (raw === 'D') return 'change-file-status status-deleted'
  return 'change-file-status status-modified'
}

function resolveRowActionLabel(file: ChangedFile, mode: ChangeMode): string {
  if (mode === 'staged') return '取消暂存'
  if (file.conflict) return '标记为已解决并暂存'
  return '暂存'
}

function DiffCountSummary({
  file,
  counts,
}: {
  readonly file: ChangedFile
  readonly counts: FileModeCounts
}) {
  if (file.indexStatus === '?') return <>新文件</>
  if (counts.binary) return <>二进制</>
  return (
    <>
      <b data-zero={counts.additions === 0 || undefined}>+{counts.additions}</b>
      <em data-zero={counts.deletions === 0 || undefined}>−{counts.deletions}</em>
    </>
  )
}

function ChangeRow({
  file,
  mode,
  busy,
  selected,
  onOpen,
  onMutate,
}: {
  readonly file: ChangedFile
  readonly mode: ChangeMode
  readonly busy: boolean
  readonly selected: boolean
  readonly onOpen: () => void
  readonly onMutate: () => void
}) {
  const { name, directory } = splitFilePath(file.relativePath)
  const pathDescription = describeFilePath(file)
  const status = resolveStatusLabel(file, mode)
  const counts = resolveModeCounts(file, mode)
  const actionLabel = resolveRowActionLabel(file, mode)
  const rowClass = selected ? 'change-row is-selected' : 'change-row'
  const countClass = counts.binary ? 'diff-count diff-count--binary' : 'diff-count'
  const modeLabel = mode === 'staged' ? '暂存区' : '工作区'

  return (
    <div
      className={rowClass}
      title={pathDescription}
      data-category={file.indexStatus === '?' ? 'untracked' : mode}
    >
      <button
        aria-label={`查看 ${pathDescription} 的${modeLabel} Git Diff`}
        aria-current={selected ? 'true' : undefined}
        className="change-file-open"
        type="button"
        onClick={onOpen}
      >
        <span className="change-file-copy">
          <strong>{name}</strong>
          {directory !== '' && <small>{directory}</small>}
        </span>
        <span
          className={resolveStatusToneClass(file, mode)}
          data-status={file.conflict ? 'conflict' : status}
        >
          {status}
        </span>
        <span className={countClass}>
          <DiffCountSummary file={file} counts={counts} />
        </span>
      </button>
      <IconButton
        className="change-row-action"
        label={`${actionLabel} ${pathDescription}`}
        disabled={busy}
        onClick={onMutate}
      >
        {mode === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
      </IconButton>
    </div>
  )
}

function CommitForm({
  commitMessage,
  stagedCount,
  hasChanges,
  busy,
  committing,
  onMessageChange,
  onSubmit,
  onEnterAi,
}: {
  readonly commitMessage: string
  readonly stagedCount: number
  readonly hasChanges: boolean
  readonly busy: boolean
  readonly committing: boolean
  readonly onMessageChange: (value: string) => void
  readonly onSubmit: () => void
  readonly onEnterAi: () => void
}) {
  const isMacPlatform = /Mac/u.test(navigator.platform)
  const shortcutHint = isMacPlatform ? '⌘ Enter' : 'Ctrl+Enter'
  const countSuffix = stagedCount > 0 ? ` (${String(stagedCount)})` : ''
  const submitLabel = committing ? '正在提交…' : `提交暂存的更改${countSuffix}`

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit()
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey)) return
    event.preventDefault()
    onSubmit()
  }

  return (
    <form className="scm-commit-form" onSubmit={handleFormSubmit}>
      <textarea
        id="scm-commit-message"
        aria-label="提交消息"
        maxLength={16_000}
        placeholder={`输入提交消息，${shortcutHint} 提交`}
        rows={1}
        value={commitMessage}
        onChange={event => onMessageChange(event.target.value)}
        onKeyDown={handleTextareaKeyDown}
      />
      <div className="scm-commit-actions">
        <button
          className="scm-commit-button"
          disabled={busy || stagedCount === 0 || commitMessage.trim() === ''}
          title={submitLabel}
          type="submit"
        >
          <Check size={14} aria-hidden="true" />
          <span>{submitLabel}</span>
        </button>
        <button
          className="scm-ai-entry"
          type="button"
          disabled={busy || !hasChanges}
          onClick={onEnterAi}
        >
          <Sparkles size={12} aria-hidden="true" />
          AI 提交
        </button>
      </div>
    </form>
  )
}

interface ChangeGroupProps {
  readonly listId: string
  readonly title: string
  readonly mode: ChangeMode
  readonly files: readonly ChangedFile[]
  readonly expanded: boolean
  readonly busy: boolean
  readonly selectedPath: string | null
  readonly bulkTooltip: string
  readonly bulkLabel: string
  readonly bulkDisabled: boolean
  readonly emptyMessage?: string
  readonly onToggle: () => void
  readonly onBulkAction: () => void
  readonly onOpenFile: (relativePath: string) => void
  readonly onMutateFile: (file: ChangedFile) => void
}

function ChangeGroupSection({
  listId,
  title,
  mode,
  files,
  expanded,
  busy,
  selectedPath,
  bulkTooltip,
  bulkLabel,
  bulkDisabled,
  emptyMessage,
  onToggle,
  onBulkAction,
  onOpenFile,
  onMutateFile,
}: ChangeGroupProps) {
  return (
    <>
      <div className="scm-resource-heading">
        <button
          className="scm-resource-toggle"
          type="button"
          aria-label={title}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={onToggle}
        >
          <ChevronRight size={13} aria-hidden="true" />
          <span>
            {title} <b>{files.length}</b>
          </span>
        </button>
        <Tooltip title={bulkTooltip} trigger={['hover', 'focus']}>
          <IconButton label={bulkLabel} title="" disabled={bulkDisabled} onClick={onBulkAction}>
            {mode === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
          </IconButton>
        </Tooltip>
      </div>
      <div className="change-list" id={listId} hidden={!expanded}>
        {files.map(file => (
          <ChangeRow
            key={`${mode}-${file.relativePath}`}
            file={file}
            mode={mode}
            busy={busy}
            selected={selectedPath === file.relativePath}
            onOpen={() => onOpenFile(file.relativePath)}
            onMutate={() => onMutateFile(file)}
          />
        ))}
        {files.length === 0 && emptyMessage !== undefined && (
          <p className="navigation-empty">{emptyMessage}</p>
        )}
      </div>
    </>
  )
}

function UnstageConfirmModal({
  open,
  stagedCount,
  hasConflicts,
  confirmDisabled,
  onCancel,
  onConfirm,
}: {
  readonly open: boolean
  readonly stagedCount: number
  readonly hasConflicts: boolean
  readonly confirmDisabled: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  return (
    <Modal
      title="取消全部暂存？"
      open={open}
      centered
      width="min(440px, calc(100vw - 32px))"
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      cancelText="返回"
      okText="确认取消暂存"
      cancelButtonProps={{ 'aria-label': '返回', autoFocus: true }}
      okButtonProps={{ 'aria-label': '确认取消暂存', disabled: confirmDisabled }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <p>
        将取消暂存区中的 {stagedCount} 项更改。工作区文件不会被删除或改写。
        部分暂存的文件需要重新选择要暂存的内容。
      </p>
      {hasConflicts && <p>未解决的冲突会保留。</p>}
    </Modal>
  )
}

interface ChangesCardProps {
  readonly groupId: string
  readonly summary: GitSummary
  readonly stagedFiles: readonly ChangedFile[]
  readonly workingFiles: readonly ChangedFile[]
  readonly stagedExpanded: boolean
  readonly workingExpanded: boolean
  readonly busy: boolean
  readonly loading: boolean
  readonly statusRevision: string | undefined
  readonly selectedStagedPath: string | null
  readonly selectedWorkingPath: string | null
  readonly onToggleStaged: () => void
  readonly onToggleWorking: () => void
  readonly onRequestUnstageAll: () => void
  readonly onStageAll: () => void
  readonly onOpenDiff: (path: string, mode: ChangeMode) => void
  readonly onStageFile: (file: ChangedFile) => void
  readonly onUnstageFile: (file: ChangedFile) => void
}

function ChangesCard(props: ChangesCardProps) {
  const { summary, stagedFiles, workingFiles, groupId, busy, loading, statusRevision } = props
  return (
    <div className="scm-changes-card">
      <div className="git-overview">
        <span>{summary.files.length} 个文件</span>
        <span title="已跟踪文件的增删行数；新文件暂未统计">
          <b>+{summary.additions.toLocaleString()}</b>{' '}
          <em>−{summary.deletions.toLocaleString()}</em>
          {summary.files.some(file => file.indexStatus === '?') && <small>（不含新文件）</small>}
        </span>
      </div>
      {stagedFiles.length > 0 && (
        <ChangeGroupSection
          listId={`${groupId}-staged`}
          title="暂存的更改"
          mode="staged"
          files={stagedFiles}
          expanded={props.stagedExpanded}
          busy={busy}
          selectedPath={props.selectedStagedPath}
          bulkTooltip="取消暂存全部更改"
          bulkLabel="取消暂存全部更改"
          bulkDisabled={busy || loading || statusRevision === undefined}
          onToggle={props.onToggleStaged}
          onBulkAction={props.onRequestUnstageAll}
          onOpenFile={path => props.onOpenDiff(path, 'staged')}
          onMutateFile={props.onUnstageFile}
        />
      )}
      <ChangeGroupSection
        listId={`${groupId}-working`}
        title="更改"
        mode="working"
        files={workingFiles}
        expanded={props.workingExpanded}
        busy={busy}
        selectedPath={props.selectedWorkingPath}
        bulkTooltip="按工作区现状暂存全部更改"
        bulkLabel="暂存全部更改"
        bulkDisabled={busy || workingFiles.length === 0}
        emptyMessage="工作区没有未暂存变更。"
        onToggle={props.onToggleWorking}
        onBulkAction={props.onStageAll}
        onOpenFile={path => props.onOpenDiff(path, 'working')}
        onMutateFile={props.onStageFile}
      />
    </div>
  )
}

function useChangesPanelActions(workspace: ReturnType<typeof useSourceControl>) {
  const summary = workspace.gitSummary
  const [commitMessage, setCommitMessage] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [stagedExpanded, setStagedExpanded] = useState(true)
  const [workingExpanded, setWorkingExpanded] = useState(true)
  const [unstageTarget, setUnstageTarget] = useState<{
    summary: GitSummary
    unstage: typeof workspace.unstageChanges
  } | null>(null)

  const busy = workspace.gitMutation !== null
  const stagedFiles = summary?.files.filter(file => file.staged && !file.conflict) ?? []
  const workingFiles =
    summary?.files.filter(
      file => file.conflict || file.workingTreeStatus !== '.' || file.indexStatus === '?',
    ) ?? []
  const statusRevision = summary?.statusRevision

  // 确认弹窗绑定触发瞬间的 summary 引用，后台自动刷新或项目切换使状态变化时自动关闭防止误操作。
  const unstageOpen =
    unstageTarget !== null &&
    unstageTarget.summary === summary &&
    unstageTarget.unstage === workspace.unstageChanges &&
    statusRevision !== undefined &&
    stagedFiles.length > 0

  const confirmUnstageAll = async () => {
    if (!unstageOpen || busy || workspace.loading) return
    setUnstageTarget(null)
    setNotice(null)
    if (await workspace.unstageChanges(undefined, statusRevision)) {
      setWorkingExpanded(true)
      setNotice('已取消全部暂存。工作区文件未改动。')
    }
  }

  const submitCommit = async () => {
    if (commitMessage.trim() === '' || stagedFiles.length === 0 || busy) return
    setNotice(null)
    if (await workspace.commitStaged(commitMessage)) {
      setCommitMessage('')
      setNotice('已创建本地 Git 提交。')
    }
  }

  return {
    summary,
    commitMessage,
    setCommitMessage,
    notice,
    setNotice,
    stagedExpanded,
    setStagedExpanded,
    workingExpanded,
    setWorkingExpanded,
    setUnstageTarget,
    busy,
    stagedFiles,
    workingFiles,
    statusRevision,
    unstageOpen,
    confirmUnstageAll,
    submitCommit,
  }
}

/** 渲染源代码管理左侧更改列表、提交表单及 AI 提交入口；showCommitForm 为 false 时复用为右栏未提交清单。 */
export function ChangesLeftPanel({ showCommitForm = true }: { showCommitForm?: boolean } = {}) {
  const workspace = useSourceControl()
  const groupId = useId()
  const panel = useChangesPanelActions(workspace)
  const { summary, stagedFiles, workingFiles, busy } = panel

  const exitAi = () => {
    void workspace.ai
      .release(true)
      .then(() => document.querySelector<HTMLButtonElement>('.scm-ai-entry')?.focus())
  }

  if (showCommitForm && (workspace.ai.phase === 'review' || workspace.ai.phase === 'result')) {
    return <GitAiReview ai={workspace.ai} onExit={exitAi} openCommit={workspace.openCommit} />
  }

  const selectedStagedPath =
    workspace.selectedDiff?.mode === 'staged' ? workspace.selectedDiff.relativePath : null
  const selectedWorkingPath =
    workspace.selectedDiff?.mode === 'working' ? workspace.selectedDiff.relativePath : null
  const showAiPrepare = showCommitForm && workspace.ai.phase === 'prepare'

  const changesContent = (
    <>
      {summary?.available === false && (
        <p className="navigation-empty">{summary.message ?? '当前项目不是 Git 工作区。'}</p>
      )}
      {summary?.available && (
        <>
          {showAiPrepare && <GitAiPrepare ai={workspace.ai} summary={summary} onExit={exitAi} />}
          {showCommitForm && workspace.ai.phase === 'normal' && (
            <CommitForm
              commitMessage={panel.commitMessage}
              stagedCount={stagedFiles.length}
              hasChanges={summary.files.length > 0}
              busy={busy}
              committing={workspace.gitMutation === 'commit'}
              onMessageChange={value => {
                panel.setCommitMessage(value)
                panel.setNotice(null)
              }}
              onSubmit={() => {
                void panel.submitCommit()
              }}
              onEnterAi={() => {
                void workspace.ai.enter()
              }}
            />
          )}
          {panel.notice !== null && (
            <p className="scm-operation-notice" role="status">
              {panel.notice}
            </p>
          )}
          <ChangesCard
            groupId={groupId}
            summary={summary}
            stagedFiles={stagedFiles}
            workingFiles={workingFiles}
            stagedExpanded={panel.stagedExpanded}
            workingExpanded={panel.workingExpanded}
            busy={busy}
            loading={workspace.loading}
            statusRevision={panel.statusRevision}
            selectedStagedPath={selectedStagedPath}
            selectedWorkingPath={selectedWorkingPath}
            onToggleStaged={() => panel.setStagedExpanded(expanded => !expanded)}
            onToggleWorking={() => panel.setWorkingExpanded(expanded => !expanded)}
            onRequestUnstageAll={() =>
              panel.setUnstageTarget({ summary, unstage: workspace.unstageChanges })
            }
            onStageAll={() => {
              panel.setNotice(null)
              void workspace.stageChanges().then(staged => {
                if (staged) panel.setNotice('已按工作区现状暂存全部更改。')
              })
            }}
            onOpenDiff={(path, mode) => {
              void workspace.openDiff(path, mode)
            }}
            onStageFile={file => {
              void workspace.stageChanges(resolveMutationPaths(file))
            }}
            onUnstageFile={file => {
              void workspace.unstageChanges(resolveMutationPaths(file))
            }}
          />
        </>
      )}
    </>
  )

  return (
    <section
      className="navigation-mode source-control-navigation"
      aria-label="Git 变更文件"
      data-split-history={showCommitForm || undefined}
      aria-busy={workspace.loading}
      data-ai-staged={showAiPrepare ? workspace.ai.scope.staged : undefined}
      data-ai-working={showAiPrepare ? workspace.ai.scope.working : undefined}
      data-ai-untracked={showAiPrepare ? workspace.ai.scope.untracked : undefined}
    >
      {showCommitForm && <ProjectPathSwitcher variant="panel" />}
      {showCommitForm ? (
        <SourceControlSections>{changesContent}</SourceControlSections>
      ) : (
        changesContent
      )}
      <UnstageConfirmModal
        open={panel.unstageOpen}
        stagedCount={stagedFiles.length}
        hasConflicts={workingFiles.some(file => file.conflict)}
        confirmDisabled={busy || workspace.loading}
        onCancel={() => panel.setUnstageTarget(null)}
        onConfirm={() => {
          void panel.confirmUnstageAll()
        }}
      />
    </section>
  )
}
