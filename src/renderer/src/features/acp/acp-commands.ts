/**
 * ACP 斜杠命令解析、内置 Antigravity 首次兜底目录与命令面板项转换纯辅助模块：运行在 renderer。
 * 严格优先采用外部 ACP 引擎通过 `available_commands_update` 实时下发或缓存的真实命令列表；
 * 仅在内置 Antigravity 尚未收到首次远端下发前提供一组官方核心命令兜底，收到真实下发后立即替换。
 */
import type { CommandPaletteItem } from '../composer/CommandPalette.tsx'
import type { SlashCommandToken } from '../composer/command-palette.ts'
import type {
  AcpAvailableCommand,
  AcpEngineProfile,
  AcpProfileCatalog,
  AcpSessionSummary,
} from './acp-types.ts'

/** 命令面板候选列表的数据来源标识。 */
export type AcpCommandSource = 'session' | 'catalog' | 'fallback' | 'empty'

/** 内置 Antigravity 引擎在首次尚未收到远端 `available_commands_update` 前展示的官方核心命令兜底。 */
export const ANTIGRAVITY_FALLBACK_COMMANDS: readonly AcpAvailableCommand[] = [
  {
    name: 'plan',
    description: '先调研代码并起草详细实现计划，确认后再开始改动',
    inputHint: '需要规划的任务描述',
  },
  {
    name: 'compact',
    description: '压缩并总结当前对话历史以释放上下文窗口空间',
  },
  {
    name: 'goal',
    description: '围绕目标持续自主推进直至完整验证达成',
    inputHint: '目标描述与完成标准',
  },
  {
    name: 'grill-me',
    description: '通过交互式追问厘清需求与关键设计决策',
    inputHint: '需要共同推敲的计划或主题',
  },
  {
    name: 'boost',
    description: '启用深度思考、多视角策略规划与严格验证',
    inputHint: '复杂编码或研究任务',
  },
  {
    name: 'learn',
    description: '把本次纠偏或复杂排障经验沉淀为长期规则',
    inputHint: '要持久化的规范或经验',
  },
  {
    name: 'btw',
    description: '在不打断当前主任务流的前提下快速提一个支线问题',
    inputHint: '临时支线问题',
  },
  {
    name: 'schedule',
    description: '创建定时或周期性执行的后台任务',
    inputHint: '计划时间与执行说明',
  },
]

/** 按「活动会话实时下发 → 引擎目录缓存 → Antigravity 首次兜底 → 空」顺序解析当前可用斜杠命令。 */
export function resolveAcpCommands(input: {
  readonly profile: AcpEngineProfile | undefined
  readonly summary: AcpSessionSummary | undefined
  readonly catalog: AcpProfileCatalog | undefined
}): {
  readonly commands: readonly AcpAvailableCommand[]
  readonly source: AcpCommandSource
} {
  if (input.summary?.availableCommands !== undefined) {
    return { commands: input.summary.availableCommands, source: 'session' }
  }
  if (input.catalog?.availableCommands !== undefined) {
    return { commands: input.catalog.availableCommands, source: 'catalog' }
  }
  if (input.profile?.builtin === 'antigravity') {
    return { commands: ANTIGRAVITY_FALLBACK_COMMANDS, source: 'fallback' }
  }
  return { commands: [], source: 'empty' }
}

function formatCommandDescription(description: string, hint: string): string | undefined {
  if (!hint) return description || undefined
  return description ? `${description} · 参数：${hint}` : `参数：${hint}`
}

/** 将 ACP 斜杠命令列表转换为原生 `CommandPalette` 所需的展示候选项。 */
export function buildAcpCommandPaletteItems(
  commands: readonly AcpAvailableCommand[],
  source: AcpCommandSource,
): CommandPaletteItem[] {
  const group = source === 'fallback' ? 'Antigravity 常用命令（连接后自动同步）' : '斜杠命令'
  return commands.map(command => {
    const hint = command.inputHint?.trim() ?? ''
    const description = formatCommandDescription(command.description, hint)
    return {
      id: `command:${command.name}`,
      label: `/${command.name}`,
      ...(description !== undefined ? { description } : {}),
      group,
      keywords: [command.name, `/${command.name}`, command.description, hint].filter(Boolean),
    }
  })
}

/** 将用户选中的斜杠命令插入草稿开头，保留原有后续参数文本并返回新的光标位置。 */
export function applySelectedAcpCommand(input: {
  readonly draft: string
  readonly caret: number
  readonly slashToken: SlashCommandToken | null
  readonly commandName: string
}): { readonly nextDraft: string; readonly nextCaret: number } {
  const remainder =
    input.slashToken === null
      ? input.draft
      : input.draft.slice(input.slashToken.end).replace(/^[\t\n\r ]*/u, '')
  const prefix = `/${input.commandName} `
  const nextDraft = `${prefix}${remainder}`
  const nextCaret =
    prefix.length + (input.slashToken === null ? Math.min(input.caret, input.draft.length) : 0)
  return { nextDraft, nextCaret }
}
