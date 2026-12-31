/**
 * 内置「连接」界面插件：运行于 renderer，注册 SSH 与数据库共用的主连接浮岛、左侧连接栏
 * 及两种全局工具模式。注册副作用随前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Database, Server } from 'lucide-react'

import { ConnectionsSidebar } from '../../features/connections/ConnectionsProvider.tsx'
import { ConnectionsWorkspace } from '../../features/connections/ConnectionsWorkspace.tsx'
import type { IslandContribution, ModeContribution } from '../registry.ts'

const CONNECTIONS_ISLAND: IslandContribution = {
  id: 'connections',
  label: '连接',
  icon: Server,
  component: ConnectionsWorkspace,
  placements: ['main'],
  scope: 'window',
  preserveWhenHidden: true,
  ariaLabel: '连接工作区',
}

const CONNECTIONS_MODES: readonly ModeContribution[] = [
  {
    id: 'connections',
    label: 'SSH',
    icon: Server,
    mainIslandId: 'connections',
    left: ConnectionsSidebar,
    collapsePanelsOnEnter: 'right',
    showComposer: false,
    order: 4.5,
  },
  {
    id: 'database',
    label: '数据库',
    icon: Database,
    mainIslandId: 'connections',
    left: ConnectionsSidebar,
    collapsePanelsOnEnter: 'right',
    showComposer: false,
    order: 4.6,
  },
]

/** MyDSH 内置 SSH 与数据库连接界面贡献插件。 */
export const connectionsUi: Plugin = {
  name: 'mydsh.connections-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland(CONNECTIONS_ISLAND)
    for (const mode of CONNECTIONS_MODES) {
      ctx.mydshSlots.registerMode(mode)
    }
  },
}
