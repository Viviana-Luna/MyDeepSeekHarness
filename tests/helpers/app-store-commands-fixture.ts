/**
 * WorkspaceStore 斜杠命令与 Skill 目录单元测试共享夹具（运行在 Vitest Node 环境）：
 * 提供可注入 Host/Commands 行为的模拟桌面桥、可控延迟 Promise 以及初始化与切换会话辅助函数。
 */
import { expect, vi } from 'vitest'

import { WorkspaceStore } from '../../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopCommandsApi,
  DesktopSettings,
  HostStatus,
} from '../../src/renderer/src/platform/contracts.ts'
import type { DesktopHostFrame } from '../../src/shared/host-live.ts'
import type { DesktopSessionFrame } from '../../src/shared/session-live.ts'

/** 命令测试共用的默认命令目录样本。 */
export const DEFAULT_HOST_COMMANDS = [{ name: 'compact', description: '压缩当前上下文' }]

/** 命令测试共用的默认 Skill 目录样本。 */
export const DEFAULT_HOST_SKILLS = [
  {
    name: 'review-code',
    description: '审查当前代码',
    modelInvocable: true,
  },
]

const DEFAULT_SETTINGS: DesktopSettings = {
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

const READY_HOST: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

/** 构造默认的双会话列表（会话-A 与 会话-B）。 */
export function buildDefaultSessionsList(): Record<string, unknown> {
  return {
    items: [
      { sessionId: '会话-A', updatedAt: 200, running: false, blank: false, cwd: '/work/A' },
      { sessionId: '会话-B', updatedAt: 100, running: false, blank: false, cwd: '/work/B' },
    ],
  }
}

async function defaultHostHandler(
  operation: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  if (operation === 'listSessions') return buildDefaultSessionsList()
  if (operation === 'loadSessionPage') return { sessionId: payload.sessionId, records: [] }
  if (operation === 'promptSession') return { accepted: true }
  throw new Error(`测试未处理 Host 操作：${operation}`)
}

/** 手动受控 Promise 句柄，用于复现乱序到达与重置竞态。 */
export interface DeferredHandle<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

/** 创建一个可手动 resolve/reject 的 Promise 句柄。 */
export function createDeferred<T>(): DeferredHandle<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 命令与 Skill 目录测试夹具句柄。 */
export interface CommandsStoreHarness {
  readonly bridge: DesktopBridge
  readonly hostCall: ReturnType<typeof vi.fn<DesktopBridge['host']['call']>>
  readonly list: ReturnType<typeof vi.fn<DesktopCommandsApi['list']>>
  readonly listSkills: ReturnType<typeof vi.fn<DesktopCommandsApi['listSkills']>>
  readonly execute: ReturnType<typeof vi.fn<DesktopCommandsApi['execute']>>
  emitSessionFrame(frame: DesktopSessionFrame): void
  emitHostFrame(frame: DesktopHostFrame): void
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>
}

const noopSubscribe = () => () => undefined

/** 构造带可控命令目录、Skill 目录及帧推流能力的模拟 DesktopBridge 夹具。 */
export function createCommandsHarness(
  overrides: {
    readonly call?: DesktopBridge['host']['call']
    readonly list?: DesktopCommandsApi['list']
    readonly listSkills?: DesktopCommandsApi['listSkills']
    readonly execute?: DesktopCommandsApi['execute']
  } = {},
): CommandsStoreHarness {
  let sessionListener: ((frame: DesktopSessionFrame) => void) | undefined
  let hostListener: ((frame: DesktopHostFrame) => void) | undefined

  const hostCall = vi.fn<DesktopBridge['host']['call']>(overrides.call ?? defaultHostHandler)
  const list = vi.fn<DesktopCommandsApi['list']>(
    overrides.list ?? (async () => DEFAULT_HOST_COMMANDS),
  )
  const listSkills = vi.fn<DesktopCommandsApi['listSkills']>(
    overrides.listSkills ?? (async () => DEFAULT_HOST_SKILLS),
  )
  const execute = vi.fn<DesktopCommandsApi['execute']>(
    overrides.execute ??
      (async () => ({
        commandId: '命令-默认',
        result: { kind: 'success', text: '完成' },
      })),
  )

  const backing = new Map<string, string>()
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: key => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value)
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
      status: async () => READY_HOST,
      call: hostCall,
      onStatusChanged: noopSubscribe,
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
      read: async () => DEFAULT_SETTINGS,
      update: async patch => ({ ...DEFAULT_SETTINGS, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => DEFAULT_SETTINGS,
      cancelBackground: async () => undefined,
      clearBackground: async () => DEFAULT_SETTINGS,
      onChanged: noopSubscribe,
      onOpenRequested: noopSubscribe,
    },
    commands: { list, listSkills, execute },
  }

  return {
    bridge,
    hostCall,
    list,
    listSkills,
    execute,
    emitSessionFrame: frame => sessionListener?.(frame),
    emitHostFrame: frame => hostListener?.(frame),
    storage,
  }
}

/** 初始化 WorkspaceStore 并等待默认会话命令目录就绪；调用方须在测试末尾执行 store.dispose()。 */
export async function initializeCommandStore(
  harness: CommandsStoreHarness,
): Promise<WorkspaceStore> {
  const store = new WorkspaceStore(harness.bridge, harness.storage)
  await store.initialize()
  await vi.waitFor(() => {
    expect(store.getSnapshot().sessionCommandDirectory.status).toBe('ready')
  })
  return store
}

/** 切换目标会话并等待其命令目录进入 ready 状态。 */
export async function selectSessionAndWaitDirectory(
  store: WorkspaceStore,
  sessionId: string,
): Promise<void> {
  store.selectSession(sessionId)
  await vi.waitFor(() => {
    expect(store.getSnapshot()).toMatchObject({
      selectedSessionId: sessionId,
      sessionCommandDirectory: { status: 'ready' },
    })
  })
}
