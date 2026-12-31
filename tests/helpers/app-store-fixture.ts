/**
 * WorkspaceStore 核心行为单元测试共享夹具（运行在 Vitest Node 环境）：
 * 提供可编程 Host/Settings 模拟桥、内存存储、会话/工作区/队列/模型/权限夹具工厂与事件序列提取函数，
 * 支撑拆分后的各领域 WorkspaceStore 测试套件复用，不持有外部资源。
 */
import { vi } from 'vitest'

import { WorkspaceStore } from '../../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../../src/renderer/src/platform/contracts.ts'
import type { DesktopHostFrame } from '../../src/shared/host-live.ts'
import type {
  DesktopQueueSnapshot,
  DesktopQueuedMessage,
  DesktopSessionFrame,
} from '../../src/shared/session-live.ts'

const BASE_SETTINGS: DesktopSettings = {
  version: 7,
  revision: 0,
  colorScheme: 'system',
  canvasColorScheme: 'follow-interface',
  fontFamily: 'system',
  fontSize: 13,
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  islandGap: 10,
  accentColor: '#5b6cff',
  canvasTransparency: 0,
  contentScrimOpacity: 0,
  backgrounds: { canvas: null, sidebar: null, content: null },
}

const READY_STATUS: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

const noopSubscribe = () => () => undefined

/** 模型目录夹具，供模型选择与远端刷新测试共享。 */
export const SESSION_MODEL_CATALOG_FIXTURE = {
  default: { provider: '官方', model: 'flash', reasoningEffort: 'high' },
  routableProviders: ['官方'],
  groups: [
    {
      id: '官方',
      name: '官方模型',
      models: [
        {
          id: 'flash',
          name: 'Flash',
          reasoning: {
            efforts: [
              { id: 'high', name: '高' },
              { id: 'max', name: '最大' },
            ],
            defaultEffort: 'high',
          },
        },
      ],
    },
  ],
  failures: [],
}

/** 权限投影夹具（仅含当前值）。 */
export const PERMISSION_PROJECTION_FIXTURE = { currentValue: 'workspace-write' }

/** 权限预设目录夹具。 */
export const PERMISSION_CATALOG_FIXTURE = {
  options: [
    { value: 'workspace-write', name: 'workspace-write', description: '工作区写入' },
    { value: 'danger-full-access', name: 'danger-full-access', description: '完整访问' },
  ],
}

/** WorkspaceStore 测试夹具句柄。 */
export interface WorkspaceStoreHarness {
  readonly bridge: DesktopBridge
  readonly hostCall: ReturnType<typeof vi.fn<DesktopBridge['host']['call']>>
  emitHostStatus(status: HostStatus): void
  emitSessionFrame(frame: DesktopSessionFrame): void
  emitHostFrame(frame: DesktopHostFrame): void
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>
  readonly stored: Map<string, string>
}

/** 构造模拟 DesktopBridge 与内存 Storage；用于驱动真实 WorkspaceStore 实例。 */
export function createStoreHarness(
  call: DesktopBridge['host']['call'],
  initialStorage: Readonly<Record<string, string>> = {},
): WorkspaceStoreHarness {
  const hostCall = vi.fn<DesktopBridge['host']['call']>(call)
  let statusListener: ((status: HostStatus) => void) | undefined
  let sessionListener: ((frame: DesktopSessionFrame) => void) | undefined
  let hostListener: ((frame: DesktopHostFrame) => void) | undefined

  const stored = new Map<string, string>(Object.entries(initialStorage))
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => {
      stored.set(key, value)
    },
  }

  const bridge: DesktopBridge = {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: noopSubscribe,
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopSubscribe,
    host: {
      status: async () => READY_STATUS,
      call: hostCall,
      onStatusChanged: listener => {
        statusListener = listener
        return () => {
          if (statusListener === listener) statusListener = undefined
        }
      },
      onSessionFrame: listener => {
        sessionListener = listener
        return () => {
          if (sessionListener === listener) sessionListener = undefined
        }
      },
      onHostFrame: listener => {
        hostListener = listener
        return () => {
          if (hostListener === listener) hostListener = undefined
        }
      },
    },
    settings: {
      read: async () => BASE_SETTINGS,
      update: async patch => ({ ...BASE_SETTINGS, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => BASE_SETTINGS,
      cancelBackground: async () => undefined,
      clearBackground: async () => BASE_SETTINGS,
      onChanged: noopSubscribe,
      onOpenRequested: noopSubscribe,
    },
  }

  return {
    bridge,
    hostCall,
    emitHostStatus: status => statusListener?.(status),
    emitSessionFrame: frame => sessionListener?.(frame),
    emitHostFrame: frame => hostListener?.(frame),
    storage,
    stored,
  }
}

/** 构造默认的四条测试会话（甲项目两会话、乙项目一会话、无项目一会话）。 */
export function buildInitialSessions(
  firstProjections?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    items: [
      {
        sessionId: '甲-最近',
        updatedAt: 300,
        running: false,
        blank: false,
        cwd: '/work/甲',
        ...(firstProjections === undefined ? {} : { projections: firstProjections }),
      },
      { sessionId: '甲-较早', updatedAt: 250, running: false, blank: false, cwd: '/work/甲' },
      { sessionId: '乙-会话', updatedAt: 200, running: false, blank: false, cwd: '/work/乙' },
      { sessionId: '无项目', updatedAt: 100, running: false, blank: false },
    ],
  }
}

/** 构造包含甲/乙两个 Durable Workspace 的基线响应。 */
export function buildWorkspaceBaseline(
  archivedSessionIds: readonly string[] = [],
): Record<string, unknown> {
  return {
    items: [
      {
        workspaceId: '工作区-甲',
        path: '/work/甲',
        title: '甲项目',
        sessionIds: ['甲-最近', '甲-较早'],
        createdAt: '2026-08-29T16:00:00.000Z',
        updatedAt: '2026-08-30T01:00:00.000Z',
      },
      {
        workspaceId: '工作区-乙',
        path: '/work/乙',
        title: '乙项目',
        sessionIds: ['乙-会话'],
        createdAt: '2026-08-29T16:00:00.000Z',
        updatedAt: '2026-08-30T01:00:00.000Z',
      },
    ],
    archivedSessionIds: [...archivedSessionIds],
  }
}

/** 构造空会话历史页。 */
export function buildEmptyHistory(sessionId: unknown): Record<string, unknown> {
  return { records: [], sessionId }
}

/** 构造单条标准会话事件记录。 */
export function buildEventRecord(type: string, seq: number, time: number, data: unknown) {
  return { type, seq, time, data }
}

/** 提取历史快照对象中全部事件的 seq 序列。 */
export function extractHistorySeqs(historyValue: unknown): number[] {
  if (typeof historyValue !== 'object' || historyValue === null || !('events' in historyValue)) {
    return []
  }
  const events = (historyValue as { events?: unknown }).events
  if (!Array.isArray(events)) return []
  const seqs: number[] = []
  for (const item of events) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'seq' in item &&
      typeof item.seq === 'number'
    ) {
      seqs.push(item.seq)
    }
  }
  return seqs
}

/** 构造可编辑文本类型的排队消息夹具。 */
export function buildQueuedMessage(
  id: string,
  text: string,
  placement: DesktopQueuedMessage['placement'] = 'queued',
): DesktopQueuedMessage {
  return {
    id,
    placement,
    preview: text,
    previewTruncated: false,
    edit: { kind: 'editable-text', text },
  }
}

/** 构造带截断计数推导的会话队列快照。 */
export function buildQueueSnapshot(
  items: readonly DesktopQueuedMessage[],
  totalCount = items.length,
): DesktopQueueSnapshot {
  const omittedCount = Math.max(0, totalCount - items.length)
  return { items, totalCount, omittedCount, truncated: omittedCount > 0 }
}

/** 为测试实例注册对话、文件与终端协同模式及双放置浮岛。 */
export function registerCollaborationModes(store: WorkspaceStore): void {
  store.configureModes(
    [
      { id: 'conversation', mainIslandId: 'conversation', sessionHome: true },
      { id: 'files', mainIslandId: 'files' },
      { id: 'terminal', mainIslandId: 'terminal' },
    ],
    [
      { id: 'conversation', placements: ['main', 'right'] },
      { id: 'files', placements: ['main', 'right'] },
      { id: 'terminal', placements: ['main', 'right'] },
    ],
  )
}
