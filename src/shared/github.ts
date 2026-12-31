/**
 * GitHub / PR 协作插件共享契约、远端地址解析与脱敏校验：
 * 供主进程、后台 Runtime 与 renderer 共用；严禁在此定义任何向前端回传明文 Token 的结构。
 */

/** 桌面端 GitHub 协作私有 IPC 通道集合。 */
export const DESKTOP_GITHUB_CHANNELS = Object.freeze({
  status: 'dsh-desktop:github:status',
  savePat: 'dsh-desktop:github:save-pat',
  clearPat: 'dsh-desktop:github:clear-pat',
  listPrs: 'dsh-desktop:github:list-prs',
  getPrDetail: 'dsh-desktop:github:get-pr-detail',
  getPrChecks: 'dsh-desktop:github:get-pr-checks',
  createPr: 'dsh-desktop:github:create-pr',
  reviewPr: 'dsh-desktop:github:review-pr',
  listIssues: 'dsh-desktop:github:list-issues',
  getIssueDetail: 'dsh-desktop:github:get-issue-detail',
  commentIssue: 'dsh-desktop:github:comment-issue',
})

/** 从 Git 远端解析出的 GitHub / GitHub Enterprise 仓库坐标。 */
export interface GitHubRepoRef {
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly remoteName: string
  readonly webUrl: string
}

/** 当前仓库采用的 GitHub 鉴权方式（绝不包含 Token 明文）。 */
export type GitHubAuthSource = 'pat' | 'gh-cli' | 'none'

/** 当前项目的 GitHub 仓库识别与认证就绪状态。 */
export interface GitHubProjectStatus {
  readonly isGitHubRepo: boolean
  readonly message?: string | undefined
  readonly repo: GitHubRepoRef | null
  readonly currentBranch: string | null
  readonly authSource: GitHubAuthSource
  readonly authenticated: boolean
  readonly patConfigured: boolean
  readonly ghCliAvailable: boolean
  readonly login: string | null
}

/** PR 列表单条摘要。 */
export interface GitHubPullRequestSummary {
  readonly number: number
  readonly title: string
  readonly state: 'open' | 'closed' | 'merged'
  readonly draft: boolean
  readonly author: string
  readonly headRef: string
  readonly baseRef: string
  readonly headSha: string
  readonly updatedAt: string
  readonly htmlUrl: string
  readonly labels: readonly string[]
  readonly commentsCount: number
}

/** PR 变更文件与补丁。 */
export interface GitHubPullRequestFile {
  readonly filename: string
  readonly status: string
  readonly additions: number
  readonly deletions: number
  readonly patch?: string | undefined
}

/** PR Review 记录。 */
export interface GitHubReviewItem {
  readonly id: number
  readonly author: string
  readonly state: string
  readonly body: string
  readonly submittedAt: string
}

/** Issue 或 PR 评论条目。 */
export interface GitHubCommentItem {
  readonly id: number
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly path?: string | undefined
  readonly line?: number | undefined
}

/** 单个 PR 完整详情（含文件 Diff、Review 与评论）。 */
export interface GitHubPullRequestDetail {
  readonly summary: GitHubPullRequestSummary
  readonly body: string
  readonly mergeableState?: string | undefined
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
  readonly files: readonly GitHubPullRequestFile[]
  readonly reviews: readonly GitHubReviewItem[]
  readonly comments: readonly GitHubCommentItem[]
}

/** 单条 CI Check Run 状态与失败摘要/日志。 */
export interface GitHubCheckRunItem {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly detailsUrl?: string | undefined
  readonly summary?: string | undefined
  readonly failureLog?: string | undefined
}

/** PR 关联的全部 CI Checks 聚合状态。 */
export interface GitHubPrChecksResult {
  readonly headSha: string
  readonly overall: 'success' | 'failure' | 'pending' | 'neutral'
  readonly runs: readonly GitHubCheckRunItem[]
}

/** Issue 列表摘要。 */
export interface GitHubIssueSummary {
  readonly number: number
  readonly title: string
  readonly state: 'open' | 'closed'
  readonly author: string
  readonly updatedAt: string
  readonly htmlUrl: string
  readonly labels: readonly string[]
  readonly commentsCount: number
}

/** Issue 完整详情。 */
export interface GitHubIssueDetail {
  readonly summary: GitHubIssueSummary
  readonly body: string
  readonly comments: readonly GitHubCommentItem[]
}

/** 创建 Pull Request 的请求参数。 */
export interface GitHubCreatePrRequest {
  readonly projectId: string
  readonly title: string
  readonly body: string
  readonly head: string
  readonly base: string
  readonly draft?: boolean | undefined
}

/** 提交 PR Review 的动作类型。 */
export type GitHubReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'

/** 提交 PR Review 的请求参数。 */
export interface GitHubReviewPrRequest {
  readonly projectId: string
  readonly prNumber: number
  readonly event: GitHubReviewEvent
  readonly body: string
}

/** 在 Issue 或 PR 下发表评论的请求参数。 */
export interface GitHubCommentIssueRequest {
  readonly projectId: string
  readonly issueNumber: number
  readonly body: string
}

/** 保存 GitHub PAT 的请求参数（仅传入后台凭据存储）。 */
export interface GitHubSavePatRequest {
  readonly host?: string | undefined
  readonly token: string
}

const HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/u
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/u
const GIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/iu
const TOKEN_LEAK_PATTERN =
  /(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{16,}|Bearer\s+[A-Za-z0-9._-]{10,})/gu

function isValidGitHubHost(host: string): boolean {
  if (!HOST_PATTERN.test(host) || host.length > 253) return false
  if (IPV4_LITERAL_PATTERN.test(host)) return false
  return true
}

function isValidRepoSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && REPO_SEGMENT_PATTERN.test(segment)
}

/** 校验 Git 提交 SHA 是否为合法的 7~64 位十六进制字符串。 */
export function isValidGitHubSha(value: string): boolean {
  return GIT_SHA_PATTERN.test(value)
}

/** 规范化并校验 GitHub / GitHub Enterprise 主机名（默认 `github.com`）。 */
export function normalizeGitHubHost(raw?: string | null): string {
  const value = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, '')
    .replace(/\/.*$/u, '')
  const host = value === '' ? 'github.com' : value
  if (!isValidGitHubHost(host)) {
    throw new Error('GitHub 主机域名格式无效')
  }
  return host
}

/** 根据主机名生成 DSH `credentials.yaml` 中的稳定记录键名。 */
export function githubPatCredentialKey(host?: string | null): string {
  const normalized = normalizeGitHubHost(host)
  return `mydsh.github.pat.${normalized}`
}

/** 根据主机名解析 REST API 基础地址（兼容 GitHub.com 与 GitHub Enterprise）。 */
export function resolveGitHubApiBase(host: string): string {
  const normalized = normalizeGitHubHost(host)
  return normalized === 'github.com' ? 'https://api.github.com' : `https://${normalized}/api/v3`
}

/** 解析 HTTPS 或 SSH 格式的 Git 远端 URL；非合法双段仓库地址返回 null。 */
export function parseGitHubRemoteUrl(
  rawUrl: string,
  remoteName = 'origin',
  extraAllowedHosts: readonly string[] = [],
): GitHubRepoRef | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  let host = ''
  let pathPart = ''
  const scpMatch = /^(?:[^@\s/]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/u.exec(trimmed)
  if (scpMatch && !trimmed.includes('://')) {
    host = scpMatch[1]!.toLowerCase()
    pathPart = scpMatch[2]!
  } else {
    try {
      const parsed = new URL(trimmed)
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null
      host = parsed.hostname.toLowerCase()
      pathPart = parsed.pathname.replace(/^\/+/u, '')
    } catch {
      return null
    }
  }
  if (!isValidGitHubHost(host)) return null
  const allowedExtras = new Set(extraAllowedHosts.map(item => item.trim().toLowerCase()))
  const isTrustedHost = host === 'github.com' || allowedExtras.has(host)
  if (!isTrustedHost) return null

  const cleanPath = pathPart.replace(/\.git$/iu, '').replace(/\/+$/u, '')
  const segments = cleanPath.split('/').filter(Boolean)
  if (segments.length !== 2) return null
  const [owner, repo] = segments as [string, string]
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null
  return {
    host,
    owner,
    repo,
    remoteName,
    webUrl: `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  }
}

/** 清理错误或日志文案中可能意外夹带的 GitHub Token，确保凭据永不泄漏。 */
export function sanitizeGitHubMessage(
  raw: string,
  explicitSecrets: readonly string[] = [],
): string {
  let output = raw.replace(TOKEN_LEAK_PATTERN, '[REDACTED_GITHUB_TOKEN]')
  for (const secret of explicitSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join('[REDACTED_GITHUB_TOKEN]')
    }
  }
  return output
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new Error(`${label}无效或超出长度上限`)
  }
  return value.trim()
}

function requirePositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label}必须是正整数`)
  }
  return value
}

/** 校验创建 PR 请求载荷。 */
export function parseGitHubCreatePrRequest(raw: unknown): GitHubCreatePrRequest {
  if (!isRecord(raw)) throw new Error('创建 PR 参数无效')
  return {
    projectId: requireNonEmptyString(raw.projectId, '项目标识', 256),
    title: requireNonEmptyString(raw.title, 'PR 标题', 300),
    body: typeof raw.body === 'string' ? raw.body.slice(0, 32_000) : '',
    head: requireNonEmptyString(raw.head, '源分支', 200),
    base: requireNonEmptyString(raw.base, '目标分支', 200),
    draft: raw.draft === true,
  }
}

/** 校验提交 PR Review 请求载荷。 */
export function parseGitHubReviewPrRequest(raw: unknown): GitHubReviewPrRequest {
  if (!isRecord(raw)) throw new Error('PR 审阅参数无效')
  const event = raw.event
  if (event !== 'APPROVE' && event !== 'REQUEST_CHANGES' && event !== 'COMMENT') {
    throw new Error('不支持的 PR Review 动作类型')
  }
  const body = typeof raw.body === 'string' ? raw.body.trim().slice(0, 32_000) : ''
  if ((event === 'REQUEST_CHANGES' || event === 'COMMENT') && body === '') {
    throw new Error('请求修改或发表审阅评论时必须填写意见内容')
  }
  return {
    projectId: requireNonEmptyString(raw.projectId, '项目标识', 256),
    prNumber: requirePositiveInt(raw.prNumber, 'PR 编号'),
    event,
    body,
  }
}

/** 校验 Issue/PR 评论请求载荷。 */
export function parseGitHubCommentIssueRequest(raw: unknown): GitHubCommentIssueRequest {
  if (!isRecord(raw)) throw new Error('评论请求参数无效')
  return {
    projectId: requireNonEmptyString(raw.projectId, '项目标识', 256),
    issueNumber: requirePositiveInt(raw.issueNumber, 'Issue 编号'),
    body: requireNonEmptyString(raw.body, '评论内容', 32_000),
  }
}
