/**
 * 输入区候选面板纯数据投影与文本插入工具：构造斜杠命令/Skill/文件/会话引用候选项、
 * 计算组合框 ARIA 关联属性，以及生成选择候选项后的草稿文本与光标位置。
 * 运行在 renderer；纯函数模块，不持有状态或外部依赖。
 */
import {
  formatDesktopFileMention,
  type DesktopActiveFileReferenceToken,
  type DesktopFileReferenceCandidate,
} from '../../../../shared/file-references.ts'
import type { SessionCommandDirectoryState } from '../../models/workspace/store.ts'
import {
  COMMAND_PALETTE_LISTBOX_ID,
  FILE_REFERENCE_LISTBOX_ID,
  commandPaletteOptionId,
  type CommandPaletteItem,
} from './CommandPalette.tsx'
import { filterCommandPaletteItems, type SlashCommandToken } from './command-palette.ts'

/** 命令面板的分类视图状态。 */
export type PaletteCategory = 'home' | 'command' | 'skill'

/** 通过加号菜单或面板搜索框主动打开的命令选择器状态。 */
export interface CommandPickerState {
  readonly category: PaletteCategory
  readonly query: string
}

/** 输入框在组合框语义下需要绑定的 ARIA 属性。 */
export interface ComposerTextareaAria {
  readonly controls: string | undefined
  readonly expanded: boolean
  readonly activeDescendant: string | undefined
}

/** 候选项插入后产生的新文本与目标光标位置。 */
export interface DraftInsertionResult {
  readonly nextText: string
  readonly nextCaret: number
}

/** 跨会话引用候选最小描述。 */
export interface SessionReferenceOption {
  readonly kind: string
  readonly profileName?: string
  readonly title: string
  readonly subtitle?: string
  readonly refId: string
  readonly mention: string
}

const COMMAND_DESCRIPTIONS: Readonly<Record<string, string>> = {
  compact: '压缩以上对话内容',
  export: '导出当前会话',
  feedback: '发送关于当前会话的反馈',
  goal: '设置或查看长期任务目标',
  permission: '切换权限预设',
  plan: '进入或退出计划模式',
  model: '选择当前会话的模型',
}

const HOME_CATEGORY_ITEMS: readonly CommandPaletteItem[] = [
  {
    id: 'category:skill',
    label: 'Skill',
    description: '选择适合当前任务的技能',
    group: '选择类型',
  },
  {
    id: 'category:command',
    label: '命令',
    description: '压缩上下文、会话操作及其他命令',
    group: '选择类型',
  },
]

/** 将运行核心公布的命令与 Skill 目录投影为面板候选项，自动标记同名冲突与降级项。 */
export function buildCatalogItems(
  directoryState: SessionCommandDirectoryState,
): CommandPaletteItem[] {
  const directory = directoryState.value
  if (directory === null) return []

  const skillNames = new Set(directory.skills.map(skill => skill.name))
  const duplicateNames = new Set(
    directory.commands.filter(command => skillNames.has(command.name)).map(command => command.name),
  )

  const commands: CommandPaletteItem[] = directory.commands.map(command => {
    const isDuplicate = duplicateNames.has(command.name)
    const fallbackDesc =
      command.input === undefined
        ? command.description
        : `${command.description} · 参数：${command.input.hint}`
    const description = isDuplicate
      ? '与 Skill 同名，暂不能从面板执行'
      : (COMMAND_DESCRIPTIONS[command.name] ?? fallbackDesc)
    return {
      id: `command:${command.name}`,
      label: command.name,
      description,
      group: '命令',
      keywords: [
        command.name,
        COMMAND_DESCRIPTIONS[command.name] ?? '',
        command.description,
        command.input?.hint ?? '',
      ],
      disabled: isDuplicate,
    }
  })

  const skills: CommandPaletteItem[] = directory.skills.map(skill => {
    const isDuplicate = duplicateNames.has(skill.name)
    return {
      id: `skill:${skill.name}`,
      label: `/${skill.name}`,
      description: isDuplicate ? '与命令同名，暂不能从面板执行' : skill.description,
      group: 'Skill',
      keywords: [skill.name, skill.description, skill.whenToUse ?? ''],
      disabled: isDuplicate,
    }
  })

  const degraded: CommandPaletteItem[] = []
  if (directoryState.commandError !== null) {
    degraded.push({
      id: 'command:unavailable',
      label: '命令暂不可用',
      description: directoryState.commandError,
      group: '命令',
      disabled: true,
    })
  }
  if (directoryState.skillError !== null) {
    degraded.push({
      id: 'skill:unavailable',
      label: 'Skill 暂不可用',
      description: directoryState.skillError,
      group: 'Skill',
      disabled: true,
    })
  }

  return [...commands, ...skills, ...degraded]
}

/** 按当前面板分类与搜索词筛选候选项；首页空查询展示「Skill / 命令」双分类入口。 */
export function filterCatalogByCategory(
  allItems: readonly CommandPaletteItem[],
  category: PaletteCategory,
  query: string,
): CommandPaletteItem[] {
  if (category === 'home' && query.trim() === '') return [...HOME_CATEGORY_ITEMS]
  const scoped =
    category === 'home' ? allItems : allItems.filter(item => item.id.startsWith(`${category}:`))
  return filterCommandPaletteItems(scoped, query)
}

/** 将项目文件与跨会话引用候选合并为统一的 `@` 引用列表项。 */
export function buildReferenceItems(
  fileCandidates: readonly DesktopFileReferenceCandidate[],
  sessionCandidates: readonly SessionReferenceOption[],
  quoted: boolean,
): CommandPaletteItem[] {
  const fileItems: CommandPaletteItem[] = []
  for (let index = 0; index < fileCandidates.length; index += 1) {
    const candidate = fileCandidates[index]!
    if (formatDesktopFileMention(candidate, quoted) === null) continue
    const baseName = candidate.path.split('/').findLast(part => part !== '') ?? candidate.path
    const kindPrefix = candidate.kind === 'directory' ? '文件夹' : '文件'
    const dirSuffix = candidate.kind === 'directory' ? '/' : ''
    fileItems.push({
      id: `file-reference:${String(index)}`,
      label: `${kindPrefix} · ${baseName}${dirSuffix}`,
      description: candidate.path,
      group: '文件与文件夹',
    })
  }

  const sessionItems: CommandPaletteItem[] = sessionCandidates.map((candidate, index) => {
    const prefix = candidate.kind === 'acp' ? (candidate.profileName ?? 'ACP') : '会话'
    return {
      id: `session-reference:${String(index)}`,
      label: `${prefix} · ${candidate.title}`,
      description: candidate.subtitle ?? candidate.refId,
      group: '会话引用',
    }
  })

  return [...fileItems, ...sessionItems]
}

/** 根据命令面板分类返回标题文案。 */
export function resolveCommandPaletteTitle(category: PaletteCategory): string {
  if (category === 'skill') return 'Skill'
  if (category === 'command') return '命令'
  return '命令与 Skill'
}

/** 计算输入框 combobox 的 `aria-controls`、`aria-expanded` 与 `aria-activedescendant`。 */
export function buildTextareaAria(options: {
  readonly commandListboxVisible: boolean
  readonly pickerActive: boolean
  readonly commandOpen: boolean
  readonly activeCommand: CommandPaletteItem | undefined
  readonly fileRefListboxVisible: boolean
  readonly fileRefOpen: boolean
  readonly activeFileRef: CommandPaletteItem | undefined
}): ComposerTextareaAria {
  const isInlineCommand = options.commandListboxVisible && !options.pickerActive
  let controls: string | undefined
  if (isInlineCommand) controls = COMMAND_PALETTE_LISTBOX_ID
  else if (options.fileRefListboxVisible) controls = FILE_REFERENCE_LISTBOX_ID

  let activeDescendant: string | undefined
  if (isInlineCommand && options.activeCommand !== undefined) {
    activeDescendant = commandPaletteOptionId(options.activeCommand)
  } else if (options.fileRefListboxVisible && options.activeFileRef !== undefined) {
    activeDescendant = commandPaletteOptionId(options.activeFileRef, 'file-reference')
  }

  return {
    controls,
    expanded: (options.commandOpen && !options.pickerActive) || options.fileRefOpen,
    activeDescendant,
  }
}

/** 计算选中命令或 Skill 后的新草稿文本与光标位置（只插入 `/name ` 前缀，不直接提交）。 */
export function computeCommandInsertion(
  name: string,
  text: string,
  clampedCaret: number,
  slashToken: SlashCommandToken | null,
): DraftInsertionResult {
  const remainder =
    slashToken === null ? text : text.slice(slashToken.end).replace(/^[\t\n\r ]*/u, '')
  const prefix = `/${name} `
  return {
    nextText: `${prefix}${remainder}`,
    nextCaret: prefix.length + (slashToken === null ? clampedCaret : 0),
  }
}

/** 计算替换 `@` 引用词元后的新草稿文本与光标位置。 */
export function computeReferenceInsertion(
  text: string,
  token: DesktopActiveFileReferenceToken,
  mention: string,
  appendTrailingSpace: boolean,
): DraftInsertionResult {
  const suffix = text.slice(token.end)
  const separator = appendTrailingSpace && !/^\s/u.test(suffix) ? ' ' : ''
  return {
    nextText: `${text.slice(0, token.start)}${mention}${separator}${suffix}`,
    nextCaret: token.start + mention.length + separator.length,
  }
}
