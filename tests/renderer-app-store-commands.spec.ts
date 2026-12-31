/**
 * WorkspaceStore 斜杠命令与 Skill 目录加载单元测试（运行在 Vitest Node 环境）：
 * 校验命令与 Skill 目录组合、同会话在途请求复用、单侧/双侧失败降级、A→B→A 与 stream-reset 防覆盖，
 * 以及 host/commands-changed 与 host/agent-preset-selected 失效粒度；命令提交与执行测试见 sibling spec。
 */
import { describe, expect, it, vi } from 'vitest'

import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopHostFrame } from '../src/shared/host-live.ts'
import {
  DEFAULT_HOST_COMMANDS,
  DEFAULT_HOST_SKILLS,
  createCommandsHarness,
  createDeferred,
  initializeCommandStore,
  selectSessionAndWaitDirectory,
} from './helpers/app-store-commands-fixture.ts'

function makeCommandsChangedFrame(): DesktopHostFrame {
  return { type: 'host/commands-changed' }
}

function makePresetSelectedFrame(sessionId: string): DesktopHostFrame {
  return {
    type: 'host/agent-preset-selected',
    sessionId,
    agentPreset: '测试预设',
  }
}

describe('WorkspaceStore 命令与 Skill 目录加载与失效策略', () => {
  it('初始化时组合当前会话的 Host Command 与 Skill 列表并置为 ready', async () => {
    const harness = createCommandsHarness()
    const store = await initializeCommandStore(harness)
    try {
      expect(store.getSnapshot().sessionCommandDirectory).toEqual({
        status: 'ready',
        value: { commands: DEFAULT_HOST_COMMANDS, skills: DEFAULT_HOST_SKILLS },
        error: null,
        commandError: null,
        skillError: null,
      })
      expect(harness.list).toHaveBeenCalledWith('会话-A')
      expect(harness.listSkills).toHaveBeenCalledWith('会话-A')
    } finally {
      store.dispose()
    }
  })

  it('同会话的非强制加载复用进行中的目录请求而不重复发往 Host', async () => {
    const pendingCommands = createDeferred<readonly (typeof DEFAULT_HOST_COMMANDS)[number][]>()
    const pendingSkills = createDeferred<readonly (typeof DEFAULT_HOST_SKILLS)[number][]>()
    let holdInFlight = false

    const harness = createCommandsHarness({
      list: async () => (holdInFlight ? pendingCommands.promise : DEFAULT_HOST_COMMANDS),
      listSkills: async () => (holdInFlight ? pendingSkills.promise : DEFAULT_HOST_SKILLS),
    })
    const store = await initializeCommandStore(harness)
    try {
      holdInFlight = true
      harness.list.mockClear()
      harness.listSkills.mockClear()

      const forcedLoad = store.loadSessionCommandDirectory('会话-A', true)
      await vi.waitFor(() => expect(harness.list).toHaveBeenCalledOnce())
      const sharedFirst = store.loadSessionCommandDirectory('会话-A')
      const sharedSecond = store.loadSessionCommandDirectory('会话-A')
      expect(harness.list).toHaveBeenCalledOnce()
      expect(harness.listSkills).toHaveBeenCalledOnce()

      pendingCommands.resolve(DEFAULT_HOST_COMMANDS)
      pendingSkills.resolve(DEFAULT_HOST_SKILLS)
      await expect(Promise.all([forcedLoad, sharedFirst, sharedSecond])).resolves.toEqual([
        true,
        true,
        true,
      ])
      expect(harness.list).toHaveBeenCalledOnce()
      expect(harness.listSkills).toHaveBeenCalledOnce()
    } finally {
      store.dispose()
    }
  })

  it('仅单侧目录出错时保留另一侧结果并记录局部错误，双侧皆失败时进入 error 状态', async () => {
    const cmdFailedHarness = createCommandsHarness({
      list: async () => {
        throw new Error('命令目录不可用')
      },
    })
    const cmdFailedStore = await initializeCommandStore(cmdFailedHarness)
    try {
      expect(cmdFailedStore.getSnapshot().sessionCommandDirectory).toMatchObject({
        status: 'ready',
        value: { commands: [], skills: DEFAULT_HOST_SKILLS },
        commandError: '命令目录不可用',
        skillError: null,
      })
    } finally {
      cmdFailedStore.dispose()
    }

    const skillFailedHarness = createCommandsHarness({
      listSkills: async () => {
        throw new Error('Skill 目录不可用')
      },
    })
    const skillFailedStore = await initializeCommandStore(skillFailedHarness)
    try {
      expect(skillFailedStore.getSnapshot().sessionCommandDirectory).toMatchObject({
        status: 'ready',
        value: { commands: DEFAULT_HOST_COMMANDS, skills: [] },
        commandError: null,
        skillError: 'Skill 目录不可用',
      })
    } finally {
      skillFailedStore.dispose()
    }

    const bothFailedHarness = createCommandsHarness({
      list: async () => {
        throw new Error('命令服务断开')
      },
      listSkills: async () => {
        throw new Error('Skill 服务断开')
      },
    })
    const bothFailedStore = new WorkspaceStore(bothFailedHarness.bridge, bothFailedHarness.storage)
    try {
      await bothFailedStore.initialize()
      await vi.waitFor(() => {
        expect(bothFailedStore.getSnapshot().sessionCommandDirectory.status).toBe('error')
      })
      expect(bothFailedStore.getSnapshot().sessionCommandDirectory).toMatchObject({
        value: null,
        error: '命令目录读取失败：命令服务断开；Skill 目录读取失败：Skill 服务断开',
        commandError: '命令服务断开',
        skillError: 'Skill 服务断开',
      })
    } finally {
      bothFailedStore.dispose()
    }
  })

  it('A→B→A 切回后旧目录响应迟到时不覆盖新目录结果', async () => {
    const staleCommands = createDeferred<readonly (typeof DEFAULT_HOST_COMMANDS)[number][]>()
    const staleSkills = createDeferred<readonly (typeof DEFAULT_HOST_SKILLS)[number][]>()
    const harness = createCommandsHarness({
      list: async sessionId => {
        const callsForA = harness.list.mock.calls.filter(([id]) => id === '会话-A').length
        if (sessionId === '会话-A' && callsForA === 1) return staleCommands.promise
        return [{ name: 'fresh-command', description: '新目录命令' }]
      },
      listSkills: async sessionId => {
        const callsForA = harness.listSkills.mock.calls.filter(([id]) => id === '会话-A').length
        if (sessionId === '会话-A' && callsForA === 1) return staleSkills.promise
        return [{ name: 'fresh-skill', description: '新目录 Skill', modelInvocable: true }]
      },
    })

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      const initTask = store.initialize()
      await vi.waitFor(() => expect(harness.list).toHaveBeenCalledWith('会话-A'))
      store.selectSession('会话-B')
      await vi.waitFor(() => expect(harness.list).toHaveBeenCalledWith('会话-B'))
      store.selectSession('会话-A')
      harness.emitHostFrame(makeCommandsChangedFrame())
      await initTask

      await vi.waitFor(() => {
        expect(store.getSnapshot().sessionCommandDirectory).toMatchObject({
          status: 'ready',
          value: { commands: [{ name: 'fresh-command' }], skills: [{ name: 'fresh-skill' }] },
        })
      })

      staleCommands.resolve(DEFAULT_HOST_COMMANDS)
      staleSkills.resolve(DEFAULT_HOST_SKILLS)
      await Promise.resolve()
      await Promise.resolve()
      expect(store.getSnapshot().sessionCommandDirectory.value).toMatchObject({
        commands: [{ name: 'fresh-command' }],
        skills: [{ name: 'fresh-skill' }],
      })
    } finally {
      store.dispose()
    }
  })

  it('stream-reset 丢弃旧目录请求并为当前会话重新拉取', async () => {
    const staleCommands = createDeferred<readonly (typeof DEFAULT_HOST_COMMANDS)[number][]>()
    const staleSkills = createDeferred<readonly (typeof DEFAULT_HOST_SKILLS)[number][]>()
    let commandAttempts = 0
    let skillAttempts = 0

    const harness = createCommandsHarness({
      list: async () => {
        commandAttempts += 1
        if (commandAttempts === 1) return staleCommands.promise
        return [{ name: 'reset-command', description: '重连目录命令' }]
      },
      listSkills: async () => {
        skillAttempts += 1
        if (skillAttempts === 1) return staleSkills.promise
        return [{ name: 'reset-skill', description: '重连目录 Skill', modelInvocable: true }]
      },
    })

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      const initTask = store.initialize()
      await vi.waitFor(() => expect(harness.list).toHaveBeenCalledTimes(1))

      harness.emitSessionFrame({ type: 'session/stream-reset' })
      await initTask
      await vi.waitFor(() => expect(harness.list).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => {
        expect(store.getSnapshot().sessionCommandDirectory.value).toMatchObject({
          commands: [{ name: 'reset-command' }],
          skills: [{ name: 'reset-skill' }],
        })
      })

      staleCommands.resolve(DEFAULT_HOST_COMMANDS)
      staleSkills.resolve(DEFAULT_HOST_SKILLS)
      await Promise.resolve()
      expect(store.getSnapshot().sessionCommandDirectory.value).toMatchObject({
        commands: [{ name: 'reset-command' }],
        skills: [{ name: 'reset-skill' }],
      })
    } finally {
      store.dispose()
    }
  })

  it('commands-changed 使全局会话目录失效，agent-preset-selected 仅使指定会话目录失效', async () => {
    const globalHarness = createCommandsHarness()
    const globalStore = await initializeCommandStore(globalHarness)
    try {
      await selectSessionAndWaitDirectory(globalStore, '会话-B')
      expect(globalHarness.list).toHaveBeenCalledTimes(2)

      globalHarness.emitHostFrame(makeCommandsChangedFrame())
      await vi.waitFor(() => expect(globalHarness.list).toHaveBeenCalledTimes(3))

      globalStore.selectSession('会话-A')
      await vi.waitFor(() => expect(globalHarness.list).toHaveBeenCalledTimes(4))
    } finally {
      globalStore.dispose()
    }

    const scopedHarness = createCommandsHarness()
    const scopedStore = await initializeCommandStore(scopedHarness)
    try {
      await selectSessionAndWaitDirectory(scopedStore, '会话-B')
      expect(scopedHarness.list).toHaveBeenCalledTimes(2)

      scopedHarness.emitHostFrame(makePresetSelectedFrame('会话-A'))
      await Promise.resolve()
      expect(scopedHarness.list).toHaveBeenCalledTimes(2)

      scopedStore.selectSession('会话-A')
      await vi.waitFor(() => expect(scopedHarness.list).toHaveBeenCalledTimes(3))
    } finally {
      scopedStore.dispose()
    }
  })
})
