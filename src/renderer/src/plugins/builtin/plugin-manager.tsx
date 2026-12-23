/**
 * 内置插件管理界面贡献：注册「插件」工作区主浮岛与左侧内置/已安装插件列表，
 * 进入时仅临时收起右侧信息栏而保留左侧导航，便于直接切换插件配置。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Puzzle } from 'lucide-react'
import { PluginManager } from '../../features/plugins/PluginManager.tsx'
import { PluginSidebar } from '../../features/plugins/PluginSidebar.tsx'
import { useSettingsCenter } from '../../features/settings/useSettingsCenter.ts'

function PluginWorkspace() {
  const settings = useSettingsCenter(true)
  return <PluginManager {...settings} standalone />
}

/** 内置插件管理模式与主浮岛贡献声明。 */
export const pluginManagerUi: Plugin = {
  name: 'mydsh.plugin-manager-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'plugins',
      label: '插件',
      icon: Puzzle,
      component: PluginWorkspace,
      placements: ['main'],
      scope: 'window',
      ariaLabel: '插件管理',
    })
    ctx.mydshSlots.registerMode({
      id: 'plugins',
      label: '插件',
      icon: Puzzle,
      mainIslandId: 'plugins',
      left: PluginSidebar,
      collapsePanelsOnEnter: 'right',
      showComposer: false,
      order: 5,
    })
  },
}
