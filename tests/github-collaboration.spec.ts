/**
 * GitHub / PR 协作后台服务、凭据隔离与受控工具审批单测：
 * 验证 GitHub.com 与 GitHub Enterprise 远端解析、非 GitHub 仓库安静降级、
 * PAT 仅写受保护凭据库且绝不泄漏至状态/日志、gh CLI 自动复用以及写操作审批门禁。
 */
import { describe, expect, it, vi } from 'vitest'
import { buildControlledGitHubTools } from '../packages/desktop-services/src/github-tools.ts'
import {
  GitHubService,
  type GitHubCredentialStoreLike,
} from '../src/runtime/github/github-service.ts'
import {
  githubPatCredentialKey,
  parseGitHubRemoteUrl,
  resolveGitHubApiBase,
  sanitizeGitHubMessage,
} from '../src/shared/github.ts'

function createMemoryCredentials(): GitHubCredentialStoreLike & {
  readonly map: Map<string, { kind: string; payload: Record<string, unknown> }>
} {
  const map = new Map<string, { kind: string; payload: Record<string, unknown> }>()
  return {
    map,
    async readRecord(key) {
      return map.get(key)
    },
    async modifyRecord(key, updater) {
      const next = await updater(map.get(key))
      map.set(key, next)
      return next
    },
    async deleteRecord(key) {
      map.delete(key)
    },
    async listRecords() {
      return [...map.keys()].map(key => ({ key }))
    },
  }
}

describe('GitHub 远端解析与 Token 脱敏', () => {
  it('支持 GitHub.com 与 GitHub Enterprise 远端解析，并拒绝非 GitHub 地址', () => {
    expect(parseGitHubRemoteUrl('git@github.com:deepseek-ai/mydsh.git')).toEqual({
      host: 'github.com',
      owner: 'deepseek-ai',
      repo: 'mydsh',
      remoteName: 'origin',
      webUrl: 'https://github.com/deepseek-ai/mydsh',
    })
    expect(
      parseGitHubRemoteUrl('https://ghe.corp.internal/team/app.git', 'origin', [
        'ghe.corp.internal',
      ]),
    ).toEqual({
      host: 'ghe.corp.internal',
      owner: 'team',
      repo: 'app',
      remoteName: 'origin',
      webUrl: 'https://ghe.corp.internal/team/app',
    })
    expect(resolveGitHubApiBase('github.com')).toBe('https://api.github.com')
    expect(resolveGitHubApiBase('ghe.corp.internal')).toBe('https://ghe.corp.internal/api/v3')
    expect(parseGitHubRemoteUrl('https://gitlab.example.com/org/repo.git')).toBeNull()
  })

  it('从错误信息中彻底脱敏 PAT 与 Bearer Token', () => {
    const secret = 'ghp_1234567890abcdef1234567890'
    const sanitized = sanitizeGitHubMessage(`failed with Bearer ${secret} and ${secret}`, [secret])
    expect(sanitized).not.toContain(secret)
    expect(sanitized).toContain('[REDACTED_GITHUB_TOKEN]')
  })
})

describe('GitHubService 凭据隔离、gh 复用与代理请求', () => {
  it('非 GitHub 仓库安静降级，PAT 仅落入 credentials 且绝不返回前端', async () => {
    const creds = createMemoryCredentials()
    const secretToken = 'ghp_super_secret_token_999999'
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlText = String(url)
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${secretToken}`)
      if (urlText.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'rainy' }), { status: 200 })
      }
      if (urlText.includes('/pulls?')) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: 'feat: worktree support',
              state: 'open',
              draft: false,
              user: { login: 'rainy' },
              head: { ref: 'feat/wt', sha: 'deadbeef' },
              base: { ref: 'main' },
              updated_at: '2026-12-24T10:00:00Z',
              html_url: 'https://github.com/org/repo/pull/42',
              labels: [{ name: 'enhancement' }],
              comments: 2,
              review_comments: 1,
            },
          ]),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ message: `err ${secretToken}` }), { status: 500 })
    })

    const nonGitHubService = new GitHubService({
      credentials: creds,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execGhToken: async () => null,
      readGitRemoteInfo: async () => ({
        remotes: [{ name: 'origin', url: 'https://gitlab.local/a/b.git' }],
        currentBranch: 'main',
      }),
    })
    const degraded = await nonGitHubService.getProjectStatus('/repo')
    expect(degraded.isGitHubRepo).toBe(false)

    const service = new GitHubService({
      credentials: creds,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execGhToken: async () => null,
      readGitRemoteInfo: async () => ({
        remotes: [{ name: 'origin', url: 'https://github.com/org/repo.git' }],
        currentBranch: 'feat/wt',
      }),
    })

    const saved = await service.savePat('github.com', secretToken)
    expect(saved).toEqual({ host: 'github.com', saved: true, login: 'rainy' })
    expect(creds.map.has(githubPatCredentialKey('github.com'))).toBe(true)

    const status = await service.getProjectStatus('/repo')
    expect(status.isGitHubRepo).toBe(true)
    expect(status.authenticated).toBe(true)
    expect(status.authSource).toBe('pat')
    expect(status.login).toBe('rainy')
    expect(JSON.stringify(status)).not.toContain(secretToken)

    const prs = await service.listPullRequests('/repo')
    expect(prs).toHaveLength(1)
    expect(prs[0]?.number).toBe(42)

    // 验证异常信息也会彻底清除明文 Token
    await expect(service.listIssues('/repo')).rejects.not.toThrow(secretToken)
  })

  it('未保存 PAT 时自动检测并复用本机已登录的 gh CLI，且写操作工具受审批门禁保护', async () => {
    const creds = createMemoryCredentials()
    const ghSecret = 'gho_cli_token_abcdef123456'
    const fetchMock = vi.fn(async (url: string | URL) => {
      const text = String(url)
      if (text.endsWith('/user'))
        return new Response(JSON.stringify({ login: 'cli-user' }), { status: 200 })
      if (text.endsWith('/comments')) {
        return new Response(
          JSON.stringify({
            id: 9,
            user: { login: 'cli-user' },
            body: 'LGTM',
            created_at: '2026-12-24',
          }),
          { status: 201 },
        )
      }
      return new Response(JSON.stringify([]), { status: 200 })
    })
    const service = new GitHubService({
      credentials: creds,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execGhToken: async () => ghSecret,
      readGitRemoteInfo: async () => ({
        remotes: [{ name: 'origin', url: 'git@github.com:org/repo.git' }],
        currentBranch: 'main',
      }),
    })

    const status = await service.getProjectStatus('/repo')
    expect(status.authSource).toBe('gh-cli')
    expect(status.login).toBe('cli-user')
    expect(JSON.stringify(status)).not.toContain(ghSecret)

    const approvalMock = vi.fn(async () => 'denied')
    const tools = buildControlledGitHubTools(
      { get: key => (String(key) === 'approval' ? { request: approvalMock } : undefined) },
      service,
    )
    const commentTool = tools.find(item => item.name === 'github_comment_issue')!
    const fakeExec = {
      agent: { session: { header: { cwd: '/repo' } } },
      signal: new AbortController().signal,
    }

    // 审批被拒绝时绝不发起写入请求
    await expect(commentTool.execute({ issueNumber: 12, body: 'LGTM' }, fakeExec)).rejects.toThrow(
      /拒绝/u,
    )

    // 审批放行后正常执行评论
    approvalMock.mockResolvedValueOnce('allowed-once')
    const posted = (await commentTool.execute({ issueNumber: 12, body: 'LGTM' }, fakeExec)) as {
      id: number
    }
    expect(posted.id).toBe(9)
  })
})
