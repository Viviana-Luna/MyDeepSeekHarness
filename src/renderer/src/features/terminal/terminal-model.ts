/**
 * 终端领域模型与样式工具：运行在 renderer。
 * 定义终端标签、状态、窗格操作句柄数据结构，以及终端主题读取、状态文案格式化和标签构造纯函数；
 * 不持有 PTY 或 DOM 副作用资源。
 */
import type { ITheme } from '@xterm/xterm'
import type { DesktopTerminalDescriptor, DesktopTerminalKind } from '../../../../shared/terminal.ts'
import type { ProjectTaskLaunchRequest } from '../project-tasks/ProjectTasksProvider.tsx'
import type { TerminalCommandRequest } from '../workspace-tabs/WorkspaceTabsProvider.tsx'

/** 单个终端标签的生命周期状态。 */
export type TerminalStatus = 'starting' | 'running' | 'exited' | 'error'

/** 终端视图内部维护的单个标签状态。 */
export interface TerminalTab {
  readonly key: string
  readonly number: number
  readonly restart: number
  readonly status: TerminalStatus
  readonly kind: DesktopTerminalKind
  readonly title: string
  readonly processTitle: string | null
  readonly taskId?: string
  readonly initialCommand?: string
  readonly preservedTerminalId?: string
  readonly exitCode: number | null
}

/** 由 `TerminalPane` 注册给宿主视图的终端控制动作。 */
export interface TerminalPaneActions {
  detachTerminalId(): string | null
  restoreTerminalId(id: string): void
  copy(): Promise<void>
  paste(): Promise<void>
  clear(): void
  focus(): void
}

const MAX_COMMAND_TITLE_LENGTH = 22

/** 剥离 Electron IPC 包装前缀，提取面向用户的终端错误文案。 */
export function formatTerminalError(error: unknown): string {
  const raw = error instanceof Error ? error.message : '终端操作失败'
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

/** 将终端状态映射为工具栏与顶栏标签展示文案。 */
export function formatTerminalStatusLabel(tab: TerminalTab): string {
  if (tab.status === 'starting') return '启动中'
  if (tab.status === 'running') {
    return tab.kind === 'shell' ? (tab.processTitle ?? '运行中') : '运行中'
  }
  if (tab.status === 'exited') return `已退出 ${String(tab.exitCode ?? 0)}`
  return '启动失败'
}

/** 从文档根元素 CSS 变量读取 xterm.js 颜色主题。 */
export function readTerminalTheme(): ITheme {
  const computed = getComputedStyle(document.documentElement)
  const cssVar = (name: string, fallback: string): string =>
    computed.getPropertyValue(name).trim() || fallback
  return {
    background: cssVar('--editor-background', '#15171b'),
    foreground: cssVar('--editor-text', '#d7dae0'),
    cursor: cssVar('--editor-cursor', '#f4f6fa'),
    cursorAccent: cssVar('--editor-background', '#15171b'),
    selectionBackground: cssVar('--editor-selection', 'rgb(49 93 140 / .6)'),
    black: '#1c1d21',
    red: cssVar('--negative', '#ff5d68'),
    green: cssVar('--positive', '#37c66a'),
    yellow: cssVar('--warning', '#e5a64f'),
    blue: cssVar('--editor-accent', '#7ea2ff'),
    magenta: cssVar('--editor-keyword', '#d18bb7'),
    cyan: cssVar('--editor-type', '#78b7d5'),
    white: cssVar('--editor-text', '#d7dae0'),
    brightBlack: cssVar('--faint', '#858995'),
    brightRed: '#ff7a83',
    brightGreen: '#65d889',
    brightYellow: '#f0bd70',
    brightBlue: '#9ab7ff',
    brightMagenta: '#e4a5cc',
    brightCyan: '#9bd5ed',
    brightWhite: cssVar('--text', '#f3f4f7'),
  }
}

/** 创建默认交互式 Shell 终端标签。 */
export function buildShellTab(number: number): TerminalTab {
  return {
    key: `terminal-${String(number)}`,
    number,
    restart: 0,
    status: 'starting',
    kind: 'shell',
    title: `终端 ${String(number)}`,
    processTitle: null,
    exitCode: null,
  }
}

/** 根据项目脚本运行请求创建任务终端标签。 */
export function buildTaskTab(number: number, request: ProjectTaskLaunchRequest): TerminalTab {
  return {
    key: `terminal-${String(number)}`,
    number,
    restart: 0,
    status: 'starting',
    kind: 'task',
    title: request.name,
    processTitle: null,
    taskId: request.taskId,
    exitCode: null,
  }
}

/** 根据一次性命令请求创建 Shell 终端标签并生成简短标题。 */
export function buildCommandTab(number: number, request: TerminalCommandRequest): TerminalTab {
  const firstLine =
    request.command
      .split(/\r?\n/u)
      .map(line => line.trim())
      .find(Boolean) ?? `终端 ${String(number)}`
  const title =
    firstLine.length > MAX_COMMAND_TITLE_LENGTH
      ? `${firstLine.slice(0, MAX_COMMAND_TITLE_LENGTH)}…`
      : firstLine
  return {
    key: `terminal-${String(number)}`,
    number,
    restart: 0,
    status: 'starting',
    kind: 'shell',
    title,
    processTitle: null,
    initialCommand: request.command,
    exitCode: null,
  }
}

/** 构造由 PTY 描述符或退出事件产生的标签更新补丁。 */
export function createTerminalStatusPatch(options: {
  readonly existingTitle: string | undefined
  readonly status: TerminalStatus
  readonly descriptor?: DesktopTerminalDescriptor | undefined
  readonly exitCode?: number | undefined
}): Partial<TerminalTab> {
  const { existingTitle, status, descriptor, exitCode } = options
  const descriptorPatch: Partial<TerminalTab> =
    descriptor === undefined
      ? {}
      : {
          kind: descriptor.kind,
          title:
            descriptor.kind === 'task' ? descriptor.title : (existingTitle ?? descriptor.title),
          processTitle: descriptor.title,
          ...(descriptor.taskId === undefined ? {} : { taskId: descriptor.taskId }),
        }
  return {
    status,
    ...descriptorPatch,
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}
