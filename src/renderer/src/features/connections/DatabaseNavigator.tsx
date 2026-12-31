/**
 * 数据库对象导航树：运行在 renderer，展示连接、PostgreSQL 物理库、Schema 与表/视图多级树，
 * 渲染实时连接状态、悬停连接详情卡及纯本地已加载对象搜索过滤。不发起独立远端请求。
 */
import { Popover, Tree, type TreeDataNode } from 'antd'
import { AlertTriangle, Database, Eye, Layers, Table2 } from 'lucide-react'
import type { ReactNode } from 'react'
import type {
  DatabaseProfile,
  DatabaseTable,
} from '../../../../../packages/connections/database/types.d.ts'
import { engineMeta } from './database-engine-meta.ts'
import {
  connectionStateLabel,
  databaseTableCacheKey,
  isSystemDatabaseNamespace,
  resolveConnectionState,
  tableKindLabel,
  type DatabaseConnectionState,
} from './database-workspace-helpers.ts'
import { DatabaseEngineIcon } from './DatabaseEngineIcon.tsx'
import {
  groupDatabaseNodes,
  type DatabaseConnectionMenuActions,
  type DatabaseGrouping,
  type DatabaseGroupNode,
} from './DatabaseTreeGroups.tsx'

/** 生成连接、物理库、Schema 与表对象共用的稳定树节点键。 */
export const databaseNodeKey = (
  id: string,
  schema?: string,
  table?: string,
  catalog?: string | null,
) => {
  if (catalog) return JSON.stringify(['catalog', id, catalog, schema, table])
  return JSON.stringify([id, schema, table])
}

/** 对应实际连接或库表对象的树节点结构，分组节点不参与远端加载。 */
export interface ObjectNode extends Omit<TreeDataNode, 'children' | 'title'> {
  title: ReactNode
  profile: DatabaseProfile
  catalog?: string
  schema?: string
  table?: string
  name: string
  needsLoad: boolean
  children?: ObjectNode[]
}

/** 侧栏对象树消费的单个连接缓存快照结构。 */
export interface NavigatorConnectionView {
  schemas: string[] | null
  tables: Record<string, DatabaseTable[]>
  catalogs?: string[] | null
  catalog?: string | null
  catalogSchemas?: Record<string, string[]>
  connectionError?: string | null
  failedCatalogs?: Record<string, string>
}

function collectExpandableKeys(nodes: readonly (ObjectNode | DatabaseGroupNode)[]): string[] {
  const keys: string[] = []
  for (const node of nodes) {
    if (node.children?.length) {
      keys.push(String(node.key), ...collectExpandableKeys(node.children))
    }
  }
  return keys
}

function formatTableTooltip(item: DatabaseTable): string {
  if (item.kind === 'table') return item.name
  return `${item.name}（${tableKindLabel(item.kind)}）`
}

function ConnectionStatusBadge({
  profile,
  state,
  view,
}: {
  profile: DatabaseProfile
  state: DatabaseConnectionState
  view: NavigatorConnectionView | undefined
}) {
  if (profile.disabled) return <small className="database-tree-engine">已禁用</small>
  if (state === 'connecting') {
    return (
      <span
        className="database-status-dot database-status-dot--connecting"
        role="img"
        data-connection-state="connecting"
        aria-label="连接中"
        title="正在连接数据库…"
      />
    )
  }
  if (state === 'connected') {
    const restricted = Object.entries(view?.failedCatalogs ?? {})
    const restrictedTitle = restricted.map(([name, reason]) => `${name}：${reason}`).join('\n')
    return (
      <>
        <span
          className="database-status-dot database-status-dot--connected"
          role="img"
          data-connection-state="connected"
          aria-label="已连接"
          title="已连接"
        />
        {restricted.length > 0 && (
          <span
            className="database-tree-warn"
            role="img"
            aria-label="部分数据库无法访问"
            title={restrictedTitle}
          >
            <AlertTriangle size={12} aria-hidden="true" />
          </span>
        )}
      </>
    )
  }
  if (state === 'error') {
    return (
      <span
        className="database-tree-warn database-tree-warn--error"
        role="img"
        data-connection-state="error"
        aria-label="连接异常"
        title={view?.connectionError ?? '连接异常'}
      >
        <AlertTriangle size={12} aria-hidden="true" />
      </span>
    )
  }
  return null
}

function ConnectionHoverCard({
  profile,
  state,
  view,
}: {
  profile: DatabaseProfile
  state: DatabaseConnectionState
  view: NavigatorConnectionView | undefined
}) {
  const rows: [string, string][] = [
    ['名称', profile.name],
    ['类型', engineMeta(profile.engine).label],
  ]
  if (profile.engine === 'sqlite') {
    rows.push(['路径', profile.filePath || '本地数据库文件'])
  } else {
    rows.push(['主机', profile.host], ['端口', String(profile.port)], ['用户名', profile.username])
    if (profile.database) rows.push(['默认库', profile.database])
    if (profile.sshConnectionId) rows.push(['通道', 'SSH 通道'])
  }
  const restrictedCount = Object.keys(view?.failedCatalogs ?? {}).length

  return (
    <dl
      className="database-connection-card"
      onClick={event => {
        // 阻止悬停详情卡片内的点击经由 React Portal 冒泡回 Tree.onSelect 误触发连接打开。
        event.stopPropagation()
      }}
    >
      {rows.map(([label, value]) => (
        <div key={label} className="database-connection-card__row">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
      <div className="database-connection-card__row">
        <dt>状态</dt>
        <dd className="database-connection-card__status">
          <span
            className={`database-status-dot database-status-dot--${state}`}
            aria-hidden="true"
          />
          <span>
            {connectionStateLabel(state)}
            {restrictedCount > 0 ? `（${String(restrictedCount)} 个库受限）` : ''}
          </span>
        </dd>
      </div>
      {view?.connectionError && (
        <div className="database-connection-card__row database-connection-card__row--error">
          <dt>异常</dt>
          <dd>{view.connectionError}</dd>
        </div>
      )}
    </dl>
  )
}

function createTableNodes(input: {
  profile: DatabaseProfile
  schema: string
  catalog?: string
  items: readonly DatabaseTable[] | undefined
}): ObjectNode[] {
  const { profile, schema, catalog, items } = input
  if (!items?.length) return []
  return items.map(item => {
    const node: ObjectNode = {
      key: databaseNodeKey(profile.id, schema, item.name, catalog),
      name: item.name,
      profile,
      schema,
      table: item.name,
      needsLoad: false,
      isLeaf: true,
      icon:
        item.kind === 'table' ? (
          <Table2 size={14} className="database-tree-table-icon" />
        ) : (
          <Eye size={14} className="database-tree-view-icon" />
        ),
      title: (
        <span
          className="database-tree-title"
          data-database-table={item.name}
          title={formatTableTooltip(item)}
        >
          <span>{item.name}</span>
        </span>
      ),
    }
    if (catalog) node.catalog = catalog
    return node
  })
}

function createSchemaNodes(input: {
  profile: DatabaseProfile
  schemas: readonly string[] | undefined | null
  tables: Readonly<Record<string, DatabaseTable[]>>
  catalog?: string
}): ObjectNode[] {
  const { profile, schemas, tables, catalog } = input
  if (!schemas?.length) return []
  const isDirectDatabaseLevel = catalog === undefined

  return schemas.map(schemaName => {
    const cachedTables = tables[databaseTableCacheKey(schemaName, catalog)]
    const isSystem = isSystemDatabaseNamespace(schemaName)
    const isLoaded = cachedTables !== undefined
    const icon = isDirectDatabaseLevel ? (
      <Database
        size={14}
        className={isLoaded ? 'database-tree-db-icon is-active' : 'database-tree-db-icon'}
      />
    ) : (
      <Layers
        size={13}
        className={isSystem ? 'database-tree-schema-icon is-system' : 'database-tree-schema-icon'}
      />
    )

    const node: ObjectNode = {
      key: databaseNodeKey(profile.id, schemaName, undefined, catalog),
      name: schemaName,
      profile,
      schema: schemaName,
      needsLoad: !isLoaded,
      isLeaf: cachedTables?.length === 0,
      icon,
      title: (
        <span className="database-tree-title" data-database-schema={schemaName} title={schemaName}>
          <span className={isSystem ? 'database-tree-muted' : undefined}>{schemaName}</span>
          {isDirectDatabaseLevel && isLoaded && (
            <span
              className="database-status-dot database-status-dot--connected"
              role="img"
              data-schema-state="connected"
              aria-label="已连接"
              title="已加载此库"
            />
          )}
          {cachedTables && <small>{cachedTables.length}</small>}
        </span>
      ),
      children: createTableNodes({
        profile,
        schema: schemaName,
        ...(catalog ? { catalog } : {}),
        items: cachedTables,
      }),
    }
    if (catalog) node.catalog = catalog
    return node
  })
}

function createCatalogNodes(
  profile: DatabaseProfile,
  view: NavigatorConnectionView | undefined,
): ObjectNode[] {
  if (!view?.catalogs?.length) return []
  return view.catalogs.map(catalog => {
    const fallbackSchemas = view.catalog === catalog && view.schemas ? view.schemas : undefined
    const catalogSchemas = view.catalogSchemas?.[catalog] ?? fallbackSchemas
    const isLoaded = Array.isArray(catalogSchemas)
    const failureReason = view.failedCatalogs?.[catalog]

    return {
      key: databaseNodeKey(profile.id, undefined, undefined, catalog),
      name: catalog,
      profile,
      catalog,
      needsLoad: !isLoaded,
      isLeaf: catalogSchemas?.length === 0,
      icon: (
        <Database
          size={14}
          className={isLoaded ? 'database-tree-db-icon is-active' : 'database-tree-db-icon'}
        />
      ),
      title: (
        <span
          className="database-tree-title"
          data-database-catalog={catalog}
          title={failureReason ? `${catalog}（${failureReason}）` : catalog}
        >
          <span>{catalog}</span>
          {isLoaded && (
            <span
              className="database-status-dot database-status-dot--connected"
              role="img"
              data-catalog-state="connected"
              aria-label="已连接"
              title="已加载此库"
            />
          )}
          {!isLoaded && failureReason && (
            <span
              className="database-tree-warn"
              role="img"
              data-catalog-state="error"
              aria-label="无法连接此库"
              title={failureReason}
            >
              <AlertTriangle size={12} aria-hidden="true" />
            </span>
          )}
          {catalogSchemas && <small>{catalogSchemas.length}</small>}
        </span>
      ),
      children: createSchemaNodes({
        profile,
        schemas: catalogSchemas,
        tables: view.tables,
        catalog,
      }),
    }
  })
}

function createConnectionNode(
  profile: DatabaseProfile,
  view: NavigatorConnectionView | undefined,
  state: DatabaseConnectionState,
): ObjectNode {
  const isPostgres = profile.engine === 'postgresql'
  const needsLoad = isPostgres ? !view?.catalogs : !view?.schemas
  const isLeaf = isPostgres ? view?.catalogs?.length === 0 : view?.schemas?.length === 0

  return {
    key: databaseNodeKey(profile.id),
    name: profile.name,
    profile,
    needsLoad,
    isLeaf,
    icon: <DatabaseEngineIcon engine={profile.engine} size={16} />,
    title: (
      <Popover
        trigger={['hover', 'focus']}
        placement="right"
        mouseEnterDelay={0.35}
        mouseLeaveDelay={0.08}
        classNames={{ root: 'database-connection-popover' }}
        content={<ConnectionHoverCard profile={profile} state={state} view={view} />}
      >
        <span className="database-tree-title" data-database-connection={profile.id}>
          <span>{profile.name}</span>
          <ConnectionStatusBadge profile={profile} state={state} view={view} />
        </span>
      </Popover>
    ),
    children: isPostgres
      ? createCatalogNodes(profile, view)
      : createSchemaNodes({
          profile,
          schemas: view?.schemas,
          tables: view?.tables ?? {},
        }),
  }
}

function filterObjectNodes(nodes: readonly ObjectNode[], needle: string): ObjectNode[] {
  const matched: ObjectNode[] = []
  for (const node of nodes) {
    if (node.name.toLocaleLowerCase().includes(needle)) {
      matched.push(node)
      continue
    }
    const children = node.children ? filterObjectNodes(node.children, needle) : []
    if (children.length > 0) matched.push({ ...node, children })
  }
  return matched
}

function filterTopLevelNodes(
  nodes: readonly (ObjectNode | DatabaseGroupNode)[],
  needle: string,
): (ObjectNode | DatabaseGroupNode)[] {
  if (!needle) return [...nodes]
  const matched: (ObjectNode | DatabaseGroupNode)[] = []
  for (const node of nodes) {
    if (node.name.toLocaleLowerCase().includes(needle)) {
      matched.push(node)
      continue
    }
    const children = node.children ? filterObjectNodes(node.children, needle) : []
    if (children.length > 0) matched.push({ ...node, children })
  }
  return matched
}

/** 渲染数据库侧栏多级对象树；搜索仅过滤本地已加载对象，不触发远端数据库查询。 */
export function DatabaseNavigator({
  connections,
  views,
  connectionStates,
  selected,
  catalog,
  schema,
  table,
  expanded,
  search,
  disabled,
  onExpand,
  onOpen,
  grouping,
  connectionActions,
}: {
  connections: DatabaseProfile[]
  views: Record<string, NavigatorConnectionView>
  connectionStates?: Readonly<Record<string, DatabaseConnectionState>>
  selected: string | null
  catalog?: string | null
  schema: string | null
  table: string | null
  expanded: string[]
  search: string
  disabled: boolean
  onExpand(keys: string[]): void
  onOpen(profile: DatabaseProfile, schema?: string, table?: string, catalog?: string): void
  grouping: DatabaseGrouping
  connectionActions: DatabaseConnectionMenuActions
}) {
  const connectionNodes = connections.map(profile => {
    const view = views[profile.id]
    const state =
      connectionStates?.[profile.id] ??
      resolveConnectionState({ profile, view, connectingId: null, busyIds: [] })
    return createConnectionNode(profile, view, state)
  })
  const groupedNodes = groupDatabaseNodes({
    nodes: connectionNodes,
    grouping,
    actions: connectionActions,
    disabled,
  })
  const needle = search.trim().toLocaleLowerCase()
  const visibleNodes = filterTopLevelNodes(groupedNodes, needle)
  const selectedProfile = selected ? connections.find(item => item.id === selected) : undefined
  const activeCatalog =
    selectedProfile?.engine === 'postgresql' ? (catalog ?? undefined) : undefined
  const selectedKeys = selected
    ? [databaseNodeKey(selected, schema ?? undefined, table ?? undefined, activeCatalog)]
    : []

  return (
    <div className="database-tree-scroll">
      <Tree<ObjectNode | DatabaseGroupNode>
        aria-label="数据库对象"
        className="database-tree"
        blockNode
        showIcon
        virtual={false}
        disabled={disabled}
        treeData={visibleNodes}
        expandedKeys={needle ? collectExpandableKeys(visibleNodes) : expanded}
        selectedKeys={selectedKeys}
        onExpand={(keys, info) => {
          onExpand(keys.map(String))
          if (info.expanded && info.node.needsLoad && 'profile' in info.node) {
            onOpen(info.node.profile, info.node.schema, undefined, info.node.catalog)
          }
        }}
        onSelect={(_, info) => {
          if ('profile' in info.node) {
            onOpen(info.node.profile, info.node.schema, info.node.table, info.node.catalog)
          }
        }}
      />
      {needle && visibleNodes.length === 0 && (
        <p className="connections-empty-list">
          没有匹配的对象。搜索范围为分组和已加载的连接、数据库、表。
        </p>
      )}
    </div>
  )
}
