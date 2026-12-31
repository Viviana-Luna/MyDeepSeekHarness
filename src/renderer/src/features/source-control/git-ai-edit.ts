/**
 * AI 分批提交方案的前端纯数据编辑工具：运行在 renderer。
 * 仅对后台快照中既有的变更条目标识执行归属移动与批次排序，不构造路径、补丁或 Git 命令，
 * 不持有任何副作用或运行时资源。
 */
import type { GitAiPlan } from '../../../../shared/git-ai.ts'

const TARGET_DEFERRED = -1
const TARGET_NEW_BATCH = -2

/**
 * 将指定变更条目标识移动至已有批次、新建独立批次（-2）或暂不提交区（-1），并移除由此产生的空批次。
 * 参数 target >= 0 时表示目标批次下标；原批次中若出现重复标识会被先剔除后再追加到目标位置。
 */
export function moveGitAiItems(plan: GitAiPlan, ids: string[], target: number): GitAiPlan {
  const moving = new Set(ids)
  const nextBatches = plan.batches.map((batch, index) => {
    const remaining = batch.itemIds.filter(id => !moving.has(id))
    return {
      ...batch,
      itemIds: index === target ? [...remaining, ...ids] : remaining,
    }
  })
  if (target === TARGET_NEW_BATCH) {
    nextBatches.push({ message: '', itemIds: [...ids] })
  }
  const remainingDeferred = plan.deferred.filter(id => !moving.has(id))
  return {
    batches: nextBatches.filter(batch => batch.itemIds.length > 0),
    deferred: target === TARGET_DEFERRED ? [...remainingDeferred, ...ids] : remainingDeferred,
  }
}

/** 按指定偏移量交换待提交批次顺序，目标越界时原样返回原方案引用。 */
export function reorderGitAiBatch(plan: GitAiPlan, index: number, offset: number): GitAiPlan {
  const destination = index + offset
  if (destination < 0 || destination >= plan.batches.length) return plan
  const batches = [...plan.batches]
  const current = batches[index]!
  batches[index] = batches[destination]!
  batches[destination] = current
  return { ...plan, batches }
}
