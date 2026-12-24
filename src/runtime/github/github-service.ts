/**
 * GitHub 后台代理与凭据隔离服务：运行在内置 Runtime 进程。
 * 统一识别项目 GitHub / GitHub Enterprise 远端、从 DSH 本地受保护 `credentials.yaml` 或本机已登录的
 * `gh` CLI 解析凭据，并代理全部 PR / Diff / Review / CI Checks / Issue 请求；Token 全程不离开后台内存。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  githubPatCredentialKey,
  normalizeGitHubHost,
  parseGitHubRemoteUrl,
  resolveGitHubApiBase,
  sanitizeGitHubMessage,
  type GitHubAuthSource,
  type GitHubCheckRunItem,
  type GitHubCommentItem,
  type GitHubCreatePrRequest,
  type GitHubIssueDetail,
  type GitHubIssueSummary,
  type GitHubPrChecksResult,
  type GitHubProjectStatus,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFile,
  type GitHubPullRequestSummary,
  type GitHubRepoRef,
  type GitHubReviewItem,
  type GitHubReviewPrRequest,
} from '../../shared/github.ts'

const execFileAsync = promisify(execFile)
const EXEC_TIMEOUT_MS = 10_000
const HTTP_TIMEOUT_MS = 20_000
const MAX_LOG_CHARS = 18_000

/** 与 DSH `ctx.credentials` 对齐的最小受保护凭据记录接口（支持单测注入假存储）。 */
export interface GitHubCredentialStoreLike {
  readRecord(
    key: string,
  ): Promise<{ readonly kind?: string; readonly payload?: unknown } | undefined>
  modifyRecord(
    key: string,
    updater: (
      current: unknown,
    ) => Promise<{ readonly kind: string; readonly payload: Record<string, unknown> }>,
  ): Promise<unknown>
  deleteRecord(key: string): Promise<void>
  listRecords?(): Promise<readonly { readonly key: string }[]>
}

/** 可注入的命令行与 fetch 依赖（便于单测完全隔离本机网络与 `gh` CLI）。 */
export interface GitHubServiceDeps {
  readonly credentials: GitHubCredentialStoreLike | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly execGhToken?: ((host: string) => Promise<string | null>) | undefined
  readonly readGitRemoteInfo?: ((cwd: string) => Promise<GitRemoteProbeResult>) | undefined
}

/** 仓库远端探测结果。 */
export interface GitRemoteProbeResult {
  readonly remotes: ReadonlyArray<{ readonly name: string; readonly url: string }>
  readonly currentBranch: string | null
}

async function defaultReadGitRemoteInfo(cwd: string): Promise<GitRemoteProbeResult> {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
  const [remoteRes, branchRes] = await Promise.all([
    execFileAsync(process.env.MYDSH_GIT_EXECUTABLE ?? 'git', ['remote', '-v'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
      env,
    }).catch(() => ({ stdout: '' })),
    execFileAsync(
      process.env.MYDSH_GIT_EXECUTABLE ?? 'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
        env,
      },
    ).catch(() => ({ stdout: '' })),
  ])
  const seen = new Set<string>()
  const remotes: Array<{ name: string; url: string }> = []
  for (const line of remoteRes.stdout.split(/\r?\n/u)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/u.exec(line.trim())
    if (!match) continue
    const name = match[1]!
    const url = match[2]!
    if (seen.has(name)) continue
    seen.add(name)
    remotes.push({ name, url })
  }
  const rawBranch = branchRes.stdout.trim()
  const currentBranch = rawBranch === '' || rawBranch === 'HEAD' ? null : rawBranch
  return { remotes, currentBranch }
}

async function defaultExecGhToken(host: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      process.env.MYDSH_GH_EXECUTABLE ?? 'gh',
      ['auth', 'token', '--hostname', host],
      { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
    )
    const token = stdout.trim()
    return token === '' ? null : token
  } catch {
    return null
  }
}

function readPatFromRecord(record: { readonly payload?: unknown } | undefined): string | null {
  if (!record || typeof record.payload !== 'object' || record.payload === null) return null
  const token = (record.payload as { token?: unknown }).token
  return typeof token === 'string' && token.trim() !== '' ? token.trim() : null
}

function mapPullRequestSummary(raw: Record<string, unknown>): GitHubPullRequestSummary {
  const user = (raw.user as { login?: string } | undefined)?.login ?? 'unknown'
  const head = (raw.head as { ref?: string; sha?: string } | undefined) ?? {}
  const base = (raw.base as { ref?: string } | undefined) ?? {}
  const merged = Boolean(raw.merged_at) || raw.merged === true
  let state: 'open' | 'closed' | 'merged' = 'open'
  if (merged) state = 'merged'
  else if (raw.state === 'closed') state = 'closed'
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map(item =>
          typeof item === 'object' && item !== null ? (item as { name?: string }).name : '',
        )
        .filter((name): name is string => typeof name === 'string' && name !== '')
    : []
  return {
    number: Number(raw.number) || 0,
    title: String(raw.title ?? ''),
    state,
    draft: raw.draft === true,
    author: user,
    headRef: String(head.ref ?? ''),
    baseRef: String(base.ref ?? ''),
    headSha: String(head.sha ?? ''),
    updatedAt: String(raw.updated_at ?? raw.created_at ?? ''),
    htmlUrl: String(raw.html_url ?? ''),
    labels,
    commentsCount: (Number(raw.comments) || 0) + (Number(raw.review_comments) || 0),
  }
}

function mapIssueSummary(raw: Record<string, unknown>): GitHubIssueSummary {
  const user = (raw.user as { login?: string } | undefined)?.login ?? 'unknown'
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map(item =>
          typeof item === 'object' && item !== null ? (item as { name?: string }).name : '',
        )
        .filter((name): name is string => typeof name === 'string' && name !== '')
    : []
  return {
    number: Number(raw.number) || 0,
    title: String(raw.title ?? ''),
    state: raw.state === 'closed' ? 'closed' : 'open',
    author: user,
    updatedAt: String(raw.updated_at ?? raw.created_at ?? ''),
    htmlUrl: String(raw.html_url ?? ''),
    labels,
    commentsCount: Number(raw.comments) || 0,
  }
}

function computeOverallCheckState(
  runs: readonly GitHubCheckRunItem[],
): GitHubPrChecksResult['overall'] {
  if (runs.length === 0) return 'neutral'
  if (
    runs.some(
      run =>
        run.conclusion === 'failure' ||
        run.conclusion === 'timed_out' ||
        run.conclusion === 'cancelled' ||
        run.conclusion === 'action_required',
    )
  ) {
    return 'failure'
  }
  if (runs.some(run => run.status !== 'completed')) return 'pending'
  if (runs.some(run => run.conclusion === 'success')) return 'success'
  return 'neutral'
}

function remotePriority(name: string): number {
  if (name === 'origin') return 0
  if (name === 'upstream') return 1
  return 2
}

/** 封装 GitHub REST 代理、PAT 凭据存储与 `gh` CLI 复用的后台服务。 */
export class GitHubService {
  private readonly credentials: GitHubCredentialStoreLike | undefined
  private readonly fetchImpl: typeof fetch
  private readonly execGhToken: (host: string) => Promise<string | null>
  private readonly readGitRemoteInfo: (cwd: string) => Promise<GitRemoteProbeResult>

  constructor(deps: GitHubServiceDeps) {
    this.credentials = deps.credentials
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.execGhToken = deps.execGhToken ?? defaultExecGhToken
    this.readGitRemoteInfo = deps.readGitRemoteInfo ?? defaultReadGitRemoteInfo
  }

  private async configuredHosts(): Promise<string[]> {
    if (!this.credentials?.listRecords) return []
    const records = await this.credentials.listRecords().catch(() => [])
    const prefix = 'mydsh.github.pat.'
    return records
      .filter(item => item.key.startsWith(prefix))
      .map(item => item.key.slice(prefix.length))
  }

  /** 识别目录对应的 GitHub 仓库与当前分支，非 GitHub 仓库返回 null。 */
  async detectRepo(cwd: string): Promise<{
    readonly repo: GitHubRepoRef | null
    readonly currentBranch: string | null
  }> {
    const [info, extraHosts] = await Promise.all([
      this.readGitRemoteInfo(cwd),
      this.configuredHosts(),
    ])
    const ordered = [...info.remotes].toSorted(
      (left, right) => remotePriority(left.name) - remotePriority(right.name),
    )
    for (const remote of ordered) {
      const parsed = parseGitHubRemoteUrl(remote.url, remote.name, extraHosts)
      if (parsed !== null) return { repo: parsed, currentBranch: info.currentBranch }
    }
    return { repo: null, currentBranch: info.currentBranch }
  }

  private async resolveAuth(host: string): Promise<{
    readonly token: string | null
    readonly source: GitHubAuthSource
    readonly patConfigured: boolean
    readonly ghCliAvailable: boolean
  }> {
    const patKey = githubPatCredentialKey(host)
    const patRecord = this.credentials
      ? await this.credentials.readRecord(patKey).catch(() => undefined)
      : undefined
    const pat = readPatFromRecord(patRecord)
    if (pat !== null) {
      return { token: pat, source: 'pat', patConfigured: true, ghCliAvailable: false }
    }
    const ghToken = await this.execGhToken(host)
    if (ghToken !== null) {
      return { token: ghToken, source: 'gh-cli', patConfigured: false, ghCliAvailable: true }
    }
    return { token: null, source: 'none', patConfigured: false, ghCliAvailable: false }
  }

  private async apiJson<T>(
    host: string,
    path: string,
    options: {
      readonly method?: string
      readonly body?: unknown
      readonly tokenOverride?: string
    } = {},
  ): Promise<T> {
    const auth =
      options.tokenOverride !== undefined
        ? { token: options.tokenOverride }
        : await this.resolveAuth(host)
    const token = auth.token
    if (!token) {
      throw new Error(`尚未配置 ${host} 的 GitHub PAT，也未检测到已登录的 gh CLI`)
    }
    const url = `${resolveGitHubApiBase(host)}${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(url, {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'MyDSH-Desktop',
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const clean = sanitizeGitHubMessage(text.slice(0, 300), [token])
        throw new Error(
          `GitHub API 请求失败（${String(response.status)}）：${clean || response.statusText}`,
        )
      }
      return (await response.json()) as T
    } catch (caught) {
      const rawMsg = caught instanceof Error ? caught.message : 'GitHub 网络请求失败'
      throw new Error(sanitizeGitHubMessage(rawMsg, [token]), { cause: caught })
    } finally {
      clearTimeout(timer)
    }
  }

  private async apiText(host: string, path: string, token: string): Promise<string | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(`${resolveGitHubApiBase(host)}${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'MyDSH-Desktop',
        },
        signal: controller.signal,
      })
      if (!response.ok) return null
      const text = await response.text()
      return text.length > MAX_LOG_CHARS ? `…\n${text.slice(-MAX_LOG_CHARS)}` : text
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** 读取当前项目 GitHub 仓库与鉴权状态（绝不返回 Token）。 */
  async getProjectStatus(cwd: string | null, explicitHost?: string): Promise<GitHubProjectStatus> {
    const detected = cwd ? await this.detectRepo(cwd) : { repo: null, currentBranch: null }
    const host = detected.repo?.host ?? normalizeGitHubHost(explicitHost)
    const auth = await this.resolveAuth(host)
    let login: string | null = null
    if (auth.token !== null) {
      const user = await this.apiJson<{ login?: string }>(host, '/user', {
        tokenOverride: auth.token,
      }).catch(() => null)
      login = typeof user?.login === 'string' ? user.login : null
    }
    if (cwd !== null && detected.repo === null) {
      return {
        isGitHubRepo: false,
        message: '当前项目未配置 GitHub 远端地址。',
        repo: null,
        currentBranch: detected.currentBranch,
        authSource: auth.source,
        authenticated: auth.token !== null,
        patConfigured: auth.patConfigured,
        ghCliAvailable: auth.ghCliAvailable,
        login,
      }
    }
    return {
      isGitHubRepo: detected.repo !== null,
      repo: detected.repo,
      currentBranch: detected.currentBranch,
      authSource: auth.source,
      authenticated: auth.token !== null,
      patConfigured: auth.patConfigured,
      ghCliAvailable: auth.ghCliAvailable,
      login,
    }
  }

  /** 校验并将 GitHub PAT 仅保存至受保护的 `credentials.yaml`，返回脱敏认证结果。 */
  async savePat(
    hostRaw: string | undefined,
    rawToken: string,
  ): Promise<{
    readonly host: string
    readonly saved: true
    readonly login: string | null
  }> {
    if (!this.credentials) throw new Error('本地受保护凭据存储服务未就绪')
    const host = normalizeGitHubHost(hostRaw)
    const token = rawToken.trim()
    if (token.length < 8 || token.length > 512) throw new Error('GitHub PAT 格式无效')
    const user = await this.apiJson<{ login?: string }>(host, '/user', { tokenOverride: token })
    await this.credentials.modifyRecord(githubPatCredentialKey(host), async () => ({
      kind: 'secret',
      payload: { token, host },
    }))
    return { host, saved: true, login: typeof user.login === 'string' ? user.login : null }
  }

  /** 清除指定域名下保存在 `credentials.yaml` 中的 GitHub PAT。 */
  async clearPat(hostRaw?: string): Promise<{ readonly host: string; readonly cleared: true }> {
    if (!this.credentials) throw new Error('本地受保护凭据存储服务未就绪')
    const host = normalizeGitHubHost(hostRaw)
    await this.credentials.deleteRecord(githubPatCredentialKey(host))
    return { host, cleared: true }
  }

  private async requireRepo(cwd: string): Promise<GitHubRepoRef> {
    const { repo } = await this.detectRepo(cwd)
    if (!repo) throw new Error('当前项目不是 GitHub 仓库')
    return repo
  }

  /** 列出当前仓库的 Pull Requests（支持状态筛选与关键词过滤）。 */
  async listPullRequests(
    cwd: string,
    options: { readonly state?: 'open' | 'closed' | 'all'; readonly query?: string } = {},
  ): Promise<GitHubPullRequestSummary[]> {
    const repo = await this.requireRepo(cwd)
    const state = options.state ?? 'open'
    const items = await this.apiJson<Record<string, unknown>[]>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/pulls?state=${state}&per_page=30&sort=updated&direction=desc`,
    )
    const mapped = items.map(mapPullRequestSummary)
    const needle = options.query?.trim().toLowerCase() ?? ''
    if (!needle) return mapped
    return mapped.filter(
      pr =>
        pr.title.toLowerCase().includes(needle) ||
        String(pr.number).includes(needle) ||
        pr.author.toLowerCase().includes(needle) ||
        pr.headRef.toLowerCase().includes(needle),
    )
  }

  /** 读取单个 PR 的详情、文件 Diff、Review 历史与评论列表。 */
  async getPullRequestDetail(cwd: string, prNumber: number): Promise<GitHubPullRequestDetail> {
    const repo = await this.requireRepo(cwd)
    const basePath = `/repos/${repo.owner}/${repo.repo}`
    const [prRaw, filesRaw, reviewsRaw, issueCommentsRaw, reviewCommentsRaw] = await Promise.all([
      this.apiJson<Record<string, unknown>>(repo.host, `${basePath}/pulls/${String(prNumber)}`),
      this.apiJson<Record<string, unknown>[]>(
        repo.host,
        `${basePath}/pulls/${String(prNumber)}/files?per_page=100`,
      ),
      this.apiJson<Record<string, unknown>[]>(
        repo.host,
        `${basePath}/pulls/${String(prNumber)}/reviews?per_page=50`,
      ),
      this.apiJson<Record<string, unknown>[]>(
        repo.host,
        `${basePath}/issues/${String(prNumber)}/comments?per_page=50`,
      ),
      this.apiJson<Record<string, unknown>[]>(
        repo.host,
        `${basePath}/pulls/${String(prNumber)}/comments?per_page=50`,
      ).catch(() => []),
    ])
    const files: GitHubPullRequestFile[] = filesRaw.map(file => ({
      filename: String(file.filename ?? ''),
      status: String(file.status ?? 'modified'),
      additions: Number(file.additions) || 0,
      deletions: Number(file.deletions) || 0,
      ...(typeof file.patch === 'string' ? { patch: file.patch.slice(0, 24_000) } : {}),
    }))
    const reviews: GitHubReviewItem[] = reviewsRaw.map(item => ({
      id: Number(item.id) || 0,
      author: (item.user as { login?: string } | undefined)?.login ?? 'unknown',
      state: String(item.state ?? ''),
      body: String(item.body ?? ''),
      submittedAt: String(item.submitted_at ?? ''),
    }))
    const comments: GitHubCommentItem[] = [...issueCommentsRaw, ...reviewCommentsRaw]
      .map(item => ({
        id: Number(item.id) || 0,
        author: (item.user as { login?: string } | undefined)?.login ?? 'unknown',
        body: String(item.body ?? ''),
        createdAt: String(item.created_at ?? ''),
        ...(typeof item.path === 'string' ? { path: item.path } : {}),
        ...(typeof item.line === 'number' ? { line: item.line } : {}),
      }))
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    return {
      summary: mapPullRequestSummary(prRaw),
      body: String(prRaw.body ?? ''),
      ...(typeof prRaw.mergeable_state === 'string'
        ? { mergeableState: prRaw.mergeable_state }
        : {}),
      additions: Number(prRaw.additions) || 0,
      deletions: Number(prRaw.deletions) || 0,
      changedFiles: Number(prRaw.changed_files) || files.length,
      files,
      reviews,
      comments,
    }
  }

  /** 读取 PR 最新提交对应的 CI Check Runs，并为失败项尽力拉取尾部失败日志。 */
  async getPullRequestChecks(cwd: string, prNumber: number): Promise<GitHubPrChecksResult> {
    const repo = await this.requireRepo(cwd)
    const prRaw = await this.apiJson<Record<string, unknown>>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/pulls/${String(prNumber)}`,
    )
    const headSha = String((prRaw.head as { sha?: string } | undefined)?.sha ?? '')
    if (!headSha) return { headSha: '', overall: 'neutral', runs: [] }
    const checksRes = await this.apiJson<{ check_runs?: Record<string, unknown>[] }>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/commits/${headSha}/check-runs?per_page=50`,
    )
    const auth = await this.resolveAuth(repo.host)
    const rawRuns = checksRes.check_runs ?? []
    const runs: GitHubCheckRunItem[] = await Promise.all(
      rawRuns.map(async raw => {
        const id = Number(raw.id) || 0
        const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion : null
        const output = raw.output as { summary?: string; text?: string } | undefined
        let failureLog: string | undefined
        if (conclusion === 'failure' || conclusion === 'timed_out') {
          const jobLog = auth.token
            ? await this.apiText(
                repo.host,
                `/repos/${repo.owner}/${repo.repo}/actions/jobs/${String(id)}/logs`,
                auth.token,
              )
            : null
          failureLog = jobLog ?? output?.text?.slice(0, MAX_LOG_CHARS) ?? output?.summary
        }
        return {
          id,
          name: String(raw.name ?? ''),
          status: String(raw.status ?? 'queued'),
          conclusion,
          ...(typeof raw.details_url === 'string' ? { detailsUrl: raw.details_url } : {}),
          ...(typeof output?.summary === 'string' ? { summary: output.summary } : {}),
          ...(failureLog ? { failureLog } : {}),
        }
      }),
    )
    return { headSha, overall: computeOverallCheckState(runs), runs }
  }

  /** 创建新的 Pull Request。 */
  async createPullRequest(
    cwd: string,
    request: Omit<GitHubCreatePrRequest, 'projectId'>,
  ): Promise<GitHubPullRequestSummary> {
    const repo = await this.requireRepo(cwd)
    const created = await this.apiJson<Record<string, unknown>>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/pulls`,
      {
        method: 'POST',
        body: {
          title: request.title,
          body: request.body,
          head: request.head,
          base: request.base,
          draft: request.draft === true,
        },
      },
    )
    return mapPullRequestSummary(created)
  }

  /** 对指定 PR 提交 Review（Approve / Request Changes / Comment）。 */
  async submitPullRequestReview(
    cwd: string,
    request: Omit<GitHubReviewPrRequest, 'projectId'>,
  ): Promise<GitHubReviewItem> {
    const repo = await this.requireRepo(cwd)
    const created = await this.apiJson<Record<string, unknown>>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/pulls/${String(request.prNumber)}/reviews`,
      { method: 'POST', body: { event: request.event, body: request.body } },
    )
    return {
      id: Number(created.id) || 0,
      author: (created.user as { login?: string } | undefined)?.login ?? 'me',
      state: String(created.state ?? request.event),
      body: String(created.body ?? request.body),
      submittedAt: String(created.submitted_at ?? new Date().toISOString()),
    }
  }

  /** 列出当前仓库的非 PR Issues。 */
  async listIssues(
    cwd: string,
    options: { readonly state?: 'open' | 'closed' | 'all'; readonly query?: string } = {},
  ): Promise<GitHubIssueSummary[]> {
    const repo = await this.requireRepo(cwd)
    const state = options.state ?? 'open'
    const raw = await this.apiJson<Record<string, unknown>[]>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/issues?state=${state}&per_page=30&sort=updated&direction=desc`,
    )
    const issues = raw.filter(item => !Object.hasOwn(item, 'pull_request')).map(mapIssueSummary)
    const needle = options.query?.trim().toLowerCase() ?? ''
    if (!needle) return issues
    return issues.filter(
      item =>
        item.title.toLowerCase().includes(needle) ||
        String(item.number).includes(needle) ||
        item.author.toLowerCase().includes(needle),
    )
  }

  /** 读取单个 Issue 详情与评论列表。 */
  async getIssueDetail(cwd: string, issueNumber: number): Promise<GitHubIssueDetail> {
    const repo = await this.requireRepo(cwd)
    const basePath = `/repos/${repo.owner}/${repo.repo}/issues/${String(issueNumber)}`
    const [issueRaw, commentsRaw] = await Promise.all([
      this.apiJson<Record<string, unknown>>(repo.host, basePath),
      this.apiJson<Record<string, unknown>[]>(repo.host, `${basePath}/comments?per_page=50`),
    ])
    return {
      summary: mapIssueSummary(issueRaw),
      body: String(issueRaw.body ?? ''),
      comments: commentsRaw.map(item => ({
        id: Number(item.id) || 0,
        author: (item.user as { login?: string } | undefined)?.login ?? 'unknown',
        body: String(item.body ?? ''),
        createdAt: String(item.created_at ?? ''),
      })),
    }
  }

  /** 在 Issue 或 PR 下发表评论。 */
  async commentOnIssue(cwd: string, issueNumber: number, body: string): Promise<GitHubCommentItem> {
    const repo = await this.requireRepo(cwd)
    const created = await this.apiJson<Record<string, unknown>>(
      repo.host,
      `/repos/${repo.owner}/${repo.repo}/issues/${String(issueNumber)}/comments`,
      { method: 'POST', body: { body } },
    )
    return {
      id: Number(created.id) || 0,
      author: (created.user as { login?: string } | undefined)?.login ?? 'me',
      body: String(created.body ?? body),
      createdAt: String(created.created_at ?? new Date().toISOString()),
    }
  }
}
