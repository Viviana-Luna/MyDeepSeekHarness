/**
 * 内置「文件」界面插件：运行于 renderer，注册项目文件编辑器主浮岛、右侧项目脚本浮岛
 * 及左侧文件树导航模式。全部插槽贡献由前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Files, SquarePlay } from 'lucide-react'

import { FileViewer } from '../../features/files/FileViewer.tsx'
import { FileLeftPanel } from '../../pages/workspace/components/leftpanel/file-leftpanel/index.tsx'
import { FileRightPanel } from '../../pages/workspace/components/rightpanel/file-rightpanel/index.tsx'
import type { IslandContribution, ModeContribution } from '../registry.ts'

const FILE_ISLANDS: readonly IslandContribution[] = [
  {
    id: 'files',
    label: '文件视图',
    icon: Files,
    component: FileViewer,
    placements: ['main'],
    scope: 'project',
    preserveWhenHidden: true,
    order: 3,
  },
  {
    id: 'file-outline-tasks',
    label: '脚本',
    icon: SquarePlay,
    component: FileRightPanel,
    placements: ['right'],
    scope: 'project',
    ariaLabel: '项目脚本',
    className: 'file-info-island',
    order: 7,
  },
]

const FILE_MODE: ModeContribution = {
  id: 'files',
  label: '文件',
  icon: Files,
  mainIslandId: 'files',
  left: FileLeftPanel,
  defaultRightIslandId: 'file-outline-tasks',
  order: 3,
}

/** MyDSH 内置文件浏览与项目脚本界面贡献插件。 */
export const filesUi: Plugin = {
  name: 'mydsh.files-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    for (const island of FILE_ISLANDS) {
      ctx.mydshSlots.registerIsland(island)
    }
    ctx.mydshSlots.registerMode(FILE_MODE)
  },
}
