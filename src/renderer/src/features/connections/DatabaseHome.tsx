/**
 * 数据库工作区首页视图：运行在 renderer，在未选中具体连接时展示「快速开始」连接入口与
 * 当前窗口内的「历史查询」草稿恢复列表。不持有数据库连接或查询请求。
 */
import { Button, Dropdown } from 'antd'
import { Database, FilePlus2, History, Plus, RefreshCw } from 'lucide-react'
import type { DatabaseProfile } from '../../../../../packages/connections/database/types.d.ts'
import { formatConnectionSummary, formatConnectionTooltip } from './database-engine-meta.ts'
import {
  connectionStateLabel,
  formatHistoryScopeLabel,
  type DatabaseConnectionState,
} from './database-workspace-helpers.ts'
import { DatabaseEngineIcon } from './DatabaseEngineIcon.tsx'
import type { DatabaseHistoryEntry } from './useDatabaseHistory.ts'
import './database-home.css'

interface DatabaseHomeProps {
  connections: readonly DatabaseProfile[]
  connectionStates?: Readonly<Record<string, DatabaseConnectionState>>
  history: readonly DatabaseHistoryEntry[]
  loaded: boolean
  busy: boolean
  onAdd(): void
  onOpen(profile: DatabaseProfile): void
  onNewQuery(profile: DatabaseProfile): void
  onRestore(entry: DatabaseHistoryEntry): void
  onRefresh(): void
}

function resolveStatusDotVisibility(state: DatabaseConnectionState): boolean {
  return state === 'connected' || state === 'connecting' || state === 'error'
}

function ConnectionShortcutItem({
  profile,
  state,
  busy,
  onOpen,
  onNewQuery,
}: {
  profile: DatabaseProfile
  state: DatabaseConnectionState
  busy: boolean
  onOpen(profile: DatabaseProfile): void
  onNewQuery(profile: DatabaseProfile): void
}) {
  const showDot = resolveStatusDotVisibility(state)
  const label = connectionStateLabel(state)

  return (
    <li data-connection-state={state}>
      <button
        type="button"
        className="database-home__connection"
        disabled={busy || profile.disabled}
        onClick={() => onOpen(profile)}
        aria-label={`打开连接 ${profile.name}`}
        title={formatConnectionTooltip(profile)}
      >
        <span className="database-home__connection-icon" data-engine={profile.engine}>
          <DatabaseEngineIcon engine={profile.engine} size={20} />
        </span>
        <span className="database-home__connection-copy">
          <span className="database-home__connection-title">
            <strong>{profile.name}</strong>
            {showDot && (
              <span
                className={`database-status-dot database-status-dot--${state}`}
                role="img"
                data-connection-state={state}
                aria-label={label}
                title={label}
              />
            )}
          </span>
          <small>{formatConnectionSummary(profile)}</small>
        </span>
        {profile.disabled && <em>已停用</em>}
      </button>
      <Button
        type="text"
        aria-label={`在 ${profile.name} 新建查询`}
        title="新建查询"
        icon={<FilePlus2 size={16} />}
        disabled={busy || profile.disabled}
        onClick={() => onNewQuery(profile)}
      />
    </li>
  )
}

function QuickStartSection({
  connections,
  connectionStates,
  loaded,
  busy,
  onAdd,
  onOpen,
  onNewQuery,
  onRefresh,
}: DatabaseHomeProps) {
  const enabledProfiles = connections.filter(profile => !profile.disabled)
  const summaryText =
    enabledProfiles.length === connections.length
      ? `${connections.length} 个连接`
      : `${enabledProfiles.length} / ${connections.length} 可用`

  return (
    <section className="database-home__panel database-home__shortcuts" aria-label="快速开始">
      <header className="database-home__header">
        <div className="database-home__heading">
          <h2>
            <Database size={17} aria-hidden="true" />
            快速开始
          </h2>
          {loaded && <span>{summaryText}</span>}
        </div>
        <div className="database-home__toolbar" role="toolbar" aria-label="常用操作">
          <Button
            className="database-home__action"
            size="small"
            icon={<RefreshCw size={14} />}
            disabled={!loaded || busy}
            onClick={onRefresh}
          >
            刷新连接
          </Button>
          <Dropdown
            trigger={['click']}
            menu={{
              className: 'database-tree-menu-list',
              items: enabledProfiles.map(profile => ({
                key: profile.id,
                label: profile.name,
                onClick: () => onNewQuery(profile),
              })),
            }}
            disabled={busy || enabledProfiles.length === 0}
          >
            <Button
              className="database-home__action"
              size="small"
              icon={<FilePlus2 size={14} />}
              disabled={busy || enabledProfiles.length === 0}
            >
              新建查询
            </Button>
          </Dropdown>
          <Button
            className="database-home__action database-home__action--primary"
            type="primary"
            size="small"
            icon={<Plus size={15} />}
            disabled={!loaded || busy}
            onClick={onAdd}
          >
            新建连接
          </Button>
        </div>
      </header>
      {!loaded && (
        <p className="database-home__empty" role="status">
          正在读取连接…
        </p>
      )}
      {loaded && connections.length === 0 && (
        <p className="database-home__empty">还没有数据库连接，点击「新建连接」开始。</p>
      )}
      {connections.length > 0 && (
        <ul className="database-home__connections">
          {connections.map(profile => {
            const fallbackState: DatabaseConnectionState = profile.disabled
              ? 'disabled'
              : 'disconnected'
            const state = connectionStates?.[profile.id] ?? fallbackState
            return (
              <ConnectionShortcutItem
                key={profile.id}
                profile={profile}
                state={state}
                busy={busy}
                onOpen={onOpen}
                onNewQuery={onNewQuery}
              />
            )
          })}
        </ul>
      )}
    </section>
  )
}

function QueryHistoryContent({ history, connections, busy, onRestore }: DatabaseHomeProps) {
  if (history.length === 0) {
    return (
      <div className="database-home__history-empty">
        <span>
          <History size={18} aria-hidden="true" />
        </span>
        <div>
          <strong>暂无查询记录</strong>
          <p>运行 SQL 后，可以在这里找回并继续编辑。</p>
        </div>
      </div>
    )
  }

  return (
    <ul className="database-home__history-list">
      {history.map(entry => {
        const target = connections.find(item => item.id === entry.connectionId)
        const executedAtDate = new Date(entry.executedAt)
        return (
          <li key={entry.id}>
            <button
              type="button"
              disabled={busy || !target || target.disabled}
              title="恢复到查询编辑器"
              aria-label={`恢复查询 ${entry.sql}`}
              onClick={() => onRestore(entry)}
            >
              <code>{entry.sql}</code>
              <span>
                <strong>
                  {entry.connectionName}
                  {formatHistoryScopeLabel(entry)}
                </strong>
                <span>
                  {entry.rowCount} 行 · {entry.elapsedMs} ms
                </span>
                <time dateTime={executedAtDate.toISOString()}>
                  {executedAtDate.toLocaleString('zh-CN')}
                </time>
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** 渲染数据库首页，汇总可用连接快捷入口与当前窗口成功 SQL 查询历史。 */
export function DatabaseHome(props: DatabaseHomeProps) {
  return (
    <div className="database-home" data-database-home aria-busy={!props.loaded}>
      <div className="database-home__body">
        <QuickStartSection {...props} />
        <section className="database-home__panel database-home__history" aria-label="历史查询">
          <header className="database-home__header">
            <div className="database-home__heading">
              <h2>
                <History size={17} aria-hidden="true" />
                历史查询
              </h2>
            </div>
            <span>只读查询 · 仅当前窗口</span>
          </header>
          <QueryHistoryContent {...props} />
        </section>
      </div>
    </div>
  )
}
