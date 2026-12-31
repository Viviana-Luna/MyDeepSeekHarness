/**
 * 跨引擎会话 ID 引用、预算裁剪提取与主进程交接控制器回归测试：
 * - 验证原生与 ACP Session ID 解析、规范 `@` 提及编码与裸贴 ID 提取；
 * - 验证原生事件流与 ACP 时间轴的 Plan 提取、字节预算裁剪及 Orca 风格交接提示词装配；
 * - 验证 `installSessionHandoffController` 校验 sender 与参数边界并在销毁时完整移除处理器。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assembleHandoffPromptMarkdown,
  DESKTOP_SESSION_HANDOFF_CHANNELS,
  extractDesktopSessionMentions,
  formatAcpSessionRefId,
  formatDesktopSessionMention,
  parseDesktopHandoffBuildRequest,
  parseUnifiedSessionRef,
  renderBoundedSessionContextMarkdown,
} from '../src/shared/session-handoff.ts'
import {
  buildAcpSessionSnapshotRead,
  buildNativeSessionSnapshotRead,
  readNativeSessionLog,
  type NativeSessionPersistenceView,
} from '../packages/desktop-services/src/session-handoff-extract.ts'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocked.handlers.delete(channel)
    },
  },
}))

import { installSessionHandoffController } from '../src/main/sessions/session-handoff-controller.ts'
import type { MydshRuntimeSupervisor } from '../src/main/runtime/runtime-supervisor.ts'

beforeEach(() => {
  mocked.handlers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('跨引擎会话引用标识与提及提取', () => {
  it('正确格式化与解析原生及 ACP 稳定 Session ID，并提取混合提及与裸贴 ID', () => {
    expect(
      formatAcpSessionRefId({
        profileId: 'builtin-antigravity',
        remoteSessionId: 'remote-abc',
        liveSessionId: 'live-1',
      }),
    ).toBe('acp:builtin-antigravity:remote-abc')
    expect(
      formatAcpSessionRefId({
        profileId: 'claude',
        remoteSessionId: null,
        liveSessionId: 'live-2',
      }),
    ).toBe('acp-live:live-2')

    expect(parseUnifiedSessionRef('session-123')).toEqual({
      kind: 'native',
      sessionId: 'session-123',
    })
    expect(parseUnifiedSessionRef('acp:antigravity:rem-9')).toEqual({
      kind: 'acp',
      profileId: 'antigravity',
      remoteSessionId: 'rem-9',
    })
    expect(parseUnifiedSessionRef('acp-live:live-9')).toEqual({
      kind: 'acp-live',
      liveSessionId: 'live-9',
    })
    expect(parseUnifiedSessionRef('acp:missing-remote')).toBeNull()

    const nativeMention = formatDesktopSessionMention({
      refId: 'sess-native-1',
      kind: 'native',
      label: '后端接口重构',
    })
    const acpMention = formatDesktopSessionMention({
      refId: 'acp:claude:r-77',
      kind: 'acp',
      label: '样式评审',
    })
    const combined = `参考 ${nativeMention} 与 ${acpMention}，另外也看下 acp:codex:task-88 的结论。`
    const extracted = extractDesktopSessionMentions(combined)
    expect(extracted.mentions).toEqual([
      { refId: 'sess-native-1', kind: 'native', label: '后端接口重构' },
      { refId: 'acp:claude:r-77', kind: 'acp', label: '样式评审' },
      { refId: 'acp:codex:task-88', kind: 'acp', label: 'acp:codex:task-88' },
    ])
    expect(extracted.text).toContain('@后端接口重构')
    expect(extracted.text).toContain('@样式评审')
  })

  it('从原生事件与 ACP 时间轴提取 Plan、工具列表并按字节预算裁剪与装配交接提示词', () => {
    const nativeSnap = buildNativeSessionSnapshotRead({
      sessionId: 'sess-1',
      title: '支付模块重构',
      cwd: 'E:/Projects/Pay',
      updatedAt: 2000,
      surfaceEvents: [],
      rawEvents: [
        {
          type: 'user/message',
          time: 1000,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '把旧结算拆成服务层' }],
          },
        },
        {
          type: 'tool/call',
          time: 1100,
          data: {
            name: 'update_plan',
            arguments: JSON.stringify({ plan: '1. 拆服务\n2. 补测试' }),
          },
        },
        {
          type: 'assistant/message',
          time: 1200,
          data: { message: { content: [{ type: 'text', text: '已完成第一步拆分。' }] } },
        },
      ],
    })
    expect(nativeSnap.planMarkdown).toBe('1. 拆服务\n2. 补测试')
    expect(nativeSnap.turns).toHaveLength(2)
    expect(nativeSnap.turns[1]?.tools).toEqual(['update_plan'])

    const acpSnap = buildAcpSessionSnapshotRead({
      refId: 'acp:antigravity:r1',
      title: '前端排查',
      cwd: 'E:/Projects/Web',
      profileName: 'Antigravity',
      updatedAt: 3000,
      timeline: [
        { kind: 'user', text: '排查白屏', createdAt: 1 },
        { kind: 'plan', entries: [{ content: '检查构建产物', status: 'completed' }] },
        { kind: 'tool', title: 'bash', createdAt: 2 },
        { kind: 'assistant', text: '发现缺少 polyfill。', createdAt: 3 },
      ],
    })
    expect(acpSnap.planMarkdown).toContain('[x] 检查构建产物')
    expect(acpSnap.turns[1]?.tools).toEqual(['bash'])

    const contextBlock = renderBoundedSessionContextMarkdown([nativeSnap, acpSnap])
    expect(contextBlock).toContain('<referenced-sessions>')
    expect(contextBlock).toContain('支付模块重构')
    expect(contextBlock).toContain('Antigravity')

    const handoff = assembleHandoffPromptMarkdown({
      snapshot: nativeSnap,
      elements: {
        includeSummary: true,
        includeRecentTurns: true,
        recentTurnCount: 8,
        includePlan: true,
        includeGitDiff: true,
        includeSourceRef: true,
      },
      gitDiff: 'diff --git a/a.ts b/a.ts\n+export const ok = true',
      instructions: '请继续完成第 2 步单元测试',
    })
    expect(handoff.hasPlan).toBe(true)
    expect(handoff.hasGitDiff).toBe(true)
    expect(handoff.prompt).toContain('sess-1')
    expect(handoff.prompt).toContain('1. 拆服务')
    expect(handoff.prompt).toContain('export const ok = true')
    expect(handoff.prompt).toContain('请继续完成第 2 步单元测试')
  })

  it('校验交接请求参数边界', () => {
    expect(() =>
      parseDesktopHandoffBuildRequest({
        sourceRefId: 'acp:bad-without-remote',
        elements: { includeSummary: true },
      }),
    ).toThrow('源会话标识无效')
    const parsed = parseDesktopHandoffBuildRequest({
      sourceRefId: 'sess-1',
      elements: { includeSummary: true, includeRecentTurns: true, recentTurnCount: 16 },
      instructions: '  继续执行  ',
    })
    expect(parsed.elements.recentTurnCount).toBe(16)
    expect(parsed.instructions).toBe('继续执行')
  })
})

describe('主进程 installSessionHandoffController 路由与释放', () => {
  it('校验 sender 与参数、转发 Runtime 调用并在 dispose 后移除全部 IPC 处理器', async () => {
    const win = Object.assign(new EventEmitter(), {
      webContents: { id: 1 },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const runtimeCall = vi.fn(async (endpoint: string) => {
      if (endpoint === 'mydshSessionHandoff/listCandidates') return { ok: true, value: [] }
      if (endpoint === 'mydshSessionHandoff/readSnapshot') {
        return { ok: true, value: { refId: 'sess-1', kind: 'native', title: '测试', turns: [] } }
      }
      if (endpoint === 'mydshSessionHandoff/buildHandoffPrompt') {
        return { ok: true, value: { prompt: '# 交接', bytes: 8 } }
      }
      return { ok: false, error: { message: '未知接口' } }
    })
    const runtime = { call: runtimeCall } as unknown as MydshRuntimeSupervisor
    const assertSender = vi.fn()
    const controller = installSessionHandoffController({
      window: win,
      runtime,
      assertSender,
    })

    const fakeEvent = {} as IpcMainInvokeEvent
    const listHandler = mocked.handlers.get(DESKTOP_SESSION_HANDOFF_CHANNELS.listCandidates)!
    const readHandler = mocked.handlers.get(DESKTOP_SESSION_HANDOFF_CHANNELS.readSnapshot)!
    const buildHandler = mocked.handlers.get(DESKTOP_SESSION_HANDOFF_CHANNELS.buildHandoff)!

    expect(await listHandler(fakeEvent, '重构', 'sess-self', 'E:/Demo')).toEqual([])
    expect(await readHandler(fakeEvent, 'sess-1', { maxTurns: 6 })).toMatchObject({
      refId: 'sess-1',
    })
    expect(
      await buildHandler(fakeEvent, {
        sourceRefId: 'sess-1',
        elements: { includeSummary: true, includeRecentTurns: true, recentTurnCount: 8 },
      }),
    ).toEqual({ prompt: '# 交接', bytes: 8 })
    await expect(readHandler(fakeEvent, '')).rejects.toThrow('目标会话标识无效')

    controller.dispose()
    expect(mocked.handlers.size).toBe(0)
  })
})

describe('原生会话日志读取 readNativeSessionLog 与降级', () => {
  const sampleSessionId = 'session-native-1'
  const sampleHeader = {
    id: 'session-native-1',
    cwd: '/workspace/demo',
    createdAt: 1_700_000_000_000,
  }
  const sampleRawEvents = [
    {
      type: 'user/message',
      time: 100,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '审查未提交代码' }] },
    },
    {
      type: 'tool/call',
      time: 110,
      data: { name: 'update_plan', arguments: JSON.stringify({ plan: '1. 检查 diff\n2. 跑测试' }) },
    },
    {
      type: 'assistant/message',
      time: 120,
      data: { message: { content: [{ type: 'text', text: '发现了一处空指针风险。' }] } },
    },
  ]
  const sampleSurfaceEvents = [sampleRawEvents[0]!, sampleRawEvents[2]!]

  it('优先通过 sessionQuery.readSession 读取完整日志与 Plan，不依赖不存在的 persistence.read', async () => {
    const readSession = vi.fn(async () => ({ session: sampleHeader, events: sampleRawEvents }))
    const readSurface = vi.fn(async () => ({ session: sampleHeader, events: sampleSurfaceEvents }))
    const persistenceOpen = vi.fn()
    const persistence: NativeSessionPersistenceView = { open: persistenceOpen }

    const loaded = await readNativeSessionLog({
      sessionQuery: { listSessions: vi.fn(async () => []), readSession, readSurface },
      persistence,
      sessionId: sampleSessionId,
    })
    const snapshot = buildNativeSessionSnapshotRead({
      sessionId: loaded.session.id,
      title: '审查未提交代码',
      ...(loaded.session.cwd ? { cwd: loaded.session.cwd } : {}),
      updatedAt: loaded.session.createdAt ?? 0,
      surfaceEvents: loaded.surfaceEvents,
      ...(loaded.rawEvents ? { rawEvents: loaded.rawEvents } : {}),
      options: { maxTurns: 8, includePlan: true },
    })

    expect(readSession).toHaveBeenCalledTimes(1)
    expect(readSurface).not.toHaveBeenCalled()
    expect(persistenceOpen).not.toHaveBeenCalled()
    expect(snapshot.planMarkdown).toBe('1. 检查 diff\n2. 跑测试')
    expect(snapshot.turns[1]?.tools).toEqual(['update_plan'])
  })

  it('readSession 失败时回退 readSurface 并按 SessionHandle 协议读取持久层且关闭句柄', async () => {
    const closeHandle = vi.fn(async () => undefined)
    const readHandle = vi.fn(async () => ({ events: sampleRawEvents }))
    const persistenceOpen = vi.fn(async () => ({ read: readHandle, close: closeHandle }))
    const readSession = vi.fn(async () => {
      throw new Error('日志校验失败')
    })
    const readSurface = vi.fn(async () => ({ session: sampleHeader, events: sampleSurfaceEvents }))

    const loaded = await readNativeSessionLog({
      sessionQuery: { listSessions: vi.fn(async () => []), readSession, readSurface },
      persistence: { open: persistenceOpen },
      sessionId: sampleSessionId,
    })
    const snapshot = buildNativeSessionSnapshotRead({
      sessionId: loaded.session.id,
      title: '审查未提交代码',
      updatedAt: loaded.session.createdAt ?? 0,
      surfaceEvents: loaded.surfaceEvents,
      ...(loaded.rawEvents ? { rawEvents: loaded.rawEvents } : {}),
      options: { maxTurns: 8, includePlan: true },
    })

    expect(readSurface).toHaveBeenCalledTimes(1)
    expect(persistenceOpen).toHaveBeenCalledWith(sampleSessionId, 'read')
    expect(readHandle).toHaveBeenCalledTimes(1)
    expect(closeHandle).toHaveBeenCalledTimes(1)
    expect(snapshot.planMarkdown).toBe('1. 检查 diff\n2. 跑测试')
    expect(snapshot.turns[1]?.tools).toEqual(['update_plan'])
  })

  it('持久层句柄读取失败时仍关闭句柄并降级返回 surface 对话内容', async () => {
    const closeHandle = vi.fn(async () => undefined)
    const persistenceOpen = vi.fn(async () => ({
      read: vi.fn(async () => {
        throw new Error('磁盘 I/O 失败')
      }),
      close: closeHandle,
    }))
    const readSurface = vi.fn(async () => ({ session: sampleHeader, events: sampleSurfaceEvents }))

    const loaded = await readNativeSessionLog({
      sessionQuery: { listSessions: vi.fn(async () => []), readSurface },
      persistence: { open: persistenceOpen },
      sessionId: sampleSessionId,
    })
    const snapshot = buildNativeSessionSnapshotRead({
      sessionId: loaded.session.id,
      title: '审查未提交代码',
      updatedAt: loaded.session.createdAt ?? 0,
      surfaceEvents: loaded.surfaceEvents,
      ...(loaded.rawEvents ? { rawEvents: loaded.rawEvents } : {}),
      options: { maxTurns: 8, includePlan: true },
    })

    expect(closeHandle).toHaveBeenCalledTimes(1)
    expect(snapshot.turns).toHaveLength(2)
    expect(snapshot.turns[0]?.text).toBe('审查未提交代码')
    expect(snapshot.planMarkdown).toBeUndefined()
  })

  it('源会话不存在时正常向上抛出查询异常', async () => {
    await expect(
      readNativeSessionLog({
        sessionQuery: {
          listSessions: vi.fn(async () => []),
          readSession: vi.fn(async () => {
            throw new Error('未找到会话')
          }),
          readSurface: vi.fn(async () => {
            throw new Error('未找到会话')
          }),
        },
        persistence: undefined,
        sessionId: 'session-missing',
      }),
    ).rejects.toThrow('未找到会话')
  })
})
