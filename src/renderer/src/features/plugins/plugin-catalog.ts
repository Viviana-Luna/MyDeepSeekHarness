/**
 * 插件管理公共元数据与状态格式化：供左侧插件列表与主区插件管理页共享，
 * 避免内置插件图标、保留设置分类和状态文案在多处重复维护。
 */
import { GitFork, Search, Sparkles, TerminalSquare, type LucideIcon } from 'lucide-react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import type { PLUGIN_CONFIGURATIONS } from '../settings/PluginConfigurationFields.tsx'

/** 内置可配置核心插件的命名空间键。 */
export type BuiltinPluginConfigurationKey = (typeof PLUGIN_CONFIGURATIONS)[number]['ns']

/** 内置可配置核心插件对应的图标映射。 */
export const BUILTIN_PLUGIN_ICONS: Readonly<Record<BuiltinPluginConfigurationKey, LucideIcon>> = {
  shell: TerminalSquare,
  'agent-loop': Sparkles,
  subagent: GitFork,
  'web-search-deepseek': Search,
}

/** 内置 ChatGPT 订阅插件的展示元数据。 */
export const CHATGPT_BUILTIN_PLUGIN = {
  key: 'builtin:chatgpt',
  title: 'ChatGPT 订阅',
  description: '连接 OpenAI 官方账号，使用 ChatGPT 订阅额度与可用模型。',
  detailDescription: '连接 ChatGPT 账号，使用订阅可用的 GPT 模型。',
} as const

/** 归属于系统设置弹窗、不放入插件「扩展配置」分组的内置设置分类标识。 */
export const BUILTIN_SETTINGS_IDS: ReadonlySet<string> = new Set([
  'general',
  'appearance',
  'shortcuts',
  'models',
  'presets',
  'orchestration',
  'github',
  'projects',
  'archived-sessions',
  'automation',
])

/** 将运行时插件状态与待重启操作转换为界面可读的简体中文标签。 */
export function formatPluginStatusLabel(plugin: MydshPluginInfo): string {
  if (plugin.pending) {
    return {
      enable: '重启后启用',
      disable: '重启后停用',
      update: '重启后更新',
      uninstall: '重启后卸载',
    }[plugin.pending.action]
  }
  return (
    {
      active: '已启用',
      disabled: '已停用',
      waiting: '等待依赖',
      pending: '等待资源释放',
      error: '加载失败',
    }[plugin.status] ?? '状态未知'
  )
}
