/**
 * 内置「终端」、「命令观察」与「子代理观察」界面插件：运行于 renderer，注册支持主区与右侧换位的窗口级终端浮岛、
 * 右侧常驻「子代理」浮岛页签，以及交互终端、只读命令观察与子代理观察工作模式。
 * 插槽副作用由前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Bot, SquareTerminal } from 'lucide-react'

import {
  SubagentIslandIcon,
  SubagentsRightPanel,
} from '../../features/subagent-watch/SubagentsRightPanel.tsx'
import { TerminalWorkspace } from '../../features/terminal/TerminalWorkspace.tsx'
import type { IslandContribution, ModeContribution } from '../registry.ts'

const TERMINAL_ISLANDS: readonly IslandContribution[] = [
  {
    id: 'terminal',
    label: '终端',
    icon: SquareTerminal,
    component: TerminalWorkspace,
    placements: ['main', 'right'],
    scope: 'window',
    preserveWhenHidden: true,
    order: 4,
  },
  {
    id: 'subagents',
    label: '子代理',
    icon: SubagentIslandIcon,
    component: SubagentsRightPanel,
    placements: ['right'],
    scope: 'window',
    ariaLabel: '子代理',
    order: 5.5,
  },
]

const TERMINAL_MODES: readonly ModeContribution[] = [
  {
    id: 'terminal',
    label: '终端',
    icon: SquareTerminal,
    mainIslandId: 'terminal',
    defaultRightIslandId: 'file-outline-tasks',
    order: 4,
  },
  {
    id: 'command-watch',
    label: '命令观察',
    icon: SquareTerminal,
    mainIslandId: 'terminal',
    defaultRightIslandId: 'session-info',
    order: 4.5,
  },
  {
    id: 'subagent-watch',
    label: '子代理观察',
    icon: Bot,
    mainIslandId: 'terminal',
    defaultRightIslandId: 'session-info',
    order: 4.6,
  },
]

/** MyDSH 内置终端与只读命令观察界面贡献插件。 */
export const terminalUi: Plugin = {
  name: 'mydsh.terminal-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    for (const island of TERMINAL_ISLANDS) {
      ctx.mydshSlots.registerIsland(island)
    }
    for (const mode of TERMINAL_MODES) {
      ctx.mydshSlots.registerMode(mode)
    }
  },
}
