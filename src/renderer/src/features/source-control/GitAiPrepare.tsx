/**
 * AI 提交准备阶段原位卡片：运行在 renderer。
 * 让用户在发送任何代码差异前显式确认目标模型与变更类别范围，支持分析中取消与 Escape 退出；
 * 仅消费外部传入的状态机，不持有独立持久化资源。
 */
import { useEffect, useRef } from 'react'
import type { ChangedFile, GitSummary } from './source-control-types.ts'
import type { GitAiFlow } from './useGitAiFlow.ts'

const SCOPE_CATEGORIES = [
  { key: 'staged', label: '暂存的更改' },
  { key: 'working', label: '未暂存的更改' },
  { key: 'untracked', label: '未跟踪的文件' },
] as const

interface ScopeCounts {
  readonly staged: number
  readonly working: number
  readonly untracked: number
  readonly conflicts: number
}

function summarizeScopeCounts(files: readonly ChangedFile[]): ScopeCounts {
  let staged = 0
  let working = 0
  let untracked = 0
  let conflicts = 0
  for (const file of files) {
    if (file.conflict) {
      conflicts += 1
      continue
    }
    if (file.indexStatus === '?') {
      untracked += 1
      continue
    }
    if (file.indexStatus !== '.') staged += 1
    if (file.workingTreeStatus !== '.') working += 1
  }
  return { staged, working, untracked, conflicts }
}

function encodeModelSelection(model: GitAiFlow['model']): string {
  if (model === null) return ''
  return JSON.stringify([model.provider, model.model])
}

/** 渲染 AI 提交模型与分析范围准备卡，分析期间同位切换为可取消进度提示。 */
export function GitAiPrepare({
  ai,
  summary,
  onExit,
}: {
  ai: GitAiFlow
  summary: GitSummary
  onExit(): void
}) {
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  const counts = summarizeScopeCounts(summary.files)
  const selectedTotal = SCOPE_CATEGORIES.reduce(
    (sum, category) => sum + (ai.scope[category.key] ? counts[category.key] : 0),
    0,
  )

  const handleStartAnalyze = () => {
    // 数量为 0 的类别在界面上显示为未勾选，提交前显式收敛范围以免并发新增文件被意外外发。
    ai.setScope({
      staged: ai.scope.staged && counts.staged > 0,
      working: ai.scope.working && counts.working > 0,
      untracked: ai.scope.untracked && counts.untracked > 0,
    })
    void ai.analyze()
  }

  return (
    <section
      className="git-ai-prepare"
      aria-label="AI 提交准备"
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        if (ai.analyzing) void ai.release(false)
        else onExit()
      }}
    >
      <header>
        <h3 ref={headingRef} tabIndex={-1}>
          ✨ AI 提交
        </h3>
        <button type="button" aria-label="退出 AI 提交" onClick={onExit}>
          ×
        </button>
      </header>
      {ai.analyzing ? (
        <div role="status">
          <p>正在分析所选更改…</p>
          <button
            type="button"
            onClick={() => {
              void ai.release(false)
            }}
          >
            取消分析
          </button>
        </div>
      ) : (
        <>
          <label>
            模型
            <select
              aria-label="AI 提交模型"
              value={encodeModelSelection(ai.model)}
              onChange={event => {
                const [provider, model] = JSON.parse(event.target.value) as [string, string]
                ai.setModel({ provider, model })
              }}
            >
              <option value="" disabled>
                选择模型
              </option>
              {ai.models?.groups.map(group => (
                <optgroup key={group.id} label={group.name}>
                  {group.models.map(model => (
                    <option key={model.id} value={JSON.stringify([group.id, model.id])}>
                      {group.name} / {model.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>分析范围</legend>
            {SCOPE_CATEGORIES.map(({ key, label }) => {
              const count = counts[key]
              return (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={ai.scope[key] && count > 0}
                    disabled={count === 0}
                    onChange={event => ai.setScope({ ...ai.scope, [key]: event.target.checked })}
                  />
                  <span>{label}</span>
                  <b>{count}</b>
                </label>
              )
            })}
          </fieldset>
          {counts.conflicts > 0 && <p>已跳过 {counts.conflicts} 个冲突文件，请先解决冲突。</p>}
          <p>所选变更内容将发送给上述模型。</p>
          <div className="git-ai-actions">
            <button type="button" onClick={onExit}>
              取消
            </button>
            <button
              className="scm-commit-button"
              type="button"
              disabled={selectedTotal === 0 || ai.model === null}
              onClick={handleStartAnalyze}
            >
              开始分析
            </button>
          </div>
        </>
      )}
      {ai.error !== null && (
        <p role="alert" className="git-ai-error">
          {ai.error}
        </p>
      )}
    </section>
  )
}
