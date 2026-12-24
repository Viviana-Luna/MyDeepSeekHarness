/**
 * ACP 活动会话按需订阅存储：将高频流式时间轴状态从顶层 React Context 剥离，
 * 支持单会话粒度订阅（仅重渲染当前活动会话面板）与侧栏/标签轻量元数据订阅（流式文本期间零重渲染）。
 * 运行在 renderer；纯内存订阅器，随 `AcpProvider` 生命周期销毁。
 */
import type {
  AcpLiveSessionState,
  AcpPermissionRequest,
  AcpSessionStatus,
  AcpSessionSummary,
  AcpTimelineItem,
} from './acp-types.ts'

/** 侧栏、顶栏工作标签与项目选择器预览所需的轻量 ACP 活动会话元数据（不含高频时间轴与用量读数）。 */
export interface AcpLiveSessionMeta {
  readonly id: string
  readonly remoteSessionId: string | null
  readonly profileId: string
  readonly profileName: string
  readonly projectId: string
  readonly cwd: string
  readonly title: string
  readonly status: AcpSessionStatus
  readonly running: boolean
  readonly unread: boolean
  readonly updatedAt: number
  readonly pendingPermissionCount?: number
  readonly pendingInteractionCount?: number
  readonly firstPendingPermission?: AcpPermissionRequest | undefined
  readonly phaseLabel?: string | null
}

type Listener = () => void

function deriveAcpPhaseLabel(entry: AcpLiveSessionState): string | null {
  const firstPerm = entry.pendingPermissions[0]
  if (firstPerm !== undefined) return `待审批：${firstPerm.title || '权限请求'}`
  if (entry.pendingInteractions.length > 0) return '等待人工确认…'
  if (entry.summary.status === 'error') return '运行出错'
  if (entry.summary.status === 'starting') return '正在连接引擎…'
  const running = entry.summary.status === 'running'
  const last = entry.timeline.at(-1) as AcpTimelineItem | undefined
  if (running) {
    if (last?.kind === 'tool' && (last.status === 'running' || last.status === 'pending')) {
      return `执行 ${last.title || last.toolName || '工具'}…`
    }
    if (last?.kind === 'thought') return '正在思考…'
    if (last?.kind === 'assistant' && last.streaming) return '正在生成回复…'
    return '处理中…'
  }
  if (entry.unread) return '有新回复'
  return null
}

function toSessionMeta(entry: AcpLiveSessionState): AcpLiveSessionMeta {
  const { summary, unread } = entry
  const firstPendingPermission = entry.pendingPermissions[0]
  return {
    id: summary.id,
    remoteSessionId: summary.remoteSessionId,
    profileId: summary.profileId,
    profileName: summary.profileName,
    projectId: summary.projectId,
    cwd: summary.cwd,
    title: summary.title,
    status: summary.status,
    running: summary.status === 'running' || summary.status === 'starting',
    unread,
    updatedAt: summary.updatedAt,
    pendingPermissionCount: entry.pendingPermissions.length,
    pendingInteractionCount: entry.pendingInteractions.length,
    ...(firstPendingPermission === undefined ? {} : { firstPendingPermission }),
    phaseLabel: deriveAcpPhaseLabel(entry),
  }
}

function isSameSessionMeta(left: AcpLiveSessionMeta, right: AcpLiveSessionMeta): boolean {
  if (
    left.id !== right.id ||
    left.remoteSessionId !== right.remoteSessionId ||
    left.profileId !== right.profileId ||
    left.profileName !== right.profileName ||
    left.projectId !== right.projectId ||
    left.cwd !== right.cwd ||
    left.title !== right.title ||
    left.status !== right.status ||
    left.running !== right.running ||
    left.unread !== right.unread ||
    (left.pendingPermissionCount ?? 0) !== (right.pendingPermissionCount ?? 0) ||
    (left.pendingInteractionCount ?? 0) !== (right.pendingInteractionCount ?? 0) ||
    left.firstPendingPermission?.requestId !== right.firstPendingPermission?.requestId ||
    (left.phaseLabel ?? null) !== (right.phaseLabel ?? null)
  ) {
    return false
  }
  // 运行中侧栏与标签只展示“进行中”，忽略后台用量更新顺带递增的 updatedAt，避免侧栏频繁重排。
  return left.running || left.updatedAt === right.updatedAt
}

function isSameMetaList(
  previous: readonly AcpLiveSessionMeta[],
  next: readonly AcpLiveSessionMeta[],
): boolean {
  if (previous.length !== next.length) return false
  return previous.every((item, index) => isSameSessionMeta(item, next[index]!))
}

/**
 * 面向 `useSyncExternalStore` 的 ACP 活动会话外部存储。
 * 写操作只通知真正发生变化的 `sessionId` 监听器；侧栏/顶栏元数据仅在标题、状态、未读或顺序变化时广播。
 */
export class AcpSessionStore {
  private sessions: Record<string, AcpLiveSessionState> = {}
  private order: readonly string[] = []
  private metaSnapshot: readonly AcpLiveSessionMeta[] = []
  private readonly sessionListeners = new Map<string, Set<Listener>>()
  private readonly metaListeners = new Set<Listener>()

  /** 读取当前全部活动会话映射的只读视图（供动作回调和作用域匹配使用）。 */
  getAll(): Readonly<Record<string, AcpLiveSessionState>> {
    return this.sessions
  }

  /** 读取指定活动会话的当前状态快照；不存在时返回 `undefined`。 */
  getSession(sessionId: string): AcpLiveSessionState | undefined {
    return this.sessions[sessionId]
  }

  /** 读取当前按打开顺序排列的轻量元数据列表（无实质变更时保持原数组引用）。 */
  getMetaList(): readonly AcpLiveSessionMeta[] {
    return this.metaSnapshot
  }

  /** 订阅单个活动会话的状态变化；返回取消订阅函数。 */
  subscribeSession(sessionId: string, listener: Listener): () => void {
    let group = this.sessionListeners.get(sessionId)
    if (!group) {
      group = new Set()
      this.sessionListeners.set(sessionId, group)
    }
    group.add(listener)
    return () => {
      const current = this.sessionListeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.sessionListeners.delete(sessionId)
    }
  }

  /** 订阅侧栏与顶栏标签所需的轻量元数据变化；返回取消订阅函数。 */
  subscribeMeta(listener: Listener): () => void {
    this.metaListeners.add(listener)
    return () => {
      this.metaListeners.delete(listener)
    }
  }

  /** 同步会话显示顺序，并在顺序改变时刷新侧栏与标签元数据快照。 */
  setOrder(nextOrder: readonly string[]): void {
    if (
      this.order.length === nextOrder.length &&
      this.order.every((id, index) => id === nextOrder[index])
    ) {
      return
    }
    this.order = nextOrder
    this.syncMetaAndNotify()
  }

  /** 整批替换活动会话映射（如状态同步或全部关闭），仅通知受影响的会话与元数据订阅者。 */
  replaceAll(
    updater: (
      previous: Readonly<Record<string, AcpLiveSessionState>>,
    ) => Record<string, AcpLiveSessionState>,
  ): void {
    const previous = this.sessions
    const next = updater(previous)
    if (next === previous) return
    this.sessions = next
    const changedIds = new Set<string>()
    for (const id of Object.keys(previous)) {
      if (previous[id] !== next[id]) changedIds.add(id)
    }
    for (const id of Object.keys(next)) {
      if (previous[id] !== next[id]) changedIds.add(id)
    }
    for (const id of changedIds) this.notifySession(id)
    if (changedIds.size > 0) this.syncMetaAndNotify()
  }

  /** 原地更新单个活动会话，仅通知该会话订阅者并在元数据变化时同步广播。 */
  updateSession(
    sessionId: string,
    updater: (current: AcpLiveSessionState | undefined) => AcpLiveSessionState | undefined,
  ): void {
    const previous = this.sessions[sessionId]
    const next = updater(previous)
    if (next === previous) return
    if (next === undefined) {
      if (!(sessionId in this.sessions)) return
      const copy = { ...this.sessions }
      delete copy[sessionId]
      this.sessions = copy
    } else {
      this.sessions = { ...this.sessions, [sessionId]: next }
    }
    this.notifySession(sessionId)
    this.syncMetaAndNotify()
  }

  /** 仅更新指定会话摘要字段，避免多余的对象构造与无关订阅刷新。 */
  patchSummary(sessionId: string, summary: AcpSessionSummary): void {
    this.updateSession(sessionId, current => (current ? { ...current, summary } : current))
  }

  private notifySession(sessionId: string): void {
    const listeners = this.sessionListeners.get(sessionId)
    if (!listeners) return
    for (const listener of listeners) listener()
  }

  private syncMetaAndNotify(): void {
    const nextMeta: AcpLiveSessionMeta[] = []
    for (const id of this.order) {
      const entry = this.sessions[id]
      if (entry) nextMeta.push(toSessionMeta(entry))
    }
    if (isSameMetaList(this.metaSnapshot, nextMeta)) return
    this.metaSnapshot = nextMeta
    for (const listener of this.metaListeners) listener()
  }
}
