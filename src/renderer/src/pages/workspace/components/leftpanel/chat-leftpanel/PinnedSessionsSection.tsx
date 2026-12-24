/**
 * 当前项目顶部置顶会话区块：统一渲染所属项目内按最近活跃时间倒序排列的原生与 ACP 置顶会话，
 * 与常规会话列表隔离并展示图钉标识与取消置顶操作。
 * 运行在 renderer；纯展示组件，不持有独立持久化状态。
 */
import { projectPathBadge, type ProjectSummary } from '../../../../../domain/project.ts'
import { useOptionalWorktrees } from '../../../../../features/worktrees/WorktreesProvider.tsx'
import type { AcpHistorySessionItem } from '../../../../../features/acp/acp-types.ts'
import type { SessionArchiveCapability } from '../../../../../models/workspace/store.ts'
import { AcpSessionRow, type AcpDeleteTarget, type MixedProjectEntry } from './ChatLeftAcpItems.tsx'
import { SessionNavigationRow } from './SessionNavigationRow.tsx'
import { mixedEntryOrderKey } from './project-session-order.ts'

/** 置顶会话区块组件参数。 */
export interface PinnedSessionsSectionProps {
  readonly pinnedEntries: readonly MixedProjectEntry[]
  readonly space: ProjectSummary
  readonly selectedSessionId: string | null
  readonly isAcpView: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archivingSessionIds: readonly string[]
  readonly acpActiveSessionId: string | null
  readonly acpBusy: boolean
  readonly onSelectSession: (sessionId: string) => void
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onTogglePinnedAcp: (entryOrderKey: string) => void
  readonly onArchiveSession: (sessionId: string) => void
  readonly onRenameRequest: (sessionId: string) => void
  readonly onForkSession: (sessionId: string) => void
  readonly onSelectAcpLive: (sessionId: string) => void
  readonly onOpenAcpHistory: (item: AcpHistorySessionItem) => void
  readonly onRequestAcpDelete: (target: AcpDeleteTarget) => void
}

/** 渲染当前活跃项目/Work 空间顶部的置顶会话列表（按最近活跃时间倒序）。 */
export function PinnedSessionsSection(props: PinnedSessionsSectionProps) {
  const { pinnedEntries, space, selectedSessionId, isAcpView } = props
  const worktrees = useOptionalWorktrees()
  const hasMultipleWorktrees = (worktrees?.worktrees.length ?? 0) > 1
  if (pinnedEntries.length === 0) return null
  return (
    <section className="pinned-session-group" aria-labelledby="pinned-session-heading">
      <h2 className="session-navigation__section-title" id="pinned-session-heading">
        置顶
      </h2>
      <div className="pinned-session-list" role="group" aria-label="置顶聊天">
        {pinnedEntries.map(item => {
          if (item.kind === 'acp') {
            const entryOrderKey = mixedEntryOrderKey(item)
            return (
              <AcpSessionRow
                key={item.entry.key}
                entry={item.entry}
                entryOrderKey={entryOrderKey}
                projectId={space.id}
                selected={
                  isAcpView &&
                  item.entry.kind === 'live' &&
                  item.entry.id === props.acpActiveSessionId
                }
                pinned
                disabled={props.acpBusy}
                onSelectLive={props.onSelectAcpLive}
                onOpenHistory={props.onOpenAcpHistory}
                onTogglePinned={props.onTogglePinnedAcp}
                onRequestDelete={props.onRequestAcpDelete}
              />
            )
          }
          const { session } = item
          const worktreeBadge = worktrees?.branchBadgeForCwd(session.cwd)
          const resolvedBadge =
            worktreeBadge !== null &&
            worktreeBadge !== undefined &&
            (!worktreeBadge.isMain || hasMultipleWorktrees)
              ? worktreeBadge.branch
              : projectPathBadge(space, session.cwd)
          return (
            <SessionNavigationRow
              key={session.sessionId}
              session={session}
              projectId={space.id}
              pathBadge={resolvedBadge}
              selected={!isAcpView && session.sessionId === selectedSessionId}
              pinned
              archiveCapability={props.archiveCapability}
              archiving={props.archivingSessionIds.includes(session.sessionId)}
              onSelectSession={props.onSelectSession}
              onTogglePinnedSession={props.onTogglePinnedSession}
              onArchiveSession={props.onArchiveSession}
              onRenameRequest={props.onRenameRequest}
              onForkSession={props.onForkSession}
            />
          )
        })}
      </div>
    </section>
  )
}
