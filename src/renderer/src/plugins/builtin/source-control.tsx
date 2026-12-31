/**
 * 内置「源代码管理」界面插件：运行于 renderer，注册变更差异主浮岛、右侧 Git 历史审阅浮岛、
 * 变更模式及会话信息/工作区告警动作贡献。注册副作用随前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { GitCompareArrows } from 'lucide-react'

import { ChangesLeftPanel } from '../../features/source-control/ChangesLeftPanel.tsx'
import { ChangesRightPanel } from '../../features/source-control/ChangesRightPanel.tsx'
import {
  GitModeIcon,
  GitModeTooltip,
  GitSummaryCard,
  SourceControlAlert,
} from '../../features/source-control/GitContributions.tsx'
import { SourceControlView } from '../../features/source-control/SourceControlView.tsx'
import type { IslandContribution, ModeContribution } from '../registry.ts'

const SOURCE_CONTROL_ISLANDS: readonly IslandContribution[] = [
  {
    id: 'changes',
    label: '变更工作台',
    icon: GitCompareArrows,
    component: SourceControlView,
    placements: ['main'],
    scope: 'project',
    order: 2,
  },
  {
    id: 'git-history',
    label: 'Git',
    icon: GitCompareArrows,
    component: ChangesRightPanel,
    placements: ['right'],
    scope: 'project',
    ariaLabel: 'Git 审阅',
    order: 6,
  },
]

const SOURCE_CONTROL_MODE: ModeContribution = {
  id: 'changes',
  label: '变更',
  icon: GitModeIcon,
  tooltip: GitModeTooltip,
  mainIslandId: 'changes',
  left: ChangesLeftPanel,
  defaultRightIslandId: 'git-history',
  order: 2,
}

/** MyDSH 内置 Git 变更审阅与概览动作贡献插件。 */
export const sourceControlUi: Plugin = {
  name: 'mydsh.source-control-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    for (const island of SOURCE_CONTROL_ISLANDS) {
      ctx.mydshSlots.registerIsland(island)
    }
    ctx.mydshSlots.registerMode(SOURCE_CONTROL_MODE)
    ctx.mydshSlots.registerAction('session.info', 'git-summary', GitSummaryCard)
    ctx.mydshSlots.registerAction('workspace.alerts', 'git-error', SourceControlAlert)
  },
}
