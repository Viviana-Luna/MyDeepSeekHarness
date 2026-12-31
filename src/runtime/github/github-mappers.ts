/**
 * GitHub REST API 响应映射与仓库路径辅助：将原始 JSON 载荷归一化为强类型 PR / Issue / Check 摘要，
 * 提供 `encodeURIComponent` 编码的仓库 API 前缀与远端优先级排序。
 * 纯函数模块，运行在后台 Runtime 与单元测试中。
 */
import type {
  GitHubCheckRunItem,
  GitHubIssueSummary,
  GitHubPrChecksResult,
  GitHubPullRequestSummary,
  GitHubRepoRef,
} from '../../shared/github.ts'

/** 从凭据记录载荷中安全提取非空 PAT 字符串。 */
export function readPatFromRecord(
  record: { readonly payload?: unknown } | undefined,
): string | null {
  if (!record || typeof record.payload !== 'object' || record.payload === null) return null
  const token = (record.payload as { token?: unknown }).token
  return typeof token === 'string' && token.trim() !== '' ? token.trim() : null
}

/** 将 GitHub Pull Request JSON 归一化为前端摘要对象。 */
export function mapPullRequestSummary(raw: Record<string, unknown>): GitHubPullRequestSummary {
  const user = (raw.user as { login?: string } | undefined)?.login ?? 'unknown'
  const head = (raw.head as { ref?: string; sha?: string } | undefined) ?? {}
  const base = (raw.base as { ref?: string } | undefined) ?? {}
  const merged = Boolean(raw.merged_at) || raw.merged === true
  let state: 'open' | 'closed' | 'merged' = 'open'
  if (merged) state = 'merged'
  else if (raw.state === 'closed') state = 'closed'
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map(item =>
          typeof item === 'object' && item !== null ? (item as { name?: string }).name : '',
        )
        .filter((name): name is string => typeof name === 'string' && name !== '')
    : []
  return {
    number: Number(raw.number) || 0,
    title: String(raw.title ?? ''),
    state,
    draft: raw.draft === true,
    author: user,
    headRef: String(head.ref ?? ''),
    baseRef: String(base.ref ?? ''),
    headSha: String(head.sha ?? ''),
    updatedAt: String(raw.updated_at ?? raw.created_at ?? ''),
    htmlUrl: String(raw.html_url ?? ''),
    labels,
    commentsCount: (Number(raw.comments) || 0) + (Number(raw.review_comments) || 0),
  }
}

/** 将 GitHub Issue JSON 归一化为前端摘要对象。 */
export function mapIssueSummary(raw: Record<string, unknown>): GitHubIssueSummary {
  const user = (raw.user as { login?: string } | undefined)?.login ?? 'unknown'
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map(item =>
          typeof item === 'object' && item !== null ? (item as { name?: string }).name : '',
        )
        .filter((name): name is string => typeof name === 'string' && name !== '')
    : []
  return {
    number: Number(raw.number) || 0,
    title: String(raw.title ?? ''),
    state: raw.state === 'closed' ? 'closed' : 'open',
    author: user,
    updatedAt: String(raw.updated_at ?? raw.created_at ?? ''),
    htmlUrl: String(raw.html_url ?? ''),
    labels,
    commentsCount: Number(raw.comments) || 0,
  }
}

/** 根据单条 Check Run 列表聚合整体 CI 状态。 */
export function computeOverallCheckState(
  runs: readonly GitHubCheckRunItem[],
): GitHubPrChecksResult['overall'] {
  if (runs.length === 0) return 'neutral'
  if (
    runs.some(
      run =>
        run.conclusion === 'failure' ||
        run.conclusion === 'timed_out' ||
        run.conclusion === 'cancelled' ||
        run.conclusion === 'action_required',
    )
  ) {
    return 'failure'
  }
  if (runs.some(run => run.status !== 'completed')) return 'pending'
  if (runs.some(run => run.conclusion === 'success')) return 'success'
  return 'neutral'
}

/** 返回 Git 远端名称探测优先级（origin > upstream > 其余）。 */
export function remotePriority(name: string): number {
  if (name === 'origin') return 0
  if (name === 'upstream') return 1
  return 2
}

/** 构造经过 `encodeURIComponent` 编码的仓库 REST API 路径前缀。 */
export function repoApiPath(repo: GitHubRepoRef): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`
}
