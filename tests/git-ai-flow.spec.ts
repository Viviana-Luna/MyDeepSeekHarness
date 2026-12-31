/**
 * AI 提交前端流程状态机与方案编辑单元测试（运行在 Vitest Node 进程）：
 * 验证 `GitAiFlowController` 的确认门禁、防重入、失败续跑、取消复位与释放去重，
 * 以及批次重排/移动和共享载荷契约校验；每次用例结束在 `afterEach` 中释放控制器。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  moveGitAiItems,
  reorderGitAiBatch,
} from '../src/renderer/src/features/source-control/git-ai-edit.ts'
import {
  GitAiFlowController,
  type GitAiFlowOptions,
} from '../src/renderer/src/features/source-control/git-ai-flow.ts'
import { validateGitAiPayload } from '../src/shared/git-ai-validation.ts'

const activeControllers: GitAiFlowController[] = []

const SAMPLE_ANALYSIS = {
  id: 'test-id',
  items: [
    { id: 'a', relativePath: 'a.txt', mode: 'working' as const, requiresWholeFile: false },
    { id: 'b', relativePath: 'b.txt', mode: 'working' as const, requiresWholeFile: false },
  ],
  plan: {
    batches: [
      { message: '第一批', itemIds: ['a'] },
      { message: '第二批', itemIds: ['b'] },
    ],
    deferred: [],
  },
  excluded: [],
}

const SAMPLE_MODEL_CATALOG = {
  default: { provider: 'test', model: 'model' },
  current: { provider: 'test', model: 'model' },
  routable: true,
  routableProviders: ['test'],
  groups: [{ id: 'test', name: '测试提供方', models: [{ id: 'model', name: '测试模型' }] }],
  failures: [],
}

function createDeferred<T = unknown>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function createFlowHarness(remoteCall: GitAiFlowOptions['call']) {
  const controller = new GitAiFlowController({
    call: remoteCall,
    catalog: async () => SAMPLE_MODEL_CATALOG,
    models: SAMPLE_MODEL_CATALOG,
    openDiff: vi.fn(),
    refresh: vi.fn(async () => {}),
  })
  activeControllers.push(controller)
  return { controller, remoteCall }
}

afterEach(() => {
  for (const controller of activeControllers.splice(0)) {
    controller.dispose()
  }
})

describe('AI 提交前端流程状态机与编辑约束', () => {
  it('进入准备态不发送代码，取消分析后到达的迟到方案不会切入审阅态', async () => {
    const pendingAnalyze = createDeferred()
    const call = vi.fn<GitAiFlowOptions['call']>(async operation =>
      operation === 'gitAiAnalyze' ? pendingAnalyze.promise : {},
    )
    const { controller } = createFlowHarness(call)

    await controller.enter()
    expect(call).not.toHaveBeenCalled()

    const analyzeTask = controller.analyze()
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.snapshot().analyzing).toBe(true)

    await controller.release(false)
    pendingAnalyze.resolve(SAMPLE_ANALYSIS)
    await analyzeTask

    expect(controller.snapshot().phase).toBe('prepare')
    expect(controller.snapshot().analysis).toBeNull()
    expect(call.mock.calls[0]?.[1]).toMatchObject({
      provider: 'test',
      model: 'model',
      confirmed: true,
    })
  })

  it('同步阻断重复执行，部分失败后重试仅发送剩余未提交批次', async () => {
    const completedBatch = [{ ...SAMPLE_ANALYSIS.plan.batches[0]!, commitHash: '1'.repeat(40) }]
    const call = vi.fn<GitAiFlowOptions['call']>(async operation =>
      operation === 'gitAiAnalyze'
        ? SAMPLE_ANALYSIS
        : { completed: completedBatch, error: 'hook 拒绝', stale: false },
    )
    const { controller } = createFlowHarness(call)

    await controller.enter()
    await controller.analyze()

    const firstRun = controller.execute()
    await controller.execute()
    await firstRun
    expect(call.mock.calls.filter(([op]) => op === 'gitAiExecute')).toHaveLength(1)

    await controller.execute()
    expect(call.mock.calls.at(-1)?.[1]).toMatchObject({
      plan: { batches: [SAMPLE_ANALYSIS.plan.batches[1]] },
    })
    expect(controller.snapshot().completed).toEqual(completedBatch)
  })

  it('执行中调用 release 立即复位 running 与阶段状态，且迟到执行回包不重新置忙', async () => {
    const pendingExecute = createDeferred()
    const call = vi.fn<GitAiFlowOptions['call']>(async operation => {
      if (operation === 'gitAiAnalyze') return SAMPLE_ANALYSIS
      if (operation === 'gitAiExecute') return pendingExecute.promise
      return {}
    })
    const { controller } = createFlowHarness(call)

    await controller.enter()
    await controller.analyze()

    const executeTask = controller.execute()
    await Promise.resolve()
    expect(controller.snapshot().running).toBe(true)

    await controller.release(false)
    expect(controller.snapshot().running).toBe(false)
    expect(controller.snapshot().phase).toBe('prepare')

    pendingExecute.resolve({ completed: [], error: '', stale: false })
    await executeTask
    expect(controller.snapshot().running).toBe(false)
  })

  it('分析失败后重试分配新请求标识，且退出时不向后台补发多余释放', async () => {
    const call = vi.fn<GitAiFlowOptions['call']>(async () => {
      throw new Error('差异超过大小上限 256 KiB')
    })
    const { controller } = createFlowHarness(call)

    await controller.enter()
    await controller.analyze()
    expect(controller.snapshot()).toMatchObject({
      phase: 'prepare',
      analyzing: false,
      error: '差异超过大小上限 256 KiB',
    })

    await controller.analyze()
    await controller.release(true)

    expect(call.mock.calls.map(([op]) => op)).toEqual(['gitAiAnalyze', 'gitAiAnalyze'])
    expect(call.mock.calls[0]?.[1].id).not.toBe(call.mock.calls[1]?.[1].id)
  })

  it('批次重排、延后、合并与新建空批次均保持变更标识集合守恒', () => {
    const reordered = reorderGitAiBatch(SAMPLE_ANALYSIS.plan, 1, -1)
    expect(reordered.batches[0]?.itemIds).toEqual(['b'])

    const deferred = moveGitAiItems(reordered, ['a'], -1)
    expect(deferred.deferred).toEqual(['a'])

    const merged = moveGitAiItems(deferred, ['a'], 0)
    expect(merged.batches).toHaveLength(1)
    expect(merged.batches[0]?.itemIds).toEqual(['b', 'a'])

    const splitIntoNewBatch = moveGitAiItems(merged, ['a'], -2)
    expect(splitIntoNewBatch.batches[1]?.message).toBe('')
  })

  it('共享校验器放行合法请求并拦截未确认发送、非法标识与未声明字段', () => {
    const validRequest = {
      id: 'test',
      scope: { staged: true, working: true, untracked: true },
      provider: 'test',
      model: 'model',
      confirmed: true,
    }

    expect(validateGitAiPayload('gitAiAnalyze', validRequest)).toEqual(validRequest)
    expect(() =>
      validateGitAiPayload('gitAiAnalyze', { ...validRequest, confirmed: false }),
    ).toThrow('确认')
    expect(() =>
      validateGitAiPayload('gitAiAnalyze', { ...validRequest, patch: '任意补丁' }),
    ).toThrow('字段')
    expect(() => validateGitAiPayload('gitAiDiff', { id: 'test', itemId: '../outside' })).toThrow(
      '标识',
    )
    expect(() => validateGitAiPayload('gitAiRelease', { id: 'test', projectId: '伪造' })).toThrow(
      '字段',
    )
  })
})
