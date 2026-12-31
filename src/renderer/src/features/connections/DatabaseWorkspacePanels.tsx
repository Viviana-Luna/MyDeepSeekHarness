/**
 * 数据库活动连接结果视图与主面板装配：运行在 renderer，渲染表清单、字段结构表、
 * 数据预览/SQL 查询结果网格、底栏分页器，并与头部组件组合为完整活动连接视图。
 */
import { Button } from 'antd'
import { ChevronLeft, ChevronRight, Database, Eye, Square, Table2 } from 'lucide-react'
import type {
  DatabaseColumn,
  DatabaseProfile,
  DatabaseResult,
  DatabaseTable,
} from '../../../../../packages/connections/database/types.d.ts'
import {
  emptyTableMessage,
  tableKindLabel,
  type DatabaseConnectionState,
} from './database-workspace-helpers.ts'
import {
  DATABASE_PREVIEW_PAGE_SIZE,
  formatDatabaseConnectionNote,
  formatDatabaseResultSummary,
  resolveEmptyResultMessage,
  resolveOperationBannerText,
  type DatabaseOperationState,
  type DatabaseViewMode,
  type DatabaseViewState,
} from './database-view-state.ts'
import {
  DatabaseConnectionHeader,
  DatabaseObjectSubbar,
  DatabaseSqlEditorPanel,
  DatabaseViewToolbar,
} from './DatabaseWorkspaceHeader.tsx'

function DatabaseTablesPanel({
  profile,
  view,
  tables,
  activeCatalog,
  structureLoaded,
  hasOperation,
  usable,
  isMutating,
  onSelectTable,
  onRetry,
}: {
  profile: DatabaseProfile
  view: DatabaseViewState
  tables: readonly DatabaseTable[] | undefined
  activeCatalog: string | null
  structureLoaded: boolean
  hasOperation: boolean
  usable: boolean
  isMutating: boolean
  onSelectTable(tableName: string): void
  onRetry(): void
}) {
  const catalogError = activeCatalog ? view.failedCatalogs[activeCatalog] : undefined
  const emptyText = catalogError
    ? `无法访问数据库「${activeCatalog}」：${catalogError}`
    : emptyTableMessage({
        busy: hasOperation,
        structureLoaded,
        hasTablesEntry: Boolean(tables),
        hasSchema: Boolean(view.schema),
      })

  return (
    <div className="database-results database-object-list" tabIndex={0} aria-label="数据库表列表">
      {tables?.length ? (
        <table>
          <thead>
            <tr>
              <th>对象名称</th>
              <th>类型</th>
            </tr>
          </thead>
          <tbody>
            {tables.map(item => (
              <tr
                key={item.name}
                className={view.table === item.name ? 'is-selected' : undefined}
                onClick={event => {
                  const clickedButton =
                    event.target instanceof Element && Boolean(event.target.closest('button'))
                  if (event.defaultPrevented || profile.disabled || isMutating || clickedButton) {
                    return
                  }
                  onSelectTable(item.name)
                }}
              >
                <td>
                  <button
                    type="button"
                    disabled={profile.disabled || isMutating}
                    onClick={() => onSelectTable(item.name)}
                  >
                    {item.kind === 'table' ? (
                      <Table2 size={15} className="database-tree-table-icon" />
                    ) : (
                      <Eye size={15} className="database-tree-view-icon" />
                    )}
                    <span className="database-object-list__name">{item.name}</span>
                    <ChevronRight size={13} className="database-object-list__arrow" />
                  </button>
                </td>
                <td>
                  <span className={`database-kind-badge database-kind-badge--${item.kind}`}>
                    {tableKindLabel(item.kind)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="database-empty-result">
          <span className="database-empty-result__icon" aria-hidden="true">
            <Database size={24} />
          </span>
          <p>{emptyText}</p>
          {!hasOperation && (
            <Button size="small" type="primary" disabled={!usable} onClick={onRetry}>
              {structureLoaded ? '重新读取' : '连接并加载结构'}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function DatabaseColumnsPanel({ columns }: { columns: readonly DatabaseColumn[] }) {
  return (
    <div className="database-results database-columns-list" tabIndex={0} aria-label="字段结构表">
      {columns.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>字段</th>
              <th>类型</th>
              <th>允许 NULL</th>
              <th>索引</th>
            </tr>
          </thead>
          <tbody>
            {columns.map(column => (
              <tr key={column.name}>
                <td>
                  <code className="database-col-name">{column.name}</code>
                </td>
                <td>
                  <code className="database-type-badge">{column.type}</code>
                </td>
                <td>
                  <span
                    className={
                      column.nullable ? 'database-null-badge is-nullable' : 'database-null-badge'
                    }
                  >
                    {column.nullable ? '是' : '否'}
                  </span>
                </td>
                <td>
                  {column.key ? (
                    <span className="database-key-badge">{column.key}</span>
                  ) : (
                    <span className="database-col-empty">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="database-empty-result">
          <span className="database-empty-result__icon" aria-hidden="true">
            <Table2 size={22} />
          </span>
          <p>选择数据表查看字段结构。</p>
        </div>
      )}
    </div>
  )
}

function DatabaseResultGrid({
  result,
  emptyMessage,
  rowOffset,
}: {
  result: DatabaseResult | null
  emptyMessage: string
  rowOffset: number
}) {
  return (
    <div className="database-results" tabIndex={0} aria-label="数据库查询结果">
      {result ? (
        <>
          <table>
            <thead>
              <tr>
                <th className="database-row-number" aria-label="行号">
                  #
                </th>
                {result.columns.map((column, index) => (
                  <th key={index} title={column.type}>
                    {column.name}
                    <small>{column.type}</small>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  <td className="database-row-number">{rowOffset + rowIndex + 1}</td>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex}>
                      {cell === null ? (
                        <em className="database-null">NULL</em>
                      ) : (
                        <span title={cell}>{cell}</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {result.rows.length === 0 && (
            <p className="database-empty-result">查询完成，没有返回记录。</p>
          )}
        </>
      ) : (
        <div className="database-empty-result">
          <Table2 size={24} />
          <p>{emptyMessage}</p>
        </div>
      )}
    </div>
  )
}

function DatabaseResultFooter({
  profile,
  view,
  tablesCount,
  result,
  usable,
  onChangePage,
}: {
  profile: DatabaseProfile
  view: DatabaseViewState
  tablesCount: number
  result: DatabaseResult | null
  usable: boolean
  onChangePage(page: number): void
}) {
  const summaryText = formatDatabaseResultSummary({
    mode: view.mode,
    tablesCount,
    columnsCount: view.columns.length,
    result,
  })
  const connectionNote = formatDatabaseConnectionNote(profile, view.mode)
  const canNextPage =
    usable && Boolean(result?.truncated) && (result?.rowCount ?? 0) >= DATABASE_PREVIEW_PAGE_SIZE

  return (
    <footer className="database-result-footer">
      <span className="database-result-footer__summary">{summaryText}</span>
      <div className="database-result-footer__right">
        {view.mode === 'preview' && result && (
          <div className="connections-actions database-pagination">
            <span>{DATABASE_PREVIEW_PAGE_SIZE} 行 / 页</span>
            <Button
              size="small"
              aria-label="上一页数据"
              icon={<ChevronLeft size={14} />}
              disabled={!usable || view.page === 0}
              onClick={() => onChangePage(view.page - 1)}
            />
            <span>第 {view.page + 1} 页</span>
            <Button
              size="small"
              aria-label="下一页数据"
              icon={<ChevronRight size={14} />}
              disabled={!canNextPage}
              onClick={() => onChangePage(view.page + 1)}
            />
          </div>
        )}
        <span className="database-connection-note">{connectionNote}</span>
      </div>
    </footer>
  )
}

/** 活动数据库连接工作区面板的参数契约。 */
export interface DatabaseActiveConnectionPaneProps {
  profile: DatabaseProfile
  state: DatabaseConnectionState
  view: DatabaseViewState
  tables: readonly DatabaseTable[] | undefined
  activeCatalog: string | null
  structureLoaded: boolean
  operation: DatabaseOperationState | null
  busy: boolean
  usable: boolean
  cancelling: boolean
  isMutating: boolean
  onBackHome(): void
  onBrowse(): void
  onDisconnect(): void
  onEdit(): void
  onEditAccess(): void
  onTest(): void
  onRemove(): void
  onSelectMode(mode: DatabaseViewMode): void
  onSelectCatalog(catalog: string): void
  onSelectSchema(schema: string): void
  onSelectTable(tableName: string): void
  onChangeSql(sql: string): void
  onRunQuery(): void
  onChangePage(page: number): void
  onCancelOperation(): void
}

/** 渲染已选中数据库连接时的完整主区内容：顶栏、路径条、视图切换、SQL/结果区与底栏。 */
export function DatabaseActiveConnectionPane(props: DatabaseActiveConnectionPaneProps) {
  const { profile, view, tables, activeCatalog, structureLoaded, operation } = props
  const result = view.mode === 'sql' ? view.query : view.preview
  const showingTable = view.mode === 'preview' || view.mode === 'columns'
  const bannerText = resolveOperationBannerText(operation, profile)

  const handleEmptyRetry = () => {
    if (structureLoaded && view.schema) props.onSelectSchema(view.schema)
    else if (structureLoaded && activeCatalog) props.onSelectCatalog(activeCatalog)
    else props.onBrowse()
  }

  return (
    <>
      <DatabaseConnectionHeader
        profile={profile}
        state={props.state}
        structureLoaded={structureLoaded}
        busy={props.busy}
        usable={props.usable}
        isMutating={props.isMutating}
        onBackHome={props.onBackHome}
        onBrowse={props.onBrowse}
        onDisconnect={props.onDisconnect}
        onEdit={props.onEdit}
        onEditAccess={props.onEditAccess}
        onTest={props.onTest}
        onRemove={props.onRemove}
      />
      <DatabaseObjectSubbar
        profile={profile}
        structureLoaded={structureLoaded}
        activeCatalog={activeCatalog}
        schema={view.schema}
        table={view.table}
        columnsCount={view.columns.length}
        showingTable={showingTable}
        busy={props.busy}
        onShowTables={() => props.onSelectMode('tables')}
        onSelectCatalog={props.onSelectCatalog}
        onSelectSchema={props.onSelectSchema}
      />
      <DatabaseViewToolbar
        mode={view.mode}
        hasTable={Boolean(view.table)}
        showingTable={showingTable}
        usable={props.usable}
        onSelectMode={props.onSelectMode}
        onRefreshTable={() => {
          if (view.table) props.onSelectTable(view.table)
        }}
      />
      {view.mode === 'sql' && (
        <DatabaseSqlEditorPanel
          sql={view.sql}
          usable={props.usable}
          onChangeSql={props.onChangeSql}
          onRunQuery={props.onRunQuery}
        />
      )}
      <div
        className="database-operation"
        role="status"
        aria-live="polite"
        hidden={!operation && !profile.disabled}
      >
        <span>{bannerText}</span>
        {operation && (
          <Button
            size="small"
            icon={<Square size={12} />}
            loading={props.cancelling}
            onClick={props.onCancelOperation}
          >
            取消
          </Button>
        )}
      </div>
      {view.mode === 'tables' && (
        <DatabaseTablesPanel
          profile={profile}
          view={view}
          tables={tables}
          activeCatalog={activeCatalog}
          structureLoaded={structureLoaded}
          hasOperation={Boolean(operation)}
          usable={props.usable}
          isMutating={props.isMutating}
          onSelectTable={props.onSelectTable}
          onRetry={handleEmptyRetry}
        />
      )}
      {view.mode === 'columns' && <DatabaseColumnsPanel columns={view.columns} />}
      {(view.mode === 'preview' || view.mode === 'sql') && (
        <DatabaseResultGrid
          result={result}
          rowOffset={view.mode === 'preview' ? view.page * DATABASE_PREVIEW_PAGE_SIZE : 0}
          emptyMessage={resolveEmptyResultMessage(view.mode, Boolean(operation))}
        />
      )}
      <DatabaseResultFooter
        profile={profile}
        view={view}
        tablesCount={tables?.length ?? 0}
        result={result}
        usable={props.usable}
        onChangePage={props.onChangePage}
      />
    </>
  )
}
