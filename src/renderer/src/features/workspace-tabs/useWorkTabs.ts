/**
 * 统一工作标签聚合 Hook：汇总会话、文件、终端、SSH、浏览器与 Git 差异标签，并暴露共享分组计算函数。
 * 运行在 renderer；仅读取既有业务 Provider 快照，不持有额外副作用资源。
 */
import { useMemo } from 'react'
import {
  normalizeSessionEvents,
  type CanonicalSessionEvent,
} from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { isUntitledBlankSession, sessionTitle, type SessionSummary } from '../../domain/session.ts'
import type { WorkspaceSnapshot } from '../../models/workspace/store.ts'
import { projectContainsPath, projectPathsOf, type ProjectSummary } from '../../domain/project.ts'
import {
  useOptionalProjectWorkspace,
  useProjectWorkspace,
} from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceTabs, type WorkTab } from './WorkspaceTabsProvider.tsx'
import { diffKey, useOptionalSourceControlTabs } from '../source-control/SourceControlProvider.tsx'

export {
  resolveWorkTabGroups,
  shouldShowSessionTabs,
  type ResolvedWorkTabGroups,
  type WorkTabGroup,
} from './work-tab-groups.ts'

function isConversationActivityEvent(event: CanonicalSessionEvent): boolean {
  if (event.type === 'assistant/message' || event.type === 'assistant/chunk') return true
  if (event.type !== 'user/message') return false
  const source = isRecord(event.data) && isRecord(event.data.source) ? event.data.source : null
  return source?.kind !== 'plugin'
}

function hasSessionConversationActivity(
  session: SessionSummary,
  snapshot: WorkspaceSnapshot,
  scoped: WorkspaceSnapshot | undefined,
): boolean {
  if (session.running || snapshot.awaitingResponseSessionIds?.includes(session.sessionId)) {
    return true
  }
  if (snapshot.selectedSessionId === session.sessionId && snapshot.sendingMessage) {
    return true
  }
  const view = scoped ?? (snapshot.selectedSessionId === session.sessionId ? snapshot : undefined)
  if (view === undefined) return false
  if ((view.sessionQueue?.items?.length ?? 0) > 0) return true
  if ((view.liveEvents ?? []).some(isConversationActivityEvent)) return true
  return normalizeSessionEvents(view.history).some(isConversationActivityEvent)
}

function resolveActiveTerminalAccessId(
  project: ReturnType<ReturnType<typeof useWorkspaceStore>['selectedProject']>,
  terminalTabs: ReturnType<typeof useWorkspaceTabs>,
): string | null {
  const selectedAccessId = terminalTabs?.activeTerminalProjectAccessId ?? null
  if (project !== undefined && selectedAccessId !== null) {
    const belongsToProject =
      project.projectAccessId === selectedAccessId ||
      projectPathsOf(project).some(entry => entry.projectAccessId === selectedAccessId)
    if (belongsToProject) return selectedAccessId
  }
  return (
    project?.projectAccessId ??
    selectedAccessId ??
    terminalTabs?.terminalGroups?.findLast(item => item.tabs.length > 0)?.projectAccessId ??
    null
  )
}

function buildSessionOwnerIndex(projects: readonly ProjectSummary[]): {
  readonly projectIdBySessionId: ReadonlyMap<string, string>
  readonly hasLegacyWithoutSessionIds: boolean
} {
  const projectIdBySessionId = new Map<string, string>()
  let hasLegacyWithoutSessionIds = false
  for (const item of projects) {
    if (item.sessionIds === undefined) {
      hasLegacyWithoutSessionIds = true
      continue
    }
    for (const sessionId of item.sessionIds) {
      if (!projectIdBySessionId.has(sessionId)) {
        projectIdBySessionId.set(sessionId, item.id)
      }
    }
  }
  return { projectIdBySessionId, hasLegacyWithoutSessionIds }
}

function resolveSessionOwnerId(
  session: SessionSummary,
  projects: readonly ProjectSummary[],
  ownerIndex: ReturnType<typeof buildSessionOwnerIndex>,
): string {
  if (!ownerIndex.hasLegacyWithoutSessionIds) {
    return ownerIndex.projectIdBySessionId.get(session.sessionId) ?? 'unassigned'
  }
  for (const item of projects) {
    if (item.sessionIds !== undefined) {
      if (item.sessionIds.includes(session.sessionId)) return item.id
      continue
    }
    const matched =
      item.cwd === undefined ? session.cwd === undefined : projectContainsPath(item, session.cwd)
    if (matched) return item.id
  }
  return 'unassigned'
}

function useResolvedWorkTabs(workspace: ReturnType<typeof useOptionalProjectWorkspace>): WorkTab[] {
  const snapshot = useWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const terminalTabs = useWorkspaceTabs()
  const source = useOptionalSourceControlTabs()
  const project = store.selectedProject?.()
  const baseProjects = snapshot.projects ?? []
  const workProject = snapshot.workProject
  const projects = useMemo(
    () => (workProject != null ? [workProject, ...baseProjects] : baseProjects),
    [baseProjects, workProject],
  )
  const sessions = snapshot.sessions ?? []
  const sessionsById = useMemo(() => {
    const map = new Map<string, SessionSummary>()
    for (const item of sessions) map.set(item.sessionId, item)
    return map
  }, [sessions])
  const ownerIndex = useMemo(() => buildSessionOwnerIndex(projects), [projects])
  const openedSessionIds = snapshot.openedSessionIds ?? []
  const unreadSessionIds = snapshot.unreadSessionIds ?? []
  const unreadSet = useMemo(() => new Set(unreadSessionIds), [unreadSessionIds])
  const resources: WorkTab[] = openedSessionIds.flatMap(id => {
    const session = sessionsById.get(id)
    if (session === undefined) return []
    // 未发首条消息且无对话内容的空白「新会话」仅作为起草态呈现，发出消息或加载内容后再作为正式标签入栏。
    if (
      isUntitledBlankSession(session) &&
      !hasSessionConversationActivity(session, snapshot, store.sessionSnapshot?.(id))
    ) {
      return []
    }
    const ownerProjectId = resolveSessionOwnerId(session, projects, ownerIndex)
    return [
      {
        id,
        kind: 'session',
        projectId: ownerProjectId,
        title: sessionTitle(session),
        description: sessionTitle(session),
        active: id === snapshot.selectedSessionId && snapshot.activeView === 'conversation',
        running: session.running,
        unread: unreadSet.has(id),
        select: () => {
          if (workspace !== null) workspace.selectSessionTab(id)
          else store.selectSessionTab?.(id)
        },
        close: () => {
          if (workspace !== null) workspace.closeSessionTab(id)
          else store.closeSessionTab?.(id)
        },
      },
    ]
  })
  if (project !== undefined && workspace !== null) {
    for (const file of workspace.openFiles ?? []) {
      const selected = workspace.selectedFile?.relativePath === file.relativePath
      resources.push({
        id: `file:${project.id}:${file.relativePath}`,
        kind: 'file',
        projectId: project.id,
        title: file.relativePath.split('/').at(-1) ?? file.relativePath,
        description: file.relativePath,
        active: selected && snapshot.activeView === 'files',
        preview: !file.pinned,
        dirty:
          workspace.documents?.[file.relativePath]?.selectedFile.kind === 'text'
            ? workspace.documents[file.relativePath]!.fileDraft !==
              (workspace.documents[file.relativePath]!.selectedFile as { content: string }).content
            : selected && workspace.fileDirty,
        select: () => {
          workspace.selectFileTab(file.relativePath)
        },
        close: () => {
          workspace.closeFileTab(file.relativePath)
        },
        pin: () => {
          workspace.pinFile(file.relativePath)
        },
      })
    }
  }
  const activeTerminalAccessId = resolveActiveTerminalAccessId(project, terminalTabs)
  for (const group of terminalTabs?.terminalGroups ?? []) {
    const owner = projects.find(
      item =>
        item.projectAccessId === group.projectAccessId ||
        projectPathsOf(item).some(entry => entry.projectAccessId === group.projectAccessId),
    )
    if (owner === undefined) continue
    for (const tab of group.tabs)
      resources.push({
        id: `terminal:${group.projectAccessId}:${tab.key}`,
        kind: 'terminal',
        projectId: owner.id,
        closeLabel: `关闭终端 ${String(tab.number)}`,
        title: tab.title,
        description: `${tab.title} · ${tab.description}`,
        active:
          group.projectAccessId === activeTerminalAccessId &&
          snapshot.activeView === 'terminal' &&
          group.activeKey === tab.key,
        running: tab.status === 'starting',
        select: () => {
          const activate = () => {
            terminalTabs?.selectTerminalProject(group.projectAccessId)
            group.select(tab.key)
            store.setView('terminal')
          }
          if (workspace !== null) workspace.navigateProjectTab(owner.id, activate)
          else activate()
        },
        close: () => {
          group.close(tab.key)
        },
      })
  }
  const ssh = terminalTabs?.sshGroup
  if (ssh?.tabs)
    for (const tab of ssh.tabs)
      resources.push({
        id: `ssh:${tab.id}`,
        kind: 'ssh',
        projectId: 'unassigned',
        title: tab.title,
        description: tab.description,
        active: snapshot.activeView === 'connections' && ssh.activeId === tab.id,
        closeLabel: `关闭 SSH 终端 ${tab.title}`,
        closeDisabled: ssh.busy,
        select: () => {
          ssh.select(tab.id)
          store.setView('connections')
        },
        close: () => ssh.close(tab.id),
      })
  const acp = terminalTabs?.acpGroup
  if (acp)
    for (const tab of acp.tabs)
      resources.push({
        id: `acp:${tab.id}`,
        kind: 'acp',
        projectId: tab.projectId,
        title: tab.title,
        description: tab.description,
        active: snapshot.activeView === 'acp' && acp.activeId === tab.id,
        running: tab.running,
        unread: tab.unread,
        closeLabel: `关闭 ACP 会话 ${tab.title}`,
        closeDisabled: acp.busy,
        select: () => {
          const activate = () => {
            acp.select(tab.id)
            store.setView('acp')
          }
          if (workspace !== null && tab.projectId !== 'unassigned') {
            workspace.navigateProjectTab(tab.projectId, activate)
          } else {
            activate()
          }
        },
        close: () => acp.close(tab.id),
      })
  const watch = terminalTabs?.commandWatchGroup
  if (watch)
    for (const tab of watch.tabs)
      resources.push({
        id: `watch:${tab.id}`,
        kind: 'command-watch',
        projectId: tab.projectId,
        title: tab.title,
        description: tab.description,
        active: snapshot.activeView === 'command-watch' && watch.activeId === tab.id,
        running: tab.running,
        closeLabel: `关闭命令观察 ${tab.title}`,
        select: () => {
          const activate = () => {
            watch.select(tab.id)
            store.setView('command-watch')
          }
          if (workspace !== null && tab.projectId !== 'unassigned') {
            workspace.navigateProjectTab(tab.projectId, activate)
          } else {
            activate()
          }
        },
        close: () => watch.close(tab.id),
      })
  const trajectory = terminalTabs?.trajectoryGroup
  if (trajectory)
    for (const tab of trajectory.tabs)
      resources.push({
        id: `trajectory:${tab.sessionId}`,
        kind: 'trajectory',
        projectId: tab.projectId,
        title: tab.title,
        description: tab.description,
        active:
          snapshot.activeView === 'trajectory' && trajectory.activeSessionId === tab.sessionId,
        running: tab.running,
        closeLabel: `关闭${tab.title}`,
        select: () => {
          const activate = () => {
            trajectory.select(tab.sessionId)
            store.setView('trajectory')
          }
          if (workspace !== null && tab.projectId !== 'unassigned') {
            workspace.navigateProjectTab(tab.projectId, activate)
          } else {
            activate()
          }
        },
        close: () => trajectory.close(tab.sessionId),
      })
  const subagentWatch = terminalTabs?.subagentWatchGroup
  if (subagentWatch)
    for (const tab of subagentWatch.tabs)
      resources.push({
        id: `subagent:${tab.id}`,
        kind: 'subagent-watch',
        projectId: tab.projectId,
        title: tab.title,
        description: tab.description,
        active: snapshot.activeView === 'subagent-watch' && subagentWatch.activeId === tab.id,
        running: tab.running,
        closeLabel: `关闭子代理观察 ${tab.title}`,
        select: () => {
          const activate = () => {
            subagentWatch.select(tab.id)
            store.setView('subagent-watch')
          }
          if (workspace !== null && tab.projectId !== 'unassigned') {
            workspace.navigateProjectTab(tab.projectId, activate)
          } else {
            activate()
          }
        },
        close: () => subagentWatch.close(tab.id),
      })
  for (const tab of terminalTabs?.browserTabs ?? [])
    resources.push({
      id: `browser:${tab.id}`,
      kind: 'browser',
      projectId: tab.projectId,
      title: tab.title,
      description: tab.title,
      active: snapshot.activeView === 'browser' && terminalTabs?.activeBrowserId === tab.id,
      select: () => {
        const activate = () => {
          terminalTabs?.selectBrowser(tab.id)
          store.setView('browser')
        }
        if (
          workspace !== null &&
          typeof workspace.navigateProjectTab === 'function' &&
          tab.projectId !== 'unassigned'
        ) {
          workspace.navigateProjectTab(tab.projectId, activate)
        } else {
          activate()
        }
      },
      close: () => {
        void terminalTabs?.closeBrowser(tab.id)
      },
    })
  if (project && source)
    for (const diff of source.openedDiffs)
      resources.push({
        id: `diff:${project.id}:${diffKey(diff)}`,
        kind: 'diff',
        projectId: project.id,
        title: `${diff.relativePath.split('/').at(-1)}（${diff.mode === 'working' ? '工作区' : diff.mode === 'staged' ? '暂存区' : diff.mode === 'commit' ? diff.commitHash?.slice(0, 7) : (diff.reviewTitle ?? '比较')}）`,
        description: diff.relativePath,
        active:
          snapshot.activeView === 'changes' &&
          source.selectedDiff !== null &&
          diffKey(source.selectedDiff) === diffKey(diff),
        select: () => {
          source.selectDiff(diffKey(diff))
        },
        close: () => {
          source.closeDiff(diffKey(diff))
        },
      })
  const rawActive = resources.find(tab => tab.active)
  const group = terminalTabs?.splitGroups?.find(
    item => rawActive !== undefined && item.tabs.includes(rawActive.id),
  )
  const focused = group?.tabs.includes(terminalTabs?.focusedTabId ?? '')
    ? terminalTabs?.focusedTabId
    : rawActive?.id
  return resources.map(tab => {
    const navigate = tab.select
    return Object.assign(tab, {
      rawActive: tab.active,
      navigate,
      active: group ? tab.id === focused : tab.active,
      select: () => {
        if (group?.tabs.includes(tab.id)) {
          terminalTabs?.focus(tab.id)
          if (tab.kind === 'acp') acp?.select(tab.id.slice(4))
          if (tab.kind === 'command-watch') watch?.select(tab.id.slice('watch:'.length))
          if (tab.kind === 'subagent-watch') {
            subagentWatch?.select(tab.id.slice('subagent:'.length))
          }
          if (tab.kind === 'trajectory') {
            trajectory?.select(tab.id.slice('trajectory:'.length))
          }
        } else {
          navigate()
        }
      },
    })
  })
}

/** 收集当前工作区全部已打开标签并附加分屏组焦点语义。 */
export function useWorkTabs(): WorkTab[] {
  return useResolvedWorkTabs(useProjectWorkspace())
}

/** 在可能脱离 ProjectWorkspaceProvider 的上下文（如输入框胶囊或单测）中安全收集工作标签。 */
export function useOptionalWorkTabs(): WorkTab[] {
  return useResolvedWorkTabs(useOptionalProjectWorkspace())
}
