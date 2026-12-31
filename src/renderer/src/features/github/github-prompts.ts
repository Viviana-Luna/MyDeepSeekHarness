/**
 * GitHub PR / CI / Issue 联动 Agent 任务提示词构造器：运行在 renderer。
 * 将结构化 PR 变更文件、失败 CI 日志或 Issue 描述折叠为有界 Markdown 交接指令，绝不包含任何认证信息。
 */
import type {
  GitHubIssueDetail,
  GitHubPrChecksResult,
  GitHubPullRequestDetail,
  GitHubRepoRef,
} from '../../../../shared/github.ts'

/** 构造「交给 Agent 审阅 PR」的结构化提示词。 */
export function buildPrReviewPrompt(repo: GitHubRepoRef, detail: GitHubPullRequestDetail): string {
  const { summary, files } = detail
  const fileLines = files
    .slice(0, 30)
    .map(
      file =>
        `- \`${file.filename}\` (${file.status}, +${String(file.additions)}/-${String(file.deletions)})`,
    )
  const patchSnippets = files
    .filter(file => Boolean(file.patch))
    .slice(0, 6)
    .map(file => `### ${file.filename}\n\`\`\`diff\n${(file.patch ?? '').slice(0, 2_400)}\n\`\`\``)
  return [
    `请帮我审阅 GitHub 仓库 \`${repo.owner}/${repo.repo}\` 的 Pull Request #${String(summary.number)}：`,
    '',
    `- 标题：${summary.title}`,
    `- 分支：\`${summary.headRef}\` → \`${summary.baseRef}\``,
    `- 作者：@${summary.author}`,
    `- 变更规模：${String(detail.changedFiles)} 个文件（+${String(detail.additions)} / -${String(detail.deletions)}）`,
    '',
    '## PR 描述',
    detail.body.trim() || '（无描述）',
    '',
    '## 变更文件列表',
    ...(fileLines.length > 0 ? fileLines : ['- （无变更文件）']),
    '',
    ...patchSnippets,
    '',
    '请重点检查边界条件、潜在 Bug、安全隐患与测试覆盖，并按严重程度给出具体修改建议。',
  ].join('\n')
}

/** 构造「交给 Agent 修复失败 CI」的结构化提示词。 */
export function buildPrFixCiPrompt(
  repo: GitHubRepoRef,
  detail: GitHubPullRequestDetail,
  checks: GitHubPrChecksResult | null,
): string {
  const failed = (checks?.runs ?? []).filter(
    run =>
      run.conclusion === 'failure' ||
      run.conclusion === 'timed_out' ||
      run.conclusion === 'action_required',
  )
  const failedBlocks = failed.slice(0, 5).map(run => {
    const log = (run.failureLog ?? run.summary ?? '（无日志摘要）').slice(0, 4_000)
    return `### 失败项：${run.name} (${run.conclusion ?? run.status})\n\`\`\`\n${log}\n\`\`\``
  })
  return [
    `请帮我定位并修复 GitHub 仓库 \`${repo.owner}/${repo.repo}\` 中 PR #${String(detail.summary.number)}（\`${detail.summary.headRef}\`）的失败 CI Checks：`,
    '',
    `- PR 标题：${detail.summary.title}`,
    `- Commit：\`${checks?.headSha || detail.summary.headSha}\``,
    '',
    ...(failedBlocks.length > 0
      ? failedBlocks
      : ['暂未拉取到具体失败日志，请结合本地测试复现并排查。']),
    '',
    '请先定位根因，再完成修复并运行本地测试验证通过。',
  ].join('\n')
}

/** 构造「交给 Agent 处理 Issue」的结构化提示词。 */
export function buildIssueSolvePrompt(repo: GitHubRepoRef, detail: GitHubIssueDetail): string {
  const recentComments = detail.comments
    .slice(-6)
    .map(comment => `- @${comment.author}：${comment.body.slice(0, 800)}`)
  return [
    `请帮我分析并处理 GitHub 仓库 \`${repo.owner}/${repo.repo}\` 的 Issue #${String(detail.summary.number)}：`,
    '',
    `- 标题：${detail.summary.title}`,
    `- 提交者：@${detail.summary.author}`,
    ...(detail.summary.labels.length > 0 ? [`- 标签：${detail.summary.labels.join('、')}`] : []),
    '',
    '## Issue 内容',
    detail.body.trim() || '（无正文）',
    ...(recentComments.length > 0 ? ['', '## 相关讨论', ...recentComments] : []),
    '',
    '请结合当前仓库代码给出定位思路、实现修复并补充必要的验证测试。',
  ].join('\n')
}
