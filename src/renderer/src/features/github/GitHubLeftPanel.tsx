/**
 * GitHub 模式左侧导航面板：运行在 renderer。
 * 提供 PR / Issue 切换、状态筛选、关键词搜索与快速创建 PR 入口；
 * 非 GitHub 仓库安静降级，未认证时引导配置 PAT 或自动复用本机 `gh` CLI。
 */
import { GitPullRequest, KeyRound, Plus, RefreshCw } from 'lucide-react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { useOptionalGitHub, type GitHubContextValue } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

function GitHubDegradedState({
  github,
  onOpenSettings,
}: {
  readonly github: GitHubContextValue
  readonly onOpenSettings: () => void
}) {
  const status = github.status
  if (status === null || !status.isGitHubRepo || status.repo === null) {
    return (
      <div className={styles.emptyState} data-github-degraded="non-github">
        <GitPullRequest size={22} aria-hidden="true" />
        <strong>当前项目不是 GitHub 仓库</strong>
        <span>{status?.message ?? '未检测到指向 GitHub 或 GitHub Enterprise 的 Git 远端。'}</span>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => {
            void github.refreshStatus()
          }}
        >
          <RefreshCw size={13} aria-hidden="true" />
          重新检测远端
        </button>
      </div>
    )
  }
  return (
    <div className={styles.emptyState} data-github-degraded="unauthenticated">
      <KeyRound size={22} aria-hidden="true" />
      <strong>尚未完成 GitHub 认证</strong>
      <span>
        请在设置页配置 {status.repo.host} 的 Personal Access Token，或在本机运行{' '}
        <code>gh auth login</code> 后刷新。
      </span>
      <div className={styles.actionBar}>
        <button
          type="button"
          className={`${styles.actionBtn ?? ''} ${styles.actionBtnPrimary ?? ''}`}
          onClick={onOpenSettings}
        >
          配置 GitHub PAT
        </button>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => {
            void github.refreshStatus()
          }}
        >
          重新检测 gh CLI
        </button>
      </div>
    </div>
  )
}

function GitHubItemsList({ github }: { readonly github: GitHubContextValue }) {
  const empty =
    !github.loading &&
    ((github.activeTab === 'prs' && github.prs.length === 0) ||
      (github.activeTab === 'issues' && github.issues.length === 0))

  return (
    <div className={styles.list} role="list">
      {github.activeTab === 'prs'
        ? github.prs.map(pr => (
            <button
              key={pr.number}
              type="button"
              className={`${styles.listRow ?? ''}${github.selectedPrNumber === pr.number ? ` ${styles.listRowActive ?? ''}` : ''}`}
              onClick={() => {
                void github.selectPr(pr.number)
              }}
            >
              <span className={styles.rowTop}>
                <span className={styles.rowNumber}>#{String(pr.number)}</span>
                <span>{pr.title}</span>
              </span>
              <span className={styles.rowMeta}>
                <span>@{pr.author}</span>
                <span>
                  {pr.headRef} → {pr.baseRef}
                </span>
                {pr.draft && <span className={styles.badge}>Draft</span>}
              </span>
            </button>
          ))
        : github.issues.map(issue => (
            <button
              key={issue.number}
              type="button"
              className={`${styles.listRow ?? ''}${github.selectedIssueNumber === issue.number ? ` ${styles.listRowActive ?? ''}` : ''}`}
              onClick={() => {
                void github.selectIssue(issue.number)
              }}
            >
              <span className={styles.rowTop}>
                <span className={styles.rowNumber}>#{String(issue.number)}</span>
                <span>{issue.title}</span>
              </span>
              <span className={styles.rowMeta}>
                <span>@{issue.author}</span>
                {issue.labels.slice(0, 3).map(label => (
                  <span key={label} className={styles.badge}>
                    {label}
                  </span>
                ))}
              </span>
            </button>
          ))}
      {empty && <p className={styles.emptyState}>当前筛选条件下暂无条目。</p>}
    </div>
  )
}

/** 渲染 GitHub 协作模式左侧栏。 */
export function GitHubLeftPanel() {
  const store = useWorkspaceStore()
  const github = useOptionalGitHub()

  if (github === null || github.project === undefined) {
    return (
      <div className={styles.emptyState}>
        <GitPullRequest size={22} aria-hidden="true" />
        <span>请先选择一个项目以使用 GitHub 协作面板。</span>
      </div>
    )
  }

  const status = github.status
  if (status === null || !status.isGitHubRepo || status.repo === null || !status.authenticated) {
    return (
      <GitHubDegradedState github={github} onOpenSettings={() => store.openSettings('github')} />
    )
  }

  return (
    <section
      className={styles.leftPanel}
      aria-label="GitHub 协作列表"
      data-github-left-panel="true"
    >
      <div className={styles.repoHeader}>
        <span className={styles.repoTitle} title={`${status.repo.owner}/${status.repo.repo}`}>
          <GitPullRequest size={14} aria-hidden="true" />
          <span>
            {status.repo.owner}/{status.repo.repo}
          </span>
        </span>
        <div className={styles.headerActions}>
          <IconButton
            label="创建 Pull Request"
            disabled={github.busy}
            onClick={() => github.setCreatePrModalOpen(true)}
          >
            <Plus size={14} />
          </IconButton>
          <IconButton
            label="刷新 GitHub 列表"
            disabled={github.loading}
            onClick={() => {
              void github.refreshList()
            }}
          >
            <RefreshCw size={13} className={github.loading ? 'spin' : undefined} />
          </IconButton>
        </div>
      </div>

      <div className={styles.tabs} role="tablist" aria-label="GitHub 列表分类">
        {(
          [
            ['prs', 'Pull Requests'],
            ['issues', 'Issues'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={github.activeTab === id}
            className={`${styles.tabBtn ?? ''}${github.activeTab === id ? ` ${styles.tabBtnActive ?? ''}` : ''}`}
            onClick={() => github.setActiveTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className={styles.filterRow}>
        <input
          className={styles.searchInput}
          aria-label="筛选 PR 或 Issue"
          placeholder="搜索标题、编号或作者…"
          value={github.searchQuery}
          onChange={event => github.setSearchQuery(event.target.value)}
        />
        <select
          className={styles.selectInput}
          aria-label="状态筛选"
          value={github.stateFilter}
          onChange={event => github.setStateFilter(event.target.value as 'open' | 'closed' | 'all')}
        >
          <option value="open">开放</option>
          <option value="closed">已关闭</option>
          <option value="all">全部</option>
        </select>
      </div>

      {github.error !== null && (
        <p className={styles.error} role="alert">
          {github.error}
        </p>
      )}
      <GitHubItemsList github={github} />
    </section>
  )
}
