/**
 * GitHub 模式主区域浮岛视图：运行在 renderer。
 * 承接当前选中的 PR 详情（含 Diff/Review/Checks）或 Issue 详情，并托管创建 PR 弹窗。
 */
import { GitPullRequest, LoaderCircle } from 'lucide-react'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import { useOptionalWorktrees } from '../worktrees/WorktreesProvider.tsx'
import { GitHubCreatePrModal } from './GitHubCreatePrModal.tsx'
import { GitHubIssueDetailView } from './GitHubIssueDetailView.tsx'
import { GitHubPrDetailView } from './GitHubPrDetailView.tsx'
import { useOptionalGitHub } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

const EMPTY_BRANCHES: readonly string[] = []

/** 渲染 GitHub 协作主浮岛工作台。 */
export function GitHubMainView({ visibility }: IslandPresentationProps) {
  const github = useOptionalGitHub()
  const worktrees = useOptionalWorktrees()
  const visible = visibility === 'foreground'

  if (github === null) return null

  return (
    <section
      className={`workspace-view ${styles.mainView ?? ''}`}
      aria-label="GitHub 协作详情"
      hidden={!visible}
      data-github-main-view="true"
    >
      {github.notice !== null && (
        <p className={styles.notice} role="status">
          {github.notice}
        </p>
      )}
      {github.error !== null && (
        <p className={styles.error} role="alert">
          {github.error}
        </p>
      )}

      {github.detailLoading && (
        <div className={styles.emptyState} role="status">
          <LoaderCircle size={18} className="spin" aria-hidden="true" />
          <span>正在加载详情…</span>
        </div>
      )}

      {!github.detailLoading &&
        github.selectedPrNumber !== null &&
        github.selectedPrDetail !== null &&
        github.selectedPrDetail.summary.number === github.selectedPrNumber && (
          <GitHubPrDetailView
            detail={github.selectedPrDetail}
            checks={github.selectedPrChecks}
            busy={github.busy}
            onCheckoutWorktree={() => {
              void github.checkoutPrToWorktree(github.selectedPrDetail!.summary)
            }}
            onDispatchReview={() => {
              void github.dispatchPrReviewToAgent(github.selectedPrDetail!)
            }}
            onDispatchFixCi={() => {
              void github.dispatchCiFixToAgent(github.selectedPrDetail!, github.selectedPrChecks)
            }}
            onSubmitReview={(event, body) =>
              github.submitReview(github.selectedPrDetail!.summary.number, event, body)
            }
          />
        )}

      {!github.detailLoading &&
        github.selectedIssueNumber !== null &&
        github.selectedIssueDetail !== null &&
        github.selectedIssueDetail.summary.number === github.selectedIssueNumber && (
          <GitHubIssueDetailView
            detail={github.selectedIssueDetail}
            busy={github.busy}
            onDispatchIssue={() => {
              void github.dispatchIssueToAgent(github.selectedIssueDetail!)
            }}
            onSubmitComment={body =>
              github.commentIssue(github.selectedIssueDetail!.summary.number, body)
            }
          />
        )}

      {!github.detailLoading &&
        !(
          github.selectedPrNumber !== null &&
          github.selectedPrDetail !== null &&
          github.selectedPrDetail.summary.number === github.selectedPrNumber
        ) &&
        !(
          github.selectedIssueNumber !== null &&
          github.selectedIssueDetail !== null &&
          github.selectedIssueDetail.summary.number === github.selectedIssueNumber
        ) && (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon} aria-hidden="true">
              <GitPullRequest size={22} />
            </span>
            <strong>
              {github.status?.isGitHubRepo
                ? '在左侧选择一条 Pull Request 或 Issue 查看详情'
                : '当前项目未关联 GitHub 远端仓库'}
            </strong>
            <span>
              支持审阅文件 Diff、查看 CI Checks 失败日志、拉取 PR 到新 Worktree 或交给 Agent
              协助处理。
            </span>
          </div>
        )}

      <GitHubCreatePrModal
        open={github.createPrModalOpen}
        currentBranch={github.status?.currentBranch ?? worktrees?.currentBranch ?? null}
        branches={worktrees?.branches ?? EMPTY_BRANCHES}
        busy={github.busy}
        onCancel={() => github.setCreatePrModalOpen(false)}
        onSubmit={request => github.createPr(request)}
      />
    </section>
  )
}
