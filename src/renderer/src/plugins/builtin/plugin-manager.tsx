/**
 * 内置「插件管理」界面插件：运行于 renderer，注册独立插件管理主浮岛与左侧插件列表导航，
 * 进入该模式时仅临时收起右侧信息栏，保留左侧列表与主区配置页双向同步。
 * 插槽贡献随所属 Cordis 插件生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Puzzle } from 'lucide-react'

import { PluginManager } from '../../features/plugins/PluginManager.tsx'
import { PluginSidebar } from '../../features/plugins/PluginSidebar.tsx'
import { useSettingsCenter } from '../../features/settings/useSettingsCenter.ts'
import type { IslandContribution, ModeContribution } from '../registry.ts'

function PluginManagerWorkspace() {
  const settings = useSettingsCenter(true)
  return <PluginManager {...settings} standalone />
}

const PLUGIN_MANAGER_ISLAND: IslandContribution = {
  id: 'plugins',
  label: '插件',
  icon: Puzzle,
  component: PluginManagerWorkspace,
  placements: ['main'],
  scope: 'window',
  ariaLabel: '插件管理',
}

const PLUGIN_MANAGER_MODE: ModeContribution = {
  id: 'plugins',
  label: '插件',
  icon: Puzzle,
  mainIslandId: 'plugins',
  left: PluginSidebar,
  collapsePanelsOnEnter: 'right',
  showComposer: false,
  order: 5,
}

/** MyDSH 内置插件管理模式与主浮岛贡献插件。 */
export const pluginManagerUi: Plugin = {
  name: 'mydsh.plugin-manager-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland(PLUGIN_MANAGER_ISLAND)
    ctx.mydshSlots.registerMode(PLUGIN_MANAGER_MODE)
  },
}
