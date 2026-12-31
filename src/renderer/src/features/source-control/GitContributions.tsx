/**
 * 源代码管理插件的前端插槽贡献：提供左侧模式图标、提示文案、右侧浮岛「变更」摘要区与错误横幅。
 * 运行在 renderer；仅读取 SourceControlProvider 与 WorkspaceStore，无独立持久化资源。
 */
import { ArrowUpRight, FileDiff, GitBranch, GitCompareArrows } from 'lucide-react'
import { useSourceControl } from './SourceControlProvider.tsx'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { PluginIcon } from '../../plugins/registry.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import { RailSection } from '../../shared/ui/RailSection.tsx'
import styles from './GitSummaryCard.module.css'

/** 左侧模式栏的 Git 图标，存在未提交改动时叠加文件计数角标。 */
export const GitModeIcon: PluginIcon = ({
  size = 20,
  strokeWidth = 1.8,
  'aria-hidden': ariaHidden = true,
}) => {
  const changedFiles = useSourceControl().gitSummary?.files.length ?? 0
  return (
    <>
      <GitCompareArrows size={size} strokeWidth={strokeWidth} aria-hidden={ariaHidden} />
      {changedFiles > 0 && (
        <span className="count-badge" aria-hidden="true">
          {changedFiles > 99 ? '99+' : changedFiles}
        </span>
      )}
    </>
  )
}

/** 左侧模式栏 Git 按钮的悬浮提示文案。 */
export function GitModeTooltip() {
  const changedFiles = useSourceControl().gitSummary?.files.length ?? 0
  return <>{changedFiles > 0 ? `变更 · ${String(changedFiles)} 个文件` : '变更'}</>
}

/** 右侧浮岛「会话概览」内的变更摘要分区，一键切至右侧 Git 面板查看差异与提交图。 */
export function GitSummaryCard() {
  const store = useWorkspaceStore()
  const { gitSummary } = useSourceControl()
  const available = gitSummary?.available === true
  const fileCount = available ? gitSummary.files.length : 0
  const collapsedSummary = available
    ? `${String(fileCount)} 个文件 · +${String(gitSummary.additions)} −${String(gitSummary.deletions)}`
    : '不可用'

  return (
    <RailSection id="changes" title="变更" summary={collapsedSummary} defaultOpen>
      {available ? (
        <>
          <div className={styles.row}>
            <span
              className={styles.stats}
              title={`${String(fileCount)} 个变更文件（新增 ${String(gitSummary.additions)} 行，删除 ${String(gitSummary.deletions)} 行）`}
            >
              <FileDiff size={14} className={styles.icon} aria-hidden="true" />
              <span className={styles.files}>{String(fileCount)} 文件</span>
              <span className={styles.additions}>+{String(gitSummary.additions)}</span>
              <span className={styles.deletions}>−{String(gitSummary.deletions)}</span>
            </span>
            <ElasticPress>
              <button
                type="button"
                className={styles.action}
                aria-label="查看变更"
                title="切换到 Git 变更与提交图"
                onClick={() => {
                  store.selectRightIsland('git-history')
                }}
              >
                <span>查看变更</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            </ElasticPress>
          </div>
          <div className={styles.meta}>
            <GitBranch size={12} className={styles.icon} aria-hidden="true" />
            <span className={styles.metaText} title={gitSummary.branch ?? undefined}>
              {gitSummary.branch ?? '未命名分支'}
              {gitSummary.upstream
                ? ` · ↑${String(gitSummary.ahead)} ↓${String(gitSummary.behind)}`
                : ''}
            </span>
          </div>
        </>
      ) : (
        <p className={styles.empty}>{gitSummary?.message ?? '当前项目没有可用 Git 状态。'}</p>
      )}
    </RailSection>
  )
}

/** 工作台顶部 Git 操作失败时的可关闭错误提示横幅。 */
export function SourceControlAlert() {
  const { error, clearError } = useSourceControl()
  return error === null ? null : (
    <AppAlert tone="error" title="Git 操作失败" dismissAfterMs={8_000} onClose={clearError}>
      {error}
    </AppAlert>
  )
}
