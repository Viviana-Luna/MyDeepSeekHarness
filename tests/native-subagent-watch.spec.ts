/**
 * 原生子代理观测后端服务与后台任务快照保留单测（运行在 Vitest Node 进程）：
 * - 验证 `listNativeSubagentsForParent` / `readNativeSubagentDetail` / `interruptNativeSubagent`
 *   能合并实时代理与落盘子会话、解析真实模型名与推理强度、统计工具调用并校验父会话归属；
 * - 验证 `RetainedJobOutputCache` 的增量偏移读取、LRU 淘汰与 `clear()` 清理语义。
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  interruptNativeSubagent,
  listNativeSubagentsForParent,
  readNativeSubagentDetail,
} from '../packages/desktop-services/src/native-subagent-watch.ts'
import { RetainedJobOutputCache } from '../packages/desktop-services/src/retained-job-output.ts'

function createFakeSubagentContext() {
  const cancel = vi.fn()
  const liveAgent = {
    id: 'child-live',
    status: 'running',
    options: {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
      agentPreset: 'explore',
      cwd: '/repo',
    },
    session: {
      header: {
        id: 'child-live',
        parentSession: 'parent-1',
        agentPreset: 'explore',
        cwd: '/repo',
        createdAt: 1_000,
      },
      events: [
        {
          seq: 1,
          time: 1_000,
          type: 'subagent/descriptor',
          data: { name: 'code-explorer', label: '代码库调研', mode: 'one-shot' },
        },
        {
          seq: 2,
          time: 1_200,
          type: 'tool/call',
          data: { callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' },
        },
        {
          seq: 3,
          time: 1_500,
          type: 'tool/result',
          data: { callId: 'c1', output: 'ok' },
        },
      ],
    },
    cancel,
  }

  const persistedEntries = [
    {
      header: {
        id: 'child-live',
        parentSession: 'parent-1',
        agentPreset: 'explore',
        cwd: '/repo',
        createdAt: 1_000,
      },
    },
    {
      header: {
        id: 'child-done',
        parentSession: 'acp-bridge:acp-1',
        agentPreset: 'standard',
        cwd: '/repo',
        createdAt: 2_000,
      },
    },
  ]

  const sessionEvents = new Map<string, readonly unknown[]>([
    [
      'child-done',
      [
        {
          seq: 1,
          time: 2_000,
          type: 'subagent/descriptor',
          data: { name: 'unit-tester', label: '补齐单测', mode: 'one-shot' },
        },
        {
          seq: 2,
          time: 2_100,
          type: 'model/select',
          data: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'medium' },
        },
        {
          seq: 3,
          time: 2_500,
          type: 'tool/call',
          data: { callId: 'c2', name: 'bash', arguments: '{"command":"pnpm test"}' },
        },
        { seq: 4, time: 4_500, type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ],
    ],
  ])

  const services: Record<string, unknown> = {
    agents: {
      list: () => [liveAgent],
      get: (id: unknown) => (String(id) === 'child-live' ? liveAgent : undefined),
    },
    sessionQuery: {
      listSessions: async () => persistedEntries,
      readSurface: async (id: unknown) => {
        const key = String(id)
        const found = persistedEntries.find(item => item.header.id === key)
        if (!found) throw new Error('not found')
        return { session: found.header, events: sessionEvents.get(key) ?? [] }
      },
    },
  }

  return {
    cancel,
    ctx: { get: (name: string) => services[name] } as unknown as Context,
  }
}

describe('原生子代理观测与中断服务', () => {
  it('合并实时与持久化子会话、解析真实模型与工具计数，并校验父会话归属', async () => {
    const { ctx, cancel } = createFakeSubagentContext()

    const listParent1 = await listNativeSubagentsForParent(ctx, 'parent-1')
    expect(listParent1).toHaveLength(1)
    expect(listParent1[0]).toMatchObject({
      childSessionId: 'child-live',
      parentSessionId: 'parent-1',
      name: 'code-explorer',
      label: '代码库调研',
      agentPreset: 'explore',
      modelLabel: 'deepseek/deepseek-reasoner · high',
      status: 'running',
      toolCallCount: 1,
    })

    // 支持匹配带 acp-bridge: 前缀的 ACP→原生子会话
    const listAcpBridge = await listNativeSubagentsForParent(ctx, 'acp-1')
    expect(listAcpBridge).toHaveLength(1)
    expect(listAcpBridge[0]).toMatchObject({
      childSessionId: 'child-done',
      name: 'unit-tester',
      label: '补齐单测',
      modelLabel: 'openai/gpt-5 · medium',
      status: 'completed',
      toolCallCount: 1,
    })

    const detail = await readNativeSubagentDetail(ctx, 'parent-1', 'child-live')
    expect(JSON.parse(detail?.eventsJson ?? '[]')).toHaveLength(3)
    expect(detail?.summary.modelLabel).toBe('deepseek/deepseek-reasoner · high')

    // 非法父会话越权读取与中断必须被拒绝
    await expect(readNativeSubagentDetail(ctx, 'other-parent', 'child-live')).rejects.toThrow(
      /不属于当前父会话/u,
    )
    expect(() => interruptNativeSubagent(ctx, 'other-parent', 'child-live')).toThrow(
      /不属于当前父会话/u,
    )
    expect(cancel).not.toHaveBeenCalled()

    // 合法父会话可正常中断运行中子代理，并携带标准用户取消原因
    expect(interruptNativeSubagent(ctx, 'parent-1', 'child-live')).toBe(true)
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' })
  })

  it('活体会话仅暴露真实 DSH Session 的 readEvents / snapshotEvents 方法时能完整读取事件、解析 model/selection 并走 subagents.interrupt', async () => {
    const subagentInterrupt = vi.fn()
    const liveEvents = [
      {
        seq: 0,
        time: 10_000,
        type: 'subagent/descriptor',
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: '分析认证边界' },
      },
      {
        seq: 1,
        time: 10_100,
        type: 'model/selection',
        data: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
      },
      {
        seq: 2,
        time: 10_200,
        type: 'user/message',
        data: { content: [{ type: 'text', text: '检查 OAuth 回调校验逻辑' }] },
      },
      {
        seq: 3,
        time: 10_400,
        type: 'tool/call',
        data: { callId: 'tc-1', name: 'read_file', arguments: '{"path":"src/auth.ts"}' },
      },
      {
        seq: 4,
        time: 10_800,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '正在核对状态参数与签名校验。' }] } },
      },
    ]
    const liveAgent = {
      id: 'child-real-session',
      status: 'running',
      session: {
        header: {
          id: 'child-real-session',
          parentSession: 'parent-real',
          origin: 'subagent',
          agentPreset: 'standard',
          cwd: '/repo',
          createdAt: 10_000,
        },
        // 真实 DSH Session 不含 .events 属性，仅提供 readEvents / snapshotEvents。
        readEvents: vi.fn(async () => liveEvents),
        snapshotEvents: vi.fn(() => liveEvents),
      },
      cancel: vi.fn(),
    }
    const services: Record<string, unknown> = {
      agents: {
        list: () => [liveAgent],
        get: (id: unknown) => (String(id) === 'child-real-session' ? liveAgent : undefined),
      },
      subagents: {
        namesOf: () => ({ self: 'auth-reviewer', parent: 'lead' }),
        interrupt: subagentInterrupt,
      },
    }
    const ctx = { get: (name: string) => services[name] } as unknown as Context

    const listed = await listNativeSubagentsForParent(ctx, 'parent-real')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      childSessionId: 'child-real-session',
      label: '分析认证边界',
      name: 'auth-reviewer',
      mode: 'continuable',
      modelLabel: 'opencode-go/deepseek-v4.1-flash · max',
      status: 'running',
      toolCallCount: 1,
      latestActivity: '正在核对状态参数与签名校验。',
    })

    const detail = await readNativeSubagentDetail(ctx, 'parent-real', 'child-real-session')
    expect(detail?.summary.mode).toBe('continuable')
    expect(JSON.parse(detail?.eventsJson ?? '[]')).toHaveLength(5)

    expect(interruptNativeSubagent(ctx, 'parent-real', 'child-real-session')).toBe(true)
    expect(subagentInterrupt).toHaveBeenCalledWith('child-real-session', { kind: 'user' })
    expect(liveAgent.cancel).not.toHaveBeenCalled()
  })
})

describe('RetainedJobOutputCache 结算后输出快照保留', () => {
  it('按字节偏移增量回看中途输出，并在超出容量上限时按 LRU 淘汰最旧任务', () => {
    const cache = new RetainedJobOutputCache(2)
    cache.save('job-1', {
      chunks: [
        { at: 0, text: 'stage 1\n', channel: 'stdout' },
        { at: 8, text: 'stage 2\n', channel: 'stderr' },
      ],
      next: 16,
      lossy: false,
    })
    // 后续空快照不会覆盖已有非空快照
    cache.save('job-1', { chunks: [], next: 16, lossy: false })

    const fullRead = cache.readAt('job-1', 0)
    expect(fullRead.chunks).toHaveLength(2)
    expect(fullRead.chunks[0]?.text).toBe('stage 1\n')
    expect(fullRead.chunks[1]?.text).toBe('stage 2\n')
    expect(fullRead.next).toBe(16)

    const tailRead = cache.readAt('job-1', 8)
    expect(tailRead.chunks).toHaveLength(1)
    expect(tailRead.chunks[0]?.text).toBe('stage 2\n')

    cache.save('job-2', { chunks: [{ at: 0, text: 'two\n' }], next: 4, lossy: false })
    cache.save('job-3', { chunks: [{ at: 0, text: 'three\n' }], next: 6, lossy: false })
    expect(cache.readAt('job-1', 0).chunks).toEqual([])
    expect(cache.readAt('job-3', 0).chunks[0]?.text).toBe('three\n')

    cache.clear()
    expect(cache.readAt('job-3', 0).chunks).toEqual([])
  })
})
