/**
 * 内置「ACP 外部代理」界面插件：注册 ACP 主浮岛与视图模式，复用普通对话左侧栏（不占独立左侧模式栏）。
 * 运行在 renderer；注册副作用随前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Bot } from 'lucide-react'
import { AcpWorkspace } from '../../features/acp/AcpWorkspace.tsx'
import { ChatLeftPanel } from '../../pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'

/** MyDSH 内置通用 ACP 界面插件。 */
export const acpUi: Plugin = {
  name: 'mydsh.acp-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'acp',
      label: 'ACP 工作区',
      icon: Bot,
      component: AcpWorkspace,
      placements: ['main'],
      scope: 'window',
      ariaLabel: 'ACP 工作区',
      order: 1.5,
    })
    ctx.mydshSlots.registerMode({
      id: 'acp',
      label: 'ACP',
      icon: Bot,
      mainIslandId: 'acp',
      left: ChatLeftPanel,
      defaultRightIslandId: 'session-info',
      showComposer: true,
      order: 1.5,
    })
  },
}
