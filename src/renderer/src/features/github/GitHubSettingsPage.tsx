/**
 * 设置中心「GitHub 协作」认证配置页：运行在 renderer。
 * 支持为 github.com 或 GitHub Enterprise 自定义域名配置 PAT（直存受保护 `credentials.yaml`），
 * 展示本机 `gh` CLI 自动复用状态，绝不在前端回显已保存的明文 Token。
 */
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { GitHubProjectStatus } from '../../../../shared/github.ts'
import {
  CapabilityNotice,
  SettingRow,
  SettingsButton,
  SettingsInput,
  SettingsPasswordInput,
  SettingsSection,
  StatusDot,
} from '../settings/SettingsPrimitives.tsx'
import { useOptionalGitHub } from './GitHubProvider.tsx'
import styles from './GitHub.module.css'

function formatAuthStatusText(status: GitHubProjectStatus | null): string {
  if (!status?.authenticated) return '未认证'
  const source = status.authSource === 'pat' ? '本地 PAT' : '本机 gh CLI'
  return status.login ? `已认证（${source} · @${status.login}）` : `已认证（${source}）`
}

function GitHubAuthSection({
  host,
  token,
  status,
  busy,
  onHostChange,
  onTokenChange,
  onRefresh,
  onClearPat,
  onSavePat,
}: {
  readonly host: string
  readonly token: string
  readonly status: GitHubProjectStatus | null
  readonly busy: boolean
  readonly onHostChange: (value: string) => void
  readonly onTokenChange: (value: string) => void
  readonly onRefresh: () => void
  readonly onClearPat: () => void
  readonly onSavePat: () => void
}) {
  return (
    <SettingsSection
      title="认证与凭据隔离"
      description="Personal Access Token 仅写入受保护的本机 credentials.yaml；未配置 PAT 时将自动检测并复用本机已登录的 gh CLI。"
    >
      <SettingRow
        title="当前认证状态"
        description="展示目标域名当前的 PAT 或本机 gh CLI 认证识别结果。"
      >
        <div className={styles.settingsStatus}>
          <span className={styles.settingsStatusLabel}>
            <StatusDot state={status?.authenticated ? 'positive' : 'warning'} />
            <span>{formatAuthStatusText(status)}</span>
          </span>
          <SettingsButton
            variant="subtle"
            icon={<RefreshCw size={13} aria-hidden="true" />}
            disabled={busy}
            onClick={onRefresh}
          >
            重新检测认证
          </SettingsButton>
        </div>
      </SettingRow>

      <SettingRow
        title="GitHub 主机域名"
        description="默认 github.com，可改为 GitHub Enterprise 自定义域名。"
      >
        <SettingsInput
          aria-label="GitHub 主机域名"
          value={host}
          placeholder="github.com"
          disabled={busy}
          onValueChange={onHostChange}
        />
      </SettingRow>

      <SettingRow
        title="Personal Access Token"
        description="留空不改；输入新 Token 并保存后立即覆盖并写入受保护凭据库。"
      >
        <SettingsPasswordInput
          aria-label="GitHub Personal Access Token"
          autoComplete="off"
          value={token}
          disabled={busy}
          placeholder={
            status?.patConfigured
              ? '已保存密文凭据（输入新 Token 可覆盖）'
              : 'ghp_... 或 github_pat_...'
          }
          onValueChange={onTokenChange}
        />
      </SettingRow>

      <div className={styles.settingsFooterActions}>
        {status?.patConfigured && (
          <SettingsButton variant="danger" disabled={busy} onClick={onClearPat}>
            移除已存 PAT
          </SettingsButton>
        )}
        <SettingsButton
          variant="primary"
          loading={busy}
          disabled={busy || token.trim().length < 8}
          onClick={onSavePat}
        >
          校验并保存 PAT
        </SettingsButton>
      </div>
    </SettingsSection>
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
    <div
      className="settings-page"
      aria-labelledby="settings-github-title"
      data-github-settings="true"
    >
      <header className="settings-page__heading">
        <h2 id="settings-github-title">GitHub 协作</h2>
        <p>
          配置 GitHub 或 GitHub Enterprise 认证凭据；所有请求由后台隔离代理，绝不向 Agent
          或普通日志泄露密钥。
        </p>
      </header>

      <GitHubAuthSection
        host={host}
        token={token}
        status={status}
        busy={busy}
        onHostChange={setHost}
        onTokenChange={setToken}
        onRefresh={() => {
          void refreshHostStatus(host)
        }}
        onClearPat={() => {
          void handleClearPat()
        }}
        onSavePat={() => {
          void handleSavePat()
        }}
      />

      {message !== null && <CapabilityNotice title="操作已完成">{message}</CapabilityNotice>}
      {error !== null && (
        <CapabilityNotice title="操作未完成" tone="error">
          {error}
        </CapabilityNotice>
      )}
    </div>
  )
}
