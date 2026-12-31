/**
 * AI 提交模型输入投影器：运行在后台 Runtime 进程，从已校验的仓库快照中裁剪出有界的
 * 只读差异载荷，不向模型暴露原始文件内容或索引字节，不持有外部资源。
 */
import type { GitAiExcludedChange, GitAiItem, GitAiScope } from '../../shared/git-ai.ts'
import { GitAiError } from './git-ai-errors.ts'
import type { GitAiSnapshot } from './git-ai-snapshot.ts'

const MAX_MODEL_DIFF_BYTES = 256 * 1024

export type { GitAiExcludedChange, GitAiScope }

/** 提供给模型做分组参考的单条只读变更描述，不包含可写内容或索引元数据。 */
export interface GitAiChange extends GitAiItem {
  patch: string
}

/** 经字节预算检查后的模型输入集合以及未纳入分析的排除列表。 */
export interface GitAiChanges {
  items: GitAiChange[]
  excluded: GitAiExcludedChange[]
}

/**
 * 从后台仓库快照投影出供模型分析的只读差异载荷，并强制校验 256 KiB 总预算。
 * 调用方必须在取得用户明确发送确认后再调用本函数。
 * @throws 差异序列化体积超过 256 KiB 时抛出 `GitAiError`，不向模型发送任何内容。
 */
export function captureGitAiChanges(snapshot: GitAiSnapshot): GitAiChanges {
  const items: GitAiChange[] = snapshot.items.map(item => ({
    id: item.id,
    relativePath: item.relativePath,
    mode: item.mode,
    patch: item.patch,
    requiresWholeFile: item.requiresWholeFile,
  }))
  const payloadBytes = Buffer.byteLength(JSON.stringify({ changes: items }), 'utf8')
  if (payloadBytes > MAX_MODEL_DIFF_BYTES) {
    const sizeKiB = Math.ceil(payloadBytes / 1024)
    throw new GitAiError(
      `待分析的差异约 ${String(sizeKiB)} KiB，超过大小上限 256 KiB。请取消部分分析类别，或手动暂存部分文件后仅分析暂存区；本次未向模型发送内容`,
    )
  }
  return { items, excluded: snapshot.excluded }
}
