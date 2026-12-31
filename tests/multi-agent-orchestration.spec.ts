/**
 * 跨 ACP / 原生双向多 Agent 编排核心护栏与生命周期单测：
 * 验证配置规范化与落盘、Profile 白名单、嵌套深度防套娃（默认 1、最高 2）、
 * 单会话并发上限（默认 3）、超时回收、父会话关闭级联中止以及 `acp` SubagentProvider 行为。
 */
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAcpSubagentProvider,
  type AcpSubagentBridgeHost,
  type NativeAgentLike,
} from '../packages/desktop-services/src/orchestration-native-channel.ts'
import {
  OrchestrationRunTracker,
  OrchestrationSettingsStore,
} from '../packages/desktop-services/src/orchestration-store.ts'
import {
  canDelegateAtNextDepth,
  DEFAULT_ORCHESTRATION_SETTINGS,
  isAcpProfileAllowedForSubagent,
  normalizeOrchestrationSettings,
} from '../src/shared/multi-agent.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('多 Agent 编排配置校验与持久化', () => {
  it('强制将嵌套深度限制在 1..2、并发限制在 1..6，并校验 ACP 白名单', async () => {
    const normalized = normalizeOrchestrationSettings({
      maxNestingDepth: 99,
      maxConcurrentPerSession: 42,
      acpProfileAllowlistMode: 'selected',
      allowedAcpProfileIds: ['p-alpha', 'p-alpha'],
    })
    expect(normalized.maxNestingDepth).toBe(2)
    expect(normalized.maxConcurrentPerSession).toBe(6)
    expect(normalized.allowedAcpProfileIds).toEqual(['p-alpha'])
    expect(isAcpProfileAllowedForSubagent(normalized, 'p-alpha')).toBe(true)
    expect(isAcpProfileAllowedForSubagent(normalized, 'p-beta')).toBe(false)
    expect(canDelegateAtNextDepth(0, 1)).toBe(true)
    expect(canDelegateAtNextDepth(1, 1)).toBe(false)
    expect(canDelegateAtNextDepth(1, 2)).toBe(true)
    expect(canDelegateAtNextDepth(2, 2)).toBe(false)

    const dir = await mkdtemp(join(tmpdir(), 'mydsh-orch-settings-'))
    tempDirs.push(dir)
    const store = new OrchestrationSettingsStore(dir)
    expect(await store.read()).toEqual(DEFAULT_ORCHESTRATION_SETTINGS)
    const updated = await store.update({
      allowNativeToAcp: false,
      maxNestingDepth: 2,
      defaultAcpProfileId: 'builtin-antigravity',
    })
    expect(updated.allowNativeToAcp).toBe(false)
    expect(updated.maxNestingDepth).toBe(2)
    const reloaded = new OrchestrationSettingsStore(dir)
    expect((await reloaded.read()).defaultAcpProfileId).toBe('builtin-antigravity')
  })

  it('编排配置在 Windows 瞬态占用时退避重试，持久失败时保留原状态并清理临时文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mydsh-orch-retry-'))
    tempDirs.push(dir)
    const wait = vi.fn().mockResolvedValue(undefined)
    let mode: 'transient' | 'fail' = 'transient'
    let faultsLeft = 1
    const controlledRename: typeof rename = async (source, destination) => {
      if (mode === 'fail') {
        throw Object.assign(new Error('编排配置持续占用'), { code: 'EPERM' })
      }
      if (faultsLeft > 0) {
        faultsLeft -= 1
        throw Object.assign(new Error('编排配置短暂占用'), { code: 'EBUSY' })
      }
      await rename(source, destination)
    }

    const store = new OrchestrationSettingsStore(dir, {
      platform: 'win32',
      rename: controlledRename,
      wait,
    })
    const updated = await store.update({ maxNestingDepth: 2 })
    expect(updated.maxNestingDepth).toBe(2)
    expect(wait).toHaveBeenCalledWith(20)

    mode = 'fail'
    await expect(store.update({ maxConcurrentPerSession: 5 })).rejects.toThrow('编排配置持续占用')
    expect(store.snapshot().maxConcurrentPerSession).toBe(
      DEFAULT_ORCHESTRATION_SETTINGS.maxConcurrentPerSession,
    )
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('OrchestrationRunTracker 护栏与级联回收', () => {
  it('拦截超深度嵌套与超并发派生，并在父会话销毁时级联中止全部在途子代理', async () => {
    const tracker = new OrchestrationRunTracker()
    const settings = normalizeOrchestrationSettings({
      maxNestingDepth: 1,
      maxConcurrentPerSession: 2,
    })

    // 深度已为 1 时拒绝再次派生（防套娃）
    expect(() =>
      tracker.beginRun(
        {
          parentSessionId: 'child-1',
          parentEngine: 'native',
          direction: 'native-to-acp',
          targetEngine: 'acp',
          targetLabel: 'Antigravity',
          label: '嵌套任务',
          prompt: '再派一层',
          parentDepth: 1,
        },
        settings,
      ),
    ).toThrow(/最大嵌套深度/u)

    const disposeA = vi.fn()
    const disposeB = vi.fn()
    const runA = tracker.beginRun(
      {
        parentSessionId: 'parent-1',
        parentEngine: 'native',
        direction: 'native-to-acp',
        targetEngine: 'acp',
        targetLabel: 'Antigravity',
        label: '任务 A',
        prompt: '分析 A',
        parentDepth: 0,
      },
      settings,
    )
    runA.setDisposer(disposeA)

    const runB = tracker.beginRun(
      {
        parentSessionId: 'parent-1',
        parentEngine: 'native',
        direction: 'native-to-acp',
        targetEngine: 'acp',
        targetLabel: 'Antigravity',
        label: '任务 B',
        prompt: '分析 B',
        parentDepth: 0,
      },
      settings,
    )
    runB.setDisposer(disposeB)

    // 并发数达到上限 2，第 3 个被拒
    expect(() =>
      tracker.beginRun(
        {
          parentSessionId: 'parent-1',
          parentEngine: 'native',
          direction: 'native-to-acp',
          targetEngine: 'acp',
          targetLabel: 'Antigravity',
          label: '任务 C',
          prompt: '分析 C',
          parentDepth: 0,
        },
        settings,
      ),
    ).toThrow(/并发子代理数已达上限/u)

    // 父会话销毁触发级联回收
    const cancelledCount = await tracker.cancelAllForParent('parent-1')
    expect(cancelledCount).toBe(2)
    expect(disposeA).toHaveBeenCalledOnce()
    expect(disposeB).toHaveBeenCalledOnce()
    expect(runA.signal.aborted).toBe(true)
    expect(tracker.activeCountForParent('parent-1')).toBe(0)
    expect(tracker.getRun(runA.runId)?.status).toBe('aborted')
  })
})

describe('原生 → ACP SubagentProvider 集成', () => {
  it('按白名单与默认兜底选取 ACP Profile 执行委派并输出卡片结果', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mydsh-orch-provider-'))
    tempDirs.push(dir)
    const settingsStore = new OrchestrationSettingsStore(dir)
    await settingsStore.update({
      allowNativeToAcp: true,
      acpProfileAllowlistMode: 'selected',
      allowedAcpProfileIds: ['p-allowed'],
    })
    const tracker = new OrchestrationRunTracker()
    const acpHost: AcpSubagentBridgeHost = {
      listEnabledProfiles: async () => ({
        enabled: true,
        profiles: [
          {
            id: 'p-blocked',
            revision: 1,
            name: 'Blocked ACP',
            builtin: null,
            command: 'echo',
            args: [],
            sandbox: true,
            defaultDomains: [],
            disabled: false,
          },
          {
            id: 'p-allowed',
            revision: 1,
            name: 'Allowed ACP',
            builtin: 'antigravity',
            command: 'agy',
            args: [],
            sandbox: true,
            defaultDomains: [],
            disabled: false,
          },
        ],
      }),
      runSubagentTask: async ({ profileId, onStep }) => {
        expect(profileId).toBe('p-allowed')
        onStep?.({ kind: 'tool', title: 'read_file (completed)' })
        return { stopReason: 'completed', outputText: '代码审查通过，无高危问题。' }
      },
    }

    const provider = createAcpSubagentProvider(
      {
        ctx: { get: () => undefined },
        settingsStore,
        tracker,
        getAcpHost: () => acpHost,
      },
      new Map(),
    )
    expect(provider.name).toBe('acp')
    const fakeParent: NativeAgentLike = {
      id: 'native-parent-1',
      options: {},
      session: { header: {} },
    }

    const run = await provider.start({
      cwd: dir,
      label: '安全审阅',
      prompt: [{ type: 'text', text: '检查 auth.ts 漏洞' }],
      parent: fakeParent,
      signal: new AbortController().signal,
    })
    const settled = await run.result
    expect(settled.stopReason).toBe('completed')
    const cards = tracker.listRuns('native-parent-1')
    expect(cards).toHaveLength(1)
    expect(cards[0]?.status).toBe('completed')
    expect(cards[0]?.targetLabel).toBe('Allowed ACP')
    expect(cards[0]?.resultSummary).toContain('代码审查通过')
  })
})
