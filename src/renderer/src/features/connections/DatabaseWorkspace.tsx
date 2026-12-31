/**
 * 数据库工作区主装配组件：运行在 renderer，协调左侧数据库导航树、首页快捷入口、
 * 活动连接浏览/查询主区及连接配置弹窗。
 * 窗口卸载时通过 `useDatabaseBrowserState` 中止在途请求并释放全部已打开的数据库连接。
 */
import { Modal } from 'antd'
import { Database } from 'lucide-react'
import { useRef } from 'react'
import type { DatabaseProfile } from '../../../../../packages/connections/database/types.d.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../plugins/sdk.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { ConnectionsSidebarContent } from './ConnectionsProvider.tsx'
import { DatabaseConnectionModal } from './DatabaseConnectionModal.tsx'
import { DatabaseHome } from './DatabaseHome.tsx'
import { DatabaseSidebar } from './DatabaseSidebar.tsx'
import { DatabaseActiveConnectionPane } from './DatabaseWorkspacePanels.tsx'
import { createInitialDatabaseView, type DatabaseViewState } from './database-view-state.ts'
import {
  databaseTableCacheKey,
  resolveConnectionState,
  tablesBySchemaForCatalog,
  type DatabaseConnectionState,
} from './database-workspace-helpers.ts'
import { useDatabaseBrowserState } from './useDatabaseBrowserState.ts'
import { useDatabaseConnectionEditor } from './useDatabaseConnectionEditor.ts'
import { useDatabaseGroups } from './useDatabaseGroups.ts'
import { useDatabaseHistory, type DatabaseHistoryEntry } from './useDatabaseHistory.ts'

function computeConnectionStates(input: {
  connections: readonly DatabaseProfile[]
  views: Record<string, DatabaseViewState>
  connectingId: string | null
  busyIds: readonly string[]
}): Record<string, DatabaseConnectionState> {
  const entries = input.connections.map(profile => [
    profile.id,
    resolveConnectionState({
      profile,
      view: input.views[profile.id],
      connectingId: input.connectingId,
      busyIds: input.busyIds,
    }),
  ])
  return Object.fromEntries(entries) as Record<string, DatabaseConnectionState>
}

function isStructureLoaded(profile: DatabaseProfile | undefined, view: DatabaseViewState): boolean {
  if (!profile) return false
  return profile.engine === 'postgresql' ? Boolean(view.catalogs) : Boolean(view.schemas)
}

function DatabaseFloatingFeedback({
  visible,
  activeError,
  notice,
  noticeTone,
  onClearError,
  onClearNotice,
}: {
  visible: boolean
  activeError: string | null
  notice: string | null
  noticeTone: 'info' | 'success'
  onClearError(): void
  onClearNotice(): void
}) {
  if (!visible) return null
  if (activeError) {
    return (
      <AppAlert
        tone="error"
        title="数据库操作未完成"
        floating
        dismissAfterMs={8_000}
        onClose={onClearError}
      >
        {activeError}
      </AppAlert>
    )
  }
  if (!notice) return null
  return (
    <AppAlert
      tone={noticeTone}
      title={notice}
      floating
      dismissAfterMs={4_500}
      onClose={onClearNotice}
    />
  )
}

function DatabaseWorkspaceMain({
  browser,
  editor,
  historyEntries,
  chosen,
  activeView,
  connectionStates,
  activeCatalog,
  structureLoaded,
  busy,
  usable,
}: {
  browser: ReturnType<typeof useDatabaseBrowserState>
  editor: ReturnType<typeof useDatabaseConnectionEditor>
  historyEntries: readonly DatabaseHistoryEntry[]
  chosen: DatabaseProfile | undefined
  activeView: DatabaseViewState
  connectionStates: Record<string, DatabaseConnectionState>
  activeCatalog: string | null
  structureLoaded: boolean
  busy: boolean
  usable: boolean
}) {
  if (!browser.state.supported) {
    return (
      <main className="connections-content database-content">
        <div className="connections-empty">
          <Database size={28} />
          <h3>数据库连接暂仅支持 macOS 与 Windows</h3>
        </div>
      </main>
    )
  }
  if (!chosen) {
    return (
      <main className="connections-content database-content">
        <DatabaseHome
          connections={browser.state.connections}
          connectionStates={connectionStates}
          history={historyEntries}
          loaded={browser.loaded}
          busy={busy}
          onAdd={() => editor.openEditor('new')}
          onOpen={browser.openObject}
          onNewQuery={browser.openQuery}
          onRestore={entry => {
            const target = browser.state.connections.find(item => item.id === entry.connectionId)
            if (target) browser.openQuery(target, entry)
          }}
          onRefresh={() => {
            void browser.refresh().catch(browser.reportError)
          }}
        />
      </main>
    )
  }

  const tables = activeView.schema
    ? activeView.tables[databaseTableCacheKey(activeView.schema, activeCatalog)]
    : undefined
  const chosenState: DatabaseConnectionState = connectionStates[chosen.id] ?? 'disconnected'

  return (
    <main className="connections-content database-content">
      <DatabaseActiveConnectionPane
        profile={chosen}
        state={chosenState}
        view={activeView}
        tables={tables}
        activeCatalog={activeCatalog}
        structureLoaded={structureLoaded}
        operation={browser.operation}
        busy={busy}
        usable={usable}
        cancelling={browser.cancelling}
        isMutating={editor.saving || browser.cancelling}
        onBackHome={() => browser.chooseConnection(null)}
        onBrowse={() => {
          void browser.browse(chosen)
        }}
        onDisconnect={() => browser.disconnectConnection(chosen)}
        onEdit={() => editor.openEditor(chosen)}
        onEditAccess={() => editor.openEditor(chosen, 'agentAccess')}
        onTest={() => browser.testConnection(chosen)}
        onRemove={() => editor.confirmRemoveConnection(chosen)}
        onSelectMode={mode => browser.updateView(chosen.id, { mode })}
        onSelectCatalog={catalog => browser.selectCatalog(chosen, catalog)}
        onSelectSchema={schema => browser.selectSchema(chosen, schema, activeCatalog ?? undefined)}
        onSelectTable={tableName => {
          if (activeView.schema) {
            browser.selectTable(chosen, activeView.schema, tableName, activeCatalog ?? undefined)
          }
        }}
        onChangeSql={sql => browser.updateView(chosen.id, { sql })}
        onRunQuery={() => browser.executeQuery(chosen, activeView, usable)}
        onChangePage={page => browser.previewPage(chosen, activeView, page)}
        onCancelOperation={() => {
          void browser.cancelOperation()
        }}
      />
    </main>
  )
}

function DatabaseWorkspaceSidebarPortal({
  groups,
  browser,
  editor,
  connectionStates,
  activeCatalog,
  activeView,
  structureLoaded,
  showingTable,
  busy,
  ensureDatabaseView,
}: {
  groups: ReturnType<typeof useDatabaseGroups>
  browser: ReturnType<typeof useDatabaseBrowserState>
  editor: ReturnType<typeof useDatabaseConnectionEditor>
  connectionStates: Record<string, DatabaseConnectionState>
  activeCatalog: string | null
  activeView: DatabaseViewState
  structureLoaded: boolean
  showingTable: boolean
  busy: boolean
  ensureDatabaseView(): void
}) {
  return (
    <ConnectionsSidebarContent group="databases">
      <DatabaseSidebar
        groups={groups}
        busy={busy}
        loaded={browser.loaded}
        supported={browser.state.supported}
        onAdd={() => {
          ensureDatabaseView()
          editor.openEditor('new')
        }}
        onRefresh={() => {
          void browser.refresh().catch(browser.reportError)
        }}
        connections={browser.state.connections}
        views={browser.views}
        connectionStates={connectionStates}
        selected={browser.selected}
        catalog={structureLoaded ? activeCatalog : null}
        schema={structureLoaded ? activeView.schema : null}
        table={showingTable ? activeView.table : null}
        expanded={browser.expanded}
        search={browser.search}
        disabled={editor.saving || browser.cancelling}
        onSearch={browser.setSearch}
        onExpand={browser.setExpanded}
        onOpen={(profile, schema, table, catalog) => {
          ensureDatabaseView()
          browser.openObject(profile, schema, table, catalog)
        }}
        connectionActions={{
          busy,
          isConnected: id => connectionStates[id] === 'connected',
          onDisconnect: browser.disconnectConnection,
          onEdit: profile => {
            ensureDatabaseView()
            editor.openEditor(profile)
          },
          onEditAccess: profile => {
            ensureDatabaseView()
            editor.openEditor(profile, 'agentAccess')
          },
          onTest: profile => {
            ensureDatabaseView()
            browser.testConnection(profile)
          },
          onRemove: editor.confirmRemoveConnection,
        }}
      />
    </ConnectionsSidebarContent>
  )
}

/** 渲染数据库对象工作区；查询草稿按连接隔离，切换目标时取消旧请求避免串写结果。 */
export function DatabaseWorkspace() {
  const workspace = useWorkspaceSnapshot()
  const workspaceStore = useWorkspaceStore()
  const history = useDatabaseHistory()
  const groups = useDatabaseGroups()
  const [modal, modalContext] = Modal.useModal()
  const savingRef = useRef(false)

  const ensureDatabaseView = () => {
    if (workspace.activeView !== 'database') workspaceStore.setView('database')
  }

  const browser = useDatabaseBrowserState({
    ensureDatabaseView,
    groupAssignments: groups.assignments,
    savingRef,
    recordHistory: history.record,
  })
  const editor = useDatabaseConnectionEditor({
    selectedProjectId: workspace.selectedProjectId,
    modal,
    call: browser.call,
    refresh: browser.refresh,
    reportError: browser.reportError,
    setError: browser.setError,
    lifetimeRef: browser.lifetimeRef,
    savingRef,
    onSavedConnection: browser.applySavedConnection,
  })

  const chosen = browser.state.connections.find(item => item.id === browser.selected)
  const activeView = browser.selected
    ? (browser.views[browser.selected] ?? createInitialDatabaseView(chosen))
    : createInitialDatabaseView()
  const busy = browser.operation !== null || editor.saving || browser.cancelling
  const usable = chosen !== undefined && !chosen.disabled && !busy
  const activeCatalog = chosen?.engine === 'postgresql' ? activeView.catalog : null
  const structureLoaded = isStructureLoaded(chosen, activeView)
  const showingTable = activeView.mode === 'preview' || activeView.mode === 'columns'
  const connectionStates = computeConnectionStates({
    connections: browser.state.connections,
    views: browser.views,
    connectingId: browser.operation?.id ?? null,
    busyIds: browser.state.busyIds,
  })
  const editingProfile = editor.editing && editor.editing !== 'new' ? editor.editing : null
  const editingView = editingProfile ? browser.views[editingProfile.id] : undefined
  const editingCatalog =
    editingProfile?.engine === 'postgresql' ? (editingView?.catalog ?? null) : null

  return (
    <section
      className="connections-workspace database-workspace"
      aria-label="数据库连接"
      data-database-workspace
    >
      {modalContext}
      <DatabaseFloatingFeedback
        visible={workspace.activeView === 'database' && editor.editing === null}
        activeError={browser.error ?? activeView.error}
        notice={activeView.notice}
        noticeTone={activeView.noticeTone}
        onClearError={() => {
          browser.setError(null)
          if (browser.selected) browser.updateView(browser.selected, { error: null })
        }}
        onClearNotice={() => {
          if (browser.selected) browser.updateView(browser.selected, { notice: null })
        }}
      />
      <DatabaseWorkspaceSidebarPortal
        groups={groups}
        browser={browser}
        editor={editor}
        connectionStates={connectionStates}
        activeCatalog={activeCatalog}
        activeView={activeView}
        structureLoaded={structureLoaded}
        showingTable={showingTable}
        busy={busy}
        ensureDatabaseView={ensureDatabaseView}
      />
      <DatabaseWorkspaceMain
        browser={browser}
        editor={editor}
        historyEntries={history.entries}
        chosen={chosen}
        activeView={activeView}
        connectionStates={connectionStates}
        activeCatalog={activeCatalog}
        structureLoaded={structureLoaded}
        busy={busy}
        usable={usable}
      />
      <DatabaseConnectionModal
        editing={editor.editing}
        saving={editor.saving}
        error={browser.error}
        form={editor.form}
        formTab={editor.formTab}
        agentAccess={editor.agentAccess}
        ssh={editor.sshProfiles}
        projects={workspace.projects}
        availableSchemas={editingView?.schemas ?? []}
        availableTables={tablesBySchemaForCatalog(
          editingView?.schemas ?? null,
          editingView?.tables ?? {},
          editingCatalog,
        )}
        onTabChange={editor.setFormTab}
        onAgentAccessChange={editor.setAgentAccess}
        onSave={editor.submitEditor}
        onCancel={editor.closeEditor}
        onReportError={browser.reportError}
      />
    </section>
  )
}
