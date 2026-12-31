/**
 * 面向原生 Agent 与 ACP MCP（`github` 域）的受控 GitHub 工具集：
 * - 只读查询（PR 列表/详情、CI Checks、Issue 列表/详情）默认开放；
 * - 写操作（创建 PR、提交 Review、发表评论）必须通过 `ctx.approval.request()` 人工审批，
 *   且 Token 全程仅驻留于后台 `GitHubService` 内存中，永不进入工具参数、返回值或模型上下文。
 */
import type { GitHubService } from '../../../src/runtime/github/github-service.ts'
import type { GitHubReviewEvent } from '../../../src/shared/github.ts'

/** 宿主最小服务查询接口（保持单测与 Cordis/Typert 声明零耦合）。 */
export interface GitHubToolContextLike {
  get(key: never): unknown
}

/** 审批服务最小契约。 */
export interface ApprovalServiceLike {
  request(input: {
    readonly agent: unknown
    readonly toolName: string
    readonly callId: string
    readonly reason: string
    readonly signal: AbortSignal
  }): Promise<string>
}

interface ToolExecContextLike {
  readonly agent: {
    readonly session: { readonly header: { readonly cwd?: string | undefined } }
  }
  readonly callId?: string | undefined
  readonly signal: AbortSignal
}

/** 校验写操作审批；审批未放行或审批服务缺失时一律拒绝执行。 */
export async function requireGitHubWriteApproval(input: {
  readonly ctx: GitHubToolContextLike
  readonly exec: ToolExecContextLike
  readonly toolName: string
  readonly reason: string
}): Promise<void> {
  const approval = input.ctx.get('approval' as never) as ApprovalServiceLike | undefined
  if (!approval || typeof approval.request !== 'function') {
    throw new Error('当前环境缺少审批服务，已拒绝执行 GitHub 写入操作')
  }
  const outcome = await approval.request({
    agent: input.exec.agent,
    toolName: input.toolName,
    callId: input.exec.callId ?? `${input.toolName}:${String(Date.now())}`,
    reason: input.reason,
    signal: input.exec.signal,
  })
  if (outcome === 'allowed-once' || outcome === 'allowed') return
  if (outcome === 'cancelled') throw new Error('GitHub 写入审批已取消')
  throw new Error('用户拒绝了 GitHub 写入操作审批')
}

function resolveAgentCwd(exec: ToolExecContextLike): string {
  const cwd = exec.agent?.session?.header?.cwd
  if (!cwd) throw new Error('当前会话未绑定项目目录，无法定位 GitHub 仓库')
  return cwd
}

const JSON_TOOL_OUTPUT = {
  schema: {},
  render(_args: unknown, value: unknown) {
    return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
  },
}

function createPrReadOnlyTools(service: GitHubService) {
  return [
    {
      name: 'github_list_prs',
      description: '只读列出当前项目 GitHub 仓库的 Pull Requests（支持 state 与 query 筛选）。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['open', 'closed', 'all'] },
          query: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: JSON_TOOL_OUTPUT,
      async execute(rawArgs: unknown, exec: ToolExecContextLike) {
        const args = (rawArgs ?? {}) as { state?: 'open' | 'closed' | 'all'; query?: string }
        return service.listPullRequests(resolveAgentCwd(exec), args)
      },
    },
    {
      name: 'github_get_pr',
      description: '只读读取当前仓库指定编号 PR 的完整详情、文件 Diff、Review 历史与评论。',
      parameters: {
        type: 'object',
        properties: { prNumber: { type: 'integer', description: '正整数 PR 编号' } },
        required: ['prNumber'],
        additionalProperties: false,
      },
      output: JSON_TOOL_OUTPUT,
      async execute(rawArgs: unknown, exec: ToolExecContextLike) {
        const { prNumber } = rawArgs as { prNumber: number }
        return service.getPullRequestDetail(resolveAgentCwd(exec), prNumber)
      },
    },
    {
      name: 'github_get_checks',
      description: '只读读取指定 PR 最新提交的 CI Checks 状态与失败日志尾部摘要。',
      parameters: {
        type: 'object',
        properties: { prNumber: { type: 'integer', description: '正整数 PR 编号' } },
        required: ['prNumber'],
        additionalProperties: false,
      },
      output: JSON_TOOL_OUTPUT,
      async execute(rawArgs: unknown, exec: ToolExecContextLike) {
        const { prNumber } = rawArgs as { prNumber: number }
        return service.getPullRequestChecks(resolveAgentCwd(exec), prNumber)
      },
    },
  ]
}

function createIssueReadOnlyTools(service: GitHubService) {
  return [
    {
      name: 'github_list_issues',
      description: '只读列出当前项目 GitHub 仓库的 Issues。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['open', 'closed', 'all'] },
          query: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: JSON_TOOL_OUTPUT,
      async execute(rawArgs: unknown, exec: ToolExecContextLike) {
        const args = (rawArgs ?? {}) as { state?: 'open' | 'closed' | 'all'; query?: string }
        return service.listIssues(resolveAgentCwd(exec), args)
      },
    },
    {
      name: 'github_get_issue',
      description: '只读读取指定编号 Issue 的正文与全部评论。',
      parameters: {
        type: 'object',
        properties: { issueNumber: { type: 'integer', description: '正整数 Issue 编号' } },
        required: ['issueNumber'],
        additionalProperties: false,
      },
      output: JSON_TOOL_OUTPUT,
      async execute(rawArgs: unknown, exec: ToolExecContextLike) {
        const { issueNumber } = rawArgs as { issueNumber: number }
        return service.getIssueDetail(resolveAgentCwd(exec), issueNumber)
      },
    },
  ]
}

function createReadOnlyGitHubTools(service: GitHubService) {
  return [...createPrReadOnlyTools(service), ...createIssueReadOnlyTools(service)]
}

function createCreatePrTool(ctx: GitHubToolContextLike, service: GitHubService) {
  return {
    name: 'github_create_pr',
    description: '在当前项目 GitHub 仓库创建 Pull Request（写操作，需人工审批）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        head: { type: 'string' },
        base: { type: 'string' },
        draft: { type: 'boolean' },
      },
      required: ['title', 'head', 'base'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: ToolExecContextLike) {
      const args = rawArgs as {
        title: string
        body?: string
        head: string
        base: string
        draft?: boolean
      }
      await requireGitHubWriteApproval({
        ctx,
        exec,
        toolName: 'github_create_pr',
        reason: `在 GitHub 创建 Pull Request「${args.title}」（${args.head} -> ${args.base}）`,
      })
      return service.createPullRequest(resolveAgentCwd(exec), {
        title: args.title,
        body: args.body ?? '',
        head: args.head,
        base: args.base,
        draft: args.draft === true,
      })
    },
  }
}

function createReviewPrTool(ctx: GitHubToolContextLike, service: GitHubService) {
  return {
    name: 'github_review_pr',
    description: '对指定 PR 发表 Review（APPROVE / REQUEST_CHANGES / COMMENT，需人工审批）。',
    parameters: {
      type: 'object',
      properties: {
        prNumber: { type: 'integer', description: '正整数 PR 编号' },
        event: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] },
        body: { type: 'string' },
      },
      required: ['prNumber', 'event'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: ToolExecContextLike) {
      const args = rawArgs as { prNumber: number; event: GitHubReviewEvent; body?: string }
      await requireGitHubWriteApproval({
        ctx,
        exec,
        toolName: 'github_review_pr',
        reason: `对 GitHub PR #${String(args.prNumber)} 提交 ${args.event} 审阅`,
      })
      return service.submitPullRequestReview(resolveAgentCwd(exec), {
        prNumber: args.prNumber,
        event: args.event,
        body: args.body ?? '',
      })
    },
  }
}

function createCommentIssueTool(ctx: GitHubToolContextLike, service: GitHubService) {
  return {
    name: 'github_comment_issue',
    description: '在指定 GitHub Issue 或 PR 下发表评论（写操作，需人工审批）。',
    parameters: {
      type: 'object',
      properties: {
        issueNumber: { type: 'integer', description: '正整数 Issue 或 PR 编号' },
        body: { type: 'string' },
      },
      required: ['issueNumber', 'body'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: ToolExecContextLike) {
      const args = rawArgs as { issueNumber: number; body: string }
      await requireGitHubWriteApproval({
        ctx,
        exec,
        toolName: 'github_comment_issue',
        reason: `在 GitHub Issue/PR #${String(args.issueNumber)} 下发表评论`,
      })
      return service.commentOnIssue(resolveAgentCwd(exec), args.issueNumber, args.body)
    },
  }
}

function createWriteGitHubTools(ctx: GitHubToolContextLike, service: GitHubService) {
  return [
    createCreatePrTool(ctx, service),
    createReviewPrTool(ctx, service),
    createCommentIssueTool(ctx, service),
  ]
}

/** 构造全部 8 个受控 GitHub 工具（供原生 `ctx.tools` 与 ACP MCP 复用）。 */
export function buildControlledGitHubTools(ctx: GitHubToolContextLike, service: GitHubService) {
  return [...createReadOnlyGitHubTools(service), ...createWriteGitHubTools(ctx, service)]
}

/** 将受控 GitHub 工具同时注册到原生工具表和 `@mydsh/cli-bridge`（`github` 能力域）。 */
export function registerGitHubAgentTools(
  ctx: GitHubToolContextLike,
  service: GitHubService,
): () => void {
  const toolDefs = buildControlledGitHubTools(ctx, service)
  const disposers: Array<() => void> = []

  const nativeTools = ctx.get('tools' as never) as
    { register(tool: unknown): () => void } | undefined
  if (nativeTools && typeof nativeTools.register === 'function') {
    for (const def of toolDefs) disposers.push(nativeTools.register(def))
  }

  const cliBridge = ctx.get('mydshCliBridge' as never) as
    { registerTool(tool: unknown): () => void } | undefined
  if (cliBridge && typeof cliBridge.registerTool === 'function') {
    for (const def of toolDefs) disposers.push(cliBridge.registerTool(def))
  }

  return () => {
    for (const dispose of disposers) dispose()
  }
}
