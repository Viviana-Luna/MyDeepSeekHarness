/**
 * WorkspaceStore 斜杠命令提交、执行生命周期与会话竞态隔离单元测试（运行在 Vitest Node 环境）：
 * 校验同名冲突拦截、旧桥版本提示、未知斜杠拦截、Host Command 与 Skill 分流、草稿清理与隔离、
 * 会话删除重建防脏继承、物理流 reset 失效、并发防重及跨会话独立发送。
 */
import { describe, expect, it, vi } from 'vitest'

import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopCommandsApi } from '../src/renderer/src/platform/contracts.ts'
import {
  DEFAULT_HOST_COMMANDS,
  DEFAULT_HOST_SKILLS,
  buildDefaultSessionsList,
  createCommandsHarness,
  createDeferred,
  initializeCommandStore,
  selectSessionAndWaitDirectory,
} from './helpers/app-store-commands-fixture.ts'

type CommandExecuteResult = Awaited<ReturnType<DesktopCommandsApi['execute']>>

describe('WorkspaceStore 斜杠命令分发与执行状态机', () => {
  it('Command 与 Skill 同名冲突时阻止提交并保草稿，未知斜杠本地拦截，旧桥版本提示重启', async () => {
    const conflictHarness = createCommandsHarness({
      list: async () => [{ name: 'review-code', description: 'Host 审查命令' }],
      listSkills: async () => [
        { name: 'review-code', description: '代码审查 Skill', modelInvocable: true },
      ],
    })
    const conflictStore = await initializeCommandStore(conflictHarness)
    try {
      conflictStore.setSessionDraft('会话-A', '/review-code 当前变更')
      await expect(conflictStore.submitComposerInput('/review-code 当前变更')).resolves.toBe(false)
      expect(conflictStore.getSnapshot()).toMatchObject({
        sessionDrafts: { '会话-A': '/review-code 当前变更' },
        error: '/review-code 同时匹配命令和 Skill；请切换 Agent 预设或等待命令列表更新，草稿已保留',
      })
      expect(conflictHarness.execute).not.toHaveBeenCalled()
      expect(conflictHarness.hostCall).not.toHaveBeenCalledWith('promptSession', expect.anything())
    } finally {
      conflictStore.dispose()
    }

    const legacyHarness = createCommandsHarness()
    delete legacyHarness.bridge.commands
    const legacyStore = new WorkspaceStore(legacyHarness.bridge, legacyHarness.storage)
    try {
      await legacyStore.initialize()
      expect(legacyStore.getSnapshot().sessionCommandDirectory).toMatchObject({
        status: 'error',
        error: '当前桌面桥版本不支持斜杠命令目录；请重新启动更新后的 MyDSH',
      })
      await expect(legacyStore.executeSessionCommand('/compact')).resolves.toBe(false)
      expect(legacyStore.getSnapshot().error).toBe(
        '当前桌面桥版本不支持命令；请重新启动更新后的 MyDSH',
      )
    } finally {
      legacyStore.dispose()
    }

    const unknownHarness = createCommandsHarness()
    const unknownStore = await initializeCommandStore(unknownHarness)
    try {
      unknownHarness.hostCall.mockClear()
      unknownHarness.execute.mockClear()
      await expect(unknownStore.submitComposerInput('/missing 参数')).resolves.toBe(false)
      expect(unknownHarness.execute).not.toHaveBeenCalled()
      expect(unknownHarness.hostCall).not.toHaveBeenCalledWith('promptSession', expect.anything())
      expect(unknownStore.getSnapshot().error).toBe('未知斜杠命令或 Skill：/missing')
    } finally {
      unknownStore.dispose()
    }
  })

  it('Host Command 走 execute 且不挂 awaitingResponse，成功后清草稿并留完成态至下次编辑；Skill 走 prompt', async () => {
    const cmdHarness = createCommandsHarness({
      execute: async request => {
        expect(request).toEqual({ sessionId: '会话-A', line: '/compact  目标  ' })
        return { commandId: '命令-1', result: { kind: 'success', text: '已压缩' } }
      },
    })
    const cmdStore = await initializeCommandStore(cmdHarness)
    try {
      const line = '/compact  目标  '
      cmdStore.setSessionDraft('会话-A', line)
      await expect(cmdStore.submitComposerInput(line)).resolves.toBe(true)
      expect(cmdHarness.execute).toHaveBeenCalledOnce()
      expect(cmdHarness.hostCall).not.toHaveBeenCalledWith('promptSession', expect.anything())
      expect(cmdStore.getSnapshot()).toMatchObject({
        awaitingResponseSessionIds: [],
        sessionCommandExecution: {
          phase: 'success',
          name: 'compact',
          commandId: '命令-1',
          text: '已压缩',
        },
      })

      cmdStore.clearSessionDraft('会话-A', line)
      expect(cmdStore.getSnapshot()).toMatchObject({
        sessionDrafts: {},
        sessionCommandExecution: {
          phase: 'success',
          name: 'compact',
          commandId: '命令-1',
          text: '已压缩',
        },
      })

      cmdStore.setSessionDraft('会话-A', '下一条输入')
      expect(cmdStore.getSnapshot()).toMatchObject({
        sessionDrafts: { '会话-A': '下一条输入' },
        sessionCommandExecution: null,
      })
    } finally {
      cmdStore.dispose()
    }

    const skillHarness = createCommandsHarness()
    const skillStore = await initializeCommandStore(skillHarness)
    try {
      skillHarness.hostCall.mockClear()
      await expect(skillStore.submitComposerInput('/review-code  请检查  ')).resolves.toBe(true)
      expect(skillHarness.hostCall).toHaveBeenCalledWith(
        'promptSession',
        expect.objectContaining({
          sessionId: '会话-A',
          content: [{ type: 'text', text: '/review-code  请检查  ' }],
        }),
      )
      expect(skillHarness.execute).not.toHaveBeenCalled()
      expect(skillStore.getSnapshot().awaitingResponseSessionIds).toEqual(['会话-A'])
    } finally {
      skillStore.dispose()
    }
  })

  it('忽略非主动提交的权限命令事件，运行中清理原草稿且保留新输入，失败无开始事件时保留草稿', async () => {
    const pendingExec = createDeferred<CommandExecuteResult>()
    const harness = createCommandsHarness({ execute: () => pendingExec.promise })
    const store = await initializeCommandStore(harness)
    try {
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '会话-A',
        event: {
          type: 'command/run',
          seq: 1,
          time: 100,
          data: {
            commandId: '权限-1',
            name: 'permission',
            args: 'danger-full-access',
            source: { kind: 'user' },
          },
        },
      })
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '会话-A',
        event: {
          type: 'command/done',
          seq: 2,
          time: 200,
          data: { commandId: '权限-1', kind: 'success', sourceEventSeq: 1 },
        },
      })
      expect(store.getSnapshot().sessionCommandExecution).toBeNull()

      store.setSessionDraft('会话-A', '/compact 目标')
      const runningTask = store.executeSessionCommand('/compact 目标')
      expect(store.getSnapshot().sessionDrafts['会话-A']).toBe('/compact 目标')

      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '会话-A',
        event: {
          type: 'command/run',
          seq: 3,
          time: 300,
          data: { commandId: '运行-1', name: 'compact', args: '目标', source: { kind: 'user' } },
        },
      })
      expect(store.getSnapshot().sessionCommandExecution).toEqual({
        phase: 'running',
        commandId: '运行-1',
        name: 'compact',
      })
      expect(store.getSnapshot().sessionDrafts['会话-A'] ?? '').toBe('')

      store.setSessionDraft('会话-A', '运行期间新写的内容')
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '会话-A',
        event: {
          type: 'command/done',
          seq: 4,
          time: 400,
          data: { commandId: '运行-1', kind: 'success', text: '完成', sourceEventSeq: 3 },
        },
      })
      expect(store.getSnapshot().sessionCommandExecution).toEqual({
        phase: 'success',
        commandId: '运行-1',
        name: 'compact',
        text: '完成',
      })

      pendingExec.resolve({ commandId: '运行-1', result: { kind: 'success', text: '完成' } })
      await expect(runningTask).resolves.toBe(true)
      expect(store.getSnapshot().sessionDrafts['会话-A']).toBe('运行期间新写的内容')
    } finally {
      store.dispose()
    }

    const errHarness = createCommandsHarness({
      execute: async () => ({
        commandId: '命令-错误',
        result: { kind: 'error', text: '参数不正确' },
      }),
    })
    const errStore = await initializeCommandStore(errHarness)
    try {
      errStore.setSessionDraft('会话-A', '/compact 错误参数')
      await expect(errStore.submitComposerInput('/compact 错误参数')).resolves.toBe(false)
      expect(errStore.getSnapshot()).toMatchObject({
        sessionDrafts: { '会话-A': '/compact 错误参数' },
        error: null,
        sessionCommandExecution: { phase: 'error', commandId: '命令-错误', text: '参数不正确' },
      })
    } finally {
      errStore.dispose()
    }
  })

  it('按会话隔离草稿，且在删除并重建同 ID 会话后彻底抛弃旧瞬时态与迟到响应', async () => {
    const draftHarness = createCommandsHarness()
    const draftStore = await initializeCommandStore(draftHarness)
    try {
      draftStore.setSessionDraft('会话-A', 'A 的草稿')
      await selectSessionAndWaitDirectory(draftStore, '会话-B')
      draftStore.setSessionDraft('会话-B', 'B 的草稿')
      expect(draftStore.getSnapshot().sessionDrafts).toEqual({
        '会话-A': 'A 的草稿',
        '会话-B': 'B 的草稿',
      })
      draftStore.selectSession('会话-A')
      expect(draftStore.getSnapshot().sessionDrafts['会话-A']).toBe('A 的草稿')
      expect(draftStore.getSnapshot().sessionDrafts['会话-B']).toBe('B 的草稿')
    } finally {
      draftStore.dispose()
    }

    const staleCommands = createDeferred<readonly (typeof DEFAULT_HOST_COMMANDS)[number][]>()
    const staleSkills = createDeferred<readonly (typeof DEFAULT_HOST_SKILLS)[number][]>()
    const staleExec = createDeferred<CommandExecuteResult>()
    const stalePrompt = createDeferred<unknown>()
    let catalogPhase: 'initial' | 'pending' | 'readded' = 'initial'
    let executeSeq = 0
    let promptSeq = 0
    let listedSessions = buildDefaultSessionsList()

    const harness = createCommandsHarness({
      call: async (operation, payload) => {
        if (operation === 'listSessions') return listedSessions
        if (operation === 'loadSessionPage') return { sessionId: payload.sessionId, records: [] }
        if (operation === 'promptSession') {
          promptSeq += 1
          return promptSeq === 1 ? stalePrompt.promise : { accepted: true }
        }
        throw new Error(`测试未处理 Host 操作：${operation}`)
      },
      list: async sessionId => {
        if (catalogPhase === 'pending' && sessionId === '会话-A') return staleCommands.promise
        if (catalogPhase === 'readded')
          return [{ name: 'compact', description: '重建后的命令目录' }]
        return DEFAULT_HOST_COMMANDS
      },
      listSkills: async sessionId => {
        if (catalogPhase === 'pending' && sessionId === '会话-A') return staleSkills.promise
        if (catalogPhase === 'readded') {
          return [
            { name: 'readded-skill', description: '重建后的 Skill 目录', modelInvocable: true },
          ]
        }
        return DEFAULT_HOST_SKILLS
      },
      execute: async () => {
        executeSeq += 1
        if (executeSeq === 1) return staleExec.promise
        return { commandId: '命令-重建', result: { kind: 'success', text: '新命令完成' } }
      },
    })

    const store = await initializeCommandStore(harness)
    try {
      store.setSessionDraft('会话-A', '删除前的草稿')
      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '会话-A',
        queue: { items: [], totalCount: 1, omittedCount: 1, truncated: true },
      })
      const oldCmdTask = store.submitComposerInput('/compact 删除前')
      const oldPromptTask = store.sendMessage('删除前的 prompt')
      await vi.waitFor(() => {
        expect(store.getSnapshot()).toMatchObject({
          sendingMessage: true,
          sessionCommandExecution: { phase: 'submitting', name: 'compact' },
          sessionQueue: { totalCount: 1 },
        })
      })

      catalogPhase = 'pending'
      const oldDirTask = store.loadSessionCommandDirectory('会话-A', true)
      await vi.waitFor(() => {
        expect(store.getSnapshot().sessionCommandDirectory.status).toBe('loading')
      })

      listedSessions = {
        items: [
          { sessionId: '会话-B', updatedAt: 100, running: false, blank: false, cwd: '/work/B' },
        ],
      }
      harness.emitHostFrame({ type: 'host/session-removed', sessionId: '会话-A' })
      await vi.waitFor(() => {
        expect(store.getSnapshot()).toMatchObject({
          selectedSessionId: '会话-B',
          sendingMessage: false,
          sessionCommandDirectory: { status: 'ready' },
          sessionCommandExecution: null,
          sessionQueue: { totalCount: 0 },
        })
      })
      expect(store.getSnapshot().sessionDrafts['会话-A']).toBeUndefined()
      expect(store.getSnapshot().awaitingResponseSessionIds).not.toContain('会话-A')

      catalogPhase = 'readded'
      listedSessions = buildDefaultSessionsList()
      harness.emitHostFrame({
        type: 'host/session-added',
        sessionId: '会话-A',
        blank: false,
        cwd: '/work/A',
      })
      await vi.waitFor(() => {
        expect(store.getSnapshot().sessions.some(item => item.sessionId === '会话-A')).toBe(true)
      })
      store.selectSession('会话-A')
      await vi.waitFor(() => {
        expect(store.getSnapshot().sessionCommandDirectory).toMatchObject({
          status: 'ready',
          value: {
            commands: [{ name: 'compact', description: '重建后的命令目录' }],
            skills: [{ name: 'readded-skill', description: '重建后的 Skill 目录' }],
          },
        })
      })
      expect(store.getSnapshot()).toMatchObject({
        sendingMessage: false,
        sessionCommandExecution: null,
        sessionQueue: { totalCount: 0 },
      })
      expect(store.getSnapshot().sessionDrafts['会话-A']).toBeUndefined()

      await expect(store.submitComposerInput('/compact 重建后')).resolves.toBe(true)
      await expect(store.sendMessage('重建后的 prompt')).resolves.toBe(true)

      staleCommands.resolve([{ name: 'stale-command', description: '不应恢复的旧目录' }])
      staleSkills.resolve([
        { name: 'stale-skill', description: '不应恢复的旧 Skill', modelInvocable: true },
      ])
      staleExec.resolve({ commandId: '命令-旧', result: { kind: 'error', text: '旧命令迟到' } })
      stalePrompt.resolve({ accepted: true })

      await expect(oldDirTask).resolves.toBe(false)
      await expect(oldCmdTask).resolves.toBe(false)
      await expect(oldPromptTask).resolves.toBe(false)
      expect(store.getSnapshot()).toMatchObject({
        sendingMessage: false,
        sessionCommandDirectory: {
          status: 'ready',
          value: { commands: [{ name: 'compact', description: '重建后的命令目录' }] },
        },
        sessionCommandExecution: {
          phase: 'success',
          commandId: '命令-重建',
          text: '新命令完成',
        },
      })
      expect(store.getSnapshot().error).not.toBe('旧命令迟到')
    } finally {
      store.dispose()
    }
  })

  it('stream-reset 失效旧 prompt、同命令并发防重，且切换会话后支持并发独立发送', async () => {
    const firstPrompt = createDeferred<unknown>()
    let promptCalls = 0
    const resetHarness = createCommandsHarness({
      call: async (operation, payload) => {
        if (operation === 'listSessions') return buildDefaultSessionsList()
        if (operation === 'loadSessionPage') return { sessionId: payload.sessionId, records: [] }
        if (operation === 'promptSession') {
          promptCalls += 1
          return promptCalls === 1 ? firstPrompt.promise : { accepted: true }
        }
        throw new Error(`测试未处理 Host 操作：${operation}`)
      },
    })
    const resetStore = await initializeCommandStore(resetHarness)
    try {
      const oldTask = resetStore.sendMessage('旧连接上的消息')
      await vi.waitFor(() => {
        expect(resetStore.getSnapshot()).toMatchObject({
          sendingMessage: true,
          awaitingResponseSessionIds: ['会话-A'],
        })
      })

      resetHarness.emitSessionFrame({ type: 'session/stream-reset' })
      expect(resetStore.getSnapshot()).toMatchObject({
        sendingMessage: false,
        awaitingResponseSessionIds: [],
      })
      await expect(resetStore.sendMessage('新连接上的消息')).resolves.toBe(true)
      expect(promptCalls).toBe(2)

      firstPrompt.resolve({ accepted: true })
      await expect(oldTask).resolves.toBe(false)
      expect(resetStore.getSnapshot().awaitingResponseSessionIds).toEqual(['会话-A'])
    } finally {
      resetStore.dispose()
    }

    const inflightExec = createDeferred<CommandExecuteResult>()
    const dedupHarness = createCommandsHarness({ execute: async () => inflightExec.promise })
    const dedupStore = await initializeCommandStore(dedupHarness)
    try {
      const firstRun = dedupStore.submitComposerInput('/compact 第一次')
      await vi.waitFor(() => {
        expect(dedupStore.getSnapshot().sessionCommandExecution).toMatchObject({
          phase: 'submitting',
          name: 'compact',
        })
      })
      await expect(dedupStore.submitComposerInput('/compact 第二次')).resolves.toBe(false)
      expect(dedupHarness.execute).toHaveBeenCalledOnce()
      expect(dedupStore.getSnapshot().error).toBeNull()

      inflightExec.resolve({ commandId: '命令-防重', result: { kind: 'success' } })
      await expect(firstRun).resolves.toBe(true)
    } finally {
      dedupStore.dispose()
    }

    const pendingPromptA = createDeferred<unknown>()
    const multiHarness = createCommandsHarness({
      call: async (operation, payload) => {
        if (operation === 'listSessions') return buildDefaultSessionsList()
        if (operation === 'loadSessionPage') return { sessionId: payload.sessionId, records: [] }
        if (operation === 'promptSession') {
          return payload.sessionId === '会话-A' ? pendingPromptA.promise : { accepted: true }
        }
        throw new Error(`测试未处理 Host 操作：${operation}`)
      },
    })
    const multiStore = await initializeCommandStore(multiHarness)
    try {
      const taskA = multiStore.sendMessage('给 A 的消息')
      await vi.waitFor(() => {
        expect(multiHarness.hostCall).toHaveBeenCalledWith(
          'promptSession',
          expect.objectContaining({ sessionId: '会话-A' }),
        )
      })
      await selectSessionAndWaitDirectory(multiStore, '会话-B')
      await expect(multiStore.sendMessage('给 B 的消息')).resolves.toBe(true)
      expect(multiHarness.hostCall).toHaveBeenCalledWith(
        'promptSession',
        expect.objectContaining({ sessionId: '会话-B' }),
      )

      pendingPromptA.resolve({ accepted: true })
      await expect(taskA).resolves.toBe(true)
    } finally {
      multiStore.dispose()
    }
  })
})
