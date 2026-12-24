/**
 * GitHub 模式左侧导航面板：运行在 renderer。
 * 提供 PR / Issue 切换、状态筛选、关键词搜索与快速创建 PR 入口；
 * 非 GitHub 仓库安静降级，未认证时引导配置 PAT 或自动复用本机 `gh` CLI。
 */
import { GitPullRequest, KeyRound, Plus, RefreshCw } from 'lucide-react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import {
  SettingsButton,
  SettingsInput,
  SettingsSelect,
  SettingsTabs,
} from '../settings/SettingsPrimitives.tsx'
import { useOptionalGitHub, type GitHubContextValue } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

const TAB_OPTIONS = [
  { value: 'prs', label: 'Pull Requests' },
  { value: 'issues', label: 'Issues' },
] as const

const STATE_OPTIONS = [
  { value: 'open', label: '开放' },
  { value: 'closed', label: '已关闭' },
  { value: 'all', label: '全部' },
] as const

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
        <span className={styles.emptyIcon} aria-hidden="true">
          <GitPullRequest size={20} />
        </span>
        <strong>当前项目不是 GitHub 仓库</strong>
        <span>{status?.message ?? '未检测到指向 GitHub 或 GitHub Enterprise 的 Git 远端。'}</span>
        <SettingsButton
          variant="subtle"
          icon={<RefreshCw size={13} aria-hidden="true" />}
          onClick={() => {
            void github.refreshStatus()
          }}
        >
          重新检测远端
        </SettingsButton>
      </div>
    )
  }
  return (
    <div className={styles.emptyState} data-github-degraded="unauthenticated">
      <span className={styles.emptyIcon} aria-hidden="true">
        <KeyRound size={20} />
      </span>
      <strong>尚未完成 GitHub 认证</strong>
      <span>
        请在设置页配置 {status.repo.host} 的 Personal Access Token，或在本机运行{' '}
        <code>gh auth login</code> 后刷新。
      </span>
      <div className={styles.actionBar}>
        <SettingsButton variant="primary" onClick={onOpenSettings}>
          配置 GitHub PAT
        </SettingsButton>
        <SettingsButton
          variant="subtle"
          onClick={() => {
            void github.refreshStatus()
          }}
        >
          重新检测 gh CLI
        </SettingsButton>
      </div>
    </div>
  )
}

function itemRowClassName(selected: boolean): string {
  return [styles.listRow, selected ? styles.listRowActive : ''].filter(Boolean).join(' ')
}

function GitHubItemsList({ github }: { readonly github: GitHubContextValue }) {
  const empty =
    !github.loading &&
    ((github.activeTab === 'prs' && github.prs.length === 0) ||
      (github.activeTab === 'issues' && github.issues.length === 0))

  return (
    <div className={styles.list}>
      {github.activeTab === 'prs'
        ? github.prs.map(pr => {
            const selected = github.selectedPrNumber === pr.number
            return (
              <button
                key={pr.number}
                type="button"
                className={itemRowClassName(selected)}
                aria-current={selected ? 'true' : undefined}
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
                  {pr.draft && <span className={styles.badge}>草稿</span>}
                </span>
              </button>
            )
          })
        : github.issues.map(issue => {
            const selected = github.selectedIssueNumber === issue.number
            return (
              <button
                key={issue.number}
                type="button"
                className={itemRowClassName(selected)}
                aria-current={selected ? 'true' : undefined}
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
            )
          })}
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
        <span className={styles.emptyIcon} aria-hidden="true">
          <GitPullRequest size={20} />
        </span>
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

      <SettingsTabs
        aria-label="GitHub 列表分类"
        fullWidth
        options={TAB_OPTIONS}
        value={github.activeTab}
        onValueChange={github.setActiveTab}
      />

      <div className={styles.filterRow}>
        <SettingsInput
          aria-label="筛选 PR 或 Issue"
          placeholder="搜索标题、编号或作者…"
          clearable
          value={github.searchQuery}
          onValueChange={github.setSearchQuery}
        />
        <SettingsSelect
          className={styles.stateSelect}
          label="状态筛选"
          value={github.stateFilter}
          options={STATE_OPTIONS}
          onChange={value => {
            if (value === 'open' || value === 'closed' || value === 'all') {
              github.setStateFilter(value)
            }
          }}
        />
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
