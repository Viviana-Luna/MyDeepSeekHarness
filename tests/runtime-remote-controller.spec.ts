/**
 * Runtime Remote 主进程控制器单元测试（运行在 Vitest Node 进程）：
 * 校验 SSH、Database 与 ACP 参数白名单防线、Runtime 断线重连后基线重订、
 * 取消导航不误断订阅、真正换页与渲染进程崩溃的清理边界、单次调用取消及 ACP 后台保活；
 * 仅使用内存事件桩，全部处理器与监听在每个用例 `finally` 中释放。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installRemoteController } from '../src/main/runtime/remote-controller.ts'
import type {
  MydshRuntimeSupervisor,
  RuntimeState,
} from '../src/main/runtime/runtime-supervisor.ts'

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
)

vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => ipcHandlers.set(channel, handler),
    removeHandler: (channel: string) => ipcHandlers.delete(channel),
  },
}))

const SAMPLE_DIAGNOSTICS = { phase: 'test', attempt: 1, maxAttempts: 1, logs: [] }

const READY_STATE: RuntimeState = {
  kind: 'ready',
  ownership: 'spawned-by-desktop',
  url: 'mydsh-runtime://local/',
  identity: { reportedVersion: 'test' },
  diagnostics: SAMPLE_DIAGNOSTICS,
}

const UNAVAILABLE_STATE: RuntimeState = {
  kind: 'unavailable',
  reason: 'stopped',
  message: '验收断开',
  retryable: true,
  diagnostics: SAMPLE_DIAGNOSTICS,
}

const flushMacrotask = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface FollowAttempt {
  readonly signal: AbortSignal
  readonly item: (value: unknown) => Promise<void>
  readonly reject: (error: Error) => void
}

function createRemoteHarness() {
  let currentState: RuntimeState = READY_STATE
  let destroyed = false
  const stateListeners = new Set<(state: RuntimeState) => void>()
  const pushedFrames: Array<{ id: string; type: string; value?: unknown }> = []
  const followAttempts: FollowAttempt[] = []

  const webContents = Object.assign(new EventEmitter(), {
    send: (_channel: string, frame: { id: string; type: string; value?: unknown }) => {
      pushedFrames.push(frame)
    },
  })
  const hostWindow = {
    get webContents() {
      if (destroyed) throw new Error('Object has been destroyed')
      return webContents
    },
    isDestroyed: () => destroyed,
  } as unknown as BrowserWindow

  const call = vi.fn(async (_endpoint: string, _payload: unknown, _signal?: AbortSignal) => ({
    ok: true,
    value: '一次性操作',
  }))

  const runtime = {
    getState: () => currentState,
    subscribe(listener: (state: RuntimeState) => void) {
      stateListeners.add(listener)
      listener(currentState)
      return () => {
        stateListeners.delete(listener)
      }
    },
    call,
    follow: async (
      _endpoint: string,
      _payload: unknown,
      signal: AbortSignal,
      item: (value: unknown) => Promise<void>,
    ) => {
      await new Promise<void>((_resolve, reject) => {
        followAttempts.push({ signal, item, reject })
        signal.addEventListener(
          'abort',
          () => {
            reject(new Error('本代连接取消'))
          },
          { once: true },
        )
      })
    },
  } as unknown as MydshRuntimeSupervisor

  const dispose = installRemoteController(hostWindow, runtime, () => {})

  const publishState = (nextState: RuntimeState) => {
    currentState = nextState
    for (const listener of stateListeners) {
      listener(nextState)
    }
  }

  const invoke = (method: string, ...args: unknown[]) =>
    ipcHandlers.get(`mydsh:remote:${method}`)!({} as IpcMainInvokeEvent, ...args)

  return {
    webContents,
    call,
    pushedFrames,
    followAttempts,
    stateListeners,
    publishState,
    invoke,
    dispose: (markDestroyed = false) => {
      if (markDestroyed) destroyed = true
      dispose()
    },
  }
}

function createAbortableCallStub(errorMessage?: string) {
  return async (_endpoint: string, _payload: unknown, signal?: AbortSignal) =>
    new Promise<{ ok: boolean; value: string }>((_resolve, reject) => {
      signal!.addEventListener(
        'abort',
        () => {
          reject(errorMessage === undefined ? signal!.reason : new Error(errorMessage))
        },
        { once: true },
      )
    })
}

afterEach(() => {
  ipcHandlers.clear()
})

describe('Runtime Remote 主进程桥接控制器', () => {
  it('在主进程边界拦截 SSH、Database 与 ACP 的非法字段、越权参数与危险配置', async () => {
    const harness = createRemoteHarness()
    const validSessionId = '11111111-1111-4111-8111-111111111111'
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const baseSshSave = {
      id: null,
      revision: null,
      name: '生产主机',
      host: '10.0.0.2',
      port: 22,
      username: 'ops',
      auth: 'password',
      environment: '生产',
      projectId: null,
      disabled: false,
      password: 'secret',
    }

    try {
      await expect(
        harness.invoke('call', 'mydshSsh/status', { windowToken: '伪造窗口身份' }),
      ).rejects.toThrow('不在允许范围')
      await expect(
        harness.invoke('call', 'mydshSsh/input', { id: '../其他终端', data: '输入' }),
      ).rejects.toThrow('标识无效')
      await expect(
        harness.invoke('call', 'mydshSsh/save', {
          request: {
            ...baseSshSave,
            agentAccess: {
              enabled: true,
              mode: 'standard',
              allowSudo: false,
              allowedPaths: ['relative/path'],
            },
          },
        }),
      ).rejects.toThrow('绝对 POSIX 路径')
      await expect(
        harness.invoke('call', 'mydshSsh/save', {
          request: {
            ...baseSshSave,
            agentAccess: { enabled: true, mode: 'root-all', allowSudo: false, allowedPaths: [] },
          },
        }),
      ).rejects.toThrow('SSH 模型访问策略')

      await expect(
        harness.invoke('call', 'mydshDatabase/save', {
          request: {
            id: null,
            revision: null,
            name: '生产只读',
            host: '127.0.0.1',
            port: 3306,
            username: 'reader',
            database: 'orders',
            tlsEnabled: false,
            tlsServerName: '',
            tlsCa: '',
            sshConnectionId: null,
            environment: '生产',
            projectId: null,
            disabled: false,
            password: 'secret',
            agentAccess: {
              enabled: true,
              mode: 'readonly',
              tableRules: [{ schema: 'mysql', table: '*', select: true }],
            },
          },
        }),
      ).rejects.toThrow('权限开关字段')
      await expect(
        harness.invoke('call', 'mydshDatabase/grants', {
          sessionId: '测试会话',
          windowToken: '伪造身份',
        }),
      ).rejects.toThrow('不在允许范围')

      await expect(
        harness.invoke('call', 'mydshAcp/status', { windowToken: '伪造窗口身份' }),
      ).rejects.toThrow('不在允许范围')
      await expect(
        harness.invoke('call', 'mydshAcp/setEnabled', { enabled: 'yes' }),
      ).rejects.toThrow('启用开关参数无效')
      await expect(
        harness.invoke('call', 'mydshAcp/prompt', { sessionId: '../bad', text: '测试消息' }),
      ).rejects.toThrow('标识无效')
      await expect(
        harness.invoke('call', 'mydshAcp/prompt', {
          sessionId: validSessionId,
          text: '   ',
          images: [],
        }),
      ).rejects.toThrow('消息内容为空')
      await expect(
        harness.invoke('call', 'mydshAcp/prompt', {
          sessionId: validSessionId,
          text: '',
          images: [
            {
              name: 'clip.png',
              mediaType: 'image/png',
              base64: validPng.toString('base64'),
              bytes: validPng.byteLength,
              extra: true,
            },
          ],
        }),
      ).rejects.toThrow('图片附件字段')
      await expect(
        harness.invoke('call', 'mydshAcp/prompt', {
          sessionId: validSessionId,
          text: '',
          images: [
            {
              name: 'clip.png',
              mediaType: 'image/png',
              base64: validPng.toString('base64'),
              bytes: validPng.byteLength,
            },
          ],
        }),
      ).resolves.toBe('一次性操作')

      await expect(
        harness.invoke('call', 'mydshAcp/probeProfile', { profileId: '../bad' }),
      ).rejects.toThrow('配置标识无效')
      await expect(
        harness.invoke('call', 'mydshAcp/probeProfile', { profileId: 'a:b' }),
      ).rejects.toThrow('配置标识无效')
      await expect(
        harness.invoke('call', 'mydshAcp/probeProfile', { profileId: 'claude-code' }),
      ).resolves.toBe('一次性操作')

      await expect(
        harness.invoke('call', 'mydshAcp/setThoughtLevel', {
          sessionId: validSessionId,
          thoughtLevelId: '',
        }),
      ).rejects.toThrow('推理强度标识无效')
      await expect(
        harness.invoke('call', 'mydshAcp/setTurbo', { sessionId: validSessionId, enabled: 'yes' }),
      ).rejects.toThrow('启用开关参数无效')
      await expect(
        harness.invoke('call', 'mydshAcp/setTurbo', { sessionId: validSessionId, enabled: true }),
      ).resolves.toBe('一次性操作')

      await expect(
        harness.invoke('call', 'mydshAcp/deleteSession', {
          request: { profileId: 'builtin-antigravity', sessionId: null, remoteSessionId: null },
        }),
      ).rejects.toThrow('至少需要提供')
      await expect(
        harness.invoke('call', 'mydshAcp/saveProfile', {
          request: {
            id: null,
            revision: null,
            name: '危险引擎',
            command: 'agy',
            args: ['acp', '--dangerously-skip-permissions'],
            sandbox: false,
            defaultDomains: ['database'],
            disabled: false,
          },
        }),
      ).rejects.toThrow('跳过权限')
      await expect(
        harness.invoke('call', 'mydshAcp/createSession', {
          request: {
            profileId: 'builtin-antigravity',
            projectId: 'project-1',
            workspaceId: null,
            enabledDomains: ['plugin'],
          },
        }),
      ).rejects.toThrow('外围工具域')
    } finally {
      harness.dispose()
    }
  })

  it('Runtime 恢复重订基线、取消导航保留流、真换页与崩溃释放调用及监听并防重用调用标识', async () => {
    const harness = createRemoteHarness()

    try {
      harness.invoke('follow', '1', 'workspaceFiles/changes', {})
      await harness.followAttempts[0]!.item('第一代基线')
      await harness.invoke('call', 'workspaceFiles/list', {})

      harness.publishState(UNAVAILABLE_STATE)
      expect(harness.followAttempts[0]!.signal.aborted).toBe(true)
      await flushMacrotask()
      expect(harness.pushedFrames.map(frame => frame.type)).toEqual(['item'])

      harness.publishState(READY_STATE)
      await harness.followAttempts[1]!.item('第二代基线')
      expect(harness.pushedFrames.map(frame => frame.value)).toEqual(['第一代基线', '第二代基线'])
      expect(harness.call).toHaveBeenCalledOnce()

      harness.invoke('cancel', '1')
      harness.publishState(UNAVAILABLE_STATE)
      harness.publishState(READY_STATE)
      expect(harness.followAttempts).toHaveLength(2)

      // 仅收到被拦截的外链 did-start-navigation 时不断流；真正 did-navigate 才终止当前代订阅与请求。
      harness.invoke('follow', '1', 'workspaceFiles/changes', {})
      harness.call.mockImplementationOnce(createAbortableCallStub('页面已换页'))
      const navAbortedCall = expect(
        harness.invoke('call', 'workspaceFiles/list', {}),
      ).rejects.toThrow('页面已换页')

      harness.webContents.emit(
        'did-start-navigation',
        {},
        'mailto:review@example.invalid',
        false,
        true,
      )
      expect(harness.followAttempts[2]!.signal.aborted).toBe(false)
      expect(harness.call.mock.calls.at(-1)?.[2]?.aborted).toBe(false)
      await harness.followAttempts[2]!.item('取消导航后仍有输出')
      expect(harness.pushedFrames.at(-1)?.value).toBe('取消导航后仍有输出')

      harness.webContents.emit('did-navigate', {}, 'mydsh://page/')
      await navAbortedCall
      expect(harness.followAttempts[2]!.signal.aborted).toBe(true)
      harness.publishState(UNAVAILABLE_STATE)
      harness.publishState(READY_STATE)
      expect(harness.followAttempts).toHaveLength(3)

      // 业务异常结束订阅后推送 error 帧且不再自动重连。
      harness.invoke('follow', '1', 'workspaceFiles/changes', {})
      harness.followAttempts[3]!.reject(new Error('真正业务错误'))
      await flushMacrotask()
      expect(harness.pushedFrames.at(-1)?.type).toBe('error')
      harness.publishState(UNAVAILABLE_STATE)
      harness.publishState(READY_STATE)
      expect(harness.followAttempts).toHaveLength(4)

      // 单次调用支持按 callId 取消，已取消 ID 在页面未重置前禁止复用来防范竞争。
      harness.call.mockImplementationOnce(createAbortableCallStub())
      const manualCancel = expect(
        harness.invoke('call', 'workspaceFiles/list', {}, '1'),
      ).rejects.toThrow('单次 Remote 调用已取消')
      harness.invoke('cancel-call', '1')
      await manualCancel
      await expect(harness.invoke('call', 'workspaceFiles/list', {}, '1')).rejects.toThrow(
        '已经使用',
      )

      // 渲染进程崩溃后释放全部在途请求并复位已用 ID 表。
      harness.call.mockImplementationOnce(createAbortableCallStub('页面已释放'))
      const crashCancel = expect(
        harness.invoke('call', 'workspaceFiles/list', {}, '2'),
      ).rejects.toThrow('页面已释放')
      harness.invoke('cancel-call', '1')
      expect(harness.call.mock.calls.at(-1)?.[2]?.aborted).toBe(false)
      harness.webContents.emit('render-process-gone', {}, {})
      await crashCancel
      await expect(harness.invoke('call', 'workspaceFiles/list', {}, '1')).resolves.toBe(
        '一次性操作',
      )
    } finally {
      harness.dispose(true)
    }

    expect(harness.stateListeners.size).toBe(0)
    expect(harness.webContents.listenerCount('did-navigate')).toBe(0)
    expect(harness.webContents.listenerCount('render-process-gone')).toBe(0)
    expect(ipcHandlers.size).toBe(0)
  })

  it('页面换页或崩溃仅关闭 SSH 连接与旧订阅而不终止 ACP 后台会话，直到窗口销毁才统一释放', async () => {
    const harness = createRemoteHarness()

    try {
      await harness.invoke('call', 'mydshSsh/status', {})
      await harness.invoke('call', 'mydshAcp/status', {})
      harness.invoke('follow', '1', 'mydshAcp/events', {
        sessionId: '11111111-1111-1111-1111-111111111111',
      })

      harness.webContents.emit('did-navigate', {}, 'mydsh://page/')
      expect(harness.followAttempts[0]?.signal.aborted).toBe(true)
      expect(harness.call.mock.calls.map(args => args[0])).toContain('mydshSsh/closeAll')
      expect(harness.call.mock.calls.map(args => args[0])).not.toContain('mydshAcp/closeAll')

      harness.webContents.emit('render-process-gone', {}, {})
      expect(harness.call.mock.calls.map(args => args[0])).not.toContain('mydshAcp/closeAll')
    } finally {
      harness.dispose()
    }

    expect(harness.call.mock.calls.map(args => args[0])).toContain('mydshAcp/closeAll')
    expect(harness.webContents.listenerCount('did-navigate')).toBe(0)
    expect(harness.webContents.listenerCount('render-process-gone')).toBe(0)
  })
})
