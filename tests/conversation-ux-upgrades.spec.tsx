// @vitest-environment jsdom
/**
 * 对话交互四项体验升级回归测试：
 * 1. 乐观用户气泡零延迟上屏、失败回滚与本地图片预览缓存无闪烁交接；
 * 2. 自动上下文压缩与 `/compact` 统一投影为 Codex/GPT 风格独立时间线气泡；
 * 3. Native 失败轮次零重复续跑（`continuation` + 校验器放行 + 前端回退）与一键重试按钮；
 * 4. ACP 失败提示行一键重试按钮。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { continuationProjectionDefinition } from '../packages/api/session-controller/src/continuation.ts'
import { parsePromptSessionArgument } from '../src/main/host/host-payload-validators.ts'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { CompactionCard } from '../src/renderer/src/features/conversation/CompactionCard.tsx'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import { SessionImage } from '../src/renderer/src/features/conversation/SessionImage.tsx'
import {
  clearSessionImagePreviewCache,
  readCachedSessionImagePreview,
} from '../src/renderer/src/features/conversation/session-image-cache.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import { projectConversation } from '../src/shared/session-projection.ts'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII='

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createStoreHarness(options?: {
  readonly promptHandler?: (payload: unknown) => Promise<unknown>
}) {
  let onSessionFrame: ((frame: unknown) => void) | undefined
  const hostCall = vi.fn(async (method: string, payload?: unknown) => {
    if (method === 'listSessions') {
      return {
        items: [
          {
            sessionId: 'sess-1',
            title: '测试会话',
            cwd: '/workspace/demo',
            running: false,
            updatedAt: 1000,
          },
        ],
      }
    }
    if (method === 'listWorkspaces') return { items: [], archivedSessionIds: [] }
    if (method === 'loadSessionPage') {
      return {
        events: [
          {
            type: 'user/message',
            seq: 1,
            time: 1000,
            data: { content: [{ type: 'text', text: '旧消息' }], source: { kind: 'user' } },
          },
        ],
        hasMore: false,
      }
    }
    if (method === 'promptSession') {
      return options?.promptHandler ? options.promptHandler(payload) : { accepted: true }
    }
    return {}
  })

  const settings = {
    theme: 'dark',
    backgroundLayer: { preset: 'midnight', opacity: 0.9 },
  } as unknown as DesktopSettings
  const hostStatus: HostStatus = {
    kind: 'ready',
    ownership: 'spawned-by-desktop',
    identity: { reportedVersion: '1.0.0' },
  }
  const bridge = {
    host: {
      status: vi.fn(async () => hostStatus),
      call: hostCall,
      onStatusChanged: vi.fn(() => () => {}),
      onSessionFrame: vi.fn((cb: (frame: unknown) => void) => {
        onSessionFrame = cb
        return () => {}
      }),
      onHostFrame: vi.fn(() => () => {}),
    },
    settings: {
      read: vi.fn(async () => settings),
      onChanged: vi.fn(() => () => {}),
      onOpenRequested: vi.fn(() => () => {}),
    },
    projects: {
      list: vi.fn(async () => []),
    },
    remote: {
      call: vi.fn(async () => ({})),
      follow: vi.fn(() => () => {}),
    },
  } as unknown as DesktopBridge

  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, value)
    },
    removeItem: (key: string) => {
      storageMap.delete(key)
    },
  }

  const store = new WorkspaceStore(bridge, storage)
  return {
    store,
    hostCall,
    emitSessionFrame: (frame: unknown) => onSessionFrame?.(frame),
  }
}

afterEach(() => {
  cleanup()
  clearSessionImagePreviewCache()
  vi.restoreAllMocks()
  delete (window as { mydshDesktop?: unknown }).mydshDesktop
})

describe('乐观用户气泡与本地图片预览无缝交接', () => {
  it('发消息瞬间挂载乐观气泡并保持 promptSession 载荷不变，落盘后无闪烁接管 SessionImage', async () => {
    const deferred = createDeferred<{ accepted: boolean }>()
    const harness = createStoreHarness({ promptHandler: () => deferred.promise })
    await harness.store.initialize()

    const attachment = {
      name: 'snap.png',
      mediaType: 'image/png' as const,
      base64: TINY_PNG_BASE64,
      bytes: 68,
    }
    const sendPromise = harness.store.submitComposerInput(
      '帮我看这张截图',
      'queue',
      [attachment],
      'sess-1',
    )

    // 1. RPC 尚未返回前，乐观气泡已经同步挂载在快照中。
    const optimistic = harness.store.getSnapshot().optimisticUserMessages?.['sess-1'] ?? []
    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]?.text).toBe('帮我看这张截图')
    expect(optimistic[0]?.images).toHaveLength(1)

    // ConversationView 立即渲染出乐观用户气泡与本地图片预览，不显示空态。
    const view = render(
      <ConversationView
        history={[]}
        sessionId="sess-1"
        pendingSend
        optimisticMessages={optimistic}
      />,
    )
    expect(view.container.querySelector('[data-optimistic-message="true"]')).toBeTruthy()
    expect(screen.getByText('帮我看这张截图')).toBeTruthy()
    expect(screen.getByAltText('snap.png').getAttribute('src')).toBe(
      `data:image/png;base64,${TINY_PNG_BASE64}`,
    )

    // 2. promptSession 载荷严格保持既有字段契约，不含多余键。
    expect(harness.hostCall).toHaveBeenCalledWith(
      'promptSession',
      expect.objectContaining({
        sessionId: 'sess-1',
        mode: 'queue',
        content: [
          { type: 'text', text: '帮我看这张截图' },
          { type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64, name: 'snap.png' },
        ],
      }),
    )

    deferred.resolve({ accepted: true })
    await expect(sendPromise).resolves.toBe(true)

    // 3. 后端 durable user/message 到达后清除乐观气泡并向图片预览缓存注种。
    const durableAttachmentId = `sha256:${'9'.repeat(64)}`
    harness.emitSessionFrame({
      type: 'session/event',
      sessionId: 'sess-1',
      event: {
        type: 'user/message',
        seq: 2,
        time: 2000,
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '帮我看这张截图' },
            {
              type: 'image',
              attachment: {
                attachmentId: durableAttachmentId,
                mediaType: 'image/png',
                width: 1,
                height: 1,
                bytes: 68,
                name: 'snap.png',
              },
            },
          ],
        },
      },
    })

    expect(harness.store.getSnapshot().optimisticUserMessages?.['sess-1']).toBeUndefined()
    expect(readCachedSessionImagePreview('sess-1', durableAttachmentId)).toBe(
      `data:image/png;base64,${TINY_PNG_BASE64}`,
    )

    // 4. SessionImage 首帧直接命中缓存，零 getSessionAttachment IPC 往返且不闪现“正在读取图片…”。
    const getAttachmentSpy = vi.fn()
    ;(window as { mydshDesktop?: unknown }).mydshDesktop = {
      host: { call: getAttachmentSpy },
    }
    cleanup()
    render(
      <SessionImage
        sessionId="sess-1"
        attachmentId={durableAttachmentId}
        name="snap.png"
        mediaType="image/png"
        width={1}
        height={1}
        bytes={68}
      />,
    )
    expect(screen.queryByText('正在读取图片…')).toBeNull()
    expect(screen.getByAltText('snap.png').getAttribute('src')).toBe(
      `data:image/png;base64,${TINY_PNG_BASE64}`,
    )
    expect(getAttachmentSpy).not.toHaveBeenCalled()
    harness.store.dispose()
  })

  it('promptSession 失败时自动移除未落盘的乐观气泡', async () => {
    const harness = createStoreHarness({
      promptHandler: async () => {
        throw new Error('网络中断')
      },
    })
    await harness.store.initialize()

    const accepted = await harness.store.submitComposerInput('会失败的消息', 'queue', [], 'sess-1')
    expect(accepted).toBe(false)
    expect(harness.store.getSnapshot().optimisticUserMessages?.['sess-1']).toBeUndefined()
    harness.store.dispose()
  })
})

describe('自动上下文压缩独立气泡投影与展示', () => {
  it('将自动 compaction/start -> summary -> end 投影为独立 compact 气泡并隐藏冗余 context 行', () => {
    const runningItems = projectConversation(
      [
        {
          type: 'compaction/start',
          seq: 10,
          time: 1000,
          data: { compactionId: 'cmp-auto-1', turn: 2 },
        },
      ],
      { running: true },
    )
    expect(runningItems).toEqual([
      expect.objectContaining({
        type: 'command',
        commandId: 'cmp-auto-1',
        name: 'compact',
        status: 'running',
      }),
    ])

    const settledItems = projectConversation(
      [
        {
          type: 'compaction/start',
          seq: 10,
          time: 1000,
          data: { compactionId: 'cmp-auto-1', turn: 2 },
        },
        {
          type: 'compaction/summary',
          seq: 11,
          time: 1200,
          data: {
            compactionId: 'cmp-auto-1',
            turn: 2,
            shadowedSeqs: [1, 2, 3, 4],
            shadowedTokenCount: 3200,
            summary: [{ type: 'text', text: '已归档前 4 条历史并保留核心决策。' }],
          },
        },
        {
          type: 'user/message',
          seq: 12,
          time: 1201,
          data: {
            turn: 2,
            source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-auto-1' },
            content: [{ type: 'text', text: '<compacted-summary>已归档</compacted-summary>' }],
          },
        },
        {
          type: 'compaction/end',
          seq: 13,
          time: 1205,
          data: { compactionId: 'cmp-auto-1', turn: 2 },
        },
      ],
      { running: false },
    )
    expect(settledItems).toHaveLength(1)
    expect(settledItems[0]).toEqual(
      expect.objectContaining({
        type: 'command',
        commandId: 'cmp-auto-1',
        name: 'compact',
        status: 'success',
        summary: '已自动压缩 4 条历史记录（约 3200 tokens）',
        details: '已归档前 4 条历史并保留核心决策。',
      }),
    )

    const { container } = render(
      <CompactionCard
        commandId="cmp-auto-1"
        status="success"
        summary="已自动压缩 4 条历史记录（约 3200 tokens）"
        details="已归档前 4 条历史并保留核心决策。"
      />,
    )
    expect(container.querySelector('[data-compaction-state="success"]')).toBeTruthy()
    expect(container.querySelector('[data-compaction-card="true"]')).toBeTruthy()
  })

  it('自动压缩在有 start 时失败转为错误卡片，取消（ABORTED）时原地撤除', () => {
    const failed = projectConversation([
      { type: 'compaction/start', seq: 1, time: 10, data: { compactionId: 'cmp-fail', turn: 1 } },
      {
        type: 'compaction/end',
        seq: 2,
        time: 20,
        data: {
          compactionId: 'cmp-fail',
          turn: 1,
          error: '上游网关超时',
          failure: { code: 'TIMEOUT' },
        },
      },
    ])
    expect(failed).toEqual([
      expect.objectContaining({
        type: 'command',
        commandId: 'cmp-fail',
        name: 'compact',
        status: 'error',
        summary: '上下文压缩失败：上游网关超时',
      }),
    ])

    const aborted = projectConversation([
      { type: 'compaction/start', seq: 1, time: 10, data: { compactionId: 'cmp-abort', turn: 1 } },
      {
        type: 'compaction/end',
        seq: 2,
        time: 20,
        data: {
          compactionId: 'cmp-abort',
          turn: 1,
          error: '已取消',
          failure: { code: 'ABORTED' },
        },
      },
    ])
    expect(aborted).toEqual([])
  })
})

describe('失败轮次一键重试（Native 零重复续跑 + ACP 重发）', () => {
  it('continuation 投影放行任意已落盘错误轮次，校验器仅对 queue 模式放行空内容数组', () => {
    let state = continuationProjectionDefinition.init()
    state = continuationProjectionDefinition.apply(state, {
      type: 'turn/start',
      seq: 1,
      time: 10,
      data: { turn: 1 },
    } as never)
    state = continuationProjectionDefinition.apply(state, {
      type: 'user/message',
      seq: 2,
      time: 11,
      surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续重构' }] },
    } as never)
    state = continuationProjectionDefinition.apply(state, {
      type: 'turn/end',
      seq: 3,
      time: 12,
      data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } },
    } as never)
    expect(state.ending).toBe(3)

    expect(parsePromptSessionArgument({ sessionId: 'sess-1', mode: 'queue', content: [] })).toEqual(
      { sessionId: 'sess-1', mode: 'queue', content: [] },
    )
    expect(() =>
      parsePromptSessionArgument({ sessionId: 'sess-1', mode: 'steer', content: [] }),
    ).toThrow(/1 到 64 个内容块/)
  })

  it('WorkspaceStore.retryFailedTurn 优先空内容无重复续跑，核心拒绝时回退重发原文', async () => {
    const prompts: unknown[] = []
    let rejectContinuation = false
    const harness = createStoreHarness({
      promptHandler: async payload => {
        prompts.push(payload)
        const content = (payload as { content?: unknown[] }).content
        if (rejectContinuation && Array.isArray(content) && content.length === 0) {
          throw new Error('NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT')
        }
        return { accepted: true }
      },
    })
    await harness.store.initialize()

    await expect(harness.store.retryFailedTurn('sess-1', '请修复测试')).resolves.toBe(true)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toEqual(
      expect.objectContaining({ sessionId: 'sess-1', mode: 'queue', content: [] }),
    )

    rejectContinuation = true
    prompts.length = 0
    await expect(harness.store.retryFailedTurn('sess-1', '请修复测试')).resolves.toBe(true)
    expect(prompts).toHaveLength(2)
    expect((prompts[0] as { content: unknown[] }).content).toEqual([])
    expect((prompts[1] as { content: unknown[] }).content).toEqual([
      { type: 'text', text: '请修复测试' },
    ])
    harness.store.dispose()
  })

  it('Native 对话与 ACP 对话仅在最新失败行展示 UI 库“重试”按钮并触发重试回调', async () => {
    const onRetryTurn = vi.fn(async () => true)
    const history = [
      { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: 101,
        data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮' }] },
      },
      {
        type: 'turn/end',
        seq: 3,
        time: 102,
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: '旧错误' } } },
      },
      { type: 'turn/start', seq: 4, time: 200, data: { turn: 2 } },
      {
        type: 'user/message',
        seq: 5,
        time: 201,
        data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮' }] },
      },
      {
        type: 'turn/end',
        seq: 6,
        time: 202,
        data: {
          turn: 2,
          reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '上游限流' } },
        },
      },
    ]

    const nativeView = render(
      <ConversationView
        history={history}
        sessionId="sess-1"
        running={false}
        onRetryTurn={onRetryTurn}
      />,
    )
    // 只有最新失败行展示一个“重试”按钮，且使用 UI 库 SettingsButton（data-settings-button）。
    const retryButtons = screen.getAllByRole('button', { name: '重试' })
    expect(retryButtons).toHaveLength(1)
    expect(retryButtons[0]?.hasAttribute('data-settings-button')).toBe(true)
    fireEvent.click(retryButtons[0]!)
    await waitFor(() => expect(onRetryTurn).toHaveBeenCalledTimes(1))

    // 运行中自动隐藏重试按钮。
    nativeView.rerender(
      <ConversationView history={history} sessionId="sess-1" running onRetryTurn={onRetryTurn} />,
    )
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()

    // ACP 失败提示行同样在最新错误上渲染“重试”按钮。
    cleanup()
    const onRetryAcp = vi.fn(async () => true)
    render(
      <AcpMessageList
        sessionKey="acp-1"
        items={[
          { kind: 'user', id: 'u-1', text: '生成回归测试', createdAt: 10 },
          {
            kind: 'notice',
            id: 'n-err',
            tone: 'error',
            text: '模型暂时不可用（503）',
            createdAt: 20,
          },
        ]}
        projectCwd="/workspace/demo"
        running={false}
        visible
        onRetryLastTurn={onRetryAcp}
      />,
    )
    const acpRetry = screen.getByRole('button', { name: '重试' })
    expect(acpRetry.hasAttribute('data-settings-button')).toBe(true)
    fireEvent.click(acpRetry)
    await waitFor(() => expect(onRetryAcp).toHaveBeenCalledTimes(1))
  })
})
