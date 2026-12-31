/**
 * 数据库对象树分组包装与连接操作菜单：运行在 renderer，将扁平连接节点按用户分组折叠，
 * 并为分组节点和连接节点挂载悬停快捷断开按钮与三点操作菜单。不访问远端数据库。
 */
import { Button, Dropdown, type MenuProps, type TreeDataNode } from 'antd'
import { Folder, MoreHorizontal, Unplug } from 'lucide-react'
import type { DatabaseProfile } from '../../../../../packages/connections/database/types.d.ts'
import type { ObjectNode } from './DatabaseNavigator.tsx'
import type { DatabaseGroup } from './useDatabaseGroups.ts'

/** 侧栏分组文件夹节点；仅用于视觉归类与展开折叠，不触发远端加载。 */
export interface DatabaseGroupNode extends Omit<TreeDataNode, 'children'> {
  name: string
  groupId: string
  needsLoad: false
  children: ObjectNode[]
}

/** 生成与连接/库表 JSON 键互不冲突的分组树节点键。 */
export const databaseGroupKey = (id: string) => `database-group:${id}`

/** 数据库导航栏分组读写与重命名/删除回调集合。 */
export interface DatabaseGrouping {
  groups: readonly DatabaseGroup[]
  assignments: Readonly<Record<string, string>>
  onMove(id: string, groupId: string | null): void
  onRename(group: DatabaseGroup): void
  onRemove(group: DatabaseGroup): void
}

/** 侧栏连接节点三点菜单与快捷按钮对应的工作区操作契约。 */
export interface DatabaseConnectionMenuActions {
  busy: boolean
  isConnected?(profileId: string): boolean
  onDisconnect?(profile: DatabaseProfile): void
  onEdit(profile: DatabaseProfile): void
  onEditAccess(profile: DatabaseProfile): void
  onTest(profile: DatabaseProfile): void
  onRemove(profile: DatabaseProfile): void
}

function createConnectionMenuItems(input: {
  profile: DatabaseProfile
  grouping: DatabaseGrouping
  actions: DatabaseConnectionMenuActions
  connected: boolean
}): NonNullable<MenuProps['items']> {
  const { profile, grouping, actions, connected } = input
  const items: NonNullable<MenuProps['items']> = []

  if (connected && actions.onDisconnect) {
    items.push(
      {
        key: 'disconnect',
        label: '断开连接',
        disabled: actions.busy,
        onClick: () => actions.onDisconnect?.(profile),
      },
      { type: 'divider' },
    )
  }

  items.push(
    {
      key: 'edit',
      label: '编辑连接',
      disabled: actions.busy,
      onClick: () => actions.onEdit(profile),
    },
    {
      key: 'agentAccess',
      label: 'Agent 权限配置',
      disabled: actions.busy,
      onClick: () => actions.onEditAccess(profile),
    },
    {
      key: 'test',
      label: '测试连接',
      disabled: actions.busy || profile.disabled,
      onClick: () => actions.onTest(profile),
    },
  )

  if (grouping.groups.length > 0) {
    items.push(
      { type: 'divider' },
      {
        type: 'group',
        key: 'move-group',
        label: '移动到分组',
        children: [
          {
            key: 'none',
            label: '未分组',
            onClick: () => grouping.onMove(profile.id, null),
          },
          ...grouping.groups.map(group => ({
            key: group.id,
            label: group.name,
            onClick: () => grouping.onMove(profile.id, group.id),
          })),
        ],
      },
    )
  }

  items.push(
    { type: 'divider' },
    {
      key: 'remove',
      label: '删除连接',
      danger: true,
      disabled: actions.busy,
      onClick: () => actions.onRemove(profile),
    },
  )

  return items
}

function NodeMenuButton({
  label,
  items,
  disabled,
}: {
  label: string
  items: NonNullable<MenuProps['items']>
  disabled: boolean
}) {
  return (
    <Dropdown
      disabled={disabled}
      trigger={['click']}
      popupRender={menu => <div onClick={event => event.stopPropagation()}>{menu}</div>}
      menu={{
        className: 'database-tree-menu-list',
        items,
        onClick: event => event.domEvent.stopPropagation(),
      }}
    >
      <Button
        type="text"
        size="small"
        className="database-tree-menu"
        aria-label={label}
        aria-haspopup="menu"
        title={label}
        icon={<MoreHorizontal size={14} />}
        disabled={disabled}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => event.stopPropagation()}
      />
    </Dropdown>
  )
}

function decorateConnectionNode(input: {
  node: ObjectNode
  grouping: DatabaseGrouping
  actions: DatabaseConnectionMenuActions
  disabled: boolean
}): ObjectNode {
  const { node, grouping, actions, disabled } = input
  const connected = actions.isConnected?.(node.profile.id) ?? false
  const menuItems = createConnectionMenuItems({
    profile: node.profile,
    grouping,
    actions,
    connected,
  })

  return {
    ...node,
    title: (
      <span className="database-tree-entry">
        {node.title}
        {connected && actions.onDisconnect && (
          <Button
            type="text"
            size="small"
            className="database-tree-quick-action"
            aria-label={`断开连接 ${node.name}`}
            title="断开连接"
            icon={<Unplug size={12} />}
            disabled={disabled || actions.busy}
            onClick={event => {
              event.stopPropagation()
              actions.onDisconnect?.(node.profile)
            }}
            onKeyDown={event => event.stopPropagation()}
          />
        )}
        <NodeMenuButton label={`连接 ${node.name} 操作`} disabled={disabled} items={menuItems} />
      </span>
    ),
  }
}

function buildGroupFolderNode(input: {
  group: DatabaseGroup
  members: ObjectNode[]
  grouping: DatabaseGrouping
  disabled: boolean
}): DatabaseGroupNode {
  const { group, members, grouping, disabled } = input
  return {
    key: databaseGroupKey(group.id),
    name: group.name,
    groupId: group.id,
    needsLoad: false,
    selectable: false,
    isLeaf: false,
    icon: <Folder size={15} />,
    title: (
      <span className="database-tree-entry">
        <span className="database-tree-title" data-database-group={group.id} title={group.name}>
          <span>{group.name}</span>
          <small>{members.length}</small>
        </span>
        <NodeMenuButton
          label={`分组 ${group.name} 操作`}
          disabled={disabled}
          items={[
            { key: 'rename', label: '重命名分组', onClick: () => grouping.onRename(group) },
            { key: 'remove', label: '删除分组', onClick: () => grouping.onRemove(group) },
          ]}
        />
      </span>
    ),
    children: members,
  }
}

/** 按分组映射整理连接节点，已分组项嵌套于分组目录中，未分组项保留在树根层级。 */
export function groupDatabaseNodes({
  nodes,
  grouping,
  actions,
  disabled,
}: {
  nodes: ObjectNode[]
  grouping: DatabaseGrouping
  actions: DatabaseConnectionMenuActions
  disabled: boolean
}): (ObjectNode | DatabaseGroupNode)[] {
  const decorated = nodes.map(node => decorateConnectionNode({ node, grouping, actions, disabled }))
  const validGroupIds = new Set(grouping.groups.map(group => group.id))
  const byGroup = new Map<string, ObjectNode[]>()
  const ungrouped: ObjectNode[] = []

  for (const node of decorated) {
    const assigned = grouping.assignments[node.profile.id]
    if (assigned && validGroupIds.has(assigned)) {
      const bucket = byGroup.get(assigned)
      if (bucket) bucket.push(node)
      else byGroup.set(assigned, [node])
    } else {
      ungrouped.push(node)
    }
  }

  const groupNodes = grouping.groups.map(group =>
    buildGroupFolderNode({
      group,
      members: byGroup.get(group.id) ?? [],
      grouping,
      disabled,
    }),
  )
  return [...groupNodes, ...ungrouped]
}
