/**
 * 内置「浏览器」界面插件：运行于 renderer，向插槽服务注册内置网页浏览主浮岛与对应工作模式。
 * 全部插槽注册副作用由所属前端 Cordis 插件生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Globe } from 'lucide-react'

import { BrowserPanel } from '../../features/browser/BrowserPanel.tsx'
import type { IslandContribution, ModeContribution } from '../registry.ts'

const BROWSER_ISLAND: IslandContribution = {
  id: 'browser',
  label: '浏览器',
  icon: Globe,
  component: BrowserPanel,
  placements: ['main'],
  scope: 'window',
  order: 3,
}

const BROWSER_MODE: ModeContribution = {
  id: 'browser',
  label: '浏览器',
  icon: Globe,
  mainIslandId: 'browser',
  defaultRightIslandId: 'git-history',
  order: 8,
}

/** MyDSH 内置浏览器界面贡献插件。 */
export const browserUi: Plugin = {
  name: 'mydsh.browser-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland(BROWSER_ISLAND)
    ctx.mydshSlots.registerMode(BROWSER_MODE)
  },
}
