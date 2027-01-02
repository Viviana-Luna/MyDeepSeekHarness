// @vitest-environment jsdom
/**
 * 前端插件插槽生命周期与恢复单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖内置插件领域装配、父子插槽级联释放、重复与未声明插槽拦截、浮岛元数据校验、
 * `callRemote` 取消语义、作用域隔离 React 贡献清理，以及 `FrontendPluginLoader` 升级失败自动回滚。
 * 每个用例负责在 `finally` 中释放 `UiRuntime`、`FrontendPluginLoader` 及 DOM/Spy 替身。
 */
import type { Context } from '@deepseek-ai/cordis'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { createElement as h, useEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'
// 必须先导入 react.tsx 再导入 builtin.tsx，避免循环依赖导致 builtinUiPlugins 在初始化阶段处于 TDZ。
import {
  PluginActions,
  PluginNotifications,
  PluginToolResult,
  UiRuntimeContext,
} from '../src/renderer/src/plugins/react.tsx'
import { builtinUiPlugins } from '../src/renderer/src/plugins/builtin.tsx'
import { FrontendPluginLoader } from '../src/renderer/src/plugins/loader.ts'
import { UiRuntime } from '../src/renderer/src/plugins/registry.ts'
import { callRemote } from '../src/renderer/src/plugins/sdk.ts'
import { SlotCore } from '../src/renderer/src/plugins/slot-core.ts'
import type {
  DesktopBridge,
  FrontendPluginDescriptor,
} from '../src/renderer/src/platform/contracts.ts'
import * as desktopService from '../src/renderer/src/services/desktop.ts'
import type { ConversationToolItem } from '../src/shared/session-projection.ts'

const StubGlyph = () => null

function sortedWinnerIds(runtime: UiRuntime, slotName: string): string[] {
  return runtime.slots.core
    .winners<{ id: string }>(slotName)
    .map(entry => entry.component.id)
    .toSorted()
}

function createPluginDescriptor(
  version: string,
  previousVersion?: string,
): FrontendPluginDescriptor {
  return {
    id: 'example.view',
    version,
    entryUrl: `mydsh-plugin://example.view/${version}/entry.js`,
    ...(previousVersion ? { previousVersion } : {}),
  }
}

function createSampleReadToolItem(): ConversationToolItem {
  return {
    type: 'tool',
    seq: 1,
    latestSeq: 1,
    time: 0,
    endTime: 1,
    turn: 1,
    callId: 'read-1',
    name: 'read',
    summary: '读取',
    argumentsText: '{}',
    resultText: '原文',
    status: 'settled',
    isError: false,
  }
}

function installSyntheticScriptLoader(onCandidateLoad: () => void) {
  const nativeAppend = document.head.append.bind(document.head)
  return vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
    nativeAppend(...nodes)
    for (const node of nodes) {
      if (!(node instanceof HTMLScriptElement)) continue
      queueMicrotask(() => {
        // 模拟浏览器执行插件脚本时的 `document.currentScript` 上下文绑定。
        Object.defineProperty(document, 'currentScript', { configurable: true, value: node })
        try {
          const isCandidate = node.src.includes('/2.0.0/')
          if (isCandidate) {
            onCandidateLoad()
          }
          window['__MYDSH_PLUGINS__']!.define('example.view', (_require, _module, exports) => {
            ;(exports as { apply(ctx: Context): void }).apply = ctx => {
              if (isCandidate) {
                throw new Error('候选入口无效')
              }
              ctx.mydshSlots.register({ name: 'modes', key: 'restored' }, '上一版')
            }
          })
        } finally {
          Reflect.deleteProperty(document, 'currentScript')
        }
        node.dispatchEvent(new Event('load'))
      })
    }
  })
}

describe('界面插件插槽生命周期', () => {
  it('按业务领域独立装配内置贡献，逐个卸载领域插件时不影响其余领域', async () => {
    const runtime = new UiRuntime()
    try {
      await Promise.all(builtinUiPlugins.map(item => runtime.install(item.id, item.plugin)))

      expect(sortedWinnerIds(runtime, 'modes')).toEqual([
        'acp',
        'browser',
        'changes',
        'command-watch',
        'connections',
        'conversation',
        'database',
        'files',
        'github',
        'plugins',
        'subagent-watch',
        'terminal',
        'trajectory',
      ])
      expect(sortedWinnerIds(runtime, 'islands')).toEqual([
        'acp',
        'browser',
        'changes',
        'connections',
        'conversation',
        'file-outline-tasks',
        'files',
        'git-history',
        'github',
        'plan-preview',
        'plugins',
        'session-info',
        'subagents',
        'terminal',
      ])
      expect(sortedWinnerIds(runtime, 'settings')).toEqual([
        'appearance',
        'archived-sessions',
        'automation',
        'general',
        'github',
        'models',
        'orchestration',
        'presets',
        'projects',
        'shortcuts',
      ])
      expect(runtime.slots.core.winners('composer.readings')).toHaveLength(0)
      expect(runtime.slots.core.winners('composer.actions')).toHaveLength(0)
      expect(runtime.slots.core.winners('session.info')).toHaveLength(1)
      expect(runtime.slots.core.winners('workspace.alerts')).toHaveLength(2)

      await runtime.uninstall('mydsh.session-ui')
      expect(sortedWinnerIds(runtime, 'modes')).toEqual([
        'acp',
        'browser',
        'changes',
        'command-watch',
        'connections',
        'database',
        'files',
        'github',
        'plugins',
        'subagent-watch',
        'terminal',
      ])
      expect(sortedWinnerIds(runtime, 'islands')).toEqual([
        'acp',
        'browser',
        'changes',
        'connections',
        'file-outline-tasks',
        'files',
        'git-history',
        'github',
        'plugins',
        'subagents',
        'terminal',
      ])
      const filesIsland = runtime.slots.core
        .winners<{ id: string; placements: string[] }>('islands')
        .find(item => item.component.id === 'files')
      expect(filesIsland?.component.placements).toEqual(['main'])
      expect(sortedWinnerIds(runtime, 'settings')).toEqual([
        'appearance',
        'archived-sessions',
        'automation',
        'general',
        'github',
        'models',
        'orchestration',
        'presets',
        'projects',
        'shortcuts',
      ])
      expect(runtime.slots.core.winners('session.info')).toHaveLength(1)

      await runtime.uninstall('mydsh.source-control-ui')
      expect(runtime.slots.core.winners('session.info')).toHaveLength(0)
      expect(runtime.slots.core.winners('workspace.alerts')).toHaveLength(1)

      await runtime.uninstall('mydsh.acp-ui')
      expect(runtime.slots.core.winners('workspace.alerts')).toHaveLength(0)

      await runtime.uninstall('mydsh.connections-ui')
      expect(runtime.slots.core.winners('composer.actions')).toHaveLength(0)
    } finally {
      await runtime.dispose()
    }
  })

  it('按顺序排序子插槽贡献，父插件停用后级联撤销声明并使既有引用失效', async () => {
    const runtime = new UiRuntime()
    const core = runtime.slots.core
    try {
      await runtime.install('parent', {
        inject: ['mydshSlots'],
        apply(ctx) {
          ctx.mydshSlots.register(
            {
              name: 'modes',
              key: 'fixture',
              children: { actions: { kind: 'list', scope: 'session' } },
            },
            null,
          )
          ctx.mydshSlots.registerIsland({
            id: 'fixture.island',
            label: '测试浮岛',
            icon: StubGlyph,
            component: StubGlyph,
            placements: ['right'],
            scope: 'session',
          })
        },
      })

      await runtime.install('child', {
        inject: ['mydshSlots'],
        apply(ctx) {
          ctx.mydshSlots.register({ name: 'actions', id: 'second', order: 2 }, '第二项')
          ctx.mydshSlots.register(
            {
              name: 'actions',
              id: 'first',
              order: 1,
              children: { details: { kind: 'single', scope: 'session' } },
            },
            '第一项',
          )
          ctx.mydshSlots.register({ name: 'details' }, '详情')
        },
      })

      expect(core.winners<string>('actions').map(item => item.component)).toEqual([
        '第一项',
        '第二项',
      ])
      expect(core.winners('islands')).toHaveLength(1)

      const staleDetail = core.entries('details')[0]!
      let notifications = 0
      const unsubscribe = core.subscribe('actions', () => {
        notifications += 1
      })

      await runtime.uninstall('parent')
      await runtime.uninstall('child')
      expect(core.isLive(staleDetail)).toBe(false)
      expect(core.spec('details')).toBeUndefined()
      expect(core.entries('actions')).toEqual([])
      expect(core.entries('islands')).toEqual([])

      await Promise.resolve()
      expect(notifications).toBe(1)
      unsubscribe()
    } finally {
      await runtime.dispose()
    }
  })

  it('拒绝未声明插槽与重复键位注册，释放后重新声明会递增代际并允许重新占用', () => {
    const core = new SlotCore()
    expect(() => core.register({ name: 'missing' }, null)).toThrow('尚未由父组件声明')

    const disposeRoot = core.register(
      { name: 'root', children: { main: { kind: 'keyed', scope: 'application' } } },
      null,
    )
    core.register({ name: 'main', key: 'files' }, null)
    expect(() => core.register({ name: 'main', key: 'files' }, null)).toThrow('已被占用')

    const previousEpoch = core.declarationEpoch('main')
    disposeRoot()

    core.register(
      { name: 'root', children: { main: { kind: 'keyed', scope: 'application' } } },
      null,
    )
    expect(core.declarationEpoch('main')).toBeGreaterThan(previousEpoch)
    expect(() => core.register({ name: 'main', key: 'files' }, null)).not.toThrow()
  })

  it('拦截作用域或组件元数据非法的浮岛注册且不残留脏条目', async () => {
    const runtime = new UiRuntime()
    try {
      await expect(
        runtime.install('invalid-scope', {
          apply(ctx) {
            ctx.mydshSlots.registerIsland({
              id: 'invalid.scope',
              label: '错误作用域',
              icon: StubGlyph,
              component: StubGlyph,
              placements: ['right'],
              scope: 'application',
            } as never)
          },
        }),
      ).rejects.toThrow('作用域必须是 session、project 或 window')

      await expect(
        runtime.install('invalid-component', {
          apply(ctx) {
            ctx.mydshSlots.registerIsland({
              id: 'invalid.component',
              label: '错误组件',
              icon: StubGlyph,
              component: [] as never,
              placements: ['right'],
              scope: 'session',
            })
          },
        }),
      ).rejects.toThrow('标识、名称、图标、组件或顺序无效')

      expect(runtime.slots.core.entries('islands')).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })
})

describe('扩展贡献与失败恢复', () => {
  it('中止远程调用时仅向桌面桥传递请求编号，并拒绝发起已中止信号的调用', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const call = vi.fn<DesktopBridge['remote']['call']>(() => deferred.promise)
    const cancelCall = vi.fn(async () => {})
    const bridgeSpy = vi
      .spyOn(desktopService, 'getDesktopBridge')
      .mockReturnValue({ remote: { call, cancelCall } } as unknown as DesktopBridge)

    try {
      const controller = new AbortController()
      const inflight = callRemote('example/read', { path: 'README.md' }, controller.signal)
      const assertion = expect(inflight).rejects.toMatchObject({ name: 'AbortError' })
      controller.abort()
      await assertion

      expect(call).toHaveBeenCalledWith(
        'example/read',
        { path: 'README.md' },
        expect.stringMatching(/^\d+$/u),
      )
      expect(cancelCall).toHaveBeenCalledWith(call.mock.calls[0]![2])

      await expect(callRemote('example/read', {}, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(call).toHaveBeenCalledTimes(1)
    } finally {
      deferred.resolve(null)
      bridgeSpy.mockRestore()
    }
  })

  it('切换作用域时重新挂载动作，停用插件后释放通知、切换阻塞与自定义工具渲染', async () => {
    const runtime = new UiRuntime()
    let effectCleanups = 0
    const ScopedAction = () => {
      useEffect(
        () => () => {
          effectCleanups += 1
        },
        [],
      )
      return h('span', null, '动作')
    }

    await runtime.install('views', {
      apply(ctx) {
        ctx.mydshSlots.registerAction('composer.actions', 'action', ScopedAction)
        ctx.mydshSlots.registerToolResult('read', ({ item }) =>
          h('strong', null, `读取结果：${item.resultText}`),
        )
        ctx.mydshSlots.registerAction(
          'shell.notifications',
          'later',
          () => h('span', null, '后通知'),
          20,
        )
        ctx.mydshSlots.registerAction(
          'shell.notifications',
          'first',
          () => h('span', null, '先通知'),
          10,
        )
        ctx.mydshSlots.blockSwitch('扩展笔记尚未保存')
      },
    })

    const toolItem = createSampleReadToolItem()
    const renderScopedTree = (scopeKey: string) =>
      h(
        UiRuntimeContext.Provider,
        { value: runtime },
        h(PluginActions, { name: 'composer.actions', scopeKey }),
        h(PluginToolResult, { item: toolItem, scopeKey, fallback: '原文' }),
        h(PluginNotifications),
      )

    const view = render(renderScopedTree('session-one'))
    try {
      expect(screen.getByText('读取结果：原文')).toBeTruthy()
      expect(screen.getByRole('status').textContent).toBe('先通知后通知')
      expect(runtime.slots.busyReasons).toEqual(['扩展笔记尚未保存'])

      view.rerender(renderScopedTree('session-two'))
      expect(effectCleanups).toBe(1)

      await act(async () => {
        await runtime.uninstall('views')
      })
      expect(effectCleanups).toBe(2)
      expect(runtime.slots.busyReasons).toEqual([])
      expect(screen.getByText('原文')).toBeTruthy()
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      cleanup()
      await runtime.dispose()
    }
  })

  it('前端候选版本初始化失败时回滚至上一版本，重复变更通知不触发二次加载或回滚', async () => {
    const runtime = new UiRuntime()
    let activeDescriptor = createPluginDescriptor('1.0.0')
    let emitPluginsChanged: (() => void) | undefined
    let candidateLoadCount = 0

    const rollbackCall = vi.fn(async () => {
      activeDescriptor = createPluginDescriptor('1.0.0')
      emitPluginsChanged?.()
      return {}
    })
    const appendSpy = installSyntheticScriptLoader(() => {
      candidateLoadCount += 1
    })
    const reportStatus = vi.fn()

    const loader = new FrontendPluginLoader(
      runtime,
      {
        getFrontendPlugins: async () => [activeDescriptor],
        onFrontendPluginsChanged: listener => {
          emitPluginsChanged = listener
          return () => {}
        },
        host: { call: rollbackCall },
      },
      reportStatus,
    )

    try {
      loader.start()
      await waitFor(() => {
        expect(runtime.slots.core.entries('modes')).toHaveLength(1)
      })

      activeDescriptor = createPluginDescriptor('2.0.0', '1.0.0')
      emitPluginsChanged?.()
      await waitFor(() => {
        expect(reportStatus).toHaveBeenCalledWith(expect.stringContaining('已恢复 1.0.0'))
      })

      emitPluginsChanged?.()
      emitPluginsChanged?.()
      await waitFor(() => {
        expect(runtime.slots.core.winners('modes')[0]?.component).toBe('上一版')
      })

      expect(rollbackCall).toHaveBeenCalledExactlyOnceWith('mydshPlugins.rollback', {
        id: 'example.view',
      })
      expect(candidateLoadCount).toBe(1)
    } finally {
      await loader.dispose()
      await runtime.dispose()
      appendSpy.mockRestore()
    }
  })
})
