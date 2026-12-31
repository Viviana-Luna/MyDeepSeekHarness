/**
 * SSH 最近连接主页与活跃终端标签宿主面板：运行在 renderer，展示连接进度反馈、
 * 最近使用主机网格与单终端顶栏控制。会话创建和关闭由工作区控制器统一管理。
 */
import { Button } from 'antd'
import { Clock3, LayoutGrid, Loader2, Plus, Server } from 'lucide-react'
import type {
  SshAgentAccess,
  SshProfile,
  SshTerminal as TerminalState,
} from '../../../../../packages/connections/ssh/types.d.ts'
import { formatSshAgentAccessSummary, formatSshAgentBadge } from './SshAgentAccessTab.tsx'
import { SshHostCard } from './SshHostList.tsx'
import { SshTerminal } from './SshTerminal.tsx'

/** 首页与终端面板共用的 SSH 连接进行中状态。 */
export interface SshActivityProps {
  readonly connecting: boolean
  readonly target?: SshProfile | null | undefined
  readonly testOnly?: boolean | undefined
  onCancel(): void
}

function buildConnectingHeading(target?: SshProfile | null, testOnly?: boolean): string {
  if (!target) return '正在连接主机…'
  const prefix = testOnly ? '正在测试' : '正在连接'
  return `${prefix} ${target.name}`
}

function formatEndpoint(profile: SshProfile): string {
  return `${profile.username}@${profile.host}:${String(profile.port)}`
}

function ConnectingOverlayCard({
  target,
  testOnly,
  onCancel,
}: {
  target?: SshProfile | null | undefined
  testOnly?: boolean | undefined
  onCancel(): void
}) {
  const detailText = testOnly
    ? '正在验证 SSH 握手与登录认证凭据…'
    : '正在建立 SSH 安全通道并核对主机身份…'

  return (
    <div className="ssh-connecting-stage">
      <div className="ssh-connecting-card" role="status" aria-live="polite">
        <div className="ssh-connecting-card__visual" aria-hidden="true">
          <Server size={22} />
        </div>
        <div className="ssh-connecting-card__copy">
          <strong>{buildConnectingHeading(target, testOnly)}</strong>
          {target && <code className="ssh-connecting-card__address">{formatEndpoint(target)}</code>}
          <p className="ssh-connecting-card__detail">
            <Loader2 size={14} className="ssh-spin" aria-hidden="true" />
            <span>{detailText}</span>
          </p>
        </div>
        <div className="ssh-connecting-card__actions">
          <Button onClick={onCancel}>取消连接</Button>
        </div>
      </div>
    </div>
  )
}

function ConnectingInlineBanner(props: SshActivityProps) {
  if (!props.connecting) return null
  return (
    <div className="ssh-connecting">
      <span className="ssh-connecting__status" role="status">
        <Loader2 size={15} className="ssh-spin" aria-hidden="true" />
        <strong>{buildConnectingHeading(props.target, props.testOnly)}</strong>
        {props.target && <small>{formatEndpoint(props.target)}</small>}
      </span>
      <Button size="small" onClick={props.onCancel}>
        取消连接
      </Button>
    </div>
  )
}

/** 渲染 SSH 主区「最近连接」面板及连接中占位状态。 */
export function SshRecentConnections({
  profiles,
  terminals,
  activity,
  busy,
  loaded,
  supported,
  hasHosts,
  onConnect,
  onAdd,
  onExpand,
}: {
  profiles: readonly SshProfile[]
  terminals: readonly TerminalState[]
  activity: SshActivityProps
  busy: boolean
  loaded: boolean
  supported: boolean
  hasHosts: boolean
  onConnect(profile: SshProfile): void
  onAdd(): void
  onExpand?: (() => void) | undefined
}) {
  const connectedIds = new Set(
    terminals.filter(item => item.status === 'connected').map(item => item.connectionId),
  )

  return (
    <main className="connections-content">
      {activity.connecting && (
        <ConnectingOverlayCard
          target={activity.target}
          testOnly={activity.testOnly}
          onCancel={activity.onCancel}
        />
      )}
      <section className="ssh-recent" aria-label="最近连接" hidden={activity.connecting}>
        <header className="ssh-recent__heading">
          <h2>
            <Clock3 size={18} aria-hidden="true" />
            最近连接
          </h2>
          {onExpand && <Button onClick={onExpand}>展开主机列表</Button>}
        </header>
        {!supported && <p>SSH 连接暂仅支持 macOS 与 Windows。</p>}
        {supported && !loaded && <p role="status">正在读取连接记录…</p>}
        {supported && loaded && profiles.length === 0 && (
          <div className="ssh-recent__empty">
            <p>
              {hasHosts
                ? '从左侧选择主机。连接成功后，这里会显示最近用过的主机。'
                : '添加主机后，即可打开远程终端。'}
            </p>
            {!hasHosts && (
              <Button disabled={busy} onClick={onAdd}>
                新建主机
              </Button>
            )}
          </div>
        )}
        {supported && profiles.length > 0 && (
          <div className="ssh-recent__grid">
            {profiles.map(profile => (
              <SshHostCard
                key={profile.id}
                profile={profile}
                selected={false}
                connecting={activity.connecting && activity.target?.id === profile.id}
                connected={connectedIds.has(profile.id)}
                busy={busy}
                onConnect={onConnect}
              />
            ))}
          </div>
        )}
      </section>
    </main>
  )
}

/** 渲染单个 SSH 顶部标签页对应的终端面板及其头部操作条，隐藏时保留终端实例。 */
export function SshShellPanel({
  terminal,
  address,
  agentAccess,
  activity,
  visible,
  focused,
  canNew,
  onHome,
  onNew,
  onStatus,
  onError,
}: {
  terminal: TerminalState
  address: string
  agentAccess?: SshAgentAccess | undefined
  activity: SshActivityProps
  visible: boolean
  focused: boolean
  canNew: boolean
  onHome(): void
  onNew(): void
  onStatus(value: TerminalState): void
  onError(error: unknown): void
}) {
  const agentBadge = formatSshAgentBadge(agentAccess)

  return (
    <div className="connections-content">
      {focused && <ConnectingInlineBanner {...activity} />}
      <header className="ssh-terminal-heading">
        <span title={address}>{address}</span>
        {agentBadge && (
          <span
            className="ssh-terminal-heading__agent"
            title={formatSshAgentAccessSummary(agentAccess)}
          >
            {agentBadge}
          </span>
        )}
        <span>{terminal.status === 'connected' ? '已连接' : '已断开'}</span>
        <div className="ssh-terminal-heading__actions">
          <Button
            type="text"
            aria-label="返回最近连接"
            title="返回最近连接"
            icon={<LayoutGrid size={15} />}
            onClick={onHome}
          />
          <Button
            type="text"
            aria-label="为当前主机新建终端"
            title="为当前主机新建终端"
            icon={<Plus size={16} />}
            disabled={!canNew}
            onClick={onNew}
          />
        </div>
      </header>
      <SshTerminal
        terminal={terminal}
        active={visible}
        focusOnActivate={focused}
        onStatus={onStatus}
        onError={onError}
      />
    </div>
  )
}
