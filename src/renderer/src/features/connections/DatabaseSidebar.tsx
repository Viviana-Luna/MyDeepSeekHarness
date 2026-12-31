/**
 * 数据库左侧导航栏容器：运行在 renderer，在顶行集成搜索框与新增连接/分组/刷新操作按钮，
 * 持有分组新建与重命名弹窗状态，连接本身的编辑与查询仍委托给数据库工作区。
 */
import { Alert, Button, Input, Modal } from 'antd'
import { FolderPlus, Plus, RefreshCw, Search } from 'lucide-react'
import { useState, type ComponentProps } from 'react'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { DatabaseNavigator } from './DatabaseNavigator.tsx'
import { databaseGroupKey } from './DatabaseTreeGroups.tsx'
import type { DatabaseGroup, useDatabaseGroups } from './useDatabaseGroups.ts'

type DatabaseSidebarProps = Omit<ComponentProps<typeof DatabaseNavigator>, 'grouping'> & {
  groups: ReturnType<typeof useDatabaseGroups>
  busy: boolean
  loaded: boolean
  supported: boolean
  onSearch(value: string): void
  onAdd(): void
  onRefresh(): void
}

function SidebarToolbar({
  search,
  busy,
  supported,
  onSearch,
  onAddConnection,
  onAddGroup,
  onRefresh,
}: {
  search: string
  busy: boolean
  supported: boolean
  onSearch(value: string): void
  onAddConnection(): void
  onAddGroup(): void
  onRefresh(): void
}) {
  return (
    <header className="database-navigation-toolbar" role="toolbar" aria-label="数据库操作">
      <div className="database-tree-search" role="search">
        <Input
          aria-label="搜索数据库对象"
          placeholder="搜索对象…"
          prefix={<Search size={14} />}
          allowClear
          value={search}
          onChange={event => onSearch(event.target.value)}
        />
      </div>
      <div className="database-navigation-toolbar__actions">
        <Button
          type="text"
          aria-label="新增数据库连接"
          title="新增连接"
          icon={<Plus size={15} />}
          disabled={busy || !supported}
          onClick={onAddConnection}
        />
        <Button
          type="text"
          aria-label="新增数据库分组"
          title="新增分组"
          icon={<FolderPlus size={15} />}
          disabled={busy || !supported}
          onClick={onAddGroup}
        />
        <Button
          type="text"
          aria-label="刷新数据库连接"
          title="刷新连接"
          icon={<RefreshCw size={14} />}
          disabled={busy}
          onClick={onRefresh}
        />
      </div>
    </header>
  )
}

function GroupEditorModal({
  editing,
  name,
  error,
  onNameChange,
  onSave,
  onCancel,
}: {
  editing: DatabaseGroup | 'new' | null
  name: string
  error: string | null
  onNameChange(next: string): void
  onSave(): void
  onCancel(): void
}) {
  return (
    <Modal
      title={editing === 'new' ? '新增分组' : '重命名分组'}
      open={editing !== null}
      centered
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      okText="保存分组"
      cancelText="取消"
      onOk={onSave}
      onCancel={onCancel}
      destroyOnHidden
    >
      {error && <Alert type="error" title={error} showIcon />}
      <label className="database-group-name">
        分组名称
        <Input
          aria-label="数据库分组名称"
          autoFocus
          maxLength={60}
          value={name}
          onChange={event => onNameChange(event.target.value)}
          onPressEnter={onSave}
        />
      </label>
    </Modal>
  )
}

/** 渲染数据库侧栏顶部工具条、对象树与本地分组管理弹窗。 */
export function DatabaseSidebar({
  groups,
  busy,
  loaded,
  supported,
  onAdd,
  onRefresh,
  onSearch,
  ...navigation
}: DatabaseSidebarProps) {
  const [editingGroup, setEditingGroup] = useState<DatabaseGroup | 'new' | null>(null)
  const [groupName, setGroupName] = useState('')
  const [toastError, setToastError] = useState<string | null>(null)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [modal, modalContext] = Modal.useModal()

  const openGroupDialog = (target: DatabaseGroup | 'new') => {
    setGroupName(target === 'new' ? '' : target.name)
    setDialogError(null)
    setEditingGroup(target)
  }

  const expandGroupKey = (groupId: string) => {
    navigation.onExpand([...new Set([...navigation.expanded, databaseGroupKey(groupId)])])
  }

  const submitGroupDialog = () => {
    try {
      const savedId = groups.saveGroup(
        groupName,
        editingGroup === 'new' ? null : (editingGroup?.id ?? null),
      )
      expandGroupKey(savedId)
      setEditingGroup(null)
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const handleMoveConnection = (connectionId: string, groupId: string | null) => {
    try {
      groups.moveConnection(connectionId, groupId)
      if (groupId) expandGroupKey(groupId)
    } catch (cause) {
      setToastError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const confirmRemoveGroup = (group: DatabaseGroup) => {
    const dialog = modal.confirm({
      title: `删除分组“${group.name}”？`,
      content: '组内连接将移回未分组列表，连接配置和数据库中的数据会保留。',
      okText: '删除分组',
      cancelText: '取消',
      onOk: () => {
        try {
          groups.removeGroup(group.id)
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          dialog.update({ content: <Alert type="error" title={message} /> })
          return Promise.reject(cause)
        }
      },
    })
  }

  return (
    <div className="connections-list database-navigation-list">
      {modalContext}
      <SidebarToolbar
        search={navigation.search}
        busy={busy}
        supported={supported}
        onSearch={onSearch}
        onAddConnection={onAdd}
        onAddGroup={() => openGroupDialog('new')}
        onRefresh={onRefresh}
      />
      {toastError && (
        <AppAlert
          tone="error"
          title="分组操作未完成"
          floating
          dismissAfterMs={6_000}
          onClose={() => setToastError(null)}
        >
          {toastError}
        </AppAlert>
      )}
      <DatabaseNavigator
        {...navigation}
        grouping={{
          groups: groups.groups,
          assignments: groups.assignments,
          onMove: handleMoveConnection,
          onRename: openGroupDialog,
          onRemove: confirmRemoveGroup,
        }}
      />
      {loaded && navigation.connections.length === 0 && (
        <p className="connections-empty-list">点击右上角「+」添加数据库连接。</p>
      )}
      <GroupEditorModal
        editing={editingGroup}
        name={groupName}
        error={dialogError}
        onNameChange={setGroupName}
        onSave={submitGroupDialog}
        onCancel={() => setEditingGroup(null)}
      />
    </div>
  )
}
