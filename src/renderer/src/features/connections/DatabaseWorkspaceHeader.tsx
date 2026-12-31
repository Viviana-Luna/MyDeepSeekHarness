/**
 * 数据库活动连接头部与查询编辑区子组件：运行在 renderer，渲染连接标题条、对象面包屑、
 * 视图模式切换栏与 SQL 草稿输入区。纯受控展示组件，不持有数据库连接或请求状态。
 */
import { Button, Dropdown, Input, type MenuProps } from 'antd'
import {
  ChevronLeft,
  ChevronRight,
  LockKeyhole,
  MoreHorizontal,
  Play,
  RefreshCw,
  Unplug,
} from 'lucide-react'
import type { DatabaseProfile } from '../../../../../packages/connections/database/types.d.ts'
import { formatConnectionSummary, formatConnectionTooltip } from './database-engine-meta.ts'
import { connectionStateLabel, type DatabaseConnectionState } from './database-workspace-helpers.ts'
import type { DatabaseViewMode } from './database-view-state.ts'
import { DatabaseEngineIcon } from './DatabaseEngineIcon.tsx'

const VIEW_TABS: readonly { readonly mode: DatabaseViewMode; readonly label: string }[] = [
  { mode: 'tables', label: '表列表' },
  { mode: 'preview', label: '表数据' },
  { mode: 'columns', label: '字段结构' },
  { mode: 'sql', label: 'SQL 查询' },
]

function buildHeaderMenuItems(input: {
  state: DatabaseConnectionState
  busy: boolean
  usable: boolean
  onDisconnect(): void
  onEdit(): void
  onEditAccess(): void
  onTest(): void
  onRemove(): void
}): NonNullable<MenuProps['items']> {
  const items: NonNullable<MenuProps['items']> = []
  if (input.state === 'connected') {
    items.push(
      {
        key: 'disconnect',
        label: '断开连接',
        disabled: input.busy,
        onClick: input.onDisconnect,
      },
      { type: 'divider' },
    )
  }
  items.push(
    { key: 'edit', label: '编辑连接', disabled: input.busy, onClick: input.onEdit },
    {
      key: 'agentAccess',
      label: 'Agent 权限配置',
      disabled: input.busy,
      onClick: input.onEditAccess,
    },
    { key: 'test', label: '测试连接', disabled: !input.usable, onClick: input.onTest },
    { type: 'divider' },
    {
      key: 'remove',
      label: '删除连接',
      danger: true,
      disabled: input.busy,
      onClick: input.onRemove,
    },
  )
  return items
}

/** 渲染数据库连接顶栏：返回首页按钮、引擎图标、在线状态徽章与连接操作入口。 */
export function DatabaseConnectionHeader({
  profile,
  state,
  structureLoaded,
  busy,
  usable,
  isMutating,
  onBackHome,
  onBrowse,
  onDisconnect,
  onEdit,
  onEditAccess,
  onTest,
  onRemove,
}: {
  profile: DatabaseProfile
  state: DatabaseConnectionState
  structureLoaded: boolean
  busy: boolean
  usable: boolean
  isMutating: boolean
  onBackHome(): void
  onBrowse(): void
  onDisconnect(): void
  onEdit(): void
  onEditAccess(): void
  onTest(): void
  onRemove(): void
}) {
  const menuItems = buildHeaderMenuItems({
    state,
    busy,
    usable,
    onDisconnect,
    onEdit,
    onEditAccess,
    onTest,
    onRemove,
  })

  return (
    <header className="connections-heading database-heading">
      <div className="database-heading-title">
        <Button
          type="text"
          aria-label="返回数据库首页"
          title="返回数据库首页"
          icon={<ChevronLeft size={17} />}
          disabled={isMutating}
          onClick={onBackHome}
        />
        <span className="database-heading-icon" data-engine={profile.engine}>
          <DatabaseEngineIcon engine={profile.engine} size={20} />
        </span>
        <div>
          <div className="database-heading__title-row">
            <h2 title={profile.name}>{profile.name}</h2>
            <span
              className={`database-state-pill database-state-pill--${state}`}
              data-connection-state={state}
            >
              <i aria-hidden="true" />
              {connectionStateLabel(state)}
            </span>
          </div>
          <p title={formatConnectionTooltip(profile)}>{formatConnectionSummary(profile)}</p>
        </div>
      </div>
      <div className="connections-actions">
        <Button
          size="small"
          type={structureLoaded ? 'default' : 'primary'}
          disabled={!usable}
          icon={<RefreshCw size={13} />}
          onClick={onBrowse}
        >
          {structureLoaded ? '刷新结构' : '连接数据库'}
        </Button>
        {state === 'connected' && (
          <Button
            size="small"
            disabled={busy}
            aria-label="断开当前数据库连接"
            title="断开连接"
            icon={<Unplug size={13} />}
            onClick={onDisconnect}
          >
            断开
          </Button>
        )}
        <Dropdown trigger={['click']} menu={{ items: menuItems }}>
          <Button
            size="small"
            type="text"
            aria-label="数据库连接操作"
            title="连接操作"
            icon={<MoreHorizontal size={18} />}
          />
        </Dropdown>
      </div>
    </header>
  )
}

/** 渲染当前数据库对象路径面包屑及工作区只读保护说明胶囊。 */
export function DatabaseObjectSubbar({
  profile,
  structureLoaded,
  activeCatalog,
  schema,
  table,
  columnsCount,
  showingTable,
  busy,
  onShowTables,
  onSelectCatalog,
  onSelectSchema,
}: {
  profile: DatabaseProfile
  structureLoaded: boolean
  activeCatalog: string | null
  schema: string | null
  table: string | null
  columnsCount: number
  showingTable: boolean
  busy: boolean
  onShowTables(): void
  onSelectCatalog(catalog: string): void
  onSelectSchema(schema: string): void
}) {
  return (
    <div className="database-subbar">
      <nav className="database-object-path" aria-label="当前数据库对象">
        <button type="button" disabled={busy} onClick={onShowTables}>
          {profile.name}
        </button>
        {structureLoaded && activeCatalog && (
          <>
            <ChevronRight size={12} aria-hidden="true" />
            <button
              type="button"
              disabled={busy || profile.disabled}
              onClick={() => onSelectCatalog(activeCatalog)}
            >
              {activeCatalog}
            </button>
          </>
        )}
        {structureLoaded && schema && (
          <>
            <ChevronRight size={12} aria-hidden="true" />
            <button
              type="button"
              disabled={busy || profile.disabled}
              onClick={() => onSelectSchema(schema)}
            >
              {schema}
            </button>
          </>
        )}
        {showingTable && table && (
          <>
            <ChevronRight size={12} aria-hidden="true" />
            <strong title={table}>{table}</strong>
            <span className="database-object-path__count">{columnsCount} 字段</span>
          </>
        )}
      </nav>
      <div
        className="database-readonly-pill"
        role="note"
        aria-label="数据库只读说明"
        title="工作区手动浏览仅只读（单条 SELECT）· 模型可按「Agent 权限」读写或 DDL（写入/DDL 需你确认）"
      >
        <LockKeyhole size={12} aria-hidden="true" />
        <span>只读浏览（单条 SELECT）· 模型变更需确认</span>
      </div>
    </div>
  )
}

/** 渲染表列表、表数据、字段结构与 SQL 查询四态切换标签及刷新表按钮。 */
export function DatabaseViewToolbar({
  mode,
  hasTable,
  showingTable,
  usable,
  onSelectMode,
  onRefreshTable,
}: {
  mode: DatabaseViewMode
  hasTable: boolean
  showingTable: boolean
  usable: boolean
  onSelectMode(next: DatabaseViewMode): void
  onRefreshTable(): void
}) {
  return (
    <div className="database-toolbar-row">
      <nav className="database-view-tabs" aria-label="数据库视图">
        {VIEW_TABS.map(tab => {
          const requiresTable = tab.mode === 'preview' || tab.mode === 'columns'
          return (
            <button
              type="button"
              key={tab.mode}
              disabled={requiresTable && !hasTable}
              aria-pressed={mode === tab.mode}
              onClick={() => onSelectMode(tab.mode)}
            >
              {tab.label}
            </button>
          )
        })}
      </nav>
      <div className="database-toolbar-row__actions">
        {showingTable && hasTable && (
          <Button
            type="text"
            size="small"
            aria-label="刷新表数据"
            title="刷新表数据与字段"
            disabled={!usable}
            icon={<RefreshCw size={13} />}
            onClick={onRefreshTable}
          >
            刷新表
          </Button>
        )}
      </div>
    </div>
  )
}

/** 渲染只读 SQL 草稿编辑器、快捷键运行提示与支持的查询范围说明。 */
export function DatabaseSqlEditorPanel({
  sql,
  usable,
  onChangeSql,
  onRunQuery,
}: {
  sql: string
  usable: boolean
  onChangeSql(next: string): void
  onRunQuery(): void
}) {
  return (
    <div className="database-sql">
      <div className="database-sql__header">
        <label htmlFor="database-sql-input">SQL 草稿</label>
        <span className="database-sql__shortcut">⌘↵ / Ctrl+Enter 运行</span>
      </div>
      <Input.TextArea
        id="database-sql-input"
        aria-label="SQL 查询内容"
        value={sql}
        spellCheck={false}
        autoSize={false}
        rows={5}
        placeholder="SELECT * FROM table_name LIMIT 100;"
        onChange={event => onChangeSql(event.target.value)}
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            onRunQuery()
          }
        }}
      />
      <div className="database-sql-actions">
        <details>
          <summary>支持的读取范围</summary>
          <p>单条 SELECT，支持单表筛选、排序及常见聚合。暂不支持 JOIN、子查询、CTE 或 UNION。</p>
        </details>
        <Button
          type="primary"
          size="small"
          icon={<Play size={13} />}
          disabled={!usable || !sql.trim()}
          onClick={onRunQuery}
        >
          运行查询
        </Button>
      </div>
    </div>
  )
}
