/**
 * ACP 执行计划卡片渲染组件：同时支持 Antigravity 等代理输出的完整 Markdown 实施计划文档与
 * 标准 ACP 步骤清单（entries），默认展开以便直接审阅，长文档支持一键收起与展开。
 * 运行在 renderer；仅维护单卡本地折叠态，无后台订阅或持久副作用。
 */
import { CheckCircle2, ChevronDown, Circle, CircleDot, FileText, ListChecks } from 'lucide-react'
import { memo, useState } from 'react'
import convStyles from '../conversation/ConversationView.module.css'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import type { AcpOpenFileHandler } from './AcpMessageRows.tsx'
import type { AcpPlanEntry, AcpTimelineItem } from './acp-types.ts'

type AcpPlanItem = Extract<AcpTimelineItem, { kind: 'plan' }>

function normalizePlanStatus(status: string): 'done' | 'active' | 'failed' | 'skipped' | 'pending' {
  const normalized = status.trim().toLowerCase()
  if (normalized === 'completed' || normalized === 'done') return 'done'
  if (normalized === 'in_progress' || normalized === 'running' || normalized === 'active') {
    return 'active'
  }
  if (normalized === 'failed' || normalized === 'error') return 'failed'
  if (normalized === 'skipped' || normalized === 'cancelled' || normalized === 'canceled') {
    return 'skipped'
  }
  return 'pending'
}

function planStatusLabel(status: string): string {
  const kind = normalizePlanStatus(status)
  if (kind === 'done') return '已完成'
  if (kind === 'active') return '进行中'
  if (kind === 'failed') return '失败'
  if (kind === 'skipped') return '已跳过'
  return '待办'
}

function PlanEntryStatusIcon({ status }: { readonly status: string }) {
  const kind = normalizePlanStatus(status)
  if (kind === 'done') return <CheckCircle2 size={14} aria-hidden="true" />
  if (kind === 'active') return <CircleDot size={14} aria-hidden="true" />
  return <Circle size={13} aria-hidden="true" />
}

function extractFileName(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const lastSlash = normalized.lastIndexOf('/')
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
}

function countCompletedEntries(entries: readonly AcpPlanEntry[]): number {
  let done = 0
  for (const entry of entries) {
    if (normalizePlanStatus(entry.status) === 'done') done += 1
  }
  return done
}

/** 估算单张 ACP 计划卡片在虚拟列表中的初始像素高度，覆盖 Markdown 正文与步骤条目。 */
export function estimateAcpPlanHeight(item: AcpPlanItem): number {
  const markdownHeight = item.markdown
    ? Math.min(560, 48 + Math.ceil(item.markdown.length / 55) * 22)
    : 0
  const entriesHeight = item.entries.length > 0 ? Math.min(260, 18 + item.entries.length * 30) : 0
  const summaryHeight = item.summary ? 34 : 0
  return 54 + summaryHeight + markdownHeight + entriesHeight
}

/** 渲染单条 ACP 执行计划卡片，清晰展示标题、摘要、Markdown 方案全文与步骤进度列表。 */
export const AcpPlanRow = memo(function AcpPlanRow({
  virtualKey,
  item,
  projectCwd,
  collapsed: controlledCollapsed,
  onToggleCollapsed,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly item: AcpPlanItem
  readonly projectCwd: string
  readonly collapsed?: boolean | undefined
  readonly onToggleCollapsed?: (() => void) | undefined
  readonly onOpenFile?: AcpOpenFileHandler | undefined
}) {
  const [localCollapsed, setLocalCollapsed] = useState(false)
  const collapsed = controlledCollapsed ?? localCollapsed
  const toggleCollapsed = () => {
    if (onToggleCollapsed !== undefined) onToggleCollapsed()
    else setLocalCollapsed(current => !current)
  }
  const title = item.title?.trim() || '执行计划'
  const fileName = item.filePath ? extractFileName(item.filePath) : null
  const hasMarkdown = typeof item.markdown === 'string' && item.markdown.trim().length > 0
  const hasEntries = item.entries.length > 0
  const hasBody = Boolean(item.summary) || hasMarkdown || hasEntries
  const completedCount = hasEntries ? countCompletedEntries(item.entries) : 0

  return (
    <li
      className={convStyles.eventRow}
      data-virtual-key={virtualKey}
      data-row-status="settled"
      data-acp-plan-row="true"
    >
      <section
        className="acp-plan-card"
        aria-label={title}
        data-collapsed={collapsed ? 'true' : undefined}
      >
        <header className="acp-plan-card__head">
          <div className="acp-plan-card__title-group">
            <span className="acp-plan-card__icon" aria-hidden="true">
              {hasMarkdown ? <FileText size={14} /> : <ListChecks size={14} />}
            </span>
            <strong className="acp-plan-card__title">{title}</strong>
            {hasEntries && (
              <span className="acp-plan-card__badge">
                {String(completedCount)} / {String(item.entries.length)}
              </span>
            )}
            {fileName && (
              <span className="acp-plan-card__file" title={item.filePath ?? undefined}>
                {fileName}
              </span>
            )}
          </div>
          {hasBody && (
            <button
              type="button"
              className="acp-plan-card__toggle"
              aria-expanded={!collapsed}
              aria-label={collapsed ? '展开执行计划' : '收起执行计划'}
              onClick={toggleCollapsed}
            >
              <span>{collapsed ? '展开' : '收起'}</span>
              <ChevronDown className="acp-plan-card__chevron" size={13} aria-hidden="true" />
            </button>
          )}
        </header>
        {hasBody && !collapsed && (
          <div className="acp-plan-card__body">
            {item.summary && <p className="acp-plan-card__summary">{item.summary}</p>}
            {hasMarkdown && (
              <div className="acp-plan-card__markdown" data-acp-plan-markdown="true">
                <MessageMarkdown
                  text={item.markdown!}
                  projectCwd={projectCwd}
                  onOpenFile={onOpenFile}
                />
              </div>
            )}
            {hasEntries && (
              <ul className="acp-plan-card__list">
                {item.entries.map((entry, index) => {
                  const statusKind = normalizePlanStatus(entry.status)
                  return (
                    <li
                      key={`${entry.content}:${String(index)}`}
                      className="acp-plan-card__entry"
                      data-status={statusKind}
                    >
                      <span className="acp-plan-card__entry-icon">
                        <PlanEntryStatusIcon status={entry.status} />
                      </span>
                      <span className="acp-plan-card__entry-text">{entry.content}</span>
                      <small className="acp-plan-card__entry-status">
                        {planStatusLabel(entry.status)}
                      </small>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </section>
    </li>
  )
})
