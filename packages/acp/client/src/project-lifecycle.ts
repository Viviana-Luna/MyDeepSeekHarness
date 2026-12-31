/**
 * ACP 受管工作区路径变更与删除联动模块：运行在后台 Runtime。
 * 负责在受管项目路径变动时同步刷新活动 ACP 会话目标目录，以及在删除项目时
 * 顺序关闭活动会话、清理防抖与快照并迁入 Work 或执行本地/远端删除。
 */
import type * as T from '../types.d.ts'
import type { LiveAcpSessionClient } from './client.ts'
import { deleteRemoteAcpSession } from './probe.ts'
import type { AcpStorage } from './profiles.ts'
import type { AcpHistoryDebouncer } from './session-events.ts'
import type { ResolvedTrustedAcpTarget } from './session-launcher.ts'
import type { AcpSnapshotDebouncer, AcpSnapshotStore } from './session-snapshots.ts'
import { normalizeComparableAcpPath } from './update-normalizer.ts'

const WORK_PROJECT_ID = 'project:work'

async function runBounded<TItem>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const current = items[cursor++]!
      // oxlint-disable-next-line no-await-in-loop -- 固定并发池内顺序认领下一个任务。
      await worker(current).catch(() => undefined)
    }
  })
  await Promise.all(runners)
}

/** 工作区挂载路径变化后，同步刷新该工作区下所有活动 ACP 会话的目标路径与附加挂载目录。 */
export async function syncLiveAcpSessionsForProject(input: {
  readonly projectId: string
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly resolveTarget: (
    projectId: string,
    workspaceId: string | null,
  ) => Promise<ResolvedTrustedAcpTarget>
}): Promise<void> {
  const matched = [...input.sessions.values()].filter(
    client => !client.isClosed() && client.getSummary().projectId === input.projectId,
  )
  if (matched.length === 0) return
  const target = await input.resolveTarget(input.projectId, null)
  for (const client of matched) {
    const currentCwdKey = normalizeComparableAcpPath(client.getSummary().cwd)
    const kept = target.hasMountedPaths ? target.workspacesByCwd.get(currentCwdKey) : undefined
    const nextCwd = kept ? kept.path : target.cwd
    const nextWorkspaceId = kept ? kept.id : target.workspaceId
    const nextCwdKey = normalizeComparableAcpPath(nextCwd)
    const additionalDirectories = target.hasMountedPaths
      ? target.allowedCwds.filter(dir => normalizeComparableAcpPath(dir) !== nextCwdKey)
      : []
    client.updateWorkspaceTarget({
      cwd: nextCwd,
      workspaceId: nextWorkspaceId,
      additionalDirectories,
    })
  }
}

/** 受管工作区删除时联动处理其名下的活动与历史 ACP 会话（迁入 Work 或永久删除）。 */
export async function handleAcpProjectDeleted(input: {
  readonly projectId: string
  readonly sessionAction: 'delete-sessions' | 'move-to-work'
  readonly unsharedPaths?: readonly string[]
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly scheduleSnapshotSave?: (client: LiveAcpSessionClient) => void
  readonly historyDebouncer: AcpHistoryDebouncer
  readonly snapshotDebouncer: AcpSnapshotDebouncer
  readonly snapshotStore: AcpSnapshotStore
  readonly storage: AcpStorage
  readonly resolveWorkTarget: () => Promise<ResolvedTrustedAcpTarget>
}): Promise<void> {
  const unsharedPaths = input.unsharedPaths ?? []
  const liveClients = [...input.sessions.entries()].filter(
    ([, client]) => client.getSummary().projectId === input.projectId,
  )
  const liveRemoteRefs = liveClients
    .map(([, client]) => client.getSummary())
    .filter((summary): summary is T.AcpSessionSummary & { remoteSessionId: string } =>
      Boolean(summary.remoteSessionId),
    )
    .map(summary => ({
      profileId: summary.profileId,
      remoteSessionId: summary.remoteSessionId,
    }))
  if (input.sessionAction === 'move-to-work') {
    for (const [, client] of liveClients) input.scheduleSnapshotSave?.(client)
  }
  // 先关闭全部活动会话再冲刷/取消防抖器，防止关闭过程中再次排入旧 projectId 写盘覆写迁移或复活已删记录。
  await Promise.allSettled(
    liveClients.map(async ([id, client]) => {
      input.sessions.delete(id)
      await client.close()
    }),
  )
  if (input.sessionAction === 'move-to-work') {
    await Promise.allSettled([input.historyDebouncer.flush(), input.snapshotDebouncer.flush()])
    const workTarget = await input.resolveWorkTarget()
    await input.storage.migrateHistoryProject({
      fromProjectId: input.projectId,
      toProjectId: WORK_PROJECT_ID,
      toWorkspaceId: workTarget.workspaceId,
      toCwd: workTarget.cwd,
      legacyUnsharedCwds: unsharedPaths,
    })
    return
  }
  const storedTargets = await input.storage.listHistoryForProject(input.projectId, unsharedPaths)
  const targetMap = new Map<
    string,
    { readonly profileId: string; readonly remoteSessionId: string }
  >()
  for (const item of [...storedTargets, ...liveRemoteRefs]) {
    targetMap.set(`${item.profileId}:${item.remoteSessionId}`, {
      profileId: item.profileId,
      remoteSessionId: item.remoteSessionId,
    })
  }
  const cleanupTargets = [...targetMap.values()]
  for (const item of cleanupTargets) {
    input.historyDebouncer.cancel(item.profileId, item.remoteSessionId)
    input.snapshotDebouncer.cancel(item.profileId, item.remoteSessionId)
  }
  // 先完成必需的本地墓碑与快照清理，失败时保留历史索引以便重试；全部成功后再移除本地历史记录。
  await Promise.all(
    cleanupTargets.map(item =>
      Promise.all([
        input.storage.recordDeleted(item.profileId, item.remoteSessionId),
        input.snapshotStore.remove(item.profileId, item.remoteSessionId),
      ]),
    ),
  )
  await input.storage.removeHistoryForProject(input.projectId, unsharedPaths)
  const profiles = cleanupTargets.length > 0 ? await input.storage.loadProfiles() : []
  await runBounded(cleanupTargets, 4, async item => {
    const profile = profiles.find(entry => entry.id === item.profileId)
    if (profile) await deleteRemoteAcpSession(profile, item.remoteSessionId)
  })
}
