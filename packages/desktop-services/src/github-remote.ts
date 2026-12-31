/**
 * GitHub / PR 协作后台远程服务：运行在内置 Runtime 进程，仅经可信主进程白名单控制器调用。
 * 绑定 DSH 受保护凭据服务 `ctx.credentials` 与已授权项目目录 `ctx.mydshWorkspace`，
 * 并同步向原生 Agent 与 ACP MCP Bridge 注册受控 GitHub 读写工具。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  GitHubService,
  type GitHubCredentialStoreLike,
} from '../../../src/runtime/github/github-service.ts'
import {
  parseGitHubCommentIssueRequest,
  parseGitHubCreatePrRequest,
  parseGitHubReviewPrRequest,
  type GitHubCommentIssueRequest,
  type GitHubCommentItem,
  type GitHubCreatePrRequest,
  type GitHubIssueDetail,
  type GitHubIssueSummary,
  type GitHubPrChecksResult,
  type GitHubProjectStatus,
  type GitHubPullRequestDetail,
  type GitHubPullRequestSummary,
  type GitHubReviewItem,
  type GitHubReviewPrRequest,
  type GitHubSavePatRequest,
} from '../../../src/shared/github.ts'
import { registerGitHubAgentTools } from './github-tools.ts'

/** 面向主进程暴露的 GitHub 协作远程服务（严禁暴露明文 Token）。 */
export class MydshGitHubRemote extends TypertRemoteService {
  static inject = ['typert', 'mydshWorkspace']
  private readonly service: GitHubService

  constructor(ctx: Context) {
    super(ctx, 'mydshGitHub')
    const credentials = ctx.get('credentials' as never) as GitHubCredentialStoreLike | undefined
    this.service = new GitHubService({ credentials })
    const disposeTools = registerGitHubAgentTools(ctx, this.service)
    ctx.effect(() => () => {
      disposeTools()
    })
  }

  private resolveProjectCwd(projectId: string): string {
    return this.ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId)
  }

  /** 读取当前项目 GitHub 远端与认证就绪状态（支持不传 projectId 仅查指定 host 认证态）。 */
  @Remote
  status(projectId?: string, host?: string): Promise<GitHubProjectStatus> {
    const cwd = projectId ? this.resolveProjectCwd(projectId) : null
    return this.service.getProjectStatus(cwd, host)
  }

  /** 校验并将 GitHub PAT 保存至受保护的 `credentials.yaml`（兼容 GitHub Enterprise 域名）。 */
  @Remote
  savePat(request: GitHubSavePatRequest): Promise<{
    readonly host: string
    readonly saved: true
    readonly login: string | null
  }> {
    return this.service.savePat(request.host, request.token)
  }

  /** 删除指定域名下已保存的 GitHub PAT。 */
  @Remote
  clearPat(host?: string): Promise<{ readonly host: string; readonly cleared: true }> {
    return this.service.clearPat(host)
  }

  /** 列出当前项目仓库的 Pull Requests。 */
  @Remote
  listPrs(
    projectId: string,
    state?: 'open' | 'closed' | 'all',
    query?: string,
  ): Promise<GitHubPullRequestSummary[]> {
    return this.service.listPullRequests(this.resolveProjectCwd(projectId), {
      ...(state ? { state } : {}),
      ...(query ? { query } : {}),
    })
  }

  /** 读取单个 PR 的详情、文件 Diff、Review 与评论。 */
  @Remote
  getPrDetail(projectId: string, prNumber: number): Promise<GitHubPullRequestDetail> {
    return this.service.getPullRequestDetail(this.resolveProjectCwd(projectId), prNumber)
  }

  /** 读取单个 PR 的 CI Checks 状态与失败日志。 */
  @Remote
  getPrChecks(projectId: string, prNumber: number): Promise<GitHubPrChecksResult> {
    return this.service.getPullRequestChecks(this.resolveProjectCwd(projectId), prNumber)
  }

  /** 创建新的 Pull Request。 */
  @Remote
  createPr(request: GitHubCreatePrRequest): Promise<GitHubPullRequestSummary> {
    const parsed = parseGitHubCreatePrRequest(request)
    return this.service.createPullRequest(this.resolveProjectCwd(parsed.projectId), parsed)
  }

  /** 提交 PR Review（Approve / Request Changes / Comment）。 */
  @Remote
  reviewPr(request: GitHubReviewPrRequest): Promise<GitHubReviewItem> {
    const parsed = parseGitHubReviewPrRequest(request)
    return this.service.submitPullRequestReview(this.resolveProjectCwd(parsed.projectId), parsed)
  }

  /** 列出当前项目仓库的 Issues。 */
  @Remote
  listIssues(
    projectId: string,
    state?: 'open' | 'closed' | 'all',
    query?: string,
  ): Promise<GitHubIssueSummary[]> {
    return this.service.listIssues(this.resolveProjectCwd(projectId), {
      ...(state ? { state } : {}),
      ...(query ? { query } : {}),
    })
  }

  /** 读取单个 Issue 的详情与评论。 */
  @Remote
  getIssueDetail(projectId: string, issueNumber: number): Promise<GitHubIssueDetail> {
    return this.service.getIssueDetail(this.resolveProjectCwd(projectId), issueNumber)
  }

  /** 在 Issue 或 PR 下发表评论。 */
  @Remote
  commentIssue(request: GitHubCommentIssueRequest): Promise<GitHubCommentItem> {
    const parsed = parseGitHubCommentIssueRequest(request)
    return this.service.commentOnIssue(
      this.resolveProjectCwd(parsed.projectId),
      parsed.issueNumber,
      parsed.body,
    )
  }
}
