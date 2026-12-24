/**
 * GitHub / PR 协作前端状态与工作流联动 Provider：运行在 renderer。
 * 管理当前项目的 GitHub 仓库识别与认证状态、PR/Issue 列表与详情、CI Checks、
 * 以及一键「拉取 PR 到新 Worktree」与「交给 Agent 审阅 / 修复 CI / 处理 Issue」。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type {
  GitHubCreatePrRequest,
  GitHubIssueDetail,
  GitHubIssueSummary,
  GitHubPrChecksResult,
  GitHubProjectStatus,
  GitHubPullRequestDetail,
  GitHubPullRequestSummary,
  GitHubReviewEvent,
} from '../../../../shared/github.ts'
import { isWorkProject, type ProjectSummary } from '../../domain/project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalWorktrees } from '../worktrees/WorktreesProvider.tsx'
import { buildIssueSolvePrompt, buildPrFixCiPrompt, buildPrReviewPrompt } from './github-prompts.ts'

/** GitHub 协作上下文暴露的状态与操作。 */
export interface GitHubContextValue {
  readonly project: ProjectSummary | undefined
  readonly status: GitHubProjectStatus | null
  readonly activeTab: 'prs' | 'issues'
  readonly stateFilter: 'open' | 'closed' | 'all'
  readonly searchQuery: string
  readonly prs: readonly GitHubPullRequestSummary[]
  readonly issues: readonly GitHubIssueSummary[]
  readonly selectedPrNumber: number | null
  readonly selectedPrDetail: GitHubPullRequestDetail | null
  readonly selectedPrChecks: GitHubPrChecksResult | null
  readonly selectedIssueNumber: number | null
  readonly selectedIssueDetail: GitHubIssueDetail | null
  readonly loading: boolean
  readonly detailLoading: boolean
  readonly busy: boolean
  readonly error: string | null
  readonly notice: string | null
  readonly createPrModalOpen: boolean
  setActiveTab(tab: 'prs' | 'issues'): void
  setStateFilter(state: 'open' | 'closed' | 'all'): void
  setSearchQuery(query: string): void
  setCreatePrModalOpen(open: boolean): void
  refreshStatus(): Promise<void>
  refreshList(): Promise<void>
  selectPr(prNumber: number): Promise<void>
  selectIssue(issueNumber: number): Promise<void>
  createPr(request: Omit<GitHubCreatePrRequest, 'projectId'>): Promise<boolean>
  submitReview(prNumber: number, event: GitHubReviewEvent, body: string): Promise<boolean>
  commentIssue(issueNumber: number, body: string): Promise<boolean>
  checkoutPrToWorktree(pr: GitHubPullRequestSummary): Promise<void>
  dispatchPrReviewToAgent(detail: GitHubPullRequestDetail): Promise<void>
  dispatchCiFixToAgent(
    detail: GitHubPullRequestDetail,
    checks: GitHubPrChecksResult | null,
  ): Promise<void>
  dispatchIssueToAgent(detail: GitHubIssueDetail): Promise<void>
}

const GitHubContext = createContext<GitHubContextValue | null>(null)

function formatGitHubError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function findActiveCodeProject(
  projects: readonly ProjectSummary[],
  selectedProjectId: string | null,
): ProjectSummary | undefined {
  const selected = projects.find(item => item.id === selectedProjectId)
  return selected !== undefined && !isWorkProject(selected) ? selected : undefined
}

function useGitHubDataState(projectAccessId: string | null, activeView: string) {
  const api = window.dshDesktop?.github
  const [status, setStatus] = useState<GitHubProjectStatus | null>(null)
  const [activeTab, setActiveTab] = useState<'prs' | 'issues'>('prs')
  const [stateFilter, setStateFilter] = useState<'open' | 'closed' | 'all'>('open')
  const [searchQuery, setSearchQuery] = useState('')
  const [prs, setPrs] = useState<readonly GitHubPullRequestSummary[]>([])
  const [issues, setIssues] = useState<readonly GitHubIssueSummary[]>([])
  const [selectedPrNumber, setSelectedPrNumber] = useState<number | null>(null)
  const [selectedPrDetail, setSelectedPrDetail] = useState<GitHubPullRequestDetail | null>(null)
  const [selectedPrChecks, setSelectedPrChecks] = useState<GitHubPrChecksResult | null>(null)
  const [selectedIssueNumber, setSelectedIssueNumber] = useState<number | null>(null)
  const [selectedIssueDetail, setSelectedIssueDetail] = useState<GitHubIssueDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const seqRef = useRef(0)

  const refreshStatus = useCallback(async () => {
    const seq = ++seqRef.current
    if (api === undefined || projectAccessId === null) {
      setStatus(null)
      return
    }
    try {
      const next = await api.status(projectAccessId)
      if (seqRef.current === seq) setStatus(next)
    } catch {
      if (seqRef.current === seq) setStatus(null)
    }
  }, [api, projectAccessId])

  useEffect(() => {
    setPrs([])
    setIssues([])
    setSelectedPrNumber(null)
    setSelectedPrDetail(null)
    setSelectedPrChecks(null)
    setSelectedIssueNumber(null)
    setSelectedIssueDetail(null)
    setError(null)
    setNotice(null)
    void refreshStatus()
  }, [projectAccessId, refreshStatus])

  const refreshList = useCallback(async () => {
    if (
      api === undefined ||
      projectAccessId === null ||
      !status?.isGitHubRepo ||
      !status.authenticated
    ) {
      return
    }
    setLoading(true)
    setError(null)
    try {
      if (activeTab === 'prs') {
        setPrs(await api.listPrs(projectAccessId, stateFilter, searchQuery))
      } else {
        setIssues(await api.listIssues(projectAccessId, stateFilter, searchQuery))
      }
    } catch (caught) {
      setError(formatGitHubError(caught, '拉取 GitHub 列表失败'))
    } finally {
      setLoading(false)
    }
  }, [
    activeTab,
    api,
    projectAccessId,
    searchQuery,
    stateFilter,
    status?.authenticated,
    status?.isGitHubRepo,
  ])

  useEffect(() => {
    if (activeView === 'github' && status?.isGitHubRepo && status.authenticated) void refreshList()
  }, [activeView, refreshList, status?.authenticated, status?.isGitHubRepo])

  return {
    api,
    status,
    activeTab,
    setActiveTab,
    stateFilter,
    setStateFilter,
    searchQuery,
    setSearchQuery,
    prs,
    issues,
    selectedPrNumber,
    setSelectedPrNumber,
    selectedPrDetail,
    setSelectedPrDetail,
    selectedPrChecks,
    setSelectedPrChecks,
    selectedIssueNumber,
    setSelectedIssueNumber,
    selectedIssueDetail,
    setSelectedIssueDetail,
    loading,
    detailLoading,
    setDetailLoading,
    error,
    setError,
    notice,
    setNotice,
    refreshStatus,
    refreshList,
  }
}

function useGitHubWorkflowActions(
  project: ProjectSummary | undefined,
  projectAccessId: string | null,
  data: ReturnType<typeof useGitHubDataState>,
  setBusy: (busy: boolean) => void,
) {
  const store = useWorkspaceStore()
  const worktrees = useOptionalWorktrees()

  const selectPr = useCallback(
    async (prNumber: number) => {
      if (data.api === undefined || projectAccessId === null) return
      data.setSelectedPrNumber(prNumber)
      data.setSelectedIssueNumber(null)
      data.setDetailLoading(true)
      data.setError(null)
      try {
        const [detail, checks] = await Promise.all([
          data.api.getPrDetail(projectAccessId, prNumber),
          data.api.getPrChecks(projectAccessId, prNumber).catch(() => null),
        ])
        data.setSelectedPrDetail(detail)
        data.setSelectedPrChecks(checks)
      } catch (caught) {
        data.setError(formatGitHubError(caught, '读取 PR 详情失败'))
      } finally {
        data.setDetailLoading(false)
      }
    },
    [data, projectAccessId],
  )

  const selectIssue = useCallback(
    async (issueNumber: number) => {
      if (data.api === undefined || projectAccessId === null) return
      data.setSelectedIssueNumber(issueNumber)
      data.setSelectedPrNumber(null)
      data.setDetailLoading(true)
      data.setError(null)
      try {
        data.setSelectedIssueDetail(await data.api.getIssueDetail(projectAccessId, issueNumber))
      } catch (caught) {
        data.setError(formatGitHubError(caught, '读取 Issue 详情失败'))
      } finally {
        data.setDetailLoading(false)
      }
    },
    [data, projectAccessId],
  )

  const checkoutPrToWorktree = useCallback(
    async (pr: GitHubPullRequestSummary) => {
      if (worktrees === null) {
        data.setError('Git Worktree 服务不可用')
        return
      }
      setBusy(true)
      data.setError(null)
      try {
        const entry = await worktrees.createWorktree(
          {
            mode: 'pr-ref',
            prNumber: pr.number,
            branch: `pr-${String(pr.number)}`,
            remote: data.status?.repo?.remoteName,
          },
          { switchTo: true, openSession: false },
        )
        if (entry) data.setNotice(`已拉取 PR #${String(pr.number)} 到新 Worktree：${entry.path}`)
      } catch (caught) {
        data.setError(formatGitHubError(caught, '拉取 PR 到新 Worktree 失败'))
      } finally {
        setBusy(false)
      }
    },
    [data, setBusy, worktrees],
  )

  const launchAgentTask = useCallback(
    async (prompt: string, label: string) => {
      if (project === undefined) return
      setBusy(true)
      data.setError(null)
      try {
        await store.launchHandoffSession({ projectId: project.id, prompt })
        store.setView('conversation')
        data.setNotice(`已启动新会话：${label}`)
      } catch (caught) {
        data.setError(formatGitHubError(caught, '启动 Agent 会话失败'))
      } finally {
        setBusy(false)
      }
    },
    [data, project, setBusy, store],
  )

  return { selectPr, selectIssue, checkoutPrToWorktree, launchAgentTask }
}

/** 挂载 GitHub / PR 协作状态与工作流联动操作。 */
export function GitHubProvider({ children }: { readonly children: ReactNode }) {
  const snapshot = useWorkspaceSnapshot()
  const project = useMemo(
    () => findActiveCodeProject(snapshot.projects, snapshot.selectedProjectId),
    [snapshot.projects, snapshot.selectedProjectId],
  )
  const projectAccessId = project?.projectAccessId ?? null
  const data = useGitHubDataState(projectAccessId, snapshot.activeView)
  const [busy, setBusy] = useState(false)
  const [createPrModalOpen, setCreatePrModalOpen] = useState(false)
  const workflow = useGitHubWorkflowActions(project, projectAccessId, data, setBusy)

  const createPr = useCallback(
    async (request: Omit<GitHubCreatePrRequest, 'projectId'>): Promise<boolean> => {
      if (data.api === undefined || projectAccessId === null) return false
      setBusy(true)
      data.setError(null)
      try {
        const created = await data.api.createPr({ ...request, projectId: projectAccessId })
        setCreatePrModalOpen(false)
        data.setNotice(`已创建 PR #${String(created.number)}：${created.title}`)
        await data.refreshList()
        await workflow.selectPr(created.number)
        return true
      } catch (caught) {
        data.setError(formatGitHubError(caught, '创建 PR 失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [data, projectAccessId, workflow],
  )

  const submitReview = useCallback(
    async (prNumber: number, event: GitHubReviewEvent, body: string): Promise<boolean> => {
      if (data.api === undefined || projectAccessId === null) return false
      setBusy(true)
      data.setError(null)
      try {
        await data.api.reviewPr({ projectId: projectAccessId, prNumber, event, body })
        data.setNotice(`已提交 PR #${String(prNumber)} 审阅意见`)
        await workflow.selectPr(prNumber)
        return true
      } catch (caught) {
        data.setError(formatGitHubError(caught, '提交 PR 审阅失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [data, projectAccessId, workflow],
  )

  const commentIssue = useCallback(
    async (issueNumber: number, body: string): Promise<boolean> => {
      if (data.api === undefined || projectAccessId === null) return false
      setBusy(true)
      data.setError(null)
      try {
        await data.api.commentIssue({ projectId: projectAccessId, issueNumber, body })
        data.setNotice(`已在 #${String(issueNumber)} 下发表评论`)
        if (data.selectedPrNumber === issueNumber) await workflow.selectPr(issueNumber)
        else await workflow.selectIssue(issueNumber)
        return true
      } catch (caught) {
        data.setError(formatGitHubError(caught, '发表评论失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [data, projectAccessId, workflow],
  )

  const value = useMemo<GitHubContextValue>(
    () => ({
      project,
      status: data.status,
      activeTab: data.activeTab,
      stateFilter: data.stateFilter,
      searchQuery: data.searchQuery,
      prs: data.prs,
      issues: data.issues,
      selectedPrNumber: data.selectedPrNumber,
      selectedPrDetail: data.selectedPrDetail,
      selectedPrChecks: data.selectedPrChecks,
      selectedIssueNumber: data.selectedIssueNumber,
      selectedIssueDetail: data.selectedIssueDetail,
      loading: data.loading,
      detailLoading: data.detailLoading,
      busy,
      error: data.error,
      notice: data.notice,
      createPrModalOpen,
      setActiveTab: data.setActiveTab,
      setStateFilter: data.setStateFilter,
      setSearchQuery: data.setSearchQuery,
      setCreatePrModalOpen,
      refreshStatus: data.refreshStatus,
      refreshList: data.refreshList,
      selectPr: workflow.selectPr,
      selectIssue: workflow.selectIssue,
      createPr,
      submitReview,
      commentIssue,
      checkoutPrToWorktree: workflow.checkoutPrToWorktree,
      dispatchPrReviewToAgent: async detail => {
        if (data.status?.repo) {
          await workflow.launchAgentTask(
            buildPrReviewPrompt(data.status.repo, detail),
            `审阅 PR #${String(detail.summary.number)}`,
          )
        }
      },
      dispatchCiFixToAgent: async (detail, checks) => {
        if (data.status?.repo) {
          await workflow.launchAgentTask(
            buildPrFixCiPrompt(data.status.repo, detail, checks),
            `修复 PR #${String(detail.summary.number)} CI`,
          )
        }
      },
      dispatchIssueToAgent: async detail => {
        if (data.status?.repo) {
          await workflow.launchAgentTask(
            buildIssueSolvePrompt(data.status.repo, detail),
            `处理 Issue #${String(detail.summary.number)}`,
          )
        }
      },
    }),
    [busy, commentIssue, createPr, createPrModalOpen, data, project, submitReview, workflow],
  )

  return <GitHubContext.Provider value={value}>{children}</GitHubContext.Provider>
}

/** 可选读取 GitHub 协作上下文；未挂载时安全返回 null。 */
export function useOptionalGitHub(): GitHubContextValue | null {
  return useContext(GitHubContext)
}
