/**
 * AI 分批提交审阅与执行结果面板：运行在 renderer。
 * 在左栏原位提供批次消息编辑、排序合并、混合文件整文件显式确认、二次确认创建本地提交以及失败重试，
 * 不创建遮罩或遮挡中央差异查看器，不持有独立持久化资源。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitAiPlanBatch } from '../../../../shared/git-ai.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { moveGitAiItems, reorderGitAiBatch } from './git-ai-edit.ts'
import type { GitAiFlow } from './useGitAiFlow.ts'

const AUTO_EXPAND_ITEM_LIMIT = 8
const COMMIT_MESSAGE_MAX_LENGTH = 16_000

interface MenuAction {
  readonly label: string
  run(): void
}

function ActionMenuButton({
  label,
  actions,
}: {
  readonly label: string
  readonly actions: readonly MenuAction[]
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closeMenu = useCallback(() => setOpen(false), [])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        ⋯
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        className="scm-action-menu"
        label={label}
        onDismiss={closeMenu}
      >
        {actions.map(action => (
          <button
            key={action.label}
            role="menuitem"
            type="button"
            onClick={() => {
              action.run()
              closeMenu()
              triggerRef.current?.focus()
            }}
          >
            {action.label}
          </button>
        ))}
      </AnchoredMenu>
    </>
  )
}

function buildFileActions(ai: GitAiFlow, id: string, needsApproval: boolean): MenuAction[] {
  const actions: MenuAction[] = ai.plan.batches.map((_, index) => ({
    label: `移至批次 ${String(index + 1)}`,
    run: () => ai.setPlan(moveGitAiItems(ai.plan, [id], index)),
  }))
  actions.push(
    { label: '拆为独立新批次', run: () => ai.setPlan(moveGitAiItems(ai.plan, [id], -2)) },
    { label: '移入暂不提交', run: () => ai.setPlan(moveGitAiItems(ai.plan, [id], -1)) },
  )
  if (needsApproval) {
    actions.push({
      label: '确认此整文件版本一并提交',
      run: () => ai.setWholeFileIds([...ai.wholeFileIds, id]),
    })
  }
  return actions
}

function ReviewFileRow({
  ai,
  id,
  editable,
}: {
  readonly ai: GitAiFlow
  readonly id: string
  readonly editable: boolean
}) {
  const item = ai.analysis!.items.find(candidate => candidate.id === id)!
  const needsApproval = item.requiresWholeFile && !ai.wholeFileIds.includes(id)
  const versionHint = item.mode === 'staged' ? '仅已暂存版本' : '整文件版本'
  const fileName = item.relativePath.split('/').at(-1)
  const actions = editable ? buildFileActions(ai, id, needsApproval) : []

  return (
    <div className="git-ai-file">
      <div className="change-row" title={item.relativePath}>
        <button
          className="change-file-open"
          type="button"
          onClick={() => {
            void ai.openFile(id)
          }}
        >
          <span className="change-file-copy">
            <strong>{fileName}</strong>
            <small>{item.relativePath}</small>
          </span>
        </button>
        {editable && <ActionMenuButton label={`调整 ${item.relativePath}`} actions={actions} />}
      </div>
      <small>{needsApproval ? '⚠ 需手动处理：暂不提交或明确确认整文件' : versionHint}</small>
    </div>
  )
}

function updateBatchMessage(ai: GitAiFlow, index: number, message: string): void {
  ai.setPlan({
    ...ai.plan,
    batches: ai.plan.batches.map((item, currentIndex) =>
      currentIndex === index ? { ...item, message } : item,
    ),
  })
}

function EditableBatchCard({ ai, index }: { readonly ai: GitAiFlow; readonly index: number }) {
  const batch = ai.plan.batches[index]!
  const defaultExpanded = ai.analysis!.items.length <= AUTO_EXPAND_ITEM_LIMIT || index === 0

  const mergeIntoBatch = (targetIndex: number) => {
    const mergedPlan = {
      ...ai.plan,
      batches: ai.plan.batches.map((item, currentIndex) =>
        currentIndex === targetIndex
          ? { ...item, message: `${item.message}\n\n${batch.message}` }
          : item,
      ),
    }
    ai.setPlan(moveGitAiItems(mergedPlan, batch.itemIds, targetIndex))
  }

  const actions: MenuAction[] = [
    {
      label: '整批移入暂不提交',
      run: () => ai.setPlan(moveGitAiItems(ai.plan, batch.itemIds, -1)),
    },
  ]
  if (index > 0) actions.push({ label: '合并到上一批', run: () => mergeIntoBatch(index - 1) })
  if (index < ai.plan.batches.length - 1) {
    actions.push({ label: '合并到下一批', run: () => mergeIntoBatch(index + 1) })
  }

  return (
    <article className="git-ai-batch">
      <header>
        <strong>
          {index + 1} · {batch.itemIds.length} 个文件
        </strong>
        <div>
          <button
            type="button"
            aria-label={`上移批次 ${String(index + 1)}`}
            disabled={index === 0}
            onClick={() => ai.setPlan(reorderGitAiBatch(ai.plan, index, -1))}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`下移批次 ${String(index + 1)}`}
            disabled={index === ai.plan.batches.length - 1}
            onClick={() => ai.setPlan(reorderGitAiBatch(ai.plan, index, 1))}
          >
            ↓
          </button>
          <ActionMenuButton label={`调整批次 ${String(index + 1)}`} actions={actions} />
        </div>
      </header>
      <textarea
        aria-label={`批次 ${String(index + 1)} 提交消息`}
        aria-invalid={batch.message.trim() === ''}
        rows={2}
        maxLength={COMMIT_MESSAGE_MAX_LENGTH}
        value={batch.message}
        onChange={event => updateBatchMessage(ai, index, event.target.value)}
      />
      <details open={defaultExpanded}>
        <summary>查看 {batch.itemIds.length} 个文件</summary>
        {batch.itemIds.map(id => (
          <ReviewFileRow key={id} ai={ai} id={id} editable />
        ))}
      </details>
    </article>
  )
}

function PendingBatchCard({
  ai,
  index,
  active,
}: {
  readonly ai: GitAiFlow
  readonly index: number
  readonly active: boolean
}) {
  const batch = ai.plan.batches[index]!
  return (
    <article className="git-ai-batch">
      <p>
        {index + 1} · {active ? '正在提交…' : '等待提交'}
      </p>
      <textarea
        aria-label={`批次 ${String(index + 1)} 提交消息`}
        disabled={ai.running}
        value={batch.message}
        onChange={event => updateBatchMessage(ai, index, event.target.value)}
      />
      {batch.itemIds.map(id => (
        <ReviewFileRow key={id} ai={ai} id={id} editable={false} />
      ))}
    </article>
  )
}

function resolveExecuteButtonLabel(
  ai: GitAiFlow,
  confirming: boolean,
  remainingCount: number,
): string {
  if (ai.running) return '正在提交…'
  if (confirming) return '确认创建本地提交'
  if (ai.completed.length > 0) return '重试剩余批次'
  return `按序提交 ${String(remainingCount)} 批`
}

function isPlanBatchReady(ai: GitAiFlow, batch: GitAiPlanBatch): boolean {
  if (batch.message.trim() === '') return false
  return batch.itemIds.every(id => {
    const metadata = ai.analysis!.items.find(item => item.id === id)
    return !metadata?.requiresWholeFile || ai.wholeFileIds.includes(id)
  })
}

/** 渲染 AI 提交方案编排、执行进度与结果摘要，确认执行前要求用户进行原位二次确认。 */
export function GitAiReview({
  ai,
  onExit,
  openCommit,
}: {
  ai: GitAiFlow
  onExit(): void
  openCommit(hash: string): Promise<void>
}) {
  const [confirming, setConfirming] = useState(false)
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  useEffect(() => {
    setConfirming(false)
  }, [ai.plan, ai.stale])

  const completedItemIds = new Set(ai.completed.flatMap(batch => batch.itemIds))
  const remainingBatches = ai.plan.batches.filter(batch =>
    batch.itemIds.some(id => !completedItemIds.has(id)),
  )
  const isExecutable =
    remainingBatches.length > 0 && remainingBatches.every(batch => isPlanBatchReady(ai, batch))
  const isEditing = !ai.running && ai.completed.length === 0
  const deferredTotal = ai.plan.deferred.length + (ai.analysis?.excluded.length ?? 0)

  return (
    <section
      className="navigation-mode git-ai-review"
      aria-label="AI 提交方案"
      aria-busy={ai.running}
    >
      <header className="git-ai-heading">
        <h3 ref={headingRef} tabIndex={-1}>
          ✨ AI 提交方案 · {ai.plan.batches.length} 批
        </h3>
        <button
          type="button"
          disabled={ai.running}
          onClick={() => {
            void ai.release(false)
          }}
        >
          重算
        </button>
        <button type="button" aria-label="退出 AI 提交" disabled={ai.running} onClick={onExit}>
          ×
        </button>
      </header>
      <div className="git-ai-batches">
        {ai.stale && (
          <p role="alert" className="git-ai-error">
            工作区内容已更新，请点击「重算」刷新方案后再提交。
          </p>
        )}
        {ai.completed.map(batch => (
          <article className="git-ai-batch" key={batch.commitHash}>
            <p>✓ {batch.message.split('\n')[0]}</p>
            <button
              type="button"
              onClick={() => {
                void openCommit(batch.commitHash)
              }}
            >
              {batch.commitHash.slice(0, 8)}
            </button>
          </article>
        ))}
        {ai.plan.batches.map((batch, index) => {
          if (completedItemIds.has(batch.itemIds[0]!)) return null
          if (isEditing) {
            return <EditableBatchCard key={batch.itemIds.join(',')} ai={ai} index={index} />
          }
          return (
            <PendingBatchCard
              key={index}
              ai={ai}
              index={index}
              active={ai.running && remainingBatches[0] === batch}
            />
          )
        })}
        <details open={ai.plan.batches.length === 0}>
          <summary>暂不提交 · {deferredTotal} 个文件</summary>
          {ai.plan.deferred.map(id => (
            <ReviewFileRow key={id} ai={ai} id={id} editable={isEditing} />
          ))}
          {ai.analysis?.excluded.map((item, index) => (
            <p className="git-ai-excluded" key={index}>
              <strong>{item.relativePath}</strong>
              <br />⚠ {item.reason}
            </p>
          ))}
        </details>
        {ai.error !== null && (
          <p role="alert" className="git-ai-error">
            {ai.error}
          </p>
        )}
      </div>
      <footer className="git-ai-footer">
        {confirming && (
          <p>
            将按所示顺序创建 {remainingBatches.length} 个本地提交。不会
            push；成功的提交不会自动撤销。
          </p>
        )}
        <div className="git-ai-actions">
          <button type="button" disabled={ai.running} onClick={onExit}>
            {remainingBatches.length > 0 ? '退出' : '完成'}
          </button>
          {remainingBatches.length > 0 && (
            <button
              className="scm-commit-button"
              type="button"
              disabled={ai.running || ai.stale || !isExecutable}
              onClick={() => {
                if (confirming) {
                  setConfirming(false)
                  void ai.execute()
                } else {
                  setConfirming(true)
                }
              }}
            >
              {resolveExecuteButtonLabel(ai, confirming, remainingBatches.length)}
            </button>
          )}
        </div>
      </footer>
    </section>
  )
}
