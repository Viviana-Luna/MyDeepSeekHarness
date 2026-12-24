/**
 * 内置「终端」与「命令观察」界面插件：注册主/右侧终端浮岛及交互终端、只读命令观察两种视图模式。
 * 运行在 renderer；注册副作用随前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { SquareTerminal } from 'lucide-react'
import { TerminalWorkspace } from '../../features/terminal/TerminalWorkspace.tsx'

/** MyDSH 内置终端与只读命令观察界面插件。 */
export const terminalUi: Plugin = {
  name: 'mydsh.terminal-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'terminal',
      label: '终端',
      icon: SquareTerminal,
      component: TerminalWorkspace,
      placements: ['main', 'right'],
      scope: 'window',
      preserveWhenHidden: true,
      order: 4,
    })
    ctx.mydshSlots.registerMode({
      id: 'terminal',
      label: '终端',
      icon: SquareTerminal,
      mainIslandId: 'terminal',
      defaultRightIslandId: 'file-outline-tasks',
      order: 4,
    })
    ctx.mydshSlots.registerMode({
      id: 'command-watch',
      label: '命令观察',
      icon: SquareTerminal,
      mainIslandId: 'terminal',
      defaultRightIslandId: 'session-info',
      order: 4.5,
    })
  },
}
