/**
 * 主进程 AI 提交方案生命周期控制器。
 * 运行在 Electron 主进程；登记每个项目在当前窗口内的 AI 提交方案所有权，
 * 校验执行载荷并绑定页面导航、渲染进程崩溃与窗口关闭事件，确保离开页面时释放后台方案。
 */

import type { BrowserWindow } from 'electron'
import { parseGitAiPlan } from '../../runtime/workspace/git-ai-plan.ts'
import type { GitAiPayload } from '../../shared/git-ai.ts'
import { validateGitAiPayload } from '../../shared/git-ai-validation.ts'

const ITEM_HASH_PATTERN = /^[a-f0-9]{64}$/u

/** 创建 AI 提交方案控制器所需的窗口与后台调用依赖。 */
export interface GitAiControllerOptions {
  readonly window: BrowserWindow
  call(projectId: string, operation: string, payload: Record<string, unknown>): Promise<unknown>
}

function isReleaseOperation(operation: string): boolean {
  return operation === 'gitAiRelease' || operation === 'gitAiCancel'
}

function verifyExecutionPlan(plan: NonNullable<GitAiPayload['plan']>): void {
  if (!Array.isArray(plan.batches) || !Array.isArray(plan.deferred)) {
    throw new Error('AI 提交方案格式无效')
  }
  const batchIds = plan.batches.flatMap(batch =>
    Array.isArray(batch?.itemIds) ? batch.itemIds : [],
  )
  const allIds = [...batchIds, ...plan.deferred]
  if (allIds.some(id => typeof id !== 'string' || !ITEM_HASH_PATTERN.test(id))) {
    throw new Error('AI 提交方案标识无效')
  }
  parseGitAiPlan(JSON.stringify(plan), allIds)
}

class GitAiOwnershipLedger {
  private readonly activeByProject = new Map<string, string>()
  private generation = 0

  constructor(
    private readonly releaseRemote: (projectId: string, requestId: string) => Promise<unknown>,
  ) {}

  get currentGeneration(): number {
    return this.generation
  }

  owns(projectId: string, requestId: string): boolean {
    return this.activeByProject.get(projectId) === requestId
  }

  acquire(projectId: string, requestId: string): void {
    if (this.activeByProject.has(projectId)) {
      throw new Error('此项目已有 AI 提交方案，请先退出或取消')
    }
    this.activeByProject.set(projectId, requestId)
  }

  assertOwned(projectId: string, requestId: string): void {
    if (!this.owns(projectId, requestId)) {
      throw new Error('AI 提交方案不属于当前窗口')
    }
  }

  releaseIfMatches(projectId: string, requestId: string): void {
    if (this.owns(projectId, requestId)) {
      this.activeByProject.delete(projectId)
    }
  }

  resetAll(): void {
    this.generation += 1
    const snapshot = [...this.activeByProject.entries()]
    this.activeByProject.clear()
    for (const [projectId, requestId] of snapshot) {
      void this.releaseRemote(projectId, requestId).catch(() => {})
    }
  }
}

/**
 * 创建绑定指定主窗口的 AI 提交动作调用器。
 * 仅在发送方与项目授权复核通过后调用；页面导航、崩溃或窗口关闭时自动释放全部在途方案。
 * @throws 参数不合法、跨窗口越权、方案冲突或页面已关闭导致结果作废时抛出中文错误。
 */
export function createGitAiController(
  options: GitAiControllerOptions,
): (projectId: string, operation: string, value: Record<string, unknown>) => Promise<unknown> {
  const ledger = new GitAiOwnershipLedger((projectId, id) =>
    options.call(projectId, 'gitAiRelease', { id }),
  )
  const clearAll = (): void => ledger.resetAll()
  options.window.webContents.on('did-navigate', clearAll)
  options.window.webContents.on('render-process-gone', clearAll)
  options.window.once('closed', clearAll)

  return async (projectId: string, operation: string, value: Record<string, unknown>) => {
    const payload = validateGitAiPayload(operation, value)
    const requestId = payload.id!

    // 分析失败或页面清理已撤销所有权时，重复释放/取消直接返回成功，绝不转发去释放其他方案。
    if (isReleaseOperation(operation) && !ledger.owns(projectId, requestId)) {
      return { released: true }
    }
    if (operation === 'gitAiExecute') {
      verifyExecutionPlan(payload.plan!)
    }

    const startGeneration = ledger.currentGeneration
    if (operation === 'gitAiAnalyze') {
      ledger.acquire(projectId, requestId)
    } else {
      ledger.assertOwned(projectId, requestId)
    }

    try {
      const result = await options.call(projectId, operation, value)
      if (startGeneration !== ledger.currentGeneration) {
        await options.call(projectId, 'gitAiRelease', { id: requestId }).catch(() => {})
        throw new Error('AI 提交页面已关闭，结果已丢弃')
      }
      if (isReleaseOperation(operation)) {
        ledger.releaseIfMatches(projectId, requestId)
      }
      return result
    } catch (error) {
      if (operation === 'gitAiAnalyze') {
        ledger.releaseIfMatches(projectId, requestId)
      }
      throw error
    }
  }
}
