/**
 * 插件管理面板中的内置「ACP 外部代理」卡片与详情页。
 * 运行在 renderer；集中管理全局启停开关、引擎新增/编辑/探测与受控 MCP 外围能力开关。
 */
import { Button, Checkbox } from 'antd'
import { Bot, Download, LoaderCircle, Plus, RefreshCw, Settings2 } from 'lucide-react'
import { SettingsSwitch } from '../settings/SettingsPrimitives.tsx'
import { AcpAuthActions } from '../acp/AcpAuthActions.tsx'
import { canAcpProfileLogin, canAcpProfileLogout } from '../acp/acp-auth.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import {
  ACP_TOOL_DOMAINS,
  canAutoInstallAcpProfile,
  type AcpEngineProfile,
  type AcpProbeResult,
  type AcpToolDomain,
} from '../acp/acp-types.ts'

/** 插件管理列表中的内置 ACP 条目元数据。 */
export const ACP_BUILTIN_PLUGIN = {
  key: 'builtin:acp',
  title: 'ACP 外部代理',
  description:
    '通过标准 ACP 协议接入本机 Antigravity 与自定义编码 Agent，复用工作区与受控外围工具。',
  detailDescription:
    '启用后在新对话预设栏右侧提供「ACP 智能体」入口；停用时立即结束全部活动 ACP 子进程并吊销外围工具租约。',
} as const

/** 插件管理列表中的内置 ACP 行卡片（含行内启用开关与详情入口）。 */
export function AcpBuiltinPluginRow({ onOpen }: { readonly onOpen: () => void }) {
  const acp = useOptionalAcp()
  const enabled = acp?.enabled ?? true
  const toggling = acp?.togglingEnabled ?? false
  return (
    <div className="plugin-manager__row plugin-manager__row--installed">
      <button
        className="plugin-manager__open"
        type="button"
        data-plugin-key={ACP_BUILTIN_PLUGIN.key}
        aria-label={`配置 ${ACP_BUILTIN_PLUGIN.title}`}
        onClick={onOpen}
      >
        <span className="plugin-manager__icon plugin-manager__icon--acp">
          <Bot size={25} aria-hidden="true" />
        </span>
        <span className="plugin-manager__copy">
          <strong>{ACP_BUILTIN_PLUGIN.title}</strong>
          <small>{ACP_BUILTIN_PLUGIN.description}</small>
          {!enabled && <small data-status="disabled">已停用</small>}
        </span>
      </button>
      <SettingsSwitch
        checked={enabled}
        aria-label={`启用 ${ACP_BUILTIN_PLUGIN.title}`}
        disabled={acp === null || toggling}
        onChange={next => {
          void acp?.setEnabled(next)
        }}
      />
    </div>
  )
}

function renderEngineStatus(
  profile: AcpEngineProfile,
  probe: AcpProbeResult | undefined,
  flags: {
    readonly isInstalling: boolean
    readonly isAuthenticating: boolean
    readonly isLoggingOut: boolean
  },
) {
  if (flags.isInstalling) {
    return <small data-status="active">正在自动下载并安装官方 Antigravity CLI…</small>
  }
  if (flags.isAuthenticating) {
    return <small data-status="active">正在等待浏览器完成登录授权…</small>
  }
  if (flags.isLoggingOut) {
    return <small data-status="active">正在退出登录并清理凭据…</small>
  }
  if (!probe) return null
  return (
    <small data-status={probe.available ? 'active' : 'error'}>
      {probe.available
        ? `已就绪：${probe.agentName ?? profile.name}${probe.agentVersion ? ` ${probe.agentVersion}` : ''}`
        : (probe.error ?? '未检测到可执行文件')}
    </small>
  )
}

function AcpEngineConfigCard(props: {
  readonly profile: AcpEngineProfile
  readonly probe: AcpProbeResult | undefined
  readonly enabled: boolean
  readonly isProbing: boolean
  readonly isInstalling: boolean
  readonly isAuthenticating: boolean
  readonly isLoggingOut: boolean
  readonly busy: boolean
  readonly onInstall?: () => void
  readonly onAuthenticate?: (methodId: string | null, forceLogoutFirst?: boolean) => void
  readonly onCancelAuth?: () => void
  readonly onLogout?: () => void
  readonly onProbe: () => void
  readonly onEdit: () => void
  readonly onToggleDomain: (domain: AcpToolDomain) => void
}) {
  const {
    profile,
    probe,
    enabled,
    isProbing,
    isInstalling,
    isAuthenticating,
    isLoggingOut,
    busy,
    onInstall,
    onAuthenticate,
    onCancelAuth,
    onLogout,
    onProbe,
    onEdit,
    onToggleDomain,
  } = props
  const showInstall =
    onInstall !== undefined && (isInstalling || canAutoInstallAcpProfile(profile, probe))
  const showLogin =
    !showInstall &&
    onAuthenticate !== undefined &&
    onCancelAuth !== undefined &&
    (isAuthenticating || canAcpProfileLogin(profile, probe))
  const showAccount =
    !showInstall &&
    !showLogin &&
    onAuthenticate !== undefined &&
    onCancelAuth !== undefined &&
    onLogout !== undefined &&
    (isLoggingOut || canAcpProfileLogout(probe))
  const authBusy = isAuthenticating || isLoggingOut
  return (
    <div className="acp-plugin-engine">
      <div className="acp-plugin-engine__head">
        <div className="acp-plugin-engine__meta">
          <strong>
            {profile.name}
            {profile.builtin === 'antigravity' ? '（内置）' : ''}
            {profile.disabled ? '（已停用）' : ''}
          </strong>
          <small>
            命令：{profile.command} {profile.args.join(' ')}
          </small>
          {renderEngineStatus(profile, probe, {
            isInstalling,
            isAuthenticating,
            isLoggingOut,
          })}
        </div>
        <div className="acp-plugin-engine__actions">
          {showInstall && (
            <Button
              type="primary"
              size="small"
              disabled={!enabled || isInstalling || isProbing || authBusy}
              icon={
                isInstalling ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />
              }
              onClick={onInstall}
            >
              {isInstalling ? '安装中…' : '自动安装'}
            </Button>
          )}
          {showLogin && (
            <AcpAuthActions
              profile={profile}
              probe={probe}
              mode="login"
              disabled={!enabled || isProbing || isInstalling}
              isAuthenticating={isAuthenticating}
              onAuthenticate={onAuthenticate}
              onCancelAuth={onCancelAuth}
            />
          )}
          {showAccount && (
            <AcpAuthActions
              profile={profile}
              probe={probe}
              mode="account"
              disabled={!enabled || isProbing || isInstalling}
              isAuthenticating={isAuthenticating}
              isLoggingOut={isLoggingOut}
              onAuthenticate={onAuthenticate}
              onCancelAuth={onCancelAuth}
              onLogout={onLogout}
            />
          )}
          <Button
            size="small"
            disabled={!enabled || isProbing || isInstalling || authBusy}
            icon={<RefreshCw size={13} className={isProbing ? 'spin' : undefined} />}
            onClick={onProbe}
          >
            探测
          </Button>
          <Button size="small" icon={<Settings2 size={13} />} onClick={onEdit}>
            配置
          </Button>
        </div>
      </div>

      <div
        className="acp-plugin-domains"
        role="group"
        aria-label={`${profile.name} 开放的 MyDSH 外围能力`}
      >
        <span className="acp-plugin-domains__label">
          向该引擎开放的 MyDSH 外围能力（新建会话生效）
        </span>
        <div className="acp-plugin-domains__grid">
          {ACP_TOOL_DOMAINS.map(item => {
            const checked = profile.defaultDomains.includes(item.id)
            return (
              <div key={item.id} className="acp-plugin-domain-item">
                <Checkbox
                  checked={checked}
                  disabled={!enabled || busy}
                  onChange={() => onToggleDomain(item.id)}
                >
                  <span className="acp-plugin-domain-item__copy">
                    <strong>{item.label}</strong>
                    <small>{item.description}</small>
                  </span>
                </Checkbox>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** 插件管理面板中的内置 ACP 详情与引擎/外围能力管理视图。 */
export function AcpPluginSettings() {
  const acp = useOptionalAcp()

  if (!acp) {
    return <p className="plugin-manager__hint">ACP 运行时上下文尚未挂载。</p>
  }

  const toggleProfileDomain = (profile: AcpEngineProfile, domain: AcpToolDomain): void => {
    const nextDomains = profile.defaultDomains.includes(domain)
      ? profile.defaultDomains.filter(item => item !== domain)
      : [...profile.defaultDomains, domain]
    void acp.saveProfile({
      id: profile.id,
      revision: profile.revision,
      name: profile.name,
      command: profile.command,
      args: [...profile.args],
      sandbox: profile.sandbox,
      defaultDomains: nextDomains,
      disabled: profile.disabled,
    })
  }

  return (
    <div className="plugin-manager__detail">
      <div className="plugin-manager__identity">
        <span className="plugin-manager__icon plugin-manager__icon--acp">
          <Bot size={25} aria-hidden="true" />
        </span>
        <div>
          <strong>{ACP_BUILTIN_PLUGIN.title}</strong>
          <p>
            {acp.enabled
              ? `已启用 · ${String(acp.sessionOrder.length)} 个活动会话`
              : '已停用 · 新对话的「ACP 智能体」入口已隐藏'}
          </p>
        </div>
        <SettingsSwitch
          checked={acp.enabled}
          aria-label={`启用 ${ACP_BUILTIN_PLUGIN.title}`}
          disabled={acp.togglingEnabled}
          onChange={next => {
            void acp.setEnabled(next)
          }}
        />
      </div>

      {acp.error && (
        <p className="settings-inline-error" role="alert">
          {acp.error}
        </p>
      )}

      <div className="plugin-manager__actions">
        <Button
          icon={<Plus size={14} aria-hidden="true" />}
          onClick={() => acp.openProfileModal(null)}
        >
          添加自定义引擎
        </Button>
      </div>

      <div className="acp-plugin-engines">
        {acp.profiles.map(profile => (
          <AcpEngineConfigCard
            key={profile.id}
            profile={profile}
            probe={acp.probes[profile.id]}
            enabled={acp.enabled}
            isProbing={acp.probingProfileId === profile.id}
            isInstalling={acp.installingProfileId === profile.id}
            isAuthenticating={acp.authenticatingProfileId === profile.id}
            isLoggingOut={acp.loggingOutProfileId === profile.id}
            busy={acp.busy}
            {...(acp.installBuiltinCli
              ? {
                  onInstall: () => {
                    void acp.installBuiltinCli?.(profile.id)
                  },
                }
              : {})}
            {...(acp.authenticateProfile
              ? {
                  onAuthenticate: (methodId, forceLogoutFirst) => {
                    void acp.authenticateProfile?.(profile.id, {
                      methodId,
                      ...(forceLogoutFirst ? { forceLogoutFirst: true } : {}),
                    })
                  },
                }
              : {})}
            {...(acp.cancelAuthentication
              ? {
                  onCancelAuth: () => {
                    acp.cancelAuthentication?.(profile.id)
                  },
                }
              : {})}
            {...(acp.logoutProfile
              ? {
                  onLogout: () => {
                    void acp.logoutProfile?.(profile.id)
                  },
                }
              : {})}
            onProbe={() => {
              void acp.probeProfile(profile.id)
            }}
            onEdit={() => acp.openProfileModal(profile)}
            onToggleDomain={domain => toggleProfileDomain(profile, domain)}
          />
        ))}
      </div>
    </div>
  )
}
