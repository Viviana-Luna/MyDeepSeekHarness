/**
 * SSH 左侧主机列表与单台主机卡片：运行在 renderer，支持本地关键词搜索与主机操作菜单。
 * 纯展示与事件委派组件，不持有远程连接或认证凭据。
 */
import { Button, Dropdown, Input, type MenuProps } from 'antd'
import { Loader2, MoreHorizontal, Plus, RefreshCw, Search, Server } from 'lucide-react'
import { useState } from 'react'
import type { SshProfile, SshTerminal } from '../../../../../packages/connections/ssh/types.d.ts'
import { formatSshAgentAccessSummary, formatSshAgentBadge } from './SshAgentAccessTab.tsx'

/** 主机管理下拉菜单支持的动作标识。 */
export type SshHostAction = 'edit' | 'test' | 'import-key' | 'reset-host' | 'remove'

interface SshHostListProps {
  connections: readonly SshProfile[]
  selectedId: string | null
  connectingId?: string | null | undefined
  terminals: readonly SshTerminal[]
  supported: boolean
  loaded: boolean
  busy: boolean
  onAdd(): void
  onRefresh(): void
  onConnect(profile: SshProfile): void
  onAction(profile: SshProfile, action: SshHostAction): void
}

const VALID_ACTIONS: ReadonlySet<string> = new Set<SshHostAction>([
  'edit',
  'test',
  'import-key',
  'reset-host',
  'remove',
])

function isSshHostAction(key: string): key is SshHostAction {
  return VALID_ACTIONS.has(key)
}

function resolveHostStateLabel(options: {
  disabled: boolean
  connecting: boolean
  connected: boolean
}): string | null {
  if (options.disabled) return '已禁用'
  if (options.connecting) return '连接中…'
  if (options.connected) return '已连接'
  return null
}

function buildHostMenuItems(profile: SshProfile, busy: boolean): NonNullable<MenuProps['items']> {
  const items: NonNullable<MenuProps['items']> = [
    { key: 'edit', label: '编辑连接', disabled: busy },
    { key: 'test', label: '测试连接', disabled: busy || profile.disabled },
  ]
  if (profile.auth === 'key') {
    items.push({ key: 'import-key', label: '导入或替换私钥', disabled: busy })
  }
  if (profile.fingerprint) {
    items.push({ key: 'reset-host', label: '重新核对指纹', disabled: busy })
  }
  items.push(
    { type: 'divider' },
    { key: 'remove', label: '删除连接', danger: true, disabled: busy },
  )
  return items
}

function matchesSearchNeedle(profile: SshProfile, needle: string): boolean {
  if (!needle) return true
  const fields = [profile.name, profile.host, profile.username, profile.environment]
  return fields.some(field => field.toLocaleLowerCase().includes(needle))
}

/** 渲染单台已保存 SSH 主机卡片，可选附加管理菜单按钮。 */
export function SshHostCard({
  profile,
  connected,
  connecting = false,
  selected,
  busy,
  onConnect,
  onAction,
}: {
  profile: SshProfile
  connected: boolean
  connecting?: boolean | undefined
  selected: boolean
  busy: boolean
  onConnect(profile: SshProfile): void
  onAction?(profile: SshProfile, action: SshHostAction): void
}) {
  const stateLabel = resolveHostStateLabel({
    disabled: profile.disabled,
    connecting,
    connected,
  })
  const agentBadge = formatSshAgentBadge(profile.agentAccess)
  const agentSummary = formatSshAgentAccessSummary(profile.agentAccess)
  const endpoint = `${profile.username}@${profile.host}:${String(profile.port)}`

  return (
    <article
      className="ssh-host-card"
      data-ssh-host={profile.id}
      data-selected={selected || undefined}
      data-connecting={connecting || undefined}
    >
      <button
        type="button"
        className="ssh-host-card__open"
        aria-label={`连接 ${profile.name}`}
        aria-current={selected ? 'true' : undefined}
        title={endpoint}
        disabled={busy || profile.disabled}
        onClick={() => onConnect(profile)}
      >
        <span className="ssh-host-card__icon" aria-hidden="true">
          {connecting ? <Loader2 size={18} className="ssh-spin" /> : <Server size={19} />}
        </span>
        <span className="ssh-host-card__text">
          <strong>{profile.name}</strong>
          <small>{endpoint}</small>
        </span>
        {agentBadge && (
          <span className="ssh-host-card__agent" title={agentSummary}>
            {agentBadge}
          </span>
        )}
        {stateLabel && <span className="ssh-host-card__state">{stateLabel}</span>}
      </button>
      {onAction && (
        <Dropdown
          trigger={['click']}
          menu={{
            items: buildHostMenuItems(profile, busy),
            onClick: ({ key }) => {
              if (isSshHostAction(key)) onAction(profile, key)
            },
          }}
        >
          <Button
            type="text"
            className="ssh-host-card__menu"
            aria-label={`${profile.name} 的连接操作`}
            icon={<MoreHorizontal size={16} />}
            disabled={busy}
          />
        </Dropdown>
      )}
    </article>
  )
}

function SshHostListBody({
  props,
  filtered,
  connectedIds,
}: {
  props: SshHostListProps
  filtered: readonly SshProfile[]
  connectedIds: ReadonlySet<string>
}) {
  if (!props.supported) {
    return (
      <div className="connections-empty">
        <Server size={28} />
        <h3>SSH 连接暂仅支持 macOS 与 Windows</h3>
      </div>
    )
  }
  if (!props.loaded) {
    return (
      <p className="ssh-home__message" role="status">
        正在读取主机…
      </p>
    )
  }
  if (props.connections.length === 0) {
    return (
      <div className="connections-empty">
        <Server size={28} />
        <h3>还没有 SSH 主机</h3>
        <p>添加连接信息并核对主机指纹后，即可打开远程终端。</p>
        <Button type="primary" disabled={props.busy} onClick={props.onAdd}>
          新建主机
        </Button>
      </div>
    )
  }
  if (filtered.length === 0) {
    return <p className="ssh-home__message">没有匹配的主机，请尝试其他名称或地址。</p>
  }

  return (
    <section className="ssh-host-section" aria-label="全部主机">
      <div className="ssh-host-section__heading">
        <h2>全部主机</h2>
        <span>{filtered.length} 台</span>
      </div>
      <div className="ssh-host-grid">
        {filtered.map(profile => (
          <SshHostCard
            key={profile.id}
            profile={profile}
            selected={props.selectedId === profile.id}
            connecting={props.connectingId === profile.id}
            connected={connectedIds.has(profile.id)}
            busy={props.busy}
            onConnect={props.onConnect}
            onAction={props.onAction}
          />
        ))}
      </div>
    </section>
  )
}

/** 渲染左侧 SSH 主机搜索栏、新增/刷新按钮与全部已保存主机列表。 */
export function SshHostList(props: SshHostListProps) {
  const [searchText, setSearchText] = useState('')
  const needle = searchText.trim().toLocaleLowerCase()
  const filtered = props.connections.filter(profile => matchesSearchNeedle(profile, needle))
  const connectedIds = new Set(
    props.terminals
      .filter(terminal => terminal.status === 'connected')
      .map(terminal => terminal.connectionId),
  )

  return (
    <section className="ssh-home" aria-label="SSH 主机列表">
      <header className="ssh-home__toolbar" role="toolbar" aria-label="SSH 主机操作">
        <div className="ssh-home__search" role="search">
          <Input
            type="search"
            aria-label="搜索 SSH 主机"
            placeholder="搜索主机…"
            prefix={<Search size={14} />}
            allowClear
            value={searchText}
            onChange={event => setSearchText(event.target.value)}
          />
        </div>
        <div className="ssh-home__toolbar-actions">
          <Button
            type="text"
            aria-label="新增 SSH 连接"
            title="新增 SSH 连接"
            icon={<Plus size={15} />}
            disabled={props.busy || !props.supported}
            onClick={props.onAdd}
          />
          <Button
            type="text"
            aria-label="刷新连接列表"
            title="刷新连接列表"
            icon={<RefreshCw size={14} />}
            disabled={props.busy}
            onClick={props.onRefresh}
          />
        </div>
      </header>
      <div className="ssh-home__body">
        <SshHostListBody props={props} filtered={filtered} connectedIds={connectedIds} />
      </div>
    </section>
  )
}
