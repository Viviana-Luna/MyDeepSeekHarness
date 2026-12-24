/**
 * 设置中心「GitHub 协作」认证配置页：运行在 renderer。
 * 支持为 github.com 或 GitHub Enterprise 自定义域名配置 PAT（直存受保护 `credentials.yaml`），
 * 展示本机 `gh` CLI 自动复用状态，绝不在前端回显已保存的明文 Token。
 */
import { useCallback, useEffect, useState } from 'react'
import type { GitHubProjectStatus } from '../../../../shared/github.ts'
import { useOptionalGitHub } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

function GitHubAuthStatusBadge({ status }: { readonly status: GitHubProjectStatus | null }) {
  return (
    <div className={styles.rowMeta}>
      <span>当前状态：</span>
      {status?.authenticated ? (
        <span className={`${styles.badge ?? ''} ${styles.badgeSuccess ?? ''}`}>
          已认证（{status.authSource === 'pat' ? '本地 PAT' : '本机 gh CLI'}
          {status.login ? ` · @${status.login}` : ''}）
        </span>
      ) : (
        <span className={`${styles.badge ?? ''} ${styles.badgeWarning ?? ''}`}>未认证</span>
      )}
    </div>
  )
}

/** 渲染设置中心 GitHub 认证与凭据隔离配置页。 */
export function GitHubSettingsPage() {
  const api = window.dshDesktop?.github
  const github = useOptionalGitHub()
  const [host, setHost] = useState(github?.status?.repo?.host ?? 'github.com')
  const [token, setToken] = useState('')
  const [status, setStatus] = useState<GitHubProjectStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refreshHostStatus = useCallback(
    async (targetHost: string) => {
      if (api === undefined) return
      try {
        const next = await api.status(undefined, targetHost.trim() || 'github.com')
        setStatus(next)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '检测 GitHub 认证状态失败')
      }
    },
    [api],
  )

  useEffect(() => {
    void refreshHostStatus(host)
  }, [host, refreshHostStatus])

  const handleSavePat = async () => {
    if (api === undefined || token.trim() === '') return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const saved = await api.savePat({ host: host.trim() || 'github.com', token: token.trim() })
      setToken('')
      setMessage(
        `已安全保存 ${saved.host} 的 PAT 至本机受保护凭据库${saved.login ? `（账号：@${saved.login}）` : ''}。`,
      )
      await refreshHostStatus(saved.host)
      await github?.refreshStatus()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存 GitHub PAT 失败')
    } finally {
      setBusy(false)
    }
  }

  const handleClearPat = async () => {
    if (api === undefined) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const cleared = await api.clearPat(host.trim() || 'github.com')
      setMessage(`已移除 ${cleared.host} 保存的 GitHub PAT。`)
      await refreshHostStatus(cleared.host)
      await github?.refreshStatus()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '清除 GitHub PAT 失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-github-settings="true">
      <section className={styles.card}>
        <strong style={{ fontSize: 14 }}>GitHub / GitHub Enterprise 认证</strong>
        <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          Personal Access Token 仅写入受保护的本机 <code>credentials.yaml</code>，所有 GitHub API
          请求由后台代理，绝不暴露给 Agent、普通配置文件或日志。未配置 PAT
          时将自动检测并复用本机已登录的 <code>gh</code> CLI。
        </p>

        <GitHubAuthStatusBadge status={status} />

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>GitHub 主机域名（支持 GitHub Enterprise）</span>
          <input
            aria-label="GitHub 主机域名"
            className={styles.searchInput}
            style={{ height: 34 }}
            value={host}
            placeholder="github.com"
            onChange={event => setHost(event.target.value)}
          />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>Personal Access Token（留空不改）</span>
          <input
            aria-label="GitHub Personal Access Token"
            type="password"
            autoComplete="off"
            className={styles.searchInput}
            style={{ height: 34 }}
            value={token}
            placeholder={
              status?.patConfigured
                ? '已保存密文凭据（输入新 Token 可覆盖）'
                : 'ghp_... 或 github_pat_...'
            }
            onChange={event => setToken(event.target.value)}
          />
        </label>

        <div className={styles.actionBar}>
          <button
            type="button"
            className={`${styles.actionBtn ?? ''} ${styles.actionBtnPrimary ?? ''}`}
            disabled={busy || token.trim().length < 8}
            onClick={() => {
              void handleSavePat()
            }}
          >
            校验并保存 PAT
          </button>
          {status?.patConfigured && (
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy}
              onClick={() => {
                void handleClearPat()
              }}
            >
              移除已存 PAT
            </button>
          )}
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={() => {
              void refreshHostStatus(host)
            }}
          >
            重新检测认证
          </button>
        </div>

        {message !== null && (
          <p className={styles.notice} role="status">
            {message}
          </p>
        )}
        {error !== null && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </section>
    </div>
  )
}
