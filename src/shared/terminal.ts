/**
 * 桌面集成终端 IPC 通道、配额上限与消息契约。
 *
 * 在主进程终端控制器、preload 桥接与 renderer 终端面板间共享，保持平台与框架无关。
 * 本模块仅定义纯数据契约，不持有 PTY 进程或订阅句柄。
 */

/** 桌面集成终端生命周期、输入输出与剪贴板 IPC 通道表。 */
export const DESKTOP_TERMINAL_CHANNELS = Object.freeze({
  create: 'dsh-desktop:terminal:create',
  ready: 'dsh-desktop:terminal:ready',
  write: 'dsh-desktop:terminal:write',
  resize: 'dsh-desktop:terminal:resize',
  close: 'dsh-desktop:terminal:close',
  clipboard: 'dsh-desktop:terminal:clipboard',
  event: 'dsh-desktop:terminal:event',
})

/** 集成终端实例数、单次输入字节数、输出缓冲与行列尺寸边界限制。 */
export const DESKTOP_TERMINAL_LIMITS = Object.freeze({
  maxTerminals: 12,
  maxInputBytes: 256 * 1024,
  maxPendingOutputCharacters: 1024 * 1024,
  minColumns: 2,
  maxColumns: 500,
  minRows: 1,
  maxRows: 200,
})

/** 创建新交互终端或项目脚本任务终端的请求参数。 */
export interface DesktopTerminalCreateRequest {
  projectId: string
  taskId?: string
  columns: number
  rows: number
}

/** 集成终端类型：交互 Shell 或项目脚本任务。 */
export type DesktopTerminalKind = 'shell' | 'task'

/** 已创建终端的元数据描述，用于前端标签显示与状态关联。 */
export interface DesktopTerminalDescriptor {
  id: string
  pid: number
  kind: DesktopTerminalKind
  title: string
  taskId?: string
}

/** 主进程向 renderer 推送的终端流事件：增量输出或进程退出通知。 */
export type DesktopTerminalEvent =
  | {
      type: 'data'
      terminalId: string
      data: string
    }
  | {
      type: 'exit'
      terminalId: string
      exitCode: number
      signal?: number
    }
