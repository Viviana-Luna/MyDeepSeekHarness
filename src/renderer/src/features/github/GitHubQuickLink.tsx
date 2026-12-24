/**
 * 变更（Git）面板中的 GitHub 快捷联动入口：运行在 renderer。
 * 仅在当前项目识别为 GitHub 仓库时展示，一键跳转至 GitHub PR/Issue 协作视图；非 GitHub 仓库安静隐藏。
 */
import { ArrowUpRight, GitPullRequest } from 'lucide-react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalGitHub } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

/** 在变更（Git）左栏顶部渲染 GitHub 协作快捷跳转条。 */
export function GitHubQuickLink() {
  const store = useWorkspaceStore()
  const github = useOptionalGitHub()
  if (github === null || !github.status?.isGitHubRepo || github.status.repo === null) {
    return null
  }
  const { owner, repo } = github.status.repo
  return (
    <button
      type="button"
      className={styles.quickLink}
      data-github-quick-link="true"
      title={`在 GitHub 模式查看 ${owner}/${repo} 的 PR、CI 与 Issue`}
      onClick={() => store.setView('github')}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <GitPullRequest size={13} aria-hidden="true" />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {owner}/{repo}
        </span>
      </span>
      <span
        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--text-muted)' }}
      >
        PR / CI
        <ArrowUpRight size={12} aria-hidden="true" />
      </span>
    </button>
  )
}
