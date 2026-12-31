/**
 * 内置设置中心界面插件：运行于 renderer，向设置插槽声明默认分类页清单
 * （通用设置、外观、快捷键、模型、Agent 预设、多 Agent 编排、GitHub 协作、项目管理、
 * 已归档会话与浏览器桌面操控）。注册项随所属 Cordis 生命周期自动卸载。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import {
  Archive,
  Bot,
  Database,
  FolderKanban,
  GitPullRequest,
  Keyboard,
  MonitorSmartphone,
  Network,
  Palette,
  Settings2,
} from 'lucide-react'

import { GitHubSettingsPage } from '../../features/github/GitHubSettingsPage.tsx'
import { OrchestrationSettingsPage } from '../../features/orchestration/OrchestrationSettingsPage.tsx'
import { AgentPresetsSettings } from '../../features/settings/AgentPresetsSettings.tsx'
import { AppearanceSettings } from '../../features/settings/AppearanceSettings.tsx'
import { ArchivedSessionsSettings } from '../../features/settings/ArchivedSessionsSettings.tsx'
import { AutomationSettings } from '../../features/settings/AutomationSettings.tsx'
import { GeneralSettings } from '../../features/settings/GeneralSettings.tsx'
import { ModelsSettings } from '../../features/settings/ModelsSettings.tsx'
import { ProjectsSettings } from '../../features/settings/ProjectsSettings.tsx'
import { ShortcutsSettings } from '../../features/settings/ShortcutsSettings.tsx'
import type { SettingsContribution, SettingsPageProps } from '../registry.ts'

function GeneralSettingsSection({ state, mutate }: SettingsPageProps) {
  return (
    <GeneralSettings
      document={state.document}
      presetRoster={state.presetRoster}
      saving={state.saving}
      mutate={mutate}
    />
  )
}

function ModelsSettingsSection({
  state,
  mutate,
  setCredential,
  unsetCredential,
  load,
}: SettingsPageProps) {
  return (
    <ModelsSettings
      document={state.document}
      modelCatalog={state.modelCatalog}
      providers={state.modelProviders}
      credentials={state.credentials}
      saving={state.saving}
      mutate={mutate}
      setCredential={setCredential}
      unsetCredential={unsetCredential}
      reload={load}
    />
  )
}

function AgentPresetsSettingsSection({ state, mutate, load }: SettingsPageProps) {
  return (
    <AgentPresetsSettings
      document={state.document}
      roster={state.presetRoster}
      saving={state.saving}
      mutate={mutate}
      reload={load}
    />
  )
}

const DEFAULT_SETTINGS_PAGES: readonly SettingsContribution[] = [
  {
    id: 'general',
    label: '通用设置',
    icon: Settings2,
    order: 0,
    component: GeneralSettingsSection,
  },
  {
    id: 'appearance',
    label: '外观',
    icon: Palette,
    order: 1,
    component: AppearanceSettings,
  },
  {
    id: 'shortcuts',
    label: '快捷键',
    icon: Keyboard,
    order: 1.5,
    component: ShortcutsSettings,
  },
  {
    id: 'models',
    label: '模型',
    icon: Database,
    order: 2,
    component: ModelsSettingsSection,
  },
  {
    id: 'presets',
    label: 'Agent 预设',
    icon: Bot,
    order: 4,
    component: AgentPresetsSettingsSection,
  },
  {
    id: 'orchestration',
    label: '多 Agent 编排',
    icon: Network,
    order: 4.2,
    component: OrchestrationSettingsPage,
  },
  {
    id: 'github',
    label: 'GitHub 协作',
    icon: GitPullRequest,
    order: 4.4,
    component: GitHubSettingsPage,
  },
  {
    id: 'projects',
    label: '项目管理',
    icon: FolderKanban,
    order: 4.5,
    component: ProjectsSettings,
  },
  {
    id: 'archived-sessions',
    label: '已归档会话',
    icon: Archive,
    order: 5,
    component: ArchivedSessionsSettings,
  },
  {
    id: 'automation',
    label: '浏览器与桌面操控',
    icon: MonitorSmartphone,
    order: 6,
    component: AutomationSettings,
  },
]

/** 注册设置中心默认分类页的内置前端插件。 */
export const settingsUi: Plugin = {
  name: 'mydsh.settings-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    for (const page of DEFAULT_SETTINGS_PAGES) {
      ctx.mydshSlots.registerSettings(page)
    }
  },
}
